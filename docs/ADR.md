# Architecture Decision Records (ADR)

本文档提炼并固化 `docs/SPEC.md` 第 02 节与第 03～12 节中的核心架构决策，作为代码实现与模块演进的约束基线。

## ADR-01：新建轻量专用扩展，而非复用通用 MCP 客户端底座

- **状态**：已采纳（2026-12-07）
- **背景**：MCP-SuperAssistant-G + WebCodex 验证了网页会话驱动本地工具的可行性，但存在服务配置繁琐、工具过程卡片过多、多平台历史包袱重等问题。
- **决策**：从零构建面向 Gemini Web 单平台的轻量扩展，吸收输出完成检测、轮次去重、慢工具等待、批次合并、SPA 会话切换与输入框草稿保护等设计经验，不继承通用 MCP 发现与复杂卡片 UI。
- **影响**：代码体积小、职责清晰、默认界面低打扰；后续如需兼容外部生态可在 v0.4 独立增加适配层。

## ADR-02：Chrome Manifest V3 + WXT + TypeScript (Strict)

- **状态**：已采纳（2026-12-07；V5 按 ADR-11 扩充 `aistudio.google.com`，V11 按 ADR-12 升级为编译期三模式按需权限裁剪）
- **决策**：扩展端使用 WXT 构建 Manifest V3 工程，开启 TypeScript `strict` 模式，运行时使用 Zod 校验跨边界消息与工具契约（内容脚本 `page.js` 零 Zod 依赖保持极简体积）。
- **权限约束**：仅申请 `nativeMessaging`、`storage`、`sidePanel` 与当前编译模式明确列举的官方模型网页域名（`google`：`gemini.google.com/*` + `aistudio.google.com/*`；`chatgpt`：`chatgpt.com/*`；`all`：三者合并），严禁申请 `<all_urls>`、`optional_host_permissions`、`scripting`、`cookies`、`debugger` 或暴露外部网页消息桥接。

## ADR-03：原生 Side Panel + 原生 HTML/CSS/DOM API

- **状态**：已采纳（2026-12-07）
- **决策**：扩展界面使用原生 HTML/CSS 与原生 DOM API 实现，不引入 React、Monaco 或重量级状态库。所有来自网页、模型或文件/命令的输出统一使用 `textContent` 渲染，杜绝 XSS 注入与远程脚本加载。

## ADR-04：Rust 原生本地 Host

- **状态**：已采纳（2026-12-07）
- **决策**：本地守护端采用 Rust 编写单一可执行文件（`gcb-host` / `host.exe`），统一承载工作区目录授权、安全路径解析、文件读写编辑、受限正则搜索、进程管理、操作审计日志（Journal）与敏感信息过滤。
- **跨平台设计**：核心协议、文件系统、状态日志与任务管理在全平台可编译测试；针对 Windows 11 提供原生文件夹选择器、注册表 HKCU 集成与 Windows Job Object 子进程树回收，同时在 Unix/Linux CI 环境中提供等效进程组清理以便自动化回归验证。

## ADR-05：Chrome Native Messaging + 有界自定义 JSON-RPC

- **状态**：已采纳（2026-12-07；V7/v0.2.6 单帧上限扩展至 `768 KiB`，V8 按 ADR-13 新增受随机 Bearer Token 保护的 `127.0.0.1` 按需 Loopback `/mcp` 端点供外部 IDE 接入）
- **决策**：扩展与本地 Host 之间始终通过 Chrome `connectNative` 建立长连接，采用 32 位本机小端长度前缀 + UTF-8 JSON 帧双向多路复用通信（`RpcResponse` + `HostCommandFrame`），不开任何公网端口，无需自签证书或第三方代理服务。
- **边界约束**：双向单帧严格限制为 `768 KiB`（早期 v0.1 基线为 `256 KiB`），校验 UTF-8 合法性、JSON 嵌套深度（上限 32 层）与协议版本号 `v: 1`；`stdout` 专用于 RPC 帧输出，日志统一写入本地文件或 `stderr`。

