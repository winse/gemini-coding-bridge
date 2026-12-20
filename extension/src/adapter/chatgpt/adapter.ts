import {
  hasUnclosedGcbFence,
  isSnapshotVisiblyEmpty,
  isThinkingOnlyPlaceholderText,
} from '../common/display';
import { isInsideGcbUi } from '../common/dom';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  ConversationTranscript,
  PlatformAdapter,
  RetryLastTurnOptions,
  RetryLastTurnResult,
  SendMessageOptions,
  SendReceipt,
} from '../common/types';
import {
  collectChatGptTurns,
  extractChatGptAssistantPartsText,
  findChatGptStopButton,
  readChatGptSnapshot,
  readChatGptTranscript,
} from './reader';
import { CHATGPT_SELECTORS, isSafeChatGptRetryButton } from './selectors';
import { sendMessageToChatGpt } from './sender';

export interface DomChatGptAdapterOptions {
  doc?: Document;
  win?: Window;
  documentId?: string;
  debounceMs?: number;
  stabilityCheckMs?: number;
  /** Extra stability wait when a ChatGPT turn has prose but no complete `gcb` block yet. */
  noEnvelopeGraceMs?: number;
  /** Extra stability wait when an unclosed `gcb` fence or partial GCB JSON block is still streaming. */
  streamingGcbGraceMs?: number;
  /** Extra stability wait when visible prose is empty (e.g. Reasoning / Thinking shell before text streams). */
  emptyReplyGraceMs?: number;
}

/**
 * ChatGPT Web (`https://chatgpt.com/*`) Platform Adapter.
 * - Supports standard `/c/<id>` chats, new `/` chats, and Custom GPT / Project `/g/<id>/c/<id>` chats
 * - Populates ProseMirror `#prompt-textarea` without touching hidden fallback `<textarea>` or Voice Mode button
 * - Groups multi-chunk Web Search / Reasoning turns by `<article data-testid^="conversation-turn-">`
 * - Enforces Positive Turn Provenance Gate and `~50ms` fast-path completion on closed GCB/1 fences
 */
export class DomChatGptAdapter implements PlatformAdapter {
  private readonly doc: Document;
  private readonly win: Window;
  private readonly documentId: string;
  private readonly debounceMs: number;
  private readonly stabilityCheckMs: number;
  private readonly noEnvelopeGraceMs: number;
  private readonly streamingGcbGraceMs: number;
  private readonly emptyReplyGraceMs: number;

  private activeSubmissionCycle = false;
  private sendingInFlight = false;
  private sawLiveGenerationSinceBaseline = false;
  private baselineAssistantText = '';
  private baselineAssistantCount = 0;
  private baselineAssistantKey: string | null = null;
  private deliveredTurnContentSignatures = new Set<string>();
  private lastKnownConversationKey: string;
  private onSendArmed: (() => void) | null = null;

