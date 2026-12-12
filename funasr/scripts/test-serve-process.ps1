param(
    [string]$ArchivePath,
    [string]$ManifestPath,
    [string]$Executable,
    [string]$Config,
    [string]$Audio,
    [string]$OutputDirectory,
    [string]$ForbiddenText,
    [int]$TimeoutSeconds = 300
)

$ErrorActionPreference = 'Stop'

if ($ArchivePath) {
    if ($Executable -or $Config) { throw 'ArchivePath cannot be combined with direct executable inputs' }
    $appRoot = Split-Path -Parent $PSScriptRoot
    $ArchivePath = (Resolve-Path -LiteralPath $ArchivePath).Path
    if (-not $ManifestPath) {
        $ManifestPath = Join-Path (Split-Path -Parent $ArchivePath) 'funasr-release-manifest-windows-x64.json'
    }
    $ManifestPath = (Resolve-Path -LiteralPath $ManifestPath).Path
    if (-not $Audio) { $Audio = Join-Path $appRoot '.deps/test-data/asr_example_zh.wav' }
    $Audio = (Resolve-Path -LiteralPath $Audio).Path
    $temporary = Join-Path ([IO.Path]::GetTempPath()) ('catalyst-funasr-serve-' + [Guid]::NewGuid().ToString('N'))
    $temporary = [IO.Path]::GetFullPath($temporary)
    $tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
    if (-not $temporary.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -or $temporary -eq $tempRoot) {
        throw "unsafe serve verification path: $temporary"
    }
    try {
        & python (Join-Path $appRoot 'scripts/funasr_release.py') verify --archive $ArchivePath --manifest $ManifestPath
        if ($LASTEXITCODE -ne 0) { throw 'canonical Windows ZIP verification failed' }
        Expand-Archive -LiteralPath $ArchivePath -DestinationPath $temporary
        $packageRoot = Join-Path $temporary 'catalyst-funasr'
        & python (Join-Path $appRoot 'scripts/funasr_release.py') verify-tree --package-root $packageRoot --platform windows-x64
        if ($LASTEXITCODE -ne 0) { throw 'extracted Windows package verification failed' }
        if (-not $OutputDirectory) { $OutputDirectory = Join-Path $temporary 'serve-output' }
        $bin = Join-Path $packageRoot 'bin'
        $oldPath = $env:PATH
        try {
            $env:PATH = "$bin;$env:SystemRoot\System32"
            & $PSCommandPath `
                -Executable (Join-Path $bin 'catalyst-funasr.exe') `
                -Config (Join-Path $packageRoot 'config.json') `
                -Audio $Audio `
                -OutputDirectory $OutputDirectory `
                -ForbiddenText $ForbiddenText `
                -TimeoutSeconds $TimeoutSeconds
            if ($LASTEXITCODE -ne 0) { throw 'serve subprocess verification failed' }
        }
        finally {
            $env:PATH = $oldPath
        }
    }
    finally {
        if (Test-Path -LiteralPath $temporary) {
            $resolved = [IO.Path]::GetFullPath($temporary)
            if (-not $resolved.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -or $resolved -eq $tempRoot) {
                throw "refusing unsafe serve cleanup: $resolved"
            }
            Remove-Item -LiteralPath $resolved -Recurse -Force
        }
    }
    return
}

foreach ($required in @($Executable, $Config, $Audio, $OutputDirectory)) {
    if ([string]::IsNullOrWhiteSpace($required)) {
        throw 'Executable, Config, Audio, and OutputDirectory are required for direct verification'
    }
}

function Normalize-PrivacyText {
    param([string]$Value)
    return ($Value -replace '[\s，。！？、；：,.!?;:]', '')
}

function Read-ProtocolEvent {
    param(
        [System.IO.StreamReader]$Reader,
        [int]$TimeoutMilliseconds
    )

    $task = $Reader.ReadLineAsync()
    if (-not $task.Wait($TimeoutMilliseconds)) {
        throw 'timed out waiting for a serve protocol event'
    }
    $line = $task.Result
    if ($null -eq $line -or $line.Length -eq 0) {
        throw 'serve stdout ended or contained a blank line'
    }
    try {
        return $line | ConvertFrom-Json -Depth 20
    }
    catch {
        throw 'serve stdout contained a non-JSON line'
    }
}

