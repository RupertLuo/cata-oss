[CmdletBinding()]
param(
    [switch]$IncludeReferences,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$root = Split-Path -Parent $PSScriptRoot
$deps = Join-Path $root '.deps/models'
$models = Join-Path $root 'models'
$referenceModels = Join-Path $root 'models-reference'
$lock = Get-Content (Join-Path $root 'deps.lock.json') -Raw | ConvertFrom-Json
$script:venvPython = Join-Path $root '.venv-models/Scripts/python.exe'
$script:modelEnvironmentReady = $false

& git lfs version | Out-Null
if ($LASTEXITCODE -ne 0) {
    throw 'Git LFS is required to prepare FunASR models'
}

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

function Sync-ModelRepo {
    param(
        [Parameter(Mandatory)] [string]$Name,
        [Parameter(Mandatory)] $Entry,
        [Parameter(Mandatory)] [string]$Path,
        [string[]]$LfsInclude = @()
    )

    if (-not (Test-Path -LiteralPath (Join-Path $Path '.git'))) {
        $previousSmudge = $env:GIT_LFS_SKIP_SMUDGE
        try {
            $env:GIT_LFS_SKIP_SMUDGE = '1'
            Invoke-Checked -Program git -Arguments @('clone', '--filter=blob:none', '--no-checkout', $Entry.repo, $Path)
        } finally {
            $env:GIT_LFS_SKIP_SMUDGE = $previousSmudge
        }
    }

    Invoke-Checked -Program git -Arguments @('-C', $Path, 'remote', 'set-url', 'origin', $Entry.repo)
    Invoke-Checked -Program git -Arguments @('-C', $Path, 'fetch', '--depth', '1', 'origin', $Entry.commit)
    Invoke-Checked -Program git -Arguments @('-C', $Path, 'checkout', '--detach', '--force', $Entry.commit)
    $actual = (& git -C $Path rev-parse HEAD).Trim()
    if ($LASTEXITCODE -ne 0 -or $actual -ne $Entry.commit) {
        throw "revision mismatch for ${Name}: expected $($Entry.commit), got $actual"
    }

    $lfsArgs = @('-C', $Path, 'lfs', 'pull')
    if ($LfsInclude.Count -gt 0) {
        $lfsArgs += "--include=$($LfsInclude -join ',')"
        $lfsArgs += '--exclude='
    }
    Invoke-Checked -Program git -Arguments $lfsArgs
}

function Copy-VerifiedModelFile {
    param(
        [Parameter(Mandatory)] [string]$Component,
        [Parameter(Mandatory)] [string]$RelativePath,
        [Parameter(Mandatory)] [string]$RepoPath,
        [Parameter(Mandatory)] $Entry,
        [string]$Precision
    )

    $source = Join-Path $RepoPath $RelativePath
    if (-not (Test-Path -LiteralPath $source -PathType Leaf)) {
        throw "model file is missing: $Component/$RelativePath"
    }

    $sourceItem = Get-Item -LiteralPath $source -Force
    if (($sourceItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "symbolic links are not accepted as model files: $source"
    }

    $repoFull = [IO.Path]::GetFullPath($RepoPath).TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
    $sourceFull = [IO.Path]::GetFullPath($source)
    if (-not $sourceFull.StartsWith($repoFull, [StringComparison]::OrdinalIgnoreCase)) {
        throw "model file escapes its checked-out repository: $source"
    }

    $destinationDirectory = Join-Path $models $Component
    New-Item -ItemType Directory -Force -Path $destinationDirectory | Out-Null
    $destination = Join-Path $destinationDirectory $RelativePath
    Copy-Item -LiteralPath $sourceFull -Destination $destination -Force
    $destinationItem = Get-Item -LiteralPath $destination

    return [ordered]@{
        component = $Component
        path = "$Component/$($RelativePath -replace '\\', '/')"
        bytes = $destinationItem.Length
        sha256 = (Get-FileHash -LiteralPath $destination -Algorithm SHA256).Hash.ToLowerInvariant()
        precision = if ($Precision) {
            $Precision
        } elseif ($RelativePath.EndsWith('_quant.onnx', [StringComparison]::OrdinalIgnoreCase)) {
            'int8'
        } else {
            'metadata'
        }
        source_repo = $Entry.repo
        source_commit = $Entry.commit
    }
}

function Initialize-ModelEnvironment {
    if ($script:modelEnvironmentReady) {
        return
    }

    $python = Get-Command py -ErrorAction SilentlyContinue
    if (-not $python) {
        throw 'Python launcher (py.exe) is required to export model artifacts'
    }
    $venv = Join-Path $root '.venv-models'
    if ($Force -and (Test-Path -LiteralPath $venv)) {
        Remove-Item -LiteralPath $venv -Recurse -Force
    }
    if (-not (Test-Path -LiteralPath $script:venvPython -PathType Leaf)) {
        Invoke-Checked -Program $python.Source -Arguments @('-3.12', '-m', 'venv', $venv)
    }
    Invoke-Checked -Program $script:venvPython -Arguments @('-m', 'pip', 'install', '--upgrade', 'pip')
    Invoke-Checked -Program $script:venvPython -Arguments @(
        '-m', 'pip', 'install', '--index-url', 'https://download.pytorch.org/whl/cpu',
        '--timeout', '60', '--retries', '2', '--progress-bar', 'off',
        'torch==2.11.0+cpu', 'torchaudio==2.11.0+cpu'
    )
    Invoke-Checked -Program $script:venvPython -Arguments @(
        '-m', 'pip', 'install', '--timeout', '60', '--retries', '2', '--progress-bar', 'off',
        'funasr==1.3.14', 'onnx==1.18.0', 'onnxruntime==1.23.2',
        'onnxscript==0.6.2', 'modelscope==1.38.1'
    )
    $script:modelEnvironmentReady = $true
}

New-Item -ItemType Directory -Force -Path $deps, $models | Out-Null
$runtimeFiles = [ordered]@{
    offline = @('am.mvn', 'config.yaml', 'model_quant.onnx', 'tokens.json')
    online = @('am.mvn', 'config.yaml', 'model_quant.onnx', 'decoder_quant.onnx', 'tokens.json')
    vad = @('am.mvn', 'config.yaml', 'model_quant.onnx')
    punc = @('config.yaml', 'model_quant.onnx', 'tokens.json')
    'punc-online' = @('config.yaml', 'model_quant.onnx', 'tokens.json')
}

$manifestFiles = @()
foreach ($component in $runtimeFiles.Keys) {
    $entry = $lock.models.$component
    $repoPath = Join-Path $deps $component
    Sync-ModelRepo -Name $component -Entry $entry -Path $repoPath -LfsInclude $runtimeFiles[$component]
    foreach ($relativePath in $runtimeFiles[$component]) {
        $manifestFiles += Copy-VerifiedModelFile `
            -Component $component `
            -RelativePath $relativePath `
            -RepoPath $repoPath `
            -Entry $entry
    }
}

$campplusEntry = $lock.models.campplus
$campplusRepo = Join-Path $deps 'campplus'
Sync-ModelRepo `
    -Name 'campplus' `
    -Entry $campplusEntry `
    -Path $campplusRepo `
    -LfsInclude @('campplus_cn_common.bin', 'examples/*.wav')
Initialize-ModelEnvironment
$campplusExport = Join-Path $root '.deps/campplus-export'
New-Item -ItemType Directory -Force -Path $campplusExport | Out-Null
Invoke-Checked -Program $script:venvPython -Arguments @(
    (Join-Path $PSScriptRoot 'export-campplus.py'),
    '--model-repo', $campplusRepo,
    '--speakerlab-repo', (Join-Path $root '.deps/3d-speaker'),
    '--output', $campplusExport
)
$campplusMetadata = Get-Content (Join-Path $campplusExport 'export.json') -Raw | ConvertFrom-Json
$manifestFiles += Copy-VerifiedModelFile `
    -Component 'campplus' `
    -RelativePath $campplusMetadata.selected_file `
    -RepoPath $campplusExport `
    -Entry $campplusEntry `
    -Precision $campplusMetadata.precision

$manifest = [ordered]@{
    schema_version = 1
    generated_utc = [DateTime]::UtcNow.ToString('o')
    files = $manifestFiles
}
$manifestTemporary = Join-Path $models 'manifest.json.tmp'
$manifestPath = Join-Path $models 'manifest.json'
$manifest | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $manifestTemporary -Encoding utf8NoBOM
Move-Item -LiteralPath $manifestTemporary -Destination $manifestPath -Force

if ($IncludeReferences) {
    Initialize-ModelEnvironment

    $referenceComponents = @('offline', 'online', 'vad', 'punc')
    foreach ($component in $referenceComponents) {
        $entry = $lock.models."reference_$component"
        $repoPath = Join-Path $deps "reference-$component"
        Sync-ModelRepo -Name "reference-$component" -Entry $entry -Path $repoPath
        $outputPath = Join-Path $referenceModels $component
        New-Item -ItemType Directory -Force -Path $outputPath | Out-Null
        $exportCode = @'
import pathlib
import sys
import onnx
import onnxruntime
import torch

original_export = torch.onnx.export
def legacy_export(*args, **kwargs):
    kwargs.setdefault("dynamo", False)
    return original_export(*args, **kwargs)
torch.onnx.export = legacy_export

from funasr import AutoModel

source = pathlib.Path(sys.argv[1]).resolve()
output = pathlib.Path(sys.argv[2]).resolve()
model = AutoModel(model=str(source), device="cpu", disable_update=True)
exported = pathlib.Path(model.export(type="onnx", quantize=False, opset_version=14, output_dir=str(output)))
files = list(exported.glob("*.onnx"))
if not files:
    raise RuntimeError(f"FunASR exporter produced no ONNX model in {exported}")
for path in files:
    graph = onnx.load(path, load_external_data=False)
    onnx.checker.check_model(graph)
    if not graph.graph.input or not graph.graph.output:
        raise RuntimeError(f"exported model has no inputs or outputs: {path}")
    session = onnxruntime.InferenceSession(str(path), providers=["CPUExecutionProvider"])
    if not session.get_inputs() or not session.get_outputs():
        raise RuntimeError(f"ONNX Runtime exposed no inputs or outputs: {path}")
'@
        Invoke-Checked -Program $script:venvPython -Arguments @('-c', $exportCode, $repoPath, $outputPath)
    }
}

Write-Output "model preparation complete: $manifestPath"
