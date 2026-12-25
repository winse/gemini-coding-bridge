import { WebModelPlatform } from '../../platform/registry';
import { getPlatformDomDriver } from '../registry';
import { isElementVisible, isInsideGcbUi, isInsideHostModalDialog } from './dom';
import { COMPACTOR_OFFSCREEN_CLASS } from './native-dom-compactor';

export type ScrollDirection = 'up' | 'down';

export interface AutoScrollRuntimeState {
  /** True once the initially visible bottom turn unmounted from DOM (sliding-window virtualizer). */
  tailUnmounted: boolean;
  scrollSteps: number;
  lazyLoadPages: number;
}

export interface AutoScrollLocateOptions<T> {
  tryMatch: (state: AutoScrollRuntimeState) => T | undefined;
  expectedGcbRound?: number | null;
  expectedGcbSessionId?: string | null;
  knownGcbSessionIds?: readonly string[];
  initialEffectiveUserTurnIndex?: number;
  absoluteUserTurnIndex?: number;
  totalSentUserTurns?: number;
  extractRoundIdentity?: (text: string) => { sessionId: string; round: number } | undefined;
  maxTotalMs?: number;
  maxStepsPerDirection?: number;
  maxLazyLoadPages?: number;
  middleStepWaitMs?: number;
  boundaryIdleWaitMs?: number;
  boundaryNudgeWaitMs?: number;
  boundarySpinnerWaitMs?: number;
  batchSettleMs?: number;
}

export interface AutoScrollLocateResult<T> {
  matched: T | undefined;
  attempted: boolean;
  scrollContainer: HTMLElement | null;
  steps: number;
  lazyLoadPages: number;
  tailUnmounted: boolean;
}

const SIDEBAR_OR_COMPOSER_EXCLUDE_SELECTOR = [
  'bard-sidenav',
  'conversations-list',
  'nav',
  'aside',
  '[data-test-id="side-nav"]',
  'input-area-v2',
  '.input-area-container',
  'ms-prompt-box',
  'chat-input',
  '.gemini-composer',
  '[data-testid="composer-background"]',
  '#composer-background',
].join(', ');

const TURN_INTERNAL_EXCLUDE_SELECTOR = [
  'pre',
  'code',
  'code-block',
  'ms-code-block',
  'textarea',
  '[contenteditable="true"]',
].join(', ');

const PLATFORM_SCROLL_CONTAINER_SELECTORS: Record<WebModelPlatform, readonly string[]> = {
  gemini: [
    'infinite-scroller.chat-history',
    'infinite-scroller[data-test-id="chat-history-container"]',
    '[data-test-id="chat-history-container"]',
    'infinite-scroller',
    '.chat-history',
    'chat-window-content',
    'chat-window',
  ],
  aistudio: [
    'ms-autoscroll-container',
    'cdk-virtual-scroll-viewport',
    '.chat-session-content',
    '.turns-scroll-container',
    'ms-chat-session',
  ],
  chatgpt: [
    '[data-scroll-root="true"]',
    '[data-scroll-root]',
    'div[class*="react-scroll-to-bottom"] > div',
    'main [class*="overflow-y-auto"]',
    'main [class*="overflow-y-scroll"]',
  ],
};

const LAZY_SCROLL_HOST_SELECTOR = [
  'infinite-scroller',
  '[data-test-id="chat-history-container"]',
  'ms-autoscroll-container',
  'cdk-virtual-scroll-viewport',
  '[data-scroll-root]',
].join(', ');

const HISTORY_LOADING_SELECTOR = [
  'mat-progress-spinner',
  'mat-spinner',
  'mat-progress-bar',
  '[role="progressbar"]',
  '.loading-history-spinner',
  '.history-loading',
  '[class*="loading-spinner" i]',
  '[aria-busy="true"]',
].join(', ');

const TURN_NODE_ANCESTOR_SELECTOR = [
  'user-query',
  'model-response',
  'ms-chat-turn',
  'article[data-testid^="conversation-turn-"]',
  '[data-testid^="conversation-turn-"]',
  '[data-message-author-role]',
  'input-area-v2',
  'ms-prompt-box',
].join(', ');

