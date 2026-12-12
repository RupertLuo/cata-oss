#Requires -Version 5.1

[CmdletBinding()]
param(
    [string]$DistDir = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$repoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot ".."))
$releaseScript = Join-Path $PSScriptRoot "build-private-release.ps1"
$packageScript = Join-Path $PSScriptRoot "windows/build-package.ps1"
$evaluationScript = Join-Path $PSScriptRoot "eval-private-skill-prompt.ps1"

# Independent Skill publication owns the parser and retired build-mode guard.
# The actual DryRun below owns step order and verifier invocation.
$tokens = $null
$parseErrors = $null
[void][Management.Automation.Language.Parser]::ParseFile(
    $releaseScript, [ref]$tokens, [ref]$parseErrors
)
if ($parseErrors.Count -ne 0) { throw ($parseErrors | Out-String) }
$releaseSource = Get-Content -LiteralPath $releaseScript -Raw
foreach ($retired in @(
    'BuildMode',
    'CARGO_PROFILE_RELEASE_',
    'CATALYST_PRIVATE_SKILLS_BUNDLE',
    '"build", "--locked", "--release"',
    'build-package.ps1'
)) {
    if ($releaseSource.Contains($retired)) {
        throw "independent Skill Release contains retired Runtime build contract: $retired"
    }
}

$scannerSource = @'
using System;
using System.IO;
using System.Text;

public static class CatalystPackageScanner
{
    public static bool ContainsAsciiMarker(string path, string marker)
    {
        byte[] needle = Encoding.ASCII.GetBytes(marker);
        if (needle.Length == 0)
        {
            return false;
        }

        int[] prefix = new int[needle.Length];
        for (int index = 1, matched = 0; index < needle.Length; index++)
        {
            while (matched > 0 && needle[index] != needle[matched])
            {
                matched = prefix[matched - 1];
            }
            if (needle[index] == needle[matched])
            {
                matched++;
            }
            prefix[index] = matched;
        }

        byte[] buffer = new byte[1024 * 1024];
        int state = 0;
        using (FileStream stream = File.OpenRead(path))
        {
            int count;
            while ((count = stream.Read(buffer, 0, buffer.Length)) > 0)
            {
                for (int index = 0; index < count; index++)
                {
                    while (state > 0 && buffer[index] != needle[state])
                    {
                        state = prefix[state - 1];
                    }
                    if (buffer[index] == needle[state])
                    {
                        state++;
                        if (state == needle.Length)
                        {
                            return true;
                        }
                    }
                }
            }
        }
        return false;
    }
}
'@
Add-Type -TypeDefinition $scannerSource -Language CSharp -ErrorAction Stop

$shellExecutable = (Get-Process -Id $PID).Path
$dryRun = @(& $shellExecutable -NoProfile -ExecutionPolicy Bypass -File $releaseScript -DryRun)
if ($LASTEXITCODE -ne 0) {
    throw "private release dry-run failed"
}
$steps = @(
    $dryRun |
        Where-Object { $_ -like "RELEASE_STEP:*" } |
        ForEach-Object { $_.Substring("RELEASE_STEP:".Length) }
)
$expectedSteps = @(
    "VERIFY_PRE",
    "PACK_RELEASE",
    "VERIFY_RELEASE",
    "PUBLISH",
    "CHECKSUM"
)
if (($steps -join "`n") -cne ($expectedSteps -join "`n")) {
    throw "private release step order changed: $($steps -join ', ')"
}
$publish = @($dryRun | Where-Object { $_ -match "release publish" })
if ($publish.Count -ne 1 -or $publish[0] -notmatch "node ops/catalyst-skill-admin/catalyst-skill-admin\.mjs") {
    throw "private release must publish through the Node operator CLI"
}
if (($dryRun -join "`n") -match "cargo run -p catalyst-admin") {
    throw "private release still invokes the Rust administrator"
}
# Twice: once over the sources before packing, once over the produced bundle and
# key table afterwards. There is no separate signature verification step any
# more — a Skill Release is not signed.
$sourceVerification = @($dryRun | Where-Object { $_ -match "verify-ib-skill-release\.ps1" })
if ($sourceVerification.Count -ne 2) {
    throw "private release must verify source coverage before packing and release identities after"
}
if (-not ($sourceVerification[1] -match "-BundlePath" -and $sourceVerification[1] -match "-KeysPath")) {
    throw "post-pack verification must read both the produced bundle and its key table"
}
if (($dryRun -join "`n") -match "CATALYST_PRIVATE_SKILLS_BUNDLE|cargo build --locked --release|build-package\.ps1") {
    throw "private Skill publication must not rebuild or package App Server"
}

