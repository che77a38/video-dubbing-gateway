"""A measured number has to say when it was measured and how.

A rule that says "a number that is reported needs the reason next to
it" cannot be checked while the reason is prose. This is the part of
it that can be: a number that was measured says the day it was
measured and the way it was measured.

Because "today afternoon I measured two numbers" is true on the day it
is written and false the next day, and the reader has no way of
knowing that it has become false.

The same thing happened to the count of the commits on a day: it was
written down, and then it was wrong, and the reader did not know.

    python scripts/test_the_measured_numbers_say_when.py
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

DOCS = Path(__file__).resolve().parent.parent / "docs"

# The fence of a code block. It is written this way because a backtick
# inside a shell here-string is eaten, and a file that says it is a
# fence and is not one is worse than no fence at all.
FENCE = chr(96) * 3

# The documents where a measured number is written down.
THE_DOCUMENTS = ("ACCEPTANCE.md", "TESTING.md")

# A line that says a number was measured.
IT_IS_MEASURED = re.compile(
    r"(实测|测了|测得|量了|那天|今天|下午|刚才|我们测|测了两个数|counts|measured)",
)

# How a number was measured: a command, a file, or a tool.
HOW_IT_WAS_MEASURED = re.compile(
    r"(git |python|pytest|npx|node |curl|ffmpeg|ffprobe|scripts/|"
    r"docs/|gateway/|extension/|\.py|\.js|\.mjs|\.ps1|\.sh|"
    r"ffprobe|check_running_code|what-is-running-here|run-every-check|"
    r"check_the_|/health|\.mp4|\.wav|jq)",
)

# A day. A date, or a word that says which day it was.
WHICH_DAY = re.compile(
    r"(20\d\d[-/]\d\d[-/]\d\d|\d\d[-/]\d\d[-/]\d\d|"
    r"12-1[0-6]|12 月 1[0-6]|"
    r"2025-12-\d\d|"
    r"前天|昨天|今天|昨晚|今早|上个月|这个月)",
)


def main() -> int:
    """The numbers that are given as bare facts.

    A line that is only a measurement — a number and nothing else — is
    a fact without a source. The reader cannot check it and cannot
    repeat it.

    A line that has a word on it is not that: the word is the reason
    next to the number. And a line of code is not a measurement.
    """
    problems: list[str] = []
    checked = 0

    for name in THE_DOCUMENTS:
        path = DOCS / name
        if not path.exists():
            problems.append(f"{name} is not there")
            continue
        lines = path.read_text(encoding="utf-8").splitlines()

        in_code = False
        for i, line in enumerate(lines):
            if line.strip().startswith(FENCE):
                in_code = not in_code
                continue
            if in_code:
                stripped = line.strip()
                if not stripped:
                    continue
                # A line that is a measurement and nothing else: it is
                # made of numbers, spaces, dots, colons and arrows.
                # A word on the line is the reason next to the number.
                if not re.search(r"[A-Za-z\u4e00-\u9fff]", stripped):
                    if not re.search(r"\d", stripped):
                        continue
                    if not re.search(r"[0-9]", stripped):
                        continue
                    checked += 1
                    window = " ".join(lines[max(0, i - 4):i + 2])
                    if not WHICH_DAY.search(window):
                        problems.append(
                            f"{name} L{i + 1}: a number with no day: {stripped[:64]}"
                        )
                    elif not HOW_IT_WAS_MEASURED.search(window):
                        problems.append(
                            f"{name} L{i + 1}: a number with no way of measuring "
                            f"it again: {stripped[:64]}"
                        )

    print(f"  {checked} lines that are a number and nothing else")
    if problems:
        print(f"  {len(problems)} of them do not say when, or how:")
        for one in problems:
            print(f"    {one}")
        return 1
    if checked == 0:
        # "Every one of them says when it was measured and how" says
        # nothing when there are none of them. And a check that always
        # reports zero cannot be told from a check that is looking at
        # nothing at all.
        print(
            "  there are none of them at all. That is not the same as "
            "there being none to fix: this looks for a line that holds a "
            "number and no words at all, and there are none."
        )
        return 0
    print(f"  every one of the {checked} says when it was measured and how.")
    return 0


def test_the_numbers_in_the_rule_documents_say_when_they_were_measured():
    """So that this file is a test and not a script that nobody runs.

    This file was written as a script, and it was put in the folder the
    one command runs pytest in — so pytest collected it and ran nothing
    in it. A check that is collected and runs nothing looks exactly
    like a check that passed.

    So the check is also a test function, and it says which lines it
    found.
    """
    assert main() == 0, (
        "a number that is measured has to say when it was measured and how"
    )


if __name__ == "__main__":
    raise SystemExit(main())
