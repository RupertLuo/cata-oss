$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "../../..")).Path
$script = Join-Path $repoRoot "scripts/desktop/test-update-cycle.ps1"
if (-not (Test-Path -LiteralPath $script -PathType Leaf)) {
    throw "desktop update cycle script is missing"
}
$body = Get-Content -LiteralPath $script -Raw
foreach ($contract in @(
    "verify-release.ps1",
    "catalyst-bootstrapper",
    "src/main/updates",
    "catalyst-skill-auth",
    "CATALYST_UPDATE_E2E_VM",
    "PreviousInstaller",
    "ManagedUpgradeTest"
)) {
    if ($body.IndexOf($contract, [StringComparison]::Ordinal) -lt 0) {
        throw "desktop update cycle script is missing contract: $contract"
    }
}
Write-Output "Desktop update cycle contract tests passed."
