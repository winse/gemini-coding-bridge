/**
 * Background worker-tab keep-alive shim (runs in the page MAIN world at `document_start`).
 *
 * Root cause it addresses: GCB Dock / subagent worker tabs are opened with
 * `chrome.tabs.create({ active: false })`, so the page is `document.hidden === true` from the
 * very first frame. Chrome never runs `requestAnimationFrame` callbacks for hidden documents and
 * Gemini Web / AI Studio additionally gate parts of their streaming render pipeline on
 * `visibilitychange`. The result: the model finishes thinking server-side, but the answer is
 * never painted into the DOM until a human switches to that tab, so the GCB DOM adapter never
 * sees `turn_completed` and every Dock task times out at "thinking / 0 tool calls".
 *
 * The shim is installed on every Gemini / AI Studio page but stays fully passive (native
 * behaviour) unless the tab has been explicitly marked as a background worker by the isolated
 * content script (`data-gcb-keepalive="1"` on `<html>`, mirrored to `sessionStorage` so it
 * survives in-tab reloads / SPA navigations). User-facing tabs are never affected.
 */

export const KEEPALIVE_ATTR = 'data-gcb-keepalive';
export const KEEPALIVE_SESSION_KEY = 'gcb:worker-keepalive';
const INSTALLED_FLAG = '__gcbBackgroundKeepAliveInstalled';
/** Fallback frame cadence used while the worker tab is hidden. */
const HIDDEN_FRAME_INTERVAL_MS = 16;

type VisibilityGetter = (this: Document) => unknown;

export interface BackgroundKeepAliveHandle {
  isEnabled(): boolean;
  isActive(): boolean;
  dispose(): void;
}

function readNativeGetter(proto: object, prop: string): VisibilityGetter | null {
  let cursor: object | null = proto;
  while (cursor) {
    const desc = Object.getOwnPropertyDescriptor(cursor, prop);
    if (desc) {
      return typeof desc.get === 'function' ? (desc.get as VisibilityGetter) : null;
    }
    cursor = Object.getPrototypeOf(cursor);
  }
  return null;
}

/**
 * Marks / unmarks the current document as a background worker tab. Safe to call from the
 * ISOLATED content-script world (DOM attributes and sessionStorage are shared with MAIN).
 */
export function setBackgroundKeepAliveFlag(doc: Document, enabled: boolean): void {
  const root = doc.documentElement;
  if (root) {
    if (enabled) root.setAttribute(KEEPALIVE_ATTR, '1');
    else root.removeAttribute(KEEPALIVE_ATTR);
  }
  try {
    const storage = doc.defaultView?.sessionStorage;
    if (storage) {
      if (enabled) storage.setItem(KEEPALIVE_SESSION_KEY, '1');
      else storage.removeItem(KEEPALIVE_SESSION_KEY);
    }
  } catch {
    // sessionStorage may be unavailable (sandboxed / storage partitioning); attribute still applies
  }
}

