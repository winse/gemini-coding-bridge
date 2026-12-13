# Task Brief Template (`.gcb-task/<task_id>/brief.md`)

Use this high-signal template when dispatching subagent work via `gcb_dispatch` from Antigravity, Cursor, Codex CLI, or Claude Code.

---

```markdown
# Goal
Implement <feature / bugfix / audit> in `<module_or_package>` so that <expected behavior>.

# Context & Known Facts
- Current behavior / symptom: <exact error message, failing test, or architectural gap>
- Relevant entrypoints:
  - `<path/to/file1>`
  - `<path/to/file2>`

# Constraints & Safety Boundaries
- Workspace root is strictly locked to `<workspace_dir>`.
- Only modify files relevant to this task; preserve public API backwards compatibility unless listed above.
- Do not touch `.env`, secrets, or unrelated configuration files.

# Acceptance & Verification Steps
1. Implement the changes and add/update unit or integration tests covering happy path and edge cases.
2. Run `<cargo test ... | npx vitest run ... | pytest ...>` until all checks pass.
3. Write a concise summary of:
   - Root cause / design choices
   - Exact list of created/modified files
   - Verification commands executed and their pass counts
   into the assigned `.gcb-task/<task_id>/result.md` file, and place `DONE` alone on the final line.
```
