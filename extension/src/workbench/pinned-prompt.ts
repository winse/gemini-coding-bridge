import { isLongUserPrompt } from './timeline';

export interface PinnedTurnMetrics {
  /** Stable identifier for the turn (typically user message id or fallback turn key). */
  key: string;
  /** 1-based index among turns that have a user prompt. */
  turnIndex: number;
  /** Total number of turns that have a user prompt in the conversation. */
  totalTurns: number;
  /** Full raw user prompt text (preserving newlines & markdown). */
  rawText: string;
  /** Single-line collapsed summary text for the compact pinned bar. */
  previewText: string;
  /** Number of attached image thumbnails / file chips on this user prompt. */
  attachmentCount: number;
  /** True while the inline message editor is open on this user prompt. */
  isEditing: boolean;
  /** Turn section bounding box top in viewport coordinates. */
  turnTop: number;
  /** Turn section bounding box bottom in viewport coordinates. */
  turnBottom: number;
  /** User prompt bubble bounding box top in viewport coordinates. */
  promptTop: number;
  /** User prompt bubble bounding box bottom in viewport coordinates. */
  promptBottom: number;
}

export interface PinnedPromptResolution {
  key: string;
  turnIndex: number;
  totalTurns: number;
  rawText: string;
  previewText: string;
  attachmentCount: number;
  /** True when the prompt spans multiple lines or is predicted to exceed a compact line. */
  isInherentlyExpandable: boolean;
  /** Negative Y translation (px) that smoothly pushes the bar up when the next turn approaches. */
  pushOffsetPx: number;
}

export interface ResolvePinnedTurnPromptInput {
  viewportTop: number;
  streamInnerBottom: number;
  barHeight: number;
  turns: readonly PinnedTurnMetrics[];
}

/**
 * Trigger pinning once at most this many pixels of the user bubble's bottom padding remain
 * inside the top edge of `.wb-stream` (at that point the bubble's text has already left view).
 */
export const PIN_TRIGGER_SLOP_PX = 12;

/** Minimum visible answer height below the viewport top required to keep the last turn pinned. */
export const LAST_TURN_MIN_REMAINING_PX = 48;

/** Minimum total answer height below the user bubble before a turn qualifies for pinning (avoids flicker on trivial 1-line replies). */
export const MIN_PINNABLE_ANSWER_HEIGHT_PX = 72;

/** Minimum clearance between the bottom of the pinned bar and the next turn's top edge. */
export const NEXT_TURN_GAP_PX = 12;

/** Normalize a raw user prompt into a clean single-line summary for the collapsed pinned bar. */
export function formatPinnedPromptPreview(rawText: string): string {
  return rawText.replace(/\s+/g, ' ').trim();
}

/** Predict whether a prompt should show the expand toggle even before horizontal width measurement. */
export function isPromptInherentlyExpandable(rawText: string): boolean {
  const trimmed = rawText.trim();
  if (!trimmed) return false;
  return trimmed.includes('\n') || isLongUserPrompt(trimmed);
}

/**
 * Resolves which conversation turn's user prompt (if any) should be pinned at the top of
 * the chat stream viewport, along with a smooth push-up offset as the next turn arrives.
 */
