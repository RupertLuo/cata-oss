$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '../../build/installer-processes.ps1')

# Regression fixtures only: never enumerate or terminate real processes. Uses host-native
# absolute paths so the production selection logic also runs under pwsh on macOS/Linux.
$root = Join-Path ([IO.Path]::GetTempPath()) 'catalyst-installer-fixture'
$outside = "$root-other"
function ProcessRow($id, $parent, $relative, $base = $root) {
    [pscustomobject]@{ ProcessId = $id; ParentProcessId = $parent; ExecutablePath = (Join-Path $base $relative) }
}
function Assert-Ids($actual, $expected) {
    if ((@($actual | Sort-Object) -join ',') -ne (@($expected | Sort-Object) -join ',')) {
        throw "Expected process IDs $expected, got $actual"
    }
}

$rows = @(
    (ProcessRow 10 0 'setup.exe'),
    (ProcessRow 11 10 'Cata.exe'), # elevated installer renamed to the app filename
    (ProcessRow 12 11 'powershell.exe' $outside),
    (ProcessRow 20 0 'Cata.exe'),
    (ProcessRow 21 20 'Cata Launcher.exe'),
    (ProcessRow 22 20 'Cata Process Supervisor.exe'),
    (ProcessRow 23 20 'resources/runtime/node.exe'),
    (ProcessRow 24 20 'resources/runtime/catalyst-app-server.exe'),
    (ProcessRow 25 0 'Catalyst Preview.exe'),
    (ProcessRow 26 0 'Catalyst.exe'),
    (ProcessRow 27 0 'Catalyst Launcher.exe'),
    (ProcessRow 28 0 'Catalyst Process Supervisor.exe'),
    (ProcessRow 30 0 'unrelated.exe'),
    (ProcessRow 31 0 'downloads/another-setup.exe'),
    (ProcessRow 32 0 'Cata.exe' $outside),
    (ProcessRow 33 0 'resources-other/node.exe')
)
$argsForPlan = @{
    Processes = $rows; CurrentProcessId = 12; InstallRoots = @($root)
    RemovalRoots = @(); AppExecutable = 'Cata.exe'; InstallerPath = (Join-Path $root 'setup.exe')
}
$plan = Get-CatalystInstallerProcessPlan @argsForPlan
Assert-Ids $plan.Targets.ProcessId @(20, 21, 22, 23, 24, 25, 26, 27, 28)
if ($plan.InstallerInsideRemovalRoot) { throw 'Fresh same-directory installation must be allowed' }
Write-Output 'PASS: same-directory installer and ancestors survive; only packaged processes are selected'

$argsForPlan.RemovalRoots = @($root)
$plan = Get-CatalystInstallerProcessPlan @argsForPlan
if (-not $plan.InstallerInsideRemovalRoot) { throw 'Upgrade must stop before deleting a running installer' }
Write-Output 'PASS: same-directory upgrade is blocked before cleanup'

$argsForPlan.InstallerPath = Join-Path $outside 'setup.exe'
$plan = Get-CatalystInstallerProcessPlan @argsForPlan
if (-not $plan.InstallerInsideRemovalRoot) { throw 'Relocated/elevated installer must still protect its ancestor' }
Write-Output 'PASS: installer ancestor inside an old installation also blocks removal'

$argsForPlan.Processes = @(
    (ProcessRow 10 0 'setup.exe' $outside),
    (ProcessRow 11 10 'elevated.exe' $outside),
    (ProcessRow 12 11 'powershell.exe' $outside),
    (ProcessRow 20 0 'Cata.exe')
)
$plan = Get-CatalystInstallerProcessPlan @argsForPlan
Assert-Ids $plan.Targets.ProcessId @(20)
if ($plan.InstallerInsideRemovalRoot) { throw 'Installer outside old installation must allow upgrade' }
Write-Output 'PASS: external installer permits upgrade'

$argsForPlan.Processes[0].ParentProcessId = 20
$plan = Get-CatalystInstallerProcessPlan @argsForPlan
Assert-Ids $plan.Targets.ProcessId @(20)
if ($plan.InstallerInsideRemovalRoot) { throw 'The app launching an automatic update must not block setup' }
Write-Output 'PASS: automatic update can close the app that launched setup'

$argsForPlan.Processes = @()
try {
    $null = Get-CatalystInstallerProcessPlan @argsForPlan
    throw 'Expected missing process identity to fail closed'
} catch {
    if ($_.Exception.Message -notlike '*Cannot identify the installer helper process*') { throw }
}
Write-Output 'PASS: missing process identity fails closed'

