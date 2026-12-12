#Requires -Version 5.1

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "../../.."))
. (Join-Path $repoRoot "scripts/runtime/json-contract.ps1")

function Test-ExactJsonInteger([object]$Value, [long]$Expected) {
    return ($Value -is [int] -or $Value -is [long]) -and [long]$Value -eq $Expected
}

function Write-Utf8NoBom([string]$Path, [string]$Value) {
    $parent = Split-Path -Parent $Path
    if (-not [string]::IsNullOrWhiteSpace($parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    [IO.File]::WriteAllText($Path, $Value.Replace("`r`n", "`n"), [Text.UTF8Encoding]::new($false))
}

function Assert-CopiedCompatibilityRejected([string]$Name, [string]$Json) {
    $path = Join-Path ([IO.Path]::GetTempPath()) ("catalyst-compatibility-" + [Guid]::NewGuid().ToString("N") + ".json")
    try {
        Write-Utf8NoBom $path $Json
        try {
            Read-CatalystReleaseCompatibility $path | Out-Null
        } catch {
            if ($_.Exception.Message -cne "invalid release compatibility contract") { throw }
            return
        }
        throw "PowerShell compatibility loader accepted invalid copied contract: $Name"
    } finally {
        Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
    }
}

function New-RuntimeReleaseFixture {
    param(
        [string]$BundleFormatJson = "5",
        [string]$PrivateProtocolJson = "43",
        [switch]$OmitBundleFormat,
        [switch]$OmitPrivateProtocol
    )

    $root = Join-Path ([IO.Path]::GetTempPath()) ("catalyst-runtime-release-" + [Guid]::NewGuid().ToString("N"))
    $codexRevision = "b" * 40
    $schemaDigest = "a" * 64
    $protocol = [ordered]@{
        codexRevision = $codexRevision
        schemaDigest = $schemaDigest
    }
    if (-not $OmitPrivateProtocol) { $protocol.privateProtocolVersion = "__PRIVATE_PROTOCOL__" }
    $protocolJson = ($protocol | ConvertTo-Json -Depth 10)
    if (-not $OmitPrivateProtocol) {
        $protocolJson = $protocolJson.Replace('"__PRIVATE_PROTOCOL__"', $PrivateProtocolJson)
    }

    $fileContents = [ordered]@{
        "LICENSE-CODEX" = "license`n"
        "bin/catalyst-app-server" = "app-server`n"
        "provider-catalog.toml" = "version = 1`n"
        "protocol/manifest.json" = ($protocolJson + "`n")
        "runtime/runtime-manifest.json" = "{}`n"
        "runtime/node/bin/node" = "node`n"
        "runtime/node/lib/node_modules/npm/bin/npm-cli.js" = "npm`n"
        "runtime/node/lib/node_modules/npm/bin/npx-cli.js" = "npx`n"
        "runtime/node/lib/node_modules/corepack/dist/corepack.js" = "corepack`n"
        "runtime/pandoc/pandoc" = "pandoc`n"
        "runtime/python/bin/python3" = "python`n"
        "runtime/python/runtime.lock.json" = "{}`n"
        "runtime/python/requirements.lock.txt" = "requirements`n"
        "codex-package.json" = "{}`n"
        "codex-path/node" = "#!/bin/sh`n"
        "codex-path/npm" = "#!/bin/sh`n"
        "codex-path/npx" = "#!/bin/sh`n"
        "codex-path/corepack" = "#!/bin/sh`n"
        "codex-path/python" = "#!/bin/sh`n"
    }
    foreach ($relative in $fileContents.Keys) {
        Write-Utf8NoBom (Join-Path $root $relative) $fileContents[$relative]
    }
    $files = @(
        foreach ($relative in $fileContents.Keys) {
            $path = Join-Path $root $relative
            [ordered]@{
                path = $relative
                length = (Get-Item -LiteralPath $path).Length
                sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLowerInvariant()
            }
        }
    )
    $manifest = [ordered]@{
        schemaVersion = 1
        runtimeVersion = "0.1.0-test.1"
        platform = "darwin-arm64"
        createdAt = "2026-07-12T00:00:00Z"
        sourceCommit = "c" * 40
        codexRevision = $codexRevision
        protocolSchemaDigest = $schemaDigest
        files = $files
    }
    if (-not $OmitBundleFormat) { $manifest.privateSkillBundleFormat = "__BUNDLE_FORMAT__" }
    if (-not $OmitPrivateProtocol) { $manifest.privateProtocolVersion = "__PRIVATE_PROTOCOL__" }
    $manifestJson = $manifest | ConvertTo-Json -Depth 20
    if (-not $OmitBundleFormat) {
        $manifestJson = $manifestJson.Replace('"__BUNDLE_FORMAT__"', $BundleFormatJson)
    }
    if (-not $OmitPrivateProtocol) {
        $manifestJson = $manifestJson.Replace('"__PRIVATE_PROTOCOL__"', $PrivateProtocolJson)
    }
    Write-Utf8NoBom (Join-Path $root "runtime-manifest.json") ($manifestJson + "`n")
    Write-Utf8NoBom (Join-Path $root "runtime-manifest.sig") "{`"keyId`":`"unsigned-internal`",`"signature`":null}`n"
    return $root
}

function New-BundledRuntimeReleaseFixture {
    param([switch]$IncludeExternalComponent)

    $root = Join-Path ([IO.Path]::GetTempPath()) ("catalyst-bundled-runtime-" + [Guid]::NewGuid().ToString("N"))
    $codexRevision = "b" * 40
    $schemaDigest = "a" * 64
    $protocol = [ordered]@{
        codexRevision = $codexRevision
        catalystPackageVersion = "0.1.0"
        privateProtocolVersion = 43
        schemaDigest = $schemaDigest
    }
    $fileContents = [ordered]@{
        "LICENSE-CODEX" = "license`n"
        "bin/catalyst-app-server" = "app-server`n"
        "provider-catalog.toml" = "version = 1`n"
        "codex-package.json" = "{}`n"
        "protocol/manifest.json" = (($protocol | ConvertTo-Json -Depth 10) + "`n")
        "public-skills/example/SKILL.md" = "# Example`n"
    }
    if ($IncludeExternalComponent) {
        $fileContents["runtime/python/bin/python3"] = "python`n"
    }
    foreach ($relative in $fileContents.Keys) {
        Write-Utf8NoBom (Join-Path $root $relative) $fileContents[$relative]
    }
    $relativePaths = [string[]]@($fileContents.Keys)
    [Array]::Sort($relativePaths, [StringComparer]::Ordinal)
    $files = @(
        foreach ($relative in $relativePaths) {
            $path = Join-Path $root $relative
            [ordered]@{
                path = $relative
                length = (Get-Item -LiteralPath $path).Length
                sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLowerInvariant()
            }
        }
    )
    $manifest = [ordered]@{
        schemaVersion = 1
        artifactClass = "desktop-bundled-runtime"
        platform = "darwin-arm64"
        sourceCommit = "c" * 40
        codexRevision = $codexRevision
        catalystPackageVersion = "0.1.0"
        privateProtocolVersion = 43
        protocolSchemaDigest = $schemaDigest
        files = $files
    }
    Write-Utf8NoBom `
        (Join-Path $root "bundled-runtime-manifest.json") `
        (($manifest | ConvertTo-Json -Depth 20) + "`n")
    return $root
}

function Assert-RuntimeFixtureRejected {
    param(
        [string]$Name,
        [string]$BundleFormatJson = "5",
        [string]$PrivateProtocolJson = "42",
        [switch]$OmitBundleFormat,
        [switch]$OmitPrivateProtocol
    )

    $root = New-RuntimeReleaseFixture `
        -BundleFormatJson $BundleFormatJson `
        -PrivateProtocolJson $PrivateProtocolJson `
        -OmitBundleFormat:$OmitBundleFormat `
        -OmitPrivateProtocol:$OmitPrivateProtocol
    try {
        try {
            & $windowsVerifier -ReleaseRoot $root -Platform darwin-arm64 -AllowUnsignedInternal | Out-Null
        } catch {
            if ($_.Exception.Message -cne "unsupported Runtime Release manifest") { throw }
            return
        }
        throw "PowerShell Runtime verifier accepted invalid JSON contract value: $Name"
    } finally {
        Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
    }
}

$compatibilityPath = Join-Path $repoRoot "scripts/runtime/release-compatibility.json"
if (-not (Test-Path -LiteralPath $compatibilityPath -PathType Leaf)) {
    throw "Runtime Release compatibility contract is missing"
}
$compatibility = Get-Content -LiteralPath $compatibilityPath -Raw | ConvertFrom-Json
if (-not (Test-ExactJsonInteger $compatibility.privateSkillBundleFormat 5) -or
    -not (Test-ExactJsonInteger $compatibility.runtimePrivateProtocolVersion 43) -or
    -not (Test-ExactJsonInteger $compatibility.minimumSkillPrivateProtocolVersion 40) -or
    -not (Test-ExactJsonInteger $compatibility.maximumSkillPrivateProtocolVersion 43)) {
    throw "Runtime Release compatibility contract must require Runtime protocol 43 and Skill protocols 40-43"
}
$copiedCompatibility = Join-Path ([IO.Path]::GetTempPath()) ("catalyst-compatibility-" + [Guid]::NewGuid().ToString("N") + ".json")
try {
    Write-Utf8NoBom $copiedCompatibility "{`"privateSkillBundleFormat`":5,`"runtimePrivateProtocolVersion`":43,`"minimumSkillPrivateProtocolVersion`":40,`"maximumSkillPrivateProtocolVersion`":43}`n"
    $copied = Read-CatalystReleaseCompatibility $copiedCompatibility
    if (-not (Test-ExactJsonInteger $copied.runtimePrivateProtocolVersion 43) -or
        -not (Test-ExactJsonInteger $copied.minimumSkillPrivateProtocolVersion 40) -or
        -not (Test-ExactJsonInteger $copied.maximumSkillPrivateProtocolVersion 43)) {
        throw "PowerShell compatibility loader returned the wrong protocol contract"
    }
} finally {
    Remove-Item -LiteralPath $copiedCompatibility -Force -ErrorAction SilentlyContinue
}
foreach ($case in @(
    @{ Name = "old protocol property"; Json = "{`"privateSkillBundleFormat`":5,`"privateProtocolVersion`":41}`n" },
    @{ Name = "extra property"; Json = "{`"privateSkillBundleFormat`":5,`"runtimePrivateProtocolVersion`":43,`"minimumSkillPrivateProtocolVersion`":40,`"maximumSkillPrivateProtocolVersion`":43,`"extra`":true}`n" },
    @{ Name = "duplicate runtime protocol"; Json = "{`"privateSkillBundleFormat`":5,`"runtimePrivateProtocolVersion`":43,`"runtimePrivateProtocolVersion`":43,`"minimumSkillPrivateProtocolVersion`":40,`"maximumSkillPrivateProtocolVersion`":43}`n" },
    @{ Name = "string runtime protocol"; Json = "{`"privateSkillBundleFormat`":5,`"runtimePrivateProtocolVersion`":`"43`",`"minimumSkillPrivateProtocolVersion`":40,`"maximumSkillPrivateProtocolVersion`":43}`n" },
    @{ Name = "floating skill minimum"; Json = "{`"privateSkillBundleFormat`":5,`"runtimePrivateProtocolVersion`":43,`"minimumSkillPrivateProtocolVersion`":40.0,`"maximumSkillPrivateProtocolVersion`":43}`n" },
    @{ Name = "reversed skill range"; Json = "{`"privateSkillBundleFormat`":5,`"runtimePrivateProtocolVersion`":43,`"minimumSkillPrivateProtocolVersion`":43,`"maximumSkillPrivateProtocolVersion`":42}`n" },
    @{ Name = "narrow skill range"; Json = "{`"privateSkillBundleFormat`":5,`"runtimePrivateProtocolVersion`":42,`"minimumSkillPrivateProtocolVersion`":42,`"maximumSkillPrivateProtocolVersion`":43}`n" }
)) {
    Assert-CopiedCompatibilityRejected @case
}
$requiredScripts = @(
    "packaging/python/python-runtime.lock.json",
    "packaging/windows/Catalyst.Profile.ps1",
    "packaging/windows/powershell-runtime.lock.json",
    "scripts/runtime/build-runtime-release.ps1",
    "scripts/runtime/build-runtime-release.sh",
    "scripts/runtime/json-contract.ps1",
    "scripts/runtime/release-compatibility.sh",
    "scripts/runtime/sign-runtime-manifest.mjs",
    "scripts/runtime/validate-release-compatibility.mjs",
    "scripts/runtime/verify-runtime-manifest-signature.mjs",
    "scripts/runtime/windows-release-contract.ps1",
    "scripts/runtime/windows-profile-smoke.ps1",
    "scripts/runtime/verify-runtime-release.ps1",
    "scripts/runtime/verify-runtime-release.sh",
    "scripts/runtime/prepare-python-runtime.mjs",
    "scripts/runtime/prepare-python-runtime.ps1",
    "scripts/runtime/prepare-python-runtime.sh",
    "scripts/windows/powershell-runtime.psm1",
    "scripts/windows/prepare-powershell-runtime.ps1"
)
foreach ($relative in $requiredScripts) {
    $path = Join-Path $repoRoot $relative
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
        throw "Runtime Release tooling is missing: $relative"
    }
}

$powerShellProfilePath = Join-Path $repoRoot "packaging/windows/Catalyst.Profile.ps1"
$powerShellProfile = Get-Content -LiteralPath $powerShellProfilePath -Raw
foreach ($contract in @(
    "[Console]::InputEncoding",
    "[Console]::OutputEncoding",
    '$global:OutputEncoding',
    '$global:PSDefaultParameterValues["*:Encoding"] = "utf8"',
    '$env:PYTHONUTF8 = "1"',
    '$env:PYTHONIOENCODING = "utf-8"',
    '$PSStyle.OutputRendering = "PlainText"'
)) {
    if (-not $powerShellProfile.Contains($contract)) {
        throw "Catalyst PowerShell profile is missing contract: $contract"
    }
}

$profileSmokePath = Join-Path $repoRoot "scripts/runtime/windows-profile-smoke.ps1"
$pwshPath = [string](Get-Command pwsh -CommandType Application -ErrorAction Stop | Select-Object -First 1 -ExpandProperty Source)
$pythonPath = [string](Get-Command python -CommandType Application -ErrorAction Stop | Select-Object -First 1 -ExpandProperty Source)
& $profileSmokePath `
    -PowerShellExecutable $pwshPath `
    -ProfilePath $powerShellProfilePath `
    -PythonExecutable $pythonPath | Out-Null
if (-not $?) { throw "Catalyst PowerShell profile source smoke failed" }

$powerShellLockPath = Join-Path $repoRoot "packaging/windows/powershell-runtime.lock.json"
$powerShellModulePath = Join-Path $repoRoot "scripts/windows/powershell-runtime.psm1"
Import-Module $powerShellModulePath -Force -DisableNameChecking
$powerShellLock = Read-CatalystPowerShellRuntimeLock $powerShellLockPath
if (
    $powerShellLock.schemaVersion -ne 1 -or
    $powerShellLock.version -cne "7.6.4" -or
    $powerShellLock.asset.name -cne "PowerShell-7.6.4-win-x64.zip" -or
    $powerShellLock.asset.url -cne "https://github.com/PowerShell/PowerShell/releases/download/v7.6.4/PowerShell-7.6.4-win-x64.zip" -or
    $powerShellLock.asset.length -ne 116979293 -or
    $powerShellLock.asset.sha256 -cne "80832551c52809301e6071c8bac977beb5a2f1ec953eb4db9f94deb953333793" -or
    $powerShellLock.executable -cne "pwsh.exe" -or
    $powerShellLock.publisher -cne "Microsoft Corporation"
) {
    throw "Windows PowerShell Runtime lock is not the reviewed 7.6.4 identity"
}

$invalidPowerShellLockPath = Join-Path ([IO.Path]::GetTempPath()) ("catalyst-invalid-powershell-lock-" + [Guid]::NewGuid().ToString("N") + ".json")
try {
    [IO.File]::WriteAllText(
        $invalidPowerShellLockPath,
        '{"schemaVersion":1,"version":"7.6.4","asset":{"name":"PowerShell-7.6.4-win-x64.zip","url":"https://example.invalid/powershell.zip","length":1,"sha256":"80832551c52809301e6071c8bac977beb5a2f1ec953eb4db9f94deb953333793"},"executable":"pwsh.exe","publisher":"Microsoft Corporation"}',
        [Text.UTF8Encoding]::new($false)
    )
    try {
        Read-CatalystPowerShellRuntimeLock $invalidPowerShellLockPath | Out-Null
        throw "PowerShell Runtime lock accepted an unreviewed download origin"
    } catch {
        if ($_.Exception.Message -notmatch "lock identity is invalid") { throw }
    }
} finally {
    Remove-Item -LiteralPath $invalidPowerShellLockPath -Force -ErrorAction SilentlyContinue
}

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem
function Write-TestZip([string]$Path, [hashtable]$Entries) {
    $stream = [IO.File]::Open($Path, [IO.FileMode]::CreateNew, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    try {
        $archive = [IO.Compression.ZipArchive]::new($stream, [IO.Compression.ZipArchiveMode]::Create, $false)
        try {
            foreach ($relative in $Entries.Keys) {
                $entry = $archive.CreateEntry($relative)
                $writer = [IO.StreamWriter]::new($entry.Open(), [Text.UTF8Encoding]::new($false))
                try { $writer.Write([string]$Entries[$relative]) } finally { $writer.Dispose() }
            }
        } finally { $archive.Dispose() }
    } finally { $stream.Dispose() }
}

$powerShellFixtureRoot = Join-Path ([IO.Path]::GetTempPath()) ("catalyst-powershell-runtime-" + [Guid]::NewGuid().ToString("N"))
try {
    New-Item -ItemType Directory -Path $powerShellFixtureRoot | Out-Null
    $validZip = Join-Path $powerShellFixtureRoot "valid.zip"
    $validOutput = Join-Path $powerShellFixtureRoot "valid-output"
    Write-TestZip $validZip @{ "pwsh.exe" = "fixture"; "LICENSE.txt" = "license" }
    Expand-CatalystPowerShellArchive -ArchivePath $validZip -Destination $validOutput
    if (-not (Test-Path -LiteralPath (Join-Path $validOutput "pwsh.exe") -PathType Leaf)) {
        throw "PowerShell Runtime extraction lost pwsh.exe"
    }

    $unsafeZip = Join-Path $powerShellFixtureRoot "unsafe.zip"
    $unsafeOutput = Join-Path $powerShellFixtureRoot "unsafe-output"
    $escaped = Join-Path $powerShellFixtureRoot "escaped.txt"
    Write-TestZip $unsafeZip @{ "../escaped.txt" = "forbidden" }
    try {
        Expand-CatalystPowerShellArchive -ArchivePath $unsafeZip -Destination $unsafeOutput
        throw "PowerShell Runtime extraction accepted a traversal entry"
    } catch {
        if ($_.Exception.Message -notmatch "unsafe PowerShell Runtime archive path") { throw }
    }
    if (Test-Path -LiteralPath $escaped) {
        throw "PowerShell Runtime traversal entry escaped staging"
    }

    $corruptCache = Join-Path $powerShellFixtureRoot "corrupt-cache"
    New-Item -ItemType Directory -Path $corruptCache | Out-Null
    [IO.File]::WriteAllText(
        (Join-Path $corruptCache ([string]$powerShellLock.asset.name)),
        "not the reviewed archive",
        [Text.UTF8Encoding]::new($false)
    )
    try {
        Get-CatalystVerifiedPowerShellArchive -Lock $powerShellLock -CacheDir $corruptCache | Out-Null
        throw "PowerShell Runtime accepted a corrupt cached archive"
    } catch {
        if ($_.Exception.Message -notmatch "archive integrity mismatch") { throw }
    }

    $missingRuntime = Join-Path $powerShellFixtureRoot "missing-runtime"
    New-Item -ItemType Directory -Path $missingRuntime | Out-Null
    try {
        Assert-CatalystPowerShellRuntime -Root $missingRuntime -Lock $powerShellLock
        throw "PowerShell Runtime accepted a missing pwsh.exe"
    } catch {
        if ($_.Exception.Message -notmatch "executable is missing") { throw }
    }
} finally {
    Remove-Item -LiteralPath $powerShellFixtureRoot -Recurse -Force -ErrorAction SilentlyContinue
}

$installedPwsh = (Get-Command pwsh -ErrorAction Stop).Source
Assert-CatalystPowerShellRuntime `
    -Root (Split-Path -Parent $installedPwsh) `
    -Lock $powerShellLock `
    -RequireAuthenticode

$documentRuntimeScript = Join-Path $repoRoot "scripts/windows/prepare-document-runtime.ps1"
$parseTokens = $null
$parseErrors = $null
$documentRuntimeAst = [Management.Automation.Language.Parser]::ParseFile(
    $documentRuntimeScript,
    [ref]$parseTokens,
    [ref]$parseErrors
)
if ($parseErrors.Count -ne 0) {
    throw "Document Runtime preparation script failed to parse"
}
& {
    param($RuntimeAst)

    foreach ($functionName in @("Get-LowerSha256", "Get-VerifiedDownload")) {
        $definition = $RuntimeAst.Find({
            param($node)
            $node -is [Management.Automation.Language.FunctionDefinitionAst] -and
                $node.Name -ceq $functionName
        }, $true)
        if ($null -eq $definition) {
            throw "Document Runtime preparation script is missing $functionName"
        }
        Invoke-Expression $definition.Extent.Text
    }

    $downloadState = $null
    function Invoke-WebRequest {
        param(
            [switch]$UseBasicParsing,
            [string]$Uri,
            [string]$OutFile
        )
        if (Test-Path -LiteralPath $OutFile) {
            throw "download retry reused an interrupted response"
        }
        $downloadState.Attempts += 1
        if ($downloadState.Behavior -ceq "recover" -and $downloadState.Attempts -ge 3) {
            [IO.File]::WriteAllText($OutFile, "complete", [Text.UTF8Encoding]::new($false))
            return
        }
        $contents = if ($downloadState.Behavior -ceq "wrong-hash") { "corrupt" } else { "partial" }
        [IO.File]::WriteAllText($OutFile, $contents, [Text.UTF8Encoding]::new($false))
        if ($downloadState.Behavior -cne "wrong-hash") {
            throw [IO.IOException]::new("Received an unexpected EOF from the transport stream.")
        }
    }
    function Start-Sleep {
        param([int]$Seconds)
        [void]$downloadState.Delays.Add($Seconds)
    }
    function New-DownloadState {
        param([string]$Behavior)
        return [pscustomobject]@{
            Attempts = 0
            Behavior = $Behavior
            Delays = [Collections.ArrayList]::new()
        }
    }
    function Assert-RetryContract {
        param([string]$Description)
        if ($downloadState.Attempts -ne 3) {
            throw "$Description did not stop after three attempts"
        }
        if (($downloadState.Delays -join ",") -cne "1,2") {
            throw "$Description did not use bounded exponential retry delays"
        }
    }
    function Invoke-ExpectedDownloadFailure {
        param(
            [string]$ExpectedSha256,
            [string]$DestinationPath
        )
        try {
            Get-VerifiedDownload `
                -Url "https://downloads.invalid/artifact.bin" `
                -ExpectedSha256 $ExpectedSha256 `
                -DestinationPath $DestinationPath
        } catch {
            return $_.Exception.Message
        }
        throw "Verified download accepted an invalid response"
    }
    function Assert-NoDownloadOutput {
        param(
            [string]$Description,
            [string]$DestinationPath,
            [string]$Root
        )
        if (Test-Path -LiteralPath $DestinationPath) {
            throw "$Description created a cache entry"
        }
        if (@(Get-ChildItem -LiteralPath $Root -Filter "*.download").Count -ne 0) {
            throw "$Description retained a temporary response"
        }
    }

    $downloadRoot = Join-Path ([IO.Path]::GetTempPath()) ("catalyst-download-retry-" + [Guid]::NewGuid().ToString("N"))
    try {
        New-Item -ItemType Directory -Path $downloadRoot | Out-Null
        $expectedFixture = Join-Path $downloadRoot "expected.bin"
        [IO.File]::WriteAllText($expectedFixture, "complete", [Text.UTF8Encoding]::new($false))
        $expectedHash = Get-LowerSha256 -Path $expectedFixture
        Remove-Item -LiteralPath $expectedFixture -Force

        $downloadState = New-DownloadState -Behavior "recover"
        $recoveredDestination = Join-Path $downloadRoot "recovered.bin"
        Get-VerifiedDownload `
            -Url "https://downloads.invalid/artifact.bin" `
            -ExpectedSha256 $expectedHash `
            -DestinationPath $recoveredDestination
        Assert-RetryContract -Description "Interrupted verified download"
        if ([IO.File]::ReadAllText($recoveredDestination) -cne "complete") {
            throw "Verified download retained an interrupted response"
        }
        Assert-NoDownloadOutput `
            -Description "Recovered verified download" `
            -DestinationPath (Join-Path $downloadRoot "missing.bin") `
            -Root $downloadRoot

        $downloadState = New-DownloadState -Behavior "fail"
        $failedDestination = Join-Path $downloadRoot "failed.bin"
        $failure = Invoke-ExpectedDownloadFailure `
            -ExpectedSha256 $expectedHash `
            -DestinationPath $failedDestination
        if ($failure -notmatch "unexpected EOF") {
            throw "Verified download did not preserve the final transport error: $failure"
        }
        Assert-RetryContract -Description "Failed verified download"
        Assert-NoDownloadOutput `
            -Description "Failed verified download" `
            -DestinationPath $failedDestination `
            -Root $downloadRoot

        $downloadState = New-DownloadState -Behavior "wrong-hash"
        $corruptDestination = Join-Path $downloadRoot "corrupt.bin"
        $failure = Invoke-ExpectedDownloadFailure `
            -ExpectedSha256 $expectedHash `
            -DestinationPath $corruptDestination
        if ($failure -notmatch "download hash mismatch") {
            throw "Verified download did not reject a hash mismatch: $failure"
        }
        Assert-RetryContract -Description "Corrupt verified download"
        Assert-NoDownloadOutput `
            -Description "Corrupt verified download" `
            -DestinationPath $corruptDestination `
            -Root $downloadRoot
    } finally {
        Remove-Item -LiteralPath $downloadRoot -Recurse -Force -ErrorAction SilentlyContinue
    }
} $documentRuntimeAst

. (Join-Path $repoRoot "scripts/runtime/windows-release-contract.ps1")

$gitRoot = Join-Path ([IO.Path]::GetTempPath()) ("catalyst-runtime-git-" + [Guid]::NewGuid().ToString("N"))
try {
    New-Item -ItemType Directory -Path $gitRoot | Out-Null
    & git -C $gitRoot init --quiet
    & git -C $gitRoot config user.email "runtime-test@catalyst.invalid"
    & git -C $gitRoot config user.name "Catalyst Runtime Test"
    Set-Content -LiteralPath (Join-Path $gitRoot "source.txt") -Value "clean"
    & git -C $gitRoot add source.txt
    & git -C $gitRoot commit --quiet -m "fixture"
    Assert-CatalystReleaseSourceClean $gitRoot
    Set-Content -LiteralPath (Join-Path $gitRoot "source.txt") -Value "dirty"
    try {
        Assert-CatalystReleaseSourceClean $gitRoot
        throw "Runtime Release source gate accepted a dirty worktree"
    } catch {
        if ($_.Exception.Message -notmatch "worktree is not clean") { throw }
    }
} finally {
    Remove-Item -LiteralPath $gitRoot -Recurse -Force -ErrorAction SilentlyContinue
}

function Write-TestPe([string]$Path, [UInt16]$Machine) {
    $parent = Split-Path -Parent $Path
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
    $bytes = [byte[]]::new(128)
    $bytes[0] = 0x4d
    $bytes[1] = 0x5a
    [BitConverter]::GetBytes([UInt32]64).CopyTo($bytes, 0x3c)
    $bytes[64] = 0x50
    $bytes[65] = 0x45
    [BitConverter]::GetBytes($Machine).CopyTo($bytes, 68)
    [IO.File]::WriteAllBytes($Path, $bytes)
}

$peRoot = Join-Path ([IO.Path]::GetTempPath()) ("catalyst-runtime-pe-" + [Guid]::NewGuid().ToString("N"))
try {
    $x64Exe = Join-Path $peRoot "bin/app.exe"
    $x64Dll = Join-Path $peRoot "runtime/native.node"
    $x86Exe = Join-Path $peRoot "bin/wrong.exe"
    Write-TestPe $x64Exe 0x8664
    Write-TestPe $x64Dll 0x8664
    Write-TestPe $x86Exe 0x014c
    if (-not (Test-CatalystPeX64 $x64Exe) -or -not (Test-CatalystPeX64 $x64Dll)) {
        throw "Windows Runtime PE verifier rejected x64 fixtures"
    }
    if (Test-CatalystPeX64 $x86Exe) {
        throw "Windows Runtime PE verifier accepted x86 fixture"
    }
} finally {
    Remove-Item -LiteralPath $peRoot -Recurse -Force -ErrorAction SilentlyContinue
}

$filesystemRoot = Join-Path ([IO.Path]::GetTempPath()) ("catalyst-runtime-filesystem-" + [Guid]::NewGuid().ToString("N"))
try {
    Write-TestPe (Join-Path $filesystemRoot "bin/app.exe") 0x8664
    Write-TestPe (Join-Path $filesystemRoot "lib/native.dll") 0x8664
    Assert-CatalystWindowsReleaseFilesystem $filesystemRoot

    Set-Content -LiteralPath (Join-Path $filesystemRoot "bin/app.exe:secret") -Value "forbidden"
    try {
        Assert-CatalystWindowsReleaseFilesystem $filesystemRoot
        throw "Windows Runtime verifier accepted an alternate data stream"
    } catch {
        if ($_.Exception.Message -notmatch "alternate data stream") { throw }
    }
    Remove-Item -LiteralPath (Join-Path $filesystemRoot "bin/app.exe") -Stream secret -Force

    Write-TestPe (Join-Path $filesystemRoot "lib/wrong.dll") 0x014c
    try {
        Assert-CatalystWindowsReleaseFilesystem $filesystemRoot
        throw "Windows Runtime verifier accepted a non-x64 PE"
    } catch {
        if ($_.Exception.Message -notmatch "PE x64") { throw }
    }
    Remove-Item -LiteralPath (Join-Path $filesystemRoot "lib/wrong.dll") -Force

    $junctionTarget = Join-Path ([IO.Path]::GetTempPath()) ("catalyst-runtime-junction-target-" + [Guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $junctionTarget | Out-Null
    New-Item -ItemType Junction -Path (Join-Path $filesystemRoot "junction") -Target $junctionTarget | Out-Null
    try {
        Assert-CatalystWindowsReleaseFilesystem $filesystemRoot
        throw "Windows Runtime verifier accepted a reparse point"
    } catch {
        if ($_.Exception.Message -notmatch "reparse point") { throw }
    } finally {
        Remove-Item -LiteralPath $junctionTarget -Recurse -Force -ErrorAction SilentlyContinue
    }
} finally {
    Remove-Item -LiteralPath $filesystemRoot -Recurse -Force -ErrorAction SilentlyContinue
}

$longPathRoot = Join-Path ([IO.Path]::GetTempPath()) ("catalyst-runtime-longpath-" + [Guid]::NewGuid().ToString("N"))
try {
    $longPathDirectory = $longPathRoot
    while ($longPathDirectory.Length -lt 275) {
        $longPathDirectory = Join-Path $longPathDirectory "powershell-module-segment"
    }
    [IO.Directory]::CreateDirectory($longPathDirectory) | Out-Null
    [IO.File]::WriteAllText(
        (Join-Path $longPathDirectory "module.txt"),
        "PowerShell Runtime long-path fixture",
        [Text.UTF8Encoding]::new($false)
    )
    Assert-CatalystWindowsReleaseFilesystem $longPathRoot
} finally {
    if ([IO.Directory]::Exists($longPathRoot)) {
        [IO.Directory]::Delete($longPathRoot, $true)
    }
}

$windowsBuilder = Join-Path $repoRoot "scripts/runtime/build-runtime-release.ps1"
$dryRun = @(
    & $windowsBuilder `
        -Platform windows-x64 `
        -Version 0.1.0-dev.1 `
        -Output (Join-Path $repoRoot "target/runtime-release-contract") `
        -DryRun
)
if (-not $?) { throw "Windows Runtime Release dry-run failed" }
$dryRunText = $dryRun -join "`n"
foreach ($contract in @(
    "cargo build --locked --release -p catalyst-app-server -p codex-windows-sandbox --bins",
    "catalyst-app-server.exe",
    "codex-command-runner.exe",
    "codex-windows-sandbox-setup.exe",
    "runtime/node/node.exe",
    "codex-package.json",
    "runtime/powershell/7/pwsh.exe",
    "runtime/powershell/7/Catalyst.Profile.ps1",
    "runtime/powershell/runtime.lock.json",
    "runtime/python/python.exe",
    "runtime/python/runtime.lock.json",
    "runtime/python/requirements.lock.txt",
    "protocol/manifest.json",
    "runtime-manifest.json",
    "runtime-manifest.sig"
)) {
    if (-not $dryRunText.Contains($contract)) {
        throw "Windows Runtime Release dry-run is missing contract: $contract"
    }
}
foreach ($forbiddenLauncher in @(
    "codex-path/node.cmd",
    "codex-path/npm.cmd",
    "codex-path/npx.cmd",
    "codex-path/corepack.cmd",
    "codex-path/python.cmd",
    "codex-path/pwsh.cmd"
)) {
    if ($dryRunText.Contains($forbiddenLauncher)) {
        throw "Windows Runtime Release must expose real executables through PATH, not a batch launcher: $forbiddenLauncher"
    }
}
foreach ($forbidden in @("private-skills.bundle", "skill-keys", "CATALYST_PRIVATE_SKILLS_BUNDLE")) {
    if ($dryRunText.Contains($forbidden)) {
        throw "Runtime Release must not contain private Skill material: $forbidden"
    }
}

$bundledDryRun = @(
    & $windowsBuilder `
        -Platform windows-x64 `
        -Version 0.1.0-dev.1 `
        -Output (Join-Path $repoRoot "target/bundled-runtime-contract") `
        -BundledOnly `
        -DryRun
)
if (-not $?) { throw "Windows bundled Runtime dry-run failed" }
$bundledDryRunText = $bundledDryRun -join "`n"
foreach ($contract in @(
    "cargo build --locked --release -p catalyst-app-server -p codex-windows-sandbox --bins",
    "bin/catalyst-app-server.exe",
    "provider-catalog.toml",
    "bin/codex-command-runner.exe",
    "bin/codex-windows-sandbox-setup.exe",
    "LICENSE-CODEX",
    "codex-package.json",
    "public-skills/**",
    "protocol/**",
    "bundled-runtime-manifest.json"
)) {
    if (-not $bundledDryRunText.Contains($contract)) {
        throw "Windows bundled Runtime dry-run is missing contract: $contract"
    }
}
foreach ($forbidden in @(
    "runtime/node",
    "runtime/pandoc",
    "runtime/officecli",
    "runtime/powershell",
    "runtime/python",
    "funasr/",
    "runtime-manifest.json",
    "runtime-manifest.sig"
)) {
    $containsForbidden = if ($forbidden.EndsWith("/")) {
        @($bundledDryRun | Where-Object { $_.StartsWith($forbidden, [StringComparison]::Ordinal) }).Count -gt 0
    } elseif ($forbidden.StartsWith("runtime/")) {
        @($bundledDryRun | Where-Object { $_.StartsWith($forbidden, [StringComparison]::Ordinal) }).Count -gt 0
    } else {
        $bundledDryRun -contains $forbidden
    }
    if ($containsForbidden) {
        throw "Windows bundled Runtime dry-run contains external or legacy asset: $forbidden"
    }
}

$desktopBundledDryRun = @(
    & $windowsBuilder `
        -Platform windows-x64 `
        -Version 0.1.0-dev.1 `
        -Output (Join-Path $repoRoot "target/desktop-bundled-runtime-contract") `
        -DesktopBundled `
        -DryRun
)
if (-not $?) { throw "Windows desktop-bundled Runtime dry-run failed" }
$desktopBundledDryRunText = $desktopBundledDryRun -join "`n"
foreach ($contract in @(
    "bin/catalyst-app-server.exe",
    "provider-catalog.toml",
    "runtime/node/node.exe",
    "runtime/pandoc/pandoc.exe",
    "runtime/powershell/7/pwsh.exe",
    "runtime/python/python.exe",
    "bundled-runtime-manifest.json"
)) {
    if (-not $desktopBundledDryRunText.Contains($contract)) {
        throw "Windows desktop-bundled Runtime dry-run is missing contract: $contract"
    }
}
foreach ($forbidden in @("runtime-manifest.json", "runtime-manifest.sig")) {
    if ($desktopBundledDryRun -contains $forbidden) {
        throw "Windows desktop-bundled Runtime must not emit inner signature metadata: $forbidden"
    }
}

$macBuilder = Get-Content -LiteralPath (Join-Path $repoRoot "scripts/runtime/build-runtime-release.sh") -Raw
foreach ($contract in @(
    "darwin-arm64",
    "darwin-x64",
    "uname -m",
    "prepare-document-runtime.sh",
    "prepare-python-runtime.sh",
    "codex-path/python",
    "codesign --verify",
    "stapler validate"
)) {
if (-not $macBuilder.Contains($contract)) {
        throw "macOS Runtime Release builder is missing contract: $contract"
    }
}
if ($macBuilder.Contains("codex-path/officecli")) {
    throw "macOS Runtime Release builder must not expose retired OfficeCLI"
}

foreach ($relative in @(
    "scripts/runtime/build-runtime-release.ps1",
    "scripts/runtime/build-runtime-release.sh",
    "scripts/runtime/verify-runtime-release.ps1",
    "scripts/runtime/verify-runtime-release.sh"
)) {
    $body = Get-Content -LiteralPath (Join-Path $repoRoot $relative) -Raw
    if (-not $body.Contains("release-compatibility.json")) {
        throw "Runtime Release script does not load the shared compatibility contract: $relative"
    }
}

$windowsVerifier = Get-Content -LiteralPath (Join-Path $repoRoot "scripts/runtime/verify-runtime-release.ps1") -Raw
$shellVerifier = Get-Content -LiteralPath (Join-Path $repoRoot "scripts/runtime/verify-runtime-release.sh") -Raw
if (-not $windowsVerifier.Contains("Windows codex-path must not contain batch launchers")) {
    throw "Windows Runtime verifier must reject codex-path batch launchers"
}
if (-not $windowsVerifier.Contains("windows-profile-smoke.ps1")) {
    throw "Windows Runtime verifier must execute the packaged Catalyst PowerShell profile"
}
$profileSmokeIndex = $windowsVerifier.IndexOf("windows-profile-smoke.ps1", [StringComparison]::Ordinal)
$signatureVerificationIndex = $windowsVerifier.IndexOf("verify-runtime-manifest-signature.mjs", [StringComparison]::Ordinal)
if ($signatureVerificationIndex -lt 0 -or $profileSmokeIndex -lt $signatureVerificationIndex) {
    throw "Windows Runtime verifier must authenticate the release before executing its profile"
}
foreach ($forbidden in @("private-skills.bundle", "skill-keys", "private key")) {
    if (-not $windowsVerifier.Contains($forbidden) -or -not $shellVerifier.Contains($forbidden)) {
        throw "Runtime verifiers must reject forbidden asset: $forbidden"
    }
}

$windowsVerifier = Join-Path $repoRoot "scripts/runtime/verify-runtime-release.ps1"
$validBundledFixture = New-BundledRuntimeReleaseFixture
try {
    & $windowsVerifier `
        -ReleaseRoot $validBundledFixture `
        -Platform darwin-arm64 `
        -BundledOnly | Out-Null
    if (-not $?) { throw "PowerShell Runtime verifier rejected a valid bundled Runtime" }
} finally {
    Remove-Item -LiteralPath $validBundledFixture -Recurse -Force -ErrorAction SilentlyContinue
}

$externalBundledFixture = New-BundledRuntimeReleaseFixture -IncludeExternalComponent
try {
    try {
        & $windowsVerifier `
            -ReleaseRoot $externalBundledFixture `
            -Platform darwin-arm64 `
            -BundledOnly | Out-Null
        throw "PowerShell Runtime verifier accepted an external component in bundled mode"
    } catch {
        if ($_.Exception.Message -notmatch "external Runtime component is forbidden") { throw }
    }
} finally {
    Remove-Item -LiteralPath $externalBundledFixture -Recurse -Force -ErrorAction SilentlyContinue
}

$validFixture = New-RuntimeReleaseFixture
try {
    & $windowsVerifier -ReleaseRoot $validFixture -Platform darwin-arm64 -AllowUnsignedInternal | Out-Null
    if (-not $?) { throw "PowerShell Runtime verifier rejected valid numeric compatibility values" }
} finally {
    Remove-Item -LiteralPath $validFixture -Recurse -Force -ErrorAction SilentlyContinue
}
foreach ($case in @(
    @{ Name = "wrong numeric bundle format"; BundleFormatJson = "4" },
    @{ Name = "string bundle format"; BundleFormatJson = '"5"' },
    @{ Name = "floating bundle format"; BundleFormatJson = "5.0" },
    @{ Name = "boolean bundle format"; BundleFormatJson = "true" },
    @{ Name = "null bundle format"; BundleFormatJson = "null" },
    @{ Name = "missing bundle format"; OmitBundleFormat = $true },
    @{ Name = "wrong numeric private protocol"; PrivateProtocolJson = "42" },
    @{ Name = "string private protocol"; PrivateProtocolJson = '"43"' },
    @{ Name = "floating private protocol"; PrivateProtocolJson = "43.0" },
    @{ Name = "boolean private protocol"; PrivateProtocolJson = "true" },
    @{ Name = "null private protocol"; PrivateProtocolJson = "null" },
    @{ Name = "missing private protocol"; OmitPrivateProtocol = $true }
)) {
    Assert-RuntimeFixtureRejected @case
}

Write-Output "runtime-release: ok"
