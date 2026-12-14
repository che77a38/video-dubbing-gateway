#!/usr/bin/env python3
"""Generate Remotion scene audio with your own (cloned) voice.

Reads a scene script (JSON), synthesizes each scene with the local speech
service, then writes `audioConfig.ts` so Remotion can drive scene timing
from the generated audio.

Two backends:

  gateway  (default)
    The dubbing gateway on port 8000, which runs IndexTTS-2.5. The
    reference audio becomes a voice clip in the gateway's voices folder
    and the scene text is sent to /audio/speech.

  gptsovits
    The standalone GPT-SoVITS API on port 9880. Kept as a fallback.

The gateway measured better on speaker similarity for the same reference
and the same sentence, and it costs no extra GPU memory because its model
is already loaded. See the notes in docs/ASR-DEPLOY.md.

Scene script format (JSON):

    [
      {
        "id": "01-intro",
        "title": "开场",
        "text": "要合成的台词文本",
        "prompt_text": "参考音频里你实际说的一句话（可选，默认用 text）"
      },
      ...
    ]

Usage:
    python synthesize.py script.json --ref ref.wav --out public/audio
    python synthesize.py script.json --ref ref.wav --config src/audioConfig.ts
    python synthesize.py script.json --ref ref.wav --backend gptsovits
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.parse
import urllib.request

DEFAULT_API = "http://127.0.0.1:9880/tts"
DEFAULT_GATEWAY = "http://127.0.0.1:8000"
DEFAULT_FPS = 30
# A little breathing room at the end of each clip so speech never gets clipped.
TAIL_PAD_SECONDS = 0.35
# Where the gateway keeps its reference clips. It can be pointed elsewhere
# with the GATEWAY_VOICES_DIR environment variable, which matters when the
# gateway lives on another machine.
GATEWAY_VOICES_DIR = os.environ.get(
    "GATEWAY_VOICES_DIR", r"D:\project\FORai\video-dubbing-gateway\models\voices"
)

def probe_duration(path: str) -> float:
    """Return the duration of an audio file in seconds (ffprobe)."""
    result = subprocess.run(
        [
            "ffprobe",
            "-v",
            "quiet",
            "-show_entries",
            "format=duration",
            "-of",
            "default=noprint_wrappers=1:nokey=1",
            path,
        ],
        capture_output=True,
        text=True,
    )
    raw = result.stdout.strip()
    if not raw:
        raise RuntimeError(f"could not read duration of {path}")
    return float(raw)


def synthesize(
    api: str,
    text: str,
    prompt_text: str,
    ref_audio: str,
    out_path: str,
    text_lang: str = "zh",
    prompt_lang: str = "zh",
    speed: float = 1.0,
    text_split_method: str = "cut5",
    timeout: int = 900,
) -> None:
    """Call the GPT-SoVITS HTTP API and write the resulting WAV."""
    params = {
        "text": text,
        "text_lang": text_lang,
        "ref_audio_path": ref_audio,
        "prompt_lang": prompt_lang,
        "prompt_text": prompt_text,
        "text_split_method": text_split_method,
        "batch_size": "1",
        "media_type": "wav",
        # streaming_mode=false -> the API emits a correctly sized WAV header.
        "streaming_mode": "false",
        "speed": str(speed),
    }
    url = api + "?" + urllib.parse.urlencode(params)

    with urllib.request.urlopen(url, timeout=timeout) as response:
        payload = response.read()

    if len(payload) < 44 or payload[:4] != b"RIFF":
        raise RuntimeError(f"unexpected response from API ({len(payload)} bytes)")

    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)
    with open(out_path, "wb") as fh:
        fh.write(payload)


def _gateway_voice_id(ref_audio: str, voices_dir: str) -> str:
    """Put the reference clip in the gateway's voices folder and name it.

    The gateway picks a voice by the stem of a wav file in its voices
    folder, so the reference audio has to live there. It is copied rather
    than moved: the original is still the one the other backend uses.
    """
    stem = os.path.splitext(os.path.basename(ref_audio))[0]
    # The gateway filters a voice id down to alphanumerics and a few
    # marks, so anything else would be renamed under it and the file would
    # not be found.
    safe = "".join(ch for ch in stem if ch.isalnum() or ch in "-_.") or "myvoice"
    os.makedirs(voices_dir, exist_ok=True)
    target = os.path.join(voices_dir, f"{safe}.wav")
    if os.path.abspath(target) != os.path.abspath(ref_audio):
        shutil.copyfile(ref_audio, target)
    return safe


def synthesize_gateway(
    gateway: str,
    text: str,
    ref_audio: str,
    out_path: str,
    voices_dir: str = GATEWAY_VOICES_DIR,
    speed: float = 1.0,
    token: str = "",
    timeout: int = 900,
) -> None:
    """Call the dubbing gateway's speech endpoint and write the WAV.

    The gateway speaks with IndexTTS-2.5. The reference clip decides the
    timbre, so it is registered as a voice first.
    """
    voice_id = _gateway_voice_id(ref_audio, voices_dir)

    body = {
        "input": text,
        "voice_id": voice_id,
        "response_format": "wav",
        "speed": speed,
    }
    data = json.dumps(body).encode("utf-8")

    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"

    request = urllib.request.Request(
        gateway.rstrip("/") + "/audio/speech",
        data=data,
        headers=headers,
        method="POST",
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        payload = response.read()

    if len(payload) < 44 or payload[:4] != b"RIFF":
        raise RuntimeError(f"unexpected response from the gateway ({len(payload)} bytes)")

    os.makedirs(os.path.dirname(out_path) or ".", exist_ok=True)
    with open(out_path, "wb") as fh:
        fh.write(payload)


def write_audio_config(
    scenes: list[dict],
    config_path: str,
    fps: int,
    tail_frames: int = 60,
) -> None:
    """Write the Remotion audioConfig.ts that ties scene timing to audio length."""
    blocks = []
    for scene in scenes:
        blocks.append(
            "  {\n"
            f'    id: "{scene["id"]}",\n'
            f'    title: "{scene["title"]}",\n'
            f"    durationInFrames: {scene['frames']},\n"
            f'    audioFile: "{scene["file"]}",\n'
            f'    text: "{scene["text"]}",\n'
            "  }"
        )

    # Join with real newlines (never a literal "\n" inside an f-string).
    scenes_content = ",\n".join(blocks)

    content = f"""// AUTO-GENERATED by synthesize.py - do not edit by hand.
