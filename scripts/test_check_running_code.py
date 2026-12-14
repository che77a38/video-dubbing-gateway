"""The check that says whether the running code is the code on the disk.

A change that is on the disk but not in the running process looks
exactly like a change that does not work.
"""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "check_running_code.py"


def load_script():
    spec = importlib.util.spec_from_file_location("check_running_code", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    sys.modules["check_running_code"] = module
    spec.loader.exec_module(module)
    return module


def test_the_commit_on_the_disk_is_read():
    script = load_script()
    commit = script.commit_on_disk()
    assert commit, "the commit on the disk was not read"
    assert len(commit) >= 7, commit


def test_a_server_that_says_nothing_is_said_so():
    script = load_script()
    # There is no server at this address, and the answer says so rather
    # than saying the two are the same.
    assert script.running_commit("http://127.0.0.1:1/") == ""
