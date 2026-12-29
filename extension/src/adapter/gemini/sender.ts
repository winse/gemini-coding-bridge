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
} from '../common/attachment-sender';
import { countImagePreviews, isImageUploadBusy } from '../common/image-uploader';
import { ConversationBinding, ConversationSnapshot, SendReceipt, TextAttachmentPayload } from '../common/types';
import { HomePromptWriteResult, isGeminiHomeComposer, writeHomePrompt } from './home-composer';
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
  dedicatedWorker?: boolean;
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
const MAX_HOME_REPLACEMENT_REPLAYS = 2;
const HOME_DRAFT_STABLE_MS = 180;
const MIN_TRUNCATION_PREFIX_CHARS = 120;
const TRUNCATION_SETTLE_MS = 220;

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
    // Upload succeeded. A failed send may already be in flight. Keep the chip
    // and draft for reconciliation instead of making a second plain-text send.
    return stubReceipt;
  }

  let homeInput = isGeminiHomeComposer(inputEl) ? inputEl : null;
  const shouldReplaceExistingDraft = Boolean(
    before.draft.length > 0 && opts.replaceDraft && !(homeInput && alreadyPopulated),
  );
  const hadAttachmentsBeforeWrite =
    countImagePreviews(doc) > 0 || countAttachmentPreviewChips(doc) > 0;

  const rejectDraftChange = (writeFailed = false): SendReceipt => ({
    ok: false,
    submittedAtMs: Date.now(),
    userMessageKey: before.userMessageKey,
    assistantBaselineKey: before.assistantMessageKey,
    assistantBaselineCount: before.assistantTurnCount,
    error: writeFailed
      ? { code: 'SEND_NOT_DISPATCHED', message: 'Gemini 输入框未能稳定显示待发消息，本轮未发送。请检查网页草稿。' }
      : { code: 'USER_REJECTED', message: 'Gemini 输入框内容与待发消息不一致，已保留草稿，本轮未发送。' },
  });

  const writeHomeReplacement = (
    targetInput: HTMLElement,
  ): { status: HomePromptWriteResult; usedInsertText: boolean } => {
    // Gemini's redesigned home composer is controlled by the page framework.
    // Prefer its paste path after clearing, then fall back to one native insert
    // only when no paste handler accepts the synthetic clipboard event.
    let previousDraft = readComposerInputText(targetInput);
    let result = writeHomePrompt(doc, targetInput, previousDraft, text, 'paste');
    if (result === 'ignored') {
      previousDraft = readComposerInputText(targetInput);
      result = writeHomePrompt(doc, targetInput, previousDraft, text, 'insertText');
      return { status: result, usedInsertText: result === 'handled' };
    }
    return { status: result, usedInsertText: false };
  };

  let nativeInsertPending = false;
  let usedNativeInsertText = false;
  let triedInsertTextForTruncation = false;
  // Gemini's home composer may acknowledge a synthetic paste before its
  // controlled state is committed to the DOM. Give that commit one render
  // window before falling back to execCommand('insertText').
  let homePastePendingSince: number | null = null;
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
      if (homeInput && isGeminiHomeComposer(refreshedInput)) {
        homeInput = refreshedInput;
      }
    }
    if (homeInput) {
      const homeWrite = writeHomeReplacement(inputEl);
      if (homeWrite.status === 'changed' || homeWrite.status === 'unfocused') {
        return rejectDraftChange(true);
      }
      usedNativeInsertText = homeWrite.usedInsertText;
      const liveDraft = readComposerInputText(inputEl);
      nativeInsertPending =
        !usedNativeInsertText &&
        (homeWrite.status === 'ignored' || liveDraft === before.draft || liveDraft.length === 0);
      homePastePendingSince = nativeInsertPending ? Date.now() : null;
    } else {
      populateComposer(doc, inputEl, text);
    }
  } else if (homeInput && !alreadyPopulated) {
    const paste = writeHomePrompt(doc, homeInput, before.draft, text, 'paste');
    if (paste === 'changed') return rejectDraftChange();
    if (paste === 'unfocused') {
      // Focus transfer from the split workbench iframe can need a render tick;
      // defer to the loop fallback instead of misreporting an empty composer as USER_REJECTED.
      nativeInsertPending = true;
      homePastePendingSince = Date.now();
    } else {
      const liveDraft = readComposerInputText(homeInput);
      nativeInsertPending = paste === 'ignored' || liveDraft === before.draft;
      homePastePendingSince = nativeInsertPending ? Date.now() : null;
    }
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

  // Give an unclaimed paste a render window before considering native insertion.
  // Also allow the old draft and any attachment upload state to settle.
  if (
    nativeInsertPending || shouldReplaceExistingDraft || (!alreadyPopulated && hadAttachmentsBeforeWrite)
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
  let submissionPossible = false;
  let repopulateAttempts = 0;
  let preClickDraftRepairs = 0;
  let homeReplacementReplayAttempts = 0;
  let nudgedForDisabledButton = false;
  let homeDraftSince: number | null = null;
  let truncationObservedDraft = '';
  let truncationObservedSince: number | null = null;
  let forcedDomReplacement = false;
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

  const isComposerPrefixTruncation = (
    draft: string,
    allowMatchingBefore = false,
  ): boolean => {
    if (clickAttempts !== 0 || alreadyPopulated || !draft) return false;
    if (!allowMatchingBefore && before.draft.length > 0 && isSamePayloadText(draft, before.draft)) {
      return false;
    }
    const normDraft = normalizeComparablePayload(draft);
    if (normDraft.length < MIN_TRUNCATION_PREFIX_CHARS) return false;
    const normText = normalizeComparablePayload(text);
    if (normDraft.length < normText.length && normText.startsWith(normDraft)) {
      return true;
    }
    if (editorDraft !== text) {
      const normEditor = normalizeComparablePayload(editorDraft);
      if (normDraft.length < normEditor.length && normEditor.startsWith(normDraft)) {
        return true;
      }
    }
    return false;
  };

  const rejectComposerTruncated = (
    targetInput: HTMLElement | null,
    draft: string,
  ): SendReceipt => {
    const observedMaxChars = draft.length;
    if (targetInput && targetInput.isConnected && (before.draft.length === 0 || opts.replaceDraft)) {
      try {
        clearComposer(doc, targetInput);
      } catch {
        // Best-effort cleanup of our truncated draft fragment
      }
    }
    return {
      ok: false,
      submittedAtMs: Date.now(),
      userMessageKey: before.userMessageKey,
      assistantBaselineKey: before.assistantMessageKey,
      assistantBaselineCount: before.assistantTurnCount,
      composerMaxChars: observedMaxChars,
      error: {
        code: 'COMPOSER_TRUNCATED',
        message: `Gemini 输入框仅保留了前 ${observedMaxChars} 个字符（待发消息共 ${text.length} 个字符），内容已被网页截断，本轮未发送。`,
      },
    };
  };

  const isHomeReplacementReplay = (draft: string): boolean => {
    if (
      !homeInput ||
      !opts.replaceDraft ||
      clickAttempts !== 0 ||
      !draft ||
      !before.draft ||
      matchesDraft(draft)
    ) {
      return false;
    }
    const normalizedDraft = normalizeComparablePayload(draft);
    const normalizedBefore = normalizeComparablePayload(before.draft);
    const normalizedText = normalizeComparablePayload(text);
    return (
      normalizedDraft === normalizedBefore ||
      normalizedDraft === normalizedBefore + normalizedText ||
      normalizedDraft === normalizedText + normalizedBefore ||
      normalizedDraft === normalizedText + normalizedText
    );
  };

  const repopulateHomeReplacement = async (): Promise<void> => {
    homeReplacementReplayAttempts += 1;
    const currentInput = inputEl;
    if (!currentInput) return;
    clearComposer(doc, currentInput);
    await Promise.resolve();
    const refreshedInput =
      currentInput.isConnected && isElementVisible(currentInput)
        ? currentInput
        : queryFirstVisible<HTMLElement>(
            doc,
            GEMINI_SELECTORS.composerInputs,
            (el) => !isInsideHostModalDialog(el),
          );
    const targetInput = refreshedInput ?? currentInput;
    inputEl = targetInput;
    if (homeInput && isGeminiHomeComposer(targetInput)) {
      homeInput = targetInput;
    }
    const write = writeHomeReplacement(targetInput);
    if (write.usedInsertText) {
      usedNativeInsertText = true;
    }
    homeDraftSince = null;
    truncationObservedSince = null;
    truncationObservedDraft = '';
    await Promise.resolve();
  };

  const pollUntilConfirmed = async (
    maxWaitMs: number,
  ): Promise<{ confirmed?: ConversationSnapshot; aborted?: SendReceipt }> => {
    const immediate = readDomSnapshot(doc, opts.getHref(), opts.documentId);
    const immGuard = validatePreconditions(immediate, expected);
    if (immGuard) return { aborted: immGuard };
    if (submissionPossible && confirmed(immediate)) {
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
      if (submissionPossible && confirmed(check)) {
        return { confirmed: check };
      }
    }
    const latest = readDomSnapshot(doc, opts.getHref(), opts.documentId);
    if (!latest.generating && latest.assistantTurnCount > baseline.assistantTurnCount) {
      baseline = latest;
    }
    return {};
  };

  while (clickAttempts < MAX_CLICK_ATTEMPTS) {
    const cur = readDomSnapshot(doc, opts.getHref(), opts.documentId);
    const guard = validatePreconditions(cur, expected);
    if (guard) return guard;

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

    if (isHomeReplacementReplay(cur.draft)) {
      if (homeReplacementReplayAttempts < MAX_HOME_REPLACEMENT_REPLAYS) {
        await repopulateHomeReplacement();
        continue;
      }
      if (isComposerPrefixTruncation(cur.draft, true)) {
        return rejectComposerTruncated(activeInput, cur.draft);
      }
      return rejectDraftChange(true);
    }

    if (draftChanged(cur.draft)) {
      // A dedicated Dock tab may still replay the previous controlled-editor value
      // after clear+write. With explicit replacement authority, overwrite that value
      // a bounded number of times before treating it as a real user edit.
      if (opts.dedicatedWorker && clickAttempts === 0 && activeInput && Date.now() < deadline) {
        if (homeInput && homeReplacementReplayAttempts < MAX_HOME_REPLACEMENT_REPLAYS) {
          await repopulateHomeReplacement();
          continue;
        }
        if (!homeInput && repopulateAttempts < MAX_REPOPULATE_ATTEMPTS) {
          repopulateAttempts += 1;
          clearComposer(doc, activeInput);
          await Promise.resolve();
          populateComposer(doc, activeInput, text);
          await Promise.resolve();
          continue;
        }
        if (opts.dedicatedWorker && !forcedDomReplacement) {
          forcedDomReplacement = true;
          clearComposer(doc, activeInput);
          if (activeInput instanceof HTMLTextAreaElement || activeInput instanceof HTMLInputElement) {
            const proto = activeInput instanceof HTMLTextAreaElement
              ? HTMLTextAreaElement.prototype
              : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
            setter?.call(activeInput, text);
            activeInput.dispatchEvent(new InputEvent('input', {
              bubbles: true,
              inputType: 'insertText',
              data: text,
            }));
          } else {
            activeInput.replaceChildren();
            activeInput.textContent = text;
            activeInput.dispatchEvent(new InputEvent('input', {
              bubbles: true,
              inputType: 'insertText',
              data: text,
            }));
          }
          activeInput.dispatchEvent(new Event('change', { bubbles: true }));
          await Promise.resolve();
          continue;
        }
      }
      if (isComposerPrefixTruncation(cur.draft)) {
        if (truncationObservedSince === null || cur.draft.length > truncationObservedDraft.length) {
          truncationObservedDraft = cur.draft;
          truncationObservedSince = Date.now();
        }
        const stableForMs = Date.now() - truncationObservedSince;
        if (stableForMs < TRUNCATION_SETTLE_MS && Date.now() < deadline) {
          const waitStep = Math.min(
            pollIntervalMs,
            Math.max(1, Math.min(TRUNCATION_SETTLE_MS - stableForMs, deadline - Date.now())),
          );
          await delay(waitStep);
          continue;
        }
        // If only synthetic paste ran on the redesigned React composer and truncated the draft,
        // try native insertText once before declaring a hard composer character cap.
        if (
          homeInput &&
          !usedNativeInsertText &&
          !triedInsertTextForTruncation &&
          activeInput &&
          Date.now() < deadline
        ) {
          triedInsertTextForTruncation = true;
          usedNativeInsertText = true;
          nativeInsertPending = false;
          homePastePendingSince = null;
          truncationObservedSince = null;
          truncationObservedDraft = '';
          clearComposer(doc, activeInput);
          await Promise.resolve();
          const prevAfterClear = readComposerInputText(activeInput);
          const fallbackInsert = writeHomePrompt(doc, activeInput, prevAfterClear, text, 'insertText');
          if (fallbackInsert === 'handled') {
            homeDraftSince = null;
            await delay(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
            continue;
          }
        }
        return rejectComposerTruncated(activeInput, cur.draft);
      }
      const normalized = normalizeComparablePayload(text);
      return rejectDraftChange(normalizeComparablePayload(cur.draft) === normalized + normalized);
    }
    truncationObservedSince = null;
    truncationObservedDraft = '';
    if (clickAttempts > 0 && Date.now() >= deadline) break;

    if (!cur.generating && cur.assistantTurnCount > baseline.assistantTurnCount) {
      baseline = cur;
    }

    // An ignored paste has no native default action. After the render window
    // use insertText once, only on the unchanged original editor. Subsequent
    // polls are read-only, including while the send button is still disabled.
    if (homeInput) {
      const matches = activeInput && matchesDraft(cur.draft);
      if (nativeInsertPending && !matches) {
        // A replacement clears the old controlled draft before trying paste. If
        // that paste is ignored, the editor is expected to be blank here, so
        // comparing against the pre-clear draft would misclassify the normal
        // fallback as a user edit and return USER_REJECTED.
        const clearedReplacement = shouldReplaceExistingDraft && cur.draft.length === 0;
        const sameAsBefore =
          cur.draft === before.draft ||
          (cur.draft.length > 0 && before.draft.length > 0 && isSamePayloadText(cur.draft, before.draft));
        if (activeInput !== homeInput) {
          if (
            activeInput &&
            isGeminiHomeComposer(activeInput) &&
            cur.draft.length === 0 &&
            (before.draft.length === 0 || shouldReplaceExistingDraft)
          ) {
            homeInput = activeInput;
          } else {
            return rejectDraftChange(cur.draft.length === 0 || clearedReplacement);
          }
        }
        if (!clearedReplacement && !sameAsBefore) {
          return rejectDraftChange();
        }
        if (
          homePastePendingSince !== null &&
          Date.now() - homePastePendingSince < HOME_DRAFT_STABLE_MS
        ) {
          if (Date.now() >= deadline) return rejectDraftChange(true);
          await delay(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
          continue;
        }
        usedNativeInsertText = true;
        const inserted = writeHomePrompt(doc, homeInput, cur.draft, text, 'insertText');
        if (inserted !== 'handled') {
          return rejectDraftChange(inserted === 'ignored' || inserted === 'unfocused');
        }
        homePastePendingSince = null;
      }
      nativeInsertPending = false;
      homeDraftSince = matches ? (homeDraftSince ?? Date.now()) : null;
      if (homeDraftSince === null || Date.now() - homeDraftSince < HOME_DRAFT_STABLE_MS) {
        if (Date.now() >= deadline) return rejectDraftChange(true);
        await delay(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
        continue;
      }
    }

    if (
      !homeInput &&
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
    } else if (
      !homeInput &&
      clickAttempts === 0 &&
      repopulateAttempts >= MAX_REPOPULATE_ATTEMPTS &&
      isComposerPrefixTruncation(cur.draft, Boolean(opts.replaceDraft))
    ) {
      return rejectComposerTruncated(activeInput, cur.draft);
    }

    let sendBtn = findEnabledSendButton(doc, activeInput);
    if (sendBtn) {
      if (!homeInput && clickAttempts > 0 && activeInput) {
        nudgeComposerInput(doc, activeInput, text);
        const nudgeWait = Math.min(pollIntervalMs, Math.max(0, deadline - Date.now()));
        if (nudgeWait > 0) {
          await delay(nudgeWait);
        }
        const postNudge = readDomSnapshot(doc, opts.getHref(), opts.documentId);
        const postNudgeGuard = validatePreconditions(postNudge, expected);
        if (postNudgeGuard) return postNudgeGuard;
        if (draftChanged(postNudge.draft)) {
          return isComposerPrefixTruncation(postNudge.draft)
            ? rejectComposerTruncated(activeInput, postNudge.draft)
            : rejectDraftChange();
        }
        if (Date.now() >= deadline) break;
        if (!postNudge.generating && postNudge.assistantTurnCount > baseline.assistantTurnCount) {
          baseline = postNudge;
        }
        sendBtn = findEnabledSendButton(doc, activeInput);
      }

      if (sendBtn) {
        if (activeInput) {
          const liveDraft = readComposerInputText(activeInput);
          if (draftChanged(liveDraft)) {
            return isComposerPrefixTruncation(liveDraft)
              ? rejectComposerTruncated(activeInput, liveDraft)
              : rejectDraftChange();
          }
          noteDraftObserved(liveDraft);
          if (
            !homeInput &&
            liveDraft.length > 0 &&
            !matchesDraft(liveDraft) &&
            preClickDraftRepairs < MAX_PRE_CLICK_DRAFT_REPAIRS
          ) {
            preClickDraftRepairs += 1;
            populateComposer(doc, activeInput, text);
            await Promise.resolve();
            const repairedDraft = readComposerInputText(activeInput);
            if (draftChanged(repairedDraft)) {
              return isComposerPrefixTruncation(repairedDraft)
                ? rejectComposerTruncated(activeInput, repairedDraft)
                : rejectDraftChange();
            }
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
        if (!activeInput || !matchesDraft(readComposerInputText(activeInput))) {
          if (Date.now() >= deadline) break;
          await delay(Math.min(pollIntervalMs, deadline - Date.now()));
          continue;
        }
        // The disabled property misses a button disabled by its fieldset. Only
        // native disabled activation is a known no-op. An unchanged editor or a
        // slow DOM acknowledgement is never evidence that a click was ignored.
        submissionPossible = !sendBtn.matches(':disabled');
        sendBtn.click();
        clickAttempts += 1;
        await Promise.resolve();

        const remaining = Math.max(0, deadline - Date.now());
        const confirmWindow = submissionPossible ? remaining : Math.min(clickConfirmTimeoutMs, remaining);
        const outcome = await pollUntilConfirmed(confirmWindow);
        if (outcome.aborted) return outcome.aborted;
        if (outcome.confirmed) return buildSuccess(outcome.confirmed);
        if (submissionPossible || Date.now() >= deadline) break;
        continue;
      }
    }

    if (Date.now() >= deadline) {
      break;
    }

    if (!homeInput && !nudgedForDisabledButton && Date.now() - startedLoopAt >= 300 && activeInput) {
      nudgedForDisabledButton = true;
      nudgeComposerInput(doc, activeInput, text);
    }

    await delay(Math.min(pollIntervalMs, Math.max(1, deadline - Date.now())));
  }

  const fallbackInput =
    inputEl.isConnected && isElementVisible(inputEl)
      ? inputEl
      : queryFirstVisible<HTMLElement>(
          doc,
          GEMINI_SELECTORS.composerInputs,
          (el) => !isInsideHostModalDialog(el),
        );
  // A visible send button can accept a synthetic `.click()` without dispatching the
  // page's controlled submit handler. Give the same exact draft one final Enter path
  // after click attempts too. The draft-match guard below prevents a second submission
  // when the page already cleared the composer.
  if (fallbackInput) {
    const preFallback = readDomSnapshot(doc, opts.getHref(), opts.documentId);
    const preGuard = validatePreconditions(preFallback, expected);
    if (preGuard) return preGuard;
    if (!preFallback.generating && preFallback.assistantTurnCount > baseline.assistantTurnCount) {
      baseline = preFallback;
    }

    const fallbackDraft = readComposerInputText(fallbackInput);
    if (!matchesDraft(fallbackDraft)) {
      if (isComposerPrefixTruncation(fallbackDraft, Boolean(opts.replaceDraft))) {
        return rejectComposerTruncated(fallbackInput, fallbackDraft);
      }
      return rejectDraftChange(fallbackDraft.length === 0);
    }
    noteDraftObserved(fallbackDraft);

    submissionPossible = true;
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
      code: submissionPossible ? 'UNKNOWN_OUTCOME' : 'SEND_NOT_DISPATCHED',
      message: submissionPossible
        ? '已尝试发送，尚未收到 Gemini 回执。已暂停自动重试，请先核对当前会话中的消息和草稿。'
        : '发送按钮仍不可用，消息没有发出。请检查输入框和页面状态。',
    },
  };
}
