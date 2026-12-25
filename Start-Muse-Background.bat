@echo off
setlocal
cd /d "%~dp0" || exit /b 1
powershell.exe -NoProfile -NonInteractive -File "%~dp0scripts\Muse-Background.ps1" -Action Start
set "result=%errorlevel%"
pause
exit /b %result%
