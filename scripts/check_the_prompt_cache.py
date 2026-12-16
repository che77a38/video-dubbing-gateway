"""Does the prompt the gateway builds get cached?

The provider caches a prefix, in blocks of 128 tokens, and bills the
part that is not cached again with every chunk. So two things decide
what it saves:

  what stays the same from one chunk to the next, and how long it is

And the rule that is written down ("the system message has to stay the
same") says nothing about the second one. It was found by asking the
provider and reading what it said back, and the first number that came
out of that was worked out by dividing the characters by 3.6, and it was
wrong.

So this asks the provider itself. It needs a key and it costs a
little, so it is not part of the command that runs everything — it is
run on purpose.

    python scripts/check_the_prompt_cache.py
"""

from __future__ import annotations

import json
import os
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BASE = "http://192.168.31.188:8000/v1"

# The system message the gateway builds when nobody sends one.
THE_GATEWAY_S_ONE = (
    "You are a live dubbing translator. Translate the last line of the "
    "user's message into Chinese. Output ONLY that translation. No "
    "quotes, no commentary, no explanation, no labels. Do not translate "
    "or repeat the previous transcript. Preserve names, brand names, "
    "and technical terms verbatim. Copy every number exactly as written. "
    "Do not change its size and do not write it out in words. Write the "
    "translation in simplified characters."
)

# The one the extension sends: the same thing, and it is longer.
THE_EXTENSION_S_ONE = THE_GATEWAY_S_ONE + " " + (
    "The quick brown fox jumps over the lazy dog. " * 12
)


def the_token() -> str:
    env = ROOT / ".env"
    if not env.exists():
        return ""
    for line in env.read_text(encoding="utf-8", errors="replace").splitlines():
        if line.startswith("GATEWAY_TOKEN="):
            return line.split("=", 1)[1].strip().strip('"').strip("'")
    return ""


def ask(system: str, user: str, token: str) -> tuple[int, int]:
    """Ask once. Returns how many prompt tokens, and how many were cached."""
    body = json.dumps({
        "model": "MiniMax-M3.1-Flash",
        "messages": [
            {"role": "system", "content": system},
            {"role": "user", "content": user},
        ],
        "temperature": 0.2,
    }).encode("utf-8")
    request = urllib.request.Request(
        BASE + "/chat/completions", data=body, method="POST",
        headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(request, timeout=180) as answer:
        data = json.loads(answer.read().decode("utf-8"))
    usage = data.get("usage") or {}
    details = usage.get("prompt_tokens_details") or {}
    return int(usage.get("prompt_tokens") or 0), int(details.get("cached_tokens") or 0)


def main() -> int:
    token = the_token()
    if not token:
        print("GATEWAY_TOKEN is not in .env")
        return 2

    print("What the provider says about the cache.")
    print()

    print("  the gateway's own message, twice:")
    first = ask(THE_GATEWAY_S_ONE, "Translate only the last line:\nhello there", token)
    second = ask(THE_GATEWAY_S_ONE, "Translate only the last line:\nhello there", token)
    print(f"    the 1st time: prompt={first[0]}  cached={first[1]}")
    print(f"    the 2nd time: prompt={second[0]}  cached={second[1]}")

    print()
    print("  the extension's message, twice (it is longer):")
    third = ask(THE_EXTENSION_S_ONE, "Translate only the last line:\nhello there", token)
    fourth = ask(THE_EXTENSION_S_ONE, "Translate only the last line:\nhello there", token)
    print(f"    the 1st time: prompt={third[0]}  cached={third[1]}")
    print(f"    the 2nd time: prompt={fourth[0]}  cached={fourth[1]}")

    print()
    print("  and with the context in the system message (the way it was before):")
    with_context = THE_GATEWAY_S_ONE + "\nGlossary / user context: Previous transcript:\nline one"
    fifth = ask(with_context, "Translate only the last line:\nhello there", token)
    sixth = ask(with_context, "Translate only the last line:\nhello there", token)
    print(f"    the 1st time: prompt={fifth[0]}  cached={fifth[1]}")
    print(f"    the 2nd time: prompt={sixth[0]}  cached={sixth[1]}")

    print()
    print("  and with the context in the message with the sentence (the way it is now):")
    user_with = "Previous transcript:\nline one\nTranslate only the last line:\nhello there"
    seventh = ask(THE_GATEWAY_S_ONE, user_with, token)
    eighth = ask(THE_GATEWAY_S_ONE, user_with, token)
    print(f"    the 1st time: prompt={seventh[0]}  cached={seventh[1]}")
    print(f"    the 2nd time: prompt={eighth[0]}  cached={eighth[1]}")

    print()
    print("  The provider caches a prefix in blocks of 128 tokens. So:")
    print("    what stays the same from one chunk to the next, and how long")
    print("    it is, are the two things that decide what it saves.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
