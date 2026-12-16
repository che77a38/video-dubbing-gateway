#!/usr/bin/env python3
"""Check that the gateway's tests would notice if the code were broken.

A test that passes is only worth something if it would fail when the
code it is about is wrong. This takes a few places that matter, breaks
each one in turn, and checks that a test notices.

The code is put back afterwards, whatever happens, so the working tree
is left as it was.

    python scripts/check-tests-catch-faults.py

The places that are broken are listed in FAULTS below. Each one says what
to change and what to look for afterwards, so a change that does not
apply is said so rather than passing silently.
"""
from __future__ import annotations

import os
import re
import subprocess
import time
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
GATEWAY = REPO / "gateway"

# The places that are broken one after another.
#
# ``find`` is the text that is replaced, ``with`` is what it is replaced
# with, and ``expect`` is the text that has to be in the file for the
# change to have been made.
FAULTS = [
    {
        "name": "the token is asked for on every path that carries audio",
        "file": "gateway.py",
        # The token is asked for on every path that carries audio, and
        # the paths that carry audio are named here. Breaking the call
        # in every one of them is what shows that the check watches all
        # of them; breaking the first one in the file would break the
        # self-check instead, and the test would not notice.
        "find": "await access_guard(request)",
        "with": "pass  # the token is not asked for",
        "expect": "await access_guard(request)",
        # The paths that carry audio, and the one before each of them
        # says which path it is.
        "only_after": [
            '@app.post("/audio/transcriptions")',
            '@app.post("/audio/transcribe-and-translate")',
            '@app.post("/audio/transcriptions/segments")',
            '@app.post("/audio/speech")',
        ],
    },
    {
        "name": "the token is asked for on the path that carries a recording",
        "file": "gateway.py",
        # One path, broken on its own. The check above breaks every path
        # that carries audio at once; this one breaks a single path, so
        # a path that was left out of the check shows up.
        "find": "await access_guard(request)",
        "with": "pass  # the token is not asked for",
        "expect": "await access_guard(request)",
        "only_after": ['@app.post("/audio/transcribe-and-translate")'],
        "only_one": True,
    },
    {
        "name": "the stream of Opus carries the container",
        "file": "gateway.py",
        # The stream of Opus came back empty, because the path had no
        # Opus in it and fell through to the one that collects the
        # frames for the end.
        # The frames are collected for the end and the container is
        # assembled there. Without that the stream comes back empty.
        "find": 'elif fmt == "opus" and state.get("wav_frames"):\n                yield await asyncio.to_thread(_assemble_opus_stream, state, AUDIO_SAMPLE_RATE)',
        "with": 'elif False:\n                yield await asyncio.to_thread(_assemble_opus_stream, state, AUDIO_SAMPLE_RATE)',
        "expect": 'elif fmt == "opus" and state.get("wav_frames"):',
        "count": 0,
    },
    {
        "name": "the text that goes with the words is not broken up",
        "file": "gateway.py",
        "find": "joined = _join_words_by_reference(",
        "with": "joined = _join_words(",
        "expect": "joined = _join_words_by_reference(",
        "count": 1,
    },
    {
        "name": "the boundary is used to cut the text",
        "file": "gateway.py",
        "find": "kept = [w for w in words if int(w.get(\"end\") or 0) > boundary_ms]",
        "with": "kept = list(words)",
        "expect": "kept = [w for w in words if int(w.get(\"end\") or 0) > boundary_ms]",
        "count": 1,
    },
    {
        "name": "the words are put together the way the recording wrote them",
        "file": "gateway.py",
        "find": "text = _join_words_by_reference(",
        "with": "text = \" \".join(str(w.get(\"word\") or \"\") for w in kept) or _join_words_by_reference(",
        "expect": "text = _join_words_by_reference(",
        "count": 1,
    },
    {
        "name": "a word that was cut in half is kept whole",
        "file": "gateway.py",
        "find": "kept = _keep_whole_words(words, kept, reference_text)",
        "with": "kept = kept",
        "expect": "kept = _keep_whole_words(words, kept, reference_text)",
        "count": 1,
    },
    {
        "name": "the length of the sound is measured",
        "file": "gateway.py",
        "find": "return int(round((frames / rate) * 1000))",
        "with": "return 0",
        "expect": "return int(round((frames / rate) * 1000))",
        "count": 1,
    },
    {
        "name": "the transcription is not translated twice",
        "file": "gateway.py",
        "find": "source_text, words = _cut_words_at(words, boundary_ms, source_text)",
        "with": "source_text, words = _cut_words_at(words, 0, source_text)",
        "expect": "source_text, words = _cut_words_at(words, boundary_ms, source_text)",
        "count": 1,
    },
    {
        "name": "the repeated text is not put back on every word",
        "file": "gateway.py",
        # The text of the whole joined together is put on every entry, and
        # a caller that does not want it repeated has it taken off again.
        # Breaking the line that puts it on shows whether a test would
        # notice that the words stopped carrying it.
        "find": 'entry["text"] = joined',
        "with": "pass  # the text is not put on the entries",
        "expect": 'entry["text"] = joined',
        "count": 1,
    },
    {
        "name": "the translation asks for the least thinking",
        "file": "gateway.py",
        "find": 'body["reasoning_effort"] = TRANSLATE_REASONING_EFFORT',
        "with": "pass  # the thinking is not asked for",
        "expect": 'body["reasoning_effort"] = TRANSLATE_REASONING_EFFORT',
        "count": 1,
    },
    {
        "name": "the manual names the fields the health really has",
        "file": "../docs/INTEGRATION.md",
        # A field that is in the manual and not in the answer is a field
        # a caller will wait for and never get. A field that is in the
        # answer and not in the manual is one the caller will not know
        # about.
        "find": '"same_network": true,',
        "with": '"same_network": true, "a_field_that_is_not_there": 1,',
        "expect": '"same_network": true,',
        "count": 1,
    },    {
        "name": "the cut works in a language written without spaces",
        "file": "gateway.py",
        # The cut keeps a word whole when the words around it are written
        # next to each other, because that is what a split number looks
        # like. In a language written without spaces every character is
        # written next to every other one, so the cut walked all the way
        # back to the first character and the boundary gave nothing back.
        "find": "if _is_part_of_one_word(text[back:index + 1]) and back < first_kept:",
        "with": "if back < first_kept:",
        "expect": "if _is_part_of_one_word(text[back:index + 1]) and back < first_kept:",
        "count": 1,
    },
]


