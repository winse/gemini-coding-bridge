import { hasUnclosedGcbFence, isSnapshotVisiblyEmpty } from '../common/display';
import { isButtonInteractable, isInsideGcbUi, queryAllOrdered, queryFirstVisible } from '../common/dom';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  PlatformAdapter,
  RetryLastTurnOptions,
  RetryLastTurnResult,
  SendMessageOptions,
  SendReceipt,
} from '../common/types';
import { readDomSnapshot } from './reader';
import { GEMINI_SELECTORS } from './selectors';
import { sendMessageToGemini } from './sender';

const GEMINI_RETRY_LABEL_RE =
  /\b(?:retry|try\s+again|regenerate|redo|rerun)\b|重试|重試|重新生成|再试一次|再試一次|重新回答|重新回应/i;

const GEMINI_NON_RETRY_LABEL_RE =
  /\b(?:copy|share|feedback|report|good\s+response|bad\s+response|stop|delete|remove|edit|modify|listen|more|close|dismiss)\b|复制|分享|反馈|举报|停止|删除|编辑|朗读|更多|关闭|好|差/i;

function isSafeRetryButton(btn: HTMLButtonElement): boolean {
  if (!isButtonInteractable(btn)) return false;
  const label = [
    btn.getAttribute('aria-label') ?? '',
    btn.getAttribute('mattooltip') ?? '',
    btn.getAttribute('title') ?? '',
    btn.getAttribute('data-tooltip') ?? '',
    btn.textContent ?? '',
  ]
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!label || GEMINI_NON_RETRY_LABEL_RE.test(label)) return false;
  return GEMINI_RETRY_LABEL_RE.test(label);
}

export interface DomGeminiAdapterOptions {
  doc?: Document;
  win?: Window;
  documentId?: string;
  debounceMs?: number;
  stabilityCheckMs?: number;
  /** Extra stability wait when a Gemini turn has prose without a complete `gcb` block yet. */
  noEnvelopeGraceMs?: number;
  cloudStabilityCheckMs?: number;
  truncatedFenceGraceMs?: number;
  emptyReplyGraceMs?: number;
}

/**
 * Concrete Gemini Web DOM Adapter (SPEC 5.1 + V4 Cloud Connectors Coexistence + V5 Truncated Fence Grace).
 */
export class DomGeminiAdapter implements PlatformAdapter {
  private readonly doc: Document;
  private readonly win: Window;
  private readonly documentId: string;
  private readonly debounceMs: number;
  private readonly stabilityCheckMs: number;
  private readonly noEnvelopeGraceMs: number;
  private readonly cloudStabilityCheckMs: number;
  private readonly truncatedFenceGraceMs: number;
  private readonly emptyReplyGraceMs: number;

  private baselineAssistantCount = 0;
  private baselineAssistantKey: string | null = null;
  private lastDeliveredTurnSignature: string | null = null;
  private ignoredPreEditSignatures = new Set<string>();
  private lastNotifiedNativeConfirmSig: string | null = null;
  private sawCloudActivityInCurrentTurn = false;
  private lastKnownConversationKey: string;

