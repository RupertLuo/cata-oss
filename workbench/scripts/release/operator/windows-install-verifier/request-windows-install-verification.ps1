#Requires -Version 7.0

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$InstallerPath,
    [Parameter(Mandatory = $true)][string]$ExpectedVersion,
    [Parameter(Mandatory = $true)][string]$ExpectedThumbprint,
    [Parameter(Mandatory = $true)][string]$ExpectedPublisher,
    [Parameter(Mandatory = $true)][string]$SourceCommit,
    [Parameter(Mandatory = $true)][string]$OutputPath
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$INSTALL_VERIFICATION_REQUEST_TIMEOUT_MINUTES = 40

$principal = [Security.Principal.WindowsPrincipal]::new(
    [Security.Principal.WindowsIdentity]::GetCurrent()
)
if ($principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Install verification must be requested by the limited signing runner.'
}
if ([string]::IsNullOrWhiteSpace($env:CATALYST_WINDOWS_INSTALL_VERIFIER_PRIVATE_KEY_BASE64)) {
    throw 'The protected install-ticket signing key is unavailable.'
}
$ExpectedThumbprint = ($ExpectedThumbprint -replace '\s', '').ToUpperInvariant()
if ($ExpectedThumbprint -notmatch '^[0-9A-F]{40}$') {
    throw 'ExpectedThumbprint must be a 40-character SHA-1 certificate thumbprint.'
}
if ($ExpectedVersion -notmatch '^\d+\.\d+\.\d+$') {
    throw 'ExpectedVersion is invalid.'
}
if ($SourceCommit -notmatch '^[0-9a-fA-F]{40}$') {
    throw 'SourceCommit must be the exact 40-character workflow commit SHA.'
}
$SourceCommit = $SourceCommit.ToLowerInvariant()

$InstallerPath = (Resolve-Path -LiteralPath $InstallerPath).Path
$expectedInstallerSha256 = (Get-FileHash -LiteralPath $InstallerPath -Algorithm SHA256).Hash.ToLowerInvariant()
$ticketScript = Join-Path $PSScriptRoot 'windows-install-ticket.mjs'
$trustPath = Join-Path $PSScriptRoot 'windows-install-verifier-trust.json'
$requestRoot = Join-Path $env:ProgramData 'Catalyst\ReleaseVerifier\requests'
$resultRoot = Join-Path $env:ProgramData 'Catalyst\ReleaseVerifier\results'
foreach ($directory in @($requestRoot, $resultRoot)) {
    if (-not (Test-Path -LiteralPath $directory -PathType Container)) {
        throw 'The elevated install verifier is not configured or its public directories are unavailable.'
    }
}
$node = (Get-Command node -CommandType Application -ErrorAction Stop |
    Select-Object -First 1).Source

$requestId = (& $node $ticketScript `
    --create `
    --installer $InstallerPath `
    --version $ExpectedVersion `
    --thumbprint $ExpectedThumbprint `
    --publisher $ExpectedPublisher `
    --source-commit $SourceCommit `
    --trust $trustPath `
    --request-root $requestRoot).Trim()
if ($LASTEXITCODE -ne 0 -or
    $requestId -notmatch '^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$') {
    throw 'The signed install-verification request could not be created.'
}

$resultPath = Join-Path $resultRoot "$requestId.json"
$deadline = [DateTime]::UtcNow.AddMinutes($INSTALL_VERIFICATION_REQUEST_TIMEOUT_MINUTES)
do {
    if (Test-Path -LiteralPath $resultPath -PathType Leaf) {
        $result = Get-Content -Raw -LiteralPath $resultPath | ConvertFrom-Json
        $fields = @($result.PSObject.Properties.Name | Sort-Object)
        $expectedFields = @(
            'code', 'completedAt', 'installerSha256', 'phase', 'requestId',
            'schemaVersion', 'sourceCommit', 'startedAt', 'status', 'version'
        ) | Sort-Object
        if ($fields.Count -ne $expectedFields.Count -or
            @(Compare-Object $fields $expectedFields).Count -ne 0 -or
            $result.schemaVersion -ne 2 -or
            $result.requestId -ne $requestId) {
            throw 'The elevated install verifier returned an invalid result contract.'
        }
        if ($result.status -eq 'success' -and
            $result.code -eq 'CAT-INSTALL-VERIFY-OK' -and
            $result.phase -eq 'completed' -and
            $result.installerSha256 -eq $expectedInstallerSha256 -and
            $result.version -eq $ExpectedVersion -and
            $result.sourceCommit -eq $SourceCommit) {
            $outputParent = Split-Path -Parent $OutputPath
            if ($outputParent) { New-Item -ItemType Directory -Path $outputParent -Force | Out-Null }
            $result | ConvertTo-Json -Compress |
                Set-Content -LiteralPath $OutputPath -Encoding utf8NoBOM
            Write-Output "Windows elevated installation verification passed: $requestId"
            exit 0
        }
        throw "Windows elevated installation verification failed or returned mismatched identity: $($result.code) ($($result.phase))"
    }
    Start-Sleep -Seconds 1
} while ([DateTime]::UtcNow -lt $deadline)

throw "Windows elevated installation verification timed out after $INSTALL_VERIFICATION_REQUEST_TIMEOUT_MINUTES minutes."
