#Requires -Version 5.1

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$CatalogRoot,
    [Parameter(Mandatory = $true)]
    [string]$InspectJson
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Read-TomlString([string]$Body, [string]$Name) {
    $match = [regex]::Match(
        $Body,
        "(?m)(?:^|,\s*)\s*$([regex]::Escape($Name))\s*=\s*`"([^`"]+)`""
    )
    if (-not $match.Success) { throw "catalog metadata is missing $Name" }
    return $match.Groups[1].Value
}

$catalogRootPath = (Resolve-Path -LiteralPath $CatalogRoot).Path
$catalogPath = Join-Path $catalogRootPath "catalog.toml"
$inspectPath = (Resolve-Path -LiteralPath $InspectJson).Path
if (-not (Test-Path -LiteralPath $catalogPath -PathType Leaf)) {
    throw "private Skill catalog is missing"
}

$expected = [Collections.Generic.Dictionary[string, string]]::new([StringComparer]::Ordinal)
$catalogBody = Get-Content -LiteralPath $catalogPath -Raw
foreach ($packageMatch in [regex]::Matches($catalogBody, '\{([^{}]+)\}')) {
    $packageBody = $packageMatch.Groups[1].Value
    # Every catalog row is a private, encrypted package — public Skills live in their own
    # source tree and never appear here — so there is nothing left to filter on.
    $packageId = Read-TomlString $packageBody "id"
    $packagePath = Read-TomlString $packageBody "path"
    $kind = Read-TomlString $packageBody "kind"
    $manifestName = switch ($kind) {
        "skill" { "catalyst-skill.toml" }
        "internal-skill" { "catalyst-skill.toml" }
        default { throw "unsupported private package kind: $kind" }
    }
    $manifestPath = Join-Path (Join-Path $catalogRootPath $packagePath) $manifestName
    if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
        throw "private package manifest is missing for $packageId"
    }
    $version = Read-TomlString (Get-Content -LiteralPath $manifestPath -Raw) "version"
    if ($expected.ContainsKey($packageId)) { throw "duplicate private package id: $packageId" }
    $expected.Add($packageId, $version)
}

$actual = [Collections.Generic.Dictionary[string, string]]::new([StringComparer]::Ordinal)
$decodedEntries = Get-Content -LiteralPath $inspectPath -Raw | ConvertFrom-Json
$entries = if ($null -eq $decodedEntries) { @() } else { @($decodedEntries) }
foreach ($entry in $entries) {
    $packageId = [string]$entry.skill_id
    $version = [string]$entry.version
    if ([string]::IsNullOrWhiteSpace($packageId) -or [string]::IsNullOrWhiteSpace($version)) {
        throw "private bundle inspect metadata is incomplete"
    }
    if ($actual.ContainsKey($packageId)) { throw "private bundle contains a duplicate package id" }
    $actual.Add($packageId, $version)
}

if ($actual.Count -ne $expected.Count) {
    throw "private bundle catalog count does not match the current source catalog"
}
foreach ($packageId in $expected.Keys) {
    if (-not $actual.ContainsKey($packageId) -or $actual[$packageId] -cne $expected[$packageId]) {
        throw "private bundle is stale or incompatible with the current source catalog"
    }
}

Write-Output "Private Skill bundle metadata matches the current catalog."
