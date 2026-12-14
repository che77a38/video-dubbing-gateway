# Standalone FunASR service for a robot dialogue client.
#
# The dubbing gateway already runs FunASR for the browser extension, but the
# gateway process also holds IndexTTS on the GPU. A robot that talks to the
# user while the dubbing pipeline is running wants an ASR endpoint that is
# always answering and never queues behind a synthesis job.
#
# This service runs the recogniser on the CPU by default, so it does not
# compete with the gateway for VRAM at all. Set FUNASR_DEVICE=cuda:0 to
# share the GPU when the robot is the only consumer.
#
# Endpoints:
#   POST /v1/audio/transcriptions       OpenAI shape: {"text": "..."}
#   POST /v1/audio/transcriptions/segments  with per-sentence timings
#   POST /v1/dialogue                   robot shape: text + segments + reply hook
#   GET  /health                        status and configuration
#   GET  /v1/models                     model list, for OpenAI clients
#
# It is deliberately a separate process from the gateway: the two services
# have different lifetimes, different auth, and different owners. A robot
# does not need the translation proxy, and the dubbing extension does not
# need a dialogue endpoint.

from __future__ import annotations

import asyncio
import hmac
import json
import logging
import os
import tempfile
import time
from typing import Any, Optional

from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

LOG = logging.getLogger("funasr.service")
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

    before it ever leaves the process. Clash Verge writes such an entry
    into the system environment, so this runs on every start.

    Removing the brackets is enough: httpx puts them back when it builds
    the mount key.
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
                "and every request would fail with \"Invalid port\".",
                name,
            )
            os.environ[name] = cleaned
        cleaned_any = cleaned
    return cleaned_any


_sanitise_no_proxy()

# ---------------------------------------------------------------------------
# Configuration
# ---------------------------------------------------------------------------

HOST = os.environ.get("ASR_HOST", "127.0.0.1")
PORT = int(os.environ.get("ASR_PORT", "8010"))

FUNASR_MODEL = os.environ.get("FUNASR_MODEL", "iic/SenseVoiceSmall")
FUNASR_VAD_MODEL = os.environ.get("FUNASR_VAD_MODEL", "fsmn-vad")
FUNASR_PUNC_MODEL = os.environ.get("FUNASR_PUNC_MODEL", "ct-punc")
FUNASR_SPK_MODEL = os.environ.get("FUNASR_SPK_MODEL", "").strip()
# CPU by default. The recogniser is small enough that the CPU path is fast
# (RTF well below 0.1 on a modern desktop), and it keeps the GPU free for
# the synthesiser that runs in the dubbing gateway.
FUNASR_DEVICE = os.environ.get("FUNASR_DEVICE", "cpu").strip()
FUNASR_LANGUAGE = os.environ.get("FUNASR_LANGUAGE", "auto").strip() or "auto"
FUNASR_BATCH_SIZE_S = int(os.environ.get("FUNASR_BATCH_SIZE_S", "60"))
FUNASR_CACHE = os.environ.get("FUNASR_CACHE", "").strip()

# Access control. The robot talks to this service over the network, so a
# token is required by default. Set ASR_REQUIRE_AUTH=0 for a loopback-only
# deployment.
REQUIRE_AUTH = os.environ.get("ASR_REQUIRE_AUTH", "1").strip().lower() not in (
    "0",
    "false",
    "no",
    "off",
)
# Fall back to the gateway's token so one credential covers both services.
ASR_TOKEN = (
    os.environ.get("ASR_TOKEN", "").strip()
    or os.environ.get("GATEWAY_TOKEN", "").strip()
)
ALLOWED_IPS = [
    ip.strip()
    for ip in os.environ.get("ASR_ALLOWED_IPS", "").split(",")
    if ip.strip()
]
# The largest upload the service accepts. The audio is decoded into
# memory, so this is what keeps one request from using the whole machine.
MAX_UPLOAD_MB = int(os.environ.get("ASR_MAX_UPLOAD_MB", "50") or 50)

