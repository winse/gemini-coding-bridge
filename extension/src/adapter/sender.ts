import { readDomSnapshot } from './reader';
import {
  GEMINI_SELECTORS,
  isButtonInteractable,
  isElementVisible,
  queryFirstVisible,
} from './selectors';
import { ConversationBinding, ConversationSnapshot, SendReceipt } from './types';

export interface SendOptions {
  documentId: string;
  getHref: () => string;
  composerWaitTimeoutMs?: number;
  sendWaitTimeoutMs?: number;
  clickConfirmTimeoutMs?: number;
  pollIntervalMs?: number;
  /** When true, overwrite an existing text draft in the composer instead of rejecting with USER_REJECTED. */
  replaceDraft?: boolean;
}

const DEFAULT_COMPOSER_WAIT_TIMEOUT_MS = 3000;
const DEFAULT_SEND_WAIT_TIMEOUT_MS = 4500;
const DEFAULT_CLICK_CONFIRM_TIMEOUT_MS = 700;
const DEFAULT_POLL_INTERVAL_MS = 50;
const ENTER_FALLBACK_WAIT_MS = 500;
const MAX_CLICK_ATTEMPTS = 3;
const MAX_REPOPULATE_ATTEMPTS = 2;

const COMPOSER_SCOPE_SELECTOR =
  'input-area-v2, input-container, .input-area-container, .text-input-field, chat-input, .gemini-composer, form, footer';

const PRIMARY_SEND_BUTTON_SELECTORS = [
  'button.send-button:not(.stop)',
  'button[data-test-id="send-button"]',
  '[data-gcb-role="send-button"]',
] as const;

const DISALLOWED_ANCESTOR_SELECTOR =
  'model-response, [data-message-author-role="model"], user-query, [data-message-author-role="user"], nav, bard-sidenav';

const NON_SEND_LABEL_RE =
  /\b(?:stop|cancel|feedback|report|share|microphone|voice|dictate|audio|attach|upload|record)\b|停止|取消|反馈|反饋|意見|意见|举报|舉報|分享|麦克风|麥克風|语音|語音|录音|錄音/i;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function normalizeComparablePayload(raw: string): string {
  return raw.replace(/[\u200B-\u200D\uFEFF\u00A0\s]+/g, '');
}

export function isSamePayloadText(a: string, b: string): boolean {
  const na = normalizeComparablePayload(a);
  const nb = normalizeComparablePayload(b);
  return na.length > 0 && na === nb;
}

export function userTurnMatchesPayload(
  lastUserText: string | undefined,
  targetText: string,
): boolean {
  if (!lastUserText) return false;
  const nu = normalizeComparablePayload(lastUserText);
  const nt = normalizeComparablePayload(targetText);
  if (!nu || !nt) return false;
  if (nu === nt) return true;
  const stripped = nu.replace(/^(?:yousaid|你说|你說)/i, '');
  if (stripped === nt) return true;
  return nt.length >= 24 && (nu.endsWith(nt) || nu.includes(nt));
}

function isSendButtonCandidate(el: HTMLButtonElement): boolean {
  if (el.getAttribute('data-gcb-role') === 'send-button') {
    return true;
  }
  if (el.classList.contains('stop') || el.getAttribute('data-test-id') === 'stop-button') {
    return false;
  }
  if (el.closest(DISALLOWED_ANCESTOR_SELECTOR)) {
    return false;
  }
  const label = [
    el.getAttribute('aria-label') ?? '',
    el.getAttribute('mattooltip') ?? '',
    el.getAttribute('title') ?? '',
  ]
    .join(' ')
    .trim();
  if (label && NON_SEND_LABEL_RE.test(label)) {
    return false;
  }
  return true;
}

function searchSendButtonInRoot(
  root: ParentNode,
): { button: HTMLButtonElement | null; waitingOnPrimary: boolean } {
  let sawVisibleDisabledPrimary = false;
  for (const sel of PRIMARY_SEND_BUTTON_SELECTORS) {
    const matches = root.querySelectorAll<HTMLButtonElement>(sel);
    for (const el of matches) {
      if (!isSendButtonCandidate(el)) continue;
      if (isButtonInteractable(el)) {
        return { button: el, waitingOnPrimary: false };
      }
      if (isElementVisible(el)) {
        sawVisibleDisabledPrimary = true;
      }
    }
  }
  if (sawVisibleDisabledPrimary) {
    return { button: null, waitingOnPrimary: true };
  }

  for (const sel of GEMINI_SELECTORS.sendButtons) {
    const matches = root.querySelectorAll<HTMLButtonElement>(sel);
    for (const el of matches) {
      if (isSendButtonCandidate(el) && isButtonInteractable(el)) {
        return { button: el, waitingOnPrimary: false };
      }
    }
  }
  return { button: null, waitingOnPrimary: false };
}

