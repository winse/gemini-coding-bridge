import { BridgeDashboardState } from '../runtime-messages';

export interface StateUpdatableApp {
  updateState(next: BridgeDashboardState): void;
}

export interface EnhancedUiApp extends StateUpdatableApp {
  dispose(): void;
}

const INTERACTIVE_SELECTOR = 'button, a, label, input, select, [role="button"]';
const SCROLLABLE_PANE_SELECTOR = '.wb-stream, .wb-session-list, .wb-right-body';
const POINTER_GUARD_TIMEOUT_MS = 450;
const SCROLL_GUARD_DEBOUNCE_MS = 110;
const SCROLL_GUARD_MAX_DEFER_MS = 280;
const PENDING_FALLBACK_TIMEOUT_MS = 900;

/**
 * Zero-allocation structural equality check for dashboard state deduplication.
 * Unlike `JSON.stringify(state)`, this short-circuits immediately on the first
 * differing field (e.g., `updatedAtMs`, `streamingText`, `activeTasks`) without
 * serializing multi-megabyte message histories, logs, and diffs into temporary strings.
 */
export function areDashboardStatesEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  const isArrA = Array.isArray(a);
  const isArrB = Array.isArray(b);
  if (isArrA !== isArrB) return false;

  if (isArrA) {
    const arrA = a as unknown[];
    const arrB = b as unknown[];
    if (arrA.length !== arrB.length) return false;
    for (let i = 0; i < arrA.length; i += 1) {
      if (!areDashboardStatesEqual(arrA[i], arrB[i])) return false;
    }
    return true;
  }

  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);

  // Two-pass comparison: compare fast scalar/primitive properties (e.g. `updatedAtMs`, `state`,
  // `round`, `streamingText`, `generating`) BEFORE recursing into large nested arrays (`logs`, `messages`).
  let definedCountA = 0;
  let objectKeys: string[] | null = null;
  for (let i = 0; i < keysA.length; i += 1) {
    const k = keysA[i]!;
    const vA = objA[k];
    if (vA === undefined) continue;
    definedCountA += 1;
    if (!Object.prototype.hasOwnProperty.call(objB, k)) {
      return false;
    }
    const vB = objB[k];
    if (Object.is(vA, vB)) continue;
    if (vA === null || vB === null || typeof vA !== 'object' || typeof vB !== 'object') {
      return false;
    }
    if (!objectKeys) objectKeys = [];
    objectKeys.push(k);
  }
  let definedCountB = 0;
  for (let i = 0; i < keysB.length; i += 1) {
    if (objB[keysB[i]!] !== undefined) definedCountB += 1;
  }
  if (definedCountA !== definedCountB) return false;
  if (objectKeys) {
    for (let i = 0; i < objectKeys.length; i += 1) {
      const k = objectKeys[i]!;
      if (!areDashboardStatesEqual(objA[k], objB[k])) return false;
    }
  }
  return true;
}

function getStateSessionIdentity(state: BridgeDashboardState | null): string {
  if (!state) return '';
  const sid = state.checkpoint?.sessionId ?? '';
  const ckey = state.checkpoint?.binding.conversationKey ?? state.activeTabGemini?.conversationKey ?? '';
  const tid = state.activeTabGemini?.tabId ?? state.checkpoint?.binding.tabId ?? '';
  return `${sid}|${ckey}|${tid}`;
}

/**
 * Wraps a native-DOM dashboard app (`workbench` or `sidepanel`) to eliminate perceived click and scroll lag:
 * 1. Pointer-Press Render Guard: defers incoming background `updateState()` pushes between
 *    `pointerdown` and `pointerup`/`click`, preventing DOM updates from detaching
 *    the pressed button mid-click and silently swallowing the click event.
 * 2. Active Scroll Render Guard: briefly defers non-session-switching background `updateState()`
 *    pushes during active wheel/touch scrolling on scrollable workbench panes so scrolling stays
 *    locked to 60/120fps without main-thread contention.
 * 3. Zero-Allocation Structural Deduplication: skips redundant renders when identical state
 *    arrives back-to-back without multi-megabyte `JSON.stringify` allocations.
 * 4. Instant Optimistic Feedback: highlights segmented mode/platform buttons and applies a
 *    brief `.gcb-ux-pending` state on clicked action buttons in 0ms before async IPC resolves.
 */
