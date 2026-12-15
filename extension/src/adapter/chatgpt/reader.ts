import { classifyDomUserTurn } from '../../storage/history-sync';
import {
  extractAssistantDisplay,
  extractAssistantText,
  extractAssistantThinkingStatus,
  extractRawGcbFences,
  extractUserTurnBlockText,
  isStandaloneGcbResultsJson,
  isStandaloneGcbV1Json,
  measureAssistantThoughtsLength,
  normalizeCodeBlockText,
} from '../common/display';
import {
  isButtonInteractable,
  isElementVisible,
  isHiddenWithinTurn,
  isInsideGcbUi,
  isInsideHostModalDialog,
  isInsideThoughts,
  PLATFORM_BLOCK_KEYWORDS,
} from '../common/dom';
import { ConversationSnapshot, ConversationTranscript, DomTranscriptTurn } from '../common/types';
import {
  CHATGPT_BUSY_DOC_SELECTOR,
  CHATGPT_CANVAS_BUSY_CARD_SELECTOR,
  CHATGPT_CANVAS_OR_CODE_BUSY_LABEL_RE,
  CHATGPT_INLINE_PLATFORM_ERROR_RE,
  CHATGPT_RESPONSE_ACTIONS_SELECTOR,
  CHATGPT_SELECTORS,
  CHATGPT_STOP_LABEL_RE,
  CHATGPT_TURN_BUSY_SELECTOR,
  isInsideChatGptTurn,
} from './selectors';

/**
 * Normalizes a ChatGPT Web pathname by stripping trailing slashes.
 */
export function normalizeChatGptPathname(pathname: string): string {
  const cleaned = (pathname || '/').replace(/\/+$/, '');
  return cleaned || '/';
}

/**
 * Strict URL allowlist for ChatGPT Web conversation pages that host a prompt composer.
 * Covers:
 * - `/` (home new chat, including `?model=...` and `?temporary-chat=true`)
 * - `/c/<conversationId>` (standard conversation thread)
 * - `/g/<gizmoOrProjectId>`, `/g/<gizmoOrProjectId>/project`, `/g/<gizmoOrProjectId>/c/<conversationId>`
 * Explicitly excludes store/management/readonly routes: `/gpts`, `/g/create`, `/g/.../edit`,
 * `/settings`, `/admin`, `/workspace`, `/share/*`, `/s/*`, `/codex/*`, `/sora/*`, `/images/*`, `/auth/*`.
 */
export function isSupportedChatGptChatPathname(pathname: string): boolean {
  const norm = normalizeChatGptPathname(pathname);
  if (norm === '/') {
    return true;
  }
  if (/^\/c\/[A-Za-z0-9_-]+$/i.test(norm)) {
    return true;
  }
  if (/^\/g\/(?!create(?:\/|$))[A-Za-z0-9_-]+(?:\/project|\/c\/[A-Za-z0-9_-]+)?$/i.test(norm)) {
    return true;
  }
  return false;
}

/**
 * Derives stable conversation keys across ChatGPT standard chats (`/c/<id>`) and
 * Custom GPT / Project chats (`/g/<gizmo>/c/<id>`), keeping the same key `chatgpt:c:<id>`
 * even if the user navigates between `/c/<id>` and `/g/<project>/c/<id>`.
 */
export function deriveChatGptConversationKey(pathname: string, _search = ''): string {
  const norm = normalizeChatGptPathname(pathname);
  const convMatch = norm.match(/^(?:\/g\/[A-Za-z0-9_-]+)?\/c\/([A-Za-z0-9_-]+)$/i);
  if (convMatch?.[1]) {
    return `chatgpt:c:${convMatch[1]}`;
  }
  return 'conv:new';
}

export function findChatGptComposer(root: ParentNode): HTMLElement | null {
  for (const sel of CHATGPT_SELECTORS.composerInputs) {
    const matches = root.querySelectorAll<HTMLElement>(sel);
    for (const el of matches) {
      if (isInsideGcbUi(el) || isInsideHostModalDialog(el) || isInsideChatGptTurn(el)) {
        continue;
      }
      if (isElementVisible(el)) {
        return el;
      }
    }
  }
  return null;
}