export function installBackgroundKeepAlive(
  win: Window & typeof globalThis = window,
  doc: Document = document,
): BackgroundKeepAliveHandle | null {
  const marker = win as unknown as Record<string, unknown>;
  if (marker[INSTALLED_FLAG]) {
    return null;
  }
  marker[INSTALLED_FLAG] = true;

  // Restore the worker flag early (before page scripts run) after an in-tab reload.
  try {
    if (win.sessionStorage?.getItem(KEEPALIVE_SESSION_KEY) === '1') {
      doc.documentElement?.setAttribute(KEEPALIVE_ATTR, '1');
    }
  } catch {
    // ignore storage access errors
  }

  const docProto = Object.getPrototypeOf(doc) as object;
  const nativeVisibilityState = readNativeGetter(docProto, 'visibilityState');
  const nativeHidden = readNativeGetter(docProto, 'hidden');
  const nativeWebkitVisibilityState = readNativeGetter(docProto, 'webkitVisibilityState');
  const nativeWebkitHidden = readNativeGetter(docProto, 'webkitHidden');
  const nativeHasFocus = typeof doc.hasFocus === 'function' ? doc.hasFocus.bind(doc) : null;
  const nativeRaf =
    typeof win.requestAnimationFrame === 'function' ? win.requestAnimationFrame.bind(win) : null;
  const nativeCancelRaf =
    typeof win.cancelAnimationFrame === 'function' ? win.cancelAnimationFrame.bind(win) : null;
  const nativeSetTimeout = win.setTimeout.bind(win);
  const nativeClearTimeout = win.clearTimeout.bind(win);

  const isEnabled = (): boolean => doc.documentElement?.getAttribute(KEEPALIVE_ATTR) === '1';

  const isReallyHidden = (): boolean => {
    try {
      if (nativeVisibilityState) return nativeVisibilityState.call(doc) === 'hidden';
      if (nativeHidden) return Boolean(nativeHidden.call(doc));
    } catch {
      // fall through
    }
    return false;
  };

  const isActive = (): boolean => isEnabled() && isReallyHidden();

  // ---- 1. Page Visibility API spoofing (only while enabled + actually hidden) ----
  const overriddenProps: string[] = [];
  const defineVisibilityProp = (
    prop: string,
    native: VisibilityGetter | null,
    spoofed: unknown,
  ): void => {
    if (!native) return;
    try {
      Object.defineProperty(doc, prop, {
        configurable: true,
        enumerable: true,
        get(this: Document) {
          return isActive() ? spoofed : native.call(this);
        },
      });
      overriddenProps.push(prop);
    } catch {
      // Non-configurable in this engine; skip
    }
  };
  defineVisibilityProp('visibilityState', nativeVisibilityState, 'visible');
  defineVisibilityProp('hidden', nativeHidden, false);
  defineVisibilityProp('webkitVisibilityState', nativeWebkitVisibilityState, 'visible');
  defineVisibilityProp('webkitHidden', nativeWebkitHidden, false);

  let hasFocusOverridden = false;
  if (nativeHasFocus) {
    try {
      Object.defineProperty(doc, 'hasFocus', {
        configurable: true,
        writable: true,
        value: () => (isActive() ? true : nativeHasFocus()),
      });
      hasFocusOverridden = true;
    } catch {
      // ignore
    }
  }

  // Swallow `visibilitychange` before any page listener sees it (registered at document_start,
  // capture phase on window => first in dispatch order).
  let dispatchingSyntheticVisibility = false;
  const swallowVisibilityEvent = (ev: Event): void => {
    if (dispatchingSyntheticVisibility) return;
    if (isActive()) {
      migratePendingNativeFrames();
      ev.stopImmediatePropagation();
    }
  };
  win.addEventListener('visibilitychange', swallowVisibilityEvent, true);
  win.addEventListener('webkitvisibilitychange', swallowVisibilityEvent, true);

  // ---- 2. requestAnimationFrame fallback (hidden documents never fire rAF) ----
  type FrameEntry = { kind: 'native' | 'timer'; handle: number; callback: FrameRequestCallback };
  const frames = new Map<number, FrameEntry>();
  let nextFrameId = 1;
  let rafOverridden = false;

  const scheduleTimerFrame = (id: number, callback: FrameRequestCallback): void => {
    const handle = nativeSetTimeout(() => {
      frames.delete(id);
      callback(win.performance?.now?.() ?? Date.now());
    }, HIDDEN_FRAME_INTERVAL_MS) as unknown as number;
    frames.set(id, { kind: 'timer', handle, callback });
  };

  /**
   * Native rAF callbacks queued while the tab was hidden (before the worker flag was set, or
   * right before the user switched away) would otherwise stall forever and kill the page's
   * animation/render loops. Re-home them onto the timer fallback.
   */
  const migratePendingNativeFrames = (): void => {
    if (!isActive()) return;
    for (const [id, entry] of Array.from(frames.entries())) {
      if (entry.kind !== 'native') continue;
      nativeCancelRaf?.(entry.handle);
      scheduleTimerFrame(id, entry.callback);
    }
  };

  if (nativeRaf) {
    const shimRaf = (callback: FrameRequestCallback): number => {
      const id = nextFrameId++;
      if (isActive()) {
        scheduleTimerFrame(id, callback);
      } else {
        const handle = nativeRaf((ts) => {
          frames.delete(id);
          callback(ts);
        });
        frames.set(id, { kind: 'native', handle, callback });
      }
      return id;
    };
    const shimCancelRaf = (id: number): void => {
      const entry = frames.get(id);
      if (!entry) return;
      frames.delete(id);
      if (entry.kind === 'timer') nativeClearTimeout(entry.handle);
      else nativeCancelRaf?.(entry.handle);
    };
    try {
      win.requestAnimationFrame = shimRaf as typeof win.requestAnimationFrame;
      win.cancelAnimationFrame = shimCancelRaf as typeof win.cancelAnimationFrame;
      rafOverridden = true;
    } catch {
      // ignore
    }
  }

  // Re-home stalled native frames whenever the worker flag flips (tab-hidden transitions are
  // handled inside `swallowVisibilityEvent`). Worker tabs are born hidden, so the page never got
  // a "became visible" signal: emit a synthetic `visibilitychange` so code that deferred work
  // until visible resumes now that the spoofed state reads `visible`.
  let flagObserver: MutationObserver | null = null;
  let lastEnabled = isEnabled();
  if (typeof win.MutationObserver === 'function' && doc.documentElement) {
    flagObserver = new win.MutationObserver(() => {
      const enabledNow = isEnabled();
      if (enabledNow === lastEnabled) return;
      lastEnabled = enabledNow;
      migratePendingNativeFrames();
      if (isReallyHidden()) {
        dispatchingSyntheticVisibility = true;
        try {
          doc.dispatchEvent(new win.Event('visibilitychange'));
        } catch {
          // ignore
        } finally {
          dispatchingSyntheticVisibility = false;
        }
      }
    });
    flagObserver.observe(doc.documentElement, {
      attributes: true,
      attributeFilter: [KEEPALIVE_ATTR],
    });
  }

  return {
    isEnabled,
    isActive,
    dispose() {
      flagObserver?.disconnect();
      win.removeEventListener('visibilitychange', swallowVisibilityEvent, true);
      win.removeEventListener('webkitvisibilitychange', swallowVisibilityEvent, true);
      for (const prop of overriddenProps) {
        try {
          delete (doc as unknown as Record<string, unknown>)[prop];
        } catch {
          // ignore
        }
      }
      if (hasFocusOverridden) {
        try {
          delete (doc as unknown as Record<string, unknown>).hasFocus;
        } catch {
          // ignore
        }
      }
      if (rafOverridden && nativeRaf) {
        win.requestAnimationFrame = nativeRaf;
        if (nativeCancelRaf) win.cancelAnimationFrame = nativeCancelRaf;
      }
      for (const entry of frames.values()) {
        if (entry.kind === 'timer') nativeClearTimeout(entry.handle);
        else nativeCancelRaf?.(entry.handle);
      }
      frames.clear();
      marker[INSTALLED_FLAG] = false;
    },
  };
}
