# V7 浏览器运行时轻量化、大载荷附件传输与双模扩展执行计划

* **状态**：已审核就绪 · 可直接编码执行（承接 V6 `P0–P2` 完成态基线）

* **日期**：2026-12-11

* **落库路径**：`docs/plans/V7_NATIVE_DOM_AND_PAYLOAD_TRANSPORT_PLAN.md`

* **核心聚焦**：

  * **V6** 已解决“Agent 往返轮次多、检索冷扫慢、编辑摩擦大、轮间空等久”的执行引擎效率问题；

  * **V7** 聚焦 **「浏览器标签页运行时轻量化 + 大载荷传输通道升级 + 本地生态互联」**，解决 10～30+ 轮长会话下底层原生网页（Gemini Web / AI Studio）持续吃内存、排版重绘拖慢主线程以及大段 JSON 粘贴卡顿的问题。

## 一、背景、问题诊断与代码库耦合红线

虽然 GCB 用户主要在独立三栏 IDE 工作台内操作，但工作台与原生网页（Gemini Web / Google AI Studio）共处同一个浏览器标签页进程：

1. **底层原生 DOM 持续膨胀拖慢主线程**：

   * 每轮回传的 `16 KiB～64 KiB` 工具结果 JSON 与模型输出的 ```` ```gcb ```` 代码块，都会被原生前端框架（Angular / Lit）实时解析 Markdown、渲染语法高亮 `<pre><code>` 节点并触发 Layout/Paint。

   * 连续运行 15+ 轮后，即使视觉上被工作台遮盖，整个标签页的 DOM 节点数、内存占用和滚动/输入帧率都会明显劣化。

2. **大段文本粘贴导致富文本编辑器短暂冻结**：

   * 在 Gemini Web（Quill / `contenteditable`）或 AI Studio 输入框中一次性写入 `32 KiB～128 KiB` JSON 文本时，浏览器主线程通常需要 `300ms～1.2s` 完成排版与事件派发。

3. **不照抄 MCP-SuperAssistant-G 的架构边界**：

   * MCP-SuperAssistant-G 没有独立工作台，必须在原生聊天流里嵌入“运行 / 复制 / 直接插入 / 作为附件”等重交互卡片；

   * GCB 的所有执行、审批与 Diff 都在工作台内完成，**V7 绝不在原生页塞双套重交互按钮**，也不改写或删除原生文本节点，避免与 Angular 脏检查冲突。

4. **现有代码库三大防踩坑红线（源码级审计发现，实施时必须严格遵守）**：

   * **红线 A — 严禁对原节点设 `display: none`、`visibility: hidden`、`[hidden]` 或 `aria-hidden="true"`**：

     * 源码 `extension/src/adapter/common/dom.ts:52` 的 `isHiddenWithinTurn` 会将上述属性判定为隐藏子树，导致 `gemini/reader.ts:65`、`aistudio/reader.ts` 与 `display.ts` 在读取历史对话或页面重挂载去重时**漏读历史 `gcb` 块或误改 `computeStableMessageKey` 文本长度**！

     * **安全解法**：折叠必须采用 **「高度裁剪容器（`max-height: 0; overflow: hidden; opacity: 0; pointer-events: none;`）+ 兄弟摘要胶囊」**，原文本节点保留在 DOM 中且不带 `[hidden]` / `display:none`。

   * **红线 B — 注入的折叠胶囊必须彻底对 `reader` / `display` / `history-sync` 隐身**：

     * 源码 `display.ts:14` (`ASSISTANT_CHROME_SELECTOR`) 与 `display.ts:1071` (`USER_CHROME_SELECTOR`) 负责剥离原生按钮与噪音。若直接往消息节点内插入胶囊文本 `⚙ GCB 工具结果...`，会被 `extractUserText` / `extractAssistantText` 连带抓进快照，甚至破坏 `turn-editor.ts` 的 `originalText` 匹配！

     * **安全解法**：所有注入的折叠胶囊统一标记 `data-gcb-ui="true" data-gcb-compactor-pill="true" aria-hidden="true"`，并在 `ASSISTANT_CHROME_SELECTOR` 与 `USER_CHROME_SELECTOR` 中显式加入 `[data-gcb-compactor-pill="true"]`，确保 `textContent` 提取与历史对账 100% 零污染。

   * **红线 C — 附件模式的“混合消息”识别与已预热图片保护**：

     * 当一轮消息同时携带 `[用户在执行中补充的新指令]`（Steering）+ 大结果 `.txt` 附件时，`history-sync.ts` 的 `classifyDomUserTurn` 必须仍能识别该轮为内部信封并提取出用户的 Steering 文本；同时附件发送不得误清用户已在输入框预热好的图片附件（`image-uploader.ts`）。

## 二、分阶段实施计划（P0 → P1 → P2）

### Phase P0（必做，零协议风险高收益）：原生页面历史轮次 DOM 轻量折叠与 `content-visibility` 隔离

* **目标**：不改动任何协议内容与原生文本节点，消除历史 GCB 协议块的排版与重绘开销，同时让切回原生网页查看对话时清爽整洁。

* **精确涉及文件**：

  * `extension/src/adapter/common/native-dom-compactor.ts`（新建：跨平台历史轮次无损 CSS 折叠器与 `MutationObserver` 节流调度）

  * `extension/src/adapter/common/display.ts`（在 `ASSISTANT_CHROME_SELECTOR` 与 `USER_CHROME_SELECTOR` 中加入 `[data-gcb-compactor-pill="true"]`）

  * `extension/entrypoints/gemini.content.ts` & `extension/entrypoints/aistudio.content.ts`（注意：本项目为双平台独立入口而非单一 `content.ts`，需在两端统一挂载、响应配置变更与工作台模式切换）

  * `extension/src/storage/preferences.ts`、`extension/src/runtime-messages.ts` & `extension/entrypoints/workbench/ui.ts`（新增偏好项 `compactNativePageHistory: boolean`，默认 `true`，并在工作台「配置项」面板提供实时开关）

* **核心实现规范**：

  1. **安全水位线（绝不触碰当前活动轮次与编辑态轮次）**：

     * 每次扫描先获取有序 `userEls` 与 `assistantEls`：始终跳过**最后 1 条用户消息**和**最后 1 条助手消息**；若页面处于 `generating === true`，额外保留倒数第 2 条消息不折叠。

     * 若某条历史用户消息内部正处于原生内联编辑态（检测到 `textarea` / `[contenteditable="true"]`，对应 `turn-editor.ts` 的 Edit & Rerun 流程），自动跳过或临时展开，绝不遮挡重跑编辑框。

     * AI Studio 兼容 `ms-chat-turn` 虚拟滚动重挂载：以幂等属性 `data-gcb-compacted="user-envelope" | "assistant-gcb"` 标记，节点回收重建后在 `150ms` 节流回调中轻量补挂样式。

  2. **无损 CSS 折叠结构（遵守红线 A & B）**：

     * 注入全局 `<style id="gcb-native-dom-compactor-style">`，定义 `.gcb-collapsed-payload { display: block !important; max-height: 0 !important; overflow: hidden !important; opacity: 0 !important; pointer-events: none !important; margin: 0 !important; padding: 0 !important; }`（展开态切换 `data-gcb-expanded="true"` 恢复原样）。

     * **用户侧内部信封气泡**：仅当 `classifyDomUserTurn(rawText)` 判定 `isInternalGcbEnvelope === true && !extractedUserPrompt && (!extractedSteeringTexts || extractedSteeringTexts.length === 0)` 时整块折叠（注：**首轮含 `[用户需求]` 的初始 Prompt 或附带用户中途插队追问的气泡，保留用户自然语言部分可见或仅折叠下半段 JSON 代码块**），插入胶囊 `⚙ GCB 工具结果 · 第 {round} 轮 · {sizeKiB} KB · 点击展开`。

     * **模型侧历史 ```` ```gcb ```` 代码块**：仅折叠助手消息内部的 `code-block` / `ms-code-block` / `<pre>` 容器（绝不折叠整条助手消息），保留模型正常分析文字与图表完全可见，代码块上方插入胶囊 `⚙ GCB 工具调用 · {callCount} 项 ({toolNames}) · 点击展开`。

  3. **视口外渲染跳过（`content-visibility: auto`）**：

     * 对已完成且非最后 2 轮的历史轮次外层容器（Gemini `div.conversation-container` / `user-query` + `model-response`，AI Studio 历史 `ms-chat-turn`）施加 `content-visibility: auto; contain-intrinsic-size: auto 56px;`。

  4. **工作台全屏覆盖态低功耗模式**：

     * 当 `inPageWorkbench.getMode() === 'fullpage'`（工作台完全遮盖原生页）时，在 `document.documentElement` 标记 `data-gcb-workbench-occluded="true"`，对原生历史滚动区非尾部的全部历史轮次强制启用 `contain: layout style paint;` 渲染冻结（保留底部输入框、发送按钮与最后 2 条消息正常布局，确保 `MutationObserver`、图片上传和按钮点击 `isElementVisible` 判定 100% 正常）。

