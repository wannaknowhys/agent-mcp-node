<#
.SYNOPSIS
  Safely restart the agent-mcp-node MCP service with atomic locking, strict
  process identity verification, graceful drain-and-stop, staged controller
  build with rollback, and component-level readiness checks.

.DESCRIPTION
  Remote trigger (run this ONE line in the MCP shell tool; identical for
  Muse, ChatGPT and Gemini):

    powershell.exe -NoProfile -ExecutionPolicy Bypass -File D:\Coding\agent-mcp\src\agent-mcp-node\scripts\Restart-Mcp.ps1 -Detach

  -Detach re-launches this script as a hidden, independent process and
  returns immediately, printing the log path. The detached copy waits
  -DelaySeconds (default 5) so the triggering AI gets its reply back, then:
    1. acquires an atomic exclusive restart lock (OS mutex + CreateNew lock file),
    2. strictly verifies target node PID, start time, executable path, entrypoint
       path, and instance ID (aborting on ambiguity, PID reuse, or unreadable paths),
    3. requests graceful drain-and-stop via the local stop marker and waits for
       status/exit (never force-killing active jobs or unverifiable processes),
    4. waits for the service port to be released,
    5. rebuilds the controller via computer-use\build-private.bat (staged build
       with verification and backup; skipped with -SkipBuild),
    6. starts the service via the "McpLin Node Autostart" scheduled task,
    7. verifies /readyz on the NEW instance ID (distinguishing HTTP, OAuth,
       collaboration, and desktop controller readiness; never reporting success
       for an old instance or degraded controller, and never launching a duplicate).

.PARAMETER Detach
  Re-launch hidden and independent of the MCP process tree; return at once.
.PARAMETER DelaySeconds
  Wait this long before stopping anything (default 5).
.PARAMETER SkipBuild
  Do not rebuild the desktop controller.
.PARAMETER DryRun
  Print identified processes, verification status, and planned steps only.
  Acquires no lock and stops/builds/starts nothing.
#>
[CmdletBinding()]
param(
  [switch]$Detach,
  [int]$DelaySeconds = 5,
  [switch]$SkipBuild,
  [switch]$DryRun,
  # Internal: set by -Detach so parent and child share one log file.
  [string]$LogFile = '',
  # Optional overrides for isolated testing (defaults match production).
  [string]$RepoRootOverride = '',
  [string]$HealthHost = '',
  [int]$Port = 8765,
  [int]$StopTimeoutSeconds = 30,
  [int]$ReadyTimeoutSeconds = 60,
  [switch]$SkipScheduledTask,
  [switch]$LibraryOnly
)

$ErrorActionPreference = 'Continue'
$RepoRoot = if ($RepoRootOverride) { [IO.Path]::GetFullPath($RepoRootOverride) } else { Split-Path -Parent $PSScriptRoot }
$BatPath   = Join-Path $RepoRoot 'Start-Muse-Desktop.bat'
$EntryPath = [IO.Path]::GetFullPath((Join-Path $RepoRoot 'src\index.mjs'))
$BuildBat  = Join-Path $RepoRoot 'computer-use\build-private.bat'
$TaskName  = 'McpLin Node Autostart'
$DataDir   = Join-Path $RepoRoot 'data'
$LockPath  = Join-Path $DataDir 'restart.lock'
$StatePath = Join-Path $DataDir 'runtime-instance.json'
$LogDir    = Join-Path $DataDir 'logs'

# Health endpoint: the launcher runs trial mode (--trial-host=<LAN IP>),
# which binds port 8765 on that address (see src\http\trial.mjs).
$TrialHost = if ($HealthHost) { $HealthHost } else { '192.168.1.2' }
if (-not $HealthHost -and (Test-Path -LiteralPath $BatPath)) {
  $m = Select-String -Path $BatPath -Pattern '--trial-host=([0-9.]+)' | Select-Object -First 1
  if ($m) { $TrialHost = $m.Matches[0].Groups[1].Value }
}
$BaseUrl   = "http://${TrialHost}:${Port}"
$HealthUrl = "${BaseUrl}/healthz"
$ReadyUrl  = "${BaseUrl}/readyz"

if (-not $LogFile) {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $LogFile = Join-Path $LogDir "restart-$stamp.log"
}

function Write-Log {
  param([string]$Message)
  $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  Write-Host $line
  if (-not $DryRun -and -not $LibraryOnly) {
    if (-not (Test-Path -LiteralPath $LogDir)) {
      New-Item -ItemType Directory -Path $LogDir -Force | Out-Null
    }
    Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8
  }
}

function Get-PathNormalized {
  param([string]$PathValue)
  if ([string]::IsNullOrWhiteSpace($PathValue)) { return '' }
  try {
    return [IO.Path]::GetFullPath($PathValue.Trim().Trim('"'))
  } catch {
    return ''
  }
}

