import { isElementVisible, isInsideGcbUi } from '../common/dom';
import { isImageUploadBusy } from '../common/image-uploader';
import {
  isSamePayloadText,
  normalizeComparablePayload,
  populateComposer,
  readComposerInputText,
} from '../common/payload';
import {
  acquireHostComposerSendLock,
  runAllowingProgrammaticComposerWrite,
} from '../../inpage/composer-send-lock';
import { runWithTemporaryHostFocus } from '../../inpage/focus-guard';
import { inspectFlowCaptcha, waitForFlowPageReady } from './inspector';
import { queryAllFlowAnchors, queryFlowAnchor } from './selectors';
import {
  FlowAspectRatio,
  FlowExtensionEvent,
  FlowGenerationMode,
  FlowHostCommand,
  FlowLoopbackAssetTicket,
  FlowNetHookEvent,
} from './types';

export type ExecShotCommand = Extract<FlowHostCommand, { type: 'flow.exec_shot' }>;

export interface FlowControllerDeps {
  /** Fetches a one-time loopback asset (`http://127.0.0.1:<port>/flow-asset/<token>/<file>`) as a `File`. */
  fetchLoopbackAsset?: (ticket: FlowLoopbackAssetTicket) => Promise<File>;
  /** Reads buffered MAIN-world read-only RPC events observed since `sinceMs`. */
  drainNetEventsSince?: (sinceMs: number) => FlowNetHookEvent[];
  /** Emits intermediate `FlowExtensionEvent` frames (`flow.shot_submitted`, `flow.paused_needs_human`). */
  onEvent?: (ev: FlowExtensionEvent) => void;
  /** Synchronizes discovered in-project asset IDs to background `FlowDownloadRouter` BEFORE triggering downloads. */
  onDiscoveredAssetIds?: (assetIds: string[]) => Promise<void> | void;
  /** Optional fallback download trigger via background `chrome.downloads.download` if card uses a direct URL without `<a download>`. */
  triggerDirectUrlDownload?: (url: string) => Promise<void>;
  /** Polling interval override for unit tests (default `250` ms). */
  pollIntervalMs?: number;
  /** Max wait for Flow's Generate button to become enabled after prompt entry (default `2000` ms). */
  generateReadyTimeoutMs?: number;
  /** Max wait for Flow SPA hydration before failing pre-flight selector gate (default `6000` ms). */
  hydrationTimeoutMs?: number;
}

export type FlowPromptWriteMethod = 'textarea' | 'paste' | 'execCommand' | 'fallback-dom';

const DEFAULT_IMAGE_TIMEOUT_MS = 120_000;
const DEFAULT_VIDEO_TIMEOUT_MS = 240_000;
const DEFAULT_GENERATE_READY_TIMEOUT_MS = 2_000;
const DEFAULT_PREFLIGHT_HYDRATION_TIMEOUT_MS = 6_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildDataTransfer(
  files: File[],
): DataTransfer | { files: File[]; items: Array<{ kind: string; type: string; getAsFile: () => File }> } {
  if (typeof DataTransfer === 'function') {
    const dt = new DataTransfer();
    for (const file of files) {
      dt.items.add(file);
    }
    return dt;
  }
  return {
    files,
    items: files.map((file) => ({
      kind: 'file',
      type: file.type,
      getAsFile: () => file,
    })),
  };
}

function inferMimeFromFilename(filename: string, explicitMime?: string): string {
  if (explicitMime && explicitMime.trim()) return explicitMime.trim();
  const lower = filename.toLowerCase();
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  return 'image/png';
}

export async function defaultFetchLoopbackAsset(ticket: FlowLoopbackAssetTicket): Promise<File> {
  if (!Number.isInteger(ticket.port) || ticket.port <= 0 || ticket.port > 65535) {
    throw new Error(`Invalid loopback asset port: ${ticket.port}`);
  }
  if (!ticket.path.startsWith('/flow-asset/')) {
    throw new Error(`Rejected non-flow loopback asset path: ${ticket.path}`);
  }
  const url = `http://127.0.0.1:${ticket.port}${ticket.path}`;
  const mime = inferMimeFromFilename(ticket.filename, ticket.mimeType);

  // Prefer the extension background service worker proxy first when available:
  // it holds `http://127.0.0.1/*` host permission, avoids Chrome Private Network Access prompts /
  // `flow.google.com` & `labs.google` CSP `connect-src` blocks, and never burns a one-time token on a CORS-rejected fetch.
  if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
    const proxyResp = (await chrome.runtime.sendMessage({
      channel: 'gcb:flow-fetch-loopback',
      port: ticket.port,
      path: ticket.path,
    })) as { ok: boolean; mimeType?: string; base64Data?: string; error?: string } | undefined;
    if (proxyResp?.ok && typeof proxyResp.base64Data === 'string') {
      const binary = atob(proxyResp.base64Data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      return new File([bytes], ticket.filename, {
        type: proxyResp.mimeType || mime,
      });
    }
    if (proxyResp && proxyResp.ok === false) {
      throw new Error(proxyResp.error || 'Background loopback asset fetch failed');
    }
  }

  // Direct loopback fetch fallback for non-extension / unit-test environments
  const resp = await fetch(url, {
    method: 'GET',
    cache: 'no-store',
    headers: { 'X-GCB-Flow-Asset': '1' },
  });
  if (!resp.ok) {
    throw new Error(`Loopback asset HTTP ${resp.status}`);
  }
  const blob = await resp.blob();
  return new File([blob], ticket.filename, { type: blob.type || mime });
}

