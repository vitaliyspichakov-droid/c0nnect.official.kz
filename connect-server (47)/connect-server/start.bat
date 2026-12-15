@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist node_modules call npm install --omit=dev
set FAILS=0
:loop
set T0=%TIME%
node server.js
if errorlevel 1 (set /a FAILS+=1) else (exit /b 0)
if %FAILS% GEQ 5 (echo Server keeps crashing. Check the error above. & pause & exit /b 1)
echo Server stopped. Restarting in 3 seconds. Close this window to exit.
timeout /t 3 >nul
goto loop
