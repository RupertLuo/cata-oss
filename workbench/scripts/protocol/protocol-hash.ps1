#Requires -Version 5.1

Set-StrictMode -Version Latest

function ConvertTo-CanonicalProtocolValue {
    param([AllowNull()][object]$Value)

    if ($null -eq $Value) { return $null }
    if ($Value -is [pscustomobject]) {
        $ordered = [ordered]@{}
        foreach ($name in @($Value.PSObject.Properties.Name | Sort-Object)) {
            $ordered[$name] = ConvertTo-CanonicalProtocolValue $Value.$name
        }
        return [pscustomobject]$ordered
    }
    if ($Value -is [Collections.IDictionary]) {
        $ordered = [ordered]@{}
        foreach ($key in @($Value.Keys | Sort-Object)) {
            $ordered[[string]$key] = ConvertTo-CanonicalProtocolValue $Value[$key]
        }
        return [pscustomobject]$ordered
    }
    if ($Value -is [Collections.IEnumerable] -and $Value -isnot [string]) {
        return @($Value | ForEach-Object { ConvertTo-CanonicalProtocolValue $_ })
    }
    return $Value
}

function Get-ProtocolFileHash {
    param([Parameter(Mandatory)][string]$Path)

    if ([IO.Path]::GetExtension($Path) -ieq '.json') {
        $value = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
        $canonical = ConvertTo-CanonicalProtocolValue $value
        $bytes = [Text.Encoding]::UTF8.GetBytes(($canonical | ConvertTo-Json -Compress -Depth 100))
        $sha = [Security.Cryptography.SHA256]::Create()
        try {
            return ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-', '')
        }
        finally {
            $sha.Dispose()
        }
    }
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}

function Get-ProtocolTreeHashes {
    param([Parameter(Mandatory)][string]$Root)

    if (-not (Test-Path -LiteralPath $Root -PathType Container)) {
        throw "Protocol tree does not exist: $Root"
    }
    $prefixLength = $Root.TrimEnd('\', '/').Length + 1
    $hashes = [ordered]@{}
    Get-ChildItem -LiteralPath $Root -Recurse -File | Sort-Object FullName | ForEach-Object {
        $relative = $_.FullName.Substring($prefixLength).Replace('\', '/')
        $hashes[$relative] = Get-ProtocolFileHash -Path $_.FullName
    }
    return $hashes
}