function Read-Pcm16Wave {
    param([string]$Path)

    $stream = [System.IO.File]::OpenRead($Path)
    $reader = [System.IO.BinaryReader]::new($stream)
    try {
        $ascii = [System.Text.Encoding]::ASCII
        if ($ascii.GetString($reader.ReadBytes(4)) -ne 'RIFF') {
            throw 'realtime fixture is not a RIFF file'
        }
        $reader.ReadUInt32() | Out-Null
        if ($ascii.GetString($reader.ReadBytes(4)) -ne 'WAVE') {
            throw 'realtime fixture is not a WAVE file'
        }

        $sampleRate = 0
        $channels = 0
        $pcm = $null
        while ($stream.Position -lt $stream.Length) {
            $chunkIdBytes = $reader.ReadBytes(4)
            if ($chunkIdBytes.Length -ne 4) { break }
            $chunkId = $ascii.GetString($chunkIdBytes)
            $chunkBytes = $reader.ReadUInt32()
            if ($chunkId -eq 'fmt ') {
                $format = $reader.ReadUInt16()
                $channels = $reader.ReadUInt16()
                $sampleRate = $reader.ReadUInt32()
                $reader.ReadUInt32() | Out-Null
                $reader.ReadUInt16() | Out-Null
                $bitsPerSample = $reader.ReadUInt16()
                if ($chunkBytes -gt 16) {
                    $reader.ReadBytes([int]($chunkBytes - 16)) | Out-Null
                }
                if ($format -ne 1 -or $bitsPerSample -ne 16) {
                    throw 'realtime fixture must be uncompressed PCM16 WAVE'
                }
            }
            elseif ($chunkId -eq 'data') {
                $pcm = $reader.ReadBytes([int]$chunkBytes)
            }
            else {
                $reader.ReadBytes([int]$chunkBytes) | Out-Null
            }
            if (($chunkBytes % 2) -ne 0) {
                $reader.ReadByte() | Out-Null
            }
        }
        if ($sampleRate -lt 8000 -or $sampleRate -gt 192000 -or
            $channels -lt 1 -or $channels -gt 8 -or $null -eq $pcm -or
            ($pcm.Length % ($channels * 2)) -ne 0) {
            throw 'realtime fixture has unsupported PCM geometry'
        }
        return [pscustomobject]@{
            SampleRate = [int]$sampleRate
            Channels = [int]$channels
            Bytes = [byte[]]$pcm
        }
    }
    finally {
        $reader.Dispose()
        $stream.Dispose()
    }
}

$executablePath = (Resolve-Path -LiteralPath $Executable).Path
$configPath = (Resolve-Path -LiteralPath $Config).Path
$audioPath = (Resolve-Path -LiteralPath $Audio).Path
$outputPath = [System.IO.Path]::GetFullPath($OutputDirectory)
New-Item -ItemType Directory -Force -Path $outputPath | Out-Null
$fileOutput = Join-Path $outputPath 'file'
$realtimeOutput = Join-Path $outputPath 'realtime'

$startInfo = [System.Diagnostics.ProcessStartInfo]::new()
$startInfo.FileName = $executablePath
$startInfo.WorkingDirectory = [System.IO.Path]::GetDirectoryName($executablePath)
$startInfo.UseShellExecute = $false
$startInfo.CreateNoWindow = $true
$startInfo.RedirectStandardInput = $true
$startInfo.RedirectStandardOutput = $true
$startInfo.RedirectStandardError = $true
$startInfo.StandardInputEncoding = [System.Text.UTF8Encoding]::new($false)
$startInfo.StandardOutputEncoding = [System.Text.UTF8Encoding]::new($false)
$startInfo.ArgumentList.Add('serve')
$startInfo.ArgumentList.Add('--stdio')
$startInfo.ArgumentList.Add('--config')
$startInfo.ArgumentList.Add($configPath)