const MODE_LABELS: Record<FlowGenerationMode, RegExp> = {
  text_to_image: /create\s*image|text\s*to\s*image|generate\s*image|文生图|创建图片|生图/i,
  frames_to_video: /frames?\s*to\s*video|first\s*frame|image\s*to\s*video|首帧|首尾帧|图生视频/i,
  ingredients_to_video:
    /ingredients?\s*to\s*video|^(?:ingredients|reference(?:\s*images?)?)$|参考图生视频|素材生视频/i,
};

const UPLOAD_ACTION_LABEL_RE = /\b(?:add\s+ingredients?|add\s+frames?|upload)\b/i;

export async function switchFlowGenerationMode(
  doc: Document,
  targetMode: FlowGenerationMode,
): Promise<boolean> {
  const matcher = MODE_LABELS[targetMode];
  const candidates = Array.from(
    doc.querySelectorAll<HTMLElement>(
      '[data-flow-mode], [role="tab"], [role="option"], [role="menuitemradio"], button',
    ),
  ).filter((el) => !isInsideGcbUi(el) && isElementVisible(el));

  const direct = candidates.find((el) => {
    const explicit = (el.getAttribute('data-flow-mode') ?? '').trim().toLowerCase();
    if (explicit === targetMode) return true;
    const label = `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`.trim();
    if (!explicit && UPLOAD_ACTION_LABEL_RE.test(label)) return false;
    return matcher.test(label);
  });

  if (direct) {
    const alreadySelected =
      direct.getAttribute('aria-selected') === 'true' ||
      direct.getAttribute('aria-pressed') === 'true' ||
      direct.getAttribute('data-active') === 'true';
    if (!alreadySelected) {
      direct.click();
      await sleep(50);
    }
    return true;
  }

  // Try opening dropdown mode switcher first (only for popup/button triggers, never plain
  // non-popup tabs/tablists whose direct labels already failed matching above).
  const switcher = queryFlowAnchor(doc, 'modeSwitcher');
  if (switcher) {
    const role = (switcher.element.getAttribute('role') ?? '').trim().toLowerCase();
    const hasPopup = switcher.element.hasAttribute('aria-haspopup');
    if ((role === 'tab' || role === 'tablist') && !hasPopup) {
      return false;
    }
    switcher.element.click();
    await sleep(60);
    const menuItems = Array.from(
      doc.querySelectorAll<HTMLElement>('[role="option"], [role="menuitem"], [role="menuitemradio"], [data-flow-mode]'),
    ).filter((el) => !isInsideGcbUi(el) && isElementVisible(el));
    const item = menuItems.find((el) => {
      const explicit = (el.getAttribute('data-flow-mode') ?? '').trim().toLowerCase();
      if (explicit === targetMode) return true;
      const label = `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`.trim();
      return matcher.test(label);
    });
    if (item) {
      item.click();
      await sleep(50);
      return true;
    }
  }
  return false;
}

export async function applyFlowGenerationOptions(
  doc: Document,
  opts: { model: string; aspectRatio: FlowAspectRatio; outputCount: 1 | 2 },
): Promise<void> {
  // 1. Model selection (best-effort when interactive model picker exists)
  if (opts.model.trim()) {
    const targetNorm = opts.model.trim().toLowerCase().replace(/[-_\s]+/g, '');
    const modelTrigger = queryFlowAnchor(doc, 'modelSelector');
    if (modelTrigger) {
      const currentText = `${modelTrigger.element.getAttribute('aria-label') ?? ''} ${modelTrigger.element.textContent ?? ''}`
        .toLowerCase()
        .replace(/[-_\s]+/g, '');
      if (!currentText.includes(targetNorm)) {
        modelTrigger.element.click();
        await sleep(50);
        const options = Array.from(
          doc.querySelectorAll<HTMLElement>('[role="option"], [role="menuitemradio"], [data-model-id]'),
        ).filter((el) => !isInsideGcbUi(el) && isElementVisible(el));
        const match = options.find((el) => {
          const id = (el.getAttribute('data-model-id') ?? '').toLowerCase().replace(/[-_\s]+/g, '');
          const txt = `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`
            .toLowerCase()
            .replace(/[-_\s]+/g, '');
          return id === targetNorm || txt.includes(targetNorm);
        });
        if (match) {
          match.click();
          await sleep(40);
        }
      }
    }
  }

  // 2. Aspect ratio (`16:9` | `9:16`) — open dropdown trigger first if option isn't already rendered
  const findRatioButton = (): HTMLElement | undefined =>
    Array.from(
      doc.querySelectorAll<HTMLElement>(
        `[data-aspect-ratio="${opts.aspectRatio}"], button[aria-label*="${opts.aspectRatio}"], [role="radio"][aria-label*="${opts.aspectRatio}"], [role="option"][aria-label*="${opts.aspectRatio}"], [role="menuitemradio"][aria-label*="${opts.aspectRatio}"]`,
      ),
    ).filter((el) => !isInsideGcbUi(el) && isElementVisible(el))[0];

  let ratioBtn = findRatioButton();
  if (!ratioBtn) {
    const ratioTrigger = queryFlowAnchor(doc, 'aspectRatioSelector');
    if (ratioTrigger) {
      const triggerText = `${ratioTrigger.element.getAttribute('aria-label') ?? ''} ${ratioTrigger.element.textContent ?? ''}`;
      if (!triggerText.includes(opts.aspectRatio)) {
        ratioTrigger.element.click();
        await sleep(50);
        ratioBtn = findRatioButton();
      }
    }
  }
  if (ratioBtn) {
    const selected =
      ratioBtn.getAttribute('aria-checked') === 'true' ||
      ratioBtn.getAttribute('aria-pressed') === 'true' ||
      ratioBtn.getAttribute('aria-selected') === 'true';
    if (!selected) {
      ratioBtn.click();
      await sleep(30);
    }
  }

  // 3. Output count (`1` | `2`) — open dropdown trigger first if option isn't already rendered
  const countStr = String(opts.outputCount);
  const findCountButton = (): HTMLElement | undefined =>
    Array.from(
      doc.querySelectorAll<HTMLElement>(
        `[data-output-count="${countStr}"], button[aria-label="x${countStr}" i], button[aria-label="${countStr} outputs" i], [role="radio"][data-value="${countStr}"], [role="option"][data-value="${countStr}"], [role="menuitemradio"][data-value="${countStr}"]`,
      ),
    ).filter((el) => !isInsideGcbUi(el) && isElementVisible(el))[0];

  let countBtn = findCountButton();
  if (!countBtn) {
    const countTrigger = queryFlowAnchor(doc, 'outputCountSelector');
    if (countTrigger) {
      countTrigger.element.click();
      await sleep(50);
      countBtn = findCountButton();
    }
  }
  if (countBtn) {
    const selected =
      countBtn.getAttribute('aria-checked') === 'true' ||
      countBtn.getAttribute('aria-pressed') === 'true' ||
      countBtn.getAttribute('aria-selected') === 'true';
    if (!selected) {
      countBtn.click();
      await sleep(30);
    }
  }
}

