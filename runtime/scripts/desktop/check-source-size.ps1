[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$baselinePath = Join-Path $PSScriptRoot 'source-size-baseline.json'
$baselineObject = Get-Content -Raw -LiteralPath $baselinePath | ConvertFrom-Json
$baseline = @{}
$baselineObject.psobject.Properties | ForEach-Object { $baseline[$_.Name] = [int]$_.Value }
$violations = [Collections.Generic.List[string]]::new()

Get-ChildItem -LiteralPath $repoRoot -Recurse -File |
    Where-Object {
        $_.Extension -in @('.rs', '.ts', '.tsx') -and
        $_.FullName -notmatch '[\\/](node_modules|target|generated|migrations|fixtures|vendor|visual-baselines)[\\/]' -and
        $_.FullName -notmatch '[\\/]crates[\\/][^\\/]+[\\/]tests[\\/]'
    } |
    ForEach-Object {
        $relative = $_.FullName.Substring($repoRoot.Length + 1).Replace('\', '/')
        $lines = @(Get-Content -LiteralPath $_.FullName).Count
        if ($baseline.ContainsKey($relative)) {
            if ($lines -gt $baseline[$relative]) {
                $violations.Add("legacy file grew: $relative ($lines > $($baseline[$relative]))")
            }
            return
        }
        $limit = if ($_.Extension -eq '.rs') { 500 } else { 300 }
        if ($_.Name -match '^(index|main)\.(rs|ts|tsx)$') { $limit = 150 }
        if ($relative -eq 'apps/catalyst-desktop/src/renderer/app/App.tsx') { $limit = 250 }
        if ($lines -gt $limit) {
            $violations.Add("source file too large: $relative ($lines > $limit)")
        }
    }

if ($violations.Count -gt 0) {
    throw "Source-size architecture gate failed:`n$($violations -join "`n")"
}
Write-Output "Source-size architecture gate passed."
