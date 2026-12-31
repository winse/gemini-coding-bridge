# Project Rules

## Build & Versioning Workflow

- **Always bump patch version (+1) and commit BEFORE every build** (including extension builds via `npm run build` / `wxt build` and host builds).
- Use `node scripts/bump-version.mjs patch` to bump all 9 synchronized version locations across `extension/`, `host/`, `installer/`, and `tests/`, and verify with `node scripts/bump-version.mjs --check`.
- Sequence for every buildable change:
  1. Finish code edits and run tests/typecheck.
  2. Commit code changes.
  3. Run `node scripts/bump-version.mjs patch` (and `--check`).
  4. Commit the version bump (`chore(release): prepare vX.Y.Z — ...`).
  5. Run the unified build (`node scripts/build-all.mjs`), which ALWAYS builds BOTH the extension (`extension/.output/chrome-mv3`) AND the unified single Rust host/setup binary (`host/target/release/gcb-host` + `gcb-setup` symlink/hardlink), safely replaces locked Windows host binaries and syncs the local installed host copy, and verifies every built artifact matches `vX.Y.Z`. Never skip rebuilding `host/` after a version bump, because `bump-version.mjs` always updates `host/Cargo.toml`.
- Do not push to remote unless explicitly requested by the user.

## Release & Extension Flavors

- GitHub Releases (`.github/workflows/release.yml`) ship only the official `google` Chrome MV3 zip (`gemini-coding-bridge-extension-v*-google-chrome.zip`, with built-in fixed `manifest.key`). Do not add keyless Chrome Web Store (`-cws-` / `zip:store`) packages to releases unless an automated store upload flow is configured.
- `chatgpt` and `all` flavors remain in `extension/scripts/build-flavor.mjs` and `.github/workflows/ci.yml` (`npm run zip:flavors`) strictly for local development and build-isolation checks.
- Keep installation guides synchronized across `.github/workflows/release.yml`, `README.md`, and `README.zh-CN.md` using a clear 3-step Setup-first main flow (1. Run Setup all-in-one installer -> 2. Load unpacked extension directory in Chrome -> 3. start using & IDE `gcb-dock` connection) plus a separate optional section; avoid leaving one-off migration notices in the release notes template.

## Google Flow Adapter & Trusted Input

- **Bypassing `event.isTrusted` via `chrome.debugger`**: Google Flow 0-credit generations and ProseMirror/Angular prompt commits reject synthetic DOM clicks. Dispatch genuine browser-level `isTrusted: true` events only via the background `gcb:flow-trusted-input` channel (`FlowBackgroundCoordinator.dispatchTrustedInputViaDebugger` using CDP `Input.dispatchKeyEvent` / `Input.dispatchMouseEvent`).
- **Debugger Safety & Permissions**: Keep CDP operations serialized, verify trusted Flow tab origin (`isTrustedFlowTabUrl`), always call `chrome.debugger.detach` inside `finally`, and release the in-page composer send lock (`releaseSendLock()`) before dispatching trusted prompt keystrokes. Any permission change in `extension/src/platform/build-config.ts` (e.g., `extraPermissions` including `'debugger'`) must stay in sync with `extension/tests/flow_adapter.test.ts` and requires reloading the unpacked extension in `chrome://extensions`.

## Editing & Verification Conventions

- **Directory & Commands**: Run extension verification from `cwd: "extension"` (`npm run typecheck`, `npm test` / `npx vitest run <file>` — on Windows use `npm.cmd` / `npx.cmd`), and run syntax checks on build scripts via `node --check extension/scripts/build-flavor.mjs` from the repo root.
- **Vitest JSDOM Conventions (`extension/tests/`)**: Tests already execute in Vitest's global `jsdom` environment—populate `document.body.innerHTML` directly instead of calling an unimported `new JSDOM(...)` (which breaks `tsc --noEmit` with `TS2552`). When testing `<button type="submit">` inside `<form>`, intercept synthetic clicks (`e.preventDefault()`) to avoid JSDOM's `Not implemented: HTMLFormElement.prototype.requestSubmit` stderr noise.
- **Windows Shell & UTF-8 Output**: When running ad-hoc PowerShell verification scripts on Windows (e.g. inspecting local build/media artifacts or Chinese paths), explicitly set `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8` (and `$OutputEncoding`) to prevent mojibake, and avoid assuming `pwsh` exists—use `cmd` or `C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe` when PowerShell 5.1 behavior is required.
- **Verify Raw URLs in Shell Blocks**: After editing `.github/workflows/release.yml`, `README.md`, or `README.zh-CN.md`, verify that `curl` / `irm` install URLs inside fenced code blocks remain plain URLs and were not converted into `[url](url)` Markdown links.
- **Avoid Batch `edit_files` Patch Conflicts**: Because multi-file `edit_files` batches abort atomically on any single `PATCH_CONFLICT`, prefer `startLine`/`endLine` + fresh `expectedHash` (from `read_files`) when replacing large multi-line Markdown sections in `README.md` / `README.zh-CN.md`.
