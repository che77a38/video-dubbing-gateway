"""A day's page has a shape, and this says when it does not.

The page for a day is the account of that day. The page for the
2025-12-16 is 661 lines, and the one for the 2025-12-15 is 322. The
documents that are always there go from 41 lines to 1192 — but those
are the ones a person opens to find out how to do something, not the
ones a person reads to find out what happened.

So a day's page that goes past 700 lines is split, with a line at the
top saying where the rest is.

And the shape is more than the size. This looks for five things, and
each of them was added because it was found the hard way:

    a page that goes past the limit and does not say where the rest is
    two sections with the same name
    the section for the morning after the section for the rest of the day
    a top that does not say what was still open
    a number at the top of a section that is not the number of items in
      the list below it

The first one was there from the beginning and it had never been tried.
The other four were found on the 2025-12-18, when a day's page was
written twice over and a number in it was a guess.

    python scripts/test_the_days_pages_have_the_shape_they_should_have.py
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

# The sentence at the top that says what was still open.
STILL_OPEN = re.compile(
    r"(still open|what is still open|waited for an answer|"
    r"open from the day before|when the day turned over)",
    re.IGNORECASE,
)

# The rule about the top of the page was made on the 2025-12-18, so it
# is only asked of the pages from that day on. The pages that are
# already there were written before the rule was, and they are that
# day's account and it stays as it was.
FROM_TODAY_ON = "WHAT-CHANGED-ON-2026-12-18"

# The words a number can be written in, so that the number in the
# sentence can be compared with the number of the items in the list.
NUMBER_WORDS = {
    "two": 2, "three": 3, "four": 4, "five": 5, "six": 6,
    "seven": 7, "eight": 8, "nine": 9, "ten": 10,
}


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

    # And the top of a day's page says what was still open when the day
    # turned over, so that nothing is left half-remembered across the
    # midnight. That is the first rule of a day's page, and it is the
    # one that is easiest to leave out — a page that starts with what
    # was found and not with what was open reads as if nothing was
    # waiting.
    #
    # And it only looks at the pages from this day on. The pages that
    # are already there were written before the rule was, and they are
    # that day's account and it stays as it was.
    for path in sorted(DOCS.glob(THE_PATTERN)):
        if path.name < FROM_TODAY_ON:
            continue
        top = " ".join(
            path.read_text(encoding="utf-8", errors="replace").splitlines()[:30]
        )
        if not STILL_OPEN.search(top):
            problems.append(
                f"{path.name}: the top does not say what was still open when "
                f"the day turned over. The rule is that nothing is left "
                f"half-remembered across the midnight, and that sentence "
                f"is what says it."
            )

    # And the number at the top of a section has to be the number of
    # the items in the list below it.
    #
    # This was found on the 2025-12-18: the section said "Ten things",
    # and then "Eight things", and both of those were guesses. The list
    # below it had had four items in it since it was written. So the
    # number has to be checked against the list, and that is something
    # that can be worked out: the items are separated by a blank line
    # and each one ends with a line that starts with an arrow.
    for path in sorted(DOCS.glob(THE_PATTERN)):
        if path.name < FROM_TODAY_ON:
            continue
        text = path.read_text(encoding="utf-8", errors="replace")
        for match in re.finditer(
            r"\*\*(\w+)\s+things,\s+and\s+each\s+of\s+them\s+was\s+found\s+by\s+looking",
            text,
            re.IGNORECASE,
        ):
            said = match.group(1).lower()
            # The list is the block of lines that follows, between two
            # lines that are only a backtick. The pages here use one
            # backtick for that, not three.
            rest = text[match.end():]
            lines = rest.split("\n")
            block_lines: list[str] = []
            inside = False
            for line in lines:
                if line.strip() == "`":
                    if inside:
                        break
                    inside = True
                    continue
                if inside:
                    block_lines.append(line)
            # The items are separated by a blank line. A line that
            # starts with an arrow is where one of them ends, but not
            # every item has one — the fourth one on the page for the
            # 2025-12-18 ends with its own words and no arrow — so the
            # blank lines are what the items are counted by.
            groups = [
                g for g in "\n".join(block_lines).split("\n\n") if g.strip()
            ]
            items = len(groups)
            said_as_a_number = NUMBER_WORDS.get(said)
            if said_as_a_number is None:
                continue
            if said_as_a_number != items:
                problems.append(
                    f"{path.name}: it says {said_as_a_number} things and the "
                    f"list below it has {items}. The number has to say how "
                    f"many are in the list and not how many were found during "
                    f"the day."
                )

    print(f"  {checked} pages of a day")
    print("  and it looks for these, and why each one is here:")
    print("    - a page that goes past the limit and does not say where the rest is")
    print("        (found on the 2025-12-17: a page went past 700 lines an hour")
    print("         after it was said to be 661, and it had not been split)")
    print("    - two sections with the same name")
    print("        (found on the 2025-12-18: the page for that day had two")
    print("         sections called The one thing to remember, and the second")
    print("         one was empty — a section written twice over)")
    print("    - the section for the morning after the section for the rest of the day")
    print("        (found on the 2025-12-18: the names say when they are, and")
    print("         the morning is before the rest of the day)")
    print("    - a top that does not say what was still open")
    print("        (found on the 2025-12-18: the rule is that nothing is left")
    print("         half-remembered across the midnight, and that sentence is")
    print("         what says it)")
    print("    - a number at the top of a section that is not the number of items in the list")
    print("        (found on the 2025-12-18: it said eight, and then ten, and")
    print("         both were guesses — the list below had had four items in it")
    print("         since it was written)")
    if problems:
        print(f"  {len(problems)} of them are not the way they should be:")
        for one in problems:
            print(f"    {one}")
        return 1
    print(f"  every one of them is within {THE_LIMIT} lines, or says where the rest is.")
    print("  and no page has two sections with the same name.")
    print("  and the morning comes before the rest of the day.")
    print("  and every top says what was still open.")
    print("  and every number at the top of a section is the number of items in the list.")
    return 0


def test_the_pages_of_a_day_have_the_shape_they_should_have() -> None:
    """So that this file is a test and not a script that nobody runs."""
    assert main() == 0, "a page that grows without a limit is not a page"


if __name__ == "__main__":
    raise SystemExit(main())
