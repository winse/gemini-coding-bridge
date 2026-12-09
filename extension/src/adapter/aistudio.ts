import {
  extractAssistantDisplay,
  extractUserTurnBlockText,
  isStandaloneGcbResultsJson,
  isStandaloneGcbV1Json,
  measureAssistantThoughtsLength,
  normalizeCodeBlockText,
} from './reader';
import { classifyDomUserTurn } from '../storage/history-sync';
import {
  isButtonInteractable,
  isElementVisible,
  isHiddenWithinTurn,
  isInsideGcbUi,
  isInsideThoughts,
  PLATFORM_BLOCK_KEYWORDS,
} from './selectors';
import { isSamePayloadText, userTurnMatchesPayload } from './sender';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  ConversationTranscript,
  DomTranscriptTurn,
  PlatformAdapter,
  RetryLastTurnOptions,
  RetryLastTurnResult,
  SendMessageOptions,
  SendReceipt,
} from './types';

const AISTUDIO_RETRY_LABEL_RE =
  /\b(?:retry|try\s+again|rerun|re-run|regenerate|redo)\b|重试|重試|重新运行|重新执行|重新生成|再试一次/i;

const AISTUDIO_NON_RETRY_LABEL_RE =
  /\b(?:copy|share|feedback|report|stop|cancel|delete|remove|edit|more|close|dismiss)\b|复制|分享|反馈|举报|停止|取消|删除|编辑|更多|关闭/i;

function isSafeAIStudioRetryButton(btn: HTMLButtonElement): boolean {
  if (isInsideMonacoEditor(btn) || !isButtonInteractable(btn)) return false;
  const label = [
    btn.getAttribute('aria-label') ?? '',
    btn.getAttribute('mattooltip') ?? '',
    btn.getAttribute('title') ?? '',
    btn.textContent ?? '',
  ]
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!label || AISTUDIO_NON_RETRY_LABEL_RE.test(label)) return false;
  return AISTUDIO_RETRY_LABEL_RE.test(label);
}

export const AISTUDIO_SELECTORS = {
  // Standard `/prompts/*` Chat + `/apps/*` Build Assistant inputs (Monaco code editor explicitly excluded!)
  composerInputs: [
    'ms-code-assistant-chat textarea',
    'ms-applet-generator-form textarea',
    'ms-code-assistant-chat [contenteditable="true"][role="textbox"]',
    'ms-prompt-box textarea',
    '.prompt-box-container textarea.textarea',
    'textarea.textarea[aria-label*="Enter a prompt" i]',
    'textarea.textarea[aria-label*="prompt" i]',
    'textarea.textarea[placeholder^="Start typing a prompt" i]',
    'footer textarea',
    '[data-gcb-role="aistudio-composer"]',
  ],
  runButtons: [
    'ms-code-assistant-chat button[type="submit"]',
    'ms-code-assistant-chat button[aria-label*="Send" i]',
    'ms-run-button button',
    'button.run-button',
    'button[aria-label="Run" i]',
    'button[aria-label*="Run prompt" i]',
    '[data-gcb-role="aistudio-run-button"]',
  ],
  stopButtons: [
    'ms-run-button button.stoppable',
    'button[aria-label="Stop" i]',
    'button[aria-label*="Stop generating" i]',
    'button[aria-label*="Cancel" i]',
    '[data-gcb-role="aistudio-stop-button"]',
  ],
  turnContainers: [
    'ms-chat-turn',
    '[data-turn-role]',
  ],
  gcbCodeBlocks: [
    'pre code.language-gcb',
    'code[data-language="gcb"]',
    'ms-code-block[language="gcb"] pre',
    'pre[data-gcb-fence="true"]',
  ],
  alertBanners: [
    '[role="alert"]',
    '.error-banner',
    'ms-error-message',
    '[data-gcb-role="platform-error"]',
  ],
} as const;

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

function isInsideMonacoEditor(el: Element): boolean {
  return Boolean(
    isInsideGcbUi(el) || el.closest('.monaco-editor') || el.closest('.monaco-diff-editor'),
  );
}

export function findAIStudioComposer(root: ParentNode): HTMLElement | null {
  for (const sel of AISTUDIO_SELECTORS.composerInputs) {
    const matches = root.querySelectorAll<HTMLElement>(sel);
    for (const el of matches) {
      if (isInsideMonacoEditor(el)) {
        continue;
      }
      if (isElementVisible(el)) {
        return el;
      }
    }
  }
  return null;
}

