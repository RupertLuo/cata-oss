#Requires -Version 5.1

<#
.SYNOPSIS
Runs the explicitly listed manual release checks.

.DESCRIPTION
This is not the whole repository test suite or an automatic release gate.
Checks include static contracts and local fixtures; some require PowerShell,
Cargo and prepared dependencies. Read each entry before execution. No publishing
is performed by this entry point. Test selection and qualification are documented
in docs/300-governance/360-script-and-test-entry-ledger.md.
#>

[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))

# Ordered cheapest-first so the schema contract — the one that catches a catalog change before it
# can reach anything else — reports before the gates that pack fixtures.
$gates = @(
    "scripts/private-skills/tests/migration-policy.tests.mjs",
    "scripts/private-skills/tests/catalog-schema.tests.ps1",
    "scripts/private-skills/test-verify-ib-skill-release.ps1",
    "scripts/desktop/tests/e2e-bundle-resolution.tests.ps1",
    "scripts/private-skills/tests/skill-release.tests.ps1",
    "scripts/runtime/tests/release-docs.tests.ps1"
)

# Retired in-repository Desktop/Expert layout checks have been removed. Current
# Runtime and consumer release evidence retain their respective owners.

foreach ($gate in $gates) {
    $path = Join-Path $repoRoot $gate
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
        throw "release gate is missing: $gate"
    }
}

$failures = [Collections.Generic.List[string]]::new()
foreach ($gate in $gates) {
    Write-Host "  $gate"
    # A child process per gate: these scripts set their own strict mode and preferences, and one
    # of them leaving $LASTEXITCODE or $ErrorActionPreference behind must not decide the verdict
    # for the next. Dot-sourcing them into one session is how a gate ends up reporting a pass it
    # inherited from the gate before it.
    if ([IO.Path]::GetExtension($gate) -eq ".mjs") {
        & node --test (Join-Path $repoRoot $gate)
    }
    else {
        & pwsh -NoProfile -File (Join-Path $repoRoot $gate)
    }
    if ($LASTEXITCODE -ne 0) {
        $failures.Add($gate)
    }
}

if ($failures.Count -gt 0) {
    throw "release gates failed:`n  $($failures -join "`n  ")"
}

Write-Host "release gates: $($gates.Count) passed" -ForegroundColor Green
