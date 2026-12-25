# Gemini Coding Bridge

**English** | [简体中文](./README.zh-CN.md)

**Turn your existing Gemini Web and Google AI Studio subscriptions into a zero-API-cost background worker (`gcb-dock`) for Cursor, Claude Code, Codex, and Antigravity — plus a unified local 3-pane coding workbench.**

No API keys. No public ports. Powered by a minimal **Chrome MV3 extension** + native **Rust host (`gcb-host`)** over official Chrome Native Messaging, with atomic `/undo` snapshots, cross-process file locks, Git Worktree isolation, and compile-time minimal permission isolation.

![Gemini Coding Bridge Workbench Preview](./docs/assets/workbench-preview.png)

---

## Why GCB? (What Official Single-Platform Apps Don't Do)

Official desktop apps can connect a single chat window to a local folder. **Gemini Coding Bridge** solves the cross-ecosystem engineering workflows they won't build:

| Capability | Single-Platform Native Folder | Gemini Coding Bridge | Why It Matters |
| :--- | :--- | :--- | :--- |
| **IDE / CLI Reverse Dispatch** | Foreground manual chat only | **`gcb-dock` local MCP worker pool** | Delegate independent tasks from Cursor / Claude Code / Codex to background browser tabs |
| **Multi-Surface Coverage** | Locked to one desktop window | **Gemini Web (Live Search) + Google AI Studio (Huge Context)** | Run heterogeneous **Second Opinion** code reviews from Claude/Codex or `/compact` handoff when rate-limited |
| **Local Environment** | Restricted sandbox | **Native Rust host (`gcb-host`)** | Reuses your real `~/.ssh`, private registries, toolchains, and local `stdio`/HTTP MCP servers |
| **Concurrency & Rollback** | Direct in-place writes | **`SnapshotStore` `/undo` + Diff + Git Worktree** | Parallel agents never stomp on your main working tree; review all diffs before merging |
| **Signal-to-Noise Ratio** | Raw logs flood context | **`@path:L1-L2` + terminal denoiser + `~/.gcb/lessons/`** | Strips progress bars, preserves stack traces, and shares debugging lessons across projects |

---

## Ready-to-Use `gcb-dock` Recipes

Start with the three highest-leverage workflows in [`docs/recipes/`](./docs/recipes/README.md):

1. **[Heterogeneous Second-Opinion Code Review](./docs/recipes/heterogeneous-code-review.md)** — Finish a refactor in Claude Code, Cursor, or Codex, then blind-review the diff with Google AI Studio or Gemini Web in `read_only` mode.
2. **[Full-Repo Architecture & Security Audit](./docs/recipes/full-repo-architecture-audit.md)** — Leverage AI Studio's massive context window for read-only repository audits without burning API credits.
3. **[Zero-Conflict Parallel Test Generation (Worktree)](./docs/recipes/worktree-parallel-tests.md)** — Keep coding on your main branch while a background tab writes and verifies unit tests inside an isolated Git Worktree.

---

## Quick Start (2 Minutes)

Follow these **3 main steps** to install and connect (the official extension ships with a deterministic fixed ID — no manual 32-char ID copying required):

### Step 1: Install the Chrome Extension (All Platforms)

