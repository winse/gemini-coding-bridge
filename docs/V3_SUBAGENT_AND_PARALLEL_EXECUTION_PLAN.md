# Gemini Coding Bridge V3 深度调研与架构实现计划：Subagent 并行编排与异步后台执行

> **核心目标**：打破“单进程、单线程串行等待”瓶颈——解决主流程在等待编译构建、全库检索、耗时测试与第三方 CLI 调用期间的空转浪费；在严格保持 **零监听端口（ADR-05）**、**纯原生 DOM 防 XSS（ADR-03）** 与 **克制专业中性浅色视觉体系** 的前提下，为 Gemini Coding Bridge 引入工业级 **Subagent 并行分派 + 后台异步作业（Background Job）+ Rust Host 多路复用与 Worktree 隔离** 能力。

---

## 一、六大主流 AI Coding 系统 Subagent 源码级机制深度拆解

本次调研直接深入 **OpenAI Codex (`codex-rs`)**、**OpenCode (`anomalyco/opencode`)**、**Pi Agent (`badlogic/pi-mono`)** 的核心源码，并结合 **Claude Code**、**Cursor Agent (3.2)** 与 **Google Antigravity (2.0)** 的并行智能体工程实践，提炼出以下源码级关键细节与踩坑教训：

### 1. 六大系统核心实现横向对比

| 维度 | OpenAI Codex (`codex-rs`) | OpenCode (`tool/task.ts`) | Pi Agent (`subagent/index.ts`) | Claude Code (`Agent` + `Worktree`) | Cursor Agent (`/multitask`) | Google Antigravity (`Agent Manager`) |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **源码核心入口** | `core/src/tools/handlers/multi_agents_v2/{spawn,wait,send_message,interrupt_agent}.rs`、`agent/control/spawn_guard.rs` | `packages/opencode/src/tool/task.ts`、`agent/subagent-permissions.ts` | `examples/extensions/subagent/index.ts` | 内置 `Agent` 工具（原 `Task`）+ Background Bash + `/batch` | Agents Window + `/multitask` + Local/Cloud Worktrees | Agent Manager (Mission Control) + Sidecar + Consolidated Inbox |
| **寻址与生命周期原语** | 树状规范路径 `/root/<task_name>`；5 原语：`spawn_agent`、`wait_agent`、`send_message`、`followup_task`、`interrupt_agent` / `stop_agent` | 父子会话图 `Session.create({ parentID })`；支持 `task_id` 断点续用与 `background: true` 异步投递 | 单一 `subagent` 工具统一承载 3 种编排模式：`single`、`parallel` (`tasks[]`)、`chain` (`{previous}` 管道) | 角色化 `subagent_type`：`Explore`（只读）、`Plan`（只读）、`general-purpose`，支持 `run_in_background` | 按契约拆分并行异步子代理，最多 8 路并行 Worker | 动态自克隆（Self-Cloning）与静态专用角色（Browser / Terminal / Reviewer） |
| **并发控制与资源护栏** | `V2ResidencySlot` 槽位限流 + `PendingSpawn`（`Drop` 自动回收取消或崩溃的子线程并关闭图边） | `subagent_depth` 深度计数器（默认 `depth = 1`），子会话强制注入 `task: false`、`question: false` | `MAX_PARALLEL_TASKS = 8`、`MAX_CONCURRENCY = 4`（`mapWithConcurrencyLimit` 工作池信号量） | 单级委派（禁止子代理无限递归生子代理）；独立进程/上下文防 Context Rot | 精简上下文传递（Lean Context），避免把主对话全量历史灌入每个子代理 | 后台拦截客户端实时流式汇聚子代理进度，主代理聚焦高层架构推理 |
| **同步与唤醒机制（零轮询浪费）** | `wait_agent` 订阅 `subscribe_input_activity`，仅在 **子代理投递 Mailbox 消息 / 用户 Steer 插队 / 超时** 三种事件下唤醒，绝不空转轮询 | 前台走 `drain.wait(childId)`；后台完成时通过 `injectBackgroundResult` 向父会话主动推入合成 `<task id="..." state="completed">` 消息 | 子进程 `--mode json` 流式 `onUpdate` 实时聚合 `Parallel: 2/4 done, 2 running`，末尾合并结构化摘要 | 背景 Bash 与背景 Agent 完成后由运行时主动注入完成通知，移除旧式手动 `TaskOutput` 轮询 | 后台完成后产出独立分支 Diff，通知主工作台审查合入 | **Consolidated Inbox（统一收件箱）**：子代理遇到高危审批或决策节点统一汇总至主收件箱，不乱弹窗 |
| **权限继承与写冲突隔离** | `intersect_effective_permission_profiles`：子代理权限取父会话策略与角色策略的交集（绝不越权） | `deriveSubagentSessionPermission`：强制继承父会话所有 `deny` 与 `external_directory` 边界规则 | `withFileMutationQueue` 文件写队列 + `PER_TASK_OUTPUT_CAP = 50KB` 头截断防撑爆父上下文 | 只读子代理共享目录；并行写子代理分配独立 `git worktree`（互不覆盖工作树） | 每个并行写任务绑定独立 Git Worktree 与临时分支 | Workspace 边界强隔离 + Playground 沙盒试错后迁入主目录 |

