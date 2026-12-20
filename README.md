# Gemini Coding Bridge

**English** | [简体中文](./README.zh-CN.md)

**Turn your existing Google AI Studio, ChatGPT Web, and Gemini Web subscriptions into a zero-API-cost background worker (`gcb-dock`) for Cursor, Claude Code, Codex, and Antigravity — plus a unified local 3-pane coding workbench.**

No API keys. No public ports. Powered by a minimal **Chrome MV3 extension** + native **Rust host (`gcb-host`)** over official Chrome Native Messaging, with atomic `/undo` snapshots, cross-process file locks, Git Worktree isolation, and compile-time 3-flavor permission isolation.

![Gemini Coding Bridge Workbench Preview](./docs/assets/workbench-preview.png)

---

## Why GCB? (What Official Single-Platform Apps Don't Do)

Official desktop apps can connect a single chat window to a local folder. **Gemini Coding Bridge** solves the cross-ecosystem engineering workflows they won't build:

| Capability | Single-Platform Native Folder | Gemini Coding Bridge | Why It Matters |
| :--- | :--- | :--- | :--- |
| **IDE / CLI Reverse Dispatch** | Foreground manual chat only | **`gcb-dock` local MCP worker pool** | Delegate independent tasks from Cursor / Claude Code / Codex to background browser tabs |
| **Multi-Model Coverage** | Locked to one vendor | **AI Studio + ChatGPT Web + Gemini Web** | Run heterogeneous **Second Opinion** code reviews or `/compact` handoff when rate-limited |
| **Local Environment** | Restricted sandbox | **Native Rust host (`gcb-host`)** | Reuses your real `~/.ssh`, private registries, toolchains, and local `stdio`/HTTP MCP servers |
| **Concurrency & Rollback** | Direct in-place writes | **`SnapshotStore` `/undo` + Diff + Git Worktree** | Parallel agents never stomp on your main working tree; review all diffs before merging |
| **Signal-to-Noise Ratio** | Raw logs flood context | **`@path:L1-L2` + terminal denoiser + `~/.gcb/lessons/`** | Strips progress bars, preserves stack traces, and shares debugging lessons across projects |

---

## Ready-to-Use `gcb-dock` Recipes

Start with the three highest-leverage workflows in [`docs/recipes/`](./docs/recipes/README.md):

1. **[Heterogeneous Second-Opinion Code Review](./docs/recipes/heterogeneous-code-review.md)** — Finish a refactor in Claude Code or Cursor, then blind-review the diff with ChatGPT Web or AI Studio in `read_only` mode.
2. **[Full-Repo Architecture & Security Audit](./docs/recipes/full-repo-architecture-audit.md)** — Leverage AI Studio's massive context window for read-only repository audits without burning API credits.
3. **[Zero-Conflict Parallel Test Generation (Worktree)](./docs/recipes/worktree-parallel-tests.md)** — Keep coding on your main branch while a background tab writes and verifies unit tests inside an isolated Git Worktree.

---

## Quick Start (2 Minutes)

### Step 1: Install the Chrome Extension & Rust Native Host

