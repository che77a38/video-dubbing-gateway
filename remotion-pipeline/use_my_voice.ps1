# Register your own voice as the cloning reference.
#
# Records nothing - this prepares an existing audio file so GPT-SoVITS can
# clone your voice from it.
#
# Usage:
#   .\use_my_voice.ps1 -File "C:\path\to\my_voice.wav"
#
# Requirements for a good clone:
#   - 5-15 seconds of clean speech
#   - one continuous, natural sentence (not disconnected words)
#   - no background music, no reverb, no other speakers
#   - the text you actually say must be provided as -PromptText so the model
#     can align the transcript with the audio.

param(
    [Parameter(Mandatory = $true)]
    [string]$File,

    [Parameter(Mandatory = $true)]
    [string]$PromptText,

    [string]$OutName = "my_voice.wav"
)

$ErrorActionPreference = "Stop"

# The folder this script lives in is the working folder.
$Base = Split-Path -Parent $MyInvocation.MyCommand.Path
$Target = "$Base\$OutName"

# The gateway's reference clips live in its own voices folder, so the
# reference is copied there as well and the scene script can name it.
$GatewayVoices = "D:\project\FORai\video-dubbing-gateway\models\voices"

if (-not (Test-Path $File)) {
    Write-Host "file not found: $File" -ForegroundColor Red
    exit 1
}

$env:TMP = "$Base\_tmp"
$env:TEMP = "$Base\_tmp"
$env:TMPDIR = "$Base\_tmp"
New-Item -ItemType Directory -Force $env:TMP | Out-Null

# Normalise to 32 kHz mono WAV - the format the model expects.
& ffmpeg -y -v error -i $File -ar 32000 -ac 1 -c:a pcm_s16le $Target
if ($LASTEXITCODE -ne 0) {
    Write-Host "ffmpeg conversion failed" -ForegroundColor Red
    exit 1
}

$duration = & ffprobe -v quiet -show_entries format=duration -of "default=noprint_wrappers=1:nokey=1" $Target
Write-Host "Reference saved: $Target" -ForegroundColor Green
Write-Host "Duration: $duration s"

if ([double]$duration -lt 3 -or [double]$duration -gt 60) {
    Write-Host "WARNING: reference is $duration s. 5-15 s of clean speech works best." -ForegroundColor Yellow
}

# Persist the prompt text next to the reference so the scene script can use it.
$metaPath = "$Base\reference.json"
@{ file = $Target; prompt_text = $PromptText; duration = [double]$duration } |
    ConvertTo-Json | Set-Content -Path $metaPath -Encoding UTF8

Write-Host "Prompt text saved to $metaPath" -ForegroundColor Green

# The gateway picks a voice by the stem of a wav in its voices folder, so
# the reference has to be there as well for the gateway backend to use it.
if (Test-Path $GatewayVoices) {
    $voiceTarget = Join-Path $GatewayVoices "$([System.IO.Path]::GetFileNameWithoutExtension($OutName)).wav"
    Copy-Item $Target $voiceTarget -Force
    Write-Host "Registered with the gateway: $voiceTarget" -ForegroundColor Green
} else {
    Write-Host "gateway voices folder not found at $GatewayVoices" -ForegroundColor Yellow
    Write-Host "the gateway backend will not find this reference" -ForegroundColor Yellow
}

Write-Host "`nNext: edit scenes.json to use this prompt_text, then run .\generate.ps1" -ForegroundColor Cyan
