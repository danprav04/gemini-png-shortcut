$ErrorActionPreference = 'Stop'

$hostName = 'com.danprav.gemini_png_shortcut'
$regPath = "HKCU:\Software\Google\Chrome\NativeMessagingHosts\$hostName"
$hostDir = Split-Path -Parent $MyInvocation.MyCommand.Path

if (Test-Path $regPath) {
  Remove-Item -Path $regPath -Recurse -Force
  Write-Output "Removed registry key: $regPath"
} else {
  Write-Output "Registry key not found: $regPath"
}

foreach ($generated in @("$hostName.json", 'gemini-png-host.cmd')) {
  $fullPath = Join-Path $hostDir $generated
  if (Test-Path $fullPath) {
    Remove-Item -Path $fullPath -Force
    Write-Output "Removed generated file: $fullPath"
  }
}
