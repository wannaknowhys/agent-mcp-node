@echo off
setlocal
cd /d "%~dp0"
node "%~dp0src\index.mjs" %*
pause
