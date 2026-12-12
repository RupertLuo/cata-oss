#Requires -Version 5.1

[CmdletBinding()]
param()

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

$helper = Join-Path $PSScriptRoot "app-server-stdio.ps1"
if (-not (Test-Path -LiteralPath $helper -PathType Leaf)) {
    throw "app-server stdio helper is missing"
}
. $helper

if ($null -eq (Get-Command Start-AppServerProcess -ErrorAction SilentlyContinue)) {
    throw "app-server process starter is missing"
}

$stream = New-Object System.IO.MemoryStream
try {
    Write-AppServerMessage -Stream $stream -Value @{
        method = "initialize"
        id = 1
        params = @{ capabilities = @{ experimentalApi = $true } }
    }
    $bytes = $stream.ToArray()
} finally {
    $stream.Dispose()
}

if ($bytes.Length -lt 2 -or $bytes[0] -ne [byte][char]'{' -or $bytes[-1] -ne 10) {
    throw "app-server message is not a JSON line"
}
if ($bytes.Length -ge 3 -and $bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) {
    throw "app-server message contains a UTF-8 BOM"
}
$decoded = [System.Text.Encoding]::UTF8.GetString($bytes).TrimEnd("`n")
$message = $decoded | ConvertFrom-Json
if ($message.method -cne "initialize" -or [int]$message.id -ne 1) {
    throw "app-server JSON line changed during encoding"
}

$node = (Get-Command node -ErrorAction Stop).Source
$startInfo = New-Object System.Diagnostics.ProcessStartInfo
$startInfo.FileName = $node
$startInfo.Arguments = '-e "const chunks=[];process.stdin.on(''data'',c=>chunks.push(c));process.stdin.on(''end'',()=>process.stdout.write(Buffer.concat(chunks).toString(''hex'')))"'
$startInfo.UseShellExecute = $false
$startInfo.RedirectStandardInput = $true
$startInfo.RedirectStandardOutput = $true
$startInfo.CreateNoWindow = $true
$process = New-Object System.Diagnostics.Process
$process.StartInfo = $startInfo
try {
    if (-not (Start-AppServerProcess -Process $process)) {
        throw "failed to start stdio probe"
    }
    Write-AppServerMessage -Stream $process.StandardInput.BaseStream -Value @{ method = "probe" }
    $process.StandardInput.BaseStream.Close()
    $hex = $process.StandardOutput.ReadToEnd()
    $process.WaitForExit()
    if ($process.ExitCode -ne 0) {
        throw "stdio probe exited with code $($process.ExitCode)"
    }
    if ($hex.StartsWith("efbbbf", [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "process stdin begins with a UTF-8 BOM"
    }
    if (-not $hex.StartsWith("7b", [System.StringComparison]::OrdinalIgnoreCase)) {
        throw "process stdin does not begin with a JSON object: $hex"
    }
} finally {
    if (-not $process.HasExited) {
        $process.Kill()
        $process.WaitForExit()
    }
    $process.Dispose()
}

foreach ($scriptName in @("eval-market-report-word.ps1", "eval-private-skill-prompt.ps1")) {
    $source = Get-Content -LiteralPath (Join-Path $PSScriptRoot $scriptName) -Raw
    if (
        -not $source.Contains("Write-AppServerMessage") -or
        -not $source.Contains('-Stream $script:process.StandardInput.BaseStream')
    ) {
        throw "$scriptName does not use the BOM-less app-server writer"
    }
    if ($source -notmatch '\$script:process\.StandardInput\.BaseStream\.Close\(\)') {
        throw "$scriptName does not close the raw app-server input stream"
    }
    if ($source -notmatch 'Start-AppServerProcess\s+-Process\s+\$script:process') {
        throw "$scriptName does not start app-server with BOM-less stdin"
    }
}

Write-Output "app-server-stdio: ok"