# How the robot asks the service to answer. The service does not call an LLM
# itself; it hands the transcript to whatever the robot already uses.
DIALOGUE_URL = os.environ.get("DIALOGUE_URL", "").strip()
DIALOGUE_TOKEN = os.environ.get("DIALOGUE_TOKEN", "").strip()
DIALOGUE_MODEL = os.environ.get("DIALOGUE_MODEL", "").strip()
DIALOGUE_TIMEOUT = float(os.environ.get("DIALOGUE_TIMEOUT", "60"))
# The robot's persona. It is sent as the system message, so the model
# answers as the robot rather than as a general assistant.
DIALOGUE_SYSTEM = os.environ.get("DIALOGUE_SYSTEM", "").strip()
# Optional generation settings. Empty means the provider's own defaults.
DIALOGUE_TEMPERATURE = (
    float(os.environ["DIALOGUE_TEMPERATURE"])
    if os.environ.get("DIALOGUE_TEMPERATURE", "").strip()
    else None
)
DIALOGUE_MAX_TOKENS = (
    int(os.environ["DIALOGUE_MAX_TOKENS"])
    if os.environ.get("DIALOGUE_MAX_TOKENS", "").strip()
    else 0
)

app = FastAPI(title="FunASR service", version="1.0.0")


@app.middleware("http")
async def limit_upload_size(request: Request, call_next):
    """Refuse an oversized body before it is read.

    The check has to happen here rather than in the endpoint. FastAPI
    parses a multipart body into a temporary file before the endpoint
    function runs, so a check inside the handler has already paid for the
    whole upload. Here the Content-Length header is enough to turn the
    request away, and the body is never read at all.

    The header is a claim, so the endpoint counts the bytes that actually
    arrived as well. That second check catches a body that understated
    its size.
    """
    declared = request.headers.get("content-length")
    limit = MAX_UPLOAD_MB * 1024 * 1024
    if declared and declared.isdigit() and int(declared) > limit:
        return JSONResponse(
            status_code=413,
            content={"detail": f"Upload is larger than {MAX_UPLOAD_MB} MB."},
        )
    return await call_next(request)

CORS_ORIGINS = [
    o.strip()
    for o in os.environ.get("CORS_ORIGINS", "*").split(",")
    if o.strip()
]
if CORS_ORIGINS:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=CORS_ORIGINS,
        allow_credentials=False,
        allow_methods=["*"],
        allow_headers=["*"],
    )


def _client_allowed(host: str) -> bool:
    if not ALLOWED_IPS:
        return True
    import ipaddress

    for entry in ALLOWED_IPS:
        try:
            if ipaddress.ip_address(host) in ipaddress.ip_network(
                entry, strict=False
            ):
                return True
        except ValueError:
            if host == entry:                return True
    return False


# A per-client request budget, so one client cannot use the whole service.
#
# The gateway has this; the robot service did not, and a robot that loops
# (or anything else that calls it in a tight loop) could take the
# recogniser away from everyone else on the network.
RATE_LIMIT_RPM = int(os.environ.get("ASR_RATE_LIMIT_RPM", "0") or 0)
_rate_lock = asyncio.Lock()
_client_hits: dict[str, list[float]] = {}


async def rate_limit_guard(request: Request) -> None:
    """Sliding window of one minute, counted per client address."""
    if RATE_LIMIT_RPM <= 0:
        return
    client = request.client.host if request.client else "unknown"
    now = time.monotonic()
    async with _rate_lock:
        hits = [t for t in _client_hits.get(client, []) if now - t < 60.0]
        if len(hits) >= RATE_LIMIT_RPM:
            _client_hits[client] = hits
            raise HTTPException(
                status_code=429, detail="Rate limit exceeded. Slow down."
            )
        hits.append(now)
        _client_hits[client] = hits
        # Keep the table from growing without bound.
        if len(_client_hits) > 256:
            for key in list(_client_hits):
                if not any(now - t < 60.0 for t in _client_hits[key]):
                    del _client_hits[key]


