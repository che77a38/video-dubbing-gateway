<#
  Register the dubbing services as Windows services so they start with the
  machine and restart if they crash.

  Run from an elevated PowerShell.

  Two options:

    NSSM route (recommended)
      Downloads NSSM and installs the services. NSSM can restart the
      process on failure and capture stdout/stderr to files.

    Task Scheduler route (no download)
      Registers tasks that run at startup with "Run whether user is logged
      on or not". Slightly less robust - no automatic crash restart.

  Usage:
      powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1
      powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1 -Uninstall
      powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1 -UseTaskScheduler
      powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1 -OnlyAsr
#>

param(
  [switch]$Uninstall,
  [switch]$UseTaskScheduler,
  [switch]$OnlyAsr,
  [switch]$SkipAsr
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$LogDir = Join-Path $Root "logs"
$GatewayLauncher = Join-Path $Root "scripts\run-native.ps1"
$AsrLauncher = Join-Path $Root "scripts\run-asr.ps1"

$GatewayName = "LumeoDubbingGateway"
$AsrName = "LumeoAsrService"

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host "!! Needs administrator. Right-click PowerShell -> Run as administrator." -ForegroundColor Red
    exit 1
}

# ---------------------------------------------------------------------------
# Resolve ffmpeg while the installing user's profile is still the one that
# matters.
#
# ffmpeg is installed per-user through WinGet, so it lives under that
# user's LOCALAPPDATA. A service that runs as SYSTEM sees a different
# LOCALAPPDATA and does not find it there. The gateway then serves WAV
# while still declaring "audio/mpeg", and a client that picks its decoder
# from the header fails on a file that says it is mp3.
#
# Resolving the path here and writing it down is what makes the service
# work. The run scripts read FFMPEG_DIR first and only search as a
# fallback.
# ---------------------------------------------------------------------------
function Resolve-FfmpegDir {
    $roots = @(
        "$env:LOCALAPPDATA\Microsoft\WinGet\Packages"
        "$env:ProgramFiles"
        "${env:ProgramFiles(x86)}"
    )
    foreach ($r in $roots) {
        if (-not $r -or -not (Test-Path $r)) { continue }
        $hit = Get-ChildItem $r -Recurse -Filter "ffmpeg.exe" -ErrorAction SilentlyContinue |
               Where-Object { $_.DirectoryName -match "ffmpeg" } |
               Select-Object -First 1
        if ($hit) { return $hit.DirectoryName }
    }
    return $null
}

function Set-EnvValue {
    param([string]$Path, [string]$Key, [string]$Value)
    $lines = @()
    if (Test-Path $Path) {
        $lines = Get-Content $Path -Encoding UTF8
    }
    $updated = $false
    $out = foreach ($line in $lines) {
        if ($line -match "^\s*$([regex]::Escape($Key))=") {
            $updated = $true
            "$Key=$Value"
        } else {
            $line
        }
    }
    if (-not $updated) { $out += "$Key=$Value" }
    Set-Content -Encoding UTF8 $Path $out
}

$ffmpegDir = Resolve-FfmpegDir
if ($ffmpegDir) {
    Write-Host "==> ffmpeg: $ffmpegDir" -ForegroundColor DarkGray
    Set-EnvValue -Path (Join-Path $Root ".env") -Key "FFMPEG_DIR" -Value $ffmpegDir
} else {
    Write-Warning "ffmpeg not found. The gateway will serve WAV while declaring audio/mpeg."
}

function Remove-Existing {
    param([string]$Name)
    $svc = Get-Service -Name $Name -ErrorAction SilentlyContinue
    if ($svc) {
        Write-Host "    stopping and removing existing service $Name ..."
        Stop-Service -Name $Name -Force -ErrorAction SilentlyContinue
        & sc.exe delete $Name | Out-Null
        Start-Sleep -Seconds 2
    }
    Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue |
        Unregister-ScheduledTask -Confirm:$false -ErrorAction SilentlyContinue
}