function findEnabledSendButton(
  doc: Document,
  inputEl: HTMLElement | null,
): HTMLButtonElement | null {
  const scope = inputEl?.closest(COMPOSER_SCOPE_SELECTOR) ?? null;
  if (scope) {
    const scoped = searchSendButtonInRoot(scope);
    if (scoped.button) return scoped.button;
    if (scoped.waitingOnPrimary) return null;
  }
  return searchSendButtonInRoot(doc).button;
}

function insertContentEditableText(doc: Document, inputEl: HTMLElement, text: string): boolean {
  if (typeof doc.execCommand !== 'function') return false;
  try {
    inputEl.focus();
    const sel = doc.getSelection?.();
    if (sel) {
      const range = doc.createRange();
      range.selectNodeContents(inputEl);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    doc.execCommand('insertText', false, text);
    return isSamePayloadText(inputEl.textContent ?? '', text);
  } catch {
    return false;
  }
}

export function populateComposer(doc: Document, inputEl: HTMLElement, text: string): void {
  inputEl.focus();
  if (inputEl instanceof HTMLTextAreaElement || inputEl instanceof HTMLInputElement) {
    const proto =
      inputEl instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) {
      setter.call(inputEl, text);
    } else {
      inputEl.value = text;
    }
    inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    inputEl.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }

  // Prefer native execCommand('insertText') so Quill / Angular ControlValueAccessor syncs immediately
  // (especially after multimodal image pastes or multi-line GCB/1 result envelopes).
  if (insertContentEditableText(doc, inputEl, text)) {
    inputEl.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }

  inputEl.textContent = text;
  inputEl.dispatchEvent(
    new InputEvent('input', {
      bubbles: true,
      inputType: 'insertText',
      data: text,
    }),
  );
  inputEl.dispatchEvent(new Event('change', { bubbles: true }));
}

function nudgeComposerInput(doc: Document, inputEl: HTMLElement, text: string): void {
  inputEl.focus();
  if (inputEl instanceof HTMLTextAreaElement || inputEl instanceof HTMLInputElement) {
    inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    inputEl.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }

  // Always attempt native execCommand('insertText') re-sync when a previous send click was a no-op
  // or Quill/Angular ControlValueAccessor fell out of sync (even if .ql-blank is already removed).
  if (insertContentEditableText(doc, inputEl, text)) {
    inputEl.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }

  inputEl.textContent = text;
  inputEl.dispatchEvent(
    new InputEvent('input', {
      bubbles: true,
      inputType: 'insertText',
      data: text,
    }),
  );
  inputEl.dispatchEvent(new Event('change', { bubbles: true }));
}

function dispatchSendButtonClick(btn: HTMLButtonElement, attempt: number): void {
  if (attempt > 0) {
    btn.focus?.();
    const init: MouseEventInit = { bubbles: true, cancelable: true, button: 0, buttons: 1 };
    if (typeof PointerEvent === 'function') {
      btn.dispatchEvent(new PointerEvent('pointerdown', { ...init, pointerType: 'mouse' }));
    }
    btn.dispatchEvent(new MouseEvent('mousedown', init));
    if (typeof PointerEvent === 'function') {
      btn.dispatchEvent(
        new PointerEvent('pointerup', { ...init, buttons: 0, pointerType: 'mouse' }),
      );
    }
    btn.dispatchEvent(new MouseEvent('mouseup', { ...init, buttons: 0 }));
  }
  btn.click();
}

function isSubmissionConfirmed(
  check: ConversationSnapshot,
  baseline: ConversationSnapshot,
  targetText: string,
): boolean {
  if (check.documentId !== baseline.documentId) {
    return false;
  }
  if (check.composerReady !== false && check.draft.length === 0) {
    return true;
  }
  if (check.generating && !isSamePayloadText(check.draft, targetText)) {
    return true;
  }
  if (
    baseline.conversationKey === 'conv:new' &&
    check.conversationKey !== 'conv:new' &&
    !isSamePayloadText(check.draft, targetText)
  ) {
    return true;
  }
  if (
    (check.userTurnCount > baseline.userTurnCount ||
      (check.userMessageKey !== null && check.userMessageKey !== baseline.userMessageKey)) &&
    userTurnMatchesPayload(check.lastUserText, targetText)
  ) {
    return true;
  }
  return false;
}