### 2. 必须吸取的四个开源真实踩坑教训（直接决定稳定性）

1. **教训 1（来自 OpenCode Issue `#13910`）：子代理失败或被取消时绝不能丢失 `subagentId` 句柄**
   - OpenCode 早期仅在 `SessionPrompt.prompt()` 成功路径返回 `task_id`，一旦子代理超时、报错或被用户暂停，异常直接抛出导致主代理拿不到 `task_id`，子代理已跑完的半成品探索与修改彻底沦为“孤儿会话”。
   - **我们的对策**：无论子代理是 `completed`、`failed`、`timed_out` 还是 `paused`，回传给主代理的 `<subagent_result>` 必须永远携带 `subagentId`、已完成轮次、已读/已改文件清单与部分结论摘要，支持 `followup_subagent(subagentId, ...)` 原地续跑。
2. **教训 2（来自 OpenAI Codex Issue `#46061`）：严禁 `spawn` 串台污染已有用户会话**
   - `codex-rs` 曾出现 `spawn_agent` 错误复用用户持久会话并篡改其模型配置的问题。
   - **我们的对策**：子代理必须分配专属命名空间 ID（`sub-<parentShort>-<slug>-<rand4>`），在 IndexedDB 与 Rust Host 中显式记录 `parentSessionId`，且只允许绑定由 `GeminiTabPool` 新建或回收的受管 Worker 标签页，绝不触碰用户自己打开的普通聊天标签页。
3. **教训 3（来自 Claude Code & Antigravity）：区分“慢命令后台化”与“认知子任务委派”，不要杀鸡用牛刀**
   - 如果只是跑一遍耗时 90 秒的 `cargo build --release`、`mvn test` 或调用第三方命令行工具，**根本不需要额外开一个 LLM 子代理去干等**！用 **异步后台作业（`start_job` + 完成自动推事件）** 就能让主代理在编译期间继续读代码、写文档或改其他模块；只有需要“独立多轮推理 + 大量搜索阅读/独立模块编码”时才派发 **Subagent**。两者结合才能把等待浪费降到最低。
4. **教训 4（来自我们自身 V2 代码审计）：单管道队头阻塞（Head-of-Line Blocking）会废掉假并行**
   - 审计现有 `host/src/main.rs`（第 137–148 行）发现：当前 Rust Host 的 `stdin` 循环是 `let response = server.handle_request(req).await; write_response_frame(&mut stdout, &response).await;` 串行阻塞模式！如果不改造 Rust Host 为异步多路复用，一旦子代理 A 调 `run_command` 等待 15 秒，子代理 B 的 `read_files` 请求会在管道里被死死卡住 15 秒。**真并行必须从 Rust Host I/O 循环一直打通到扩展多标签页调度器。**

---

## 二、Gemini Coding Bridge V3 总体并行架构设计

针对我们独特的 **「Chrome MV3 扩展 + Gemini Web 推理通道 + Rust `gcb-host` 原生守护进程」** 三层架构，V3 设计了 **三层全链路真并行模型**：

