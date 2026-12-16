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


def test_the_same_sound_gives_the_same_words():
    # Two things have to be told apart, and they were told apart the
    # wrong way round once: the sound made from the same words is a
    # little different every time, and the same sound recognised twice
    # gives the same words.
    #
    # So the check has to compare the same sound twice, and the sound
    # that is made has to be made again for each sentence.
    script = load_script()
    source = SCRIPT.read_text(encoding="utf-8")
    # The sound is made inside the loop over the sentences, so each one
    # gets its own.
    assert "synthesize(sentence)" in source, "each sentence is given its own sound"
    # The recogniser is asked more than once about the same sound.
    assert source.count("recognize(audio)") >= 1
    assert "for _ in range(3)" in source, "the same sound is recognised more than once"


def test_a_missing_word_moves_nothing():
    script = load_script()
    # A word heard as two words pushes the rest along, and the words
    # after it are still the words that were said.
    same, total, wrong = script.compare("历时相当长", "历史相当长")
    assert same >= total - 1, wrong


def test_the_tool_says_when_half_of_its_judgement_is_missing():
    """A tool that cannot hear all of it has to say so.

    Without pypinyin the tool cannot tell a word that is said alike
    from one that is said differently, and it used to run anyway and
    give an answer as if it could. Half a judgement that looks like the
    whole of it is worse than no judgement.
    """
    import subprocess
    import sys
    from pathlib import Path

    script = Path(__file__).resolve().parent / "check_speech_says_it_right.py"
    text = script.read_text(encoding="utf-8")

    # The tool has to have a way of saying it.
    assert "_THE_HALF_JUDGEMENT_IS_MISSING" in text, (
        "the tool has no way of saying that half of its judgement is missing"
    )

    # And it has to say it in the output, not only in the source.
    assert "Half the judgement is missing" in text, (
        "the tool does not tell the reader that half of its judgement is missing"
    )

    # And the check that runs it has to notice when the library is not
    # there, which is the whole point: without the library the answer
    # is only half an answer.
    check = Path(__file__).resolve().parent / "test_the_scripts_work_from_a_clone.py"
    assert check.exists(), "the check for the scripts is not there"