# Exercise the real entry point too, substituting only Windows/process side effects.
$global:CatalystFixtureStopped = @()
$global:CatalystFixtureHasInstalledApp = $false
$global:CatalystFixtureInventory = @(
    (ProcessRow 10 0 'setup.exe'),
    (ProcessRow $PID 10 'powershell.exe' $outside),
    (ProcessRow 20 0 'Cata.exe'),
    (ProcessRow 30 0 'other.exe')
)
function Get-CimInstance {
    param($ClassName, $Filter)
    if ($Filter) {
        $targetId = [uint32]($Filter -replace '^ProcessId = ', '')
        return $global:CatalystFixtureInventory | Where-Object { $_.ProcessId -eq $targetId }
    }
    $global:CatalystFixtureInventory
}
function Test-Path {
    param($LiteralPath)
    $global:CatalystFixtureHasInstalledApp -and
        [IO.Path]::GetFileName($LiteralPath) -eq $global:CatalystFixtureInstalledName
}
$global:CatalystFixtureInstalledName = 'Cata.exe'
function Get-Process {
    param($Id, $ErrorAction)
    # 32-bit PowerShell cannot supply Get-Process.Path for the installed 64-bit application.
    $running = [pscustomobject]@{ Id = $Id; Path = $null; HasExited = $false }
    $running | Add-Member ScriptMethod WaitForExit { param($timeout) $this.HasExited }
    $running | Add-Member ScriptMethod Dispose { }
    $running
}
function Stop-Process {
    param($InputObject, [switch]$Force, $ErrorAction)
    $global:CatalystFixtureStopped += $InputObject.Id
    $InputObject.HasExited = $true
}
$env:CATALYST_INSTALL_TARGET_ROOT = $root
$env:CATALYST_INSTALL_MACHINE_ROOT = ''
$env:CATALYST_INSTALL_USER_ROOT = ''
$env:CATALYST_INSTALL_APP_FILENAME = 'Cata.exe'
$env:CATALYST_INSTALL_SOURCE = Join-Path $root 'setup.exe'
$env:CATALYST_INSTALL_IS_UNINSTALL = '0'
& (Join-Path $PSScriptRoot '../../build/installer-processes.ps1')
if ($LASTEXITCODE -ne 0) { throw "Fresh install helper exited $LASTEXITCODE" }
Assert-Ids $global:CatalystFixtureStopped @(20)
Write-Output 'PASS: entry point stops only selected app processes'

$global:CatalystFixtureStopped = @()
$env:CATALYST_INSTALL_USER_ROOT = $root
& (Join-Path $PSScriptRoot '../../build/installer-processes.ps1')
if ($LASTEXITCODE -ne 3) { throw "Expected move-installer exit 3, got $LASTEXITCODE" }
Assert-Ids $global:CatalystFixtureStopped @()
Write-Output 'PASS: registered per-user install blocks cleanup before any process is stopped'

$env:CATALYST_INSTALL_USER_ROOT = ''
$global:CatalystFixtureHasInstalledApp = $true
& (Join-Path $PSScriptRoot '../../build/installer-processes.ps1')
if ($LASTEXITCODE -ne 3) { throw 'Unregistered existing install must also block destructive cleanup' }
Assert-Ids $global:CatalystFixtureStopped @()
Write-Output 'PASS: existing app without registry also blocks destructive cleanup'

foreach ($legacyName in @('Catalyst.exe', 'Catalyst Preview.exe')) {
    $global:CatalystFixtureInstalledName = $legacyName
    & (Join-Path $PSScriptRoot '../../build/installer-processes.ps1')
    if ($LASTEXITCODE -ne 3) { throw "Legacy $legacyName must also block destructive cleanup" }
    Assert-Ids $global:CatalystFixtureStopped @()
}
Write-Output 'PASS: rebrand protects unregistered legacy installations before terminating processes'

$env:CATALYST_INSTALL_IS_UNINSTALL = '1'
& (Join-Path $PSScriptRoot '../../build/installer-processes.ps1')
if ($LASTEXITCODE -ne 0) { throw 'Uninstall must permit its own process inside the installation' }
Assert-Ids $global:CatalystFixtureStopped @(20)
Write-Output 'PASS: uninstall closes app processes while protecting its own ancestry'