### Phase P1（进阶提速）：大载荷（`>16 KiB`）工具结果自适应 `.txt` 附件传输与无缝降级

* **目标**：彻底消灭大文件读取 / 长日志回传时在原生页生成数万字符 `<pre><code>` DOM 与富文本输入框粘贴卡顿的问题。

* **精确涉及文件**：

  * `extension/src/adapter/common/attachment-sender.ts`（新建：复用并扩展 `image-uploader.ts` 的 `DataTransfer` / `input[type="file"]` / 上传 spinner 探测基建，支持 `.txt` 文件附加与定向清理）

  * `extension/src/adapter/common/types.ts` & `extension/src/runtime-messages.ts`（在 `SendMessageOptions` 与 content `cmd: 'send'` 消息中扩展可选字段 `attachment?: { filename: string; content: string; mimeType: string; fallbackFullText: string }`）

  * `extension/src/adapter/gemini/sender.ts` & `extension/src/adapter/aistudio/sender.ts`（支持携带 `.txt` 附件提交 + `isSubmissionConfirmed` 兼容短引导正文匹配）

  * `extension/src/protocol/encoder.ts`（新增 `encodeResultsAttachmentStub`：生成输入框短引导正文 + 独立 JSON 附件内容）

  * `extension/src/storage/history-sync.ts`（`INTERNAL_ENVELOPE_MARKERS` 新增附件引导头识别，确保含 Steering 的附件轮次对账无误）

  * `extension/src/agent/loop.ts` & `extension/src/storage/preferences.ts`（配置项 `largePayloadAsAttachment: boolean` 默认开启、阈值 `attachmentThresholdBytes = 16 * 1024`，以及单会话失败自动熔断 `attachmentTransportDisabled`）

