#Requires -Version 5.1

$script:CatalystReleaseCompatibilityValidator = Join-Path $PSScriptRoot "validate-release-compatibility.mjs"

function Get-CatalystJsonProperty([object]$Object, [string]$Name) {
    if ($null -eq $Object) { return $null }
    $property = $Object.PSObject.Properties[$Name]
    if ($null -eq $property) { return $null }
    return $property.Value
}

function Test-CatalystExactJsonInteger([object]$Value, [long]$Expected) {
    return ($Value -is [int] -or $Value -is [long]) -and [long]$Value -eq $Expected
}

function Read-CatalystReleaseCompatibility([string]$Path) {
    & node $script:CatalystReleaseCompatibilityValidator $Path
    if ($LASTEXITCODE -ne 0) { throw "invalid release compatibility contract" }
    $compatibility = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
    return $compatibility
}
