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
