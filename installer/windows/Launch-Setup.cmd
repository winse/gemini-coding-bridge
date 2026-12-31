@echo off
setlocal
set "LOCAL_HOST=%~dp0gcb-host.exe"
set "REPO_HOST=%~dp0..\..\host\target\release\gcb-host.exe"
set "INSTALLED_HOST=%LOCALAPPDATA%\GeminiCodingBridge\gcb-host.exe"

if exist "%LOCAL_HOST%" (
    if "%~1"=="" (start "" "%LOCAL_HOST%" --gui) else (start "" "%LOCAL_HOST%" %*)
    exit /b 0
)
if exist "%REPO_HOST%" (
    if "%~1"=="" (start "" "%REPO_HOST%" --gui) else (start "" "%REPO_HOST%" %*)
    exit /b 0
)
if exist "%INSTALLED_HOST%" (
    if "%~1"=="" (start "" "%INSTALLED_HOST%" --gui) else (start "" "%INSTALLED_HOST%" %*)
    exit /b 0
)

echo [Gemini Coding Bridge] 未找到 gcb-host.exe。
echo 请先在 host 目录执行: cargo build --release --bin gcb-host
pause
exit /b 1