function validatePreconditions(
  snap: ConversationSnapshot,
  expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
): SendReceipt | null {
  if (snap.documentId !== expected.documentId) {
    return {
      ok: false,
      submittedAtMs: Date.now(),
      userMessageKey: snap.userMessageKey,
      assistantBaselineKey: snap.assistantMessageKey,
      assistantBaselineCount: snap.assistantTurnCount,
      error: {
        code: 'SESSION_MISMATCH',
        message: 'Page document reloaded or navigated; re-confirm session binding before sending',
      },
    };
  }

  if (
    expected.conversationKey !== 'conv:new' &&
    snap.conversationKey !== expected.conversationKey
  ) {
    return {
      ok: false,
      submittedAtMs: Date.now(),
      userMessageKey: snap.userMessageKey,
      assistantBaselineKey: snap.assistantMessageKey,
      assistantBaselineCount: snap.assistantTurnCount,
      error: {
        code: 'SESSION_MISMATCH',
        message: `Active conversation (${snap.conversationKey}) differs from bound session (${expected.conversationKey})`,
      },
    };
  }

  if (snap.platformBlocked) {
    return {
      ok: false,
      submittedAtMs: Date.now(),
      userMessageKey: snap.userMessageKey,
      assistantBaselineKey: snap.assistantMessageKey,
      assistantBaselineCount: snap.assistantTurnCount,
      error: {
        code: 'PLATFORM_BLOCKED',
        message: snap.error ?? 'Gemini platform reported rate limit or verification challenge',
      },
    };
  }

  return null;
}

