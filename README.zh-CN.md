# Gemini Coding Bridge

[English](./README.md) | **简体中文**

把 **Google AI Studio**（`aistudio.google.com`）、**ChatGPT 网页版**（`chatgpt.com`）与 **Gemini 网页版**（`gemini.google.com`）统一变成你的**多平台本地三栏编码工作台**，并作为**零 API 成本的后台算力网关（`gcb-dock`）**接入 **Cursor / Claude Code / Codex / Antigravity**。

直接复用现有网页端订阅与免费实验模型额度，无需额外购买 API Key，即可在完整本机工具链环境下查代码、改文件、跑构建测试、审阅集中 Diff、一键 `/undo` 快照回滚，或把独立开发、补测与异构模型交叉审查并发派给浏览器后台标签页处理。

![Gemini Coding Bridge 工作台预览](./docs/assets/workbench-preview.png)

## 与单平台官方本地目录的定位差异

当单平台官方应用（如 Gemini Task 本地目录）已满足临时单会话读写时，可直接用官方原生入口；**Gemini Coding Bridge** 聚焦解决单平台官方客户端**做不到、也不会跨生态提供**的工程场景：

| 维度 | 单平台官方本地目录 | Gemini Coding Bridge | 适用场景差异 |
| :--- | :--- | :--- | :--- |
| **模型与平台覆盖** | 绑定单一官方应用 | **Google AI Studio + ChatGPT Web + Gemini Web** | 单平台限流或需异构模型交叉验证时，一键 `/compact` 跨平台接力续跑 |
| **主力 IDE 协同** | 仅限网页前台手动对话 | **`gcb-dock` 本地 MCP 反向算力调度** | 在 Cursor / Claude Code / Codex 中把子任务并发外包给后台浏览器标签页 |
| **本地执行环境** | 受限沙盒（隔离 `$HOME`，联网命令需逐次审批） | **原生本机进程**（`gcb-host` 完整继承本地开发环境） | 无缝复用本机 `~/.ssh`、私有源凭证、全局工具链缓存与内网服务 |
| **并发与回滚安全网** | 直接原地改写授权目录 | **`SnapshotStore` 一键 `/undo` + 集中 Diff + Git Worktree 隔离** | 多代理并行改码零写锁冲突，独立 Worktree 验证通过后再审阅合并 |
| **高频编码信噪比** | 通用聊天框，长日志易撑爆上下文 | **三栏工作台 + `@路径:行号` 毫秒级检索 + 终端输出语义降噪** | 内置压缩器与 `rtk` 自动折叠冗余构建日志，跨项目共享全局经验库（`~/.gcb/lessons/`） |

## 开箱即用实战配方（`gcb-dock`）

直接抄作业的三个高频工程场景见 [`docs/recipes/`](./docs/recipes/README.md)：

1. **[异构模型交叉盲审（Second Opinion）](./docs/recipes/heterogeneous-code-review.md)**：在 Claude Code / Cursor 完成重构后，派给后台 ChatGPT 或 AI Studio 做独立只读审查。
2. **[AI Studio 大上下文全仓架构审计](./docs/recipes/full-repo-architecture-audit.md)**：复用免费实验大上下文窗口做全仓库安全与架构梳理，零 API 账单。
3. **[Git Worktree 零冲突并行补单测](./docs/recipes/worktree-parallel-tests.md)**：前台主分支继续开发，后台隔离 Worktree 自动补写并跑通单测。

## 核心能力

