# 工作台对话长屏截图分享与 ImageSplice 联动实施计划

* **状态**：已实施落地并完成双仓库联合调测与三模式构建验收
* **日期**：2026-12-17
* **落库路径**：`docs/plans/WORKBENCH_LONG_SCREENSHOT_SHARE_PLAN.md`
* **涉及仓库**：
  * 主仓库：`gemini-coding-bridge`（`extension/` 工作台前端）
  * 联动应用：`image_splice`（本地源码 `E:\winsegit\image_splice`，线上地址 `https://winse.github.io/image_splice/`）
* **前置参考**：[V11_PLATFORM_PLUGIN_ARCHITECTURE_PLAN.md](./V11_PLATFORM_PLUGIN_ARCHITECTURE_PLAN.md)、[V2_WORKBENCH_AND_AGENT_LOOP_PLAN.md](./V2_WORKBENCH_AND_AGENT_LOOP_PLAN.md)

---

## 1. 背景与核心目标

当前工作台每轮回复底部仅提供 **「复制」** 纯文本/Markdown 能力，用户希望将精彩的多轮技术问答、表格对比或排查结论直接以高保真长图分享或二次剪辑标注时，只能依赖外部系统截图工具反复滚动拼接，操作割裂且容易切入顶部栏、悬停提问胶囊或底部输入框。

本次需求在工作台内构建原生、低摩擦的**长屏截图分享体验**，完整达成以下目标：

1. **入口自然融入**：在工作台每轮回复底部 `.wb-msg-actions.assistant` 中，紧邻 **「复制」** 按钮右侧新增 **「分享」** 按钮（复用 `.wb-action-icon-btn` 风格与内置 `share` SVG 图标）。
2. **工作台等宽长屏截图**：默认严格按当前工作台对话区宽度（`.wb-stream` 内容可视宽度，不含滚动条）排版截取，完整保留用户当前看到的折行、表格列宽、代码块与左右呼吸留白。
3. **默认单轮 + 滚动自动增选上下对话**：
   * 点击「分享」进入类似微信/Snipaste 的暗化选区叠加层，默认精准框选**当前这一轮对话**（用户提问气泡 + 已展开的过程步骤 + AI 最终回复）。
   * **向上滚动**自动将进入视野的上方相邻对话纳入长图选区；**向下滚动**自动将进入视野的下方相邻对话纳入长图选区，实时更新绿色选区框、尺寸与已选轮次角标。
4. **双击 / 确定一键写入剪贴板**：支持在选区内**双击**或点击悬浮控制条的 **确定（`✓`）** 按钮（以及 `Enter` / `Ctrl+C`），立即生成高清长图 PNG 写入系统剪贴板并退出截图态。
5. **点击「编辑」无缝联动 ImageSplice**：点击控制条的 **编辑** 按钮，将生成的长图直接送入 `https://winse.github.io/image_splice/` 画布开始剪接与标注（已打开过编辑器时自动在新建页签中打开，不覆盖原有编辑内容；同时保留剪贴板自动兜底）。
6. **严守 V11 架构红线**：
   * **零新增 Chrome 权限**（不申请 `<all_urls>`、`activeTab` 或 `winse.github.io` 的 `host_permissions`）。
   * **零新增第三方 npm 运行时依赖**（不引入 `html2canvas` 等笨重库，保持 `google` / `chatgpt` / `all` 三模式体积极简）。
   * **零 `innerHTML`**（纯 `createElement` / `createElementNS` / `cloneNode` / `XMLSerializer`，满足 Trusted Types 与安全规范）。
   * **零平台硬编码**（不写 `platform === 'gemini'|'chatgpt'` 分支，统一通过 `getPlatformDescriptor()` 获取平台短名）。
   * **双运行形态全兼容**（同时适配嵌入在 ChatGPT / Gemini / AI Studio 页内的 `iframe` 工作台与独立 `workbench.html` 标签页）。

---

## 2. 交互与视觉设计

### 2.1 触发入口（复制右侧新增「分享」）

位于 `extension/entrypoints/workbench/ui.ts` 已完成轮次（`.wb-turn-completed`）的 `.wb-msg-actions.assistant` 中：

```text
[ 📋 复制 ]  [ ↗ 分享 ]   18:44 · ChatGPT
```

* 按钮结构与 `createCopyActionButton` 一致：`<button type="button" class="wb-action-icon-btn" data-testid="wb-share-turn-btn">`，内置 `createWorkbenchIcon('share', 'wb-svg-icon')` + 文案 `分享`，`title="截取长屏并分享"`。
* 若某轮回复仅有工具卡片/walkthrough 而无纯文本（未渲染「复制」按钮），仍正常渲染「分享」按钮。
* 触发时定位所属 `section.wb-turn[data-turn-key]` 作为锚点轮次（`anchorIndex`），立刻开启截图选区模式。

