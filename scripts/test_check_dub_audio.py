"""The check that finds a line that was cut off without an ear.

A line that was said in full fades away at the end. A line that was cut
off stops while it is still being said. A line with nothing in it has
no sound at all.

These are found by reading the sound, so the check is exercised with
sounds that were made for it.
"""
from __future__ import annotations

import importlib.util
import sys
import wave
from pathlib import Path

import numpy as np

SCRIPT = Path(__file__).resolve().parent / "check_dub_audio.py"


def load_script():
    spec = importlib.util.spec_from_file_location("check_dub_audio", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    sys.modules["check_dub_audio"] = module
    spec.loader.exec_module(module)
    return module


def write_wav(path: Path, samples: np.ndarray, rate: int = 16000):
    with wave.open(str(path), "wb") as handle:
        handle.setnchannels(1)
        handle.setsampwidth(2)
        handle.setframerate(rate)
        handle.writeframes((samples * 32767).astype("<i2").tobytes())
    return path


def test_a_line_that_fades_away_is_fine(tmp_path):
    script = load_script()
    rate = 16000
    # The sound of a word that trails off at the end.
    time = np.arange(rate * 2) / rate
    envelope = np.concatenate([
        np.linspace(0, 1, rate),
        np.linspace(1, 0, rate),
    ])
    sound = np.sin(2 * np.pi * 220 * time) * envelope * 0.4
    path = write_wav(tmp_path / "01_0000000-0002000.wav", sound, rate)

    result = script.check(path)
    assert result.get("problem", "") == "", result
    assert result["seconds"] > 1.9


def test_a_line_that_stops_in_the_middle_of_a_sound_is_found(tmp_path):
    script = load_script()
    rate = 16000
    # The sound is still getting louder when the file ends.
    time = np.arange(rate * 2) / rate
    sound = np.sin(2 * np.pi * 220 * time) * np.linspace(0.2, 1.0, rate * 2) * 0.5
    path = write_wav(tmp_path / "02_0000000-0002000.wav", sound, rate)

    result = script.check(path)
    assert result.get("problem"), "a line that stops in the middle of a sound was not found"


def test_a_line_with_nothing_in_it_is_found(tmp_path):
    script = load_script()
    rate = 16000
    path = write_wav(tmp_path / "03_0000000-0003000.wav", np.zeros(rate * 3), rate)

    result = script.check(path)
    assert "no sound" in result.get("problem", "") or "quiet" in result.get("problem", "")


def test_a_file_that_cannot_be_read_is_found(tmp_path):
    script = load_script()
    path = tmp_path / "04_0000000-0002000.mp3"
    path.write_bytes(b"this is not sound")
    result = script.check(path)
    assert result.get("problem"), "a file that cannot be read was not found"
