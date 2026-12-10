<#
  Diagnose why the translation provider cannot be reached.

  The gateway's chat completion is the one part of the pipeline that leaves
  this machine, so it is the one part that can fail on the way out. This
  script tests that path from the outside -- through Python and httpx, the
  same stack the gateway uses -- so the answer does not depend on the
  gateway being healthy.

  Run it from the repository root:

      powershell -ExecutionPolicy Bypass -File scripts\check-translate.ps1

  It prints what it found and what to do about it. It changes nothing.
#>

$ErrorActionPreference = "Continue"
$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)

function Say([string]$m) { Write-Host ""; Write-Host "==> $m" -ForegroundColor Cyan }
function Ok([string]$m) { Write-Host "  [ok]   $m" -ForegroundColor Green }
function Bad([string]$m) { Write-Host "  [bad]  $m" -ForegroundColor Red }
function Warn([string]$m) { Write-Host "  [warn] $m" -ForegroundColor Yellow }

# --- where the gateway reads its settings from --------------------------------
$envFile = Join-Path $Root ".env"
$baseUrl = "https://api.minimaxi.com/v1"
$model = "MiniMax-M3.1-Flash"
$apiKey = ""
if (Test-Path $envFile) {
    Get-Content $envFile -Encoding UTF8 | ForEach-Object {
        $line = $_.Trim()
        if (-not $line -or $line.StartsWith("#")) { return }
        $idx = $line.IndexOf("=")
        if ($idx -lt 1) { return }
        $key = $line.Substring(0, $idx).Trim()
        $val = $line.Substring($idx + 1).Trim()
        if ($val.Length -ge 2 -and (($val[0] -eq '"' -and $val[-1] -eq '"') -or ($val[0] -eq "'" -and $val[-1] -eq "'"))) {
            $val = $val.Substring(1, $val.Length - 2)
        }
        switch ($key) {
            "TRANSLATE_BASE_URL" { $baseUrl = $val }
            "TRANSLATE_MODEL" { $model = $val }
            "TRANSLATE_API_KEY" { $apiKey = $val }
        }
    }
}

Say "Settings"
Write-Host "  base url: $baseUrl"
Write-Host "  model:    $model"
if ($apiKey) {
    Write-Host ("  key:      present ({0} chars)" -f $apiKey.Length)
} else {
    Bad "no TRANSLATE_API_KEY in .env -- translation cannot work at all"
}

# --- find the Python the gateway runs under -----------------------------------
$py = $null
foreach ($candidate in @(
    "D:\project\FORai\IndexTTS\.venv\Scripts\python.exe",
    "D:\project\FORai\IndexTTS\venv\Scripts\python.exe",
    "$Root\gateway\.venv\Scripts\python.exe"
)) {
    if (Test-Path $candidate) { $py = $candidate; break }
}
if (-not $py) {
    $cmd = Get-Command python.exe -ErrorAction SilentlyContinue
    if ($cmd) { $py = $cmd.Source }
}
if (-not $py) {
    Bad "no python.exe found -- cannot run the network test"
    exit 1
}
Write-Host "  python:   $py"

# --- the actual test ----------------------------------------------------------
# It imports httpx and asks the provider for a completion. A 401 means the
# provider answered and the key is the problem. A connection error means the
# provider could not be reached and the route is the problem.
$probe = Join-Path $env:TEMP "lumeo-translate-probe.py"
@'
import asyncio, json, os, sys
import httpx

base = os.environ["PROBE_BASE_URL"].rstrip("/")
model = os.environ["PROBE_MODEL"]
key = os.environ.get("PROBE_KEY", "")