## ADR-06：Windows 优先受控命令执行模型

- **状态**：已采纳（2026-12-07）
- **决策**：命令工具优先采用 `program + args` 数组模式直接调用系统工具链（`git`、`mvn.cmd`、`flutter.bat`、`npm.cmd` 等），避免拼接 Shell 字符串；脚本模式显式声明 `powershell`（`pwsh` 优先，回退 `powershell.exe`）或 `cmd`，原文预览并强制逐次审批。

## ADR-07：v0.1 不引入 Wasm 或 MCP SDK，应用层采用 GCB/1 围栏协议

- **状态**：已采纳（2026-12-07）
- **决策**：v0.1 直接通过原生进程执行真实构建测试，不引入 Wasm 沙箱或 MCP SDK。AI 交互协议定义为独立完整的 ```gcb 围栏代码块（`GCB/1`），强制回显 `session`、`request`、`round` 三元组，由 Host 作为权限、文件变更与命令退出码的唯一权威记录源。

## ADR-08：V2 架构演进——主从界面反转（以 `workbench.html` 主对话工作台为主）与双层自治 Agent Loop

- **状态**：已采纳并实现（2026-12-07，详见 `docs/plans/V2_WORKBENCH_AND_AGENT_LOOP_PLAN.md`）
- **背景**：在 v0.1 实机验证中，若以 Gemini 原生网页作为主聊天窗口，底层 `gcb` 协议信封与工具 JSON 会大段暴露在对话记录中造成严重干扰，且 380px 侧边栏难以承载专业的代码审阅、流式折叠工具链与多轮会话管理。
- **决策**：
  1. **主从反转**：Gemini 网页端退居后台作为「模型推理与登录态通道」，扩展新增独立宽屏三栏 **`workbench.html`** 作为唯一主对话工作台（对标 Claude Code / OpenAI Codex Desktop / OpenCode / Cursor Agent / Google Antigravity），流式搬运正文并实时剥离 `gcb` 围栏块；Side Panel 精简为轻伴随入口。
  2. **双层自治 Agent Loop（“先干到死，又能知进退”）**：外层负责 Steering 纠偏/Queue 排队与人工审批，内层通过安全自动续轮、验证驱动完工门禁（拒绝未通过测试的 `done`）、工具报错结构化自愈与跨会话 `/compact` 续航实现持续推进；同时通过 Doom-Loop 死循环检测、无进展预算熔断、结构化 `ask` 决策卡、高危操作红线与 Rust Host 单轮文件 Checkpoint 回滚确保精准知进退。
- **影响**：严格保持 ADR-03（纯原生 DOM `textContent` 防 XSS）与 ADR-05（零监听端口 Native Messaging）不变，大幅提升日用专业度、任务闭环率与可控性。

## ADR-09：V3 架构演进——多标签页 Subagent 并行编排、后台异步作业反应器与 Rust Host 多路复用

- **状态**：已采纳并实现（2026-12-07，详见 `docs/plans/V3_SUBAGENT_AND_PARALLEL_EXECUTION_PLAN.md`）
- **背景**：复杂研发任务往往同时包含多模块代码检索、长耗时编译构建、测试验证与第三方命令行调用。单进程串行循环会导致主会话在等待慢命令期间空转，且大量中间检索输出会迅速稀释主上下文注意力（Context Rot）。同时，审计发现 V2 Rust Host 的 `stdin/stdout` 为单循环串行等待，慢命令会造成 Native Messaging 管道队头阻塞。
- **决策**：
  1. **Rust Host 异步多路复用与写冲突隔离**：将 `gcb-host` 升级为 `stdin` 解帧即并发 `tokio::spawn` + `mpsc` 独立 `stdout` 写协程的多路复用架构；共享工作区引入文件级写租约（`PathLeaseRegistry`），并为高冲突并行改码提供按需 `git worktree` 物理隔离（`worktree.create / diff / apply / cleanup`）。
  2. **双轨并行机制（慢命令后台化 + 认知子代理并行化）**：耗时编译与第三方 CLI 通过 `start_job` + `BackgroundJobReactor` 后台非阻塞执行并在退出时主动推送完成事件；多轮独立探索/编码/验证通过 `spawn_subagents`（支持 `parallel` 与 `chain` 模式）交由 `GeminiTabPool`（默认上限 `3` 个后台折叠标签页，`depth = 1` 防递归）并行推理与执行。
  3. **安全与视觉收敛**：子代理有效权限严格取父会话模式与角色白名单的交集（`explore` / `verifier` / `coder` / `reviewer`），单子代理返回摘要限流 `12 KiB`，失败或中断必保留 `subagentId` 支持 `followup_subagent` 续跑；所有子代理审批统一路由至主工作台收件箱，延续克制专业的中性浅色三栏界面。
- **影响**：在不新增任何本地监听端口（坚守 ADR-05）和前端框架依赖（坚守 ADR-03）的前提下，彻底打通从底层 Rust I/O 到多 Gemini 推理通道的端到端真并行能力。

## ADR-10：V4 架构演进——Rust `gcb-host` 原生本地 MCP Hub、渐进式工具目录与 Gemini 云端 Connectors 双通道协同

- **状态**：已采纳（2026-12-08，详见 `docs/plans/V4_MCP_INTEGRATION_PLAN.md`）
- **背景**：用户需要复用丰富的外部 MCP 工具生态，但浏览器扩展直接接入 MCP 面临需额外运行本地 HTTP/SSE Proxy、申请宽泛网络权限与明文暴露密钥等痛点；同时 Gemini 网页端原生支持 `Customize → Connectors` 云端连接器，若不划清边界会导致 Prompt 自废云端能力、半轮抢跑误暂停与命名撞车。
- **决策**：
  1. **双通道黄金分工**：「公网 SaaS 连接器归 Gemini 云端 `Customize → Connectors` 原生直调，本机 `stdio` 与内网/私有 `Streamable HTTP / SSE` 归 Rust `gcb-host` 原生 MCP Client Hub」。本地 MCP 统一采用 `local_mcp__<server>__<tool>` 命名空间，浏览器扩展保持零监听端口与零 `<all_urls>` 权限，所有密钥留在本地 Host 并支持 `${ENV}` 展开及项目级 `.mcp.json` 显式信任门禁。
  2. **渐进式发现与 1ms 自愈**：吸收 `MCP-SuperAssistant-G` 的分层紧凑工具索引、扩展内存 1ms 秒回的 `tool_lookup` / `get_tool_schema` 元工具、幻觉工具名 Fast-Fail 纠错与 JSON-RPC `-32602` Schema-on-Error 自动补全。
  3. **云端连接器 DOM 协同与安全闭环**：DOM 适配器识别 Gemini 原生连接器调用加载态与原生网页确认卡片（`nativeConfirmationPending`），输入框 `@` 语法仅精确拦截已有 `subagentId` 而原样透传 `@Connector`；本地 MCP 统一走 Ask/Edit/Agent 三档权限、凭据脱敏与超大输出落盘缓存，并与 V3 只读子代理无缝融合。

## ADR-11：V5 架构演进——双层终端输出降噪（内置语义折叠 + RTK）、AI Studio 双平台热备与协议漂移预算自愈

- **状态**：已采纳（2026-12-08，详见 `docs/plans/V5_RESILIENCE_COMPRESSION_AND_MULTIPLATFORM_PLAN.md`）
- **背景**：大型仓库长会话实战面临三大瓶颈：构建测试输出动辄数万 Token 稀释上下文、单一依赖 Gemini Web 在遭遇限流或 DOM 改版时缺乏备用通道、多轮对话后模型偶发遗忘 `gcb` 围栏或退化为裸 JSON 简写导致流程中断。
- **决策**：
  1. **双引擎输出降噪管道**：Rust `gcb-host` 内置零依赖 ANSI/进度条清洗与测试构建语义折叠器（100% 保留统计行与报错堆栈，原始全文无损落盘至 `.gcb/logs/`），同时自动探测并安全联动本机 `rtk`（硬编码禁止对写操作/管道/重定向/结构化输出及 Windows 陷阱命令套用 `rtk`）。
  2. **Google AI Studio 双平台热备**：在 `manifest.json` 精确增加 `https://aistudio.google.com/*`，实现覆盖 `/prompts/*` 与 `/apps/*`（排除 `.monaco-editor`）及虚拟滚动正向因果防重放门禁的 `DomAIStudioAdapter`，支持顶栏通道切换与限流时一键携带 `/compact` 热切续跑。
  3. **协议漂移四级识别与单失败链 1 次自愈预算**：区分错围栏标签（三元组精确匹配时无损提取）、元数据漂移、裸 `{"tool","args"}` 简写（严禁直接执行）与超长截断；每条失败链限 1 次自动纠偏，仅在实质工具调用成功或用户介入后重置预算，杜绝死循环自聊。

