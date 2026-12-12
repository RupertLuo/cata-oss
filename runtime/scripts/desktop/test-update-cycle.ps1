[CmdletBinding()]
param(
    [string]$ReleaseDirectory = "apps/catalyst-desktop/release",
    [string]$PreviousInstaller = "",
    [string]$ManagedUpgradeTest = "",
    [string]$SigningSubject = "CN=Catalyst Software",
    [switch]$AllowUnsignedLocal
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Invoke-Native([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Program failed with exit code $LASTEXITCODE" }
}

function Resolve-OptionalFile([string]$Path, [string]$Base) {
    if ([string]::IsNullOrWhiteSpace($Path)) { return "" }
    $candidate = if ([IO.Path]::IsPathRooted($Path)) { $Path } else { Join-Path $Base $Path }
    if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) {
        throw "required update-cycle file is missing: $candidate"
    }
    return (Resolve-Path -LiteralPath $candidate).Path
}

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path
$release = if ([IO.Path]::IsPathRooted($ReleaseDirectory)) {
    $ReleaseDirectory
} else {
    Join-Path $repoRoot $ReleaseDirectory
}
$release = (Resolve-Path -LiteralPath $release).Path
$verify = Join-Path $PSScriptRoot "verify-release.ps1"
$verifyParameters = @{
    ReleaseDirectory = $release
    SigningSubject = $SigningSubject
}
if ($AllowUnsignedLocal) { $verifyParameters.AllowUnsignedLocal = $true }
& $verify @verifyParameters
if (-not $?) { throw "verify-release.ps1 failed" }

Push-Location $repoRoot
try {
    Invoke-Native cargo @("test", "-p", "catalyst-bootstrapper")
    Invoke-Native npm.cmd @(
        "--prefix", "apps/catalyst-desktop", "test", "--", "--run",
        "src/main/post-update-health-mode.test.ts", "src/main/updates"
    )
    Invoke-Native npm.cmd @("--prefix", "services/catalyst-skill-auth", "test")
    Invoke-Native npm.cmd @("--prefix", "ops/catalyst-skill-admin", "test")
} finally { Pop-Location }

$PreviousInstaller = Resolve-OptionalFile $PreviousInstaller $repoRoot
$ManagedUpgradeTest = Resolve-OptionalFile $ManagedUpgradeTest $repoRoot
if (
    -not [string]::IsNullOrWhiteSpace($PreviousInstaller) -or
    -not [string]::IsNullOrWhiteSpace($ManagedUpgradeTest)
) {
    if (
        [string]::IsNullOrWhiteSpace($PreviousInstaller) -or
        [string]::IsNullOrWhiteSpace($ManagedUpgradeTest)
    ) {
        throw "PreviousInstaller and ManagedUpgradeTest must be provided together"
    }
    if ($env:CATALYST_UPDATE_E2E_VM -cne "1") {
        throw "managed install tests are restricted to a disposable CATALYST_UPDATE_E2E_VM"
    }
    if (-not $AllowUnsignedLocal) {
        $signature = Get-AuthenticodeSignature -LiteralPath $PreviousInstaller
        if (
            $signature.Status -ne [Management.Automation.SignatureStatus]::Valid -or
            $null -eq $signature.SignerCertificate -or
            $signature.SignerCertificate.Subject -cne $SigningSubject
        ) {
            throw "previous installer signature is invalid"
        }
    }
    & $ManagedUpgradeTest `
        -ReleaseDirectory $release `
        -PreviousInstaller $PreviousInstaller `
        -SigningSubject $SigningSubject `
        -AllowUnsignedLocal:$AllowUnsignedLocal
    if (-not $?) { throw "managed disposable-VM upgrade test failed" }
}

Write-Output "Desktop update cycle checks passed."
