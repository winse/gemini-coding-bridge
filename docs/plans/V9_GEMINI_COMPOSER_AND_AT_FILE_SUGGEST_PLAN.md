# V9 Gemini 输入框全能力打通与 `@` 本地文件智能建议（Suggest & Context Hydration）执行计划

* **状态**：已完成 P0–P3 全阶段编码落地与 Rust + Vitest + Chrome 实景验证（基于 `v0.2.3`）
* **日期**：2026-12-15
* **落库路径**：`docs/plans/V9_GEMINI_COMPOSER_AND_AT_FILE_SUGGEST_PLAN.md`
* **核心聚焦**：
  * **第一层（Gemini 输入框全能力底座）**：将 GCB 对 Gemini 输入框的操控从“整框覆盖并盲点发送（`populateComposer`）”升级为**光标级双向精细交互控制器**，补齐多格式文件（图片 / PDF / 代码 / Markdown / JSON / CSV / TXT）挂载与后台静默预热、Gemini 原生输入栏工具（`Canvas` / `Deep Research` 等）嗅探桥接、语音听写与 `/` 斜杠命令补全，并在 **Gemini 原生网页输入框（`input-area-v2`）** 与 **GCB 工作台输入框（`.wb-composer` 及历史消息内联编辑框）** 双端对齐体验；
  * **第二层（`@` 符号 Suggest 本地文件与零轮次上下文水合）**：在上述输入框底座之上，复用并扩展 `gcb-host` 常驻内存索引 `WorkspaceIndexManager`，在**工作台主输入框**、**历史消息/排队编辑框**与**Gemini 原生网页 `rich-textarea`** 三处统一实现 `< 5ms` 毫秒级 `@` 本地文件/目录模糊建议、目录 `Tab` 级联展开、行号区间切片（`@path:L1-L2`），以及提交时的自动内容预注入 / 原生附件挂载，彻底省去模型首轮盲调 `read_files` 的往返开销。

---

## 一、背景、源码级现状审计与核心缺口

对照当前仓库（`v0.2.3`，`938059f`）源码穿透审计，现有输入框链路存在四大结构性缺口与八项潜在耦合陷阱：

### 1.1 四大结构性能力缺口

1. **Gemini 原生输入框仅有“整框批处理覆盖”，缺乏光标级交互与页内伴随能力**：
   * `extension/src/adapter/common/payload.ts`（`populateComposer`）通过 `selectNodeContents` 全选整个 `rich-textarea [contenteditable="true"][role="textbox"]` 后覆盖全文；缺少光标前词法片段读取、光标视口矩形定位（`Range.getClientRects()`）与局部 `Range` 无损替换能力。
   * 当工作台处于 `hidden` 或 `split` 模式时，用户在 `https://gemini.google.com/*` 原生输入框打字完全脱离 GCB，既看不到当前绑定工作区，也无法直接在原生直聊中 `@` 引用本机代码与文档。
2. **工作台 `.wb-composer` 相比 Gemini 原生输入框能力残缺**：
   * `extension/src/workbench/composer-images.ts` 硬编码 `f.type.startsWith('image/')`，导致工作台输入框无法像 Gemini 原生输入框那样通过 `+`、拖拽或粘贴挂载 PDF、代码、`.md`、`.json`、`.csv`、`.txt` 等非图片文件（尽管底层 `attachment-sender.ts` 已具备 `input[type="file"]` / `DataTransfer` 上传能力）。
   * Gemini 原生输入栏左下角的 `Tools / 工具`（如 `Canvas`、`Deep Research` 等开关）、语音听写以及行首 `/` 内置快捷命令（`ui.ts:4126` 已支持 `/compact`、`/undo`、`/review`、`/agents`、`/mcp` 执行但无视觉提示）均缺少输入框级交互入口。
3. **占位符已承诺 `@文件路径 提及`，但实际零 Suggest 与零预读**：
   * `extension/entrypoints/workbench/ui.ts:8529` 占位符已写出 `支持并行子代理拆解、@文件路径 提及`，且 `extension/src/workbench/markdown.ts:1062` 已支持将 `@tok` 渲染为 `.md-file-mention` 胶囊；
   * 但无论在 `.wb-composer`、`message-editor-ui.ts` 还是原生 `rich-textarea` 中输入 `@`，均无任何本地文件候选浮层，提交后也未预读文件内容，导致 Agent 模式首轮必须额外消耗 1 轮 `read_files`（而在原生直聊模式下云端 Gemini 完全无法读取该路径）。
4. **`gcb-host` 已有强悍常驻索引，但未暴露击键级低延迟 Suggest 与安全水合 RPC**：
   * `host/src/filesystem/index.rs` 的 `WorkspaceIndexManager` 已内置并行 `ignore::WalkBuilder`、`.gitignore` + `.gcbignore` + `is_sensitive_relative_path` 过滤、`git status --porcelain` 活跃标记（`git_active`）、会话访问热度（`frecency`）与 `fuzzy_subsequence_score`，但目前仅供工具执行层调用，缺少面向前端实时输入的专用只读 RPC。

### 1.2 源码穿透审查锁定的 8 项耦合陷阱与根治方案（G1–G8）

