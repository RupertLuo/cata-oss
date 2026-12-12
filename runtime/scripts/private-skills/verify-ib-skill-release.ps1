#Requires -Version 5.1

[CmdletBinding()]
param(
    [string]$PackageCatalogPath = "skills/catalog.toml",
    [string]$SkillsRoot = "skills",
    [string]$AuthCapabilitySourcePath = "crates/catalyst-auth-server/src/db.rs",
    [string]$QuickstartRoot = "crates/catalyst-app-server/resources/quickstarts",
    [string]$BundlePath = "",
    [string]$KeysPath = "",
    [long]$ReleaseSequence = 0
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot "../.."))
. (Join-Path $PSScriptRoot "../runtime/json-contract.ps1")

function Resolve-RepositoryPath {
    param([Parameter(Mandatory = $true)][string]$Path)

    if ([System.IO.Path]::IsPathRooted($Path)) {
        return [System.IO.Path]::GetFullPath($Path)
    }
    return [System.IO.Path]::GetFullPath((Join-Path $repoRoot $Path))
}

function Read-RequiredText {
    param([Parameter(Mandatory = $true)][string]$Path)

    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "Required file does not exist: $Path"
    }
    return [System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8)
}

function Get-ReleaseScopedVersion {
    param(
        [Parameter(Mandatory = $true)][string]$SourceVersion,
        [Parameter(Mandatory = $true)][long]$Sequence
    )

    if ($Sequence -lt 1) {
        throw "Release sequence must be positive."
    }
    if ($SourceVersion.Contains('+')) {
        return "$SourceVersion.release.$Sequence"
    }
    return "$SourceVersion+release.$Sequence"
}

