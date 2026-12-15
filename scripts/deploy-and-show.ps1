<#
    Put the newest code on this box and show that it is the code that runs.

    A change that is on the disk but not in the running process looks
    exactly like a change that does not work, and the two send the search
    in opposite directions. This does the whole round and prints the
    lines that answer it.

    Usage:
        powershell -ExecutionPolicy Bypass -File scripts\deploy-and-show.ps1
        powershell -ExecutionPolicy Bypass -File scripts\deploy-and-show.ps1 -SkipTests

    The last lines it prints are the ones to show. They are the answer to
    "is the thing that is running the thing that was pulled", read from
    the running server and from the disk, not remembered.
#>

param(
    [switch]$SkipTests,
    [string]$PublicAddress = "https://voice.lingzixv.site",
    [int]$Port = 8000,
    [int]$WaitSeconds = 120
)

$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
Set-Location $Root

# A native program that writes to stderr is not failing, but PowerShell
# turns it into an error when the error preference is "Stop". Every one
# of these tools writes what it is doing to stderr, so the preference is
# lowered around them and put back afterwards.
$StrictPreference = $ErrorActionPreference

function Invoke-Native {
    <#
        Run a program and return its output, both streams together.
        The error preference is lowered for the moment, because a program
        that writes to stderr is not failing.
    #>
    param([string]$Exe, [string[]]$Arguments)
    $ErrorActionPreference = "Continue"
    $result = & $Exe @Arguments 2>&1
    $code = $LASTEXITCODE
    $ErrorActionPreference = $StrictPreference
    return [pscustomobject]@{ Output = $result; ExitCode = $code }
}

$Python = Join-Path $Root ".venv\Scripts\python.exe"
if (-not (Test-Path $Python)) {
    $Python = "D:\project\FORai\IndexTTS\.venv\Scripts\python.exe"
}
if (-not (Test-Path $Python)) {
    throw "No python was found. The gateway needs one."
}

Write-Host "==> taking the newest code" -ForegroundColor Cyan
$env:GIT_TERMINAL_PROMPT = "0"
$env:GCM_INTERACTIVE = "never"
# git writes what it is doing to stderr, and PowerShell turns that into an
# error when the error preference is "Stop". The output of the pull is
# what it says on stderr, so it is read there. The preference is lowered
# for the moment: a native program that writes to stderr is not failing.
$pull = Invoke-Native "git" @("pull", "--rebase", "origin", "main")
$pull.Output | ForEach-Object { Write-Host "    $_" }
if ($pull.ExitCode -ne 0) { throw "The pull did not go through." }

Write-Host "==> stopping the running gateway" -ForegroundColor Cyan
Get-CimInstance Win32_Process -Filter "Name like '%python%'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -match "gateway\\gateway\.py" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 5

Write-Host "==> starting it" -ForegroundColor Cyan
& powershell -ExecutionPolicy Bypass -File (Join-Path $Root "scripts\run-native.ps1") -Background | Out-Null

Write-Host "==> waiting for it to answer (the models take a while to load)" -ForegroundColor Cyan
$up = $false
for ($i = 1; $i -le [Math]::Ceiling($WaitSeconds / 5); $i++) {
    Start-Sleep -Seconds 5
    try {
        $code = & curl.exe -s --ssl-no-revoke -m 5 -o NUL -w "%{http_code}" "http://127.0.0.1:$Port/health" 2>$null
    } catch {
        $code = "000"
    }
    if ("$code" -eq "200") {
        $up = $true
        Write-Host "    it answers after $($i * 5) seconds" -ForegroundColor Green
        break
    }
}
if (-not $up) {
    Write-Host "    it did not answer within $WaitSeconds seconds" -ForegroundColor Red
    Write-Host "    the log: $Root\gateway-native.err.log" -ForegroundColor Red
    exit 1
}

if (-not $SkipTests) {
    Write-Host "==> the tests" -ForegroundColor Cyan
    $env:CACHE_DIR = Join-Path $Root "gateway\testdata\cache"
    $env:VOICES_DIR = Join-Path $Root "models\voices"
    $env:EMOTIONS_DIR = Join-Path $Root "models\emotions"
    $env:TRANSLATE_API_KEY = "test"
    $env:TRANSLATE_BASE_URL = "https://api.minimaxi.com/v1"
    $env:FUNASR_CACHE = Join-Path $Root "models\hf"
    $env:PYTHONIOENCODING = "utf-8"
    $tests = Invoke-Native $Python @("-m", "pytest", "gateway\test_gateway.py", "-q")
    $tests.Output | Select-Object -Last 2 | ForEach-Object { Write-Host "    $_" }
    if ($tests.ExitCode -ne 0) { Write-Host "    the tests did not pass" -ForegroundColor Red }
}

Write-Host ""
Write-Host "== what is running, and what is on the disk ==" -ForegroundColor Cyan
(Invoke-Native $Python @((Join-Path $Root "scripts\check_running_code.py"), $PublicAddress)).Output |
    ForEach-Object { Write-Host "    $_" }

Write-Host ""
Write-Host "== the public address ==" -ForegroundColor Cyan
$code = & curl.exe -s --ssl-no-revoke -m 25 -o NUL -w "%{http_code}" "$PublicAddress/health" 2>$null
Write-Host "    $PublicAddress/health -> $code"
