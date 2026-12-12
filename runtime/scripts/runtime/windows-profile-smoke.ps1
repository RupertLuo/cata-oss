#Requires -Version 5.1

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$PowerShellExecutable,
    [Parameter(Mandatory = $true)][string]$ProfilePath,
    [Parameter(Mandatory = $true)][string]$PythonExecutable
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

foreach ($path in @($PowerShellExecutable, $ProfilePath, $PythonExecutable)) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
        throw "Catalyst PowerShell profile smoke input is missing: $path"
    }
}

$smokeRoot = Join-Path ([IO.Path]::GetTempPath()) ("catalyst-profile-smoke-" + [Guid]::NewGuid().ToString("N"))
$scriptPath = Join-Path $smokeRoot "roundtrip.py"
$pythonSource = @'
from pathlib import Path
import os

root = Path(os.environ["CATALYST_PROFILE_SMOKE_ROOT"])
payload = (
    "\u4e2d\u6587\u5f15\u53f7\uff1a\u201c\u5b89\u5168\u201d\u4e0e\u2018\u539f\u6837\u2019\n"
    "PowerShell literals: $value, $(Get-Date), `tick`, C:\\unicode\\path.\n"
    "Python delimiters: '''single''' and \"\"\"double\"\"\".\n"
)
input_path = root / "\u8f93\u5165 \u5185\u5bb9.md"
output_path = root / "\u8f93\u51fa \u5185\u5bb9.md"
input_path.write_text(payload, encoding="utf-8", newline="")
roundtrip = input_path.read_text(encoding="utf-8")
output_path.write_text(roundtrip, encoding="utf-8", newline="")
assert os.environ["PYTHONUTF8"] == "1"
assert os.environ["PYTHONIOENCODING"].lower() == "utf-8"
assert "\ufffd" not in roundtrip
assert input_path.read_bytes() == output_path.read_bytes()
print("CATALYST_PROFILE_SMOKE_OK")
'@

$environmentNames = @(
    "CATALYST_POWERSHELL_PROFILE",
    "CATALYST_PROFILE_SMOKE_PYTHON",
    "CATALYST_PROFILE_SMOKE_SCRIPT",
    "CATALYST_PROFILE_SMOKE_ROOT"
)
$savedEnvironment = @{}
foreach ($name in $environmentNames) {
    $savedEnvironment[$name] = [Environment]::GetEnvironmentVariable($name, "Process")
}

try {
    New-Item -ItemType Directory -Path $smokeRoot | Out-Null
    [IO.File]::WriteAllText($scriptPath, $pythonSource, [Text.UTF8Encoding]::new($false))
    [Environment]::SetEnvironmentVariable("CATALYST_POWERSHELL_PROFILE", [IO.Path]::GetFullPath($ProfilePath), "Process")
    [Environment]::SetEnvironmentVariable("CATALYST_PROFILE_SMOKE_PYTHON", [IO.Path]::GetFullPath($PythonExecutable), "Process")
    [Environment]::SetEnvironmentVariable("CATALYST_PROFILE_SMOKE_SCRIPT", $scriptPath, "Process")
    [Environment]::SetEnvironmentVariable("CATALYST_PROFILE_SMOKE_ROOT", $smokeRoot, "Process")

    $command = @'
if ([string]::IsNullOrWhiteSpace($env:CATALYST_POWERSHELL_PROFILE) -or -not (Test-Path -LiteralPath $env:CATALYST_POWERSHELL_PROFILE -PathType Leaf)) { throw 'Catalyst PowerShell profile is unavailable.' }; . $env:CATALYST_POWERSHELL_PROFILE; if ([Console]::InputEncoding.WebName -ne 'utf-8' -or [Console]::OutputEncoding.WebName -ne 'utf-8' -or $OutputEncoding.WebName -ne 'utf-8' -or $PSDefaultParameterValues['*:Encoding'] -ne 'utf8' -or $env:PYTHONUTF8 -ne '1' -or $env:PYTHONIOENCODING -ne 'utf-8') { throw 'Catalyst PowerShell profile settings are incomplete.' }; & $env:CATALYST_PROFILE_SMOKE_PYTHON $env:CATALYST_PROFILE_SMOKE_SCRIPT
'@
    $output = @(& $PowerShellExecutable -NoLogo -NoProfile -Command $command 2>&1)
    if ($LASTEXITCODE -ne 0) {
        throw "Catalyst PowerShell profile smoke failed: $($output -join ' ')"
    }
    if (-not (($output -join "`n").Contains("CATALYST_PROFILE_SMOKE_OK"))) {
        throw "Catalyst PowerShell profile smoke did not complete the Unicode round trip"
    }
    Write-Output "Catalyst PowerShell profile smoke passed."
} finally {
    foreach ($name in $environmentNames) {
        [Environment]::SetEnvironmentVariable($name, $savedEnvironment[$name], "Process")
    }
    if ([IO.Directory]::Exists($smokeRoot)) {
        [IO.Directory]::Delete($smokeRoot, $true)
    }
}
