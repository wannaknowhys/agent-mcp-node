<#
.SYNOPSIS
  Detached remote restart helper for agent-mcp-node on Windows.

.DESCRIPTION
  Runs outside the MCP server process tree (-Detach), stops only this repo's
  Node.js server and bundled desktop controller, relaunches via an optional
  Scheduled Task or run.ps1, and polls /healthz until ready.
  Uses a lock file (data/restart.lock) and writes timestamped logs under
  data/logs/restart-<timestamp>.log.
#>
[CmdletBinding()]
param(
  [switch]$Detach,
  [switch]$DryRun,
  [int]$DelaySeconds = 3,
  [int]$TimeoutSeconds = 60,
  [string]$InstallDir = "",
  [string]$ScheduledTask = "",
  [string]$HealthUrl = ""
)

$ErrorActionPreference = "Stop"

if (-not $InstallDir) {
  $InstallDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
} else {
  $InstallDir = (Resolve-Path $InstallDir).Path
}

$dataDir = Join-Path $InstallDir "data"
$logDir = Join-Path $dataDir "logs"
$lockFile = Join-Path $dataDir "restart.lock"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

$stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$logPath = Join-Path $logDir "restart-$stamp.log"

if ($Detach) {
  $pwshCmd = Get-Command powershell.exe -ErrorAction SilentlyContinue
  $pwshExe = if ($pwshCmd) { $pwshCmd.Source } else { Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe" }
  $argList = @(
    "-NoProfile",
    "-ExecutionPolicy", "Bypass",
    "-WindowStyle", "Hidden",
    "-File", "`"$PSCommandPath`"",
    "-DelaySeconds", "$DelaySeconds",
    "-TimeoutSeconds", "$TimeoutSeconds",
    "-InstallDir", "`"$InstallDir`""
  )
  if ($DryRun) { $argList += "-DryRun" }
  if ($ScheduledTask) { $argList += @("-ScheduledTask", "`"$ScheduledTask`"") }
  if ($HealthUrl) { $argList += @("-HealthUrl", "`"$HealthUrl`"") }

  $proc = Start-Process -FilePath $pwshExe -ArgumentList $argList -WindowStyle Hidden -PassThru
  [pscustomobject]@{
    detached = $true
    pid      = $proc.Id
    dryRun   = [bool]$DryRun
    logDir   = $logDir
  } | ConvertTo-Json -Compress
  exit 0
}

function Write-Log([string]$Message) {
  $line = "[$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')] $Message"
  Add-Content -Path $logPath -Value $line -Encoding UTF8
  Write-Output $line
}

function Resolve-HealthUrl {
  if ($HealthUrl) { return $HealthUrl }
  $cfgPath = Join-Path $InstallDir "config\server.json"
  $hostAddr = "127.0.0.1"
  $port = 8765
  if (Test-Path $cfgPath) {
    try {
      $cfg = Get-Content -Raw -Path $cfgPath -Encoding UTF8 | ConvertFrom-Json
      if ($cfg.host -and $cfg.host -ne "0.0.0.0" -and $cfg.host -ne "::") {
        $hostAddr = $cfg.host
      }
      if ($cfg.port) { $port = [int]$cfg.port }
    } catch {
      Write-Log "Warning: failed to parse config/server.json ($($_.Exception.Message)); using default 127.0.0.1:8765"
    }
  }
  return "http://${hostAddr}:${port}/healthz"
}

function Acquire-Lock {
  if (Test-Path $lockFile) {
    $existingPid = (Get-Content -Raw -Path $lockFile -ErrorAction SilentlyContinue).Trim()
    if ($existingPid -match '^\d+$') {
      $alive = Get-Process -Id ([int]$existingPid) -ErrorAction SilentlyContinue
      if ($alive) {
        Write-Log "Another restart is already running (PID $existingPid); exiting."
        exit 2
      }
    }
    Remove-Item -Force $lockFile -ErrorAction SilentlyContinue
  }
  Set-Content -Path $lockFile -Value "$PID" -Encoding Ascii -NoNewline
}

function Release-Lock {
  Remove-Item -Force $lockFile -ErrorAction SilentlyContinue
}

function Find-RepoProcesses {
  $escapedRoot = [regex]::Escape($InstallDir)
  $all = Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID }
  $nodeProcs = @($all | Where-Object {
    $_.Name -ieq "node.exe" -and
    $_.CommandLine -and
    $_.CommandLine -match $escapedRoot -and
    $_.CommandLine -match 'src[\\/]index\.mjs'
  })
  $ctrlProcs = @($all | Where-Object {
    $_.Name -ieq "controller.exe" -and
    $_.ExecutablePath -and
    $_.ExecutablePath -match $escapedRoot
  })
  return [pscustomobject]@{
    Node       = $nodeProcs
    Controller = $ctrlProcs
  }
}

function Wait-Health([string]$Url, [int]$MaxSeconds) {
  $deadline = (Get-Date).AddSeconds($MaxSeconds)
  while ((Get-Date) -lt $deadline) {
    try {
      $resp = Invoke-RestMethod -Uri $Url -TimeoutSec 3 -Method Get
      if ($resp.status -eq "ok") {
        return $resp
      }
    } catch {
      # Keep polling until deadline.
    }
    Start-Sleep -Seconds 1
  }
  return $null
}

Acquire-Lock
try {
  $targetHealth = Resolve-HealthUrl
  Write-Log "Restart-Mcp started (PID=$PID, InstallDir=$InstallDir, DryRun=$DryRun, HealthUrl=$targetHealth)"

  if ($DelaySeconds -gt 0 -and -not $DryRun) {
    Write-Log "Waiting $DelaySeconds second(s) before stopping service..."
    Start-Sleep -Seconds $DelaySeconds
  }

  $found = Find-RepoProcesses
  Write-Log "Matched repo node.exe: $(@($found.Node | ForEach-Object { $_.ProcessId }) -join ', ')"
  Write-Log "Matched repo controller.exe: $(@($found.Controller | ForEach-Object { $_.ProcessId }) -join ', ')"

  if ($DryRun) {
    $probe = Wait-Health -Url $targetHealth -MaxSeconds 3
    Write-Log "DryRun health check: $(if ($probe) { "OK (v$($probe.version))" } else { 'UNREACHABLE' })"
    Write-Log "DryRun complete; no processes were stopped or started."
    exit 0
  }

  foreach ($p in @($found.Controller) + @($found.Node)) {
    Write-Log "Stopping $($p.Name) (PID $($p.ProcessId))..."
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
  }

  Start-Sleep -Seconds 2

  if ($ScheduledTask) {
    Write-Log "Starting Scheduled Task '$ScheduledTask'..."
    Start-ScheduledTask -TaskName $ScheduledTask
  } else {
    $runPs1 = Join-Path $InstallDir "run.ps1"
    if (-not (Test-Path $runPs1)) {
      throw "Launcher not found: $runPs1"
    }
    $pwshCmd = Get-Command powershell.exe -ErrorAction SilentlyContinue
    $pwshExe = if ($pwshCmd) { $pwshCmd.Source } else { Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe" }
    Write-Log "Starting service via $runPs1..."
    Start-Process -FilePath $pwshExe -ArgumentList @(
      "-NoProfile",
      "-ExecutionPolicy", "Bypass",
      "-WindowStyle", "Minimized",
      "-File", "`"$runPs1`"",
      "-InstallDir", "`"$InstallDir`""
    ) -WorkingDirectory $InstallDir -WindowStyle Minimized | Out-Null
  }

  Write-Log "Polling $targetHealth (timeout=${TimeoutSeconds}s)..."
  $ok = Wait-Health -Url $targetHealth -MaxSeconds $TimeoutSeconds
  if (-not $ok) {
    Write-Log "ERROR: service did not report healthy within ${TimeoutSeconds}s."
    exit 1
  }
  Write-Log "Service healthy: server=$($ok.server) version=$($ok.version)"
  exit 0
} catch {
  Write-Log "FATAL: $($_.Exception.Message)"
  exit 1
} finally {
  Release-Lock
}
