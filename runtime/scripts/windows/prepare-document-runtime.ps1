#Requires -Version 5.1

[CmdletBinding()]
param(
    [switch]$DryRun,
    [string]$Destination = "",
    [string]$CacheDir = "",
    [string]$DestinationRoot = "",
    [string]$CacheRoot = "",
    [ValidateSet("node", "pandoc")][string[]]$Component = @("node", "pandoc")
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$runtimeSteps = @("DOWNLOAD", "VERIFY", "STAGE", "PREFLIGHT", "MANIFEST")
$selectedComponents = @($Component | Select-Object -Unique)

function Test-ComponentSelected {
    param([Parameter(Mandatory = $true)][string]$Name)
    return $selectedComponents -contains $Name
}

function Write-RuntimeStep {
    param([Parameter(Mandatory = $true)][string]$Name)
    Write-Output "RUNTIME_STEP:$Name"
}

function Test-FullyQualifiedWindowsPath {
    param([Parameter(Mandatory = $true)][string]$Path)

    return (
        $Path -match '^[A-Za-z]:[\\/]' -or
        $Path -match '^\\\\[^\\]+\\[^\\]+'
    )
}

function Remove-TrailingDirectorySeparator {
    param([Parameter(Mandatory = $true)][string]$Path)

    $root = [System.IO.Path]::GetPathRoot($Path)
    if ([string]::Equals($Path, $root, [System.StringComparison]::OrdinalIgnoreCase)) {
        return $root
    }
    return $Path.TrimEnd([char[]]@('\', '/'))
}

function Resolve-SafeTargetPath {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$BasePath,
        [Parameter(Mandatory = $true)][string]$TargetRoot,
        [Parameter(Mandatory = $true)][string]$Description
    )

    if ([string]::IsNullOrWhiteSpace($Path)) {
        throw "$Description must not be empty"
    }
    if (($Path -split '[\\/]') -contains "..") {
        throw "$Description must not contain parent traversal: $Path"
    }
    if ([System.IO.Path]::IsPathRooted($Path) -and -not (Test-FullyQualifiedWindowsPath $Path)) {
        throw "$Description must be fully qualified or relative: $Path"
    }

    $candidate = if (Test-FullyQualifiedWindowsPath $Path) {
        [System.IO.Path]::GetFullPath($Path)
    } else {
        [System.IO.Path]::GetFullPath((Join-Path $BasePath $Path))
    }
    $root = Remove-TrailingDirectorySeparator (
        [System.IO.Path]::GetFullPath($TargetRoot)
    )
    $normalized = Remove-TrailingDirectorySeparator $candidate
    $prefix = "$root$([System.IO.Path]::DirectorySeparatorChar)"
    if (
        -not $normalized.StartsWith(
            $prefix,
            [System.StringComparison]::OrdinalIgnoreCase
        )
    ) {
        throw "$Description must stay under its allowed root: $candidate"
    }
    return $normalized
}

function Resolve-AllowedRoot {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$BasePath,
        [Parameter(Mandatory = $true)][string]$Description
    )

    if ([string]::IsNullOrWhiteSpace($Path)) {
        throw "$Description must not be empty"
    }
    if (($Path -split '[\\/]') -contains "..") {
        throw "$Description must not contain parent traversal: $Path"
    }
    if ([System.IO.Path]::IsPathRooted($Path) -and -not (Test-FullyQualifiedWindowsPath $Path)) {
        throw "$Description must be fully qualified or relative: $Path"
    }

    $candidate = if (Test-FullyQualifiedWindowsPath $Path) {
        [System.IO.Path]::GetFullPath($Path)
    } else {
        [System.IO.Path]::GetFullPath((Join-Path $BasePath $Path))
    }
    $normalized = Remove-TrailingDirectorySeparator $candidate
    $filesystemRoot = Remove-TrailingDirectorySeparator ([System.IO.Path]::GetPathRoot($normalized))
    if ([string]::Equals($normalized, $filesystemRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "$Description must not be a filesystem root: $normalized"
    }
    return $normalized
}

function Assert-OrdinaryDirectory {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Description
    )

    if (-not (Test-Path -LiteralPath $Path)) {
        return
    }
    $item = Get-Item -LiteralPath $Path -Force
    if (-not $item.PSIsContainer) {
        throw "$Description must be a directory: $Path"
    }
    if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "$Description must not be a reparse point: $Path"
    }
}

