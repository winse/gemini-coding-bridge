import { PLATFORM_BLOCK_KEYWORDS } from './selectors';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  PlatformAdapter,
  SendReceipt,
} from './types';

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
  return Boolean(el.closest('.monaco-editor') || el.closest('.monaco-diff-editor'));
}

export function findAIStudioComposer(root: ParentNode): HTMLElement | null {
  for (const sel of AISTUDIO_SELECTORS.composerInputs) {
    const matches = root.querySelectorAll<HTMLElement>(sel);
    for (const el of matches) {
      if (isInsideMonacoEditor(el)) {
        continue;
      }
      if (!el.hasAttribute('hidden') && el.getAttribute('aria-hidden') !== 'true') {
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
      if (!btn.hasAttribute('hidden') && btn.getAttribute('aria-hidden') !== 'true') {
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
  lastTurnRole: 'user' | 'model' | null;
}

function collectAIStudioTurns(doc: Document): ParsedTurns {
  const userEls: HTMLElement[] = [];
  const assistantEls: HTMLElement[] = [];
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
        userEls.push(t);
        lastTurnRole = 'user';
      } else if (role === 'model') {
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
        userEls.push(el);
        lastTurnRole = 'user';
      } else {
        assistantEls.push(el);
        lastTurnRole = 'model';
      }
    }
  }

  return { userEls, assistantEls, lastTurnRole };
}

function computeAIStudioTurnKey(el: HTMLElement, prefix: 'a' | 'u', index: number): string {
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

  const gcbCodeBlocks: string[] = [];
  if (lastAssistant) {
    for (const sel of AISTUDIO_SELECTORS.gcbCodeBlocks) {
      const blocks = Array.from(lastAssistant.querySelectorAll<HTMLElement>(sel));
      if (blocks.length > 0) {
        for (const b of blocks) {
          if (b.closest('blockquote')) continue;
          const code = (b.textContent ?? '').trim();
          if (code) gcbCodeBlocks.push(code);
        }
        break;
      }
    }
    if (gcbCodeBlocks.length === 0 && text.includes('```')) {
      gcbCodeBlocks.push(...extractRawGcbFences(text));
    }
  }

  const activeStopBtn = isRunButtonInStopState(doc);
  const spinnerBusy = Boolean(
    doc.querySelector('[aria-busy="true"], ms-chat-turn .thinking-indicator, ms-thought-chunk[data-streaming="true"]') ||
      (lastAssistant && lastAssistant.getAttribute('data-streaming') === 'true'),
  );
  const generating = Boolean(activeStopBtn) || spinnerBusy;

  const composer = findAIStudioComposer(doc);
  const draft = composer
    ? composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement
      ? composer.value.trim()
      : (composer.textContent ?? '').replace(/\u200B/g, '').trim()
    : '';

  let error: string | null = null;
  let platformBlocked = false;
  for (const sel of AISTUDIO_SELECTORS.alertBanners) {
    const alerts = Array.from(doc.querySelectorAll<HTMLElement>(sel));
    for (const al of alerts) {
      const msg = (al.textContent ?? '').trim();
      if (!msg) continue;
      error = msg;
      const lower = msg.toLowerCase();
      if (PLATFORM_BLOCK_KEYWORDS.some((kw) => lower.includes(kw))) {
        platformBlocked = true;
      }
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
    generating,
    draft,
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

  async send(
    text: string,
    expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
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

    if (preSnap.draft.length > 0) {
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

    writeAIStudioInput(composer, text);
    await new Promise((r) => setTimeout(r, 25));

    const runBtn = findVisibleButton(this.doc, AISTUDIO_SELECTORS.runButtons);
    if (runBtn && !runBtn.disabled) {
      runBtn.click();
    } else {
      // Fallback: AI Studio supports Ctrl+Enter / Cmd+Enter prompt submission
      composer.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          code: 'Enter',
          ctrlKey: true,
          metaKey: true,
          bubbles: true,
        }),
      );
    }

    // Arm Positive Turn Provenance for this active submission cycle!
    this.recordMountedTurnsAsHistorical(preSnap);
    this.baselineAssistantText = preSnap.text;
    this.activeSubmissionCycle = true;
    this.sawLiveGenerationSinceBaseline = false;

    return {
      ok: true,
      submittedAtMs: Date.now(),
      userMessageKey: preSnap.userMessageKey,
      assistantBaselineKey: preSnap.assistantMessageKey,
      assistantBaselineCount: preSnap.assistantTurnCount,
    };
  }

  async stopGeneration(): Promise<void> {
    const stopBtn = isRunButtonInStopState(this.doc);
    if (stopBtn && !stopBtn.disabled) {
      stopBtn.click();
    }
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
        if (
          !recheck.generating &&
          recheckRole === 'model' &&
          recheck.text === candidateText &&
          recheck.conversationKey === snap.conversationKey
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
        }
      }, this.stabilityCheckMs);
    };

    const scheduleCheck = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(evaluateDom, this.debounceMs);
    };

    const observer = new MutationObserver(scheduleCheck);
    const rootNode = this.doc.body ?? this.doc.documentElement;
    if (rootNode) {
      observer.observe(rootNode, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['aria-busy', 'aria-label', 'disabled', 'data-streaming', 'class'],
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
