"""Standalone text-to-speech client for the Lumeo dubbing gateway.

The gateway exposes an OpenAI-shaped /audio/speech endpoint, so any client
that speaks that protocol can use it. This script is a convenience wrapper
for people who just want a wav/mp3 file out of it.

Usage:
    python tts_client.py "要合成的文字"
    python tts_client.py "hello" --voice zh_female_1 --out hello.mp3
    python tts_client.py --file script.txt --out narration.wav

Environment:
    GW_BASE    gateway base URL (default http://192.168.31.188:8000)
    GW_TOKEN   bearer token (default: read from the repo's .env)
    GW_VOICE   default voice id (default default)
"""
from __future__ import annotations

import argparse
import os
import sys
import urllib.error
import urllib.request
from pathlib import Path

DEFAULT_BASE = os.environ.get("GW_BASE", "http://192.168.31.188:8000")
DEFAULT_VOICE = os.environ.get("GW_VOICE", "default")
DEFAULT_ENV = r"D:\project\FORai\video-dubbing-gateway\.env"


def load_token() -> str:
    token = os.environ.get("GW_TOKEN", "").strip()
    if token:
        return token
    env_path = Path(os.environ.get("GW_ENV", DEFAULT_ENV))
    if env_path.exists():
        for line in env_path.read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line.startswith("GATEWAY_TOKEN="):
                return line.split("=", 1)[1].strip().strip('"').strip("'")
    raise SystemExit(
        "No token found. Set GW_TOKEN, or make sure %s has GATEWAY_TOKEN=." % env_path
    )


def list_voices(base: str, token: str) -> list[str]:
    req = urllib.request.Request(
        base.rstrip("/") + "/v1/voices", headers={"Authorization": "Bearer " + token}
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        import json

        return json.loads(resp.read().decode("utf-8")).get("voices", [])


def synthesize(base: str, token: str, text: str, voice: str, out_path: str) -> None:
    payload = '{"model":"tts-1","input":%s,"voice":%s}' % (
        _json_str(text),
        _json_str(voice),
    )
    req = urllib.request.Request(
        base.rstrip("/") + "/v1/audio/speech",
        data=payload.encode("utf-8"),
        headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=300) as resp:
        data = resp.read()
    Path(out_path).write_bytes(data)
    print("wrote %s (%d bytes)" % (out_path, len(data)))


def _json_str(value: str) -> str:
    import json

    return json.dumps(value)


def main() -> None:
    parser = argparse.ArgumentParser(description="Synthesize speech via the dubbing gateway")
    parser.add_argument("text", nargs="?", help="text to speak")
    parser.add_argument("--file", help="read the text from a UTF-8 file")
    parser.add_argument("--voice", default=DEFAULT_VOICE, help="voice id")
    parser.add_argument("--out", help="output file (.mp3 or .wav)")
    parser.add_argument("--base", default=DEFAULT_BASE, help="gateway base URL")
    parser.add_argument("--list-voices", action="store_true", help="list voices and exit")
    args = parser.parse_args()

    token = load_token()

    if args.list_voices:
        for name in list_voices(args.base, token):
            print(name)
        return

    if args.file:
        text = Path(args.file).read_text(encoding="utf-8").strip()
    elif args.text:
        text = args.text
    else:
        parser.error("give text, --file, or --list-voices")

    out = args.out or ("speech.mp3" if args.voice == DEFAULT_VOICE else "%s.mp3" % args.voice)
    synthesize(args.base, token, text, args.voice, out)


if __name__ == "__main__":
    try:
        main()
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")
        sys.exit("HTTP %d: %s" % (exc.code, detail))
    except urllib.error.URLError as exc:
        sys.exit("cannot reach %s: %s" % (args.base if "args" in dir() else DEFAULT_BASE, exc.reason))