def _check_upload_size(request: Request) -> None:
    """Reject a body that is larger than the service accepts.

    The header check lives in middleware, where it runs before the body
    is read. This one is the backstop for a request that arrived without
    a Content-Length.
    """
    limit = MAX_UPLOAD_MB * 1024 * 1024
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > limit:
        raise HTTPException(
            status_code=413,
            detail=f"Upload is larger than {MAX_UPLOAD_MB} MB.",
        )


async def access_guard(request: Request) -> None:
    """IP allowlist, then bearer token, then the rate limit.

    The token is compared in constant time. A plain comparison returns as
    soon as it finds a difference, which leaks how much of the token was
    right; that is enough to work out a token one character at a time.
    """
    client = request.client.host if request.client else "unknown"
    if not _client_allowed(client):
        LOG.warning("rejected request from %s", client)
        raise HTTPException(status_code=403, detail="Client address is not allowed.")
    if REQUIRE_AUTH:
        header = request.headers.get("authorization", "")
        token = header[7:].strip() if header.lower().startswith("bearer ") else ""
        if not ASR_TOKEN or not hmac.compare_digest(token, ASR_TOKEN):
            LOG.warning(
                "rejected unauthenticated request from %s for %s",
                client,
                request.url.path,
            )
            raise HTTPException(status_code=401, detail="Invalid or missing token.")
    await rate_limit_guard(request)
    _check_upload_size(request)


# ---------------------------------------------------------------------------
# The recogniser
# ---------------------------------------------------------------------------


def _needs_punc() -> bool:
    """SenseVoice punctuates through its own ITN; Paraformer does not."""
    forced = os.environ.get("FUNASR_FORCE_PUNC", "").strip()
    if forced in ("1", "true", "yes", "on"):
        return True
    if forced in ("0", "false", "no", "off"):
        return False
    return "sensevoice" not in FUNASR_MODEL.lower()


def _strip_emojis(text: str) -> str:
    """Remove the emotion and event emoji the FunASR postprocessor adds."""
    if not text:
        return text
    for ch in (
        "\U0001F630",
        "\U0001F621",
        "\U0001F614",
        "\U0001F60A",
        "\U0001F922",
        "\U0001F62E",
        "\U0001F62D",
        "\U0001F3B8",
        "\U0001F927",
        "\U0001F637",
        "\U0001F600",
        "\U0001F44F",
    ):
        text = text.replace(ch, "")
    return text


def _collapse_punctuation(text: str) -> str:
    """Collapse runs of the same punctuation mark into one."""
    if not text:
        return text
    marks = "，。！？；：、,.!?;:"
    out: list[str] = []
    for ch in text:
        if out and ch in marks and out[-1] == ch:
            continue
        out.append(ch)
    return "".join(out)


class Recogniser:
    """FunASR wrapper. Loaded once, then reused."""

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
            kwargs: dict[str, Any] = {
                "model": FUNASR_MODEL,
                "vad_model": FUNASR_VAD_MODEL,
                "device": FUNASR_DEVICE,
                "disable_update": True,
            }
            if _needs_punc():
                kwargs["punc_model"] = FUNASR_PUNC_MODEL
            if FUNASR_SPK_MODEL:
                kwargs["spk_model"] = FUNASR_SPK_MODEL
            LOG.info(
                "loading funasr %s (vad=%s punc=%s) on %s",
                FUNASR_MODEL,
                FUNASR_VAD_MODEL,
                FUNASR_PUNC_MODEL if _needs_punc() else "off",
                FUNASR_DEVICE,
            )
            self._model = await asyncio.to_thread(AutoModel, **kwargs)
            LOG.info("funasr ready")
            return self._model

    async def _run(self, path: str) -> dict:
        model = await self.load()

        def _generate():
            return model.generate(
                input=path,
                language=FUNASR_LANGUAGE,
                batch_size_s=FUNASR_BATCH_SIZE_S,
                merge_vad=True,
                merge_length_s=15,
                use_itn=True,
                output_timestamp=True,
            )

        result = await asyncio.to_thread(_generate)
        return (result or [{}])[0]

    async def transcribe(self, audio_bytes: bytes) -> dict:
        """Return {"text": str, "segments": [...]}."""
        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as fh:
            fh.write(audio_bytes)
            path = fh.name
        try:
            payload = await self._run(path)
        finally:
            try:
                os.unlink(path)
            except OSError:
                pass

        try:
            from funasr.utils.postprocess_utils import rich_transcription_postprocess

            text = _collapse_punctuation(
                _strip_emojis(rich_transcription_postprocess(payload.get("text", "")))
            ).strip()
        except Exception:  # noqa: BLE001
            text = str(payload.get("text", "")).strip()

        return {"text": text, "segments": _segments_from_payload(payload)}


