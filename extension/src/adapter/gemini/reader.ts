import { classifyDomUserTurn } from '../common/dom-turn-classifier';
import {
  extractAssistantTextAndDisplay,
  extractAssistantThinkingStatus,
  extractUserText,
  extractUserTurnBlockText,
  isStandaloneGcbResultsJson,
  isStandaloneGcbV1Json,
  isThinkingOnlyPlaceholderText,
  measureAssistantThoughtsLength,
  normalizeCodeBlockText,
} from '../common/display';
import {
  detectPlatformHumanIntervention,
  isElementVisible,
  isHiddenWithinTurn,
  isInsideGcbUi,
  isInsideHostModalDialog,
  isInsideThoughts,
  PLATFORM_BLOCK_KEYWORDS,
  queryAllOrdered,
  queryFirstVisible,
} from '../common/dom';
import { deriveGeminiConversationKey } from '../../platform/registry';
import { readComposerInputText } from '../common/payload';
import { ConversationSnapshot, ConversationTranscript, DomTranscriptTurn } from '../common/types';
import { GEMINI_SELECTORS } from './selectors';

export function deriveConversationKey(pathname: string, search = ''): string {
  return deriveGeminiConversationKey(pathname, search);
}

/**
 * Lightweight initial baseline read for adapter construction: avoids cloning `lastAssistant`
 * and serializing prose when only turn count, message key, and conversation key are needed.
 */
export function readDomInitialBaseline(
  doc: Document,
  locationHref: string,
): {
  conversationKey: string;
  assistantTurnCount: number;
  assistantMessageKey: string | null;
} {
  const url = new URL(locationHref, 'https://gemini.google.com');
  const conversationKey = deriveConversationKey(url.pathname, url.search);
  const assistantEls = queryAllOrdered(doc, GEMINI_SELECTORS.assistantMessages);
  const lastAssistant = assistantEls.length > 0 ? assistantEls[assistantEls.length - 1]! : null;
  const assistantMessageKey = lastAssistant
    ? computeStableMessageKey(lastAssistant, 'a', assistantEls.length - 1)
    : null;
  return {
    conversationKey,
    assistantTurnCount: assistantEls.length,
    assistantMessageKey,
  };
}

export function computeStableMessageKey(el: HTMLElement, prefix: 'a' | 'u', index: number): string {
  const explicitId =
    el.getAttribute('data-message-id') ||
    el.getAttribute('id') ||
    el.getAttribute('data-turn-id');
  if (explicitId) {
    return `${prefix}:${explicitId}`;
  }
  const textLen = (el.textContent ?? '').trim().length;
  return `${prefix}:idx-${index}:len-${textLen}`;
}

function extractGeminiAssistantGcbBlocks(el: HTMLElement): string[] {
  const gcbCodeBlocks: string[] = [];
  for (const sel of GEMINI_SELECTORS.gcbCodeBlocks) {
    const blocks = Array.from(el.querySelectorAll<HTMLElement>(sel));
    if (blocks.length > 0) {
      const seenExplicit = new Set<string>();
      for (const block of blocks) {
        if (
          block.closest('blockquote') ||
          isInsideThoughts(block) ||
          isHiddenWithinTurn(block, el)
        ) {
          continue;
        }
        const codeText = normalizeCodeBlockText(block.textContent ?? '');
        if (codeText && !isStandaloneGcbResultsJson(codeText) && !seenExplicit.has(codeText)) {
          seenExplicit.add(codeText);
          gcbCodeBlocks.push(codeText);
        }
      }
      if (gcbCodeBlocks.length > 0) {
        break;
      }
    }
  }
  // Gemini Web renders unknown fence languages (like ```gcb) as generic "Code snippet" blocks
  // without language-gcb attributes. Fallback to detecting standalone GCB/1 JSON code blocks.
  if (gcbCodeBlocks.length === 0) {
    const seen = new Set<string>();
    const genericBlocks = Array.from(
      el.querySelectorAll<HTMLElement>('pre code, code-block pre, code-block code, pre'),
    );
    for (const block of genericBlocks) {
      if (
        block.closest('blockquote') ||
        isInsideThoughts(block) ||
        isHiddenWithinTurn(block, el)
      ) {
        continue;
      }
      if (block.tagName === 'PRE' && block.querySelector('code')) continue;
      const codeText = normalizeCodeBlockText(block.textContent ?? '');
      if (!codeText || seen.has(codeText)) {
        continue;
      }
      if (isStandaloneGcbV1Json(codeText)) {
        seen.add(codeText);
        gcbCodeBlocks.push(codeText);
      }
    }
  }
  return gcbCodeBlocks;
}

