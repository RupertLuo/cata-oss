[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$ApplicationRoot,
  [Parameter(Mandatory = $true)][string]$InstallerPath,
  [Parameter(Mandatory = $true)][string]$OutputPath
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Get-MicrosoftSignTool {
  $candidates = @()
  $kitsRoot = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
  if (Test-Path -LiteralPath $kitsRoot) {
    $candidates += Get-ChildItem -LiteralPath $kitsRoot -Directory |
      ForEach-Object { Join-Path $_.FullName 'x64\signtool.exe' } |
      Where-Object { Test-Path -LiteralPath $_ }
  }
  if ($env:LOCALAPPDATA) {
    $builderCache = Join-Path $env:LOCALAPPDATA 'electron-builder\Cache\winCodeSign'
    if (Test-Path -LiteralPath $builderCache) {
      $candidates += Get-ChildItem -LiteralPath $builderCache -Filter signtool.exe -File -Recurse |
        Where-Object { $_.FullName -match '\\windows-10\\x64\\signtool\.exe$' } |
        Select-Object -ExpandProperty FullName
    }
  }
  foreach ($candidate in $candidates | Sort-Object -Descending -Unique) {
    $signature = Get-AuthenticodeSignature -LiteralPath $candidate
    $signer = $signature.SignerCertificate
    if ($signature.Status -eq 'Valid' -and
      $null -ne $signer -and
      $signer.GetNameInfo(
        [Security.Cryptography.X509Certificates.X509NameType]::SimpleName,
        $false
      ) -eq 'Microsoft Corporation') {
      return $candidate
    }
  }
  throw 'A Microsoft-signed x64 SignTool was not found in the Windows SDK or electron-builder cache.'
}

$resolvedApplicationRoot = (Resolve-Path -LiteralPath $ApplicationRoot).Path
$resolvedInstaller = (Resolve-Path -LiteralPath $InstallerPath).Path
$signTool = Get-MicrosoftSignTool
$files = @(
  Get-ChildItem -LiteralPath $resolvedApplicationRoot -Filter *.exe -File -Recurse |
    Select-Object -ExpandProperty FullName
  $resolvedInstaller
) | Sort-Object -Unique
if ($files.Count -lt 2) {
  throw 'Authenticode inventory must contain at least one application executable and the installer.'
}
$requiredApplicationExecutables = @(
  'Cata.exe',
  'Cata Launcher.exe',
  'Cata Process Supervisor.exe'
)
foreach ($name in $requiredApplicationExecutables) {
  $requiredPath = Join-Path $resolvedApplicationRoot $name
  if ($files -notcontains $requiredPath) {
    throw "Authenticode inventory is missing required startup executable: $name"
  }
}

$records = foreach ($file in $files) {
  $verification = & $signTool verify /pa /all /v $file 2>&1 | Out-String
  if ($LASTEXITCODE -ne 0) {
    throw "SignTool verification failed for $file with exit code $LASTEXITCODE."
  }
  if ($verification -notmatch '(?im)Hash of file \(sha256\)') {
    throw "SignTool did not report a SHA-256 file digest for $file."
  }
  $signature = Get-AuthenticodeSignature -LiteralPath $file
  $certificate = $signature.SignerCertificate
  $relativePath = if ($file -eq $resolvedInstaller) {
    [IO.Path]::GetFileName($file)
  } else {
    [IO.Path]::GetRelativePath($resolvedApplicationRoot, $file).Replace(
      [IO.Path]::DirectorySeparatorChar,
      [IO.Path]::AltDirectorySeparatorChar
    )
  }
  [ordered]@{
    path = $relativePath
    owner = if ($relativePath.StartsWith(
      'resources/catalyst/runtime/powershell/7/',
      [StringComparison]::OrdinalIgnoreCase
    )) { 'microsoft' } else { 'catalyst' }
    status = [string]$signature.Status
    thumbprint = if ($certificate) { $certificate.Thumbprint } else { $null }
    publisher = if ($certificate) {
      $certificate.GetNameInfo(
        [Security.Cryptography.X509Certificates.X509NameType]::SimpleName,
        $false
      )
    } else { $null }
    subject = if ($certificate) { $certificate.Subject } else { $null }
    timestampSubject = if ($signature.TimeStamperCertificate) {
      $signature.TimeStamperCertificate.Subject
    } else { $null }
    digestAlgorithm = 'sha256'
  }
}

$report = [ordered]@{
  schemaVersion = 2
  generatedAt = [DateTime]::UtcNow.ToString('o')
  files = @($records)
}
$parent = Split-Path -Parent $OutputPath
if ($parent) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
$report | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $OutputPath -Encoding utf8
Write-Output "Verified $($records.Count) Authenticode signatures; report: $OutputPath"
