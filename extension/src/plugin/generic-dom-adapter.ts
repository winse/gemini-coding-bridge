import { attachTextFileToPageComposer, removeNewlyAttachedTextChip } from '../adapter/common/attachment-sender';
import {
  extractAssistantDisplay,
  extractAssistantText,
  extractAssistantThinkingStatus,
  extractRawGcbFences,
  extractUserTurnBlockText,
  hasUnclosedGcbFence,
  isSnapshotVisiblyEmpty,
  isStandaloneGcbResultsJson,
  isStandaloneGcbV1Json,
  measureAssistantThoughtsLength,
  normalizeCodeBlockText,
} from '../adapter/common/display';
import {
  isButtonInteractable,
  isElementVisible,
  isHiddenWithinTurn,
  isInsideGcbUi,
  isInsideHostModalDialog,
  isInsideThoughts,
  PLATFORM_BLOCK_KEYWORDS,
} from '../adapter/common/dom';
import { isSamePayloadText, populateComposer, userTurnMatchesPayload } from '../adapter/common/payload';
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
} from '../adapter/common/types';
import type { PlatformDomDriver, PlatformModelPickerDomDriver } from '../adapter/registry';
import { runWithTemporaryHostFocus } from '../inpage/focus-guard';
import { createDescriptorFromPluginSpec, getPlatformDescriptor } from '../platform/registry';
import { ModelPickerOptionInfo, ModelPickerSnapshot } from '../runtime-messages';
import { classifyDomUserTurn } from '../storage/history-sync';
import { PersistedModelSelection } from '../storage/preferences';
import { WebPlatformPluginSpec } from './schema';

const STEALTH_PLUGIN_MENU_STYLE_ID = 'gcb-stealth-plugin-menu-style';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function matchesAnySelector(el: Element, selectors: readonly string[]): boolean {
  if (selectors.length === 0) return false;
  const joined = selectors.join(', ');
  try {
    return el.matches(joined) || Boolean(el.closest(joined));
  } catch {
    return false;
  }
}

export function findPluginComposer(doc: Document, spec: WebPlatformPluginSpec): HTMLElement | null {
  for (const sel of spec.dom.composerSelectors) {
    const nodes = doc.querySelectorAll<HTMLElement>(sel);
    for (const el of Array.from(nodes)) {
      if (
        isInsideGcbUi(el) ||
        isInsideHostModalDialog(el) ||
        matchesAnySelector(el, spec.dom.composerExcludeSelectors)
      ) {
        continue;
      }
      if (isElementVisible(el)) {
        return el;
      }
    }
  }
  return null;
}

function readPluginComposerDraft(composer: HTMLElement | null): string {
  if (!composer) return '';
  if (composer instanceof HTMLTextAreaElement || composer instanceof HTMLInputElement) {
    return composer.value.trim();
  }
  return (composer.textContent ?? '').replace(/[\u200B-\u200D\uFEFF\u00A0]/g, ' ').trim();
}

function selectAllEditable(doc: Document, input: HTMLElement): void {
  const sel = doc.getSelection?.();
  if (!sel) return;
  const range = doc.createRange();
  range.selectNodeContents(input);
  sel.removeAllRanges();
  sel.addRange(range);
}

export function writePluginComposerInput(
  doc: Document,
  input: HTMLElement,
  text: string,
  strategy: WebPlatformPluginSpec['dom']['inputStrategy'],
): void {
  if (
    strategy === 'textarea' ||
    input instanceof HTMLTextAreaElement ||
    input instanceof HTMLInputElement
  ) {
    runWithTemporaryHostFocus(doc, () => {
      input.focus();
      const proto =
        input instanceof HTMLTextAreaElement
          ? HTMLTextAreaElement.prototype
          : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(input, text);
      else (input as HTMLTextAreaElement).value = text;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    });
    return;
  }

  if (strategy === 'contenteditable') {
    populateComposer(doc, input, text);
    return;
  }

  // `prosemirror-paste`: 3-tier Trusted-Types-safe writer
  runWithTemporaryHostFocus(doc, () => {
    input.focus();
    const win = doc.defaultView;
    try {
      const DTCtor =
        (win as (Window & { DataTransfer?: typeof DataTransfer }) | null)?.DataTransfer ??
        (typeof DataTransfer === 'function' ? DataTransfer : null);
      const dt = DTCtor
        ? (() => {
            const d = new DTCtor();
            d.setData('text/plain', text);
            return d;
          })()
        : {
            getData: (t: string) => (t === 'text/plain' || t === 'text' ? text : ''),
            types: ['text/plain'],
          };
      const EventCtor =
        (win as (Window & { ClipboardEvent?: typeof ClipboardEvent }) | null)?.ClipboardEvent ??
        (typeof ClipboardEvent === 'function' ? ClipboardEvent : Event);
      const pasteEv = new EventCtor('paste', { bubbles: true, cancelable: true });
      try {
        Object.defineProperty(pasteEv, 'clipboardData', { value: dt, configurable: true });
      } catch {
        // Ignore non-configurable clipboardData
      }
      selectAllEditable(doc, input);
      input.dispatchEvent(pasteEv);
      if (pasteEv.defaultPrevented && isSamePayloadText(input.textContent ?? '', text)) {
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return;
      }
    } catch {
      // Fall through
    }

    if (typeof doc.execCommand === 'function') {
      try {
        selectAllEditable(doc, input);
        doc.execCommand('insertText', false, text);
        if (isSamePayloadText(input.textContent ?? '', text)) {
          input.dispatchEvent(new Event('change', { bubbles: true }));
          return;
        }
      } catch {
        // Fall through
      }
    }

    while (input.firstChild) input.removeChild(input.firstChild);
    for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
      const p = doc.createElement('p');
      if (line.length > 0) p.textContent = line;
      else p.appendChild(doc.createElement('br'));
      input.appendChild(p);
    }
    input.dispatchEvent(
      new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: text }),
    );
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

