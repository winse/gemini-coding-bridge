# Gemini Coding Bridge

**把你的 Gemini 网页版和 Google AI Studio，变成一个能看懂本地代码、动手改文件、接入外部 MCP 工具、还能“分身并行干活”的 AI 编程工作台。**

如果你平时习惯直接用浏览器里的 Gemini 网页版或 Google AI Studio 写代码，一定遇到过这些烦恼：每次都要手动复制文件贴进去、改完再一段段粘回来、跑一次测试吐出几万行日志把上下文撑爆、或者正干到一半遇到网页限流只能干瞪眼——既不想额外买昂贵的按量 API，也不想在电脑上折腾一堆开放端口的本地代理服务。

**Gemini Coding Bridge** 就是为解决这些问题而生的。它由一个 **Chrome 浏览器扩展（MV3）** 和一个轻量级 **本地助手程序（Rust Native Host）** 组成，直接复用你现有的网页端账号与订阅，零网络端口监听，在你的授权下安全连接本地项目目录，让你在网页内嵌分屏或独立三栏工作台里完成从“提需求”到“改代码、调工具、跑测试、看对比、一键撤回”的完整闭环。

## 它能帮你做什么？

- **网页内嵌分屏工作台，沉浸式协作体验**
  - **一键展开左右分屏**：直接在 `gemini.google.com` 与 `aistudio.google.com` 页面内悬浮呼出工作台，支持拖拽调整分屏宽度并自动记忆布局，也支持通过 Chrome 侧边栏（Side Panel）与宽屏审计台（`activity.html`）查看全局状态。
  - **原汁原味的高频交互**：工作台输入框内直接 **无感同步切换 Gemini / AI Studio 原生模型与 Thinking 思考等级**；支持 **`Ctrl+V` 粘贴、拖拽或选择图片附件**（带缩略图预览与大图灯箱，支持纯图提交）；支持对历史提问 **行内编辑并重跑**，以及任务进行中 **排队发送后续指令**（可编辑、删除或提升为插队纠偏）；与左侧网页端 **双向同步新建对话**，支持侧边栏菜单直接在新标签页打开会话，并在任务运行中通过导航守卫防止误切会话。
  - **历史会话还原与防污染渲染**：自动从页面 DOM 还原对话记录与工具时间线，流式剥离底层协议围栏与模型回显的 `results` 冗余结果，仅展示干净的 Markdown（支持超长代码块自动折叠）、工具进度卡片、红绿 Diff 与终端输出。
- **双平台随时热备接力 + Gemini 额度实时看板**
  - 同时支持 **Gemini 网页版** 与 **Google AI Studio（含 Chat 与 Build 模式）**。平时可一键切换默认通道；遇到网页限流或异常时，点击 **「一键切换至 Google AI Studio 续跑」** 即可打包当前改动与测试状态无缝接力。
  - 侧边栏内置 **Gemini Usage 额度卡片**，支持后台自动/手动探测 `gemini.google.com/usage`，直观展示当前订阅徽章、各项配额的已用/剩余进度条与重置倒计时，并可一键跳转官方用量页。
- **双通道接入外部 MCP 工具，云端与本地各司其职**
  - **公网云端服务交给 Gemini 原生**：像 GitHub、Google Workspace、Notion 这类公网连接器，直接在 Gemini 网页端 `Customize → Connectors` 开启即可，由 Google 云端零配置执行，需要你在网页点确认时工作台会提醒并支持一键跳转。
  - **本机与内网工具交给本地助手**：像本地 SQLite/Postgres 数据库、Docker、浏览器自动化、内网 API 等云端连不上的 MCP 服务，直接把 Claude Desktop 或 Cursor 的 `mcpServers` 配置粘进工作台（或一键扫描导入），即可在本地安全调用，密钥只留在你电脑上。