/**
 * Shortcut 1 (Section 4.1): Reuses an existing generated asset card inside the current Flow project
 * without downloading and re-uploading bytes.
 */
export function trySelectInProjectAssets(doc: Document, assetIds: readonly string[]): string[] {
  const reused: string[] = [];
  if (!assetIds || assetIds.length === 0) return reused;

  const cards = queryAllFlowAnchors(doc, 'assetCard', { visibleOnly: false });
  for (const rawId of assetIds) {
    const targetId = rawId.trim();
    if (!targetId) continue;
    const matchedCard = cards.find((card) => {
      const id =
        card.getAttribute('data-flow-asset-id') ??
        card.getAttribute('data-asset-id') ??
        card.getAttribute('data-id') ??
        '';
      return id === targetId;
    });
    if (!matchedCard) continue;

    const useAsFrameBtn =
      matchedCard.querySelector<HTMLElement>(
        '[data-flow-action="use-as-frame"], button[aria-label*="Use as frame" i], button[aria-label*="Add to frames" i], button[aria-label*="Add as ingredient" i], button[aria-label*="设为首帧"]',
      ) ?? matchedCard;
    useAsFrameBtn.click();
    reused.push(targetId);
  }
  return reused;
}

function isFlowUploadBusy(doc: Document): boolean {
  if (isImageUploadBusy(doc)) return true;
  const spinners = doc.querySelectorAll(
    '[data-flow-uploading="true"], [data-testid*="uploading" i], main [role="progressbar"], main [aria-busy="true"]',
  );
  for (const el of Array.from(spinners)) {
    if (!isInsideGcbUi(el) && isElementVisible(el)) return true;
  }
  return false;
}

async function waitForFlowUploadSettle(doc: Document, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (!isFlowUploadBusy(doc)) return;
    await sleep(60);
  }
}

/**
 * Fallback 2 (Section 4.1): Mounts `File` objects fetched from `gcb-host`'s loopback one-time token stream
 * into Flow's frame / ingredient upload slots via `DataTransfer` + upload settle barrier.
 */
export async function attachFilesToFlowUploadSlot(
  doc: Document,
  files: File[],
): Promise<'file-input' | 'drop' | 'paste'> {
  if (files.length === 0) return 'file-input';

  const fileInputs = Array.from(doc.querySelectorAll<HTMLInputElement>('input[type="file"]')).filter(
    (input) => !isInsideGcbUi(input) && !input.disabled && (!input.accept || /image|\*/i.test(input.accept)),
  );

  if (fileInputs[0]) {
    const input = fileInputs[0];
    const dt = buildDataTransfer(files);
    let assigned = false;
    if (typeof DataTransfer === 'function' && dt instanceof DataTransfer) {
      try {
        input.files = dt.files;
        assigned = input.files?.length === files.length;
      } catch {
        assigned = false;
      }
    }
    if (!assigned) {
      Object.defineProperty(input, 'files', {
        value: dt.files,
        configurable: true,
      });
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    await sleep(40);
    await waitForFlowUploadSettle(doc);
    return 'file-input';
  }

  const slotHit = queryFlowAnchor(doc, 'frameUploadSlot', { visibleOnly: false });
  const dropTarget = slotHit?.element ?? queryFlowAnchor(doc, 'promptInput')?.element ?? doc.body;
  const dt = buildDataTransfer(files);

  let dropEvt: Event;
  if (typeof DragEvent === 'function') {
    try {
      dropEvt = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt as DataTransfer });
    } catch {
      dropEvt = new Event('drop', { bubbles: true, cancelable: true });
    }
  } else {
    dropEvt = new Event('drop', { bubbles: true, cancelable: true });
  }
  if (!('dataTransfer' in dropEvt) || !(dropEvt as DragEvent).dataTransfer?.files?.length) {
    try {
      Object.defineProperty(dropEvt, 'dataTransfer', { value: dt, configurable: true });
    } catch {
      // ignore
    }
  }
  dropTarget.dispatchEvent(dropEvt);
  await sleep(40);
  await waitForFlowUploadSettle(doc);
  return 'drop';
}

