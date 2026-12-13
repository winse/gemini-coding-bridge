# Gemini Coding Bridge

**复用现有的 Gemini 网页版与 Google AI Studio 账号，默认零开放端口直连本地代码库，打造支持改文件、跑命令、接 MCP、多代理并行与外部 Agent 反向调度的 AI 编程工作台。**

由 **Chrome MV3 扩展** 与轻量 **Rust Native Host**（`v0.2.2`）组成，无需额外 API 费用或常驻代理服务，在授权范围内完成从提需求到检索代码、原子改文件、跑测试、审 Diff 与一键回滚的完整闭环；同时可将网页端 Gemini Web / Google AI Studio 封装为可供 **Antigravity / Cursor / Codex / Claude Code** 随时派活的跨平台后台编程子代理（`gcb-dock`）。

![Gemini Coding Bridge 工作台预览](./docs/assets/workbench-preview.png)

## 核心能力

- **网页内嵌工作台与原生页轻量化**：在 `gemini.google.com` 与 `aistudio.google.com` 页面一键呼出分屏或全屏工作台，实时同步原生模型与 Thinking 档位；支持粘贴图片、历史行内重跑（同步切换模型与图片附件增删）、后续消息排队与插队纠偏；内置原生页面历史轮次无损 DOM 折叠（`content-visibility` 与全屏遮盖低功耗模式）及大载荷（`>16 KiB`）`.txt` 附件传输（失败自动回退纯文本），长会话更省内存不卡顿。
- **外部 Agent 反向调度（V8 Dock）与工作区强隔离**：支持 Antigravity、Cursor、Codex CLI、Claude Code 通过 `gcb-host mcp-stdio` 代理与反向 Native Messaging 将独立工程任务外包给浏览器后台标签页池（`gcb_dispatch` / `gcb_followup` / `gcb_status` / `gcb_cancel`）；内置 **L1（显式 `workspace_dir`）> L2（MCP `roots/list` 自动嗅探）> L3（有效 `cwd` + 退化目录黑名单）** 三层工作区穿透、父目录子作用域收窄（`allowSubdirectoryDispatch`）、`.gcb-task` 文件信箱双保险完结契约与可选 Git Worktree 隔离，全程不抢占前台对话、多窗口并发零串台，并在工作台实时展示外部来源徽章、支持一键中止或人工接管。
- **极速检索与低摩擦原子编辑**：Rust 本地助手内置常驻内存文件索引与多词并行检索、首轮工作区引导快照、文件结构大纲读取（`outlineOnly`），以及免哈希渐进式编辑（三级缩进自适应、`replaceAll` 与内联 `verify` 失败自动回滚）与轮间并行预取，大幅减少往返轮次。
- **双平台热备 + 用量看板**：支持 Gemini 与 AI Studio（Chat / Build）限流时一键交接续跑；内置 Gemini Usage 额度与重置倒计时，按账号持久化本地历史镜像，并在扩展重载时自动处理上下文失效保护。
- **双通道 MCP 协同 + 本地 Loopback `/mcp` 服务端**：公网连接器直接走 Gemini 原生 `Connectors`，本机/内网数据库、Docker 等通过本地 MCP Hub 安全调用，密钥仅留在本地；Loopback `/mcp` 端点硬编码仅绑定 `127.0.0.1`（强制常量时间 Bearer Token 与 `Origin` 校验），同时写入权限受保护的 `~/.gcb/daemon.json` 供本地 `mcp-stdio` 代理零配置发现。
- **日志降噪与协议自愈**：内置终端语义折叠、长输出自动落盘按需回读与可选 [RTK](https://github.com/rtk-ai/rtk) 省流引擎保护上下文；支持无限轮自治推进、协议漂移自动校准与超时重试。
- **并发任务、多代理与安全边界**：支持多会话并行、跨浏览器多目录项目、后台命令异步通知，以及 `explore` / `coder` / `verifier` / `reviewer` 子代理与 Git Worktree 隔离；仅访问授权目录，自动拦截 `.env` / 私钥等敏感文件，提供 **Ask（只读）/ Edit（默认）/ Agent** 三档权限、并发文件锁确认与 `/undo` 一键回滚。

## 快速上手

### 方式一：下载预编译 Release 包（推荐）

前往仓库的 **GitHub Releases** 页面下载最新版本的对应产物（均附带 `SHA256SUMS.txt` 校验）：

1. **安装 Chrome MV3 扩展**：
   - 下载并解压 `gemini-coding-bridge-extension-v*-chrome.zip`。
   - 打开 Chrome 访问 `chrome://extensions/`，开启右上角 **开发者模式**，点击 **加载已解压的扩展程序** 并选择解压目录。
   - 打开扩展右侧面板的 **设置**，复制自动识别的 32 位 **Chrome 扩展固定 ID**。
2. **安装并一键绑定本地助手（Rust Native Host）**：
   - **Windows（推荐安装包）**：运行 `GeminiCodingBridge-Host-Setup-v*.exe`（免管理员权限），按向导粘贴 32 位扩展 ID 完成安装。
   - **Windows（绿色便携版）**：解压 `gemini-coding-bridge-host-v*-windows-x64.zip`，双击 `gcb-setup.exe` 粘贴 32 位扩展 ID 点击 **一键绑定并初始化**。
   - **Linux / macOS**：解压对应平台 `.tar.gz`，执行：
     ```bash
     ./gcb-host register --extension-id <你的32位扩展ID>
     ./gcb-host doctor
     ```
3. **授权项目并开始使用**：
   - 回到扩展 **设置** 确认显示 **本地已连接**，添加要授权的本地项目目录，即可在 Gemini 或 AI Studio 页面中打开工作台开始写代码。

### 方式二：从源码本地构建

1. **构建本地助手与绑定工具（Rust）**：
   ```bash
   cd host
   cargo build --release --bin gcb-host --bin gcb-setup
   ```
2. **构建浏览器扩展**：
   ```bash
   cd extension
   npm ci
   npm run build
   ```
3. 在 `chrome://extensions/` 加载 `extension/.output/chrome-mv3`，随后通过 `host/target/release/gcb-setup`（Windows 下双击可打开图形界面，或运行 `installer/windows/Launch-Setup.cmd`）或 `gcb-host register --extension-id <扩展ID>` 完成绑定。详细步骤见 [Windows 安装与连接指南](./docs/INSTALL_WINDOWS.md)。

### 接入外部宿主 Agent（Antigravity / Cursor / Codex / Claude Code）

希望在主力 IDE / CLI Agent 中把独立子任务、联网调研、长上下文审查或跨模块补测派发给浏览器里的 Gemini Web / AI Studio 后台执行时，**无需提前手动开浏览器，也无需提前用命令行逐个授权目录**，只需一步写入配置即可开箱即用：

```bash
# 一键写入 MCP 配置（gcb-host mcp-stdio）并投放防套娃 Skill（~/.agents/skills/gcb-dock/SKILL.md）
# 可选目标：antigravity | cursor | codex | claude | all（支持 --dry-run 预览）
gcb-setup install-agent all

# 【多账号 / 独立浏览器实例可选】绑定专属 Chrome User Data Dir 与 Profile（支持环境变量 GCB_CHROME_USER_DATA_DIR / GCB_CHROME_PROFILE_DIRECTORY）：
gcb-setup install-agent all --chrome-user-data-dir "D:\chrome-gemini-work" --chrome-profile "Profile 1"
```

- **浏览器离线自动拉起 + 多账号数据目录隔离**：调用 `gcb_dispatch` 等工具时，若未检测到本地 `gcb-host` 端口，会自动拉起 Chrome 打开 `https://gemini.google.com/app`（或 AI Studio，自动透传 `GCB_CHROME_USER_DATA_DIR` / `GCB_CHROME_PROFILE_DIRECTORY` / `GCB_CHROME_BIN`）并等待扩展连接就绪，彻底消除 `GCB_BROWSER_OFFLINE` 前置负担。
- **未授权目录按需弹窗一键加入**：首次向新项目目录派活时，无需提前跑 `authorize-dir`；`gcb-host` 检测到目录未授权会自动弹出系统原生确认窗口，点击确认即自动加入授权工作区（支持子目录自动收窄隔离）并无缝继续执行任务（无头/批量场景仍保留 `gcb-setup authorize-dir <path> --allow-subdirectories` 与 `gcb-setup doctor-agent`）。

完整的多账号 `user-data-dir` 配置、参数速查、Prompt 示例与排障手册详见 **[GCB Dock 外部 Agent 协同使用指南](./docs/DOCK_GUIDE.md)**。

### 开始写代码

打开 Gemini 网页版或 Google AI Studio，呼出工作台并选好项目目录与模型，直接发需求即可，例如：

- *“并行检索鉴权、路由与数据库模块的核心调用链，帮我整理一份架构小结”*
- *“后台启动全量测试，同时帮我定位最近改动引发的边界异常”*
- *“在独立 Worktree 里为工具函数补齐单元测试并跑通”*
- 直接 `Ctrl+V` 粘贴报错或界面截图，结合本地代码直接排查修复。

## 常用快捷指令

| 指令 | 作用 |
| :--- | :--- |
| `/undo` | 一键把本地文件回滚到最近一次修改前的状态 |
| `/review` | 切到右侧「Diff」页签，集中审阅所有代码改动 |
| `/agents` | 切到右侧「任务」页签，查看子代理进度、轨迹与后台命令输出 |
| `/mcp` | 切到右侧「MCP」页签，导入或管理本地 `stdio` / 内网 `HTTP` MCP 工具服务 |
| `/compact` | 将当前进展打包成精炼交接摘要，或在右侧「配置项」一键热备接力到另一平台 |
| `@子代理ID 指令` | 直接向正在运行或已暂停的子代理发送定向补充指令 |

## 写给开发者的技术速览

如果你想了解底层怎么做、为什么安全、或者参与二次开发，核心就这 7 件事：

- **默认仅走本机安全通道**：浏览器扩展通过 Chrome 官方 `Native Messaging` 双向管道（正向 RPC + `host_command` 反向控制帧）与本机 Rust 进程 `gcb-host` 通信；本地 `/mcp` Streamable HTTP 端点硬编码仅绑定 `127.0.0.1`、强制常量时间 Bearer Token 与 `Origin` 白名单校验，并通过 `0600` 权限保护的 `~/.gcb/daemon.json` 与无第三方网络库依赖的 `gcb-host mcp-stdio` 代理桥接外部 `stdio` MCP 客户端。
- **三层 Workspace 穿透与会话级强隔离**：`workspace_resolver` 按 `workspace_dir` > MCP `roots/list` > 有效 `cwd` 解析工程路径，硬拦截 `$HOME` / `%USERPROFILE%` / 系统盘根等退化目录（返回 `WORKSPACE_REQUIRED`）；每个会话在 `BoundSession` 中锁定不可变 `effective_root`（支持父目录派生的 `scoped_child` 与独立 Git Worktree），文件读写与子进程 `current_dir` 100% 隔离，跨目录追问触发 `WORKSPACE_MISMATCH` 阻断。
- **直接嵌在原网页里，长会话轻量不卡顿**：工作台通过无刷新内嵌分屏/全屏挂在 Gemini / AI Studio 页面上，切换历史会话、模型或 Thinking 档位实时同步，并按账号落盘本地历史镜像；原生页历史轮次通过零文本污染的 CSS 无损折叠与 `content-visibility: auto` 降低重绘开销，超过 `16 KiB` 的工具结果优先走 `.txt` 附件传输并在超时或异常时无缝回退纯文本。
- **常驻内存索引与低摩擦原子编辑**：`gcb-host` 维护工作区常驻文件索引（带增量刷新与 Windows 粗粒度 mtime 失效防护），支持多词搜索与大纲读取；文件修改支持免哈希渐进匹配、缩进自适应与内联 `verify` 校验失败自动回滚。
- **多任务并发不打架**：同时跑多个标签页、子代理、Dock 后台槽位或外部本地 `/mcp` 客户端时，Host 层通过 `PathLeaseRegistry` 对正在修改的文件加租约锁，冲突时明确拦截或弹窗确认；`.gcb-task/<task_id>/` 信箱自动维护局部 `.gitignore` 防止污染仓库，并结合 `result.md` 末行 `DONE` 与 `dock.task.finish` 双保险收口。
- **本地 MCP 密钥不出本机**：`gcb-host` 内置 MCP 客户端，直接托管本机命令行（`stdio`）和内网 HTTP 工具，凭据仅通过本地环境变量注入；防套娃 `gcb-dock` Skill 严格投放到 `~/.agents/skills/gcb-dock/`（避开 `~/.gemini/config/skills/`），杜绝自我递归派活。
- **长任务不卡死、不乱跑**：终端输出会先做降噪折叠（可选配合 `rtk` 进一步省流），把精炼摘要发给模型、完整日志留在本地给你看；模型偶发协议漂移时自动校准续跑，扩展更新重载时通过上下文失效守卫平滑清理监听器。

### 项目结构

```text
gemini-coding-bridge/
├── extension/          # Chrome MV3 扩展（WXT + TypeScript：内嵌/独立工作台、Dock 反向调度器、后台标签页池、双平台适配器、DOM 折叠与附件传输）
├── host/               # Rust 本地助手与绑定工具（gcb-host / gcb-setup：Workspace 强解析、Dock 信箱协调器、mcp-stdio 代理、常驻索引、原子编辑、文件锁与 Worktree）
├── shared/             # 协议与 RPC Schema 定义及跨语言一致性样例
├── installer/windows/  # Windows Inno Setup 安装脚本与免提权配置脚本
├── .github/workflows/  # CI 自动校验与跨平台 GitHub Release 打包流水线
├── tests/e2e/          # Playwright 端到端测试
└── docs/               # 产品规范、架构决策（ADR）、V2–V8 各版本演进设计文档、gcb-dock 防套娃 Skill 与任务书模板
```

### 运行完整测试

```bash
# Rust 本地助手单元测试、Workspace 强隔离、mcp-stdio 代理、.gcb-task 信箱、检索索引、MCP Hub 与输出压缩集成测试
cd host && cargo test

# 扩展类型检查、单元测试（含 V8 Dock 反向调度与工作台 UI 测试）、构建与 Playwright 端到端测试
cd extension
npm run typecheck
npm test
npm run build
npm run test:e2e
```

## 深入文档

- [GCB Dock（`gcb-dock`）外部 Agent 协同与反向调度使用指南](./docs/DOCK_GUIDE.md)
- [Windows 11 一站式安装与连接指南](./docs/INSTALL_WINDOWS.md)
- [V8 外部 Agent 反向控制（GeminiDock 模式）、双向 MCP 桥接与工作区强隔离执行计划](./docs/V8_EXTERNAL_AGENT_DOCK_AND_WORKSPACE_DISPATCH_PLAN.md)
- [gcb-dock 外部宿主防套娃 Skill 与任务分工指南](./docs/skills/gcb-dock/SKILL.md)
- [高信噪比外部子代理任务书模板（brief-template.md）](./docs/examples/brief-template.md)
- [V7 浏览器运行时轻量化、大载荷附件传输与双模扩展执行计划](./docs/V7_NATIVE_DOM_AND_PAYLOAD_TRANSPORT_PLAN.md)
- [V6 Agent 执行提速、低摩擦编辑与检索索引优化计划](./docs/V6_AGENT_EXECUTION_SPEED_AND_ERGONOMICS_PLAN.md)
- [V5 终端输出压缩（RTK）、协议漂移自愈与 AI Studio 双平台兜底方案](./docs/V5_RESILIENCE_COMPRESSION_AND_MULTIPLATFORM_PLAN.md)
- [V4 外部 MCP 扩展与 Gemini 云端连接器双通道协同方案](./docs/V4_MCP_INTEGRATION_PLAN.md)
- [V3 并行子代理与异步执行设计方案](./docs/V3_SUBAGENT_AND_PARALLEL_EXECUTION_PLAN.md)
- [V2 三栏工作台与自治循环重构计划](./docs/V2_WORKBENCH_AND_AGENT_LOOP_PLAN.md)
- [产品需求与技术规范（SPEC）](./docs/SPEC.md)
- [架构决策记录（ADR）](./docs/ADR.md)
- [测试矩阵与发布标准](./docs/TEST_MATRIX.md)
- [验收报告](./docs/RELEASE_REPORT.md)