export function readChatGptComposerDraft(composer: HTMLElement | null): string {
  if (!composer) return '';
  if (composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement) {
    return composer.value.trim();
  }
  return (composer.textContent ?? '').replace(/[\u200B-\u200D\uFEFF\u00A0]/g, ' ').trim();
}

export function findVisibleChatGptButton(
  root: ParentNode,
  selectors: readonly string[],
): HTMLButtonElement | null {
  for (const sel of selectors) {
    const matches = root.querySelectorAll<HTMLButtonElement>(sel);
    for (const btn of matches) {
      if (isInsideGcbUi(btn) || isInsideHostModalDialog(btn)) continue;
      if (isElementVisible(btn)) {
        return btn;
      }
    }
  }
  return null;
}

export function findChatGptStopButton(doc: Document): HTMLButtonElement | null {
  const explicitStop = findVisibleChatGptButton(doc, CHATGPT_SELECTORS.stopButtons);
  if (explicitStop && isButtonInteractable(explicitStop)) {
    return explicitStop;
  }
  const formButtons = Array.from(doc.querySelectorAll<HTMLButtonElement>('form button'));
  for (const btn of formButtons) {
    if (isInsideGcbUi(btn) || isInsideHostModalDialog(btn) || !isButtonInteractable(btn)) continue;
    const label = [
      btn.getAttribute('aria-label') ?? '',
      btn.getAttribute('title') ?? '',
      btn.getAttribute('data-testid') ?? '',
    ]
      .join(' ')
      .trim();
    if (label && CHATGPT_STOP_LABEL_RE.test(label)) {
      return btn;
    }
  }
  return null;
}

export function isChatGptStopIndicatorPresent(doc: Document): boolean {
  const explicitStop = findVisibleChatGptButton(doc, CHATGPT_SELECTORS.stopButtons);
  if (explicitStop) {
    return true;
  }
  return Boolean(findChatGptStopButton(doc));
}

function classifyChatGptTurnRole(turnEl: HTMLElement): 'user' | 'assistant' | null {
  const explicitTurn = (
    turnEl.getAttribute('data-turn') ||
    turnEl.getAttribute('data-message-author-role') ||
    turnEl.getAttribute('data-gcb-role') ||
    ''
  ).toLowerCase();
  if (explicitTurn === 'user' || explicitTurn === 'user-message') return 'user';
  if (
    explicitTurn === 'assistant' ||
    explicitTurn === 'model' ||
    explicitTurn === 'assistant-message'
  ) {
    return 'assistant';
  }
  if (turnEl.querySelector('[data-message-author-role="assistant"]')) {
    return 'assistant';
  }
  if (turnEl.querySelector('[data-message-author-role="user"]')) {
    return 'user';
  }
  return null;
}

export interface ParsedChatGptTurns {
  userEls: HTMLElement[];
  assistantEls: HTMLElement[];
  orderedTurns: Array<{ role: 'user' | 'assistant'; el: HTMLElement; roleIdx: number }>;
  lastTurnRole: 'user' | 'assistant' | null;
}

/**
 * Collects ordered User / Assistant turns on ChatGPT Web.
 * Groups multi-part assistant responses (such as Reasoning + Web Search + final GCB code block)
 * by outer `<article data-testid^="conversation-turn-">` whenever present so a multi-chunk turn
 * never inflates `assistantTurnCount`.
 */
