#!/usr/bin/env python3
"""Say whether the running code is the code on the disk.

A change that is on the disk but not in the running process looks
exactly like a change that does not work, and the two send the search in
opposite directions. The answer should be read, not guessed.

The server says which commit it is running. This says which commit is on
the disk and whether they are the same.

    python scripts/check_running_code.py https://voice.lingzixv.site

    the server is running 556d23d
    the disk has           314a937
    they are not the same — the change is on the disk but not in the server

Needs nothing but the standard library.
"""
from __future__ import annotations

import json
import subprocess
import sys
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent


def commit_on_disk() -> str:
    """The commit that is on the disk of this checkout."""
    try:
        result = subprocess.run(
            ["git", "-C", str(REPO), "rev-parse", "--short", "HEAD"],
            capture_output=True,
            timeout=30,
        )
        if result.returncode == 0 and result.stdout.decode("utf-8", errors="replace").strip():
            return result.stdout.decode("utf-8", errors="replace").strip()
    except Exception:  # noqa: BLE001 - the answer is a convenience, not a necessity
        pass
    return ""


def code_changed_between(first: str, second: str) -> bool:
    """Whether the code changed between two commits, or in the working tree.

    A commit that only touches the documents does not have to be put on
    the server: the server runs the code, not the words about the code.

    So this asks whether anything that the server runs is different. A
    check that says "restart the server" after a commit that only moved
    a paragraph is crying wolf, and a check that cries wolf is worse
    than no check.

    The working tree counts too, because a change that is on the disk
    and not committed is on the disk.
    """
    if not first or not second:
        return True
    # Only the thing the server runs. The scripts and the extension are
    # on the disk, but the server is not running them, so a change in
    # them does not mean the server has to be put on again.
    paths = ["gateway/"]
    try:
        # Between the two commits.
        result = subprocess.run(
            ["git", "-C", str(REPO), "diff", "--name-only", first, second, "--", *paths],
            capture_output=True,
            timeout=60,
        )
        if result.returncode != 0:
            return True
        if result.stdout.decode("utf-8", errors="replace").strip():
            return True
        # And what is not committed yet.
        result = subprocess.run(
            ["git", "-C", str(REPO), "status", "--porcelain", "--", *paths],
            capture_output=True,
            timeout=60,
        )
        if result.returncode != 0:
            return True
        return bool(result.stdout.decode("utf-8", errors="replace").strip())
    except Exception:  # noqa: BLE001 - the answer is a convenience, not a necessity
        return True


def running_commit(url: str) -> str:
    """The commit the server says it is running."""
    base = url.rstrip("/")
    if not base.endswith("/health"):
        base = f"{base}/health"
    try:
        # The server turns away a request that does not say what it is,
        # the same way a browser does not send a user agent.
        request = urllib.request.Request(base, headers={"User-Agent": "Mozilla/5.0"})
        with urllib.request.urlopen(request, timeout=20) as response:
            body = json.loads(response.read().decode("utf-8", errors="replace"))
        return str(body.get("commit") or "")
    except Exception as err:  # noqa: BLE001 - the answer is a convenience, not a necessity
        print(f"the server did not answer: {err}")
        return ""


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print(__doc__)
        return 2
    url = argv[1]

    running = running_commit(url)
    on_disk = commit_on_disk()
    if not running:
        print("The server did not say which commit it is running.")
        return 1

    print(f"the server is running {running}")
    if on_disk:
        print(f"the disk has           {on_disk}")
    if on_disk and running != on_disk:
        if code_changed_between(running, on_disk):
            print("they are not the same — the change is on the disk but not in the server")
            return 1
        # The commits are different but nothing the server runs is, so
        # there is nothing to put on it.
        print("the commits are different but no code is — the server does not need to be put on again")
        print("they are the same as far as what runs")
        return 0
    print("they are the same")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
