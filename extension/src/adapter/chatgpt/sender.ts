import { runWithTemporaryHostFocus } from '../../inpage/focus-guard';
import { attachTextFileToPageComposer, removeNewlyAttachedTextChip } from '../common/attachment-sender';
import { isButtonInteractable, isInsideGcbUi, isInsideHostModalDialog } from '../common/dom';
import { isSamePayloadText, userTurnMatchesPayload } from '../common/payload';
import {
  ConversationBinding,
  ConversationSnapshot,
  SendMessageOptions,
  SendReceipt,
} from '../common/types';
import {
  findChatGptComposer,
  getActiveChatGptPageRoot,
  readChatGptComposerDraft,
  readChatGptSnapshot,
} from './reader';
import {
  CHATGPT_SELECTORS,
  isInsideChatGptTurn,
  isVoiceOrNonSendChatGptButton,
} from './selectors';

export function findInteractableChatGptSendButton(doc: Document): HTMLButtonElement | null {
  const activeRoot = getActiveChatGptPageRoot(doc);
  for (const sel of CHATGPT_SELECTORS.sendButtons) {
    const matches = activeRoot.querySelectorAll<HTMLButtonElement>(sel);
    for (const btn of matches) {
      if (
        isInsideGcbUi(btn) ||
        isInsideHostModalDialog(btn) ||
        isInsideChatGptTurn(btn) ||
        btn.closest('[data-app-shell-active-page="false"]')
      ) {
        continue;
      }
      if (isVoiceOrNonSendChatGptButton(btn)) {
        continue;
      }
      if (isButtonInteractable(btn)) {
        return btn;
      }
    }
  }
  const composerForm = findChatGptComposer(doc)?.closest('form');
  if (composerForm) {
    for (const btn of Array.from(
      composerForm.querySelectorAll<HTMLButtonElement>('button[type="submit"]'),
    )) {
      if (isInsideGcbUi(btn) || isInsideHostModalDialog(btn) || isInsideChatGptTurn(btn)) {
        continue;
      }
      if (isVoiceOrNonSendChatGptButton(btn)) continue;
      if (isButtonInteractable(btn)) {
        return btn;
      }
    }
  }
  return null;
}

export interface ChatGptSendOptions extends SendMessageOptions {
  documentId: string;
  getHref: () => string;
}

export interface ChatGptSendOutcome {
  receipt: SendReceipt;
  baseline?: ConversationSnapshot;
}

function selectAllContentEditable(doc: Document, input: HTMLElement): void {
  const sel = doc.getSelection?.();
  if (!sel) return;
  const range = doc.createRange();
  range.selectNodeContents(input);
  sel.removeAllRanges();
  sel.addRange(range);
}

function tryProseMirrorClipboardPaste(doc: Document, input: HTMLElement, text: string): boolean {
  const win = doc.defaultView;
  try {
    const DTCtor =
      (win as (Window & { DataTransfer?: typeof DataTransfer }) | null)?.DataTransfer ??
      (typeof DataTransfer === 'function' ? DataTransfer : null);
    let dt: DataTransfer | { getData: (type: string) => string; types: string[] };
    if (DTCtor) {
      const realDt = new DTCtor();
      realDt.setData('text/plain', text);
      dt = realDt;
    } else {
      dt = {
        getData: (type: string) => (type === 'text/plain' || type === 'text' ? text : ''),
        types: ['text/plain'],
      };
    }
    const EventCtor =
      (win as (Window & { ClipboardEvent?: typeof ClipboardEvent }) | null)?.ClipboardEvent ??
      (typeof ClipboardEvent === 'function' ? ClipboardEvent : Event);
    const pasteEvent = new EventCtor('paste', {
      bubbles: true,
      cancelable: true,
    });
    try {
      Object.defineProperty(pasteEvent, 'clipboardData', {
        value: dt,
        configurable: true,
      });
    } catch {
      // Ignore if native ClipboardEvent already bound clipboardData
    }
    selectAllContentEditable(doc, input);
    input.dispatchEvent(pasteEvent);
    return pasteEvent.defaultPrevented && isSamePayloadText(readChatGptComposerDraft(input), text);
  } catch {
    return false;
  }
}

function tryExecCommandInsert(doc: Document, input: HTMLElement, text: string): boolean {
  if (typeof doc.execCommand !== 'function') return false;
  try {
    selectAllContentEditable(doc, input);
    doc.execCommand('insertText', false, text);
    return isSamePayloadText(readChatGptComposerDraft(input), text);
  } catch {
    return false;
  }
}