```text
┌──────────────────────────────────────────────────────────────────────────────────────┐
│                   V3 主工作台 (workbench.html · 克制中性浅色三栏)                      │
│  中栏：主对话流 + 折叠并行子代理组卡片 + 统一审批收件箱 (Consolidated Approval)          │
│  右栏：[变更 Diff] | [终端与调用] | [子代理与后台作业 (N 运行中 / M 已完成)] | [交接]    │
└──────────────────────────────────────────┬───────────────────────────────────────────┘
                                           │ Port / Runtime Messages
┌──────────────────────────────────────────▼───────────────────────────────────────────┐
│               Extension Background Orchestrator (MV3 Service Worker)                 │
│                                                                                      │
│  1. Root AgentRuntime (/root) ──► 主推理标签页 (Gemini Tab #0)                         │
│       ├── 异步后台作业监听 (BackgroundJobReactor): 编译/第三方CLI后台跑，完成自动唤醒    │
│       └── SubagentOrchestrator (支持 single / parallel / chain, 深度上限=1)            │
│             ├── GeminiTabPool (受管后台标签页池, maxConcurrency = 3, 自动折叠标签组)    │
│             │     ├── Worker Tab #1 ◄──► SubagentRuntime (/root/explore-auth)        │
│             │     ├── Worker Tab #2 ◄──► SubagentRuntime (/root/coder-api)           │
│             │     └── Worker Tab #3 ◄──► SubagentRuntime (/root/verifier-test)       │
│             └── ConsolidatedApprovalQueue (子代理写/命令审批统一路由至主工作台)          │
└──────────────────────────────────────────┬───────────────────────────────────────────┘
                                           │ 单条 Native Messaging 长连接 (按 req.id 乱序多路复用)
┌──────────────────────────────────────────▼───────────────────────────────────────────┐
│                  Rust Native Host (gcb-host · 零监听端口并发引擎)                      │
│  1. Tokio Multiplexed RPC Loop: stdin 解帧即 spawn 并发任务 -> mpsc channel -> stdout │
│  2. PathLeaseRegistry (共享工作区文件级写锁): 防并行子代理覆写同一文件导致 Hash 冲突     │
│  3. WorktreeManager (可选 Git Worktree 物理隔离): 独立目录并行改码+编译，一键提取补丁     │
│  4. JobManager (多进程树并发托管): 跨会话/子代理并行运行编译、查询与第三方 CLI 进程       │
└──────────────────────────────────────────────────────────────────────────────────────┘
```

---

## 三、五大核心子系统详细设计

### 子系统 1：Rust `gcb-host` 并发多路复用与文件/Worktree 隔离

#### 1.1 Native Messaging 异步多路复用改造（消除队头阻塞）
- **现状问题**：`host/src/main.rs` 在单 `loop` 中串行 `.await` 每个请求。
- **V3 方案**：
  - 将 `HostServer` 拆分为线程安全的 `Arc<HostState>`：
    - `workspaces: RwLock<WorkspaceRegistry>`
    - `policy: Mutex<PolicyEngine>`
    - `journal: Mutex<OperationJournal>`
    - `snapshots: Arc<SnapshotStore>`
    - `path_leases: Mutex<PathLeaseRegistry>`
    - `jobs: Arc<JobManager>`（内部进程读写完全独立于全局锁）
    - `sessions: RwLock<HashMap<String, BoundSession>>`
  - `main.rs` 启动独立的 `stdout` 写入协程（消费 `tokio::sync::mpsc::Receiver<RpcResponse>`）；`stdin` 读取协程每读出一帧立即 `tokio::spawn(async move { ... })`，使耗时的 `run_command`、`poll_job` 与高频的 `read_files`、`search` 真正毫秒级并行响应。
  - 扩展侧 `NativeTransport` 已基于 `pendingRequests: Map<string, ...>` 按 `id` 分发响应，天然兼容乱序并发返回。

#### 1.2 共享工作区文件级写租约（`PathLeaseRegistry`）
- 当多个并行子代理在**同一工作区目录**（`isolation: "shared"`）下工作时：
  - 所有只读工具（`project_info`、`list_files`、`search`、`read_files`）完全无锁并发。
  - 当某个子代理执行 `edit_files` 或 `write_file` 时，Host 按规范化相对路径登记 `session_id` 写租约（或校验主代理分配的 `scopePaths` 白名单）。
  - 若另一并行子代理尝试修改已被兄弟子代理锁定的同一文件，Host 立即返回结构化错误 `PATCH_CONFLICT`（附带持有锁的子代理名称），避免静默互相覆盖。

