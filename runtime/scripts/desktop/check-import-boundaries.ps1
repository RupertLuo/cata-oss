[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$featuresRoot = Join-Path $repoRoot 'apps\catalyst-desktop\src\renderer\features'
$rendererRoot = Join-Path $repoRoot 'apps\catalyst-desktop\src\renderer'
$violations = [Collections.Generic.List[string]]::new()
$importPattern = '(?:from\s+|import\s*)["'']([^"'']+)["'']'

Get-ChildItem -LiteralPath $featuresRoot -Recurse -File -Include *.ts,*.tsx |
    ForEach-Object {
        $source = $_
        $sourceRelative = $source.FullName.Substring($featuresRoot.Length + 1).Replace('\', '/')
        $sourceFeature = $sourceRelative.Split('/')[0]
        $contents = Get-Content -Raw -LiteralPath $source.FullName
        foreach ($match in [regex]::Matches($contents, $importPattern)) {
            $specifier = $match.Groups[1].Value
            if (-not $specifier.StartsWith('.')) { continue }
            $resolved = [IO.Path]::GetFullPath((Join-Path $source.DirectoryName $specifier))
            if (-not $resolved.StartsWith($featuresRoot, [StringComparison]::OrdinalIgnoreCase)) {
                continue
            }
            $targetRelative = $resolved.Substring($featuresRoot.Length + 1).Replace('\', '/')
            $targetFeature = $targetRelative.Split('/')[0]
            if ($targetFeature -ne $sourceFeature -and [IO.Path]::GetFileName($resolved) -ne 'public') {
                $violations.Add("$sourceRelative imports private module '$specifier' from feature '$targetFeature'")
            }
        }
    }

$primitiveRoots = @('components', 'icons', 'styles')
foreach ($primitiveRoot in $primitiveRoots) {
    $root = Join-Path $rendererRoot $primitiveRoot
    if (-not (Test-Path -LiteralPath $root -PathType Container)) { continue }
    Get-ChildItem -LiteralPath $root -Recurse -File -Include *.ts,*.tsx |
        ForEach-Object {
            $source = $_
            $contents = Get-Content -Raw -LiteralPath $source.FullName
            foreach ($match in [regex]::Matches($contents, $importPattern)) {
                $specifier = $match.Groups[1].Value
                if (-not $specifier.StartsWith('.')) { continue }
                $pathSpecifier = $specifier.Split('?')[0]
                $resolved = [IO.Path]::GetFullPath((Join-Path $source.DirectoryName $pathSpecifier))
                if ($resolved.StartsWith($featuresRoot, [StringComparison]::OrdinalIgnoreCase)) {
                    $relative = [IO.Path]::GetRelativePath($rendererRoot, $source.FullName).Replace('\', '/')
                    $violations.Add("$relative imports feature module '$specifier' from a renderer primitive")
                }
            }
        }
}

$viewRoots = @(
    (Join-Path $rendererRoot 'shell'),
    (Join-Path $rendererRoot 'features')
)
foreach ($viewRoot in $viewRoots) {
    Get-ChildItem -LiteralPath $viewRoot -Recurse -File -Include *.tsx |
        ForEach-Object {
            $source = $_
            $contents = Get-Content -Raw -LiteralPath $source.FullName
            foreach ($match in [regex]::Matches($contents, $importPattern)) {
                $specifier = $match.Groups[1].Value
                if ($specifier -match '(?i)(?:^|/)preload(?:/|$)|generated/.+(?:method|clientrequest)') {
                    $relative = [IO.Path]::GetRelativePath($rendererRoot, $source.FullName).Replace('\', '/')
                    $violations.Add("$relative imports transport detail '$specifier' directly from a view")
                }
            }
        }
}

if ($violations.Count -gt 0) {
    throw "Feature import boundary failed:`n$($violations -join "`n")"
}
Write-Output "Feature import boundary passed."
