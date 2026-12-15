#!/usr/bin/env python3
"""
Keep the gateway and the ASR service running.

The gateway is started by a script, and a process started that way lives
only as long as the session that started it. When that session ends the
gateway is gone, and the tunnel on the other side keeps reporting a
failure that looks like a broken gateway.

This checks whether the two are answering, and starts the one that is
not. A check that is answered by "the model is still loading" would
restart a healthy gateway, so a service that has just been started is
given time to answer before it is counted as down.

    python scripts/keep-the-gateway-up.py            # run once
    python scripts/keep-the-gateway-up.py --loop     # keep checking
    python scripts/keep-the-gateway-up.py --once     # check and report

It needs nothing but the standard library, and it does not need to be
an administrator: it starts the same scripts that are used by hand.
"""

from __future__ import annotations

import argparse
import os
import platform
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
IS_WINDOWS = platform.system() == "Windows"

# The models take a while to load, so a service that has just been
# started is not counted as down until it has had this long to answer.
GRACE_SECONDS = 90

# How long to wait for an answer before the service is counted as down.
TIMEOUT_SECONDS = 8


def say(text: str = "") -> None:
    print(text, flush=True)


def health_code(address: str, timeout: float = TIMEOUT_SECONDS) -> str:
    """The status of the health of a service, or 000 when it did not answer."""
    try:
        with urllib.request.urlopen(address, timeout=timeout) as response:
            return str(response.status)
    except urllib.error.HTTPError as exc:
        return str(exc.code)
    except Exception:
        return "000"


def run(cmd: list[str], timeout: int = 120) -> tuple[int, str]:
    """Run a program and return its output, both streams together."""
    try:
        done = subprocess.run(cmd, cwd=str(ROOT), capture_output=True, timeout=timeout)
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return 1, ""
    out = (done.stdout or b"") + (done.stderr or b"")
    return done.returncode, out.decode("utf-8", errors="replace")


def start_the_gateway() -> None:
    say("    starting the gateway")
    if IS_WINDOWS:
        run([
            "powershell", "-ExecutionPolicy", "Bypass", "-File",
            str(ROOT / "scripts" / "run-native.ps1"), "-Background",
        ], timeout=180)
        return
    log = ROOT / "gateway-native.log"
    err = ROOT / "gateway-native.err.log"
    env = dict(os.environ)
    env.setdefault("CACHE_DIR", str(ROOT / "gateway" / "testdata" / "cache"))
    env.setdefault("PYTHONIOENCODING", "utf-8")
    with open(log, "ab") as out, open(err, "ab") as errors:
        subprocess.Popen(
            [sys.executable, str(ROOT / "gateway" / "gateway.py")],
            cwd=str(ROOT), stdout=out, stderr=errors, env=env,
            start_new_session=True,
        )


def start_the_asr() -> None:
    say("    starting the ASR service")
    script = ROOT / "scripts" / "run-asr.ps1"
    if script.exists() and IS_WINDOWS:
        run([
            "powershell", "-ExecutionPolicy", "Bypass", "-File", str(script), "-Background",
        ], timeout=180)
        return
    run([sys.executable, str(ROOT / "gateway" / "asr_service.py")], timeout=180)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--loop", action="store_true",
                        help="keep checking instead of checking once")
    parser.add_argument("--once", action="store_true",
                        help="check once and report (the same as no flag)")
    parser.add_argument("--every", type=int, default=60,
                        help="how many seconds between checks in the loop")
    parser.add_argument("--gateway", default="http://127.0.0.1:8000/health")
    parser.add_argument("--asr", default="http://127.0.0.1:8010/health")
    parser.add_argument("--check-only", action="store_true",
                        help="say what is down but do not start it. This is what "
                             "is wanted once the services are installed: a "
                             "watchdog that starts things by hand would fight "
                             "the service for the port")
    parser.add_argument("--pause-file", default=str(ROOT / "build" / "deploying"),
                        help="a file that, while it is there, means something "
                             "else is being started on purpose and the "
                             "watchdog should keep its hands off")
    args = parser.parse_args()

    started_at = {"gateway": 0.0, "ASR service": 0.0}

    def something_else_is_starting_it() -> bool:
        """Whether the file that says so is there.

        The round of deploying stops the gateway and starts it again. A
        watchdog that checks in between stops it and starts it, and then
        the deploy starts one that cannot take the port because the
        watchdog's one holds it. The result looks like a successful
        deploy that is running the old code, which is the one thing the
        deploy is meant to rule out.
        """
        try:
            return Path(args.pause_file).exists()
        except OSError:
            return False

    def check(name: str, address: str, starter) -> bool:
        code = health_code(address)
        if code == "200":
            say(f"    the {name} is answering")
            started_at[name] = 0.0
            return True
        # A service that was just started is still loading its models.
        # Counting that as down would start it again, and again, and the
        # port would be taken by the first one while the others fail.
        since = started_at.get(name, 0.0)
        if since and (time.time() - since) < GRACE_SECONDS:
            say(f"    the {name} is still loading (it was started "
                f"{int(time.time() - since)} seconds ago)")
            return True
        if something_else_is_starting_it():
            say(f"    the {name} is not answering ({code}) — but something "
                f"else is starting it, so the hands are off")
            return False
        if args.check_only:
            say(f"    the {name} is not answering ({code}) — not starting it "
                f"(it is a service now, and the service manager does that)")
            return False
        say(f"    the {name} is not answering ({code}) — starting it")
        try:
            starter()
        except Exception as exc:  # noqa: BLE001 - a failure to start is a report
            say(f"    the {name} could not be started: {exc}")
            started_at[name] = 0.0
            return False
        started_at[name] = time.time()
        return False

    while True:
        say("== checking ==")
        check("gateway", args.gateway, start_the_gateway)
        check("ASR service", args.asr, start_the_asr)
        if not args.loop:
            return 0
        time.sleep(max(10, args.every))


if __name__ == "__main__":
    raise SystemExit(main())