export function resolvePinnedTurnPrompt(
  input: ResolvePinnedTurnPromptInput,
): PinnedPromptResolution | null {
  const { viewportTop, streamInnerBottom, barHeight, turns } = input;
  if (turns.length === 0) return null;

  const effectiveBarHeight = Math.max(36, Number.isFinite(barHeight) ? barHeight : 42);
  const clearance = effectiveBarHeight + NEXT_TURN_GAP_PX;

  let matched: PinnedPromptResolution | null = null;

  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i]!;
    const isLastTurn = i === turns.length - 1;
    const nextTurnTop = isLastTurn ? null : turns[i + 1]!.turnTop;
    const effectiveBottom = isLastTurn
      ? Math.max(turn.turnBottom, streamInnerBottom)
      : turn.turnBottom;

    if (!turn.rawText.trim() || turn.isEditing) continue;
    if (turn.promptBottom <= turn.promptTop) continue;
    if (effectiveBottom <= turn.turnTop) continue;
    if (effectiveBottom - turn.promptBottom < MIN_PINNABLE_ANSWER_HEIGHT_PX) continue;

    // Only pin once the user's bubble has genuinely scrolled past the top of the viewport.
    const promptScrolledOffTop =
      turn.promptTop < viewportTop && turn.promptBottom <= viewportTop + PIN_TRIGGER_SLOP_PX;
    if (!promptScrolledOffTop) continue;

    // Ensure there is still visible turn space before the next turn reaches the top edge
    // (including the flex gap between turns so the push-up glide finishes cleanly off-screen).
    const hasRemainingTurnArea =
      nextTurnTop !== null
        ? nextTurnTop > viewportTop + 4
        : effectiveBottom > viewportTop + LAST_TURN_MIN_REMAINING_PX;
    if (!hasRemainingTurnArea) continue;

    let pushOffsetPx = 0;
    if (nextTurnTop !== null && nextTurnTop < viewportTop + clearance) {
      pushOffsetPx = Math.max(
        -(clearance + 16),
        Math.round(nextTurnTop - (viewportTop + clearance)),
      );
    }

    matched = {
      key: turn.key,
      turnIndex: turn.turnIndex,
      totalTurns: turn.totalTurns,
      rawText: turn.rawText,
      previewText: turn.previewText || formatPinnedPromptPreview(turn.rawText),
      attachmentCount: turn.attachmentCount,
      isInherentlyExpandable: isPromptInherentlyExpandable(turn.rawText),
      pushOffsetPx,
    };
  }

  return matched;
}

/**
 * Binary-searches monotonically ordered `.wb-turn` sections to find the rightmost turn
 * whose top edge is strictly above `viewportTop` in O(1) at the bottom and O(log N) mid-thread,
 * avoiding layout reads inside off-screen `content-visibility: auto` historical turns.
 */
export function findCandidateTurnIndex(
  turnEls: readonly HTMLElement[],
  viewportTop: number,
): number {
  const count = turnEls.length;
  if (count === 0) return -1;

  // Fast path: user is almost always reading or streaming at the final turn.
  const lastIdx = count - 1;
  if (turnEls[lastIdx]!.getBoundingClientRect().top < viewportTop) {
    return lastIdx;
  }

  let lo = 0;
  let hi = lastIdx - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const top = turnEls[mid]!.getBoundingClientRect().top;
    if (top < viewportTop) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return candidate;
}

export interface StreamPinnedPromptReadResult {
  resolution: PinnedPromptResolution;
  targetPromptEl: HTMLElement;
}

function findTurnPromptElement(turnEl: HTMLElement): HTMLElement | null {
  for (let i = 0; i < turnEl.children.length; i += 1) {
    const child = turnEl.children[i] as HTMLElement;
    if (child.dataset.turnPrompt === '1') {
      return child;
    }
  }
  // Fallback for older/custom DOM fixtures that don't stamp `data-turn-prompt`.
  for (let i = 0; i < turnEl.children.length; i += 1) {
    const child = turnEl.children[i] as HTMLElement;
    if (child.classList.contains('wb-msg-user') && child.querySelector('.wb-user-bubble')) {
      return child;
    }
  }
  return null;
}

function extractPromptRawText(promptEl: HTMLElement): string {
  const fromDataset = promptEl.dataset.rawUserText;
  if (typeof fromDataset === 'string' && fromDataset.trim().length > 0) {
    return fromDataset.trim();
  }
  const bubble = promptEl.querySelector<HTMLElement>('.wb-user-bubble');
  const fromBubble = bubble?.dataset.rawUserText;
  if (typeof fromBubble === 'string' && fromBubble.trim().length > 0) {
    return fromBubble.trim();
  }
  const content = promptEl.querySelector<HTMLElement>('.wb-user-bubble-content');
  return (content?.textContent ?? bubble?.textContent ?? '').trim();
}