| 编号 | 耦合源码位置 | 潜在故障与风险表现 | V9 根治设计 |
| :--- | :--- | :--- | :--- |
| **G1** | `history-sync.ts:153,212` & `turn-editor.ts:585` | `classifyDomUserTurn` 会截取 `[用户需求]` 之后或 `[用户追问]` 至 `[本轮标识]` 之间的全部文本还原工作台聊天气泡；若直接拼入预读代码块，刷新或历史同步时**数万字源码会直接灌进用户聊天气泡**，且历史消息「编辑重跑」时旧文件块无法剥离替换。 | 定义机器定界块 `[GCB_MENTION_CONTEXT_START] ... [GCB_MENTION_CONTEXT_END]`：首轮置于 `[用户需求]` 之上，续轮/插队置于用户正文与 `[本轮标识]` 之间；同步升级 `history-sync.ts`（截断剥离）、`turn-editor.ts`（重跑剥旧换新）与 V7 `native-dom-compactor.ts`（原生页折叠为 `📎 已预加载 N 个 @提及文件` 胶囊）。 |
| **G2** | `transport.rs` & `client.ts:7`（`256 KiB` 帧硬顶） | 用户单次 `@` 多个大文件或通过原生页挂载 `> 200 KiB` 的 PDF/高清图片时，单次 JSON-RPC 返回会直接撞击 Chrome Native Messaging **`256 KiB` 单帧硬上限**导致管道报错断连。 | ① `workspace.resolve_mentions` 服务端硬限单响应 `≤ 160 KiB`（单轮全文水合预算 `≤ 64 KiB`，超预算文件自动降级为 `outlineOnly` 符号大纲 + `sha256`）；② 原生附件二进制读取新增 `32 KiB` 分片流式 RPC `workspace.read_file_chunk`（支持最大 `10 MB` 文档/图片）。 |
| **G3** | `gemini.content.ts` 原生输入框 `Enter` 同步提交竞态 | 在 Gemini 原生网页输入 `@file` 后若等到按 `Enter` 才异步拉取文件并注入预览（原生上传结算需 `300ms～1.5s`），原生键盘事件早已同步把纯文本发出，导致附件漏挂。 | 采用 **「选中即后台预热挂载 + 提交捕获门禁」双保险**：`@` 菜单确认瞬间即静默构造 `File` 挂入原生预览栏；若手敲 `@path` 或预热未结算即按 `Enter`/点发送，在 `capture: true` 阶段拦截事件，待挂载结算完成后自动放行发送；删除 `@token` 时联动移除对应预览芯片。 |
| **G4** | `image-prewarm.ts`、`image-uploader.ts` & `focus-guard.ts` | 现有图片预热器仅统计全局 `uploader-file-preview` 总数；混入 PDF/代码芯片后会互相误算 `previewDelta` 甚至误删彼此，且后台挂载若不走 `HostFocusGuard` 会抢夺工作台焦点。 | 升级为按芯片文件名与类型精准对账的统一附件管道 `composer-attachments.ts` + `attachment-prewarm.ts`，所有宿主页后台 DOM 操作强制包裹在 `v0.2.3` 的 `HostFocusGuard.run` / `runWithTemporaryHostFocus` 内，确保工作台零丢焦点，并兼容插队/排队延迟挂载策略。 |
| **G5** | `main.ts` / `loop.ts` 排队消息（`followUpQueue`）时效性 | 任务运行中用户在排队队列写入 `@src/foo.ts` 时，若入队瞬间即提前读取文件，等当前轮修改完 `foo.ts` 再出队发送时，预注入的源码与 `expectedHash` 已过期失真。 | 严格执行 **JIT（出队即时水合）原则**：排队消息入队与队列内编辑仅保存原始 `@path` 文本，直到 `AgentRuntime` 真正出队构造发送载荷的时刻才调用 `workspace.resolve_mentions` 获取最新磁盘内容与 `sha256`。 |
| **G6** | `<textarea>` 光标坐标盲区 & Windows 路径粘贴 | `Range.getBoundingClientRect()` 在工作台 `<textarea>` 中返回全 `0`；且 Windows 开发者常粘贴 `host\src\rpc.rs` 或带盘符绝对路径 `E:\repo\host\src\rpc.rs`。 | ① 实现零依赖离屏镜像测量器 `measureTextareaCaretRect` 精准追踪多行光标并自动上下翻转防越界；② `@` 后输入或粘贴 `\` 自动归一为 `/`，粘贴属于当前授权工作区内的绝对路径自动裁剪为相对 `@path`。 |
| **G7** | 工作台 `@Connector` 缺失 & AI Studio 双通道一致性 | 工作台内同样受 ADR-10 支持调用 Gemini 云端 `@Connector`（`@Gmail`、`@Google Drive` 等），不能只做本地文件而丢掉云端连接器补全；且工作台附件与水合需兼容 AI Studio 通道。 | ① 工作台 `@` 浮层采用统一三分组（`活跃子代理` / `本地文件与目录` / `Gemini 云端 @扩展`），外加行首 `/` 斜杠命令补全；② 确保工作台多格式附件与 `@` 水合在 **Gemini Web 与 AI Studio 双通道** 100% 可用。 |
| **G8** | 多文件夹项目路由对齐 & 不存在路径容错 | 多文件夹项目（`LocalProjectRecord`）中若 `@` 语法与 `prompt.ts:220` 的 `"folder": "<文件夹名>"` 约定脱节，模型后续读写会报 `FILE_NOT_FOUND`；用户写“请新建 `@src/new.ts`”时绝不能报错阻断。 | ① 多文件夹项目非主目录统一补全为 `@<folderName>/relative/path`，水合块头显式标注 `folder="<folderName>" | path="relative/path"`；② 不存在的路径、npm `@scope/pkg`、装饰器 `@Component` 静默标记 `unresolved` 原样保留，零弹窗阻断。 |

---

## 二、五大安全与架构红线（实施硬约束）

1. **红线 A — 严守 MV3 跨源特权隔离（绝不放宽 `gcb:ui-action` 鉴权）**：
   * `extension/entrypoints/background.ts` 对 `gcb:ui-action` 的 `isTrustedExtensionUiSender(sender)` 校验保持原样不动，确保宿主网页脚本绝无可能调用任何特权 Action。
   * 原生网页 Content Script（`gemini.content.ts`）仅能通过专用最小权限信道 **`gcb:composer-bridge`** 请求文件建议与受控附件分片，Background 侧强制校验 `isTrustedModelTabSender(sender)`（`frameId === 0` + 官方受支持域名）+ 目标工作区 `allowSendToGemini === true` + `is_sensitive_relative_path` 拦截；页内伴随栏与浮层挂载于 **`attachShadow({ mode: 'closed' })`** 内，且触发文件内容水合的操作必须源自真实用户交互（`event.isTrusted`）。
2. **红线 B — Trusted Types 合规与 Quill / `contenteditable` 无损编辑**：
   * Gemini Web 启用严格 CSP Trusted Types，所有页内与扩展 DOM 构造**严禁使用 `innerHTML`**（纯 `createElement` + `textContent`）。
   * 对原生 `rich-textarea` 做 `@query` 局部补全时，必须精确定位目标 `Text` 节点 `Range`，在 `runWithTemporaryHostFocus` 保护下优先调用 `document.execCommand('insertText', false, replacement)` 并派发冒泡 `InputEvent`，保证 Quill Delta 与 Angular `ControlValueAccessor` 同步更新，严禁给 `inputEl.textContent` 整体赋值以免破坏多行 `<p>` 结构或清空已挂载的原生附件芯片。
3. **红线 C — 坚守 ADR-10，本地 `@file` 与云端 `@Connector` 丝滑共存**：
   * 在 Gemini 原生输入框中，当标签页已绑定 GCB 工作区时默认激活 GCB `本地文件` 浮层并在 `capture: true` 阶段接管上下键/`Tab`/`Enter`；浮层顶栏提供 **`本地文件 (GCB)` | `Gemini @扩展`** 分段切换（快捷键 `Alt+@` 或点击切换），切至原生扩展或未绑定工作区时完全放行底层 `.cdk-overlay-pane` 的 `@Gmail` / `@Google Drive` / `@YouTube` 菜单。
4. **红线 D — DOM 快照与 V7 折叠器 100% 零污染**：
   * 页内挂载的伴随栏与建议浮层宿主统一标记 `data-gcb-ui="true"`，由 `isInsideGcbUi(el)` 自动过滤，绝不混入 `reader.ts`、`display.ts`、`turn-editor.ts` 的消息提取。
5. **红线 E — 模块化 Enhancer 解耦（禁止膨胀巨型单文件）**：
   * 严禁向 `entrypoints/workbench/ui.ts`（383 KB）或 `src/agent/loop.ts`（310 KB）堆砌大段 UI 与解析代码；所有新增能力均按职责拆分为独立模块并通过组合式 Enhancer / Hook 接入（同时单次远程提交单批 payload 控制在安全体积以内）。

---

## 三、总体架构与核心子系统设计

```text
┌──────────────────────────────────────────────────────────────────────────────┐
│ 双端输入表面 (Dual Composer Surfaces)                                         │
│  ├─ 工作台输入框 (.wb-composer / 排队编辑框 / message-editor-ui 历史内联编辑)  │
│  └─ Gemini 原生网页输入框 (input-area-v2 / rich-textarea + Closed Shadow 栏)  │
└───────────────────┬──────────────────────────────────────┬───────────────────┘
                    │ 共享词法解析 / 浮层交互                 │ 多格式附件 / 原生工具桥接
                    ▼                                      ▼