#### 1.3 可选 Git Worktree 物理隔离（`host/src/worktree.rs`）
- 当两个并行子代理都要跑编译/改公共模块的关联文件（例如同时尝试两种重构方案，或前后端并行改动需要各自编译测试）时，共享目录会产生构建产物锁冲突（如 Cargo `target/` 或文件冲突）。
- 新增 4 个轻量 Host RPC：
  - `worktree.create({ parentWorkspaceId, subagentId })`：检测工作区是否为 Git 仓库；若是，执行 `git worktree add --detach <data_dir>/worktrees/<sessionId>/<subagentId> HEAD`，并在内存中注册一个派生的临时 `workspaceId`（生命周期绑定父会话，继承父目录云端发送许可，不污染持久工作区列表）。
  - `worktree.diff({ worktreeWorkspaceId })`：生成该 Worktree 相对于基线的完整 Unified Diff 与变更文件清单。
  - `worktree.apply({ parentWorkspaceId, worktreeWorkspaceId, paths? })`：在主工作台审查通过后，先对主工作区自动拍摄 `SnapshotStore` 快照，再将 Worktree 补丁原子应用回主工作区。
  - `worktree.cleanup({ worktreeWorkspaceId })`：会话结束或取消时自动执行 `git worktree remove --force` 清理磁盘。

---

### 子系统 2：零额外标签页的“后台异步作业流”（`BackgroundJobReactor`）

解决**“等待编译、慢查询、调用第三方软件期间主代理傻等”**的第一利器：

1. **升级 `start_job` 为一等公民非阻塞后台工具**：
   - 在系统提示词（`protocol/prompt.ts`）中明确指导模型：当需要运行预计耗时 `> 5s` 的编译（`cargo build`、`mvn package`、`flutter build`）、全量测试或第三方软件批处理，**且手头还有其他文件可分析/编写时**，优先调用 `start_job`（立即返回 `{ jobId, running: true }`，耗时 `< 30ms`），紧接着在同一轮或下一轮继续读文件、写其他模块或派发子代理。
2. **后台自动监听与完成推送（`BackgroundJobReactor`）**：
   - 借鉴 Claude Code（移除手动轮询、改为完成主动通知）与 `codex-rs` Mailbox：
   - 扩展后台启动 `BackgroundJobReactor`，对所有活跃 `jobId` 以 `800ms` 间隔通过多路复用管道后台静默调用 `host.pollJob()`，并将实时增量 `stdout/stderr` 流式刷新到工作台右栏终端面板。
   - **禁止 AI 盲目发 `poll_job` 空转刷轮次**：一旦某个后台 `jobId` 退出（`running: false`），Reactor 将结构化完成事件 `<background_job_completed jobId="..." command="..." exitCode="0" durationMs="24310">末尾关键输出</background_job_completed>` 推入父会话的 `mailboxQueue`：
     - 若主代理当前正在执行其他工具，下一轮回传结果时自动置顶附带该完成通知；
     - 若主代理已做完手头其他准备工作并处于 `WAIT_JOBS` 挂起态，Reactor **立即自动唤醒**主代理发送完成通知，零秒衔接下一步！

---

### 子系统 3：GCB/1 协议 V3 Subagent 编排原语设计

保持 `GCB/1` 围栏协议向下兼容（`v: 1`），在 `TOOL_NAMES` 中新增 4 个编排级虚拟工具（由扩展 `SubagentOrchestrator` 直接拦截调度，不直通 Host）：

