/**
 * Pure state machine & geometry/budget planner for Workbench long-screenshot sharing.
 *
 * Strictly DOM-independent so every scroll-expansion, boundary-wheel, edge-drag,
 * DPR budget, and tile-slicing invariant can be exhaustively unit-tested.
 */

export const SHARE_VERTICAL_PADDING_PX = 20;
export const SHARE_REVEAL_THRESHOLD_PX = 36;
export const SHARE_WHEEL_BOUNDARY_THRESHOLD_PX = 40;
export const SHARE_MIN_CROP_WIDTH_PX = 240;
export const SHARE_MIN_CROP_HEIGHT_PX = 64;

/**
 * Output pixel ceilings:
 * - 16,000,000 px sits cleanly below ImageSplice's 16.8 Mpx auto-downscale threshold.
 * - 16,000 px height stays safely below Chromium Skia's 16,384 px 2D canvas cap.
 */
export const SHARE_MAX_OUTPUT_PIXELS = 16_000_000;
export const SHARE_MAX_OUTPUT_HEIGHT_PX = 16_000;
export const SHARE_MAX_OUTPUT_WIDTH_PX = 4_096;
export const SHARE_TILE_CSS_HEIGHT_PX = 2_400;

export interface ShareTurnRect {
  index: number;
  turnKey: string;
  /** Top offset relative to `.wb-stream` scroll-content top (px). */
  top: number;
  /** Bottom offset relative to `.wb-stream` scroll-content top (px). */
  bottom: number;
}

export interface ShareSelectionState {
  anchorIndex: number;
  startIndex: number;
  endIndex: number;
  /** Full workbench stream content width (`stream.clientWidth`, px). */
  captureWidthPx: number;
  cropLeftPx: number;
  cropRightPx: number;
  /** Optional inward trim from the natural top of `turns[startIndex]` (px, >= 0). */
  topTrimPx: number;
  /** Optional inward trim from the natural bottom of `turns[endIndex]` (px, >= 0). */
  bottomTrimPx: number;
}

export interface ShareContentBounds {
  naturalTopPx: number;
  naturalBottomPx: number;
  topPx: number;
  bottomPx: number;
  leftPx: number;
  rightPx: number;
  widthPx: number;
  heightPx: number;
}

export interface ShareVisibleFrame {
  leftPx: number;
  widthPx: number;
  visTopPx: number;
  visBottomPx: number;
  visHeightPx: number;
  hiddenAbovePx: number;
  hiddenBelowPx: number;
  totalCssWidthPx: number;
  totalCssHeightPx: number;
  turnCount: number;
  isEmptyViewportSlice: boolean;
}

export interface ShareExpansionResult {
  state: ShareSelectionState;
  expandedDirection: 'up' | 'down' | null;
  addedCount: number;
}

export interface ShareBoundaryWheelResult extends ShareExpansionResult {
  nextAccumulatedDeltaY: number;
}

export interface ShareRenderBudget {
  cssWidth: number;
  cssHeight: number;
  preferredScale: number;
  effectiveScale: number;
  outWidth: number;
  outHeight: number;
  downscaled: boolean;
}

export interface ShareTileSlice {
  index: number;
  srcTopCss: number;
  cssHeight: number;
  destTopPx: number;
  destHeightPx: number;
}

function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  if (max < min) return min;
  return Math.max(min, Math.min(max, val));
}

function revealThresholdForTurn(turn: ShareTurnRect): number {
  const height = Math.max(0, turn.bottom - turn.top);
  return Math.min(SHARE_REVEAL_THRESHOLD_PX, Math.max(8, height * 0.4));
}

export function createInitialShareSelection(
  anchorIndex: number,
  turnCount: number,
  captureWidthPx: number,
): ShareSelectionState {
  const safeCount = Math.max(1, Math.floor(turnCount));
  const safeAnchor = clamp(Math.floor(anchorIndex), 0, safeCount - 1);
  const safeWidth = Math.max(1, Math.round(captureWidthPx));
  return {
    anchorIndex: safeAnchor,
    startIndex: safeAnchor,
    endIndex: safeAnchor,
    captureWidthPx: safeWidth,
    cropLeftPx: 0,
    cropRightPx: safeWidth,
    topTrimPx: 0,
    bottomTrimPx: 0,
  };
}

