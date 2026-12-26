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
  [ValidateRange(0, 3600)]
  [int]$DelaySeconds = 5,
  [switch]$SkipBuild,
  [switch]$DryRun,
  # Internal: set by -Detach so parent and child share one log file.
  [string]$LogFile = '',
  # Optional overrides for isolated testing (defaults match production).
  [string]$RepoRootOverride = '',
  [ValidatePattern('^$|^[A-Za-z0-9._-]+$')]
  [string]$HealthHost = '',
  [ValidateRange(1, 65535)]
  [int]$Port = 8765,
  [ValidateRange(1, 3600)]
  [int]$StopTimeoutSeconds = 30,
  [ValidateRange(1, 3600)]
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
# Never fall back to a hardcoded address: if the launcher cannot be parsed
# and no -HealthHost override was given, the main flow aborts before
# touching anything instead of probing (or stopping) the wrong endpoint.
function Resolve-TrialHost {
  param(
    [string]$HealthHostOverride = '',
    [string]$LauncherBatPath = ''
  )
  if ($HealthHostOverride) { return $HealthHostOverride }
  if ($LauncherBatPath -and (Test-Path -LiteralPath $LauncherBatPath)) {
    $m = Select-String -Path $LauncherBatPath -Pattern '--trial-host=([A-Za-z0-9._-]+)' | Select-Object -First 1
    if ($m) { return $m.Matches[0].Groups[1].Value }
  }
  return ''
}
$TrialHost = Resolve-TrialHost -HealthHostOverride $HealthHost -LauncherBatPath $BatPath
$BaseUrl   = "http://${TrialHost}:${Port}"
$HealthUrl = "${BaseUrl}/healthz"
$ReadyUrl  = "${BaseUrl}/readyz"

if (-not $LogFile) {
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $LogFile = Join-Path $LogDir "restart-$stamp.log"
}

function Ensure-LogParent {
  param([string]$PathValue = $LogFile)
  if (-not $PathValue) { return }
  $parent = Split-Path -Parent $PathValue
  if ($parent -and -not (Test-Path -LiteralPath $parent)) {
    New-Item -ItemType Directory -Path $parent -Force | Out-Null
  }
}

function Write-Log {
  param([string]$Message)
  $line = "[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $Message
  Write-Host $line
  if (-not $DryRun -and -not $LibraryOnly) {
    Ensure-LogParent -PathValue $LogFile
    Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8
  }
}

function Test-IsElevated {
  try {
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  } catch {
    return $false
  }
}

