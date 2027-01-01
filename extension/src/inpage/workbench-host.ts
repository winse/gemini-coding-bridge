import { InPageWorkbenchMode } from '../runtime-messages';
import { isNewConversationKey } from '../storage/conversation-model';
import {
  CONVERSATION_WORKBENCH_MODES_STORAGE_KEY,
  conversationWorkbenchModeKey,
  ConversationWorkbenchModeStore,
  isValidOpenWorkbenchMode,
  isValidWorkbenchMode,
  parseConversationWorkbenchModeStore,
  PersistedConversationWorkbenchMode,
  setConversationWorkbenchMode,
} from '../storage/conversation-workbench-mode';
import {
  normalizeWorkbenchModeScope,
  PREFERENCES_STORAGE_KEY,
  WebModelPlatform,
  WorkbenchModeScope,
} from '../storage/preferences';
import { isExtensionContextValid } from './extension-context';
import {
  GCB_HOST_FOCUS_CHANNEL,
  GCB_HOST_SEND_STATE_MESSAGE_TYPE,
  GCB_RESTORE_FOCUS_MESSAGE_TYPE,
  GCB_SET_WORKBENCH_MODE_MESSAGE_TYPE,
  GCB_WORKBENCH_READY_MESSAGE_TYPE,
  getHostFocusGuard,
} from './focus-guard';

export const INPAGE_WORKBENCH_HOST_ID = 'gcb-inpage-workbench-host';

export const INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY = 'gcb_inpage_workbench_layout_v1';
const STORAGE_KEY_LAYOUT = INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY;
const SESSION_KEY_REOPEN_MODE = 'gcb_inpage_reopen_mode_v1';
const REOPEN_TTL_MS = 20_000;
const MIN_SPLIT_WIDTH_PX = 420;
const MIN_HOST_PAGE_WIDTH_PX = 320;
const DEFAULT_SPLIT_RATIO = 0.58;

interface PersistedLayout {
  mode?: InPageWorkbenchMode;
  lastOpenMode?: 'full' | 'split';
  splitWidthPx?: number;
  launcherTopPercent?: number;
}

export type InPageConversationAutoOpenState = 'allowed' | 'pending' | 'external';

export interface InPageWorkbenchHostOptions {
  platform: WebModelPlatform;
  doc?: Document;
  win?: Window;
  resolveIframeUrl?: () => string;
  /** Whether the current host page is a supported chat page with a usable composer (default: true). */
  initialPageSupported?: boolean;
  /**
   * Initial auto-open gate for the current conversation (default: `'allowed'`).
   * Pass `'pending'` on non-new or already-started routes so persisted `full`/`split`
   * layout waits for the background ownership check instead of flashing over external chats.
   */
  initialConversationAutoOpen?: InPageConversationAutoOpenState;
  /** Optional initial conversation key paired with `initialConversationAutoOpen`. */
  initialConversationKey?: string | null;
  /** Initial workbench state persistence scope (`'per_conversation'` default, or `'shared'`). */
  initialModeScope?: WorkbenchModeScope;
  /**
   * Whether the host should attach its own `chrome.storage.onChanged` listener (default: `true`).
   * Content scripts that already manage a single storage listener may pass `false` and forward
   * events via `handleStorageChanged(changes, area)`.
   */
  attachStorageListener?: boolean;
  /** Optional callback invoked whenever the in-page workbench mode changes. */
  onModeChange?: (mode: InPageWorkbenchMode) => void;
  /** Optional callback invoked if the host detects that the extension context was invalidated. */
  onContextInvalidated?: () => void;
  /** Override trusted-event detection (defaults to `event.isTrusted`; useful in unit tests). */
  isTrustedEvent?: (event: Event) => boolean;
}

export interface InPageWorkbenchHostHandle {
  getMode(): InPageWorkbenchMode;
  setMode(
    mode: InPageWorkbenchMode | 'toggle' | 'open',
    opts?: { persist?: boolean },
  ): InPageWorkbenchMode;
  getModeScope(): WorkbenchModeScope;
  setModeScope(scope: WorkbenchModeScope): void;
  handleStorageChanged(changes: Record<string, chrome.storage.StorageChange>, area: string): void;
  isPageSupported(): boolean;
  setPageSupported(supported: boolean): void;
  getConversationAutoOpenState(): InPageConversationAutoOpenState;
  setConversationAutoOpenState(
    state: InPageConversationAutoOpenState,
    opts?: { conversationKey?: string; allowAutoRestore?: boolean },
  ): void;
  hasWorkbenchFocus(): boolean;
  restoreWorkbenchFocus(reason?: string): boolean;
  setHostSending(sending: boolean): void;
  isInsideHost(node: EventTarget | null): boolean;
  scheduleReopenAfterReload(targetConversationKey?: string | null): void;
  setLauncherSuppressed(suppressed: boolean): void;
  setStatusDot(kind: 'idle' | 'busy' | 'warn'): void;
  handleContextInvalidated(): void;
  dispose(): void;
}

const HOST_SHADOW_CSS = `
:host {
  all: initial;
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif;
}

.gcb-launcher {
  position: fixed;
  right: 0;
  top: 46%;
  transform: translateY(-50%);
  z-index: 2147482998;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-height: 40px;
  padding: 11px 15px 11px 16px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-right: none;
  border-radius: 12px 0 0 12px;
  background: rgba(24, 24, 27, 0.92);
  color: #f4f4f5;
  font-size: 13.5px;
  font-weight: 600;
  letter-spacing: -0.01em;
  line-height: 1;
  cursor: pointer;
  box-shadow: -4px 4px 18px rgba(0, 0, 0, 0.28);
  backdrop-filter: blur(10px);
  user-select: none;
  touch-action: none;
  transition: padding-right 100ms ease, background 80ms ease, transform 60ms ease, opacity 120ms ease;
}

.gcb-launcher:hover {
  padding-right: 20px;
  background: rgba(24, 24, 27, 0.98);
}

.gcb-launcher:active {
  transform: translateY(-50%) scale(0.97);
}

.gcb-launcher[hidden] {
  display: none !important;
}

.gcb-launcher-dot {
  width: 8px;
  height: 8px;
  border-radius: 999px;
  background: #22c55e;
  box-shadow: 0 0 0 2px rgba(34, 197, 94, 0.22);
  flex-shrink: 0;
}

.gcb-launcher-dot.busy {
  background: #3b82f6;
  box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.3);
}

.gcb-launcher-dot.warn {
  background: #f59e0b;
  box-shadow: 0 0 0 2px rgba(245, 158, 11, 0.3);
}

.gcb-launcher-label {
  white-space: nowrap;
}

.gcb-overlay {
  position: fixed;
  z-index: 2147483000;
  background: #ffffff;
  display: none;
  flex-direction: row;
  overflow: hidden;
  box-sizing: border-box;
}

.gcb-overlay[data-mode="full"] {
  display: flex;
  inset: 0;
  width: 100vw;
  height: 100vh;
}

.gcb-overlay[data-mode="split"] {
  display: flex;
  top: 0;
  right: 0;
  bottom: 0;
  height: 100vh;
  overflow: visible;
  border-left: 1px solid #d4d7dc;
  box-shadow: -1px 0 0 rgba(15, 23, 42, 0.06);
}

.gcb-resize-handle {
  position: absolute;
  left: -4px;
  top: 0;
  bottom: 0;
  width: 8px;
  cursor: col-resize;
  z-index: 3;
  display: none;
  touch-action: none;
  background: transparent;
  outline: none;
}

.gcb-overlay[data-mode="split"] .gcb-resize-handle {
  display: block;
}

.gcb-resize-handle::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 50%;
  width: 2px;
  transform: translateX(-50%);
  background: transparent;
  transition: background 0.14s ease, width 0.14s ease;
  pointer-events: none;
}

.gcb-resize-handle:hover::after,
.gcb-resize-handle:focus-visible::after {
  background: rgba(37, 99, 235, 0.42);
}

.gcb-resize-handle.dragging::after {
  width: 3px;
  background: #2563eb;
}

.gcb-drag-shield {
  position: absolute;
  inset: 0;
  z-index: 2;
  display: none;
  cursor: col-resize;
}

.gcb-drag-shield.active {
  display: block;
}

.gcb-frame {
  width: 100%;
  height: 100%;
  border: none;
  display: block;
  background: #ffffff;
}

.gcb-reload-toast {
  position: fixed;
  right: 16px;
  bottom: 20px;
  z-index: 2147483001;
  background: #18181b;
  color: #fafafa;
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-radius: 10px;
  padding: 10px 14px;
  font-size: 13.5px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.28);
}

.gcb-reload-toast[hidden] {
  display: none !important;
}
`;

