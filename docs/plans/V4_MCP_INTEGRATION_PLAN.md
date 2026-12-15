# V4 外部 MCP 生态接入与双通道协同详细设计计划（External MCP & Cloud Connectors Coexistence Plan）

* **状态**：正式定稿基线（待确认后实施；关于终端输出降噪 RTK、Google AI Studio 备用通道与协议漂移深度自愈已独立归入配套演进文档 [`docs/plans/V5_RESILIENCE_COMPRESSION_AND_MULTIPLATFORM_PLAN.md`](./V5_RESILIENCE_COMPRESSION_AND_MULTIPLATFORM_PLAN.md)）
* **日期**：2026-12-08
* **关联架构决策**：拟新增 `ADR-10`（延续 `ADR-01` ~ `ADR-09` 的零本地监听端口、纯原生 DOM 防 XSS、Rust Host 权威安全边界原则）
* **调研对标基线**：
  * **Gemini Web 原生连接器（Customize → Connectors / Google Workspace & Custom Remote MCP）**
  * [`andrewngcanton-gif/MCP-SuperAssistant-G`](https://github.com/andrewngcanton-gif/MCP-SuperAssistant-G)（`custom` 分支 v0.2.8 源码深度拆解）
  * Claude Desktop / Cursor / OpenCode / Codex `mcpServers` 标准配置生态
  * Model Context Protocol (MCP) JSON-RPC 2.0 规范（`2025-11-25` / `2026-07-28`，涵盖 `stdio` 与 `Streamable HTTP / SSE`）

## 一、深度调研：`MCP-SuperAssistant-G` 的核心亮点与 V4/V5 演进分工

通过对 `andrewngcanton-gif/MCP-SuperAssistant-G` 源码（`instructionGeneratorCompact.ts`、`metaTools.ts`、`mcp-client.ts`、`mcpToolError.ts`、`rtkInstructions.ts`、`aistudio.adapter.ts` 与 `geminiShorthandRecovery.ts`）的逐文件拆解，我们将改进点清晰切分为 **V4（外部 MCP 接入 + 云端双通道协同）** 与 **V5（输出压缩降噪 + AI Studio 双平台兜底 + 协议漂移柔性自愈）** 两代路线，步步为营：

| 演进代际 | 聚焦解决的核心命题 | 对标吸收的精华与我们的原生破局 |
| :--- | :--- | :--- |
| **V4（本文档）** | **外部 MCP 生态接入** + **Gemini 云端 Connectors 双通道划分** | 吸收 `-G` 的 **分层紧凑工具目录**、**1ms 本地元工具 (`tool_lookup`/`get_tool_schema`)**、**Fast-Fail + `-32602` Schema-on-Error**；并用 **Rust `gcb-host` 原生 MCP Hub** 干掉繁琐的 Node Proxy 端口，同时划清与 Gemini `Customize → Connectors` 的职责边界 |
| **V5（[配套计划](./V5_RESILIENCE_COMPRESSION_AND_MULTIPLATFORM_PLAN.md)）** | **高噪声终端输出压缩（内置智能降噪 + RTK）** + **Google AI Studio 双平台热备切换** + **长会话协议漂移柔性自愈** | Rust `gcb-host` 原生输出降噪管道 + 本机 `rtk` 无缝联动；新增 `AIStudioAdapter`（含 Chat 与 Build/Apps 路由及虚拟滚动防重放门禁）在 Gemini 限流时一键切流；引入单失败链 1 次预算的协议简写/漏围栏柔性自愈 |

### V4 对比 `MCP-SuperAssistant-G` 的三大原生优势

| 维度 | `MCP-SuperAssistant-G` 方案痛点 | `Gemini Coding Bridge` V4 原生破局方案 |
| :--- | :--- | :--- |
| **本地部署链路** | 浏览器无法直接拉起 `stdio` 进程，用户必须先装 Node.js，再手动开终端挂着 `npx @srbhptl39/mcp-superassistant-proxy --port 3006` 本地 HTTP/SSE 代理服务器 | **零额外 Proxy、零监听端口**！直接由我们现成的 **Rust `gcb-host` 充当原生本地 MCP Client Hub**：既可直接拉起管理 `stdio` 子进程（`npx`/`uvx`/`python`/二进制），也可直连内网 `127.0.0.1` / 局域网 `Streamable HTTP / SSE` 服务（天然绕过浏览器 CORS 且无需扩展申请 `<all_urls>` 权限！） |
| **安全与凭据隔离** | API Token / Header 若配在浏览器扩展或明文代理命令中，容易暴露在扩展 Storage 或命令行历史里；且缺乏与本地代码权限模式的统一联动 | **`mcp_servers.json` 与密钥全部留在本地 Host 侧**（扩展端只见脱敏后的 Server 状态与工具 Schema，绝不触碰 `env` 密钥）；统一接入 GCB **Ask / Edit / Agent** 三档权限与 `approvalId` 审批卡片 + 敏感输出脱敏 |
| **多代理协同能力** | 单会话循环，外部重度 MCP 查询会直接塞满主对话上下文 | **与 V3 Subagent 无缝融合**：子代理（如 `explore` / `reviewer`）可按角色授权直接调用只读本地 MCP 工具（以及 Gemini 原生只读连接器），在独立后台标签页里消化海量返回数据，只把精炼结论汇报给主代理 |

## 二、核心边界设计：Gemini 原生「Customize → Connectors」与扩展本地 MCP 的双通道协同

Gemini 网页端本身已经具备 `Customize → Connectors`（自定义连接器 / 远程公网 MCP + Google Search / Gmail / Drive / GitHub 等云端连接器）能力，这些工具是在 **Google 云端服务器侧直接通过原生 Function Calling 调用的**，完全不经过我们的 `gcb` 代码块。

### 1. 黄金职责划分：「云端归 Gemini Connectors，本机与内网归 GCB Host」

| 维度 | **通道 A：Gemini 云端原生 Connectors**<br>（Gemini 服务器直连执行） | **通道 B：GCB 扩展本地 MCP Hub**<br>（Rust `gcb-host` 本地进程执行） |
| :--- | :--- | :--- |
| **执行位置** | Google 云端推理服务器（原生 Function Calling，零文本协议开销） | 用户本机 `gcb-host` 守护进程（通过 GCB/1 ```` ```gcb ```` 代码块桥接） |
| **最适合接什么** | **公网 SaaS 与官方生态**：Google Search、Workspace (Gmail/Drive/Docs)、公网 OAuth 版 GitHub / Linear / Notion / Slack 等已上架或公网 HTTPS 可达的远程 MCP | **Google 服务器无法访问的本机与内网能力**：<br>1. 本地 `stdio` 命令行 MCP（本地 SQLite/Postgres、Docker、Playwright 本地浏览器调试、桌面自动化、IDA/Ghidra、本地知识库）<br>2. 公司内网 / VPN / `127.0.0.1` 私有部署的 MCP 服务（无需公网暴露或内网穿透）<br>3. 需要读取本机环境变量或访问当前授权代码目录的本地工具 |
| **模型调用方式** | Gemini 模型内部原生 `tool_call`（对 Prompt 零 Schema 注入负担，网页自动渲染连接器调用轨迹） | 在回复末尾输出 ```` ```gcb ```` JSON 信封，调用 `local_mcp__<server>__<tool>` |
| **能否单轮混合协同** | **完全支持！** Gemini 可在同一轮思考中先用**云端 Connector** 查线上 Issue / 搜最新文档，紧接着在同一条回复末尾输出 ```` ```gcb ```` 块调**本地工具**改代码或调**本地数据库 MCP** 验数据，一气呵成！ |

### 2. 防止双通道打架的五大关键技术设计

1. **本地 MCP 显式前缀 `local_mcp__<server>__<tool>` + Prompt 双通道协同声明**：
   * 废除原先 `prompt.ts` 中“只使用下列本地工具”的排他措辞，明确声明：**公网/云端 Connectors 直接用原生工具能力调用（切勿写进 `gcb` 块）；读写本地项目文件、跑本机命令、派发子代理或调用下方 `local_mcp__*` 本机/内网工具时，在回复末尾输出 ```` ```gcb ```` 代码块**。
   * 万一模型把疑似云端 Connector 的名字写进了 `gcb` 块，扩展在 1ms 本地拦截并明确提示模型：“该工具不在本地 `gcb-host` 目录中；若它是 Gemini 云端 Connector，请直接用你的原生工具能力调用，不要放入 `gcb` 代码块”。
2. **DOM 适配器防“半轮抢跑”保护（`extension/src/adapter/{selectors,reader,index}.ts`）**：
   * Gemini 调用云端 Connector 时会经历「正在调用连接器加载动画 → 云端返回 → 继续吐正文及 `gcb` 代码块」。扩充 `streamingIndicators` 覆盖原生连接器/思考块加载节点，并在检测到原生连接器活动时自适应放宽稳定窗口（`180ms → 650ms`），绝不在云端查资料中途误判成“回复结束且无工具块”而暂停。
3. **云端连接器「原生网页确认卡片」联动透传**：
   * 当云端连接器执行写操作（如推 GitHub、发邮件）并在 Gemini 网页弹出原生确认卡片时，DOM 读取器识别 `nativeConfirmationPending: true` 并提取摘要，在主工作台顶栏与流内醒目提示：**「⚠ Gemini 云端连接器正在等待网页端确认 — [一键跳转至 Gemini 页面确认 ↗]」**（含后台子代理标签页触发时的状态透传，绝不静默卡死）。
4. **输入框 `@` 语法精准分流（`loop.ts` & `workbench/ui.ts`）**：
   * 只有当 `@<token>` **精确命中当前会话已存在的 `subagentId`**（如 `@explore-1`）时才路由给子代理纠偏；用户输入 `@GitHub`、`@Google Drive` 等连接器唤起指令时，100% 原样透传至 Gemini 网页输入框触发原生连接器。
5. **导入配置时的云端重复挂载提醒**：
   * 一键扫描导入本机 Claude Desktop / Cursor 配置时，若检测到 `github`、`notion`、`slack`、`linear` 等常见公网服务，工作台温和提示：“若已在 Gemini 网页 `Customize → Connectors` 开启，建议此处保持关闭以节省上下文；仅在访问内网私有实例或本机凭据时开启本地托管”。

## 三、本地 `gcb-host` MCP 模块详细设计

### 1. 拓扑链路（坚守 ADR-02 与 ADR-05）

```text
                       ┌────────────────────────────────────────────────────┐
                       │ Google Cloud (Gemini 服务端直连执行)               │
                       │  └─ Customize → Connectors (GitHub / Search / SaaS)│
                       └─────────────────────────▲──────────────────────────┘
                                                 │ 原生 Function Calling (云端直通)
┌────────────────────────────────────────────────┴──────────────────────────┐
│ Gemini Web Tab(s)  ◄── DOM 桥接 (流式过滤 + 原生连接器加载态/确认卡感知)  │
└────────────────────────────────────────────────▲──────────────────────────┘
                                                 │
┌────────────────────────────────────────────────┴──────────────────────────┐
│ Chrome MV3 Extension (仅 gemini.google.com 权限，无需 <all_urls>)         │
│  ├─ Workbench UI (三栏工作台：云端连接器跳转提醒 + 本地 MCP 管理与审批卡) │
│  ├─ Tiered Local MCP Catalog (local_mcp__* 紧凑索引 + 1ms Meta-Tools)     │
│  │    ├─ tool_lookup({ query })      ──► 扩展内存 1ms 秒回                │
│  │    └─ get_tool_schema({ names })  ──► 扩展内存 1ms 秒回                │
│  └─ AgentRuntime & SubagentOrchestrator (Fast-Fail + Schema-on-Error)     │
└────────────────────────────────────────────────┬──────────────────────────┘
                                                 │ Chrome Native Messaging (零监听端口)
                                                 ▼
┌───────────────────────────────────────────────────────────────────────────┐
│ Rust Native Host (`gcb-host` = 本地编程工具 + 本机/内网 MCP Client Hub)   │
│  ├─ Built-in Tools (read/edit/search/run_command/start_job/worktree)      │
│  ├─ Policy & Redaction Gate (Ask/Edit/Agent + MCP readOnlyHint + 脱敏)    │
│  └─ McpHubManager (连接池、生命周期、Windows Job Object 子进程树回收)      │
│       ├─ [Stdio Transport] ──► 本机 MCP 子进程 (SQLite / Docker / Playwright)
│       └─ [HTTP/SSE Client] ──► 内网 / 127.0.0.1 私有 MCP 服务 (免内网穿透) │
└───────────────────────────────────────────────────────────────────────────┘
```

### 2. 兼容主流生态的本地配置体系（`mcp_servers.json`）

* **存储位置**：
  * 全局配置：`%LOCALAPPDATA%\GeminiCodingBridge\mcp_servers.json`（macOS/Linux 为 `~/.local/share/gemini-coding-bridge/mcp_servers.json`）。
  * 项目级可选配置（**首次需用户在工作台显式点击「信任此项目 MCP」后生效**，防止陌生仓库 `.mcp.json` 自动执行恶意命令）：`<workspace>/.gcb/mcp.json` 或兼容读取 `<workspace>/.mcp.json`。
* **配置格式**：兼容 Claude / Cursor 标准 `mcpServers` JSON，原生支持 `enabled`、`trust` 与 `${ENV_VAR}` 系统环境变量展开（扩展前端永远不接触明文密钥）：

```json
{
  "mcpServers": {
    "sqlite_local": {
      "enabled": true,
      "transport": "stdio",
      "command": "uvx",
      "args": ["mcp-server-sqlite", "--db-path", "./dev.db"],
      "trust": "ask_by_annotation",
      "timeoutMs": 30000
    },
    "intranet_api": {
      "enabled": true,
      "transport": "streamable_http",
      "url": "http://10.10.2.15:8080/mcp",
      "headers": {
        "Authorization": "Bearer ${INTRANET_MCP_TOKEN}"
      },
      "trust": "always_ask"
    }
  }
}
```

### 3. 渐进式上下文注入与 Schema-on-Error 自愈

1. **Tier 1 — 内置核心编程工具**：始终展示极简高命中签名。
2. **Tier 2 — 已启用本地 MCP 工具（`local_mcp__*` 自适应紧凑索引）**：
   * 启用工具 **≤ 12 个** 时：直接列出紧凑单行必填签名（自动提取 `oneOf/anyOf` 互斥必填项）：
     `- local_mcp__sqlite_local__read_query(query) — Execute a SELECT query on local SQLite db`
   * 启用工具 **> 12 个** 时：每个 Server 展示前 3 个高频/只读工具签名，其余折叠为分组摘要，引导模型按需调用 `tool_lookup` / `get_tool_schema`。
3. **Tier 3 — Fast-Fail 与 `-32602` 自动补 Schema**：
   * 未知工具名 1ms 本地拦截并给出近似候选；
   * 必填参数缺失或 MCP Server 返回 JSON-RPC `-32602` / `isError: true` 参数校验错误时，自动拼接 `compactInputSchema` 回传，下一轮一次修正。

### 4. 安全边界、权限联动、大输出落盘与 V3 子代理融合

* **进程与管道安全**：`stdio` 子进程绑定 Windows Job Object / Unix PGID 干净回收；`stderr` 独立环形日志采集，绝不污染 Native Messaging `stdout`；净化子进程环境变量。
* **三档权限联动**：**Ask 模式**仅放行只读 MCP 工具；**Edit 模式**只读免批、非只读/破坏性工具必弹工作台审批卡并绑定一次性 `approvalId`；**Agent 模式**仅拦截 `destructiveHint: true` 高危工具。
* **脱敏与超大输出落盘**：所有 MCP 返回先过 `gcb-host` 凭据脱敏器；超过 `48 KiB` 的大文本自动摘取头部摘要并将完整原文写入受管临时缓存文件供 `read_files` 分段读取；二进制图片落盘返回路径，拒绝 Base64 撑爆输入框。
* **V3 子代理并行融合**：`explore` / `reviewer` 子代理仅继承只读 `local_mcp__*` 工具（同时可自由使用账号已开启的云端只读 Connectors），在独立后台标签页消化大输出后只把高密度结论带回主会话。

## 四、V4 分阶段实施路线图（4 个 Phase）

1. **Phase 1：Rust `gcb-host` 原生本地 MCP Client Hub**（`host/src/mcp/{config,stdio,http,hub}.rs` + `rpc.rs` 管理与审批调用接口 + Mock Stdio/HTTP Server 集成测试）。
2. **Phase 2：双通道 Prompt 协同、DOM 原生连接器感知与渐进式自愈目录**（`adapter` 防抢跑与原生确认卡检测、`@Connector` 分流、`extension/src/mcp/{catalog,meta-tools}.ts` + Vitest 单测）。
3. **Phase 3：三栏工作台 MCP 管理面板与 `/mcp` 快捷指令**（右侧「MCP 扩展」标签页、Server/单工具开关、Claude/Cursor 导入与云端重复提醒、排障日志查看）。
4. **Phase 4：全链路 Playwright E2E 联调与文档沉淀**（更新 `ADR-10` 与 `README.md`）。
