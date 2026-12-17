"""The two lists of the things that need a human have to agree.

There are two of them: one in the repository, in English, and one on
the owner's machine, in Chinese. They say the same things.

They did not agree on the 2025-12-17: the Chinese one had the fourth
thing in front of the third, and its name still said three things
while it held four. Neither was wrong — one is the owner's copy and
one is the project's — but a list that says four things under a name
that says three is a list a person cannot trust.

So this checks the two of them:

    how many things each one lists
    that the numbers run from one to the end, in order

The Chinese one lives on the owner's machine, next to the repository,
so it is found by looking for it there. If it is not there, this says
so rather than passing.

    python scripts/test_the_two_lists_of_things_agree.py
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# The one in the repository, in English.
HERE = ROOT / "docs" / "WHAT-NEEDS-A-HUMAN.md"

# The one in the repository, in Chinese: a copy of the owner's, so that
# it is not a thing that exists on one machine only.
HERE_IN_CHINESE = ROOT / "docs" / "待办-四件事.md"

# The one on the owner's machine: it lives next to the repository, and
# it is in Chinese, so it is found by what is in it rather than by a
# name that changes.
ELSEWHERE = ROOT.parent / "待办-四件事.md"
ELSEWHERE_OLD_NAME = ROOT.parent / "待办-三件事.md"

# The things that are numbered at the top. The two lists have a few
# sections after those that are not numbered.
NUMBERED = re.compile(r"^##\s+(\d+)\.", re.MULTILINE)


def numbered(path: Path) -> list[int]:
    text = path.read_text(encoding="utf-8", errors="replace")
    return [int(n) for n in NUMBERED.findall(text)]


def main() -> int:
    problems: list[str] = []

    if not HERE.exists():
        print(f"  {HERE.name} is not there")
        return 1

    if not ELSEWHERE.exists():
        if ELSEWHERE_OLD_NAME.exists():
            problems.append(
                f"{ELSEWHERE_OLD_NAME.name} is there and it says three things. "
                f"It holds four. Rename it to {ELSEWHERE.name}."
            )
            # The old name is read as well, so that the two can still be
            # compared and the count can still be checked.
            elsewhere = ELSEWHERE_OLD_NAME
        else:
            print(
                f"  {ELSEWHERE.name} is not on this machine, so the two cannot "
                f"be compared. That is not a pass — it is a thing that is not "
                f"checked."
            )
            return 1
    else:
        elsewhere = ELSEWHERE

    here = numbered(HERE)
    there = numbered(elsewhere)

    print(f"  the repository's list has {len(here)} numbered things: {here}")
    print(f"  the owner's list has {len(there)} numbered things: {there}")

    if len(here) != len(there):
        problems.append(
            f"they are not the same length: the repository's has {len(here)}, "
            f"the owner's has {len(there)}"
        )
    if here != list(range(1, len(here) + 1)):
        problems.append(f"the repository's list is not numbered in order: {here}")
    if there != list(range(1, len(there) + 1)):
        problems.append(f"the owner's list is not numbered in order: {there}")

    # And the copy in the repository has to be the same as the one on
    # the machine. The copy in the repository is what travels with the
    # code, so it is what somebody else reads.
    if HERE_IN_CHINESE.exists():
        if HERE_IN_CHINESE.read_text(encoding="utf-8", errors="replace") != (
            elsewhere.read_text(encoding="utf-8", errors="replace")
        ):
            problems.append(
                f"the copy in the repository ({HERE_IN_CHINESE.name}) and the "
                f"one on the machine are not the same. The one in the "
                f"repository is the one that travels with the code."
            )
    else:
        problems.append(
            f"{HERE_IN_CHINESE.name} is not in the repository, so the owner's "
            f"list exists on one machine only"
        )

    # And the name has to say how many things it holds.
    name = elsewhere.name
    count = re.search(r"([一二三四五六七八九十]+)件事", name)
    if count:
        words = {
            "一": 1, "二": 2, "三": 3, "四": 4, "五": 5,
            "六": 6, "七": 7, "八": 8, "九": 9, "十": 10,
        }
        said = words.get(count.group(1))
        if said is not None and said != len(there):
            problems.append(
                f"the name says {count.group(1)} things and it holds {len(there)}"
            )
    else:
        problems.append(f"the name does not say how many things it holds: {name}")

    if problems:
        print(f"  {len(problems)} of them do not agree:")
        for one in problems:
            print(f"    {one}")
        return 1
    print("  the two agree, and the name says how many things it holds.")
    return 0


def test_the_two_lists_agree() -> None:
    """So that this file is a test and not a script that nobody runs."""
    assert main() == 0, "two lists of the same things have to agree"


if __name__ == "__main__":
    raise SystemExit(main())
