#Requires -Version 5.1

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

function Assert-ExactProperties {
    param(
        [Parameter(Mandatory = $true)][object]$Value,
        [Parameter(Mandatory = $true)][string[]]$Expected,
        [Parameter(Mandatory = $true)][string]$Label
    )

    $actual = @($Value.PSObject.Properties.Name | Sort-Object)
    $wanted = @($Expected | Sort-Object)
    if (($actual -join "`n") -cne ($wanted -join "`n")) {
        throw "$Label properties are invalid"
    }
}

function Read-CatalystPowerShellRuntimeLock {
    param([Parameter(Mandatory = $true)][string]$LockPath)

    $resolved = [IO.Path]::GetFullPath($LockPath)
    if (-not (Test-Path -LiteralPath $resolved -PathType Leaf)) {
        throw "PowerShell Runtime lock is missing"
    }
    $text = [IO.File]::ReadAllText($resolved, [Text.Encoding]::UTF8)
    try { $lock = $text | ConvertFrom-Json } catch { throw "PowerShell Runtime lock is invalid" }
    Assert-ExactProperties $lock @("schemaVersion", "version", "asset", "executable", "publisher") "PowerShell Runtime lock"
    Assert-ExactProperties $lock.asset @("name", "url", "length", "sha256") "PowerShell Runtime asset"
    if (
        ($lock.schemaVersion -isnot [int] -and $lock.schemaVersion -isnot [long]) -or
        [long]$lock.schemaVersion -ne 1 -or
        [string]$lock.version -notmatch '^\d+\.\d+\.\d+$' -or
        [string]$lock.asset.name -cne "PowerShell-$($lock.version)-win-x64.zip" -or
        [string]$lock.asset.url -cne "https://github.com/PowerShell/PowerShell/releases/download/v$($lock.version)/$($lock.asset.name)" -or
        ($lock.asset.length -isnot [long] -and $lock.asset.length -isnot [int]) -or
        [long]$lock.asset.length -lt 1 -or
        [string]$lock.asset.sha256 -notmatch '^[0-9a-f]{64}$' -or
        [string]$lock.executable -cne "pwsh.exe" -or
        [string]$lock.publisher -cne "Microsoft Corporation"
    ) {
        throw "PowerShell Runtime lock identity is invalid"
    }
    return $lock
}

