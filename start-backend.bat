@echo off
chcp 65001 >nul
title Muse Agent Backend
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start-backend.ps1"
if %ERRORLEVEL% neq 0 (
    echo.
    echo [LOI] Khong the khoi dong backend. Xem thong bao phia tren.
    pause
    exit /b %ERRORLEVEL%
)
echo.
echo Hay bam "Ket noi lai" trong cua so Muse Agent tren VS Code.
pause