export function readConversationTranscript(
  doc: Document,
  locationHref: string,
  documentId: string,
  maxTurns = 200,
): ConversationTranscript {
  const url = new URL(locationHref, 'https://gemini.google.com');
  const route = `${url.pathname}${url.search}`;
  const conversationKey = deriveConversationKey(url.pathname, url.search);

  const userEls = queryAllOrdered(doc, GEMINI_SELECTORS.userMessages);
  const assistantEls = queryAllOrdered(doc, GEMINI_SELECTORS.assistantMessages);
  const lastAssistant = assistantEls.length > 0 ? assistantEls[assistantEls.length - 1]! : null;

  const stopBtn = queryFirstVisible<HTMLButtonElement>(
    doc,
    GEMINI_SELECTORS.stopButtons,
    (btn) =>
      !isInsideHostModalDialog(btn) &&
      (btn.getAttribute('data-gcb-role') === 'stop-button' ||
        !btn.closest('model-response, [data-message-author-role="model"]')),
  );
  const generating = Boolean(
    (stopBtn && !stopBtn.disabled && stopBtn.getAttribute('aria-disabled') !== 'true') ||
      queryFirstVisible(doc, GEMINI_SELECTORS.streamingIndicators, (el) => !isInsideHostModalDialog(el)) ||
      (lastAssistant &&
        (lastAssistant.getAttribute('data-streaming') === 'true' ||
          lastAssistant.getAttribute('aria-busy') === 'true')),
  );

  const combined: Array<{ role: 'user' | 'assistant'; el: HTMLElement; roleIdx: number }> = [];
  userEls.forEach((el, roleIdx) => combined.push({ role: 'user', el, roleIdx }));
  assistantEls.forEach((el, roleIdx) => combined.push({ role: 'assistant', el, roleIdx }));
  combined.sort((a, b) => {
    if (a.el === b.el) return 0;
    const pos = a.el.compareDocumentPosition(b.el);
    if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
    if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
    return 0;
  });

  const sliced = combined.length > maxTurns ? combined.slice(combined.length - maxTurns) : combined;
  const turns: DomTranscriptTurn[] = [];

  for (let i = 0; i < sliced.length; i += 1) {
    const item = sliced[i]!;
    if (item.role === 'user') {
      const rawText = extractUserTurnBlockText(item.el);
      if (!rawText) continue;
      const classified = classifyDomUserTurn(rawText);
      turns.push({
        role: 'user',
        index: item.roleIdx,
        messageKey: computeStableMessageKey(item.el, 'u', item.roleIdx),
        rawText,
        isInternalGcbEnvelope: classified.isInternalGcbEnvelope,
        extractedUserPrompt: classified.extractedUserPrompt,
        extractedSteeringTexts: classified.extractedSteeringTexts,
      });
    } else {
      // Skip the trailing assistant turn while actively streaming so we don't freeze half-written output
      if (generating && item.el === lastAssistant) {
        continue;
      }
      const gcbCodeBlocks = extractGeminiAssistantGcbBlocks(item.el);
      const { text: rawText, displayProse } = extractAssistantTextAndDisplay(
        item.el,
        false,
        GEMINI_SELECTORS.gcbCodeBlocks,
        gcbCodeBlocks,
      );
      if (
        (!displayProse && gcbCodeBlocks.length === 0 && !rawText) ||
        (!displayProse && gcbCodeBlocks.length === 0 && isThinkingOnlyPlaceholderText(rawText))
      ) {
        continue;
      }
      turns.push({
        role: 'assistant',
        index: item.roleIdx,
        messageKey: computeStableMessageKey(item.el, 'a', item.roleIdx),
        rawText,
        displayProse,
        gcbCodeBlocks,
      });
    }
  }

  return {
    route,
    conversationKey,
    documentId,
    generating,
    turns,
  };
}

