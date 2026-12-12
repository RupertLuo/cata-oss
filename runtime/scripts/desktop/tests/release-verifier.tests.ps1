$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "../../..")).Path
$verifier = Join-Path $repoRoot "scripts/desktop/verify-release.ps1"
if (-not (Test-Path -LiteralPath $verifier -PathType Leaf)) {
    throw "release verifier is missing: $verifier"
}
$verifierBody = Get-Content -LiteralPath $verifier -Raw
$requiredRuntimePaths = @(
    "win-unpacked/resources/codex/bin/runtime/runtime-manifest.json",
    "win-unpacked/resources/codex/bin/runtime/node/LICENSE",
    "win-unpacked/resources/codex/bin/runtime/node/node.exe",
    "support/migrations/0020_expert_profiles_v2.sql"
)
foreach ($relative in $requiredRuntimePaths) {
    if ($verifierBody.IndexOf($relative, [StringComparison]::Ordinal) -lt 0) {
        throw "release verifier is missing managed runtime path: $relative"
    }
}

function Get-Sha512Hex([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA512).Hash.ToLowerInvariant()
}

function Get-Sha512Base64([string]$Path) {
    $stream = [IO.File]::OpenRead($Path)
    try {
        $sha = [Security.Cryptography.SHA512]::Create()
        try { return [Convert]::ToBase64String($sha.ComputeHash($stream)) }
        finally { $sha.Dispose() }
    } finally { $stream.Dispose() }
}

