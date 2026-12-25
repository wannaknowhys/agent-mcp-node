<#
.SYNOPSIS
  Windows launcher for agent-mcp-node with optional UAC elevation.
.DESCRIPTION
  Reads configuration from config\server.json (overrideable via CLI flags or env vars).
  Fails closed if node, node_modules, or secrets\auth.json is missing.
#>
param(
  [string]$InstallDir = '',
  [string]$ConfigFile = '',
  [string]$WorkDir = '',
  [int]$Port = 0,
  [string]$PublicUrl = '',
  [string]$AllowOutsideRoot = '',
  [string]$ComputerController = '',
  [string]$Uac = ''
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

function Test-Truthy {
  param($Value)
  if ($Value -is [bool]) { return $Value }
  $s = "$Value".Trim().ToLowerInvariant()
  return ($s -eq 'true' -or $s -eq '1' -or $s -eq 'yes')
}

function Test-IsAdmin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($id)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if ([string]::IsNullOrWhiteSpace($InstallDir)) {
  if (-not [string]::IsNullOrWhiteSpace($env:INSTALL_DIR)) {
    $InstallDir = $env:INSTALL_DIR
  } else {
    $InstallDir = $PSScriptRoot
  }
}
$InstallDir = $InstallDir.Trim().Trim('"').TrimEnd('\', '/')

# Optional UAC self-elevation.
$wantUac = (Test-Truthy $Uac) -or (Test-Truthy $env:UAC)
if ($wantUac -and -not (Test-IsAdmin)) {
  $shellExe = (Get-Process -Id $PID).Path
  $argList = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$PSCommandPath`"", '-InstallDir', "`"$InstallDir`"")
  if ($ConfigFile) { $argList += @('-ConfigFile', "`"$ConfigFile`"") }
  if ($WorkDir) { $argList += @('-WorkDir', "`"$WorkDir`"") }
  if ($Port -gt 0) { $argList += @('-Port', "$Port") }
  if ($PublicUrl) { $argList += @('-PublicUrl', "`"$PublicUrl`"") }
  if ($AllowOutsideRoot) { $argList += @('-AllowOutsideRoot', "`"$AllowOutsideRoot`"") }
  if ($ComputerController) { $argList += @('-ComputerController', "`"$ComputerController`"") }

  Write-Host "Relaunching agent-mcp-node with Administrator privileges..." -ForegroundColor Cyan
  Start-Process -FilePath $shellExe -ArgumentList $argList -Verb RunAs
  exit 0
}

Set-Location $InstallDir

# Preflight checks (fail-closed).
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  throw "Node.js not found on PATH. Install Node.js >= 22 and retry."
}
$nodeVerRaw = "$(& $nodeCmd.Source -v 2>$null)".Trim()
if ($nodeVerRaw -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 22) {
  throw "Node.js >= 22 is required (found '$nodeVerRaw'). Upgrade Node.js and retry."
}

$entry = Join-Path $InstallDir 'src\index.mjs'
if (-not (Test-Path $entry)) {
  throw "Missing entrypoint: $entry"
}

$nodeModules = Join-Path $InstallDir 'node_modules'
if (-not (Test-Path $nodeModules)) {
  throw "Dependencies not installed. Run 'npm install' in '$InstallDir' first."
}

$authFile = Join-Path $InstallDir 'secrets\auth.json'
if (-not (Test-Path $authFile)) {
  throw "Missing '$authFile'. Run 'npm run init-config' first to initialize credentials."
}

# Build CLI arguments forwarded to src/index.mjs.
$nodeArgs = @($entry)
if ($ConfigFile) { $nodeArgs += @('--config', $ConfigFile) }
if ($WorkDir) { $nodeArgs += @('--work-dir', $WorkDir) }
if ($Port -gt 0) { $nodeArgs += @('--port', "$Port") }
if ($PublicUrl) { $nodeArgs += @('--public-url', $PublicUrl) }
if ($AllowOutsideRoot) { $nodeArgs += @('--allow-outside-root', $AllowOutsideRoot) }
if ($ComputerController) { $nodeArgs += @('--computer-controller', $ComputerController) }

# Isolate child-process temporary files under data\temp (process-local only).
$TempDir = Join-Path $InstallDir 'data\temp'
New-Item -ItemType Directory -Force -Path $TempDir | Out-Null
$env:TEMP = $TempDir
$env:TMP = $TempDir

$elevTag = if (Test-IsAdmin) { '[ADMIN]' } else { '[USER]' }
Write-Host "Starting agent-mcp-node $elevTag in $InstallDir ..." -ForegroundColor Green
& $nodeCmd.Source @nodeArgs
exit $LASTEXITCODE
