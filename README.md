# Gemini Coding Bridge

连接 **Gemini 网页端** 与 **本地开发环境** 的极简编程桥接工具（Chrome Manifest V3 扩展 + Rust Native Host）。

保留 Gemini 原生网页聊天体验与现有订阅模型选择，无需启动本地 HTTP 服务、无需配置复杂 MCP 地址或内网穿透，在单个授权工作区内完成 **“理解需求 → 搜索/读取代码 → 预览并修改文件 → 执行构建与测试 → 根据反馈修复 → 总结”** 的可控闭环。

## 核心特性

- **零端口 Native Messaging 架构**：通过 Chrome `connectNative` 与本地 Rust Host 进行有界（256 KiB）JSON-RPC 通信，不监听任何 TCP/HTTP 端口，`stdout` 仅输出长度前缀协议帧。
- **极简低打扰 Side Panel**：采用原生 HTML/CSS/DOM API（纯 `textContent` 防 XSS，包体积约 152 KB）；默认仅展示连接与会话绑定状态、当前轮次摘要、必要的修改/命令审批及测试结论；完整 Unified Diff、原始输出与审计日志按需展开。
- **GCB/1 结构化围栏协议**：应用层仅接受唯一独立的 `gcb` 代码块，强制回显 `session` / `request` / `round` 三元组，忽略历史引用块与普通正文 JSON。
- **Host 权威安全边界**：
  - 仅允许访问用户显式授权的项目根目录，逐段阻断路径穿越、盘符/UNC、Windows ADS、保留设备名与越界符号链接/Reparse Point。
  - 支持 **Ask / Edit（默认）/ Agent** 三层权限模式；一次性审批令牌（`approvalId`）绑定操作摘要、预期文件 SHA-256 与 5 分钟有效期；自动回传默认关闭（`autoSend: false`）。
  - 硬性拦截 `.env*`、私钥证书、`.npmrc`、`.git/config` 等凭据文件，并对命令输出中的常见密钥 Token 自动脱敏。
  - 原子文件替换保留原有 UTF-8 BOM 与 CRLF/LF 换行格式；持久化 `journal.jsonl` 支持崩溃断线对账（`UNKNOWN_OUTCOME` 绝不自动重放副作用命令）。

## 目录结构

```text
gemini-coding-bridge/
  extension/          # Chrome MV3 扩展 (WXT + TypeScript strict + Zod + Vitest)
  host/               # 本地原生守护进程 (Rust Cargo 工程：gcb-host)
  shared/             # GCB/1 与 Native RPC JSON Schema 及跨语言一致性测试样例
  installer/windows/  # Windows Native Host 清单模板、HKCU 注册/卸载脚本与 Inno Setup 配置
  tests/e2e/          # 连接真实 Rust Host 的 Playwright 全链路端到端闭环测试
  docs/               # 完整项目文档 (SPEC.md, ADR.md, TEST_MATRIX.md, INSTALL_WINDOWS.md, RELEASE_REPORT.md)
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
npm test            # Vitest 协议、DOM 适配与 10 轮闭环恢复单测
npm run build       # 构建 .output/chrome-mv3 扩展包
npm run test:e2e    # 运行连接真实 gcb-host 的 Playwright 端到端测试
```

## 文档目录（`docs/`）

- [产品需求、技术架构与开发实施规范 (`docs/SPEC.md`)](./docs/SPEC.md)
- [架构决策记录 (`docs/ADR.md`)](./docs/ADR.md)
- [测试矩阵与发布标准 (`docs/TEST_MATRIX.md`)](./docs/TEST_MATRIX.md)
- [Windows 11 安装、固定扩展 ID 配置与连接指南 (`docs/INSTALL_WINDOWS.md`)](./docs/INSTALL_WINDOWS.md)
- [v0.1 实施与测试验收报告 (`docs/RELEASE_REPORT.md`)](./docs/RELEASE_REPORT.md)
