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
import math
import os
import queue
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import threading
import time
import wave
from pathlib import Path
from typing import Any, AsyncIterator, Optional

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response, StreamingResponse

LOG = logging.getLogger("lumeo.gateway")
logging.basicConfig(
    level=os.environ.get("LOG_LEVEL", "INFO").upper(),
    format="%(asctime)s %(levelname)s %(name)s: %(message)s",
)


def _sanitise_no_proxy() -> str:
    """Strip the brackets httpx cannot parse out of NO_PROXY.

    httpx turns every NO_PROXY entry into a mount key. It does not accept a
    bracketed IPv6 address, so an entry like "[::1]" falls through to the
    wildcard branch and becomes "all://*[::1]". The URL parser then reads
    "]1]" as a port and every request dies with

        InvalidURL: Invalid port: ':1]'

    before it ever leaves the process. The symptom is a gateway error that
    looks like a network problem but never touches the network: the failure
    is fast, and the provider is never asked anything.

    Clash Verge writes such an entry into the system environment. Removing
    the brackets is enough: httpx puts them back when it builds the mount
    key.

    Both spellings of the variable are cleaned, and a value that carries no
    brackets is left exactly as it is. The environment is corrected as well,
    so that any other httpx client in this process is spared the same trap.

    On Windows the environment is case-insensitive, so "NO_PROXY" and
    "no_proxy" are the same slot there; both spellings are still visited so
    that the function behaves the same on every platform.
    """
    cleaned_any = ""
    for name in ("NO_PROXY", "no_proxy"):
        raw = os.environ.get(name)
        if not raw:
            continue
        if "[" not in raw:
            if not cleaned_any:
                cleaned_any = raw
            continue
        cleaned = ",".join(
            part.strip()[1:-1]
            if part.strip().startswith("[") and part.strip().endswith("]")
            else part.strip()
            for part in raw.split(",")
            if part.strip()
        )
        if cleaned != raw:
            LOG.warning(
                "Rewrote %s: httpx cannot parse a bracketed IPv6 entry in it, "
                "and every request would fail with \"Invalid port\". "
                "Use the bare address instead of [address].",
                name,
            )
            os.environ[name] = cleaned
        cleaned_any = cleaned
    return cleaned_any


_sanitise_no_proxy()

# --------------------------------------------------------------------------
# Configuration
# --------------------------------------------------------------------------

WHISPER_MODEL = os.environ.get("WHISPER_MODEL", "large-v3")
WHISPER_DEVICE = os.environ.get("WHISPER_DEVICE", "cuda")
WHISPER_COMPUTE_TYPE = os.environ.get("WHISPER_COMPUTE_TYPE", "float16")
WHISPER_BEAM_SIZE = int(os.environ.get("WHISPER_BEAM_SIZE", "5"))
WHISPER_LANGUAGE = os.environ.get("WHISPER_LANGUAGE", "").strip() or None

# --- Which ASR engine the gateway uses --------------------------------------
#
# "whisper" is faster-whisper (large-v3 by default). "funasr" is the Alibaba
# DAMO toolkit (SenseVoiceSmall + FSMN-VAD + CT-Punc).
#
# Both run in this process and both can be loaded at the same time; the
# gateway keeps the selection switchable so a rollback is one env var, not a
# redeploy. SenseVoice is the default because it handles Chinese punctuation
# and proper nouns measurably better than Whisper on the same audio, and it
# answers faster.
ASR_ENGINE = os.environ.get("ASR_ENGINE", "funasr").strip().lower()

# FunASR model set. SenseVoiceSmall is a non-autoregressive model that also
# emits emotion and audio-event tags; FSMN-VAD splits long recordings into
# segments and CT-Punc restores punctuation.
FUNASR_MODEL = os.environ.get("FUNASR_MODEL", "iic/SenseVoiceSmall")
FUNASR_VAD_MODEL = os.environ.get("FUNASR_VAD_MODEL", "fsmn-vad")
FUNASR_PUNC_MODEL = os.environ.get("FUNASR_PUNC_MODEL", "ct-punc")
# Speaker embeddings (CAM++) add anonymous speaker labels to each segment.
# Off by default: it costs another model in VRAM and most callers only need
# the text.
FUNASR_SPK_MODEL = os.environ.get("FUNASR_SPK_MODEL", "").strip()
FUNASR_DEVICE = os.environ.get("FUNASR_DEVICE", WHISPER_DEVICE).strip()
# "auto" lets FunASR pick the language from the audio. An explicit code
# ("zh", "en", "ja", "ko", "yue") forces it.
FUNASR_LANGUAGE = os.environ.get("FUNASR_LANGUAGE", "auto").strip() or "auto"
# Where the model weights are cached. Kept off the default ModelScope path so
# a native Windows run can point it at a directory it can actually write to.
FUNASR_CACHE = os.environ.get("FUNASR_CACHE", "").strip()
# Point ModelScope at that place right away.
#
# ModelScope reads the cache path when it is imported, and a test imports
# the module before anything else runs. Setting it here rather than inside
# the load function is what stops the tests from trying to download into
# the default cache, which is not writable on this machine.
if FUNASR_CACHE:
    os.environ["MODELSCOPE_CACHE"] = FUNASR_CACHE
# Seconds of audio per batch. Larger batches use more VRAM but keep the GPU
# busy; 60 is the value the upstream examples use.
FUNASR_BATCH_SIZE_S = int(os.environ.get("FUNASR_BATCH_SIZE_S", "60"))
# SenseVoice already restores punctuation through its own ITN pass. Adding
# CT-Punc on top of it makes every mark appear twice ("你好，，，世界"), so the
# punctuation model is only used when the ASR model needs one. Paraformer
# has no ITN and does need it.
#
# Set to 1 to force CT-Punc on even with SenseVoice, or to 0 to force it off.
FUNASR_FORCE_PUNC = os.environ.get("FUNASR_FORCE_PUNC", "").strip()


def _funasr_needs_punc() -> bool:
    """Decide whether the CT-Punc model joins the pipeline.

    SenseVoice does its own inverse text normalisation, punctuation
    included, so a second punctuation pass duplicates every mark.
    Paraformer emits bare text and needs the extra model.
    """
    if FUNASR_FORCE_PUNC in ("1", "true", "yes", "on"):
        return True
    if FUNASR_FORCE_PUNC in ("0", "false", "no", "off"):
        return False
    return "sensevoice" not in FUNASR_MODEL.lower()

# MiniMax (or any OpenAI-compatible provider) used for translation.
TRANSLATE_BASE_URL = os.environ.get(
    "TRANSLATE_BASE_URL", "https://api.minimaxi.com/v1"
).rstrip("/")
TRANSLATE_API_KEY = os.environ.get("TRANSLATE_API_KEY", "").strip()
# MiniMax retired "MiniMax-M2" and "MiniMax-M2.1"; asking for them now
# answers 404 (2069 "no longer available"). "MiniMax-M2.5" and
# "MiniMax-M2.7" stopped being served on 2026-11-18 and only answer
# through a compatibility entry point, and they put their thinking inside
# the content. "MiniMax-M3.1-Flash" is the one to use: its content is
# clean, and it caches the most.
TRANSLATE_MODEL = os.environ.get("TRANSLATE_MODEL", "MiniMax-M3.1-Flash")
# How much the model is asked to think before it answers.
#
# Translating a line of subtitles needs no thinking at all, but the model
# writes it out anyway, and those tokens are charged at the rate of an
# answer. Measured on this gateway's own prompt, asking for the least
# took the completion from 346 down to 162, with the translation itself
# unchanged: the numbers still came out as they went in, and the
# characters were still simplified.
#
# The provider is told "low" rather than "none" because "none" is not
# something this model understands: it answers with nothing at all.
TRANSLATE_REASONING_EFFORT = os.environ.get("TRANSLATE_REASONING_EFFORT", "low").strip()
# Optional: force a specific model on the way through to the provider.
TRANSLATE_MODEL_OVERRIDE = os.environ.get("TRANSLATE_MODEL_OVERRIDE", "").strip()
# Optional proxy for the translation call only, e.g. http://127.0.0.1:7890.
# The provider is the one part of the pipeline that leaves the machine, so
# it is also the one part that a broken route or a TUN-mode proxy on the
# host can break. Setting this routes that call through the proxy without
# touching the local ASR and TTS paths.
TRANSLATE_PROXY = os.environ.get("TRANSLATE_PROXY", "").strip()
# Verify the provider's TLS certificate. Turn this off only for a provider
# that serves a certificate the host does not trust.
TRANSLATE_VERIFY_TLS = os.environ.get("TRANSLATE_VERIFY_TLS", "1").strip().lower() not in (
    "0",
    "false",
    "no",
    "off",
)


def _parse_fallback_providers(raw: str) -> list[dict[str, str]]:
    """Parse the TRANSLATE_FALLBACKS setting.

    The format is one provider per line:
        base_url|api_key|model
    Lines that do not have all three parts are ignored rather than half-used.
    """
    out: list[dict[str, str]] = []
    for line in (raw or "").splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        parts = line.split("|")
        if len(parts) < 3:
            continue
        base_url, api_key, model = parts[0].strip(), parts[1].strip(), parts[2].strip()
        if not base_url or not api_key or not model:
            continue
        out.append({"base_url": base_url.rstrip("/"), "api_key": api_key, "model": model})
    return out


def _fallback_providers() -> list[dict[str, str]]:
    """The backup providers configured for this gateway."""
    return _parse_fallback_providers(os.environ.get("TRANSLATE_FALLBACKS", "").strip())


TRANSLATE_FALLBACKS = _fallback_providers()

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
# Emotion references are separate clips: the timbre comes from the voice
# reference, the delivery from the emotion reference. Keeping them in their
# own directory stops the two from being confused.
EMOTIONS_DIR = Path(os.environ.get("EMOTIONS_DIR", "/models/emotions"))
DEFAULT_VOICE = os.environ.get("DEFAULT_VOICE", "default")

# Audio output
#
# The extension asks for mp3 by default because it is small enough to move over
# a LAN, but the player can also decode wav, opus and flac without a decoder
# library, and pcm16 is the cheapest to produce (no encoder at all).
AUDIO_FORMATS = ("mp3", "wav", "opus", "flac", "pcm")
DEFAULT_AUDIO_FORMAT = os.environ.get("DEFAULT_AUDIO_FORMAT", "mp3").strip().lower()
# Sample rate for the formats the gateway produces itself (wav, pcm, opus).
AUDIO_SAMPLE_RATE = int(os.environ.get("AUDIO_SAMPLE_RATE", "24000"))
# Speed is applied to the synthesised waveform, not to the model, so it costs
# nothing extra on the GPU.
DEFAULT_SPEED = float(os.environ.get("DEFAULT_SPEED", "1.0"))
MIN_SPEED = float(os.environ.get("MIN_SPEED", "0.5"))
MAX_SPEED = float(os.environ.get("MAX_SPEED", "2.0"))
# Streaming: when the client asks for it, the gateway emits audio chunks as
# soon as they are ready instead of waiting for the whole sentence.
TTS_STREAM_CHUNK_FRAMES = int(os.environ.get("TTS_STREAM_CHUNK_FRAMES", "2400"))
TTS_STREAM_QUEUE_SIZE = int(os.environ.get("TTS_STREAM_QUEUE_SIZE", "8"))

# Cache + server
CACHE_DIR = Path(os.environ.get("CACHE_DIR", "/cache"))
TTS_CACHE_DIR = CACHE_DIR / "tts"
MAX_CACHE_MB = int(os.environ.get("MAX_CACHE_MB", "2048"))
TTS_MAX_WAIT_SECONDS = float(os.environ.get("TTS_MAX_WAIT_SECONDS", "60"))
HOST = os.environ.get("HOST", "0.0.0.0")
PORT = int(os.environ.get("PORT", "8000"))


def _lan_addresses() -> list[str]:
    """The addresses of this machine that a machine on the same network can use.

    A caller that wants to reach the gateway without going through a
    tunnel has to type an address, and the only one that works is the
    one this machine has on that network. The gateway knows which those
    are, and saying them saves the caller from having to find them.

    The address that carries the traffic for a tunnel is not one of
    these, and neither is an address that only this machine can use.
    """
    try:
        import socket

        found: set[str] = set()

        def keep(address: str) -> None:
            # 127.x is this machine alone, and 169.254.x is what a machine
            # gives itself when it has no address of its own. Neither can
            # be reached from another machine.
            if address.startswith("127.") or address.startswith("169.254."):
                return
            # 198.18.x is reserved for the testing of networks, and on
            # this machine it belongs to a virtual adapter. It answers
            # here but nothing else on the network can reach it.
            if address.startswith("198.18.") or address.startswith("198.19."):
                return
            found.add(address)

        # The name of the machine resolves to one address on the network
        # it is on, which is the one that matters.
        try:
            for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
                keep(info[4][0])
        except OSError:
            pass
        # And whatever the machine was given on its interfaces.
        try:
            import subprocess

            result = subprocess.run(
                ["ip", "-4", "-o", "addr", "show"],
                capture_output=True,
                text=True,
                timeout=5,
            )
            for line in (result.stdout or "").splitlines():
                parts = line.split()
                if "inet" in parts:
                    keep(parts[parts.index("inet") + 1].split("/")[0])
        except Exception:
            pass
        return sorted(found)
    except Exception:
        return []


LAN_ADDRESSES = _lan_addresses()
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
# The largest upload the gateway accepts. The audio is decoded into memory,
# so this is what keeps one request from using the whole machine.
MAX_UPLOAD_MB = int(os.environ.get("MAX_UPLOAD_MB", "50") or 50)
# The longest text the synthesiser will take. IndexTTS holds the GPU for
# as long as it takes to speak the text, and a runaway request can hold
# it for minutes. The timeout exists, but a limit answers in a
# millisecond instead of minutes.
MAX_SPEECH_CHARS = int(os.environ.get("MAX_SPEECH_CHARS", "2000") or 2000)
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


# --------------------------------------------------------------------------
# Concurrency, per kind of work
# --------------------------------------------------------------------------
#
# The gateway does three different kinds of work, and they use different
# things:
#
#   transcription   the speech recogniser, one model instance
#   translation     a request to the provider
#   speech          the synthesiser, one model instance
#
# A global limit of one would make the whole gateway serial: a translation
# would wait behind a transcription, and the extension's pipeline, which
# overlaps the steps, would lose the overlap.
#
# A limit per kind keeps each kind to what the hardware and the provider can
# take, and lets the kinds overlap. The extension sends one request of each
# kind at a time, so one per kind is enough for it, and a second client
# waits its turn instead of failing.
#
# The limits are configurable because the right number depends on the
# machine: a bigger card can take more transcriptions at once.
#
#   TRANSCRIBE_CONCURRENCY=1  SPEECH_CONCURRENCY=1  TRANSLATE_CONCURRENCY=2

def _limit_from_env(name: str, default: int = 1) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        LOG.warning("%s is not a number (%r); using %d", name, raw, default)
        return default
    return max(1, value)


# Warm the models at startup so the first request does not pay for it.
# Off means the first request is slow, which through a tunnel can mean it
# gives up before the answer arrives.
WARMUP_ON_STARTUP = os.environ.get("WARMUP_ON_STARTUP", "1").strip().lower() not in (
    "0", "false", "no", "off",
)

TRANSCRIBE_CONCURRENCY = _limit_from_env("TRANSCRIBE_CONCURRENCY", 1)
SPEECH_CONCURRENCY = _limit_from_env("SPEECH_CONCURRENCY", 1)
# The translation is a call to a provider outside this machine, so it does not
# take any of the machine's own work. Measured at the provider: six
# translations sent at once all came back in one to two seconds, side by
# side, with no queue. The limit of two was therefore not protecting the
# provider, it was making the caller wait: six chunks took two and a half,
# three and a half and eleven seconds, in three rounds of two.
TRANSLATE_CONCURRENCY = _limit_from_env("TRANSLATE_CONCURRENCY", 8)

# One semaphore per kind. A request of one kind never waits for another kind.
_work_semaphores = {
    "transcription": asyncio.Semaphore(TRANSCRIBE_CONCURRENCY),
    "translation": asyncio.Semaphore(TRANSLATE_CONCURRENCY),
    "speech": asyncio.Semaphore(SPEECH_CONCURRENCY),
}


def work_slot(kind: str):
    """The semaphore for one kind of work.

    A slot that is taken is waited for, not refused. The queue that builds up
    behind it is the client's problem to pace, and a refused request would
    show up as an error the extension has to guess the cause of.
    """
    return _work_semaphores[kind]


async def access_guard(request: Request) -> None:
    """IP allowlist + bearer token + rate limit, in that order."""
    client = request.client.host if request.client else "unknown"
    if not client_allowed(client):
        LOG.warning("rejected request from non-allowed address %s", client)
        raise HTTPException(status_code=403, detail="Client address is not allowed.")
    auth_guard(request)
    await rate_limit_guard(request)
    _check_upload_size(request)


def _check_upload_size(request: Request) -> None:
    """Reject a body that is larger than the gateway accepts.

    The audio is read into memory and decoded, so an oversized upload is a
    way to use a lot of this machine's memory for no result. The header
    is checked first because it costs nothing.
    """
    limit = MAX_UPLOAD_MB * 1024 * 1024
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > limit:
        raise HTTPException(
            status_code=413,
            detail=f"Upload is larger than {MAX_UPLOAD_MB} MB.",
        )


