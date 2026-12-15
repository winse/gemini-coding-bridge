# Gemini Coding Bridge V2 深度调研与架构重构计划

> **目标**：将 Gemini 网页端退居后台作为「模型推理与会话总线」，把扩展升级为对标 **Claude Code / OpenAI Codex Desktop / OpenCode / Cursor Agent / Google Antigravity** 的专业、耐用、可长期日用的主对话工作台（`workbench.html`），并重构 **“先干到死、又能知进退”** 的工业级 Agent Loop。

---

## 一、开源与主流 AI Coding 工作台源码级核心机制拆解

### 1. 对话工作台（UI/UX & 耐用工程细节）

| 能力维度 | 业界标杆实现 | 为什么决定“专不专业、耐不耐用” | 我们的 V2 落地设计 |
| :--- | :--- | :--- | :--- |
| **消息数据模型 (`Message -> Part[]`)** | **OpenCode** (`message-v2.ts`)、`codex-rs` (`Turn -> Item[]`) | 不能把一轮对话存成一根死字符串；必须拆分为 `text`、`reasoning`、`tool (pending/running/ok/error)`、`approval`、`patch`、`walkthrough` 等强类型 Part，才能独立流式更新、折叠、回滚与重放。 | 在 IndexedDB 中将 `TaskCheckpoint` 升级为 `SessionThread` + `TurnMessage` + `MessagePart[]`（单条消息独立落盘，支持 100+ 轮长会话不卡顿）。 |
| **工具链折叠（Chain Fold）** | **Claude Code**（链式折叠）+ **OpenCode** | 连续 5 次 `read_files` / `search` 如果全展开会把聊天冲得稀碎；必须自动折叠成一行摘要（如 `▸ 已检索 5 项 · 读取 3 个文件 · 140ms`），运行中保持最后一步可见，**审批卡永不折叠**。 | 实现两级折叠：连续只读工具合并为 `ToolChainGroup`；写文件与命令卡片常驻 `+N -M` 与 `exitCode` 徽章；点击任一卡片直接联动右侧检查器。 |
| **智能吸底滚动（Smart Sticky Scroll）** | Cursor / Codex Desktop / Claude Code | 最烦人的耐用性 Bug：用户往上翻看旧输出时，后台流式刷新强行把滚动条拽回底部。 | 监听滚动容器距底阈值（`< 48px`）：在底部时自动跟随流式输出；用户上滑即锁定阅读位置并浮出 **`↓ 回到底部（有新输出）`** 胶囊。 |
| **专业 Composer 交互** | Cursor / Claude Code / OpenCode | 中文输入法（IME）选词按回车误发送、长文本切会话草稿丢失、运行中想补充一句却只能点停止重来。 | 严格校验 `e.isComposing` 防 IME 误触发；`Enter` 发送 / `Shift+Enter` 换行；按 `sessionId` 持久化输入草稿；支持 `@` 模糊搜索工作区文件、`/` 斜杠指令（`/plan`, `/compact`, `/undo`, `/review`, `/clear`）以及运行中 **Steer / Queue（插队/排队）**。 |
| **结构化交付物（Artifacts）与 Review 栏** | **Google Antigravity**（Plan / Task / Walkthrough）+ **Codex Desktop**（右栏 Review Pane） | 用户不想盯几十条底层日志，而是要看里程碑：开始前看计划、修改时审 Diff、完成后看 Walkthrough 总结。 | 右栏提供可收起的 3 标签工作区：**`变更 Diff`**（按文件树审阅 + 单轮 Checkpoint 回滚）、**`终端与活动`**（分离 `stdout/stderr` 与退出码）、**`计划与清单`**（实时勾选进度 + 最终 Walkthrough）。 |

### 2. Agent Loop 核心引擎（“先干到死”与“知进退”）

调研 **Pi Agent (`agent-loop.ts`)**、**OpenCode (`session/prompt.ts` + `processor.ts`)**、**OpenAI Codex (`codex-rs/core/src/session/turn.rs`)** 与 **Claude Code (`query.ts`)** 后，顶级 Coding Agent 的主循环都呈现 **“双层循环 + 五层保护”** 结构：

```text
外层循环（Follow-up & Steering Queue）:
  等待用户任务 / 排队指令 / 人工审批放行
  └─► 内层循环（Autonomous Execution Loop — “干到死”）:
        1. 上下文治理（Tool Output Pruning + 超长会话交接 Compaction）
        2. 调用 Gemini 流式输出（正文实时进主对话流，gcb 围栏静默解析）
        3. 权限门禁（只读放行 / Edit 预览审批 / Agent 白名单放行 / 高危硬拦截）
        4. 工具执行（只读并发 + 写入/命令串行 + 写前自动文件快照）
        5. 自愈与门禁判定：
           - 若工具报错（哈希过期 / oldText 未命中 / 编译失败）→ 结构化反馈给 AI 自愈重试，不轻言暂停
           - 若 AI 宣称 `done`，但存在未重测修改或上次测试失败 → **自动驳回 `done`**，强迫验证通过再交卷
           - 若命中「知进退」熔断条件 → 精准暂停并给出结构化决策卡请用户介入
        6. 注入运行中用户 Steer 纠偏消息 → 自动进入下一轮
```

