#Requires -Version 5.1

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$SkillsRoot,
    [Parameter(Mandatory = $true)][string]$OutputRoot,
    [Parameter(Mandatory = $true)][string]$ReleaseId,
    [Parameter(Mandatory = $true)][long]$ReleaseSequence,
    [Parameter(Mandatory = $true)][string]$CreatedAt,
    [Parameter(Mandatory = $true)][string]$MinimumAppServerVersion,
    [Parameter(Mandatory = $true)][string]$MaximumAppServerVersion,
    [Parameter(Mandatory = $true)][int]$MinimumPrivateProtocolVersion,
    [Parameter(Mandatory = $true)][int]$MaximumPrivateProtocolVersion
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "../runtime/json-contract.ps1")

$compatibility = Read-CatalystReleaseCompatibility (Join-Path $PSScriptRoot "../runtime/release-compatibility.json")
if ($MinimumPrivateProtocolVersion -ne $compatibility.minimumSkillPrivateProtocolVersion -or
    $MaximumPrivateProtocolVersion -ne $compatibility.maximumSkillPrivateProtocolVersion) {
    throw "Skill Release compatibility must require bundle format $($compatibility.privateSkillBundleFormat) and private protocols $($compatibility.minimumSkillPrivateProtocolVersion)-$($compatibility.maximumSkillPrivateProtocolVersion)"
}

function Invoke-Checked {
    param(
        [Parameter(Mandatory = $true)][string]$FilePath,
        [Parameter(Mandatory = $true)][string[]]$Arguments
    )
    & $FilePath @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$FilePath failed with exit code $LASTEXITCODE"
    }
}

$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "../.."))
$SkillsRoot = [IO.Path]::GetFullPath($SkillsRoot)
$OutputRoot = [IO.Path]::GetFullPath($OutputRoot)
foreach ($path in @($SkillsRoot)) {
    if (-not (Test-Path -LiteralPath $path)) {
        throw "Skill Release input does not exist: $path"
    }
}
$clientRoot = Join-Path $OutputRoot "client"
$authorizationRoot = Join-Path $OutputRoot "authorization"
if (Test-Path -LiteralPath $OutputRoot) {
    Remove-Item -LiteralPath $OutputRoot -Recurse -Force
}
New-Item -ItemType Directory -Path $clientRoot -Force | Out-Null
New-Item -ItemType Directory -Path $authorizationRoot -Force | Out-Null

$bundle = Join-Path $clientRoot "private-skills.bundle"
$manifest = Join-Path $clientRoot "private-skills-manifest.json"
# Secret material: the data keys. Published to the authorization service, never
# uploaded as a Release asset.
$keys = Join-Path $authorizationRoot "skill-keys.json"

Push-Location $repoRoot
try {
    Invoke-Checked cargo @(
        "run", "--locked", "-q",
        "-p", "catalyst-private-skills",
        "--bin", "catalyst-skill-pack", "--",
        "pack-release",
        "--source", $SkillsRoot,
        "--bundle-out", $bundle,
        "--keys-out", $keys,
        "--manifest-out", $manifest,
        "--release-id", $ReleaseId,
        "--release-sequence", [string]$ReleaseSequence,
        "--created-at", $CreatedAt,
        "--minimum-app-server-version", $MinimumAppServerVersion,
        "--maximum-app-server-version", $MaximumAppServerVersion,
        "--minimum-private-protocol-version", [string]$MinimumPrivateProtocolVersion,
        "--maximum-private-protocol-version", [string]$MaximumPrivateProtocolVersion
    )
    # The key table must cover the bundle exactly. Publishing keys built from a
    # different pack leaves Skills that decrypt to nothing, and nothing later in
    # the pipeline would notice. Repo-wide capability coverage is a separate job
    # and belongs to build-private-release.ps1, not here.
    $bundleBytes = [IO.File]::ReadAllBytes($bundle)
    if ($bundleBytes.Length -lt 20 -or
        [Text.Encoding]::ASCII.GetString($bundleBytes, 0, 8) -cne "CATSKL01") {
        throw "packed bundle header is invalid"
    }
    $indexLength = [int][BitConverter]::ToUInt64($bundleBytes, 12)
    $entries = @([Text.Encoding]::UTF8.GetString($bundleBytes, 20, $indexLength) | ConvertFrom-Json)
    $packedKeys = @(Get-Content -LiteralPath $keys -Raw | ConvertFrom-Json)
    $bundleIdentities = @($entries | ForEach-Object { "$($_.skill_id)@$($_.version)" } | Sort-Object)
    $keyIdentities = @($packedKeys | ForEach-Object { "$($_.identity.skill_id)@$($_.identity.version)" } | Sort-Object)
    if (($bundleIdentities -join "`n") -cne ($keyIdentities -join "`n")) {
        throw "Release keys do not cover the encrypted bundle exactly"
    }
} finally {
    Pop-Location
}

Write-Output "SKILL_RELEASE_CLIENT=$clientRoot"
Write-Output "SKILL_RELEASE_KEYS=$keys"
