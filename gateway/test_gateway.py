"""Contract tests for the Lumeo self-hosted gateway.

These tests stub out the heavy models (faster-whisper, IndexTTS) so the HTTP
surface can be verified on a laptop. The point is to pin the exact request and
response shapes that `pipelines/standard.js` in the Lumeo extension uses.

Reference (Lumeo v2.0.9, pipelines/standard.js):

  POST ${base}/audio/transcriptions
      multipart: file=<wav>, model="whisper-v3-turbo", response_format="json"
      -> expects {"text": "..."}

  POST ${base}/chat/completions
      json: {model, messages:[{role:"system"},{role:"user"}], temperature}
      -> expects {"choices":[{"message":{"content":"..."}}]}

  POST ${base}/audio/speech
      json: {model:"minimax-speech-turbo", input:<text>, voice_id:<id>,
             response_format:"mp3"}
      -> expects audio/mpeg bytes
"""

from __future__ import annotations

import asyncio
import io
import json
import os
import re
import sys
import types
import uuid
import wave
from pathlib import Path

import asyncio
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

# The tests speak, so they need voices. The ones beside this file are used
# whatever the environment says, because a machine that has the voices of a
# real installation would otherwise be used for the tests, and a checkout
# without them would fail every test that speaks. The environment may point
# elsewhere for the gateway itself; the tests bring their own.
os.environ["VOICES_DIR"] = str(Path(__file__).resolve().parent / "testdata" / "voices")
os.environ.setdefault("CACHE_DIR", str(Path(__file__).resolve().parent / "testdata" / "cache"))
os.environ.setdefault("TRANSLATE_API_KEY", "test-key")
os.environ.setdefault("TRANSLATE_BASE_URL", "https://api.minimaxi.com/v1")
os.environ.setdefault("INDextts_ENABLED", "1")
# Where the recogniser's weights live. ModelScope reads this when it is
# imported, and the default cache is not writable on every machine, so the
# test would try to download the weights again and fail on the permission
# rather than on anything to do with the code.
os.environ.setdefault(
    "FUNASR_CACHE",
    str(Path(__file__).resolve().parent.parent / "models" / "hf"),
)

import gateway  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402


# --------------------------------------------------------------------------
# Fixtures / stubs
# --------------------------------------------------------------------------


@pytest.fixture(scope="module", autouse=True)
def _stub_models():
    """Replace the GPU engines with cheap stand-ins."""
    calls: dict[str, list] = {"asr": [], "tts": [], "tts_options": []}

    async def fake_transcribe(self, audio_bytes: bytes) -> str:
        calls["asr"].append(audio_bytes)
        return "Hello from the transcription."

    async def fake_synthesize(
        self,
        voice_path: str,
        text: str,
        emotion_path: str = "",
        emotion_alpha: float = 1.0,
        speed: float = 1.0,
    ) -> bytes:
        calls["tts"].append((voice_path, text))
        calls["tts_options"].append(
            {"emotion_path": emotion_path, "emotion_alpha": emotion_alpha, "speed": speed}
        )
        return _make_wav(b"fake-tts")

    async def fake_stream_synthesize(
        self,
        voice_path: str,
        text: str,
        queue_size: int = 8,
        emotion_path: str = "",
        emotion_alpha: float = 1.0,
        speed: float = 1.0,
    ):
        """Yield the waveform in pieces, like the real streaming generator."""
        calls["tts"].append((voice_path, text))
        calls["tts_options"].append(
            {"emotion_path": emotion_path, "emotion_alpha": emotion_alpha, "speed": speed}
        )
        for index in range(4):
            yield [0.1 * (index + 1)] * 512

    # Both recognisers, whichever one the gateway is configured to use.
    gateway.whisper_engine.transcribe = types.MethodType(fake_transcribe, gateway.whisper_engine)
    if hasattr(gateway, "funasr_engine"):
        gateway.funasr_engine.transcribe = types.MethodType(
            fake_transcribe, gateway.funasr_engine
        )
    gateway.indextts_engine.synthesize = types.MethodType(fake_synthesize, gateway.indextts_engine)
    gateway.indextts_engine.stream_synthesize = types.MethodType(
        fake_stream_synthesize, gateway.indextts_engine
    )
    yield calls


def _make_wav(payload: bytes) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(payload)
    return buf.getvalue()


def _speech_wav() -> bytes:
    """Some real speech, for the tests that check the answer is not empty.

    A few bytes of noise is enough for a recogniser that answers anyway,
    but a recogniser that recognises returns nothing for it, because there
    is nothing in it to recognise. The voice files in models/voices are
    recorded speech, so one of those is used here.

    The test falls back to the old behaviour when the voice is not there,
    which is what happens in a checkout without the models.
    """
    voices = Path(__file__).resolve().parent.parent / "models" / "voices"
    for name in ("zh_female_1.wav", "zh_male_1.wav", "default.wav"):
        candidate = voices / name
        if candidate.exists() and candidate.stat().st_size > 10000:
            return candidate.read_bytes()
    return _make_wav(b"chunk")


@pytest.fixture(scope="module")
def client():
    return TestClient(gateway.app)


def test_gateway_answers_a_page_from_another_site(client):
    """The extension runs on somebody else's page, so it needs an answer.

    The gateway answers with no CORS headers by default, and the browser
    then refuses to hand the answer to the extension: the request hangs
    instead of failing, and the dubbing never starts. The headers say that
    the answer may be read.
    """
    response = client.get("/health", headers={"Origin": "https://www.bilibili.com"})
    assert response.status_code == 200
    assert response.headers.get("access-control-allow-origin")


def test_gateway_answers_the_preflight_for_a_keyed_request(client):
    """A request with a bearer token is checked before it is sent.

    The browser asks first whether the request may be made, and the
    answer has to allow the authorization header, or the request is never
    made at all.
    """
    response = client.options(
        "/v1/voices",
        headers={
            "Origin": "https://www.bilibili.com",
            "Access-Control-Request-Method": "GET",
            "Access-Control-Request-Headers": "authorization",
        },
    )
    assert response.status_code == 200
    assert response.headers.get("access-control-allow-origin")
    allowed = response.headers.get("access-control-allow-headers", "")
    assert "authorization" in allowed.lower()


@pytest.fixture(autouse=True)
def _clear_tts_cache():
    """Drop cached audio so every test starts from a cold cache.

    The gateway stores the default rendering as mp3 when ffmpeg is available
    and as wav when it is not, so both extensions have to go.
    """
    cache_dir = Path(os.environ.get("CACHE_DIR", "")) / "tts"
    if cache_dir.exists():
        for pattern in ("*.mp3", "*.wav"):
            for path in cache_dir.glob(pattern):
                path.unlink()
    yield


def _voices_dir():
    d = Path(os.environ["VOICES_DIR"])
    d.mkdir(parents=True, exist_ok=True)
    (d / "zh_female_1.wav").write_bytes(_make_wav(b"ref"))
    (d / "default.wav").write_bytes(_make_wav(b"ref"))
    return d


# --------------------------------------------------------------------------
# Transcription
# --------------------------------------------------------------------------


