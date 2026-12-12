#Requires -Version 7.0

[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$root = [IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))
$lock = Get-Content -LiteralPath (Join-Path $root 'deps/sherpa-nano.lock.json') -Raw |
    ConvertFrom-Json
$wheel = $lock.sherpaOnnx.windowsX64CoreWheel
$deps = Join-Path $root '.deps/sherpa-nano-windows'
$downloads = Join-Path $deps 'downloads'
$sdk = Join-Path $deps 'sdk'
$models = Join-Path $deps 'models'

function Test-Hash {
    param([string]$Path, [string]$Expected)
    return (Test-Path -LiteralPath $Path -PathType Leaf) -and
        ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() -ceq $Expected)
}

function Get-VerifiedAsset {
    param(
        [Parameter(Mandatory)] $Asset,
        [Parameter(Mandatory)] [string]$Label
    )
    $destination = Join-Path $downloads $Asset.fileName
    if (Test-Hash -Path $destination -Expected $Asset.sha256) {
        return $destination
    }
    $incoming = "$destination.incoming-$([Guid]::NewGuid().ToString('N'))"
    try {
        Invoke-WebRequest -Uri $Asset.url -OutFile $incoming
        if (-not (Test-Hash -Path $incoming -Expected $Asset.sha256)) {
            throw "$Label SHA-256 mismatch"
        }
        Move-Item -LiteralPath $incoming -Destination $destination -Force
    }
    finally {
        if (Test-Path -LiteralPath $incoming) { Remove-Item -LiteralPath $incoming -Force }
    }
    return $destination
}

New-Item -ItemType Directory -Path $downloads, $models -Force | Out-Null
$archive = Get-VerifiedAsset -Asset $wheel -Label 'sherpa-onnx Windows wheel'
$modelAsset = $lock.assets[0]
$vadAsset = $lock.assets[1]
if ($modelAsset.fileName -cne 'sherpa-onnx-funasr-nano-int8-2025-12-30.tar.bz2') {
    throw 'unexpected Fun-ASR-Nano model asset in dependency lock'
}
if ($vadAsset.fileName -cne 'silero_vad.onnx') {
    throw 'unexpected Silero VAD asset in dependency lock'
}
$modelArchive = Get-VerifiedAsset -Asset $modelAsset -Label 'Fun-ASR-Nano model archive'
$vadDownload = Get-VerifiedAsset -Asset $vadAsset -Label 'Silero VAD model'

$required = @(
    'sherpa_onnx/include/sherpa-onnx/c-api/c-api.h',
    'sherpa_onnx/lib/sherpa-onnx-c-api.dll',
    'sherpa_onnx/lib/sherpa-onnx-c-api.lib',
    'sherpa_onnx/lib/onnxruntime.dll'
)
$sdkReady = $true
foreach ($relative in $required) {
    if (-not (Test-Path -LiteralPath (Join-Path $sdk $relative) -PathType Leaf)) {
        $sdkReady = $false
    }
}
if (-not $sdkReady) {
    $incomingSdk = Join-Path $deps ('.sdk-incoming-' + [Guid]::NewGuid().ToString('N'))
    try {
        New-Item -ItemType Directory -Path $incomingSdk | Out-Null
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        [IO.Compression.ZipFile]::ExtractToDirectory($archive, $incomingSdk)
        foreach ($relative in $required) {
            if (-not (Test-Path -LiteralPath (Join-Path $incomingSdk $relative) -PathType Leaf)) {
                throw "sherpa-onnx Windows SDK file is missing: $relative"
            }
        }
        if (Test-Path -LiteralPath $sdk) {
            $sdkFull = [IO.Path]::GetFullPath($sdk)
            $depsFull = [IO.Path]::GetFullPath($deps)
            if (-not $sdkFull.StartsWith($depsFull, [StringComparison]::OrdinalIgnoreCase)) {
                throw "unsafe SDK replacement path: $sdkFull"
            }
            Remove-Item -LiteralPath $sdkFull -Recurse -Force
        }
        Move-Item -LiteralPath $incomingSdk -Destination $sdk
    }
    finally {
        if (Test-Path -LiteralPath $incomingSdk) {
            Remove-Item -LiteralPath $incomingSdk -Recurse -Force
        }
    }
}

$modelDirectoryName = $modelAsset.fileName -replace '\.tar\.bz2$', ''
$modelDirectory = Join-Path $models $modelDirectoryName
$requiredModels = @(
    'encoder_adaptor.int8.onnx',
    'embedding.int8.onnx',
    'llm.int8.onnx',
    'Qwen3-0.6B/tokenizer.json',
    'Qwen3-0.6B/merges.txt',
    'Qwen3-0.6B/vocab.json'
)
$modelsReady = $true
foreach ($relative in $requiredModels) {
    if (-not (Test-Path -LiteralPath (Join-Path $modelDirectory $relative) -PathType Leaf)) {
        $modelsReady = $false
    }
}
if (-not $modelsReady) {
    $incomingModels = Join-Path $deps ('.models-incoming-' + [Guid]::NewGuid().ToString('N'))
    try {
        New-Item -ItemType Directory -Path $incomingModels | Out-Null
        & tar.exe -xjf $modelArchive -C $incomingModels --strip-components=1
        if ($LASTEXITCODE -ne 0) { throw 'Fun-ASR-Nano model extraction failed' }
        foreach ($relative in $requiredModels) {
            if (-not (Test-Path -LiteralPath (Join-Path $incomingModels $relative) -PathType Leaf)) {
                throw "Fun-ASR-Nano model file is missing: $relative"
            }
        }
        if (Test-Path -LiteralPath $modelDirectory) {
            $modelFull = [IO.Path]::GetFullPath($modelDirectory)
            $depsFull = [IO.Path]::GetFullPath($deps)
            if (-not $modelFull.StartsWith($depsFull, [StringComparison]::OrdinalIgnoreCase)) {
                throw "unsafe model replacement path: $modelFull"
            }
            Remove-Item -LiteralPath $modelFull -Recurse -Force
        }
        Move-Item -LiteralPath $incomingModels -Destination $modelDirectory
    }
    finally {
        if (Test-Path -LiteralPath $incomingModels) {
            Remove-Item -LiteralPath $incomingModels -Recurse -Force
        }
    }
}

$vadModel = Join-Path $models $vadAsset.fileName
if (-not (Test-Hash -Path $vadModel -Expected $vadAsset.sha256)) {
    $incomingVad = "$vadModel.incoming-$([Guid]::NewGuid().ToString('N'))"
    try {
        Copy-Item -LiteralPath $vadDownload -Destination $incomingVad
        if (-not (Test-Hash -Path $incomingVad -Expected $vadAsset.sha256)) {
            throw 'Silero VAD staged SHA-256 mismatch'
        }
        Move-Item -LiteralPath $incomingVad -Destination $vadModel -Force
    }
    finally {
        if (Test-Path -LiteralPath $incomingVad) { Remove-Item -LiteralPath $incomingVad -Force }
    }
}

Write-Output "sherpa-onnx Windows x64 SDK and Nano models ready: $deps"
