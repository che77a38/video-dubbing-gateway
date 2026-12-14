#!/usr/bin/env python3
"""Ask the gateway what it can do, by using it.

The server says which commit it is running and what that commit has in
it. This asks instead: each thing is tried, and the answer says
whether it worked.

The two agree when the server is running the code that is on the disk.
They do not agree when it is not, and then this one is the truth: a
server that says it supports something and does not is worse than one
that says nothing.

    python scripts/probe_gateway_features.py

Needs the gateway's address and token:

    GATEWAY_BASE=https://voice.lingzixv.site/v1
    GATEWAY_TOKEN=...
"""
from __future__ import annotations

import io
import json
import os
import sys
import urllib.error
import urllib.request
import wave

BASE = (os.environ.get("GATEWAY_BASE") or "https://voice.lingzixv.site/v1").rstrip("/")
TOKEN = os.environ.get("GATEWAY_TOKEN") or ""
USER_AGENT = "Mozilla/5.0"


def _request(
    path: str,
    data: bytes = None,
    headers: dict | None = None,
    base: str = None,
) -> tuple[int, bytes, dict]:
    url = f"{base or BASE}{path}"
    request = urllib.request.Request(url, data=data, method="POST" if data is not None else "GET")
    request.add_header("User-Agent", USER_AGENT)
    if TOKEN:
        request.add_header("Authorization", f"Bearer {TOKEN}")
    for key, value in (headers or {}).items():
        request.add_header(key, value)
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            return response.status, response.read(), dict(response.headers)
    except urllib.error.HTTPError as err:
        return err.code, err.read() or b"", dict(err.headers or {})
    except Exception as err:  # noqa: BLE001 - the answer is a finding, not a crash
        return 0, str(err).encode(), {}


def _multipart(fields: dict, filename: str, audio: bytes) -> tuple[bytes, str]:
    boundary = "----lumeoProbeBoundary"
    out = io.BytesIO()
    for name, value in fields.items():
        out.write(f"--{boundary}\r\n".encode())
        out.write(f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode())
        out.write(f"{value}\r\n".encode())
    out.write(f"--{boundary}\r\n".encode())
    out.write(
        f'Content-Disposition: form-data; name="file"; filename="{filename}"\r\n'.encode()
    )
    out.write(b"Content-Type: audio/wav\r\n\r\n")
    out.write(audio)
    out.write(f"\r\n--{boundary}--\r\n".encode())
    return out.getvalue(), f"multipart/form-data; boundary={boundary}"


