$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "../../..")).Path
$script = Join-Path $repoRoot "scripts/desktop/test-install-matrix.ps1"
if (-not (Test-Path -LiteralPath $script -PathType Leaf)) {
    throw "desktop install matrix script is missing"
}
$body = Get-Content -LiteralPath $script -Raw
foreach ($contract in @(
    "CATALYST_UPDATE_E2E_VM",
    "fresh-install",
    "previous-stable-upgrade",
    "two-stable-upgrade",
    "failure-matrix.json",
    "codexResume",
    "privateSkills",
    "bootstrapper-rollback",
    "release-revoked",
    "verify-release.ps1"
)) {
    if ($body.IndexOf($contract, [StringComparison]::Ordinal) -lt 0) {
        throw "desktop install matrix is missing contract: $contract"
    }
}
Write-Output "Desktop install matrix contract tests passed."
