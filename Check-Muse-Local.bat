@echo off
setlocal
cd /d "%~dp0" || exit /b 1
echo [1/2] Checking the existing Node service at 127.0.0.1:8766...
node scripts\muse-check.mjs --local
set "status=%errorlevel%"
echo [2/2] Checking the running FRP client. No settings will be changed.
powershell.exe -NoProfile -NonInteractive -File "%~dp0scripts\Show-FrpTarget.ps1"
if errorlevel 1 set "status=1"
if not "%status%"=="0" echo Check failed. Leave the tunnel unchanged.
pause
exit /b %status%