1. Download and unzip `gemini-coding-bridge-extension-v*-google-chrome.zip` (Gemini Web + Google AI Studio, minimal permissions) from **[GitHub Releases](https://github.com/winse/gemini-coding-bridge/releases)**.
2. Open `chrome://extensions/`, enable **Developer mode**, click **Load unpacked**, and select the unzipped folder.

### Step 2: Install & Auto-Bind the Local Host (Pick One Method for Your OS)

The installer verifies `SHA256SUMS.txt`, deploys the Rust Native Host (`gcb-host` / `gcb-setup`), and automatically binds the official extension ID.

* **Windows (choose one)**:
  * **GUI Installer (Recommended)**: download and run `GeminiCodingBridge-Host-Setup-v*.exe` (no admin required; leave Extension ID blank and continue).
  * **PowerShell one-liner**:
    ```powershell
    irm https://raw.githubusercontent.com/winse/gemini-coding-bridge/main/scripts/install.ps1 | iex
    ```
* **macOS (ARM64) / Linux (x64)**:
  * **Terminal one-liner**:
    ```bash
    curl -fsSL https://raw.githubusercontent.com/winse/gemini-coding-bridge/main/scripts/install.sh | bash
    ```

### Step 3: Start Using & Connect Your Main IDE / CLI

1. **Use the Web Workbench**: open **Gemini Web** or **Google AI Studio**, confirm **Local Connected**, and authorize a local project folder.
2. **Connect Your IDE / CLI (`gcb-dock`, Optional & Recommended)**: auto-detect installed hosts (Cursor, Claude Code, Codex, Antigravity) with one command:
   ```bash
   # Auto-detect installed agents (or specify: antigravity | cursor | codex | claude | all)
   gcb-setup install-agent auto
   ```
   Pure local workspace & lesson tools (`search`, `read_files`, `edit_files`, `lesson_search`, etc.) run **offline in Rust** — Chrome is launched on demand **only** when `gcb_dispatch` delegates a task to a web model and no live browser session is connected.

### Optional

* **Isolated secondary Chrome profile**: run `gcb-setup init-profile` to initialize `~/.gcb/chrome-profile` with a dedicated anti-throttling launcher (see the **[GCB Dock Guide](./docs/DOCK_GUIDE.md)**).
* **Self-check & repair**: run `gcb-host doctor --fix --connect-agents` anytime (or pass `--extension-id <32-CHAR-ID>` during install if using a custom-built extension ID).

---

## Core Workbench Commands

Open Gemini Web or Google AI Studio and toggle the split/fullscreen 3-pane workbench:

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

* **Account Safety & DOM Resilience**: `gcb-dock` enforces conservative defaults (`max_concurrent_per_platform = 1`, jittered dispatch cooldown, and a 30/hour soft warning), pauses gracefully as `paused_needs_human` with a Workbench takeover banner if a platform triggers Captcha/re-auth/rate-limit, and supports 30-second hot-patching of upstream DOM changes via `~/.gcb/selector-overrides.json`.

> **Account Hygiene Note**: GCB automates your browser session on web models you already subscribe to. For heavy `gcb-dock` delegation, run `gcb-setup init-profile` to spin up an isolated secondary Chrome profile (`~/.gcb/chrome-profile`).

---

<details>
<summary><strong>Build from Source & Local Dev Flavors</strong></summary>

### 1. Build the Rust Native Host

```bash
cd host && cargo build --release --bin gcb-host --bin gcb-setup
```

### 2. Build the Chrome MV3 Extension

Official GitHub Releases ship the minimal-permission **`google`** flavor (Gemini Web + Google AI Studio). The `chatgpt` and `all` flavors remain in the repo for local development and source builds.

```bash
cd extension && npm ci

# Default / Release flavor: Gemini Web + Google AI Studio
npm run build            # or npm run build:google / npm run zip:google

# Local development flavors
npm run dev:all          # or npm run build:all (Gemini + AI Studio + ChatGPT)
npm run dev:chatgpt      # or npm run build:chatgpt (ChatGPT Web only)
npm run build:flavors    # CI / local build verification across all flavors
```

| Flavor | Distribution | Platforms Included | `host_permissions` | Fixed Extension ID |
| :--- | :--- | :--- | :--- | :--- |
| `google` (default) | **Official Release** | Gemini Web + Google AI Studio | `gemini.google.com/*`, `aistudio.google.com/*` | `ffhibmpikdoknekccejhjabgkmjmaplm` |
| `chatgpt` | Local dev only | ChatGPT Web | `chatgpt.com/*` | `ajjkajddpkkbfknjndjgilnjgdgodlia` |
| `all` | Local dev only | Gemini + AI Studio + ChatGPT | All 3 origins | `iggckbceopfedelaaghgppeejbdfdolc` |

</details>

---

## Documentation & Contributing

* **Docs Hub**: [`docs/README.md`](./docs/README.md) · **[简体中文 README](./README.zh-CN.md)**
* **Guides**: [GCB Dock Guide](./docs/DOCK_GUIDE.md) · [Recipes](./docs/recipes/README.md) · [Windows Setup](./docs/INSTALL_WINDOWS.md) · [20s Demo Script](./docs/DEMO_SCRIPT.md)
* **Architecture**: [ADRs (ADR-01 – ADR-13)](./docs/ADR.md) · [Baseline Spec](./docs/SPEC.md) · [V12 Roadmap](./docs/plans/V12_ADOPTION_RESILIENCE_AND_DISTRIBUTION_PLAN.md)
* **Upstream DOM Breakage?** See our 10-minute **[Adapter Contributing Guide](./docs/ADAPTER_CONTRIBUTING.md)** or file a **[Selector Broken Report](https://github.com/winse/gemini-coding-bridge/issues/new?template=selector-broken.yml)**.