function Get-RelativeReleasePath([string]$Root, [string]$FullName) {
    return $FullName.Substring($Root.Length).TrimStart([char[]]"\/").Replace("\", "/")
}

function New-ReleaseFixture([string]$Root) {
    $paths = @(
        "win-unpacked/Catalyst.exe",
        "win-unpacked/resources/codex/bin/catalyst-app-server.exe",
        "win-unpacked/resources/codex/bin/runtime/runtime-manifest.json",
        "win-unpacked/resources/codex/bin/runtime/node/LICENSE",
        "win-unpacked/resources/codex/bin/runtime/node/node.exe",
        "win-unpacked/resources/codex/codex-package.json",
        "win-unpacked/resources/codex/codex-resources/codex-command-runner.exe",
        "win-unpacked/resources/codex/codex-resources/codex-windows-sandbox-setup.exe",
        "win-unpacked/resources/bootstrapper/CatalystBootstrapper.exe",
        "support/private-skills.bundle",
        "support/protocol-manifest.json",
        "support/catalyst-protocol-manifest.json",
        "support/migrations/0011_desktop_update_journal.sql",
        "support/migrations/0020_expert_profiles_v2.sql"
    )
    foreach ($relative in $paths) {
        $full = Join-Path $Root $relative
        New-Item -ItemType Directory -Path (Split-Path $full) -Force | Out-Null
        [IO.File]::WriteAllText($full, "fixture:$relative")
    }
    [IO.File]::WriteAllBytes(
        (Join-Path $Root "support/private-skills.bundle"),
        [byte[]](@(67, 65, 84, 83, 75, 76, 48, 49, 2, 0, 0, 0))
    )
    [IO.File]::WriteAllText(
        (Join-Path $Root "support/protocol-manifest.json"),
        '{"privateProtocolVersion":27,"schemaDigest":"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","catalystMethods":["catalyst/example"]}'
    )
    [IO.File]::WriteAllText(
        (Join-Path $Root "support/catalyst-protocol-manifest.json"),
        '{"privateProtocolVersion":27,"methods":["catalyst/example"]}'
    )

    $installerName = "Catalyst Setup 1.2.3.exe"
    $installer = Join-Path $Root $installerName
    [IO.File]::WriteAllText($installer, "signed installer fixture")
    [IO.File]::WriteAllText("$installer.blockmap", "blockmap fixture")
    $length = (Get-Item -LiteralPath $installer).Length
    $latest = @"
version: 1.2.3
files:
  - url: $installerName
    sha512: $(Get-Sha512Base64 $installer)
    size: $length
path: $installerName
sha512: $(Get-Sha512Base64 $installer)
releaseDate: '2026-07-05T00:00:00.000Z'
"@
    [IO.File]::WriteAllText((Join-Path $Root "latest.yml"), $latest)

    $allFiles = @(
        Get-ChildItem -LiteralPath $Root -Recurse -File |
            ForEach-Object {
                [pscustomobject]@{
                    path = Get-RelativeReleasePath $Root $_.FullName
                    length = $_.Length
                    sha512 = Get-Sha512Hex $_.FullName
                }
            } |
            Sort-Object path
    )
    $manifest = [ordered]@{
        schemaVersion = 1
        productVersion = "1.2.3"
        sourceCommit = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
        protocol = [ordered]@{
            privateProtocolVersion = 27
            schemaDigest = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
        }
        files = $allFiles
    }
    [IO.File]::WriteAllText(
        (Join-Path $Root "release-manifest.json"),
        ($manifest | ConvertTo-Json -Depth 8),
        [Text.UTF8Encoding]::new($false)
    )
}

function Invoke-Verifier([string]$Root, [switch]$AllowUnsignedLocal) {
    $arguments = @(
        "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $verifier,
        "-ReleaseDirectory", $Root,
        "-ExpectedSourceCommit", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
    )
    if ($AllowUnsignedLocal) { $arguments += "-AllowUnsignedLocal" }
    & powershell.exe @arguments | Out-Host
    return $LASTEXITCODE
}

function Update-ReleaseManifestFileEntry([string]$Root, [string]$RelativePath) {
    $manifestPath = Join-Path $Root "release-manifest.json"
    $manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
    $file = Join-Path $Root $RelativePath
    $entry = @($manifest.files | Where-Object { $_.path -ceq $RelativePath })
    if ($entry.Count -ne 1) { throw "fixture manifest entry is missing: $RelativePath" }
    $entry[0].length = (Get-Item -LiteralPath $file).Length
    $entry[0].sha512 = Get-Sha512Hex $file
    [IO.File]::WriteAllText(
        $manifestPath,
        ($manifest | ConvertTo-Json -Depth 8),
        [Text.UTF8Encoding]::new($false)
    )
}

$fixture = Join-Path ([IO.Path]::GetTempPath()) ("catalyst-release-test-" + [guid]::NewGuid().ToString("N"))
try {
    New-Item -ItemType Directory -Path $fixture | Out-Null
    New-ReleaseFixture $fixture
    if ((Invoke-Verifier $fixture -AllowUnsignedLocal) -ne 0) {
        throw "complete unsigned local fixture should pass"
    }
    if ((Invoke-Verifier $fixture) -eq 0) {
        throw "unsigned production fixture should fail"
    }

    $bootstrapper = Join-Path $fixture "win-unpacked/resources/bootstrapper/CatalystBootstrapper.exe"
    Move-Item -LiteralPath $bootstrapper -Destination "$bootstrapper.missing"
    if ((Invoke-Verifier $fixture -AllowUnsignedLocal) -eq 0) {
        throw "missing bootstrapper should fail"
    }
    Move-Item -LiteralPath "$bootstrapper.missing" -Destination $bootstrapper

    $runtimeManifest = Join-Path $fixture "win-unpacked/resources/codex/bin/runtime/runtime-manifest.json"
    Move-Item -LiteralPath $runtimeManifest -Destination "$runtimeManifest.missing"
    if ((Invoke-Verifier $fixture -AllowUnsignedLocal) -eq 0) {
        throw "missing document runtime manifest should fail"
    }
    Move-Item -LiteralPath "$runtimeManifest.missing" -Destination $runtimeManifest

    $bundle = Join-Path $fixture "support/private-skills.bundle"
    $bundleBytes = [IO.File]::ReadAllBytes($bundle)
    $bundleBytes[8] = 1
    [IO.File]::WriteAllBytes($bundle, $bundleBytes)
    Update-ReleaseManifestFileEntry $fixture "support/private-skills.bundle"
    if ((Invoke-Verifier $fixture -AllowUnsignedLocal) -eq 0) {
        throw "bundle format v1 should fail"
    }
    $bundleBytes[8] = 2
    [IO.File]::WriteAllBytes($bundle, $bundleBytes)
    Update-ReleaseManifestFileEntry $fixture "support/private-skills.bundle"

    $catalystProtocol = Join-Path $fixture "support/catalyst-protocol-manifest.json"
    [IO.File]::WriteAllText(
        $catalystProtocol,
        '{"privateProtocolVersion":28,"methods":["catalyst/example"]}'
    )
    Update-ReleaseManifestFileEntry $fixture "support/catalyst-protocol-manifest.json"
    if ((Invoke-Verifier $fixture -AllowUnsignedLocal) -eq 0) {
        throw "mismatched runtime protocol manifests should fail"
    }
    [IO.File]::WriteAllText(
        $catalystProtocol,
        '{"privateProtocolVersion":27,"methods":["catalyst/example"]}'
    )
    Update-ReleaseManifestFileEntry $fixture "support/catalyst-protocol-manifest.json"

    Add-Content -LiteralPath (Join-Path $fixture "Catalyst Setup 1.2.3.exe") -Value "tampered"
    if ((Invoke-Verifier $fixture -AllowUnsignedLocal) -eq 0) {
        throw "tampered installer should fail"
    }
} finally {
    if (Test-Path -LiteralPath $fixture) {
        Remove-Item -LiteralPath $fixture -Recurse -Force
    }
}

Write-Output "Desktop release verifier tests passed."
