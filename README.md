# Gemini Coding Bridge

**复用现有的 Gemini 网页版与 Google AI Studio 账号，零开放端口直连本地代码库，打造支持改文件、跑命令、接 MCP 与多代理并行的 AI 编程工作台。**

由 **Chrome MV3 扩展** 与轻量 **Rust Native Host** 组成，无需额外 API 费用或本地代理服务，在授权范围内完成从提需求到改代码、跑测试、审 Diff 与一键回滚的完整闭环。

## 核心能力

- **网页内嵌分屏工作台**：在 `gemini.google.com` 与 `aistudio.google.com` 页面一键呼出分屏，直接同步切换原生模型与 Thinking 等级，支持粘贴图片、历史行内重跑、后续消息排队与插队纠偏。
- **双平台热备 + 用量看板**：支持 Gemini 与 AI Studio（Chat / Build）限流时一键续跑；内置 Gemini Usage 额度与重置倒计时，并支持按账号持久化本地历史镜像。
- **双通道 MCP 协同**：公网连接器直接走 Gemini 原生 `Connectors`，本机/内网数据库、Docker 等通过本地 MCP Hub 安全调用，密钥仅留在本地。
- **日志降噪与协议自愈**：内置终端语义折叠与 [RTK](https://github.com/rtk-ai/rtk) 省流引擎保护上下文；支持无限轮自治推进、协议漂移自动校准与超时重试。
- **并发任务与多代理分工**：支持多会话并行、跨浏览器多目录项目、后台命令异步通知，以及 `explore` / `coder` / `verifier` / `reviewer` 子代理与 Git Worktree 隔离。
- **权限可控、随时撤回**：仅访问授权目录，自动拦截 `.env` / 私钥等敏感文件；提供 **Ask（只读）/ Edit（默认）/ Agent** 三档权限、并发文件锁确认与 `/undo` 一键回滚。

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

打开 Gemini 网页版或 Google AI Studio，呼出工作台并选好项目目录与模型，直接发需求即可，例如：

- *“并行检索鉴权、路由与数据库模块的核心调用链，帮我整理一份架构小结”*
- *“后台启动全量测试，同时帮我定位最近改动引发的边界异常”*
- *“在独立 Worktree 里为工具函数补齐单元测试并跑通”*
- 直接 `Ctrl+V` 粘贴报错或界面截图，结合本地代码直接排查修复。

## 常用快捷指令

| 指令 | 作用 |
| :--- | :--- |
| `/undo` | 一键把本地文件回滚到最近一次修改前的状态 |
| `/review` | 切到右侧「变更 Diff」面板，集中审阅所有代码改动 |
| `/agents` | 切到右侧「并行与后台」面板，查看子代理进度、轨迹与后台命令输出 |
| `/mcp` | 切到右侧「MCP」面板，导入或管理本地 `stdio` / 内网 `HTTP` MCP 工具服务 |
| `/compact` | 将当前进展打包成精炼交接摘要，或在右侧面板一键热备接力到另一平台 |
| `@子代理ID 指令` | 直接向正在运行或已暂停的子代理发送定向补充指令 |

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
