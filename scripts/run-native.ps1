<#
  Native Windows launcher for the video-dubbing-gateway.

  Runs the FastAPI gateway directly on this box, reusing the IndexTTS 2.5
  checkout and the checkpoint that already sits in models/index-tts-2.5.
  No Docker, no WSL.

  Usage:
      powershell -ExecutionPolicy Bypass -File scripts\run-native.ps1
      powershell -ExecutionPolicy Bypass -File scripts\run-native.ps1 -Background
#>

param(
  [switch]$Background,
  [int]$Port = 8000
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $Root

# --- interpreter -------------------------------------------------------------
# The virtualenv lives inside the repo, so a fresh clone needs no system-wide
# Python changes. Fall back to the IndexTTS checkout for an existing install.
$Python = Join-Path $Root ".venv\Scripts\python.exe"
if (-not (Test-Path $Python)) {
    $Python = "D:\project\FORai\IndexTTS\.venv\Scripts\python.exe"
}
if (-not (Test-Path $Python)) {
    throw "No virtualenv found. Run scripts\setup-windows.ps1 first."
}
$IndexTTSDir = Join-Path $Root "IndexTTS"
if (-not (Test-Path $IndexTTSDir)) {
    $IndexTTSDir = "D:\project\FORai\IndexTTS"
}
if (-not (Test-Path $IndexTTSDir)) {
    throw "IndexTTS not found. Run scripts\setup-windows.ps1 first."
}

# --- .env -> process environment ---------------------------------------------
if (-not (Test-Path "$Root\.env")) {
    throw ".env is missing. Copy .env.example to .env and fill in GATEWAY_TOKEN."
}
Get-Content "$Root\.env" -Encoding UTF8 | ForEach-Object {
    $line = $_.Trim()
    if (-not $line -or $line.StartsWith("#")) { return }
    $idx = $line.IndexOf("=")
    if ($idx -lt 1) { return }
    $key = $line.Substring(0, $idx).Trim()
    $val = $line.Substring($idx + 1).Trim()
    # strip surrounding quotes if present
    if ($val.Length -ge 2 -and (($val[0] -eq '"' -and $val[-1] -eq '"') -or ($val[0] -eq "'" -and $val[-1] -eq "'"))) {
        $val = $val.Substring(1, $val.Length - 2)
    }
    [Environment]::SetEnvironmentVariable($key, $val, "Process")
}

# --- path fixes for a native Windows run -------------------------------------
# The gateway defaults to Linux container paths; point them at this repo.
[Environment]::SetEnvironmentVariable("INDEXTTS_DIR", $IndexTTSDir, "Process")
[Environment]::SetEnvironmentVariable("INDEXTTS_CHECKPOINTS", "$Root\models\index-tts-2.5", "Process")
[Environment]::SetEnvironmentVariable("VOICES_DIR", "$Root\models\voices", "Process")
[Environment]::SetEnvironmentVariable("EMOTIONS_DIR", "$Root\models\emotions", "Process")
[Environment]::SetEnvironmentVariable("CACHE_DIR", "$Root\cache", "Process")
[Environment]::SetEnvironmentVariable("HOST", "0.0.0.0", "Process")
[Environment]::SetEnvironmentVariable("PORT", "$Port", "Process")

# faster-whisper loads WhisperModel without an explicit download_root, so it
# resolves the model cache relative to the process working directory
# (gateway/checkpoints/hf_cache). Do NOT point HF_HOME somewhere else or the
# loader will try to re-download the 2.9 GB checkpoint on every start.
#
# FunASR needs the same treatment: ModelScope writes its weights to a cache
# directory, and the default profile location is not always writable on
# Windows. Point it at the repo so a native run reuses the same weights.
$env:PYTHONPATH = "$IndexTTSDir;$Root\gateway"

if (-not $env:FUNASR_CACHE) {
    $env:FUNASR_CACHE = "$Root\models\hf"
}
New-Item -ItemType Directory -Force $env:FUNASR_CACHE | Out-Null
$env:MODELSCOPE_CACHE = $env:FUNASR_CACHE

# faster-whisper uses CTranslate2, which loads the CUDA runtime itself rather
# than through torch. On this box the CUDA DLLs only exist inside torch's
# lib directory, so put it on PATH or CTranslate2 fails with
# "Library cublas64_12.dll is not found".
$torchLib = Join-Path (Split-Path -Parent $Python) "..\Lib\site-packages\torch\lib"
$torchLib = [System.IO.Path]::GetFullPath($torchLib)
if (Test-Path $torchLib) {
    $current = $env:PATH
    if ($current -notlike "*$torchLib*") {
        $env:PATH = "$torchLib;$current"
    }
    Write-Host "cuda libs: $torchLib" -ForegroundColor DarkGray
}

# The gateway converts the TTS output to MP3 with ffmpeg. ffmpeg is installed
# per-user through WinGet, so it is not on the PATH of a process running as
# SYSTEM. Without it the gateway silently returns WAV while still claiming
# "audio/mpeg", which breaks clients that pick the decoder from the header.
#
# FFMPEG_DIR is checked first. The service installer resolves ffmpeg once,
# while it is still running as the user who installed it, and writes the
# absolute path there. That is what makes the search work under SYSTEM: the
# search below looks under the SYSTEM profile's LOCALAPPDATA, which is a
# different place from the one WinGet installed into.
#
# The search is the fallback for a run that was never installed as a
# service, where the process runs as the user and the per-user path is
# the right one.
#
# NOTE: do not name this loop variable $root - PowerShell variables are
# case-insensitive, so it would overwrite the $Root path used above.
$ffmpegDir = $null
if ($env:FFMPEG_DIR -and (Test-Path (Join-Path $env:FFMPEG_DIR "ffmpeg.exe"))) {
    $ffmpegDir = $env:FFMPEG_DIR
}
if (-not $ffmpegDir) {
    $ffmpegSearchRoots = @(
        "$env:LOCALAPPDATA\Microsoft\WinGet\Packages"
        "$env:ProgramFiles"
        "${env:ProgramFiles(x86)}"
    )
    foreach ($searchRoot in $ffmpegSearchRoots) {
        if (-not $searchRoot -or -not (Test-Path $searchRoot)) { continue }
        $hit = Get-ChildItem $searchRoot -Recurse -Filter "ffmpeg.exe" -ErrorAction SilentlyContinue |
               Where-Object { $_.DirectoryName -match "ffmpeg" } |
               Select-Object -First 1
        if ($hit) { $ffmpegDir = $hit.DirectoryName; break }
    }
}
if ($ffmpegDir) {
    if ($env:PATH -notlike "*$ffmpegDir*") { $env:PATH = "$ffmpegDir;$env:PATH" }
    Write-Host "ffmpeg:   $ffmpegDir" -ForegroundColor DarkGray
} else {
    Write-Warning "ffmpeg not found - the gateway will serve WAV while declaring audio/mpeg"
}

$voiceCount = 0
if (Test-Path "$Root\models\voices") {
    $voiceCount = (Get-ChildItem "$Root\models\voices\*.wav" -ErrorAction SilentlyContinue).Count
}

Write-Host "gateway:  http://0.0.0.0:$Port" -ForegroundColor Cyan
Write-Host "token:    configured" -ForegroundColor DarkGray
Write-Host "asr:      $($env:ASR_ENGINE) (funasr cache: $env:FUNASR_CACHE)" -ForegroundColor DarkGray
Write-Host "voices:   $Root\models\voices ($voiceCount clip(s))" -ForegroundColor DarkGray
Write-Host "emotions: $Root\models\emotions" -ForegroundColor DarkGray
if ($voiceCount -eq 0) {
    Write-Warning "no voice clips - the dub will 404. Run: bash scripts/fetch-voices.sh"
}

# The translation provider is the only part of the gateway that leaves this
# machine, so it is the only part that can be unreachable. Check it now
# rather than waiting for a dub to fail with an opaque error.
if ($env:TRANSLATE_BASE_URL) {
    Write-Host "translate:$($env:TRANSLATE_BASE_URL)" -ForegroundColor DarkGray
    if ($env:TRANSLATE_PROXY) {
        Write-Host "proxy:    $($env:TRANSLATE_PROXY)" -ForegroundColor DarkGray
    }
}
Write-Host ""

if ($Background) {
    $log = "$Root\gateway-native.log"
    $err = "$Root\gateway-native.err.log"

    # Detach properly. Start-Process with -RedirectStandardOutput inherits the
    # parent's handles and the child dies with the parent when this script is
    # invoked by a scheduled task, so shell out through cmd /c start instead
    # and let the redirect happen in the child command line.
    #
    # cmd /c start re-initialises the environment, so PATH edits made above
    # do not reliably reach the child. Pass the PATH explicitly instead.
    $childPath = $env:PATH
    $cmdLine = "cd /d `"$Root\gateway`" && set `"PATH=$childPath`" && `"$Python`" `"$Root\gateway\gateway.py`" >> `"$log`" 2>> `"$err`""
    # No -WorkingDirectory: cmd.exe resolves it against the current drive in
    # a way that raises DirectoryNotFoundException here. The cd /d above
    # already puts the child in the right place.
    $proc = Start-Process -FilePath "cmd.exe" `
        -ArgumentList "/c", "start", "/b", "/min", "cmd.exe", "/c", $cmdLine `
        -WindowStyle Hidden -PassThru
    Write-Host "started (launcher pid $($proc.Id)); logs: $log" -ForegroundColor Green

    # Give the server a moment so a start-up failure is visible immediately.
    Start-Sleep -Seconds 8
    $probe = & curl.exe -s -o NUL -w "%{http_code}" -m 5 "http://127.0.0.1:$Port/health" 2>$null
    if ($probe -eq "200") {
        Write-Host "gateway is answering on http://0.0.0.0:$Port" -ForegroundColor Green
        # Which code is running, and which code is on the disk. When they
        # are not the same, the change that was made is not in the server,
        # and it looks like the change did not work.
        $running = & curl.exe -s -m 5 "http://127.0.0.1:$Port/health" 2>$null |
            Select-String -Pattern '"commit"\s*:\s*"([^"]+)"' |
            ForEach-Object { $_.Matches[0].Groups[1].Value }
        $onDisk = $null
        try {
            $head = & git -C $Root rev-parse --short HEAD 2>$null
            if ($LASTEXITCODE -eq 0 -and $head) { $onDisk = $head.Trim() }
        } catch {}
        if ($running -and $onDisk -and $running -ne $onDisk) {
            Write-Warning "the server is running $running but the disk has $onDisk - the change is not in the server" -ForegroundColor Yellow
        } elseif ($running) {
            Write-Host "running $running" -ForegroundColor DarkGray
        }
    } else {
        Write-Warning "gateway did not answer yet (health=$probe). Check $err"
        if (Test-Path $err) { Get-Content $err -Tail 15 | Write-Host }
    }
} else {
    & $Python "$Root\gateway\gateway.py"
}
