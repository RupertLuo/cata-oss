[CmdletBinding()]
param(
    [string]$ReleaseDirectory = "apps/catalyst-desktop/release",
    [string]$ExpectedSourceCommit = "",
    [string]$SigningSubject = "CN=Catalyst Software",
    [switch]$AllowUnsignedLocal
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Resolve-ReleasePath([string]$Path) {
    $resolved = (Resolve-Path -LiteralPath $Path).Path
    if (-not (Test-Path -LiteralPath $resolved -PathType Container)) {
        throw "release directory does not exist: $resolved"
    }
    return $resolved.TrimEnd([IO.Path]::DirectorySeparatorChar)
}

function Get-SafeReleaseFile([string]$Root, [string]$RelativePath) {
    if (
        [string]::IsNullOrWhiteSpace($RelativePath) -or
        [IO.Path]::IsPathRooted($RelativePath) -or
        $RelativePath -match '(^|[\\/])\.\.([\\/]|$)'
    ) {
        throw "unsafe release path: $RelativePath"
    }
    $full = [IO.Path]::GetFullPath((Join-Path $Root $RelativePath))
    $prefix = $Root + [IO.Path]::DirectorySeparatorChar
    if (-not $full.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw "release path escapes root: $RelativePath"
    }
    return $full
}

function Get-Sha512Hex([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA512).Hash.ToLowerInvariant()
}

function Get-Sha512Base64([string]$Path) {
    $stream = [IO.File]::OpenRead($Path)
    try {
        $sha = [Security.Cryptography.SHA512]::Create()
        try { return [Convert]::ToBase64String($sha.ComputeHash($stream)) }
        finally { $sha.Dispose() }
    } finally { $stream.Dispose() }
}

function Get-RelativeReleasePath([string]$Root, [string]$FullName) {
    $prefix = $Root + [IO.Path]::DirectorySeparatorChar
    if (-not $FullName.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw "release file escapes root: $FullName"
    }
    return $FullName.Substring($prefix.Length).Replace("\", "/")
}

function Read-LatestValue([string]$Body, [string]$Name) {
    $match = [regex]::Match($Body, "(?m)^$([regex]::Escape($Name)):\s*(.+?)\s*$")
    if (-not $match.Success) { throw "latest.yml is missing $Name" }
    return $match.Groups[1].Value.Trim("'", '"')
}

function Assert-Signature([string]$Path, [string]$ExpectedSubject) {
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    if (
        $signature.Status -ne [Management.Automation.SignatureStatus]::Valid -or
        $null -eq $signature.SignerCertificate -or
        $signature.SignerCertificate.Subject -cne $ExpectedSubject
    ) {
        throw "invalid Authenticode signature: $Path"
    }
}

$root = Resolve-ReleasePath $ReleaseDirectory
$manifestPath = Join-Path $root "release-manifest.json"
if (-not (Test-Path -LiteralPath $manifestPath -PathType Leaf)) {
    throw "release-manifest.json is missing"
}
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
if ($manifest.schemaVersion -ne 1) { throw "unsupported release manifest schema" }
if ($manifest.productVersion -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') {
    throw "invalid product version"
}
if ($manifest.sourceCommit -notmatch '^[0-9a-f]{40}$') { throw "invalid source commit" }
if (
    -not [string]::IsNullOrWhiteSpace($ExpectedSourceCommit) -and
    $manifest.sourceCommit -cne $ExpectedSourceCommit.ToLowerInvariant()
) {
    throw "release source commit mismatch"
}
if ($manifest.protocol.privateProtocolVersion -lt 1) { throw "invalid protocol version" }
if ($manifest.protocol.schemaDigest -notmatch '^[0-9a-f]{64}$') {
    throw "invalid protocol digest"
}

$declared = [Collections.Generic.Dictionary[string, object]]::new(
    [StringComparer]::OrdinalIgnoreCase
)
foreach ($entry in @($manifest.files)) {
    $relative = ([string]$entry.path).Replace("\", "/")
    if ($declared.ContainsKey($relative)) { throw "duplicate release path: $relative" }
    $declared.Add($relative, $entry)
    $file = Get-SafeReleaseFile $root $relative
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "release file is missing: $relative" }
    $item = Get-Item -LiteralPath $file
    if ($item.Length -ne [long]$entry.length) { throw "release file length mismatch: $relative" }
    if ((Get-Sha512Hex $file) -cne ([string]$entry.sha512).ToLowerInvariant()) {
        throw "release file digest mismatch: $relative"
    }
}

$actual = @(
    Get-ChildItem -LiteralPath $root -Recurse -File |
        ForEach-Object { Get-RelativeReleasePath $root $_.FullName } |
        Where-Object { $_ -cne "release-manifest.json" } |
        Sort-Object
)
$expected = @($declared.Keys | Sort-Object)
if (($actual -join "`n") -cne ($expected -join "`n")) {
    throw "release manifest file set mismatch"
}

$required = @(
    "latest.yml",
    "win-unpacked/Catalyst.exe",
    "win-unpacked/resources/bootstrapper/CatalystBootstrapper.exe",
    "win-unpacked/resources/codex/bin/catalyst-app-server.exe",
    "win-unpacked/resources/codex/bin/runtime/runtime-manifest.json",
    "win-unpacked/resources/codex/bin/runtime/node/LICENSE",
    "win-unpacked/resources/codex/bin/runtime/node/node.exe",
    "win-unpacked/resources/codex/codex-package.json",
    "win-unpacked/resources/codex/codex-resources/codex-command-runner.exe",
    "win-unpacked/resources/codex/codex-resources/codex-windows-sandbox-setup.exe",
    "support/private-skills.bundle",
    "support/protocol-manifest.json",
    "support/catalyst-protocol-manifest.json",
    "support/migrations/0011_desktop_update_journal.sql",
    "support/migrations/0020_expert_profiles_v2.sql"
)
foreach ($relative in $required) {
    if (-not $declared.ContainsKey($relative)) { throw "required release file is missing: $relative" }
}

$privateBundle = Get-SafeReleaseFile $root "support/private-skills.bundle"
$privateBundleHeader = New-Object byte[] 12
$privateBundleStream = [IO.File]::OpenRead($privateBundle)
try {
    if ($privateBundleStream.Read($privateBundleHeader, 0, $privateBundleHeader.Length) -ne $privateBundleHeader.Length) {
        throw "private Skill bundle header is truncated"
    }
}
finally {
    $privateBundleStream.Dispose()
}
if ([Text.Encoding]::ASCII.GetString($privateBundleHeader, 0, 8) -cne "CATSKL01") {
    throw "private Skill bundle magic is invalid"
}
if ([BitConverter]::ToUInt32($privateBundleHeader, 8) -ne 2) {
    throw "private Skill bundle format must be 2"
}

$protocol = Get-Content -LiteralPath (Join-Path $root "support/protocol-manifest.json") -Raw |
    ConvertFrom-Json
$catalystProtocol = Get-Content -LiteralPath (Join-Path $root "support/catalyst-protocol-manifest.json") -Raw |
    ConvertFrom-Json
if (
    $protocol.privateProtocolVersion -ne $manifest.protocol.privateProtocolVersion -or
    $protocol.schemaDigest -cne $manifest.protocol.schemaDigest
) {
    throw "protocol manifest mismatch"
}
if ($protocol.privateProtocolVersion -ne $catalystProtocol.privateProtocolVersion) {
    throw "combined and Catalyst protocol versions differ"
}
$combinedMethods = @($protocol.catalystMethods | Sort-Object)
$catalystMethods = @($catalystProtocol.methods | Sort-Object)
if (($combinedMethods -join "`n") -cne ($catalystMethods -join "`n")) {
    throw "combined and Catalyst protocol method catalogs differ"
}

$latestPath = Join-Path $root "latest.yml"
$latest = Get-Content -LiteralPath $latestPath -Raw
$latestVersion = Read-LatestValue $latest "version"
$installerRelative = Read-LatestValue $latest "path"
$latestDigest = Read-LatestValue $latest "sha512"
$installer = Get-SafeReleaseFile $root $installerRelative
if ($latestVersion -cne $manifest.productVersion) { throw "latest.yml version mismatch" }
if (-not $declared.ContainsKey($installerRelative.Replace("\", "/"))) {
    throw "latest.yml installer is not declared"
}
if ((Get-Sha512Base64 $installer) -cne $latestDigest) { throw "latest.yml digest mismatch" }
if (-not $declared.ContainsKey(($installerRelative + ".blockmap").Replace("\", "/"))) {
    throw "installer blockmap is missing"
}

if (-not $AllowUnsignedLocal) {
    foreach ($entry in $declared.Keys | Where-Object { $_.EndsWith(".exe", [StringComparison]::OrdinalIgnoreCase) }) {
        Assert-Signature (Get-SafeReleaseFile $root $entry) $SigningSubject
    }
}

Write-Output "Desktop release verification passed for $($manifest.productVersion) at $($manifest.sourceCommit)."
