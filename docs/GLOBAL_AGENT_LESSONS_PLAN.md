# 错题集（Agent Lessons）建设计划

## 0. 现状诊断（为什么一直重复犯错）

以「发布 0.2.3」会话 `s-mxn2ilkv-8ylv` 为例（17:29 → 18:01，push 花了 **30+ 分钟**）：

| 时间 | 动作 | 结果 |
| :-- | :-- | :-- |
| 17:48 | 查 git config + 裸 `ssh -T` | `SSH_EXIT=255`（用到的是 `C:\WINDOWS\System32\OpenSSH\ssh.exe`） |
| 中间多次 | `git push origin main`（后台跑） | 卡住 → 手动终止，反复 3～4 次 |
| 17:58 | 查 Python/端口/代理，换 `E:\local\PortableGit\usr\bin\ssh.exe -T`（22 / 443） | **两个端口都认证成功** |
| 18:01 | `$env:GIT_SSH_COMMAND=<PortableGit ssh> -o BatchMode=yes …; git push; git tag; git push tag` | ✅ 成功 |

问题的根源不在技术本身，而在**没有记忆**：
1. **会话之间没有经验沉淀**：仓库根目录没有 `AGENTS.md`，全局 `~/.gemini/GEMINI.md` 也是空的。GCB 的 Round-1 启动注入（[read.rs](file:///e:/winsegit/gemini-coding-bridge/host/src/filesystem/read.rs#L257)）和 Antigravity 都会读 `AGENTS.md`，但这个文件不存在，所以每个新会话都是从零开始。
2. **没有熔断规则**：同一个命令卡住后，没有换思路，而是原样重试。
3. **会卡住的命令没有加非交互保护**：`git push` 没有 `BatchMode`、`GIT_TERMINAL_PROMPT=0`，也没有超时，一卡就是挂死。

## 1. 目标

- 同类问题**第二次遇到时，第一次尝试就用已验证的做法**。
- 同一个命令**失败 2 次就停**，触发熔断与错题匹配，再换策略；问题解决后**必须写回**错题集。
- **全局只有一份**：所有项目（gemini-coding-bridge、foundry、AgentVault、WorkThings…）、所有 Agent（GCB、Antigravity，以及后续接入的 Claude Code / Codex）共用同一个错题集，**一个项目里学到的经验，其他项目直接复用**。

## 2. 存放结构（主数据归 `~/.gcb/lessons/`，宿主插件做薄挂载壳）

将**唯一数据源**收敛到 GCB 自有的用户级受管目录 `~/.gcb/lessons/`（Windows 下为 `%USERPROFILE%\.gcb\lessons\`），而不是直接寄生在某个单一客户端的私有插件目录中；Antigravity 等外部 Agent 通过“薄插件壳 + 目录联接（Directory Junction / Symlink）”挂载同一份数据：

```text
C:\Users\P16\.gcb\lessons\               ← 全局唯一主目录（独立 git init 本地私有仓库）
├── .git\                                ← 本地版本追踪，支持审计与一键回滚
├── AGENTS.md                            ← 始终注入的精简基线（目标 ≤ 4 KiB）：熔断规则 + 环境基线 + 每条错题一行摘要
├── items\                               ← 错题详情，按需注入或查询
│   ├── README.md                        ← 条目模板与写入规范
│   ├── L001-git-push-hang-windows-ssh.md
│   └── ...
├── scripts\                             ← 把正确做法固化成脚本，任何项目都直接调用
│   └── git-push-safe.ps1
└── skills\record-lesson\SKILL.md        ← “记错题”流程：查重 → 写条目 → 更新索引 → 计数 +1

C:\Users\P16\.gemini\config\plugins\agent-lessons\   ← Antigravity 全局插件薄挂载壳（由 gcb-setup 生成/维护）
├── plugin.json
├── rules\AGENTS.md                      ← 硬链接或指向 ~/.gcb/lessons/AGENTS.md（或 rules 目录 Junction）
└── skills\                              ← Directory Junction (mklink /J) → ~/.gcb/lessons/skills
```

为什么主目录放 `~/.gcb/lessons/` 而不是 `~/.gemini/config/plugins/`：
- **解除宿主倒挂**：`~/.gemini/` 是 Antigravity 私有目录，重装/清理插件或其他 CLI（Claude Code、Codex）接入时不应反向依赖它；`~/.gcb/` 本身就是 GCB 已有的全局受管主目录（与 `daemon.json` 同级）。
- **兼容 GCB 工作区沙箱隔离**：GCB 会话严格绑定在当前业务仓库根目录（`BoundSession.effective_root`），普通文件工具不能越界读写其他目录。放在 `~/.gcb/lessons/` 下，`gcb-host` 可将其作为内部受管存储提供安全读写，无需给用户弹跨目录授权窗。
- **独立 Git 管理更干净**：`~/.gcb/lessons/` 可直接 `git init` 为独立本地私有仓库，本机路径、代理端口等信息可如实记录，既不进入任何公开业务仓库，也不会混入 `~/.gemini` 下的其他运行缓存。
- **项目级 `AGENTS.md` 职责单一**：业务仓库内的 `AGENTS.md` 只放该项目特有的架构与开发规范，不再重复存放通用错题。

每条错题（`items/L00x-<slug>.md`）采用“轻量 Frontmatter + 固定正文结构”，兼顾 `gcb-host` 自动指纹匹配与人工阅读：
- **Frontmatter 元数据**：`id`（如 `L001`）、`commands`（关联命令前缀，如 `["git push", "ssh"]`）、`fingerprints`（可直接子串/正则匹配的报错特征列表）、`tags`（如 `["windows", "git", "ssh"]`）、`occurrences`（出现次数）、`updated_at`
- **症状指纹**：能直接 grep / 匹配到的报错原文或超时现象（例如 `SSH_EXIT=255`、`Connection timed out`、`git push` 超时无输出）
- **根因**：确认过的写“已确认”，推测的写“推测”
- **正确做法**：可以直接复制执行的命令或 `~/.gcb/lessons/scripts/` 下的脚本绝对路径
- **禁止的无效尝试**：明确写出“不要再做 X”
- **验证方法**、**出现次数 / 日期 / 来源会话**

## 3. 触发与交互机制（三层联动：上下文注入 vs. 专用 Tool）

单纯靠“全量塞上下文”会随错题增长撑爆首轮 Token，而单纯靠“提供查询 Tool”又无法做到**事前第一次就不犯错**（且大模型报错后经常懒得主动调查询工具，在 Gemini 网页版还会多耗一轮 10～20 秒的 DOM 往返）。因此采用**三层联动**：

| 层级 | 触发时机 | 机制（Push / Pull） | 传递内容与预算 | 解决的核心问题 |
| :-- | :-- | :-- | :-- | :-- |
| **L1 事前预防** | 会话启动（Round-1） | **精简上下文常驻注入（Push）** | `~/.gcb/lessons/AGENTS.md`（严格 `≤ 4 KiB`）：环境基线 + 非交互超时铁律 + Top 高频错题一行索引 | 像 L001 这类已知高频坑，**第一次执行 `git push` 就直接走 `git-push-safe.ps1`**，拒绝“先挂死一次再查错题” |
| **L2 事中熔断** | 命令报错 / 超时 / 连续失败 | **Host 自动指纹匹配并随报错同轮回传（Push）** | `gcb-host` 用失败命令 + `exit_code` + `stderr` 匹配 `items/*.md` 的 `fingerprints`，自动将 Top 1～2 条完整详情附在本次错误结果末尾；同一命令签名连续失败 ≥ 2 次时注入 `[熔断警告]` | **0 额外工具轮次、100% 触发率**，不依赖模型自觉调 Tool，报错当轮立刻看到“根因 + 正确做法 + 禁止的无效尝试” |
| **L3 主动查与写回** | 自动匹配未命中 / 问题解决后 | **受控专用 Tool（Pull & Write）** | `lesson_search`（按关键词/标签/ID 查完整条目）与 `lesson_record`（查重、新增条目或计数 `+1`、原子更新 `AGENTS.md` 一行索引并自动 `git commit`） | **安全穿透 GCB 工作区隔离**（仅限操作 `~/.gcb/lessons/`，禁止路径穿透），由 Rust 保证编号递增与索引格式不损坏，同时可经 MCP 暴露给外部 Agent 共用 |

## 4. 执行步骤

1. **挖历史错题**：扫描 `.gcb/logs/` 和近期 Antigravity transcript，找出重复出现的失败模式（同一类报错 ≥ 2 次，或耗时 ≥ 10 分钟的），按“出现次数 × 耗时”排优先级。候选：
   - L001 Windows 下 `git push` 卡死（PATH 里先命中 Windows OpenSSH；PortableGit ssh 正常；fake-IP 代理 `198.18.x.x`）
   - shell 混用：PowerShell / cmd / bash 语法写错（在会话里多次纠正过）
   - 后台长命令没有超时，挂死后反复手动终止
   - 其他挖出来的条目
2. **复现确认 L001 的根因**：确认 GCB host 环境下 `git push` 卡住的具体原因（`GIT_SSH` 是否被继承、是否在等 tty/known_hosts 提示），不把推测当结论写进去。
3. **初始化 `~/.gcb/lessons/` 主目录与本地 Git 仓库**：建立 `items/README.md` 模板（含 Frontmatter 规范），写入 L001 等首批确认条目，并完成首次本地 `git commit`。
4. **写 `~/.gcb/lessons/scripts/git-push-safe.ps1`**：强制 `GIT_SSH_COMMAND=PortableGit ssh -o BatchMode=yes -o ConnectTimeout=10`、`GIT_TERMINAL_PROMPT=0`，加超时，失败时自动尝试 443 端口，并输出清晰诊断信息。
5. **写 `~/.gcb/lessons/AGENTS.md`（≤ 4 KiB）**：
   - **熔断规则**：同一命令或同类错误失败 2 次 → 停止原样重试 → 阅读随报错附带的错题提示或调用 `lesson_search` / 查 `~/.gcb/lessons/items/` → 换策略；解决后必须调用 `lesson_record`（或按 `record-lesson` skill）追加/更新条目
   - **执行环境规则**：Windows 下明确用 PowerShell 语法；网络或交互类命令一律加非交互参数和超时
   - **错题索引**：每条一行，格式为「`[L00x]` 症状指纹 / 场景 → 做法 / 脚本绝对路径」
6. **写 `record-lesson` skill 与 Antigravity 薄插件挂载**：
   - 编写 `~/.gcb/lessons/skills/record-lesson/SKILL.md`（查重 → 写条目 → 更新索引 → 计数 `+1` → 本地 git commit）。
   - 在 `~/.gemini/config/plugins/agent-lessons/` 生成 `plugin.json` 并通过 Windows Directory Junction（`mklink /J`）/ 硬链接挂载到 `~/.gcb/lessons/`（后续集成进 `gcb-setup` 一键维护）。
7. **改造 GCB Host 与 Extension 接入 L1 / L2 / L3**：
   - **L1（Round-1 注入）**：`read.rs` 增加 `~/.gcb/lessons/AGENTS.md` 加载（路径可配置，独立字节预算 + 敏感信息过滤），Extension 首轮提示词增加 `[全局错题集]` 段。
   - **L2（报错自动匹配与熔断提示）**：`terminal.exec` 失败或超时后，在 Host 侧按 `commands` + `fingerprints` 匹配 `~/.gcb/lessons/items/*.md` 并附带详情摘要；记录会话内命令失败签名计数，连续失败 ≥ 2 次附加显式熔断警告。
   - **L3（受控读写工具）**：在 Host（含 GCB/1 协议与 MCP Server）新增 `lesson_search` / `lesson_record` 工具，严格限制在 `~/.gcb/lessons/` 目录内原子更新条目、索引与本地 Git 提交；补齐 Rust 单测与 Vitest 单测。
8. **双端验证**：
   - **Antigravity**：在另一个项目（如 `foundry`）新开会话，确认全局索引已自动进入上下文，且可正常读取详情与调用脚本。
   - **GCB**：新开会话执行“推送并打 tag”，确认第一次就调用 `git-push-safe.ps1`；模拟触发已知报错指纹，确认当轮报错返回中自动附带对应 `L00x` 错题提示；验证 `lesson_record` 在非 `~/.gcb` 业务工作区下无弹窗安全写回。

## 5. 架构决策记录

> [!IMPORTANT]
> 1. ✅ **全局唯一主目录**：定为 `~/.gcb/lessons/`（独立于具体宿主客户端），Antigravity 通过 `~/.gemini/config/plugins/agent-lessons/` 薄挂载壳共享同一份文件。
> 2. ✅ **读取与触发方式**：采用 **L1 薄索引启动注入（≤ 4 KiB） + L2 报错时 Host 自动指纹匹配附带详情 + L3 `lesson_search` / `lesson_record` 受控工具** 三层联动。
> 3. ✅ **版本管理**：`~/.gcb/lessons/` 初始化为独立本地私有 Git 仓库，每次写入错题后支持自动 commit，便于审计与回滚。
> 4. **推进节奏**：可先落地第 1～6 步（建好 `~/.gcb/lessons/`、L001、`git-push-safe.ps1` 与 Antigravity 挂载立即可用），紧接着完成第 7～8 步 GCB Host / Extension 的 L1～L3 改造。