# Arguments forwarded to the detached child. Every behaviour-affecting
# parameter must be listed here; dropping one silently changes the
# detached run's semantics (timeouts included).
function Get-DetachChildArguments {
  param(
    [string]$ScriptPath = $PSCommandPath,
    [int]$Delay = $DelaySeconds,
    [string]$Log = $LogFile,
    [bool]$SkipBuildFlag = [bool]$SkipBuild,
    [bool]$DryRunFlag = [bool]$DryRun,
    [string]$RepoOverride = $RepoRootOverride,
    [string]$HostOverride = $HealthHost,
    [int]$PortValue = $Port,
    [int]$StopTimeout = $StopTimeoutSeconds,
    [int]$ReadyTimeout = $ReadyTimeoutSeconds,
    [bool]$SkipTaskFlag = [bool]$SkipScheduledTask
  )
  $childArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$ScriptPath`"",
                 '-DelaySeconds', "$Delay", '-LogFile', "`"$Log`"",
                 '-Port', "$PortValue",
                 '-StopTimeoutSeconds', "$StopTimeout",
                 '-ReadyTimeoutSeconds', "$ReadyTimeout")
  if ($SkipBuildFlag) { $childArgs += '-SkipBuild' }
  if ($DryRunFlag)    { $childArgs += '-DryRun' }
  if ($RepoOverride)  { $childArgs += @('-RepoRootOverride', "`"$RepoOverride`"") }
  if ($HostOverride)  { $childArgs += @('-HealthHost', "`"$HostOverride`"") }
  if ($SkipTaskFlag)  { $childArgs += '-SkipScheduledTask' }
  return $childArgs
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
    [array]$PortOwnerPids = @(),
    [string]$ExpectedRepoRoot = $RepoRoot,
    [string]$ExpectedEntryPath = $EntryPath,
    [string]$ExpectedBatPath = $BatPath,
    [string]$ExpectedControllerDir = (Join-Path $RepoRoot 'computer-use'),
    $RuntimeState = $null
  )

  $all = @($Processes | Where-Object { $null -ne $_ })
  # All relevant listeners on the service address, not just the first one.
  $ownerPidSet = @{}
  if ($null -ne $PortOwnerPid) { $ownerPidSet[[int]$PortOwnerPid] = $true }
  foreach ($ownerPid in @($PortOwnerPids)) {
    if ($null -ne $ownerPid) { $ownerPidSet[[int]$ownerPid] = $true }
  }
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
    $isPortOwner = $ownerPidSet.ContainsKey($procId)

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

  # Every relevant port owner that is not the verified node target blocks
  # a safe stop: a second listener (another process, another instance, or
  # a PID missing from the process snapshot) must never be ignored.
  foreach ($ownerPid in @($ownerPidSet.Keys)) {
    if ($nodes | Where-Object { $_.ProcessId -eq [int]$ownerPid }) { continue }
    $already = $unverifiable | Where-Object { $_.ProcessId -eq [int]$ownerPid }
    if ($already) { continue }
    $ownerProc = $byId[[int]$ownerPid]
    $ownerName = if ($ownerProc) { $ownerProc.Name } else { '(unknown)' }
    [void]$unverifiable.Add([pscustomobject]@{
      Role = 'port-owner'
      ProcessId = [int]$ownerPid
      Name = $ownerName
      Reason = "Port owner PID $ownerPid ($ownerName) is not a verified instance of this repo"
    })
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
      [void]$controllers.Add([pscustomobject]@{
        ProcessId = $procId
        ParentProcessId = [int]$p.ParentProcessId
        Name = $p.Name
        ExecutablePath = $exePath
        CommandLine = [string]$p.CommandLine
        CreationDate = $p.CreationDate
      })
    }
  }

  return [pscustomobject]@{
    Nodes        = @($nodes)
    Cmds         = @($cmds)
    Controllers  = @($controllers)
    Unverifiable = @($unverifiable)
    Ambiguous    = @($ambiguous)
    PortOwner    = $PortOwnerPid
    PortOwners   = @($ownerPidSet.Keys)
    CanSafelyStop = ($unverifiable.Count -eq 0 -and $ambiguous.Count -eq 0)
  }
}

# Enumerate ALL listeners on the port and split them by address. Only
# listeners on the service address (or a wildcard bind that covers it)
# can be / block this service; a listener on some other specific address
# coexists with our bind and must neither be stopped nor abort the run.
function Resolve-PortListeners {
  param(
    [array]$Listeners,
    [string]$ServiceAddress = $TrialHost
  )
  $relevant = New-Object System.Collections.ArrayList
  $unrelated = New-Object System.Collections.ArrayList
  foreach ($conn in @($Listeners | Where-Object { $null -ne $_ })) {
    $addr = [string]$conn.LocalAddress
    $isWildcard = ($addr -eq '0.0.0.0' -or $addr -eq '::' -or $addr -eq '*')
    if ($isWildcard -or ($ServiceAddress -and $addr -ieq $ServiceAddress)) {
      [void]$relevant.Add($conn)
    } else {
      [void]$unrelated.Add($conn)
    }
  }
  $ownerPids = @($relevant | ForEach-Object { [int]$_.OwningProcess } | Select-Object -Unique)
  return [pscustomobject]@{
    Relevant = @($relevant)
    Unrelated = @($unrelated)
    OwnerPids = $ownerPids
  }
}

function Get-PortListeners {
  param(
    [int]$PortValue = $Port,
    [string]$ServiceAddress = $TrialHost
  )
  $conns = @(Get-NetTCPConnection -State Listen -LocalPort $PortValue -ErrorAction SilentlyContinue)
  return Resolve-PortListeners -Listeners $conns -ServiceAddress $ServiceAddress
}

function Get-TargetProcesses {
  $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
  $listeners = Get-PortListeners
  $portOwner = if ($listeners.OwnerPids.Count -gt 0) { [int]$listeners.OwnerPids[0] } else { $null }
  $state = Read-RuntimeState -PathValue $StatePath
  $targets = Resolve-TargetProcesses -Processes $all -PortOwnerPid $portOwner -PortOwnerPids $listeners.OwnerPids -RuntimeState $state
  $targets | Add-Member -NotePropertyName Listeners -NotePropertyValue $listeners -Force
  return $targets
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
  Write-Log "  port $Port owner PID(s) on service address: $(@($Targets.PortOwners) -join ', ')"
  if ($Targets.Listeners -and $Targets.Listeners.Unrelated.Count -gt 0) {
    foreach ($conn in $Targets.Listeners.Unrelated) {
      Write-Log "  unrelated listener ignored: $($conn.LocalAddress):$Port PID $($conn.OwningProcess)"
    }
  }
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
  # Global\ so the mutex is shared across logon sessions (a Local\ mutex
  # only serializes within one session, letting a second session race the
  # stale-lock cleanup below).
  return "Global\AgentMcpRestart-$hash"
}

