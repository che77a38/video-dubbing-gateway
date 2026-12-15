# Remote agent handoff — exposing the gateway through Cloudflare Tunnel

This machine runs the Lumeo dubbing gateway. A **second device** on the same
LAN hosts an agent that publishes the gateway to the public internet through a
Cloudflare Tunnel.

```
other device (agent + cloudflared)  ──tunnel──▶  public URL
                                              │
                                              ▼
                              this machine  192.168.31.188:8000
                              (faster-whisper + IndexTTS-2.5)
```

---

## 1. What is already running here

| | |
|---|---|
| LAN address | `192.168.31.188` |
| Port | `8000` (bound to `0.0.0.0`, reachable from the LAN) |
| Health check | `http://192.168.31.188:8000/health` — returns `{"ok":true,...}` |
| Auth | **Bearer token required** (`REQUIRE_AUTH=1`) |
| Rate limit | 60 requests/minute per client IP |
| ASR | faster-whisper `large-v3`, CUDA float16 |
| TTS | IndexTTS-2.5, bf16, voices: `default`, `zh_female_1`, `zh_male_1`, `zh_female_2`, `zh_female_3`, `zh_female_4`, `zh_male_2`, `zh_male_3`, `zh_male_4`, `zh_long_1`, `zh_long_2` plus the multilingual set (`en_*`, `ja_*`, `es_*`, `ar_*`). `scripts/fetch-voices.sh` installs all 27. |
| Translation | MiniMax `MiniMax-M3.1-Flash` via `api.minimaxi.com` |

Verified end to end from the LAN address on 2026-12-08: health 200, voices 200,
unauthenticated voices 401, ASR → translate → TTS → ASR round trip preserved the
content exactly.

### Current state of the endpoints

| Endpoint | Status | Notes |
|---|---|---|
| `/v1/audio/speech` | working | Fully local (IndexTTS-2.5 on the local GPU). Returns a real MP3: 22050 Hz, mono, 128 kb/s, `Content-Type: audio/mpeg`. Takes `response_format` (mp3/wav/opus/flac/pcm), `speed` (0.5-2.0), `pitch` (+/-12 semitones) and `stream` (true streams the synthesis as it is produced). **Opus streaming carries a container** — the frames are collected and one Ogg is written at the end, because a container cannot be made of pieces. |
| `/v1/audio/transcriptions` | working | Fully local (faster-whisper large-v3 on the local GPU). |
| `/v1/chat/completions` | working | The provider is reached and answers normally. It was broken between 2026-12-08 and 2026-12-10 — see "Translation was unreachable" below for what caused it and what to do if it comes back. |
| `/v1/audio/transcriptions/segments` | working | Adds per-word timings, and `boundary` to cut the text on a word. `word_text=no` stops the whole text being repeated on every word. |
| `/v1/audio/transcribe-and-translate` | working | Recognition and translation in one request. On a slow link this halves the fixed cost, because every request is paid for twice: once for the handshake and once for the body. |
| `/health` | working | See section 2 for what it answers and why it has to be public. |

**The recogniser is FunASR (`iic/SenseVoiceSmall`), not faster-whisper, for
the word-level work** — it is eight to nine times quicker and it gives
per-word timings. `faster-whisper` is still there for the plain
transcription path.

### Translation was unreachable (2026-12-08 → 2026-12-10, fixed)

Between those two dates the translation leg failed with an opaque
`500 Internal Server Error` while ASR and TTS kept working. It was **not**
a quota problem, even though the plan has quota: the gateway passes a
provider's `4xx` through unchanged, so a quota shows up as `429` and a
rejected key as `401`. A `500` with a `text/plain` body means an exception
was raised while opening the connection, so the request never left the box.

**What actually caused it: a bracketed IPv6 address in `NO_PROXY`.**

This machine runs Clash Verge (`verge-mihomo.exe` on `127.0.0.1:7897`), which
writes these into the system environment:

```ini
HTTP_PROXY  = http://127.0.0.1:7897
HTTPS_PROXY = http://127.0.0.1:7897
NO_PROXY    = 192.168.31.188,198.18.0.1,.local,localhost,127.0.0.1,::1,[::1]
```

httpx 0.29 builds a mount key for every `NO_PROXY` entry. It does not
recognise a bracketed IPv6 address (`[::1]`), so that entry falls through to
the wildcard branch and becomes `all://*[::1]`. The URL parser then reads
`]:1]` as a port number, and every request to the provider dies with