export function resetShareSelection(
  state: ShareSelectionState,
  turnCount: number,
  captureWidthPx = state.captureWidthPx,
): ShareSelectionState {
  return createInitialShareSelection(state.anchorIndex, turnCount, captureWidthPx);
}

export function updateShareCaptureWidth(
  state: ShareSelectionState,
  nextCaptureWidthPx: number,
): ShareSelectionState {
  const safeWidth = Math.max(1, Math.round(nextCaptureWidthPx));
  if (safeWidth === state.captureWidthPx) return state;
  const wasFullWidth =
    state.cropLeftPx <= 0.5 && Math.abs(state.cropRightPx - state.captureWidthPx) <= 0.5;
  if (wasFullWidth) {
    return {
      ...state,
      captureWidthPx: safeWidth,
      cropLeftPx: 0,
      cropRightPx: safeWidth,
    };
  }
  const minW = Math.min(SHARE_MIN_CROP_WIDTH_PX, safeWidth);
  const left = clamp(state.cropLeftPx, 0, Math.max(0, safeWidth - minW));
  const right = clamp(state.cropRightPx, left + minW, safeWidth);
  return {
    ...state,
    captureWidthPx: safeWidth,
    cropLeftPx: left,
    cropRightPx: right,
  };
}

export function isShareSelectionModified(state: ShareSelectionState): boolean {
  return (
    state.startIndex !== state.anchorIndex ||
    state.endIndex !== state.anchorIndex ||
    state.topTrimPx > 0.5 ||
    state.bottomTrimPx > 0.5 ||
    state.cropLeftPx > 0.5 ||
    Math.abs(state.cropRightPx - state.captureWidthPx) > 0.5
  );
}

export function computeShareContentBounds(
  state: ShareSelectionState,
  turns: readonly ShareTurnRect[],
  contentHeightPx?: number,
): ShareContentBounds {
  const safeWidth = Math.max(1, state.captureWidthPx);
  const leftPx = clamp(state.cropLeftPx, 0, safeWidth - 1);
  const rightPx = clamp(state.cropRightPx, leftPx + 1, safeWidth);
  if (turns.length === 0) {
    return {
      naturalTopPx: 0,
      naturalBottomPx: SHARE_MIN_CROP_HEIGHT_PX,
      topPx: 0,
      bottomPx: SHARE_MIN_CROP_HEIGHT_PX,
      leftPx,
      rightPx,
      widthPx: rightPx - leftPx,
      heightPx: SHARE_MIN_CROP_HEIGHT_PX,
    };
  }

  const startIdx = clamp(state.startIndex, 0, turns.length - 1);
  const endIdx = clamp(state.endIndex, startIdx, turns.length - 1);
  const firstTurn = turns[startIdx]!;
  const lastTurn = turns[endIdx]!;
  const maxContentHeight =
    typeof contentHeightPx === 'number' && Number.isFinite(contentHeightPx) && contentHeightPx > 0
      ? contentHeightPx
      : lastTurn.bottom + SHARE_VERTICAL_PADDING_PX;

  const naturalTopPx = Math.max(0, firstTurn.top - SHARE_VERTICAL_PADDING_PX);
  const naturalBottomPx = Math.min(
    maxContentHeight,
    Math.max(naturalTopPx + 1, lastTurn.bottom + SHARE_VERTICAL_PADDING_PX),
  );
  const naturalHeight = Math.max(1, naturalBottomPx - naturalTopPx);
  const minHeight = Math.min(SHARE_MIN_CROP_HEIGHT_PX, naturalHeight);

  const safeTopTrim = clamp(state.topTrimPx, 0, Math.max(0, naturalHeight - minHeight));
  const safeBottomTrim = clamp(
    state.bottomTrimPx,
    0,
    Math.max(0, naturalHeight - safeTopTrim - minHeight),
  );

  const topPx = naturalTopPx + safeTopTrim;
  const bottomPx = naturalBottomPx - safeBottomTrim;
  return {
    naturalTopPx,
    naturalBottomPx,
    topPx,
    bottomPx,
    leftPx,
    rightPx,
    widthPx: Math.max(1, rightPx - leftPx),
    heightPx: Math.max(1, bottomPx - topPx),
  };
}

