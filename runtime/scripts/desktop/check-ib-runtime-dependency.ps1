[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$desktopRoot = Join-Path $repoRoot 'apps\catalyst-desktop'
$violations = [Collections.Generic.List[string]]::new()
$runtimeFiles = @(
    (Join-Path $desktopRoot 'package.json'),
    (Join-Path $desktopRoot 'vite.config.ts'),
    (Join-Path $desktopRoot 'vite.main.config.ts'),
    (Join-Path $desktopRoot 'vite.preload.config.ts')
)
$runtimeFiles += Get-ChildItem -LiteralPath (Join-Path $desktopRoot 'src') -Recurse -File -Include *.ts,*.tsx,*.js,*.cjs,*.mjs
$runtimeFiles += Get-ChildItem -LiteralPath (Join-Path $repoRoot 'scripts\desktop') -File -Include *.ps1,*.mjs |
    Where-Object { $_.Name -ne 'check-ib-runtime-dependency.ps1' }

foreach ($file in $runtimeFiles) {
    $path = if ($file -is [IO.FileInfo]) { $file.FullName } else { [string]$file }
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { continue }
    $contents = Get-Content -LiteralPath $path -Raw
    if ($contents -match '(?i)(?:IB-Tools|IB[\\/]Tools)') {
        $relative = [IO.Path]::GetRelativePath($repoRoot, $path).Replace('\', '/')
        $violations.Add("$relative contains an IB-Tool runtime reference")
    }
}

if ($violations.Count -gt 0) {
    throw "IB-Tool runtime dependency check failed:`n$($violations -join "`n")"
}
Write-Output 'IB-Tool runtime dependency check passed.'
