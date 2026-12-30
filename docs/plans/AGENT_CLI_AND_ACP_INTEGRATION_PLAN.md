# GCB Agent CLI 与 ACP 接入计划（支持 T3 Code / Orca 等多 Agent 管理器）

## 0. 背景与目标

当前 `gcb-host` 已经打通「外部轻量 CLI 进程 -> 读取 `~/.gcb/daemon.json` -> 按需拉起隔离 Chrome 实例 -> Loopback HTTP 驱动常驻守护进程 -> Chrome 扩展调度 Gemini Web / AI Studio 执行本地工具闭环」的完整链路，但对外仅暴露了 **MCP（Tool Server）** 视角（`gcb-host mcp-stdio`）。

在多 Agent 协同管理工具（如 **T3 Code**、**Orca**、Superset、Zed、tmux 工作区等）以及模仿 `agy agent`、`claude -p`、`codex exec` 的命令行场景中，宿主需要的是一个**可作为独立 Coding Agent 运行的 CLI / 协议进程**，而非挂载在别的 Agent 下的 MCP 工具集。

**核心目标**：在不破坏现有 Native Messaging 与 `gcb-dock` MCP 能力的前提下，在 `gcb-host` 内核之上补齐实时事件流、会话持久化与外部 Worktree 授权继承，提供三类对外形态：
1. **交互式终端 REPL（`gcb-host agent`）**：适配 Orca、Superset、tmux 等 PTY 工作区编排器与开发者直接终端使用。
2. **Headless / NDJSON 流式 CLI（`gcb-host agent -p ... --output-format stream-json`）**：模仿 `agy agent` / `claude -p` / `codex exec` 行为，适配脚本与自定义 CLI Provider 适配。
3. **标准 ACP 协议服务端（`gcb-host acp`）**：基于 Agent Client Protocol（JSON-RPC over stdio）原生接入 T3 Code、Zed 等多 Agent GUI 管理器。

---

## 1. 可行性评估

### 1.1 可直接复用的现有底座（复用率 > 80%）

| 能力模块 | 现有源码位置 | 复用方式 |
| :--- | :--- | :--- |
| 守护发现与自动唤醒 Chrome | `host/src/mcp_server/daemon_state.rs`、`browser_launcher.rs` | 抽出通用客户端，保持握手离线秒回，仅在真正派发 Prompt 时按需拉起指定 `--chrome-user-data-dir` / `--chrome-profile` |
| 任务编排与多轮追问 | `host/src/dock/coordinator.rs`、`host/src/rpc_dock.rs` | 直接复用 `task_id` / `conv_id` / `session_id` 生命周期、`gcb_dispatch` / `gcb_followup` / `gcb_cancel` 与 `.gcb-task` 邮箱机制 |
| 平台并发与风控护栏 | `host/src/policy.rs`、`host/src/dock/coordinator.rs` | 直接复用 `max_concurrent_per_platform` 信号量、同平台抖动冷却与小时软告警 |
| 跨会话隔离与安全边界 | `host/src/leases.rs`、`host/src/snapshots.rs`、`host/src/worktree.rs` | 直接复用 `PathLeaseRegistry` 文件写锁、`SnapshotStore` 回滚快照与安全路径校验 |

### 1.2 需要补齐的 5 个核心缺口

1. **缺少实时事件流**：当前 Loopback HTTP 仅提供阻塞式 `POST /mcp`，整轮任务完成后才返回最终 JSON，外部多 Agent UI 会长时间无反馈。需新增非阻塞派发接口 + SSE 事件流端点 `GET /dock/events`。
2. **工具执行过程粒度过粗**：扩展侧 `dock.task.progress` 目前仅上报 `stage` / `round` / `toolCallsCount`。由于所有本地工具本身就在 Rust `HostServer` 内执行，可以直接在 `HostServer` 调用工具前后按 `session_id -> task_id` 广播 `tool_start` / `tool_end` / `file_changed`，以极低侵入度提供实时动作流；扩展侧再按需补充节流 `text_delta` / `thinking_delta`。
3. **会话索引未持久化**：`DockCoordinator` 的 `task_id_by_conv` 仅驻留内存，Host 重启后丢失，无法支撑外部管理器的 `--resume <conv_id>` / `session/load`。需持久化到 `~/.gcb/dock-sessions.json`。
4. **外部 Worktree 授权体验割裂**：Orca / T3 Code 经常在主仓库外部创建 Git Worktree 并以此作为 `cwd` 启动 Agent CLI，当前路径前缀校验会将其当作未授权新目录反复弹窗。需在 `workspace_resolver.rs` 识别 `.git` 文件指向的主仓库 `commondir`，若主仓库已授权则自动继承。
5. **人工审批回传闭环**：遇到高危命令触发 `paused_needs_human` 时，目前只能切回 Chrome 扩展侧边栏点击审批。需增加 `POST /dock/approve` 与扩展侧 `dock.approve` 反向命令，让 CLI 终端与 ACP GUI 原地完成审批。

