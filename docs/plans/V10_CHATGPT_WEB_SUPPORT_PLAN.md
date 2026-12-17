# V10 ChatGPT Web (`https://chatgpt.com/*`) 多平台接入与全链路对齐执行计划

* **状态**：已完成专用 TypeScript Adapter 落地与 2026 DOM 实战加固，并由 [V11_PLATFORM_PLUGIN_ARCHITECTURE_PLAN.md](./V11_PLATFORM_PLUGIN_ARCHITECTURE_PLAN.md) 收敛为**编译期按需可选模式**（`npm run build:chatgpt` / `npm run build:all`，默认 `google` 模式零 ChatGPT 代码与权限）
* **日期**：2026-12-15
* **落库路径**：`docs/plans/V10_CHATGPT_WEB_SUPPORT_PLAN.md`
* **核心目标**：在完全保持 `gcb-host`（Rust Native Host）零端口安全模型与 GCB/1 带内协议不变的前提下，将 `gemini-coding-bridge` 的浏览器模型推理通道从 **Gemini Web + Google AI Studio** 双通道扩展为 **Gemini Web + Google AI Studio + ChatGPT Web (`https://chatgpt.com/*`)** 三通道架构，一次性打通本地文件读写、终端执行、Worktree 隔离、`@` 本地文件 Suggest 与按预算水合、V7 原生 DOM 折叠、Radix 模型选择器以及 V8 `gcb-dock` 外部代理调度。

---

## 一、背景、源码级现状审计与耦合陷阱

经过 V1–V9 演进，项目核心协议层（`GCB/1` JSON 代码块）、宿主层（`gcb-host` 256 KiB Native Messaging、文件系统索引、`JobManager`、`worktree`、全局经验库 `~/.gcb/lessons`）与多标签页会话管理器（`SessionManager` / `ManagedWorkerTabPool`）均已与具体网页模型解耦，并沉淀了标准 `PlatformAdapter` 接口。

对 `extension/` 与 `host/` 全仓检索 `'aistudio'` 与 `WebModelPlatform` 后，定位出接入 ChatGPT Web 必须解决的 **6 项核心耦合与 DOM 陷阱（C1–C6）**：

| 编号 | 耦合位置 / 平台特性 | 潜在故障表现 | V10 根治方案 |
| :--- | :--- | :--- | :--- |
| **C1** | `adapter/common/*` 与 `background/*` 中的二元平台假设 | 多处存在 `platform === 'aistudio' ? ... : /* 默认当 gemini */` 或 `platform === 'gemini' ? ... : /* 默认当 aistudio */`，直接加入 `'chatgpt'` 会误落入另一平台的选择器或 `https://gemini.google.com` 域名拼接。 | 将 `WebModelPlatform` 升级为 `'gemini' \| 'aistudio' \| 'chatgpt'`，在 `supported-pages.ts`、`tab-adapter.ts`、`sidebar-conversations.ts`、`turn-editor.ts`、`native-dom-compactor.ts`、`navigation-guard.ts` 等共享模块统一改为显式三平台分发。 |
| **C2** | ChatGPT `#prompt-textarea` **ProseMirror 富文本 + 隐藏 `<textarea>` 双节点** | ChatGPT 页面常同时挂载隐藏的 `<textarea name="prompt-textarea" style="display:none">` 与可见的 `<div id="prompt-textarea" class="ProseMirror" contenteditable="true">`；且直接赋 `textContent` 会被 ProseMirror 状态机忽略或吞掉换行缩进。 | ① 选择器优先匹配可见 `#prompt-textarea[contenteditable="true"]` 并用 `isElementVisible` 排除隐藏 fallback 节点及历史消息内联编辑框；② 实现三级 ProseMirror 写入器（合成 `ClipboardEvent('paste')` → `execCommand('insertText')` → 逐行 `<p>` 块级节点构造 + `InputEvent`）。 |
| **C3** | 空输入态右侧按钮切换为 **Voice Mode（语音模式）** | 当输入框为空或 ProseMirror 状态未同步时，ChatGPT 输入栏右侧按钮为 `composer-speech-button`（语音对话）而非发送按钮；宽泛选择器（如 `form button:last-child`）会误触进入全屏语音模式。 | 发送按钮严格限定 `button[data-testid="send-button"]` 及明确 Send 语义 `aria-label`，并显式黑名单排除 `stop-button`、`speech`、`voice`、`dictate`、`语音`、`听写` 按钮。 |
| **C4** | Web Search / Thinking（o3 / GPT-5）单轮包含多个 `assistant` 子消息块 | 启用联网或深度思考时，单个 `<article data-testid="conversation-turn-*">` 内可能出现思考折叠块（`Thought for N seconds`）以及工具前/工具后多个 `[data-message-author-role="assistant"]` 节点，按内层节点计数会导致 `assistantTurnCount` 虚增与提前截断。 | 优先以顶层 `<article data-testid^="conversation-turn-">` 为单轮边界聚合同一回复轮次；在 `THOUGHTS_CONTAINER_SELECTOR` 补齐 `[data-testid*="thought" i]` / `[data-testid*="reasoning" i]` 排除思考文本干扰。 |
| **C5** | Radix UI 下拉菜单忽略单纯 `.click()` | ChatGPT 顶部模型切换器（`model-switcher-dropdown-button`）与侧边栏历史菜单基于 React + Radix UI，仅触发 `HTMLElement.click()` 无法打开 `DropdownMenu` Portal。 | 封装 `dispatchRadixPointerClick`（按序派发冒泡 `pointerdown` → `mousedown` → `pointerup` → `mouseup` → `click`），并在会话级模型存储 `conversation-model.ts` 中开启 `'chatgpt'` 读写记忆。 |
| **C6** | ChatGPT Canvas 自动劫持长代码块 | 模型若调用内置 Canvas / Code Interpreter 承载回复，长代码块会被收进右侧 Canvas 面板而非渲染在对话流 `<pre><code class="language-gcb">` 内。 | ① 在 `protocol/prompt.ts` `[输出协议]` 明确声明禁止用 Canvas / Artifacts / Code Interpreter 承载 `gcb` 块；② 在 `chatgpt/reader.ts` 识别生成中的 Canvas/Code 卡片流式状态，防止半截 JSON 提前结算。 |

