<#
.SYNOPSIS
  VIGIL One-Click Complete Uninstaller (Transparent, Non-Obfuscated).
  Removes the VIGIL Watchdog scheduled task, stops running processes, cleans protected
  ProgramData and AppData directories, removes auto-launch entries, and runs the app uninstaller.
#>
#Requires -RunAsAdministrator
param(
  [string]$UserDataDir = "$env:APPDATA\vigil-focus-pact",
  [string]$ProgramDataDir = "$env:ProgramData\Vigil"
)

$ErrorActionPreference = 'SilentlyContinue'

Write-Host '[VIGIL] Starting complete clean uninstall...'

# 1. Remove Watchdog scheduled task
Unregister-ScheduledTask -TaskName 'VIGIL-Watchdog' -Confirm:$false

# 2. Stop running VIGIL desktop & native watcher processes
foreach ($procName in @('VIGIL', 'VigilWinWatcher')) {
  Get-Process -Name $procName | Stop-Process -Force
}

Start-Sleep -Milliseconds 600

# 3. Remove Windows auto-launch registry entries if present
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
if (Test-Path $runKey) {
  Remove-ItemProperty -Path $runKey -Name 'com.vigil.guardian' -ErrorAction SilentlyContinue
  Remove-ItemProperty -Path $runKey -Name 'VIGIL' -ErrorAction SilentlyContinue
}

# 4. Remove protected ProgramData and AppData directories
if (Test-Path $ProgramDataDir) {
  & icacls $ProgramDataDir /reset /T /C /Q | Out-Null
  Remove-Item -Path $ProgramDataDir -Recurse -Force
}
if ($UserDataDir -and (Test-Path $UserDataDir)) {
  Remove-Item -Path $UserDataDir -Recurse -Force
}

# 5. Invoke NSIS uninstaller if installed
$uninstallers = @(
  "$env:LOCALAPPDATA\Programs\VIGIL\Uninstall VIGIL.exe",
  "$env:ProgramFiles\VIGIL\Uninstall VIGIL.exe"
)
foreach ($uninst in $uninstallers) {
  if (Test-Path $uninst) {
    Write-Host "[VIGIL] Running uninstaller: $uninst"
    Start-Process -FilePath $uninst -ArgumentList '/S' -Wait
  }
}

Write-Host '[VIGIL] Clean uninstall complete.'
