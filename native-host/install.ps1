param(
  [string]$ExtensionId = 'bonlplbekbobooghaeoebnakcepjnoga'
)

$ErrorActionPreference = 'Stop'

if ($ExtensionId -notmatch '^[a-p]{32}$') {
  throw "Invalid Chrome Extension ID '$ExtensionId'. Expected 32 lowercase letters (a-p)."
}

$hostName = 'com.danprav.gemini_png_shortcut'
$hostDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$nodeExe = (Get-Command node -ErrorAction Stop).Source

$cmdPath = Join-Path $hostDir 'gemini-png-host.cmd'
$cmdBody = "@echo off`r`n`"$nodeExe`" `"%~dp0host.cjs`" %*`r`n"
[System.IO.File]::WriteAllText($cmdPath, $cmdBody, [System.Text.Encoding]::ASCII)

$manifestPath = Join-Path $hostDir "$hostName.json"
$origins = [System.Collections.Generic.List[string]]::new()
$defaultOrigin = "chrome-extension://bonlplbekbobooghaeoebnakcepjnoga/"
$origins.Add($defaultOrigin)
$signedOrigin = "chrome-extension://jfbhlbkjelfgfghadcglihcknpjahejd/"
if (-not $origins.Contains($signedOrigin)) {
  $origins.Add($signedOrigin)
}
$requestedOrigin = "chrome-extension://$ExtensionId/"
if (-not $origins.Contains($requestedOrigin)) {
  $origins.Add($requestedOrigin)
}

$manifestObj = [ordered]@{
  name = $hostName
  description = 'Watches a local folder for new PNG files for Gemini PNG Shortcut.'
  path = $cmdPath
  type = 'stdio'
  allowed_origins = $origins.ToArray()
}
$manifestJson = $manifestObj | ConvertTo-Json -Depth 4
[System.IO.File]::WriteAllText($manifestPath, $manifestJson, [System.Text.UTF8Encoding]::new($false))

$regPath = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$hostName"
New-Item -Path $regPath -Force | Out-Null
Set-Item -Path $regPath -Value $manifestPath

Write-Output "Installed native messaging host '$hostName' for extension '$ExtensionId'."
Write-Output "Host manifest: $manifestPath"
Write-Output "Registry key:  $regPath"