interface TurnWindowFingerprint {
  userCount: number;
  assistantCount: number;
  firstUserEl: HTMLElement | null;
  lastUserEl: HTMLElement | null;
  firstAssistantEl: HTMLElement | null;
  lastAssistantEl: HTMLElement | null;
  firstUserHead: string;
  lastUserHead: string;
  scrollHeight: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getParentCrossingShadow(el: Element): HTMLElement | null {
  if (el.parentElement) return el.parentElement;
  const root = el.getRootNode?.();
  if (root && 'host' in root && (root as ShadowRoot).host instanceof HTMLElement) {
    return (root as ShadowRoot).host as HTMLElement;
  }
  return null;
}

function isExcludedScrollCandidate(el: HTMLElement): boolean {
  if (!el.isConnected) return true;
  if (isInsideGcbUi(el) || isInsideHostModalDialog(el)) return true;
  if (el.closest(SIDEBAR_OR_COMPOSER_EXCLUDE_SELECTOR)) return true;
  if (el.closest(TURN_INTERNAL_EXCLUDE_SELECTOR)) return true;
  return false;
}

function isKnownScrollContainerElement(el: HTMLElement, platform: WebModelPlatform): boolean {
  try {
    if (el.matches(LAZY_SCROLL_HOST_SELECTOR)) return true;
    for (const sel of PLATFORM_SCROLL_CONTAINER_SELECTORS[platform] ?? []) {
      if (el.matches(sel)) return true;
    }
  } catch {
    // Ignore invalid selector matches in edge environments
  }
  return false;
}

function readOverflowY(el: HTMLElement): { scrollableStyle: boolean; explicitHidden: boolean } {
  const view = el.ownerDocument?.defaultView;
  if (!view || typeof view.getComputedStyle !== 'function') {
    return { scrollableStyle: false, explicitHidden: false };
  }
  try {
    const style = view.getComputedStyle(el);
    if (style.display === 'none') {
      return { scrollableStyle: false, explicitHidden: true };
    }
    const oy = (style.overflowY || style.overflow || '').toLowerCase();
    return {
      scrollableStyle: oy === 'auto' || oy === 'scroll' || oy === 'overlay',
      explicitHidden: oy === 'hidden' || oy === 'clip',
    };
  } catch {
    return { scrollableStyle: false, explicitHidden: false };
  }
}

function hasScrollableOverflowRange(el: HTMLElement): boolean {
  return el.scrollHeight > el.clientHeight + 2 || el.scrollTop > 0;
}

/**
 * Discovers the primary vertical scroll container that hosts conversation turns on Gemini,
 * AI Studio, or ChatGPT — strictly excluding sidebars, composers, modals, and GCB UI.
 */
export function findConversationScrollContainer(
  doc: Document,
  platform: WebModelPlatform,
): HTMLElement | null {
  const driver = getPlatformDomDriver(platform);
  const { userEls, assistantEls } = driver.collectTurns(doc);
  const allTurns = [...userEls, ...assistantEls];

  // 1. Walk up from mounted turn containers (most accurate & resilient to UI redesigns).
  if (allTurns.length > 0) {
    const sampleIndices = Array.from(
      new Set([0, Math.floor(allTurns.length / 2), allTurns.length - 1]),
    );
    let fallbackUnstyledScrollable: HTMLElement | null = null;
    for (const idx of sampleIndices) {
      const turnEl = allTurns[idx];
      if (!turnEl) continue;
      const outer = driver.findOuterTurnContainer(turnEl);
      let cur = getParentCrossingShadow(outer);
      let depth = 0;
      while (cur && cur !== doc.documentElement && depth < 18) {
        if (!isExcludedScrollCandidate(cur)) {
          const { scrollableStyle, explicitHidden } = readOverflowY(cur);
          if (!explicitHidden && hasScrollableOverflowRange(cur)) {
            if (scrollableStyle || isKnownScrollContainerElement(cur, platform)) {
              return cur;
            }
            if (!fallbackUnstyledScrollable && cur !== doc.body) {
              fallbackUnstyledScrollable = cur;
            }
          }
        }
        cur = getParentCrossingShadow(cur);
        depth += 1;
      }
    }
    if (fallbackUnstyledScrollable) {
      return fallbackUnstyledScrollable;
    }
  }

  // 2. Platform-specific scroll host selectors (also handles empty viewport / top lazy-loader).
  let fallbackLazyHost: HTMLElement | null = null;
  for (const sel of PLATFORM_SCROLL_CONTAINER_SELECTORS[platform] ?? []) {
    let matches: HTMLElement[] = [];
    try {
      matches = Array.from(doc.querySelectorAll<HTMLElement>(sel));
    } catch {
      continue;
    }
    for (const el of matches) {
      if (isExcludedScrollCandidate(el)) continue;
      const { explicitHidden } = readOverflowY(el);
      if (explicitHidden) continue;
      if (hasScrollableOverflowRange(el)) {
        return el;
      }
      if (
        !fallbackLazyHost &&
        el.matches(LAZY_SCROLL_HOST_SELECTOR) &&
        (el.clientHeight > 0 || el.scrollHeight > 0)
      ) {
        fallbackLazyHost = el;
      }
    }
  }
  if (fallbackLazyHost) {
    return fallbackLazyHost;
  }

  // 3. Document scrolling element fallback when the whole page scrolls.
  const scrollingEl = (doc.scrollingElement ?? doc.documentElement) as HTMLElement | null;
  if (
    scrollingEl &&
    allTurns.length > 0 &&
    !isExcludedScrollCandidate(scrollingEl) &&
    hasScrollableOverflowRange(scrollingEl)
  ) {
    return scrollingEl;
  }

  return null;
}

function captureTurnFingerprint(
  doc: Document,
  platform: WebModelPlatform,
  container: HTMLElement,
): TurnWindowFingerprint {
  const { userEls, assistantEls } = getPlatformDomDriver(platform).collectTurns(doc);
  const firstUserEl = userEls[0] ?? null;
  const lastUserEl = userEls.length > 0 ? userEls[userEls.length - 1]! : null;
  const firstAssistantEl = assistantEls[0] ?? null;
  const lastAssistantEl =
    assistantEls.length > 0 ? assistantEls[assistantEls.length - 1]! : null;
  return {
    userCount: userEls.length,
    assistantCount: assistantEls.length,
    firstUserEl,
    lastUserEl,
    firstAssistantEl,
    lastAssistantEl,
    firstUserHead: (firstUserEl?.textContent ?? '').trim().slice(0, 64),
    lastUserHead: (lastUserEl?.textContent ?? '').trim().slice(0, 64),
    scrollHeight: container.scrollHeight,
  };
}

function didMountedTurnsChange(a: TurnWindowFingerprint, b: TurnWindowFingerprint): boolean {
  return (
    a.userCount !== b.userCount ||
    a.assistantCount !== b.assistantCount ||
    a.firstUserEl !== b.firstUserEl ||
    a.lastUserEl !== b.lastUserEl ||
    a.firstAssistantEl !== b.firstAssistantEl ||
    a.lastAssistantEl !== b.lastAssistantEl ||
    a.firstUserHead !== b.firstUserHead ||
    a.lastUserHead !== b.lastUserHead
  );
}

function didHistoryLoadOrChange(a: TurnWindowFingerprint, b: TurnWindowFingerprint): boolean {
  return didMountedTurnsChange(a, b) || Math.abs(b.scrollHeight - a.scrollHeight) > 8;
}

function isHistoryLoadingSpinnerVisible(container: HTMLElement): boolean {
  const nodes = Array.from(container.querySelectorAll<HTMLElement>(HISTORY_LOADING_SELECTOR));
  for (const node of nodes) {
    if (isInsideGcbUi(node)) continue;
    if (node.closest(TURN_NODE_ANCESTOR_SELECTOR)) continue;
    if (isElementVisible(node)) return true;
  }
  return false;
}

function applyContainerScrollTop(
  container: HTMLElement,
  targetTop: number,
  boundaryWheelDeltaY = 0,
): number {
  const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
  const clamped = Math.max(0, Math.min(maxTop, Math.round(targetTop)));
  container.scrollTop = clamped;
  container.dispatchEvent(new Event('scroll', { bubbles: false }));
  const win = container.ownerDocument?.defaultView;
  if (win && (container === container.ownerDocument?.scrollingElement || container === container.ownerDocument?.documentElement)) {
    win.dispatchEvent(new Event('scroll'));
  }
  if (boundaryWheelDeltaY !== 0 && typeof WheelEvent === 'function') {
    try {
      container.dispatchEvent(
        new WheelEvent('wheel', {
          deltaY: boundaryWheelDeltaY,
          deltaMode: 0,
          bubbles: true,
          cancelable: true,
        }),
      );
    } catch {
      // Ignore restricted WheelEvent constructors
    }
  }
  return clamped;
}

function waitForTurnOrHeightChange(
  doc: Document,
  platform: WebModelPlatform,
  container: HTMLElement,
  before: TurnWindowFingerprint,
  idleTimeoutMs: number,
  spinnerTimeoutMs: number,
  batchSettleMs: number,
): Promise<{ changed: boolean; turnsChanged: boolean; after: TurnWindowFingerprint }> {
  const checkNow = () => {
    const after = captureTurnFingerprint(doc, platform, container);
    const turnsChanged = didMountedTurnsChange(before, after);
    const changed = turnsChanged || Math.abs(after.scrollHeight - before.scrollHeight) > 8;
    return { changed, turnsChanged, after };
  };

  const immediate = checkNow();
  if (immediate.changed) {
    return batchSettleMs > 0
      ? sleep(batchSettleMs).then(() => {
          const settled = checkNow();
          return {
            changed: true,
            turnsChanged: immediate.turnsChanged || settled.turnsChanged,
            after: settled.after,
          };
        })
      : Promise.resolve(immediate);
  }

  return new Promise((resolve) => {
    const startedAt = Date.now();
    let settled = false;
    let observer: MutationObserver | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let hardTimer: ReturnType<typeof setTimeout> | null = null;

    const cleanup = () => {
      if (observer) {
        observer.disconnect();
        observer = null;
      }
      if (pollTimer !== null) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      if (hardTimer !== null) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
    };

    const finish = (result: { changed: boolean; turnsChanged: boolean; after: TurnWindowFingerprint }) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (result.changed && batchSettleMs > 0) {
        void sleep(batchSettleMs).then(() => {
          const finalSnap = checkNow();
          resolve({
            changed: true,
            turnsChanged: result.turnsChanged || finalSnap.turnsChanged,
            after: finalSnap.after,
          });
        });
      } else {
        resolve(result);
      }
    };

    const probe = () => {
      if (settled) return;
      const cur = checkNow();
      if (cur.changed) {
        finish(cur);
        return;
      }
      const elapsed = Date.now() - startedAt;
      const activeLimit = isHistoryLoadingSpinnerVisible(container)
        ? spinnerTimeoutMs
        : idleTimeoutMs;
      if (elapsed >= activeLimit) {
        finish(cur);
      }
    };

    if (typeof MutationObserver !== 'undefined') {
      try {
        observer = new MutationObserver((records) => {
          if (settled) return;
          for (const rec of records) {
            const t = rec.target && rec.target.nodeType === 1 ? (rec.target as Element) : null;
            if (t && isInsideGcbUi(t)) continue;
            const cur = checkNow();
            if (cur.changed) {
              finish(cur);
            }
            return;
          }
        });
        observer.observe(container, { childList: true, subtree: true });
      } catch {
        observer = null;
      }
    }

    pollTimer = setInterval(probe, Math.min(40, Math.max(15, Math.floor(idleTimeoutMs / 3))));
    hardTimer = setTimeout(probe, Math.max(idleTimeoutMs, spinnerTimeoutMs) + 20);
  });
}