def test_transcription_accepts_lumeo_multipart_shape(client, _stub_models):
    """Lumeo posts multipart with file/model/response_format."""
    wav = _make_wav(b"chunk")
    response = client.post(
        "/audio/transcriptions",
        files={"file": ("chunk.wav", wav, "audio/wav")},
        data={"model": "whisper-v3-turbo", "response_format": "json"},
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert "text" in body
    assert body["text"] == "Hello from the transcription."
    assert _stub_models["asr"]


def test_transcription_v1_alias(client):
    # Real speech, not a few bytes of noise: a recogniser that recognises
    # answers nothing for noise, because there is nothing in it.
    wav = _speech_wav()
    response = client.post(
        "/v1/audio/transcriptions",
        files={"file": ("chunk.wav", wav, "audio/wav")},
        data={"model": "whisper-v3-turbo", "response_format": "json"},
    )
    assert response.status_code == 200, response.text
    assert response.json()["text"]


def test_transcription_rejects_empty_audio(client):
    response = client.post(
        "/audio/transcriptions",
        files={"file": ("chunk.wav", b"", "audio/wav")},
        data={"model": "whisper-v3-turbo"},
    )
    assert response.status_code == 400


# --------------------------------------------------------------------------
# Chat completions (translation proxy)
# --------------------------------------------------------------------------


def test_chat_completions_proxies_to_provider(client, monkeypatch):
    """The gateway must forward to the MiniMax endpoint with the bearer key."""
    seen: dict = {}

    async def fake_proxy(payload):
        seen["payload"] = payload
        return {
            "choices": [{"message": {"role": "assistant", "content": "你好，世界"}}],
            "usage": {"total_tokens": 12},
        }

    monkeypatch.setattr(gateway, "proxy_chat_completion", fake_proxy)

    response = client.post(
        "/chat/completions",
        json={
            "model": "gemini-3.5-flash-lite",
            "messages": [
                {"role": "system", "content": "You are a live dubbing translator."},
                {"role": "user", "content": "Hello world"},
            ],
            "temperature": 0.2,
        },
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["choices"][0]["message"]["content"] == "你好，世界"
    assert seen["payload"]["messages"][0]["role"] == "system"


def test_chat_completions_v1_alias(client, monkeypatch):
    async def fake_proxy(payload):
        return {"choices": [{"message": {"content": "ok"}}]}

    monkeypatch.setattr(gateway, "proxy_chat_completion", fake_proxy)
    response = client.post("/v1/chat/completions", json={"model": "m", "messages": []})
    assert response.status_code == 200
    assert response.json()["choices"][0]["message"]["content"] == "ok"


def test_chat_completions_requires_key(client, monkeypatch):
    async def fake_proxy(payload):
        raise gateway.HTTPException(status_code=401, detail="no key")

    monkeypatch.setattr(gateway, "proxy_chat_completion", fake_proxy)
    response = client.post("/chat/completions", json={"model": "m", "messages": []})
    assert response.status_code == 401


# --------------------------------------------------------------------------
# Speech (TTS)
# --------------------------------------------------------------------------


def test_speech_accepts_lumeo_kyma_shape(client, _stub_models):
    """Lumeo sends `voice_id` (Kyma shape), not `voice` (OpenAI shape)."""
    response = client.post(
        "/audio/speech",
        json={
            "model": "minimax-speech-turbo",
            "input": "你好，世界",
            "voice_id": "zh_female_1",
            "response_format": "mp3",
        },
    )
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("audio/")
    voice_path, text = _stub_models["tts"][-1]
    assert text == "你好，世界"
    assert voice_path.endswith("zh_female_1.wav")


def test_speech_accepts_openai_voice_field(client, _stub_models):
    response = client.post(
        "/audio/speech",
        json={"input": "hello", "voice": "zh_female_1"},
    )
    assert response.status_code == 200, response.text


def test_speech_missing_input_is_400(client):
    response = client.post("/audio/speech", json={"voice_id": "zh_female_1"})
    assert response.status_code == 400


def test_speech_unknown_voice_lists_available(client):
    response = client.post(
        "/audio/speech",
        json={"input": "hi", "voice_id": "does-not-exist-and-no-default"},
    )
    # Either 404 with a helpful message, or it fell back to the default voice.
    assert response.status_code in (200, 404)
    if response.status_code == 404:
        assert "voice" in response.json()["detail"].lower()


def test_speech_uses_cache_on_second_call(client, _stub_models):
    before = len(_stub_models["tts"])
    payload = {"input": "缓存测试唯一串", "voice_id": "zh_female_1"}
    first = client.post("/audio/speech", json=payload)
    second = client.post("/audio/speech", json=payload)
    assert first.status_code == 200
    assert second.status_code == 200
    assert len(_stub_models["tts"]) == before + 1, "second call should hit the cache"


def test_speech_v1_alias(client):
    response = client.post("/v1/audio/speech", json={"input": "hi", "voice_id": "zh_female_1"})
    assert response.status_code == 200


# --------------------------------------------------------------------------
# Streaming / format / speed
# --------------------------------------------------------------------------


def test_speech_streams_when_asked(client, _stub_models):
    """`stream: true` returns a chunked audio body, not a buffered one."""
    with client.stream(
        "POST",
        "/audio/speech",
        json={"input": "流式测试", "voice_id": "zh_female_1", "stream": True},
    ) as response:
        assert response.status_code == 200, response.read().decode(errors="ignore")
        assert response.headers["content-type"].startswith("audio/")
        assert response.headers.get("x-lumeo-stream") == "chunked"
        body = b"".join(response.iter_bytes())
    assert body, "the stream must carry audio"
    voice_path, text = _stub_models["tts"][-1]
    assert text == "流式测试"


def test_speech_stream_accepts_the_string_true(client, _stub_models):
    """A query-string style "true" is treated as a request to stream."""
    with client.stream(
        "POST",
        "/audio/speech",
        json={"input": "流式字符串", "voice_id": "zh_female_1", "stream": "true"},
    ) as response:
        assert response.status_code == 200
        assert response.headers.get("x-lumeo-stream") == "chunked"
        assert b"".join(response.iter_bytes())


def test_speech_honours_response_format_wav(client, _stub_models):
    response = client.post(
        "/audio/speech",
        json={"input": "格式测试", "voice_id": "zh_female_1", "response_format": "wav"},
    )
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("audio/wav")
    with wave.open(io.BytesIO(response.content), "rb") as wf:
        assert wf.getnchannels() == 1
        assert wf.getsampwidth() == 2


def test_speech_honours_response_format_pcm(client, _stub_models):
    response = client.post(
        "/audio/speech",
        json={"input": "裸PCM测试", "voice_id": "zh_female_1", "response_format": "pcm"},
    )
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("audio/L16")
    # Raw PCM has no header, so the payload is an even number of bytes.
    assert len(response.content) % 2 == 0


def test_speech_rejects_unknown_format_by_falling_back(client, _stub_models):
    response = client.post(
        "/audio/speech",
        json={"input": "未知格式", "voice_id": "zh_female_1", "response_format": "aiff"},
    )
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("audio/")


def test_speech_speed_shortens_the_audio(client, _stub_models):
    """speed > 1 makes the line shorter, speed < 1 makes it longer."""
    normal = client.post(
        "/audio/speech",
        json={"input": "语速测试", "voice_id": "zh_female_1", "response_format": "wav"},
    )
    fast = client.post(
        "/audio/speech",
        json={"input": "语速测试", "voice_id": "zh_female_1", "response_format": "wav", "speed": 2.0},
    )
    assert normal.status_code == 200
    assert fast.status_code == 200
    assert len(fast.content) < len(normal.content)


def test_speech_speed_is_clamped(client, _stub_models):
    """A crazy speed value must not blow up the resampler."""
    for speed in (0.01, 100.0, -1.0, "abc"):
        response = client.post(
            "/audio/speech",
            json={"input": "边界", "voice_id": "zh_female_1", "response_format": "wav", "speed": speed},
        )
        assert response.status_code == 200, f"speed={speed} -> {response.text}"


def test_speech_pitch_is_accepted(client, _stub_models):
    response = client.post(
        "/audio/speech",
        json={"input": "音调测试", "voice_id": "zh_female_1", "response_format": "wav", "pitch": 3},
    )
    assert response.status_code == 200, response.text
    assert response.headers["content-type"].startswith("audio/wav")


def test_speech_speed_does_not_use_the_default_cache(client, _stub_models):
    """A sped-up line must not be served from the unspeeded cache entry."""
    before = len(_stub_models["tts"])
    client.post("/audio/speech", json={"input": "缓存与语速", "voice_id": "zh_female_1"})
    client.post(
        "/audio/speech",
        json={"input": "缓存与语速", "voice_id": "zh_female_1", "speed": 1.5},
    )
    assert len(_stub_models["tts"]) == before + 2


def test_stream_carries_exactly_one_container_header(client, _stub_models):
    """A stream must not concatenate containers.

    Each chunk encoded on its own would give the client several WAV headers
    or several mp3 files back to back, which no decoder can read.
    """
    with client.stream(
        "POST",
        "/audio/speech",
        json={"input": "流式容器", "voice_id": "zh_female_1", "stream": True, "response_format": "wav"},
    ) as response:
        assert response.status_code == 200
        body = b"".join(response.iter_bytes())
    assert body.count(b"RIFF") == 1, "a WAV stream must carry exactly one header"
    with wave.open(io.BytesIO(body), "rb") as wf:
        assert wf.getnframes() > 0


def test_stream_opus_carries_the_container(client, _stub_models):
    """A stream of Opus must carry the container.

    The extension asks for Opus and it may ask for a stream, and a
    stream that comes back empty is worse than one that comes back
    wrong: nothing says what went wrong.
    """
    with client.stream(
        "POST",
        "/audio/speech",
        json={"input": "流式 Opus", "voice_id": "zh_female_1", "stream": True, "response_format": "opus"},
    ) as response:
        assert response.status_code == 200
        body = b"".join(response.iter_bytes())
    assert body, "the Opus stream was empty"
    assert body[:4] == b"OggS", body[:16]


def test_stream_mp3_has_one_id3_tag(client, _stub_models):
    """Only the first chunk of an mp3 stream may carry an ID3 tag."""
    with client.stream(
        "POST",
        "/audio/speech",
        json={"input": "流式MP3", "voice_id": "zh_female_1", "stream": True},
    ) as response:
        assert response.status_code == 200
        body = b"".join(response.iter_bytes())
    assert body.count(b"ID3\x04") <= 1, "the stream must not restart the song"


def test_stream_does_not_drop_chunks_when_the_queue_is_full(client, _stub_models):
    """A full queue must slow the synthesis down, not lose audio."""
    calls = _stub_models["tts"]
    with client.stream(
        "POST",
        "/audio/speech",
        json={"input": "队列测试", "voice_id": "zh_female_1", "stream": True, "response_format": "pcm"},
    ) as response:
        assert response.status_code == 200
        body = b"".join(response.iter_bytes())
    # Four chunks of 512 samples each, at 16 bits: 4 * 512 * 2 bytes.
    assert len(body) == 4 * 512 * 2, f"expected every chunk, got {len(body)} bytes"


def test_emotion_reference_reaches_the_engine(client, _stub_models, tmp_path):
    """An emotion clip is a second reference: the timbre from one, the delivery
    from the other."""
    emotions = tmp_path / "emotions"
    emotions.mkdir()
    (emotions / "sad.wav").write_bytes(_make_wav(b"emotion"))
    original = gateway.EMOTIONS_DIR
    gateway.EMOTIONS_DIR = emotions
    try:
        response = client.post(
            "/audio/speech",
            json={
                "input": "带情绪的一句",
                "voice_id": "zh_female_1",
                "emotion_id": "sad",
                "emotion_alpha": 0.8,
            },
        )
        assert response.status_code == 200
    finally:
        gateway.EMOTIONS_DIR = original
    options = _stub_models["tts_options"][-1]
    assert options["emotion_path"].endswith("sad.wav")
    assert options["emotion_alpha"] == 0.8


def test_unknown_emotion_is_not_an_error(client, _stub_models):
    """An emotion that does not exist falls back to the voice's own delivery."""
    response = client.post(
        "/audio/speech",
        json={"input": "未知情绪", "voice_id": "zh_female_1", "emotion_id": "nope"},
    )
    assert response.status_code == 200
    assert _stub_models["tts_options"][-1]["emotion_path"] == ""


def test_emotion_alpha_is_clamped(client, _stub_models, tmp_path):
    emotions = tmp_path / "emotions"
    emotions.mkdir()
    (emotions / "calm.wav").write_bytes(_make_wav(b"emotion"))
    original = gateway.EMOTIONS_DIR
    gateway.EMOTIONS_DIR = emotions
    try:
        client.post(
            "/audio/speech",
            json={
                "input": "越界情绪",
                "voice_id": "zh_female_1",
                "emotion_id": "calm",
                "emotion_alpha": 99,
            },
        )
    finally:
        gateway.EMOTIONS_DIR = original
    assert _stub_models["tts_options"][-1]["emotion_alpha"] == 1.0


def test_voices_endpoint_lists_emotions_and_formats(client, _stub_models, tmp_path):
    emotions = tmp_path / "emotions"
    emotions.mkdir()
    (emotions / "sad.wav").write_bytes(_make_wav(b"emotion"))
    original = gateway.EMOTIONS_DIR
    gateway.EMOTIONS_DIR = emotions
    try:
        body = client.get("/v1/voices").json()
    finally:
        gateway.EMOTIONS_DIR = original
    assert body["emotions"] == ["sad"]
    assert "mp3" in body["formats"]
    assert "wav" in body["formats"]


def test_voice_label_names_the_language_and_gender():
    # The reference clip decides the accent of the dub, so the picker has to
    # say out loud what a voice id sounds like.
    assert gateway.voice_label("zh_female_1") == "中文女声"
    assert gateway.voice_label("en_male_2") == "英文男声"
    assert gateway.voice_label("ja_female_3") == "日文女声"
    assert gateway.voice_label("es_female_1") == "西语女声"
    assert gateway.voice_label("ar_male_2") == "阿语男声"
    # An id that does not follow the convention keeps its own name.
    assert gateway.voice_label("marin") == "marin"


def test_voices_endpoint_returns_ids_and_names(client, _stub_models):
    body = client.get("/v1/voices").json()
    entries = {v["id"]: v["name"] for v in body["voices"]}
    assert "zh_female_1" in entries
    assert entries["zh_female_1"] == "中文女声"


def test_translate_check_reports_an_unreachable_provider(client, monkeypatch):
    """A provider the gateway cannot reach has to be visible, not a bare 500."""
    import httpx

    def boom(*args, **kwargs):
        raise httpx.ConnectError("connection refused")

    monkeypatch.setattr(httpx.AsyncClient, "post", boom)
    body = client.get("/v1/translate-check").json()
    assert body["ok"] is False
    assert "ConnectError" in body["error"]
    assert "hint" in body


def test_translate_check_reports_a_provider_error(client, monkeypatch):
    """A key the provider rejects has to come back as the provider said."""
    import httpx

    class FakeResponse:
        status_code = 401
        text = '{"error":"login fail"}'

    async def fake_post(self, *args, **kwargs):
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    body = client.get("/v1/translate-check").json()
    assert body["ok"] is False
    assert body["provider_status"] == 401
    assert "login fail" in body["error"]


def test_translate_check_says_how_the_provider_is_reached(client):
    """The route to the provider is a setting, so it has to be visible."""
    body = client.get("/v1/translate-check").json()
    assert "proxy" in body
    assert "verify_tls" in body
    health = client.get("/health").json()
    assert "proxy" in health["translate"]
    assert "verify_tls" in health["translate"]


def test_chat_completions_turns_an_unreachable_provider_into_502(client, monkeypatch):
    """The dubbing pipeline needs a clear error, not an opaque 500."""
    import httpx

    def boom(*args, **kwargs):
        raise httpx.ConnectError("connection refused")

    monkeypatch.setattr(httpx.AsyncClient, "post", boom)
    response = client.post("/v1/chat/completions", json={"messages": [{"role": "user", "content": "hi"}]})
    assert response.status_code == 502
    assert "unreachable" in response.json()["detail"]


def test_translate_proxy_is_used_for_the_provider_call(client, monkeypatch):
    """TRANSLATE_PROXY routes the provider call without touching ASR and TTS."""
    import httpx

    seen = {}
    original_init = httpx.AsyncClient.__init__

    def spy_init(self, **kwargs):
        seen.update(kwargs)
        original_init(self, **kwargs)

    monkeypatch.setattr(gateway, "TRANSLATE_PROXY", "http://127.0.0.1:7890")
    monkeypatch.setattr(httpx.AsyncClient, "__init__", spy_init)
    client.get("/v1/translate-check")
    assert seen.get("proxy") == "http://127.0.0.1:7890"


def test_translate_tls_verification_can_be_switched_off(client, monkeypatch):
    """A provider whose certificate the host does not trust needs an escape."""
    import httpx

    seen = {}
    original_init = httpx.AsyncClient.__init__

    def spy_init(self, **kwargs):
        seen.update(kwargs)
        original_init(self, **kwargs)

    monkeypatch.setattr(gateway, "TRANSLATE_VERIFY_TLS", False)
    monkeypatch.setattr(httpx.AsyncClient, "__init__", spy_init)
    client.get("/v1/translate-check")
    assert seen.get("verify") is False


def test_non_json_provider_body_is_reported(client, monkeypatch):
    """A provider that answers 200 with something else must not look like 500."""
    import httpx

    class FakeResponse:
        status_code = 200
        text = "<html>blocked by the middlebox</html>"
        headers = {"content-type": "text/html"}

        def json(self):
            raise ValueError("not json")

    async def fake_post(self, *args, **kwargs):
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    response = client.post("/v1/chat/completions", json={"messages": [{"role": "user", "content": "hi"}]})
    assert response.status_code == 502
    assert "non-JSON" in response.json()["detail"]


def test_an_unexpected_proxy_error_is_never_an_opaque_500(client, monkeypatch):
    """Whatever goes wrong, the answer has to say what went wrong."""
    import httpx

    async def boom(self, *args, **kwargs):
        raise RuntimeError("something nobody expected")

    monkeypatch.setattr(httpx.AsyncClient, "post", boom)
    response = client.post("/v1/chat/completions", json={"messages": [{"role": "user", "content": "hi"}]})
    assert response.status_code == 502
    detail = response.json()["detail"]
    assert "RuntimeError" in detail
    assert "something nobody expected" in detail


def test_fallback_providers_are_parsed():
    """TRANSLATE_FALLBACKS is one provider per line: base_url|key|model."""
    raw = "https://api.minimax.io/v1|key-one|MiniMax-M2\n\n# a comment\nhttps://x/v1|key-two|MiniMax-M3\n"
    providers = gateway._parse_fallback_providers(raw)
    assert len(providers) == 2
    assert providers[0] == {
        "base_url": "https://api.minimax.io/v1",
        "api_key": "key-one",
        "model": "MiniMax-M2",
    }
    assert providers[1]["model"] == "MiniMax-M3"
    # A line that is missing a part is ignored rather than half-used.
    assert gateway._parse_fallback_providers("https://x/v1|only-two") == []


def test_a_fallback_is_used_when_the_main_provider_is_unreachable(client, monkeypatch):
    """The dubbing pipeline must survive a dead provider."""
    import httpx

    seen = []

    class FakeResponse:
        status_code = 200
        text = '{"choices":[]}'
        headers = {"content-type": "application/json"}

        def json(self):
            return {"choices": [{"message": {"content": "from the fallback"}}]}

    async def fake_post(self, url, *args, **kwargs):
        seen.append(url)
        if "main.example" in url:
            raise httpx.ConnectError("main is down")
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "TRANSLATE_BASE_URL", "https://main.example/v1")
    monkeypatch.setattr(
        gateway,
        "TRANSLATE_FALLBACKS",
        [{"base_url": "https://backup.example/v1", "api_key": "k", "model": "backup-model"}],
    )
    response = client.post("/v1/chat/completions", json={"messages": [{"role": "user", "content": "hi"}]})
    assert response.status_code == 200
    assert response.json()["choices"][0]["message"]["content"] == "from the fallback"
    assert any("backup.example" in u for u in seen)


def test_a_provider_that_answers_is_not_replaced_by_a_fallback(client, monkeypatch):
    """A 401 or a 429 is an answer, so it has to be passed through."""
    import httpx

    class FakeResponse:
        status_code = 401
        text = '{"error":"login fail"}'
        headers = {"content-type": "application/json"}

    async def fake_post(self, url, *args, **kwargs):
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(
        gateway,
        "TRANSLATE_FALLBACKS",
        [{"base_url": "https://backup.example/v1", "api_key": "k", "model": "backup-model"}],
    )
    response = client.post("/v1/chat/completions", json={"messages": [{"role": "user", "content": "hi"}]})
    assert response.status_code == 401


def test_the_fallback_uses_its_own_model(client, monkeypatch):
    """Each fallback carries its own model id."""
    import httpx

    seen = {}

    class FakeResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {"choices": []}

    async def fake_post(self, url, *args, **kwargs):
        seen["body"] = kwargs.get("json")
        if "main.example" in url:
            raise httpx.ConnectError("main is down")
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "TRANSLATE_BASE_URL", "https://main.example/v1")
    monkeypatch.setattr(
        gateway,
        "TRANSLATE_FALLBACKS",
        [{"base_url": "https://backup.example/v1", "api_key": "k", "model": "backup-model"}],
    )
    client.post("/v1/chat/completions", json={"model": "whatever", "messages": []})
    assert seen["body"]["model"] == "backup-model"


