# V6 Agent 执行引擎提速、低摩擦编辑与上下文工程执行计划

* **状态**：待实施执行计划（基于 `v0.2.1` / `e10ade0` 源码基线制定）
* **日期**：2026-12-11
* **落库路径**：`docs/plans/V6_AGENT_EXECUTION_SPEED_AND_ERGONOMICS_PLAN.md`
* **深度对标主流 CLI Agent 与同赛道 Web-Bridge / Runtime 标杆**：
  * **OpenAI Codex CLI**：单主环 ReAct + 无行号/高容错 `apply_patch` + 启动即注入 `AGENTS.md` 与仓库环境快照
  * **Claude Code**：单上下文窗口高密度并行 Tool Batch + 收敛子代理减少嵌套有损摘要 + 自动 Context Compaction
  * **Pi Agent**：极简 Harness 哲学（核心原语正交、零八股 Plan 仪式、层级 `AGENTS.md` 预加载、运行中即时 Steer）
  * **OpenCode**：会话记录与下一轮模型输入解耦（Message Projection）+ 编辑即返回诊断信息 + 内置 FFF 级极速检索引擎
  * **FFF (`dmtrKovalenko/fff`)**：常驻内存文件索引 + 文件监听增量更新 + SIMD/`Aho-Corasick` 多模式全文批搜 + **定义行优先 & Git/Frecency 活跃度加权排序** + Smart-Case 与零结果自动模糊回退
  * **GemBridge (`mingzi206-gh`)**：专为云端高延迟设计的复合原语——`workspace_spec` 单次全量定向、`outlines` 符号大纲速览、`files_search_batch` 批量并发检索、**原子编辑内联校验与失败自动回滚（Inline Verify & Auto-Rollback）**、原生 Remote MCP (`/mcp` + OAuth 2.1)
  * **WebCodex (`yyjeqhc/webcodex`)**：极简 8 工具直连预算（`10 KB` 发现上限）、**`run_shell` 同步等待超时无缝晋升后台受管 Job（可观察/不重放）**、**全功能 `edit_project_files`（支持文件重命名 `to_path`、出现次数 `occurrence`、行范围替换 `line-edit`）**、工具调用按需附带 `context_request` 投影
  * **MCP-SuperAssistant-G (`andrewngcanton-gif`)**：轻量单行协议提醒芯片（Remind）、图标语义级 DOM 控件识别、草稿编辑实时防抢发与分层超时保护

## 一、同赛道竞品与工具运行时对标吸收清单

GCB 已具备 **「零公网隧道暴露、单体 1.2 万行 Rust `gcb-host` 原生常驻底座、三栏 IDE 工作台、双平台免费额度通吃 + 本地 Git Worktree 并行子代理 + 内置本地 MCP Hub」** 的架构护城河。V6 的核心使命是补齐单个原语的**检索精度、复合度、容错度与零空等闭环**，消除 DOM 通道的延迟劣势：

| 对标对象 | 核心闪光点 | 核心短板 / 适用差异 | V6 直接吸收进 GCB 的代码落地点 |
| :--- | :--- | :--- | :--- |
| **FFF (`fff`)** | **常驻进程内存文件索引**、SIMD + `Aho-Corasick` 多词批搜、**定义行优先 & Git/Frecency 活跃加权排序**、Smart-Case 与 0 结果自动模糊回退 | 若走外部 `fff-mcp` 挂载，模型实际调用触达率极低（`<10%`）且多一层进程 IPC，还会绕过 GCB 的密钥脱敏边界 | **不挂外部 MCP，直接在常驻 Rust `gcb-host` 原生实现 `WorkspaceSearchIndex`**：内置 `search` / `list_files` / `@文件` 100% 零感知吃满内存索引、定义置顶与模糊回退 |
| **GemBridge** | `workspace_spec` 一发入魂、文件符号 `outlines`、8 路批搜、**原子编辑内联校验与失败自动回滚**、原生 `/mcp` | 必须开公网 HTTPS 入站隧道（`cloudflared`/`Tailscale`）；吃高阶订阅权限（AI Studio 免费版不可用）；无多 Tab 并行子代理 | ① 首轮自动直装 `Bootstrap Snapshot`（零轮次 `workspace_spec`）<br>② `read_files(outlineOnly)` 符号大纲<br>③ **`edit_files` 内联 `verify` 与 `rollbackOnFail` 一次 RPC 闭环** |
| **WebCodex** | **命令同步等待超时无缝转后台 Job**；`edit_project_files` 原生支持**重命名 (`to_path`) / 批量替换 (`occurrence`) / 行区间编辑**；`context_request` 按需投影 | Server + Runner + Proxy 多进程链路重（桌面端常驻内存高）；MCP 模式下无内置多代理编排与三栏工作台 UI | ① **修复 `loop.ts:5044` 断链并调优 `run_command` 25s 等待阈值，超时自动注册 `JobReactor` 后台追踪**<br>② **`edit_files` 原生增强 `renameTo`、`replaceAll` / `occurrence` 与 `startLine/endLine` 行区间替换** |
| **MCP-SuperAssistant-G** | 极简帧间 `Remind` 提醒、按 SVG 语义识别发送/停止控件、120s+ 分层超时防重发 | 4 层组件拼装维护重；寄生原生聊天流无独立 IDE Diff/任务工作台 | ① 第 2+ 轮 `encodeResultsEnvelope` 极简单行帧尾提醒<br>② 闭合 `gcb` 块 `40ms/50ms` 极速判停与 `15ms` 自适应快轮询发送 |