```
InvalidURL: Invalid port: ':1]'
```

before it leaves the process. The request is never sent, so the provider
never gets to answer and the gateway reports a bare `500`.

The gateway now strips the brackets before httpx reads the variable
(`_sanitise_no_proxy()` in `gateway/gateway.py`, commit `8b606c9`). httpx puts
them back itself when it builds the key. No system setting and no Clash
configuration was changed.

**Why a restart appeared to fix it.** A restart happened to coincide with the
code change, which made the DNS theory look right. It was ruled out by these
three tests:

| Test | Result | What it rules out |
|---|---|---|
| Fresh process, fresh DNS lookup, original `NO_PROXY` | still `InvalidURL: Invalid port: ':1]'` | A stale DNS answer — a new process cannot be holding one |
| `NO_PROXY` unset entirely | `401` — the provider is reached | The network, the proxy and the key |
| `NO_PROXY` set to `[::1]` alone | `InvalidURL: Invalid port: ':1]'` | Everything except the brackets |

Two more facts that do not fit the DNS story: `api.minimaxi.com` resolves
with a **TTL of one second** on this host, and it resolves to `198.18.0.19`,
which is inside the fake-IP range Clash uses in TUN mode — the real address
is resolved by the proxy, not here. There is no set of five load-balanced
addresses for a stale record to stick to.

The latency fits the real cause too: the exception is raised locally, so the
request fails in well under a second, while a working request makes a real
round trip.

**If it comes back**, run the diagnostic first — it is faster than guessing
and it names the failure:

```powershell
cd D:\project\FORai\video-dubbing-gateway
powershell -ExecutionPolicy Bypass -File scripts\check-translate.ps1
```

`REACHABLE=no` with `EXC=InvalidURL: Invalid port: ':1]'` means the brackets
are back in `NO_PROXY`. `STATUS=401` means the provider answered and the key
is wrong. `STATUS=429` means the provider answered and the quota is spent.

The manual fix, if the gateway code is too old to have the sanitiser:

```ini
NO_PROXY=192.168.31.188,198.18.0.1,.local,localhost,127.0.0.1,::1
```

Note the bare `::1` — with the brackets removed.

Then confirm:

```powershell
$token = (Select-String -Path "D:\project\FORai\video-dubbing-gateway\.env" -Pattern "^GATEWAY_TOKEN=").Line -replace "^GATEWAY_TOKEN=",""
curl.exe -s -H "Authorization: Bearer $token" http://127.0.0.1:8000/v1/translate-check
```

`"ok": true` means the provider answered.

### The old diagnosis, for the record

> This section is the reasoning that was followed while the failure was live.
> It is kept because the measurements in it are still useful, but its
> conclusion was wrong: the cause was the bracketed `[::1]` in `NO_PROXY`, not
> a stale DNS answer. See "Translation was unreachable" above.

The provider is the only part of the pipeline that leaves this machine, and
right now it cannot get out. Measured from the LAN on 2026-12-10:

| Step | Result |
|---|---|
| `/v1/audio/transcriptions` | 200 in 3.7 s — "weather in tokyo is beautiful today..." |
| `/v1/chat/completions` | 500 in 0.7-2.1 s — "Internal Server Error" |
| `/v1/audio/speech` | 200 in 2.5 s — real Chinese speech |

So ASR and TTS are healthy and only the translation leg fails. The extension
reports it as `网关错误 500: Internal Server Error` and stops there, which is
why no dubbed audio comes out.

#### What has already been ruled out

Do not spend time on these again — they were checked from the Mac side on
2026-12-10:

| Check | Result |
|---|---|
| The gateway code | Fine. The same `proxy_chat_completion` runs against MiniMax from the Mac and gets a normal `401` for a bad key. |
| The model id | `MiniMax-M3.1-Flash` is a current MiniMax model id. `MiniMax-M2` and `MiniMax-M2.1` have been retired and now answer 404 (2069). |
| MiniMax's status page | All systems normal, 99.8 % uptime on text models. |
| The API key | Not the problem — a bad key gives `401`, not `500`. |
| The provider's TLS certificate | Chain is `*.minimaxi.com` → WoTrus DV → USERTrust → Comodo, valid until 2027-01-14, verifies with `Verify return code: 0`. |
| This machine's clock | Accurate to within a second, so the certificate is inside its validity window. |
| The request body | Every shape fails the same way — empty model, wrong model, `stream: true`, minimal body. The failure is before MiniMax sees it. |
| The failure timing | Always 1.0-2.1 s, never 5 s+ (a DNS timeout) and never instant (a refused connection). That is the signature of a **TLS handshake that fails** or a proxy that drops the connection. |

