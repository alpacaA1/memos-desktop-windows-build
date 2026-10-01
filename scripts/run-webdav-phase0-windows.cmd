@echo off
setlocal
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js 18 or newer is required to run this verification script.
  echo No software was installed or changed.
  pause
  exit /b 1
)

echo Checking the test data uploaded from the Mac...
node "%~dp0webdav-phase0.mjs" --verify memos-test-9a038573955a
if errorlevel 1 (
  pause
  exit /b 1
)

echo.
echo Checking upload and download from this Windows computer...
node "%~dp0webdav-phase0.mjs"
set "result=%errorlevel%"
pause
exit /b %result%
