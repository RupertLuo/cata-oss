#Requires -Version 5.1

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][ValidateSet("windows-x64")][string]$Platform,
    [Parameter(Mandatory = $true)][string]$Version,
    [Parameter(Mandatory = $true)][string]$Output,
    [string]$CacheDir = "",
    [string]$SigningKeyId = "runtime-release-root-2026-01",
    [switch]$AllowUnsignedInternal,
    [switch]$BundledOnly,
    [switch]$DesktopBundled,
    [switch]$DryRun
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "json-contract.ps1")
. (Join-Path $PSScriptRoot "windows-release-contract.ps1")

$compatibility = Read-CatalystReleaseCompatibility (Join-Path $PSScriptRoot "release-compatibility.json")
$isBundledArtifact = $BundledOnly -or $DesktopBundled
if ($BundledOnly -and $DesktopBundled) { throw "BundledOnly and DesktopBundled are mutually exclusive" }

if ($DryRun) {
    if ($BundledOnly) {
        Write-Output "cargo build --locked --release -p catalyst-app-server -p codex-windows-sandbox --bins"
        Write-Output "bin/catalyst-app-server.exe"
        Write-Output "bin/codex-command-runner.exe"
        Write-Output "bin/codex-windows-sandbox-setup.exe"
        Write-Output "LICENSE-CODEX"
        Write-Output "provider-catalog.toml"
        Write-Output "codex-package.json"
        Write-Output "public-skills/**"
        Write-Output "protocol/**"
        Write-Output "bundled-runtime-manifest.json"
        exit 0
    }
    if ($DesktopBundled) {
        Write-Output "cargo build --locked --release -p catalyst-app-server -p codex-windows-sandbox --bins"
        Write-Output "bin/catalyst-app-server.exe"
        Write-Output "bin/codex-command-runner.exe"
        Write-Output "bin/codex-windows-sandbox-setup.exe"
        Write-Output "provider-catalog.toml"
        Write-Output "runtime/node/node.exe"
        Write-Output "runtime/pandoc/pandoc.exe"
        Write-Output "runtime/powershell/7/pwsh.exe"
        Write-Output "runtime/python/python.exe"
        Write-Output "bundled-runtime-manifest.json"
        exit 0
    }
    Write-Output "cargo build --locked --release -p catalyst-app-server -p codex-windows-sandbox --bins"
    Write-Output "bin/catalyst-app-server.exe"
    Write-Output "bin/codex-command-runner.exe"
    Write-Output "bin/codex-windows-sandbox-setup.exe"
    Write-Output "provider-catalog.toml"
    Write-Output "runtime/node/node.exe"
    Write-Output "codex-package.json"
    Write-Output "runtime/powershell/7/pwsh.exe"
    Write-Output "runtime/powershell/7/Catalyst.Profile.ps1"
    Write-Output "runtime/powershell/runtime.lock.json"
    Write-Output "runtime/python/python.exe"
    Write-Output "runtime/python/runtime.lock.json"
    Write-Output "runtime/python/requirements.lock.txt"
    Write-Output "protocol/manifest.json"
    Write-Output "runtime-manifest.json"
    Write-Output "runtime-manifest.sig"
    exit 0
}

if ($env:OS -cne "Windows_NT" -or -not [Environment]::Is64BitProcess) {
    throw "windows-x64 Runtime Release requires 64-bit Windows"
}
if ($Version -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$') { throw "invalid Runtime version" }

$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "../.."))
$codexRoot = [IO.Path]::GetFullPath((Join-Path $repoRoot "../codex"))
$Output = [IO.Path]::GetFullPath($Output)
if ([string]::IsNullOrWhiteSpace($CacheDir)) { $CacheDir = Join-Path $repoRoot "target/document-runtime-cache" }
$targetRoot = if ([string]::IsNullOrWhiteSpace($env:CARGO_TARGET_DIR)) { Join-Path $repoRoot "target" } else { [IO.Path]::GetFullPath($env:CARGO_TARGET_DIR) }
$releaseDir = Join-Path $targetRoot "release"
$appServer = Join-Path $releaseDir "catalyst-app-server.exe"
$commandRunner = Join-Path $releaseDir "codex-command-runner.exe"
$sandboxSetup = Join-Path $releaseDir "codex-windows-sandbox-setup.exe"
$codexManifest = Join-Path $codexRoot "codex-rs/Cargo.toml"
$codexConfig = Join-Path $codexRoot "codex-rs/.cargo/config.toml"
Assert-CatalystReleaseSourceClean $repoRoot
Assert-CatalystReleaseSourceClean $codexRoot

