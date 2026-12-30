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
  isThoughtsElement,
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

const BUILTIN_GEMINI_GCB_SELECTORS = new Set([
  'pre code.language-gcb',
  'code[data-language="gcb"]',
  'code-block[data-lang="gcb"] pre',
  'pre[data-gcb-fence="true"]',
]);

function isLocallyHiddenInTurn(el: Element): boolean {
  if (
    el.hasAttribute('hidden') ||
    el.getAttribute('aria-hidden') === 'true' ||
    el.classList.contains('cdk-visually-hidden') ||
    el.classList.contains('sr-only') ||
    el.classList.contains('visually-hidden')
  ) {
    return true;
  }
  const htmlEl = el as HTMLElement;
  return Boolean(
    htmlEl.style && (htmlEl.style.display === 'none' || htmlEl.style.visibility === 'hidden'),
  );
}

function extractGeminiAssistantGcbBlocks(el: HTMLElement): string[] {
  // Check any custom runtime-overridden selectors first so selector-overrides.json stays authoritative.
  const customSelectors = GEMINI_SELECTORS.gcbCodeBlocks.filter(
    (sel) => !BUILTIN_GEMINI_GCB_SELECTORS.has(sel),
  );
  if (customSelectors.length > 0) {
    const customOut: string[] = [];
    for (const sel of customSelectors) {
      let blocks: NodeListOf<HTMLElement>;
      try {
        blocks = el.querySelectorAll<HTMLElement>(sel);
      } catch {
        continue;
      }
      if (blocks.length > 0) {
        const seenCustom = new Set<string>();
        for (let i = 0; i < blocks.length; i += 1) {
          const block = blocks[i]!;
          const rawText = block.textContent ?? '';
          if (!rawText.trim()) continue;
          if (
            block.closest('blockquote') ||
            isInsideThoughts(block, el) ||
            isHiddenWithinTurn(block, el)
          ) {
            continue;
          }
          const codeText = normalizeCodeBlockText(rawText);
          if (codeText && !isStandaloneGcbResultsJson(codeText) && !seenCustom.has(codeText)) {
            seenCustom.add(codeText);
            customOut.push(codeText);
          }
        }
        if (customOut.length > 0) return customOut;
      }
    }
  }

  // Single-pass linear DFS over `el` collecting explicit GCB buckets (matching priority order)
  // and generic fallback GCB JSON blocks simultaneously while skipping thoughts, blockquotes,
  // hidden subtrees, and empty `<code-block>` internals.
  const explicitBuckets: string[][] = [[], [], [], []];
  const seenBuckets: Set<string>[] = [new Set(), new Set(), new Set(), new Set()];
  const genericOut: string[] = [];
  const seenGeneric = new Set<string>();

  const pushExplicit = (bucketIdx: number, rawText: string) => {
    if (!rawText.trim()) return;
    const codeText = normalizeCodeBlockText(rawText);
    if (codeText && !isStandaloneGcbResultsJson(codeText) && !seenBuckets[bucketIdx]!.has(codeText)) {
      seenBuckets[bucketIdx]!.add(codeText);
      explicitBuckets[bucketIdx]!.push(codeText);
    }
  };

  const pushGeneric = (rawText: string) => {
    if (rawText.length < 18 || rawText.indexOf('{') === -1 || rawText.indexOf('}') === -1) {
      return;
    }
    const codeText = normalizeCodeBlockText(rawText);
    if (codeText && !seenGeneric.has(codeText) && isStandaloneGcbV1Json(codeText)) {
      seenGeneric.add(codeText);
      genericOut.push(codeText);
    }
  };

  type WalkFrame = { node: Element; inPre: boolean; inGcbCodeBlock: boolean; inCodeBlock: boolean };
  const stack: WalkFrame[] = [];
  for (let c = el.lastElementChild; c; c = c.previousElementSibling) {
    stack.push({ node: c, inPre: false, inGcbCodeBlock: false, inCodeBlock: false });
  }

  while (stack.length > 0) {
    const frame = stack.pop()!;
    const cur = frame.node;
    const tag = cur.tagName;
    if (
      tag === 'BLOCKQUOTE' ||
      tag === 'SVG' ||
      tag === 'STYLE' ||
      tag === 'SCRIPT' ||
      tag === 'NOSCRIPT' ||
      isThoughtsElement(cur) ||
      isLocallyHiddenInTurn(cur)
    ) {
      continue;
    }

    if (tag === 'CODE') {
      const rawText = cur.textContent ?? '';
      if (rawText.trim()) {
        if (frame.inPre && cur.classList.contains('language-gcb')) {
          pushExplicit(0, rawText);
        }
        if (cur.getAttribute('data-language') === 'gcb') {
          pushExplicit(1, rawText);
        }
        if (frame.inPre || frame.inCodeBlock) {
          pushGeneric(rawText);
        }
      }
      continue;
    }

    if (tag === 'PRE') {
      const rawText = cur.textContent ?? '';
      if (rawText.trim()) {
        if (frame.inGcbCodeBlock) {
          pushExplicit(2, rawText);
        }
        if (cur.getAttribute('data-gcb-fence') === 'true') {
          pushExplicit(3, rawText);
        }
        let hasNestedCode = false;
        for (let c = cur.lastElementChild; c; c = c.previousElementSibling) {
          if (c.tagName === 'CODE' || c.getElementsByTagName('code').length > 0) {
            hasNestedCode = true;
          }
          stack.push({
            node: c,
            inPre: true,
            inGcbCodeBlock: frame.inGcbCodeBlock,
            inCodeBlock: frame.inCodeBlock,
          });
        }
        if (!hasNestedCode) {
          pushGeneric(rawText);
        }
      }
      continue;
    }

    const nextInCodeBlock = frame.inCodeBlock || tag === 'CODE-BLOCK';
    const nextInGcbCodeBlock =
      frame.inGcbCodeBlock || (tag === 'CODE-BLOCK' && cur.getAttribute('data-lang') === 'gcb');

    // Fast skip: for a non-gcb `<code-block>` whose entire text has no `{` or `}`, skip its decoration/buttons.
    if (tag === 'CODE-BLOCK' && !nextInGcbCodeBlock) {
      const quickPre = cur.getElementsByTagName('pre')[0];
      const quickCode = cur.getElementsByTagName('code')[0];
      const quickRaw = (quickCode ?? quickPre)?.textContent ?? '';
      if (!quickRaw.trim()) {
        continue;
      }
      // Still check explicit classes/attributes on quickCode/quickPre in O(1)
      if (quickCode) {
        if (!isLocallyHiddenInTurn(quickCode) && (!quickPre || !isLocallyHiddenInTurn(quickPre))) {
          if (quickPre && quickCode.classList.contains('language-gcb')) {
            pushExplicit(0, quickRaw);
          }
          if (quickCode.getAttribute('data-language') === 'gcb') {
            pushExplicit(1, quickRaw);
          }
          if (quickPre && quickPre.getAttribute('data-gcb-fence') === 'true') {
            pushExplicit(3, quickPre.textContent ?? '');
          }
          pushGeneric(quickRaw);
        }
        continue;
      }
      if (quickPre) {
        if (!isLocallyHiddenInTurn(quickPre)) {
          if (quickPre.getAttribute('data-gcb-fence') === 'true') {
            pushExplicit(3, quickRaw);
          }
          pushGeneric(quickRaw);
        }
        continue;
      }
    }

    for (let c = cur.lastElementChild; c; c = c.previousElementSibling) {
      stack.push({
        node: c,
        inPre: frame.inPre,
        inGcbCodeBlock: nextInGcbCodeBlock,
        inCodeBlock: nextInCodeBlock,
      });
    }
  }

  for (let b = 0; b < explicitBuckets.length; b += 1) {
    if (explicitBuckets[b]!.length > 0) {
      return explicitBuckets[b]!;
    }
  }
  return genericOut;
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

function hasVisibleResponseActions(el: HTMLElement | null): boolean {
  if (!el) return false;
  const checkCollection = (list: HTMLCollectionOf<Element>): boolean => {
    for (let i = 0; i < list.length; i += 1) {
      const container = list[i] as HTMLElement;
      if (isInsideThoughts(container, el) || isHiddenWithinTurn(container, el)) continue;
      const buttons = container.getElementsByTagName('button');
      for (let j = 0; j < buttons.length; j += 1) {
        const b = buttons[j] as HTMLButtonElement;
        if (!isHiddenWithinTurn(b, el) && !b.disabled && b.getAttribute('aria-disabled') !== 'true') {
          return true;
        }
      }
    }
    return false;
  };
  return (
    checkCollection(el.getElementsByTagName('message-actions')) ||
    checkCollection(el.getElementsByTagName('response-actions')) ||
    checkCollection(el.getElementsByClassName('response-footer')) ||
    checkCollection(el.getElementsByClassName('actions-container-v2'))
  );
}

const BUILTIN_GEMINI_CLOUD_BUSY_SELECTORS = new Set([
  'tool-call-step[data-status="running"]',
  'mcp-tool-call[data-status="running"]',
  'extension-processing',
  'mat-progress-spinner',
  'mat-spinner',
  '[data-gcb-role="cloud-connector-busy"]',
]);

const BUILTIN_GEMINI_CONFIRM_CARD_SELECTORS = new Set([
  'action-confirmation-card',
  'tool-confirmation-card',
  'mcp-confirmation-card',
  'extension-confirmation-card',
  '[data-test-id*="confirmation-card"]',
  '[class*="confirmation-card" i]',
  '[data-gcb-role="native-connector-confirm"]',
]);

const GEMINI_LAST_ASSISTANT_SKIP_TAGS = new Set([
  'CODE-BLOCK',
  'MS-CODE-BLOCK',
  'PRE',
  'SVG',
  'STYLE',
  'SCRIPT',
  'NOSCRIPT',
]);

const GEMINI_CONFIRM_CARD_TAGS = new Set([
  'ACTION-CONFIRMATION-CARD',
  'TOOL-CONFIRMATION-CARD',
  'MCP-CONFIRMATION-CARD',
  'EXTENSION-CONFIRMATION-CARD',
]);

const GEMINI_CLOUD_BUSY_TAGS = new Set([
  'EXTENSION-PROCESSING',
  'MAT-PROGRESS-SPINNER',
  'MAT-SPINNER',
]);

/**
 * Single-pass pruned DFS over `lastAssistant` (skipping thoughts, `<code-block>`, `<pre>`, `<svg>`)
 * replacing 3 separate full-subtree `querySelectorAll` calls for cloudToolBusy, aria-busy, and confirm cards.
 */
function scanLastAssistantStatus(lastAssistant: HTMLElement): {
  cloudToolBusy: boolean;
  assistantAriaBusy: boolean;
  confirmCard: HTMLElement | null;
} {
  let cloudToolBusy = false;
  let assistantAriaBusy = lastAssistant.getAttribute('aria-busy') === 'true';
  let confirmCard: HTMLElement | null = null;

  const stack: Element[] = [];
  for (let c = lastAssistant.lastElementChild; c; c = c.previousElementSibling) {
    stack.push(c);
  }
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const tag = cur.tagName;
    if (GEMINI_LAST_ASSISTANT_SKIP_TAGS.has(tag) || isThoughtsElement(cur)) {
      continue;
    }
    if (!assistantAriaBusy && cur.getAttribute('aria-busy') === 'true' && isElementVisible(cur)) {
      assistantAriaBusy = true;
    }
    if (!cloudToolBusy) {
      const gcbRole = cur.getAttribute('data-gcb-role');
      const isCloudBusyCandidate =
        GEMINI_CLOUD_BUSY_TAGS.has(tag) ||
        gcbRole === 'cloud-connector-busy' ||
        ((tag === 'TOOL-CALL-STEP' || tag === 'MCP-TOOL-CALL') &&
          cur.getAttribute('data-status') === 'running');
      if (isCloudBusyCandidate && isElementVisible(cur)) {
        cloudToolBusy = true;
      }
    }
    if (!confirmCard) {
      const gcbRole = cur.getAttribute('data-gcb-role');
      const testId = cur.getAttribute('data-test-id') ?? '';
      const rawCls = (cur as HTMLElement).className;
      const cls = typeof rawCls === 'string' ? rawCls : '';
      const isConfirmCandidate =
        GEMINI_CONFIRM_CARD_TAGS.has(tag) ||
        gcbRole === 'native-connector-confirm' ||
        (testId.length >= 17 && testId.includes('confirmation-card')) ||
        (cls.length >= 17 && /confirmation-card/i.test(cls));
      if (isConfirmCandidate && isElementVisible(cur)) {
        confirmCard = cur as HTMLElement;
      }
    }
    if (cloudToolBusy && assistantAriaBusy && confirmCard) {
      break;
    }
    for (let c = cur.lastElementChild; c; c = c.previousElementSibling) {
      stack.push(c);
    }
  }

  // Respect any custom runtime selector overrides if present.
  if (!cloudToolBusy) {
    const customBusy = GEMINI_SELECTORS.cloudConnectorBusyIndicators.filter(
      (s) => !BUILTIN_GEMINI_CLOUD_BUSY_SELECTORS.has(s),
    );
    if (customBusy.length > 0) {
      cloudToolBusy = Boolean(
        queryFirstVisible(lastAssistant, customBusy, (el) => !isInsideThoughts(el, lastAssistant)),
      );
    }
  }
  if (!confirmCard) {
    const customConfirm = GEMINI_SELECTORS.nativeConnectorConfirmCards.filter(
      (s) => !BUILTIN_GEMINI_CONFIRM_CARD_SELECTORS.has(s),
    );
    if (customConfirm.length > 0) {
      confirmCard = queryFirstVisible<HTMLElement>(
        lastAssistant,
        customConfirm,
        (el) => !isInsideThoughts(el, lastAssistant),
      );
    }
  }

  return { cloudToolBusy, assistantAriaBusy, confirmCard };
}