export function readComposerDraft(doc: Document): string {
  const input = queryFirstVisible<HTMLElement>(
    doc,
    GEMINI_SELECTORS.composerInputs,
    (el) => !isInsideHostModalDialog(el),
  );
  if (!input) return '';
  return readComposerInputText(input);
}

const RESPONSE_ACTIONS_SELECTOR =
  'message-actions, response-actions, .response-footer, .actions-container-v2';

function hasVisibleResponseActions(el: HTMLElement | null): boolean {
  if (!el) return false;
  const containers = Array.from(el.querySelectorAll<HTMLElement>(RESPONSE_ACTIONS_SELECTOR));
  for (const container of containers) {
    if (isInsideThoughts(container) || isHiddenWithinTurn(container, el)) continue;
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
    if (
      buttons.some(
        (b) =>
          !isHiddenWithinTurn(b, el) &&
          !b.disabled &&
          b.getAttribute('aria-disabled') !== 'true',
      )
    ) {
      return true;
    }
  }
  return false;
}

const PENDING_TURN_SKIP_SELECTOR = [
  'user-query',
  '[data-message-author-role="user"]',
  '[data-test-id="user-query"]',
  '[data-gcb-role="user-message"]',
  'model-response',
  '[data-message-author-role="model"]',
  '[data-test-id="model-response"]',
  '[data-gcb-role="assistant-message"]',
  'rich-textarea',
  'input-area-v2',
  '.input-area',
  'textarea',
  '[contenteditable="true"]',
  'footer',
  '.hallucination-disclaimer',
  '[class*="disclaimer" i]',
].join(', ');

function isNonTurnPendingNoise(el: HTMLElement): boolean {
  if (isInsideGcbUi(el) || !isElementVisible(el)) return true;
  if (el.matches(PENDING_TURN_SKIP_SELECTOR)) return true;
  if (
    el.querySelector(
      'user-query, [data-message-author-role="user"], model-response, [data-message-author-role="model"], rich-textarea, [contenteditable="true"][role="textbox"], textarea',
    )
  ) {
    return true;
  }
  return false;
}

function extractThinkingStatusFromSiblingTurnElements(
  referenceEl: HTMLElement,
  opts: { onlyAfterReference: boolean },
): string | null {
  const candidates: HTMLElement[] = [];
  const turnContainer = referenceEl.closest<HTMLElement>(
    '.conversation-container, .turn-container, [data-test-id="conversation-turn"]',
  );

  if (turnContainer) {
    let passedRef = !opts.onlyAfterReference;
    for (const child of Array.from(turnContainer.children)) {
      const h = child as HTMLElement;
      if (h === referenceEl || h.contains(referenceEl)) {
        passedRef = true;
        continue;
      }
      if (!passedRef) continue;
      if (!isNonTurnPendingNoise(h)) {
        candidates.push(h);
      }
    }
    const nextContainer = turnContainer.nextElementSibling as HTMLElement | null;
    if (nextContainer && !isNonTurnPendingNoise(nextContainer)) {
      candidates.push(nextContainer);
    }
  } else if (opts.onlyAfterReference) {
    let cur = referenceEl.nextElementSibling as HTMLElement | null;
    let hops = 0;
    while (cur && hops < 3) {
      if (!isNonTurnPendingNoise(cur)) {
        candidates.push(cur);
      }
      cur = cur.nextElementSibling as HTMLElement | null;
      hops += 1;
    }
  }

  for (let i = candidates.length - 1; i >= 0; i -= 1) {
    const status = extractAssistantThinkingStatus(candidates[i]!, { allowFallbackScan: true });
    if (status) {
      return status;
    }
  }
  return null;
}

