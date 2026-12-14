<#
  Install the Remotion pipeline into a voice-clone working folder.

  The scripts in this folder are the canonical copy. A working folder
  holds them plus the things that are too big to keep in git:

    - the GPT-SoVITS checkout and its weights
    - a python environment
    - the remotion node_modules

  This script copies the small files across and leaves the big ones
  alone.

  Usage:
      powershell -ExecutionPolicy Bypass -File remotion-pipeline\install.ps1
      powershell -ExecutionPolicy Bypass -File remotion-pipeline\install.ps1 -Target D:\somewhere\voice-clone
#>

param(
  [string]$Target = "D:\project\FORai\voice-clone"
)

$ErrorActionPreference = "Stop"

$Here = Split-Path -Parent $MyInvocation.MyCommand.Path

Write-Host "==> installing the remotion pipeline into $Target" -ForegroundColor Cyan

New-Item -ItemType Directory -Force -Path $Target | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Target "remotion-video\src") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Target "remotion-video\public\audio") | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $Target "remotion-video\out") | Out-Null

$files = @(
    "synthesize.py"
    "generate.ps1"
    "render.ps1"
    "use_my_voice.ps1"
    "verify_speaker.py"
    "scenes_demo.json"
)
foreach ($f in $files) {
    Copy-Item (Join-Path $Here $f) (Join-Path $Target $f) -Force
    Write-Host "    $f" -ForegroundColor DarkGray
}

$videoFiles = @(
    "package.json"
    "package-lock.json"
    "remotion.config.ts"
    "tsconfig.json"
    "scenes.json"
)
foreach ($f in $videoFiles) {
    Copy-Item (Join-Path $Here "remotion-video\$f") (Join-Path $Target "remotion-video\$f") -Force
    Write-Host "    remotion-video\$f" -ForegroundColor DarkGray
}

$srcFiles = @("audioConfig.ts", "index.ts", "Root.tsx", "TutorialVideo.tsx")
foreach ($f in $srcFiles) {
    Copy-Item (Join-Path $Here "remotion-video\src\$f") (Join-Path $Target "remotion-video\src\$f") -Force
    Write-Host "    remotion-video\src\$f" -ForegroundColor DarkGray
}

Write-Host ""
Write-Host "==> the pipeline needs three things that are not in git" -ForegroundColor Yellow
Write-Host "    1. the GPT-SoVITS checkout (only if you want that backend)"
Write-Host "       git clone --depth 1 https://github.com/RVC-Boss/GPT-SoVITS.git $Target\GPT-SoVITS-main"
Write-Host "    2. a python environment with torch"
Write-Host "       see the gateway's scripts\setup-windows.ps1 for the same steps"
Write-Host "    3. the remotion node_modules"
Write-Host "       cd $Target\remotion-video; npm install"
Write-Host ""
Write-Host "==> next" -ForegroundColor Green
Write-Host "    1. start the dubbing gateway (it holds the TTS):"
Write-Host "       cd D:\project\FORai\video-dubbing-gateway; .\scripts\run-native.ps1 -Background"
Write-Host "    2. record 5-15 seconds of your own voice, then:"
Write-Host "       cd $Target; .\use_my_voice.ps1 -File C:\path\to\my_voice.wav -PromptText 'what you actually said'"
Write-Host "    3. generate and render:"
Write-Host "       cd $Target; .\generate.ps1; .\render.ps1"
