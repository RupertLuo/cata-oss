Set-StrictMode -Version Latest

function Assert-ExactProperties {
    param(
        [Parameter(Mandatory = $true)][object]$Value,
        [Parameter(Mandatory = $true)][string[]]$Expected,
        [Parameter(Mandatory = $true)][string]$Name
    )
    if ($null -eq $Value -or $Value -isnot [psobject]) {
        throw "Native evidence $Name must be an object."
    }
    $actual = @($Value.PSObject.Properties.Name | Sort-Object)
    $expectedSorted = @($Expected | Sort-Object)
    if ($actual.Count -ne $expectedSorted.Count -or (Compare-Object $actual $expectedSorted)) {
        throw "Native evidence $Name fields are invalid."
    }
}

function Assert-JsonBoolean {
    param([object]$Value, [string]$Name, [bool]$Expected = $true)
    if ($Value -isnot [bool] -or $Value -ne $Expected) {
        throw "Native evidence $Name must be JSON boolean $($Expected.ToString().ToLowerInvariant())."
    }
}

function Assert-JsonInteger {
    param([object]$Value, [string]$Name, [long]$Expected)
    if ($Value -isnot [long] -or $Value -ne $Expected) {
        throw "Native evidence $Name must be JSON integer $Expected."
    }
}

function Assert-JsonString {
    param([object]$Value, [string]$Name, [string]$Expected)
    if ($Value -isnot [string] -or $Value -cne $Expected) {
        throw "Native evidence $Name is invalid."
    }
}

function ConvertFrom-EvidenceTimestamp {
    param([object]$Value, [string]$Name)
    if ($Value -is [DateTime]) {
        return [DateTimeOffset]$Value.ToUniversalTime()
    }
    if ($Value -isnot [string]) { throw "Native evidence $Name must be a JSON timestamp string." }
    $parsed = [DateTimeOffset]::MinValue
    if (-not [DateTimeOffset]::TryParse(
        $Value,
        [Globalization.CultureInfo]::InvariantCulture,
        [Globalization.DateTimeStyles]::RoundtripKind,
        [ref]$parsed
    ) -or $parsed.Offset -ne [TimeSpan]::Zero) {
        throw "Native evidence $Name must be an ISO-8601 UTC timestamp."
    }
    return $parsed
}

function Get-VerifiedFile {
    param([object]$Descriptor, [string]$Name)
    Assert-ExactProperties -Value $Descriptor -Expected @('path', 'sha256') -Name $Name
    if ($Descriptor.path -isnot [string] -or [string]::IsNullOrWhiteSpace($Descriptor.path)) {
        throw "Native evidence $Name path is invalid."
    }
    if ($Descriptor.sha256 -isnot [string] -or $Descriptor.sha256 -cnotmatch '^[0-9a-f]{64}$') {
        throw "Native evidence $Name sha256 is invalid."
    }
    $resolved = [IO.Path]::GetFullPath($Descriptor.path)
    if (-not (Test-Path -LiteralPath $resolved -PathType Leaf)) {
        throw "Native evidence $Name file is unavailable: $resolved"
    }
    $actual = (Get-FileHash -LiteralPath $resolved -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -cne $Descriptor.sha256) {
        throw "Native evidence $Name hash does not match its file."
    }
    return Get-Item -LiteralPath $resolved
}

function Test-PrivateBytes {
    param([byte[]]$Bytes, [string[]]$Sentinels)
    $utf8 = [Text.Encoding]::UTF8.GetString($Bytes)
    $utf16 = [Text.Encoding]::Unicode.GetString($Bytes)
    foreach ($sentinel in $Sentinels) {
        if ($utf8.Contains($sentinel, [StringComparison]::Ordinal) -or
            $utf16.Contains($sentinel, [StringComparison]::Ordinal)) {
            return $true
        }
    }
    return $false
}

