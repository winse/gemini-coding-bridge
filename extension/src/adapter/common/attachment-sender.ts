import { runAllowingProgrammaticComposerWrite } from '../../inpage/composer-send-lock';
import { getHostFocusGuard, runWithTemporaryHostFocus } from '../../inpage/focus-guard';
import { WebModelPlatform } from '../../platform/registry';
import { getPlatformDomDriver } from '../registry';
import { isInsideGcbUi } from './dom';
import { TextAttachmentPayload } from './types';

export const ATTACHMENT_THRESHOLD_BYTES = 16 * 1024;
export const ATTACHMENT_UPLOAD_SETTLE_TIMEOUT_MS = 6000;

export interface AttachTextFileOptions {
  settleTimeoutMs?: number;
  pollIntervalMs?: number;
  preserveFocus?: boolean;
}

export interface AttachTextFileResult {
  ok: boolean;
  method?: 'paste' | 'file-input' | 'drop';
  baselineChipCount: number;
  previewCount: number;
  reason?: string;
}

export interface RemoveAttachmentChipResult {
  removed: boolean;
  remainingCount: number;
}

const CONVERSATION_TURN_SELECTOR =
  'user-query, model-response, [data-message-author-role], ms-chat-turn, article[data-testid^="conversation-turn-"]';

const NON_COMPOSER_CHROME_SELECTOR =
  'nav, aside, header, bard-sidenav, [role="navigation"], [role="banner"], main, [role="main"]';

const COMPOSER_CONTAINER_SELECTOR =
  'input-area-v2, .input-area-container, input-container, .text-input-field, chat-input, .gemini-composer, [data-testid="composer-background"], #composer-background, ms-prompt-box, form, footer';

const FALLBACK_COMPOSER_INPUT_SELECTOR =
  '[data-testid="prompt-input"][contenteditable="true"], rich-textarea [contenteditable="true"][role="textbox"], rich-textarea [contenteditable="true"], #prompt-textarea, ms-prompt-box textarea, div[contenteditable="true"][role="textbox"]';

const COMPOSER_SCOPED_BUSY_SELECTORS = [
  'mat-progress-spinner',
  'mat-spinner',
  '[role="progressbar"]',
  '[aria-busy="true"]',
  '.uploading',
];

const ATTACHMENT_CHIP_SELECTORS = [
  'uploader-file-preview',
  'file-preview-chip',
  '[data-test-id*="file-preview" i]',
  '[data-test-id*="image-preview" i]',
  '[data-testid*="file-preview" i]',
  '[data-testid*="image-preview" i]',
  '[data-testid*="attachment-preview" i]',
  '[data-testid*="file-thumbnail" i]',
  '[data-testid*="media-preview" i]',
  '[data-testid*="upload-preview" i]',
  'ms-file-preview',
  'ms-media-preview',
  'ms-image-preview',
  '.file-chip',
  '[class*="attachment-chip"]',
  '.file-preview-container img',
  'ms-prompt-box img[src^="blob:"]',
  'ms-prompt-box img[src^="data:"]',
  'input-area-v2 img[src^="blob:"]',
  'input-area-v2 img[src^="data:"]',
  '.input-area-container img[src^="blob:"]',
  '.input-area-container img[src^="data:"]',
  '[data-testid="composer-background"] img[src^="blob:"]',
  '[data-testid="composer-background"] img[src^="data:"]',
  'form [data-testid*="attachment" i]',
  'form [data-testid*="file-thumbnail" i]',
  'form img[src^="blob:"]',
  'form img[src^="data:"]',
];

const ATTACHMENT_REMOVE_BUTTON_SELECTORS = [
  'button[aria-label*="remove" i]',
  'button[aria-label*="delete" i]',
  'button[aria-label*="cancel" i]',
  'button[aria-label*="close" i]',
  'button[aria-label*="discard" i]',
  'button[aria-label*="移除"]',
  'button[aria-label*="删除"]',
  'button[aria-label*="刪除"]',
  'button[aria-label*="取消"]',
  'button[aria-label*="关闭"]',
  'button[aria-label*="關閉"]',
  'button[data-test-id*="cancel" i]',
  'button[data-test-id*="remove" i]',
  'button[data-test-id*="delete" i]',
  'button[data-test-id*="close" i]',
  'button[data-testid*="remove" i]',
  'button[data-testid*="delete" i]',
  'button.cancel-button',
  'button.remove-button',
];

