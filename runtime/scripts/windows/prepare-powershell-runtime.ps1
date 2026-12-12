#Requires -Version 5.1

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Destination,
    [Parameter(Mandatory = $true)][string]$CacheDir,
    [string]$LockPath = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "../.."))
if ([string]::IsNullOrWhiteSpace($LockPath)) {
    $LockPath = Join-Path $repoRoot "packaging/windows/powershell-runtime.lock.json"
}
Import-Module (Join-Path $PSScriptRoot "powershell-runtime.psm1") -Force -DisableNameChecking
Prepare-CatalystPowerShellRuntime `
    -Destination ([IO.Path]::GetFullPath($Destination)) `
    -CacheDir ([IO.Path]::GetFullPath($CacheDir)) `
    -LockPath ([IO.Path]::GetFullPath($LockPath))