## 二、核心痛点诊断与量化目标（基于 `e10ade0` 源码深挖）

当前 Agent 体感“慢、拖拉、易打断”，是 **「每轮网页 DOM 固定过路费 × 偏高的往返轮次数 × 冷扫式低效检索与高摩擦编辑门禁」** 相乘所致：

| 痛点维度 | 现状代码真实根因（`e10ade0` 基线） | 耗时/轮次损耗 | V6 优化目标 |
| :--- | :--- | :--- | :--- |
| **1. 开局冷启动盲猜 & 大文件无大纲** | `session.bind`（`host/src/rpc.rs:458`）仅返回 `projectName`，无目录树/Git/`AGENTS.md`；`read_files` 缺大文件符号大纲模式 | 开局必花 1～2 轮调 `project_info` / `list_files`（白等 15～30s），读 7000 行大文件动辄吞几十 KB | **0 轮冷启动 + 大纲速览**：首轮直达目标源码；大文件 2 KiB 符号大纲秒定位行号 |
| **2. 检索每次单线程冷扫且按字典序硬排** | `host/src/filesystem/read.rs:322-415` 每次单线程全盘重跑 `WalkBuilder` + 逐文件 `fs::read`；按路径 `a→z` 硬排导致前排全是 `import`；大小写/拼写稍偏即 `0` 命中 | 大仓库扫描慢；模型搜不到核心定义或拼错词被迫多花 2～3 轮换词重搜 | **FFF 级常驻内存索引 + SIMD/Aho-Corasick 批搜 + 定义行/Git 活跃置顶 + 0 结果模糊回退**（路径检索 `<2ms`，首屏即命中定义） |
| **3. 轮间 DOM 判停与发送空等** | `DomAIStudioAdapter` 稳定等待 `500ms～4500ms`（`adapter/aistudio/adapter.ts:70-80`），`DomGeminiAdapter` 等待 `180ms～2400ms`（`adapter/gemini/adapter.ts:77-84`）；`sender.ts` 固定 `50ms` 轮询 | 即使 `gcb` JSON 已完整闭合仍傻等，每轮固定损耗 0.8s～3.5s | 合法闭合 `gcb` 块 **Fast-Path 40ms 极速判停**；发送确认压缩至 `<50ms` |
| **4. 提示词诱导八股文与慢节奏** | `prompt.ts:161-162` 要求“前 1-3 轮摸清…给出改动目标→涉及文件→边界风险→验证命令”、“4-6 轮探索内开始首次修改” | 模型在可见正文长篇大论写计划（每轮多吐 300～500 字耗时 4～6s），且易漏写 `gcb` 块触发补发 | **`calls` 轮次零废话（≤1 句 / ≤40 字）**，思考留给原生 Thinking 面板；中小任务严禁乱派重型 Tab 子代理 |
| **5. `edit_files` 刀法单一且改测分离** | `host/src/filesystem/edit.rs:216-291` 强校验 `expectedHash` + 逐字精确唯一 `oldText`；不支持 `renameTo` / `replaceAll` / 行区间编辑；改完必须等下一轮才能跑测试 | 差两个空格就报 `PATCH_CONFLICT`；重命名文件还得调 shell 触发审批；每次“改→测→修”至少 2～3 轮 | **可选 `expectedHash` + 三级缩进容错 + `renameTo`/`replaceAll`/行替换 + 内联 `verify` 自动回滚** |
| **6. `run_command` 与 `start_job` 割裂断链** | `host/src/jobs/mod.rs:554` 在 `run_command` 超过 `10s` 时已返回 `{ running: true, jobId }`，但 **`loop.ts:5044` 漏了将其注册进 `jobReactor`！** 转后台后收不到自动完成通知 | 跑稍慢的 `cargo check` / `vitest`（12～25s）被迫拆成 2～3 轮手动 `poll_job` | **统一单命令心智（对标 WebCodex）**：默认同步等 `25s`，未完**无缝注册 `JobReactor` 自动后台追踪推送** |
| **7. 同轮依赖硬拦截 & 长会话膨胀** | `detectSameRoundPathDependency`（`turn-gate.ts:52`）整批打回同文件组合调用；`encoder.ts` 单轮 `160/320 KiB` 撑爆网页 DOM | 同轮复合操作被拒重跑；10+ 轮后网页卡顿、TTFT 恶化至 10s+ | **内核按序串行流水线**；常规单轮软预算收紧至 `64 KiB` + 极简帧尾 + 长会话一键 Handoff |

