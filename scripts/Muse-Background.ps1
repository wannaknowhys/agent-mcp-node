[CmdletBinding()]
param([ValidateSet('Start','Stop')][string]$Action = 'Start')
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$stateFile = Join-Path $root 'data\muse-local-process.json'
$logDir = Join-Path $root 'data\logs'

function Get-TrackedMuseProcess {
  if (-not (Test-Path -LiteralPath $stateFile)) { return }
  $record = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
  $proc = Get-Process -Id ([int]$record.id) -ErrorAction SilentlyContinue
  if ($proc -and $proc.Path -eq $node -and $proc.StartTime.ToUniversalTime().Ticks.ToString() -eq $record.started) {
    return $proc
  }
}

function Test-MuseListener {
  $socket = [Net.Sockets.TcpClient]::new()
  try {
    $pending = $socket.ConnectAsync('127.0.0.1',8766)
    if (-not $pending.Wait(5500)) { throw 'Timeout checking local port 8766.' }
    return $socket.Connected
  } catch {
    $reason = $_.Exception.GetBaseException()
    if ($reason -is [Net.Sockets.SocketException] -and $reason.SocketErrorCode -eq 'ConnectionRefused') { return $false }
    throw
  } finally { $socket.Dispose() }
}

function Confirm-MuseRoutes {
  & $node scripts/muse-check.mjs --local
  if ($LASTEXITCODE -ne 0) { throw 'Local HTTP check failed. Leave FRP unchanged.' }
}

try {
  $tracked = Get-TrackedMuseProcess
  if ($Action -eq 'Stop') {
    if (-not $tracked) { throw 'No matching background instance. No process stopped.' }
    $saved = Get-Content -LiteralPath $stateFile -Raw | ConvertFrom-Json
    if ($saved.id -ne $tracked.Id -or $saved.instance -notmatch '^[a-f0-9]{32}$') {
      throw 'Cannot identify this background instance. No process stopped.'
    }
    $marker = Join-Path $root ('data\muse-stop-' + $saved.instance)
    [IO.File]::WriteAllText($marker, 'stop')
    if (-not $tracked.WaitForExit(9000)) { throw 'Stop timed out. No process was forcibly terminated.' }
    Remove-Item -LiteralPath $stateFile
    Write-Host 'Stopped this Node background instance. No other service was changed.'
    exit 0
  }

  if (Test-MuseListener) {
    Confirm-MuseRoutes
    if ($tracked) { Write-Host "BACKGROUND READY. PID $($tracked.Id). You may close this window." }
    else { Write-Host 'ALREADY RUNNING. No second instance started. Keep the original service window open.' }
    exit 0
  }
  if ($tracked) { throw "PID $($tracked.Id) still exists but is not listening. Do not switch FRP." }
  if (-not (Test-Path -LiteralPath 'node_modules')) { throw 'Run npm ci --ignore-scripts in the project directory first.' }
  & $node scripts/init-config.mjs --check
  if ($LASTEXITCODE -ne 0) { throw 'Owner preflight failed.' }
  [void][IO.Directory]::CreateDirectory($logDir)
  $tag = Get-Date -Format 'yyyyMMdd-HHmmss-fff'
  $stdout = Join-Path $logDir "muse-$tag.out.log"
  $stderr = Join-Path $logDir "muse-$tag.err.log"
  $entry = Join-Path $root 'src\index.mjs'
  $instance = [guid]::NewGuid().ToString("N")
  $proc = Start-Process -FilePath $node -ArgumentList @(('"'+$entry+'"'), '--verify-muse', ("--muse-instance=" + $instance)) -WorkingDirectory $root -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr -PassThru
  $record = @{ id=$proc.Id; instance=$instance; started=$proc.StartTime.ToUniversalTime().Ticks.ToString() }
  Write-Host "Node PID $($proc.Id). Local diagnostics: $stderr"
  for ($attempt=0; $attempt -lt 100; $attempt++) {
    Start-Sleep -Milliseconds 250
    if ($proc.HasExited) { throw "Node exited with code $($proc.ExitCode). Check the local diagnostics." }
    if (Select-String -LiteralPath $stdout -Pattern 'NODE READY ON 127.0.0.1:8766' -Quiet) { break }
  }
  if (-not (Select-String -LiteralPath $stdout -Pattern 'NODE READY ON 127.0.0.1:8766' -Quiet)) {
    [IO.File]::WriteAllText((Join-Path $root ('data\muse-stop-' + $instance)), 'stop')
    throw 'Startup timed out. Check the local diagnostics.'
  }
  $record | ConvertTo-Json | Set-Content -LiteralPath $stateFile -Encoding Ascii
  if (-not (Test-MuseListener)) { throw 'The service did not start listening. Check the local diagnostics.' }
  Confirm-MuseRoutes
  Start-Sleep -Seconds 2
  if ($proc.HasExited -or -not (Test-MuseListener)) { throw 'Node stopped after startup. Leave FRP unchanged.' }
  Write-Host "BACKGROUND READY. PID $($proc.Id). You may close this window."
} catch {
  Write-Host ("STOP: " + $_.Exception.Message)
  exit 1
}