/**
 * Inspects only the active `.wb-turn` straddling the top edge of `.wb-stream` (plus the
 * immediately following turn, if any) and resolves the pinned prompt state + scroll target.
 */
export function readPinnedPromptFromStream(
  stream: HTMLElement,
  streamInner: HTMLElement,
  barHeight: number,
): StreamPinnedPromptReadResult | null {
  const turnEls: HTMLElement[] = [];
  for (let i = 0; i < streamInner.children.length; i += 1) {
    const child = streamInner.children[i] as HTMLElement;
    if (child.dataset.testid === 'wb-turn' || child.classList.contains('wb-turn')) {
      turnEls.push(child);
    }
  }
  if (turnEls.length === 0) return null;

  const viewportTop = stream.getBoundingClientRect().top;
  const candidateIdx = findCandidateTurnIndex(turnEls, viewportTop);
  if (candidateIdx < 0) return null;

  const candidateTurn = turnEls[candidateIdx]!;
  const promptEl = findTurnPromptElement(candidateTurn);
  if (!promptEl) return null;

  const rawText = extractPromptRawText(promptEl);
  if (!rawText) return null;

  const bubbleEl = promptEl.querySelector<HTMLElement>('.wb-user-bubble');
  const isEditing = Boolean(
    promptEl.querySelector('.wb-inline-edit-box') || bubbleEl?.dataset.gcbEditing === '1',
  );
  if (isEditing) return null;

  const turnRect = candidateTurn.getBoundingClientRect();
  const promptRect = (bubbleEl && !bubbleEl.hidden ? bubbleEl : promptEl).getBoundingClientRect();
  const streamInnerBottom = streamInner.getBoundingClientRect().bottom;

  const parsedTurnIdx = Number.parseInt(candidateTurn.dataset.promptTurnIndex ?? '', 10);
  const parsedTurnTotal = Number.parseInt(streamInner.dataset.promptTurnTotal ?? '', 10);
  const turnIndex =
    Number.isFinite(parsedTurnIdx) && parsedTurnIdx > 0 ? parsedTurnIdx : candidateIdx + 1;
  const totalTurns =
    Number.isFinite(parsedTurnTotal) && parsedTurnTotal >= turnIndex
      ? parsedTurnTotal
      : Math.max(turnEls.length, turnIndex);

  const attachmentCount = promptEl.querySelectorAll(
    '.wb-bubble-img-thumb, [data-testid="wb-user-bubble-file-chip"]',
  ).length;

  const key = promptEl.dataset.msgId || candidateTurn.dataset.turnKey || `turn-${turnIndex}`;

  const metrics: PinnedTurnMetrics[] = [
    {
      key,
      turnIndex,
      totalTurns,
      rawText,
      previewText: formatPinnedPromptPreview(rawText),
      attachmentCount,
      isEditing,
      turnTop: turnRect.top,
      turnBottom: turnRect.bottom,
      promptTop: promptRect.top,
      promptBottom: promptRect.bottom,
    },
  ];

  // Include the immediately following turn solely as a boundary so push-up & handoff work cleanly.
  if (candidateIdx + 1 < turnEls.length) {
    const nextTurnEl = turnEls[candidateIdx + 1]!;
    const nextRect = nextTurnEl.getBoundingClientRect();
    metrics.push({
      key: `__next_${candidateIdx + 1}`,
      turnIndex: turnIndex + 1,
      totalTurns,
      rawText: '',
      previewText: '',
      attachmentCount: 0,
      isEditing: false,
      turnTop: nextRect.top,
      turnBottom: nextRect.bottom,
      promptTop: nextRect.top,
      promptBottom: nextRect.top,
    });
  }

  const resolution = resolvePinnedTurnPrompt({
    viewportTop,
    streamInnerBottom,
    barHeight,
    turns: metrics,
  });
  if (!resolution) return null;

  return {
    resolution,
    targetPromptEl: promptEl,
  };
}
