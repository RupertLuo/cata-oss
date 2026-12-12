#Requires -Version 5.1

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$script = Join-Path $PSScriptRoot "build-e2e-app-server.ps1"
$scriptBody = Get-Content -LiteralPath $script -Raw
$desktopPackagePath = Join-Path $PSScriptRoot "../../apps/catalyst-desktop/package.json"
$desktopPackage = Get-Content -LiteralPath $desktopPackagePath -Raw | ConvertFrom-Json
$desktopRoot = Split-Path -Parent $desktopPackagePath
$developmentLauncher = Join-Path $desktopRoot "scripts/run-development-desktop.mjs"
if ($desktopPackage.scripts.'prepare:app-server' -notmatch 'build-e2e-app-server\.ps1') {
    throw "Desktop development must prepare the encrypted app-server before launch."
}
if ($desktopPackage.scripts.prestart -ne 'npm run prepare:app-server') {
    throw "npm start must prepare the encrypted app-server before Electron launches."
}
if ($desktopPackage.scripts.predev -ne 'npm run prepare:app-server') {
    throw "npm run dev must prepare the encrypted app-server before Electron launches."
}
if ($desktopPackage.scripts.start -ne 'node scripts/run-development-desktop.mjs') {
    throw "npm start must use the deterministic development launcher."
}
if ($desktopPackage.scripts.dev -ne 'npm run build && node scripts/run-development-desktop.mjs') {
    throw "npm run dev must use the deterministic development launcher."
}
$previousAppServer = $env:CATALYST_APP_SERVER_EXECUTABLE
try {
    $env:CATALYST_APP_SERVER_EXECUTABLE = "C:\stale-worktree\catalyst-app-server.exe"
    $launcherOutput = (& node $developmentLauncher --print-config | Select-Object -Last 1)
    if ($LASTEXITCODE -ne 0) {
        throw "Development launcher configuration probe failed."
    }
    $launcherConfig = $launcherOutput | ConvertFrom-Json
    $expectedAppServer = [System.IO.Path]::GetFullPath((Join-Path $desktopRoot "../../target/debug/catalyst-app-server.exe"))
    if ($launcherConfig.appServerExecutable -cne $expectedAppServer) {
        throw "Development launcher must override stale inherited app-server paths."
    }
} finally {
    $env:CATALYST_APP_SERVER_EXECUTABLE = $previousAppServer
}
if ($scriptBody.IndexOf("assert-private-bundle-compatible.ps1", [StringComparison]::Ordinal) -lt 0) {
    throw "E2E app-server build must reject stale private Skill bundles."
}
if ($scriptBody.IndexOf("--metadata-only", [StringComparison]::Ordinal) -lt 0) {
    throw "E2E bundle inspection must avoid emitting private package descriptions."
}
if ($scriptBody.IndexOf("commonReleaseInput", [StringComparison]::Ordinal) -lt 0) {
    throw "worktree E2E builds must prefer the common repository release-input bundle over old releases."
}
$temporary = Join-Path ([System.IO.Path]::GetTempPath()) ("catalyst-bundle-resolution-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $temporary | Out-Null
$explicit = Join-Path $temporary "explicit.bundle"
$fromEnvironment = Join-Path $temporary "environment.bundle"
[System.IO.File]::WriteAllBytes($explicit, [byte[]](1, 2, 3))
[System.IO.File]::WriteAllBytes($fromEnvironment, [byte[]](4, 5, 6))
$previous = $env:CATALYST_PRIVATE_SKILLS_BUNDLE
try {
    $env:CATALYST_PRIVATE_SKILLS_BUNDLE = $fromEnvironment
    $resolvedExplicit = (& $script -BundlePath $explicit -ResolveOnly | Select-Object -Last 1)
    if ($resolvedExplicit -cne [System.IO.Path]::GetFullPath($explicit)) {
        throw "Explicit bundle path did not take precedence."
    }
    $resolvedEnvironment = (& $script -ResolveOnly | Select-Object -Last 1)
    if ($resolvedEnvironment -cne [System.IO.Path]::GetFullPath($fromEnvironment)) {
        throw "Environment bundle path was not resolved."
    }
} finally {
    $env:CATALYST_PRIVATE_SKILLS_BUNDLE = $previous
    Remove-Item -LiteralPath $temporary -Recurse -Force
}

Write-Output "e2e encrypted bundle resolution: ok"