foreach ($required in @("-BundlePath", "-KeysPath", "-ReleaseSequence `$ReleaseSequence")) {
    if ($releaseSource.IndexOf($required, [StringComparison]::Ordinal) -lt 0) {
        throw "private release post-pack verification is missing: $required"
    }
}
# Pin the guarantee, not the tool: the produced bundle must be scanned for
# private plaintext before anything is published. The verifier does that when it
# is given -BundlePath, which the loop above already requires. The scan no longer
# walks the Skill sources with an external ripgrep — that needed a sentinel
# committed into the sources, and there is none.
$verifierSource = Get-Content -LiteralPath (
    Join-Path $PSScriptRoot "private-skills/verify-ib-skill-release.ps1"
) -Raw
foreach ($marker in @(
    "SKILL.body.md",
    "catalyst-skill.toml",
    "CATALYST_PRIVATE_RELEASE_SENTINEL_",
    "Test-ContainsBytes"
)) {
    if ($verifierSource.IndexOf($marker, [StringComparison]::Ordinal) -lt 0) {
        throw "release verification must scan the produced bundle for $marker"
    }
}
if ($releaseSource -match '(?s)\$keys\s*=\s*@\(\s*Get-Content.*?ConvertFrom-Json\s*\)') {
    throw "private release must not wrap the top-level JSON key table in @(...); Windows PowerShell preserves it as one nested item"
}
$keyFixture = Join-Path ([System.IO.Path]::GetTempPath()) (
    "catalyst-skill-keys-{0}.json" -f [guid]::NewGuid().ToString("N")
)
try {
    $fixtureItems = @(1, 2, 3, 4, 5) | ForEach-Object {
        [ordered]@{ identity = [ordered]@{ skill_id = "skill-$_" } }
    }
    [System.IO.File]::WriteAllText(
        $keyFixture,
        ($fixtureItems | ConvertTo-Json -Depth 5),
        [System.Text.UTF8Encoding]::new($false)
    )
    $parsedKeys = Get-Content -LiteralPath $keyFixture -Raw | ConvertFrom-Json
    if ($parsedKeys.Count -ne 5) {
        throw "Windows PowerShell key fixture did not parse as five items"
    }
} finally {
    Remove-Item -LiteralPath $keyFixture -Force -ErrorAction SilentlyContinue
}

$evaluationSource = Get-Content -LiteralPath $evaluationScript -Raw
if ($evaluationSource -match 'CATALYST_AUTH_BASE_URL must point') {
    throw "private Skill evaluation must use the client's built-in production auth URL"
}

$packageSource = Get-Content -LiteralPath $packageScript -Raw
$allowlistMatch = [regex]::Match(
    $packageSource,
    '(?s)\$hashInputNames\s*=\s*@\((.*?)\r?\n\s*\)'
)
if (-not $allowlistMatch.Success) {
    throw "Windows package must keep an explicit file allowlist"
}
$allowlist = $allowlistMatch.Groups[1].Value
foreach ($required in @(
    "provider-catalog.toml",
    "runtime/runtime-manifest.json",
    "runtime/node/node.exe",
    "runtime/node/LICENSE",
    "runtime/pandoc/pandoc.exe",
    "runtime/pandoc/COPYING.md",
    "runtime/pandoc/COPYRIGHT"
)) {
    if ($allowlist.IndexOf($required, [System.StringComparison]::Ordinal) -lt 0) {
        throw "client package allowlist is missing required runtime file: $required"
    }
}
foreach ($forbidden in @(
    "ops/",
    "services/",
    "catalyst-skill-admin",
    "CATALYST_RELEASE_PRIVATE_KEY",
    "CATALYST_KEK"
)) {
    if ($allowlist.IndexOf($forbidden, [System.StringComparison]::Ordinal) -ge 0) {
        throw "client package allowlist contains forbidden marker: $forbidden"
    }
}

if (-not [string]::IsNullOrWhiteSpace($DistDir)) {
    $resolvedDist = [System.IO.Path]::GetFullPath($DistDir)
    if (-not (Test-Path -LiteralPath $resolvedDist -PathType Container)) {
        throw "client package directory does not exist: $resolvedDist"
    }
    [string[]]$expectedPackageFiles = @(
        "README-WINDOWS.txt",
        "SHA256SUMS.txt",
        "catalyst-app-server.exe",
        "catalyst-codex.exe",
        "codex-command-runner.exe",
        "codex-windows-sandbox-setup.exe",
        "provider-catalog.toml",
        "runtime/runtime-manifest.json",
        "runtime/node/LICENSE",
        "runtime/node/node.exe",
        "runtime/pandoc/COPYING.md",
        "runtime/pandoc/COPYRIGHT",
        "runtime/pandoc/pandoc.exe"
    )
    $distPrefix = $resolvedDist.TrimEnd([char[]]@('\', '/'))
    [string[]]$actualPackageFiles = @(
        Get-ChildItem -LiteralPath $resolvedDist -Recurse -Force -File |
            ForEach-Object {
                $_.FullName.Substring($distPrefix.Length + 1).Replace('\', '/')
            }
    )
    [System.Array]::Sort($expectedPackageFiles, [System.StringComparer]::Ordinal)
    [System.Array]::Sort($actualPackageFiles, [System.StringComparer]::Ordinal)
    if (($expectedPackageFiles -join "`n") -cne ($actualPackageFiles -join "`n")) {
        throw "client package file set changed: $($actualPackageFiles -join ', ')"
    }

    foreach ($item in Get-ChildItem -LiteralPath $resolvedDist -Recurse -Force) {
        $relative = $item.FullName.Substring($resolvedDist.Length).TrimStart('\', '/')
        if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "client package contains a reparse point: $relative"
        }
        if ($relative -match '(^|[\\/])(ops|services)([\\/]|$)' -or $item.Name -match 'catalyst-skill-admin') {
            throw "client package contains an operator/service path: $relative"
        }
        if (-not $item.PSIsContainer) {
            foreach ($marker in @(
                "CATALYST_RELEASE_PRIVATE_KEY",
                "CATALYST_KEK",
                "catalyst-skill-admin"
            )) {
                if ([CatalystPackageScanner]::ContainsAsciiMarker($item.FullName, $marker)) {
                    throw "client package file contains forbidden marker $marker`: $relative"
                }
            }
        }
    }
}

Write-Output "client-package-boundary: ok"
