# Gemini Coding Bridge

连接 **Gemini 网页端** 与 **本地开发环境** 的极简编程桥接工具（Chrome Manifest V3 扩展 + Rust Native Host）。

保留 Gemini 原生网页订阅与模型选择，无需启动本地 HTTP 服务、无需配置复杂 MCP 地址或内网穿透，在单个授权工作区内完成 **“理解需求 → 搜索/读取代码 → 预览并修改文件 → 执行构建与测试 → 根据反馈修复 → 总结”** 的可控闭环。

## 核心特性

- **一页式初始化注册配置台（零监听端口）**：
  - **浏览器端一站式配置页（`setup.html`）**：首次安装自动打开（或从 Side Panel 随时呼出），在一页内集中完成环境核对、当前 32 位扩展 ID 自动识别、`gcb-host.exe` 路径与初始项目目录填写、默认权限策略设置、一键生成 PowerShell / CLI 注册指令以及同页实时 Host 握手验证。
  - **Windows 桌面单窗口向导与 CLI 自注册**：内置免管理员权限的 `installer/windows/Launch-Setup.cmd`（`Setup-GUI.ps1`）原生窗口向导，以及 `gcb-host register | doctor | unregister` 自注册诊断子命令。
- **零歧义实时交互反馈与宽屏活动审计台（`activity.html`）**：
  - **强区分轮次归属**：Side Panel 内置「自动进行中（蓝灯脉冲）vs 需要你介入（琥珀色高亮）」状态主横幅、1 秒级实时耗时计时器、单轮 4 步微进度条与 Chrome 扩展图标角标提醒。
  - **独立宽屏活动审计台（`activity.html`）**：结构化记录每次工具调用的入参命令、目标文件、耗时、退出码、分离的 `stdout/stderr` 与红绿着色 Unified Diff，支持多维筛选、关键词搜索与一键导出审计 JSON。
- **零端口 Native Messaging 架构**：通过 Chrome `connectNative` 与本地 Rust Host 进行有界（256 KiB）JSON-RPC 通信，不监听任何 TCP/HTTP 端口，`stdout` 仅输出长度前缀协议帧。
- **GCB/1 结构化围栏协议与 Host 权威安全边界**：
  - 仅允许访问用户显式授权的项目根目录，逐段阻断路径穿越、盘符/UNC、Windows ADS、保留设备名与越界符号链接/Reparse Point。
  - 支持 **Ask / Edit（默认）/ Agent** 三层权限模式；一次性审批令牌（`approvalId`）绑定操作摘要、预期文件 SHA-256 与 5 分钟有效期；硬性拦截 `.env*`/私钥证书等凭据文件并对命令输出脱敏。
  - 原子文件替换保留原有 UTF-8 BOM 与 CRLF/LF 换行格式；持久化 `journal.jsonl` 支持崩溃断线对账（`UNKNOWN_OUTCOME` 绝不自动重放副作用命令）。

## 目录结构

```text
gemini-coding-bridge/
  extension/          # Chrome MV3 扩展 (WXT + TypeScript strict + sidepanel/setup/activity 三页面)
  host/               # 本地原生守护进程 (Rust Cargo 工程：gcb-host，含 register/doctor/unregister CLI)
  shared/             # GCB/1 与 Native RPC JSON Schema 及跨语言一致性测试样例
  installer/windows/  # Windows 单窗口图形配置向导 (Launch-Setup.cmd / Setup-GUI.ps1)、HKCU 脚本与 Inno Setup
  tests/e2e/          # 连接真实 Rust Host 的 Playwright 全链路端到端测试（闭环、反馈、初始化、活动审计）
  docs/               # 完整项目文档与 V2 演进规划
```

## 快速构建与测试

### 1. Rust Native Host

```bash
cd host
cargo build --release
cargo test
```

### 2. Chrome MV3 扩展与全栈 E2E 测试

```bash
cd extension
npm install
npm run typecheck   # TypeScript strict 类型检查
npm test            # Vitest 协议、初始化、反馈、活动审计与闭环恢复单测
npm run build       # 构建 .output/chrome-mv3 扩展包（含 sidepanel/setup/activity）
npm run test:e2e    # 运行 Playwright 全套端到端与视觉验收测试
```

## 文档目录（`docs/`）

- [V2 深度调研与重构计划：主对话工作台与双层自治 Agent Loop (`docs/V2_WORKBENCH_AND_AGENT_LOOP_PLAN.md`)](./docs/V2_WORKBENCH_AND_AGENT_LOOP_PLAN.md)
- [产品需求、技术架构与开发实施规范 (`docs/SPEC.md`)](./docs/SPEC.md)
- [架构决策记录 (`docs/ADR.md`)](./docs/ADR.md)
- [测试矩阵与发布标准 (`docs/TEST_MATRIX.md`)](./docs/TEST_MATRIX.md)
- [Windows 11 一站式初始化注册、固定扩展 ID 与连接指南 (`docs/INSTALL_WINDOWS.md`)](./docs/INSTALL_WINDOWS.md)
- [v0.1 实施与测试验收报告 (`docs/RELEASE_REPORT.md`)](./docs/RELEASE_REPORT.md)
