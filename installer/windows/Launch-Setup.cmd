@echo off
chcp 65001 >nul
powershell.exe -NoProfile -ExecutionPolicy Bypass -Sta -File "%~dp0Setup-GUI.ps1"
