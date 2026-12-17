"""One command that runs everything, and says what each part was.

There were twenty-one tests in scripts/ that nothing had ever run. The
numbers that were being quoted every day — a hundred and twenty-one for
the gateway, thirteen for the faults — did not include them, and
nothing said so.

So this runs all of it, one part after another, and says how many each
part had and how many failed. A number on its own does not say what was
run; a number with the name of the part next to it does.

    python scripts/run-every-check.py
"""

from __future__ import annotations

import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# The parts, in the order they are run. Each one is a name, a folder to
# run pytest in, and where the python is.
THE_PARTS = (
    ("the gateway", ["gateway/test_gateway.py"]),
    ("the scripts", sorted(
        f"scripts/{p.name}" for p in (ROOT / "scripts").glob("test_*.py")
    )),
)


def the_environment() -> dict:
    """What the tests need to be able to import the gateway."""
    env = dict(os.environ)
    env.setdefault("CACHE_DIR", str(ROOT / "gateway" / "testdata" / "cache"))
    env.setdefault("VOICES_DIR", str(ROOT / "gateway" / "testdata" / "voices"))
    env.setdefault("EMOTIONS_DIR", str(ROOT / "models" / "emotions"))
    env.setdefault("FUNASR_CACHE", str(ROOT / "models" / "hf"))
    env.setdefault("TRANSLATE_API_KEY", "test")
    env.setdefault("TRANSLATE_BASE_URL", "https://api.minimaxi.com/v1")
    env.setdefault("PYTHONIOENCODING", "utf-8")
    return env


def run_pytest(files: list, env: dict) -> tuple:
    """Run the tests. Returns how many passed, how many failed.

    The files are named and not the folders, because pytest cannot walk
    the gateway folder on this machine: there is a leftover directory in
    it from the 08-12 that cannot be read, and pytest tries to read it
    before it collects anything. Asking for the folder fails before a
    single test runs. Asking for the files works.
    """
    done = subprocess.run(
        [sys.executable, "-m", "pytest", *files, "-q",
         "--no-header", "-p", "no:cacheprovider"],
        cwd=str(ROOT), env=env, capture_output=True, timeout=1800,
    )
    out = done.stdout.decode("utf-8", "replace") + done.stderr.decode("utf-8", "replace")
    passed, failed = _counts(out)
    if done.returncode != 0 and not failed:
        # pytest did not come out whole but no test failed: something
        # else went wrong, and saying "nothing failed" would be a lie.
        failed = 1
        out += "\n  pytest exited with " + str(done.returncode) + \
            " and no test failed, so something else went wrong.\n"
    return passed, failed, out


def _counts(out: str) -> tuple[int, int]:
    """The counts out of the last line pytest prints.

    That line reads like "12 passed, 2 failed, 6 warnings in 3.4s", so
    the number in front of the word is the count of it.
    """
    passed = failed = 0
    for line in reversed(out.splitlines()):
        if " passed" not in line and " failed" not in line and " error" not in line:
            continue
        words = line.replace(",", " ").split()
        for i, word in enumerate(words):
            if not word.isdigit() or i + 1 >= len(words):
                continue
            after = words[i + 1]
            if after.startswith("passed"):
                passed = int(word)
            elif after.startswith("failed") or after.startswith("error"):
                failed += int(word)
        if passed or failed:
            return passed, failed
    return passed, failed


