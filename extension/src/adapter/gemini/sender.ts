import { runWithTemporaryHostFocus } from '../../inpage/focus-guard';
import {
  isButtonInteractable,
  isElementVisible,
  isInsideHostModalDialog,
  queryFirstVisible,
} from '../common/dom';
import {
  clearComposer,
  isSamePayloadText,
  normalizeComparablePayload,
  nudgeComposerInput,
  populateComposer,
  readComposerInputText,
  userTurnMatchesPayload,
} from '../common/payload';
import {
  attachTextFileToPageComposer,
  countAttachmentPreviewChips,
  isAttachmentUploadBusy,
  removeNewlyAttachedTextChip,
} from '../common/attachment-sender';
import { countImagePreviews, isImageUploadBusy } from '../common/image-uploader';
import { ConversationBinding, ConversationSnapshot, SendReceipt, TextAttachmentPayload } from '../common/types';
import { readDomSnapshot } from './reader';
import { GEMINI_SELECTORS } from './selectors';

export interface SendOptions {
  documentId: string;
  getHref: () => string;
  composerWaitTimeoutMs?: number;
  sendWaitTimeoutMs?: number;
  clickConfirmTimeoutMs?: number;
  pollIntervalMs?: number;
  /** When true, overwrite an existing text draft in the composer instead of rejecting with USER_REJECTED. */
  replaceDraft?: boolean;
  /** V7 P1: Optional `.txt` attachment payload for large tool results. */
  attachment?: TextAttachmentPayload;
  /** Optional settle timeout override for `.txt` attachment uploads. */
  attachmentSettleTimeoutMs?: number;
}

const DEFAULT_COMPOSER_WAIT_TIMEOUT_MS = 3000;
const DEFAULT_SEND_WAIT_TIMEOUT_MS = 4500;
const DEFAULT_CLICK_CONFIRM_TIMEOUT_MS = 700;
const DEFAULT_POLL_INTERVAL_MS = 50;
const ENTER_FALLBACK_WAIT_MS = 500;
const MAX_CLICK_ATTEMPTS = 3;
const MAX_REPOPULATE_ATTEMPTS = 2;
const MAX_PRE_CLICK_DRAFT_REPAIRS = 1;

const COMPOSER_SCOPE_SELECTOR =
  'input-area-v2, input-container, .input-area-container, .text-input-field, chat-input, .gemini-composer, form, footer';

const PRIMARY_SEND_BUTTON_SELECTORS = [
  'button.send-button:not(.stop)',
  'button[data-test-id="send-button"]',
  'button[data-testid="send-button"]',
  '[data-gcb-role="send-button"]',
] as const;

const DISALLOWED_ANCESTOR_SELECTOR =
  'model-response, [data-message-author-role="model"], user-query, [data-message-author-role="user"], nav, bard-sidenav';

