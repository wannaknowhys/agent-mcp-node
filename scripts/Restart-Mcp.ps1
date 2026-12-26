<#
.SYNOPSIS
  Detached remote restart helper for agent-mcp-node on Windows.

.DESCRIPTION
  Runs outside the MCP server process tree (-Detach), stops only this repo's
  Node.js server and bundled desktop controller, relaunches node.exe directly
  (no persistent PowerShell/cmd wrapper) or via an optional Scheduled Task,
  and polls /healthz until ready.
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

function Resolve-ServerEndpoint {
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
  $url = if ($HealthUrl) { $HealthUrl } else { "http://${hostAddr}:${port}/healthz" }
  return [pscustomobject]@{
    Host      = $hostAddr
    Port      = $port
    HealthUrl = $url
  }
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

function Find-RepoProcesses([int]$ListenPort) {
  $escapedRoot = [regex]::Escape($InstallDir)
  $all = Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID }

  # Cross-check PID listening on the configured server port (handles relative-path launches like "node src\index.mjs").
  $portPids = @()
  try {
    $portPids = @(Get-NetTCPConnection -LocalPort $ListenPort -State Listen -ErrorAction SilentlyContinue |
      Select-Object -ExpandProperty OwningProcess -Unique)
  } catch {
    $portPids = @()
  }

  $nodeProcs = @($all | Where-Object {
    if ($_.Name -ine "node.exe" -or -not $_.CommandLine) { return $false }
    $byPath = ($_.CommandLine -match $escapedRoot) -and ($_.CommandLine -match 'src[\\/]index\.mjs')
    $byPort = ($portPids -contains $_.ProcessId) -and ($_.CommandLine -match 'src[\\/]index\.mjs')
    return $byPath -or $byPort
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
  $ep = Resolve-ServerEndpoint
  Write-Log "Restart-Mcp started (PID=$PID, InstallDir=$InstallDir, Port=$($ep.Port), DryRun=$DryRun, HealthUrl=$($ep.HealthUrl))"

  if ($DelaySeconds -gt 0 -and -not $DryRun) {
    Write-Log "Waiting $DelaySeconds second(s) before stopping service..."
    Start-Sleep -Seconds $DelaySeconds
  }

  $found = Find-RepoProcesses -ListenPort $ep.Port
  Write-Log "Matched repo node.exe: $(@($found.Node | ForEach-Object { $_.ProcessId }) -join ', ')"
  Write-Log "Matched repo controller.exe: $(@($found.Controller | ForEach-Object { $_.ProcessId }) -join ', ')"

  if ($DryRun) {
    $probe = Wait-Health -Url $ep.HealthUrl -MaxSeconds 3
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
    $entry = Join-Path $InstallDir "src\index.mjs"
    if (-not (Test-Path $entry)) {
      throw "Entrypoint not found: $entry"
    }
    $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $nodeCmd) {
      throw "node.exe not found on PATH."
    }
    Write-Log "Starting detached node.exe directly ($entry)..."
    $started = Start-Process -FilePath $nodeCmd.Source -ArgumentList @("`"$entry`"") -WorkingDirectory $InstallDir -WindowStyle Hidden -PassThru
    Write-Log "Launched node.exe (PID $($started.Id))"
  }

  Write-Log "Polling $($ep.HealthUrl) (timeout=${TimeoutSeconds}s)..."
  $ok = Wait-Health -Url $ep.HealthUrl -MaxSeconds $TimeoutSeconds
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