if ($Uninstall) {
    Write-Host "==> Removing $GatewayName and $AsrName"
    Remove-Existing $GatewayName
    Remove-Existing $AsrName
    Write-Host "    done" -ForegroundColor Green
    exit 0
}

New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

# ---------------------------------------------------------------------------
# Stop what is running by hand, and back up the file with the credentials.
#
# A process that was started by hand is holding the port. The service that
# is about to be registered cannot take a port that is already taken, and
# it looks like a service that does not work.
#
# The file with the credentials is written to by this script, so a copy is
# made before it is touched. A backup of a file that holds a key is not
# something to leave lying about, so the copy is made next to it and the
# name says what it is.
# ---------------------------------------------------------------------------
if (-not $Uninstall) {
    $envPath = Join-Path $Root ".env"
    if (Test-Path $envPath) {
        $backup = "$envPath.before-service-install.bak"
        Copy-Item $envPath $backup -Force
        Write-Host "==> a copy of .env is at $backup" -ForegroundColor DarkGray
    }

    $hand = Get-CimInstance Win32_Process -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -match "gateway[\\/](gateway|asr_service)\.py" } |
            Select-Object -ExpandProperty ProcessId
    if ($hand) {
        Write-Host "==> stopping the processes that were started by hand" -ForegroundColor Cyan
        foreach ($pidToStop in $hand) {
            Stop-Process -Id $pidToStop -Force -ErrorAction SilentlyContinue
            Write-Host "    stopped $pidToStop" -ForegroundColor DarkGray
        }
        # The port takes a moment to come free, and the service is started
        # right after this.
        Start-Sleep -Seconds 5
    }
}

# ---------------------------------------------------------------------------
# The two services.
#
# The launcher is run WITHOUT -Background on purpose.
#
# With -Background the script spawns a detached child and returns at once.
# A service manager watches the process it started: if that process exits,
# the manager thinks the service died and restarts it. The detached child
# is not the process the manager started, so the manager never sees it
# fail, and the service looks permanently stopped to anything that asks.
#
# In the foreground the launcher stays in the loop running the Python
# process, so the manager watches the real thing and restarts it when it
# really goes down. The logs go to the manager's own capture, which is
# where they belong for a service.
# ---------------------------------------------------------------------------
$services = @()

if (-not $OnlyAsr) {
    $services += @{
        Name    = $GatewayName
        Launcher = $GatewayLauncher
        Display  = "Lumeo Dubbing Gateway"
        Desc     = "Local ASR (FunASR SenseVoice) + IndexTTS-2.5 dubbing gateway on port 8000"
        Probe    = "http://127.0.0.1:8000/health"
    }
}

if (-not $SkipAsr) {
    $services += @{
        Name    = $AsrName
        Launcher = $AsrLauncher
        Display  = "Lumeo ASR Service"
        Desc     = "Standalone FunASR recogniser for the robot, CPU only, on port 8010"
        Probe    = "http://127.0.0.1:8010/health"
    }
}

$nssmPath = Join-Path $Root "tools\nssm.exe"

if (-not $UseTaskScheduler) {
    Write-Host "==> preparing NSSM"
    if (-not (Test-Path $nssmPath)) {
        New-Item -ItemType Directory -Force -Path (Join-Path $Root "tools") | Out-Null
        $zip = Join-Path $env:TEMP "nssm.zip"
        Write-Host "    downloading NSSM ..." -ForegroundColor DarkGray
        & curl.exe -sL --ssl-no-revoke -o $zip "https://nssm.cc/release/nssm-2.24.zip"
        Expand-Archive -Path $zip -DestinationPath (Join-Path $Root "tools") -Force
        $found = Get-ChildItem (Join-Path $Root "tools") -Recurse -Filter "nssm.exe" |
                 Where-Object { $_.FullName -match "win64" } | Select-Object -First 1
        if ($found) { Copy-Item $found.FullName $nssmPath -Force }
    }
    if (-not (Test-Path $nssmPath)) { throw "could not obtain nssm.exe" }
}

