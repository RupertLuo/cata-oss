#Requires -Version 7.0

[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$ApplicationRoot,
    [Parameter(Mandatory = $true)][string]$OutputPath,
    [string]$ExpectedThumbprint,
    [string]$ExpectedPublisher,
    [switch]$HealthyOnly
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$ApplicationRoot = (Resolve-Path -LiteralPath $ApplicationRoot).Path
$application = Join-Path $ApplicationRoot 'Cata.exe'
$launcher = Join-Path $ApplicationRoot 'Cata Launcher.exe'
foreach ($path in @($application, $launcher)) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
        throw "startup rescue executable is missing: $path"
    }
}
if ([string]::IsNullOrWhiteSpace($ExpectedThumbprint) -xor
    [string]::IsNullOrWhiteSpace($ExpectedPublisher)) {
    throw 'ExpectedThumbprint and ExpectedPublisher must be provided together.'
}
if (-not [string]::IsNullOrWhiteSpace($ExpectedThumbprint)) {
    $ExpectedThumbprint = ($ExpectedThumbprint -replace '\s', '').ToUpperInvariant()
    foreach ($path in @(
        (Join-Path $ApplicationRoot 'Cata.exe'),
        $launcher
    )) {
        $signature = Get-AuthenticodeSignature -LiteralPath $path
        $publisher = $signature.SignerCertificate.GetNameInfo(
            [Security.Cryptography.X509Certificates.X509NameType]::SimpleName,
            $false
        )
        if ($signature.Status -ne [Management.Automation.SignatureStatus]::Valid -or
            $signature.SignerCertificate.Thumbprint -ne $ExpectedThumbprint -or
            $publisher -ne $ExpectedPublisher -or
            $null -eq $signature.TimeStamperCertificate) {
            throw "startup rescue test executable has an invalid signature: $([IO.Path]::GetFileName($path))"
        }
    }
}

$acceptanceRoot = Join-Path $env:LOCALAPPDATA 'Catalyst\Diagnostics\startup\acceptance'
$sentinelRoot = Join-Path $env:APPDATA 'Catalyst'
$sentinel = Join-Path $sentinelRoot 'startup-rescue-acceptance-sentinel.txt'
$sentinelValue = "preserve-$([Guid]::NewGuid().ToString('N'))"
$cases = [Collections.Generic.List[object]]::new()
$fixture = $null

function New-CaseId {
    param([Parameter(Mandatory = $true)][string]$Prefix)
    return "$Prefix-$([Guid]::NewGuid().ToString('N'))"
}

function Wait-JsonResult {
    param([Parameter(Mandatory = $true)][string]$ResultId)

    $path = Join-Path $acceptanceRoot "$ResultId.json"
    $deadline = [DateTime]::UtcNow.AddSeconds(15)
    do {
        if (Test-Path -LiteralPath $path -PathType Leaf) {
            return Get-Content -Raw -LiteralPath $path | ConvertFrom-Json
        }
        Start-Sleep -Milliseconds 100
    } while ([DateTime]::UtcNow -lt $deadline)
    throw "startup rescue result timed out: $ResultId"
}

function Wait-TestProcess {
    param(
        [Parameter(Mandatory = $true)][Diagnostics.Process]$Process,
        [Parameter(Mandatory = $true)][string]$CaseName,
        [switch]$ExpectFailure,
        [int]$TimeoutSeconds = 30
    )

    if (-not $Process.WaitForExit($TimeoutSeconds * 1000)) {
        Stop-Process -Id $Process.Id -Force -ErrorAction SilentlyContinue
        throw "$CaseName process timed out after $TimeoutSeconds seconds"
    }
    if ($ExpectFailure -and $Process.ExitCode -eq 0) {
        throw "$CaseName process unexpectedly reported success"
    }
    if (-not $ExpectFailure -and $Process.ExitCode -ne 0) {
        throw "$CaseName process exited $($Process.ExitCode)"
    }
}

function Assert-Sentinel {
    $current = Get-Content -Raw -LiteralPath $sentinel
    if ($current -ne $sentinelValue) {
        throw 'startup rescue changed the user-data sentinel'
    }
}