---

## 二、四大安全与架构红线

1. **红线 A — 坚守 ADR-02 最小 MV3 `host_permissions`**：
   * `extension/wxt.config.ts` 与 `entrypoints/keepalive.content.ts` 仅精确新增 `https://chatgpt.com/*`（OpenAI 已全量收敛至 `chatgpt.com`，不引入宽泛通配域名）。
   * `detectTrustedModelPlatform` 与 `isTrustedModelTabSender` 严格校验 `sender.frameId === 0` 且 URL 命中受支持的 ChatGPT 对话路由白名单，管理页（`/settings`、`/gpts`、`/admin`、`/codex`、`/share/*`）一律返回 `null`。
2. **红线 B — 100% Trusted Types 合规（零 `innerHTML`）**：
   * 所有新增适配器、ProseMirror 段落注入与工作台 Enhancer 严禁使用 `innerHTML` / `outerHTML`，全部通过 `createElement` + `textContent` 构造。
3. **红线 C — 严守 `HostFocusGuard` 焦点隔离**：
   * 在全屏或分屏工作台模式下对宿主页 `#prompt-textarea`、`<input type="file">` 或 Radix 模型菜单执行的所有后台 DOM 操作，必须包裹在 `runWithTemporaryHostFocus` 内，绝不抢夺用户在工作台输入框的打字焦点。
4. **红线 D — 模块化 Enhancer 解耦（零触碰巨型单文件）**：
   * 延续 V8/V9 红线，不修改 `entrypoints/workbench/ui.ts`（385 KB）与 `src/agent/loop.ts`（317 KB）；工作台顶栏三通道分段切换器（`Gemini Web | AI Studio | ChatGPT`）与通道徽章同步统一封装为独立模块 `extension/src/workbench/chatgpt-platform-ui.ts`，由 `entrypoints/workbench/main.ts` 组合挂载。

---

## 三、核心子系统设计

### 3.1 路由白名单与会话键规范

* **域名与默认入口**：
  * Origin：`https://chatgpt.com`
  * 新建会话 URL（`getPlatformNewChatUrl('chatgpt')`）：`https://chatgpt.com/`
* **受支持对话路径（`isSupportedChatGptPathname`）**：
  * `/`（首页新建对话，支持 `?model=...`、`?temporary-chat=true`）
  * `/c/<convId>`（标准持久化会话）
  * `/g/<gizmoOrProjectId>`、`/g/<gizmoOrProjectId>/project`、`/g/<gizmoOrProjectId>/c/<convId>`（Custom GPT 与 ChatGPT Projects 会话，显式排除 `/g/create` 与 `/g/*/edit`）
  * 显式排除非对话路径：`/gpts`、`/gpts/*`、`/settings/*`、`/admin/*`、`/workspace/*`、`/share/*`、`/s/*`、`/codex/*`、`/sora/*`、`/images/*`、`/pricing`、`/auth/*`。