### 2.2 微信 / Snipaste 风格选区叠加层

叠加层挂载于主面板 `.wb-center`（覆盖顶栏 `.wb-topbar`、对话流 `.wb-stream-wrap`、输入区 `.wb-composer-wrap`），使用 4 块半透明暗化遮罩（`rgba(0, 0, 0, 0.42)`）在 `.wb-stream` 视口范围内精确挖空出选区可见区域：

* **绿色选区框**：`2px solid #07c160`（微信/Snipaste 经典高亮绿），附带 **8 个可拖拽控制手柄**（四角 + 四边中点，`8×8px` 绿色实心方块）。
* **长图延伸指示**：
  * 当选区真实顶部超出当前 `.wb-stream` 视口上沿时，顶部绿框自动切换为虚线并显示轻量胶囊 `↑ 上方已延伸 +Npx`。
  * 当选区真实底部超出视口下沿时，底部绿框切换为虚线并显示 `↓ 下方已延伸 +Npx`。
* **实时尺寸与轮次角标**（选区左上角深色半透明胶囊，类似 Snipaste 的 `524 x 295`）：
  * 动态显示预测输出逻辑尺寸与已选轮数，例如：`840 × 1620 · 已选 1 轮`；滚动增选后实时更新为 `840 × 3180 · 已选 2 轮`。
* **原生无阻滚动**：
  * 暗化遮罩与绿框本体设置 `pointer-events: none`（仅 8 个手柄与悬浮控制条可交互），保证鼠标滚轮、触控板、原生滚动条拖动、键盘上下翻页 100% 丝滑无阻。
  * 在 `.wb-topbar` 与 `.wb-composer-wrap` 区域拦截点击，防止截图期间误触发发送或切换会话；在 `.wb-stream` 捕获阶段拦截链接/折叠按钮点击并临时应用 `user-select: none`，避免双击复制时闪出蓝色文字选区或误触折叠面板。

### 2.3 滚动自动增选状态机（核心交互细节）

设对话流内有序轮次集合为 `turns[0..N-1]`，每个轮次记录在 `.wb-stream` 内容坐标系下的 `[top, bottom]`。点击第 `anchorIndex` 轮的「分享」后：

1. **初始态**：
   * `startIndex = anchorIndex`，`endIndex = anchorIndex`（**严格仅选中当前一次对话**，即使上下轮次在进入截图态前已有一小段露在视口边缘，也不会被误纳入）。
   * 水平选区默认全宽对齐工作台对话区：`cropLeftPx = 0`，`cropRightPx = stream.clientWidth`（不含垂直滚动条宽度）。
   * 垂直微调裁剪偏移：`topTrimPx = 0`，`bottomTrimPx = 0`。
2. **向上滚动自动加入上方对话**：
   * 监听 `.wb-stream` 的 `scroll` 事件（忽略程序化滚动与 `|deltaY| < 1px` 抖动）。
   * 当 `deltaY < -1`（用户主动上滚）时，检查所有 `i < startIndex` 的轮次：只要 `turns[i].bottom > viewportTop + revealThreshold(turns[i])`（默认阈值 `36px`，对极短轮次取 `min(36, height * 0.4)`），即自动将 `startIndex` 扩展至 `i` 并清空 `topTrimPx`，同时在角标/提示区给予轻量反馈（如 `+ 已加入上方第 k 轮`）。
3. **向下滚动自动加入下方对话**：
   * 当 `deltaY > 1`（用户主动下滚）时，检查所有 `i > endIndex` 的轮次：只要 `turns[i].top < viewportBottom - revealThreshold(turns[i])`，即自动将 `endIndex` 扩展至 `i` 并清空 `bottomTrimPx`。
4. **双向累积不误丢**：
   * 用户先上滚纳入上一轮（`[k-1, k]`），再下滚越过当前轮去纳入下一轮（`[k-1, k+1]`）时，上滚已纳入的 `k-1` **保持选中不被取消**，实现连续多轮自由拼接。
5. **短对话无滚动条边界兜底（`wheel` 边界增选）**：
   * 当多轮对话都很短、整体未超出单屏（`scrollHeight <= clientHeight`）或滚动条已触顶/触底无法继续产生 `scroll` 事件时，监听 `.wb-stream` 上的 `wheel` 事件：
     * 已触顶（`scrollTop <= 1`）且连续向上滚动累计 `wheelDeltaY <= -40` 且 `startIndex > 0` → 自动将 `startIndex - 1` 加入选区。
     * 已触底（`scrollTop + clientHeight >= scrollHeight - 1`）且连续向下滚动累计 `wheelDeltaY >= 40` 且 `endIndex < turns.length - 1` → 自动将 `endIndex + 1` 加入选区。
