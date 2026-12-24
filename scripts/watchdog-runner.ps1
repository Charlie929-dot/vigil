<#
.SYNOPSIS
  VIGIL Desktop Watchdog Runner (Transparent, Non-Obfuscated, 2-Second Live Loop).
  Uses a single-instance mutex to monitor VIGIL every 2 seconds, protects trust-vault.dat
  via a per-user backup, and respawns VIGIL immediately if terminated without authorization.
#>
param(
  [Parameter(Mandatory = $true)]
  [string]$ExePath,

  [Parameter(Mandatory = $true)]
  [string]$UserDataDir,

  [string]$ProgramDataDir = "$env:LOCALAPPDATA\Vigil-Watchdog",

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

  function Test-IsReparsePoint([string]$TargetPath) {
    if (-not (Test-Path -LiteralPath $TargetPath)) { return $false }
    try {
      $item = Get-Item -LiteralPath $TargetPath -Force -ErrorAction Stop
      return (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
    } catch {
      return $true
    }
  }

  while ($true) {
    # 1. Stop cleanly after an authorized quit marker is written; let the app control next start.
    if (Test-Path -LiteralPath $authFlag) {
      break
    }

    # 2. Protect trust-vault.dat: backup when present, restore if deleted without authorization.
    if (-not (Test-IsReparsePoint $UserDataDir) -and -not (Test-IsReparsePoint $backupDir)) {
      if ((Test-Path -LiteralPath $vaultFile -PathType Leaf) -and -not (Test-IsReparsePoint $vaultFile) -and -not (Test-IsReparsePoint $backupVault)) {
        Copy-Item -LiteralPath $vaultFile -Destination $backupVault -Force
        if ((Test-Path -LiteralPath $vaultMarker -PathType Leaf) -and -not (Test-IsReparsePoint $vaultMarker) -and -not (Test-IsReparsePoint $backupMarker)) {
          Copy-Item -LiteralPath $vaultMarker -Destination $backupMarker -Force
        }
      } elseif ((Test-Path -LiteralPath $backupVault -PathType Leaf) -and -not (Test-IsReparsePoint $backupVault)) {
        if (-not (Test-Path -LiteralPath $UserDataDir)) {
          New-Item -ItemType Directory -Path $UserDataDir -Force | Out-Null
        }
        if (-not (Test-IsReparsePoint $UserDataDir) -and -not (Test-IsReparsePoint $vaultFile)) {
          Copy-Item -LiteralPath $backupVault -Destination $vaultFile -Force
          if ((Test-Path -LiteralPath $backupMarker -PathType Leaf) -and -not (Test-IsReparsePoint $vaultMarker)) {
            Copy-Item -LiteralPath $backupMarker -Destination $vaultMarker -Force
          }
          if (-not (Test-IsReparsePoint $respawnFlag)) {
            Set-Content -LiteralPath $respawnFlag -Value 'trust-vault-restored' -Encoding UTF8
          }
        }
      }
    }

    # 3. Check if VIGIL is running (verify exact executable path); if terminated without authorization, respawn immediately.
    $running = Get-Process -Name $exeName -ErrorAction SilentlyContinue | Where-Object {
      try {
        $_.Path -and [string]::Equals($_.Path, $ExePath, [System.StringComparison]::OrdinalIgnoreCase)
      } catch {
        $false
      }
    }
    if (-not $running -and (Test-Path -LiteralPath $ExePath -PathType Leaf)) {
      # Re-check after the loop body: an authorized quit may have been written while we inspected the process/vault.
      if (Test-Path -LiteralPath $authFlag) {
        break
      }
      if (-not (Test-IsReparsePoint $UserDataDir) -and -not (Test-IsReparsePoint $respawnFlag)) {
        Set-Content -LiteralPath $respawnFlag -Value ("respawned-at-" + (Get-Date -Format 'o')) -Encoding UTF8
      }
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
