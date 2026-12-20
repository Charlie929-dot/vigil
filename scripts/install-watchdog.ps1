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

if (-not $ExePath -or -not (Test-Path -LiteralPath $ExePath -PathType Leaf)) {
  throw "Could not locate VIGIL.exe. Pass -ExePath '<path-to-VIGIL.exe>'."
}

$ExePath = (Resolve-Path -LiteralPath $ExePath).Path
if ($ExePath -notmatch '\.exe$') {
  throw "Invalid -ExePath (must be an .exe file): $ExePath"
}

function Assert-SafeCliPath([string]$Value, [string]$ParamName) {
  if ([string]::IsNullOrWhiteSpace($Value)) {
    throw "$ParamName must not be empty."
  }
  if ($Value -match '[\r\n\0"`$;&|<>]') {
    throw "$ParamName contains unsafe characters: $Value"
  }
}

Assert-SafeCliPath -Value $ExePath -ParamName 'ExePath'
Assert-SafeCliPath -Value $UserDataDir -ParamName 'UserDataDir'
Assert-SafeCliPath -Value $ProgramDataDir -ParamName 'ProgramDataDir'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$runnerSrc = Join-Path $scriptDir 'watchdog-runner.ps1'
if (-not (Test-Path -LiteralPath $runnerSrc -PathType Leaf)) {
  throw "Missing watchdog-runner.ps1 at $runnerSrc"
}

# 1. Create protected C:\ProgramData\Vigil directory (SYSTEM + Administrators full, Users read-only)
$backupDir = Join-Path $ProgramDataDir 'backup'
New-Item -ItemType Directory -Path $ProgramDataDir -Force | Out-Null
New-Item -ItemType Directory -Path $backupDir -Force | Out-Null

$runnerDst = Join-Path $ProgramDataDir 'watchdog-runner.ps1'
Assert-SafeCliPath -Value $runnerDst -ParamName 'RunnerPath'
Copy-Item -LiteralPath $runnerSrc -Destination $runnerDst -Force

# Apply transparent standard NTFS ACLs using locale-independent well-known SIDs:
#   *S-1-5-18     = SYSTEM
#   *S-1-5-32-544 = Administrators
#   *S-1-5-32-545 = Users
& icacls $ProgramDataDir /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' | Out-Null
if ($LASTEXITCODE -ne 0) {
  throw "Failed to apply NTFS ACLs to $ProgramDataDir (icacls exit code $LASTEXITCODE)."
}

# Allow the interactive user's non-elevated watchdog runner to write vault backups under backup/
# while keeping watchdog-runner.ps1 itself read-only for standard users.
# Security note: running the task at Limited level eliminates local privilege escalation;
# backup/ protects against accidental deletion rather than deliberate tampering by the same user.
& icacls $backupDir /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)M' | Out-Null
if ($LASTEXITCODE -ne 0) {
  throw "Failed to apply NTFS ACLs to $backupDir (icacls exit code $LASTEXITCODE)."
}

# 2. Register standard Windows Scheduled Task running in the current user's interactive session
#    with Limited (non-elevated) privileges so user-writable VIGIL.exe is never launched as Admin.
$taskName = 'VIGIL-Watchdog'
$currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

$actionArgs = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$runnerDst`" -ExePath `"$ExePath`" -UserDataDir `"$UserDataDir`" -ProgramDataDir `"$ProgramDataDir`""
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $actionArgs

$triggerLogon = New-ScheduledTaskTrigger -AtLogOn -User $currentUser
$triggerRepeat = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)

$principal = New-ScheduledTaskPrincipal -UserId $currentUser -LogonType Interactive -RunLevel Limited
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