┌────────────────────────────────────────┐  ┌──────────────────────────────────┐
│ 共享 @Suggest 与 /命令引擎               │  │ Gemini 输入框精细交互与附件底座    │
│  ├─ at-mention-parser.ts (边界/:行号)  │  │  ├─ composer-controller.ts       │
│  ├─ textarea-caret.ts (<textarea>镜像) │  │  ├─ composer-attachments.ts      │
│  └─ at-file-suggest-ui.ts (LRU/IME)    │  │  ├─ attachment-prewarm.ts        │
└───────────────────┬────────────────────┘  │  └─ composer-tools.ts (Tools桥接)│
                    │                       └──────────────┬───────────────────┘
                    ▼                                      ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│ Background Service Worker                                                    │
│  ├─ gcb:ui-action (扩展页特权信道) & gcb:composer-bridge (受限 Content 信道)   │
│  └─ mention-hydration.ts (提交 / JIT 出队水合、[GCB_MENTION_CONTEXT] 封装)    │
└───────────────────────────────────────┬──────────────────────────────────────┘
                                        │ Native Messaging JSON-RPC (≤ 256 KiB/帧)
                                        ▼
┌──────────────────────────────────────────────────────────────────────────────┐
│ Rust `gcb-host` (`host/src/filesystem/{index,suggest,read}.rs` + `rpc.rs`)   │
│  ├─ `workspace.suggest_files`   : < 5ms 内存索引五级打分 + 目录 `/` 下钻       │
│  ├─ `workspace.resolve_mentions`: ≤ 160 KiB 预算水合 / 行切片 / 大纲降级 / hash│
│  └─ `workspace.read_file_chunk` : 32 KiB Base64 分片流式读取 (上限 10 MB)     │
└──────────────────────────────────────────────────────────────────────────────┘
```

### 3.1 第一层：Gemini 输入框全能力底座详细规范

#### 1. Gemini 原生输入框精细交互控制器（`extension/src/adapter/gemini/composer-controller.ts`）

* **`findActiveGeminiComposer(doc)`**：在 `GEMINI_SELECTORS.composerInputs` 基础上监听 Angular SPA 会话切换导致的节点销毁重建，提供稳定的实例变更回调。
* **`readCaretTokenContext(doc, inputEl)`**：
  * 读取 `doc.getSelection()`，仅当 `anchorNode` 位于 `inputEl` 内部且 `isCollapsed` 时提取当前块级段落（`<p>` / `<div>` / 根文本流）内从段首到光标的前缀字符串及精确 DOM `(node, offset)` 锚点；
  * 通过 `range.getClientRects()` 计算光标像素矩形 `caretRect`（若当前处于空行 `<p><br></p>` `getClientRects()` 为空，则回退读取该 `<p>` 的 `getBoundingClientRect()` 左上内边距坐标）。
* **`replaceComposerTokenRange(doc, inputEl, tokenRange, replacement)`**：
  * 校验目标 `Text` 节点仍挂载于 `inputEl` 内，重建 `Selection` 精确选中 `@query` 区间；
  * 在 `runWithTemporaryHostFocus(doc, ...)` 内执行 `doc.execCommand('insertText', false, replacement)`，若宿主浏览器环境不支持则回退 `Range.deleteContents()` + 插入新 `Text` 节点 + 派发 `new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText', data: replacement })`，并将光标置于 `replacement` 末尾。

