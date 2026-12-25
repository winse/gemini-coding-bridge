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

export function collectAttachmentPreviewChips(doc: Document): HTMLElement[] {
  const seen = new Set<HTMLElement>();
  for (const sel of ATTACHMENT_CHIP_SELECTORS) {
    for (const el of Array.from(doc.querySelectorAll<HTMLElement>(sel))) {
      if (
        !isInsideGcbUi(el) &&
        !el.closest('[data-app-shell-active-page="false"]') &&
        !el.closest(CONVERSATION_TURN_SELECTOR)
      ) {
        seen.add(el);
      }
    }
  }
  // Detect generic composer file chips (e.g. ChatGPT `.txt` chips inside `<form>` that have a
  // remove button alongside a `.txt` filename without an explicit `attachment` data-testid).
  for (const form of Array.from(doc.querySelectorAll<HTMLElement>('form'))) {
    if (isInsideGcbUi(form) || form.closest('[data-app-shell-active-page="false"]')) continue;
    for (const removeBtn of Array.from(
      form.querySelectorAll<HTMLButtonElement>(
        'button[aria-label*="remove" i], button[aria-label*="delete" i], button[aria-label*="移除"], button[aria-label*="删除"]',
      ),
    )) {
      if (isInsideGcbUi(removeBtn)) continue;
      const chip = removeBtn.parentElement;
      if (!chip || chip === form || isInsideGcbUi(chip)) continue;
      const chipText = (chip.textContent ?? '').trim();
      if (chipText.length > 0 && chipText.length <= 160 && /\.(?:txt|md|json|log|csv|pdf)\b/i.test(chipText)) {
        seen.add(chip);
      }
    }
  }
  const all = Array.from(seen);
  // Keep outermost distinct chip elements (avoid double-counting an <img> inside uploader-file-preview)
  return all.filter((el) => !all.some((other) => other !== el && other.contains(el)));
}

export function countAttachmentPreviewChips(doc: Document): number {
  return collectAttachmentPreviewChips(doc).length;
}

export function isAttachmentUploadBusy(doc: Document): boolean {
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

function findTextFriendlyFileInput(doc: Document): HTMLInputElement | null {
  const inputs = Array.from(doc.querySelectorAll<HTMLInputElement>('input[type="file"]')).filter(
    (inp) => !isInsideGcbUi(inp) && !inp.disabled,
  );
  if (inputs.length === 0) return null;
  // Prefer inputs that accept text/plain, .txt, *, or have no restrictive accept filter
  const compatible = inputs.find((inp) => {
    const accept = (inp.getAttribute('accept') ?? '').toLowerCase().trim();
    if (!accept) return true;
    return accept.includes('.txt') || accept.includes('text/') || accept.includes('*/*');
  });
  return compatible ?? inputs[0] ?? null;
}

function tryPasteAttach(doc: Document, composer: HTMLElement, file: File): boolean {
  const win = doc.defaultView;
  const dt = buildDataTransfer([file], win);
  const EventCtor =
    (win as (Window & { ClipboardEvent?: typeof ClipboardEvent }) | null)?.ClipboardEvent ??
    (typeof ClipboardEvent === 'function' ? ClipboardEvent : Event);
  const pasteEvent = new EventCtor('paste', {
    bubbles: true,
    cancelable: true,
  });
  try {
    Object.defineProperty(pasteEvent, 'clipboardData', {
      value: dt,
      configurable: true,
    });
  } catch {
    // Some environments define clipboardData as non-configurable
  }
  composer.dispatchEvent(pasteEvent);
  return true;
}

function tryFileInputAttach(doc: Document, file: File): boolean {
  const input = findTextFriendlyFileInput(doc);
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
  input.dispatchEvent(new EventCtor('input', { bubbles: true }));
  input.dispatchEvent(new EventCtor('change', { bubbles: true }));
  return true;
}

function tryDropAttach(doc: Document, composer: HTMLElement, file: File): boolean {
  const win = doc.defaultView;
  const dt = buildDataTransfer([file], win);
  const EventCtor =
    (win as (Window & { DragEvent?: typeof DragEvent }) | null)?.DragEvent ??
    (typeof DragEvent === 'function' ? DragEvent : Event);
  for (const type of ['dragenter', 'dragover', 'drop'] as const) {
    const ev = new EventCtor(type, { bubbles: true, cancelable: true });
    try {
      Object.defineProperty(ev, 'dataTransfer', {
        value: dt,
        configurable: true,
      });
    } catch {
      // Ignore readonly dataTransfer
    }
    composer.dispatchEvent(ev);
  }
  return true;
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
): Promise<RemoveAttachmentChipResult> {
  const chips = collectAttachmentPreviewChips(doc);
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
    if (countAttachmentPreviewChips(doc) <= baselineChipCount) break;
    const removeBtn = findRemoveButtonInChip(chip);
    if (removeBtn) {
      removeBtn.click();
      removedAny = true;
      await sleep(30);
    }
  }

  return {
    removed: removedAny,
    remainingCount: countAttachmentPreviewChips(doc),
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
  const baselineChipCount = countAttachmentPreviewChips(doc);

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
    { method: 'file-input', run: () => tryFileInputAttach(doc, file) },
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
    const probeEnd = Date.now() + Math.min(350, settleTimeoutMs);
    while (Date.now() < probeEnd) {
      await sleep(Math.min(pollIntervalMs, 40));
      const countNow = countAttachmentPreviewChips(doc);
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
    await removeNewlyAttachedTextChip(doc, attachment.filename, baselineChipCount);
    return {
      ok: false,
      baselineChipCount,
      previewCount: countAttachmentPreviewChips(doc),
      reason: `Platform rejected attachment: ${alertMsg}`,
    };
  }

  if (!sawPreviewIncrease) {
    return {
      ok: false,
      baselineChipCount,
      previewCount: countAttachmentPreviewChips(doc),
      reason: 'Attachment preview chip did not appear (previewDelta === 0)',
    };
  }

  // Wait for upload spinner / busy state to finish within settleTimeoutMs
  const deadline = Date.now() + settleTimeoutMs;
  while (Date.now() < deadline) {
    const errAlert = hasUnsupportedUploadAlert(doc);
    if (errAlert) {
      await removeNewlyAttachedTextChip(doc, attachment.filename, baselineChipCount);
      return {
        ok: false,
        baselineChipCount,
        previewCount: countAttachmentPreviewChips(doc),
        reason: `Platform upload error: ${errAlert}`,
      };
    }
    const countNow = countAttachmentPreviewChips(doc);
    if (countNow < baselineChipCount + 1) {
      return {
        ok: false,
        baselineChipCount,
        previewCount: countNow,
        reason: 'Attachment preview chip disappeared before upload settled',
      };
    }
    if (!isAttachmentUploadBusy(doc)) {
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
  await removeNewlyAttachedTextChip(doc, attachment.filename, baselineChipCount);
  return {
    ok: false,
    baselineChipCount,
    previewCount: countAttachmentPreviewChips(doc),
    reason: `Attachment upload remained busy after ${settleTimeoutMs}ms timeout`,
  };
}
