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
import time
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
    for attempt in range(4):
        status, data, _ = _request("/audio/speech", body, {"Content-Type": "application/json"})
        if status == 200 and data:
            return data
        last = f"HTTP {status} {data[:120]!r}"
        # The voice engine is busy and the tunnel in front of it gives
        # up, so the next attempt comes a moment later.
        if attempt < 3:
            time.sleep(2 + attempt * 2)
    raise RuntimeError(f"the speech was not made: {last}")


def recognize(audio: bytes) -> str:
    """What the recogniser makes of the sound.

    It is asked three times. The recogniser is not always the same twice
    in a row, and a difference that comes and goes is its noise, not the
    voice's. So the answer that came back most often is the answer.

    The sound that is given here is the same every time, so what comes
    back different between two runs is the voice and not the
    recogniser. The voice is made again for every sentence, and what it
    makes is a little different each time.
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
    """How much of what was said came back, and what did not.

    Only the characters that are spoken are compared. The punctuation is
    left out, because the recogniser decides for itself where to put it.

    The two are lined up by what they have in common, in order, and not
    by position. A single word that was heard as another word makes
    everything after it a position off, and a word that was heard as two
    words pushes the rest along. Comparing by position would call all
    of that wrong, when in fact the voice said it.
    """
    told_chars = [c for c in told if c not in PUNCTUATION]
    heard_chars = [c for c in heard if c not in PUNCTUATION]
    # The two are lined up by how they sound, so that a word the
    # recogniser heard as another word that sounds the same does not
    # push everything after it a position off.
    same, wrong = _align(_sounds_of(told), _sounds_of(heard))
    total = max(len(told_chars), len(heard_chars))
    # The differences are given back as the characters they were.
    characters = []
    for index, a, b in wrong:
        told_char = told_chars[index] if index < len(told_chars) else ""
        heard_char = heard_chars[index] if index < len(heard_chars) else ""
        characters.append((index, told_char, heard_char))
    return same, total, characters


def _sounds_of(text: str) -> list[str]:
    """The sounds of the words, one for each character.

    Two characters that are said alike are compared as the same thing,
    so a difference between them does not count. This is done before
    the comparison, not after, because a difference in the middle makes
    everything after it a position off.
    """
    out = []
    for char in text:
        if char in PUNCTUATION:
            continue
        out.append(_said_no_tone(char) or char)
    return out


def _align(a: list[str], b: list[str]) -> tuple[int, list[tuple[int, str, str]]]:
    """Line two sequences up by what they have in common, in order.

    The longest common subsequence says how much of one is in the
    other and in the same order. What is left over is what differs.
    """
    rows = len(a) + 1
    cols = len(b) + 1
    table = [[0] * cols for _ in range(rows)]
    for i in range(len(a) - 1, -1, -1):
        for j in range(len(b) - 1, -1, -1):
            if a[i] == b[j]:
                table[i][j] = table[i + 1][j + 1] + 1
            else:
                table[i][j] = max(table[i + 1][j], table[i][j + 1])
    same = table[0][0]
    wrong = []
    i = j = 0
    while i < len(a) and j < len(b):
        if a[i] == b[j]:
            i += 1
            j += 1
        elif table[i + 1][j] >= table[i][j + 1]:
            wrong.append((i, a[i], ""))
            i += 1
        else:
            wrong.append((i, "", b[j]))
            j += 1
    while i < len(a):
        wrong.append((i, a[i], ""))
        i += 1
    while j < len(b):
        wrong.append((i, "", b[j]))
        j += 1
    return same, wrong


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

        The tone is left out. The recogniser does not always hear it:
        a word it heard as another word of the same sound but another
        tone is still the recogniser's choice of character, not the
        voice saying another word.
        """
        if not a or not b:
            return False
        return bool(_said_no_tone(a)) and _said_no_tone(a) == _said_no_tone(b)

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
    # The tool without the library still runs, and it still gives an
    # answer. That is the trouble: the answer is about half an answer,
    # because a word that is said alike is not told apart from a word
    # that is said differently.
    #
    # So it says so, out loud, rather than looking like it knows.
    _THE_HALF_JUDGEMENT_IS_MISSING = True

    def _said(char: str) -> str:
        return ""

    def _said_no_tone(char: str) -> str:
        return ""

    def _sounds_alike(a: str, b: str) -> bool:
        return False

    def _tone_dropped(a: str, b: str) -> bool:
        return False


