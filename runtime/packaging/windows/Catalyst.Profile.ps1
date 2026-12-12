#Requires -Version 7.0

$catalystUtf8NoBom = [System.Text.UTF8Encoding]::new($false)
try { [Console]::InputEncoding = $catalystUtf8NoBom } catch {}
try { [Console]::OutputEncoding = $catalystUtf8NoBom } catch {}
$global:OutputEncoding = $catalystUtf8NoBom
$global:PSDefaultParameterValues["*:Encoding"] = "utf8"
$env:PYTHONUTF8 = "1"
$env:PYTHONIOENCODING = "utf-8"
if ($null -ne $PSStyle) {
    $PSStyle.OutputRendering = "PlainText"
}
Remove-Variable -Name catalystUtf8NoBom -ErrorAction SilentlyContinue
