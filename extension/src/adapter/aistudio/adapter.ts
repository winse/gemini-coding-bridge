import {
  extractAssistantText,
  hasUnclosedGcbFence,
  isSnapshotVisiblyEmpty,
} from '../common/display';
import { isInsideGcbUi } from '../common/dom';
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
import {
  collectAIStudioTurns,
  isRunButtonInStopState,
  readAIStudioSnapshot,
} from './reader';
import { AISTUDIO_SELECTORS, isInsideMonacoEditor, isSafeAIStudioRetryButton } from './selectors';
import { sendMessageToAIStudio } from './sender';

export interface DomAIStudioAdapterOptions {
  doc?: Document;
  win?: Window;
  documentId?: string;
  debounceMs?: number;
  stabilityCheckMs?: number;
  /** Extra stability wait when an AI Studio turn has prose but no complete `gcb` block yet. */
  noEnvelopeGraceMs?: number;
  /** Extra stability wait when an unclosed `gcb` fence or partial GCB JSON block is still streaming. */
  streamingGcbGraceMs?: number;
  /** Extra stability wait when the visible prose is empty (e.g. thought-only turn or timestamp shell). */
  emptyReplyGraceMs?: number;
}

/**
 * Google AI Studio (`https://aistudio.google.com/*`) Platform Adapter.
 * - Covers both `/prompts/*` Chat routes and `/apps/*` Build routes
 * - Strictly excludes `.monaco-editor` so code editor buffers are never polluted
 * - Normalizes `/u/<n>/` multi-account route prefixes and `NEW_CHAT_ROUTES`
 * - Enforces Virtualized Scroll Positive Provenance Gate so historical DOM remounts never replay
 * - Protects against mid-stream premature `turn_completed` with `Generating code` awareness plus
 *   dedicated grace windows for empty/thought-only turns, partial GCB JSON, and prose-only pauses.
 */
export class DomAIStudioAdapter implements PlatformAdapter {
  private readonly doc: Document;
  private readonly win: Window;
  private readonly documentId: string;
  private readonly debounceMs: number;
  private readonly stabilityCheckMs: number;
  private readonly noEnvelopeGraceMs: number;
  private readonly streamingGcbGraceMs: number;
  private readonly emptyReplyGraceMs: number;

  private activeSubmissionCycle = false;
  private sawLiveGenerationSinceBaseline = false;
  private baselineAssistantText = '';
  private deliveredTurnContentSignatures = new Set<string>();
  private lastKnownConversationKey: string;

