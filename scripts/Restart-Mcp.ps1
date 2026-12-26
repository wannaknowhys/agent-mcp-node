<#
.SYNOPSIS
  Restart the agent-mcp-node MCP service on this PC, detached from the MCP
  process itself, so a remote AI can trigger it while still connected and
  the restart completes after the connection drops.

.DESCRIPTION
  Remote trigger (run this ONE line in the MCP shell tool; identical for
  Muse, ChatGPT and Gemini):

    powershell.exe -NoProfile -ExecutionPolicy Bypass -File D:\Coding\agent-mcp\src\agent-mcp-node\scripts\Restart-Mcp.ps1 -Detach

  -Detach re-launches this script as a hidden, independent process and
  returns immediately, printing the log path. The detached copy waits
  -DelaySeconds (default 5) so the triggering AI gets its reply back, then:
    1. stops this repo's node service, its Start-Muse-Desktop.bat cmd
       parent, and the desktop controller (controller-admin.exe),
    2. waits for port 8765 to be released,
    3. rebuilds the controller via computer-use\build-private.bat
       (unless -SkipBuild; a build failure is logged and the service is
       still restarted with the previous controller exe),
    4. starts the service via the "McpLin Node Autostart" scheduled task
       (highest privileges, no UAC prompt),
    5. polls http://<trial-host>:8765/healthz for up to 60 seconds; on
       failure it falls back to launching Start-Muse-Desktop.bat directly
       and polls again.

  A lock file (data\restart.lock) prevents concurrent restarts. Every step
  is logged with a timestamp to data\logs\restart-<yyyyMMdd-HHmmss>.log.

  After triggering, wait ~30-90 seconds, then reconnect and check health.
  If reconnect fails, the log file on this PC says which step failed.

.PARAMETER Detach
  Re-launch hidden and independent of the MCP process tree; return at once.
.PARAMETER DelaySeconds
  Wait this long before stopping anything (default 5).
.PARAMETER SkipBuild
  Do not rebuild the desktop controller.
.PARAMETER DryRun
  Print identified processes and planned steps only. Kills/starts nothing.
#>
[CmdletBinding()]
param(
  [switch]$Detach,
  [int]$DelaySeconds = 5,
  [switch]$SkipBuild,
  [switch]$DryRun,
  # Internal: set by -Detach so parent and child share one log file.
  [string]$LogFile = ''
)

$ErrorActionPreference = 'Continue'
$RepoRoot = Split-Path -Parent $PSScriptRoot
$BatPath  = Join-Path $RepoRoot 'Start-Muse-Desktop.bat'
$TaskName = 'McpLin Node Autostart'
$LockPath = Join-Path $RepoRoot 'data\restart.lock'
$LogDir   = Join-Path $RepoRoot 'data\logs'

# Health endpoint: the launcher runs trial mode (--trial-host=<LAN IP>),
# which binds port 8765 on that address (see src\http\trial.mjs).
$TrialHost = '192.168.1.2'
if (Test-Path $BatPath) {
  $m = Select-String -Path $BatPath -Pattern '--trial-host=([0-9.]+)' | Select-Object -First 1
  if ($m) { $TrialHost = $m.Matches[0].Groups[1].Value }
}
$Port = 8765
$HealthUrl = "http://${TrialHost}:${Port}/healthz"

if (-not $LogFile) {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $LogFile = Join-Path $LogDir "restart-$stamp.log"
}

function Write-Log {
  param([string]$Message)
  $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  Write-Host $line
  if (-not $DryRun) {
    if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }
    Add-Content -Path $LogFile -Value $line -Encoding UTF8
  }
}