export function findPluginSendButton(
  doc: Document,
  spec: WebPlatformPluginSpec,
): HTMLButtonElement | null {
  for (const sel of spec.dom.sendButtonSelectors) {
    for (const btn of Array.from(doc.querySelectorAll<HTMLButtonElement>(sel))) {
      if (
        isInsideGcbUi(btn) ||
        isInsideHostModalDialog(btn) ||
        matchesAnySelector(btn, spec.dom.composerExcludeSelectors) ||
        matchesAnySelector(btn, spec.dom.sendButtonExcludeSelectors)
      ) {
        continue;
      }
      if (isButtonInteractable(btn)) return btn;
    }
  }
  return null;
}

export function findPluginStopButton(
  doc: Document,
  spec: WebPlatformPluginSpec,
): HTMLButtonElement | null {
  for (const sel of spec.dom.stopButtonSelectors) {
    for (const btn of Array.from(doc.querySelectorAll<HTMLButtonElement>(sel))) {
      if (!isInsideGcbUi(btn) && !isInsideHostModalDialog(btn) && isElementVisible(btn)) {
        if (isButtonInteractable(btn)) return btn;
      }
    }
  }
  if (spec.dom.stopButtonLabelRegex) {
    const stopRe = new RegExp(spec.dom.stopButtonLabelRegex, 'i');
    for (const btn of Array.from(doc.querySelectorAll<HTMLButtonElement>('form button'))) {
      if (isInsideGcbUi(btn) || isInsideHostModalDialog(btn) || !isButtonInteractable(btn)) continue;
      const label = [
        btn.getAttribute('aria-label') ?? '',
        btn.getAttribute('title') ?? '',
        btn.getAttribute('data-testid') ?? '',
      ]
        .join(' ')
        .trim();
      if (label && stopRe.test(label)) return btn;
    }
  }
  return null;
}

export function isPluginGenerating(doc: Document, spec: WebPlatformPluginSpec): boolean {
  if (findPluginStopButton(doc, spec)) return true;
  for (const sel of spec.dom.stopButtonSelectors) {
    for (const btn of Array.from(doc.querySelectorAll<HTMLElement>(sel))) {
      if (!isInsideGcbUi(btn) && !isInsideHostModalDialog(btn) && isElementVisible(btn)) {
        return true;
      }
    }
  }
  for (const sel of spec.dom.streamingIndicatorSelectors) {
    for (const node of Array.from(doc.querySelectorAll<HTMLElement>(sel))) {
      if (!isInsideGcbUi(node) && !isInsideHostModalDialog(node) && isElementVisible(node)) {
        return true;
      }
    }
  }
  return false;
}

function classifyPluginTurnRole(
  el: HTMLElement,
  spec: WebPlatformPluginSpec,
): 'user' | 'assistant' | null {
  const explicit = (
    el.getAttribute('data-turn') ||
    el.getAttribute('data-turn-role') ||
    el.getAttribute('data-message-author-role') ||
    el.getAttribute('data-gcb-role') ||
    ''
  ).toLowerCase();
  if (explicit === 'user' || explicit === 'user-message') return 'user';
  if (explicit === 'assistant' || explicit === 'model' || explicit === 'assistant-message') {
    return 'assistant';
  }
  const userJoin = spec.dom.userMessageSelectors.join(', ');
  const assistantJoin = spec.dom.assistantMessageSelectors.join(', ');
  if (assistantJoin && (el.matches(assistantJoin) || el.querySelector(assistantJoin))) {
    return 'assistant';
  }
  if (userJoin && (el.matches(userJoin) || el.querySelector(userJoin))) {
    return 'user';
  }
  return null;
}

