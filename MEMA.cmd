@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title MEMA
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\launch-windows.ps1" %*
set "MEMA_EXIT=%ERRORLEVEL%"
if not "%MEMA_EXIT%"=="0" pause
exit /b %MEMA_EXIT%
