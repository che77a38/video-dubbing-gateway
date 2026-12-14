#!/usr/bin/env python3
"""Check that the translation is in simplified characters.

The audience reads the subtitle on a screen, and a line that comes back
in traditional characters looks like a different line: the characters
are different shapes, and a reader has to work out that it is the same
sentence.

The model writes traditional characters now and then — it was asked for
a translation and it gave one, in the characters it found most often.
A rule in the prompt asks for the simplified ones; this checks that the
rule holds, because a rule that is not checked is a rule that is not
there.

    python scripts/check_simplified.py "一些译文"
    python scripts/check_simplified.py --file index.txt

Needs OpenCC:

    pip install opencc-python-reimplemented
"""
from __future__ import annotations

import sys
from pathlib import Path

try:
    from opencc import OpenCC
except ImportError:  # pragma: no cover - the tool is not always there
    print("This needs OpenCC: pip install opencc-python-reimplemented")
    raise SystemExit(2)

CONVERTER = OpenCC("t2s")


def traditional_in(text: str) -> str:
    """The characters in the text that are written differently in the two sets.

    A character that is the same in both is not a finding. Only the ones
    that are written differently show up here, so a reader sees the
    actual difference and not a list of characters that happen to be
    common.
    """
    found = []
    for char in text:
        if char in CONVERTER.convert(char) and char == CONVERTER.convert(char):
            continue
        if CONVERTER.convert(char) != char:
            found.append(char)
    return "".join(dict.fromkeys(found))


def check_line(line: str) -> str:
    return traditional_in(line)


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print(__doc__)
        return 2

    if argv[1] == "--file":
        if len(argv) < 3:
            print("Which file?")
            return 2
        path = Path(argv[2]).expanduser()
        if not path.exists():
            print(f"There is no file at {path}")
            return 2
        lines = path.read_text(encoding="utf-8").splitlines()
    else:
        lines = [" ".join(argv[1:])]

    findings = 0
    for number, line in enumerate(lines, start=1):
        if not line.strip():
            continue
        # The index has the text in the last column.
        text = line.split("|")[-1].strip() if "|" in line else line
        found = check_line(text)
        if found:
            findings += 1
            print(f"  FINDING  line {number}: {found}")
            print(f"           {text[:60]}")
            print(f"           in simplified: {CONVERTER.convert(text)[:60]}")

    print()
    if findings:
        print(f"{findings} of {len(lines)} have traditional characters in them.")
        return 1
    print(f"All {len(lines)} are in simplified characters.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
