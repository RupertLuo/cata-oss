#Requires -Version 5.1

[CmdletBinding()]
param(
    [string]$BundlePath = "",
    [switch]$ResolveOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$repository = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot "../.."))

function Resolve-EncryptedBundle {
    param([string]$RequestedPath)

    $candidates = [System.Collections.Generic.List[string]]::new()
    if (-not [string]::IsNullOrWhiteSpace($RequestedPath)) {
        $candidates.Add($RequestedPath)
    }
    if (-not [string]::IsNullOrWhiteSpace($env:CATALYST_PRIVATE_SKILLS_BUNDLE)) {
        $candidates.Add($env:CATALYST_PRIVATE_SKILLS_BUNDLE)
    }
    $candidates.Add((Join-Path $repository "target/release-input/private-skills.bundle"))

    $commonGitDirectory = (& git rev-parse --git-common-dir 2>$null)
    if ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace($commonGitDirectory)) {
        $commonGitDirectory = [System.IO.Path]::GetFullPath($commonGitDirectory.Trim())
        $repositoryRoot = Split-Path -Parent $commonGitDirectory
        $commonReleaseInput = Join-Path $repositoryRoot "target/release-input/private-skills.bundle"
        $candidates.Add($commonReleaseInput)
        Get-ChildItem -LiteralPath (Join-Path $repositoryRoot "target") `
            -Directory -Filter "private-release-*" -ErrorAction SilentlyContinue |
            Sort-Object LastWriteTimeUtc -Descending |
            ForEach-Object { $candidates.Add((Join-Path $_.FullName "private-skills.bundle")) }
    }

    foreach ($candidate in $candidates) {
        $resolved = [System.IO.Path]::GetFullPath($candidate)
        if (Test-Path -LiteralPath $resolved -PathType Leaf) {
            return $resolved
        }
    }
    throw "No encrypted private Skill bundle was found. Set CATALYST_PRIVATE_SKILLS_BUNDLE or build a private release first."
}

$resolvedBundle = Resolve-EncryptedBundle -RequestedPath $BundlePath
if ($ResolveOnly) {
    Write-Output $resolvedBundle
    exit 0
}

$inspectOutput = & cargo run --locked --manifest-path (Join-Path $repository "Cargo.toml") `
    -p catalyst-private-skills --bin catalyst-skill-pack -- inspect --bundle $resolvedBundle --metadata-only
if ($LASTEXITCODE -ne 0) {
    throw "Failed to inspect the encrypted private Skill bundle."
}
$inspectJson = Join-Path ([IO.Path]::GetTempPath()) ("catalyst-private-bundle-inspect-" + [guid]::NewGuid().ToString("N") + ".json")
try {
    [IO.File]::WriteAllText(
        $inspectJson,
        ($inspectOutput -join [Environment]::NewLine),
        [Text.UTF8Encoding]::new($false)
    )
    & (Join-Path $PSScriptRoot "assert-private-bundle-compatible.ps1") `
        -CatalogRoot (Join-Path $repository "skills") `
        -InspectJson $inspectJson
    if ($LASTEXITCODE -ne 0) {
        throw "Encrypted private Skill bundle is incompatible with the current catalog."
    }
} finally {
    Remove-Item -LiteralPath $inspectJson -Force -ErrorAction SilentlyContinue
}

$env:CATALYST_PRIVATE_SKILLS_BUNDLE = $resolvedBundle
& cargo build --locked --manifest-path (Join-Path $repository "Cargo.toml") -p catalyst-app-server -j 1
if ($LASTEXITCODE -ne 0) {
    throw "Failed to build catalyst-app-server with the encrypted private Skill bundle."
}

$targetRoot = if ([string]::IsNullOrWhiteSpace($env:CARGO_TARGET_DIR)) {
    Join-Path $repository "target"
} elseif ([IO.Path]::IsPathRooted($env:CARGO_TARGET_DIR)) {
    [IO.Path]::GetFullPath($env:CARGO_TARGET_DIR)
} else {
    [IO.Path]::GetFullPath((Join-Path $repository $env:CARGO_TARGET_DIR))
}
$appServerExecutable = Join-Path $targetRoot "debug/catalyst-app-server.exe"
& (Join-Path $PSScriptRoot "stage-app-server-runtime.ps1") `
    -AppServerExecutable $appServerExecutable `
    -CacheDir (Join-Path $repository "target/document-runtime-cache")
if ($LASTEXITCODE -ne 0) {
    throw "Failed to stage the managed document runtime beside catalyst-app-server."
}