function Get-LowerSha256 {
    param([Parameter(Mandatory = $true)][string]$Path)
    $stream = [System.IO.File]::OpenRead($Path)
    $algorithm = [System.Security.Cryptography.SHA256]::Create()
    try {
        return ([System.BitConverter]::ToString($algorithm.ComputeHash($stream))).Replace("-", "").ToLowerInvariant()
    } finally {
        $algorithm.Dispose()
        $stream.Dispose()
    }
}

function Get-VerifiedDownload {
    param(
        [Parameter(Mandatory = $true)][string]$Url,
        [Parameter(Mandatory = $true)][string]$ExpectedSha256,
        [Parameter(Mandatory = $true)][string]$DestinationPath
    )

    $expected = $ExpectedSha256.ToLowerInvariant()
    if (Test-Path -LiteralPath $DestinationPath -PathType Leaf) {
        if ((Get-LowerSha256 -Path $DestinationPath) -ceq $expected) {
            return
        }
        Remove-Item -LiteralPath $DestinationPath -Force
    }

    $temporary = "$DestinationPath.$([guid]::NewGuid().ToString('N')).download"
    try {
        $maximumAttempts = 3
        for ($attempt = 1; $attempt -le $maximumAttempts; $attempt += 1) {
            Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue
            try {
                Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $temporary
                $actual = Get-LowerSha256 -Path $temporary
                if ($actual -cne $expected) {
                    throw "download hash mismatch for $Url`: expected $expected, got $actual"
                }
                break
            } catch {
                if ($attempt -eq $maximumAttempts) {
                    throw
                }
                $delaySeconds = [Math]::Pow(2, $attempt - 1)
                Write-Warning "download attempt $attempt of $maximumAttempts failed for $Url; retrying in $delaySeconds second(s): $($_.Exception.Message)"
                Start-Sleep -Seconds $delaySeconds
            }
        }
        Move-Item -LiteralPath $temporary -Destination $DestinationPath
    } finally {
        Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue
    }
}

function Copy-ZipArchiveEntry {
    param(
        [Parameter(Mandatory = $true)][System.IO.Compression.ZipArchive]$Archive,
        [Parameter(Mandatory = $true)][string]$EntryName,
        [Parameter(Mandatory = $true)][string]$DestinationPath
    )

    $entry = $Archive.GetEntry($EntryName)
    if ($null -eq $entry -or [string]::IsNullOrEmpty($entry.Name)) {
        throw "pinned Node archive is missing $EntryName"
    }
    $entryStream = $null
    $outputStream = $null
    try {
        $entryStream = $entry.Open()
        $outputStream = [System.IO.File]::Open(
            $DestinationPath,
            [System.IO.FileMode]::CreateNew,
            [System.IO.FileAccess]::Write,
            [System.IO.FileShare]::None
        )
        $entryStream.CopyTo($outputStream)
    } finally {
        if ($outputStream -is [IDisposable]) {
            $outputStream.Dispose()
        }
        if ($entryStream -is [IDisposable]) {
            $entryStream.Dispose()
        }
    }
}

function Invoke-NativeChecked {
    param(
        [Parameter(Mandatory = $true)][string]$Executable,
        [Parameter(Mandatory = $true)][string[]]$Arguments
    )

    $previousPreference = $ErrorActionPreference
    try {
        $ErrorActionPreference = "Continue"
        $output = @(& $Executable @Arguments 2>&1)
        $exitCode = $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $previousPreference
    }
    if ($exitCode -ne 0) {
        throw "$([System.IO.Path]::GetFileName($Executable)) $($Arguments -join ' ') failed with exit code $exitCode`n$($output -join "`n")"
    }
    return ($output -join "`n").Trim()
}

if ($env:OS -cne "Windows_NT") {
    throw "The bundled document runtime is currently supported only on Windows"
}

$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot "../.."))
$targetRoot = [System.IO.Path]::GetFullPath((Join-Path $repoRoot "target"))
$lockPath = Join-Path $repoRoot "packaging/windows/document-runtime.lock.json"
if (-not (Test-Path -LiteralPath $lockPath -PathType Leaf)) {
    throw "document runtime lock is missing: $lockPath"
}