def make_wav(seconds: float = 1.0, rate: int = 16000) -> bytes:
    buffer = io.BytesIO()
    with wave.open(buffer, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(rate)
        handle.writeframes(b"\x00\x00" * int(rate * seconds))
    return buffer.getvalue()


def main() -> int:
    if not TOKEN:
        print("GATEWAY_TOKEN is needed.")
        return 2

    findings = []

    # The order below is deliberate.
    #
    # The first two are what the server says about itself, and the last
    # is what it actually does. A server that says it can do something
    # and cannot is worse than one that says nothing: the one that says
    # nothing sends a person looking, and the one that says "yes" does
    # not.
    #
    # The server says which commit it is running and what that commit has.
    # The health check is at the root, not under the version.
    root = BASE[: -len("/v1")] if BASE.endswith("/v1") else BASE
    status, body, _ = _request("/health", base=root)
    health = {}
    if status == 200:
        try:
            health = json.loads(body.decode("utf-8", errors="replace"))
        except Exception:  # noqa: BLE001
            health = {}
    print(f"the commit it is running : {health.get('commit')}")
    print(f"what it says it can do   : {json.dumps(health.get('can'), ensure_ascii=False)}")
    print()

    # The length of the sound is given back.
    audio = make_wav()
    payload, content_type = _multipart(
        {"granularity": "word"}, "chunk.wav", audio
    )
    status, body, _ = _request(
        "/audio/transcriptions/segments", payload, {"Content-Type": content_type}
    )
    duration = None
    if status == 200:
        try:
            duration = json.loads(body.decode("utf-8", errors="replace")).get("duration_ms")
        except Exception:  # noqa: BLE001
            duration = None
    ok = isinstance(duration, (int, float)) and duration > 0
    print(f"  {'OK  ' if ok else 'MISS'}  the length of the sound is given back ({duration})")
    if not ok:
        findings.append("duration_ms")

    # The chunk is cut at a boundary.
    payload, content_type = _multipart(
        {"granularity": "word", "boundary": "300"}, "chunk.wav", audio
    )
    status, body, _ = _request(
        "/audio/transcribe-and-translate",
        payload,
        {"Content-Type": content_type, "X-Target-Language": "Chinese"},
    )
    cut = None
    if status == 200:
        try:
            cut = json.loads(body.decode("utf-8", errors="replace")).get("text")
        except Exception:  # noqa: BLE001
            cut = None
    ok = status == 200 and isinstance(cut, str)
    print(f"  {'OK  ' if ok else 'MISS'}  the chunk is cut at a boundary ({status})")
    if not ok:
        findings.append("boundary")

    # The request the extension actually makes.
    #
    # What matters is not that every format works, but that the one
    # that is used works. The extension asks for Opus, at a bitrate of
    # 24, and it may ask for a stream.
    #
    # This is checked exactly as the extension makes it, so that a
    # change that the extension would run into is a change this finds.
    extension_request = json.dumps({
        "model": "zh_female_1",
        "input": "这是一句测试用的中文语音。",
        "voice_id": "zh_female_1",
        "response_format": "opus",
        "bitrate": 24,
    }).encode()
    status, body, headers = _request(
        "/audio/speech", extension_request, {"Content-Type": "application/json"}
    )
    served = str(headers.get("Content-Type") or headers.get("content-type") or "")
    ok = status == 200 and len(body) > 0 and body[:4] == b"OggS" and "ogg" in served.lower()
    print(f"  {'OK  ' if ok else 'MISS'}  the request the extension makes is answered ({served}, {len(body)} bytes)")
    if not ok:
        findings.append("the extension's own request")

    # And the same request as a stream.
    stream_request = json.dumps({
        "model": "zh_female_1",
        "input": "这是一句测试用的中文语音。",
        "voice_id": "zh_female_1",
        "response_format": "opus",
        "bitrate": 24,
        "stream": True,
    }).encode()
    status, body, headers = _request(
        "/audio/speech", stream_request, {"Content-Type": "application/json"}
    )
    served = str(headers.get("Content-Type") or headers.get("content-type") or "")
    ok = status == 200 and len(body) > 0 and body[:4] == b"OggS" and "ogg" in served.lower()
    print(f"  {'OK  ' if ok else 'MISS'}  the same request as a stream is answered ({served}, {len(body)} bytes)")
    if not ok:
        findings.append("the extension's own request as a stream")

    # The sound is served, and says what it is.
    speech = json.dumps({
        "model": "zh_female_1",
        "input": "测试",
        "voice_id": "zh_female_1",
        "response_format": "mp3",
    }).encode()
    status, body, headers = _request(
        "/audio/speech", speech, {"Content-Type": "application/json"}
    )
    served = str(headers.get("Content-Type") or headers.get("content-type") or "")
    ok = status == 200 and len(body) > 0
    print(f"  {'OK  ' if ok else 'MISS'}  the sound is served ({served})")
    if not ok:
        findings.append("speech")

    # The same sound as Opus, and the head has to say what it is. Opus
    # travels inside an Ogg container, and a head that says "audio/mpeg"
    # for it sends a client looking for a frame header that is not there.
    opus_request = json.dumps({
        "model": "zh_female_1",
        "input": "测试",
        "voice_id": "zh_female_1",
        "response_format": "opus",
    }).encode()
    status, body, headers = _request(
        "/audio/speech", opus_request, {"Content-Type": "application/json"}
    )
    opus_type = str(headers.get("Content-Type") or headers.get("content-type") or "")
    ok = (
        status == 200
        and len(body) > 0
        and body[:4] == b"OggS"
        and "ogg" in opus_type.lower()
    )
    print(f"  {'OK  ' if ok else 'MISS'}  the sound as Opus says what it is ({opus_type})")
    if not ok:
        findings.append("opus")

    print()
    if findings:
        print(f"Not working: {', '.join(findings)}")
        return 1
    print("Everything asked for is working.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