### 1.3 网页算力底座的客观边界与缓解策略

- **冷启动延迟（3–10s）**：`initialize` / `session/new` / `--help` 等协议握手必须完全离线秒回，绝不在加载 Agent 列表时弹 Chrome；仅在首条 Prompt 派发且守护不在线时按需拉起浏览器。
- **单平台并发上限（默认 1）**：在多 Agent 管理器同时并行多个任务时，通过三层策略缓解：
  1. 跨平台分流（`gemini-web` 与 `aistudio` 独立并发槽）；
  2. 多账号隔离配置（不同 Worker Profile 绑定独立 `--chrome-user-data-dir` 与 `--chrome-profile`）；
  3. 同平台自动排队，并在事件流中实时发送 `queued` 状态（含排队位次与冷却等待时间），避免直接报错。

---

## 2. 总体架构设计（统一内核 + 多协议外壳）

```text
T3 Code / Orca / 终端 / 自动化脚本
   ├── gcb-host acp                          (标准 ACP JSON-RPC over stdio)
   ├── gcb-host agent -p ... --output-format (Headless CLI / NDJSON / --compat)
   ├── gcb-host agent                        (交互式 PTY REPL)
   └── gcb-host mcp-stdio                    (现有 MCP 工具代理，完全向后兼容)
            │
            ▼  (共享 Dock Stream Client + browser_launcher 按需唤醒)
   127.0.0.1:<port> 常驻 gcb-host 守护进程（Bearer Token + Origin 校验）
   ├── POST /dock/dispatch                   (支持 async=true 立即返回 task_id/conv_id)
   ├── POST /dock/followup                   (基于 conv_id 续聊)
   ├── POST /dock/cancel                     (停止网页生成 + 杀子进程 + 释放写锁)
   ├── POST /dock/approve                    (外部回传 allow_once / reject)
   ├── GET  /dock/sessions                   (查询持久化会话与当前池状态)
   ├── GET  /dock/events?task_id=...         (SSE 实时结构化事件流)
   ├── DockCoordinator + broadcast<DockStreamEvent> + ~/.gcb/dock-sessions.json
   └── Native Messaging <-> Chrome 扩展 <-> Gemini Web / AI Studio 标签页
```

### 2.1 统一事件模型（`DockStreamEvent`）

所有协议外壳（REPL、Headless NDJSON、ACP）统一消费同一套内部事件结构，避免重复维护状态机：

| 事件类型 | 产生来源 | 关键字段 | 说明 |
| :--- | :--- | :--- | :--- |
| `session_started` | `DockCoordinator` | `task_id`, `conv_id`, `session_id`, `workspace_root`, `target` | 任务建档并进入队列/派发 |
| `stage_changed` | `DockCoordinator` / 扩展 | `stage`, `round`, `platform`, `tab_id`, `queue_wait_ms?` | 阶段切换（`queued` / `booting_tab` / `thinking` / `running_tools` / `writing_result`） |
| `thinking_delta` | 扩展（节流） | `summary`, `delta?` | 思考摘要或增量 |
| `text_delta` | 扩展（节流） | `delta` | 回复文本增量（可选，无增量时在 `completed` 一次性输出） |
| `tool_start` | `HostServer` | `operation_id`, `tool`, `summary`, `args_preview` | Rust 执行本地工具前自动广播 |
| `tool_end` | `HostServer` | `operation_id`, `tool`, `ok`, `duration_ms`, `summary` | Rust 执行本地工具后自动广播 |
| `file_changed` | `HostServer` | `path`, `action` | `edit_files` / `write_file` 落盘后广播 |
| `needs_approval` | `HostServer` / 扩展 | `approval_id`, `operation_id`, `tool`, `summary`, `risks`, `command?`, `diff?` | 高危操作等待外部或侧边栏审批 |
| `completed` | `DockCoordinator` | `final_reply`, `changed_files`, `result_path`, `elapsed_sec`, `conv_id` | 本轮完成 |
| `error` / `cancelled` | `DockCoordinator` | `code`, `message`, `retryable` | 异常、超时或主动取消 |