export function computeShareVisibleFrame(
  state: ShareSelectionState,
  turns: readonly ShareTurnRect[],
  scrollTop: number,
  viewportHeight: number,
  contentHeightPx?: number,
): ShareVisibleFrame {
  const bounds = computeShareContentBounds(state, turns, contentHeightPx);
  const safeVpH = Math.max(1, viewportHeight);
  const relTop = bounds.topPx - scrollTop;
  const relBottom = bounds.bottomPx - scrollTop;
  const visTopPx = clamp(relTop, 0, safeVpH);
  const visBottomPx = clamp(relBottom, 0, safeVpH);
  const visHeightPx = Math.max(0, visBottomPx - visTopPx);
  const hiddenAbovePx = Math.max(0, Math.round(scrollTop - bounds.topPx));
  const hiddenBelowPx = Math.max(0, Math.round(bounds.bottomPx - (scrollTop + safeVpH)));
  const turnCount =
    turns.length === 0
      ? 0
      : Math.max(
          1,
          clamp(state.endIndex, 0, turns.length - 1) -
            clamp(state.startIndex, 0, turns.length - 1) +
            1,
        );

  return {
    leftPx: bounds.leftPx,
    widthPx: bounds.widthPx,
    visTopPx,
    visBottomPx,
    visHeightPx,
    hiddenAbovePx,
    hiddenBelowPx,
    totalCssWidthPx: Math.round(bounds.widthPx),
    totalCssHeightPx: Math.round(bounds.heightPx),
    turnCount,
    isEmptyViewportSlice: visHeightPx < 2,
  };
}

/**
 * Automatically expands the selected turn range as the user actively scrolls upward or downward.
 *
 * Key guarantees:
 * - Never auto-expands on static mount (requires `|delta| >= 1`).
 * - Scrolling up only inspects turns above `startIndex`; scrolling down only inspects turns below `endIndex`.
 * - Monotonic accumulation: scrolling down after scrolling up never drops already-included upper turns.
 */
export function reconcileScrollExpansion(
  state: ShareSelectionState,
  turns: readonly ShareTurnRect[],
  params: {
    prevScrollTop: number;
    nextScrollTop: number;
    viewportHeight: number;
  },
): ShareExpansionResult {
  if (turns.length === 0) {
    return { state, expandedDirection: null, addedCount: 0 };
  }
  const delta = params.nextScrollTop - params.prevScrollTop;
  if (Math.abs(delta) < 1) {
    return { state, expandedDirection: null, addedCount: 0 };
  }

  const viewportTop = params.nextScrollTop;
  const viewportBottom = params.nextScrollTop + Math.max(1, params.viewportHeight);
  const curStart = clamp(state.startIndex, 0, turns.length - 1);
  const curEnd = clamp(state.endIndex, curStart, turns.length - 1);

  if (delta < -1 && curStart > 0) {
    let nextStart = curStart;
    for (let i = curStart - 1; i >= 0; i -= 1) {
      const turn = turns[i]!;
      const threshold = revealThresholdForTurn(turn);
      if (turn.bottom > viewportTop + threshold) {
        nextStart = i;
      } else {
        break;
      }
    }
    if (nextStart < curStart) {
      return {
        state: {
          ...state,
          startIndex: nextStart,
          topTrimPx: 0,
        },
        expandedDirection: 'up',
        addedCount: curStart - nextStart,
      };
    }
  } else if (delta > 1 && curEnd < turns.length - 1) {
    let nextEnd = curEnd;
    for (let i = curEnd + 1; i < turns.length; i += 1) {
      const turn = turns[i]!;
      const threshold = revealThresholdForTurn(turn);
      if (turn.top < viewportBottom - threshold) {
        nextEnd = i;
      } else {
        break;
      }
    }
    if (nextEnd > curEnd) {
      return {
        state: {
          ...state,
          endIndex: nextEnd,
          bottomTrimPx: 0,
        },
        expandedDirection: 'down',
        addedCount: nextEnd - curEnd,
      };
    }
  }

  return { state, expandedDirection: null, addedCount: 0 };
}

/**
 * Fallback expansion for short conversations (where `scrollHeight <= viewportHeight`) or when
 * the stream is already pinned at top/bottom so native `scroll` events cannot fire further.
 */
