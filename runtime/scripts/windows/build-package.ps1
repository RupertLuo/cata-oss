#Requires -Version 5.1

[CmdletBinding()]
param(
    [string]$Target = "x86_64-pc-windows-msvc",
    [string]$DistDir = ""
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Invoke-Cargo {
    param(
        [Parameter(Mandatory = $true)]
        [string[]]$Arguments
    )

    Write-Host "cargo $($Arguments -join ' ')"
    & cargo @Arguments
    if ($LASTEXITCODE -ne 0) {
        throw "cargo $($Arguments -join ' ') failed with exit code $LASTEXITCODE"
    }
}

function Assert-FileExists {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path
    )

    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "Expected file is missing: $Path"
    }
}

function Test-FullyQualifiedWindowsPath {
    param([Parameter(Mandatory = $true)][string]$Path)

    return (
        $Path -match '^[A-Za-z]:[\\/]' -or
        $Path -match '^\\\\[^\\]+\\[^\\]+'
    )
}

function Remove-TrailingDirectorySeparator {
    param([Parameter(Mandatory = $true)][string]$Path)

    $root = [System.IO.Path]::GetPathRoot($Path)
    if ([string]::Equals($Path, $root, [System.StringComparison]::OrdinalIgnoreCase)) {
        return $root
    }
    return $Path.TrimEnd([char[]]@('\', '/'))
}

function Test-PathEquals {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Left,

        [Parameter(Mandatory = $true)]
        [string]$Right
    )

    $normalizedLeft = Remove-TrailingDirectorySeparator $Left
    $normalizedRight = Remove-TrailingDirectorySeparator $Right
    return [string]::Equals(
        $normalizedLeft,
        $normalizedRight,
        [System.StringComparison]::OrdinalIgnoreCase
    )
}

function Test-PathIsSameOrDescendant {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Candidate,

        [Parameter(Mandatory = $true)]
        [string]$Parent
    )

    if (Test-PathEquals -Left $Candidate -Right $Parent) {
        return $true
    }

    $normalizedCandidate = Remove-TrailingDirectorySeparator $Candidate
    $normalizedParent = Remove-TrailingDirectorySeparator $Parent
    $separator = [System.IO.Path]::DirectorySeparatorChar
    $prefix = if ($normalizedParent.EndsWith($separator)) {
        $normalizedParent
    } else {
        "$normalizedParent$separator"
    }
    return $normalizedCandidate.StartsWith(
        $prefix,
        [System.StringComparison]::OrdinalIgnoreCase
    )
}

function Test-PathsOverlap {
    param(
        [Parameter(Mandatory = $true)]
        [string]$First,

        [Parameter(Mandatory = $true)]
        [string]$Second
    )

    return (
        (Test-PathIsSameOrDescendant -Candidate $First -Parent $Second) -or
        (Test-PathIsSameOrDescendant -Candidate $Second -Parent $First)
    )
}

function ConvertTo-CanonicalPath {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path,

        [Parameter(Mandatory = $true)]
        [string]$BasePath,

        [Parameter(Mandatory = $true)]
        [string]$Description
    )

    if ([string]::IsNullOrWhiteSpace($Path)) {
        throw "$Description must not be empty"
    }
    if (($Path -split '[\\/]') -contains "..") {
        throw "$Description must not contain parent-directory traversal: $Path"
    }
    if ([System.IO.Path]::IsPathRooted($Path) -and -not (Test-FullyQualifiedWindowsPath $Path)) {
        throw "$Description must not be drive-relative or root-relative: $Path"
    }

    $candidate = if (Test-FullyQualifiedWindowsPath $Path) {
        $Path
    } else {
        Join-Path $BasePath $Path
    }
    try {
        return [System.IO.Path]::GetFullPath($candidate)
    } catch {
        throw "Invalid ${Description}: $Path"
    }
}

