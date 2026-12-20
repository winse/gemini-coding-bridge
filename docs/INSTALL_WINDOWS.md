# Windows 11 一站式初始化注册、固定扩展 ID 与连接指南

本文档对应 `docs/SPEC.md` 第 04 节与 `P0-01` / `P3-01` 验收要求，说明如何在 Windows 11 桌面环境中通过 **一页式初始化配置台** 完成环境准备核对、参数填写、Native Host 注册、工作区预授权与实时握手验证（无需管理员权限，零后台监听端口）。

## 1. 构建产物准备

### 1.1 构建 Chrome MV3 扩展（支持三种编译模式）

```powershell
cd extension
npm install
# 官方三风味已内置固定 RSA 公钥与确定性 32 位扩展 ID（免手抄绑定）；
# 仅需自定义私钥/公钥时才需设置 $env:GCB_EXTENSION_PUBLIC_KEY = "<Base64PublicKey>"

# 按需选择一种编译模式（输出到 extension/.output/chrome-mv3/）：
npm run build            # 默认 google 模式：Gemini Web + Google AI Studio (ffhibmpikdoknekccejhjabgkmjmaplm)
# npm run build:chatgpt  # 仅 ChatGPT Web (ajjkajddpkkbfknjndjgilnjgdgodlia)
# npm run build:all      # 三平台全量 (iggckbceopfedelaaghgppeejbdfdolc)

# 或一键同时产出三套独立目录与 ZIP：
# npm run zip:flavors    # -> .output/{google,chatgpt,all}/chrome-mv3 及对应 ZIP
# npm run zip:store:google # Chrome Web Store 上架用无 key 包
```

构建完成后，单模式扩展目录位于 `extension/.output/chrome-mv3/`（三模式批量构建位于 `extension/.output/{google,chatgpt,all}/chrome-mv3/`），包含工作台 `workbench.html`、侧边栏 `sidepanel.html` 与一站式初始化注册页 `setup.html`。

### 1.2 构建 Rust Native Host 与桌面初始化工具

```powershell
cd host
cargo build --release --bin gcb-host --bin gcb-setup
```

编译产物：
- `host/target/release/gcb-setup.exe`：Rust 原生桌面初始化与一键绑定工具（Win32 GUI，无需 PowerShell 或终端命令）。
- `host/target/release/gcb-host.exe`：`stdio` Native Messaging 本地守护进程（同时自带 `register` / `doctor` / `unregister` CLI 子命令）。

## 2. 推荐方式：Rust 原生桌面初始化工具（`gcb-setup.exe`）一键绑定

无需拷贝或执行任何 PowerShell / CLI 命令，两步即可完成全部初始化：

1. 打开 Chrome 访问 `chrome://extensions`，开启右上角 **开发者模式**，加载 `extension/.output/chrome-mv3`（或解压后的官方三风味扩展目录）。
2. 双击运行 `host\target\release\gcb-setup.exe`（或 `installer\windows\Launch-Setup.cmd` / `GeminiCodingBridge-Host-Setup-v*.exe`），在桌面控制中心一站式完成：
   - **卡片 1 · Native Host 与 Chrome 扩展零拷贝绑定**：官方三风味扩展可直接**留空扩展 ID**（或按需粘贴自定义/商店版 32 位 ID），点击 **一键绑定并初始化 Host**，自动完成二进制同步部署、写入包含全部三风味固定 ID 的 `com.geminicoding.bridge.json` 清单、登记 HKCU 免提权注册表与环境自检。
   - **卡片 2 · GCB Dock 外部 Agent 协同与独立小号 Chrome**：可点击 **一键初始化独立 Chrome Profile**（生成 `~/.gcb/chrome-profile` 与防休眠启动脚本），勾选需要接入的外部宿主（Antigravity / Cursor / Codex CLI / Claude Code），点击 **一键写入 / 更新外部 Agent Dock 配置**。
   - **卡片 3 · 已授权本地项目目录管理**：可视化查看所有已授权目录、添加工程或顶层父目录、一键切换「子目录自动收窄派发」或撤销授权（未提前添加的目录在首次派活时也会自动弹窗确认加入）。
   - **卡片 4 · 浏览器后台常驻与防休眠节流**：一键复制 `chrome://settings/performance` 或 `edge://settings/system` 与当前编译模式对应域名（`gemini.google.com` / `aistudio.google.com` / `chatgpt.com`）加入白名单，关闭节能/效率模式，防止切后台时流式生成被浏览器冻结。
4. 回到浏览器扩展 **初始化与配置页（`setup.html`）** 或侧边栏 **设置**，还可按需微调 **第一次会话（Round 1）启动注入内容**（技术栈/2层目录树、Git 分支状态、`AGENTS.md`/`GEMINI.md`/`CLAUDE.md` 项目规范、本地 MCP 工具摘要）、默认执行权限档位以及 Dock 后台并发标签页数。

## 3. 命令行自注册与诊断（CLI / Inno Setup）

`gcb-host.exe` 原生内置免脚本自注册与健康检查命令：

```powershell
# 一行命令零拷贝自动绑定全部三风味固定 ID、登记 HKCU 注册表并可选授权初始工作区
.\host\target\release\gcb-host.exe register --workspace "D:\workspace\my-project"

# 如需额外绑定自定义/商店版 32 位扩展 ID，可追加 --extension-id "<32位ID>"

# 检查清单合法性、可执行文件、HKCU 注册表并一键自愈修复（可加 --connect-agents 自动接入已检测 IDE）
.\host\target\release\gcb-host.exe doctor --fix

# 一键初始化独立小号 Chrome 隔离配置目录与防休眠启动脚本
.\host\target\release\gcb-setup.exe init-profile --bind-agent auto
```

发行版安装包可通过 Inno Setup 6 编译 `ISCC.exe .\installer\windows\installer.iss` 生成普通用户权限安装程序。

## 4. 卸载与清理本地记录

```powershell
# 方式 1：使用 gcb-host CLI 卸载（加 --purge 同时清理日志与授权记录）
%LOCALAPPDATA%\GeminiCodingBridge\gcb-host.exe unregister

# 方式 2：使用 PowerShell 卸载脚本
.\installer\windows\unregister-host.ps1 -PurgeData
```