---

## 3. 分阶段实施计划

### Phase 0：本机目标工具协议摸底（实施前必做）
- 探测本机已安装的 `agy`、T3 Code、Orca 版本、命令行参数、环境变量与 Custom Agent 配置方式。
- 核对精确的 CLI Flag 命名、NDJSON 事件 schema 以及 ACP 协议版本（或 Provider 兼容格式），避免盲目实现不匹配的字段。

### Phase 1：守护进程事件流、会话持久化与 Worktree 授权底座
- **`host/src/dock/events.rs`（新增）**：定义 `DockStreamEvent` 与按 `task_id` 订阅的 `tokio::sync::broadcast` 事件总线（带最近事件环形缓冲，避免客户端订阅晚于首条事件丢失状态）。
- **`host/src/dock/coordinator.rs` & `host/src/rpc.rs`**：
  - 接入事件发布，在 `tool.call` 执行前后和 `dock.task.progress` / `dock.task.finish` 回调处自动推送事件。
  - 拆分「非阻塞发起任务」与「等待完成」逻辑，让现有阻塞式 `gcb_dispatch` MCP 工具与新的异步流式接口共享同一套核心派发函数。
- **`host/src/dock/session_store.rs`（新增）**：将 `conv_id -> {task_id, platform, tab_url, workspace_root, model, target, updated_at_ms}` 原子持久化到 `~/.gcb/dock-sessions.json`，支持 Host 重启后恢复会话元数据并通知扩展按 URL 恢复标签页。
- **`host/src/mcp_server/mod.rs`**：在现有 Loopback HTTP 路由上新增 `/dock/dispatch`、`/dock/followup`、`/dock/cancel`、`/dock/approve`、`/dock/sessions` 与 SSE 流端点 `GET /dock/events`（完整复用 Bearer Token、Origin 校验与并发连接限流）。
- **`host/src/workspace_resolver.rs`**：识别 Git Worktree 目录（解析 `.git` 文件的 `gitdir` 与 `commondir`），当主仓库已在 GCB 授权白名单内时自动继承授权（可通过配置关闭）。

### Phase 2：`gcb-host agent` CLI（Headless + 交互式 REPL）— 率先打通 Orca 与终端
- **`host/src/agent_cli/client.rs`（新增）**：封装共用 Loopback Dock Client（读取 `daemon.json` -> 按需拉起隔离 Chrome -> 非阻塞派发 -> 消费 SSE 事件流 -> 断线重连与取消清理）。
- **`host/src/agent_cli/mod.rs`（新增）**：在 `host/src/main.rs` 注册 `gcb-host agent` 子命令：
  - **参数设计**：
    - `-p, --prompt <text>`（支持从 stdin 读取，进入 Headless 单轮模式）；
    - `--cwd <dir>` / `--workspace <dir>`（默认当前进程 `cwd`）；
    - `--target <auto|gemini-web|aistudio>`、`--model <name>`、`--mode <edit|read_only>`；
    - `--resume <conv_id>` / `--continue`（续聊最近一次同目录会话）；
    - `--use-worktree`、`--auto-approve-safe-edits`、`--timeout-sec <sec>`；
    - `--output-format <text|json|stream-json>`、`--compat <gcb|claude|codex|agy>`；
    - `--chrome-user-data-dir`、`--chrome-profile`、`--chrome-bin`、`--no-auto-launch`、`--worker <profile>`。
  - **交互式 REPL 模式**（无 `-p` 且连接 TTY）：
    - 实时流式展示阶段、工具调用、变更文件与最终回答；
    - 支持 `/target`、`/model`、`/mode`、`/status`、`/resume`、`/new`、`/exit` 斜杠命令；
    - 捕获 `Ctrl+C`（`SIGINT`）精准调用 `/dock/cancel`，停止网页生成并释放本地锁与子进程。
  - **Headless 模式**：规范退出码（`0` 成功、`1` 错误、`2` 需要人工介入/审批、`130` 取消），确保被外部编排器稳定感知。
