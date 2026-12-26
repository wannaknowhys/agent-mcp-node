@echo off
setlocal
cd /d "%~dp0" || exit /b 1
node -e "const fs=require('fs');for (const [file,h] of Object.entries(require('./sources.json').sha256)) if(require('crypto').hash('sha256',fs.readFileSync('upstream-v0.1.0/'+file))!==h.toLowerCase())throw Error(file)" || exit /b 1
if not exist "..\temp\desktop-build" mkdir "..\temp\desktop-build"
cd /d "..\temp\desktop-build" || exit /b 1
if not defined VSCMD_VER call "C:\BuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul
if errorlevel 1 exit /b 1
set "src=%~dp0upstream-v0.1.0"
set "flags=/nologo /O2 /W3 /MT /utf-8 /EHsc /D_CRT_SECURE_NO_WARNINGS /guard:cf"
set "linkopts=/link /guard:cf /manifest:embed /DYNAMICBASE /NXCOMPAT user32.lib gdi32.lib ole32.lib oleaut32.lib UIAutomationCore.lib windowscodecs.lib advapi32.lib"
set "sources="%~dp0private-main.c" "%~dp0uia.cpp" "%src%\json.c" "%src%\ops.c" "%src%\rpc.c" "%src%\input.c" "%src%\win.c" "%src%\capture.c""
cl.exe %flags% /DMCP_PING_TEST /Fe:ping-test.exe %sources% %linkopts% /manifestuac:"level='asInvoker' uiAccess='false'" || exit /b 1
cl.exe %flags% /Fe:"%~dp0controller-admin.exe" %sources% %linkopts% /manifestuac:"level='requireAdministrator' uiAccess='false'" || exit /b 1
cd /d "%~dp0"
node -e "const fs=require('fs');fs.writeFileSync('controller-admin.exe.sha256',require('crypto').hash('sha256',fs.readFileSync('controller-admin.exe'))+'\n')"
exit /b %errorlevel%
