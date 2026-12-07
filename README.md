# Gemini Coding Bridge

连接 **Gemini 网页端** 与 **本地开发环境** 的极简编程桥接工具（Chrome Manifest V3 扩展 + Rust Native Host）。

保留 Gemini 原生网页聊天体验与现有订阅模型选择，无需启动本地 HTTP 服务、无需配置复杂 MCP 地址或内网穿透，在单个授权工作区内完成 **“理解需求 → 搜索/读取代码 → 预览并修改文件 → 执行构建与测试 → 根据反馈修复 → 总结”** 的可控闭环。

## 核心特性

- **零端口 Native Messaging 架构**：通过 Chrome `connectNative` 与本地 Rust Host 进行有界（256 KiB）JSON-RPC 通信，不监听任何 TCP/HTTP 端口。
- **极简低打扰 Side Panel**：默认仅呈现连接与会话绑定状态、当前轮次摘要、必要的修改/命令审批及测试结论；完整 Diff、原始命令输出与协议日志按需展开。
- **GCB/1 结构化围栏协议**：应用层采用唯一独立的 `gcb` 代码块传递工具调用，严格校验 `session` / `request` / `round` 三元组，杜绝误解析历史消息或普通正文。
- **Host 权威安全边界**：
  - 仅允许访问用户通过原生选择器显式授权的项目根目录，阻断路径穿越、UNC、ADS 与越界符号链接/reparse point。
  - 支持 **Ask / Edit（默认）/ Agent** 三层权限模式，一次性审批令牌（`approvalId`）绑定操作摘要、预期文件 SHA-256 与 5 分钟有效期。
  - 自动拦截 `.env*`、私钥、凭据文件及常见输出密钥格式。
  - 操作审计日志（Journal）先落盘后执行，支持断线恢复对账与 `UNKNOWN_OUTCOME` 防重放保护。

## 目录结构

```text
gemini-coding-bridge/
  extension/          # Chrome MV3 扩展 (WXT + TypeScript + 原生 Side Panel)
  host/               # 本地原生守护进程 (Rust Cargo 工程)
  shared/             # GCB/1 与 Native RPC JSON Schema 及跨语言一致性测试样例
  installer/windows/  # Windows Native Host 清单、HKCU 注册/卸载脚本与 Inno Setup 配置
  tests/e2e/          # Mock Gemini + Side Panel Playwright 端到端闭环测试
  docs/               # 产品与架构规范 (SPEC.md, ADR.md, TEST_MATRIX.md, RELEASE_REPORT.md)
```

## 文档索引

- [产品需求、技术架构与开发实施规范 (`docs/SPEC.md`)](./docs/SPEC.md)
- [架构决策记录 (`docs/ADR.md`)](./docs/ADR.md)
- [测试矩阵与发布标准 (`docs/TEST_MATRIX.md`)](./docs/TEST_MATRIX.md)
