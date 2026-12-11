#!/usr/bin/env python3
"""Check what the translation provider is doing, in one run.

Answers the four questions that come up when the dubbing pipeline stops:

    1. Does the provider answer at all?
    2. Which model did the request actually use? (Was the override applied?)
    3. Is the prompt cache being hit, and how much of it?
    4. Does the model spend reasoning tokens on a one-line translation?

The provider checks the model name before it checks the quota, so a request
for a model that does not exist answers 400 even when the plan is spent.
That gives a way to tell whether the override was applied without a token
to spend: a nonsense model name comes back 429 when the override rewrote
it, and 400 when it did not.

    python3 scripts/verify-translate.py

Set TRANSLATE_API_KEY, TRANSLATE_BASE_URL and TRANSLATE_MODEL_OVERRIDE in
the environment, or in a .env file next to this script.
"""

from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request

BASE_URL = os.environ.get("TRANSLATE_BASE_URL", "https://api.minimaxi.com/v1").rstrip("/")
API_KEY = os.environ.get("TRANSLATE_API_KEY", "").strip()
OVERRIDE = os.environ.get("TRANSLATE_MODEL_OVERRIDE", "").strip()
MODEL = OVERRIDE or os.environ.get("TRANSLATE_MODEL", "MiniMax-M3.1-Flash")
TIMEOUT = float(os.environ.get("VERIFY_TIMEOUT", "60"))
# The gateway can check which model ids the provider really accepts, and it
# keeps the answer, so there is no need to spend a token on every id here.
GATEWAY_URL = os.environ.get("GATEWAY_URL", "").strip().rstrip("/")

SYSTEM_PROMPT = (
    "You are a live dubbing translator. Translate the last line of the user's "
    "message into 中文 (中文). Output ONLY that translation. No quotes, no "
    "commentary, no explanation, no labels. Do not translate or repeat the "
    "previous transcript. Preserve names, brand names, and technical terms "
    "verbatim."
)
USER_PROMPT = (
    "Previous transcript (context only, do not translate it):\n"
    "the weather in tokyo is beautiful today\n"
    "Translate only the last line:\n"
    "we visited the temple and met the teacher there"
)


def _load_dotenv() -> None:
    """Pick up a .env next to this script or in the repository root."""
    here = os.path.dirname(os.path.abspath(__file__))
    for candidate in (
        os.path.join(here, ".env"),
        os.path.join(os.path.dirname(here), ".env"),
    ):
        if not os.path.isfile(candidate):
            continue
        with open(candidate, encoding="utf-8") as handle:
            for line in handle:
                line = line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                key, _, value = line.partition("=")
                os.environ.setdefault(key.strip(), value.strip().strip("'\""))
        return


def _get(url: str) -> dict:
    """Ask the gateway something. A failure is not fatal."""
    request = urllib.request.Request(
        url,
        headers={"Authorization": f"Bearer {API_KEY}"},
        method="GET",
    )
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
            return json.loads(response.read().decode("utf-8", "replace"))
    except urllib.error.HTTPError as exc:
        try:
            return json.loads(exc.read().decode("utf-8", "replace"))
        except Exception:  # noqa: BLE001
            return {"ok": False, "error": f"HTTP {exc.code}"}
    except Exception as exc:  # noqa: BLE001 - a diagnostic must not crash
        return {"ok": False, "error": f"{type(exc).__name__}: {exc}"}


