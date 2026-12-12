$ErrorActionPreference = "Stop"

$repositoryRoot = Resolve-Path (Join-Path $PSScriptRoot "..\..")
$rendererRoot = Join-Path $repositoryRoot "apps\catalyst-desktop\src\renderer"
$bannedGlyphPattern = "[\u21BB\u25A1\u25A6\u2304\u25B7\u25B8]"
$middleDotPattern = "\u00B7"
$failures = @()

Get-ChildItem -Path $rendererRoot -Recurse -Filter "*.tsx" |
    Where-Object {
        $_.FullName -notmatch "[\\/]generated[\\/]" -and
        $_.Name -notmatch "\.test\.tsx$"
    } |
    ForEach-Object {
        $file = $_
        $lineNumber = 0
        Get-Content -LiteralPath $file.FullName -Encoding UTF8 | ForEach-Object {
            $lineNumber += 1
            if ($_ -match $bannedGlyphPattern -or ($_ -match "aria-hidden" -and $_ -match $middleDotPattern)) {
                $relative = $file.FullName.Substring($repositoryRoot.Path.Length + 1)
                $failures += "${relative}:${lineNumber}: raw glyph icon: $($_.Trim())"
            }
        }
    }

if ($failures.Count -gt 0) {
    $failures | ForEach-Object { Write-Error $_ }
    exit 1
}

Write-Host "Icon placeholder gate passed."