function getOrderedSampleTurns(doc: Document, platform: WebModelPlatform): HTMLElement[] {
  const { userEls, assistantEls } = getPlatformDomDriver(platform).collectTurns(doc);
  const combined = [...userEls, ...assistantEls];
  if (combined.length <= 1) return combined;
  combined.sort((a, b) => {
    if (a === b) return 0;
    const pos = a.compareDocumentPosition(b);
    if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
    if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
    return 0;
  });
  return combined;
}

/**
 * Geometric check: returns true only when every pixel between the current scroll position and the
 * target boundary is ALREADY populated by mounted turns (no virtualized empty spacer in between).
 */
function canSkipMiddleStepsToBoundary(
  doc: Document,
  platform: WebModelPlatform,
  container: HTMLElement,
  direction: ScrollDirection,
): boolean {
  const cRect = container.getBoundingClientRect();
  if (!Number.isFinite(cRect.height) || cRect.height <= 0) {
    return false;
  }
  const ordered = getOrderedSampleTurns(doc, platform);
  if (ordered.length === 0) return false;

  if (direction === 'up') {
    const first = ordered[0]!;
    const fRect = first.getBoundingClientRect();
    if (!Number.isFinite(fRect.height) || fRect.height <= 0) return false;
    const firstRelativeTop = fRect.top - cRect.top + container.scrollTop;
    return firstRelativeTop <= 420;
  }

  const last = ordered[ordered.length - 1]!;
  const lRect = last.getBoundingClientRect();
  if (!Number.isFinite(lRect.height) || lRect.height <= 0) return false;
  const lastRelativeBottom = lRect.bottom - cRect.top + container.scrollTop;
  return container.scrollHeight - lastRelativeBottom <= 420;
}

