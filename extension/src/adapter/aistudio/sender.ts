import { runWithTemporaryHostFocus } from '../../inpage/focus-guard';
import { isButtonInteractable } from '../common/dom';
import { clearComposer, isSamePayloadText, userTurnMatchesPayload } from '../common/payload';
import {
  attachTextFileToPageComposer,
  countAttachmentPreviewChips,
  isAttachmentUploadBusy,
  removeNewlyAttachedTextChip,
} from '../common/attachment-sender';
import { countImagePreviews, isImageUploadBusy } from '../common/image-uploader';
import { ConversationBinding, ConversationSnapshot, SendMessageOptions, SendReceipt } from '../common/types';
import {
  buttonLooksLikeAIStudioStop,
  findAIStudioComposer,
  readAIStudioSnapshot,
} from './reader';
import { AISTUDIO_SELECTORS, isInsideMonacoEditor } from './selectors';

function findInteractableAIStudioRunButton(doc: Document): HTMLButtonElement | null {
  for (const sel of AISTUDIO_SELECTORS.runButtons) {
    const matches = doc.querySelectorAll<HTMLButtonElement>(sel);
    for (const btn of matches) {
      if (isInsideMonacoEditor(btn)) continue;
      if (isButtonInteractable(btn) && !buttonLooksLikeAIStudioStop(btn)) {
        return btn;
      }
    }
  }
  return null;
}

export interface AIStudioSendOptions extends SendMessageOptions {
  documentId: string;
  getHref: () => string;
}

export interface AIStudioSendOutcome {
  receipt: SendReceipt;
  baseline?: ConversationSnapshot;
}

export function writeAIStudioInput(input: HTMLElement, text: string): void {
  runWithTemporaryHostFocus(input.ownerDocument, () => {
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
  });
}

