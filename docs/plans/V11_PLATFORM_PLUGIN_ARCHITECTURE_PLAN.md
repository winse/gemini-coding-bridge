# V11 多平台抽象分层与编译期三模式按需裁剪架构方案

* **状态**：已实施落地并完成全量测试与三模式构建验收（取代初期运行时 JSON/DLL 外部插件原型）
* **日期**：2026-12-16
* **落库路径**：`docs/plans/V11_PLATFORM_PLUGIN_ARCHITECTURE_PLAN.md`
* **前置参考**：[V10_CHATGPT_WEB_SUPPORT_PLAN.md](./V10_CHATGPT_WEB_SUPPORT_PLAN.md)、[ADR.md](../ADR.md)（ADR-02 / ADR-12）

---

## 1. 架构演进与为何放弃运行时 JSON / DLL 插件

V11 初期曾实现「Rust Host 动态扫描 `plugins/` 目录（`chatgpt.dll` / `plugin.json`）+ Chrome MV3 `optional_host_permissions` + 扩展通用解析器 `GenericPluginDomAdapter`」原型。但在 `chatgpt.com` 2026 实机验收中验证了该路线的结构性死结：

1. **Chrome MV3 安全策略限制**：MV3 严禁执行外部下发的 JS 代码，原生 DLL 受浏览器进程沙箱隔离也无法直接触达网页 DOM；因此无论是 `plugin.json` 还是导出清单字符串的 `chatgpt.dll`，最终都只能传递**静态 CSS 选择器与正则**。
2. **现代 SPA 无法靠静态 JSON 稳定驱动**：ChatGPT 的本地化路由（`/zh-CN/`）、Portal 模型菜单、思考态占位、代码块头部与流式结束判定频繁变化，静态 JSON 解析器不仅容易出现「左侧已回复完毕、右侧仍卡死在 `generating=true`」的致命故障，还引入了 2,000+ 行脆弱的通用解析胶水代码。

因此最终收敛为 **「统一平台注册表 + 专用 TypeScript Adapter + 编译期三模式 Tree-Shaking 裁剪」** 架构。

---

## 2. 编译期三模式打包设计 (`extension/src/platform/build-config.ts`)

通过环境变量 `GCB_PLATFORMS`（或 `GCB_FLAVOR`）及跨平台脚本 `extension/scripts/build-flavor.mjs`，支持三种独立构建产物：

| 编译模式（`GCB_PLATFORMS`） | npm 脚本 | 包含平台 | 默认平台 | `manifest.json` `host_permissions` | 裁剪效果 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **`google`（默认）** | `npm run build` / `build:google` / `zip:google` | Gemini Web + Google AI Studio | `gemini` | `gemini.google.com/*`, `aistudio.google.com/*` | 零 ChatGPT 代码与权限（`~1.56 MiB` / ZIP `~460 KiB`） |
| **`chatgpt`** | `npm run build:chatgpt` / `zip:chatgpt` | ChatGPT Web | `chatgpt` | `chatgpt.com/*` | 零 Gemini / AI Studio 适配器代码与权限（`~1.50 MiB` / ZIP `~445 KiB`） |
| **`all`** | `npm run build:all` / `zip:all` | Gemini Web + Google AI Studio + ChatGPT Web | `gemini` | 全部 3 个站点 | 三平台专用 TS Adapter 全量内置（`~1.60 MiB` / ZIP `~469 KiB`） |
| **一键全打三套** | `npm run build:flavors` / `zip:flavors` | 依次产出 `.output/{google,chatgpt,all}/chrome-mv3` 与对应 ZIP | — | 按模式独立生成 | 方便分发或按需并行安装 |

> Vitest 单测环境在未显式指定 `GCB_PLATFORMS` 时自动回退为 `all` 模式，保证单次 `npm test` 即可全量覆盖三大平台测试。

---

## 3. 核心模块职责与解耦设计

### 3.1 扩展侧平台注册表与懒加载驱动
1. **`src/platform/build-config.ts` & `wxt.config.ts`**：
   - `wxt.config.ts` 依据编译模式通过 Vite `define` 注入编译期布尔常量 `__GCB_BUILD_FLAVOR__`、`__GCB_ENABLE_GOOGLE__`、`__GCB_ENABLE_CHATGPT__`，并动态生成精确的 `manifest.name`、`description`、`host_permissions` 与 `web_accessible_resources.matches`。
   - 仅保留最小核心权限 `['nativeMessaging', 'storage', 'sidePanel']`，彻底移除 `scripting` 与 `optional_host_permissions`。
