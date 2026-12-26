@echo off
setlocal EnableExtensions DisableDelayedExpansion

set "SCRIPT_DIR=%~dp0"
if "%SCRIPT_DIR:~-1%"=="\" set "SCRIPT_DIR=%SCRIPT_DIR:~0,-1%"

if not defined BUILD_PRIVATE_OUT_DIR (
  set "OUT_DIR=%SCRIPT_DIR%"
) else (
  set "OUT_DIR=%BUILD_PRIVATE_OUT_DIR%"
)

set "EXE_PATH=%OUT_DIR%\controller-admin.exe"
set "HASH_PATH=%OUT_DIR%\controller-admin.exe.sha256"
set "BAK_EXE=%OUT_DIR%\controller-admin.exe.bak"
set "BAK_HASH=%OUT_DIR%\controller-admin.exe.sha256.bak"

if /I "%~1"=="--rollback" goto :rollback

if not defined BUILD_PRIVATE_STAGE_DIR (
  set "STAGE_DIR=%SCRIPT_DIR%\..\temp\desktop-build\staging"
) else (
  set "STAGE_DIR=%BUILD_PRIVATE_STAGE_DIR%"
)

set "STAGE_PING=%STAGE_DIR%\ping-test.exe"
set "STAGE_EXE=%STAGE_DIR%\controller-admin.exe"
set "STAGE_HASH=%STAGE_DIR%\controller-admin.exe.sha256"

cd /d "%SCRIPT_DIR%" || exit /b 1

if not defined BUILD_PRIVATE_SKIP_SOURCE_CHECK (
  node -e "const fs=require('fs'),c=require('crypto'),s=require('./sources.json').sha256;for(const [f,h] of Object.entries(s)){if(c.hash('sha256',fs.readFileSync('upstream-v0.1.0/'+f))!==h.toLowerCase())throw Error('source hash mismatch: '+f)}" || (
    echo [build-private] ERROR: upstream source verification failed.
    exit /b 10
  )
)

if not exist "%STAGE_DIR%" mkdir "%STAGE_DIR%" || exit /b 1
if not exist "%OUT_DIR%" mkdir "%OUT_DIR%" || exit /b 1

rem Clean previous staged outputs so stale artifacts can never pass validation.
if exist "%STAGE_PING%" del /f /q "%STAGE_PING%" >nul 2>&1
if exist "%STAGE_EXE%" del /f /q "%STAGE_EXE%" >nul 2>&1
if exist "%STAGE_HASH%" del /f /q "%STAGE_HASH%" >nul 2>&1

cd /d "%STAGE_DIR%" || exit /b 1

if not defined BUILD_PRIVATE_SKIP_VCVARS (
  if not defined VSCMD_VER call "C:\BuildTools\VC\Auxiliary\Build\vcvars64.bat" >nul
  if errorlevel 1 (
    echo [build-private] ERROR: failed to initialize MSVC environment.
    exit /b 11
  )
)

if not defined BUILD_PRIVATE_CL (
  set "CL_CMD=cl.exe"
) else (
  set "CL_CMD=%BUILD_PRIVATE_CL%"
)

set "src=%SCRIPT_DIR%\upstream-v0.1.0"
set "flags=/nologo /O2 /W3 /MT /utf-8 /EHsc /D_CRT_SECURE_NO_WARNINGS /guard:cf"
set "linkopts=/link /guard:cf /manifest:embed /DYNAMICBASE /NXCOMPAT user32.lib gdi32.lib ole32.lib oleaut32.lib UIAutomationCore.lib windowscodecs.lib advapi32.lib"
set "sources="%SCRIPT_DIR%\private-main.c" "%SCRIPT_DIR%\uia.cpp" "%src%\json.c" "%src%\ops.c" "%src%\rpc.c" "%src%\input.c" "%src%\win.c" "%src%\capture.c""

call "%CL_CMD%" %flags% /DMCP_PING_TEST /Fe:"%STAGE_PING%" %sources% %linkopts% /manifestuac:"level='asInvoker' uiAccess='false'"
if errorlevel 1 (
  echo [build-private] ERROR: ping-test.exe compilation failed. Existing binary untouched.
  exit /b 20
)