## 三、分阶段实施计划（P0 → P1 → P2）

按**“体感提速比 / 实施风险”**排序，分为三个可独立提交、独立测试验收的阶段推进。

### Phase P0：砍掉轮间空等 + 首轮上下文直装 + 命令无缝转后台 + 极简提示词（预计提速 45%～55%）

#### Task P0.1：`gcb-host` 首轮零盲猜上下文包（吸收 Codex / Pi + GemBridge `workspace_spec`）
* **涉及文件**：
  * `host/src/filesystem/read.rs`
  * `host/src/rpc.rs`（`handle_session_bind`）
  * `extension/src/native/client.ts`
  * `extension/src/agent/loop.ts`（`startTask` / `continueConversation` 首次注入）
* **具体改造**：
  1. 在 `host/src/filesystem/read.rs` 新增 `collect_workspace_bootstrap(canonical_root: &Path, project_name: &str) -> BootstrapSnapshot`（严格控制总耗时 `<120ms`、总文本 `<10 KiB`）：
     * **技术栈与可用验证脚本**：复用 `execute_project_info` 并提取 `package.json` `scripts` 键名 / `Cargo.toml` workspace 成员 / `pyproject.toml` 工具入口，让模型首轮就掌握准确的 typecheck 与 test 命令。
     * **顶层 2 级目录树**：复用 `build_workspace_walker`（`max_depth = 2`，过滤 `.git` / `node_modules` / `target` / `dist`，上限 120 条，超出标注 `... (+N more)`）。
     * **Git 工作区快照**（若存在 `.git`）：带 `300ms` 超时快速读取当前分支名与 `git status --porcelain -uno` 摘要（最多前 30 条变更文件）。
     * **项目指令文件自动挂载**：按优先级探测根目录 `AGENTS.md`、`GEMINI.md`、`CLAUDE.md`（跳过敏感凭据命中文件，单文件上限 `6 KiB`，超出按行截断并注明路径可按需续读）。
  2. 在 `handle_session_bind`（主会话 `parentSessionId == None` 或显式 `includeBootstrap: true` 时）随响应直接返回 `bootstrap` 字段，零额外 RPC 往返。
  3. 在 `buildInitialTaskPrompt` 中新增 `[工作区快照（已预加载，无需重复调用 project_info / 顶层 list_files）]` 段落。

#### Task P0.2：Adapter 闭合 `gcb` 块极速判停（Fast-Path Completion）与发送提速
* **涉及文件**：
  * `extension/src/adapter/gemini/adapter.ts`
  * `extension/src/adapter/aistudio/adapter.ts`
  * `extension/src/adapter/gemini/sender.ts`
  * `extension/src/adapter/aistudio/sender.ts`