- **给主力 IDE / CLI 当后台多模型帮手（`gcb-dock`）**：一条命令接入本地 MCP，即可在 Cursor、Claude Code、Codex、Antigravity 中把代码审查（Second Opinion）、联网调研、补写单测等子任务派给浏览器后台标签页并发执行；支持多账号 Chrome 数据目录隔离、离线按需唤醒与 **Git Worktree 物理隔离**。
- **跨平台三栏工作台与无缝热切**：在模型网页旁呼出分屏或全屏工作台，同步网页端模型与 Thinking 档位；支持 `/compact` 一键打包当前上下文与改动摘要跨平台续跑，内置对话长屏截图采集与 ImageSplice 联动分享。
- **`@` 秒选代码片段 + 终端降噪 + 全局经验库**：输入框支持 `@文件路径` 与 `@路径:起始行-结束行` 模糊检索及拖拽/粘贴报错截图与文档；终端输出自动剥离进度条噪音并保留报错堆栈；两振失败自动触发全局经验库（`~/.gcb/lessons/`）沉淀跨项目踩坑记忆。
- **快照级安全护栏与跨进程锁**：所有本地写入均经过跨进程文件锁与 `SnapshotStore` 检查点保护，右侧「Diff」页签集中审阅变更，随时 `/undo` 原子还原；默认硬拦截 `.env`、私钥与证书等敏感路径。
- **编译期三模式按需裁剪（零多余权限）**：支持按需构建 **`google`（Gemini + AI Studio，默认）**、**`chatgpt`（仅 ChatGPT）** 或 **`all`（三平台全量）** 三套独立扩展产物；未启用平台的适配器代码与域名权限在编译期彻底 Tree-Shaking 移除。
- **本地 MCP Hub 与离线极速工具**：支持接入本机 `stdio` 与内网 `HTTP` MCP 服务（密钥仅留本地）；`gcb-host mcp-stdio` 内置本地索引检索、文件编辑与经验库工具在离线态下直接由 Rust 原生执行，绝不无故弹窗拉起浏览器。

## 快速上手

### 1. 安装扩展与本地助手（零拷贝自动绑定）