$lock = Get-Content -LiteralPath $lockPath -Raw | ConvertFrom-Json
if ($lock.schema_version -ne 1 -or $lock.platform -cne "windows-x64") {
    throw "document runtime lock must use schema 1 for windows-x64"
}

if ([string]::IsNullOrWhiteSpace($Destination)) {
    $Destination = Join-Path $targetRoot "document-runtime"
}
if ([string]::IsNullOrWhiteSpace($CacheDir)) {
    $CacheDir = Join-Path $targetRoot "document-runtime-cache"
}
if ([string]::IsNullOrWhiteSpace($DestinationRoot)) {
    $DestinationRoot = $targetRoot
}
if ([string]::IsNullOrWhiteSpace($CacheRoot)) {
    $CacheRoot = $targetRoot
}
$destinationBoundary = Resolve-AllowedRoot `
    -Path $DestinationRoot `
    -BasePath $repoRoot `
    -Description "DestinationRoot"
$cacheBoundary = Resolve-AllowedRoot `
    -Path $CacheRoot `
    -BasePath $repoRoot `
    -Description "CacheRoot"
$destinationPath = Resolve-SafeTargetPath `
    -Path $Destination `
    -BasePath $repoRoot `
    -TargetRoot $destinationBoundary `
    -Description "Destination"
$cachePath = Resolve-SafeTargetPath `
    -Path $CacheDir `
    -BasePath $repoRoot `
    -TargetRoot $cacheBoundary `
    -Description "CacheDir"

if ($DryRun) {
    Write-Output "RUNTIME_DESTINATION:$destinationPath"
    foreach ($name in $selectedComponents) {
        Write-Output "RUNTIME_COMPONENT:$name"
    }
    foreach ($step in $runtimeSteps) {
        Write-RuntimeStep -Name $step
    }
    exit 0
}

Assert-OrdinaryDirectory -Path $destinationPath -Description "Destination"
Assert-OrdinaryDirectory -Path $cachePath -Description "CacheDir"
New-Item -ItemType Directory -Path $cachePath -Force | Out-Null

$nodeArchive = Join-Path $cachePath "node-v$($lock.node.version)-win-x64.zip"
$pandocArchive = Join-Path $cachePath "pandoc-v$($lock.pandoc.version)-win-x64.zip"
$pandocLicense = Join-Path $cachePath "pandoc-v$($lock.pandoc.version)-COPYING.md"
$pandocCopyright = Join-Path $cachePath "pandoc-v$($lock.pandoc.version)-COPYRIGHT"

Write-RuntimeStep -Name "DOWNLOAD"
if (Test-ComponentSelected "node") {
    Get-VerifiedDownload `
        -Url ([string]$lock.node.url) `
        -ExpectedSha256 ([string]$lock.node.sha256) `
        -DestinationPath $nodeArchive
}
if (Test-ComponentSelected "pandoc") {
    Get-VerifiedDownload `
        -Url ([string]$lock.pandoc.url) `
        -ExpectedSha256 ([string]$lock.pandoc.sha256) `
        -DestinationPath $pandocArchive
    Get-VerifiedDownload `
        -Url ([string]$lock.pandoc.license_url) `
        -ExpectedSha256 ([string]$lock.pandoc.license_sha256) `
        -DestinationPath $pandocLicense
    Get-VerifiedDownload `
        -Url ([string]$lock.pandoc.copyright_url) `
        -ExpectedSha256 ([string]$lock.pandoc.copyright_sha256) `
        -DestinationPath $pandocCopyright
}
Write-RuntimeStep -Name "VERIFY"
$artifacts = @()
if (Test-ComponentSelected "node") {
    $artifacts += @{ Path = $nodeArchive; Hash = [string]$lock.node.sha256 }
}
if (Test-ComponentSelected "pandoc") {
    $artifacts += @(
        @{ Path = $pandocArchive; Hash = [string]$lock.pandoc.sha256 },
        @{ Path = $pandocLicense; Hash = [string]$lock.pandoc.license_sha256 },
        @{ Path = $pandocCopyright; Hash = [string]$lock.pandoc.copyright_sha256 }
    )
}
foreach ($artifact in $artifacts) {
    $actual = Get-LowerSha256 -Path $artifact.Path
    if ($actual -cne $artifact.Hash.ToLowerInvariant()) {
        throw "cached runtime artifact hash mismatch: $($artifact.Path)"
    }
}

