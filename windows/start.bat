@echo off
cd /d "%~dp0"
if not exist config.json (
  echo config.json not found. Copy config.example.json to config.json and edit it.
  pause
  exit /b 1
)
node src\main.js --config config.json
pause
