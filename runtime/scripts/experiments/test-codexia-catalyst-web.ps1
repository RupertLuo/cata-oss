param(
    [string]$CodexiaRoot = (Join-Path $PSScriptRoot '..\..\apps\codexia'),
    [string]$CatalystAppServer = (Join-Path $PSScriptRoot '..\..\target\debug\catalyst-app-server.exe')
)

$ErrorActionPreference = 'Stop'

$codexia = (Resolve-Path -LiteralPath $CodexiaRoot).Path
$catalyst = (Resolve-Path -LiteralPath $CatalystAppServer).Path

if (-not (Test-Path -LiteralPath $catalyst -PathType Leaf)) {
    throw "Catalyst app-server is not a file: $catalyst"
}

$previousCatalystAppServer = [Environment]::GetEnvironmentVariable(
    'CATALYST_APP_SERVER_BIN',
    [EnvironmentVariableTarget]::Process
)

try {
    $env:CATALYST_APP_SERVER_BIN = $catalyst
    Push-Location $codexia
    try {
        & cargo test -p codexia-codex --test catalyst_app_server_smoke -- --ignored --nocapture
        if ($LASTEXITCODE -ne 0) {
            throw "Codexia Catalyst JSON-RPC smoke test failed with exit code $LASTEXITCODE"
        }

        & cargo test -p codexia-web --test catalyst_headless_smoke -- --ignored --nocapture
        if ($LASTEXITCODE -ne 0) {
            throw "Codexia Catalyst headless Web smoke test failed with exit code $LASTEXITCODE"
        }
    }
    finally {
        Pop-Location
    }
}
finally {
    if ($null -eq $previousCatalystAppServer) {
        Remove-Item Env:CATALYST_APP_SERVER_BIN -ErrorAction SilentlyContinue
    }
    else {
        $env:CATALYST_APP_SERVER_BIN = $previousCatalystAppServer
    }
}

Write-Output 'codexia-catalyst-web: ok'
