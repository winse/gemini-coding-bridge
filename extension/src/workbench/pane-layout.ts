export type WorkbenchPaneSide = 'left' | 'right';

export interface PersistedPaneWidths {
  leftWidthPx: number | null;
  rightWidthPx: number | null;
}

export interface PaneWidthContext {
  containerWidth: number;
  viewportWidth: number;
  showLeft: boolean;
  showRight: boolean;
}

export interface EffectivePaneWidths {
  leftVisible: boolean;
  rightVisible: boolean;
  /** True when remaining space after center (and right if visible) can fit MIN_LEFT_PANE_WIDTH_PX. */
  canDockLeft: boolean;
  /** True when container width can fit MIN_CENTER_PANE_WIDTH_PX + MIN_RIGHT_PANE_WIDTH_PX. */
  canDockRight: boolean;
  /** True when the user wants the left pane visible, but it must hide due to insufficient width. */
  leftAutoHidden: boolean;
  /** True when the user wants the right pane visible, but it must hide due to insufficient width. */
  rightAutoHidden: boolean;
  leftPx: number;
  rightPx: number;
  leftMaxPx: number;
  rightMaxPx: number;
  leftWasShrunk: boolean;
  rightWasShrunk: boolean;
  applyLeftVar: boolean;
  applyRightVar: boolean;
}

export const WORKBENCH_PANE_WIDTHS_STORAGE_KEY = 'gcb_workbench_pane_widths_v1';

export const MIN_LEFT_PANE_WIDTH_PX = 160;
export const MIN_RIGHT_PANE_WIDTH_PX = 240;
export const MIN_CENTER_PANE_WIDTH_PX = 320;

export const COMPACT_BREAKPOINT_PX = 1120;
const NARROW_RIGHT_DEFAULT_BREAKPOINT_PX = 960;

export function getDefaultLeftPaneWidth(viewportWidth: number): number {
  return viewportWidth <= COMPACT_BREAKPOINT_PX ? 196 : 248;
}

export function getDefaultRightPaneWidth(viewportWidth: number): number {
  if (viewportWidth <= NARROW_RIGHT_DEFAULT_BREAKPOINT_PX) return 280;
  if (viewportWidth <= COMPACT_BREAKPOINT_PX) return 310;
  return 396;
}

function normalizeStoredWidth(value: unknown, min: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(min, Math.round(value));
}

export function parsePersistedPaneWidths(raw: unknown): PersistedPaneWidths {
  if (!raw || typeof raw !== 'object') {
    return { leftWidthPx: null, rightWidthPx: null };
  }
  const obj = raw as Record<string, unknown>;
  return {
    leftWidthPx: normalizeStoredWidth(obj.leftWidthPx, MIN_LEFT_PANE_WIDTH_PX),
    rightWidthPx: normalizeStoredWidth(obj.rightWidthPx, MIN_RIGHT_PANE_WIDTH_PX),
  };
}

export function resolveEffectivePaneWidths(
  saved: PersistedPaneWidths,
  ctx: PaneWidthContext,
): EffectivePaneWidths {
  const viewportWidth = ctx.viewportWidth > 0 ? ctx.viewportWidth : 1280;
  const containerWidth = ctx.containerWidth > 0 ? ctx.containerWidth : viewportWidth;

  const defaultLeft = getDefaultLeftPaneWidth(viewportWidth);
  const defaultRight = getDefaultRightPaneWidth(viewportWidth);
  const desiredLeft = Math.max(MIN_LEFT_PANE_WIDTH_PX, Math.round(saved.leftWidthPx ?? defaultLeft));
  const desiredRight = Math.max(
    MIN_RIGHT_PANE_WIDTH_PX,
    Math.round(saved.rightWidthPx ?? defaultRight),
  );

  // Total horizontal space available for side panes while guaranteeing center keeps its minimum.
  const budget = Math.floor(containerWidth - MIN_CENTER_PANE_WIDTH_PX);

  // Right inspector has no artificial upper-bound cap: it may grow up to containerWidth - MIN_CENTER.
  // It only hides when even MIN_CENTER + MIN_RIGHT cannot fit in the container.
  const canDockRight = budget >= MIN_RIGHT_PANE_WIDTH_PX;
  const rightAutoHidden = ctx.showRight && !canDockRight;
  const rightVisible = ctx.showRight && canDockRight;
  const rightPx = rightVisible
    ? Math.max(MIN_RIGHT_PANE_WIDTH_PX, Math.min(desiredRight, budget))
    : 0;
  const rightWasShrunk = rightVisible && rightPx !== desiredRight;

  // Left navigation shrinks down to MIN_LEFT as space tightens, and auto-hides once remaining
  // space drops below MIN_LEFT (e.g., narrow container or very wide right inspector).
  const remainingForLeft = budget - rightPx;
  const canDockLeft = !rightAutoHidden && remainingForLeft >= MIN_LEFT_PANE_WIDTH_PX;
  const leftAutoHidden = ctx.showLeft && !canDockLeft;
  const leftVisible = ctx.showLeft && canDockLeft;
  const leftPx = leftVisible
    ? Math.max(MIN_LEFT_PANE_WIDTH_PX, Math.min(desiredLeft, remainingForLeft))
    : 0;
  const leftWasShrunk = leftVisible && leftPx !== desiredLeft;

  const leftMaxPx = Math.max(MIN_LEFT_PANE_WIDTH_PX, remainingForLeft);
  const rightMaxPx = Math.max(MIN_RIGHT_PANE_WIDTH_PX, budget);

  return {
    leftVisible,
    rightVisible,
    canDockLeft,
    canDockRight,
    leftAutoHidden,
    rightAutoHidden,
    leftPx,
    rightPx,
    leftMaxPx,
    rightMaxPx,
    leftWasShrunk,
    rightWasShrunk,
    applyLeftVar: leftVisible && (saved.leftWidthPx !== null || leftWasShrunk),
    applyRightVar: rightVisible && (saved.rightWidthPx !== null || rightWasShrunk),
  };
}