$parent = Split-Path -LiteralPath $destinationPath
New-Item -ItemType Directory -Path $parent -Force | Out-Null
$stagePath = Join-Path $parent (".document-runtime-stage-{0}" -f [guid]::NewGuid().ToString("N"))
try {
    Write-RuntimeStep -Name "STAGE"
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    if (Test-ComponentSelected "node") {
        New-Item -ItemType Directory -Path (Join-Path $stagePath "node") -Force | Out-Null
        $archiveRoot = ([string]$lock.node.archive_root).Replace('\', '/').Trim('/')
        if ([string]::IsNullOrWhiteSpace($archiveRoot) -or ($archiveRoot -split '/') -contains '..') {
            throw "pinned Node archive root is invalid"
        }
        $archive = [System.IO.Compression.ZipFile]::OpenRead($nodeArchive)
        try {
            $archivePrefix = "$archiveRoot/"
            $nodeStageRoot = [System.IO.Path]::GetFullPath((Join-Path $stagePath "node"))
            foreach ($entry in $archive.Entries) {
                $entryName = $entry.FullName.Replace('\', '/')
                if (-not $entryName.StartsWith($archivePrefix, [StringComparison]::Ordinal)) { continue }
                $relative = $entryName.Substring($archivePrefix.Length)
                if ([string]::IsNullOrEmpty($relative) -or $relative.EndsWith('/')) { continue }
                if (($relative -split '/') -contains '..') {
                    throw "pinned Node archive contains parent traversal: $entryName"
                }
                $target = [System.IO.Path]::GetFullPath((Join-Path $nodeStageRoot $relative))
                $targetPrefix = "$nodeStageRoot$([System.IO.Path]::DirectorySeparatorChar)"
                if (-not $target.StartsWith($targetPrefix, [StringComparison]::OrdinalIgnoreCase)) {
                    throw "pinned Node archive escapes staging root: $entryName"
                }
                New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
                $entryStream = $null
                $outputStream = $null
                try {
                    $entryStream = $entry.Open()
                    $outputStream = [System.IO.File]::Open($target, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
                    $entryStream.CopyTo($outputStream)
                } finally {
                    if ($outputStream -is [IDisposable]) { $outputStream.Dispose() }
                    if ($entryStream -is [IDisposable]) { $entryStream.Dispose() }
                }
            }
        } finally {
            $archive.Dispose()
        }
        $nodeSource = Join-Path $stagePath "node/node.exe"
        $nodeLicenseSource = Join-Path $stagePath "node/LICENSE"
        foreach ($required in @(
            $nodeSource,
            $nodeLicenseSource,
            (Join-Path $stagePath "node/npm.cmd"),
            (Join-Path $stagePath "node/npx.cmd"),
            (Join-Path $stagePath "node/corepack.cmd"),
            (Join-Path $stagePath "node/node_modules/npm/bin/npm-cli.js"),
            (Join-Path $stagePath "node/node_modules/npm/bin/npx-cli.js"),
            (Join-Path $stagePath "node/node_modules/corepack/dist/corepack.js")
        )) {
            if (-not (Test-Path -LiteralPath $required -PathType Leaf)) { throw "pinned Node archive is missing $required" }
            $item = Get-Item -LiteralPath $required -Force
            if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw "pinned Node archive contains a reparse point: $required" }
        }
    }
    if (Test-ComponentSelected "pandoc") {
        New-Item -ItemType Directory -Path (Join-Path $stagePath "pandoc") -Force | Out-Null
        $pandocArchiveRoot = ([string]$lock.pandoc.archive_root).Replace('\', '/').Trim('/')
        if ([string]::IsNullOrWhiteSpace($pandocArchiveRoot) -or ($pandocArchiveRoot -split '/') -contains '..') {
            throw "pinned Pandoc archive root is invalid"
        }
        $pandocZip = [System.IO.Compression.ZipFile]::OpenRead($pandocArchive)
        try {
            $pandocEntry = $pandocZip.GetEntry("$pandocArchiveRoot/pandoc.exe")
            if ($null -eq $pandocEntry -or $pandocEntry.Length -le 0) { throw "pinned Pandoc archive is missing pandoc.exe" }
            $pandocExeTarget = Join-Path $stagePath "pandoc/pandoc.exe"
            $entryStream = $null
            $outputStream = $null
            try {
                $entryStream = $pandocEntry.Open()
                $outputStream = [System.IO.File]::Open($pandocExeTarget, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
                $entryStream.CopyTo($outputStream)
            } finally {
                if ($outputStream -is [IDisposable]) { $outputStream.Dispose() }
                if ($entryStream -is [IDisposable]) { $entryStream.Dispose() }
            }
        } finally {
            $pandocZip.Dispose()
        }
        Copy-Item -LiteralPath $pandocLicense -Destination (Join-Path $stagePath "pandoc/COPYING.md")
        Copy-Item -LiteralPath $pandocCopyright -Destination (Join-Path $stagePath "pandoc/COPYRIGHT")
    }
    Write-RuntimeStep -Name "PREFLIGHT"
    if (Test-ComponentSelected "node") {
        $nodeExe = Join-Path $stagePath "node/node.exe"
        $nodeVersion = Invoke-NativeChecked -Executable $nodeExe -Arguments @("--version")
        if ($nodeVersion -cne "v$($lock.node.version)") { throw "unexpected bundled Node version: $nodeVersion" }
        $nodeProbe = Invoke-NativeChecked -Executable $nodeExe -Arguments @("-e", "process.stdout.write('CATALYST_NODE_OK')")
        if ($nodeProbe -cne "CATALYST_NODE_OK") { throw "bundled Node JavaScript preflight failed" }
    }
    if (Test-ComponentSelected "pandoc") {
        $pandocExe = Join-Path $stagePath "pandoc/pandoc.exe"
        $pandocVersionOutput = Invoke-NativeChecked -Executable $pandocExe -Arguments @("--version")
        $pandocVersion = ($pandocVersionOutput -split "`r?`n")[0]
        if ($pandocVersion -cne "pandoc $($lock.pandoc.version)") { throw "unexpected bundled Pandoc version: $pandocVersion" }
    }
    Write-RuntimeStep -Name "MANIFEST"
    $manifest = [ordered]@{
        schema_version = 1
        platform = "windows-x64"
    }
    if (Test-ComponentSelected "node") {
        $manifest["node"] = [ordered]@{
            version = [string]$lock.node.version
            entrypoint = "node/node.exe"
            sha256 = Get-LowerSha256 -Path $nodeExe
        }
    }
    if (Test-ComponentSelected "pandoc") {
        $manifest["pandoc"] = [ordered]@{
            version = [string]$lock.pandoc.version
            entrypoint = "pandoc/pandoc.exe"
            sha256 = Get-LowerSha256 -Path $pandocExe
        }
    }
    if ($selectedComponents.Count -gt 1) {
        [System.IO.File]::WriteAllText(
            (Join-Path $stagePath "runtime-manifest.json"),
            (($manifest | ConvertTo-Json -Depth 5) + "`n"),
            [System.Text.UTF8Encoding]::new($false)
        )
    }

    if (Test-Path -LiteralPath $destinationPath) {
        Assert-OrdinaryDirectory -Path $destinationPath -Description "Destination"
        Remove-Item -LiteralPath $destinationPath -Recurse -Force
    }
    Move-Item -LiteralPath $stagePath -Destination $destinationPath
    Write-Output "Document runtime staged at $destinationPath"
} finally {
    Remove-Item -LiteralPath $stagePath -Recurse -Force -ErrorAction SilentlyContinue
}
