"""The scripts have to work from a clone, not only from here.

Everything was tested in this machine's checkout, and a fresh clone is
what a person setting a machine up gets. The scripts say which paths
they use, and a script that has this machine's folder written into it
does not know it is in a clone.

So the rule is put in one place and used twice: once on the scripts as
they are, and once on a script that has been broken on purpose. A rule
that does not notice a broken script is not a rule that catches one.

It lives in its own file because it is about the scripts and not about
the gateway, and because a rule that is checked has to be somewhere it
is not wiped by accident.
"""

import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent

# The scripts that only read, and that need nothing but the standard
# library. The one that deploys stops the gateway, and that is not
# something a test does.
THE_ONES = (
    "what-is-running-here.py",
    "check_running_code.py",
    "keep-the-gateway-up.py",
)


def folder_is_worked_out(text: str, repo: Path) -> bool:
    """Does the script work out its folder from where it is?

    The folder has to come from the place the script is, and not be
    written down, or a clone does not know it is in a clone.
    """
    if not re.search(r"=\s*Path\(__file__\)\.resolve\(\)\.parent\.parent", text):
        return False
    if str(repo) in text:
        return False
    return True


def check_the_rule_notices_a_broken_script(repo: Path, clone: Path) -> None:
    """The rule has to notice a script that has this machine in it.

    Without this, the test above could pass for the wrong reason: a
    rule that never says no passes on every script.

    There are two ways for a script to be wrong about where it is, and
    both have to be noticed:

      one: the folder is not worked out from where the script is, so a
           clone does not know it is in a clone
      two: this machine's folder is written into it, so it always talks
           about this machine
    """
    good = (clone / "scripts" / THE_ONES[0]).read_text(encoding="utf-8")
    assert folder_is_worked_out(good, repo), (
        "the rule says a good script is broken, so it cannot be used"
    )

    # One: the folder is written down.
    one = good.replace(
        "ROOT = Path(__file__).resolve().parent.parent",
        'ROOT = Path("D:/somewhere/else")',
    )
    assert one != good, "the first break did not take, so nothing was checked"
    assert not folder_is_worked_out(one, repo), (
        "the rule does not notice a script whose folder is written down, "
        "so a test built on it cannot catch one"
    )

    # Two: this machine's folder is in it.
    two = good + "\n# " + str(repo) + "\n"
    assert not folder_is_worked_out(two, repo), (
        "the rule does not notice a script that has this machine's folder "
        "written into it, so a test built on it cannot catch one"
    )


def test_the_scripts_work_out_their_own_folder() -> None:
    """Every script that only reads has to work out its own folder."""
    for name in THE_ONES:
        script = REPO / "scripts" / name
        assert script.exists(), f"{name} is not there"
        text = script.read_text(encoding="utf-8")
        assert folder_is_worked_out(text, REPO), (
            f"{name} does not work out its own folder from where it is, "
            f"so it does not know it is in a clone"
        )


def test_the_scripts_are_there_in_a_clone() -> None:
    """A clone has the scripts, and the rule is noticed when one is broken."""
    work = Path(tempfile.mkdtemp(prefix="vdg-clone-"))
    try:
        clone = work / "clone"
        done = subprocess.run(
            ["git", "clone", "--quiet", str(REPO), str(clone)],
            capture_output=True, timeout=300,
        )
        assert done.returncode == 0, (
            f"the clone did not happen: {done.stderr.decode('utf-8', 'replace')[-400:]}"
        )
        for name in THE_ONES:
            assert (clone / "scripts" / name).exists(), f"{name} is not in the clone"

        # The rule, used on the clone.
        for name in THE_ONES:
            text = (clone / "scripts" / name).read_text(encoding="utf-8")
            assert folder_is_worked_out(text, REPO), (
                f"{name} in the clone does not work out its own folder"
            )

        # And the rule, checked.
        check_the_rule_notices_a_broken_script(REPO, clone)
    finally:
        shutil.rmtree(work, ignore_errors=True)


def test_the_watchdog_can_look_without_starting_anything() -> None:
    """The watchdog must be able to look and not start anything.

    It is the thing that keeps the two services alive, so it has to be
    able to say "they are not answering" without answering that
    question itself.
    """
    work = Path(tempfile.mkdtemp(prefix="vdg-clone-"))
    try:
        clone = work / "clone"
        done = subprocess.run(
            ["git", "clone", "--quiet", str(REPO), str(clone)],
            capture_output=True, timeout=300,
        )
        assert done.returncode == 0, "the clone did not happen"

        out = subprocess.run(
            [sys.executable, str(clone / "scripts" / "keep-the-gateway-up.py"),
             "--once", "--check-only",
             "--gateway", "http://127.0.0.1:8000/health",
             "--asr", "http://127.0.0.1:8010/health"],
            capture_output=True, timeout=180, cwd=str(clone),
        )
        assert out.returncode == 0, (
            f"the watchdog fell over in the clone: "
            f"{out.stderr.decode('utf-8', 'replace')[-500:]}"
        )
        assert b"Traceback" not in out.stderr, (
            "the watchdog fell over in the clone"
        )
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    failures = 0
    for name, func in sorted(globals().items()):
        if name.startswith("test_") and callable(func):
            try:
                func()
                print(f"  OK    {name}")
            except AssertionError as err:
                failures += 1
                print(f"  FAIL  {name}: {err}")
    print()
    print(f"  {failures} failed." if failures else "  All passed.")
    raise SystemExit(1 if failures else 0)