#### 3.1 `spawn_subagents`（支持单发、并行 Fan-Out 与串行 Chain）
借鉴 Pi Agent 的三合一简洁设计与 `codex-rs` 的命名寻址：
```json
{
  "id": "call-sub-1",
  "name": "spawn_subagents",
  "args": {
    "mode": "parallel",
    "wait": true,
    "tasks": [
      {
        "id": "explore-db",
        "role": "explore",
        "title": "梳理数据库迁移与连接池调用链",
        "prompt": "查找所有 PostgreSQL 连接初始化与迁移脚本位置，返回核心文件路径、关键函数名与行号。",
        "scopePaths": ["src/db", "migrations"]
      },
      {
        "id": "verify-cli",
        "role": "verifier",
        "title": "调用第三方 CLI 校验 Schema 兼容性",
        "prompt": "运行本地 schema 校验命令并提取所有不兼容告警与对应源码位置。"
      }
    ]
  }
}
```
- **参数设计要点**：
  - `mode`: `"parallel"`（默认，最多同时提交 `8` 个子任务，由工作池按 `maxConcurrency = 3` 并发执行）或 `"chain"`（按顺序执行，后一步 prompt 中的 `{previous}` 自动替换为前一步的结构化结论）。
  - `wait`:
    - `true`（默认，**前台并行汇聚 Barrier**）：主代理挂起在 `WAIT_SUBAGENTS` 状态，3 个子代理在后台并行跑完各自的多轮工具循环后，一次性把 3 份精简报告合并回传给主代理——**主代理只消耗 1 轮上下文，就拿到了原本需要串行跑 15～20 轮才能收集完的结果！**
    - `false`（**后台异步分派**，借鉴 OpenCode `background: true`）：立即向主代理返回 `{ spawned: ["explore-db", "verify-cli"], status: "running" }`，主代理可继续处理不重叠的本地任务，之后通过 `wait_subagents` 汇合或接收自动完成推送。
  - `isolation`: `"shared"`（默认）或 `"worktree"`（需要独立 Git Worktree 时显式开启）。

#### 3.2 `wait_subagents`、`followup_subagent` 与 `stop_subagent`
- `wait_subagents({ ids?: string[], timeoutMs?: number })`：对齐 `codex-rs` `wait_agent`，订阅子代理完成/受阻信号或用户插队事件，任一目标达成即唤醒返回，绝不忙等。
- `followup_subagent({ id: string, prompt: string, wait?: boolean })`：对齐 `codex-rs` `followup_task` 与 OpenCode `task_id` 复用——当某个子代理完成初探、或因超时/疑问暂停后，主代理可向该子代理的**原会话上下文**追问或补充指令继续执行，无需从零重读文件。
- `stop_subagent({ id: string })`：当主代理已从其他途径找到答案时，主动终止不再需要的子代理并立即释放其 Worker Tab 与本地子进程。

---

### 子系统 4：内置专业角色体系、权限天花板与 `GeminiTabPool` 调度器

#### 4.1 四大内置免配置角色（Role Profiles）

| 角色 (`role`) | 允许的工具集 | 默认最大轮次 | 自动续轮策略 | 适用场景 |
| :--- | :--- | :--- | :--- | :--- |
| **`explore`**（快速侦察员） | 仅只读：`project_info`, `list_files`, `search`, `read_files` | 8 轮 | **强制全自动续轮**（100% 纯只读零副作用） | 跨模块搜代码、查调用链、读文档规范，彻底避免把几十个文件内容塞进主会话 |
| **`verifier`**（构建/测试/第三方工具执行员） | 只读工具 + `run_command`, `start_job`, `poll_job`, `stop_job`（**禁止改文件**） | 10 轮 | 已授权命令自动续轮；未知命令走统一审批 | 跑编译、跑集成测试、调用外部第三方软件 CLI 并把几千行日志浓缩为根因报告 |
| **`coder`**（模块实现员） | 只读 + `edit_files`, `write_file` + 命令工具（受 `scopePaths` 或 `worktree` 约束） | 15 轮 | 严格遵循父会话 `Edit`/`Agent` 审批门禁 | 独立子模块开发、批量补齐单元测试、跨文件机械重构 |
| **`reviewer`**（独立审查员） | 仅只读工具 | 6 轮 | 强制全自动续轮 | 在 `coder` 改完后，以零先入为主的干净上下文独立挑刺（并发隐患、边界遗漏、安全漏洞） |

#### 4.2 权限交集定律与防失控护栏（Safety & Resource Guards）
1. **权限天花板（Permission Intersection，对齐 `codex-rs` & OpenCode）**：
   - 子代理有效权限 `EffectivePermission = intersect(ParentSession.mode, RoleProfile.allowedTools, scopePaths)`。
   - 若父会话处于 `Ask`（只读）模式，即便模型请求派发 `coder` 子代理，也会被降级/拒绝写操作，绝不允许通过子代理绕过父会话安全等级。
