[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$ReleaseDirectory,
    [Parameter(Mandatory = $true)][string]$PreviousStableInstaller,
    [Parameter(Mandatory = $true)][string]$OldestStableInstaller,
    [Parameter(Mandatory = $true)][string]$Harness,
    [Parameter(Mandatory = $true)][string]$EvidenceDirectory,
    [string]$SigningSubject = "CN=Catalyst Software",
    [switch]$AllowUnsignedLocal
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

if ($env:CATALYST_UPDATE_E2E_VM -cne "1") {
    throw "install matrix is restricted to a disposable CATALYST_UPDATE_E2E_VM"
}

function Resolve-RequiredFile([string]$Value, [string]$Label) {
    if (-not (Test-Path -LiteralPath $Value -PathType Leaf)) {
        throw "$Label is missing: $Value"
    }
    return (Resolve-Path -LiteralPath $Value).Path
}

function Assert-TrueProperty($Object, [string]$Name, [string]$Evidence) {
    $property = $Object.PSObject.Properties[$Name]
    if ($null -eq $property -or $property.Value -cne $true) {
        throw "$Evidence did not prove $Name"
    }
}

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path
$release = (Resolve-Path -LiteralPath $ReleaseDirectory).Path
$previous = Resolve-RequiredFile $PreviousStableInstaller "previous stable installer"
$oldest = Resolve-RequiredFile $OldestStableInstaller "oldest stable installer"
$harnessPath = Resolve-RequiredFile $Harness "managed VM harness"
New-Item -ItemType Directory -Path $EvidenceDirectory -Force | Out-Null
$evidenceRoot = (Resolve-Path -LiteralPath $EvidenceDirectory).Path

$verifyParameters = @{
    ReleaseDirectory = $release
    SigningSubject = $SigningSubject
}
if ($AllowUnsignedLocal) { $verifyParameters.AllowUnsignedLocal = $true }
& (Join-Path $PSScriptRoot "verify-release.ps1") @verifyParameters
if (-not $?) { throw "verify-release.ps1 failed" }

$current = Get-ChildItem -LiteralPath $release -Filter "Catalyst-Setup-*.exe" -File |
    Sort-Object Name |
    Select-Object -First 1 -ExpandProperty FullName
if ([string]::IsNullOrWhiteSpace($current)) { throw "current Catalyst installer is missing" }

$scenarios = @(
    @{ Name = "fresh-install"; Installers = @($current) },
    @{ Name = "previous-stable-upgrade"; Installers = @($previous, $current) },
    @{ Name = "two-stable-upgrade"; Installers = @($oldest, $previous, $current) }
)
$requiredAssertions = @(
    "userData", "codexResume", "privateSkills", "protocol",
    "migration", "signature", "uninstall"
)

foreach ($scenario in $scenarios) {
    & $harnessPath `
        -Scenario $scenario.Name `
        -Installers $scenario.Installers `
        -EvidenceDirectory $evidenceRoot `
        -SigningSubject $SigningSubject `
        -AllowUnsignedLocal:$AllowUnsignedLocal
    if (-not $?) { throw "managed VM harness failed: $($scenario.Name)" }
    $evidencePath = Join-Path $evidenceRoot "$($scenario.Name).json"
    $evidence = Get-Content -LiteralPath $evidencePath -Raw | ConvertFrom-Json
    Assert-TrueProperty $evidence "passed" $scenario.Name
    foreach ($assertion in $requiredAssertions) {
        Assert-TrueProperty $evidence.assertions $assertion $scenario.Name
    }
}

$failureMatrixPath = Join-Path $evidenceRoot "failure-matrix.json"
$failureMatrix = Get-Content -LiteralPath $failureMatrixPath -Raw | ConvertFrom-Json
$requiredFailures = @(
    "network-offline",
    "download-interrupted",
    "hash-invalid",
    "signature-invalid",
    "active-work-deferred",
    "db-migration-failed",
    "app-server-handshake-failed",
    "bootstrapper-rollback",
    "mandatory-update",
    "release-revoked"
)
foreach ($case in $requiredFailures) {
    $match = @($failureMatrix.cases | Where-Object { $_.id -ceq $case })
    if ($match.Count -ne 1 -or $match[0].passed -cne $true) {
        throw "failure-matrix.json did not prove $case"
    }
}

Write-Output "DESKTOP_INSTALL_MATRIX_EVIDENCE=$evidenceRoot"
Write-Output "Desktop install and upgrade matrix passed."
