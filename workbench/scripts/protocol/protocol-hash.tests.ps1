#Requires -Version 5.1

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'protocol-hash.ps1')

$root = Join-Path ([IO.Path]::GetTempPath()) ('catalyst-protocol-hash-' + [guid]::NewGuid().ToString('N'))
try {
    $first = Join-Path $root 'first'
    $second = Join-Path $root 'second'
    $changed = Join-Path $root 'changed'
    New-Item -ItemType Directory -Path $first, $second, $changed | Out-Null
    [IO.File]::WriteAllText((Join-Path $first 'schema.json'), '{"b":1,"a":{"y":2,"x":3}}')
    [IO.File]::WriteAllText((Join-Path $second 'schema.json'), '{"a":{"x":3,"y":2},"b":1}')
    [IO.File]::WriteAllText((Join-Path $changed 'schema.json'), '{"a":{"x":3,"y":9},"b":1}')
    [IO.File]::WriteAllText((Join-Path $first 'type.ts'), 'export type A = string;')
    [IO.File]::WriteAllText((Join-Path $second 'type.ts'), 'export type A = string;')
    [IO.File]::WriteAllText((Join-Path $changed 'type.ts'), 'export type A = number;')

    $firstHashes = Get-ProtocolTreeHashes -Root $first
    $secondHashes = Get-ProtocolTreeHashes -Root $second
    $changedHashes = Get-ProtocolTreeHashes -Root $changed
    if ($firstHashes['schema.json'] -cne $secondHashes['schema.json']) {
        throw 'Semantically equivalent JSON must have the same protocol hash.'
    }
    if ($firstHashes['type.ts'] -cne $secondHashes['type.ts']) {
        throw 'Identical non-JSON files must have the same protocol hash.'
    }
    if ($firstHashes['schema.json'] -ceq $changedHashes['schema.json']) {
        throw 'Semantically different JSON must have different protocol hashes.'
    }
    if ($firstHashes['type.ts'] -ceq $changedHashes['type.ts']) {
        throw 'Different non-JSON bytes must have different protocol hashes.'
    }
}
finally {
    if (Test-Path -LiteralPath $root) {
        Remove-Item -LiteralPath $root -Recurse -Force
    }
}

Write-Output 'Protocol hash tests passed.'
