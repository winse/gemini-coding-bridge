import { copyPngBlobToClipboard } from './share-renderer';
import { createUngroupedTab } from '../background/tab-adapter';

export const IMAGE_SPLICE_PROTOCOL = 'image-splice-handoff/v1' as const;
export const DEFAULT_IMAGE_SPLICE_URL = 'https://winse.github.io/image_splice/';
export const IMAGE_SPLICE_URL_OVERRIDE_KEY = 'gcb_image_splice_url_override';

export interface ImageSpliceReadyMessage {
  protocol: typeof IMAGE_SPLICE_PROTOCOL;
  type: 'image_splice:ready';
  handoffId: string;
}

export interface ImageSpliceImportMessage {
  protocol: typeof IMAGE_SPLICE_PROTOCOL;
  type: 'image_splice:import';
  handoffId: string;
  title: string;
  mimeType: 'image/png';
  width: number;
  height: number;
  openInNewTab: boolean;
  bytes: ArrayBuffer;
}

export interface ImageSpliceImportedAck {
  protocol: typeof IMAGE_SPLICE_PROTOCOL;
  type: 'image_splice:imported';
  handoffId: string;
  ok: boolean;
  width?: number;
  height?: number;
  error?: string;
}

export interface ImageSpliceHandoffOptions {
  blob: Blob;
  width: number;
  height: number;
  title: string;
  editorUrl?: string;
  win?: Window;
  reuseTimeoutMs?: number;
  handoffTimeoutMs?: number;
  copyToClipboard?: (blob: Blob, win: Window) => Promise<{ ok: boolean; error?: string }>;
  openFallbackTab?: (url: string) => Promise<void> | void;
}

export interface ImageSpliceHandoffOutcome {
  status: 'imported' | 'clipboard_fallback' | 'popup_blocked_fallback';
  reusedWindow: boolean;
  copiedToClipboard: boolean;
  width: number;
  height: number;
  editorUrl: string;
  error?: string;
}

interface ReusableEditorSlot {
  win: Window;
  origin: string;
}

let reusableEditor: ReusableEditorSlot | null = null;

export function resetReusableImageSpliceWindow(): void {
  reusableEditor = null;
}

