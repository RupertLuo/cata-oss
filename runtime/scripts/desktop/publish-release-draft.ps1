[CmdletBinding()]
param(
    [string]$ReleaseDirectory = "apps/catalyst-desktop/release",
    [Parameter(Mandatory = $true)]
    [string]$SshHost,
    [Parameter(Mandatory = $true)]
    [string]$ReleaseId,
    [Parameter(Mandatory = $true)]
    [string]$MinimumSupportedVersion,
    [Parameter(Mandatory = $true)]
    [string]$ReleaseNotesFile,
    [string]$SigningSubject = "CN=Catalyst Software",
    [string]$MetadataOutput = "target/desktop-update-draft.json",
    [switch]$CriticalSecurity,
    [switch]$AllowUnsignedLocal,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

function Resolve-FromRoot([string]$Path, [string]$Root, [bool]$Directory) {
    $candidate = if ([IO.Path]::IsPathRooted($Path)) { $Path } else { Join-Path $Root $Path }
    $pathType = if ($Directory) { "Container" } else { "Leaf" }
    if (-not (Test-Path -LiteralPath $candidate -PathType $pathType)) {
        throw "required path is missing: $candidate"
    }
    return (Resolve-Path -LiteralPath $candidate).Path
}

function Read-LatestValue([string]$Body, [string]$Name) {
    $match = [regex]::Match($Body, "(?m)^$([regex]::Escape($Name)):\s*(.+?)\s*$")
    if (-not $match.Success) { throw "latest.yml is missing $Name" }
    return $match.Groups[1].Value.Trim("'", '"')
}

function Get-VersionParts([string]$Version) {
    $match = [regex]::Match($Version, '^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$')
    if (-not $match.Success) { throw "invalid semantic version: $Version" }
    return @(1..3 | ForEach-Object { [long]$match.Groups[$_].Value })
}

function Compare-Version([string]$Left, [string]$Right) {
    $leftParts = Get-VersionParts $Left
    $rightParts = Get-VersionParts $Right
    for ($index = 0; $index -lt 3; $index++) {
        if ($leftParts[$index] -lt $rightParts[$index]) { return -1 }
        if ($leftParts[$index] -gt $rightParts[$index]) { return 1 }
    }
    return 0
}

function Get-Sha512Hex([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA512).Hash.ToLowerInvariant()
}

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path
$release = Resolve-FromRoot $ReleaseDirectory $repoRoot $true
$notesPath = Resolve-FromRoot $ReleaseNotesFile $repoRoot $false
if ($SshHost -notmatch '^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$') { throw "invalid SSH host alias" }
if ($ReleaseId -notmatch '^[A-Za-z0-9._-]{1,255}$') { throw "invalid release ID" }
if ($AllowUnsignedLocal -and -not $DryRun) {
    throw "unsigned releases can only use dry-run draft generation"
}

$verify = Join-Path $PSScriptRoot "verify-release.ps1"
$verifyParameters = @{
    ReleaseDirectory = $release
    SigningSubject = $SigningSubject
}
if ($AllowUnsignedLocal) { $verifyParameters.AllowUnsignedLocal = $true }
& $verify @verifyParameters
if (-not $?) { throw "release verification failed" }

$manifest = Get-Content -LiteralPath (Join-Path $release "release-manifest.json") -Raw |
    ConvertFrom-Json
$version = [string]$manifest.productVersion
[void](Get-VersionParts $version)
if ((Compare-Version $MinimumSupportedVersion $version) -gt 0) {
    throw "minimum supported version cannot exceed release version"
}
$notes = [IO.File]::ReadAllText($notesPath)
if ($notes.Length -gt 32768) { throw "release notes exceed 32768 characters" }
$latest = Get-Content -LiteralPath (Join-Path $release "latest.yml") -Raw
$installerName = Read-LatestValue $latest "path"
if ($installerName -cne "Catalyst-Setup-$version.exe") {
    throw "installer artifact name does not match the release version"
}
$installer = Join-Path $release $installerName
$installerLength = (Get-Item -LiteralPath $installer).Length
$installerSha512 = Get-Sha512Hex $installer
$objectKey = "stable/$ReleaseId/$installerName"
$admin = Join-Path $repoRoot "ops/catalyst-skill-admin/catalyst-skill-admin.mjs"

if (-not $DryRun) {
    $keysPath = Join-Path $release "support/skill-keys.json"
    if (-not (Test-Path -LiteralPath $keysPath -PathType Leaf)) {
        throw "skill-keys.json is required before publishing a private Skill desktop release"
    }
    $keys = @(Get-Content -LiteralPath $keysPath -Raw | ConvertFrom-Json)
    if ($keys.Count -lt 1) { throw "skill-keys.json is empty" }
    # One call carries the whole release's key table, so a partial publish cannot
    # leave some Skills of this release unusable.
    & node $admin --ssh $SshHost release publish --keys $keysPath
    if ($LASTEXITCODE -ne 0) { throw "private Skill release publication failed" }
    $uploadOutput = & node $admin --ssh $SshHost update upload $ReleaseId `
        --release-directory $release | Out-String
    if ($LASTEXITCODE -ne 0) { throw "desktop update upload failed" }
    $receipt = $uploadOutput | ConvertFrom-Json
    if (
        $receipt.objectKey -cne $objectKey -or
        [long]$receipt.installerLength -ne $installerLength -or
        $receipt.installerSha512 -cne $installerSha512 -or
        $receipt.version -cne $version
    ) {
        throw "desktop update upload receipt does not match the verified release"
    }
}

$metadata = [ordered]@{
    release_id = $ReleaseId
    version = $version
    minimum_supported_version = $MinimumSupportedVersion
    release_notes = $notes
    object_key = $objectKey
    asset_length = $installerLength
    asset_sha512 = $installerSha512
    signing_subject = $SigningSubject
    critical_security = [bool]$CriticalSecurity
}
$metadataPath = if ([IO.Path]::IsPathRooted($MetadataOutput)) {
    $MetadataOutput
} else {
    Join-Path $repoRoot $MetadataOutput
}
New-Item -ItemType Directory -Path (Split-Path $metadataPath) -Force | Out-Null
[IO.File]::WriteAllText(
    $metadataPath,
    (($metadata | ConvertTo-Json -Depth 4) + "`n"),
    [Text.UTF8Encoding]::new($false)
)

if (-not $DryRun) {
    & node $admin --ssh $SshHost update draft-create --metadata $metadataPath
    if ($LASTEXITCODE -ne 0) { throw "desktop update draft creation failed" }
}
Write-Output "DESKTOP_UPDATE_DRAFT=$metadataPath"
