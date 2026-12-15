import { classifyDomUserTurn } from '../../storage/history-sync';
import {
  extractAssistantDisplay,
  extractAssistantText,
  extractAssistantThinkingStatus,
  extractRawGcbFences,
  extractUserTurnBlockText,
  isStandaloneGcbResultsJson,
  isStandaloneGcbV1Json,
  isThinkingOnlyPlaceholderText,
  measureAssistantThoughtsLength,
  normalizeCodeBlockText,
} from '../common/display';
import {
  isElementVisible,
  isHiddenWithinTurn,
  isInsideGcbUi,
  isInsideHostModalDialog,
  isInsideThoughts,
  isScreenReaderHiddenWithinTurn,
  PLATFORM_BLOCK_KEYWORDS,
} from '../common/dom';
import { readComposerInputText } from '../common/payload';
import { ConversationSnapshot, ConversationTranscript, DomTranscriptTurn } from '../common/types';
import {
  AISTUDIO_BUSY_DOC_SELECTOR,
  AISTUDIO_GENERATING_CODE_CARD_SELECTOR,
  AISTUDIO_GENERATING_CODE_LABEL_RE,
  AISTUDIO_INLINE_PLATFORM_ERROR_RE,
  AISTUDIO_RESPONSE_ACTIONS_SELECTOR,
  AISTUDIO_SELECTORS,
  AISTUDIO_STOP_ICON_RE,
  AISTUDIO_STOP_LABEL_RE,
  AISTUDIO_TURN_BUSY_SELECTOR,
  isInsideMonacoEditor,
} from './selectors';

const NEW_AISTUDIO_ROUTES = new Set<string>([
  '/',
  '/app',
  '/prompts',
  '/app/prompts',
  '/prompts/new',
  '/prompts/new_chat',
  '/app/prompts/new',
  '/app/prompts/new_chat',
  '/apps',
  '/app/apps',
]);

/**
 * Strips Google multi-account `/u/0/`, `/u/1/` path prefixes and trailing slashes.
 */
export function normalizeAIStudioPathname(pathname: string): string {
  const withoutAccount = pathname.replace(/^\/u\/\d+(?=\/|$)/, '') || '/';
  const cleaned = withoutAccount.replace(/\/+$/, '');
  return cleaned || '/';
}

/**
 * Derives stable conversation keys across AI Studio Standard Prompt Chat (`/prompts/<id>`)
 * and Build/Apps (`/apps/<id>`) routes while isolating shared `NEW_CHAT_ROUTES`.
 */
export function deriveAIStudioConversationKey(pathname: string, search = ''): string {
  const norm = normalizeAIStudioPathname(pathname);
  if (NEW_AISTUDIO_ROUTES.has(norm)) {
    return 'conv:new';
  }

  const promptMatch = norm.match(/^(?:\/app)?\/prompts\/([A-Za-z0-9_-]+)/);
  if (promptMatch?.[1] && promptMatch[1] !== 'new' && promptMatch[1] !== 'new_chat') {
    return `aistudio:prompt:${promptMatch[1]}`;
  }

  const appMatch = norm.match(/^(?:\/app)?\/apps\/([A-Za-z0-9_-]+)/);
  if (appMatch?.[1] && appMatch[1] !== 'new') {
    return `aistudio:app:${appMatch[1]}`;
  }

  const params = new URLSearchParams(search);
  const qPrompt = params.get('prompt') || params.get('id');
  if (qPrompt) {
    return `aistudio:prompt:${qPrompt}`;
  }

  return 'conv:new';
}

export function findAIStudioComposer(root: ParentNode): HTMLElement | null {
  for (const sel of AISTUDIO_SELECTORS.composerInputs) {
    const matches = root.querySelectorAll<HTMLElement>(sel);
    for (const el of matches) {
      if (isInsideMonacoEditor(el) || isInsideHostModalDialog(el)) {
        continue;
      }
      if (isElementVisible(el)) {
        return el;
      }
    }
  }
  return null;
}

export function findVisibleAIStudioButton(
  root: ParentNode,
  selectors: readonly string[],
): HTMLButtonElement | null {
  for (const sel of selectors) {
    const matches = root.querySelectorAll<HTMLButtonElement>(sel);
    for (const btn of matches) {
      if (isInsideMonacoEditor(btn) || isInsideHostModalDialog(btn)) continue;
      if (isElementVisible(btn)) {
        return btn;
      }
    }
  }
  return null;
}

