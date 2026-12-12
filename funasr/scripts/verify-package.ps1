#Requires -Version 7.0

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$ArchivePath,
    [string]$ManifestPath = '',
    [string]$PublicAudio = ''
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$appRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$ArchivePath = (Resolve-Path -LiteralPath $ArchivePath).Path
if (-not $ManifestPath) {
    $ManifestPath = Join-Path (Split-Path -Parent $ArchivePath) 'funasr-release-manifest-windows-x64.json'
}
$ManifestPath = (Resolve-Path -LiteralPath $ManifestPath).Path
if (-not $PublicAudio) { $PublicAudio = Join-Path $appRoot '.deps/test-data/asr_example_zh.wav' }
$PublicAudio = (Resolve-Path -LiteralPath $PublicAudio).Path

& python (Join-Path $appRoot 'scripts/funasr_release.py') verify --archive $ArchivePath --manifest $ManifestPath
if ($LASTEXITCODE -ne 0) { throw 'canonical Windows ZIP verification failed' }

$verifyRoot = Join-Path ([IO.Path]::GetTempPath()) ('catalyst-funasr-verify-' + [Guid]::NewGuid().ToString('N'))
$verifyRoot = [IO.Path]::GetFullPath($verifyRoot)
$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
if (-not $verifyRoot.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -or $verifyRoot -eq $tempRoot) {
    throw "unsafe verification root: $verifyRoot"
}

function Get-PeMachine {
    param([Parameter(Mandatory = $true)][string]$Path)
    $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
    $reader = [IO.BinaryReader]::new($stream)
    try {
        if ($stream.Length -lt 70 -or $reader.ReadUInt16() -ne 0x5a4d) { return 0 }
        $stream.Position = 0x3c
        $offset = $reader.ReadUInt32()
        if ($offset -gt $stream.Length - 6) { return 0 }
        $stream.Position = $offset
        if ($reader.ReadUInt32() -ne 0x00004550) { return 0 }
        return $reader.ReadUInt16()
    }
    finally {
        $reader.Dispose()
    }
}

