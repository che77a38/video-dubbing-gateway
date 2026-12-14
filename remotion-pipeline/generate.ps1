# Generate scene audio with your cloned voice and refresh audioConfig.ts.
#
# Usage:
#   .\generate.ps1                      # use scenes.json + ref_sample.wav
#   .\generate.ps1 -Scenes my.json      # different script
#   .\generate.ps1 -Ref my.wav          # different reference audio
#   .\generate.ps1 -Force               # regenerate existing clips
#   .\generate.ps1 -Backend gptsovits   # use the standalone GPT-SoVITS instead

param(
    [string]$Scenes = "",
    [string]$Ref = "",
    [switch]$Force,
    [ValidateSet("gateway", "gptsovits")]
    [string]$Backend = "gateway",
    [string]$Gateway = "http://127.0.0.1:8000"
)

$ErrorActionPreference = "Stop"

# The folder this script lives in is the working folder.
$Base = Split-Path -Parent $MyInvocation.MyCommand.Path
$Proj = "$Base\remotion-video"
$Py = "$Base\venv310\Scripts\python.exe"

if (-not (Test-Path $Py)) {
    # Fall back to the interpreter the gateway uses, so a machine that has
    # only the gateway set up still works.
    $Py = "D:\project\FORai\IndexTTS\.venv\Scripts\python.exe"
}
if (-not (Test-Path $Py)) {
    throw "no python environment found next to this script, and no gateway environment either"
}

if (-not $Scenes) { $Scenes = "$Proj\scenes.json" }
if (-not $Ref) { $Ref = "$Base\ref_sample.wav" }

$env:TMP = "$Base\_tmp"
$env:TEMP = "$Base\_tmp"
$env:TMPDIR = "$Base\_tmp"
$env:PYTHONIOENCODING = "utf-8"

# The gateway wants a bearer token. Read it from the gateway's own .env so
# there is one place to change it.
$gatewayEnv = "D:\project\FORai\video-dubbing-gateway\.env"
if ($Backend -eq "gateway" -and (Test-Path $gatewayEnv)) {
    $line = Get-Content $gatewayEnv -Encoding UTF8 |
            Where-Object { $_ -match '^\s*GATEWAY_TOKEN=' } |
            Select-Object -First 1
    if ($line) {
        $value = ($line -replace '^\s*GATEWAY_TOKEN=', '').Trim().Trim('"').Trim("'")
        $env:GATEWAY_TOKEN = $value
    }
}

New-Item -ItemType Directory -Force $env:TMP | Out-Null
Set-Location $Proj

$synthArgs = @(
    "$Base\synthesize.py", $Scenes,
    "--ref", $Ref,
    "--out", "public/audio",
    "--config", "src/audioConfig.ts",
    "--backend", $Backend,
    "--gateway", $Gateway
)
if ($Force) { $synthArgs += "--force" }

& $Py @synthArgs
if ($LASTEXITCODE -ne 0) {
    Write-Host "audio generation failed" -ForegroundColor Red
    exit $LASTEXITCODE
}

Write-Host "`nAudio and audioConfig.ts updated. Now run: .\render.ps1" -ForegroundColor Green
