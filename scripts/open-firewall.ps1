<#
  Open the gateway port for LAN access.

  Run from an elevated PowerShell (right-click -> Run as administrator).
  Only this one step needs elevation; everything else in the native Windows
  deployment already runs without it.

  What it does:
    1. Adds an inbound firewall rule for TCP 8000
    2. Reports whether the WLAN adapter is on a Private or Public network
    3. Prints the LAN address the other device should dial
#>

$ErrorActionPreference = "Stop"

function Say([string]$Message) {
    Write-Host ""
    Write-Host "==> $Message" -ForegroundColor Cyan
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = New-Object Security.Principal.WindowsPrincipal($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Write-Host ""
    Write-Host "!! Needs administrator. Right-click PowerShell -> Run as administrator." -ForegroundColor Red
    exit 1
}

Say "Adding the inbound firewall rule for TCP 8000"
$existing = Get-NetFirewallRule -DisplayName "Lumeo Dubbing Gateway 8000" -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host "    rule already exists"
} else {
    New-NetFirewallRule -DisplayName "Lumeo Dubbing Gateway 8000" `
        -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8000 -Profile Any | Out-Null
    Write-Host "    rule created"
}

Say "Network profile"
Get-NetConnectionProfile | Where-Object { $_.IPv4Connectivity -ne "Disconnected" } |
    Select-Object InterfaceAlias, NetworkCategory, IPv4Connectivity |
    Format-Table -AutoSize

$lan = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
    Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254*" -and $_.IPAddress -notlike "198.18*" } |
    Select-Object -First 1

Say "Ready"
if ($lan) {
    Write-Host "    LAN address : http://$($lan.IPAddress):8000" -ForegroundColor Green
    Write-Host "    health check : http://$($lan.IPAddress):8000/health" -ForegroundColor Green
}
Write-Host ""
Write-Host "    The gateway itself does not need this script: it is already running."
Write-Host "    Only the firewall was missing."
