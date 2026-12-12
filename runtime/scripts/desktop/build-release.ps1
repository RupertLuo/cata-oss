[CmdletBinding()]
param(
    [ValidateSet("Debug", "Release")]
    [string]$Configuration = "Release",
    [string]$PrivateSkillBundle = "",
    [string]$PrivateSkillKeys = "",
    [string]$SigningCertificatePath = "",
    [string]$SigningCertificatePassword = "",
    [string]$SigningSubject = "CN=Catalyst Software",
    [string]$TimestampUrl = "http://timestamp.digicert.com",
    [switch]$SkipSigning
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Invoke-Native([string]$Program, [string[]]$Arguments) {
    & $Program @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$Program failed with exit code $LASTEXITCODE"
    }
}

function Resolve-OptionalFile([string]$Path, [string]$Base) {
    if ([string]::IsNullOrWhiteSpace($Path)) { return "" }
    $candidate = if ([IO.Path]::IsPathRooted($Path)) { $Path } else { Join-Path $Base $Path }
    if (-not (Test-Path -LiteralPath $candidate -PathType Leaf)) {
        throw "required file is missing: $candidate"
    }
    return (Resolve-Path -LiteralPath $candidate).Path
}

function Assert-Signed([string]$Path, [string]$Subject) {
    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    if (
        $signature.Status -ne [Management.Automation.SignatureStatus]::Valid -or
        $null -eq $signature.SignerCertificate -or
        $signature.SignerCertificate.Subject -cne $Subject
    ) {
        throw "signed component has an invalid identity: $Path"
    }
}

function Sign-NativeFile(
    [string]$Signtool,
    [string]$Certificate,
    [string]$Password,
    [string]$Timestamp,
    [string]$Path
) {
    Invoke-Native $Signtool @(
        "sign", "/fd", "SHA256", "/td", "SHA256", "/tr", $Timestamp,
        "/f", $Certificate, "/p", $Password, $Path
    )
}

function Get-Sha512Hex([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA512).Hash.ToLowerInvariant()
}

