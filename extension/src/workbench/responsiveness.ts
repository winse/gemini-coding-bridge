import { BridgeDashboardState } from '../runtime-messages';

export interface StateUpdatableApp {
  updateState(next: BridgeDashboardState): void;
}

export interface EnhancedUiApp extends StateUpdatableApp {
  dispose(): void;
}

const INTERACTIVE_SELECTOR = 'button, a, label, input, select, [role="button"]';
const POINTER_GUARD_TIMEOUT_MS = 450;
const PENDING_FALLBACK_TIMEOUT_MS = 900;

/**
 * Wraps a native-DOM dashboard app (`workbench` or `sidepanel`) to eliminate perceived click lag:
 * 1. Pointer-Press Render Guard: defers incoming background `updateState()` pushes between
 *    `pointerdown` and `pointerup`/`click`, preventing `root.replaceChildren()` from detaching
 *    the pressed button mid-click and silently swallowing the click event.
 * 2. State Fingerprint Deduplication: skips redundant full-DOM rebuilds when identical state
 *    arrives back-to-back (e.g. port broadcast + sendAction response + window focus sync).
 * 3. Instant Optimistic Feedback: highlights segmented mode/platform buttons and applies a
 *    brief `.gcb-ux-pending` state on clicked action buttons in 0ms before async IPC resolves.
 */
export function enhanceUiResponsiveness(
  root: HTMLElement,
  app: StateUpdatableApp,
  win: Window = window,
): EnhancedUiApp {
  let activePointerDown = false;
  let pendingState: BridgeDashboardState | null = null;
  let pointerGuardTimer: ReturnType<typeof setTimeout> | null = null;
  let lastAppliedSignature: string | null = null;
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

  function applyStateNow(next: BridgeDashboardState, signature: string | null): void {
    lastAppliedSignature = signature;
    clearPendingButtons();
    app.updateState(next);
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
          const toApply = pendingState;
          pendingState = null;
          let sig: string | null = null;
          try {
            sig = JSON.stringify(toApply);
          } catch {
            sig = null;
          }
          if (sig === null || sig !== lastAppliedSignature) {
            applyStateNow(toApply, sig);
          }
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
  win.addEventListener('pointerup', onWindowPointerEnd);
  win.addEventListener('pointercancel', onWindowPointerEnd);
  win.addEventListener('blur', onWindowPointerEnd);

  return {
    updateState(next: BridgeDashboardState) {
      let nextSignature: string | null = null;
      try {
        nextSignature = JSON.stringify(next);
      } catch {
        nextSignature = null;
      }

      if (
        nextSignature !== null &&
        nextSignature === lastAppliedSignature &&
        pendingState === null
      ) {
        return;
      }

      if (activePointerDown) {
        pendingState = next;
        return;
      }

      pendingState = null;
      applyStateNow(next, nextSignature);
    },
    dispose() {
      clearPointerGuard(false);
      clearPendingButtons();
      root.removeEventListener('pointerdown', onPointerDown as EventListener);
      root.removeEventListener('click', onClickCapture as EventListener, true);
      win.removeEventListener('pointerup', onWindowPointerEnd);
      win.removeEventListener('pointercancel', onWindowPointerEnd);
      win.removeEventListener('blur', onWindowPointerEnd);
    },
  };
}
