#Requires -Version 7.0

[CmdletBinding()]
param(
    [ValidateSet('Describe', 'Install', 'Uninstall')][string]$Mode = 'Describe',
    [Parameter(Mandatory = $true)][string]$RunnerRoot,
    [Parameter(Mandatory = $true)][string]$WorkspaceRoot,
    [Parameter(Mandatory = $true)][string]$ExpectedUser,
    [ValidateSet('Catalyst Windows Install Verifier')]
    [string]$TaskName = 'Catalyst Windows Install Verifier'
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$RunnerRoot = [IO.Path]::GetFullPath($RunnerRoot)
$WorkspaceRoot = [IO.Path]::GetFullPath($WorkspaceRoot)
$installRoot = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Catalyst Release Verifier'
$dataRoot = Join-Path $env:ProgramData 'Catalyst\ReleaseVerifier'
$nodePath = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'nodejs\node.exe'
$powershellPath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$verifierPowerShellPath = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'PowerShell\7\pwsh.exe'
$workerPath = Join-Path $installRoot 'windows-install-verifier-worker.mjs'
$policyPath = Join-Path $installRoot 'policy.json'
$escapedNode = $nodePath.Replace("'", "''")
$escapedWorker = $workerPath.Replace("'", "''")
$escapedPolicy = $policyPath.Replace("'", "''")
$workerCommand = "& '$escapedNode' '$escapedWorker' --serve --policy '$escapedPolicy'"

$sourceFiles = @(
    'windows-install-ticket.mjs',
    'windows-install-verifier-worker.mjs',
    'verify-windows-install.ps1',
    'verify-installed-runtime.mjs'
)
$recoveryLockName = 'windows-electron-recovery.lock.json'
$taskDefinition = [ordered]@{
    taskName = $TaskName
    user = $ExpectedUser
    logonType = 'Interactive'
    runLevel = 'Highest'
    delay = 'PT30S'
    restartInterval = 'PT1M'
    restartCount = 999
    multipleInstances = 'IgnoreNew'
    executionTimeLimit = 'PT0S'
    hidden = $true
    installRoot = $installRoot
    dataRoot = $dataRoot
    workspaceRoot = $WorkspaceRoot
    verifierPowerShell = $verifierPowerShellPath
    executable = $powershellPath
    arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -Command `"$workerCommand`""
    sourceFiles = $sourceFiles
}

if ($Mode -eq 'Describe') {
    $taskDefinition | ConvertTo-Json -Depth 5
    exit 0
}

if (-not $IsWindows) { throw 'Windows install verifier configuration requires Windows.' }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Install and Uninstall modes require an elevated PowerShell session.'
}
if (-not $identity.Name.Equals($ExpectedUser, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Configuration must run as $ExpectedUser; current identity is $($identity.Name)."
}
if ([IO.Path]::GetFullPath($installRoot) -ne
    [IO.Path]::GetFullPath((Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'Catalyst Release Verifier'))) {
    throw 'Protected install root validation failed.'
}
$runnerConfigPath = Join-Path $RunnerRoot '.runner'
if (-not (Test-Path -LiteralPath $runnerConfigPath -PathType Leaf)) {
    throw 'The configured GitHub Actions runner identity is missing.'
}
$runnerConfiguration = Get-Content -Raw -LiteralPath $runnerConfigPath | ConvertFrom-Json
if ([string]::IsNullOrWhiteSpace($runnerConfiguration.workFolder) -or
    -not [IO.Path]::GetFullPath([string]$runnerConfiguration.workFolder).Equals(
        $WorkspaceRoot,
        [StringComparison]::OrdinalIgnoreCase
    )) {
    throw 'WorkspaceRoot must exactly match the GitHub Actions runner workFolder.'
}
if ($WorkspaceRoot.TrimEnd('\') -eq [IO.Path]::GetPathRoot($WorkspaceRoot).TrimEnd('\')) {
    throw 'WorkspaceRoot cannot be a drive root.'
}

function Stop-VerifierProcess {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
        Where-Object {
            $_.ExecutablePath -and
            $_.ExecutablePath.Equals($nodePath, [StringComparison]::OrdinalIgnoreCase) -and
            $_.CommandLine -and
            $_.CommandLine.Contains($workerPath, [StringComparison]::OrdinalIgnoreCase)
        } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

if ($Mode -eq 'Uninstall') {
    Stop-VerifierProcess
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $installRoot) {
        Remove-Item -LiteralPath $installRoot -Recurse -Force
    }
    [ordered]@{ uninstalled = $true; taskName = $TaskName } | ConvertTo-Json
    exit 0
}

foreach ($required in @($nodePath, $powershellPath, $verifierPowerShellPath, $WorkspaceRoot)) {
    if (-not (Test-Path -LiteralPath $required)) { throw "Required verifier dependency is missing: $required" }
}
$sourceRoot = $PSScriptRoot
foreach ($name in $sourceFiles) {
    if (-not (Test-Path -LiteralPath (Join-Path $sourceRoot $name) -PathType Leaf)) {
        throw "Verifier source file is missing: $name"
    }
}
$trustSource = Join-Path $sourceRoot 'windows-install-verifier-trust.json'
if (-not (Test-Path -LiteralPath $trustSource -PathType Leaf)) {
    throw 'Pinned desktop update trust root is missing.'
}
$repositoryRoot = [IO.Path]::GetFullPath((Join-Path $sourceRoot '..\..\..\..'))
$recoveryLockSource = Join-Path $repositoryRoot "apps\desktop\build\$recoveryLockName"
if (-not (Test-Path -LiteralPath $recoveryLockSource -PathType Leaf)) {
    throw 'Pinned Electron recovery lock is missing.'
}

$existingTaskXml = $null
$existingTaskWasRunning = $false
$existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($existingTask) {
    $existingTaskXml = Export-ScheduledTask -TaskName $TaskName
    $existingTaskWasRunning = $existingTask.State -eq 'Running'
}
$staging = "$installRoot.staging-$([Guid]::NewGuid().ToString('N'))"
$backup = "$installRoot.backup-$([Guid]::NewGuid().ToString('N'))"
$installedNewGeneration = $false
$registeredNewTask = $false

try {
    Stop-VerifierProcess
    New-Item -ItemType Directory -Path $staging -Force | Out-Null
    foreach ($name in $sourceFiles) {
        Copy-Item -LiteralPath (Join-Path $sourceRoot $name) -Destination (Join-Path $staging $name)
    }
    Copy-Item -LiteralPath $trustSource -Destination (Join-Path $staging 'windows-install-verifier-trust.json')
    Copy-Item -LiteralPath $recoveryLockSource -Destination (Join-Path $staging $recoveryLockName)

    foreach ($directory in @(
        $dataRoot,
        (Join-Path $dataRoot 'requests'),
        (Join-Path $dataRoot 'results'),
        (Join-Path $dataRoot 'working'),
        (Join-Path $dataRoot 'diagnostics')
    )) { New-Item -ItemType Directory -Path $directory -Force | Out-Null }

    & icacls $staging /inheritance:r /grant:r `
        'SYSTEM:(OI)(CI)F' `
        'BUILTIN\Administrators:(OI)(CI)F' `
        'BUILTIN\Users:(OI)(CI)RX' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Failed to protect verifier code ACLs.' }

    $requestGrant = "${ExpectedUser}:(OI)(CI)M"
    $readGrant = "${ExpectedUser}:(OI)(CI)RX"
    & icacls $dataRoot /inheritance:r /grant:r `
        'SYSTEM:(OI)(CI)F' 'BUILTIN\Administrators:(OI)(CI)F' $readGrant | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Failed to configure verifier data ACLs.' }
    & icacls (Join-Path $dataRoot 'requests') /inheritance:r /grant:r `
        'SYSTEM:(OI)(CI)F' 'BUILTIN\Administrators:(OI)(CI)F' $requestGrant | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Failed to configure verifier data ACLs.' }
    & icacls (Join-Path $dataRoot 'results') /inheritance:r /grant:r `
        'SYSTEM:(OI)(CI)F' 'BUILTIN\Administrators:(OI)(CI)F' $readGrant | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Failed to configure verifier data ACLs.' }
    foreach ($privateDirectory in @('working', 'diagnostics')) {
        & icacls (Join-Path $dataRoot $privateDirectory) /inheritance:r /grant:r `
            'SYSTEM:(OI)(CI)F' 'BUILTIN\Administrators:(OI)(CI)F' | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Failed to configure verifier data ACLs.' }
    }

    $trust = Get-Content -Raw -LiteralPath (Join-Path $staging 'windows-install-verifier-trust.json') | ConvertFrom-Json
    $policy = [ordered]@{
        schemaVersion = 1
        workerVersion = '1.1.0'
        workspaceRoot = $WorkspaceRoot
        requestRoot = Join-Path $dataRoot 'requests'
        workingRoot = Join-Path $dataRoot 'working'
        resultRoot = Join-Path $dataRoot 'results'
        diagnosticRoot = Join-Path $dataRoot 'diagnostics'
        powershellPath = $verifierPowerShellPath
        verifierPath = Join-Path $installRoot 'verify-windows-install.ps1'
        runtimeVerifierPath = Join-Path $installRoot 'verify-installed-runtime.mjs'
        trust = $trust
    }
    $policy | ConvertTo-Json -Depth 5 |
        Set-Content -LiteralPath (Join-Path $staging 'policy.json') -Encoding utf8NoBOM

    if (Test-Path -LiteralPath $installRoot) { Move-Item -LiteralPath $installRoot -Destination $backup }
    Move-Item -LiteralPath $staging -Destination $installRoot
    $installedNewGeneration = $true

    $action = New-ScheduledTaskAction `
        -Execute $taskDefinition.executable `
        -Argument $taskDefinition.arguments `
        -WorkingDirectory $installRoot
    $taskPrincipal = New-ScheduledTaskPrincipal `
        -UserId $ExpectedUser `
        -LogonType Interactive `
        -RunLevel Highest
    $trigger = New-ScheduledTaskTrigger -AtLogOn -User $ExpectedUser
    $trigger.Delay = $taskDefinition.delay
    $settings = New-ScheduledTaskSettingsSet `
        -MultipleInstances IgnoreNew `
        -RestartCount $taskDefinition.restartCount `
        -RestartInterval (New-TimeSpan -Minutes 1) `
        -ExecutionTimeLimit ([TimeSpan]::Zero) `
        -StartWhenAvailable `
        -Hidden
    Register-ScheduledTask `
        -TaskName $TaskName `
        -Action $action `
        -Principal $taskPrincipal `
        -Trigger $trigger `
        -Settings $settings `
        -Force | Out-Null
    $registeredNewTask = $true
    Start-ScheduledTask -TaskName $TaskName

    $worker = $null
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    do {
        Start-Sleep -Milliseconds 500
        $worker = Get-CimInstance Win32_Process -Filter "Name='node.exe'" |
            Where-Object {
                $_.ExecutablePath -and
                $_.ExecutablePath.Equals($nodePath, [StringComparison]::OrdinalIgnoreCase) -and
                $_.CommandLine -and
                $_.CommandLine.Contains($workerPath, [StringComparison]::OrdinalIgnoreCase)
            } |
            Select-Object -First 1
        if ($worker) {
            $owner = Invoke-CimMethod -InputObject $worker -MethodName GetOwner
            $workerOwner = "$($owner.Domain)\$($owner.User)"
            if ($workerOwner.Equals($ExpectedUser, [StringComparison]::OrdinalIgnoreCase)) { break }
            $worker = $null
        }
    } while ([DateTime]::UtcNow -lt $deadline)
    if (-not $worker) { throw 'Elevated install verifier worker did not start within 30 seconds.' }

    if (Test-Path -LiteralPath $backup) { Remove-Item -LiteralPath $backup -Recurse -Force }
    [ordered]@{
        installed = $true
        task = $taskDefinition
        workerProcessId = [int]$worker.ProcessId
        workerOwner = $workerOwner
    } | ConvertTo-Json -Depth 6
} catch {
    Stop-VerifierProcess
    if ($registeredNewTask) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    }
    if ($installedNewGeneration -and (Test-Path -LiteralPath $installRoot)) {
        Remove-Item -LiteralPath $installRoot -Recurse -Force
    }
    if (Test-Path -LiteralPath $backup) { Move-Item -LiteralPath $backup -Destination $installRoot }
    if ($existingTaskXml) {
        Register-ScheduledTask -TaskName $TaskName -Xml $existingTaskXml -Force | Out-Null
        if ($existingTaskWasRunning) { Start-ScheduledTask -TaskName $TaskName }
    }
    if (Test-Path -LiteralPath $staging) { Remove-Item -LiteralPath $staging -Recurse -Force }
    throw
}