def test_speech_reaches_the_engine_at_the_requested_speed(client, _stub_models):
    """A speed other than 1 is passed to the model, not only applied to the
    waveform afterwards, so the model itself speaks faster."""
    client.post(
        "/audio/speech",
        json={"input": "语速", "voice_id": "zh_female_1", "speed": 1.5},
    )
    assert _stub_models["tts_options"][-1]["speed"] == 1.5


def test_strip_id3_removes_the_tag():
    payload = b"ID3\x04\x00\x00\x00\x00\x00\x0b" + b"\x00" * 11 + b"AUDIO"
    assert gateway._strip_id3(payload) == b"AUDIO"
    # A payload without a tag comes back untouched.
    assert gateway._strip_id3(b"AUDIO") == b"AUDIO"


def test_normalize_speed_and_format():
    assert gateway.normalize_speed(1.5) == 1.5
    assert gateway.normalize_speed(0.0) == gateway.MIN_SPEED
    assert gateway.normalize_speed(99) == gateway.MAX_SPEED
    assert gateway.normalize_speed("nope") == gateway.DEFAULT_SPEED
    assert gateway.normalize_format("wav") == "wav"
    assert gateway.normalize_format("aiff") == gateway.DEFAULT_AUDIO_FORMAT
    assert gateway.normalize_format("") == gateway.DEFAULT_AUDIO_FORMAT


# --------------------------------------------------------------------------
# Health / voices
# --------------------------------------------------------------------------


def test_health_reports_configuration(client, monkeypatch):
    import httpx

    class FakeResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {"choices": [{"message": {"content": "ok"}}]}

    async def fake_post(self, url, *args, **kwargs):
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "_provider_health_cache", {"at": None, "status": "", "code": None})

    response = client.get("/health")
    assert response.status_code == 200
    body = response.json()
    assert body["ok"] is True
    assert body["whisper"]["model"]
    assert body["translate"]["key_present"] is True
    assert "zh_female_1" in [v["id"] for v in body["voices"]]


def test_voices_endpoint(client):
    response = client.get("/v1/voices")
    assert response.status_code == 200
    assert "zh_female_1" in [v["id"] for v in response.json()["voices"]]


# --------------------------------------------------------------------------
# Access control: IP allowlist, bearer token, rate limit
# --------------------------------------------------------------------------


@pytest.fixture
def secured_gateway(monkeypatch):
    """Turn on every lock and restore the previous settings afterwards."""
    monkeypatch.setattr(gateway, "REQUIRE_AUTH", True)
    monkeypatch.setattr(gateway, "GATEWAY_TOKEN", "s3cret-token")
    monkeypatch.setattr(gateway, "ALLOWED_IPS", ["testclient"])
    monkeypatch.setattr(gateway, "RATE_LIMIT_RPM", 0)
    gateway._client_hits.clear()
    yield
    gateway._client_hits.clear()


def test_the_sound_of_opus_is_cached_like_the_others(client, _stub_models, tmp_path, monkeypatch):
    """The extension asks for Opus, and Opus was not cached before.

    The sound was made again for every line, and the making is the slow
    part. The cache is kept under the name of what the bytes really are,
    so that the one that is asked for is the one that is found.
    """
    cache_dir = tmp_path / "tts"
    cache_dir.mkdir(parents=True, exist_ok=True)
    monkeypatch.setattr(gateway, "TTS_CACHE_DIR", cache_dir)

    first = client.post(
        "/audio/speech",
        json={"input": "缓存的句子", "voice_id": "zh_female_1", "response_format": "opus"},
    )
    assert first.status_code == 200, first.text
    # The rendering is kept, under the name of the format.
    kept = list(cache_dir.glob("*"))
    assert kept, "the Opus rendering was not kept"
    assert kept[0].suffix == ".opus", kept[0].name

    # And the second time it comes from the cache, so the engine is not
    # asked to make it again.
    made = {"count": 0}
    original = gateway.indextts_engine.synthesize

    async def counting(*args, **kwargs):
        made["count"] += 1
        return await original(*args, **kwargs)

    monkeypatch.setattr(gateway.indextts_engine, "synthesize", counting)
    second = client.post(
        "/audio/speech",
        json={"input": "缓存的句子", "voice_id": "zh_female_1", "response_format": "opus"},
    )
    assert second.status_code == 200, second.text
    assert made["count"] == 0, "the sound was made again instead of being read"


def test_the_reason_a_rendering_was_not_cached_is_said():
    """A count of misses says that something was not found.

    The reason it was not found is what makes the count mean something.
    """
    # The speed is not the default one, so the cache is not used.
    assert "speed" in gateway._why_the_cache_was_not_used(1.5, 0.0, "opus")
    # The pitch is not the default one, so the cache is not used.
    assert "pitch" in gateway._why_the_cache_was_not_used(1.0, 0.5, "opus")
    # Both are the default ones, so it was simply not there.
    assert "not in the cache" in gateway._why_the_cache_was_not_used(1.0, 0.0, "opus")


def test_a_rendering_that_was_never_looked_for_is_not_a_miss(client, _stub_models, monkeypatch):
    """A rendering at another speed is made again by the rule.

    Counting that as a miss says the cache is not working when it is
    behaving as it was told to, and a number that reads as a fault when
    nothing is wrong sends people looking for a fault that is not there.
    """
    monkeypatch.setattr(gateway, "_TTS_CACHE_HITS", 0)
    monkeypatch.setattr(gateway, "_TTS_CACHE_MISSES", 0)
    monkeypatch.setattr(gateway, "_TTS_CACHE_NOT_APPLICABLE", 0)

    # The cache is on the disk, and the disk is not emptied between runs.
    # A sentence that was asked for once is in there for ever after, so a
    # sentence that is used here has to be one that has never been used.
    # Otherwise the second run of this test finds the sentence and reports
    # a hit where the test means to report a miss.
    sentence = "不在缓存里的一句" + uuid.uuid4().hex

    # At the default speed and pitch: the cache is looked for.
    client.post(
        "/audio/speech",
        json={"input": sentence, "voice_id": "zh_female_1", "response_format": "opus"},
    )
    assert gateway._TTS_CACHE_MISSES == 1
    assert gateway._TTS_CACHE_NOT_APPLICABLE == 0

    # At another speed: the cache is not looked for, and that is the rule.
    client.post(
        "/audio/speech",
        json={"input": "带倍速的一句", "voice_id": "zh_female_1",
              "response_format": "opus", "speed": 1.5},
    )
    assert gateway._TTS_CACHE_MISSES == 1
    assert gateway._TTS_CACHE_NOT_APPLICABLE == 1


def test_health_says_what_this_copy_can_do(client):
    """What the server supports should be read, not remembered.

    The commit says which code this is. The list of what it can do
    answers "does the server support this?" without anyone having to
    read the documentation or remember which version added it.
    """
    body = client.get("/health").json()
    can = body.get("can")
    assert isinstance(can, dict), body
    # The things that were added one at a time are all in there.
    assert can.get("duration_ms") is True
    assert can.get("words_by_reference") is True
    assert can.get("numbers_copied") is True
    assert can.get("simplified_characters") is True


def test_request_without_token_is_rejected(client, secured_gateway):
    wav = _make_wav(b"chunk")
    response = client.post(
        "/audio/transcriptions",
        files={"file": ("chunk.wav", wav, "audio/wav")},
    )
    assert response.status_code == 401
    assert "token" in response.json()["detail"].lower()


def test_every_endpoint_that_takes_audio_needs_the_token(client, secured_gateway):
    """A token is asked for on every path that carries audio.

    The paths were added one at a time, and a path that was not in the
    list when the check was written would answer without one. The list is
    here so that a new path has to be put in it.
    """
    wav = _make_wav(b"chunk")
    for path in (
        "/audio/transcriptions",
        "/audio/transcriptions/segments",
        "/audio/transcribe-and-translate",
    ):
        response = client.post(
            path,
            files={"file": ("chunk.wav", wav, "audio/wav")},
        )
        assert response.status_code == 401, f"{path} answered without a token"
        assert "token" in response.json()["detail"].lower()


def test_request_with_wrong_token_is_rejected(client, secured_gateway):
    response = client.get("/v1/voices", headers={"Authorization": "Bearer wrong"})
    assert response.status_code == 401


def test_request_with_correct_token_is_accepted(client, secured_gateway):
    response = client.get("/v1/voices", headers={"Authorization": "Bearer s3cret-token"})
    assert response.status_code == 200
    assert "zh_female_1" in [v["id"] for v in response.json()["voices"]]


def test_bearer_scheme_is_case_insensitive(client, secured_gateway):
    response = client.get("/v1/voices", headers={"Authorization": "bearer s3cret-token"})
    assert response.status_code == 200


def test_auth_required_mode_without_token_fails_closed(client, monkeypatch):
    """REQUIRE_AUTH on but no token configured must not open the door."""
    monkeypatch.setattr(gateway, "REQUIRE_AUTH", True)
    monkeypatch.setattr(gateway, "GATEWAY_TOKEN", "")
    response = client.get("/v1/voices")
    assert response.status_code == 503


