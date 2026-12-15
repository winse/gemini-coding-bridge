# 测试矩阵与发布验收标准 (Test Matrix)

本文档对应 `docs/SPEC.md` 第 13～14 节，定义 `gemini-coding-bridge` v0.1 各模块的自动化测试覆盖矩阵与发布门禁。

## 1. 模块化自动化测试矩阵

| 测试组 | 覆盖模块 | 关键测试用例 | 预期门禁标准 | 测试位置 |
|---|---|---|---|---|
| **协议与 Framing** | `shared/`、`extension/src/protocol/`、`host/src/transport.rs` | 半截 JSON、正文/历史夹杂代码块、错误 session/request/round、未知工具名、超过 256 KiB 超长帧、超深嵌套 JSON | 拒绝执行并返回 `INVALID_PROTOCOL` / `OUTPUT_LIMIT` / `TOOL_NOT_FOUND`；TS 与 Rust 通过同一组共享 fixtures | `extension/tests/protocol.test.ts`、`host/tests/framing_and_contract.rs` |
| **网页 DOM 适配** | `extension/src/adapter/` | 流式生成中状态、DOM 重渲染、SPA 会话路由切换、同命令新轮次、输入框已有用户草稿保护 | 未稳定前绝不触发解析；草稿非空时拒绝覆盖发送；路由变化立即触发重绑定警告 | `extension/tests/adapter.test.ts` |
| **安全文件系统** | `host/src/filesystem/` | `..` 路径穿越、绝对路径/盘符、UNC 路径、Windows ADS（`file.txt:secret`）、空字节、指向工作区外的符号链接/reparse point、`.gitignore`/`.gcbignore`、UTF-8 BOM 与 CRLF 保留 | 越权路径一律返回 `INVALID_PATH`；二进制/非 UTF-8 明确拒绝；编辑后保留原文件换行符与 BOM | `host/tests/filesystem_and_edit.rs` |
| **精确编辑与乐观锁** | `host/src/filesystem/edit.rs`、`host/src/journal.rs` | `expectedHash` 不一致、多处匹配冲突、新建已存在文件、中途失败非跨文件回滚、同目录临时文件原子替换、Journal 状态落盘 | Hash 或匹配数不符返回 `FILE_CHANGED` / `PATCH_CONFLICT`；成功写入后读回校验 SHA-256 | `host/tests/filesystem_and_edit.rs` |
| **权限与隐私边界** | `host/src/policy.rs`、`extension/src/approval/` | Ask/Edit/Agent 三模式矩阵、未授权 workspace、伪造/过期（>5 分钟）/摘要不匹配的 `approvalId`、`.env*`/私钥/凭据文件访问、命令输出包含 API Key/Token | Host 独立强校验拒绝越权；敏感文件返回 `SENSITIVE_FILE`；输出含密钥自动拦截脱敏 | `host/tests/policy_and_security.rs` |
| **Shell 与后台进程** | `host/src/jobs/` | `program+args` 执行、非零退出码、UTF-8 中文输出、长任务转为 `jobId` 增量 `poll_job`、超时强杀、`stop_job` 子进程树回收、4 MiB 环形缓冲与 12 KiB 回传预算 | 真实反映退出码；超时标记 `timedOut: true`；停止后子进程被清理且无孤儿残留 | `host/tests/jobs_and_shell.rs` |
| **Agent 状态机与恢复** | `extension/src/agent/`、`extension/src/storage/` | 10+ 轮连续闭环、同批只读并发与写操作串行审批、相同 `operationId` 幂等防重放、`STARTED` 断线标记 `UNKNOWN_OUTCOME`、暂停/停止、会话切换隔离 | 10 轮闭环零重复执行；`UNKNOWN` 状态强制暂停等待人工核验，绝不自动重跑副作用命令 | `extension/tests/agent_and_recovery.test.ts` |
| **端到端与 UI 视觉验证** | `extension/entrypoints/sidepanel/`、`tests/e2e/` | 极简默认视图（无逐调用大卡片）、待批准命令/Diff 预览抽屉、可展开原始日志、Mock Gemini 10 轮自动闭环、执行中切换会话保护 | Playwright 自动化跑通并产出真实界面截图证据 | `tests/e2e/bridge.spec.ts` |

## 2. 发布门禁清单（Release Gate）

1. **零端口监听**：Host 仅通过 `stdin/stdout` 帧通信，不包含任何 HTTP/WebSocket/TCP 监听代码。
2. **双端契约一致**：`shared/fixtures/` 下全部正例与反例同时通过 TypeScript（Vitest + Zod）与 Rust（Cargo Test + Serde）测试。
3. **Mock Gemini 10 轮连续闭环**：端到端测试模拟搜索 → 读取 → 预览审批修改 → 运行测试失败 → 二次修改 → 重跑测试通过 → `done` 汇总全流程，无重复副作用。
4. **Windows 安装就绪**：提供完整的 Host Manifest 生成、HKCU 无管理员注册/卸载 PowerShell 脚本及 Inno Setup 安装配置（`installer/windows/`）。
