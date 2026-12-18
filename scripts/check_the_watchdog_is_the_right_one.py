"""Is the watchdog that is running the one from this repository?

The watchdog on this machine was started on the 2025-12-16, before the
--pause-file flag was added to it. It was answering every minute and the
log said so, and it was not the copy that knew about the marker that
says a deployment is going on. On the evening of the 2025-12-16 the log
said that this was a real gap and that it was going to restart the
watchdog with the new one — and the restart did not happen. It was
found two days later, by looking at the processes rather than at the
log.

So this looks at what is running now, and says whether it is running
the script in this repository, and whether it is running it the way
this repository says to run it.

    python scripts/check_the_watchdog_is_the_right_one.py
"""

from __future__ import annotations

import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SCRIPT = ROOT / "scripts" / "keep-the-gateway-up.py"

# The command line of a running watchdog. The whole line is looked at,
# because the word "keep-the-gateway-up" also appears in the command
# lines of the commands that look for it — and that is how six
# processes answered once, when three of them were the looking.
RUNNING = re.compile(r"keep-the-gateway-up\.py")


def the_processes() -> list[tuple[int, str]]:
    """The running watchdogs: python processes, and their whole line."""
    if sys.platform != "win32":
        return []
    done = subprocess.run(
        [
            "powershell",
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "Get-CimInstance Win32_Process | Where-Object { $_.Name -match "
            "'python' -and $_.CommandLine -match 'keep-the-gateway-up' } | "
            "ForEach-Object { \"$($_.ProcessId)`t$($_.CommandLine)\" }",
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",,
        timeout=120,
    )
    found = []
    for line in done.stdout.splitlines():
        if RUNNING.search(line) and "\t" in line:
            pid, _, command = line.partition("\t")
            try:
                found.append((int(pid.strip()), command.strip()))
            except ValueError:
                continue
    return found


def main() -> int:
    problems: list[str] = []

    running = the_processes()
    if not running:
        print("  there is no watchdog running on this machine.")
        print("  and that is not a failure: it may not be wanted here.")
        return 0

    print(f"  {len(running)} running watchdog process(es)")
    for pid, command in running:
        # It has to be running the script in this repository. A copy
        # from somewhere else would be running something else.
        if str(ROOT).lower() not in command.lower():
            problems.append(
                f"pid {pid}: it is not running the script in this repository, "
                f"so it is running something else: {command[:120]}"
            )
            continue
        # And it has to be the one this repository says to run: the
        # loop, every sixty seconds, and the pause file that says a
        # deployment is going on.
        missing = []
        if "--loop" not in command:
            missing.append("--loop")
        if "--pause-file" not in command:
            missing.append("--pause-file")
        if missing:
            problems.append(
                f"pid {pid}: it is running without {', '.join(missing)}, and "
                f"the way this repository runs it has them. So it is an old "
                f"copy, and it does not know what the script knows."
            )
        else:
            print(f"    pid {pid}: it is running the one from this repository")

    if problems:
        print(f"  {len(problems)} of them are not the one that was meant to be there:")
        for one in problems:
            print(f"    {one}")
        return 1
    print("  and the one that is running is the one from this repository.")
    return 0


def test_the_watchdog_is_the_right_one() -> None:
    """So that this file is a test and not a script that nobody runs."""
    assert main() == 0, "the watchdog that is running is not the right one"


if __name__ == "__main__":
    raise SystemExit(main())
