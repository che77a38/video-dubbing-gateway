<#
  WSL2 + Docker Desktop installer for the video-dubbing-gateway host.

  Run this ONCE from an elevated PowerShell (right-click -> "Run as
  administrator"). It is idempotent: re-running skips anything already done.

  What it does:
    1. Enables the WSL and VirtualMachinePlatform Windows features
    2. Installs the WSL2 kernel + a default distro (wsl --install)
    3. Installs Docker Desktop via winget
    4. Turns on the WSL2 backend in Docker Desktop's settings

  After it finishes, reboot, then the agent can run `docker compose up`.
#>

$ErrorActionPreference = "Stop"

function Say([string]$Message) {
    Write-Host ""
    Write-Host "==> $Message" -ForegroundColor Cyan
}

function Die([string]$Message) {
    Write-Host ""
    Write-Host "!! $Message" -ForegroundColor Red
    exit 1
}

# --- admin check -------------------------------------------------------------
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Die "This script needs administrator rights. Right-click PowerShell -> Run as administrator."
}

# --- 1. Windows features -----------------------------------------------------
Say "Enabling WSL + VirtualMachinePlatform features"
foreach ($feature in @("Microsoft-Windows-Subsystem-Linux", "VirtualMachinePlatform")) {
    $state = (Get-WindowsOptionalFeature -Online -FeatureName $feature).State
    if ($state -eq "Enabled") {
        Write-Host "    $feature already enabled"
    } else {
        Write-Host "    enabling $feature ..."
        Enable-WindowsOptionalFeature -Online -FeatureName $feature -NoRestart | Out-Null
    }
}

# --- 2. WSL2 kernel + distro -------------------------------------------------
Say "Installing the WSL2 kernel"
# --install also pulls a distro; on a Chinese-locale image the distro step can
# fail, so we install the kernel explicitly first and treat the distro as
# best-effort (Docker Desktop does not need one).
$wslStatus = (& wsl.exe --status 2>&1 | Out-String)
if ($wslStatus -match "WSL2 is installed|默认版本|Default Version") {
    Write-Host "    WSL2 already present"
} else {
    Write-Host "    running wsl --install (no distro) ..."
    & wsl.exe --install --no-distribution 2>&1 | Out-String | Write-Host
}

Say "Setting the default WSL version to 2"
& wsl.exe --set-default-version 2 2>&1 | Out-String | Write-Host

# --- 3. Docker Desktop -------------------------------------------------------
Say "Installing Docker Desktop"
$docker = Get-Command docker -ErrorAction SilentlyContinue
if ($docker) {
    Write-Host "    docker already on PATH: $($docker.Source)"
} else {
    Write-Host "    winget install Docker.DockerDesktop ..."
    & winget install --id Docker.DockerDesktop --exact --accept-package-agreements `
        --accept-source-agreements --silent 2>&1 | Out-String | Write-Host
}

# --- 4. Docker Desktop settings: WSL2 backend --------------------------------
Say "Enabling the WSL2 backend in Docker Desktop"
$settingsDir = Join-Path $env:APPDATA "Docker"
$settingsFile = Join-Path $settingsDir "settings-store.json"
$legacyFile = Join-Path $settingsDir "settings.json"

foreach ($file in @($settingsFile, $legacyFile)) {
    if (Test-Path $file) {
        try {
            $json = Get-Content $file -Raw | ConvertFrom-Json
            $json | Add-Member -NotePropertyName wslEngineEnabled -NotePropertyValue $true -Force
            $json | ConvertTo-Json -Depth 20 | Set-Content $file -Encoding UTF8
            Write-Host "    updated $file"
        } catch {
            Write-Warning "    could not patch $file : $($_.Exception.Message)"
        }
    }
}

Write-Host ""
Write-Host "------------------------------------------------------------------" -ForegroundColor Green
Write-Host " Done. Now:" -ForegroundColor Green
Write-Host "   1. REBOOT Windows." -ForegroundColor Green
Write-Host "   2. After the reboot, open Docker Desktop once and accept the terms." -ForegroundColor Green
Write-Host "   3. Then verify the GPU is visible:" -ForegroundColor Green
Write-Host "        docker run --rm --gpus all nvidia/cuda:12.8.1-base-ubuntu22.04 nvidia-smi" -ForegroundColor Green
Write-Host "------------------------------------------------------------------" -ForegroundColor Green
