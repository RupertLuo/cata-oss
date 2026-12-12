$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$revision = "b07c6f718cbcc5b99551dfa1175fb569eb0a302f"
$repositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$codexRoot = [IO.Path]::GetFullPath((Join-Path $repositoryRoot "../codex"))
$expectedManifest = [IO.Path]::GetFullPath((
    Join-Path $repositoryRoot "crates/catalyst-app-server/../../../codex/codex-rs/core/Cargo.toml"
))

if ([string]::IsNullOrWhiteSpace($env:CATALYST_SUBMODULE_TOKEN)) {
    throw "CATALYST_SUBMODULE_TOKEN is required for the private dependency checkout"
}
if (Test-Path -LiteralPath $codexRoot) {
    throw "Sibling Codex checkout path already exists: $codexRoot"
}

$env:GH_TOKEN = $env:CATALYST_SUBMODULE_TOKEN
try {
    gh repo clone RupertLuo/codex $codexRoot -- --no-checkout --filter=blob:none
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    git -C $codexRoot checkout --detach $revision
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
    Remove-Item Env:GH_TOKEN -ErrorAction SilentlyContinue
}

$actualRevision = (& git -C $codexRoot rev-parse HEAD | Out-String).Trim()
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if (-not [string]::Equals($actualRevision, $revision, [StringComparison]::Ordinal)) {
    throw "Expected Codex $revision, got $actualRevision"
}
if (-not (Test-Path -LiteralPath $expectedManifest -PathType Leaf)) {
    throw "Sibling Codex path does not resolve from Catalyst manifests: $expectedManifest"
}

Write-Output "Pinned sibling Codex checkout verified: $actualRevision"
