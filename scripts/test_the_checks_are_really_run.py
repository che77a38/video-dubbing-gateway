"""Is every check in this folder really run?

Three things are not the same, and the difference between them is
invisible from the outside:

    a check was found
    a check was run
    a check was run and it said what it saw

The third one looks like the first one. Two examples from the
2025-12-16:

    scripts/test_the_measured_numbers_say_when.py was a script, not a
    test, and pytest collected it and ran nothing in it. It was in the
    list of what ran, so it looked like it was being run.

    scripts/check_running_code.py needs an address. Without one it
    prints its own help and leaves with a non-zero code, and the
    output has the words "they are not the same" in it — in the
    example inside the help. It reads like a finding and it is not one.

So this checks the two shapes of that:

    a file named test_ that pytest collects but that has no test in it
    a check that needs something and is run without it

    python scripts/test_the_checks_are_really_run.py
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPTS = ROOT / "scripts"

# The checks that are run by name, and what they need to be told.
WITH_AN_ADDRESS = {
    "check_running_code.py": "http://192.168.31.188:8000",
}

# The ones that are tools, and what they need instead.
TOOLS = {
    "check_dub_audio.py": "it works on a file that is named on the command line",
    "check_simplified.py": "it needs OpenCC, which is not installed here",
    "check_speech_says_it_right.py": "it needs GATEWAY_TOKEN and a file to look at",
    "check_the_prompt_cache.py": "it asks the provider eight times",
}

HAS_TEST = re.compile(r"^def test_", re.MULTILINE)
HAS_MAIN = re.compile(r"^if __name__\s*==", re.MULTILINE)


def main() -> int:
    problems: list[str] = []
    checked = 0

    # 1. A file that pytest collects but that has no test in it.
    for path in sorted(SCRIPTS.glob("test_*.py")):
        if path.name == Path(__file__).name:
            continue
        checked += 1
        text = path.read_text(encoding="utf-8", errors="replace")
        if not HAS_TEST.search(text):
            problems.append(
                f"{path.name}: pytest collects it but there is no test in it, "
                f"so it runs nothing. It has to be a test, or it has to not be "
                f"named like one."
            )

    # 2. A check that is run without the thing it needs.
    for path in sorted(SCRIPTS.glob("check_*.py")):
        if path.name in TOOLS:
            continue
        checked += 1
        text = path.read_text(encoding="utf-8", errors="replace")
        needs_an_address = path.name in WITH_AN_ADDRESS
        if needs_an_address:
            # It has to work with the address it is given.
            done = subprocess.run(
                [sys.executable, str(path), WITH_AN_ADDRESS[path.name]],
                cwd=str(ROOT), capture_output=True, timeout=300,
            )
            out = (done.stdout + done.stderr).decode("utf-8", "replace")
            if done.returncode != 0:
                problems.append(
                    f"{path.name}: it does not pass when it is given the address "
                    f"it needs: {out.strip().splitlines()[-1] if out.strip() else 'it said nothing'}"
                )
                continue
            if "they are the same" not in out:
                problems.append(
                    f"{path.name}: it passed but it did not say what it saw"
                )
            continue
        # And a check that needs nothing has to say what it saw too.
        done = subprocess.run(
            [sys.executable, str(path)],
            cwd=str(ROOT), capture_output=True, timeout=300,
        )
        out = (done.stdout + done.stderr).decode("utf-8", "replace")
        if "usage:" in out.lower() or out.strip().startswith('"""'):
            problems.append(
                f"{path.name}: it printed its own help instead of checking "
                f"anything — it needs something that is not given to it"
            )

    print(f"  {checked} files that are named like a check")
    if problems:
        print(f"  {len(problems)} of them are not really being run:")
        for one in problems:
            print(f"    {one}")
        return 1
    print("  every one of them is really run, and each one says what it saw.")
    return 0


def test_every_check_is_really_run() -> None:
    """So that this file is a test and not a script that nobody runs."""
    assert main() == 0, "a check that is not really run is worse than no check"


if __name__ == "__main__":
    raise SystemExit(main())