export function enhanceUiResponsiveness(
  root: HTMLElement,
  app: StateUpdatableApp,
  win: Window = window,
): EnhancedUiApp {
  let activePointerDown = false;
  let activeScrollGuard = false;
  let scrollGuardStartedAt = 0;
  let pendingState: BridgeDashboardState | null = null;
  let pointerGuardTimer: ReturnType<typeof setTimeout> | null = null;
  let scrollGuardTimer: ReturnType<typeof setTimeout> | null = null;
  let lastAppliedState: BridgeDashboardState | null = null;
  const pendingButtons = new Set<HTMLElement>();

  function clearPendingButtons(): void {
    for (const btn of pendingButtons) {
      if (btn.isConnected) {
        btn.classList.remove('gcb-ux-pending');
        btn.removeAttribute('aria-busy');
      }
    }
    pendingButtons.clear();
  }

  function applyStateNow(next: BridgeDashboardState): void {
    lastAppliedState = next;
    clearPendingButtons();
    app.updateState(next);
  }

  function flushPendingStateIfReady(): void {
    if (activePointerDown || activeScrollGuard || pendingState === null) return;
    const toApply = pendingState;
    pendingState = null;
    if (lastAppliedState === null || !areDashboardStatesEqual(toApply, lastAppliedState)) {
      applyStateNow(toApply);
    }
  }

  function clearScrollGuard(flushDeferred: boolean): void {
    activeScrollGuard = false;
    scrollGuardStartedAt = 0;
    if (scrollGuardTimer !== null) {
      clearTimeout(scrollGuardTimer);
      scrollGuardTimer = null;
    }
    if (flushDeferred) {
      flushPendingStateIfReady();
    }
  }

  function clearPointerGuard(flushDeferred: boolean): void {
    activePointerDown = false;
    if (pointerGuardTimer !== null) {
      clearTimeout(pointerGuardTimer);
      pointerGuardTimer = null;
    }
    if (flushDeferred && pendingState !== null) {
      setTimeout(() => {
        if (!activePointerDown && pendingState !== null) {
          clearScrollGuard(false);
          flushPendingStateIfReady();
        }
      }, 0);
    }
  }

  const onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    if (!target || target.closest('.wb-resizer')) return;
    if (!target.closest(INTERACTIVE_SELECTOR)) return;
    activePointerDown = true;
    if (pointerGuardTimer !== null) clearTimeout(pointerGuardTimer);
    pointerGuardTimer = setTimeout(() => {
      clearPointerGuard(true);
    }, POINTER_GUARD_TIMEOUT_MS);
  };

  const onWindowPointerEnd = () => {
    if (!activePointerDown) return;
    clearPointerGuard(true);
  };

  const onUserScrollGesture = (e: Event) => {
    const target = e.target as HTMLElement | null;
    if (!target || !target.closest(SCROLLABLE_PANE_SELECTOR)) return;
    const now = Date.now();
    if (!activeScrollGuard) {
      activeScrollGuard = true;
      scrollGuardStartedAt = now;
    }
    if (scrollGuardTimer !== null) {
      clearTimeout(scrollGuardTimer);
    }
    const elapsed = now - scrollGuardStartedAt;
    const remainingCap = Math.max(0, SCROLL_GUARD_MAX_DEFER_MS - elapsed);
    const delay = pendingState !== null ? Math.min(SCROLL_GUARD_DEBOUNCE_MS, remainingCap) : SCROLL_GUARD_DEBOUNCE_MS;
    scrollGuardTimer = setTimeout(() => {
      clearScrollGuard(true);
    }, delay);
  };

  const onClickCapture = (e: MouseEvent) => {
    const target = e.target as HTMLElement | null;
    const btn = target?.closest<HTMLElement>('button');
    if (!btn || (btn as HTMLButtonElement).disabled) return;

    // 0ms optimistic highlight for segmented switches (Ask/Edit/Agent, Gemini Web/AI Studio)
    if (btn.classList.contains('wb-mode-btn')) {
      const seg = btn.closest('.wb-mode-seg');
      if (seg) {
        seg.querySelectorAll('.wb-mode-btn').forEach((n) => n.classList.remove('active'));
        btn.classList.add('active');
      }
    }

    // Brief tactile pending marker for async action buttons (cleared on next state push or timeout)
    if (
      btn.dataset.testid !== 'wb-composer-model-btn' &&
      btn.dataset.testid !== 'wb-inline-edit-model-btn' &&
      btn.dataset.testid !== 'wb-composer-add-image' &&
      btn.dataset.testid !== 'wb-inline-edit-add-image' &&
      !btn.classList.contains('wb-composer-model-btn') &&
      (btn.classList.contains('wb-btn') ||
        btn.classList.contains('gcb-btn') ||
        btn.classList.contains('wb-mode-btn') ||
        btn.classList.contains('wb-pill'))
    ) {
      btn.classList.add('gcb-ux-pending');
      btn.setAttribute('aria-busy', 'true');
      pendingButtons.add(btn);
      setTimeout(() => {
        pendingButtons.delete(btn);
        if (btn.isConnected) {
          btn.classList.remove('gcb-ux-pending');
          btn.removeAttribute('aria-busy');
        }
      }, PENDING_FALLBACK_TIMEOUT_MS);
    }
  };

  root.addEventListener('pointerdown', onPointerDown as EventListener);
  root.addEventListener('click', onClickCapture as EventListener, true);
  root.addEventListener('wheel', onUserScrollGesture, { passive: true, capture: true });
  root.addEventListener('touchmove', onUserScrollGesture, { passive: true, capture: true });
  win.addEventListener('pointerup', onWindowPointerEnd);
  win.addEventListener('pointercancel', onWindowPointerEnd);
  win.addEventListener('blur', onWindowPointerEnd);

  return {
    updateState(next: BridgeDashboardState) {
      if (
        lastAppliedState !== null &&
        pendingState === null &&
        areDashboardStatesEqual(next, lastAppliedState)
      ) {
        return;
      }

      if (activePointerDown) {
        pendingState = next;
        return;
      }

      if (activeScrollGuard) {
        const sessionChanged =
          lastAppliedState !== null &&
          getStateSessionIdentity(next) !== getStateSessionIdentity(lastAppliedState);
        const capReached =
          scrollGuardStartedAt > 0 && Date.now() - scrollGuardStartedAt >= SCROLL_GUARD_MAX_DEFER_MS;
        if (!sessionChanged && !capReached) {
          pendingState = next;
          return;
        }
        clearScrollGuard(false);
      }

      pendingState = null;
      applyStateNow(next);
    },
    dispose() {
      clearPointerGuard(false);
      clearScrollGuard(false);
      clearPendingButtons();
      root.removeEventListener('pointerdown', onPointerDown as EventListener);
      root.removeEventListener('click', onClickCapture as EventListener, true);
      root.removeEventListener('wheel', onUserScrollGesture, { capture: true });
      root.removeEventListener('touchmove', onUserScrollGesture, { capture: true });
      win.removeEventListener('pointerup', onWindowPointerEnd);
      win.removeEventListener('pointercancel', onWindowPointerEnd);
      win.removeEventListener('blur', onWindowPointerEnd);
    },
  };
}
