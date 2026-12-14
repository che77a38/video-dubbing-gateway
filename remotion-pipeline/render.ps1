# Render the Remotion video.
#
# Environment notes for this machine:
#  - %TEMP% is not writable by the renderer's ffmpeg, so TMP/TEMP/TMPDIR are
#    redirected into the workspace.
#  - npm registry is set to the npmmirror HTTP mirror (plain HTTPS egress is
#    blocked on this host).

$ErrorActionPreference = "Stop"

# The folder this script lives in is the working folder, so the pipeline
# finds its own pieces. install.ps1 copies the files here, and a run from
# the repository works too.
$Base = Split-Path -Parent $MyInvocation.MyCommand.Path
$Proj = "$Base\remotion-video"

if (-not (Test-Path $Proj)) {
    throw "remotion-video not found next to this script ($Proj)"
}

$env:TMP = "$Base\_tmp"
$env:TEMP = "$Base\_tmp"
$env:TMPDIR = "$Base\_tmp"
$env:npm_config_registry = "http://registry.npmmirror.com"

New-Item -ItemType Directory -Force $env:TMP | Out-Null
Set-Location $Proj

$OutFile = if ($args.Count -gt 0) { $args[0] } else { "out/video.mp4" }

& npx remotion render Tutorial $OutFile
if ($LASTEXITCODE -ne 0) {
    Write-Host "render failed" -ForegroundColor Red
    exit $LASTEXITCODE
}

Write-Host "Rendered: $Proj\$OutFile" -ForegroundColor Green
