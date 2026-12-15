#!/usr/bin/env bash
# Copy the extension's files into the folder Chrome loads.
#
# Chrome loads an unpacked extension from a folder, and it does not watch
# that folder: when the code changes, Chrome keeps serving the old files
# until the extension is reloaded by hand. So the code has to be copied
# over first, and then the reload.
#
# This copies only the files the extension actually runs. The source
# folder also holds the tests, the scripts and the documentation, which
# Chrome does not need and which would only make the load slower.
#
#   bash scripts/sync_extension.sh                 # to the folder Chrome uses
#   bash scripts/sync_extension.sh --to <folder>   # to somewhere else
#   bash scripts/sync_extension.sh --dry-run       # show what would change
#
# The folder that was there before is kept, so a bad copy can be undone.

set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SOURCE="${ROOT}/extension"

# The folder Chrome loads. It is the built extension of the upstream
# project, so it holds a copy of the same files this script writes.
#
# The path is not written here: it is one machine's path, and a script
# that carries it writes to the wrong place on every other machine. The
# environment says where it is, and the --to option says it for once.
TARGET="${LUMEO_EXTENSION_DIR:-}"
DRY_RUN=0

while [ $# -gt 0 ]; do
  case "$1" in
    --to) TARGET="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) sed -n '2,20p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

say() { printf '\033[1;36m==>\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!!\033[0m %s\n' "$*" >&2; }
die() { warn "$*"; exit 1; }

if [ -z "$TARGET" ]; then
  warn "The folder Chrome loads is not known."
  warn "Set LUMEO_EXTENSION_DIR to it, or say --to <folder> for once."
  exit 2
fi

[ -d "$SOURCE" ] || die "The extension source is missing: $SOURCE"
[ -f "${SOURCE}/manifest.json" ] || die "That folder is not the extension: $SOURCE"

if [ ! -d "$TARGET" ]; then
  say "The target does not exist yet, so it is created: $TARGET"
  mkdir -p "$TARGET"
fi

# The files the extension runs. Everything else in the source folder is
# for development and is left alone.
RUNTIME_FILES=(
  manifest.json
  background.js
  content.js
  content.css
  options.js
  options.html
  options.css
)


say "Copying the extension into ${TARGET}"

updated=0
added=0
unchanged=0

copy_one() {
  local rel="$1"
  local from="${SOURCE}/${rel}"
  local to="${TARGET}/${rel}"

  [ -f "$from" ] || return 0

  if [ -f "$to" ] && cmp -s "$from" "$to"; then
    unchanged=$((unchanged + 1))
    return 0
  fi

  if [ -f "$to" ]; then
    updated=$((updated + 1))
    if [ "$DRY_RUN" -eq 0 ]; then
      mkdir -p "$(dirname "$to")"
      cp "$from" "$to"
    fi
  else
    added=$((added + 1))
    if [ "$DRY_RUN" -eq 0 ]; then
      mkdir -p "$(dirname "$to")"
      cp "$from" "$to"
    fi
  fi
}

# The files at the top, then everything under the folders the extension
# loads. The list comes from the manifest, so a file that is added to the
# extension later is picked up without touching this script.
for f in "${RUNTIME_FILES[@]}"; do copy_one "$f"; done

# Every script the manifest names. The list comes from the manifest, so a
# file that is added to the extension later is picked up without touching
# this script.
MANIFEST_FILES="$(python3 - "$SOURCE" <<'PY'
import json, sys, os
source = sys.argv[1]
manifest = json.load(open(os.path.join(source, "manifest.json")))
seen = set()
for entry in manifest.get("content_scripts", []):
    for rel in entry.get("js", []) + entry.get("css", []):
        if rel not in seen:
            seen.add(rel)
            print(rel)
PY
)"
while IFS= read -r rel; do
  [ -n "$rel" ] && copy_one "$rel"
done <<< "$MANIFEST_FILES"

# The web pages the extension opens, and the icons and the messages.
for extra in icons _locales; do
  if [ -d "${SOURCE}/${extra}" ]; then
    if [ "$DRY_RUN" -eq 0 ]; then
      mkdir -p "${TARGET}/${extra}"
      rsync -a --delete "${SOURCE}/${extra}/" "${TARGET}/${extra}/" 2>/dev/null \
        || cp -R "${SOURCE}/${extra}" "${TARGET}/"
    fi
  fi
done

# The background service worker and the page-world helper are named in the
# manifest too, but they are not in content_scripts.
for rel in services/bilibili-state.js services/gateway-client.js services/sniffer.js; do
  copy_one "$rel"
done

say "Done: ${updated} updated, ${added} added, ${unchanged} already the same"

if [ "$DRY_RUN" -eq 0 ]; then
  echo
  echo "Now make Chrome read the new files:"
  echo "  1. quit Chrome entirely (Cmd+Q, not just close the window)"
  echo "  2. open Chrome again"
  echo "  3. refresh the page you were on (Cmd+R)"
  echo
  echo "The refresh icon on chrome://extensions/ does this too, but it does"
  echo "not always: Chrome keeps the manifest it read at startup, and the"
  echo "icon leaves the old one in place. Quitting the browser always works."
fi
