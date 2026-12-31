# Windows 11 一站式初始化注册、固定扩展 ID 与连接指南

本文档对应 `docs/SPEC.md` 第 04 节与 `P0-01` / `P3-01` 验收要求，说明如何在 Windows 11 桌面环境中通过 **一页式初始化配置台** 完成环境准备核对、参数填写、Native Host 注册、工作区预授权与实时握手验证（无需管理员权限，零后台监听端口）。

## 1. 构建产物准备

### 1.1 构建 Chrome MV3 扩展

```powershell
cd extension
npm install
# 官方扩展已内置固定 RSA 公钥与确定性 32 位扩展 ID（免手抄绑定）；
# 仅需自定义私钥/公钥时才需设置 $env:GCB_EXTENSION_PUBLIC_KEY = "<Base64PublicKey>"

# 官方默认 / Release 模式（输出到 extension/.output/chrome-mv3/）：
npm run build            # google 模式：Gemini Web + Google AI Studio (ffhibmpikdoknekccejhjabgkmjmaplm)

# 本地开发模式：
# npm run build:chatgpt  # 仅 ChatGPT Web (ajjkajddpkkbfknjndjgilnjgdgodlia)
# npm run build:all      # 三平台全量 (iggckbceopfedelaaghgppeejbdfdolc)
# npm run zip:flavors    # CI / 本地验证全部三种编译模式
```

构建完成后，默认扩展目录位于 `extension/.output/chrome-mv3/`，包含工作台 `workbench.html`、侧边栏 `sidepanel.html` 与一站式初始化注册页 `setup.html`。

### 1.2 构建 Rust 单文件本地助手（`gcb-host.exe`，默认交互入口即 Setup GUI）

```powershell
cd host
cargo build --release --bin gcb-host
```

唯一编译产物 `host/target/release/gcb-host.exe` 一体化承担全部职责：
- **双击或在终端无参运行**：默认直接打开 Rust 原生 Win32 Setup 桌面控制中心 GUI（隐藏临时控制台窗口）。
- **由 Chrome 拉起或管道通信**：自动进入 `stdio` Native Messaging 本地守护进程模式。
- **携带子命令**：内置 `install` / `download-extension` / `register` / `unregister` / `doctor` / `install-agent` / `init-profile` / `init-flow-studio` / `authorize-dir` / `mcp-stdio` 全套 CLI。

## 2. 推荐方式：直接运行 `gcb-host.exe` 一站式下载扩展并自动绑定（免填扩展 ID）

无需手动先下载插件再复制 32 位 ID，一切在 `gcb-host.exe` 桌面控制中心内完成，最后只需在 Chrome 点一步：

1. 运行 `GeminiCodingBridge-Setup-v*-windows-x64.exe`（或解压便携版 ZIP 后直接双击 **`gcb-setup.exe`**，安装完成后随时可直接双击 `%LOCALAPPDATA%\GeminiCodingBridge\gcb-host.exe` 重新打开），进入桌面控制中心：
   - **卡片 1 · 一键安装扩展与自动绑定 Host（免填扩展 ID）**：点击 **一键下载扩展并绑定 Host**（支持从 GitHub Releases 自动下载、校验 `SHA256SUMS.txt` 并解压到 `%LOCALAPPDATA%\GeminiCodingBridge\extension`，也支持点击「本地目录（调试）」直接选取本地构建的扩展目录如 `extension\.output\chrome-mv3` 同步导入），同时自动部署 `gcb-host.exe`、写入内置固定扩展 ID 清单并登记 HKCU 免提权注册表。
   - **卡片 2 · GCB Dock 外部 Agent 协同与独立小号 Chrome**：可点击 **初始化独立小号目录**（生成 `~/.gcb/chrome-profile` 与防休眠启动脚本），勾选需要接入的外部宿主（Antigravity / Cursor / Codex CLI / Claude Code），点击 **一键写入外部 Agent Dock 配置**。
   - **卡片 3 · 已授权本地项目目录管理**：可视化查看所有已授权目录、添加工程或顶层父目录、一键切换「子目录自动收窄派发」或撤销授权（未提前添加的目录在首次派活时也会自动弹窗确认加入）。
   - **卡片 4 · 浏览器后台常驻与防休眠节流**：一键复制 `chrome://settings/performance` 或 `edge://settings/system` 与目标域名（`gemini.google.com` / `aistudio.google.com`，本地开发模式可加 `chatgpt.com`）加入白名单，关闭节能/效率模式，防止切后台时流式生成被浏览器冻结。
2. 点击卡片 1 的 **打开目录** / **复制扩展路径**，在 Chrome 访问 `chrome://extensions/` 开启右上角 **开发者模式**，点击 **加载已解压的扩展程序** 选择该目录即可直接连接（官方扩展内置固定 ID，无需填写任何 ID）。
3. 回到浏览器扩展 **初始化与配置页（`setup.html`）** 或侧边栏 **设置**，还可按需微调 **第一次会话（Round 1）启动注入内容**、默认执行权限档位以及 Dock 后台并发标签页数。

## 3. 命令行一站式安装、自注册与诊断（CLI / Inno Setup）

单文件 `gcb-host.exe` 原生内置免脚本安装、扩展下载与健康检查命令：

```powershell
# 一行命令完成部署、从 GitHub Releases 校验下载并解压扩展、自动绑定内置固定 ID
.\host\target\release\gcb-host.exe install --open-dir

# 也可指定本地调试扩展目录或本地 ZIP 导入并绑定
.\host\target\release\gcb-host.exe install --local-dir .\extension\.output\chrome-mv3
.\host\target\release\gcb-host.exe install --zip .\gemini-coding-bridge-extension-v0.3.67-google-chrome.zip

# 仅零拷贝自动绑定内置固定 ID、登记 HKCU 注册表并可选授权初始工作区
.\host\target\release\gcb-host.exe register --workspace "D:\workspace\my-project"

# 检查清单合法性、可执行文件、HKCU 注册表并一键自愈修复（可加 --connect-agents 自动接入已检测 IDE）
.\host\target\release\gcb-host.exe doctor --fix

# 一键初始化独立小号 Chrome 隔离配置目录与防休眠启动脚本
.\host\target\release\gcb-host.exe init-profile --bind-agent auto
```

发行版安装包可通过 Inno Setup 6 编译 `ISCC.exe .\installer\windows\installer.iss` 生成普通用户权限安装程序。

## 4. 卸载与清理本地记录

```powershell
# 方式 1：使用 gcb-host CLI 卸载（加 --purge 同时清理日志与授权记录）
%LOCALAPPDATA%\GeminiCodingBridge\gcb-host.exe unregister

# 方式 2：使用 PowerShell 卸载脚本
.\installer\windows\unregister-host.ps1 -PurgeData
```
