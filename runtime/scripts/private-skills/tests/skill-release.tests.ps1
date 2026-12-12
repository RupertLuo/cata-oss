#Requires -Version 5.1

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "../../.."))
$builder = Join-Path $repoRoot "scripts/private-skills/build-skill-release.ps1"
$verifier = Join-Path $repoRoot "scripts/private-skills/verify-ib-skill-release.ps1"

foreach ($required in @($builder, $verifier)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
        throw "Skill Release tooling is missing: $required"
    }
}

function Write-Utf8NoBom {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Value
    )
    [IO.File]::WriteAllText($Path, $Value, [Text.UTF8Encoding]::new($false))
}

function Assert-ReleaseOutput {
    param([Parameter(Mandatory = $true)][string]$Root)

    $client = Join-Path $Root "client"
    $expected = @(
        "authorization/skill-keys.json",
        "client/private-skills-manifest.json",
        "client/private-skills.bundle"
    )
    $actual = @(
        Get-ChildItem -LiteralPath $Root -Recurse -File |
            ForEach-Object {
                $_.FullName.Substring($Root.Length + 1).Replace('\', '/')
            } |
            Sort-Object
    )
    if (($actual -join "`n") -cne (($expected | Sort-Object) -join "`n")) {
        throw "Skill Release output set mismatch: $($actual -join ', ')"
    }
    if (Test-Path -LiteralPath (Join-Path $client "skill-keys.json")) {
        throw "Skill keys must never be copied into the client release"
    }

    $manifestPath = Join-Path $client "private-skills-manifest.json"
    $manifestBytes = [IO.File]::ReadAllBytes($manifestPath)
    $manifestText = [Text.Encoding]::UTF8.GetString($manifestBytes)
    if (-not $manifestText.EndsWith("`n") -or $manifestText.Contains("`r")) {
        throw "Skill Release manifest must use one canonical LF-terminated encoding"
    }
    $orderedFields = @(
        '"schemaVersion"', '"releaseId"', '"releaseSequence"', '"createdAt"',
        '"bundleFormatVersion"', '"bundleLength"', '"bundleSha256"',
        '"packageCount"',
        '"minimumAppServerVersion"', '"maximumAppServerVersion"',
        '"minimumPrivateProtocolVersion"', '"maximumPrivateProtocolVersion"'
    )
    $position = -1
    foreach ($field in $orderedFields) {
        $next = $manifestText.IndexOf($field, $position + 1, [StringComparison]::Ordinal)
        if ($next -le $position) {
            throw "Skill Release manifest field order is not canonical at $field"
        }
        $position = $next
    }

    $manifest = $manifestText | ConvertFrom-Json
    $bundle = Join-Path $client "private-skills.bundle"
    $item = Get-Item -LiteralPath $bundle
    $digest = (Get-FileHash -Algorithm SHA256 -LiteralPath $bundle).Hash.ToLowerInvariant()
    if ([long]$manifest.bundleLength -ne $item.Length -or $manifest.bundleSha256 -cne $digest) {
        throw "Skill Release manifest does not describe the emitted bundle"
    }
    return $manifest
}

function Assert-ReleaseScopedIdentities {
    param(
        [Parameter(Mandatory = $true)][string]$Root,
        [Parameter(Mandatory = $true)][long]$ReleaseSequence
    )

    $bundlePath = Join-Path $Root "client/private-skills.bundle"
    $bundle = [IO.File]::ReadAllBytes($bundlePath)
    if ($bundle.Length -lt 20 -or [Text.Encoding]::ASCII.GetString($bundle, 0, 8) -cne "CATSKL01") {
        throw "Skill Release test bundle header is invalid"
    }
    $indexLength = [int][BitConverter]::ToUInt64($bundle, 12)
    $entries = [Text.Encoding]::UTF8.GetString($bundle, 20, $indexLength) | ConvertFrom-Json
    $keys = Get-Content -LiteralPath (Join-Path $Root "authorization/skill-keys.json") -Raw | ConvertFrom-Json
    if ($entries.Count -ne 1 -or $keys.Count -ne 1) {
        throw "Skill Release fixture must contain one bundle entry and one key"
    }
    $expected = "1.0.0+release.$ReleaseSequence"
    if ([string]$entries[0].version -cne $expected -or
        [string]$keys[0].identity.version -cne $expected) {
        throw "Skill Release fixture identities are not scoped to $expected"
    }
}

$temp = Join-Path ([IO.Path]::GetTempPath()) ("catalyst-skill-release-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $temp -Force | Out-Null
try {
    $skills = Join-Path $temp "skills"
    $skill = Join-Path $skills "alpha"
    New-Item -ItemType Directory -Path $skill -Force | Out-Null
    Write-Utf8NoBom (Join-Path $skills "catalog.toml") @'
schema_version = 1

[[packages]]
id = "alpha"
path = "alpha"
kind = "skill"
origin = "catalyst"
exposure = "user"
'@
    Write-Utf8NoBom (Join-Path $skill "SKILL.md") @'
---
name: alpha
description: Skill Release fixture
---

private Skill Release fixture
'@
    Write-Utf8NoBom (Join-Path $skill "catalyst-skill.toml") @'
schema_version = 2
skill_id = "alpha"
version = "1.0.0"
required_capability = "skill.alpha"
'@

    $common = @{
        SkillsRoot = $skills
        ReleaseId = "skills-test-1"
        ReleaseSequence = 7
        CreatedAt = "2026-07-11T00:00:00Z"
        MinimumAppServerVersion = "0.1.0"
        MaximumAppServerVersion = "0.1.0"
        MinimumPrivateProtocolVersion = 40
        MaximumPrivateProtocolVersion = 43
    }
    $first = Join-Path $temp "first"
    $second = Join-Path $temp "second"
    & $builder @common -OutputRoot $first
    if (-not $?) { throw "first Skill Release build failed" }
    & $builder @common -OutputRoot $second
    if (-not $?) { throw "second Skill Release build failed" }

    $incompatible = @{} + $common
    foreach ($case in @(
        @{ Name = "39-43"; Minimum = 39; Maximum = 43 },
        @{ Name = "40-44"; Minimum = 40; Maximum = 44 },
        @{ Name = "43-42"; Minimum = 43; Maximum = 42 },
        @{ Name = "43-43"; Minimum = 43; Maximum = 43 }
    )) {
        $incompatible.MinimumPrivateProtocolVersion = $case.Minimum
        $incompatible.MaximumPrivateProtocolVersion = $case.Maximum
        try {
            & $builder @incompatible -OutputRoot (Join-Path $temp "incompatible-$($case.Name)") | Out-Null
            throw "Skill Release builder accepted private protocol range $($case.Name)"
        } catch {
            if ($_.Exception.Message -cne "Skill Release compatibility must require bundle format 5 and private protocols 40-43") {
                throw
            }
        }
    }

    $firstManifest = Assert-ReleaseOutput $first
    $secondManifest = Assert-ReleaseOutput $second
    if ($firstManifest.bundleSha256 -ceq $secondManifest.bundleSha256) {
        throw "Repeated Skill Release packing must use fresh encryption nonces"
    }

    foreach ($root in @($first, $second)) {
        Assert-ReleaseScopedIdentities -Root $root -ReleaseSequence 7
    }

    # A key table from a different pack must not pass: the two builds above used
    # fresh nonces, so swapping one in changes every ciphertext digest.
    $swapped = Join-Path $temp "swapped"
    New-Item -ItemType Directory -Path (Join-Path $swapped "authorization") -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $first "client") -Destination (Join-Path $swapped "client") -Recurse
    Copy-Item `
        -LiteralPath (Join-Path $second "authorization/skill-keys.json") `
        -Destination (Join-Path $swapped "authorization/skill-keys.json")
    $swappedKeys = @(Get-Content -LiteralPath (Join-Path $swapped "authorization/skill-keys.json") -Raw | ConvertFrom-Json)
    $firstKeys = @(Get-Content -LiteralPath (Join-Path $first "authorization/skill-keys.json") -Raw | ConvertFrom-Json)
    if ([string]$swappedKeys[0].identity.ciphertext_sha256 -ceq [string]$firstKeys[0].identity.ciphertext_sha256) {
        throw "Independent packs must not share a ciphertext digest"
    }

} finally {
    Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Output "skill-release: ok"
