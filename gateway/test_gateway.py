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

import io
import json
import os
import sys
import types
import wave
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

os.environ.setdefault("VOICES_DIR", str(Path(__file__).resolve().parent / "testdata" / "voices"))
os.environ.setdefault("CACHE_DIR", str(Path(__file__).resolve().parent / "testdata" / "cache"))
os.environ.setdefault("TRANSLATE_API_KEY", "test-key")
os.environ.setdefault("TRANSLATE_BASE_URL", "https://api.minimaxi.com/v1")
os.environ.setdefault("INDextts_ENABLED", "1")

import gateway  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402


# --------------------------------------------------------------------------
# Fixtures / stubs
# --------------------------------------------------------------------------


@pytest.fixture(scope="module", autouse=True)
def _stub_models():
    """Replace the GPU engines with cheap stand-ins."""
    calls: dict[str, list] = {"asr": [], "tts": []}

    async def fake_transcribe(self, audio_bytes: bytes) -> str:
        calls["asr"].append(audio_bytes)
        return "Hello from the transcription."

    async def fake_synthesize(self, voice_path: str, text: str) -> bytes:
        calls["tts"].append((voice_path, text))
        return _make_wav(b"fake-tts")
    gateway.whisper_engine.transcribe = types.MethodType(fake_transcribe, gateway.whisper_engine)
    gateway.indextts_engine.synthesize = types.MethodType(fake_synthesize, gateway.indextts_engine)
    yield calls


def _make_wav(payload: bytes) -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(payload)
    return buf.getvalue()


@pytest.fixture(scope="module")
def client():
    return TestClient(gateway.app)


@pytest.fixture(autouse=True)
def _clear_tts_cache():
    """Drop cached mp3 files so every test starts from a cold cache."""
    cache_dir = Path(os.environ.get("CACHE_DIR", "")) / "tts"
    if cache_dir.exists():
        for path in cache_dir.glob("*.mp3"):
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
    wav = _make_wav(b"chunk")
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
# Health / voices
# --------------------------------------------------------------------------


def test_health_reports_configuration(client):
    response = client.get("/health")
    assert response.status_code == 200
    body = response.json()
    assert body["ok"] is True
    assert body["whisper"]["model"]
    assert body["translate"]["key_present"] is True
    assert "zh_female_1" in body["voices"]


def test_voices_endpoint(client):
    response = client.get("/v1/voices")
    assert response.status_code == 200
    assert "zh_female_1" in response.json()["voices"]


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


def test_request_without_token_is_rejected(client, secured_gateway):
    wav = _make_wav(b"chunk")
    response = client.post(
        "/audio/transcriptions",
        files={"file": ("chunk.wav", wav, "audio/wav")},
    )
    assert response.status_code == 401
    assert "token" in response.json()["detail"].lower()


def test_request_with_wrong_token_is_rejected(client, secured_gateway):
    response = client.get("/v1/voices", headers={"Authorization": "Bearer wrong"})
    assert response.status_code == 401


def test_request_with_correct_token_is_accepted(client, secured_gateway):
    response = client.get("/v1/voices", headers={"Authorization": "Bearer s3cret-token"})
    assert response.status_code == 200
    assert "zh_female_1" in response.json()["voices"]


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
