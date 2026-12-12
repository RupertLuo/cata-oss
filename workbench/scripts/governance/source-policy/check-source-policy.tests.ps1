#Requires -Version 5.1

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$checker = Join-Path $PSScriptRoot 'check-source-policy.ps1'
$root = Join-Path ([IO.Path]::GetTempPath()) ('catalyst-source-policy-' + [guid]::NewGuid().ToString('N'))

function Write-Utf8([string]$Path, [string]$Value) {
    $parent = Split-Path -Parent $Path
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
    [IO.File]::WriteAllText($Path, $Value, [Text.UTF8Encoding]::new($false))
}

function Invoke-Policy([string]$Fixture, [bool]$SkipErrorSurface = $false) {
    $stdout = Join-Path $Fixture 'stdout.txt'
    $stderr = Join-Path $Fixture 'stderr.txt'
    $arguments = @(
        '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $checker, '-Root', $Fixture
    )
    if ($SkipErrorSurface) { $arguments += '-SkipErrorSurfacePolicy' }
    $process = Start-Process -FilePath powershell.exe -ArgumentList $arguments `
        -Wait -PassThru -NoNewWindow -RedirectStandardOutput $stdout -RedirectStandardError $stderr
    return $process.ExitCode
}

try {
    $allowed = Join-Path $root 'allowed'
    Write-Utf8 (Join-Path $allowed 'docs/reference-records/reference.md') 'Codexia uses AGPL-3.0.'
    Write-Utf8 (Join-Path $allowed 'crates/client/src/lib.rs') 'pub struct JsonRpcClient;'
    Write-Utf8 (Join-Path $allowed 'crates/client/Cargo.toml') "[package]`nname = `"client`""
    Write-Utf8 (Join-Path $allowed 'apps/desktop/node_modules/third-party/LICENSE.txt') 'GNU AFFERO GENERAL PUBLIC LICENSE'
    Write-Utf8 (Join-Path $allowed 'apps/desktop/out/win-unpacked/LICENSES.chromium.html') 'GNU AFFERO GENERAL PUBLIC LICENSE'
    if ((Invoke-Policy $allowed $true) -ne 0) { throw 'Reference documentation and generic JSON-RPC must pass.' }

    $header = Join-Path $root 'header'
    Write-Utf8 (Join-Path $header 'crates/client/src/lib.rs') 'GNU AFFERO GENERAL PUBLIC LICENSE'
    if ((Invoke-Policy $header $true) -eq 0) { throw 'AGPL headers in production code must fail.' }
    if ((Get-Content (Join-Path $header 'stderr.txt') -Raw) -notmatch 'CW-SOURCE-002:crates/client/src/lib.rs') {
        throw 'AGPL violations must report their rule and relative path.'
    }

    $dependency = Join-Path $root 'dependency'
    Write-Utf8 (Join-Path $dependency 'crates/client/Cargo.toml') "[dependencies]`ncodexia-core = `"1`""
    if ((Invoke-Policy $dependency $true) -eq 0) { throw 'Codexia dependencies must fail.' }
    if ((Get-Content (Join-Path $dependency 'stderr.txt') -Raw) -notmatch 'CW-SOURCE-003:crates/client/Cargo.toml') {
        throw 'Dependency violations must report their rule and relative path.'
    }

    $asset = Join-Path $root 'asset'
    Write-Utf8 (Join-Path $asset 'apps/desktop/assets/codexia-logo.svg') '<svg />'
    if ((Invoke-Policy $asset $true) -eq 0) { throw 'Codexia-named production assets must fail.' }
    if ((Get-Content (Join-Path $asset 'stderr.txt') -Raw) -notmatch 'CW-SOURCE-001:apps/desktop/assets/codexia-logo.svg') {
        throw 'Asset violations must report their rule and relative path.'
    }

    $mutedError = Join-Path $root 'muted-error'
    Write-Utf8 (Join-Path $mutedError 'apps/desktop/src/action.ts') 'void userOperation().catch(() => undefined);'
    if ((Invoke-Policy $mutedError) -eq 0) { throw 'Muted production errors must fail.' }
    if ((Get-Content (Join-Path $mutedError 'stderr.txt') -Raw) -notmatch 'CW-ERROR-002:apps/desktop/src/action.ts:1') {
        throw 'Error-surface violations must report their stable rule, path, and line.'
    }
}
finally {
    if (Test-Path -LiteralPath $root) {
        Remove-Item -LiteralPath $root -Recurse -Force
    }
}

Write-Output 'Source policy tests passed.'