async def _read_audio(file: UploadFile) -> bytes:
    """Read the uploaded audio, refusing anything oversized.

    The Content-Length header is only a claim, so the bytes that actually
    arrived are counted as well.
    """
    audio_bytes = await file.read()
    limit = MAX_UPLOAD_MB * 1024 * 1024
    if len(audio_bytes) > limit:
        raise HTTPException(
            status_code=413,
            detail=f"Upload is larger than {MAX_UPLOAD_MB} MB.",
        )
    if not audio_bytes:
        raise HTTPException(status_code=400, detail="Empty audio payload.")
    return audio_bytes


TTS_CACHE_DIR.mkdir(parents=True, exist_ok=True)

app = FastAPI(title="Lumeo self-hosted gateway", version="1.0.0")


@app.middleware("http")
async def limit_upload_size(request: Request, call_next):
    """Refuse an oversized body before it is read.

    The check has to happen here rather than in the endpoint. FastAPI
    parses a multipart body into a temporary file before the endpoint
    function runs, so a check inside the handler has already paid for the
    whole upload. Here the Content-Length header is enough to turn the
    request away, and the body is never read at all.
    """
    declared = request.headers.get("content-length")
    limit = MAX_UPLOAD_MB * 1024 * 1024
    if declared and declared.isdigit() and int(declared) > limit:
        return JSONResponse(
            status_code=413,
            content={"detail": f"Upload is larger than {MAX_UPLOAD_MB} MB."},
        )
    return await call_next(request)

# The browser extension runs on somebody else's page, so the gateway has to
# say that it is willing to be called from there. Without these headers the
# browser refuses to hand the answer to the extension, and the request
# hangs instead of failing.
#
# The origins are configurable because the extension may be used on any
# site, and the gateway may also be reached from the options page.
CORS_ORIGINS = [
    origin.strip()
    for origin in os.environ.get("CORS_ORIGINS", "*").split(",")
    if origin.strip()
]
if CORS_ORIGINS:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=CORS_ORIGINS,
        # The extension sends a bearer token, not a cookie, so credentials
        # are not needed and a wildcard origin stays possible.
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
        # The private network check: a page on the open internet may not
        # reach an address on the local network without the server saying
        # so, and this is what it says.
        allow_private_network=True,
    )


# --------------------------------------------------------------------------
# Lazily loaded models
# --------------------------------------------------------------------------


class WhisperEngine:
    """faster-whisper wrapper. Loaded on first use so the container starts fast."""

    def __init__(self) -> None:
        self._model = None
        self._lock = asyncio.Lock()
        # A second lock, for the inference itself.
        #
        # The model is not safe to call concurrently: CTranslate2 reads its
        # weights through a decoder that a second call would corrupt, and the
        # failure looks like a request that never comes back rather than an
        # error. The load lock above does not help, because by the time the
        # model is loaded there is nothing left to serialise.
        #
        # Two clients sending audio at the same time therefore have to wait
        # for each other. The extension sends one transcription at a time and
        # overlaps the other steps, so this costs a little waiting and saves
        # the whole run.
        self._infer_lock = asyncio.Lock()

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
            # One transcription at a time. See the note on _infer_lock.
            async with self._infer_lock:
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


# One lock for every model that moves weights onto the GPU.
#
# The recogniser and the synthesiser each place their weights on the device
# when they load. Doing that at the same time corrupts the move: PyTorch
# raises "Cannot copy out of meta tensor" when two models are placed on the
# device concurrently, and the request that lost the race answers with a
# 500. A single lock around both loads makes the two placements happen one
# after the other.
_gpu_placement_lock = asyncio.Lock()


def _strip_emojis(text: str) -> str:
    """Remove the emotion and event emoji that SenseVoice's postprocessor adds.

    FunASR's rich_transcription_postprocess turns emotion tags into emoji
    ("<|ANGRY|>" becomes "😡"). For a dubbing pipeline that is noise: the
    emoji ends up in the subtitle text and in the translated script.

    The tags themselves carry more information than the emoji does, so they
    are stripped rather than converted. The emoji set is small and fixed
    (six emotions, eight events), so an explicit list is used instead of a
    range scan that would also catch emoji in the transcribed words.
    """
    if not text:
        return text
    for ch in (
        "\U0001F630",  # 😰 anxious
        "\U0001F621",  # 😡 angry
        "\U0001F614",  # 😔 sad
        "\U0001F60A",  # 😊 happy
        "\U0001F922",  # 🤢 disgusted
        "\U0001F62E",  # 😮 surprised
        "\U0001F62D",  # 😢 crying
        "\U0001F3B8",  # 🎼 bgm
        "\U0001F927",  # 🤧 sneeze
        "\U0001F637",  # 😷 mask
        "\U0001F600",  # 😀 speech
        "\U0001F44F",  # 👏 applause
    ):
        text = text.replace(ch, "")
    return text


def _join_words_by_reference(words: list, reference: str) -> str:
    """Put words back together the way the recording wrote them.

    The recogniser returns one entry per character for a language written
    without spaces, and one entry per word for a language written with
    them. A number is the awkward case: "1500" comes back as four entries,
    one per digit, and a language written with spaces puts a space
    between them, so the number is written "1 5 0 0".

    The recording itself says how the words are written. When two entries
    are next to each other in it without anything between them, they are
    one word and nothing is put between them.
    """
    text = [str(w) for w in words]
    if not text:
        return ""
    if not reference:
        return " ".join(text)

    # Where each word sits in the recording. The words are found in order,
    # so a word that appears twice is found in the right place.
    #
    # A word that is not found is not a word of the recording any more: a
    # cut can take the first half of a number away, and what is left is
    # "00" where the recording says "1500". The word is then set apart
    # from the one before it, because nothing says they were written
    # together.
    positions: list[int] = []
    at = 0
    for word in text:
        found = reference.find(word, at)
        if found < 0:
            positions.append(-1)
            continue
        positions.append(found)
        at = found + len(word)
    for index, word in enumerate(text):
        if positions[index] >= 0 or not word:
            continue
        # The word is a part of a longer one. The longer one is found
        # instead, and the part is put where it sits in it.
        here = reference.find(word, at - len(word) if at > len(word) else 0)
        if here >= 0:
            positions[index] = here

    out: list[str] = []
    for index, word in enumerate(text):
        if not out:
            out.append(word)
            continue
        previous = "".join(out)
        here = positions[index]
        before = positions[index - 1]
        # Two entries that are written next to each other in the recording
        # are one word, so nothing is put between them.
        if here >= 0 and before >= 0:
            between = reference[before + len(text[index - 1]):here]
            if not between and word and not word[0].isspace():
                out.append(word)
                continue
        out.append(" " + word)
    return "".join(out).replace("\u0001", "")


def _join_words(words: list, reference: str = "", whole: bool = False) -> str:
    """Put a sentence back together from the words the model returned.

    The recogniser returns one entry per character for a language that is
    written without spaces, and one entry per word for a language that is
    written with them. The second kind carries its own leading space, so
    joining them with a space would double it, and joining them with
    nothing would glue a sentence written with spaces into one long word.

    The rule that works for both: the sentence decides. A sentence whose
    words carry no spaces anywhere is written without them, and a space
    between its words would be wrong. A sentence whose words carry spaces
    is written with them, and a space belongs between two words unless
    one of them already has it or the first ends in punctuation.

    The words do not always carry the spaces themselves. The model can
    return the words of a sentence written with spaces without any of
    them holding one, and the sentence only shows up as spaced in the
    text the model returns alongside them. So the text of the whole
    recording is passed in as well, and it decides whether this
    sentence is one that is written with spaces.
    """
    text = [str(w) for w in words]
    if not text:
        return ""
    spaced = any(w.startswith(" ") or " " in w for w in text)
    if not spaced and reference:
        # The words carry no spaces, but the text of the recording does,
        # so the words are of a language written with spaces and the
        # spaces were left out of them.
        #
        # Only when the two texts have the same words in the same order.
        # The reference is the whole recording and the words are one
        # sentence of it, so a reference that does not contain these
        # words says nothing about how these words are written, and
        # guessing from it would put spaces into a language that has
        # none.
        #
        # "whole" says the words are the whole of the recording, or a part
        # of it that was cut out of the middle. A cut can break a word in
        # two, so the words that were kept do not appear in the text of
        # the whole as one string, and this test cannot be used on them.
        # The text of the whole has already decided, and the words that
        # were kept are of the same language.
        flat = "".join(text)
        reference_flat = "".join(str(reference).split())
        if whole or (flat and flat in reference_flat):
            spaced = " " in reference
    if not spaced:
        # A language written without spaces: nothing to put between the
        # words, because there is nothing between them.
        return "".join(text)

    out: list[str] = []
    for word in text:
        if not out:
            out.append(word)
            continue
        previous = "".join(out)
        if word.startswith(" ") or previous.endswith((" ", "\n")):
            out.append(word)
        elif previous.endswith("\u0001"):
            # A full stop ended the previous sentence, so this word starts
            # a new one and is set apart from it.
            out.append(" " + word)
        elif len(word) == 1 and word in "'\u2019\u2018\"-.,!?;:\u3001\uff0c\uff01\uff1f\uff1b\uff1a":
            # The punctuation is an entry of its own. It belongs to the
            # word before it and to the word after it both, so neither
            # side takes a space from it.
            #
            # A full stop is the one that ends a sentence, and the word
            # after it starts a new one, so that word is set apart.
            out.append(word)
            if word in ".!?\uff01\uff1f":
                # The word after a full stop starts a new sentence, so it
                # is set apart. The space is added when that word comes,
                # not here, so that it is not added twice.
                out.append("\u0001")
        elif previous[-1] in ".,!?;:'\"\u2019\u2018-\u3001\uff0c\uff01\uff1f\uff1b\uff1a":
            # The text so far ended with punctuation or with a mark that
            # belongs to a word.
            #
            # Some punctuation ends a sentence and some holds it
            # together, and the two take a different space. A full stop
            # ends the sentence and the next word starts a new one, so a
            # space belongs after it. A comma, a colon and the like hold
            # the sentence together and take none.
            #
            # A mark that belongs to a word, such as the apostrophe in a
            # contraction, takes no space either: the word after it is
            # the rest of the word it started.
            if previous[-1] in ".!?\uff01\uff1f" and word[0] not in ".!?\uff01\uff1f":
                out.append(" " + word)
            else:
                out.append(word)
        elif word[0] in "'\u2019\u2018\"-\u2013":
            # A mark that begins a word and belongs to it: a dash inside
            # a word. A space here would split the word in two.
            out.append(word)
        else:
            out.append(" " + word)
    return "".join(out).replace("\u0001", "")



def _is_spaced_word(char: str) -> bool:
    """Whether a character is one that is written with a space beside it."""
    if not char.isalnum():
        return False
    # Chinese, Japanese and Korean are written without spaces.
    return not ("\u3000" <= char <= "\u9fff" or "\uff00" <= char <= "\uffef")



def _collapse_punctuation(text: str) -> str:
    """Collapse runs of the same punctuation mark into one.

    A punctuation model running on top of a model that already punctuates
    turns "你好，世界" into "你好，，，世界". Collapsing runs of the same
    mark fixes that without touching the text between them.

    A run of different marks is left alone: "！？" is two marks and stays
    two marks.
    """
    if not text:
        return text
    marks = "，。！？；：、,.!?;:"
    out: list[str] = []
    for ch in text:
        if out and ch in marks and out[-1] == ch:
            continue
        out.append(ch)
    return "".join(out)


class FunASREngine:
    """Alibaba DAMO FunASR wrapper (SenseVoiceSmall + FSMN-VAD + CT-Punc).

    Loaded on first use so the container starts fast, exactly like the
    WhisperEngine above. The two engines can be loaded side by side in the
    same process; ASR_ENGINE picks which one the /audio/transcriptions
    endpoint calls.

    FunASR wants a file path or a numpy array plus a sample rate, so the
    uploaded bytes are written to a temp file first. The model reads the
    file itself, which also means ffmpeg-less decoding of the formats
    FunASR supports (wav, mp3, m4a, flac, ogg).
    """

    def __init__(self) -> None:
        self._model = None
        self._lock = asyncio.Lock()

    async def load(self):
        if self._model is not None:
            return self._model
        async with self._lock:
            if self._model is not None:
                return self._model
            from funasr import AutoModel

            if FUNASR_CACHE:
                os.environ.setdefault("MODELSCOPE_CACHE", FUNASR_CACHE)
            use_punc = _funasr_needs_punc()
            LOG.info(
                "loading funasr %s (vad=%s punc=%s) on %s",
                FUNASR_MODEL,
                FUNASR_VAD_MODEL,
                FUNASR_PUNC_MODEL if use_punc else "off",
                FUNASR_DEVICE,
            )
            kwargs: dict[str, Any] = {
                "model": FUNASR_MODEL,
                "vad_model": FUNASR_VAD_MODEL,
                "device": FUNASR_DEVICE,
                "disable_update": True,
            }
            # Only add the punctuation model when the ASR model needs one.
            # SenseVoice does its own ITN; Paraformer does not.
            if use_punc:
                kwargs["punc_model"] = FUNASR_PUNC_MODEL
            if FUNASR_SPK_MODEL:
                kwargs["spk_model"] = FUNASR_SPK_MODEL
            # The model download blocks; keep it off the event loop. The lock
            # keeps this placement apart from the synthesiser's.
            async with _gpu_placement_lock:
                self._model = await asyncio.to_thread(
                    AutoModel, **kwargs
                )
            LOG.info("funasr ready")
            return self._model

    async def transcribe(self, audio_bytes: bytes) -> str:
        model = await self.load()
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as fh:
            fh.write(audio_bytes)
            path = fh.name
        try:
            def _run():
                return model.generate(
                    input=path,
                    language=FUNASR_LANGUAGE,
                    batch_size_s=FUNASR_BATCH_SIZE_S,
                    merge_vad=True,
                    merge_length_s=15,
                    use_itn=True,
                )

            result = await asyncio.to_thread(_run)
        finally:
            try:
                os.unlink(path)
            except OSError:
                pass

        if not result:
            return ""
        # The raw text carries the model's own tags (<|zh|>, <|NEUTRAL|>,
        # <|BGM|>, ...). Strip them so the caller gets plain text, matching
        # what the Whisper engine returns.
        try:
            from funasr.utils.postprocess_utils import (
                rich_transcription_postprocess,
            )

            return _collapse_punctuation(
                _strip_emojis(rich_transcription_postprocess(result[0]["text"]))
            ).strip()
        except Exception:  # noqa: BLE001 - fall back to the raw string
            LOG.warning("funasr postprocess failed, returning raw text")
            return str(result[0].get("text", "")).strip()

    async def transcribe_segments(self, audio_bytes: bytes) -> list[dict]:
        """Return the segment list, when the caller wants timings.

        Each entry carries start/end in milliseconds and the text of that
        stretch. The plain /audio/transcriptions endpoint does not use
        this; it exists for callers that need to know when a sentence
        ended, which is what a robot needs before it answers.

        Two shapes are available from the model and this uses whichever
        the run produced:

        * ``sentence_info`` - one entry per sentence, with a speaker
          label. It needs a punctuation model in the pipeline.
        * ``words`` + ``timestamp`` - one entry per character with its
          timing. SenseVoice returns these without a punctuation model,
          and the sentences are rebuilt here by splitting on punctuation.

        A robot dialogue client wants the second shape by default: it is
        available with SenseVoice alone and does not cost another model.
        """
        model = await self.load()
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as fh:
            fh.write(audio_bytes)
            path = fh.name
        try:
            def _run():
                return model.generate(
                    input=path,
                    language=FUNASR_LANGUAGE,
                    batch_size_s=FUNASR_BATCH_SIZE_S,
                    merge_vad=True,
                    merge_length_s=15,
                    use_itn=True,
                    output_timestamp=True,
                )

            result = await asyncio.to_thread(_run)
        finally:
            try:
                os.unlink(path)
            except OSError:
                pass

        segments: list[dict] = []
        if not result:
            return segments
        try:
            from funasr.utils.postprocess_utils import (
                rich_transcription_postprocess,
            )

            payload = result[0]

            # Preferred shape: per-sentence entries with speaker labels.
            for sent in payload.get("sentence_info") or []:
                segments.append(
                    {
                        "start": sent.get("start", 0),
                        "end": sent.get("end", 0),
                        "text": _collapse_punctuation(
                            _strip_emojis(
                                rich_transcription_postprocess(
                                    sent.get("sentence", sent.get("text", ""))
                                )
                            )
                        ).strip(),
                        "speaker": sent.get("spk"),
                    }
                )
            if segments:
                return segments

            # Fallback shape: rebuild sentences from the per-character
            # timing. The words carry the tags, so the text is rebuilt
            # from the words themselves rather than from the tagged
            # string, which would not line up with the timings.
            words = payload.get("words") or []
            stamps = payload.get("timestamp") or []
            if not words or not stamps:
                return segments

            # The text the model returned alongside the words. It is the
            # one place where the spaces of a language written with them
            # are certain to be, so it decides how the words are joined.
            reference_text = ""
            try:
                reference_text = str(
                    rich_transcription_postprocess(payload.get("text", "")) or ""
                )
            except Exception:  # noqa: BLE001 - the words are enough on their own
                reference_text = str(payload.get("text", "") or "")

            current: list[str] = []
            start_ms: Optional[int] = None
            end_ms: Optional[int] = None

            def _flush() -> None:
                nonlocal current, start_ms, end_ms
                text = _join_words(current, reference_text).strip()
                if text and start_ms is not None:
                    segments.append(
                        {
                            "start": start_ms,
                            "end": end_ms if end_ms is not None else start_ms,
                            "text": text,
                            "speaker": None,
                        }
                    )
                current = []
                start_ms = None
                end_ms = None

            for word, stamp in zip(words, stamps):
                if isinstance(stamp, (list, tuple)) and len(stamp) >= 2:
                    w_start, w_end = int(stamp[0]), int(stamp[1])
                else:
                    w_start = w_end = int(stamp)
                if start_ms is None:
                    start_ms = w_start
                end_ms = w_end
                current.append(str(word))
                # A punctuation mark ends the sentence.
                if str(word) in "。！？!?，,；;：:":
                    _flush()
            _flush()
        except Exception:  # noqa: BLE001 - a missing field is not a failure
            LOG.warning("funasr segment extraction failed")
        return segments

    async def transcribe_words(self, audio_bytes: bytes) -> list[dict]:
        """Return the words with their own timings, when the caller wants them.

        The sentences of the segments endpoint are put together from the
        words, and a sentence does not always begin or end on a word
        boundary. A caller that is joining two recordings that overlap has
        to cut at a word, or it cuts a word in half.

        Each entry carries the word and the start and end of it in
        milliseconds, measured from the beginning of the audio that was
        sent:
            [{"word": "Because", "start": 750, "end": 930}, ...]

        Each entry also carries the text of the words joined together the
        way they belong, in "text". A caller that has cut the list at a
        word can use that to put the words back together without having
        to know whether the language is written with spaces: a language
        written without them must not grow a space between its
        characters.

        That text is the same for every word, so a list of twenty-eight
        words carries it twenty-eight times. A caller that is told the
        text of the whole already, and only wants the words and their
        timings, asks for it not to be repeated and the answer is a
        seventh of its size.
        """
        model = await self.load()
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as fh:
            fh.write(audio_bytes)
            path = fh.name
        try:
            def _run():
                return model.generate(
                    input=path,
                    language=FUNASR_LANGUAGE,
                    batch_size_s=FUNASR_BATCH_SIZE_S,
                    merge_vad=True,
                    merge_length_s=15,
                    use_itn=True,
                    output_timestamp=True,
                )

            result = await asyncio.to_thread(_run)
        finally:
            try:
                os.unlink(path)
            except OSError:
                pass

        out: list[dict] = []
        if not result:
            return out
        try:
            payload = result[0]
            words = payload.get("words") or []
            stamps = payload.get("timestamp") or []
            # The text the model returned alongside the words. It is the
            # one place where the spaces of a language written with them
            # are certain to be, so it decides how the words are joined.
            reference_text = ""
            try:
                from funasr.utils.postprocess_utils import (
                    rich_transcription_postprocess,
                )

                reference_text = str(
                    rich_transcription_postprocess(payload.get("text", "")) or ""
                )
            except Exception:  # noqa: BLE001 - the words are enough on their own
                reference_text = str(payload.get("text", "") or "")

            for word, stamp in zip(words, stamps):
                if isinstance(stamp, (list, tuple)) and len(stamp) >= 2:
                    w_start, w_end = int(stamp[0]), int(stamp[1])
                else:
                    w_start = w_end = int(stamp)
                out.append(
                    {
                        "word": str(word),
                        "start": w_start,
                        "end": w_end,
                    }
                )
            # The whole of it, joined the way it belongs, so a caller
            # that cuts the list can put the words back together without
            # having to know whether the language is written with spaces.
            #
            # The way it belongs is the way the recording wrote it: a
            # number that came back one digit at a time is one number.
            # Joining it any other way would put a space between the
            # digits, and the words that are cut afterwards would be cut
            # with that wrong text as their guide.
            if out:
                joined = _join_words_by_reference(
                    [w["word"] for w in out], reference_text
                )
                for entry in out:
                    entry["text"] = joined
        except Exception:  # noqa: BLE001 - a missing field is not a failure
            LOG.warning("funasr word extraction failed")
        return out