const NON_SEND_LABEL_RE =
  /\b(?:stop|cancel|feedback|report|share|microphone|voice|dictate|audio|attach|upload|record)\b|停止|取消|反馈|反饋|意見|意见|举报|舉報|分享|麦克风|麥克風|语音|語音|录音|錄音/i;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isSendButtonCandidate(el: HTMLButtonElement): boolean {
  if (el.getAttribute('data-gcb-role') === 'send-button') {
    return true;
  }
  if (
    el.classList.contains('stop') ||
    el.getAttribute('data-test-id') === 'stop-button' ||
    el.getAttribute('data-testid') === 'stop-button'
  ) {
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

function dispatchSendButtonClick(doc: Document, btn: HTMLButtonElement, attempt: number): void {
  if (attempt > 0) {
    runWithTemporaryHostFocus(doc, () => {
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
      btn.click();
    });
    return;
  }
  btn.click();
}

function isSubmissionConfirmed(
  check: ConversationSnapshot,
  baseline: ConversationSnapshot,
  targetText: string,
  emptyDraftSignalsSubmit = true,
): boolean {
  if (check.documentId !== baseline.documentId) {
    return false;
  }
  // An empty composer only proves submission if our payload was actually observed in it first;
  // otherwise a write that silently never landed (focus lost, editor re-mounted, input swallowed)
  // would be misreported as "sent" while nothing appears on the page.
  if (emptyDraftSignalsSubmit && check.composerReady !== false && check.draft.length === 0) {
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

  let inputEl = queryFirstVisible<HTMLElement>(
    doc,
    GEMINI_SELECTORS.composerInputs,
    (el) => !isInsideHostModalDialog(el),
  );
  if (!inputEl && composerWaitTimeoutMs > 0) {
    const composerDeadline = Date.now() + composerWaitTimeoutMs;
    while (!inputEl && Date.now() < composerDeadline) {
      await delay(Math.min(pollIntervalMs, Math.max(1, composerDeadline - Date.now())));
      const probe = readDomSnapshot(doc, opts.getHref(), opts.documentId);
      const guard = validatePreconditions(probe, expected);
      if (guard) return guard;
      inputEl = queryFirstVisible<HTMLElement>(
        doc,
        GEMINI_SELECTORS.composerInputs,
        (el) => !isInsideHostModalDialog(el),
      );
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

  const alreadyPopulated = before.draft.length > 0 && isSamePayloadText(before.draft, text);
  // `replaceDraft` is set when the user explicitly confirms sending (clearing any existing input),
  // performs edit-and-rerun, or when the full-screen workbench occludes the page; otherwise a foreign
  // user draft is still protected.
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

  if (opts.attachment) {
    const att = opts.attachment;
    const attachRes = await attachTextFileToPageComposer(doc, 'gemini', att, {
      settleTimeoutMs: opts.attachmentSettleTimeoutMs,
      preserveFocus: true,
    });
    if (!attachRes.ok) {
      const fallbackReceipt = await sendMessageToGemini(doc, att.fallbackFullText, expected, {
        ...opts,
        attachment: undefined,
      });
      return { ...fallbackReceipt, attachmentFallbackUsed: true };
    }
    const stubReceipt = await sendMessageToGemini(doc, text, expected, {
      ...opts,
      attachment: undefined,
    });
    if (stubReceipt.ok) {
      return { ...stubReceipt, attachmentUsed: true };
    }
    await removeNewlyAttachedTextChip(doc, att.filename, attachRes.baselineChipCount);
    const fallbackReceipt = await sendMessageToGemini(doc, att.fallbackFullText, expected, {
      ...opts,
      attachment: undefined,
      replaceDraft: true,
    });
    return { ...fallbackReceipt, attachmentFallbackUsed: true };
  }

  const shouldReplaceExistingDraft = Boolean(before.draft.length > 0 && opts.replaceDraft);
  const hadAttachmentsBeforeWrite =
    countImagePreviews(doc) > 0 || countAttachmentPreviewChips(doc) > 0;

  if (shouldReplaceExistingDraft) {
    // Explicitly clear existing composer text first and yield a microtask so Quill's
    // MutationObserver + Angular ControlValueAccessor flush the empty state cleanly
    // before populating the new payload.
    clearComposer(doc, inputEl);
    await Promise.resolve();
    const refreshedInput =
      inputEl.isConnected && isElementVisible(inputEl)
        ? inputEl
        : queryFirstVisible<HTMLElement>(
            doc,
            GEMINI_SELECTORS.composerInputs,
            (el) => !isInsideHostModalDialog(el),
          );
    if (refreshedInput) {
      inputEl = refreshedInput;
    }
    populateComposer(doc, inputEl, text);
  } else if (!alreadyPopulated) {
    populateComposer(doc, inputEl, text);
  } else {
    const targetInput = inputEl;
    runWithTemporaryHostFocus(doc, () => {
      targetInput.focus();
    });
  }

  // Quill can turn a spaced triple hyphen into an em dash during the input event.
  // Accept that exact synchronous conversion only. A later replacement is a new draft.
  const initialDraft = readComposerInputText(inputEl);
  const normalizedDash = text.replace(/(\s)---(?=\s)/g, '$1—');
  const editorDraft =
    normalizedDash !== text && isSamePayloadText(initialDraft, normalizedDash)
      ? normalizedDash
      : text;
  const matchesDraft = (draft: string): boolean =>
    isSamePayloadText(draft, text) || isSamePayloadText(draft, editorDraft);
  await Promise.resolve();

  // When an existing draft was replaced or an image/file attachment already pre-enabled Gemini's
  // Send button before text was written, wait for Quill's MutationObserver + Angular
  // ControlValueAccessor + upload state to settle before clicking so Gemini never submits stale
  // or attachment-only content.
  if (
    (shouldReplaceExistingDraft || !alreadyPopulated) &&
    (shouldReplaceExistingDraft || hadAttachmentsBeforeWrite)
  ) {
    const settleStart = Date.now();
    const minSettleMs = 150;
    const maxSettleMs = Math.min(500, Math.max(minSettleMs, sendWaitTimeoutMs));
    while (Date.now() - settleStart < maxSettleMs) {
      const active =
        inputEl.isConnected && isElementVisible(inputEl)
          ? inputEl
          : queryFirstVisible<HTMLElement>(
              doc,
              GEMINI_SELECTORS.composerInputs,
              (el) => !isInsideHostModalDialog(el),
            );
      const stillBlank = Boolean(active?.classList.contains('ql-blank'));
      const uploadBusy = isAttachmentUploadBusy(doc) || isImageUploadBusy(doc);
      if (Date.now() - settleStart >= minSettleMs && !stillBlank && !uploadBusy) {
        break;
      }
      await delay(30);
    }
  }

  let baseline = before;
  let clickAttempts = 0;
  let repopulateAttempts = 0;
  let preClickDraftRepairs = 0;
  let nudgedForDisabledButton = false;
  let sawOwnDraft = alreadyPopulated;
  const noteDraftObserved = (draft: string): void => {
    if (sawOwnDraft || draft.length === 0) return;
    if (
      isSamePayloadText(draft, text) ||
      before.draft.length === 0 ||
      !isSamePayloadText(draft, before.draft)
    ) {
      sawOwnDraft = true;
    }
  };
  noteDraftObserved(readComposerInputText(inputEl));
  const confirmed = (check: ConversationSnapshot): boolean =>
    isSubmissionConfirmed(check, baseline, editorDraft, sawOwnDraft);
  const startedLoopAt = Date.now();
  const deadline = startedLoopAt + sendWaitTimeoutMs;

  const buildSuccess = (confirmed: ConversationSnapshot): SendReceipt => ({
    ok: true,
    submittedAtMs: Date.now(),
    userMessageKey: confirmed.userMessageKey,
    assistantBaselineKey: baseline.assistantMessageKey,
    assistantBaselineCount: baseline.assistantTurnCount,
  });

  const draftChanged = (draft: string): boolean =>
    draft.length > 0 &&
    !matchesDraft(draft) &&
    !(clickAttempts === 0 && opts.replaceDraft && isSamePayloadText(draft, before.draft));
  const rejectDraftChange = (): SendReceipt => ({
    ok: false,
    submittedAtMs: Date.now(),
    userMessageKey: before.userMessageKey,
    assistantBaselineKey: before.assistantMessageKey,
    assistantBaselineCount: before.assistantTurnCount,
    error: { code: 'USER_REJECTED', message: 'The draft changed while waiting to send' },
  });

  const pollUntilConfirmed = async (
    maxWaitMs: number,
  ): Promise<{ confirmed?: ConversationSnapshot; aborted?: SendReceipt }> => {
    const immediate = readDomSnapshot(doc, opts.getHref(), opts.documentId);
    const immGuard = validatePreconditions(immediate, expected);
    if (immGuard) return { aborted: immGuard };
    if (confirmed(immediate)) {
      return { confirmed: immediate };
    }

    const pollStartedAt = Date.now();
    const waitEnd = pollStartedAt + Math.max(0, maxWaitMs);
    const fastIntervalMs = Math.min(15, pollIntervalMs);
    while (Date.now() < waitEnd) {
      const elapsed = Date.now() - pollStartedAt;
      const stepMs = elapsed < 120 ? fastIntervalMs : pollIntervalMs;
      await delay(Math.min(stepMs, Math.max(1, waitEnd - Date.now())));
      const check = readDomSnapshot(doc, opts.getHref(), opts.documentId);
      const guard = validatePreconditions(check, expected);
      if (guard) return { aborted: guard };
      if (confirmed(check)) {
        return { confirmed: check };
      }
    }
    return {};
  };

  while (clickAttempts < MAX_CLICK_ATTEMPTS) {
    const cur = readDomSnapshot(doc, opts.getHref(), opts.documentId);
    const guard = validatePreconditions(cur, expected);
    if (guard) return guard;

    if (clickAttempts > 0 && confirmed(cur)) {
      return buildSuccess(cur);
    }
    if (draftChanged(cur.draft)) return rejectDraftChange();
    if (clickAttempts > 0 && Date.now() >= deadline) break;

    if (!cur.generating && cur.assistantTurnCount > baseline.assistantTurnCount) {
      baseline = cur;
    }

    const activeInput: HTMLElement | null =
      inputEl.isConnected && isElementVisible(inputEl)
        ? inputEl
        : queryFirstVisible<HTMLElement>(
            doc,
            GEMINI_SELECTORS.composerInputs,
            (el) => !isInsideHostModalDialog(el),
          );
    if (activeInput) {
      inputEl = activeInput;
    }

    if (
      clickAttempts === 0 &&
      activeInput &&
      cur.composerReady !== false &&
      (cur.draft.length === 0 || !matchesDraft(cur.draft)) &&
      repopulateAttempts < MAX_REPOPULATE_ATTEMPTS
    ) {
      repopulateAttempts += 1;
      populateComposer(doc, activeInput, text);
      await Promise.resolve();
      noteDraftObserved(readComposerInputText(activeInput));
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
        if (confirmed(postNudge)) {
          return buildSuccess(postNudge);
        }
        if (draftChanged(postNudge.draft)) return rejectDraftChange();
        if (Date.now() >= deadline) break;
        if (!postNudge.generating && postNudge.assistantTurnCount > baseline.assistantTurnCount) {
          baseline = postNudge;
        }
        sendBtn = findEnabledSendButton(doc, activeInput);
      }

      if (sendBtn) {
        if (activeInput) {
          const liveDraft = readComposerInputText(activeInput);
          if (draftChanged(liveDraft)) return rejectDraftChange();
          noteDraftObserved(liveDraft);
          if (
            liveDraft.length > 0 &&
            !matchesDraft(liveDraft) &&
            preClickDraftRepairs < MAX_PRE_CLICK_DRAFT_REPAIRS
          ) {
            preClickDraftRepairs += 1;
            populateComposer(doc, activeInput, text);
            await Promise.resolve();
            const repairedDraft = readComposerInputText(activeInput);
            if (draftChanged(repairedDraft)) return rejectDraftChange();
            if (
              repairedDraft.length > 0 &&
              !isSamePayloadText(repairedDraft, text) &&
              before.draft.length > 0 &&
              isSamePayloadText(repairedDraft, before.draft)
            ) {
              if (Date.now() >= deadline) break;
              await delay(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
              continue;
            }
          }
        }
        dispatchSendButtonClick(doc, sendBtn, clickAttempts);
        clickAttempts += 1;
        await Promise.resolve();

        const remaining = Math.max(0, deadline - Date.now());
        const confirmWindow = Math.min(clickConfirmTimeoutMs, remaining);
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

  // A late click acknowledgement may still arrive. Never submit a second time via Enter.
  if (clickAttempts > 0) {
    const late = await pollUntilConfirmed(Math.min(ENTER_FALLBACK_WAIT_MS, deadline - Date.now()));
    if (late.aborted) return late.aborted;
    if (late.confirmed) return buildSuccess(late.confirmed);
  }

  const fallbackInput =
    inputEl.isConnected && isElementVisible(inputEl)
      ? inputEl
      : queryFirstVisible<HTMLElement>(
          doc,
          GEMINI_SELECTORS.composerInputs,
          (el) => !isInsideHostModalDialog(el),
        );
  if (fallbackInput && clickAttempts === 0) {
    const preFallback = readDomSnapshot(doc, opts.getHref(), opts.documentId);
    const preGuard = validatePreconditions(preFallback, expected);
    if (preGuard) return preGuard;
    if (!preFallback.generating && preFallback.assistantTurnCount > baseline.assistantTurnCount) {
      baseline = preFallback;
    }

    const fallbackDraft = readComposerInputText(fallbackInput);
    if (!matchesDraft(fallbackDraft)) return rejectDraftChange();
    noteDraftObserved(fallbackDraft);

    runWithTemporaryHostFocus(doc, () => {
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
    });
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
