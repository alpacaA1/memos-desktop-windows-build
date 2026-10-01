@echo off
setlocal
cd /d "%~dp0.."

if not exist "node_modules\.bin\tauri.cmd" (
  echo Missing project dependencies. Run npm ci in this folder first.
  exit /b 1
)
where cargo >nul 2>&1
if errorlevel 1 (
  echo Rust/Cargo is missing. See WINDOWS_SYNC_VALIDATION.md.
  exit /b 1
)
where curl.exe >nul 2>&1
if errorlevel 1 (
  echo System curl.exe is missing. WebDAV sync cannot run.
  exit /b 1
)

call "node_modules\.bin\tauri.cmd" build --debug --no-bundle --config "%CD%\src-tauri\tauri.windows.preview.conf.json"
if errorlevel 1 exit /b 1

set "USERPROFILE=%TEMP%\memos-sync-preview-windows"
set "HOME="
if not exist "%USERPROFILE%\Documents" mkdir "%USERPROFILE%\Documents"
if not exist "src-tauri\target\debug\memos-desktop.exe" (
  echo Preview binary was not created.
  exit /b 1
)

echo Starting isolated Windows preview. Its app ID and default Markdown folder differ from the installed app.
echo Close the app to return to this terminal.
"%CD%\src-tauri\target\debug\memos-desktop.exe"
exit /b %errorlevel%
