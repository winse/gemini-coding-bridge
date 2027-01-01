# GCB Dock（`gcb-dock`）外部 Agent 协同与反向调度使用指南

`gcb-dock` 是 Gemini Coding Bridge 最核心的跨生态能力：它将浏览器中已登录的 **Google AI Studio（`aistudio.google.com`）** 与 **Gemini 网页版（`gemini.google.com`）**（以及本地源码开发运行 `chatgpt` / `all` 模式时的 **ChatGPT 网页版**）封装为标准的本地 MCP 后台子代理算力池，供 **Cursor、Claude Code、Codex CLI、Antigravity** 等主力 IDE / CLI Agent 随时并发派发独立开发、补写单测、异构模型交叉审查（Second Opinion）或实时联网调研任务。

与单平台官方客户端自带的本地目录功能（只能在自家界面手动发起对话、无法被外部 IDE 调遣）不同，`gcb-dock` 直接把网页端现有会员与免费实验额度变成你主力编码环境的后台 Worker——具备**严格按需唤醒浏览器（纯本地检索/编辑离线直跑）、多账号 Chrome 数据目录隔离、未授权目录原生弹窗加入、会话级路径强锁死、Git Worktree 零冲突并发，以及工作台可视化旁观与人工一键接管**的完整工程闭环。

## 1. 一分钟开箱接入（零前置负担）

