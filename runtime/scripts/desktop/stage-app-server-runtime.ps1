#Requires -Version 5.1

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$AppServerExecutable,
    [string]$Destination = "",
    [string]$CacheDir = "",
    [string]$DestinationRoot = "",
    [string]$CacheRoot = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "../.."))
$appServerPath = if ([IO.Path]::IsPathRooted($AppServerExecutable)) {
    [IO.Path]::GetFullPath($AppServerExecutable)
} else {
    [IO.Path]::GetFullPath((Join-Path $repoRoot $AppServerExecutable))
}
if (-not (Test-Path -LiteralPath $appServerPath -PathType Leaf)) {
    throw "app-server executable is missing: $appServerPath"
}

$appServerDirectory = Split-Path -Parent $appServerPath
$runtimeDestination = if ([string]::IsNullOrWhiteSpace($Destination)) {
    Join-Path $appServerDirectory "runtime"
} elseif ([IO.Path]::IsPathRooted($Destination)) {
    [IO.Path]::GetFullPath($Destination)
} else {
    [IO.Path]::GetFullPath((Join-Path $repoRoot $Destination))
}
if ([string]::IsNullOrWhiteSpace($CacheDir)) {
    $CacheDir = Join-Path $repoRoot "target/document-runtime-cache"
}
if ([string]::IsNullOrWhiteSpace($DestinationRoot)) {
    $DestinationRoot = $appServerDirectory
}
if ([string]::IsNullOrWhiteSpace($CacheRoot)) {
    $CacheRoot = Join-Path $repoRoot "target"
}

$prepareScript = Join-Path $repoRoot "scripts/windows/prepare-document-runtime.ps1"
if (-not (Test-Path -LiteralPath $prepareScript -PathType Leaf)) {
    throw "managed document runtime preparation script is missing"
}

& $prepareScript `
    -Destination $runtimeDestination `
    -DestinationRoot $DestinationRoot `
    -CacheDir $CacheDir `
    -CacheRoot $CacheRoot
if ($LASTEXITCODE -ne 0) {
    throw "managed document runtime staging failed with exit code $LASTEXITCODE"
}

Write-Output "App-server runtime staged at $runtimeDestination"