function Invoke-FaultCase {
    param(
        [Parameter(Mandatory = $true)][string]$Fault,
        [Parameter(Mandatory = $true)][string]$ExpectedCode,
        [Parameter(Mandatory = $true)][string]$ExpectedLastStage
    )

    $resultId = New-CaseId -Prefix $Fault
    $env:CATALYST_TEST_BUILD = '1'
    $env:CATALYST_TEST_FAULT = $Fault
    $env:CATALYST_TEST_RESULT_ID = $resultId
    $process = Start-Process -FilePath $launcher -PassThru -WindowStyle Hidden
    Wait-TestProcess -Process $process -CaseName "$Fault Launcher" -ExpectFailure
    $result = Wait-JsonResult -ResultId $resultId
    if ($result.status -ne 'StartupFailed' -or $result.supportCode -ne $ExpectedCode) {
        throw "$Fault returned $($result.status)/$($result.supportCode), expected StartupFailed/$ExpectedCode"
    }
    if ([string]$result.lastConfirmedStage -ne $ExpectedLastStage) {
        throw "$Fault last stage '$($result.lastConfirmedStage)' does not match '$ExpectedLastStage'"
    }
    Assert-Sentinel
    $cases.Add([ordered]@{
        name = $Fault
        status = [string]$result.status
        supportCode = [string]$result.supportCode
        lastConfirmedStage = [string]$result.lastConfirmedStage
        passed = $true
    })
}

function Get-ApplicationProcesses {
    @(Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object {
        -not [string]::IsNullOrWhiteSpace([string]$_.ExecutablePath) -and
        [IO.Path]::GetFullPath([string]$_.ExecutablePath).StartsWith(
            "$ApplicationRoot\",
            [StringComparison]::OrdinalIgnoreCase
        )
    })
}

function Test-CdpRendererReady {
    param([Parameter(Mandatory = $true)][string]$DataRoot)

    $portFile = Join-Path $DataRoot 'DevToolsActivePort'
    if (-not (Test-Path -LiteralPath $portFile -PathType Leaf)) {
        return $false
    }
    $portLines = @(Get-Content -LiteralPath $portFile -ErrorAction Stop)
    $port = 0
    if ($portLines.Count -lt 1 -or
        -not [int]::TryParse([string]$portLines[0], [ref]$port) -or
        $port -lt 1 -or $port -gt 65535) {
        return $false
    }
    try {
        $targets = Invoke-RestMethod -Uri "http://127.0.0.1:$port/json" -TimeoutSec 2
        foreach ($target in $targets) {
            if ([string]$target.type -ne 'page' -or
                [string]$target.url -notmatch '^file:.+/dist/index\.html$' -or
                [string]::IsNullOrWhiteSpace([string]$target.webSocketDebuggerUrl)) {
                continue
            }
            $socket = [Net.WebSockets.ClientWebSocket]::new()
            $cancellation = [Threading.CancellationTokenSource]::new(
                [TimeSpan]::FromSeconds(2)
            )
            try {
                $socket.ConnectAsync(
                    [Uri]([string]$target.webSocketDebuggerUrl),
                    $cancellation.Token
                ).GetAwaiter().GetResult()
                $request = [Text.Encoding]::UTF8.GetBytes((@{
                    id = 1
                    method = 'Runtime.evaluate'
                    params = @{
                        expression = '({readyState: document.readyState, href: location.href})'
                        returnByValue = $true
                    }
                } | ConvertTo-Json -Compress -Depth 5))
                $socket.SendAsync(
                    [ArraySegment[byte]]::new($request),
                    [Net.WebSockets.WebSocketMessageType]::Text,
                    $true,
                    $cancellation.Token
                ).GetAwaiter().GetResult()
                $stream = [IO.MemoryStream]::new()
                do {
                    $buffer = [byte[]]::new(65536)
                    $received = $socket.ReceiveAsync(
                        [ArraySegment[byte]]::new($buffer),
                        $cancellation.Token
                    ).GetAwaiter().GetResult()
                    $stream.Write($buffer, 0, $received.Count)
                } while (-not $received.EndOfMessage)
                $response = [Text.Encoding]::UTF8.GetString($stream.ToArray()) | ConvertFrom-Json
                $value = $response.result.result.value
                # readyState=complete is the renderer-side boundary corresponding to did-finish-load.
                if ([string]$value.readyState -eq 'complete' -and
                    [string]$value.href -match '^file:.+/dist/index\.html$') {
                    return $true
                }
            } finally {
                $cancellation.Dispose()
                $socket.Dispose()
            }
        }
    } catch {
        return $false
    }
    return $false
}

