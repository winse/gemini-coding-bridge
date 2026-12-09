@echo off
setlocal
set "REPO_RELEASE=%~dp0..\..\host\target\release\gcb-setup.exe"
set "LOCAL_EXE=%~dp0gcb-setup.exe"
set "INSTALLED_EXE=%LOCALAPPDATA%\GeminiCodingBridge\gcb-setup.exe"

if exist "%REPO_RELEASE%" (
    start "" "%REPO_RELEASE%"
    exit /b 0
)
if exist "%LOCAL_EXE%" (
    start "" "%LOCAL_EXE%"
    exit /b 0
)
if exist "%INSTALLED_EXE%" (
    start "" "%INSTALLED_EXE%"
    exit /b 0
)

echo [Gemini Coding Bridge] 未找到 gcb-setup.exe。
echo 请先在 host 目录执行: cargo build --release --bin gcb-host --bin gcb-setup
pause
exit /b 1
