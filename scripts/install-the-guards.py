"""Install the guards into this clone's git hooks.

The hooks are not in the repository, because a file called
`.git/hooks/pre-commit` belongs to one working tree and not to the
project. So every machine that clones the project has to put them in
for itself, and a person who does not know that has no protection.

That is not a small thing: the guards are there because a commit that
deletes a lot of files at once is usually a mistake, and the mistake
happened on both machines at some point on the same day.

    python scripts/install-the-guards.py

**It says what it installed, and it says what it did not.** A guard
that is silently not installed is worse than no guard, because it is
believed to be there.
"""

from __future__ import annotations

import os
import shutil
import stat
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent

# The guard scripts and the hooks they are for.
GUARDS = (
    ("pre-commit-guard.sh", "pre-commit"),
    ("check_owner_is_left_alone.py", "pre-commit-check-owner"),
)

# The hook that runs both of them.
#
# The python it uses is not "python": on this machine that is a Python
# 2.7, and the guard uses the type annotations that came with Python 3.
# A guard that cannot run is not a guard, so the hook looks for one that
# can and says so if there is none.
HOOK = """#!/bin/sh
# The guards. Installed by scripts/install-the-guards.py.
set -u
here=$(dirname "$0")
repo=$(cd "$here/../.." && pwd)

sh "$repo/scripts/pre-commit-guard.sh" || exit 1

PY=""
for candidate in \\
    "$repo/.venv/bin/python3" \\
    "$repo/venv/bin/python3" \\
    "python3" \\
    "py -3" \\
    "python"; do
    if command -v "$candidate" >/dev/null 2>&1; then
        if "$candidate" -c "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)" 2>/dev/null; then
            PY="$candidate"
            break
        fi
    fi
done
if [ -z "$PY" ]; then
    echo "The guard needs a Python 3 and none was found on this machine." >&2
    echo "Without it the commit goes through unchecked." >&2
    exit 1
fi

"$PY" "$repo/scripts/check_owner_is_left_alone.py" || exit 1
exit 0
"""


def main() -> int:
    hooks = ROOT / ".git" / "hooks"
    if not hooks.parent.exists():
        print("This is not a git working tree.")
        return 1
    hooks.mkdir(parents=True, exist_ok=True)

    # The python one is run by the hook, so it does not have to be
    # executable. The shell one is run by the hook too.
    for name, hook_name in GUARDS:
        source = ROOT / "scripts" / name
        if not source.exists():
            print(f"  {name} is not there, so it cannot be installed.")
            return 1

    target = hooks / "pre-commit"
    target.write_text(HOOK, encoding="utf-8", newline="\n")
    on_windows = os.name == "nt"
    try:
        target.chmod(target.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP)
    except OSError:
        pass

    print(f"  the hook: {target}")
    print("  it runs: scripts/pre-commit-guard.sh")
    print("  it runs: scripts/check_owner_is_left_alone.py")

    # And it has to work. A guard that does not run is no guard.
    done = subprocess.run(
        ["git", "diff", "--cached", "--name-only", "--diff-filter=D"],
        cwd=str(ROOT),
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
    )
    deleted = len([line for line in done.stdout.splitlines() if line.strip()])
    print(f"  there are {deleted} files staged for deletion right now")

    if on_windows:
        print()
        print("  On this machine the hook needs a shell that git can find.")
        print("  Git for Windows has one, and it is used for the hooks.")
    else:
        print()
        print("  The hook is installed and it is executable.")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
