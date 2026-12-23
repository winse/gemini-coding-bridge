# GCB Dock Practical Recipes（实战配方集）

These copy-paste recipes show the three highest-leverage workflows unlocked by **`gcb-dock`** when paired with **Cursor, Claude Code, Codex CLI, or Antigravity**.

| Recipe | Target Model | Mode | Best For |
| :--- | :--- | :--- | :--- |
| [1. Heterogeneous Second-Opinion Code Review](./heterogeneous-code-review.md) | `aistudio` or `gemini-web` | `read_only` | Catching blind spots after a complex refactor in Claude Code / Cursor / Codex |
| [2. Full-Repo Architecture & Security Audit](./full-repo-architecture-audit.md) | `aistudio` | `read_only` | Large-context audits across dozens of files with zero API cost |
| [3. Zero-Conflict Parallel Test Generation](./worktree-parallel-tests.md) | `gemini-web` / `aistudio` | `edit` + `use_worktree: true` | Writing & running unit tests in an isolated Git Worktree while you keep coding |

## Prerequisites

1. Install the official Chrome extension (`google` flavor: Gemini Web + Google AI Studio) from GitHub Releases. *(Note: `chatgpt` / `all` flavors are reserved for local source development only.)*
2. Connect your IDE / CLI once:
   ```bash
   gcb-setup install-agent all
   ```
3. See [GCB Dock Guide](../DOCK_GUIDE.md) for dedicated multi-account Chrome profiles (`--chrome-user-data-dir`) and background keep-alive tips.
