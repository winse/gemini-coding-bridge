# Gemini Coding Bridge v0.1 实施与测试验收报告

版本：`v0.1.0` · 验证日期：`2026-12-07`

## 1. 任务拆分完成情况（P0-01 至 P3-01）

| 任务 ID | 模块交付物 | 自动化验证与验收结果 | 状态 |
|---|---|---|---|
| **P0-01 (PoC)** | WXT MV3 扩展最小权限配置、原生 Side Panel、`gcb-host` `hello`/`health` 握手、HKCU 注册/卸载脚本 | `host/tests/framing_and_contract.rs` 实测二进制 `stdin/stdout` 帧握手通过，零监听端口 | 已完成 |
| **P0-02 (PoC)** | `workspace.pick`/`list`/`revoke`、Windows 原生目录选择器、安全读取与 `git status --short` | 临时 Git 仓库实机子进程调用 `git status --short` 退出码与输出核验通过 | 已完成 |
| **P0-03 (PoC)** | `DomGeminiAdapter`（集中语义选择器、MutationObserver 防抖稳定检测、草稿保护、SPA 路由监听） | `extension/tests/adapter.test.ts` 验证流式未闭合围栏不误触发、非空草稿拒绝覆盖 | 已完成 |
| **P1-01 (契约)** | `shared/schemas/`、`shared/fixtures/contract-cases.json`、256 KiB Framing 与 32 层 JSON 深度限制 | Rust 与 TypeScript 双端共享同一组正反例 fixtures 全部通过 | 已完成 |
| **P1-02 (文件)** | `safe_path.rs`（防穿越/UNC/ADS/设备名/外链符号链接/Reparse Point/TOCTOU）、`project_info`、`list_files`、`search`、`read_files` | `host/tests/filesystem_and_edit.rs` 验证外链符号链接拦截、二进制拒绝、`.gcbignore` 过滤与分页 | 已完成 |
| **P1-03 (编辑)** | `tool.preview` Diff 生成、`edit_files`、`write_file`、SHA-256 乐观锁、UTF-8 BOM/CRLF 保留、同目录临时文件原子替换、`journal.jsonl` | 并发 Hash 冲突返回 `FILE_CHANGED`，写入后读回校验 SHA-256 并保留 BOM 与 CRLF | 已完成 |
| **P1-04 (Shell)** | `run_command`、`start_job`、`poll_job`、`stop_job`、4 MiB 环形缓冲、12 KiB 错误优先摘要、Windows Job Object / Unix 进程组清理 | `host/tests/policy_and_jobs.rs` 验证中文输出、长任务轮询及 `stop_job` 孙进程树清理 | 已完成 |
| **P1-05 (安全)** | Ask/Edit/Agent 三层策略、一次性 5 分钟 TTL 绑定参数摘要的 `approvalId`、敏感文件（`.env*`/私钥）阻断与输出 Token 脱敏 | 越权、过期审批、重放审批全部返回拒绝；GitHub/API Token 输出自动替换为 `[REDACTED_*]` | 已完成 |
| **P2-01 (Agent)** | SPEC 6.2 初始化 Prompt、唯一独立 `gcb` 围栏解析、并发只读 + 串行审批执行、48 KiB 单轮预算、同轮读写依赖拆轮 | `extension/tests/agent_and_recovery.test.ts` 完成 **10 轮连续闭环**，零重复 `operationId` | 已完成 |
| **P2-02 (恢复)** | IndexedDB 检查点、Host 启动 `STARTED -> UNKNOWN` 对账、断线/会话切换隔离、暂停与停止回收 | 模拟崩溃后恢复自动标记 `UNKNOWN_OUTCOME` 并暂停；切换会话立即隔离旧任务结果 | 已完成 |
| **P2-03 (UI)** | 极简深色工作室 Side Panel、`textContent` 防 XSS、按需展开 Diff/审计日志抽屉 | `tests/e2e/bridge.spec.ts` 连接真实 `gcb-host` 跑通全链路闭环并生成 3 张高分屏截图 | 已完成 |
| **P3-01 (发布)** | `installer/windows/installer.iss`（Inno Setup）、`docs/INSTALL_WINDOWS.md`、`docs/ci-workflow.example.yml` | 完整构建链路（`cargo test`、`tsc --noEmit`、`vitest`、`wxt build`、`playwright test`）全绿 | 已完成 |

## 2. 实际测试执行记录

- **Rust Native Host (`rustc 1.100.1`)**：
  - `cargo test`：3 个集成测试套件共 **7 项核心集成测试全部通过**（0 警告，0 失败）。
- **Chrome MV3 Extension (`Node v20.18.1` / `WXT 0.19.29` / `Vitest 2.1.9`)**：
  - `npm run typecheck`（`tsc --noEmit` strict）：**0 错误**。
  - `npm test`（`vitest run`）：3 个测试文件共 **11 项单元与 10 轮闭环测试全部通过**。
  - `npm run build`（`wxt build`）：成功产出 `.output/chrome-mv3/`（总大小 `152.3 kB`，Manifest 仅含 `nativeMessaging`、`storage`、`sidePanel` 与 `https://gemini.google.com/*`）。
- **Full-Stack Playwright E2E (`Chromium` + 真实 `gcb-host` 二进制)**：
  - `npm run test:e2e`：真实文件读取 → 运行失败单测 → Diff 预览与人工批准 → 原子修改落盘 → 重跑单测通过 → `done` Host 权威汇总 **全链路通过**。

## 3. 待用户在 Windows 11 实机执行的上线前核查项

根据 `docs/SPEC.md` 第 14.2 节与第 15.3 节验证声明，以下事项需在 Windows 11 桌面真机环境中做最终人工冒烟确认：

1. **真实 Gemini 网页 DOM 冒烟**：在当前线上版 `https://gemini.google.com/app` 中英文界面下核对输入框、发送按钮、停止按钮及 `gcb` 代码块渲染结构（选择器集中于 `extension/src/adapter/selectors.ts`）。
2. **Windows Job Object 与 Inno Setup 实机安装包验证**：在干净 Windows 11 普通用户账号下运行 `installer.iss` 打包产物或 `register-host.ps1`，验证 `mvn.cmd test` / `flutter.bat test` 子进程树回收与原生文件夹选择框焦点表现。
3. **平台服务条款遵循**：扩展默认保持 `autoSend: false`（人工确认回传结果）；启用自动回传前请确认符合当前账号适用的 Google / Gemini 服务条款。
