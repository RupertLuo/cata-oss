#Requires -Version 5.1

[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [string]$AppServer,

    [string]$SkillId = "market-research-report",

    [string]$Version = "",

    [ValidateRange(1, 20)]
    [int]$WarmRepeats = 5,

    [string]$Output
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$resolvedAppServer = [IO.Path]::GetFullPath($AppServer)
if (-not (Test-Path -LiteralPath $resolvedAppServer -PathType Leaf)) {
    throw "AppServer must name an existing executable."
}

$start = [Diagnostics.ProcessStartInfo]::new()
$start.FileName = $resolvedAppServer
$start.Arguments = "--listen stdio://"
$start.UseShellExecute = $false
$start.CreateNoWindow = $true
$start.RedirectStandardInput = $true
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$process = [Diagnostics.Process]::new()
$process.StartInfo = $start
$stderr = [Collections.Generic.List[string]]::new()
$process.add_ErrorDataReceived({
    param($sender, $event)
    if ($null -ne $event.Data -and $stderr.Count -lt 200) {
        $stderr.Add($event.Data)
    }
})

function Invoke-Rpc {
    param(
        [Parameter(Mandatory)][string]$Method,
        [Parameter(Mandatory)][object]$Params,
        [Parameter(Mandatory)][int]$Id
    )
    $request = @{ id = $Id; method = $Method; params = $Params } | ConvertTo-Json -Compress -Depth 20
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $process.StandardInput.WriteLine($request)
    $process.StandardInput.Flush()
    while ($true) {
        $line = $process.StandardOutput.ReadLine()
        if ($null -eq $line) {
            throw "App-server closed before replying to $Method."
        }
        $message = $line | ConvertFrom-Json
        if ($null -eq $message.PSObject.Properties["id"]) {
            continue
        }
        if ([string]$message.id -cne [string]$Id) {
            continue
        }
        $timer.Stop()
        if ($null -ne $message.PSObject.Properties["error"]) {
            $code = if ($null -ne $message.error.PSObject.Properties["data"]) { [string]$message.error.data.code } else { "rpc_error" }
            throw "$Method failed with stable code $code."
        }
        return [pscustomobject]@{ elapsedMs = [Math]::Round($timer.Elapsed.TotalMilliseconds, 3); result = $message.result }
    }
}

try {
    if (-not $process.Start()) {
        throw "Failed to start app-server."
    }
    $process.BeginErrorReadLine()
    $initialize = Invoke-Rpc -Method "initialize" -Params @{
        clientInfo = @{ name = "catalyst_prewarm_measure"; title = "Catalyst Prewarm Measure"; version = "0.1.0" }
        capabilities = @{ experimentalApi = $true }
    } -Id 1
    $process.StandardInput.WriteLine((@{ method = "initialized"; params = @{} } | ConvertTo-Json -Compress))
    $process.StandardInput.Flush()
    $handshake = Invoke-Rpc -Method "catalyst/desktop/handshake" -Params @{
        desktopVersion = "0.1.0"
        protocolVersion = 36
        platform = "windows"
        arch = "x64"
        capabilities = @("nativeCodexThreads")
        schemaDigest = "73daef651d12b7342dba189b09ae15b237ef4c1e94a3dcbcf7c81c6ebd406c7b"
    } -Id 2
    $account = Invoke-Rpc -Method "catalyst/account/status" -Params @{} -Id 3
    if (-not $account.result.authenticated -or [string]$account.result.access -cne "active") {
        throw "An active stored Catalyst account is required for this measurement."
    }
    $catalog = Invoke-Rpc -Method "catalyst/capabilities/catalog/list" -Params @{} -Id 4
    $release = @($catalog.result.packages) | Where-Object {
        [string]$_.id -ceq $SkillId -and (
            [string]::IsNullOrWhiteSpace($Version) -or [string]$_.version -ceq $Version
        )
    } | Select-Object -First 1
    if ($null -eq $release) {
        $available = @($catalog.result.packages | ForEach-Object { "$($_.id)@$($_.version)" }) -join ", "
        throw "The requested public Skill release is not present in the installed catalog. Available public releases: $available"
    }
    $Version = [string]$release.version

    $params = @{ releases = @(@{ id = $SkillId; version = $Version }) }
    $cold = Invoke-Rpc -Method "catalyst/capabilities/prewarm" -Params $params -Id 5
    $warm = for ($index = 0; $index -lt $WarmRepeats; $index++) {
        (Invoke-Rpc -Method "catalyst/capabilities/prewarm" -Params $params -Id (6 + $index)).elapsedMs
    }
    $ordered = @($warm | Sort-Object)
    $median = $ordered[[Math]::Floor($ordered.Count / 2)]
    $result = [ordered]@{
        measuredAt = [DateTimeOffset]::Now.ToString("o")
        protocolVersion = [int]$handshake.result.maximumProtocolVersion
        accountState = "active"
        release = @{ id = $SkillId; version = $Version }
        initializeMs = $initialize.elapsedMs
        accountStatusMs = $account.elapsedMs
        catalogMs = $catalog.elapsedMs
        coldPrewarmMs = $cold.elapsedMs
        warmPrewarmMs = @($warm)
        warmMedianMs = $median
        warmMaxMs = ($warm | Measure-Object -Maximum).Maximum
    }
    $json = $result | ConvertTo-Json -Depth 10
    if (-not [string]::IsNullOrWhiteSpace($Output)) {
        $resolvedOutput = [IO.Path]::GetFullPath($Output)
        $parent = Split-Path -Parent $resolvedOutput
        if (-not [string]::IsNullOrWhiteSpace($parent)) {
            New-Item -ItemType Directory -Path $parent -Force | Out-Null
        }
        [IO.File]::WriteAllText($resolvedOutput, $json, [Text.UTF8Encoding]::new($false))
    }
    $json
}
finally {
    if (-not $process.HasExited) {
        $process.StandardInput.Close()
        if (-not $process.WaitForExit(5000)) {
            $process.Kill()
            $process.WaitForExit()
        }
    }
    $process.Dispose()
}
