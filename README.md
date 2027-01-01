# Gemini Coding Bridge

**简体中文** | [English](./README.en.md)

在本地三栏编码工作台使用 **Gemini 网页版** 和 **Google AI Studio**，或通过 `gcb-dock` 接入 **Cursor、Claude Code、Codex、Antigravity**。

官方扩展还包含 **Google Flow**。可以用 Gemini 为古诗词写分镜，再用 Flow 生成画面和视频。使用这些网页功能无需额外 API Key，**实际生成可能消耗 Google AI 订阅中的 Flow 额度**。本机 Rust 助手（`gcb-host`）通过 Chrome Native Messaging 连接扩展。

![Gemini Coding Bridge 工作台预览](./docs/assets/workbench-preview.png)

## 与单平台官方本地目录的定位差异

当单平台官方应用（如 Gemini Task 本地目录）已满足临时单会话读写时，可直接用官方原生入口；**Gemini Coding Bridge** 聚焦解决单平台官方客户端**做不到、也不会跨生态提供**的工程场景：

| 维度 | 单平台官方本地目录 | Gemini Coding Bridge | 适用场景差异 |
| :--- | :--- | :--- | :--- |
| **模型与平台覆盖** | 绑定单一官方应用 | **Gemini Web（实时联网）+ Google AI Studio（超长上下文）** | 单通道限流或需异构模型交叉验证时，一键 `/compact` 跨入口接力续跑 |
| **主力 IDE 协同** | 仅限网页前台手动对话 | **`gcb-dock` 本地 MCP 反向算力调度** | 在 Cursor / Claude Code / Codex 中把子任务并发外包给后台浏览器标签页 |
| **本地执行环境** | 受限沙盒（隔离 `$HOME`，联网命令需逐次审批） | **原生本机进程**（`gcb-host` 完整继承本地开发环境） | 无缝复用本机 `~/.ssh`、私有源凭证、全局工具链缓存与内网服务 |
| **并发与回滚** | 直接原地改写授权目录 | **`SnapshotStore` 快照 + 集中 Diff + Git Worktree 隔离** | 并行编辑时使用独立工作树，合并前核对变更与冲突 |
| **高频编码信噪比** | 通用聊天框，长日志易撑爆上下文 | **三栏工作台 + `@路径:行号` 毫秒级检索 + 终端输出语义降噪** | 内置压缩器与 `rtk` 自动折叠冗余构建日志，跨项目共享全局经验库（`~/.gcb/lessons/`） |

## 开箱即用实战配方（`gcb-dock`）

直接抄作业的三个高频工程场景见 [`docs/recipes/`](./docs/recipes/README.md)：

1. **[异构模型交叉盲审（Second Opinion）](./docs/recipes/heterogeneous-code-review.md)**：在 Claude Code / Cursor / Codex 完成重构后，派给后台 Google AI Studio 或 Gemini Web 做独立只读审查。
2. 用 **[AI Studio 审阅全仓架构](./docs/recipes/full-repo-architecture-audit.md)**，以只读方式梳理项目结构。
3. 用 **[Git Worktree 并行补单测](./docs/recipes/worktree-parallel-tests.md)**，前台继续开发，后台在独立工作树中补写并运行单测。

## 核心能力

- **给主力 IDE / CLI 当后台多模型帮手（`gcb-dock`）**：一条命令接入本地 MCP，即可在 Cursor、Claude Code、Codex、Antigravity 中把代码审查（Second Opinion）、联网调研、补写单测等子任务派给浏览器后台标签页并发执行；支持多账号 Chrome 数据目录隔离、离线按需唤醒与 **Git Worktree 物理隔离**。
- **跨平台三栏工作台与无缝热切**：在模型网页旁呼出分屏或全屏工作台，同步网页端模型与 Thinking 档位；支持 `/compact` 一键打包当前上下文与改动摘要跨平台续跑，内置对话长屏截图采集与 ImageSplice 联动分享。
- **`@` 秒选代码片段 + 终端降噪 + 全局经验库**：输入框支持 `@文件路径` 与 `@路径:起始行-结束行` 模糊检索及拖拽/粘贴报错截图与文档；终端输出自动剥离进度条噪音并保留报错堆栈；两振失败自动触发全局经验库（`~/.gcb/lessons/`）沉淀跨项目踩坑记忆。
- **快照与文件锁**。可在右侧「Diff」页签审阅变更，用 `/undo` 恢复快照覆盖的文件。默认拦截 `.env`、私钥与证书等敏感路径。
- **按构建选择平台**。官方 Release 仅发布包含 Gemini、AI Studio 与 Flow 的 `google` 扩展包。`chatgpt` 和 `all` 供本地开发与 CI 验证。
- **本地 MCP Hub 与离线极速工具**：支持接入本机 `stdio` 与内网 `HTTP` MCP 服务（密钥仅留本地）；`gcb-host mcp-stdio` 内置本地索引检索、文件编辑与经验库工具在离线态下直接由 Rust 原生执行，绝不无故弹窗拉起浏览器。

