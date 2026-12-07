# Windows 11 安装、固定扩展 ID 配置与连接指南

本文档对应 `docs/SPEC.md` 第 04 节与 `P0-01` / `P3-01` 验收要求，说明如何在干净的 Windows 11 桌面环境中构建、注册、验证与卸载 **Gemini Coding Bridge**（无需管理员权限，无任何后台监听端口）。

## 1. 构建产物

### 1.1 构建 Chrome MV3 扩展

```powershell
cd extension
npm install
# 可选：开发阶段注入固定 RSA 公钥以获得恒定 32 位 Chrome 扩展 ID
# $env:GCB_EXTENSION_PUBLIC_KEY = "<Base64PublicKey>"
npm run build
```

构建完成后，扩展目录位于 `extension/.output/chrome-mv3/`。

### 1.2 构建 Rust Native Host（或使用安装包）

```powershell
cd host
cargo build --release
```

编译产物位于 `host/target/release/gcb-host.exe`（单文件原生可执行程序，目标机运行时无需安装 Rust、Python 或 Node.js）。

## 2. 在 Chrome 中加载扩展并获取固定扩展 ID

1. 打开 Chrome 浏览器，访问 `chrome://extensions`。
2. 开启右上角 **开发者模式（Developer mode）**。
3. 点击 **加载已解压的扩展程序（Load unpacked）**，选择 `extension/.output/chrome-mv3` 目录。
4. 复制卡片上显示的 32 位小写扩展 ID（例如 `abcdefghijklmnopabcdefghijklmnop`，字符范围 `a-p`）。

## 3. 注册本地 Native Host（无管理员权限 HKCU 模式）

### 方式 A：使用 PowerShell 脚本一键注册（开发/便携安装）

```powershell
.\installer\windows\register-host.ps1 `
  -ExtensionId "<你的32位扩展ID>" `
  -HostExePath ".\host\target\release\gcb-host.exe"
```

该脚本将：
- 校验 32 位扩展 ID 格式（严禁使用通配符 `*`）；
- 在 `%LOCALAPPDATA%\GeminiCodingBridge\com.geminicoding.bridge.json` 写入 Native Host 清单；
- 在当前用户注册表 `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.geminicoding.bridge` 登记清单绝对路径。

### 方式 B：构建并运行 Inno Setup 安装包（发行安装）

使用 Inno Setup 6 编译 `installer/windows/installer.iss`：

```powershell
ISCC.exe .\installer\windows\installer.iss
```

生成的 `GeminiCodingBridge-Host-Setup-v0.1.0.exe` 支持普通用户权限（`PrivilegesRequired=lowest`）安装、输入扩展 ID 自动生成清单及覆盖升级。

## 4. 验证 Chrome 握手连接

1. 打开 `https://gemini.google.com/app`。
2. 点击 Chrome 工具栏上的 **Gemini Coding Bridge** 图标打开右侧 Side Panel。
3. 点击面板上的 **检测连接**，状态指示灯将变为绿色 `● 本地已连接`。
4. 点击 **切换项目 → 选择新目录...**，在弹出的 Windows 原生文件夹选择对话框中选定目标项目目录完成授权。

## 5. 卸载与清理本地记录

```powershell
# 仅移除注册表项与程序（保留本地项目授权与审计日志）
.\installer\windows\unregister-host.ps1

# 彻底卸载并清空 %LOCALAPPDATA%\GeminiCodingBridge 全部日志与授权记录
.\installer\windows\unregister-host.ps1 -PurgeData
```
