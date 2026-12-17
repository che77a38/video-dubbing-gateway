"""A document that holds a count has to say how to get it.

Two counts in two documents did not agree on the same morning: this
side wrote five letters on one page and six on another, and both were
wrong — the count was made by hand and it changed three times in one
day. And a page said the gateway has 121 tests while it had 122, in
the same document that carries the rule about a number going out of
date.

So a number that changes on its own does not belong in a document.
The command does.

This looks for the numbers that change on their own:

    how many letters have been sent
    how many tests there are

and says where they are written down, so that they can be taken out.

    python scripts/test_the_documents_do_not_hold_counts.py
"""

from __future__ import annotations

import re
from pathlib import Path

DOCS = Path(__file__).resolve().parent.parent / "docs"

# The counts that change on their own, and how to say each one.
#
# Only the present tense is caught. A sentence that says what was
# found on a day is that day's history and it stays: "five letters on
# one page and six on another" is what happened, and it is worth
# keeping. It is a count that is being stated now that goes out of
# date.
COUNTS_THAT_CHANGE = (
    (
        "how many letters have been sent",
        re.compile(
            r"\b(five|six|seven|eight|nine|ten)\s+letters\s+(went|were|are|have)\b",
            re.IGNORECASE,
        ),
        "agently-cli message +list --dir sent --limit 12",
    ),
    (
        "how many tests there are",
        re.compile(
            r"\b(the gateway)\s+has\s+\d+\s+tests\b", re.IGNORECASE
        ),
        "python scripts/run-every-check.py",
    ),
    (
        "which day it was",
        re.compile(
            r"(翻译今天是通的|the translation works today|with a working key today)",
            re.IGNORECASE,
        ),
        "put the date in, not the word",
    ),
    (
        "how far behind the published extension is",
        re.compile(
            r"(落后仓库\s*\d+\s*个文件|is\s+\d+\s+files\s+behind\s+the\s+repository)",
            re.IGNORECASE,
        ),
        "python scripts/check_the_release_is_current.py",
    ),
)


def main() -> int:
    problems: list[str] = []
    checked = 0

    for path in sorted(DOCS.glob("*.md")):
        text = path.read_text(encoding="utf-8", errors="replace")
        for what, pattern, command in COUNTS_THAT_CHANGE:
            checked += 1
            for match in pattern.finditer(text):
                line = text[: match.start()].count("\n") + 1
                problems.append(
                    f"{path.name} L{line}: a count of {what} is written down "
                    f"({match.group(0).strip()}). It changes on its own. "
                    f"Put the command instead: {command}"
                )

    print(f"  {checked} counts that change on their own, looked for in every document")
    if problems:
        print(f"  {len(problems)} of them are written down:")
        for one in problems:
            print(f"    {one}")
        return 1
    print("  none of them is written down. The commands are there instead.")
    return 0


def test_the_documents_do_not_hold_counts_that_change() -> None:
    """So that this file is a test and not a script that nobody runs."""
    assert main() == 0, "a count that changes on its own does not belong in a document"


if __name__ == "__main__":
    raise SystemExit(main())