## 快速上手

按以下 **3 步主线** 完成安装与绑定（**Setup 一站式全部搞定**：自动下载并解压官方 Chrome 扩展 + 自动注册内置固定 ID，全程无需手动复制或填写扩展 ID）：

### 第 1 步：运行 Setup 一站式安装（按系统任选一种方式）

全平台统一使用单文件 **`gcb-host`**（直接双击或终端无参运行默认即进入 Setup：Windows 打开图形设置中心，macOS/Linux 自动执行一站式安装）。Setup 会部署 `gcb-host`、依据 `SHA256SUMS.txt` 校验并下载解压官方扩展，并自动完成 Chrome Native Messaging 绑定。手动从 **[GitHub Releases](https://github.com/winse/gemini-coding-bridge/releases)** 下载安装包时，请对照对应版本的 `SHA256SUMS.txt` 核对摘要。

- **Windows（任选一种）**：
  - **图形安装器（推荐）**：下载并运行 `GeminiCodingBridge-Setup-v*-windows-x64.exe`（免管理员权限，无扩展 ID 填写步骤；装完自动拉起 `gcb-host.exe` 下载解压扩展至 `%LOCALAPPDATA%\GeminiCodingBridge\extension`，并提供一键打开目录与复制路径按钮）；便携版可解压 `GeminiCodingBridge-Setup-v*-windows-x64.zip` 后直接双击 `gcb-setup.exe`（运行后自动复制部署为 `%LOCALAPPDATA%\GeminiCodingBridge\gcb-host.exe`）。
  - **PowerShell 一行安装**：
    ```powershell
    irm https://raw.githubusercontent.com/winse/gemini-coding-bridge/main/scripts/install.ps1 | iex
    ```
- **macOS (ARM64) / Linux (x64)（二选一）**：
  - **终端一行安装（推荐）**：
    ```bash
    curl -fsSL https://raw.githubusercontent.com/winse/gemini-coding-bridge/main/scripts/install.sh | bash
    ```
  - **独立 Setup 安装包**：下载并解压 `GeminiCodingBridge-Setup-v*-macos-arm64.tar.gz`（双击 `GeminiCodingBridge-Setup.command` 或运行 `./gcb-setup`）或 `GeminiCodingBridge-Setup-v*-linux-x64.tar.gz`（运行 `./setup.sh` 或 `./gcb-setup`），自动部署为 `~/.local/share/gemini-coding-bridge/gcb-host`、在 `~/.local/bin` 创建 `gcb-host` 软链接、解压扩展至 `~/.local/share/gemini-coding-bridge/extension` 并完成绑定。

### 第 2 步：在 Chrome 加载已解压的扩展目录（只需点一步）

1. 打开 Chrome 访问 `chrome://extensions/`，开启右上角 **开发者模式**。
2. 点击 **加载已解压的扩展程序**，选择第 1 步 Setup 已解压好的扩展目录：
   - **Windows**：`%LOCALAPPDATA%\GeminiCodingBridge\extension`
   - **macOS / Linux**：`~/.local/share/gemini-coding-bridge/extension`
3. 官方扩展已内置固定 ID 且本地助手已完成绑定，加载即连，无需填写任何 ID。

### 第 3 步：开始使用与接入本地 IDE

1. 登录 **Gemini 网页版** 或 **Google AI Studio**，在扩展设置中确认本地助手已连接，只授权要分享的项目目录。系统不支持目录选择器时，可运行 `gcb-host authorize-dir "/项目绝对路径"`，然后重新连接。
2. **接入外部 IDE / CLI（`gcb-dock`，可选但推荐）**：一条命令自动探测本机已安装的 Cursor / Claude Code / Codex / Antigravity 并无损写入 MCP 配置与防套娃技能说明：
   ```bash
   # 自动探测本机已安装的宿主（也可显式指定：antigravity | cursor | codex | claude | all）
   gcb-host install-agent auto
   ```
   纯本地代码检索、文件编辑与经验库工具在 Rust 侧离线直跑，只有真正派发网页后台任务（`gcb_dispatch`）且浏览器未在线时才会按需拉起 Chrome；首次访问未授权目录会弹出原生确认框。

### 可选进阶配置

- **独立小号隔离浏览器**：运行 `gcb-host init-profile` 初始化 `~/.gcb/chrome-profile` 独立小号配置目录与防休眠启动脚本（详见 [GCB Dock 外部 Agent 协同指南](./docs/DOCK_GUIDE.md)）。
- 运行 `gcb-host doctor` 检查注册状态。需要修复时加 `--fix`，需要更新 IDE 配置时再加 `--connect-agents`。
- 做古诗词视频时，先请 Gemini 写分镜。登录 Flow 核对可用额度，预演所选镜头，确认项目累计生图请求、每次候选和视频请求上限，再单试一镜。可运行 `gcb-host init-flow-studio --check` 检查本地下载目录。

[《静夜思》四镜示例](docs/recipes/V13_JING_YE_SI.md) 介绍如何设置请求上限、选择首帧、只重做一镜和回退到上次合成结果。已有旧项目先复制整个目录，用副本确认清单与历史素材一致。不要让旧 Host 写回升级后的账本。

## 权限、订阅额度与边界

扩展使用各网页当前登录的账号。生成或重试消耗多少额度、余额多少，以 Flow 显示为准。提交超时先到 Flow 项目中核对记录，再决定是否重试。停止本地任务无法撤回已提交的请求或退还额度。

官方 `google` 扩展在清单中声明以下 `permissions` 与 `host_permissions`。

| 权限 | 用途 |
| :--- | :--- |
| `nativeMessaging` | 通过有界 RPC 帧与本机 `gcb-host` 进程通信。 |
| `storage` | 在浏览器配置中保存扩展偏好和界面状态。 |
| `sidePanel` | 在 Chrome 侧边栏提供编码工作台。 |
| `downloads` | 识别 Flow 媒体下载、建议文件名并跟踪下载进度。 |
| `debugger` | 这是权限范围较广的 Chrome 调试接口。扩展在提交 Flow 提示词需要键鼠输入时使用它，先校验目标标签页，再逐个执行操作，结束后请求断开调试器。通用网页调试与操控（CDP）默认关闭，仅在设置中手动开启后才允许检查或驱动其他网页标签页。 |
| Gemini 与 AI Studio 来源权限 | 在 `https://gemini.google.com/*`、`https://aistudio.google.com/*` 运行编码适配器。 |
| Flow 来源权限 | 在 `https://flow.google.com/*`、`https://labs.google/fx/*` 运行媒体适配器。 |
| 本机回环来源权限 | 扩展通过 `http://127.0.0.1/*` 上的临时地址与本地助手传输参考素材和生成结果。选定的参考素材可以上传至 Flow。 |

清单没有申请 `<all_urls>`。隐藏 Flow 控件不会改变安装时的权限。如需去掉 Flow、Labs、本机回环、`downloads` 和 `debugger` 权限，可在本地构建 `google` 时设置 `GCB_ENABLE_FLOW=0`，再重新加载已解压扩展。

### 额度与并发护栏

`gcb-dock` 默认每个平台同时派发 1 个任务，间隔 1.5 秒并叠加最多 1.5 秒随机延迟，过去一小时达到 30 次时发出提醒。可用 `GCB_DOCK_MAX_CONCURRENT_PER_PLATFORM` 将并发上限设为 1 至 8。这个设置只影响 Dock，工作台的子代理并发单独设置。调高任一上限都不能增加平台额度或消除合并冲突。

### 撤销访问

- 先保存要保留的工作树改动，再到扩展设置选择「移除授权」。当前连接的助手会撤销该工作区授权，尝试停止对应会话的作业并清理关联的临时工作树。请另外检查父目录等其他授权。
- 在 `chrome://extensions/` 移除扩展可停用浏览器集成。运行 `gcb-host unregister` 可移除 Native Messaging 注册。各 IDE 里的 `gcb-dock` 需要分别从 MCP 配置中移除。撤销授权无法收回已发送到网站的内容。

## 常用指令

| 指令 | 作用 |
| :--- | :--- |
| `@文件路径` / `@路径:行1-行2` | 在工作台输入框模糊搜索并注入本地文件或指定行号片段（`Tab` 展开目录） |
| `/undo` | 恢复最近可用快照覆盖的文件。先核对后续编辑。命令产生的其他副作用、上传和 Flow 额度不在恢复范围内。 |
| `/review` | 切到右侧「Diff」页签集中审阅所有未提交代码改动 |
| `/mcp` | 切到右侧「MCP」页签，添加或管理本地 `stdio` / 内网 `HTTP` MCP 服务 |
| `/compact` | 生成当前任务进度与变更摘要，方便开新会话或切到另一网页模型平台接力 |

## 安全与隐私

- **纯本机通信**：Chrome 扩展与本地 `gcb-host` 通过浏览器官方 `Native Messaging`（`768 KiB` 有界帧）通信；供外部 IDE 接入的本地 `/mcp` 接口固定仅监听 `127.0.0.1` 并强制校验随机 Bearer Token，不开公网端口、无第三方中转。
- **目录锁死与敏感拦截**：仅能访问手动授权的项目目录（支持父目录自动收窄至子项目作用域），本地状态文件启用宿主账户专属 ACL/权限保护，默认拦截 `.env`、私钥与证书文件；提供 **Ask（只读）/ Edit（默认）/ Agent** 三档运行模式（支持会话级记忆）。
- 发送至网页的内容可能包含提示词、代码片段、差异、工具输出与附件，请核对分享范围。本地命令以当前操作系统用户的权限运行。
- 工作台显示 `paused_needs_human` 时，先检查网站是否要求人机验证、重新登录或提示限流，再决定何时恢复。网页改版后可通过 `~/.gcb/selector-overrides.json` 调整选择器。
- **账号使用建议**：高频使用 `gcb-dock` 后台派发时，建议运行 `gcb-host init-profile` 初始化独立 Chrome 隔离目录（`~/.gcb/chrome-profile`）并绑定小号使用。

## 从源码构建

### 1. 编译本地助手（Rust 单文件 `gcb-host`，默认交互入口即 Setup）

```bash
cd host && cargo build --release --bin gcb-host
# 直接双击 gcb-host.exe（Windows）或在终端运行 ./gcb-host（macOS/Linux）默认即进入 Setup
```

### 2. 构建浏览器扩展

```bash
cd extension && npm ci

# 官方默认模式包含 Gemini Web、Google AI Studio 和 Flow（输出到 .output/chrome-mv3）
npm run build            # 或 npm run build:google / npm run zip:google

# 本地开发模式：
npm run dev:all          # 或 npm run build:all（Google 包加 ChatGPT）
npm run dev:chatgpt      # 或 npm run build:chatgpt（仅 ChatGPT Web）
npm run build:flavors    # CI / 本地验证全部三种编译模式的隔离与构建
```

| 打包模式 | 用途定位 | 包含平台 | `host_permissions` | 内置固定扩展 ID |
| :--- | :--- | :--- | :--- | :--- |
| `google`（默认） | **官方 Release 发布包** | Gemini Web + Google AI Studio + Flow | 上方权限表中的全部 5 个来源模式 | `ffhibmpikdoknekccejhjabgkmjmaplm` |
| `chatgpt` | 仅本地开发运行 | ChatGPT Web | `chatgpt.com/*` | `ajjkajddpkkbfknjndjgilnjgdgodlia` |
| `all` | 仅本地开发运行 | Google 包加 ChatGPT | Google 包 5 个来源模式与 `https://chatgpt.com/*` | `iggckbceopfedelaaghgppeejbdfdolc` |

在 `chrome://extensions/` 加载对应 `chrome-mv3` 目录，并运行 `gcb-host register`（零参数自动绑定官方及本地开发内置固定 ID）即可使用。

更多文档：[English README](./README.en.md) · [文档导航](./docs/README.md) · [GCB Dock 协同指南](./docs/DOCK_GUIDE.md) · [实战配方集](./docs/recipes/README.md) · [Windows 安装指南](./docs/INSTALL_WINDOWS.md) · [适配器贡献指南](./docs/ADAPTER_CONTRIBUTING.md) · [架构决策（ADR）](./docs/ADR.md) · [技术规范基线（SPEC）](./docs/SPEC.md)
