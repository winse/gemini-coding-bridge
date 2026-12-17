import { getHostFocusGuard, runWithTemporaryHostFocus } from '../../inpage/focus-guard';
import { ComposerImageAttachment } from '../../runtime-messages';
import { WebModelPlatform } from '../../platform/registry';
import { getPlatformDomDriver } from '../registry';
import { isInsideGcbUi } from './dom';

export interface AttachImagesResult {
  attachedCount: number;
  method: 'paste' | 'file-input' | 'drop';
  previewCount?: number;
  previewDelta?: number;
}

export interface AttachImagesOptions {
  /** Avoid stealing keyboard focus from the Workbench iframe when prewarming in background. */
  preserveFocus?: boolean;
  /** Max milliseconds to wait for Gemini / AI Studio upload spinner to settle. */
  uploadSettleTimeoutMs?: number;
}

export interface InspectAttachedImagesResult {
  previewCount: number;
  busy: boolean;
}

export interface RemoveAttachedImagesOptions {
  removeAll?: boolean;
  names?: string[];
  indices?: number[];
  count?: number;
  preserveFocus?: boolean;
}

export interface RemoveAttachedImagesResult {
  removedCount: number;
  remainingCount: number;
}

const EXPLICIT_PREVIEW_CHIP_SELECTOR =
  'uploader-file-preview, file-preview-chip, ms-image-preview';

const PREVIEW_CHIP_CONTAINER_SELECTOR =
  'uploader-file-preview, file-preview-chip, ms-image-preview, [data-test-id*="image-preview"], [data-test-id*="file-preview"], .file-preview-container';

