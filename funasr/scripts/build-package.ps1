#Requires -Version 7.0

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [ValidateSet('windows-x64')]
    [string]$Platform,
    [string]$Version = '',
    [string]$SourceRevision = '',
    [string]$ReleaseSourceCommit = '',
    [string]$OutputRoot = '',
    [switch]$SkipBuild
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Find-CMake {
    $command = Get-Command cmake -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }

    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
    if (Test-Path -LiteralPath $vswhere -PathType Leaf) {
        $vsInstall = (& $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.CMake.Project -property installationPath).Trim()
        if ($vsInstall) {
            $candidate = Join-Path $vsInstall 'Common7/IDE/CommonExtensions/Microsoft/CMake/CMake/bin/cmake.exe'
            if (Test-Path -LiteralPath $candidate -PathType Leaf) { return $candidate }
        }
    }
    throw 'CMake is missing; install Visual Studio C++ CMake tools or add cmake.exe to PATH'
}

$appRoot = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
if (-not [Environment]::Is64BitProcess -or $env:OS -cne 'Windows_NT') {
    throw 'windows-x64 packaging requires 64-bit Windows'
}
if (-not $OutputRoot) { $OutputRoot = Join-Path $appRoot 'dist' }
$OutputRoot = [IO.Path]::GetFullPath($OutputRoot)
if (-not $OutputRoot.StartsWith($appRoot, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Output root must remain below the repository: $OutputRoot"
}

$head = (& git -C $appRoot rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0 -or $head -notmatch '^[0-9a-f]{40}$') {
    throw 'cannot resolve the FunASR source revision'
}
if (-not $SourceRevision) { $SourceRevision = $head }
if ($SourceRevision -cne $head) {
    throw "source revision mismatch: expected $SourceRevision, checked out $head"
}
if (-not $ReleaseSourceCommit) { $ReleaseSourceCommit = $SourceRevision }
if ($ReleaseSourceCommit -notmatch '^[0-9a-f]{40}$') {
    throw "invalid release source commit: $ReleaseSourceCommit"
}
if (-not $Version) {
    $tags = @(& git -C $appRoot tag --points-at $head | Where-Object { $_ -match '^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$' })
    if ($tags.Count -ne 1) { throw 'exactly one version tag must point at the source revision' }
    $Version = $tags[0].Substring(1)
}
if ($Version -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') {
    throw "invalid release version: $Version"
}

& (Join-Path $PSScriptRoot 'bootstrap-sherpa-nano-windows.ps1')

$preset = 'windows-x64-release'
$build = Join-Path $appRoot 'out/build/windows-x64-release/Release'
if (-not $SkipBuild) {
    $cmake = Find-CMake
    & $cmake --build --preset $preset
    if ($LASTEXITCODE -ne 0) { throw 'Windows x64 Release build failed' }
}
if (-not (Test-Path -LiteralPath $build -PathType Container)) {
    throw "Windows x64 build directory is missing: $build"
}

New-Item -ItemType Directory -Path $OutputRoot -Force | Out-Null
$packageRootName = 'catalyst-funasr'
$entrypoint = 'bin/catalyst-funasr.exe'
$destination = Join-Path $OutputRoot $packageRootName
$incomingRoot = Join-Path $OutputRoot ('.incoming-' + [Guid]::NewGuid().ToString('N'))
$stage = Join-Path $incomingRoot $packageRootName
$bin = Join-Path $stage 'bin'
$nanoBin = Join-Path $bin 'nano'
$archiveName = "funasr-runtime-windows-x64-$Version.zip"
$manifestName = 'funasr-release-manifest-windows-x64.json'
$archive = Join-Path $OutputRoot $archiveName
$manifest = Join-Path $OutputRoot $manifestName
$shaFile = Join-Path $OutputRoot "$archiveName.sha256"

try {
    New-Item -ItemType Directory -Path $bin, $nanoBin -Force | Out-Null
    $runtimeFiles = @(
        'funasr.exe', 'funasr.dll', 'onnxruntime.dll', 'glog.dll', 'yaml-cpp.dll',
        'avcodec-62.dll', 'avformat-62.dll', 'avutil-60.dll', 'swresample-6.dll',
        'abseil_dll.dll'
    )
    foreach ($name in $runtimeFiles) {
        $source = Join-Path $build $name
        if (-not (Test-Path -LiteralPath $source -PathType Leaf)) {
            throw "Windows build output is missing: $name"
        }
        $destinationName = if ($name -ceq 'funasr.exe') { 'catalyst-funasr.exe' } else { $name }
        Copy-Item -LiteralPath $source -Destination (Join-Path $bin $destinationName)
    }

    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
    if (-not (Test-Path -LiteralPath $vswhere -PathType Leaf)) {
        throw "vswhere.exe is missing: $vswhere"
    }
    $vs = (& $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath).Trim()
    if (-not $vs) { throw 'Visual Studio with x64 C++ tools is missing' }
    $redistVersion = (Get-Content -LiteralPath (Join-Path $vs 'VC/Auxiliary/Build/Microsoft.VCRedistVersion.default.txt') -Raw).Trim()
    $crt = Join-Path $vs "VC/Redist/MSVC/$redistVersion/x64/Microsoft.VC143.CRT"
    foreach ($name in @('msvcp140.dll', 'msvcp140_atomic_wait.dll', 'vcruntime140.dll', 'vcruntime140_1.dll')) {
        Copy-Item -LiteralPath (Join-Path $crt $name) -Destination (Join-Path $bin $name)
        Copy-Item -LiteralPath (Join-Path $crt $name) -Destination (Join-Path $nanoBin $name)
    }

    $nanoBuild = Join-Path (Split-Path -Parent $build) 'sidecar/nano/Release'
    Copy-Item -LiteralPath (Join-Path $nanoBuild 'funasr-nano-sidecar.exe') `
        -Destination (Join-Path $nanoBin 'catalyst-funasr-nano-sidecar.exe')
    $nanoSdk = Join-Path $appRoot '.deps/sherpa-nano-windows/sdk/sherpa_onnx/lib'
    Copy-Item -LiteralPath (Join-Path $nanoSdk 'sherpa-onnx-c-api.dll') -Destination $nanoBin
    Copy-Item -LiteralPath (Join-Path $nanoSdk 'onnxruntime.dll') -Destination $nanoBin

    $config = Get-Content -LiteralPath (Join-Path $appRoot 'resources/config.json') -Raw | ConvertFrom-Json
    $config.models_dir = 'models'
    $config.output_dir = 'artifacts'
    $config | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath (Join-Path $stage 'config.json') -Encoding utf8NoBOM
    Copy-Item -LiteralPath (Join-Path $appRoot 'README.md') -Destination (Join-Path $stage 'README.txt')

    $licenses = Join-Path $stage 'licenses'
    New-Item -ItemType Directory -Path $licenses | Out-Null
    Copy-Item -LiteralPath (Join-Path $appRoot 'licenses/THIRD_PARTY_NOTICES.md') -Destination $licenses
    Copy-Item -LiteralPath (Join-Path $appRoot '.deps/funasr/LICENSE') -Destination (Join-Path $licenses 'FunASR-LICENSE.txt')
    Copy-Item -LiteralPath (Join-Path $appRoot '.deps/funasr/MODEL_LICENSE') -Destination (Join-Path $licenses 'FunASR-MODEL_LICENSE.txt')
    Copy-Item -LiteralPath (Join-Path $appRoot '.deps/3d-speaker/LICENSE') -Destination (Join-Path $licenses '3D-Speaker-LICENSE.txt')
    Copy-Item -LiteralPath (Join-Path $appRoot '.deps/3d-speaker/LICENSE') -Destination (Join-Path $licenses 'sherpa-onnx-LICENSE.txt')
    Copy-Item -LiteralPath (Join-Path $appRoot '.deps/onnxruntime-win-x64-1.16.1/LICENSE') -Destination (Join-Path $licenses 'ONNX-Runtime-LICENSE.txt')
    Copy-Item -LiteralPath (Join-Path $appRoot '.deps/onnxruntime-win-x64-1.16.1/ThirdPartyNotices.txt') -Destination (Join-Path $licenses 'ONNX-Runtime-ThirdPartyNotices.txt')
    $redistLicense = @(
        (Join-Path $vs 'Licenses/2052/Redist.txt'),
        (Join-Path $vs 'Licenses/1033/Redist.txt')
    ) | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf } | Select-Object -First 1
    if (-not $redistLicense) { throw 'Visual C++ redistributable license is missing' }
    Copy-Item -LiteralPath $redistLicense -Destination (Join-Path $licenses 'Microsoft-Visual-CPP-Redist.txt')
    foreach ($dependencyLicense in @(
        @('glog-0.7.0-COPYING.txt', 'glog-copyright.txt'),
        @('yaml-cpp-0.6.0-LICENSE.txt', 'yaml-cpp-copyright.txt')
    )) {
        Copy-Item -LiteralPath (Join-Path $appRoot "licenses/$($dependencyLicense[0])") `
            -Destination (Join-Path $licenses $dependencyLicense[1])
    }
    foreach ($port in @(
        'abseil',
        'aom',
        'ffmpeg',
        'jsoncpp',
        'libsrtp',
        'libvpx',
        'libyuv',
        'openssl',
        'opus',
        'pffft',
        'webrtc'
    )) {
        $copyright = Join-Path $appRoot "out/build/windows-x64-release/vcpkg_installed/x64-windows/share/$port/copyright"
        if (-not (Test-Path -LiteralPath $copyright -PathType Leaf)) {
            throw "vcpkg license is missing: $port"
        }
        Copy-Item -LiteralPath $copyright -Destination (Join-Path $licenses "$port-copyright.txt")
    }

    if (Test-Path -LiteralPath $archive) { Remove-Item -LiteralPath $archive -Force }
    Compress-Archive -LiteralPath $stage -DestinationPath $archive -CompressionLevel Optimal

    & python (Join-Path $appRoot 'scripts/funasr_release.py') build `
        --package-root $stage `
        --archive $archive `
        --version $Version `
        --source-commit $ReleaseSourceCommit `
        --source-revision $SourceRevision `
        --platform $Platform `
        --output $manifest
    if ($LASTEXITCODE -ne 0) { throw 'canonical Windows manifest generation failed' }
    & python (Join-Path $appRoot 'scripts/funasr_release.py') verify --archive $archive --manifest $manifest
    if ($LASTEXITCODE -ne 0) { throw 'canonical Windows archive verification failed' }

    if (Test-Path -LiteralPath $destination) {
        $destinationFull = [IO.Path]::GetFullPath($destination)
        if (-not $destinationFull.StartsWith($OutputRoot, [StringComparison]::OrdinalIgnoreCase)) {
            throw "refusing to replace package outside output root: $destinationFull"
        }
        Remove-Item -LiteralPath $destinationFull -Recurse -Force
    }
    Move-Item -LiteralPath $stage -Destination $destination

    $archiveHash = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
    $manifestHash = (Get-FileHash -LiteralPath $manifest -Algorithm SHA256).Hash.ToLowerInvariant()
    @(
        "$archiveHash  $archiveName"
        "$manifestHash  $manifestName"
    ) | Set-Content -LiteralPath $shaFile -Encoding ascii

    [pscustomobject]@{
        platform = $Platform
        version = $Version
        source_revision = $SourceRevision
        release_source_commit = $ReleaseSourceCommit
        package_root = $destination
        entrypoint = $entrypoint
        archive = $archive
        manifest = $manifest
        sha256 = $shaFile
    } | ConvertTo-Json -Compress
}
finally {
    if (Test-Path -LiteralPath $incomingRoot) {
        $incomingFull = [IO.Path]::GetFullPath($incomingRoot)
        if (-not $incomingFull.StartsWith($OutputRoot, [StringComparison]::OrdinalIgnoreCase) -or $incomingFull -eq $OutputRoot) {
            throw "refusing unsafe staging cleanup: $incomingFull"
        }
        Remove-Item -LiteralPath $incomingFull -Recurse -Force
    }
}