function Get-NormalizedDirPrefix {
  param([string]$DirPath)
  $norm = Get-PathNormalized $DirPath
  if (-not $norm) { return '' }
  if (-not $norm.EndsWith([IO.Path]::DirectorySeparatorChar)) {
    $norm += [IO.Path]::DirectorySeparatorChar
  }
  return $norm
}

function Test-CommandLineMatchesEntry {
  param(
    [string]$CommandLine,
    [string]$ExpectedEntryPath,
    [string]$ExpectedRepoRoot
  )
  if ([string]::IsNullOrWhiteSpace($CommandLine) -or [string]::IsNullOrWhiteSpace($ExpectedEntryPath)) {
    return $false
  }
  $normEntry = Get-PathNormalized $ExpectedEntryPath
  $normRepo  = Get-PathNormalized $ExpectedRepoRoot
  if (-not $normEntry) { return $false }

  # Match exact full entry path (quoted or whitespace-bounded) so substrings like
  # other-repo\src\index.mjs or src\index.mjs.bak never match.
  $escapedFull = [regex]::Escape($normEntry)
  if ($CommandLine -match "(?i)(^|[\s`"'])${escapedFull}([\s`"']|$)") {
    return $true
  }
  # Also allow relative "src\index.mjs" ONLY if the same command line explicitly references
  # the exact repo root (e.g. via cd /d) — otherwise reject ambiguous relative paths.
  if ($normRepo) {
    $escapedRepo = [regex]::Escape($normRepo)
    $hasRepo = $CommandLine -match "(?i)(^|[\s`"'])${escapedRepo}([\\\/`"'\s]|$)"
    $hasRel  = $CommandLine -match '(?i)(^|[\s"''\.\\\/])src[\\\/]index\.mjs([\s"'']|$)'
    if ($hasRepo -and $hasRel) {
      return $true
    }
  }
  return $false
}

function Get-InstanceIdFromCommandLine {
  param([string]$CommandLine)
  if ([string]::IsNullOrWhiteSpace($CommandLine)) { return '' }
  if ($CommandLine -match '--muse-instance=([0-9a-fA-F]{32})(?=[\s"'']|$)') {
    return $Matches[1].ToLowerInvariant()
  }
  return ''
}

function Read-RuntimeState {
  param([string]$PathValue = $StatePath)
  if (-not (Test-Path -LiteralPath $PathValue)) { return $null }
  try {
    $raw = Get-Content -LiteralPath $PathValue -Raw -ErrorAction Stop
    return ($raw | ConvertFrom-Json -ErrorAction Stop)
  } catch {
    return $null
  }
}

function ConvertTo-UtcTicks {
  param($Value)
  if ($null -eq $Value) { return $null }
  if ($Value -is [DateTime]) {
    return $Value.ToUniversalTime().Ticks
  }
  try {
    return ([DateTimeOffset]::Parse([string]$Value)).UtcDateTime.Ticks
  } catch {
    return $null
  }
}

function Test-StartTimeMatches {
  param(
    $ProcessStartTime,
    $RecordedStartTime,
    [double]$ToleranceSeconds = 5.0
  )
  $pTicks = ConvertTo-UtcTicks $ProcessStartTime
  $rTicks = ConvertTo-UtcTicks $RecordedStartTime
  if ($null -eq $pTicks -or $null -eq $rTicks) { return $false }
  $diffSec = [Math]::Abs(($pTicks - $rTicks) / [double][TimeSpan]::TicksPerSecond)
  return ($diffSec -le $ToleranceSeconds)
}

