import { ComposerImageAttachment } from '../runtime-messages';
import { WebModelPlatform } from '../storage/preferences';
import { findAIStudioComposer } from './aistudio';
import { GEMINI_SELECTORS, isInsideGcbUi, queryFirstVisible } from './selectors';

export interface AttachImagesResult {
  attachedCount: number;
  method: 'paste' | 'file-input' | 'drop';
}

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
];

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

function countImagePreviews(doc: Document): number {
  const seen = new Set<Element>();
  for (const sel of PREVIEW_SELECTORS) {
    const nodes = doc.querySelectorAll(sel);
    for (const el of Array.from(nodes)) {
      if (!isInsideGcbUi(el)) {
        seen.add(el);
      }
    }
  }
  return seen.size;
}

function isUploadBusy(doc: Document): boolean {
  for (const sel of UPLOAD_BUSY_SELECTORS) {
    const nodes = doc.querySelectorAll(sel);
    for (const el of Array.from(nodes)) {
      if (!isInsideGcbUi(el)) return true;
    }
  }
  return false;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForPreviewIncrease(
  doc: Document,
  baselineCount: number,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (countImagePreviews(doc) > baselineCount) {
      return true;
    }
    await sleep(40);
  }
  return countImagePreviews(doc) > baselineCount;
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
  if (platform === 'aistudio') {
    return findAIStudioComposer(doc);
  }
  return queryFirstVisible<HTMLElement>(doc, GEMINI_SELECTORS.composerInputs);
}

function findPageFileInput(doc: Document, composerEl: HTMLElement | null): HTMLInputElement | null {
  const scope =
    composerEl?.closest('input-area-v2, .input-area-container, ms-prompt-box, form, footer') ??
    doc;
  const scopedInputs = Array.from(scope.querySelectorAll<HTMLInputElement>('input[type="file"]'))
    .filter((el) => !isInsideGcbUi(el) && !el.disabled);
  if (scopedInputs.length > 0) {
    return (
      scopedInputs.find((i) => !i.accept || i.accept.includes('image') || i.accept === '*/*') ??
      scopedInputs[0]!
    );
  }
  const allInputs = Array.from(doc.querySelectorAll<HTMLInputElement>('input[type="file"]'))
    .filter((el) => !isInsideGcbUi(el) && !el.disabled);
  return (
    allInputs.find((i) => !i.accept || i.accept.includes('image') || i.accept === '*/*') ??
    allInputs[0] ??
    null
  );
}

function dispatchPasteWithFiles(target: HTMLElement, files: File[]): boolean {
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
  target.focus();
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

export async function attachImagesToPageComposer(
  doc: Document,
  platform: WebModelPlatform,
  images: ComposerImageAttachment[],
): Promise<AttachImagesResult> {
  if (!images || images.length === 0) {
    return { attachedCount: 0, method: 'paste' };
  }

  const files = images.map(dataUrlToFile);
  const composerEl = findPageComposerInput(doc, platform);
  const baselinePreviews = countImagePreviews(doc);

  // Strategy 1: Native paste into Gemini / AI Studio composer
  if (composerEl) {
    const pasteHandled = dispatchPasteWithFiles(composerEl, files);
    const previewAppeared = await waitForPreviewIncrease(doc, baselinePreviews, 480);
    if (previewAppeared || pasteHandled) {
      await waitForUploadSettle(doc);
      return { attachedCount: files.length, method: 'paste' };
    }
  }

  // Strategy 2: Native <input type="file"> fallback
  const fileInput = findPageFileInput(doc, composerEl);
  if (fileInput) {
    const dt = buildDataTransfer(files);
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
    fileInput.dispatchEvent(new Event('input', { bubbles: true }));
    fileInput.dispatchEvent(new Event('change', { bubbles: true }));
    await waitForPreviewIncrease(doc, baselinePreviews, 480);
    await waitForUploadSettle(doc);
    return { attachedCount: files.length, method: 'file-input' };
  }

  // Strategy 3: Drag & drop onto composer container
  const dropTarget =
    composerEl?.closest<HTMLElement>('input-area-v2, .input-area-container, ms-prompt-box') ??
    composerEl ??
    doc.body;
  dispatchDropWithFiles(dropTarget, files);
  await waitForPreviewIncrease(doc, baselinePreviews, 480);
  await waitForUploadSettle(doc);
  return { attachedCount: files.length, method: 'drop' };
}