call "%CL_CMD%" %flags% /Fe:"%STAGE_EXE%" %sources% %linkopts% /manifestuac:"level='requireAdministrator' uiAccess='false'"
if errorlevel 1 (
  echo [build-private] ERROR: controller-admin.exe compilation failed. Existing binary untouched.
  exit /b 21
)

rem Verify staged artifacts (existence, non-empty size, MZ header) and write uppercase SHA-256.
node -e "const fs=require('fs'),c=require('crypto');const [ping,exe,hashFile]=process.argv.slice(1);for(const p of [ping,exe]){const b=fs.readFileSync(p);if(b.length<2||b[0]!==0x4d||b[1]!==0x5a)throw Error('invalid PE artifact: '+p);}const h=c.hash('sha256',fs.readFileSync(exe)).toUpperCase();fs.writeFileSync(hashFile,h+'\n','ascii');" "%STAGE_PING%" "%STAGE_EXE%" "%STAGE_HASH%"
if errorlevel 1 (
  echo [build-private] ERROR: staged artifact verification failed. Existing binary untouched.
  exit /b 30
)

if /I "%~1"=="--stage-only" (
  echo [build-private] STAGE OK: %STAGE_EXE%
  exit /b 0
)

rem Backup existing binary and hash so we can rollback on promotion failure or startup failure.
rem Clear stale backups first: a leftover .bak from an earlier cycle must
rem never be mistaken for the binary that was live before this promotion.
if exist "%BAK_EXE%" del /f /q "%BAK_EXE%" >nul 2>&1
if exist "%BAK_HASH%" del /f /q "%BAK_HASH%" >nul 2>&1
if exist "%EXE_PATH%" (
  copy /y "%EXE_PATH%" "%BAK_EXE%" >nul || (
    echo [build-private] ERROR: failed to back up existing controller-admin.exe.
    exit /b 40
  )
)
if exist "%HASH_PATH%" (
  copy /y "%HASH_PATH%" "%BAK_HASH%" >nul || (
    echo [build-private] ERROR: failed to back up existing controller-admin.exe.sha256.
    exit /b 41
  )
)

rem Promote staged binary and hash into target directory via temp files + atomic move.
set "TMP_EXE=%OUT_DIR%\controller-admin.exe.new"
set "TMP_HASH=%OUT_DIR%\controller-admin.exe.sha256.new"
if exist "%TMP_EXE%" del /f /q "%TMP_EXE%" >nul 2>&1
if exist "%TMP_HASH%" del /f /q "%TMP_HASH%" >nul 2>&1

copy /y "%STAGE_EXE%" "%TMP_EXE%" >nul
if errorlevel 1 goto :promote_fail
copy /y "%STAGE_HASH%" "%TMP_HASH%" >nul
if errorlevel 1 goto :promote_fail

rem Pre-move hash verification on temp target copy.
node -e "const fs=require('fs'),c=require('crypto');const [exe,hashFile]=process.argv.slice(1);const actual=c.hash('sha256',fs.readFileSync(exe)).toUpperCase();const expected=fs.readFileSync(hashFile,'utf8').trim().toUpperCase();if(actual!==expected)throw Error('staged temp copy hash mismatch');" "%TMP_EXE%" "%TMP_HASH%"
if errorlevel 1 goto :promote_fail

move /y "%TMP_EXE%" "%EXE_PATH%" >nul
if errorlevel 1 goto :promote_fail
move /y "%TMP_HASH%" "%HASH_PATH%" >nul
if errorlevel 1 goto :promote_fail

rem Post-promotion hash check.
node -e "const fs=require('fs'),c=require('crypto');const [exe,hashFile]=process.argv.slice(1);const actual=c.hash('sha256',fs.readFileSync(exe)).toUpperCase();const expected=fs.readFileSync(hashFile,'utf8').trim().toUpperCase();if(actual!==expected)throw Error('post-promotion hash mismatch');" "%EXE_PATH%" "%HASH_PATH%"
if errorlevel 1 goto :promote_fail