- **快捷命令与 PATH 集成**：在 `gcb-setup` 中增加可选 shim 生成（如 `gcb-agent.cmd` / `gcb-agent`），方便在 Orca / T3 Code 的命令栏直接填写。

### Phase 3：ACP 协议模式（`gcb-host acp`）与第三方 Provider 兼容层 — 深度融入 T3 Code
- **`host/src/acp/mod.rs`（新增）**：实现标准 ACP over stdio（JSON-RPC 2.0）：
  - `initialize` / `authenticate`：完全离线秒回能力声明与可用模型/模式列表；
  - `session/new` / `session/load`：绑定 `cwd` 与持久化 `conv_id`；
  - `session/prompt`：调用非阻塞派发 + 订阅 SSE，将 `DockStreamEvent` 实时映射为 ACP `session/update`（`agent_thought_chunk`、`agent_message_chunk`、`tool_call`、`tool_call_update`）；
  - `session/cancel`：立即调用 `/dock/cancel` 中止当前轮次；
  - `session/request_permission`：将 `needs_approval` 映射为客户端原生审批弹窗，用户确认后调用 `/dock/approve` 放行。
- **Provider 兼容层（按 Phase 0 摸底结果按需启用）**：若 T3 Code 等管理器通过特定 CLI JSONL 协议驱动 Agent，在 `agent_cli` 的 `--compat` 映射器中输出兼容事件格式，复用全部底层能力。

### Phase 4：扩展侧流式增强、多账号池与自动化测试
- **扩展侧增强（`extension/src/subagent/dock-dispatcher.ts`）**：
  - 补充节流（如 250ms–400ms）的 `text_delta` / `thinking_delta` 上报；
  - 消费 `host_command` 中的 `dock.approve` 指令，支持从外部 CLI / ACP 直接放行或拒绝待审批操作。
- **多 Worker 账号池（`~/.gcb/workers.json`）**：支持命名配置（例如 `gemini-1`、`aistudio-pro` 各自绑定不同 `--chrome-user-data-dir` 与默认 `target`/`model`），通过 `--worker <name>` 快速接入多 Agent 管理器的并行槽位。
- **测试与文档**：
  - `host/tests/` 新增 SSE 事件流、持久化会话恢复、Git Worktree 授权继承、`agent` NDJSON CLI 与 `acp` 协议握手/流式/取消集成测试；
  - 更新 `docs/DOCK_GUIDE.md` 与 `docs/README.md`，补充 T3 Code、Orca 等多 Agent 管理器配置示例。

---

## 4. 风险与验收标准

### 主要风险
- **SSE 长连接断流或缓冲**：Windows/Tokio 手写 HTTP 响应必须禁用缓冲、发送 `Transfer-Encoding: chunked` 或纯流式 `Content-Type: text/event-stream` + 心跳注释（`: keepalive\n\n`），并在客户端实现断线按 `task_id` 重连补状态。
- **进程异常退出残留锁/生成**：CLI/ACP 进程捕获 `stdin EOF` 与 `SIGINT`/`SIGTERM` 时，必须在退出前尽力调用 `/dock/cancel`，防止浏览器标签页空转占用并发槽。
- **并发写冲突**：多个 Agent 实例同时操作同一仓库时，默认推荐由 Orca/T3 Code 分配独立 Git Worktree，或显式开启 `--use-worktree`，辅以现有 `PathLeaseRegistry` 兜底。

### 阶段验收标准
- **Phase 1 完成标志**：用 `curl` 调用 `POST /dock/dispatch`（`async: true`）+ `GET /dock/events` 可实时看到 `stage_changed`、`tool_start`、`tool_end`、`completed`；重启 Host 后仍可通过 `conv_id` 查回会话元数据；外部 Git Worktree 无需重复弹授权框。
- **Phase 2 完成标志**：可在 Orca 或本地终端运行 `gcb-host agent` 完成多轮交互、流式查看工具动作、`Ctrl+C` 干净取消；可用 `gcb-host agent -p "..." --output-format stream-json` 输出合法 NDJSON 并返回准确退出码。
- **Phase 3 完成标志**：可在 T3 Code 或标准 ACP 客户端中配置 `gcb-host acp`，离线完成 `initialize`、创建/恢复会话、流式渲染工具调用与回复、并支持取消与权限审批。
