[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
& node (Join-Path $PSScriptRoot 'check-protocol.mjs')
if ($LASTEXITCODE -ne 0) {
    throw "Protocol verification failed with exit code $LASTEXITCODE."
}