export function collectPluginTurns(
  doc: Document,
  spec: WebPlatformPluginSpec,
): {
  userEls: HTMLElement[];
  assistantEls: HTMLElement[];
  orderedTurns: Array<{ role: 'user' | 'assistant'; el: HTMLElement; roleIdx: number }>;
  lastTurnRole: 'user' | 'assistant' | null;
} {
  const userEls: HTMLElement[] = [];
  const assistantEls: HTMLElement[] = [];
  const orderedTurns: Array<{ role: 'user' | 'assistant'; el: HTMLElement; roleIdx: number }> = [];
  let lastTurnRole: 'user' | 'assistant' | null = null;

  for (const containerSel of spec.dom.turnContainerSelectors) {
    const found = Array.from(doc.querySelectorAll<HTMLElement>(containerSel)).filter(
      (el) => !isInsideGcbUi(el),
    );
    if (found.length > 0) {
      for (const t of found) {
        const role = classifyPluginTurnRole(t, spec);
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
  }

  const combinedSel = [
    ...spec.dom.userMessageSelectors,
    ...spec.dom.assistantMessageSelectors,
  ].join(', ');
  if (combinedSel) {
    const direct = Array.from(doc.querySelectorAll<HTMLElement>(combinedSel)).filter(
      (el) => !isInsideGcbUi(el),
    );
    const outermost = direct.filter(
      (el) => !direct.some((other) => other !== el && other.contains(el)),
    );
    for (const el of outermost) {
      const role = classifyPluginTurnRole(el, spec);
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
  }

  return { userEls, assistantEls, orderedTurns, lastTurnRole };
}

export function computePluginTurnKey(
  el: HTMLElement,
  prefix: 'a' | 'u',
  index: number,
): string {
  const innerIds = Array.from(el.querySelectorAll<HTMLElement>('[data-message-id]'));
  const explicitId =
    (innerIds.length > 0
      ? innerIds[innerIds.length - 1]?.getAttribute('data-message-id')
      : null) ||
    el.getAttribute('data-message-id') ||
    el.getAttribute('data-turn-id') ||
    el.getAttribute('data-testid') ||
    el.getAttribute('id');
  const text = (el.textContent ?? '').trim();
  if (explicitId) {
    return `${prefix}:${explicitId}:len-${text.length}`;
  }
  const head = text.slice(0, 24).replace(/\s+/g, ' ');
  return `${prefix}:idx-${index}:len-${text.length}:${head}`;
}

function cleanPluginCodeText(raw: string, headerNoiseRe: RegExp | null): string {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  if (lines.length > 1 && headerNoiseRe && headerNoiseRe.test((lines[0] ?? '').trim())) {
    lines.shift();
  }
  if (
    lines.length > 2 &&
    /^(?:gcb|json)$/i.test((lines[0] ?? '').trim()) &&
    /^(?:copy(?:\s+code)?|复制(?:代码)?)$/i.test((lines[1] ?? '').trim())
  ) {
    lines.splice(0, 2);
  }
  return normalizeCodeBlockText(lines.join('\n'));
}

function extractPluginGcbBlocks(
  el: HTMLElement,
  spec: WebPlatformPluginSpec,
): { gcbCodeBlocks: string[]; streamingGcbBlock: boolean; streamingGcbRaw?: string } {
  const headerRe = spec.dom.codeHeaderNoiseRegex
    ? new RegExp(spec.dom.codeHeaderNoiseRegex, 'i')
    : null;
  const gcbCodeBlocks: string[] = [];
  let streamingGcbBlock = false;
  let streamingGcbRaw: string | undefined;

  const seen = new Set<string>();
  for (const sel of spec.dom.gcbCodeBlockSelectors) {
    for (const block of Array.from(el.querySelectorAll<HTMLElement>(sel))) {
      if (block.closest('blockquote') || isInsideThoughts(block) || isHiddenWithinTurn(block, el)) {
        continue;
      }
      const cleaned = cleanPluginCodeText(block.textContent ?? '', headerRe);
      if (!cleaned || isStandaloneGcbResultsJson(cleaned)) continue;
      if (isStandaloneGcbV1Json(cleaned)) {
        if (!seen.has(cleaned)) {
          seen.add(cleaned);
          gcbCodeBlocks.push(cleaned);
        }
      } else {
        streamingGcbBlock = true;
        streamingGcbRaw = cleaned;
      }
    }
  }

  if (gcbCodeBlocks.length === 0) {
    for (const block of Array.from(el.querySelectorAll<HTMLElement>('pre code, pre'))) {
      if (block.tagName === 'PRE' && block.querySelector('code')) continue;
      if (block.closest('blockquote') || isInsideThoughts(block) || isHiddenWithinTurn(block, el)) {
        continue;
      }
      const cleaned = cleanPluginCodeText(block.textContent ?? '', headerRe);
      if (!cleaned || seen.has(cleaned) || isStandaloneGcbResultsJson(cleaned)) continue;
      if (isStandaloneGcbV1Json(cleaned)) {
        seen.add(cleaned);
        gcbCodeBlocks.push(cleaned);
      } else if (
        cleaned.startsWith('{') &&
        cleaned.includes('"v"') &&
        cleaned.includes('"session"')
      ) {
        streamingGcbBlock = true;
        streamingGcbRaw = cleaned;
      }
    }
  }

  if (gcbCodeBlocks.length === 0) {
    const rawText = extractAssistantText(el);
    for (const fence of extractRawGcbFences(rawText)) {
      if (isStandaloneGcbV1Json(fence) && !seen.has(fence)) {
        seen.add(fence);
        gcbCodeBlocks.push(fence);
      }
    }
  }

  return { gcbCodeBlocks, streamingGcbBlock, streamingGcbRaw };
}

function detectPluginInlineError(
  doc: Document,
  spec: WebPlatformPluginSpec,
): { error: string | null; platformBlocked: boolean } {
  const errRe = spec.dom.inlineErrorRegex ? new RegExp(spec.dom.inlineErrorRegex, 'i') : null;
  for (const sel of spec.dom.inlineErrorSelectors) {
    for (const node of Array.from(doc.querySelectorAll<HTMLElement>(sel))) {
      if (isInsideGcbUi(node) || !isElementVisible(node)) continue;
      const txt = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (!txt) continue;
      const lower = txt.toLowerCase();
      const hitKeyword = PLATFORM_BLOCK_KEYWORDS.some((kw) => lower.includes(kw));
      const hitRegex = errRe ? errRe.test(txt) : false;
      if (hitKeyword || hitRegex) {
        return { error: txt.slice(0, 220), platformBlocked: true };
      }
    }
  }
  return { error: null, platformBlocked: false };
}

export function readPluginSnapshot(
  doc: Document,
  spec: WebPlatformPluginSpec,
  locationHref: string,
  documentId: string,
): ConversationSnapshot & { lastTurnRole: 'user' | 'assistant' | null } {
  const desc = getPlatformDescriptor(spec.id) ?? createDescriptorFromPluginSpec(spec);
  const url = new URL(locationHref, desc.origin);
  const route = `${url.pathname}${url.search}`;
  const conversationKey = desc.deriveConversationKey(url.pathname, url.search);

  const { userEls, assistantEls, lastTurnRole } = collectPluginTurns(doc, spec);
  const lastAssistant = assistantEls.length > 0 ? assistantEls[assistantEls.length - 1]! : null;
  const lastUser = userEls.length > 0 ? userEls[userEls.length - 1]! : null;

  const composer = findPluginComposer(doc, spec);
  const generating =
    isPluginGenerating(doc, spec) ||
    Boolean(
      lastAssistant &&
        (lastAssistant.getAttribute('aria-busy') === 'true' ||
          lastAssistant.getAttribute('data-streaming') === 'true'),
    );

  let text = '';
  let displayProse = '';
  let gcbCodeBlocks: string[] = [];
  let streamingGcbBlock = false;
  let streamingGcbRaw: string | undefined;
  let thinkingTextLength = 0;
  let thinkingStatus: string | null = null;
  let hasResponseActions = false;

  if (lastAssistant) {
    const extracted = extractPluginGcbBlocks(lastAssistant, spec);
    gcbCodeBlocks = extracted.gcbCodeBlocks;
    streamingGcbBlock = extracted.streamingGcbBlock;
    streamingGcbRaw = extracted.streamingGcbRaw;
    text = extractAssistantText(lastAssistant);
    displayProse = extractAssistantDisplay(
      lastAssistant,
      generating,
      spec.dom.gcbCodeBlockSelectors,
      gcbCodeBlocks,
    ).displayProse;
    thinkingTextLength = measureAssistantThoughtsLength(lastAssistant);
    thinkingStatus = generating ? extractAssistantThinkingStatus(lastAssistant) : null;
    if (spec.dom.responseActionsSelector) {
      hasResponseActions = Boolean(
        lastAssistant.querySelector(spec.dom.responseActionsSelector),
      );
    }
  }

  const { error, platformBlocked } = detectPluginInlineError(doc, spec);

  return {
    route,
    conversationKey,
    assistantMessageKey: lastAssistant
      ? computePluginTurnKey(lastAssistant, 'a', assistantEls.length - 1)
      : null,
    userMessageKey: lastUser ? computePluginTurnKey(lastUser, 'u', userEls.length - 1) : null,
    assistantTurnCount: assistantEls.length,
    userTurnCount: userEls.length,
    text,
    displayProse,
    gcbCodeBlocks,
    ...(streamingGcbBlock ? { streamingGcbBlock: true } : {}),
    ...(streamingGcbRaw ? { streamingGcbRaw } : {}),
    ...(thinkingTextLength > 0 ? { thinkingTextLength } : {}),
    thinkingStatus,
    hasResponseActions,
    generating,
    draft: readPluginComposerDraft(composer),
    composerReady: Boolean(composer),
    lastUserText: lastUser ? extractUserTurnBlockText(lastUser) : undefined,
    error,
    platformBlocked,
    documentId,
    lastTurnRole,
  };
}

export function readPluginTranscript(
  doc: Document,
  spec: WebPlatformPluginSpec,
  locationHref: string,
  documentId: string,
  maxTurns = 200,
): ConversationTranscript {
  const desc = getPlatformDescriptor(spec.id) ?? createDescriptorFromPluginSpec(spec);
  const url = new URL(locationHref, desc.origin);
  const route = `${url.pathname}${url.search}`;
  const conversationKey = desc.deriveConversationKey(url.pathname, url.search);
  const { orderedTurns, assistantEls } = collectPluginTurns(doc, spec);
  const lastAssistant = assistantEls.length > 0 ? assistantEls[assistantEls.length - 1]! : null;
  const generating = isPluginGenerating(doc, spec);

  const sliced =
    orderedTurns.length > maxTurns
      ? orderedTurns.slice(orderedTurns.length - maxTurns)
      : orderedTurns;
  const turns: DomTranscriptTurn[] = [];

  for (const item of sliced) {
    if (item.role === 'user') {
      const rawText = extractUserTurnBlockText(item.el);
      if (!rawText) continue;
      const classified = classifyDomUserTurn(rawText);
      turns.push({
        role: 'user',
        index: item.roleIdx,
        messageKey: computePluginTurnKey(item.el, 'u', item.roleIdx),
        rawText,
        isInternalGcbEnvelope: classified.isInternalGcbEnvelope,
        extractedUserPrompt: classified.extractedUserPrompt,
        extractedSteeringTexts: classified.extractedSteeringTexts,
      });
    } else {
      if (generating && item.el === lastAssistant) continue;
      const { gcbCodeBlocks } = extractPluginGcbBlocks(item.el, spec);
      const rawText = extractAssistantText(item.el);
      const display = extractAssistantDisplay(
        item.el,
        false,
        spec.dom.gcbCodeBlockSelectors,
        gcbCodeBlocks,
      );
      if (!display.displayProse && gcbCodeBlocks.length === 0 && !rawText) continue;
      turns.push({
        role: 'assistant',
        index: item.roleIdx,
        messageKey: computePluginTurnKey(item.el, 'a', item.roleIdx),
        rawText,
        displayProse: display.displayProse,
        gcbCodeBlocks,
      });
    }
  }

  return { route, conversationKey, documentId, generating, turns };
}

export class GenericPluginDomAdapter implements PlatformAdapter {
  private readonly doc: Document;
  private readonly win: Window;
  private readonly spec: WebPlatformPluginSpec;
  private readonly documentId: string;
  private readonly debounceMs: number;
  private readonly stabilityCheckMs: number;

  private activeSubmissionCycle = false;
  private sawLiveGenerationSinceBaseline = false;
  private deliveredTurnSignatures = new Set<string>();
  private lastKnownConversationKey: string;

  constructor(
    spec: WebPlatformPluginSpec,
    opts: {
      doc?: Document;
      win?: Window;
      documentId?: string;
      debounceMs?: number;
      stabilityCheckMs?: number;
    } = {},
  ) {
    this.spec = spec;
    this.doc = opts.doc ?? document;
    this.win = opts.win ?? window;
    this.documentId =
      opts.documentId ?? `${spec.id}-doc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.debounceMs = opts.debounceMs ?? 50;
    this.stabilityCheckMs = opts.stabilityCheckMs ?? 380;

    const initial = readPluginSnapshot(this.doc, this.spec, this.win.location.href, this.documentId);
    this.lastKnownConversationKey = initial.conversationKey;
    this.recordHistoricalTurns(initial.conversationKey);
  }

  private turnSig(convKey: string, text: string): string {
    return `${convKey}||len=${text.length}||${text}`;
  }

  private recordHistoricalTurns(convKey: string): void {
    const { assistantEls } = collectPluginTurns(this.doc, this.spec);
    for (const el of assistantEls) {
      const txt = extractAssistantText(el);
      if (txt) this.deliveredTurnSignatures.add(this.turnSig(convKey, txt));
    }
  }

  snapshotSync(): ConversationSnapshot {
    const { lastTurnRole: _ignored, ...snap } = readPluginSnapshot(
      this.doc,
      this.spec,
      this.win.location.href,
      this.documentId,
    );
    return snap;
  }

  async snapshot(): Promise<ConversationSnapshot> {
    return this.snapshotSync();
  }

  async readTranscript(): Promise<ConversationTranscript> {
    return readPluginTranscript(this.doc, this.spec, this.win.location.href, this.documentId);
  }

  markTurnBaseline(snap: ConversationSnapshot): void {
    this.activeSubmissionCycle = false;
    this.sawLiveGenerationSinceBaseline = false;
    this.recordHistoricalTurns(snap.conversationKey);
  }

  async send(
    text: string,
    expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
    options?: SendMessageOptions,
  ): Promise<SendReceipt> {
    const pre = readPluginSnapshot(this.doc, this.spec, this.win.location.href, this.documentId);
    if (expected.documentId && expected.documentId !== this.documentId) {
      return {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: pre.userMessageKey,
        assistantBaselineKey: pre.assistantMessageKey,
        assistantBaselineCount: pre.assistantTurnCount,
        error: { code: 'SESSION_MISMATCH', message: 'Plugin tab documentId changed' },
      };
    }
    if (
      expected.conversationKey &&
      expected.conversationKey !== 'conv:new' &&
      pre.conversationKey !== expected.conversationKey
    ) {
      return {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: pre.userMessageKey,
        assistantBaselineKey: pre.assistantMessageKey,
        assistantBaselineCount: pre.assistantTurnCount,
        error: {
          code: 'SESSION_MISMATCH',
          message: `Route mismatch (${pre.conversationKey} != ${expected.conversationKey})`,
        },
      };
    }
    if (pre.generating) {
      return {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: pre.userMessageKey,
        assistantBaselineKey: pre.assistantMessageKey,
        assistantBaselineCount: pre.assistantTurnCount,
        error: { code: 'UNKNOWN_OUTCOME', message: 'Page is currently generating' },
      };
    }

    const composer = findPluginComposer(this.doc, this.spec);
    if (!composer) {
      return {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: pre.userMessageKey,
        assistantBaselineKey: pre.assistantMessageKey,
        assistantBaselineCount: pre.assistantTurnCount,
        error: { code: 'INVALID_PROTOCOL', message: `${this.spec.displayName} 输入框未找到` },
      };
    }

    if (pre.draft && !options?.replaceDraft && !isSamePayloadText(pre.draft, text)) {
      return {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: pre.userMessageKey,
        assistantBaselineKey: pre.assistantMessageKey,
        assistantBaselineCount: pre.assistantTurnCount,
        error: {
          code: 'APPROVAL_REQUIRED',
          message: `${this.spec.shortLabel} 输入框内存在未发送手写草稿，已取消自动覆盖`,
        },
      };
    }

    let outboundText = text;
    let attachmentUsed = false;
    let attachmentFallbackUsed = false;
    let baselineChips = 0;
    const att = options?.attachment;

    if (att) {
      const attachRes = await attachTextFileToPageComposer(this.doc, this.spec.id, att, {
        settleTimeoutMs: options?.attachmentSettleTimeoutMs,
      });
      baselineChips = attachRes.baselineChipCount;
      if (attachRes.ok) {
        attachmentUsed = true;
      } else {
        await removeNewlyAttachedTextChip(this.doc, att.filename, baselineChips);
        outboundText = att.fallbackFullText;
        attachmentFallbackUsed = true;
      }
    }

    this.recordHistoricalTurns(pre.conversationKey);
    this.activeSubmissionCycle = true;
    this.sawLiveGenerationSinceBaseline = false;
    writePluginComposerInput(this.doc, composer, outboundText, this.spec.dom.inputStrategy);
    await sleep(30);

    const triggerSubmit = () => {
      const sendBtn = findPluginSendButton(this.doc, this.spec);
      if (sendBtn) {
        sendBtn.click();
        return true;
      }
      composer.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Enter',
          code: 'Enter',
          bubbles: true,
          cancelable: true,
        }),
      );
      return false;
    };

    triggerSubmit();

    const deadline = Date.now() + 2400;
    let submitted = false;
    let retried = false;
    while (Date.now() < deadline) {
      await sleep(45);
      const cur = readPluginSnapshot(this.doc, this.spec, this.win.location.href, this.documentId);
      const userAdvanced =
        cur.userTurnCount > pre.userTurnCount ||
        (Boolean(cur.lastUserText) &&
          cur.userMessageKey !== pre.userMessageKey &&
          userTurnMatchesPayload(cur.lastUserText ?? '', outboundText));
      const draftCleared = !cur.draft;
      if (userAdvanced || cur.generating || (draftCleared && cur.assistantTurnCount > pre.assistantTurnCount)) {
        submitted = true;
        break;
      }
      if (!retried && Date.now() + 1400 < deadline) {
        retried = true;
        triggerSubmit();
      }
    }

    if (!submitted && attachmentUsed && att) {
      await removeNewlyAttachedTextChip(this.doc, att.filename, baselineChips);
    }

    if (!submitted) {
      this.activeSubmissionCycle = false;
      return {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: pre.userMessageKey,
        assistantBaselineKey: pre.assistantMessageKey,
        assistantBaselineCount: pre.assistantTurnCount,
        error: {
          code: 'UNKNOWN_OUTCOME',
          message: `${this.spec.shortLabel} 发送按钮未触发对话提交`,
        },
      };
    }

    const post = readPluginSnapshot(this.doc, this.spec, this.win.location.href, this.documentId);
    this.activeSubmissionCycle = true;
    this.sawLiveGenerationSinceBaseline = post.generating;

    return {
      ok: true,
      submittedAtMs: Date.now(),
      userMessageKey: post.userMessageKey,
      assistantBaselineKey: pre.assistantMessageKey,
      assistantBaselineCount: pre.assistantTurnCount,
      ...(attachmentUsed ? { attachmentUsed: true } : {}),
      ...(attachmentFallbackUsed ? { attachmentFallbackUsed: true } : {}),
    };
  }

  async stopGeneration(): Promise<void> {
    const btn = findPluginStopButton(this.doc, this.spec);
    if (btn) btn.click();
  }

  async retryLastTurn(_options?: RetryLastTurnOptions): Promise<RetryLastTurnResult> {
    const snap = readPluginSnapshot(this.doc, this.spec, this.win.location.href, this.documentId);
    if (snap.generating) {
      return { ok: false, method: 'not-found', reason: 'Generation still active' };
    }
    for (const sel of this.spec.dom.retryButtonSelectors) {
      for (const btn of Array.from(this.doc.querySelectorAll<HTMLButtonElement>(sel))) {
        if (!isInsideGcbUi(btn) && isButtonInteractable(btn)) {
          this.activeSubmissionCycle = true;
          this.sawLiveGenerationSinceBaseline = false;
          btn.click();
          return { ok: true, method: snap.platformBlocked ? 'error-retry' : 'regenerate' };
        }
      }
    }
    return { ok: false, method: 'not-found', reason: 'Retry button not found on plugin page' };
  }

  observe(listener: (event: AdapterEvent) => void): () => void {
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let stabilityTimer: ReturnType<typeof setTimeout> | null = null;
    let lastObservedSig = '';
    let lastBlockedReason: string | null = null;

    const clearTimers = () => {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (stabilityTimer) {
        clearTimeout(stabilityTimer);
        stabilityTimer = null;
      }
    };

    const evaluate = () => {
      const raw = readPluginSnapshot(this.doc, this.spec, this.win.location.href, this.documentId);
      const { lastTurnRole, ...snap } = raw;

      if (snap.conversationKey !== this.lastKnownConversationKey) {
        const previousKey = this.lastKnownConversationKey;
        this.lastKnownConversationKey = snap.conversationKey;
        const isRouteUpgradeFromNew = previousKey === 'conv:new' && snap.conversationKey !== 'conv:new';
        if (!isRouteUpgradeFromNew) {
          this.activeSubmissionCycle = false;
          this.sawLiveGenerationSinceBaseline = false;
          this.recordHistoricalTurns(snap.conversationKey);
        }
        listener({
          type: 'route_changed',
          previousKey,
          currentKey: snap.conversationKey,
          snapshot: snap,
        });
      }

      if (snap.platformBlocked && snap.error) {
        if (lastBlockedReason !== snap.error) {
          lastBlockedReason = snap.error;
          listener({ type: 'platform_blocked', reason: snap.error, snapshot: snap });
        }
        return;
      }
      lastBlockedReason = null;

      if (snap.generating) {
        this.sawLiveGenerationSinceBaseline = true;
        if (stabilityTimer) {
          clearTimeout(stabilityTimer);
          stabilityTimer = null;
        }
        listener({ type: 'turn_streaming', snapshot: snap });
        return;
      }

      if (!this.activeSubmissionCycle || lastTurnRole !== 'assistant' || !snap.assistantMessageKey) {
        listener({ type: 'snapshot', snapshot: snap });
        return;
      }

      if (
        isSnapshotVisiblyEmpty(snap) &&
        snap.gcbCodeBlocks.length === 0 &&
        !snap.hasResponseActions
      ) {
        return;
      }

      const sig = this.turnSig(snap.conversationKey, snap.text);
      if (this.deliveredTurnSignatures.has(sig)) {
        return;
      }

      const hasClosedGcb = snap.gcbCodeBlocks.length > 0 && !snap.streamingGcbBlock && !hasUnclosedGcbFence(snap.text);
      const waitMs = hasClosedGcb
        ? 50
        : snap.streamingGcbBlock || hasUnclosedGcbFence(snap.text)
          ? Math.max(this.stabilityCheckMs * 3, 250)
          : this.stabilityCheckMs;

      if (sig !== lastObservedSig || !stabilityTimer) {
        lastObservedSig = sig;
        if (stabilityTimer) clearTimeout(stabilityTimer);
        stabilityTimer = setTimeout(() => {
          stabilityTimer = null;
          const latest = readPluginSnapshot(
            this.doc,
            this.spec,
            this.win.location.href,
            this.documentId,
          );
          const { lastTurnRole: latestRole, ...cleanLatest } = latest;
          if (cleanLatest.generating || latestRole !== 'assistant') return;
          const latestSig = this.turnSig(cleanLatest.conversationKey, cleanLatest.text);
          if (latestSig !== sig || this.deliveredTurnSignatures.has(latestSig)) return;
          this.deliveredTurnSignatures.add(latestSig);
          this.activeSubmissionCycle = false;
          this.sawLiveGenerationSinceBaseline = false;
          listener({ type: 'turn_completed', snapshot: cleanLatest });
        }, waitMs);
      }
    };

    const schedule = () => {
      if (debounceTimer) return;
      debounceTimer = setTimeout(() => {
        debounceTimer = null;
        evaluate();
      }, this.debounceMs);
    };

    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined' && (this.doc.body ?? this.doc.documentElement)) {
      observer = new MutationObserver((records) => {
        for (const r of records) {
          if (r.target instanceof Element && isInsideGcbUi(r.target)) continue;
          schedule();
          break;
        }
      });
      observer.observe(this.doc.body ?? this.doc.documentElement, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
      });
    }

    const poll = setInterval(evaluate, 450);
    return () => {
      clearTimers();
      clearInterval(poll);
      observer?.disconnect();
    };
  }
}

function triggerMenuClick(
  el: HTMLElement,
  strategy: WebPlatformPluginSpec['dom']['modelClickStrategy'],
): void {
  if (strategy === 'radix-pointerdown') {
    const win = el.ownerDocument?.defaultView as (Window & { PointerEvent?: typeof PointerEvent }) | null;
    const PtrCtor =
      win?.PointerEvent ?? (typeof PointerEvent === 'function' ? PointerEvent : undefined);
    if (PtrCtor) {
      el.dispatchEvent(
        new PtrCtor('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerType: 'mouse',
        }),
      );
      el.dispatchEvent(
        new PtrCtor('pointerup', {
          bubbles: true,
          cancelable: true,
          button: 0,
          pointerType: 'mouse',
        }),
      );
    } else {
      el.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
      el.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, cancelable: true, button: 0 }));
    }
    el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, button: 0 }));
    el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, button: 0 }));
  }
  el.click();
}

function createPluginModelPickerDriver(spec: WebPlatformPluginSpec): PlatformModelPickerDomDriver {
  const triggerSelectors = spec.dom.modelTriggerSelectors ?? [];
  if (triggerSelectors.length === 0) {
    return {
      findTrigger: () => null,
      readSnapshot: () => ({ currentLabel: null, options: [] }),
      inspectWithMenu: async () => ({ currentLabel: null, options: [] }),
      selectOption: async () => ({ currentLabel: null, options: [] }),
      ensureApplied: async () => ({ currentLabel: null, options: [] }),
    };
  }

  const findTrigger = (doc: Document, opts?: { allowDisabled?: boolean }): HTMLElement | null => {
    for (const sel of triggerSelectors) {
      for (const el of Array.from(doc.querySelectorAll<HTMLElement>(sel))) {
        if (isInsideGcbUi(el) || !isElementVisible(el)) continue;
        const disabled =
          (el instanceof HTMLButtonElement && el.disabled) ||
          el.getAttribute('aria-disabled') === 'true';
        if (disabled && !opts?.allowDisabled) continue;
        return el;
      }
    }
    return null;
  };

  const readOpenMenuOptions = (
    doc: Document,
    currentLabel: string | null,
  ): ModelPickerOptionInfo[] => {
    const panelJoin = (spec.dom.modelMenuPanelSelectors ?? ['[role="menu"]']).join(', ');
    const itemJoin = (spec.dom.modelMenuItemSelectors ?? ['[role="menuitem"]']).join(', ');
    const panels = Array.from(doc.querySelectorAll<HTMLElement>(panelJoin)).filter(
      (p) => !isInsideGcbUi(p),
    );
    const out: ModelPickerOptionInfo[] = [];
    const seen = new Set<string>();
    for (const panel of panels) {
      for (const item of Array.from(panel.querySelectorAll<HTMLElement>(itemJoin))) {
        if (isInsideGcbUi(item)) continue;
        const lines = (item.innerText || item.textContent || '')
          .split('\n')
          .map((s) => s.replace(/\s+/g, ' ').trim())
          .filter(Boolean);
        const label = lines[0] ?? '';
        if (!label || seen.has(label.toLowerCase())) continue;
        seen.add(label.toLowerCase());
        const description = lines.length > 1 ? lines.slice(1).join(' · ').slice(0, 100) : undefined;
        const ariaChecked = item.getAttribute('aria-checked') === 'true' || item.getAttribute('aria-selected') === 'true';
        const selected =
          ariaChecked ||
          Boolean(currentLabel && currentLabel.toLowerCase().includes(label.toLowerCase()));
        out.push({ label, ...(description ? { description } : {}), selected });
      }
    }
    return out;
  };

  const readSnapshot = (doc: Document): ModelPickerSnapshot => {
    const trigger = findTrigger(doc, { allowDisabled: true });
    if (!trigger) return { currentLabel: null, options: [] };
    const rawLabel = (
      trigger.textContent ||
      trigger.getAttribute('aria-label') ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim();
    const disabled =
      (trigger instanceof HTMLButtonElement && trigger.disabled) ||
      trigger.getAttribute('aria-disabled') === 'true';
    const currentLabel = rawLabel || null;
    return {
      currentLabel,
      triggerDisabled: disabled,
      options: readOpenMenuOptions(doc, currentLabel),
    };
  };

  const withStealthMenu = async <T>(doc: Document, fn: () => Promise<T>): Promise<T> => {
    const style = doc.createElement('style');
    style.id = STEALTH_PLUGIN_MENU_STYLE_ID;
    style.setAttribute('data-gcb-ui', 'true');
    style.textContent =
      '[data-radix-popper-content-wrapper], [role="menu"][data-state="open"] { opacity: 0 !important; pointer-events: none !important; }';
    (doc.head ?? doc.documentElement)?.appendChild(style);
    try {
      return await fn();
    } finally {
      style.remove();
    }
  };

  const inspectWithMenu = async (doc: Document): Promise<ModelPickerSnapshot> => {
    const trigger = findTrigger(doc);
    if (!trigger) return readSnapshot(doc);
    return withStealthMenu(doc, async () => {
      triggerMenuClick(trigger, spec.dom.modelClickStrategy);
      let options: ModelPickerOptionInfo[] = [];
      const deadline = Date.now() + 420;
      while (Date.now() < deadline) {
        await sleep(30);
        options = readOpenMenuOptions(doc, readSnapshot(doc).currentLabel);
        if (options.length > 0) break;
      }
      doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return {
        ...readSnapshot(doc),
        options,
      };
    });
  };

  const selectOption = async (doc: Document, targetLabel: string): Promise<ModelPickerSnapshot> => {
    const trigger = findTrigger(doc);
    if (!trigger) return readSnapshot(doc);
    const normTarget = targetLabel.trim().toLowerCase();
    return withStealthMenu(doc, async () => {
      triggerMenuClick(trigger, spec.dom.modelClickStrategy);
      const panelJoin = (spec.dom.modelMenuPanelSelectors ?? ['[role="menu"]']).join(', ');
      const itemJoin = (spec.dom.modelMenuItemSelectors ?? ['[role="menuitem"]']).join(', ');
      const deadline = Date.now() + 450;
      while (Date.now() < deadline) {
        await sleep(30);
        for (const panel of Array.from(doc.querySelectorAll<HTMLElement>(panelJoin))) {
          for (const item of Array.from(panel.querySelectorAll<HTMLElement>(itemJoin))) {
            const firstLine = ((item.innerText || item.textContent || '').split('\n')[0] ?? '')
              .replace(/\s+/g, ' ')
              .trim()
              .toLowerCase();
            if (firstLine === normTarget || firstLine.includes(normTarget)) {
              triggerMenuClick(item, spec.dom.modelClickStrategy);
              await sleep(35);
              return readSnapshot(doc);
            }
          }
        }
      }
      doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      return readSnapshot(doc);
    });
  };

  return {
    findTrigger,
    readSnapshot,
    inspectWithMenu,
    selectOption: (doc, targetLabel) => selectOption(doc, targetLabel),
    async ensureApplied(doc: Document, selection: PersistedModelSelection) {
      const target = selection.primaryLabel ?? selection.currentLabel;
      const cur = readSnapshot(doc);
      if (
        cur.currentLabel &&
        target &&
        cur.currentLabel.toLowerCase().includes(target.trim().toLowerCase())
      ) {
        return cur;
      }
      return target ? selectOption(doc, target) : cur;
    },
  };
}

export function createPluginDomDriver(spec: WebPlatformPluginSpec): PlatformDomDriver {
  const descriptor = getPlatformDescriptor(spec.id) ?? createDescriptorFromPluginSpec(spec);
  const outerJoin =
    spec.dom.turnContainerSelectors.length > 0
      ? spec.dom.turnContainerSelectors.join(', ')
      : '';

  return {
    id: spec.id,
    descriptor,
    gcbCodeBlockSelectors: spec.dom.gcbCodeBlockSelectors,
    navigation: {
      newChatSelectors:
        spec.dom.newChatSelectors.length > 0
          ? spec.dom.newChatSelectors.join(', ')
          : 'a[href="/"]',
      conversationItemSelectors:
        spec.dom.sidebarRowSelectors.length > 0
          ? spec.dom.sidebarRowSelectors.join(', ')
          : 'nav a[href]',
    },
    sidebar: {
      navRootSelector: spec.dom.sidebarNavRootSelector || 'nav, aside',
      rowSelector:
        spec.dom.sidebarRowSelectors.length > 0
          ? spec.dom.sidebarRowSelectors.join(', ')
          : 'nav a[href]',
      headerTitleSelector: spec.dom.headerTitleSelector || 'header h1',
    },
    modelPicker: createPluginModelPickerDriver(spec),
    turnEditor: {
      extractAssistantText,
      requiresSeparateRerunClick: false,
      missingEditButtonReason: `外部插件通道（${spec.shortLabel}）仅提供基础对话收发能力，不支持历史消息原地编辑（可通过新建会话重跑）`,
      removeImageUnsupportedReason: `外部插件通道（${spec.shortLabel}）不支持历史消息原地移除图片`,
      addImageUnsupportedReason: `外部插件通道（${spec.shortLabel}）不支持历史消息原地新增图片`,
    },
    createAdapter: (opts) => new GenericPluginDomAdapter(spec, opts),
    readTranscript: (doc, href, documentId, maxTurns) =>
      readPluginTranscript(doc, spec, href, documentId, maxTurns),
    findComposer: (doc) => findPluginComposer(doc, spec),
    populateComposerDraft: (doc, composer, text) =>
      writePluginComposerInput(doc, composer, text, spec.dom.inputStrategy),
    clearComposerDraft(doc) {
      const comp = findPluginComposer(doc, spec);
      if (comp) writePluginComposerInput(doc, comp, '', spec.dom.inputStrategy);
    },
    collectTurns(doc) {
      const parsed = collectPluginTurns(doc, spec);
      return { userEls: parsed.userEls, assistantEls: parsed.assistantEls };
    },
    computeTurnKey: computePluginTurnKey,
    findOuterTurnContainer: (el) =>
      (outerJoin ? el.closest<HTMLElement>(outerJoin) : null) ?? el,
    isGenerating: (doc) => isPluginGenerating(doc, spec),
    applyPostNativeEditBaseline(adapter, snap) {
      adapter.markTurnBaseline(snap);
    },
  };
}