2. **禁止无限递归（`MAX_SUBAGENT_DEPTH = 1`）**：
   - 所有子代理的工具清单中自动剥离 `spawn_subagents`、`wait_subagents`、`followup_subagent`、`stop_subagent`，确保编排树永远是清晰的 **1 个 `/root` 主控 + N 个叶子 Worker** 两层扁平星型拓扑，既好排错又不会发生标签页爆炸。
3. **返回预算硬上限（`PER_SUBAGENT_RESULT_CAP = 12 KiB`）**：
   - 借鉴 Pi Agent `truncateParallelOutput`：每个子代理结束（`type: "done"`）时，提取其结构化摘要、涉及文件行号与验证结论，单子代理回传给 `/root` 的文本上限严格控制在 `12 KiB`（4 个并行子代理合计不超过 `48 KiB` 单轮信封预算），完整子代理对话记录全部保存在本地 IndexedDB 供工作台随时点开查阅。
4. **`GeminiTabPool` 受管后台标签页池与自适应降级**：
   - **标签页池化复用**：首次并行派发时按需创建 `active: false` 的后台 `https://gemini.google.com/app` 标签页（默认上限 `maxConcurrentWorkers = 3`，可在工作台设置 `1~4`），并调用 `chrome.tabs.group` + `chrome.tabGroups.update({ title: 'GCB Workers', collapsed: true })`（若浏览器支持 `tabGroups` API，否则保持非激活后台 Tab），**绝不抢占用户当前屏幕焦点，也不把浏览器标签栏搞乱**。
   - **RAII 异常回收（对齐 `codex-rs` `PendingSpawn`）**：父任务点击「停止」、关闭会话或 Service Worker 恢复时，统一回收所有子代理占用的后台标签页槽位与 Host 子进程。
   - **平台限流自适应降级**：若某个后台 Worker 标签页触发 Gemini 网页频率限制（`PLATFORM_BLOCKED`），调度器自动将并发度平滑降级为 `1`（退化为串行新建干净会话执行剩余队列），依然保留 100% 上下文隔离优势且不丢任务。

---

### 子系统 5：工作台 V3 界面交互设计（延续 Codex / Antigravity 克制中性浅色美学）

严格遵守**“专业、耐看、绝不花枝招展”**的视觉准则，不引入任何花哨弹窗或霓虹色块：

1. **主对话流内嵌「并行子代理折叠组」（对齐 Antigravity & Claude Code）**
   - 当 `/root` 派发并行子任务时，对话流中渲染一张极简白底细框卡片（`#FFFFFF` 底 + `1px #E6E8EB` 边框）：
     - 头部：`▾ 并行子代理协作 · 2 运行中 · 1 已完成`（右侧显示总耗时）。
     - 列表行（每行一个子代理）：
       - `[explore] 梳理数据库迁移调用链` —— `● R3 正在读取 src/db/pool.rs · 08s`
       - `[verifier] 校验 Schema 兼容性` —— `✓ 已完成 (exit 0) · 14.2s` `[查看详情 →]`
     - 点击任意子代理行，右侧上下文检查器立刻切换到该子代理的完整独立对话轨迹与输出。
2. **统一审批收件箱（Consolidated Approval Inbox，对齐 Antigravity Inbox）**
   - 当后台任意子代理（如 `coder-tests`）在 `Edit` 模式下请求修改文件或执行未授权命令时，主对话流底部浮现统一的左琥珀细线审批卡，清晰标注来源徽章 **`[子代理 · coder-tests]`** 与目标路径/Diff，用户在主工作台一键点「允许一次」即可放行该子代理继续后台运行，无需切去后台标签页。
3. **右栏新增「并行与后台 (`N`)」检查器标签页（对齐你截图中 Codex 右上角 `Subagents: 3 working | 14 done`）**
   - 顶部紧凑概览条：`子代理: 2 运行中 · 3 已完成` ｜ `后台命令: 1 运行中`。
   - **下半区钻取视图（Drill-Down & Steer）**：选中某个子代理后，可查看其独立轮次进展、专属 Diff（含 Worktree 补丁一键合入/丢弃按钮），并支持单独对该子代理发送**定向纠偏**或**单独停止**。

---

## 四、分阶段实施路线图与验收测试矩阵

我们将 V3 拆分为 **4 个职责清晰、可独立验证的工程阶段**：

