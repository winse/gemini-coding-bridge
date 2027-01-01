import { isEventInsideLockedHostComposer } from './composer-send-lock';

export const GCB_HOST_FOCUS_CHANNEL = 'gcb:host-focus';
export const GCB_RESTORE_FOCUS_MESSAGE_TYPE = 'gcb:restore-focus';
export const GCB_HOST_SEND_STATE_MESSAGE_TYPE = 'gcb:host-send-state';
export const GCB_WORKBENCH_READY_MESSAGE_TYPE = 'gcb:workbench-ready';
/** Command sent by the embedded workbench to its host page for immediate layout changes. */
export const GCB_SET_WORKBENCH_MODE_MESSAGE_TYPE = 'gcb:set-workbench-mode';

const DEFAULT_COOLDOWN_MS = 1200;
const DEFAULT_MAX_BOUNCE_COUNT = 6;

export interface HostFocusGuardRunOptions {
  /**
   * Defer restoring workbench focus until the entire `run()` finishes instead of bouncing focus
   * back after every temporary host focus or intermediate `focusin` event.
   */
  deferRestoreUntilComplete?: boolean;
}

export interface HostFocusGuardTarget {
  isWorkbenchFocused(): boolean;
  isWorkbenchOccludingPage(): boolean;
  restoreWorkbenchFocus(reason: string): boolean;
  isInsideWorkbenchHost(node: EventTarget | null): boolean;
}

export interface HostFocusGuardOptions {
  doc?: Document;
  target: HostFocusGuardTarget;
  cooldownMs?: number;
  maxBounceCount?: number;
  /** Override trusted-event detection (defaults to `event.isTrusted`; useful in unit tests). */
  isTrustedEvent?: (event: Event) => boolean;
}

export interface HostFocusGuard {
  /**
   * Execute a host-page DOM automation task while preserving workbench focus.
   * Zero overhead when idle or when the user is actively interacting with the host page.
   */
  run<T>(reason: string, fn: () => Promise<T> | T, options?: HostFocusGuardRunOptions): Promise<T>;
  /**
   * Temporarily allow synchronous host-page focus (e.g. execCommand('insertText'), focused paste,
   * keyboard Enter fallback) and restore workbench focus immediately upon exit.
   */
  allowTemporaryHostFocus<T>(fn: () => T): T;
  isProtecting(): boolean;
  dispose(): void;
}

const documentGuardRegistry = new WeakMap<Document, HostFocusGuard>();

export function registerHostFocusGuard(doc: Document, guard: HostFocusGuard): void {
  documentGuardRegistry.set(doc, guard);
}

export function unregisterHostFocusGuard(doc: Document, guard?: HostFocusGuard): void {
  if (!guard || documentGuardRegistry.get(doc) === guard) {
    documentGuardRegistry.delete(doc);
  }
}

export function getHostFocusGuard(doc: Document): HostFocusGuard | null {
  return documentGuardRegistry.get(doc) ?? null;
}

/**
 * Run a short synchronous host-DOM operation that requires native element focus.
 * If a HostFocusGuard is registered and active on `doc`, focus is temporarily allowed
 * for the duration of `fn()` and synchronously handed back to the workbench upon exit.
 */
export function runWithTemporaryHostFocus<T>(doc: Document, fn: () => T): T {
  const guard = getHostFocusGuard(doc);
  if (!guard) {
    return fn();
  }
  return guard.allowTemporaryHostFocus(fn);
}

function isEventInsideWorkbenchHost(event: Event, target: HostFocusGuardTarget): boolean {
  if (target.isInsideWorkbenchHost(event.target)) {
    return true;
  }
  if (typeof event.composedPath === 'function') {
    const path = event.composedPath();
    for (let i = 0; i < path.length; i += 1) {
      if (target.isInsideWorkbenchHost(path[i] ?? null)) {
        return true;
      }
    }
  }
  return false;
}

