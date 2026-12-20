# Recipe 2: Full-Repo Architecture & Security Audit（大上下文全仓架构审计）

## Why This Works

**Google AI Studio** offers a large context window well suited for reading dozens of interconnected modules in one pass. Routing a read-only audit through `gcb-dock` lets your primary IDE stay lean and responsive while AI Studio maps out architecture boundaries, dead code, or security invariants.

## Copy-Paste Prompt (in Cursor / Claude Code / Codex / Antigravity)

```text
Use gcb-dock to dispatch a read-only task to aistudio:
Perform an end-to-end architecture and security boundary audit of this repository:
1. Trace every entry point that reads/writes files or spawns subprocesses.
2. Verify whether sensitive path filters and workspace root confinement are enforced consistently across all entry points.
3. Identify top 5 structural maintenance risks (oversized modules, circular dependencies, fragile assumptions).

Output a concise Markdown report with exact file paths and line ranges. Do not modify any files.
```

## Chinese Prompt Variant（中文提示词模板）

```text
用 gcb-dock 派发给 aistudio（mode: read_only）：
对当前仓库做一次全链路架构与安全边界审计：
1. 梳理所有涉及文件读写与子进程执行的入口点；
2. 核对敏感路径拦截与工作区根目录隔离是否在全部入口一致生效；
3. 列出最值得优先重构的 5 个结构性维护风险（超大模块、隐式耦合、脆弱假设）。

约束：只读分析不改文件，输出精炼 Markdown 报告并附精确文件路径与行号范围。
```

## Pro Tip

If you want to keep the audit report in the repo, ask your main IDE agent to save the returned summary into `docs/` after you inspect it.