function classifyAIStudioTurnRole(turnEl: HTMLElement): 'user' | 'model' | null {
  const explicit =
    (turnEl.getAttribute('data-turn-role') || turnEl.getAttribute('data-gcb-role') || '').toLowerCase();
  if (explicit === 'user' || explicit === 'user-message') return 'user';
  if (explicit === 'model' || explicit === 'assistant-message') return 'model';

  if (turnEl.querySelector('.chat-turn-container.user, .user-prompt-container, [data-turn-role="User"]')) {
    return 'user';
  }
  if (turnEl.querySelector('.chat-turn-container.model, .model-prompt-container, [data-turn-role="Model"]')) {
    return 'model';
  }
  if (turnEl.classList.contains('user')) return 'user';
  if (turnEl.classList.contains('model')) return 'model';
  return null;
}

export interface ParsedAIStudioTurns {
  userEls: HTMLElement[];
  assistantEls: HTMLElement[];
  orderedTurns: Array<{ role: 'user' | 'assistant'; el: HTMLElement; roleIdx: number }>;
  lastTurnRole: 'user' | 'model' | null;
}

export function collectAIStudioTurns(doc: Document): ParsedAIStudioTurns {
  const userEls: HTMLElement[] = [];
  const assistantEls: HTMLElement[] = [];
  const orderedTurns: Array<{ role: 'user' | 'assistant'; el: HTMLElement; roleIdx: number }> = [];
  let lastTurnRole: 'user' | 'model' | null = null;

  let rawTurns: HTMLElement[] = [];
  for (const sel of AISTUDIO_SELECTORS.turnContainers) {
    const found = Array.from(doc.querySelectorAll<HTMLElement>(sel));
    if (found.length > 0) {
      rawTurns = found;
      break;
    }
  }

  if (rawTurns.length > 0) {
    for (const t of rawTurns) {
      if (isInsideMonacoEditor(t)) continue;
      const role = classifyAIStudioTurnRole(t);
      if (role === 'user') {
        orderedTurns.push({ role: 'user', el: t, roleIdx: userEls.length });
        userEls.push(t);
        lastTurnRole = 'user';
      } else if (role === 'model') {
        orderedTurns.push({ role: 'assistant', el: t, roleIdx: assistantEls.length });
        assistantEls.push(t);
        lastTurnRole = 'model';
      }
    }
  } else {
    // Fallback for test harness `[data-gcb-role="user-message"|"assistant-message"]`
    const allFallback = Array.from(
      doc.querySelectorAll<HTMLElement>(
        '[data-gcb-role="user-message"], [data-gcb-role="assistant-message"]',
      ),
    );
    for (const el of allFallback) {
      if (isInsideMonacoEditor(el)) continue;
      if (el.getAttribute('data-gcb-role') === 'user-message') {
        orderedTurns.push({ role: 'user', el, roleIdx: userEls.length });
        userEls.push(el);
        lastTurnRole = 'user';
      } else {
        orderedTurns.push({ role: 'assistant', el, roleIdx: assistantEls.length });
        assistantEls.push(el);
        lastTurnRole = 'model';
      }
    }
  }

  return { userEls, assistantEls, orderedTurns, lastTurnRole };
}

export function computeAIStudioTurnKey(el: HTMLElement, prefix: 'a' | 'u', index: number): string {
  const explicitId =
    el.getAttribute('id') ||
    el.getAttribute('data-turn-id') ||
    el.getAttribute('data-message-id');
  const text = (el.textContent ?? '').trim();
  if (explicitId) {
    return `${prefix}:${explicitId}:len-${text.length}`;
  }
  // Hash head + tail + length so virtual-scroll index shifts never masquerade as a brand-new turn!
  const head = text.slice(0, 32).replace(/\s+/g, ' ');
  const tail = text.slice(-32).replace(/\s+/g, ' ');
  return `${prefix}:len-${text.length}:${head}|${tail}:idx-${index}`;
}

function buttonHasStopIcon(btn: HTMLButtonElement): boolean {
  const icons = Array.from(
    btn.querySelectorAll<HTMLElement>(
      'mat-icon, [fonticon], [data-mat-icon-name], .material-symbols-outlined, .google-symbols',
    ),
  );
  for (const icon of icons) {
    const token = (
      icon.getAttribute('fonticon') ||
      icon.getAttribute('data-mat-icon-name') ||
      icon.textContent ||
      ''
    )
      .trim()
      .toLowerCase();
    if (token && AISTUDIO_STOP_ICON_RE.test(token)) {
      return true;
    }
  }
  return false;
}