const ATTACHMENT_BUSY_SELECTORS = [
  'input-area-v2 mat-progress-spinner',
  'input-area-v2 mat-spinner',
  'input-area-v2 [role="progressbar"]',
  'input-area-v2 [aria-busy="true"]',
  'input-area-v2 .uploading',
  '[data-testid="composer-background"] mat-progress-spinner',
  '[data-testid="composer-background"] [role="progressbar"]',
  '[data-testid="composer-background"] [aria-busy="true"]',
  '[data-testid="composer-background"] .uploading',
  'ms-prompt-box mat-progress-spinner',
  'ms-prompt-box [role="progressbar"]',
  'ms-prompt-box [aria-busy="true"]',
  'ms-file-preview [aria-busy="true"]',
  'uploader-file-preview [aria-busy="true"]',
  'form [data-testid*="attachment" i] [role="progressbar"]',
  'form [data-testid*="attachment" i][aria-busy="true"]',
  'form [role="progressbar"]',
  'form [aria-busy="true"]',
];

const UNSUPPORTED_FILE_ALERT_RE =
  /unsupported\s+file|file\s+type\s+not\s+supported|cannot\s+upload|failed\s+to\s+upload|不支持.*文件|无法上传|上傳失敗|不支援/i;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildTextFile(
  attachment: Pick<TextAttachmentPayload, 'filename' | 'content' | 'mimeType'>,
  win?: Window | null,
): File {
  const FileCtor = (win as (Window & { File?: typeof File }) | null | undefined)?.File ?? File;
  const safeName = attachment.filename || `gcb-results-${Date.now()}.txt`;
  const mimeType = attachment.mimeType || 'text/plain';
  return new FileCtor([attachment.content], safeName, { type: mimeType });
}

function buildDataTransfer(
  files: File[],
  win?: Window | null,
): DataTransfer | { files: File[]; items: Array<{ kind: string; type: string; getAsFile: () => File }> } {
  const DTCtor =
    (win as (Window & { DataTransfer?: typeof DataTransfer }) | null | undefined)?.DataTransfer ??
    (typeof DataTransfer === 'function' ? DataTransfer : undefined);
  if (typeof DTCtor === 'function') {
    const dt = new DTCtor();
    for (const f of files) {
      dt.items.add(f);
    }
    return dt;
  }
  return {
    files,
    items: files.map((f) => ({
      kind: 'file',
      type: f.type,
      getAsFile: () => f,
    })),
  };
}

function isSafeComposerWrapper(el: Element | null, doc: Document): el is HTMLElement {
  if (!el || el.nodeType !== 1 || !el.isConnected) return false;
  if (el === doc.body || el === doc.documentElement) return false;
  if (
    el.tagName === 'MAIN' ||
    el.tagName === 'NAV' ||
    el.tagName === 'HEADER' ||
    el.tagName === 'ASIDE' ||
    el.getAttribute('role') === 'main' ||
    el.getAttribute('role') === 'navigation' ||
    el.getAttribute('role') === 'banner'
  ) {
    return false;
  }
  if (
    isInsideGcbUi(el) ||
    el.closest('[data-app-shell-active-page="false"]') ||
    el.closest(CONVERSATION_TURN_SELECTOR)
  ) {
    return false;
  }
  if (el.querySelector(CONVERSATION_TURN_SELECTOR)) return false;
  if (el.querySelector(NON_COMPOSER_CHROME_SELECTOR)) return false;
  return true;
}

function findFallbackComposerElement(doc: Document): HTMLElement | null {
  const candidates = Array.from(doc.querySelectorAll<HTMLElement>(FALLBACK_COMPOSER_INPUT_SELECTOR)).filter(
    (el) =>
      !isInsideGcbUi(el) &&
      !el.closest('[data-app-shell-active-page="false"]') &&
      !el.closest(CONVERSATION_TURN_SELECTOR),
  );
  return candidates[0] ?? null;
}

