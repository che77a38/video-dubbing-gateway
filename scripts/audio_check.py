"""What is actually in the synthesised audio?

Run the whole chain on a real clip and report what came out:

    transcribe -> translate -> synthesise -> transcribe back

    python scripts/audio_check.py --audio path/to/clip.wav

The last step is the point. Transcribing the synthesised audio with the
same recogniser the pipeline uses says whether the file carries the
translation. A beep would not survive that.

It also reports the things an ear would otherwise have to check: the rate,
the channel count, the peak level, and how much of the file is above the
noise floor. "Real signal, not silence" is a fact; "sounds like a person"
still needs a person.

The translation request uses the extension's own prompt, with the numbered
lines it really sends, because a prompt that asks for one line answers
with one line and would make the whole check meaningless.
"""

import argparse
import json

# Cloudflare rejects requests whose user agent looks like a script (error 1010),
# so the scripts say they are a browser. The gateway itself does not look at
# this; it is the tunnel in front of it that does.
USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
)
import os
import re
import subprocess
import time
import urllib.request
import wave
from pathlib import Path

ROOT = Path(r"D:\project\FORai\video-dubbing-gateway")
for line in (ROOT / ".env").read_text(encoding="utf-8").splitlines():
    line = line.strip()
    if line and not line.startswith("#") and "=" in line:
        key, _, value = line.partition("=")
        os.environ[key.strip()] = value.strip().strip('"').strip("'")

TOKEN = os.environ["GATEWAY_TOKEN"]
BASE = os.environ.get("GATEWAY_URL", "http://192.168.31.188:8000/v1").rstrip("/")


def parse_args():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--audio", required=True, help="WAV file to run through")
    parser.add_argument("--base", default=BASE, help="Gateway base url")
    parser.add_argument("--token", default=TOKEN, help="Gateway token")
    parser.add_argument("--voice", default="zh_female_1", help="Voice id")
    parser.add_argument("--outdir", default=".", help="Where to write the synthesised audio")
    return parser.parse_args()


ARGS = parse_args()
TOKEN = ARGS.token
BASE = ARGS.base.rstrip("/")
OUT = Path(ARGS.outdir)
OUT.mkdir(parents=True, exist_ok=True)
SRC = Path(ARGS.audio)


def post(path, payload=None, files=None):
    headers = {"Authorization": "Bearer " + TOKEN}
    if files:
        boundary = "----dshboundary"
        body = b""
        for name, (filename, content, ctype) in files.items():
            body += (f"--{boundary}\r\n"
                     f'Content-Disposition: form-data; name="{name}"; filename="{filename}"\r\n'
                     f"Content-Type: {ctype}\r\n\r\n").encode()
            body += content + b"\r\n"
        body += f"--{boundary}--\r\n".encode()
        headers["Content-Type"] = f"multipart/form-data; boundary={boundary}"
        data = body
    else:
        data = json.dumps(payload).encode()
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(BASE + path, data=data, headers=headers, method="POST")
    with urllib.request.urlopen(req, timeout=300) as resp:
        return resp.status, resp.read()


def split_sentences(text):
    """The lines the extension would send: one per sentence."""
    parts = re.split(r"(?<=[.!?])\s+", text.strip())
    return [p for p in parts if p.strip()]


# 1. transcribe the English source
status, body = post("/audio/transcriptions",
                     files={"file": (SRC.name, SRC.read_bytes(), "audio/wav")})
english_text = json.loads(body).get("text", "")
sentences = split_sentences(english_text)
print("1. transcribed the English source   %d  %d characters, %d lines" % (
    status, len(english_text), len(sentences)))
print()

# 2. translate with the extension's own prompt
numbered = "\n".join(f"[{i}] {s}" for i, s in enumerate(sentences))
system = (
    "你是一个精确的字幕翻译器。\n"
    "Translate each numbered line into 中文 (中文).\n"
    "Rules:\n"
    "- Preserve the [number] prefix exactly.\n"
    "- Output one translated line per input line.\n"
    "- Do not merge, skip, explain, label, quote, or add commentary.\n"
    "- Preserve names, brand names, code, units, and technical terms unless they have "
    "a common target-language form."
)
started = time.time()
status, body = post("/chat/completions", {
    "model": "x",
    "messages": [
        {"role": "system", "content": system},
        {"role": "user", "content": numbered},
    ],
})
raw = json.loads(body)["choices"][0]["message"]["content"]
print("2. translated (the extension's prompt)  %d  %.2fs" % (status, time.time() - started))

lines = [re.sub(r"^\s*\[\d+\]\s*", "", l).strip() for l in raw.strip().splitlines() if l.strip()]
print("   %d lines in, %d lines out" % (len(sentences), len(lines)))
print("   first: %s" % lines[0][:60] if lines else "   (none)")
print("   last : %s" % lines[-1][:60] if lines else "   (none)")
print()

# 3. synthesise the whole thing
chinese = " ".join(lines)
started = time.time()
status, audio = post("/audio/speech", {"input": chinese, "voice_id": ARGS.voice,
                                        "response_format": "wav"})
took = time.time() - started
wav_path = OUT / "synth.wav"
wav_path.write_bytes(audio)
print("3. synthesised %d characters          %d  %d bytes  %.2fs" % (
    len(chinese), status, len(audio), took))

with wave.open(str(wav_path), "rb") as handle:
    frames = handle.getnframes()
    rate = handle.getframerate()
    channels = handle.getnchannels()
    width = handle.getsampwidth()
    samples = handle.readframes(frames)
duration = frames / rate
print("   %d Hz, %d channel(s), %d-bit, %.2f s of audio" % (
    rate, channels, width * 8, duration))
print()

# 4. is there real speech in it?
import array
values = array.array("h")
values.frombytes(samples)
peak = max(abs(v) for v in values)
loud = sum(1 for v in values if abs(v) > 300)
ratio = loud / len(values)
print("4. the audio itself")
print("   peak sample      %d of 32767  (%.1f%% of full scale)" % (peak, peak / 32767 * 100))
print("   above threshold %.1f%% of the samples" % (ratio * 100))
print("   -> %s" % ("real signal, not silence" if ratio > 0.05 else "mostly quiet"))
print()

# 5. transcribe it back
status, body = post("/audio/transcriptions",
                     files={"file": (wav_path.name, audio, "audio/wav")})
back = json.loads(body).get("text", "")
print("5. transcribed the synthesised audio %d  %d characters" % (status, len(back)))
print("   %s" % back[:170].replace("\n", " "))
print()

# 6. does it carry the translation?
def chars(text):
    return [c for c in text if not c.isspace() and c not in "，。、；：？！,.;:?!\"'“”‘’()（）"]

expected = chars(chinese)
heard = chars(back)
matched = sum(1 for c in expected if c in heard)
print("6. does the audio carry the translation?")
print("   %d of %d characters appear in what was heard (%.0f%%)" % (
    matched, len(expected), matched / max(1, len(expected)) * 100))
print("   -> %s" % ("the audio speaks the translation"
                    if matched / max(1, len(expected)) > 0.9
                    else "the audio does not match the translation"))
print()
print("   the text that was asked for:")
print("     %s" % chinese[:200])
