#Requires -Version 7.0

<#
.SYNOPSIS
Prepare one immutable Catalyst Desktop tag and dispatch CI.

.DESCRIPTION
This is the production operator entrypoint. It does not build Runtime, sign packages, download
artifacts, or contact the Mac runner. GitHub Actions owns the complete dual-platform lifecycle.
The command returns after printing the run URL unless -Wait is supplied.
#>

[CmdletBinding()]
param(
    [ValidatePattern('^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$')]
    [string]$DesktopVersion = "",
    [switch]$PackageOnly,
    [switch]$Wait,
    [switch]$Open,
    [string]$Repository = "RupertLuo/catalyst-workbench-private"
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$RepoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "../.."))

function Invoke-Checked {
    param([Parameter(Mandatory)][string]$Command, [Parameter(Mandatory)][string[]]$Arguments)
    & $Command @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "$Command $($Arguments -join ' ') failed with exit code $LASTEXITCODE"
    }
}

function Get-CommandText {
    param([Parameter(Mandatory)][string]$Command, [Parameter(Mandatory)][string[]]$Arguments)
    $lines = @(& $Command @Arguments 2>&1)
    if ($LASTEXITCODE -ne 0) {
        throw "$Command $($Arguments -join ' ') failed: $($lines -join [Environment]::NewLine)"
    }
    return ($lines -join [Environment]::NewLine).Trim()
}

function Test-RemoteTag {
    param([Parameter(Mandatory)][string]$Tag)
    $line = @(& git -C $RepoRoot ls-remote --tags origin "refs/tags/$Tag^{}" 2>$null)
    if (-not $line) { $line = @(& git -C $RepoRoot ls-remote --tags origin "refs/tags/$Tag" 2>$null) }
    if ($LASTEXITCODE -ne 0) { throw "could not query remote tag $Tag" }
    if (-not $line) { return $null }
    return (($line[0] -split '\s+')[0]).Trim()
}

function Get-NextPatch {
    param([Parameter(Mandatory)][string]$Version)
    if ($Version -notmatch '^(?<major>\d+)\.(?<minor>\d+)\.(?<patch>\d+)$') {
        throw "automatic version bump requires a plain X.Y.Z version; pass -DesktopVersion explicitly"
    }
    return "$($Matches.major).$($Matches.minor).$([int]$Matches.patch + 1)"
}

function Set-DesktopPackageVersion {
    param([Parameter(Mandatory)][string]$Version)
    $path = Join-Path $RepoRoot "apps/desktop/package.json"
    $raw = [IO.File]::ReadAllText($path)
    $updated = [Text.RegularExpressions.Regex]::Replace(
        $raw,
        '(?m)("version"\s*:\s*")[^"]+(")',
        "`${1}$Version`${2}",
        1
    )
    if ($updated -eq $raw) { throw "apps/desktop/package.json version field was not found" }
    [IO.File]::WriteAllText($path, $updated, [Text.UTF8Encoding]::new($false))
}

Write-Host "=== Desktop release preflight ===" -ForegroundColor Cyan
if (-not $IsWindows) { throw "release-desktop.ps1 must run interactively on the Windows signing runner" }
foreach ($tool in @("git", "gh", "node", "pwsh")) {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { throw "$tool is required" }
}
Invoke-Checked gh @("auth", "status")
$initialStatus = @(& git -C $RepoRoot status --porcelain)
if ($LASTEXITCODE -ne 0) { throw "could not inspect the working tree" }
if ($initialStatus.Count -gt 0) { throw "working tree must be clean" }
if ((Get-CommandText git @("-C", $RepoRoot, "branch", "--show-current")) -ne "main") {
    throw "desktop releases must run from main"
}
Invoke-Checked git @("-C", $RepoRoot, "fetch", "origin", "main", "--tags", "--quiet")
$head = Get-CommandText git @("-C", $RepoRoot, "rev-parse", "HEAD")
$origin = Get-CommandText git @("-C", $RepoRoot, "rev-parse", "origin/main")
if ($head -ne $origin) { throw "main must exactly match origin/main before release preparation" }
foreach ($required in @(
    "runtime/desktop-runtime.lock.json",
    "runtime/protocol-lock.json",
    "runtime/desktop-bundled-source.lock.json",
    "runtime/skill-release.lock.json",
    "runtime/funasr-release.lock.json"
)) {
    if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot $required) -PathType Leaf)) {
        throw "required release contract is missing: $required"
    }
}

