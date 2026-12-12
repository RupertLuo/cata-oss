#Requires -Version 5.1

$ErrorActionPreference = "Stop"
$script = Get-Content -LiteralPath (Join-Path $PSScriptRoot "check-protocol.mjs") -Raw

if ($script -notmatch 'CARGO_TARGET_DIR') {
    throw "Protocol verification must isolate Cargo output from the runnable debug app-server."
}
if ($script -notmatch 'catalyst-protocol-target-') {
    throw "Protocol verification must use a disposable protocol target directory."
}

Write-Output "protocol verification target isolation: ok"