def _is_part_of_one_word(texts: list[str]) -> bool:
    """Are these words written next to each other part of one word?

    A language written with spaces puts a space between its words, so two
    words that are written next to each other there are one word that the
    recogniser split in two: "1500" comes back as "1", "5", "0", "0".

    A language written without spaces puts nothing between its words, and
    there every character is its own word. Two characters written next to
    each other there are two words, not one that was split, and treating
    them as one would make the cut give nothing back at all: it walks
    back to the first character and the boundary keeps everything.

    So a run of words written next to each other belongs together when
    something in it is written with letters or digits. A number or an
    English word can be split by the recogniser, and the pieces belong
    together. A Chinese character cannot be split, so a run made only of
    them is a run of separate words.
    """
    joined = "".join(texts)
    if not joined:
        return False
    return any(ch.isdigit() or ("a" <= ch.lower() <= "z") for ch in joined)


def _keep_whole_words(all_words: list[dict], kept: list[dict], reference: str) -> list[dict]:
    """Keep the words that were kept and the ones they are part of.

    The words are found in the recording, one after another. When a word
    that was kept sits inside a longer word there, the longer word is
    kept as well: a cut in the middle of a number would otherwise leave
    the number in two pieces.

    Every word of the recording is looked at, not only the ones that were
    kept, because the part of a word that was cut away is what shows that
    the word was cut in the first place.
    """
    if not kept or not all_words:
        return kept

    text = [str(w.get("word") or "") for w in all_words]
    positions: list[int] = []
    at = 0
    for word in text:
        found = reference.find(word, at)
        if found < 0:
            positions.append(-1)
            continue
        positions.append(found)
        at = found + len(word)

    kept_ids = {id(w) for w in kept}
    first_kept = None
    for index, word in enumerate(all_words):
        if id(word) not in kept_ids:
            continue
        if first_kept is None:
            first_kept = index
        # The word is written next to the one before it in the recording,
        # so they are one word, and the one before it belongs with it.
        if index > 0 and positions[index - 1] >= 0 and positions[index] >= 0:
            between = reference[positions[index - 1] + len(text[index - 1]):positions[index]]
            # The word is written next to the one before it in the
            # recording, so they are one word. The one before it belongs
            # with it, and the ones before that as well, as long as they
            # are written next to each other too.
            if not between:
                back = index - 1
                while back > 0 and positions[back - 1] >= 0:
                    gap = reference[positions[back - 1] + len(text[back - 1]):positions[back]]
                    if gap:
                        break
                    back -= 1
                # The words that are written next to each other are only one
                # word if they are digits of a number or letters of a word.
                # In a language written without spaces every character stands
                # on its own, and they are not one word that was split.
                if _is_part_of_one_word(text[back:index + 1]) and back < first_kept:
                    first_kept = back
    if first_kept is None:
        return kept
    return all_words[first_kept:]


def _cut_words_at(
    words: list[dict],
    boundary_ms: int,
    reference_text: str = "",
) -> tuple[str, list[dict]]:
    """Keep the words that belong after a boundary, and join them.

    A chunk of dubbing is recorded with the tail of the one before it
    put in front, so the same words are heard twice. The tail belongs to
    the chunk before, and the part that follows the boundary belongs to
    this one.

    A word that reaches past the boundary is kept whole, because the
    repeat holds all of it: the chunk before had only part of it, so it
    comes back whole here.

    The words are joined with the rule that says whether the language is
    written with spaces, so a language written without them does not grow
    a space between its characters.
    """
    kept = [w for w in words if int(w.get("end") or 0) > boundary_ms]
    if not kept:
        return "", []

    # A cut can fall in the middle of a word, and the part of the word
    # that is left over is read as a word of its own. A number is the
    # awkward case: the recogniser gives one digit at a time, so "1500"
    # comes back as four entries and a cut between them leaves "00".
    #
    # The recording says where the words are. When the word that was kept
    # is part of a longer word in the recording, the longer word is kept
    # as well, so that the number is not left in two pieces.
    if reference_text:
        kept = _keep_whole_words(words, kept, reference_text)
    # The text the words were joined into before the cut says whether the
    # language is written with spaces. Without it a language written with
    # them would lose the space between its words.
    #
    # The words that were kept are only part of the recording, so they do
    # not appear in the text of the whole as one string and the rule that
    # asks whether they do cannot be used here. The text of the whole has
    # already decided that, and the words that were kept are of the same
    # language, so they are joined the same way.
    reference = reference_text
    if not reference:
        for entry in words:
            if entry.get("text"):
                reference = str(entry.get("text"))
                break
    # The recording says how the words are written, so the words that are
    # kept are put together the way they were written there. A number that
    # the recogniser gave one digit at a time is one word again.
    text = _join_words_by_reference(
        [str(w.get("word") or "") for w in kept],
        reference,
    ).strip()
    return text, kept


class _StreamError:
    """Carries an exception from the streaming thread back to the event loop."""

    def __init__(self, error: BaseException) -> None:
        self.error = error


def _samples_to_float(data: Any) -> list[float]:
    """Normalise a chunk of samples into floats in [-1, 1].

    IndexTTS yields int16 torch tensors clamped to +-32767, and numpy arrays
    of the same scale. The streaming consumer below multiplies by 32767 when
    it turns the samples back into PCM, so they have to arrive scaled down.
    """
    if data is None:
        return []
    if hasattr(data, "detach"):
        data = data.detach().cpu().numpy()
    if hasattr(data, "numpy"):
        data = data.numpy()
    if isinstance(data, (bytes, bytearray)):
        import array

        pcm = array.array("h")
        pcm.frombytes(bytes(data))
        return [v / 32768.0 for v in pcm]
    if hasattr(data, "tolist"):
        data = data.tolist()
    if not isinstance(data, (list, tuple)):
        return []
    if data and isinstance(data[0], (list, tuple)):
        data = data[0]
    out: list[float] = []
    for value in data:
        try:
            f = float(value)
        except (TypeError, ValueError):
            continue
        # A value that is already in the int16 range is scaled down; one that
        # is already a normalised float is left alone.
        if f > 1.0 or f < -1.0:
            f = f / 32768.0
        out.append(f)
    return out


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
            # Same lock as the recogniser: see _gpu_placement_lock.
            async with _gpu_placement_lock:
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

    def _infer_kwargs(
        self,
        voice_path: str,
        text: str,
        out_path: str,
        emotion_path: str = "",
        emotion_alpha: float = 1.0,
        speed: float = 1.0,
    ) -> dict[str, Any]:
        kwargs = {
            "spk_audio_prompt": voice_path,
            "text": text,
            "lang": INDEXTTS_LANG,
            "output_path": out_path,
            "verbose": False,
        }
        # The emotion reference is separate from the voice reference: the
        # timbre comes from one clip and the delivery from another. It is
        # optional and only sent when a file really exists.
        if emotion_path and Path(emotion_path).exists():
            kwargs["emo_audio_prompt"] = emotion_path
            kwargs["emo_alpha"] = max(0.0, min(1.0, emotion_alpha))
        elif INDEXTTS_USE_EMO and EMO_AUDIO_PATH and Path(EMO_AUDIO_PATH).exists():
            kwargs["emo_audio_prompt"] = EMO_AUDIO_PATH
        # IndexTTS-2.5 speaks at a controllable rate. Older builds do not know
        # the argument, so it is added only for 2.5 and only when it differs
        # from the default.
        #
        # The two scales run opposite ways. The gateway's "speed" is a
        # playback rate: 2.0 means twice as fast, so the audio gets shorter.
        # IndexTTS's "duration_factor" scales the target length instead:
        # 2.0 means twice as long, so the audio gets slower. The conversion
        # therefore inverts the value.
        #
        # The argument is named duration_factor, not speed. Passing speed= to
        # infer() lands in **generation_kwargs and breaks the synthesis.
        if INDEXTTS_VERSION == "2.5" and abs(speed - 1.0) >= 1e-3:
            duration_factor = 1.0 / max(0.5, min(2.0, speed))
            kwargs["duration_factor"] = duration_factor
        return kwargs

    def _infer_blocking(
        self,
        voice_path: str,
        text: str,
        out_path: str,
        emotion_path: str = "",
        emotion_alpha: float = 1.0,
        speed: float = 1.0,
    ) -> None:
        self._tts.infer(
            **self._infer_kwargs(voice_path, text, out_path, emotion_path, emotion_alpha, speed)
        )

    def _infer_stream_blocking(
        self,
        voice_path: str,
        text: str,
        out_path: str,
        emotion_path: str = "",
        emotion_alpha: float = 1.0,
        speed: float = 1.0,
    ):
        """Run IndexTTS in streaming mode and yield WAV chunks.

        IndexTTS-2.5 exposes streaming through ``infer(..., stream_return=True)``,
        which delegates to ``infer_generator``. The flag is ``stream_return``;
        passing ``stream=True`` would land in **generation_kwargs and break
        the synthesis.

        The generator yields ``(sampling_rate, wav_data)`` tuples. The
        streaming consumer downstream wants float samples in [-1, 1]: it does
        the resampling, the speed change and the encoding itself. Older
        builds do not know the argument, so the caller falls back to the
        one-shot path.
        """
        kwargs = self._infer_kwargs(voice_path, text, out_path, emotion_path, emotion_alpha, speed)
        kwargs["stream_return"] = True
        source = self._tts.infer(**kwargs)
        for item in source:
            if item is None:
                # The generator yields the silence padding as None.
                continue
            if isinstance(item, tuple) and len(item) == 2:
                # (sampling_rate, wav_data) - only produced when the caller
                # asked for no output file.
                _rate, data = item
                if hasattr(data, "numpy"):
                    data = data.numpy()
                yield _samples_to_float(data)
            elif hasattr(item, "detach"):
                # A torch tensor of int16 samples. The generator clamps to
                # +-32767, so the values are scaled down to [-1, 1] here.
                yield _samples_to_float(item.detach().cpu().numpy())
            elif isinstance(item, (bytes, bytearray)):
                # A build that streams raw bytes instead of samples.
                yield bytes(item)
            else:
                yield _samples_to_float(item)

    async def synthesize(
        self,
        voice_path: str,
        text: str,
        emotion_path: str = "",
        emotion_alpha: float = 1.0,
        speed: float = 1.0,
    ) -> bytes:
        """Return the raw WAV payload for the given text."""
        await self.load()
        async with self._lock:
            with tempfile.TemporaryDirectory() as tmp:
                out_path = str(Path(tmp) / "out.wav")
                await asyncio.to_thread(
                    self._infer_blocking,
                    voice_path,
                    text,
                    out_path,
                    emotion_path,
                    emotion_alpha,
                    speed,
                )
                wav = Path(out_path)
                if not wav.exists():
                    raise RuntimeError("IndexTTS produced no output file")
                return wav.read_bytes()

    async def stream_synthesize(
        self,
        voice_path: str,
        text: str,
        queue_size: int = TTS_STREAM_QUEUE_SIZE,
        emotion_path: str = "",
        emotion_alpha: float = 1.0,
        speed: float = 1.0,
    ) -> AsyncIterator[bytes]:
        """Yield WAV chunks of the synthesised audio as they become available.

        The generator form of IndexTTS produces the waveform incrementally, so
        the first audio reaches the player while the rest is still being
        computed. That is what turns a 5 second wait into a 1 second wait.

        Falls back to the one-shot path when the installed IndexTTS build does
        not support streaming, so the endpoint always produces audio.
        """
        await self.load()
        loop = asyncio.get_running_loop()
        queue: asyncio.Queue = asyncio.Queue(maxsize=max(1, queue_size))

        def _push(item: Any) -> None:
            """Hand one item to the event loop.

            ``put_nowait`` raises when the queue is full, and that exception
            would land inside the event loop's callback where it kills the
            stream. Blocking the producer thread instead keeps every chunk
            and only slows the synthesis down, which is the right trade: a
            missing chunk is a hole in the sentence.
            """
            def _put() -> None:
                try:
                    queue.put_nowait(item)
                except asyncio.QueueFull:
                    # The consumer is slower than the synthesis. Hand the
                    # item over through a plain blocking call on the loop.
                    asyncio.run_coroutine_threadsafe(queue.put(item), loop)

            loop.call_soon_threadsafe(_put)

        def _pump() -> None:
            """Run the blocking generator and push its output into the queue."""
            try:
                with tempfile.TemporaryDirectory() as tmp:
                    out_path = str(Path(tmp) / "out.wav")
                    for chunk in self._infer_stream_blocking(
                        voice_path, text, out_path, emotion_path, emotion_alpha, speed
                    ):
                        if not chunk:
                            continue
                        _push(chunk)
                wav = Path(out_path)
                if wav.exists():
                    # Some builds only write the file and never yield.
                    _push(wav.read_bytes())
            except TypeError:
                # The installed build does not accept `stream`; run it the old
                # way so the client still gets audio.
                LOG.info("IndexTTS build has no streaming mode; falling back")
                try:
                    with tempfile.TemporaryDirectory() as tmp:
                        out_path = str(Path(tmp) / "out.wav")
                        self._infer_blocking(
                            voice_path, text, out_path, emotion_path, emotion_alpha, speed
                        )
                        wav = Path(out_path)
                        if wav.exists():
                            _push(wav.read_bytes())
                except Exception as exc:  # noqa: BLE001
                    LOG.exception("IndexTTS synthesis failed")
                    _push(_StreamError(exc))
            except Exception as exc:  # noqa: BLE001
                LOG.exception("IndexTTS streaming synthesis failed")
                _push(_StreamError(exc))
            finally:
                _push(None)

        async with self._lock:
            task = asyncio.create_task(asyncio.to_thread(_pump))
            try:
                while True:
                    item = await queue.get()
                    if item is None:
                        break
                    if isinstance(item, _StreamError):
                        raise item.error
                    yield item
            finally:
                if not task.done():
                    task.cancel()


whisper_engine = WhisperEngine()
funasr_engine = FunASREngine()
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