  constructor(opts: DomChatGptAdapterOptions = {}) {
    this.doc = opts.doc ?? document;
    this.win = opts.win ?? window;
    this.documentId =
      opts.documentId ?? `chatgpt-doc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.debounceMs = opts.debounceMs ?? 60;
    this.stabilityCheckMs = opts.stabilityCheckMs ?? 450;
    this.noEnvelopeGraceMs =
      opts.noEnvelopeGraceMs ??
      (opts.stabilityCheckMs !== undefined ? Math.max(opts.stabilityCheckMs * 3, 60) : 2400);
    this.streamingGcbGraceMs =
      opts.streamingGcbGraceMs ??
      (opts.stabilityCheckMs !== undefined ? Math.max(opts.stabilityCheckMs * 4, 120) : 4200);
    this.emptyReplyGraceMs =
      opts.emptyReplyGraceMs ??
      (opts.stabilityCheckMs !== undefined ? Math.max(opts.stabilityCheckMs * 4, 120) : 3200);

    const initial = readChatGptSnapshot(this.doc, this.win.location.href, this.documentId);
    this.lastKnownConversationKey = initial.conversationKey;
    this.recordMountedTurnsAsHistorical(initial);
  }

  private recordMountedTurnsAsHistorical(snap: ConversationSnapshot): void {
    this.baselineAssistantText = snap.text;
    this.baselineAssistantCount = snap.assistantTurnCount;
    this.baselineAssistantKey = snap.assistantMessageKey;
    const { assistantEls, assistantPartGroups } = collectChatGptTurns(this.doc);
    const keepCount = Math.min(assistantEls.length, Math.max(0, snap.assistantTurnCount));
    for (let i = 0; i < keepCount; i += 1) {
      const parts = assistantPartGroups?.[i] ?? [assistantEls[i]!];
      const txt = extractChatGptAssistantPartsText(parts);
      if (txt) {
        this.deliveredTurnContentSignatures.add(this.contentSignature(snap.conversationKey, txt));
      }
    }
  }

  private contentSignature(convKey: string, text: string): string {
    return `${convKey}||len=${text.length}||${text}`;
  }

  snapshotSync(): ConversationSnapshot {
    const { lastTurnRole: _ignored, ...snap } = readChatGptSnapshot(
      this.doc,
      this.win.location.href,
      this.documentId,
    );
    return snap;
  }

  async snapshot(): Promise<ConversationSnapshot> {
    return this.snapshotSync();
  }

  async readTranscript(): Promise<ConversationTranscript> {
    return readChatGptTranscript(this.doc, this.win.location.href, this.documentId);
  }

  markTurnBaseline(snap: ConversationSnapshot): void {
    this.baselineAssistantText = snap.text;
    this.activeSubmissionCycle = false;
    this.sawLiveGenerationSinceBaseline = false;
    this.recordMountedTurnsAsHistorical(snap);
  }

  armSubmissionCycleAfterEdit(
    snap: ConversationSnapshot,
    ignoredAssistantTexts: readonly string[] = [],
  ): void {
    this.deliveredTurnContentSignatures.clear();
    const { assistantEls, assistantPartGroups } = collectChatGptTurns(this.doc);
    const keepCount = Math.min(assistantEls.length, Math.max(0, snap.assistantTurnCount));
    for (let i = 0; i < keepCount; i += 1) {
      const el = assistantEls[i];
      const parts = assistantPartGroups?.[i] ?? (el ? [el] : []);
      const txt = extractChatGptAssistantPartsText(parts);
      if (txt) {
        this.deliveredTurnContentSignatures.add(this.contentSignature(snap.conversationKey, txt));
      }
    }
    for (const raw of ignoredAssistantTexts) {
      const txt = raw.trim();
      if (txt) {
        this.deliveredTurnContentSignatures.add(this.contentSignature(snap.conversationKey, txt));
      }
    }
    this.baselineAssistantText = '';
    this.baselineAssistantCount = snap.assistantTurnCount;
    this.baselineAssistantKey = snap.assistantMessageKey;
    this.activeSubmissionCycle = true;
    this.sawLiveGenerationSinceBaseline = false;
  }

  async send(
    text: string,
    expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
    options?: SendMessageOptions,
  ): Promise<SendReceipt> {
    this.sendingInFlight = true;
    try {
      const { receipt, baseline } = await sendMessageToChatGpt(this.doc, text, expected, {
        documentId: this.documentId,
        getHref: () => this.win.location.href,
        replaceDraft: options?.replaceDraft,
        attachment: options?.attachment,
        attachmentSettleTimeoutMs: options?.attachmentSettleTimeoutMs,
      });
      if (receipt.ok && baseline) {
        this.recordMountedTurnsAsHistorical(baseline);
        this.baselineAssistantText = baseline.text;
        this.activeSubmissionCycle = true;
        this.sawLiveGenerationSinceBaseline = false;
        this.sendingInFlight = false;
        this.onSendArmed?.();
      }
      return receipt;
    } finally {
      this.sendingInFlight = false;
    }
  }

  async stopGeneration(): Promise<void> {
    const stopBtn = findChatGptStopButton(this.doc);
    if (stopBtn && !stopBtn.disabled) {
      stopBtn.click();
    }
  }

  async retryLastTurn(options: RetryLastTurnOptions = {}): Promise<RetryLastTurnResult> {
    const snap = readChatGptSnapshot(this.doc, this.win.location.href, this.documentId);
    if (snap.generating || snap.platformBlocked) {
      return {
        ok: false,
        method: 'not-found',
        reason: snap.platformBlocked ? 'Platform blocked' : 'Generation still active',
      };
    }

    for (const sel of CHATGPT_SELECTORS.alertBanners) {
      const alerts = Array.from(this.doc.querySelectorAll<HTMLElement>(sel));
      for (const alertEl of alerts) {
        if (isInsideGcbUi(alertEl)) continue;
        const btn = Array.from(alertEl.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
          isSafeChatGptRetryButton(b),
        );
        if (btn) {
          this.activeSubmissionCycle = true;
          this.sawLiveGenerationSinceBaseline = false;
          btn.click();
          return { ok: true, method: 'error-retry' };
        }
      }
    }

    const threadErrBtn = this.doc.querySelector<HTMLButtonElement>(
      'button[data-testid="regenerate-thread-error-button"]',
    );
    if (threadErrBtn && isSafeChatGptRetryButton(threadErrBtn)) {
      this.activeSubmissionCycle = true;
      this.sawLiveGenerationSinceBaseline = false;
      threadErrBtn.click();
      return { ok: true, method: 'error-retry' };
    }

    const { userEls, assistantEls, lastTurnRole } = collectChatGptTurns(this.doc);
    const baseCount = options.baselineAssistantCount ?? 0;
    const isPostBaselineAssistant =
      lastTurnRole === 'assistant' &&
      (snap.assistantTurnCount > baseCount ||
        (options.baselineAssistantKey !== undefined &&
          snap.assistantMessageKey !== null &&
          snap.assistantMessageKey !== options.baselineAssistantKey &&
          snap.assistantTurnCount >= Math.max(1, baseCount)));

    if (isPostBaselineAssistant) {
      const lastAssistant = assistantEls[assistantEls.length - 1];
      const redoBtn = lastAssistant
        ? Array.from(lastAssistant.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
            isSafeChatGptRetryButton(b),
          )
        : undefined;
      if (redoBtn) {
        this.activeSubmissionCycle = true;
        this.sawLiveGenerationSinceBaseline = false;
        redoBtn.click();
        return { ok: true, method: 'regenerate' };
      }
    }

    if (lastTurnRole === 'user') {
      const lastUser = userEls[userEls.length - 1];
      const rerunBtn = lastUser
        ? Array.from(lastUser.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
            isSafeChatGptRetryButton(b),
          )
        : undefined;
      if (rerunBtn) {
        this.activeSubmissionCycle = true;
        this.sawLiveGenerationSinceBaseline = false;
        rerunBtn.click();
        return { ok: true, method: 'rerun-user' };
      }
    }

    return { ok: false, method: 'not-found' };
  }

  observe(listener: (event: AdapterEvent) => void): () => void {
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    let maxWaitTimer: ReturnType<typeof setTimeout> | null = null;
    let stabilityTimer: ReturnType<typeof setTimeout> | null = null;
    let candidateText: string | null = null;
    let skippedWhileSending = false;
    let disposed = false;
    const maxDebounceWaitMs =
      this.debounceMs < 60
        ? Math.max(this.debounceMs * 2, 20)
        : this.debounceMs <= 100
          ? Math.max(this.debounceMs * 3, 180)
          : Math.max(this.debounceMs * 2, 240);

    const evaluateDom = () => {
      const fullSnap = readChatGptSnapshot(this.doc, this.win.location.href, this.documentId);
      const { lastTurnRole, ...snap } = fullSnap;

      if (snap.conversationKey !== this.lastKnownConversationKey) {
        const prev = this.lastKnownConversationKey;
        this.lastKnownConversationKey = snap.conversationKey;
        // Transfer delivered signatures when ChatGPT upgrades `/` (`conv:new`) -> `/c/<uuid>` on first turn
        if (prev === 'conv:new' && this.activeSubmissionCycle) {
          const migrated = new Set<string>();
          for (const sig of this.deliveredTurnContentSignatures) {
            migrated.add(sig.replace(/^conv:new\|\|/, `${snap.conversationKey}||`));
          }
          this.deliveredTurnContentSignatures = migrated;
        } else {
          this.activeSubmissionCycle = false;
          this.sawLiveGenerationSinceBaseline = false;
          this.recordMountedTurnsAsHistorical(snap);
        }
        listener({
          type: 'route_changed',
          previousKey: prev,
          currentKey: snap.conversationKey,
          snapshot: snap,
        });
      }

      if (snap.platformBlocked) {
        if (stabilityTimer) {
          clearTimeout(stabilityTimer);
          stabilityTimer = null;
        }
        listener({
          type: 'platform_blocked',
          reason: snap.error ?? 'ChatGPT blocked or usage cap exceeded',
          ...(snap.platformBlockKind ? { blockKind: snap.platformBlockKind } : {}),
          snapshot: snap,
        });
        return;
      }

      listener({ type: 'snapshot', snapshot: snap });

      if (snap.generating) {
        this.sawLiveGenerationSinceBaseline = true;
      }

      const hasPositiveProvenance =
        this.activeSubmissionCycle || this.sawLiveGenerationSinceBaseline;

      if (!hasPositiveProvenance) {
        if (!this.sendingInFlight) {
          this.recordMountedTurnsAsHistorical(snap);
        } else {
          skippedWhileSending = true;
        }
        return;
      }

      const isStreamingGcb =
        (Boolean(snap.streamingGcbBlock) || hasUnclosedGcbFence(snap.text)) &&
        snap.gcbCodeBlocks.length === 0;
      const isEmptyVisibleReply =
        isSnapshotVisiblyEmpty(snap) ||
        (snap.gcbCodeBlocks.length === 0 &&
          !snap.hasResponseActions &&
          isThinkingOnlyPlaceholderText(snap.text));
      const hasCandidatePayload =
        snap.text.length > 0 ||
        snap.gcbCodeBlocks.length > 0 ||
        Boolean(snap.hasResponseActions);

      const hasNewTurnIndexOrKey =
        snap.assistantTurnCount > this.baselineAssistantCount ||
        (snap.assistantMessageKey !== null &&
          snap.assistantMessageKey !== this.baselineAssistantKey &&
          snap.assistantTurnCount >= Math.max(1, this.baselineAssistantCount));

      const hasNewAssistantReply =
        lastTurnRole === 'assistant' &&
        hasCandidatePayload &&
        hasNewTurnIndexOrKey &&
        (snap.text !== this.baselineAssistantText ||
          snap.gcbCodeBlocks.length > 0 ||
          !this.deliveredTurnContentSignatures.has(
            this.contentSignature(snap.conversationKey, snap.text),
          ));

      const hasLiveThinkingOnly =
        lastTurnRole === 'assistant' && snap.generating && Boolean(snap.thinkingStatus);

      if (
        (hasNewAssistantReply || hasLiveThinkingOnly) &&
        (snap.generating || isStreamingGcb) &&
        (!isEmptyVisibleReply || snap.generating || isStreamingGcb)
      ) {
        listener({ type: 'turn_streaming', snapshot: snap });
      }

      if (!hasNewAssistantReply || snap.generating) {
        candidateText = null;
        if (stabilityTimer) {
          clearTimeout(stabilityTimer);
          stabilityTimer = null;
        }
        return;
      }

      const contentSig = this.contentSignature(snap.conversationKey, snap.text);
      if (this.deliveredTurnContentSignatures.has(contentSig)) {
        return;
      }

      candidateText = snap.text;
      const candidateDisplayProse = snap.displayProse;
      const candidateGcbCount = snap.gcbCodeBlocks.length;
      const candidateThinkingLen = snap.thinkingTextLength ?? 0;

      if (stabilityTimer) {
        clearTimeout(stabilityTimer);
      }

      const isFastPathClosedGcb =
        !isStreamingGcb &&
        snap.gcbCodeBlocks.length === 1 &&
        !hasUnclosedGcbFence(snap.text) &&
        snap.gcbCodeBlocks[0]!.trim().endsWith('}');

      const effectiveWaitMs =
        snap.gcbCodeBlocks.length > 0
          ? isFastPathClosedGcb
            ? Math.min(this.stabilityCheckMs, 50)
            : this.stabilityCheckMs
          : isStreamingGcb
            ? this.streamingGcbGraceMs
            : isEmptyVisibleReply
              ? snap.hasResponseActions && candidateThinkingLen === 0
                ? this.emptyReplyGraceMs
                : Math.round(this.emptyReplyGraceMs * 1.6)
              : this.noEnvelopeGraceMs;

      stabilityTimer = setTimeout(() => {
        const recheckFull = readChatGptSnapshot(
          this.doc,
          this.win.location.href,
          this.documentId,
        );
        const { lastTurnRole: recheckRole, ...recheck } = recheckFull;
        if (recheck.conversationKey !== this.lastKnownConversationKey) {
          const prev = this.lastKnownConversationKey;
          this.lastKnownConversationKey = recheck.conversationKey;
          if (prev === 'conv:new' && this.activeSubmissionCycle) {
            const migrated = new Set<string>();
            for (const sig of this.deliveredTurnContentSignatures) {
              migrated.add(sig.replace(/^conv:new\|\|/, `${recheck.conversationKey}||`));
            }
            this.deliveredTurnContentSignatures = migrated;
          }
          listener({
            type: 'route_changed',
            previousKey: prev,
            currentKey: recheck.conversationKey,
            snapshot: recheck,
          });
        }
        if (recheck.platformBlocked) {
          listener({
            type: 'platform_blocked',
            reason: recheck.error ?? 'ChatGPT blocked or usage cap exceeded',
            ...(recheck.platformBlockKind ? { blockKind: recheck.platformBlockKind } : {}),
            snapshot: recheck,
          });
          return;
        }
        const sameOrUpgradedConv =
          recheck.conversationKey === snap.conversationKey ||
          (snap.conversationKey === 'conv:new' && recheck.conversationKey !== 'conv:new');
        const recheckHasPayload =
          recheck.text.length > 0 ||
          recheck.gcbCodeBlocks.length > 0 ||
          Boolean(recheck.hasResponseActions);
        if (
          !recheck.generating &&
          recheckRole === 'assistant' &&
          recheckHasPayload &&
          recheck.text === candidateText &&
          recheck.displayProse === candidateDisplayProse &&
          recheck.gcbCodeBlocks.length === candidateGcbCount &&
          (recheck.thinkingTextLength ?? 0) === candidateThinkingLen &&
          sameOrUpgradedConv
        ) {
          const confirmedSig = this.contentSignature(recheck.conversationKey, recheck.text);
          if (!this.deliveredTurnContentSignatures.has(confirmedSig)) {
            this.deliveredTurnContentSignatures.add(confirmedSig);
            this.baselineAssistantText = recheck.text;
            this.baselineAssistantCount = recheck.assistantTurnCount;
            this.baselineAssistantKey = recheck.assistantMessageKey;
            this.activeSubmissionCycle = false;
            this.sawLiveGenerationSinceBaseline = false;
            listener({ type: 'turn_completed', snapshot: recheck });
          }
        } else if (!recheck.generating && recheckRole === 'assistant' && recheckHasPayload) {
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

    const observer = new MutationObserver((records) => {
      const external = records.some((r) => {
        const el = r.target.nodeType === 1 ? (r.target as Element) : r.target.parentElement;
        return !isInsideGcbUi(el);
      });
      if (external) {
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
          'data-streaming',
          'data-testid',
          'data-open',
          'data-talvt-turn-state',
          'data-turn-state',
          'data-state',
          'class',
          'style',
        ],
      });
    }

    const handleSendArmed = () => {
      if (disposed) return;
      if (skippedWhileSending) {
        skippedWhileSending = false;
        Promise.resolve().then(() => {
          if (!disposed) {
            flushEvaluateDom();
          }
        });
      } else if (!debounceTimer && !stabilityTimer) {
        scheduleCheck();
      }
    };
    this.onSendArmed = handleSendArmed;

    this.win.addEventListener('popstate', scheduleCheck);
    this.win.addEventListener('hashchange', scheduleCheck);

    return () => {
      disposed = true;
      if (this.onSendArmed === handleSendArmed) {
        this.onSendArmed = null;
      }
      observer.disconnect();
      this.win.removeEventListener('popstate', scheduleCheck);
      this.win.removeEventListener('hashchange', scheduleCheck);
      if (debounceTimer) clearTimeout(debounceTimer);
      if (maxWaitTimer) clearTimeout(maxWaitTimer);
      if (stabilityTimer) clearTimeout(stabilityTimer);
    };
  }
}