2. **`src/platform/registry.ts` & `src/adapter/registry.ts`**：
   - `PlatformDescriptor` 统一封装各平台的路由白名单、会话键推导（含 `detectPlatformFromConversationKey`）、URL 合成、账号回退标签与能力位（`supportsInteractiveModelPicker` / `supportsCloudConnectors` / `supportsNativeComposerTools` / `supportsGoogleAccountIndex`）。
   - `adapter/registry.ts` 采用**懒加载 `getCompiledDomDrivers()`** + 编译期条件分支注册各平台专用 `PlatformDomDriver`，避免顶层副作用阻止 Rollup Tree-Shaking。
   - 共享层模块（`tab-adapter.ts`、`feedback-model.ts`、`sidebar-model.ts`、`navigation-guard.ts`、`loop.ts`、`workbench/ui.ts` 等）严禁硬编码 `platform === 'gemini'|'aistudio'|'chatgpt'` 分支，全部通过 `getPlatformDescriptor()` 与 `listPlatformDescriptors()` 动态驱动 UI 与状态文案。
3. **统一单入口内容脚本与体积极致瘦身**：
   - `entrypoints/page.content.ts`（`content-scripts/page.js`）与 `entrypoints/keepalive.content.ts`（`content-scripts/keepalive.js`）统一取代旧版多入口内容脚本，通过 `listCompiledMatchPatterns()` 自动绑定当前编译模式的域名。
   - 抽离零依赖纯工具模块 `src/adapter/common/dom-turn-classifier.ts` 与 `src/adapter/common/model-picker-labels.ts`，彻底切断 `page.js` 对 Zod 的依赖，以及后台 Service Worker / Workbench 对 DOM Adapter 的间接依赖。

### 3.2 专用 TypeScript ChatGPT Adapter (`extension/src/adapter/chatgpt/*`)
保留独立高质量 TS 模块并完成 2026 ChatGPT DOM 实战加固：
- **`selectors.ts` & `reader.ts`**：支持本地化路由（`/zh-CN/`、`/zh-Hans-CN/`）、`article[data-testid^="conversation-turn-"]` / `[data-message-author-role]` / 可访问性发言标题（`<h5>You said:</h5>` / `<h5>ChatGPT said:</h5>`）三级轮次识别；严格限定停止按钮作用域，并在「无停止按钮 + 已渲染完整 `gcb` 块 + 操作栏可见」时强制收敛 `generating = false`，根治残留 `.result-streaming` 卡死；内置思考态守卫与 lone `gcb` / `gcb复制代码` 头部清洗。
- **`sender.ts` & `adapter.ts`**：ProseMirror 三级粘贴写入、严格避开语音按钮、支持 `form button[type="submit"]` 回退与 `conv:new → chatgpt:c:<id>` 路由升级确认；双基线（`baselineAssistantCount` + `baselineAssistantKey`）防旧轮回放。
- **`model-picker.ts`**：结合 Radix 指针序列、DOM-diff `MutationObserver` Portal 菜单嗅探、隐身样式防闪烁、模糊模型名匹配（如 `6.3 Astra Pro` ↔ `GPT-6.3 Astra`）以及三段式可靠关闭（多弹层 `Escape` → 外部点击 → 触发器复点）。

### 3.3 Rust Host 收敛 (`host/src/`)
- 移除 `host/src/plugins/` 动态库加载器、`plugins/chatgpt/` 目录及 `plugins.{list,reload,uninstall}` RPC。
- `host/src/mcp_server/browser_launcher.rs` 静态维护 `SUPPORTED_WEB_PLATFORMS`（`gemini-web`、`aistudio`、`chatgpt`），同一份 `gcb-host` / `gcb-setup` 二进制无需重新编译即可配合任意扩展模式工作。

---

## 4. 自动化验收结果

- **Rust Host**：`cd host && cargo test --lib` **17/17 通过**；`cargo build --release --bin gcb-host --bin gcb-setup` 编译通过。
- **前端类型与单测**：`cd extension && npm run typecheck` **0 错误**；全量 Vitest **59/59 文件（459/459 用例）通过**（`tests/v11_platform_registry.test.ts` 覆盖三模式配置校验、共享模块零硬编码分支审计、已删运行期插件目录断言、ChatGPT 卡死生成态与模型菜单关闭回归、动态反馈文案回归）。
- **三模式构建与 Tree-Shaking 核验**：`npm run zip:flavors` 全部通过；`google` 产物经字节级校验零 `chatgpt.com` / `DomChatGptAdapter` 残留；三套产物 `composer-bridge` 块均零 DOM 适配器代码渗入。