- **长日志自动“瘦身”，保护宝贵的上下文窗口**
  - 跑全量测试或大型构建时，终端动辄吐出几万字日志。本地助手内置 **语义降噪引擎**（自动洗掉进度条乱码、把成百上千行重复的 `PASS` 折叠成摘要，完整保留报错堆栈，原始长日志无损存进 `.gcb/logs/` 供随时查阅）；如果本机装了 [RTK](https://github.com/rtk-ai/rtk)，还会自动联动启用命令行级极限省流并在卡片上显示省流比例。
- **长链路自治推进与协议漂移自愈**
  - 默认不限制最大轮次（`maxRounds = 0`），支持复杂任务的多轮连续自治探索与修改，内置结构化任务规划提示与非阻塞探索收敛提醒，避免无休止只读不改。
  - 遇到模型偶尔漏写协议头、围栏标签误写、裸 JSON 简写或输出截断时，工作台自动分类校准（每条失败链最多 1 次自动自愈预算，连续异常即刻熔断暂停），配合可配置超时自动重试策略，拒绝死循环刷屏。
- **多任务并发、后台跑命令与多助手协同**
  - **多会话并发与跨浏览器多目录项目**：支持在多个标签页中并行运行独立任务；支持将多个授权目录组合为 **多目录 Project**，配置持久化在本地 Host，跨浏览器自动同步。
  - **耗时命令丢后台**：编译、测试、打包等慢操作可在后台安静运行，主助手继续排查问题，命令结束自动通知。
  - **复杂任务自动分身**：主助手可同时派出 1～4 个分工明确的子代理（查代码的 `explore`、改代码的 `coder`、跑测试的 `verifier`、做审查的 `reviewer`）并行推进。
  - **文件锁冲突确认与 Git Worktree 隔离**：并发触及同一文件时触发交互式文件锁确认防止误覆盖；高风险改动可在独立 Git Worktree 副本中完成，你在右侧审阅完 Diff 后再决定 **一键合入主工作区** 或 **丢弃副本**。
- **安全有底线，每一步都由你拍板**
  - **绝不越界**：只允许访问你亲手授权的项目文件夹；陌生仓库里的 `.mcp.json` 必须经你明确点击信任后才会启动。
  - **敏感信息保护**：自动拦截 `.env`、私钥、证书等凭据文件，并对回传输出做密钥脱敏。
  - **三档权限 + 随时反悔**：支持 **Ask（只读）**、**Edit（默认，改文件或跑命令前需你批准）**、**Agent（授权范围内高效执行）**；每次修改前自动留档，输入 `/undo` 即可一键还原。

## 快速上手

### 方式一：下载预编译 Release 包（推荐）

前往仓库的 **GitHub Releases** 页面下载最新版本的对应产物（均附带 `SHA256SUMS.txt` 校验）：

1. **安装 Chrome MV3 扩展**：
   - 下载并解压 `gemini-coding-bridge-extension-v*-chrome.zip`。
   - 打开 Chrome 访问 `chrome://extensions/`，开启右上角 **开发者模式**，点击 **加载已解压的扩展程序** 并选择解压目录。
   - 打开扩展侧边栏右上角 **设置** 面板，复制自动识别的 32 位 **Chrome 扩展固定 ID**。
2. **安装并一键绑定本地助手（Rust Native Host）**：
   - **Windows（推荐安装包）**：运行 `GeminiCodingBridge-Host-Setup-v*.exe`（免管理员权限），按向导粘贴 32 位扩展 ID 完成安装。
   - **Windows（绿色便携版）**：解压 `gemini-coding-bridge-host-v*-windows-x64.zip`，双击 `gcb-setup.exe` 粘贴 32 位扩展 ID 点击 **一键绑定并初始化**。
   - **Linux / macOS**：解压对应平台 `.tar.gz`，执行：
     ```bash
     ./gcb-host register --extension-id <你的32位扩展ID>
     ./gcb-host doctor
     ```
3. **授权项目并开始使用**：
   - 回到扩展侧边栏 **设置** 面板，确认显示 **本地已连接** 并添加要授权的本地项目目录，即可在 Gemini 或 AI Studio 页面中打开工作台开始写代码。

### 方式二：从源码本地构建

1. **构建本地助手与绑定工具（Rust）**：
   ```bash
   cd host
   # Windows 同时构建 gcb-host 与图形绑定工具 gcb-setup
   cargo build --release --bin gcb-host --bin gcb-setup
   # Linux / macOS 构建 gcb-host
   cargo build --release --bin gcb-host
   ```
2. **构建浏览器扩展**：
   ```bash
   cd extension
   npm ci
   npm run build
   ```
3. 在 `chrome://extensions/` 加载 `extension/.output/chrome-mv3`，随后通过 `host/target/release/gcb-setup.exe`（Windows，或 `installer/windows/Launch-Setup.cmd`）或 `gcb-host register --extension-id <扩展ID>` 完成绑定。详细步骤见 [Windows 安装与连接指南](./docs/INSTALL_WINDOWS.md)。

### 开始写代码

打开 Gemini 网页版或 Google AI Studio，点击页面悬浮入口或浏览器扩展图标呼出工作台，选好项目目录与模型，直接像跟同事聊天一样发需求即可，例如：

- *“并行检索鉴权、路由与数据库模块的核心调用链，帮我整理一份架构小结”*
- *“后台启动全量测试，同时帮我定位最近改动引发的边界异常”*
- *“在独立 Worktree 里为工具函数补齐单元测试并跑通”*
- 也可以直接 `Ctrl+V` 粘贴一张报错或界面截图，让它结合本地代码直接排查修复。

## 常用快捷指令

在工作台输入框里，除了自然语言与图片附件，还支持几个顺手的小命令：

| 指令 | 作用 |
| :--- | :--- |
| `/undo` | 一键把本地文件回滚到最近一次修改前的状态 |
| `/review` | 切到右侧「变更 Diff」面板，集中审阅所有代码改动 |
| `/agents` | 切到右侧「并行与后台」面板，查看各个子代理进度、独立轨迹和后台命令输出 |
| `/mcp` | 切到右侧「MCP」面板，导入或管理本地 `stdio` / 内网 `HTTP` MCP 工具服务 |
| `/compact` | 把当前进展打包成精炼的交接摘要，或直接在右侧面板一键热备接力到另一平台 |
| `@子代理ID 指令` | 直接向某个正在运行或已暂停的子代理发送定向补充指令 |

## 写给开发者的技术速览

如果你关心底层实现、安全边界或想参与二次开发，这里是最核心的工程设计：

- **零端口 Native Messaging 架构（ADR-05）**：扩展仅声明 `gemini.google.com` 与 `aistudio.google.com` 最小宿主权限，基于 `connectNative` 与 Rust `gcb-host` 通过长度前缀 JSON-RPC 通信，本机零开放监听端口；Host 侧支持 `projects.get` / `projects.set` 跨浏览器多目录项目持久化，Windows 侧提供独立 Rust GUI 工具 `gcb-setup` 完成免提权 HKCU 注册与自检。
- **内嵌分屏宿主与页面同步机制**：`inpage/workbench-host` 与 `navigation-guard` 实现无刷新 SPA 级会话同步、分屏宽度持久化与运行中防误切保护；`adapter/model-picker` 静默探测并镜像原生模型与 Thinking 菜单；`adapter/usage-reader` 与 `gemini-usage-service` 通过后台探针安全缓存账户用量。
- **多任务调度、并发锁与容错策略**：`SessionManager` 协调多会话并发，结合 Host 文件级路径租约与工作台 `file-lock` 交互确认防止并发写冲突；持久化 `journal.jsonl` 支持断线对账，未确认副作用绝不盲目重放。
- **原生双通道 MCP 客户端中枢（ADR-10）**：`gcb-host` 原生实现 MCP `2025-03-26` JSON-RPC 传输（子进程 `stdio` 与内网 `Streamable HTTP / SSE`），支持 `${ENV_VAR}` 注入、项目级 `.mcp.json` 信任门禁、渐进式工具目录（`tool_lookup` / `get_tool_schema`）以及大体积响应自动落盘防爆窗。
- **双层终端输出降噪、协议漂移自愈与双平台适配器（ADR-11）**：
  - **双轨输出管道**：内置 ANSI/CR 清洗与测试框架语义折叠器 + 本机 `rtk` 白名单安全重写（拦截重定向、管道与写操作），大模型接收高信噪比摘要与 `.gcb/logs/` 指针，人类工作台保留完整本地终端缓冲。
  - **四分类漂移自愈**：区分围栏标签误写（零轮次无损归一化）、协议头漏写、裸 JSON 简写与超长截断，严格执行每条失败链最多 1 次自动校准预算，杜绝死循环重试；流式过滤器同步剥离模型回显的 `type:"results"` 内部包裹块。
  - **AI Studio 虚拟滚动防重放**：针对 Angular 虚拟列表重挂载特性设计正向溯源门禁（Positive Provenance Gate）并严格排除 `.monaco-editor` 代码区，确保长会话滚动零误触发。

### 项目结构

```text
gemini-coding-bridge/
├── extension/          # Chrome MV3 扩展（WXT + TypeScript：内嵌/独立工作台、侧边栏、审计台、双平台适配器、模型/图片/用量与多任务调度）
├── host/               # Rust 本地守护进程与工具（gcb-host / gcb-setup：路径沙箱、审批、租约、Worktree、MCP Hub 与输出降噪/RTK）
├── shared/             # 协议与 RPC Schema 定义及跨语言一致性样例
├── installer/windows/  # Windows Inno Setup 安装脚本与免提权配置脚本（Launch-Setup.cmd）
├── .github/workflows/  # CI 自动校验与跨平台 GitHub Release 打包流水线
├── tests/e2e/          # Playwright 端到端测试（工作台、多子代理、外部 MCP、双平台切换与 RTK 降噪）
└── docs/               # 产品规范、架构决策（ADR）与 V2/V3/V4/V5 演进设计文档
```

### 运行完整测试

```bash
# Rust 本地助手单元测试、MCP Hub、并发/Worktree 与输出压缩/RTK 集成测试
cd host && cargo test

# 扩展类型检查、单元测试、构建与 Playwright 端到端测试
cd extension
npm run typecheck
npm test
npm run build
npm run test:e2e
```

## 深入文档

- [Windows 11 一站式安装与连接指南](./docs/INSTALL_WINDOWS.md)
- [V5 终端输出压缩（RTK）、协议漂移自愈与 AI Studio 双平台兜底方案](./docs/V5_RESILIENCE_COMPRESSION_AND_MULTIPLATFORM_PLAN.md)
- [V4 外部 MCP 扩展与 Gemini 云端连接器双通道协同方案](./docs/V4_MCP_INTEGRATION_PLAN.md)
- [V3 并行子代理与异步执行设计方案](./docs/V3_SUBAGENT_AND_PARALLEL_EXECUTION_PLAN.md)
- [V2 三栏工作台与自治循环重构计划](./docs/V2_WORKBENCH_AND_AGENT_LOOP_PLAN.md)
- [产品需求与技术规范（SPEC）](./docs/SPEC.md)
- [架构决策记录（ADR）](./docs/ADR.md)
- [测试矩阵与发布标准](./docs/TEST_MATRIX.md)
- [验收报告](./docs/RELEASE_REPORT.md)