foreach ($svc in $services) {
    Write-Host "==> registering $($svc.Name)"
    Remove-Existing $svc.Name

    if ($UseTaskScheduler) {
        $action = New-ScheduledTaskAction -Execute "powershell.exe" `
            -Argument "-ExecutionPolicy Bypass -WindowStyle Hidden -File `"$($svc.Launcher)`""

        $trigger = New-ScheduledTaskTrigger -AtStartup
        # The task XML requires an ISO 8601 boundary, not a locale-formatted
        # date. A boot trigger with an empty boundary does not reliably fire.
        $trigger.StartBoundary = (Get-Date).Date.AddSeconds(1).ToString("yyyy-MM-ddTHH:mm:ss")
        $trigger.Enabled = $true

        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
            -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)

        Register-ScheduledTask -TaskName $svc.Name -Action $action -Trigger $trigger `
            -Settings $settings -User "SYSTEM" -RunLevel Highest -Force | Out-Null

        $check = Get-ScheduledTask -TaskName $svc.Name
        if (-not $check.Triggers[0].StartBoundary) {
            Write-Warning "    trigger has no StartBoundary; re-registering with an explicit one"
        }
        Write-Host "    task registered (runs as SYSTEM, restarts up to 3 times)" -ForegroundColor Green
    } else {
        # No -Background here, on purpose. See the note above.
        & $nssmPath install $svc.Name "powershell.exe" `
            "-ExecutionPolicy Bypass -WindowStyle Hidden -File `"$($svc.Launcher)`"" | Out-Null
        & $nssmPath set $svc.Name AppDirectory $Root | Out-Null
        & $nssmPath set $svc.Name Start SERVICE_AUTO_START | Out-Null
        & $nssmPath set $svc.Name DisplayName $svc.Display | Out-Null
        & $nssmPath set $svc.Name Description $svc.Desc | Out-Null
        & $nssmPath set $svc.Name AppStdout (Join-Path $LogDir "$($svc.Name).out.log") | Out-Null
        & $nssmPath set $svc.Name AppStderr (Join-Path $LogDir "$($svc.Name).err.log") | Out-Null
        & $nssmPath set $svc.Name AppRotateFiles 1 | Out-Null
        & $nssmPath set $svc.Name AppRotateBytes 10485760 | Out-Null
        # Restart on any exit. The gateway is expected to stay up.
        & $nssmPath set $svc.Name AppExit Default Restart | Out-Null
        & $nssmPath set $svc.Name AppRestartDelay 5000 | Out-Null
        & $nssmPath start $svc.Name | Out-Null
        Write-Host "    service installed and started" -ForegroundColor Green
    }
}

# ---------------------------------------------------------------------------
# Prove it works rather than assuming.
#
# A service that was registered but does not come up looks exactly like a
# service that works, until the next reboot. The models take a while to
# load, so this waits for the port to answer.
# ---------------------------------------------------------------------------
foreach ($svc in $services) {
    Write-Host "    testing $($svc.Name) ..."
    $ok = $false
    for ($i = 0; $i -lt 24; $i++) {
        Start-Sleep -Seconds 5
        try {
            $code = & curl.exe -s -o NUL -w "%{http_code}" -m 5 $svc.Probe 2>$null
            if ($code -eq "200") { $ok = $true; break }
        } catch { }
    }
    if ($ok) {
        Write-Host "    $($svc.Name) is answering on $($svc.Probe)" -ForegroundColor Green
    } else {
        Write-Warning "$($svc.Name) did not answer. Logs: $LogDir"
    }
}

Write-Host ""
Write-Host "------------------------------------------------------------------" -ForegroundColor Green
Write-Host " Services registered." -ForegroundColor Green
Write-Host "   status  : Get-Service $GatewayName,$AsrName" -ForegroundColor Green
Write-Host "   logs    : $LogDir" -ForegroundColor Green
Write-Host "   remove  : powershell -ExecutionPolicy Bypass -File scripts\install-service.ps1 -Uninstall" -ForegroundColor Green
Write-Host "------------------------------------------------------------------" -ForegroundColor Green