function selectFlowEditable(doc: Document, input: HTMLElement, collapseIntoFirstBlock: boolean): void {
  const sel = doc.getSelection?.();
  if (!sel) return;
  const range = doc.createRange();
  const first = input.firstElementChild;
  if (collapseIntoFirstBlock && first && (first.tagName === 'P' || first.tagName === 'DIV')) {
    range.setStart(first, 0);
    range.collapse(true);
  } else {
    range.selectNodeContents(input);
  }
  sel.removeAllRanges();
  sel.addRange(range);
}

function isWrittenFlowPromptAcceptable(draft: string, targetText: string): boolean {
  if (isSamePayloadText(draft, targetText)) return true;
  const nd = normalizeComparablePayload(draft);
  const nt = normalizeComparablePayload(targetText);
  if (!nd || !nt) return false;
  if (nt.length < 24) return nd === nt;
  if (nd.length < Math.floor(nt.length * 0.78) || nd.length > Math.ceil(nt.length * 1.25)) {
    return false;
  }
  const anchorLen = Math.min(20, Math.floor(nt.length / 3));
  return (
    anchorLen >= 8 &&
    (nd.slice(0, anchorLen) === nt.slice(0, anchorLen) ||
      nd.slice(-anchorLen) === nt.slice(-anchorLen))
  );
}

function dispatchFlowSyntheticInputEvents(input: HTMLElement, text: string, inputType: string): void {
  if (typeof InputEvent === 'function') {
    try {
      input.dispatchEvent(
        new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType, data: text }),
      );
    } catch {
      // ignore
    }
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType, data: text }));
  } else {
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function tryFlowProseMirrorPaste(doc: Document, input: HTMLElement, text: string): boolean {
  try {
    const win = doc.defaultView as (Window & { DataTransfer?: typeof DataTransfer; ClipboardEvent?: typeof ClipboardEvent }) | null;
    const DTCtor = win?.DataTransfer ?? (typeof DataTransfer === 'function' ? DataTransfer : null);
    let realDt: DataTransfer | null = null;
    let dt: DataTransfer | { getData: (t: string) => string; types: string[] };
    if (DTCtor) {
      realDt = new DTCtor();
      realDt.setData('text/plain', text);
      dt = realDt;
    } else {
      dt = { getData: (t: string) => (t === 'text/plain' || t === 'text' ? text : ''), types: ['text/plain'] };
    }
    const EventCtor = win?.ClipboardEvent ?? (typeof ClipboardEvent === 'function' ? ClipboardEvent : Event);
    let evt: Event;
    try {
      evt = realDt && EventCtor !== Event
        ? new EventCtor('paste', { bubbles: true, cancelable: true, clipboardData: realDt } as ClipboardEventInit)
        : new EventCtor('paste', { bubbles: true, cancelable: true });
    } catch {
      evt = new EventCtor('paste', { bubbles: true, cancelable: true });
    }
    if ((evt as ClipboardEvent).clipboardData?.getData?.('text/plain') !== text) {
      try {
        Object.defineProperty(evt, 'clipboardData', { value: dt, configurable: true });
      } catch {
        // ignore
      }
    }
    const hasDraft = readComposerInputText(input).length > 0;
    selectFlowEditable(doc, input, !hasDraft);
    if (hasDraft && typeof doc.execCommand === 'function') {
      try {
        doc.execCommand('selectAll', false);
      } catch {
        // ignore
      }
    }
    input.dispatchEvent(evt);
    return evt.defaultPrevented && isWrittenFlowPromptAcceptable(readComposerInputText(input), text);
  } catch {
    return false;
  }
}

function tryFlowExecCommandInsert(doc: Document, input: HTMLElement, text: string): boolean {
  if (typeof doc.execCommand !== 'function') return false;
  try {
    const hasDraft = readComposerInputText(input).length > 0;
    selectFlowEditable(doc, input, !hasDraft);
    if (hasDraft) {
      try {
        doc.execCommand('selectAll', false);
        doc.execCommand('delete', false);
      } catch {
        // ignore
      }
    }
    doc.execCommand('insertText', false, text);
    return isWrittenFlowPromptAcceptable(readComposerInputText(input), text);
  } catch {
    return false;
  }
}

function writeFlowProseMirrorFallback(doc: Document, input: HTMLElement, text: string): void {
  while (input.firstChild) {
    input.removeChild(input.firstChild);
  }
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    const p = doc.createElement('p');
    if (line.length > 0) p.textContent = line;
    else p.appendChild(doc.createElement('br'));
    input.appendChild(p);
  }
  dispatchFlowSyntheticInputEvents(input, text, 'insertFromPaste');
}

