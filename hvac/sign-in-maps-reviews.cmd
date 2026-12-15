@echo off
setlocal
set "reviewChrome=%ProgramFiles%\Google\Chrome\Application\chrome.exe"
if not exist "%reviewChrome%" set "reviewChrome=%ProgramFiles(x86)%\Google\Chrome\Application\chrome.exe"
if not exist "%reviewChrome%" set "reviewChrome=%LocalAppData%\Google\Chrome\Application\chrome.exe"
if not exist "%reviewChrome%" (
  echo Google Chrome was not found.
  pause
  exit /b 1
)
start "" "%reviewChrome%" --user-data-dir="%LocalAppData%\GoogleMapsReviewExport\Chrome" --new-window "https://www.google.com/maps?cid=16576345824736155575"
