# Gemini Coding Bridge 一键初始化注册脚本 (Windows 11 · 当前用户 HKCU 无需管理员权限)
$ErrorActionPreference = "Stop"
$InstallDir = $env:LOCALAPPDATA + '\GeminiCodingBridge'
$SourceExe = [System.IO.Path]::GetFullPath(('E:\winsegit\gemini-coding-bridge\host\target\release\gcb-host.exe'))
if (-not (Test-Path -LiteralPath $SourceExe -PathType Leaf)) {
  throw "未找到 gcb-host.exe: $SourceExe （请先执行 cd host && cargo build --release 或检查路径）"
}
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$TargetExe = Join-Path $InstallDir "gcb-host.exe"
if ($SourceExe.ToLowerInvariant() -ne $TargetExe.ToLowerInvariant()) {
  Copy-Item -LiteralPath $SourceExe -Destination $TargetExe -Force
}
& $TargetExe 'register' '--extension-id' 'lefoamfogedkpmjmcnchcpfkjdeogbpm' '--install-dir' $InstallDir '--data-dir' $InstallDir
& $TargetExe 'doctor' '--install-dir' $InstallDir '--data-dir' $InstallDir
Write-Host "`n[完成] 本地 Native Host 注册与自检通过！请切回浏览器初始化页面点击「检测 Host 握手」。" -ForegroundColor Green