/**
 * Infers whether the target historical message is more likely ABOVE (`'up'`) or BELOW (`'down'`)
 * the currently visible DOM window using GCB round numbers, index hints, and scroll position.
 */
export function inferInitialScrollDirection(
  doc: Document,
  platform: WebModelPlatform,
  container: HTMLElement,
  hints: {
    expectedGcbRound?: number | null;
    expectedGcbSessionId?: string | null;
    knownGcbSessionIds?: readonly string[];
    initialEffectiveUserTurnIndex?: number;
    absoluteUserTurnIndex?: number;
    totalSentUserTurns?: number;
    extractRoundIdentity?: (text: string) => { sessionId: string; round: number } | undefined;
  },
): ScrollDirection {
  const expectedRound =
    typeof hints.expectedGcbRound === 'number' && hints.expectedGcbRound >= 1
      ? hints.expectedGcbRound
      : null;

  // 1. Compare expected GCB round against visible DOM turns belonging to the same session.
  if (expectedRound !== null && hints.extractRoundIdentity) {
    const ordered = getOrderedSampleTurns(doc, platform);
    if (ordered.length > 0) {
      const sampleIdx = new Set<number>();
      for (let i = 0; i < Math.min(4, ordered.length); i += 1) sampleIdx.add(i);
      const mid = Math.floor(ordered.length / 2);
      for (let i = Math.max(0, mid - 2); i <= Math.min(ordered.length - 1, mid + 2); i += 1) {
        sampleIdx.add(i);
      }
      for (let i = Math.max(0, ordered.length - 4); i < ordered.length; i += 1) sampleIdx.add(i);

      const expectedSession = hints.expectedGcbSessionId?.trim() || null;
      const knownSet = new Set<string>(
        (hints.knownGcbSessionIds ?? []).map((s) => s.trim()).filter(Boolean),
      );
      if (expectedSession) knownSet.add(expectedSession);

      let minSameSession = Infinity;
      let maxSameSession = -Infinity;
      let minAnyKnown = Infinity;
      let maxAnyKnown = -Infinity;

      for (const idx of sampleIdx) {
        const el = ordered[idx];
        if (!el) continue;
        const parsed = hints.extractRoundIdentity(el.textContent ?? '');
        if (!parsed) continue;
        if (expectedSession && parsed.sessionId === expectedSession) {
          if (parsed.round < minSameSession) minSameSession = parsed.round;
          if (parsed.round > maxSameSession) maxSameSession = parsed.round;
        }
        if (knownSet.size === 0 || knownSet.has(parsed.sessionId)) {
          if (parsed.round < minAnyKnown) minAnyKnown = parsed.round;
          if (parsed.round > maxAnyKnown) maxAnyKnown = parsed.round;
        }
      }

      const minR = Number.isFinite(minSameSession) ? minSameSession : minAnyKnown;
      const maxR = Number.isFinite(maxSameSession) ? maxSameSession : maxAnyKnown;
      if (Number.isFinite(minR) && Number.isFinite(maxR)) {
        if (expectedRound < minR) return 'up';
        if (expectedRound > maxR) return 'down';
      }
    }
  }

  const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
  const curTop = container.scrollTop;

  // 2. Negative shifted index specifically indicates the target lies above the current tail.
  if (typeof hints.initialEffectiveUserTurnIndex === 'number' && hints.initialEffectiveUserTurnIndex < 0) {
    return 'up';
  }

  // 3. Scroll boundary hints.
  if (maxTop > 0 && curTop >= maxTop - 80) {
    return 'up';
  }
  if (curTop <= 80 && maxTop > 80) {
    // Near top: if we know total turns exceed mounted turns, try 'up' first only if lazy-loading makes sense;
    // otherwise sweep downward first.
    const mountedUsers = getPlatformDomDriver(platform).collectTurns(doc).userEls.length;
    if (
      typeof hints.totalSentUserTurns === 'number' &&
      mountedUsers < hints.totalSentUserTurns &&
      typeof hints.absoluteUserTurnIndex === 'number' &&
      hints.absoluteUserTurnIndex === 0
    ) {
      return 'up';
    }
    return 'down';
  }

  // 4. Relative target fraction vs current scroll fraction.
  if (
    maxTop > 0 &&
    typeof hints.absoluteUserTurnIndex === 'number' &&
    typeof hints.totalSentUserTurns === 'number' &&
    hints.totalSentUserTurns > 1
  ) {
    const targetFrac = hints.absoluteUserTurnIndex / (hints.totalSentUserTurns - 1);
    const scrollFrac = curTop / maxTop;
    if (targetFrac > scrollFrac + 0.12) return 'down';
    if (targetFrac < scrollFrac - 0.12) return 'up';
  }

  return 'up';
}

