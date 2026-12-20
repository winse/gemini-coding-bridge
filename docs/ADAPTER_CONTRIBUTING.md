# Adapter Troubleshooting & Contributing Guide（适配器 10 分钟排障与贡献指南）

Web AI platforms (**Gemini Web**, **Google AI Studio**, and **ChatGPT Web**) ship frontend DOM updates frequently. This guide helps you diagnose and submit a clean fix for a broken selector in under 10 minutes.

---

## 1. Where Platform Adapters Live

Each supported platform has an isolated, dedicated TypeScript adapter under `extension/src/adapter/`:

```text
extension/src/adapter/
├── gemini/      # gemini.google.com (selectors.ts, sender.ts, reader.ts, model-picker.ts, composer-*)
├── aistudio/    # aistudio.google.com
├── chatgpt/     # chatgpt.com
├── common/      # shared helpers
└── registry.ts  # compile-time flavor registration
```

> **Compile-time isolation rule (ADR-12)**: Never import ChatGPT-specific symbols inside `gemini/` or `aistudio/`, and vice versa. CI enforces that the `google` flavor bundle contains zero ChatGPT code or `chatgpt.com` strings.

---

## 2. How to Locate a Broken Selector (5 Minutes)

1. Open the affected platform (`gemini.google.com`, `aistudio.google.com`, or `chatgpt.com`) in Chrome with the unpacked extension loaded.
2. Open DevTools (`F12`) and identify which anchor failed:
   * **Composer input** (`contenteditable` / `textarea` / ProseMirror node)
   * **Send / Stop button** (`button[aria-label=...]`, `data-testid=...`)
   * **Assistant turn / code block container** (streaming vs. completed state)
   * **Model / Thinking picker** (trigger button + portal menu items)
3. Prefer **stable semantic attributes** over obfuscated utility classes:
   * Best: `data-testid`, `data-turn-key`, `role`, `aria-label`, custom element tag names (e.g. `rich-textarea`).
   * Avoid: hashed CSS class names (e.g. `.css-1a2b3c` or Tailwind layout classes) unless scoped inside a stable parent.
4. Add the new selector as a **primary or fallback candidate** in `extension/src/adapter/<platform>/selectors.ts` rather than deleting a recently working selector immediately (sites often A/B-test rollouts across accounts).

---

## 3. Verify Locally Before Opening a PR (3 Minutes)

```bash
cd extension
npm ci
npm run typecheck
npm test
npm run zip:flavors
```

Confirm all checks pass:
* `npm run typecheck` — zero TypeScript errors.
* `npm test` — all Vitest adapter & workbench regression tests pass (add a small DOM fixture test for the new selector!).
* `npm run zip:flavors` — verifies `google`, `chatgpt`, and `all` bundles build cleanly without cross-flavor leakage.

---

## 4. Privacy Checklist for Bug Reports & PRs

Before pasting any HTML snippet into an Issue or unit test fixture:
* **Strip all private prompts, code snippets, emails, avatars, and conversation IDs.**
* Keep only tag names, `role`, `aria-*`, and `data-*` attributes needed to reproduce the selector match.

Not ready to open a PR? Use our structured **[Selector Broken Issue Form](https://github.com/winse/gemini-coding-bridge/issues/new?template=selector-broken.yml)** to share the sanitized DOM structure so maintainers or community members can ship a fix fast.