#### 2. 统一多格式附件与焦点安全预热管道（`composer-attachments.ts` + `attachment-prewarm.ts`）

* **统一附件模型 `ComposerAttachment`**：
  ```ts
  export interface ComposerAttachment {
    id: string;
    kind: 'image' | 'document' | 'code';
    name: string;           // 原始显示文件名，如 "rpc.rs" 或 "spec.pdf"
    uploadFileName: string; // 实际送入原生输入框的文件名（冷门代码后缀自动补 ".txt"，如 "rpc.rs.txt"）
    mimeType: string;
    dataUrl: string;
    sizeBytes: number;
    sourcePath?: string;    // 若来自本地工作区 @引用，记录相对路径
  }
  ```
* **芯片文件名级精准对账**：
  * 提取原生预览芯片（`uploader-file-preview`、`file-preview-chip`、`ms-file-preview`、`ms-image-preview`）上的文件名文本/属性与缩略图特征，避免图片附件、PDF/代码附件与 V7 大结果 `.txt` 附件互相干扰计数或误删；
  * 全面对接 `v0.2.3` 的宿主页焦点守护（`HostFocusGuard`）以及生成运行期间的延迟挂载机制（避免模型流式生成中提前塞入原生输入框被清空或打断）。

#### 3. Gemini 原生输入栏工具嗅探桥接与工作台能力对齐（`composer-tools.ts` + `composer-capabilities-ui.ts`）