export function resolveImageSpliceUrl(explicitUrl?: string, win: Window = window): string {
  const candidates: string[] = [];
  if (explicitUrl && explicitUrl.trim()) {
    candidates.push(explicitUrl.trim());
  }
  try {
    const stored = win.localStorage?.getItem(IMAGE_SPLICE_URL_OVERRIDE_KEY)?.trim();
    if (stored) candidates.push(stored);
  } catch {
    // Ignore restricted storage access.
  }

  for (const raw of candidates) {
    try {
      const parsed = new URL(raw);
      const isHttps = parsed.protocol === 'https:';
      const isLoopbackHttp =
        parsed.protocol === 'http:' &&
        (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost');
      if (isHttps || isLoopbackHttp) {
        return parsed.toString();
      }
    } catch {
      // Fall through to default URL.
    }
  }
  return DEFAULT_IMAGE_SPLICE_URL;
}

function generateHandoffId(): string {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
  } catch {
    // fallback below
  }
  return `gcb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function buildHandoffUrl(baseUrl: string, handoffId: string): string {
  const parsed = new URL(baseUrl);
  parsed.searchParams.set('source', 'gcb');
  parsed.searchParams.set('handoff', handoffId);
  return parsed.toString();
}

function isProtocolRecord(data: unknown): data is Record<string, unknown> {
  return (
    Boolean(data) &&
    typeof data === 'object' &&
    (data as Record<string, unknown>).protocol === IMAGE_SPLICE_PROTOCOL
  );
}

async function readBlobAsArrayBuffer(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') {
    return blob.arrayBuffer();
  }
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result instanceof ArrayBuffer) resolve(reader.result);
      else reject(new Error('无法读取 PNG 字节数据'));
    };
    reader.onerror = () => reject(reader.error ?? new Error('无法读取 PNG 字节数据'));
    reader.readAsArrayBuffer(blob);
  });
}

function defaultOpenFallbackTab(url: string): void {
  try {
    if (typeof chrome !== 'undefined' && typeof chrome.tabs?.create === 'function') {
      createUngroupedTab({ url }).catch(() => undefined);
    }
  } catch {
    // Ignore when running outside extension context.
  }
}

function tryImportIntoReusableWindow(params: {
  slot: ReusableEditorSlot;
  payload: Omit<ImageSpliceImportMessage, 'handoffId' | 'openInNewTab'>;
  win: Window;
  timeoutMs: number;
}): Promise<{ ok: boolean; error?: string }> {
  const { slot, payload, win, timeoutMs } = params;
  const handoffId = generateHandoffId();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res: { ok: boolean; error?: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      win.removeEventListener('message', onMessage);
      resolve(res);
    };

    const onMessage = (event: MessageEvent) => {
      if (event.origin !== slot.origin || event.source !== slot.win) return;
      if (!isProtocolRecord(event.data)) return;
      if (event.data.type !== 'image_splice:imported' || event.data.handoffId !== handoffId) return;
      const ack = event.data as unknown as ImageSpliceImportedAck;
      finish({ ok: Boolean(ack.ok), ...(ack.error ? { error: String(ack.error) } : {}) });
    };

    const timer = setTimeout(() => finish({ ok: false }), Math.max(150, timeoutMs));
    win.addEventListener('message', onMessage);

    try {
      const msg: ImageSpliceImportMessage = {
        ...payload,
        handoffId,
        openInNewTab: true,
      };
      slot.win.postMessage(msg, slot.origin);
    } catch (err) {
      finish({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });
}

/**
 * Hands off a rendered long screenshot PNG directly to ImageSplice via `postMessage`
 * (`image-splice-handoff/v1`), with automatic tab reuse and OS clipboard fallback.
 */
export async function openLongScreenshotInImageSplice(
  options: ImageSpliceHandoffOptions,
): Promise<ImageSpliceHandoffOutcome> {
  const win = options.win ?? window;
  const editorUrl = resolveImageSpliceUrl(options.editorUrl, win);
  const editorOrigin = new URL(editorUrl).origin;
  const reuseTimeoutMs = options.reuseTimeoutMs ?? 600;
  const handoffTimeoutMs = options.handoffTimeoutMs ?? 8_000;
  const clipWriter = options.copyToClipboard ?? copyPngBlobToClipboard;
  const fallbackTabOpener = options.openFallbackTab ?? defaultOpenFallbackTab;

  const bytes = await readBlobAsArrayBuffer(options.blob);

  // Best-effort clipboard copy while workbench still holds focus so even cached/blocked
  // environments degrade cleanly to Ctrl+V with zero data loss.
  const clipRes = await clipWriter(options.blob, win).catch(() => ({ ok: false }));

  const basePayload: Omit<ImageSpliceImportMessage, 'handoffId' | 'openInNewTab'> = {
    protocol: IMAGE_SPLICE_PROTOCOL,
    type: 'image_splice:import',
    title: options.title,
    mimeType: 'image/png',
    width: options.width,
    height: options.height,
    bytes,
  };

  // 1. Try reusing an already-open ImageSplice window (opens in a fresh v2 Studio tab).
  if (reusableEditor && reusableEditor.origin === editorOrigin) {
    let isClosed = true;
    try {
      isClosed = Boolean(reusableEditor.win.closed);
    } catch {
      isClosed = true;
    }
    if (!isClosed) {
      const reuseRes = await tryImportIntoReusableWindow({
        slot: reusableEditor,
        payload: basePayload,
        win,
        timeoutMs: reuseTimeoutMs,
      });
      if (reuseRes.ok) {
        try {
          reusableEditor.win.focus();
        } catch {
          // ignore focus restrictions
        }
        return {
          status: 'imported',
          reusedWindow: true,
          copiedToClipboard: clipRes.ok,
          width: options.width,
          height: options.height,
          editorUrl,
        };
      }
    }
    reusableEditor = null;
  }

  // 2. Open a fresh ImageSplice tab preserving `window.opener` and run the 2-way handshake.
  const handoffId = generateHandoffId();
  const targetUrl = buildHandoffUrl(editorUrl, handoffId);

  return new Promise<ImageSpliceHandoffOutcome>((resolve) => {
    let settled = false;
    let payloadSent = false;
    let editorWin: Window | null = null;

    const finish = (outcome: ImageSpliceHandoffOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      win.removeEventListener('message', onMessage);
      resolve(outcome);
    };

    const onMessage = (event: MessageEvent) => {
      if (!editorWin || event.origin !== editorOrigin || event.source !== editorWin) return;
      if (!isProtocolRecord(event.data)) return;

      if (event.data.type === 'image_splice:ready' && event.data.handoffId === handoffId) {
        if (payloadSent) return;
        payloadSent = true;
        try {
          const msg: ImageSpliceImportMessage = {
            ...basePayload,
            handoffId,
            openInNewTab: false,
          };
          editorWin.postMessage(msg, editorOrigin);
        } catch (err) {
          finish({
            status: 'clipboard_fallback',
            reusedWindow: false,
            copiedToClipboard: clipRes.ok,
            width: options.width,
            height: options.height,
            editorUrl,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return;
      }

      if (event.data.type === 'image_splice:imported' && event.data.handoffId === handoffId) {
        const ack = event.data as unknown as ImageSpliceImportedAck;
        if (ack.ok) {
          reusableEditor = { win: editorWin, origin: editorOrigin };
          finish({
            status: 'imported',
            reusedWindow: false,
            copiedToClipboard: clipRes.ok,
            width: ack.width ?? options.width,
            height: ack.height ?? options.height,
            editorUrl,
          });
        } else {
          finish({
            status: 'clipboard_fallback',
            reusedWindow: false,
            copiedToClipboard: clipRes.ok,
            width: options.width,
            height: options.height,
            editorUrl,
            ...(ack.error ? { error: String(ack.error) } : {}),
          });
        }
      }
    };

    win.addEventListener('message', onMessage);
    const timer = setTimeout(() => {
      finish({
        status: 'clipboard_fallback',
        reusedWindow: false,
        copiedToClipboard: clipRes.ok,
        width: options.width,
        height: options.height,
        editorUrl,
      });
    }, Math.max(200, handoffTimeoutMs));

    try {
      editorWin = win.open(targetUrl, '_blank');
    } catch {
      editorWin = null;
    }

    if (!editorWin) {
      void fallbackTabOpener(editorUrl);
      finish({
        status: 'popup_blocked_fallback',
        reusedWindow: false,
        copiedToClipboard: clipRes.ok,
        width: options.width,
        height: options.height,
        editorUrl,
      });
    }
  });
}
