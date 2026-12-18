---
name: gcb-dock
description: Dispatch independent coding, testing, web-grounded research, or long-context architecture review tasks to Gemini Web, Google AI Studio, or ChatGPT Web background worker tabs via Gemini Coding Bridge (GCB Dock) with strict workspace isolation.
---

# GCB Dock (`gcb-dock`) — External Subagent Orchestration Skill

Use the `gcb-dock` MCP server (`gcb_dispatch`, `gcb_followup`, `gcb_status`, `gcb_cancel`) to offload self-contained engineering or research tasks to a Chrome background tab running **Gemini Web**, **Google AI Studio**, or (when built with the `chatgpt` / `all` extension flavor) **ChatGPT Web** connected to **Gemini Coding Bridge (`gcb-host`)**.

> **Zero Pre-Launch / Pre-Authorization Burden**:
> - If Chrome or `gcb-host` is not open yet, `gcb-host mcp-stdio` stays quiet during startup/handshakes and non-browser calls, and ONLY launches Chrome on demand when `gcb_dispatch` actually requests a background page on `https://gemini.google.com/app` / AI Studio / ChatGPT (honoring `GCB_CHROME_USER_DATA_DIR` / `GCB_CHROME_PROFILE_DIRECTORY` for multi-account setups) and waits for the Loopback daemon to connect.
> - If `workspace_dir` has not been authorized yet, `gcb-host` automatically pops up a native OS confirmation dialog so the user can approve and add the project folder on the spot.

> **Anti-Recursion Guard**: This skill MUST reside in `~/.agents/skills/gcb-dock/SKILL.md` (never in `~/.gemini/config/skills/`). If you are already running inside a GCB browser worker tab executing a `.gcb-task/<task_id>/brief.md` mailbox task, do **NOT** call `gcb_dispatch` recursively—execute the brief directly with your local GCB tools and finish `result.md` with `DONE`.

## Mandatory Workspace Rule (Zero Cross-Project Misrouting)

1. **Always pass `workspace_dir` explicitly as an absolute path** on every `gcb_dispatch` and `gcb_followup` call:
   - Example (Windows): `"workspace_dir": "D:\\projects\\my-service"`
   - Example (macOS / Linux): `"workspace_dir": "/Users/alice/work/my-service"`
2. Never pass `$HOME`, `%USERPROFILE%`, `/`, `C:\`, or temporary directories as `workspace_dir` (`gcb-host` rejects degenerate roots with `WORKSPACE_REQUIRED`).
3. If `gcb_dispatch` returns `WORKSPACE_NOT_AUTHORIZED` (e.g. user clicked Reject on the authorization popup or is in a headless environment), instruct the user to approve the popup or run:
   ```bash
   gcb-setup authorize-dir "<project_path>" --allow-subdirectories
   ```
4. Never change `workspace_dir` mid-conversation during `gcb_followup` (`gcb-host` enforces strict session path locking and rejects mismatches with `WORKSPACE_MISMATCH`).

## When to Delegate to `gcb-dock`

- **Live Web & Documentation Grounding (`target: "gemini-web"`)**: Researching breaking API changes, latest SDK docs, or ecosystem comparisons using Gemini Web's built-in Google Search while saving your primary coding quota.
- **Large-Context Architecture & Codebase Review (`target: "aistudio"`, `mode: "read_only"`)**: Auditing multi-module call chains, security boundaries, or migration plans across dozens of files.
- **ChatGPT Web Execution (`target: "chatgpt"`)**: Available when the Chrome extension is built with `npm run build:chatgpt` or `npm run build:all`; delegates tasks to a background `chatgpt.com` tab using the dedicated TypeScript ChatGPT adapter.
- **Parallel Module Implementation & Unit Test Backfill (`mode: "edit"`, `use_worktree: true`)**: Implementing an isolated feature or writing/fixing tests in a dedicated Git worktree while you continue working on other files in the main working tree without file-lease conflicts.

## High-Signal `brief_text` Template

Keep `brief_text` structured, concrete, and self-verifying:

```markdown
# Goal
<1-2 sentences stating the exact deliverable>

# Scope & Target Files
- Primary files/directories: `src/...`, `tests/...`
- Out-of-scope (do not modify): `...`

# Constraints
- Follow existing code style, types, and error handling conventions.
- Do not introduce unrequested dependencies.

# Verification
- Run `<exact test/typecheck command>` and confirm exit code 0.
- Summarize root cause, modified files, and test output in `result.md`, ending with `DONE` on the last line.
```

## Multi-Turn Workflow

1. **Dispatch**: Call `gcb_dispatch(workspace_dir, brief_text, target, mode, use_worktree)`.
2. **Inspect**: Review the returned `{ conv_id, result_path, result, changed_files, worktree_path }`.
3. **Follow-up (Zero Context Loss)**: If refinements are needed, call `gcb_followup(conv_id, workspace_dir, text)` to continue in the exact same browser tab conversation.
4. **Status / Cancel**: Use `gcb_status(all=true)` to inspect active worker slots or `gcb_cancel(task_id)` to abort a long-running task and release file leases.