function clampSplitWidth(rawPx: number, viewportWidth: number): number {
  const maxAllowed = Math.max(MIN_SPLIT_WIDTH_PX, viewportWidth - MIN_HOST_PAGE_WIDTH_PX);
  return Math.max(MIN_SPLIT_WIDTH_PX, Math.min(maxAllowed, Math.round(rawPx)));
}

/**
 * Mounts an isolated Shadow DOM + `chrome-extension://` iframe workbench container
 * directly inside the active Gemini Web or Google AI Studio tab.
 *
 * Security & DOM safety guarantees:
 * - Zero `innerHTML` (pure `createElement` + `textContent`, Trusted Types compliant).
 * - Extension iframe keeps strict `chrome-extension://<id>/` origin isolation so host page
 *   scripts cannot inspect or invoke privileged `gcb:ui-action` commands.
 * - Marked with `data-gcb-ui="true"` so DOM adapters ignore all overlay nodes and mutations.
 * - Keeps the underlying Gemini / AI Studio tab in the foreground (prevents background throttling)
 *   and passes exact `sender.tab.id` to Background for deterministic same-tab binding.
 */
export function mountInPageWorkbenchHost(
  options: InPageWorkbenchHostOptions,
): InPageWorkbenchHostHandle {
  const doc = options.doc ?? document;
  const win = options.win ?? window;

  const existing = doc.getElementById(INPAGE_WORKBENCH_HOST_ID);
  if (existing) {
    existing.remove();
  }

  const hostEl = doc.createElement('div');
  hostEl.id = INPAGE_WORKBENCH_HOST_ID;
  hostEl.setAttribute('data-gcb-ui', 'true');
  const shadow = hostEl.attachShadow({ mode: 'open' });

  const styleEl = doc.createElement('style');
  styleEl.textContent = HOST_SHADOW_CSS;
  shadow.appendChild(styleEl);

  const launcherBtn = doc.createElement('button');
  launcherBtn.type = 'button';
  launcherBtn.className = 'gcb-launcher';
  launcherBtn.dataset.testid = 'gcb-inpage-launcher';
  launcherBtn.title = '打开页内主工作台（Alt+Shift+F，可上下拖动）';

  const statusDot = doc.createElement('span');
  statusDot.className = 'gcb-launcher-dot';
  const launcherLabel = doc.createElement('span');
  launcherLabel.className = 'gcb-launcher-label';
  launcherLabel.textContent = 'GCB';
  launcherBtn.append(statusDot, launcherLabel);

  const overlay = doc.createElement('div');
  overlay.className = 'gcb-overlay';
  overlay.dataset.mode = 'hidden';
  overlay.dataset.testid = 'gcb-inpage-overlay';

  const resizeHandle = doc.createElement('div');
  resizeHandle.className = 'gcb-resize-handle';
  resizeHandle.dataset.testid = 'gcb-inpage-resize';
  resizeHandle.setAttribute('role', 'separator');
  resizeHandle.setAttribute('aria-orientation', 'vertical');
  resizeHandle.setAttribute('aria-label', '调整工作台分屏宽度');
  resizeHandle.tabIndex = 0;
  resizeHandle.title = '拖动调整工作台分屏宽度（双击重置）';

  const dragShield = doc.createElement('div');
  dragShield.className = 'gcb-drag-shield';

  const reloadToast = doc.createElement('div');
  reloadToast.className = 'gcb-reload-toast';
  reloadToast.hidden = true;

  overlay.append(resizeHandle, dragShield);
  shadow.append(launcherBtn, overlay, reloadToast);
  (doc.documentElement ?? doc.body).appendChild(hostEl);

  let mode: InPageWorkbenchMode = 'hidden';
  let lastOpenMode: 'full' | 'split' = 'full';
  let globalLastOpenMode: 'full' | 'split' = 'full';
  let splitWidthPx = clampSplitWidth(
    (win.innerWidth || 1280) * DEFAULT_SPLIT_RATIO,
    win.innerWidth || 1280,
  );
  let launcherTopPercent = 46;
  let launcherSuppressed = false;
  let pageSupported = options.initialPageSupported !== false;
  let conversationAutoOpen: InPageConversationAutoOpenState =
    options.initialConversationAutoOpen ?? 'allowed';
  let currentConversationKey: string | null = options.initialConversationKey ?? null;
  let lastResolvedConversationKey: string | null =
    conversationAutoOpen === 'pending' ? null : currentConversationKey;
  let modeScope: WorkbenchModeScope = normalizeWorkbenchModeScope(options.initialModeScope);
  let modeScopeExplicitlySet = options.initialModeScope !== undefined;
  let conversationModes: ConversationWorkbenchModeStore = {};
  const localConvWriteMs = new Map<string, number>();
  let manualOverrideConversationKey: string | null = null;
  let pendingManualMode: {
    conversationKey: string;
    mode: InPageWorkbenchMode;
    lastOpenMode: 'full' | 'split';
  } | null = null;
  let savedPersistedMode: InPageWorkbenchMode | null = null;
  let modeBeforeUnsupported: InPageWorkbenchMode | null = null;
  let modeBeforeExternal: 'full' | 'split' | null = null;
  let hasLocalModeMutation = false;
  let restoredFromSessionReopen = false;
  let pendingReopenToken: { mode: 'full' | 'split'; targetConversationKey?: string | null } | null =
    null;
  let contextInvalidated = false;
  let disposed = false;
  let iframeEl: HTMLIFrameElement | null = null;
  let iframeReady = false;
  let userInteractedWithHostSinceOpen = false;
  let preReadyListenersAttached = false;
  let openFocusTimer: ReturnType<typeof setTimeout> | null = null;
  let initGuardTimer: ReturnType<typeof setTimeout> | null = null;
  let initGuardActive = false;
  let initGuardBounceCount = 0;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  const INIT_FOCUS_GUARD_MS = 3000;
  const INIT_FOCUS_MAX_BOUNCE = 6;

  const isHostInteractive = (): boolean => !launcherSuppressed && pageSupported;

  function getConversationRecord(
    convKey: string | null = currentConversationKey,
  ): PersistedConversationWorkbenchMode | undefined {
    if (modeScope !== 'per_conversation') return undefined;
    if (isNewConversationKey(convKey)) return undefined;
    return conversationModes[conversationWorkbenchModeKey(options.platform, convKey!)];
  }

  function getEffectiveLastOpenMode(
    convKey: string | null = currentConversationKey,
  ): 'full' | 'split' {
    const rec = getConversationRecord(convKey);
    if (rec && isValidOpenWorkbenchMode(rec.lastOpenMode)) {
      return rec.lastOpenMode;
    }
    if (rec && isValidOpenWorkbenchMode(rec.mode)) {
      return rec.mode;
    }
    return globalLastOpenMode;
  }

  function resolveInitialOrFallbackAutoOpenMode(): InPageWorkbenchMode | null {
    const rec = getConversationRecord(currentConversationKey);
    if (rec) return rec.mode;
    return savedPersistedMode;
  }

  const canAutoOpenFromPersistedLayout = (): boolean => {
    if (
      !isHostInteractive() ||
      conversationAutoOpen !== 'allowed' ||
      hasLocalModeMutation ||
      restoredFromSessionReopen
    ) {
      return false;
    }
    const target = resolveInitialOrFallbackAutoOpenMode();
    return target === 'full' || target === 'split';
  };
  launcherBtn.hidden = !isHostInteractive();

  // Save original inline styles on <html> so restoring split layout leaves the host page clean.
  let savedHtmlStyles: {
    width: string;
    maxWidth: string;
    overflowX: string;
  } | null = null;

  function showReloadToast(text: string): void {
    reloadToast.textContent = text;
    reloadToast.hidden = false;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      reloadToast.hidden = true;
    }, 5000);
  }

  function notifyContextInvalidated(): void {
    if (contextInvalidated) return;
    contextInvalidated = true;
    try {
      options.onContextInvalidated?.();
    } catch {
      // Ignore observer callback errors
    }
  }

  function persistGlobalLayout(opts: { includeMode?: boolean } = {}): void {
    if (contextInvalidated || !isHostInteractive()) return;
    const includeMode = opts.includeMode !== false;
    if (includeMode) {
      savedPersistedMode = mode;
      if (isValidOpenWorkbenchMode(mode)) {
        globalLastOpenMode = mode;
      }
    }
    try {
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        const modeToSave = includeMode ? mode : savedPersistedMode;
        const payload: PersistedLayout = {
          ...(modeToSave ? { mode: modeToSave } : {}),
          lastOpenMode: globalLastOpenMode,
          splitWidthPx,
          launcherTopPercent,
        };
        void Promise.resolve(chrome.storage.local.set({ [STORAGE_KEY_LAYOUT]: payload })).catch(
          () => undefined,
        );
      }
    } catch {
      // Extension context may be invalidated after reload
    }
  }

  function persistConversationModeEntry(
    convKey: string | null,
    nextMode: InPageWorkbenchMode,
    nextLastOpen: 'full' | 'split',
    opts?: { onlyIfAbsent?: boolean; preloadedFreshStore?: boolean },
  ): void {
    if (
      contextInvalidated ||
      !isHostInteractive() ||
      modeScope !== 'per_conversation' ||
      conversationAutoOpen !== 'allowed' ||
      isNewConversationKey(convKey)
    ) {
      return;
    }
    const key = conversationWorkbenchModeKey(options.platform, convKey!);
    if (opts?.onlyIfAbsent && conversationModes[key]) return;
    const updatedAtMs = Date.now();
    const entry: PersistedConversationWorkbenchMode = {
      mode: nextMode,
      lastOpenMode: nextLastOpen,
      updatedAtMs,
    };
    conversationModes[key] = entry;
    localConvWriteMs.set(key, updatedAtMs);
    if (opts?.preloadedFreshStore) {
      try {
        if (typeof chrome !== 'undefined' && chrome.storage?.local) {
          void Promise.resolve(
            chrome.storage.local.set({
              [CONVERSATION_WORKBENCH_MODES_STORAGE_KEY]: { ...conversationModes },
            }),
          ).catch(() => undefined);
          return;
        }
      } catch {
        // Fallback to module writer below
      }
    }
    void setConversationWorkbenchMode(
      options.platform,
      convKey,
      { mode: nextMode, lastOpenMode: nextLastOpen, updatedAtMs },
      { onlyIfAbsent: opts?.onlyIfAbsent },
    ).catch(() => undefined);
  }

  function persistLayout(): void {
    persistGlobalLayout({ includeMode: true });
    if (modeScope === 'per_conversation' && !isNewConversationKey(currentConversationKey)) {
      persistConversationModeEntry(
        currentConversationKey,
        mode,
        isValidOpenWorkbenchMode(mode) ? mode : getEffectiveLastOpenMode(currentConversationKey),
      );
    }
  }

  function reconcileLoadedStorageState(): void {
    if (disposed || contextInvalidated) return;
    if (isHostInteractive() && conversationAutoOpen === 'allowed' && !hasLocalModeMutation) {
      const rec = getConversationRecord(currentConversationKey);
      if (rec) {
        lastOpenMode = getEffectiveLastOpenMode(currentConversationKey);
        if (rec.mode !== mode) {
          applyMode(rec.mode, { persist: false });
        } else if (mode === 'split') {
          applyHostPageSplitShift(splitWidthPx);
          overlay.style.width = `${splitWidthPx}px`;
        }
        return;
      }

      if (restoredFromSessionReopen) {
        if (mode === 'split') {
          applyHostPageSplitShift(splitWidthPx);
          overlay.style.width = `${splitWidthPx}px`;
        }
        persistConversationModeEntry(
          currentConversationKey,
          mode,
          getEffectiveLastOpenMode(currentConversationKey),
          { onlyIfAbsent: true, preloadedFreshStore: true },
        );
        return;
      }

      if (savedPersistedMode !== null) {
        const baselineLastOpen = isValidOpenWorkbenchMode(savedPersistedMode)
          ? savedPersistedMode
          : globalLastOpenMode;
        persistConversationModeEntry(
          currentConversationKey,
          savedPersistedMode,
          baselineLastOpen,
          { onlyIfAbsent: true, preloadedFreshStore: true },
        );
        if (
          (savedPersistedMode === 'full' || savedPersistedMode === 'split') &&
          savedPersistedMode !== mode
        ) {
          applyMode(savedPersistedMode, { persist: false });
          return;
        }
      }
    }

    if (mode === 'split') {
      applyHostPageSplitShift(splitWidthPx);
      overlay.style.width = `${splitWidthPx}px`;
    }
  }

  function loadPersistedLayout(): void {
    try {
      if (typeof chrome !== 'undefined' && chrome.storage?.local) {
        let prefsDone = false;
        let convModesDone = false;
        let layoutDone = false;
        const maybeReconcile = () => {
          if (prefsDone && convModesDone && layoutDone) {
            reconcileLoadedStorageState();
          }
        };

        // Fire all three single-key reads directly (no intermediate wrapper `.then`) so
        // prefs + per-conversation modes + global layout resolve in 2 microtasks in FIFO order.
        void Promise.resolve(chrome.storage.local.get(PREFERENCES_STORAGE_KEY)).then(
          (prefsData) => {
            if (disposed || contextInvalidated) return;
            const savedPrefs = (prefsData as Record<string, unknown> | undefined)?.[
              PREFERENCES_STORAGE_KEY
            ] as { workbenchModeScope?: unknown } | undefined;
            if (!modeScopeExplicitlySet && savedPrefs && 'workbenchModeScope' in savedPrefs) {
              modeScope = normalizeWorkbenchModeScope(savedPrefs.workbenchModeScope);
            }
            prefsDone = true;
            maybeReconcile();
          },
          () => {
            prefsDone = true;
            maybeReconcile();
          },
        );

        void Promise.resolve(chrome.storage.local.get(CONVERSATION_WORKBENCH_MODES_STORAGE_KEY)).then(
          (convModesData) => {
            if (disposed || contextInvalidated) return;
            const loadedConvModes = parseConversationWorkbenchModeStore(
              (convModesData as Record<string, unknown> | undefined)?.[
                CONVERSATION_WORKBENCH_MODES_STORAGE_KEY
              ],
            );
            // Preserve any newer local writes made while initial storage read was in flight.
            for (const [k, localEntry] of Object.entries(conversationModes)) {
              const localTs = localConvWriteMs.get(k) ?? 0;
              if (!loadedConvModes[k] || localTs >= (loadedConvModes[k]?.updatedAtMs ?? 0)) {
                loadedConvModes[k] = localEntry;
              }
            }
            conversationModes = loadedConvModes;
            convModesDone = true;
            maybeReconcile();
          },
          () => {
            convModesDone = true;
            maybeReconcile();
          },
        );

        void Promise.resolve(chrome.storage.local.get(STORAGE_KEY_LAYOUT)).then(
          (layoutData) => {
            if (disposed || contextInvalidated) return;
            const saved = (layoutData as Record<string, unknown> | undefined)?.[
              STORAGE_KEY_LAYOUT
            ] as PersistedLayout | undefined;
            if (saved) {
              if (isValidOpenWorkbenchMode(saved.lastOpenMode)) {
                globalLastOpenMode = saved.lastOpenMode;
                if (!hasLocalModeMutation) {
                  lastOpenMode = saved.lastOpenMode;
                }
              }
              if (typeof saved.splitWidthPx === 'number' && Number.isFinite(saved.splitWidthPx)) {
                splitWidthPx = clampSplitWidth(saved.splitWidthPx, win.innerWidth || 1280);
              }
              if (
                typeof saved.launcherTopPercent === 'number' &&
                Number.isFinite(saved.launcherTopPercent)
              ) {
                launcherTopPercent = Math.max(12, Math.min(88, saved.launcherTopPercent));
                launcherBtn.style.top = `${launcherTopPercent}%`;
              }
              if (isValidWorkbenchMode(saved.mode)) {
                savedPersistedMode = saved.mode;
              }
            }
            layoutDone = true;
            maybeReconcile();
          },
          () => {
            layoutDone = true;
            maybeReconcile();
          },
        );
      }
    } catch {
      // Ignore storage access failure
    }
  }

  const SPLIT_LAYOUT_STYLE_ID = 'gcb-inpage-split-layout-style';
  const SPLIT_CLAMP_ATTR = 'data-gcb-split-clamped';
  let splitClampTimer: ReturnType<typeof setTimeout> | null = null;

  function clearSplitClampedElements(): void {
    if (splitClampTimer) {
      clearTimeout(splitClampTimer);
      splitClampTimer = null;
    }
    for (const el of Array.from(doc.querySelectorAll(`[${SPLIT_CLAMP_ATTR}="1"]`))) {
      el.removeAttribute(SPLIT_CLAMP_ATTR);
    }
  }

  function clampOversizedSplitContainers(targetPageWidthPx: number): void {
    const body = doc.body;
    if (!body || targetPageWidthPx <= 0) return;
    const threshold = targetPageWidthPx + 8;
    const queue: Array<{ el: HTMLElement; depth: number }> = [];
    for (const child of Array.from(body.children)) {
      if (child instanceof HTMLElement) queue.push({ el: child, depth: 1 });
    }
    let inspected = 0;
    while (queue.length > 0 && inspected < 180) {
      const { el, depth } = queue.shift()!;
      inspected += 1;
      if (el.getAttribute('data-gcb-ui') === 'true' || el.id === INPAGE_WORKBENCH_HOST_ID) {
        continue;
      }
      const tag = el.tagName;
      if (
        tag === 'SCRIPT' ||
        tag === 'STYLE' ||
        tag === 'SVG' ||
        tag === 'PRE' ||
        tag === 'CODE' ||
        tag === 'TABLE'
      ) {
        continue;
      }
      if (
        el.hasAttribute('data-radix-popper-content-wrapper') ||
        el.getAttribute('role') === 'menu' ||
        el.getAttribute('role') === 'listbox'
      ) {
        continue;
      }
      let width = 0;
      try {
        width = el.getBoundingClientRect().width;
      } catch {
        width = 0;
      }
      if (width > threshold) {
        el.setAttribute(SPLIT_CLAMP_ATTR, '1');
      } else if (el.getAttribute(SPLIT_CLAMP_ATTR) === '1' && width > 0 && width <= targetPageWidthPx) {
        // Keep attribute while clamped so it doesn't bounce back to 100vw/100dvw
      }
      if (depth < 8) {
        for (const child of Array.from(el.children)) {
          if (child instanceof HTMLElement) {
            queue.push({ el: child, depth: depth + 1 });
          }
        }
      }
    }
  }

  function restoreHostPageSplitShift(): void {
    clearSplitClampedElements();
    const splitStyle = doc.getElementById(SPLIT_LAYOUT_STYLE_ID);
    if (splitStyle) {
      splitStyle.remove();
    }
    const html = doc.documentElement;
    if (!html || !savedHtmlStyles) return;
    html.style.width = savedHtmlStyles.width;
    html.style.maxWidth = savedHtmlStyles.maxWidth;
    html.style.overflowX = savedHtmlStyles.overflowX;
    savedHtmlStyles = null;
  }

  function applyHostPageSplitShift(widthPx: number): void {
    const html = doc.documentElement;
    if (!html) return;
    if (!savedHtmlStyles) {
      savedHtmlStyles = {
        width: html.style.width,
        maxWidth: html.style.maxWidth,
        overflowX: html.style.overflowX,
      };
    }
    const pageWidth = `calc(100vw - ${widthPx}px)`;
    html.style.width = pageWidth;
    html.style.maxWidth = pageWidth;
    html.style.overflowX = 'hidden';

    // Constrain `body` and viewport-wide (`100vw` / `100dvw` / `w-screen` / hashed classes)
    // layout wrappers to the left split pane. `contain: layout` keeps `position: fixed` bars
    // inside `body` anchored to the left pane while `#gcb-inpage-workbench-host` sits directly
    // under `<html>` (outside `<body>`) and stays pinned to the real viewport.
    let splitStyle = doc.getElementById(SPLIT_LAYOUT_STYLE_ID) as HTMLStyleElement | null;
    if (!splitStyle) {
      splitStyle = doc.createElement('style');
      splitStyle.id = SPLIT_LAYOUT_STYLE_ID;
      splitStyle.setAttribute('data-gcb-ui', 'true');
      (doc.head ?? html).appendChild(splitStyle);
    }
    splitStyle.textContent = [
      `:root { --gcb-split-page-width: ${pageWidth}; }`,
      `html, body { width: ${pageWidth} !important; max-width: ${pageWidth} !important; min-width: 0 !important; overflow-x: hidden !important; box-sizing: border-box !important; }`,
      `body { min-height: 100vh !important; contain: layout !important; }`,
      `body > :not([data-gcb-ui="true"]), body > :not([data-gcb-ui="true"]) > div, main, [role="main"], body .w-screen, body [class*="w-screen"], body [class*="w-dvw"], body [class*="w-svw"], body [class*="w-lvw"], body [class*="100vw"], body [class*="100dvw"] { max-width: ${pageWidth} !important; min-width: 0 !important; box-sizing: border-box !important; }`,
      `body [${SPLIT_CLAMP_ATTR}="1"] { width: 100% !important; max-width: ${pageWidth} !important; min-width: 0 !important; box-sizing: border-box !important; }`,
    ].join('\n');

    const vw = win.innerWidth || 0;
    const targetPageWidthPx = vw > widthPx ? vw - widthPx : 0;
    if (targetPageWidthPx > 0) {
      clampOversizedSplitContainers(targetPageWidthPx);
      if (splitClampTimer) clearTimeout(splitClampTimer);
      splitClampTimer = setTimeout(() => {
        splitClampTimer = null;
        if (mode === 'split' && !disposed) {
          const curVw = win.innerWidth || 0;
          if (curVw > splitWidthPx) {
            clampOversizedSplitContainers(curVw - splitWidthPx);
          }
        }
      }, 180);
    }
  }

  function ensureIframe(): boolean {
    if (contextInvalidated) {
      showReloadToast('扩展刚更新或已重载，请按 F5 刷新当前页面后重新打开主工作台。');
      return false;
    }
    if (!options.resolveIframeUrl && typeof chrome !== 'undefined' && !isExtensionContextValid()) {
      if (iframeEl) {
        iframeEl.remove();
        iframeEl = null;
      }
      notifyContextInvalidated();
      showReloadToast('扩展刚更新或已重载，请按 F5 刷新当前页面后重新打开主工作台。');
      return false;
    }
    if (iframeEl && iframeEl.isConnected) return true;
    let srcUrl: string;
    try {
      if (options.resolveIframeUrl) {
        srcUrl = options.resolveIframeUrl();
      } else {
        const base = chrome.runtime.getURL('/workbench.html');
        if (!base || base.startsWith('chrome-extension://invalid/')) {
          throw new Error('Extension context invalidated.');
        }
        srcUrl = `${base}?embedded=1&platform=${encodeURIComponent(options.platform)}`;
      }
    } catch {
      notifyContextInvalidated();
      showReloadToast('扩展刚更新或已重载，请按 F5 刷新当前页面后重新打开主工作台。');
      return false;
    }

    const frame = doc.createElement('iframe');
    frame.className = 'gcb-frame';
    frame.dataset.testid = 'gcb-inpage-iframe';
    frame.title = 'Gemini Coding Bridge 页内主工作台';
    frame.tabIndex = 0;
    frame.setAttribute('allow', 'clipboard-read; clipboard-write; microphone');
    frame.src = srcUrl;
    iframeReady = false;
    frame.addEventListener('load', () => {
      if (!disposed && !contextInvalidated && hostSendingDepth > 0) {
        postHostSendState(true);
      }
    });
    overlay.appendChild(frame);
    iframeEl = frame;
    return true;
  }

  let hostSendingDepth = 0;

  function postHostSendState(sending: boolean): void {
    if (disposed || contextInvalidated || !iframeEl || !iframeEl.isConnected) {
      return;
    }
    try {
      iframeEl.contentWindow?.postMessage?.(
        {
          channel: GCB_HOST_FOCUS_CHANNEL,
          type: GCB_HOST_SEND_STATE_MESSAGE_TYPE,
          sending,
        },
        resolveIframeTargetOrigin(iframeEl),
      );
    } catch {
      // Ignore postMessage errors before frame initialization
    }
  }

  function setHostSending(sending: boolean): void {
    if (disposed || contextInvalidated) return;
    const prevActive = hostSendingDepth > 0;
    hostSendingDepth = sending ? hostSendingDepth + 1 : Math.max(0, hostSendingDepth - 1);
    const nextActive = hostSendingDepth > 0;
    if (nextActive !== prevActive) {
      postHostSendState(nextActive);
    }
  }

  function isInsideHost(node: EventTarget | null): boolean {
    if (!node || typeof (node as Node).nodeType !== 'number') return false;
    let cur: Node | null = node as Node;
    while (cur) {
      if (cur === hostEl || cur === shadow) return true;
      cur = cur.parentNode ?? (cur as ShadowRoot).host ?? null;
    }
    return false;
  }

  function hasWorkbenchFocus(): boolean {
    if (disposed || mode === 'hidden' || !iframeEl || !iframeEl.isConnected) {
      return false;
    }
    const active = doc.activeElement;
    if (active === iframeEl) return true;
    if (active === hostEl) {
      const shadowActive = shadow.activeElement;
      return shadowActive === iframeEl || shadowActive === resizeHandle || shadowActive === null;
    }
    return false;
  }

  function resolveIframeTargetOrigin(frame: HTMLIFrameElement): string {
    const rawSrc = frame.getAttribute('src') || frame.src || '';
    if (!rawSrc) return '*';
    try {
      const parsed = new URL(rawSrc, win.location?.href || 'https://gemini.google.com');
      if (parsed.protocol === 'about:' || parsed.protocol === 'data:' || parsed.origin === 'null') {
        return '*';
      }
      return parsed.origin;
    } catch {
      return '*';
    }
  }

  function restoreWorkbenchFocus(reason = 'host-guard'): boolean {
    if (
      disposed ||
      contextInvalidated ||
      mode === 'hidden' ||
      !iframeEl ||
      !iframeEl.isConnected
    ) {
      return false;
    }
    try {
      iframeEl.focus({ preventScroll: true });
    } catch {
      try {
        iframeEl.focus();
      } catch {
        // Ignore focus errors
      }
    }
    try {
      iframeEl.contentWindow?.focus?.();
    } catch {
      // Ignore cross-origin window focus errors
    }
    try {
      iframeEl.contentWindow?.postMessage?.(
        {
          channel: GCB_HOST_FOCUS_CHANNEL,
          type: GCB_RESTORE_FOCUS_MESSAGE_TYPE,
          reason,
        },
        resolveIframeTargetOrigin(iframeEl),
      );
    } catch {
      // Ignore postMessage errors before frame initialization
    }
    return true;
  }

  function clearOpenFocusTimer(): void {
    if (openFocusTimer !== null) {
      clearTimeout(openFocusTimer);
      openFocusTimer = null;
    }
  }

  const isTrustedEvent = options.isTrustedEvent ?? ((event: Event) => event.isTrusted);

  function onHostUserIntentDuringOpen(event: Event): void {
    if (!isTrustedEvent(event)) return;
    if (event.type === 'keydown') {
      const key = (event as KeyboardEvent).key;
      if (key === 'Shift' || key === 'Control' || key === 'Alt' || key === 'Meta') return;
    }
    if (isInsideHost(event.target)) return;
    userInteractedWithHostSinceOpen = true;
    stopInitFocusGuard();
    detachPreReadyHostListeners();
  }

  function attachPreReadyHostListeners(): void {
    if (preReadyListenersAttached || disposed) return;
    preReadyListenersAttached = true;
    doc.addEventListener('pointerdown', onHostUserIntentDuringOpen, true);
    doc.addEventListener('mousedown', onHostUserIntentDuringOpen, true);
    doc.addEventListener('keydown', onHostUserIntentDuringOpen, true);
  }

  function detachPreReadyHostListeners(): void {
    if (!preReadyListenersAttached) return;
    preReadyListenersAttached = false;
    doc.removeEventListener('pointerdown', onHostUserIntentDuringOpen, true);
    doc.removeEventListener('mousedown', onHostUserIntentDuringOpen, true);
    doc.removeEventListener('keydown', onHostUserIntentDuringOpen, true);
  }

  function onInitGuardFocusIn(event: FocusEvent): void {
    if (disposed || contextInvalidated || !initGuardActive || mode !== 'full') return;
    if (isInsideHost(event.target)) return;
    // Defer to HostFocusGuard while it is actively orchestrating temporary host DOM focus
    // (e.g. initial model-picker sync); HostFocusGuard will restore workbench focus on exit.
    if (getHostFocusGuard(doc)?.isProtecting()) return;
    if (initGuardBounceCount >= INIT_FOCUS_MAX_BOUNCE) {
      stopInitFocusGuard();
      return;
    }
    initGuardBounceCount += 1;
    restoreWorkbenchFocus('workbench-init-guard');
  }

  function stopInitFocusGuard(): void {
    if (initGuardTimer !== null) {
      clearTimeout(initGuardTimer);
      initGuardTimer = null;
    }
    if (!initGuardActive) return;
    initGuardActive = false;
    doc.removeEventListener('focusin', onInitGuardFocusIn, true);
    doc.removeEventListener('pointerdown', onHostUserIntentDuringOpen, true);
    doc.removeEventListener('mousedown', onHostUserIntentDuringOpen, true);
    doc.removeEventListener('keydown', onHostUserIntentDuringOpen, true);
  }

  function startInitFocusGuard(): void {
    stopInitFocusGuard();
    if (disposed || contextInvalidated || mode !== 'full') return;
    initGuardActive = true;
    initGuardBounceCount = 0;
    doc.addEventListener('focusin', onInitGuardFocusIn, true);
    doc.addEventListener('pointerdown', onHostUserIntentDuringOpen, true);
    doc.addEventListener('mousedown', onHostUserIntentDuringOpen, true);
    doc.addEventListener('keydown', onHostUserIntentDuringOpen, true);
    initGuardTimer = setTimeout(() => {
      initGuardTimer = null;
      stopInitFocusGuard();
    }, INIT_FOCUS_GUARD_MS);
  }

  function scheduleFocusOnOpen(reason: string): void {
    clearOpenFocusTimer();
    if (disposed || contextInvalidated || mode === 'hidden' || !iframeEl || !iframeEl.isConnected) {
      return;
    }
    if (mode === 'split' && userInteractedWithHostSinceOpen) {
      return;
    }
    restoreWorkbenchFocus(reason);
    if (mode === 'full') {
      startInitFocusGuard();
    }
    openFocusTimer = setTimeout(() => {
      openFocusTimer = null;
      if (
        disposed ||
        contextInvalidated ||
        mode === 'hidden' ||
        (mode === 'split' && userInteractedWithHostSinceOpen)
      ) {
        return;
      }
      if (!hasWorkbenchFocus()) {
        restoreWorkbenchFocus(`${reason}:verify`);
      }
    }, 40);
  }

  const onWindowMessage = (event: MessageEvent) => {
    if (disposed || contextInvalidated || !iframeEl || event.source !== iframeEl.contentWindow) {
      return;
    }
    const data = event.data;
    if (
      !data ||
      typeof data !== 'object' ||
      (data as { channel?: unknown }).channel !== GCB_HOST_FOCUS_CHANNEL
    ) {
      return;
    }
    if ((data as { type?: unknown }).type === GCB_SET_WORKBENCH_MODE_MESSAGE_TYPE) {
      const requested = (data as { mode?: unknown }).mode;
      if (
        requested === 'hidden' ||
        requested === 'full' ||
        requested === 'split' ||
        requested === 'toggle' ||
        requested === 'open'
      ) {
        setMode(requested);
      }
      return;
    }
    if ((data as { type?: unknown }).type === GCB_WORKBENCH_READY_MESSAGE_TYPE) {
      iframeReady = true;
      detachPreReadyHostListeners();
      const shouldFocus = (data as { shouldFocus?: unknown }).shouldFocus !== false;
      if (shouldFocus && mode !== 'hidden') {
        scheduleFocusOnOpen('workbench-init');
      }
    }
  };
  win.addEventListener('message', onWindowMessage);

  function applyMode(
    next: InPageWorkbenchMode,
    opts: { persist?: boolean } = {},
  ): InPageWorkbenchMode {
    const prevMode = mode;
    const shouldPersist = opts.persist !== false;
    if (next !== 'hidden') {
      if (!pageSupported) {
        return mode;
      }
      if (!ensureIframe()) {
        return mode;
      }
      lastOpenMode = next;
    }
    mode = next;
    overlay.dataset.mode = mode;

    if (mode === 'hidden') {
      clearOpenFocusTimer();
      stopInitFocusGuard();
      detachPreReadyHostListeners();
      userInteractedWithHostSinceOpen = false;
      overlay.style.width = '';
      restoreHostPageSplitShift();
      launcherBtn.hidden = !isHostInteractive();
    } else if (mode === 'split') {
      splitWidthPx = clampSplitWidth(splitWidthPx, win.innerWidth || 1280);
      overlay.style.width = `${splitWidthPx}px`;
      applyHostPageSplitShift(splitWidthPx);
      launcherBtn.hidden = true;
    } else {
      overlay.style.width = '100vw';
      restoreHostPageSplitShift();
      launcherBtn.hidden = true;
    }

    if (prevMode === 'hidden' && mode !== 'hidden') {
      userInteractedWithHostSinceOpen = false;
      if (iframeReady) {
        scheduleFocusOnOpen('workbench-open');
      } else {
        attachPreReadyHostListeners();
      }
    } else if (mode === 'split') {
      stopInitFocusGuard();
    }

    if (shouldPersist) {
      persistLayout();
    }
    try {
      options.onModeChange?.(mode);
    } catch {
      // Ignore observer callback errors
    }
    return mode;
  }

  function setMode(
    requested: InPageWorkbenchMode | 'toggle' | 'open',
    opts?: { persist?: boolean },
  ): InPageWorkbenchMode {
    const shouldPersist = opts?.persist !== false;
    const effectiveLastOpen = getEffectiveLastOpenMode();
    const target: InPageWorkbenchMode =
      requested === 'toggle'
        ? mode === 'hidden'
          ? effectiveLastOpen
          : 'hidden'
        : requested === 'open'
          ? mode === 'hidden'
            ? effectiveLastOpen
            : mode
          : requested;
    if (target !== 'hidden' && !pageSupported) {
      return mode;
    }
    if (!shouldPersist) {
      // Non-persisting automatic sync (e.g. background ensureInPageWorkbenchOpen) must never
      // forcibly cover an external or still-pending conversation.
      if (target !== 'hidden' && conversationAutoOpen !== 'allowed') {
        return mode;
      }
      return applyMode(target, { persist: false });
    }
    hasLocalModeMutation = true;
    modeBeforeExternal = null;
    if (target !== 'hidden') {
      if (conversationAutoOpen !== 'allowed') {
        manualOverrideConversationKey = currentConversationKey ?? '__external__';
      }
      if (conversationAutoOpen === 'pending' && currentConversationKey) {
        pendingManualMode = {
          conversationKey: currentConversationKey,
          mode: target,
          lastOpenMode: target,
        };
      } else {
        pendingManualMode = null;
      }
    } else {
      manualOverrideConversationKey = null;
      if (conversationAutoOpen === 'pending' && currentConversationKey) {
        pendingManualMode = {
          conversationKey: currentConversationKey,
          mode: 'hidden',
          lastOpenMode: effectiveLastOpen,
        };
      } else {
        pendingManualMode = null;
      }
    }
    // Persist immediately only when ownership is confirmed as 'allowed' (GCB or blank New Chat).
    // External chats keep local manual override without polluting global or per-conversation state;
    // pending chats commit `pendingManualMode` once background confirms 'allowed'.
    return applyMode(target, { persist: conversationAutoOpen === 'allowed' });
  }

  // Launcher vertical drag vs click
  let dragStartY = 0;
  let dragMoved = false;
  let isLauncherDragging = false;
  let suppressNextClick = false;

  const onLauncherPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    isLauncherDragging = true;
    dragStartY = e.clientY;
    dragMoved = false;
    launcherBtn.setPointerCapture?.(e.pointerId);
  };

  const onLauncherPointerMove = (e: PointerEvent) => {
    if (!isLauncherDragging) return;
    if (Math.abs(e.clientY - dragStartY) > 8) {
      dragMoved = true;
    }
    if (!dragMoved) return;
    const vh = Math.max(200, win.innerHeight || 800);
    launcherTopPercent = Math.max(12, Math.min(88, (e.clientY / vh) * 100));
    launcherBtn.style.top = `${launcherTopPercent}%`;
  };

  const onLauncherPointerUp = (e: PointerEvent) => {
    if (!isLauncherDragging) return;
    isLauncherDragging = false;
    launcherBtn.releasePointerCapture?.(e.pointerId);
    suppressNextClick = true;
    setTimeout(() => {
      suppressNextClick = false;
    }, 0);
    if (dragMoved) {
      persistGlobalLayout({ includeMode: false });
    } else {
      setMode('toggle');
    }
  };

  launcherBtn.addEventListener('pointerdown', onLauncherPointerDown);
  launcherBtn.addEventListener('pointermove', onLauncherPointerMove);
  launcherBtn.addEventListener('pointerup', onLauncherPointerUp);
  launcherBtn.addEventListener('click', () => {
    if (suppressNextClick) return;
    setMode('toggle');
  });
  launcherBtn.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      suppressNextClick = true;
      setTimeout(() => {
        suppressNextClick = false;
      }, 0);
      setMode('toggle');
    }
  });

  // Split width resize dragging
  let resizing = false;

  const onResizePointerDown = (e: PointerEvent) => {
    if (e.button !== 0 || mode !== 'split') return;
    e.preventDefault();
    resizing = true;
    resizeHandle.classList.add('dragging');
    dragShield.classList.add('active');
    resizeHandle.setPointerCapture?.(e.pointerId);
  };

  const onResizePointerMove = (e: PointerEvent) => {
    if (!resizing) return;
    const vw = win.innerWidth || 1280;
    splitWidthPx = clampSplitWidth(vw - e.clientX, vw);
    overlay.style.width = `${splitWidthPx}px`;
    applyHostPageSplitShift(splitWidthPx);
  };

  const onResizePointerUp = (e: PointerEvent) => {
    if (!resizing) return;
    resizing = false;
    resizeHandle.classList.remove('dragging');
    dragShield.classList.remove('active');
    resizeHandle.releasePointerCapture?.(e.pointerId);
    persistGlobalLayout({ includeMode: false });
  };

  const onResizeDblClick = (e: MouseEvent) => {
    if (mode !== 'split') return;
    e.preventDefault();
    const vw = win.innerWidth || 1280;
    splitWidthPx = clampSplitWidth(vw * DEFAULT_SPLIT_RATIO, vw);
    overlay.style.width = `${splitWidthPx}px`;
    applyHostPageSplitShift(splitWidthPx);
    persistGlobalLayout({ includeMode: false });
  };

  const onResizeKeyDown = (e: KeyboardEvent) => {
    if (mode !== 'split') return;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const step = e.shiftKey ? 40 : 16;
    const delta = e.key === 'ArrowLeft' ? step : -step;
    const vw = win.innerWidth || 1280;
    splitWidthPx = clampSplitWidth(splitWidthPx + delta, vw);
    overlay.style.width = `${splitWidthPx}px`;
    applyHostPageSplitShift(splitWidthPx);
    persistGlobalLayout({ includeMode: false });
  };

  resizeHandle.addEventListener('pointerdown', onResizePointerDown);
  resizeHandle.addEventListener('pointermove', onResizePointerMove);
  resizeHandle.addEventListener('pointerup', onResizePointerUp);
  resizeHandle.addEventListener('pointercancel', onResizePointerUp);
  resizeHandle.addEventListener('dblclick', onResizeDblClick);
  resizeHandle.addEventListener('keydown', onResizeKeyDown);

  const onWindowResize = () => {
    if (mode === 'split') {
      splitWidthPx = clampSplitWidth(splitWidthPx, win.innerWidth || 1280);
      overlay.style.width = `${splitWidthPx}px`;
      applyHostPageSplitShift(splitWidthPx);
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (
      !e.altKey ||
      !e.shiftKey ||
      (e.code !== 'KeyF' && e.key !== 'F' && e.key !== 'f') ||
      !isHostInteractive()
    ) {
      return;
    }
    e.preventDefault();
    setMode(mode === 'hidden' ? 'full' : 'hidden');
  };

  win.addEventListener('resize', onWindowResize);
  // Capture before page-level handlers so Gemini cannot consume the shortcut first.
  win.addEventListener('keydown', onKeyDown, true);

  function scheduleReopenAfterReload(targetConversationKey?: string | null): void {
    if (mode !== 'full' && mode !== 'split') return;
    try {
      win.sessionStorage?.setItem(
        SESSION_KEY_REOPEN_MODE,
        JSON.stringify({
          mode,
          ...(targetConversationKey ? { targetConversationKey } : {}),
          expiresAtMs: Date.now() + REOPEN_TTL_MS,
        }),
      );
    } catch {
      // Ignore sessionStorage restrictions
    }
  }

  function tryConsumePendingReopen(): boolean {
    if (!isHostInteractive()) return false;
    try {
      if (!pendingReopenToken) {
        const raw = win.sessionStorage?.getItem(SESSION_KEY_REOPEN_MODE);
        if (!raw) return false;
        win.sessionStorage?.removeItem(SESSION_KEY_REOPEN_MODE);
        const parsed = JSON.parse(raw) as {
          mode?: unknown;
          targetConversationKey?: unknown;
          expiresAtMs?: unknown;
        };
        if (
          typeof parsed.expiresAtMs === 'number' &&
          parsed.expiresAtMs > Date.now() &&
          (parsed.mode === 'full' || parsed.mode === 'split')
        ) {
          pendingReopenToken = {
            mode: parsed.mode,
            targetConversationKey:
              typeof parsed.targetConversationKey === 'string'
                ? parsed.targetConversationKey
                : null,
          };
        }
      }
      if (!pendingReopenToken) return false;
      // Wait for ownership verification on pending conversations so we neither flash over
      // external chats nor clobber a conversation's own saved per-conversation mode.
      if (conversationAutoOpen === 'pending') return false;
      if (conversationAutoOpen === 'external') {
        pendingReopenToken = null;
        return false;
      }
      const token = pendingReopenToken;
      pendingReopenToken = null;
      const rec = getConversationRecord(currentConversationKey);
      if (rec) {
        lastOpenMode = getEffectiveLastOpenMode(currentConversationKey);
        if (rec.mode !== mode) {
          applyMode(rec.mode, { persist: false });
        }
        return true;
      }
      restoredFromSessionReopen = true;
      applyMode(token.mode, { persist: false });
      return true;
    } catch {
      // Ignore malformed or blocked sessionStorage
    }
    return false;
  }

  function applyModeScope(nextScope: WorkbenchModeScope): void {
    const normalized = normalizeWorkbenchModeScope(nextScope);
    modeScopeExplicitlySet = true;
    if (normalized === modeScope) return;
    modeScope = normalized;
    if (
      modeScope === 'per_conversation' &&
      isHostInteractive() &&
      conversationAutoOpen === 'allowed' &&
      !isNewConversationKey(currentConversationKey)
    ) {
      persistConversationModeEntry(
        currentConversationKey,
        mode,
        isValidOpenWorkbenchMode(mode) ? mode : getEffectiveLastOpenMode(currentConversationKey),
        { onlyIfAbsent: true },
      );
    }
  }

  const onStorageChanged = (
    changes: Record<string, chrome.storage.StorageChange>,
    area: string,
  ) => {
    if (disposed || contextInvalidated || area !== 'local') return;

    if (changes[PREFERENCES_STORAGE_KEY]?.newValue) {
      const nextPrefs = changes[PREFERENCES_STORAGE_KEY].newValue as {
        workbenchModeScope?: unknown;
      };
      if ('workbenchModeScope' in nextPrefs) {
        applyModeScope(normalizeWorkbenchModeScope(nextPrefs.workbenchModeScope));
      }
    }

    if (changes[CONVERSATION_WORKBENCH_MODES_STORAGE_KEY]?.newValue) {
      const nextStore = parseConversationWorkbenchModeStore(
        changes[CONVERSATION_WORKBENCH_MODES_STORAGE_KEY].newValue,
      );
      conversationModes = nextStore;
      if (
        modeScope === 'per_conversation' &&
        isHostInteractive() &&
        conversationAutoOpen === 'allowed' &&
        !isNewConversationKey(currentConversationKey)
      ) {
        const key = conversationWorkbenchModeKey(options.platform, currentConversationKey!);
        const remote = nextStore[key];
        const lastLocalTs = localConvWriteMs.get(key) ?? 0;
        if (remote && remote.updatedAtMs > lastLocalTs) {
          lastOpenMode = getEffectiveLastOpenMode(currentConversationKey);
          if (remote.mode !== mode) {
            applyMode(remote.mode, { persist: false });
          }
        }
      }
    }

    if (changes[STORAGE_KEY_LAYOUT]?.newValue) {
      const saved = changes[STORAGE_KEY_LAYOUT].newValue as PersistedLayout | undefined;
      if (saved) {
        if (isValidOpenWorkbenchMode(saved.lastOpenMode)) {
          globalLastOpenMode = saved.lastOpenMode;
          if (modeScope === 'shared') {
            lastOpenMode = saved.lastOpenMode;
          }
        }
        if (typeof saved.splitWidthPx === 'number' && Number.isFinite(saved.splitWidthPx)) {
          splitWidthPx = clampSplitWidth(saved.splitWidthPx, win.innerWidth || 1280);
          if (mode === 'split') {
            overlay.style.width = `${splitWidthPx}px`;
            applyHostPageSplitShift(splitWidthPx);
          }
        }
        if (
          typeof saved.launcherTopPercent === 'number' &&
          Number.isFinite(saved.launcherTopPercent)
        ) {
          launcherTopPercent = Math.max(12, Math.min(88, saved.launcherTopPercent));
          launcherBtn.style.top = `${launcherTopPercent}%`;
        }
        if (isValidWorkbenchMode(saved.mode)) {
          savedPersistedMode = saved.mode;
          if (
            modeScope === 'shared' &&
            isHostInteractive() &&
            conversationAutoOpen === 'allowed' &&
            saved.mode !== mode
          ) {
            applyMode(saved.mode, { persist: false });
          }
        }
      }
    }
  };

  let storageListenerAttached = false;
  if (options.attachStorageListener !== false) {
    try {
      if (
        typeof chrome !== 'undefined' &&
        typeof chrome.storage?.onChanged?.addListener === 'function'
      ) {
        chrome.storage.onChanged.addListener(onStorageChanged);
        storageListenerAttached = true;
      }
    } catch {
      // Ignore extension context errors
    }
  }

  function detachStorageListener(): void {
    if (!storageListenerAttached) return;
    storageListenerAttached = false;
    try {
      chrome.storage?.onChanged?.removeListener?.(onStorageChanged);
    } catch {
      // Extension context may already be invalidated
    }
  }

  loadPersistedLayout();
  tryConsumePendingReopen();

  return {
    getMode: () => mode,
    setMode,
    getModeScope: () => modeScope,
    setModeScope: applyModeScope,
    handleStorageChanged: onStorageChanged,
    isPageSupported: () => pageSupported,
    setPageSupported(supported: boolean) {
      if (supported === pageSupported) {
        launcherBtn.hidden = !isHostInteractive() || mode !== 'hidden';
        return;
      }
      pageSupported = supported;
      if (!supported) {
        if (mode !== 'hidden') {
          modeBeforeUnsupported = mode;
          applyMode('hidden', { persist: false });
        } else {
          launcherBtn.hidden = true;
        }
        return;
      }
      if (tryConsumePendingReopen()) {
        modeBeforeUnsupported = null;
        modeBeforeExternal = null;
        return;
      }
      if (conversationAutoOpen === 'pending') {
        launcherBtn.hidden = !isHostInteractive() || mode !== 'hidden';
        return;
      }
      if (conversationAutoOpen === 'external') {
        modeBeforeUnsupported = null;
        launcherBtn.hidden = !isHostInteractive() || mode !== 'hidden';
        return;
      }
      if (modeBeforeUnsupported && modeBeforeUnsupported !== 'hidden' && isHostInteractive()) {
        const rec = getConversationRecord(currentConversationKey);
        const restoreMode = rec ? rec.mode : modeBeforeUnsupported;
        if (rec) {
          lastOpenMode = getEffectiveLastOpenMode(currentConversationKey);
        }
        modeBeforeUnsupported = null;
        modeBeforeExternal = null;
        if (restoreMode !== mode) {
          applyMode(restoreMode, { persist: false });
        } else {
          launcherBtn.hidden = !isHostInteractive() || mode !== 'hidden';
        }
        return;
      }
      modeBeforeUnsupported = null;
      if (canAutoOpenFromPersistedLayout()) {
        const autoTarget = resolveInitialOrFallbackAutoOpenMode();
        if (autoTarget !== null && autoTarget !== mode) {
          applyMode(autoTarget, { persist: false });
          return;
        }
      }
      launcherBtn.hidden = !isHostInteractive() || mode !== 'hidden';
    },
    getConversationAutoOpenState: () => conversationAutoOpen,
    setConversationAutoOpenState(
      nextState: InPageConversationAutoOpenState,
      opts?: { conversationKey?: string; allowAutoRestore?: boolean },
    ) {
      const nextConvKey =
        opts?.conversationKey !== undefined ? opts.conversationKey : currentConversationKey;
      const convKeyChanged = nextConvKey !== null && nextConvKey !== currentConversationKey;
      if (convKeyChanged) {
        currentConversationKey = nextConvKey;
        manualOverrideConversationKey = null;
        if (pendingManualMode && pendingManualMode.conversationKey !== nextConvKey) {
          pendingManualMode = null;
        }
      }
      const prevAutoOpenState = conversationAutoOpen;
      conversationAutoOpen = nextState;

      if (nextState === 'pending') {
        launcherBtn.hidden = !isHostInteractive() || mode !== 'hidden';
        return;
      }

      if (nextState === 'external') {
        modeBeforeUnsupported = null;
        pendingManualMode = null;
        pendingReopenToken = null;
        lastResolvedConversationKey = currentConversationKey;
        const effectiveKey = currentConversationKey ?? '__external__';
        const manuallyKeptOpen =
          manualOverrideConversationKey !== null &&
          manualOverrideConversationKey === effectiveKey;
        if (!manuallyKeptOpen && mode !== 'hidden') {
          modeBeforeExternal = mode;
          applyMode('hidden', { persist: false });
        } else {
          launcherBtn.hidden = !isHostInteractive() || mode !== 'hidden';
        }
        return;
      }

      // nextState === 'allowed'
      const prevResolvedKey = lastResolvedConversationKey;
      const resolvedKeyChanged =
        currentConversationKey !== null && currentConversationKey !== prevResolvedKey;
      const isRouteUpgradeFromNew =
        currentConversationKey !== null &&
        !isNewConversationKey(currentConversationKey) &&
        prevResolvedKey !== null &&
        isNewConversationKey(prevResolvedKey) &&
        prevAutoOpenState !== 'external' &&
        (mode !== 'hidden' || hasLocalModeMutation);
      lastResolvedConversationKey = currentConversationKey;

      if (
        pendingManualMode &&
        currentConversationKey !== null &&
        pendingManualMode.conversationKey === currentConversationKey
      ) {
        const committed = pendingManualMode;
        pendingManualMode = null;
        pendingReopenToken = null;
        modeBeforeUnsupported = null;
        modeBeforeExternal = null;
        globalLastOpenMode = committed.lastOpenMode;
        lastOpenMode = committed.lastOpenMode;
        persistGlobalLayout({ includeMode: true });
        persistConversationModeEntry(
          currentConversationKey,
          committed.mode,
          committed.lastOpenMode,
        );
        launcherBtn.hidden = !isHostInteractive() || mode !== 'hidden';
        return;
      }
      pendingManualMode = null;

      if (tryConsumePendingReopen()) {
        modeBeforeUnsupported = null;
        modeBeforeExternal = null;
        persistConversationModeEntry(
          currentConversationKey,
          mode,
          getEffectiveLastOpenMode(currentConversationKey),
          { onlyIfAbsent: true },
        );
        return;
      }

      const allowAutoRestore = opts?.allowAutoRestore !== false;
      if (modeBeforeUnsupported && modeBeforeUnsupported !== 'hidden' && isHostInteractive()) {
        const rec = getConversationRecord(currentConversationKey);
        const restoreMode = rec ? rec.mode : modeBeforeUnsupported;
        if (rec) {
          lastOpenMode = getEffectiveLastOpenMode(currentConversationKey);
        }
        modeBeforeUnsupported = null;
        modeBeforeExternal = null;
        if (restoreMode !== mode) {
          applyMode(restoreMode, { persist: false });
        } else {
          launcherBtn.hidden = !isHostInteractive() || mode !== 'hidden';
        }
        if (!rec) {
          persistConversationModeEntry(
            currentConversationKey,
            mode,
            getEffectiveLastOpenMode(currentConversationKey),
            { onlyIfAbsent: true },
          );
        }
        return;
      }
      modeBeforeUnsupported = null;

      if (!isHostInteractive()) {
        launcherBtn.hidden = true;
        return;
      }

      if (!allowAutoRestore) {
        launcherBtn.hidden = mode !== 'hidden';
        return;
      }

      const rec = getConversationRecord(currentConversationKey);
      if (rec) {
        lastOpenMode = getEffectiveLastOpenMode(currentConversationKey);
        modeBeforeExternal = null;
        if (rec.mode !== mode) {
          applyMode(rec.mode, { persist: false });
        } else {
          launcherBtn.hidden = mode !== 'hidden';
        }
        return;
      }

      if (isRouteUpgradeFromNew && modeScope === 'per_conversation') {
        modeBeforeExternal = null;
        persistConversationModeEntry(
          currentConversationKey,
          mode,
          getEffectiveLastOpenMode(currentConversationKey),
          { onlyIfAbsent: true },
        );
        launcherBtn.hidden = mode !== 'hidden';
        return;
      }

      if (mode === 'hidden' && modeBeforeExternal !== null) {
        const restoreMode =
          modeScope === 'shared' && savedPersistedMode !== null
            ? savedPersistedMode
            : modeBeforeExternal;
        modeBeforeExternal = null;
        if (restoreMode !== mode) {
          applyMode(restoreMode, { persist: false });
        } else {
          launcherBtn.hidden = mode !== 'hidden';
        }
        persistConversationModeEntry(
          currentConversationKey,
          mode,
          getEffectiveLastOpenMode(currentConversationKey),
          { onlyIfAbsent: true },
        );
        return;
      }
      modeBeforeExternal = null;

      if (savedPersistedMode !== null) {
        const shouldApplyGlobal =
          (!hasLocalModeMutation && !restoredFromSessionReopen) ||
          resolvedKeyChanged ||
          (prevAutoOpenState === 'pending' && mode === 'hidden');
        if (shouldApplyGlobal && savedPersistedMode !== mode) {
          applyMode(savedPersistedMode, { persist: false });
        }
        persistConversationModeEntry(
          currentConversationKey,
          mode,
          isValidOpenWorkbenchMode(mode) ? mode : globalLastOpenMode,
          { onlyIfAbsent: true },
        );
      }
      launcherBtn.hidden = mode !== 'hidden';
    },
    hasWorkbenchFocus,
    restoreWorkbenchFocus,
    setHostSending,
    isInsideHost,
    scheduleReopenAfterReload,
    setLauncherSuppressed(suppressed: boolean) {
      launcherSuppressed = suppressed;
      if (suppressed && mode !== 'hidden') {
        applyMode('hidden', { persist: false });
      } else {
        launcherBtn.hidden = !isHostInteractive() || mode !== 'hidden';
      }
    },
    setStatusDot(kind: 'idle' | 'busy' | 'warn') {
      statusDot.className =
        kind === 'busy'
          ? 'gcb-launcher-dot busy'
          : kind === 'warn'
            ? 'gcb-launcher-dot warn'
            : 'gcb-launcher-dot';
    },
    handleContextInvalidated() {
      if (disposed) return;
      contextInvalidated = true;
      detachStorageListener();
      clearOpenFocusTimer();
      stopInitFocusGuard();
      detachPreReadyHostListeners();
      iframeReady = false;
      win.removeEventListener('message', onWindowMessage);
      if (!hostEl.isConnected) {
        disposed = true;
        if (toastTimer) {
          clearTimeout(toastTimer);
          toastTimer = null;
        }
        win.removeEventListener('resize', onWindowResize);
        win.removeEventListener('keydown', onKeyDown);
        return;
      }
      if (iframeEl) {
        iframeEl.remove();
        iframeEl = null;
      }
      statusDot.className = 'gcb-launcher-dot warn';
      if (mode !== 'hidden') {
        applyMode('hidden', { persist: false });
        showReloadToast('扩展刚更新或已重载，请按 F5 刷新当前页面后重新打开主工作台。');
      }
    },
    dispose() {
      disposed = true;
      clearOpenFocusTimer();
      stopInitFocusGuard();
      detachPreReadyHostListeners();
      iframeReady = false;
      detachStorageListener();
      restoreHostPageSplitShift();
      if (toastTimer) clearTimeout(toastTimer);
      win.removeEventListener('message', onWindowMessage);
      win.removeEventListener('resize', onWindowResize);
      win.removeEventListener('keydown', onKeyDown);
      hostEl.remove();
    },
  };
}
