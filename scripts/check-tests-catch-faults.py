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
    env.setdefault("CACHE_DIR", "/tmp/gwcache")
    result = subprocess.run(
        [sys.executable, "-m", "pytest", "test_gateway.py", "-q"],
        cwd=GATEWAY,
        capture_output=True,
        text=True,
        env=env,
        timeout=900,
    )
    output = (result.stdout or "") + (result.stderr or "")
    failed = result.returncode != 0
    return failed, output


def target(fault: dict) -> Path:
    return GATEWAY / fault["file"]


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
        path.write_text(original.replace(fault["find"], fault["with"]), encoding="utf-8")
        try:
            broken, _ = run_tests()
        finally:
            path.write_text(original, encoding="utf-8")
        if broken:
            print(f"  OK    {fault['name']} — a test noticed")
        else:
            print(f"  MISS  {fault['name']} — nothing noticed it")
            missed += 1

    print()
    if missed:
        print(f"{missed} of {len(FAULTS)} were not noticed. The code they name is not covered.")
        return 1
    print(f"All {len(FAULTS)} were noticed.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