前往 **[GitHub Releases](https://github.com/winse/gemini-coding-bridge/releases)** 下载最新版本的扩展压缩包（按需选择 `google` 默认 / `chatgpt` / `all`）：

1. **安装 Chrome 扩展**：解压扩展压缩包，打开 `chrome://extensions/` 开启右上角 **开发者模式**，点击 **加载已解压的扩展程序** 选择解压目录。官方三风味扩展均已内置固定 `manifest.key`，**无需手动复制 32 位扩展 ID**。
2. **一行命令安装并自动绑定本地助手（Rust Native Host，自动校验 `SHA256SUMS.txt` 并默认绑定全部三风味 ID）**：
   - **macOS (ARM64) / Linux (x64)**：
     ```bash
     curl -fsSL https://raw.githubusercontent.com/winse/gemini-coding-bridge/main/scripts/install.sh \
       | bash -s -- --agent auto
     ```
   - **Windows（PowerShell 一行脚本或图形安装包）**：
     ```powershell
     irm https://raw.githubusercontent.com/winse/gemini-coding-bridge/main/scripts/install.ps1 | iex
     ```
     也可直接下载运行 `GeminiCodingBridge-Host-Setup-v*.exe`（免管理员权限），**留空扩展 ID** 直接下一步即可一键绑定三风味固定 ID。
3. **添加项目目录**：打开任意支持的模型网页（AI Studio / ChatGPT / Gemini）或扩展设置页确认显示 **本地已连接**，添加要操作的本地项目目录即可使用；若环境出现异常，随时运行 `gcb-host doctor --fix --connect-agents` 一键自愈修复。

### 2. 自动探测并接入 Cursor / Claude Code / Codex / Antigravity（推荐）

如果安装时未顺带执行 `--agent auto`，随时运行一条命令自动探测本机已安装的 IDE / CLI 并无损写入 MCP 配置与防套娃技能说明：

```bash
# 自动探测本机已安装的宿主（也可显式指定：antigravity | cursor | codex | claude | all）
gcb-setup install-agent auto
```

只有真正派发网页后台任务（`gcb_dispatch`）且浏览器未在线时才会按需拉起 Chrome；首次访问未授权目录会弹出原生确认框。想把后台 Worker 与日常浏览账号隔离开，可运行 `gcb-setup init-profile` 一键初始化 `~/.gcb/chrome-profile` 独立小号启动器；更多细节见 [GCB Dock 外部 Agent 协同指南](./docs/DOCK_GUIDE.md)。

## 常用指令

| 指令 | 作用 |
| :--- | :--- |
| `@文件路径` / `@路径:行1-行2` | 在工作台输入框模糊搜索并注入本地文件或指定行号片段（`Tab` 展开目录） |
| `/undo` | 基于本地快照原子回滚最近一次文件修改（行首输入 `/` 可查看全部快捷指令） |
| `/review` | 切到右侧「Diff」页签集中审阅所有未提交代码改动 |
| `/mcp` | 切到右侧「MCP」页签，添加或管理本地 `stdio` / 内网 `HTTP` MCP 服务 |
| `/compact` | 生成当前任务进度与变更摘要，方便开新会话或切到另一网页模型平台接力 |

## 安全与隐私

- **纯本机通信**：Chrome 扩展与本地 `gcb-host` 通过浏览器官方 `Native Messaging`（`768 KiB` 有界帧）通信；供外部 IDE 接入的本地 `/mcp` 接口固定仅监听 `127.0.0.1` 并强制校验随机 Bearer Token，不开公网端口、无第三方中转。
- **最小权限与编译期隔离**：扩展仅申请 `nativeMessaging`、`storage`、`sidePanel` 以及当前编译模式对应平台的精确 `host_permissions`（无 `<all_urls>`、无动态远程代码加载、无多余域名权限）。
- **目录锁死与敏感拦截**：仅能访问手动授权的项目目录（支持父目录自动收窄至子项目作用域），本地状态文件启用宿主账户专属 ACL/权限保护，默认拦截 `.env`、私钥与证书文件；提供 **Ask（只读）/ Edit（默认）/ Agent** 三档运行模式（支持会话级记忆）。
- **数据流向透明**：文件读写、命令执行与本地 MCP 环境变量密钥均留在你的电脑上；仅工具读取的代码片段与降噪后的命令输出摘要会发送到你当前登录的目标网页模型。
- **风控护栏与 DOM 抗改版自救**：`gcb-dock` 默认启用每平台 `1` 并发、随机抖动冷却与每小时 `30` 次派发软告警；遇到人机验证（Captcha）、登录过期或站点限流时自动置为 `paused_needs_human` 并在工作台弹出人工接管恢复横幅；若上游网页 DOM 改版，可通过 `~/.gcb/selector-overrides.json` 在 30 秒内热覆写选择器应急自救。
- **账号使用建议**：高频使用 `gcb-dock` 后台派发时，建议运行 `gcb-setup init-profile` 初始化独立 Chrome 隔离目录（`~/.gcb/chrome-profile`）并绑定小号使用。

## 从源码构建

### 1. 编译本地助手（Rust，同一份二进制兼容全部三种扩展模式）

```bash
cd host && cargo build --release --bin gcb-host --bin gcb-setup
```

### 2. 按需构建浏览器扩展（支持三种打包模式）

```bash
cd extension && npm ci

# 方式 A：Gemini Web + Google AI Studio（默认，输出到 .output/chrome-mv3）
npm run build            # 或 npm run build:google / npm run zip:google

# 方式 B：仅 ChatGPT Web（输出到 .output/chrome-mv3，仅含 chatgpt.com 权限）
npm run build:chatgpt    # 或 npm run zip:chatgpt

# 方式 C：Gemini Web + Google AI Studio + ChatGPT Web 三平台全量
npm run build:all        # 或 npm run zip:all

# 一键同时构建 / 打包全部三套独立产物（均内置固定 manifest.key，免手抄 ID）：
# 解压目录：.output/{google,chatgpt,all}/chrome-mv3
# ZIP 包：  .output/gemini-coding-bridge-<version>-{google,chatgpt,all}-chrome.zip
npm run build:flavors    # 或 npm run zip:flavors

# Chrome Web Store 上架专用无 key 包（google 最小权限版）：
npm run zip:store:google
```

| 打包模式 | 包含平台 | `host_permissions` | 内置固定扩展 ID |
| :--- | :--- | :--- | :--- |
| `google`（默认） | Gemini Web + Google AI Studio | `gemini.google.com/*`, `aistudio.google.com/*` | `ffhibmpikdoknekccejhjabgkmjmaplm` |
| `chatgpt` | ChatGPT Web | `chatgpt.com/*` | `ajjkajddpkkbfknjndjgilnjgdgodlia` |
| `all` | Gemini + AI Studio + ChatGPT | 全部 3 个站点 | `iggckbceopfedelaaghgppeejbdfdolc` |

在 `chrome://extensions/` 加载对应 `chrome-mv3` 目录，并运行 `gcb-host register`（零参数自动绑定全部三风味固定 ID）即可使用。

更多文档：[文档导航](./docs/README.md) · [GCB Dock 协同指南](./docs/DOCK_GUIDE.md) · [实战配方集](./docs/recipes/README.md) · [Windows 安装指南](./docs/INSTALL_WINDOWS.md) · [适配器贡献指南](./docs/ADAPTER_CONTRIBUTING.md) · [架构决策（ADR）](./docs/ADR.md) · [技术规范基线（SPEC）](./docs/SPEC.md)
