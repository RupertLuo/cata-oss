[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Thumbprint,
  [Parameter(Mandatory = $true)][string]$Publisher,
  [Parameter(Mandatory = $true)][uri]$TimestampUrl,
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

function Get-SignatureRecord {
  param(
    [Parameter(Mandatory = $true)][string]$Path,
    [Parameter(Mandatory = $true)][string]$SignTool
  )

  $verification = & $SignTool verify /pa /all /v $Path 2>&1 | Out-String
  if ($LASTEXITCODE -ne 0) {
    throw "SignTool verification failed for $Path with exit code $LASTEXITCODE."
  }
  if ($verification -notmatch '(?im)Hash of file \(sha256\)') {
    throw "SignTool did not report a SHA-256 file digest for $Path."
  }
  $signature = Get-AuthenticodeSignature -LiteralPath $Path
  $certificate = $signature.SignerCertificate
  [ordered]@{
    path = [IO.Path]::GetFileName($Path)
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

$normalizedThumbprint = $Thumbprint -replace '\s', ''
if ($normalizedThumbprint -notmatch '^[0-9A-Fa-f]{40}$') {
  throw 'Thumbprint must be a 40-character SHA-1 certificate thumbprint.'
}
$normalizedThumbprint = $normalizedThumbprint.ToUpperInvariant()
$certificate = Get-ChildItem -Path Cert:\CurrentUser\My |
  Where-Object { $_.Thumbprint -eq $normalizedThumbprint } |
  Select-Object -First 1
if ($null -eq $certificate) {
  throw "Certificate $normalizedThumbprint is unavailable in Cert:\CurrentUser\My for $([Security.Principal.WindowsIdentity]::GetCurrent().Name)."
}
$certificatePublisher = $certificate.GetNameInfo(
  [Security.Cryptography.X509Certificates.X509NameType]::SimpleName,
  $false
)
if ($certificatePublisher -ne $Publisher) {
  throw "Certificate publisher '$certificatePublisher' does not match '$Publisher'."
}
if (-not $certificate.HasPrivateKey) {
  throw "Certificate $normalizedThumbprint has no accessible private key."
}
$codeSigningEku = $certificate.Extensions |
  Where-Object { $_ -is [Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension] } |
  ForEach-Object { $_.EnhancedKeyUsages } |
  Where-Object { $_.Value -eq '1.3.6.1.5.5.7.3.3' }
if ($null -eq $codeSigningEku) {
  throw "Certificate $normalizedThumbprint is not valid for code signing."
}

$signTool = Get-MicrosoftSignTool
$temporaryRoot = if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { [IO.Path]::GetTempPath() }
$probeExecutable = Join-Path $temporaryRoot "catalyst-signing-probe-$PID.exe"
try {
  Copy-Item -LiteralPath (Join-Path $PSHOME 'pwsh.exe') -Destination $probeExecutable -Force
  & $signTool sign /v /fd sha256 /sha1 $normalizedThumbprint /tr $TimestampUrl.AbsoluteUri /td sha256 $probeExecutable
  if ($LASTEXITCODE -ne 0) {
    throw "SignTool probe failed with exit code $LASTEXITCODE."
  }
  $record = Get-SignatureRecord -Path $probeExecutable -SignTool $signTool
  $report = [ordered]@{
    schemaVersion = 1
    generatedAt = [DateTime]::UtcNow.ToString('o')
    identity = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    userProfile = $env:USERPROFILE
    certificate = [ordered]@{
      hasPrivateKey = [bool]$certificate.HasPrivateKey
      thumbprint = $certificate.Thumbprint
      publisher = $certificatePublisher
      subject = $certificate.Subject
      notAfter = $certificate.NotAfter.ToUniversalTime().ToString('o')
    }
    signature = $record
  }
  $parent = Split-Path -Parent $OutputPath
  if ($parent) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
  $report | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $OutputPath -Encoding utf8
  Write-Output "Signing probe passed for $($report.identity); report: $OutputPath"
} finally {
  Remove-Item -LiteralPath $probeExecutable -Force -ErrorAction SilentlyContinue
}
