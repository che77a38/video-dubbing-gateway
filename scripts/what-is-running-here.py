#!/usr/bin/env python3
"""
Say what is running on this machine, in one place.

The other side of this project is on another machine, and the two of
them share a repository but not a computer. Everything that changed
today changed what this machine does, and the other side cannot see
any of it except through the addresses below.

This prints the answers that matter, read from the running services and
not from memory:

    python scripts/what-is-running-here.py

It needs nothing but the standard library.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def get_json(address: str, timeout: float = 20.0):
    try:
        with urllib.request.urlopen(address, timeout=timeout) as response:
            return json.loads(response.read().decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as exc:
        return {"__error__": f"the server answered {exc.code}"}
    except Exception as exc:  # noqa: BLE001 - a report is the point
        return {"__error__": str(exc)}


def say(text: str = "") -> None:
    print(text, flush=True)


def commit_on_disk() -> str:
    try:
        done = subprocess.run(
            ["git", "-C", str(ROOT), "rev-parse", "--short", "HEAD"],
            capture_output=True, timeout=30,
        )
        if done.returncode == 0:
            return done.stdout.decode("utf-8", errors="replace").strip()
    except (FileNotFoundError, subprocess.TimeoutExpired):
        pass
    return "?"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--public", default="https://voice.lingzixv.site")
    parser.add_argument("--lan", default="http://192.168.31.188:8000")
    args = parser.parse_args()

    say("== the gateway on this machine ==")
    health = get_json(f"{args.lan}/health")
    if "__error__" in health:
        say(f"    it did not answer: {health['__error__']}")
        return 1
    say(f"    the code that is running : {health.get('commit', '?')}")
    say(f"    the code on the disk     : {commit_on_disk()}")
    say(f"    the address to use       : {health.get('preferred_base') or health.get('preferred_base_url') or '(not said)'}")
    say(f"    the addresses that work  : {', '.join(health.get('reachable_at') or []) or '(none said)'}")
    say(f"    the provider             : {health.get('translate', {}).get('status', '?')}")
    say(f"    the plan is exhausted    : {health.get('usage', {}).get('plan_exhausted', '?')}")
    cache = health.get("cache_hits"), health.get("cache_misses"), health.get("cache_not_applicable")
    say(f"    the cache                : {cache[0]} hit, {cache[1]} miss, {cache[2]} not applicable")

    say()
    say("== the public address ==")
    public = get_json(f"{args.public}/health")
    if "__error__" in public:
        say(f"    it did not answer: {public['__error__']}")
    else:
        say(f"    the code that is running there : {public.get('commit', '?')}")
        say(f"    the same as this machine       : {public.get('commit') == health.get('commit')}")

    say()
    say("== the recogniser ==")
    asr = get_json("http://192.168.31.188:8010/health")
    if "__error__" in asr:
        say(f"    it did not answer: {asr['__error__']}")
    else:
        say("    it is answering")

    say()
    say("== the thing that started it ==")
    say("    the gateway is started by hand, not as a service.")
    say("    A process started that way lives only as long as the session")
    say("    that started it. To make it survive the machine, see")
    say("    docs/WINDOWS-SERVICE.md")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
