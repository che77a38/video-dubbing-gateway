#!/usr/bin/env python3
"""End-to-end check of the dubbing gateway, driven by a real Bilibili clip.

The point of this script is to exercise the whole path the browser extension
uses, in the order it uses it:

    audio  ->  /v1/audio/transcriptions  ->  /v1/chat/completions  ->
    /v1/audio/speech  ->  /v1/audio/transcriptions

The last step is the round trip: the Chinese speech that came out of the
synthesiser is transcribed again. If that returns Chinese, the pipeline
really carries the translation, rather than each endpoint merely answering
200 on its own.

The audio is a 60 second cut of a Bilibili TEDx talk (BV1BJgC6yE3s,
"AI时代，思考质量比速度更重要"). It is English, so the translation step has
something to do, and the talk has real Bilibili subtitles that can be used
as a reference for the translation.

Usage:

    python scripts/bilibili_e2e.py --audio path/to/bili_60s.wav
    python scripts/bilibili_e2e.py --audio path/to/bili_60s.wav --base http://192.168.31.188:8000/v1

The token is read from GATEWAY_TOKEN in the environment, or from --token,
or from the .env next to the repository root.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path

try:
    import requests
except ImportError:  # pragma: no cover - guidance for a bare environment
    print("This script needs `requests`. Install it with: pip install requests", file=sys.stderr)
    raise SystemExit(2)


DEFAULT_BASE = "http://192.168.31.188:8000/v1"
DEFAULT_VOICE = "zh_female_1"
CHUNK_SECONDS = 5


def load_token(explicit: str | None) -> str:
    """Find the gateway token: argument, environment, then .env."""
    if explicit:
        return explicit.strip()
    env_token = os.environ.get("GATEWAY_TOKEN", "").strip()
    if env_token:
        return env_token

    # Walk up from this file looking for a .env with GATEWAY_TOKEN in it.
    here = Path(__file__).resolve()
    for parent in list(here.parents)[:4]:
        candidate = parent / ".env"
        if not candidate.is_file():
            continue
        for line in candidate.read_text(encoding="utf-8", errors="replace").splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, _, value = line.partition("=")
            if key.strip() == "GATEWAY_TOKEN":
                value = value.strip().strip('"').strip("'")
                if value:
                    return value
    return ""


def call(session: requests.Session, method: str, url: str, *, label: str, **kwargs) -> tuple[int, object, float]:
    """Make one request and report status, elapsed time and body."""
    started = time.perf_counter()
    try:
        response = session.request(method, url, timeout=kwargs.pop("timeout", 180), **kwargs)
    except requests.RequestException as exc:
        elapsed = time.perf_counter() - started
        print(f"  {label}: EXCEPTION after {elapsed:.2f}s -> {exc}")
        return 0, {"error": str(exc)}, elapsed

    elapsed = time.perf_counter() - started
    try:
        body = response.json()
    except ValueError:
        body = {"_raw": response.text[:500]}
    print(f"  {label}: HTTP {response.status_code} in {elapsed:.2f}s")
    return response.status_code, body, elapsed


def transcribe(session, base, token, audio_path, label):
    with open(audio_path, "rb") as handle:
        files = {"file": (Path(audio_path).name, handle, "audio/wav")}
        data = {"model": "whisper-v3-turbo", "response_format": "json"}
        headers = {"Authorization": f"Bearer {token}", "User-Agent": USER_AGENT} if token else {"User-Agent": USER_AGENT}
        return call(
            session, "POST", f"{base}/audio/transcriptions",
            label=label, files=files, data=data, headers=headers,
        )


def translate(session, base, token, text, label):
    payload = {
        "model": "gemini-3.5-flash-lite",
        "messages": [
            {"role": "system", "content": "Translate the user's text into Chinese. Output only the translation."},
            {"role": "user", "content": text},
        ],
    }
    headers = {"Authorization": f"Bearer {token}", "User-Agent": USER_AGENT} if token else {"User-Agent": USER_AGENT}
    return call(
        session, "POST", f"{base}/chat/completions",
        label=label, json=payload, headers=headers,
    )


def extract_translation(body) -> str:
    if not isinstance(body, dict):
        return ""
    choices = body.get("choices") or []
    if not choices:
        return ""
    message = choices[0].get("message") or {}
    content = message.get("content")
    if isinstance(content, str):
        return content.strip()
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, dict) and isinstance(part.get("text"), str):
                parts.append(part["text"])
        return "".join(parts).strip()
    return ""


def synthesize(session, base, token, text, voice, out_path, label):
    payload = {
        "input": text,
        "voice_id": voice,
        "response_format": "mp3",
    }
    headers = {"Authorization": f"Bearer {token}", "User-Agent": USER_AGENT} if token else {"User-Agent": USER_AGENT}
    started = time.perf_counter()
    try:
        response = session.post(
            f"{base}/audio/speech", json=payload, headers=headers, timeout=180,
        )
    except requests.RequestException as exc:
        print(f"  {label}: EXCEPTION -> {exc}")
        return 0, None, time.perf_counter() - started

    elapsed = time.perf_counter() - started
    print(f"  {label}: HTTP {response.status_code} in {elapsed:.2f}s, {len(response.content)} bytes")
    if response.status_code != 200:
        print(f"    body: {response.text[:300]}")
        return response.status_code, None, elapsed

    Path(out_path).write_bytes(response.content)
    return 200, Path(out_path), elapsed


def chunk_text(text: str, limit: int = 180) -> list[str]:
    """Split on sentence boundaries so each piece stays a natural line."""
    if len(text) <= limit:
        return [text] if text.strip() else []
    pieces, current = [], ""
    for part in text.replace("\n", " ").split("。"):
        part = part.strip()
        if not part:
            continue
        candidate = f"{current}。{part}" if current else part
        if len(candidate) > limit and current:
            pieces.append(current + "。")
            current = part
        else:
            current = candidate
    if current:
        pieces.append(current + "。")
    return pieces


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--audio", required=True, help="WAV file to use as the source audio")
    parser.add_argument("--base", default=os.environ.get("GATEWAY_URL", DEFAULT_BASE),
                        help=f"Gateway base URL (default {DEFAULT_BASE})")
    parser.add_argument("--token", default=None, help="Gateway token (default: GATEWAY_TOKEN env or .env)")
    parser.add_argument("--voice", default=DEFAULT_VOICE, help=f"Voice id (default {DEFAULT_VOICE})")
    parser.add_argument("--outdir", default=".", help="Where to write the generated audio")
    parser.add_argument("--target", default="Chinese", help="Target language for the translation")
    args = parser.parse_args()

    audio_path = Path(args.audio)
    if not audio_path.is_file():
        print(f"No such audio file: {audio_path}", file=sys.stderr)
        return 2

    token = load_token(args.token)
    base = args.base.rstrip("/")

    print(f"Gateway : {base}")
    print(f"Token   : {'present (' + str(len(token)) + ' chars)' if token else 'MISSING'}")
    print(f"Audio   : {audio_path} ({audio_path.stat().st_size} bytes)")
    print(f"Voice   : {args.voice}")
    print()

    session = requests.Session()
    results = {}

    # 0. Health, so a failure later is not blamed on the wrong thing.
    print("[0] health")
    status, body, _ = call(session, "GET", base.replace("/v1", "") + "/health", label="health")
    if status != 200:
        print("  The gateway did not answer /health. Stopping here.")
        return 1
    health = body if isinstance(body, dict) else {}
    translate_state = (health.get("translate") or {})
    print(f"    whisper device : {(health.get('whisper') or {}).get('device')}")
    print(f"    indextts       : {(health.get('indextts') or {}).get('version')} enabled={(health.get('indextts') or {}).get('enabled')}")
    print(f"    translate      : {translate_state.get('status')} model={translate_state.get('model')}")
    print(f"    voices         : {len(health.get('voices') or [])}")
    print()

    # 1. Transcribe the Bilibili clip.
    print("[1] transcribe the Bilibili clip (English source)")
    status, body, asr_time = transcribe(session, base, token, audio_path, "transcriptions")
    if status != 200:
        print(f"  Failed with HTTP {status}: {json.dumps(body, ensure_ascii=False)[:400]}")
        return 1
    source_text = ""
    if isinstance(body, dict):
        source_text = (body.get("text") or "").strip()
        if not source_text and isinstance(body.get("segments"), list):
            source_text = " ".join(
                str(seg.get("text", "")) for seg in body["segments"]
            ).strip()
    results["asr_seconds"] = round(asr_time, 2)
    results["source_text"] = source_text
    print(f"    recognised {len(source_text)} characters in {asr_time:.2f}s")
    print(f"    text: {source_text[:300]}")
    print()

    if not source_text:
        print("  Nothing was recognised, so there is nothing to translate. Stopping here.")
        return 1

    # 2. Translate it.
    print(f"[2] translate to {args.target}")
    status, body, translate_time = translate(session, base, token, source_text, "chat/completions")
    if status != 200:
        print(f"  Failed with HTTP {status}: {json.dumps(body, ensure_ascii=False)[:400]}")
        return 1
    translated = extract_translation(body)
    results["translate_seconds"] = round(translate_time, 2)
    results["translated_text"] = translated
    print(f"    translated in {translate_time:.2f}s")
    print(f"    text: {translated[:300]}")
    print()

    # 3. Synthesise the translation, in the chunk sizes the extension uses.
    print("[3] synthesise the translation")
    outdir = Path(args.outdir)
    outdir.mkdir(parents=True, exist_ok=True)
    pieces = chunk_text(translated) or [translated]
    print(f"    {len(pieces)} chunk(s) to synthesise")

    audio_files = []
    tts_total = 0.0
    for index, piece in enumerate(pieces, start=1):
        out_path = outdir / f"bili_e2e_{index:02d}.mp3"
        status, path, tts_time = synthesize(
            session, base, token, piece, args.voice, out_path, f"speech[{index}]",
        )
        tts_total += tts_time
        if status == 200 and path is not None:
            audio_files.append(path)
        else:
            print(f"    chunk {index} failed, continuing")
    results["tts_seconds"] = round(tts_total, 2)
    results["tts_chunks"] = len(pieces)
    print()

    if not audio_files:
        print("  No audio was produced, so the round trip cannot run. Stopping here.")
        return 1

    # 4. Round trip: transcribe the synthesised Chinese again.
    print("[4] round trip - transcribe the synthesised Chinese")
    combined = outdir / "bili_e2e_zh.wav"
    if len(audio_files) == 1:
        combined.write_bytes(audio_files[0].read_bytes())
    else:
        print("    (several chunks were produced; concatenating them needs ffmpeg)")
        print(f"    the individual chunks are in {outdir} - transcribe them one by one")

    status, body, rt_time = transcribe(session, base, token, audio_files[0], "round-trip")
    if status == 200 and isinstance(body, dict):
        round_text = (body.get("text") or "").strip()
        results["roundtrip_seconds"] = round(rt_time, 2)
        results["roundtrip_text"] = round_text
        print(f"    heard back: {round_text[:300]}")
        has_han = any("一" <= ch <= "鿿" for ch in round_text)
        print(f"    contains Chinese characters: {has_han}")
        results["roundtrip_is_chinese"] = has_han
    print()

    print("=" * 60)
    print("SUMMARY")
    print("=" * 60)
    for key, value in results.items():
        if key.endswith("_text"):
            value = str(value)[:120]
        print(f"  {key:26} {value}")
    print()
    print("The chunk timings above are what the extension waits for. The first")
    print("chunk decides how long the picture is held back in buffered mode.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
