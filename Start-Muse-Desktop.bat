@echo off
setlocal
cd /d "%~dp0" || exit /b 1
echo Muse desktop on 192.168.1.2:8765. Runs elevated via the McpLin Node Autostart task; no UAC prompt.
node scripts\muse-check.mjs --preflight || goto fail
node src\index.mjs --verify-muse --trial-host=192.168.1.2 --admin-controller
if "%ERRORLEVEL%"=="98" echo Use Ctrl+C in the existing 8765 MCP window first, then rerun this launcher.
if errorlevel 1 goto fail
exit /b 0
:fail
echo Desktop launcher stopped. No other process was stopped.
pause
exit /b 1
