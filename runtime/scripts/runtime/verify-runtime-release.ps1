#Requires -Version 5.1

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][Alias("Root")][string]$ReleaseRoot,
    [ValidateSet("windows-x64", "darwin-arm64", "darwin-x64")][string]$Platform = "",
    [string]$TrustedPublicKey = "",
    [string]$TrustedKeyId = "runtime-release-root-2026-01",
    [switch]$BundledOnly,
    [switch]$DesktopBundled,
    [switch]$AllowUnsignedInternal
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "json-contract.ps1")
. (Join-Path $PSScriptRoot "windows-release-contract.ps1")

$ReleaseRoot = [IO.Path]::GetFullPath($ReleaseRoot)
$compatibility = Read-CatalystReleaseCompatibility (Join-Path $PSScriptRoot "release-compatibility.json")
$isBundledArtifact = $BundledOnly -or $DesktopBundled
if ($BundledOnly -and $DesktopBundled) { throw "BundledOnly and DesktopBundled are mutually exclusive" }
if ($isBundledArtifact) {
    $manifestPath = Join-Path $ReleaseRoot "bundled-runtime-manifest.json"
    foreach ($path in @($ReleaseRoot, $manifestPath)) {
        if (-not (Test-Path -LiteralPath $path)) { throw "Bundled Runtime input is missing: $path" }
    }
    $allItems = @(Get-ChildItem -LiteralPath $ReleaseRoot -Force -Recurse)
    foreach ($item in $allItems) {
        if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            $relative = $item.FullName.Substring($ReleaseRoot.Length + 1).Replace('\', '/')
            throw "Bundled Runtime contains a symlink or reparse point: $relative"
        }
    }
    $allFiles = @($allItems | Where-Object { -not $_.PSIsContainer })
    foreach ($file in $allFiles) {
        $relative = $file.FullName.Substring($ReleaseRoot.Length + 1).Replace('\', '/')
        foreach ($forbidden in @("private-skills.bundle", "skill-keys", "private key")) {
            if ($relative.IndexOf($forbidden, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
                throw "Bundled Runtime contains forbidden private Skill asset: $relative"
            }
        }
    }

    $manifestBytes = [IO.File]::ReadAllBytes($manifestPath)
    $manifestText = [Text.Encoding]::UTF8.GetString($manifestBytes)
    if (-not $manifestText.EndsWith("`n") -or $manifestText.Contains("`r")) {
        throw "Bundled Runtime manifest is not canonical LF-terminated JSON"
    }
    $manifest = $manifestText | ConvertFrom-Json
    $expectedManifestKeys = @(
        "artifactClass",
        "catalystPackageVersion",
        "codexRevision",
        "files",
        "platform",
        "privateProtocolVersion",
        "protocolSchemaDigest",
        "schemaVersion",
        "sourceCommit"
    )
    $actualManifestKeys = @($manifest.PSObject.Properties.Name | Sort-Object)
    if (($actualManifestKeys -join "`n") -cne ($expectedManifestKeys -join "`n")) {
        throw "unsupported Bundled Runtime manifest fields"
    }
    if (
        -not (Test-CatalystExactJsonInteger (Get-CatalystJsonProperty $manifest "schemaVersion") 1) -or
        [string]$manifest.artifactClass -cne "desktop-bundled-runtime" -or
        -not (Test-CatalystExactJsonInteger (Get-CatalystJsonProperty $manifest "privateProtocolVersion") $compatibility.runtimePrivateProtocolVersion) -or
        [string]$manifest.sourceCommit -cnotmatch '^[0-9a-f]{40}$' -or
        [string]$manifest.codexRevision -cnotmatch '^[0-9a-f]{40}$' -or
        [string]$manifest.protocolSchemaDigest -cnotmatch '^[0-9a-f]{64}$' -or
        [string]$manifest.catalystPackageVersion -cnotmatch '^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$'
    ) {
        throw "unsupported Bundled Runtime manifest"
    }
    if (-not [string]::IsNullOrWhiteSpace($Platform) -and [string]$manifest.platform -cne $Platform) {
        throw "Bundled Runtime platform mismatch"
    }
    $platformValue = [string]$manifest.platform
    if ($platformValue -notin @("windows-x64", "darwin-arm64", "darwin-x64")) {
        throw "unsupported Bundled Runtime platform"
    }
    if ($platformValue -ceq "windows-x64") {
        Assert-CatalystWindowsReleaseFilesystem $ReleaseRoot
    }

    $required = @("LICENSE-CODEX", "codex-package.json", "provider-catalog.toml", "protocol/manifest.json")
    $allowedBinaries = if ($platformValue -ceq "windows-x64") {
        @("bin/catalyst-app-server.exe", "bin/codex-command-runner.exe", "bin/codex-windows-sandbox-setup.exe")
    } else {
        @("bin/catalyst-app-server")
    }
    $required += $allowedBinaries
    $declared = @{}
    $previousRelative = $null
    foreach ($entry in @($manifest.files)) {
        $entryKeys = @($entry.PSObject.Properties.Name | Sort-Object)
        if (($entryKeys -join "`n") -cne "length`npath`nsha256") {
            throw "unsupported Bundled Runtime file record"
        }
        $relative = [string]$entry.path
        if ($relative -match '(^|/)\.\.(/|$)|^/|^[A-Za-z]:' -or $relative.Contains('\')) {
            throw "unsafe Bundled Runtime path: $relative"
        }
        if ($null -ne $previousRelative -and [StringComparer]::Ordinal.Compare($previousRelative, $relative) -ge 0) {
            throw "Bundled Runtime files are not strictly sorted"
        }
        $previousRelative = $relative
        if ($declared.ContainsKey($relative)) { throw "duplicate Bundled Runtime path: $relative" }
        if (-not $DesktopBundled -and $relative -match '^(?:runtime/(?:python|node|pandoc|powershell)(?:/|$)|funasr(?:/|$))') {
            throw "external Runtime component is forbidden in bundled release: $relative"
        }
        $allowed = $relative -in @("LICENSE-CODEX", "codex-package.json", "provider-catalog.toml") -or
            $relative -in $allowedBinaries -or
            $relative.StartsWith("public-skills/", [StringComparison]::Ordinal) -or
            $relative.StartsWith("protocol/", [StringComparison]::Ordinal) -or
            ($DesktopBundled -and ($relative.StartsWith("runtime/", [StringComparison]::Ordinal) -or $relative.StartsWith("codex-path/", [StringComparison]::Ordinal)))
        if (-not $allowed) { throw "Bundled Runtime path is outside the allowlist: $relative" }
        if (($entry.length -isnot [int] -and $entry.length -isnot [long]) -or [long]$entry.length -lt 0 -or [string]$entry.sha256 -cnotmatch '^[0-9a-f]{64}$') {
            throw "invalid Bundled Runtime file identity: $relative"
        }
        $path = Join-Path $ReleaseRoot $relative
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Bundled Runtime file is missing: $relative" }
        $item = Get-Item -LiteralPath $path
        $digest = (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLowerInvariant()
        if ($item.Length -ne [long]$entry.length -or $digest -cne [string]$entry.sha256) {
            throw "Bundled Runtime file integrity mismatch: $relative"
        }
        $declared[$relative] = $true
    }
    $actual = @(
        $allFiles |
            ForEach-Object { $_.FullName.Substring($ReleaseRoot.Length + 1).Replace('\', '/') } |
            Where-Object { $_ -cne "bundled-runtime-manifest.json" } |
            Sort-Object
    )
    $expected = @($declared.Keys | Sort-Object)
    if (($actual -join "`n") -cne ($expected -join "`n")) { throw "Bundled Runtime file set mismatch" }
    foreach ($relative in $required) {
        if (-not $declared.ContainsKey($relative)) { throw "required Bundled Runtime asset is missing: $relative" }
    }
    if (@($declared.Keys | Where-Object { $_.StartsWith("public-skills/", [StringComparison]::Ordinal) }).Count -eq 0) {
        throw "required Bundled Runtime public Skills are missing"
    }
    $protocol = Get-Content -LiteralPath (Join-Path $ReleaseRoot "protocol/manifest.json") -Raw | ConvertFrom-Json
    if (
        -not (Test-CatalystExactJsonInteger (Get-CatalystJsonProperty $protocol "privateProtocolVersion") $compatibility.runtimePrivateProtocolVersion) -or
        [string]$protocol.codexRevision -cne [string]$manifest.codexRevision -or
        [string]$protocol.catalystPackageVersion -cne [string]$manifest.catalystPackageVersion -or
        [string]$protocol.schemaDigest -cne [string]$manifest.protocolSchemaDigest
    ) {
        throw "Bundled Runtime protocol identity mismatch"
    }
    Write-Output "Bundled Runtime verification passed for $($manifest.catalystPackageVersion) on $platformValue."
    return
}
if ([string]::IsNullOrWhiteSpace($TrustedPublicKey)) {
    $TrustedPublicKey = Join-Path $PSScriptRoot "../../config/private-skills/skills-release-root-2026-01.pem"
}
$manifestPath = Join-Path $ReleaseRoot "runtime-manifest.json"
$signaturePath = Join-Path $ReleaseRoot "runtime-manifest.sig"
foreach ($path in @($ReleaseRoot, $manifestPath, $signaturePath)) {
    if (-not (Test-Path -LiteralPath $path)) { throw "Runtime Release input is missing: $path" }
}

$forbiddenNames = @("private-skills.bundle", "skill-keys", "private key")
$allFiles = @(Get-ChildItem -LiteralPath $ReleaseRoot -Recurse -File)
foreach ($file in $allFiles) {
    $relative = $file.FullName.Substring($ReleaseRoot.Length + 1).Replace('\', '/')
    foreach ($forbidden in $forbiddenNames) {
        if ($relative.IndexOf($forbidden, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
            throw "Runtime Release contains forbidden private Skill asset: $relative"
        }
    }
}

$manifestBytes = [IO.File]::ReadAllBytes($manifestPath)
$manifestText = [Text.Encoding]::UTF8.GetString($manifestBytes)
if (-not $manifestText.EndsWith("`n") -or $manifestText.Contains("`r")) {
    throw "Runtime Release manifest is not canonical LF-terminated JSON"
}
$manifest = $manifestText | ConvertFrom-Json
if (
    -not (Test-CatalystExactJsonInteger (Get-CatalystJsonProperty $manifest "schemaVersion") 1) -or
    -not (Test-CatalystExactJsonInteger (Get-CatalystJsonProperty $manifest "privateSkillBundleFormat") $compatibility.privateSkillBundleFormat) -or
    -not (Test-CatalystExactJsonInteger (Get-CatalystJsonProperty $manifest "privateProtocolVersion") $compatibility.runtimePrivateProtocolVersion)
) {
    throw "unsupported Runtime Release manifest"
}
if (-not [string]::IsNullOrWhiteSpace($Platform) -and [string]$manifest.platform -cne $Platform) {
    throw "Runtime Release platform mismatch"
}
$platformValue = [string]$manifest.platform
if ($platformValue -ceq "windows-x64") {
    Assert-CatalystWindowsReleaseFilesystem $ReleaseRoot
}

$declared = @{}
foreach ($entry in @($manifest.files)) {
    $relative = [string]$entry.path
    if ($relative -match '(^|/)\.\.(/|$)|^/|^[A-Za-z]:') { throw "unsafe Runtime Release path: $relative" }
    if ($declared.ContainsKey($relative)) { throw "duplicate Runtime Release path: $relative" }
    $path = Join-Path $ReleaseRoot $relative
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Runtime Release file is missing: $relative" }
    $item = Get-Item -LiteralPath $path
    $digest = (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLowerInvariant()
    if ($item.Length -ne [long]$entry.length -or $digest -cne [string]$entry.sha256) {
        throw "Runtime Release file integrity mismatch: $relative"
    }
    $declared[$relative] = $true
}
$actual = @(
    $allFiles |
        ForEach-Object { $_.FullName.Substring($ReleaseRoot.Length + 1).Replace('\', '/') } |
        Where-Object { $_ -cne "runtime-manifest.json" -and $_ -cne "runtime-manifest.sig" } |
        Sort-Object
)
$expected = @($declared.Keys | Sort-Object)
if (($actual -join "`n") -cne ($expected -join "`n")) { throw "Runtime Release file set mismatch" }

$required = @("LICENSE-CODEX", "provider-catalog.toml", "protocol/manifest.json", "runtime/runtime-manifest.json")
if ($platformValue -ceq "windows-x64") {
    $required += @(
        "bin/catalyst-app-server.exe",
        "bin/codex-command-runner.exe",
        "bin/codex-windows-sandbox-setup.exe",
        "runtime/node/node.exe",
        "runtime/pandoc/pandoc.exe",
        "runtime/powershell/7/pwsh.exe",
        "runtime/powershell/7/Catalyst.Profile.ps1",
        "runtime/powershell/runtime.lock.json",
        "runtime/python/python.exe",
        "runtime/python/runtime.lock.json",
        "runtime/python/requirements.lock.txt",
        "codex-package.json",
        "runtime/node/npm.cmd",
        "runtime/node/npx.cmd",
        "runtime/node/corepack.cmd",
        "runtime/node/node_modules/npm/bin/npm-cli.js",
        "runtime/node/node_modules/npm/bin/npx-cli.js",
        "runtime/node/node_modules/corepack/dist/corepack.js"
    )
} else {
    $required += @(
        "bin/catalyst-app-server",
        "runtime/node/bin/node",
        "runtime/pandoc/pandoc",
        "runtime/python/bin/python3",
        "runtime/python/runtime.lock.json",
        "runtime/python/requirements.lock.txt",
        "codex-package.json",
        "codex-path/node",
        "codex-path/npm",
        "codex-path/npx",
        "codex-path/corepack",
        "codex-path/python",
        "runtime/node/lib/node_modules/npm/bin/npm-cli.js",
        "runtime/node/lib/node_modules/npm/bin/npx-cli.js",
        "runtime/node/lib/node_modules/corepack/dist/corepack.js"
    )
}
foreach ($relative in $required) {
    if (-not $declared.ContainsKey($relative)) {
        if ($relative -like "codex-path/*" -or $relative -ceq "codex-package.json") {
            throw "task-shell command launcher is missing: $relative"
        }
        throw "required Runtime Release asset is missing: $relative"
    }
}
if ($platformValue -ceq "windows-x64") {
    $batchLaunchers = @(
        Get-ChildItem -LiteralPath (Join-Path $ReleaseRoot "codex-path") -File -ErrorAction SilentlyContinue |
            Where-Object { $_.Extension -in @(".cmd", ".bat") }
    )
    if ($batchLaunchers.Count -gt 0) {
        $names = ($batchLaunchers.Name | Sort-Object) -join ", "
        throw "Windows codex-path must not contain batch launchers: $names"
    }
    Import-Module (Join-Path $PSScriptRoot "../windows/powershell-runtime.psm1") -Force -DisableNameChecking
    $powerShellLock = Read-CatalystPowerShellRuntimeLock `
        (Join-Path $ReleaseRoot "runtime/powershell/runtime.lock.json")
    Assert-CatalystPowerShellRuntime `
        -Root (Join-Path $ReleaseRoot "runtime/powershell/7") `
        -Lock $powerShellLock `
        -RequireAuthenticode
    & node (Join-Path $PSScriptRoot "prepare-python-runtime.mjs") `
        --platform $platformValue `
        --destination (Join-Path $ReleaseRoot "runtime/python") `
        --verify-only
    if ($LASTEXITCODE -ne 0) { throw "managed Python Runtime verification failed" }
}
$protocol = Get-Content -LiteralPath (Join-Path $ReleaseRoot "protocol/manifest.json") -Raw | ConvertFrom-Json
if (-not (Test-CatalystExactJsonInteger (Get-CatalystJsonProperty $protocol "privateProtocolVersion") $compatibility.runtimePrivateProtocolVersion)) {
    throw "unsupported Runtime Release manifest"
}
if (
    [string]$protocol.codexRevision -cne [string]$manifest.codexRevision -or
    [string]$protocol.schemaDigest -cne [string]$manifest.protocolSchemaDigest -or
    $protocol.privateProtocolVersion -ne $manifest.privateProtocolVersion
) { throw "Runtime Release protocol identity mismatch" }

$signature = Get-Content -LiteralPath $signaturePath -Raw | ConvertFrom-Json
if ([string]$signature.keyId -ceq "unsigned-internal") {
    if (-not $AllowUnsignedInternal -or $null -ne $signature.signature) {
        throw "unsigned Runtime Release is not allowed"
    }
} else {
    & node (Join-Path $PSScriptRoot "verify-runtime-manifest-signature.mjs") `
        --manifest $manifestPath `
        --signature $signaturePath `
        --public-key ([IO.Path]::GetFullPath($TrustedPublicKey)) `
        --key-id $TrustedKeyId
    if ($LASTEXITCODE -ne 0) { throw "Runtime Release signature verification failed" }
}

if ($platformValue -ceq "windows-x64") {
    & (Join-Path $PSScriptRoot "windows-profile-smoke.ps1") `
        -PowerShellExecutable (Join-Path $ReleaseRoot "runtime/powershell/7/pwsh.exe") `
        -ProfilePath (Join-Path $ReleaseRoot "runtime/powershell/7/Catalyst.Profile.ps1") `
        -PythonExecutable (Join-Path $ReleaseRoot "runtime/python/python.exe") | Out-Null
    if (-not $?) { throw "packaged Catalyst PowerShell profile smoke failed" }
}

Write-Output "Runtime Release verification passed for $($manifest.runtimeVersion) on $platformValue."