function Get-PackageRelativePath {
    param(
        [Parameter(Mandatory = $true)][string]$Root,
        [Parameter(Mandatory = $true)][string]$FullName
    )

    $normalizedRoot = Remove-TrailingDirectorySeparator (
        [System.IO.Path]::GetFullPath($Root)
    )
    $normalizedName = [System.IO.Path]::GetFullPath($FullName)
    $prefix = "$normalizedRoot$([System.IO.Path]::DirectorySeparatorChar)"
    if (-not $normalizedName.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "Package entry escapes the distribution directory: $normalizedName"
    }
    return $normalizedName.Substring($prefix.Length).Replace('\', '/')
}

function Assert-ExistingDirectoryIsSafe {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path,

        [Parameter(Mandatory = $true)]
        [string]$Description
    )

    if (-not (Test-Path -LiteralPath $Path)) {
        return
    }

    $item = Get-Item -LiteralPath $Path -Force
    if (-not $item.PSIsContainer) {
        throw "$Description must be a directory: $Path"
    }
    if (
        ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0
    ) {
        throw "$Description must not be a reparse point: $Path"
    }
}

function Assert-StagingPathsSafe {
    param(
        [Parameter(Mandatory = $true)]
        [string]$TargetRoot,

        [Parameter(Mandatory = $true)]
        [string]$StagingRoot,

        [Parameter(Mandatory = $true)]
        [string]$Destination
    )

    Assert-ExistingDirectoryIsSafe -Path $TargetRoot -Description "repository target directory"
    Assert-ExistingDirectoryIsSafe -Path $StagingRoot -Description "owned staging root"
    Assert-ExistingDirectoryIsSafe -Path $Destination -Description "package destination"
}