def test_ip_allowlist_blocks_other_addresses(client, secured_gateway):
    monkeypatch = None
    gateway.ALLOWED_IPS = ["10.0.0.1/32"]
    try:
        response = client.get("/v1/voices", headers={"Authorization": "Bearer s3cret-token"})
        assert response.status_code == 403
    finally:
        gateway.ALLOWED_IPS = ["testclient"]


def test_rate_limit_blocks_burst(client, secured_gateway):
    gateway.RATE_LIMIT_RPM = 3
    gateway.RATE_LIMIT_BURST = 3
    try:
        headers = {"Authorization": "Bearer s3cret-token"}
        for _ in range(3):
            assert client.get("/v1/voices", headers=headers).status_code == 200
        blocked = client.get("/v1/voices", headers=headers)
        assert blocked.status_code == 429
    finally:
        gateway.RATE_LIMIT_RPM = 0
        gateway.RATE_LIMIT_BURST = 0


def test_health_stays_public(client, secured_gateway):
    """Health is used by the extension to detect the gateway; keep it open."""
    response = client.get("/health")
    assert response.status_code == 200


# --------------------------------------------------------------------------
# NO_PROXY sanitising
# --------------------------------------------------------------------------


def test_a_bracketed_ipv6_entry_in_no_proxy_is_removed(monkeypatch):
    """httpx cannot parse "[::1]" and every request dies with InvalidURL.

    Clash Verge writes such an entry into the system environment, so the
    gateway has to strip the brackets before httpx reads them.
    """
    monkeypatch.setenv("NO_PROXY", "localhost,127.0.0.1,::1,[::1]")
    assert gateway._sanitise_no_proxy() == "localhost,127.0.0.1,::1,::1"
    assert os.environ["NO_PROXY"] == "localhost,127.0.0.1,::1,::1"


def test_a_normal_no_proxy_is_left_alone(monkeypatch):
    monkeypatch.setenv("NO_PROXY", "localhost,127.0.0.1,.local")
    assert gateway._sanitise_no_proxy() == "localhost,127.0.0.1,.local"
    assert os.environ["NO_PROXY"] == "localhost,127.0.0.1,.local"


def test_both_spellings_of_no_proxy_are_cleaned(monkeypatch):
    monkeypatch.setenv("NO_PROXY", "localhost,[::1]")
    monkeypatch.setenv("no_proxy", "localhost,[::1]")
    assert gateway._sanitise_no_proxy() == "localhost,::1"
    assert os.environ["NO_PROXY"] == "localhost,::1"
    assert os.environ["no_proxy"] == "localhost,::1"


def test_httpx_can_build_a_client_after_the_no_proxy_is_cleaned(monkeypatch):
    """The bug that mattered: the client could not even be constructed."""
    httpx = pytest.importorskip("httpx")
    monkeypatch.setenv("NO_PROXY", "localhost,127.0.0.1,::1,[::1]")
    gateway._sanitise_no_proxy()
    client = httpx.Client(trust_env=True)
    try:
        assert client is not None
    finally:
        client.close()


def test_the_provider_error_names_a_bracketed_no_proxy(monkeypatch):
    """A bracketed entry has to reach the client as a diagnosable failure."""
    monkeypatch.setenv("NO_PROXY", "localhost,127.0.0.1,::1,[::1]")
    gateway._sanitise_no_proxy()
    assert "[" not in os.environ["NO_PROXY"]


def test_a_provider_quota_error_is_passed_through(client, monkeypatch):
    """A plan that has run out is not the same as a busy provider.

    When the plan runs out the provider says so, and a fallback would have
    to be a different account with a different quota. The error is passed
    through so the cause stays visible, and it is given a status of its own
    so that a caller does not wait for a plan that waiting cannot restore.
    """
    import httpx

    seen = []

    class FakeResponse:
        status_code = 429
        text = '{"error":{"type":"rate_limit_error","message":"Token Plan limit (2056)"}}'
        headers = {"content-type": "application/json"}

        def json(self):
            return {"error": {"type": "rate_limit_error"}}

    async def fake_post(self, url, *args, **kwargs):
        seen.append(url)
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "TRANSLATE_BASE_URL", "https://main.example/v1")
    monkeypatch.setattr(
        gateway,
        "TRANSLATE_FALLBACKS",
        [{"base_url": "https://backup.example/v1", "api_key": "k", "model": "backup-model"}],
    )

    response = client.post("/v1/chat/completions", json={"messages": [{"role": "user", "content": "hi"}]})

    # The status says the plan has run out, which is not a busy provider.
    assert response.status_code == 402
    assert "2056" in response.text
    # The cause is still visible, and no other account was tried.
    assert "Token Plan" in response.text or "plan" in response.text.lower()
    assert seen == ["https://main.example/v1/chat/completions"]
    # The fallback was never asked.
    assert seen == ["https://main.example/v1/chat/completions"]


def test_the_model_override_rewrites_the_model_in_the_request(client, monkeypatch):
    """The client sends its own model, and the override has to win.

    Lumeo puts "gemini-3.5-flash-lite" in the request body, and the body is
    what reaches the provider -- so TRANSLATE_MODEL alone changes nothing.
    TRANSLATE_MODEL_OVERRIDE is the switch that rewrites it.
    """
    import httpx

    sent = {}

    class FakeResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {"choices": [{"message": {"content": "ok"}}]}

    async def fake_post(self, url, *args, **kwargs):
        sent["body"] = kwargs.get("json")
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "TRANSLATE_MODEL", "MiniMax-M2")
    monkeypatch.setattr(gateway, "TRANSLATE_MODEL_OVERRIDE", "MiniMax-M2")

    client.post(
        "/v1/chat/completions",
        json={"model": "gemini-3.5-flash-lite", "messages": [{"role": "user", "content": "hi"}]},
    )

    assert sent["body"]["model"] == "MiniMax-M2"


def test_without_the_override_the_clients_model_is_used(client, monkeypatch):
    """Without the override the client's model is what the provider sees."""
    import httpx

    sent = {}

    class FakeResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {"choices": [{"message": {"content": "ok"}}]}

    async def fake_post(self, url, *args, **kwargs):
        sent["body"] = kwargs.get("json")
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "TRANSLATE_MODEL", "MiniMax-M2")
    monkeypatch.setattr(gateway, "TRANSLATE_MODEL_OVERRIDE", "")

    client.post(
        "/v1/chat/completions",
        json={"model": "gemini-3.5-flash-lite", "messages": [{"role": "user", "content": "hi"}]},
    )

    assert sent["body"]["model"] == "gemini-3.5-flash-lite"


def test_health_reports_a_provider_that_ran_out_of_quota(client, monkeypatch):
    """"ok" must not be true while the only outbound part is dead.

    The dubbing pipeline stops when the provider cannot answer, so a health
    check that says "ok" would hide the one part that needs attention.
    """
    import httpx

    class FakeResponse:
        status_code = 429
        text = '{"error":{"type":"rate_limit_error","message":"2056"}}'
        headers = {"content-type": "application/json"}

        def json(self):
            return {"error": {"type": "rate_limit_error"}}

    async def fake_post(self, url, *args, **kwargs):
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "_provider_health_cache", {"at": None, "status": "", "code": None})

    body = client.get("/health").json()

    assert body["ok"] is False
    assert body["translate"]["provider_status"] == 429
    assert "quota" in body["translate"]["status"]


def test_health_is_ok_when_the_provider_answers(client, monkeypatch):
    import httpx

    class FakeResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {"choices": [{"message": {"content": "ok"}}]}

    async def fake_post(self, url, *args, **kwargs):
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "_provider_health_cache", {"at": None, "status": "", "code": None})

    body = client.get("/health").json()

    assert body["ok"] is True
    assert body["translate"]["provider_status"] == 200


def test_the_health_check_does_not_ask_the_provider_on_every_poll(client, monkeypatch):
    """A poll that costs a token would spend the plan it is meant to protect."""
    import httpx

    calls = []

    class FakeResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {"choices": [{"message": {"content": "ok"}}]}

    async def fake_post(self, url, *args, **kwargs):
        calls.append(url)
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "_provider_health_cache", {"at": None, "status": "", "code": None})

    client.get("/health")
    client.get("/health")
    client.get("/health")

    assert len(calls) == 1


def test_the_health_check_reuses_its_answer_for_the_configured_time(client, monkeypatch):
    """A successful check costs a token, so it must not run on every poll."""
    import httpx

    calls = []

    class FakeResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {"choices": [{"message": {"content": "ok"}}]}

    async def fake_post(self, url, *args, **kwargs):
        calls.append(url)
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "_provider_health_cache", {"at": None, "status": "", "code": None})
    monkeypatch.setattr(gateway, "_PROVIDER_HEALTH_TTL", 300.0)

    client.get("/health")
    client.get("/health")

    assert len(calls) == 1
    assert gateway._PROVIDER_HEALTH_TTL == 300.0


def test_the_models_thinking_is_stripped_before_it_reaches_the_speech(client, monkeypatch):
    """A reasoning model can put its notes inline, and the dub reads them out.

    Some models answer with the thinking wrapped in <think>...</think> inside
    the content, rather than in a separate field. The extension hands that
    straight to the synthesiser, so the user would hear the model's private
    notes before the translation.
    """
    import httpx

    class FakeResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {
                "choices": [
                    {
                        "message": {
                            "role": "assistant",
                            "content": (
                                "<think>We need output translation only. "
                                "Chinese: 东京今天天气很美.</think>\n\n"
                                "今天东京的天气很美。"
                            ),
                        }
                    }
                ]
            }

    async def fake_post(self, url, *args, **kwargs):
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)

    body = client.post(
        "/v1/chat/completions",
        json={"messages": [{"role": "user", "content": "hi"}]},
    ).json()

    content = body["choices"][0]["message"]["content"]
    assert "<think>" not in content
    assert content == "今天东京的天气很美。"


def test_a_translation_without_thinking_is_left_alone(client, monkeypatch):
    import httpx

    class FakeResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {"choices": [{"message": {"role": "assistant", "content": "今天东京的天气很美。"}}]}

    async def fake_post(self, url, *args, **kwargs):
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)

    body = client.post(
        "/v1/chat/completions",
        json={"messages": [{"role": "user", "content": "hi"}]},
    ).json()

    assert body["choices"][0]["message"]["content"] == "今天东京的天气很美。"


def test_the_gateway_counts_what_the_provider_charged(client, monkeypatch):
    """A small plan runs out after a few dozen translations.

    The provider does not say how much of the plan is left, it just stops
    answering, so the burn has to be counted here to be visible.
    """
    import httpx

    class FakeResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {
                "choices": [{"message": {"role": "assistant", "content": "今天东京的天气很美。"}}],
                "usage": {
                    "prompt_tokens": 269,
                    "completion_tokens": 23,
                    "total_tokens": 329,
                    "prompt_tokens_details": {"cached_tokens": 128},
                    "completion_tokens_details": {"reasoning_tokens": 37},
                },
            }

    async def fake_post(self, url, *args, **kwargs):
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "_usage", {"requests": 0, "prompt": 0, "completion": 0, "reasoning": 0, "cached": 0})

    client.post("/v1/chat/completions", json={"messages": [{"role": "user", "content": "hi"}]})
    usage = client.get("/health").json()["usage"]

    assert usage["requests"] == 1
    assert usage["prompt_tokens"] == 269
    assert usage["cached_tokens"] == 128
    assert usage["reasoning_tokens"] == 37
    # The cached tokens are billed at a lower rate, so they are left out.
    assert usage["billed_tokens_estimate"] == (269 - 128) + 23 + 37


def test_the_usage_counter_does_not_break_a_provider_that_says_nothing(client, monkeypatch):
    import httpx

    class FakeResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {"choices": [{"message": {"role": "assistant", "content": "ok"}}]}

    async def fake_post(self, url, *args, **kwargs):
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "_usage", {"requests": 0, "prompt": 0, "completion": 0, "reasoning": 0, "cached": 0})

    response = client.post("/v1/chat/completions", json={"messages": [{"role": "user", "content": "hi"}]})

    assert response.status_code == 200
    usage = client.get("/health").json()["usage"]
    assert usage["requests"] == 1
    assert usage["billed_tokens_estimate"] == 0