export function collectChatGptTurns(doc: Document): ParsedChatGptTurns {
  const userEls: HTMLElement[];
  const assistantEls: HTMLElement[];
  userEls = [];
  assistantEls = [];
  const orderedTurns: Array<{ role: 'user' | 'assistant'; el: HTMLElement; roleIdx: number }> = [];
  let lastTurnRole: 'user' | 'assistant' | null = null;

  let rawTurnContainers: HTMLElement[] = [];
  for (const sel of CHATGPT_SELECTORS.turnContainers) {
    const found = Array.from(doc.querySelectorAll<HTMLElement>(sel)).filter(
      (el) => !isInsideGcbUi(el),
    );
    if (found.length > 0) {
      rawTurnContainers = found;
      break;
    }
  }

  if (rawTurnContainers.length > 0) {
    for (const t of rawTurnContainers) {
      const role = classifyChatGptTurnRole(t);
      if (role === 'user') {
        orderedTurns.push({ role: 'user', el: t, roleIdx: userEls.length });
        userEls.push(t);
        lastTurnRole = 'user';
      } else if (role === 'assistant') {
        orderedTurns.push({ role: 'assistant', el: t, roleIdx: assistantEls.length });
        assistantEls.push(t);
        lastTurnRole = 'assistant';
      }
    }
    if (orderedTurns.length > 0) {
      return { userEls, assistantEls, orderedTurns, lastTurnRole };
    }
  }

  const directMsgNodes = Array.from(
    doc.querySelectorAll<HTMLElement>(
      '[data-message-author-role="user"], [data-message-author-role="assistant"], [data-gcb-role="user-message"], [data-gcb-role="assistant-message"]',
    ),
  ).filter((el) => !isInsideGcbUi(el));

  for (const el of directMsgNodes) {
    const role = classifyChatGptTurnRole(el);
    if (role === 'user') {
      orderedTurns.push({ role: 'user', el, roleIdx: userEls.length });
      userEls.push(el);
      lastTurnRole = 'user';
    } else if (role === 'assistant') {
      orderedTurns.push({ role: 'assistant', el, roleIdx: assistantEls.length });
      assistantEls.push(el);
      lastTurnRole = 'assistant';
    }
  }

  return { userEls, assistantEls, orderedTurns, lastTurnRole };
}

export function computeChatGptTurnKey(
  el: HTMLElement,
  prefix: 'a' | 'u',
  index: number,
): string {
  const innerMsgNodes = Array.from(el.querySelectorAll<HTMLElement>('[data-message-id]'));
  const latestInnerId =
    innerMsgNodes.length > 0
      ? innerMsgNodes[innerMsgNodes.length - 1]?.getAttribute('data-message-id')
      : null;
  const explicitId =
    el.getAttribute('data-turn-id') ||
    el.getAttribute('data-message-id') ||
    latestInnerId ||
    el.getAttribute('data-testid') ||
    el.getAttribute('id');
  const text = (el.textContent ?? '').trim();
  if (explicitId) {
    return `${prefix}:${explicitId}:len-${text.length}`;
  }
  const head = text.slice(0, 32).replace(/\s+/g, ' ');
  const tail = text.slice(-32).replace(/\s+/g, ' ');
  return `${prefix}:len-${text.length}:${head}|${tail}:idx-${index}`;
}

export function hasActiveChatGptCanvasOrToolCard(turnEl: HTMLElement | null): boolean {
  if (!turnEl) return false;
  const explicit = Array.from(
    turnEl.querySelectorAll<HTMLElement>(CHATGPT_CANVAS_BUSY_CARD_SELECTOR),
  );
  for (const node of explicit) {
    if (node.closest('blockquote') || isInsideThoughts(node)) continue;
    if (isElementVisible(node) && !isHiddenWithinTurn(node, turnEl)) {
      return true;
    }
  }

  const labelNodes = Array.from(
    turnEl.querySelectorAll<HTMLElement>('span, div, p, header, button'),
  );
  for (const node of labelNodes) {
    if (
      node.childElementCount > 3 ||
      node.closest('pre, code, blockquote') ||
      isInsideThoughts(node) ||
      isHiddenWithinTurn(node, turnEl)
    ) {
      continue;
    }
    const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!text || text.length > 48) continue;
    if (CHATGPT_CANVAS_OR_CODE_BUSY_LABEL_RE.test(text) && isElementVisible(node)) {
      return true;
    }
  }
  return false;
}

