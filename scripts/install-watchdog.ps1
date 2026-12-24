param(
  [string]$ExePath = '',
  [string]$UserDataDir = "$env:APPDATA\vigil-focus-pact",
  [string]$ProgramDataDir = "$env:LOCALAPPDATA\Vigil-Watchdog"
)

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if ([Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run VIGIL as a standard user.'
}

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

# Stop the old runner loop (including legacy ProgramData installs) so the new task owns the single-instance mutex.
try {
  Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.CommandLine -and $_.CommandLine -like '*watchdog-runner.ps1*' } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 200
} catch {}

# Remove the obsolete legacy daemon autostart from older VIGIL deployments if present.
try {
  Get-ScheduledTask -TaskName 'VIGIL-Guardian-Daemon' -ErrorAction SilentlyContinue |
    Unregister-ScheduledTask -Confirm:$false -ErrorAction SilentlyContinue
} catch {}
$legacyStartupVbs = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup\vigil-guardian.vbs'
if (Test-Path -LiteralPath $legacyStartupVbs) {
  Remove-Item -LiteralPath $legacyStartupVbs -Force -ErrorAction SilentlyContinue
}

$backupDir = Join-Path $ProgramDataDir 'backup'
New-Item -ItemType Directory -Path $ProgramDataDir -Force | Out-Null
New-Item -ItemType Directory -Path $backupDir -Force | Out-Null

$runnerDst = Join-Path $ProgramDataDir 'watchdog-runner.ps1'
Assert-SafeCliPath -Value $runnerDst -ParamName 'RunnerPath'
Copy-Item -LiteralPath $runnerSrc -Destination $runnerDst -Force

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
Write-Host "[VIGIL] Current user watchdog directory: $ProgramDataDir"