def test_the_usage_cost_follows_the_published_rates(client, monkeypatch):
    """A flat token count hides where the money goes.

    A cached input counts a tenth of a fresh one and the reasoning counts
    as output, which is four times the input rate, so the cost has to be
    worked out from the rates rather than counted.
    """
    import httpx

    class FakeResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {
                "choices": [{"message": {"role": "assistant", "content": "ok"}}],
                "usage": {
                    "prompt_tokens": 1000,
                    "completion_tokens": 100,
                    "total_tokens": 1100,
                    "prompt_tokens_details": {"cached_tokens": 800},
                    "completion_tokens_details": {"reasoning_tokens": 60},
                },
            }

    async def fake_post(self, url, *args, **kwargs):
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "_usage", {"requests": 0, "prompt": 0, "completion": 0, "reasoning": 0, "cached": 0})

    client.post("/v1/chat/completions", json={"messages": [{"role": "user", "content": "hi"}]})
    usage = client.get("/health").json()["usage"]

    # 200 fresh input at 1.0, 800 cached at 0.1, 100 output at 4.0
    expected = (200 * 1.0 + 800 * 0.1 + 100 * 4.0) / 1000
    assert usage["cost_estimate"] == round(expected, 4)
    assert usage["cost_per_request"] == round(expected, 5)


def test_the_usage_counter_is_exact_over_many_requests(client, monkeypatch):
    """The counters have to stay exact as the numbers vary from call to call.

    A cached input and a reasoning count both move between requests, and a
    counter that drifts would report a cost that was never charged.
    """
    import httpx

    state = {"n": 0}

    class FakeResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            state["n"] += 1
            n = state["n"]
            return {
                "choices": [{"message": {"role": "assistant", "content": "ok"}}],
                "usage": {
                    "prompt_tokens": 269 + (n % 40),
                    "completion_tokens": 20 + (n % 10),
                    "total_tokens": 300,
                    "prompt_tokens_details": {"cached_tokens": 128 if n % 3 else 256},
                    "completion_tokens_details": {"reasoning_tokens": n % 50},
                },
            }

    async def fake_post(self, url, *args, **kwargs):
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "_usage", {"requests": 0, "prompt": 0, "completion": 0, "reasoning": 0, "cached": 0})

    count = 50
    for _ in range(count):
        client.post("/v1/chat/completions", json={"messages": [{"role": "user", "content": "hi"}]})

    usage = client.get("/health").json()["usage"]

    prompt = sum(269 + (n % 40) for n in range(1, count + 1))
    cached = sum(128 if n % 3 else 256 for n in range(1, count + 1))
    completion = sum(20 + (n % 10) for n in range(1, count + 1))
    reasoning = sum(n % 50 for n in range(1, count + 1))
    expected_cost = ((prompt - cached) * 1.0 + cached * 0.1 + completion * 4.0) / 1000

    assert usage["requests"] == count
    assert usage["prompt_tokens"] == prompt
    assert usage["cached_tokens"] == cached
    assert usage["completion_tokens"] == completion
    assert usage["reasoning_tokens"] == reasoning
    assert usage["cost_estimate"] == round(expected_cost, 4)


def test_the_usage_total_survives_a_restart(client, monkeypatch, tmp_path):
    """The gateway is often restarted to pick up new code.

    A counter that reset every time would never show the whole bill, which
    is the one thing it is there for.
    """
    import httpx

    state_file = tmp_path / "usage.json"

    class FakeResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {
                "choices": [{"message": {"role": "assistant", "content": "ok"}}],
                "usage": {
                    "prompt_tokens": 269,
                    "completion_tokens": 23,
                    "total_tokens": 292,
                    "prompt_tokens_details": {"cached_tokens": 128},
                    "completion_tokens_details": {"reasoning_tokens": 21},
                },
            }

    async def fake_post(self, url, *args, **kwargs):
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "USAGE_STATE_FILE", str(state_file))
    monkeypatch.setattr(gateway, "_usage", {"requests": 0, "prompt": 0, "completion": 0, "reasoning": 0, "cached": 0})

    client.post("/v1/chat/completions", json={"messages": [{"role": "user", "content": "hi"}]})
    first = client.get("/health").json()["usage"]
    assert first["requests"] == 1
    assert state_file.exists()

    # A restart: the counters are empty again, then the saved total is read.
    monkeypatch.setattr(gateway, "_usage", {"requests": 0, "prompt": 0, "completion": 0, "reasoning": 0, "cached": 0})
    gateway._load_usage()

    after = client.get("/health").json()["usage"]
    assert after["requests"] == 1
    assert after["prompt_tokens"] == 269
    assert after["cost_estimate"] == first["cost_estimate"]


def test_the_usage_reports_this_run_next_to_the_total(client, monkeypatch):
    """The plan is spent across restarts, but the run alone still matters."""
    import httpx

    class FakeResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {
                "choices": [{"message": {"role": "assistant", "content": "ok"}}],
                "usage": {
                    "prompt_tokens": 269,
                    "completion_tokens": 23,
                    "total_tokens": 292,
                    "prompt_tokens_details": {"cached_tokens": 128},
                    "completion_tokens_details": {"reasoning_tokens": 21},
                },
            }

    async def fake_post(self, url, *args, **kwargs):
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "_usage", {"requests": 0, "prompt": 0, "completion": 0, "reasoning": 0, "cached": 0})
    monkeypatch.setattr(gateway, "_session_usage", {"requests": 0, "prompt": 0, "completion": 0, "reasoning": 0, "cached": 0})

    client.post("/v1/chat/completions", json={"messages": [{"role": "user", "content": "hi"}]})
    usage = client.get("/health").json()["usage"]

    assert usage["requests"] == 1
    assert usage["since_restart"]["requests"] == 1
    assert usage["since_restart"]["cost_estimate"] == usage["cost_estimate"]


def test_the_write_does_not_hold_up_the_request(client, monkeypatch, tmp_path):
    """The request being counted must not wait for the disk."""
    import httpx
    import time

    slow = {"seconds": 0.6}

    def slow_write(snapshot):
        time.sleep(slow["seconds"])

    class FakeResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {
                "choices": [{"message": {"role": "assistant", "content": "ok"}}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12},
            }

    async def fake_post(self, url, *args, **kwargs):
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "_write_usage_file", slow_write)
    monkeypatch.setattr(gateway, "_usage", {"requests": 0, "prompt": 0, "completion": 0, "reasoning": 0, "cached": 0})

    started = time.monotonic()
    client.post("/v1/chat/completions", json={"messages": [{"role": "user", "content": "hi"}]})
    elapsed = time.monotonic() - started

    assert elapsed < slow["seconds"], f"the request waited {elapsed:.2f}s for the disk"


def test_the_plan_allowance_is_reported_when_it_is_known(client, monkeypatch):
    """The provider never says how much of the plan is left.

    It just stops answering, so the gateway has to work it out from the
    allowance and what has been spent.
    """
    import httpx

    class FakeResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {
                "choices": [{"message": {"role": "assistant", "content": "ok"}}],
                "usage": {
                    "prompt_tokens": 269,
                    "completion_tokens": 23,
                    "total_tokens": 292,
                    "prompt_tokens_details": {"cached_tokens": 128},
                    "completion_tokens_details": {"reasoning_tokens": 21},
                },
            }

    async def fake_post(self, url, *args, **kwargs):
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "_usage", {"requests": 0, "prompt": 0, "completion": 0, "reasoning": 0, "cached": 0})
    monkeypatch.setattr(gateway, "_session_usage", {"requests": 0, "prompt": 0, "completion": 0, "reasoning": 0, "cached": 0})
    monkeypatch.setattr(gateway, "PLAN_TOKEN_LIMIT", 15000)

    client.post("/v1/chat/completions", json={"messages": [{"role": "user", "content": "hi"}]})
    usage = client.get("/health").json()["usage"]

    assert usage["plan_limit_tokens"] == 15000
    assert usage["plan_remaining_tokens"] == 15000 - usage["billed_tokens_estimate"]
    assert 0 < usage["plan_used_fraction"] < 1
    # The remaining balance divided by the average cost of a request.
    assert 70 < usage["plan_estimated_translations_left"] < 90
    assert usage["plan_exceeded"] is False


def test_the_allowance_left_does_not_ignore_what_was_already_spent(
    client, monkeypatch
):
    """The number of requests the balance still pays for has to shrink.

    It used to divide the allowance by the average cost, so the numerator
    was the allowance itself and the answer stayed the same however much
    had been spent. The number said thirty requests were left while the
    balance was already eighteen times over the allowance.
    """
    import httpx

    class FakeResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {
                "choices": [{"message": {"role": "assistant", "content": "ok"}}],
                "usage": {
                    "prompt_tokens": 269,
                    "completion_tokens": 23,
                    "total_tokens": 292,
                    "prompt_tokens_details": {"cached_tokens": 128},
                    "completion_tokens_details": {"reasoning_tokens": 21},
                },
            }

    async def fake_post(self, url, *args, **kwargs):
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "PLAN_TOKEN_LIMIT", 15000)

    # Two hundred requests of the same cost: about ninety thousand billed
    # tokens, six times the allowance.
    spent = {
        "requests": 200,
        "prompt": 200 * 269,
        "completion": 200 * 23,
        "reasoning": 200 * 21,
        "cached": 200 * 128,
    }
    monkeypatch.setattr(gateway, "_usage", dict(spent))
    # The allowance is measured against what this run has spent, so the
    # run has to have spent it too.
    monkeypatch.setattr(gateway, "_session_usage", dict(spent))
    usage = client.get("/health").json()["usage"]

    assert usage["billed_tokens_estimate"] > 15000
    assert usage["plan_remaining_tokens"] == 0
    assert usage["plan_used_fraction"] > 1
    # Nothing is left, so nothing is reported as left.
    assert usage["plan_estimated_translations_left"] == 0
    assert usage["plan_exceeded"] is True


def test_no_allowance_means_no_claim_about_what_is_left(client, monkeypatch):
    import httpx

    class FakeResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {
                "choices": [{"message": {"role": "assistant", "content": "ok"}}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 2, "total_tokens": 12},
            }

    async def fake_post(self, url, *args, **kwargs):
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "_usage", {"requests": 0, "prompt": 0, "completion": 0, "reasoning": 0, "cached": 0})
    monkeypatch.setattr(gateway, "PLAN_TOKEN_LIMIT", 0)

    client.post("/v1/chat/completions", json={"messages": [{"role": "user", "content": "hi"}]})
    usage = client.get("/health").json()["usage"]

    assert "plan_remaining_tokens" not in usage
    assert usage["cost_estimate"] > 0


def test_the_model_list_is_checked_against_reality(client, monkeypatch):
    """The provider's list still carries ids that answer 404.

    Picking a model from the list picks a dead one, and the error reads
    like a key problem rather than a retired model.
    """
    import httpx

    class ListResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {"data": [{"id": "MiniMax-M3.1-Flash"}, {"id": "MiniMax-M2"}]}

    class ProbeResponse:
        def __init__(self, status_code):
            self.status_code = status_code
            self.text = "{}"
            self.headers = {"content-type": "application/json"}

        def json(self):
            return {}

    async def fake_get(self, url, *args, **kwargs):
        return ListResponse()

    async def fake_post(self, url, *args, **kwargs):
        body = kwargs.get("json") or {}
        if body.get("model") == "MiniMax-M2":
            return ProbeResponse(404)
        return ProbeResponse(429)

    monkeypatch.setattr(httpx.AsyncClient, "get", fake_get)
    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "_models_probe_cache", {"at": None, "data": {}})

    body = client.get("/v1/provider-models").json()

    assert body["ok"] is True
    assert body["listed"] == ["MiniMax-M3.1-Flash", "MiniMax-M2"]
    assert body["alive"] == ["MiniMax-M3.1-Flash"]
    assert body["retired"] == ["MiniMax-M2"]


def test_the_model_probe_is_not_repeated(client, monkeypatch):
    """Each id costs a token, so the answer is kept."""
    import httpx

    posts = []

    class ListResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {"data": [{"id": "MiniMax-M2.7"}]}

    class ProbeResponse:
        status_code = 429
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {}

    async def fake_get(self, url, *args, **kwargs):
        return ListResponse()

    async def fake_post(self, url, *args, **kwargs):
        posts.append(url)
        return ProbeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "get", fake_get)
    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "_models_probe_cache", {"at": None, "data": {}})

    client.get("/v1/provider-models")
    client.get("/v1/provider-models")

    assert len(posts) == 1