def run_tests() -> tuple[bool, str]:
    """Run the gateway's tests and say whether any of them failed."""
    env = dict(os.environ)
    # The tests need a place to keep their cache and the voices that the
    # voice engine reads. The voices are the ones the running gateway
    # uses, so they are found the same way the running gateway finds
    # them: from the environment, or from the models beside the checkout.
    temp = Path(tempfile.gettempdir()) / "lumeo-gwcache"
    env.setdefault("CACHE_DIR", str(temp))
    # The voices that the voice engine reads. The running gateway finds
    # them from the environment, and the checkout carries a copy beside
    # the models, so that is where they are looked for.
    # The voices that the voice engine reads.
    #
    # The checkout carries a copy of them beside the models, so that is
    # where they are looked for — but only when the machine has none of
    # its own. The tests carry a copy of their own, and the path here
    # must not take the place of theirs: a checkout without the voices
    # beside the models would then fail every test that speaks.
    voices = (
        env.get("VOICES_DIR")
        or str(REPO / "models" / "voices")
        or str(GATEWAY / "testdata" / "voices")
    )
    if not Path(voices).is_dir():
        voices = str(GATEWAY / "testdata" / "voices")
    env["VOICES_DIR"] = voices
    env.setdefault(
        "EMOTIONS_DIR",
        env.get("EMOTIONS_DIR") or str(REPO / "models" / "emotions"),
    )
    env.setdefault("TRANSLATE_API_KEY", env.get("TRANSLATE_API_KEY", "test"))
    env.setdefault("TRANSLATE_BASE_URL", "https://api.minimaxi.com/v1")
    env.setdefault("FUNASR_CACHE", str(REPO / "models" / "hf"))
    env.setdefault("PYTHONIOENCODING", "utf-8")
    # The tests are run by the interpreter that is running this script,
    # because the voice engine lives in that environment and nowhere else.
    # A machine that has more than one Python has to name the one to use.
    python = os.environ.get("GATEWAY_PYTHON") or sys.executable
    result = subprocess.run(
        [python, "-m", "pytest", "test_gateway.py", "-q"],
        cwd=GATEWAY,
        capture_output=True,
        text=True,
        # The output is read as bytes and decoded here, because a machine
        # whose console reads as the local code page cannot decode what
        # the tests print, and the read would fail rather than the test.
        encoding="utf-8",
        errors="replace",
        env=env,
        timeout=900,
    )
    output = (result.stdout or "") + (result.stderr or "")
    failed = result.returncode != 0
    return failed, output


def target(fault: dict) -> Path:
    return GATEWAY / fault["file"]