export async function sendMessageToGemini(
  doc: Document,
  text: string,
  expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
  opts: SendOptions,
): Promise<SendReceipt> {
  const pollIntervalMs = Math.max(10, opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
  const composerWaitTimeoutMs = Math.max(
    0,
    opts.composerWaitTimeoutMs ?? DEFAULT_COMPOSER_WAIT_TIMEOUT_MS,
  );
  const sendWaitTimeoutMs = Math.max(0, opts.sendWaitTimeoutMs ?? DEFAULT_SEND_WAIT_TIMEOUT_MS);
  const clickConfirmTimeoutMs = Math.max(
    50,
    opts.clickConfirmTimeoutMs ?? DEFAULT_CLICK_CONFIRM_TIMEOUT_MS,
  );

  let before = readDomSnapshot(doc, opts.getHref(), opts.documentId);
  const initialGuard = validatePreconditions(before, expected);
  if (initialGuard) {
    return initialGuard;
  }

  if (before.generating) {
    return {
      ok: false,
      submittedAtMs: Date.now(),
      userMessageKey: before.userMessageKey,
      assistantBaselineKey: before.assistantMessageKey,
      assistantBaselineCount: before.assistantTurnCount,
      error: {
        code: 'INVALID_PROTOCOL',
        message: 'Gemini is still generating a response; refusing concurrent submission',
      },
    };
  }

  if (normalizeComparablePayload(text).length === 0) {
    return {
      ok: false,
      submittedAtMs: Date.now(),
      userMessageKey: before.userMessageKey,
      assistantBaselineKey: before.assistantMessageKey,
      assistantBaselineCount: before.assistantTurnCount,
      error: {
        code: 'INVALID_PROTOCOL',
        message: 'Refusing to send empty prompt to Gemini',
      },
    };
  }

  let inputEl = queryFirstVisible<HTMLElement>(doc, GEMINI_SELECTORS.composerInputs);
  if (!inputEl && composerWaitTimeoutMs > 0) {
    const composerDeadline = Date.now() + composerWaitTimeoutMs;
    while (!inputEl && Date.now() < composerDeadline) {
      await delay(Math.min(pollIntervalMs, Math.max(1, composerDeadline - Date.now())));
      const probe = readDomSnapshot(doc, opts.getHref(), opts.documentId);
      const guard = validatePreconditions(probe, expected);
      if (guard) return guard;
      inputEl = queryFirstVisible<HTMLElement>(doc, GEMINI_SELECTORS.composerInputs);
    }
    before = readDomSnapshot(doc, opts.getHref(), opts.documentId);
    const recheckGuard = validatePreconditions(before, expected);
    if (recheckGuard) return recheckGuard;
    if (before.generating) {
      return {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: before.userMessageKey,
        assistantBaselineKey: before.assistantMessageKey,
        assistantBaselineCount: before.assistantTurnCount,
        error: {
          code: 'INVALID_PROTOCOL',
          message: 'Gemini is still generating a response; refusing concurrent submission',
        },
      };
    }
  }

  if (!inputEl) {
    return {
      ok: false,
      submittedAtMs: Date.now(),
      userMessageKey: before.userMessageKey,
      assistantBaselineKey: before.assistantMessageKey,
      assistantBaselineCount: before.assistantTurnCount,
      error: {
        code: 'INVALID_PROTOCOL',
        message: 'Cannot locate Gemini prompt input box on current page',
      },
    };
  }

  // If the composer already holds the exact same payload from a prior unconfirmed attempt,
  // reuse it instead of blocking retry as a foreign user draft.
  // When `replaceDraft` is set (explicit inline edit of an unsent turn), replace the text in place
  // without touching uploaded image preview chips outside the textbox.
  const alreadyPopulated = before.draft.length > 0 && isSamePayloadText(before.draft, text);
  if (before.draft.length > 0 && !alreadyPopulated && !opts.replaceDraft) {
    return {
      ok: false,
      submittedAtMs: Date.now(),
      userMessageKey: before.userMessageKey,
      assistantBaselineKey: before.assistantMessageKey,
      assistantBaselineCount: before.assistantTurnCount,
      error: {
        code: 'USER_REJECTED',
        message:
          'Input box contains an unsent user draft; clear or send your draft before continuing',
      },
    };
  }

  if (!alreadyPopulated) {
    populateComposer(doc, inputEl, text);
  } else {
    inputEl.focus();
  }

  await Promise.resolve();

  let baseline = before;
  let clickAttempts = 0;
  let repopulateAttempts = 0;
  let nudgedForDisabledButton = false;
  const startedLoopAt = Date.now();
  const deadline = startedLoopAt + sendWaitTimeoutMs;

  const buildSuccess = (confirmed: ConversationSnapshot): SendReceipt => ({
    ok: true,
    submittedAtMs: Date.now(),
    userMessageKey: confirmed.userMessageKey,
    assistantBaselineKey: baseline.assistantMessageKey,
    assistantBaselineCount: baseline.assistantTurnCount,
  });

  const pollUntilConfirmed = async (
    maxWaitMs: number,
  ): Promise<{ confirmed?: ConversationSnapshot; aborted?: SendReceipt }> => {
    const immediate = readDomSnapshot(doc, opts.getHref(), opts.documentId);
    const immGuard = validatePreconditions(immediate, expected);
    if (immGuard) return { aborted: immGuard };
    if (isSubmissionConfirmed(immediate, baseline, text)) {
      return { confirmed: immediate };
    }

    const waitEnd = Date.now() + Math.max(0, maxWaitMs);
    while (Date.now() < waitEnd) {
      await delay(Math.min(pollIntervalMs, Math.max(1, waitEnd - Date.now())));
      const check = readDomSnapshot(doc, opts.getHref(), opts.documentId);
      const guard = validatePreconditions(check, expected);
      if (guard) return { aborted: guard };
      if (isSubmissionConfirmed(check, baseline, text)) {
        return { confirmed: check };
      }
    }
    return {};
  };

  while (clickAttempts < MAX_CLICK_ATTEMPTS) {
    const cur = readDomSnapshot(doc, opts.getHref(), opts.documentId);
    const guard = validatePreconditions(cur, expected);
    if (guard) return guard;

    if (clickAttempts > 0 && isSubmissionConfirmed(cur, baseline, text)) {
      return buildSuccess(cur);
    }

    // Track historical turns that finish hydrating before our message actually submits.
    if (!cur.generating && cur.assistantTurnCount > baseline.assistantTurnCount) {
      baseline = cur;
    }

    let activeInput: HTMLElement | null =
      inputEl.isConnected && isElementVisible(inputEl)
        ? inputEl
        : queryFirstVisible<HTMLElement>(doc, GEMINI_SELECTORS.composerInputs);
    if (activeInput) {
      inputEl = activeInput;
    }

    // Guard against Angular clearing the composer during initial hydration before any click.
    if (
      clickAttempts === 0 &&
      activeInput &&
      cur.composerReady !== false &&
      cur.draft.length === 0 &&
      repopulateAttempts < MAX_REPOPULATE_ATTEMPTS
    ) {
      repopulateAttempts += 1;
      populateComposer(doc, activeInput, text);
      await Promise.resolve();
    }

    let sendBtn = findEnabledSendButton(doc, activeInput);
    if (sendBtn) {
      if (clickAttempts > 0 && activeInput) {
        nudgeComposerInput(doc, activeInput, text);
        const nudgeWait = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
        if (nudgeWait > 0) {
          await delay(nudgeWait);
        }
        const postNudge = readDomSnapshot(doc, opts.getHref(), opts.documentId);
        const postNudgeGuard = validatePreconditions(postNudge, expected);
        if (postNudgeGuard) return postNudgeGuard;
        if (isSubmissionConfirmed(postNudge, baseline, text)) {
          return buildSuccess(postNudge);
        }
        if (!postNudge.generating && postNudge.assistantTurnCount > baseline.assistantTurnCount) {
          baseline = postNudge;
        }
        sendBtn = findEnabledSendButton(doc, activeInput);
      }

      if (sendBtn) {
        dispatchSendButtonClick(sendBtn, clickAttempts);
        clickAttempts += 1;
        await Promise.resolve();

        const remaining = Math.max(0, deadline - Date.now());
        const confirmWindow =
          remaining > 0 ? Math.min(clickConfirmTimeoutMs, remaining) : clickConfirmTimeoutMs;
        const outcome = await pollUntilConfirmed(confirmWindow);
        if (outcome.aborted) return outcome.aborted;
        if (outcome.confirmed) return buildSuccess(outcome.confirmed);
        if (Date.now() >= deadline) break;
        continue;
      }
    }

    if (Date.now() >= deadline) {
      break;
    }

    if (!nudgedForDisabledButton && Date.now() - startedLoopAt >= 300 && activeInput) {
      nudgedForDisabledButton = true;
      nudgeComposerInput(doc, activeInput, text);
    }

    await delay(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
  }

  // Fallback: dispatch Enter key on the composer input for UI variants or buttons that ignored click.
  const fallbackInput =
    inputEl.isConnected && isElementVisible(inputEl)
      ? inputEl
      : queryFirstVisible<HTMLElement>(doc, GEMINI_SELECTORS.composerInputs);
  if (fallbackInput) {
    const preFallback = readDomSnapshot(doc, opts.getHref(), opts.documentId);
    const preGuard = validatePreconditions(preFallback, expected);
    if (preGuard) return preGuard;
    if (clickAttempts > 0 && isSubmissionConfirmed(preFallback, baseline, text)) {
      return buildSuccess(preFallback);
    }
    if (!preFallback.generating && preFallback.assistantTurnCount > baseline.assistantTurnCount) {
      baseline = preFallback;
    }

    fallbackInput.focus();
    const enterInit: KeyboardEventInit = {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
    };
    fallbackInput.dispatchEvent(new KeyboardEvent('keydown', enterInit));
    fallbackInput.dispatchEvent(new KeyboardEvent('keypress', enterInit));
    fallbackInput.dispatchEvent(new KeyboardEvent('keyup', enterInit));
    await Promise.resolve();

    const fallbackOutcome = await pollUntilConfirmed(ENTER_FALLBACK_WAIT_MS);
    if (fallbackOutcome.aborted) return fallbackOutcome.aborted;
    if (fallbackOutcome.confirmed) return buildSuccess(fallbackOutcome.confirmed);
  }

  const latest = readDomSnapshot(doc, opts.getHref(), opts.documentId);
  return {
    ok: false,
    submittedAtMs: Date.now(),
    userMessageKey: latest.userMessageKey,
    assistantBaselineKey: baseline.assistantMessageKey,
    assistantBaselineCount: baseline.assistantTurnCount,
    error: {
      code: clickAttempts > 0 ? 'SEND_NOT_CONFIRMED' : 'INVALID_PROTOCOL',
      message:
        clickAttempts > 0
          ? '消息已填入 Gemini 输入框并尝试发送，但未能确认发出（输入框未清空）；请点击重试发送或在左侧页面手动点击发送按钮'
          : 'Send button unavailable or disabled after populating prompt',
    },
  };
}