# WaitOne that treats an abandoned mutex as acquired: if the previous
# owner died holding it, .NET throws AbandonedMutexException but DOES
# grant ownership to the waiter. Returns $true when ownership is held.
function Wait-RestartMutex {
  param(
    [System.Threading.Mutex]$Mutex,
    [int]$TimeoutMs = 5000
  )
  try {
    return [bool]$Mutex.WaitOne($TimeoutMs)
  } catch [System.Threading.AbandonedMutexException] {
    return $true
  }
}

function New-RestartMutex {
  param([string]$MutexName)
  try {
    return [System.Threading.Mutex]::new($false, $MutexName)
  } catch [System.UnauthorizedAccessException] {
    # No SeCreateGlobalPrivilege in this context: fall back to the
    # session-local name. The CreateNew lock file plus the token
    # recheck before stale deletion still guard the cross-session race.
    return [System.Threading.Mutex]::new($false, ($MutexName -replace '^Global\\', 'Local\\'))
  }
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
  $mutex = New-RestartMutex -MutexName $mutexName
  $hasMutex = $false
  try {
    $hasMutex = Wait-RestartMutex -Mutex $mutex -TimeoutMs 5000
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

        # Stale lock (owner exited or PID reused). Re-read and compare
        # the exact payload before deleting: if another session replaced
        # the lock after our first read, its lock must not be deleted.
        $rawNow = Get-Content -LiteralPath $LockFilePath -Raw -ErrorAction SilentlyContinue
        if ($rawNow -ne $raw) {
          return [pscustomobject]@{ Acquired = $false; Reason = 'lock_replaced'; LockPid = $lockPid; Token = $null }
        }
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
  $mutex = New-RestartMutex -MutexName $mutexName
  $hasMutex = $false
  try {
    $hasMutex = Wait-RestartMutex -Mutex $mutex -TimeoutMs 5000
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
    [string]$ExpectedInstanceId = '',
    # When set, the responding instance must have started at/after this
    # moment (small tolerance for clock/rounding). This is what stops an
    # old instance whose ID was never captured from being reported as
    # the newly launched one.
    $StartedAfter = $null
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

  if ($null -ne $StartedAfter) {
    $startedRaw = $null
    if ($body.instance -and $body.instance.startedAt) { $startedRaw = $body.instance.startedAt }
    elseif ($body.startedAt) { $startedRaw = $body.startedAt }
    $startedTicks = ConvertTo-UtcTicks $startedRaw
    $afterTicks = ConvertTo-UtcTicks $StartedAfter
    if ($null -eq $startedTicks -or $null -eq $afterTicks) {
      return [pscustomobject]@{ State = 'wrong_instance'; Ready = $false; Reason = 'Readiness response has no verifiable startedAt for freshness check'; InstanceId = $instId }
    }
    $toleranceTicks = 5 * [TimeSpan]::TicksPerSecond
    if ($startedTicks -lt ($afterTicks - $toleranceTicks)) {
      return [pscustomobject]@{ State = 'wrong_instance'; Ready = $false; Reason = "Instance $instId started before this restart launch (stale/old instance)"; InstanceId = $instId }
    }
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
    [string]$ExpectedInstanceId = '',
    $StartedAfter = $null,
    # Injection points for fixture tests; production defaults probe the
    # real endpoint / runtime file / process table.
    [scriptblock]$ProbeProvider = $null,
    [scriptblock]$RuntimeProvider = $null,
    [scriptblock]$TargetsProvider = $null,
    [int]$PollIntervalMs = 2000
  )
  $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
  $lastEval = [pscustomobject]@{ State = 'unreachable'; Ready = $false; Reason = 'Not polled yet'; InstanceId = '' }
  while ($true) {
    $probe = if ($ProbeProvider) { & $ProbeProvider } else { Get-ProbeResult -Url $ReadyUrl -TimeoutSec 3 }
    $eval = Evaluate-Readiness -Probe $probe -OldInstanceId $OldInstanceId -ExpectedInstanceId $ExpectedInstanceId -StartedAfter $StartedAfter
    $lastEval = $eval
    if ($eval.State -eq 'ready') {
      $runtime = if ($RuntimeProvider) { & $RuntimeProvider } else { Read-RuntimeState }
      if ($runtime -and $runtime.instanceId -eq $eval.InstanceId -and
          [int]$runtime.pid -eq [int]$probe.Body.instance.pid -and [int]$runtime.port -eq $Port) {
        $verified = if ($TargetsProvider) { & $TargetsProvider } else { Get-TargetProcesses }
        if ($verified.CanSafelyStop -and $verified.Nodes.Count -eq 1 -and
            $verified.Nodes[0].InstanceId -eq $eval.InstanceId -and
            [int]$verified.Nodes[0].ProcessId -eq [int]$runtime.pid) { return $eval }
      }
      $lastEval = [pscustomobject]@{ State = 'wrong_instance'; Ready = $false; Reason = 'Readiness does not match verified runtime process'; InstanceId = $eval.InstanceId }
    }
    if ((Get-Date) -ge $deadline) { break }
    # Degraded may just be the async desktop controller still starting;
    # every non-ready state keeps polling until the deadline.
    Start-Sleep -Milliseconds $PollIntervalMs
  }
  return $lastEval
}

function Remove-StopMarker {
  param([string]$MarkerPath)
  # A leftover marker would make the (still running) node stop itself
  # later with nobody to relaunch it, so blocked/timeout paths must
  # always clear the marker we wrote.
  if ($MarkerPath -and (Test-Path -LiteralPath $MarkerPath)) {
    Remove-Item -LiteralPath $MarkerPath -Force -ErrorAction SilentlyContinue
  }
}

function Stop-NodeGracefully {
  param(
    $TargetNode,
    [string]$MarkerDir = $DataDir,
    [int]$TimeoutSeconds = 30,
    [scriptblock]$GetProcessById = $null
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
  while ($true) {
    if (Test-Path -LiteralPath $statusFile) {
      try {
        $st = Get-Content -LiteralPath $statusFile -Raw | ConvertFrom-Json
        if ($st.instanceId -ne $instId -or [int]$st.pid -ne [int]$TargetNode.ProcessId) {
          throw 'Stop status does not identify the target instance'
        }
        if ($st.state -eq 'blocked') {
          Remove-StopMarker -MarkerPath $marker
          return [pscustomobject]@{ Stopped = $false; State = 'blocked'; Reason = [string]$st.reason }
        }
        $acknowledged = ($st.state -eq 'stopped' -and $st.ok -eq $true)
      } catch {
        # Status file may still be finalizing; keep waiting.
      }
    }
    $proc = if ($GetProcessById) { & $GetProcessById ([int]$TargetNode.ProcessId) } else { Get-Process -Id ([int]$TargetNode.ProcessId) -ErrorAction SilentlyContinue }
    $exited = $false
    if (-not $proc) {
      $exited = $true
    } elseif ($TargetNode.CreationDate -and $proc.StartTime) {
      # PID present but a different start time means the target exited
      # and the PID was reused by an unrelated process: never wait on
      # (or kill) that process.
      if (-not (Test-StartTimeMatches -ProcessStartTime $proc.StartTime -RecordedStartTime $TargetNode.CreationDate)) {
        $exited = $true
      }
    }
    if ($exited) {
      Remove-StopMarker -MarkerPath $marker
      if ($acknowledged) { return [pscustomobject]@{ Stopped = $true; State = 'stopped'; Reason = 'Graceful exit confirmed' } }
      return [pscustomobject]@{ Stopped = $false; State = 'unconfirmed_exit'; Reason = 'Process exited without successful drain acknowledgement; refusing automatic restart.' }
    }
    if ((Get-Date) -ge $deadline) { break }
    Start-Sleep -Milliseconds 500
  }

  Remove-StopMarker -MarkerPath $marker
  return [pscustomobject]@{
    Stopped = $false
    State = 'timeout'
    Reason = "Graceful stop timed out after ${TimeoutSeconds}s for PID $($TargetNode.ProcessId); marker removed, refusing force-kill."
  }
}

# Stop verified desktop controllers (exact path under computer-use\)
# after the node service is down, so the staged build can promote over
# the exe. Identity is rechecked by PID + StartTime immediately before
# stopping; a reused PID or a readable path outside computer-use\ is
# never stopped.
function Stop-VerifiedControllers {
  param(
    [array]$Controllers = @(),
    [int]$TimeoutSeconds = 15,
    [string]$ExpectedControllerDir = (Join-Path $RepoRoot 'computer-use'),
    [scriptblock]$GetProcessById = $null,
    [scriptblock]$StopProcessById = $null
  )
  $prefix = Get-NormalizedDirPrefix $ExpectedControllerDir
  $remaining = New-Object System.Collections.ArrayList
  $stopped = New-Object System.Collections.ArrayList
  foreach ($ctrl in @($Controllers | Where-Object { $null -ne $_ })) {
    $procId = [int]$ctrl.ProcessId
    $proc = if ($GetProcessById) { & $GetProcessById $procId } else { Get-Process -Id $procId -ErrorAction SilentlyContinue }
    if (-not $proc) { [void]$stopped.Add($procId); continue }
    if ($ctrl.CreationDate -and $proc.StartTime -and
        -not (Test-StartTimeMatches -ProcessStartTime $proc.StartTime -RecordedStartTime $ctrl.CreationDate)) {
      # PID reused by an unrelated process; the controller is gone.
      [void]$stopped.Add($procId); continue
    }
    $livePath = ''
    try { $livePath = [string]$proc.Path } catch { $livePath = '' }
    if ($livePath) {
      $normLive = Get-PathNormalized $livePath
      if (-not $prefix -or -not $normLive -or -not $normLive.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) {
        [void]$remaining.Add([pscustomobject]@{ ProcessId = $procId; Reason = "live path '$livePath' is outside computer-use; refusing to stop" })
        continue
      }
    }
    try {
      if ($StopProcessById) { & $StopProcessById $procId } else { Stop-Process -Id $procId -Force -ErrorAction Stop }
    } catch {
      [void]$remaining.Add([pscustomobject]@{ ProcessId = $procId; Reason = "stop failed: $($_.Exception.Message)" })
      continue
    }
    $deadline = (Get-Date).AddSeconds($TimeoutSeconds)
    $gone = $false
    while ($true) {
      $after = if ($GetProcessById) { & $GetProcessById $procId } else { Get-Process -Id $procId -ErrorAction SilentlyContinue }
      if (-not $after) { $gone = $true; break }
      if ($ctrl.CreationDate -and $after.StartTime -and
          -not (Test-StartTimeMatches -ProcessStartTime $after.StartTime -RecordedStartTime $ctrl.CreationDate)) {
        $gone = $true; break
      }
      if ((Get-Date) -ge $deadline) { break }
      Start-Sleep -Milliseconds 250
    }
    if ($gone) { [void]$stopped.Add($procId) }
    else { [void]$remaining.Add([pscustomobject]@{ ProcessId = $procId; Reason = 'controller still running after stop request' }) }
  }
  return [pscustomobject]@{
    Stopped = ($remaining.Count -eq 0)
    StoppedPids = @($stopped)
    Remaining = @($remaining)
  }
}

# Start the service once (scheduled task, else direct launcher) without
# ever launching a duplicate over an existing relevant listener.
function Start-ServiceInstance {
  param(
    [scriptblock]$StartTaskAction = $null,
    [scriptblock]$StartDirectAction = $null,
    [scriptblock]$ListenersProvider = $null
  )
  if (-not $SkipScheduledTask) {
    Write-Log "Starting scheduled task '$TaskName'..."
    try {
      if ($StartTaskAction) { & $StartTaskAction } else { Start-ScheduledTask -TaskName $TaskName -ErrorAction Stop }
      return [pscustomobject]@{ Started = $true; Method = 'scheduled_task'; Reason = '' }
    } catch {
      Write-Log "WARNING: Start-ScheduledTask failed: $($_.Exception.Message)"
    }
  }
  $listeners = if ($ListenersProvider) { & $ListenersProvider } else { Get-PortListeners }
  if ($listeners.OwnerPids.Count -gt 0) {
    return [pscustomobject]@{ Started = $false; Method = 'none'; Reason = "port $Port already listening on service address (PID(s) $($listeners.OwnerPids -join ', ')); not launching duplicate" }
  }
  Write-Log 'Scheduled task unavailable; falling back to direct Start-Muse-Desktop.bat launch.'
  try {
    if ($StartDirectAction) { & $StartDirectAction }
    else {
      Start-Process -FilePath 'cmd.exe' -ArgumentList @('/c', "`"$BatPath`"") `
        -WorkingDirectory $RepoRoot -WindowStyle Minimized
    }
    Write-Log 'Direct launch issued.'
    return [pscustomobject]@{ Started = $true; Method = 'direct'; Reason = '' }
  } catch {
    return [pscustomobject]@{ Started = $false; Method = 'none'; Reason = "direct launch failed: $($_.Exception.Message)" }
  }
}

# Roll back a promoted controller build after the new instance failed
# readiness: stop the failed verified instance, restore the previous
# binary, start the service again, and verify readiness of the
# recovered instance. Every step is injectable for fixture tests.
function Invoke-ControllerRollbackRecovery {
  param(
    [string]$FailedInstanceId = '',
    [string]$OldInstanceId = '',
    [scriptblock]$StopFailedAction = $null,
    [scriptblock]$RollbackAction = $null,
    [scriptblock]$StartAction = $null,
    [scriptblock]$WaitReadyAction = $null
  )
  $steps = New-Object System.Collections.ArrayList
  if ($StopFailedAction) {
    $stopRes = & $StopFailedAction
    [void]$steps.Add("stop_failed:$($stopRes.State)")
    if (-not $stopRes.Stopped -and $stopRes.State -notin @('already_gone', 'not_verified')) {
      return [pscustomobject]@{ State = 'rollback_failed'; Recovered = $false; Reason = "could not stop failed instance: $($stopRes.Reason)"; Steps = @($steps) }
    }
  }
  $rbCode = if ($RollbackAction) { [int](& $RollbackAction) } else {
    $rbOut = & cmd.exe /c "`"$BuildBat`" --rollback" 2>&1
    foreach ($line in $rbOut) { Write-Log "  rollback: $line" }
    [int]$LASTEXITCODE
  }
  [void]$steps.Add("rollback_exit:$rbCode")
  if ($rbCode -ne 0) {
    return [pscustomobject]@{ State = 'rollback_failed'; Recovered = $false; Reason = "controller rollback failed (exit $rbCode)"; Steps = @($steps) }
  }
  $launchAt = Get-Date
  $startRes = if ($StartAction) { & $StartAction } else { Start-ServiceInstance }
  [void]$steps.Add("start:$($startRes.Method)")
  if (-not $startRes.Started) {
    return [pscustomobject]@{ State = 'rollback_failed'; Recovered = $false; Reason = "service did not restart after rollback: $($startRes.Reason)"; Steps = @($steps) }
  }
  $eval = if ($WaitReadyAction) { & $WaitReadyAction $launchAt } else {
    Wait-Ready -TimeoutSeconds $ReadyTimeoutSeconds -OldInstanceId $FailedInstanceId -StartedAfter $launchAt
  }
  [void]$steps.Add("wait_ready:$($eval.State)")
  if ($eval.State -eq 'ready') {
    return [pscustomobject]@{ State = 'recovered'; Recovered = $true; Reason = "service recovered on instance $($eval.InstanceId) after controller rollback"; InstanceId = $eval.InstanceId; Steps = @($steps) }
  }
  return [pscustomobject]@{ State = 'rollback_failed'; Recovered = $false; Reason = "service not ready after rollback ($($eval.State): $($eval.Reason))"; Steps = @($steps) }
}

if ($LibraryOnly) {
  return
}

# --- Preconditions: elevation + resolvable health host. ---
# Checked before detaching/locking/stopping so a misconfigured run
# fails loudly and touches nothing.
$elevated = Test-IsElevated
if (-not $DryRun) {
  if (-not $TrialHost) {
    Write-Log "ABORT: could not resolve trial host from $BatPath and no -HealthHost given; refusing to guess an endpoint. Nothing was stopped."
    exit 9
  }
  if (-not $elevated -and $SkipScheduledTask) {
    # Direct launch cannot start the requireAdministrator controller
    # without elevation; fail loudly before touching anything.
    Write-Log 'ABORT: not elevated and -SkipScheduledTask set: direct launch cannot start the admin controller. Re-run elevated or allow the scheduled task. Nothing was stopped.'
    exit 9
  }
  if (-not $elevated) {
    # The normal AI trigger runs unelevated by design: the scheduled
    # task starts the service at highest privilege without UAC. Say so
    # explicitly; controller stop/promotion may fail and will then be
    # reported as build_failed/controller_residual, never SUCCESS.
    Write-Log 'WARNING: not elevated. Service start relies on the scheduled task (highest privilege); stopping the admin controller or promoting the build may fail and will be reported as a partial failure, not success.'
  }
}

# --- Detach: re-launch hidden/independent, return immediately. ---
if ($Detach) {
  $childArgs = Get-DetachChildArguments
  $child = Start-Process -FilePath 'powershell.exe' -ArgumentList $childArgs `
             -WindowStyle Hidden -WorkingDirectory $RepoRoot -PassThru
  Write-Host "Restart detached as PID $($child.Id). Log: $LogFile"
  Write-Host "Service will stop in ~$DelaySeconds s and should be back within 30-90 s. Reconnect and check /readyz."
  exit 0
}

Write-Log "Restart-Mcp starting (PID $PID, repo $RepoRoot, ready $ReadyUrl, DryRun=$DryRun, SkipBuild=$SkipBuild, elevated=$elevated)"

if ($DryRun) {
  Write-Log 'DRY RUN: nothing will be locked, stopped, built, or started.'
  if (-not $TrialHost) { Write-Log 'WARNING: trial host could not be resolved from launcher; a real run would abort (exit 9).' }
  if (-not $elevated) { Write-Log 'WARNING: not elevated; a real run relies on the scheduled task for service start and reports controller/build failures as partial (direct-launch mode would abort, exit 9).' }
  Write-Log 'Identified processes:'
  $targets = Get-TargetProcesses
  Show-Targets $targets
  Write-Log "CanSafelyStop: $($targets.CanSafelyStop)"
  Write-Log 'Planned steps:'
  Write-Log "  1. acquire atomic lock $LockPath (Global OS mutex + CreateNew, abandoned-mutex safe)"
  Write-Log "  2. wait ${DelaySeconds}s"
  Write-Log '  3. verify target identity strictly (PID+StartTime+instanceId); abort on unverifiable/ambiguous targets or extra relevant port listeners'
  Write-Log '  4. write local stop marker to drain active requests/jobs; abort if blocked or timed out (marker removed on blocked/timeout)'
  Write-Log '  5. stop verified desktop controllers (PID+StartTime rechecked) so promotion cannot be blocked by a residual exe lock'
  Write-Log "  6. wait for port $Port on the service address to be released (max 30s; unrelated-address listeners ignored)"
  if ($SkipBuild) {
    Write-Log '  7. build skipped (-SkipBuild)'
  } else {
    Write-Log '  7. run staged computer-use\build-private.bat with verification & backup; build/promotion failure is reported as failure (exit 8), never SUCCESS'
  }
  Write-Log "  8. Start-ScheduledTask '$TaskName' (no duplicate start if a relevant listener/process exists)"
  Write-Log "  9. poll $ReadyUrl up to ${ReadyTimeoutSeconds}s; require a new instanceId or startedAt at/after launch plus all enabled components"
  Write-Log ' 10. on readiness failure after promoting a new build: stop failed instance, roll back controller, restart service, re-verify readiness'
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
$buildFailed = $false
$buildExitCode = 0
$controllerResidual = @()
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

  # Stop verified controllers now that the node (their parent/manager)
  # is down; a residual controller would lock the exe and silently
  # turn promotion into a no-op.
  if ($targets.Controllers.Count -gt 0) {
    Write-Log "Stopping verified desktop controller(s): $(@($targets.Controllers | ForEach-Object { $_.ProcessId }) -join ', ')..."
    $ctrlResult = Stop-VerifiedControllers -Controllers $targets.Controllers
    foreach ($pidStopped in $ctrlResult.StoppedPids) { Write-Log "  controller PID $pidStopped stopped/gone." }
    $controllerResidual = @($ctrlResult.Remaining)
    foreach ($rem in $controllerResidual) {
      Write-Log "  WARNING: controller PID $($rem.ProcessId) residual: $($rem.Reason)"
    }
  }

  # Wait for the service-address port release before starting anything.
  $portDeadline = (Get-Date).AddSeconds(30)
  $listeners = Get-PortListeners
  while ($listeners.OwnerPids.Count -gt 0 -and (Get-Date) -lt $portDeadline) {
    Start-Sleep -Seconds 1
    $listeners = Get-PortListeners
  }
  if ($listeners.OwnerPids.Count -gt 0) {
    Write-Log "ABORT: port $Port on $TrialHost still held by PID(s) $($listeners.OwnerPids -join ', ') after 30s. Not starting a second instance."
    exit 5
  }
  Write-Log "Port $Port on $TrialHost released."

  # Build controller into staging, verify, backup, and promote (unless -SkipBuild).
  if ($SkipBuild) {
    Write-Log 'Build skipped (-SkipBuild).'
  } else {
    Write-Log 'Rebuilding desktop controller via staged computer-use\build-private.bat...'
    $buildOut = & cmd.exe /c "`"$BuildBat`"" 2>&1
    $buildExitCode = $LASTEXITCODE
    foreach ($line in $buildOut) { Write-Log "  build: $line" }
    if ($buildExitCode -ne 0) {
      # Never mask this as success: the service is still restarted on
      # the previous binary for availability, but the run reports
      # build_failed with a nonzero exit even if readiness passes.
      $buildFailed = $true
      Write-Log "ERROR: controller build/promotion failed (exit $buildExitCode). Previous controller binary remains in place; service will restart on it and this run will report build_failed."
    } else {
      $promotedNewBuild = $true
      Write-Log 'Controller staged build, verification, and promotion OK.'
    }
  }

  $launchAt = Get-Date
  $startRes = Start-ServiceInstance
  if (-not $startRes.Started) {
    Write-Log "ABORT: $($startRes.Reason)"
    exit 5
  }

  $eval = Wait-Ready -TimeoutSeconds $ReadyTimeoutSeconds -OldInstanceId $oldInstanceId -StartedAfter $launchAt
  if ($eval.State -eq 'ready') {
    if ($buildFailed) {
      Write-Log "PARTIAL/build_failed: new instance $($eval.InstanceId) is ready on the PREVIOUS controller binary, but build/promotion failed (exit $buildExitCode). Not a successful restart."
      exit 8
    }
    if ($controllerResidual.Count -gt 0) {
      Write-Log "PARTIAL/controller_residual: new instance $($eval.InstanceId) is ready, but old controller(s) remained: $(@($controllerResidual | ForEach-Object { $_.ProcessId }) -join ', ')."
      exit 10
    }
    Write-Log "SUCCESS: new instance $($eval.InstanceId) is fully ready ($($eval.Reason))."
    exit 0
  }

  # Readiness failed. If we promoted a new controller build, roll it
  # back and recover the service instead of just swapping the exe
  # under a failed/degraded/wrong instance.
  if ($promotedNewBuild) {
    Write-Log "New instance failed readiness ($($eval.State): $($eval.Reason)); rolling back controller and recovering service..."
    $failedId = [string]$eval.InstanceId
    $recovery = Invoke-ControllerRollbackRecovery -FailedInstanceId $failedId -OldInstanceId $oldInstanceId -StopFailedAction {
      $nowTargets = Get-TargetProcesses
      if ($nowTargets.Nodes.Count -eq 0) {
        return [pscustomobject]@{ Stopped = $true; State = 'already_gone'; Reason = 'no verified node running' }
      }
      if (-not $nowTargets.CanSafelyStop -or $nowTargets.Nodes.Count -ne 1) {
        return [pscustomobject]@{ Stopped = $false; State = 'not_verified'; Reason = 'failed instance identity not verifiable; refusing to stop anything' }
      }
      $failedNode = $nowTargets.Nodes[0]
      if ($failedId -and $failedNode.InstanceId -ne $failedId) {
        return [pscustomobject]@{ Stopped = $false; State = 'not_verified'; Reason = "running node instance $($failedNode.InstanceId) is not the failed instance $failedId; refusing to stop it" }
      }
      $res = Stop-NodeGracefully -TargetNode $failedNode -MarkerDir $DataDir -TimeoutSeconds $StopTimeoutSeconds
      if ($res.Stopped) {
        $ctrl = Stop-VerifiedControllers -Controllers $nowTargets.Controllers
        foreach ($rem in $ctrl.Remaining) { Write-Log "  WARNING: controller PID $($rem.ProcessId) residual during rollback: $($rem.Reason)" }
      }
      return $res
    }
    Write-Log "Rollback recovery: $($recovery.State) - $($recovery.Reason) [steps: $($recovery.Steps -join ' -> ')]"
    if ($recovery.Recovered) {
      Write-Log "RECOVERED: service is ready again on the previous controller build; the new build was rolled back. Original failure: $($eval.State)."
      exit 12
    }
    Write-Log "FAILURE/rollback_failed: $($recovery.Reason)"
    exit 13
  }

  if ($eval.State -eq 'degraded') {
    Write-Log "PARTIAL/DEGRADED: $($eval.Reason). Not launching a duplicate instance."
    exit 6
  }

  if ($eval.State -in @('old_instance','wrong_instance')) {
    Write-Log "FAILURE: $($eval.Reason). Refusing to report success or launch a duplicate."
    exit 7
  }

  Write-Log "FAILURE: $ReadyUrl did not reach ready state ($($eval.State): $($eval.Reason))."
  exit 1
}
finally {
  Release-RestartLock -LockFilePath $LockPath -OwnerToken $lock.Token
  Write-Log 'Restart-Mcp finished; lock released.'
}