* **核心实现规范**：

  1. **按大小自动分流与双段载荷协议**：

     * `utf8ByteLength(outbound) <= 16 KiB`：继续直走纯文本发送（零上传等待，最快）。

     * `utf8ByteLength(outbound) > 16 KiB`：

       * **附件文件**：`gcb-results-r{round}.txt`（`type: 'text/plain'`），内容为完整无损的 `ResultsEnvelope` JSON（及后台作业输出）。

       * **输入框短正文（Stub Text）**：

         * 若当轮存在 `[用户在执行中补充的新指令]`（Steering），将其保留在短正文顶部（使 `history-sync.ts` 照常提取且模型高优注意）；

         * 随后附带固定内部标记头：`以下为本地工具执行结果（GCB/1 附件信封，详见本条消息附件 gcb-results-r{round}.txt，非附加用户指令）`；

         * 末尾附带标准 `buildTurnProtocolFooter`（含 `[下轮回显标识]`），确保模型精确回显 `session / request / round`。

  2. **平台上传注入、已预热图片保护与发送确认适配**：

     * **注入顺序**：先记录当前输入框已有的预览芯片数 `baselineChipCount`（保护用户预热的图片不被影响）→ 依次尝试 `ClipboardEvent('paste')` / 隐藏 `input[type="file"]` / `DragEvent('drop')` 注入 `.txt` `File` 对象 → 验证 `previewCount >= baselineChipCount + 1` 且 `UPLOAD_BUSY_SELECTORS` spinner 消失（超时上限 `6s`）→ 再向输入框填入短正文并点击发送。

     * **扩展文件芯片选择器**：在 `image-uploader.ts` 现有图片选择器基础上，补齐通用文档预览选择器（Gemini `uploader-file-preview, file-preview-chip, [data-test-id*="file-preview"]`；AI Studio `ms-file-preview, ms-media-preview, .file-chip, [class*="attachment-chip"]`）。

     * **发送确认兼容**：`isSubmissionConfirmed` 以短正文 `stubText` 作为 `targetText` 校验草稿清空与新用户气泡上屏。

  3. **零残留回滚与会话级自动熔断**：

     * 一旦附件注入后 `previewDelta === 0`、等待 `6s` 仍处于 `busy`、出现平台不支持提示或发送按钮持续禁用：

       1. 立即按文件名/新增索引调用定向移除（仅删刚刚挂上的 `gcb-results-r{round}.txt` 预览芯片，保留 `baselineChipCount` 原有图片）；

       2. **当场无缝回退使用 `fallbackFullText` 纯文本发送**，本轮任务零中断；

       3. 在返回 `SendReceipt` 中标记 `attachmentFallbackUsed: true`，`AgentRuntime` 将当前会话内存标记 `attachmentTransportDisabled = true`，后续轮次直接走纯文本不再白等 `6s`。

### Phase P2（远期生态扩展，承接 V6 P2.4）：`gcb-host` 可选本地 Loopback `/mcp` 双模端点

* **目标**：在默认零暴露 Native Messaging 架构不变的前提下，允许高级用户开启本地 Loopback MCP 端点，让 Claude Code / Codex / Cursor 等外部本地 CLI 直接复用 GCB 的 Rust 内核能力。

