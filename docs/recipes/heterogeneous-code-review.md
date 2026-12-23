# Recipe 1: Heterogeneous Second-Opinion Code Review（异构模型交叉盲审）

## Why This Works

When the same model writes a complex refactor and also reviews it, it often repeats its own hidden assumptions. Using `gcb-dock`, you can stay inside **Claude Code**, **Cursor**, or **Codex** and delegate a strict, read-only blind review to a **different model family** running in a background browser tab (`aistudio` or `gemini-web`) — with zero extra API spend.

## Prerequisites

* Install the official Chrome extension (`google` flavor: Gemini Web + Google AI Studio) and stay signed in to your Google account. *(Local source developers running `all` / `chatgpt` dev builds can also target `chatgpt`.)*
* Ensure `gcb-dock` is registered (`gcb-setup install-agent auto`).

## Copy-Paste Prompt (in Claude Code / Cursor / Codex)

```text
Use gcb-dock to dispatch a read-only task to aistudio (or gemini-web):
Review the uncommitted changes and latest commit in this workspace focusing on:
1. Race conditions, deadlocks, and resource leaks
2. Error recovery and partial-failure rollback paths
3. Security boundaries (path traversal, permission checks, secret leakage)

Constraints:
- mode: read_only (do not edit any files)
- Report only high-confidence findings with exact file:line citations and concrete fix suggestions.
```

## Chinese Prompt Variant（中文提示词模板）

```text
用 gcb-dock 派发给 aistudio（mode: read_only）：
对当前仓库未提交改动和最近一次提交做独立盲审，重点检查：
1. 并发竞态、死锁与资源泄漏
2. 异常恢复路径与原子回滚边界
3. 路径越权、权限校验与敏感信息泄露风险

约束：
- 仅只读审阅，不修改文件
- 只输出高置信度缺陷，每条附精确的 file:line 与最小修复建议。
```

## Multi-Turn Follow-Up

After `gcb_dispatch` returns a `conv_id`, you can ask follow-up questions in the same parked browser tab without re-explaining context:

```text
Use gcb_followup on that conv_id: for finding #2, propose a minimal regression test case that reproduces the race condition.
```
