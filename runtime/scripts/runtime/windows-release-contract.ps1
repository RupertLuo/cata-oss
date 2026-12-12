Set-StrictMode -Version Latest

function Assert-CatalystReleaseSourceClean {
    param([Parameter(Mandatory = $true)][string]$RepoRoot)

    $status = @(& git -C ([IO.Path]::GetFullPath($RepoRoot)) status --porcelain=v1 --untracked-files=all)
    if ($LASTEXITCODE -ne 0) { throw "Runtime Release source status check failed" }
    if ($status.Count -ne 0) { throw "Runtime Release source worktree is not clean" }
}

function Test-CatalystPeX64 {
    param([Parameter(Mandatory = $true)][string]$Path)

    $stream = $null
    $reader = $null
    try {
        $stream = [IO.File]::Open(
            [IO.Path]::GetFullPath($Path),
            [IO.FileMode]::Open,
            [IO.FileAccess]::Read,
            [IO.FileShare]::Read
        )
        if ($stream.Length -lt 70) { return $false }
        $reader = [IO.BinaryReader]::new($stream)
        if ($reader.ReadUInt16() -ne 0x5a4d) { return $false }
        $stream.Position = 0x3c
        $peOffset = $reader.ReadUInt32()
        if ($peOffset -gt ($stream.Length - 6)) { return $false }
        $stream.Position = $peOffset
        if ($reader.ReadUInt32() -ne 0x00004550) { return $false }
        return $reader.ReadUInt16() -eq 0x8664
    } catch {
        return $false
    } finally {
        if ($null -ne $reader) { $reader.Dispose() }
        elseif ($null -ne $stream) { $stream.Dispose() }
    }
}

function Assert-CatalystWindowsReleaseFilesystem {
    param([Parameter(Mandatory = $true)][string]$Root)

    $resolvedRoot = [IO.Path]::GetFullPath($Root)
    if (-not (Test-Path -LiteralPath $resolvedRoot -PathType Container)) {
        throw "Windows Runtime Release root is missing"
    }
    $entries = @(
        Get-Item -LiteralPath $resolvedRoot -Force
        Get-ChildItem -LiteralPath $resolvedRoot -Force -Recurse
    )
    foreach ($entry in $entries) {
        if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
            throw "Windows Runtime Release contains a reparse point: $($entry.FullName)"
        }
    }
    foreach ($file in @($entries | Where-Object { -not $_.PSIsContainer })) {
        $relative = $file.FullName.Substring($resolvedRoot.Length + 1).Replace('\', '/')
        $streamPath = if ($file.FullName.StartsWith('\\?\')) {
            $file.FullName
        } else {
            '\\?\' + $file.FullName
        }
        foreach ($stream in @(Get-Item -LiteralPath $streamPath -Stream * -ErrorAction Stop)) {
            if ($stream.Stream -cne ':$DATA') {
                throw "Windows Runtime Release contains an alternate data stream: $($file.FullName):$($stream.Stream)"
            }
        }
        $privatePowerShell = $relative.StartsWith("runtime/powershell/7/", [StringComparison]::OrdinalIgnoreCase)
        $requiresX64Pe = $file.Extension -in @(".exe", ".dll", ".node") -and (
            -not $privatePowerShell -or $relative -ceq "runtime/powershell/7/pwsh.exe"
        )
        if ($requiresX64Pe -and -not (Test-CatalystPeX64 $file.FullName)) {
            throw "Windows Runtime Release executable is not PE x64: $($file.FullName)"
        }
    }
}