function Ensure-RustyV8CrossDriveJunction {
    param(
        [Parameter(Mandatory = $true)][string]$ReleaseDirectory,
        [Parameter(Mandatory = $true)][string]$V8SourceRoot
    )

    $releaseDrive = [System.IO.Path]::GetPathRoot($ReleaseDirectory)
    $sourceDrive = [System.IO.Path]::GetPathRoot($V8SourceRoot)
    if ([string]::Equals($releaseDrive, $sourceDrive, [System.StringComparison]::OrdinalIgnoreCase)) {
        return
    }

    New-Item -ItemType Directory -Path $ReleaseDirectory -Force | Out-Null
    $junctionPath = Join-Path $ReleaseDirectory "gn_root"
    if (Test-Path -LiteralPath $junctionPath) {
        $junction = Get-Item -LiteralPath $junctionPath -Force
        $targets = @($junction.Target)
        if (
            -not $junction.PSIsContainer -or
            ($junction.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0 -or
            $junction.LinkType -cne "Junction" -or
            $targets.Count -ne 1 -or
            -not (Test-PathEquals `
                -Left ([System.IO.Path]::GetFullPath([string]$targets[0])) `
                -Right $V8SourceRoot)
        ) {
            throw "Existing rusty_v8 cross-drive junction is invalid: $junctionPath"
        }
        return
    }

    New-Item -ItemType Junction -Path $junctionPath -Target $V8SourceRoot | Out-Null
    $created = Get-Item -LiteralPath $junctionPath -Force
    if (($created.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -eq 0) {
        throw "Failed to create rusty_v8 cross-drive junction: $junctionPath"
    }
}

function Remove-StaleOutput {
    param(
        [Parameter(Mandatory = $true)]
        [string]$Path
    )

    if (-not (Test-Path -LiteralPath $Path)) {
        return
    }
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
        throw "Expected stale output path to be a file: $Path"
    }
    Remove-Item -LiteralPath $Path -Force
}

function Test-EnvironmentVariablePresent {
    param(
        [Parameter(Mandatory = $true)]
        [System.Collections.IDictionary]$Environment,

        [Parameter(Mandatory = $true)]
        [string]$Name
    )

    foreach ($key in $Environment.Keys) {
        if (
            [string]::Equals(
                [string]$key,
                $Name,
                [System.StringComparison]::OrdinalIgnoreCase
            )
        ) {
            return $true
        }
    }
    return $false
}

$processEnvironment = [System.Environment]::GetEnvironmentVariables(
    [System.EnvironmentVariableTarget]::Process
)
$hadLibsqlite3Flags = Test-EnvironmentVariablePresent `
    -Environment $processEnvironment `
    -Name "LIBSQLITE3_FLAGS"
$hadCargoTargetDir = Test-EnvironmentVariablePresent `
    -Environment $processEnvironment `
    -Name "CARGO_TARGET_DIR"
$previousLibsqlite3Flags = [System.Environment]::GetEnvironmentVariable(
    "LIBSQLITE3_FLAGS",
    [System.EnvironmentVariableTarget]::Process
)
$previousCargoTargetDir = [System.Environment]::GetEnvironmentVariable(
    "CARGO_TARGET_DIR",
    [System.EnvironmentVariableTarget]::Process
)
$locationPushed = $false

try {
    $originalLocation = Get-Location
    if ($originalLocation.Provider.Name -cne "FileSystem") {
        throw "The packaging script must be invoked from a filesystem provider location"
    }
    $originalProviderLocation = [System.IO.Path]::GetFullPath(
        $originalLocation.ProviderPath
    )
    $repoRoot = [System.IO.Path]::GetFullPath(
        (Resolve-Path (Join-Path $PSScriptRoot "../..")).Path
    )
    $targetRoot = [System.IO.Path]::GetFullPath(
        (Join-Path $repoRoot "target")
    )
    $stagingRoot = [System.IO.Path]::GetFullPath(
        (Join-Path $targetRoot "dist")
    )
    $packageReadme = [System.IO.Path]::GetFullPath(
        (Join-Path $repoRoot "packaging/windows/README-WINDOWS.txt")
    )
    $providerCatalog = [System.IO.Path]::GetFullPath(
        (Join-Path $repoRoot "example.toml")
    )

    if ([string]::IsNullOrWhiteSpace($Target) -or $Target -notmatch '^[A-Za-z0-9][A-Za-z0-9_.-]*$') {
        throw "Invalid Rust target triple: $Target"
    }

    $cargoTargetInput = if ([string]::IsNullOrWhiteSpace($previousCargoTargetDir)) {
        Join-Path $targetRoot "windows-x64"
    } else {
        $previousCargoTargetDir
    }
    $cargoTargetDir = ConvertTo-CanonicalPath `
        -Path $cargoTargetInput `
        -BasePath $repoRoot `
        -Description "CARGO_TARGET_DIR"

    $releaseDir = [System.IO.Path]::GetFullPath(
        (Join-Path $cargoTargetDir "$Target/release")
    )
    if (-not (Test-PathIsSameOrDescendant -Candidate $releaseDir -Parent $cargoTargetDir)) {
        throw "Release directory escapes CARGO_TARGET_DIR: $releaseDir"
    }
    $mainExe = [System.IO.Path]::GetFullPath(
        (Join-Path $releaseDir "catalyst-codex.exe")
    )
    $appServerExe = [System.IO.Path]::GetFullPath(
        (Join-Path $releaseDir "catalyst-app-server.exe")
    )
    $commandRunnerExe = [System.IO.Path]::GetFullPath(
        (Join-Path $releaseDir "codex-command-runner.exe")
    )
    $sandboxSetupExe = [System.IO.Path]::GetFullPath(
        (Join-Path $releaseDir "codex-windows-sandbox-setup.exe")
    )

    if ([string]::IsNullOrWhiteSpace($DistDir)) {
        $DistDir = Join-Path $stagingRoot "windows-x64"
    }
    $DistDir = ConvertTo-CanonicalPath `
        -Path $DistDir `
        -BasePath $repoRoot `
        -Description "DistDir"
    $DistDir = Remove-TrailingDirectorySeparator $DistDir

    $distRoot = [System.IO.Path]::GetPathRoot($DistDir)
    if (Test-PathEquals -Left $DistDir -Right $distRoot) {
        throw "DistDir must not be a filesystem root: $DistDir"
    }
    $distParent = [System.IO.Path]::GetDirectoryName($DistDir)
    if (
        [string]::IsNullOrWhiteSpace($distParent) -or
        -not [string]::Equals(
            $distParent,
            $stagingRoot,
            [System.StringComparison]::Ordinal
        )
    ) {
        throw "DistDir must be a direct child of the owned staging root ${stagingRoot}: $DistDir"
    }
    if (
        (Test-PathsOverlap -First $DistDir -Second $cargoTargetDir) -or
        (Test-PathsOverlap -First $DistDir -Second $releaseDir)
    ) {
        throw "DistDir must not overlap CARGO_TARGET_DIR or build outputs: $DistDir"
    }
    if (
        Test-PathIsSameOrDescendant `
            -Candidate $originalProviderLocation `
            -Parent $DistDir
    ) {
        throw "DistDir must not contain the caller's original provider location: $originalProviderLocation"
    }

    Assert-StagingPathsSafe `
        -TargetRoot $targetRoot `
        -StagingRoot $stagingRoot `
        -Destination $DistDir

    [System.Environment]::SetEnvironmentVariable(
        "LIBSQLITE3_FLAGS",
        "SQLITE_DISABLE_INTRINSIC",
        [System.EnvironmentVariableTarget]::Process
    )
    [System.Environment]::SetEnvironmentVariable(
        "CARGO_TARGET_DIR",
        $cargoTargetDir,
        [System.EnvironmentVariableTarget]::Process
    )

    Push-Location $repoRoot
    $locationPushed = $true

    Write-Host "Resolving pinned Codex packages from Cargo metadata"
    $metadataJson = (& cargo metadata --format-version 1 --locked | Out-String)
    if ($LASTEXITCODE -ne 0) {
        throw "cargo metadata failed with exit code $LASTEXITCODE"
    }
    $metadata = $metadataJson | ConvertFrom-Json
    $helperPackages = @(
        $metadata.packages | Where-Object { $_.name -eq "codex-windows-sandbox" }
    )
    $corePackages = @(
        $metadata.packages | Where-Object { $_.name -eq "codex-core" }
    )
    $v8Packages = @(
        $metadata.packages | Where-Object { $_.name -eq "v8" }
    )
    if ($helperPackages.Count -ne 1) {
        throw "Expected exactly one codex-windows-sandbox package, found $($helperPackages.Count)"
    }
    if ($corePackages.Count -ne 1) {
        throw "Expected exactly one codex-core package, found $($corePackages.Count)"
    }
    if ($v8Packages.Count -ne 1) {
        throw "Expected exactly one v8 package, found $($v8Packages.Count)"
    }

    $helperPackage = $helperPackages[0]
    $corePackage = $corePackages[0]
    $v8Package = $v8Packages[0]
    $helperSource = [string]$helperPackage.source
    $coreSource = [string]$corePackage.source
    if (
        [string]::IsNullOrWhiteSpace($helperSource) -or
        -not [string]::Equals(
            $helperSource,
            $coreSource,
            [System.StringComparison]::Ordinal
        )
    ) {
        throw "codex-windows-sandbox and codex-core must have the same pinned source"
    }
    if ($helperSource -notmatch '^git\+.+[?&]rev=([0-9a-fA-F]{40})(?:&[^#]*)?#([0-9a-fA-F]{40})$') {
        throw "Codex package source is not pinned to a full Git revision: $helperSource"
    }
    $declaredRevision = $Matches[1].ToLowerInvariant()
    $resolvedRevision = $Matches[2].ToLowerInvariant()
    if ($declaredRevision -cne $resolvedRevision) {
        throw "Codex source revision does not match resolved metadata revision: $helperSource"
    }

    $helperManifest = [System.IO.Path]::GetFullPath(
        [string]$helperPackage.manifest_path
    )
    $coreManifest = [System.IO.Path]::GetFullPath(
        [string]$corePackage.manifest_path
    )
    $v8Manifest = [System.IO.Path]::GetFullPath(
        [string]$v8Package.manifest_path
    )
    Assert-FileExists -Path $helperManifest
    Assert-FileExists -Path $coreManifest
    Assert-FileExists -Path $v8Manifest

    # Split-Path's LiteralPathSet returns the parent by default. The -Parent
    # switch belongs to a different parameter set and cannot be combined with it.
    $codexWorkspace = [System.IO.Path]::GetFullPath(
        (Join-Path (Split-Path -LiteralPath $helperManifest) "..")
    )
    $coreWorkspace = [System.IO.Path]::GetFullPath(
        (Join-Path (Split-Path -LiteralPath $coreManifest) "..")
    )
    if (-not (Test-PathEquals -Left $codexWorkspace -Right $coreWorkspace)) {
        throw "Codex package manifests do not share one codex-rs workspace"
    }
    $codexCargoConfig = [System.IO.Path]::GetFullPath(
        (Join-Path $codexWorkspace ".cargo/config.toml")
    )
    Assert-FileExists -Path $codexCargoConfig
    $v8SourceRoot = [System.IO.Path]::GetFullPath(
        (Split-Path -LiteralPath $v8Manifest)
    )
    Ensure-RustyV8CrossDriveJunction `
        -ReleaseDirectory $releaseDir `
        -V8SourceRoot $v8SourceRoot

    Write-Host "Verifying Codex checkout revision $resolvedRevision"
    $checkoutRevision = (& git -C $codexWorkspace rev-parse HEAD | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) {
        throw "git rev-parse HEAD failed with exit code $LASTEXITCODE"
    }
    if (
        $checkoutRevision -notmatch '^[0-9a-fA-F]{40}$' -or
        -not [string]::Equals(
            $checkoutRevision,
            $resolvedRevision,
            [System.StringComparison]::OrdinalIgnoreCase
        )
    ) {
        throw "Codex checkout revision '$checkoutRevision' does not match metadata revision '$resolvedRevision'"
    }

    Assert-FileExists -Path $packageReadme
    Assert-FileExists -Path $providerCatalog

    Remove-StaleOutput -Path $mainExe
    Invoke-Cargo -Arguments @(
        "--config", $codexCargoConfig,
        "build",
        "--locked",
        "--release",
        "--target", $Target,
        "-p", "catalyst-codex",
        "--bin", "catalyst-codex"
    )
    Assert-FileExists -Path $mainExe

    Remove-StaleOutput -Path $appServerExe
    Invoke-Cargo -Arguments @(
        "--config", $codexCargoConfig,
        "build",
        "--locked",
        "--release",
        "--target", $Target,
        "-p", "catalyst-app-server",
        "--bin", "catalyst-app-server"
    )
    Assert-FileExists -Path $appServerExe

    Remove-StaleOutput -Path $commandRunnerExe
    Remove-StaleOutput -Path $sandboxSetupExe
    Invoke-Cargo -Arguments @(
        "--config", $codexCargoConfig,
        "build",
        "--manifest-path", $helperManifest,
        "--locked",
        "--release",
        "--target", $Target,
        "--bin", "codex-command-runner",
        "--bin", "codex-windows-sandbox-setup"
    )
    Assert-FileExists -Path $commandRunnerExe
    Assert-FileExists -Path $sandboxSetupExe

    if (-not (Test-Path -LiteralPath $stagingRoot)) {
        New-Item -ItemType Directory -Path $stagingRoot -Force | Out-Null
    }
    Assert-StagingPathsSafe `
        -TargetRoot $targetRoot `
        -StagingRoot $stagingRoot `
        -Destination $DistDir
    if (Test-Path -LiteralPath $DistDir) {
        Remove-Item -LiteralPath $DistDir -Recurse -Force
    }
    New-Item -ItemType Directory -Path $DistDir | Out-Null

    Copy-Item -LiteralPath $mainExe -Destination (Join-Path $DistDir "catalyst-codex.exe")
    Copy-Item -LiteralPath $appServerExe -Destination (Join-Path $DistDir "catalyst-app-server.exe")
    Copy-Item -LiteralPath $commandRunnerExe -Destination (Join-Path $DistDir "codex-command-runner.exe")
    Copy-Item -LiteralPath $sandboxSetupExe -Destination (Join-Path $DistDir "codex-windows-sandbox-setup.exe")
    Copy-Item -LiteralPath $packageReadme -Destination (Join-Path $DistDir "README-WINDOWS.txt")
    Copy-Item -LiteralPath $providerCatalog -Destination (Join-Path $DistDir "provider-catalog.toml")

    $runtimeScript = Join-Path $repoRoot "scripts/windows/prepare-document-runtime.ps1"
    Assert-FileExists -Path $runtimeScript
    & $runtimeScript `
        -Destination (Join-Path $DistDir "runtime") `
        -CacheDir (Join-Path $targetRoot "document-runtime-cache")
    if ($LASTEXITCODE -ne 0) {
        throw "document runtime staging failed with exit code $LASTEXITCODE"
    }

    $stagedMain = Join-Path $DistDir "catalyst-codex.exe"
    Write-Host "Running native version smoke test"
    & $stagedMain --version
    if ($LASTEXITCODE -ne 0) {
        throw "catalyst-codex.exe --version failed with exit code $LASTEXITCODE"
    }
    $stagedAppServer = Join-Path $DistDir "catalyst-app-server.exe"
    & $stagedAppServer --version
    if ($LASTEXITCODE -ne 0) {
        throw "catalyst-app-server.exe --version failed with exit code $LASTEXITCODE"
    }

    [string[]]$hashInputNames = @(
        "README-WINDOWS.txt",
        "catalyst-app-server.exe",
        "catalyst-codex.exe",
        "codex-command-runner.exe",
        "codex-windows-sandbox-setup.exe",
        "provider-catalog.toml",
        "runtime/runtime-manifest.json",
        "runtime/node/node.exe",
        "runtime/node/LICENSE",
        "runtime/pandoc/pandoc.exe",
        "runtime/pandoc/COPYING.md",
        "runtime/pandoc/COPYRIGHT"
    )
    [System.Array]::Sort($hashInputNames, [System.StringComparer]::Ordinal)
    [string[]]$expectedDirectories = @(
        "runtime",
        "runtime/node",
        "runtime/pandoc"
    )
    [System.Array]::Sort($expectedDirectories, [System.StringComparer]::Ordinal)

    $entriesBeforeChecksum = @(Get-ChildItem -LiteralPath $DistDir -Recurse -Force)
    foreach ($entry in $entriesBeforeChecksum) {
        if (($entry.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Package entry must not be a reparse point: $($entry.FullName)"
        }
    }
    [string[]]$actualFiles = @(
        $entriesBeforeChecksum |
            Where-Object { -not $_.PSIsContainer } |
            ForEach-Object { Get-PackageRelativePath -Root $DistDir -FullName $_.FullName }
    )
    [string[]]$actualDirectories = @(
        $entriesBeforeChecksum |
            Where-Object { $_.PSIsContainer } |
            ForEach-Object { Get-PackageRelativePath -Root $DistDir -FullName $_.FullName }
    )
    [System.Array]::Sort($actualFiles, [System.StringComparer]::Ordinal)
    [System.Array]::Sort($actualDirectories, [System.StringComparer]::Ordinal)
    if (($hashInputNames -join "`n") -cne ($actualFiles -join "`n")) {
        throw "Unexpected package files. Expected: $($hashInputNames -join ', '); actual: $($actualFiles -join ', ')"
    }
    if (($expectedDirectories -join "`n") -cne ($actualDirectories -join "`n")) {
        throw "Unexpected package directories. Expected: $($expectedDirectories -join ', '); actual: $($actualDirectories -join ', ')"
    }

    $hashLines = foreach ($name in $hashInputNames) {
        $path = Join-Path $DistDir $name
        Assert-FileExists -Path $path
        $hash = (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLowerInvariant()
        "$hash  $name"
    }
    $checksumPath = Join-Path $DistDir "SHA256SUMS.txt"
    [System.IO.File]::WriteAllText(
        $checksumPath,
        (($hashLines -join "`n") + "`n"),
        [System.Text.UTF8Encoding]::new($false)
    )
    Assert-FileExists -Path $checksumPath

    [string[]]$expectedPackageFiles = @($hashInputNames + "SHA256SUMS.txt")
    [System.Array]::Sort($expectedPackageFiles, [System.StringComparer]::Ordinal)
    [string[]]$actualPackageFiles = @(
        Get-ChildItem -LiteralPath $DistDir -Recurse -Force -File |
            ForEach-Object { Get-PackageRelativePath -Root $DistDir -FullName $_.FullName }
    )
    [System.Array]::Sort($actualPackageFiles, [System.StringComparer]::Ordinal)
    if (($expectedPackageFiles -join "`n") -cne ($actualPackageFiles -join "`n")) {
        throw "Unexpected package contents. Expected: $($expectedPackageFiles -join ', '); actual: $($actualPackageFiles -join ', ')"
    }

    Write-Host "Windows package staged at $DistDir"
} finally {
    try {
        if ($hadLibsqlite3Flags) {
            [System.Environment]::SetEnvironmentVariable(
                "LIBSQLITE3_FLAGS",
                $previousLibsqlite3Flags,
                [System.EnvironmentVariableTarget]::Process
            )
        } else {
            Remove-Item Env:LIBSQLITE3_FLAGS -ErrorAction SilentlyContinue
        }
    } finally {
        try {
            if ($hadCargoTargetDir) {
                [System.Environment]::SetEnvironmentVariable(
                    "CARGO_TARGET_DIR",
                    $previousCargoTargetDir,
                    [System.EnvironmentVariableTarget]::Process
                )
            } else {
                Remove-Item Env:CARGO_TARGET_DIR -ErrorAction SilentlyContinue
            }
        } finally {
            if ($locationPushed) {
                Pop-Location
            }
        }
    }
}
