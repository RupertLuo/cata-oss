$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
$script = Join-Path $repoRoot 'scripts\desktop\build-e2e-app-server.ps1'
$compatibilityScript = Join-Path $repoRoot 'scripts\desktop\assert-private-bundle-compatible.ps1'
# This is a resolver/metadata contract, not a Desktop E2E or a build.
$fixtureRoot = Join-Path ([IO.Path]::GetTempPath()) ('catalyst-bundle-compatibility-' + [guid]::NewGuid().ToString('N'))
$previousBundle = $env:CATALYST_PRIVATE_SKILLS_BUNDLE
$previousLocation = Get-Location
$completed = 0

try {
    # Copy the actual resolver into an isolated worktree layout. Its default
    # remains target/release-input; no existing release input is read or changed.
    $resolverRoot = Join-Path $fixtureRoot 'scripts/desktop'
    New-Item -ItemType Directory -Force -Path $resolverRoot | Out-Null
    $isolatedScript = Join-Path $resolverRoot 'build-e2e-app-server.ps1'
    Copy-Item -LiteralPath $script -Destination $isolatedScript
    $worktreeBundle = Join-Path $fixtureRoot 'target/release-input/private-skills.bundle'
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $worktreeBundle) | Out-Null
    [IO.File]::WriteAllBytes($worktreeBundle, [byte[]](1, 2, 3))
    $env:CATALYST_PRIVATE_SKILLS_BUNDLE = $null
    Set-Location -LiteralPath $fixtureRoot
    $shellExecutable = (Get-Process -Id $PID).Path
    $resolved = (& $shellExecutable -NoProfile -File $isolatedScript -ResolveOnly).Trim()
    if ($LASTEXITCODE -ne 0) { throw "bundle resolver exited with $LASTEXITCODE" }
    if ([IO.Path]::GetFullPath($resolved) -ne [IO.Path]::GetFullPath($worktreeBundle)) {
        throw "default bundle must come from the current fixture worktree: $resolved"
    }
    $completed++
    Write-Output 'PASS: default bundle resolves from its own worktree.'

    $catalogRoot = Join-Path $fixtureRoot 'skills'
    $skillRoot = Join-Path $catalogRoot 'alpha'
    New-Item -ItemType Directory -Force -Path $skillRoot | Out-Null
    [IO.File]::WriteAllText(
        (Join-Path $catalogRoot 'catalog.toml'),
        'schema_version = 1' + [Environment]::NewLine +
        'packages = [{ id = "alpha", path = "alpha", kind = "skill", origin = "catalyst", exposure = "user" }]'
    )
    [IO.File]::WriteAllText(
        (Join-Path $skillRoot 'catalyst-skill.toml'),
        'schema_version = 1' + [Environment]::NewLine +
        'skill_id = "alpha"' + [Environment]::NewLine +
        'version = "1.2.3"' + [Environment]::NewLine +
        'required_capability = "skill.alpha"'
    )
    $compatibleInspect = Join-Path $fixtureRoot 'compatible.json'
    [IO.File]::WriteAllText($compatibleInspect, '[{"skill_id":"alpha","version":"1.2.3"}]')
    & $compatibilityScript -CatalogRoot $catalogRoot -InspectJson $compatibleInspect
    $completed++
    Write-Output 'PASS: compatible metadata is accepted.'

    $staleInspect = Join-Path $fixtureRoot 'stale.json'
    [IO.File]::WriteAllText($staleInspect, '[]')
    $rejection = $null
    try {
        & $compatibilityScript -CatalogRoot $catalogRoot -InspectJson $staleInspect
    } catch {
        $rejection = $_.Exception.Message
    }
    if ($rejection -cne 'private bundle catalog count does not match the current source catalog') {
        throw "expected stale metadata rejection, received: $rejection"
    }
    $completed++
    Write-Output 'PASS: stale metadata is rejected by the compatibility checker.'
}

finally {
    Set-Location -LiteralPath $previousLocation.Path
    $env:CATALYST_PRIVATE_SKILLS_BUNDLE = $previousBundle
    if (Test-Path -LiteralPath $fixtureRoot) {
        Remove-Item -LiteralPath $fixtureRoot -Recurse -Force
    }
}
if ($completed -ne 3 -or (Test-Path -LiteralPath $fixtureRoot)) {
    throw "bundle contract incomplete or fixture cleanup failed: $completed/3"
}
$global:LASTEXITCODE = 0
Write-Output "Bundle resolver/metadata contract: $completed passed; fixture removed."
