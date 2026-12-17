# Gemini Coding Bridge

让 **Gemini 网页版**（`gemini.google.com`）、**Google AI Studio**（`aistudio.google.com`）以及可选的 **ChatGPT 网页版**（`chatgpt.com`）直接连上你的本地代码库——复用现有网页账号，无需额外购买 API，就能在浏览器里查代码、改文件、跑命令、看 Diff 和一键回滚。

同时支持作为后台子代理（`gcb-dock`）接入 **Cursor / Claude Code / Codex / Antigravity**，把代码审查、联网调研、补写测试等独立任务交给浏览器后台标签页并行处理。

![Gemini Coding Bridge 工作台预览](./docs/assets/workbench-preview.png)

## 核心功能

- **网页旁直接改代码、跑测试**：在模型网页右侧呼出分屏（或全屏）工作台，选好本地项目目录，即可让模型搜代码、改文件、执行构建与测试命令；所有改动在「Diff」页签集中查看，随时 `/undo` 一键还原。
- **`@` 秒选本地文件 + 拖拽传附件**：工作台输入框支持 `@` 模糊搜索本地文件与目录（支持 `@路径:起始行-结束行` 截取片段），支持粘贴或拖拽报错截图、PDF 与各类代码文件，并同步网页端模型与 Thinking 档位。
- **给主力 IDE / CLI 当后台帮手（`gcb-dock`）**：一条命令接入本地 MCP，即可在 Cursor、Claude Code、Codex、Antigravity 中把独立子任务派给浏览器后台标签页执行，不占用前台对话，支持 Git Worktree 隔离防冲突。
- **编译期按需三模式裁剪（零多余权限、小体积）**：通过编译开关按需打包 **`google`（Gemini + AI Studio，默认）**、**`chatgpt`（仅 ChatGPT）** 或 **`all`（三平台全量）** 三种产物；未选平台的代码与域名权限在编译期完整 Tree-Shaking 移除。多平台产物支持一键 `/compact` 跨平台热切续跑。
- **本地 MCP 与多任务并行**：支持接入本机 `stdio` 与内网 `HTTP` MCP 工具（密钥仅留本地）；复杂任务可拆分多个子代理并行处理，耗时命令支持后台运行并在完成后通知。

## 快速上手

### 1. 安装扩展与本地助手

前往 **GitHub Releases** 下载最新版本的对应文件（或按下方「从源码构建」自行打包所需平台版本）：

1. **安装 Chrome 扩展**：解压扩展压缩包，打开 `chrome://extensions/` 开启右上角 **开发者模式**，点击 **加载已解压的扩展程序** 选择解压目录；打开扩展右侧面板的 **设置**，复制 32 位 **扩展固定 ID**。
2. **绑定本地助手（Rust Native Host）**：
   - **Windows**：运行 `GeminiCodingBridge-Host-Setup-v*.exe`（或解压便携版双击 `gcb-setup.exe`），粘贴 32 位扩展 ID 完成绑定。
   - **macOS / Linux**：解压对应 `.tar.gz`，执行 `./gcb-host register --extension-id 你的32位扩展ID`。
3. **添加项目目录**：回到扩展 **设置** 确认显示 **本地已连接**，添加要操作的本地项目目录，打开对应模型网页（Gemini / AI Studio / ChatGPT）呼出工作台即可使用。

### 2. 接入 Cursor / Claude Code / Codex / Antigravity（可选）

需要从外部 IDE 或 CLI 调用浏览器后台标签页跑子任务时，执行一条命令即可写入 MCP 配置：

```bash
# 可选目标：antigravity | cursor | codex | claude | all
gcb-setup install-agent all
```

派发任务时若浏览器未打开会自动拉起 Chrome；首次访问未授权目录会弹窗确认。多账号隔离与详细参数见 [GCB Dock 外部 Agent 协同指南](./docs/DOCK_GUIDE.md)。

## 常用指令

| 指令 | 作用 |
| :--- | :--- |
| `@文件路径` / `@路径:行1-行2` | 在工作台输入框搜索并附带本地文件代码（`Tab` 展开目录） |
| `/undo` | 回滚最近一次本地文件修改（行首输入 `/` 可查看全部快捷指令） |
| `/review` | 切到右侧「Diff」页签查看所有代码改动 |
| `/mcp` | 切到右侧「MCP」页签，添加或管理本地 MCP 服务 |
| `/compact` | 生成当前进度摘要，方便开新对话或切到另一平台继续 |

## 安全与隐私

- **纯本机通信**：Chrome 扩展与本地 `gcb-host` 通过浏览器官方 `Native Messaging` 通信；本地 `/mcp` 接口固定仅监听 `127.0.0.1` 并校验本机 Token，不开公网端口、无第三方中转。
- **最小权限与编译期隔离**：扩展仅申请 `nativeMessaging`、`storage`、`sidePanel` 以及当前编译模式对应平台的精确 `host_permissions`（无 `<all_urls>`、无动态远程代码加载、无多余域名权限）。
- **目录与权限控制**：仅能访问你手动授权的项目目录，默认拦截 `.env`、私钥与证书等敏感文件；提供 **Ask（只读）/ Edit（默认）/ Agent** 三档运行模式。
- **数据流向透明**：文件修改、命令执行与本地 MCP 环境变量密钥均留在你的电脑上；工具读取的代码片段与命令输出摘要仅发送到你当前登录的对应网页端模型。

## 从源码构建

### 1. 编译本地助手（Rust，同一份二进制兼容全部三种扩展模式）

```bash
cd host && cargo build --release --bin gcb-host --bin gcb-setup
```

### 2. 按需构建浏览器扩展（支持三种打包模式）

```bash
cd extension && npm ci

# 方式 A：Gemini Web + Google AI Studio（默认，输出到 .output/chrome-mv3）
npm run build            # 或 npm run build:google / npm run zip:google

# 方式 B：仅 ChatGPT Web（输出到 .output/chrome-mv3，仅含 chatgpt.com 权限）
npm run build:chatgpt    # 或 npm run zip:chatgpt

# 方式 C：Gemini Web + Google AI Studio + ChatGPT Web 三平台全量
npm run build:all        # 或 npm run zip:all

# 一键同时构建 / 打包全部三套独立产物：
# 解压目录：.output/{google,chatgpt,all}/chrome-mv3
# ZIP 包：  .output/gemini-coding-bridge-<version>-{google,chatgpt,all}-chrome.zip
npm run build:flavors    # 或 npm run zip:flavors
```

| 打包模式 | 包含平台 | `host_permissions` | 说明 |
| :--- | :--- | :--- | :--- |
| `google`（默认） | Gemini Web + Google AI Studio | `gemini.google.com/*`, `aistudio.google.com/*` | 零 ChatGPT 代码与权限 |
| `chatgpt` | ChatGPT Web | `chatgpt.com/*` | 零 Gemini / AI Studio 适配器与权限 |
| `all` | Gemini + AI Studio + ChatGPT | 全部 3 个站点 | 三平台专用 TS Adapter 全量内置 |

在 `chrome://extensions/` 加载对应 `chrome-mv3` 目录，并用 `gcb-setup` 绑定 32 位扩展 ID 即可使用。

更多文档：[文档导航](./docs/README.md) · [Windows 安装指南](./docs/INSTALL_WINDOWS.md) · [GCB Dock 协同指南](./docs/DOCK_GUIDE.md) · [技术规范（SPEC）](./docs/SPEC.md) · [架构决策（ADR）](./docs/ADR.md)
