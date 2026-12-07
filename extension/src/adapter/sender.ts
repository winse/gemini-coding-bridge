import { readDomSnapshot } from './reader';
import { GEMINI_SELECTORS, queryFirstVisible } from './selectors';
import { ConversationBinding, SendReceipt } from './types';

export interface SendOptions {
  documentId: string;
  getHref: () => string;
  sendWaitTimeoutMs?: number;
  pollIntervalMs?: number;
}

const DEFAULT_SEND_WAIT_TIMEOUT_MS = 2000;
const DEFAULT_POLL_INTERVAL_MS = 50;
const ENTER_FALLBACK_WAIT_MS = 350;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function findEnabledSendButton(doc: Document): HTMLButtonElement | null {
  for (const sel of GEMINI_SELECTORS.sendButtons) {
    const matches = doc.querySelectorAll<HTMLButtonElement>(sel);
    for (const el of matches) {
      if (
        !el.hasAttribute('hidden') &&
        el.getAttribute('aria-hidden') !== 'true' &&
        !el.disabled &&
        el.getAttribute('aria-disabled') !== 'true'
      ) {
        return el;
      }
    }
  }
  return null;
}

async function waitForEnabledSendButton(
  doc: Document,
  timeoutMs: number,
  pollIntervalMs: number,
): Promise<HTMLButtonElement | null> {
  const immediate = findEnabledSendButton(doc);
  if (immediate) return immediate;

  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    await delay(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
    const candidate = findEnabledSendButton(doc);
    if (candidate) return candidate;
  }
  return findEnabledSendButton(doc);
}

export async function sendMessageToGemini(
  doc: Document,
  text: string,
  expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
  opts: SendOptions,
): Promise<SendReceipt> {
  const before = readDomSnapshot(doc, opts.getHref(), opts.documentId);

  if (before.documentId !== expected.documentId) {
    return {
      ok: false,
      submittedAtMs: Date.now(),
      userMessageKey: before.userMessageKey,
      assistantBaselineKey: before.assistantMessageKey,
      assistantBaselineCount: before.assistantTurnCount,
      error: {
        code: 'SESSION_MISMATCH',
        message: 'Page document reloaded or navigated; re-confirm session binding before sending',
      },
    };
  }

  if (
    expected.conversationKey !== 'conv:new' &&
    before.conversationKey !== expected.conversationKey
  ) {
    return {
      ok: false,
      submittedAtMs: Date.now(),
      userMessageKey: before.userMessageKey,
      assistantBaselineKey: before.assistantMessageKey,
      assistantBaselineCount: before.assistantTurnCount,
      error: {
        code: 'SESSION_MISMATCH',
        message: `Active conversation (${before.conversationKey}) differs from bound session (${expected.conversationKey})`,
      },
    };
  }

  if (before.platformBlocked) {
    return {
      ok: false,
      submittedAtMs: Date.now(),
      userMessageKey: before.userMessageKey,
      assistantBaselineKey: before.assistantMessageKey,
      assistantBaselineCount: before.assistantTurnCount,
      error: {
        code: 'PLATFORM_BLOCKED',
        message: before.error ?? 'Gemini platform reported rate limit or verification challenge',
      },
    };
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

  if (before.draft.length > 0) {
    return {
      ok: false,
      submittedAtMs: Date.now(),
      userMessageKey: before.userMessageKey,
      assistantBaselineKey: before.assistantMessageKey,
      assistantBaselineCount: before.assistantTurnCount,
      error: {
        code: 'USER_REJECTED',
        message: 'Input box contains an unsent user draft; clear or send your draft before continuing',
      },
    };
  }

  const inputEl = queryFirstVisible<HTMLElement>(doc, GEMINI_SELECTORS.composerInputs);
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

  inputEl.focus();
  if (inputEl instanceof HTMLTextAreaElement || inputEl instanceof HTMLInputElement) {
    inputEl.value = text;
    inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    inputEl.dispatchEvent(new Event('change', { bubbles: true }));
  } else {
    inputEl.textContent = text;
    inputEl.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        inputType: 'insertText',
        data: text,
      }),
    );
  }

  await Promise.resolve();

  const waitTimeoutMs = opts.sendWaitTimeoutMs ?? DEFAULT_SEND_WAIT_TIMEOUT_MS;
  const pollIntervalMs = opts.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const sendBtn = await waitForEnabledSendButton(doc, waitTimeoutMs, pollIntervalMs);

  if (sendBtn) {
    sendBtn.click();
    await Promise.resolve();

    const after = readDomSnapshot(doc, opts.getHref(), opts.documentId);
    return {
      ok: true,
      submittedAtMs: Date.now(),
      userMessageKey: after.userMessageKey,
      assistantBaselineKey: before.assistantMessageKey,
      assistantBaselineCount: before.assistantTurnCount,
    };
  }

  // Fallback: dispatch Enter key on the composer input for UI variants without a matching send button.
  inputEl.focus();
  const enterInit: KeyboardEventInit = {
    key: 'Enter',
    code: 'Enter',
    keyCode: 13,
    which: 13,
    bubbles: true,
    cancelable: true,
  };
  inputEl.dispatchEvent(new KeyboardEvent('keydown', enterInit));
  inputEl.dispatchEvent(new KeyboardEvent('keypress', enterInit));
  inputEl.dispatchEvent(new KeyboardEvent('keyup', enterInit));

  const fallbackDeadline = Date.now() + ENTER_FALLBACK_WAIT_MS;
  while (Date.now() < fallbackDeadline) {
    await delay(pollIntervalMs);
    const check = readDomSnapshot(doc, opts.getHref(), opts.documentId);
    if (
      check.draft.length === 0 ||
      check.generating ||
      check.userMessageKey !== before.userMessageKey
    ) {
      return {
        ok: true,
        submittedAtMs: Date.now(),
        userMessageKey: check.userMessageKey,
        assistantBaselineKey: before.assistantMessageKey,
        assistantBaselineCount: before.assistantTurnCount,
      };
    }
  }

  return {
    ok: false,
    submittedAtMs: Date.now(),
    userMessageKey: before.userMessageKey,
    assistantBaselineKey: before.assistantMessageKey,
    assistantBaselineCount: before.assistantTurnCount,
    error: {
      code: 'INVALID_PROTOCOL',
      message: 'Send button unavailable or disabled after populating prompt',
    },
  };
}
