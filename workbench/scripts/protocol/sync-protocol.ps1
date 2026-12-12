#Requires -Version 5.1

[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$scriptsRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$repoRoot = [IO.Path]::GetFullPath((Join-Path $scriptsRoot '..'))
$runtimeRoot = Join-Path $repoRoot 'runtime'
$protocolRoot = Join-Path $runtimeRoot 'protocol'
$lockPath = Join-Path $runtimeRoot 'protocol-lock.json'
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

if ([string]::IsNullOrWhiteSpace($binary) -or -not [IO.Path]::IsPathRooted($binary)) {
    throw 'CATALYST_APP_SERVER_BIN must be an absolute path.'
}
$binary = [IO.Path]::GetFullPath($binary)
if (-not (Test-Path -LiteralPath $binary -PathType Leaf)) {
    throw 'CATALYST_APP_SERVER_BIN must name an existing file.'
}

$platform = Get-RuntimePlatformName
$validator = Join-Path $scriptsRoot 'runtime-release-lock.mjs'
$identityJson = & node $validator --lock $releaseLockPath --platform $platform 2>&1
if ($LASTEXITCODE -ne 0) {
    throw "Runtime Release lock validation failed for ${platform}: $identityJson"
}
$releaseIdentity = $identityJson | ConvertFrom-Json
$lock = [ordered]@{
    catalystPackageVersion = $releaseIdentity.catalystPackageVersion
    codexRevision = $releaseIdentity.codexRevision
    privateProtocolVersion = $releaseIdentity.privateProtocolVersion
    schemaDigest = $releaseIdentity.protocolSchemaDigest
}
$workRoot = Join-Path $runtimeRoot ('.protocol-sync-' + [guid]::NewGuid().ToString('N'))

function Assert-Manifest([string]$Path) {
    $manifest = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
    foreach ($field in @('catalystPackageVersion', 'codexRevision', 'privateProtocolVersion', 'schemaDigest')) {
        if ([string]$manifest.$field -cne [string]$lock.$field) {
            throw "Generated protocol manifest does not match protocol-lock.json: $field"
        }
    }
}

function Invoke-Generator([string]$Command, [string]$Output) {
    $previousPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = 'Continue'
        $captured = & $binary $Command --out $Output 2>&1
        $exitCode = $LASTEXITCODE
    }
    finally {
        $ErrorActionPreference = $previousPreference
    }
    if ($exitCode -ne 0) {
        throw "Protocol generator failed for $Command with exit code $exitCode."
    }
}

function Publish-Tree([string]$Source, [string]$Destination) {
    $backup = "$Destination.backup"
    if (Test-Path -LiteralPath $backup) {
        Remove-Item -LiteralPath $backup -Recurse -Force
    }
    if (Test-Path -LiteralPath $Destination) {
        Move-Item -LiteralPath $Destination -Destination $backup
    }
    try {
        Move-Item -LiteralPath $Source -Destination $Destination
        if (Test-Path -LiteralPath $backup) {
            Remove-Item -LiteralPath $backup -Recurse -Force
        }
    }
    catch {
        if ((Test-Path -LiteralPath $backup) -and -not (Test-Path -LiteralPath $Destination)) {
            Move-Item -LiteralPath $backup -Destination $Destination
        }
        throw
    }
}

try {
    New-Item -ItemType Directory -Path $workRoot -Force | Out-Null
    $json = Join-Path $workRoot 'json'
    $typescript = Join-Path $workRoot 'typescript'
    Invoke-Generator 'generate-json-schema' $json
    Invoke-Generator 'generate-ts' $typescript
    Assert-Manifest (Join-Path $json 'manifest.json')
    Assert-Manifest (Join-Path $typescript 'manifest.json')
    New-Item -ItemType Directory -Path $protocolRoot -Force | Out-Null
    Publish-Tree $json (Join-Path $protocolRoot 'json')
    Publish-Tree $typescript (Join-Path $protocolRoot 'typescript')
    $lockJson = ($lock | ConvertTo-Json) -replace '(?m)^    ', '  ' -replace '":  ', '": '
    $lockJson + [Environment]::NewLine | Set-Content -LiteralPath $lockPath -NoNewline
    Write-Output 'Protocol snapshots synchronized with the signed Runtime Release lock.'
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