export function writeFlowPromptWithMethod(
  doc: Document,
  promptText: string,
  opts?: { skipPaste?: boolean; skipExecCommand?: boolean },
): { element: HTMLElement; method: FlowPromptWriteMethod } {
  const hit = queryFlowAnchor(doc, 'promptInput');
  if (!hit) {
    throw new Error('SELECTOR_BROKEN: Flow promptInput anchor not found');
  }
  const el = hit.element;
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    populateComposer(doc, el, promptText);
    return { element: el, method: 'textarea' };
  }

  const isProseMirrorLike =
    el.classList.contains('ProseMirror') || Boolean(el.querySelector('p > br.ProseMirror-trailingBreak'));
  const method = runWithTemporaryHostFocus(doc, () =>
    runAllowingProgrammaticComposerWrite(doc, (): FlowPromptWriteMethod => {
      el.focus();
      if (!opts?.skipPaste && tryFlowProseMirrorPaste(doc, el, promptText)) {
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return 'paste';
      }
      if (!opts?.skipExecCommand && tryFlowExecCommandInsert(doc, el, promptText)) {
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return 'execCommand';
      }
      if (isProseMirrorLike) {
        writeFlowProseMirrorFallback(doc, el, promptText);
      }
      return 'fallback-dom';
    }),
  );
  if (method === 'fallback-dom' && !isProseMirrorLike) {
    populateComposer(doc, el, promptText);
  }
  return { element: el, method };
}

export function writeFlowPrompt(doc: Document, promptText: string): HTMLElement {
  return writeFlowPromptWithMethod(doc, promptText).element;
}

function isFlowGenerateButtonInteractable(
  btn: HTMLButtonElement | null | undefined,
): btn is HTMLButtonElement {
  if (!btn || !btn.isConnected) return false;
  if (btn.disabled) return false;
  if (btn.getAttribute('aria-disabled') === 'true') return false;
  return true;
}

function findFlowGenerateButtonCandidate(doc: Document): {
  enabledButton: HTMLButtonElement | null;
  matchedSelector?: string;
  lastSeenButton: HTMLButtonElement | null;
} {
  const primaryHit = queryFlowAnchor<HTMLButtonElement>(doc, 'generateButton');
  if (primaryHit && isFlowGenerateButtonInteractable(primaryHit.element)) {
    return {
      enabledButton: primaryHit.element,
      matchedSelector: primaryHit.selector,
      lastSeenButton: primaryHit.element,
    };
  }
  let lastSeen: HTMLButtonElement | null = primaryHit?.element ?? null;
  for (const candidate of queryAllFlowAnchors<HTMLButtonElement>(doc, 'generateButton')) {
    if (!lastSeen) lastSeen = candidate;
    if (isFlowGenerateButtonInteractable(candidate)) {
      return {
        enabledButton: candidate,
        matchedSelector: primaryHit?.selector ?? 'generateButton',
        lastSeenButton: candidate,
      };
    }
  }
  return {
    enabledButton: null,
    matchedSelector: primaryHit?.selector,
    lastSeenButton: lastSeen,
  };
}

async function waitForFlowGenerateButtonReady(
  doc: Document,
  promptText: string,
  initialMethod: FlowPromptWriteMethod,
  opts?: { timeoutMs?: number; pollIntervalMs?: number },
): Promise<{
  button: HTMLButtonElement | null;
  writeMethod: FlowPromptWriteMethod;
  matchedSelector?: string;
  lastSeenButton: HTMLButtonElement | null;
}> {
  const immediate = findFlowGenerateButtonCandidate(doc);
  if (immediate.enabledButton) {
    return {
      button: immediate.enabledButton,
      writeMethod: initialMethod,
      matchedSelector: immediate.matchedSelector,
      lastSeenButton: immediate.lastSeenButton,
    };
  }

  const timeoutMs = Math.max(0, opts?.timeoutMs ?? DEFAULT_GENERATE_READY_TIMEOUT_MS);
  if (timeoutMs === 0) {
    return {
      button: null,
      writeMethod: initialMethod,
      matchedSelector: immediate.matchedSelector,
      lastSeenButton: immediate.lastSeenButton,
    };
  }

  const stepMs = Math.max(10, Math.min(50, opts?.pollIntervalMs ?? 50));
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let currentMethod: FlowPromptWriteMethod = initialMethod;
  let lastSeenButton: HTMLButtonElement | null = immediate.lastSeenButton;
  let matchedSelector = immediate.matchedSelector;
  let didFirstNudge = false;
  let didSecondNudge = false;

  while (Date.now() <= deadline) {
    await sleep(stepMs);
    const probe = findFlowGenerateButtonCandidate(doc);
    if (probe.lastSeenButton) lastSeenButton = probe.lastSeenButton;
    if (probe.matchedSelector) matchedSelector = probe.matchedSelector;
    if (probe.enabledButton) {
      return {
        button: probe.enabledButton,
        writeMethod: currentMethod,
        matchedSelector,
        lastSeenButton,
      };
    }

    const elapsed = Date.now() - startedAt;
    if (!didFirstNudge && elapsed >= Math.min(250, Math.floor(timeoutMs / 3))) {
      didFirstNudge = true;
      const promptHit = queryFlowAnchor(doc, 'promptInput');
      if (promptHit) {
        const liveDraft = readComposerInputText(promptHit.element);
        if (!isWrittenFlowPromptAcceptable(liveDraft, promptText)) {
          currentMethod = writeFlowPromptWithMethod(doc, promptText, {
            skipPaste: currentMethod === 'paste',
          }).method;
        } else {
          runWithTemporaryHostFocus(doc, () =>
            runAllowingProgrammaticComposerWrite(doc, () => {
              promptHit.element.focus();
              dispatchFlowSyntheticInputEvents(promptHit.element, '', 'insertText');
            }),
          );
        }
      }
    } else if (!didSecondNudge && elapsed >= Math.min(750, Math.floor((timeoutMs * 2) / 3))) {
      didSecondNudge = true;
      currentMethod = writeFlowPromptWithMethod(doc, promptText, {
        skipPaste: currentMethod === 'paste',
        skipExecCommand: currentMethod === 'execCommand',
      }).method;
    }
  }

  const finalProbe = findFlowGenerateButtonCandidate(doc);
  return {
    button: finalProbe.enabledButton,
    writeMethod: currentMethod,
    matchedSelector: finalProbe.matchedSelector ?? matchedSelector,
    lastSeenButton: finalProbe.lastSeenButton ?? lastSeenButton,
  };
}

