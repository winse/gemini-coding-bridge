# Gemini Coding Bridge

[简体中文](./README.md) | **English**

**Use Gemini Web and Google AI Studio in a three-pane coding workbench or connect them to Cursor, Claude Code, Codex, and Antigravity through `gcb-dock`.**

The official Chrome extension also includes Google Flow. You can draft a storyboard with Gemini, then generate images and clips with your Flow account. These web workflows need no additional API key. **Generation can spend your subscription credits.** The local Rust host (`gcb-host`) connects through Chrome Native Messaging.

![Gemini Coding Bridge Workbench Preview](./docs/assets/workbench-preview.png)

---

## Why GCB? (What Official Single-Platform Apps Don't Do)

Official desktop apps can connect a single chat window to a local folder. **Gemini Coding Bridge** solves the cross-ecosystem engineering workflows they won't build:

| Capability | Single-Platform Native Folder | Gemini Coding Bridge | Why It Matters |
| :--- | :--- | :--- | :--- |
| **IDE / CLI Reverse Dispatch** | Foreground manual chat only | **`gcb-dock` local MCP worker pool** | Delegate independent tasks from Cursor / Claude Code / Codex to background browser tabs |
| **Multi-Surface Coverage** | Locked to one desktop window | **Gemini Web (Live Search) + Google AI Studio (Huge Context)** | Run heterogeneous **Second Opinion** code reviews from Claude/Codex or `/compact` handoff when rate-limited |
| **Local Environment** | Restricted sandbox | **Native Rust host (`gcb-host`)** | Reuses your real `~/.ssh`, private registries, toolchains, and local `stdio`/HTTP MCP servers |
| **Concurrency & Rollback** | Direct in-place writes | **`SnapshotStore` `/undo` + Diff + Git Worktree** | Use separate worktrees for parallel edits and check for conflicts before merging |
| **Signal-to-Noise Ratio** | Raw logs flood context | **`@path:L1-L2` + terminal denoiser + `~/.gcb/lessons/`** | Strips progress bars, preserves stack traces, and shares debugging lessons across projects |

---

## Ready-to-Use `gcb-dock` Recipes

Start with the three highest-leverage workflows in [`docs/recipes/`](./docs/recipes/README.md):

1. **[Heterogeneous Second-Opinion Code Review](./docs/recipes/heterogeneous-code-review.md)** — Finish a refactor in Claude Code, Cursor, or Codex, then blind-review the diff with Google AI Studio or Gemini Web in `read_only` mode.
2. **[Full-Repo Architecture & Security Audit](./docs/recipes/full-repo-architecture-audit.md)** — Use AI Studio for read-only repository reviews.
3. **[Parallel Test Generation (Worktree)](./docs/recipes/worktree-parallel-tests.md)** — Keep coding on your main branch while a background tab writes and verifies unit tests inside an isolated Git Worktree.

---

## Quick Start (2 Minutes)

Follow these **3 main steps** to install and connect (**Setup handles everything in one place** — it downloads & unpacks the official Chrome extension and auto-binds the built-in fixed extension ID, so you never have to copy or paste a 32-char ID):

### Step 1: Run Setup (All-in-One Installer, Pick One Method for Your OS)