#### Do this first

The gateway now names the exception instead of answering "Internal Server
Error". Pull and restart, then ask it:

```powershell
cd D:\project\FORai\video-dubbing-gateway
git pull
Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
  Where-Object { $_.CommandLine -like "*gateway.py*" } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
powershell -ExecutionPolicy Bypass -File scripts\run-native.ps1 -Background

$token = (Select-String -Path "D:\project\FORai\video-dubbing-gateway\.env" -Pattern "^GATEWAY_TOKEN=").Line -replace "^GATEWAY_TOKEN=",""
curl.exe -s -H "Authorization: Bearer $token" http://127.0.0.1:8000/v1/translate-check
```

That endpoint makes one throwaway call and reports the exception name, the
provider's own status code, and the proxy settings in use.

There is also a standalone check that does not depend on the gateway at all,
and that tells a route problem apart from a key problem in one run:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\check-translate.ps1
```

It asks the provider from the same Python and httpx stack the gateway uses
and reports one of three things:

| It says | What it means |
|---|---|
| `REACHABLE=no` | The provider cannot be reached from this box. It is the route. |
| `STATUS=401` | The provider answered and rejected the key. |
| `STATUS=429` | The provider answered and the plan is out of quota. |

Run this one first — it settles the question without a gateway restart.

If the answer is `ConnectError` / `SSLError` / `ProxyError`, it is the route
to the provider. If it is `401` or `429`, the provider answered and the answer
is in the `error` field.

#### If it is the route

The usual cause on a Windows box is that the host runs a TUN-mode proxy
(Clash Verge, Mihomo) that httpx does not pick up, so the connection to
`api.minimaxi.com` is dropped. Two ways out, in order of preference:

1. **Point the provider call at the proxy.** Add to `.env`:

   ```ini
   TRANSLATE_PROXY=http://127.0.0.1:7890
   ```

   and restart the gateway. This affects only the provider call — ASR and
   TTS stay local. Use the port your proxy actually listens on (Clash Verge
   defaults to 7890 for mixed/http). Check it with
   `Get-NetTCPConnection -State Listen | Where-Object LocalPort -in 7890,7897,1080`.

2. **Give the provider its own route.** If the box has no proxy at all, the
   problem is the route itself: check DNS and the firewall for
   `api.minimaxi.com`, and try the international endpoint
   `https://api.minimax.io/v1` — it is a different host with the same API.

If the TLS handshake is what fails, `TRANSLATE_VERIFY_TLS=0` in `.env` turns
the certificate check off for the provider call only. Leave it on unless the
check is genuinely the problem.

The gateway token lives in `D:\project\FORai\video-dubbing-gateway\.env`
(`GATEWAY_TOKEN=`). **It is not in git** — `.env` is gitignored. To read it:

```powershell
(Select-String -Path "D:\project\FORai\video-dubbing-gateway\.env" `
  -Pattern "^GATEWAY_TOKEN=").Line -replace "^GATEWAY_TOKEN=",""