async def main():
    body = {"model": model, "messages": [{"role": "user", "content": "ping"}]}
    headers = {"Content-Type": "application/json"}
    if key:
        headers["Authorization"] = f"Bearer {key}"
    try:
        async with httpx.AsyncClient(timeout=30) as client:
            r = await client.post(f"{base}/chat/completions", headers=headers, json=body)
    except Exception as exc:
        print(f"REACHABLE=no")
        print(f"EXC={type(exc).__name__}: {exc}")
        return
    print(f"REACHABLE=yes")
    print(f"STATUS={r.status_code}")
    print(f"CONTENT_TYPE={r.headers.get('content-type')}")
    print(f"BODY={r.text[:400]}")

asyncio.run(main())
'@ | Set-Content -Path $probe -Encoding UTF8

Say "Asking the provider directly (same stack as the gateway)"
$env:PROBE_BASE_URL = $baseUrl
$env:PROBE_MODEL = $model
$env:PROBE_KEY = $apiKey
$out = & $py $probe 2>&1 | Out-String
Write-Host $out
Remove-Item $probe -ErrorAction SilentlyContinue

if ($out -notmatch "REACHABLE=yes") {
    if ($out -match "InvalidURL|Invalid port") {
        Say "The provider was never asked anything -- httpx died while reading NO_PROXY"
        Warn "httpx cannot parse a bracketed IPv6 address in NO_PROXY. An entry"
        Warn "like [::1] becomes the mount key all://*[::1], and the URL parser"
        Warn "then reads ]:1] as a port. Every request fails with InvalidURL"
        Warn "before it leaves the machine."
        Write-Host ""
        Write-Host "  Current NO_PROXY:"
        Write-Host "    $env:NO_PROXY"
        Write-Host ""
        Write-Host "  Fix it by writing the address bare, without brackets:"
        Write-Host "    setx NO_PROXY ($env:NO_PROXY -replace '\[::1\]','::1')"
        Write-Host "  (also do the same for the lowercase no_proxy, and restart"
        Write-Host "   the shell so the change takes effect)"
        Write-Host ""
        Write-Host "  The gateway does this for you on start -- pull the latest"
        Write-Host "  commit and restart it."
    } else {
        Say "The provider could not be reached from this machine"
        Warn "This is a route problem, not a quota problem. The gateway cannot"
        Warn "translate anything until the connection works."
    }
    Write-Host ""
    Write-Host "  1. Is a proxy running on this box?"
    $listeners = Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue |
        Where-Object { $_.LocalPort -in 7890, 7897, 1080, 10809 } |
        Select-Object -ExpandProperty LocalPort -Unique
    if ($listeners) {
        Ok "proxy port(s) listening: $($listeners -join ', ')"
        Write-Host "     Add this to .env and restart the gateway:"
        Write-Host "       TRANSLATE_PROXY=http://127.0.0.1:$($listeners[0])"
    } else {
        Warn "no proxy port is listening. Either the proxy is not running,"
        Warn "or this box has a direct route problem -- check DNS and the"
        Warn "firewall for api.minimaxi.com"
    }
    Write-Host ""
    Write-Host "  2. Can this box resolve and reach MiniMax at all?"
    Write-Host "     Test-NetConnection api.minimaxi.com -Port 443"
    Write-Host "     Resolve-DnsName api.minimaxi.com"
    exit 1
}

if ($out -match "STATUS=401") {
    Say "The provider answered, and rejected the key"
    Bad "the API key is wrong, expired, or for a different endpoint"
    Warn "China and international endpoints need different keys:"
    Warn "  https://api.minimaxi.com/v1"
    Warn "  https://api.minimax.io/v1"
    exit 1
}

if ($out -match "STATUS=429") {
    Say "The provider answered, and the plan is out of quota"
    Warn "the key works; the plan or the rate limit is the problem"
    exit 1
}

if ($out -match "STATUS=200") {
    Say "The provider answered with a completion"
    Ok "the translation path works from this machine"
    Write-Host ""
    Write-Host "  If the gateway still fails, restart it so it picks up the"
    Write-Host "  current .env, then check the gateway log."
    exit 0
}

Say "The provider answered with something unexpected"
Warn "see the status and body above"
exit 1
