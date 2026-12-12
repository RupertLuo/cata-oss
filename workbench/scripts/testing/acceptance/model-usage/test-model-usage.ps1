#Requires -Version 7.0

[CmdletBinding()]
param(
    [string]$CodexRoot = (Join-Path $PSScriptRoot '..\..\..\..\..\catalyst-codex-private'),
    [string]$AdminRoot = (Join-Path $PSScriptRoot '..\..\..\..\..\catalyst-admin-platform'),
    [ValidateRange(2, 64)][int]$Jobs = 8,
    [string]$NativeEvidencePath = (Join-Path $PSScriptRoot '..\..\..\..\target\model-usage-native-evidence.json'),
    [switch]$RequireNative,
    [switch]$KeepEvidence
)

$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'Model usage Windows acceptance must run on Windows.' }

$workbenchRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..\..'))
$codexRoot = [IO.Path]::GetFullPath($CodexRoot)
$adminRoot = [IO.Path]::GetFullPath($AdminRoot)
Import-Module (Join-Path $PSScriptRoot 'ModelUsageNativeEvidence.psm1') -Force
foreach ($root in @($workbenchRoot, $codexRoot, $adminRoot)) {
    if (-not (Test-Path -LiteralPath (Join-Path $root '.git') -PathType Container)) {
        throw "Acceptance repository is unavailable: $root"
    }
}

$evidenceBase = [IO.Path]::GetFullPath($(if ([string]::IsNullOrWhiteSpace($env:RUNNER_TEMP)) { $env:TEMP } else { $env:RUNNER_TEMP }))
$evidenceRoot = Join-Path $evidenceBase ("catalyst-model-usage-" + [guid]::NewGuid().ToString('N'))
$sentinels = @(
    'usage-private-content-7f3c',
    'C:\private\usage-sentinel-7f3c.txt',
    'sk-usage-sentinel-7f3c'
)

function Invoke-AcceptanceCommand {
    param(
        [Parameter(Mandatory = $true)][string]$Name,
        [Parameter(Mandatory = $true)][string]$WorkingDirectory,
        [Parameter(Mandatory = $true)][string]$FilePath,
        [Parameter(Mandatory = $true)][string[]]$ArgumentList
    )
    $logPath = Join-Path $evidenceRoot "$Name.log"
    Push-Location $WorkingDirectory
    try {
        & $FilePath @ArgumentList 2>&1 | Tee-Object -FilePath $logPath
        if ($LASTEXITCODE -ne 0) { throw "$Name failed with exit code $LASTEXITCODE." }
    }
    finally { Pop-Location }
}

function Assert-PrivateSentinelsAbsent {
    Get-ChildItem -LiteralPath $evidenceRoot -File | ForEach-Object {
        $text = [IO.File]::ReadAllText($_.FullName)
        foreach ($sentinel in $sentinels) {
            if ($text.Contains($sentinel, [StringComparison]::Ordinal)) {
                throw "Privacy sentinel appeared in acceptance output: $($_.Name)"
            }
        }
    }
}

function Assert-NativeEvidence {
    param([Parameter(Mandatory = $true)][string]$Path)
    $resolved = [IO.Path]::GetFullPath($Path)
    if (-not (Test-Path -LiteralPath $resolved -PathType Leaf)) {
        if ($RequireNative) { throw "Native Windows evidence is required: $resolved" }
        return $false
    }
    return Test-ModelUsageNativeEvidence -Path $resolved -RepositoryRoots @{
        workbench = $workbenchRoot
        codex = $codexRoot
        admin = $adminRoot
    } -Sentinels $sentinels
}

try {
    New-Item -ItemType Directory -Path $evidenceRoot | Out-Null
    Invoke-AcceptanceCommand -Name 'native-evidence-contract' -WorkingDirectory $workbenchRoot -FilePath 'pwsh' -ArgumentList @(
        '-NoProfile', '-File', (Join-Path $PSScriptRoot 'test-model-usage-evidence.ps1')
    )
    Invoke-AcceptanceCommand -Name 'workbench-core' -WorkingDirectory $workbenchRoot -FilePath 'cargo' -ArgumentList @(
        'test', '-p', 'catalyst-core-service', '--test', 'model_usage_acceptance', '--test', 'model_usage',
        '--test', 'usage_outbox', '--test', 'usage_uploader', '-j', [string]$Jobs
    )
    Invoke-AcceptanceCommand -Name 'workbench-rpc' -WorkingDirectory $workbenchRoot -FilePath 'cargo' -ArgumentList @(
        'test', '-p', 'catalyst-codex-runtime-client', '--test', 'usage', '-j', [string]$Jobs
    )
    Invoke-AcceptanceCommand -Name 'codex-protocol' -WorkingDirectory $codexRoot -FilePath 'cargo' -ArgumentList @(
        'test', '-p', 'catalyst-auth-protocol', '--test', 'usage_contract', '-j', [string]$Jobs
    )
    Invoke-AcceptanceCommand -Name 'codex-client' -WorkingDirectory $codexRoot -FilePath 'cargo' -ArgumentList @(
        'test', '-p', 'catalyst-auth-client', '--test', 'usage', '-j', [string]$Jobs
    )
    Invoke-AcceptanceCommand -Name 'codex-rpc' -WorkingDirectory $codexRoot -FilePath 'cargo' -ArgumentList @(
        'test', '-p', 'catalyst-app-server', '--test', 'usage_rpc', '-j', [string]$Jobs
    )
    Invoke-AcceptanceCommand -Name 'skill-auth' -WorkingDirectory $codexRoot -FilePath 'node' -ArgumentList @(
        '--test', 'services/catalyst-skill-auth/tests/usage-ingest.test.mjs',
        'services/catalyst-skill-auth/tests/usage-acceptance.test.mjs'
    )
    Invoke-AcceptanceCommand -Name 'admin-usage' -WorkingDirectory $adminRoot -FilePath 'pnpm' -ArgumentList @(
        'test', '--', 'usage-acceptance.test.ts', 'usage-ingest.test.ts', 'usage-query.test.ts'
    )
    Invoke-AcceptanceCommand -Name 'admin-browser' -WorkingDirectory $adminRoot -FilePath 'pnpm' -ArgumentList @(
        'test:e2e', '--', 'usage.spec.ts'
    )
    Invoke-AcceptanceCommand -Name 'admin-secret-scan' -WorkingDirectory $adminRoot -FilePath 'pnpm' -ArgumentList @(
        'lint:secrets'
    )
    Assert-PrivateSentinelsAbsent
    Write-Output 'MODEL_USAGE_AUTOMATED_OK'
    if (Assert-NativeEvidence -Path $NativeEvidencePath) {
        Write-Output 'MODEL_USAGE_E2E_OK'
    } else {
        Write-Output 'MODEL_USAGE_NATIVE_TODO'
    }
}
finally {
    if (-not $KeepEvidence -and (Test-Path -LiteralPath $evidenceRoot)) {
        $resolvedEvidence = [IO.Path]::GetFullPath($evidenceRoot)
        if (-not $resolvedEvidence.StartsWith($evidenceBase + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) {
            throw 'Acceptance cleanup path escaped its temporary root.'
        }
        Remove-Item -LiteralPath $resolvedEvidence -Recurse -Force
    }
}
