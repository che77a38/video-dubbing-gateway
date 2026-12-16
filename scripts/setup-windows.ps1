<#
  One-shot setup for a fresh Windows machine.

  Installs everything the gateway needs and starts it:

    1. Python 3.11 via uv
    2. A virtualenv with torch (CUDA) + IndexTTS + faster-whisper + FunASR
    3. The IndexTTS-2.5 source checkout
    4. The model weights
    5. The gateway service on port 8000
    6. The robot ASR service on port 8010

  Run:
      powershell -ExecutionPolicy Bypass -File scripts\setup-windows.ps1

  Options:
      -SkipModels    do not download the weights
      -Device cpu    run the robot service on the CPU (the default)
      -Port 8000     the gateway port

  The script is idempotent: running it twice does not break anything.
#>

param(
  [switch]$SkipModels,
  [string]$Device = "cpu",
  [int]$Port = 8000,
  [int]$AsrPort = 8010
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $Root

Write-Host "==============================================" -ForegroundColor Cyan
Write-Host " Lumeo gateway setup" -ForegroundColor Cyan
Write-Host " $Root" -ForegroundColor DarkGray
Write-Host "==============================================" -ForegroundColor Cyan
Write-Host ""

# --- 1. uv and Python --------------------------------------------------------
Write-Host "[1/6] Checking uv..." -ForegroundColor Yellow
if (-not (Get-Command uv -ErrorAction SilentlyContinue)) {
    Write-Host "      installing uv..." -ForegroundColor DarkGray
    $installScript = "https://astral.sh/uv/install.ps1"
    try {
        Invoke-RestMethod $installScript | Invoke-Expression
    } catch {
        throw "uv is required. Install it with: winget install astral-sh.uv"
    }
    $uvBin = Join-Path $env:USERPROFILE ".local\bin"
    if (Test-Path $uvBin) { $env:PATH = "$uvBin;$env:PATH" }
}
$uvVersion = uv --version
Write-Host "      uv $uvVersion" -ForegroundColor DarkGray

# --- 2. virtualenv -----------------------------------------------------------
# The gateway's interpreter lives next to the repo so a fresh clone needs
# no system-wide Python changes.
$Python = Join-Path $Root ".venv\Scripts\python.exe"
Write-Host "[2/6] Preparing the virtualenv..." -ForegroundColor Yellow
if (-not (Test-Path $Python)) {
    uv venv --python 3.11 (Join-Path $Root ".venv")
}
Write-Host "      $Python" -ForegroundColor DarkGray

# --- 3. dependencies ---------------------------------------------------------
# The CUDA index is picked from the driver: cu128 is needed for Blackwell
# (RTX 50 series), cu124 for Ada and older, and the plain wheel for a CPU
# only machine.
Write-Host "[3/6] Installing the Python dependencies..." -ForegroundColor Yellow
$torchIndex = "https://download.pytorch.org/whl/cu128"
$gpuName = ""
try {
    $gpuName = (Get-CimInstance Win32_VideoController | Where-Object { $_.Name -match "NVIDIA" } | Select-Object -First 1).Name
} catch {}
if ($gpuName -match "RTX\s*(40|30|20)" ) {
    $torchIndex = "https://download.pytorch.org/whl/cu124"
}
Write-Host "      GPU: $(if ($gpuName) { $gpuName } else { 'none detected' })  torch index: $torchIndex" -ForegroundColor DarkGray

$env:UV_INDEX_URL = "https://pypi.tuna.tsinghua.edu.cn/simple"
$env:UV_EXTRA_INDEX_URL = $torchIndex
$env:UV_LINK_MODE = "copy"

uv pip install --python $Python `
    "torch>=2.7" "torchaudio>=2.7" `
    "numpy<2.0" "transformers>=4.44" "tokenizers>=0.19" "huggingface-hub>=0.24" `
    "librosa>=0.10" "soundfile>=0.12" "s3prl" `
    "fastapi>=0.115" "uvicorn[standard]>=0.30" "python-multipart>=0.0.9" "httpx>=0.27" `
    "faster-whisper>=1.0.3" `
    "funasr==1.4.29" `
    "scipy>=1.4.1" "threadpoolctl>=3.0.0" "PyYAML>=5.1.2" "tqdm" "requests" "regex" `
    "websockets>=10.4" "omegaconf>=2.0" "hydra-core>=1.3.2" "modelscope" `
    "safetensors" "tiktoken" "sentencepiece" "kaldiio>=2.17.0" "jieba" "jamo" "jaconv" `
    "umap_learn" "rapidfuzz>=3.0.0" "torch_complex" "tensorboardX"

# --- 4. IndexTTS -------------------------------------------------------------
Write-Host "[4/6] Fetching IndexTTS..." -ForegroundColor Yellow
$IndexTTSDir = Join-Path $Root "IndexTTS"
if (-not (Test-Path (Join-Path $IndexTTSDir "indextts"))) {
    git clone --depth 1 https://github.com/index-tts/index-tts.git $IndexTTSDir
    Push-Location $IndexTTSDir
    try {
        uv pip install --python $Python -e .
    } finally {
        Pop-Location
    }
} else {
    Write-Host "      already present" -ForegroundColor DarkGray
}

# --- 5. models ---------------------------------------------------------------
Write-Host "[5/6] Model weights..." -ForegroundColor Yellow
if ($SkipModels) {
    Write-Host "      skipped" -ForegroundColor DarkGray
} else {
    New-Item -ItemType Directory -Force (Join-Path $Root "models\hf") | Out-Null
    $env:MODELSCOPE_CACHE = Join-Path $Root "models\hf"

    # The IndexTTS-2.5 checkpoint.
    $ckpt = Join-Path $Root "models\index-tts-2.5"
    if (-not (Test-Path (Join-Path $ckpt "gpt.pth"))) {
        Write-Host "      IndexTTS-2.5 checkpoint: see docs/DEPLOY.md for the source" -ForegroundColor Yellow
    } else {
        Write-Host "      IndexTTS-2.5 checkpoint present" -ForegroundColor DarkGray
    }

    # The ASR models. FunASR fetches these on first use; pulling them now
    # means the first request is not a download.
    Write-Host "      fetching the ASR models..." -ForegroundColor DarkGray
    $fetch = @'
import os, sys
os.environ.setdefault("MODELSCOPE_CACHE", sys.argv[1])
from funasr import AutoModel
for spec in (("iic/SenseVoiceSmall", "fsmn-vad"),):
    AutoModel(model=spec[0], vad_model=spec[1], device="cpu")
print("ok")
'@
    $fetch | Set-Content -Encoding UTF8 (Join-Path $Root "_fetch_asr.py")
    & $Python (Join-Path $Root "_fetch_asr.py") (Join-Path $Root "models\hf") 2>&1 | Select-Object -Last 3
    Remove-Item (Join-Path $Root "_fetch_asr.py") -ErrorAction SilentlyContinue
}

# --- 6. configuration --------------------------------------------------------
Write-Host "[6/6] Configuration..." -ForegroundColor Yellow
if (-not (Test-Path (Join-Path $Root ".env"))) {
    Copy-Item (Join-Path $Root ".env.example") (Join-Path $Root ".env")
    Write-Host "      created .env from .env.example" -ForegroundColor DarkGray
    Write-Host "      >>> set GATEWAY_TOKEN and TRANSLATE_API_KEY in .env" -ForegroundColor Yellow
}

# Write the machine-specific values the run scripts read.
$envLines = @{
    "INDEXTTS_DIR"     = $IndexTTSDir
    "INDEXTTS_CHECKPOINTS" = (Join-Path $Root "models\index-tts-2.5")
    "VOICES_DIR"       = (Join-Path $Root "models\voices")
    "EMOTIONS_DIR"     = (Join-Path $Root "models\emotions")
    "CACHE_DIR"        = (Join-Path $Root "cache")
    "FUNASR_CACHE"     = (Join-Path $Root "models\hf")
}
foreach ($k in $envLines.Keys) {
    $envFile = Join-Path $Root ".env"
    $content = Get-Content $envFile -ErrorAction SilentlyContinue
    if ($content -match "(?m)^$k=") {
        $content = $content -replace "(?m)^$k=.*$", "$k=$($envLines[$k])"
    } else {
        $content += "`n$k=$($envLines[$k])"
    }
    Set-Content -Encoding UTF8 $envFile $content
}

Write-Host ""
Write-Host "==============================================" -ForegroundColor Green
Write-Host " Setup done" -ForegroundColor Green
Write-Host "==============================================" -ForegroundColor Green
Write-Host ""
Write-Host "Next:" -ForegroundColor Yellow
Write-Host "  1. Put the IndexTTS-2.5 checkpoint in models\index-tts-2.5"
Write-Host "  2. Put the reference voice clips in models\voices\*.wav"
Write-Host "  3. Set GATEWAY_TOKEN and TRANSLATE_API_KEY in .env"
Write-Host "  4. Start the gateway:      scripts\run-native.ps1 -Background"
Write-Host "  5. Start the robot ASR:    scripts\run-asr.ps1 -Background -Device $Device"
Write-Host "  6. Start the watchdog:     scripts\keep-the-gateway-up.py --loop --every 60"
Write-Host ""
Write-Host "  The gateway and the ASR are started by hand, and a process started by" -ForegroundColor Yellow
Write-Host "  hand lives only as long as the session that started it. The watchdog" -ForegroundColor Yellow
Write-Host "  brings them back if they stop, but it is a process too." -ForegroundColor Yellow
Write-Host ""
Write-Host "  To have them survive a restart, install them as services (needs an" -ForegroundColor Yellow
Write-Host "  administrator):" -ForegroundColor Yellow
Write-Host "     powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1" -ForegroundColor Yellow
Write-Host "  and then put the watchdog into the mode that only watches:" -ForegroundColor Yellow
Write-Host "     scripts\keep-the-gateway-up.py --loop --every 60 --check-only" -ForegroundColor Yellow
Write-Host "  See docs\WINDOWS-SERVICE.md." -ForegroundColor Yellow
Write-Host ""
