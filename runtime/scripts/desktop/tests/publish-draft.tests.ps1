$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "../../..")).Path
$script = Join-Path $repoRoot "scripts/desktop/publish-release-draft.ps1"
if (-not (Test-Path -LiteralPath $script -PathType Leaf)) {
    throw "desktop draft publisher is missing"
}
$scriptBody = Get-Content -LiteralPath $script -Raw
foreach ($contract in @("skill-keys.json", "release publish")) {
    if ($scriptBody.IndexOf($contract, [StringComparison]::Ordinal) -lt 0) {
        throw "desktop draft publisher is missing private Skill publication: $contract"
    }
}
$release = Join-Path $repoRoot "apps/catalyst-desktop/release"
if (-not (Test-Path -LiteralPath (Join-Path $release "release-manifest.json"))) {
    throw "local release fixture is missing; run build-release.ps1 first"
}
$temporary = Join-Path ([IO.Path]::GetTempPath()) ("catalyst-draft-test-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $temporary | Out-Null
try {
    $notes = Join-Path $temporary "notes.txt"
    $metadata = Join-Path $temporary "desktop-update-draft.json"
    [IO.File]::WriteAllText($notes, "Release notes fixture")
    & $script `
        -ReleaseDirectory $release `
        -SshHost catalyst-prod `
        -ReleaseId release-test-1 `
        -MinimumSupportedVersion 0.1.0 `
        -ReleaseNotesFile $notes `
        -SigningSubject "CN=Catalyst Software" `
        -MetadataOutput $metadata `
        -AllowUnsignedLocal `
        -DryRun
    if (-not $?) { throw "dry-run draft publication failed" }
    $draft = Get-Content -LiteralPath $metadata -Raw | ConvertFrom-Json
    if (
        $draft.release_id -cne "release-test-1" -or
        $draft.version -cne "0.1.0" -or
        $draft.minimum_supported_version -cne "0.1.0" -or
        $draft.object_key -cne "stable/release-test-1/Catalyst-Setup-0.1.0.exe" -or
        $draft.asset_sha512 -notmatch '^[0-9a-f]{128}$' -or
        $draft.asset_length -lt 1 -or
        $draft.signing_subject -cne "CN=Catalyst Software" -or
        $draft.critical_security -ne $false
    ) {
        throw "draft metadata does not preserve the verified release identity"
    }
    if ((Get-Content -LiteralPath $metadata -Raw) -match 'feed|token|credential') {
        throw "draft metadata leaked a feed credential"
    }
} finally {
    Remove-Item -LiteralPath $temporary -Recurse -Force
}
Write-Output "Desktop draft publication tests passed."
