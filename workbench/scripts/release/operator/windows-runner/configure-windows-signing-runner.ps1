#Requires -Version 7.0

[CmdletBinding()]
param(
    [ValidateSet('Describe', 'Install')][string]$Mode = 'Describe',
    [Parameter(Mandatory = $true)][string]$RunnerRoot,
    [Parameter(Mandatory = $true)][string]$ExpectedUser,
    [string]$TaskName = 'Catalyst Workbench Signing Runner'
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$RunnerRoot = (Resolve-Path -LiteralPath $RunnerRoot).Path
$runnerMetadataPath = Join-Path $RunnerRoot '.runner'
$serviceMetadataPath = Join-Path $RunnerRoot '.service'
$runCommandPath = Join-Path $RunnerRoot 'run.cmd'
foreach ($requiredPath in @($runnerMetadataPath, $serviceMetadataPath, $runCommandPath)) {
    if (-not (Test-Path -LiteralPath $requiredPath -PathType Leaf)) {
        throw "GitHub Actions runner file is missing: $requiredPath"
    }
}

$runnerMetadata = Get-Content -Raw -LiteralPath $runnerMetadataPath | ConvertFrom-Json
if ([string]::IsNullOrWhiteSpace([string]$runnerMetadata.agentName)) {
    throw 'The GitHub Actions runner metadata has no agentName.'
}
$serviceName = (Get-Content -Raw -LiteralPath $serviceMetadataPath).Trim()
if ([string]::IsNullOrWhiteSpace($serviceName) -or $serviceName -notmatch '^actions\.runner\.') {
    throw 'The runner .service file does not contain an Actions runner service name.'
}
$escapedRunCommandPath = $runCommandPath.Replace("'", "''")
$runnerCommand = "& '$escapedRunCommandPath'"

$taskDefinition = [ordered]@{
    taskName = $TaskName
    runnerName = [string]$runnerMetadata.agentName
    runnerRoot = $RunnerRoot
    serviceName = $serviceName
    user = $ExpectedUser
    logonType = 'Interactive'
    runLevel = 'Limited'
    delay = 'PT30S'
    restartInterval = 'PT1M'
    restartCount = 999
    multipleInstances = 'IgnoreNew'
    executionTimeLimit = 'PT0S'
    hidden = $true
    executable = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -Command `"$runnerCommand`""
    workingDirectory = $RunnerRoot
}

if ($Mode -eq 'Describe') {
    $taskDefinition | ConvertTo-Json -Depth 4
    exit 0
}

if (-not $IsWindows) {
    throw 'Signing runner installation is supported only on Windows.'
}
$currentIdentity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($currentIdentity)
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Install mode requires an elevated PowerShell session.'
}
if ($currentIdentity.Name -ne $ExpectedUser) {
    throw "Install mode must be run by $ExpectedUser; current identity is $($currentIdentity.Name)."
}

$service = Get-CimInstance -ClassName Win32_Service -Filter "Name='$($serviceName.Replace("'", "''"))'"
if ($null -eq $service) {
    throw "Runner service is not registered: $serviceName"
}
$originalServiceStartMode = [string]$service.StartMode
$originalServiceWasRunning = $service.State -eq 'Running'
$existingTaskXml = $null
$existingTask = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
if ($null -ne $existingTask) {
    $existingTaskXml = Export-ScheduledTask -TaskName $TaskName
}
$registeredNewTask = $false

try {
    $action = New-ScheduledTaskAction `
        -Execute $taskDefinition.executable `
        -Argument $taskDefinition.arguments `
        -WorkingDirectory $RunnerRoot
    $taskPrincipal = New-ScheduledTaskPrincipal `
        -UserId $ExpectedUser `
        -LogonType Interactive `
        -RunLevel Limited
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

    if ($service.State -ne 'Stopped') {
        Stop-Service -Name $serviceName -Force
    }
    Set-Service -Name $serviceName -StartupType Disabled
    Start-ScheduledTask -TaskName $TaskName

    $runnerProcess = $null
    $deadline = [DateTime]::UtcNow.AddSeconds(30)
    do {
        Start-Sleep -Milliseconds 500
        $runnerProcess = Get-CimInstance -ClassName Win32_Process -Filter "Name='Runner.Listener.exe'" |
            Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($RunnerRoot, [StringComparison]::OrdinalIgnoreCase) } |
            Select-Object -First 1
        if ($null -ne $runnerProcess) {
            $ownerResult = Invoke-CimMethod -InputObject $runnerProcess -MethodName GetOwner
            $runnerOwner = if ($ownerResult.Domain) {
                "$($ownerResult.Domain)\$($ownerResult.User)"
            } else {
                [string]$ownerResult.User
            }
            if ($runnerOwner -eq $ExpectedUser) { break }
            $runnerProcess = $null
        }
    } while ([DateTime]::UtcNow -lt $deadline)

    if ($null -eq $runnerProcess) {
        throw "Scheduled task did not start Runner.Listener.exe as $ExpectedUser within 30 seconds."
    }

    [ordered]@{
        installed = $true
        task = $taskDefinition
        runnerProcessId = [int]$runnerProcess.ProcessId
        runnerOwner = $runnerOwner
        serviceState = 'Stopped'
        serviceStartMode = 'Disabled'
    } | ConvertTo-Json -Depth 5
} catch {
    if ($registeredNewTask) {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
    }
    if ($null -ne $existingTaskXml) {
        Register-ScheduledTask -TaskName $TaskName -Xml $existingTaskXml -Force | Out-Null
    }
    $restoreStartupType = switch ($originalServiceStartMode) {
        'Auto' { 'Automatic' }
        'Manual' { 'Manual' }
        'Disabled' { 'Disabled' }
        default { 'Manual' }
    }
    Set-Service -Name $serviceName -StartupType $restoreStartupType -ErrorAction SilentlyContinue
    if ($originalServiceWasRunning) {
        Start-Service -Name $serviceName -ErrorAction SilentlyContinue
    }
    throw
}