interface AssetCardDescriptor {
  element: HTMLElement;
  assetId?: string;
  mediaUrl?: string;
}

function collectReadyAssetCards(doc: Document, stage: 'image' | 'video'): AssetCardDescriptor[] {
  const cards = queryAllFlowAnchors(doc, 'assetCard', { visibleOnly: false });
  const out: AssetCardDescriptor[] = [];

  for (const card of cards) {
    const busy = card.querySelector('[role="progressbar"], [aria-busy="true"], [data-generating="true"]');
    if (busy) continue;

    const mediaEl =
      stage === 'video'
        ? card.querySelector<HTMLVideoElement>('video[src], video source[src]')
        : card.querySelector<HTMLImageElement>('img[src]');
    if (!mediaEl && !card.hasAttribute('data-ready')) continue;

    const mediaUrl =
      mediaEl?.getAttribute('src') ??
      card.querySelector<HTMLAnchorElement>('a[download]')?.href ??
      undefined;
    const assetId =
      card.getAttribute('data-flow-asset-id') ??
      card.getAttribute('data-asset-id') ??
      card.getAttribute('data-id') ??
      undefined;

    out.push({ element: card, assetId, mediaUrl });
  }
  return out;
}

/**
 * Executes a single `flow.exec_shot` command end-to-end inside Flow's Isolated World.
 */
