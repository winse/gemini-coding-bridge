# Adapter Troubleshooting & Contributing Guide（适配器 10 分钟排障与贡献指南）

Web AI platforms (**Gemini Web**, **Google AI Studio**, and the local-dev **ChatGPT Web** / **Google Flow** adapters) ship frontend DOM updates frequently. This guide helps you diagnose and submit a clean fix for a broken selector in under 10 minutes.

---

## 1. Where Platform Adapters Live

Each supported platform has an isolated, dedicated TypeScript adapter under `extension/src/adapter/`:

```text
extension/src/adapter/
├── gemini/      # gemini.google.com (selectors.ts, sender.ts, reader.ts, model-picker.ts, composer-*)
├── aistudio/    # aistudio.google.com
├── chatgpt/     # chatgpt.com (local dev flavors only; excluded from Release packages)
├── flow/        # labs.google/fx/tools/flow (local google-flow / all-flow dev flavors only)
├── common/      # shared helpers (dom.ts, selector-health.ts 3-tier chain & health probe)
└── registry.ts  # compile-time flavor registration
```

> **Compile-time isolation rule (ADR-12)**: Never import ChatGPT- or Flow-specific symbols inside `gemini/` or `aistudio/`, and vice versa. Keep `/*#__PURE__*/ createLiveSelectorTable(...)` annotations intact in `selectors.ts` — CI enforces that the `google` flavor bundle contains zero ChatGPT/Flow code or `chatgpt.com`/`labs.google` strings.

---

## 1.5 30-Second Local Hot-Patch (`~/.gcb/selector-overrides.json`)

Need an immediate workaround while waiting for a new release? `gcb-host` automatically loads `~/.gcb/selector-overrides.json` (or `GCB_SELECTOR_OVERRIDES_PATH`) on startup and pushes sanitized overrides to the extension on Native Messaging handshake:

```json
{
  "gemini": {
    "input": ["div.new-composer[contenteditable='true']"],
    "sendButton": {
      "primary": ["button[data-testid='new-send-btn']"],
      "fallback": ["button[aria-label*='Send']"],
      "mode": "prepend"
    }
  }
}
```

* Supported platform keys: `gemini`, `aistudio`, `chatgpt`, `flow`.
* Each anchor accepts either a string/array (prepended to `primary`) or `{ primary?, fallback?, semantic?, mode?: "prepend" | "replace" }`.
* When the Workbench DOM Health Probe detects degraded or broken anchors, a top banner shows the exact failed anchor names along with **Copy sanitized DOM diagnostic summary** (strips all private text/emails/IDs automatically) and **Reload overrides** buttons.

---

## 2. How to Locate a Broken Selector (5 Minutes)

1. Open the affected platform (`gemini.google.com`, `aistudio.google.com`, `chatgpt.com`, or `labs.google/fx/tools/flow`) in Chrome with the unpacked extension loaded.
2. Open DevTools (`F12`) and identify which anchor failed:
   * **Composer input** (`contenteditable` / `textarea` / ProseMirror node)
   * **Send / Stop button** (`button[aria-label=...]`, `data-testid=...`)
   * **Assistant turn / code block container** (streaming vs. completed state)
   * **Model / Thinking picker** (trigger button + portal menu items)
3. Prefer **stable semantic attributes** over obfuscated utility classes:
   * Best: `data-testid`, `data-turn-key`, `role`, `aria-label`, custom element tag names (e.g. `rich-textarea`).
   * Avoid: hashed CSS class names (e.g. `.css-1a2b3c` or Tailwind layout classes) unless scoped inside a stable parent.
4. Add the new selector into the appropriate tier (`primary`, `fallback`, or `semantic`) inside `extension/src/adapter/<platform>/selectors.ts` (backed by `createLiveSelectorTable`) rather than deleting a recently working selector immediately (sites often A/B-test rollouts across accounts).

---

## 3. Verify Locally Before Opening a PR (3 Minutes)

```bash
cd extension
npm ci
npm run typecheck
npm test
npm run zip:flavors
npm run zip:store:google
```

Confirm all checks pass:
* `npm run typecheck` — zero TypeScript errors.
* `npm test` — all Vitest adapter & workbench regression tests pass (add a small DOM fixture test for the new selector!).
* `npm run zip:flavors` & `npm run zip:store:google` — verifies `google` (release), `google-store` (keyless CWS), and `chatgpt` / `all` (local dev) bundles build cleanly with deterministic IDs and zero cross-flavor leakage.

---

## 4. Privacy Checklist for Bug Reports & PRs

Before pasting any HTML snippet into an Issue or unit test fixture:
* **Strip all private prompts, code snippets, emails, avatars, and conversation IDs.**
* Keep only tag names, `role`, `aria-*`, and `data-*` attributes needed to reproduce the selector match.

Not ready to open a PR? Use our structured **[Selector Broken Issue Form](https://github.com/winse/gemini-coding-bridge/issues/new?template=selector-broken.yml)** to share the sanitized DOM structure so maintainers or community members can ship a fix fast.
