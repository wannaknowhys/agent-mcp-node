@echo off
setlocal
cd /d "%~dp0" || exit /b 1
echo Trial on 192.168.1.2:8765. No network settings or scheduled tasks will be changed.
echo Use a normal Windows account. Keep this window open during the trial.
node scripts\muse-check.mjs --preflight || goto fail
:trial
node src\index.mjs --verify-muse --trial-host=192.168.1.2
if "%ERRORLEVEL%"=="98" goto busy
if errorlevel 1 goto fail
exit /b 0
:busy
echo Stop only your original Python MCP server on 8765 if you want to switch.
echo Leave the 8766 test instance alone. Do not stop any unknown process.
choice /C RN /N /M "Press R to retry after freeing 8765, or N to cancel: "
if errorlevel 2 exit /b 1
if errorlevel 1 goto trial
exit /b 1
:fail
echo Trial could not start. If you stopped Python, restart it with ..\..\run.bat
pause
exit /b 1