* **会话键推导（`deriveChatGptConversationKey`）**：
  * 路径匹配 `/(?:^|\/)c\/([A-Za-z0-9_-]+)` → 返回 `chatgpt:c:<convId>`（保证同一会话在 `/c/<id>` 与 `/g/<project>/c/<id>` 间切换时 `conversationKey` 恒定，不误报 `SESSION_MISMATCH`，同时 `binding.route` 保留完整原始路径以支持精准回跳）。
  * 其余受支持起始路由（`/`、`/g/<gizmoId>`、`/g/<projectId>/project`）→ 返回 `'conv:new'`。

### 3.2 `extension/src/adapter/chatgpt/` 模块职责划分

```text
extension/src/adapter/chatgpt/
  ├─ index.ts         统一导出 DomChatGptAdapter、reader、sender、model-picker、selectors
  ├─ selectors.ts     ProseMirror 输入框、Send/Stop（防语音误触）、Turn 容器、gcb 代码块、错误横幅与重试按钮判定
  ├─ reader.ts        路由归一化、会话键推导、<article> 轮次聚合、思考块过滤、流式/Canvas 卡片状态与快照/Transcript 提取
  ├─ sender.ts        三级 ProseMirror 写入器、>16 KiB .txt 附件直传 + 失败内联回退、发送点击与 Enter 提交确认循环
  ├─ model-picker.ts  Radix UI 指针事件序列驱动的模型读取、菜单枚举与目标模型自动切换
  └─ adapter.ts       DomChatGptAdapter（实现 PlatformAdapter：正源门禁、~50ms 闭合 gcb 快路径、conv:new->chatgpt:c:<id> 签名平滑迁移、retryLastTurn）
```

### 3.3 共享层、工作台与 V8 `gcb-dock` 全链路打通

1. **附件与多模态上传（`attachment-sender.ts` / `composer-attachments.ts` / `image-uploader.ts`）**：
   * `findComposerElement` / `findPageComposerInput` 增加 `'chatgpt'` 分支调用 `findChatGptComposer(doc)`。
   * 扩展预览芯片与上传忙碌选择器，覆盖 ChatGPT 输入框文件卡片、图片缩略图及移除按钮（`button[aria-label*="Remove file" i]`、`[data-testid*=" attachment" i]`、SVG 进度环）。
2. **原生历史编辑、侧边栏同步、路由守卫与 V7 DOM 折叠**：
   * `turn-editor.ts`：支持定位 ChatGPT 用户消息气泡悬停动作栏中的 `Edit message` / `编辑消息` 按钮，填入新文本并点击 `Send` / `Save & Submit` 重跑。
   * `sidebar-conversations.ts` & `navigation-guard.ts`：识别 ChatGPT `<nav>` 侧边栏 `a[href*="/c/"]` 会话项、新建对话按钮（`[data-testid="create-new-chat-button"]`）及标题后缀 `- ChatGPT` 清洗。
   * `native-dom-compactor.ts`：`CompactorPlatform` 扩展 `'chatgpt'`，对历史轮次 `<article data-testid^="conversation-turn-">` 中的大段协议载荷与 `@` 水合块无损折叠为紧凑胶囊，保证 `readChatGptSnapshot` / `readChatGptTranscript` 字节级一致。
3. **工作台 UI 与 V8 External Agent Dock (`gcb-dock`)**：
   * `src/workbench/chatgpt-platform-ui.ts`：无侵入向 `[data-testid="wb-platform-switcher"]` 注入 `◎ ChatGPT` 切换按钮并同步通道状态胶囊；`sidebar-model.ts` 增加 `conn:chatgpt`（`ChatGPT Web`）连接分组；`dock-workbench-ui.ts` 与 `entrypoints/setup/ui.ts` 增加默认后台平台 `ChatGPT` 选项与 `chatgpt.com` 防休眠域名一键复制。
   * `subagent/dock-dispatcher.ts` 与 Rust `host/src/mcp_server/{mod.rs,browser_launcher.rs}`：`gcb_dispatch` 的 `target` 参数新增 `"chatgpt"`（兼容别名 `"chatgpt-web"` / `"openai"`），无人值守冷启动自动拉起 `https://chatgpt.com/`。

---

## 四、分阶段实施里程碑与文件清单