export function buttonLooksLikeAIStudioStop(btn: HTMLButtonElement): boolean {
  if (btn.classList.contains('stoppable')) return true;
  const label = [
    btn.getAttribute('aria-label') ?? '',
    btn.getAttribute('mattooltip') ?? '',
    btn.getAttribute('title') ?? '',
    btn.textContent ?? '',
  ]
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (AISTUDIO_STOP_LABEL_RE.test(label)) {
    return true;
  }
  return buttonHasStopIcon(btn);
}

/**
 * Returns an enabled clickable Stop button for `stopGeneration()`.
 */
export function isRunButtonInStopState(doc: Document): HTMLButtonElement | null {
  const explicitStop = findVisibleAIStudioButton(doc, AISTUDIO_SELECTORS.stopButtons);
  if (explicitStop && !explicitStop.disabled) {
    return explicitStop;
  }
  const runBtn = findVisibleAIStudioButton(doc, AISTUDIO_SELECTORS.runButtons);
  if (runBtn && !runBtn.disabled && buttonLooksLikeAIStudioStop(runBtn)) {
    return runBtn;
  }
  return null;
}

/**
 * Broader stop-state check used strictly for `generating` detection (includes transiently disabled
 * stop buttons and icon-only stop states inside `ms-run-button`).
 */
export function isAIStudioStopIndicatorPresent(doc: Document): boolean {
  const explicitStop = findVisibleAIStudioButton(doc, AISTUDIO_SELECTORS.stopButtons);
  if (explicitStop) {
    return true;
  }
  const runBtn = findVisibleAIStudioButton(doc, AISTUDIO_SELECTORS.runButtons);
  if (runBtn && buttonLooksLikeAIStudioStop(runBtn)) {
    return true;
  }
  return false;
}

/**
 * Detects AI Studio's live streaming code-generation card (`✨ Generating code   Show code v`)
 * inside a model turn so streaming code blocks are never prematurely snapped mid-JSON.
 */
export function hasActiveGeneratingCodeCard(turnEl: HTMLElement | null): boolean {
  if (!turnEl) return false;
  const explicit = Array.from(turnEl.querySelectorAll<HTMLElement>(AISTUDIO_GENERATING_CODE_CARD_SELECTOR));
  for (const node of explicit) {
    if (node.closest('blockquote') || isInsideThoughts(node)) continue;
    if (isElementVisible(node) && !isHiddenWithinTurn(node, turnEl)) {
      return true;
    }
  }

  const labelNodes = Array.from(
    turnEl.querySelectorAll<HTMLElement>('span, div, p, header, button, label'),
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
    if (AISTUDIO_GENERATING_CODE_LABEL_RE.test(text) && isElementVisible(node)) {
      return true;
    }
  }
  return false;
}

export function hasVisibleAIStudioResponseActions(turnEl: HTMLElement | null): boolean {
  if (!turnEl) return false;
  const containers = Array.from(turnEl.querySelectorAll<HTMLElement>(AISTUDIO_RESPONSE_ACTIONS_SELECTOR));
  for (const container of containers) {
    if (isInsideThoughts(container) || isHiddenWithinTurn(container, turnEl)) continue;
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
    if (
      buttons.some(
        (b) =>
          !isHiddenWithinTurn(b, turnEl) &&
          !b.disabled &&
          b.getAttribute('aria-disabled') !== 'true',
      )
    ) {
      return true;
    }
  }
  return false;
}

function isSuppressedAIStudioCodeNode(node: HTMLElement, turnRoot: HTMLElement): boolean {
  if (node.closest('blockquote') || isInsideThoughts(node)) {
    return true;
  }
  // Collapsed `<ms-code-block>` / `<mat-expansion-panel>` hides its `<pre>` via `visibility: hidden`
  // or `[hidden]`; allow reading collapsed completed code blocks while still excluding SR-only nodes.
  if (node.closest('ms-code-block, mat-expansion-panel')) {
    return isScreenReaderHiddenWithinTurn(node, turnRoot);
  }
  return isHiddenWithinTurn(node, turnRoot);
}