$process = [System.Diagnostics.Process]::new()
$process.StartInfo = $startInfo
$completed = $false
$started = $false
try {
    if (-not $process.Start()) {
        throw 'failed to start serve process'
    }
    $started = $true
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $timeoutMilliseconds = $TimeoutSeconds * 1000

    $ready = Read-ProtocolEvent $process.StandardOutput $timeoutMilliseconds
    if ($ready.protocolVersion -ne 1 -or $ready.type -ne 'ready') {
        throw 'the first serve event was not protocolVersion 1 ready'
    }

    $request = @{
        protocolVersion = 1
        type = 'file.start'
        jobId = 'process-file-1'
        path = $audioPath
        outputDirectory = $fileOutput
        limitMs = $null
        speaker = $false
    } | ConvertTo-Json -Compress
    $process.StandardInput.WriteLine($request)
    $process.StandardInput.Flush()

    while ($true) {
        $event = Read-ProtocolEvent $process.StandardOutput $timeoutMilliseconds
        if ($event.type -eq 'error' -and $event.id -eq 'process-file-1') {
            throw "serve file task failed with code $($event.code)"
        }
        if ($event.type -eq 'file.completed' -and $event.id -eq 'process-file-1') {
            break
        }
    }

    foreach ($name in @('transcript.json', 'transcript.md', 'subtitles.srt', 'run.log')) {
        if (-not (Test-Path -LiteralPath (Join-Path $fileOutput $name) -PathType Leaf)) {
            throw "serve did not write $name"
        }
    }

    $wave = Read-Pcm16Wave $audioPath
    $realtimeStart = @{
        protocolVersion = 1
        type = 'realtime.start'
        sessionId = 'process-live-1'
        sampleRate = $wave.SampleRate
        channels = $wave.Channels
        format = 'pcm_s16le'
        speaker = $false
        outputDirectory = $realtimeOutput
    } | ConvertTo-Json -Compress
    $process.StandardInput.WriteLine($realtimeStart)

    $chunkBytes = [int]($wave.SampleRate * $wave.Channels * 2 / 10)
    $sequence = 0
    for ($offset = 0; $offset -lt $wave.Bytes.Length; $offset += $chunkBytes) {
        $count = [Math]::Min($chunkBytes, $wave.Bytes.Length - $offset)
        $chunk = [byte[]]::new($count)
        [Array]::Copy($wave.Bytes, $offset, $chunk, 0, $count)
        $audioRequest = @{
            protocolVersion = 1
            type = 'audio'
            sessionId = 'process-live-1'
            sequence = $sequence
            pcmBase64 = [Convert]::ToBase64String($chunk)
        } | ConvertTo-Json -Compress
        $process.StandardInput.WriteLine($audioRequest)
        $process.StandardInput.Flush()
        Start-Sleep -Milliseconds 100
        $sequence++
    }
    $process.StandardInput.WriteLine(
        '{"protocolVersion":1,"type":"realtime.stop","sessionId":"process-live-1"}'
    )
    $process.StandardInput.Flush()

    $finalCount = 0
    $realtimeCompleted = $false
    while (-not $realtimeCompleted) {
        $event = Read-ProtocolEvent $process.StandardOutput $timeoutMilliseconds
        if ($event.type -eq 'error' -and $event.id -eq 'process-live-1') {
            throw "serve realtime task failed with code $($event.code)"
        }
        if ($event.type -eq 'final' -and $event.id -eq 'process-live-1') {
            $finalCount++
        }
        if ($event.type -eq 'realtime.completed' -and $event.id -eq 'process-live-1') {
            $realtimeCompleted = $true
        }
    }
    if ($finalCount -eq 0) {
        throw 'serve realtime task emitted no final event'
    }
    foreach ($name in @('transcript.json', 'transcript.md', 'subtitles.srt', 'run.log')) {
        if (-not (Test-Path -LiteralPath (Join-Path $realtimeOutput $name) -PathType Leaf)) {
            throw "serve realtime task did not write $name"
        }
    }

    $process.StandardInput.WriteLine('{"protocolVersion":1,"type":"shutdown"}')
    $process.StandardInput.Flush()
    $doneCount = 0
    while ($doneCount -eq 0) {
        $event = Read-ProtocolEvent $process.StandardOutput $timeoutMilliseconds
        if ($event.type -eq 'done') {
            $doneCount++
        }
    }
    $process.StandardInput.Close()

    if (-not $process.WaitForExit($timeoutMilliseconds)) {
        throw 'serve process did not exit after done'
    }
    while ($null -ne ($remainingLine = $process.StandardOutput.ReadLine())) {
        if ($remainingLine.Length -eq 0) {
            throw 'serve stdout contained a blank trailing line'
        }
        try {
            $remainingEvent = $remainingLine | ConvertFrom-Json -Depth 20
        }
        catch {
            throw 'serve stdout contained a non-JSON trailing line'
        }
        if ($remainingEvent.type -eq 'done') {
            $doneCount++
        }
    }
    $stderrTask.Wait($timeoutMilliseconds) | Out-Null
    if ($ForbiddenText -and
        (Normalize-PrivacyText $stderrTask.Result).Contains($ForbiddenText)) {
        throw 'transcript text leaked into serve stderr'
    }
    if ($process.ExitCode -ne 0) {
        $stderrBytes = [System.Text.Encoding]::UTF8.GetByteCount($stderrTask.Result)
        throw "serve process exited with code $($process.ExitCode); stderr bytes=$stderrBytes"
    }
    if ($doneCount -ne 1) {
        throw 'serve emitted a duplicate done event'
    }
    $completed = $true
}
finally {
    if ($started -and -not $process.HasExited) {
        $process.Kill($true)
        $process.WaitForExit()
    }
    $process.Dispose()
}

if (-not $completed) {
    throw 'serve subprocess test did not complete'
}
Write-Output 'serve subprocess test passed'
