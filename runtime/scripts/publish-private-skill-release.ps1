#Requires -Version 7.0

[CmdletBinding()]
param(
    [switch]$DryRun,
    [string]$Tag = "",
    [long]$ReleaseSequence = 0,
    [string]$SshHost = "catalyst-prod",
    [string]$WorkbenchRoot = "",
    [switch]$SkipWorkbenchUpdate
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$Repository = "RupertLuo/catalyst-codex-private"
$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$identityTool = Join-Path $repoRoot "scripts/private-skills/release-identity.mjs"
$builder = Join-Path $repoRoot "scripts/build-private-release.ps1"
$verifier = Join-Path $repoRoot "scripts/private-skills/verify-ib-skill-release.ps1"
$admin = Join-Path $repoRoot "ops/catalyst-skill-admin/catalyst-skill-admin.mjs"
. (Join-Path $repoRoot "scripts/runtime/json-contract.ps1")
$compatibility = Read-CatalystReleaseCompatibility (Join-Path $repoRoot "scripts/runtime/release-compatibility.json")

function Invoke-GhText {
    param([Parameter(Mandatory = $true)][string[]]$Arguments)

    $output = @(& gh @Arguments 2>&1)
    if ($LASTEXITCODE -ne 0) {
        throw "gh $($Arguments -join ' ') failed: $($output -join [Environment]::NewLine)"
    }
    return ($output -join [Environment]::NewLine)
}

function Invoke-GhReadText {
    param(
        [Parameter(Mandatory = $true)][string[]]$Arguments,
        [Parameter(Mandatory = $true)][string]$Description
    )

    for ($attempt = 1; $attempt -le 5; $attempt++) {
        $output = @(& gh @Arguments 2>&1)
        if ($LASTEXITCODE -eq 0) {
            return ($output -join [Environment]::NewLine)
        }
        if ($attempt -lt 5) {
            Write-Warning "$Description attempt $attempt failed; retrying"
            Start-Sleep -Seconds (2 * $attempt)
        }
    }
    throw "$Description failed after 5 attempts"
}

function Get-SkillReleaseRecords {
    $raw = Invoke-GhReadText `
        -Arguments @("api", "repos/$Repository/releases?per_page=100") `
        -Description "Skill Release metadata read"
    $releases = @($raw | ConvertFrom-Json)
    $skillReleases = @($releases | Where-Object { [string]$_.tag_name -match '^skills-v\d{4}\.\d{2}\.\d{2}\.\d+$' })
    Write-Host "Reading $($skillReleases.Count) historical Skill Release manifests (4 at a time)..."
    $records = @($skillReleases | ForEach-Object -ThrottleLimit 4 -Parallel {
        $release = $_
        $tagName = [string]$release.tag_name
        $manifestAsset = @($release.assets | Where-Object { $_.name -ceq "private-skills-manifest.json" }) | Select-Object -First 1
        $sequence = $null
        $errorCode = $null
        if ($null -ne $manifestAsset) {
            $manifestText = $null
            for ($attempt = 1; $attempt -le 5; $attempt++) {
                $output = @(& gh "api" ([string]$manifestAsset.url) "-H" "Accept: application/octet-stream" 2>&1)
                if ($LASTEXITCODE -eq 0) {
                    $manifestText = $output -join [Environment]::NewLine
                    break
                }
                if ($attempt -lt 5) {
                    Write-Warning "Skill Release manifest read for $tagName attempt $attempt failed; retrying"
                    Start-Sleep -Seconds (2 * $attempt)
                }
            }
            if ($null -eq $manifestText) {
                $errorCode = "download"
            } else {
                try {
                    $sequence = ($manifestText | ConvertFrom-Json).releaseSequence
                } catch {
                    $errorCode = "invalid"
                }
            }
        }
        [pscustomobject]@{
            tag = $tagName
            releaseSequence = $sequence
            errorCode = $errorCode
        }
    })
    $failed = $records | Where-Object { $null -ne $_.errorCode } | Select-Object -First 1
    if ($null -ne $failed) {
        if ($failed.errorCode -ceq "invalid") {
            throw "Skill Release $($failed.tag) has an invalid private-skills-manifest.json"
        }
        throw "Skill Release manifest read for $($failed.tag) failed after 5 attempts"
    }
    Write-Host "Historical Skill Release manifest scan complete."
    return @($records | Select-Object tag, releaseSequence)
}

function Resolve-ReleaseIdentity {
    if (($Tag.Length -eq 0) -xor ($ReleaseSequence -eq 0)) {
        throw "Tag and ReleaseSequence must be provided together, or both omitted for automatic allocation"
    }
    if ($Tag.Length -gt 0) {
        if ($Tag -notmatch '^skills-v\d{4}\.\d{2}\.\d{2}\.\d+$' -or $ReleaseSequence -lt 1) {
            throw "Tag must use skills-vYYYY.MM.DD.N and ReleaseSequence must be positive"
        }
        return [pscustomobject]@{ tag = $Tag; releaseSequence = $ReleaseSequence }
    }

    $date = (Get-Date).ToString("yyyy-MM-dd")
    $records = @(Get-SkillReleaseRecords)
    $json = ConvertTo-Json -InputObject $records -Compress -Depth 4
    $identityText = $json | & node $identityTool --date $date
    if ($LASTEXITCODE -ne 0) { throw "failed to allocate next Skill Release identity" }
    return ($identityText | ConvertFrom-Json)
}

function Get-RequiredCapabilities {
    # Read-only preflight: collect every `required_capability` the release will
    # ship, from the source catalog and each Skill's catalyst-skill.toml. Experts
    # all require `catalyst.access`. This is informational only — it surfaces the
    # capabilities that must already exist in the production auth database so the
    # "envelope publish rejected because the capability is missing on prod" trap
    # is visible before anything is published.
    $skillsRoot = Join-Path $repoRoot "skills"
    $catalogPath = Join-Path $skillsRoot "catalog.toml"
    $capabilities = [System.Collections.Generic.SortedSet[string]]::new()
    if (-not (Test-Path -LiteralPath $catalogPath -PathType Leaf)) {
        return @()
    }
    $catalogText = Get-Content -LiteralPath $catalogPath -Raw
    foreach ($match in [regex]::Matches($catalogText, '\{[^}]*\}')) {
        $entry = $match.Value
        $kindMatch = [regex]::Match($entry, 'kind\s*=\s*"([^"]+)"')
        $pathMatch = [regex]::Match($entry, 'path\s*=\s*"([^"]+)"')
        if (-not $kindMatch.Success -or -not $pathMatch.Success) { continue }
        if ($kindMatch.Groups[1].Value -eq "expert") {
            [void]$capabilities.Add("catalyst.access")
            continue
        }
        $tomlPath = Join-Path $skillsRoot (Join-Path $pathMatch.Groups[1].Value "catalyst-skill.toml")
        if (Test-Path -LiteralPath $tomlPath -PathType Leaf) {
            $capMatch = [regex]::Match((Get-Content -LiteralPath $tomlPath -Raw), 'required_capability\s*=\s*"([^"]+)"')
            if ($capMatch.Success) { [void]$capabilities.Add($capMatch.Groups[1].Value) }
        }
    }
    return @($capabilities)
}

foreach ($path in @($identityTool, $builder, $verifier, $admin)) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
        throw "one-click Skill release input is missing: $path"
    }
}
if ($SshHost -notmatch '^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$') {
    throw "SshHost must be a configured SSH host alias"
}
if ([string]::IsNullOrWhiteSpace($WorkbenchRoot)) {
    $WorkbenchRoot = Join-Path (Split-Path $repoRoot -Parent) "catalyst-workbench-private"
}
$WorkbenchRoot = [IO.Path]::GetFullPath($WorkbenchRoot)