function Test-ModelUsageNativeEvidence {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][hashtable]$RepositoryRoots,
        [Parameter(Mandatory = $true)][string[]]$Sentinels,
        [DateTimeOffset]$Now = [DateTimeOffset]::UtcNow,
        [ValidateRange(1, 1440)][int]$MaxAgeMinutes = 120,
        [string[]]$ProgramFilesRoots = @(
            [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFiles),
            [Environment]::GetFolderPath([Environment+SpecialFolder]::ProgramFilesX86)
        )
    )
    $resolved = [IO.Path]::GetFullPath($Path)
    if (-not (Test-Path -LiteralPath $resolved -PathType Leaf)) {
        throw "Native Windows evidence is required: $resolved"
    }
    $rawEvidence = Get-Content -LiteralPath $resolved -Raw
    if ((Get-Command ConvertFrom-Json).Parameters.ContainsKey('DateKind')) {
        $evidence = $rawEvidence | ConvertFrom-Json -Depth 30 -DateKind String
    } else {
        $evidence = $rawEvidence | ConvertFrom-Json -Depth 30
    }
    Assert-ExactProperties -Value $evidence -Name 'root' -Expected @(
        'schema_version', 'platform', 'installed_build', 'capture_id', 'generated_at_utc',
        'acceptance_started_at_utc', 'acceptance_finished_at_utc', 'repositories',
        'artifacts', 'logs', 'summary', 'reroute', 'offline_restart', 'identity',
        'privacy_matches'
    )
    Assert-JsonInteger -Value $evidence.schema_version -Name 'schema_version' -Expected 2
    Assert-JsonString -Value $evidence.platform -Name 'platform' -Expected 'windows-x64'
    Assert-JsonBoolean -Value $evidence.installed_build -Name 'installed_build'
    if ($evidence.capture_id -isnot [string] -or
        $evidence.capture_id -cnotmatch '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$') {
        throw 'Native evidence capture_id is invalid.'
    }

    $started = ConvertFrom-EvidenceTimestamp -Value $evidence.acceptance_started_at_utc -Name 'acceptance_started_at_utc'
    $finished = ConvertFrom-EvidenceTimestamp -Value $evidence.acceptance_finished_at_utc -Name 'acceptance_finished_at_utc'
    $generated = ConvertFrom-EvidenceTimestamp -Value $evidence.generated_at_utc -Name 'generated_at_utc'
    if ($finished -lt $started -or $generated -lt $finished -or $generated -gt $finished.AddMinutes(5)) {
        throw 'Native evidence timestamps are out of order.'
    }
    if ($Now -lt $generated -or $Now -gt $generated.AddMinutes($MaxAgeMinutes)) {
        throw 'Native evidence is stale or from the future.'
    }
    $evidenceFile = Get-Item -LiteralPath $resolved
    if ([DateTimeOffset]$evidenceFile.LastWriteTimeUtc -lt $finished.AddMinutes(-5) -or
        [DateTimeOffset]$evidenceFile.LastWriteTimeUtc -gt $generated.AddMinutes(5)) {
        throw 'Native evidence file timestamp is not bound to the acceptance window.'
    }

    $repositoryNames = @('workbench', 'codex', 'admin')
    Assert-ExactProperties -Value $evidence.repositories -Name 'repositories' -Expected $repositoryNames
    foreach ($name in $repositoryNames) {
        if (-not $RepositoryRoots.ContainsKey($name)) { throw "Repository root is missing: $name" }
        $commit = $evidence.repositories.$name
        if ($commit -isnot [string] -or $commit -cnotmatch '^[0-9a-f]{40}$') {
            throw "Native evidence repository commit is invalid: $name"
        }
        $actualCommit = (& git -C $RepositoryRoots[$name] rev-parse HEAD 2>$null).Trim()
        if ($LASTEXITCODE -ne 0 -or $actualCommit -cne $commit) {
            throw "Native evidence repository commit does not match HEAD: $name"
        }
        $dirty = @(& git -C $RepositoryRoots[$name] status --porcelain=v1 --untracked-files=all 2>$null)
        if ($LASTEXITCODE -ne 0 -or $dirty.Count -ne 0) {
            throw "Native evidence repository must be clean: $name"
        }
    }

    Assert-ExactProperties -Value $evidence.artifacts -Name 'artifacts' -Expected @(
        'installer', 'authenticode_report', 'build_provenance', 'installation_root'
    )
    foreach ($artifact in @('installer', 'authenticode_report', 'build_provenance')) {
        $null = Get-VerifiedFile $evidence.artifacts.$artifact "artifacts.$artifact"
    }
    if ($evidence.artifacts.installation_root -isnot [string] -or
        -not (Test-Path -LiteralPath $evidence.artifacts.installation_root -PathType Container)) {
        throw 'Native evidence installation root is invalid.'
    }
    $installationRoot = [IO.Path]::GetFullPath($evidence.artifacts.installation_root)
    $allowedRoots = @($ProgramFilesRoots | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | ForEach-Object {
        [IO.Path]::GetFullPath($_).TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
    })
    if (-not ($allowedRoots | Where-Object {
        $installationRoot.StartsWith($_, [StringComparison]::OrdinalIgnoreCase)
    })) {
        throw 'Native evidence application is not installed under Program Files.'
    }
    $provenanceVerifier = Join-Path $PSScriptRoot 'verify-model-usage-provenance.mjs'
    $provenanceOutput = @(& node $provenanceVerifier --evidence $resolved --workbench-commit $evidence.repositories.workbench `
        --codex-commit $evidence.repositories.codex
    )
    if ($LASTEXITCODE -ne 0) { throw 'Native installed build provenance verification failed.' }
    if ($provenanceOutput -notcontains 'MODEL_USAGE_BUILD_PROVENANCE_OK') {
        throw 'Native installed build provenance verifier did not attest success.'
    }

    $requiredSurfaces = @('payload', 'core_log', 'nginx_log', 'service_log', 'sqlite', 'audit', 'csv')
    if ($evidence.logs -isnot [array] -or $evidence.logs.Count -ne $requiredSurfaces.Count) {
        throw 'Native evidence must bind every privacy surface to one raw evidence file.'
    }
    $seenSurfaces = [Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach ($descriptor in $evidence.logs) {
        Assert-ExactProperties -Value $descriptor -Name 'logs[]' -Expected @(
            'surface', 'source', 'capture_id', 'event_count', 'record_count', 'path', 'sha256'
        )
        if ($descriptor.surface -isnot [string] -or $descriptor.surface -cnotin $requiredSurfaces -or
            -not $seenSurfaces.Add($descriptor.surface)) {
            throw 'Native evidence log surfaces are invalid or duplicated.'
        }
        $file = Get-VerifiedFile ([pscustomobject]@{ path = $descriptor.path; sha256 = $descriptor.sha256 }) "logs.$($descriptor.surface)"
        $written = [DateTimeOffset]$file.LastWriteTimeUtc
        if ($written -lt $started.AddMinutes(-5) -or $written -gt $finished.AddMinutes(5)) {
            throw "Native evidence log is outside the acceptance window: $($descriptor.surface)"
        }
        if (Test-PrivateBytes ([IO.File]::ReadAllBytes($file.FullName)) $Sentinels) {
            throw "Native privacy scan found a sentinel in $($descriptor.surface)."
        }
    }
    if (@($seenSurfaces).Count -ne $requiredSurfaces.Count) {
        throw 'Native evidence is missing a required privacy surface.'
    }
    $surfaceOutput = @(& node --no-warnings (Join-Path $PSScriptRoot 'verify-model-usage-surfaces.mjs') --evidence $resolved 2>&1)
    if ($LASTEXITCODE -ne 0) { throw 'Native usage surface evidence verification failed.' }
    if ($surfaceOutput -notcontains 'MODEL_USAGE_SURFACE_EVIDENCE_OK') {
        throw 'Native usage surface verifier did not attest success.'
    }

    Assert-ExactProperties -Value $evidence.summary -Name 'summary' -Expected @(
        'input_tokens', 'cached_input_tokens', 'uncached_input_tokens', 'output_tokens',
        'reasoning_output_tokens', 'total_tokens', 'turn_count'
    )
    $expectedSummary = [ordered]@{
        input_tokens = 150; cached_input_tokens = 40; uncached_input_tokens = 110
        output_tokens = 50; reasoning_output_tokens = 10; total_tokens = 200; turn_count = 2
    }
    foreach ($field in $expectedSummary.Keys) {
        Assert-JsonInteger $evidence.summary.$field "summary.$field" $expectedSummary[$field]
    }
    Assert-ExactProperties -Value $evidence.reroute -Name 'reroute' -Expected @('requested_model_id', 'effective_model_id')
    Assert-JsonString $evidence.reroute.requested_model_id 'reroute.requested_model_id' 'deepseek-chat'
    Assert-JsonString $evidence.reroute.effective_model_id 'reroute.effective_model_id' 'deepseek-reasoner'
    Assert-ExactProperties -Value $evidence.offline_restart -Name 'offline_restart' -Expected @('counted_once')
    Assert-JsonBoolean $evidence.offline_restart.counted_once 'offline_restart.counted_once'
    Assert-ExactProperties -Value $evidence.identity -Name 'identity' -Expected @(
        'device_revocation_rejected', 'logout_cleared', 'account_switch_isolated'
    )
    foreach ($field in @('device_revocation_rejected', 'logout_cleared', 'account_switch_isolated')) {
        Assert-JsonBoolean $evidence.identity.$field "identity.$field"
    }
    Assert-ExactProperties -Value $evidence.privacy_matches -Name 'privacy_matches' -Expected $requiredSurfaces
    foreach ($surface in $requiredSurfaces) {
        Assert-JsonInteger $evidence.privacy_matches.$surface "privacy_matches.$surface" 0
    }
    return $true
}

Export-ModuleMember -Function Test-ModelUsageNativeEvidence
