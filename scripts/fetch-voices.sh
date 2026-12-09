#!/usr/bin/env bash
# Fetch the reference clips that make up the voice and emotion library.
#
# IndexTTS has no built-in preset voices: every voice is a zero-shot clone of
# one reference recording. This script drops a starter set into models/voices/
# and models/emotions/ so the gateway has something to work with out of the box.
#
# The clips are the official IndexTTS example set, mirrored on the IndexTeam
# demo Space - the same place the upstream WebUI pulls them from. They are
# clean single-speaker recordings.
#
# All of them speak Mandarin. IndexTTS has no preset voices and no text-only
# mode, so a non-Chinese dub needs a non-Chinese reference recording. The
# upstream demo sites publish their own reference prompts per language, and
# this script pulls those too: English, Japanese, Spanish and Arabic.
#
# Reference length matters: upstream recommends 3-30 seconds, and IndexTTS
# cuts a reference at 15s. The clips below range from 1.5s to 16s. The short
# ones still work, but a longer reference gives the clone more to go on.
#
#   ./scripts/fetch-voices.sh          # download the starter set
#   ./scripts/fetch-voices.sh --list   # show what is on offer
#
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
VOICES_DIR="$ROOT/models/voices"
EMOTIONS_DIR="$ROOT/models/emotions"
mkdir -p "$VOICES_DIR" "$EMOTIONS_DIR"

# Official upstream location. hf-mirror.com works as a fallback.
BASE="https://huggingface.co/spaces/IndexTeam/IndexTTS-2-Demo/resolve/main/examples"
MIRROR="https://hf-mirror.com/spaces/IndexTeam/IndexTTS-2-Demo/resolve/main/examples"

# The multilingual references come from the upstream demo sites. The 1.x one
# serves plain WAV, the 2.5 one serves AAC.
RAW_BASE="https://raw.githubusercontent.com/index-tts/index-tts.github.io/main"
PAGES25_BASE="https://index-tts.github.io/index-tts2-5.github.io"

# name|remote file|note
#
# Every clip in the upstream set speaks Mandarin -- this was checked by
# transcribing all of them, not by reading the file names. The names below
# therefore only differ in speaker and length, never in language.
#
# The reference clip is what IndexTTS clones, so its LANGUAGE is what the
# dubbed line will sound like. A Chinese reference asked to speak English
# produces accented English at best.
VOICES=(
  "default|voice_01.wav|zh, female, 2.4s"
  "zh_female_1|voice_07.wav|zh, female, 2.0s"
  "zh_female_2|voice_11.wav|zh, female, 7.9s"
  "zh_female_3|voice_12.wav|zh, female, 2.7s"
  "zh_female_4|voice_08.wav|zh, female, 1.5s"
  "zh_male_1|voice_03.wav|zh, male, 2.1s"
  "zh_male_2|voice_05.wav|zh, male, 8.4s"
  "zh_male_3|voice_02.wav|zh, male, 2.9s"
  "zh_male_4|voice_04.wav|zh, male, 2.3s"
  "zh_long_1|voice_06.wav|zh, male, 6.2s"
  "zh_long_2|voice_09.wav|zh, female, 10.2s"
)

EMOTIONS=(
  "sad|emo_sad.wav|sad"
)

# --- Multilingual references -------------------------------------------------
#
# The IndexTTS demo sites publish their own reference prompts per language.
# They are the upstream project's own assets, which is the closest thing to an
# official multilingual voice library that exists.
#
# Two formats are in play:
#   * .wav  -- the IndexTTS 1.x Pages repo, served from raw.githubusercontent.com
#   * .aac  -- the IndexTTS-2.5 Pages repo, which needs an ffmpeg conversion
#
# name|remote path|note
MULTILINGUAL_WAV=(
  "en_male_1|examples_part2/Prompt/Speaker_1.wav|en, male, 4.9s"
  "en_female_1|examples_part2/Prompt/Speaker_2.wav|en, female, 16.5s"
  "en_male_2|examples_part2/Prompt/Speaker_7.wav|en, male, 11.8s"
  "en_female_2|examples_part2/Prompt/Speaker_12.wav|en, female, 5.5s"
)