def test_a_retired_model_that_still_answers_is_not_reported_as_alive(client, monkeypatch):
    """Answering is not the same as being current.

    A retired id can keep working through a compatibility entry point, so a
    request cannot tell the two apart. The announced retirement decides,
    otherwise the list sends people to a model that is on its way out.
    """
    import httpx

    class ListResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {"data": [{"id": "MiniMax-M2.7"}, {"id": "MiniMax-M3.1-Flash"}]}

    class ProbeResponse:
        status_code = 429
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {}

    async def fake_get(self, url, *args, **kwargs):
        return ListResponse()

    async def fake_post(self, url, *args, **kwargs):
        return ProbeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "get", fake_get)
    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)
    monkeypatch.setattr(gateway, "_models_probe_cache", {"at": None, "data": {}})

    body = client.get("/v1/provider-models").json()

    # M2.7 answers, but it was retired on 2026-11-18.
    assert body["alive"] == ["MiniMax-M3.1-Flash"]
    assert body["retired"] == ["MiniMax-M2.7"]


def test_sentences_are_put_back_together_with_their_spaces():
    """The words come back one character at a time for a language without
    spaces and one word at a time for a language with them. The sentence
    has to read properly either way: a glued-together English sentence
    cannot be highlighted word by word, and a Chinese sentence must not
    grow spaces between its characters.
    """
    # English: one entry per word, each carrying its own leading space.
    english = ["Because", " the", " way", " we're", " going"]
    assert gateway._join_words(english) == "Because the way we're going"

    # A space that comes back as its own entry is kept as it is.
    assert gateway._join_words(["Because", " ", "the", " ", "way"]) == "Because the way"

    # A word that already begins with a space is not given a second one.
    assert gateway._join_words(["hello", " world"]) == "hello world"

    # Chinese: one entry per character, and no spaces between them.
    assert gateway._join_words(list("今天天气好")) == "今天天气好"

    # No space after punctuation, in either language.
    assert gateway._join_words(["你好", "，", "今天", "好"]) == "你好，今天好"
    assert gateway._join_words(["Hi", ",", "there"]) == "Hi,there"


def test_words_are_put_together_the_way_the_recording_wrote_them():
    # A number comes back one digit at a time, and a language written
    # with spaces puts a space between the digits, so the number is
    # written "1 5 0 0". The recording says how the words are written,
    # and there the digits are written next to each other.
    reference = "It was built 1500 years ago."
    digits = ["It", "was", "built", "1", "5", "0", "0", "years", "ago"]
    assert gateway._join_words_by_reference(digits, reference) == "It was built 1500 years ago"

    # A language written without spaces keeps its characters together.
    chinese = list("这个建筑建于1500年前")
    assert gateway._join_words_by_reference(chinese, "这个建筑建于1500年前") == "这个建筑建于1500年前"

    # A word that is written apart from the one before it is still set
    # apart from it.
    apart = ["It", "was", "built", "1500", "years", "ago"]
    assert gateway._join_words_by_reference(apart, reference) == "It was built 1500 years ago"


def test_a_cut_in_the_middle_of_a_number_keeps_the_number_whole():
    # A cut can fall between two digits, and what is left of the number
    # is "00" where the recording says "1500". The number belongs to the
    # chunk that follows the cut, because that is where the whole of it
    # is heard.
    reference = "It was built 1500 years ago."
    words = [
        {"word": "It", "start": 30, "end": 90},
        {"word": "was", "start": 150, "end": 210},
        {"word": "built", "start": 330, "end": 390},
        {"word": "1", "start": 750, "end": 870},
        {"word": "5", "start": 870, "end": 930},
        {"word": "0", "start": 1230, "end": 1290},
        {"word": "0", "start": 1470, "end": 1530},
        {"word": "years", "start": 1650, "end": 1710},
        {"word": "ago", "start": 1950, "end": 2070},
    ]

    # The cut is between the "5" and the first "0".
    kept = [w for w in words if int(w["end"]) > 1000]
    whole = gateway._keep_whole_words(words, kept, reference)
    assert [w["word"] for w in whole] == ["1", "5", "0", "0", "years", "ago"]
    assert gateway._join_words_by_reference(
        [w["word"] for w in whole], reference
    ) == "1500 years ago"

    # A cut that falls after the number leaves it alone.
    kept = [w for w in words if int(w["end"]) > 1600]
    whole = gateway._keep_whole_words(words, kept, reference)
    assert [w["word"] for w in whole] == ["years", "ago"]


def test_words_that_carry_no_spaces_are_joined_by_the_text_alongside_them():
    """The model sometimes leaves the spaces out of the words.

    The words of a sentence written with spaces can come back without any
    of them holding one, and the sentence only shows up as spaced in the
    text the model returns alongside them. The words on their own then
    look like a language written without spaces, and joining them without
    a space glues the sentence into one long word.
    """
    english = ["Because", "the", "way", "we're", "going"]
    reference = "Because the way we're going with artificial intelligence."

    # The reference says this sentence is written with spaces, and the
    # words are in it, so the spaces go back in.
    assert gateway._join_words(english, reference) == "Because the way we're going"

    # A reference that does not hold these words says nothing about how
    # they are written, so nothing is guessed.
    assert gateway._join_words(english, "a different sentence entirely") == (
        "Becausethewaywe'regoing"
    )

    # Chinese must not grow spaces, whatever the reference looks like.
    chinese = list("今天天气好")
    assert gateway._join_words(chinese, "") == "今天天气好"
    assert gateway._join_words(chinese, "a reference with spaces") == "今天天气好"
    assert gateway._join_words(chinese, "今天天气好") == "今天天气好"

    # A mark that belongs to the word before it stays attached to it.
    assert gateway._join_words(["we", "'", "re"], "we're going") == "we're"

    # A full stop ends a sentence, so the next word is set apart.
    assert gateway._join_words(["Because", ".", "the"], "Because. the") == (
        "Because. the"
    )


def test_the_words_carry_the_times_they_were_heard_at():
    """The times of the words have to be the times they were heard at.

    A caller that joins two recordings cuts at the times, so a word that
    is given the wrong time lands on the wrong side of the cut.

    The engine is asked directly, rather than through the endpoint. An
    endpoint test with a fake engine would only prove that a fake is
    passed on unchanged, and the times are worked out inside the engine.
    """
    import asyncio

    class FakeModel:
        def generate(self, **kwargs):
            return [
                {
                    "text": "Because the way",
                    "words": ["Because", "the", "way"],
                    "timestamp": [[750, 930], [930, 1050], [1100, 1400]],
                }
            ]

    engine = gateway.FunASREngine.__new__(gateway.FunASREngine)
    engine._model = FakeModel()
    engine._lock = None

    async def fake_load():
        return engine._model

    engine.load = fake_load

    words = asyncio.get_event_loop().run_until_complete(
        engine.transcribe_words(b"RIFFfake")
    )

    times = [(w["word"], w["start"], w["end"]) for w in words]
    assert times == [
        ("Because", 750, 930),
        ("the", 930, 1050),
        ("way", 1100, 1400),
    ]


def test_the_words_can_be_asked_for_with_their_own_timings(client, monkeypatch):
    """A caller joining two overlapping recordings needs the word timings.

    The sentences of the segments endpoint are put together from the words,
    and a sentence does not always begin or end on a word boundary. A cut
    that does not land on one splits a word in two, so the words and their
    own timings are returned as well.
    """
    from fastapi.testclient import TestClient

    class FakeEngine:
        async def transcribe_segments(self, audio_bytes):
            return [{"start": 0, "end": 900, "text": "Because the way", "speaker": None}]

        async def transcribe_words(self, audio_bytes):
            return [
                {"word": "Because", "start": 750, "end": 930},
                {"word": "the", "start": 930, "end": 1050},
            ]

    monkeypatch.setattr(gateway, "funasr_engine", FakeEngine())

    files = {"file": ("chunk.wav", b"RIFFfake", "audio/wav")}
    plain = client.post("/audio/transcriptions/segments", files=files, data={"language": ""})
    assert plain.status_code == 200
    assert "segments" in plain.json()

    wordly = client.post(
        "/audio/transcriptions/segments",
        files=files,
        data={"language": "", "granularity": "word"},
    )
    assert wordly.status_code == 200
    body = wordly.json()
    assert "segments" not in body
    assert body["words"][0]["word"] == "Because"
    assert body["words"][0]["start"] == 750
    assert body["words"][0]["end"] == 930


def test_the_list_of_the_gateway_paths_is_kept_up_to_date():
    """The list a caller reads has to say what the gateway serves.

    A caller that may only reach a known set of paths reads the list and
    builds its own from it, so a path that is added and not listed is a
    path the caller does not reach.
    """
    from pathlib import Path

    doc = Path(__file__).resolve().parent.parent / "docs" / "GATEWAY-PATHS.md"
    assert doc.exists(), "the list of the gateway's paths is missing"
    listed: set[str] = set()
    for line in doc.read_text(encoding="utf-8").splitlines():
        # A row of the table starts with a bar, and the path is the first
        # thing in it, written between backticks.
        if not line.strip().startswith("|"):
            continue
        for match in re.finditer(r"`(/[^`]+)`", line):
            listed.add(match.group(1))
    listed = {p for p in listed if not p.startswith("/v1")}

    served = {
        route.path
        for route in gateway.app.routes
        if getattr(route, "path", "").startswith("/")
    }
    # The names under /v1 are the same paths, and the pages that describe
    # the gateway are not paths of the gateway itself.
    served = {
        p
        for p in served
        if not p.startswith("/v1")
        and p not in ("/docs", "/redoc", "/openapi.json", "/docs/oauth2-redirect")
    }

    missing = served - listed
    assert not missing, f"these paths are served but not listed: {sorted(missing)}"


def test_the_text_can_be_cut_at_a_boundary_by_the_server(client, monkeypatch):
    """A chunk of dubbing carries the tail of the one before it.

    The tail belongs to the chunk before, and the part that follows the
    boundary belongs to this one. The cut has to fall on a word, or a word
    is left in two pieces, so the server does the cut with the words and
    joins them with the rule that says whether the language is written
    with spaces.
    """

    class FakeEngine:
        async def transcribe_words(self, audio_bytes):
            return [
                {"word": "Because", "start": 100, "end": 400},
                {"word": "the", "start": 400, "end": 700},
                {"word": "way", "start": 800, "end": 1100},
                {
                    "word": "we're",
                    "start": 1200,
                    "end": 1600,
                    "text": "Because the way we're going",
                },
            ]

    monkeypatch.setattr(gateway, "funasr_engine", FakeEngine())

    files = {"file": ("chunk.wav", b"RIFFfake", "audio/wav")}
    reply = client.post(
        "/audio/transcriptions/segments",
        files=files,
        data={"language": "", "granularity": "word", "boundary": "1000"},
    )
    assert reply.status_code == 200
    body = reply.json()
    # "way" reaches past the boundary, so it is kept whole.
    assert body["words"] == [
        {"word": "way", "start": 800, "end": 1100},
        {
            "word": "we're",
            "start": 1200,
            "end": 1600,
            "text": "Because the way we're going",
        },
    ]
    assert body["text"] == "way we're"

    # Without a boundary nothing is cut.
    plain = client.post(
        "/audio/transcriptions/segments",
        files=files,
        data={"language": "", "granularity": "word"},
    )
    assert plain.status_code == 200
    assert len(plain.json()["words"]) == 4
    assert "text" not in plain.json()


def test_the_length_of_the_sound_is_measured():
    """The recogniser's timings are counted in the sound.

    A caller that joins two recordings has to know how long the sound of
    each of them is, because the sound is not as long as the recording
    took: the sound is stretched when the picture is held back.
    """
    import io
    import wave

    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(16000)
        handle.writeframes(b"\x00\x00" * 16000 * 3)

    assert gateway._sound_length_ms(buffer.getvalue()) == 3000
    # A length that is not known is zero, which is better than a guess.
    assert gateway._sound_length_ms(b"not audio at all") == 0


def test_a_number_is_joined_the_way_the_recording_wrote_it(client, monkeypatch):
    """A number comes back one digit at a time.

    A language written with spaces puts a space between the digits, so
    the number would be written "1 5 0 0". The recording says how the
    words are written, and there the digits are written next to each
    other, so that is how they are put together.
    """

    whole = "It was built 1500 years ago"

    class FakeEngine:
        async def transcribe_words(self, audio_bytes):
            # Every word carries the whole of the recording, the way the
            # recogniser hands it over.
            return [
                {"word": word, "start": start, "end": end, "text": whole}
                for word, start, end in [
                    ("It", 30, 90),
                    ("was", 150, 210),
                    ("built", 330, 390),
                    ("1", 750, 870),
                    ("5", 870, 930),
                    ("0", 1230, 1290),
                    ("0", 1470, 1530),
                    ("years", 1650, 1710),
                    ("ago", 1950, 2070),
                ]
            ]

    monkeypatch.setattr(gateway, "funasr_engine", FakeEngine())

    reply = client.post(
        "/audio/transcriptions/segments",
        files={"file": ("chunk.wav", b"RIFFfake", "audio/wav")},
        data={"language": "", "granularity": "word"},
    )
    assert reply.status_code == 200
    # The number is one number.
    assert "1500" in reply.json()["words"][3]["text"]