---

## 二、“先干到死”：让任务真正闭环落地的 5 项硬核机制

1. **只读与已批结果默认自动续轮（自治引擎）**
   - 现状痛点：`autoSend: false` 时每读一次文件都要人手动点发送，根本跑不动长任务。
   - V2 改进：区分 **「安全自动续轮（默认开启）」** 与 **「逐步确认（教学/严格审查模式）」**。在默认模式下：只读工具（`read_files` / `search` / `list_files` / `project_info`）结果、以及用户刚刚点击过「允许一次」的写文件/命令结果，**执行完毕后自动回传 Gemini 开启下一轮**，真正做到“派完活就能连续干下去”，同时仍然牢牢守住“写文件与高危命令前必须经你批准”的安全底线。
2. **验证驱动完工门禁（Verification Gate，借鉴 Claude Code Stop Hook）**
   - 当 AI 发出 `type: "done"` 时，Runtime 不会盲信：
     - 若本会话有落盘文件修改（`modifiedFiles.length > 0`），且 Host 权威测试状态为 `pending_retest` 或 `failed`（在用户开启「要求验证通过再完工」策略时，最多自动驳回 2 次）：自动向 AI 回注系统指令：`检测到你修改了 X 个文件但尚未通过构建/测试验证，请先运行验证命令确认通过后再结束`。
     - 彻底杜绝 AI “改完代码不跑测试直接宣布大功告成”的敷衍行为。
3. **工具报错结构化自愈（Self-Healing Retry）**
   - `edit_files` 发生 `HASH_MISMATCH` 或 `oldText` 匹配失败时，Host 在错误返回中直接附带目标文件的**最新 SHA-256 与冲突片段周边行号**，让 AI 下一轮直接精准修正补丁，而不是把报错甩给用户。
   - `run_command` 返回非零 `exitCode` 属于正常研发循环（红→改→绿），绝不视为工具故障暂停，自动把脱敏后的末尾关键 `stderr/stdout` 回传给 AI 持续修复。
4. **双层长程上下文治理（Tool Output Pruning + 跨会话 Compaction 续航）**
   - **层 1 · 工具输出裁剪**：单次工具回传给 Gemini 的文本严格做头尾保留截断（保留关键报错堆栈与文件行号，完整原文留在本地 IndexedDB 与 Host 日志供右侧检查器查阅），防止 3 轮就把上下文撑爆。
   - **层 2 · 跨会话自动交接（Session Compaction / Handoff）**：因为底层是 Gemini 网页端，单会话跑超过 25–35 轮后容易出现上下文变慢或遗忘指令。工作台提供 **`/compact` 与自动超长提醒**：让当前会话生成一份紧凑的结构化交接单（目标、已改文件清单、已验证项、当前卡点、下一步），一键在新的 Gemini 网页会话无缝续跑，实现“无限轮次干到死”。
5. **运行中随时纠偏（Mid-Flight Steering，借鉴 Pi Agent & Claude Code）**
   - 任务跑着跑着你发现 AI 思路偏了，不需要点「停止」清空重来：直接在底部输入框打字回车，系统会把你的纠偏消息标记为 **`待注入纠偏`**，在当前工具执行完毕回传结果给 Gemini 时一并置顶附带，AI 立刻顺着你的新指示改道。

---

## 三、“知进退”：精准识别何时停手请求用户介入的 5 条红线

真正好用的 Agent 既不能“动不动就停”，也不能“撞南墙撞死也不停”。我们定义 5 类清晰可量化的熔断与升级条件：