6. **手动微调与防误扩回退**：
   * **上下绿框手柄拖拽**：可像素级微调顶部/底部裁切边；若向内拖过整轮边界，自动收窄 `startIndex` / `endIndex`（快速剔除多滚进入的一轮）。
   * **左右绿框手柄拖拽**：默认锁定工作台全宽，用户如在超宽屏全屏工作台下希望收窄左右留白，可拖拽左右手柄裁切（最小宽度 `240px`，仅裁切视口不重排正文）。
   * **一键重置（`↺`）**：控制条内提供重置按钮，一键恢复为初始 `[anchorIndex, anchorIndex]` 单轮 + 工作台全宽。

### 2.4 悬浮控制条与快捷操作

控制条采用类似截图参考图的白底圆角悬浮条样式（`border-radius: 10px`、细腻阴影与竖向分隔线），优先贴靠在选区可视下沿右对齐；当选区接近或超出视口底部时自动停靠在对话区底部上方（距离输入框 `16px`），确保任何长图状态下**始终清晰可见、一键可点**。

| 区域 / 按钮 | 图标 / 样式 | 交互行为 | 快捷键 / 触发 |
| :--- | :--- | :--- | :--- |
| 状态提示胶囊 | 浅灰小字 | 常规态提示 `滚轮增选上下对话 · 双击复制`；生成中切换为加载态 `正在生成长图…` | — |
| **重置** | `rotate-ccw` | 恢复为初始单轮与工作台全宽（仅在已扩选或微调时高亮可用） | — |
| **下载** | `download` | 导出长图 PNG 文件到本地（`gcb-share-YYYYMMDD-HHmmss.png`） | — |
| **编辑** | `square-pen` + `编辑`（主题高亮） | 生成长图并与 **ImageSplice** 联动打开编辑 | — |
| **取消** | 红色 `x` | 退出截图态，恢复吸顶提问条与原状态 | `Esc` |
| **确定** | 绿色 `check` | 生成长图 PNG 写入剪贴板、弹出成功 Toast 并退出截图态 | **选区内双击** / `Enter` / `Ctrl+C` |

### 2.5 截图期 UI 净化与稳定性保护

进入截图态时在 `.wb-layout` 上添加 `.is-share-capturing` 类，退出时完整还原：

1. **解除 `content-visibility: auto`**：`style.css` 对历史轮次启用了 `content-visibility: auto; contain-intrinsic-size: auto 180px;`（第 575 行），若不覆盖会导致离屏历史轮次高度估值失真。`.is-share-capturing` 强制所有 `.wb-turn` 与 `.wb-msg` 使用 `content-visibility: visible !important`，保证每轮坐标与高度 100% 真实精确。
2. **隐藏浮层与交互噪声**：隐藏 `.wb-pinned-prompt-rail`（避免吸顶黑色用户气泡遮挡/重复出现在长图中）、`.wb-scroll-bottom-btn`、`.wb-handoff-lamp-rail`、`.wb-msg-actions`、`.md-copy-btn`。
3. **暂停 `stickyBottom` 强吸底**：截图期间暂停 `ui.ts` 中因高度变化触发的 `pinStreamToBottom`，避免用户向上滚动扩选时视角被拉回底部。
4. **生命周期自动清理**：若截图期间切换会话、刷新工作台布局或卸载组件，自动关闭叠加层并释放事件监听与临时对象。

---

## 3. 核心技术方案一：零依赖分块长屏渲染引擎

### 3.1 方案选型对比

| 候选方案 | 优点 | 在 GCB 中的致命缺陷 / 结论 |
| :--- | :--- | :--- |
| `chrome.tabs.captureVisibleTab` 滚动拼接 | 浏览器合成器原生栅格化 | ① 独立 `workbench.html` 页签无 `<all_urls>` 会报错，违背 V11 最小权限原则；② 受 Chrome 每秒 2 次限速，长对话需闪烁滚动 5 秒以上；③ 嵌入 iframe 时需跨帧换算坐标且受宿主页面缩放/切页干扰。**放弃** |
| 引入 `html2canvas` 等第三方库 | 社区成熟 | ① 体积 ~200 KiB；② 对现代 CSS Grid / Flexbox / 表格边框 / 内联 SVG / 伪元素还原度不稳定。**放弃** |
| **同源 CSS 内联 + 分块 SVG `<foreignObject>` → Canvas 拼接（选用）** | **零外部依赖、零权限扩张、由 Chromium Blink 引擎原生排版栅格化、50–200ms 完成、Retina 清晰、支持任意长图** | 仅需注意外部图片内联防 Canvas 污染、单块高度控制防 Skia 纹理上限——通过下述管线可彻底解决。**采用** |

