#Requires -Version 5.1

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "../../.."))
# The Release HPKE public key that used to be pinned here is no longer an input to anything:
# bundle format 4 seals the data key with one XChaCha20-Poly1305 layer and ships it to the
# authorization service in plaintext over SSH, so there is no Release keypair to encrypt to.
# `config/private-skills/production-release-public-key.json` is kept only so a format 3 build can
# still be checked out and run; nothing in the current release path reads it, and asserting its
# identity would guard a step that no longer exists.
$documents = @(
    "README.md",
    "docs/windows/DEVELOPMENT.md",
    "docs/macos/DEVELOPMENT.md",
    "docs/private-skills/RELEASE.md",
    "docs/runtime/RELEASE.md"
)
$contents = foreach ($relative in $documents) {
    $path = Join-Path $repoRoot $relative
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "release document is missing: $relative" }
    Get-Content -LiteralPath $path -Raw
}
$combined = $contents -join "`n"
foreach ($required in @(
    "runtime-v0.1.0-dev.1",
    "skills-v2026.07.11.1",
    "windows-x64",
    "darwin-arm64",
    "darwin-x64",
    "CATALYST_SKILL_SIGNING_PRIVATE_KEY",
    "macOS",
    "Pre-release",
    "build-runtime-release.ps1",
    "build-runtime-release.sh",
    "build-skill-release.ps1",
    # The name every script in the repository actually has. The old contract asked for
    # "verify-skill-release.ps1", which no file has ever been called.
    "verify-ib-skill-release.ps1",
    # The single-command publish path must stay documented: doing its steps by hand is how a
    # release ends up published without the re-download verification.
    "publish-private-skill-release.ps1"
)) {
    if (-not $combined.Contains($required)) { throw "release documents are missing contract: $required" }
}
foreach ($forbidden in @(
    "CATALYST_PRIVATE_SKILLS_BUNDLE=<encrypted-bundle>",
    "recompile App Server after every Skill change",
    "write the signing private key to disk",
    # Retired with bundle format 4. Each of these is a flag or file the current scripts reject.
    "-ReleasePublicKey",
    "-SigningPublicKey",
    "-SigningKeyId",
    "sign-release-manifest.yml",
    "sign-skill-release.mjs"
)) {
    if ($combined.Contains($forbidden)) { throw "release documents contain retired or unsafe guidance: $forbidden" }
}

$signingWorkflow = Get-Content -LiteralPath (Join-Path $repoRoot ".github/workflows/sign-runtime-manifest.yml") -Raw
$workflowFiles = @(Get-ChildItem -LiteralPath (Join-Path $repoRoot ".github/workflows") -File)
if ($workflowFiles.Count -ne 1 -or $workflowFiles[0].Name -cne "sign-runtime-manifest.yml") {
    throw "only the on-demand Runtime manifest signing workflow may remain"
}
# Skill Releases are not signed; the workflow must not grow a Skill path back.
if ($signingWorkflow.Contains("sign-skill-release.mjs")) {
    throw "signing workflow must not sign Skill Releases"
}
if (-not $signingWorkflow.Contains("scripts/runtime/sign-runtime-manifest.mjs")) {
    throw "signing workflow must sign through scripts/runtime/sign-runtime-manifest.mjs"
}
foreach ($required in @("workflow_dispatch", "CATALYST_SKILL_SIGNING_PRIVATE_KEY", "gh release download", "gh release upload")) {
    if (-not $signingWorkflow.Contains($required)) { throw "minimal signing workflow is missing contract: $required" }
}
foreach ($required in @('for ($attempt = 1; $attempt -le 5; $attempt++)', 'Start-Sleep -Seconds (2 * $attempt)')) {
    if (-not $signingWorkflow.Contains($required)) { throw "signing workflow must retry transient GitHub transfer failures: $required" }
}
foreach ($required in @("self-hosted", "Windows", "X64", "catalyst-signing", "shell: pwsh", "git config --global core.longpaths true")) {
    if (-not $signingWorkflow.Contains($required)) { throw "self-hosted signing workflow is missing contract: $required" }
}
foreach ($forbidden in @("push:", "cargo build", "cargo test")) {
    if ($signingWorkflow.Contains($forbidden)) { throw "minimal signing workflow contains expensive or automatic trigger: $forbidden" }
}
if ($signingWorkflow.Contains("ubuntu-latest")) { throw "signing workflow must not use billable GitHub-hosted runners" }

$macDevelopment = Get-Content -LiteralPath (Join-Path $repoRoot "docs/macos/DEVELOPMENT.md") -Raw
foreach ($required in @(
    # The revision is deliberately NOT pinned here: it drifts with every Runtime release, and the
    # authoritative value is the manifest's `codexRevision`. Pinning it in a test is how the doc
    # ended up advertising an expired commit.
    "git -C ../codex checkout <codexRevision>",
    "runtime-manifest-darwin-`$arch.json",
    "runtime-manifest-darwin-`$arch.sig",
    "catalyst-runtime-darwin-`$arch-0.1.0-dev.1.zip",
    "gh workflow run sign-runtime-manifest.yml",
    "gh release upload runtime-v0.1.0-dev.1",
    "gh release download runtime-v0.1.0-dev.1",
    "zip -qr"
    "MinimumPrivateProtocolVersion 40"
    "MaximumPrivateProtocolVersion 43"
    "private-skills/RELEASE.md"
)) {
    if (-not $macDevelopment.Contains($required)) { throw "macOS release handoff is missing contract: $required" }
}
if ($macDevelopment.Contains("PrivateProtocolVersion 37")) {
    throw "macOS release handoff still advertises private protocol 37"
}
if ($macDevelopment.Contains('(cd "$root" && zip -qry')) {
    throw "macOS Runtime ZIP must dereference Node symlinks for the safe installer"
}

Write-Output "release-docs: ok"