$identity = Resolve-ReleaseIdentity
$requiredCapabilities = @()
try {
    $requiredCapabilities = @(Get-RequiredCapabilities)
} catch {
    Write-Warning "could not enumerate required Skill capabilities for the prod-auth preflight: $_"
}
$plan = [ordered]@{
    tag = [string]$identity.tag
    releaseSequence = [long]$identity.releaseSequence
    minimumPrivateProtocolVersion = [int]$compatibility.minimumSkillPrivateProtocolVersion
    maximumPrivateProtocolVersion = [int]$compatibility.maximumSkillPrivateProtocolVersion
    workbenchRoot = $WorkbenchRoot
    sshHost = $SshHost
    requiredCapabilities = $requiredCapabilities
}
Write-Output ("SKILL_RELEASE_PLAN=" + ($plan | ConvertTo-Json -Compress))
Write-Output ""
Write-Output "PROD AUTH PREREQUISITE: every capability below must already be deployed to the"
Write-Output "catalyst-skill-auth database on '$SshHost' (apply its migrations via deploy.sh)."
Write-Output "The data key publish step is rejected for any capability the prod DB is missing:"
foreach ($capability in $requiredCapabilities) { Write-Output ("  - " + $capability) }
Write-Output ""
if ($DryRun) {
    Write-Output "DRY_RUN: no GitHub Release, production data key, or Workbench lock was changed."
    exit 0
}