## ADR-12：V11 架构收敛——废弃运行时 JSON/DLL 动态插件，改为编译期三模式裁剪（`google` / `chatgpt` / `all`）与专用 TS Adapter

- **状态**：已采纳并落地（2026-12-16，详见 `docs/plans/V11_PLATFORM_PLUGIN_ARCHITECTURE_PLAN.md`）
- **背景**：V11 初期曾尝试通过 `gcb-host` 动态加载外部 `plugin.json` / `chatgpt.dll` 清单并由扩展通用解析器（`GenericPluginDomAdapter`）+ `chrome.scripting` 驱动第三方网页模型。实机验证暴露了 Chrome MV3 的根本架构约束：MV3 严禁执行外部下发的 JS 代码，本地原生 DLL 受浏览器进程沙箱隔离也无法直接操作网页 DOM，因而“外部插件”只能传递静态 CSS 选择器与正则；面对 ChatGPT 等高频改版的现代 SPA（本地化路由、Portal 模型菜单、思考态占位、残余流式类导致卡死 `generating=true`），静态 JSON 选择器极易失效且维护成本高于专用适配器。
- **决策**：
  1. **彻底移除运行时 JSON/DLL 外部插件机制**：删除 `host/src/plugins/`、`plugins/chatgpt/`、`extension/src/plugin/`、`plugin-runtime.ts`、`plugin-card-ui.ts` 以及 `optional_host_permissions` / `scripting` 权限；同一份精简 `gcb-host` 静态识别三平台启动目标，零动态库加载。
  2. **编译期三模式按需构建与 Tree-Shaking**：通过 `extension/src/platform/build-config.ts`、`extension/wxt.config.ts` 与 `extension/scripts/build-flavor.mjs` 提供三种打包模式——`google`（Gemini + AI Studio，默认）、`chatgpt`（仅 ChatGPT）与 `all`（三平台全量）。Vite 编译期常量 `__GCB_ENABLE_GOOGLE__` / `__GCB_ENABLE_CHATGPT__` 与懒加载 `PlatformDomDriver` 配合，在编译期彻底裁剪未启用平台的代码与 `host_permissions`。
  3. **单入口内容脚本与专用 TS Adapter**：所有已编译平台共用单一内容脚本 `content-scripts/page.js` 与零依赖 `keepalive.js`，每个平台均由专属 TypeScript Adapter（`src/adapter/{gemini,aistudio,chatgpt}/`）实现完整状态机与 DOM 容错；后台 Service Worker 通过 `model-picker-labels.ts` 与 `dom-turn-classifier.ts` 彻底解耦 DOM 适配器与 Zod，三套产物解压体积均控制在 `1.50–1.60 MiB`（ZIP `444–469 KiB`）。
