@echo off
setlocal
REM Bootstrap launcher for agent-mcp-node.
REM Runtime settings live in config\server.json and the Google owner file
REM Run node scripts/init-config.mjs --check to validate this installation.
REM Set UAC=true (or run run_uac.bat) to relaunch elevated as Administrator.

if not defined INSTALL_DIR set "INSTALL_DIR=%~dp0"
if "%INSTALL_DIR:~-1%"=="\" set "INSTALL_DIR=%INSTALL_DIR:~0,-1%"
cd /d "%~dp0"

where pwsh >nul 2>nul
if %errorlevel%==0 (
  pwsh -NoProfile -ExecutionPolicy Bypass -File "%~dp0run.ps1" -InstallDir "%INSTALL_DIR%" %*
) else (
  powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0run.ps1" -InstallDir "%INSTALL_DIR%" %*
)
pause