  constructor(opts: DomAIStudioAdapterOptions = {}) {
    this.doc = opts.doc ?? document;
    this.win = opts.win ?? window;
    this.documentId =
      opts.documentId ?? `aistudio-doc-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    this.debounceMs = opts.debounceMs ?? 60;
    this.stabilityCheckMs = opts.stabilityCheckMs ?? 500;
    this.noEnvelopeGraceMs =
      opts.noEnvelopeGraceMs ??
      (opts.stabilityCheckMs !== undefined ? Math.max(opts.stabilityCheckMs * 3, 60) : 2800);
    this.streamingGcbGraceMs =
      opts.streamingGcbGraceMs ??
      (opts.stabilityCheckMs !== undefined ? Math.max(opts.stabilityCheckMs * 4, 120) : 4500);
    this.emptyReplyGraceMs =
      opts.emptyReplyGraceMs ??
      (opts.stabilityCheckMs !== undefined ? Math.max(opts.stabilityCheckMs * 4, 120) : 3500);

    const initial = readAIStudioSnapshot(this.doc, this.win.location.href, this.documentId);
    this.lastKnownConversationKey = initial.conversationKey;
    this.recordMountedTurnsAsHistorical(initial);
  }

  private recordMountedTurnsAsHistorical(snap: ConversationSnapshot): void {
    this.baselineAssistantText = snap.text;
    const { assistantEls } = collectAIStudioTurns(this.doc);
    for (const el of assistantEls) {
      const txt = extractAssistantText(el);
      if (txt) {
        this.deliveredTurnContentSignatures.add(this.contentSignature(snap.conversationKey, txt));
      }
    }
  }

  private contentSignature(convKey: string, text: string): string {
    return `${convKey}||len=${text.length}||${text}`;
  }

  snapshotSync(): ConversationSnapshot {
    const { lastTurnRole: _ignored, ...snap } = readAIStudioSnapshot(
      this.doc,
      this.win.location.href,
      this.documentId,
    );
    return snap;
  }

  async snapshot(): Promise<ConversationSnapshot> {
    return this.snapshotSync();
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
    const { assistantEls } = collectAIStudioTurns(this.doc);
    const keepCount = Math.min(assistantEls.length, Math.max(0, snap.assistantTurnCount));
    for (let i = 0; i < keepCount; i += 1) {
      const el = assistantEls[i];
      const txt = el ? extractAssistantText(el) : '';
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
    this.activeSubmissionCycle = true;
    this.sawLiveGenerationSinceBaseline = false;
  }

  async send(
    text: string,
    expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
    options?: SendMessageOptions,
  ): Promise<SendReceipt> {
    const { receipt, baseline } = await sendMessageToAIStudio(this.doc, text, expected, {
      documentId: this.documentId,
      getHref: () => this.win.location.href,
      replaceDraft: options?.replaceDraft,
      attachment: options?.attachment,
      attachmentSettleTimeoutMs: options?.attachmentSettleTimeoutMs,
    });
    if (receipt.ok && baseline) {
      // Arm Positive Turn Provenance for this active submission cycle!
      this.recordMountedTurnsAsHistorical(baseline);
      this.baselineAssistantText = baseline.text;
      this.activeSubmissionCycle = true;
      this.sawLiveGenerationSinceBaseline = false;
    }
    return receipt;
  }

  async stopGeneration(): Promise<void> {
    const stopBtn = isRunButtonInStopState(this.doc);
    if (stopBtn && !stopBtn.disabled) {
      stopBtn.click();
    }
  }

  async retryLastTurn(options: RetryLastTurnOptions = {}): Promise<RetryLastTurnResult> {
    const snap = readAIStudioSnapshot(this.doc, this.win.location.href, this.documentId);
    if (snap.generating || snap.platformBlocked) {
      return {
        ok: false,
        method: 'not-found',
        reason: snap.platformBlocked ? 'Platform blocked' : 'Generation still active',
      };
    }

    for (const sel of AISTUDIO_SELECTORS.alertBanners) {
      const alerts = Array.from(this.doc.querySelectorAll<HTMLElement>(sel));
      for (const alertEl of alerts) {
        if (isInsideMonacoEditor(alertEl)) continue;
        const btn = Array.from(alertEl.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
          isSafeAIStudioRetryButton(b),
        );
        if (btn) {
          this.activeSubmissionCycle = true;
          this.sawLiveGenerationSinceBaseline = false;
          btn.click();
          return { ok: true, method: 'error-retry' };
        }
      }
    }

    const { userEls, assistantEls, lastTurnRole } = collectAIStudioTurns(this.doc);
    const baseCount = options.baselineAssistantCount ?? 0;
    const isPostBaselineModel =
      lastTurnRole === 'model' &&
      (snap.assistantTurnCount > baseCount ||
        (options.baselineAssistantKey !== undefined &&
          snap.assistantMessageKey !== null &&
          snap.assistantMessageKey !== options.baselineAssistantKey &&
          snap.assistantTurnCount >= Math.max(1, baseCount)));

    if (isPostBaselineModel) {
      const lastModel = assistantEls[assistantEls.length - 1];
      const redoBtn = lastModel
        ? Array.from(lastModel.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
            isSafeAIStudioRetryButton(b),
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
            isSafeAIStudioRetryButton(b),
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
    const maxDebounceWaitMs =
      this.debounceMs < 60
        ? Math.max(this.debounceMs * 2, 20)
        : this.debounceMs <= 100
          ? Math.max(this.debounceMs * 3, 180)
          : Math.max(this.debounceMs * 2, 240);

    const evaluateDom = () => {
      const fullSnap = readAIStudioSnapshot(this.doc, this.win.location.href, this.documentId);
      const { lastTurnRole, ...snap } = fullSnap;

      if (snap.conversationKey !== this.lastKnownConversationKey) {
        const prev = this.lastKnownConversationKey;
        this.lastKnownConversationKey = snap.conversationKey;
        // Transfer delivered signatures if upgrading from `conv:new` -> `aistudio:prompt:<id>` on first send!
        if (prev === 'conv:new' && this.activeSubmissionCycle) {
          const migrated = new Set<string>();
          for (const sig of this.deliveredTurnContentSignatures) {
            migrated.add(sig.replace(/^conv:new\|\|/, `${snap.conversationKey}||`));
          }
          this.deliveredTurnContentSignatures = migrated;
        } else {
          // Switching between two distinct saved prompts in SPA: disarm provenance & mark mounted history!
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
          reason: snap.error ?? 'AI Studio blocked or quota exceeded',
          ...(snap.platformBlockKind ? { blockKind: snap.platformBlockKind } : {}),
          snapshot: snap,
        });
        return;
      }

      listener({ type: 'snapshot', snapshot: snap });

      if (snap.generating) {
        this.sawLiveGenerationSinceBaseline = true;
      }

      // Virtualized Scroll Positive Provenance Gate:
      // NEVER treat virtual-scroll remounted history as a new turn unless:
      // (a) `send()` armed `activeSubmissionCycle`, OR
      // (b) live generation (`snap.generating === true`) was actively observed on this session!
      const hasPositiveProvenance =
        this.activeSubmissionCycle || this.sawLiveGenerationSinceBaseline;

      if (!hasPositiveProvenance) {
        this.recordMountedTurnsAsHistorical(snap);
        return;
      }

      const isStreamingGcb =
        (Boolean(snap.streamingGcbBlock) || hasUnclosedGcbFence(snap.text)) &&
        snap.gcbCodeBlocks.length === 0;
      const isEmptyVisibleReply = isSnapshotVisiblyEmpty(snap);
      const hasCandidatePayload =
        snap.text.length > 0 ||
        snap.gcbCodeBlocks.length > 0 ||
        Boolean(snap.hasResponseActions);

      // Latest visible turn MUST be a Model turn (not the User turn we just submitted!)
      const hasNewModelReply =
        lastTurnRole === 'model' &&
        hasCandidatePayload &&
        (snap.text !== this.baselineAssistantText ||
          snap.gcbCodeBlocks.length > 0 ||
          !this.deliveredTurnContentSignatures.has(
            this.contentSignature(snap.conversationKey, snap.text),
          ));

      const hasLiveThinkingOnly =
        lastTurnRole === 'model' && snap.generating && Boolean(snap.thinkingStatus);

      if (
        (hasNewModelReply || hasLiveThinkingOnly) &&
        (snap.generating || isStreamingGcb) &&
        (!isEmptyVisibleReply || snap.generating || isStreamingGcb)
      ) {
        listener({ type: 'turn_streaming', snapshot: snap });
      }

      if (!hasNewModelReply || snap.generating) {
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
        const recheckFull = readAIStudioSnapshot(this.doc, this.win.location.href, this.documentId);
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
            reason: recheck.error ?? 'AI Studio blocked or quota exceeded',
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
          recheckRole === 'model' &&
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
            // Disarm provenance cycle so any subsequent virtual-scroll DOM remounts cannot replay!
            this.activeSubmissionCycle = false;
            this.sawLiveGenerationSinceBaseline = false;
            listener({ type: 'turn_completed', snapshot: recheck });
          }
        } else if (!recheck.generating && recheckRole === 'model' && recheckHasPayload) {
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
          'class',
          'style',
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