> 已审计 `extension/entrypoints/workbench/*.css` 全部 5 个样式表：**零外部 `url(...)`、零 `@import`、零外部 `@font-face`**，且所有样式表均为同源 `chrome-extension://` 资源，内嵌聊天图片（`.wb-bubble-img-thumb`）也已是 `data:` URL，天然满足 SVG `<foreignObject>` 无污染（non-tainted）安全条件。

### 3.2 五步渲染管线（`extension/src/workbench/share-renderer.ts`）

```mermaid
flowchart LR
  A["1. 克隆选中 .wb-turn\n并剥离交互噪声"] --> B["2. 归一化内嵌图片\n(转 dataURL) 与 SVG xmlns"]
  B --> C["3. 离屏测量真实高度\n+ 计算自适应 DPR 与分块"]
  C --> D["4. 复写 XHTML 按块生成\nSVG foreignObject 栅格化"]
  D --> E["5. 拼接至主 Canvas\n导出 PNG Blob"]
```

1. **DOM 克隆与样式净化**：
   * 构建独立渲染容器，复用 `.wb-stream` 的实际计算 `padding`、背景色（`#ffffff`）与 `.wb-stream-inner` 的 `max-width: 720px; gap: 30px`，逐个 `cloneNode(true)` 选中的 `turns[startIndex..endIndex]`。
   * 移除克隆树中的 `.wb-msg-actions`、`.md-copy-btn`、临时动画/焦点态；对代码块和宽表格设置 `overflow: hidden` 避免截入 Windows 原生灰色滚动条。
   * 读取 `document.styleSheets`（全部同源，缓存拼合后的 CSS 字符串），附加导出专用覆盖样式（含 `:root` 基础排版变量与 `content-visibility: visible`）。
2. **媒体与 XML 规范化**：
   * 遍历克隆树中的 `<img>`：已是 `data:` 的直接保留；非 `data:`（如 `blob:` 或偶发外链图）通过离屏临时 `<canvas>` 转为 `data:image/png`（跨域失败时优雅降级不中断整体截图）。
   * 遍历所有内联 `<svg>`：补全 `xmlns="http://www.w3.org/2000/svg"`，确保 `XMLSerializer` 产出严格合法的 XHTML。
3. **离屏精确测高与像素预算保护**：
   * 将克隆容器挂载到 `position: fixed; left: -99999px; width: ${captureWidthPx}px; visibility: hidden` 的临时测量节点读取精确高度 `totalHeightPx`，随即卸载。
   * **自适应 DPR 与预算算法**（纯函数，位于 `share-capture-model.ts`）：
     * 目标倍率：`preferredScale = clamp(window.devicePixelRatio || 1, 1.5, 2)`（保证 1x 屏文字同样锐利，同时避免 3x 屏体积膨胀）。
     * 硬性安全预算：
       * `MAX_OUTPUT_PIXELS = 16_000_000`（精准贴合且略低于 `ImageSplice` 内置的 `16.8Mpx` 自动缩放阈值，避免传入编辑器后再触发二次缩放）。
       * `MAX_OUTPUT_HEIGHT = 16_000`（低于 Chromium Skia 2D Canvas `16,384px` 硬上限）。
       * `MAX_OUTPUT_WIDTH = 4_096`。
     * 当超长对话在目标倍率下超预算时，平滑降档 `effectiveScale`（下限 `0.5`）并在返回结果中标记 `downscaled: true`，供 Toast 友好提示。
4. **分块 `<foreignObject>` 栅格化合成**：
   * 仅对克隆树执行 **一次** `new XMLSerializer().serializeToString(...)` 得到 `serializedXhtml`。
   * 按每块最大逻辑高度 `TILE_CSS_HEIGHT = 2400px` 纵向切片，每块通过 `transform: translate(${-cropLeftPx}px, ${-tileTop}px)` 定位内容窗口，生成 `<svg xmlns="http://www.w3.org/2000/svg" width="${cropWidth}" height="${tileH}">`（`< 1.5 MiB` 时使用 `data:image/svg+xml;charset=utf-8,...`，超长含多图时自动切 `Blob` URL 并及时 `revokeObjectURL`）。
   * 逐块加载 `Image` 并 `drawImage` 绘制到已填充 `#ffffff` 底色的目标 `<canvas>`，最后调用 `canvas.toBlob(..., 'image/png')`。
5. **写入系统剪贴板**：
   * 直接调用 `navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })])`。
   * 已核实 `extension/src/inpage/workbench-host.ts` 第 863 行已为页内工作台 iframe 配置 `allow="clipboard-read; clipboard-write; microphone"`，无需任何新增权限。
   * 若极端环境（如焦点丢失或受限策略）导致剪贴板写入抛出异常，自动降级提示用户点击「下载」按钮或提供一键重试，绝不静默丢图。