$verifyRoot = Join-Path ([IO.Path]::GetTempPath()) ("catalyst-skill-verify-" + [Guid]::NewGuid().ToString("N"))
$outputRoot = Join-Path $repoRoot ("target/skill-release/" + $identity.tag)
$draftCreated = $false

try {
    Invoke-GhText @("auth", "status", "-h", "github.com") | Out-Null
    & node $admin "--ssh" $SshHost "invite" "list" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "production Skill authorization helper preflight failed" }

    Invoke-GhText @(
        "release", "create", [string]$identity.tag,
        "--repo", $Repository,
        "--draft", "--prerelease",
        "--title", [string]$identity.tag,
        "--notes", "Automated Catalyst private Skill prerelease"
    ) | Out-Null
    $draftCreated = $true

    & $builder `
        -SshHost $SshHost `
        -SkillsSource (Join-Path $repoRoot "skills") `
        -OutputDir $outputRoot `
        -ReleaseId $identity.tag `
        -ReleaseSequence ([long]$identity.releaseSequence) `
        -MinimumAppServerVersion "0.1.0" `
        -MaximumAppServerVersion "0.1.0" `
        -MinimumPrivateProtocolVersion ([int]$compatibility.minimumSkillPrivateProtocolVersion) `
        -MaximumPrivateProtocolVersion ([int]$compatibility.maximumSkillPrivateProtocolVersion)
    if ($LASTEXITCODE -ne 0) { throw "private Skill build or key publication failed" }

    $clientRoot = Join-Path $outputRoot "client"
    Invoke-GhText @(
        "release", "upload", [string]$identity.tag,
        (Join-Path $clientRoot "private-skills.bundle"),
        (Join-Path $clientRoot "private-skills-manifest.json"),
        "--repo", $Repository, "--clobber"
    ) | Out-Null

    # Re-download into a clean directory: what the launcher will install is the
    # published asset, not the local build output.
    New-Item -ItemType Directory -Path $verifyRoot -Force | Out-Null
    Invoke-GhReadText `
        -Arguments @("release", "download", [string]$identity.tag, "--repo", $Repository, "--dir", $verifyRoot, "--clobber") `
        -Description "published Skill Release download" | Out-Null
    & $verifier `
        -SkillsRoot (Join-Path $repoRoot "skills") `
        -BundlePath (Join-Path $verifyRoot "private-skills.bundle") `
        -ReleaseSequence ([long]$identity.releaseSequence)
    if (-not $?) { throw "production Skill Release verification failed" }

    Invoke-GhText @("release", "edit", [string]$identity.tag, "--repo", $Repository, "--draft=false", "--prerelease") | Out-Null

    if (-not $SkipWorkbenchUpdate) {
        if (-not (Test-Path -LiteralPath (Join-Path $WorkbenchRoot "package.json") -PathType Leaf)) {
            throw "WorkbenchRoot is not a Catalyst Workbench checkout: $WorkbenchRoot"
        }
        Push-Location $WorkbenchRoot
        try {
            & pnpm "release-locks:update" "--" "--skill-tag" ([string]$identity.tag)
            if ($LASTEXITCODE -ne 0) { throw "Workbench Skill lock update failed" }
            & pnpm "check:development-locks"
            if ($LASTEXITCODE -ne 0) { throw "Workbench lock verification failed" }
        } finally {
            Pop-Location
        }
    }

    Write-Output "SKILL_RELEASE_PUBLISHED=$($identity.tag)"
} catch {
    if ($draftCreated) {
        Write-Warning "Skill Release $($identity.tag) remains a GitHub Draft for diagnosis; it was not promoted."
    }
    throw
} finally {
    # The key table is secret material; it must not outlive the publish step.
    Remove-Item -LiteralPath (Join-Path $outputRoot "authorization") -Recurse -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $verifyRoot -Recurse -Force -ErrorAction SilentlyContinue
}