function hasAttachmentContainerHint(el: HTMLElement): boolean {
  for (const sel of ATTACHMENT_CHIP_SELECTORS) {
    const m = el.querySelector(sel);
    if (m && !isInsideGcbUi(m)) return true;
  }
  if (
    el.querySelector(
      'input[type="file"], [role="progressbar"], [aria-busy="true"], mat-progress-spinner, mat-spinner',
    )
  ) {
    return true;
  }
  for (const sel of ATTACHMENT_REMOVE_BUTTON_SELECTORS) {
    const m = el.querySelector(sel);
    if (m && !isInsideGcbUi(m)) return true;
  }
  return false;
}

function findComposerScopeContainer(
  doc: Document,
  composerEl?: HTMLElement | null,
): HTMLElement | null {
  const input = composerEl?.isConnected ? composerEl : findFallbackComposerElement(doc);
  if (!input) {
    const direct = Array.from(doc.querySelectorAll<HTMLElement>(COMPOSER_CONTAINER_SELECTOR)).filter(
      (el) => isSafeComposerWrapper(el, doc),
    );
    return direct[0] ?? null;
  }

  let container = input.closest<HTMLElement>(COMPOSER_CONTAINER_SELECTOR);
  if (container && !isSafeComposerWrapper(container, doc)) {
    container = null;
  }

  if (container) {
    let parent = container.parentElement;
    for (let depth = 0; depth < 2 && parent; depth += 1) {
      if (!isSafeComposerWrapper(parent, doc)) break;
      if (hasAttachmentContainerHint(parent)) {
        container = parent;
      }
      parent = parent.parentElement;
    }
    return container;
  }

  // Fallback for div-only React composers (e.g. 2026-12 Gemini) without <form> / <input-area-v2>:
  let best: HTMLElement | null = null;
  let cur = input.parentElement;
  for (let depth = 0; depth < 5 && cur; depth += 1) {
    if (!isSafeComposerWrapper(cur, doc)) break;
    if (
      hasAttachmentContainerHint(cur) ||
      cur.querySelector(
        'button[data-testid="send-button"], button[data-test-id="send-button"], button[data-testid="stop-button"], button.send-button, button[aria-label*="Send" i]',
      )
    ) {
      best = cur;
    } else if (!best && depth === 0) {
      best = cur;
    }
    cur = cur.parentElement;
  }
  return best;
}

const REMOVE_BUTTON_SELECTOR_JOINED = ATTACHMENT_REMOVE_BUTTON_SELECTORS.join(', ');

function resolveFileChipFromRemoveButton(
  removeBtn: HTMLButtonElement,
  boundary: HTMLElement,
  composerEl: HTMLElement | null,
  filenameHint?: string,
): HTMLElement | null {
  const lowerHint = filenameHint?.trim().toLowerCase() ?? '';
  let cur = removeBtn.parentElement;
  for (let depth = 0; depth < 3 && cur && cur !== boundary; depth += 1) {
    if (isInsideGcbUi(cur)) return null;
    if (composerEl && (cur === composerEl || cur.contains(composerEl))) return null;
    // Never treat a shared multi-chip strip container (containing >1 remove buttons) as one chip.
    if (cur.querySelectorAll(REMOVE_BUTTON_SELECTOR_JOINED).length > 1) return null;
    const chipMeta = [
      cur.textContent ?? '',
      cur.getAttribute('title') ?? '',
      cur.getAttribute('aria-label') ?? '',
      cur.getAttribute('data-filename') ?? '',
      removeBtn.getAttribute('aria-label') ?? '',
      removeBtn.getAttribute('title') ?? '',
    ]
      .join(' ')
      .trim();
    if (
      chipMeta.length > 0 &&
      chipMeta.length <= 240 &&
      (/\.(?:txt|md|json|log|csv|pdf)\b/i.test(chipMeta) ||
        (lowerHint.length > 0 && chipMeta.toLowerCase().includes(lowerHint)))
    ) {
      return cur;
    }
    cur = cur.parentElement;
  }
  return null;
}

