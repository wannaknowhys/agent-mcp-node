@echo off
setlocal
cd /d "%~dp0" || exit /b 1
node scripts\check-consent.mjs
set "result=%errorlevel%"
pause
exit /b %result%
