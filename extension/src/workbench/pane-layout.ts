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
export const MAX_LEFT_PANE_WIDTH_PX = 480;
export const MIN_RIGHT_PANE_WIDTH_PX = 240;
export const MAX_RIGHT_PANE_WIDTH_PX = 760;
export const MIN_CENTER_PANE_WIDTH_PX = 320;

export const COMPACT_BREAKPOINT_PX = 1120;
export const HIDE_LEFT_BREAKPOINT_PX = 960;
export const HIDE_RIGHT_BREAKPOINT_PX = 720;

export function getDefaultLeftPaneWidth(viewportWidth: number): number {
  return viewportWidth <= COMPACT_BREAKPOINT_PX ? 196 : 248;
}

export function getDefaultRightPaneWidth(viewportWidth: number): number {
  if (viewportWidth <= HIDE_LEFT_BREAKPOINT_PX) return 280;
  if (viewportWidth <= COMPACT_BREAKPOINT_PX) return 310;
  return 396;
}

function normalizeStoredWidth(value: unknown, min: number, max: number): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(min, Math.min(max, Math.round(value)));
}

export function parsePersistedPaneWidths(raw: unknown): PersistedPaneWidths {
  if (!raw || typeof raw !== 'object') {
    return { leftWidthPx: null, rightWidthPx: null };
  }
  const obj = raw as Record<string, unknown>;
  return {
    leftWidthPx: normalizeStoredWidth(
      obj.leftWidthPx,
      MIN_LEFT_PANE_WIDTH_PX,
      MAX_LEFT_PANE_WIDTH_PX,
    ),
    rightWidthPx: normalizeStoredWidth(
      obj.rightWidthPx,
      MIN_RIGHT_PANE_WIDTH_PX,
      MAX_RIGHT_PANE_WIDTH_PX,
    ),
  };
}

export function resolveEffectivePaneWidths(
  saved: PersistedPaneWidths,
  ctx: PaneWidthContext,
): EffectivePaneWidths {
  const viewportWidth = ctx.viewportWidth > 0 ? ctx.viewportWidth : 1280;
  const containerWidth = ctx.containerWidth > 0 ? ctx.containerWidth : viewportWidth;

  const leftVisible = ctx.showLeft && viewportWidth > HIDE_LEFT_BREAKPOINT_PX;
  const rightVisible = ctx.showRight && viewportWidth > HIDE_RIGHT_BREAKPOINT_PX;

  const defaultLeft = getDefaultLeftPaneWidth(viewportWidth);
  const defaultRight = getDefaultRightPaneWidth(viewportWidth);

  let leftPx = leftVisible
    ? Math.max(
        MIN_LEFT_PANE_WIDTH_PX,
        Math.min(MAX_LEFT_PANE_WIDTH_PX, Math.round(saved.leftWidthPx ?? defaultLeft)),
      )
    : 0;
  let rightPx = rightVisible
    ? Math.max(
        MIN_RIGHT_PANE_WIDTH_PX,
        Math.min(MAX_RIGHT_PANE_WIDTH_PX, Math.round(saved.rightWidthPx ?? defaultRight)),
      )
    : 0;

  const budget = containerWidth - MIN_CENTER_PANE_WIDTH_PX;
  let leftWasShrunk = false;
  let rightWasShrunk = false;

  if (leftVisible && rightVisible) {
    const excess = leftPx + rightPx - budget;
    if (excess > 0) {
      const leftSlack = Math.max(0, leftPx - MIN_LEFT_PANE_WIDTH_PX);
      const rightSlack = Math.max(0, rightPx - MIN_RIGHT_PANE_WIDTH_PX);
      const totalSlack = leftSlack + rightSlack;
      if (totalSlack > 0) {
        const ratio = Math.min(1, excess / totalSlack);
        const nextLeft = Math.max(MIN_LEFT_PANE_WIDTH_PX, Math.round(leftPx - leftSlack * ratio));
        const nextRight = Math.max(
          MIN_RIGHT_PANE_WIDTH_PX,
          Math.round(rightPx - rightSlack * ratio),
        );
        leftWasShrunk = nextLeft !== leftPx;
        rightWasShrunk = nextRight !== rightPx;
        leftPx = nextLeft;
        rightPx = nextRight;

        const residual = leftPx + rightPx - budget;
        if (residual > 0) {
          if (rightPx - residual >= MIN_RIGHT_PANE_WIDTH_PX) {
            rightPx -= residual;
            rightWasShrunk = true;
          } else if (leftPx - residual >= MIN_LEFT_PANE_WIDTH_PX) {
            leftPx -= residual;
            leftWasShrunk = true;
          }
        }
      }
    }
  } else if (leftVisible && leftPx > budget) {
    const nextLeft = Math.max(MIN_LEFT_PANE_WIDTH_PX, Math.floor(budget));
    leftWasShrunk = nextLeft !== leftPx;
    leftPx = nextLeft;
  } else if (rightVisible && rightPx > budget) {
    const nextRight = Math.max(MIN_RIGHT_PANE_WIDTH_PX, Math.floor(budget));
    rightWasShrunk = nextRight !== rightPx;
    rightPx = nextRight;
  }

  const leftMaxPx = leftVisible
    ? Math.max(
        MIN_LEFT_PANE_WIDTH_PX,
        Math.min(MAX_LEFT_PANE_WIDTH_PX, Math.floor(budget - (rightVisible ? rightPx : 0))),
      )
    : MAX_LEFT_PANE_WIDTH_PX;

  const rightMaxPx = rightVisible
    ? Math.max(
        MIN_RIGHT_PANE_WIDTH_PX,
        Math.min(MAX_RIGHT_PANE_WIDTH_PX, Math.floor(budget - (leftVisible ? leftPx : 0))),
      )
    : MAX_RIGHT_PANE_WIDTH_PX;

  return {
    leftVisible,
    rightVisible,
    leftPx,
    rightPx,
    leftMaxPx,
    rightMaxPx,
    leftWasShrunk,
    rightWasShrunk,
    applyLeftVar: saved.leftWidthPx !== null || leftWasShrunk,
    applyRightVar: saved.rightWidthPx !== null || rightWasShrunk,
  };
}

export function clampResizedPaneWidth(
  side: WorkbenchPaneSide,
  rawPx: number,
  containerWidth: number,
  otherVisiblePaneWidthPx: number,
): number {
  const min = side === 'left' ? MIN_LEFT_PANE_WIDTH_PX : MIN_RIGHT_PANE_WIDTH_PX;
  const max = side === 'left' ? MAX_LEFT_PANE_WIDTH_PX : MAX_RIGHT_PANE_WIDTH_PX;
  const budget =
    containerWidth > 0
      ? Math.floor(containerWidth - otherVisiblePaneWidthPx - MIN_CENTER_PANE_WIDTH_PX)
      : max;
  const upper = Math.max(min, Math.min(max, budget));
  return Math.max(min, Math.min(upper, Math.round(rawPx)));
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
    leftWidthPx: normalizeStoredWidth(
      widths.leftWidthPx,
      MIN_LEFT_PANE_WIDTH_PX,
      MAX_LEFT_PANE_WIDTH_PX,
    ),
    rightWidthPx: normalizeStoredWidth(
      widths.rightWidthPx,
      MIN_RIGHT_PANE_WIDTH_PX,
      MAX_RIGHT_PANE_WIDTH_PX,
    ),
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
