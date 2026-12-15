# V11 内置双核（Gemini / AI Studio）+ 轻量外部插件（ChatGPT Plugin）架构方案

* **状态**：基于 `v0.2.4` 主干实施落地（取代 V10 硬编码三通道内置方案）
* **日期**：2026-12-15
* **落库路径**：`docs/plans/V11_PLATFORM_PLUGIN_ARCHITECTURE_PLAN.md`
* **前置参考**：[V10_CHATGPT_WEB_SUPPORT_PLAN.md](./V10_CHATGPT_WEB_SUPPORT_PLAN.md)、[ADR.md](../ADR.md)

## 1. 核心设计原则与能力分级

Gemini Coding Bridge 的核心定位是服务 **Gemini Web** 与 **Google AI Studio** 的本地编码工作台，其他第三方网页模型（如 **ChatGPT Web**、Claude Web、DeepSeek Web 等）不应耦合进核心内置代码或强制申请安装期域名权限，而应按 **「内置重度集成 + 插件轻量能力」** 分级解耦：

| 维度 | 内置核心平台（`gemini`、`aistudio`） | 外部扩展插件（`chatgpt` 等 Lite Plugins） |
| :--- | :--- | :--- |
| **加载与分发方式** | 编译内置于核心包，开箱即用 | 独立模块存放于 `~/.gcb/plugins/` 或 `<gcb-host目录>/plugins/`（支持 **`chatgpt.dll` / `.so` / `.dylib`** 原生动态库或 **`chatgpt.plugin.json`** 清单），启动时存在即加载，移除即彻底消失 |
| **MV3 权限与脚本注入** | 默认 `host_permissions`（仅 `gemini.google.com` 与 `aistudio.google.com`）+ 静态 `manifest.json` `content_scripts` | 零默认域名权限；采用 `optional_host_permissions` + `chrome.scripting.registerContentScripts` 按需动态挂载通用 `content-scripts/plugin.js` |
| **支持的高阶专属能力** | Gemini 原生工具/附件能力桥接（Deep Research / Canvas / Veo 等）、`@Google Workspace` 云端连接器、两级 Thinking 子菜单、原生侧边栏菜单（置顶/重命名/删除）、历史消息原地改图重跑、`/u/<n>/` 多账号路由、外部非 GCB 会话自动最小化归属检测、Monaco 隔离、用量面板 | **不介入复杂页面专属特性**（`supportsNativeComposerTools = false`、`supportsCloudConnectors = false`、`supportsGoogleAccountIndex = false`，不做原生侧边栏弹窗与原地改图手术） |
| **聚焦的基础编码桥接能力** | 全量支持 | **仅提供 GCB/1 核心编码闭环所需能力**：URL 白名单与会话 Key 提取、页内 Workbench 宿主与归属检测、输入框写入与发送（ProseMirror / Textarea / ContentEditable）、`>16 KiB` `.txt` 附件回退、多块回复聚合与 `gcb` 围栏提取、停止/重试、DOM 历史折叠、防误触导航守卫、可选单层模型切换与 External Agent Dock 派发 |

## 2. 插件模块形态与本地 Host 动态加载 (`host/src/plugins/mod.rs`)

### 2.1 双载体插件模块（`cdylib` 动态库 + JSON 清单）
`gcb-host` 启动时按优先级扫描 `$GCB_PLUGINS_DIR`、`~/.gcb/plugins/`、`<data_dir>/plugins/` 与 `<gcb-host可执行文件同级>/plugins/`：
1. **原生动态库插件（`chatgpt.dll` / `libchatgpt.so` / `libchatgpt.dylib`）**：
   - 独立 Rust `cdylib` 工程 `plugins/chatgpt/`（版本对齐 `0.2.4`，零第三方依赖），导出 C ABI 符号：
     - `extern "C" fn gcb_plugin_api_version() -> u32`（固定返回 `1`）
     - `extern "C" fn gcb_plugin_manifest_json() -> *const c_char`（返回内嵌 UTF-8 NUL 结尾的 `WebPlatformPluginSpec` JSON）
   - `gcb-host` 通过系统原生 `LoadLibraryW` / `GetProcAddress`（Windows）或 `dlopen` / `dlsym`（Unix）读取清单至内存后**立即调用 `FreeLibrary` / `dlclose` 释放句柄**，确保运行期间绝不锁死 Windows 下的 `.dll` 文件，方便随时替换或删除。
2. **声明式清单插件（`*.plugin.json` 或 `<id>/plugin.json`）**：
   - 与动态库产出完全一致的 `WebPlatformPluginSpec` 结构，既可手工放入 `plugins/` 目录，也可在 Setup 控制中心一键安装或卸载。

### 2.2 Host RPC 与 MCP 动态收敛
- `BUILTIN_WEB_PLATFORMS` 严格收敛为 `gemini`（`gemini-web`）与 `aistudio` 两项。
- `gcb_dispatch` 的 `target` Schema 枚举与 `BrowserLaunchConfig` 离线唤醒 URL 由 **「内置双平台 + 当前已加载插件列表」** 动态合成：无插件时仅暴露 `["gemini-web", "aistudio", "auto"]`；放入 `chatgpt` 插件后自动扩展为 `["gemini-web", "aistudio", "chatgpt", "auto"]`。
- 新增 `plugins.list`、`plugins.install`、`plugins.uninstall`、`plugins.reload` 四个 RPC 接口，并在 `hello` 握手中随附已加载插件规约列表 `plugins` 与注册表快照 `pluginRegistry`。