export function extractAIStudioAssistantGcbBlocks(el: HTMLElement, rawText: string): string[] {
  const gcbCodeBlocks: string[] = [];
  for (const sel of AISTUDIO_SELECTORS.gcbCodeBlocks) {
    const blocks = Array.from(el.querySelectorAll<HTMLElement>(sel));
    if (blocks.length > 0) {
      const seenExplicit = new Set<string>();
      for (const b of blocks) {
        if (isSuppressedAIStudioCodeNode(b, el)) continue;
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
    const genericBlocks = Array.from(
      el.querySelectorAll<HTMLElement>('pre code, ms-code-block pre, ms-code-block code, pre'),
    );
    for (const b of genericBlocks) {
      if (isSuppressedAIStudioCodeNode(b, el)) continue;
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
  const docBusyNodes = Array.from(doc.querySelectorAll<HTMLElement>(AISTUDIO_BUSY_DOC_SELECTOR));
  if (docBusyNodes.some((n) => !isInsideMonacoEditor(n) && !isInsideHostModalDialog(n) && isElementVisible(n))) {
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
  const turnBusyNodes = Array.from(lastAssistant.querySelectorAll<HTMLElement>(AISTUDIO_TURN_BUSY_SELECTOR));
  return turnBusyNodes.some(
    (n) => !n.closest('blockquote') && !isHiddenWithinTurn(n, lastAssistant) && isElementVisible(n),
  );
}

export function readAIStudioTranscript(
  doc: Document,
  locationHref: string,
  documentId: string,
  maxTurns = 200,
): ConversationTranscript {
  const url = new URL(locationHref, 'https://aistudio.google.com');
  const route = `${url.pathname}${url.search}`;
  const conversationKey = deriveAIStudioConversationKey(url.pathname, url.search);

  const { assistantEls, orderedTurns } = collectAIStudioTurns(doc);
  const lastAssistant = assistantEls.length > 0 ? assistantEls[assistantEls.length - 1]! : null;
  const lastAssistantRaw = lastAssistant ? extractAssistantText(lastAssistant) : '';
  const lastAssistantGcb = lastAssistant
    ? extractAIStudioAssistantGcbBlocks(lastAssistant, lastAssistantRaw)
    : [];
  const generating = Boolean(
    isAIStudioStopIndicatorPresent(doc) ||
      isTurnShowingBusyIndicator(doc, lastAssistant) ||
      (lastAssistant && lastAssistantGcb.length === 0 && hasActiveGeneratingCodeCard(lastAssistant)),
  );

  const sliced =
    orderedTurns.length > maxTurns ? orderedTurns.slice(orderedTurns.length - maxTurns) : orderedTurns;
  const turns: DomTranscriptTurn[] = [];

  for (const item of sliced) {
    if (item.role === 'user') {
      const rawText = extractUserTurnBlockText(item.el);
      if (!rawText) continue;
      const classified = classifyDomUserTurn(rawText);
      turns.push({
        role: 'user',
        index: item.roleIdx,
        messageKey: computeAIStudioTurnKey(item.el, 'u', item.roleIdx),
        rawText,
        isInternalGcbEnvelope: classified.isInternalGcbEnvelope,
        extractedUserPrompt: classified.extractedUserPrompt,
        extractedSteeringTexts: classified.extractedSteeringTexts,
      });
    } else {
      if (generating && item.el === lastAssistant) continue;
      const rawText = extractAssistantText(item.el);
      const gcbCodeBlocks = extractAIStudioAssistantGcbBlocks(item.el, rawText);
      const display = extractAssistantDisplay(
        item.el,
        false,
        AISTUDIO_SELECTORS.gcbCodeBlocks,
        gcbCodeBlocks,
      );
      if (
        (!display.displayProse && gcbCodeBlocks.length === 0 && !rawText) ||
        (!display.displayProse && gcbCodeBlocks.length === 0 && isThinkingOnlyPlaceholderText(rawText))
      ) {
        continue;
      }
      turns.push({
        role: 'assistant',
        index: item.roleIdx,
        messageKey: computeAIStudioTurnKey(item.el, 'a', item.roleIdx),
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

export function readAIStudioSnapshot(
  doc: Document,
  locationHref: string,
  documentId: string,
): ConversationSnapshot & { lastTurnRole: 'user' | 'model' | null } {
  const url = new URL(locationHref, 'https://aistudio.google.com');
  const route = `${url.pathname}${url.search}`;
  const conversationKey = deriveAIStudioConversationKey(url.pathname, url.search);

  const { userEls, assistantEls, lastTurnRole } = collectAIStudioTurns(doc);
  const lastAssistant = assistantEls.length > 0 ? assistantEls[assistantEls.length - 1]! : null;
  const lastUser = userEls.length > 0 ? userEls[userEls.length - 1]! : null;

  const assistantMessageKey = lastAssistant
    ? computeAIStudioTurnKey(lastAssistant, 'a', assistantEls.length - 1)
    : null;
  const userMessageKey = lastUser
    ? computeAIStudioTurnKey(lastUser, 'u', userEls.length - 1)
    : null;

  const text = lastAssistant ? extractAssistantText(lastAssistant) : '';
  const gcbCodeBlocks = lastAssistant ? extractAIStudioAssistantGcbBlocks(lastAssistant, text) : [];

  const stopIndicatorActive = isAIStudioStopIndicatorPresent(doc);
  const activeGeneratingCode = Boolean(
    lastAssistant && gcbCodeBlocks.length === 0 && hasActiveGeneratingCodeCard(lastAssistant),
  );
  const spinnerBusy = isTurnShowingBusyIndicator(doc, lastAssistant) || activeGeneratingCode;
  const generating = stopIndicatorActive || spinnerBusy;

  const composer = findAIStudioComposer(doc);
  const composerReady = Boolean(composer);
  const draft = composer ? readComposerInputText(composer) : '';
  const lastUserText = lastUser
    ? (lastUser.textContent ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim()
    : '';

  let error: string | null = null;
  let platformBlocked = false;
  for (const sel of AISTUDIO_SELECTORS.alertBanners) {
    const alerts = Array.from(doc.querySelectorAll<HTMLElement>(sel));
    for (const al of alerts) {
      if (isInsideGcbUi(al) || !isElementVisible(al)) continue;
      const msg = (al.textContent ?? '').trim();
      if (!msg) continue;
      error = msg;
      const lower = msg.toLowerCase();
      if (PLATFORM_BLOCK_KEYWORDS.some((kw) => lower.includes(kw))) {
        platformBlocked = true;
      }
    }
  }

  const display = lastAssistant
    ? extractAssistantDisplay(
        lastAssistant,
        generating,
        AISTUDIO_SELECTORS.gcbCodeBlocks,
        gcbCodeBlocks,
      )
    : { displayProse: '', streamingGcbBlock: false, streamingGcbRaw: undefined };

  // Detect standalone inline platform/rate-limit error rendered directly inside a model turn
  // (e.g. "You've reached your rate limit. Please try again later.") instead of treating it as plain prose.
  if (
    !error &&
    !generating &&
    gcbCodeBlocks.length === 0 &&
    !display.streamingGcbBlock &&
    display.displayProse.length > 0 &&
    display.displayProse.length <= 240 &&
    AISTUDIO_INLINE_PLATFORM_ERROR_RE.test(display.displayProse)
  ) {
    error = display.displayProse;
    const lower = display.displayProse.toLowerCase();
    if (PLATFORM_BLOCK_KEYWORDS.some((kw) => lower.includes(kw))) {
      platformBlocked = true;
    }
  }

  const hasResponseActions = hasVisibleAIStudioResponseActions(lastAssistant);
  const thinkingPlaceholderActive = Boolean(
    !generating &&
      lastTurnRole === 'model' &&
      lastAssistant &&
      !hasResponseActions &&
      gcbCodeBlocks.length === 0 &&
      !display.streamingGcbBlock &&
      !activeGeneratingCode &&
      display.displayProse.length === 0 &&
      isThinkingOnlyPlaceholderText(text),
  );
  const effectiveGenerating = generating || thinkingPlaceholderActive;
  const thinkingStatus =
    effectiveGenerating && lastTurnRole === 'model' && lastAssistant
      ? extractAssistantThinkingStatus(lastAssistant, {
          allowFallbackScan:
            !display.displayProse &&
            !display.streamingGcbBlock &&
            !activeGeneratingCode &&
            gcbCodeBlocks.length === 0,
        })
      : null;
  const measuredThoughtsLength = measureAssistantThoughtsLength(lastAssistant);
  const thinkingTextLength =
    effectiveGenerating && thinkingStatus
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
    streamingGcbBlock: display.streamingGcbBlock || activeGeneratingCode,
    streamingGcbRaw: display.streamingGcbRaw,
    thinkingTextLength,
    thinkingStatus,
    generating: effectiveGenerating,
    draft,
    composerReady,
    lastUserText,
    error,
    platformBlocked,
    documentId,
    lastTurnRole,
  };
}