def main() -> int:
    env = the_environment()
    print("Everything, one part after another.")
    print()

    broken = 0
    for name, files in THE_PARTS:
        if not files:
            print(f"  {name}: there are no test files there")
            broken += 1
            continue
        passed, failed, out = run_pytest(files, env)
        print(f"  {name}: {passed} passed, {failed} failed")
        if failed:
            broken += 1
            for line in out.splitlines():
                if "FAILED" in line:
                    print(f"    {line.strip()}")

    # And whether the published extension is the one in the repository.
    # It was not, for a long time, and nobody said so.
    print()
    checker = ROOT / "scripts" / "check_the_release_is_current.py"
    if checker.exists():
        done = subprocess.run(
            [sys.executable, str(checker)],
            cwd=str(ROOT), env=env, capture_output=True, timeout=600,
        )
        out = done.stdout.decode("utf-8", "replace")
        behind = "0"
        for line in out.splitlines():
            if "behind:" in line:
                behind = line.split("behind:")[1].strip().split()[0]
        print(f"  the published extension: {behind} files behind")
        if done.returncode != 0:
            broken += 1
            print("    it is not the one that is in the repository")
            for line in out.splitlines():
                if "not in it at all" in line or "say something different" in line:
                    print(f"    {line.strip()}")

    # And the live one: the extension against the real gateway, with
    # real speech. It was skipped, and a skipped test is a test that
    # nobody knows anything about.
    print()
    live = ROOT / "scripts" / "run-the-live-extension-test.py"
    if live.exists():
        done = subprocess.run(
            [sys.executable, str(live)],
            cwd=str(ROOT), env=env, capture_output=True, timeout=2400,
        )
        out = done.stdout.decode("utf-8", "replace")
        # The count is read out of the other script's words and then
        # written in this script's own sentence, for the same reason as
        # the faults below.
        live_number = None
        live_failed = False
        for line in out.splitlines():
            if "Tests" in line and ("passed" in line or "failed" in line):
                for word in line.replace(",", " ").split():
                    if word.isdigit():
                        live_number = int(word)
                live_failed = "failed" in line
                break
        if live_number is not None:
            if live_failed:
                broken += 1
                print(f"  the live extension test: {live_number} of them failed")
            else:
                print(f"  the live extension test: {live_number} passed")
        else:
            broken += 1
            print("  the live extension test: it did not say")
        if done.returncode != 0:
            broken += 1
            for line in out.splitlines()[-6:]:
                print(f"    {line.rstrip()}")

    # And the fault injection: the one that says whether the tests
    # would notice a broken gateway.
    print()
    checker = ROOT / "scripts" / "check-tests-catch-faults.py"
    if checker.exists():
        done = subprocess.run(
            [sys.executable, str(checker)],
            cwd=str(ROOT), env=env, capture_output=True, timeout=3600,
        )
        out = done.stdout.decode("utf-8", "replace")
        # The number is read out of the other script's words, and then
        # written in this script's own sentence. Carrying the other
        # script's line over as it is means the terminal decides what it
        # looks like, and a terminal has been seen to swallow parts of a
        # line — so the line that said "All 13 were noticed" came out as
        # "All 13 were." on one of them.
        #
        # A number that is read and then written here is a number this
        # script stands behind.
        faults = None
        for line in out.splitlines():
            if "noticed" in line and "All" in line:
                for word in line.replace(",", " ").split():
                    if word.isdigit():
                        faults = int(word)
                        break
            if faults is not None:
                break
        if faults is not None:
            print(f"  the faults: {faults} of them were noticed")
        else:
            broken += 1
            print("  the faults: it did not say that all of them were noticed")
            for line in out.splitlines()[-8:]:
                print(f"    {line.rstrip()}")

    # And every other check that is a script and not a test.
    #
    # This is here because a check was written on the 2025-12-16, put in
    # the folder pytest runs in, and never ran: pytest collected it and
    # found no test functions in it. It looked like it was being run,
    # because its name was in the list. A check that is written and never
    # run is worse than no check, because people believe it is there.
    #
    # So every file in scripts/ that is named check_* and is not one of
    # the ones above is run here, by finding it rather than by naming it.
    # A new check does not have to be added to a list to be run.
    already_run = {
        "check_the_release_is_current.py",
        "check-tests-catch-faults.py",
    }
    # And the ones that are tools rather than checks: they do a thing to
    # something that is named on the command line, or they need something
    # that is not on this machine. Running them without those makes them
    # say they failed, and a check that cries wolf is worse than no
    # check — so they are named here and left out.
    #
    # They are left out on purpose, and each one says why:
    not_a_check = {
        "check_dub_audio.py": "it works on a file that is named on the command line",
        "check_simplified.py": "it needs OpenCC, which is not installed here",
        "check_speech_says_it_right.py": "it needs GATEWAY_TOKEN and a file to look at",
        "check_the_prompt_cache.py": (
            "it asks the provider eight times, and this command runs every day"
        ),
    }
    # And the ones that need to be told where to look.
    #
    # The running-code check was run without an address, so it printed
    # its own help and left with a non-zero code. That is not the same
    # as failing, and it is not the same as having run either — it is
    # the third thing, and nothing said so.
    with_an_address = {
        "check_running_code.py": "http://192.168.31.188:8000",
    }
    print()
    others = sorted(
        p for p in (ROOT / "scripts").glob("check_*.py")
        if p.name not in already_run and p.name not in not_a_check
    )
    if others:
        for checker in others:
            address = with_an_address.get(checker.name)
            command = [sys.executable, str(checker)]
            if address:
                command.append(address)
            done = subprocess.run(
                command,
                cwd=str(ROOT), env=env, capture_output=True, timeout=1800,
            )
            name = checker.stem
            if done.returncode == 0:
                print(f"  {name}: it passed")
            else:
                broken += 1
                print(f"  {name}: it did not pass")
                out = done.stdout.decode("utf-8", "replace")
                for line in (out + done.stderr.decode("utf-8", "replace")).splitlines()[-6:]:
                    print(f"    {line.rstrip()}")
    else:
        print("  the other checks: there are none")

    if not_a_check:
        print()
        print("  the ones that are tools and not checks, left out on purpose:")
        for name, why in sorted(not_a_check.items()):
            if (ROOT / "scripts" / name).exists():
                print(f"    {name}: {why}")
            else:
                # The file is not there. It could have been removed, and
                # then this list says nothing about it — and a thing that
                # is not there and a thing that was never there look the
                # same from the outside.
                print(
                    f"    {name}: it is named here as a tool and not a check, "
                    f"but there is no such file here. Either it was removed "
                    f"or the name is wrong."
                )

    print()
    if broken:
        print(f"  {broken} part(s) did not come out whole.")
        return 1
    print("  Everything came out whole.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