---

## 4. 核心技术方案二：ImageSplice 跨应用联动协议（`image-splice-handoff/v1`）

### 4.1 跨源联动可行性验证

已实测所有关联站点的响应头：
* `chatgpt.com` / `gemini.google.com` / `aistudio.google.com` 均返回 `Cross-Origin-Opener-Policy: same-origin-allow-popups`；
* `https://winse.github.io/image_splice/` 无限制性 COOP 头。

因此，无论工作台运行在独立扩展页签还是宿主网页 iframe 内，通过用户点击手势调用 `window.open('https://winse.github.io/image_splice/?source=gcb&handoff=<id>', '_blank')`（不加 `noopener`），新开的 `ImageSplice` 页面均可保留有效 `window.opener`，与工作台直接完成**纯本地内存二进制 `postMessage` 传图**——图片零上传服务器、扩展零新增 `host_permissions`。

### 4.2 双向握手时序与窗口复用机制

```mermaid
sequenceDiagram
  autonumber
  participant WB as GCB Workbench (chrome-extension://)
  participant CB as OS Clipboard (兜底)
  participant IS as ImageSplice (winse.github.io/image_splice)

  WB->>WB: 1. 渲染长图 PNG Blob & ArrayBuffer
  WB->>CB: 2. 趁工作台仍有焦点，静默写入剪贴板兜底

  alt 已持有活跃 ImageSplice 窗口 (!editorWin.closed)
    WB->>IS: postMessage(image_splice:import, openInNewTab=true, bytes)
    IS->>IS: createNewTab(title) 并 loadImageToCanvas
    IS-->>WB: postMessage(image_splice:imported, ok=true)
    WB->>IS: editorWin.focus()
  else 首次打开或旧窗口 600ms 未应答
    WB->>IS: window.open("https://winse.github.io/image_splice/?source=gcb&handoff=<id>")
    IS-->>WB: 启动后发送 postMessage(image_splice:ready, handoffId)
    WB->>IS: 校验 origin & source 后发送 image_splice:import (bytes)
    IS->>IS: 空页签直接载入 / 已有图则自动新建页签载入 + 清理 URL 参数
    IS-->>WB: postMessage(image_splice:imported, ok=true, width, height)
  end

  alt 8s 超时未收到 ready/imported (如旧版缓存或弹窗受限)
    WB->>WB: Toast 提示“已打开 ImageSplice 且长图已复制到剪贴板，按 Ctrl+V 粘贴”
  end
```

### 4.3 协议消息 Schema 与安全校验

统一协议标识：`protocol: 'image-splice-handoff/v1'`

```ts
// 1. ImageSplice -> opener（就绪信号）
interface ImageSpliceReadyMessage {
  protocol: 'image-splice-handoff/v1';
  type: 'image_splice:ready';
  handoffId: string;
}

// 2. GCB Workbench -> ImageSplice（二进制图片载荷）
interface ImageSpliceImportMessage {
  protocol: 'image-splice-handoff/v1';
  type: 'image_splice:import';
  handoffId: string;
  title: string;          // 如 "ChatGPT · 2 轮对话" 或会话标题节选
  mimeType: 'image/png';
  width: number;
  height: number;
  openInNewTab: boolean;  // 复用窗口或当前页签已有图时新建 v2 页签
  bytes: ArrayBuffer;     // 二进制 PNG 字节（避免 Base64 33% 膨胀）
}

// 3. ImageSplice -> GCB Workbench（导入回执）
interface ImageSpliceImportedAck {
  protocol: 'image-splice-handoff/v1';
  type: 'image_splice:imported';
  handoffId: string;
  ok: boolean;
  width?: number;
  height?: number;
  error?: string;
}
```

**安全边界**：
* **GCB 侧**：发送 `image_splice:import` 时严格指定 `targetOrigin = new URL(editorUrl).origin`（默认 `'https://winse.github.io'`，严禁 `'*'`）；接收 `ready`/`imported` 时严格校验 `event.origin === editorOrigin && event.source === editorWin && event.data.handoffId === expectedId`。
* **ImageSplice 侧**：校验 `event.origin` 仅允许 `chrome-extension://`、`edge-extension://`、`moz-extension://`、`http://localhost:*`、`http://127.0.0.1:*` 及同源 `window.location.origin`；校验 `mimeType` 属于 `image/png | image/jpeg | image/webp` 且载荷 `<= 50 MiB`；导入完成后立即调用 `history.replaceState` 清除 URL 中的 `?source=gcb&handoff=...`，避免用户刷新页面时重复触发握手。
* **弹窗拦截与旧版本兜底**：
  * 渲染耗时常规仅 80–250ms（远低于 Chrome 5 秒用户激活期），先渲染 → 趁焦点在工作台写入剪贴板 → 调用 `window.open`。
  * 若极端长图导致 `window.open` 返回 `null`，自动回退使用 `chrome.tabs?.create({ url: editorUrl })` 打开页面，并提示用户长图已在剪贴板中可直接 `Ctrl+V` 粘贴。
  * 若线上 GitHub Pages 尚未刷新缓存导致 8 秒内无握手响应，同样通过预写剪贴板实现零失败无缝降级。