export function createHostFocusGuard(options: HostFocusGuardOptions): HostFocusGuard {
  const doc = options.doc ?? document;
  const { target } = options;
  const cooldownMs = Math.max(0, options.cooldownMs ?? DEFAULT_COOLDOWN_MS);
  const maxBounceCount = Math.max(1, options.maxBounceCount ?? DEFAULT_MAX_BOUNCE_COUNT);
  const isTrustedEvent = options.isTrustedEvent ?? ((event: Event) => event.isTrusted);

  let activeOps = 0;
  let tempAllowDepth = 0;
  let deferredRestoreDepth = 0;
  let protectingWorkbench = false;
  let shouldBlurHostOnExit = false;
  let userYielded = false;
  let focusWasTouched = false;
  let isRestoring = false;
  let bounceCount = 0;
  let microtaskVerifyPending = false;
  let listenersAttached = false;
  let cooldownTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearCooldownTimer = (): void => {
    if (cooldownTimer !== null) {
      clearTimeout(cooldownTimer);
      cooldownTimer = null;
    }
  };

  const detachListeners = (): void => {
    if (!listenersAttached) return;
    listenersAttached = false;
    doc.removeEventListener('focusin', onFocusIn, true);
    doc.removeEventListener('pointerdown', onUserPointerIntent, true);
    doc.removeEventListener('mousedown', onUserPointerIntent, true);
    doc.removeEventListener('keydown', onUserKeyIntent, true);
  };

  const stopProtection = (): void => {
    clearCooldownTimer();
    protectingWorkbench = false;
    focusWasTouched = false;
    microtaskVerifyPending = false;
    detachListeners();
  };

  const yieldToUser = (): void => {
    userYielded = true;
    stopProtection();
  };

  const blurHostActiveElement = (): void => {
    const active = doc.activeElement as HTMLElement | null;
    if (!active || active === doc.body || active === doc.documentElement) return;
    if (target.isInsideWorkbenchHost(active)) return;
    try {
      active.blur();
    } catch {
      // Ignore blur errors
    }
  };

  const restoreNow = (reason: string, countAsBounce = false): boolean => {
    if (disposed || !protectingWorkbench || userYielded || isRestoring) {
      return false;
    }
    if (countAsBounce) {
      if (bounceCount >= maxBounceCount) {
        // Circuit breaker: avoid focus ping-pong loops with hostile page scripts
        stopProtection();
        return false;
      }
      bounceCount += 1;
    }
    isRestoring = true;
    let restored = false;
    try {
      restored = target.restoreWorkbenchFocus(reason);
      return restored;
    } finally {
      isRestoring = false;
      if (restored && protectingWorkbench && !userYielded) {
        scheduleMicrotaskVerify(`${reason}:microtask-verify`);
      }
    }
  };

  const scheduleMicrotaskVerify = (reason: string): void => {
    if (microtaskVerifyPending || disposed) return;
    microtaskVerifyPending = true;
    queueMicrotask(() => {
      microtaskVerifyPending = false;
      if (
        disposed ||
        !protectingWorkbench ||
        userYielded ||
        tempAllowDepth > 0 ||
        deferredRestoreDepth > 0 ||
        isRestoring
      ) {
        return;
      }
      if (!target.isWorkbenchFocused()) {
        restoreNow(reason, true);
      }
    });
  };

  const onUserPointerIntent = (event: Event): void => {
    if (!isTrustedEvent(event)) return;
    if (isEventInsideWorkbenchHost(event, target)) return;
    if (isEventInsideLockedHostComposer(doc, event)) return;
    yieldToUser();
  };

  const onUserKeyIntent = (event: KeyboardEvent): void => {
    if (!isTrustedEvent(event)) return;
    if (event.key !== 'Tab') return;
    if (isEventInsideWorkbenchHost(event, target)) return;
    if (isEventInsideLockedHostComposer(doc, event)) return;
    yieldToUser();
  };

  const onFocusIn = (event: FocusEvent): void => {
    if (disposed || !protectingWorkbench || userYielded || isRestoring) {
      return;
    }
    if (isEventInsideWorkbenchHost(event, target)) {
      return;
    }
    focusWasTouched = true;
    if (tempAllowDepth > 0 || deferredRestoreDepth > 0) {
      return;
    }
    restoreNow('focusin-intercept', true);
  };

  const attachListeners = (): void => {
    if (listenersAttached || disposed) return;
    listenersAttached = true;
    doc.addEventListener('focusin', onFocusIn, true);
    doc.addEventListener('pointerdown', onUserPointerIntent, true);
    doc.addEventListener('mousedown', onUserPointerIntent, true);
    doc.addEventListener('keydown', onUserKeyIntent, true);
  };

  const startCooldown = (): void => {
    clearCooldownTimer();
    if (disposed || !protectingWorkbench || userYielded) {
      stopProtection();
      return;
    }
    if (cooldownMs === 0) {
      stopProtection();
      return;
    }
    cooldownTimer = setTimeout(() => {
      cooldownTimer = null;
      if (activeOps === 0) {
        stopProtection();
      }
    }, cooldownMs);
  };

  return {
    async run<T>(
      reason: string,
      fn: () => Promise<T> | T,
      runOptions?: HostFocusGuardRunOptions,
    ): Promise<T> {
      if (disposed) {
        return await fn();
      }
      const wasIdle = activeOps === 0;
      const deferRestore = Boolean(runOptions?.deferRestoreUntilComplete);
      activeOps += 1;
      if (deferRestore) {
        deferredRestoreDepth += 1;
      }

      if (wasIdle) {
        clearCooldownTimer();
        const continueFromCooldown = protectingWorkbench && !userYielded;
        const workbenchFocusedNow = target.isWorkbenchFocused();
        const workbenchOccludingNow = target.isWorkbenchOccludingPage();

        if (continueFromCooldown || workbenchFocusedNow || workbenchOccludingNow) {
          protectingWorkbench = true;
          shouldBlurHostOnExit = false;
          userYielded = false;
          bounceCount = 0;
          focusWasTouched = false;
          attachListeners();
        } else {
          protectingWorkbench = false;
          userYielded = false;
          focusWasTouched = false;
          const docHasFocus = typeof doc.hasFocus === 'function' ? doc.hasFocus() : true;
          shouldBlurHostOnExit = !docHasFocus;
        }
      } else if (
        !protectingWorkbench &&
        !userYielded &&
        (target.isWorkbenchFocused() || target.isWorkbenchOccludingPage())
      ) {
        protectingWorkbench = true;
        shouldBlurHostOnExit = false;
        bounceCount = 0;
        attachListeners();
      }

      try {
        return await fn();
      } finally {
        if (deferRestore) {
          deferredRestoreDepth = Math.max(0, deferredRestoreDepth - 1);
        }
        activeOps = Math.max(0, activeOps - 1);
        if (activeOps === 0 && !disposed) {
          if (protectingWorkbench && !userYielded) {
            if (focusWasTouched || !target.isWorkbenchFocused()) {
              restoreNow(`${reason}:complete`, false);
            }
            startCooldown();
          } else {
            if (shouldBlurHostOnExit) {
              blurHostActiveElement();
            }
            shouldBlurHostOnExit = false;
            stopProtection();
          }
        }
      }
    },

    allowTemporaryHostFocus<T>(fn: () => T): T {
      if (disposed || (!protectingWorkbench && !shouldBlurHostOnExit) || userYielded) {
        return fn();
      }
      tempAllowDepth += 1;
      focusWasTouched = true;
      const onExit = (): void => {
        tempAllowDepth = Math.max(0, tempAllowDepth - 1);
        if (tempAllowDepth === 0 && deferredRestoreDepth === 0 && !disposed) {
          if (protectingWorkbench && !userYielded) {
            restoreNow('temp-host-focus-exit', false);
          } else if (shouldBlurHostOnExit) {
            blurHostActiveElement();
          }
        }
      };
      let isAsync = false;
      try {
        const result = fn();
        if (result && typeof (result as unknown as PromiseLike<unknown>).then === 'function') {
          isAsync = true;
          return (result as unknown as Promise<unknown>).finally(onExit) as unknown as T;
        }
        return result;
      } finally {
        if (!isAsync) {
          onExit();
        }
      }
    },

    isProtecting(): boolean {
      return protectingWorkbench && !userYielded && !disposed;
    },

    dispose(): void {
      disposed = true;
      activeOps = 0;
      tempAllowDepth = 0;
      deferredRestoreDepth = 0;
      shouldBlurHostOnExit = false;
      stopProtection();
    },
  };
}
