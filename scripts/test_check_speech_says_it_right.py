"""The check that says whether the voice said the words it was given.

The voice is made, and then made again from the sound: the recording
is recognised back into words and the two are compared.
"""
from __future__ import annotations

import importlib.util
import sys
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "check_speech_says_it_right.py"


def load_script():
    spec = importlib.util.spec_from_file_location("check_speech_says_it_right", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    sys.modules["check_speech_says_it_right"] = module
    spec.loader.exec_module(module)
    return module


def test_the_same_words_compare_the_same():
    script = load_script()
    same, total, wrong = script.compare("他们长得非常好看。", "他们长得非常好看。")
    assert same == total, wrong
    assert wrong == []


def test_the_punctuation_is_left_out():
    script = load_script()
    # The recogniser does not always write the punctuation, and where it
    # does, it does not always put it in the same place.
    same, total, wrong = script.compare("爸，妈，咱们家。", "爸妈咱们家。")
    assert same == total, wrong


def test_a_word_that_sounds_the_same_is_not_a_difference():
    script = load_script()
    # 它 and 他 are said the same, and 建 and 鉴 are said the same.
    same, total, wrong = script.compare("它建于1500年前", "他鉴于1500年前")
    assert same == total, wrong


def test_a_word_that_differs_only_in_the_tone_is_not_a_difference():
    script = load_script()
    # 扣 (kou4) and 口 (kou3) are said alike apart from the tone, and the
    # recogniser does not always hear the tone. The choice of character
    # is still the recogniser's, not the voice's.
    same, total, wrong = script.compare("不该扣线", "不该口闲")
    assert same == total, wrong


def test_a_word_that_sounds_different_is_a_difference():
    script = load_script()
    # 线 (xian4) and 信 (xin4) are not said the same.
    same, total, wrong = script.compare("不该扣线", "不该扣信")
    assert same < total
    assert wrong, "the difference was not reported"


def test_a_missing_word_moves_nothing():
    script = load_script()
    # A word heard as two words pushes the rest along, and the words
    # after it are still the words that were said.
    same, total, wrong = script.compare("历时相当长", "历史相当长")
    assert same >= total - 1, wrong