* **具体改造**：
  1. **闭合信封快速判停**：在 `DomGeminiAdapter.observe` 与 `DomAIStudioAdapter.observe` 计算 `effectiveWaitMs` 时，当 `!snap.generating && !snap.nativeConfirmationPending && snap.gcbCodeBlocks.length === 1 && !hasUnclosedGcbFence(snap.text)` 且该块末尾为闭合 JSON `}` 时：
     * `DomGeminiAdapter`（无活跃云端原生工具时）等待窗口从 `180ms` 降至 **`40ms`**；
     * `DomAIStudioAdapter` 等待窗口从 `500ms` 降至 **`50ms`**；
     * 两端 `debounceMs` 默认值从 `120ms` 调优至 **`60ms`**（保留 `maxDebounceWaitMs = 180ms`）。
  2. **发送确认自适应快轮询**：在 `gemini/sender.ts` 与 `aistudio/sender.ts` 点击发送按钮后的前 `120ms` 内按 `15ms` 短间隔快速探测 `isSubmissionConfirmed`，未确认再退避回 `50ms`。

#### Task P0.3：`run_command` 同步等待调优与超时无缝晋升后台 Job（吸收 WebCodex `run_shell`）
* **涉及文件**：
  * `host/src/jobs/mod.rs`（`DEFAULT_UI_WAIT_THRESHOLD_MS`）
  * `extension/src/agent/loop.ts`（`executeToolBatchInner` 中 `run_command` 分支）
  * `extension/src/protocol/prompt.ts`
* **具体改造**：
  1. **提升默认同步等待窗口**：将 `host/src/jobs/mod.rs:20` 的 `DEFAULT_UI_WAIT_THRESHOLD_MS` 从偏短的 `10_000ms`（10s）提升至 **`25_000ms`（25s，模型仍可通过 `waitMs` 传 `100..60_000` 显式缩短或延长）**——覆盖 90% 的增量 `tsc`、`vitest`、`cargo check` 单轮一步拿结果，无需转后台。
  2. **补齐 `run_command` 自动晋升 `JobReactor` 闭环**：修复 `extension/src/agent/loop.ts:5044`——当 `run_command` 返回 `resultItem.data.running === true && typeof resultItem.data.jobId === 'string'` 时，**自动调用 `this.jobReactor.registerStartedJob(...)`**（记录 `stdoutCursor` / `stderrCursor`），并在返回给模型的数据中附带清晰提示 `"note": "Command still running in background; completion will be auto-delivered to mailbox (no need to poll unless streaming logs needed)"`。
  3. **认知减负**：在 `prompt.ts` 中引导模型日常构建/测试统一直接调 `run_command`（快命令当场拿结果，慢命令自动无缝转后台通知），仅明确需要立刻脱手并行干别的事（如拉起长驻编译/打包）时才用 `start_job`。

#### Task P0.4：`prompt.ts` 去拖延极简重写与轻量帧尾（吸收 Pi + MCP-SuperAssistant-G）
* **涉及文件**：
  * `extension/src/protocol/prompt.ts`
  * `extension/src/protocol/encoder.ts`
  * `extension/tests/protocol.test.ts`
