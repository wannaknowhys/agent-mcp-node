# Read-only. Never display the full process command line or the configuration file.
[CmdletBinding()]
param()

function Get-FrpcConfigPath {
  param([string] $CommandLine)
  if ($CommandLine -match '(?:^|\s)(?:-c|--config)(?:\s+|=)(?:"(?<path>[^"]+)"|(?<path>[^\s"]+))(?=\s|$)') {
    $candidate = $Matches['path']
    if ($candidate -match '^[A-Za-z]:\\[^:*?"<>|\r\n]+\.toml$') { return $candidate }
  }
}

function Show-FrpcTarget {
  param([string] $ConfigPath)
  Write-Host "Active frpc config: $ConfigPath"
  $entries = [System.Collections.Generic.List[object]]::new()
  $entry = $null
  try {
    foreach ($line in [IO.File]::ReadLines($ConfigPath)) {
      if ($line -match '^\s*\[\[proxies\]\]') {
        $entry = @{}
        $entries.Add($entry)
      } elseif ($line -match '^\s*\[') {
        $entry = $null
      } elseif ($null -ne $entry -and $line -match '^\s*(remotePort|localPort)\s*=\s*(\d{1,5})\s*(?:#.*)?$') {
        $entry[$Matches[1]] = $Matches[2]
      } elseif ($null -ne $entry -and $line -match '^\s*localIP\s*=\s*["'']([0-9.]+|localhost)["'']\s*(?:#.*)?$') {
        $entry.localIP = $Matches[1]
      }
    }
  } catch {
    Write-Host 'Config is protected. No changes made.'
    return
  }
  foreach ($proxy in $entries) {
    if ($proxy.remotePort -eq '8765' -and $proxy.localIP -and $proxy.localPort) {
      Write-Host ("FRP remote 8765 currently targets {0}:{1} in the config file" -f $proxy.localIP,$proxy.localPort)
    }
  }
}

function Show-RunningFrpc {
  try {
    $processes = @(Get-CimInstance -ClassName Win32_Process -Filter "Name='frpc.exe'" -ErrorAction Stop)
    foreach ($process in $processes) {
      Write-Host ("frpc PID: {0}" -f $process.ProcessId)
      try {
        $service = Get-CimInstance -ClassName Win32_Service -Filter ("ProcessId={0}" -f $process.ProcessId) -ErrorAction Stop
        foreach ($item in $service) { Write-Host ("Windows service: {0}" -f $item.Name) }
      } catch { Write-Host 'Service name unavailable.' }
      $activeConfig = Get-FrpcConfigPath -CommandLine $process.CommandLine
      if ($activeConfig) { Show-FrpcTarget -ConfigPath $activeConfig }
      else { Write-Host 'Cannot determine absolute config path. Check frpc startup settings.' }
    }
    if (!$processes.Count) { Write-Host 'No running frpc process detected.' }
  } catch {
    Write-Host 'Cannot inspect frpc process. Check frpc startup settings.'
  }
}
if ($MyInvocation.InvocationName -ne '.') { Show-RunningFrpc }