  constructor(opts: DomGeminiAdapterOptions = {}) {
    this.doc = opts.doc ?? document;
    this.win = opts.win ?? window;
    this.documentId =
      opts.documentId ?? `doc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.debounceMs = opts.debounceMs ?? 60;
    this.stabilityCheckMs = opts.stabilityCheckMs ?? 180;
    this.noEnvelopeGraceMs =
      opts.noEnvelopeGraceMs ??
      (opts.stabilityCheckMs !== undefined ? Math.max(opts.stabilityCheckMs * 3, 60) : 1800);
    this.cloudStabilityCheckMs =
      opts.cloudStabilityCheckMs ?? Math.max(450, (opts.stabilityCheckMs ?? 180) * 3);
    this.truncatedFenceGraceMs = opts.truncatedFenceGraceMs ?? 2400;
    this.emptyReplyGraceMs =
      opts.emptyReplyGraceMs ??
      (opts.stabilityCheckMs !== undefined ? Math.max(opts.stabilityCheckMs * 3, 180) : 1500);

    const initial = readDomSnapshot(this.doc, this.win.location.href, this.documentId);
    this.baselineAssistantCount = initial.assistantTurnCount;
    this.baselineAssistantKey = initial.assistantMessageKey;
    this.lastKnownConversationKey = initial.conversationKey;
  }

  snapshotSync(): ConversationSnapshot {
    return readDomSnapshot(this.doc, this.win.location.href, this.documentId);
  }

  async snapshot(): Promise<ConversationSnapshot> {
    return this.snapshotSync();
  }

  markTurnBaseline(
    snap: ConversationSnapshot,
    ignoreTurnSignatures?: readonly (string | null | undefined)[],
  ): void {
    this.baselineAssistantCount = snap.assistantTurnCount;
    this.baselineAssistantKey = snap.assistantMessageKey;
    this.lastDeliveredTurnSignature = null;
    this.ignoredPreEditSignatures.clear();
    if (ignoreTurnSignatures) {
      for (const sig of ignoreTurnSignatures) {
        if (sig) this.ignoredPreEditSignatures.add(sig);
      }
    }
    this.lastNotifiedNativeConfirmSig = null;
    this.sawCloudActivityInCurrentTurn = false;
  }

  async send(
    text: string,
    expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
    options?: SendMessageOptions,
  ): Promise<SendReceipt> {
    const receipt = await sendMessageToGemini(this.doc, text, expected, {
      documentId: this.documentId,
      getHref: () => this.win.location.href,
      replaceDraft: options?.replaceDraft,
      dedicatedWorker: options?.dedicatedWorker,
      attachment: options?.attachment,
      attachmentSettleTimeoutMs: options?.attachmentSettleTimeoutMs,
    });
    if (receipt.ok) {
      this.baselineAssistantCount = receipt.assistantBaselineCount;
      this.baselineAssistantKey = receipt.assistantBaselineKey;
      this.lastDeliveredTurnSignature = null;
      this.ignoredPreEditSignatures.clear();
      this.lastNotifiedNativeConfirmSig = null;
      this.sawCloudActivityInCurrentTurn = false;
    }
    return receipt;
  }

  async stopGeneration(): Promise<void> {
    const stopBtn = queryFirstVisible<HTMLButtonElement>(this.doc, GEMINI_SELECTORS.stopButtons);
    if (stopBtn && !stopBtn.disabled) {
      stopBtn.click();
    }
  }

  async retryLastTurn(options: RetryLastTurnOptions = {}): Promise<RetryLastTurnResult> {
    const snap = readDomSnapshot(this.doc, this.win.location.href, this.documentId);
    if (snap.generating || snap.platformBlocked) {
      return {
        ok: false,
        method: 'not-found',
        reason: snap.platformBlocked ? 'Platform blocked' : 'Generation still active',
      };
    }

    for (const sel of GEMINI_SELECTORS.platformAlertBanners) {
      const alerts = Array.from(this.doc.querySelectorAll<HTMLElement>(sel));
      for (const alertEl of alerts) {
        if (isInsideGcbUi(alertEl)) continue;
        const buttons = Array.from(alertEl.querySelectorAll<HTMLButtonElement>('button'));
        const retryBtn = buttons.find((b) => isSafeRetryButton(b));
        if (retryBtn) {
          this.lastDeliveredTurnSignature = null;
          retryBtn.click();
          return { ok: true, method: 'error-retry' };
        }
      }
    }

    const baseCount = options.baselineAssistantCount ?? this.baselineAssistantCount;
    const baseKey =
      options.baselineAssistantKey !== undefined
        ? options.baselineAssistantKey
        : this.baselineAssistantKey;
    const isPostBaselineAssistant =
      snap.assistantTurnCount > baseCount ||
      (snap.assistantMessageKey !== null &&
        snap.assistantMessageKey !== baseKey &&
        snap.assistantTurnCount >= Math.max(1, baseCount));

    if (isPostBaselineAssistant) {
      const assistantEls = queryAllOrdered(this.doc, GEMINI_SELECTORS.assistantMessages);
      const lastAssistant = assistantEls.length > 0 ? assistantEls[assistantEls.length - 1]! : null;
      if (lastAssistant) {
        const scope =
          lastAssistant.closest<HTMLElement>('div.conversation-container, .turn-container') ??
          lastAssistant;
        const candidates = Array.from(
          scope.querySelectorAll<HTMLButtonElement>(
            'button[data-test-id*="retry" i], button[data-test-id*="regenerate" i], button[data-test-id*="redo" i], button[aria-label], button[mattooltip], button',
          ),
        );
        const redoBtn = candidates.find(
          (b) =>
            !isInsideGcbUi(b) &&
            !b.closest('user-query, [data-message-author-role="user"]') &&
            isSafeRetryButton(b),
        );
        if (redoBtn) {
          this.lastDeliveredTurnSignature = null;
          redoBtn.click();
          return { ok: true, method: 'regenerate' };
        }
      }
    }

    return { ok: false, method: 'not-found' };
  }

  observe(listener: (event: AdapterEvent) => void): () => void {
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
    let stabilityTimer: ReturnType<typeof setTimeout> | null = null;
    let candidateText: string | null = null;
    const maxDebounceWaitMs =
      this.debounceMs < 60
        ? Math.max(this.debounceMs * 2, 20)
        : this.debounceMs <= 100
          ? Math.max(this.debounceMs * 3, 180)
          : Math.max(this.debounceMs * 2, 240);

    const evaluateDom = () => {
      const snap = readDomSnapshot(this.doc, this.win.location.href, this.documentId);

      if (snap.conversationKey !== this.lastKnownConversationKey) {
        const prev = this.lastKnownConversationKey;
        this.lastKnownConversationKey = snap.conversationKey;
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
          reason: snap.error ?? 'Platform blocked',
          ...(snap.platformBlockKind ? { blockKind: snap.platformBlockKind } : {}),
          snapshot: snap,
        });
        return;
      }

      listener({ type: 'snapshot', snapshot: snap });

      if (
        this.ignoredPreEditSignatures.size > 0 &&
        (snap.generating || snap.assistantTurnCount <= this.baselineAssistantCount)
      ) {
        this.ignoredPreEditSignatures.clear();
      }

      const hasNewReply =
        snap.assistantTurnCount > this.baselineAssistantCount ||
        (snap.assistantMessageKey !== null &&
          snap.assistantMessageKey !== this.baselineAssistantKey &&
          snap.assistantTurnCount >= Math.max(1, this.baselineAssistantCount));

      if (hasNewReply && snap.cloudToolBusy) {
        this.sawCloudActivityInCurrentTurn = true;
      }

      if (hasNewReply && snap.nativeConfirmationPending) {
        const confirmSig = `${snap.conversationKey}|${snap.assistantMessageKey}|${snap.nativeConfirmationPending}`;
        if (confirmSig !== this.lastNotifiedNativeConfirmSig) {
          this.lastNotifiedNativeConfirmSig = confirmSig;
          listener({
            type: 'native_confirmation_pending',
            summary: snap.nativeConfirmationPending,
            snapshot: snap,
          });
        }
        if (stabilityTimer) {
          clearTimeout(stabilityTimer);
          stabilityTimer = null;
        }
        return;
      }

      const isStreamingGcb =
        (hasUnclosedGcbFence(snap.text) || Boolean(snap.streamingGcbBlock)) &&
        snap.gcbCodeBlocks.length === 0;
      const isEmptyVisibleReply = isSnapshotVisiblyEmpty(snap);

      const hasStreamingSignal =
        snap.text.length > 0 ||
        Boolean(snap.thinkingStatus) ||
        Boolean(snap.streamingGcbBlock);

      if (
        (hasNewReply || Boolean(snap.pendingAssistantTurn && snap.thinkingStatus)) &&
        hasStreamingSignal &&
        (snap.generating || isStreamingGcb) &&
        (!isEmptyVisibleReply || snap.generating || isStreamingGcb)
      ) {
        listener({ type: 'turn_streaming', snapshot: snap });
      }

      const hasCandidatePayload = snap.text.length > 0 || Boolean(snap.hasResponseActions);
      if (!hasNewReply || snap.generating || !hasCandidatePayload) {
        candidateText = null;
        if (stabilityTimer) {
          clearTimeout(stabilityTimer);
          stabilityTimer = null;
        }
        return;
      }

      const turnSig = `${snap.conversationKey}|${snap.assistantTurnCount}|${snap.assistantMessageKey}|${snap.text}`;
      if (
        turnSig === this.lastDeliveredTurnSignature ||
        this.ignoredPreEditSignatures.has(turnSig)
      ) {
        return;
      }

      candidateText = snap.text;
      const candidateDisplayProse = snap.displayProse;
      const candidateGcbCount = snap.gcbCodeBlocks.length;
      const candidateThinkingLen = snap.thinkingTextLength ?? 0;
      if (stabilityTimer) {
        clearTimeout(stabilityTimer);
      }

      const hasClosedSingleFenceInText =
        snap.gcbCodeBlocks.length === 0 &&
        /```gcb\s*\n[\s\S]*?\}\s*\n```/.test(snap.text);
      const hasCompleteGcb = snap.gcbCodeBlocks.length > 0 || hasClosedSingleFenceInText;
      const isFastPathClosedGcb =
        !isStreamingGcb &&
        !isEmptyVisibleReply &&
        !this.sawCloudActivityInCurrentTurn &&
        ((snap.gcbCodeBlocks.length === 1 && snap.gcbCodeBlocks[0]!.trim().endsWith('}')) ||
          hasClosedSingleFenceInText);

      const effectiveWaitMs = isStreamingGcb
        ? this.truncatedFenceGraceMs
        : isEmptyVisibleReply
          ? snap.hasResponseActions && candidateThinkingLen === 0
            ? this.emptyReplyGraceMs
            : Math.round(this.emptyReplyGraceMs * 2.5)
          : this.sawCloudActivityInCurrentTurn
            ? this.cloudStabilityCheckMs
            : isFastPathClosedGcb
              ? Math.min(this.stabilityCheckMs, 40)
              : !hasCompleteGcb
                ? snap.hasResponseActions && candidateThinkingLen === 0
                  ? Math.max(this.stabilityCheckMs, Math.min(this.noEnvelopeGraceMs, 450))
                  : this.noEnvelopeGraceMs
                : this.stabilityCheckMs;

      stabilityTimer = setTimeout(() => {
        const recheck = readDomSnapshot(this.doc, this.win.location.href, this.documentId);
        if (recheck.conversationKey !== this.lastKnownConversationKey) {
          const prev = this.lastKnownConversationKey;
          this.lastKnownConversationKey = recheck.conversationKey;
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
        const recheckHasPayload = recheck.text.length > 0 || Boolean(recheck.hasResponseActions);
        if (
          !recheck.generating &&
          !recheck.nativeConfirmationPending &&
          recheckHasPayload &&
          recheck.text === candidateText &&
          recheck.displayProse === candidateDisplayProse &&
          recheck.gcbCodeBlocks.length === candidateGcbCount &&
          (recheck.thinkingTextLength ?? 0) === candidateThinkingLen &&
          sameOrUpgradedConv
        ) {
          const confirmedSig = `${recheck.conversationKey}|${recheck.assistantTurnCount}|${recheck.assistantMessageKey}|${recheck.text}`;
          if (
            confirmedSig !== this.lastDeliveredTurnSignature &&
            !this.ignoredPreEditSignatures.has(confirmedSig)
          ) {
            this.lastDeliveredTurnSignature = confirmedSig;
            this.sawCloudActivityInCurrentTurn = false;
            listener({ type: 'turn_completed', snapshot: recheck });
          }
        } else if (
          !recheck.generating &&
          !recheck.nativeConfirmationPending &&
          recheckHasPayload
        ) {
          scheduleCheck();
        }
      }, effectiveWaitMs);
    };

    const flushEvaluateDom = () => {
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
      if (maxWaitTimer) {
        clearTimeout(maxWaitTimer);
        maxWaitTimer = null;
      }
      evaluateDom();
    };

    const scheduleCheck = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(flushEvaluateDom, this.debounceMs);
      if (!maxWaitTimer) {
        maxWaitTimer = setTimeout(flushEvaluateDom, maxDebounceWaitMs);
      }
    };

    const isMutationOutsideGcbUi = (records: MutationRecord[]): boolean =>
      records.some((r) => {
        const node = r.target;
        const el = node.nodeType === 1 ? (node as Element) : node.parentElement;
        return !isInsideGcbUi(el);
      });

    const observer = new MutationObserver((records) => {
      if (isMutationOutsideGcbUi(records)) {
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
          'aria-disabled',
          'hidden',
          'disabled',
          'class',
          'style',
          'data-streaming',
          'data-generating',
          'data-status',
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
      if (maxWaitTimer) clearTimeout(maxWaitTimer);
      if (stabilityTimer) clearTimeout(stabilityTimer);
    };
  }
}