const cachedGeminiComposerByDoc = new WeakMap<Document, HTMLElement>();

const BUILTIN_GEMINI_STOP_SELECTORS = new Set([
  'button.send-button.stop',
  'button[data-test-id="stop-button"]',
  'button[data-testid="stop-button"]',
  'button[aria-label*="Stop response" i]',
  'button[aria-label*="Stop generating" i]',
  'button[aria-label="Stop" i]',
  'button[aria-label*="停止生成"]',
  'button[aria-label*="停止回应"]',
  'button[aria-label*="停止回答"]',
  'button[aria-label*="停止回應"]',
  'button[aria-label="停止"]',
  '[data-gcb-role="stop-button"]',
]);

const GEMINI_STOP_ARIA_RE =
  /stop\s+(?:response|generating)|^stop$|停止(?:生成|回应|回答|回應)?$/i;

function findGeminiStopButtonFast(doc: Document): HTMLButtonElement | null {
  // Fast native class lookup first (Gemini's primary stop button).
  const sendBtns = doc.getElementsByClassName('send-button');
  for (let i = 0; i < sendBtns.length; i += 1) {
    const btn = sendBtns[i] as HTMLButtonElement;
    if (
      btn.tagName === 'BUTTON' &&
      btn.classList.contains('stop') &&
      isElementVisible(btn) &&
      !isInsideHostModalDialog(btn) &&
      !btn.closest('model-response, [data-message-author-role="model"]')
    ) {
      return btn;
    }
  }

  // Single pruned DFS skipping conversation turns & code blocks (so 1500+ copy buttons are never scanned).
  const root = doc.body ?? doc.documentElement;
  if (root) {
    const stack: Element[] = [];
    for (let c = root.lastElementChild; c; c = c.previousElementSibling) {
      stack.push(c);
    }
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur.id === 'gcb-inpage-workbench-host' || cur.getAttribute('data-gcb-ui') === 'true') {
        continue;
      }
      const tag = cur.tagName;
      if (
        tag === 'CODE-BLOCK' ||
        tag === 'MS-CODE-BLOCK' ||
        tag === 'PRE' ||
        tag === 'SVG' ||
        tag === 'STYLE' ||
        tag === 'SCRIPT' ||
        tag === 'NOSCRIPT'
      ) {
        continue;
      }
      const gcbRole = cur.getAttribute('data-gcb-role');
      if (gcbRole === 'stop-button') {
        if (isElementVisible(cur) && !isInsideHostModalDialog(cur)) {
          return cur as HTMLButtonElement;
        }
        continue;
      }
      if (tag === 'MODEL-RESPONSE' || cur.getAttribute('data-message-author-role') === 'model') {
        // Still allow explicit `[data-gcb-role="stop-button"]` inside model-response only if present? Skip normal children.
        continue;
      }
      if (tag === 'BUTTON') {
        const testId = cur.getAttribute('data-test-id') ?? cur.getAttribute('data-testid') ?? '';
        const aria = cur.getAttribute('aria-label') ?? '';
        if (
          testId === 'stop-button' ||
          (aria && GEMINI_STOP_ARIA_RE.test(aria.trim()))
        ) {
          if (isElementVisible(cur) && !isInsideHostModalDialog(cur)) {
            return cur as HTMLButtonElement;
          }
        }
        continue;
      }
      for (let c = cur.lastElementChild; c; c = c.previousElementSibling) {
        stack.push(c);
      }
    }
  }

  const customStop = GEMINI_SELECTORS.stopButtons.filter(
    (s) => !BUILTIN_GEMINI_STOP_SELECTORS.has(s),
  );
  if (customStop.length > 0) {
    return queryFirstVisible<HTMLButtonElement>(
      doc,
      customStop,
      (btn) =>
        !isInsideHostModalDialog(btn) &&
        (btn.getAttribute('data-gcb-role') === 'stop-button' ||
          !btn.closest('model-response, [data-message-author-role="model"]')),
    );
  }
  return null;
}