function Get-RelativeReleasePath([string]$Root, [string]$FullName) {
    $prefix = $Root.TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
    if (-not $FullName.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
        throw "release file escapes output root: $FullName"
    }
    return $FullName.Substring($prefix.Length).Replace("\", "/")
}

function Get-TreeHashes([string]$Root) {
    $prefixLength = $Root.TrimEnd('\', '/').Length + 1
    $hashes = [ordered]@{}
    Get-ChildItem -LiteralPath $Root -Recurse -File |
        Sort-Object FullName |
        ForEach-Object {
            $relative = $_.FullName.Substring($prefixLength).Replace('\', '/')
            $hashes[$relative] = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash
        }
    return $hashes
}

function Assert-TreesEqual([string]$ExpectedRoot, [string]$ActualRoot, [string]$FailureMessage) {
    $expected = Get-TreeHashes $ExpectedRoot
    $actual = Get-TreeHashes $ActualRoot
    foreach ($path in ($expected.Keys + $actual.Keys | Sort-Object -Unique)) {
        if (-not $expected.Contains($path) -or -not $actual.Contains($path) -or $expected[$path] -ne $actual[$path]) {
            throw "$FailureMessage ($path)"
        }
    }
}

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path
$desktopRoot = Join-Path $repoRoot "apps/catalyst-desktop"
$releaseRoot = Join-Path $desktopRoot "release"
$workRoot = Join-Path $repoRoot "target/desktop-release-work"
$supportRoot = Join-Path $releaseRoot "support"
$package = Get-Content -LiteralPath (Join-Path $desktopRoot "package.json") -Raw | ConvertFrom-Json
$productVersion = [string]$package.version
$sourceCommit = (& git -C $repoRoot rev-parse HEAD).Trim().ToLowerInvariant()
if ($LASTEXITCODE -ne 0 -or $sourceCommit -notmatch '^[0-9a-f]{40}$') {
    throw "unable to resolve source commit"
}
if (-not $SkipSigning -and -not [string]::IsNullOrWhiteSpace((& git -C $repoRoot status --porcelain))) {
    throw "production desktop releases require a clean worktree"
}

$PrivateSkillBundle = Resolve-OptionalFile $PrivateSkillBundle $repoRoot
$PrivateSkillKeys = Resolve-OptionalFile $PrivateSkillKeys $repoRoot
if (-not [string]::IsNullOrWhiteSpace($PrivateSkillBundle) -and
    [string]::IsNullOrWhiteSpace($PrivateSkillKeys)) {
    $siblingKeys = Join-Path (Split-Path -Parent $PrivateSkillBundle) "skill-keys.json"
    if (Test-Path -LiteralPath $siblingKeys -PathType Leaf) {
        $PrivateSkillKeys = (Resolve-Path -LiteralPath $siblingKeys).Path
    }
}
$SigningCertificatePath = Resolve-OptionalFile $SigningCertificatePath $repoRoot
if (-not $SkipSigning) {
    if (
        [string]::IsNullOrWhiteSpace($SigningCertificatePath) -or
        [string]::IsNullOrWhiteSpace($SigningCertificatePassword) -or
        [string]::IsNullOrWhiteSpace($SigningSubject)
    ) {
        throw "production signing certificate, password and subject are required"
    }
}

if (Test-Path -LiteralPath $workRoot) { Remove-Item -LiteralPath $workRoot -Recurse -Force }
New-Item -ItemType Directory -Path $workRoot -Force | Out-Null
$bundle = Join-Path $workRoot "private-skills.bundle"
$keys = Join-Path $workRoot "skill-keys.json"
$publicSkillsStaging = Join-Path $workRoot "public-skills"
$generatedProtocol = Join-Path $workRoot "protocol"
$desktopPublicSkills = Join-Path $desktopRoot "build/codex-skills"
if (-not [string]::IsNullOrWhiteSpace($PrivateSkillBundle)) {
    if ([string]::IsNullOrWhiteSpace($PrivateSkillKeys)) {
        throw "PrivateSkillKeys is required with PrivateSkillBundle"
    }
    Copy-Item -LiteralPath $PrivateSkillBundle -Destination $bundle
    Copy-Item -LiteralPath $PrivateSkillKeys -Destination $keys
    Invoke-Native cargo @(
        "run", "--locked", "--release", "-p", "catalyst-private-skills",
        "--bin", "catalyst-skill-pack", "--", "stage-public",
        "--source", (Join-Path $repoRoot "skills"),
        "--public-out", $publicSkillsStaging
    )
} else {
    # No prebuilt release supplied: pack the source tree here. Packing needs no
    # key material any more, so this path no longer takes a release public key.
    Invoke-Native cargo @(
        "run", "--locked", "--release", "-p", "catalyst-private-skills",
        "--bin", "catalyst-skill-pack", "--", "pack",
        "--source", (Join-Path $repoRoot "skills"),
        "--bundle-out", $bundle,
        "--keys-out", $keys,
        "--public-out", $publicSkillsStaging
    )
}
if ((Get-Item -LiteralPath $bundle).Length -lt 1024) {
    throw "private Skill bundle is unexpectedly small"
}
$bundleInspect = Join-Path $workRoot "private-skills-inspect.json"
$inspectOutput = & cargo run --locked --release -q `
    -p catalyst-private-skills --bin catalyst-skill-pack -- `
    inspect --bundle $bundle --metadata-only
if ($LASTEXITCODE -ne 0) {
    throw "failed to inspect private Skill bundle"
}
[IO.File]::WriteAllText(
    $bundleInspect,
    ($inspectOutput -join [Environment]::NewLine),
    [Text.UTF8Encoding]::new($false)
)
& (Join-Path $PSScriptRoot "assert-private-bundle-compatible.ps1") `
    -CatalogRoot (Join-Path $repoRoot "skills") `
    -InspectJson $bundleInspect
if ($LASTEXITCODE -ne 0) {
    throw "private Skill bundle is incompatible with the release catalog"
}
& (Join-Path $repoRoot "scripts/private-skills/verify-ib-skill-release.ps1") `
    -SkillsRoot (Join-Path $repoRoot "skills") `
    -BundlePath $bundle `
    -EnvelopesPath $keys
if (-not $?) {
    throw "private Skill bundle and release envelopes do not match"
}

$environmentNames = @(
    "CATALYST_PRIVATE_SKILLS_BUNDLE", "CATALYST_WINDOWS_SIGNING_SUBJECT",
    "CSC_IDENTITY_AUTO_DISCOVERY", "CSC_LINK", "CSC_KEY_PASSWORD",
    "CARGO_PROFILE_RELEASE_OPT_LEVEL", "CARGO_PROFILE_RELEASE_LTO",
    "CARGO_PROFILE_RELEASE_CODEGEN_UNITS"
)
$savedEnvironment = @{}
foreach ($name in $environmentNames) { $savedEnvironment[$name] = [Environment]::GetEnvironmentVariable($name) }
try {
    $env:CATALYST_PRIVATE_SKILLS_BUNDLE = $bundle
    $env:CATALYST_WINDOWS_SIGNING_SUBJECT = $SigningSubject
    if ($Configuration -ceq "Debug") {
        $env:CARGO_PROFILE_RELEASE_OPT_LEVEL = "1"
        $env:CARGO_PROFILE_RELEASE_LTO = "false"
        $env:CARGO_PROFILE_RELEASE_CODEGEN_UNITS = "16"
    }

    # Contract: cargo build --locked --release produces every native component from one commit.
    Invoke-Native cargo @(
        "build", "--locked", "--release",
        "-p", "catalyst-app-server", "-p", "catalyst-bootstrapper",
        "-p", "codex-windows-sandbox", "--bins"
    )
    $nativeFiles = @(
        (Join-Path $repoRoot "target/release/catalyst-app-server.exe"),
        (Join-Path $repoRoot "target/release/catalyst-bootstrapper.exe"),
        (Join-Path $repoRoot "target/release/codex-command-runner.exe"),
        (Join-Path $repoRoot "target/release/codex-windows-sandbox-setup.exe")
    )
    foreach ($native in $nativeFiles) {
        if (-not (Test-Path -LiteralPath $native -PathType Leaf)) { throw "native component is missing: $native" }
    }
    & (Join-Path $PSScriptRoot "stage-app-server-runtime.ps1") `
        -AppServerExecutable (Join-Path $repoRoot "target/release/catalyst-app-server.exe") `
        -CacheDir (Join-Path $repoRoot "target/document-runtime-cache")
    if (-not $?) { throw "stage-app-server-runtime.ps1 failed" }
    $releaseRuntime = Join-Path $repoRoot "target/release/runtime"
    if (-not (Test-Path -LiteralPath (Join-Path $releaseRuntime "runtime-manifest.json") -PathType Leaf)) {
        throw "managed document runtime staging did not produce target/release/runtime"
    }
    $appServerVersion = (& $nativeFiles[0] --version).Trim().Split()[-1]
    if ($LASTEXITCODE -ne 0 -or $appServerVersion -cne $productVersion) {
        throw "app-server and desktop versions differ"
    }
    Invoke-Native $nativeFiles[0] @("generate-ts", "--out", $generatedProtocol)
    Assert-TreesEqual `
        $generatedProtocol `
        (Join-Path $desktopRoot "src/generated/protocol") `
        "generated desktop protocol is stale; run scripts/desktop/generate-protocol.ps1"
    $cargoMetadata = (& cargo metadata --locked --no-deps --format-version 1) |
        ConvertFrom-Json
    if ($LASTEXITCODE -ne 0) { throw "cargo metadata failed" }
    $bootstrapperPackage = @($cargoMetadata.packages | Where-Object {
        $_.name -ceq "catalyst-bootstrapper"
    })
    if (
        $bootstrapperPackage.Count -ne 1 -or
        [string]$bootstrapperPackage[0].version -cne $productVersion
    ) {
        throw "bootstrapper and desktop versions differ"
    }

    if ($SkipSigning) {
        $env:CSC_IDENTITY_AUTO_DISCOVERY = "false"
        Remove-Item Env:CSC_LINK,Env:CSC_KEY_PASSWORD -ErrorAction SilentlyContinue
    } else {
        $signtool = (Get-Command signtool.exe -ErrorAction Stop).Source
        foreach ($native in $nativeFiles) {
            Sign-NativeFile $signtool $SigningCertificatePath $SigningCertificatePassword $TimestampUrl $native
            Assert-Signed $native $SigningSubject
        }
        $env:CSC_LINK = $SigningCertificatePath
        $env:CSC_KEY_PASSWORD = $SigningCertificatePassword
        Remove-Item Env:CSC_IDENTITY_AUTO_DISCOVERY -ErrorAction SilentlyContinue
    }

    if (Test-Path -LiteralPath $desktopPublicSkills) {
        Remove-Item -LiteralPath $desktopPublicSkills -Recurse -Force
    }
    Copy-Item -LiteralPath $publicSkillsStaging -Destination $desktopPublicSkills -Recurse

    Push-Location $desktopRoot
    try {
        Invoke-Native npm.cmd @("ci")
        Invoke-Native npm.cmd @("run", "build")
        if (Test-Path -LiteralPath $releaseRoot) { Remove-Item -LiteralPath $releaseRoot -Recurse -Force }
        Invoke-Native npx.cmd @(
            "electron-builder", "--win", "nsis", "--publish", "never",
            "--config.extraMetadata.catalystSourceCommit=$sourceCommit"
        )
    } finally { Pop-Location }

    Remove-Item -LiteralPath (Join-Path $releaseRoot "builder-debug.yml") -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Path $supportRoot -Force | Out-Null
    Copy-Item -LiteralPath $bundle -Destination (Join-Path $supportRoot "private-skills.bundle")
    if (Test-Path -LiteralPath $keys) {
        Copy-Item -LiteralPath $keys -Destination (Join-Path $supportRoot "skill-keys.json")
    }
    Copy-Item -LiteralPath (Join-Path $generatedProtocol "manifest.json") `
        -Destination (Join-Path $supportRoot "protocol-manifest.json")
    Copy-Item -LiteralPath (Join-Path $generatedProtocol "catalyst/manifest.json") `
        -Destination (Join-Path $supportRoot "catalyst-protocol-manifest.json")
    Copy-Item -LiteralPath (Join-Path $repoRoot "crates/catalyst-desktop-core/migrations") `
        -Destination (Join-Path $supportRoot "migrations") -Recurse
    [IO.File]::WriteAllText((Join-Path $supportRoot "source-commit.txt"), "$sourceCommit`n")
    [IO.File]::WriteAllText((Join-Path $supportRoot "product-version.txt"), "$productVersion`n")

    $protocol = Get-Content -LiteralPath (Join-Path $supportRoot "protocol-manifest.json") -Raw |
        ConvertFrom-Json
    $files = @(
        Get-ChildItem -LiteralPath $releaseRoot -Recurse -File |
            Where-Object { $_.Name -cne "release-manifest.json" } |
            ForEach-Object {
                [ordered]@{
                    path = Get-RelativeReleasePath $releaseRoot $_.FullName
                    length = $_.Length
                    sha512 = Get-Sha512Hex $_.FullName
                }
            } |
            Sort-Object path
    )
    $manifest = [ordered]@{
        schemaVersion = 1
        productVersion = $productVersion
        sourceCommit = $sourceCommit
        protocol = [ordered]@{
            privateProtocolVersion = $protocol.privateProtocolVersion
            schemaDigest = $protocol.schemaDigest
        }
        files = $files
    }
    [IO.File]::WriteAllText(
        (Join-Path $releaseRoot "release-manifest.json"),
        (($manifest | ConvertTo-Json -Depth 8) + "`n"),
        [Text.UTF8Encoding]::new($false)
    )

    $verifyScript = Join-Path $PSScriptRoot "verify-release.ps1"
    $verifyParameters = @{
        ReleaseDirectory = $releaseRoot
        ExpectedSourceCommit = $sourceCommit
        SigningSubject = $SigningSubject
    }
    if ($SkipSigning) { $verifyParameters.AllowUnsignedLocal = $true }
    & $verifyScript @verifyParameters
    if (-not $?) { throw "verify-release.ps1 failed" }
} finally {
    foreach ($name in $environmentNames) {
        [Environment]::SetEnvironmentVariable($name, $savedEnvironment[$name])
    }
    if (Test-Path -LiteralPath $desktopPublicSkills) {
        Remove-Item -LiteralPath $desktopPublicSkills -Recurse -Force
    }
}

Write-Output "DESKTOP_RELEASE=$releaseRoot"