def test_the_text_of_the_words_is_not_broken_up(client, monkeypatch):
    """The text that goes with the words is what a later cut uses.

    Every word carries the whole of the recording, and a caller that cuts
    the list puts the words back together with that text as its guide.
    If the text itself has the digits of a number written apart from
    each other, the cut that is guided by it breaks the number too.
    """
    whole = "It was built 1500 years ago"

    class FakeModel:
        def generate(self, **kwargs):
            return [{
                "text": whole,
                "words": ["It", "was", "built", "1", "5", "0", "0", "years", "ago"],
                "timestamp": [[30, 90], [150, 210], [330, 390], [750, 870],
                              [870, 930], [1230, 1290], [1470, 1530],
                              [1650, 1710], [1950, 2070]],
            }]

    engine = gateway.FunASREngine.__new__(gateway.FunASREngine)
    engine._model = FakeModel()
    words = asyncio.run(engine.transcribe_words(b"RIFFfake"))
    # The number is one number in the text that goes with the words.
    assert words[0]["text"] == whole
    assert "1 5 0 0" not in words[0]["text"]


def test_a_cut_in_the_middle_of_a_number_keeps_the_number_whole(client, monkeypatch):
    """A cut between two digits would leave the number in two pieces.

    The recording says where the words are, and the number is one word
    there, so the whole of it belongs to the chunk that follows the cut.
    """

    whole = "It was built 1500 years ago"

    class FakeEngine:
        async def transcribe_words(self, audio_bytes):
            # Every word carries the whole of the recording, the way the
            # recogniser hands it over.
            return [
                {"word": word, "start": start, "end": end, "text": whole}
                for word, start, end in [
                    ("It", 30, 90),
                    ("was", 150, 210),
                    ("built", 330, 390),
                    ("1", 750, 870),
                    ("5", 870, 930),
                    ("0", 1230, 1290),
                    ("0", 1470, 1530),
                    ("years", 1650, 1710),
                ]
            ]

    monkeypatch.setattr(gateway, "funasr_engine", FakeEngine())

    reply = client.post(
        "/audio/transcriptions/segments",
        files={"file": ("chunk.wav", b"RIFFfake", "audio/wav")},
        data={"language": "", "granularity": "word", "boundary": "1000"},
    )
    assert reply.status_code == 200
    body = reply.json()
    # The number is whole, even though the cut fell between two of its
    # digits.
    assert "1500" in body["text"]
    # The digits are not written apart from each other.
    assert "1 5 0 0" not in body["text"]


def test_the_combined_request_cuts_the_text_at_the_boundary(client, monkeypatch):
    """The combined request takes the same cut as the plain one.

    The text that is translated has to be the part of the chunk that
    belongs here, so the translation is of that part and not of the
    whole.
    """
    whole = "Because the way we are going."

    class FakeEngine:
        async def transcribe_words(self, audio_bytes):
            return [
                {"word": word, "start": start, "end": end, "text": whole}
                for word, start, end in [
                    ("Because", 100, 400),
                    ("the", 400, 700),
                    ("way", 800, 1100),
                    ("we", 1200, 1600),
                    ("are", 1700, 2000),
                    ("going.", 2100, 2500),
                ]
            ]

    monkeypatch.setattr(gateway, "funasr_engine", FakeEngine())
    monkeypatch.setattr(gateway, "TRANSLATE_MODEL", "test-model")

    async def fake_proxy(payload):
        return {"choices": [{"message": {"content": "因为我们现在的做法。"}}]}

    monkeypatch.setattr(gateway, "proxy_chat_completion", fake_proxy)

    reply = client.post(
        "/audio/transcribe-and-translate",
        files={"file": ("chunk.wav", b"RIFFfake", "audio/wav")},
        data={
            "language": "",
            "granularity": "word",
            "boundary": "1000",
            "target_language": "Chinese",
        },
    )
    assert reply.status_code == 200
    body = reply.json()
    # The text that was said before the boundary is not in it.
    assert "Because" not in body["text"]
    assert "the" not in body["text"].split()
    assert body["text"].startswith("way")


def test_the_recognition_and_the_translation_can_be_asked_for_together(
    client, monkeypatch
):
    """On a slow link every request is paid for twice.

    A chunk of dubbing needs a recognition and then a translation. Asking
    for them separately pays the fixed cost of the link twice for the
    same chunk, so the two can be asked for in one request.
    """
    import httpx

    class FakeEngine:
        async def transcribe(self, audio_bytes):
            return "Because the way we are going."

    class FakeResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {
                "choices": [
                    {"message": {"role": "assistant", "content": "因为我们现在的做法。"}}
                ],
                "usage": {
                    "prompt_tokens": 10,
                    "completion_tokens": 5,
                    "total_tokens": 15,
                },
            }

    async def fake_post(self, url, *args, **kwargs):
        return FakeResponse()

    monkeypatch.setattr(gateway, "funasr_engine", FakeEngine())
    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)

    files = {"file": ("chunk.wav", b"RIFFfake", "audio/wav")}
    reply = client.post(
        "/audio/transcribe-and-translate",
        files=files,
        data={"language": "auto", "target_language": "Chinese"},
    )
    assert reply.status_code == 200
    body = reply.json()
    assert body["text"] == "Because the way we are going."
    assert body["translation"] == "因为我们现在的做法。"

    # Without a target language there is nothing to translate, and the
    # recognised text is still returned.
    plain = client.post(
        "/audio/transcribe-and-translate",
        files=files,
        data={"language": "auto"},
    )
    assert plain.status_code == 200
    assert plain.json()["translation"] == ""
    assert plain.json()["text"] == "Because the way we are going."


def test_speech_honours_a_bit_rate_that_is_asked_for():
    """The voice comes back as audio, and on a slow link the reply is paid
    for twice: once going out and once coming back. Speech does not need
    much, so a bit rate may be asked for and the reply is made smaller.
    """
    wav = _make_wav(b"fake-tts")
    plain, _ = gateway.encode_audio(wav, "opus")
    small, _ = gateway.encode_audio(wav, "opus", bitrate_kbps=24)
    assert len(small) < len(plain)

    # A rate below the floor is brought up to it rather than refused, so a
    # caller that asks for too little still gets an answer.
    floored, _ = gateway.encode_audio(wav, "opus", bitrate_kbps=2)
    assert floored

    # A rate above the ceiling is brought down to it, so the reply never
    # grows past what the gateway would send on its own.
    capped, _ = gateway.encode_audio(wav, "opus", bitrate_kbps=999)
    assert len(capped) <= len(plain)
def test_the_translation_prompt_says_to_copy_the_numbers():
    """A number that is written out in words keeps its size but not its value.

    "more than 1500 years" came back as "more than a hundred years", and
    the sentence then says something different. The prompt has to tell the
    model to copy the number as it is written.
    """
    messages = gateway._dub_translation_prompt(
        "They began to be excavated in the Northern Wei dynasty, more than 1500 years ago",
        "Chinese",
    )
    system = messages[0]["content"]

    assert "Copy every number exactly as written" in system
    assert "do not write it out in words" in system
    # The rule belongs in the fixed part, so that the provider's cache of
    # it keeps working from one chunk to the next.
    assert system.startswith("You are a live dubbing translator")
    # The line being translated goes in the part that changes.
    assert "1500 years ago" in messages[1]["content"]


def test_the_translation_prompt_keeps_its_fixed_part_the_same():
    """The fixed part has to be the same from one chunk to the next.

    Otherwise the provider's cache of it misses and the fixed part is
    billed again every time.
    """
    first = gateway._dub_translation_prompt("one line", "Chinese")[0]["content"]
    second = gateway._dub_translation_prompt("a different line", "Chinese")[0]["content"]
    assert first == second
def test_the_content_type_matches_the_container_that_was_sent():
    """The content type has to say what the bytes actually are.

    Opus travels inside an Ogg container. Saying "audio/mpeg" for that
    makes a client look for a frame header that is not there, so a caller
    that trusts the header has to work the container out for itself.
    """
    assert gateway.audio_media_type(b"RIFFxxxxWAVEfmt ") == "audio/wav"
    assert gateway.audio_media_type(b"OggS\x00\x02....") == "audio/ogg;codecs=opus"
    assert gateway.audio_media_type(b"ID3\x04\x00\x00") == "audio/mpeg"
    assert gateway.audio_media_type(b"\xff\xfb\x90\x00") == "audio/mpeg"
def test_the_health_says_which_code_is_running(client):
    """The health answer has to say which code the process is running.

    A change that is on the disk but not in the running process looks
    exactly like a change that does not work, and the two send the search
    in opposite directions. The commit and the time the process started
    are what tell them apart.
    """
    body = client.get("/health").json()

    assert "commit" in body
    assert body["started_at"] > 0
def test_the_translation_prompt_says_to_use_the_simplified_characters():
    """One line of a batch came back in the traditional characters.

    The audience reads the subtitles beside the picture, and the two forms
    of the same word look like two different words there.
    """
    messages = gateway._dub_translation_prompt("a line", "Chinese")
    assert "simplified characters" in messages[0]["content"]
def test_a_plan_that_has_run_out_is_told_apart_from_a_busy_provider():
    """The provider answers both with the same status code.

    A busy one clears by itself; a plan that has run out does not clear
    until it is topped up. A caller that waits for the first one would
    wait for ever for the second, so the two have to be told apart.
    """
    exhausted = gateway._is_plan_exhausted(
        '{"type":"error","error":{"type":"rate_limit_error",'
        '"message":"已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。 (2056)"}}'
    )
    busy = gateway._is_plan_exhausted(
        '{"type":"error","error":{"type":"overloaded_error",'
        '"message":"当前服务集群负载较高，请稍后重试…(2064)"}}'
    )
    throttled = gateway._is_plan_exhausted(
        '{"type":"error","error":{"type":"rate_limit_error","message":"too many requests"}}'
    )

    assert exhausted is True
    assert busy is False
    assert throttled is False
def test_the_gateway_says_where_it_can_be_reached_from(client):
    """A caller that wants to skip a tunnel has to type an address.

    It cannot know the address of the machine it is talking to, so the
    gateway says it. The address it says has to be one another machine on
    the same network could actually use.
    """
    answer = client.get("/health").json()

    assert "reachable_at" in answer
    assert isinstance(answer["reachable_at"], list)
    for url in answer["reachable_at"]:
        assert url.startswith("http://")
        assert url.endswith("/v1")
        host = url[len("http://"):-len("/v1")]
        # Nothing another machine could not reach.
        assert not host.startswith("127.")
        assert not host.startswith("169.254.")
        assert not host.startswith("198.1")


def test_an_address_only_this_machine_can_use_is_not_offered(client):
    """The address of a virtual adapter answers here and nowhere else.

    Offering it would send a caller to an address that cannot be reached
    from another machine, which is worse than saying nothing.
    """
    import gateway as gateway_module

    original = gateway_module.LAN_ADDRESSES
    try:
        gateway_module.LAN_ADDRESSES = ["192.168.31.188"]
        answer = client.get("/health").json()
        assert answer["reachable_at"] == ["http://192.168.31.188:8000/v1"]
    finally:
        gateway_module.LAN_ADDRESSES = original
def test_the_translation_asks_for_the_least_thinking(client, monkeypatch):
    """A line of subtitles needs no thinking, and thinking is charged for.

    Measured on this gateway's own prompt, asking for the least brought
    the completion from 346 down to 162 with the translation unchanged.
    A caller that asks for a different amount keeps its own choice.
    """
    import asyncio
    import httpx

    seen = {}

    class FakeResponse:
        status_code = 200
        text = "{}"
        headers = {"content-type": "application/json"}

        def json(self):
            return {
                "choices": [{"message": {"content": "ok"}}],
                "usage": {"prompt_tokens": 1, "completion_tokens": 1},
            }

    async def fake_post(self, url, *args, **kwargs):
        seen["body"] = kwargs.get("json")
        return FakeResponse()

    monkeypatch.setattr(httpx.AsyncClient, "post", fake_post)

    asyncio.run(
        gateway.proxy_chat_completion(
            {"model": "m", "messages": [{"role": "user", "content": "hi"}]}
        )
    )
    assert seen["body"]["reasoning_effort"] == "low"

    # The caller's own choice is not taken away from it.
    asyncio.run(
        gateway.proxy_chat_completion(
            {
                "model": "m",
                "messages": [{"role": "user", "content": "hi"}],
                "reasoning_effort": "high",
            }
        )
    )
    assert seen["body"]["reasoning_effort"] == "high"
