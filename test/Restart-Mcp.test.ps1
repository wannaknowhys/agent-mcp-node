$ErrorActionPreference = 'Stop'

$RepoRoot = Split-Path -Parent $PSScriptRoot
$ScriptPath = Join-Path $RepoRoot 'scripts\Restart-Mcp.ps1'

# 1. PowerShell syntax check
$tokens = $null
$errors = $null
[void][System.Management.Automation.Language.Parser]::ParseFile($ScriptPath, [ref]$tokens, [ref]$errors)
if ($errors.Count -gt 0) {
  throw "Syntax errors in Restart-Mcp.ps1: $($errors | Out-String)"
}
Write-Host 'PASS: syntax check'

# Load functions only (never touches live service)
. $ScriptPath -LibraryOnly -RepoRootOverride 'C:\FakeRepo' -HealthHost '127.0.0.1' -Port 18765

function Assert-True {
  param([bool]$Condition, [string]$Message)
  if (-not $Condition) { throw "ASSERT FAILED: $Message" }
}

$tmp = Join-Path ([IO.Path]::GetTempPath()) ("mcp-restart-ps-test-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null

try {
  # 2. Atomic restart lock tests
  $lockFile = Join-Path $tmp 'restart.lock'
  $l1 = Acquire-RestartLock -LockFilePath $lockFile -OwnerPid $PID -IsProcessAlive { param($p,$s) $true }
  Assert-True $l1.Acquired 'First lock acquisition should succeed'

  $l2 = Acquire-RestartLock -LockFilePath $lockFile -OwnerPid ($PID + 1) -IsProcessAlive { param($p,$s) $true }
  Assert-True (-not $l2.Acquired) 'Second concurrent lock acquisition must fail'
  Assert-True ($l2.Reason -eq 'already_locked') "Expected already_locked, got $($l2.Reason)"

  # Wrong token must not release lock
  Release-RestartLock -LockFilePath $lockFile -OwnerToken 'deadbeef'
  Assert-True (Test-Path -LiteralPath $lockFile) 'Lock must remain when released with wrong token'

  # Right token releases lock
  Release-RestartLock -LockFilePath $lockFile -OwnerToken $l1.Token
  Assert-True (-not (Test-Path -LiteralPath $lockFile)) 'Lock must be removed when released with owner token'

  # Stale lock (dead PID) is reclaimed atomically
  Set-Content -LiteralPath $lockFile -Value "pid=999999`ntoken=stale`nstarted=2020-01-01T00:00:00.0000000Z`n" -Encoding ASCII
  $l3 = Acquire-RestartLock -LockFilePath $lockFile -OwnerPid $PID -IsProcessAlive { param($p,$s) $false }
  Assert-True $l3.Acquired 'Stale lock should be reclaimed when owner PID is dead'
  Release-RestartLock -LockFilePath $lockFile -OwnerToken $l3.Token
  Write-Host 'PASS: atomic lock & stale reclamation'

  # 3. Strict target process identity tests
  $fakeRepo = 'C:\FakeRepo'
  $fakeEntry = 'C:\FakeRepo\src\index.mjs'
  $fakeBat = 'C:\FakeRepo\Start-Muse-Desktop.bat'
  $fakeCtrlDir = 'C:\FakeRepo\computer-use'
  $instId = 'a' * 32
  $now = (Get-Date).ToUniversalTime()

  # 3a. Valid single node + matching parent cmd + valid controller
  $procsValid = @(
    [pscustomobject]@{ ProcessId = 100; ParentProcessId = 1; Name = 'cmd.exe'; ExecutablePath = 'C:\Windows\System32\cmd.exe'; CommandLine = "cmd.exe /c `"$fakeBat`""; CreationDate = $now }
    [pscustomobject]@{ ProcessId = 200; ParentProcessId = 100; Name = 'node.exe'; ExecutablePath = 'C:\Program Files\nodejs\node.exe'; CommandLine = "node.exe `"$fakeEntry`" --verify-muse --muse-instance=$instId"; CreationDate = $now }
    [pscustomobject]@{ ProcessId = 300; ParentProcessId = 200; Name = 'controller-admin.exe'; ExecutablePath = 'C:\FakeRepo\computer-use\controller-admin.exe'; CommandLine = ''; CreationDate = $now }
    # Unrelated same-name / sibling-prefix / substring processes that MUST NOT match:
    [pscustomobject]@{ ProcessId = 400; ParentProcessId = 1; Name = 'node.exe'; ExecutablePath = 'C:\Program Files\nodejs\node.exe'; CommandLine = 'node.exe C:\OtherRepo\src\index.mjs --trial-host=1.2.3.4 --admin-controller'; CreationDate = $now }
    [pscustomobject]@{ ProcessId = 401; ParentProcessId = 1; Name = 'node.exe'; ExecutablePath = 'C:\Program Files\nodejs\node.exe'; CommandLine = 'node.exe C:\FakeRepo\src\index.mjs.bak'; CreationDate = $now }
    [pscustomobject]@{ ProcessId = 402; ParentProcessId = 1; Name = 'controller-admin.exe'; ExecutablePath = 'C:\FakeRepo\computer-use-other\controller-admin.exe'; CommandLine = ''; CreationDate = $now }
  )
  $stateValid = [pscustomobject]@{ pid = 200; instanceId = $instId; startedAt = $now.ToString('o') }
  $rValid = Resolve-TargetProcesses -Processes $procsValid -PortOwnerPid 200 -ExpectedRepoRoot $fakeRepo -ExpectedEntryPath $fakeEntry -ExpectedBatPath $fakeBat -ExpectedControllerDir $fakeCtrlDir -RuntimeState $stateValid
  Assert-True $rValid.CanSafelyStop 'Valid target set should be safe to stop'
  Assert-True ($rValid.Nodes.Count -eq 1 -and $rValid.Nodes[0].ProcessId -eq 200) 'Should match only PID 200 node'
  Assert-True ($rValid.Cmds.Count -eq 1 -and $rValid.Cmds[0].ProcessId -eq 100) 'Should match only PID 100 cmd'
  Assert-True ($rValid.Controllers.Count -eq 1 -and $rValid.Controllers[0].ProcessId -eq 300) 'Should match only PID 300 controller'
  Write-Host 'PASS: strict matching excludes unrelated/substring/sibling-prefix processes'

  # 3b. PID reuse detected via start time mismatch
  $stateReused = [pscustomobject]@{ pid = 200; instanceId = $instId; startedAt = $now.AddHours(-2).ToString('o') }
  $rReuse = Resolve-TargetProcesses -Processes $procsValid -PortOwnerPid 200 -ExpectedRepoRoot $fakeRepo -ExpectedEntryPath $fakeEntry -ExpectedBatPath $fakeBat -ExpectedControllerDir $fakeCtrlDir -RuntimeState $stateReused
  Assert-True (-not $rReuse.CanSafelyStop) 'PID reuse must block safe stop'
  Assert-True ($rReuse.Nodes.Count -eq 0) 'Reused PID must not be selected as target node'
  Write-Host 'PASS: PID reuse detection'

  # 3c. Unreadable controller path must NOT be killed and blocks safe stop
  $procsUnreadable = @(
    [pscustomobject]@{ ProcessId = 500; ParentProcessId = 1; Name = 'controller-admin.exe'; ExecutablePath = ''; CommandLine = ''; CreationDate = $now }
  )
  $rUnread = Resolve-TargetProcesses -Processes $procsUnreadable -ExpectedRepoRoot $fakeRepo -ExpectedEntryPath $fakeEntry -ExpectedBatPath $fakeBat -ExpectedControllerDir $fakeCtrlDir
  Assert-True (-not $rUnread.CanSafelyStop) 'Unreadable controller path must block safe stop'
  Assert-True ($rUnread.Controllers.Count -eq 0) 'Unreadable controller path must never be selected for stopping'
  Write-Host 'PASS: unreadable controller path refused'

  # 3d. Multiple matching node processes -> ambiguous
  $procsDup = @(
    [pscustomobject]@{ ProcessId = 200; ParentProcessId = 1; Name = 'node.exe'; ExecutablePath = 'C:\Program Files\nodejs\node.exe'; CommandLine = "node.exe `"$fakeEntry`""; CreationDate = $now }
    [pscustomobject]@{ ProcessId = 201; ParentProcessId = 1; Name = 'node.exe'; ExecutablePath = 'C:\Program Files\nodejs\node.exe'; CommandLine = "node.exe `"$fakeEntry`""; CreationDate = $now }
  )
  $rDup = Resolve-TargetProcesses -Processes $procsDup -ExpectedRepoRoot $fakeRepo -ExpectedEntryPath $fakeEntry -ExpectedBatPath $fakeBat -ExpectedControllerDir $fakeCtrlDir
  Assert-True (-not $rDup.CanSafelyStop) 'Multiple matching nodes must be treated as ambiguous'
  Assert-True ($rDup.Ambiguous.Count -ge 2) 'Ambiguous list should record duplicates'
  Write-Host 'PASS: ambiguous multi-node detection'

  # 4. Readiness evaluation tests
  $oldId = '1' * 32
  $newId = '2' * 32

  $pOld = [pscustomobject]@{
    Reachable = $true; StatusCode = 200
    Body = [pscustomobject]@{ status = 'ok'; ready = $true; draining = $false; instance = [pscustomobject]@{ id = $oldId }; components = [pscustomobject]@{} }
  }
  $eOld = Evaluate-Readiness -Probe $pOld -OldInstanceId $oldId
  Assert-True ($eOld.State -eq 'old_instance' -and -not $eOld.Ready) 'Old instance returning 200 must NOT be reported ready'

  $pDegraded = [pscustomobject]@{
    Reachable = $true; StatusCode = 503
    Body = [pscustomobject]@{
      status = 'degraded'; ready = $false; draining = $false
      instance = [pscustomobject]@{ id = $newId }
      components = [pscustomobject]@{
        http = [pscustomobject]@{ enabled = $true; ready = $true; status = 'ok' }
        oauth = [pscustomobject]@{ enabled = $true; ready = $true; status = 'ok' }
        collaboration = [pscustomobject]@{ enabled = $false; ready = $true; status = 'disabled' }
        desktop = [pscustomobject]@{ enabled = $true; ready = $false; status = 'disconnected' }
      }
    }
  }
  $eDeg = Evaluate-Readiness -Probe $pDegraded -OldInstanceId $oldId
  Assert-True ($eDeg.State -eq 'degraded' -and -not $eDeg.Ready) 'Disconnected desktop must report degraded'

  $pReady = [pscustomobject]@{
    Reachable = $true; StatusCode = 200
    Body = [pscustomobject]@{
      status = 'ok'; ready = $true; draining = $false
      instance = [pscustomobject]@{ id = $newId }
      components = [pscustomobject]@{
        http = [pscustomobject]@{ enabled = $true; ready = $true; status = 'ok' }
        oauth = [pscustomobject]@{ enabled = $true; ready = $true; status = 'ok' }
        collaboration = [pscustomobject]@{ enabled = $true; ready = $true; status = 'ok' }
        desktop = [pscustomobject]@{ enabled = $true; ready = $true; status = 'ok' }
      }
    }
  }
  $eReady = Evaluate-Readiness -Probe $pReady -OldInstanceId $oldId
  Assert-True ($eReady.State -eq 'ready' -and $eReady.Ready) 'New fully ready instance must report ready'
  $pMissing = [pscustomobject]@{ Reachable = $true; StatusCode = 200; Body = [pscustomobject]@{ status='ok';ready=$true;instance=[pscustomobject]@{id=$newId};components=[pscustomobject]@{} } }
  Assert-True (-not (Evaluate-Readiness -Probe $pMissing).Ready) 'Missing readiness components must not report ready'
  Write-Host 'PASS: readiness evaluation'

  # 5. Graceful stop blocked status reporting
  $fakeNode = [pscustomobject]@{ ProcessId = $PID; InstanceId = $newId }
  $statusPath = Join-Path $tmp ("muse-stop-" + $newId + ".status.json")
  $job = Start-Job -ScriptBlock {
    param($p,$id,$targetPid)
    Start-Sleep -Milliseconds 300
    Set-Content -LiteralPath $p -Value (@{state='blocked';reason='active_job_in_progress';instanceId=$id;pid=$targetPid} | ConvertTo-Json -Compress) -Encoding UTF8
  } -ArgumentList $statusPath,$newId,$PID
  try {
    $stopRes = Stop-NodeGracefully -TargetNode $fakeNode -MarkerDir $tmp -TimeoutSeconds 5
    Assert-True (-not $stopRes.Stopped) 'Blocked graceful stop must return Stopped=false'
    Assert-True ($stopRes.State -eq 'blocked') "Expected blocked, got $($stopRes.State)"
  } finally {
    Wait-Job $job | Out-Null
    Remove-Job $job -Force | Out-Null
  }
  Write-Host 'PASS: graceful stop blocked reporting'

  # 6. Marker cleanup + PID/StartTime liveness
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $tmp ("muse-stop-" + $newId)))) 'Blocked stop must remove the stop marker'
  $timeoutNode = [pscustomobject]@{ ProcessId = $PID; InstanceId = ('3' * 32); CreationDate = (Get-Date) }
  $timeoutRes = Stop-NodeGracefully -TargetNode $timeoutNode -MarkerDir $tmp -TimeoutSeconds 1
  Assert-True ($timeoutRes.State -eq 'timeout') "Expected timeout, got $($timeoutRes.State)"
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $tmp ("muse-stop-" + ('3' * 32))))) 'Timed-out stop must remove the stop marker'
  $reusedNode = [pscustomobject]@{ ProcessId = $PID; InstanceId = ('4' * 32); CreationDate = (Get-Date).AddHours(-2) }
  $reusedRes = Stop-NodeGracefully -TargetNode $reusedNode -MarkerDir $tmp -TimeoutSeconds 5
  Assert-True ($reusedRes.State -eq 'unconfirmed_exit') "PID reuse must be treated as exited, got $($reusedRes.State)"
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $tmp ("muse-stop-" + ('4' * 32))))) 'PID-reuse stop must remove the stop marker'
  Write-Host 'PASS: stop marker cleanup and PID+StartTime liveness'

  # 7. Readiness freshness (startedAt) when old instance id is unknown
  $launchAt = (Get-Date).ToUniversalTime()
  $mkProbe = {
    param($startedAt)
    [pscustomobject]@{
      Reachable = $true; StatusCode = 200
      Body = [pscustomobject]@{
        status = 'ok'; ready = $true; draining = $false
        instance = [pscustomobject]@{ id = $newId; pid = 4242; startedAt = $startedAt }
        components = [pscustomobject]@{
          http = [pscustomobject]@{ enabled = $true; ready = $true; status = 'ok' }
          oauth = [pscustomobject]@{ enabled = $true; ready = $true; status = 'ok' }
          collaboration = [pscustomobject]@{ enabled = $true; ready = $true; status = 'ok' }
          desktop = [pscustomobject]@{ enabled = $true; ready = $true; status = 'ok' }
        }
      }
    }
  }
  $eStale = Evaluate-Readiness -Probe (& $mkProbe $launchAt.AddHours(-1).ToString('o')) -StartedAfter $launchAt
  Assert-True ($eStale.State -eq 'wrong_instance' -and -not $eStale.Ready) 'Stale startedAt must be wrong_instance'
  $eFresh = Evaluate-Readiness -Probe (& $mkProbe $launchAt.AddSeconds(2).ToString('o')) -StartedAfter $launchAt
  Assert-True ($eFresh.State -eq 'ready' -and $eFresh.Ready) 'Fresh startedAt must be ready'
  $eNoStart = Evaluate-Readiness -Probe (& $mkProbe $null) -StartedAfter $launchAt
  Assert-True ($eNoStart.State -eq 'wrong_instance') 'Missing startedAt with freshness check must be wrong_instance'
  Write-Host 'PASS: readiness startedAt freshness'

  # 8. Port listeners split by address; extra relevant owner blocks
  $listeners = @(
    [pscustomobject]@{ LocalAddress = '192.168.1.2'; LocalPort = 8765; OwningProcess = 200 }
    [pscustomobject]@{ LocalAddress = '127.0.0.1'; LocalPort = 8765; OwningProcess = 999 }
    [pscustomobject]@{ LocalAddress = '0.0.0.0'; LocalPort = 8765; OwningProcess = 888 }
  )
  $split = Resolve-PortListeners -Listeners $listeners -ServiceAddress '192.168.1.2'
  Assert-True ($split.OwnerPids.Count -eq 2 -and $split.OwnerPids -contains 200 -and $split.OwnerPids -contains 888) 'Relevant owners must include service address + wildcard'
  Assert-True ($split.Unrelated.Count -eq 1 -and $split.Unrelated[0].OwningProcess -eq 999) 'Other-address listener must be unrelated'
  $rExtra = Resolve-TargetProcesses -Processes $procsValid -PortOwnerPids $split.OwnerPids -ExpectedRepoRoot $fakeRepo -ExpectedEntryPath $fakeEntry -ExpectedBatPath $fakeBat -ExpectedControllerDir $fakeCtrlDir -RuntimeState $stateValid
  Assert-True (-not $rExtra.CanSafelyStop) 'Extra relevant port owner must block safe stop'
  $rOnlyOurs = Resolve-TargetProcesses -Processes $procsValid -PortOwnerPids @(200) -ExpectedRepoRoot $fakeRepo -ExpectedEntryPath $fakeEntry -ExpectedBatPath $fakeBat -ExpectedControllerDir $fakeCtrlDir -RuntimeState $stateValid
  Assert-True $rOnlyOurs.CanSafelyStop 'Single verified owner must remain safe'
  Write-Host 'PASS: port listener address filtering and multi-owner block'

  # 9. Lock: Global mutex name, stale replacement recheck, abandoned mutex
  Assert-True ((Get-RestartMutexName -LockFilePath $lockFile) -like 'Global\*') 'Mutex must be Global for cross-session safety'
  $lockFile2 = Join-Path $tmp 'restart2.lock'
  Set-Content -LiteralPath $lockFile2 -Value "pid=999998`ntoken=oldtoken`nstarted=2020-01-01T00:00:00.0000000Z`n" -Encoding ASCII
  $swapAlive = {
    param($p, $started)
    Set-Content -LiteralPath $lockFile2 -Value "pid=$PID`ntoken=newtoken`nstarted=2026-01-01T00:00:00.0000000Z`n" -Encoding ASCII
    return $false
  }
  $lSwap = Acquire-RestartLock -LockFilePath $lockFile2 -OwnerPid $PID -IsProcessAlive $swapAlive
  Assert-True (-not $lSwap.Acquired) 'Replaced stale lock must not be acquired'
  Assert-True ((Get-Content -LiteralPath $lockFile2 -Raw) -match 'newtoken') 'Replaced lock file must not be deleted'
  Remove-Item -LiteralPath $lockFile2 -Force
  # Abandoned mutex: a job takes the mutex and exits without releasing.
  $lockFile3 = Join-Path $tmp 'restart3.lock'
  $mutexName3 = Get-RestartMutexName -LockFilePath $lockFile3
  $job3 = Start-Job -ScriptBlock {
    param($name)
    $m = [System.Threading.Mutex]::new($false, $name)
    [void]$m.WaitOne(5000)
    # exit without ReleaseMutex -> abandoned
  } -ArgumentList $mutexName3
  Wait-Job $job3 | Out-Null
  Remove-Job $job3 -Force | Out-Null
  Start-Sleep -Milliseconds 300
  $lAbandoned = Acquire-RestartLock -LockFilePath $lockFile3 -OwnerPid $PID -IsProcessAlive { param($p,$s) $false }
  Assert-True $lAbandoned.Acquired "Abandoned mutex must be acquired, got $($lAbandoned.Reason)"
  Release-RestartLock -LockFilePath $lockFile3 -OwnerToken $lAbandoned.Token
  Write-Host 'PASS: Global mutex, stale replacement recheck, abandoned mutex'

  # 10. Detach forwarding, TrialHost resolution, log parent, elevation probe
  $detachArgs = Get-DetachChildArguments -ScriptPath 'C:\FakeRepo\scripts\Restart-Mcp.ps1' -Delay 7 -Log 'C:\FakeRepo\data\logs\x.log' -PortValue 18765 -StopTimeout 41 -ReadyTimeout 97 -SkipBuildFlag $true -SkipTaskFlag $true
  $detachJoined = $detachArgs -join ' '
  Assert-True ($detachJoined -match '-StopTimeoutSeconds 41') 'Detach must forward StopTimeoutSeconds'
  Assert-True ($detachJoined -match '-ReadyTimeoutSeconds 97') 'Detach must forward ReadyTimeoutSeconds'
  Assert-True ($detachJoined -match '-DelaySeconds 7' -and $detachJoined -match '-Port 18765' -and $detachJoined -match '-SkipBuild' -and $detachJoined -match '-SkipScheduledTask') 'Detach must forward delay/port/flags'
  $batOk = Join-Path $tmp 'launcher-ok.bat'
  Set-Content -LiteralPath $batOk -Value 'node src\index.mjs --trial-host=10.0.0.9 --admin-controller' -Encoding ASCII
  Assert-True ((Resolve-TrialHost -LauncherBatPath $batOk) -eq '10.0.0.9') 'TrialHost must parse from launcher'
  $batBad = Join-Path $tmp 'launcher-bad.bat'
  Set-Content -LiteralPath $batBad -Value 'node src\index.mjs' -Encoding ASCII
  Assert-True ((Resolve-TrialHost -LauncherBatPath $batBad) -eq '') 'Unparseable launcher must yield empty TrialHost, no hardcoded fallback'
  Assert-True ((Resolve-TrialHost -HealthHostOverride '127.0.0.1' -LauncherBatPath $batBad) -eq '127.0.0.1') 'HealthHost override must win'
  $nestedLog = Join-Path $tmp 'a\b\c\restart.log'
  Ensure-LogParent -PathValue $nestedLog
  Assert-True (Test-Path -LiteralPath (Split-Path -Parent $nestedLog)) 'Log parent directory must be created'
  Assert-True ((Test-IsElevated) -is [bool]) 'Elevation probe must return bool'
  Write-Host 'PASS: detach forwarding, TrialHost, log parent, elevation probe'

  # 11. Verified controller stopping with injected process table
  $ctrlStart = Get-Date
  $fakeCtrls = @(
    [pscustomobject]@{ ProcessId = 700; Name = 'controller-admin.exe'; ExecutablePath = 'C:\FakeRepo\computer-use\controller-admin.exe'; CreationDate = $ctrlStart }
    [pscustomobject]@{ ProcessId = 701; Name = 'controller-admin.exe'; ExecutablePath = 'C:\FakeRepo\computer-use\controller-admin.exe'; CreationDate = $ctrlStart.AddHours(-3) }
    [pscustomobject]@{ ProcessId = 702; Name = 'controller-admin.exe'; ExecutablePath = 'C:\FakeRepo\computer-use\controller-admin.exe'; CreationDate = $ctrlStart }
  )
  $liveCtrls = @{
    700 = [pscustomobject]@{ Id = 700; StartTime = $ctrlStart; Path = 'C:\FakeRepo\computer-use\controller-admin.exe' }
    701 = [pscustomobject]@{ Id = 701; StartTime = $ctrlStart; Path = 'C:\Windows\System32\notepad.exe' }
    702 = [pscustomobject]@{ Id = 702; StartTime = $ctrlStart; Path = 'C:\Other\controller-admin.exe' }
  }
  $stoppedIds = New-Object System.Collections.ArrayList
  $getFake = { param($id) if ($liveCtrls.ContainsKey([int]$id)) { $liveCtrls[[int]$id] } else { $null } }.GetNewClosure()
  $stopFake = { param($id) [void]$stoppedIds.Add([int]$id); $liveCtrls.Remove([int]$id) }.GetNewClosure()
  $ctrlRes = Stop-VerifiedControllers -Controllers $fakeCtrls -TimeoutSeconds 2 -ExpectedControllerDir $fakeCtrlDir -GetProcessById $getFake -StopProcessById $stopFake
  Assert-True ($stoppedIds.Count -eq 1 -and $stoppedIds[0] -eq 700) 'Only the verified controller must be stopped (reused PID and outside path untouched)'
  Assert-True ($ctrlRes.Remaining.Count -eq 1 -and $ctrlRes.Remaining[0].ProcessId -eq 702) 'Outside-path live process must be reported residual, not stopped'
  Write-Host 'PASS: verified controller stopping'

  # 12. Wait-Ready simulation + rollback recovery simulation
  $script:probeCalls = 0
  $probeSeq = {
    $script:probeCalls += 1
    if ($script:probeCalls -lt 3) {
      return [pscustomobject]@{ Reachable = $false; StatusCode = 0; Body = $null }
    }
    return (& $mkProbe (Get-Date).ToUniversalTime().ToString('o'))
  }.GetNewClosure()
  $runtimeFake = { [pscustomobject]@{ instanceId = $newId; pid = 4242; port = 18765 } }.GetNewClosure()
  $targetsFake = {
    [pscustomobject]@{
      CanSafelyStop = $true
      Nodes = @([pscustomobject]@{ ProcessId = 4242; InstanceId = $newId })
    }
  }.GetNewClosure()
  $waitEval = Wait-Ready -TimeoutSeconds 10 -StartedAfter $launchAt -ProbeProvider $probeSeq -RuntimeProvider $runtimeFake -TargetsProvider $targetsFake -PollIntervalMs 10
  Assert-True ($waitEval.State -eq 'ready') "Simulated Wait-Ready must reach ready, got $($waitEval.State): $($waitEval.Reason)"
  $order = New-Object System.Collections.ArrayList
  $recovery = Invoke-ControllerRollbackRecovery -FailedInstanceId $newId `
    -StopFailedAction { [void]$order.Add('stop'); [pscustomobject]@{ Stopped = $true; State = 'stopped'; Reason = '' } }.GetNewClosure() `
    -RollbackAction { [void]$order.Add('rollback'); 0 }.GetNewClosure() `
    -StartAction { [void]$order.Add('start'); [pscustomobject]@{ Started = $true; Method = 'scheduled_task'; Reason = '' } }.GetNewClosure() `
    -WaitReadyAction { param($at) [void]$order.Add('wait'); [pscustomobject]@{ State = 'ready'; InstanceId = ('5' * 32); Reason = 'ok' } }.GetNewClosure()
  Assert-True $recovery.Recovered 'Simulated rollback must recover'
  Assert-True (($order -join ',') -eq 'stop,rollback,start,wait') "Rollback order wrong: $($order -join ',')"
  $recoveryFail = Invoke-ControllerRollbackRecovery -FailedInstanceId $newId `
    -StopFailedAction { [pscustomobject]@{ Stopped = $true; State = 'stopped'; Reason = '' } } `
    -RollbackAction { 51 } `
    -StartAction { [pscustomobject]@{ Started = $true; Method = 'scheduled_task'; Reason = '' } } `
    -WaitReadyAction { param($at) [pscustomobject]@{ State = 'ready'; InstanceId = ('5' * 32); Reason = 'ok' } }
  Assert-True (-not $recoveryFail.Recovered -and $recoveryFail.State -eq 'rollback_failed') 'Rollback binary failure must report rollback_failed'
  $recoveryNoReady = Invoke-ControllerRollbackRecovery -FailedInstanceId $newId `
    -StopFailedAction { [pscustomobject]@{ Stopped = $true; State = 'already_gone'; Reason = '' } } `
    -RollbackAction { 0 } `
    -StartAction { [pscustomobject]@{ Started = $true; Method = 'direct'; Reason = '' } } `
    -WaitReadyAction { param($at) [pscustomobject]@{ State = 'degraded'; InstanceId = ('5' * 32); Reason = 'desktop disconnected' } }
  Assert-True (-not $recoveryNoReady.Recovered -and $recoveryNoReady.State -eq 'rollback_failed') 'Not-ready after rollback must report rollback_failed'
  Write-Host 'PASS: Wait-Ready and rollback recovery simulation'

  Write-Host 'ALL RESTART-MCP.PS1 TESTS PASSED'
} finally {
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
