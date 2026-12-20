<#
.SYNOPSIS
  VIGIL Desktop Watchdog Runner (Transparent, Non-Obfuscated, 2-Second Live Loop).
  Uses a single-instance mutex to monitor VIGIL every 2 seconds, protects trust-vault.dat
  via ProgramData backup, and respawns VIGIL immediately if terminated without authorization.
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$ExePath,

  [Parameter(Mandatory = $true)]
  [string]$UserDataDir,

  [string]$ProgramDataDir = "$env:ProgramData\Vigil",

  [int]$PollSeconds = 2
)

$ErrorActionPreference = 'SilentlyContinue'

# Single-instance guard so the 1-minute scheduled task acts as a keepalive without duplicating loops.
$createdNew = $false
$mutex = New-Object System.Threading.Mutex($true, 'Local\VIGIL-Watchdog-Runner', [ref]$createdNew)
if (-not $createdNew) {
  exit 0
}

try {
  $authFlag = Join-Path $UserDataDir 'authorized-quit.flag'
  $respawnFlag = Join-Path $UserDataDir 'watchdog-respawn.flag'
  $vaultFile = Join-Path $UserDataDir 'trust-vault.dat'
  $vaultMarker = Join-Path $UserDataDir 'trust-vault.dat.dpapi-enforced'
  $backupDir = Join-Path $ProgramDataDir 'backup'
  $backupVault = Join-Path $backupDir 'trust-vault.dat'
  $backupMarker = Join-Path $backupDir 'trust-vault.dat.dpapi-enforced'
  $exeName = [System.IO.Path]::GetFileNameWithoutExtension($ExePath)

  if (-not (Test-Path $backupDir)) {
    New-Item -ItemType Directory -Path $backupDir -Force | Out-Null
  }

  while ($true) {
    # 1. Respect authorized quit marker (written on verified quit1: pass or 30m outage degrade).
    if (Test-Path $authFlag) {
      Start-Sleep -Seconds $PollSeconds
      continue
    }

    # 2. Protect trust-vault.dat: backup when present, restore if deleted without authorization.
    if (Test-Path $vaultFile) {
      Copy-Item -Path $vaultFile -Destination $backupVault -Force
      if (Test-Path $vaultMarker) {
        Copy-Item -Path $vaultMarker -Destination $backupMarker -Force
      }
    } elseif (Test-Path $backupVault) {
      if (-not (Test-Path $UserDataDir)) {
        New-Item -ItemType Directory -Path $UserDataDir -Force | Out-Null
      }
      Copy-Item -Path $backupVault -Destination $vaultFile -Force
      if (Test-Path $backupMarker) {
        Copy-Item -Path $backupMarker -Destination $vaultMarker -Force
      }
      Set-Content -Path $respawnFlag -Value 'trust-vault-restored' -Encoding UTF8
    }

    # 3. Check if VIGIL is running; if terminated without authorization, respawn immediately.
    $running = Get-Process -Name $exeName -ErrorAction SilentlyContinue
    if (-not $running -and (Test-Path $ExePath)) {
      Set-Content -Path $respawnFlag -Value ("respawned-at-" + (Get-Date -Format 'o')) -Encoding UTF8
      Start-Process -FilePath $ExePath -ArgumentList '--minimized'
      # Give the freshly spawned process a few seconds to initialize before next check.
      Start-Sleep -Seconds 5
      continue
    }

    Start-Sleep -Seconds $PollSeconds
  }
} finally {
  try { $mutex.ReleaseMutex() } catch {}
  try { $mutex.Dispose() } catch {}
}