## 3. 扩展端通用轻量插件引擎 (`extension/src/plugin/*`)

1. **双核内置注册表 (`src/platform/registry.ts` + `src/adapter/registry.ts`)**：
   - `BUILTIN_PLATFORM_IDS` 严格限定为 `['gemini', 'aistudio']`，开放 `registerPluginPlatforms(specs)` / `clearPluginPlatforms()` 动态注册表接口，并将 `WebModelPlatform` 定义为 `'gemini' | 'aistudio' | (string & {})`。
   - `src/adapter/registry.ts` 仅内置 `gemini` 与 `aistudio` 两个重度 `PlatformDomDriver`；其余已加载插件统一按需委托 `createPluginDomDriver(spec)`。
   - 统一封装 `src/inpage/content-bootstrap.ts` 承载 `gemini.content.ts`、`aistudio.content.ts` 与动态插件 `plugin.content.ts` 的公共页内宿主、外部会话自动最小化归属检测（`v0.2.4` `conversation-ownership.ts`）、DOM 压缩器、焦点守卫与导航守卫，内置平台的额外命令（如 Gemini `getComposerTools` / `toggleComposerTool` / `readComposerAttachmentSnapshot`）通过 `onExtraCommand` 钩子解耦挂载。
2. **通用数据驱动 DOM 适配器 (`src/plugin/generic-dom-adapter.ts`)**：
   - 完全依据插件清单 `spec.dom` 驱动：输入框定位、三种写入策略（`prosemirror-paste` 三级粘贴、`textarea`、`contenteditable`）、发送按钮过滤（排除语音按钮等）、`.txt` 大载荷附件上传回退、外层轮次容器聚合、`gcb` 代码块提取与头部工具栏噪声剥离、正向因果门禁 + 闭合围栏 `~50ms` 快速完成检测、单层扁平模型读取/切换（支持标准 `click` 与 `radix-pointerdown`）。
3. **运行时按需脚本注入 (`entrypoints/plugin.content.ts` + `src/background/plugin-runtime.ts`)**：
   - `entrypoints/plugin.content.ts` 声明 `registration: 'runtime'` 与 `matches: []`，构建为独立的 `content-scripts/plugin.js`，**不写入静态 `manifest.json` `content_scripts`，也不污染默认 `host_permissions`**。
   - `plugin-runtime.ts` 在与 `gcb-host` 握手同步后，检查各已加载插件是否已获浏览器域名授权（`chrome.permissions.contains`），自动调用 `chrome.scripting.registerContentScripts` / `unregisterContentScripts` 精确挂载或卸载 `content-scripts/plugin.js` 与 `keepalive.js`。
4. **Setup 插件管理与 Workbench 响应式通道栏**：
   - `src/setup/plugin-card-ui.ts` 与 `entrypoints/setup/{ui,main}.ts` 新增「外部平台插件」管理区，支持查看 `plugins/` 目录已加载的 `.dll` / `.plugin.json` 模块、一键安装/卸载内置 `ChatGPT Web` 插件模板、一键完成浏览器域名授权并热重载。
   - `src/workbench/platform-switcher-ui.ts` 监听平台注册表变更：未加载插件时仅展示 `Gemini` 与 `AI Studio`；启用插件后自动追加插件通道按钮，卸载后自动移除。

## 4. 实施步骤与验证标准

1. **Step 1 — 归档设计文档**：将 V10 与 V11 计划文档归档至 `docs/plans/` 并更新 `docs/README.md` 导航。
2. **Step 2 — 建立独立插件包 `plugins/chatgpt/`**：编写 `plugins/chatgpt/plugin.json`、`Cargo.toml`（`0.2.4`）与 `src/lib.rs`，验证 `cargo build` 可真实编译出跨平台动态库。
3. **Step 3 — 实现 Rust `host/src/plugins/mod.rs` 并收敛 MCP 内置表**：完成动态库 C ABI 加载器与 JSON 清单加载器，接入 `rpc.rs` 握手与管理 RPC，更新 `browser_launcher.rs` / `mcp_server/mod.rs`。
4. **Step 4 — 基于 `v0.2.4` 实现扩展通用插件引擎**：完整保留 `v0.2.4` 新增的外部会话自动最小化归属检测、吸顶用户提问条、排障经验沉淀提示、Gemini 原生工具/附件菜单增强与侧边栏 Shadow DOM 重命名修复，在此基线上落地 `src/platform/registry.ts`、`src/plugin/*`、`entrypoints/plugin.content.ts`、`src/background/plugin-runtime.ts`、`src/setup/plugin-card-ui.ts` 与 `src/workbench/platform-switcher-ui.ts`。
5. **Step 5 — 全量自动化验证**：
   - Rust 侧 `cargo test --lib && cargo check --all-targets` 全量通过（含动态编译并 `dlopen`/`LoadLibraryW` 加载 `chatgpt` `cdylib`）；
   - Extension 侧 `npm run typecheck`、全量 Vitest 单测套件、`npm run build` / `wxt zip` 构建通过，且校验 `.output/chrome-mv3/manifest.json` 的 `host_permissions` 严格仅含 `gemini.google.com` 与 `aistudio.google.com`。
