@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0.."
node --env-file-if-exists=.env hvac\cli.mjs %*
set "run_status=%errorlevel%"
if "%~1"=="" pause
exit /b %run_status%
