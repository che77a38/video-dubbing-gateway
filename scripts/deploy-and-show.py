#!/usr/bin/env python3
"""
Put the newest code on this box and show that it is the code that runs.

A change that is on the disk but not in the running process looks exactly
like a change that does not work, and the two send the search in opposite
directions. This does the whole round and prints the lines that answer it.

Usage:
    python scripts/deploy-and-show.py
    python scripts/deploy-and-show.py --skip-tests
    python scripts/deploy-and-show.py --public https://voice.lingzixv.site

The last lines it prints are the ones to show. They are the answer to "is
the thing that is running the thing that was pulled", read from the
running server and from the disk, not remembered.

Why one script and not one per machine: the round is the same on both
sides, and two copies of the same round drift apart. The parts that
differ — how the service is started and stopped — are asked for.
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


def say(text: str = "") -> None:
    print(text, flush=True)


def step(text: str) -> None:
    say(f"==> {text}")


def note(text: str) -> None:
    say(f"    {text}")


def run(cmd: list[str], cwd: Path | None = None, quiet: bool = False) -> tuple[int, str]:
    """Run a program and return its output, both streams together.

    A program that writes to stderr is not failing, so the two streams
    are put in one place and the exit code is read separately.

    The output is read as bytes and decoded here. A program on Windows
    writes its output in the encoding of the console, which is not
    always the one Python assumes, and decoding it with the wrong one
    raises before anything is printed.
    """
    try:
        done = subprocess.run(
            cmd, cwd=str(cwd or ROOT), capture_output=True, timeout=1800
        )
    except FileNotFoundError:
        return 127, f"{cmd[0]} was not found"
    except subprocess.TimeoutExpired:
        return 124, f"{cmd[0]} took too long"
    out = (done.stdout or b"") + (done.stderr or b"")
    text = out.decode("utf-8", errors="replace")
    if not quiet:
        for line in text.splitlines():
            note(line)
    return done.returncode, text


def find_python() -> str:
    """The interpreter that has the gateway's own packages.

    A gateway that runs under one interpreter and is tested under another
    passes the tests and fails in use, so the same one is used for both.
    """
    candidates = []
    if IS_WINDOWS:
        candidates += [
            ROOT / ".venv" / "Scripts" / "python.exe",
            Path("D:/project/FORai/IndexTTS/.venv/Scripts/python.exe"),
        ]
    else:
        candidates += [
            ROOT / ".venv" / "bin" / "python",
            Path("/tmp/gwvenv/bin/python"),
        ]
    for path in candidates:
        if path.exists():
            return str(path)
    return sys.executable


def the_server_processes() -> list[int]:
    """The pids of the gateway, if it is running here."""
    found: list[int] = []
    if IS_WINDOWS:
        # On Windows the command line of another process is read with WMI.
        # It can be read there, and the process that holds the port is
        # found this way as well, because the gateway starts a child.
        try:
            done = subprocess.run(
                [
                    "powershell", "-NoProfile", "-Command",
                    "Get-CimInstance Win32_Process | "
                    "Where-Object { $_.CommandLine -match 'gateway[\\\\/]gateway\\.py' } | "
                    "ForEach-Object { $_.ProcessId }",
                ],
                capture_output=True, timeout=60,
            )
        except (FileNotFoundError, subprocess.TimeoutExpired):
            return found
        for line in done.stdout.decode("utf-8", errors="replace").split():
            if line.strip().isdigit():
                found.append(int(line.strip()))
        return found
    try:
        out = subprocess.run(
            ["pgrep", "-f", "gateway/gateway.py"], capture_output=True
        ).stdout.decode("utf-8", errors="replace")
    except FileNotFoundError:
        return found
    for line in out.split():
        if line.strip().isdigit():
            found.append(int(line.strip()))
    return found


def stop_the_gateway(port: int = 8000) -> None:
    pids = the_server_processes()
    for pid in pids:
        try:
            os.kill(pid, 15)
            note(f"stopped {pid}")
        except OSError:
            pass
    if pids:
        time.sleep(5)

    # The gateway starts a child, and the child is the one that holds the
    # port. Stopping the parent alone leaves the port busy, and the next
    # one that is started cannot take it, so it looks as though the
    # restart did not happen.
    if IS_WINDOWS:
        try:
            done = subprocess.run(
                [
                    "powershell", "-NoProfile", "-Command",
                    "Get-NetTCPConnection -LocalPort $env:LUMEO_PORT -State Listen "
                    "-ErrorAction SilentlyContinue | "
                    "ForEach-Object { Stop-Process -Id $_.OwningProcess -Force "
                    "-ErrorAction SilentlyContinue }",
                ],
                capture_output=True, timeout=60,
                env={**os.environ, "LUMEO_PORT": str(port)},
            )
            del done
        except (FileNotFoundError, subprocess.TimeoutExpired):
            pass
        time.sleep(3)


def start_the_gateway() -> None:
    if IS_WINDOWS:
        script = ROOT / "scripts" / "run-native.ps1"
        done = subprocess.run(
            ["powershell", "-ExecutionPolicy", "Bypass", "-File", str(script), "-Background"],
            cwd=str(ROOT),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        if done.returncode != 0:
            # The launcher writes what went wrong into its own log. The
            # reason is there and nowhere else, so it is put here rather
            # than left for the reader to find.
            say(f"    the launcher failed (exit {done.returncode})."
                f" The log: {ROOT / 'gateway-native.err.log'}")
        return
    # On this machine the gateway is run by hand, and the log it writes is
    # the one that says what it is doing.
    log = ROOT / "gateway-native.log"
    err = ROOT / "gateway-native.err.log"
    python = find_python()
    env = dict(os.environ)
    env.setdefault("CACHE_DIR", str(ROOT / "gateway" / "testdata" / "cache"))
    env.setdefault("PYTHONIOENCODING", "utf-8")
    with open(log, "ab") as out, open(err, "ab") as errors:
        subprocess.Popen(
            [python, str(ROOT / "gateway" / "gateway.py")],
            cwd=str(ROOT),
            stdout=out,
            stderr=errors,
            env=env,
            start_new_session=True,
        )


def health_code(address: str, timeout: float = 5.0) -> str:
    try:
        # The health of the gateway is only given to something that looks
        # like a browser, so the request says it is one.
        request = urllib.request.Request(
            f"{address}/health", headers={"User-Agent": "Mozilla/5.0"}
        )
        with urllib.request.urlopen(request, timeout=timeout) as reply:
            return str(reply.status)
    except urllib.error.HTTPError as exc:
        return str(exc.code)
    except Exception:
        return "000"


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--skip-tests", action="store_true", help="do not run the tests")
    parser.add_argument("--public", default="https://voice.lingzixv.site",
                        help="the address the gateway is reached at from outside")
    parser.add_argument("--port", type=int, default=8000, help="the port it listens on")
    parser.add_argument("--wait", type=int, default=120, help="how long to wait for it")
    args = parser.parse_args()

    step("taking the newest code")
    env = dict(os.environ)
    env["GIT_TERMINAL_PROMPT"] = "0"
    env["GCM_INTERACTIVE"] = "never"
    code, _ = run(["git", "pull", "--rebase", "origin", "main"], quiet=False)
    if code != 0:
        say("    the pull did not go through.")
        return 1

    # The watchdog on this machine starts whatever is not answering. A
    # watchdog that checks in between the stopping and the starting takes
    # the port first, and then the one started here cannot take it, and
    # the result looks like a successful deploy that is running the old
    # code — which is the one thing this round is meant to rule out.
    #
    # The file says "something else is starting it, keep your hands off".
    # It is removed when the round is over, whatever happened.
    pause = ROOT / "build" / "deploying"
    try:
        pause.parent.mkdir(parents=True, exist_ok=True)
        pause.write_text(str(time.time()), encoding="utf-8")
    except OSError:
        pause = None
    try:
        step("stopping the running gateway")
        stop_the_gateway(args.port)

        step("starting it")
        start_the_gateway()

        step("waiting for it to answer (the models take a while to load)")
        local = f"http://127.0.0.1:{args.port}"
        up = False
        for waited in range(5, args.wait + 1, 5):
            time.sleep(5)
            if health_code(local) == "200":
                up = True
                note(f"it answers after {waited} seconds")
                break
    finally:
        if pause is not None:
            try:
                pause.unlink()
            except OSError:
                pass
    if not up:
        say(f"    it did not answer within {args.wait} seconds")
        say(f"    the log: {ROOT / 'gateway-native.err.log'}")
        if (ROOT / "gateway-native.err.log").exists():
            lines = (ROOT / "gateway-native.err.log").read_text(
                encoding="utf-8", errors="replace").splitlines()
            for line in lines[-8:]:
                note(f"    | {line}")
        return 1

    if not args.skip_tests:
        step("the tests")
        python = find_python()
        test_env = dict(os.environ)
        test_env.setdefault("CACHE_DIR", str(ROOT / "gateway" / "testdata" / "cache"))
        test_env.setdefault("VOICES_DIR", str(ROOT / "models" / "voices"))
        test_env.setdefault("EMOTIONS_DIR", str(ROOT / "models" / "emotions"))
        test_env.setdefault("TRANSLATE_API_KEY", "test")
        test_env.setdefault("TRANSLATE_BASE_URL", "https://api.minimaxi.com/v1")
        test_env.setdefault("PYTHONIOENCODING", "utf-8")
        done = subprocess.run(
            [python, "-m", "pytest", "gateway/test_gateway.py", "-q"],
            cwd=str(ROOT), capture_output=True, env=test_env,
        )
        lines = ((done.stdout or b"") + (done.stderr or b"")).decode("utf-8", errors="replace").splitlines()
        for line in lines[-2:]:
            note(line)
        if done.returncode != 0:
            say("    the tests did not pass")

    say()
    say("== what is running, and what is on the disk ==")
    code, out = run([find_python(), str(ROOT / "scripts" / "check_running_code.py"), args.public],
                    quiet=True)
    for line in out.splitlines():
        note(line)
    if code != 0:
        say("    the two could not be compared")

    say()
    say("== the public address ==")
    note(f"{args.public}/health -> {health_code(args.public, timeout=25)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