MULTILINGUAL_AAC=(
  "ja_female_1|ex1/ja_336/prompt_ja_336.aac|ja, female, 8.4s"
  "ja_female_2|ex2/ja/happy_audio_prompt.aac|ja, female, 8.1s"
  "ja_female_3|ex1/ja_390/audio_prompt.aac|ja, female, 12.4s"
  "ja_male_1|ex2/ar/Ja_M_1_Angry.aac|ja, male, 6.1s"
  "ja_male_2|ex1/ja_428/prompt_audio_428.aac|ja, male, 7.7s"
  "ja_male_3|ex2/ja/guilty_audio_prompt.aac|ja, male, 10.8s"
  "es_female_1|ex2/es/neutral_audio_prompt.aac|es, female, 10.0s"
  "es_female_2|ex2/es/happy_audio_prompt.aac|es, female, 15.3s"
  "es_male_1|ex2/es/surprise_audio_prompt.aac|es, male, 11.3s"
  "es_male_2|ex2/es/excited_audio_prompt.aac|es, male, 11.0s"
  "ar_female_1|ex2/ar/Ar_F_1_Happy.aac|ar, female, 5.6s"
  "ar_female_2|ex2/ar/Ar_F_2_Sad.aac|ar, female, 4.4s"
  "ar_male_1|ex2/ar/Ar_M_1_Angry.aac|ar, male, 4.9s"
  "ar_male_2|ex2/ar/Ar_M_2_Neutral.aac|ar, male, 3.5s"
)

if [ "${1:-}" = "--list" ]; then
  echo "Voices (Mandarin):"
  for entry in "${VOICES[@]}"; do
    printf '  %-14s %-22s %s\n' "${entry%%|*}" "$(echo "$entry" | cut -d'|' -f3)" "$(echo "$entry" | cut -d'|' -f2)"
  done
  echo
  echo "Voices (other languages):"
  for entry in "${MULTILINGUAL_WAV[@]}" "${MULTILINGUAL_AAC[@]}"; do
    printf '  %-14s %-22s %s\n' "${entry%%|*}" "$(echo "$entry" | cut -d'|' -f3)" "$(echo "$entry" | cut -d'|' -f2)"
  done
  echo
  echo "Emotions:"
  for entry in "${EMOTIONS[@]}"; do
    printf '  %-14s %-16s %s\n' "${entry%%|*}" "$(echo "$entry" | cut -d'|' -f3)" "$(echo "$entry" | cut -d'|' -f2)"
  done
  exit 0
fi

fetch() {
  local remote="$1" dest="$2"
  if [ -s "$dest" ]; then
    echo "  keep     $(basename "$dest")"
    return 0
  fi
  echo "  fetch    $(basename "$dest")"
  local ok=0
  for base in "$BASE" "$MIRROR"; do
    # curl's own --retry does not cover a dropped TLS handshake, so the
    # attempt is looped here instead.
    for attempt in 1 2 3; do
      if curl -fsSL --connect-timeout 20 -o "$dest.part" "$base/$remote"; then
        # Guard against an HTML error page saved as audio.
        if [ "$(wc -c <"$dest.part")" -ge 4096 ]; then
          mv "$dest.part" "$dest"
          ok=1
          break
        fi
      fi
      rm -f "$dest.part"
      if [ "$attempt" -lt 3 ]; then sleep $((attempt * 2)); fi
    done
    [ "$ok" -eq 1 ] && break
  done
  if [ "$ok" -eq 0 ]; then
    echo "  FAILED   $(basename "$dest") <- $remote"
    return 1
  fi
}

echo "Voices -> $VOICES_DIR"
failed=0
for entry in "${VOICES[@]}"; do
  name="${entry%%|*}"; remote="${entry#*|}"; remote="${remote%%|*}"
  fetch "$remote" "$VOICES_DIR/$name.wav" || failed=1
