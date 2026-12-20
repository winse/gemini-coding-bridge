# Recipe 3: Zero-Conflict Parallel Test Generation with Git Worktree（Worktree 零冲突并行补单测）

## Why This Works

Writing thorough unit tests and edge-case regressions is repetitive and often interrupts your foreground flow. With `use_worktree: true`, `gcb-dock` spawns an isolated Git Worktree so the background web model can edit test files, run `cargo test` / `npm test`, and iterate until green — **without touching your main working tree or triggering file-lock conflicts**.

## Copy-Paste Prompt (in Cursor / Claude Code / Codex / Antigravity)

```text
Use gcb-dock to dispatch an edit task with use_worktree: true (target: auto):
Add unit tests covering edge cases and failure recovery for <TARGET_MODULE_PATH>.

Acceptance criteria:
- Do not change production behavior unless a real bug is uncovered (and clearly flag it if so).
- Run the relevant test suite inside the worktree until all tests pass.
- Return a concise summary of added test cases and the git diff stat.
```

## Chinese Prompt Variant（中文提示词模板）

```text
用 gcb-dock 派发一个 edit 任务（开启 use_worktree: true，target: auto）：
为 <目标模块路径> 补写边界条件与异常恢复路径的单元测试。

验收标准：
- 除发现明确 Bug 外不改动生产逻辑（若发现 Bug 请单独标注）；
- 在隔离 Worktree 内运行对应测试命令直至全部通过；
- 返回新增测试用例清单、测试输出摘要与改动统计。
```

## Reviewing & Merging Back

1. Open the GCB Workbench sidebar to watch progress live or click **Take Over（接管）** at any time.
2. Inspect the isolated Worktree diff in the **Diff** tab (`/review`).
3. Apply the verified changes to your main branch only after you're happy with the diff — or discard the Worktree cleanly with zero residue.
