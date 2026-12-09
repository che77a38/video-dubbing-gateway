#!/usr/bin/env bash
# Build the patched extension from source and refresh release/ artifacts.
#
# The extension source lives in lumeo/ on a branch of the upstream project.
# The repository ships the built zip so a user does not need Node; this
# script is for the maintainer who wants to rebuild it.
#
#   bash scripts/build-extension.sh
#
# Run it from the repository root.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "${ROOT}"

say() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
die() { printf '\033[1;31m!!  %s\033[1;31m\n' "$*" >&2; exit 1; }

say "Checking the toolchain"
command -v node >/dev/null 2>&1 || die "node is not on PATH (Node 18+ required)."
command -v npm >/dev/null 2>&1 || die "npm is not on PATH."

[ -d lumeo ] || die "lumeo/ is missing. Clone the extension source there first."
cd lumeo

say "Installing the extension dependencies"
[ -d node_modules ] || npm install

say "Running the extension tests"
npm test

say "Building the extension packages"
node scripts/build-targets.mjs

say "Refreshing release/"
mkdir -p ../release
cp dist/lumeo-v2.0.9-chrome.zip ../release/
cd ../release
SHA="$(shasum -a 256 lumeo-v2.0.9-chrome.zip | cut -d' ' -f1)"
echo "${SHA}  lumeo-v2.0.9-chrome.zip" > SHA256SUMS.txt
printf '\n\033[1;32m==> Done\033[0m\n'
printf '    release/lumeo-v2.0.9-chrome.zip\n'
printf '    sha256 %s\n' "${SHA}"
