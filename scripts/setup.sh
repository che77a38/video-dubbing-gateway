#!/usr/bin/env bash
# One-shot setup for the dubbing gateway host (the 5070Ti box).
#
# It is safe to re-run: every step checks whether it already happened.
#
#   bash scripts/setup.sh
#
# Run it from the repository root after cloning.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "${ROOT}"

say() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m!!  %s\033[0m\n' "$*"; }
die() { printf '\033[1;31m!!  %s\033[0m\n' "$*" >&2; exit 1; }

# --------------------------------------------------------------------------
say "Checking the toolchain"
# --------------------------------------------------------------------------
command -v docker >/dev/null 2>&1 || die "docker is not on PATH. Install Docker Desktop (WSL2 backend) and enable 'Use the WSL 2 based engine' in Settings -> General."

docker compose version >/dev/null 2>&1 || die "docker compose (v2) is required."

if [ ! -f .env ]; then
  cp .env.example .env
  say "Created .env from .env.example"
else
  say ".env already exists, keeping it"
fi

# --------------------------------------------------------------------------
say "Generating the gateway token"
# --------------------------------------------------------------------------
TOKEN="$(grep -E '^GATEWAY_TOKEN=' .env | head -1 | cut -d= -f2- || true)"
if [ -z "${TOKEN}" ]; then
  if command -v openssl >/dev/null 2>&1; then
    NEW_TOKEN="$(openssl rand -hex 32)"
  else
    NEW_TOKEN="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  fi
  # Portable in-place edit (sed -i differs between GNU and BSD).
  awk -v tok="${NEW_TOKEN}" 'BEGIN{done=0} /^GATEWAY_TOKEN=/{if(!done){print "GATEWAY_TOKEN=" tok; done=1}} !/^GATEWAY_TOKEN=/{print}' .env > .env.tmp
  mv .env.tmp .env
  say "Generated a gateway token:"
  printf '    %s\n' "${NEW_TOKEN}"
  printf '\n    Copy this into the extension: Options -> Self-hosted gateway -> Token\n\n'
else
  say "Gateway token already set, keeping it"
fi

# --------------------------------------------------------------------------
say "Filling in the translation provider"
# --------------------------------------------------------------------------
if grep -qE '^TRANSLATE_API_KEY=.+' .env; then
  say "TRANSLATE_API_KEY already set"
else
  warn "TRANSLATE_API_KEY is empty."
  printf '    Set it in .env (MiniMax, DeepSeek, Ollama, ...) or the gateway will\n'
  printf '    answer 503 on /chat/completions.\n'
fi

# --------------------------------------------------------------------------
say "Checking GPU access"
# --------------------------------------------------------------------------
if docker run --rm --gpus all nvidia/cuda:12.8.1-base-ubuntu22.04 nvidia-smi >/dev/null 2>&1; then
  say "The container can see the GPU"
else
  warn "The container could not see the GPU."
  printf '    Check: Docker Desktop -> Settings -> General -> "Use the WSL 2 based engine",\n'
  printf '    then restart Docker Desktop and run:\n'
  printf '      docker run --rm --gpus all nvidia/cuda:12.8.1-base-ubuntu22.04 nvidia-smi\n'
fi

# --------------------------------------------------------------------------
say "Downloading the IndexTTS checkpoint"
# --------------------------------------------------------------------------
if [ -f models/index-tts-2.5/config.yaml ] || [ -f models/index-tts-2.5/config.json ]; then
  say "Checkpoint already present, skipping the download"
else
  bash scripts/download-models.sh || warn "The model download failed. Run scripts/download-models.sh again later."
fi

# --------------------------------------------------------------------------
say "Checking the voice clips"
# --------------------------------------------------------------------------
mkdir -p models/voices models/emotions

if ls models/voices/*.wav >/dev/null 2>&1; then
  say "Voice clips found: $(ls models/voices/*.wav | wc -l | tr -d ' ')"
else
  # Nothing there yet, so pull the starter set. It is the upstream sample
  # voices plus the official English, Japanese, Spanish and Arabic
  # reference prompts. The fetch is best-effort: a machine without a route
  # to the internet still works, it just has no voices.
  warn "No voice clip in models/voices/ - fetching the starter set."
  if bash scripts/fetch-voices.sh; then
    say "Voice clips installed: $(ls models/voices/*.wav 2>/dev/null | wc -l | tr -d ' ')"
  else
    warn "The voice download did not finish."
    printf '    Put a 10-30 second clean recording at models/voices/default.wav.\n'
    printf '    IndexTTS clones the speaker from that file, so this is what makes the\n'
    printf '    dubbing sound natural.\n'
  fi
fi

if ls models/emotions/*.wav >/dev/null 2>&1; then
  say "Emotion clips found: $(ls models/emotions/*.wav | wc -l | tr -d ' ')"
else
  say "No emotion clips yet - the voices keep their own delivery until you add some."
  printf '    Run scripts/fetch-voices.sh to pull emotion references too.\n'
fi

# --------------------------------------------------------------------------
say "Starting the gateway"
# --------------------------------------------------------------------------
docker compose up -d --build

say "Waiting for the gateway to answer"
for i in $(seq 1 60); do
  if curl -fsS http://localhost:8000/health >/dev/null 2>&1; then
    say "The gateway is up"
    curl -sS http://localhost:8000/health
    printf '\n'
    break
  fi
  sleep 2
done

cat <<'NEXT'

--------------------------------------------------------------------
Next steps

1. Find this machine's LAN address so the Mac can reach it:
     ipconfig

2. In Chrome on the Mac: chrome://extensions -> developer mode ->
   Load unpacked -> pick lumeo/dist/chrome

3. Extension options -> Self-hosted gateway:
     Gateway URL : http://<this-machine-ip>:8000/v1
     Token       : the token printed above

4. Play a video, then press Start in the extension.

  5. Start the watchdog, so the two services come back if they stop:

       python3 scripts/keep-the-gateway-up.py --loop --every 60

     They are started by hand, and a process started that way lives only
     as long as the session that started it. The watchdog brings them
     back if they stop, but it is a process too: to have them survive a
     restart, install them as services. See docs/WINDOWS-SERVICE.md.

--------------------------------------------------------------------
NEXT