function Resolve-TargetProcesses {
  param(
    [array]$Processes,
    [Nullable[int]]$PortOwnerPid = $null,
    [string]$ExpectedRepoRoot = $RepoRoot,
    [string]$ExpectedEntryPath = $EntryPath,
    [string]$ExpectedBatPath = $BatPath,
    [string]$ExpectedControllerDir = (Join-Path $RepoRoot 'computer-use'),
    $RuntimeState = $null
  )

  $all = @($Processes | Where-Object { $null -ne $_ })
  $byId = @{}
  foreach ($p in $all) {
    $byId[[int]$p.ProcessId] = $p
  }

  $normBat = Get-PathNormalized $ExpectedBatPath
  $controllerPrefix = Get-NormalizedDirPrefix $ExpectedControllerDir
  $nodes = New-Object System.Collections.ArrayList
  $cmds  = New-Object System.Collections.ArrayList
  $controllers = New-Object System.Collections.ArrayList
  $unverifiable = New-Object System.Collections.ArrayList
  $ambiguous = New-Object System.Collections.ArrayList

  # 1. Strict node.exe matching
  foreach ($p in $all) {
    if ($p.Name -ine 'node.exe') { continue }
    $procId = [int]$p.ProcessId
    $cmdLine = [string]$p.CommandLine
    $exePath = [string]$p.ExecutablePath

    $matchesEntry = Test-CommandLineMatchesEntry -CommandLine $cmdLine -ExpectedEntryPath $ExpectedEntryPath -ExpectedRepoRoot $ExpectedRepoRoot
    $matchesStatePid = ($null -ne $RuntimeState -and [int]$RuntimeState.pid -eq $procId)
    $isPortOwner = ($null -ne $PortOwnerPid -and $procId -eq [int]$PortOwnerPid)

    if (-not $matchesEntry -and -not $matchesStatePid -and -not $isPortOwner) {
      continue
    }

    # Unreadable command line or executable path on a candidate (especially port owner / state PID)
    if ([string]::IsNullOrWhiteSpace($cmdLine) -or [string]::IsNullOrWhiteSpace($exePath)) {
      [void]$unverifiable.Add([pscustomobject]@{
        Role = 'node'
        ProcessId = $procId
        Name = $p.Name
        Reason = 'ExecutablePath or CommandLine is not readable'
      })
      continue
    }

    # Executable name must strictly be node.exe at the end of ExecutablePath
    $exeLeaf = [IO.Path]::GetFileName($exePath)
    if ($exeLeaf -ine 'node.exe') {
      [void]$unverifiable.Add([pscustomobject]@{
        Role = 'node'
        ProcessId = $procId
        Name = $p.Name
        Reason = "Unexpected ExecutablePath leaf '$exeLeaf'"
      })
      continue
    }

    # Port owner must also match this repo's entrypoint
    if ($isPortOwner -and -not $matchesEntry) {
      [void]$unverifiable.Add([pscustomobject]@{
        Role = 'node-port-owner'
        ProcessId = $procId
        Name = $p.Name
        Reason = 'Process owning service port does not match expected entrypoint'
      })
      continue
    }

    # If runtime-instance.json references this PID, verify StartTime to catch PID reuse
    if ($matchesStatePid) {
      $startOk = Test-StartTimeMatches -ProcessStartTime $p.CreationDate -RecordedStartTime $RuntimeState.startedAt
      if (-not $startOk) {
        [void]$unverifiable.Add([pscustomobject]@{
          Role = 'node'
          ProcessId = $procId
          Name = $p.Name
          Reason = 'PID start time does not match runtime-instance.json (possible PID reuse)'
        })
        continue
      }
      if (-not $matchesEntry) {
        [void]$unverifiable.Add([pscustomobject]@{
          Role = 'node'
          ProcessId = $procId
          Name = $p.Name
          Reason = 'PID matches runtime-instance.json but command line does not match expected entrypoint'
        })
        continue
      }
    }

    $instId = Get-InstanceIdFromCommandLine $cmdLine
    if (-not $instId -and $matchesStatePid -and ($RuntimeState.instanceId -match '^[0-9a-f]{32}$')) {
      $instId = ([string]$RuntimeState.instanceId).ToLowerInvariant()
    }

    [void]$nodes.Add([pscustomobject]@{
      ProcessId      = $procId
      ParentProcessId = [int]$p.ParentProcessId
      Name           = $p.Name
      ExecutablePath = $exePath
      CommandLine    = $cmdLine
      CreationDate   = $p.CreationDate
      InstanceId     = $instId
    })
  }

  # If port owner exists and was NOT matched as a node target or already recorded unverifiable
  if ($null -ne $PortOwnerPid -and -not ($nodes | Where-Object { $_.ProcessId -eq [int]$PortOwnerPid })) {
    $already = $unverifiable | Where-Object { $_.ProcessId -eq [int]$PortOwnerPid }
    if (-not $already) {
      $ownerProc = $byId[[int]$PortOwnerPid]
      $ownerName = if ($ownerProc) { $ownerProc.Name } else { '(unknown)' }
      [void]$unverifiable.Add([pscustomobject]@{
        Role = 'port-owner'
        ProcessId = [int]$PortOwnerPid
        Name = $ownerName
        Reason = "Port owner PID $PortOwnerPid ($ownerName) is not a verified instance of this repo"
      })
    }
  }

  # Multiple verified node targets matching the same repo/entry is ambiguous
  if ($nodes.Count -gt 1) {
    foreach ($n in $nodes) {
      [void]$ambiguous.Add("Multiple matching node processes found (PID $($n.ProcessId))")
    }
  }

  # 2. Launcher cmd.exe matching: must run exact $BatPath AND be parent of a verified node
  $nodeParentIds = @($nodes | ForEach-Object { [int]$_.ParentProcessId })
  foreach ($p in $all) {
    if ($p.Name -ine 'cmd.exe') { continue }
    $procId = [int]$p.ProcessId
    if ($nodeParentIds -notcontains $procId) { continue }
    $cmdLine = [string]$p.CommandLine
    if ($normBat -and -not [string]::IsNullOrWhiteSpace($cmdLine)) {
      $escapedBat = [regex]::Escape($normBat)
      if ($cmdLine -match "(?i)(^|[\s`"'])${escapedBat}([\s`"']|$)") {
        [void]$cmds.Add($p)
      }
    }
  }

  # 3. Desktop controller matching: path MUST be readable and strictly under computer-use\
  foreach ($p in $all) {
    if ($p.Name -notin @('controller-admin.exe', 'controller.exe')) { continue }
    $procId = [int]$p.ProcessId
    $exePath = Get-PathNormalized ([string]$p.ExecutablePath)
    if (-not $exePath) {
      # NEVER kill an unreadable-path controller process!
      [void]$unverifiable.Add([pscustomobject]@{
        Role = 'controller'
        ProcessId = $procId
        Name = $p.Name
        Reason = 'Controller ExecutablePath is not readable; refusing to stop'
      })
      continue
    }
    if ($controllerPrefix -and $exePath.StartsWith($controllerPrefix, [StringComparison]::OrdinalIgnoreCase)) {
      [void]$controllers.Add($p)
    }
  }

  return [pscustomobject]@{
    Nodes        = @($nodes)
    Cmds         = @($cmds)
    Controllers  = @($controllers)
    Unverifiable = @($unverifiable)
    Ambiguous    = @($ambiguous)
    PortOwner    = $PortOwnerPid
    CanSafelyStop = ($unverifiable.Count -eq 0 -and $ambiguous.Count -eq 0)
  }
}