export function clampResizedPaneWidth(
  side: WorkbenchPaneSide,
  rawPx: number,
  containerWidth: number,
  otherVisiblePaneWidthPx = 0,
): number {
  const min = side === 'left' ? MIN_LEFT_PANE_WIDTH_PX : MIN_RIGHT_PANE_WIDTH_PX;
  const rounded = Math.round(rawPx);
  if (containerWidth <= 0) {
    return Math.max(min, rounded);
  }
  // Right panel is never blocked by the left navigation pane: as right widens, left shrinks to
  // MIN_LEFT_PANE_WIDTH_PX and then auto-hides, so right can expand up to containerWidth - MIN_CENTER.
  const reservedOtherPx = side === 'left' ? Math.max(0, otherVisiblePaneWidthPx) : 0;
  const upper = Math.max(
    min,
    Math.floor(containerWidth - reservedOtherPx - MIN_CENTER_PANE_WIDTH_PX),
  );
  return Math.max(min, Math.min(upper, rounded));
}

export function loadPaneWidthsSync(): PersistedPaneWidths {
  try {
    const raw = window.localStorage?.getItem(WORKBENCH_PANE_WIDTHS_STORAGE_KEY);
    if (!raw) return { leftWidthPx: null, rightWidthPx: null };
    return parsePersistedPaneWidths(JSON.parse(raw));
  } catch {
    return { leftWidthPx: null, rightWidthPx: null };
  }
}

export function loadPaneWidthsAsync(onLoaded: (widths: PersistedPaneWidths) => void): void {
  try {
    if (typeof chrome !== 'undefined' && typeof chrome.storage?.local?.get === 'function') {
      void Promise.resolve(chrome.storage.local.get(WORKBENCH_PANE_WIDTHS_STORAGE_KEY))
        .then((data) => {
          if (!data || typeof data !== 'object') return;
          const record = data as Record<string, unknown>;
          if (!(WORKBENCH_PANE_WIDTHS_STORAGE_KEY in record)) return;
          onLoaded(parsePersistedPaneWidths(record[WORKBENCH_PANE_WIDTHS_STORAGE_KEY]));
        })
        .catch(() => undefined);
    }
  } catch {
    // Extension context or storage may be unavailable
  }
}

export function savePaneWidths(widths: PersistedPaneWidths): void {
  const normalized: PersistedPaneWidths = {
    leftWidthPx: normalizeStoredWidth(widths.leftWidthPx, MIN_LEFT_PANE_WIDTH_PX),
    rightWidthPx: normalizeStoredWidth(widths.rightWidthPx, MIN_RIGHT_PANE_WIDTH_PX),
  };
  const isEmpty = normalized.leftWidthPx === null && normalized.rightWidthPx === null;

  try {
    if (window.localStorage) {
      if (isEmpty) {
        window.localStorage.removeItem(WORKBENCH_PANE_WIDTHS_STORAGE_KEY);
      } else {
        window.localStorage.setItem(WORKBENCH_PANE_WIDTHS_STORAGE_KEY, JSON.stringify(normalized));
      }
    }
  } catch {
    // Ignore SecurityError on about:blank or disabled storage
  }

  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      if (isEmpty && typeof chrome.storage.local.remove === 'function') {
        void Promise.resolve(
          chrome.storage.local.remove(WORKBENCH_PANE_WIDTHS_STORAGE_KEY),
        ).catch(() => undefined);
      } else if (typeof chrome.storage.local.set === 'function') {
        void Promise.resolve(
          chrome.storage.local.set({ [WORKBENCH_PANE_WIDTHS_STORAGE_KEY]: normalized }),
        ).catch(() => undefined);
      }
    }
  } catch {
    // Ignore invalidated extension context
  }
}