- **影响**：既守住 ADR-02 最小权限与小包体红线，又保证每个受支持网页模型都拥有一等公民级别的稳定度与可维护性。
- **发布范围演进（2026-12-23）**：随着 ChatGPT 合并 Chat 与 Codex/Work 额度、本地直接调用原生 Codex 工具更具性价比，GitHub Release 收敛为**仅发布 `google` 扩展包（含 CWS 无 key 包）**，聚焦 Gemini Web + Google AI Studio；`chatgpt` 与 `all` 保留于源码与 CI 校验中，仅供本地开发运行（Native Host 继续内置三套固定 ID 以保持本地开发零拷贝直连）。

## ADR-13：V8–V10 & v0.2.6+ 架构演进——`gcb-dock` 反向算力网关、跨项目全局经验库与安全/并发/工作台模块化加固

- **状态**：已采纳并落地（2026-12-18，详见 `docs/DOCK_GUIDE.md`、`docs/plans/V8_EXTERNAL_AGENT_DOCK_AND_WORKSPACE_DISPATCH_PLAN.md` 与 `docs/plans/GLOBAL_AGENT_LESSONS_PLAN.md`）
- **背景**：随着单平台官方应用陆续补齐基础的“前台对话连接本地目录”能力，纯单平台基础文件读写已不再是稀缺壁垒；真正的工程深水区在于**跨生态多模型协同（AI Studio + ChatGPT + Gemini）**、**让外部主力 IDE/CLI（Cursor / Claude Code / Codex / Antigravity）反向并发调度网页端算力**，以及长会话下的并发锁安全与大型工作台前端的可维护性。
- **决策**：
  1. **外部 Agent 反向调度（`gcb-dock`）与严格离线分流**：`gcb-host` 提供仅绑定 `127.0.0.1`、强制校验随机 Bearer Token 并受 64 并发信号量与 15s 读超时保护的 Loopback `/mcp` 服务，配合 `gcb-host mcp-stdio` 代理暴露 12 个工具。严格限定仅 `gcb_dispatch` 允许在离线态按需唤醒浏览器，而本地索引检索、文件编辑（含跨进程文件锁 `CrossProcessFileLock` 与 `SnapshotStore` 回滚检查点）及全局经验库工具均在 Rust 侧离线直跑，杜绝无故弹窗。支持父目录授权自动收窄至子项目作用域（`scoped_child`）、`.gcb-task/` 信箱协议与可选 `use_worktree: true` 零冲突并发。
  2. **跨项目全局经验库（`~/.gcb/lessons/`）与两振熔断**：基于 `CommandFailureTracker` 在连续两次命令失败时注入经验检索/沉淀提醒，将高频环境陷阱（如特定系统工具链别名、测试并发上限）持久化在本地 `~/.gcb/lessons/`，跨项目、跨网页模型共享。
  3. **本地安全加固与 Native 断连自愈**：本地状态与凭据启用宿主用户专属权限（Windows DACL / Unix `0700`・`0600`），后台作业采用有界环形缓冲区（`BoundedRingBuffer`）与 TTL 自动回收；扩展端 Native Messaging 支持端口闪断只读 RPC 自动重连重试与 `session.bind` 透明重放自愈。
  4. **工作台四大子系统模块化拆分**：将 `entrypoints/workbench/ui.ts` 拆解为右侧上下文检视器（`src/workbench/inspector/`）、左侧项目会话树（`src/workbench/sidebar/`）、中栏审批与文件锁决策卡（`src/workbench/decision-cards/`）及顶栏/输入框浮动弹出层（`src/workbench/popovers/`）四个独立视图子系统，单体体积缩减超过 50% 并配套独立组件单测。
- **影响**：确立了 GCB 区别于单平台官方本地目录的长期技术护城河——既是多模型统一本地编码工作台，又是主力 IDE 零 API 成本、高隔离度的后台算力底座。
