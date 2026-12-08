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
import hmac
import io
import ipaddress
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
INDEXTTS_ENABLED = os.environ.get("INDEXTTS_ENABLED", "1") not in ("0", "false", "False")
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

# ---------------------------------------------------------------------------
# Access control
# ---------------------------------------------------------------------------
# The gateway runs on the owner's GPU and is reachable over the LAN. Two
# independent locks keep strangers out:
#
#   1. ALLOWED_IPS - optional allowlist of client addresses (CIDR aware).
#      Empty means "any address on the network", which is fine only when
#      REQUIRE_AUTH is on.
#   2. REQUIRE_AUTH - every request must carry the shared bearer token.
#
# Rate limiting is a third, softer lock: it caps how fast one client can
# burn GPU time, so even a leaked token cannot be used to farm the card.

ALLOWED_IPS = [
    item.strip()
    for item in os.environ.get("ALLOWED_IPS", "").split(",")
    if item.strip()
]
RATE_LIMIT_RPM = int(os.environ.get("RATE_LIMIT_RPM", "0"))  # 0 disables
RATE_LIMIT_BURST = int(os.environ.get("RATE_LIMIT_BURST", str(RATE_LIMIT_RPM or 0)))

_client_hits: dict[str, list[float]] = {}
_rate_lock = asyncio.Lock()


def client_allowed(client_host: str) -> bool:
    """True when the client address passes the ALLOWED_IPS allowlist.

    Entries may be plain addresses (``192.168.1.20``), CIDR blocks
    (``192.168.1.0/24``) or literal hostnames (``macbook.local``), which is
    handy because the macOS client keeps a DHCP lease.
    """
    if not ALLOWED_IPS:
        return True
    host = (client_host or "").strip().lower()
    if not host:
        return False
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        # Not an IP literal: match against hostname entries only.
        return any(
            entry.lower() == host
            for entry in ALLOWED_IPS
            if "/" not in entry and not _looks_like_ip(entry)
        )
    for entry in ALLOWED_IPS:
        try:
            if address in ipaddress.ip_network(entry, strict=False):
                return True
        except ValueError:
            continue
    return False


def _looks_like_ip(value: str) -> bool:
    try:
        ipaddress.ip_address(value.strip())
    except ValueError:
        return False
    return True


async def rate_limit_guard(request: Request) -> None:
    """Simple per-client request budget, sliding window of one minute."""
    if RATE_LIMIT_RPM <= 0:
        return
    client = request.client.host if request.client else "unknown"
    now = time.monotonic()
    async with _rate_lock:
        hits = [t for t in _client_hits.get(client, []) if now - t < 60.0]
        if len(hits) >= RATE_LIMIT_RPM:
            _client_hits[client] = hits
            raise HTTPException(
                status_code=429,
                detail="Rate limit exceeded. Slow down.",
            )
        hits.append(now)
        _client_hits[client] = hits
        # Keep the table from growing without bound.
        if len(_client_hits) > 256:
            for key in list(_client_hits):
                if not any(now - t < 60.0 for t in _client_hits[key]):
                    del _client_hits[key]


async def access_guard(request: Request) -> None:
    """IP allowlist + bearer token + rate limit, in that order."""
    client = request.client.host if request.client else "unknown"
    if not client_allowed(client):
        LOG.warning("rejected request from non-allowed address %s", client)
        raise HTTPException(status_code=403, detail="Client address is not allowed.")
    auth_guard(request)
    await rate_limit_guard(request)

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
    """Reject requests that do not carry the shared gateway token.

    The token is the only thing standing between a stranger on the LAN and
    the owner's GPU, so it is compared in constant time and never logged.
    """
    if not REQUIRE_AUTH:
        return
    if not GATEWAY_TOKEN:
        LOG.error("REQUIRE_AUTH is on but GATEWAY_TOKEN is empty - refusing every request.")
        raise HTTPException(status_code=503, detail="Gateway token is not configured.")
    header = request.headers.get("authorization", "")
    token = header[7:].strip() if header.lower().startswith("bearer ") else ""
    if not token or not hmac.compare_digest(token, GATEWAY_TOKEN):
        client = request.client.host if request.client else "unknown"
        LOG.warning("rejected unauthenticated request from %s for %s", client, request.url.path)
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
    """Convert a WAV payload to MP3.

    Two encoders are tried, in order:

    1. The ffmpeg binary, when it is on PATH.
    2. The pure-Python ``lameenc`` binding, which needs no external binary.

    ffmpeg is frequently installed per-user (WinGet, homebrew, apt), so it is
    not on the PATH of a service running as SYSTEM. Falling through to
    lameenc keeps the endpoint serving real MP3 instead of silently
    returning WAV under an "audio/mpeg" header.
    """
    if shutil.which("ffmpeg"):
        with tempfile.TemporaryDirectory() as tmp:
            wav_path = Path(tmp) / "in.wav"
            mp3_path = Path(tmp) / "out.mp3"
            wav_path.write_bytes(wav_bytes)
            proc = subprocess.run(
                ["ffmpeg", "-y", "-i", str(wav_path), "-codec:a", "libmp3lame", "-b:a", "128k", str(mp3_path)],
                capture_output=True,
            )
            if proc.returncode == 0 and mp3_path.exists():
                return mp3_path.read_bytes()
            LOG.warning("ffmpeg failed (%s); trying lameenc", proc.stderr.decode(errors="ignore")[-300:])

    encoded = wav_to_mp3_lame(wav_bytes)
    if encoded is not None:
        return encoded

    LOG.warning("no MP3 encoder available; returning WAV")
    return wav_bytes


