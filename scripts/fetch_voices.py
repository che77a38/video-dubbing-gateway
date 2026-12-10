"""Windows-native port of scripts/fetch-voices.sh.

The upstream script is bash-only and this box has no bash. It also relies on
ffmpeg being on PATH to turn the .aac reference clips into .wav; ffmpeg here
is installed per-user through WinGet, so it is located explicitly.

The manifest is parsed straight out of the shell script so the two stay in
sync: one source of truth for which reference clips exist.
"""
from __future__ import annotations

import argparse
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VOICES_DIR = ROOT / "models" / "voices"
EMOTIONS_DIR = ROOT / "models" / "emotions"
SCRIPT = ROOT / "scripts" / "fetch-voices.sh"

BASE = "https://huggingface.co/spaces/IndexTeam/IndexTTS-2-Demo/resolve/main/examples"
MIRROR = "https://hf-mirror.com/spaces/IndexTeam/IndexTTS-2-Demo/resolve/main/examples"
# The multilingual reference clips do not live in the HF Space. The upstream
# script pulls the .wav set from the IndexTTS 1.x Pages repo and the .aac set
# from the 2.5 Pages repo.
RAW_BASE = "https://raw.githubusercontent.com/index-tts/index-tts.github.io/main"
PAGES25_BASE = "https://index-tts.github.io/index-tts2-5.github.io"

MIN_BYTES = 4096


def parse_manifest() -> tuple[list[tuple[str, str]], list[tuple[str, str]]]:
    """Read the voice and emotion entries out of the upstream shell script."""
    text = SCRIPT.read_text(encoding="utf-8")
    voices: list[tuple[str, str]] = []
    emotions: list[tuple[str, str]] = []

    def collect(name: str) -> list[str]:
        m = re.search(rf"(?s)^{name}=\((.*?)\n\)", text, re.MULTILINE)
        return re.findall(r'"([^"]+)"', m.group(1)) if m else []

    for entry in collect("VOICES"):
        parts = entry.split("|")
        voices.append((parts[0], parts[1]))
    for entry in collect("MULTILINGUAL_WAV") + collect("MULTILINGUAL_AAC"):
        parts = entry.split("|")
        voices.append((parts[0], parts[1]))
    for entry in collect("EMOTIONS"):
        parts = entry.split("|")
        emotions.append((parts[0], parts[1]))
    return voices, emotions


def find_ffmpeg() -> str | None:
    for root in (
        r"C:\Users\50396\AppData\Local\Microsoft\WinGet\Packages",
        r"C:\Program Files",
        r"C:\Program Files (x86)",
    ):
        if not Path(root).exists():
            continue
        for hit in Path(root).rglob("ffmpeg.exe"):
            if "ffmpeg" in str(hit.parent):
                return str(hit)
    return shutil.which("ffmpeg")


def download(remote: str, dest: Path, bases: tuple[str, ...] = (BASE, MIRROR)) -> bool:
    """Fetch one reference clip, retrying across mirrors.

    curl's --retry does not cover a TLS handshake that drops, so the attempt
    is looped here. A saved HTML error page is rejected by size check.
    """
    if dest.exists() and dest.stat().st_size > 0:
        print(f"  keep     {dest.name}")
        return True

    part = dest.with_suffix(dest.suffix + ".part")
    for base in bases:
        for attempt in range(1, 4):
            try:
                req = urllib.request.Request(
                    f"{base}/{remote}", headers={"User-Agent": "curl/8"}
                )
                with urllib.request.urlopen(req, timeout=30) as resp:
                    blob = resp.read()
                if len(blob) >= MIN_BYTES:
                    part.write_bytes(blob)
                    part.replace(dest)
                    print(f"  fetch    {dest.name}")
                    return True
            except (urllib.error.URLError, OSError, TimeoutError):
                pass
            if part.exists():
                part.unlink()
            if attempt < 3:
                time.sleep(attempt * 2)
    print(f"  FAILED   {dest.name} <- {remote}")
    return False


def to_wav(src: Path, dest: Path, ffmpeg: str) -> bool:
    """Convert an .aac clip into a 16-bit mono wav the gateway can read."""
    if dest.exists() and dest.stat().st_size > 0:
        return True
    proc = subprocess.run(
        [ffmpeg, "-y", "-i", str(src), "-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le", str(dest)],
        capture_output=True,
    )
    if proc.returncode != 0 or not dest.exists():
        print(f"  CONVERT FAILED {src.name}: {proc.stderr.decode(errors='ignore')[-200:]}")
        return False
    print(f"  convert  {src.name} -> {dest.name}")
    return True


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--list", action="store_true", help="show the catalogue and exit")
    args = parser.parse_args()

    voices, emotions = parse_manifest()
    if args.list:
        print("Voices (Chinese):")
        for name, _ in voices[:11]:
            print(f"  {name}")
        print("Voices (other languages):")
        for name, _ in voices[11:]:
            print(f"  {name}")
        print("Emotions:")
        for name, _ in emotions:
            print(f"  {name}")
        return 0

    VOICES_DIR.mkdir(parents=True, exist_ok=True)
    EMOTIONS_DIR.mkdir(parents=True, exist_ok=True)
    ffmpeg = find_ffmpeg()
    print(f"ffmpeg: {ffmpeg or '(none - .aac clips cannot be converted)'}")

    failures = 0
    print(f"Voices -> {VOICES_DIR}")
    for name, remote in voices:
        dest = VOICES_DIR / f"{name}.wav"
        if remote.lower().endswith(".aac"):
            if not ffmpeg:
                print(f"  SKIP     {name} (needs ffmpeg)")
                failures += 1
                continue
            raw = VOICES_DIR / (Path(remote).name)
            if not download(remote, raw, bases=(PAGES25_BASE,)):
                failures += 1
                continue
            if not to_wav(raw, dest, ffmpeg):
                failures += 1
                continue
            raw.unlink(missing_ok=True)
        elif remote.startswith("examples_part2/"):
            # The English set lives in the IndexTTS 1.x Pages repo.
            if not download(remote, dest, bases=(RAW_BASE,)):
                failures += 1
        else:
            if not download(remote, dest):
                failures += 1

    print(f"Emotions -> {EMOTIONS_DIR}")
    for name, remote in emotions:
        if not download(remote, EMOTIONS_DIR / f"{name}.wav"):
            failures += 1

    print(f"\nDone. {failures} failure(s).")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