const PREVIEW_REMOVE_BUTTON_SELECTORS = [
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

const PREVIEW_SELECTORS = [
  'uploader-file-preview',
  'file-preview-chip',
  '.file-preview-container img',
  '[data-test-id*="image-preview"]',
  '[data-test-id*="file-preview"]',
  'ms-image-preview',
  'ms-prompt-box img[src^="blob:"]',
  'ms-prompt-box img[src^="data:"]',
  'input-area-v2 img[src^="blob:"]',
  'input-area-v2 img[src^="data:"]',
  '.input-area-container img[src^="blob:"]',
  '.input-area-container img[src^="data:"]',
  'form [data-testid*="attachment" i] img',
  'form [data-testid*="image-preview" i]',
  'form img[src^="blob:"]',
  'form img[src^="data:"]',
  'form img[src*="oaiusercontent"]',
  'form img[src*="/estuary/"]',
  'form img[src*="/backend-api/"]',
];

const UPLOAD_BUSY_SELECTORS = [
  'input-area-v2 mat-progress-spinner',
  'input-area-v2 mat-spinner',
  'input-area-v2 [role="progressbar"]',
  'input-area-v2 [aria-busy="true"]',
  'input-area-v2 .uploading',
  'ms-prompt-box mat-progress-spinner',
  'ms-prompt-box [role="progressbar"]',
  'ms-prompt-box [aria-busy="true"]',
  'form [data-testid*="attachment" i] [role="progressbar"]',
  'form [data-testid*="attachment" i][aria-busy="true"]',
  'form [role="progressbar"]',
  'form [aria-busy="true"]',
];

/**
 * Per-composer-element sticky hint: remembers whether unfocused paste succeeded or required
 * transient synchronous focus on this live composer node, avoiding redundant fallback waits
 * on subsequent image pastes while naturally resetting when SPA replaces the composer DOM.
 */
const composerPasteModeHint = new WeakMap<HTMLElement, 'unfocused' | 'focused'>();

export function dataUrlToFile(attachment: ComposerImageAttachment): File {
  const commaIdx = attachment.dataUrl.indexOf(',');
  const header = commaIdx >= 0 ? attachment.dataUrl.slice(0, commaIdx) : '';
  const body = commaIdx >= 0 ? attachment.dataUrl.slice(commaIdx + 1) : attachment.dataUrl;
  const mimeMatch = header.match(/data:([^;]+);/i);
  const mimeType = attachment.mimeType || mimeMatch?.[1] || 'image/png';

  const binary = atob(body);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  const safeName = attachment.name || `image-${Date.now()}.png`;
  return new File([bytes], safeName, { type: mimeType });
}

function buildDataTransfer(files: File[]): DataTransfer | { files: File[]; items: Array<{ kind: string; type: string; getAsFile: () => File }> } {
  if (typeof DataTransfer === 'function') {
    const dt = new DataTransfer();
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

function isInsideInactiveAppShellPage(el: Element): boolean {
  return Boolean(el.closest('[data-app-shell-active-page="false"]'));
}

export function countImagePreviews(doc: Document): number {
  const explicitChips = Array.from(doc.querySelectorAll(EXPLICIT_PREVIEW_CHIP_SELECTOR)).filter(
    (el) => !isInsideGcbUi(el) && !isInsideInactiveAppShellPage(el),
  );
  if (explicitChips.length > 0) {
    return explicitChips.filter(
      (el) => !explicitChips.some((other) => other !== el && other.contains(el)),
    ).length;
  }
  const seen = new Set<Element>();
  for (const sel of PREVIEW_SELECTORS) {
    const nodes = doc.querySelectorAll(sel);
    for (const el of Array.from(nodes)) {
      if (!isInsideGcbUi(el) && !isInsideInactiveAppShellPage(el)) {
        seen.add(el);
      }
    }
  }
  const all = Array.from(seen);
  // Keep innermost preview nodes so a shared outer container (e.g. file-preview-container)
  // never collapses multiple attached images into a count of 1.
  return all.filter((el) => !all.some((other) => other !== el && el.contains(other))).length;
}

export function isImageUploadBusy(doc: Document): boolean {
  for (const sel of UPLOAD_BUSY_SELECTORS) {
    const nodes = doc.querySelectorAll(sel);
    for (const el of Array.from(nodes)) {
      if (!isInsideGcbUi(el) && !isInsideInactiveAppShellPage(el)) return true;
    }
  }
  return false;
}

function isUploadBusy(doc: Document): boolean {
  return isImageUploadBusy(doc);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForPreviewIncrease(
  doc: Document,
  baselineCount: number,
  timeoutMs: number,
  baselineBusy = false,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (countImagePreviews(doc) > baselineCount || (!baselineBusy && isUploadBusy(doc))) {
      return true;
    }
    await sleep(40);
  }
  return countImagePreviews(doc) > baselineCount || (!baselineBusy && isUploadBusy(doc));
}

async function waitForUploadSettle(doc: Document, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (!isUploadBusy(doc)) return;
    await sleep(60);
  }
}

export function findPageComposerInput(
  doc: Document,
  platform: WebModelPlatform,
): HTMLElement | null {
  return getPlatformDomDriver(platform).findComposer(doc);
}

function findPageFileInput(doc: Document, composerEl: HTMLElement | null): HTMLInputElement | null {
  const scope =
    composerEl?.closest('input-area-v2, .input-area-container, ms-prompt-box, form, footer') ??
    doc;
  const scopedInputs = Array.from(scope.querySelectorAll<HTMLInputElement>('input[type="file"]'))
    .filter((el) => !isInsideGcbUi(el) && !isInsideInactiveAppShellPage(el) && !el.disabled);
  if (scopedInputs.length > 0) {
    return (
      scopedInputs.find((i) => !i.accept || i.accept.includes('image') || i.accept === '*/*') ??
      scopedInputs[0]!
    );
  }
  const allInputs = Array.from(doc.querySelectorAll<HTMLInputElement>('input[type="file"]'))
    .filter((el) => !isInsideGcbUi(el) && !isInsideInactiveAppShellPage(el) && !el.disabled);
  return (
    allInputs.find((i) => !i.accept || i.accept.includes('image') || i.accept === '*/*') ??
    allInputs[0] ??
    null
  );
}

function captureFocusTarget(doc: Document): HTMLElement | null {
  const active = doc.activeElement as HTMLElement | null;
  if (!active || active === doc.body || active === doc.documentElement) {
    return null;
  }
  const shadowActive = (active.shadowRoot?.activeElement as HTMLElement | null) ?? null;
  return shadowActive ?? active;
}

function restoreFocusTarget(target: HTMLElement | null): void {
  if (!target || !target.isConnected) return;
  try {
    target.focus({ preventScroll: true });
  } catch {
    try {
      target.focus();
    } catch {
      // Ignore focus restore errors
    }
  }
  if (target.tagName === 'IFRAME') {
    try {
      (target as HTMLIFrameElement).contentWindow?.focus?.();
    } catch {
      // Ignore cross-origin iframe focus errors
    }
  }
}

function schedulePostAttachFocusGuard(
  doc: Document,
  previousFocus: HTMLElement | null,
  composerEl: HTMLElement | null,
): void {
  if (!previousFocus || !previousFocus.isConnected || !composerEl || previousFocus === composerEl) {
    return;
  }
  setTimeout(() => {
    if (!previousFocus.isConnected) return;
    const active = doc.activeElement as HTMLElement | null;
    if (active && (active === composerEl || composerEl.contains(active))) {
      restoreFocusTarget(previousFocus);
    }
  }, 80);
}

function dispatchPasteWithFiles(
  target: HTMLElement,
  files: File[],
  opts?: { focusTarget?: boolean },
): boolean {
  const dt = buildDataTransfer(files);
  let evt: Event;
  if (typeof ClipboardEvent === 'function') {
    try {
      evt = new ClipboardEvent('paste', {
        bubbles: true,
        cancelable: true,
        clipboardData: dt as DataTransfer,
      });
    } catch {
      evt = new Event('paste', { bubbles: true, cancelable: true });
    }
  } else {
    evt = new Event('paste', { bubbles: true, cancelable: true });
  }
  if (!('clipboardData' in evt) || !(evt as ClipboardEvent).clipboardData?.files?.length) {
    try {
      Object.defineProperty(evt, 'clipboardData', {
        value: dt,
        configurable: true,
      });
    } catch {
      // Ignore if non-configurable
    }
  }
  if (opts?.focusTarget !== false) {
    return runWithTemporaryHostFocus(target.ownerDocument, () => {
      try {
        target.focus({ preventScroll: true });
      } catch {
        target.focus();
      }
      return !target.dispatchEvent(evt);
    });
  }
  return !target.dispatchEvent(evt);
}

function dispatchDropWithFiles(target: HTMLElement, files: File[]): void {
  const dt = buildDataTransfer(files);
  let evt: Event;
  if (typeof DragEvent === 'function') {
    try {
      evt = new DragEvent('drop', {
        bubbles: true,
        cancelable: true,
        dataTransfer: dt as DataTransfer,
      });
    } catch {
      evt = new Event('drop', { bubbles: true, cancelable: true });
    }
  } else {
    evt = new Event('drop', { bubbles: true, cancelable: true });
  }
  if (!('dataTransfer' in evt) || !(evt as DragEvent).dataTransfer?.files?.length) {
    try {
      Object.defineProperty(evt, 'dataTransfer', {
        value: dt,
        configurable: true,
      });
    } catch {
      // Ignore if non-configurable
    }
  }
  target.dispatchEvent(evt);
}

function collectPreviewChipContainers(doc: Document, composerEl: HTMLElement | null): HTMLElement[] {
  const scope =
    composerEl?.closest('input-area-v2, .input-area-container, ms-prompt-box, form, footer') ??
    doc;
  const findInScope = (root: ParentNode): HTMLElement[] => {
    const explicit = Array.from(root.querySelectorAll<HTMLElement>(EXPLICIT_PREVIEW_CHIP_SELECTOR))
      .filter((el) => !isInsideGcbUi(el) && !isInsideInactiveAppShellPage(el));
    if (explicit.length > 0) {
      return explicit.filter((el) => !explicit.some((other) => other !== el && other.contains(el)));
    }
    const raw = Array.from(root.querySelectorAll<HTMLElement>(PREVIEW_CHIP_CONTAINER_SELECTOR))
      .filter((el) => !isInsideGcbUi(el) && !isInsideInactiveAppShellPage(el));
    // Prefer innermost chip containers so a shared outer wrapper does not hide individual chips
    return raw.filter((el) => !raw.some((other) => other !== el && el.contains(other)));
  };
  const scoped = findInScope(scope);
  if (scoped.length > 0 || scope === doc) {
    return scoped;
  }
  return findInScope(doc);
}

function findRemoveButtonInChip(chip: HTMLElement): HTMLButtonElement | null {
  for (const sel of PREVIEW_REMOVE_BUTTON_SELECTORS) {
    const btn = chip.querySelector<HTMLButtonElement>(sel);
    if (btn && !btn.disabled && !isInsideGcbUi(btn)) {
      return btn;
    }
  }
  const buttons = Array.from(chip.querySelectorAll<HTMLButtonElement>('button')).filter(
    (b) => !b.disabled && !isInsideGcbUi(b),
  );
  if (buttons.length === 1) {
    return buttons[0]!;
  }
  return (
    buttons.find((b) => {
      const label = `${b.getAttribute('aria-label') ?? ''} ${b.getAttribute('title') ?? ''} ${b.textContent ?? ''}`;
      return /remove|delete|cancel|close|×|✕|移除|删除|刪除|取消|关闭|關閉/i.test(label);
    }) ?? null
  );
}

function chipMatchesImageName(chip: HTMLElement, name: string): boolean {
  const normalized = name.trim().toLowerCase();
  if (!normalized) return false;
  const candidates: string[] = [
    chip.getAttribute('aria-label') ?? '',
    chip.getAttribute('title') ?? '',
    chip.textContent ?? '',
  ];
  for (const el of Array.from(chip.querySelectorAll('img, [aria-label], [title]'))) {
    candidates.push(
      el.getAttribute('alt') ?? '',
      el.getAttribute('aria-label') ?? '',
      el.getAttribute('title') ?? '',
    );
  }
  return candidates.some((text) => text.toLowerCase().includes(normalized));
}

export async function inspectAttachedImagesInPageComposer(
  doc: Document,
  waitForSettleMs = 0,
): Promise<InspectAttachedImagesResult> {
  if (waitForSettleMs > 0 && isUploadBusy(doc)) {
    await waitForUploadSettle(doc, waitForSettleMs);
  }
  return {
    previewCount: countImagePreviews(doc),
    busy: isUploadBusy(doc),
  };
}

export async function removeImagesFromPageComposer(
  doc: Document,
  platform: WebModelPlatform,
  opts?: RemoveAttachedImagesOptions,
): Promise<RemoveAttachedImagesResult> {
  const preserveFocus = Boolean(opts?.preserveFocus);
  const previousFocus = preserveFocus ? captureFocusTarget(doc) : null;
  const composerEl = findPageComposerInput(doc, platform);
  let removedCount = 0;

  try {
    if (opts?.removeAll) {
      for (let pass = 0; pass < 16; pass += 1) {
        const chips = collectPreviewChipContainers(doc, composerEl);
        if (chips.length === 0) break;
        let removedInPass = 0;
        for (const chip of [...chips].reverse()) {
          const btn = findRemoveButtonInChip(chip);
          if (btn) {
            btn.click();
            removedCount += 1;
            removedInPass += 1;
          }
        }
        if (removedInPass === 0) break;
        await sleep(30);
      }
      return {
        removedCount,
        remainingCount: countImagePreviews(doc),
      };
    }

    const chips = collectPreviewChipContainers(doc, composerEl);
    const targets = new Set<HTMLElement>();

    if (opts?.names && opts.names.length > 0) {
      for (const name of opts.names) {
        const matched = chips.find((chip) => !targets.has(chip) && chipMatchesImageName(chip, name));
        if (matched) targets.add(matched);
      }
    }

    if (targets.size === 0 && opts?.indices && opts.indices.length > 0) {
      const sortedIndices = [...opts.indices].sort((a, b) => b - a);
      for (const idx of sortedIndices) {
        if (idx >= 0 && idx < chips.length) {
          targets.add(chips[idx]!);
        }
      }
    }

    if (targets.size === 0 && typeof opts?.count === 'number' && opts.count > 0) {
      for (const chip of chips.slice(-opts.count)) {
        targets.add(chip);
      }
    }

    for (const chip of [...targets].reverse()) {
      const btn = findRemoveButtonInChip(chip);
      if (btn) {
        btn.click();
        removedCount += 1;
        await sleep(20);
      }
    }
  } finally {
    if (preserveFocus && !getHostFocusGuard(doc)?.isProtecting()) {
      restoreFocusTarget(previousFocus);
    }
  }

  return {
    removedCount,
    remainingCount: countImagePreviews(doc),
  };
}

export async function attachImagesToPageComposer(
  doc: Document,
  platform: WebModelPlatform,
  images: ComposerImageAttachment[],
  opts?: AttachImagesOptions,
): Promise<AttachImagesResult> {
  if (!images || images.length === 0) {
    return { attachedCount: 0, method: 'paste' };
  }

  const preserveFocus = Boolean(opts?.preserveFocus);
  const settleTimeoutMs = opts?.uploadSettleTimeoutMs ?? 3000;
  const previousFocus = preserveFocus ? captureFocusTarget(doc) : null;
  const files = images.map(dataUrlToFile);
  const composerEl = findPageComposerInput(doc, platform);
  const baselinePreviews = countImagePreviews(doc);
  const baselineBusy = isUploadBusy(doc);
  const pasteWaitMs = baselinePreviews > 0 ? 680 : 480;

  const runDropFallback = async (): Promise<AttachImagesResult> => {
    const dropTarget =
      composerEl?.closest<HTMLElement>('input-area-v2, .input-area-container, ms-prompt-box') ??
      composerEl ??
      doc.body;
    dispatchDropWithFiles(dropTarget, files);
    await waitForPreviewIncrease(doc, baselinePreviews, 480, baselineBusy);
    await waitForUploadSettle(doc, settleTimeoutMs);
    const finalPreviews = countImagePreviews(doc);
    return {
      attachedCount: files.length,
      method: 'drop',
      previewCount: finalPreviews,
      previewDelta: Math.max(0, finalPreviews - baselinePreviews),
    };
  };

  const runFileInputFallback = async (fileInput: HTMLInputElement): Promise<AttachImagesResult> => {
    const dt = buildDataTransfer(files);
    let assignedNatively = false;
    if (typeof DataTransfer === 'function' && dt instanceof DataTransfer) {
      try {
        fileInput.files = dt.files;
        assignedNatively = fileInput.files?.length === files.length;
      } catch {
        assignedNatively = false;
      }
    }
    if (!assignedNatively) {
      try {
        Object.defineProperty(fileInput, 'files', {
          value: dt.files,
          configurable: true,
        });
      } catch {
        try {
          fileInput.files = (dt as DataTransfer).files;
        } catch {
          // Ignore readonly assignment errors in older environments
        }
      }
    }
    fileInput.dispatchEvent(new Event('input', { bubbles: true }));
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    await waitForPreviewIncrease(doc, baselinePreviews, 480, baselineBusy);
    await waitForUploadSettle(doc, settleTimeoutMs);
    const finalPreviews = countImagePreviews(doc);
    return {
      attachedCount: files.length,
      method: 'file-input',
      previewCount: finalPreviews,
      previewDelta: Math.max(0, finalPreviews - baselinePreviews),
    };
  };

  const restorePreservedFocusImmediately = (): void => {
    if (!preserveFocus) return;
    if (getHostFocusGuard(doc)?.isProtecting()) {
      // HostFocusGuard already synchronously restored workbench focus on temporary-focus exit
      return;
    }
    restoreFocusTarget(previousFocus);
  };

  try {
    // Strategy 1: Native paste into Gemini / AI Studio composer
    if (composerEl) {
      const stickyHint = composerPasteModeHint.get(composerEl);
      const skipUnfocusedProbe = preserveFocus && stickyHint === 'focused';

      if (!skipUnfocusedProbe) {
        // When preserving focus, dispatch paste without stealing focus first.
        const pasteHandled = dispatchPasteWithFiles(composerEl, files, {
          focusTarget: !preserveFocus,
        });
        // Use a shorter probe window (180ms) when an unfocused paste was not preventDefault-handled
        // so fallback does not add 500-700ms latency on pages requiring transient focus.
        const unfocusedProbeMs =
          preserveFocus && !pasteHandled ? Math.min(180, pasteWaitMs) : pasteWaitMs;
        const previewAppeared = await waitForPreviewIncrease(
          doc,
          baselinePreviews,
          unfocusedProbeMs,
          baselineBusy,
        );
        if (previewAppeared || pasteHandled) {
          if (preserveFocus) {
            composerPasteModeHint.set(composerEl, 'unfocused');
            restorePreservedFocusImmediately();
          }
          await waitForUploadSettle(doc, settleTimeoutMs);
          const finalPreviews = countImagePreviews(doc);
          return {
            attachedCount: files.length,
            method: 'paste',
            previewCount: finalPreviews,
            previewDelta: Math.max(0, finalPreviews - baselinePreviews),
          };
        }
      }

      if (preserveFocus) {
        // Fallback (or sticky fast-path): briefly focus composer synchronously during dispatch,
        // then IMMEDIATELY hand focus back before waiting for preview mount / upload settle.
        const retryHandled = dispatchPasteWithFiles(composerEl, files, { focusTarget: true });
        restorePreservedFocusImmediately();
        const previewAppeared = await waitForPreviewIncrease(
          doc,
          baselinePreviews,
          pasteWaitMs,
          baselineBusy,
        );
        if (previewAppeared || retryHandled) {
          composerPasteModeHint.set(composerEl, 'focused');
          await waitForUploadSettle(doc, settleTimeoutMs);
          const finalPreviews = countImagePreviews(doc);
          return {
            attachedCount: files.length,
            method: 'paste',
            previewCount: finalPreviews,
            previewDelta: Math.max(0, finalPreviews - baselinePreviews),
          };
        }
      }
    }

    // When previews already exist, prefer additive drag-and-drop before <input type="file">
    // because assigning fileInput.files can replace previously attached images on some pages.
    if (baselinePreviews > 0) {
      const dropRes = await runDropFallback();
      if ((dropRes.previewDelta ?? 0) > 0) {
        return dropRes;
      }
      const fileInput = findPageFileInput(doc, composerEl);
      if (fileInput) {
        return await runFileInputFallback(fileInput);
      }
      return dropRes;
    }

    // Strategy 2: Native <input type="file"> fallback
    const fileInput = findPageFileInput(doc, composerEl);
    if (fileInput) {
      return await runFileInputFallback(fileInput);
    }

    // Strategy 3: Drag & drop onto composer container
    return await runDropFallback();
  } finally {
    if (preserveFocus && !getHostFocusGuard(doc)?.isProtecting()) {
      restoreFocusTarget(previousFocus);
      schedulePostAttachFocusGuard(doc, previousFocus, composerEl);
    }
  }
}