def wav_to_mp3_lame(wav_bytes: bytes) -> Optional[bytes]:
    """Encode a WAV payload to MP3 with the pure-Python lameenc binding."""
    try:
        import io
        import wave

        import lameenc
    except Exception:  # noqa: BLE001 - the encoder is optional
        return None

    try:
        with wave.open(io.BytesIO(wav_bytes), "rb") as handle:
            channels = handle.getnchannels()
            sample_rate = handle.getframerate()
            sample_width = handle.getsampwidth()
            frames = handle.readframes(handle.getnframes())
        if sample_width != 2:
            LOG.warning("expected 16-bit PCM, got %d bytes per sample", sample_width)
            return None

        encoder = lameenc.Encoder()
        encoder.set_bit_rate(128)
        encoder.set_in_sample_rate(sample_rate)
        encoder.set_channels(channels)
        encoder.set_quality(2)
        # lameenc wants the raw PCM bytes, not a typed array.
        return bytes(encoder.encode(frames))
    except Exception as exc:  # noqa: BLE001 - the encoder is optional
        LOG.warning("lameenc failed (%s); falling back to WAV", exc)
        return None


def audio_media_type(audio: bytes) -> str:
    """Return the content type that matches the actual payload.

    The MP3 encoder is best-effort: without ffmpeg the gateway still serves
    the raw WAV. Declaring "audio/mpeg" for a WAV payload makes clients pick
    the wrong decoder, so sniff the container instead of assuming.
    """
    if audio[:4] == b"RIFF" and audio[8:12] == b"WAVE":
        return "audio/wav"
    return "audio/mpeg"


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
        "indextts": {"enabled": INDEXTTS_ENABLED, "version": INDEXTTS_VERSION, "checkpoints": INDEXTTS_CHECKPOINTS},
        "translate": {"base_url": TRANSLATE_BASE_URL, "model": TRANSLATE_MODEL, "key_present": bool(TRANSLATE_API_KEY)},
        "voices": list_voices(),
        "cache_mb": round(cache_size_mb(), 1),
    }


@app.get("/v1/voices")
async def voices(request: Request) -> dict[str, Any]:
    await access_guard(request)
    return {"voices": list_voices(), "default": DEFAULT_VOICE}


@app.post("/audio/transcriptions")
async def transcriptions(
    request: Request,
    file: UploadFile = File(...),
    model: str = Form("whisper-v3-turbo"),
    response_format: str = Form("json"),
    language: str = Form(""),
) -> JSONResponse:
    await access_guard(request)
    audio_bytes = await file.read()
    if not audio_bytes:
        raise HTTPException(status_code=400, detail="Empty audio payload.")
    text = await whisper_engine.transcribe(audio_bytes)
    LOG.info("transcribed %d bytes -> %d chars", len(audio_bytes), len(text))
    return JSONResponse({"text": text})


@app.post("/chat/completions")
async def chat_completions(request: Request) -> JSONResponse:
    await access_guard(request)
    payload = await request.json()
    result = await proxy_chat_completion(payload)
    return JSONResponse(result)


@app.post("/audio/speech")
async def speech(request: Request) -> Response:
    await access_guard(request)
    payload = await request.json()
    text = str(payload.get("input") or payload.get("text") or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="Missing 'input'.")
    # Lumeo sends `voice_id` (Kyma shape); the OpenAI shape uses `voice`.
    voice_id = str(payload.get("voice_id") or payload.get("voice") or DEFAULT_VOICE).strip()
    if not INDEXTTS_ENABLED:
        raise HTTPException(status_code=503, detail="IndexTTS is disabled on this gateway.")
    voice_path = voice_path_for(voice_id)

    key = tts_cache_key(voice_id, text)
    cached = TTS_CACHE_DIR / f"{key}.mp3"
    if cached.exists():
        LOG.info("tts cache hit %s", key[:12])
        payload_bytes = cached.read_bytes()
        return Response(payload_bytes, media_type=audio_media_type(payload_bytes))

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
    return Response(audio, media_type=audio_media_type(audio))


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
             WHISPER_MODEL, WHISPER_DEVICE, INDEXTTS_ENABLED, TRANSLATE_BASE_URL)
    if VOICES_DIR.exists():
        LOG.info("voices available: %s", list_voices())
    else:
        LOG.warning("no voices directory at %s; TTS will 404 until you add one", VOICES_DIR)
    prune_cache()
    if REQUIRE_AUTH:
        if not GATEWAY_TOKEN:
            LOG.error("REQUIRE_AUTH=1 but GATEWAY_TOKEN is empty: every request will be rejected.")
        else:
            LOG.info("bearer token required")
    else:
        LOG.warning("REQUIRE_AUTH=0: the gateway accepts unauthenticated requests.")
    if ALLOWED_IPS:
        LOG.info("client allowlist: %s", ALLOWED_IPS)
    else:
        LOG.warning("ALLOWED_IPS is empty: every address on the network may try to connect.")


def main() -> None:
    import uvicorn

    uvicorn.run(app, host=HOST, port=PORT, log_level=os.environ.get("LOG_LEVEL", "info").lower())


if __name__ == "__main__":
    main()
