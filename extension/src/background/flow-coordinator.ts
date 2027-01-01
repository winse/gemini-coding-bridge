import {
  FlowBatchStatusSnapshot,
  FlowContentCommandMessage,
  FlowContentEventMessage,
  FlowExtensionEvent,
  FlowHostCommand,
  FlowLoopbackFetchRequestMessage,
  FlowLoopbackFetchResponseMessage,
  FlowLoopbackSaveMediaRequestMessage,
  FlowLoopbackSaveMediaResponseMessage,
  FlowSlotAssetsMessage,
  FlowTrustedInputRequestMessage,
  FlowTrustedInputResponseMessage,
} from '../adapter/flow/types';
import { HostCommandEnvelope } from '../native/transport';
import { ToolClient } from '../native/client';
import { serializeTabDebuggerTask } from './cdp-lock';
import { FlowDownloadRouter, isTrustedFlowMediaUrl } from './flow-download-router';
import { createUngroupedTab } from './tab-adapter';

export const DEFAULT_FLOW_ENTRY_URL = 'https://flow.google.com/';
export const FLOW_TAB_QUERY_PATTERNS: readonly string[] = [
  'https://flow.google.com/*',
  'https://labs.google/fx/*',
];
export const FLOW_RUNTIME_MESSAGE_CHANNELS = [
  'gcb:flow-event',
  'gcb:flow-slot-assets',
  'gcb:flow-fetch-loopback',
  'gcb:flow-save-media-loopback',
  'gcb:flow-focus-window',
  'gcb:flow-trusted-input',
  'gcb:flow-direct-download',
] as const;

export function isFlowRuntimeMessageChannel(channel: unknown): boolean {
  return typeof channel === 'string' && FLOW_RUNTIME_MESSAGE_CHANNELS.some((name) => name === channel);
}
const COMPACT_FLOW_WINDOW_WIDTH = 960;
const COMPACT_FLOW_WINDOW_HEIGHT = 720;
const STRICT_LOOPBACK_ASSET_PATH_RE = /^\/flow-asset\/[0-9a-f]{32,128}\/[^/?#]+$/i;
const STRICT_LOOPBACK_UPLOAD_PATH_RE = /^\/flow-upload\/[0-9a-f]{32,128}\/[^/?#]+$/i;

export function isTrustedFlowTabUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (host === 'flow.google.com') return true;
    if (host === 'labs.google' && (parsed.pathname === '/fx' || parsed.pathname.startsWith('/fx/'))) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function isFlowGoogleHostUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'https:' && parsed.hostname.toLowerCase() === 'flow.google.com';
  } catch {
    return false;
  }
}

/**
 * Ranks open Flow tabs so Direct Studio Project Canvas routes (`/project/<id>`, non-chat)
 * always win over `/` home landing tabs, `/projects`, and `/chat` tabs (whose 0-credit prompt box
 * enforces `event.isTrusted` and lacks direct Studio model/ratio selectors).
 */
export function scoreFlowTabUrl(rawUrl: string | undefined): number {
  if (!isTrustedFlowTabUrl(rawUrl)) return -1;
  try {
    const parsed = new URL(rawUrl!.trim());
    const host = parsed.hostname.toLowerCase();
    const path = parsed.pathname.toLowerCase();
    const isProjectRoute = /\/project\/[^/]+/i.test(path);
    const isChatSubRoute = /\/chat(?:\/|$)/i.test(path);
    if (host === 'flow.google.com') {
      if (isProjectRoute && !isChatSubRoute) return 4;
      if (isProjectRoute && isChatSubRoute) return 2;
      if (path.startsWith('/projects')) return 2;
      return 1;
    }
    if (isProjectRoute && !isChatSubRoute) return 3;
    return 0;
  } catch {
    return 0;
  }
}

function pickBestFlowTab(tabs: readonly chrome.tabs.Tab[]): chrome.tabs.Tab | undefined {
  let best: chrome.tabs.Tab | undefined;
  let bestKey = -1;
  for (const t of tabs) {
    if (typeof t.id !== 'number') continue;
    const urlScore = scoreFlowTabUrl(t.url);
    if (urlScore < 0) continue;
    // Prefer non-discarded tabs first at equal or higher studio priority; always prefer a live
    // Direct Studio Project Canvas (`urlScore >= 3`) over a non-canvas home tab.
    const key = urlScore * 10 + (t.discarded ? 0 : 5) + (t.active ? 1 : 0);
    if (key > bestKey) {
      bestKey = key;
      best = t;
    }
  }
  return best;
}

function isContentScriptNotInjectedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /receiving end does not exist|could not establish connection/i.test(msg);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function isSameOriginCookieMediaUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === 'flow.google.com' || host === 'labs.google';
  } catch {
    return false;
  }
}

function isImageMagicBytes(bytes: Uint8Array): boolean {
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return true; // JPEG
  }
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return true; // PNG
  }
  if (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return true; // WEBP
  }
  return false;
}

function isVideoThumbnailHostOrImageUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (/\.(?:jpe?g|png|webp|gif|svg)(?:$|[?#])/i.test(trimmed)) return true;
  if (/=(?:[ws]\d+|rw|rj|rp)(?:-[a-z0-9]+)*(?:$|[?#])/i.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    if (/^lh\d+\.googleusercontent\.com$/i.test(parsed.hostname)) return true;
    if (
      /^(?:[a-z0-9-]+\.)?flow-content\.google$/i.test(parsed.hostname) &&
      /^\/image(?:\/|$)/i.test(parsed.pathname)
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

export interface FlowBackgroundCoordinatorOptions {
  host: ToolClient;
  onBatchStatusChanged?: (status: FlowBatchStatusSnapshot) => void;
}

function idleFlowStatus(): FlowBatchStatusSnapshot {
  return {
    active: false,
    state: 'idle',
    completedShots: 0,
    totalShots: 0,
    managedTabId: null,
    updatedAtMs: Date.now(),
  };
}

/**
 * Background Service Worker coordinator for Google Flow (`flow-coordinator.ts`, Section 4.4).
 * Instantiated ONLY in builds where `COMPILE_ENABLE_FLOW` is `true`.
 * - Manages the dedicated `960x720` non-minimized `autoDiscardable: false` Flow window/tab.
 * - Routes `flow.inspect`, `flow.exec_shot`, `flow.pause_queue`, `flow.restart_tab`, and `flow.batch_status` frames.
 * - Coordinates `FlowDownloadRouter` expectation slots and forwards `FlowExtensionEvent` receipts to `gcb-host`.
 */
export class FlowBackgroundCoordinator {
  private managedFlowTabId: number | null = null;
  private managedFlowWindowId: number | null = null;
  private readonly downloadRouter: FlowDownloadRouter;
  private detachListeners?: () => void;
  private batchStatus = idleFlowStatus();

  constructor(private readonly opts: FlowBackgroundCoordinatorOptions) {
    this.downloadRouter = new FlowDownloadRouter({
      onAssetSaved: (ev) => {
        void this.reportFlowEvent(ev);
      },
      onDownloadFailed: (info) => {
        void this.reportFlowEvent({
          type: 'flow.paused_needs_human',
          requestId: info.requestId,
          reason: 'SELECTOR_BROKEN',
          detail: `Download interrupted for shot ${info.shotId} (variant ${info.variantIndex}): ${info.error}`,
        });
      },
    });
  }

  // MV3 requires listeners during worker startup. Chrome events without a managed
  // tab/slot and idle dashboard reads must not create the coordinator.
  static register(opts: FlowBackgroundCoordinatorOptions) {
    const idle = idleFlowStatus();
    let instance: FlowBackgroundCoordinator | undefined;
    const ensure = () => (instance ??= new FlowBackgroundCoordinator(opts));
    const dispose = this.subscribe(opts.host, () => instance, ensure);
    return {
      ensure,
      getBatchStatusSnapshot: () => instance?.getBatchStatusSnapshot() ?? { ...idle },
      dispose,
    };
  }

  private static subscribe(
    host: ToolClient,
    current: () => FlowBackgroundCoordinator | undefined,
    ensure: () => FlowBackgroundCoordinator,
  ): () => void {
    const detachDownloads = FlowDownloadRouter.listenForDownloads(() => current()?.downloadRouter);
    const unsubscribe = host.onHostCommand?.((cmd) => {
      if (cmd.method.startsWith('flow.')) void ensure().handleHostCommand(cmd);
    });
    const removed = typeof chrome !== 'undefined' ? chrome.tabs?.onRemoved : undefined;
    const onRemoved = (tabId: number) => {
      const coordinator = current();
      if (!coordinator || coordinator.managedFlowTabId !== tabId) return;
      coordinator.managedFlowTabId = null;
      coordinator.managedFlowWindowId = null;
      coordinator.downloadRouter.clearSlot();
      coordinator.updateBatchStatus({
        degradedAnchors: [],
        brokenAnchors: [],
        sanitizedDomSummary: null,
      });
    };
    removed?.addListener(onRemoved);
    return () => {
      detachDownloads();
      unsubscribe?.();
      removed?.removeListener(onRemoved);
    };
  }

  start(): void {
    this.detachListeners ??= FlowBackgroundCoordinator.subscribe(this.opts.host, () => this, () => this);
  }

  dispose(): void {
    this.detachListeners?.();
    this.detachListeners = undefined;
  }

  getBatchStatusSnapshot(): FlowBatchStatusSnapshot {
    return {
      ...this.batchStatus,
      managedTabId: this.managedFlowTabId,
    };
  }

  private updateBatchStatus(patch: Partial<FlowBatchStatusSnapshot>): void {
    this.batchStatus = {
      ...this.batchStatus,
      ...patch,
      managedTabId: this.managedFlowTabId,
      updatedAtMs: Date.now(),
    };
    this.opts.onBatchStatusChanged?.(this.getBatchStatusSnapshot());
  }

  private async reportFlowEvent(event: FlowExtensionEvent): Promise<void> {
    if (event.type === 'flow.inspect_result') {
      this.updateBatchStatus({
        degradedAnchors: event.degradedAnchors,
        brokenAnchors: event.brokenAnchors,
        sanitizedDomSummary: event.sanitizedSummary ?? null,
      });
    } else if (event.type === 'flow.paused_needs_human') {
      this.updateBatchStatus({
        active: true,
        state: 'paused_needs_human',
        pauseReason: event.reason,
        pauseDetail: event.detail,
      });
    }
    try {
      await this.opts.host.reportFlowEvent?.(event);
    } catch {
      // Best-effort if host disconnected mid-event
    }
  }

  /**
   * Finds an existing Google Flow tab (`https://flow.google.com/*` or legacy `https://labs.google/fx/*`)
   * or opens a dedicated non-minimized `960x720` compact window with `autoDiscardable: false`
   * to prevent Chromium background timer freezing.
   */
  async ensureManagedFlowTab(createIfMissing: boolean): Promise<number | null> {
    const { tabId } = await this.ensureManagedFlowTabWithMeta(createIfMissing);
    return tabId;
  }

  private async ensureManagedFlowTabWithMeta(
    createIfMissing: boolean,
  ): Promise<{ tabId: number | null; reusedExisting: boolean }> {
    const queried = await chrome.tabs
      .query({ url: [...FLOW_TAB_QUERY_PATTERNS] })
      .catch(() => [] as chrome.tabs.Tab[]);
    const bestQueried = pickBestFlowTab(queried);

    if (this.managedFlowTabId !== null) {
      const existing = await chrome.tabs.get(this.managedFlowTabId).catch(() => null);
      if (existing && typeof existing.id === 'number' && isTrustedFlowTabUrl(existing.url)) {
        const existingScore = scoreFlowTabUrl(existing.url);
        const bestScore = bestQueried ? scoreFlowTabUrl(bestQueried.url) : -1;
        // If our previously pinned tab is still on `/` home or `/chat`, automatically upgrade
        // to an open Direct Studio Project Canvas (`/project/<id>`) tab if the user opened one.
        if (
          existingScore < 3 &&
          bestQueried &&
          typeof bestQueried.id === 'number' &&
          bestQueried.id !== existing.id &&
          bestScore >= 3
        ) {
          this.managedFlowTabId = bestQueried.id;
          this.managedFlowWindowId = bestQueried.windowId ?? null;
          if (typeof bestQueried.windowId === 'number' && chrome.windows?.get) {
            const win = await chrome.windows.get(bestQueried.windowId).catch(() => null);
            if (win?.state === 'minimized') {
              await chrome.windows
                .update(bestQueried.windowId, { state: 'normal' })
                .catch(() => undefined);
            }
          }
          await chrome.tabs
            .update(bestQueried.id, { autoDiscardable: false })
            .catch(() => undefined);
          await this.waitForTabComplete(bestQueried.id, 15_000);
          return { tabId: bestQueried.id, reusedExisting: true };
        }

        if (typeof existing.windowId === 'number' && chrome.windows?.get) {
          const win = await chrome.windows.get(existing.windowId).catch(() => null);
          if (win?.state === 'minimized') {
            await chrome.windows
              .update(existing.windowId, { state: 'normal' })
              .catch(() => undefined);
          }
        }
        return { tabId: existing.id, reusedExisting: true };
      }
      this.managedFlowTabId = null;
    }

    const reusable =
      bestQueried ??
      queried.find((t) => typeof t.id === 'number' && !t.discarded && isFlowGoogleHostUrl(t.url)) ??
      queried.find((t) => typeof t.id === 'number' && !t.discarded) ??
      queried.find((t) => typeof t.id === 'number' && isFlowGoogleHostUrl(t.url)) ??
      queried.find((t) => typeof t.id === 'number');
    if (reusable && typeof reusable.id === 'number') {
      this.managedFlowTabId = reusable.id;
      this.managedFlowWindowId = reusable.windowId ?? null;
      if (typeof reusable.windowId === 'number' && chrome.windows?.get) {
        const win = await chrome.windows.get(reusable.windowId).catch(() => null);
        if (win?.state === 'minimized') {
          await chrome.windows
            .update(reusable.windowId, { state: 'normal' })
            .catch(() => undefined);
        }
      }
      await chrome.tabs.update(reusable.id, { autoDiscardable: false }).catch(() => undefined);
      await this.waitForTabComplete(reusable.id, 15_000);
      return { tabId: reusable.id, reusedExisting: true };
    }

    if (!createIfMissing) {
      return { tabId: null, reusedExisting: false };
    }

    if (chrome.windows?.create) {
      const createdWin = await chrome.windows
        .create({
          url: DEFAULT_FLOW_ENTRY_URL,
          type: 'normal',
          width: COMPACT_FLOW_WINDOW_WIDTH,
          height: COMPACT_FLOW_WINDOW_HEIGHT,
          focused: false,
        })
        .catch(() => null);
      const tab = createdWin?.tabs?.[0];
      if (tab && typeof tab.id === 'number') {
        this.managedFlowTabId = tab.id;
        this.managedFlowWindowId = createdWin?.id ?? tab.windowId ?? null;
        await chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => undefined);
        await this.waitForTabComplete(tab.id, 15_000);
        return { tabId: tab.id, reusedExisting: false };
      }
    }

    const createdTab = await createUngroupedTab({
      url: DEFAULT_FLOW_ENTRY_URL,
      active: false,
    });
    if (typeof createdTab.id !== 'number') {
      throw new Error('Failed to open Google Flow browser tab');
    }
    this.managedFlowTabId = createdTab.id;
    this.managedFlowWindowId = createdTab.windowId ?? null;
    await chrome.tabs.update(createdTab.id, { autoDiscardable: false }).catch(() => undefined);
    await this.waitForTabComplete(createdTab.id, 15_000);
    return { tabId: createdTab.id, reusedExisting: false };
  }

  async focusManagedFlowTab(): Promise<number | null> {
    const tabId = await this.ensureManagedFlowTab(true);
    if (tabId === null) return null;
    const tab = await chrome.tabs.update(tabId, { active: true }).catch(() => null);
    if (tab && typeof tab.windowId === 'number' && chrome.windows?.update) {
      await chrome.windows.update(tab.windowId, { focused: true, state: 'normal' }).catch(() => undefined);
    }
    return tabId;
  }

  private async waitForTabComplete(tabId: number, timeoutMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() <= deadline) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) throw new Error(`Flow tab ${tabId} closed before loading`);
      const isPreNavBlank = !tab.url || tab.url === 'about:blank' || Boolean(tab.pendingUrl);
      if (tab.status === 'complete' && !isPreNavBlank) {
        await sleep(350);
        return;
      }
      await sleep(200);
    }
  }

  /**
   * Manually triggers a read-only DOM/session inspection on the managed Flow tab (e.g. Workbench
   * banner "重新检测" action), updating `batchStatus` and clearing stale broken-anchor banners.
   */
  async inspectManagedFlowTab(opts?: {
    ensureTabOpen?: boolean;
    autoDisableAgentMode?: boolean;
  }): Promise<void> {
    await this.executeInspectCommand({
      type: 'flow.inspect',
      requestId: '',
      ensureTabOpen: opts?.ensureTabOpen !== false,
      autoDisableAgentMode: opts?.autoDisableAgentMode === true,
    });
  }

  private async executeInspectCommand(
    cmd: Extract<FlowHostCommand, { type: 'flow.inspect' }>,
  ): Promise<void> {
    const { tabId, reusedExisting } = await this.ensureManagedFlowTabWithMeta(cmd.ensureTabOpen);
    if (tabId === null) {
      await this.reportFlowEvent({
        type: 'flow.inspect_result',
        requestId: cmd.requestId,
        authenticated: false,
        activeRoute: 'tab_not_open',
        agentModeDisabled: false,
        captchaDetected: false,
        availableModels: [],
        degradedAnchors: [],
        brokenAnchors: ['flowTabNotOpen'],
      });
      return;
    }
    const applyInspectResponseStatus = (
      resp: {
        ok?: boolean;
        event?: Extract<FlowExtensionEvent, { type: 'flow.inspect_result' }>;
      } | null | undefined,
    ): void => {
      if (resp?.event?.type === 'flow.inspect_result') {
        this.updateBatchStatus({
          degradedAnchors: resp.event.degradedAnchors,
          brokenAnchors: resp.event.brokenAnchors,
          sanitizedDomSummary: resp.event.sanitizedSummary ?? null,
        });
      }
    };

    try {
      const resp = await this.sendFlowTabCommand<{
        ok?: boolean;
        event?: Extract<FlowExtensionEvent, { type: 'flow.inspect_result' }>;
      }>(tabId, cmd, {
        maxAttempts: reusedExisting ? 2 : 4,
      });
      applyInspectResponseStatus(resp);
    } catch (err) {
      // Auto-recover ONCE when an already-open Flow tab has no injected content script
      // (e.g. immediately after extension reload/update or waking a discarded tab).
      const currentTab = await chrome.tabs.get(tabId).catch(() => null);
      if (
        isContentScriptNotInjectedError(err) &&
        isTrustedFlowTabUrl(currentTab?.url) &&
        typeof chrome.tabs?.reload === 'function'
      ) {
        try {
          await this.reloadFlowTabAndWait(tabId, 15_000);
          const retryResp = await this.sendFlowTabCommand<{
            ok?: boolean;
            event?: Extract<FlowExtensionEvent, { type: 'flow.inspect_result' }>;
          }>(tabId, cmd, { maxAttempts: 4 });
          applyInspectResponseStatus(retryResp);
          return;
        } catch (retryErr) {
          err = retryErr;
        }
      }
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      const tabUrl = tab?.pendingUrl || tab?.url || '';
      const isGoogleLogin = /accounts\.google\.com/i.test(tabUrl);
      await this.reportFlowEvent({
        type: 'flow.inspect_result',
        requestId: cmd.requestId,
        authenticated: false,
        activeRoute: isGoogleLogin ? 'accounts.google.com' : tabUrl || 'unreachable',
        agentModeDisabled: false,
        captchaDetected: false,
        availableModels: [],
        degradedAnchors: [],
        brokenAnchors: isGoogleLogin ? [] : ['contentScriptUnreachable'],
        sanitizedSummary: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async reloadFlowTabAndWait(tabId: number, timeoutMs: number): Promise<void> {
    if (typeof chrome === 'undefined' || typeof chrome.tabs?.reload !== 'function') {
      return;
    }
    if (chrome.tabs.onUpdated?.addListener && chrome.tabs.onUpdated?.removeListener) {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const finish = (err?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          chrome.tabs.onUpdated.removeListener(onUpdated);
          chrome.tabs.onRemoved?.removeListener?.(onRemoved);
          if (err) reject(err);
          else resolve();
        };
        const onUpdated = (updatedTabId: number, changeInfo: chrome.tabs.TabChangeInfo) => {
          if (updatedTabId === tabId && changeInfo.status === 'complete') {
            finish();
          }
        };
        const onRemoved = (removedTabId: number) => {
          if (removedTabId === tabId) {
            finish(new Error(`Flow tab ${tabId} closed while reloading`));
          }
        };
        const timer = setTimeout(() => finish(), timeoutMs);
        chrome.tabs.onUpdated.addListener(onUpdated);
        chrome.tabs.onRemoved?.addListener?.(onRemoved);
        Promise.resolve(chrome.tabs.reload(tabId)).catch((err) => {
          finish(err instanceof Error ? err : new Error(String(err)));
        });
      });
      await sleep(350);
      return;
    }
    await chrome.tabs.reload(tabId);
    await this.waitForTabComplete(tabId, timeoutMs);
  }

  private async sendFlowTabCommand<T = Record<string, unknown>>(
    tabId: number,
    command: FlowContentCommandMessage['command'],
    opts?: { retryOnlyOnNotReady?: boolean; maxAttempts?: number },
  ): Promise<T> {
    const payload: FlowContentCommandMessage = {
      channel: 'gcb:flow-cmd',
      command,
    };
    const isContentScriptNotReadyError = (err: unknown): boolean => {
      const msg = err instanceof Error ? err.message : String(err);
      return /receiving end does not exist|could not establish connection|message port closed before a response was received/i.test(
        msg,
      );
    };
    const maxAttempts = Math.max(1, opts?.maxAttempts ?? 4);
    let lastErr: unknown;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        return (await chrome.tabs.sendMessage(tabId, payload, { frameId: 0 })) as T;
      } catch (err) {
        lastErr = err;
        // For credit-consuming `flow.exec_shot`, ONLY retry when the content script wasn't attached yet
        // (and never retry "message port closed" after a long-running generation already started).
        if (opts?.retryOnlyOnNotReady) {
          if (!isContentScriptNotInjectedError(err)) {
            throw err;
          }
        } else if (!isContentScriptNotReadyError(err) && attempt >= 1) {
          throw err;
        }
        if (attempt + 1 < maxAttempts) {
          await sleep(250 * (attempt + 1));
        }
      }
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }

  async handleHostCommand(envelope: HostCommandEnvelope): Promise<void> {
    const p = envelope.params ?? {};

    if (envelope.method === 'flow.batch_status') {
      this.updateBatchStatus({
        active: Boolean(p.active),
        ...(typeof p.projectId === 'string' ? { projectId: p.projectId } : {}),
        ...(typeof p.title === 'string' ? { title: p.title } : {}),
        ...(typeof p.stage === 'string'
          ? { stage: p.stage as FlowBatchStatusSnapshot['stage'] }
          : {}),
        state:
          (typeof p.state === 'string'
            ? (p.state as FlowBatchStatusSnapshot['state'])
            : 'idle'),
        completedShots: typeof p.completedShots === 'number' ? p.completedShots : 0,
        totalShots: typeof p.totalShots === 'number' ? p.totalShots : 0,
        currentShotId: typeof p.currentShotId === 'string' ? p.currentShotId : null,
        pauseReason:
          typeof p.pauseReason === 'string'
            ? (p.pauseReason as FlowBatchStatusSnapshot['pauseReason'])
            : null,
        pauseDetail: typeof p.pauseDetail === 'string' ? p.pauseDetail : null,
      });
      return;
    }

    if (envelope.method === 'flow.inspect') {
      const cmd: Extract<FlowHostCommand, { type: 'flow.inspect' }> = {
        type: 'flow.inspect',
        requestId: String(p.requestId ?? ''),
        ensureTabOpen: p.ensureTabOpen !== false,
        autoDisableAgentMode: p.autoDisableAgentMode !== false,
      };
      await this.executeInspectCommand(cmd);
      return;
    }

    if (envelope.method === 'flow.pause_queue') {
      this.downloadRouter.clearSlot();
      const reason = typeof p.reason === 'string' ? p.reason : undefined;
      if (this.managedFlowTabId !== null) {
        await this.sendFlowTabCommand(this.managedFlowTabId, {
          type: 'flow.pause_queue',
          ...(reason ? { reason } : {}),
        }).catch(() => undefined);
      }
      return;
    }

    if (envelope.method === 'flow.restart_tab') {
      const requestId = String(p.requestId ?? '');
      this.downloadRouter.clearSlot();
      const tabId = await this.ensureManagedFlowTab(true);
      if (tabId === null) return;
      await this.reloadFlowTabAndWait(tabId, 15_000);
      const inspectResp = await this.sendFlowTabCommand<{
        ok: boolean;
        event?: Extract<FlowExtensionEvent, { type: 'flow.inspect_result' }>;
      }>(tabId, {
        type: 'flow.inspect',
        requestId,
        ensureTabOpen: true,
        autoDisableAgentMode: true,
      }).catch(() => null);
      await this.reportFlowEvent({
        type: 'flow.tab_restarted',
        requestId,
        tabId,
        authenticated: Boolean(inspectResp?.event?.authenticated),
      });
      return;
    }

    if (envelope.method === 'flow.exec_shot') {
      const cmd: Extract<FlowHostCommand, { type: 'flow.exec_shot' }> = {
        type: 'flow.exec_shot',
        requestId: String(p.requestId ?? ''),
        projectId: String(p.projectId ?? ''),
        shotId: String(p.shotId ?? ''),
        stage: p.stage === 'video' ? 'video' : 'image',
        mode:
          p.mode === 'frames_to_video' || p.mode === 'ingredients_to_video'
            ? p.mode
            : 'text_to_image',
        composedPrompt: String(p.composedPrompt ?? ''),
        ...(typeof p.routeHint === 'string' && p.routeHint.trim()
          ? { routeHint: p.routeHint.trim() }
          : {}),
        model: String(p.model ?? ''),
        aspectRatio: p.aspectRatio === '9:16' ? '9:16' : '16:9',
        outputCount: p.outputCount === 2 ? 2 : 1,
        dryRun: Boolean(p.dryRun),
        ...(Array.isArray(p.inProjectAssetIds)
          ? { inProjectAssetIds: p.inProjectAssetIds.map(String) }
          : {}),
        ...(Array.isArray(p.loopbackAssetTickets)
          ? {
              loopbackAssetTickets: p.loopbackAssetTickets as Extract<
                FlowHostCommand,
                { type: 'flow.exec_shot' }
              >['loopbackAssetTickets'],
            }
          : {}),
        ...(Array.isArray(p.outputUploadTickets)
          ? {
              outputUploadTickets: p.outputUploadTickets as Extract<
                FlowHostCommand,
                { type: 'flow.exec_shot' }
              >['outputUploadTickets'],
            }
          : {}),
        targetRelPaths: Array.isArray(p.targetRelPaths) ? p.targetRelPaths.map(String) : [],
        ...(typeof p.timeoutMs === 'number' ? { timeoutMs: p.timeoutMs } : {}),
      };

      const { tabId, reusedExisting } = await this.ensureManagedFlowTabWithMeta(true);
      if (tabId === null) {
        await this.reportFlowEvent({
          type: 'flow.paused_needs_human',
          requestId: cmd.requestId,
          reason: 'AUTH_REQUIRED',
          detail: 'Could not open Google Flow browser tab.',
        });
        return;
      }

      // A browser restart can leave the managed Flow tab on the public home page even though
      // the project ledger still contains the last known project canvas route. Reopen that
      // trusted route before sending the shot command so the page adapter can find the composer.
      // The route is supplied by the local Flow ledger and is validated as a same-origin
      // `/project/...` path before navigation.
      const currentTab = await chrome.tabs.get(tabId).catch(() => null);
      const currentUrl = currentTab?.url || currentTab?.pendingUrl || '';
      const currentPath = (() => {
        try {
          return new URL(currentUrl).pathname;
        } catch {
          return '';
        }
      })();
      const routeSource =
        cmd.routeHint && /^\/project\/[^/]+(?:\/(?:chat|edit)(?:\/|$)|$)/i.test(cmd.routeHint)
          ? cmd.routeHint
          : /^\/project\/[^/]+\/(?:chat|edit)(?:\/|$)/i.test(currentPath)
            ? currentPath
            : null;
      if (routeSource) {
        // Always land on the project canvas first. Reusing an old `/chat/<id>` or `/edit/<id>` route
        // can retain stale image ingredients or stay trapped inside a media detail viewer, even when
        // the ledger did not record a routeHint.
        const projectCanvasPath = routeSource
          .split(/[?#]/, 1)[0]!
          .replace(/\/(?:chat|edit)(?:\/.*)?$/i, '')
          .replace(/\/$/, '');
        if (currentPath !== projectCanvasPath) {
          const routeUrl = new URL(projectCanvasPath, 'https://flow.google.com/').href;
          await chrome.tabs
            .update(tabId, { url: routeUrl, autoDiscardable: false })
            .catch(() => undefined);
          await this.waitForTabComplete(tabId, 20_000).catch(() => undefined);
        }
      }

      if (!cmd.dryRun && cmd.targetRelPaths.length > 0) {
        this.downloadRouter.registerExpectationSlot({
          requestId: cmd.requestId,
          projectId: cmd.projectId,
          shotId: cmd.shotId,
          stage: cmd.stage,
          managedFlowTabId: tabId,
          targetRelPaths: cmd.targetRelPaths,
        });
      }

      try {
        type ExecShotResp = {
          ok: boolean;
          status?: 'submitted_and_triggered' | 'dry_run_ok' | 'paused_needs_human';
          discoveredAssetIds?: string[];
          error?: string;
        };
        let res: ExecShotResp;
        try {
          res = await this.sendFlowTabCommand<ExecShotResp>(tabId, cmd, {
            retryOnlyOnNotReady: true,
            maxAttempts: reusedExisting ? 2 : 4,
          });
        } catch (firstErr) {
          // Only auto-reload when NO content script was attached (zero message received, zero credit risk).
          // Never reload/retry mid-flight "message port closed" errors.
          const currentTab = await chrome.tabs.get(tabId).catch(() => null);
          if (
            isContentScriptNotInjectedError(firstErr) &&
            isTrustedFlowTabUrl(currentTab?.url) &&
            typeof chrome.tabs?.reload === 'function'
          ) {
            await this.reloadFlowTabAndWait(tabId, 20_000);
            res = await this.sendFlowTabCommand<ExecShotResp>(tabId, cmd, {
              retryOnlyOnNotReady: true,
              maxAttempts: 4,
            });
          } else {
            throw firstErr;
          }
        }
        if (res?.discoveredAssetIds && res.discoveredAssetIds.length > 0) {
          this.downloadRouter.updateSlotDiscoveredAssetIds(cmd.requestId, res.discoveredAssetIds);
        }
        if (res?.status === 'paused_needs_human' || res?.status === 'dry_run_ok') {
          this.downloadRouter.clearSlot(cmd.requestId);
        } else if (!res?.ok) {
          this.downloadRouter.clearSlot(cmd.requestId);
          await this.reportFlowEvent({
            type: 'flow.paused_needs_human',
            requestId: cmd.requestId,
            reason: 'SELECTOR_BROKEN',
            detail: res?.error || `Flow content execution failed for shot ${cmd.shotId}`,
          });
        }
      } catch (err) {
        this.downloadRouter.clearSlot(cmd.requestId);
        await this.reportFlowEvent({
          type: 'flow.paused_needs_human',
          requestId: cmd.requestId,
          reason: 'SELECTOR_BROKEN',
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * Handles runtime messages emitted by `flow.content.ts` (events, SSRF-safe loopback fetch proxy, direct download fallback).
   * Returns `true` if handled asynchronously.
   */
  handleRuntimeMessage(
    rawMsg: unknown,
    sender: chrome.runtime.MessageSender,
    sendResponse: (resp: unknown) => void,
  ): boolean {
    if (!rawMsg || typeof rawMsg !== 'object') return false;
    const channel = (rawMsg as { channel?: unknown }).channel;

    // Only accept Flow content messages from our extension's own trusted Flow content scripts
    // (`https://flow.google.com/*` or legacy `https://labs.google/fx/*`).
    const senderUrl = sender.tab?.url ?? sender.url ?? '';
    const isTrustedFlowTab = sender.id === chrome.runtime?.id && isTrustedFlowTabUrl(senderUrl);

    if (channel === 'gcb:flow-event') {
      if (!isTrustedFlowTab) {
        sendResponse({ ok: false, error: 'Untrusted Flow event sender' });
        return false;
      }
      const msg = rawMsg as FlowContentEventMessage;
      const isPassiveInspect =
        msg.event.type === 'flow.inspect_result' && !msg.event.requestId;
      const isFromManagedTab =
        typeof sender.tab?.id === 'number' && sender.tab.id === this.managedFlowTabId;
      const hasExistingHealthBanner =
        (this.batchStatus.brokenAnchors?.length ?? 0) > 0 ||
        (this.batchStatus.degradedAnchors?.length ?? 0) > 0;
      if (isPassiveInspect && !isFromManagedTab && !hasExistingHealthBanner) {
        sendResponse({ ok: true, ignored: true });
        return false;
      }
      // Avoid double-reporting `flow.inspect_result` if `sendResponse` already carried it, unless requested
      void this.reportFlowEvent(msg.event).then(() => sendResponse({ ok: true }));
      return true;
    }

    if (channel === 'gcb:flow-slot-assets') {
      if (!isTrustedFlowTab) {
        sendResponse({ ok: false, error: 'Untrusted Flow slot-assets sender' });
        return false;
      }
      const msg = rawMsg as FlowSlotAssetsMessage;
      if (typeof msg.requestId === 'string' && Array.isArray(msg.assetIds)) {
        this.downloadRouter.updateSlotDiscoveredAssetIds(
          msg.requestId,
          msg.assetIds.map(String),
        );
      }
      sendResponse({ ok: true });
      return false;
    }

    if (channel === 'gcb:flow-fetch-loopback') {
      if (!isTrustedFlowTab) {
        sendResponse({ ok: false, error: 'Untrusted loopback asset sender' });
        return false;
      }
      const req = rawMsg as FlowLoopbackFetchRequestMessage;
      if (
        !Number.isInteger(req.port) ||
        req.port < 1024 ||
        req.port > 65535 ||
        typeof req.path !== 'string' ||
        !STRICT_LOOPBACK_ASSET_PATH_RE.test(req.path)
      ) {
        const bad: FlowLoopbackFetchResponseMessage = {
          ok: false,
          error: 'Rejected non-Flow loopback ticket URL',
        };
        sendResponse(bad);
        return false;
      }

      void fetch(`http://127.0.0.1:${req.port}${req.path}`, {
        method: 'GET',
        cache: 'no-store',
        headers: { 'X-GCB-Flow-Asset': '1' },
      })
        .then(async (resp) => {
          if (!resp.ok) {
            throw new Error(`Loopback asset server returned HTTP ${resp.status}`);
          }
          const buf = await resp.arrayBuffer();
          const okResp: FlowLoopbackFetchResponseMessage = {
            ok: true,
            mimeType: resp.headers.get('content-type') || 'image/png',
            base64Data: arrayBufferToBase64(buf),
          };
          sendResponse(okResp);
        })
        .catch((err) => {
          const failResp: FlowLoopbackFetchResponseMessage = {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
          sendResponse(failResp);
        });
      return true;
    }

    if (channel === 'gcb:flow-focus-window') {
      if (!isTrustedFlowTab) {
        sendResponse({ ok: false, error: 'Untrusted Flow focus sender' });
        return false;
      }
      const tabId = sender.tab?.id ?? this.managedFlowTabId;
      const windowId = sender.tab?.windowId ?? this.managedFlowWindowId;
      void (async () => {
        if (typeof tabId === 'number') {
          await chrome.tabs.update(tabId, { active: true }).catch(() => undefined);
        }
        if (typeof windowId === 'number' && chrome.windows?.update) {
          await chrome.windows
            .update(windowId, { focused: true, state: 'normal' })
            .catch(() => undefined);
        }
      })().then(() => sendResponse({ ok: true }));
      return true;
    }

    if (channel === 'gcb:flow-trusted-input') {
      if (!isTrustedFlowTab) {
        const bad: FlowTrustedInputResponseMessage = {
          ok: false,
          error: 'Untrusted Flow trusted-input sender',
        };
        sendResponse(bad);
        return false;
      }
      const req = rawMsg as FlowTrustedInputRequestMessage;
      const tabId = sender.tab?.id ?? this.managedFlowTabId;
      if (typeof tabId !== 'number') {
        const bad: FlowTrustedInputResponseMessage = {
          ok: false,
          error: 'Missing Flow tabId for trusted input',
        };
        sendResponse(bad);
        return false;
      }
      void this.dispatchTrustedInputViaDebugger(tabId, req)
        .then((resp) => sendResponse(resp))
        .catch((err) => {
          const fail: FlowTrustedInputResponseMessage = {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          };
          sendResponse(fail);
        });
      return true;
    }

    if (channel === 'gcb:flow-save-media-loopback') {
      if (!isTrustedFlowTab) {
        sendResponse({ ok: false, error: 'Untrusted loopback media save sender' });
        return false;
      }
      const req = rawMsg as FlowLoopbackSaveMediaRequestMessage;
      const ticket = req.ticket;
      if (
        !ticket ||
        !Number.isInteger(ticket.port) ||
        ticket.port < 1024 ||
        ticket.port > 65535 ||
        typeof ticket.path !== 'string' ||
        !STRICT_LOOPBACK_UPLOAD_PATH_RE.test(ticket.path)
      ) {
        const bad: FlowLoopbackSaveMediaResponseMessage = {
          ok: false,
          error: 'Rejected invalid Flow loopback upload ticket',
        };
        sendResponse(bad);
        return false;
      }
      if (!req.base64Data && (typeof req.mediaUrl !== 'string' || !isTrustedFlowMediaUrl(req.mediaUrl))) {
        const bad: FlowLoopbackSaveMediaResponseMessage = {
          ok: false,
          error: 'Rejected untrusted Flow media URL for loopback save',
        };
        sendResponse(bad);
        return false;
      }

      void (async () => {
        let bodyBytes: Uint8Array;
        let contentType = req.mimeType || (ticket.stage === 'video' ? 'video/mp4' : 'image/png');
        if (typeof req.base64Data === 'string' && req.base64Data.length > 0) {
          bodyBytes = base64ToUint8Array(req.base64Data);
        } else {
          const mediaUrl = req.mediaUrl!;
          const primaryCreds: RequestCredentials = isSameOriginCookieMediaUrl(mediaUrl)
            ? 'include'
            : 'omit';
          let mediaResp = await fetch(mediaUrl, {
            method: 'GET',
            credentials: primaryCreds,
            cache: 'no-store',
          }).catch(() => null);
          if (!mediaResp || !mediaResp.ok) {
            const altCreds: RequestCredentials = primaryCreds === 'include' ? 'omit' : 'include';
            mediaResp = await fetch(mediaUrl, {
              method: 'GET',
              credentials: altCreds,
              cache: 'no-store',
            });
          }
          if (!mediaResp.ok) {
            throw new Error(`Fetching Flow media failed with HTTP ${mediaResp.status}`);
          }
          const respCt = mediaResp.headers.get('content-type');
          if (respCt && respCt.trim()) {
            contentType = respCt.trim();
          }
          const buf = await mediaResp.arrayBuffer();
          bodyBytes = new Uint8Array(buf);
        }

        if (bodyBytes.byteLength === 0) {
          throw new Error('Fetched Flow media payload was empty (0 bytes)');
        }

        const lowerCt = contentType.trim().toLowerCase();
        if (
          ticket.stage === 'video' &&
          (lowerCt.startsWith('image/') ||
            lowerCt.startsWith('text/') ||
            lowerCt.includes('json') ||
            isImageMagicBytes(bodyBytes))
        ) {
          const wrongTypeResp: FlowLoopbackSaveMediaResponseMessage = {
            ok: false,
            wrongMediaType: true,
            error: `Rejected non-video payload (${contentType}) for stage=video loopback save`,
          };
          sendResponse(wrongTypeResp);
          return;
        }

        const putResp = await fetch(`http://127.0.0.1:${ticket.port}${ticket.path}`, {
          method: 'PUT',
          cache: 'no-store',
          headers: {
            'Content-Type': contentType,
            'X-GCB-Flow-Asset': '1',
          },
          body: bodyBytes.buffer as ArrayBuffer,
        });
        if (!putResp.ok) {
          if (putResp.status === 415) {
            const wrongTypeResp: FlowLoopbackSaveMediaResponseMessage = {
              ok: false,
              wrongMediaType: true,
              error: `Loopback upload server rejected wrong media type (HTTP 415)`,
            };
            sendResponse(wrongTypeResp);
            return;
          }
          throw new Error(`Loopback upload server returned HTTP ${putResp.status}`);
        }
        const putJson = (await putResp.json().catch(() => ({}))) as {
          savedRelPath?: string;
          bytes?: number;
        };
        const savedRelPath =
          typeof putJson.savedRelPath === 'string' && putJson.savedRelPath.trim()
            ? putJson.savedRelPath.trim()
            : ticket.savedRelPath;

        // Clear any download slot expectation for this shot variant and immediately notify Rust orchestrator!
        await this.reportFlowEvent({
          type: 'flow.asset_saved',
          requestId: req.requestId,
          shotId: req.shotId,
          variantIndex: ticket.variantIndex,
          savedRelPath,
          ...(req.inProjectAssetId ? { inProjectAssetId: req.inProjectAssetId } : {}),
        });
        const okResp: FlowLoopbackSaveMediaResponseMessage = {
          ok: true,
          savedRelPath,
          bytes: putJson.bytes ?? bodyBytes.byteLength,
        };
        sendResponse(okResp);
      })().catch((err) => {
        const failResp: FlowLoopbackSaveMediaResponseMessage = {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        };
        sendResponse(failResp);
      });
      return true;
    }

    if (channel === 'gcb:flow-direct-download') {
      if (!isTrustedFlowTab) {
        sendResponse({ ok: false, error: 'Untrusted direct download sender' });
        return false;
      }
      const url = (rawMsg as { url?: unknown }).url;
      if (typeof url !== 'string' || !isTrustedFlowMediaUrl(url)) {
        sendResponse({ ok: false, error: 'Rejected untrusted Flow media download URL' });
        return false;
      }
      const activeSlot = this.downloadRouter.getActiveSlotSnapshot();
      if (activeSlot?.stage === 'video' && isVideoThumbnailHostOrImageUrl(url)) {
        sendResponse({
          ok: false,
          error: 'Rejected image thumbnail URL during active stage=video download slot',
        });
        return false;
      }
      void chrome.downloads
        .download({ url, conflictAction: 'overwrite', saveAs: false })
        .then((downloadId) => sendResponse({ ok: true, downloadId }))
        .catch((err) =>
          sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }),
        );
      return true;
    }

    return false;
  }

  /**
   * Dispatches genuine browser-level `isTrusted: true` keyboard/mouse events via `chrome.debugger` (CDP `Input.*`)
   * so Google Flow's `event.isTrusted` gate and ProseMirror state sync succeed with zero manual clicking.
   * Detaches immediately in `finally` to minimize the Chrome debugging banner lifetime.
   */
  private async dispatchTrustedInputViaDebugger(
    tabId: number,
    req: FlowTrustedInputRequestMessage,
  ): Promise<FlowTrustedInputResponseMessage> {
    const action = req.action;
    if (
      action !== 'nudge_prompt' &&
      action !== 'click' &&
      action !== 'nudge_and_click' &&
      action !== 'replace_prompt_and_click'
    ) {
      return { ok: false, error: `Unsupported trusted input action: ${String(action)}` };
    }
    if (
      (action === 'click' || action === 'nudge_and_click' || action === 'replace_prompt_and_click') &&
      (typeof req.buttonX !== 'number' ||
        !Number.isFinite(req.buttonX) ||
        typeof req.buttonY !== 'number' ||
        !Number.isFinite(req.buttonY))
    ) {
      return { ok: false, error: 'Invalid button coordinates for trusted click' };
    }
    if (
      action === 'replace_prompt_and_click' &&
      (typeof req.promptText !== 'string' || req.promptText.trim().length === 0)
    ) {
      return { ok: false, error: 'Refusing to dispatch replace_prompt_and_click with empty promptText' };
    }
    const dbg = typeof chrome !== 'undefined' ? chrome.debugger : undefined;
    if (!dbg?.attach || !dbg?.sendCommand || !dbg?.detach) {
      return { ok: false, clickNotDispatched: true, error: 'chrome.debugger API unavailable in current extension context' };
    }

    const runTask = async (): Promise<FlowTrustedInputResponseMessage> => {
      const target: chrome.debugger.Debuggee = { tabId };
      const sleepMs = (ms: number): Promise<void> =>
        new Promise((resolve) => setTimeout(resolve, ms));
      const dispatchMouseClick = async (x: number, y: number): Promise<void> => {
        const cx = Math.round(x);
        const cy = Math.round(y);
        await dbg.sendCommand(target, 'Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x: cx,
          y: cy,
          button: 'none',
          pointerType: 'mouse',
        });
        await dbg.sendCommand(target, 'Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: cx,
          y: cy,
          button: 'left',
          buttons: 1,
          clickCount: 1,
          pointerType: 'mouse',
        });
        await sleepMs(25);
        await dbg.sendCommand(target, 'Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: cx,
          y: cy,
          button: 'left',
          buttons: 0,
          clickCount: 1,
          pointerType: 'mouse',
        });
      };

      // Ensure Flow tab is active and its window is not minimized so Chromium's compositor
      // delivers CDP mouse/keyboard events cleanly even when Flow runs in a compact background window.
      if (typeof chrome !== 'undefined' && chrome.tabs?.get) {
        const tabInfo = await chrome.tabs.get(tabId).catch(() => null);
        if (tabInfo && typeof tabInfo.windowId === 'number' && chrome.windows?.get) {
          const win = await chrome.windows.get(tabInfo.windowId).catch(() => null);
          if (win?.state === 'minimized' && chrome.windows?.update) {
            await chrome.windows
              .update(tabInfo.windowId, { state: 'normal' })
              .catch(() => undefined);
          }
        }
        if (tabInfo && tabInfo.active === false && chrome.tabs?.update) {
          await chrome.tabs.update(tabId, { active: true }).catch(() => undefined);
        }
      }

      const waitForViewportReflowSettle = async (): Promise<void> => {
        const readHeight = async (): Promise<number | null> => {
          const evalRes = (await Promise.resolve(
            dbg.sendCommand(target, 'Runtime.evaluate', {
              expression: 'window.innerHeight',
              returnByValue: true,
            }),
          ).catch(() => null)) as { result?: { value?: unknown } } | null;
          const h = evalRes?.result?.value;
          return typeof h === 'number' && Number.isFinite(h) ? h : null;
        };
        const initialH = await readHeight();
        if (initialH === null) return;
        // Chrome's "started debugging this browser" infobar can take 100-220ms to appear and shift
        // fixed bottom toolbars up by ~56px. Require longer stability before concluding no reflow
        // will happen; once a height change is observed, exit promptly after 2 identical reads.
        let prevH = initialH;
        let observedChange = false;
        let stableReads = 0;
        const deadline = Date.now() + 560;
        while (Date.now() < deadline) {
          await sleepMs(45);
          const nextH = await readHeight();
          if (nextH === null) return;
          if (nextH === prevH) {
            stableReads += 1;
            if ((observedChange && stableReads >= 2) || (!observedChange && stableReads >= 5)) {
              return;
            }
          } else {
            observedChange = true;
            prevH = nextH;
            stableReads = 0;
          }
        }
      };

      const resolveMarkedPoint = async (
        marker: string | undefined,
        fallbackX: number | undefined,
        fallbackY: number | undefined,
      ): Promise<{ x: number; y: number } | null> => {
        if (typeof marker === 'string' && marker.trim().length > 0) {
          const evalRes = (await Promise.resolve(
            dbg.sendCommand(target, 'Runtime.evaluate', {
              expression: `(() => {
                const token = ${JSON.stringify(marker.trim())};
                const el = document.querySelector('[data-gcb-trusted-target=' + JSON.stringify(token) + ']');
                if (!el || !el.isConnected) return null;
                if (typeof el.scrollIntoView === 'function') {
                  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
                }
                const r = el.getBoundingClientRect();
                if (!r || r.width <= 0 || r.height <= 0) return null;
                return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
              })()`,
              returnByValue: true,
            }),
          ).catch(() => null)) as { result?: { value?: { x?: unknown; y?: unknown } | null } } | null;
          const pt = evalRes?.result?.value;
          if (
            pt &&
            typeof pt.x === 'number' &&
            Number.isFinite(pt.x) &&
            typeof pt.y === 'number' &&
            Number.isFinite(pt.y)
          ) {
            return { x: pt.x, y: pt.y };
          }
        }
        if (
          typeof fallbackX === 'number' &&
          Number.isFinite(fallbackX) &&
          typeof fallbackY === 'number' &&
          Number.isFinite(fallbackY)
        ) {
          return { x: fallbackX, y: fallbackY };
        }
        return null;
      };

      let attached = false;
      let startedGenerateClick = false;
      try {
        await dbg.attach(target, '1.3');
        attached = true;
        await Promise.resolve(dbg.sendCommand(target, 'Page.bringToFront')).catch(() => undefined);
        await waitForViewportReflowSettle();

        if (action === 'nudge_prompt' || action === 'nudge_and_click') {
          const promptPt = await resolveMarkedPoint(req.promptMarker, req.promptX, req.promptY);
          if (promptPt) {
            await dispatchMouseClick(promptPt.x, promptPt.y);
            await sleepMs(25);
          }
          await dbg.sendCommand(target, 'Input.dispatchKeyEvent', {
            type: 'keyDown',
            key: ' ',
            code: 'Space',
            text: ' ',
            unmodifiedText: ' ',
            windowsVirtualKeyCode: 32,
            nativeVirtualKeyCode: 32,
          });
          await dbg.sendCommand(target, 'Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: ' ',
            code: 'Space',
            windowsVirtualKeyCode: 32,
            nativeVirtualKeyCode: 32,
          });
          await sleepMs(35);
          await dbg.sendCommand(target, 'Input.dispatchKeyEvent', {
            type: 'keyDown',
            key: 'Backspace',
            code: 'Backspace',
            windowsVirtualKeyCode: 8,
            nativeVirtualKeyCode: 8,
          });
          await dbg.sendCommand(target, 'Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: 'Backspace',
            code: 'Backspace',
            windowsVirtualKeyCode: 8,
            nativeVirtualKeyCode: 8,
          });
          await sleepMs(60);
        } else if (action === 'replace_prompt_and_click') {
          const promptPt = await resolveMarkedPoint(req.promptMarker, req.promptX, req.promptY);
          if (promptPt) {
            await dispatchMouseClick(promptPt.x, promptPt.y);
            await sleepMs(30);
          }
          await dbg.sendCommand(target, 'Input.dispatchKeyEvent', {
            type: 'keyDown',
            key: 'a',
            code: 'KeyA',
            modifiers: 2,
            windowsVirtualKeyCode: 65,
            nativeVirtualKeyCode: 65,
            commands: ['selectAll'],
          });
          await dbg.sendCommand(target, 'Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: 'a',
            code: 'KeyA',
            modifiers: 2,
            windowsVirtualKeyCode: 65,
            nativeVirtualKeyCode: 65,
          });
          await sleepMs(25);
          await dbg.sendCommand(target, 'Input.dispatchKeyEvent', {
            type: 'keyDown',
            key: 'Backspace',
            code: 'Backspace',
            windowsVirtualKeyCode: 8,
            nativeVirtualKeyCode: 8,
          });
          await dbg.sendCommand(target, 'Input.dispatchKeyEvent', {
            type: 'keyUp',
            key: 'Backspace',
            code: 'Backspace',
            windowsVirtualKeyCode: 8,
            nativeVirtualKeyCode: 8,
          });
          await sleepMs(30);
          await dbg.sendCommand(target, 'Input.insertText', {
            text: req.promptText!,
          });
          await sleepMs(120);
        }

        if (
          action === 'click' ||
          action === 'nudge_and_click' ||
          action === 'replace_prompt_and_click'
        ) {
          const markerToken =
            typeof req.buttonMarker === 'string' && req.buttonMarker.trim().length > 0
              ? req.buttonMarker.trim()
              : undefined;
          const probeKey = markerToken
            ? `__gcbTrustedClickProbe_${markerToken.replace(/[^a-zA-Z0-9_]/g, '_')}`
            : undefined;

          interface ClickProbeState {
            armed?: boolean;
            clicked?: boolean;
            trusted?: boolean;
            mousedown?: boolean;
            mouseup?: boolean;
          }

          const armClickProbe = async (): Promise<boolean> => {
            if (!markerToken || !probeKey) return false;
            const evalRes = (await Promise.resolve(
              dbg.sendCommand(target, 'Runtime.evaluate', {
                expression: `(() => {
                  const token = ${JSON.stringify(markerToken)};
                  const key = ${JSON.stringify(probeKey)};
                  const prev = window[key];
                  if (prev && typeof prev.cleanup === 'function') prev.cleanup();
                  const el = document.querySelector('[data-gcb-trusted-target=' + JSON.stringify(token) + ']');
                  if (!el || !el.isConnected) return { armed: false };
                  const state = { armed: true, clicked: false, trusted: false, mousedown: false, mouseup: false };
                  const onDown = () => { state.mousedown = true; };
                  const onUp = () => { state.mouseup = true; };
                  const onClick = (ev) => { state.clicked = true; if (ev && ev.isTrusted) state.trusted = true; };
                  el.addEventListener('mousedown', onDown, true);
                  el.addEventListener('mouseup', onUp, true);
                  el.addEventListener('click', onClick, true);
                  window[key] = {
                    state,
                    cleanup: () => {
                      el.removeEventListener('mousedown', onDown, true);
                      el.removeEventListener('mouseup', onUp, true);
                      el.removeEventListener('click', onClick, true);
                      delete window[key];
                    },
                  };
                  return { armed: true };
                })()`,
                returnByValue: true,
              }),
            ).catch(() => null)) as { result?: { value?: ClickProbeState | null } } | null;
            return Boolean(evalRes?.result?.value?.armed);
          };

          const readClickProbe = async (): Promise<ClickProbeState | null> => {
            if (!probeKey) return null;
            const evalRes = (await Promise.resolve(
              dbg.sendCommand(target, 'Runtime.evaluate', {
                expression: `(() => {
                  const entry = window[${JSON.stringify(probeKey)}];
                  return entry && entry.state ? entry.state : null;
                })()`,
                returnByValue: true,
              }),
            ).catch(() => null)) as { result?: { value?: ClickProbeState | null } } | null;
            const val = evalRes?.result?.value;
            return val && typeof val === 'object' ? val : null;
          };

          const cleanupClickProbe = async (): Promise<void> => {
            if (!probeKey) return;
            await Promise.resolve(
              dbg.sendCommand(target, 'Runtime.evaluate', {
                expression: `(() => {
                  const key = ${JSON.stringify(probeKey)};
                  const entry = window[key];
                  if (entry && typeof entry.cleanup === 'function') entry.cleanup();
                  else delete window[key];
                })()`,
                returnByValue: true,
              }),
            ).catch(() => undefined);
          };

          try {
            const maxAttempts = 2;
            for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
              if (attempt > 0) {
                await sleepMs(120);
                await waitForViewportReflowSettle();
              }
              const buttonPt = await resolveMarkedPoint(markerToken, req.buttonX, req.buttonY);
              if (!buttonPt) {
                return {
                  ok: false,
                  ...(!startedGenerateClick ? { clickNotDispatched: true as const } : {}),
                  error: 'Target button coordinates became unavailable after debugger attach',
                };
              }
              const probeArmed = await armClickProbe();
              if (!probeArmed) {
                startedGenerateClick = true;
              }
              await dispatchMouseClick(buttonPt.x, buttonPt.y);
              if (!probeArmed) {
                return { ok: true, action };
              }
              await sleepMs(25);
              const probe = await readClickProbe();
              if (!probe || probe.clicked) {
                startedGenerateClick = true;
                return { ok: true, action };
              }
              // Button did NOT receive a click event (e.g., Chrome debugging infobar shifted the
              // viewport between mousedown and mouseup). Retry once after reflow settles.
              if (attempt + 1 >= maxAttempts) {
                return {
                  ok: false,
                  clickNotDispatched: true,
                  error: `Target button did not receive trusted click event after ${maxAttempts} attempts (mousedown=${Boolean(probe.mousedown)}, mouseup=${Boolean(probe.mouseup)})`,
                };
              }
            }
          } finally {
            await cleanupClickProbe();
          }
        }
        return { ok: true, action };
      } catch (err) {
        return {
          ok: false,
          ...(!startedGenerateClick ? { clickNotDispatched: true as const } : {}),
          error: err instanceof Error ? err.message : String(err),
        };
      } finally {
        if (attached) {
          await Promise.resolve(dbg.detach(target)).catch(() => undefined);
        }
      }
    };

    return serializeTabDebuggerTask(tabId, runTask);
  }
}
