#Requires -Version 5.1

[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$scriptsRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$repoRoot = [IO.Path]::GetFullPath((Join-Path $scriptsRoot '..'))
$runtimeRoot = Join-Path $repoRoot 'runtime'
$committedRoot = Join-Path $runtimeRoot 'protocol'
$releaseLockPath = Join-Path $runtimeRoot 'runtime-release.lock.json'
$binary = $env:CATALYST_APP_SERVER_BIN

function Get-RuntimePlatformName {
    $os = [Runtime.InteropServices.RuntimeInformation]
    $architecture = [Runtime.InteropServices.RuntimeInformation]::OSArchitecture
    if ($os::IsOSPlatform([Runtime.InteropServices.OSPlatform]::Windows) -and
        $architecture -eq [Runtime.InteropServices.Architecture]::X64) {
        return 'windows-x64'
    }
    if ($os::IsOSPlatform([Runtime.InteropServices.OSPlatform]::OSX)) {
        if ($architecture -eq [Runtime.InteropServices.Architecture]::Arm64) { return 'darwin-arm64' }
        if ($architecture -eq [Runtime.InteropServices.Architecture]::X64) { return 'darwin-x64' }
    }
    throw "Unsupported Runtime protocol target: $([Runtime.InteropServices.RuntimeInformation]::OSDescription)/$architecture"
}

$platform = Get-RuntimePlatformName
$validator = Join-Path $scriptsRoot 'runtime-release-lock.mjs'
$identityJson = & node $validator --lock $releaseLockPath --platform $platform 2>&1
if ($LASTEXITCODE -ne 0) {
    throw "Runtime Release lock validation failed for ${platform}: $identityJson"
}
$releaseIdentity = $identityJson | ConvertFrom-Json

. (Join-Path $PSScriptRoot 'protocol-hash.ps1')

if ([string]::IsNullOrWhiteSpace($binary) -or -not [IO.Path]::IsPathRooted($binary)) {
    throw 'CATALYST_APP_SERVER_BIN must be an absolute path.'
}
$binary = [IO.Path]::GetFullPath($binary)
if (-not (Test-Path -LiteralPath $binary -PathType Leaf)) {
    throw 'CATALYST_APP_SERVER_BIN must name an existing file.'
}

function Compare-Trees([string]$ExpectedRoot, [string]$ActualRoot, [string]$Label) {
    $expected = Get-ProtocolTreeHashes $ExpectedRoot
    $actual = Get-ProtocolTreeHashes $ActualRoot
    $differences = [Collections.Generic.List[string]]::new()
    foreach ($path in ($expected.Keys + $actual.Keys | Sort-Object -Unique)) {
        if (-not $expected.Contains($path)) { $differences.Add("unexpected ${Label}: $path") }
        elseif (-not $actual.Contains($path)) { $differences.Add("missing ${Label}: $path") }
        elseif ($expected[$path] -cne $actual[$path]) { $differences.Add("changed ${Label}: $path") }
    }
    if ($differences.Count -gt 0) {
        throw ($differences -join [Environment]::NewLine)
    }
}

function Assert-Manifest([string]$Path) {
    $manifest = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
    $expected = @{
        catalystPackageVersion = $releaseIdentity.catalystPackageVersion
        codexRevision = $releaseIdentity.codexRevision
        privateProtocolVersion = $releaseIdentity.privateProtocolVersion
        schemaDigest = $releaseIdentity.protocolSchemaDigest
    }
    foreach ($field in $expected.Keys) {
        if ([string]$manifest.$field -cne [string]$expected[$field]) {
            throw "Generated protocol manifest does not match Runtime Release lock: $field"
        }
    }
}

$workRoot = Join-Path $runtimeRoot ('.protocol-check-' + [guid]::NewGuid().ToString('N'))
try {
    New-Item -ItemType Directory -Path $workRoot -Force | Out-Null
    foreach ($target in @(
        @{ command = 'generate-json-schema'; name = 'json' },
        @{ command = 'generate-ts'; name = 'typescript' }
    )) {
        $output = Join-Path $workRoot $target.name
        $previousPreference = $ErrorActionPreference
        try {
            $ErrorActionPreference = 'Continue'
            $captured = & $binary $target.command --out $output 2>&1
            $exitCode = $LASTEXITCODE
        }
        finally {
            $ErrorActionPreference = $previousPreference
        }
        if ($exitCode -ne 0) {
            throw "Protocol generator failed for $($target.command) with exit code $exitCode."
        }
        Assert-Manifest (Join-Path $output 'manifest.json')
        Compare-Trees $output (Join-Path $committedRoot $target.name) $target.name
    }
    Write-Output 'Committed protocol snapshots match the pinned runtime.'
}
finally {
    $separator = [IO.Path]::DirectorySeparatorChar
    $resolvedRuntime = [IO.Path]::GetFullPath($runtimeRoot).TrimEnd($separator, [IO.Path]::AltDirectorySeparatorChar) + $separator
    $resolvedWork = [IO.Path]::GetFullPath($workRoot)
    if ($resolvedWork.StartsWith($resolvedRuntime, [StringComparison]::OrdinalIgnoreCase) -and
        (Test-Path -LiteralPath $resolvedWork)) {
        Remove-Item -LiteralPath $resolvedWork -Recurse -Force
    }
}