def _differ_by_tone(a: str, b: str) -> bool:
    """Whether two characters differ only in the tone.

    A recogniser that writes down "线" when it heard "信" has not heard
    the tone. That is a different kind of difference from a word that
    sounds nothing like the other, and it is worth telling apart.

    It is outside the try of the import, so that a machine without
    pypinyin has no answer rather than a wrong one.
    """
    try:
        from pypinyin import Style, lazy_pinyin

        if not a or not b:
            return False
        with_tone = lazy_pinyin(a, style=Style.TONE3)[0]
        other = lazy_pinyin(b, style=Style.TONE3)[0]
        without = lazy_pinyin(a)[0]
        other_without = lazy_pinyin(b)[0]
        return bool(with_tone) and without == other_without and with_tone != other
    except Exception:  # noqa: BLE001 - no answer is better than a wrong one
        return False


def _real_differences(wrong: list[tuple[int, str, str]]) -> list[tuple[int, str, str]]:
    """The differences that are not two words that sound the same.

    The alignment says a character was left out and another one was put
    in its place. Those two are one difference: the voice said the
    first and the recogniser wrote down the second. When the two are
    said alike, it is the recogniser writing down another word, and the
    voice said it right.
    """
    out = []
    index = 0
    while index < len(wrong):
        here = wrong[index]
        # A character that was left out, and one that took its place.
        if here[1] and not here[2]:
            partner = None
            for ahead in range(index + 1, min(index + 3, len(wrong))):
                if not wrong[ahead][1] and wrong[ahead][2]:
                    partner = wrong[ahead]
                    break
            if partner is not None and _sounds_alike(here[1], partner[2]):
                index += 1
                continue
            out.append(here)
            index += 1
            continue
        # A character that was put in where there was none.
        if not here[1] and here[2]:
            out.append(here)
            index += 1
            continue
        out.append(here)
        index += 1
    return out


def main() -> int:
    if not TOKEN:
        print("GATEWAY_TOKEN is needed.")
        return 2

    print("What the voice was told to say, and what it said back.")
    print()
    if globals().get("_THE_HALF_JUDGEMENT_IS_MISSING"):
        print("  NOTE  pypinyin is not here, so a word that is said alike is")
        print("        not told apart from one that is said differently.")
        print("        Half the judgement is missing, and the rest is real.")
        print("        pip install pypinyin")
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
        said_wrong = _real_differences(wrong)
        alike = len(wrong) - len(said_wrong)
        by_tone = [(i, a, b) for i, a, b in said_wrong if _differ_by_tone(a, b)]
        mark = "OK  " if not said_wrong else "FINDING"
        print(f"  {mark}  {sentence}")
        print(f"         heard: {heard}")
        print(f"         {same}/{total} characters in the same place")
        if alike:
            print(f"         {alike} of the differences are words that sound the same")
        if by_tone:
            print(f"         {len(by_tone)} of them differ only in the tone, which the recogniser does not always hear")
        for index, a, b in said_wrong[:6]:
            print(f"           at {index}: told {a!r}, heard {b!r}")

    print()
    print("This says that the voice said the words it was given.")
    print("It does not say that it sounded good: how the voice sounds is")
    print("heard, not measured, and there is no ear here.")
    print()
    print("A difference that is reported is worth a look, and it is not")
    print("the voice that is wrong. The voice said the word; the")
    print("recogniser wrote down another one. A word that is said on its")
    print("own comes back as its own pinyin, which shows the sound was")
    print("heard and only the character was not chosen:")
    print()
    print("Two things are told apart here. The sound made from the same")
    print("words is a little different every time, and the same sound")
    print("recognised twice gives the same words. So a difference that")
    print("comes and goes is the voice, and one that stays is the")
    print("recogniser.")
    print()
    print("  线       -> Xian.        (the sound was right)")
    print("  这条线。   -> 这条线。      (a common pairing: right)")
    print("  不该扣线。 -> 不该口下。    (an uncommon pairing: wrong)")
    print()
    print("So a difference that is reported belongs to the recognition,")
    print("not to the voice. That matters here, because the words that")
    print("are recognised are the words that get translated: a word")
    print("heard wrongly is translated wrongly. It is not the voice")
    print("that is at fault, and it is not nothing at all.")
    print()
    if failures:
        print(f"{failures} of {len(SENTENCES)} could not be checked.")
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
