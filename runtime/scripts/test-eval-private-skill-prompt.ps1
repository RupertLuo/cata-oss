#Requires -Version 5.1

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$scriptPath = Join-Path $PSScriptRoot "eval-private-skill-prompt.ps1"
$source = [IO.File]::ReadAllText($scriptPath, [Text.Encoding]::UTF8)

if ($source -notmatch '\$startInfo\.Arguments\s*=\s*"--listen stdio://"') {
    throw "private prompt eval must launch the production app-server CLI"
}
if ($source.Contains("--disable-plugin-startup-tasks-for-tests")) {
    throw "private prompt eval must not depend on a test-only app-server flag"
}

Write-Output "Private prompt eval production CLI contract passed."
