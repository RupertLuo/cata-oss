[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
& node (Join-Path $PSScriptRoot 'generate-protocol.mjs')
if ($LASTEXITCODE -ne 0) {
    throw "Protocol generation failed with exit code $LASTEXITCODE."
}