const BUILTIN_GEMINI_STREAMING_SELECTORS = new Set([
  'model-response[data-streaming="true"]',
  'model-response[aria-busy="true"]',
  '[data-message-author-role="model"][aria-busy="true"]',
  '.response-streaming',
  '[data-gcb-role="assistant-message"][aria-busy="true"]',
  '[data-generating="true"]',
]);

function hasGeminiStreamingIndicatorFast(
  doc: Document,
  assistantEls: readonly HTMLElement[],
): boolean {
  for (let i = assistantEls.length - 1; i >= 0; i -= 1) {
    const a = assistantEls[i]!;
    if (
      (a.getAttribute('data-streaming') === 'true' ||
        a.getAttribute('aria-busy') === 'true' ||
        a.getAttribute('data-generating') === 'true') &&
      isElementVisible(a) &&
      !isInsideHostModalDialog(a)
    ) {
      return true;
    }
  }
  const streamingClasses = doc.getElementsByClassName('response-streaming');
  for (let i = 0; i < streamingClasses.length; i += 1) {
    const el = streamingClasses[i]!;
    if (isElementVisible(el) && !isInsideHostModalDialog(el)) return true;
  }
  // Pruned DFS for `[data-generating="true"]` skipping code blocks/SVG.
  const root = doc.body ?? doc.documentElement;
  if (root) {
    const stack: Element[] = [];
    for (let c = root.lastElementChild; c; c = c.previousElementSibling) {
      stack.push(c);
    }
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur.id === 'gcb-inpage-workbench-host' || cur.getAttribute('data-gcb-ui') === 'true') {
        continue;
      }
      const tag = cur.tagName;
      if (
        tag === 'CODE-BLOCK' ||
        tag === 'MS-CODE-BLOCK' ||
        tag === 'PRE' ||
        tag === 'SVG' ||
        tag === 'STYLE' ||
        tag === 'SCRIPT' ||
        tag === 'NOSCRIPT'
      ) {
        continue;
      }
      if (
        cur.getAttribute('data-generating') === 'true' &&
        isElementVisible(cur) &&
        !isInsideHostModalDialog(cur)
      ) {
        return true;
      }
      for (let c = cur.lastElementChild; c; c = c.previousElementSibling) {
        stack.push(c);
      }
    }
  }
  const customStreaming = GEMINI_SELECTORS.streamingIndicators.filter(
    (s) => !BUILTIN_GEMINI_STREAMING_SELECTORS.has(s),
  );
  if (customStreaming.length > 0) {
    return Boolean(
      queryFirstVisible(doc, customStreaming, (el) => !isInsideHostModalDialog(el)),
    );
  }
  return false;
}

