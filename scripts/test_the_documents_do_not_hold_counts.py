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
#
# This is a list, and a list has to be changed when something is added
# to it — and the person who finds a new thing is not always the
# person who changes the list. That is the same shape as the one that
# was changed on the 2025-12-16: the command that runs the checks now
# finds them instead of being told about them.
#
# So this list says why each one is here, and what to put in its
# place. A new one that is found has to be added here, and the reason
# it was not found before is that nobody looked for it.
# And one kind of number is NOT here, and that is on purpose: the
# number of items in a section of a day's page. It says how many
# there were when it was written, and the list below it is the truth,
# so it is that day's history and it stays. It was found on the
# 2025-12-18: the page said eight things and by the middle of the
# day it was ten. The thing to do about it is to count the items in
# the list and put that number there — and a person has to do it,
# because a pattern cannot count what is in a list.
COUNTS_THAT_CHANGE = (
    (
        "how many letters have been sent",
        # Found on the 2025-12-16: this side wrote five on one page and
        # six on another, and both were wrong, because it was counted by
        # hand and it changed three times in one day.
        re.compile(
            r"\b(five|six|seven|eight|nine|ten)\s+letters\s+(went|were|are|have)\b",
            re.IGNORECASE,
        ),
        "agently-cli message +list --dir sent --limit 12",
    ),
    (
        "how many tests there are",
        # Found on the 2025-12-16: a page said the gateway has 121
        # tests, in the same document that carries the rule about a
        # number going out of date.
        re.compile(
            r"\b(the gateway)\s+has\s+\d+\s+tests\b", re.IGNORECASE
        ),
        "python scripts/run-every-check.py",
    ),
    (
        "which day it was",
        # Found on the 2025-12-17: the lists of the things that need a
        # human said today three times, and a day later each of those is
        # wrong and the reader does not know which day it was.
        re.compile(
            r"(翻译今天是通的|the translation works today|with a working key today)",
            re.IGNORECASE,
        ),
        "put the date in, not the word",
    ),
    (
        "how far behind the published extension is",
        # Found on the 2025-12-17: the same two lists said it is 36
        # files behind, and it changes every day.
        re.compile(
            r"(落后仓库\s*\d+\s*个文件|is\s+\d+\s+files\s+behind\s+the\s+repository)",
            re.IGNORECASE,
        ),
        "python scripts/check_the_release_is_current.py",
    ),
    (
        "how many files are in a zip that was built",
        # Found on the 2025-12-17: the lists named a zip and said how
        # many files it had, and that number is different every time a
        # zip is built.
        #
        # A line inside a block of output is what a run said on that
        # day, and it stays. So a line that is indented under a fence
        # is left alone.
        re.compile(
            r"^(\s{4,}|\t)(?:\S.*)?(\d+\s*个文件|\d+\s+files)"
            r"(?![^.]{0,30}(passed|failed|tests|checked))",
            re.IGNORECASE,
        ),
        "the command that builds the zip says how many files it has",
    ),
    (
        "how many rounds the watchdog has done",
        # Found on the 2025-12-17: the list of the things that need a
        # human said the watchdog had done 1639 rounds, and it does one
        # more every minute.
        re.compile(
            r"(\d+\s*轮|\d+\s*rounds)",
            re.IGNORECASE,
        ),
        "Get-Content D:\\project\\FORai\\build\\watchdog.log | "
        "Select-String \"== checking ==\" | Measure-Object",
    ),
    (
        "how many documents the index says there are",
        # Found on the 2025-12-18: the index said seventeen documents
        # and there were twenty-three files in the folder. The index
        # is the list of what is there, so the number in it has to be
        # the number of the files.
        re.compile(
            r"\*\*(\w+)\s+documents\.\s+This\s+is\s+which\s+one\s+to\s+read",
            re.IGNORECASE,
        ),
        "the number of the .md files in the docs folder that the index "
        "links to, not counting the index itself",
    ),
    (
        "a claim that stops being true",
        # Found on the 2025-12-17: "the watchdog has not stopped" was
        # true when it was written and it stops being true the moment it
        # stops, and whoever reads it has no way of knowing which.
        #
        # A sentence that quotes the claim in order to say why it is not
        # written there is allowed: that is the explanation, and it says
        # that the claim goes out of date. That is worked out by the
        # code below, a line at a time, and not by the pattern itself —
        # a pattern that does not cross a line cannot see the
        # explanation when it is on the next line.
        re.compile(
            r"(没停过|has\s+not\s+stopped)",
            re.IGNORECASE,
        ),
        "put the place to look instead of the claim",
    ),
)


# A line that says the claim goes out of date is the explanation for not
# writing it, and it is allowed. The explanation is often on the next
# line, so it is looked at a line and the one after it.
#
# And the marks that make a word bold are allowed in the middle of it:
# the explanation was written as "will become false" with the words in
# between made bold, and a pattern that did not allow for that did not
# see it.
EXPLANATION = re.compile(
    r"(会[\s*]*变成[\s*]*假的|becomes\s+false|goes\s+out\s+of\s+date)",
    re.IGNORECASE,
)


def main() -> int:
    problems: list[str] = []
    checked = 0

    for path in sorted(DOCS.glob("*.md")):
        text = path.read_text(encoding="utf-8", errors="replace")
        lines = text.split("\n")
        for what, pattern, command in COUNTS_THAT_CHANGE:
            checked += 1
            for number, line in enumerate(lines):
                for match in pattern.finditer(line):
                    # A line that says the claim goes out of date is the
                    # explanation for not writing it, and it is allowed.
                    # The explanation is often on the next line, so it is
                    # looked at a line and the next one.
                    nearby = line
                    if number + 1 < len(lines):
                        nearby = nearby + " " + lines[number + 1]
                    if EXPLANATION.search(nearby):
                        continue
                    problems.append(
                        f"{path.name} L{number + 1}: a count of {what} is "
                        f"written down ({match.group(0).strip()}). It changes "
                        f"on its own. Put the command instead: {command}"
                    )

    print(
        f"  {checked} counts that change on their own, "
        f"looked for in every document"
    )
    # And it says what it looks for, because a check that says "nothing
    # was found" and a check that is looking at nothing look the same
    # from the outside. And a person can only add a new kind of thing
    # that goes out of date if they know what kinds are already here.
    print("  and it looks for these:")
    for what, _pattern, _command in COUNTS_THAT_CHANGE:
        print(f"    - {what}")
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
