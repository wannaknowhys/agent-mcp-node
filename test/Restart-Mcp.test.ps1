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

  Write-Host 'ALL RESTART-MCP.PS1 TESTS PASSED'
} finally {
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
