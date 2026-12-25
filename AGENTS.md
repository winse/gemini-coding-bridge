# Project Rules

## Build & Versioning Workflow

- **Always bump patch version (+1) and commit BEFORE every build** (including extension builds via `npm run build` / `wxt build` and host builds).
- Use `node scripts/bump-version.mjs patch` to bump all 9 synchronized version locations across `extension/`, `host/`, `installer/`, and `tests/`, and verify with `node scripts/bump-version.mjs --check`.
- Sequence for every buildable change:
  1. Finish code edits and run tests/typecheck.
  2. Commit code changes.
  3. Run `node scripts/bump-version.mjs patch` (and `--check`).
  4. Commit the version bump (`chore(release): prepare vX.Y.Z — ...`).
  5. Run the unified build (`node scripts/build-all.mjs`), which ALWAYS builds BOTH the extension (`extension/.output/chrome-mv3`) AND the Rust host release binaries (`host/target/release/gcb-host` & `gcb-setup`), safely replaces locked Windows host binaries and syncs the local installed host copy, and verifies every built artifact matches `vX.Y.Z`. Never skip rebuilding `host/` after a version bump, because `bump-version.mjs` always updates `host/Cargo.toml`.
- Do not push to remote unless explicitly requested by the user.

## Release & Extension Flavors

- GitHub Releases (`.github/workflows/release.yml`) ship only the official `google` Chrome MV3 zip (`gemini-coding-bridge-extension-v*-google-chrome.zip`, with built-in fixed `manifest.key`). Do not add keyless Chrome Web Store (`-cws-` / `zip:store`) packages to releases unless an automated store upload flow is configured.
- `chatgpt` and `all` flavors remain in `extension/scripts/build-flavor.mjs` and `.github/workflows/ci.yml` (`npm run zip:flavors`) strictly for local development and build-isolation checks.
- Keep installation guides synchronized across `.github/workflows/release.yml`, `README.md`, and `README.zh-CN.md` using a clear 3-step main flow (1. Chrome extension -> 2. OS-specific host install -> 3. start using & IDE `gcb-dock` connection) plus a separate optional section; avoid leaving one-off migration notices in the release notes template.

## Editing & Verification Conventions

- **Directory & Commands**: Run extension verification from `cwd: "extension"` (`npm run typecheck`, `npm test` / `npx vitest run <file>` — on Windows use `npm.cmd` / `npx.cmd`), and run syntax checks on build scripts via `node --check extension/scripts/build-flavor.mjs` from the repo root.
- **Verify Raw URLs in Shell Blocks**: After editing `.github/workflows/release.yml`, `README.md`, or `README.zh-CN.md`, verify that `curl` / `irm` install URLs inside fenced code blocks remain plain URLs and were not converted into `[url](url)` Markdown links.
- **Avoid Batch `edit_files` Patch Conflicts**: Because multi-file `edit_files` batches abort atomically on any single `PATCH_CONFLICT`, prefer `startLine`/`endLine` + fresh `expectedHash` (from `read_files`) when replacing large multi-line Markdown sections in `README.md` / `README.zh-CN.md`.
