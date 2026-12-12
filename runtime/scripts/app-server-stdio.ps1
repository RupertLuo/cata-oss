#Requires -Version 5.1

function Start-AppServerProcess {
    param([Parameter(Mandatory = $true)][System.Diagnostics.Process]$Process)

    $previousEncoding = [Console]::InputEncoding
    try {
        [Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
        $started = $Process.Start()
        if ($started) {
            [void]$Process.StandardInput.Encoding
        }
        return $started
    } finally {
        [Console]::InputEncoding = $previousEncoding
    }
}

function Write-AppServerMessage {
    param(
        [Parameter(Mandatory = $true)][System.IO.Stream]$Stream,
        [Parameter(Mandatory = $true)][object]$Value
    )

    $json = $Value | ConvertTo-Json -Depth 30 -Compress
    $bytes = [System.Text.UTF8Encoding]::new($false).GetBytes($json + "`n")
    $Stream.Write($bytes, 0, $bytes.Length)
    $Stream.Flush()
}
