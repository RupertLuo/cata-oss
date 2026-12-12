#Requires -Version 5.1

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Destination,
    [string]$CacheDir = "",
    [string]$LockPath = "",
    [string]$RequirementsPath = "",
    [switch]$DryRun,
    [switch]$VerifyOnly
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"
$arguments = @(
    (Join-Path $PSScriptRoot "prepare-python-runtime.mjs"),
    "--platform", "windows-x64",
    "--destination", ([IO.Path]::GetFullPath($Destination))
)
if (-not [string]::IsNullOrWhiteSpace($CacheDir)) {
    $arguments += @("--cache-dir", ([IO.Path]::GetFullPath($CacheDir)))
}
if (-not [string]::IsNullOrWhiteSpace($LockPath)) {
    $arguments += @("--lock", ([IO.Path]::GetFullPath($LockPath)))
}
if (-not [string]::IsNullOrWhiteSpace($RequirementsPath)) {
    $arguments += @("--requirements", ([IO.Path]::GetFullPath($RequirementsPath)))
}
if ($DryRun) { $arguments += "--dry-run" }
if ($VerifyOnly) { $arguments += "--verify-only" }
& node @arguments
if ($LASTEXITCODE -ne 0) { throw "Python Runtime preparation failed" }
