<#
.SYNOPSIS
  Install VIGIL Watchdog Scheduled Task & Protected ProgramData Directory.
  Standard, readable Windows administration script — requires explicit UAC elevation.
#>
#Requires -RunAsAdministrator
param(
  [string]$ExePath = '',
  [string]$UserDataDir = "$env:APPDATA\vigil-focus-pact",
  [string]$ProgramDataDir = "$env:ProgramData\Vigil"
)

$ErrorActionPreference = 'Stop'

if (-not $ExePath) {
  $candidates = @(
    "$env:LOCALAPPDATA\Programs\VIGIL\VIGIL.exe",
    "$env:ProgramFiles\VIGIL\VIGIL.exe"
  )
  foreach ($c in $candidates) {
    if (Test-Path $c) { $ExePath = $c; break }
  }
}

if (-not $ExePath -or -not (Test-Path $ExePath)) {
  throw "Could not locate VIGIL.exe. Pass -ExePath '<path-to-VIGIL.exe>'."
}

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$runnerSrc = Join-Path $scriptDir 'watchdog-runner.ps1'
if (-not (Test-Path $runnerSrc)) {
  throw "Missing watchdog-runner.ps1 at $runnerSrc"
}

# 1. Create protected C:\ProgramData\Vigil directory (SYSTEM + Administrators full, Users read-only)
New-Item -ItemType Directory -Path $ProgramDataDir -Force | Out-Null
New-Item -ItemType Directory -Path (Join-Path $ProgramDataDir 'backup') -Force | Out-Null

$runnerDst = Join-Path $ProgramDataDir 'watchdog-runner.ps1'
Copy-Item -Path $runnerSrc -Destination $runnerDst -Force

# Apply transparent standard NTFS ACLs
& icacls $ProgramDataDir /inheritance:r /grant:r 'SYSTEM:(OI)(CI)F' 'Administrators:(OI)(CI)F' 'Users:(OI)(CI)RX' | Out-Null

# 2. Register standard Windows Scheduled Task running in the current user's interactive session
#    with highest privileges, checking every 1 minute and at logon.
$taskName = 'VIGIL-Watchdog'
$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

$actionArgs = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$runnerDst`" -ExePath `"$ExePath`" -UserDataDir `"$UserDataDir`" -ProgramDataDir `"$ProgramDataDir`""
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $actionArgs

$triggerLogon = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
$triggerRepeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)

$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet `
  -AllowStartIfOnBatteries `
  -DontStopIfGoingOnBatteries `
  -StartWhenAvailable `
  -MultipleInstances IgnoreNew `
  -ExecutionTimeLimit (New-TimeSpan -Seconds 0)

Register-ScheduledTask `
  -TaskName $taskName `
  -Action $action `
  -Trigger @($triggerLogon, $triggerRepeat) `
  -Principal $principal `
  -Settings $settings `
  -Description 'VIGIL Desktop Guardian Watchdog (auto-restarts VIGIL within 2s if terminated without signed quit1 pass)' `
  -Force | Out-Null

# Start the 2-second watchdog loop immediately so protection is active right away.
Start-ScheduledTask -TaskName $taskName

Write-Host "[VIGIL] Watchdog scheduled task '$taskName' installed and started."
Write-Host "[VIGIL] Protected ProgramData directory: $ProgramDataDir"