function writeParagraphNodesFallback(doc: Document, input: HTMLElement, text: string): void {
  while (input.firstChild) {
    input.removeChild(input.firstChild);
  }
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  for (const line of lines) {
    const p = doc.createElement('p');
    if (line.length > 0) {
      p.textContent = line;
    } else {
      p.appendChild(doc.createElement('br'));
    }
    input.appendChild(p);
  }
  input.dispatchEvent(
    new InputEvent('input', {
      bubbles: true,
      inputType: 'insertFromPaste',
      data: text,
    }),
  );
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

/**
 * Populates ChatGPT's ProseMirror `#prompt-textarea` (or fallback `<textarea>`) cleanly
 * using a 3-tier Trusted-Types-safe pipeline:
 * 1. Synthetic `ClipboardEvent('paste')` with `text/plain` (native ProseMirror transaction)
 * 2. `document.execCommand('insertText')`
 * 3. Block `<p>` node construction + `InputEvent('insertFromPaste')` (zero `innerHTML`)
 */
export function writeChatGptInput(input: HTMLElement, text: string): void {
  const doc = input.ownerDocument;
  runWithTemporaryHostFocus(doc, () => {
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

    if (tryProseMirrorClipboardPaste(doc, input, text)) {
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    if (tryExecCommandInsert(doc, input, text)) {
      input.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    writeParagraphNodesFallback(doc, input, text);
  });
}

export async function sendMessageToChatGpt(
  doc: Document,
  text: string,
  expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
  options: ChatGptSendOptions,
): Promise<ChatGptSendOutcome> {
  const preSnap = readChatGptSnapshot(doc, options.getHref(), options.documentId);

  if (preSnap.documentId !== expected.documentId) {
    return {
      receipt: {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: preSnap.userMessageKey,
        assistantBaselineKey: preSnap.assistantMessageKey,
        assistantBaselineCount: preSnap.assistantTurnCount,
        error: {
          code: 'SESSION_MISMATCH',
          message: 'ChatGPT page reloaded (documentId changed); refusing blind injection',
        },
      },
    };
  }

  if (preSnap.conversationKey !== expected.conversationKey) {
    return {
      receipt: {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: preSnap.userMessageKey,
        assistantBaselineKey: preSnap.assistantMessageKey,
        assistantBaselineCount: preSnap.assistantTurnCount,
        error: {
          code: 'SESSION_MISMATCH',
          message: `Bound ChatGPT route '${expected.conversationKey}' != current '${preSnap.conversationKey}'`,
        },
      },
    };
  }

  if (preSnap.generating) {
    return {
      receipt: {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: preSnap.userMessageKey,
        assistantBaselineKey: preSnap.assistantMessageKey,
        assistantBaselineCount: preSnap.assistantTurnCount,
        error: {
          code: 'INVALID_PROTOCOL',
          message: 'ChatGPT is currently generating; wait or stop before sending',
        },
      },
    };
  }

  const alreadyPopulated = preSnap.draft.length > 0 && isSamePayloadText(preSnap.draft, text);
  if (preSnap.draft.length > 0 && !alreadyPopulated && !options.replaceDraft) {
    return {
      receipt: {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: preSnap.userMessageKey,
        assistantBaselineKey: preSnap.assistantMessageKey,
        assistantBaselineCount: preSnap.assistantTurnCount,
        error: {
          code: 'USER_REJECTED',
          message: 'ChatGPT 输入框存在未发送草稿，已停止自动填入以保护你的输入',
        },
      },
    };
  }

  const composer = findChatGptComposer(doc);
  if (!composer) {
    return {
      receipt: {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: preSnap.userMessageKey,
        assistantBaselineKey: preSnap.assistantMessageKey,
        assistantBaselineCount: preSnap.assistantTurnCount,
        error: {
          code: 'PLATFORM_BLOCKED',
          message: '未定位到 ChatGPT 输入框（请确认已登录并位于对话页面）',
        },
      },
    };
  }

  if (options.attachment) {
    const att = options.attachment;
    const attachRes = await attachTextFileToPageComposer(doc, 'chatgpt', att, {
      settleTimeoutMs: options.attachmentSettleTimeoutMs,
      preserveFocus: true,
    });
    if (!attachRes.ok) {
      const fallback = await sendMessageToChatGpt(doc, att.fallbackFullText, expected, {
        ...options,
        attachment: undefined,
      });
      return {
        ...fallback,
        receipt: { ...fallback.receipt, attachmentFallbackUsed: true },
      };
    }
    const stubOutcome = await sendMessageToChatGpt(doc, text, expected, {
      ...options,
      attachment: undefined,
    });
    if (stubOutcome.receipt.ok) {
      return {
        ...stubOutcome,
        receipt: { ...stubOutcome.receipt, attachmentUsed: true },
      };
    }
    await removeNewlyAttachedTextChip(doc, att.filename, attachRes.baselineChipCount);
    const fallback = await sendMessageToChatGpt(doc, att.fallbackFullText, expected, {
      ...options,
      attachment: undefined,
      replaceDraft: true,
    });
    return {
      ...fallback,
      receipt: { ...fallback.receipt, attachmentFallbackUsed: true },
    };
  }

  if (!alreadyPopulated) {
    writeChatGptInput(composer, text);
  } else {
    runWithTemporaryHostFocus(doc, () => {
      composer.focus();
      composer.dispatchEvent(new Event('input', { bubbles: true }));
      composer.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }
  await Promise.resolve();

  const isSubmitted = (snap: ConversationSnapshot, baseline: ConversationSnapshot): boolean => {
    if (snap.documentId !== baseline.documentId) return false;
    if (baseline.conversationKey === 'conv:new' && snap.conversationKey !== 'conv:new') return true;
    if (baseline.route === '/' && /\/c\/local(?:-[A-Za-z0-9_]+)?(?:%3A|:)/i.test(snap.route)) {
      return true;
    }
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
  const startedAt = Date.now();
  const deadline = startedAt + 4000;
  let clickAttempts = 0;
  let inputNudges = 0;
  let confirmedSnap: ConversationSnapshot | null = null;

  while (Date.now() < deadline && clickAttempts < 3) {
    const activeComposer = composer.isConnected ? composer : findChatGptComposer(doc);
    if (!activeComposer) break;
    const sendBtn = findInteractableChatGptSendButton(doc);
    if (sendBtn) {
      const curBefore = readChatGptSnapshot(doc, options.getHref(), options.documentId);
      if (!curBefore.generating && curBefore.assistantTurnCount > baseline.assistantTurnCount) {
        baseline = curBefore;
      }
      if (clickAttempts > 0) {
        runWithTemporaryHostFocus(doc, () => {
          activeComposer.focus();
          activeComposer.dispatchEvent(new Event('input', { bubbles: true }));
        });
        await new Promise((r) => setTimeout(r, 40));
      }
      sendBtn.click();
      clickAttempts += 1;
      await Promise.resolve();

      const immediate = readChatGptSnapshot(doc, options.getHref(), options.documentId);
      if (isSubmitted(immediate, baseline)) {
        confirmedSnap = immediate;
        break;
      }

      const confirmStart = Date.now();
      const confirmEnd = Math.min(deadline, confirmStart + 650);
      while (Date.now() < confirmEnd) {
        const stepMs = Date.now() - confirmStart < 120 ? 15 : 50;
        await new Promise((r) =>
          setTimeout(r, Math.min(stepMs, Math.max(1, confirmEnd - Date.now()))),
        );
        const check = readChatGptSnapshot(doc, options.getHref(), options.documentId);
        if (isSubmitted(check, baseline)) {
          confirmedSnap = check;
          break;
        }
      }
      if (confirmedSnap) break;
    } else {
      const elapsed = Date.now() - startedAt;
      if (inputNudges < 2 && elapsed >= (inputNudges + 1) * 450) {
        inputNudges += 1;
        writeChatGptInput(activeComposer, text);
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  if (!confirmedSnap) {
    // Fallback: ChatGPT ProseMirror submits on plain Enter (without Shift)
    const activeComposer = composer.isConnected ? composer : findChatGptComposer(doc);
    if (activeComposer) {
      runWithTemporaryHostFocus(doc, () => {
        activeComposer.focus();
        activeComposer.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Enter',
            code: 'Enter',
            shiftKey: false,
            ctrlKey: false,
            metaKey: false,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      const fallbackEnd = Date.now() + 300;
      while (Date.now() < fallbackEnd) {
        await new Promise((r) => setTimeout(r, 50));
        const check = readChatGptSnapshot(doc, options.getHref(), options.documentId);
        if (isSubmitted(check, baseline)) {
          confirmedSnap = check;
          break;
        }
      }
    }
  }

  if (!confirmedSnap) {
    const latest = readChatGptSnapshot(doc, options.getHref(), options.documentId);
    return {
      receipt: {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: latest.userMessageKey,
        assistantBaselineKey: baseline.assistantMessageKey,
        assistantBaselineCount: baseline.assistantTurnCount,
        error: {
          code: 'SEND_NOT_CONFIRMED',
          message:
            clickAttempts > 0
              ? '消息已填入 ChatGPT 输入框并触发发送，但未能确认发送生效；请点击重试或在左侧页面手动点击发送'
              : 'ChatGPT 发送按钮不可用或仍处于禁用状态（已自动避开语音按钮），未能发送消息',
        },
      },
    };
  }

  return {
    receipt: {
      ok: true,
      submittedAtMs: Date.now(),
      userMessageKey: confirmedSnap.userMessageKey,
      assistantBaselineKey: baseline.assistantMessageKey,
      assistantBaselineCount: baseline.assistantTurnCount,
    },
    baseline,
  };
}
