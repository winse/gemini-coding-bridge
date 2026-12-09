# Gemini Coding Bridge

**把你的 Gemini 网页版和 Google AI Studio，变成一个能看懂本地代码、动手改文件、接入外部 MCP 工具、还能“分身并行干活”的 AI 编程工作台。**

如果你平时习惯直接用浏览器里的 Gemini 网页版或 Google AI Studio 写代码，一定遇到过这些烦恼：每次都要手动复制文件贴进去、改完再一段段粘回来、跑一次测试吐出几万行日志把上下文撑爆、或者正干到一半遇到网页限流只能干瞪眼——既不想额外买昂贵的按量 API，也不想在电脑上折腾一堆开放端口的本地代理服务。

**Gemini Coding Bridge** 就是为解决这些问题而生的。它由一个 **Chrome 浏览器扩展** 和一个轻量级 **本地助手程序（Rust）** 组成，直接复用你现有的网页端账号与订阅，零网络端口监听，在你的授权下安全连接本地项目目录，让你在一个清爽的三栏工作台里完成从“提需求”到“改代码、调工具、跑测试、看对比、一键撤回”的完整闭环。

## 它能帮你做什么？

- **双平台随时热备接力，不再怕单点限流**
  同时支持 **Gemini 网页版** 与 **Google AI Studio（含 Chat 与 Build 模式）**。平时在顶部一键切换默认通道；万一写代码途中遇到某一边网页限流或临时抽风，点一下 **「一键切换至 Google AI Studio 续跑」**，工作台会自动打包当前修改进度与测试状态，无缝切到备用平台接着往下干。
- **清爽的三栏编程工作台，告别来回复制粘贴**
  打开扩展即可进入专属工作台：左边选项目和会话，中间像平时聊天一样提需求（底层协议指令自动隐藏，只留干净的对话与进展卡片），右边实时查看红绿代码差异（Diff）、并行子代理、MCP 工具箱、完整终端输出与任务进度。
- **双通道接入外部 MCP 工具，云端与本地各司其职**
  - **公网云端服务交给 Gemini 原生**：像 GitHub、Google Workspace、Notion 这类公网连接器，直接在 Gemini 网页端 `Customize → Connectors` 开启即可，由 Google 云端零配置执行，需要你在网页点确认时工作台还会贴心提醒并支持一键跳转。
  - **本机与内网工具交给本地助手**：像本地 SQLite/Postgres 数据库、Docker、浏览器自动化、内网 API 等云端连不上的 MCP 服务，直接把 Claude Desktop 或 Cursor 的 `mcpServers` 配置粘进工作台（或一键扫描导入），就能在本地安全调用，密钥只留在你电脑上。
