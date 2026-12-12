#Requires -Version 5.1

[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$verifier = Join-Path $PSScriptRoot "verify-ib-skill-release.ps1"
$verifierSource = Get-Content -LiteralPath $verifier -Raw
foreach ($required in @(
    '[long]$ReleaseSequence',
    'Get-ReleaseScopedVersion',
    '$expectedVersion = Get-ReleaseScopedVersion',
    'ReleaseSequence must be positive when verifying a bundle'
)) {
    if ($verifierSource.IndexOf($required, [StringComparison]::Ordinal) -lt 0) {
        throw "Release-scoped verifier contract is missing: $required"
    }
}
& $verifier
if (-not $?) {
    throw "Expected repository release coverage to pass."
}

$temp = Join-Path ([IO.Path]::GetTempPath()) ("catalyst-release-gate-" + [Guid]::NewGuid().ToString("N"))
try {
    New-Item -ItemType Directory -Path $temp | Out-Null
    $catalog = Join-Path $temp "catalog.toml"
    $childOutput = Join-Path $temp "child-output.txt"
    $childError = Join-Path $temp "child-error.txt"
    Set-Content -LiteralPath $catalog -Encoding UTF8 -Value @'
schema_version = 1
[[skills]]
source_id = "alpha"
target_id = "alpha"
version = "1.0.0"
required_capability = "skill.alpha"
aggregates = ["research-data"]
status = "porting"
'@
    $process = Start-Process -FilePath powershell.exe -ArgumentList @(
        '-NoProfile', '-File', $verifier,
        '-PackageCatalogPath', $catalog
    ) -Wait -PassThru -NoNewWindow `
        -RedirectStandardOutput $childOutput `
        -RedirectStandardError $childError
    if ($process.ExitCode -eq 0) {
        throw "A non-ready or incomplete catalog must fail closed."
    }
}
finally {
    if (Test-Path -LiteralPath $temp) {
        Remove-Item -LiteralPath $temp -Recurse -Force
    }
}

Write-Output "IB private Skill release verifier tests passed."