* **本地联调支持**：`image-splice-bridge.ts` 默认指向 `https://winse.github.io/image_splice/`，同时允许在测试或开发态通过配置/参数注入本地 `http://127.0.0.1:<port>/` 进行端到端联调。

### 4.4 `E:\winsegit\image_splice` 侧轻量改造清单

改动极小、零外部依赖，完整复用 `image_splice` v2 已有的多页签引擎（`createNewTab` / `loadImageToCanvas` / `renderTabs`）：

1. **`E:\winsegit\image_splice\apps\web\src\v2-workbench.js`**：
   * 新增约 70 行 `initExternalHandoffReceiver()`：
     * 监听 `window.addEventListener('message', ...)` 处理 `image_splice:import`；
     * 若当前活跃页签已有图（`Boolean(imageData)`）或 `payload.openInNewTab && Boolean(imageData)`，自动调用 `createNewTab(safeTitle)` 后再载入；若当前页签为空白则直接命名并载入，随后 `renderTabs()` 与 `setStatus(...)`；
     * 页面启动时检测 `?handoff=<id>` 且存在 `window.opener` 时立即发送 `image_splice:ready`（附 250ms 一次重试防止竞态）。
2. **`E:\winsegit\image_splice\apps\web\src\i18n.js`**：
   * 新增中英文状态文案：`externalImported`（`已导入来自外部工作台的图片` / `Imported image from external workbench`）、`externalImportFailed`。
3. **构建与发布**：
   * 在 `E:\winsegit\image_splice` 执行 `npm run verify`（运行核心单测并重新编译 `dist/index.html` 与语法校验），推送 `main` 后由现有 `.github/workflows/pages.yml` 自动部署至 `https://winse.github.io/image_splice/`。

---

## 5. 模块拆分与文件改动清单

为了避免继续膨胀 `extension/entrypoints/workbench/ui.ts`（当前已 10,600+ 行），所有核心逻辑拆分为高内聚、易单测的独立模块，`ui.ts` 仅做约 40 行轻量接入：

### 5.1 `gemini-coding-bridge` 侧

| 文件路径 | 类型 | 职责说明 |
| :--- | :--- | :--- |
| `extension/src/workbench/share-capture-model.ts` | 新增 | 纯状态机与数学模型：轮次矩形数据结构、上/下滚自动增选、无滚动条边界 `wheel` 增选、手柄拖拽裁切与反向收窄、自适应 DPR 与 `16Mpx` / `16,000px` 预算规划、分块切片规划 |
| `extension/src/workbench/share-renderer.ts` | 新增 | 零依赖长屏渲染引擎：DOM 克隆净化、图片 `data:` 化与 SVG `xmlns` 归一化、同源 CSS 收集缓存、离屏测高、分块 `<foreignObject>` → Canvas 拼接导出 PNG Blob、剪贴板写入与 PNG 下载 |
| `extension/src/workbench/image-splice-bridge.ts` | 新增 | `image-splice-handoff/v1` 跨应用联动客户端：打开/复用 `ImageSplice` 窗口、安全 `postMessage` 双向握手、剪贴板预写兜底、`chrome.tabs.create` 弹窗拦截降级与超时清理 |
| `extension/src/workbench/share-capture-overlay.ts` | 新增 | 微信/Snipaste 风格截图选区 UI 控制器：4 块暗化遮罩、8 手柄绿色选区框、尺寸/轮次角标、上下延伸提示、悬浮控制条、双击/键盘/滚动/滚轮事件绑定、生成中加载态与资源清理 |
| `extension/entrypoints/workbench/share-capture.css` | 新增 | 截图遮罩、绿色选区框与手柄、悬浮控制条、`.is-share-capturing` 解除 `content-visibility: auto` 与隐藏浮层样式 |
| `extension/entrypoints/workbench/index.html` | 修改 | 引入 `./share-capture.css` |
| `extension/src/workbench/icons.ts` | 修改 | 补充 `'download'` 与 `'rotate-ccw'` 两个 16×16 线性 SVG 图标（`'share'`、`'square-pen'`、`'check'`、`'x'` 已存在） |
| `extension/entrypoints/workbench/ui.ts` | 修改 | ① `.wb-msg-actions.assistant` 在「复制」右侧追加「分享」按钮；② 挂载/管理 `ShareCaptureOverlay` 实例；③ 截图期间暂停 `stickyBottom` 吸底，会话切换/布局重建时自动退出截图态 |
| `extension/tests/workbench_share_capture.test.ts` | 新增 | Vitest 单元测试：状态机、滚动增选、边界滚轮、手柄裁剪、DPR 预算、渲染克隆净化、ImageSplice 握手协议与降级路径 |
| `docs/README.md` | 修改 | 实施完成后在「演进设计计划」索引表中登记本计划文档 |