function Get-TargetProcesses {
  $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
  $portOwner = $null
  $conn = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue |
    Select-Object -First 1
  if ($conn) { $portOwner = [int]$conn.OwningProcess }
  $state = Read-RuntimeState -PathValue $StatePath
  return Resolve-TargetProcesses -Processes $all -PortOwnerPid $portOwner -RuntimeState $state
}

function Show-Targets {
  param($Targets)
  foreach ($p in $Targets.Nodes) {
    $idLabel = if ($p.InstanceId) { $p.InstanceId } else { '(missing instanceId)' }
    Write-Log "  node service : PID $($p.ProcessId) parent $($p.ParentProcessId) instance=$idLabel exe=$($p.ExecutablePath)"
  }
  if (-not $Targets.Nodes) { Write-Log '  node service : (none verified)' }
  foreach ($p in $Targets.Cmds) {
    Write-Log "  launcher cmd : PID $($p.ProcessId) cmd: $($p.CommandLine)"
  }
  if (-not $Targets.Cmds) { Write-Log '  launcher cmd : (none verified)' }
  foreach ($p in $Targets.Controllers) {
    Write-Log "  controller   : PID $($p.ProcessId) $($p.Name) $($p.ExecutablePath)"
  }
  if (-not $Targets.Controllers) { Write-Log '  controller   : (none verified)' }
  foreach ($u in $Targets.Unverifiable) {
    Write-Log "  UNVERIFIABLE : [$($u.Role)] PID $($u.ProcessId) $($u.Name) - $($u.Reason)"
  }
  foreach ($a in $Targets.Ambiguous) {
    Write-Log "  AMBIGUOUS    : $a"
  }
  Write-Log "  port $Port owner PID: $($Targets.PortOwner)"
}

function Get-RestartMutexName {
  param([string]$LockFilePath)
  $norm = (Get-PathNormalized $LockFilePath).ToLowerInvariant()
  $bytes = [Text.Encoding]::UTF8.GetBytes($norm)
  $sha = [Security.Cryptography.SHA256]::Create()
  try {
    $hash = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').Substring(0, 16)
  } finally {
    $sha.Dispose()
  }
  return "Local\AgentMcpRestart-$hash"
}