/**
 * Automatically scrolls the host conversation container (supporting both Gemini's prepend
 * `<infinite-scroller>` lazy loading and AI Studio / ChatGPT sliding-window virtualizers) until
 * `options.tryMatch` locates the target turn or the entire scrollable range has been swept.
 */
export async function autoScrollToLocateTurn<T>(
  doc: Document,
  platform: WebModelPlatform,
  options: AutoScrollLocateOptions<T>,
): Promise<AutoScrollLocateResult<T>> {
  const container = findConversationScrollContainer(doc, platform);
  if (!container) {
    return {
      matched: undefined,
      attempted: false,
      scrollContainer: null,
      steps: 0,
      lazyLoadPages: 0,
      tailUnmounted: false,
    };
  }

  const maxTotalMs = options.maxTotalMs ?? 15_000;
  const maxStepsPerDirection = options.maxStepsPerDirection ?? 80;
  const maxLazyLoadPages = options.maxLazyLoadPages ?? 30;
  const middleStepWaitMs = options.middleStepWaitMs ?? 45;
  const boundaryIdleWaitMs = options.boundaryIdleWaitMs ?? 650;
  const boundaryNudgeWaitMs = options.boundaryNudgeWaitMs ?? 550;
  const boundarySpinnerWaitMs = options.boundarySpinnerWaitMs ?? 2500;
  const batchSettleMs = options.batchSettleMs ?? 35;

  const deadline = Date.now() + maxTotalMs;
  const initialScrollTop = container.scrollTop;
  const initialScrollHeight = container.scrollHeight;
  const initialFp = captureTurnFingerprint(doc, platform, container);
  const initialTailEl = initialFp.lastUserEl ?? initialFp.lastAssistantEl;
  const initialTailHead = initialFp.lastUserEl
    ? initialFp.lastUserHead
    : (initialFp.lastAssistantEl?.textContent ?? '').trim().slice(0, 64);

  const state: AutoScrollRuntimeState = {
    tailUnmounted: false,
    scrollSteps: 0,
    lazyLoadPages: 0,
  };

  let sawMiddleVirtualization = false;

  const refreshTailUnmounted = (fp: TurnWindowFingerprint) => {
    if (state.tailUnmounted || !initialTailEl) return;
    if (!initialTailEl.isConnected) {
      const stillMatchesTail =
        initialTailHead.length > 0 &&
        (fp.lastUserHead === initialTailHead ||
          (fp.lastAssistantEl?.textContent ?? '').trim().slice(0, 64) === initialTailHead);
      if (!stillMatchesTail) {
        state.tailUnmounted = true;
      }
    }
  };

  const checkMatch = (): T | undefined => {
    const fp = captureTurnFingerprint(doc, platform, container);
    refreshTailUnmounted(fp);
    return options.tryMatch({ ...state });
  };

  const sweepDirection = async (direction: ScrollDirection): Promise<T | undefined> => {
    let stepsInDir = 0;
    let boundaryNudged = false;

    while (stepsInDir < maxStepsPerDirection && Date.now() < deadline) {
      const beforeFp = captureTurnFingerprint(doc, platform, container);
      const maxTop = Math.max(0, container.scrollHeight - container.clientHeight);
      const curTop = container.scrollTop;
      const atBoundary = direction === 'up' ? curTop <= 2 : curTop >= maxTop - 2;

      if (!atBoundary) {
        stepsInDir += 1;
        state.scrollSteps += 1;

        const stepPx = Math.max(240, Math.round((container.clientHeight || 600) * 0.8));
        let nextTop: number;
        if (
          !sawMiddleVirtualization &&
          canSkipMiddleStepsToBoundary(doc, platform, container, direction)
        ) {
          // Non-virtualized container: all mounted turns in this direction were already scanned;
          // hop near boundary first so threshold-based infinite scrollers see a clean approach.
          nextTop =
            direction === 'up'
              ? curTop > 96
                ? Math.min(80, Math.max(24, Math.round((container.clientHeight || 600) * 0.1)))
                : 0
              : maxTop;
        } else {
          nextTop =
            direction === 'up' ? Math.max(0, curTop - stepPx) : Math.min(maxTop, curTop + stepPx);
        }

        const reachedEdge = direction === 'up' ? nextTop <= 0 : nextTop >= maxTop;
        applyContainerScrollTop(container, nextTop, reachedEdge ? (direction === 'up' ? -180 : 180) : 0);

        const waitMs = Math.min(middleStepWaitMs, Math.max(10, deadline - Date.now()));
        const update = await waitForTurnOrHeightChange(
          doc,
          platform,
          container,
          beforeFp,
          waitMs,
          waitMs,
          Math.min(batchSettleMs, 20),
        );
        refreshTailUnmounted(update.after);
        if (update.turnsChanged && !reachedEdge) {
          sawMiddleVirtualization = true;
        }
        if (reachedEdge && update.changed && update.after.scrollHeight > beforeFp.scrollHeight + 8) {
          state.lazyLoadPages += 1;
        }

        const found = checkMatch();
        if (found !== undefined) return found;

        // If we just arrived at top/bottom boundary, continue loop to run boundary lazy-load wait.
        continue;
      }

      // At boundary (top=0 or bottom=maxTop): check whether lazy history loads here.
      if (state.lazyLoadPages >= maxLazyLoadPages || Date.now() >= deadline) {
        break;
      }

      // First boundary trigger (or nudge retry if already sitting at boundary with no change).
      if (boundaryNudged) {
        break;
      }

      const boundaryWheel = direction === 'up' ? -240 : 240;
      const effectiveBoundaryIdle =
        direction === 'down' ? Math.min(boundaryIdleWaitMs, 220) : boundaryIdleWaitMs;
      const idleWait = Math.min(effectiveBoundaryIdle, Math.max(30, deadline - Date.now()));
      const spinWait = Math.min(boundarySpinnerWaitMs, Math.max(idleWait, deadline - Date.now()));

      // Dispatch boundary scroll + wheel to wake lazy scrollers.
      applyContainerScrollTop(container, direction === 'up' ? 0 : maxTop, boundaryWheel);

      const loadRes = await waitForTurnOrHeightChange(
        doc,
        platform,
        container,
        beforeFp,
        idleWait,
        spinWait,
        batchSettleMs,
      );
      refreshTailUnmounted(loadRes.after);

      if (loadRes.changed) {
        state.lazyLoadPages += 1;
        boundaryNudged = false;
        const found = checkMatch();
        if (found !== undefined) return found;
        continue;
      }

      // One gentle nudge retry (especially important when scrollTop started at 0 on Gemini's
      // `<infinite-scroller>`, where crossing into the top zone triggers the first fetch).
      if (direction === 'up' && maxTop > 40 && Date.now() < deadline) {
        boundaryNudged = true;
        const nudgeBefore = captureTurnFingerprint(doc, platform, container);
        const nudgeOffset = Math.min(96, Math.max(32, Math.floor(maxTop / 2)));
        applyContainerScrollTop(container, nudgeOffset, 0);
        await sleep(Math.min(35, Math.max(10, deadline - Date.now())));
        applyContainerScrollTop(container, 0, -240);

        const nudgeIdle = Math.min(boundaryNudgeWaitMs, Math.max(30, deadline - Date.now()));
        const nudgeSpin = Math.min(boundarySpinnerWaitMs, Math.max(nudgeIdle, deadline - Date.now()));
        const nudgeRes = await waitForTurnOrHeightChange(
          doc,
          platform,
          container,
          nudgeBefore,
          nudgeIdle,
          nudgeSpin,
          batchSettleMs,
        );
        refreshTailUnmounted(nudgeRes.after);

        if (nudgeRes.changed) {
          state.lazyLoadPages += 1;
          boundaryNudged = false;
          const found = checkMatch();
          if (found !== undefined) return found;
          continue;
        }
      }

      // Boundary reached with no additional history loaded.
      break;
    }

    return undefined;
  };

  const primaryDir = inferInitialScrollDirection(doc, platform, container, options);
  const firstHit = await sweepDirection(primaryDir);
  if (firstHit !== undefined) {
    return {
      matched: firstHit,
      attempted: true,
      scrollContainer: container,
      steps: state.scrollSteps,
      lazyLoadPages: state.lazyLoadPages,
      tailUnmounted: state.tailUnmounted,
    };
  }

  // Phase 2: Sweep opposite direction if unexplored territory exists and time remains.
  if (Date.now() < deadline) {
    const oppositeDir: ScrollDirection = primaryDir === 'up' ? 'down' : 'up';
    const curMaxTop = Math.max(0, container.scrollHeight - container.clientHeight);
    const heightDelta = Math.max(0, container.scrollHeight - initialScrollHeight);
    const adjustedStart = Math.max(0, Math.min(curMaxTop, initialScrollTop + heightDelta));

    const hasOppositeTerritory =
      oppositeDir === 'down'
        ? adjustedStart < curMaxTop - 20 || state.tailUnmounted || sawMiddleVirtualization
        : adjustedStart > 20 ||
          curMaxTop > 20 ||
          container.matches(LAZY_SCROLL_HOST_SELECTOR);

    if (hasOppositeTerritory) {
      applyContainerScrollTop(container, adjustedStart, 0);
      await sleep(Math.min(middleStepWaitMs, Math.max(10, deadline - Date.now())));
      const midHit = checkMatch();
      if (midHit !== undefined) {
        return {
          matched: midHit,
          attempted: true,
          scrollContainer: container,
          steps: state.scrollSteps,
          lazyLoadPages: state.lazyLoadPages,
          tailUnmounted: state.tailUnmounted,
        };
      }

      const secondHit = await sweepDirection(oppositeDir);
      if (secondHit !== undefined) {
        return {
          matched: secondHit,
          attempted: true,
          scrollContainer: container,
          steps: state.scrollSteps,
          lazyLoadPages: state.lazyLoadPages,
          tailUnmounted: state.tailUnmounted,
        };
      }
    }
  }

  // Not found even after full sweep: politely restore the user's original scroll position.
  const finalMaxTop = Math.max(0, container.scrollHeight - container.clientHeight);
  const finalHeightDelta = Math.max(0, container.scrollHeight - initialScrollHeight);
  applyContainerScrollTop(
    container,
    Math.max(0, Math.min(finalMaxTop, initialScrollTop + finalHeightDelta)),
    0,
  );

  return {
    matched: undefined,
    attempted: true,
    scrollContainer: container,
    steps: state.scrollSteps,
    lazyLoadPages: state.lazyLoadPages,
    tailUnmounted: state.tailUnmounted,
  };
}