### 5.2 `image_splice` 侧（`E:\winsegit\image_splice`）

| 文件路径 | 类型 | 职责说明 |
| :--- | :--- | :--- |
| `apps/web/src/v2-workbench.js` | 修改 | 接入 `image-splice-handoff/v1` 接收器、安全 origin/MIME/体积校验、多页签智能新建/命名载入与 URL 参数清理 |
| `apps/web/src/i18n.js` | 修改 | 增加中英文外部导入状态提示文案 |
| `dist/index.html` | 生成 | 通过 `npm run verify` 重新构建产物 |
| `tests/e2e/verify_v2.py`（或新增专项测试） | 修改/新增 | 校验 `postMessage` 导入、多页签不覆盖及非法 origin 拒绝 |

---

## 6. 分阶段实施路线

### Phase 1：纯状态机与预算模型（`share-capture-model.ts`）
* 定义 `ShareTurnRect`、`ShareSelectionState`、`ShareRenderBudget`、`ShareTileSlice`。
* 实现并单测：单轮初始化、上滚扩选、下滚扩选、先上后下双向累积、防初始微露误扩、短对话边界 `wheel` 扩选、手柄拖拽收窄与重设、自适应 DPR 与 `16Mpx` / `16,000px` 限制。

### Phase 2：长屏渲染引擎（`share-renderer.ts`）
* 实现同源 CSS 抽取缓存、选中轮次 DOM 克隆与噪声剥离、内嵌 `<img>` / `<svg>` 归一化、离屏测高、分块 `<foreignObject>` 栅格化合成单张 PNG Blob。
* 实现 `copyPngBlobToClipboard` 与 `downloadPngBlob`。

### Phase 3：截图选区覆盖层与工作台集成（`share-capture-overlay.ts` + `share-capture.css` + `ui.ts` + `icons.ts`）
* 补充 `download` / `rotate-ccw` 图标；编写 `share-capture.css` 并在 `index.html` 引入。
* 实现 4 块暗化遮罩、8 手柄绿框、延伸提示、尺寸/轮次角标、自适应停靠悬浮控制条、双击与快捷键支持。
* 在 `ui.ts` 复制按钮右侧添加「分享」按钮，接入叠加层生命周期与 `stickyBottom` 协调。

### Phase 4：ImageSplice 双向联动（`image-splice-bridge.ts` + `E:\winsegit\image_splice`）
* 实现 GCB 侧 `openInImageSplice()`（先写剪贴板兜底 → 窗口复用探测 → 新开标签双向握手 → 8 秒超时降级）。
* 在 `E:\winsegit\image_splice` 接入接收端逻辑，运行 `npm run verify` 构建 `dist/index.html` 并验证本地跨源联调。

### Phase 5：全量自动化验证与三模式打包验收
* 运行单元测试、Playwright 真实浏览器渲染与联动验证、三模式打包与 Tree-Shaking 核验。

---

## 7. 测试与验收标准

### 7.1 自动化单元测试（Vitest）

新建 `extension/tests/workbench_share_capture.test.ts`，覆盖：
1. **初始单轮**：点击第 `k` 轮「分享」，即使第 `k-1` / `k+1` 轮在视口边缘部分可见，初始选区严格仅为 `[k, k]`。
2. **滚动自动增选**：向上滚动使 `k-1` 露出 `>= 36px` → 选区变为 `[k-1, k]`；随后向下滚动使 `k+1` 露出 `>= 36px` → 选区变为 `[k-1, k+1]`（`k-1` 不被丢弃）。
3. **短对话边界滚轮**：无滚动条场景下，触顶上滚 / 触底下注累计触发相邻轮次加入。
4. **手柄微调与重置**：拖拽上/下/左/右手柄正确更新裁切与轮次范围；点击重置恢复 `[k, k]` 与全宽。
5. **DPR 与像素预算**：验证常规长图保持 `2x` 高清，超长 10+ 轮对话自动平滑降档不超过 `16Mpx` 与 `16,000px` 高度上限。
6. **DOM 克隆净化**：验证克隆树剥离 `.wb-msg-actions`、`.md-copy-btn`，保留 `.wb-user-bubble`、表格、代码块、内嵌 `data:` 缩略图且零 `innerHTML`。
7. **ImageSplice 握手安全与兜底**：验证合法 origin + `handoffId` 触发 `bytes` 发送、非法 origin 被忽略、已开窗口复用发送 `openInNewTab: true`、超时后正确进入剪贴板兜底提示。

