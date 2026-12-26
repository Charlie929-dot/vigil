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

function Get-WatchdogRunnerScriptPath([string]$CommandLine) {
  if ([string]::IsNullOrWhiteSpace($CommandLine)) { return $null }
  $match = [regex]::Match($CommandLine, '(?i)(?:^|\s)-File\s+"?([^"]+?watchdog-runner\.ps1)"?(?:\s|$)')
  if (-not $match.Success) { return $null }
  return $match.Groups[1].Value
}

function Test-WatchdogRunnerProcess($Process, [string[]]$RunnerPaths) {
  if (-not $Process -or -not $Process.CommandLine) { return $false }
  $scriptPath = Get-WatchdogRunnerScriptPath -CommandLine ([string]$Process.CommandLine)
  if (-not $scriptPath) { return $false }
  foreach ($knownPath in $RunnerPaths) {
    if ([string]::Equals($knownPath, $scriptPath, [System.StringComparison]::OrdinalIgnoreCase)) {
      return $true
    }
  }
  return $false
}

Assert-SafeCliPath -Value $ExePath -ParamName 'ExePath'
Assert-SafeCliPath -Value $UserDataDir -ParamName 'UserDataDir'
Assert-SafeCliPath -Value $ProgramDataDir -ParamName 'ProgramDataDir'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$runnerSrc = Join-Path $scriptDir 'watchdog-runner.ps1'
if (-not (Test-Path -LiteralPath $runnerSrc -PathType Leaf)) {
  throw "Missing watchdog-runner.ps1 at $runnerSrc"
}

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

# Run PowerShell through headless conhost: when Windows Terminal is the default terminal,
# a scheduled task starting powershell.exe directly (even with -WindowStyle Hidden) is handed off
# to Windows Terminal and leaves a blank console window on screen.
$actionArgs = "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$runnerDst`" -ExePath `"$ExePath`" -UserDataDir `"$UserDataDir`" -ProgramDataDir `"$ProgramDataDir`""
$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument $actionArgs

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

# Validate the replacement task before stopping the previous runner, so a failed registration never drops protection.
$registeredTask = Get-ScheduledTask -TaskName $taskName -ErrorAction Stop
$registeredActions = @($registeredTask.Actions)
if ($registeredActions.Count -ne 1 -or -not $registeredActions[0].Arguments -or -not $registeredActions[0].Execute) {
  throw "Registered watchdog task '$taskName' has an unexpected action definition."
}
if ([string]$registeredActions[0].Execute -notmatch '(?i)^(?:.*\\)?conhost\.exe$') {
  throw "Registered watchdog task '$taskName' must launch through headless conhost.exe to avoid a visible console window."
}
$registeredArgs = [string]$registeredActions[0].Arguments
if ($registeredArgs -notmatch '(?i)^\s*--headless\s+(?:"[^"]*(?:powershell|pwsh)(?:\.exe)?"|(?:[^\s"]*[\\/])?(?:powershell|pwsh)(?:\.exe)?)(?=\s|$)') {
  throw "Registered watchdog task '$taskName' must start PowerShell with --headless."
}
foreach ($expectedPath in @($runnerDst, $ExePath, $UserDataDir, $ProgramDataDir)) {
  if ($registeredArgs.IndexOf($expectedPath, [System.StringComparison]::OrdinalIgnoreCase) -lt 0) {
    throw "Registered watchdog task '$taskName' is missing expected path: $expectedPath"
  }
}

# Stop the previous runner loop(s) after the new task is registered, matching exact runner script paths only.
# Never stop processes by a broad filename wildcard such as *watchdog-runner.ps1*.
$knownRunnerPaths = [System.Collections.Generic.List[string]]::new()
$knownRunnerPaths.Add($runnerDst)
$legacyProgramData = if ($env:ProgramData) { $env:ProgramData } else { 'C:\ProgramData' }
$legacyRunnerDst = Join-Path $legacyProgramData 'Vigil\watchdog-runner.ps1'
if (-not [string]::Equals($legacyRunnerDst, $runnerDst, [System.StringComparison]::OrdinalIgnoreCase)) {
  $knownRunnerPaths.Add($legacyRunnerDst)
}
$stoppedRunnerIds = [System.Collections.Generic.List[int]]::new()
try {
  Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object {
      $_.CommandLine -and
      $_.CommandLine -like '*watchdog-runner.ps1*' -and
      (Test-WatchdogRunnerProcess -Process $_ -RunnerPaths $knownRunnerPaths.ToArray())
    } |
    ForEach-Object {
      $stoppedRunnerIds.Add([int]$_.ProcessId)
      Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    }
} catch {}
if ($stoppedRunnerIds.Count -gt 0) {
  $stopDeadline = (Get-Date).AddSeconds(10)
  do {
    $remainingRunnerIds = @($stoppedRunnerIds | Where-Object { Get-Process -Id $_ -ErrorAction SilentlyContinue })
    if ($remainingRunnerIds.Count -eq 0) { break }
    Start-Sleep -Milliseconds 100
  } while ((Get-Date) -lt $stopDeadline)
  if ($remainingRunnerIds.Count -gt 0) {
    throw "Previous watchdog runner process(es) did not exit: $($remainingRunnerIds -join ', ')"
  }
}

# Start the 2-second watchdog loop immediately so protection is active right away, then confirm it is running.
Start-ScheduledTask -TaskName $taskName
$startDeadline = (Get-Date).AddSeconds(10)
$taskStarted = $false
do {
  $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
  if ($task -and [string]$task.State -eq 'Running') {
    $taskStarted = $true
    break
  }
  Start-Sleep -Milliseconds 200
} while ((Get-Date) -lt $startDeadline)
if (-not $taskStarted) {
  throw "Watchdog task '$taskName' was registered but did not start."
}

Write-Host "[VIGIL] Watchdog scheduled task '$taskName' installed and started."
Write-Host "[VIGIL] Current user watchdog directory: $ProgramDataDir"
