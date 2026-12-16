"""Run the extension's live test, with the three things it needs.

The test drives the real gateway: the real recognition, the real
translation, the real speech, and the real playback scheduling. It was
skipped, because it needs an address, a token and a piece of speech, and
nobody was going to put those together by hand every time.

So this puts them together and runs it.

    python scripts/run-the-live-extension-test.py

**The speech is made here, not taken from a file:** a short tone is not
speech, and the recogniser answers nothing for a tone. The gateway is
asked to say a sentence, and that is what the test is given — so the
test needs nothing from the disk and nothing from a person.
"""

from __future__ import annotations

import json
import os
import subprocess
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
EXTENSION = ROOT / "extension"

# The address the test uses. The public one is the one the other machine
# uses, and the local one is the one that does not go through a tunnel.
PUBLIC = "https://voice.lingzixv.site/v1"
LOCAL = "http://192.168.31.188:8000/v1"


def the_token() -> str:
    """The token, from the file that has it. Not from memory."""
    env = ROOT / ".env"
    if not env.exists():
        return ""
    for line in env.read_text(encoding="utf-8", errors="replace").splitlines():
        if line.startswith("GATEWAY_TOKEN="):
            return line.split("=", 1)[1].strip().strip('"').strip("'")
    return ""


def the_base(token: str) -> str:
    """Which address answers. The public one first, the local one after."""
    for base in (PUBLIC, LOCAL):
        try:
            request = urllib.request.Request(
                base.replace("/v1", "") + "/health",
                headers={"Authorization": "Bearer " + token} if token else {},
            )
            with urllib.request.urlopen(request, timeout=20) as answer:
                if answer.status == 200:
                    return base
        except Exception:
            continue
    return ""


def make_the_speech(token: str, base: str, out: Path) -> bool:
    """Ask the gateway to say a sentence, and keep the answer as a wav.

    The recogniser is the thing being tested, so the speech has to be
    real speech and not a tone: a tone comes back as nothing.

    The sentence is one that the recogniser can be expected to hear, and
    it is said in the language the recogniser reads, so that the test is
    about the shape of the request and not about how well the
    recogniser knows English.
    """
    url = base.rstrip("/") + "/audio/speech"
    payload = json.dumps({
        "input": "这是一段用来测试语音识别的语音。",
        "response_format": "wav",
        "voice": "zh_female_1",
    }).encode("utf-8")
    try:
        request = urllib.request.Request(
            url,
            data=payload,
            method="POST",
            headers={
                "Authorization": "Bearer " + token,
                "Content-Type": "application/json",
            },
        )
        with urllib.request.urlopen(request, timeout=300) as answer:
            body = answer.read()
    except Exception as err:
        print(f"  the gateway would not say anything: {err}")
        return False
    if not body or len(body) < 1000:
        print("  the answer was too short to be speech.")
        return False
    out.write_bytes(body)
    return True


def main() -> int:
    token = the_token()
    if not token:
        print("GATEWAY_TOKEN is not in .env")
        return 2

    base = the_base(token)
    if not base:
        print("Neither the public address nor the local one answered.")
        return 2
    print(f"  the address: {base}")

    speech = ROOT / "build" / "live-test-speech.wav"
    speech.parent.mkdir(parents=True, exist_ok=True)
    if not make_the_speech(token, base, speech):
        print("  the gateway would not say anything, so there is no speech.")
        print("  The test needs a piece of real speech.")
        return 2
    print(f"  the speech:  {speech}  ({speech.stat().st_size} bytes)")

    env = dict(os.environ)
    env["LUMEO_GATEWAY_BASE"] = base
    env["LUMEO_GATEWAY_TOKEN"] = token
    env["LUMEO_GATEWAY_SAMPLE_WAV"] = str(speech)

    done = subprocess.run(
        ["npx.cmd", "vitest", "run", "tests/standard-gateway-live.test.mjs"],
        cwd=str(EXTENSION), env=env, timeout=1800,
    )
    return done.returncode


if __name__ == "__main__":
    raise SystemExit(main())