Push-Location $repoRoot
try {
    & cargo build --locked --release --target-dir $targetRoot -p catalyst-app-server --bin catalyst-app-server
    if ($LASTEXITCODE -ne 0) { throw "App Server release build failed" }
    & cargo --config $codexConfig build --manifest-path $codexManifest --locked --release --target-dir $targetRoot `
        -p codex-windows-sandbox --bin codex-command-runner --bin codex-windows-sandbox-setup
    if ($LASTEXITCODE -ne 0) { throw "Windows helper release build failed" }
} finally { Pop-Location }
foreach ($path in @($appServer, $commandRunner, $sandboxSetup, (Join-Path $codexRoot "LICENSE"))) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Runtime build output is missing: $path" }
}

$parent = Split-Path -Parent $Output
New-Item -ItemType Directory -Path $parent -Force | Out-Null
$stage = Join-Path $parent (".runtime-incoming-" + [Guid]::NewGuid().ToString("N"))
try {
    New-Item -ItemType Directory -Path (Join-Path $stage "bin") -Force | Out-Null
    Copy-Item -LiteralPath $appServer -Destination (Join-Path $stage "bin/catalyst-app-server.exe")
    Copy-Item -LiteralPath $commandRunner -Destination (Join-Path $stage "bin/codex-command-runner.exe")
    Copy-Item -LiteralPath $sandboxSetup -Destination (Join-Path $stage "bin/codex-windows-sandbox-setup.exe")
    Copy-Item -LiteralPath (Join-Path $codexRoot "LICENSE") -Destination (Join-Path $stage "LICENSE-CODEX")
    Copy-Item -LiteralPath (Join-Path $repoRoot "example.toml") -Destination (Join-Path $stage "provider-catalog.toml")
    New-Item -ItemType Directory -Path (Join-Path $stage "codex-path") -Force | Out-Null
    [IO.File]::WriteAllText(
        (Join-Path $stage "codex-package.json"),
        "{}`n",
        [Text.UTF8Encoding]::new($false)
    )
    if (-not $BundledOnly) {
        & (Join-Path $repoRoot "scripts/desktop/stage-app-server-runtime.ps1") `
            -AppServerExecutable $appServer `
            -Destination (Join-Path $stage "runtime") `
            -DestinationRoot $stage `
            -CacheDir $CacheDir `
            -CacheRoot $targetRoot
        if (-not $?) { throw "managed document runtime staging failed" }
        & (Join-Path $repoRoot "scripts/windows/prepare-powershell-runtime.ps1") `
            -Destination (Join-Path $stage "runtime/powershell/7") `
            -CacheDir (Join-Path $CacheDir "powershell")
        if (-not $?) { throw "private PowerShell Runtime staging failed" }
        Copy-Item -LiteralPath (Join-Path $repoRoot "packaging/windows/Catalyst.Profile.ps1") `
            -Destination (Join-Path $stage "runtime/powershell/7/Catalyst.Profile.ps1")
        Copy-Item -LiteralPath (Join-Path $repoRoot "packaging/windows/powershell-runtime.lock.json") `
            -Destination (Join-Path $stage "runtime/powershell/runtime.lock.json")
        & (Join-Path $repoRoot "scripts/runtime/prepare-python-runtime.ps1") `
            -Destination (Join-Path $stage "runtime/python") `
            -CacheDir (Join-Path $CacheDir "python")
        if (-not $?) { throw "managed Python Runtime staging failed" }
    }
    # Public Skills ride along as an asset rather than being compiled in: they are tens of megabytes
    # of mostly media, and embedding them would put that in every binary and make editing one a
    # reason to cut a new App Server. The App Server unpacks this into `$CODEX_HOME/skills`.
    $publicSkills = Join-Path $repoRoot "public-skills"
    if (Test-Path -LiteralPath $publicSkills -PathType Container) {
        Copy-Item -LiteralPath $publicSkills -Destination (Join-Path $stage "public-skills") -Recurse
    }
    & $appServer generate-json-schema --out (Join-Path $stage "protocol")
    if ($LASTEXITCODE -ne 0) { throw "protocol schema export failed" }

    $sourceCommit = (& git -C $repoRoot rev-parse HEAD).Trim().ToLowerInvariant()
    $codexRevision = (& git -C $codexRoot rev-parse HEAD).Trim().ToLowerInvariant()
    $protocol = Get-Content -LiteralPath (Join-Path $stage "protocol/manifest.json") -Raw | ConvertFrom-Json
    if (-not (Test-CatalystExactJsonInteger (Get-CatalystJsonProperty $protocol "privateProtocolVersion") $compatibility.runtimePrivateProtocolVersion)) {
        throw "unsupported Runtime private protocol"
    }
    $files = [object[]]@(
        Get-ChildItem -LiteralPath $stage -Recurse -File |
            ForEach-Object {
                [ordered]@{
                    path = $_.FullName.Substring($stage.Length + 1).Replace('\', '/')
                    length = $_.Length
                    sha256 = (Get-FileHash -Algorithm SHA256 -LiteralPath $_.FullName).Hash.ToLowerInvariant()
                }
            }
    )
    [Array]::Sort($files, [Comparison[object]]{
        param($left, $right)
        [StringComparer]::Ordinal.Compare([string]$left.path, [string]$right.path)
    })
    $manifest = if ($isBundledArtifact) {
        [ordered]@{
            schemaVersion = 1
            artifactClass = "desktop-bundled-runtime"
            platform = $Platform
            sourceCommit = $sourceCommit
            codexRevision = $codexRevision
            catalystPackageVersion = [string]$protocol.catalystPackageVersion
            privateProtocolVersion = $compatibility.runtimePrivateProtocolVersion
            protocolSchemaDigest = [string]$protocol.schemaDigest
            files = $files
        }
    } else {
        [ordered]@{
            schemaVersion = 1
            runtimeVersion = $Version
            platform = $Platform
            createdAt = [DateTimeOffset]::UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ")
            sourceCommit = $sourceCommit
            codexRevision = $codexRevision
            privateSkillBundleFormat = $compatibility.privateSkillBundleFormat
            privateProtocolVersion = $compatibility.runtimePrivateProtocolVersion
            protocolSchemaDigest = [string]$protocol.schemaDigest
            files = $files
        }
    }
    $manifestPath = Join-Path $stage $(if ($isBundledArtifact) { "bundled-runtime-manifest.json" } else { "runtime-manifest.json" })
    $manifestJson = ($manifest | ConvertTo-Json -Depth 20).Replace("`r`n", "`n")
    [IO.File]::WriteAllText(
        $manifestPath,
        ($manifestJson + "`n"),
        [Text.UTF8Encoding]::new($false)
    )
    if (-not $isBundledArtifact) {
        $signaturePath = Join-Path $stage "runtime-manifest.sig"
        $signingKey = if (-not [string]::IsNullOrWhiteSpace($env:CATALYST_RUNTIME_SIGNING_PRIVATE_KEY)) { $env:CATALYST_RUNTIME_SIGNING_PRIVATE_KEY } else { $env:CATALYST_SKILL_SIGNING_PRIVATE_KEY }
        if (-not [string]::IsNullOrWhiteSpace($signingKey)) {
            & node (Join-Path $PSScriptRoot "sign-runtime-manifest.mjs") `
                --manifest $manifestPath --signature-out $signaturePath --key-id $SigningKeyId
            if ($LASTEXITCODE -ne 0) { throw "Runtime Release manifest signing failed" }
        } elseif ($AllowUnsignedInternal) {
            [IO.File]::WriteAllText(
                $signaturePath,
                "{`n  `"keyId`": `"unsigned-internal`",`n  `"signature`": null`n}`n",
                [Text.UTF8Encoding]::new($false)
            )
        } else { throw "CATALYST_RUNTIME_SIGNING_PRIVATE_KEY is required" }
    }

    & (Join-Path $PSScriptRoot "verify-runtime-release.ps1") `
        -ReleaseRoot $stage `
        -Platform $Platform `
        -BundledOnly:$BundledOnly `
        -DesktopBundled:$DesktopBundled `
        -AllowUnsignedInternal:$AllowUnsignedInternal
    if (-not $?) { throw "Runtime Release verification failed" }
    if (Test-Path -LiteralPath $Output) { Remove-Item -LiteralPath $Output -Recurse -Force }
    Move-Item -LiteralPath $stage -Destination $Output
} finally {
    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
}

Write-Output "RUNTIME_RELEASE=$Output"
