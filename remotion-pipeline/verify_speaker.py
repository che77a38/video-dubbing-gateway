#!/usr/bin/env python3
"""Measure speaker similarity between a reference clip and a synthesized clip.

Uses the ERes2NetV2 speaker-verification model that ships with GPT-SoVITS
(GPT_SoVITS/pretrained_models/sv/pretrained_eres2netv2w24s4ep4.ckpt).

Cosine similarity of the embeddings is the standard speaker-similarity score:
  ~0.0  -> different speakers
  >0.5  -> clearly the same speaker
  >0.75 -> strong match
"""

import os
import sys

import numpy as np
import soundfile as sf
import torch

ROOT = r"D:\project\FORai\voice-clone\GPT-SoVITS-main"
os.chdir(ROOT)
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "GPT_SoVITS"))
sys.path.insert(0, os.path.join(ROOT, "GPT_SoVITS", "eres2net"))

from GPT_SoVITS.sv import SV  # noqa: E402


def load_16k(path: str, device: str = "cpu") -> torch.Tensor:
    audio, sr = sf.read(path, dtype="float32")
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    if sr != 16000:
        import librosa

        audio = librosa.resample(audio, orig_sr=sr, target_sr=16000)
    return torch.from_numpy(audio).unsqueeze(0).to(device)


def cosine(a: torch.Tensor, b: torch.Tensor) -> float:
    return float(
        torch.nn.functional.cosine_similarity(
            a.float().flatten(), b.float().flatten(), dim=0
        )
    )


def main() -> int:
    if len(sys.argv) < 3:
        print("usage: verify_speaker.py <reference.wav> <synthesized.wav> [more.wav ...]")
        return 2

    ref_path = sys.argv[1]
    device = "cuda" if torch.cuda.is_available() else "cpu"
    print(f"device: {device}")

    sv = SV(device=device, is_half=False)

    ref_emb = sv.compute_embedding3(load_16k(ref_path, device))
    print(f"reference: {ref_path}")
    print(f"{'candidate':<50} {'cosine':>8}  verdict")
    print("-" * 78)

    for cand in sys.argv[2:]:
        emb = sv.compute_embedding3(load_16k(cand, device))
        score = cosine(ref_emb, emb)
        if score > 0.75:
            verdict = "STRONG match"
        elif score > 0.5:
            verdict = "same speaker"
        elif score > 0.3:
            verdict = "weak match"
        else:
            verdict = "different speaker"
        print(f"{os.path.basename(cand):<50} {score:>8.4f}  {verdict}")

    return 0


if __name__ == "__main__":
    sys.exit(main())