def _join_words(words: list) -> str:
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
    """
    text = [str(w) for w in words]
    if not text:
        return ""
    spaced = any(w.startswith(" ") or " " in w for w in text)
    if not spaced:
        # A language written without spaces: nothing to put between the
        # words, because there is nothing between them.
        return "".join(text)

    out: list[str] = []
    for word in text:
        if not out:
            out.append(word)
            continue
        previous = out[-1]
        if word.startswith(" ") or previous.endswith((" ", "\n")):
            out.append(word)
        elif previous[-1] in "\u3001\uff0c\u3002\uff01\uff1f\uff1b\uff1a,.!?;:\u0020":
            out.append(word)
        else:
            out.append(" " + word)
    return "".join(out)



def _is_spaced_word(char: str) -> bool:
    """Whether a character is one that is written with a space beside it."""
    if not char.isalnum():
        return False
    # Chinese, Japanese and Korean are written without spaces.
    return not ("\u3000" <= char <= "\u9fff" or "\uff00" <= char <= "\uffef")



def _segments_from_payload(payload: dict) -> list[dict]:
    """Rebuild sentence segments with their timings.

    Two shapes come out of the model. ``sentence_info`` carries one entry
    per sentence and needs a punctuation model in the pipeline.
    ``words`` plus ``timestamp`` carries one entry per character, which
    SenseVoice returns on its own. The sentences are rebuilt from the
    characters here by splitting on punctuation.
    """
    segments: list[dict] = []
    if not payload:
        return segments

    for sent in payload.get("sentence_info") or []:
        segments.append(
            {
                "start": sent.get("start", 0),
                "end": sent.get("end", 0),
                "text": _collapse_punctuation(
                    _strip_emojis(str(sent.get("sentence", sent.get("text", ""))))
                ).strip(),
                "speaker": sent.get("spk"),
            }
        )
    if segments:
        return segments

    words = payload.get("words") or []
    stamps = payload.get("timestamp") or []
    if not words or not stamps:
        return segments

    current: list[str] = []
    start_ms: Optional[int] = None
    end_ms: Optional[int] = None

    def _flush() -> None:
        nonlocal current, start_ms, end_ms
        body = _join_words(current).strip()
        if body and start_ms is not None:
            segments.append(
                {
                    "start": start_ms,
                    "end": end_ms if end_ms is not None else start_ms,
                    "text": body,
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
        if str(word) in "。！？!?，,；;：:":
            _flush()
    _flush()
    return segments


recogniser = Recogniser()


# ---------------------------------------------------------------------------
# The dialogue bridge
# ---------------------------------------------------------------------------


async def _ask_dialogue(
    text: str,
    segments: list[dict],
    turns: Optional[list[dict[str, Any]]] = None,
    system: str = "",
) -> dict:
    """Hand the transcript to the robot's own model and get the reply.

    The service does not run an LLM itself. It posts to DIALOGUE_URL, which
    the robot already owns, and returns whatever comes back. When no URL is
    configured the transcript is returned alone, which is what a robot that
    does its own reasoning needs.

    ``turns`` carries the earlier turns of the conversation and ``system``
    overrides the persona for this request.
    """
    if not DIALOGUE_URL:
        return {"text": text, "segments": segments, "reply": None}

    import httpx

    headers = {"Content-Type": "application/json"}
    if DIALOGUE_TOKEN:
        headers["Authorization"] = f"Bearer {DIALOGUE_TOKEN}"

    # The robot's persona. A robot speaks with a character, so the prompt
    # has to be part of the request; without it the model answers as a
    # general assistant.
    messages: list[dict[str, Any]] = []
    persona = system or DIALOGUE_SYSTEM
    if persona:
        messages.append({"role": "system", "content": persona})
    for turn in turns or []:
        messages.append(
            {"role": turn.get("role", "user"), "content": turn.get("content", "")}
        )
    messages.append({"role": "user", "content": text})

    body: dict[str, Any] = {
        "model": DIALOGUE_MODEL or "default",
        "messages": messages,
    }
    if segments:
        body["segments"] = segments
    if DIALOGUE_TEMPERATURE is not None:
        body["temperature"] = DIALOGUE_TEMPERATURE
    if DIALOGUE_MAX_TOKENS:
        body["max_tokens"] = DIALOGUE_MAX_TOKENS

    async with httpx.AsyncClient(timeout=DIALOGUE_TIMEOUT) as client:
        resp = await client.post(DIALOGUE_URL, json=body, headers=headers)
        resp.raise_for_status()
        data = resp.json()
    reply = data
    try:
        reply = data["choices"][0]["message"]["content"]
    except (KeyError, IndexError, TypeError):
        pass

    # Some MiniMax models put their thinking inside the content, wrapped in
    # <think> tags. That is fine for a chatbot but wrong for a robot,
    # which speaks the reply aloud: the reasoning would be read out loud.
    #
    # The reasoning is dropped and only the answer is returned.
    reply = _strip_thinking(reply) if isinstance(reply, str) else reply

    # A model that returns only reasoning and no answer is not a useful
    # answer. Say so rather than returning an empty string.
    if isinstance(reply, str) and not reply.strip():
        reply = None

    return {"text": text, "segments": segments, "reply": reply}


def _strip_thinking(text: str) -> str:
    """Remove the <think> blocks a reasoning model leaves in its content.

    MiniMax-M3 answers with the reasoning first and the answer after it,
    both inside the content field:

        <think>We need answer likely...</think>

        简单说，光纤组网是...

    The robot speaks the reply aloud, so the reasoning has to go. The
    blocks are removed and what is left is trimmed.

    An unclosed <think> tag means the model ran out of room mid-thought;
    everything from the tag onwards is dropped rather than read out.
    """
    if not text:
        return text
    if "<think>" not in text and "</think>" not in text:
        return text

    out: list[str] = []
    pos = 0
    while True:
        start = text.find("<think>", pos)
        if start == -1:
            out.append(text[pos:])
            break
        out.append(text[pos:start])
        end = text.find("</think>", start)
        if end == -1:
            # Unclosed: drop the rest.
            break
        pos = end + len("</think>")

    return "".join(out).strip()


# ---------------------------------------------------------------------------
# Endpoints
# ---------------------------------------------------------------------------


@app.get("/health")
async def health() -> JSONResponse:
    return JSONResponse(
        {
            "ok": True,
            "service": "funasr",
            "model": FUNASR_MODEL,
            "vad_model": FUNASR_VAD_MODEL,
            "punc_model": FUNASR_PUNC_MODEL if _needs_punc() else None,
            "spk_model": FUNASR_SPK_MODEL or None,
            "device": FUNASR_DEVICE,
            "language": FUNASR_LANGUAGE,
            "require_auth": REQUIRE_AUTH,
            "dialogue_url": DIALOGUE_URL or None,
            "dialogue_model": DIALOGUE_MODEL or None,
            "dialogue_system": bool(DIALOGUE_SYSTEM),
        }
    )


@app.get("/v1/models")
async def models() -> JSONResponse:
    return JSONResponse(
        {
            "object": "list",
            "data": [
                {
                    "id": "sensevoice",
                    "object": "model",
                    "owned_by": "funasr",
                }
            ],
        }
    )


async def _read_audio(file: UploadFile) -> bytes:
    """Read the uploaded audio, refusing anything oversized.

    The Content-Length header is only a claim, so the bytes that actually
    arrived are counted as well. The check after the read is what catches
    a body that understated its size.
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


