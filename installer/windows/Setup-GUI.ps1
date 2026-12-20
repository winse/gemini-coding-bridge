# Gemini Coding Bridge - Windows 11 桌面端一页式图形初始化配置向导 (WinForms STA)
# 双击 Launch-Setup.cmd 启动：在一个窗口内完成环境检查、扩展目录定位、32位扩展ID填写、初始项目授权与 HKCU 注册。

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$RepoRoot = [System.IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\.."))
$DefaultReleaseExe = Join-Path $RepoRoot "host\target\release\gcb-host.exe"
$DefaultInstalledExe = Join-Path $env:LOCALAPPDATA "GeminiCodingBridge\gcb-host.exe"
$DefaultExtUnpacked = Join-Path $RepoRoot "extension\.output\chrome-mv3"
$InitialExeGuess = if (Test-Path -LiteralPath $DefaultReleaseExe) { $DefaultReleaseExe } else { $DefaultInstalledExe }

$Form = New-Object System.Windows.Forms.Form
$Form.Text = "Gemini Coding Bridge · 一站式初始化注册配置器"
$Form.Size = New-Object System.Drawing.Size(680, 560)
$Form.StartPosition = "CenterScreen"
$Form.FormBorderStyle = "FixedDialog"
$Form.MaximizeBox = $false
$Form.BackColor = [System.Drawing.Color]::FromArgb(18, 22, 33)
$Form.ForeColor = [System.Drawing.Color]::FromArgb(238, 242, 249)
$Form.Font = New-Object System.Drawing.Font("Microsoft YaHei UI", 9.5)

function New-Label([string]$Text, [int]$X, [int]$Y, [int]$W = 620, [int]$H = 22, $Color = $null) {
    $lbl = New-Object System.Windows.Forms.Label
    $lbl.Text = $Text
    $lbl.Location = New-Object System.Drawing.Point($X, $Y)
    $lbl.Size = New-Object System.Drawing.Size($W, $H)
    if ($Color) { $lbl.ForeColor = $Color }
    return $lbl
}

function New-TextBox([string]$Value, [int]$X, [int]$Y, [int]$W = 510) {
    $tb = New-Object System.Windows.Forms.TextBox
    $tb.Text = $Value
    $tb.Location = New-Object System.Drawing.Point($X, $Y)
    $tb.Size = New-Object System.Drawing.Size($W, 26)
    $tb.BackColor = [System.Drawing.Color]::FromArgb(12, 15, 24)
    $tb.ForeColor = [System.Drawing.Color]::FromArgb(235, 240, 250)
    $tb.BorderStyle = "FixedSingle"
    return $tb
}

function New-Button([string]$Text, [int]$X, [int]$Y, [int]$W = 100, [int]$H = 28, [bool]$Primary = $false) {
    $btn = New-Object System.Windows.Forms.Button
    $btn.Text = $Text
    $btn.Location = New-Object System.Drawing.Point($X, $Y)
    $btn.Size = New-Object System.Drawing.Size($W, $H)
    $btn.FlatStyle = "Flat"
    if ($Primary) {
        $btn.BackColor = [System.Drawing.Color]::FromArgb(79, 124, 255)
        $btn.ForeColor = [System.Drawing.Color]::White
    } else {
        $btn.BackColor = [System.Drawing.Color]::FromArgb(30, 36, 52)
        $btn.ForeColor = [System.Drawing.Color]::FromArgb(220, 228, 242)
    }
    return $btn
}

# 1. 顶部准备工作状态区
$Header = New-Label "准备工作与本地 Native Host 初始化注册（普通用户 HKCU 免管理员权限）" 22 16 620 24 ([System.Drawing.Color]::FromArgb(130, 170, 255))
$Header.Font = New-Object System.Drawing.Font("Microsoft YaHei UI", 10.5, [System.Drawing.FontStyle]::Bold)
$Form.Controls.Add($Header)

$ExtBuiltStatus = if (Test-Path -LiteralPath (Join-Path $DefaultExtUnpacked "manifest.json")) { "✓ 已就绪 ($DefaultExtUnpacked)" } else { "○ 未构建 (请执行 cd extension && npm run build)" }
$PrepInfo = New-Label "步骤 A：在 Chrome 打开 chrome://extensions 加载扩展目录 → $ExtBuiltStatus" 22 46 510 22 ([System.Drawing.Color]::FromArgb(165, 176, 196))
$Form.Controls.Add($PrepInfo)

$BtnOpenExtFolder = New-Button "打开扩展目录" 540 42 105 26 $false
$BtnOpenExtFolder.Add_Click({
    $target = if (Test-Path -LiteralPath $DefaultExtUnpacked) { $DefaultExtUnpacked } else { $RepoRoot }
    Start-Process explorer.exe -ArgumentList $target
})
$Form.Controls.Add($BtnOpenExtFolder)

# 2. 集中填写表单
$Form.Controls.Add((New-Label "1. Chrome 扩展固定 ID（选填，留空自动绑定官方三风味固定 ID；自定义/商店版请填 32 位 a-p）：" 22 82))
$TxtExtId = New-TextBox "" 22 106 510
$Form.Controls.Add($TxtExtId)

$BtnPasteId = New-Button "粘贴剪贴板" 540 105 105 26 $false
$BtnPasteId.Add_Click({
    $clip = [System.Windows.Forms.Clipboard]::GetText()
    if ($clip) { $TxtExtId.Text = $clip.Trim() }
})
$Form.Controls.Add($BtnPasteId)

$Form.Controls.Add((New-Label "2. gcb-host.exe 源文件路径（自动复制到 %LOCALAPPDATA%\GeminiCodingBridge）：" 22 144))
$TxtHostExe = New-TextBox $InitialExeGuess 22 168 510
$Form.Controls.Add($TxtHostExe)

$BtnBrowseExe = New-Button "浏览 EXE..." 540 167 105 26 $false
$BtnBrowseExe.Add_Click({
    $ofd = New-Object System.Windows.Forms.OpenFileDialog
    $ofd.Filter = "Executable (gcb-host.exe)|*.exe"
    if ($ofd.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
        $TxtHostExe.Text = $ofd.FileName
    }
})
$Form.Controls.Add($BtnBrowseExe)

$Form.Controls.Add((New-Label "3. 初始授权本地项目目录（选填，填好即同步写入工作区白名单）：" 22 206))
$TxtWorkspace = New-TextBox "" 22 230 510
$Form.Controls.Add($TxtWorkspace)

$BtnBrowseWs = New-Button "选择项目..." 540 229 105 26 $false
$BtnBrowseWs.Add_Click({
    $fbd = New-Object System.Windows.Forms.FolderBrowserDialog
    $fbd.Description = "选择要授权给 Gemini Coding Bridge 的本地代码目录"
    if ($fbd.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
        $TxtWorkspace.Text = $fbd.SelectedPath
    }
})
$Form.Controls.Add($BtnBrowseWs)

$ChkConsent = New-Object System.Windows.Forms.CheckBox
$ChkConsent.Text = "我已知悉：授权项目的读取内容与命令摘要将随会话发送至 Gemini 网页端；本地命令以当前用户权限运行"
$ChkConsent.Checked = $true
$ChkConsent.Location = New-Object System.Drawing.Point(24, 270)
$ChkConsent.Size = New-Object System.Drawing.Size(620, 24)
$ChkConsent.ForeColor = [System.Drawing.Color]::FromArgb(190, 200, 218)
$Form.Controls.Add($ChkConsent)

# 3. 执行与诊断输出区
$BtnRegister = New-Button "一键安装、写入 HKCU 注册表并自检" 22 306 280 34 $true
$BtnDoctor = New-Button "仅运行环境自检 (Doctor)" 314 306 180 34 $false
$BtnUnregister = New-Button "卸载注册项" 506 306 139 34 $false
$Form.Controls.AddRange(@($BtnRegister, $BtnDoctor, $BtnUnregister))

$TxtLog = New-Object System.Windows.Forms.TextBox
$TxtLog.Multiline = $true
$TxtLog.ReadOnly = $true
$TxtLog.ScrollBars = "Vertical"
$TxtLog.Location = New-Object System.Drawing.Point(22, 354)
$TxtLog.Size = New-Object System.Drawing.Size(623, 150)
$TxtLog.BackColor = [System.Drawing.Color]::FromArgb(9, 11, 17)
$TxtLog.ForeColor = [System.Drawing.Color]::FromArgb(180, 230, 195)
$TxtLog.Font = New-Object System.Drawing.Font("Consolas", 9.5)
$TxtLog.Text = "就绪：官方三风味扩展可直接留空扩展 ID，点击「一键安装、写入 HKCU 注册表并自检」零拷贝绑定。"
$Form.Controls.Add($TxtLog)

$BtnRegister.Add_Click({
    try {
        if (-not $ChkConsent.Checked) {
            throw "请先勾选云端数据传输与用户权限知情确认框。"
        }
        $extId = $TxtExtId.Text.Trim()
        if (-not [string]::IsNullOrEmpty($extId) -and ($extId -notmatch '^[a-p]{32}$')) {
            throw "扩展 ID 格式不合法：必须为 32 位小写字母 (a-p)，不允许包含空格或通配符 *（官方三风味请直接留空）。"
        }
        $srcExe = [System.IO.Path]::GetFullPath($TxtHostExe.Text.Trim())
        if (-not (Test-Path -LiteralPath $srcExe -PathType Leaf)) {
            throw "找不到 gcb-host.exe：$srcExe`r`n请先在仓库执行 cd host && cargo build --release"
        }

        $installDir = Join-Path $env:LOCALAPPDATA "GeminiCodingBridge"
        New-Item -ItemType Directory -Force -Path $installDir | Out-Null
        $targetExe = Join-Path $installDir "gcb-host.exe"
        if ($srcExe.ToLowerInvariant() -ne $targetExe.ToLowerInvariant()) {
            Copy-Item -LiteralPath $srcExe -Destination $targetExe -Force
        }

        $argsList = @("register", "--install-dir", $installDir, "--data-dir", $installDir)
        if (-not [string]::IsNullOrEmpty($extId)) {
            $argsList += @("--extension-id", $extId)
        }
        if (-not [string]::IsNullOrWhiteSpace($TxtWorkspace.Text)) {
            $argsList += @("--workspace", $TxtWorkspace.Text.Trim())
        }

        $regOut = & $targetExe @argsList 2>&1 | Out-String
        $docOut = & $targetExe "doctor" "--install-dir" $installDir "--data-dir" $installDir 2>&1 | Out-String
        $TxtLog.ForeColor = [System.Drawing.Color]::FromArgb(110, 235, 165)
        $TxtLog.Text = "[成功] 注册与环境自检全部通过！`r`n--- Register ---`r`n$regOut`r`n--- Doctor ---`r`n$docOut"
    } catch {
        $TxtLog.ForeColor = [System.Drawing.Color]::FromArgb(255, 145, 145)
        $TxtLog.Text = "[错误] $($_.Exception.Message)"
    }
})

$BtnDoctor.Add_Click({
    try {
        $installDir = Join-Path $env:LOCALAPPDATA "GeminiCodingBridge"
        $exe = if (Test-Path -LiteralPath (Join-Path $installDir "gcb-host.exe")) { Join-Path $installDir "gcb-host.exe" } else { $TxtHostExe.Text.Trim() }
        $docOut = & $exe "doctor" "--install-dir" $installDir "--data-dir" $installDir 2>&1 | Out-String
        $TxtLog.ForeColor = [System.Drawing.Color]::FromArgb(190, 220, 255)
        $TxtLog.Text = "--- Doctor 自检报告 ---`r`n$docOut"
    } catch {
        $TxtLog.ForeColor = [System.Drawing.Color]::FromArgb(255, 145, 145)
        $TxtLog.Text = "[自检失败] $($_.Exception.Message)"
    }
})

$BtnUnregister.Add_Click({
    try {
        & (Join-Path $PSScriptRoot "unregister-host.ps1")
        $TxtLog.ForeColor = [System.Drawing.Color]::FromArgb(240, 200, 120)
        $TxtLog.Text = "[已卸载] 已移除 HKCU 注册项与本地清单文件（保留工作区与日志记录）。"
    } catch {
        $TxtLog.ForeColor = [System.Drawing.Color]::FromArgb(255, 145, 145)
        $TxtLog.Text = "[卸载异常] $($_.Exception.Message)"
    }
})

[void]$Form.ShowDialog()
