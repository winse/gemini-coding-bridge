# Gemini Coding Bridge

**复用现有的 Gemini 网页版与 Google AI Studio 账号，零开放端口直连本地代码库，打造支持改文件、跑命令、接 MCP 与多代理并行的 AI 编程工作台。**

由 **Chrome MV3 扩展** 与轻量 **Rust Native Host** 组成，无需额外 API 费用或本地代理服务，在授权范围内完成从提需求到改代码、跑测试、审 Diff 与一键回滚的完整闭环。

![Gemini Coding Bridge 工作台预览](./docs/assets/workbench-preview.png)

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
| `/review` | 切到右侧「Diff」页签，集中审阅所有代码改动 |
| `/agents` | 切到右侧「任务」页签，查看子代理进度、轨迹与后台命令输出 |
| `/mcp` | 切到右侧「MCP」页签，导入或管理本地 `stdio` / 内网 `HTTP` MCP 工具服务 |
| `/compact` | 将当前进展打包成精炼交接摘要，或在右侧「配置项」一键热备接力到另一平台 |
| `@子代理ID 指令` | 直接向正在运行或已暂停的子代理发送定向补充指令 |

## 写给开发者的技术速览

如果你想了解底层怎么做、为什么安全、或者参与二次开发，核心就这 5 件事：

- **不开放任何本地端口**：浏览器扩展只通过 Chrome 官方 `Native Messaging` 管道与本机 Rust 进程 `gcb-host` 通信，没有本地 HTTP 服务、不用担心局域网或恶意网页扫端口；Windows 上还自带图形化绑定工具 `gcb-setup`，无需管理员权限即可完成配置。
- **直接嵌在原网页里，不打断原对话**：工作台通过无刷新内嵌分屏挂在 Gemini / AI Studio 页面上，切换历史会话、模型或 Thinking 档位都会实时同步；同时把每个账号的对话历史落盘到本机数据库，换浏览器或重装扩展也不丢记录。
- **多任务并发不打架**：同时跑多个标签页或子代理时，Host 层会给正在修改的文件加锁，遇到冲突会弹窗让你确认；每一步操作都记在本地日志里，断线重连后只对账、不盲目重复执行。
- **本地 MCP 密钥不出本机**：`gcb-host` 内置 MCP 客户端，直接托管本机命令行（`stdio`）和内网 HTTP 工具，凭据只通过本地环境变量注入；工具太多时自动按需检索，返回结果过大时自动落盘，避免撑爆对话上下文。
- **长任务不卡死、不乱跑**：终端输出会先做降噪折叠（可选配合 `rtk` 进一步省流），把精炼摘要发给模型、完整日志留在本地给你看；如果模型偶尔漏写协议块或格式写偏，扩展会自动纠偏 1 次再继续，避免死循环。

### 项目结构

```text
gemini-coding-bridge/
├── extension/          # Chrome MV3 扩展（WXT + TypeScript：内嵌/独立工作台、侧边栏、审计台、双平台适配器与多任务调度）
├── host/               # Rust 本地助手与绑定工具（gcb-host / gcb-setup：路径沙箱、审批、文件锁、Worktree、MCP 与日志降噪）
├── shared/             # 协议与 RPC Schema 定义及跨语言一致性样例
├── installer/windows/  # Windows Inno Setup 安装脚本与免提权配置脚本
├── .github/workflows/  # CI 自动校验与跨平台 GitHub Release 打包流水线
├── tests/e2e/          # Playwright 端到端测试
└── docs/               # 产品规范、架构决策（ADR）与各版本演进设计文档
```

### 运行完整测试

```bash
# Rust 本地助手单元测试、MCP、并发/Worktree 与输出压缩集成测试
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
