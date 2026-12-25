@echo off
setlocal
cd /d "%~dp0" || exit /b 1
echo [1/4] Checking owner, local routes and OAuth...
node scripts\muse-check.mjs --preflight || goto fail
call npm.cmd run test:auth || goto fail
echo [2/4] Checking Node dependencies...
if exist "node_modules\" goto installed
call npm.cmd ci --ignore-scripts --no-audit --no-fund --fetch-retries=1 --fetch-timeout=30000 || goto fail
:installed
echo [3/4] Running integration tests with temporary data...
call npm.cmd test || goto fail
powershell.exe -NoProfile -NonInteractive -File "%~dp0scripts\Show-FrpTarget.ps1"
echo [4/4] Starting the local Node service. No tunnel or Python settings will be changed.
node src\index.mjs --verify-muse || goto fail
exit /b 0
:fail
echo STOPPED. Do not change the tunnel. Check the error above.
pause
exit /b 1