export function hasVisibleChatGptResponseActions(turnEl: HTMLElement | null): boolean {
  if (!turnEl) return false;
  const buttons = Array.from(turnEl.querySelectorAll<HTMLButtonElement>(CHATGPT_RESPONSE_ACTIONS_SELECTOR));
  return buttons.some(
    (b) =>
      !isInsideThoughts(b) &&
      !isHiddenWithinTurn(b, turnEl) &&
      !b.disabled &&
      b.getAttribute('aria-disabled') !== 'true',
  );
}

function isSuppressedChatGptCodeNode(node: HTMLElement, turnRoot: HTMLElement): boolean {
  if (node.closest('blockquote') || isInsideThoughts(node)) {
    return true;
  }
  return isHiddenWithinTurn(node, turnRoot);
}

export function extractChatGptAssistantGcbBlocks(el: HTMLElement, rawText: string): string[] {
  const gcbCodeBlocks: string[] = [];
  for (const sel of CHATGPT_SELECTORS.gcbCodeBlocks) {
    const blocks = Array.from(el.querySelectorAll<HTMLElement>(sel));
    if (blocks.length > 0) {
      const seenExplicit = new Set<string>();
      for (const b of blocks) {
        if (isSuppressedChatGptCodeNode(b, el)) continue;
        const code = normalizeCodeBlockText(b.textContent ?? '');
        if (code && !isStandaloneGcbResultsJson(code) && !seenExplicit.has(code)) {
          seenExplicit.add(code);
          gcbCodeBlocks.push(code);
        }
      }
      if (gcbCodeBlocks.length > 0) {
        break;
      }
    }
  }
  if (gcbCodeBlocks.length === 0 && rawText.includes('```')) {
    gcbCodeBlocks.push(
      ...extractRawGcbFences(rawText).filter((block) => !isStandaloneGcbResultsJson(block)),
    );
  }
  if (gcbCodeBlocks.length === 0) {
    const seen = new Set<string>();
    const genericBlocks = Array.from(el.querySelectorAll<HTMLElement>('pre code, pre'));
    for (const b of genericBlocks) {
      if (isSuppressedChatGptCodeNode(b, el)) continue;
      // Skip outer `<pre>` when an inner `<code>` exists so ChatGPT's "gcb Copy code" toolbar is never mixed into JSON.
      if (b.tagName === 'PRE' && b.querySelector('code')) continue;
      const code = normalizeCodeBlockText(b.textContent ?? '');
      if (!code || seen.has(code)) continue;
      if (isStandaloneGcbV1Json(code)) {
        seen.add(code);
        gcbCodeBlocks.push(code);
      }
    }
  }
  return gcbCodeBlocks;
}

function isTurnShowingBusyIndicator(doc: Document, lastAssistant: HTMLElement | null): boolean {
  const docBusyNodes = Array.from(doc.querySelectorAll<HTMLElement>(CHATGPT_BUSY_DOC_SELECTOR));
  if (
    docBusyNodes.some(
      (n) => !isInsideGcbUi(n) && !isInsideHostModalDialog(n) && isElementVisible(n),
    )
  ) {
    return true;
  }
  if (!lastAssistant) {
    return false;
  }
  if (
    lastAssistant.getAttribute('data-streaming') === 'true' ||
    lastAssistant.getAttribute('aria-busy') === 'true'
  ) {
    return true;
  }
  const turnBusyNodes = Array.from(
    lastAssistant.querySelectorAll<HTMLElement>(CHATGPT_TURN_BUSY_SELECTOR),
  );
  return turnBusyNodes.some(
    (n) => !n.closest('blockquote') && !isHiddenWithinTurn(n, lastAssistant) && isElementVisible(n),
  );
}

function extractChatGptUserNodeScope(turnEl: HTMLElement): HTMLElement {
  return turnEl.querySelector<HTMLElement>('[data-message-author-role="user"]') ?? turnEl;
}

