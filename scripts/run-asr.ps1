<#
  Native Windows launcher for the standalone FunASR service.

  Runs the robot-facing ASR endpoint directly on this box. No Docker, no WSL.

  The service defaults to the CPU so it never competes with the dubbing
  gateway's IndexTTS for VRAM. Set ASR_DEVICE=cuda:0 in .env to share the
  GPU instead.

  Usage:
      powershell -ExecutionPolicy Bypass -File scripts\run-asr.ps1
      powershell -ExecutionPolicy Bypass -File scripts\run-asr.ps1 -Background
      powershell -ExecutionPolicy Bypass -File scripts\run-asr.ps1 -Device cpu
#>

param(
  [switch]$Background,
  [int]$Port = 8010,
  [string]$Device = ""
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $Root

# --- interpreter -------------------------------------------------------------
# The gateway's interpreter is reused so both services share one CUDA
# install and one set of model weights.
$Python = Join-Path $Root ".venv\Scripts\python.exe"
if (-not (Test-Path $Python)) {
    $Python = "D:\project\FORai\IndexTTS\.venv\Scripts\python.exe"
}
if (-not (Test-Path $Python)) {
    throw "No virtualenv found. Run scripts\setup-windows.ps1 first."
}

# --- .env -> process environment ---------------------------------------------
if (Test-Path "$Root\.env") {
    Get-Content "$Root\.env" -Encoding UTF8 | ForEach-Object {
        $line = $_.Trim()
        if (-not $line -or $line.StartsWith("#")) { return }
        $idx = $line.IndexOf("=")
        if ($idx -lt 1) { return }
        $key = $line.Substring(0, $idx).Trim()
        $val = $line.Substring($idx + 1).Trim()
        if ($val.Length -ge 2 -and (($val[0] -eq '"' -and $val[-1] -eq '"') -or ($val[0] -eq "'" -and $val[-1] -eq "'"))) {
            $val = $val.Substring(1, $val.Length - 2)
        }
        [Environment]::SetEnvironmentVariable($key, $val, "Process")
    }
}

# --- service settings --------------------------------------------------------
[Environment]::SetEnvironmentVariable("ASR_HOST", "0.0.0.0", "Process")
[Environment]::SetEnvironmentVariable("ASR_PORT", "$Port", "Process")

if ($Device) {
    [Environment]::SetEnvironmentVariable("FUNASR_DEVICE", $Device, "Process")
}
# Default to the CPU. The gateway holds IndexTTS on the GPU, and this
# service answers the robot's requests while the dubbing pipeline runs.
#
# The gateway's own FUNASR_DEVICE is deliberately ignored here: that value
# says where the gateway's recogniser runs, and the two answers do not have
# to be on the same device. Sharing the GPU would mean the robot waits
# behind a synthesis job.
$defaultDevice = if ($Device) { $Device } else { "cpu" }
[Environment]::SetEnvironmentVariable("FUNASR_DEVICE", $defaultDevice, "Process")

# Model weights land in the repo so the service reuses the same copy the
# gateway already downloaded.
if (-not $env:FUNASR_CACHE) {
    [Environment]::SetEnvironmentVariable("FUNASR_CACHE", "$Root\models\hf", "Process")
}
New-Item -ItemType Directory -Force $env:FUNASR_CACHE | Out-Null
$env:MODELSCOPE_CACHE = $env:FUNASR_CACHE

$env:PYTHONIOENCODING = "utf-8"
$env:PYTHONUTF8 = "1"
$env:PYTHONPATH = "$Root\gateway"

# On the CUDA path the CUDA runtime DLLs have to be reachable. CTranslate2
# and torch both look for them, and on this box they only exist inside
# torch's own lib directory.
$torchLib = Join-Path (Split-Path -Parent $Python) "..\Lib\site-packages\torch\lib"
$torchLib = [System.IO.Path]::GetFullPath($torchLib)
if (Test-Path $torchLib) {
    if ($env:PATH -notlike "*$torchLib*") {
        $env:PATH = "$torchLib;$env:PATH"
    }
}

# ffmpeg decodes the formats FunASR does not read itself. It is installed
# per-user, so under SYSTEM it is not on the PATH; FFMPEG_DIR carries the
# absolute path that the service installer resolved.
if ($env:FFMPEG_DIR -and (Test-Path $env:FFMPEG_DIR)) {
    if ($env:PATH -notlike "*$env:FFMPEG_DIR*") {
        $env:PATH = "$env:FFMPEG_DIR;$env:PATH"
    }
}

Write-Host "asr:      http://0.0.0.0:$Port" -ForegroundColor Cyan
Write-Host "device:   $env:FUNASR_DEVICE" -ForegroundColor DarkGray
Write-Host "model:    $($env:FUNASR_MODEL)" -ForegroundColor DarkGray
Write-Host "cache:    $env:FUNASR_CACHE" -ForegroundColor DarkGray
Write-Host "auth:     $(if ($env:ASR_REQUIRE_AUTH -eq '0') { 'off' } else { 'token required' })" -ForegroundColor DarkGray
if ($env:DIALOGUE_URL) {
    Write-Host "dialogue: $env:DIALOGUE_URL" -ForegroundColor DarkGray
} else {
    Write-Host "dialogue: not configured (transcript only)" -ForegroundColor DarkGray
}
Write-Host ""

if ($Background) {
    $log = "$Root\asr-service.log"
    $err = "$Root\asr-service.err.log"

    # cmd /c start re-initialises the environment, so PATH edits do not
    # reliably reach the child. Pass PATH explicitly instead.
    $childPath = $env:PATH
    $cmdLine = "cd /d `"$Root\gateway`" && set `"PATH=$childPath`" && `"$Python`" `"$Root\gateway\asr_service.py`" >> `"$log`" 2>> `"$err`""
    $proc = Start-Process -FilePath "cmd.exe" `
        -ArgumentList "/c", "start", "/b", "/min", "cmd.exe", "/c", $cmdLine `
        -WindowStyle Hidden -PassThru
    Write-Host "started (launcher pid $($proc.Id)); logs: $log" -ForegroundColor Green

    # The model load takes a while on the CPU path, so give it more room
    # than the gateway needs.
    Start-Sleep -Seconds 20
    $probe = & curl.exe -s -o NUL -w "%{http_code}" -m 5 "http://127.0.0.1:$Port/health" 2>$null
    if ($probe -eq "200") {
        Write-Host "asr service is answering on http://0.0.0.0:$Port" -ForegroundColor Green
    } else {
        Write-Warning "asr service did not answer yet (health=$probe). Check $err"
        if (Test-Path $err) { Get-Content $err -Tail 15 | Write-Host }
    }
} else {
    & $Python "$Root\gateway\asr_service.py"
}
