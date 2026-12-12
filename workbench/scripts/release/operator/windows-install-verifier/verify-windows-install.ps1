#Requires -Version 7.0

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$InstallerPath,
    [Parameter(Mandatory = $true)][string]$ExpectedVersion,
    [Parameter(Mandatory = $true)][string]$ExpectedThumbprint,
    [Parameter(Mandatory = $true)][string]$ExpectedPublisher,
    [Parameter(Mandatory = $true)][string]$RuntimeVerifierPath
)

$ErrorActionPreference = 'Stop'
# Full serial Launcher envelope: 75 s native preflight + 135 s ElectronReady + 390 s relocation/
# vendor + 660 s Local Backend + 180 s RendererReady + 1 s terminal ACK = 1,441 s. Keep
# qualification bounded at 1,500 s, leaving 59 seconds for cross-process delivery and
# scheduler/AV variance.
$LAUNCHER_QUALIFICATION_TIMEOUT_MS = 1500000
$principal = [Security.Principal.WindowsPrincipal]::new(
    [Security.Principal.WindowsIdentity]::GetCurrent()
)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Windows installation smoke requires an elevated signing runner because Catalyst is installed per-machine.'
}
$ExpectedThumbprint = ($ExpectedThumbprint -replace '\s', '').ToUpperInvariant()
if ($ExpectedThumbprint -notmatch '^[0-9A-F]{40}$') {
    throw 'ExpectedThumbprint must be a 40-character SHA-1 certificate thumbprint.'
}

function Assert-AuthenticodeSignature {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Label
    )

    $signature = Get-AuthenticodeSignature -LiteralPath $Path
    if ($signature.Status -ne [Management.Automation.SignatureStatus]::Valid) {
        throw "$Label has invalid Authenticode status $($signature.Status): $Path"
    }
    if ($null -eq $signature.SignerCertificate) {
        throw "$Label has no signer certificate: $Path"
    }
    if ($signature.SignerCertificate.Thumbprint -ne $ExpectedThumbprint) {
        throw "$Label signer thumbprint does not match: $Path"
    }
    $publisher = $signature.SignerCertificate.GetNameInfo(
        [Security.Cryptography.X509Certificates.X509NameType]::SimpleName,
        $false
    )
    if ($publisher -ne $ExpectedPublisher) {
        throw "$Label publisher '$publisher' does not match '$ExpectedPublisher': $Path"
    }
    if ($null -eq $signature.TimeStamperCertificate) {
        throw "$Label has no trusted timestamp: $Path"
    }
}

function Assert-ShortcutTarget {
    param(
        [Parameter(Mandatory = $true)][object]$Shell,
        [Parameter(Mandatory = $true)][string]$ShortcutPath,
        [Parameter(Mandatory = $true)][string]$ExpectedTarget
    )

    if (-not (Test-Path -LiteralPath $ShortcutPath -PathType Leaf)) {
        throw "installed shortcut is missing: $ShortcutPath"
    }
    $target = [IO.Path]::GetFullPath([string]$Shell.CreateShortcut($ShortcutPath).TargetPath)
    if ($target -ne [IO.Path]::GetFullPath($ExpectedTarget)) {
        throw "shortcut target '$target' does not match Catalyst: $ShortcutPath"
    }
}

function Assert-OfficialFfmpegFile {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][string]$Label,
        [Parameter(Mandatory = $true)][long]$ExpectedLength,
        [Parameter(Mandatory = $true)][string]$ExpectedSha256
    )

    $metadata = Get-Item -LiteralPath $Path
    if ($metadata.Length -ne $ExpectedLength) {
        throw "$Label length $($metadata.Length) does not match the official Electron recovery lock: $Path"
    }
    $actualSha256 = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
    if ($actualSha256 -ne $ExpectedSha256) {
        throw "$Label SHA-256 does not match the official Electron recovery lock: $Path"
    }
}