### Phase 1 — 核心协议闭环与附件传输底座（MVP）
1. `docs/plans/V10_CHATGPT_WEB_SUPPORT_PLAN.md`：本架构与执行计划文档。
2. `extension/wxt.config.ts` & `extension/entrypoints/keepalive.content.ts`：注册 `https://chatgpt.com/*` 权限、Web Accessible Resources 与后台防休眠脚本。
3. `extension/src/storage/preferences.ts`、`extension/src/protocol/{schemas,encoder,prompt}.ts`：扩展 `WebModelPlatform` 类型、平台偏好持久化及协议提示词防 Canvas 劫持约束。
4. `extension/src/adapter/chatgpt/{index,selectors,reader,sender,model-picker,adapter}.ts` & `extension/src/adapter/index.ts`：完整实现 ChatGPT Web 平台适配器。
5. `extension/src/adapter/common/{dom,supported-pages,attachment-sender,image-uploader}.ts`：打通页面路由白名单、思考块排除与大载荷 `.txt`/多模态附件上传。
6. `extension/entrypoints/chatgpt.content.ts`：挂载 `DomChatGptAdapter`、`InPageWorkbenchHost`、`HostFocusGuard`、`NativeDomCompactor` 与消息命令路由。

### Phase 2 — 工作台交互、模型记忆、DOM 压缩与 `gcb-dock` 全对齐
1. `extension/src/adapter/common/{native-dom-compactor,sidebar-conversations,turn-editor,model-picker}.ts` & `extension/src/inpage/navigation-guard.ts`：打通 V7 原生 DOM 压缩、侧边栏会话同步、历史消息内联编辑重跑、Radix 模型选择器桥接与活跃任务切页守卫。
2. `extension/src/background/tab-adapter.ts`、`extension/src/agent/session-manager.ts` & `extension/src/sidepanel/feedback-model.ts`：打通多标签页路由发现、后台 Worker Tab 池创建与会话级模型记忆。
3. `extension/src/workbench/{chatgpt-platform-ui,sidebar-model,session-sync,dock-workbench-ui,at-file-suggest-ui,workbench-state}.ts`、`extension/entrypoints/workbench/main.ts` & `extension/entrypoints/setup/ui.ts`：工作台三通道切换器、连接视图分组与 Setup 控制中心支持。
4. `extension/src/subagent/dock-dispatcher.ts` & `host/src/mcp_server/{browser_launcher.rs,mod.rs}`：V8 `gcb-dock` 外部代理 `target: "chatgpt"` 调度与冷启动 URL 解析。
5. `extension/tests/v10_chatgpt_web_support.test.ts`（及现有多平台测试集回归）：覆盖全链路单元测试与构建校验。

---

## 五、自动化验证与验收标准

1. **静态类型与构建校验**：
   * `cd extension && npm run typecheck` 零错误通过；
   * `cd extension && npm run build:chatgpt` 或 `npm run build:all` 产出的 `.output/chrome-mv3/manifest.json` 包含 `https://chatgpt.com/*` 并通过统一单入口 `.output/chrome-mv3/content-scripts/page.js` 挂载 `DomChatGptAdapter`（默认 `npm run build` / `build:google` 不含 `chatgpt.com` 权限与代码）；
   * `cd host && cargo test --lib` 编译与单测通过。
2. **Vitest 全量与专项单测矩阵（`tests/v10_chatgpt_web_support.test.ts`）**：
   * URL 白名单与 `deriveChatGptConversationKey`（覆盖 `/`、`/c/<uuid>`、`/g/<proj>/c/<uuid>`，拦截 `/gpts`、`/settings`、`/share/*`、`/codex`）；
   * ProseMirror `#prompt-textarea` 写入（同时存在隐藏 `<textarea>` 时精准命中可见编辑器，且绝不误触右侧语音按钮）；
   * `DomChatGptAdapter` 流式状态、`<article>` 多段回复聚合、`Thought for Ns` 思考块剥离、`~50ms` 闭合 `gcb` 快路径、`conv:new` → `chatgpt:c:<id>` 路由升级不丢签名、限流横幅与 `retryLastTurn`；
   * `> 16 KiB` 附件直传与失败自动内联回退；
   * Radix UI 指针序列模型枚举与切换；
   * V7 `NativeDomCompactor` 折叠前后 `readChatGptSnapshot` / `readChatGptTranscript` 完全一致；
   * 工作台三通道分段切换器 Enhancer 与 `resolveDockTargetPlatform('chatgpt')` 路由验证。
