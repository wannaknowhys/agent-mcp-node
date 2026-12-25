@echo off
setlocal
cd /d "%~dp0" || exit /b 1
node scripts\muse-check.mjs --public
set "status=%errorlevel%"
pause
exit /b %status%