def voice_label(voice_id: str) -> str:
    """A readable name for a voice id.

    The ids follow the ``<language>_<gender>_<number>`` convention that
    ``scripts/fetch-voices.sh`` installs, so the label can be derived without
    shipping a name table. The language is the important part: the reference
    clip decides the accent of the dub, and a user picking "zh_female_1" for
    an English video has to be told what it sounds like.
    """
    stem = str(voice_id or "")
    languages = {
        "zh": "中文",
        "en": "英文",
        "ja": "日文",
        "es": "西语",
        "ar": "阿语",
        "ko": "韩语",
        "fr": "法语",
        "de": "德语",
    }
    genders = {"female": "女声", "male": "男声", "long": "长句"}
    parts = stem.split("_")
    lang = languages.get(parts[0].lower()) if parts else None
    gender = genders.get(parts[1].lower()) if len(parts) > 1 else None
    if lang and gender:
        return f"{lang}{gender}"
    if lang:
        return lang
    return stem


def list_voices() -> list[dict[str, str]]:
    """Every reference clip the gateway can clone, with a readable label."""
    if not VOICES_DIR.exists():
        return []
    out = []
    for path in sorted(VOICES_DIR.glob("*.wav")):
        out.append({"id": path.stem, "name": voice_label(path.stem)})
    return out


def list_emotions() -> list[str]:
    """The emotion references that can be paired with any voice."""
    if not EMOTIONS_DIR.exists():
        return []
    return sorted(p.stem for p in EMOTIONS_DIR.glob("*.wav"))


def emotion_path_for(emotion_id: str) -> str:
    """Resolve an emotion id to a reference clip, or "" when there is none.

    The emotion reference is optional. An unknown id is not an error: the
    request falls back to the emotion of the voice reference itself.
    """
    safe = "".join(ch for ch in (emotion_id or "") if ch.isalnum() or ch in "-_.")
    if not safe:
        return ""
    candidate = EMOTIONS_DIR / f"{safe}.wav"
    if candidate.exists():
        return str(candidate)
    return ""


def tts_cache_key(voice_id: str, text: str) -> str:
    digest = hashlib.sha256(f"{voice_id}\u0001{text}".encode("utf-8")).hexdigest()
    return digest


# How often the cache was of use, and how often it was not.
#
# The size of the cache says how much is kept, not whether any of it is
# found. A cache that is never found takes up room and saves nothing,
# and that cannot be told from the size alone.
_TTS_CACHE_HITS = 0
_TTS_CACHE_MISSES = 0
# A miss that is not a miss: a rendering at another speed or another
# pitch was asked for, and the rule keeps those out of the cache. Those
# are not renderings that could have been found, and counting them as
# misses says the cache is not working when it is behaving as it was
# told to.
_TTS_CACHE_NOT_APPLICABLE = 0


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


# --------------------------------------------------------------------------
# Audio helpers
# --------------------------------------------------------------------------


def _read_wav(wav_bytes: bytes) -> tuple[int, int, bytes]:
    """Return (sample_rate, channels, pcm16 frames) of a WAV payload."""
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        channels = wf.getnchannels()
        rate = wf.getframerate()
        width = wf.getsampwidth()
        frames = wf.readframes(wf.getnframes())
    if width != 2:
        # IndexTTS writes 16-bit PCM. Anything else is unexpected, but we can
        # still hand the bytes to ffmpeg, so do not fail here.
        return rate, channels, frames
    return rate, channels, frames


def _write_wav(rate: int, channels: int, frames: bytes) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(channels)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        wf.writeframes(frames)
    return buf.getvalue()


def _resample_linear(frames: bytes, channels: int, src_rate: int, dst_rate: int) -> bytes:
    """Resample 16-bit PCM with linear interpolation.

    IndexTTS emits 22050 Hz. The browser can play anything, but the player
    wants one rate for every format it may receive, so the gateway normalises.
    """
    if src_rate == dst_rate or not frames:
        return frames
    total = len(frames) // 2 // channels
    if total == 0:
        return frames
    samples = struct.unpack(f"<{total * channels}h", frames[: total * channels * 2])
    out_total = int(round(total * dst_rate / src_rate))
    if out_total <= 0:
        return b""
    out: list[int] = []
    step = src_rate / dst_rate
    for index in range(out_total):
        position = index * step
        left = int(position)
        right = min(left + 1, total - 1)
        frac = position - left
        for channel in range(channels):
            a = samples[left * channels + channel]
            b = samples[right * channels + channel]
            out.append(int(a + (b - a) * frac))
    return struct.pack(f"<{len(out)}h", *out)


def _change_speed(frames: bytes, channels: int, speed: float) -> bytes:
    """Resample 16-bit PCM to change the playback speed.

    Changing the speed this way also shifts the pitch, which is what every
    "speed" knob in a media player does unless it has a proper time-stretcher.
    """
    if abs(speed - 1.0) < 1e-3 or not frames:
        return frames
    total = len(frames) // 2 // channels
    if total == 0:
        return frames
    samples = struct.unpack(f"<{total * channels}h", frames)
    out_total = max(1, int(round(total / speed)))
    out: list[int] = []
    step = speed
    for index in range(out_total):
        position = index * step
        left = int(position)
        if left >= total - 1:
            # Near the end, hold the final sample rather than reading past it.
            left = max(0, total - 1)
            right = left
            frac = 0.0
        else:
            right = left + 1
            frac = position - left
        for channel in range(channels):
            a = samples[left * channels + channel]
            b = samples[right * channels + channel]
            value = a + (b - a) * frac
            value = max(-32768, min(32767, int(value)))
            out.append(value)
    return struct.pack(f"<{len(out)}h", *out)


def normalize_speed(value: Any) -> float:
    """Clamp a requested speed into the supported range."""
    try:
        speed = float(value)
    except (TypeError, ValueError):
        return DEFAULT_SPEED
    if not math.isfinite(speed):
        return DEFAULT_SPEED
    return max(MIN_SPEED, min(MAX_SPEED, speed))