function Assert-InstalledProductVersion {
    param(
        [Parameter(Mandatory = $true)][string]$ActualVersion,
        [Parameter(Mandatory = $true)][string]$ExpectedVersion
    )

    # Electron Builder may encode the three-part package version with Windows' conventional zero
    # revision. Do not accept a semantic-version prefix such as 1.2.30 for release 1.2.3.
    if ($ActualVersion -ne $ExpectedVersion -and $ActualVersion -ne "$ExpectedVersion.0") {
        throw "installed version $ActualVersion does not match $ExpectedVersion"
    }
}

function Test-AuthoritativeStartupCompletion {
    param([Parameter(Mandatory = $true)][string]$DataRoot)

    # A window plus a Chromium renderer can be only the startup shell. Require the three durable
    # milestones produced by one Electron diagnostic session after Local Backend handshake and the
    # Renderer's explicit business-ready proof. This remains authoritative if the transient Launcher
    # pipe itself becomes unavailable.
    $sessions = @{}
    $observabilityRoot = Join-Path $DataRoot 'diagnostics\observability-v1'
    foreach ($name in @('events.previous.ndjson', 'events.ndjson')) {
        $eventPath = Join-Path $observabilityRoot $name
        if (-not (Test-Path -LiteralPath $eventPath -PathType Leaf)) { continue }
        try {
            $metadata = Get-Item -LiteralPath $eventPath
            if ($metadata.Length -gt (2 * 1024 * 1024)) { return $false }
            foreach ($line in @(Get-Content -LiteralPath $eventPath -ErrorAction Stop)) {
                if ([string]::IsNullOrWhiteSpace([string]$line)) { continue }
                if ([Text.Encoding]::UTF8.GetByteCount([string]$line) -gt (4 * 1024)) {
                    return $false
                }
                try { $event = [string]$line | ConvertFrom-Json -ErrorAction Stop }
                catch { continue }
                $session = [string]$event.diagnosticSessionId
                if ($event.schemaVersion -ne 1 -or
                    $event.kind -ne 'stage' -or
                    $event.outcome -ne 'succeeded' -or
                    $session -notmatch '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$') {
                    continue
                }
                if (-not $sessions.ContainsKey($session)) { $sessions[$session] = 0 }
                if ($event.processRole -eq 'local-backend' -and
                    $event.layer -eq 'local-backend' -and
                    $event.name -eq 'localBackendTransport') {
                    $sessions[$session] = [int]$sessions[$session] -bor 1
                } elseif ($event.processRole -eq 'renderer' -and
                    $event.layer -eq 'renderer' -and
                    $event.name -eq 'businessReady') {
                    $sessions[$session] = [int]$sessions[$session] -bor 2
                } elseif ($event.processRole -eq 'electron' -and
                    $event.layer -eq 'electron' -and
                    $event.name -eq 'startupCompleted') {
                    $sessions[$session] = [int]$sessions[$session] -bor 4
                }
            }
        } catch {
            # The Electron writer may be publishing the current batch. The bounded caller polls until
            # the release deadline instead of treating a sharing race as a product failure.
            continue
        }
    }
    return @($sessions.Values | Where-Object { [int]$_ -eq 7 }).Count -gt 0
}

function Get-InstalledApplicationProcesses {
    param([Parameter(Mandatory = $true)][string]$ApplicationPath)

    $expected = [IO.Path]::GetFullPath($ApplicationPath)
    return @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
        -not [string]::IsNullOrWhiteSpace([string]$_.ExecutablePath) -and
        [IO.Path]::GetFullPath([string]$_.ExecutablePath).Equals(
            $expected,
            [StringComparison]::OrdinalIgnoreCase
        )
    })
}

function Get-InstalledProductProcesses {
    param([Parameter(Mandatory = $true)][string]$ApplicationRoot)

    $prefix = [IO.Path]::GetFullPath($ApplicationRoot).TrimEnd('\') + '\'
    return @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
        -not [string]::IsNullOrWhiteSpace([string]$_.ExecutablePath) -and
        [IO.Path]::GetFullPath([string]$_.ExecutablePath).StartsWith(
            $prefix,
            [StringComparison]::OrdinalIgnoreCase
        )
    })
}

