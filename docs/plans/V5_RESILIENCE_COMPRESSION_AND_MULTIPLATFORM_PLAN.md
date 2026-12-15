# V5 终端输出降噪（RTK）、AI Studio 双平台热备与协议漂移深度自愈设计计划

* **状态**：正式定稿基线（紧随 [`docs/plans/V4_MCP_INTEGRATION_PLAN.md`](./V4_MCP_INTEGRATION_PLAN.md) 完成提交后立即推进实施）
* **日期**：2026-12-08
* **关联架构决策**：`ADR-11`（多层终端输出无损/有损降噪管道、多 Web 模型平台抽象与热备切换、有预算约束的协议漂移自愈）
* **深度对标源码基线**：
  * [`andrewngcanton-gif/MCP-SuperAssistant-G`](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G)（重点拆解 `rtkInstructions.ts`、`RTK_GUIDE.md`、`aistudio.adapter.ts`、`aistudio-apps.ts`、`aistudioTurnGate.ts`、`geminiShorthandRecovery.ts`、`geminiRecoveryBudget.ts`、`geminiRecoveryAuthority.ts`）
  * [`rtk-ai/rtk`（Rust Token Killer）](https://github.com/rtk-ai/rtk) 命令行输出压缩生态

## 一、背景与三大核心短板复盘

在 V1～V4 构建起「三栏工作台 + Rust `gcb-host` + V3 并行子代理 + V4 本地/云端双通道 MCP」之后，对照社区高频长会话实战检验过的 `MCP-SuperAssistant-G`（v0.2.5～v0.2.8），我们还需要补齐以下**决定极端场景稳定性与长会话寿命的三大关键能力**：

1. **缺少高噪声终端输出的智能压缩治理（无 RTK / 语义降噪管道）**：
   * 大型仓库跑 `cargo test`、`vitest`、`tsc`、`mvn test` 或大范围 `git diff` 时，动辄吐出几万 Token 的通过用例刷屏、进度条控制符与重复堆栈。目前我们仅靠 `encoder.ts` 做 `48 KiB` 粗暴头尾截断，既浪费网页模型宝贵的有效注意力，又可能把夹在中间的真正报错行裁掉。
2. **平台单点绑定（仅支持 Gemini Web，缺少 Google AI Studio 热备兜底）**：
   * 网页端 AI 存在三大客观常态：**账号阶段性限流（Quota / Rate Limit）**、**前端 DOM 突击改版**、**特定时段模型降智**。`MCP-SuperAssistant-G` 同时深度支持 **Gemini Web** 与 **Google AI Studio（`aistudio.google.com`，含标准 Prompt Chat 与 Build/Apps 模式）**，遇到 Gemini 网页限流可立即切去 AI Studio 免费/API 额度继续推进同一本地任务，而 GCB 目前还没有第二推理通道。
3. **长会话对抗模型“协议漂移（Protocol Drift）”的柔性自愈沉淀尚浅**：
   * 在 15+ 轮长对话或上下文接近高位后，Gemini 容易出现典型怪癖：突然忘掉 ```` ```gcb ```` 围栏标签（写成 ```` ```json ```` 甚至无围栏裸 JSON）、模仿训练语料吐出 `{"tool": "...", "args": {...}}` 简写格式、漏回显 `session/request/round` 三元组，或在参数报错后陷入死循环。目前 GCB 遇到协议格式偏差会直接 `PAUSED` 停机等待人工点按钮，缺少**安全、防伪造、带严格预算上限（绝不无限自聊）**的自动纠偏闭环。

## 二、支柱一：双引擎高噪声终端输出降噪管道（Rust 原生智能压缩 + 本机 RTK 无缝联动）

我们不仅要支持 `MCP-SuperAssistant-G` 的 `rtk` 生态，还要利用我们**自带 Rust `gcb-host` 的独特优势**，做到**“没装 `rtk` 开箱即省 60%～85% Token，装了 `rtk` 自动双剑合璧省到 90%+，且完整原始日志 100% 本地落盘随时可查”**！

### 1. 第一层：`gcb-host` 零依赖内置语义降噪器（`host/src/output_filter/`，开箱即用）

无需用户安装任何第三方工具，Rust `gcb-host` 在 `run_command` / `start_job` / `poll_job` 返回输出前，先执行确定性的无损+语义降噪流水线：

1. **终端控制符与进度条剥离（Zero-Loss Hygiene）**：
   * 剥离所有 ANSI 颜色转义序列、光标覆写（`\r` 刷新的 npm/cargo/maven 下载进度条、spinner 动画帧），只保留每次覆写的最终行。
2. **高频构建/测试框架结构化折叠（Semantic Test/Build Compactor）**：
   * 自动识别 `cargo test/check`、`vitest/jest`、`tsc`、`pytest`、`mvn/gradle`、`flutter test` 输出模式：
     * **全部通过的测试套件**：将成百上千行 `✓ test_xxx (2ms)` / `test ... ok` 折叠为单行统计摘要（如 `[GCB Compacted: 142 passed test lines omitted; 0 failed]`），**100% 保留最终统计行（如 `Tests 35 passed (35)`）**，防止出现 `-G` 版里模型因看不到具体通过数而重跑一遍原命令的问题！
     * **存在报错的构建/测试**：优先全量保留所有 `error[E...]`、`FAIL`、断言差异（Expected vs Actual）及失败堆栈上下文，仅折叠无关的 `PASS` 文件列表与重复的编译警告（相同 warning 聚合计数）。
3. **全文落盘兜底（Lossless Spill-to-Disk，绝不丢细节）**：
   * 只要触发过任何折叠或截断，`gcb-host` 自动把 **100% 原始未删减 `stdout/stderr`** 写入工作区受管缓存 `.gcb/logs/cmd-<operationId>.log`，并在返回结果末尾附带一行元数据：
     `[Full raw output (1,842 lines, 94 KiB) saved to .gcb/logs/cmd-xxx.log — use read_files/search on it if exact line details are needed]`
   * 同时，工作台右侧「终端与调用」面板始终展示本地完整输出，人类开发者排障不受任何影响！

### 2. 第二层：本机 `rtk`（Rust Token Killer）自动探测与安全重写引擎

吸收 `MCP-SuperAssistant-G` 在 `RTK_GUIDE.md` 与 `rtkInstructions.ts` 中踩过的所有跨平台坑点，但做得更彻底——**不仅靠 Prompt 叮嘱模型，更可在 `gcb-host` 执行层确定性重写**：

1. **自动探测与一键开启**：
   * `gcb-host` 启动及 `health` 检查时自动探测本机 `PATH` / `%USERPROFILE%\.local\bin` / `/opt/homebrew/bin`（解决 macOS GUI 不读 `.zshrc` 的痛点）是否存在 `rtk` 可执行文件及版本号，在工作台显示 **「RTK 输出压缩：已就绪 (v0.49+) [开关]」**，并自动与本机 Claude Code / Codex CLI 共用默认 `history.db`（支持 `rtk gain` 统一看省流统计）。
2. **严格的白名单与禁区护栏（吸收 `-G` 血泪经验）**：
   * **允许透明加速的只读/测试命令**：`git status/diff/log`、`rg`、`tsc`、`pytest`、`cargo test/check`、`vitest/jest` 等高噪声人类可读输出。
   * **绝对禁止套用 `rtk` 的红线（硬编码在 Rust 拦截器中，绝不误伤）**：
     * 任何包含文件写入、重定向（`>` / `>>`）、管道（`|`）、heredoc（`<<`）、`python -c` / `node -e` 的命令；
     * 带有 `--json`、`--porcelain`、`--format` 等机器结构化解析标志的命令；
     * **Windows 平台特定避坑**：自动禁用 `rtk tree`（防撞车 `System32\tree.com`）、Windows 下的 `rtk ls` 与 `rtk grep`（统一引导使用内置 `search` / `list_files` 或纯 Rust `rtk find` / `rtk rg`）；
     * 自动过滤 `stderr` 中无害的 `[rtk] /!\ No hook installed` 提示行，避免干扰模型判断（无需用户执行 `rtk init -g` 污染全局终端）。

## 三、支柱二：双平台推理底座——无缝接入 Google AI Studio（热备兜底与跨平台切流）

为了彻底打破 Gemini 网页版单点绑定，我们将现有的 `PlatformAdapter` 接口真正扩展为**多平台热插拔架构**，首期正式将 **Google AI Studio (`https://aistudio.google.com/*`)** 纳为与 Gemini Web 平级的一等公民推理后端！

### 1. 为什么首选 Google AI Studio 作为第一热备平台？

* **同账号生态、独立免费/高阶额度池**：当 `gemini.google.com` 网页版触发对话频率限制或临时降智时，`aistudio.google.com` 往往拥有独立的免费测试额度、可选满血模型版本、可调 Temperature 与高达 1M～2M Token 的原生超长上下文窗口！
* **最小权限原则延续（ADR-02）**：仅需在 `manifest.json` 精确增加 `https://aistudio.google.com/*`（依然坚决不碰 `<all_urls>`）。

### 2. 深度吸收 `MCP-SuperAssistant-G` 的 `AIStudioAdapter` 与 `aistudioTurnGate` 核心经验

我们在阅读 `-G` 版的 `aistudio.adapter.ts`、`aistudio-apps.ts` 和 `aistudioTurnGate.ts`（共 13 万字实战代码）后，重点把以下 **4 个 AI Studio 专属大坑** 直接在架构层填平：

1. **双路由形态全覆盖（标准 Prompt Chat + Build/Apps 模式）**：
   * 标准对话路由（`/prompts/<id>`、`/app/prompts/...`）：精准定位 `ms-prompt-box` / `.prompt-box-container textarea.textarea` 与 `ms-run-button button`（兼容 `Ctrl+Enter` / `Cmd+Enter` 提交机制）。
   * Build / Apps 路由（`/app/apps`、`/apps/<id>`）：精准定位 `ms-code-assistant-chat` / `ms-applet-generator-form` 输入框，**显式排除右侧 `.monaco-editor` 代码编辑器节点**，防止把工具结果误填进代码编辑区！
2. **虚拟滚动历史重挂载门禁（Virtualized Scroll Provenance Gate）**：
   * AI Studio 的聊天列表采用**虚拟滚动（Virtual Scroll）**——用户上下滚动页面或 SPA 切路由时，旧的 `ms-chat-turn` / `ms-prompt-chunk` DOM 节点会被销毁并重新挂载！
   * 我们的 `DomAIStudioAdapter` 将严格实施**正向因果溯源（Positive Turn Provenance）**：仅当「存在扩展主动发出的 `send()` 周期 → 观测到紧随其后的新增 `user` turn → 紧接其后挂载的最后一个 `model` turn 稳定且 `Run/Stop` 按钮恢复空闲」时才触发 `turn_completed`，**任何页面重载、滚动重绘、切换旧记录绝不误触发工具重放**。
3. **共享新建页路由隔离（`NEW_CHAT_ROUTES` 防串台）**：
   * AI Studio 的 `/prompts/new_chat` 等空白路由会被多个无关新对话复用，且首轮发送后 URL 会异步升级为 `/prompts/<realId>`（同时支持多账号前缀 `/u/0/`、`/u/1/` 归一化）。适配器内置首轮路由升级平滑重绑与跨会话强隔离。
4. **子代理跨平台混跑与一键热切换（Live Platform Failover）**：
   * **顶栏通道选择器**：工作台顶栏通道胶囊升级为 **`[推理通道：Gemini Web ▾ | Google AI Studio]`**。
   * **限流一键无损热切**：当 Gemini Web 触发 `PLATFORM_BLOCKED`（额度用完 / 验证码 / 频繁报错）时，暂停卡片直接提供 **「一键切换至 Google AI Studio 续跑当前任务 →」** 按钮：自动调用 `/compact` 生成包含已改文件、测试状态与最近上下文的高密度交接包，在后台或前台 AI Studio 标签页一键拉起新会话无缝接着干，本地 `gcb-host` 的工作区授权、文件快照与后台运行中的 `start_job` **完全不断线保留**！
   * **子代理池支持指定平台**：`GeminiTabPool` 升级为通用 `WebModelTabPool`，当主通道选为 AI Studio 时，子代理同样可在后台 AI Studio `/prompts/new_chat` 标签页中并行跑任务。

## 四、支柱三：对抗长会话「协议漂移（Protocol Drift）」的柔性自愈闭环

针对模型在多轮对话后“突然不按 `GCB/1` 围栏格式说话”的顽疾，吸收 `MCP-SuperAssistant-G` 的 `geminiShorthandRecovery`、`geminiRecoveryBudget` 与 `geminiRecoveryAuthority` 思想，并在我们的状态机（`AgentRuntime`）内建立一套**“识别准、不盲跑、有预算、防伪造”**的四级柔性自愈体系：

### 1. 四类常见协议漂移的精准识别（绝不盲目执行未校验指令！）

在 `extension/src/protocol/drift-detector.ts` 中，当 `parseGcbMessage` 未找到标准 ```` ```gcb ```` 块或校验失败时，细分诊断漂移形态：

| 漂移类型 | 典型模型表现 | 处理策略（安全第一：绝不直接执行残缺/简写块产生副作用！） |
| :--- | :--- | :--- |
| **Type A：围栏标签漂移**<br>（Wrong Fence Tag） | 输出了结构完全合法、且 `v=1` + `session/request/round` 三元组 **100% 精确匹配当前轮** 的 GCB JSON，但外层围栏写成了 ```` ```json ```` 或 ```` ``` ```` | **零轮次损耗安全提取**：因为内层包含不可伪造的当轮 `session` + `request` + `round` 精确回显且不在引用块 `>` 内，可直接作为合法信封解析并在日志记录一次 `fence_tag_normalized`，省掉一次无谓的往返重试！ |
| **Type B：三元组漏写/旧轮号回显**<br>（Envelope Metadata Drift） | 输出了 ```` ```gcb ```` 块且工具名合法，但 `round` 写成了上一轮数字，或漏写了 `session` 字段 | **绝不直接执行**！归入可自愈协议偏差（`DRIFT_METADATA_MISMATCH`），触发预算受控的自动格式提醒。 |
| **Type C：裸 JSON / 简写工具调用**<br>（Shorthand Call Drift） | 模型退化回通用微调习惯，直接输出了 `{"tool": "read_files", "args": {...}}`、`{"name": "...", "arguments": {...}}` 或 Python `tool_code` 块调用已知工具 | **严禁直接执行**（对标 `-G` 的 `parseGeminiShorthand` 铁律，防止把模型举例说明误当真调用）！识别命中已知工具名后，标记为 `DRIFT_SHORTHAND_DETECTED`，触发预算内自动纠偏提示词。 |
| **Type D：未闭合截断围栏**<br>（Truncated Fence） | 输出超长导致 ```` ```gcb ```` 开了头没结尾就停止生成 | 识别为输出长度截断（`DRIFT_TRUNCATED_FENCE`），自动提示模型“上一条 `gcb` 代码块被截断，请拆分为更小的单步调用或减小 `write_file` 单次体积重新输出”。 |

### 2. 单失败链 1 次自愈预算（`DriftRecoveryBudget`，坚决杜绝死循环自聊）

照搬并强化 `-G` 版 `geminiRecoveryBudget.ts` 最精髓的预算阀门设计：

* **每条失败链最多自动补发 1 次纠偏提醒**：
  * 当任务处于 `autoSend: true`、网页输入框无用户未发送草稿（草稿保护优先！）、且当前自愈预算未耗尽（`budgetAvailable === true`）时，`AgentRuntime` 不立刻停机打断用户，而是**自动消耗预算并发送 1 条极简高命中纠偏指令**（精准指出刚才是简写、漏标签还是参数错，并附上当轮准确的 `v=1, session="...", request="...", round=N` 模板与必要工具单行提醒）。
* **预算何时才能重置？（严防“错 A → 提醒 → 错 B → 又提醒”无限循环）**：
  * **唯一重置条件**：只有当模型**真正成功跑通至少 1 次非元工具的实质性本地调用**（`noteRecoveryProgress()`），或者**人类用户主动发起了新任务 / 手动点击继续**（`noteNewUserAction()`）时，自愈预算才重新恢复为 `1`！
  * 如果自动补发 1 次提醒后，模型下一轮**依然**漂移或报错，预算已为 `0`，状态机立即稳稳切入 `PAUSED`，在工作台展示清晰的 **「检测到模型连续格式漂移 · 已暂停防死循环 — [一键发送完整协议重置] / [切换至 AI Studio 续跑]」** 卡片。
* **非全自动模式（`autoSend: false`）下的克制交互**：
  * 绝不偷偷自动发消息，而是在工作台流内直接亮出带诊断原因的一键修复卡（例如：`检测到模型输出了裸 JSON 简写 (read_files)，未按 GCB/1 协议封装 — [一键发送格式纠偏指令 →]`）。

### 3. 运行时内部可信溯源（In-Memory Trusted Authority）

* 借鉴 `-G` 版 `geminiRecoveryAuthority.ts` 的边界隔离思想：因为我们的核心状态机运行在 Chrome Extension Service Worker（`background.ts` -> `AgentRuntime`）独立隔离上下文中，天然与网页主世界（Page World）物理隔离；所有恢复触发点严格绑定扩展内部真实生成的 `turnSignature` 与 `ToolErrorMeta`（仅信任真实 JSON-RPC `-32602` / 本地 Schema 校验器 / 受控 Drift Detector 产出的结构化错误码，**绝不靠正则去扫文件正文或 `stdout` 文本决定是否自愈**，彻底杜绝被恶意代码注释里的伪造报错文字诱导 Prompt Injection）。

## 五、V5 分阶段实施路线图（3 个独立可验收 Phase）

在 V4 落地后，V5 按以下三个清晰模块推进：

### Phase 1：终端输出双层降噪管道（内置语义折叠 + 本机 RTK 集成）
* 在 `host/src/output_filter/` 实现 ANSI/进度条清洗器、主流构建测试（Cargo / Vitest / Jest / TSC / Pytest / Maven）语义折叠器与 `.gcb/logs/cmd-<opId>.log` 全文无损落盘机制。
* 在 `host/src/output_filter/rtk.rs` 实现本机 `rtk` 自动探测、安全命令白名单重写（硬性屏蔽写操作/管道/重定向/JSON标志/Windows `tree|ls|grep` 陷阱）与 `No hook installed` 噪音剥离。
* 工作台设置与状态栏增加「输出智能压缩 / RTK 联动」开关与省流比例标签。
* **验收标准**：`cargo test` 覆盖 1000 行模拟测试日志压缩率 > 80%、报错堆栈 0 丢失、全文落盘可被 `read_files` 精确回读、危险命令 100% 不被套用 `rtk`。

### Phase 2：协议漂移检测器与单失败链预算自愈（Protocol Drift Self-Healing）
* 实现 `extension/src/protocol/drift-detector.ts` 与 `extension/src/agent/recovery-budget.ts`。
* 覆盖 Type A（错围栏标签无损归一化）、Type B（元数据漏写/旧轮号）、Type C（裸 `{"tool","args"}` 简写拦截）、Type D（超长未闭合围栏拆步引导）。
* **验收标准**：Vitest 模拟多轮后模型吐裸 JSON 简写 → 自动消耗 1 次预算纠偏恢复成功 → 模拟连续 2 轮漂移 → 预算耗尽精准熔断 `PAUSED` 绝不死循环。

### Phase 3：Google AI Studio 双平台适配器与一键无损热备切流
* `extension/wxt.config.ts` 增加 `https://aistudio.google.com/*` 最小宿主权限与独立 Content Script 挂载。
* 实现 `DomAIStudioAdapter`（同时支持 `/prompts/*` Chat 路由与 `/apps/*` Build 路由，排除 `.monaco-editor`，内置虚拟滚动正向因果防重放门禁与 `/u/<n>/` 多账号路由归一化）。
* 工作台顶栏支持 **`Gemini Web` ⇄ `Google AI Studio`** 通道切换，以及遇到限流（`PLATFORM_BLOCKED`）时一键携带 `/compact` 上下文热切至 AI Studio 续跑（含子代理后台标签池跨平台支持）。
* **验收标准**：Playwright E2E 完整验证 AI Studio 虚拟滚动历史不重放、Monaco 编辑器不误填，以及从 Gemini 限流状态一键热切至 AI Studio 接力完成任务。
