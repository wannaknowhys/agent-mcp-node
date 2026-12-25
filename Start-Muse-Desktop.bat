@echo off
setlocal
cd /d "%~dp0" || exit /b 1
echo Muse desktop on 192.168.1.2:8765. Use a normal double-click.
echo Only approve the UAC prompt for computer-use\controller-admin.exe in this installation.
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "$ErrorActionPreference='Stop'; $me=[Security.Principal.WindowsIdentity]::GetCurrent(); if (([Security.Principal.WindowsPrincipal]::new($me)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 41 }" || goto rights
node scripts\muse-check.mjs --preflight || goto fail
node src\index.mjs --verify-muse --trial-host=192.168.1.2 --admin-controller
if "%ERRORLEVEL%"=="98" echo Use Ctrl+C in the existing 8765 MCP window first, then rerun this launcher.
if errorlevel 1 goto fail
exit /b 0
:rights
echo Cannot verify a non-elevated session. Do not use Run as administrator for this launcher.
:fail
echo Desktop launcher stopped. No other process was stopped.
pause
exit /b 1