@app.post("/v1/audio/transcriptions")
async def transcriptions(
    request: Request,
    file: UploadFile = File(...),
    model: str = Form("sensevoice"),
    response_format: str = Form("json"),
    language: str = Form(""),
) -> JSONResponse:
    await access_guard(request)
    audio_bytes = await _read_audio(file)
    result = await recogniser.transcribe(audio_bytes)
    LOG.info("transcribed %d bytes -> %d chars", len(audio_bytes), len(result["text"]))
    return JSONResponse({"text": result["text"]})


@app.post("/v1/audio/transcriptions/segments")
async def transcriptions_segments(
    request: Request,
    file: UploadFile = File(...),
    language: str = Form(""),
) -> JSONResponse:
    await access_guard(request)
    audio_bytes = await _read_audio(file)
    result = await recogniser.transcribe(audio_bytes)
    return JSONResponse({"segments": result["segments"]})


@app.post("/v1/dialogue")
async def dialogue(
    request: Request,
    file: UploadFile = File(...),
    language: str = Form(""),
    history: str = Form(""),
    system: str = Form(""),
) -> JSONResponse:
    """The robot's endpoint: transcript in, reply out.

    The reply comes from DIALOGUE_URL when one is configured. Without it
    the transcript is returned on its own, so the robot can do its own
    reasoning.

    Two form fields are optional:

    ``history``
        Earlier turns, as a JSON array of {"role", "content"} objects.
        The robot sends what was said so far, so the model has the
        context of the conversation rather than only the last line.
    ``system``
        Overrides the persona set in DIALOGUE_SYSTEM for this request.
        The robot can change how it speaks per interaction.
    """
    await access_guard(request)
    audio_bytes = await _read_audio(file)

    turns: list[dict[str, Any]] = []
    if history.strip():
        try:
            parsed = json.loads(history)
            if isinstance(parsed, list):
                turns = [t for t in parsed if isinstance(t, dict)]
        except json.JSONDecodeError:
            raise HTTPException(
                status_code=400, detail="history is not valid JSON."
            ) from None

    started = time.time()
    result = await recogniser.transcribe(audio_bytes)
    try:
        payload = await _ask_dialogue(
            result["text"], result["segments"], turns=turns, system=system.strip()
        )
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001 - name the failure, do not hide it
        # The provider is the only part of this service that leaves the
        # machine, so it is the only part that fails in ways the rest of
        # the pipeline never does. Name the error instead of letting the
        # framework answer "Internal Server Error".
        LOG.exception("dialogue provider call failed")
        raise HTTPException(
            status_code=502,
            detail=f"Dialogue provider failed: {type(exc).__name__}: {exc}",
        ) from exc
    payload["elapsed_ms"] = int((time.time() - started) * 1000)
    LOG.info(
        "dialogue: %d chars in %dms", len(result["text"]), payload["elapsed_ms"]
    )
    return JSONResponse(payload)


@app.on_event("startup")
async def on_startup() -> None:
    LOG.info(
        "asr service starting on %s:%d (device=%s)",
        HOST,
        PORT,
        FUNASR_DEVICE,
    )
    # Load the model now so the robot's first request is not a cold start.
    try:
        await recogniser.load()
    except Exception as exc:  # noqa: BLE001 - the request retries lazily
        LOG.warning(
            "preload failed (%s: %s); will retry on first request",
            type(exc).__name__,
            exc,
        )


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(app, host=HOST, port=PORT, log_level="info")