export function collectAttachmentPreviewChips(
  doc: Document,
  filenameHint?: string,
  composerEl?: HTMLElement | null,
): HTMLElement[] {
  const resolvedComposer = composerEl?.isConnected ? composerEl : findFallbackComposerElement(doc);
  const seen = new Set<HTMLElement>();
  for (const sel of ATTACHMENT_CHIP_SELECTORS) {
    for (const el of Array.from(doc.querySelectorAll<HTMLElement>(sel))) {
      if (
        !isInsideGcbUi(el) &&
        !el.closest('[data-app-shell-active-page="false"]') &&
        !el.closest(CONVERSATION_TURN_SELECTOR) &&
        (!resolvedComposer || (el !== resolvedComposer && !resolvedComposer.contains(el)))
      ) {
        seen.add(el);
      }
    }
  }
  // Detect generic composer file chips inside `<form>` OR div-only React composer containers
  // (e.g. ChatGPT and 2026-12 Gemini `.txt` chips that pair a remove/close button with a filename).
  const chipSearchRoots = new Set<HTMLElement>();
  for (const form of Array.from(doc.querySelectorAll<HTMLElement>('form'))) {
    if (!isInsideGcbUi(form) && !form.closest('[data-app-shell-active-page="false"]')) {
      chipSearchRoots.add(form);
    }
  }
  const composerScope = findComposerScopeContainer(doc, resolvedComposer);
  if (composerScope) {
    chipSearchRoots.add(composerScope);
  }
  const explicitChips = Array.from(seen);
  for (const root of chipSearchRoots) {
    for (const removeBtn of Array.from(
      root.querySelectorAll<HTMLButtonElement>(REMOVE_BUTTON_SELECTOR_JOINED),
    )) {
      if (isInsideGcbUi(removeBtn)) continue;
      if (resolvedComposer && resolvedComposer.contains(removeBtn)) continue;
      if (explicitChips.some((chip) => chip.contains(removeBtn))) continue;
      const chip = resolveFileChipFromRemoveButton(removeBtn, root, resolvedComposer, filenameHint);
      if (chip) {
        seen.add(chip);
      }
    }
  }
  const all = Array.from(seen);
  // Keep outermost distinct chip elements (avoid double-counting an <img> inside uploader-file-preview)
  return all.filter((el) => !all.some((other) => other !== el && other.contains(el)));
}

export function countAttachmentPreviewChips(
  doc: Document,
  filenameHint?: string,
  composerEl?: HTMLElement | null,
): number {
  return collectAttachmentPreviewChips(doc, filenameHint, composerEl).length;
}