function extractChatGptAssistantNodeText(turnEl: HTMLElement): string {
  const assistantChunks = Array.from(
    turnEl.querySelectorAll<HTMLElement>('[data-message-author-role="assistant"]'),
  );
  if (assistantChunks.length > 1) {
    return assistantChunks
      .map((chunk) => extractAssistantText(chunk))
      .filter(Boolean)
      .join('\n\n');
  }
  return extractAssistantText(turnEl);
}

export function readChatGptTranscript(
  doc: Document,
  locationHref: string,
  documentId: string,
  maxTurns = 200,
): ConversationTranscript {
  const url = new URL(locationHref, 'https://chatgpt.com');
  const route = `${url.pathname}${url.search}`;
  const conversationKey = deriveChatGptConversationKey(url.pathname, url.search);

  const { assistantEls, orderedTurns } = collectChatGptTurns(doc);
  const lastAssistant = assistantEls.length > 0 ? assistantEls[assistantEls.length - 1]! : null;
  const lastAssistantRaw = lastAssistant ? extractChatGptAssistantNodeText(lastAssistant) : '';
  const lastAssistantGcb = lastAssistant
    ? extractChatGptAssistantGcbBlocks(lastAssistant, lastAssistantRaw)
    : [];
  const generating = Boolean(
    isChatGptStopIndicatorPresent(doc) ||
      isTurnShowingBusyIndicator(doc, lastAssistant) ||
      (lastAssistant && lastAssistantGcb.length === 0 && hasActiveChatGptCanvasOrToolCard(lastAssistant)),
  );

  const sliced =
    orderedTurns.length > maxTurns
      ? orderedTurns.slice(orderedTurns.length - maxTurns)
      : orderedTurns;
  const turns: DomTranscriptTurn[] = [];

  for (const item of sliced) {
    if (item.role === 'user') {
      const userScope = extractChatGptUserNodeScope(item.el);
      const rawText = extractUserTurnBlockText(userScope);
      if (!rawText) continue;
      const classified = classifyDomUserTurn(rawText);
      turns.push({
        role: 'user',
        index: item.roleIdx,
        messageKey: computeChatGptTurnKey(item.el, 'u', item.roleIdx),
        rawText,
        isInternalGcbEnvelope: classified.isInternalGcbEnvelope,
        extractedUserPrompt: classified.extractedUserPrompt,
        extractedSteeringTexts: classified.extractedSteeringTexts,
      });
    } else {
      if (generating && item.el === lastAssistant) continue;
      const rawText = extractChatGptAssistantNodeText(item.el);
      const gcbCodeBlocks = extractChatGptAssistantGcbBlocks(item.el, rawText);
      const display = extractAssistantDisplay(
        item.el,
        false,
        CHATGPT_SELECTORS.gcbCodeBlocks,
        gcbCodeBlocks,
      );
      if (!display.displayProse && gcbCodeBlocks.length === 0 && !rawText) continue;
      turns.push({
        role: 'assistant',
        index: item.roleIdx,
        messageKey: computeChatGptTurnKey(item.el, 'a', item.roleIdx),
        rawText,
        displayProse: display.displayProse,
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

export function readChatGptSnapshot(
  doc: Document,
  locationHref: string,
  documentId: string,
): ConversationSnapshot & { lastTurnRole: 'user' | 'assistant' | null } {
  const url = new URL(locationHref, 'https://chatgpt.com');
  const route = `${url.pathname}${url.search}`;
  const conversationKey = deriveChatGptConversationKey(url.pathname, url.search);

  const { userEls, assistantEls, lastTurnRole } = collectChatGptTurns(doc);
  const lastAssistant = assistantEls.length > 0 ? assistantEls[assistantEls.length - 1]! : null;
  const lastUser = userEls.length > 0 ? userEls[userEls.length - 1]! : null;

  const assistantMessageKey = lastAssistant
    ? computeChatGptTurnKey(lastAssistant, 'a', assistantEls.length - 1)
    : null;
  const userMessageKey = lastUser
    ? computeChatGptTurnKey(lastUser, 'u', userEls.length - 1)
    : null;

  const text = lastAssistant ? extractChatGptAssistantNodeText(lastAssistant) : '';
  const gcbCodeBlocks = lastAssistant ? extractChatGptAssistantGcbBlocks(lastAssistant, text) : [];

  const stopIndicatorActive = isChatGptStopIndicatorPresent(doc);
  const activeCanvasOrTool = Boolean(
    lastAssistant && gcbCodeBlocks.length === 0 && hasActiveChatGptCanvasOrToolCard(lastAssistant),
  );
  const spinnerBusy = isTurnShowingBusyIndicator(doc, lastAssistant) || activeCanvasOrTool;
  const generating = stopIndicatorActive || spinnerBusy;

  const composer = findChatGptComposer(doc);
  const composerReady = Boolean(composer);
  const draft = readChatGptComposerDraft(composer);
  const lastUserScope = lastUser ? extractChatGptUserNodeScope(lastUser) : null;
  const lastUserText = lastUserScope
    ? (extractUserTurnBlockText(lastUserScope) || lastUserScope.textContent || '')
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .trim()
    : '';

  let error: string | null = null;
  let platformBlocked = false;
  for (const sel of CHATGPT_SELECTORS.alertBanners) {
    const alerts = Array.from(doc.querySelectorAll<HTMLElement>(sel));
    for (const al of alerts) {
      if (isInsideGcbUi(al) || !isElementVisible(al)) continue;
      const msg = (al.textContent ?? '').trim();
      if (!msg) continue;
      error = msg;
      const lower = msg.toLowerCase();
      if (
        PLATFORM_BLOCK_KEYWORDS.some((kw) => lower.includes(kw)) ||
        CHATGPT_INLINE_PLATFORM_ERROR_RE.test(msg)
      ) {
        if (/limit|usage\s+cap|quota|rate\s+limit|too\s+many\s+requests|上限|额度|频繁/i.test(msg)) {
          platformBlocked = true;
        }
      }
    }
  }

  const display = lastAssistant
    ? extractAssistantDisplay(
        lastAssistant,
        generating,
        CHATGPT_SELECTORS.gcbCodeBlocks,
        gcbCodeBlocks,
      )
    : { displayProse: '', streamingGcbBlock: false, streamingGcbRaw: undefined };

  if (
    !error &&
    !generating &&
    gcbCodeBlocks.length === 0 &&
    !display.streamingGcbBlock &&
    display.displayProse.length > 0 &&
    display.displayProse.length <= 280 &&
    CHATGPT_INLINE_PLATFORM_ERROR_RE.test(display.displayProse)
  ) {
    error = display.displayProse;
    if (
      PLATFORM_BLOCK_KEYWORDS.some((kw) => display.displayProse.toLowerCase().includes(kw)) ||
      /limit|usage\s+cap|quota|rate\s+limit|too\s+many\s+requests|上限|额度|频繁/i.test(
        display.displayProse,
      )
    ) {
      platformBlocked = true;
    }
  }

  const hasResponseActions = hasVisibleChatGptResponseActions(lastAssistant);
  const thinkingStatus =
    generating && lastTurnRole === 'assistant' && lastAssistant
      ? extractAssistantThinkingStatus(lastAssistant, {
          allowFallbackScan:
            !display.displayProse &&
            !display.streamingGcbBlock &&
            !activeCanvasOrTool &&
            gcbCodeBlocks.length === 0,
        })
      : null;
  const measuredThoughtsLength = measureAssistantThoughtsLength(lastAssistant);
  const thinkingTextLength =
    generating && thinkingStatus
      ? Math.max(measuredThoughtsLength, thinkingStatus.length)
      : measuredThoughtsLength;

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
    streamingGcbBlock: display.streamingGcbBlock || activeCanvasOrTool,
    streamingGcbRaw: display.streamingGcbRaw,
    thinkingTextLength,
    thinkingStatus,
    generating,
    draft,
    composerReady,
    lastUserText,
    error,
    platformBlocked,
    documentId,
    lastTurnRole,
  };
}