export function readDomSnapshot(
  doc: Document,
  locationHref: string,
  documentId: string,
): ConversationSnapshot {
  const url = new URL(locationHref, 'https://gemini.google.com');
  const route = `${url.pathname}${url.search}`;
  const conversationKey = deriveConversationKey(url.pathname, url.search);

  const assistantEls = queryAllOrdered(doc, GEMINI_SELECTORS.assistantMessages);
  const userEls = queryAllOrdered(doc, GEMINI_SELECTORS.userMessages);

  const lastAssistant = assistantEls.length > 0 ? assistantEls[assistantEls.length - 1]! : null;
  const lastUser = userEls.length > 0 ? userEls[userEls.length - 1]! : null;

  const assistantMessageKey = lastAssistant
    ? computeStableMessageKey(lastAssistant, 'a', assistantEls.length - 1)
    : null;
  const userMessageKey = lastUser
    ? computeStableMessageKey(lastUser, 'u', userEls.length - 1)
    : null;

  const gcbCodeBlocks = lastAssistant ? extractGeminiAssistantGcbBlocks(lastAssistant) : [];

  const stopBtn = queryFirstVisible<HTMLButtonElement>(
    doc,
    GEMINI_SELECTORS.stopButtons,
    (btn) =>
      !isInsideHostModalDialog(btn) &&
      (btn.getAttribute('data-gcb-role') === 'stop-button' ||
        !btn.closest('model-response, [data-message-author-role="model"]')),
  );
  const stopGeneratingActive = Boolean(
    stopBtn && !stopBtn.disabled && stopBtn.getAttribute('aria-disabled') !== 'true',
  );
  const cloudToolBusy = Boolean(
    lastAssistant &&
      queryFirstVisible(
        lastAssistant,
        GEMINI_SELECTORS.cloudConnectorBusyIndicators,
        (el) => !isInsideThoughts(el),
      ),
  );
  const assistantAriaBusy = Boolean(
    lastAssistant &&
      (lastAssistant.getAttribute('aria-busy') === 'true' ||
        queryFirstVisible(lastAssistant, ['[aria-busy="true"]'], (el) => !isInsideThoughts(el))),
  );
  const busyIndicator = Boolean(
    queryFirstVisible(doc, GEMINI_SELECTORS.streamingIndicators, (el) => !isInsideHostModalDialog(el)) ||
      (lastAssistant && lastAssistant.getAttribute('data-streaming') === 'true') ||
      assistantAriaBusy ||
      cloudToolBusy,
  );
  const generating = stopGeneratingActive || busyIndicator;

  const extractedAssistant = lastAssistant
    ? extractAssistantTextAndDisplay(
        lastAssistant,
        generating,
        GEMINI_SELECTORS.gcbCodeBlocks,
        gcbCodeBlocks,
      )
    : { text: '', displayProse: '', streamingGcbBlock: false, streamingGcbRaw: undefined };
  const text = extractedAssistant.text;
  const display = extractedAssistant;

  let nativeConfirmationPending: string | null = null;
  if (lastAssistant) {
    const confirmCard = queryFirstVisible<HTMLElement>(
      lastAssistant,
      GEMINI_SELECTORS.nativeConnectorConfirmCards,
      (el) => !isInsideThoughts(el),
    );
    if (confirmCard) {
      const enabledButtons = Array.from(confirmCard.querySelectorAll<HTMLButtonElement>('button')).filter(
        (b) => !b.disabled,
      );
      if (enabledButtons.length > 0) {
        const rawSummary = (confirmCard.textContent ?? '').replace(/\s+/g, ' ').trim();
        nativeConfirmationPending = rawSummary.slice(0, 160) || 'Gemini 云端连接器请求操作确认';
      }
    }
  }

  const composerEl = queryFirstVisible<HTMLElement>(
    doc,
    GEMINI_SELECTORS.composerInputs,
    (el) => !isInsideHostModalDialog(el),
  );
  const composerReady = Boolean(composerEl);
  const draft = composerEl ? readComposerInputText(composerEl) : '';
  const lastUserText = lastUser ? extractUserText(lastUser) : '';

  let error: string | null = null;
  let platformBlocked = false;
  for (const sel of GEMINI_SELECTORS.platformAlertBanners) {
    const alerts = Array.from(doc.querySelectorAll<HTMLElement>(sel));
    for (const alertEl of alerts) {
      if (isInsideGcbUi(alertEl) || !isElementVisible(alertEl)) continue;
      const msg = (alertEl.textContent ?? '').trim();
      if (!msg) continue;
      error = msg;
      const lower = msg.toLowerCase();
      if (PLATFORM_BLOCK_KEYWORDS.some((kw) => lower.includes(kw))) {
        platformBlocked = true;
      }
    }
  }

  const hasResponseActions = hasVisibleResponseActions(lastAssistant);
  const thinkingPlaceholderActive = Boolean(
    !generating &&
      lastAssistant &&
      !hasResponseActions &&
      gcbCodeBlocks.length === 0 &&
      !display.streamingGcbBlock &&
      display.displayProse.length === 0 &&
      isThinkingOnlyPlaceholderText(text),
  );
  const effectiveGenerating = generating || thinkingPlaceholderActive;
  const assistantFollowsUser = Boolean(
    lastAssistant &&
      (!lastUser ||
        Boolean(lastUser.compareDocumentPosition(lastAssistant) & Node.DOCUMENT_POSITION_FOLLOWING)),
  );
  const allowThinkingFallback =
    !display.displayProse && !display.streamingGcbBlock && gcbCodeBlocks.length === 0;

  let thinkingStatus: string | null = null;
  let pendingAssistantTurn = false;
  if (effectiveGenerating) {
    if (assistantFollowsUser && lastAssistant) {
      thinkingStatus = extractAssistantThinkingStatus(lastAssistant, {
        allowFallbackScan: allowThinkingFallback,
      });
      if (!thinkingStatus && allowThinkingFallback) {
        thinkingStatus = extractThinkingStatusFromSiblingTurnElements(lastAssistant, {
          onlyAfterReference: false,
        });
      }
    } else if (lastUser) {
      thinkingStatus = extractThinkingStatusFromSiblingTurnElements(lastUser, {
        onlyAfterReference: true,
      });
      pendingAssistantTurn = Boolean(thinkingStatus);
    }
  }

  const measuredThoughtsLength = measureAssistantThoughtsLength(lastAssistant);
  const thinkingTextLength =
    effectiveGenerating && thinkingStatus
      ? Math.max(measuredThoughtsLength, thinkingStatus.length)
      : measuredThoughtsLength;

  const intervention = detectPlatformHumanIntervention(doc, locationHref, {
    existingError: error,
    existingBlocked: platformBlocked,
    composerReady,
  });
  if (intervention.blocked) {
    platformBlocked = true;
    if (!error && intervention.reason) {
      error = intervention.reason;
    }
  }

  return {
    route,
    conversationKey,
    assistantMessageKey,
    userMessageKey,
    assistantTurnCount: assistantEls.length,
    userTurnCount: userEls.length,
    text,
    gcbCodeBlocks,
    displayProse: display.displayProse,
    hasResponseActions,
    streamingGcbBlock: display.streamingGcbBlock,
    streamingGcbRaw: display.streamingGcbRaw,
    thinkingTextLength,
    thinkingStatus,
    ...(pendingAssistantTurn ? { pendingAssistantTurn: true } : {}),
    generating: effectiveGenerating,
    cloudToolBusy,
    nativeConfirmationPending,
    draft,
    composerReady,
    lastUserText,
    error,
    platformBlocked,
    ...(intervention.kind ? { platformBlockKind: intervention.kind } : {}),
    documentId,
  };
}