export function isAttachmentUploadBusy(doc: Document, composerEl?: HTMLElement | null): boolean {
  for (const sel of ATTACHMENT_BUSY_SELECTORS) {
    for (const el of Array.from(doc.querySelectorAll(sel))) {
      if (
        !isInsideGcbUi(el) &&
        !el.closest('[data-app-shell-active-page="false"]') &&
        !el.closest(CONVERSATION_TURN_SELECTOR)
      ) {
        return true;
      }
    }
  }
  const resolvedComposer = composerEl?.isConnected ? composerEl : findFallbackComposerElement(doc);
  const scope = findComposerScopeContainer(doc, resolvedComposer);
  if (scope) {
    for (const sel of COMPOSER_SCOPED_BUSY_SELECTORS) {
      for (const el of Array.from(scope.querySelectorAll(sel))) {
        if (
          !isInsideGcbUi(el) &&
          !el.closest('[data-app-shell-active-page="false"]') &&
          !el.closest(CONVERSATION_TURN_SELECTOR) &&
          (!resolvedComposer || (el !== resolvedComposer && !resolvedComposer.contains(el)))
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function hasUnsupportedUploadAlert(doc: Document): string | null {
  const alerts = doc.querySelectorAll('[role="alert"], .error-banner, ms-error-message');
  for (const el of Array.from(alerts)) {
    if (isInsideGcbUi(el)) continue;
    const txt = (el.textContent ?? '').trim();
    if (txt && UNSUPPORTED_FILE_ALERT_RE.test(txt)) {
      return txt.slice(0, 140);
    }
  }
  return null;
}

function findComposerElement(doc: Document, platform: WebModelPlatform): HTMLElement | null {
  return getPlatformDomDriver(platform).findComposer(doc);
}

function findTextFriendlyFileInput(
  doc: Document,
  composer?: HTMLElement | null,
): HTMLInputElement | null {
  const selectCompatible = (inputs: HTMLInputElement[]): HTMLInputElement | null => {
    if (inputs.length === 0) return null;
    const compatible = inputs.find((inp) => {
      const accept = (inp.getAttribute('accept') ?? '').toLowerCase().trim();
      if (!accept) return true;
      return accept.includes('.txt') || accept.includes('text/') || accept.includes('*/*');
    });
    return compatible ?? inputs[0] ?? null;
  };
  const scope = findComposerScopeContainer(doc, composer);
  if (scope) {
    const scoped = Array.from(scope.querySelectorAll<HTMLInputElement>('input[type="file"]')).filter(
      (inp) => !isInsideGcbUi(inp) && !inp.closest('[data-app-shell-active-page="false"]') && !inp.disabled,
    );
    const match = selectCompatible(scoped);
    if (match) return match;
  }
  const inputs = Array.from(doc.querySelectorAll<HTMLInputElement>('input[type="file"]')).filter(
    (inp) => !isInsideGcbUi(inp) && !inp.closest('[data-app-shell-active-page="false"]') && !inp.disabled,
  );
  return selectCompatible(inputs);
}

function tryPasteAttach(doc: Document, composer: HTMLElement, file: File): boolean {
  const win = doc.defaultView;
  const dt = buildDataTransfer([file], win);
  const EventCtor =
    (win as (Window & { ClipboardEvent?: typeof ClipboardEvent }) | null)?.ClipboardEvent ??
    (typeof ClipboardEvent === 'function' ? ClipboardEvent : Event);
  let pasteEvent: Event;
  try {
    pasteEvent = new EventCtor('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: dt as DataTransfer,
    } as ClipboardEventInit);
  } catch {
    pasteEvent = new EventCtor('paste', {
      bubbles: true,
      cancelable: true,
    });
  }
  if (!('clipboardData' in pasteEvent) || !(pasteEvent as ClipboardEvent).clipboardData?.files?.length) {
    try {
      Object.defineProperty(pasteEvent, 'clipboardData', {
        value: dt,
        configurable: true,
      });
    } catch {
      // Some environments define clipboardData as non-configurable
    }
  }
  return runAllowingProgrammaticComposerWrite(doc, () => {
    try {
      composer.focus({ preventScroll: true });
    } catch {
      try {
        composer.focus();
      } catch {
        // Ignore focus errors in detached/test environments
      }
    }
    composer.dispatchEvent(pasteEvent);
    return true;
  });
}

function tryFileInputAttach(doc: Document, composer: HTMLElement, file: File): boolean {
  const input = findTextFriendlyFileInput(doc, composer);
  if (!input) return false;
  const win = doc.defaultView;
  const dt = buildDataTransfer([file], win);
  try {
    Object.defineProperty(input, 'files', {
      value: dt.files,
      configurable: true,
    });
  } catch {
    try {
      (input as unknown as { files: unknown }).files = dt.files;
    } catch {
      return false;
    }
  }
  const EventCtor = win?.Event ?? Event;
  return runAllowingProgrammaticComposerWrite(doc, () => {
    input.dispatchEvent(new EventCtor('input', { bubbles: true }));
    input.dispatchEvent(new EventCtor('change', { bubbles: true }));
    return true;
  });
}

function tryDropAttach(doc: Document, composer: HTMLElement, file: File): boolean {
  const win = doc.defaultView;
  const dt = buildDataTransfer([file], win);
  const EventCtor =
    (win as (Window & { DragEvent?: typeof DragEvent }) | null)?.DragEvent ??
    (typeof DragEvent === 'function' ? DragEvent : Event);
  return runAllowingProgrammaticComposerWrite(doc, () => {
    for (const type of ['dragenter', 'dragover', 'drop'] as const) {
      let ev: Event;
      try {
        ev = new EventCtor(type, {
          bubbles: true,
          cancelable: true,
          dataTransfer: dt as DataTransfer,
        } as DragEventInit);
      } catch {
        ev = new EventCtor(type, { bubbles: true, cancelable: true });
      }
      if (!('dataTransfer' in ev) || !(ev as DragEvent).dataTransfer?.files?.length) {
        try {
          Object.defineProperty(ev, 'dataTransfer', {
            value: dt,
            configurable: true,
          });
        } catch {
          // Ignore readonly dataTransfer
        }
      }
      composer.dispatchEvent(ev);
    }
    return true;
  });
}

function findRemoveButtonInChip(chip: HTMLElement): HTMLButtonElement | null {
  for (const sel of ATTACHMENT_REMOVE_BUTTON_SELECTORS) {
    const btn = chip.querySelector<HTMLButtonElement>(sel);
    if (btn && !btn.disabled) {
      return btn;
    }
  }
  return null;
}

/**
 * Removes ONLY the newly attached `.txt` preview chip while strictly preserving
 * any prewarmed user attachments (`baselineChipCount`).
 */
export async function removeNewlyAttachedTextChip(
  doc: Document,
  filename: string,
  baselineChipCount: number,
  composerEl?: HTMLElement | null,
): Promise<RemoveAttachmentChipResult> {
  const chips = collectAttachmentPreviewChips(doc, filename, composerEl);
  if (chips.length <= baselineChipCount) {
    return { removed: false, remainingCount: chips.length };
  }

  const lowerName = filename.toLowerCase();
  const candidates: HTMLElement[] = [];

  // 1. Prefer chips whose label/text explicitly matches our generated `.txt` filename
  for (let i = chips.length - 1; i >= 0; i -= 1) {
    const chip = chips[i]!;
    const meta = [
      chip.textContent ?? '',
      chip.getAttribute('title') ?? '',
      chip.getAttribute('aria-label') ?? '',
      chip.getAttribute('data-filename') ?? '',
    ]
      .join(' ')
      .toLowerCase();
    if (lowerName && meta.includes(lowerName)) {
      candidates.push(chip);
    }
  }

  // 2. Fallback: only inspect chips strictly beyond `baselineChipCount` (newest tail chips)
  if (candidates.length === 0) {
    for (let i = chips.length - 1; i >= baselineChipCount; i -= 1) {
      candidates.push(chips[i]!);
    }
  }

  let removedAny = false;
  for (const chip of candidates) {
    if (countAttachmentPreviewChips(doc, filename, composerEl) <= baselineChipCount) break;
    const removeBtn = findRemoveButtonInChip(chip);
    if (removeBtn) {
      removeBtn.click();
      removedAny = true;
      await sleep(30);
    }
  }

  return {
    removed: removedAny,
    remainingCount: countAttachmentPreviewChips(doc, filename, composerEl),
  };
}

/**
 * Attempts to attach a `.txt` payload file to the Gemini / AI Studio page composer.
 * Protects prewarmed user attachments (`baselineChipCount`) and automatically cleans up
 * any partial/failed `.txt` chip on timeout or error.
 */
export async function attachTextFileToPageComposer(
  doc: Document,
  platform: WebModelPlatform,
  attachment: Pick<TextAttachmentPayload, 'filename' | 'content' | 'mimeType'>,
  opts: AttachTextFileOptions = {},
): Promise<AttachTextFileResult> {
  const settleTimeoutMs = Math.max(100, opts.settleTimeoutMs ?? ATTACHMENT_UPLOAD_SETTLE_TIMEOUT_MS);
  const pollIntervalMs = Math.max(15, opts.pollIntervalMs ?? 50);
  const composer = findComposerElement(doc, platform);
  const baselineChipCount = countAttachmentPreviewChips(doc, attachment.filename, composer);

  if (!composer) {
    return {
      ok: false,
      baselineChipCount,
      previewCount: baselineChipCount,
      reason: 'Composer input not found',
    };
  }

  const rawActive = opts.preserveFocus ? (doc.activeElement as HTMLElement | null) : null;
  const prevFocused =
    rawActive && rawActive !== doc.body && rawActive !== doc.documentElement
      ? ((rawActive.shadowRoot?.activeElement as HTMLElement | null) ?? rawActive)
      : null;
  const file = buildTextFile(attachment, doc.defaultView);

  const strategies: Array<{
    method: 'paste' | 'file-input' | 'drop';
    run: () => boolean;
  }> = [
    { method: 'paste', run: () => tryPasteAttach(doc, composer, file) },
    { method: 'file-input', run: () => tryFileInputAttach(doc, composer, file) },
    { method: 'drop', run: () => tryDropAttach(doc, composer, file) },
  ];

  let attachedMethod: 'paste' | 'file-input' | 'drop' | undefined;
  let sawPreviewIncrease = false;

  for (const strat of strategies) {
    const dispatched = runWithTemporaryHostFocus(doc, () => strat.run());
    if (opts.preserveFocus && !getHostFocusGuard(doc)?.isProtecting()) {
      if (prevFocused && prevFocused.isConnected && prevFocused !== doc.activeElement) {
        try {
          prevFocused.focus({ preventScroll: true });
        } catch {
          try {
            prevFocused.focus();
          } catch {
            // Ignore focus restoration failures
          }
        }
      }
    }
    if (!dispatched) continue;

    // Give the host page a short window to mount the preview chip for this strategy
    const probeEnd = Date.now() + Math.min(600, settleTimeoutMs);
    while (Date.now() < probeEnd) {
      await sleep(Math.min(pollIntervalMs, 40));
      const countNow = countAttachmentPreviewChips(doc, attachment.filename, composer);
      if (countNow >= baselineChipCount + 1) {
        attachedMethod = strat.method;
        sawPreviewIncrease = true;
        break;
      }
      if (hasUnsupportedUploadAlert(doc)) {
        break;
      }
    }
    if (sawPreviewIncrease || hasUnsupportedUploadAlert(doc)) {
      break;
    }
  }

  if (
    opts.preserveFocus &&
    !getHostFocusGuard(doc)?.isProtecting() &&
    prevFocused &&
    prevFocused.isConnected &&
    prevFocused !== doc.activeElement
  ) {
    try {
      prevFocused.focus({ preventScroll: true });
    } catch {
      try {
        prevFocused.focus();
      } catch {
        // Ignore focus restoration failures
      }
    }
  }

  const alertMsg = hasUnsupportedUploadAlert(doc);
  if (alertMsg) {
    await removeNewlyAttachedTextChip(doc, attachment.filename, baselineChipCount, composer);
    return {
      ok: false,
      baselineChipCount,
      previewCount: countAttachmentPreviewChips(doc, attachment.filename, composer),
      reason: `Platform rejected attachment: ${alertMsg}`,
    };
  }

  if (!sawPreviewIncrease) {
    return {
      ok: false,
      baselineChipCount,
      previewCount: countAttachmentPreviewChips(doc, attachment.filename, composer),
      reason: 'Attachment preview chip did not appear (previewDelta === 0)',
    };
  }

  // Wait for upload spinner / busy state to finish within settleTimeoutMs
  const deadline = Date.now() + settleTimeoutMs;
  while (Date.now() < deadline) {
    const errAlert = hasUnsupportedUploadAlert(doc);
    if (errAlert) {
      await removeNewlyAttachedTextChip(doc, attachment.filename, baselineChipCount, composer);
      return {
        ok: false,
        baselineChipCount,
        previewCount: countAttachmentPreviewChips(doc, attachment.filename, composer),
        reason: `Platform upload error: ${errAlert}`,
      };
    }
    const countNow = countAttachmentPreviewChips(doc, attachment.filename, composer);
    if (countNow < baselineChipCount + 1) {
      return {
        ok: false,
        baselineChipCount,
        previewCount: countNow,
        reason: 'Attachment preview chip disappeared before upload settled',
      };
    }
    if (!isAttachmentUploadBusy(doc, composer)) {
      return {
        ok: true,
        method: attachedMethod,
        baselineChipCount,
        previewCount: countNow,
      };
    }
    await sleep(Math.min(pollIntervalMs, Math.max(10, deadline - Date.now())));
  }

  // Timed out while still busy -> remove ONLY our newly attached chip
  await removeNewlyAttachedTextChip(doc, attachment.filename, baselineChipCount, composer);
  return {
    ok: false,
    baselineChipCount,
    previewCount: countAttachmentPreviewChips(doc, attachment.filename, composer),
    reason: `Attachment upload remained busy after ${settleTimeoutMs}ms timeout`,
  };
}
