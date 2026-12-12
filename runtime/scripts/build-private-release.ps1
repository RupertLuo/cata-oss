#Requires -Version 5.1

[CmdletBinding()]
param(
    [switch]$DryRun,
    [string]$SshHost = "",
    [string]$SkillsSource = "",
    [string]$OutputDir = "",
    [string]$ReleaseId = "",
    [long]$ReleaseSequence = 0,
    [string]$CreatedAt = "",
    [string]$MinimumAppServerVersion = "0.1.0",
    [string]$MaximumAppServerVersion = "0.1.0",
    [int]$MinimumPrivateProtocolVersion = 0,
    [int]$MaximumPrivateProtocolVersion = 0
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Write-ReleaseStep {
    param([Parameter(Mandatory = $true)][string]$Name)
    Write-Output "RELEASE_STEP:$Name"
}

function Resolve-FullPath {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Base
    )
    $candidate = if ([System.IO.Path]::IsPathRooted($Path)) { $Path } else { Join-Path $Base $Path }
    [IO.Path]::GetFullPath($candidate)
}

function Invoke-Node {
    param([Parameter(Mandatory = $true)][string[]]$Arguments)
    & node @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "node failed with exit code $LASTEXITCODE"
    }
}

if ($DryRun) {
    Write-ReleaseStep "VERIFY_PRE"
    Write-Output "powershell scripts/private-skills/verify-ib-skill-release.ps1 -SkillsRoot <skills-source>"
    Write-ReleaseStep "PACK_RELEASE"
    Write-Output "powershell scripts/private-skills/build-skill-release.ps1 -SkillsRoot <skills-source> -OutputRoot <output>"
    Write-ReleaseStep "VERIFY_RELEASE"
    Write-Output "powershell scripts/private-skills/verify-ib-skill-release.ps1 -BundlePath <output>/client/private-skills.bundle -KeysPath <output>/authorization/skill-keys.json -ReleaseSequence <sequence>"
    Write-ReleaseStep "PUBLISH"
    Write-Output "node ops/catalyst-skill-admin/catalyst-skill-admin.mjs --ssh <host> release publish --keys <skill-keys.json>"
    Write-ReleaseStep "CHECKSUM"
    Write-Output "write SHA256SUMS.txt for the independent Skill Release"
    exit 0
}

$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
. (Join-Path $repoRoot "scripts/runtime/json-contract.ps1")
$compatibility = Read-CatalystReleaseCompatibility (Join-Path $repoRoot "scripts/runtime/release-compatibility.json")
if ($MinimumPrivateProtocolVersion -eq 0 -and $MaximumPrivateProtocolVersion -eq 0) {
    $MinimumPrivateProtocolVersion = [int]$compatibility.minimumSkillPrivateProtocolVersion
    $MaximumPrivateProtocolVersion = [int]$compatibility.maximumSkillPrivateProtocolVersion
}
if ([string]::IsNullOrWhiteSpace($SkillsSource)) { $SkillsSource = Join-Path $repoRoot "skills" }
if ([string]::IsNullOrWhiteSpace($OutputDir)) { $OutputDir = Join-Path $repoRoot "target/skill-release" }
if ([string]::IsNullOrWhiteSpace($CreatedAt)) {
    $CreatedAt = [DateTimeOffset]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ")
}

$SkillsSource = Resolve-FullPath $SkillsSource $repoRoot
$OutputDir = Resolve-FullPath $OutputDir $repoRoot
$sourceVerifier = Join-Path $PSScriptRoot "private-skills/verify-ib-skill-release.ps1"
$releaseBuilder = Join-Path $PSScriptRoot "private-skills/build-skill-release.ps1"
$adminEntry = Join-Path $repoRoot "ops/catalyst-skill-admin/catalyst-skill-admin.mjs"

if ($SshHost -notmatch '^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$') {
    throw "SshHost must be a configured SSH host alias"
}
if ([string]::IsNullOrWhiteSpace($ReleaseId) -or $ReleaseSequence -lt 1) {
    throw "ReleaseId and a positive ReleaseSequence are required"
}
foreach ($path in @($SkillsSource, $sourceVerifier, $releaseBuilder, $adminEntry)) {
    if (-not (Test-Path -LiteralPath $path)) { throw "private Skill release input is missing: $path" }
}

Push-Location $repoRoot
try {
    Write-ReleaseStep "VERIFY_PRE"
    & $sourceVerifier -SkillsRoot $SkillsSource
    if (-not $?) { throw "Private Skill source coverage verification failed" }

    Write-ReleaseStep "PACK_RELEASE"
    & $releaseBuilder `
        -SkillsRoot $SkillsSource `
        -OutputRoot $OutputDir `
        -ReleaseId $ReleaseId `
        -ReleaseSequence $ReleaseSequence `
        -CreatedAt $CreatedAt `
        -MinimumAppServerVersion $MinimumAppServerVersion `
        -MaximumAppServerVersion $MaximumAppServerVersion `
        -MinimumPrivateProtocolVersion $MinimumPrivateProtocolVersion `
        -MaximumPrivateProtocolVersion $MaximumPrivateProtocolVersion
    if (-not $?) { throw "Independent Skill Release build failed" }

    Write-ReleaseStep "VERIFY_RELEASE"
    $clientRoot = Join-Path $OutputDir "client"
    $keysPath = Join-Path $OutputDir "authorization/skill-keys.json"
    & $sourceVerifier `
        -SkillsRoot $SkillsSource `
        -BundlePath (Join-Path $clientRoot "private-skills.bundle") `
        -KeysPath $keysPath `
        -ReleaseSequence $ReleaseSequence
    if (-not $?) { throw "Release-scoped private package verification failed" }
    # The plaintext-leak scan lives in the verifier invoked above, which reads
    # the produced bundle and rejects it if any private plaintext marker
    # survives. It looks for SKILL.body.md and catalyst-skill.toml, which every
    # package's plaintext archive contains, so encryption silently doing nothing
    # cannot pass. The scan this replaced needed a sentinel committed into the
    # Skill sources — there is none — and an external ripgrep, so it could never
    # succeed on a clean checkout.

    Write-ReleaseStep "PUBLISH"
    # One call carries the whole release's key table, so a partial publish cannot
    # leave some Skills of this release unusable.
    $keys = Get-Content -LiteralPath $keysPath -Raw | ConvertFrom-Json
    if ($keys.Count -lt 1) { throw "packer produced no release keys" }
    Invoke-Node @($adminEntry, "--ssh", $SshHost, "release", "publish", "--keys", $keysPath)

    Write-ReleaseStep "CHECKSUM"
    $hashLines = Get-ChildItem -LiteralPath $clientRoot -File | Sort-Object Name | ForEach-Object {
        $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $_.FullName).Hash.ToLowerInvariant()
        "$hash  $($_.Name)"
    }
    [IO.File]::WriteAllText(
        (Join-Path $OutputDir "SHA256SUMS.txt"),
        (($hashLines -join "`n") + "`n"),
        [Text.UTF8Encoding]::new($false)
    )
} finally {
    Pop-Location
}

Write-Output "SKILL_RELEASE=$OutputDir"