* **原生工具状态桥接（`composer-tools.ts`）**：
  * 只读嗅探 Gemini `input-area-v2` 内当前已激活的原生模式芯片（如 `Deep Research`、`Canvas`、`Imagen`、`Veo`），以及通过无闪烁隐形菜单探测可用工具列表并支持点击切换/取消。
  * **协议防冲突保护**：当工作台处于 `Edit` / `Agent` 多轮工具编码模式且检测到原生页开启了会劫持输出格式的 `Deep Research` 时，在工作台输入框上方给出醒目一键关闭提示，防止模型无法按约输出 ```` ```gcb ```` 协议块。
* **工作台 `.wb-composer` 全能力栏（`composer-capabilities-ui.ts`）**：
  * **`+` 综合附件按钮**：升级原 `+ 图片` 为多功能 `+` 菜单——① `添加文件或图片`（支持多选常见文档/代码/图片，同步放开 `.wb-composer` 全局粘贴与拖拽支持）、② `引用本地工作区文件 (@)`（直接插入 `@` 并唤起文件建议浮层）；
  * **混合附件预览带**：图片继续支持缩略图、预热状态角标与点击大图 Lightbox；文档与代码附件展示后缀徽章、文件名、格式化体积及移除按钮；支持仅挂附件无文本时自动补全 `请查看附带的文件。`；
  * **语音听写与 `/` 斜杠命令提示**：提供可选麦克风语音输入按钮（基于浏览器原生 Web Speech API 流式追加草稿，不可用环境自动隐藏），并在行首输入 `/` 时弹出 `/compact`、`/undo`、`/review`、`/agents`、`/mcp` 快捷命令说明浮层。

#### 4. Gemini 原生网页页内输入伴随栏（`extension/src/inpage/gemini-composer-enhancer.ts`）

* **生命周期联动**：仅当 `isLiveModelPageSupported('gemini', ...)` 为真且 `inPageWorkbench.getMode() !== 'full'` 时激活；切入 `full` 全屏工作台时自动挂起零开销，SPA 路由切换对话时自动清理旧会话待发状态并重绑新输入框。
* **极简伴随栏交互（Closed Shadow DOM）**：
  * 紧贴 `input-area-v2` 顶部外沿渲染单行高信噪比控制条：
    * **工作区选择胶囊**：`GCB · <当前项目名> ▾`（下拉秒切已授权工作区；无授权工作区时点击通过受控桥接提示打开配置/授权）；
    * **`@` 快捷按钮 & 待发文件芯片带**：展示当前消息已引用的本地文件胶囊（如 `rpc.rs:180-245 ✓`、`arch.png ✓`，可点击 `×` 同步撤下原生预览附件）；
    * **一键转工作台执行**：`转工作台 Agent ↗` 按钮，将当前原生输入框已敲好的草稿文本与 `@` 引用无损移交至工作台主输入框（同时清理原生草稿防重发）并展开工作台。

---

### 3.2 第二层：`@` 符号 Suggest 本地文件与上下文水合详细规范

#### 1. `@` 词法触发规则与路径清洗（`extension/src/workbench/at-mention-parser.ts`）

* **前导边界白名单**：`@` 位于索引 `0`，或前一字符属于空白符（`\s`）、左定界符（`(`、`[`、`{`、`"`、`'`、`（`、`【`、`《`）、中英文标点（`,`、`;`、`:`、`、`、`。`、`，`、`：`、`；`、`！`、`？`）或 **任意 CJK 统一表意文字**（使 `分析一下@host/src/rpc.rs` 无需手敲空格即可自然触发）。
* **反误触黑名单**：
  * 前一字符为 `[A-Za-z0-9._+-]` 时不触发（100% 屏蔽邮箱 `user@example.com`、Git 地址 `git@github.com`、Rust 绑定 `x @ 1..=5`）；
  * 光标处于奇数个 ```` ``` ```` 围栏代码块内部时不自动触发（除非用户按 `Ctrl+Space` 显式唤起）；
  * `@` 后紧跟空白符即判定非提及。
* **动态归一化与行号后缀提取**：
  * 自动把查询串中的 `\` 归一化为 `/`；若查询串前缀匹配当前已绑定工作区的本地绝对根路径（大小写与盘符归一），自动剥离根路径前缀转为工作区相对路径；
  * 尾部匹配 `(?::(\d+)(?:-(\d+))?|#L(\d+)(?:-L?(\d+))?)$` 提取可选 `{ startLine, endLine }`，送入 `suggest_files` 时仅传纯净文件路径前缀，用户确认补全时自动保留原行号后缀；
  * 若选中的文件路径含空格，补全落框时自动格式化为 `@"path with spaces/file.ts" `，无空格路径补全为 `@relative/path `（目录下钻时补全为 `@relative/dir/` 不加尾空格）。

#### 2. Rust `gcb-host` 毫秒级检索与安全水合 RPC（`host/src/filesystem/suggest.rs` & `rpc.rs`）

1. **`workspace.suggest_files`**：
   * **请求**：`{ workspaceIds: string[], query: string, limit?: number (默认 24, 上限 50), includeDirs?: boolean (默认 true) }`。
   * **多文件夹支持**：当传入多个 `workspaceId`（对应多文件夹项目，首个为主目录）时，支持以 `<folderName>/subquery` 限定特定子文件夹，并在返回项中携带 `{ workspaceId, folderName, isPrimaryWorkspace }`。
   * **五级复合排序算法（纯内存无磁盘阻塞）**：
     * **空查询（`@`）**：按 `(frecency * 60.0) as i64 + (git_active ? 350 : 0) + mtime_recency_bonus(0..200) + root_entry_bonus(120)` 降序，让用户刚敲下 `@` 就立刻看到本会话刚读改过或 Git 正在改的热点文件；
     * **目录层级浏览（`query` 以 `/` 结尾，如 `host/src/`）**：严格过滤出该目录下的直接子项（直接子目录置顶，同级按 `git_active` + 字母序排列），实现终端级 `Tab` 连续目录导航；
     * **模糊路径查询（如 `rpc`、`wb/ui`、`index.rs`）**：
       1. 文件名（basename）精确相等：`+2000`
       2. 文件名前缀匹配：`+1400`
       3. 跨目录分段前缀匹配（如 `wb/ui` 依次匹配 `workbench/ui.ts` 各段首前缀）：`+1100`
       4. 完整相对路径连续子串匹配：`+800`
       5. 子序列模糊匹配（复用 `index.rs` 的 `fuzzy_subsequence_score`）：`+score`
       * 统一叠加：`git_active (+300)` + `frecency (+0..400)` - `is_likely_test_path (-100)` - 路径深度微调，同时计算命中字符在 `relativePath` 上的 UTF-16 索引数组 `matchIndices` 供前端高亮。
     * **冷索引无感降级**：若大型仓库首次尚未完成索引预热，立即异步触发 `warm_workspace_async` 并先基于快速浅层扫描返回首批结果，绝不阻塞 UI 线程。

2. **`workspace.resolve_mentions`**：
   * **请求**：`{ workspaceIds: string[], mentions: MentionTarget[], maxFullFileBytes?: 32768, maxTotalInlineBytes?: 65536 }`。
   * **安全校验**：逐项通过 `safe_path.rs`（防 `..` 与越界软链）及 `is_sensitive_relative_path`（拦截 `.env*`、私钥、凭据文件）；若来自原生页 `gcb:composer-bridge` 调用，额外强制校验对应工作区 `allowSendToGemini == true`。
   * **预算控制与分级返回（单帧总 JSON 硬限 `≤ 160 KiB`）**：
     * **带行号切片（`:start-end`）**：精确读取目标行区间（单切片上限 `32 KiB`），返回 `kind: "line_slice"`、起止行号、总行数与整文件 `sha256` hash；
     * **常规文本/代码文件（`≤ 32 KiB` 且累计未超 `64 KiB`）**：返回 `kind: "inline_text"`、UTF-8 文本、总行数与 `sha256` hash，并调用 `index_mgr.record_access` 累加访问热度；
     * **超大文本文件或超预算降级**：自动复用 `filesystem/read.rs` 的符号大纲提取器返回 `kind: "outline"`（函数/结构体/类定义行列表 + 总行数 + `sha256` hash），提示模型按需用 `read_files` 读取具体行区间；
     * **目录（`isDir`）**：返回 `kind: "directory"` 及 `depth = 2` 紧凑子文件清单（上限 80 项）；
     * **图片 / 二进制文档（PNG/JPG/WEBP/GIF/PDF 等）**：返回 `kind: "attachment_ref"`（含 `mimeType`、`sizeBytes`、`workspaceId`、`relativePath`），不塞入文本信封，由前端走分片读取转为多模态/文档附件；
     * **未命中路径**：返回 `kind: "unresolved"`，前端原样保留用户文本。

3. **`workspace.read_file_chunk`**：
   * **请求**：`{ workspaceId: string, relativePath: string, offsetBytes: number, maxBytes?: 98304 }`（`96 KiB` 原始字节 Base64 编码后约 `128 KiB`，远低于 `256 KiB` 单帧上限；单文件最大允许 `10 MB`），供扩展端安全组装 `File` / `DataUrl`。

#### 3. 双端 `@` 浮动菜单 UI 与交互状态机（`extension/src/workbench/at-file-suggest-ui.ts`）

* **三分组候选结构**：
  1. **`活跃子代理`（仅工作台内当前会话存在 Subagent 时展示）**：如 `@sub-1`（角色徽章 + 状态 + 标题），无缝承接 `@subagent-id <指令>` 定向操控；
  2. **`本地文件与目录`（核心主分组）**：文件类型图标 + **文件名（按 `matchIndices` 高亮命中字符）** + 浅灰父目录路径（多文件夹项目显示 `<folderName>/` 标签）+ 右侧 `M`（Git 变更标记）与紧凑文件大小；
  3. **`Gemini 云端 @扩展`（工作台低优先级兜底分组 / 原生页顶栏切换标签）**：内置常见连接器提示（`@Google Drive`、`@Gmail`、`@Google Docs`、`@YouTube`、`@GitHub`），选中后原样补全为云端连接器语法。
* **键盘、鼠标与输入法细节**：
  * 中日韩输入法 `event.isComposing === true` 期间跳过 `Enter` / `ArrowUp` / `ArrowDown` 拦截，`compositionend` 后即时刷新检索；
  * `ArrowUp` / `ArrowDown` 循环移动高亮并 `scrollIntoView({ block: 'nearest' })`；
  * `Tab` 键智能行为：高亮项为**目录**时补全 `@dir/` 并留在弹窗内立即加载该目录子项；高亮项为**文件/子代理/连接器**时与 `Enter` 一致直接完成补全；
  * 内置按 `(workspaceIdsKey, query)` 索引的 `LRU(32)` 前端短期缓存（TTL `5s`）与递增 `requestSeq` 乱序丢弃保护，保证连续快敲零抖动。

#### 4. 全通道水合协议封装与无污染还原（`mention-hydration.ts`）

* **工作台 Agent 模式水合定界格式**：
  ```text
  [GCB_MENTION_CONTEXT_START]
  [用户 @提及预加载上下文（以下内容与 sha256 均实时取自本地磁盘；常规修改可直接复用 sha256 调用 edit_files，无需重复调用 read_files）]
  --- @host/src/rpc.rs (lines 180-245 of 1420, sha256="...") ---
  180 | "hello" => self.handle_hello(params),
  ...
  --- @extension/entrypoints/workbench/ui.ts (383.0 KiB, 9449 lines, sha256="...", 大文件仅预载符号大纲，需细节请按行号 read_files) ---
  ...
  [GCB_MENTION_CONTEXT_END]
  ```
  * **首轮（`buildInitialTaskPrompt`）**：插入在 `[输出格式示例]` 之后、`[用户需求]` 之前；若本轮总载荷 `> 16 KiB` 且开启了 V7 `largePayloadAsAttachment`，优先将预加载上下文合并至 `.txt` 附件通道以保持原生富文本输入框极速响应；
  * **续轮 / 插队 / 排队 JIT 出队 / 历史编辑重跑**：插入在用户自然语言正文之后、`[本轮标识] v=1 |` 之前；若 `@` 命中了本地图片（如 `@docs/assets/ui.png`），自动流式拉取拼装为 `ComposerAttachment(kind='image')` 走原生多模态图片上传，并在工作台聊天气泡顶部展示图片缩略图；
  * **三处同步剥离与折叠**：
    1. `history-sync.ts`（`classifyDomUserTurn`）：遇到 `[GCB_MENTION_CONTEXT_START]` 立即截断提取，保证工作台用户消息气泡 100% 干净；
    2. `turn-editor.ts`（`buildUpdatedPromptText`）：重跑编辑历史消息时先剥离旧 `[GCB_MENTION_CONTEXT_START]...[GCB_MENTION_CONTEXT_END]`，再写入按新文本重新水合的上下文块；
    3. `native-dom-compactor.ts`：对历史轮次中的该定界块自动做零高度无损 CSS 折叠，显示 `📎 GCB @提及预加载上下文 · 点击展开` 胶囊。
* **工作台时间线 `.md-file-mention` 交互增强**：
  * 为气泡内渲染的 `.md-file-mention` 胶囊增加悬浮完整路径提示；若该文件存在于当前会话右侧 `Diff` 面板变更列表中，点击胶囊直接展开右侧 `Diff` 面板并滚动定位至该文件。

---

## 四、分阶段实施清单（P0 $\rightarrow$ P3）

### Phase P0：Gemini 输入框交互控制器、统一多格式附件预热与原生工具桥接

* **目标**：夯实双端输入框控制底座，打通 `rich-textarea` 光标级局部读写、多格式文件上传预热与工作台 `.wb-composer` 全能力栏。
* **涉及文件**：
  * `extension/src/adapter/gemini/composer-controller.ts`（新建：`rich-textarea` 光标词法探测、像素锚点定位、局部 `Range` 无损替换、SPA 换页重绑）
  * `extension/src/adapter/common/composer-attachments.ts` & `extension/src/workbench/attachment-prewarm.ts`（新建：统一多格式 `ComposerAttachment`、芯片文件名级精准增删对账、冷门代码后缀 `.txt` 安全包装、`HostFocusGuard` 焦点保护后台预热）
  * `extension/src/adapter/gemini/composer-tools.ts`（新建：Gemini 原生输入栏 `Canvas` / `Deep Research` 等激活态嗅探、切换与 Agent 模式防冲突提示）
  * `extension/src/workbench/composer-capabilities-ui.ts` & `extension/entrypoints/workbench/composer-capabilities.css`（新建：工作台 `+` 综合菜单、混合图片/文档预览条、原生工具联动胶囊、Web Speech 语音听写与行首 `/` 斜杠命令补全）
  * `extension/entrypoints/workbench/main.ts` & `extension/src/runtime-messages.ts`（接入多格式附件提交与原生工具状态同步）

### Phase P1：Rust `gcb-host` 毫秒级 Suggest / 水合 / 分片读取 RPC 与安全桥接信道

* **目标**：在本地 Host 实现 `< 5ms` 模糊文件检索、`≤ 160 KiB` 安全预算水合与分片二进制读取，并在扩展后台打通双端鉴权信道。
* **涉及文件**：
  * `host/src/filesystem/suggest.rs`（新建：空查询热点排序、目录 `/` 级联过滤、五级模糊路径打分、`matchIndices` 计算、分级水合与大文件 `outlineOnly` 降级）
  * `host/src/filesystem/mod.rs`、`host/src/filesystem/read.rs` & `host/src/rpc.rs`（注册 `workspace.suggest_files`、`workspace.resolve_mentions`、`workspace.read_file_chunk`；强制执行 `allowSendToGemini`、`is_sensitive_relative_path` 与帧体积上限校验）
  * `extension/src/native/client.ts`（新增上述 3 个 RPC 的强类型封装与流式分片组装工具函数）
  * `extension/src/background/ui-actions-workspace.ts` & `extension/entrypoints/background.ts`（扩展页走 `gcb:ui-action`；模型页 Content Script 注册严格鉴权的只读信道 `gcb:composer-bridge`）

### Phase P2：工作台主输入框、排队编辑框与历史内联编辑框 `@` Suggest 落地

* **目标**：在工作台全部输入入口跑通丝滑的 `@` 本地文件 / 子代理 / 云端扩展三分组智能补全及时间线文件胶囊联动。
* **涉及文件**：
  * `extension/src/workbench/at-mention-parser.ts` & `extension/src/workbench/textarea-caret.ts`（新建：词法边界与反误触规则、Windows `\` 与绝对路径归一化、`:L1-L2` 切片解析、`<textarea>` 离屏镜像光标坐标测量）
  * `extension/src/workbench/at-file-suggest-ui.ts` & `extension/entrypoints/workbench/at-suggest.css`（新建：浮动建议菜单、命中字符高亮、`Tab` 目录连续下钻、IME `isComposing` 守卫、`LRU(32)` 缓存）
  * `extension/src/workbench/message-editor-ui.ts`、`extension/src/workbench/markdown.ts` & `extension/entrypoints/workbench/main.ts`（主输入框、排队消息编辑框与历史重跑编辑框统一挂载 `@` Suggest；`.md-file-mention` 点击联动右侧 Diff 定位）

### Phase P3：Gemini 原生网页输入框页内增强 + 全通道 JIT 上下文水合闭环

* **目标**：完成 Gemini 原生网页输入框的 `@` 本地文件建议与防竞态自动挂载，以及工作台全提交通道（含 `followUpQueue` 出队 JIT 与历史重跑）的上下文预注入闭环。
* **涉及文件**：
  * `extension/src/inpage/gemini-composer-enhancer.ts` & `extension/entrypoints/gemini.content.ts`（新建并挂载：Closed Shadow DOM 伴随栏、工作区快切、`@` 本地文件浮层、选中即后台预热挂载原生附件、捕获期 `Enter`/发送防竞态门禁、`Alt+@` 切换原生 `@Connector`、一键带草稿转入工作台执行）
  * `extension/src/protocol/mention-hydration.ts`、`extension/src/protocol/prompt.ts` & `extension/src/agent/loop.ts`（在 `startTask`、`continueTask`、`steer`、`editAndRerun` 及 `followUpQueue` 出队 JIT 时刻统一注入 `[GCB_MENTION_CONTEXT_START]...[GCB_MENTION_CONTEXT_END]` 并自动将 `@图片` 转为视觉附件）
  * `extension/src/storage/history-sync.ts`、`extension/src/adapter/common/turn-editor.ts` & `extension/src/adapter/common/native-dom-compactor.ts`（完成水合定界块的提取剥离、重跑替换与原生 DOM 无损折叠）

---

## 五、验证矩阵与验收标准

| 验证专项 | 自动化测试 / 验证命令 | 100% 达标验收判据 |
| :--- | :--- | :--- |
| **Host 检索、帧预算降级与跨平台编译** | `cd host && cargo test suggest` + `cargo check --target x86_64-pc-windows-gnu --all-targets` + `cargo check --target aarch64-apple-darwin --all-targets` | ① 空查询按 `frecency` + `git_active` 优先返回；② `@wb/ui` 命中 `extension/entrypoints/workbench/ui.ts` 且 `matchIndices` 精确；③ `@host/src/` 目录级联正确；④ 同时提及 20 个大文件自动降级 `outlineOnly`，单帧严格 `≤ 160 KiB`；⑤ `.env` / 私钥 / `..` 越界 100% 拦截；⑥ `read_file_chunk` 分片读取二进制文件哈希一致。 |
| **词法边界、IME、路径归一化与光标定位单测** | `cd extension && npx vitest run --minWorkers=1 --maxWorkers=2 tests/v9_at_mention_and_suggest.test.ts` | ① 句首、空格后、中文字符后 `@` 100% 触发，邮箱/Git SSH/代码块内零误触；② 粘贴 Windows `\` 与工作区内绝对路径自动归一为相对 `@path`，带空格路径自动加引号；③ `:10-30` 与 `#L10-L30` 准确解析保留；④ IME `isComposing` 期间按键零抢占；⑤ `Tab` 对目录连续下钻、对文件直接确认。 |
| **原生输入框局部替换、防竞态挂载与鉴权单测** | `cd extension && npx vitest run --minWorkers=1 --maxWorkers=2 tests/v9_gemini_native_composer.test.ts` | ① 多段落 `rich-textarea` 局部替换 `@query` 不破坏前后段落与已有附件；② 选中 `@file` 即后台预热挂载，未结算时按 `Enter` 自动门禁等待结算后发送；③ 删除 `@token` 自动移除对应预览芯片；④ `Alt+@` 丝滑切回原生 `@Gmail`；⑤ `gcb:composer-bridge` 严拒非受信任标签页与 `allowSendToGemini=false` 工作区。 |
| **全通道 JIT 水合、历史对账与重跑闭环单测** | `cd extension && npx vitest run --minWorkers=1 --maxWorkers=2 tests/v9_mention_hydration_and_sync.test.ts` | ① 常规文件预注入含真实 `sha256`，AI 首轮可直接 `edit_files`；② `followUpQueue` 排队消息在出队发送时刻才读取最新磁盘文件；③ `classifyDomUserTurn` 还原的用户气泡 100% 不含预加载源码块；④ 历史消息重跑将 `@a.ts` 改为 `@b.ts` 时旧块被干净替换为 `@b.ts` 最新内容。 |
| **工程构建、版本校验与双端实机截图验收** | `npm run build` + `node scripts/bump-version.mjs --check` + Chrome 实机双端截图 | 工作台 `.wb-composer`、历史内联编辑框、Gemini 原生输入框三处实机视觉截图核验通过，Gemini Web 与 AI Studio 双通道全量测试全绿。 |