function Invoke-HealthyLauncherCase {
    $running = @(Get-ApplicationProcesses)
    if ($running.Count -ne 0) {
        throw 'real Launcher acceptance requires an idle application root'
    }

    $dataRoot = Join-Path $env:TEMP "Catalyst-launcher-acceptance-$([Guid]::NewGuid().ToString('N'))"
    $previousDataRoot = [Environment]::GetEnvironmentVariable('CATALYST_DATA_ROOT', 'Process')
    Remove-Item Env:CATALYST_TEST_BUILD -ErrorAction SilentlyContinue
    Remove-Item Env:CATALYST_TEST_FAULT -ErrorAction SilentlyContinue
    Remove-Item Env:CATALYST_TEST_RESULT_ID -ErrorAction SilentlyContinue
    $env:CATALYST_DATA_ROOT = $dataRoot

    try {
        $process = Start-Process -FilePath $launcher -PassThru
        Wait-TestProcess -Process $process -CaseName 'healthy Launcher' -TimeoutSeconds 90
        $applicationProcesses = @(Get-ApplicationProcesses)
        $electron = @($applicationProcesses | Where-Object { $_.Name -eq 'Cata.exe' })
        $renderer = @($applicationProcesses | Where-Object {
            [string]$_.CommandLine -match '--type=renderer(?:\s|$)'
        })
        if ($electron.Count -eq 0 -or $renderer.Count -eq 0) {
            throw "healthy Launcher exited without a live Electron renderer (electron=$($electron.Count), renderer=$($renderer.Count))"
        }
        Assert-Sentinel
        $cases.Add([ordered]@{
            name = 'healthy-launcher'
            status = 'StartupCompleted'
            supportCode = $null
            lastConfirmedStage = 'startupCompleted'
            passed = $true
        })
    }
    finally {
        foreach ($process in @(Get-ApplicationProcesses)) {
            Stop-Process -Id ([int]$process.ProcessId) -Force -ErrorAction SilentlyContinue
        }
        $shutdownDeadline = [DateTime]::UtcNow.AddSeconds(10)
        while (@(Get-ApplicationProcesses).Count -gt 0 -and
            [DateTime]::UtcNow -lt $shutdownDeadline) {
            Start-Sleep -Milliseconds 100
        }
        $remaining = @(Get-ApplicationProcesses)
        if ($null -eq $previousDataRoot) {
            Remove-Item Env:CATALYST_DATA_ROOT -ErrorAction SilentlyContinue
        } else {
            $env:CATALYST_DATA_ROOT = $previousDataRoot
        }
        $normalizedTemp = [IO.Path]::GetFullPath($env:TEMP).TrimEnd('\') + '\'
        $normalizedData = [IO.Path]::GetFullPath($dataRoot)
        if ($remaining.Count -eq 0 -and
            $normalizedData.StartsWith($normalizedTemp, [StringComparison]::OrdinalIgnoreCase) -and
            (Test-Path -LiteralPath $normalizedData)) {
            Remove-Item -LiteralPath $normalizedData -Recurse -Force -ErrorAction SilentlyContinue
        }
        if ($remaining.Count -ne 0) {
            throw "Catalyst processes remained after Launcher shutdown: $($remaining.Count)"
        }
    }
}

function Invoke-HealthyElectronCase {
    $running = @(Get-ApplicationProcesses)
    if ($running.Count -ne 0) {
        throw 'real Electron acceptance requires an idle application root'
    }

    $dataRoot = Join-Path $env:TEMP "Catalyst-startup-acceptance-$([Guid]::NewGuid().ToString('N'))"
    $previousDataRoot = [Environment]::GetEnvironmentVariable('CATALYST_DATA_ROOT', 'Process')
    Remove-Item Env:CATALYST_TEST_BUILD -ErrorAction SilentlyContinue
    Remove-Item Env:CATALYST_TEST_FAULT -ErrorAction SilentlyContinue
    Remove-Item Env:CATALYST_TEST_RESULT_ID -ErrorAction SilentlyContinue
    $env:CATALYST_DATA_ROOT = $dataRoot
    $started = $null

    try {
        $started = Start-Process -FilePath $application -ArgumentList @(
            '--remote-debugging-address=127.0.0.1',
            '--remote-debugging-port=0'
        ) -PassThru
        $deadline = [DateTime]::UtcNow.AddSeconds(90)
        $windowProcess = $null
        $rendererReady = $false
        do {
            if ($started.HasExited) {
                throw "real Electron exited before its window was ready: $($started.ExitCode)"
            }
            $windowProcess = Get-Process -Id $started.Id -ErrorAction SilentlyContinue
            if ($null -ne $windowProcess) {
                $windowProcess.Refresh()
            }
            $rendererProcess = @(Get-ApplicationProcesses | Where-Object {
                [string]$_.CommandLine -match '--type=renderer(?:\s|$)'
            }).Count -gt 0
            $rendererReady = $rendererProcess -and (Test-CdpRendererReady -DataRoot $dataRoot)
            if ($null -ne $windowProcess -and
                $windowProcess.MainWindowHandle -ne [IntPtr]::Zero -and
                $rendererReady) { break }
            Start-Sleep -Milliseconds 250
        } while ([DateTime]::UtcNow -lt $deadline)

        if ($null -eq $windowProcess -or
            $windowProcess.MainWindowHandle -eq [IntPtr]::Zero -or
            -not $rendererReady) {
            throw "real Electron did not reach visible-window/renderer health within 90 seconds (renderer=$rendererReady)"
        }

        Start-Sleep -Seconds 2
        if (-not (Test-CdpRendererReady -DataRoot $dataRoot)) {
            throw 'real Electron renderer stopped responding after its initial load'
        }
        Assert-Sentinel
        $cases.Add([ordered]@{
            name = 'healthy-electron'
            status = 'HealthyRenderer'
            supportCode = $null
            lastConfirmedStage = 'rendererReady'
            passed = $true
        })
    }
    finally {
        foreach ($process in @(Get-ApplicationProcesses)) {
            Stop-Process -Id ([int]$process.ProcessId) -Force -ErrorAction SilentlyContinue
        }
        $shutdownDeadline = [DateTime]::UtcNow.AddSeconds(10)
        while (@(Get-ApplicationProcesses).Count -gt 0 -and
            [DateTime]::UtcNow -lt $shutdownDeadline) {
            Start-Sleep -Milliseconds 100
        }
        $remaining = @(Get-ApplicationProcesses)
        if ($null -eq $previousDataRoot) {
            Remove-Item Env:CATALYST_DATA_ROOT -ErrorAction SilentlyContinue
        } else {
            $env:CATALYST_DATA_ROOT = $previousDataRoot
        }
        $normalizedTemp = [IO.Path]::GetFullPath($env:TEMP).TrimEnd('\') + '\'
        $normalizedData = [IO.Path]::GetFullPath($dataRoot)
        if ($remaining.Count -eq 0 -and
            $normalizedData.StartsWith($normalizedTemp, [StringComparison]::OrdinalIgnoreCase) -and
            (Test-Path -LiteralPath $normalizedData)) {
            Remove-Item -LiteralPath $normalizedData -Recurse -Force -ErrorAction SilentlyContinue
        }
        if ($remaining.Count -ne 0) {
            throw "Catalyst processes remained after shutdown: $($remaining.Count)"
        }
    }
}

New-Item -ItemType Directory -Path $sentinelRoot -Force | Out-Null
[IO.File]::WriteAllText($sentinel, $sentinelValue)
try {
    Invoke-HealthyLauncherCase
    Invoke-HealthyElectronCase
    if (-not $HealthyOnly) {
        Invoke-FaultCase 'electron-spawn' 'CAT-ELECTRON-SPAWN-FAILED' 'electronSpawnRequested'
        Invoke-FaultCase 'electron-ready' 'CAT-ELECTRON-EARLY-EXIT' 'electronProcessStarted'
        Invoke-FaultCase 'vendor-check' 'CAT-VENDOR-CHECK-TIMEOUT' 'electronReady'
        Invoke-FaultCase 'core-spawn' 'CAT-CORE-SPAWN-FAILED' 'coreSpawnRequested'
        Invoke-FaultCase 'core-transport' 'CAT-CORE-TRANSPORT-TIMEOUT' 'coreProcessStarted'
        Invoke-FaultCase 'renderer-load' 'CAT-RENDERER-LOAD-FAILED' 'rendererLoadStarted'
    }

    $report = [ordered]@{
        schemaVersion = 1
        generatedAt = [DateTime]::UtcNow.ToString('o')
        cases = @($cases)
    }
    $parent = Split-Path -Parent $OutputPath
    if ($parent) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
    $report | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $OutputPath -Encoding utf8
    Write-Output "Windows startup rescue acceptance passed: $($cases.Count) cases."
}
finally {
    Remove-Item Env:CATALYST_TEST_BUILD -ErrorAction SilentlyContinue
    Remove-Item Env:CATALYST_TEST_FAULT -ErrorAction SilentlyContinue
    Remove-Item Env:CATALYST_TEST_RESULT_ID -ErrorAction SilentlyContinue
    if (Test-Path -LiteralPath $sentinel) { Remove-Item -LiteralPath $sentinel -Force }
}