$packagePath = Join-Path $RepoRoot "apps/desktop/package.json"
$currentVersion = (Get-Content -Raw -LiteralPath $packagePath | ConvertFrom-Json).version
$candidate = if ($DesktopVersion) { $DesktopVersion } else { $currentVersion }
$candidateTag = "desktop-v$candidate"
$candidateRemote = Test-RemoteTag $candidateTag
if (-not $DesktopVersion -and $candidateRemote) {
    & gh release view $candidateTag --repo $Repository --json tagName *> $null
    if ($LASTEXITCODE -eq 0) {
        $candidate = Get-NextPatch $currentVersion
        $candidateTag = "desktop-v$candidate"
        $candidateRemote = Test-RemoteTag $candidateTag
    }
}
if ($candidateRemote -and $candidateRemote -ne $head) {
    throw "$candidateTag already points at another commit; versions and published tags are immutable"
}

Write-Host "=== Validate immutable release inputs ===" -ForegroundColor Cyan
$originalPackage = [IO.File]::ReadAllText($packagePath)
try {
    if ($candidate -ne $currentVersion) { Set-DesktopPackageVersion $candidate }
    Invoke-Checked node @(
        (Join-Path $RepoRoot "scripts/release/verify-desktop-release-inputs.mjs"),
        "--root", $RepoRoot,
        "--tag", $candidateTag,
        "--release-status", "cross-platform-complete"
    )
} catch {
    [IO.File]::WriteAllText($packagePath, $originalPackage, [Text.UTF8Encoding]::new($false))
    throw
}

if (& git -C $RepoRoot status --porcelain -- apps/desktop/package.json) {
    Invoke-Checked git @("-C", $RepoRoot, "add", "apps/desktop/package.json")
    Invoke-Checked git @("-C", $RepoRoot, "commit", "-m", "chore(release): desktop v$candidate")
}
$commit = Get-CommandText git @("-C", $RepoRoot, "rev-parse", "HEAD")
$remainingStatus = @(& git -C $RepoRoot status --porcelain)
if ($LASTEXITCODE -ne 0) { throw "could not inspect release preparation changes" }
if ($remainingStatus.Count -gt 0) {
    throw "release preparation left unexpected working-tree changes"
}
$localTag = @(& git -C $RepoRoot rev-parse --verify --quiet "refs/tags/$candidateTag^{}" 2>$null)
if ($localTag -and $localTag[0].Trim() -ne $commit) { throw "$candidateTag exists locally at another commit" }
if (-not $localTag) { Invoke-Checked git @("-C", $RepoRoot, "tag", "-a", $candidateTag, "-m", "Catalyst Desktop $candidate") }
$remoteTag = Test-RemoteTag $candidateTag
if (-not $remoteTag) {
    Invoke-Checked git @("-C", $RepoRoot, "push", "--atomic", "origin", "HEAD:main", "refs/tags/$candidateTag")
} elseif ($remoteTag -ne $commit) {
    throw "$candidateTag changed remotely during preparation"
}

Write-Host "=== Dispatch production workflow ===" -ForegroundColor Cyan
$dispatchedAfter = [DateTimeOffset]::UtcNow.AddSeconds(-5)
Invoke-Checked gh @(
    "workflow", "run", "desktop-release.yml",
    "--repo", $Repository,
    "--ref", $candidateTag,
    "-f", "release_tag=$candidateTag",
    "-f", "release_ref=$commit",
    "-f", "package_only=$($PackageOnly.IsPresent.ToString().ToLowerInvariant())"
)

$run = $null
$deadline = [DateTimeOffset]::UtcNow.AddMinutes(3)
while (-not $run -and [DateTimeOffset]::UtcNow -lt $deadline) {
    $json = Get-CommandText gh @(
        "run", "list", "--repo", $Repository,
        "--workflow", "desktop-release.yml", "--event", "workflow_dispatch",
        "--commit", $commit, "--limit", "20",
        "--json", "databaseId,url,createdAt,headSha,status"
    )
    $run = @($json | ConvertFrom-Json | Where-Object {
        $_.headSha -eq $commit -and [DateTimeOffset]::Parse($_.createdAt) -ge $dispatchedAfter
    } | Sort-Object createdAt -Descending | Select-Object -First 1)
    if (-not $run) { Start-Sleep -Seconds 3 }
}
if (-not $run) { throw "workflow was dispatched but its run ID did not appear within three minutes" }
$runId = [string]$run[0].databaseId
$runUrl = [string]$run[0].url
$releaseUrl = "https://github.com/$Repository/releases/tag/$candidateTag"
Write-Host "Actions run: $runUrl" -ForegroundColor Green
Write-Host "Draft release: $releaseUrl" -ForegroundColor Green
Write-Host "Recovery workflows are historical break-glass tools; do not start them during the normal run."

if ($Open) {
    Start-Process $runUrl
    Start-Process $releaseUrl
}
if ($Wait) {
    Invoke-Checked gh @("run", "watch", $runId, "--exit-status", "--repo", $Repository)
}
