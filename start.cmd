@echo off
set "PATH=D:\ai\node\node-v24.22.0-win-x64;%PATH%"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start.ps1" %*
if errorlevel 1 pause
