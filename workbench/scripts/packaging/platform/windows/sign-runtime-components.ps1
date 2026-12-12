[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$Root,
  [ValidateSet('python', 'pandoc', 'node', 'powershell', 'funasr', 'bundled')]
  [string]$Component,
  [Parameter(Mandatory = $true)][string]$Thumbprint,
  [Parameter(Mandatory = $true)][string]$Publisher,
  [Parameter(Mandatory = $true)][uri]$TimestampUrl,
  [Parameter(Mandatory = $true)][string]$OutputPath,
  [switch]$AllowUntrustedCertificate
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

function Get-MicrosoftSignTool {
  $candidates = @()
  $kitsRoot = Join-Path ${env:ProgramFiles(x86)} 'Windows Kits\10\bin'
  if (Test-Path -LiteralPath $kitsRoot) {
    $candidates += Get-ChildItem -LiteralPath $kitsRoot -Directory |
      ForEach-Object { Join-Path $_.FullName 'x64\signtool.exe' } |
      Where-Object { Test-Path -LiteralPath $_ -PathType Leaf }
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
    if ($signature.Status -eq 'Valid' -and $null -ne $signer -and
      $signer.GetNameInfo(
        [Security.Cryptography.X509Certificates.X509NameType]::SimpleName,
        $false
      ) -eq 'Microsoft Corporation') {
      return $candidate
    }
  }
  throw 'A Microsoft-signed x64 signtool.exe was not found.'
}

function Repair-DanglingCertificateTable {
  param([Parameter(Mandatory = $true)][string]$Path)

  $stream = [IO.File]::Open(
    $Path,
    [IO.FileMode]::Open,
    [IO.FileAccess]::ReadWrite,
    [IO.FileShare]::Read
  )
  try {
    if ($stream.Length -lt 64) { throw "Native payload is too small to be a PE file: $Path" }
    $reader = [IO.BinaryReader]::new($stream, [Text.Encoding]::UTF8, $true)
    $writer = [IO.BinaryWriter]::new($stream, [Text.Encoding]::UTF8, $true)
    try {
      $stream.Position = 0
      if ($reader.ReadUInt16() -ne 0x5A4D) { throw "Native payload has no DOS header: $Path" }
      $stream.Position = 0x3C
      $peOffset = $reader.ReadInt32()
      if ($peOffset -lt 64 -or ([int64]$peOffset + 24) -gt $stream.Length) {
        throw "Native payload has an invalid PE offset: $Path"
      }
      $stream.Position = $peOffset
      if ($reader.ReadUInt32() -ne 0x00004550) { throw "Native payload has no PE signature: $Path" }
      $optionalHeader = [int64]$peOffset + 24
      $stream.Position = $optionalHeader
      $magic = $reader.ReadUInt16()
      if ($magic -eq 0x010B) {
        $numberOfDirectoriesOffset = $optionalHeader + 92
        $dataDirectoriesOffset = $optionalHeader + 96
      } elseif ($magic -eq 0x020B) {
        $numberOfDirectoriesOffset = $optionalHeader + 108
        $dataDirectoriesOffset = $optionalHeader + 112
      } else {
        throw "Native payload has an unsupported PE optional header: $Path"
      }
      $stream.Position = $numberOfDirectoriesOffset
      if ($reader.ReadUInt32() -lt 5) { return $false }
      $certificateDirectory = $dataDirectoriesOffset + (4 * 8)
      if (($certificateDirectory + 8) -gt $stream.Length) {
        throw "Native payload has a truncated PE data directory: $Path"
      }
      $stream.Position = $certificateDirectory
      $certificateOffset = $reader.ReadUInt32()
      $certificateSize = $reader.ReadUInt32()
      if ($certificateOffset -eq 0 -and $certificateSize -eq 0) { return $false }
      $certificateEnd = [uint64]$certificateOffset + [uint64]$certificateSize
      $isDangling = (($certificateOffset -eq 0) -xor ($certificateSize -eq 0)) -or
        ([uint64]$certificateOffset -gt [uint64]$stream.Length) -or
        ($certificateEnd -gt $stream.Length)
      if (-not $isDangling) { return $false }

      # Some upstream runtimes remove an old signature blob without clearing IMAGE_DIRECTORY_ENTRY_SECURITY.
      # SignTool rejects that otherwise-valid unsigned PE with 0x800700C1. Clear only the provably
      # out-of-file directory; an in-file invalid signature still fails closed below.
      $stream.Position = $certificateDirectory
      $writer.Write([byte[]]::new(8))
      $writer.Flush()
      $stream.Flush($true)
      return $true
    } finally {
      $writer.Dispose()
      $reader.Dispose()
    }
  } finally {
    $stream.Dispose()
  }
}

function Invoke-SignBatch {
  param(
    [Parameter(Mandatory = $true)][string]$SignTool,
    [Parameter(Mandatory = $true)][string[]]$Files,
    [Parameter(Mandatory = $true)][string]$CertificateThumbprint,
    [Parameter(Mandatory = $true)][uri]$Timestamp
  )

  for ($attempt = 1; $attempt -le 4; $attempt++) {
    & $SignTool sign /v /fd sha256 /sha1 $CertificateThumbprint /tr $Timestamp.AbsoluteUri /td sha256 @Files
    if ($LASTEXITCODE -eq 0) { return }
    if ($attempt -eq 4) {
      throw "SignTool failed for a desktop Runtime component batch after $attempt attempts with exit code $LASTEXITCODE."
    }
    Write-Warning "Windows signing provider failed; retrying component batch in 15s ($attempt/4)."
    Start-Sleep -Seconds 15
  }
}

function Test-AcceptableAuthenticodeSignature {
  param(
    [Parameter(Mandatory = $true)]$signature,
    [Parameter(Mandatory = $true)][string]$ExpectedThumbprint,
    [Parameter(Mandatory = $true)][string]$ExpectedPublisher,
    [switch]$AllowUntrusted
  )

  if ($signature.Status -ne 'Valid') {
    if (-not $AllowUntrusted) { return $false }
    if ($signature.Status -ne 'UnknownError') { return $false }
  }
  $certificate = $signature.SignerCertificate
  if ($null -eq $certificate) { return $false }
  return $certificate.Thumbprint -eq $ExpectedThumbprint -and
    $certificate.GetNameInfo(
      [Security.Cryptography.X509Certificates.X509NameType]::SimpleName,
      $false
    ) -eq $ExpectedPublisher
}

function Get-ReviewedVendorPublishers {
  param([Parameter(Mandatory = $true)][string]$RelativePath)

  $normalized = $RelativePath.Replace('\', '/').ToLowerInvariant()
  if (-not $normalized.StartsWith('runtime/powershell/7/')) { return @() }
  return @(
    '.NET',
    '.NET DAC',
    'Microsoft 3rd Party Application Component',
    'Microsoft Corporation',
    'Microsoft Windows',
    'Microsoft Windows Software Compatibility Publisher'
  )
}

function Test-ReviewedVendorAuthenticodeSignature {
  param(
    [Parameter(Mandatory = $true)]$Signature,
    [Parameter(Mandatory = $true)][string]$RelativePath
  )

  $requiredPublishers = @(Get-ReviewedVendorPublishers -RelativePath $RelativePath)
  if ($requiredPublishers.Count -eq 0 -or $Signature.Status -ne 'Valid') { return $false }
  $certificate = $Signature.SignerCertificate
  if ($null -eq $certificate -or $null -eq $Signature.TimeStamperCertificate) { return $false }
  $publisher = $certificate.GetNameInfo(
    [Security.Cryptography.X509Certificates.X509NameType]::SimpleName,
    $false
  )
  return $requiredPublishers -contains $publisher
}

$normalizedThumbprint = ($Thumbprint -replace '\s', '').ToUpperInvariant()
if ($normalizedThumbprint -notmatch '^[0-9A-F]{40}$') {
  throw 'Thumbprint must be a 40-character SHA-1 certificate thumbprint.'
}
$certificate = Get-ChildItem -Path Cert:\CurrentUser\My |
  Where-Object { $_.Thumbprint -eq $normalizedThumbprint } |
  Select-Object -First 1
if ($null -eq $certificate -or -not $certificate.HasPrivateKey) {
  throw "The requested Windows code-signing certificate is unavailable."
}
if ($certificate.GetNameInfo(
    [Security.Cryptography.X509Certificates.X509NameType]::SimpleName,
    $false
  ) -ne $Publisher) {
  throw 'The Windows code-signing publisher does not match the release policy.'
}

$resolvedRoot = (Resolve-Path -LiteralPath $Root).Path
$componentRoots = if ($Component -eq 'bundled') {
  @(
    'bin',
    'runtime\python',
    'runtime\pandoc',
    'runtime\powershell',
    'funasr'
  )
} elseif ($Component) {
  @($Component)
} else {
  @(
    'runtime\python',
    'runtime\pandoc',
    'runtime\node',
    'runtime\powershell',
    'funasr'
  )
}
$extensions = @('.exe', '.dll', '.pyd', '.node')
$files = @(
  @(
    foreach ($relativeRoot in $componentRoots) {
      $candidateRoot = Join-Path $resolvedRoot $relativeRoot
      if (-not (Test-Path -LiteralPath $candidateRoot -PathType Container)) {
        throw "Desktop Runtime component is missing: $relativeRoot"
      }
      Get-ChildItem -LiteralPath $candidateRoot -File -Recurse |
        Where-Object { $extensions -contains $_.Extension.ToLowerInvariant() } |
        Select-Object -ExpandProperty FullName
    }
  ) | Sort-Object -Unique
)
if ($files.Count -eq 0) { throw 'Desktop Runtime components contain no PE payloads.' }

$filesToSign = @()
foreach ($file in $files) {
  $relative = [IO.Path]::GetRelativePath($resolvedRoot, $file).Replace(
    [IO.Path]::DirectorySeparatorChar,
    [IO.Path]::AltDirectorySeparatorChar
  )
  $signature = Get-AuthenticodeSignature -LiteralPath $file
  if ($signature.Status -eq 'NotSigned') {
    Repair-DanglingCertificateTable -Path $file | Out-Null
    $filesToSign += $file
    continue
  }
  $reviewedPublishers = @(Get-ReviewedVendorPublishers -RelativePath $relative)
  if ($reviewedPublishers.Count -gt 0) {
    if (-not (Test-ReviewedVendorAuthenticodeSignature `
        -Signature $signature `
        -RelativePath $relative)) {
      throw "Reviewed vendor Authenticode signature is invalid ($($signature.Status)): $relative"
    }
    continue
  }
  if (Test-AcceptableAuthenticodeSignature `
      -Signature $signature `
      -ExpectedThumbprint $normalizedThumbprint `
      -ExpectedPublisher $Publisher `
      -AllowUntrusted:$AllowUntrustedCertificate) {
    continue
  }
  if ($signature.Status -eq 'Valid') {
    # Valid upstream signatures outside the reviewed PowerShell inventory are replaced
    # so final packaged bytes obey the Catalyst-owned Authenticode policy.
    $filesToSign += $file
  } else {
    throw "Existing Authenticode signature is invalid ($($signature.Status)): $file"
  }
}

if ($filesToSign.Count -gt 0) {
  $signTool = Get-MicrosoftSignTool
  for ($offset = 0; $offset -lt $filesToSign.Count; $offset += 20) {
    $last = [Math]::Min($offset + 19, $filesToSign.Count - 1)
    $batch = @($filesToSign[$offset..$last])
    Invoke-SignBatch `
      -SignTool $signTool `
      -Files $batch `
      -CertificateThumbprint $normalizedThumbprint `
      -Timestamp $TimestampUrl
  }
}

$records = @(
  foreach ($file in $files) {
    $signature = Get-AuthenticodeSignature -LiteralPath $file
    $relative = [IO.Path]::GetRelativePath($resolvedRoot, $file).Replace(
      [IO.Path]::DirectorySeparatorChar,
      [IO.Path]::AltDirectorySeparatorChar
    )
    $catalystSignature = Test-AcceptableAuthenticodeSignature `
        -Signature $signature `
        -ExpectedThumbprint $normalizedThumbprint `
        -ExpectedPublisher $Publisher `
        -AllowUntrusted:$AllowUntrustedCertificate
    $vendorSignature = Test-ReviewedVendorAuthenticodeSignature `
      -Signature $signature `
      -RelativePath $relative
    if (-not $catalystSignature -and -not $vendorSignature) {
      throw "Authenticode verification failed after signing: $relative"
    }
    $certificate = $signature.SignerCertificate
    $signedByCatalyst = $certificate.Thumbprint -eq $normalizedThumbprint
    if ($signedByCatalyst -and $certificate.GetNameInfo(
        [Security.Cryptography.X509Certificates.X509NameType]::SimpleName,
        $false
      ) -ne $Publisher) {
      throw "Catalyst signature publisher differs from the release policy: $relative"
    }
    [ordered]@{
      path = $relative
      status = [string]$signature.Status
      owner = if ($signedByCatalyst) { 'catalyst' } else { 'vendor' }
      thumbprint = $certificate.Thumbprint
      publisher = $certificate.GetNameInfo(
        [Security.Cryptography.X509Certificates.X509NameType]::SimpleName,
        $false
      )
      timestampSubject = if ($signature.TimeStamperCertificate) {
        $signature.TimeStamperCertificate.Subject
      } else { $null }
    }
  }
)

$report = [ordered]@{
  schemaVersion = 1
  platform = 'windows-x64'
  payloadClass = if ($Component -eq 'bundled') { 'desktop-bundled-runtime' } else { 'desktop-runtime-component' }
  signedCount = $filesToSign.Count
  verifiedCount = $records.Count
  files = @($records)
}
$parent = Split-Path -Parent $OutputPath
if ($parent) { New-Item -ItemType Directory -Path $parent -Force | Out-Null }
$report | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $OutputPath -Encoding utf8
Write-Output "Prepared and verified $($records.Count) desktop Runtime PE payloads."