function Get-TomlString {
    param(
        [Parameter(Mandatory = $true)][string]$Block,
        [Parameter(Mandatory = $true)][string]$Name
    )

    $match = [regex]::Match(
        $Block,
        "(?m)^\s*" + [regex]::Escape($Name) + "\s*=\s*`"([^`"]+)`"\s*$"
    )
    if (-not $match.Success) {
        throw "TOML field '$Name' is missing or invalid."
    }
    return $match.Groups[1].Value
}

function Get-TomlStringArray {
    param(
        [Parameter(Mandatory = $true)][string]$Block,
        [Parameter(Mandatory = $true)][string]$Name
    )

    $match = [regex]::Match(
        $Block,
        "(?m)^\s*" + [regex]::Escape($Name) + "\s*=\s*\[(.*?)\]\s*$"
    )
    if (-not $match.Success) {
        throw "TOML array '$Name' is missing or invalid."
    }
    return @(
        [regex]::Matches($match.Groups[1].Value, '"([^"]+)"') |
            ForEach-Object { $_.Groups[1].Value }
    )
}

function Get-TomlBlocks {
    param(
        [Parameter(Mandatory = $true)][string]$Text,
        [Parameter(Mandatory = $true)][string]$TableName
    )

    return @(
        [regex]::Matches(
            $Text,
            "(?ms)^\[\[" + [regex]::Escape($TableName) + "\]\]\s*(.*?)(?=^\[\[" +
                [regex]::Escape($TableName) + "\]\]|\z)"
        ) | ForEach-Object { $_.Groups[1].Value }
    )
}

function Get-PackageCatalogEntries {
    param([Parameter(Mandatory = $true)][string]$Text)

    # Mirrors PackageCatalogEntry in crates/catalyst-private-skills/src/package_catalog.rs.
    # That struct is `deny_unknown_fields`, so a field this parser expects but the catalog
    # no longer carries does not degrade to a partial parse — it matches nothing at all.
    $pattern = '(?m)^\s*\{\s*id\s*=\s*"([^"]+)",\s*path\s*=\s*"([^"]+)",\s*kind\s*=\s*"([^"]+)",\s*origin\s*=\s*"([^"]+)",\s*exposure\s*=\s*"([^"]+)"\s*\},?\s*$'
    $entries = @(
        [regex]::Matches($Text, $pattern) | ForEach-Object {
            [pscustomobject]@{
                id = $_.Groups[1].Value
                path = $_.Groups[2].Value
                kind = $_.Groups[3].Value
                origin = $_.Groups[4].Value
                exposure = $_.Groups[5].Value
            }
        }
    )
    # A row the pattern cannot read must fail loudly. Silently parsing a subset is how a
    # release gate ends up verifying nothing while still reporting success.
    $declaredRows = [regex]::Matches($Text, '(?m)^\s*\{\s*id\s*=').Count
    if ($entries.Count -ne $declaredRows) {
        throw "Could not parse every package row in the catalog ($($entries.Count) parsed, $declaredRows declared)."
    }
    return $entries
}

function Assert-Unique {
    param(
        [Parameter(Mandatory = $true)][object[]]$Values,
        [Parameter(Mandatory = $true)][string]$Label
    )

    $duplicates = @(
        $Values |
            Group-Object |
            Where-Object { $_.Count -gt 1 } |
            ForEach-Object { $_.Name }
    )
    if ($duplicates.Count -gt 0) {
        throw "$Label contains duplicates: $($duplicates -join ', ')"
    }
}

function Test-ContainsBytes {
    param(
        [Parameter(Mandatory = $true)][byte[]]$Haystack,
        [Parameter(Mandatory = $true)][byte[]]$Needle
    )

    if ($Needle.Length -eq 0 -or $Haystack.Length -lt $Needle.Length) {
        return $false
    }
    for ($start = 0; $start -le $Haystack.Length - $Needle.Length; $start++) {
        $matched = $true
        for ($offset = 0; $offset -lt $Needle.Length; $offset++) {
            if ($Haystack[$start + $offset] -ne $Needle[$offset]) {
                $matched = $false
                break
            }
        }
        if ($matched) {
            return $true
        }
    }
    return $false
}

$PackageCatalogPath = Resolve-RepositoryPath $PackageCatalogPath
$SkillsRoot = Resolve-RepositoryPath $SkillsRoot
$AuthCapabilitySourcePath = Resolve-RepositoryPath $AuthCapabilitySourcePath
$QuickstartRoot = Resolve-RepositoryPath $QuickstartRoot
if (-not [string]::IsNullOrWhiteSpace($BundlePath)) {
    $BundlePath = Resolve-RepositoryPath $BundlePath
}
if (-not [string]::IsNullOrWhiteSpace($KeysPath)) {
    $KeysPath = Resolve-RepositoryPath $KeysPath
}

$packageCatalogText = Read-RequiredText $PackageCatalogPath
$catalogDescriptors = @(Get-PackageCatalogEntries -Text $packageCatalogText)
if ($catalogDescriptors.Count -eq 0) {
    throw "Active package catalog must not be empty."
}
Assert-Unique -Values @($catalogDescriptors.id) -Label "Active package IDs"
Assert-Unique -Values @($catalogDescriptors.path) -Label "Active package paths"

$foreignDescriptors = @(
    $catalogDescriptors | Where-Object {
        $_.origin -cne "catalyst" -or
        @("skill", "internal-skill") -cnotcontains $_.kind
    }
)
if ($foreignDescriptors.Count -gt 0) {
    throw "Active packages must be native Catalyst packages: $($foreignDescriptors.id -join ', ')"
}

# Every catalog entry is a private, encrypted package: public Skills have their own
# source tree and are never listed here, and the expert kind is retired — the Rust
# parser rejects both. So the whole catalog is the bundle's membership list, and
# there is no delivery axis left to filter on.
$packageDescriptors = $catalogDescriptors

$packageReleases = @(
    foreach ($package in $packageDescriptors) {
        $packageRoot = Join-Path $SkillsRoot $package.path
        if (-not (Test-Path -LiteralPath $packageRoot -PathType Container)) {
            throw "Active package directory is missing: $($package.id)"
        }
        $skillDocument = Join-Path $packageRoot "SKILL.md"
        if (-not (Test-Path -LiteralPath $skillDocument -PathType Leaf)) {
            throw "Active Skill document is missing: $skillDocument"
        }
        $manifestPath = Join-Path $packageRoot "catalyst-skill.toml"
        $manifest = Read-RequiredText $manifestPath
        $manifestId = Get-TomlString -Block $manifest -Name "skill_id"
        $requiredCapability = Get-TomlString -Block $manifest -Name "required_capability"
        if ($manifestId -cne $package.id) {
            throw "Active package manifest identity does not match catalog.toml: $($package.id)"
        }
        [pscustomobject]@{
            id = $package.id
            version = Get-TomlString -Block $manifest -Name "version"
            required_capability = $requiredCapability
            package_kind = $package.kind
        }
    }
)
$expectedPackageCount = $packageReleases.Count
Assert-Unique -Values @($packageReleases | ForEach-Object { "$($_.id)@$($_.version)" }) `
    -Label "Active package release identities"

# Read every migration, not a hand-listed subset. The old enumeration silently
# went stale whenever a migration introduced a capability — catalyst-ppt-lite and
# catalyst-ppt-pro arrive in the retire-smasher migration, which was never added
# to the list — and the check then reports a capability as missing when it is in
# fact seeded.
function Read-MigrationCorpus {
    param([Parameter(Mandatory = $true)][string]$Directory)

    $root = Resolve-RepositoryPath $Directory
    if (-not (Test-Path -LiteralPath $root -PathType Container)) {
        throw "Authorization migration directory is missing: $Directory"
    }
    $files = @(Get-ChildItem -LiteralPath $root -Filter "*.sql" -File | Sort-Object Name)
    if ($files.Count -eq 0) {
        throw "Authorization migration directory has no migrations: $Directory"
    }
    return ($files | ForEach-Object { Read-RequiredText $_.FullName }) -join "`n"
}

$authMigration = (Read-RequiredText $AuthCapabilitySourcePath) + "`n" +
    (Read-MigrationCorpus "crates/catalyst-auth-server/migrations")
$nodeAuthMigration = Read-MigrationCorpus "services/catalyst-skill-auth/migrations"
foreach ($package in $packageReleases) {
    $capability = $package.required_capability
    if ($authMigration.IndexOf($capability, [System.StringComparison]::Ordinal) -lt 0) {
        throw "Authorization capability sources are missing $capability."
    }
    if ($nodeAuthMigration.IndexOf($capability, [System.StringComparison]::Ordinal) -lt 0) {
        throw "Production Node authorization migrations are missing $capability."
    }
}

if (-not (Test-Path -LiteralPath $QuickstartRoot -PathType Container)) {
    throw "QuickStart directory does not exist: $QuickstartRoot"
}
$quickstartFiles = @(Get-ChildItem -LiteralPath $QuickstartRoot -Filter "*.json" -File)
if ($quickstartFiles.Count -ne 3) {
    throw "Exactly three QuickStart definitions are required; found $($quickstartFiles.Count)."
}
foreach ($quickstartFile in $quickstartFiles) {
    $quickstart = Read-RequiredText $quickstartFile.FullName | ConvertFrom-Json
    if ($null -eq $quickstart.atomicSkill -or
        [string]::IsNullOrWhiteSpace([string]$quickstart.atomicSkill.skillId)) {
        throw "QuickStart $($quickstart.id) must select one IB private Skill."
    }
    if ($null -ne ($quickstart.atomicSkill.PSObject.Properties | Where-Object Name -ceq "version")) {
        throw "QuickStart $($quickstart.id) must reference the Skill by ID only; the bundle owns the version."
    }
    $matches = @(
        $packageReleases | Where-Object {
            $_.id -ceq [string]$quickstart.atomicSkill.skillId
        }
    )
    if ($matches.Count -ne 1) {
        throw "QuickStart $($quickstart.id) references an unknown active private Skill release."
    }
}

$bundleEntries = $null
if (-not [string]::IsNullOrWhiteSpace($BundlePath)) {
    if ($ReleaseSequence -lt 1) {
        throw "ReleaseSequence must be positive when verifying a bundle."
    }
    if (-not (Test-Path -LiteralPath $BundlePath -PathType Leaf)) {
        throw "Encrypted bundle does not exist: $BundlePath"
    }
    $bundle = [System.IO.File]::ReadAllBytes($BundlePath)
    if ($bundle.Length -lt 20 -or
        [System.Text.Encoding]::ASCII.GetString($bundle, 0, 8) -cne "CATSKL01") {
        throw "Encrypted bundle header is invalid."
    }
    # Take the expected format from the shared compatibility contract rather
    # than repeating the number here, so a format bump cannot leave this check
    # asserting the previous one.
    $compatibility = Read-CatalystReleaseCompatibility `
        (Join-Path $PSScriptRoot "../runtime/release-compatibility.json")
    $expectedFormat = $compatibility.privateSkillBundleFormat
    $formatVersion = [System.BitConverter]::ToUInt32($bundle, 8)
    $indexLength64 = [System.BitConverter]::ToUInt64($bundle, 12)
    if ($formatVersion -ne $expectedFormat -or $indexLength64 -gt [int]::MaxValue) {
        throw "Encrypted bundle format $formatVersion is unsupported; expected $expectedFormat."
    }
    $indexLength = [int]$indexLength64
    if (20 + $indexLength -gt $bundle.Length) {
        throw "Encrypted bundle index is truncated."
    }
    $indexJson = [System.Text.Encoding]::UTF8.GetString($bundle, 20, $indexLength)
    $bundleEntries = $indexJson | ConvertFrom-Json
    if ($bundleEntries.Count -ne $expectedPackageCount) {
        throw "Encrypted bundle must contain $expectedPackageCount releases; found $($bundleEntries.Count)."
    }
    Assert-Unique -Values @($bundleEntries | ForEach-Object { "$($_.skill_id)@$($_.version)" }) `
        -Label "Encrypted bundle release identities"
    $releaseSuffix = ".release.$ReleaseSequence"
    $releaseOnlySuffix = "+release.$ReleaseSequence"
    $unscoped = @(
        $bundleEntries | Where-Object {
            $version = [string]$_.version
            -not ($version.EndsWith($releaseOnlySuffix, [StringComparison]::Ordinal) -or
                $version.EndsWith($releaseSuffix, [StringComparison]::Ordinal))
        }
    )
    if ($unscoped.Count -gt 0) {
        throw "Encrypted bundle contains identities outside release sequence $ReleaseSequence`: $($unscoped.skill_id -join ', ')."
    }
    foreach ($package in $packageReleases) {
        $expectedVersion = Get-ReleaseScopedVersion `
            -SourceVersion $package.version `
            -Sequence $ReleaseSequence
        $matches = @(
            $bundleEntries | Where-Object {
                $_.skill_id -ceq $package.id -and
                $_.version -ceq $expectedVersion -and
                $_.package_kind -ceq $package.package_kind -and
                $_.required_capability -ceq $package.required_capability
            }
        )
        if ($matches.Count -ne 1) {
            throw "Encrypted bundle is missing active package $($package.id)@$expectedVersion."
        }
    }
    foreach ($marker in @(
        "SKILL.body.md",
        "catalyst-skill.toml",
        "catalyst-expert.toml",
        "CATALYST_PRIVATE_RELEASE_SENTINEL_",
        "CATALYST_PRIVATE_EXPERT_PROMPT_SENTINEL_"
    )) {
        if (Test-ContainsBytes -Haystack $bundle -Needle ([System.Text.Encoding]::ASCII.GetBytes($marker))) {
            throw "Encrypted bundle exposes private plaintext marker: $marker"
        }
    }
}

# The published key table must cover the bundle exactly. Without this, publishing
# keys built from a different pack leaves Skills that decrypt to nothing.
if (-not [string]::IsNullOrWhiteSpace($KeysPath)) {
    if ($null -eq $bundleEntries) {
        throw "Key verification requires BundlePath."
    }
    $keys = Read-RequiredText $KeysPath | ConvertFrom-Json
    if ($keys.Count -ne $expectedPackageCount) {
        throw "Release key table must contain $expectedPackageCount entries; found $($keys.Count)."
    }
    $bundleIdentities = @($bundleEntries | ForEach-Object { "$($_.skill_id)@$($_.version)" } | Sort-Object)
    $keyIdentities = @($keys | ForEach-Object { "$($_.identity.skill_id)@$($_.identity.version)" } | Sort-Object)
    Assert-Unique -Values $keyIdentities -Label "Release key identities"
    if (($bundleIdentities -join "`n") -cne ($keyIdentities -join "`n")) {
        throw "Release keys do not cover the encrypted bundle exactly."
    }
}

Write-Output "Private package release coverage verified: $expectedPackageCount/$expectedPackageCount"
