# Embedded in the NSIS plugin directory, never loaded from the installation being replaced.
# Keep compatible with Windows PowerShell 5.1. Dot-sourcing exposes only the pure planner.
function Get-CatalystInstallerProcessPlan {
    param(
        [object[]]$Processes,
        [uint32]$CurrentProcessId,
        [string[]]$InstallRoots,
        [string[]]$RemovalRoots,
        [string]$AppExecutable,
        [string]$InstallerPath
    )

    $comparison = [StringComparison]::OrdinalIgnoreCase
    $separator = [IO.Path]::DirectorySeparatorChar
    $roots = @($InstallRoots | Where-Object { $_ } | ForEach-Object {
        [IO.Path]::GetFullPath($_).TrimEnd($separator) + $separator
    } | Select-Object -Unique)
    $removal = @($RemovalRoots | Where-Object { $_ } | ForEach-Object {
        [IO.Path]::GetFullPath($_).TrimEnd($separator) + $separator
    } | Select-Object -Unique)
    $byId = @{}
    foreach ($entry in $Processes) { $byId[[uint32]$entry.ProcessId] = $entry }
    if (-not $byId.ContainsKey($CurrentProcessId)) {
        throw 'Cannot identify the installer helper process.'
    }
    $appNames = @($AppExecutable, 'Cata.exe', 'Cata Launcher.exe', 'Cata Process Supervisor.exe',
        'Catalyst.exe', 'Catalyst Preview.exe', 'Catalyst Launcher.exe',
        'Catalyst Doctor.exe', 'Catalyst Process Supervisor.exe',
        'catalyst-core-service.exe', 'catalyst-app-server.exe')
    $protected = New-Object 'System.Collections.Generic.HashSet[uint32]'
    $ancestorId = $CurrentProcessId
    $depth = 0
    while ($ancestorId -ne 0 -and -not $protected.Contains($ancestorId)) {
        $ancestor = $byId[$ancestorId]
        if ($null -eq $ancestor) { break }
        # Automatic updates can originate in the installed app. The helper and its direct
        # installer parent are always protected; stop walking at the app that launched setup
        # so it can be closed. A setup renamed to the app filename is protected by source path.
        $applicationAncestor = $false
        if ($depth -ge 2 -and $ancestor.ExecutablePath -and
            -not [string]::Equals($ancestor.ExecutablePath, $InstallerPath, $comparison)) {
            foreach ($root in $roots) {
                foreach ($name in $appNames) {
                    if ([string]::Equals($ancestor.ExecutablePath, "$root$name", $comparison)) {
                        $applicationAncestor = $true
                    }
                }
            }
        }
        if ($applicationAncestor) { break }
        $null = $protected.Add($ancestorId)
        $ancestorId = [uint32]$ancestor.ParentProcessId
        $depth++
    }

    # Protect the outer setup as well as any elevated/temporary copy. Before an upgrade,
    # none of these executable paths may be inside a directory the old uninstaller removes.
    $protectedPaths = @($InstallerPath) + @($Processes | Where-Object {
        $protected.Contains([uint32]$_.ProcessId)
    } | ForEach-Object { $_.ExecutablePath })
    $blocked = $false
    foreach ($executable in $protectedPaths) {
        if (-not $executable) { continue }
        $fullPath = [IO.Path]::GetFullPath($executable)
        foreach ($root in $removal) {
            if ($fullPath.StartsWith($root, $comparison)) { $blocked = $true }
        }
    }

    $targets = @($Processes | Where-Object {
        $entry = $_
        if (-not $entry.ExecutablePath -or $protected.Contains([uint32]$entry.ProcessId)) {
            return $false
        }
        $fullPath = [IO.Path]::GetFullPath($entry.ExecutablePath)
        foreach ($root in $roots) {
            if (-not $fullPath.StartsWith($root, $comparison)) { continue }
            $relative = $fullPath.Substring($root.Length)
            # Root launchers and the packaged resources tree own application processes.
            # A downloaded setup.exe or arbitrary executable beside Catalyst is not owned.
            if ($appNames -contains $relative -or
                $relative.StartsWith("resources$separator", $comparison)) { return $true }
        }
        return $false
    })
    [pscustomobject]@{ Targets = $targets; InstallerInsideRemovalRoot = $blocked }
}

if ($MyInvocation.InvocationName -ne '.') {
    $ErrorActionPreference = 'Stop'
    try {
        $installRoot = $env:CATALYST_INSTALL_TARGET_ROOT
        $appExecutable = $env:CATALYST_INSTALL_APP_FILENAME
        if (-not $installRoot -or -not $appExecutable -or -not $env:CATALYST_INSTALL_SOURCE) {
            throw 'Missing installer process cleanup context.'
        }
        $previousRoots = @($env:CATALYST_INSTALL_MACHINE_ROOT, $env:CATALYST_INSTALL_USER_ROOT) |
            Where-Object { $_ }
        $removalRoots = @()
        if ($env:CATALYST_INSTALL_IS_UNINSTALL -ne '1') {
            $removalRoots = @($previousRoots)
            if ((Test-Path -LiteralPath (Join-Path $installRoot $appExecutable)) -or
                (Test-Path -LiteralPath (Join-Path $installRoot 'Catalyst.exe')) -or
                (Test-Path -LiteralPath (Join-Path $installRoot 'Catalyst Preview.exe'))) {
                $removalRoots += $installRoot
            }
        }
        $plan = Get-CatalystInstallerProcessPlan -Processes @(Get-CimInstance Win32_Process) `
            -CurrentProcessId $PID -InstallRoots (@($installRoot) + @($previousRoots)) `
            -RemovalRoots $removalRoots -AppExecutable $appExecutable `
            -InstallerPath $env:CATALYST_INSTALL_SOURCE
        if ($plan.InstallerInsideRemovalRoot) { exit 3 }

        foreach ($entry in $plan.Targets) {
            $running = Get-Process -Id $entry.ProcessId -ErrorAction SilentlyContinue
            if ($null -eq $running -or $running.HasExited) { continue }
            try {
                # NSIS can run 32-bit PowerShell: Get-Process.Path is then null for 64-bit apps.
                # Recheck via CIM instead, including creation time to reject a reused PID.
                $current = Get-CimInstance Win32_Process -Filter "ProcessId = $([uint32]$entry.ProcessId)"
                if ($null -eq $current -or $running.HasExited) { continue }
                if (-not [string]::Equals($current.ExecutablePath, $entry.ExecutablePath, [StringComparison]::OrdinalIgnoreCase) -or
                    $current.CreationDate -ne $entry.CreationDate) {
                    throw 'A process identity changed during installer cleanup.'
                }
                Stop-Process -InputObject $running -Force -ErrorAction Stop
                if (-not $running.WaitForExit(15000)) { throw 'Catalyst process did not exit.' }
            } catch {
                if (-not $running.HasExited) { throw }
            } finally {
                $running.Dispose()
            }
        }
        exit 0
    } catch {
        Write-Error $_ -ErrorAction Continue
        exit 2
    }
}