| 熔断类别 | 精准触发条件（代码可量化） | 停止后向用户展示的决策卡 |
| :--- | :--- | :--- |
| **1. 死循环检测（Doom Loop，借鉴 OpenCode）** | 连续 **3 次** 发出完全相同的 `(toolName, argsHash)`；或连续 **3 轮** 修改同一文件却触发**完全相同的编译/测试错误签名**。 | 亮琥珀色 **「疑似陷入死循环」** 卡：列出 AI 已反复尝试的 3 次操作与同一个卡死报错，提供 **`给 AI 新提示继续`** / **`回滚到修改前`** / **`切换新会话交接`** 三个按钮。 |
| **2. 无进展预算耗尽（No-Progress Thrashing）** | 连续 **6 轮** 全是只读探索或报错，既没有产生有效文件变更，也没有推进任务清单。 | 提示 **「连续 6 轮无实质进展」**，展示已读取的文件列表，引导用户用 `@文件` 直接指路或收窄需求范围。 |
| **3. 需求歧义 / 外部阻塞（结构化 `ask`）** | 提示词明确要求：遇到架构选型分歧、缺少环境变量/凭据、第三方服务不可达时，**禁止猜测硬改**，必须发出 `type: "ask"`（支持附带 2–4 个推荐选项）。 | 在对话流底部渲染 **「AI 请求决策」** 卡片：用户点一个选项按钮或输入一句回复即可秒速继续，无需切去 Gemini 原生页。 |
| **4. 高危与不可逆操作红线** | 命中删除多文件、修改 `.env`/密钥、`git push --force`、数据库破坏性命令、工作区外路径、或网络下载执行脚本。 | **永不自动放行**：渲染高对比度安全审批卡，强制展示完整命令/Diff 与风险项，等待用户明确点击 `允许一次` 或 `拒绝`。 |
| **5. 通道与平台异常（网页断开 / 限流 / 断线未知副作用）** | Gemini 网页触发频率限制（`PLATFORM_BLOCKED`）、标签页被关闭/休眠、或本地 Host 断线出现 `UNKNOWN_OUTCOME`。 | 立即冻结自动续轮，保留现场检查点与精确诊断原因，提供一键恢复通道或核对本地文件差异入口。 |

---

## 四、技术架构与核心难点落地方案

1. **流式搬运与 `gcb` 围栏实时剥离**
   - `DomGeminiAdapter` 新增 120ms 节流 `turn_streaming` 事件；
   - 新增 `StreamingFenceFilter` 状态机：将 Gemini 流式文本实时切分为 `visibleProse`（直接送入主工作台做打字机 Markdown 渲染）和 `hiddenGcbFence`（一旦识别到 ```` ```gcb ```` 开头即隐藏原文，界面显示轻量脉冲胶囊 `正在生成工具调用指令...`）。
2. **后台标签页防休眠保活**
   - Content Script 使用不受后台降频影响的 `MutationObserver`；Background Service Worker 维护长连接心跳；提供一键 **「并排双窗工作模式」**（左窄窗保活 Gemini 通道，右主窗全屏运行 `workbench.html`）。
3. **Rust Host 文件级 Checkpoint 快照（借鉴 Cursor）**
   - `gcb-host` 在 `edit_files` / `write_file` 原子替换前自动将原文件内容备份至 `%LOCALAPPDATA%\GeminiCodingBridge\snapshots\<sessionId>\r<round>\`；
   - 新增 `workspace.list_checkpoints` 与 `workspace.restore_checkpoint` RPC，支持在主对话流任意一轮一键无损回滚。
4. **零 `innerHTML` 的安全 Markdown 与代码渲染器**
   - 基于轻量词法解析 + 纯原生 DOM（`createElement` + `textContent`），支持标题、列表、表格、行内代码、代码块一键复制与红绿 Diff 高亮，严格杜绝任何 XSS 风险且整包轻量。

---

## 五、分阶段实施与实机验收路线图

- **Milestone 1 · 双层 Agent Loop 与“干到死/知进退”内核（约 1 批交付）**
  - 升级 `TaskCheckpoint` 为 `SessionThread` + `MessagePart[]` 结构；
  - 落地：验证驱动完工门禁（拒绝未验证 `done`）、工具报错结构化自愈、Doom-Loop 死循环检测、无进展熔断、运行中 Steer/Queue 消息注入、安全自动续轮档位；
  - 补齐 `DomGeminiAdapter` 的 `turn_streaming` 与 `StreamingFenceFilter`。
- **Milestone 2 · 专业三栏主工作台 `workbench.html`（核心视觉与交互交付）**
  - 搭建左中右三栏专业暗色工作台（可收起左右栏）；
  - 实现安全 Markdown 流式渲染、智能吸底滚动（Smart Sticky Scroll）、两级工具链折叠（Chain Fold）、内联审批/决策/Walkthrough 卡片；
  - 实现专业 Composer（IME 防误触、草稿持久化、`@` 文件模糊补全、`/` 斜杠指令、模式切换、Gemini 通道状态胶囊）；
  - Side Panel 精简为轻伴随入口（一键打开主工作台）。
- **Milestone 3 · Rust Host 文件快照回滚 + 跨会话 Compaction 续航**
  - Rust `gcb-host` 新增写入前快照与 `workspace.restore_checkpoint` RPC + Cargo 集成测试；
  - 工作台右栏接入文件树 Diff Review、单轮一键回滚按钮与 `/compact` 跨会话无损交接。
- **Milestone 4 · 真实 Chromium + 真实 `gcb-host` 全链路实机验收**
  - 在真实 Chromium 加载打包扩展 + 真实 Rust Host 下，验证真实多轮自治闭环、Doom-Loop 熔断、单轮回滚与宽屏三栏视觉效果，输出实机截图并同步更新 `docs/` 与推送 GitHub。