function findVisibleButton(root: ParentNode, selectors: readonly string[]): HTMLButtonElement | null {
  for (const sel of selectors) {
    const matches = root.querySelectorAll<HTMLButtonElement>(sel);
    for (const btn of matches) {
      if (isInsideMonacoEditor(btn)) continue;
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

interface ParsedTurns {
  userEls: HTMLElement[];
  assistantEls: HTMLElement[];
  orderedTurns: Array<{ role: 'user' | 'assistant'; el: HTMLElement; roleIdx: number }>;
  lastTurnRole: 'user' | 'model' | null;
}

function collectAIStudioTurns(doc: Document): ParsedTurns {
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

function isRunButtonInStopState(doc: Document): HTMLButtonElement | null {
  const explicitStop = findVisibleButton(doc, AISTUDIO_SELECTORS.stopButtons);
  if (explicitStop && !explicitStop.disabled) {
    return explicitStop;
  }
  const runBtn = findVisibleButton(doc, AISTUDIO_SELECTORS.runButtons);
  if (runBtn && !runBtn.disabled) {
    const label = `${runBtn.getAttribute('aria-label') ?? ''} ${runBtn.textContent ?? ''}`.toLowerCase();
    if (/\bstop\b|停止|cancel/.test(label)) {
      return runBtn;
    }
  }
  return null;
}

function extractRawGcbFences(markdown: string): string[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: string[] = [];
  let inFence = false;
  let buf: string[] = [];
  for (const line of lines) {
    if (!inFence && /^\s*>/.test(line)) continue;
    const t = line.trim();
    if (!inFence) {
      if (/^```gcb\s*$/i.test(t)) {
        inFence = true;
        buf = [];
      }
    } else if (/^```\s*$/.test(t)) {
      const joined = buf.join('\n').trim();
      if (joined) blocks.push(joined);
      inFence = false;
      buf = [];
    } else {
      buf.push(line);
    }
  }
  return blocks;
}

function extractAIStudioAssistantGcbBlocks(el: HTMLElement, rawText: string): string[] {
  const gcbCodeBlocks: string[] = [];
  for (const sel of AISTUDIO_SELECTORS.gcbCodeBlocks) {
    const blocks = Array.from(el.querySelectorAll<HTMLElement>(sel));
    if (blocks.length > 0) {
      const seenExplicit = new Set<string>();
      for (const b of blocks) {
        if (b.closest('blockquote') || isInsideThoughts(b) || isHiddenWithinTurn(b, el)) continue;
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
      el.querySelectorAll<HTMLElement>('pre code, ms-code-block pre, pre'),
    );
    for (const b of genericBlocks) {
      if (b.closest('blockquote') || isInsideThoughts(b) || isHiddenWithinTurn(b, el)) continue;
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
  const activeStopBtn = isRunButtonInStopState(doc);
  const busyNodes = Array.from(
    doc.querySelectorAll(
      'ms-chat-turn[aria-busy="true"], ms-chat-turn .thinking-indicator, ms-thought-chunk[data-streaming="true"]',
    ),
  );
  const generating = Boolean(
    activeStopBtn ||
      busyNodes.some((n) => isElementVisible(n)) ||
      (lastAssistant &&
        (lastAssistant.getAttribute('data-streaming') === 'true' ||
          lastAssistant.getAttribute('aria-busy') === 'true')),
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
      const rawText = (item.el.textContent ?? '').trim();
      const gcbCodeBlocks = extractAIStudioAssistantGcbBlocks(item.el, rawText);
      const display = extractAssistantDisplay(
        item.el,
        false,
        AISTUDIO_SELECTORS.gcbCodeBlocks,
        gcbCodeBlocks,
      );
      if (!display.displayProse && gcbCodeBlocks.length === 0 && !rawText) continue;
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

  const text = lastAssistant ? (lastAssistant.textContent ?? '').trim() : '';

  const gcbCodeBlocks = lastAssistant ? extractAIStudioAssistantGcbBlocks(lastAssistant, text) : [];

  const activeStopBtn = isRunButtonInStopState(doc);
  const busyNodes = Array.from(
    doc.querySelectorAll(
      'ms-chat-turn[aria-busy="true"], ms-chat-turn .thinking-indicator, ms-thought-chunk[data-streaming="true"]',
    ),
  );
  const spinnerBusy = Boolean(
    busyNodes.some((n) => isElementVisible(n)) ||
      (lastAssistant &&
        (lastAssistant.getAttribute('data-streaming') === 'true' ||
          lastAssistant.getAttribute('aria-busy') === 'true')),
  );
  const generating = Boolean(activeStopBtn) || spinnerBusy;

  const composer = findAIStudioComposer(doc);
  const composerReady = Boolean(composer);
  const draft = composer
    ? composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement
      ? composer.value.trim()
      : (composer.textContent ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim()
    : '';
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

  const thinkingTextLength = measureAssistantThoughtsLength(lastAssistant);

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
    streamingGcbBlock: display.streamingGcbBlock,
    streamingGcbRaw: display.streamingGcbRaw,
    thinkingTextLength,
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

function writeAIStudioInput(input: HTMLElement, text: string): void {
  input.focus();
  if (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement) {
    const proto =
      input instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) {
      setter.call(input, text);
    } else {
      input.value = text;
    }
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }
  input.textContent = text;
  input.dispatchEvent(
    new InputEvent('input', {
      bubbles: true,
      inputType: 'insertText',
      data: text,
    }),
  );
}

function hasUnclosedGcbFence(text: string): boolean {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let open = false;
  for (const line of lines) {
    if (/^\s*>/.test(line)) continue;
    const t = line.trim();
    if (!open && /^```gcb\s*$/i.test(t)) open = true;
    else if (open && /^```\s*$/.test(t)) open = false;
  }
  return open;
}

export interface DomAIStudioAdapterOptions {
  doc?: Document;
  win?: Window;
  documentId?: string;
  debounceMs?: number;
  stabilityCheckMs?: number;
}

/**
 * V5 Phase 3 Google AI Studio (`https://aistudio.google.com/*`) Platform Adapter.
 * - Covers both `/prompts/*` Chat routes and `/apps/*` Build routes
 * - Strictly excludes `.monaco-editor` so code editor buffers are never polluted
 * - Normalizes `/u/<n>/` multi-account route prefixes and `NEW_CHAT_ROUTES`
 * - Enforces Virtualized Scroll Positive Provenance Gate: unmounting/remounting historical
 *   `ms-chat-turn` nodes on scroll or reload NEVER triggers spurious `turn_completed` replays!
 */
export class DomAIStudioAdapter implements PlatformAdapter {
  private readonly doc: Document;
  private readonly win: Window;
  private readonly documentId: string;
  private readonly debounceMs: number;
  private readonly stabilityCheckMs: number;

  private activeSubmissionCycle = false;
  private sawLiveGenerationSinceBaseline = false;
  private baselineAssistantText = '';
  private deliveredTurnContentSignatures = new Set<string>();
  private lastKnownConversationKey: string;

  constructor(opts: DomAIStudioAdapterOptions = {}) {
    this.doc = opts.doc ?? document;
    this.win = opts.win ?? window;
    this.documentId =
      opts.documentId ?? `aistudio-doc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.debounceMs = opts.debounceMs ?? 120;
    this.stabilityCheckMs = opts.stabilityCheckMs ?? 200;

    const initial = readAIStudioSnapshot(this.doc, this.win.location.href, this.documentId);
    this.lastKnownConversationKey = initial.conversationKey;
    this.recordMountedTurnsAsHistorical(initial);
  }

  private recordMountedTurnsAsHistorical(snap: ConversationSnapshot): void {
    this.baselineAssistantText = snap.text;
    const { assistantEls } = collectAIStudioTurns(this.doc);
    for (const el of assistantEls) {
      const txt = (el.textContent ?? '').trim();
      if (txt) {
        this.deliveredTurnContentSignatures.add(this.contentSignature(snap.conversationKey, txt));
      }
    }
  }

  private contentSignature(convKey: string, text: string): string {
    return `${convKey}||len=${text.length}||${text}`;
  }

  async snapshot(): Promise<ConversationSnapshot> {
    const { lastTurnRole: _ignored, ...snap } = readAIStudioSnapshot(
      this.doc,
      this.win.location.href,
      this.documentId,
    );
    return snap;
  }

  markTurnBaseline(snap: ConversationSnapshot): void {
    this.baselineAssistantText = snap.text;
    this.activeSubmissionCycle = false;
    this.sawLiveGenerationSinceBaseline = false;
    this.recordMountedTurnsAsHistorical(snap);
  }

  armSubmissionCycleAfterEdit(
    snap: ConversationSnapshot,
    ignoredAssistantTexts: readonly string[] = [],
  ): void {
    this.deliveredTurnContentSignatures.clear();
    const { assistantEls } = collectAIStudioTurns(this.doc);
    const keepCount = Math.min(assistantEls.length, Math.max(0, snap.assistantTurnCount));
    for (let i = 0; i < keepCount; i += 1) {
      const txt = (assistantEls[i]?.textContent ?? '').trim();
      if (txt) {
        this.deliveredTurnContentSignatures.add(this.contentSignature(snap.conversationKey, txt));
      }
    }
    for (const raw of ignoredAssistantTexts) {
      const txt = raw.trim();
      if (txt) {
        this.deliveredTurnContentSignatures.add(this.contentSignature(snap.conversationKey, txt));
      }
    }
    this.baselineAssistantText = '';
    this.activeSubmissionCycle = true;
    this.sawLiveGenerationSinceBaseline = false;
  }

  async send(
    text: string,
    expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
    options?: SendMessageOptions,
  ): Promise<SendReceipt> {
    const preSnap = readAIStudioSnapshot(this.doc, this.win.location.href, this.documentId);

    if (preSnap.documentId !== expected.documentId) {
      return {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: preSnap.userMessageKey,
        assistantBaselineKey: preSnap.assistantMessageKey,
        assistantBaselineCount: preSnap.assistantTurnCount,
        error: {
          code: 'SESSION_MISMATCH',
          message: 'AI Studio page reloaded (documentId changed); refusing blind injection',
        },
      };
    }

    if (preSnap.conversationKey !== expected.conversationKey) {
      return {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: preSnap.userMessageKey,
        assistantBaselineKey: preSnap.assistantMessageKey,
        assistantBaselineCount: preSnap.assistantTurnCount,
        error: {
          code: 'SESSION_MISMATCH',
          message: `Bound AI Studio route '${expected.conversationKey}' != current '${preSnap.conversationKey}'`,
        },
      };
    }

    if (preSnap.generating) {
      return {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: preSnap.userMessageKey,
        assistantBaselineKey: preSnap.assistantMessageKey,
        assistantBaselineCount: preSnap.assistantTurnCount,
        error: {
          code: 'INVALID_PROTOCOL',
          message: 'AI Studio is currently generating; wait or stop before sending',
        },
      };
    }

    const alreadyPopulated = preSnap.draft.length > 0 && isSamePayloadText(preSnap.draft, text);
    if (preSnap.draft.length > 0 && !alreadyPopulated && !options?.replaceDraft) {
      return {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: preSnap.userMessageKey,
        assistantBaselineKey: preSnap.assistantMessageKey,
        assistantBaselineCount: preSnap.assistantTurnCount,
        error: {
          code: 'USER_REJECTED',
          message: 'AI Studio 输入框存在未发送草稿，已停止自动填入以保护你的输入',
        },
      };
    }

    const composer = findAIStudioComposer(this.doc);
    if (!composer) {
      return {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: preSnap.userMessageKey,
        assistantBaselineKey: preSnap.assistantMessageKey,
        assistantBaselineCount: preSnap.assistantTurnCount,
        error: {
          code: 'PLATFORM_BLOCKED',
          message: '未定位到 Google AI Studio 输入框（已自动排除 Monaco 代码编辑器区域）',
        },
      };
    }

    if (!alreadyPopulated) {
      writeAIStudioInput(composer, text);
    } else {
      composer.focus();
    }
    await Promise.resolve();

    const isRunStopLabel = (btn: HTMLButtonElement): boolean => {
      const label = `${btn.getAttribute('aria-label') ?? ''} ${btn.textContent ?? ''}`.toLowerCase();
      return btn.classList.contains('stoppable') || /\bstop\b|停止|cancel/.test(label);
    };

    const isSubmitted = (snap: ConversationSnapshot, baseline: ConversationSnapshot): boolean => {
      if (snap.documentId !== baseline.documentId) return false;
      if (snap.composerReady !== false && snap.draft.length === 0) return true;
      if (snap.generating && !isSamePayloadText(snap.draft, text)) return true;
      if (
        (snap.userTurnCount > baseline.userTurnCount ||
          (snap.userMessageKey !== null && snap.userMessageKey !== baseline.userMessageKey)) &&
        userTurnMatchesPayload(snap.lastUserText, text)
      ) {
        return true;
      }
      return false;
    };

    let baseline: ConversationSnapshot = preSnap;
    const deadline = Date.now() + 4000;
    let clickAttempts = 0;
    let confirmedSnap: ConversationSnapshot | null = null;

    while (Date.now() < deadline && clickAttempts < 3) {
      const activeComposer = composer.isConnected ? composer : findAIStudioComposer(this.doc);
      if (!activeComposer) break;
      const runBtn = findVisibleButton(this.doc, AISTUDIO_SELECTORS.runButtons);
      if (runBtn && isButtonInteractable(runBtn) && !isRunStopLabel(runBtn)) {
        const curBefore = readAIStudioSnapshot(this.doc, this.win.location.href, this.documentId);
        if (!curBefore.generating && curBefore.assistantTurnCount > baseline.assistantTurnCount) {
          baseline = curBefore;
        }
        if (clickAttempts > 0) {
          activeComposer.focus();
          activeComposer.dispatchEvent(new Event('input', { bubbles: true }));
          await new Promise((r) => setTimeout(r, 40));
        }
        runBtn.click();
        clickAttempts += 1;
        await Promise.resolve();

        const immediate = readAIStudioSnapshot(this.doc, this.win.location.href, this.documentId);
        if (isSubmitted(immediate, baseline)) {
          confirmedSnap = immediate;
          break;
        }

        const confirmEnd = Math.min(deadline, Date.now() + 650);
        while (Date.now() < confirmEnd) {
          await new Promise((r) => setTimeout(r, 50));
          const check = readAIStudioSnapshot(this.doc, this.win.location.href, this.documentId);
          if (isSubmitted(check, baseline)) {
            confirmedSnap = check;
            break;
          }
        }
        if (confirmedSnap) break;
      } else {
        await new Promise((r) => setTimeout(r, 50));
      }
    }

    if (!confirmedSnap) {
      // Fallback: AI Studio supports Ctrl+Enter / Cmd+Enter prompt submission
      const activeComposer = composer.isConnected ? composer : findAIStudioComposer(this.doc);
      if (activeComposer) {
        activeComposer.focus();
        activeComposer.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            code: 'Enter',
            ctrlKey: true,
            metaKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
        const fallbackEnd = Date.now() + 450;
        while (Date.now() < fallbackEnd) {
          await new Promise((r) => setTimeout(r, 50));
          const check = readAIStudioSnapshot(this.doc, this.win.location.href, this.documentId);
          if (isSubmitted(check, baseline)) {
            confirmedSnap = check;
            break;
          }
        }
      }
    }

    if (!confirmedSnap) {
      const latest = readAIStudioSnapshot(this.doc, this.win.location.href, this.documentId);
      return {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: latest.userMessageKey,
        assistantBaselineKey: baseline.assistantMessageKey,
        assistantBaselineCount: baseline.assistantTurnCount,
        error: {
          code: 'SEND_NOT_CONFIRMED',
          message:
            clickAttempts > 0
              ? '消息已填入 AI Studio 输入框并触发发送，但未能确认发送生效；请点击重试或在左侧页面手动点击 Run'
              : 'AI Studio Run 按钮不可用或仍处于禁用状态，未能发送消息',
        },
      };
    }

    // Arm Positive Turn Provenance for this active submission cycle!
    this.recordMountedTurnsAsHistorical(baseline);
    this.baselineAssistantText = baseline.text;
    this.activeSubmissionCycle = true;
    this.sawLiveGenerationSinceBaseline = false;

    return {
      ok: true,
      submittedAtMs: Date.now(),
      userMessageKey: confirmedSnap.userMessageKey,
      assistantBaselineKey: baseline.assistantMessageKey,
      assistantBaselineCount: baseline.assistantTurnCount,
    };
  }

  async stopGeneration(): Promise<void> {
    const stopBtn = isRunButtonInStopState(this.doc);
    if (stopBtn && !stopBtn.disabled) {
      stopBtn.click();
    }
  }

  async retryLastTurn(options: RetryLastTurnOptions = {}): Promise<RetryLastTurnResult> {
    const snap = readAIStudioSnapshot(this.doc, this.win.location.href, this.documentId);
    if (snap.generating || snap.platformBlocked) {
      return {
        ok: false,
        method: 'not-found',
        reason: snap.platformBlocked ? 'Platform blocked' : 'Generation still active',
      };
    }

    for (const sel of AISTUDIO_SELECTORS.alertBanners) {
      const alerts = Array.from(this.doc.querySelectorAll<HTMLElement>(sel));
      for (const alertEl of alerts) {
        if (isInsideMonacoEditor(alertEl)) continue;
        const btn = Array.from(alertEl.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
          isSafeAIStudioRetryButton(b),
        );
        if (btn) {
          this.activeSubmissionCycle = true;
          this.sawLiveGenerationSinceBaseline = false;
          btn.click();
          return { ok: true, method: 'error-retry' };
        }
      }
    }

    const { userEls, assistantEls, lastTurnRole } = collectAIStudioTurns(this.doc);
    const baseCount = options.baselineAssistantCount ?? 0;
    const isPostBaselineModel =
      lastTurnRole === 'model' &&
      (snap.assistantTurnCount > baseCount ||
        (options.baselineAssistantKey !== undefined &&
          snap.assistantMessageKey !== null &&
          snap.assistantMessageKey !== options.baselineAssistantKey &&
          snap.assistantTurnCount >= Math.max(1, baseCount)));

    if (isPostBaselineModel) {
      const lastModel = assistantEls[assistantEls.length - 1];
      const redoBtn = lastModel
        ? Array.from(lastModel.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
            isSafeAIStudioRetryButton(b),
          )
        : undefined;
      if (redoBtn) {
        this.activeSubmissionCycle = true;
        this.sawLiveGenerationSinceBaseline = false;
        redoBtn.click();
        return { ok: true, method: 'regenerate' };
      }
    }

    if (lastTurnRole === 'user') {
      const lastUser = userEls[userEls.length - 1];
      const rerunBtn = lastUser
        ? Array.from(lastUser.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
            isSafeAIStudioRetryButton(b),
          )
        : undefined;
      if (rerunBtn) {
        this.activeSubmissionCycle = true;
        this.sawLiveGenerationSinceBaseline = false;
        rerunBtn.click();
        return { ok: true, method: 'rerun-user' };
      }
    }

    return { ok: false, method: 'not-found' };
  }

  observe(listener: (event: AdapterEvent) => void): () => void {
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let stabilityTimer: ReturnType<typeof setTimeout> | null = null;
    let candidateText: string | null = null;

    const evaluateDom = () => {
      const fullSnap = readAIStudioSnapshot(this.doc, this.win.location.href, this.documentId);
      const { lastTurnRole, ...snap } = fullSnap;

      if (snap.conversationKey !== this.lastKnownConversationKey) {
        const prev = this.lastKnownConversationKey;
        this.lastKnownConversationKey = snap.conversationKey;
        // Transfer delivered signatures if upgrading from `conv:new` -> `aistudio:prompt:<id>` on first send!
        if (prev === 'conv:new' && this.activeSubmissionCycle) {
          const migrated = new Set<string>();
          for (const sig of this.deliveredTurnContentSignatures) {
            migrated.add(sig.replace(/^conv:new\|\|/, `${snap.conversationKey}||`));
          }
          this.deliveredTurnContentSignatures = migrated;
        } else {
          // Switching between two distinct saved prompts in SPA: disarm provenance & mark mounted history!
          this.activeSubmissionCycle = false;
          this.sawLiveGenerationSinceBaseline = false;
          this.recordMountedTurnsAsHistorical(snap);
        }
        listener({
          type: 'route_changed',
          previousKey: prev,
          currentKey: snap.conversationKey,
          snapshot: snap,
        });
      }

      if (snap.platformBlocked) {
        listener({
          type: 'platform_blocked',
          reason: snap.error ?? 'AI Studio blocked or quota exceeded',
          snapshot: snap,
        });
        return;
      }

      listener({ type: 'snapshot', snapshot: snap });

      if (snap.generating) {
        this.sawLiveGenerationSinceBaseline = true;
      }

      // Virtualized Scroll Positive Provenance Gate:
      // NEVER treat virtual-scroll remounted history as a new turn unless:
      // (a) `send()` armed `activeSubmissionCycle`, OR
      // (b) live generation (`snap.generating === true`) was actively observed on this session!
      const hasPositiveProvenance =
        this.activeSubmissionCycle || this.sawLiveGenerationSinceBaseline;

      if (!hasPositiveProvenance) {
        this.recordMountedTurnsAsHistorical(snap);
        return;
      }

      // Latest visible turn MUST be a Model turn (not the User turn we just submitted!)
      const hasNewModelReply =
        lastTurnRole === 'model' &&
        snap.text.length > 0 &&
        (snap.text !== this.baselineAssistantText ||
          !this.deliveredTurnContentSignatures.has(
            this.contentSignature(snap.conversationKey, snap.text),
          ));

      if (
        hasNewModelReply &&
        (snap.generating || (hasUnclosedGcbFence(snap.text) && snap.gcbCodeBlocks.length === 0))
      ) {
        listener({ type: 'turn_streaming', snapshot: snap });
      }

      if (!hasNewModelReply || snap.generating) {
        candidateText = null;
        if (stabilityTimer) {
          clearTimeout(stabilityTimer);
          stabilityTimer = null;
        }
        return;
      }

      if (hasUnclosedGcbFence(snap.text) && snap.gcbCodeBlocks.length === 0) {
        return;
      }

      const contentSig = this.contentSignature(snap.conversationKey, snap.text);
      if (this.deliveredTurnContentSignatures.has(contentSig)) {
        return;
      }

      candidateText = snap.text;
      if (stabilityTimer) {
        clearTimeout(stabilityTimer);
      }

      stabilityTimer = setTimeout(() => {
        const recheckFull = readAIStudioSnapshot(this.doc, this.win.location.href, this.documentId);
        const { lastTurnRole: recheckRole, ...recheck } = recheckFull;
        if (recheck.conversationKey !== this.lastKnownConversationKey) {
          const prev = this.lastKnownConversationKey;
          this.lastKnownConversationKey = recheck.conversationKey;
          if (prev === 'conv:new' && this.activeSubmissionCycle) {
            const migrated = new Set<string>();
            for (const sig of this.deliveredTurnContentSignatures) {
              migrated.add(sig.replace(/^conv:new\|\|/, `${recheck.conversationKey}||`));
            }
            this.deliveredTurnContentSignatures = migrated;
          }
          listener({
            type: 'route_changed',
            previousKey: prev,
            currentKey: recheck.conversationKey,
            snapshot: recheck,
          });
        }
        const sameOrUpgradedConv =
          recheck.conversationKey === snap.conversationKey ||
          (snap.conversationKey === 'conv:new' && recheck.conversationKey !== 'conv:new');
        if (
          !recheck.generating &&
          recheckRole === 'model' &&
          recheck.text === candidateText &&
          sameOrUpgradedConv
        ) {
          const confirmedSig = this.contentSignature(recheck.conversationKey, recheck.text);
          if (!this.deliveredTurnContentSignatures.has(confirmedSig)) {
            this.deliveredTurnContentSignatures.add(confirmedSig);
            this.baselineAssistantText = recheck.text;
            // Disarm provenance cycle so any subsequent virtual-scroll DOM remounts cannot replay!
            this.activeSubmissionCycle = false;
            this.sawLiveGenerationSinceBaseline = false;
            listener({ type: 'turn_completed', snapshot: recheck });
          }
        } else if (!recheck.generating && recheckRole === 'model' && recheck.text.length > 0) {
          scheduleCheck();
        }
      }, this.stabilityCheckMs);
    };

    const scheduleCheck = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(evaluateDom, this.debounceMs);
    };

    const observer = new MutationObserver((records) => {
      const external = records.some((r) => {
        const el = r.target.nodeType === 1 ? (r.target as Element) : r.target.parentElement;
        return !isInsideGcbUi(el);
      });
      if (external) {
        scheduleCheck();
      }
    });
    const rootNode = this.doc.body ?? this.doc.documentElement;
    if (rootNode) {
      observer.observe(rootNode, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: [
          'aria-busy',
          'aria-label',
          'aria-hidden',
          'hidden',
          'disabled',
          'data-streaming',
          'class',
          'style',
        ],
      });
    }

    this.win.addEventListener('popstate', scheduleCheck);
    this.win.addEventListener('hashchange', scheduleCheck);

    return () => {
      observer.disconnect();
      this.win.removeEventListener('popstate', scheduleCheck);
      this.win.removeEventListener('hashchange', scheduleCheck);
      if (debounceTimer) clearTimeout(debounceTimer);
      if (stabilityTimer) clearTimeout(stabilityTimer);
    };
  }
}
