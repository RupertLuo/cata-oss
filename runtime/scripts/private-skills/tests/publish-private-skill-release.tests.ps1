#Requires -Version 7.0

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "../../.."))
$publisher = Join-Path $repoRoot "scripts/publish-private-skill-release.ps1"
$fixtureWorkbench = Join-Path ([IO.Path]::GetTempPath()) "catalyst-workbench-fixture"

if (-not (Test-Path -LiteralPath $publisher -PathType Leaf)) {
    throw "one-click Skill publisher is missing"
}

$output = @(
    & $publisher `
        -DryRun `
        -Tag "skills-v2026.07.15.2" `
        -ReleaseSequence 8 `
        -WorkbenchRoot $fixtureWorkbench
)
if ($LASTEXITCODE -ne 0) { throw "one-click Skill publisher dry run failed" }

$line = $output | Where-Object { $_ -like "SKILL_RELEASE_PLAN=*" } | Select-Object -Last 1
if ([string]::IsNullOrWhiteSpace($line)) { throw "dry run did not emit Skill Release plan" }
$plan = ($line.Substring("SKILL_RELEASE_PLAN=".Length)) | ConvertFrom-Json
if ($plan.tag -cne "skills-v2026.07.15.2" -or [long]$plan.releaseSequence -ne 8) {
    throw "dry run did not preserve explicit Skill Release identity"
}
if ($plan.workbenchRoot -cne [IO.Path]::GetFullPath($fixtureWorkbench)) {
    throw "dry run did not expose the Workbench integration target"
}
if ([int]$plan.minimumPrivateProtocolVersion -ne 40 -or
    [int]$plan.maximumPrivateProtocolVersion -ne 43) {
    throw "dry run did not expose the production Skill protocol range 40-43"
}

$mockRoot = Join-Path ([IO.Path]::GetTempPath()) ("catalyst-publisher-gh-" + [Guid]::NewGuid().ToString("N"))
$originalPath = $env:PATH
$originalMarker = $env:CATALYST_TEST_GH_RETRY_MARKER
try {
    New-Item -ItemType Directory -Path $mockRoot | Out-Null
    $marker = Join-Path $mockRoot "asset-attempted"
    $mockGh = Join-Path $mockRoot "gh.cmd"
    [IO.File]::WriteAllText($mockGh, @'
@echo off
set "request=%~2"
if "%request:~0,6%"=="repos/" (
  echo [{"tag_name":"skills-v2026.09.01.1","assets":[{"name":"private-skills-manifest.json","url":"https://api.github.test/assets/1"}]},{"tag_name":"skills-v2026.08.31.1","assets":[]}]
  exit /b 0
)
if not exist "%CATALYST_TEST_GH_RETRY_MARKER%" (
  type nul > "%CATALYST_TEST_GH_RETRY_MARKER%"
  echo simulated EOF 1>&2
  exit /b 1
)
echo {"releaseSequence":7}
'@, [Text.UTF8Encoding]::new($false))
    $env:PATH = "$mockRoot;$originalPath"
    $env:CATALYST_TEST_GH_RETRY_MARKER = $marker
    if ((Get-Command gh).Source -cne $mockGh) { throw "GitHub retry fixture was not installed" }

    $retryOutput = @(& $publisher -DryRun -WorkbenchRoot $fixtureWorkbench 3>&1)
    if ($LASTEXITCODE -ne 0) { throw "one-click Skill publisher did not recover from a transient GitHub read failure" }
    $retryLine = $retryOutput | Where-Object { $_ -is [string] -and $_ -like "SKILL_RELEASE_PLAN=*" } | Select-Object -Last 1
    if ([string]::IsNullOrWhiteSpace($retryLine)) { throw "retried dry run did not emit Skill Release plan" }
    $retryPlan = ($retryLine.Substring("SKILL_RELEASE_PLAN=".Length)) | ConvertFrom-Json
    if ([long]$retryPlan.releaseSequence -ne 8 -or -not (Test-Path -LiteralPath $marker -PathType Leaf)) {
        throw "one-click Skill publisher did not retry the historical manifest read"
    }
} finally {
    $env:PATH = $originalPath
    $env:CATALYST_TEST_GH_RETRY_MARKER = $originalMarker
    Remove-Item -LiteralPath $mockRoot -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Output "publish-private-skill-release: ok"