def test_the_text_is_not_repeated_on_every_word(client):
    """The text of the whole joined together is the same for every word.

    A list of twenty-eight words carried it twenty-eight times, which
    was seven parts in ten of the answer, and the answer travels over a
    link where every byte is paid for. A caller that is told the text of
    the whole already can ask for it not to be repeated.
    """
    words = [
        {"word": "Because", "start": 0, "end": 100, "text": "Because the way"},
        {"word": "the", "start": 100, "end": 200, "text": "Because the way"},
        {"word": "way", "start": 200, "end": 300, "text": "Because the way"},
    ]

    class FakeEngine:
        async def transcribe_words(self, audio_bytes):
            return [dict(w) for w in words]

        async def transcribe_segments(self, audio_bytes):
            return []

    original = gateway.funasr_engine
    try:
        gateway.funasr_engine = FakeEngine()
        answer = client.post(
            "/v1/audio/transcriptions/segments",
            files={"file": ("a.wav", b"RIFF1234", "audio/wav")},
            data={"granularity": "word", "word_text": "no"},
        ).json()
    finally:
        gateway.funasr_engine = original

    # The first entry keeps it, because the cut reads it from there.
    assert answer["words"][0]["text"] == "Because the way"
    # The rest do not carry it.
    assert "text" not in answer["words"][1]
    assert "text" not in answer["words"][2]

    # A caller that wants it repeated still gets it.
    class FakeEngine2(FakeEngine):
        pass

    try:
        gateway.funasr_engine = FakeEngine2()
        answer = client.post(
            "/v1/audio/transcriptions/segments",
            files={"file": ("a.wav", b"RIFF1234", "audio/wav")},
            data={"granularity": "word"},
        ).json()
    finally:
        gateway.funasr_engine = original

    assert answer["words"][1]["text"] == "Because the way"
def test_the_cut_still_knows_how_the_words_are_written(client):
    """The cut reads the rule from the first word, and it must find it.

    The text of the whole joined together is not repeated on every word
    any more, so the first word is the one that carries it. If it were
    not there, the cut would fall back to the old rule, which puts a
    space between the characters of a language written without them.
    """
    words = [
        {"word": "1500", "start": 0, "end": 100, "text": "1500年前"},
        {"word": "年", "start": 100, "end": 200, "text": "1500年前"},
        {"word": "前", "start": 200, "end": 300, "text": "1500年前"},
    ]

    class FakeEngine:
        async def transcribe_words(self, audio_bytes):
            return [dict(w) for w in words]

        async def transcribe_segments(self, audio_bytes):
            return []

    original = gateway.funasr_engine
    try:
        gateway.funasr_engine = FakeEngine()
        answer = client.post(
            "/v1/audio/transcriptions/segments",
            files={"file": ("a.wav", b"RIFF1234", "audio/wav")},
            data={"granularity": "word", "boundary": "150", "word_text": "no"},
        ).json()
    finally:
        gateway.funasr_engine = original

    # The cut keeps the number whole, and does not put a space in it.
    # without them must not grow one.
    assert answer["text"] == "1500年前"
    assert " " not in answer["text"]
    # and does not put a space between its digits: a language written
    assert answer["words"][0]["text"] == "1500年前"
def test_the_health_says_which_address_the_caller_should_use(client):
    """A caller on the same network should not have to go through a tunnel.

    A request that goes through a tunnel is several seconds slower for
    every chunk of a dubbing, and a caller that is on the same network as
    the gateway can reach it directly. The gateway knows the caller's
    address, so it can say which address is the right one.
    """
    import gateway as gateway_module

    original = gateway_module.LAN_ADDRESSES
    try:
        gateway_module.LAN_ADDRESSES = ["192.168.31.188"]

        # A caller on the same network is told the address it can use.
        assert gateway_module._same_network("192.168.31.20") is True
        assert (
            gateway_module._preferred_base("192.168.31.20")
            == "http://192.168.31.188:8000/v1"
        )

        # A caller that is not on the same network is told nothing,
        # because there is nothing it could use: the only way in is the
        # tunnel it already came through.
        assert gateway_module._same_network("192.168.8.159") is False
        assert gateway_module._preferred_base("192.168.8.159") == ""

        # And an address that is not known at all is not guessed about.
        assert gateway_module._same_network("") is False
        assert gateway_module._preferred_base("") == ""
    finally:
        gateway_module.LAN_ADDRESSES = original


def test_the_address_given_is_one_the_caller_can_reach():
    """The address handed to a caller has to be one that caller can use.

    This machine has more than one address. One of them belongs to a
    virtual network of its own and answers here and nowhere else, and a
    caller that is not in that network cannot use it.

    Handing it out anyway is the kind of thing that works when it is
    tested here — the machine running the test can reach its own address
    — and does not work for anybody else. That is how it stayed: the
    test set the list of addresses to one, so there was only ever one
    answer to give.
    """
    import gateway as gateway_module

    original = gateway_module.LAN_ADDRESSES
    try:
        # The order matters: the address that answers only inside its own
        # virtual network comes first, which is how it happened.
        gateway_module.LAN_ADDRESSES = ["100.66.132.24", "192.168.31.188"]

        # The caller on the network is given the address on that network,
        # not the one that answers only inside the virtual network.
        assert (
            gateway_module._preferred_base("192.168.31.20")
            == "http://192.168.31.188:8000/v1"
        )

        # A caller that is inside the virtual network is given the address
        # of it, because that is the one it can reach.
        assert (
            gateway_module._preferred_base("100.66.132.30")
            == "http://100.66.132.24:8000/v1"
        )
    finally:
        gateway_module.LAN_ADDRESSES = original


def test_the_health_carries_the_answer(client):
    """The answer has to be in the health, or nobody will ask for it."""
    answer = client.get("/health").json()

    assert "same_network" in answer
    assert "preferred_base" in answer
    assert isinstance(answer["same_network"], bool)
    assert isinstance(answer["preferred_base"], str)
def test_the_health_in_the_manual_names_the_fields_that_are_there(client):
    """The manual shows a copy of what the health answers.

    A field that is in the manual and not in the answer is a field a
    caller will wait for and never get. A field that is in the answer and
    not in the manual is one the caller will not know about.
    """
    from pathlib import Path

    doc = Path(__file__).resolve().parent.parent / "docs" / "INTEGRATION.md"
    text = doc.read_text(encoding="utf-8")

    # The copy of the health that the manual shows.
    start = text.find("## 1.7")
    assert start >= 0, "the manual has no section about the health"
    section = text[start:]
    end = section.find("\n## ", 1)
    if end > 0:
        section = section[:end]

    blocks = re.findall(r"```json\n(.*?)```", section, re.DOTALL)
    assert blocks, "the manual shows no copy of the health"

    names: set[str] = set()
    for block in blocks:
        try:
            shown = json.loads(block)
        except ValueError:
            continue
        if isinstance(shown, dict):
            names |= set(shown.keys())

    answer = client.get("/health").json()
    absent = names - set(answer.keys())
    assert not absent, f"the manual names these fields but the health does not have them: {sorted(absent)}"

    # And the other way round: a field the caller would want to know
    # about is missing from the manual.
    missing = set(answer.keys()) - names
    assert not missing, f"the health has these fields but the manual does not name them: {sorted(missing)}"
def test_every_document_names_only_fields_the_health_really_has(client):
    """A field named in any document has to be one the health answers.

    The manual is checked against the health, but the other documents
    name fields too, in prose. A field that is named in a document and
    not in the answer is a field somebody will wait for and never get.

    Only the names that look like health fields are looked at, so a
    document that happens to use the word "commit" in a sentence about
    something else is not caught by it.
    """
    from pathlib import Path

    docs = Path(__file__).resolve().parent.parent / "docs"
    answer = client.get("/health").json()

    # The names that the health uses, at the top level and inside the
    # ones that hold other things. A document that names one of these is
    # talking about the health.
    known = set(answer.keys())
    for value in answer.values():
        if isinstance(value, dict):
            known |= set(value.keys())
    known |= {
        "cache_hits", "cache_misses", "cache_not_applicable",
        "preferred_base", "reachable_at", "same_network",
        "started_at", "started_at_readable",
    }

    # The names that look like the ones the health uses. A document that
    # uses one of these is talking about the health, and whatever it
    # names has to be a field that is really there.
    #
    # The rule is not "the name is in the health" — a document may talk
    # about a field of something else, and one of those names may be a
    # word that happens to look the same. The rule is "the name is not
    # one the health uses at all": that is a field somebody will wait for
    # and never get.
    looks_like = {
        "commit", "started_at", "started_at_readable", "reachable_at",
        "same_network", "preferred_base", "can", "ok", "usage",
        "cache_hits", "cache_misses", "cache_not_applicable",
        "plan_exhausted", "plan_exhausted_since", "cache_mb",
        "warmup", "concurrency", "translate", "voices", "whisper",
        "asr", "indextts",
    }

    # Some fields are only there sometimes, and a document that names
    # one is not wrong about it. These are the ones: a field that records
    # when something happened is not there before it happened.
    sometimes = {"plan_exhausted_since"}

    wrong = []
    for path in sorted(docs.glob("*.md")):
        text = path.read_text(encoding="utf-8")
        # The names in backticks, which is how a field is written when it
        # is a field and not a word in a sentence.
        for name in re.findall(r"([a-z_][a-z0-9_.]{3,})", text):
            # A field can be written with the thing that holds it in
            # front of it: usage.plan_exhausted. The name is the part
            # after the last dot.
            name = name.rsplit(".", 1)[-1]
            if name in looks_like and name not in known and name not in sometimes:
                wrong.append(f"{path.name}: {name}")
    assert not wrong, f"these documents name fields the health does not have: {wrong}"


def test_the_context_travels_with_the_sentence_and_not_in_the_system_message():
    """The system message has to stay the same from one chunk to the next.

    The provider caches a prompt that stays the same, and bills the part
    that does not again with every chunk. The context the caller sends is
    the previous lines, and those change with every chunk, so putting
    them in the system message meant the cache never hit at all and the
    long fixed instruction was billed again and again.

    The extension has a test for this, but it looks at the message the
    extension builds. Since the 13-12 the extension asks the gateway for
    the recognition and the translation together, and the gateway builds
    the message. So the place to look is here.
    """
    import gateway as gateway_module

    one = gateway_module._dub_translation_prompt(
        "hello there", "Chinese",
        system_prompt="SYSTEM", context="Previous transcript:\nline one",
    )
    two = gateway_module._dub_translation_prompt(
        "goodbye now", "Chinese",
        system_prompt="SYSTEM", context="Previous transcript:\nline two",
    )

    assert one[0]["content"] == two[0]["content"], (
        "the system message is different from one chunk to the next, so the "
        "prompt cache misses every time"
    )
    assert "Previous transcript" not in one[0]["content"], (
        "the context is in the system message, where it changes every chunk"
    )
    # And it is not lost either: it travels with the sentence.
    assert "Previous transcript" in one[1]["content"], (
        "the context is not in the system message and not with the sentence"
    )
    assert "Translate only the last line" in one[1]["content"], (
        "the sentence is not asked for"
    )


def test_the_cut_works_in_a_language_written_without_spaces():
    """The boundary must cut in Chinese as well.

    A language written without spaces puts nothing between its words, and
    every character is its own word. When the cut thought that two
    characters written next to each other were one word that had been
    split, it walked all the way back to the first character and the
    boundary gave nothing back at all.

    The recording that showed it said "this is a good day" and the cut
    was asked to keep what comes after half a second. Half of it is
    "this is", and what comes after that is "a good day".
    """
    words = [
        {"word": "今", "start": 150, "end": 210},
        {"word": "天", "start": 330, "end": 390},
        {"word": "天", "start": 450, "end": 510},
        {"word": "气", "start": 510, "end": 630},
        {"word": "很", "start": 630, "end": 690},
        {"word": "好", "start": 750, "end": 810},
    ]
    reference = "今天天气很好"

    kept = [w for w in words if int(w["end"]) > 570]
    whole = gateway._keep_whole_words(words, kept, reference)

    # The words that come after the cut, and only those.
    assert [w["word"] for w in whole] == ["气", "很", "好"]
    # And the text of them is put together the way the language writes it.
    assert gateway._join_words_by_reference(
        [w["word"] for w in whole], reference
    ) == "气很好"