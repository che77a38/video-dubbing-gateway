"""A day's page has a size, and this says when it is too big.

The page for a day is the account of that day. The page for the
2025-12-16 is 661 lines, and the one for the 2025-12-15 is 322. The
documents that are always there go from 41 lines to 1192 — but those
are the ones a person opens to find out how to do something, not the
ones a person reads to find out what happened.

So a day's page that goes past 700 lines is split, with a line at the
top saying where the rest is.

    python scripts/test_the_days_pages_have_a_size.py
"""

from __future__ import annotations

import re
from pathlib import Path

DOCS = Path(__file__).resolve().parent.parent / "docs"

# The page of a day.
THE_PATTERN = "WHAT-CHANGED-ON-*.md"

# The limit, taken from the pages that are already there.
THE_LIMIT = 700

# The line at the top that says where the rest is.
POINTER = re.compile(r"(the rest is|continues in|see also)", re.IGNORECASE)


def main() -> int:
    problems: list[str] = []
    checked = 0

    for path in sorted(DOCS.glob(THE_PATTERN)):
        checked += 1
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        if len(lines) <= THE_LIMIT:
            continue
        # It is too long. So the top has to say where the rest is.
        top = " ".join(lines[:40])
        if not POINTER.search(top):
            problems.append(
                f"{path.name}: {len(lines)} lines, past the limit of {THE_LIMIT}, "
                f"and the top does not say where the rest is"
            )

    print(f"  {checked} pages of a day")
    if problems:
        print(f"  {len(problems)} of them are too long and do not say where the rest is:")
        for one in problems:
            print(f"    {one}")
        return 1
    print(f"  every one of them is within {THE_LIMIT} lines, or says where the rest is.")
    return 0


def test_the_pages_of_a_day_have_a_size() -> None:
    """So that this file is a test and not a script that nobody runs."""
    assert main() == 0, "a page that grows without a limit is not a page"


if __name__ == "__main__":
    raise SystemExit(main())
