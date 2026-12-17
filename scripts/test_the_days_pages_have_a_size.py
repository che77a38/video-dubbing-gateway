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

# The two sections whose names say when they are.
MORNING = "what the morning found"
REST_OF_DAY = "what the rest of the day found"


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

    # And a section says one thing. Two sections with the same name are
    # two things that both say they are the same one, and a reader
    # cannot tell which one is which.
    #
    # This was found on the 2025-12-18: the page for that day had two
    # sections called "The one thing to remember", and the second one
    # was empty — a section that was written twice over.
    #
    # And the sections that have names that say when they are have to
    # come in that order: the morning before the rest of the day.
    for path in sorted(DOCS.glob(THE_PATTERN)):
        seen: dict[str, int] = {}
        order: list[str] = []
        for number, line in enumerate(
            path.read_text(encoding="utf-8", errors="replace").splitlines()
        ):
            if line.startswith("## "):
                name = line[3:].strip().lower()
                seen[name] = seen.get(name, 0) + 1
                order.append(name)
                if seen[name] == 2:
                    problems.append(
                        f"{path.name} L{number + 1}: there are two sections "
                        f"called {line[3:].strip()!r}. A section says one "
                        f"thing, and two sections with the same name are "
                        f"both claiming to be the same one."
                    )
        if MORNING in order and REST_OF_DAY in order:
            if order.index(MORNING) > order.index(REST_OF_DAY):
                problems.append(
                    f"{path.name}: the section for the morning comes after "
                    f"the section for the rest of the day. The morning is "
                    f"before the rest of the day."
                )

    print(f"  {checked} pages of a day")
    if problems:
        print(f"  {len(problems)} of them are not the way they should be:")
        for one in problems:
            print(f"    {one}")
        return 1
    print(f"  every one of them is within {THE_LIMIT} lines, or says where the rest is.")
    print("  and no page has two sections with the same name.")
    return 0


def test_the_pages_of_a_day_have_a_size() -> None:
    """So that this file is a test and not a script that nobody runs."""
    assert main() == 0, "a page that grows without a limit is not a page"


if __name__ == "__main__":
    raise SystemExit(main())