export function reconcileBoundaryWheelExpansion(
  state: ShareSelectionState,
  turns: readonly ShareTurnRect[],
  params: {
    scrollTop: number;
    viewportHeight: number;
    scrollHeight: number;
    wheelDeltaY: number;
    accumulatedDeltaY: number;
  },
): ShareBoundaryWheelResult {
  if (turns.length <= 1 || !Number.isFinite(params.wheelDeltaY) || params.wheelDeltaY === 0) {
    return { state, expandedDirection: null, addedCount: 0, nextAccumulatedDeltaY: 0 };
  }

  const curStart = clamp(state.startIndex, 0, turns.length - 1);
  const curEnd = clamp(state.endIndex, curStart, turns.length - 1);
  const atTop = params.scrollTop <= 1;
  const atBottom = params.scrollTop + params.viewportHeight >= params.scrollHeight - 1;

  if (params.wheelDeltaY < 0 && atTop && curStart > 0) {
    const base = params.accumulatedDeltaY < 0 ? params.accumulatedDeltaY : 0;
    const nextAcc = base + params.wheelDeltaY;
    if (nextAcc <= -SHARE_WHEEL_BOUNDARY_THRESHOLD_PX) {
      return {
        state: {
          ...state,
          startIndex: curStart - 1,
          topTrimPx: 0,
        },
        expandedDirection: 'up',
        addedCount: 1,
        nextAccumulatedDeltaY: 0,
      };
    }
    return { state, expandedDirection: null, addedCount: 0, nextAccumulatedDeltaY: nextAcc };
  }

  if (params.wheelDeltaY > 0 && atBottom && curEnd < turns.length - 1) {
    const base = params.accumulatedDeltaY > 0 ? params.accumulatedDeltaY : 0;
    const nextAcc = base + params.wheelDeltaY;
    if (nextAcc >= SHARE_WHEEL_BOUNDARY_THRESHOLD_PX) {
      return {
        state: {
          ...state,
          endIndex: curEnd + 1,
          bottomTrimPx: 0,
        },
        expandedDirection: 'down',
        addedCount: 1,
        nextAccumulatedDeltaY: 0,
      };
    }
    return { state, expandedDirection: null, addedCount: 0, nextAccumulatedDeltaY: nextAcc };
  }

  return { state, expandedDirection: null, addedCount: 0, nextAccumulatedDeltaY: 0 };
}

/**
 * Applies top or bottom green-handle dragging in stream-content Y coordinates.
 * Automatically expands or shrinks `startIndex`/`endIndex` across turn boundaries and preserves
 * pixel-accurate trim within the boundary turn.
 */
export function applyVerticalEdgeDrag(
  state: ShareSelectionState,
  turns: readonly ShareTurnRect[],
  edge: 'top' | 'bottom',
  targetContentY: number,
  contentHeightPx?: number,
): ShareSelectionState {
  if (turns.length === 0) return state;
  const curBounds = computeShareContentBounds(state, turns, contentHeightPx);
  const maxContentHeight =
    typeof contentHeightPx === 'number' && Number.isFinite(contentHeightPx) && contentHeightPx > 0
      ? contentHeightPx
      : turns[turns.length - 1]!.bottom + SHARE_VERTICAL_PADDING_PX;

  if (edge === 'top') {
    const maxAllowedTop = curBounds.bottomPx - SHARE_MIN_CROP_HEIGHT_PX;
    const clampedY = clamp(targetContentY, 0, Math.max(0, maxAllowedTop));
    let nextStart = state.endIndex;
    for (let i = 0; i <= state.endIndex; i += 1) {
      const turn = turns[i]!;
      const turnNaturalBottom = Math.min(maxContentHeight, turn.bottom + SHARE_VERTICAL_PADDING_PX);
      if (clampedY < turnNaturalBottom - 8) {
        nextStart = i;
        break;
      }
    }
    const startTurn = turns[nextStart]!;
    const naturalTop = Math.max(0, startTurn.top - SHARE_VERTICAL_PADDING_PX);
    const nextTopTrim = Math.max(0, clampedY - naturalTop);
    return {
      ...state,
      startIndex: nextStart,
      topTrimPx: nextTopTrim,
    };
  }

  const minAllowedBottom = curBounds.topPx + SHARE_MIN_CROP_HEIGHT_PX;
  const clampedY = clamp(targetContentY, minAllowedBottom, maxContentHeight);
  let nextEnd = state.startIndex;
  for (let i = turns.length - 1; i >= state.startIndex; i -= 1) {
    const turn = turns[i]!;
    const turnNaturalTop = Math.max(0, turn.top - SHARE_VERTICAL_PADDING_PX);
    if (clampedY > turnNaturalTop + 8) {
      nextEnd = i;
      break;
    }
  }
  const endTurn = turns[nextEnd]!;
  const naturalBottom = Math.min(maxContentHeight, endTurn.bottom + SHARE_VERTICAL_PADDING_PX);
  const nextBottomTrim = Math.max(0, naturalBottom - clampedY);
  return {
    ...state,
    endIndex: nextEnd,
    bottomTrimPx: nextBottomTrim,
  };
}

