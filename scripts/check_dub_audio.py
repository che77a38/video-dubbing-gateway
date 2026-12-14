#!/usr/bin/env python3
"""Check the dubbed lines that were exported.

The lines are listened to by a person, but two things can be found
without an ear: a line that is silent, and a line whose sound is cut
off at the end.

Every file is read, and for each one this says how long it is, how
loud it is, and how much of it is silence. A line that is mostly
silence, or one that ends in silence, is said so.

    python scripts/check_dub_audio.py ./dub-audio

The exit code is 1 when something is wrong with a line, so it can be
used as a check of its own.
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

try:
    import av
    import numpy as np
except ImportError:  # pragma: no cover - the tools are not always there
    print("This needs PyAV and numpy: pip install av numpy")
    raise SystemExit(2)

# A line with less sound than this in it is not a line. Spoken words have
# gaps between them, so a line is mostly sound even when it is read
# slowly; what is not sound is usually a mistake.
MIN_SOUND_RATIO = 0.45
# A line that ends with more than this much silence was cut off.
MAX_TAIL_SILENCE_SECONDS = 0.60
# The loudest part of a line, as a fraction of the full scale. A line
# that is much quieter than this was said too softly to hear.
QUIET_PEAK = 0.01


def read_samples(path: Path):
    """Read a file and give back the samples of every channel."""
    with av.open(str(path)) as container:
        stream = container.streams.audio[0]
        rate = stream.rate
        chunks = []
        for frame in container.decode(stream):
            array = frame.to_ndarray()
            if array.ndim > 1:
                array = array.mean(axis=0)
            chunks.append(array.astype("float32"))
    if not chunks:
        return rate, np.zeros(0, dtype="float32")
    return rate, np.concatenate(chunks)


def check(path: Path):
    try:
        rate, samples = read_samples(path)
    except Exception as err:  # noqa: BLE001 - a file that cannot be read is a finding
        return { "file": path.name, "problem": f"cannot be read: {err}" }

    if samples.size == 0:
        return { "file": path.name, "problem": "no sound in the file" }

    seconds = samples.size / max(1, rate)
    # Some files hold whole numbers and some hold fractions, so the
    # sound is scaled to the same range before anything is measured.
    scale = float(np.max(np.abs(samples))) or 1.0
    if scale > 1.5:
        samples = samples / 32768.0
    peak = float(np.max(np.abs(samples)))
    rms = float(np.sqrt(np.mean(samples ** 2)))

    # Where the sound is, in tenths of a second.
    window = max(1, int(rate * 0.05))
    frames = samples.size // window
    if frames < 1:
        return {
            "file": path.name,
            "seconds": round(seconds, 3),
            "problem": "the line is too short to be a line",
        }
    loudness = np.array([
        float(np.sqrt(np.mean(samples[i * window:(i + 1) * window] ** 2)))
        for i in range(frames)
    ])
    threshold = max(peak * 0.02, 1e-4)
    sounding = loudness > threshold
    sound_ratio = float(np.mean(sounding)) if sounding.size else 0.0

    # The silence at the end.
    tail_silence = 0.0
    for i in range(frames - 1, -1, -1):
        if sounding[i]:
            break
        tail_silence += window / max(1, rate)

    problems = []
    if sound_ratio < MIN_SOUND_RATIO:
        problems.append(f"only {sound_ratio * 100:.0f}% of it has sound in it")
    if tail_silence > MAX_TAIL_SILENCE_SECONDS:
        problems.append(f"the last {tail_silence:.2f}s is silent")
    if peak < QUIET_PEAK:
        problems.append(f"it is very quiet (peak {peak:.4f})")

    # A line that was cut off stops in the middle of a sound, where a
    # line that was said in full fades away at the end. The loudness of
    # the last little while is compared with the loudest part: a line
    # that ends at a quarter of its loudest sound was cut short.
    if sounding.size:
        loudest = float(np.max(loudness))
        if loudest > threshold:
            last = float(loudness[-1])
            # A line that was said in full fades away at the end. A line
            # that was cut off stops while it is still being said.
            if last > loudest * 0.10:
                problems.append(
                    "it stops in the middle of a sound"
                    f" (ends at {last / loudest:.0%} of its loudest)"
                )
            # The sound was getting louder at the end, so the line was
            # not finished.
            if loudness.size >= 4:
                before = float(loudness[-4])
                if last > before * 1.3:
                    problems.append("it was still getting louder at the end")

    return {
        "file": path.name,
        "seconds": round(seconds, 3),
        "peak": round(peak, 4),
        "rms": round(rms, 5),
        "soundRatio": round(sound_ratio, 3),
        "tailSilence": round(tail_silence, 3),
        "problem": "; ".join(problems) if problems else "",
    }


def read_index(folder: Path) -> dict:
    """Read the index that came with the files, when there is one.

    The index says how long each line was given, so a line that is much
    shorter than it was given is one that was cut off.
    """
    index_file = folder / "index.txt"
    if not index_file.exists():
        return {}
    slots: dict[str, float] = {}
    try:
        for line in index_file.read_text(encoding="utf-8").splitlines():
            parts = [p.strip() for p in line.split("|")]
            if len(parts) < 2:
                continue
            name = parts[0]
            # The line says "2.47s of 9s": how long it took, and how long
            # it was given.
            for part in parts[1:]:
                if "s of" in part:
                    given = part.split("s of")[1].strip().rstrip("s")
                    try:
                        slots[name] = float(given)
                    except ValueError:
                        pass
                    break
    except Exception:  # noqa: BLE001 - an index that cannot be read is not a finding
        pass
    return slots


def main(argv: list[str]) -> int:
    if len(argv) < 2:
        print(__doc__)
        return 2
    folder = Path(argv[1]).expanduser().resolve()
    if not folder.is_dir():
        print(f"There is no folder at {folder}")
        return 2

    files = sorted(
        p for p in folder.iterdir()
        if p.is_file() and p.suffix.lower() in (".opus", ".ogg", ".mp3", ".wav", ".flac")
    )
    if not files:
        print(f"There are no sound files in {folder}")
        return 2

    print(f"Checking {len(files)} lines in {folder}")
    print()
    slots = read_index(folder)
    findings = []
    for path in files:
        result = check(path)
        # The time a line was given is the time of the picture it belongs
        # to, and a line that is much shorter than that is not a line that
        # was cut off — it is a short line. So the time is only said, not
        # judged.
        number = path.name.split("_")[0]
        given = slots.get(number)
        if given and "seconds" in result:
            result["givenSeconds"] = given
        if result.get("problem"):
            findings.append(result)
            print(f"  FINDING  {result['file']}  {result['problem']}")
        else:
            print(
                f"  fine     {result['file']}  {result['seconds']}s"
                f"  {result['soundRatio'] * 100:.0f}% of it has sound"
                + (f"  of {result['givenSeconds']}s it was given"
                   if "givenSeconds" in result else "")
            )

    print()
    if findings:
        print(f"{len(findings)} of {len(files)} need a listen.")
        return 1
    print(f"All {len(files)} are whole and loud enough.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
