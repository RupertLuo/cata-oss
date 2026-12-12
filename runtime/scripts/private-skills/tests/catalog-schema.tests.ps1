#Requires -Version 5.1

# The package catalog is parsed twice: once by Rust at runtime, once by a regex in the release
# gates. Nothing tied the two together, so `Give public Skills their own tree and retire the
# delivery axis` updated the Rust struct, the catalog and the Rust tests, and left the release
# gate matching a field that no longer existed. The gate then matched zero rows and reported the
# catalog as empty — two days later, halfway through a release, after the runtime was already
# built and uploaded.
#
# This asserts the three descriptions of the schema agree: the Rust struct, the gate's regex, and
# the catalog actually shipping.

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "../../.."))
$rustSource = Join-Path $repoRoot "crates/catalyst-private-skills/src/package_catalog.rs"
$gateSource = Join-Path $repoRoot "scripts/private-skills/verify-ib-skill-release.ps1"
$catalogPath = Join-Path $repoRoot "skills/catalog.toml"

foreach ($required in @($rustSource, $gateSource, $catalogPath)) {
    if (-not (Test-Path -LiteralPath $required -PathType Leaf)) {
        throw "catalog schema input is missing: $required"
    }
}

function Read-Text([string]$Path) {
    return [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8)
}

# --- what Rust deserializes -------------------------------------------------------------------

$rust = Read-Text $rustSource
$structMatch = [regex]::Match($rust, '(?ms)struct\s+PackageCatalogEntry\s*\{(.*?)^\}')
if (-not $structMatch.Success) {
    throw "could not find struct PackageCatalogEntry in $rustSource"
}
$rustFields = @(
    [regex]::Matches($structMatch.Groups[1].Value, '(?m)^\s*(?:pub\s+)?([a-z_]+)\s*:') |
        ForEach-Object { $_.Groups[1].Value }
)
if ($rustFields.Count -eq 0) { throw "parsed no fields from struct PackageCatalogEntry" }

# --- what the release gate matches ------------------------------------------------------------

$gate = Read-Text $gateSource
$patternMatch = [regex]::Match($gate, "(?m)^\s*\`$pattern\s*=\s*'(.*)'\s*$")
if (-not $patternMatch.Success) {
    throw "could not find the package row pattern in $gateSource"
}
$gateFields = @(
    [regex]::Matches($patternMatch.Groups[1].Value, '([a-z_]+)\\s\*=') |
        ForEach-Object { $_.Groups[1].Value }
)
if ($gateFields.Count -eq 0) { throw "parsed no fields from the release gate pattern" }

# --- what the shipping catalog carries --------------------------------------------------------

$catalog = Read-Text $catalogPath
$rowMatch = [regex]::Match($catalog, '(?m)^\s*\{\s*(.+?)\s*\},?\s*$')
if (-not $rowMatch.Success) { throw "could not read a package row from $catalogPath" }
$catalogFields = @(
    [regex]::Matches($rowMatch.Groups[1].Value, '([a-z_]+)\s*=') |
        ForEach-Object { $_.Groups[1].Value }
)

# --- they must agree, in order ----------------------------------------------------------------

# Ordered, not set-equal: the gate's regex pins field order, so a reordered catalog stops matching
# even when every field is still present.
foreach ($case in @(
    @{ Label = "release gate regex"; Actual = $gateFields },
    @{ Label = "skills/catalog.toml"; Actual = $catalogFields }
)) {
    if (($case.Actual -join ",") -cne ($rustFields -join ",")) {
        throw ("$($case.Label) does not match PackageCatalogEntry`n" +
            "  rust:  $($rustFields -join ', ')`n" +
            "  found: $($case.Actual -join ', ')")
    }
}

# The gate reads the catalog it is pointed at, so prove it reads this one whole rather than
# trusting that matching field names imply a matching parse.
$declaredRows = [regex]::Matches($catalog, '(?m)^\s*\{\s*id\s*=').Count
$parsedRows = [regex]::Matches($catalog, $patternMatch.Groups[1].Value).Count
if ($parsedRows -ne $declaredRows -or $declaredRows -eq 0) {
    throw "release gate parses $parsedRows of $declaredRows package rows in skills/catalog.toml"
}

Write-Output "catalog-schema: ok ($declaredRows packages, fields $($rustFields -join '/'))"
