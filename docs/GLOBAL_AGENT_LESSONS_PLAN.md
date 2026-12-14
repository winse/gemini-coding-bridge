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
- 同一个命令**失败 2 次就停**，先查错题集，再换策略；问题解决后**必须写回**错题集。
- **全局只有一份**：所有项目（gemini-coding-bridge、foundry、AgentVault、WorkThings…）、所有 Agent（Antigravity、GCB）共用同一个错题集，**一个项目里学到的经验，其他项目直接复用**。

## 2. 存放结构（全局唯一）

做成一个 Antigravity 全局插件。`~/.gemini/config/plugins/` 是官方的全局加载目录，插件里的 `rules/AGENTS.md` 在所有项目中**始终生效**：

```
C:\Users\P16\.gemini\config\plugins\agent-lessons\
├── plugin.json
├── rules\AGENTS.md            ← 始终注入的精简索引（目标 ≤ 4 KiB）：熔断规则 + 环境基线 + 每条错题一行摘要
├── lessons\                   ← 错题详情，按需读取
│   ├── README.md              ← 条目模板与写入规范
│   ├── L001-git-push-hang-windows-ssh.md
│   └── ...
├── scripts\                   ← 把正确做法固化成脚本，任何项目都直接调用
│   └── git-push-safe.ps1
└── skills\record-lesson\SKILL.md  ← “记错题”流程：查重 → 写条目 → 更新索引 → 计数 +1
```

- **Antigravity**：插件一启用，所有工作区都会自动加载，不需要逐个项目配置。
- **GCB**：目前只读项目根目录的 `AGENTS.md / GEMINI.md / CLAUDE.md`（[read.rs](file:///e:/winsegit/gemini-coding-bridge/host/src/filesystem/read.rs#L257)），读不到全局文件。需要**改 host 的 bootstrap**：在项目规范之外，额外注入全局索引（路径可配置，默认指向上面的 `rules/AGENTS.md`；单独设字节预算，并做敏感信息过滤），注入时标记为 `[全局错题集]`。
- **项目级 `AGENTS.md`**：只放该项目特有的规范，不再放通用错题，避免同一份内容存两处。
- 全局目录在本机，不进任何公开仓库，所以本机路径、代理这类信息可以如实记录。

每条错题的固定格式：
- **症状指纹**：能直接 grep 到的报错原文或现象（例如 `SSH_EXIT=255`、`git push` 无输出挂起）
- **根因**：确认过的写“已确认”，推测的写“推测”
- **正确做法**：可以直接复制执行的命令或脚本
- **禁止的无效尝试**：明确写出“不要再做 X”
- **验证方法**、**出现次数 / 日期 / 来源会话**

## 3. 执行步骤

1. **挖历史错题**：扫描 `.gcb/logs/` 和近期 Antigravity transcript，找出重复出现的失败模式（同一类报错 ≥ 2 次，或耗时 ≥ 10 分钟的），按“出现次数 × 耗时”排优先级。候选：
   - L001 Windows 下 `git push` 卡死（PATH 里先命中 Windows OpenSSH；PortableGit ssh 正常；fake-IP 代理 `198.18.x.x`）
   - shell 混用：PowerShell / cmd / bash 语法写错（你在会话里专门纠正过）
   - 后台长命令没有超时，挂死后反复手动终止
   - 其他挖出来的条目
2. **复现确认 L001 的根因**：确认 GCB host 环境下 `git push` 卡住的具体原因（`GIT_SSH` 是否被继承、是否在等 tty/known_hosts 提示），不把推测当结论写进去。
3. **建全局插件骨架**（`plugin.json`、`lessons/README.md` 模板），写 L001 等条目。
4. **写 `scripts/git-push-safe.ps1`**（放在全局插件里）：强制 `GIT_SSH_COMMAND=PortableGit ssh -o BatchMode=yes -o ConnectTimeout=10`、`GIT_TERMINAL_PROMPT=0`，加超时，失败时自动尝试 443 端口，并输出诊断信息。
5. **写全局 `rules/AGENTS.md`**，包含：
   - **熔断规则**：同一命令或同类错误失败 2 次 → 停止重试 → 查 `docs/lessons` → 换策略；解决后追加或更新条目
   - **执行环境规则**：Windows、明确用 PowerShell 语法；网络或交互类命令一律加非交互参数和超时
   - **错题索引**：每条一行，格式为「症状指纹 → 做法 / 脚本绝对路径」
6. **写 `record-lesson` skill**：熔断触发或问题解决后，按固定流程写回错题集（先查重；已有条目则次数 +1 并补充新情况）。
7. **改 GCB host 注入全局索引**：`read.rs` 增加全局错题集加载，带 Rust 测试；extension 侧的首轮提示词加 `[全局错题集]` 段，带 vitest 测试。
8. **验证**：
   - Antigravity：在 **另一个项目**（如 foundry）新开会话，确认索引已在上下文中。
   - GCB：新开会话执行“推送并打 tag”，确认第一次就调用 `git-push-safe.ps1`。

## 4. 需要你确认的决策

> [!IMPORTANT]
> 1. ✅ 已确定：错题集是**全局唯一**的。
> 2. 全局目录是否需要用 **git 管理**（本地私有仓库，方便追踪错题的增删和回滚）？
> 3. GCB 的改动（第 7 步，注入全局索引）是这次一起做，还是先做第 1～6 步，让 Antigravity 先用起来？
