param(
  [string]$UserDataDir = "$env:APPDATA\vigil-focus-pact",
  [string]$ProgramDataDir = "$env:LOCALAPPDATA\Vigil-Watchdog"
)

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if ([Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run VIGIL as a standard user.'
}

$ErrorActionPreference = 'SilentlyContinue'

Write-Host '[VIGIL] Starting complete clean uninstall...'

# 1. Remove Watchdog scheduled task and legacy daemon task, then stop any active watchdog-runner.ps1 loop
try {
  Get-ScheduledTask -ErrorAction Stop | Where-Object TaskName -eq 'VIGIL-Watchdog' |
    Unregister-ScheduledTask -Confirm:$false -ErrorAction Stop
} catch {
  Add-Type -AssemblyName PresentationFramework
  [void][System.Windows.MessageBox]::Show('Cannot remove VIGIL-Watchdog. Check Task Scheduler permissions. Uninstall stopped.', 'VIGIL')
  exit 1
}
try {
  Get-ScheduledTask -TaskName 'VIGIL-Guardian-Daemon' -ErrorAction SilentlyContinue |
    Unregister-ScheduledTask -Confirm:$false -ErrorAction SilentlyContinue
} catch {}
$legacyStartupVbs = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup\vigil-guardian.vbs'
if (Test-Path -LiteralPath $legacyStartupVbs) {
  Remove-Item -LiteralPath $legacyStartupVbs -Force -ErrorAction SilentlyContinue
}
$legacyProgramData = if ($env:ProgramData) { $env:ProgramData } else { 'C:\ProgramData' }
$knownRunnerPaths = @(
  (Join-Path $ProgramDataDir 'watchdog-runner.ps1'),
  (Join-Path (Join-Path $env:LOCALAPPDATA 'Vigil-Watchdog') 'watchdog-runner.ps1'),
  (Join-Path (Join-Path $legacyProgramData 'Vigil') 'watchdog-runner.ps1')
)
try {
  Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" -ErrorAction SilentlyContinue |
    Where-Object {
      if (-not $_.CommandLine -or $_.CommandLine -notlike '*watchdog-runner.ps1*') { return $false }
      $match = [regex]::Match([string]$_.CommandLine, '(?i)(?:^|\s)-File\s+"?([^"]+?watchdog-runner\.ps1)"?(?:\s|$)')
      if (-not $match.Success) { return $false }
      $scriptPath = $match.Groups[1].Value
      return [bool]($knownRunnerPaths | Where-Object { [string]::Equals($_, $scriptPath, [System.StringComparison]::OrdinalIgnoreCase) })
    } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
} catch {}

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

function Test-SafeVigilDirectory([string]$DirPath) {
  if ([string]::IsNullOrWhiteSpace($DirPath)) { return $false }
  try {
    $full = [System.IO.Path]::GetFullPath($DirPath).TrimEnd('\', '/')
    $root = [System.IO.Path]::GetPathRoot($full).TrimEnd('\', '/')
    if (-not $full -or $full -eq $root) { return $false }
    $leaf = Split-Path -Path $full -Leaf
    return ($leaf -match '^vigil([\-_a-z0-9]*)?$')
  } catch {
    return $false
  }
}

# 4. Remove per-user watchdog and AppData directories
if ((Test-SafeVigilDirectory $ProgramDataDir) -and (Test-Path -LiteralPath $ProgramDataDir)) {
  Remove-Item -LiteralPath $ProgramDataDir -Recurse -Force
}
if ((Test-SafeVigilDirectory $UserDataDir) -and (Test-Path -LiteralPath $UserDataDir)) {
  Remove-Item -LiteralPath $UserDataDir -Recurse -Force
}
$UpdateCacheDir = Join-Path ([System.IO.Path]::GetTempPath()) 'vigil-update'
if ((Test-SafeVigilDirectory $UpdateCacheDir) -and (Test-Path -LiteralPath $UpdateCacheDir)) {
  Remove-Item -LiteralPath $UpdateCacheDir -Recurse -Force
}

# 5. Invoke NSIS uninstaller if installed
$uninstallers = @(
  "$env:LOCALAPPDATA\Programs\VIGIL\Uninstall VIGIL.exe"
)
foreach ($uninst in $uninstallers) {
  if (Test-Path $uninst) {
    Write-Host "[VIGIL] Running uninstaller: $uninst"
    Start-Process -FilePath $uninst -ArgumentList '/S' -Wait
  }
}

Write-Host '[VIGIL] Clean uninstall complete.'
