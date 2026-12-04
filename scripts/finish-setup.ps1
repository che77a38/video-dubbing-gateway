<#
  One-shot elevated finish for the Lumeo dubbing gateway.

  Run from an ADMINISTRATOR PowerShell (right-click -> Run as administrator):

      powershell -ExecutionPolicy Bypass -File scripts\finish-setup.ps1

  It does the two things that need elevation:
    1. Opens TCP 8000 in the Windows firewall so the LAN / tunnel can reach it
    2. Registers the gateway as an auto-start service

  Everything else is already done. See docs/REMOTE-AGENT-HANDOFF.md.
#>

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)

function Say([string]$m) { Write-Host ""; Write-Host "==> $m" -ForegroundColor Cyan }

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host ""
    Write-Host "!! Needs administrator." -ForegroundColor Red
    Write-Host "   Right-click PowerShell -> Run as administrator, then re-run this script." -ForegroundColor Red
    exit 1
}

# --- 1. firewall -------------------------------------------------------------
Say "Opening TCP 8000 in the firewall"
$rule = Get-NetFirewallRule -DisplayName "Lumeo Dubbing Gateway 8000" -ErrorAction SilentlyContinue
if ($rule) {
    Write-Host "    rule already exists"
} else {
    New-NetFirewallRule -DisplayName "Lumeo Dubbing Gateway 8000" `
        -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8000 -Profile Any | Out-Null
    Write-Host "    rule created"
}

# --- 2. service -------------------------------------------------------------
Say "Registering the gateway as a service"
& powershell -ExecutionPolicy Bypass -File (Join-Path $Root "scripts\install-service.ps1") -UseTaskScheduler
if ($LASTEXITCODE -ne 0) {
    Write-Warning "service registration reported an error; the gateway still runs manually"
}

# --- 3. report --------------------------------------------------------------
Say "Result"
Get-Service -Name "LumeoDubbingGateway" -ErrorAction SilentlyContinue |
    Select-Object Name, Status, StartType | Format-Table -AutoSize

$lan = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254*" -and $_.IPAddress -notlike "198.18*" } |
    Select-Object -First 1

Write-Host ""
Write-Host "------------------------------------------------------------------" -ForegroundColor Green
if ($lan) {
    Write-Host " LAN gateway : http://$($lan.IPAddress):8000" -ForegroundColor Green
    Write-Host " health      : http://$($lan.IPAddress):8000/health" -ForegroundColor Green
}
Write-Host " token       : in .env (GATEWAY_TOKEN=)" -ForegroundColor Green
Write-Host "------------------------------------------------------------------" -ForegroundColor Green
Write-Host ""
Write-Host "Next: hand docs/REMOTE-AGENT-HANDOFF.md to the agent on the other device." -ForegroundColor Green