```

### Deployment notes specific to this host

This box runs the gateway **natively on Windows** (no Docker, no WSL) because
the bundled Node 26 and the Windows runtime cannot write to `C:\`, which broke
the container image build and the Hugging Face cache. Three consequences the
remote agent should know:

- `WHISPER_MODEL` points at a **local snapshot directory**, not a model id.
  faster-whisper otherwise tries to re-download 2.9 GB on every start and
  fails on the read-only `C:\Users\...\AppData\Local\Temp`.
- `TTS_MAX_WAIT_SECONDS=180`. A cold IndexTTS load takes ~45 s, so the
  default 60 s budget made the first `/audio/speech` call time out.
- `lameenc` is installed in the IndexTTS venv, so MP3 encoding works even
  though ffmpeg is not on the service account's PATH. `opus` and `flac` do
  need ffmpeg and fall back to WAV without it.
- The whisper model lives under
  `gateway/checkpoints/hf_cache/` (faster-whisper resolves it relative to its
  own working directory), not under `models/`.

---

## 2. The endpoints the tunnel must expose

| Path | Method | Purpose |
|---|---|---|
| `/v1/audio/transcriptions` | POST | speech → text |
| `/v1/chat/completions` | POST | translation |
| `/v1/audio/speech` | POST | text → speech |
| `/v1/audio/transcriptions/segments` | POST | speech → text with per-word timings |
| `/v1/audio/transcribe-and-translate` | POST | speech → text → translation, one request |
| `/health` | GET | status — **and it is how the tunnel machine finds out it is alive** |

Both `/v1/<path>` and `/<path>` work — the gateway accepts either prefix.

### `/health` is needed publicly

**An earlier version of this document said to block `/health` at the tunnel
level. That was right when nothing outside was using it. It is not right
now: the machine that runs the tunnel checks the gateway's health through
the public URL every thirty minutes, and that check is how a broken
tunnel is noticed.**

**Blocking it would leave that machine unable to tell a broken tunnel from
a working one.**

**What `/health` answers is worth reading before changing it:**

| Field | What it is for |
|---|---|
| `ok` | the provider is answering, so the whole pipeline works |
| `commit` | which code this process is running |
| `can` | what that code can do (the fields above) |
| `reachable_at` | the addresses this machine can be reached on from the same network |
| `same_network` | whether the machine that asked is on the same network |
| `preferred_base` | the address that machine should use instead of the tunnel |
| `translate.status` | `ok`, or `quota exhausted (the plan has run out)` |
| `usage.plan_exhausted` | what the provider itself said about the plan |

**`preferred_base` exists because a request that goes through a tunnel is
several seconds slower for every chunk of a dubbing, and a machine on the
same network can reach the gateway directly.** The gateway can see the
address of whoever asked — a request that came through the tunnel arrives
from the tunnel's own machine — so it can say which address is the right
one rather than leaving each caller to work it out.

**`translate.status` is `quota exhausted` when the provider's plan has run
out, and the translation then answers **402**, not 429.** 429 means "wait
a moment, this might clear"; a plan that has run out does not clear until
it is topped up, so waiting for it is wasted.

---

## 3. Cloudflare Tunnel config

Install `cloudflared` on the other device, then:

```bash
cloudflared tunnel create lumeo-dubbing
cloudflared tunnel route dns lumeo-dubbing dubbing.example.com
```

`config.yml`:

```yaml
tunnel: <TUNNEL_ID>
credentials-file: /path/to/<TUNNEL_ID>.json

ingress:
  - hostname: dubbing.example.com
    path: ^/health$
    service: http://192.168.31.188:8000
    originRequest:
      # health should not be reachable publicly; serve a static 404 instead
  - hostname: dubbing.example.com
    service: http://192.168.31.188:8000
  - service: http_status:404
```

Remove the `/health` rule if the tunnel cannot match paths; the gateway's own
`/health` is public by design (it exposes no secrets, only a config summary).

**The tunnel must point at `192.168.31.188:8000`**, not `localhost` — the
tunnel runs on a different machine.

### Cloudflare Access (recommended)

Put the hostname behind Cloudflare Access (Zero Trust → Applications → Add →
Self-hosted). Email one-time-code is enough. The gateway token stays on as a
second layer.

---

## 4. Firewall on this machine

Windows blocks inbound by default. A rule for TCP 8000 must exist on **this**
machine:

```powershell
# elevated PowerShell on the gateway host
powershell -ExecutionPolicy Bypass -File scripts\open-firewall.ps1
```

If that rule is missing, the tunnel will connect but every request will hang
or time out.

---

## 5. Verifying from the other device

```bash
# 1. LAN reachable at all?
curl -s http://192.168.31.188:8000/health

# 2. auth works?
curl -s -H "Authorization: Bearer $GATEWAY_TOKEN" \
     http://192.168.31.188:8000/v1/voices

# 3. through the tunnel?
curl -s -H "Authorization: Bearer $GATEWAY_TOKEN" \
     https://dubbing.example.com/v1/voices

# 4. full round trip (synthesize a line of speech)
curl -s -X POST https://dubbing.example.com/v1/audio/speech \
  -H "Authorization: Bearer $GATEWAY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"input":"隧道测试。","voice_id":"default"}' -o test.mp3

# 5. streaming synthesis (audio arrives while it is still being produced)
curl -s -N -X POST https://dubbing.example.com/v1/audio/speech \
  -H "Authorization: Bearer $GATEWAY_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"input":"隧道流式测试。","voice_id":"default","stream":true}' \
  -o stream.mp3 -D stream.headers
