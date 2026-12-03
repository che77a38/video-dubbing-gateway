"""Lumeo self-hosted dubbing gateway.

Exposes three OpenAI-shaped HTTP endpoints that the Lumeo browser extension
can drive end to end:

    POST /audio/transcriptions   -> faster-whisper ASR        (local GPU)
    POST /chat/completions       -> MiniMax / any OpenAI chat  (cloud, proxied)
    POST /audio/speech           -> IndexTTS-2.5 TTS           (local GPU)

The extension builds URLs as `${base}/audio/transcriptions` etc., so both
`/v1/<path>` and `/<path>` are accepted to survive either convention.

Everything runs locally except the chat completion, which is proxied to the
cloud so the extension never needs direct access to the provider.
"""

from __future__ import annotations

import asyncio
import hashlib
import io
import json
import logging
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Optional

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse, Response

LOG = logging.getLogger("lumeo.gateway")
logging.basicConfig(
    level=os.environ.get("LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)

# --------------------------------------------------------------------------
# Configuration
# --------------------------------------------------------------------------

WHISPER_MODEL = os.environ.get("WHISPER_MODEL", "large-v3")
WHISPER_DEVICE = os.environ.get("WHISPER_DEVICE", "cuda")
WHISPER_COMPUTE_TYPE = os.environ.get("WHISPER_COMPUTE_TYPE", "float16")
WHISPER_BEAM_SIZE = int(os.environ.get("WHISPER_BEAM_SIZE", "5"))
WHISPER_LANGUAGE = os.environ.get("WHISPER_LANGUAGE", "").strip() or None

# MiniMax (or any OpenAI-compatible provider) used for translation.
TRANSLATE_BASE_URL = os.environ.get(
    "TRANSLATE_BASE_URL", "https://api.minimaxi.com/v1"
).rstrip("/")
TRANSLATE_API_KEY = os.environ.get("TRANSLATE_API_KEY", "").strip()
TRANSLATE_MODEL = os.environ.get("TRANSLATE_MODEL", "MiniMax-M2")
# Optional: force a specific model on the way through to the provider.
TRANSLATE_MODEL_OVERRIDE = os.environ.get("TRANSLATE_MODEL_OVERRIDE", "").strip()

# IndexTTS-2.5
INDextts_ENABLED = os.environ.get("INDextts_ENABLED", "1") not in ("0", "false", "False")
INDEXTTS_DIR = os.environ.get("INDEXTTS_DIR", "/opt/index-tts")
INDEXTTS_CHECKPOINTS = os.environ.get("INDEXTTS_CHECKPOINTS", "/models/index-tts-2.5")
INDEXTTS_CFG = os.environ.get("INDEXTTS_CFG", "")
INDEXTTS_VERSION = os.environ.get("INDEXTTS_VERSION", "2.5")  # "2.5" or "2"
INDEXTTS_BF16 = os.environ.get("INDEXTTS_BF16", "1") not in ("0", "false", "False")
INDEXTTS_LANG = os.environ.get("INDEXTTS_LANG", "ZH")
INDEXTTS_USE_EMO = os.environ.get("INDEXTTS_USE_EMO", "0") not in ("0", "false", "False")
EMO_AUDIO_PATH = os.environ.get("EMO_AUDIO_PATH", "").strip()

# Voice registry. Each entry maps a voice id (sent by the extension) to a
# reference audio file. Voices live in ${VOICES_DIR}/<voice_id>.wav
VOICES_DIR = Path(os.environ.get("VOICES_DIR", "/models/voices"))
DEFAULT_VOICE = os.environ.get("DEFAULT_VOICE", "default")

# Cache + server
CACHE_DIR = Path(os.environ.get("CACHE_DIR", "/cache"))
TTS_CACHE_DIR = CACHE_DIR / "tts"
MAX_CACHE_MB = int(os.environ.get("MAX_CACHE_MB", "2048"))
TTS_MAX_WAIT_SECONDS = float(os.environ.get("TTS_MAX_WAIT_SECONDS", "60"))
HOST = os.environ.get("HOST", "0.0.0.0")
PORT = int(os.environ.get("PORT", "8000"))
REQUIRE_AUTH = os.environ.get("REQUIRE_AUTH", "0") not in ("0", "false", "False")
GATEWAY_TOKEN = os.environ.get("GATEWAY_TOKEN", "").strip()

TTS_CACHE_DIR.mkdir(parents=True, exist_ok=True)

app = FastAPI(title="Lumeo self-hosted gateway", version="1.0.0")


# --------------------------------------------------------------------------
# Lazily loaded models
# --------------------------------------------------------------------------


class WhisperEngine:
    """faster-whisper wrapper. Loaded on first use so the container starts fast."""

    def __init__(self) -> None:
        self._model = None
        self._lock = asyncio.Lock()

    async def load(self):
        if self._model is not None:
            return self._model
        async with self._lock:
            if self._model is not None:
                return self._model
            from faster_whisper import WhisperModel

            LOG.info("loading faster-whisper %s on %s/%s", WHISPER_MODEL, WHISPER_DEVICE, WHISPER_COMPUTE_TYPE)
            # The model download blocks; keep it off the event loop.
            self._model = await asyncio.to_thread(
                WhisperModel,
                WHISPER_MODEL,
                device=WHISPER_DEVICE,
                compute_type=WHISPER_COMPUTE_TYPE,
            )
            LOG.info("faster-whisper ready")
            return self._model

    async def transcribe(self, audio_bytes: bytes) -> str:
        model = await self.load()
        # faster-whisper wants a path or numpy array; write to a temp file.
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as fh:
            fh.write(audio_bytes)
            path = fh.name
        try:
            segments, _info = await asyncio.to_thread(
                model.transcribe,
                path,
                language=WHISPER_LANGUAGE,
                beam_size=WHISPER_BEAM_SIZE,
                vad_filter=True,
            )
            # `segments` is a generator; materialise it inside the thread.
            texts = [seg.text.strip() for seg in segments]
        finally:
            try:
                os.unlink(path)
            except OSError:
                pass
        return " ".join(t for t in texts if t).strip()


class IndexTTSEngine:
    """IndexTTS-2.5 wrapper.

    IndexTTS has no HTTP API of its own, so we wrap the Python API and expose
    it as an OpenAI-shaped /audio/speech endpoint.

    Inference is serialised: the model is not safe to call concurrently and
    parallel calls blow up VRAM.
    """

    def __init__(self) -> None:
        self._tts = None
        self._lock = asyncio.Lock()
        self._init_lock = asyncio.Lock()

    async def load(self):
        if self._tts is not None:
            return self._tts
        async with self._init_lock:
            if self._tts is not None:
                return self._tts
            if str(INDEXTTS_DIR) not in sys.path:
                sys.path.insert(0, str(INDEXTTS_DIR))
            LOG.info("loading IndexTTS %s from %s", INDEXTTS_VERSION, INDEXTTS_CHECKPOINTS)
            await asyncio.to_thread(self._load_blocking)
            LOG.info("IndexTTS ready")
            return self._tts

    def _load_blocking(self) -> None:
        cfg = INDEXTTS_CFG or str(Path(INDEXTTS_CHECKPOINTS) / "config.yaml")
        if INDEXTTS_VERSION == "2.5":
            from indextts.infer_v2_5 import IndexTTS2 as _IndexTTS2
        else:
            from indextts.infer_v2 import IndexTTS2 as _IndexTTS2
        self._tts = _IndexTTS2(
            cfg_path=cfg,
            model_dir=INDEXTTS_CHECKPOINTS,
            use_bf16=INDEXTTS_BF16,
        )

    def _infer_blocking(self, voice_path: str, text: str, out_path: str) -> None:
        kwargs = {
            "spk_audio_prompt": voice_path,
            "text": text,
            "lang": INDEXTTS_LANG,
            "output_path": out_path,
            "verbose": False,
        }
        if INDEXTTS_USE_EMO and EMO_AUDIO_PATH and Path(EMO_AUDIO_PATH).exists():
            kwargs["emo_audio_prompt"] = EMO_AUDIO_PATH
        self._tts.infer(**kwargs)

    async def synthesize(self, voice_path: str, text: str) -> bytes:
        """Return the raw WAV payload for the given text."""
        await self.load()
        async with self._lock:
            with tempfile.TemporaryDirectory() as tmp:
                out_path = str(Path(tmp) / "out.wav")
                await asyncio.to_thread(self._infer_blocking, voice_path, text, out_path)
                wav = Path(out_path)
                if not wav.exists():
                    raise RuntimeError("IndexTTS produced no output file")
                return wav.read_bytes()


whisper_engine = WhisperEngine()
indextts_engine = IndexTTSEngine()


# --------------------------------------------------------------------------
# Helpers
# --------------------------------------------------------------------------


def auth_guard(request: Request) -> None:
    if not REQUIRE_AUTH or not GATEWAY_TOKEN:
        return
    header = request.headers.get("authorization", "")
    token = header[7:].strip() if header.lower().startswith("bearer ") else ""
    if token != GATEWAY_TOKEN:
        raise HTTPException(status_code=401, detail="Invalid gateway token.")


def voice_path_for(voice_id: str) -> Path:
    """Resolve a voice id to a reference audio file."""
    safe = "".join(ch for ch in (voice_id or "") if ch.isalnum() or ch in "-_.")
    if not safe:
        safe = DEFAULT_VOICE
    candidate = VOICES_DIR / f"{safe}.wav"
    if candidate.exists():
        return candidate
    fallback = VOICES_DIR / f"{DEFAULT_VOICE}.wav"
    if fallback.exists():
        return fallback
    available = sorted(p.stem for p in VOICES_DIR.glob("*.wav")) if VOICES_DIR.exists() else []
    raise HTTPException(
        status_code=404,
        detail=(
            f"Voice '{voice_id}' not found. Available voices: {available or 'none'}. "
            f"Put a reference .wav in {VOICES_DIR}."
        ),
    )


def list_voices() -> list[str]:
    if not VOICES_DIR.exists():
        return []
    return sorted(p.stem for p in VOICES_DIR.glob("*.wav"))


def tts_cache_key(voice_id: str, text: str) -> str:
    digest = hashlib.sha256(f"{voice_id}\u0001{text}".encode("utf-8")).hexdigest()
    return digest


def cache_size_mb() -> float:
    total = 0
    if not TTS_CACHE_DIR.exists():
        return 0.0
    for path in TTS_CACHE_DIR.glob("*"):
        try:
            total += path.stat().st_size
        except OSError:
            pass
    return total / (1024 * 1024)


def prune_cache() -> None:
    """Keep the cache under MAX_CACHE_MB by dropping the oldest entries."""
    limit_bytes = MAX_CACHE_MB * 1024 * 1024
    entries = []
    for path in TTS_CACHE_DIR.glob("*"):
        try:
            stat = path.stat()
        except OSError:
            continue
        entries.append((stat.st_mtime, stat.st_size, path))
    total = sum(e[1] for e in entries)
    if total <= limit_bytes:
        return
    entries.sort()
    for _mtime, size, path in entries:
        if total <= limit_bytes:
            break
        try:
            path.unlink()
            total -= size
        except OSError:
            pass


def wav_to_mp3(wav_bytes: bytes) -> bytes:
    """Convert a WAV payload to MP3. Falls back to WAV when ffmpeg is absent."""
    if not shutil.which("ffmpeg"):
        LOG.warning("ffmpeg not found; returning WAV instead of MP3")
        return wav_bytes
    with tempfile.TemporaryDirectory() as tmp:
        wav_path = Path(tmp) / "in.wav"
        mp3_path = Path(tmp) / "out.mp3"
        wav_path.write_bytes(wav_bytes)
        proc = subprocess.run(
            ["ffmpeg", "-y", "-i", str(wav_path), "-codec:a", "libmp3lame", "-b:a", "128k", str(mp3_path)],
            capture_output=True,
        )
        if proc.returncode != 0 or not mp3_path.exists():
            LOG.warning("ffmpeg failed (%s); returning WAV", proc.stderr.decode(errors="ignore")[-300:])
            return wav_bytes
        return mp3_path.read_bytes()


async def proxy_chat_completion(payload: dict[str, Any]) -> dict[str, Any]:
    """Forward a chat completion to the configured OpenAI-compatible provider."""
    if not TRANSLATE_API_KEY:
        raise HTTPException(
            status_code=503,
            detail="TRANSLATE_API_KEY is not set on the gateway.",
        )
    body = dict(payload)
    if TRANSLATE_MODEL_OVERRIDE:
        body["model"] = TRANSLATE_MODEL_OVERRIDE
    url = f"{TRANSLATE_BASE_URL}/chat/completions"
    import httpx

    timeout = float(os.environ.get("TRANSLATE_TIMEOUT", "60"))
    async with httpx.AsyncClient(timeout=timeout) as client:
        response = await client.post(
            url,
            headers={
                "Authorization": f"Bearer {TRANSLATE_API_KEY}",
                "Content-Type": "application/json",
            },
            json=body,
        )
    if response.status_code >= 400:
        LOG.warning("translate provider returned %s: %s", response.status_code, response.text[:300])
        raise HTTPException(status_code=response.status_code, detail=response.text[:500])
    return response.json()


# --------------------------------------------------------------------------
# Endpoints
# --------------------------------------------------------------------------


@app.get("/health")
async def health() -> dict[str, Any]:
    return {
        "ok": True,
        "whisper": {"model": WHISPER_MODEL, "device": WHISPER_DEVICE, "compute_type": WHISPER_COMPUTE_TYPE},
        "indextts": {"enabled": INDextts_ENABLED, "version": INDEXTTS_VERSION, "checkpoints": INDEXTTS_CHECKPOINTS},
        "translate": {"base_url": TRANSLATE_BASE_URL, "model": TRANSLATE_MODEL, "key_present": bool(TRANSLATE_API_KEY)},
        "voices": list_voices(),
        "cache_mb": round(cache_size_mb(), 1),
    }


@app.get("/v1/voices")
async def voices(request: Request) -> dict[str, Any]:
    auth_guard(request)
    return {"voices": list_voices(), "default": DEFAULT_VOICE}


@app.post("/audio/transcriptions")
async def transcriptions(
    request: Request,
    file: UploadFile = File(...),
    model: str = Form("whisper-v3-turbo"),
    response_format: str = Form("json"),
    language: str = Form(""),
) -> JSONResponse:
    auth_guard(request)
    audio_bytes = await file.read()
    if not audio_bytes:
        raise HTTPException(status_code=400, detail="Empty audio payload.")
    text = await whisper_engine.transcribe(audio_bytes)
    LOG.info("transcribed %d bytes -> %d chars", len(audio_bytes), len(text))
    return JSONResponse({"text": text})


@app.post("/chat/completions")
async def chat_completions(request: Request) -> JSONResponse:
    auth_guard(request)
    payload = await request.json()
    result = await proxy_chat_completion(payload)
    return JSONResponse(result)


@app.post("/audio/speech")
async def speech(request: Request) -> Response:
    auth_guard(request)
    payload = await request.json()
    text = str(payload.get("input") or payload.get("text") or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="Missing 'input'.")
    # Lumeo sends `voice_id` (Kyma shape); the OpenAI shape uses `voice`.
    voice_id = str(payload.get("voice_id") or payload.get("voice") or DEFAULT_VOICE).strip()
    if not INDextts_ENABLED:
        raise HTTPException(status_code=503, detail="IndexTTS is disabled on this gateway.")
    voice_path = voice_path_for(voice_id)

    key = tts_cache_key(voice_id, text)
    cached = TTS_CACHE_DIR / f"{key}.mp3"
    if cached.exists():
        LOG.info("tts cache hit %s", key[:12])
        return Response(cached.read_bytes(), media_type="audio/mpeg")

    try:
        wav_bytes = await asyncio.wait_for(
            indextts_engine.synthesize(str(voice_path), text),
            timeout=TTS_MAX_WAIT_SECONDS,
        )
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="IndexTTS timed out.")
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001 - surface the real reason to the UI
        LOG.exception("IndexTTS synthesis failed")
        raise HTTPException(status_code=500, detail=f"IndexTTS failed: {exc}")

    audio = await asyncio.to_thread(wav_to_mp3, wav_bytes)
    cached.write_bytes(audio)
    prune_cache()
    return Response(audio, media_type="audio/mpeg")


# --------------------------------------------------------------------------
# Compatibility aliases
#
# The extension builds URLs as `${base}/audio/transcriptions`, but some
# OpenAI clients expect `${base}/v1/audio/transcriptions`. Serve both.
# --------------------------------------------------------------------------

app.add_api_route("/v1/audio/transcriptions", transcriptions, methods=["POST"], include_in_schema=False)
app.add_api_route("/v1/chat/completions", chat_completions, methods=["POST"], include_in_schema=False)
app.add_api_route("/v1/audio/speech", speech, methods=["POST"], include_in_schema=False)
app.add_api_route("/voices", voices, methods=["GET"], include_in_schema=False)


@app.on_event("startup")
async def on_startup() -> None:
    LOG.info("gateway starting: whisper=%s/%s indextts=%s translate=%s",
             WHISPER_MODEL, WHISPER_DEVICE, INDextts_ENABLED, TRANSLATE_BASE_URL)
    if VOICES_DIR.exists():
        LOG.info("voices available: %s", list_voices())
    else:
        LOG.warning("no voices directory at %s; TTS will 404 until you add one", VOICES_DIR)
    prune_cache()


def main() -> None:
    import uvicorn

    uvicorn.run(app, host=HOST, port=PORT, log_level=os.environ.get("LOG_LEVEL", "info").lower())


if __name__ == "__main__":
    main()
