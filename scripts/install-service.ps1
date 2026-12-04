<#
  Register the dubbing gateway as a Windows service so it starts with the
  machine and restarts if it crashes.

  Run from an elevated PowerShell.

  Two options:

    NSSM route (recommended)
      Downloads NSSM and installs the service. NSSM can restart the process
      on failure and capture stdout/stderr to files.

    Task Scheduler route (no download)
      Registers a task that runs at startup with "Run whether user is logged
      on or not". Slightly less robust - no automatic crash restart.

  Usage:
      powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1
      powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1 -Uninstall
#>

param(
  [switch]$Uninstall,
  [string]$ServiceName = "LumeoDubbingGateway",
  [switch]$UseTaskScheduler
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$Launcher = Join-Path $Root "scripts\run-native.ps1"
$LogDir = Join-Path $Root "logs"

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host "!! Needs administrator. Right-click PowerShell -> Run as administrator." -ForegroundColor Red
    exit 1
}

function Remove-Existing {
    $svc = Get-Service -Name $ServiceName -ErrorAction SilentlyContinue
    if ($svc) {
        Write-Host "    stopping and removing existing service ..."
        Stop-Service -Name $ServiceName -Force -ErrorAction SilentlyContinue
        & sc.exe delete $ServiceName | Out-Null
        Start-Sleep -Seconds 2
    }
    Get-ScheduledTask -TaskName $ServiceName -ErrorAction SilentlyContinue |
        Unregister-ScheduledTask -Confirm:$false -ErrorAction SilentlyContinue
}

if ($Uninstall) {
    Write-Host "==> Removing $ServiceName"
    Remove-Existing
    Write-Host "    done" -ForegroundColor Green
    exit 0
}

Write-Host "==> Registering $ServiceName"
Remove-Existing
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

if ($UseTaskScheduler) {
    Write-Host "    using Task Scheduler"
    $action = New-ScheduledTaskAction -Execute "powershell.exe" `
        -Argument "-ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Launcher`" -Background"
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
        -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName $ServiceName -Action $action -Trigger $trigger `
        -Settings $settings -User "SYSTEM" -RunLevel Highest -Force | Out-Null
    Write-Host "    task registered (runs as SYSTEM, restarts up to 3 times)" -ForegroundColor Green
} else {
    Write-Host "    using NSSM"
    $nssmDir = Join-Path $Root "tools"
    New-Item -ItemType Directory -Force -Path $nssmDir | Out-Null
    $nssm = Join-Path $nssmDir "nssm.exe"
    if (-not (Test-Path $nssm)) {
        Write-Host "    downloading NSSM ..."
        $zip = Join-Path $env:TEMP "nssm.zip"
        & curl.exe -sL --ssl-no-revoke -o $zip "https://nssm.cc/release/nssm-2.24.zip"
        Expand-Archive -Path $zip -DestinationPath $nssmDir -Force
        $found = Get-ChildItem $nssmDir -Recurse -Filter "nssm.exe" | Where-Object { $_.FullName -match "win64" } | Select-Object -First 1
        if ($found) { Copy-Item $found.FullName $nssm -Force }
    }
    if (-not (Test-Path $nssm)) { throw "could not obtain nssm.exe" }

    & $nssm install $ServiceName "powershell.exe" "-ExecutionPolicy Bypass -WindowStyle Hidden -File `"$Launcher`" -Background" | Out-Null
    & $nssm set $ServiceName AppDirectory $Root | Out-Null
    & $nssm set $ServiceName Start SERVICE_AUTO_START | Out-Null
    & $nssm set $ServiceName DisplayName "Lumeo Dubbing Gateway" | Out-Null
    & $nssm set $ServiceName Description "Local ASR (faster-whisper) + IndexTTS-2.5 dubbing gateway on port 8000" | Out-Null
    & $nssm set $ServiceName AppStdout (Join-Path $LogDir "service.out.log") | Out-Null
    & $nssm set $ServiceName AppStderr (Join-Path $LogDir "service.err.log") | Out-Null
    & $nssm set $ServiceName AppRotateFiles 1 | Out-Null
    & $nssm set $ServiceName AppRotateBytes 10485760 | Out-Null
    & $nssm set $ServiceName AppExit Default Restart | Out-Null
    & $nssm set $ServiceName AppRestartDelay 5000 | Out-Null
    & $nssm start $ServiceName | Out-Null
    Write-Host "    service installed and started" -ForegroundColor Green
}

Write-Host ""
Write-Host "------------------------------------------------------------------" -ForegroundColor Green
Write-Host " Service registered." -ForegroundColor Green
Write-Host "   status  : Get-Service $ServiceName" -ForegroundColor Green
Write-Host "   logs    : $LogDir" -ForegroundColor Green
Write-Host "   remove  : powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1 -Uninstall" -ForegroundColor Green
Write-Host "------------------------------------------------------------------" -ForegroundColor Green
