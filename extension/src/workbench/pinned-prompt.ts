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
  /** Number of attached image thumbnails / file chips on this user prompt. */
  attachmentCount: number;
  /** True while the inline message editor is open on this user prompt. */
  isEditing: boolean;
  /** True when the original bubble in the stream is currently expanded (`is-collapsible.is-expanded`). */
  isOriginalExpanded?: boolean;
  /** True when the original bubble contains image thumbnails taller than a compact pinned bubble. */
  hasImageThumbs?: boolean;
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
  attachmentCount: number;
  /** True when the prompt exceeds ~3 lines and should show the `展开更多` toggle inside the bubble. */
  isCollapsible: boolean;
  /** Negative Y translation (px) that smoothly pushes the pinned bubble up as the next turn arrives. */
  pushOffsetPx: number;
}

export interface ResolvePinnedTurnPromptInput {
  viewportTop: number;
  streamInnerBottom: number;
  barHeight: number;
  turns: readonly PinnedTurnMetrics[];
}

/** Vertical offset (px) from the top edge of `.wb-stream` where the pinned user bubble rests. */
export const PIN_TOP_OFFSET_PX = 10;

/**
 * Maximum height of an original bubble that matches the pinned bubble's collapsed height and can
 * therefore hand off seamlessly right at `promptTop <= viewportTop + PIN_TOP_OFFSET_PX`.
 */
export const SEAMLESS_MAX_PROMPT_HEIGHT_PX = 148;

/**
 * For tall/expanded/image-heavy original bubbles, trigger pinning once at most this many pixels
 * remain below `viewportTop + PIN_TOP_OFFSET_PX` so the original bubble isn't covered while read.
 */
export const TALL_PROMPT_TRIGGER_SLOP_PX = 12;

/** Minimum visible answer height below the viewport top required to keep the last turn pinned. */
export const LAST_TURN_MIN_REMAINING_PX = 48;

/** Minimum total answer height below the user bubble before a turn qualifies for pinning. */
export const MIN_PINNABLE_ANSWER_HEIGHT_PX = 72;

/** Breathing gap (px) preserved between the bottom of the pinned bubble and the next turn's top edge. */
export const NEXT_TURN_GAP_PX = 16;

/**
 * Resolves which conversation turn's user prompt (if any) should be pinned at the top of
 * the chat stream viewport in its original user-bubble style, along with a smooth push-up
 * offset as the next turn approaches.
 */
export function resolvePinnedTurnPrompt(
  input: ResolvePinnedTurnPromptInput,
): PinnedPromptResolution | null {
  const { viewportTop, streamInnerBottom, barHeight, turns } = input;
  if (turns.length === 0) return null;

  const effectiveBarHeight = Math.max(38, Number.isFinite(barHeight) ? barHeight : 42);
  const clearance = PIN_TOP_OFFSET_PX + effectiveBarHeight + NEXT_TURN_GAP_PX;

  let matched: PinnedPromptResolution | null = null;

  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i]!;
    const isLastTurn = i === turns.length - 1;
    const nextTurnTop = isLastTurn ? null : turns[i + 1]!.turnTop;
    const effectiveBottom = isLastTurn
      ? Math.max(turn.turnBottom, streamInnerBottom)
      : turn.turnBottom;

    if (!turn.rawText.trim() || turn.isEditing) continue;
    const promptHeight = turn.promptBottom - turn.promptTop;
    if (promptHeight <= 0) continue;
    if (effectiveBottom <= turn.turnTop) continue;
    if (effectiveBottom - turn.promptBottom < MIN_PINNABLE_ANSWER_HEIGHT_PX) continue;

    // Normal or collapsed bubbles hand off seamlessly the instant their top hits `PIN_TOP_OFFSET_PX`;
    // tall/expanded/image-heavy bubbles wait until their bottom scrolls past the top so reading
    // the original bubble is never obstructed and nothing pokes out underneath the pinned copy.
    const isTallOriginal =
      Boolean(turn.isOriginalExpanded) ||
      Boolean(turn.hasImageThumbs) ||
      promptHeight > SEAMLESS_MAX_PROMPT_HEIGHT_PX;

    const shouldPin = isTallOriginal
      ? turn.promptTop < viewportTop &&
        turn.promptBottom <= viewportTop + PIN_TOP_OFFSET_PX + TALL_PROMPT_TRIGGER_SLOP_PX
      : turn.promptTop <= viewportTop + PIN_TOP_OFFSET_PX + 0.5;

    if (!shouldPin) continue;

    // Keep pinned across the turn and its trailing flex gap until the next turn reaches the top.
    const hasRemainingTurnArea =
      nextTurnTop !== null
        ? nextTurnTop > viewportTop + PIN_TOP_OFFSET_PX + 0.5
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
      attachmentCount: turn.attachmentCount,
      isCollapsible: isLongUserPrompt(turn.rawText),
      pushOffsetPx,
    };
  }

  return matched;
}

/**
 * Binary-searches monotonically ordered `.wb-turn` sections to find the rightmost turn
 * whose top edge has reached `viewportTop + PIN_TOP_OFFSET_PX` in O(1) at the bottom and
 * O(log N) mid-thread, avoiding layout reads inside off-screen `content-visibility: auto` turns.
 */
export function findCandidateTurnIndex(
  turnEls: readonly HTMLElement[],
  viewportTop: number,
): number {
  const count = turnEls.length;
  if (count === 0) return -1;

  const threshold = viewportTop + PIN_TOP_OFFSET_PX + 0.5;

  // Fast path: user is almost always reading or streaming at the final turn.
  const lastIdx = count - 1;
  if (turnEls[lastIdx]!.getBoundingClientRect().top <= threshold) {
    return lastIdx;
  }

  let lo = 0;
  let hi = lastIdx - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const top = turnEls[mid]!.getBoundingClientRect().top;
    if (top <= threshold) {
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

  const imageThumbCount = promptEl.querySelectorAll('.wb-bubble-img-thumb').length;
  const fileChipCount = promptEl.querySelectorAll('[data-testid="wb-user-bubble-file-chip"]').length;
  const attachmentCount = imageThumbCount + fileChipCount;
  const isOriginalExpanded = Boolean(
    bubbleEl?.classList.contains('is-collapsible') && bubbleEl.classList.contains('is-expanded'),
  );

  const key = promptEl.dataset.msgId || candidateTurn.dataset.turnKey || `turn-${turnIndex}`;

  const metrics: PinnedTurnMetrics[] = [
    {
      key,
      turnIndex,
      totalTurns,
      rawText,
      attachmentCount,
      isEditing,
      isOriginalExpanded,
      hasImageThumbs: imageThumbCount > 0,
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
