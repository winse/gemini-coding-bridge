import { readDomSnapshot } from './reader';
import {
  GEMINI_SELECTORS,
  isButtonInteractable,
  isInsideGcbUi,
  queryAllOrdered,
  queryFirstVisible,
} from './selectors';
import { sendMessageToGemini } from './sender';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  PlatformAdapter,
  RetryLastTurnOptions,
  RetryLastTurnResult,
  SendMessageOptions,
  SendReceipt,
} from './types';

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
  cloudStabilityCheckMs?: number;
  truncatedFenceGraceMs?: number;
  emptyReplyGraceMs?: number;
}

/**
 * Concrete Gemini Web DOM Adapter (SPEC 5.1 + V4 Cloud Connectors Coexistence + V5 Truncated Fence Grace).
 * Turn completion strictly requires ALL conditions:
 * 1. A genuinely new assistant turn relative to the post-send baseline
 * 2. UI state is no longer generating (`!snapshot.generating` and `!snapshot.cloudToolBusy`)
 * 3. No active Gemini native Cloud Connector confirmation card is blocking the turn (`!snapshot.nativeConfirmationPending`)
 * 4. Candidate assistant text remained byte-identical across consecutive stability checks
 *    (dynamically widened when cloud connector activity occurred mid-turn!)
 * 5. If a ```gcb fence started in text, wait for closing ``` fence (or `truncatedFenceGraceMs` of dead-stop
 *    inactivity when the model hits max-token truncation so V5 Type D self-healing can recover).
 */
export class DomGeminiAdapter implements PlatformAdapter {
  private readonly doc: Document;
  private readonly win: Window;
  private readonly documentId: string;
  private readonly debounceMs: number;
  private readonly stabilityCheckMs: number;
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
    this.debounceMs = opts.debounceMs ?? 120;
    this.stabilityCheckMs = opts.stabilityCheckMs ?? 180;
    this.cloudStabilityCheckMs = opts.cloudStabilityCheckMs ?? Math.max(450, (opts.stabilityCheckMs ?? 180) * 3);
    this.truncatedFenceGraceMs = opts.truncatedFenceGraceMs ?? 2400;
    this.emptyReplyGraceMs =
      opts.emptyReplyGraceMs ??
      (opts.stabilityCheckMs !== undefined ? Math.max(opts.stabilityCheckMs * 3, 180) : 1500);

    const initial = readDomSnapshot(this.doc, this.win.location.href, this.documentId);
    this.baselineAssistantCount = initial.assistantTurnCount;
    this.baselineAssistantKey = initial.assistantMessageKey;
    this.lastKnownConversationKey = initial.conversationKey;
  }

  async snapshot(): Promise<ConversationSnapshot> {
    return readDomSnapshot(this.doc, this.win.location.href, this.documentId);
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

    // 1. Prefer an explicit retry button inside a visible transient platform alert/error banner.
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

    // 2. Only regenerate the trailing assistant turn if it is strictly post-baseline
    //    (NEVER click regenerate on a previous round's completed assistant turn!).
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
    let stabilityTimer: ReturnType<typeof setTimeout> | null = null;
    let candidateText: string | null = null;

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
        // Do NOT treat the turn as completed while Gemini's native connector confirmation card is awaiting click!
        if (stabilityTimer) {
          clearTimeout(stabilityTimer);
          stabilityTimer = null;
        }
        return;
      }

      const isUnclosedFence = hasUnclosedGcbFence(snap.text) && snap.gcbCodeBlocks.length === 0;
      const isEmptyVisibleReply = isSnapshotVisiblyEmpty(snap);

      if (
        hasNewReply &&
        snap.text.length > 0 &&
        (snap.generating || isUnclosedFence) &&
        (!isEmptyVisibleReply || snap.generating)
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
      if (stabilityTimer) {
        clearTimeout(stabilityTimer);
      }

      const effectiveWaitMs = isUnclosedFence
        ? this.truncatedFenceGraceMs
        : isEmptyVisibleReply
          ? snap.hasResponseActions
            ? this.emptyReplyGraceMs
            : Math.round(this.emptyReplyGraceMs * 2.5)
          : this.sawCloudActivityInCurrentTurn
            ? this.cloudStabilityCheckMs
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
          // Text, code block, or route shifted during the stability check window without a subsequent mutation; re-evaluate.
          scheduleCheck();
        }
      }, effectiveWaitMs);
    };

    const scheduleCheck = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(evaluateDom, this.debounceMs);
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
      if (stabilityTimer) clearTimeout(stabilityTimer);
    };
  }
}

function isSnapshotVisiblyEmpty(snap: ConversationSnapshot): boolean {
  if (snap.gcbCodeBlocks.length > 0 || snap.streamingGcbBlock) {
    return false;
  }
  if (snap.displayProse === undefined) {
    return snap.text.trim().length === 0;
  }
  return (
    snap.displayProse.trim().length === 0 &&
    !snap.text.includes('```') &&
    !/"v"\s*:\s*1/.test(snap.text)
  );
}

function hasUnclosedGcbFence(text: string): boolean {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let open = false;
  for (const line of lines) {
    if (/^\s*>/.test(line)) continue;
    const t = line.trim();
    if (!open && /^```gcb\s*$/i.test(t)) {
      open = true;
    } else if (open && /^```\s*$/.test(t)) {
      open = false;
    }
  }
  return open;
}

export * from './types';
export * from './reader';
export * from './selectors';
export * from './sender';
export * from './aistudio';
