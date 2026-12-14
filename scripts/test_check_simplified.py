"""The check that finds traditional characters in a translation.

A line that comes back in traditional characters looks like a different
line to a reader, and the rule that asks for the simplified ones is not
worth much unless it is checked.
"""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "check_simplified.py"


def load_script():
    spec = importlib.util.spec_from_file_location("check_simplified", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    sys.modules["check_simplified"] = module
    spec.loader.exec_module(module)
    return module


def test_a_line_in_simplified_characters_is_fine():
    script = load_script()
    text = "这项工程耗时很久，古代工匠将这些佛像雕刻在悬崖上。"
    assert script.traditional_in(text) == ""


def test_a_line_in_traditional_characters_is_found():
    script = load_script()
    text = "那項工程歷時相當長，實在是令人震撼至極。"
    found = script.traditional_in(text)
    # The characters that are written differently are named.
    assert "項" in found
    assert "歷" in found
    assert "實" in found
    # The ones that are the same in both are not.
    assert "相" not in found
    assert "人" not in found


def test_a_line_of_numbers_and_punctuation_is_fine():
    script = load_script()
    assert script.traditional_in("1500 多年，40 个洞窟。") == ""


def test_the_index_is_read_and_the_text_is_found(tmp_path):
    script = load_script()
    index = tmp_path / "index.txt"
    index.write_text(
        "01 | 13.577-22.577 | 2.47s of 9s | 他们长得非常非常好看。\n"
        "02 | 17.288-28.267 | 7.14s of 10.98s | 那項工程歷時相當長。\n",
        encoding="utf-8",
    )
    lines = index.read_text(encoding="utf-8").splitlines()
    found = [
        script.traditional_in(line.split("|")[-1].strip())
        for line in lines
    ]
    assert found[0] == ""
    assert "項" in found[1]
