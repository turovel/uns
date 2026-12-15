@echo off
setlocal
chcp 65001 >nul
node "%~dp0export-maps-reviews.mjs"
pause