- **长日志自动“瘦身”，保护宝贵的上下文窗口**
  跑全量测试或大型构建时，终端动辄吐出几万字日志。本地助手内置了 **语义降噪引擎**（自动洗掉进度条乱码、把成百上千行重复的 `PASS` 折叠成一句摘要，同时完整保留报错堆栈，原始长日志无损存进 `.gcb/logs/` 供随时查阅）；如果你电脑装了 [RTK](https://github.com/rtk-ai/rtk)，它还会自动联动启用命令行级极限省流，并在卡片上直观显示省流比例。
- **长对话“走神”自动拉回，拒绝死循环**
  连续聊了几十轮后，万一大模型偶尔忘了格式、少写了代码块标签或发了简写 JSON，工作台会自动识别并最多补发 **1 次** 轻量校准提醒把它拉回正轨；如果连续两次走神则立刻熔断暂停，交由你一键重置协议或切换平台，绝不自己跟自己无限刷屏。
- **不再傻等：后台跑命令 + 多助手并行协作**
  - **耗时命令丢后台**：编译、测试、打包等慢操作可以在后台安静运行，主助手不用干等，跑完自动通知。
  - **复杂任务自动分身**：主助手可同时派出 1～4 个分工明确的子代理（查代码的 `explore`、改代码的 `coder`、跑测试的 `verifier`、做审查的 `reviewer`）并行推进。
  - **独立副本放心试错**：高风险改动可放进独立的 Git Worktree 隔离目录里完成，你在右侧看完 Diff 满意再一键 **合入主工作区**，不满意一键 **丢弃副本**。
- **安全有底线，每一步都由你拍板**
  - **绝不越界**：只允许访问你亲手授权的项目文件夹；陌生仓库里的 `.mcp.json` 必须经你明确点击信任后才会启动。
  - **敏感信息保护**：自动拦截 `.env`、私钥、证书等凭据文件，并对回传输出做密钥脱敏。
  - **三档权限 + 随时反悔**：支持 **Ask（只读）**、**Edit（默认，改文件或跑命令前需你批准）**、**Agent（授权范围内高效执行）**；每次修改前自动留档，输入 `/undo` 即可一键还原。

## 三步快速上手

### 第一步：准备本地助手与扩展

1. **构建本地助手（Rust）**：
   ```bash
   cd host
   cargo build --release
   ```
2. **构建浏览器扩展**：
   ```bash
   cd extension
   npm install
   npm run build
   ```
3. 打开 Chrome 浏览器，访问 `chrome://extensions/`，开启右上角 **开发者模式**，点击 **加载已解压的扩展程序**，选择 `extension/.output/chrome-mv3` 目录。

### 第二步：使用 `gcb-setup.exe` 一键绑定

不再需要在扩展页拷贝并粘贴命令行脚本：

- 在 Chrome 扩展侧边栏右上角打开 **设置** 管理面板，复制自动识别的 32 位 **Chrome 扩展固定 ID**。
- 双击运行 Rust 编译生成的 `host/target/release/gcb-setup.exe`（或 `installer/windows/Launch-Setup.cmd`），粘贴 ID 后点击 **一键绑定并初始化**，即可自动完成 Host 部署、清单生成、HKCU 免提权注册表写入与自检。详细步骤见 [Windows 安装与连接指南](./docs/INSTALL_WINDOWS.md)。
- 回到扩展侧边栏 **设置** 面板点击 **检测连接** 并授权本地项目目录，看到 **本地已连接** 即可开始使用。

### 第三步：打开工作台，开始写代码

点击浏览器工具栏的扩展图标打开工作台，选好项目目录（右上角可随时选择 **Gemini Web** 或 **AI Studio** 通道），像跟同事聊天一样发需求就行，例如：

- *“并行检索鉴权、路由与数据库模块的核心调用链，帮我整理一份架构小结”*
- *“后台启动全量测试，同时帮我定位最近改动引发的边界异常”*
- *“在独立 Worktree 里为工具函数补齐单元测试并跑通”*

## 常用快捷指令

在工作台输入框里，除了自然语言，还支持几个顺手的小命令：

| 指令 | 作用 |
| :--- | :--- |
| `/undo` | 一键把本地文件回滚到最近一次修改前的状态 |
| `/review` | 切到右侧「变更 Diff」面板，集中审阅所有代码改动 |
| `/agents` | 切到右侧「并行与后台」面板，查看各个子代理进度、独立轨迹和后台命令输出 |
| `/mcp` | 切到右侧「MCP」面板，导入或管理本地 `stdio` / 内网 `HTTP` MCP 工具服务 |
| `/compact` | 把当前进展打包成精炼的交接摘要，或直接在右侧面板一键热备接力到另一平台 |
| `@子代理ID 指令` | 直接向某个正在运行或已暂停的子代理发送定向补充指令 |

## 写给开发者的技术速览

如果你关心底层实现、安全边界或想参与二次开发，这里是最核心的工程设计：

- **零端口 Native Messaging 架构（ADR-05）**：扩展仅声明 `gemini.google.com` 与 `aistudio.google.com` 最小宿主权限，基于 `connectNative` 与 Rust `gcb-host` 通过长度前缀 JSON-RPC 通信，本机零开放监听端口。
- **原生双通道 MCP 客户端中枢（ADR-10）**：`gcb-host` 原生实现 MCP `2025-03-26` JSON-RPC 传输（子进程 `stdio` 与内网 `Streamable HTTP / SSE`），支持 `${ENV_VAR}` 注入、项目级 `.mcp.json` 信任门禁、渐进式工具目录（`tool_lookup` / `get_tool_schema` 零延迟元数据内省）以及大体积响应自动落盘防爆窗。
- **双层终端输出降噪、协议漂移自愈与双平台适配器（ADR-11）**：
  - **双轨输出管道**：内置 ANSI/CR 清洗与测试框架语义折叠器 + 本机 `rtk` 白名单安全重写（100% 拦截重定向、管道与写操作），大模型接收高信噪比摘要与 `.gcb/logs/` 指针，人类工作台保留完整本地终端缓冲。
  - **四分类漂移自愈**：区分围栏标签误写（零轮次无损归一化）、协议头漏写、裸 JSON 简写与超长截断，严格执行每条失败链最多 1 次自动校准预算（仅在真实非元工具成功后重置），杜绝死循环重试。
  - **AI Studio 虚拟滚动防重放**：针对 Angular 虚拟列表重挂载特性设计正向溯源门禁（Positive Provenance Gate）并严格排除 `.monaco-editor` 代码区，确保长会话滚动零误触发。

### 项目结构

```text
gemini-coding-bridge/
├── extension/          # Chrome MV3 扩展（WXT + TypeScript，含三栏工作台 / Gemini & AI Studio 双适配器 / 协议自愈）
├── host/               # Rust 本地守护进程（gcb-host，含路径沙箱、审批、租约、Worktree、MCP Hub 与输出降噪/RTK）
├── shared/             # 协议与 RPC Schema 定义及跨语言一致性样例
├── installer/windows/  # Windows 免管理员图形配置向导（Launch-Setup.cmd）与安装脚本
├── tests/e2e/          # Playwright 端到端测试（工作台、多子代理、外部 MCP、双平台切换与 RTK 降噪）
└── docs/               # 产品规范、架构决策（ADR）与 V2/V3/V4/V5 演进设计文档
```

### 运行完整测试

```bash
# Rust 本地助手单元测试、MCP Hub 与输出压缩/RTK 集成测试
cd host && cargo test

# 扩展类型检查、单元测试、构建与 Playwright 端到端测试
cd extension
npm run typecheck
npm test
npm run build
npm run test:e2e
```

## 深入文档

- [Windows 11 一站式安装与连接指南](./docs/INSTALL_WINDOWS.md)
- [V5 终端输出压缩（RTK）、协议漂移自愈与 AI Studio 双平台兜底方案](./docs/V5_RESILIENCE_COMPRESSION_AND_MULTIPLATFORM_PLAN.md)
- [V4 外部 MCP 扩展与 Gemini 云端连接器双通道协同方案](./docs/V4_MCP_INTEGRATION_PLAN.md)
- [V3 并行子代理与异步执行设计方案](./docs/V3_SUBAGENT_AND_PARALLEL_EXECUTION_PLAN.md)
- [V2 三栏工作台与自治循环重构计划](./docs/V2_WORKBENCH_AND_AGENT_LOOP_PLAN.md)
- [产品需求与技术规范（SPEC）](./docs/SPEC.md)
- [架构决策记录（ADR）](./docs/ADR.md)