function Get-TargetProcesses {
  $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
  $byId = @{}
  foreach ($p in $all) { $byId[[int]$p.ProcessId] = $p }

  # cmd.exe parent running this repo's launcher bat.
  $cmds = @($all | Where-Object {
    $_.Name -eq 'cmd.exe' -and $_.CommandLine -and
    $_.CommandLine.IndexOf($BatPath, [StringComparison]::OrdinalIgnoreCase) -ge 0
  })
  $cmdIds = @($cmds | ForEach-Object { [int]$_.ProcessId })

  # Owning process of the service port, as a cross-check.
  $portOwner = $null
  $conn = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue |
    Select-Object -First 1
  if ($conn) { $portOwner = [int]$conn.OwningProcess }

  # node service: entrypoint src\index.mjs AND (child of the launcher cmd,
  # or owner of the service port, or this repo's trial/admin flags).
  # Other node.exe processes (e.g. Codex) never match.
  $nodes = @($all | Where-Object {
    if ($_.Name -ne 'node.exe' -or -not $_.CommandLine) { return $false }
    if ($_.CommandLine -notmatch 'src\\index\.mjs') { return $false }
    if ($cmdIds -contains [int]$_.ParentProcessId) { return $true }
    if ($portOwner -and [int]$_.ProcessId -eq $portOwner) { return $true }
    if ($_.CommandLine -match '--trial-host=' -and $_.CommandLine -match '--admin-controller') { return $true }
    if ($_.CommandLine.IndexOf($RepoRoot, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
    return $false
  })

  # Desktop controller: name match, and path under this repo when the path
  # is readable (it can be blank for an elevated process queried unelevated).
  $controllerDir = Join-Path $RepoRoot 'computer-use'
  $controllers = @($all | Where-Object {
    if ($_.Name -notin @('controller-admin.exe', 'controller.exe')) { return $false }
    if ($_.ExecutablePath) {
      return $_.ExecutablePath.StartsWith($controllerDir, [StringComparison]::OrdinalIgnoreCase)
    }
    return $true
  })

  [pscustomobject]@{
    Nodes       = $nodes
    Cmds        = $cmds
    Controllers = $controllers
    PortOwner   = $portOwner
  }
}

function Show-Targets {
  param($Targets)
  foreach ($p in $Targets.Nodes) {
    Write-Log "  node service : PID $($p.ProcessId) parent $($p.ParentProcessId) cmd: $($p.CommandLine)"
  }
  if (-not $Targets.Nodes) { Write-Log '  node service : (none found)' }
  foreach ($p in $Targets.Cmds) {
    Write-Log "  launcher cmd : PID $($p.ProcessId) cmd: $($p.CommandLine)"
  }
  if (-not $Targets.Cmds) { Write-Log '  launcher cmd : (none found)' }
  foreach ($p in $Targets.Controllers) {
    $path = if ($p.ExecutablePath) { $p.ExecutablePath } else { '(path not readable)' }
    Write-Log "  controller   : PID $($p.ProcessId) $($p.Name) $path"
  }
  if (-not $Targets.Controllers) { Write-Log '  controller   : (none found)' }
  Write-Log "  port $Port owner PID: $($Targets.PortOwner)"
}

function Test-Health {
  try {
    $r = Invoke-WebRequest -Uri $HealthUrl -TimeoutSec 3 -UseBasicParsing -ErrorAction Stop
    return ($r.StatusCode -eq 200)
  } catch { return $false }
}

function Wait-Health {
  param([int]$TimeoutSeconds = 60)
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  while ((Get-Date) -lt $deadline) {
    if (Test-Health) { return $true }
    Start-Sleep -Seconds 2
  }
  return (Test-Health)
}

# --- Detach: re-launch hidden/independent, return immediately. ---
if ($Detach) {
  $args = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"",
            '-DelaySeconds', "$DelaySeconds", '-LogFile', "`"$LogFile`"")
  if ($SkipBuild) { $args += '-SkipBuild' }
  if ($DryRun)    { $args += '-DryRun' }
  $child = Start-Process -FilePath 'powershell.exe' -ArgumentList $args `
             -WindowStyle Hidden -WorkingDirectory $RepoRoot -PassThru
  Write-Host "Restart detached as PID $($child.Id). Log: $LogFile"
  Write-Host "Service will stop in ~$DelaySeconds s and should be back within 30-90 s. Reconnect and check health."
  exit 0
}

Write-Log "Restart-Mcp starting (PID $PID, repo $RepoRoot, health $HealthUrl, DryRun=$DryRun, SkipBuild=$SkipBuild)"

if ($DryRun) {
  Write-Log 'DRY RUN: nothing will be stopped, built, or started.'
  Write-Log 'Identified processes:'
  Show-Targets (Get-TargetProcesses)
  Write-Log "Planned steps:"
  Write-Log "  1. take lock $LockPath (refuse if a live restart holds it)"
  Write-Log "  2. wait ${DelaySeconds}s"
  Write-Log "  3. stop node service + launcher cmd + controller listed above"
  Write-Log "  4. wait for port $Port to be released (max 30s)"
  if ($SkipBuild) {
    Write-Log '  5. build skipped (-SkipBuild)'
  } else {
    Write-Log '  5. run computer-use\build-private.bat (failure: log and continue with old exe)'
  }
  Write-Log "  6. Start-ScheduledTask '$TaskName' (highest privileges, no UAC)"
  Write-Log "  7. poll $HealthUrl up to 60s; on failure launch Start-Muse-Desktop.bat directly and poll again"
  Write-Log "Current health check: $(if (Test-Health) { 'OK' } else { 'NOT RESPONDING' })"
  exit 0
}

# --- Lock: one restart at a time. ---
if (Test-Path $LockPath) {
  $lockPid = 0
  $raw = (Get-Content $LockPath -Raw -ErrorAction SilentlyContinue)
  if ($raw -match 'pid=(\d+)') { $lockPid = [int]$Matches[1] }
  if ($lockPid -and $lockPid -ne $PID -and (Get-Process -Id $lockPid -ErrorAction SilentlyContinue)) {
    Write-Log "Another restart is already running (lock PID $lockPid). Exiting."
    exit 2
  }
  Write-Log "Removing stale lock (PID $lockPid)."
}
$dataDir = Split-Path -Parent $LockPath
if (-not (Test-Path $dataDir)) { New-Item -ItemType Directory -Path $dataDir -Force | Out-Null }
Set-Content -Path $LockPath -Value "pid=$PID started=$(Get-Date -Format o)" -Encoding ASCII

try {
  if ($DelaySeconds -gt 0) {
    Write-Log "Waiting ${DelaySeconds}s before stopping the service..."
    Start-Sleep -Seconds $DelaySeconds
  }

  $targets = Get-TargetProcesses
  Write-Log 'Stopping:'
  Show-Targets $targets
  foreach ($p in @($targets.Nodes) + @($targets.Controllers) + @($targets.Cmds)) {
    try {
      Stop-Process -Id $p.ProcessId -Force -ErrorAction Stop
      Write-Log "Stopped $($p.Name) PID $($p.ProcessId)."
    } catch {
      Write-Log "WARNING: could not stop $($p.Name) PID $($p.ProcessId): $($_.Exception.Message)"
    }
  }

  $deadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $deadline) {
    $still = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
    if (-not $still) { break }
    Start-Sleep -Seconds 1
  }
  $still = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
  if ($still) {
    Write-Log "WARNING: port $Port still held by PID $($still[0].OwningProcess) after 30s; continuing anyway."
  } else {
    Write-Log "Port $Port released."
  }

  if ($SkipBuild) {
    Write-Log 'Build skipped (-SkipBuild).'
  } else {
    Write-Log 'Rebuilding desktop controller (computer-use\build-private.bat)...'
    $buildOut = & cmd.exe /c "`"$RepoRoot\computer-use\build-private.bat`"" 2>&1
    $buildCode = $LASTEXITCODE
    foreach ($line in $buildOut) { Write-Log "  build: $line" }
    if ($buildCode -ne 0) {
      Write-Log "WARNING: controller build failed (exit $buildCode). Restarting service with previous controller exe."
    } else {
      Write-Log 'Controller build OK.'
    }
  }

  Write-Log "Starting scheduled task '$TaskName'..."
  $started = $false
  try {
    Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop
    $started = $true
  } catch {
    Write-Log "WARNING: Start-ScheduledTask failed: $($_.Exception.Message)"
  }

  if ($started -and (Wait-Health 60)) {
    Write-Log "SUCCESS: $HealthUrl is healthy."
    exit 0
  }

  Write-Log 'Service not healthy after scheduled-task start; falling back to direct launch.'
  try {
    Start-Process -FilePath 'cmd.exe' -ArgumentList @('/c', "`"$BatPath`"") `
      -WorkingDirectory $RepoRoot -WindowStyle Minimized
    Write-Log 'Direct launch issued.'
  } catch {
    Write-Log "ERROR: direct launch failed: $($_.Exception.Message)"
  }

  if (Wait-Health 60) {
    Write-Log "SUCCESS (fallback): $HealthUrl is healthy."
    exit 0
  }

  Write-Log "FAILURE: $HealthUrl did not become healthy. Check this log and the service window on the PC."
  exit 1
}
finally {
  Remove-Item $LockPath -Force -ErrorAction SilentlyContinue
  Write-Log 'Restart-Mcp finished; lock released.'
}
