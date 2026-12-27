@echo off
color 2
echo Nova Bot Beta v0.1
timeout /t 1 >nul
color 4
cd /d "%~dp0"
where node >nul 2>nul || (echo Zainstaluj Node.js 22 lub nowszy z nodejs.org & pause & exit /b)
if not exist node_modules\electron call npm install
call npm start || pause