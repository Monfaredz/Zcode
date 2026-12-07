@echo off
title Z Code UI
cd /d "%~dp0"

rem چون پیام‌های فارسی داخل بلوک‌های if در cmd به‌هم می‌ریزد،
rem کل پیام‌ها انگلیسی ماند و فقط کد ASCII استفاده شده.
set "PORT=8080"
set "BUSY="

rem اگر پورت اشغال بود، یک پورت آزاد بعدی پیدا کن
netstat -ano | findstr "LISTENING" | findstr ":%PORT%" >nul && set "BUSY=1"

if defined BUSY (
  for %%n in (8081 8082 8083 8084 8085 8090 9000) do (
    netstat -ano | findstr "LISTENING" | findstr ":%%n " >nul || (
      set "PORT=%%n"
      goto :portok
    )
  )
  echo [X] No free port found.
  pause
  exit /b 1
)
:portok

echo ============================================
echo    Z Code UI  -  Unified Media WebUI
echo ============================================
echo.

where node >nul 2>&1
if errorlevel 1 (
  echo [X] Node.js not found!
  echo     Install it from https://nodejs.org then run this file again.
  echo.
  pause
  exit /b 1
)

echo [OK] Node.js found.
echo [..] Port in use: %PORT%
echo [..] Opening http://localhost:%PORT%/
echo.
echo     Press Ctrl+C to stop the server.
echo ============================================
echo.

start "" "http://localhost:%PORT%/"

node server.js

echo.
echo Server stopped.
pause