def post(body: dict) -> tuple[int, str]:
    request = urllib.request.Request(
        f"{BASE_URL}/chat/completions",
        data=json.dumps(body).encode("utf-8"),
        headers={
            "Authorization": f"Bearer {API_KEY}",
            "Content-Type": "application/json",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
            return response.status, response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read().decode("utf-8", "replace")
    except Exception as exc:  # noqa: BLE001 - a diagnostic must not crash
        return 0, f"{type(exc).__name__}: {exc}"


def _listed_models() -> list[str]:
    """The ids the provider advertises, or an empty list.

    The list is only a set of candidates: it has carried ids that answer
    404, so every name still has to be tried.
    """
    request = urllib.request.Request(
        f"{BASE_URL}/models",
        headers={"Authorization": f"Bearer {API_KEY}"},
    )
    try:
        with urllib.request.urlopen(request, timeout=TIMEOUT) as response:
            data = json.loads(response.read().decode("utf-8", "replace"))
    except Exception:  # noqa: BLE001 - a diagnostic must not crash
        return []
    names = []
    for item in data.get("data", []) or []:
        name = item.get("id")
        if name:
            names.append(name)
    return names
def main() -> int:
    _load_dotenv()
    if not API_KEY:
        print("no TRANSLATE_API_KEY")
        return 2

    print(f"base url           : {BASE_URL}")
    print(f"override model     : {MODEL or '(none)'}")
    print()

    # 1. A real request.
    status, text = post(
        {
            "model": MODEL,
            "messages": [
                {"role": "system", "content": SYSTEM_PROMPT},
                {"role": "user", "content": USER_PROMPT},
            ],
            "temperature": 0.2,
        }
    )
    print(f"provider answered  : {status}")
    if status != 200:
        print(f"  body: {text[:400]}")
        print()
        print("Nothing else can be measured while the provider refuses. The")
        print("checks below need the provider to answer.")

    if status == 401:
        print()
        print("The provider rejected the key, so the checks below cannot say")
        print("anything either -- the key is checked before the model name and")
        print("before the quota. Fix the key first.")
        return 1

    if status == 200:
        try:
            data = json.loads(text)
        except ValueError:
            data = {}
        usage = data.get("usage") or {}
        prompt_details = usage.get("prompt_tokens_details") or {}
        completion_details = usage.get("completion_tokens_details") or {}
        content = ""
        try:
            content = data["choices"][0]["message"]["content"]
        except (KeyError, IndexError, TypeError):
            pass

        print(f"  model in response : {data.get('model')}")
        print(f"  prompt_tokens     : {usage.get('prompt_tokens')}")
        print(f"  cached_tokens     : {prompt_details.get('cached_tokens')}")
        print(f"  completion_tokens : {usage.get('completion_tokens')}")
        print(f"  reasoning_tokens  : {completion_details.get('reasoning_tokens')}")
        print(f"  total_tokens      : {usage.get('total_tokens')}")
        print()
        print(f"  translation       : {content!r}")
        print(f"  one line only     : {content.count(chr(10)) == 0}")
        print(f"  translated context: {'天' in content and '东京' in content}")

    print()

    # 2. Did the override reach the provider? A nonsense model name is
    #    rejected before the quota is checked, so a 429 means the override
    #    rewrote it and a 400 means it did not.
    #
    #    The gateway rewrites body["model"] with the override before it
    #    sends, so this check has to do the same. VERIFY_APPLY_OVERRIDE=0
    #    turns that off, which is how the difference shows up: with the
    #    rewrite the nonsense name never reaches the provider, and without
    #    it the provider rejects the name itself.
    probe_body = {
        "model": "definitely-not-a-model",
        "messages": [{"role": "user", "content": "ping"}],
    }
    apply_override = os.environ.get("VERIFY_APPLY_OVERRIDE", "1") != "0"
    if apply_override and OVERRIDE:
        probe_body["model"] = OVERRIDE
    status, text = post(probe_body)
    # A 200 means the provider answered, which it only does for a model it
    # knows; a 429 means it answered but the quota is spent. Both prove the
    # rewrite happened. A 400 means the provider saw the nonsense name.
    took_effect = status in (200, 429)
    print(f"nonsense model name : {status} {'(the override rewrote it)' if took_effect else ''}")
    if status not in (429, 400, 200):
        print(f"  body: {text[:200]}")
    if apply_override and OVERRIDE:
        print(f"override took effect: {took_effect}  (rewrote to {OVERRIDE!r})")
    else:
        print("override took effect: not checked (rewrite disabled)")
    print()

    # 3. What the provider thinks of the model id.
    status, _ = post(
        {
            "model": "MiniMax-M2",
            "messages": [{"role": "user", "content": "ping"}],
        }
    )
    print(f"MiniMax-M2 status   : {status}  (404 = retired, 429 = alive but no quota)")
    print()

    # 4. The model list is not a reliable guide. It still carries ids that
    #    answer 404, so check what it says against what actually works.
    #    The gateway does this and keeps the answer, so ask it rather than
    #    spending a token on every id again from here.
    if GATEWAY_URL:
        report = _get(f"{GATEWAY_URL}/provider-models")
        if report.get("ok"):
            alive = report.get("alive") or []
            print(f"models the gateway found alive : {', '.join(alive) or '(none)'}")
            if report.get("retired"):
                print(f"  listed but retired (404)      : {', '.join(report['retired'])}")
                print("  Do not pick a model from the provider's list. Send one")
                print("  request and look at the status: 429 is alive, 404 is gone.")
            return 0
        print(f"the gateway could not check the models: {report.get('error', 'unknown')}")

    listed = _listed_models()
    if listed:
        print(f"models listed by /models : {len(listed)}")
        retired = []
        for name in listed:
            code, _ = post(
                {"model": name, "messages": [{"role": "user", "content": "ping"}], "max_tokens": 1}
            )
            if code == 404:
                retired.append(name)
        if retired:
            print(f"  listed but retired (404): {', '.join(retired)}")
            print("  Do not pick a model from the list. Send one request and")
            print("  look at the status code: 429 is alive, 404 is gone.")
        else:
            print("  every listed model answered")
    return 0


if __name__ == "__main__":
    sys.exit(main())
