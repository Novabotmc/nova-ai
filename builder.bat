@echo off
cd /d "%~dp0"
call npm install || (pause & exit /b)
call npx --yes electron-builder@26.18.1 --win nsis --publish never || (pause & exit /b)
echo Gotowe: dist\NovaAI-Setup.exe
pause
