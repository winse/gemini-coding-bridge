# 20-Second Core Showcase Demo Script（20 秒核心演示分镜脚本）

Goal: Let a developer who has never heard of **Gemini Coding Bridge** immediately grasp the killer hook within 20 seconds — **zero-API-cost heterogeneous background code review & editing from inside Cursor / Claude Code via `gcb-dock`**.

## Recording Setup

* **Resolution**: `1920x1080` (16:9), crisp 150% UI zoom so text stays legible when embedded in GitHub README, X, V2EX, or Show HN.
* **Layout**: Split screen (left 55%: Cursor, Claude Code, or Codex terminal; right 45%: Chrome window running Google AI Studio / Gemini Web with the GCB Workbench panel visible).
* **Privacy Check**: Use a clean public repo (e.g., `gemini-coding-bridge` itself or a demo repo). Hide personal email/avatars and bookmarks bar.

## Shot List (20 Seconds Total)

| Time | Visual (On Screen) | Overlay Caption (EN / ZH) |
| :--- | :--- | :--- |
| **0:00 – 0:04** | Left pane (Claude Code / Cursor / Codex): User finishes a refactor and types: `"Use gcb-dock to ask AI Studio (read_only) to blind-review my latest commit for race conditions."` | **1. Delegate from Cursor / Claude Code / Codex — $0 API cost**<br>在主力 IDE 一句话派活，零 API 账单 |
| **0:04 – 0:09** | Right pane (Chrome background tab): GCB automatically dispatches the brief into Google AI Studio; GCB Workbench shows live tool calls (`read_files`, `search`) running locally over Rust Native Messaging with zero open ports. | **2. Reuses your web subscription locally (Rust Native Messaging)**<br>复用网页订阅，Rust 本地原生直读代码 |
| **0:09 – 0:15** | Left pane receives the structured Second-Opinion review findings with exact `file:line` citations. User applies a fix or switches right pane to **Diff** tab (`/review`) + clicks **`/undo`** preview. | **3. Heterogeneous Second Opinion + atomic `/undo` safety net**<br>异构模型盲审回传 + 集中 Diff / 一键回滚 |
| **0:15 – 0:20** | End card showing the official Google web targets (`Gemini Web` · `Google AI Studio`), `gcb-setup install-agent auto`, and GitHub repo URL. | **Gemini Coding Bridge (`gcb-dock`) — Open Source (Chrome MV3 + Rust)** |

## Export Targets

* **GitHub README**: Short looping WebM/MP4 dragged into a GitHub issue/PR comment to get a native `github.com/user-attachments/assets/...` video embed (sharper and far smaller than GIF).
* **X / V2EX / Show HN**: 1080p MP4 at 30fps, under 8 MB, with burned-in bold captions so it works muted on autoplay feeds.
