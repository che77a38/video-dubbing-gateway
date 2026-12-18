"""Check that the size rule really catches a page that is too long.

This is a check that has been in the repository since the 2025-12-17 and
it has never been tried: the rule about a page going past the limit, and
the top of it saying where the rest is.

And a check that has never been tried is a belief.

So this makes a page that is too long, in a folder of its own, and
runs the check against that folder. And it does it by moving the
check's own folder for the length of the test, because the check
looks at the documents folder and that is where the pages live.

    python scripts/test_the_size_rule_catches_a_long_page.py
"""

from __future__ import annotations

import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
SCRIPTS = HERE
DOCS = HERE.parent / "docs"

# The check that has the rule in it.
THE_CHECK = SCRIPTS / "test_the_days_pages_have_the_shape_they_should_have.py"


def run_against(folder: Path) -> tuple[int, str]:
    """Run the check with the documents folder pointed at this one."""
    code = (
        "import sys, pathlib;"
        f"sys.path.insert(0, {str(SCRIPTS)!r});"
        f"import test_the_days_pages_have_the_shape_they_should_have as m;"
        f"m.DOCS = pathlib.Path({str(folder)!r});"
        "raise SystemExit(m.main())"
    )
    done = subprocess.run(
        [sys.executable, "-c", code],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        timeout=300,
    )
    return done.returncode, (done.stdout or "") + (done.stderr or "")


def main() -> int:
    problems: list[str] = []

    # A page that is too long and whose top says where the rest is.
    with tempfile.TemporaryDirectory() as temporary:
        folder = Path(temporary)
        long_page = folder / "WHAT-CHANGED-ON-2026-01-01.md"
        body = "\n".join(f"line {number}" for number in range(1, 760))
        long_page.write_text(
            "# What changed on 2026-01-01\n\n"
            "**The rest is in another page.**\n\n" + body + "\n",
            encoding="utf-8",
        )
        code, out = run_against(folder)
        if code != 0:
            problems.append(
                "a page that is past the limit and whose top says where the "
                f"rest is was reported as a problem:\n{out}"
            )

        # The same page without the line at the top. That one has to be
        # reported.
        long_page.write_text(
            "# What changed on 2026-01-01\n\n" + body + "\n", encoding="utf-8"
        )
        code, out = run_against(folder)
        if code == 0:
            problems.append(
                "a page that is past the limit and whose top does not say "
                "where the rest is was not reported:\n" + out
            )
        elif "does not say where the rest is" not in out:
            problems.append(
                "a page that is past the limit was reported, but not in a way "
                f"that says what is wrong:\n{out}"
            )

    print("  the rule about a page being too long, tried on a page of its own")
    if problems:
        print(f"  {len(problems)} of them are not right:")
        for one in problems:
            print(f"    {one}")
        return 1
    print("  a page that is past the limit and says where the rest is: it passes")
    print("  a page that is past the limit and does not say: it is reported")
    return 0


def test_the_size_rule_catches_a_long_page() -> None:
    """So that this file is a test and not a script that nobody runs."""
    assert main() == 0, "the rule about a page being too long was not tried"


if __name__ == "__main__":
    raise SystemExit(main())