function Get-LowerSha256 {
    param([Parameter(Mandatory = $true)][string]$Path)
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Assert-PowerShellArchiveIdentity {
    param(
        [Parameter(Mandatory = $true)][string]$Path,
        [Parameter(Mandatory = $true)][object]$Lock
    )
    $item = Get-Item -LiteralPath $Path -ErrorAction Stop
    if (-not $item.PSIsContainer -and
        $item.Length -eq [long]$Lock.asset.length -and
        (Get-LowerSha256 $item.FullName) -ceq [string]$Lock.asset.sha256) {
        return
    }
    throw "PowerShell Runtime archive integrity mismatch"
}

function Get-CatalystVerifiedPowerShellArchive {
    param(
        [Parameter(Mandatory = $true)][object]$Lock,
        [Parameter(Mandatory = $true)][string]$CacheDir
    )

    $cache = [IO.Path]::GetFullPath($CacheDir)
    New-Item -ItemType Directory -Path $cache -Force | Out-Null
    $destination = Join-Path $cache ([string]$Lock.asset.name)
    if (Test-Path -LiteralPath $destination -PathType Leaf) {
        Assert-PowerShellArchiveIdentity $destination $Lock
        return $destination
    }

    $temporary = Join-Path $cache ("." + [Guid]::NewGuid().ToString("N") + ".download")
    try {
        $lastError = $null
        foreach ($attempt in 1..3) {
            try {
                Invoke-WebRequest -Uri ([string]$Lock.asset.url) -OutFile $temporary -UseBasicParsing
                Assert-PowerShellArchiveIdentity $temporary $Lock
                Move-Item -LiteralPath $temporary -Destination $destination
                return $destination
            } catch {
                $lastError = $_
                Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue
                if ($attempt -lt 3) { Start-Sleep -Seconds $attempt }
            }
        }
        throw $lastError
    } finally {
        Remove-Item -LiteralPath $temporary -Force -ErrorAction SilentlyContinue
    }
}

function Expand-CatalystPowerShellArchive {
    param(
        [Parameter(Mandatory = $true)][string]$ArchivePath,
        [Parameter(Mandatory = $true)][string]$Destination
    )

    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $archivePath = [IO.Path]::GetFullPath($ArchivePath)
    $destination = [IO.Path]::GetFullPath($Destination)
    $parent = Split-Path -Parent $destination
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
    $stage = Join-Path $parent (".powershell-incoming-" + [Guid]::NewGuid().ToString("N"))
    New-Item -ItemType Directory -Path $stage | Out-Null
    $prefix = $stage.TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
    try {
        $zip = [IO.Compression.ZipFile]::OpenRead($archivePath)
        try {
            foreach ($entry in $zip.Entries) {
                $relative = $entry.FullName.Replace('/', [IO.Path]::DirectorySeparatorChar)
                if ([string]::IsNullOrWhiteSpace($relative)) { continue }
                $target = [IO.Path]::GetFullPath((Join-Path $stage $relative))
                if (-not $target.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
                    throw "unsafe PowerShell Runtime archive path: $($entry.FullName)"
                }
                $unixMode = ($entry.ExternalAttributes -shr 16) -band 0xF000
                if ($unixMode -eq 0xA000) {
                    throw "unsafe PowerShell Runtime archive link: $($entry.FullName)"
                }
                if ($entry.FullName.EndsWith('/')) {
                    New-Item -ItemType Directory -Path $target -Force | Out-Null
                    continue
                }
                New-Item -ItemType Directory -Path (Split-Path -Parent $target) -Force | Out-Null
                $input = $entry.Open()
                try {
                    $output = [IO.File]::Open($target, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
                    try { $input.CopyTo($output) } finally { $output.Dispose() }
                } finally { $input.Dispose() }
            }
        } finally { $zip.Dispose() }
        if (Test-Path -LiteralPath $destination) {
            throw "PowerShell Runtime destination already exists"
        }
        Move-Item -LiteralPath $stage -Destination $destination
    } finally {
        Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue
    }
}

function Assert-CatalystPowerShellRuntime {
    param(
        [Parameter(Mandatory = $true)][string]$Root,
        [Parameter(Mandatory = $true)][object]$Lock,
        [switch]$RequireAuthenticode
    )

    $root = [IO.Path]::GetFullPath($Root)
    $executable = Join-Path $root ([string]$Lock.executable)
    if (-not (Test-Path -LiteralPath $executable -PathType Leaf)) {
        throw "PowerShell Runtime executable is missing"
    }
    $item = Get-Item -LiteralPath $executable -Force
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "PowerShell Runtime executable is a reparse point"
    }
    if ($RequireAuthenticode) {
        $signature = Get-AuthenticodeSignature -LiteralPath $executable
        $publisher = if ($null -ne $signature.SignerCertificate) {
            $signature.SignerCertificate.GetNameInfo(
                [Security.Cryptography.X509Certificates.X509NameType]::SimpleName,
                $false
            )
        } else { "" }
        if ($signature.Status -ne "Valid" -or $publisher -cne [string]$Lock.publisher) {
            throw "PowerShell Runtime Authenticode identity is invalid"
        }
    }
    $reported = (& $executable -NoLogo -NoProfile -NonInteractive -Command '$PSVersionTable.PSVersion.ToString()' | Out-String).Trim()
    if ($LASTEXITCODE -ne 0) { throw "PowerShell Runtime startup probe failed" }
    if ($reported -cne [string]$Lock.version) {
        throw "PowerShell Runtime version mismatch: expected $($Lock.version), got $reported"
    }
}

function Prepare-CatalystPowerShellRuntime {
    param(
        [Parameter(Mandatory = $true)][string]$Destination,
        [Parameter(Mandatory = $true)][string]$CacheDir,
        [Parameter(Mandatory = $true)][string]$LockPath
    )

    $lock = Read-CatalystPowerShellRuntimeLock $LockPath
    $archive = Get-CatalystVerifiedPowerShellArchive $lock $CacheDir
    Expand-CatalystPowerShellArchive $archive $Destination
    Assert-CatalystPowerShellRuntime $Destination $lock -RequireAuthenticode
}

Export-ModuleMember -Function @(
    "Read-CatalystPowerShellRuntimeLock",
    "Get-CatalystVerifiedPowerShellArchive",
    "Expand-CatalystPowerShellArchive",
    "Assert-CatalystPowerShellRuntime",
    "Prepare-CatalystPowerShellRuntime"
)