def break_and_check(fault: dict, path: Path, original: str, everywhere: bool) -> bool:
    """Break the place and see whether a test notices.

    ``everywhere`` says whether every place that matches is broken or
    only the first one.

    ``only_after`` names the places whose call is to be broken, when the
    call appears in more places than the test watches. Breaking the call
    in a path the test does not look at shows nothing, and the answer
    would be about the break rather than about the tests.
    """
    if fault.get("only_after"):
        broken = _break_after(original, fault, only_one=fault.get("only_one", False))
    elif everywhere:
        broken = original.replace(fault["find"], fault["with"])
    else:
        broken = original.replace(fault["find"], fault["with"], 1)
    path.write_text(broken, encoding="utf-8")
    try:
        failed, _ = run_tests()
    finally:
        path.write_text(original, encoding="utf-8")
    return failed


def _break_after(original: str, fault: dict, only_one: bool = False) -> str:
    """Break the call that follows each of the named places."""
    out = original
    for marker in fault["only_after"]:
        at = out.find(marker)
        if at < 0:
            continue
        found = out.find(fault["find"], at)
        if found < 0:
            continue
        out = out[:found] + fault["with"] + out[found + len(fault["find"]):]
        if only_one:
            break
    return out


# Where the result of the last run is written down.
#
# The run takes several minutes and it says whether the tests would notice
# a broken gateway. What it found last time, and when, is worth keeping:
# a run that found nothing may mean the code is covered, or it may mean
# the run was not made at all. Writing it down tells the two apart.
# The result is kept, because a run that found nothing may mean the code
# is covered, or it may mean the run was not made at all. Writing it down
# tells the two apart. It is not a document and it changes every run, so
# it lives with the other things that are made, and it is not committed.
RESULT_FILE = REPO / "build" / "fault-check-last.txt"


def write_result(lines):
    """Write down what this run found and when it ran."""
    stamp = time.strftime("%Y-%m-%d %H:%M:%S")
    try:
        RESULT_FILE.write_text(stamp + "\n" + "\n".join(lines) + "\n", encoding="utf-8")
    except OSError as exc:
        print("  (could not write the result down: %s)" % exc)


def read_last_result():
    """What the last run found, or that there was no last run."""
    try:
        return RESULT_FILE.read_text(encoding="utf-8").strip()
    except OSError:
        return ""

def main() -> int:
    print("Checking that the gateway's tests would notice a broken gateway.")
    last = read_last_result()
    if last:
        print("  the last run was:")
        for line in last.splitlines():
            print("    " + line)
    else:
        print("  (no run has been written down yet)")
    print()

    failed, output = run_tests()
    if failed:
        print("The tests do not pass to begin with, so nothing can be said about them.")
        for line in output.splitlines():
            if "FAILED" in line or "failed" in line:
                print(" ", line)
        return 1
    print("  the tests pass to begin with")

    not_covered = 0
    too_narrow = 0
    lines = []
    for fault in FAULTS:
        path = target(fault)
        original = path.read_text(encoding="utf-8")
        occurrences = original.count(fault["find"])
        if occurrences < max(1, fault.get("count", 1)):
            print(f"  SKIP  {fault['name']} — the code it names is not there any more")
            lines.append(f"SKIP  {fault['name']}")
            not_covered += 1
            continue

        # Each place is broken twice, and the two answers say different
        # things. A test that noticed nothing when one place was broken
        # but did notice it when every place was broken is watching a
        # different place, and a test that noticed neither is not
        # covered at all. The two look the same from the outside, and
        # they are fixed in different ways.
        one = break_and_check(fault, path, original, everywhere=False)
        every = break_and_check(fault, path, original, everywhere=True)
        if every:
            if one:
                print(f"  OK    {fault['name']} — a test noticed")
                lines.append(f"OK    {fault['name']}")
            else:
                print(f"  NARROW  {fault['name']} — covered, but only when every place is broken")
                lines.append(f"NARROW {fault['name']}")
                too_narrow += 1
            continue
        print(f"  MISS  {fault['name']} — nothing noticed it, even when every place was broken")
        lines.append(f"MISS  {fault['name']}")
        not_covered += 1

    print()
    summary = []
    if not_covered:
        summary.append(f"{not_covered} of {len(FAULTS)} are not covered. The code they name is not watched.")
        print(summary[-1])
        write_result(lines + summary)
        return 1
    if too_narrow:
        # The place is covered, but breaking it in one spot was not
        # enough to show it. That is worth saying, and it is not a
        # failure: the tests are watching the code.
        summary.append(f"{too_narrow} were covered, but the break was too narrow to show it.")
        print(summary[-1])
    summary.append(f"All {len(FAULTS)} were noticed.")
    print(summary[-1])
    write_result(lines + summary)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