function Acquire-RestartLock {
  param(
    [string]$LockFilePath = $LockPath,
    [int]$OwnerPid = $PID,
    [string]$OwnerToken = ([guid]::NewGuid().ToString('N')),
    [scriptblock]$IsProcessAlive = $null
  )
  $dir = Split-Path -Parent $LockFilePath
  if ($dir -and -not (Test-Path -LiteralPath $dir)) {
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
  }

  $mutexName = Get-RestartMutexName -LockFilePath $LockFilePath
  $mutex = [System.Threading.Mutex]::new($false, $mutexName)
  $hasMutex = $false
  try {
    $hasMutex = $mutex.WaitOne(5000)
    if (-not $hasMutex) {
      return [pscustomobject]@{ Acquired = $false; Reason = 'mutex_busy'; LockPid = 0; Token = $null }
    }

    for ($attempt = 0; $attempt -lt 2; $attempt++) {
      try {
        $fs = [IO.File]::Open($LockFilePath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        try {
          $startedUtc = (Get-Process -Id $OwnerPid -ErrorAction SilentlyContinue).StartTime
          $startedIso = if ($startedUtc) { $startedUtc.ToUniversalTime().ToString('o') } else { (Get-Date).ToUniversalTime().ToString('o') }
          $payload = "pid=$OwnerPid`ntoken=$OwnerToken`nstarted=$startedIso`n"
          $bytes = [Text.Encoding]::ASCII.GetBytes($payload)
          $fs.Write($bytes, 0, $bytes.Length)
          $fs.Flush()
        } finally {
          $fs.Dispose()
        }
        return [pscustomobject]@{ Acquired = $true; Reason = 'acquired'; LockPid = $OwnerPid; Token = $OwnerToken }
      } catch [IO.IOException] {
        # Lock file already exists; inspect atomically under mutex.
        $raw = Get-Content -LiteralPath $LockFilePath -Raw -ErrorAction SilentlyContinue
        $lockPid = 0
        $lockStarted = ''
        if ($raw -match 'pid=(\d+)') { $lockPid = [int]$Matches[1] }
        if ($raw -match 'started=([^\r\n]+)') { $lockStarted = $Matches[1].Trim() }

        $alive = $false
        if ($lockPid -gt 0) {
          if ($IsProcessAlive) {
            $alive = [bool](& $IsProcessAlive $lockPid $lockStarted)
          } else {
            $proc = Get-Process -Id $lockPid -ErrorAction SilentlyContinue
            if ($proc) {
              $alive = if ($lockStarted) {
                Test-StartTimeMatches -ProcessStartTime $proc.StartTime -RecordedStartTime $lockStarted
              } else {
                $true
              }
            }
          }
        }

        if ($alive) {
          return [pscustomobject]@{ Acquired = $false; Reason = 'already_locked'; LockPid = $lockPid; Token = $null }
        }

        # Stale lock (owner exited or PID reused). Remove under mutex and retry CreateNew once.
        Remove-Item -LiteralPath $LockFilePath -Force -ErrorAction SilentlyContinue
      }
    }
    return [pscustomobject]@{ Acquired = $false; Reason = 'lock_race'; LockPid = 0; Token = $null }
  } finally {
    if ($hasMutex) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
  }
}

function Release-RestartLock {
  param(
    [string]$LockFilePath = $LockPath,
    [string]$OwnerToken
  )
  if (-not $OwnerToken -or -not (Test-Path -LiteralPath $LockFilePath)) { return }
  $mutexName = Get-RestartMutexName -LockFilePath $LockFilePath
  $mutex = [System.Threading.Mutex]::new($false, $mutexName)
  $hasMutex = $false
  try {
    $hasMutex = $mutex.WaitOne(5000)
    if (-not $hasMutex) { return }
    $raw = Get-Content -LiteralPath $LockFilePath -Raw -ErrorAction SilentlyContinue
    if ($raw -match 'token=([0-9a-fA-F]+)' -and $Matches[1] -eq $OwnerToken) {
      Remove-Item -LiteralPath $LockFilePath -Force -ErrorAction SilentlyContinue
    }
  } finally {
    if ($hasMutex) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
  }
}

function Get-ProbeResult {
  param(
    [string]$Url = $ReadyUrl,
    [int]$TimeoutSec = 3
  )
  try {
    $resp = Invoke-WebRequest -Uri $Url -TimeoutSec $TimeoutSec -UseBasicParsing -ErrorAction Stop
    $body = $null
    try { $body = $resp.Content | ConvertFrom-Json -ErrorAction Stop } catch { $body = $null }
    return [pscustomobject]@{ Reachable = $true; StatusCode = [int]$resp.StatusCode; Body = $body }
  } catch {
    $webResp = $_.Exception.Response
    if ($null -ne $webResp) {
      $code = [int]$webResp.StatusCode
      $body = $null
      try {
        $stream = $webResp.GetResponseStream()
        $reader = [IO.StreamReader]::new($stream)
        $text = $reader.ReadToEnd()
        $reader.Dispose()
        $body = $text | ConvertFrom-Json -ErrorAction Stop
      } catch {
        $body = $null
      }
      return [pscustomobject]@{ Reachable = $true; StatusCode = $code; Body = $body }
    }
    return [pscustomobject]@{ Reachable = $false; StatusCode = 0; Body = $null }
  }
}

function Evaluate-Readiness {
  param(
    $Probe,
    [string]$OldInstanceId = '',
    [string]$ExpectedInstanceId = ''
  )
  if (-not $Probe -or -not $Probe.Reachable) {
    return [pscustomobject]@{ State = 'unreachable'; Ready = $false; Reason = 'Endpoint unreachable'; InstanceId = '' }
  }
  $body = $Probe.Body
  if (-not $body) {
    return [pscustomobject]@{ State = 'invalid'; Ready = $false; Reason = "Non-JSON response (HTTP $($Probe.StatusCode))"; InstanceId = '' }
  }

  $instId = ''
  if ($body.instance -and $body.instance.id) {
    $instId = [string]$body.instance.id
  } elseif ($body.instanceId) {
    $instId = [string]$body.instanceId
  }

  if (-not $instId) {
    return [pscustomobject]@{ State = 'invalid'; Ready = $false; Reason = 'Missing instance.id in readiness response'; InstanceId = '' }
  }

  if ($OldInstanceId -and $instId -eq $OldInstanceId) {
    return [pscustomobject]@{ State = 'old_instance'; Ready = $false; Reason = "Old instance $instId is still responding"; InstanceId = $instId }
  }

  if ($ExpectedInstanceId -and $instId -ne $ExpectedInstanceId) {
    return [pscustomobject]@{ State = 'wrong_instance'; Ready = $false; Reason = "Expected instance $ExpectedInstanceId but got $instId"; InstanceId = $instId }
  }

  if ($body.draining -eq $true -or $body.status -eq 'draining') {
    return [pscustomobject]@{ State = 'draining'; Ready = $false; Reason = 'Target instance is draining'; InstanceId = $instId }
  }

  $failedComponents = New-Object System.Collections.ArrayList
  if ($body.components) {
    foreach ($name in @('http', 'oauth', 'collaboration', 'desktop')) {
      $c = $body.components.$name
      if (-not $c -or $null -eq $c.enabled -or $null -eq $c.ready) {
        return [pscustomobject]@{ State = 'invalid'; Ready = $false; Reason = "Missing readiness component $name"; InstanceId = $instId }
      }
      if ($c.enabled -eq $true -and $c.ready -ne $true) {
        [void]$failedComponents.Add("${name}:$($c.status)")
      }
    }
  }

  if (-not $body.components) { return [pscustomobject]@{ State = 'invalid'; Ready = $false; Reason = 'Missing readiness components'; InstanceId = $instId } }
  if ($Probe.StatusCode -eq 200 -and $body.ready -eq $true -and $failedComponents.Count -eq 0) {
    return [pscustomobject]@{ State = 'ready'; Ready = $true; Reason = 'All enabled components ready'; InstanceId = $instId }
  }

  if ($body.status -eq 'degraded' -or $failedComponents.Count -gt 0) {
    $detail = if ($failedComponents.Count -gt 0) { $failedComponents -join ', ' } else { "HTTP $($Probe.StatusCode)" }
    return [pscustomobject]@{ State = 'degraded'; Ready = $false; Reason = "New instance $instId degraded ($detail)"; InstanceId = $instId }
  }

  return [pscustomobject]@{ State = 'not_ready'; Ready = $false; Reason = "HTTP $($Probe.StatusCode) status=$($body.status)"; InstanceId = $instId }
}

function Wait-Ready {
  param(
    [int]$TimeoutSeconds = 60,
    [string]$OldInstanceId = '',
    [string]$ExpectedInstanceId = ''
  )
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  $lastEval = [pscustomobject]@{ State = 'unreachable'; Ready = $false; Reason = 'Not polled yet'; InstanceId = '' }
  while ((Get-Date) -lt $deadline) {
    $probe = Get-ProbeResult -Url $ReadyUrl -TimeoutSec 3
    $eval = Evaluate-Readiness -Probe $probe -OldInstanceId $OldInstanceId -ExpectedInstanceId $ExpectedInstanceId
    $lastEval = $eval
    if ($eval.State -eq 'ready') {
      $runtime = Read-RuntimeState
      if ($runtime -and $runtime.instanceId -eq $eval.InstanceId -and
          [int]$runtime.pid -eq [int]$probe.Body.instance.pid -and [int]$runtime.port -eq $Port) {
        $verified = Get-TargetProcesses
        if ($verified.CanSafelyStop -and $verified.Nodes.Count -eq 1 -and
            $verified.Nodes[0].InstanceId -eq $eval.InstanceId -and
            [int]$verified.Nodes[0].ProcessId -eq [int]$runtime.pid) { return $eval }
      }
      $lastEval = [pscustomobject]@{ State = 'wrong_instance'; Ready = $false; Reason = 'Readiness does not match verified runtime process'; InstanceId = $eval.InstanceId }
    }
    if ($eval.State -eq 'degraded') {
      # Keep checking briefly in case async desktop controller finishes starting right after HTTP listen.
      Start-Sleep -Seconds 2
      continue
    }
    Start-Sleep -Seconds 2
  }
  return $lastEval
}

function Stop-NodeGracefully {
  param(
    $TargetNode,
    [string]$MarkerDir = $DataDir,
    [int]$TimeoutSeconds = 30
  )
  if (-not $TargetNode -or [string]::IsNullOrWhiteSpace($TargetNode.InstanceId)) {
    return [pscustomobject]@{ Stopped = $false; State = 'missing_instance_id'; Reason = 'Cannot request graceful stop without verified instanceId' }
  }
  $instId = $TargetNode.InstanceId
  $marker = Join-Path $MarkerDir ("muse-stop-" + $instId)
  $statusFile = "${marker}.status.json"
  if (-not (Test-Path -LiteralPath $MarkerDir)) {
    New-Item -ItemType Directory -Path $MarkerDir -Force | Out-Null
  }
  if (Test-Path -LiteralPath $statusFile) {
    Remove-Item -LiteralPath $statusFile -Force -ErrorAction SilentlyContinue
  }
  [IO.File]::WriteAllText($marker, 'stop', [Text.Encoding]::ASCII)

  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  $acknowledged = $false
  while ((Get-Date) -lt $deadline) {
    if (Test-Path -LiteralPath $statusFile) {
      try {
        $st = Get-Content -LiteralPath $statusFile -Raw | ConvertFrom-Json
        if ($st.instanceId -ne $instId -or [int]$st.pid -ne [int]$TargetNode.ProcessId) {
          throw 'Stop status does not identify the target instance'
        }
        if ($st.state -eq 'blocked') {
          return [pscustomobject]@{ Stopped = $false; State = 'blocked'; Reason = [string]$st.reason }
        }
        $acknowledged = ($st.state -eq 'stopped' -and $st.ok -eq $true)
      } catch {
        # Status file may still be finalizing; keep waiting.
      }
    }
    $proc = Get-Process -Id ([int]$TargetNode.ProcessId) -ErrorAction SilentlyContinue
    if (-not $proc) {
      if ($acknowledged) { return [pscustomobject]@{ Stopped = $true; State = 'stopped'; Reason = 'Graceful exit confirmed' } }
      return [pscustomobject]@{ Stopped = $false; State = 'unconfirmed_exit'; Reason = 'Process exited without successful drain acknowledgement; refusing automatic restart.' }
    }
    Start-Sleep -Milliseconds 500
  }

  return [pscustomobject]@{
    Stopped = $false
    State = 'timeout'
    Reason = "Graceful stop timed out after ${TimeoutSeconds}s for PID $($TargetNode.ProcessId); refusing force-kill."
  }
}

if ($LibraryOnly) {
  return
}

# --- Detach: re-launch hidden/independent, return immediately. ---
if ($Detach) {
  $childArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"",
                 '-DelaySeconds', "$DelaySeconds", '-LogFile', "`"$LogFile`"")
  if ($SkipBuild) { $childArgs += '-SkipBuild' }
  if ($DryRun)    { $childArgs += '-DryRun' }
  if ($RepoRootOverride) { $childArgs += @('-RepoRootOverride', "`"$RepoRootOverride`"") }
  if ($HealthHost) { $childArgs += @('-HealthHost', "`"$HealthHost`"") }
  if ($Port -ne 8765) { $childArgs += @('-Port', "$Port") }
  if ($SkipScheduledTask) { $childArgs += '-SkipScheduledTask' }
  $child = Start-Process -FilePath 'powershell.exe' -ArgumentList $childArgs `
             -WindowStyle Hidden -WorkingDirectory $RepoRoot -PassThru
  Write-Host "Restart detached as PID $($child.Id). Log: $LogFile"
  Write-Host "Service will stop in ~$DelaySeconds s and should be back within 30-90 s. Reconnect and check /readyz."
  exit 0
}

Write-Log "Restart-Mcp starting (PID $PID, repo $RepoRoot, ready $ReadyUrl, DryRun=$DryRun, SkipBuild=$SkipBuild)"

if ($DryRun) {
  Write-Log 'DRY RUN: nothing will be locked, stopped, built, or started.'
  Write-Log 'Identified processes:'
  $targets = Get-TargetProcesses
  Show-Targets $targets
  Write-Log "CanSafelyStop: $($targets.CanSafelyStop)"
  Write-Log 'Planned steps:'
  Write-Log "  1. acquire atomic lock $LockPath (OS mutex + CreateNew)"
  Write-Log "  2. wait ${DelaySeconds}s"
  Write-Log '  3. verify target identity strictly; abort on unverifiable/ambiguous targets'
  Write-Log '  4. write local stop marker to drain active requests/jobs; abort if blocked or timed out'
  Write-Log "  5. wait for port $Port to be released (max 30s)"
  if ($SkipBuild) {
    Write-Log '  6. build skipped (-SkipBuild)'
  } else {
    Write-Log '  6. run staged computer-use\build-private.bat with verification & backup'
  }
  Write-Log "  7. Start-ScheduledTask '$TaskName' (no duplicate start if a listener/process exists)"
  Write-Log "  8. poll $ReadyUrl up to ${ReadyTimeoutSeconds}s and verify new instanceId + all enabled components"
  $probe = Get-ProbeResult -Url $ReadyUrl -TimeoutSec 3
  $eval = Evaluate-Readiness -Probe $probe
  Write-Log "Current readiness check: $($eval.State) - $($eval.Reason)"
  exit 0
}

# --- Atomic lock: one restart at a time. ---
$lock = Acquire-RestartLock -LockFilePath $LockPath -OwnerPid $PID
if (-not $lock.Acquired) {
  Write-Log "Another restart is already running ($($lock.Reason), lock PID $($lock.LockPid)). Exiting."
  exit 2
}

$promotedNewBuild = $false
try {
  if ($DelaySeconds -gt 0) {
    Write-Log "Waiting ${DelaySeconds}s before stopping the service..."
    Start-Sleep -Seconds $DelaySeconds
  }

  $oldProbe = Get-ProbeResult -Url $ReadyUrl -TimeoutSec 3
  $oldInstanceId = ''
  if ($oldProbe.Reachable -and $oldProbe.Body) {
    if ($oldProbe.Body.instance -and $oldProbe.Body.instance.id) {
      $oldInstanceId = [string]$oldProbe.Body.instance.id
    } elseif ($oldProbe.Body.instanceId) {
      $oldInstanceId = [string]$oldProbe.Body.instanceId
    }
  }

  $targets = Get-TargetProcesses
  Write-Log 'Target inspection:'
  Show-Targets $targets

  if (-not $targets.CanSafelyStop) {
    Write-Log 'ABORT: target identity could not be safely verified (unverifiable or ambiguous processes found). Nothing was stopped.'
    exit 3
  }

  if ($targets.Nodes.Count -eq 1) {
    $nodeTarget = $targets.Nodes[0]
    if (-not $oldInstanceId -and $nodeTarget.InstanceId) { $oldInstanceId = $nodeTarget.InstanceId }
    Write-Log "Requesting graceful drain-and-stop for node PID $($nodeTarget.ProcessId) (instance $($nodeTarget.InstanceId))..."
    $stopResult = Stop-NodeGracefully -TargetNode $nodeTarget -MarkerDir $DataDir -TimeoutSeconds $StopTimeoutSeconds
    if (-not $stopResult.Stopped) {
      Write-Log "ABORT: graceful stop did not complete ($($stopResult.State)): $($stopResult.Reason)"
      exit 4
    }
    Write-Log "Node PID $($nodeTarget.ProcessId) stopped gracefully."
  } else {
    Write-Log 'No verified node service currently running.'
  }

  # Wait for port release before starting anything new.
  $portDeadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $portDeadline) {
    $still = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
    if (-not $still) { break }
    Start-Sleep -Seconds 1
  }
  $still = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
  if ($still) {
    Write-Log "ABORT: port $Port still held by PID $($still[0].OwningProcess) after 30s. Not starting a second instance."
    exit 5
  }
  Write-Log "Port $Port released."

  # Build controller into staging, verify, backup, and promote (unless -SkipBuild).
  if ($SkipBuild) {
    Write-Log 'Build skipped (-SkipBuild).'
  } else {
    Write-Log 'Rebuilding desktop controller via staged computer-use\build-private.bat...'
    $buildOut = & cmd.exe /c "`"$BuildBat`"" 2>&1
    $buildCode = $LASTEXITCODE
    foreach ($line in $buildOut) { Write-Log "  build: $line" }
    if ($buildCode -ne 0) {
      Write-Log "WARNING: controller build failed (exit $buildCode). Previous controller binary remains intact."
    } else {
      $promotedNewBuild = $true
      Write-Log 'Controller staged build, verification, and promotion OK.'
    }
  }

  # Start service via scheduled task (no duplicate fallback if listener/process exists).
  $started = $false
  if (-not $SkipScheduledTask) {
    Write-Log "Starting scheduled task '$TaskName'..."
    try {
      Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop
      $started = $true
    } catch {
      Write-Log "WARNING: Start-ScheduledTask failed: $($_.Exception.Message)"
    }
  }

  if (-not $started) {
    $existingListener = Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue
    if ($existingListener) {
      Write-Log "ABORT: scheduled task did not start, but port $Port is already listening (PID $($existingListener[0].OwningProcess)). Not launching duplicate."
      exit 5
    }
    Write-Log 'Scheduled task unavailable; falling back to direct Start-Muse-Desktop.bat launch.'
    try {
      Start-Process -FilePath 'cmd.exe' -ArgumentList @('/c', "`"$BatPath`"") `
        -WorkingDirectory $RepoRoot -WindowStyle Minimized
      $started = $true
      Write-Log 'Direct launch issued.'
    } catch {
      Write-Log "ERROR: direct launch failed: $($_.Exception.Message)"
    }
  }

  $eval = Wait-Ready -TimeoutSeconds $ReadyTimeoutSeconds -OldInstanceId $oldInstanceId
  if ($eval.State -eq 'ready') {
    Write-Log "SUCCESS: new instance $($eval.InstanceId) is fully ready ($($eval.Reason))."
    exit 0
  }

  if ($eval.State -eq 'degraded') {
    Write-Log "PARTIAL/DEGRADED: $($eval.Reason). Not launching a duplicate instance."
    exit 6
  }

  if ($eval.State -in @('old_instance','wrong_instance')) {
    Write-Log "FAILURE: $($eval.Reason). Refusing to report success, alter controller files, or launch a duplicate."
    exit 7
  }

  # New version failed to become healthy: rollback controller if we promoted a new build.
  if ($promotedNewBuild) {
    Write-Log 'New service failed readiness; attempting controller rollback via build-private.bat --rollback...'
    $rbOut = & cmd.exe /c "`"$BuildBat`" --rollback" 2>&1
    $rbCode = $LASTEXITCODE
    foreach ($line in $rbOut) { Write-Log "  rollback: $line" }
    Write-Log "Controller rollback exit code: $rbCode"
  }

  Write-Log "FAILURE: $ReadyUrl did not reach ready state ($($eval.State): $($eval.Reason))."
  exit 1
}
finally {
  Release-RestartLock -LockFilePath $LockPath -OwnerToken $lock.Token
  Write-Log 'Restart-Mcp finished; lock released.'
}