* **具体改造**：
  1. **删除诱导慢节奏与写八股文的提示语**：移除 `prompt.ts:161-162` 中“前 1-3 轮摸清…给出改动目标→涉及文件→边界风险→验证命令”、“4-6 轮探索内开始首次 edit_files”等表述。
  2. **确立“工具轮极简静默”原则**：当本轮输出 `type="calls"` 时，**可见正文最多 1 句短语（≤40 字）简述动作，或直接零正文输出 ```` ```gcb ```` 代码块**；完整改动汇报与解释仅在 `type="done"` 或 `type="ask"` 时输出。
  3. **第 2+ 轮紧凑单行帧尾（Compact Frame Footer）**：在 `encodeResultsEnvelope` 正常轮次将 `buildTurnProtocolFooter` 压缩为单行回显标识提醒，仅在发生协议漂移后才展开完整语法提示。
  4. **收紧子代理滥用**：明确 5 个文件以内的常规功能/修 Bug 一律主控直接批量 `read_files` + `edit_files` 完成，仅跨 3+ 独立子系统并行任务才启用 `spawn_subagents`。

### Phase P1：FFF 级原生常驻极速检索引擎、全功能文件手术刀与同轮流水线

#### Task P1.1：`gcb-host` 原生 FFF 级常驻极速检索引擎与大文件符号大纲（吸收 `FFF` + `GemBridge`，拒绝低触达外部 MCP）
* **设计选型说明**：不依赖外部 `fff-mcp`（避免多装二进制、额外 stdio IPC 开销、模型忽略第三方 MCP 工具导致 `<10%` 触达率、以及绕过 GCB 安全边界问题），而是直接发挥 `gcb-host` **常驻 Rust 守护进程**的天然优势，在内置 `search` / `list_files` / `read_files` 中原生实现 `FFF` 五大核心算法，100% 保留 `safe_path.rs` 与 `contains_secret_material` 安全红线：
* **涉及文件**：
  * `host/Cargo.toml`（引入 `memchr`、`aho-corasick`、`notify`、`rayon` 或启用 `ignore` 并行遍历）
  * `host/src/filesystem/index.rs`（新建：常驻工作区内存索引与 Frecency 评分器）
  * `host/src/filesystem/read.rs`
  * `host/src/rpc.rs`
  * `extension/src/protocol/schemas.ts`、`extension/src/protocol/prompt.ts`
* **具体改造**：
  1. **常驻内存文件树缓存 + 文件监听增量刷新（Warm File Index）**：
     * `session.bind` 时后台采用 `ignore::WalkParallel` 多线程预建工作区文件元数据列表（相对路径、小写路径、文件大小、`mtime`、Git 修改/未跟踪状态标签）并驻留内存，配合 `notify` 轻量监听文件增删改（及 `edit_files`/`write_file` 主动写穿更新）。
     * 使 `list_files`、`search(mode="name")` 以及工作台 `@文件` 路径检索从每次冷扫磁盘变为 **`<2ms` 纯内存亚毫秒响应**。
  2. **SIMD 单模式 + `Aho-Corasick` 多词单遍并行批搜（`queries?: string[]`）**：
     * `search` 向后兼容单 `query`，同时新增 `queries?: string[]`（最多 8 个词）：单字面量采用 `memchr::memmem` SIMD 极速扫描；多关键词构建单个 `AhoCorasick` 自动机，结合多线程工作池**单遍扫盘同时匹配全部 8 个词**并分组返回。
  3. **定义行优先 + Git / 会话活跃度加权排序（Definition & Frecency Ranking，最省轮次核心）**：
     * 改变现有按文件名字典序 `a→z` 硬排导致前排全是 `import` 或冷门测试的痛点：在 Rust 侧零正则快速识别代码定义行（如 `pub fn `、`fn `、`struct `、`enum `、`trait `、`impl `、`export function `、`export class `、`export interface `、`export type `、`class `、`def `、`func `），叠加 **① 本会话最近读/改过的文件（Session Frecency） + ② Git `modified/staged/untracked` 活跃文件 + ③ 定义行高权重** 综合打分排序，确保返回结果**前 5 条直接命中核心源码定义**。
  4. **Smart-Case + 命名风格变体与 0 结果自动模糊回退（Fuzzy & Case-Variant Fallback）**：
     * **Smart-Case**：查询词全小写时默认大小写不敏感（无需写繁琐正则），含大写字母时精确区分大小写（支持显式 `caseSensitive?: boolean` 覆盖）。
     * **零结果自救回退**：当精确匹配返回 `0` 命中时，不在当轮直接回空数组让模型瞎猜重搜，而是自动在内存索引中尝试 **`camelCase ↔ snake_case ↔ kebab-case` 变体匹配** 与 **Smith-Waterman / 子序列路径模糊匹配**，在结果中附带 `fallbackMatches`（明确标注 `"fallback": "smart_fuzzy"`），当场救回 1～2 轮试错往返。
  5. **`read_files` 轻量符号大纲模式（`outlineOnly?: boolean`）**：
     * 针对数千行巨型源码文件，`read_files({ files: [{ path, outlineOnly: true }] })` 直接秒级提取顶层与类级符号声明签名、精确行号与文件最新 `hash`（仅 2～3 KiB），后续配合 1 次精准 `startLine/endLine` 即可锁定靶心。

#### Task P1.2：全功能低摩擦 `edit_files`（吸收 WebCodex 丰富编辑模式 + Codex 容错 + GemBridge 内联校验）
* **涉及文件**：
  * `extension/src/protocol/schemas.ts`（`ToolArgsSchemas.edit_files`、`write_file`）
  * `extension/src/protocol/prompt.ts`
  * `host/src/filesystem/edit.rs`
  * `host/src/rpc.rs`
* **具体改造**：
  1. **补齐 WebCodex 级实用编辑动作（向后兼容现有 `{ path, oldText, newText }`）**：
     * **批量/定向出现位置替换（`replaceAll?: boolean` / `occurrence?: number`）**：默认唯一匹配；显式传入 `replaceAll: true` 或 `occurrence: N` 时直接精准替换，免拼多段冗余上下文。
     * **行区间直接替换（`startLine?: number, endLine?: number`）**：已知精确行号且提供 `expectedHash` 时，支持按行号区间替换大段代码块，避免在 JSON 里重复回吐上百行 `oldText` 浪费输出时间。
     * **安全重命名/移动文件（`renameTo?: string`）**：同一原子事务内支持重命名或移动文件（`safe_path` 校验工作区边界并纳入快照回滚与租约锁），无需调 shell `mv` 触发高危命令审批。
  2. **`expectedHash` 改为可选 + 成功后直返 `newHash`**：
     * 未被并行子代理持有写租约时允许省略 `expectedHash`（纯 `startLine/endLine` 无 `oldText` 模式除外）；成功后逐文件返回 `newHash` 与 `appliedStrategy`，连续多轮改同一文件免重读。
  3. **三级渐进式代码块匹配（0 盲猜铁律）**：
     * 依次尝试：**Level 1（Exact LF）** → **Level 2（忽略行尾空白 Trim-End）** → **Level 3（相对缩进对齐 Relative-Indentation Rebasing，自动适配目标处基准缩进）**。未开启 `replaceAll`/`occurrence` 时，任何级别只要 `match_count != 1` 均拒绝写入。
  4. **原子编辑内联校验与失败自动回滚（`verify` + `rollbackOnFail`，对标 GemBridge）**：
     * `edit_files` / `write_file` 支持可选 `verify: { program, args?, cwd?, timeoutMs?, rollbackOnFail?: boolean }`（复用 `PolicyEngine` 权限校验与 `OutputFilterManager` 降噪）：
       * 校验通过（`exitCode === 0`）：**1 次工具调用直接完成“落盘 + 编译/单测通过”** 并更新 `testStatus = 'passed'`，砍掉整整 1 轮往返；
       * 校验失败且 `rollbackOnFail: true`：当场用内存 `before_bytes` **原子回滚磁盘文件**，将精简报错与 `currentHash` 一并返回，下一轮直接发修正补丁。
  5. **冲突单轮必自愈上下文**：触发 `PATCH_CONFLICT` / `FILE_CHANGED` 时，`build_nearest_snippet_hint` 直接附带**目标锚点上下 30 行带行号真实源码 + 最新 `currentHash`**。

#### Task P1.3：同轮按序流水线执行与差异化错误熔断
* **涉及文件**：
  * `extension/src/agent/turn-gate.ts`
  * `extension/src/agent/loop.ts`（`executeToolBatchInner`、`FailureRepeatTracker`）
* **具体改造**：
  1. **化“同轮路径冲突报错”为“按序串行流水线”**：无依赖纯只读调用继续 `Promise.all` 并发执行；同批含路径先后依赖的调用（如 `[edit_files(A), read_files(A)]` 或 `[edit_files(A), run_command(test)]`）自动排入串行队列按序执行，前置写操作失败时后续依赖命令自动标记 `SKIPPED_DUE_TO_PRIOR_FAILURE` 跳过。
  2. **智能错误熔断**：`FailureRepeatTracker` 计算失败签名时纳入参数摘要，对带新参数尝试自愈的 `PATCH_CONFLICT` / `FILE_CHANGED` 容忍阈值从 `2` 放宽至 `3`。

### Phase P2：网页上下文瘦身、按需投影、流式预取与双模扩展

#### Task P2.1：单轮回传软预算收紧与按需上下文投影（吸收 GemBridge + WebCodex）
* **涉及文件**：
  * `extension/src/protocol/schemas.ts`
  * `extension/src/protocol/encoder.ts`
  * `host/src/output_filter/mod.rs`
* **具体改造**：
  1. 将常规单轮回传软预算调优为 **Gemini Web `64 KiB` / AI Studio `128 KiB`**（保留硬上限给显式单文件大读取）；`run_command` / `verify` 在 `exitCode === 0` 且输出 `>4 KiB` 时强折叠通过刷屏，全文落盘 `.gcb/logs/`。
  2. 吸收 WebCodex“上下文也是预算”理念：首轮 `AGENTS.md` 若超过 `6 KiB` 仅注入章节标题索引与前 `6 KiB`，其余按需 `read_files` 拉取。

#### Task P2.2：流式只读工具投机预取（Speculative Read Pre-fetching）
* **涉及文件**：
  * `extension/src/protocol/streaming-filter.ts`
  * `extension/src/agent/loop.ts`
* **具体改造**：
  * 在 `turn_streaming` 阶段通过 `extractStreamingGcbPreview` 识别已完整闭合且三元组匹配的纯只读调用（`read_files` / `search` / `list_files`），提前发起只读 RPC 写入 `15s` 短期 `PrefetchCache`，`turn_completed` 触发时零延迟命中回填。

#### Task P2.3：长会话退化监测与一键/自动 Checkpoint Handoff（对标 Pi / OpenCode Compaction）
* **涉及文件**：
  * `extension/src/agent/loop.ts`
  * `extension/entrypoints/workbench/ui.ts`
* **具体改造**：
  * 追踪每轮 `WAIT_AI` 首字延迟（TTFT）与累计注入网页字节数：超过 `15` 轮或累计负载 `>450 KiB` 且网页响应变慢时，提示一键携带结构化检查点摘要（任务目标 + 已改文件与 hash + 测试状态 + 待办）切入同平台新对话轻装续跑。

#### Task P2.4（可选远期演进）：`gcb-host` 可选本地 `/mcp` 双模传输端点
* **设计定位**：
  * 在 `gcb-host` 中按需提供默认关闭的本地 Loopback Streamable HTTP `/mcp` 端点：既保留扩展 Native Messaging 免隧道零暴露默认体验，又允许有 Tailscale / 本地 CLI（Claude Code / Cursor / Codex）的用户直接复用同一套带有 FFF 级常驻索引、内联校验与快照内核的 Rust `gcb-host`。

## 四、验证矩阵与验收标准

| 验证项 | 执行命令 / 方法 | 通过标准 |
| :--- | :--- | :--- |
| **Rust Host 单元与基准测试** | `cd host && cargo test` | `bootstrap` 快照 `<120ms`；常驻内存文件索引热查询 `<2ms`；`Aho-Corasick` 多词批搜、定义行/Git 活跃文件置顶排序、Smart-Case 与 0 结果驼峰/下划线/模糊回退、`outlineOnly`、`edit_files` 三级缩进容错 + `renameTo`/`replaceAll`/行替换 + `verify` 自动回滚 100% 覆盖通过 |
| **Extension 类型检查与全量单测** | `cd extension && npx tsc --noEmit && npx vitest run` | 0 类型错误；Adapter `40ms/50ms` 极速判停、`run_command` 超 `25s` 自动注册 `JobReactor` 后台完成通知、轻量帧尾编码、同轮依赖串行流水线测试全部通过 |
| **端到端典型任务基准实测** | 选取真实单/双文件修改任务在 Gemini Web / AI Studio 实测对比 | **首轮直达目标代码定义**（零 `project_info` 空转、零拼写空回退浪费）；大段替换免吐百行 `oldText`；改完即内联 `verify` 通过，**总轮数从 6～8 轮降至 2～3 轮**；轮间交接延迟 **`<300ms`** |

## 五、推荐落地顺序

1. **第一步（立即启动）**：**Phase P0（P0.1 首轮快照 + P0.2 极速判停 + P0.3 `run_command` 无缝转后台闭环 + P0.4 极简提示词与轻量帧尾）** —— 改动小、见效猛，一举消灭冷启动、轮间傻等和慢命令断链。
2. **第二步**：**Phase P1（P1.1 FFF 级原生常驻极速检索与大纲 + P1.2 全功能低摩擦 `edit_files` 与内联 `verify` + P1.3 同轮顺序流水线）** —— 让检索与编辑两大最高频原语在速度和准度上全面超越主流 Agent。
3. **第三步**：**Phase P2（P2.1～P2.3，按需演进 P2.4）** —— 解决超长会话后期衰减与多生态打通。
