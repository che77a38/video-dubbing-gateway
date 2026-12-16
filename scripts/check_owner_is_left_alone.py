#!/usr/bin/env python3
"""
Check that the scripts do not touch what belongs to the owner.

A script that runs the tests is allowed to make a browser of its own.
It is not allowed to open the one the owner uses, and it is not allowed
to carry the path of one machine inside it, because on another machine
that path is either somebody else's or nothing at all.

This thing went wrong once. A test was given the profile folder of the
owner's browser as if it were the whole data folder, and the browser
built a fresh set of settings there, and the extensions that were
registered in it were lost. The owner opened the browser and no
extension was in it.

So the two rules are here, and they are checked rather than remembered.

Usage:
    python scripts/check_owner_is_left_alone.py
"""

from __future__ import annotations

import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# The things that must not be in a script.
#
# The data folder of the browser is where the owner's sessions, their
# extensions and their settings live. The profile inside it is one
# profile of that browser, and handing it to a browser as if it were
# the whole data folder is what destroyed them.
OWNER_PROFILE_MARKERS = (
    "Application Support/Google/Chrome/Default",
    "Application Support/Google/Chrome/",
    r"Chrome\\\\Default",
)

# The path of one machine inside a script fails on every other machine,
# and it fails in a way that looks like the thing is missing.
ONE_MACHINE_PATH = re.compile(r"/Users/[A-Za-z0-9._-]+/")

# The scripts that run the tests.
SCRIPTS = [
    ROOT / "scripts" / "bilibili_real_dub_test.mjs",
    ROOT / "scripts" / "export_dub_audio.mjs",
    ROOT / "scripts" / "sync_extension.sh",
    ROOT / "scripts" / "deploy-and-show.py",
]


def fail(message: str, problems: list[str]) -> None:
    problems.append(message)


def main() -> int:
    problems: list[str] = []

    for path in SCRIPTS:
        if not path.exists():
            continue
        text = path.read_text(encoding="utf-8", errors="replace")
        name = path.relative_to(ROOT)

        for marker in OWNER_PROFILE_MARKERS:
            if marker in text:
                fail(f"{name}: it names where the owner's browser keeps things ({marker})", problems)

        if ONE_MACHINE_PATH.search(text):
            found = ONE_MACHINE_PATH.search(text)
            fail(f"{name}: it carries the path of one machine ({found.group(0)})", problems)

        # A script that runs the browser of the owner has to say so
        # plainly, and the way to say it is to use a folder of its own.
        if path.suffix == ".mjs" and "launchPersistentContext" in text:
            if "mkdtempSync" not in text:
                fail(f"{name}: it starts a browser without making a folder of its own", problems)

    if problems:
        print("The owner's things are not left alone:")
        for problem in problems:
            print(f"  - {problem}")
        return 1

    print("The owner's things are left alone.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
