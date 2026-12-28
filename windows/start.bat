@echo off
cd /d "%~dp0"
if not exist config.json (
  echo config.json not found - creating it from config.example.json
  copy /y config.example.json config.json >nul
  echo Set the entry address and login page in the web UI: http://127.0.0.1:18090/
)
node src\main.js --config config.json
pause
