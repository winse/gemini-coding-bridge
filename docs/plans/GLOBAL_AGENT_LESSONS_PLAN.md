# 全局经验库（Agent Lessons）建设计划

## 0. 背景与痛点（为什么会重复踩坑）

在实际多会话开发过程中，Agent 经常在同一类环境或工具链问题上反复消耗时间，核心原因有三点：
1. **跨会话缺少经验沉淀**：单个会话排查出的环境/工具链解法没有跨会话留存，新开会话或换一个项目后又从零试错。
2. **缺少失败熔断提示**：同一条命令失败或卡住后，模型容易原样重复执行，而不是立刻停下来换思路。
3. **跨项目无法直接共享**：常规文件读写工具严格限制在当前授权项目目录（`BoundSession.effective_root`）内，缺少一个安全受控的全局经验读写通道。

## 1. 目标

- 同类问题**第二次遇到时，第一次尝试或首次报错当轮就能直接复用已验证的做法**。
- 同一个命令**连续失败 2 次即触发熔断提示**，阻止原样重试；问题解决后可沉淀回全局经验库。
- **环境无关、零预置侵入**：每个开发者的操作系统、Shell、代理和工具链各不相同，**不预置任何机器特定脚本、种子条目或外部客户端插件目录**，完全按需在实际排错过程中由 `lesson_record`（或用户自行维护）自然生长。
- **全局唯一、跨项目复用**：所有项目与接入 `gcb-dock` MCP 的 Agent 共用同一份 `~/.gcb/lessons/` 经验库。

## 2. 存放结构（按需创建于 `~/.gcb/lessons/`）

将**唯一数据源**放在 GCB 自有的用户级受管目录 `~/.gcb/lessons/`（Windows 下为 `%USERPROFILE%\.gcb\lessons\`，支持 `GCB_LESSONS_DIR` 覆盖）。初始状态不预先生成任何文件，首次调用 `lesson_record` 时按需创建：

```text
~/.gcb/lessons/                          ← 全局唯一主目录（按需创建）
├── .git/                                ← 可选：本机装有 git 时自动建库追踪，无 git 则直接忽略
├── AGENTS.md                            ← 首轮按需注入的精简索引（严格 ≤ 4 KiB）：排错原则 + 每条经验一行摘要
└── items/                               ← 经验详情条目，按需匹配或检索
    ├── L001-<slug>.md
    └── ...
```

设计要点：
- **兼容 GCB 工作区沙箱隔离**：GCB 会话严格绑定在当前业务仓库根目录，普通文件工具不能越界读写其他目录。放在 `~/.gcb/lessons/` 下，由 `gcb-host` 作为内部受管存储提供受控读写（严格校验文件名与 ID，禁止 `..` 路径穿越），无需弹跨目录授权窗。
- **可选本地 Git 追踪**：本机装有 `git` 时自动在 `~/.gcb/lessons/` 初始化独立本地仓库并提交记录，不污染业务仓库；若环境未安装 `git` 则静默忽略，不影响经验库读写。
- **项目级 `AGENTS.md` 职责单一**：业务仓库内的 `AGENTS.md` 只放该项目特有的架构与开发规范，跨项目通用排错经验沉淀在 `~/.gcb/lessons/`。

每条经验记录（`items/L00x-<slug>.md`）采用“轻量 YAML Frontmatter + 固定正文结构”，兼顾 `gcb-host` 自动指纹匹配与人工阅读：
- **Frontmatter 元数据**：`id`（如 `L001`）、`title`、`commands`（关联命令前缀）、`fingerprints`（可直接子串或 `re:` 正则匹配的报错特征列表）、`tags`、`occurrences`（出现次数）、`updated_at`、`root_cause_confirmed`
- **正文结构**：症状指纹、根因（已确认 / 推测）、正确做法、禁止的无效尝试、验证方法、记录元数据

## 3. 触发与交互机制（L1 / L2 / L3 三层联动）

单纯靠“全量塞上下文”会随条目增长撑爆首轮 Token，而单纯靠“提供查询 Tool”又无法做到事前预防（且模型报错后未必主动调查询工具，在网页端还会多耗一轮往返）。因此采用**三层联动**：

| 层级 | 触发时机 | 机制（Push / Pull） | 传递内容与预算 | 解决的核心问题 |
| :-- | :-- | :-- | :-- | :-- |
| **L1 事前预防** | 会话启动（Round-1） | **精简索引按需注入（Push）** | 若 `~/.gcb/lessons/AGENTS.md` 存在，自动预载（严格 `≤ 4 KiB` + 凭据脱敏）：排错原则 + 高频经验一行索引 | 已知高频问题在首轮上下文中即可规避；无记录时零额外 Token 开销 |
| **L2 事中熔断** | 命令报错 / 超时 / 连续失败 | **Host 自动指纹匹配并随报错同轮回传（Push）** | `gcb-host` 用失败命令 + `exitCode` + `stderr`/`stdout` 匹配 `items/*.md` 的 `fingerprints` 与 `commands`，自动将 Top 1～2 条 `[经验库命中 L00x]` 附在错误输出末尾；同一命令签名连续失败 ≥ 2 次时注入 `[熔断警告]` | **0 额外工具轮次**，报错当轮立刻看到“根因 + 正确做法 + 禁止尝试”，终端 UI 原始 `uiStderr` 保持干净 |
| **L3 主动查与写回** | 自动匹配未命中 / 问题解决后 | **受控专用 Tool（Pull & Write）** | `lesson_search`（按关键词/命令/标签/ID 查完整条目）与 `lesson_record`（自动查重、新增条目或计数 `+1`、按频次原子重建 `AGENTS.md` `≤ 4 KiB` 索引；有 `git` 时顺带提交，无则忽略） | 安全穿透工作区沙箱（`Edit`/`Agent` 模式免审批写回，`Ask` 模式只读保护），同时经 Loopback `/mcp` 与离线 `gcb-host mcp-stdio` 暴露给外部 Agent 共用 |

## 4. 落地模块清单

1. **核心引擎（`host/src/lessons/mod.rs`）**：
   - `load_global_lessons_bootstrap`：加载 `~/.gcb/lessons/AGENTS.md`（独立 `4 KiB` 预算 + `redact_secrets` 凭据脱敏）。
   - `match_lessons_for_command_failure` & `enrich_command_output_with_lessons`：命令非零退出或超时后自动匹配指纹，维护会话内 `CommandFailureTracker` 连续失败计数并在 `≥ 2` 次时注入 `[熔断警告]`。
   - `execute_lesson_search` & `execute_lesson_record`：按需创建 `~/.gcb/lessons/items/`、查重累加 `occurrences`、重建 `AGENTS.md`（本机有 `git` 时自动建库提交，无则静默忽略）。
2. **Host 协议与 MCP 接入（`host/src/policy.rs`、`host/src/rpc.rs`、`host/src/mcp_server/`）**：
   - `ToolCategory::LessonWrite` 权限分类；接入 GCB/1 `tool.preview` / `tool.call`、Loopback `/mcp` 以及离线 `gcb-host mcp-stdio`。
3. **Extension 提示词与配置台开关（`extension/src/protocol/`、`extension/entrypoints/setup/ui.ts`）**：
   - 首轮提示词按需渲染 `[全局经验库 ~/.gcb/lessons/AGENTS.md]`，并在初始化配置台提供独立预载开关（`bootstrapIncludeGlobalLessons`）。