### 7.2 真实 Chromium 渲染与端到端联调验收

1. **真实像素校验**（Playwright / 实机）：
   * 截取包含中文标题、黑色用户气泡、GFM 表格、代码块、内嵌图片缩略图的多轮长图，校验导出 PNG 宽高与工作台宽度 × DPR 一致，且非全白/非空白、无 Canvas 污染报错。
   * 实测超长对话（> 4000px 逻辑高度）分块拼接无接缝错位、无文字截断。
2. **交互验收**：
   * 选区内双击与点击 `✓` 均可将 PNG 写入系统剪贴板（在系统画图 / 聊天软件直接 `Ctrl+V` 可粘贴）。
   * 页内嵌入模式（ChatGPT / Gemini 分屏与全屏）下吸顶提问条不会遮挡/重复出现在截图中，历史折叠轮次高度计算准确。
3. **跨应用联动验收**：
   * 本地起静态服务加载 `E:\winsegit\image_splice\dist`，点击工作台「编辑」后自动跳入并直接呈现长图与轮次页签标题；再次点击「编辑」在同一 `ImageSplice` 窗口自动新建第 2 个页签而不覆盖第 1 个页签。
   * 推送 `image_splice` 至 `main` 并等待 GitHub Pages 部署完成后，实测线上 `https://winse.github.io/image_splice/` 一键直达联动闭环。

### 7.3 工程回归门禁

* `cd extension && npm run typecheck` → 0 错误
* `cd extension && npm test` → 全量通过（含 `v11_platform_registry.test.ts` 三模式隔离与零硬编码审计）
* `cd extension && npm run zip:flavors` → `google` / `chatgpt` / `all` 三套产物全部构建通过且 `manifest.json` 权限零新增
* `cd E:\winsegit\image_splice && npm run verify` → 核心单测与 `dist/index.html` 构建语法检查通过

---

## 8. 风险点与待确认项

| 风险点 | 缓解策略 |
| :--- | :--- |
| 历史轮次因 `content-visibility: auto` 导致高度失真 | 截图态通过 `.is-share-capturing` 强制 `content-visibility: visible !important`，并在进入选区及滚动后重新采集精确几何坐标 |
| 超长多轮对话触碰 Skia `16,384px` 高度上限或 `ImageSplice` `16.8Mpx` 上限 | 分块（每块 `2400px`）栅格化 + 自适应 DPR 预算硬限制在 `<= 16Mpx` & `<= 16,000px` |
| `ImageSplice` 线上 GitHub Pages 尚未部署更新或 CDN 10 分钟缓存未过期 | 点击「编辑」前先静默写入剪贴板，握手超时自动友好提示按 `Ctrl+V` 粘贴，确保任何时刻可用 |
| 页内 iframe 中 `window.open` 偶发被浏览器拦截 | 利用用户点击 5 秒激活窗口尽快执行；若返回 `null` 自动降级 `chrome.tabs.create` + 剪贴板兜底 |

> **已确认决策与验收结果**：
> 1. **悬浮控制条**：按确认采用**全图标 + 悬停 Tooltip** 形式：`[重置] [下载] | [编辑 (ImageSplice)] | [✕ 取消] [✓ 确定]`。
> 2. **底栏元信息去留**：按确认**仅保留最底部当前一轮**的 `时间 · 平台` 标签（自动去除所有「复制 / 分享」与代码块复制按钮及中间轮次底栏）。
> 3. **双仓库联合调测与自动化验收**：
>    * `gemini-coding-bridge`：`npm run typecheck` 0 错误；全量 Vitest **60/60 文件（483/483 用例）通过**（新增 `tests/workbench_share_capture.test.ts` 10 项单测）；`npm run zip:flavors` 产出 `google` / `chatgpt` / `all` 三套 MV3 产物且零权限扩张。
>    * `E:\winsegit\image_splice`：`apps/web/src/v2-workbench.js` 与 `i18n.js` 接入 `image-splice-handoff/v1` 接收器（含 Retina 宽图自动适配缩放与多页签不覆盖复用），`npm run verify` 4/4 核心单测与 `dist/index.html` 构建语法检验通过。
>    * **真实 Chrome 跨源端到端联调**（`tests/e2e/workbench_share_and_image_splice.spec.ts`）：实测点击「分享」→ 上下滚动自动增选 → 重置 → 双击写入 Retina 2x PNG 到剪贴板（校验真实像素与单一底栏元信息）→ 点击「编辑」直达 `ImageSplice` 画布载入 → 二次点击「编辑」自动复用已开窗口并新建第 2 个页签，全链路通过。