export function applyHorizontalEdgeDrag(
  state: ShareSelectionState,
  edge: 'left' | 'right',
  targetX: number,
): ShareSelectionState {
  const safeWidth = Math.max(1, state.captureWidthPx);
  const minW = Math.min(SHARE_MIN_CROP_WIDTH_PX, safeWidth);
  if (edge === 'left') {
    const nextLeft = Math.round(clamp(targetX, 0, Math.max(0, state.cropRightPx - minW)));
    return { ...state, cropLeftPx: nextLeft };
  }
  const nextRight = Math.round(clamp(targetX, Math.min(safeWidth, state.cropLeftPx + minW), safeWidth));
  return { ...state, cropRightPx: nextRight };
}

export function computeShareRenderBudget(
  cssWidth: number,
  cssHeight: number,
  devicePixelRatio = 1,
): ShareRenderBudget {
  const safeW = Math.max(1, Math.round(cssWidth));
  const safeH = Math.max(1, Math.round(cssHeight));
  const rawDpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const preferredScale = clamp(rawDpr, 1.5, 2);

  const widthCapScale = SHARE_MAX_OUTPUT_WIDTH_PX / safeW;
  const heightCapScale = SHARE_MAX_OUTPUT_HEIGHT_PX / safeH;
  const areaCapScale = Math.sqrt(SHARE_MAX_OUTPUT_PIXELS / (safeW * safeH));

  const cappedScale = Math.min(preferredScale, widthCapScale, heightCapScale, areaCapScale);
  const effectiveScale = Math.max(0.5, Math.min(preferredScale, cappedScale));

  let outWidth = Math.max(1, Math.round(safeW * effectiveScale));
  let outHeight = Math.max(1, Math.round(safeH * effectiveScale));

  // Final integer guard against rounding overshoot above hard caps
  if (outWidth > SHARE_MAX_OUTPUT_WIDTH_PX) {
    outWidth = SHARE_MAX_OUTPUT_WIDTH_PX;
  }
  if (outHeight > SHARE_MAX_OUTPUT_HEIGHT_PX) {
    outHeight = SHARE_MAX_OUTPUT_HEIGHT_PX;
  }
  if (outWidth * outHeight > SHARE_MAX_OUTPUT_PIXELS) {
    const shrink = Math.sqrt(SHARE_MAX_OUTPUT_PIXELS / (outWidth * outHeight));
    outWidth = Math.max(1, Math.floor(outWidth * shrink));
    outHeight = Math.max(1, Math.floor(outHeight * shrink));
  }

  return {
    cssWidth: safeW,
    cssHeight: safeH,
    preferredScale,
    effectiveScale,
    outWidth,
    outHeight,
    downscaled: effectiveScale < preferredScale - 0.01,
  };
}

/**
 * Slices a tall capture into vertical CSS bands with contiguous integer destination rows
 * so tiled `<foreignObject>` rasterization stays fast and seam-free.
 */
export function planShareRenderTiles(
  cssHeight: number,
  outHeight: number,
  maxTileCssHeight = SHARE_TILE_CSS_HEIGHT_PX,
): ShareTileSlice[] {
  const safeCssH = Math.max(1, Math.round(cssHeight));
  const safeOutH = Math.max(1, Math.round(outHeight));
  const tileCssLimit = Math.max(256, Math.round(maxTileCssHeight));

  const slices: ShareTileSlice[] = [];
  let cursorCss = 0;
  let prevDestBottom = 0;
  let idx = 0;

  while (cursorCss < safeCssH) {
    const nextCss = Math.min(safeCssH, cursorCss + tileCssLimit);
    const tileCssH = nextCss - cursorCss;
    const destBottom =
      nextCss >= safeCssH ? safeOutH : Math.round((nextCss / safeCssH) * safeOutH);
    const destHeightPx = Math.max(1, destBottom - prevDestBottom);
    slices.push({
      index: idx,
      srcTopCss: cursorCss,
      cssHeight: tileCssH,
      destTopPx: prevDestBottom,
      destHeightPx,
    });
    cursorCss = nextCss;
    prevDestBottom = destBottom;
    idx += 1;
  }

  return slices;
}