/**
 * Ensures the matched turn is fully laid out (clearing `content-visibility: auto` offscreen
 * compaction) and scrolled squarely into view inside the host conversation container so hover
 * action bars / edit buttons render and the user immediately sees the corresponding record.
 */
export async function revealTurnForEditing(
  turnEl: HTMLElement,
  outerTurnEl: HTMLElement | null,
  scrollContainer: HTMLElement | null,
): Promise<boolean> {
  // Remove offscreen `content-visibility: auto` optimization before measuring/clicking.
  let cur: HTMLElement | null = turnEl;
  let depth = 0;
  while (cur && cur !== scrollContainer && depth < 6) {
    cur.classList.remove(COMPACTOR_OFFSCREEN_CLASS);
    cur = cur.parentElement;
    depth += 1;
  }
  outerTurnEl?.classList.remove(COMPACTOR_OFFSCREEN_CLASS);

  let scrolled = false;

  if (scrollContainer && scrollContainer.isConnected) {
    const cRect = scrollContainer.getBoundingClientRect();
    const tRect = turnEl.getBoundingClientRect();
    if (
      Number.isFinite(cRect.height) &&
      cRect.height > 0 &&
      (Number.isFinite(tRect.height) && (tRect.height > 0 || tRect.top !== 0))
    ) {
      const comfortableMargin = Math.min(64, Math.floor(cRect.height * 0.15));
      const isTallTurn = tRect.height > cRect.height - comfortableMargin * 2;
      const alreadyInView = isTallTurn
        ? tRect.top >= cRect.top && tRect.top <= cRect.top + Math.max(96, comfortableMargin * 2)
        : tRect.top >= cRect.top + comfortableMargin &&
          tRect.bottom <= cRect.bottom - comfortableMargin;
      if (!alreadyInView) {
        const relativeTop = tRect.top - cRect.top + scrollContainer.scrollTop;
        const desiredTop = isTallTurn
          ? Math.round(relativeTop - Math.min(48, comfortableMargin))
          : Math.round(relativeTop - (cRect.height - tRect.height) / 2);
        const prevTop = scrollContainer.scrollTop;
        const applied = applyContainerScrollTop(scrollContainer, desiredTop, 0);
        scrolled = Math.abs(applied - prevTop) > 1;
      }
      if (scrolled) {
        await sleep(40);
      }
      return scrolled;
    }
  }

  if (typeof turnEl.scrollIntoView === 'function') {
    const prevTop = scrollContainer?.scrollTop ?? 0;
    try {
      turnEl.scrollIntoView({ block: 'center', inline: 'nearest' });
    } catch {
      try {
        turnEl.scrollIntoView();
      } catch {
        // Ignore jsdom / restricted scrollIntoView implementations
      }
    }
    if (scrollContainer && Math.abs(scrollContainer.scrollTop - prevTop) > 1) {
      scrollContainer.dispatchEvent(new Event('scroll', { bubbles: false }));
      scrolled = true;
      await sleep(40);
    }
  }

  return scrolled;
}