$InstallerPath = (Resolve-Path -LiteralPath $InstallerPath).Path
$RuntimeVerifierPath = (Resolve-Path -LiteralPath $RuntimeVerifierPath).Path
if ((Split-Path -Parent $RuntimeVerifierPath) -ne [IO.Path]::GetFullPath($PSScriptRoot) -or
    (Split-Path -Leaf $RuntimeVerifierPath) -ne 'verify-installed-runtime.mjs') {
    throw 'Runtime verifier must be the protected sibling of the elevated verifier.'
}
$electronRecoveryLockPath = Join-Path $PSScriptRoot 'windows-electron-recovery.lock.json'
if (-not (Test-Path -LiteralPath $electronRecoveryLockPath -PathType Leaf)) {
    throw 'Protected Electron recovery lock is missing beside the elevated verifier.'
}
$electronRecoveryLock = Get-Content -Raw -LiteralPath $electronRecoveryLockPath | ConvertFrom-Json
$lockedFfmpeg = $electronRecoveryLock.files.'ffmpeg.dll'
if ($electronRecoveryLock.schemaVersion -ne 1 -or
    [string]::IsNullOrWhiteSpace([string]$electronRecoveryLock.electronVersion) -or
    $null -eq $lockedFfmpeg -or
    [long]$lockedFfmpeg.length -le 0 -or
    [string]$lockedFfmpeg.sha256 -notmatch '^[0-9a-fA-F]{64}$') {
    throw 'Official Electron recovery lock has an invalid ffmpeg.dll entry.'
}
$expectedFfmpegLength = [long]$lockedFfmpeg.length
$expectedFfmpegSha256 = ([string]$lockedFfmpeg.sha256).ToUpperInvariant()
Assert-AuthenticodeSignature -Path $InstallerPath -Label 'installer'
$temporaryRoot = if ([string]::IsNullOrWhiteSpace($env:RUNNER_TEMP)) {
    [IO.Path]::GetTempPath()
} else {
    $env:RUNNER_TEMP
}
$installRoot = Join-Path $temporaryRoot 'CatalystReleaseInstall'
$normalizedInstallRoot = [IO.Path]::GetFullPath($installRoot).TrimEnd('\')
$productRegistryKey = '519da114-43d8-563a-ab01-7a416c8f8a0f'
$registryTargets = @(
    "HKLM\Software\$productRegistryKey",
    "HKCU\Software\$productRegistryKey",
    "HKLM\Software\Microsoft\Windows\CurrentVersion\Uninstall\$productRegistryKey",
    "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\$productRegistryKey"
)
$existingInstallRoots = @()
foreach ($registryPath in @("HKLM:\Software\$productRegistryKey", "HKCU:\Software\$productRegistryKey")) {
    $registered = Get-ItemProperty -LiteralPath $registryPath -ErrorAction SilentlyContinue
    $registeredLocation = [string]$registered.InstallLocation
    if (-not [string]::IsNullOrWhiteSpace($registeredLocation)) {
        $existingInstallRoots += [IO.Path]::GetFullPath($registeredLocation).TrimEnd('\')
    }
}
$runningExistingProcesses = @(Get-CimInstance Win32_Process | Where-Object {
    $executablePath = [string]$_.ExecutablePath
    if ([string]::IsNullOrWhiteSpace($executablePath)) { return $false }
    foreach ($root in $existingInstallRoots) {
        if ($executablePath.StartsWith("$root\", [StringComparison]::OrdinalIgnoreCase)) {
            return $true
        }
    }
    return $false
})
if ($runningExistingProcesses.Count -ne 0) {
    throw 'Close the existing Catalyst installation before the isolated release smoke test.'
}
$registrationBackupRoot = Join-Path $temporaryRoot (
    'CatalystReleaseRegistrationBackup-' + [Guid]::NewGuid().ToString('N')
)
$registryBackups = @()
$shell = New-Object -ComObject WScript.Shell
$startMenuShortcut = Join-Path $shell.SpecialFolders.Item('AllUsersPrograms') 'Cata.lnk'
$desktopShortcut = Join-Path $shell.SpecialFolders.Item('AllUsersDesktop') 'Cata.lnk'
$shortcutTargets = @($startMenuShortcut, $desktopShortcut)
$shortcutBackups = @()
$restoreErrors = @()
$registrationIsolated = $false
$installedLaunchDataRoot = $null
$sentinelRoot = Join-Path $env:APPDATA 'Catalyst'
$sentinel = Join-Path $sentinelRoot 'installer-preserve-release-smoke.txt'
$orphanRuntime = $null
New-Item -ItemType Directory -Path $sentinelRoot -Force | Out-Null
[IO.File]::WriteAllText($sentinel, 'preserve')

try {
    New-Item -ItemType Directory -Path $registrationBackupRoot -Force | Out-Null
    for ($index = 0; $index -lt $registryTargets.Count; $index += 1) {
        $target = $registryTargets[$index]
        & reg.exe query $target *> $null
        if ($LASTEXITCODE -eq 0) {
            $backupPath = Join-Path $registrationBackupRoot "registry-$index.reg"
            & reg.exe export $target $backupPath /y *> $null
            if ($LASTEXITCODE -ne 0) { throw "Could not snapshot Catalyst registry target $index." }
            $registryBackups += [pscustomobject]@{ target = $target; path = $backupPath }
        }
    }
    for ($index = 0; $index -lt $shortcutTargets.Count; $index += 1) {
        $target = $shortcutTargets[$index]
        if (Test-Path -LiteralPath $target -PathType Leaf) {
            $backupPath = Join-Path $registrationBackupRoot "shortcut-$index.lnk"
            Copy-Item -LiteralPath $target -Destination $backupPath -Force
            $shortcutBackups += [pscustomobject]@{ target = $target; path = $backupPath }
        }
    }
    $registrationIsolated = $true
    foreach ($target in $registryTargets) { & reg.exe delete $target /f *> $null }

    $install = Start-Process -FilePath $InstallerPath -ArgumentList @('/S', "/D=$installRoot") -Wait -PassThru -WindowStyle Hidden
    if ($install.ExitCode -ne 0) { throw "installer exited $($install.ExitCode)" }
    $application = Join-Path $installRoot 'Cata.exe'
    $launcher = Join-Path $installRoot 'Cata Launcher.exe'
    $processSupervisor = Join-Path $installRoot 'Cata Process Supervisor.exe'
    $ffmpeg = Join-Path $installRoot 'ffmpeg.dll'
    $ffmpegBackup = Join-Path $installRoot 'ffmpeg.dll.bak'
    if (-not (Test-Path -LiteralPath $ffmpeg -PathType Leaf) -or
        -not (Test-Path -LiteralPath $ffmpegBackup -PathType Leaf)) {
      throw 'Installed Electron ffmpeg recovery pair is incomplete.'
    }
    if ((Get-FileHash -LiteralPath $ffmpeg -Algorithm SHA256).Hash -ne
        (Get-FileHash -LiteralPath $ffmpegBackup -Algorithm SHA256).Hash) {
      throw 'Installed Electron ffmpeg recovery pair does not match.'
    }
    Assert-OfficialFfmpegFile -Path $ffmpeg -Label 'installed ffmpeg.dll' `
        -ExpectedLength $expectedFfmpegLength -ExpectedSha256 $expectedFfmpegSha256
    Assert-OfficialFfmpegFile -Path $ffmpegBackup -Label 'installed ffmpeg.dll.bak' `
        -ExpectedLength $expectedFfmpegLength -ExpectedSha256 $expectedFfmpegSha256
    $uninstaller = Join-Path $installRoot 'Uninstall Cata.exe'
    foreach ($path in @($application, $launcher, $processSupervisor, $uninstaller, $sentinel)) {
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "installation smoke file is missing: $path" }
    }
    Assert-AuthenticodeSignature -Path $application -Label 'installed application'
    Assert-AuthenticodeSignature -Path $launcher -Label 'installed launcher'
    Assert-AuthenticodeSignature -Path $processSupervisor -Label 'installed process supervisor'
    Assert-AuthenticodeSignature -Path $uninstaller -Label 'installed uninstaller'

    Assert-ShortcutTarget -Shell $shell -ShortcutPath $startMenuShortcut -ExpectedTarget $launcher
    Assert-ShortcutTarget -Shell $shell -ShortcutPath $desktopShortcut -ExpectedTarget $launcher

    $installRecord = Get-ItemProperty -LiteralPath "HKLM:\Software\$productRegistryKey"
    if ([IO.Path]::GetFullPath([string]$installRecord.InstallLocation).TrimEnd('\') -ne $normalizedInstallRoot) {
        throw 'machine installation record has the wrong InstallLocation'
    }
    if ([string]::IsNullOrWhiteSpace([string]$installRecord.installSessionId)) {
        throw 'machine installation record is missing installSessionId'
    }

    $removedFfmpeg = Join-Path $registrationBackupRoot 'ffmpeg.dll.before-recovery'
    Move-Item -LiteralPath $ffmpeg -Destination $removedFfmpeg
    $launcherSmoke = Start-Process -FilePath (Join-Path $installRoot 'Cata Launcher.exe') -ArgumentList '--smoke' -Wait -PassThru -WindowStyle Hidden
    if ($launcherSmoke.ExitCode -ne 0) { throw "Launcher smoke exited $($launcherSmoke.ExitCode)" }
    if (-not (Test-Path -LiteralPath $ffmpeg -PathType Leaf) -or
        (Get-FileHash -LiteralPath $ffmpeg -Algorithm SHA256).Hash -ne
        (Get-FileHash -LiteralPath $ffmpegBackup -Algorithm SHA256).Hash) {
      throw 'Launcher smoke did not restore the pinned Electron ffmpeg runtime.'
    }
    Assert-OfficialFfmpegFile -Path $ffmpeg -Label 'restored ffmpeg.dll' `
        -ExpectedLength $expectedFfmpegLength -ExpectedSha256 $expectedFfmpegSha256
    Assert-OfficialFfmpegFile -Path $ffmpegBackup -Label 'recovery ffmpeg.dll.bak' `
        -ExpectedLength $expectedFfmpegLength -ExpectedSha256 $expectedFfmpegSha256
    $actualVersion = (Get-Item -LiteralPath $application).VersionInfo.ProductVersion
    Assert-InstalledProductVersion -ActualVersion $actualVersion -ExpectedVersion $ExpectedVersion

    # Exercise the same native boundary used by installed shortcuts. The synthetic --smoke case
    # above proves ffmpeg repair; this normal invocation must additionally prove that Launcher can
    # supervise the packaged Electron process through renderer readiness.
    $installedLaunchDataRoot = Join-Path $temporaryRoot (
        'CatalystReleaseLaunch-' + [Guid]::NewGuid().ToString('N')
    )
    $previousDataRoot = [Environment]::GetEnvironmentVariable('CATALYST_DATA_ROOT', 'Process')
    try {
        $env:CATALYST_DATA_ROOT = $installedLaunchDataRoot
        $launcherProcess = Start-Process -FilePath $launcher -PassThru
        if (-not $launcherProcess.WaitForExit($LAUNCHER_QUALIFICATION_TIMEOUT_MS)) {
            throw 'Installed Launcher did not settle a real Electron startup within 25 minutes.'
        }
        if ($launcherProcess.ExitCode -ne 0) {
            throw "Installed Launcher reported real Electron startup failure: $($launcherProcess.ExitCode)"
        }

        $visibleMainProcess = $null
        $rendererProcesses = @()
        $authoritativeStartupCompleted = $false
        $visibilityDeadline = [DateTime]::UtcNow.AddSeconds(180)
        do {
            $installedProcesses = @(Get-InstalledApplicationProcesses -ApplicationPath $application)
            $rendererProcesses = @($installedProcesses | Where-Object {
                [string]$_.CommandLine -match '--type=renderer(?:\s|$)'
            })
            $mainProcessRecord = $installedProcesses | Where-Object {
                [string]$_.CommandLine -notmatch '--type='
            } | Select-Object -First 1
            $visibleMainProcess = if ($null -eq $mainProcessRecord) {
                $null
            } else {
                Get-Process -Id ([int]$mainProcessRecord.ProcessId) -ErrorAction SilentlyContinue
            }
            if ($null -ne $visibleMainProcess) { $visibleMainProcess.Refresh() }
            $authoritativeStartupCompleted = Test-AuthoritativeStartupCompletion `
                -DataRoot $installedLaunchDataRoot
            if ($null -ne $visibleMainProcess -and
                $visibleMainProcess.MainWindowHandle -ne [IntPtr]::Zero -and
                $rendererProcesses.Count -gt 0 -and
                $authoritativeStartupCompleted) {
                break
            }
            Start-Sleep -Milliseconds 250
        } while ([DateTime]::UtcNow -lt $visibilityDeadline)
        if ($null -eq $visibleMainProcess -or
            $visibleMainProcess.MainWindowHandle -eq [IntPtr]::Zero -or
            $rendererProcesses.Count -eq 0 -or
            -not $authoritativeStartupCompleted) {
            throw 'Installed Launcher succeeded without authoritative Local Backend, business-ready Renderer, and startupCompleted evidence.'
        }

        if (-not $visibleMainProcess.CloseMainWindow()) {
            throw 'Installed Catalyst window rejected the controlled close request.'
        }
        $shutdownDeadline = [DateTime]::UtcNow.AddSeconds(45)
        do {
            $remainingApplicationProcesses = @(
                Get-InstalledProductProcesses -ApplicationRoot $installRoot
            )
            if ($remainingApplicationProcesses.Count -eq 0) { break }
            Start-Sleep -Milliseconds 250
        } while ([DateTime]::UtcNow -lt $shutdownDeadline)
        if ($remainingApplicationProcesses.Count -ne 0) {
            throw 'Installed Catalyst processes remained after the controlled window close.'
        }
    }
    finally {
        if ($null -eq $previousDataRoot) {
            Remove-Item Env:\CATALYST_DATA_ROOT -ErrorAction SilentlyContinue
        } else {
            $env:CATALYST_DATA_ROOT = $previousDataRoot
        }
    }

    $catalystRoot = Join-Path $installRoot 'resources\catalyst'
    $active = Get-Content -LiteralPath (Join-Path $catalystRoot 'active.json') -Raw | ConvertFrom-Json
    if ($active.schemaVersion -ne 4 -or $active.platform -ne 'windows-x64' -or
        [string]::IsNullOrWhiteSpace([string]$active.bundled.paths.appServer)) {
        throw 'installed Runtime activation must use the formal schema 4 bundled appServer path'
    }
    $appServer = Join-Path $catalystRoot ([string]$active.bundled.paths.appServer)
    if (-not (Test-Path -LiteralPath $appServer -PathType Leaf)) {
        throw 'installed Agent Runtime is missing'
    }
    $previousElectronRunAsNode = $env:ELECTRON_RUN_AS_NODE
    try {
        $env:ELECTRON_RUN_AS_NODE = '1'
        & $application $RuntimeVerifierPath --catalyst-root $catalystRoot
        if ($LASTEXITCODE -ne 0) { throw 'installed Runtime and Local Backend verification failed' }
        $orphanRuntime = Start-Process -FilePath $application -ArgumentList @(
            '-e', 'setInterval(()=>{},1000)'
        ) -PassThru -WindowStyle Hidden
    }
    finally {
        if ([string]::IsNullOrEmpty($previousElectronRunAsNode)) {
            Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
        }
        else {
            $env:ELECTRON_RUN_AS_NODE = $previousElectronRunAsNode
        }
    }
    Start-Sleep -Milliseconds 500
    if ($orphanRuntime.HasExited) { throw 'orphan Runtime fixture exited before uninstall' }

    $uninstall = Start-Process -FilePath $uninstaller -ArgumentList '/S' -Wait -PassThru -WindowStyle Hidden
    if ($uninstall.ExitCode -ne 0) { throw "uninstaller exited $($uninstall.ExitCode)" }
    if (-not $orphanRuntime.WaitForExit(15000)) { throw 'installed Runtime process remains after uninstall' }
    if (Test-Path -LiteralPath $installRoot) { throw 'program directory remains after uninstall' }
    if (-not (Test-Path -LiteralPath $sentinel -PathType Leaf)) { throw 'user data was removed by uninstall' }
    Write-Output 'Windows install, shortcuts, Launcher-to-Electron startup, visible Renderer, controlled shutdown, Electron Node host, native startup rescue, Local Backend handshake, Runtime smoke, process-tree uninstall, process supervisor packaging, and Authenticode verified.'
}
finally {
    if ($null -ne $orphanRuntime -and -not $orphanRuntime.HasExited) {
        Stop-Process -Id $orphanRuntime.Id -Force -ErrorAction SilentlyContinue
    }
    if (-not [string]::IsNullOrWhiteSpace($installedLaunchDataRoot)) {
        try {
            foreach ($process in @(Get-InstalledProductProcesses -ApplicationRoot $installRoot)) {
                Stop-Process -Id ([int]$process.ProcessId) -Force -ErrorAction SilentlyContinue
            }
            $normalizedTemporaryRoot = [IO.Path]::GetFullPath($temporaryRoot).TrimEnd('\') + '\'
            $normalizedLaunchDataRoot = [IO.Path]::GetFullPath($installedLaunchDataRoot)
            if ($normalizedLaunchDataRoot.StartsWith(
                $normalizedTemporaryRoot,
                [StringComparison]::OrdinalIgnoreCase
            ) -and (Test-Path -LiteralPath $normalizedLaunchDataRoot)) {
                Remove-Item -LiteralPath $normalizedLaunchDataRoot -Recurse -Force
            }
        } catch { $restoreErrors += "Installed launch cleanup failed: $($_.Exception.Message)" }
    }
    try {
        $remainingUninstaller = Join-Path $installRoot 'Uninstall Cata.exe'
        if (Test-Path -LiteralPath $remainingUninstaller -PathType Leaf) {
            $cleanup = Start-Process -FilePath $remainingUninstaller -ArgumentList '/S' -Wait -PassThru -WindowStyle Hidden
            if ($cleanup.ExitCode -ne 0) { $restoreErrors += "Test uninstaller cleanup exited $($cleanup.ExitCode)." }
        }
    } catch { $restoreErrors += "Test uninstall cleanup failed: $($_.Exception.Message)" }
    try {
        $normalizedTemporaryRoot = [IO.Path]::GetFullPath($temporaryRoot).TrimEnd('\') + '\'
        if ([IO.Path]::GetFullPath($installRoot).StartsWith(
            $normalizedTemporaryRoot,
            [StringComparison]::OrdinalIgnoreCase
        ) -and (Test-Path -LiteralPath $installRoot)) {
            Remove-Item -LiteralPath $installRoot -Recurse -Force
        }
    } catch { $restoreErrors += "Test install directory cleanup failed: $($_.Exception.Message)" }

    if ($registrationIsolated) {
        foreach ($target in $registryTargets) { & reg.exe delete $target /f *> $null }
        foreach ($backup in $registryBackups) {
            try {
                & reg.exe import $backup.path *> $null
                if ($LASTEXITCODE -ne 0) { $restoreErrors += "Registry restore failed for $($backup.target)." }
            } catch { $restoreErrors += "Registry restore failed for $($backup.target): $($_.Exception.Message)" }
        }
        for ($index = 0; $index -lt $shortcutTargets.Count; $index += 1) {
            $target = $shortcutTargets[$index]
            $backup = @($shortcutBackups | Where-Object target -eq $target)
            try {
                if ($backup.Count -eq 1) {
                    Copy-Item -LiteralPath $backup[0].path -Destination $target -Force
                } elseif (Test-Path -LiteralPath $target) {
                    Remove-Item -LiteralPath $target -Force
                }
            } catch { $restoreErrors += "Shortcut restore failed for index ${index}: $($_.Exception.Message)" }
        }
    }
    if (Test-Path -LiteralPath $sentinel) { Remove-Item -LiteralPath $sentinel -Force }
    if ($restoreErrors.Count -eq 0 -and (Test-Path -LiteralPath $registrationBackupRoot)) {
        Remove-Item -LiteralPath $registrationBackupRoot -Recurse -Force
    }
    if ($restoreErrors.Count -ne 0) {
        throw "Release smoke cleanup could not restore the existing installation: $($restoreErrors -join ' ')"
    }
}