def normalize_format(value: Any) -> str:
    """Map a requested response format onto one the gateway can produce."""
    fmt = str(value or "").strip().lower()
    if fmt in ("", "default"):
        fmt = DEFAULT_AUDIO_FORMAT
    if fmt not in AUDIO_FORMATS:
        fmt = DEFAULT_AUDIO_FORMAT
    return fmt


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

    Opus travels inside an Ogg container, and its first four bytes are the
    word "OggS". Saying "audio/mpeg" for that makes a client look for a
    frame header that is not there, which is why the payload has to be
    looked at rather than guessed from the format that was asked for.
    """
    if audio[:4] == b"RIFF" and audio[8:12] == b"WAVE":
        return "audio/wav"
    if audio[:4] == b"OggS":
        # Opus inside an Ogg container. The type says so, because a client
        # that reads the container needs to be told it is Opus rather than
        # another codec that also travels in Ogg.
        return "audio/ogg;codecs=opus"
    if audio[:3] == b"ID3" or (len(audio) > 1 and audio[0] == 0xFF and audio[1] & 0xE0 == 0xE0):
        return "audio/mpeg"
    return "audio/mpeg"


def _ffmpeg_encode(wav_bytes: bytes, fmt: str, bitrate_kbps: int = 0) -> Optional[bytes]:
    """Encode a WAV payload into one of the compressed formats via ffmpeg.

    A bit rate may be asked for. Speech does not need much: the words come
    out the same at a quarter of the usual rate, and on a slow link every
    byte of the reply is paid for twice, once going out and once coming
    back.
    """
    if not shutil.which("ffmpeg"):
        return None
    codec_args = {
        "mp3": ["-codec:a", "libmp3lame", "-b:a", "128k"],
        "opus": ["-codec:a", "libopus", "-b:a", "64k"],
        "flac": ["-codec:a", "flac"],
    }.get(fmt)
    if codec_args and bitrate_kbps > 0 and fmt in ("mp3", "opus"):
        # Opus is only asked for a rate the encoder will take: below the
        # floor the encoder either refuses or produces something that
        # cannot be read.
        # Opus does not do well below about twenty-four kilobits a second:
        # the encoder reaches for a bigger frame and the file grows.
        floor = 24 if fmt == "opus" else 32
        ceiling = 64 if fmt == "opus" else 320
        wanted = max(floor, min(ceiling, bitrate_kbps))
        codec_args = ["-codec:a", "libopus" if fmt == "opus" else "libmp3lame", "-b:a", f"{wanted}k"]
    if not codec_args:
        return None
    suffix = f".{fmt}"
    with tempfile.TemporaryDirectory() as tmp:
        wav_path = Path(tmp) / "in.wav"
        out_path = Path(tmp) / f"out{suffix}"
        wav_path.write_bytes(wav_bytes)
        proc = subprocess.run(
            ["ffmpeg", "-y", "-i", str(wav_path), *codec_args, str(out_path)],
            capture_output=True,
        )
        if proc.returncode != 0 or not out_path.exists():
            LOG.warning(
                "ffmpeg failed to encode %s (%s)",
                fmt,
                proc.stderr.decode(errors="ignore")[-300:],
            )
            return None
        return out_path.read_bytes()


def _cache_applies(speed: float, pitch: float) -> bool:
    """Whether a rendering of this speed and pitch is looked for at all.

    The cache holds a rendering at the default speed and the default
    pitch. One at another speed is made again, and that is the rule
    working, not the cache failing.
    """
    return abs(speed - 1.0) < 1e-3 and abs(pitch) < 1e-3


def _why_the_cache_was_not_used(speed: float, pitch: float, fmt: str) -> str:
    """Why this rendering was not taken from the cache.

    The count of misses says that something was not found. The reason it
    was not found is what makes the count mean something.
    """
    if abs(speed - 1.0) >= 1e-3:
        return f"the speed is {speed:.3f}, not 1"
    if abs(pitch) >= 1e-3:
        return f"the pitch is {pitch:.3f}, not 0"
    return "it was not in the cache"


def _cache_suffix(fmt: str, content_type: str = "") -> str:
    """The name a rendering of this format is kept under.

    The name says what the bytes really are, so that a machine without
    ffmpeg does not store a WAV under a .mp3 name, and so that the one
    that is asked for is the one that is found.
    """
    if fmt == "mp3" or content_type == "audio/mpeg":
        return "mp3"
    if fmt == "opus" or content_type == "audio/ogg;codecs=opus":
        return "opus"
    if fmt == "flac" or content_type == "audio/flac":
        return "flac"
    if fmt == "wav" or content_type == "audio/wav":
        return "wav"
    return "wav"


def encode_audio(
    wav_bytes: bytes,
    fmt: str = "mp3",
    speed: float = 1.0,
    sample_rate: int = AUDIO_SAMPLE_RATE,
    bitrate_kbps: int = 0,
) -> tuple[bytes, str]:
    """Turn a synthesised WAV into the requested format.

    Returns (payload, content_type). The speed is applied to the waveform
    before encoding, so it costs nothing on the GPU.
    """
    fmt = normalize_format(fmt)
    speed = normalize_speed(speed)

    try:
        rate, channels, frames = _read_wav(wav_bytes)
    except (wave.Error, EOFError):
        LOG.warning("synthesised audio is not a readable WAV; returning it as-is")
        return wav_bytes, "audio/wav"

    if abs(speed - 1.0) >= 1e-3:
        frames = _change_speed(frames, channels, speed)
    if rate != sample_rate:
        frames = _resample_linear(frames, channels, rate, sample_rate)
        rate = sample_rate
    normalised = _write_wav(rate, channels, frames)

    if fmt == "wav":
        return normalised, "audio/wav"
    if fmt == "pcm":
        # Raw 16-bit little-endian samples, no header. Smallest possible
        # payload, and the browser can feed it straight into an AudioBuffer.
        return frames, "audio/L16"
    if fmt == "opus":
        encoded = _ffmpeg_encode(normalised, "opus", bitrate_kbps)
        if encoded is not None:
            # Opus travels inside an Ogg container. The type says which
            # codec it is, because Ogg carries more than one.
            return encoded, "audio/ogg;codecs=opus"
        LOG.warning("opus encoding unavailable; falling back to WAV")
        return normalised, "audio/wav"
    if fmt == "flac":
        encoded = _ffmpeg_encode(normalised, "flac")
        if encoded is not None:
            return encoded, "audio/flac"
        LOG.warning("flac encoding unavailable; falling back to WAV")
        return normalised, "audio/wav"
    # mp3
    encoded = _ffmpeg_encode(normalised, "mp3", bitrate_kbps)
    if encoded is not None:
        return encoded, "audio/mpeg"
    # No ffmpeg, but the pure-Python encoder may still be installed.
    encoded = wav_to_mp3_lame(normalised)
    if encoded is not None:
        return encoded, "audio/mpeg"
    LOG.warning("mp3 encoding unavailable; falling back to WAV")
    return normalised, "audio/wav"


def _translate_client() -> Any:
    """An httpx client configured for the translation provider.

    The provider is the only part of the gateway that talks to the outside
    world, so it gets its own knobs: an optional proxy for a host whose
    route to the provider is broken, and an optional switch for a provider
    whose certificate the host does not trust.
    """
    import httpx

    kwargs: dict[str, Any] = {
        "timeout": float(os.environ.get("TRANSLATE_TIMEOUT", "60")),
        "verify": TRANSLATE_VERIFY_TLS,
    }
    if TRANSLATE_PROXY:
        kwargs["proxy"] = TRANSLATE_PROXY
    # httpx reads the proxy and NO_PROXY settings from the environment on
    # every client it builds. Feeding it a NO_PROXY it cannot parse breaks
    # the request before it leaves the process. The helper also corrects the
    # environment, so this is a safety net for a value changed at runtime.
    _sanitise_no_proxy()
    return httpx.AsyncClient(**kwargs)


async def _post_to_provider(
    base_url: str,
    api_key: str,
    model: str,
    body: dict[str, Any],
) -> Any:
    """Send one chat completion and return the parsed answer.

    Raises httpx.HTTPError when the provider cannot be reached, and
    HTTPException when it answered with an error or with something that is
    not JSON.
    """
    import httpx

    url = f"{base_url}/chat/completions"
    try:
        async with _translate_client() as client:
            response = await client.post(
                url,
                headers={
                    "Authorization": f"Bearer {api_key}",
                    "Content-Type": "application/json",
                },
                json=body,
            )
    except httpx.HTTPError as exc:
        # A bare 500 tells the user nothing. The usual cause is that the
        # host cannot reach the provider at all -- a TLS problem, a proxy
        # that is not set for httpx, or a firewall. Say so.
        LOG.warning("could not reach the translation provider at %s: %s", url, exc)
        raise
    if response.status_code >= 400:
        LOG.warning("translate provider returned %s: %s", response.status_code, response.text[:300])
        # The provider answers a full plan with the same status code it uses
        # for a busy one, so a caller that waits for a busy one would wait
        # for a plan that has run out. The plan is told apart by what the
        # provider wrote, and it is given a status of its own so that
        # waiting and topping up are not confused for one another.
        if _is_plan_exhausted(response.text):
            raise HTTPException(
                status_code=402,
                detail=(
                    "The translation plan has run out of its allowance. "
                    "Waiting does not help; the plan has to be topped up. "
                    + response.text[:300]
                ),
            )
        raise HTTPException(status_code=response.status_code, detail=response.text[:500])
    try:
        return response.json()
    except ValueError as exc:
        # A provider can answer 200 with something that is not JSON -- an
        # HTML error page from a middlebox, for instance. That is not a
        # gateway fault and it must not look like one.
        LOG.error(
            "translation provider returned a body that is not JSON (content-type=%s): %s",
            response.headers.get("content-type"),
            response.text[:300],
        )
        raise HTTPException(
            status_code=502,
            detail=(
                "Translation provider returned a non-JSON body "
                f"(content-type: {response.headers.get('content-type')}): {response.text[:200]}"
            ),
        ) from exc


_THINK_BLOCK = re.compile(r"<think>.*?</think>\s*", re.DOTALL | re.IGNORECASE)


def _strip_thinking(payload: Any) -> Any:
    """Remove a reasoning model's thinking from a chat completion.

    Some models put their reasoning inline in the content rather than in a
    separate field, wrapped in <think>...</think>. The extension hands that
    straight to the speech synthesiser, so the dub would read the model's
    private notes aloud before the translation.

    Only the thinking is removed; the translation itself is untouched.
    """
    if not isinstance(payload, dict):
        return payload
    choices = payload.get("choices")
    if not isinstance(choices, list):
        return payload
    for choice in choices:
        if not isinstance(choice, dict):
            continue
        message = choice.get("message")
        if not isinstance(message, dict):
            continue
        content = message.get("content")
        if isinstance(content, str) and "<think>" in content.lower():
            message["content"] = _THINK_BLOCK.sub("", content).strip()
    return payload


_USAGE_LOCK = threading.Lock()
_usage: dict[str, int] = {"requests": 0, "prompt": 0, "completion": 0, "reasoning": 0, "cached": 0}
# What this run has spent, next to the total across every run.
_session_usage: dict[str, int] = {"requests": 0, "prompt": 0, "completion": 0, "reasoning": 0, "cached": 0}
# When this process started, so that the rate of spending can be given per
# hour. The rate of a run that started five minutes ago says little, but it
# does say whether it is burning quickly.
_PROCESS_STARTED_AT = time.time()


def _readable_time(when: float) -> str:
    """A time a person can read, in the time of the machine.

    A number of seconds since 1970 is a number without a unit that a
    person has to work out. The same time written out can be read.
    """
    try:
        import datetime

        return datetime.datetime.fromtimestamp(when).astimezone().strftime(
            "%Y-%m-%d %H:%M:%S %Z"
        )
    except Exception:
        return ""



def _read_git_commit() -> str:
    """The commit this process was started from.

    A change that is on the disk but not in the running process looks exactly
    like a change that does not work. The answer to "is the new code running
    on the server?" should be read rather than guessed, so the commit is
    reported by the health endpoint.

    A checkout that is not there, or a machine without git, gives an empty
    answer rather than an error: the gateway has to start either way.
    """
    try:
        import subprocess

        repo = Path(__file__).resolve().parent.parent
        result = subprocess.run(
            ["git", "rev-parse", "--short", "HEAD"],
            cwd=str(repo),
            capture_output=True,
            text=True,
            timeout=5,
        )
        if result.returncode != 0:
            return ""
        return (result.stdout or "").strip()
    except Exception:
        return ""


_GIT_COMMIT = _read_git_commit()

# The published MiniMax rates, per thousand tokens. They are read from the
# environment because they change and because another provider bills
# differently. The reasoning tokens count as output, which is the rate that
# makes them expensive, and the cached input counts a tenth of a fresh one.
INPUT_PRICE = float(os.environ.get("PRICE_INPUT_PER_K", "1.0"))
CACHED_INPUT_PRICE = float(os.environ.get("PRICE_CACHED_INPUT_PER_K", "0.1"))
OUTPUT_PRICE = float(os.environ.get("PRICE_OUTPUT_PER_K", "4.0"))

# The provider never says how much of the plan is left -- it just stops
# answering. The plan's own allowance is known to whoever pays for it, so
# it can be set here and the remaining amount worked out from the total.
#
# The allowance is compared against what this run has spent, not against
# the total across every run. The total only grows, so a comparison with
# it reads the same every time it is looked at, and a number that is
# always in the red tells nobody anything. The run starts at zero, so the
# number moves when the spending does.
#
# The key belongs to whoever set it up, so the balance is theirs to top
# up. When it runs out the provider simply stops answering, and the only
# way to tell that apart from a fault is for the one who owns the key to
# say so.
PLAN_TOKEN_LIMIT = int(os.environ.get("PLAN_TOKEN_LIMIT", "0") or 0)

# The provider's model list carries ids that answer 404, and it also carries
# ids that were retired but still answer through a compatibility entry point.
# A request cannot tell those two apart, so the retired ones are listed here.
#
#   platform.minimax.cn/docs/faq/models
#   "MiniMax M2.5 and M2.7 retired: new users cut off 2026-10-19,
#    fully retired 2026-11-18"
#
# The announcement says the names stay as a compatibility entry point for
# plan users, but on this account the requests are not routed to the new
# model: the answer comes back under the old name and the thinking still
# lands inside the content.
RETIRED_MODELS = {
    "MiniMax-M2",
    "MiniMax-M2.1",
    "MiniMax-M2.1-highspeed",
    "MiniMax-M2.5",
    "MiniMax-M2.5-highspeed",
    "MiniMax-M2.7",
    "MiniMax-M2.7-highspeed",
    "MiniMax-M1",
    "MiniMax-Text-01",
}

# Where the running total is kept between restarts. The gateway is often
# restarted to pick up new code, and a counter that reset every time would
# never show the whole bill.
USAGE_STATE_FILE = os.environ.get("USAGE_STATE_FILE", "") or os.path.join(
    os.environ.get("CACHE_DIR", os.path.join(os.path.dirname(os.path.abspath(__file__)), "cache")),
    "usage.json",
)


def _load_usage() -> None:
    """Pick up the total that the last run left behind.

    A file that cannot be read is not a reason to refuse to start, so
    anything wrong here just leaves the total at zero.
    """
    try:
        with open(USAGE_STATE_FILE, encoding="utf-8") as handle:
            saved = json.load(handle)
    except (OSError, ValueError) as exc:
        LOG.warning("could not read the saved usage from %s: %s", USAGE_STATE_FILE, exc)
        return
    if not isinstance(saved, dict):
        return
    with _USAGE_LOCK:
        for key in _usage:
            try:
                _usage[key] = int(saved.get(key, 0))
            except (TypeError, ValueError):
                _usage[key] = 0
    # The counts from this run start fresh, so the operator can see both.
    with _USAGE_LOCK:
        for key in _session_usage:
            _session_usage[key] = 0


def _write_usage_file(snapshot: dict[str, int]) -> None:
    """Write the total out. The file is moved into place, not written over.

    A restart in the middle of a write would otherwise leave a half-written
    file, and the next start would read nonsense.
    """
    try:
        os.makedirs(os.path.dirname(USAGE_STATE_FILE) or ".", exist_ok=True)
        tmp = USAGE_STATE_FILE + ".tmp"
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(snapshot, handle)
        os.replace(tmp, USAGE_STATE_FILE)
    except OSError as exc:
        LOG.warning("could not save the usage total to %s: %s", USAGE_STATE_FILE, exc)


def _save_usage() -> None:
    """Write the running total out, so a restart does not lose it.

    The write happens on a background thread: the request that is being
    counted must not wait for the disk.
    """
    with _USAGE_LOCK:
        snapshot = dict(_usage)
    _usage_writer.submit(snapshot)


class _UsageWriter:
    """Writes the usage total out, one write at a time.

    The file is written from a worker thread so the request path does not
    wait for the disk, and the writes are done one after another so two
    of them cannot interleave.
    """

    def __init__(self) -> None:
        self._queue: "queue.Queue[Optional[dict[str, int]]]" = queue.Queue()
        self._thread = threading.Thread(target=self._run, name="usage-writer", daemon=True)
        self._thread.start()

    def submit(self, snapshot: dict[str, int]) -> None:
        self._queue.put(snapshot)

    def flush(self) -> None:
        """Write the current total and wait for it, used when shutting down."""
        with _USAGE_LOCK:
            snapshot = dict(_usage)
        self._queue.put(snapshot)
        self._queue.join()

    def _run(self) -> None:
        while True:
            snapshot = self._queue.get()
            try:
                if snapshot is None:
                    return
                _write_usage_file(snapshot)
            finally:
                self._queue.task_done()


_usage_writer = _UsageWriter()


def _record_usage(payload: Any) -> None:
    """Count what the provider just charged for.

    A Token Plan can be small enough that a few dozen translations use it up,
    and the provider does not say how much is left -- it just stops
    answering. Counting here makes the burn visible before that happens.
    """
    if not isinstance(payload, dict):
        return
    usage = payload.get("usage")
    if not isinstance(usage, dict):
        # The provider did not report usage, but the request still happened
        # and was still charged. Count it so the count of requests is right.
        with _USAGE_LOCK:
            _usage["requests"] += 1
            _session_usage["requests"] += 1
        _save_usage()
        return
    prompt_details = usage.get("prompt_tokens_details") or {}
    completion_details = usage.get("completion_tokens_details") or {}
    with _USAGE_LOCK:
        prompt = int(usage.get("prompt_tokens") or 0)
        completion = int(usage.get("completion_tokens") or 0)
        reasoning = int(completion_details.get("reasoning_tokens") or 0)
        cached = int(prompt_details.get("cached_tokens") or 0)
        _usage["requests"] += 1
        _usage["prompt"] += prompt
        _usage["completion"] += completion
        _usage["reasoning"] += reasoning
        _usage["cached"] += cached
        _session_usage["requests"] += 1
        _session_usage["prompt"] += prompt
        _session_usage["completion"] += completion
        _session_usage["reasoning"] += reasoning
        _session_usage["cached"] += cached
    _save_usage()


def _usage_counts(counters: dict[str, int]) -> dict[str, Any]:
    """Turn the counters into the numbers an operator wants to see.

    The cost is worked out from the published rates, because a flat token
    count hides where the money goes: a cached token counts a tenth of a
    fresh one, and a reasoning token counts as output, which is four times
    the input rate.
    """
    prompt = counters["prompt"]
    cached = counters["cached"]
    completion = counters["completion"]
    reasoning = counters["reasoning"]
    requests = counters["requests"]

    fresh_prompt = max(0, prompt - cached)
    # The provider counts the reasoning inside the completion tokens.
    plain_output = max(0, completion - reasoning)
    cost = (
        fresh_prompt * INPUT_PRICE
        + cached * CACHED_INPUT_PRICE
        + (plain_output + reasoning) * OUTPUT_PRICE
    ) / 1000.0

    return {
        "requests": requests,
        "prompt_tokens": prompt,
        "cached_tokens": cached,
        "completion_tokens": completion,
        "reasoning_tokens": reasoning,
        # The cached tokens are billed at a lower rate and the reasoning at a
        # higher one, so a flat token count would not show the cost.
        #
        # And this number is the count of tokens that came out of the
        # allowance, not the money that was charged. That is right if the
        # allowance is counted in tokens. If it is counted in money, then
        # the cached tokens were charged at a tenth of the price and this
        # number overstates what was used.
        #
        # Which one it is, is not known on this side. It was asked on the
        # 2025-12-16 and the answer has not come back yet, so the number
        # is left as it is: changing it in the wrong direction would make
        # the remaining balance look bigger than it is.
        "billed_tokens_estimate": fresh_prompt + completion + reasoning,
        "cost_estimate": round(cost, 4),
        "cost_per_request": round(cost / requests, 5) if requests else 0,
        "avg_tokens_per_request": (
            round((fresh_prompt + completion + reasoning) / requests) if requests else 0
        ),
    }


def _usage_summary() -> dict[str, Any]:
    """Summarise what the provider has charged.

    The total covers every run, because the plan is spent across restarts.
    The session covers this run alone, so an operator can see both what
    this process has done and what the plan has been charged altogether.

    The plan's allowance is compared against what this run has spent, not
    against the total. The total only grows, so a comparison with it says
    the same thing every time it is looked at, and a number that is
    always in the red tells an operator nothing. The session starts at
    zero, so the number moves when the spending does, and the hourly rate
    says whether the spending is quick.
    """
    with _USAGE_LOCK:
        total = dict(_usage)
        session = dict(_session_usage)

    summary = _usage_counts(total)
    session_counts = _usage_counts(session)
    summary["since_restart"] = session_counts
    # What the provider itself has said about the plan.
    #
    # The provider does not say how much of the plan is left, so the
    # gateway cannot report a number that is true. What it can report is
    # what the provider said, and when it said it.
    summary["plan_exhausted"] = bool(_PLAN_STATE.get("exhausted"))
    if _PLAN_STATE.get("since"):
        summary["plan_exhausted_since"] = _PLAN_STATE["since"]
    if PLAN_TOKEN_LIMIT:
        # The plan's allowance is in tokens, but the provider bills the
        # cached ones at a tenth, so what is left is worked out from the
        # amount actually charged rather than the raw token count.
        billed = summary["billed_tokens_estimate"]
        session_billed = session_counts.get("billed_tokens_estimate", 0)
        summary["plan_limit_tokens"] = PLAN_TOKEN_LIMIT
        summary["plan_used_fraction"] = round(session_billed / PLAN_TOKEN_LIMIT, 4)
        summary["plan_remaining_tokens"] = max(0, PLAN_TOKEN_LIMIT - session_billed)
        # How many more requests the balance actually pays for.
        #
        # This used to divide the allowance by the average cost of a
        # request, which always produced the same number no matter how
        # much had already been spent: the allowance was the numerator
        # rather than what was left of it. The number it printed said
        # thirty requests were available while the balance was already
        # eighteen times over the allowance, which made it worse than
        # useless to look at.
        #
        # The remaining balance is what matters, so that is what is
        # divided now. When the allowance is already gone this reports
        # zero, and the fraction above says how far over it is.
        per_request = session_counts.get("avg_tokens_per_request") or 0
        summary["plan_estimated_translations_left"] = (
            max(0, int(summary["plan_remaining_tokens"] / per_request))
            if per_request
            else None
        )
        # Whether the allowance is gone. The provider does not cut the
        # requests off, so this says plainly that the number is a
        # measure of cost and not a limit being enforced.
        summary["plan_exceeded"] = session_billed > PLAN_TOKEN_LIMIT
        # What this run costs per hour, so that a run which is burning
        # quickly can be told apart from one that is steady.
        hours = max((time.time() - _PROCESS_STARTED_AT) / 3600.0, 1e-9)
        summary["billed_tokens_per_hour"] = int(session_billed / hours)
        summary["requests_per_hour"] = int(session_counts.get("requests", 0) / hours)
    return summary


def _is_plan_exhausted(text: str) -> bool:
    """Has the provider's plan run out, rather than being busy?

    The provider answers both with the same status code. A busy one clears
    by itself in a minute or so; a plan that has run out does not clear at
    all until it is topped up, so a caller that waits for the first one
    waits for ever for the second.

    The provider says which it is in the message: the number 2056 is the
    one it gives when the plan's allowance is gone, and the word
    "rate_limit" is what it gives when it is busy.
    """
    body = (text or "").lower()
    if "2056" in body:
        return True
    if "token plan" in body and ("用量上限" in body or "quota" in body or "limit" in body):
        return True
    # A busy provider says it is busy. That is not an exhausted plan.
    if "rate_limit" in body and "2056" not in body:
        return False
    return False



async def proxy_chat_completion(payload: dict[str, Any]) -> dict[str, Any]:
    """Forward a chat completion to the configured OpenAI-compatible provider.

    When the main provider cannot be reached at all, the configured
    fallbacks are tried in turn. Only a transport failure triggers the
    fallback: a provider that answers with a 401 or a 429 has answered, and
    its answer is passed through unchanged.
    """
    if not TRANSLATE_API_KEY:
        raise HTTPException(
            status_code=503,
            detail="TRANSLATE_API_KEY is not set on the gateway.",
        )
    body = dict(payload)
    if TRANSLATE_MODEL_OVERRIDE:
        body["model"] = TRANSLATE_MODEL_OVERRIDE
    # Ask for the least thinking, unless the caller said otherwise.
    #
    # A caller that wants the provider's own thinking keeps it: the
    # effort is only set when the caller did not choose one, so this
    # never takes a choice away from the caller.
    if TRANSLATE_REASONING_EFFORT and "reasoning_effort" not in body:
        body["reasoning_effort"] = TRANSLATE_REASONING_EFFORT
    url = f"{TRANSLATE_BASE_URL}/chat/completions"
    import httpx

    try:
        answer = _strip_thinking(
            await _post_to_provider(
                TRANSLATE_BASE_URL, TRANSLATE_API_KEY, TRANSLATE_MODEL, body
            )
        )
        _record_usage(answer)
        return answer
    except httpx.HTTPError as exc:
        primary_error = exc
    except HTTPException:
        raise

    # The main provider could not be reached. Try the fallbacks.
    for fallback in TRANSLATE_FALLBACKS:
        LOG.warning(
            "falling back to %s after the main provider failed: %s",
            fallback["base_url"],
            primary_error,
        )
        fallback_body = dict(body)
        fallback_body["model"] = fallback["model"]
        try:
            answer = _strip_thinking(
                await _post_to_provider(
                    fallback["base_url"], fallback["api_key"], fallback["model"], fallback_body
                )
            )
            _record_usage(answer)
            return answer
        except httpx.HTTPError as exc:
            primary_error = exc
        except HTTPException:
            raise

    raise HTTPException(
        status_code=502,
        detail=(
            "Translation provider unreachable: "
            f"{type(primary_error).__name__}: {primary_error}"
        ),
    ) from primary_error


# --------------------------------------------------------------------------
# Endpoints
# --------------------------------------------------------------------------


# How long a provider answer is reused before the provider is asked again.
# /health is polled, and a successful probe costs tokens, so the answer is
# cached. Five minutes is still fast enough for a health check and keeps the
# cost negligible.
_PROVIDER_HEALTH_TTL = float(os.environ.get("HEALTH_PROVIDER_TTL", "300"))

# The model probe costs a token per id, so its answer is kept for a while.
_MODELS_PROBE_TTL = float(os.environ.get("MODELS_PROBE_TTL", "3600"))
# time.monotonic() starts near zero on a fresh process, so a timestamp of
# zero would look like "just probed" rather than "never probed".
_models_probe_cache: dict[str, Any] = {"at": None, "data": {}}
# time.monotonic() starts near zero on a fresh process, so a timestamp of 0
# would look like "just checked" rather than "never checked". None is the
# honest value for that.
_provider_health_cache: dict[str, Any] = {"at": None, "status": "", "code": None}

# Whether the provider has said that the plan has run out, and when.
#
# The provider does not say how much of the plan is left, so the gateway
# cannot report a number that is true. What it can report is what the
# provider itself said, and that is worth keeping: it is the difference
# between "the plan is gone" and "the provider was busy at that moment".
# The provider is asked once a minute at most, so the answer here is as
# fresh as the last check.
_PLAN_STATE: dict[str, Any] = {"exhausted": False, "since": None}


async def _provider_health() -> tuple[str, Optional[int]]:
    """Ask the provider how it is, at most once a minute.

    The answer is cached because /health is polled, and a poll that costs a
    token would make the gateway spend the plan it is trying to protect.
    """
    now = time.monotonic()
    checked_at = _provider_health_cache["at"]
    if checked_at is not None and now - checked_at < _PROVIDER_HEALTH_TTL:
        return _provider_health_cache["status"], _provider_health_cache["code"]

    status = "unknown"
    code: Optional[int] = None
    if not TRANSLATE_API_KEY:
        status = "no key configured"
    else:
        try:
            import httpx

            async with _translate_client() as client:
                response = await client.post(
                    f"{TRANSLATE_BASE_URL}/chat/completions",
                    headers={
                        "Authorization": f"Bearer {TRANSLATE_API_KEY}",
                        "Content-Type": "application/json",
                    },
                    json={
                        "model": TRANSLATE_MODEL,
                        "messages": [{"role": "user", "content": "ping"}],
                        "max_tokens": 1,
                    },
                    timeout=15.0,
                )
            code = response.status_code
            body = response.text or ""
            if code < 400:
                status = "ok"
            elif code == 429 and _is_plan_exhausted(body):
                # The provider says the plan has run out. That is not the
                # same as being busy, and it does not clear by itself.
                status = "quota exhausted (the plan has run out)"
                _PLAN_STATE["exhausted"] = True
                _PLAN_STATE["since"] = _PLAN_STATE.get("since") or time.time()
            elif code == 429:
                status = "quota exhausted (429)"
            elif code in (401, 403):
                status = "the provider rejected the key"
            else:
                status = f"the provider answered {code}"
            if code < 400:
                # The provider is answering, so the plan is not gone.
                _PLAN_STATE["exhausted"] = False
                _PLAN_STATE["since"] = None
        except Exception as exc:  # noqa: BLE001 - the health check must never raise
            status = f"unreachable: {type(exc).__name__}"

    _provider_health_cache.update({"at": now, "status": status, "code": code})
    return status, code


# What this copy of the gateway can do.
#
# The prompt is put together in a function, so what is looked for is in
# the source of this file. A rule that is in the prompt of the running
# code is in the source of the running code.
def _source_has(phrase: str) -> bool:
    try:
        import inspect

        return phrase in inspect.getsource(sys.modules[__name__])
    except Exception:  # noqa: BLE001 - the answer is a convenience, not a necessity
        return False


_SOURCE_HAS_NUMBERS_RULE = _source_has("Copy every number exactly as written")
_SOURCE_HAS_SIMPLIFIED_RULE = _source_has("simplified characters")
try:
    import inspect

    _SOURCE_TEXT = inspect.getsource(sys.modules[__name__])
except Exception:  # noqa: BLE001 - the answer is a convenience, not a necessity
    _SOURCE_TEXT = ""


def _caller_address(request: Request) -> str:
    """The address of the machine that asked.

    A request that came through a tunnel arrives from the machine the
    tunnel runs on, not from the machine the tunnel serves. That is what
    makes the answer useful: the gateway can tell whether the caller can
    reach it directly.
    """
    try:
        client = request.client
        if client is not None:
            return str(client.host or "")
    except Exception:
        pass
    return ""


def _same_network(caller: str) -> bool:
    """Is the caller on the same network as this machine?

    The addresses of this machine are on that network, and so are the
    addresses of the machines that can reach it without going through
    anything.
    """
    if not caller or not LAN_ADDRESSES:
        return False
    try:
        import ipaddress

        who = ipaddress.ip_address(caller)
        for address in LAN_ADDRESSES:
            try:
                if who in ipaddress.ip_network(f"{address}/24", strict=False):
                    return True
            except ValueError:
                continue
    except Exception:
        return False
    return False


def _the_address_on_the_same_network(caller: str) -> str:
    """The address of this machine that the caller can reach directly.

    Not just any address of this machine: one that the caller can reach
    without going through anything. An address that only works inside a
    virtual network of its own — a VPN of some kind — answers here and
    nowhere else, and handing it to a caller that is not in that network
    gives it something that cannot be used.
    """
    if not caller:
        return ""
    try:
        import ipaddress

        who = ipaddress.ip_address(caller)
    except ValueError:
        return ""
    for address in LAN_ADDRESSES:
        try:
            network = ipaddress.ip_network(f"{address}/24", strict=False)
        except ValueError:
            continue
        if who in network:
            return address
    return ""


def _preferred_base(caller: str) -> str:
    """The address the caller should use.

    A caller on the same network is told the address it can reach this
    machine on directly. A caller that is not on the same network is told
    nothing, because there is nothing it could use: the only way in is
    the tunnel it already came through.
    """
    address = _the_address_on_the_same_network(caller)
    if address:
        return f"http://{address}:{PORT}/v1"
    return ""


@app.get("/health")
async def health(request: Request) -> dict[str, Any]:
    """Report what the gateway can do right now.

    The provider is the one part that lives outside this machine, and it can
    fail on its own -- a plan that ran out, a key that was revoked. The
    dubbing pipeline stops when it does, so saying "ok" while translation is
    dead would be a lie that hides the only part that needs attention.
    """
    translate_status, provider_status = await _provider_health()
    caller = _caller_address(request)
    return {
        # Which code this process is running.
        #
        # A change that is on the disk but not in the running process looks
        # exactly like a change that does not work, and the two send the
        # search in opposite directions. The answer to "is the new code
        # running?" should be read, not guessed.
        "commit": _GIT_COMMIT,
        "started_at": _PROCESS_STARTED_AT,
        # The same time written out, so that a person reading it does not
        # have to work out what a number of seconds means.
        "started_at_readable": _readable_time(_PROCESS_STARTED_AT),
        # Where this machine can be reached from a machine on the same
        # network. A caller that wants to skip a tunnel has to type one
        # of these, and the caller cannot know them without being told.
        "reachable_at": [f"http://{a}:{PORT}/v1" for a in LAN_ADDRESSES],
        # Whether the caller is on the same network as this machine, and
        # which address it should therefore use.
        #
        # A caller that is on the same network can reach this machine
        # directly, and a request that goes through a tunnel is several
        # seconds slower for every chunk of a dubbing. The gateway knows
        # the caller's address, so it can say which address is the right
        # one rather than leaving the caller to work it out.
        "same_network": _same_network(caller),
        "preferred_base": _preferred_base(caller),
        # What this copy of the gateway can do.
        #
        # The commit says which code it is; this says what that code can
        # do. The second is what answers "does the server support this?"
        # without anyone having to read the documentation or remember
        # which version added it.
        "can": {
            # The chunk is cut at a boundary, on the words.
            "boundary": "boundary: str = Form" in _SOURCE_TEXT,
            # The length of the sound is measured and given back.
            "duration_ms": "_sound_length_ms" in globals(),
            # The words are put together the way the recording wrote them.
            "words_by_reference": "_join_words_by_reference" in globals(),
            # A number keeps its size when it is translated.
            "numbers_copied": _SOURCE_HAS_NUMBERS_RULE,
            # The translation is written in simplified characters.
            "simplified_characters": _SOURCE_HAS_SIMPLIFIED_RULE,
        },
        # ASR and TTS are local and keep working; the pipeline is only fully
        # usable when the provider answers too.
        "ok": provider_status is None or provider_status < 400,
        "whisper": {"model": WHISPER_MODEL, "device": WHISPER_DEVICE, "compute_type": WHISPER_COMPUTE_TYPE},
        "asr": {
            "engine": ASR_ENGINE,
            "whisper": {"model": WHISPER_MODEL, "device": WHISPER_DEVICE},
            "funasr": {
                "model": FUNASR_MODEL,
                "vad_model": FUNASR_VAD_MODEL,
                "punc_model": FUNASR_PUNC_MODEL,
                "spk_model": FUNASR_SPK_MODEL or None,
                "device": FUNASR_DEVICE,
                "language": FUNASR_LANGUAGE,
            },
        },
        "indextts": {"enabled": INDEXTTS_ENABLED, "version": INDEXTTS_VERSION, "checkpoints": INDEXTTS_CHECKPOINTS},
        # The concurrency this process is running with.
        #
        # It is here so that the answer to "is the new code running on the
        # server?" does not have to be a guess: a process started before the
        # limits existed does not report them, and one that reports them is
        # running the code that has them.
        "concurrency": {
            "transcription": TRANSCRIBE_CONCURRENCY,
            "speech": SPEECH_CONCURRENCY,
            "translation": TRANSLATE_CONCURRENCY,
            "rate_limit_rpm": RATE_LIMIT_RPM,
        },
        "warmup": {"enabled": WARMUP_ON_STARTUP},
        "translate": {
            "base_url": TRANSLATE_BASE_URL,
            "model": TRANSLATE_MODEL,
            "key_present": bool(TRANSLATE_API_KEY),
            "proxy": TRANSLATE_PROXY or None,
            "verify_tls": TRANSLATE_VERIFY_TLS,
            "provider_status": provider_status,
            "status": translate_status,
        },
        "voices": list_voices(),
        "cache_mb": round(cache_size_mb(), 1),
        # Whether the cache is of any use. The size says how much is
        # kept; these say how much of it is found.
        "cache_hits": _TTS_CACHE_HITS,
        "cache_misses": _TTS_CACHE_MISSES,
        # The renderings that were never looked for, because they were
        # at another speed or another pitch. They are not misses: the
        # rule keeps them out of the cache on purpose.
        "cache_not_applicable": _TTS_CACHE_NOT_APPLICABLE,
        # A small Token Plan runs out after a few dozen translations and the
        # provider does not say how much is left, it just stops answering.
        # This makes the burn visible before that happens.
        "usage": _usage_summary(),
    }


@app.get("/v1/translate-check")
async def translate_check(request: Request) -> dict[str, Any]:
    """Try one real call to the translation provider and report what happened.

    The dubbing pipeline needs the provider, but the provider is the one
    part that lives outside this machine. A broken route, a firewall or an
    expired key all look the same from the outside, so this makes a single
    throwaway request and reports the result.
    """
    await access_guard(request)
    result: dict[str, Any] = {
        "base_url": TRANSLATE_BASE_URL,
        "model": TRANSLATE_MODEL,
        "proxy": TRANSLATE_PROXY or None,
        "verify_tls": TRANSLATE_VERIFY_TLS,
        "fallbacks": [f["base_url"] for f in TRANSLATE_FALLBACKS],
    }
    if not TRANSLATE_API_KEY:
        result.update({"ok": False, "error": "TRANSLATE_API_KEY is not set on the gateway."})
        return result
    import httpx

    probe_body = {
        "model": TRANSLATE_MODEL,
        "messages": [{"role": "user", "content": "ping"}],
        "max_tokens": 4,
    }
    try:
        async with _translate_client() as client:
            response = await client.post(
                f"{TRANSLATE_BASE_URL}/chat/completions",
                headers={
                    "Authorization": f"Bearer {TRANSLATE_API_KEY}",
                    "Content-Type": "application/json",
                },
                json=probe_body,
            )
    except httpx.HTTPError as exc:
        hint = (
            "The gateway could not reach the provider at all. Check the route, "
            "the DNS and the firewall on this host."
        )
        if isinstance(exc, httpx.ProxyError):
            hint = "The configured TRANSLATE_PROXY could not be reached."
        elif isinstance(exc, httpx.ConnectError):
            hint = (
                "The provider refused the connection. If this host runs a "
                "TUN-mode proxy, set TRANSLATE_PROXY to its local port."
            )
        elif "SSL" in type(exc).__name__.upper():
            hint = "The TLS handshake failed. The host may not trust the provider's certificate chain."
        result.update({
            "ok": False,
            "error": f"{type(exc).__name__}: {exc}",
            "hint": hint,
        })
        # The fallbacks may still work, so try them before giving up.
        for fallback in TRANSLATE_FALLBACKS:
            try:
                fallback_body = dict(probe_body)
                fallback_body["model"] = fallback["model"]
                async with _translate_client() as client:
                    fb_res = await client.post(
                        f"{fallback['base_url']}/chat/completions",
                        headers={
                            "Authorization": f"Bearer {fallback['api_key']}",
                            "Content-Type": "application/json",
                        },
                        json=fallback_body,
                    )
                result["fallback_status"] = fb_res.status_code
                result["fallback_ok"] = fb_res.status_code < 400
                if fb_res.status_code < 400:
                    result["ok"] = True
                    result["note"] = f"the main provider is down, {fallback['base_url']} works"
                break
            except httpx.HTTPError as fb_exc:
                result.setdefault("fallback_errors", []).append(
                    f"{fallback['base_url']}: {type(fb_exc).__name__}: {fb_exc}"
                )
        return result
    result["provider_status"] = response.status_code
    if response.status_code >= 400:
        result.update({"ok": False, "error": response.text[:400]})
        return result
    result["ok"] = True
    return result


@app.get("/v1/provider-models")
async def provider_models(request: Request) -> dict[str, Any]:
    """Say which model ids the provider actually accepts.

    The provider's own model list is not a reliable guide: it still carries
    ids that answer 404 with "no longer available", and an error like that
    reads like a key problem rather than a retired model. Anything that
    picks a model from the list will pick a dead one.

    This checks the list against reality. Each id is tried with the
    smallest request there is, and the answer decides: 429 means the model
    is alive but the plan is spent, 404 means it is gone. A refused
    request costs nothing, so the check is free while the quota is out.

    Probing every id costs a token each, so it only happens when asked
    for; the answer is cached for a while afterwards.
    """
    await access_guard(request)
    if not TRANSLATE_API_KEY:
        return {"ok": False, "error": "TRANSLATE_API_KEY is not set on the gateway."}

    now = time.monotonic()
    probed_at = _models_probe_cache["at"]
    if probed_at is not None and now - probed_at < _MODELS_PROBE_TTL:
        cached = _models_probe_cache["data"]
        return {**cached, "cached": True}

    import httpx

    listed: list[str] = []
    try:
        async with _translate_client() as client:
            response = await client.get(
                f"{TRANSLATE_BASE_URL}/models",
                headers={"Authorization": f"Bearer {TRANSLATE_API_KEY}"},
                timeout=15.0,
            )
        if response.status_code < 400:
            payload = response.json()
            data = payload.get("data") if isinstance(payload, dict) else None
            if isinstance(data, list):
                for entry in data:
                    if isinstance(entry, dict) and entry.get("id"):
                        listed.append(str(entry["id"]))
    except Exception as exc:  # noqa: BLE001 - a diagnostic must never raise
        return {"ok": False, "error": f"could not read the model list: {type(exc).__name__}"}

    alive: list[str] = []
    retired: list[str] = []
    unknown: dict[str, int] = {}
    async with _translate_client() as client:
        for name in listed:
            try:
                probe = await client.post(
                    f"{TRANSLATE_BASE_URL}/chat/completions",
                    headers={
                        "Authorization": f"Bearer {TRANSLATE_API_KEY}",
                        "Content-Type": "application/json",
                    },
                    json={
                        "model": name,
                        "messages": [{"role": "user", "content": "ping"}],
                        "max_tokens": 1,
                    },
                    timeout=20.0,
                )
            except httpx.HTTPError:
                unknown[name] = 0
                continue
            if probe.status_code == 404:
                retired.append(name)
            elif probe.status_code in (200, 429):
                # A retired model can still answer through a compatibility
                # entry point, so answering is not the same as being
                # current. The announced retirement decides.
                if name in RETIRED_MODELS:
                    retired.append(name)
                else:
                    alive.append(name)
            else:
                unknown[name] = probe.status_code

    result = {
        "ok": True,
        "base_url": TRANSLATE_BASE_URL,
        "listed": listed,
        "alive": alive,
        "retired": retired,
        "other": unknown,
        "note": (
            "The provider's list carries ids that no longer work, and ids "
            "that were retired but still answer. Pick from 'alive', not "
            "from 'listed'."
        ),
    }
    _models_probe_cache.update({"at": now, "data": result})
    return result


@app.get("/v1/voices")
async def voices(request: Request) -> dict[str, Any]:
    await access_guard(request)
    return {
        "voices": list_voices(),
        "default": DEFAULT_VOICE,
        # The emotion references that can be paired with any voice.
        "emotions": list_emotions(),
        # The output formats the endpoint can produce.
        "formats": list(AUDIO_FORMATS),
    }


def _join_audio(first: bytes, second: bytes) -> bytes:
    """Put two recordings one after the other.

    The two are joined with ffmpeg, which reads either form and writes one
    back. When ffmpeg is not there the second recording is used on its
    own: a chunk that is missing its context is still better than no
    chunk at all.
    """
    if not shutil.which("ffmpeg"):
        return second
    with tempfile.TemporaryDirectory() as tmp:
        first_path = Path(tmp) / "first.bin"
        second_path = Path(tmp) / "second.bin"
        out_path = Path(tmp) / "joined.opus"
        first_path.write_bytes(first)
        second_path.write_bytes(second)
        try:
            subprocess.run(
                [
                    "ffmpeg", "-y", "-i", str(first_path), "-i", str(second_path),
                    "-filter_complex", "[0:a][1:a]concat=n=2:v=0:a=1",
                    # The format has to be named: the file has no extension
                    # that would tell ffmpeg what to write, and without it
                    # the encoder refuses the output.
                    "-f", "opus", "-c:a", "libopus", "-b:a", "32k", str(out_path),
                ],
                check=True,
                capture_output=True,
                timeout=60,
            )
        except (subprocess.SubprocessError, OSError) as exc:
            LOG.warning("could not join the recordings: %s", exc)
            return second
        try:
            return out_path.read_bytes()
        except OSError:
            return second


@app.post("/audio/transcriptions")
async def transcriptions(
    request: Request,
    file: UploadFile = File(...),
    tail: UploadFile | None = File(None),
    model: str = Form("whisper-v3-turbo"),
    response_format: str = Form("json"),
    language: str = Form(""),
) -> JSONResponse:
    await access_guard(request)
    audio_bytes = await _read_audio(file)
    # A chunk of audio may come with the tail of the one before it.
    #
    # The recogniser only sees what is in the chunk, so a sentence that
    # falls on the boundary comes back in pieces, and a word may be cut in
    # half. Putting the tail of the previous chunk in front gives the
    # recogniser the context it was missing, and the pieces come back as a
    # whole.
    #
    # The two are joined here rather than in the browser: the browser can
    # only hand over what it recorded, and joining two recordings means
    # putting a container back together, which is a thing to get wrong.
    if tail is not None:
        tail_bytes = await tail.read()
        if tail_bytes:
            audio_bytes = await asyncio.to_thread(_join_audio, tail_bytes, audio_bytes)
    # One transcription at a time. The recogniser's own lock would do this
    # too, but taking the slot here means the wait is visible and the
    # request that queues is one the caller can see being queued.
    #
    # ASR_ENGINE picks the recogniser. The response shape does not change:
    # {"text": "..."} is what the browser extension already reads, so the
    # plugin needs no edit whichever engine is active.
    async with work_slot("transcription"):
        if ASR_ENGINE == "funasr":
            text = await funasr_engine.transcribe(audio_bytes)
        else:
            text = await whisper_engine.transcribe(audio_bytes)
    LOG.info(
        "transcribed %d bytes -> %d chars (engine=%s)",
        len(audio_bytes),
        len(text),
        ASR_ENGINE,
    )
    return JSONResponse({"text": text})


@app.post("/audio/transcribe-and-translate")
async def transcribe_and_translate(
    request: Request,
    file: UploadFile = File(...),
    tail: UploadFile | None = File(None),
    model: str = Form("whisper-v3-turbo"),
    response_format: str = Form("json"),
    language: str = Form(""),
    target_language: str = Form(""),
    system_prompt: str = Form(""),
    context: str = Form(""),
    granularity: str = Form("sentence"),
    boundary: str = Form(""),
    word_text: str = Form("yes"),
) -> JSONResponse:
    """Recognise the audio and translate it in one request.

    On a slow link every request is paid for twice: once for the handshake
    and once for the body. A chunk of dubbing needs a recognition and then
    a translation, and asking for them separately pays the fixed cost
    twice for the same chunk.

    This endpoint does both in one request. It is an addition and not a
    change: the plain transcriptions and chat completions endpoints do
    exactly what they did before, with their own slots, so a caller that
    wants them separately still can.

    The reply carries the recognised text and the translation:
        {"text": "...", "translation": "...", "words": [...]}

    The words are only there when the caller asked for them, and the
    translation is empty when the provider could not be reached, so a
    failure is visible rather than silent.

    With "boundary" the text is cut at that many milliseconds before it
    is translated. A chunk of dubbing carries the tail of the one before
    it, and the tail belongs to the chunk before. The cut has to fall on
    a word, or a word is left in two pieces, so the boundary needs the
    words and the text is joined with the rule that says whether the
    language is written with spaces.
    """
    await access_guard(request)
    audio_bytes = await _read_audio(file)
    if tail is not None:
        tail_bytes = await tail.read()
        if tail_bytes:
            audio_bytes = await asyncio.to_thread(_join_audio, tail_bytes, audio_bytes)
        limit = MAX_UPLOAD_MB * 1024 * 1024
        if len(audio_bytes) > limit:
            raise HTTPException(
                status_code=413,
                detail=f"Upload is larger than {MAX_UPLOAD_MB} MB.",
            )

    want_words = str(granularity).lower() in ("word", "words")
    # Whether each word carries the text of the whole joined together.
    #
    # The text is the same for every word, so a list of twenty-eight
    # words carries it twenty-eight times. A caller that is told the
    # text of the whole already does not need it repeated, and the
    # answer is a seventh of its size without it.
    want_word_text = str(word_text).strip().lower() not in ("0", "no", "false", "off")
    boundary_ms = 0
    try:
        boundary_ms = int(float(boundary)) if str(boundary).strip() else 0
    except (TypeError, ValueError):
        boundary_ms = 0

    source_text = ""
    words: list[dict] = []
    segments: list[dict] = []
    async with work_slot("transcription"):
        if want_words:
            words = await funasr_engine.transcribe_words(audio_bytes)
            if words:
                source_text = str(words[0].get("text") or "")
                if boundary_ms > 0:
                    source_text, words = _cut_words_at(words, boundary_ms, source_text)
        elif str(granularity).lower() in ("segment", "segments"):
            segments = await funasr_engine.transcribe_segments(audio_bytes)
            source_text = " ".join(str(s.get("text") or "") for s in segments).strip()
        else:
            if ASR_ENGINE == "funasr":
                source_text = await funasr_engine.transcribe(audio_bytes)
            else:
                source_text = await whisper_engine.transcribe(audio_bytes)

    LOG.info(
        "transcribed %d bytes -> %d chars (engine=%s)",
        len(audio_bytes),
        len(source_text),
        ASR_ENGINE,
    )

    translation = ""
    if source_text and target_language:
        prompt = _dub_translation_prompt(
            source_text,
            target_language,
            system_prompt=system_prompt,
            context=context,
        )
        async with work_slot("translation"):
            try:
                result = await proxy_chat_completion(
                    {
                        "model": TRANSLATE_MODEL,
                        "messages": prompt,
                        "temperature": 0.2,
                        # How much the model is asked to think is added
                        # where every request goes through, so that a
                        # caller that chose its own keeps its choice.
                    }
                )
                translation = _first_message_text(result)
            except HTTPException:
                raise
            except Exception as exc:  # noqa: BLE001 - a failure is visible
                LOG.warning("the translation of a combined request failed")
                translation = ""
                del exc

    body: dict[str, Any] = {"text": source_text, "translation": translation}
    if want_words:
        body["words"] = _words_for_the_answer(words, want_word_text)
        body["duration_ms"] = await asyncio.to_thread(_sound_length_ms, audio_bytes)
    if segments:
        body["segments"] = segments
    return JSONResponse(body)


def _words_for_the_answer(words: list[dict], want_text: bool) -> list[dict]:
    """The word list as it goes back to the caller.

    The text of the whole joined together is the same for every word, so
    a list of twenty-eight words carries it twenty-eight times. A caller
    that is told the text of the whole already does not need it repeated,
    and the answer is a seventh of its size without it.

    The text is still needed to cut the list, so one entry keeps it and
    the rest do not. That one entry is the first, because the cut reads
    the text of the first entry.
    """
    if want_text or not words:
        return words
    out: list[dict] = []
    for index, entry in enumerate(words):
        if index == 0:
            out.append(entry)
            continue
        trimmed = {k: v for k, v in entry.items() if k != "text"}
        out.append(trimmed)
    return out


def _sound_length_ms(audio_bytes: bytes) -> int:
    """How many milliseconds of sound the audio holds.

    The recogniser's timings are counted in the sound, so a caller that
    joins two recordings has to know how long the sound of each of them
    is. A wave file says its own length in its header; other formats are
    measured by the sound they hold after they are decoded.

    Zero means the length is not known, which is better than a guess.
    """
    if not audio_bytes:
        return 0
    try:
        with wave.open(io.BytesIO(audio_bytes), "rb") as handle:
            rate = handle.getframerate() or 0
            frames = handle.getnframes()
            if rate > 0 and frames > 0:
                return int(round((frames / rate) * 1000))
    except Exception:  # noqa: BLE001 - not a wave file
        pass
    return _decoded_sound_length_ms(audio_bytes)


def _decoded_sound_length_ms(audio_bytes: bytes) -> int:
    """The length of the sound in an audio file, after it is decoded.

    The browser records compressed audio, and the length of the recording
    is not the length of the sound: a recording made at a slower rate
    holds more sound than the wall clock it took. A caller that joins
    recordings has to know the length of the sound, so the file is
    decoded and measured.

    Zero means the length is not known, which is better than a guess.
    """
    if not audio_bytes:
        return 0
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        return 0
    with tempfile.TemporaryDirectory() as tmp:
        src = Path(tmp) / "in.audio"
        dst = Path(tmp) / "out.wav"
        try:
            src.write_bytes(audio_bytes)
            proc = subprocess.run(
                [
                    ffmpeg,
                    "-y",
                    "-i",
                    str(src),
                    "-f",
                    "wav",
                    "-ac",
                    "1",
                    "-ar",
                    "16000",
                    str(dst),
                ],
                capture_output=True,
                timeout=30,
            )
        except (OSError, subprocess.SubprocessError):
            return 0
        if proc.returncode != 0 or not dst.exists():
            return 0
        try:
            with wave.open(str(dst), "rb") as handle:
                rate = handle.getframerate() or 0
                frames = handle.getnframes()
                if rate > 0 and frames > 0:
                    return int(round((frames / rate) * 1000))
        except Exception:  # noqa: BLE001 - not a wave file after all
            return 0
    return 0


def _first_message_text(result: Any) -> str:
    """The text of the first choice of a chat completion reply."""
    try:
        choices = result.get("choices") or []
        if not choices:
            return ""
        message = choices[0].get("message") or {}
        return str(message.get("content") or "").strip()
    except Exception:  # noqa: BLE001 - a shape that is not the usual one
        return ""


def _dub_translation_prompt(
    source_text: str,
    target_language: str,
    system_prompt: str = "",
    context: str = "",
) -> list[dict[str, str]]:
    """The messages that ask for one line of live dubbing to be translated.

    The system message has to stay the same from one chunk to the next,
    or the provider's prompt cache misses and the fixed part is billed
    again every time. The line being translated changes with every chunk,
    so it belongs in the user message together with the context.
    """
    fixed = system_prompt.strip() or (
        "You are a live dubbing translator. Translate the last line of the "
        f"user's message into {target_language}. Output ONLY that "
        "translation. No quotes, no commentary, no explanation, no labels. "
        "Do not translate or repeat the previous transcript. Preserve "
        "names, brand names, and technical terms verbatim. "
        # A number that is written out in words keeps its size but loses
        # its value: "more than 1500 years" came back as "more than a
        # hundred years", and the sentence then says something different.
        # The rule costs a few words, and the prompt is long enough that a
        # few words do not show in the time taken.
        "Copy every number exactly as written. Do not change its size "
        "and do not write it out in words. "
        # One line of a batch came back in the traditional characters.
        # The audience reads the subtitles beside the picture, and the two
        # forms of the same word look like two different words there.
        "Write the translation in simplified characters."
    )
    # The context travels with the sentence, and not in the system
    # message. The system message has to stay byte-identical from one
    # chunk to the next, or the provider's prompt cache misses and the
    # fixed part — which is the long instruction above — is billed again
    # with every chunk.
    #
    # The caller sends the previous lines as the context, and those change
    # with every chunk, so putting them in the system message meant the
    # cache never hit at all.
    user = f"Translate only the last line:\n{source_text}"
    if context.strip():
        user = f"{context.strip()}\n{user}"
    return [
        {"role": "system", "content": fixed},
        {"role": "user", "content": user},
    ]


@app.post("/audio/transcriptions/segments")
async def transcriptions_segments(
    request: Request,
    file: UploadFile = File(...),
    language: str = Form(""),
    granularity: str = Form("sentence"),
    boundary: str = Form(""),
    word_text: str = Form("yes"),
) -> JSONResponse:
    """Transcription with per-segment timing and speaker labels.

    A robot dialogue client usually wants the timing: it needs to know when
    a sentence ends to know when it may answer. The plain transcriptions
    endpoint returns one flat string, which throws that away.

    This endpoint keeps the same auth, and returns:
        {"segments": [{"start": ms, "end": ms, "text": "...", "speaker": 0}]}

    Speaker labels are anonymous cluster indices local to one recording,
    not enrolled identities. They are only present when a speaker model
    is configured.

    With "granularity=word" the words are returned with their own timings
    instead:
        {"words": [{"word": "Because", "start": ms, "end": ms}, ...]}

    A caller joining two recordings that overlap needs that, because a
    sentence does not always begin or end on a word boundary, and a cut
    that does not land on one splits a word in two.

    With "boundary" the words after that many milliseconds are kept and
    joined, and the text of the whole is returned as well:
        {"text": "...", "words": [...]}
    """
    await access_guard(request)
    audio_bytes = await _read_audio(file)
    boundary_ms = 0
    try:
        boundary_ms = int(float(boundary)) if str(boundary).strip() else 0
    except (TypeError, ValueError):
        boundary_ms = 0
    if str(granularity).lower() in ("word", "words"):
        want_word_text = str(word_text).strip().lower() not in ("0", "no", "false", "off")
        async with work_slot("transcription"):
            words = await funasr_engine.transcribe_words(audio_bytes)
        LOG.info("worded %d bytes -> %d words", len(audio_bytes), len(words))
        sound_ms = await asyncio.to_thread(_sound_length_ms, audio_bytes)
        if boundary_ms > 0:
            # The recording says how the words are written, so the words
            # that are kept are put together the way they were written
            # there.
            reference = str((words[0].get("text") if words else "") or "")
            text, words = _cut_words_at(words, boundary_ms, reference)
            LOG.info("cut at %d ms -> %d words kept", boundary_ms, len(words))
            return JSONResponse(
                {
                    "text": text,
                    "words": _words_for_the_answer(words, want_word_text),
                    "duration_ms": sound_ms,
                }
            )
        return JSONResponse(
            {
                "words": _words_for_the_answer(words, want_word_text),
                "duration_ms": sound_ms,
            }
        )
    async with work_slot("transcription"):
        segments = await funasr_engine.transcribe_segments(audio_bytes)
    LOG.info("segmented %d bytes -> %d segments", len(audio_bytes), len(segments))
    return JSONResponse({"segments": segments})


@app.post("/chat/completions")
async def chat_completions(request: Request) -> JSONResponse:
    await access_guard(request)
    payload = await request.json()
    try:
        # The provider is the one part of the gateway that lives outside
        # this machine, so it is the one part that can be busy for reasons
        # the rest of the pipeline never is. It gets its own slot so that a
        # translation never waits behind a transcription.
        async with work_slot("translation"):
            result = await proxy_chat_completion(payload)
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001 - never answer an opaque 500
        # The provider is the one part of the gateway that lives outside
        # this machine, so it is the one part that fails in ways the rest
        # of the pipeline never does. Name the exception instead of
        # letting the framework answer "Internal Server Error".
        LOG.exception("translation proxy failed unexpectedly")
        raise HTTPException(
            status_code=502,
            detail=f"Translation proxy failed: {type(exc).__name__}: {exc}",
        ) from exc
    return JSONResponse(result)


def _speech_options(
    payload: dict[str, Any],
) -> tuple[str, str, float, bool, float, str, float]:
    """Read the speech options out of a request body.

    Returns (voice_id, audio_format, speed, stream, pitch_shift). The names
    follow the OpenAI speech API where one exists and the Kyma shape the
    extension historically used, so both spellings work.
    """
    voice_id = str(payload.get("voice_id") or payload.get("voice") or DEFAULT_VOICE).strip()
    fmt = normalize_format(payload.get("response_format") or payload.get("format"))
    speed = normalize_speed(payload.get("speed") if payload.get("speed") is not None else payload.get("rate"))
    # `stream` may be a boolean or the string "true".
    raw_stream = payload.get("stream")
    if isinstance(raw_stream, str):
        stream = raw_stream.strip().lower() in ("1", "true", "yes", "on")
    else:
        stream = bool(raw_stream)
    # Pitch is expressed in semitones and applied the same way as speed.
    try:
        pitch = float(payload.get("pitch") or 0.0)
    except (TypeError, ValueError):
        pitch = 0.0
    pitch = max(-12.0, min(12.0, pitch))
    # The emotion reference is a second clip: it carries the delivery while
    # the voice reference carries the timbre.
    emotion_id = str(payload.get("emotion_id") or payload.get("emotion") or "").strip()
    try:
        emotion_alpha = float(payload.get("emotion_alpha", payload.get("emo_alpha", 1.0)))
    except (TypeError, ValueError):
        emotion_alpha = 1.0
    emotion_alpha = max(0.0, min(1.0, emotion_alpha))
    return voice_id, fmt, speed, stream, pitch, emotion_id, emotion_alpha


@app.post("/audio/speech")
async def speech(request: Request) -> Response:
    await access_guard(request)
    payload = await request.json()
    text = str(payload.get("input") or payload.get("text") or "").strip()
    if not text:
        raise HTTPException(status_code=400, detail="Missing 'input'.")
    # The synthesiser holds the GPU for as long as it takes to speak the
    # text. A runaway request can hold it for minutes, which stops every
    # other dubbing job on the machine. The timeout exists, but a limit
    # answers in a millisecond instead of minutes.
    if len(text) > MAX_SPEECH_CHARS:
        raise HTTPException(
            status_code=400,
            detail=(
                f"Text is longer than {MAX_SPEECH_CHARS} characters "
                f"({len(text)} given)."
            ),
        )
    if not INDEXTTS_ENABLED:
        raise HTTPException(status_code=503, detail="IndexTTS is disabled on this gateway.")

    voice_id, fmt, speed, stream, pitch, emotion_id, emotion_alpha = _speech_options(payload)
    # A bit rate may be asked for. Speech does not need much, and on a slow
    # link the reply is paid for twice: once going out and once coming back.
    bitrate_kbps = 0
    raw_bitrate = payload.get("bitrate") or payload.get("audio_bitrate")
    if raw_bitrate is not None:
        try:
            bitrate_kbps = int(float(raw_bitrate))
        except (TypeError, ValueError):
            bitrate_kbps = 0
    voice_path = voice_path_for(voice_id)
    emotion_path = emotion_path_for(emotion_id)

    # The cache is found by the voice and the words.
    #
    # The speed and the pitch are not part of the key. They are kept out
    # of the cache by the test below: only a rendering at the default
    # speed and the default pitch is looked for, and only one is kept.
    # A rendering at another speed is made again.
    cache_key = tts_cache_key(voice_id, text)
    # An emotion reference changes the result, so it takes part in the key.
    if emotion_path:
        cache_key = tts_cache_key(f"{voice_id}+{emotion_id}@{emotion_alpha:.2f}", text)
    if abs(speed - 1.0) < 1e-3 and abs(pitch) < 1e-3:
        # Every format has its own file, so the one that is asked for is
        # the one that is found.
        #
        # The extension asks for Opus, and Opus was not cached before: the
        # sound was made again for every line, and the making is the
        # slow part.
        cached = TTS_CACHE_DIR / f"{cache_key}.{_cache_suffix(fmt)}"
        if cached.exists():
            global _TTS_CACHE_HITS
            _TTS_CACHE_HITS += 1
            LOG.info("tts cache hit %s", cache_key[:12])
            payload_bytes = cached.read_bytes()
            return Response(payload_bytes, media_type=audio_media_type(payload_bytes))

    if stream:
        return await _speech_streaming(
            voice_path, text, voice_id, fmt, speed, pitch, emotion_path, emotion_alpha, speed
        )

    try:
        # The synthesiser gets its own slot, so a transcription in flight
        # does not hold up the audio. The engine has a lock of its own as
        # well; this one is what makes the wait visible in the logs.
        async with work_slot("speech"):
            wav_bytes = await asyncio.wait_for(
                indextts_engine.synthesize(
                    str(voice_path),
                    text,
                    emotion_path,
                    emotion_alpha,
                    speed if abs(speed - 1.0) >= 1e-3 else 1.0,
                ),
                timeout=TTS_MAX_WAIT_SECONDS,
            )
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="IndexTTS timed out.")
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001 - surface the real reason to the UI
        LOG.exception("IndexTTS synthesis failed")
        raise HTTPException(status_code=500, detail=f"IndexTTS failed: {exc}")

    audio, content_type = await asyncio.to_thread(encode_audio, wav_bytes, fmt, speed, AUDIO_SAMPLE_RATE, bitrate_kbps)
    global _TTS_CACHE_MISSES
    if _cache_applies(speed, pitch):
        _TTS_CACHE_MISSES += 1
        # A miss is written down as well as a hit. When something is not
        # found, the reason it was not found is what is worth knowing,
        # and the count of misses says only that it was not found.
        LOG.info(
            "tts cache miss %s (%s)",
            cache_key[:12], _why_the_cache_was_not_used(speed, pitch, fmt),
        )
    else:
        global _TTS_CACHE_NOT_APPLICABLE
        _TTS_CACHE_NOT_APPLICABLE += 1
        LOG.info(
            "tts cache not used %s (%s)",
            cache_key[:12], _why_the_cache_was_not_used(speed, pitch, fmt),
        )
    if abs(speed - 1.0) < 1e-3 and abs(pitch) < 1e-3:
        # Cache the default rendering under the extension it really has, so a
        # machine without ffmpeg does not store a WAV under a .mp3 name.
        cached = TTS_CACHE_DIR / f"{cache_key}.{_cache_suffix(fmt, content_type)}"
        try:
            cached.write_bytes(audio)
            prune_cache()
        except OSError:
            pass
    return Response(audio, media_type=content_type)


async def _speech_streaming(
    voice_path: Path,
    text: str,
    voice_id: str,
    fmt: str,
    speed: float,
    pitch: float,
    emotion_path: str = "",
    emotion_alpha: float = 1.0,
    model_speed: float = 1.0,
) -> StreamingResponse:
    """Stream the synthesised audio as it becomes available.

    The body is a plain audio stream, not SSE: the player wants bytes it can
    hand to the audio decoder, and it does not care how the chunks are framed.
    """
    queue: asyncio.Queue = asyncio.Queue(maxsize=TTS_STREAM_QUEUE_SIZE + 2)
    loop = asyncio.get_running_loop()

    async def _produce() -> None:
        try:
            async for chunk in indextts_engine.stream_synthesize(
                str(voice_path), text, emotion_path=emotion_path,
                emotion_alpha=emotion_alpha, speed=model_speed,
            ):
                await queue.put(chunk)
        except asyncio.TimeoutError:
            await queue.put(_StreamError(HTTPException(status_code=504, detail="IndexTTS timed out.")))
        except HTTPException as exc:
            await queue.put(_StreamError(exc))
        except Exception as exc:  # noqa: BLE001
            LOG.exception("IndexTTS streaming synthesis failed")
            await queue.put(_StreamError(exc))
        finally:
            await queue.put(None)

    async def _emit() -> AsyncIterator[bytes]:
        producer = asyncio.create_task(_produce())
        # One container for the whole stream: the header belongs in front of
        # the first chunk only, and the length field has to cover everything.
        state = {"header_sent": False, "wav_frames": []}
        try:
            while True:
                item = await queue.get()
                if item is None:
                    break
                if isinstance(item, _StreamError):
                    raise item.error
                # The generator yields raw float samples; turn them into the
                # requested format one chunk at a time.
                payload, content_type = await asyncio.to_thread(
                    _encode_stream_chunk, item, fmt, speed, pitch, state
                )
                if payload:
                    yield payload
            # WAV carries its header in front of the samples, and Opus
            # travels inside an Ogg container; neither can be made of
            # pieces. The length is only known once the last chunk
            # arrived, so the file is assembled here.
            if fmt == "wav" and state.get("wav_frames"):
                yield await asyncio.to_thread(_assemble_wav_stream, state, AUDIO_SAMPLE_RATE)
            elif fmt == "opus" and state.get("wav_frames"):
                yield await asyncio.to_thread(_assemble_opus_stream, state, AUDIO_SAMPLE_RATE)
        finally:
            if not producer.done():
                producer.cancel()

    headers = {
        "Cache-Control": "no-store",
        "X-Lumeo-Stream": "chunked",
    }
    return StreamingResponse(
        _emit(),
        media_type=_stream_content_type(fmt),
        headers=headers,
    )


def _stream_content_type(fmt: str) -> str:
    return {
        "mp3": "audio/mpeg",
        "opus": "audio/ogg;codecs=opus",
        "flac": "audio/flac",
        "wav": "audio/wav",
        "pcm": "audio/L16",
    }.get(fmt, "audio/mpeg")


def _encode_stream_chunk(
    chunk: Any,
    fmt: str,
    speed: float,
    pitch: float,
    state: Optional[dict[str, Any]] = None,
) -> tuple[bytes, str]:
    """Encode one chunk of the streaming generator.

    IndexTTS's streaming generator yields numpy arrays of float samples in
    [-1, 1]. When the installed build yields something else (bytes, a list),
    the caller falls back to the non-streaming path.

    The whole response is ONE container. A WAV header belongs in front of
    the first chunk only, and its length field has to cover every chunk that
    follows - which is only known at the end. So the header is written last
    and the chunks are buffered until then. mp3 has no such problem: it is a
    sequence of self-contained frames, so the chunks are encoded and sent as
    they come.
    """
    if isinstance(chunk, (bytes, bytearray)):
        # A raw WAV file from a build that does not really stream: the client
        # has to decode the whole thing at once, so send it as it is.
        return bytes(chunk), "audio/wav"

    samples = _to_float_samples(chunk)
    if samples is None:
        raise RuntimeError("IndexTTS streaming produced an unsupported chunk type.")

    # Speed and pitch are both applied by resampling: speed changes the
    # length, pitch is the same thing shifted by a number of semitones.
    rate = AUDIO_SAMPLE_RATE
    effective_speed = speed
    if abs(pitch) >= 1e-3:
        semitones = pitch / 12.0
        effective_speed = speed * (2.0 ** (semitones / 12.0))
    frames = _float_to_pcm16(samples)
    if abs(effective_speed - 1.0) >= 1e-3:
        frames = _change_speed(frames, 1, effective_speed)

    if fmt == "pcm":
        # Raw PCM has no header at all, so the chunks concatenate cleanly.
        return frames, "audio/L16"

    if fmt == "mp3":
        chunk_wav = _write_wav(rate, 1, frames)
        encoded = _ffmpeg_encode(chunk_wav, "mp3")
        if encoded is None:
            encoded = wav_to_mp3_lame(chunk_wav)
        if encoded is not None:
            # Each chunk is its own mp3 file, but mp3 is a frame sequence: the
            # decoder reads them one after the other. Only the ID3 tag of the
            # first chunk may stay.
            if state is not None and state.get("header_sent"):
                encoded = _strip_id3(encoded)
            elif state is not None:
                state["header_sent"] = True
            return encoded, "audio/mpeg"
        # No encoder at all: fall through to wav.

    if fmt == "opus":
        # Opus travels inside an Ogg container, and a container cannot be
        # made of pieces: each piece would carry its own header and no
        # decoder can read them one after the other. So the frames are
        # collected and the container is assembled at the end, the same
        # way a WAV is.
        #
        # The extension asks for Opus and it may ask for a stream, so a
        # stream of Opus that comes back empty is a thing that happens.
        if state is not None:
            state.setdefault("wav_frames", []).append(frames)
            return b"", "audio/ogg;codecs=opus"
        chunk_wav = _write_wav(rate, 1, frames)
        encoded = _ffmpeg_encode(chunk_wav, "opus")
        if encoded is not None:
            return encoded, "audio/ogg;codecs=opus"
        return chunk_wav, "audio/wav"

    # WAV needs one header for the whole stream, so the frames are collected
    # and the file is assembled at the end.
    if state is not None:
        state.setdefault("wav_frames", []).append(frames)
        return b"", "audio/wav"
    return _write_wav(rate, 1, frames), "audio/wav"


def _assemble_opus_stream(state: dict[str, Any], rate: int) -> bytes:
    """Put the collected frames into one Ogg container.

    Opus cannot travel as a sequence of pieces: each piece would be its
    own Ogg file. So the whole thing is encoded once, at the end.
    """
    frames = b"".join(state.get("wav_frames") or [])
    if not frames:
        return b""
    wav_bytes = _write_wav(rate, 1, frames)
    encoded = _ffmpeg_encode(wav_bytes, "opus")
    if encoded is None:
        LOG.warning("opus encoding unavailable; the stream falls back to WAV")
        return wav_bytes
    return encoded


def _strip_id3(mp3_bytes: bytes) -> bytes:
    """Remove a leading ID3 tag from an mp3 payload.

    Only the first chunk of a stream may carry one; every later chunk would
    otherwise tell the decoder that a new song starts.
    """
    if len(mp3_bytes) < 10 or mp3_bytes[:3] != b"ID3":
        return mp3_bytes
    # The ID3v2 size is stored as four syncsafe bytes at offset 6.
    size = 0
    for byte in mp3_bytes[6:10]:
        size = (size << 7) | (byte & 0x7F)
    start = 10 + size
    if start >= len(mp3_bytes):
        return b""
    return mp3_bytes[start:]


def _assemble_wav_stream(state: dict[str, Any], rate: int) -> bytes:
    """Build one WAV file from the frames collected while streaming."""
    frames = b"".join(state.get("wav_frames", []))
    return _write_wav(rate, 1, frames)


def _to_float_samples(chunk: Any) -> Optional[list[float]]:
    """Turn whatever the streaming generator yielded into float samples."""
    if chunk is None:
        return None
    # numpy arrays expose `tolist`.
    if hasattr(chunk, "tolist"):
        try:
            data = chunk.tolist()
        except Exception:  # noqa: BLE001
            return None
        if data and isinstance(data[0], list):
            data = data[0]
        if not data:
            return None
        return [float(v) for v in data]
    if isinstance(chunk, (list, tuple)):
        if not chunk:
            return None
        if isinstance(chunk[0], (list, tuple)):
            chunk = chunk[0]
        return [float(v) for v in chunk]
    return None


def _float_to_pcm16(samples: list[float]) -> bytes:
    """Convert float samples in [-1, 1] to 16-bit little-endian PCM."""
    values = []
    for value in samples:
        scaled = int(max(-1.0, min(1.0, float(value))) * 32767)
        values.append(scaled)
    return struct.pack(f"<{len(values)}h", *values)


# --------------------------------------------------------------------------
# Compatibility aliases
#
# The extension builds URLs as `${base}/audio/transcriptions`, but some
# OpenAI clients expect `${base}/v1/audio/transcriptions`. Serve both.
# --------------------------------------------------------------------------

app.add_api_route("/v1/audio/transcriptions", transcriptions, methods=["POST"], include_in_schema=False)
app.add_api_route("/v1/audio/transcriptions/segments", transcriptions_segments, methods=["POST"], include_in_schema=False)
app.add_api_route("/v1/audio/transcribe-and-translate", transcribe_and_translate, methods=["POST"], include_in_schema=False)
app.add_api_route("/v1/chat/completions", chat_completions, methods=["POST"], include_in_schema=False)
app.add_api_route("/v1/audio/speech", speech, methods=["POST"], include_in_schema=False)
app.add_api_route("/voices", voices, methods=["GET"], include_in_schema=False)


@app.on_event("shutdown")
async def on_shutdown() -> None:
    # The writes happen on a background thread, so the last few requests
    # could still be on their way out when the process stops.
    _usage_writer.flush()


@app.on_event("startup")
async def on_startup() -> None:
    LOG.info("gateway starting: asr=%s whisper=%s/%s indextts=%s translate=%s",
             ASR_ENGINE, WHISPER_MODEL, WHISPER_DEVICE, INDEXTTS_ENABLED, TRANSLATE_BASE_URL)

    # Load the ASR model now, while nothing else is competing for the GPU.
    #
    # Both the recogniser and IndexTTS move their weights onto the device,
    # and doing that at the same time corrupts the move: PyTorch raises
    # "Cannot copy out of meta tensor" when two models are placed on the
    # device concurrently. Loading the recogniser here, before the first
    # request and before IndexTTS is asked for anything, keeps the two
    # placements apart.
    #
    # A failure here is not fatal: the engine retries the load lazily on the
    # first request, and the health endpoint still reports which engine is
    # configured.
    if ASR_ENGINE == "funasr":
        try:
            await funasr_engine.load()
        except Exception as exc:  # noqa: BLE001 - a lazy retry may still work
            LOG.warning(
                "funasr preload failed (%s: %s); will retry on first request",
                type(exc).__name__,
                exc,
            )

    # Same reasoning for the synthesiser. Preloading it here means the first
    # dub does not pay the load cost, and the two placements stay apart
    # because the lock serialises them.
    if INDEXTTS_ENABLED:
        try:
            await indextts_engine.load()
        except Exception as exc:  # noqa: BLE001 - the dub will retry
            LOG.warning(
                "IndexTTS preload failed (%s: %s); will retry on first request",
                type(exc).__name__,
                exc,
            )
    _load_usage()
    LOG.info("usage carried over: %s requests, %s billed tokens",
             _usage["requests"], _usage["prompt"] + _usage["completion"])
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

    # Warm the models up in the background.
    #
    # The first transcription has to load the recogniser into the GPU, and
    # the first synthesis has to load the synthesiser. Through a tunnel
    # that is too slow: the request gives up waiting before the answer
    # arrives, and the client sees a timeout rather than a slow answer.
    #
    # Doing it here, without waiting for it, means the gateway is ready by
    # the time the first client asks. The warm-up runs on its own so the
    # gateway starts answering straight away.
    if WARMUP_ON_STARTUP:
        asyncio.create_task(_warm_up_models())
    else:
        LOG.info("warm-up on startup is off (WARMUP_ON_STARTUP=0)")


async def _warm_up_models() -> None:
    """Load the models and give them something small to do.

    Loading is not enough on its own: the first real request still pays for
    the allocator warming up and for the kernels being compiled, which is
    where most of the time goes. A short silent clip goes through the whole
    path so the next request does not.
    """
    try:
        started = time.time()
        await whisper_engine.load()
        LOG.info("warm-up: recogniser ready (%.1fs)", time.time() - started)
    except Exception as exc:  # noqa: BLE001 - a failed warm-up is not fatal
        LOG.warning("warm-up: the recogniser did not load: %s", exc)
        return

    if not INDEXTTS_ENABLED:
        return

    try:
        started = time.time()
        voice = voice_path_for("default")
        if not voice.exists():
            LOG.warning("warm-up: no default voice, the synthesiser stays cold")
            return
        # A tenth of a second of silence: enough to bring the synthesiser
        # all the way up without making the startup slow.
        silence = b"\x00\x00" * 240
        await indextts_engine.synthesize(str(voice), "", "", 1.0, 1.0)
        LOG.info("warm-up: synthesiser ready (%.1fs)", time.time() - started)
    except Exception as exc:  # noqa: BLE001
        LOG.warning("warm-up: the synthesiser did not come up: %s", exc)


def _access_log_config() -> Optional[dict[str, Any]]:
    """The logging setup, with a time on every access line.

    The stock access line carries the client, the request and the status,
    but not the time. That means the only way to tell when a request
    happened is to look at what came after it in the file, which is a
    guess rather than a reading. The time is put back so the log can be
    read.
    """
    try:
        import copy

        from uvicorn.config import LOGGING_CONFIG

        config = copy.deepcopy(LOGGING_CONFIG)
        formatter = config["formatters"]["access"]
        if isinstance(formatter, dict) and "fmt" in formatter:
            formatter["fmt"] = "%(asctime)s " + formatter["fmt"]
        return config
    except Exception:
        return None


def main() -> None:
    import uvicorn

    uvicorn.run(
        app,
        host=HOST,
        port=PORT,
        log_level=os.environ.get("LOG_LEVEL", "info").lower(),
        access_log=os.environ.get("ACCESS_LOG", "true").lower() not in ("0", "false"),
        log_config=_access_log_config(),
    )


if __name__ == "__main__":
    main()