done

echo
echo "Emotions -> $EMOTIONS_DIR"
for entry in "${EMOTIONS[@]}"; do
  name="${entry%%|*}"; remote="${entry#*|}"; remote="${remote%%|*}"
  fetch "$remote" "$EMOTIONS_DIR/$name.wav" || failed=1
done

# The multilingual references live in two different upstream repositories.
fetch_raw() {
  local remote="$1" dest="$2" base="$3"
  if [ -s "$dest" ]; then
    echo "  keep     $(basename "$dest")"
    return 0
  fi
  echo "  fetch    $(basename "$dest")"
  for attempt in 1 2 3; do
    if curl -fsSL --connect-timeout 20 -o "$dest.part" "$base/$remote" \
      && [ "$(wc -c <"$dest.part")" -ge 4096 ]; then
      mv "$dest.part" "$dest"
      return 0
    fi
    rm -f "$dest.part"
    if [ "$attempt" -lt 3 ]; then sleep $((attempt * 2)); fi
  done
  echo "  FAILED   $(basename "$dest") <- $remote"
  return 1
}

# The 2.5 demo site publishes AAC, which the gateway cannot read directly.
# ffmpeg turns it into the mono 48 kHz PCM that IndexTTS expects.
fetch_aac() {
  local remote="$1" dest="$2"
  if [ -s "$dest" ]; then
    echo "  keep     $(basename "$dest")"
    return 0
  fi
  echo "  fetch    $(basename "$dest")"
  if ! command -v ffmpeg >/dev/null 2>&1; then
    echo "  SKIP     $(basename "$dest") (ffmpeg is not installed)"
    return 0
  fi
  local tmp="$dest.part.aac" ok=0
  # curl's own --retry does not cover a dropped TLS handshake, which the
  # GitHub Pages site does occasionally, so the attempt is looped here.
  for attempt in 1 2 3 4; do
    if curl -fsSL --connect-timeout 20 -o "$tmp" "$PAGES25_BASE/$remote" \
      && [ "$(wc -c <"$tmp")" -ge 4096 ]; then
      ok=1
      break
    fi
    rm -f "$tmp"
    if [ "$attempt" -lt 4 ]; then
      sleep $((attempt * 2))
    fi
  done
  if [ "$ok" -eq 0 ]; then
    echo "  FAILED   $(basename "$dest") <- $remote"
    return 1
  fi
  if ! ffmpeg -y -loglevel error -i "$tmp" -ar 48000 -ac 1 -c:a pcm_s16le "$dest" 2>/dev/null; then
    rm -f "$tmp" "$dest"
    echo "  FAILED   $(basename "$dest") (ffmpeg could not decode it)"
    return 1
  fi
  rm -f "$tmp"
  return 0
}

echo
echo "Voices (English) -> $VOICES_DIR"
for entry in "${MULTILINGUAL_WAV[@]}"; do
  name="${entry%%|*}"; remote="${entry#*|}"; remote="${remote%%|*}"
  fetch_raw "$remote" "$VOICES_DIR/$name.wav" "$RAW_BASE" || failed=1
done

echo
echo "Voices (other languages) -> $VOICES_DIR"
for entry in "${MULTILINGUAL_AAC[@]}"; do
  name="${entry%%|*}"; remote="${entry#*|}"; remote="${remote%%|*}"
  fetch_aac "$remote" "$VOICES_DIR/$name.wav" || failed=1
done

echo
count_voices=$(find "$VOICES_DIR" -name '*.wav' | wc -l | tr -d ' ')
count_emotions=$(find "$EMOTIONS_DIR" -name '*.wav' | wc -l | tr -d ' ')
echo "Ready: $count_voices voice(s), $count_emotions emotion(s)."

if [ "$failed" -ne 0 ]; then
  echo
  echo "Some clips did not download. The gateway still works with whatever is here;"
  echo "you can also drop your own .wav files into these folders at any time."
  exit 0
fi