echo [build-private] BUILD AND PROMOTE OK: %EXE_PATH%
exit /b 0

:promote_fail
if exist "%TMP_EXE%" del /f /q "%TMP_EXE%" >nul 2>&1
if exist "%TMP_HASH%" del /f /q "%TMP_HASH%" >nul 2>&1
echo [build-private] ERROR: promotion or post-check failed; attempting rollback...
set "RB_ERR=0"
if exist "%BAK_EXE%" (
  copy /y "%BAK_EXE%" "%EXE_PATH%" >nul || set "RB_ERR=1"
)
if exist "%BAK_HASH%" (
  copy /y "%BAK_HASH%" "%HASH_PATH%" >nul || set "RB_ERR=1"
)
if "%RB_ERR%"=="1" (
  echo [build-private] ERROR: rollback restore failed. Manual recovery required.
  exit /b 43
)
if exist "%BAK_EXE%" if not exist "%BAK_HASH%" (
  rem No backed-up hash (previous binary had none): regenerate it from the
  rem restored binary instead of leaving the failed build's hash behind.
  node -e "const fs=require('fs'),c=require('crypto');const [exe,hashFile]=process.argv.slice(1);fs.writeFileSync(hashFile,c.hash('sha256',fs.readFileSync(exe)).toUpperCase()+'\n','ascii');" "%EXE_PATH%" "%HASH_PATH%" || set "RB_ERR=1"
)
if "%RB_ERR%"=="1" (
  echo [build-private] ERROR: rollback hash regeneration failed.
  exit /b 43
)
if exist "%BAK_EXE%" if exist "%HASH_PATH%" (
  node -e "const fs=require('fs'),c=require('crypto');const [exe,hashFile]=process.argv.slice(1);const actual=c.hash('sha256',fs.readFileSync(exe)).toUpperCase();const expected=fs.readFileSync(hashFile,'utf8').trim().toUpperCase();if(actual!==expected)throw Error('rollback hash mismatch');" "%EXE_PATH%" "%HASH_PATH%"
  if errorlevel 1 (
    echo [build-private] ERROR: rollback checksum mismatch after promote failure.
    exit /b 43
  )
)
echo [build-private] Rollback attempted and verified. Verify previous binary before restart.
exit /b 42

:rollback
if not exist "%BAK_EXE%" (
  echo [build-private] ERROR: no backup found at %BAK_EXE%.
  exit /b 50
)
copy /y "%BAK_EXE%" "%EXE_PATH%" >nul || (
  echo [build-private] ERROR: failed to restore %EXE_PATH% from backup.
  exit /b 51
)
if exist "%BAK_HASH%" (
  copy /y "%BAK_HASH%" "%HASH_PATH%" >nul || (
    echo [build-private] ERROR: failed to restore %HASH_PATH% from backup.
    exit /b 52
  )
)
if not exist "%BAK_HASH%" (
  rem No backed-up hash: regenerate from the restored binary rather than
  rem verifying against the promoted build's stale hash file.
  node -e "const fs=require('fs'),c=require('crypto');const [exe,hashFile]=process.argv.slice(1);fs.writeFileSync(hashFile,c.hash('sha256',fs.readFileSync(exe)).toUpperCase()+'\n','ascii');" "%EXE_PATH%" "%HASH_PATH%"
  if errorlevel 1 (
    echo [build-private] ERROR: rollback hash regeneration failed.
    exit /b 53
  )
)
node -e "const fs=require('fs'),c=require('crypto');const [exe,hashFile]=process.argv.slice(1);const actual=c.hash('sha256',fs.readFileSync(exe)).toUpperCase();const expected=fs.readFileSync(hashFile,'utf8').trim().toUpperCase();if(actual!==expected)throw Error('rollback hash mismatch');" "%EXE_PATH%" "%HASH_PATH%"
if errorlevel 1 (
  echo [build-private] ERROR: rollback checksum mismatch.
  exit /b 53
)
echo [build-private] ROLLBACK OK: %EXE_PATH%
exit /b 0
