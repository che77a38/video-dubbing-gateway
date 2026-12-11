#!/usr/bin/env python3
"""
A stand-in for the gateway, for testing the extension's Standard Dub path.

It answers the three calls the extension makes - transcribe, translate and
speak - with things that are obviously not real, but that have the shape
the extension expects. The speech is a tone, so that the extension's
playback can be heard without the sound of a voice.

The point is to answer one question that the real gateway cannot answer
from a machine that is not the one running it: does the whole chain work
on the real site, in the real extension, with the real player? The speech
recogniser, the translation and the voice are the gateway's business. The
capture, the timing, the playback and the subtitles are the extension's,
and those are the parts that break.

    python3 scripts/mock_gateway.py --port 8899

The extension is pointed at it with:

    gatewayBaseUrl = http://127.0.0.1:8899/v1
    gatewayToken  = (anything)
"""

from __future__ import annotations

import argparse
import io
import json
import math
import os
import ssl
import struct
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def make_tone_wav(seconds: float = 0.6, freq: float = 440.0, rate: int = 24000) -> bytes:
    """A short tone, so the extension has real audio to play."""
    frames = bytearray()
    total = int(seconds * rate)
    for i in range(total):
        # A fade at both ends, so the playback does not click.
        envelope = min(1.0, i / (rate * 0.02), (total - i) / (rate * 0.02))
        value = int(12000 * envelope * math.sin(2 * math.pi * freq * i / rate))
        frames += struct.pack("<h", value)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(rate)
        handle.writeframes(bytes(frames))
    return buf.getvalue()


TONE_WAV = make_tone_wav()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # noqa: A003 - the base class names it so
        # Flushed as it goes: the point of the log is to show what the
        # extension asked for while it is happening, and a buffered line
        # only appears when the process ends.
        print("[mock-gateway] " + (fmt % args), flush=True)

    def _send(self, code: int, body: bytes, content_type: str) -> None:
        self.send_response(code)
        if code != 204:
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Allow-Methods", "*")
        # A page on the open internet may not reach an address on the local
        # network without the server saying so. The browser asks first, and
        # only sends the real request when this header comes back.
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.end_headers()
        self.wfile.write(body)

    def _json(self, code: int, payload: dict) -> None:
        self._send(code, json.dumps(payload).encode("utf-8"), "application/json")

    def do_OPTIONS(self):  # noqa: N802 - the base class names it so
        # The preflight asks whether the request may be made. It carries no
        # body, so none is read: reading past the end would desync the
        # connection and the request that follows would be read wrong.
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Allow-Methods", "*")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Access-Control-Max-Age", "600")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):  # noqa: N802
        path = self.path.split("?")[0]
        if path == "/health":
            self._json(200, {"ok": True, "mock": True})
            return
        if path in ("/v1/voices", "/voices"):
            self._json(200, {
                "voices": ["zh_male_1", "zh_female_1", "en_male_1"],
                "default": "zh_male_1",
                "emotions": [],
                "formats": ["mp3", "wav"],
            })
            return
        if path in ("/v1/provider-models", "/provider-models"):
            self._json(200, {"models": [{"id": "mock", "name": "Mock"}]})
            return
        self._json(404, {"detail": "not found"})

    def do_POST(self):  # noqa: N802
        path = self.path.split("?")[0]
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""

        if path in ("/v1/audio/transcriptions", "/audio/transcriptions"):
            # The audio is not read: what matters is that some arrived.
            print(f"[mock-gateway] transcription: {len(raw)} bytes", flush=True)
            self._json(200, {"text": "这是来自真实 B站视频的音频转写结果。"})
            return

        if path in ("/v1/chat/completions", "/chat/completions"):
            try:
                payload = json.loads(raw or b"{}")
            except json.JSONDecodeError:
                payload = {}
            print(f"[mock-gateway] translation: {str(payload)[:120]}", flush=True)
            # The shape an OpenAI-shaped chat completion has.
            self._json(200, {
                "id": "mock-1",
                "object": "chat.completion",
                "model": payload.get("model", "mock"),
                "choices": [{
                    "index": 0,
                    "message": {
                        "role": "assistant",
                        "content": "这是来自真实 B站视频的翻译结果。",
                    },
                    "finish_reason": "stop",
                }],
                "usage": {"prompt_tokens": 10, "completion_tokens": 10, "total_tokens": 20},
            })
            return

        if path in ("/v1/audio/speech", "/audio/speech"):
            print("[mock-gateway] speech requested", flush=True)
            self._send(200, TONE_WAV, "audio/wav")
            return

        self._json(404, {"detail": "not found"})


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, default=8899)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument(
        "--tls-cert",
        default="",
        help="Certificate for HTTPS. A page on https:// cannot fetch an http:// "
             "address, so the stand-in has to speak https when the page under "
             "test is served over https.",
    )
    parser.add_argument("--tls-key", default="")
    args = parser.parse_args()

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    scheme = "http"
    if args.tls_cert:
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        context.load_cert_chain(args.tls_cert, args.tls_key or None)
        server.socket = context.wrap_socket(server.socket, server_side=True)
        scheme = "https"

    print(f"[mock-gateway] listening on {scheme}://{args.host}:{args.port}")
    print("[mock-gateway] the extension should use:")
    print(f"[mock-gateway]   gatewayBaseUrl = {scheme}://{args.host}:{args.port}/v1")
    print("[mock-gateway]   gatewayToken  = anything")
    server.serve_forever()


if __name__ == "__main__":
    main()
