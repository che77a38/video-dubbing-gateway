#!/usr/bin/env bash
# Download the IndexTTS-2.5 checkpoint into ./models/index-tts-2.5
#
# Usage (on the 5070Ti Windows box, inside WSL2 or Git Bash):
#   bash scripts/download-models.sh
#
# Windows users can also run this from PowerShell with huggingface-cli:
#   hf download IndexTeam/IndexTTS-2.5 --local-dir models/index-tts-2.5

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TARGET="${ROOT}/models/index-tts-2.5"
REPO="${INDEXTTS_REPO:-IndexTeam/IndexTTS-2.5}"

mkdir -p "${TARGET}"

echo "==> Downloading ${REPO} into ${TARGET}"

# hf-mirror.com is the reliable mirror from mainland China.
if [ -z "${HF_ENDPOINT:-}" ]; then
  export HF_ENDPOINT="https://hf-mirror.com"
  echo "    HF_ENDPOINT=${HF_ENDPOINT}"
fi

if command -v hf >/dev/null 2>&1; then
  hf download "${REPO}" --local-dir "${TARGET}"
elif command -v huggingface-cli >/dev/null 2>&1; then
  huggingface-cli download "${REPO}" --local-dir "${TARGET}"
else
  echo "!! Neither 'hf' nor 'huggingface-cli' is on PATH."
  echo "   Install with: pip install -U 'huggingface_hub[cli]'"
  echo "   Or download manually from https://huggingface.co/${REPO}"
  exit 1
fi

echo
echo "==> Checkpoint files:"
ls -la "${TARGET}" | head -40

if [ ! -f "${TARGET}/config.yaml" ]; then
  echo
  echo "!! config.yaml not found in ${TARGET}."
  echo "   For IndexTTS-2 (not 2.5) set INDEXTTS_VERSION=2 and INDEXTTS_CHECKPOINTS"
  echo "   to a directory that contains config.yaml."
  exit 1
fi

echo
echo "==> Done. Restart the gateway:  docker compose restart gateway"
