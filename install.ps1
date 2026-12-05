# Local Chromium one-command installer (Windows).
#
#   powershell -ExecutionPolicy Bypass -File .\install.ps1
#   powershell -ExecutionPolicy Bypass -File .\install.ps1 -Check
#   powershell -ExecutionPolicy Bypass -File .\install.ps1 -Yes
#
# Works in Windows PowerShell 5.1 and PowerShell 7+. All real work lives in
# scripts/lib/bootstrap.mjs so the logic is unit-tested; this file only finds Node.

param(
    [switch]$Check,
    [switch]$Yes,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$Rest
)

$ErrorActionPreference = "Stop"
$Root = $PSScriptRoot

$nodeCommand = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCommand) {
    Write-Host "ERROR: Node.js was not found on PATH." -ForegroundColor Red
    Write-Host "Install Node.js 20+ (22.12+ recommended): https://nodejs.org/en/download"
    Write-Host "Or: winget install OpenJS.NodeJS.LTS"
    Write-Host "Then re-run: powershell -ExecutionPolicy Bypass -File .\install.ps1"
    exit 1
}

$nodeVersion = & node --version 2>$null
$nodeMajor = & node -p "process.versions.node.split('.')[0]" 2>$null
$majorNumber = 0
if ($nodeMajor -match '^\d+$') { $majorNumber = [int]$nodeMajor }
if ($majorNumber -lt 20) {
    Write-Host "ERROR: Node.js $nodeVersion is too old; Local Chromium needs Node.js >= 20 (22.12+ recommended)." -ForegroundColor Red
    Write-Host "Fix: install Node.js 22 LTS from https://nodejs.org/en/download"
    Write-Host "     or: winget install OpenJS.NodeJS.LTS"
    Write-Host "Then re-run: powershell -ExecutionPolicy Bypass -File .\install.ps1"
    exit 1
}

$forward = @()
if ($Check) { $forward += "--check" }
if ($Yes) { $forward += "--yes" }
if ($Rest) { $forward += $Rest }

& node (Join-Path $Root "scripts/lib/bootstrap.mjs") @forward
exit $LASTEXITCODE
