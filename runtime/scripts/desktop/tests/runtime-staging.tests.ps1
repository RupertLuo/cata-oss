$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "../../..")).Path
$stagingScript = Join-Path $repoRoot "scripts/desktop/stage-app-server-runtime.ps1"
$e2eScript = Join-Path $repoRoot "scripts/desktop/build-e2e-app-server.ps1"

if (-not (Test-Path -LiteralPath $stagingScript -PathType Leaf)) {
    throw "Desktop app-server runtime staging script is missing"
}

$stagingBody = Get-Content -LiteralPath $stagingScript -Raw
foreach ($contract in @(
    "prepare-document-runtime.ps1",
    "Split-Path -Parent",
    'Join-Path $appServerDirectory "runtime"'
)) {
    if ($stagingBody.IndexOf($contract, [StringComparison]::Ordinal) -lt 0) {
        throw "Runtime staging script is missing contract: $contract"
    }
}

$e2eBody = Get-Content -LiteralPath $e2eScript -Raw
foreach ($contract in @(
    "stage-app-server-runtime.ps1",
    "catalyst-app-server.exe"
)) {
    if ($e2eBody.IndexOf($contract, [StringComparison]::Ordinal) -lt 0) {
        throw "E2E app-server build is missing runtime contract: $contract"
    }
}

Write-Output "Desktop runtime staging contract tests passed."
