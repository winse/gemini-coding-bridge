import { readDomSnapshot } from './reader';
import { GEMINI_SELECTORS, queryFirstVisible } from './selectors';
import { ConversationBinding, SendReceipt } from './types';

export interface SendOptions {
  documentId: string;
  getHref: () => string;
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

  const sendBtn = queryFirstVisible<HTMLButtonElement>(doc, GEMINI_SELECTORS.sendButtons);
  if (!sendBtn || sendBtn.disabled || sendBtn.getAttribute('aria-disabled') === 'true') {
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
