@echo off
setlocal
set "REPO_SETUP=%~dp0..\..\host\target\release\gcb-setup.exe"
set "REPO_HOST=%~dp0..\..\host\target\release\gcb-host.exe"
set "LOCAL_SETUP=%~dp0gcb-setup.exe"
set "LOCAL_HOST=%~dp0gcb-host.exe"
set "INSTALLED_SETUP=%LOCALAPPDATA%\GeminiCodingBridge\gcb-setup.exe"
set "INSTALLED_HOST=%LOCALAPPDATA%\GeminiCodingBridge\gcb-host.exe"

if exist "%REPO_SETUP%" (
    start "" "%REPO_SETUP%" %*
    exit /b 0
)
if exist "%REPO_HOST%" (
    start "" "%REPO_HOST%" setup %*
    exit /b 0
)
if exist "%LOCAL_SETUP%" (
    start "" "%LOCAL_SETUP%" %*
    exit /b 0
)
if exist "%LOCAL_HOST%" (
    start "" "%LOCAL_HOST%" setup %*
    exit /b 0
)
if exist "%INSTALLED_SETUP%" (
    start "" "%INSTALLED_SETUP%" %*
    exit /b 0
)
if exist "%INSTALLED_HOST%" (
    start "" "%INSTALLED_HOST%" setup %*
    exit /b 0
)

echo [Gemini Coding Bridge] 未找到 gcb-host.exe / gcb-setup.exe。
echo 请先在 host 目录执行: cargo build --release --bin gcb-host
pause
exit /b 1
