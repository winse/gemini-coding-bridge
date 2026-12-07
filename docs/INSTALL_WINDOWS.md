# Windows 11 一站式初始化注册、固定扩展 ID 与连接指南

本文档对应 `docs/SPEC.md` 第 04 节与 `P0-01` / `P3-01` 验收要求，说明如何在 Windows 11 桌面环境中通过 **一页式初始化配置台** 完成环境准备核对、参数填写、Native Host 注册、工作区预授权与实时握手验证（无需管理员权限，零后台监听端口）。

## 1. 构建产物准备

### 1.1 构建 Chrome MV3 扩展

```powershell
cd extension
npm install
# 可选：注入固定 RSA 公钥以获得恒定 32 位 Chrome 扩展 ID
# $env:GCB_EXTENSION_PUBLIC_KEY = "<Base64PublicKey>"
npm run build
```

构建完成后，扩展目录位于 `extension/.output/chrome-mv3/`（包含侧边栏 `sidepanel.html` 与一站式初始化注册页 `setup.html`）。

### 1.2 构建 Rust Native Host

```powershell
cd host
cargo build --release
```

编译产物位于 `host/target/release/gcb-host.exe`（单文件原生程序，自带 `register` / `doctor` / `unregister` 初始化子命令与 `stdio` Native Messaging 守护模式）。

## 2. 推荐方式一：浏览器内置「一站式初始化配置台」（`setup.html`）

1. 打开 Chrome 访问 `chrome://extensions`，开启右上角 **开发者模式**，点击 **加载已解压的扩展程序** 选择 `extension/.output/chrome-mv3`。
2. 首次安装加载后，浏览器会自动弹出 **Gemini Coding Bridge · 一站式初始化配置台**（也可随时在侧边栏顶部点击 **初始化向导** 打开）。
3. 在同一页面内集中核对并填写全部初始化项：
   - **准备工作状态核对**：自动展示浏览器 MV3 内核、`stdio` 零监听端口模型与 HKCU 免管理员权限状态。
   - **1. Chrome 扩展固定 ID**：自动读取并回填当前运行的 32 位小写扩展 ID（`a-p`，严格拦截通配符 `*`）。
   - **2. 本地 `gcb-host.exe` 路径**：支持一键切换 `.\host\target\release\gcb-host.exe` 编译目录或 `%LOCALAPPDATA%\GeminiCodingBridge\gcb-host.exe` 默认安装目录。
   - **3. 初始授权本地项目路径（选填）**：填写后可在注册 Native Host 的同时一步将该目录加入工作区白名单。
   - **4. 默认安全权限模式与策略**：选择 `Ask` / `Edit（推荐）` / `Agent` 模式、预批准命令签名、`autoSend` 开关与云端传输知情确认。
4. 点击右侧 **复制当前初始化指令**（或下载 `gcb-init-setup.ps1`），在 PowerShell 中粘贴回车即可自动复制二进制、生成 `com.geminicoding.bridge.json`、写入 `HKCU\Software\Google\Chrome\NativeMessagingHosts\com.geminicoding.bridge` 并执行 `doctor` 自检。
5. 回到同一配置页点击 **1. 检测 Host 握手**，顶部 4 枚状态徽章（`1. 扩展已就绪` → `2. 参数已填妥` → `3. Host 已握手` → `4. 项目已授权`）全部变绿后，点击右上角 **保存并打开 Gemini 网页端 →** 即可开始使用。

## 3. 推荐方式二：Windows 桌面端单窗口图形配置器（`Launch-Setup.cmd`）

如果希望直接在 Windows 桌面原生窗口中完成配置：

1. 双击运行 `installer\windows\Launch-Setup.cmd`（内部以 STA 模式启动 `Setup-GUI.ps1` WinForms 单窗口配置器）。
2. 在窗口内点击 **粘贴剪贴板** 填入 32 位 Chrome 扩展 ID，按需浏览选择 `gcb-host.exe` 与初始授权项目文件夹。
3. 点击 **一键安装、写入 HKCU 注册表并自检**，下方日志框会即时展示 `register` 与 `doctor` JSON 诊断结果。

## 4. 命令行自注册与诊断（CLI / Inno Setup）

`gcb-host.exe` 原生内置免脚本自注册与健康检查命令：

```powershell
# 一行命令完成清单写入、HKCU 注册表登记与初始工作区授权
.\host\target\release\gcb-host.exe register `
  --extension-id "<你的32位扩展ID>" `
  --workspace "D:\workspace\my-project"

# 检查清单合法性、可执行文件与 HKCU 注册表状态
.\host\target\release\gcb-host.exe doctor
```

发行版安装包可通过 Inno Setup 6 编译 `ISCC.exe .\installer\windows\installer.iss` 生成普通用户权限安装程序。

## 5. 卸载与清理本地记录

```powershell
# 方式 1：使用 gcb-host CLI 卸载（加 --purge 同时清理日志与授权记录）
%LOCALAPPDATA%\GeminiCodingBridge\gcb-host.exe unregister

# 方式 2：使用 PowerShell 卸载脚本
.\installer\windows\unregister-host.ps1 -PurgeData
```
