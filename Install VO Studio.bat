@echo off
title VO Studio setup
cd /d "%~dp0"
echo.
echo  VO Studio setup
echo  ---------------
echo.

where node >nul 2>nul
if errorlevel 1 (
  echo  Node.js is not installed. Installing it with winget...
  winget install -e --id OpenJS.NodeJS.LTS
  echo.
  echo  Node.js installed. Close this window and run the installer
  echo  again so the new PATH takes effect.
  pause
  exit /b
)
echo  [ok] Node.js

where ffmpeg >nul 2>nul
if errorlevel 1 (
  echo  FFmpeg is not installed. Installing it with winget...
  winget install -e --id Gyan.FFmpeg
  echo.
  echo  FFmpeg installed. Close this window and run the installer
  echo  again so the new PATH takes effect.
  pause
  exit /b
)
echo  [ok] FFmpeg

node vo-studio.mjs --setup
if errorlevel 1 (
  echo.
  echo  Setup did not finish, see the message above.
  pause
  exit /b
)
echo  [ok] DeepFilterNet

powershell -NoProfile -Command "$ws=New-Object -ComObject WScript.Shell; $l=$ws.CreateShortcut([Environment]::GetFolderPath('Desktop')+'\VO Studio.lnk'); $l.TargetPath='%~dp0VO Studio.bat'; $l.WorkingDirectory='%~dp0'; $l.Description='VO Studio'; $l.Save()"
echo  [ok] Desktop shortcut

echo.
echo  Done. Double-click "VO Studio" on your Desktop to start recording.
echo.
pause
