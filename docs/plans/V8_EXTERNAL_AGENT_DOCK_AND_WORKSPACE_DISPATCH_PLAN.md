# V8 外部 Agent 反向控制（GeminiDock 模式）、双向 MCP 桥接与工作区强隔离执行计划

* **状态**：已完成全阶段实现、自动化测试验证及零前置体验增强（P0–P3 全部落地 + 离线自动拉起多账号 Chrome + 未授权目录按需原生弹窗授权）
* **日期**：2026-12-13
* **落库路径**：`docs/plans/V8_EXTERNAL_AGENT_DOCK_AND_WORKSPACE_DISPATCH_PLAN.md`
* **核心聚焦**：
  * **V7** 已完成浏览器原生 DOM 轻量化、大载荷 `.txt` 附件传输以及 `gcb-host` 的本地 Loopback `/mcp`（仅暴露本地读写检索工具）；
  * **V8** 借鉴并超越 [`hejingzhouai/geminidock`](https://github.com/hejingzhouai/geminidock) 的外部子代理编排思路，在 `gemini-coding-bridge`（GCB）中打通 **「外部宿主 Agent（Antigravity / Cursor / Codex / Claude Code） $\rightarrow$ MCP / IPC $\rightarrow$ `gcb-host` $\rightarrow$ Chrome MV3 扩展 $\rightarrow$ Gemini Web / AI Studio 后台工作标签页」** 的反向任务派发闭环，并建立 **宿主 Workspace 自动嗅探与会话级强隔离机制**，确保跨平台可用、执行位置 100% 准确、多窗口并发零串台。

---

## 一、背景、对标 `hejingzhouai/geminidock` 审计与现状缺口

### 1.1 `geminidock` 核心思路与可借鉴设计

`hejingzhouai/geminidock` 将 macOS 原生 `/Applications/Gemini.app`（Task 模式）封装成可供 Antigravity / Codex / Claude Code / Cursor 调用的后台子代理，其最值得吸收的 4 项工程实践包括：

1. **文件信箱协议（`.gemini-task/{task_id}/brief.md` $\rightarrow$ `result.md`）**：避免向 UI 输入框塞入超长任务书或从 UI 硬抠长回复；通过落盘任务书 + 短指令触发 + 监控 `result.md` 末行 `DONE` 形成稳定契约。
2. **极简子代理 MCP 接口**：仅暴露 `dispatch`、`followup`、`status` 三个高频工具，极易被主控 Agent 正确调用，支持通过 `conv_id` 在同一对话原地追问。
3. **目录挂载校验（`resolve-mount`）与会话复用池（`prepare-pool`）**：派发前先校验目录归属，复用已预热会话槽位减少冷启动延迟。
4. **防套娃 Skill 投放**：将 Skill 写入 `~/.agents/skills/` 而刻意避开 `~/.gemini/config/skills/`，防止 Antigravity 与 Gemini 客户端共享技能目录引发自我递归派活。

### 1.2 `geminidock` 局限 vs GCB 现有底座优势

| 对比维度 | `hejingzhouai/geminidock` | `gemini-coding-bridge` (GCB V8 目标态) |
| :--- | :--- | :--- |
| **平台兼容性** | 仅支持 Apple Silicon (`arm64`) + macOS 15+ | **Windows / macOS / Linux 全平台**（Rust `gcb-host` + Chrome MV3） |
| **执行沙箱能力** | 受限于 `Gemini.app` 内置沙箱，默认无联网/`curl`/`gh`/`ssh`，需额外搭 `desktop-commander` 网关 | **原生满血本地能力**：复用 `gcb-host` 已有的 `filesystem/`、`jobs/`、`worktree.rs`、`snapshots.rs`、`policy.rs` 与 `PathLeaseRegistry` |
| **模型与入口** | 仅限 `Gemini.app` 桌面端单一入口 | **双平台通吃**：按任务类型调度 **Gemini Web**（强联网搜索/独立配额）或 **Google AI Studio**（超大上下文/精细参数） |
| **并发与可观测性** | 依赖 macOS AX API 轮询单客户端控件树 | 复用 `extension/src/subagent/tab-pool.ts` 多 Tab 并行池，且在 GCB 工作台内可实时旁观 Thinking、Tool Calls 与 Diff 并随时人工接管 |

### 1.3 基于 V7 代码基线的三大核心缺口

对照当前仓库（`v0.2.2`）源码审计结果，GCB 已具备 `host/src/mcp_server/mod.rs`（`LoopbackMcpManager`）、`host/src/leases.rs`、`host/src/worktree.rs` 及 `extension/src/subagent/`，实现 V8 需精准补齐以下三大缺口：

1. **缺口 A — Native Messaging 反向控制信道缺失**：当前 `host/src/transport.rs` 与 `extension/src/native/transport.ts` 为“扩展发起 RPC 请求 $\rightarrow$ Host 返回响应”的单向驱动模型；缺少由 `gcb-host` 主动向扩展下发反向指令（`dock.task.dispatch` / `followup` / `cancel`）的双向帧机制。
2. **缺口 B — 宿主 `stdio` MCP 与 Chrome 常驻 `gcb-host` 进程割裂**：Chrome 通过 Native Messaging 拉起常驻 `gcb-host`，而 Antigravity / Cursor / Codex 拉起 MCP Server 时通常使用 `stdio` 子进程。缺少轻量级 `gcb-host mcp-stdio` 代理模式与 `~/.gcb/daemon.json` 发现协议来透明桥接两边。
3. **缺口 C — 宿主 Agent Workspace 精准穿透与会话防串台红线（关键约束）**：
   * GUI 宿主（Cursor、Antigravity）拉起全局 MCP 进程时，子进程默认 `cwd` 经常退化为 `$HOME` / `%USERPROFILE%` 或应用安装目录，而非当前打开的工程目录；
   * V7 现有的 `execute_loopback_mcp_tool` 仅靠 `?workspace=` 或 `arguments.folder` 匹配全局已授权列表，若外部多窗口同时向不同项目派活，或未将 `workspace_root` 端到端强绑定到指定 `tab_id` / `session_id`，极易发生**操作目录错位、跨项目串台或写入错误仓库**的严重事故。

---

## 二、核心机制设计：宿主 Agent Workspace 精准穿透与防串台

为保证 Cursor、Codex、Antigravity 等宿主 Agent 派发任务时的**操作位置 100% 准确**，V8 在“源头捕获 $\rightarrow$ 路径校验 $\rightarrow$ 会话强绑定”全链路建立硬约束。

### 2.1 三层 Workspace 捕获优先级与退化路径拦截

在 `host/src/workspace_resolver.rs`（新建）与 `gcb-host mcp-stdio` 代理层中，按以下严格优先级解析本次任务的目标工作区：

1. **L1（最高优先级）：显式工具参数 `workspace_dir`**
   * `gcb_dispatch` 与 `gcb_followup` 的 Schema 及配套 `SKILL.md` 中，明确要求宿主 Agent 显式传入当前工程目录的绝对路径 `workspace_dir`（别名兼容 `dir` / `cwd`）。
   * 若宿主传入相对路径，则强制基于 L2（MCP `roots/list`）或 L3（有效 `cwd`）拼接解析；若两者均不可用，直接拒绝。
2. **L2（GUI 宿主自动嗅探）：MCP 标准 `roots/list` 握手拉取**
   * 当 `gcb-host mcp-stdio`（或 Streamable HTTP 会话）与 Cursor / Antigravity 完成 `initialize` 握手时，检查客户端 `capabilities.roots`：
     * 若支持，立即下发 `roots/list` 请求拉取宿主当前打开的工程根目录列表（如 `file:///D:/work/my-app`），并订阅 `notifications/roots/list_changed` 保持同步；
     * **缺省补全**：当调用未显式传 `workspace_dir` 且 `roots` 恰有 1 个有效目录时，自动绑定该目录；若有多根（Multi-root Workspace），拒绝猜测并返回候选列表要求显式指定；
     * **交叉校验**：当同时存在 `workspace_dir` 与 `roots` 时，校验 `workspace_dir` 是否位于任一已打开 Root 之内；若越出当前宿主 Workspace，在返回元数据中标注 `workspaceOutsideClientRoots: true` 并按策略校验授权，防止模型幻觉拼错路径。
3. **L3（CLI 宿主兜底）：代理进程 `cwd` + 退化目录黑名单**
   * 适配 Codex CLI / Claude Code 等在项目目录下直接拉起子进程的终端宿主：由 `gcb-host mcp-stdio` 在启动瞬间捕获 `std::env::current_dir()` 并随请求头 `X-GCB-Client-Cwd` 透传给主 `gcb-host`。
   * **强拦截退化路径黑名单**：严禁将以下目录作为默认隐式 `cwd` 兜底——`$HOME` / `%USERPROFILE%`、文件系统根目录（`/`、`C:\`、`D:\`）、系统目录（`C:\Windows*`、`/Applications`、`/usr`）、以及 `gcb-host` 二进制自身所在安装目录。
   * 若 L1 缺失、L2 不可用且 L3 命中黑名单，立即返回错误码 `WORKSPACE_REQUIRED`，提示宿主明确传入 `workspace_dir`，**绝不在用户主目录盲跑**。

### 2.2 跨平台路径归一化与父目录授权派生（`resolve-workspace`）

1. **统一规范化**：
   * `file://` URI 解码（正确处理 Windows `file:///D:/repo` $\rightarrow$ `D:\repo` 及中文/空格路径的百分号编码）；
   * 剥离 Windows `\\?\` 扩展路径前缀，统一盘符大写（`d:\` $\rightarrow$ `D:\`），执行 `canonicalize()` 消除 `..` 与符号链接歧义；
   * 同步探测最近的 `.git` 根路径（仅记录为 `git_root` 元信息，**不擅自向上扩大文件读写边界**，若用户派发的是 Monorepo 子包目录，严格以目标子目录或显式声明范围为准）。
2. **三态授权匹配（对齐 GCB `PolicyEngine` 安全模型）**：
   * **精确命中**：目标目录等于 `WorkspaceRegistry` 中某条已授权工作区 $\rightarrow$ 直接复用该 `workspaceId`。
   * **命中已授权父目录（对标 `geminidock` `resolve-mount`）**：例如用户预先在 GCB 授权了顶层代码目录 `D:\projects`（标记 `allowSubdirectoryDispatch: true`），当 Cursor 传入 `D:\projects\foo-service` 时，`gcb-host` 自动派生一个**作用域严格收窄至 `D:\projects\foo-service`** 的子工作区绑定（`scope = scoped_child`），确保网页端 Gemini 只能读写 `foo-service` 内部，绝不能越权访问同级兄弟目录 `D:\projects\bar-secret`。
   * **按需弹窗授权与未授权拦截**：若目标目录不在任何已授权路径下，`gcb-host` 自动弹出系统原生确认框（Windows `MessageBoxW` / macOS `osascript` / Linux `zenity` / `kdialog`）询问是否将该目录加入授权工作区；用户确认后即时落盘 `workspaces.json`（默认开启 `allowSubdirectoryDispatch: true`）并继续执行当次任务，仅在用户拒绝或无头禁用（`GCB_AUTO_PROMPT_AUTHORIZE=0`）时返回 `WORKSPACE_NOT_AUTHORIZED`。

### 2.3 端到端 Per-Tab / Per-Conv 工作区强隔离（杜绝串台）

* **会话级不可变绑定**：每个外部派发任务创建独立 `(task_id, conv_id, session_id, tab_id)` 四元组，在 `host/src/rpc.rs` 的 `BoundSession` 中硬绑定 `effective_root`（支持可选 `worktree_root`）。
* **全工具链隔离执行**：
  * 该 Worker Tab 发回的 `read_files`、`list_files`、`search`、`edit_files`、`write_file`、`run_command` 全部从当前 `session_id` 读取 `effective_root`（包含 `host/src/jobs/` 子进程的 `current_dir` 与 `PolicyEngine` 路径边界校验）；
  * **严禁读取工作台全局“当前激活项目”变量**，保证即使窗口 A 在给 `repo-a` 跑任务、窗口 B 同时在给 `repo-b` 跑任务、用户本人还在前台看 `repo-c`，三者文件读写、命令执行目录、文件租约锁（`PathLeaseRegistry`）与快照记录 100% 独立互不干扰。
* **`followup` 路径一致性校验**：调用 `gcb_followup(conv_id, workspace_dir, text)` 时，将归一化后的 `workspace_dir` 与 `conv_id` 原始绑定的 `workspace_root` 比对；若不匹配，直接返回 `WORKSPACE_MISMATCH` 阻断跨仓追问。

---

## 三、总体架构与通信链路设计

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ 外部宿主 Agent（Antigravity / Cursor / Codex CLI / Claude Code）         │
│  ├─ 读取 ~/.agents/skills/gcb-dock/SKILL.md（防套娃、强约束传参）         │
│  └─ 通过 stdio 拉起 `gcb-host mcp-stdio`（或直连 Streamable HTTP /mcp）  │
└─────────────────────────────┬───────────────────────────────────────────┘
                              │ JSON-RPC 2.0 (携带 roots/list + X-GCB-Client-Cwd)
                              ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ 常驻主 `gcb-host`（由 Chrome Native Messaging 持有生命周期）              │
│  ├─ 写 ~/.gcb/daemon.json（pid / port / token / extensionConnected）     │
│  ├─ `mcp_server/mod.rs`：保留 V7 本地工具 + 新增 Dock 4 工具              │
│  ├─ `workspace_resolver.rs`：L1/L2/L3 解析 + 归一化 + 授权边界检查        │
│  ├─ `dock/mailbox.rs`：维护 `.gcb-task/{task_id}/brief.md & result.md`   │
│  └─ `dock/coordinator.rs`：任务队列、超时看门狗、双保险完结与回执聚合      │
└─────────────────────────────┬───────────────────────────────────────────┘
                              │ Native Messaging 双向帧（新增 Host->Ext 反向指令）
                              ▼
┌─────────────────────────────────────────────────────────────────────────┐
│ Chrome MV3 扩展（`extension/entrypoints/background.ts` + `subagent/`）   │
│  ├─ `dock-dispatcher.ts`：消费反向任务帧，对接 `ManagedWorkerTabPool`     │
│  ├─ 分配空闲 Worker Tab（Gemini Web / AI Studio），绑定 sessionId & 目录  │
│  ├─ 注入极短触发词，由现有 `AgentRuntime` 驱动完整本地工具循环             │
│  └─ 实时上报 Thinking / Round / Tool 状态，完成后回传终态与结果兜底        │
└─────────────────────────────────────────────────────────────────────────┘
```

### 3.1 `gcb-host` 双模接入与 Daemon 发现协议

1. **Daemon 状态文件（`~/.gcb/daemon.json`）**：
   * 当主 `gcb-host` 启用 Dock / Loopback MCP 时，原子写入 `~/.gcb/daemon.json`（POSIX `chmod 0600`；Windows 设置当前用户独占 ACL）：
     ```json
     {
       "v": 1,
       "pid": 12345,
       "host": "127.0.0.1",
       "port": 17890,
       "token": "<64-char-hex-bearer-token>",
       "protocolVersion": "2025-03-26",
       "startedAt": "2026-12-13T12:30:00Z",
       "extensionConnected": true
     }
     ```
   * 进程正常退出时删除文件；若异常崩溃残留，新实例启动时探测 PID 存活态并覆盖。
2. **`gcb-host mcp-stdio` 轻量代理子命令**：
   * 在 `host/src/main.rs` 扩展 CLI 参数解析（保留默认无参启动即 Chrome Native Messaging 模式，100% 向后兼容）：
     * `gcb-host mcp-stdio [--workspace <dir>] [--default-target gemini-web|aistudio]`
   * 代理职责：
     * 监听标准输入/输出（newline-delimited JSON-RPC），处理 MCP 握手并向宿主发起 `roots/list` 查询；
     * 动态读取 `~/.gcb/daemon.json`（无需用户手填或轮换 Token），将 `tools/list` / `tools/call` 透传到主 `gcb-host` 的 `http://127.0.0.1:<port>/mcp`，并在 HTTP 头注入 `X-GCB-Client-Cwd`、`X-GCB-Client-Roots`、`X-GCB-Client-Name`（如 `antigravity` / `cursor` / `codex`）；
     * 若主 `gcb-host` 未运行（即 Chrome 未打开或未连上扩展），向宿主返回清晰可操作提示（`GCB_BROWSER_OFFLINE`: 请保持 Chrome 及至少一个 Gemini / AI Studio 页面运行）。

### 3.2 Native Messaging 双向反向帧协议

现有 `host/src/transport.rs` 仅发送对应 `RpcRequest.id` 的 `RpcResponse`。V8 引入向后兼容的反向信封（利用 `kind` 字段区分，旧扩展忽略未知帧不崩溃）：

* **Host $\rightarrow$ Extension 反向指令帧**：
  ```json
  {
    "v": 1,
    "kind": "host_command",
    "cmdId": "dock_cmd_01J...",
    "method": "dock.dispatch",
    "params": {
      "taskId": "20261213-123000-a1b2",
      "convId": "conv_dock_01J...",
      "sessionId": "sess_dock_01J...",
      "workspaceId": "ws_scoped_...",
      "workspaceRoot": "D:\\projects\\my-app",
      "effectiveRoot": "D:\\projects\\my-app",
      "briefRelPath": ".gcb-task/20261213-123000-a1b2/brief.md",
      "resultRelPath": ".gcb-task/20261213-123000-a1b2/result.md",
      "target": "gemini-web",
      "model": null,
      "mode": "edit",
      "timeoutSec": 900
    }
  }
  ```
* **Extension $\rightarrow$ Host 确认与进度上报 RPC**（复用现有正向 RPC 通道，无需改变 Chrome Native Messaging 读取循环）：
  * `dock.task.ack`：上报已分配的 `tabId` 与 `platform`；
  * `dock.task.progress`：实时推送 `stage`（`queued` | `booting_tab` | `thinking` | `running_tools` | `writing_result`）、`round`、`thinkingSummary`、`toolCallsCount`；
  * `dock.task.finish`：上报终态（`completed` | `failed` | `cancelled` | `timeout`）、最后一条助手答复全文（用于 `result.md` 兜底）与错误原因。

---

## 四、`.gcb-task` 文件信箱协议与 4 个标准 MCP 工具

### 4.1 文件信箱目录规范（防 Git 污染 + 双保险完结）

当外部 Agent 派发任务至 `<effective_root>` 时，`host/src/dock/mailbox.rs` 执行以下落盘流程：

1. 自动创建 `<effective_root>/.gcb-task/.gitignore`（内容为 `*`，防止临时任务文件污染用户 `git status` 或被误提交）；
2. 创建 `<effective_root>/.gcb-task/<task_id>/`：
   * `brief.md`：完整任务书正文（含目标、约束、验收标准）；
   * `meta.json`：记录 `taskId`、`convId`、`callerAgent`、`workspaceRoot`、`effectiveRoot`、`worktreePath`、`target`、`createdAt`。
3. 扩展端仅向网页端 Gemini / AI Studio 输入框注入极短触发词（≤ 300 字符），例如：
   ```text
   你正在作为本地工程子代理执行独立任务（工作目录：<effective_root>）。
   请先读取 .gcb-task/<task_id>/brief.md 并按要求完成所有步骤（使用本地工具读写代码与运行验证命令）。
   将最终结果、修改文件清单与验证输出写入 .gcb-task/<task_id>/result.md，全部完成后在最后一行单独写 DONE。
   ```
4. **双保险完结判定**：
   * **路径 1（信箱文件完结）**：`gcb-host` 检测到 `result.md` 存在且去除尾部空白后最后一行等于 `DONE`，同时当前无未完成的本地写操作，即判定完成；
   * **路径 2（Agent 终态兜底）**：若扩展端 `AgentRuntime` 已上报 `dock.task.finish(completed)`（模型停止调用工具并结束输出），但模型遗漏了写 `result.md` 或忘记写 `DONE`，`gcb-host` 自动将模型的最终文本答复与 `snapshots.rs` 捕获的变更文件清单合并写入 `result.md` 并正常返回，彻底避免死等超时。
5. **可选自动质量复核（Quality Gate）**：若 `brief.md` 明确要求验证命令通过或产物文件存在，且自检发现未达标，`coordinator.rs` 可在同一 `conv_id` 内自动追加 1 轮纠偏指令（上限 `maxAutoFixRounds = 1`，默认开启可关闭）。

### 4.2 新增 4 个 Dock MCP 工具规范

在 `host/src/mcp_server/mod.rs` 保留现有 6 个本地基础工具，新增 4 个外部子代理编排工具：

| 工具名 | 必填参数 | 可选参数 | 返回核心字段 |
| :--- | :--- | :--- | :--- |
| **`gcb_dispatch`** | `brief_text`（任务书正文）<br>`workspace_dir`（强推荐；仅在宿主支持 `roots/list` 单根或有效非退化 `cwd` 时可省略） | `target`（`gemini-web` \| `aistudio` \| `auto`，默认 `auto`）<br>`model`（指定模型名）<br>`mode`（`read_only` \| `edit`，默认 `edit`）<br>`use_worktree`（布尔，默认 `false`，复用 `host/src/worktree.rs`）<br>`timeout_sec`（默认 `900`）<br>`auto_approve_safe_edits`（布尔，默认按工作区策略） | `{ task_id, conv_id, workspace_root, effective_root, worktree_path, target, result_path, result, changed_files, elapsed_sec }` |
| **`gcb_followup`** | `conv_id`（已有会话 ID）<br>`text`（追问内容）<br>`workspace_dir`（与原会话强校验） | `timeout_sec`（默认 `900`） | 同上（复用原浏览器 Tab 上下文并生成新轮次 `result-rN.md`） |
| **`gcb_status`** | 无 | `task_id`（查单任务详情）<br>`all`（布尔，包含历史任务与 Tab 池状态） | `{ daemon_ok, extension_connected, pool: [...], active_tasks: [...], recent_tasks: [...] }` |
| **`gcb_cancel`** | `task_id` 或 `conv_id` | 无 | `{ cancelled: true, released_leases: N, stopped_jobs: N }` |

> **审批与安全边界**：外部 Agent 派发的 `mode: "edit"` 任务默认仍受目标工作区的 `PolicyEngine` 权限等级与高危命令拦截规则约束（例如禁止 `rm -rf`、禁止越界读写）；若需要无人值守后台跑测试与改代码，用户可在工作台为指定工作区开启“允许 Dock 子代理自动批准安全编辑与测试命令”开关，高危操作仍强制阻塞并弹出工作台审批。

---

## 五、扩展端会话池、工作台可观测性与防套娃配置

### 5.1 扩展端 Worker Tab 池升级（`extension/src/subagent/tab-pool.ts`）

1. **与前台用户 Tab 严格隔离**：外部派发任务永远只调度 `ManagedWorkerTabPool` 管理的后台/独立 Worker Tab，绝不劫持用户正在手动聊天的标签页。
2. **会话槽位复用与路由表**：
   * 维护 `DockSlot { tabId, convId, sessionId, platform, workspaceRoot, state, turnsUsed, lastActiveAt }`；
   * `gcb_followup` 优先精确路由到持有该 `convId` 的存活 Tab；若 Tab 已被关闭但留有平台会话 URL，自动重新打开对应 URL 恢复续聊；
   * 达到最大并发槽位上限（默认 `3`）时，新 `gcb_dispatch` 自动进入 FIFO 等待队列并在 `gcb_status` 中可见。
3. **后台标签页节流缓解**：
   * Service Worker 使用轻量心跳检查 Worker Tab 的生成与 DOM 观测存活态；
   * 若检测到某 Tab 连续超时无响应，优先尝试轻量唤醒或给出明确状态码，并在文档中建议 Windows 用户可将 Worker 窗口独立拖至副屏或非最小化后台窗口以规避 Chrome Intensive Throttling。

### 5.2 工作台侧边栏可观测性（`extension/entrypoints/workbench/`）

* 在工作台左侧项目/会话栏中，为由外部宿主派发的会话显示来源徽章（如 `Antigravity` / `Cursor` / `Codex`）及绑定的 `workspaceRoot` 提示；
* 用户点击该会话即可实时查看 Thinking 进度、工具调用流、Diff 预览，并支持**一键中止（Stop）**或**人工接管（Take Over）**。

### 5.3 `gcb-setup` 一键接入宿主 Agent 与防套娃 Skill

在 `host/src/bin/gcb_setup.rs` 新增以下 CLI 子命令：

1. `gcb-setup install-agent [antigravity|cursor|codex|claude|all] [--dry-run]`
   * 幂等合并写入对应宿主配置（自动生成 `.bak` 备份，保留原有其他 MCP Server）：
     * **Antigravity**：`~/.gemini/config/mcp_config.json`（注入 `gcb-dock` -> `gcb-host mcp-stdio`）
     * **Cursor**：`~/.cursor/mcp.json`
     * **Codex**：`~/.codex/config.toml`
     * **Claude Code**：输出或执行标准 `claude mcp add` 配置
   * **防套娃 Skill 安装**：
     * 统一将 `SKILL.md` 安装至 **`~/.agents/skills/gcb-dock/SKILL.md`**（**严禁**写入 `~/.gemini/config/skills/`，避免与其他 Gemini 桌面工具共用目录导致递归派活）；
     * `SKILL.md` 内置高信噪比任务书模板，强制指令宿主 Agent：**每次调用 `gcb_dispatch` / `gcb_followup` 必须显式传递当前工程根路径 `workspace_dir`**，并明确分工建议（需要实时联网检索、长上下文架构审阅、独立模块补测或节省宿主主模型配额时优先外包给 `gcb-dock`）。
2. `gcb-setup resolve-workspace --dir <path>`：纯只读预检工具，返回路径归一化结果、命中的授权工作区或父目录、以及是否允许派发。
3. `gcb-setup authorize-dir <path> [--allow-subdirectories]`：通过命令行快速授权工作区或顶层项目父目录。
4. `gcb-setup doctor-agent`：一站式体检（检查 Chrome Native Host 注册、`~/.gcb/daemon.json` 存活、Loopback 端口健康、Chrome 扩展连接状态、已授权目录及各宿主 MCP/Skill 配置完整性）。

---

## 六、精确模块改动清单与分阶段实施计划（P0 $\rightarrow$ P3）

### Phase P0（底座必做）：Workspace 强解析 + Daemon 发现 + `mcp-stdio` 代理

* **目标**：解决进程互联与工作区精准穿透两大根基问题，先让外部宿主能通过 `stdio` 稳定连上主 `gcb-host` 并 100% 准确识别当前工程目录。
* **涉及文件**：
  * `host/src/workspace_resolver.rs`（新建：L1/L2/L3 优先级解析、Windows/POSIX 路径归一化、退化路径黑名单、父目录子作用域派生）
  * `host/src/workspace.rs`（支持 `allowSubdirectoryDispatch` 与临时/派生子作用域工作区校验）
  * `host/src/mcp_server/daemon_state.rs`（新建：`~/.gcb/daemon.json` 原子写入、权限保护、stale PID 清理与读取）
  * `host/src/mcp_server/stdio_proxy.rs`（新建：`gcb-host mcp-stdio` 代理，支持 `roots/list` 握手拉取与 `X-GCB-Client-*` 透传）
  * `host/src/main.rs`（新增 `mcp-stdio` 子命令分支，默认无参保持 Native Messaging 不变）
  * `host/src/mcp_server/mod.rs`（接收透传的客户端上下文头并接入 `workspace_resolver.rs`）

### Phase P1（核心闭环）：反向 Native Messaging + `.gcb-task` 信箱 + 扩展端 Dock 调度

* **目标**：打通 `gcb_dispatch` / `gcb_followup` / `gcb_status` / `gcb_cancel` 全链路，跑通从外部 Agent 下发任务 $\rightarrow$ 浏览器 Gemini Web / AI Studio 执行 $\rightarrow$ 返回 `result.md` 与变更文件清单的完整闭环。
* **涉及文件**：
  * `host/src/transport.rs`（新增 `HostCommandFrame` 服务端主动推送能力，与 `RpcResponse` 并发复用 stdout 写锁）
  * `host/src/dock/mod.rs`、`host/src/dock/mailbox.rs`、`host/src/dock/coordinator.rs`（新建：`.gcb-task` 落盘与 `.gitignore` 维护、双保险完结监听、任务队列与超时/取消控制）
  * `host/src/rpc.rs`（新增 `dock.task.ack` / `dock.task.progress` / `dock.task.finish` RPC；确保 `BoundSession` 与所有文件/命令工具强制绑定会话级 `effective_root`）
  * `host/src/mcp_server/mod.rs`（注册并实现 `gcb_dispatch`、`gcb_followup`、`gcb_status`、`gcb_cancel` 四个 MCP 工具）
  * `extension/src/native/transport.ts` & `extension/src/native/client.ts`（监听并分发 `kind === "host_command"` 反向帧）
  * `extension/src/subagent/dock-dispatcher.ts`（新建：接收反向任务、调用 `ManagedWorkerTabPool` 分配隔离 Tab、绑定目标 `workspaceId` & `sessionId`、触发 `AgentRuntime` 执行并回传进度/终态）
  * `extension/src/subagent/tab-pool.ts` & `extension/entrypoints/background.ts`（注册 Dock 调度器、支持按 `convId` 路由续聊与取消停止）

### Phase P2（隔离增强与可视化）：Worktree 并发隔离 + 工作台 Dock 监控

* **目标**：支持主 Agent 与浏览器子代理并发改同一仓库零冲突，并在工作台提供透明旁观与人工接管能力。
* **涉及文件**：
  * `host/src/dock/coordinator.rs` & `host/src/worktree.rs`（接入 `use_worktree: true` 自动建隔离工作树并在返回中附带 `worktree_path` 与变更摘要）
  * `extension/src/workbench/sidebar-model.ts` & `extension/entrypoints/workbench/ui.ts`（侧边栏展示外部派发来源徽章、绑定目录路径、实时状态以及一键中止/接管操作）
  * `extension/src/storage/preferences.ts`（工作台配置页增加 Dock 开关、默认目标平台、最大并发槽位与安全自动审批开关）

### Phase P3（一键部署与生态打磨）：`gcb-setup` 宿主接入与防套娃 Skill

* **目标**：实现 1 分钟完成 Antigravity / Cursor / Codex / Claude Code 的零手工配置接入与体检。
* **涉及文件**：
  * `host/src/bin/gcb_setup.rs`（新增 `install-agent`、`resolve-workspace`、`authorize-dir`、`doctor-agent` 子命令）
  * `docs/skills/gcb-dock/SKILL.md` & `docs/examples/brief-template.md`（新建：防套娃子代理使用指南与高信噪比任务书模板）
  * `README.md`（补充 V8 外部 Agent 反向控制接入说明）

---

## 七、验证矩阵与验收标准

| 验证项 | 测试方法 / 命令 | 验收标准 |
| :--- | :--- | :--- |
| **Workspace 穿透与退化路径拦截单测** | `cd host && cargo test workspace_resolver` | ① 显式 `workspace_dir` > MCP `roots/list` > 有效 `cwd` 优先级 100% 准确；② Windows `file:///D:/...`、`\\?\`、中文路径与符号链接归一化正确；③ 传入 `$HOME` / `%USERPROFILE%` / `C:\` 时 100% 返回 `WORKSPACE_REQUIRED`；④ 子目录命中已授权父目录时严禁越权读取兄弟目录 |
| **多会话防串台与 `followup` 校验测试** | `cd host && cargo test --test v8_dock_workspace_isolation` | 并发绑定 `repo-a` 与 `repo-b` 两个 Dock 会话，各自 `read_files`/`edit_files`/`run_command` 严格落在各自根目录；用 `repo-b` 路径向 `repo-a` 的 `conv_id` 发起 `gcb_followup` 100% 返回 `WORKSPACE_MISMATCH` |
| **stdio 代理与 Daemon 发现测试** | `cd host && cargo test --test v8_mcp_stdio_proxy` | `gcb-host mcp-stdio` 自动读取 `daemon.json`、完成 `initialize` + `roots/list` 探测并透传 `tools/list` / `tools/call`；主进程离线时返回明确 `GCB_BROWSER_OFFLINE` 错误 |
| **`.gcb-task` 信箱与双保险完结测试** | `cd host && cargo test --test v8_dock_mailbox` | ① 自动创建 `.gcb-task/.gitignore` 不污染 `git status`；② 写入 `result.md` 末行 `DONE` 时秒级返回；③ 模拟模型未写文件直接结束输出时触发终态兜底自动落盘返回 |
| **扩展反向调度与 Tab 池路由单测** | `cd extension && npx vitest run tests/v8_dock_dispatcher.test.ts` | ① `host_command` 反向帧不破坏现有正向 RPC 响应解析；② `dock.dispatch` 不抢占前台用户 Tab；③ `dock.followup` 命中同一 `convId` Tab；④ `dock.cancel` 触发停止生成并释放槽位 |
| **端到端真实宿主联调** | 在 Antigravity / Cursor / Codex 中配置 `gcb-dock` 并派发跨目录任务 | 主 Agent 发出任务 $\rightarrow$ Chrome 后台 Tab 自动驱动 Gemini Web / AI Studio 完成改代码与跑测试 $\rightarrow$ 准确修改目标工作区文件并将结果回传主 Agent $\rightarrow$ 同一会话追问成功 |
