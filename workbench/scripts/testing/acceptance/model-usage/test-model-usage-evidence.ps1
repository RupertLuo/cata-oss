#Requires -Version 7.0

[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
Import-Module (Join-Path $PSScriptRoot 'ModelUsageNativeEvidence.psm1') -Force
$root = Join-Path ([IO.Path]::GetTempPath()) ("catalyst-native-evidence-contract-" + [guid]::NewGuid().ToString('N'))
$now = [DateTimeOffset]::UtcNow
$started = $now.AddMinutes(-4)
$finished = $now.AddMinutes(-2)
$sentinels = @('usage-private-content-7f3c', 'C:\private\usage-sentinel-7f3c.txt', 'sk-usage-sentinel-7f3c')

function New-CleanRepository([string]$name) {
    $path = Join-Path $root $name
    New-Item -ItemType Directory -Path $path | Out-Null
    & git -C $path init --quiet
    & git -C $path config user.name 'Catalyst Evidence Test'
    & git -C $path config user.email 'evidence@example.test'
    [IO.File]::WriteAllText((Join-Path $path 'source.txt'), $name)
    & git -C $path add source.txt
    & git -C $path commit --quiet -m 'fixture source'
    if ($LASTEXITCODE -ne 0) { throw "Unable to create fixture repository: $name" }
    return $path
}

function Commit([string]$repository) {
    $value = (& git -C $repository rev-parse HEAD).Trim()
    if ($LASTEXITCODE -ne 0) { throw "Unable to inspect repository: $repository" }
    return $value
}

function Descriptor([string]$path) {
    return [ordered]@{ path = $path; sha256 = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash.ToLowerInvariant() }
}

function Write-Evidence([object]$value, [string]$path) {
    $value | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $path -Encoding utf8NoBOM
    (Get-Item -LiteralPath $path).LastWriteTimeUtc = $finished.UtcDateTime
}

function Clone([object]$value) {
    $json = $value | ConvertTo-Json -Depth 30
    if ((Get-Command ConvertFrom-Json).Parameters.ContainsKey('DateKind')) {
        return $json | ConvertFrom-Json -Depth 30 -DateKind String
    }
    return $json | ConvertFrom-Json -Depth 30
}

function Assert-Rejected([scriptblock]$mutation, [string]$name) {
    $candidate = Clone $evidence
    & $mutation $candidate
    Write-Evidence $candidate $evidencePath
    try {
        Test-ModelUsageNativeEvidence @parameters | Out-Null
        throw "Evidence contract accepted invalid case: $name"
    } catch {
        if ($_.Exception.Message -eq "Evidence contract accepted invalid case: $name") { throw }
    }
}

try {
    New-Item -ItemType Directory -Path $root | Out-Null
    $workbenchRoot = New-CleanRepository 'workbench'
    $codexRoot = New-CleanRepository 'codex'
    $adminRoot = New-CleanRepository 'admin'
    $workbenchCommit = Commit $workbenchRoot
    $codexCommit = Commit $codexRoot
    $occurredAtFirst = $started.AddMinutes(1).ToString('O')
    $occurredAtSecond = $started.AddMinutes(2).ToString('O')
    $fixtureJson = & node --no-warnings (Join-Path $PSScriptRoot 'create-model-usage-provenance-fixture.mjs') `
        --root $root --workbench-commit $workbenchCommit --codex-commit $codexCommit `
        --occurred-at-first $occurredAtFirst --occurred-at-second $occurredAtSecond
    if ($LASTEXITCODE -ne 0) { throw 'Unable to create signed provenance fixture.' }
    $fixture = $fixtureJson | ConvertFrom-Json
    $captureId = [guid]::NewGuid().ToString()
    $surfaceContent = [ordered]@{
        payload = ([ordered]@{
            capture_id = $captureId
            events = @(
                [ordered]@{ occurred_at = $occurredAtFirst; requested_model_id = 'deepseek-chat'; effective_model_id = 'deepseek-reasoner'; input_tokens = 100; cached_input_tokens = 40; uncached_input_tokens = 60; output_tokens = 30; reasoning_output_tokens = 10 },
                [ordered]@{ occurred_at = $occurredAtSecond; requested_model_id = 'deepseek-chat'; effective_model_id = 'deepseek-chat'; input_tokens = 50; cached_input_tokens = 0; uncached_input_tokens = 50; output_tokens = 20; reasoning_output_tokens = 0 }
            )
        } | ConvertTo-Json -Depth 10 -Compress)
        core_log = "capture_id=$captureId model_usage turn_count=2 total_tokens=200 duplicate=true"
        nginx_log = "capture_id=$captureId POST /v1/usage/events:batch 200 123ms"
        service_log = "capture_id=$captureId route=/internal/usage/v1/events:batch accepted=2 duplicate=2"
        audit = ([ordered]@{ capture_id = $captureId; event_count = 2; from = $started.ToString('O'); to = $finished.ToString('O'); usage_export_row_count = 2; security_audit_count = 1 } | ConvertTo-Json -Compress)
        csv = "bucket_start,total_tokens,turn_count`n$occurredAtFirst,130,1`n$occurredAtSecond,70,1`n"
    }
    $surfaceSources = [ordered]@{
        payload = 'core-rpc-capture'; core_log = 'windows-core-log'; nginx_log = 'catalyst-prod-nginx-log'
        service_log = 'catalyst-prod-systemd-journal'; sqlite = 'windows-usage-sqlite-copy'
        audit = 'catalyst-admin-audit-export'; csv = 'catalyst-admin-usage-export'
    }
    $surfaceRecords = [ordered]@{ payload = 2; core_log = 1; nginx_log = 1; service_log = 1; sqlite = 2; audit = 1; csv = 2 }
    $logs = foreach ($surface in $surfaceSources.Keys) {
        $path = if ($surface -eq 'sqlite') { $fixture.sqlitePath } else { Join-Path $root "$surface.evidence" }
        if ($surface -eq 'sqlite') {
            if (-not (Test-Path -LiteralPath $path)) { throw 'SQLite fixture was not created.' }
        } else {
            [IO.File]::WriteAllText($path, $surfaceContent[$surface])
        }
        (Get-Item -LiteralPath $path).LastWriteTimeUtc = $finished.UtcDateTime
        [ordered]@{
            surface = $surface; source = $surfaceSources[$surface]; capture_id = $captureId
            event_count = 2; record_count = $surfaceRecords[$surface]; path = $path
            sha256 = (Get-FileHash $path -Algorithm SHA256).Hash.ToLowerInvariant()
        }
    }
    $evidencePath = Join-Path $root 'evidence.json'
    $authenticodeReport = Join-Path $fixture.outputRoot 'windows-authenticode-report.json'
    $buildProvenance = Join-Path $fixture.outputRoot 'desktop-build-provenance.json'
    $evidence = [ordered]@{
        schema_version = 2
        platform = 'windows-x64'
        installed_build = $true
        capture_id = $captureId
        generated_at_utc = $finished.ToString('O')
        acceptance_started_at_utc = $started.ToString('O')
        acceptance_finished_at_utc = $finished.ToString('O')
        repositories = [ordered]@{ workbench = $workbenchCommit; codex = $codexCommit; admin = Commit $adminRoot }
        artifacts = [ordered]@{
            installer = Descriptor $fixture.installer
            authenticode_report = Descriptor $authenticodeReport
            build_provenance = Descriptor $buildProvenance
            installation_root = $fixture.installationRoot
        }
        logs = @($logs)
        summary = [ordered]@{ input_tokens = 150; cached_input_tokens = 40; uncached_input_tokens = 110; output_tokens = 50; reasoning_output_tokens = 10; total_tokens = 200; turn_count = 2 }
        reroute = [ordered]@{ requested_model_id = 'deepseek-chat'; effective_model_id = 'deepseek-reasoner' }
        offline_restart = [ordered]@{ counted_once = $true }
        identity = [ordered]@{ device_revocation_rejected = $true; logout_cleared = $true; account_switch_isolated = $true }
        privacy_matches = [ordered]@{ payload = 0; core_log = 0; nginx_log = 0; service_log = 0; sqlite = 0; audit = 0; csv = 0 }
    }
    $parameters = @{
        Path = $evidencePath
        RepositoryRoots = @{ workbench = $workbenchRoot; codex = $codexRoot; admin = $adminRoot }
        Sentinels = $sentinels
        Now = $now
        MaxAgeMinutes = 120
        ProgramFilesRoots = @(Join-Path $root 'Program Files')
    }
    Write-Evidence $evidence $evidencePath
    if (-not (Test-ModelUsageNativeEvidence @parameters)) { throw 'Valid evidence was not accepted.' }
    Assert-Rejected { param($v) $v.installed_build = 'true' } 'string boolean'
    Assert-Rejected { param($v) $v.summary.total_tokens = '200' } 'string integer'
    Assert-Rejected { param($v) $v.generated_at_utc = $now.AddHours(-3).ToString('O'); $v.acceptance_finished_at_utc = $now.AddHours(-3).ToString('O') } 'stale evidence'
    Assert-Rejected { param($v) $v.repositories.workbench = '0000000000000000000000000000000000000000' } 'wrong commit'
    Assert-Rejected { param($v) $v.artifacts.installer.sha256 = '0'.PadLeft(64, '0') } 'wrong artifact hash'
    Assert-Rejected { param($v) $v.artifacts.installation_root = $root } 'not installed under Program Files'
    Assert-Rejected { param($v) $v.logs[0].source = 'self-authored-file' } 'untrusted surface source'
    Assert-Rejected { param($v) $v.logs[0].record_count = 0 } 'empty surface record count'
    [IO.File]::WriteAllText((Join-Path $workbenchRoot 'dirty.txt'), 'dirty')
    Write-Evidence $evidence $evidencePath
    try {
        Test-ModelUsageNativeEvidence @parameters | Out-Null
        throw 'Evidence contract accepted a dirty source repository.'
    } catch {
        if ($_.Exception.Message -eq 'Evidence contract accepted a dirty source repository.') { throw }
    }
    Remove-Item -LiteralPath (Join-Path $workbenchRoot 'dirty.txt')
    foreach ($surface in $surfaceSources.Keys) {
        $unrelated = Join-Path $root "$surface.unrelated"
        [IO.File]::WriteAllText($unrelated, "unrelated evidence for $surface with enough bytes")
        (Get-Item -LiteralPath $unrelated).LastWriteTimeUtc = $finished.UtcDateTime
        $unrelatedHash = (Get-FileHash $unrelated -Algorithm SHA256).Hash.ToLowerInvariant()
        Assert-Rejected {
            param($v)
            $descriptor = @($v.logs | Where-Object { $_.surface -eq $surface })[0]
            $descriptor.path = $unrelated
            $descriptor.sha256 = $unrelatedHash
        } "unrelated $surface evidence"
    }
    $sentinelPath = Join-Path $root 'sentinel-bearing.evidence'
    [IO.File]::WriteAllBytes($sentinelPath, [Text.Encoding]::UTF8.GetBytes("raw-prefix-$($sentinels[0])-raw-suffix"))
    (Get-Item -LiteralPath $sentinelPath).LastWriteTimeUtc = $finished.UtcDateTime
    $sentinelHash = (Get-FileHash $sentinelPath -Algorithm SHA256).Hash.ToLowerInvariant()
    Assert-Rejected {
        param($v)
        $v.logs[0].path = $sentinelPath
        $v.logs[0].sha256 = $sentinelHash
    } 'sentinel-bearing raw log'
    Write-Output 'MODEL_USAGE_NATIVE_EVIDENCE_CONTRACT_OK'
}
finally {
    if (Test-Path -LiteralPath $root) { Remove-Item -LiteralPath $root -Recurse -Force }
}
