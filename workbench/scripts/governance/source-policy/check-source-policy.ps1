#Requires -Version 5.1

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$Root,
    [switch]$SkipErrorSurfacePolicy
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$rootPath = [IO.Path]::GetFullPath($Root)
if (-not (Test-Path -LiteralPath $rootPath -PathType Container)) {
    throw 'Source policy root must be an existing directory.'
}

$violations = [Collections.Generic.List[object]]::new()
$textExtensions = @('.rs', '.ts', '.tsx', '.js', '.jsx', '.toml', '.json', '.css', '.scss', '.html', '.svg')
$desktopOutputRoot = (Join-Path $rootPath 'apps\desktop\out').TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar

function Add-Violation([string]$Rule, [string]$Path) {
    # Windows PowerShell 5.1 runs on .NET Framework, which does not expose
    # Path.GetRelativePath. Every reported path originates below $rootPath, so
    # trimming the validated root is both sufficient and CI-compatible.
    $relative = $Path.Substring($rootPath.Length).TrimStart(
        [IO.Path]::DirectorySeparatorChar,
        [IO.Path]::AltDirectorySeparatorChar
    ).Replace('\', '/')
    $violations.Add([pscustomobject]@{ rule = $Rule; path = $relative })
}

foreach ($name in @('apps', 'packages', 'crates')) {
    $productionRoot = Join-Path $rootPath $name
    if (-not (Test-Path -LiteralPath $productionRoot -PathType Container)) { continue }
    foreach ($file in Get-ChildItem -LiteralPath $productionRoot -Recurse -File) {
        if ($file.FullName -match '[\\/]node_modules[\\/]') { continue }
        if ($file.FullName.StartsWith($desktopOutputRoot, [StringComparison]::OrdinalIgnoreCase)) { continue }
        if ($file.Name -match '(?i)codexia') {
            Add-Violation 'CW-SOURCE-001' $file.FullName
        }
        if ($textExtensions -notcontains $file.Extension.ToLowerInvariant()) { continue }
        $text = [IO.File]::ReadAllText($file.FullName)
        if ($text -match '(?i)GNU\s+AFFERO\s+GENERAL\s+PUBLIC\s+LICENSE|AGPL-3\.0') {
            Add-Violation 'CW-SOURCE-002' $file.FullName
        }
        if ($text -match '(?i)\bcodexia(?:[-_][A-Za-z0-9_-]+)?\b') {
            Add-Violation 'CW-SOURCE-003' $file.FullName
        }
    }
}

if ($violations.Count -gt 0) {
    $violations |
        Sort-Object rule, path -Unique |
        ForEach-Object { [Console]::Error.WriteLine("$($_.rule):$($_.path)") }
    exit 1
}

if (-not $SkipErrorSurfacePolicy) {
    $errorSurfacePolicy = Join-Path $PSScriptRoot '..\error-surfaces\error-surface-policy.mjs'
    & node $errorSurfacePolicy $rootPath
    if ($LASTEXITCODE -ne 0) {
        exit $LASTEXITCODE
    }
}

Write-Output 'Independent source policy passed.'
