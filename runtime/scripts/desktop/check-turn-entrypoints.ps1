param(
    [string]$RepositoryRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\.."))
)

$ErrorActionPreference = "Stop"
$rendererRoot = Join-Path $RepositoryRoot "apps\catalyst-desktop\src\renderer"
$violations = Get-ChildItem -LiteralPath $rendererRoot -Recurse -File |
    Where-Object {
        $_.Extension -in ".ts", ".tsx" -and
        $_.FullName -notmatch "\\generated\\" -and
        $_.Name -notmatch "\.(test|spec)\.(ts|tsx)$"
    } |
    Select-String -Pattern '(?<!catalyst/)["'']turn/start["'']|native-turn-gateway'

if ($violations) {
    $violations | ForEach-Object {
        Write-Error "Direct native Turn entrypoint: $($_.Path):$($_.LineNumber): $($_.Line.Trim())"
    }
    exit 1
}

$gateway = Join-Path $rendererRoot "core\turns\catalyst-turn-gateway.ts"
if (-not (Test-Path -LiteralPath $gateway)) {
    Write-Error "Unified Catalyst Turn gateway is missing: $gateway"
    exit 1
}

Write-Output "Turn entrypoint check passed: Renderer uses catalyst/turn/start exclusively."
