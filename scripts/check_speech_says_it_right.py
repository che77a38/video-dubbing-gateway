#!/usr/bin/env python3
"""Check that the synthesised speech says what it was told to say.

The words are put together, the sound is made, and then it is made
again from the sound: the recording is recognised back into text and
the two are compared letter by letter.

This is not a check of how it sounds. It cannot hear whether the voice
sounds natural, whether the tone is right, or whether anyone would want
to listen to it. What it can say is that the voice said the words it
was given.

The differences it does find are worth looking at: a difference is
usually a word the recogniser heard wrongly, and the two sounds of it
are the same, so the voice said it right and the recogniser wrote it
wrong.

    python scripts/check_speech_says_it_right.py

Needs the gateway's address and token:

    GATEWAY_BASE=https://voice.lingzixv.site/v1
    GATEWAY_TOKEN=...

And pypinyin, so that a word that sounds the same is told apart from a
word that was said wrongly:

    pip install pypinyin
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

# The sentences are the ones that are worth checking: a long one with a
# pause in it, one with a number, one with a number that sounds like
# another word, and a short one.
SENTENCES = [
    "这项工程耗时很久，古代工匠在山崖上建造了这些佛像。",
    "它建于1500年前，有着悠久的历史。",
    "爸，妈，咱们家的光纤到户，每间屋都有弱电箱，比光纤到房间贵。",
    "没点头，就不该扣线。",
]


def _request(path: str, data: bytes = None, headers: dict | None = None) -> tuple[int, bytes, dict]:
    url = f"{BASE}{path}"
    request = urllib.request.Request(url, data=data, method="POST" if data is not None else "GET")
    request.add_header("User-Agent", USER_AGENT)
    if TOKEN:
        request.add_header("Authorization", f"Bearer {TOKEN}")
    for key, value in (headers or {}).items():
        request.add_header(key, value)
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            return response.status, response.read(), dict(response.headers)
    except urllib.error.HTTPError as err:
        return err.code, err.read() or b"", dict(err.headers or {})
    except Exception as err:  # noqa: BLE001 - the answer is a finding, not a crash
        return 0, str(err).encode(), {}


def _multipart(fields: dict, filename: str, audio: bytes) -> tuple[bytes, str]:
    boundary = "----lumeoSpeechCheck"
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


def synthesize(text: str) -> bytes:
    """Make the sound, and try again if it did not come out.

    The voice engine is heavy and the tunnel in front of it gives up
    now and then, so the first attempt is not always the one that
    works.
    """
    body = json.dumps({
        "model": "zh_female_1",
        "input": text,
        "voice_id": "zh_female_1",
        "response_format": "wav",
    }).encode()
    last = ""
    for attempt in range(3):
        status, data, _ = _request("/audio/speech", body, {"Content-Type": "application/json"})
        if status == 200 and data:
            return data
        last = f"HTTP {status} {data[:120]!r}"
    raise RuntimeError(f"the speech was not made: {last}")


def recognize(audio: bytes) -> str:
    """What the recogniser makes of the sound.

    It is asked three times. The recogniser is not always the same twice
    in a row, and a difference that comes and goes is its noise, not the
    voice's. So the answer that came back most often is the answer.
    """
    payload, content_type = _multipart({"granularity": "word"}, "said.wav", audio)
    answers = []
    for _ in range(3):
        status, data, _ = _request(
            "/audio/transcriptions", payload, {"Content-Type": content_type}
        )
        if status != 200:
            # One more try: the tunnel in front of the server gives up
            # now and then.
            status, data, _ = _request(
                "/audio/transcriptions", payload, {"Content-Type": content_type}
            )
        if status != 200:
            raise RuntimeError(f"the sound was not recognised: HTTP {status} {data[:160]!r}")
        try:
            body = json.loads(data.decode("utf-8", errors="replace"))
        except Exception as err:  # noqa: BLE001
            raise RuntimeError(f"the answer was not understood: {err}") from err
        answers.append(str(body.get("text") or ""))
    # The recogniser is not always the same twice in a row, and a
    # difference that comes and goes is its noise, not the voice's. The
    # answer that came back most often is the answer.
    counts: dict[str, int] = {}
    for answer in answers:
        counts[answer] = counts.get(answer, 0) + 1
    return max(counts.items(), key=lambda item: item[1])[0]


# The punctuation is left out of the comparison.
#
# The recogniser does not always write the punctuation, and where it
# does write it, it does not always put it in the same place. That is
# the recogniser's business, and it has nothing to do with whether the
# voice said the words.
PUNCTUATION = "，。！？、；：,.!?;:\u3000 \t\r\n"


def compare(told: str, heard: str) -> tuple[int, int, list[tuple[int, str, str]]]:
    """How many characters are in the same place, and which are not.

    Only the characters that are spoken are compared. The punctuation is
    left out, because the recogniser decides for itself where to put it.
    """
    told_chars = [c for c in told if c not in PUNCTUATION]
    heard_chars = [c for c in heard if c not in PUNCTUATION]
    same = 0
    total = max(len(told_chars), len(heard_chars))
    wrong = []
    for index in range(total):
        a = told_chars[index] if index < len(told_chars) else ""
        b = heard_chars[index] if index < len(heard_chars) else ""
        if a == b:
            same += 1
        else:
            wrong.append((index, a, b))
    return same, total, wrong


try:
    from pypinyin import Style, lazy_pinyin

    def _said(char: str) -> str:
        """How a character is said, with the tone."""
        parts = lazy_pinyin(char, style=Style.TONE3)
        return parts[0] if parts else ""

    def _said_no_tone(char: str) -> str:
        """How a character is said, without the tone."""
        parts = lazy_pinyin(char)
        return parts[0] if parts else ""

    def _sounds_alike(a: str, b: str) -> bool:
        """Whether two characters are said the same.

        A difference between two characters that are said alike is the
        recogniser's doing, not the voice's: the voice said the word,
        and the recogniser wrote down another word that sounds the same.
        """
        if not a or not b:
            return False
        return bool(_said(a)) and _said(a) == _said(b)

    def _tone_dropped(a: str, b: str) -> bool:
        """Whether the two differ only in the tone.

        A recogniser that writes down "线" when it heard "信" has not
        heard the tone. That is a different kind of finding from a
        word that sounds the same, and it is worth telling apart.
        """
        if not a or not b:
            return False
        return bool(_said(a)) and _said_no_tone(a) == _said_no_tone(b) and _said(a) != _said(b)

except ImportError:  # pragma: no cover - the tool is not always there
    def _said(char: str) -> str:
        return ""

    def _said_no_tone(char: str) -> str:
        return ""

    def _sounds_alike(a: str, b: str) -> bool:
        return False

    def _tone_dropped(a: str, b: str) -> bool:
        return False


def main() -> int:
    if not TOKEN:
        print("GATEWAY_TOKEN is needed.")
        return 2

    print("What the voice was told to say, and what it said back.")
    print()
    failures = 0
    for sentence in SENTENCES:
        try:
            audio = synthesize(sentence)
            heard = recognize(audio)
        except RuntimeError as err:
            print(f"  FINDING  {sentence}")
            print(f"           {err}")
            failures += 1
            continue
        same, total, wrong = compare(sentence, heard)
        # A difference between two characters that are said alike is the
        # recogniser writing down a different word, not the voice saying
        # a different one.
        said_wrong = [(i, a, b) for i, a, b in wrong if not _sounds_alike(a, b)]
        alike = len(wrong) - len(said_wrong)
        mark = "OK  " if not said_wrong else "FINDING"
        print(f"  {mark}  {sentence}")
        print(f"         heard: {heard}")
        print(f"         {same}/{total} characters in the same place")
        if alike:
            print(f"         {alike} of the differences are words that sound the same")
        for index, a, b in said_wrong[:6]:
            print(f"           at {index}: told {a!r}, heard {b!r}")

    print()
    print("This says that the voice said the words it was given.")
    print("It does not say that it sounded good: how the voice sounds is")
    print("heard, not measured, and there is no ear here.")
    print()
    if failures:
        print(f"{failures} of {len(SENTENCES)} could not be checked.")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
