[CmdletBinding()]
param(
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$root = Split-Path -Parent $PSScriptRoot
$deps = Join-Path $root '.deps'
$lock = Get-Content (Join-Path $root 'deps.lock.json') -Raw | ConvertFrom-Json
New-Item -ItemType Directory -Force -Path $deps | Out-Null

function Invoke-Checked {
    param(
        [Parameter(Mandatory)] [string]$Program,
        [Parameter(ValueFromRemainingArguments)] [string[]]$Arguments
    )

    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "command failed ($LASTEXITCODE): $Program $($Arguments -join ' ')"
    }
}

function Sync-Repo {
    param(
        [Parameter(Mandatory)] [string]$Name,
        [Parameter(Mandatory)] $Entry,
        [Parameter(Mandatory)] [string]$Path
    )

    if (-not (Test-Path -LiteralPath (Join-Path $Path '.git'))) {
        Invoke-Checked -Program git -Arguments @('clone', '--filter=blob:none', '--no-checkout', $Entry.repo, $Path)
    }

    Invoke-Checked -Program git -Arguments @('-C', $Path, 'fetch', '--depth', '1', 'origin', $Entry.commit)
    Invoke-Checked -Program git -Arguments @('-C', $Path, 'checkout', '--detach', $Entry.commit)
    $actual = (git -C $Path rev-parse HEAD).Trim()
    if ($LASTEXITCODE -ne 0 -or $actual -ne $Entry.commit) {
        throw "revision mismatch for ${Name}: expected $($Entry.commit), got $actual"
    }
}

function Get-VerifiedFile {
    param(
        [Parameter(Mandatory)] [string]$Url,
        [Parameter(Mandatory)] [string]$Path,
        [Parameter(Mandatory)] [string]$Sha256
    )

    if ($Force -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        Invoke-WebRequest -Uri $Url -OutFile $Path
    }

    $actual = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
    if ($actual -ne $Sha256) {
        throw "SHA-256 mismatch for ${Path}: expected $Sha256, got $actual"
    }
}

function Find-CMake {
    $command = Get-Command cmake -ErrorAction SilentlyContinue
    if ($command) {
        return $command.Source
    }

    $vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
    if (Test-Path -LiteralPath $vswhere -PathType Leaf) {
        $installation = (& $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.CMake.Project -property installationPath).Trim()
        if ($installation) {
            $bundled = Join-Path $installation 'Common7/IDE/CommonExtensions/Microsoft/CMake/CMake/bin/cmake.exe'
            if (Test-Path -LiteralPath $bundled -PathType Leaf) {
                return $bundled
            }
        }
    }

    throw 'CMake 3.28 or newer was not found in PATH or Visual Studio Build Tools'
}

Sync-Repo -Name 'funasr' -Entry $lock.funasr -Path (Join-Path $deps 'funasr')
Sync-Repo -Name 'speakerlab' -Entry $lock.speakerlab -Path (Join-Path $deps '3d-speaker')
Sync-Repo -Name 'vcpkg' -Entry $lock.vcpkg -Path (Join-Path $deps 'vcpkg')

$archive = Join-Path $deps "onnxruntime-win-x64-$($lock.onnxruntime.version).zip"
Get-VerifiedFile -Url $lock.onnxruntime.url -Path $archive -Sha256 $lock.onnxruntime.sha256

$ort = Join-Path $deps "onnxruntime-win-x64-$($lock.onnxruntime.version)"
if ($Force -and (Test-Path -LiteralPath $ort)) {
    Remove-Item -LiteralPath $ort -Recurse -Force
}
if (-not (Test-Path -LiteralPath $ort -PathType Container)) {
    Expand-Archive -LiteralPath $archive -DestinationPath $deps
}

$vcpkg = Join-Path $deps 'vcpkg'
$vcpkgExe = Join-Path $vcpkg 'vcpkg.exe'
if (-not (Test-Path -LiteralPath $vcpkgExe -PathType Leaf)) {
    Invoke-Checked -Program (Join-Path $vcpkg 'bootstrap-vcpkg.bat') -Arguments @('-disableMetrics')
}
Invoke-Checked -Program $vcpkgExe -Arguments @('install', '--triplet', 'x64-windows', "--x-manifest-root=$root")

$funasrSource = Join-Path $deps 'funasr/runtime/onnxruntime'
$funasrBuild = Join-Path $deps 'build/funasr'
$cmake = Find-CMake
Invoke-Checked -Program $cmake -Arguments @(
    '-S', $funasrSource,
    '-B', $funasrBuild,
    '-A', 'x64',
    "-DONNXRUNTIME_DIR=$ort",
    '-DENABLE_FFMPEG=OFF',
    '-DENABLE_FST=ON',
    '-DENABLE_GLOG=ON',
    '-DGPU=OFF'
)
Invoke-Checked -Program $cmake -Arguments @('--build', $funasrBuild, '--config', 'Release', '--target', 'funasr', '--parallel')

$install = Join-Path $deps 'install'
New-Item -ItemType Directory -Force -Path `
    (Join-Path $install 'include'), `
    (Join-Path $install 'bin'), `
    (Join-Path $install 'lib') | Out-Null
Copy-Item `
    (Join-Path $funasrSource 'include/funasrruntime.h'), `
    (Join-Path $funasrSource 'include/com-define.h') `
    (Join-Path $install 'include') -Force

$dll = Get-ChildItem -LiteralPath $funasrBuild -Recurse -Filter 'funasr.dll' | Select-Object -First 1
$lib = Get-ChildItem -LiteralPath $funasrBuild -Recurse -Filter 'funasr.lib' | Select-Object -First 1
if (-not $dll -or -not $lib) {
    throw 'FunASR import artifacts were not produced'
}
Copy-Item -LiteralPath $dll.FullName -Destination (Join-Path $install 'bin/funasr.dll') -Force
Copy-Item -LiteralPath $lib.FullName -Destination (Join-Path $install 'lib/funasr.lib') -Force
Copy-Item -LiteralPath (Join-Path $ort 'lib/onnxruntime.dll') -Destination (Join-Path $install 'bin/onnxruntime.dll') -Force
foreach ($runtimeDependency in @('glog.dll', 'yaml-cpp.dll')) {
    $dependency = Get-ChildItem -LiteralPath $funasrBuild -Recurse -Filter $runtimeDependency | Select-Object -First 1
    if (-not $dependency) {
        throw "FunASR runtime dependency was not produced: $runtimeDependency"
    }
    Copy-Item -LiteralPath $dependency.FullName -Destination (Join-Path $install "bin/$runtimeDependency") -Force
}

$testData = Join-Path $deps 'test-data'
New-Item -ItemType Directory -Force -Path $testData | Out-Null
$sample = Join-Path $testData 'asr_example_zh.wav'
Get-VerifiedFile -Url $lock.test_audio.url -Path $sample -Sha256 $lock.test_audio.sha256

Write-Output 'dependency bootstrap complete'
