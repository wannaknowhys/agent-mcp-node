@echo off
setlocal
fltmc >nul 2>&1 || (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
cd /d "%~dp0"
node "%~dp0src\index.mjs" %*
pause
