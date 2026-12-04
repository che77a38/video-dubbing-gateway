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
$Python = "D:\project\FORai\IndexTTS\.venv\Scripts\python.exe"
$IndexTTSDir = "D:\project\FORai\IndexTTS"
if (-not (Test-Path $Python)) {
    throw "IndexTTS virtualenv not found at $Python"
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
[Environment]::SetEnvironmentVariable("CACHE_DIR", "$Root\cache", "Process")
[Environment]::SetEnvironmentVariable("HOST", "0.0.0.0", "Process")
[Environment]::SetEnvironmentVariable("PORT", "$Port", "Process")

# faster-whisper loads WhisperModel without an explicit download_root, so it
# resolves the model cache relative to the process working directory
# (gateway/checkpoints/hf_cache). Do NOT point HF_HOME somewhere else or the
# loader will try to re-download the 2.9 GB checkpoint on every start.
$env:PYTHONPATH = "$IndexTTSDir;$Root\gateway"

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

Write-Host "gateway:  http://0.0.0.0:$Port" -ForegroundColor Cyan
Write-Host "token:    configured" -ForegroundColor DarkGray
Write-Host "voices:   $Root\models\voices" -ForegroundColor DarkGray
Write-Host ""

if ($Background) {
    $log = "$Root\gateway-native.log"
    $err = "$Root\gateway-native.err.log"

    # Detach properly. Start-Process with -RedirectStandardOutput inherits the
    # parent's handles and the child dies with the parent when this script is
    # invoked by a scheduled task, so shell out through cmd /c start instead
    # and let the redirect happen in the child command line.
    $cmdLine = "cd /d `"$Root\gateway`" && `"$Python`" `"$Root\gateway\gateway.py`" >> `"$log`" 2>> `"$err`""
    $proc = Start-Process -FilePath "cmd.exe" `
        -ArgumentList "/c", "start", "/b", "/min", "cmd.exe", "/c", $cmdLine `
        -WorkingDirectory "$Root\gateway" -WindowStyle Hidden -PassThru
    Write-Host "started (launcher pid $($proc.Id)); logs: $log" -ForegroundColor Green

    # Give the server a moment so a start-up failure is visible immediately.
    Start-Sleep -Seconds 8
    $probe = & curl.exe -s -o NUL -w "%{http_code}" -m 5 "http://127.0.0.1:$Port/health" 2>$null
    if ($probe -eq "200") {
        Write-Host "gateway is answering on http://0.0.0.0:$Port" -ForegroundColor Green
    } else {
        Write-Warning "gateway did not answer yet (health=$probe). Check $err"
        if (Test-Path $err) { Get-Content $err -Tail 15 | Write-Host }
    }
} else {
    & $Python "$Root\gateway\gateway.py"
}
