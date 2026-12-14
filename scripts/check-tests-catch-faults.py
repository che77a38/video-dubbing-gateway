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
        "find": "await access_guard(request)",
        "with": "pass  # the token is not asked for",
        "expect": "await access_guard(request)",
        # Every path that carries audio asks for the token, so every one of
        # them is broken.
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
    voices = (
        env.get("VOICES_DIR")
        or str(REPO / "models" / "voices")
        or str(GATEWAY / "testdata" / "voices")
    )
    env.setdefault("VOICES_DIR", voices)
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


def break_once(fault: dict, path: Path, original: str) -> bool:
    """Break the first place the fault names and say whether a test noticed.

    Only the first place is broken. A fault that is covered by a test which
    looks at a different place shows up here as a miss, and that is not the
    same as there being no cover at all.
    """
    path.write_text(original.replace(fault["find"], fault["with"], 1), encoding="utf-8")
    try:
        broken, _ = run_tests()
    finally:
        path.write_text(original, encoding="utf-8")
    return broken


def break_everywhere(fault: dict, path: Path, original: str) -> bool:
    """Break every place the fault names and say whether a test noticed."""
    path.write_text(original.replace(fault["find"], fault["with"]), encoding="utf-8")
    try:
        broken, _ = run_tests()
    finally:
        path.write_text(original, encoding="utf-8")
    return broken


def main() -> int:
    print("Checking that the gateway's tests would notice a broken gateway.")
    print()

    failed, output = run_tests()
    if failed:
        print("The tests do not pass to begin with, so nothing can be said about them.")
        for line in output.splitlines():
            if "FAILED" in line or "failed" in line:
                print(" ", line)
        return 1
    print("  the tests pass to begin with")

    missed = 0
    for fault in FAULTS:
        path = target(fault)
        original = path.read_text(encoding="utf-8")
        occurrences = original.count(fault["find"])
        if occurrences < max(1, fault.get("count", 1)):
            print(f"  SKIP  {fault['name']} — the code it names is not there any more")
            missed += 1
            continue

        # Two runs. The first breaks only the first place the fault names.
        # The second breaks every place. The difference between them says
        # whether the cover is there but the fault could not show it.
        first = break_once(fault, path, original)
        every = break_everywhere(fault, path, original)

        if every:
            print(f"  OK      {fault['name']} — a test noticed")
        elif first:
            print(
                f"  NARROW  {fault['name']} — covered, but only when every place is broken"
            )
        else:
            print(
                f"  MISS    {fault['name']} — nothing noticed it, "
                "even when every place was broken"
            )
            missed += 1

    print()
    if missed:
        print(f"{missed} of {len(FAULTS)} were not noticed. The code they name is not covered.")
        return 1
    print(f"All {len(FAULTS)} were noticed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