All platforms ship a single unified **`gcb-host`** binary whose **default interactive behavior is Setup** (double-clicking `gcb-host.exe` on Windows opens the Setup GUI; running `gcb-host` in a terminal on macOS/Linux runs the all-in-one installer). Setup deploys `gcb-host`, verifies checksums against `SHA256SUMS.txt`, downloads and unpacks the official Chrome extension, and registers Native Messaging automatically. For manual downloads from **[GitHub Releases](https://github.com/winse/gemini-coding-bridge/releases)**, verify the file against that release's `SHA256SUMS.txt`.

* **Windows (choose one)**:
  * **GUI Installer (Recommended)**: download and run `GeminiCodingBridge-Setup-v*-windows-x64.exe` (no admin required, zero Extension ID prompts; automatically launches `gcb-host.exe` to download & unpack the extension to `%LOCALAPPDATA%\GeminiCodingBridge\extension` with a one-click folder button). For portable use, extract `GeminiCodingBridge-Setup-v*-windows-x64.zip` and double-click `gcb-setup.exe` (deploys itself as `%LOCALAPPDATA%\GeminiCodingBridge\gcb-host.exe`).
  * **PowerShell one-liner**:
    ```powershell
    irm https://raw.githubusercontent.com/winse/gemini-coding-bridge/main/scripts/install.ps1 | iex
    ```
* **macOS (ARM64) / Linux (x64) (choose one)**:
  * **Terminal one-liner (Recommended)**:
    ```bash
    curl -fsSL https://raw.githubusercontent.com/winse/gemini-coding-bridge/main/scripts/install.sh | bash
    ```
  * **Standalone Setup archive**: download and extract `GeminiCodingBridge-Setup-v*-macos-arm64.tar.gz` (double-click `GeminiCodingBridge-Setup.command` or run `./gcb-setup`) or `GeminiCodingBridge-Setup-v*-linux-x64.tar.gz` (run `./setup.sh` or `./gcb-setup`). It deploys `~/.local/share/gemini-coding-bridge/gcb-host`, symlinks `~/.local/bin/gcb-host`, unpacks the extension to `~/.local/share/gemini-coding-bridge/extension`, and binds Chrome automatically.

### Step 2: Load the Unpacked Extension in Chrome (One Click)

1. Open `chrome://extensions/` and enable **Developer mode** (top right).
2. Click **Load unpacked** and select the folder Setup just prepared:
   * **Windows**: `%LOCALAPPDATA%\GeminiCodingBridge\extension`
   * **macOS / Linux**: `~/.local/share/gemini-coding-bridge/extension`
3. The official extension ships with a deterministic fixed ID that Setup already bound — no ID copying required.

### Step 3: Start Using & Connect Your Main IDE / CLI

1. Sign in to **Gemini Web** or **Google AI Studio** and check the Host connection in extension settings. Authorize just the project folder you intend to share. If the folder picker is unavailable, run `gcb-host authorize-dir "/absolute/path/to/project"` and reconnect.
2. **Connect Your IDE / CLI (`gcb-dock`, Optional & Recommended)**: auto-detect installed hosts (Cursor, Claude Code, Codex, Antigravity) with one command:
   ```bash
   # Auto-detect installed agents (or specify: antigravity | cursor | codex | claude | all)
   gcb-host install-agent auto
   ```
   Pure local workspace & lesson tools (`search`, `read_files`, `edit_files`, `lesson_search`, etc.) run **offline in Rust** — Chrome is launched on demand **only** when `gcb_dispatch` delegates a task to a web model and no live browser session is connected.

### Optional

* **Isolated secondary Chrome profile**: run `gcb-host init-profile` to initialize `~/.gcb/chrome-profile` with a dedicated anti-throttling launcher (see the **[GCB Dock Guide](./docs/DOCK_GUIDE.md)**).
* Run `gcb-host doctor` to check registration. Add `--fix` to repair it and `--connect-agents` if you want to update IDE connections.
* For a poetry video, ask Gemini to break the poem into shots. Sign in to Flow, check the available credits, then preview the selection. Confirm cumulative image and video request limits and the number of candidates per image request before trying one shot. Check the local download folder with `gcb-host init-flow-studio --check`.

---

## Permissions, subscription use, and boundaries

The [four-shot example](docs/recipes/V13_JING_YE_SI.md) covers request limits, first-frame approval, selective retries and previous renders. For older projects, verify the manifest and existing assets on a complete copy before upgrading. Keep older Hosts from writing to the upgraded ledger.

The extension uses the account signed in on each page. Check Flow for the cost of a generation or retry and the remaining balance. If a submission times out, check the project's history before submitting it again. Stopping a local task cannot recall a submission or refund credits.

The official `google` package declares the following `permissions` and `host_permissions`.

| Permission | Purpose |
| :--- | :--- |
| `nativeMessaging` | Exchange bounded RPC frames with the local `gcb-host` process. |
| `storage` | Keep extension preferences and UI state in the browser profile. |
| `sidePanel` | Provide the coding workbench in Chrome's side panel. |
| `downloads` | Identify Flow media downloads, suggest file names and track their completion. |
| `debugger` | This powerful Chrome permission lets the extension attach a debugger. GCB uses it for keyboard and mouse input when submitting a Flow prompt. It checks the destination tab, performs one action at a time and requests detachment afterwards. General CDP webpage debugging/control (`browser_*`) is disabled by default and must be explicitly enabled in extension settings when needed. |
| Gemini and AI Studio host access | Run the coding adapters on `https://gemini.google.com/*` and `https://aistudio.google.com/*`. |
| Flow host access | Run the media adapter on `https://flow.google.com/*` and `https://labs.google/fx/*`. |
| Loopback host access | Transfer reference files and generated media between the extension and the local Host via short-lived URLs on `http://127.0.0.1/*`. Selected references can then be uploaded to Flow. |

The manifest does not request `<all_urls>`. Hiding Flow controls leaves the installed permissions unchanged. To omit Flow, Labs, loopback, `downloads` and `debugger`, build the `google` flavor locally with `GCB_ENABLE_FLOW=0` and reload the unpacked extension.

### Quota and concurrency guardrails

`gcb-dock` defaults to one active dispatch per platform, a 1.5-second cooldown plus up to 1.5 seconds of jitter, and a warning at 30 dispatches in a rolling hour. `GCB_DOCK_MAX_CONCURRENT_PER_PLATFORM` accepts 1 to 8. These controls apply to Dock dispatches. Workbench worker slots are separate, and increasing either setting cannot increase your provider quota or prevent merge conflicts.

### Revoking access

* Save any worktree changes you need, then choose **Remove authorization** (`移除授权`) in extension settings. The connected Host revokes that workspace, attempts to stop its session jobs and cleans up associated temporary worktrees. Check other authorizations, including parent folders, separately.
* Remove the extension in `chrome://extensions/` to stop browser integration. Run `gcb-host unregister` to remove the Native Messaging registration. Remove `gcb-dock` from each IDE's MCP settings separately. Revocation cannot retract content already sent to a website.

---

## Core Workbench Commands

Open Gemini Web or Google AI Studio and toggle the split/fullscreen 3-pane workbench:

| Command | Action |
| :--- | :--- |
| `@path` / `@path:10-80` | Fuzzy-search and attach local files or exact line slices (`Tab` expands directories) |
| `/undo` | Restore files covered by the latest available checkpoint. Check for newer edits first. Commands, uploads and Flow credits are outside its scope. |
| `/review` | Open the right-hand **Diff** tab to inspect all uncommitted changes |
| `/mcp` | Manage local `stdio` and intranet `HTTP` MCP servers (secrets stay local) |
| `/compact` | Summarize current task state and diffs for a clean new chat or cross-platform handoff |

---

## Security & Privacy Model

* **Local-Only Transport**: Extension <-> `gcb-host` communicates strictly via Chrome **Native Messaging** (bounded `768 KiB` frames). The optional `/mcp` endpoint binds strictly to `127.0.0.1` with a random Bearer token and zero public ports.
* **Workspace Guardrails**: Only explicitly authorized project folders are accessible. `.env`, private keys, and certificates are hard-blocked by default. Local state uses owner-only permissions (Windows DACL / Unix `0700` & `0600`).
* **Data sent to websites** includes prompts and can include file excerpts, diffs, tool output and attachments. Review what you share. Local commands run with your operating system account's permissions.

* When the Workbench reports `paused_needs_human`, check the site for a CAPTCHA, an expired login or a rate limit before resuming. Site selector overrides live in `~/.gcb/selector-overrides.json`.

> **Account Hygiene Note**: GCB automates your browser session on web models you already subscribe to. For heavy `gcb-dock` delegation, run `gcb-host init-profile` to spin up an isolated secondary Chrome profile (`~/.gcb/chrome-profile`).

---

<details>
<summary><strong>Build from Source & Local Dev Flavors</strong></summary>

### 1. Build the Rust Native Host (Single Unified `gcb-host` Binary)

```bash
cd host && cargo build --release --bin gcb-host
# Running `gcb-host` directly (or double-clicking `gcb-host.exe` on Windows) launches Setup by default.
```

### 2. Build the Chrome MV3 Extension

GitHub Releases ship only the **`google`** flavor. The `chatgpt` and `all` flavors remain in the repo for local development and CI.

```bash
cd extension && npm ci

# Default release includes Gemini Web, Google AI Studio and Flow
npm run build            # or npm run build:google / npm run zip:google

# Local development flavors
npm run dev:all          # or npm run build:all (Google package + ChatGPT)
npm run dev:chatgpt      # or npm run build:chatgpt (ChatGPT Web only)
npm run build:flavors    # CI / local build verification across all flavors
```

| Flavor | Distribution | Platforms Included | `host_permissions` | Fixed Extension ID |
| :--- | :--- | :--- | :--- | :--- |
| `google` (default) | **Official Release** | Gemini Web + Google AI Studio + Flow | All five patterns in the permissions table | `ffhibmpikdoknekccejhjabgkmjmaplm` |
| `chatgpt` | Local dev only | ChatGPT Web | `chatgpt.com/*` | `ajjkajddpkkbfknjndjgilnjgdgodlia` |
| `all` | Local dev only | Google package + ChatGPT | All five Google package patterns plus `https://chatgpt.com/*` | `iggckbceopfedelaaghgppeejbdfdolc` |

</details>

---

## Documentation & Contributing

* **Docs Hub**: [`docs/README.md`](./docs/README.md) · **[简体中文 README](./README.md)**
* **Guides**: [GCB Dock Guide](./docs/DOCK_GUIDE.md) · [Recipes](./docs/recipes/README.md) · [Windows Setup](./docs/INSTALL_WINDOWS.md) · [20s Demo Script](./docs/DEMO_SCRIPT.md)
* **Architecture**: [ADRs (ADR-01 – ADR-13)](./docs/ADR.md) · [Baseline Spec](./docs/SPEC.md) · [V12 Roadmap](./docs/plans/V12_ADOPTION_RESILIENCE_AND_DISTRIBUTION_PLAN.md)
* **Upstream DOM Breakage?** See our 10-minute **[Adapter Contributing Guide](./docs/ADAPTER_CONTRIBUTING.md)** or file a **[Selector Broken Report](https://github.com/winse/gemini-coding-bridge/issues/new?template=selector-broken.yml)**.