export async function sendMessageToAIStudio(
  doc: Document,
  text: string,
  expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
  options: AIStudioSendOptions,
): Promise<AIStudioSendOutcome> {
  const preSnap = readAIStudioSnapshot(doc, options.getHref(), options.documentId);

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
          message: 'AI Studio page reloaded (documentId changed); refusing blind injection',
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
          message: `Bound AI Studio route '${expected.conversationKey}' != current '${preSnap.conversationKey}'`,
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
          message: 'AI Studio is currently generating; wait or stop before sending',
        },
      },
    };
  }

  const alreadyPopulated = preSnap.draft.length > 0 && isSamePayloadText(preSnap.draft, text);
  // `replaceDraft` is set when the user explicitly confirms sending or when the full-screen workbench occludes the page.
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
          message: 'AI Studio 输入框存在未发送草稿，已停止自动填入以保护你的输入',
        },
      },
    };
  }

  const composer = findAIStudioComposer(doc);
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
          message: '未定位到 Google AI Studio 输入框（已自动排除 Monaco 代码编辑器区域）',
        },
      },
    };
  }

  if (options.attachment) {
    const att = options.attachment;
    const attachRes = await attachTextFileToPageComposer(doc, 'aistudio', att, {
      settleTimeoutMs: options.attachmentSettleTimeoutMs,
      preserveFocus: true,
    });
    if (!attachRes.ok) {
      const fallback = await sendMessageToAIStudio(doc, att.fallbackFullText, expected, {
        ...options,
        attachment: undefined,
      });
      return {
        ...fallback,
        receipt: { ...fallback.receipt, attachmentFallbackUsed: true },
      };
    }
    const stubOutcome = await sendMessageToAIStudio(doc, text, expected, {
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
    const fallback = await sendMessageToAIStudio(doc, att.fallbackFullText, expected, {
      ...options,
      attachment: undefined,
      replaceDraft: true,
    });
    return {
      ...fallback,
      receipt: { ...fallback.receipt, attachmentFallbackUsed: true },
    };
  }

  const shouldReplaceExistingDraft = Boolean(preSnap.draft.length > 0 && options.replaceDraft);
  const hadInteractableRunBeforeWrite = Boolean(findInteractableAIStudioRunButton(doc));
  const hadAttachmentsBeforeWrite =
    countImagePreviews(doc) > 0 || countAttachmentPreviewChips(doc) > 0;

  let activeComposer = composer;
  if (shouldReplaceExistingDraft) {
    clearComposer(doc, activeComposer);
    await Promise.resolve();
    if (!activeComposer.isConnected) {
      activeComposer = findAIStudioComposer(doc) ?? activeComposer;
    }
    writeAIStudioInput(activeComposer, text);
  } else if (!alreadyPopulated) {
    writeAIStudioInput(activeComposer, text);
  } else {
    runWithTemporaryHostFocus(doc, () => {
      activeComposer.focus();
      activeComposer.dispatchEvent(new Event('input', { bubbles: true }));
      activeComposer.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }
  await Promise.resolve();

  // When an existing draft was replaced or an image/file attachment already pre-enabled AI Studio's
  // Run button before text was written, wait briefly for Angular form sync and upload settle before clicking Run.
  if (
    (shouldReplaceExistingDraft || !alreadyPopulated) &&
    (shouldReplaceExistingDraft || hadInteractableRunBeforeWrite || hadAttachmentsBeforeWrite)
  ) {
    const settleStart = Date.now();
    const minSettleMs = 150;
    const maxSettleMs = 500;
    while (Date.now() - settleStart < maxSettleMs) {
      const uploadBusy = isAttachmentUploadBusy(doc) || isImageUploadBusy(doc);
      if (Date.now() - settleStart >= minSettleMs && !uploadBusy) {
        break;
      }
      await new Promise((r) => setTimeout(r, 30));
    }
  }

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
  const startedAt = Date.now();
  const deadline = startedAt + 4000;
  let clickAttempts = 0;
  let inputNudges = 0;
  let confirmedSnap: ConversationSnapshot | null = null;

  while (Date.now() < deadline && clickAttempts < 3) {
    const activeComposer = composer.isConnected ? composer : findAIStudioComposer(doc);
    if (!activeComposer) break;
    const runBtn = findInteractableAIStudioRunButton(doc);
    if (runBtn) {
      const curBefore = readAIStudioSnapshot(doc, options.getHref(), options.documentId);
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
      runBtn.click();
      clickAttempts += 1;
      await Promise.resolve();

      const immediate = readAIStudioSnapshot(doc, options.getHref(), options.documentId);
      if (isSubmitted(immediate, baseline)) {
        confirmedSnap = immediate;
        break;
      }

      const confirmStart = Date.now();
      const confirmEnd = Math.min(deadline, confirmStart + 650);
      while (Date.now() < confirmEnd) {
        const stepMs = Date.now() - confirmStart < 120 ? 15 : 50;
        await new Promise((r) => setTimeout(r, Math.min(stepMs, Math.max(1, confirmEnd - Date.now()))));
        const check = readAIStudioSnapshot(doc, options.getHref(), options.documentId);
        if (isSubmitted(check, baseline)) {
          confirmedSnap = check;
          break;
        }
      }
      if (confirmedSnap) break;
    } else {
      const elapsed = Date.now() - startedAt;
      if (clickAttempts === 0 && inputNudges < 2 && elapsed >= (inputNudges + 1) * 450) {
        inputNudges += 1;
        writeAIStudioInput(activeComposer, text);
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  if (!confirmedSnap) {
    // Fallback: AI Studio supports Ctrl+Enter (Win/Linux) and Cmd+Enter (macOS) submission
    const activeComposer = composer.isConnected ? composer : findAIStudioComposer(doc);
    if (activeComposer) {
      for (const mods of [
        { ctrlKey: true, metaKey: false },
        { ctrlKey: false, metaKey: true },
      ]) {
        runWithTemporaryHostFocus(doc, () => {
          activeComposer.focus();
          activeComposer.dispatchEvent(
            new KeyboardEvent('keydown', {
              key: 'Enter',
              code: 'Enter',
              ctrlKey: mods.ctrlKey,
              metaKey: mods.metaKey,
              bubbles: true,
              cancelable: true,
            }),
          );
        });
        const fallbackEnd = Date.now() + 260;
        while (Date.now() < fallbackEnd) {
          await new Promise((r) => setTimeout(r, 50));
          const check = readAIStudioSnapshot(doc, options.getHref(), options.documentId);
          if (isSubmitted(check, baseline)) {
            confirmedSnap = check;
            break;
          }
        }
        if (confirmedSnap) break;
      }
    }
  }

  if (!confirmedSnap) {
    const latest = readAIStudioSnapshot(doc, options.getHref(), options.documentId);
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
              ? '消息已填入 AI Studio 输入框并触发发送，但未能确认发送生效；请点击重试或在左侧页面手动点击 Run'
              : 'AI Studio Run 按钮不可用或仍处于禁用状态，未能发送消息',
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