完成基础扩展安装与 Native Host 绑定（参考 [快速上手](../README.md#快速上手) 或 [Windows 安装指南](./INSTALL_WINDOWS.md)）后，你可以直接在 **Rust 桌面控制中心（双击 `gcb-host.exe` 右侧卡片 2）** 或 **浏览器扩展初始化配置页（`setup.html` 卡片 4）** 勾选宿主并填写多账号 Chrome 目录后点击 **「一键写入外部 Agent Dock 配置」**，也可以运行**一条命令**完成接入：

```bash
# 推荐：自动探测本机已安装的 Antigravity / Cursor / Codex / Claude Code 并写入 MCP 配置，
# 同时投放防套娃技能文档到 ~/.agents/skills/gcb-dock/SKILL.md
gcb-host install-agent auto

# 或一次性写入全部四大宿主
gcb-host install-agent all
```

也可以只针对单一宿主安装，或加 `--dry-run` 先预览将要写入的配置：

```bash
gcb-host install-agent cursor
gcb-host install-agent codex --dry-run
```

`install-agent` 会自动为原有配置文件生成 `.bak` 备份并无损合并 `gcb-dock` 条目：

| 宿主 Agent | 自动写入的配置文件路径 | 防套娃 Skill 路径 |
| :--- | :--- | :--- |
| **Antigravity** | `~/.gemini/config/mcp_config.json` | `~/.agents/skills/gcb-dock/SKILL.md` |
| **Cursor** | `~/.cursor/mcp.json` | `~/.agents/skills/gcb-dock/SKILL.md` |
| **Codex CLI** | `~/.codex/config.toml` | `~/.agents/skills/gcb-dock/SKILL.md` |
| **Claude Code** | `~/.claude.json` | `~/.agents/skills/gcb-dock/SKILL.md` |

> **为什么不再需要“提前开着 Chrome”和“提前命令行 `authorize-dir`”？**
> 1. **离线静默直跑 + 仅 `gcb_dispatch` 按需唤醒浏览器**：Chrome 未打开时，`gcb-host mcp-stdio` 不仅在本地静默完成 MCP `initialize` 与 `tools/list` 握手，所有纯本地工作区检索/编辑工具（`project_info`、`list_files`、`search`、`read_files`、`edit_files`、`write_file`）与全局经验库工具（`lesson_search`、`lesson_record`）均由 Rust 原生直接离线执行（含跨进程文件锁与 `SnapshotStore` 回滚检查点），绝不在 IDE 启动或常规查改代码时乱弹浏览器；**唯有真正调用 `gcb_dispatch` 派发网页后台任务且本地守护未在线时**，才会按需拉起目标浏览器页面并无缝续跑。
> 2. **未授权目录按需原生弹窗**：首次向某个新项目目录派活时，`gcb-host` 检测到该路径尚未授权，会自动弹出操作系统原生置顶确认框（展示调用方 Agent 名称与目录完整路径），点击 **确认 / 授权并加入** 即自动写入授权列表（默认开启子目录收窄派发）并直接继续执行当次任务。

## 2. 多账号与独立 Chrome 实例配置（`user-data-dir`）

如果你有多个 Google / Gemini Advanced / AI Studio 账号，或者希望把「自动化跑代码的后台 Chrome」与「日常浏览网页的主 Chrome」彻底分开，可以通过环境变量或 CLI 参数指定专属的 Chrome 数据目录与 Profile。

### 方式 0：一键初始化独立隔离小号目录（最省心，V12 新增）

不想手动拼装 Chrome 启动参数？直接运行 `init-profile`（或在 Windows `gcb-host.exe` 中点击 **「初始化独立小号目录」**）：

```bash
# 创建 ~/.gcb/chrome-profile、生成带防休眠参数的跨平台启动脚本，并自动绑定到已安装的 IDE
gcb-host init-profile --bind-agent auto --desktop-shortcut
```

执行后会生成 `~/.gcb/launch-gcb-chrome.cmd`（Windows）或 `~/.gcb/launch-gcb-chrome.sh`（macOS / Linux）；首次用该脚本打开独立 Chrome、加载官方扩展并登录目标账号后，即可长期与日常浏览器彻底隔离运行（因官方扩展已内置固定 `manifest.key`，无需为新 Profile 重复复制扩展 ID）。

### 方式 A：安装宿主配置时一键固化（自定义路径）

```bash
# Windows 示例：绑定独立 Chrome 数据目录与 Profile
gcb-host install-agent all \
  --chrome-user-data-dir "D:\chrome-profiles\gemini-worker" \
  --chrome-profile "Default"

# macOS / Linux 示例：
gcb-host install-agent all \
  --chrome-user-data-dir "$HOME/.chrome-gemini-worker" \
  --chrome-profile "Profile 1"
```

执行后，`gcb-host` 会自动在对应宿主的 `mcpServers.gcb-dock.env`（或 Codex 的 `[mcp_servers.gcb-dock.env]`）中写入环境变量。

> **首次使用新的 `--chrome-user-data-dir` 注意事项**：全新的 Chrome 数据目录是一个干净的浏览器环境。首次使用前，请在该 Chrome 实例里加载一次 Gemini Coding Bridge 官方扩展并登录对应账号即可（官方扩展已内置固定 `manifest.key`，`gcb-host register` 默认已绑定官方及本地开发内置固定 ID，无需重新复制绑定；仅使用未固定公钥的自建包时才需额外绑定 ID）。

### 方式 B：通过环境变量或 `mcp-stdio` 参数灵活覆盖

你可以在终端环境或自定义 MCP JSON 中按项目/按窗口设置以下变量与参数：

| 环境变量 | 等效 `gcb-host mcp-stdio` 参数 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `GCB_CHROME_USER_DATA_DIR`（兼容 `GCB_CHROME_DATA_DIR`） | `--chrome-user-data-dir <dir>` | 系统默认 Chrome 配置 | 指定独立的 Chrome `--user-data-dir`，适合多账号并行或专用自动化实例 |
| `GCB_CHROME_PROFILE_DIRECTORY`（兼容 `GCB_CHROME_PROFILE`） | `--chrome-profile <name>` | 当前上次活动 Profile | 指定同一数据目录下的子账号目录（如 `Default`、`Profile 1`、`Profile 2`） |
| `GCB_CHROME_BIN` | `--chrome-bin <path>` | 自动探测 Chrome / Chromium / Edge | 显式指定浏览器可执行文件路径（适合便携版 Chrome 或 Canary） |
| `GCB_CHROME_URL` | `--chrome-url <url>` | 按目标自动匹配（`gemini.google.com/app` 或 `aistudio.google.com/prompts/new_chat`；本地开发模式支持 `chatgpt.com/`） | 自定义自动唤醒时打开的初始页面（例如 `https://gemini.google.com/u/1/app`） |
| `GCB_AUTO_LAUNCH_TIMEOUT_SEC` | `--auto-launch-timeout-sec <sec>` | `25`（范围 `1..=120`） | 自动拉起浏览器后等待扩展与 Loopback 端口上线的超时秒数 |
| `GCB_AUTO_LAUNCH_BROWSER` | `--no-auto-launch` | `1`（默认开启） | 设为 `0` / `false` 可关闭自动拉起浏览器（离线时直接返回 `GCB_BROWSER_OFFLINE`） |
| `GCB_AUTO_PROMPT_AUTHORIZE` | — | `1`（默认开启） | 设为 `0` / `false` 可关闭未授权目录弹窗（未授权时直接返回 `WORKSPACE_NOT_AUTHORIZED`） |
| `GCB_DOCK_MAX_CONCURRENT_PER_PLATFORM` | — | `1`（范围 `1..=8`） | 单个网页平台默认并发上限（V12 风控护栏），按需显式调高 |
| `GCB_DOCK_DISPATCH_COOLDOWN_MS` | — | `1500`（上限 `60000`） | 同平台两次派发之间的基础冷却毫秒数 |
| `GCB_DOCK_DISPATCH_JITTER_MS` | — | `1500`（上限 `60000`） | 同平台派发冷却叠加的随机抖动区间（毫秒），避免机械高频节奏 |
| `GCB_DOCK_HOURLY_SOFT_LIMIT` | — | `30`（`0` 关闭） | 过去 60 分钟派发总数软告警阈值，触发后在 MCP 结果与 `gcb_status` 中附带提醒 |

自定义 MCP JSON 配置示例（例如在 Cursor 中同时挂载两个不同 Google 账号的 Dock）：

```json
{
  "mcpServers": {
    "gcb-dock": {
      "command": "C:\\Users\\you\\AppData\\Local\\GeminiCodingBridge\\gcb-host.exe",
      "args": ["mcp-stdio"],
      "env": {
        "GCB_CHROME_USER_DATA_DIR": "D:\\chrome-profiles\\gemini-acct-a",
        "GCB_CHROME_PROFILE_DIRECTORY": "Default"
      }
    }
  }
}
```


## 2.5 浏览器后台常驻与防休眠节流优化（必看 · 防止切后台断流或卡住）

现代浏览器默认启用 **后台标签页休眠与资源节流（Background Tab Throttling）**，操作系统也带有 **窗口遮挡检测（Window Occlusion）**。当你切到其他软件、把浏览器最小化或全屏遮挡时，浏览器可能冻结后台 JS 计时器与流式渲染，导致长回答暂停、切回才一次性刷出甚至连接超时。

除了扩展已自动将工作标签页设为 `autoDiscardable: false`、且 `gcb-host` 自动拉起实例时已附加防节流启动参数外，强烈建议在你的日常浏览器中花 **3 分钟** 完成以下一次性白名单配置（`setup.html` 卡片 5 与 `gcb-host.exe` 卡片 4 均内置了一键复制按钮）：

### 方法一：Google Chrome 浏览器
1. **打开性能设置**：地址栏输入 `chrome://settings/performance` 并回车（或右上角 `⋮ -> 设置 -> 性能`）。
2. **加入常驻活跃白名单**：在「常规 -> **始终让这些网站保持活跃状态**」点击 **添加**，添加 `gemini.google.com` 与 `aistudio.google.com`（本地开发 `chatgpt`/`all` 模式可一并添加 `chatgpt.com`）。
3. **关闭节能模式**：向下滚到「电源」区块，关闭 **节能模式（Energy Saver）**（尤其笔记本未插电时会强行限频后台网页 CPU）。

### 方法二：Microsoft Edge 浏览器
1. **进入系统和性能**：地址栏输入 `edge://settings/system` 并回车（或右上角 `⋯ -> 设置 -> 系统和性能 -> 优化性能`）。
2. **排除睡眠标签页**：在「睡眠标签页 -> **从不将这些网站置于睡眠状态**」点击 **添加**，添加 `gemini.google.com` 与 `aistudio.google.com`（本地开发 `chatgpt`/`all` 模式可一并添加 `chatgpt.com`）保存。
3. **关闭效率模式**：将页面上方的 **效率模式（Efficiency Mode）** 关闭（右上角绿色叶子图标消失）。

### 额外实用技巧：独立小窗口防系统遮挡（Window Occlusion）
如果浏览器被**最小化**或被另一个最大化窗口**100% 完全盖住**，Windows / macOS 系统仍可能暂停其后台渲染。在执行长代码生成、Deep Research 或后台 Dock 任务时，可在扩展 `setup.html` 点击 **「一键弹出 Gemini 独立常驻小窗」**（或手动把标签页拖成独立小窗口），**不要点最小化**，让它在屏幕角落露出一小角或放在副屏上，即可彻底避免被系统判定为遮挡冻结。

## 3. 日常使用场景与宿主 Prompt 示例

接入完成后，在 Cursor、Antigravity、Codex 或 Claude Code 中直接用自然语言指挥主控 Agent 派活即可（`~/.agents/skills/gcb-dock/SKILL.md` 会自动引导主控 Agent 传入规范的绝对路径 `workspace_dir` 与高信噪比任务书）：

### 场景 1：并行独立开发或补齐单测（`use_worktree: true` 零冲突）
适合你在主工作区继续改核心逻辑，同时把独立模块重构或补写单元测试外包给后台 Gemini 标签页：

```text
用 gcb-dock 派一个后台子代理（开启 use_worktree: true），帮我给 src/parser/ 补齐边界单元测试并跑通 npm test，完成后把测试结果和 worktree 路径汇报给我。
```

### 场景 2：利用 Gemini Web 原生联网能力做最新文档与生态调研（`target: "gemini-web"`）
适合查询刚发布的 SDK 变更、迁移指南或报错排查，省去主控 Agent 反复盲搜：

```text
通过 gcb-dock 派发给 gemini-web（mode: read_only）：结合当前仓库 package.json 里的依赖版本，联网核对升级到 Vite 6 和 WXT 最新版有哪些破坏性变更，并列出本仓库需要修改的文件清单。
```

### 场景 3：利用 Google AI Studio 超长上下文做全仓架构与安全审计（`target: "aistudio"`）
适合一次性跨几十个文件梳理调用链、并发竞态或权限边界：

```text
用 gcb-dock 派发给 aistudio（mode: read_only）：全量审查 host/src/ 下的路径解析、软链接校验与子进程工作目录隔离逻辑，排查是否存在越界读写风险并输出审计报告。
```

### 场景 4：异构模型交叉审查（Second Opinion，`target: "aistudio"` 或 `"gemini-web"`）
在 Claude Code、Cursor 或 Codex 完成复杂重构后，把改动交给 Google 模型家族（`aistudio` 超长上下文或 `gemini-web`）做独立盲审，打破单一模型思维盲区：

```text
用 gcb-dock 派发给 aistudio（mode: read_only）：对当前仓库最近一次提交涉及的并发锁与超时回收改动做独立 Code Review，重点检查死锁、竞态与错误恢复路径，只列出高置信度缺陷。
```

> 若从源码本地运行 `chatgpt` 或 `all` 开发模式扩展，也可显式指定 `target: "chatgpt"`。

### 场景 5：基于 `conv_id` 原地多轮追问（`gcb_followup`）
首轮 `gcb_dispatch` 返回 `conv_id` 后，后台标签页会保持驻留（`parked`）；即使标签页被意外关闭，追问时也会自动按保存的会话 URL 重新打开恢复上下文：

```text
在刚才那个 gcb-dock 会话（conv_id）上继续追问：把刚才发现的第 2 个边界问题直接在那个 worktree 里修掉，并重新跑一遍 cargo test 验证。
```

### 在 Orca 的 GCB Gemini 会话里选择网页模型

在 Orca 的自定义 ACP 代理中，使用 `gcb-host acp --target gemini-web` 或兼容的 `gcb-host --acp` 入口。请先连接 Chrome 扩展并启用 Dock。打开模型选择器时，Orca 会创建临时 ACP 会话读取模型，再用 [`session/delete`](https://agentclientprotocol.com/protocol/v1/session-delete) 清理它。这个过程不会发送提示词。对已有会话执行该操作只会从 ACP 历史列表隐藏记录，Dock 和网页对话会保留。

1. 在 **GCB Gemini** 的模型选择器中选一个具体模型，例如 **Gemini Web · Neon**。若首条消息前强度滑块不可用，可以直接选 **Gemini Web · Neon · High** 这样的组合项，同时设置模型和思考强度。可选名称来自当前账号的网页菜单。
2. 当前模型提供思考强度时，也可用 **Thinking level** 单独调整。`Use page setting` 表示沿用网页强度。使用 **Gemini Web (page · …)** 时，手动指定强度会同时选定当时读取到的网页模型。网页 **Auto** 和 AI Studio 不提供强度设置。
3. 发送时，GCB 在专用工作标签页应用选择并核对网页状态。无法确认时会停止发送并报错。追问可在同一通道内更换模型或强度。

网页的 **Auto** 对应 `gemini-web:auto`，`auto` 仍按 Dock 默认平台路由。`gemini-web` 和 `aistudio` 可直接选择通道。跨通道切换会在下次发送时新建网页会话。

扩展通过临时后台标签页读取当前账号的菜单，成功结果会复用一分钟。读取失败时可显示带 `cached` 标记的工作台缓存。若仍只看到三个通道，请确认 Orca 指向新版 Host、在 Chrome 中重新加载新版扩展，然后重新打开 GCB Gemini 的模型菜单。不同模型可用的强度可能不同，最终以实际发送页的校验为准。

ACP 客户端通过 [会话配置选项](https://agentclientprotocol.com/protocol/v1/session-config-options) 的 `model`、`thought_level` 和 `session/set_config_option` 进行选择，每次变更后应读取返回的完整 `configOptions`。只支持旧版 `models` 和 `session/set_model` 的客户端可选择模型，无法单独设置强度。

## 4. MCP 工具接口速查

`gcb-host mcp-stdio` 的 `tools/list` 列出 **17 个工具**。

| 用途 | 工具 | 运行条件 |
| --- | --- | --- |
| Dock 调度（4 个） | `gcb_dispatch`、`gcb_followup`、`gcb_status`、`gcb_cancel` | 离线时只有 `gcb_dispatch` 会按需唤醒浏览器。 |
| 项目检索与编辑（6 个） | `project_info`、`list_files`、`search`、`read_files`、`edit_files`、`write_file` | 支持离线运行。编辑使用跨进程文件锁和回滚快照。 |
| 全局经验库（2 个） | `lesson_search`、`lesson_record` | 可离线读写 `~/.gcb/lessons/`。 |
| Flow（5 个） | `flow_inspect`、`flow_init_project`、`flow_batch_run`、`flow_get_status`、`flow_assemble_video` | 经 MCP 调用时需先连接本地 Host 守护进程。建项目、查账本和使用自备录音做本地合成无需提交生成请求。检查网页和在线生成需要支持 Flow 的扩展。 |

首次实际向 Flow 提交前，用 `budget` 指定已确认的项目累计请求上限和每镜候选数。请求数无法直接换算为订阅余额，实际扣减以服务端为准。

其中核心 Dock 编排工具参数如下：

### 4.1 `gcb_dispatch` — 派发新任务

| 参数 | 类型 | 必填 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `brief_text` | `string` | 是 | — | Markdown 格式完整任务书（目标、涉及文件、约束、验收测试命令；模板参考 [`brief-template.md`](./examples/brief-template.md)） |
| `workspace_dir` | `string` | 强烈建议 | 自动按 MCP `roots/list` 或有效 `cwd` 推断 | 目标项目绝对路径（别名兼容 `dir` / `cwd`）；严禁传 `$HOME` / `/` / `C:\` 等退化根目录 |
| `target` | `string` | 否 | `"auto"` | 目标网页模型平台：`"gemini-web"` \| `"aistudio"` \| `"auto"`（`"chatgpt"` 仅限本地开发 `chatgpt`/`all` 构建，Release 扩展包不包含） |
| `model` | `string` | 否 | 页面当前模型 | 期望在目标网页切换的模型名称（如 `"Gemini 2.5 Pro"`） |
| `mode` | `string` | 否 | `"edit"` | 权限档位：`"read_only"`（仅检索阅读）或 `"edit"`（允许改文件与跑验证命令） |
| `use_worktree` | `boolean` | 否 | `false` | 设为 `true` 时，从主仓库的 `HEAD` 创建独立 Git Worktree。主目录中尚未提交的改动和未跟踪文件不会复制过去。 |
| `auto_approve_safe_edits` | `boolean` | 否 | 跟随工作台 Dock 设置（默认 `true`） | 在已隔离的会话目录内自动放行常规代码修改与无风险测试命令；高危命令（删除、外发网络、装包等）仍会拦截确认 |
| `timeout_sec` | `integer` | 否 | `900` | 单轮超时时间，限制在 180 至 3600 秒。 |

**返回结构**：`{ status, task_id, conv_id, session_id, workspace_root, effective_root, worktree_path, result_path, result, changed_files }`。

### 4.2 `gcb_followup` — 复用同一会话多轮追问

| 参数 | 类型 | 必填 | 说明 |
| :--- | :--- | :--- | :--- |
| `conv_id` | `string` | 是 | `gcb_dispatch` 返回的会话 ID（如 `conv_dock_...`） |
| `text` | `string` | 是 | 追加指令或修订要求（自动写入 `.gcb-task/<task_id>/round-N-brief.md`） |
| `workspace_dir` | `string` | 建议 | 校验是否与该 `conv_id` 初始绑定的工作区一致；若跨仓库混传会立即以 `WORKSPACE_MISMATCH` 阻断防止串台 |
| `timeout_sec` | `integer` | 否 | 本轮追问默认 900 秒，限制在 180 至 3600 秒。 |

### 4.3 `gcb_status` & `gcb_cancel` — 状态巡检与任务中止

- `gcb_status({ task_id?: string, all?: boolean })`：查看当前 `gcb-host` 守护状态、扩展连接情况、后台 Worker 标签页池槽位，以及各任务的轮次、Thinking 摘要和工具调用计数。
- `gcb_cancel({ task_id?: string, conv_id?: string })`：立即停止对应后台标签页生成、终止该会话关联的本地后台子进程，并释放 `PathLeaseRegistry` 文件写锁。

### 4.4 断线后找回未合入的修改

1. 如果 IDE 断线，先用 `gcb_status({ task_id })` 核对任务。任务仍在运行时，重复派发会启动新的任务。取消后可核对回执中的 `stopped_jobs` 和 `released_leases`。
2. 如果 Host 已重启，内存中的任务列表会清空。取消或关闭 Host 时，隔离副本会保留在磁盘上。在主仓库执行 `git worktree list --porcelain`，用保存的 `worktree_path` 或副本内的 `.gcb-task/<task_id>/meta.json` 核对任务。
3. 进入对应副本，执行 `git status --short` 和 `git diff HEAD`，另行检查未跟踪文件。主目录已有同路径改动时，合入可能因冲突中止。核对两边内容并保留所需修改后，再决定是否清理副本。

## 5. 工作区强隔离、`.gcb-task` 信箱与工作台可视化接管

1. **三层路径穿透与父目录子作用域自动收窄**：
   - 解析顺序固定为：**显式 `workspace_dir`（L1） > MCP `roots/list` 自动嗅探（L2） > 非退化进程 `cwd`（L3）**。
   - 如果你授权了一个顶层目录（例如 `E:\winsegit`，默认 `allowSubdirectoryDispatch: true`），当向 `E:\winsegit\project-a` 派活时，`gcb-host` 会自动派生一个**仅锁定在 `E:\winsegit\project-a` 的子作用域会话**——该标签页的所有文件读写与终端 `cwd` 均被关在 `project-a` 内，绝无法通过 `../project-b` 越界访问同级仓库。
2. **`.gcb-task` 文件信箱协议（不污染 Git 状态）**：
   - 派发时会创建 `.gcb-task/<task_id>/brief.md` 和 `meta.json`，结束时可写入 `result.md`。首次创建 `.gcb-task/.gitignore` 时写入 `*`。即使是只读任务，也会留下这些邮箱文件。取消或中断的任务可能没有结果文件。
   - 协调器同时监听 `result.md` 末行 `DONE` 标记与 `AgentRuntime` 轮次结束回执，任一达成即刻收口返回，避免长回复在网页 DOM 中截断或空等。
3. **工作台实时旁观、一键中止与人工接管**：
   - 所有外部派发的后台任务均不会抢占你当前正在聊的前台 Gemini / AI Studio 标签页。
   - 打开任意 GCB 工作台，左侧会话栏与任务列表会实时显示带有来源徽章（如 `Cursor`、`Antigravity`、`Codex`、`Claude Code`）的外部任务进度；遇到需要人工确认的命令锁或想手动介入微调时，点击 **接管** 即可立即暂停自动循环并跳转到对应后台标签页。
   - 在工作台 **设置 -> 外部 Agent 协同（GCB Dock）** 中，可随时开关外部调度、调整默认平台（随当前扩展编译模式展示可用平台）、设置最大并发后台标签页数或切换安全编辑自动放行策略。

4. **风控护栏与 Captcha / 登录过期优雅暂停（`paused_needs_human`）**：
   - `gcb-dock` 默认以单平台 `max_concurrent_per_platform = 1` + 抖动冷却（`1.5s–3.0s`）+ 每小时 `30` 次软告警节奏派发，防止外部 Agent 死循环误伤主力账号。
   - 若后台标签页命中人机验证（Captcha / Cloudflare Turnstile）、登录态过期或站点限流提示，适配器不会盲目重试或干等超时，而是将任务平滑置为 `paused_needs_human`、保持原标签页驻留，并立即向 MCP 调用方返回结构化状态（含 `reason_kind` 与 `recovery_hint`），同时在工作台顶部弹出 **「需人工验证/登录」** 接管横幅；在浏览器手动完成验证后，点击 **恢复执行**（或调用 `dock.resume`）即可原地续跑。

## 6. 诊断与常用 CLI 命令（无头 / 批量环境）

虽然日常桌面使用已支持自动拉起 Chrome 与弹窗授权，在脚本化预配或排查连接问题时仍可使用以下 `gcb-host` CLI 命令：

```bash
# 1. 全链路体检与一键自愈修复（自动修补损坏的 Native Host 清单/路径、清理禁用防套娃目录、补齐 SKILL.md，并可按需接入已检测 IDE）
gcb-host doctor --fix --connect-agents
gcb-host doctor-agent --fix

# 2. 初始化独立隔离 Chrome 小号目录与防休眠启动脚本
gcb-host init-profile --bind-agent auto

# 3. 预检某个目录的归一化路径、Git 根目录探测结果及当前授权归属作用域（exact / scoped_child）
gcb-host resolve-workspace --dir "E:\winsegit\gemini-coding-bridge"

# 4. 命令行静默预授权顶层代码目录或单个仓库（无需等待首次弹窗）
gcb-host authorize-dir "E:\winsegit" --allow-subdirectories
```

### 常见问题速查

- **自动拉起了新的多账号 Chrome（`GCB_CHROME_USER_DATA_DIR`），但超时仍报 `GCB_BROWSER_OFFLINE`？**
  请检查该独立 Chrome 数据目录中是否已安装并启用 Gemini Coding Bridge 扩展、是否已登录 Google 账号，以及 `gcb-host doctor-agent` 中的 `extensionId` 是否与该 Chrome 实例里的扩展 ID 一致（使用源码构建时若未固定公钥，不同数据目录下的开发版扩展 ID 可能不同，只需用 `gcb-host register --extension-id <ID>` 重新绑定该扩展 ID 即可）。
- **为什么提示 `WORKSPACE_REQUIRED`？**
  外部宿主未传 `workspace_dir`，且进程默认 `cwd` 落在了 `$HOME` / `%USERPROFILE%` / 系统盘根等危险退化目录。请在调用时传入明确的项目目录绝对路径，或在具体工程文件夹下启动 CLI Agent。
- **为什么 `gcb_followup` 提示 `WORKSPACE_MISMATCH`？**
  同一个 `conv_id` 在创建时已硬锁定初始 `workspace_dir`；若要切换到另一个仓库干活，请发起新的 `gcb_dispatch` 会话，切勿在原会话上跨项目追问。