| 阶段 | 核心交付模块 | 关键改动文件 | 自动化测试与真实环境验收标准 |
| :--- | :--- | :--- | :--- |
| **Phase 1：Rust `gcb-host` 并发多路复用与文件锁/Worktree 底座** | 1. `stdin/stdout` 异步多路复用调度循环（消除队头阻塞）<br>2. `PathLeaseRegistry` 共享目录文件级写冲突保护<br>3. `WorktreeManager`（`worktree.create / diff / apply / cleanup`） | `host/src/main.rs`<br>`host/src/rpc.rs`<br>`host/src/leases.rs`<br>`host/src/worktree.rs`<br>`host/tests/concurrency_and_worktree.rs` | **`cargo test` 新增并发压测**：模拟 1 个慢命令（耗时 2s）与 5 个并发 `read_files`/`search` 同时发入管道，断言只读请求在 `< 100ms` 内提前乱序返回；验证两个子会话并发改同一文件时精准拦截冲突；验证 Git Worktree 创建、独立改码与补丁回写主目录。 |
| **Phase 2：后台异步作业反应器（`BackgroundJobReactor`）** | 1. 非阻塞 `start_job` 执行流与 `WAIT_JOBS` 挂起唤醒态<br>2. 后台增量日志流与退出自动推送 `<background_job_completed>` | `extension/src/agent/job-reactor.ts`<br>`extension/src/agent/loop.ts`<br>`extension/tests/job_reactor.test.ts` | **Vitest 单测**：验证主代理启动耗时编译任务后无需阻塞，能继续执行第 2 轮 `read_files`，并在后台任务结束时自动收到完成信封。 |
| **Phase 3：Subagent 协议、角色权限与 `GeminiTabPool` 编排器** | 1. `GCB/1` 新增 `spawn_subagents` / `wait_subagents` / `followup_subagent` / `stop_subagent` Schema 与系统提示词<br>2. 四大内置角色（`explore` / `verifier` / `coder` / `reviewer`）与权限交集校验、深度限制 `depth=1`、`12 KiB` 输出裁剪<br>3. `GeminiTabPool` 多标签页池化复用与统一审批路由 | `extension/src/protocol/schemas.ts`<br>`extension/src/protocol/prompt.ts`<br>`extension/src/subagent/roles.ts`<br>`extension/src/subagent/tab-pool.ts`<br>`extension/src/subagent/orchestrator.ts` | **Vitest 全链路编排测试**：覆盖 3 路 `parallel` 扇出汇聚、`chain` `{previous}` 管道传递、子代理失败保留 `subagentId` 原地 `followup` 续跑、越权写拦截、递归生子代理拦截、父任务 Stop 级联回收全部子代理。 |
| **Phase 4：主工作台 V3 并行视图与真实 Chromium 全栈 E2E** | 1. 中栏「并行子代理折叠组」与子代理来源标注审批卡<br>2. 右栏「并行与后台」检查器（实时计数、钻取子会话详情、单独停止/纠偏、Worktree 合入）<br>3. 克制中性浅色视觉打磨（零霓虹色块） | `extension/entrypoints/workbench/ui.ts`<br>`extension/entrypoints/workbench/style.css`<br>`tests/e2e/subagent_workbench.spec.ts` | **Playwright E2E + 真实 Chromium + 真实 Rust `gcb-host` 联调截图**：实测多标签页并行子代理 + 后台编译命令同时运行的真实渲染效果，肉眼核查视觉克制耐看。 |

---

## 五、架构决策确认项（实施前默认基线）

在正式写代码前，以上计划采用以下稳妥的工程默认值（如你有不同偏好可随时调整）：
1. **默认最大并行 Worker 标签页数**：**`3` 个**（外加 1 个主对话标签页，兼顾 3 倍并行提速与 Gemini 网页端防限流安全；可在设置中调为 `1~4`）。
2. **默认工作区隔离模式**：只读与不重叠路径任务默认走零开销的 **`shared`（共享目录 + 文件级写锁）**；多路同时改公共代码并各自编译时按需开启 **`worktree`（Git Worktree 隔离）**。
3. **子代理嵌套深度**：锁定 **`depth = 1`**（仅主代理可派发子代理，子代理专注干活禁止再向下套娃派发）。