function findGeminiComposerFast(doc: Document): HTMLElement | null {
  const cached = cachedGeminiComposerByDoc.get(doc);
  if (cached && cached.isConnected && isElementVisible(cached) && !isInsideHostModalDialog(cached)) {
    return cached;
  }
  const richTextareas = doc.getElementsByTagName('rich-textarea');
  for (let i = 0; i < richTextareas.length; i += 1) {
    const rt = richTextareas[i]!;
    const found = queryFirstVisible<HTMLElement>(
      rt,
      [
        '[contenteditable="true"][role="textbox"]',
        '.ql-editor[contenteditable="true"]',
        '[contenteditable="true"]',
      ],
      (el) => !isInsideHostModalDialog(el),
    );
    if (found) {
      cachedGeminiComposerByDoc.set(doc, found);
      return found;
    }
  }
  const found = queryFirstVisible<HTMLElement>(
    doc,
    GEMINI_SELECTORS.composerInputs,
    (el) => !isInsideHostModalDialog(el),
  );
  if (found) {
    cachedGeminiComposerByDoc.set(doc, found);
  }
  return found;
}

const BUILTIN_GEMINI_ALERT_SELECTORS = new Set([
  '[role="alert"]',
  '[data-gcb-role="platform-error"]',
]);

function collectGeminiPlatformAlertsFast(doc: Document): HTMLElement[] {
  const alerts: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();
  const root = doc.body ?? doc.documentElement;
  if (root) {
    const stack: Element[] = [];
    for (let c = root.lastElementChild; c; c = c.previousElementSibling) {
      stack.push(c);
    }
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (cur.id === 'gcb-inpage-workbench-host' || cur.getAttribute('data-gcb-ui') === 'true') {
        continue;
      }
      const tag = cur.tagName;
      if (
        tag === 'CODE-BLOCK' ||
        tag === 'MS-CODE-BLOCK' ||
        tag === 'PRE' ||
        tag === 'SVG' ||
        tag === 'STYLE' ||
        tag === 'SCRIPT' ||
        tag === 'NOSCRIPT'
      ) {
        continue;
      }
      if (
        cur.getAttribute('role') === 'alert' ||
        cur.getAttribute('data-gcb-role') === 'platform-error'
      ) {
        const h = cur as HTMLElement;
        if (!seen.has(h)) {
          seen.add(h);
          alerts.push(h);
        }
      }
      for (let c = cur.lastElementChild; c; c = c.previousElementSibling) {
        stack.push(c);
      }
    }
  }
  const customAlerts = GEMINI_SELECTORS.platformAlertBanners.filter(
    (s) => !BUILTIN_GEMINI_ALERT_SELECTORS.has(s),
  );
  for (const sel of customAlerts) {
    const matches = doc.querySelectorAll<HTMLElement>(sel);
    for (let i = 0; i < matches.length; i += 1) {
      const h = matches[i]!;
      if (!seen.has(h) && !isInsideGcbUi(h)) {
        seen.add(h);
        alerts.push(h);
      }
    }
  }
  return alerts;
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

  const stopBtn = findGeminiStopButtonFast(doc);
  const stopGeneratingActive = Boolean(
    stopBtn && !stopBtn.disabled && stopBtn.getAttribute('aria-disabled') !== 'true',
  );
  const lastAssistantStatus = lastAssistant
    ? scanLastAssistantStatus(lastAssistant)
    : { cloudToolBusy: false, assistantAriaBusy: false, confirmCard: null };
  const cloudToolBusy = lastAssistantStatus.cloudToolBusy;
  const assistantAriaBusy = lastAssistantStatus.assistantAriaBusy;
  const busyIndicator = Boolean(
    hasGeminiStreamingIndicatorFast(doc, assistantEls) ||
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
  if (lastAssistantStatus.confirmCard) {
    const confirmCard = lastAssistantStatus.confirmCard;
    const enabledButtons = Array.from(confirmCard.getElementsByTagName('button')).filter(
      (b) => !b.disabled,
    );
    if (enabledButtons.length > 0) {
      const rawSummary = (confirmCard.textContent ?? '').replace(/\s+/g, ' ').trim();
      nativeConfirmationPending = rawSummary.slice(0, 160) || 'Gemini 云端连接器请求操作确认';
    }
  }

  const composerEl = findGeminiComposerFast(doc);
  const composerReady = Boolean(composerEl);
  const draft = composerEl ? readComposerInputText(composerEl) : '';
  const lastUserText = lastUser ? extractUserText(lastUser) : '';

  let error: string | null = null;
  let platformBlocked = false;
  for (const alertEl of collectGeminiPlatformAlertsFast(doc)) {
    if (!isElementVisible(alertEl)) continue;
    const msg = (alertEl.textContent ?? '').trim();
    if (!msg) continue;
    error = msg;
    const lower = msg.toLowerCase();
    if (PLATFORM_BLOCK_KEYWORDS.some((kw) => lower.includes(kw))) {
      platformBlocked = true;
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