Download the latest extension zip from **[GitHub Releases](https://github.com/winse/gemini-coding-bridge/releases)** (choose one flavor: `google` default / `chatgpt` / `all`), unzip it, and load it at `chrome://extensions/` (**Developer mode -> Load unpacked**). Copy the 32-char **Extension ID** from the extension's Settings panel.

Then install and bind `gcb-host` + `gcb-setup` (automatically verifies `SHA256SUMS.txt`):

**macOS (ARM64) / Linux (x64):**
```bash
curl -fsSL https://raw.githubusercontent.com/winse/gemini-coding-bridge/main/scripts/install.sh \
  | bash -s -- --extension-id <32-CHAR-EXTENSION-ID> --agent all
```

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/winse/gemini-coding-bridge/main/scripts/install.ps1 | iex
# Or run GeminiCodingBridge-Host-Setup-v*.exe (no admin required) from GitHub Releases
```

> Want to run step by step? Install first without flags, then run `gcb-host register --extension-id <ID>` and `gcb-host doctor`.

### Step 2: Connect Your Main IDE / CLI (`gcb-dock`)

If you didn't pass `--agent all` above, connect Cursor, Claude Code, Codex, or Antigravity with one command:

```bash
# Targets: antigravity | cursor | codex | claude | all
gcb-setup install-agent all
```

* Pure local workspace & lesson tools (`search`, `read_files`, `edit_files`, `lesson_search`, etc.) run **offline in Rust** — GCB never pops up a browser window on IDE startup.
* Chrome is launched on demand **only** when `gcb_dispatch` delegates a task to a web model and no live browser session is connected.
* First access to an unauthorized folder triggers an OS-native confirmation dialog. For dedicated/isolated Chrome profiles (`--chrome-user-data-dir`) and anti-throttling setup, see the **[GCB Dock Guide](./docs/DOCK_GUIDE.md)**.

---

## Core Workbench Commands

Open Google AI Studio, ChatGPT, or Gemini Web and toggle the split/fullscreen 3-pane workbench:

| Command | Action |
| :--- | :--- |
| `@path` / `@path:10-80` | Fuzzy-search and attach local files or exact line slices (`Tab` expands directories) |
| `/undo` | Atomically roll back the latest local file edit via `SnapshotStore` |
| `/review` | Open the right-hand **Diff** tab to inspect all uncommitted changes |
| `/mcp` | Manage local `stdio` and intranet `HTTP` MCP servers (secrets stay local) |
| `/compact` | Summarize current task state and diffs for a clean new chat or cross-platform handoff |

---

## Security & Privacy Model

* **Local-Only Transport**: Extension <-> `gcb-host` communicates strictly via Chrome **Native Messaging** (bounded `768 KiB` frames). The optional `/mcp` endpoint binds strictly to `127.0.0.1` with a random Bearer token and zero public ports.
* **Compile-Time Permission Isolation**: Each build flavor declares only its exact target domains — zero `<all_urls>`, zero remote code execution, and zero unused adapter code (tree-shaken at build time).
* **Workspace Guardrails**: Only explicitly authorized project folders are accessible. `.env`, private keys, and certificates are hard-blocked by default. Local state uses owner-only permissions (Windows DACL / Unix `0700` & `0600`).
* **Transparent Data Flow**: File edits, shell commands, and local MCP credentials never leave your machine. Only queried code snippets and denoised command summaries are sent to the web model you are already logged into.

> **Account Hygiene Note**: GCB automates your browser session on web models you already subscribe to. For heavy `gcb-dock` delegation, we recommend using a dedicated Chrome profile (`--chrome-user-data-dir`) and keeping background concurrency conservative.

---

<details>
<summary><strong>Build from Source & 3-Flavor Permission Matrix</strong></summary>

### 1. Build the Rust Native Host (one binary supports all 3 flavors)

```bash
cd host && cargo build --release --bin gcb-host --bin gcb-setup
```

### 2. Build the Chrome MV3 Extension

```bash
cd extension && npm ci

# Default: Gemini Web + Google AI Studio
npm run build            # or npm run build:google / npm run zip:google

# ChatGPT Web only
npm run build:chatgpt    # or npm run zip:chatgpt

# All 3 platforms
npm run build:all        # or npm run zip:all

# Build / zip all 3 isolated flavors at once
npm run build:flavors    # or npm run zip:flavors
```

| Flavor | Platforms Included | `host_permissions` | Notes |
| :--- | :--- | :--- | :--- |
| `google` (default) | Gemini Web + Google AI Studio | `gemini.google.com/*`, `aistudio.google.com/*` | Zero ChatGPT code or permissions |
| `chatgpt` | ChatGPT Web | `chatgpt.com/*` | Zero Google adapter code or permissions |
| `all` | Gemini + AI Studio + ChatGPT | All 3 origins | Full dedicated TypeScript adapters |

</details>

---

## Documentation & Contributing

* **Docs Hub**: [`docs/README.md`](./docs/README.md) · **[简体中文 README](./README.zh-CN.md)**
* **Guides**: [GCB Dock Guide](./docs/DOCK_GUIDE.md) · [Recipes](./docs/recipes/README.md) · [Windows Setup](./docs/INSTALL_WINDOWS.md) · [20s Demo Script](./docs/DEMO_SCRIPT.md)
* **Architecture**: [ADRs (ADR-01 – ADR-13)](./docs/ADR.md) · [Baseline Spec](./docs/SPEC.md) · [V12 Roadmap](./docs/plans/V12_ADOPTION_RESILIENCE_AND_DISTRIBUTION_PLAN.md)
* **Upstream DOM Breakage?** See our 10-minute **[Adapter Contributing Guide](./docs/ADAPTER_CONTRIBUTING.md)** or file a **[Selector Broken Report](https://github.com/winse/gemini-coding-bridge/issues/new?template=selector-broken.yml)**.
