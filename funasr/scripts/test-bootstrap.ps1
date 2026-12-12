$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$root = Split-Path -Parent $PSScriptRoot
$required = @(
    '.deps/install/include/funasrruntime.h',
    '.deps/install/include/com-define.h',
    '.deps/install/bin/funasr.dll',
    '.deps/install/bin/glog.dll',
    '.deps/install/lib/funasr.lib',
    '.deps/install/bin/onnxruntime.dll',
    '.deps/install/bin/yaml-cpp.dll',
    '.deps/test-data/asr_example_zh.wav',
    'vcpkg_installed/x64-windows/include/CLI/CLI.hpp'
)

foreach ($relative in $required) {
    $path = Join-Path $root $relative
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
        throw "bootstrap contract missing: $relative"
    }
}

$vcpkgInstalled = Join-Path $root 'vcpkg_installed'
git -C $root check-ignore --quiet $vcpkgInstalled
if ($LASTEXITCODE -ne 0) {
    throw 'vcpkg_installed must be ignored by Git'
}

$lock = Get-Content (Join-Path $root 'deps.lock.json') -Raw | ConvertFrom-Json
foreach ($pair in @(
    @('funasr', '.deps/funasr'),
    @('speakerlab', '.deps/3d-speaker'),
    @('vcpkg', '.deps/vcpkg')
)) {
    $expected = $lock.($pair[0]).commit
    $actual = git -C (Join-Path $root $pair[1]) rev-parse HEAD
    if ($LASTEXITCODE -ne 0 -or $actual.Trim() -ne $expected) {
        throw "$($pair[0]) revision mismatch: $actual"
    }
}

if ((Get-FileHash (Join-Path $root '.deps/install/bin/onnxruntime.dll') -Algorithm SHA256).Hash.Length -ne 64) {
    throw 'onnxruntime.dll SHA-256 could not be computed'
}

Write-Output 'bootstrap contract passed'