export async function executeFlowShotInPage(
  doc: Document,
  locationHref: string,
  cmd: ExecShotCommand,
  deps?: FlowControllerDeps,
): Promise<{
  status: 'submitted_and_triggered' | 'dry_run_ok' | 'paused_needs_human';
  discoveredAssetIds: string[];
}> {
  const emit = (ev: FlowExtensionEvent): void => {
    deps?.onEvent?.(ev);
  };

  // 1. Zero-credit pre-flight safety & selector gate (waits briefly if Flow SPA is still hydrating)
  const initialDocHref = doc.location?.href;
  const preflight = await waitForFlowPageReady(
    doc,
    () =>
      doc.location?.href && doc.location.href !== initialDocHref
        ? doc.location.href
        : locationHref,
    {
      autoDisableAgentMode: true,
      timeoutMs: deps?.hydrationTimeoutMs ?? DEFAULT_PREFLIGHT_HYDRATION_TIMEOUT_MS,
      pollIntervalMs: deps?.pollIntervalMs,
    },
  );
  if (preflight.captchaDetected) {
    emit({
      type: 'flow.paused_needs_human',
      requestId: cmd.requestId,
      reason: 'CAPTCHA_DETECTED',
      detail:
        preflight.captchaDetail ||
        'Detected visible human verification / reCAPTCHA challenge on Google Flow.',
    });
    return { status: 'paused_needs_human', discoveredAssetIds: [] };
  }
  if (!preflight.authenticated) {
    emit({
      type: 'flow.paused_needs_human',
      requestId: cmd.requestId,
      reason: 'AUTH_REQUIRED',
      detail: `Google Flow session is not authenticated (route: ${preflight.activeRoute}).`,
    });
    return { status: 'paused_needs_human', discoveredAssetIds: [] };
  }
  if (preflight.creditsRemaining !== undefined && preflight.creditsRemaining <= 0 && !cmd.dryRun) {
    emit({
      type: 'flow.paused_needs_human',
      requestId: cmd.requestId,
      reason: 'QUOTA_EXHAUSTED',
      detail: 'Google Flow AI credits remaining is 0.',
    });
    return { status: 'paused_needs_human', discoveredAssetIds: [] };
  }
  if (preflight.brokenAnchors.length > 0) {
    emit({
      type: 'flow.paused_needs_human',
      requestId: cmd.requestId,
      reason: 'SELECTOR_BROKEN',
      detail: `Required Flow DOM anchors missing: ${preflight.brokenAnchors.join(', ')}`,
    });
    return { status: 'paused_needs_human', discoveredAssetIds: [] };
  }

  // 2. Switch generation mode & apply model / aspect ratio / output count
  await switchFlowGenerationMode(doc, cmd.mode);
  await applyFlowGenerationOptions(doc, {
    model: cmd.model,
    aspectRatio: cmd.aspectRatio,
    outputCount: cmd.outputCount,
  });

  // 3. Reference frame / ingredient injection (Shortcut 1: in-project start_frame card -> Fallback 2: loopback stream)
  // Reusing an in-project card satisfies `start_frame` only; `ingredient` (e.g. character sheet) and `end_frame`
  // tickets must STILL be uploaded via loopback so character refs are never silently skipped.
  const reusedAssets = trySelectInProjectAssets(doc, cmd.inProjectAssetIds ?? []);
  const uploadedAssets: string[] = [];

  const ticketsToUpload = (cmd.loopbackAssetTickets ?? []).filter((ticket) => {
    if (ticket.role === 'start_frame' && reusedAssets.length > 0) {
      return false;
    }
    return true;
  });

  if (ticketsToUpload.length > 0) {
    const fetcher = deps?.fetchLoopbackAsset ?? defaultFetchLoopbackAsset;
    const files: File[] = [];
    for (const ticket of ticketsToUpload) {
      const file = await fetcher(ticket);
      files.push(file);
      uploadedAssets.push(ticket.filename);
    }
    await attachFilesToFlowUploadSlot(doc, files);
  }

  // 4. Write composed prompt into Flow input under host composer send-lock protection
  const releaseSendLock = acquireHostComposerSendLock(doc, {
    findComposer: (d) => queryFlowAnchor(d, 'promptInput')?.element ?? null,
  });
  let readyGenButton: HTMLButtonElement | null = null;
  try {
    const writeRes = writeFlowPromptWithMethod(doc, cmd.composedPrompt);
    await waitForFlowUploadSettle(doc);

    const readyRes = await waitForFlowGenerateButtonReady(doc, cmd.composedPrompt, writeRes.method, {
      timeoutMs: deps?.generateReadyTimeoutMs,
      pollIntervalMs: deps?.pollIntervalMs,
    });
    readyGenButton = readyRes.button;
    if (!readyGenButton) {
      const livePromptEl = queryFlowAnchor(doc, 'promptInput')?.element;
      const livePromptLen = livePromptEl ? readComposerInputText(livePromptEl).length : 0;
      const btn = readyRes.lastSeenButton;
      const diag = [
        `route=${preflight.activeRoute}`,
        `writeMethod=${readyRes.writeMethod}`,
        `btnFound=${Boolean(btn)}`,
        ...(btn
          ? [
              `disabled=${btn.disabled}`,
              `ariaDisabled=${btn.getAttribute('aria-disabled') ?? 'none'}`,
            ]
          : []),
        ...(readyRes.matchedSelector ? [`selector=${readyRes.matchedSelector}`] : []),
        `promptLen=${livePromptLen}`,
      ].join(', ');
      emit({
        type: 'flow.paused_needs_human',
        requestId: cmd.requestId,
        reason: 'SELECTOR_BROKEN',
        detail: `Flow generate button is missing or remained disabled after prompt entry (${diag}).`,
      });
      return { status: 'paused_needs_human', discoveredAssetIds: [] };
    }

    // 5. Zero-credit dryRun short-circuit
    if (cmd.dryRun) {
      emit({
        type: 'flow.shot_submitted',
        requestId: cmd.requestId,
        shotId: cmd.shotId,
        dryRun: true,
        reusedInProjectAssets: reusedAssets,
        uploadedLoopbackAssets: uploadedAssets,
      });
      return { status: 'dry_run_ok', discoveredAssetIds: [] };
    }
  } finally {
    releaseSendLock();
  }

  // 6. Snapshot baseline gallery cards (by element reference AND assetId/mediaUrl so React re-mounts
  //    never misclassify pre-existing cards as new outputs), click Generate, and correlate RPC + DOM.
  const baselineDescriptors = collectReadyAssetCards(doc, cmd.stage);
  const baselineCards = new Set(baselineDescriptors.map((c) => c.element));
  const baselineKeys = new Set<string>();
  for (const c of baselineDescriptors) {
    if (c.assetId) baselineKeys.add(`id:${c.assetId}`);
    if (c.mediaUrl) baselineKeys.add(`url:${c.mediaUrl}`);
  }
  const submitStartedAt = Date.now();
  readyGenButton.click();

  const pollMs = deps?.pollIntervalMs ?? 250;
  await sleep(Math.min(80, pollMs));

  let rpcBatchId: string | undefined;
  const netDiscoveredMediaUrls: string[] = [];
  const netDiscoveredAssetIds: string[] = [];
  const processedNetEvents = new WeakSet<FlowNetHookEvent>();

  const ingestNetEvents = (
    events: FlowNetHookEvent[],
  ): { paused: true } | { paused: false } => {
    for (const ev of events) {
      if (processedNetEvents.has(ev)) continue;
      processedNetEvents.add(ev);
      if (ev.rpcBatchId && !rpcBatchId) rpcBatchId = ev.rpcBatchId;
      if (ev.kind === 'rate_limited' || ev.status === 429) {
        emit({
          type: 'flow.paused_needs_human',
          requestId: cmd.requestId,
          reason: 'RATE_LIMITED_429',
          detail: ev.errorDetail || `Flow RPC returned HTTP 429 on ${ev.endpoint}`,
        });
        return { paused: true };
      }
      if (ev.kind === 'quota_exhausted') {
        emit({
          type: 'flow.paused_needs_human',
          requestId: cmd.requestId,
          reason: 'QUOTA_EXHAUSTED',
          detail: ev.errorDetail || 'Flow RPC reported insufficient AI credits / quota exhausted.',
        });
        return { paused: true };
      }
      if (ev.kind === 'auth_expired' || ev.status === 401 || ev.status === 403) {
        emit({
          type: 'flow.paused_needs_human',
          requestId: cmd.requestId,
          reason: 'AUTH_REQUIRED',
          detail: ev.errorDetail || `Flow RPC returned HTTP ${ev.status}`,
        });
        return { paused: true };
      }
      if (ev.mediaUrls) {
        for (const u of ev.mediaUrls) {
          if (!netDiscoveredMediaUrls.includes(u)) netDiscoveredMediaUrls.push(u);
        }
      }
      if (ev.inProjectAssetIds) {
        for (const id of ev.inProjectAssetIds) {
          if (!netDiscoveredAssetIds.includes(id)) netDiscoveredAssetIds.push(id);
        }
      }
    }
    return { paused: false };
  };

  const initialNetEvents = deps?.drainNetEventsSince?.(submitStartedAt) ?? [];
  if (ingestNetEvents(initialNetEvents).paused) {
    return { status: 'paused_needs_human', discoveredAssetIds: [] };
  }

  emit({
    type: 'flow.shot_submitted',
    requestId: cmd.requestId,
    shotId: cmd.shotId,
    ...(rpcBatchId ? { rpcBatchId } : {}),
    reusedInProjectAssets: reusedAssets,
    uploadedLoopbackAssets: uploadedAssets,
  });

  // 7. Await expected outputs (`outputCount`) via dual DOM + MAIN-world RPC observation
  const timeoutMs =
    cmd.timeoutMs ?? (cmd.stage === 'video' ? DEFAULT_VIDEO_TIMEOUT_MS : DEFAULT_IMAGE_TIMEOUT_MS);
  const deadline = Date.now() + timeoutMs;

  while (Date.now() <= deadline) {
    const midCaptcha = inspectFlowCaptcha(doc, doc.location?.href || locationHref);
    if (midCaptcha.detected) {
      emit({
        type: 'flow.paused_needs_human',
        requestId: cmd.requestId,
        reason: 'CAPTCHA_DETECTED',
        detail: midCaptcha.detail || 'Captcha challenge appeared during Flow generation.',
      });
      return { status: 'paused_needs_human', discoveredAssetIds: [] };
    }

    const events = deps?.drainNetEventsSince?.(submitStartedAt) ?? [];
    if (ingestNetEvents(events).paused) {
      return { status: 'paused_needs_human', discoveredAssetIds: [] };
    }

    const newCards = collectReadyAssetCards(doc, cmd.stage).filter((c) => {
      if (baselineCards.has(c.element)) return false;
      if (c.assetId && baselineKeys.has(`id:${c.assetId}`)) return false;
      if (c.mediaUrl && baselineKeys.has(`url:${c.mediaUrl}`)) return false;
      return true;
    });
    if (newCards.length >= cmd.outputCount) {
      const selected = newCards.slice(0, cmd.outputCount);
      const discoveredAssetIds: string[] = [];
      for (const card of selected) {
        if (card.assetId) discoveredAssetIds.push(card.assetId);
      }
      for (const netId of netDiscoveredAssetIds) {
        if (!discoveredAssetIds.includes(netId)) discoveredAssetIds.push(netId);
      }

      // Sync discovered asset IDs to background `FlowDownloadRouter` BEFORE clicking download buttons
      // so `onDeterminingFilename` has the exact `inProjectAssetId` when Chrome intercepts the download.
      if (discoveredAssetIds.length > 0 && deps?.onDiscoveredAssetIds) {
        await deps.onDiscoveredAssetIds(discoveredAssetIds);
      }

      for (const card of selected) {
        const dlMatch = queryFlowAnchor(doc, 'downloadButton', {
          root: card.element,
          visibleOnly: false,
        });
        if (dlMatch) {
          dlMatch.element.click();
        } else if (card.mediaUrl && deps?.triggerDirectUrlDownload) {
          await deps.triggerDirectUrlDownload(card.mediaUrl);
        }
        await sleep(80);
      }

      return {
        status: 'submitted_and_triggered',
        discoveredAssetIds,
      };
    }

    if (
      netDiscoveredMediaUrls.length >= cmd.outputCount &&
      deps?.triggerDirectUrlDownload
    ) {
      if (netDiscoveredAssetIds.length > 0 && deps?.onDiscoveredAssetIds) {
        await deps.onDiscoveredAssetIds(netDiscoveredAssetIds);
      }
      for (const mediaUrl of netDiscoveredMediaUrls.slice(0, cmd.outputCount)) {
        await deps.triggerDirectUrlDownload(mediaUrl);
        await sleep(80);
      }
      return {
        status: 'submitted_and_triggered',
        discoveredAssetIds: netDiscoveredAssetIds,
      };
    }

    await sleep(pollMs);
  }

  throw new Error(
    `Timed out waiting ${Math.round(timeoutMs / 1000)}s for Flow ${cmd.stage} generation (shot ${cmd.shotId})`,
  );
}