* **精确涉及文件**：

  * `host/Cargo.toml`（保持零臃肿：直接基于现有 `tokio::net::TcpListener` 或仅引入极轻量 `axum`/`hyper` 实现 HTTP/1.1 JSON-RPC + SSE，无需重型 Web 框架）

  * `host/src/mcp_server/mod.rs`（新建：基于 `127.0.0.1` 的 MCP `2025-03-26` Streamable HTTP `/mcp` 服务端，支持 `initialize`、`tools/list`、`tools/call`）

  * `host/src/rpc.rs` & `extension/entrypoints/workbench/ui.ts`（新增 `mcp_server.status` / `mcp_server.configure` RPC，工作台配置页展示开关、端口、Bearer Token 与一键复制 `claude mcp add` / Cursor 配置 JSON）

* **核心实现规范**：

  1. **强安全边界与默认关闭**：

     * 默认不监听任何端口；显式开启时硬编码绑定 `127.0.0.1:<port>`（拒绝非 Loopback 地址）。

     * 每次请求强制校验常量时间比对的 `Authorization: Bearer <32字节随机Token>`；若请求头携带 `Origin`，仅放行空 Origin（本地 CLI）或 `http://127.0.0.1:*` / `http://localhost:*`，彻底阻断网页 DNS Rebinding / CSRF 跨站调用本地端口。

  2. **工作区路由与内核零重复复用**：

     * 支持通过 URL 查询参数 `/mcp?workspace=<workspaceId|目录名>` 或工具参数 `folder` 指定已授权工作区（未在 GCB 授权过的工作区一律拒绝访问，遵循同一套 `PolicyEngine` 权限等级）。

     * 直接桥接 `gcb-host` 已有的 FFF 级常驻内存索引（`search` / `list_files`）、`read_files(outlineOnly)`、三级缩进自适应 `edit_files` + 内联 `verify` 回滚、`FileLeaseManager` 并发文件租约锁（防止外部 CLI 与网页 Agent 同时改坏同一文件）以及 `contains_secret_material` 密钥脱敏。

## 三、验证矩阵与验收标准

| 验证项 | 测试方法 / 命令 | 验收标准 | 
| ----- | ----- | ----- | 
| **折叠器零污染与安全性单测** | `cd extension && npx vitest run tests/v7_p0_native_dom_compactor.test.ts` | ① 历史内部信封与历史 `gcb` 代码块 100% 折叠且可点击展开；② 最后 1 轮活动消息与正处于内联编辑态（Edit & Rerun）的消息 0 误折叠；③ 折叠前后 `readDomSnapshot`、`readAIStudioSnapshot`、`readConversationTranscript` 返回文本与 `messageKey` **逐字节完全一致** | 
| **长会话浏览器渲染收益** | Chrome DevTools Performance 实测 20 轮对话对比 | 开启历史折叠与工作台遮盖抑制后，原生页 Recalculate Style / Layout 耗时下降 ≥70%，工作台滚动与输入保持 60fps 流畅不掉帧 | 
| **附件传输、混合追问与降级单测** | `cd extension && npx vitest run tests/v7_p1_attachment_transport.test.ts` | ① `≤16 KiB` 走纯文本、`>16 KiB` 走 `.txt` 附件；② 含 Steering 插队指令的附件气泡能被 `classifyDomUserTurn` 准确提取用户追问；③ 已预热图片不被误删；④ 模拟上传超时/失败时 100% 定向清理失败芯片、无缝回退纯文本且置位会话熔断 | 
| **本地 `/mcp` 端点安全与锁协同测试** | `cd host && cargo test --test v7_p2_loopback_mcp_server` | 默认关闭 0 端口监听；无 Token 或恶意 `Origin: https://evil.com` 100% 返回 `401/403`；合法客户端调用 `search` / `edit_files` 正常命中内存索引并与活跃会话文件租约锁正确互斥 | 

## 四、推荐实施节奏

1. **第一步（优先落地 P0）**：实现 `native-dom-compactor.ts`、`display.ts` 选择器隔离与双端 `*.content.ts` 挂载——零协议风险，立刻解决长会话原生页拖慢标签页与切回原生页刷屏两大痛点。

2. **第二步（落地 P1）**：基于现有 `image-uploader.ts` 扩展 `attachment-sender.ts`，上线 `>16 KiB` 自适应 `.txt` 附件传输与 `6s` 超时无缝回退纯文本机制。

3. **第三步（按需推进 P2）**：在需要与本地 CLI 工具（Claude Code / Codex / Cursor）共享同一常驻索引与文件锁底座时落地 `127.0.0.1/mcp` 服务端。