// Scene timing is derived from the length of each generated audio clip.

export interface SceneConfig {{
  id: string;
  title: string;
  durationInFrames: number;
  audioFile: string;
  text: string;
}}

export const SCENES: SceneConfig[] = [
{scenes_content},
];

// Frame index where each scene starts.
export function getSceneStart(sceneIndex: number): number {{
  return SCENES.slice(0, sceneIndex).reduce((sum, s) => sum + s.durationInFrames, 0);
}}

export const FPS = {fps};

// Head/tail padding so the first and last words are never cut off.
export const TOTAL_FRAMES =
  SCENES.reduce((sum, s) => sum + s.durationInFrames, 0) + {tail_frames};

export default SCENES;
"""

    os.makedirs(os.path.dirname(config_path) or ".", exist_ok=True)
    with open(config_path, "w", encoding="utf-8") as fh:
        fh.write(content)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("script", help="JSON file describing the scenes")
    parser.add_argument("--ref", required=True, help="reference audio for voice cloning")
    parser.add_argument(
        "--backend",
        choices=("gateway", "gptsovits"),
        default="gateway",
        help="which local speech service to use (default: gateway)",
    )
    parser.add_argument("--api", default=DEFAULT_API, help="GPT-SoVITS /tts endpoint")
    parser.add_argument(
        "--gateway", default=DEFAULT_GATEWAY, help="dubbing gateway base URL"
    )
    parser.add_argument(
        "--token", default=os.environ.get("GATEWAY_TOKEN", ""), help="gateway bearer token"
    )
    parser.add_argument(
        "--voices-dir",
        default=GATEWAY_VOICES_DIR,
        help="where the gateway keeps its reference clips",
    )
    parser.add_argument("--out", default="public/audio", help="directory for generated audio")
    parser.add_argument("--config", default="src/audioConfig.ts", help="audioConfig.ts output path")
    parser.add_argument("--fps", type=int, default=DEFAULT_FPS)
    parser.add_argument("--speed", type=float, default=1.0)
    parser.add_argument("--text-lang", default="zh")
    parser.add_argument("--prompt-lang", default="zh")
    parser.add_argument("--split", default="cut5", help="text split method")
    parser.add_argument("--force", action="store_true", help="regenerate existing clips")
    parser.add_argument("--skip-config", action="store_true", help="only generate audio")
    args = parser.parse_args()

    ref = os.path.abspath(args.ref)
    if not os.path.isfile(ref):
        print(f"error: reference audio not found: {ref}")
        return 1

    with open(args.script, "r", encoding="utf-8") as fh:
        raw = json.load(fh)

    scenes_in = []
    for i, item in enumerate(raw):
        scenes_in.append(
            {
                "id": item.get("id", f"scene-{i + 1:02d}"),
                "title": item.get("title", ""),
                "text": item["text"],
                "prompt_text": item.get("prompt_text", item["text"]),
            }
        )

    os.makedirs(args.out, exist_ok=True)
    results = []

    for i, scene in enumerate(scenes_in, 1):
        out_path = os.path.join(args.out, f"{scene['id']}.wav")
        prefix = f"[{i}/{len(scenes_in)}] {scene['id']}"

        if os.path.exists(out_path) and os.path.getsize(out_path) > 0 and not args.force:
            print(f"{prefix}: exists, skipping (use --force to regenerate)")
        else:
            print(f"{prefix}: synthesizing...", end=" ", flush=True)
            t0 = time.time()
            try:
                if args.backend == "gateway":
                    synthesize_gateway(
                        gateway=args.gateway,
                        text=scene["text"],
                        ref_audio=ref,
                        out_path=out_path,
                        voices_dir=args.voices_dir,
                        speed=args.speed,
                        token=args.token,
                    )
                else:
                    synthesize(
                        api=args.api,
                        text=scene["text"],
                        prompt_text=scene["prompt_text"],
                        ref_audio=ref,
                        out_path=out_path,
                        text_lang=args.text_lang,
                        prompt_lang=args.prompt_lang,
                        speed=args.speed,
                        text_split_method=args.split,
                    )
            except Exception as exc:  # noqa: BLE001
                print(f"FAILED: {exc}")
                print("\nGeneration stopped. Completed clips are kept; re-run to continue.")
                return 1
            print(f"ok ({time.time() - t0:.1f}s)")

        duration = probe_duration(out_path)
        padded = duration + TAIL_PAD_SECONDS
        frames = max(1, round(padded * args.fps))
        print(f"{prefix}: {duration:.2f}s -> {frames} frames")

        results.append(
            {
                "id": scene["id"],
                "title": scene["title"],
                "text": scene["text"],
                "file": f"{scene['id']}.wav",
                "duration": duration,
                "frames": frames,
            }
        )

    if not args.skip_config:
        write_audio_config(results, args.config, args.fps)
        total = sum(r["frames"] for r in results) + 60
        print(f"\nWrote {args.config} ({len(results)} scenes, {total} frames @ {args.fps}fps)")

    return 0


if __name__ == "__main__":
    sys.exit(main())