try {
    Expand-Archive -LiteralPath $ArchivePath -DestinationPath $verifyRoot
    $roots = @(Get-ChildItem -LiteralPath $verifyRoot -Force)
    if ($roots.Count -ne 1 -or -not $roots[0].PSIsContainer -or $roots[0].Name -cne 'catalyst-funasr') {
        throw 'Windows ZIP must contain exactly one catalyst-funasr package root'
    }
    $packageRoot = $roots[0].FullName
    & python (Join-Path $appRoot 'scripts/funasr_release.py') verify-tree --package-root $packageRoot --platform windows-x64
    if ($LASTEXITCODE -ne 0) { throw 'extracted Windows package tree verification failed' }

    $entries = @(Get-Item -LiteralPath $packageRoot -Force; Get-ChildItem -LiteralPath $packageRoot -Force -Recurse)
    foreach ($entry in $entries) {
        if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "package contains a reparse point: $($entry.FullName)"
        }
        if (-not $entry.PSIsContainer) {
            foreach ($stream in @(Get-Item -LiteralPath $entry.FullName -Stream * -ErrorAction Stop)) {
                if ($stream.Stream -cne ':$DATA') {
                    throw "package contains an alternate data stream: $($entry.FullName):$($stream.Stream)"
                }
            }
        }
    }

    $bin = Join-Path $packageRoot 'bin'
    $nativeFiles = @(Get-ChildItem -LiteralPath $bin -File -Recurse | Where-Object { $_.Extension -in @('.exe', '.dll') })
    foreach ($native in $nativeFiles) {
        if ((Get-PeMachine $native.FullName) -ne 0x8664) {
            throw "native package file is not PE x64: $($native.Name)"
        }
    }

    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
    $vs = (& $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath).Trim()
    if (-not $vs) { throw 'Visual Studio x64 tools are unavailable' }
    $toolsVersion = (Get-Content -LiteralPath (Join-Path $vs 'VC/Auxiliary/Build/Microsoft.VCToolsVersion.default.txt') -Raw).Trim()
    $dumpbin = Join-Path $vs "VC/Tools/MSVC/$toolsVersion/bin/Hostx64/x64/dumpbin.exe"
    if (-not (Test-Path -LiteralPath $dumpbin -PathType Leaf)) { throw "dumpbin is missing: $dumpbin" }
    $packageDlls = @($nativeFiles | Where-Object Extension -eq '.dll' | ForEach-Object { $_.Name.ToLowerInvariant() })
    $system32 = Join-Path $env:SystemRoot 'System32'
    foreach ($native in $nativeFiles) {
        $output = @(& $dumpbin /nologo /dependents $native.FullName)
        if ($LASTEXITCODE -ne 0) { throw "dumpbin failed: $($native.Name)" }
        $dependencies = @($output | ForEach-Object {
            if ($_ -match '^\s+([A-Za-z0-9_.-]+\.dll)\s*$') { $Matches[1].ToLowerInvariant() }
        } | Where-Object { $_ } | Sort-Object -Unique)
        foreach ($dependency in $dependencies) {
            if ($dependency -in $packageDlls -or $dependency -like 'api-ms-win-*' -or $dependency -like 'ext-ms-*') {
                continue
            }
            $systemDependency = Join-Path $system32 $dependency
            if (-not (Test-Path -LiteralPath $systemDependency -PathType Leaf)) {
                throw "unpackaged native dependency: $($native.Name) -> $dependency"
            }
            $signature = Get-AuthenticodeSignature -LiteralPath $systemDependency
            if ($signature.Status -ne [System.Management.Automation.SignatureStatus]::Valid -or -not $signature.IsOSBinary) {
                throw "dependency is not a signed Windows OS binary: $dependency"
            }
        }
    }

    $oldPath = $env:PATH
    $pwsh = (Get-Process -Id $PID).Path
    try {
        $env:PATH = "$(Join-Path $bin 'nano');$bin;$system32"
        $executable = Join-Path $bin 'catalyst-funasr.exe'
        $config = Join-Path $packageRoot 'config.json'
        & $executable verify-models --config $config
        if ($LASTEXITCODE -ne 0) { throw 'packaged verify-models failed' }
        & $executable devices | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'packaged device enumeration failed' }
        $outputRoot = Join-Path $verifyRoot 'transcription'
        & $pwsh -NoProfile -File (Join-Path $appRoot 'scripts/test-serve-process.ps1') `
            -Executable $executable `
            -Config $config `
            -Audio $PublicAudio `
            -OutputDirectory $outputRoot `
            -TimeoutSeconds 300
        if ($LASTEXITCODE -ne 0) { throw 'packaged public serve transcription failed' }
    }
    finally {
        $env:PATH = $oldPath
    }

    $transcript = $null
    foreach ($mode in @('file', 'realtime')) {
        $current = Get-Content -LiteralPath (Join-Path $outputRoot "$mode/transcript.json") -Raw |
            ConvertFrom-Json
        if (@($current.segments).Count -eq 0 -or
            [string]::IsNullOrWhiteSpace(($current.segments.text -join ''))) {
            throw "packaged $mode transcript is empty"
        }
        if ($mode -ceq 'file') { $transcript = $current }
    }
    [pscustomobject]@{
        verified = $true
        platform = 'windows-x64'
        package_root = 'catalyst-funasr'
        native_files = $nativeFiles.Count
        transcript_segments = @($transcript.segments).Count
    } | ConvertTo-Json -Compress
}
finally {
    if (Test-Path -LiteralPath $verifyRoot) {
        $resolved = [IO.Path]::GetFullPath($verifyRoot)
        if (-not $resolved.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -or $resolved -eq $tempRoot) {
            throw "refusing unsafe verification cleanup: $resolved"
        }
        Remove-Item -LiteralPath $resolved -Recurse -Force
    }
}