grep -i "x-lumeo-stream" stream.headers   # expect: chunked
```

---

## 6. Security notes for the public endpoint

- **Never disable `REQUIRE_AUTH`.** The gateway burns your GPU on every call.
- `ALLOWED_IPS` does **not** work behind a tunnel — the source address is
  Cloudflare's, not the client's. The token is the real control.
- `RATE_LIMIT_RPM=60` stays on. A dubbing session uses roughly 3 requests per
  5-second chunk, so 60/min is comfortable and stops runaway loops.
- Watch for abuse here:

  ```powershell
  Get-Content D:\project\FORai\video-dubbing-gateway\gateway-native.err.log -Tail 50 |
      Select-String "rejected|Invalid gateway"
  ```

  Rejected requests log the source IP and path, never the token.
- If the tunnel leaks, rotate the token:

  ```powershell
  # regenerate, write to .env, restart the gateway
  $b = New-Object byte[] 32
  [System.Security.Cryptography.RandomNumberGenerator]::Fill($b)
  $t = ($b | ForEach-Object { $_.ToString("x2") }) -join ""
  # update GATEWAY_TOKEN= in .env, then:
  powershell -ExecutionPolicy Bypass -File scripts\run-native.ps1 -Background
  ```

---

## 7. Updating this box from the repo

The repo is the source of truth. When the Mac side pushes a change, pull it
here and restart the gateway.

```powershell
cd D:\project\FORai\video-dubbing-gateway
git pull

# Stop the old process first, otherwise the port stays busy.
Get-CimInstance Win32_Process -Filter "Name='python.exe'" |
  Where-Object { $_.CommandLine -like "*gateway.py*" } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }

powershell -ExecutionPolicy Bypass -File scripts\run-native.ps1 -Background
```

`run-native.ps1` reads `.env` into the process environment, so a new variable
in `.env` takes effect without touching the script.

### Check that the running code is the code on the disk

**Pulling and restarting is not the same as running what was pulled.**

**A change that is on the disk but not in the running process looks exactly
like a change that does not work, and the two send the search in opposite
directions.** This has happened on this box twice: once because a restart
was missed, and once because what was deployed was one person's commit
rather than the newest one.

**The health answer says which commit is running, and there is a script
that compares it with the disk:**

```powershell
cd D:\project\FORai\video-dubbing-gateway
& "D:\project\FORai\IndexTTS\.venv\Scripts\python.exe" scripts\check_running_code.py "https://voice.lingzixv.site"
```

```
the server is running 542fcfc
the disk has           542fcfc
they are the same
```

**`run-native.ps1` prints the commit it started with, and warns when the
one on the disk is different.**

**Do not judge a change by the answer of a test that runs against the
process — check the commit first.** The two together answer different
questions: the commit says *which* code is running, and the test says
whether *that* code does what it should.

### Voices

`models/` is gitignored, so a `git pull` never touches the voice clips. To
install the starter set — the upstream Mandarin samples plus the official
English, Japanese, Spanish and Arabic reference prompts — run:

```powershell
# Git for Windows ships bash, so the script works as-is.
bash scripts/fetch-voices.sh
```

It is idempotent: clips that are already there are kept. The English and
Japanese clips come from the upstream demo sites as `.aac`, so `ffmpeg` has to
be on `PATH` for those to be converted; without it the script skips them and
says so, and the Mandarin ones still land.

To add your own voice, drop a 10–30 second clean recording into
`models/voices/<voice_id>.wav` and restart the gateway. The id shows up in the
extension's voice list; `zh_female_1` becomes "中文女声" and anything that
does not follow the `<language>_<gender>_<number>` convention keeps its own
name.

---

## 8. Where things live

| Path | What |
|---|---|
| `D:\project\FORai\video-dubbing-gateway\.env` | token, MiniMax key, all config |
| `D:\project\FORai\video-dubbing-gateway\models\index-tts-2.5\` | IndexTTS-2.5 checkpoint (10.2 GB) |
| `D:\project\FORai\video-dubbing-gateway\models\voices\` | voice reference clips |
| `D:\project\FORai\video-dubbing-gateway\models\hf\` | whisper model cache |
| `D:\project\FORai\video-dubbing-gateway\cache\tts\` | TTS cache (mp3) |
| `D:\project\FORai\video-dubbing-gateway\gateway-native.err.log` | gateway log |
| `D:\project\FORai\IndexTTS\` | IndexTTS source + the venv the gateway runs in |
