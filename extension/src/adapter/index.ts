import { readDomSnapshot } from './reader';
import { GEMINI_SELECTORS, queryFirstVisible } from './selectors';
import { sendMessageToGemini } from './sender';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  PlatformAdapter,
  SendReceipt,
} from './types';

export interface DomGeminiAdapterOptions {
  doc?: Document;
  win?: Window;
  documentId?: string;
  debounceMs?: number;
  stabilityCheckMs?: number;
  cloudStabilityCheckMs?: number;
}

export class DomGeminiAdapter implements PlatformAdapter {
  private readonly doc: Document;
  private readonly win: Window;
  private readonly documentId: string;
  private readonly debounceMs: number;
  private readonly stabilityCheckMs: number;
  private readonly cloudStabilityCheckMs: number;

  private baselineAssistantCount = 0;
  private baselineAssistantKey: string | null = null;
  private lastDeliveredTurnSignature: string | null = null;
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

    const initial = readDomSnapshot(this.doc, this.win.location.href, this.documentId);
    this.baselineAssistantCount = initial.assistantTurnCount;
    this.baselineAssistantKey = initial.assistantMessageKey;
    this.lastKnownConversationKey = initial.conversationKey;
  }

  async snapshot(): Promise<ConversationSnapshot> {
    return readDomSnapshot(this.doc, this.win.location.href, this.documentId);
  }

  markTurnBaseline(snap: ConversationSnapshot): void {
    this.baselineAssistantCount = snap.assistantTurnCount;
    this.baselineAssistantKey = snap.assistantMessageKey;
    this.lastDeliveredTurnSignature = null;
    this.lastNotifiedNativeConfirmSig = null;
    this.sawCloudActivityInCurrentTurn = false;
  }

  async send(
    text: string,
    expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
  ): Promise<SendReceipt> {
    const receipt = await sendMessageToGemini(this.doc, text, expected, {
      documentId: this.documentId,
      getHref: () => this.win.location.href,
    });
    if (receipt.ok) {
      this.baselineAssistantCount = receipt.assistantBaselineCount;
      this.baselineAssistantKey = receipt.assistantBaselineKey;
      this.lastDeliveredTurnSignature = null;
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

      if (
        hasNewReply &&
        snap.text.length > 0 &&
        (snap.generating || (hasUnclosedGcbFence(snap.text) && snap.gcbCodeBlocks.length === 0))
      ) {
        listener({ type: 'turn_streaming', snapshot: snap });
      }

      if (!hasNewReply || snap.generating || snap.text.length === 0) {
        candidateText = null;
        if (stabilityTimer) {
          clearTimeout(stabilityTimer);
          stabilityTimer = null;
        }
        return;
      }

      if (hasUnclosedGcbFence(snap.text) && snap.gcbCodeBlocks.length === 0) {
        return;
      }

      const turnSig = `${snap.conversationKey}|${snap.assistantTurnCount}|${snap.assistantMessageKey}|${snap.text}`;
      if (turnSig === this.lastDeliveredTurnSignature) {
        return;
      }

      candidateText = snap.text;
      if (stabilityTimer) {
        clearTimeout(stabilityTimer);
      }

      const effectiveWaitMs = this.sawCloudActivityInCurrentTurn
        ? this.cloudStabilityCheckMs
        : this.stabilityCheckMs;

      stabilityTimer = setTimeout(() => {
        const recheck = readDomSnapshot(this.doc, this.win.location.href, this.documentId);
        if (
          !recheck.generating &&
          !recheck.nativeConfirmationPending &&
          recheck.text === candidateText &&
          recheck.conversationKey === snap.conversationKey
        ) {
          const confirmedSig = `${recheck.conversationKey}|${recheck.assistantTurnCount}|${recheck.assistantMessageKey}|${recheck.text}`;
          if (confirmedSig !== this.lastDeliveredTurnSignature) {
            this.lastDeliveredTurnSignature = confirmedSig;
            this.sawCloudActivityInCurrentTurn = false;
            listener({ type: 'turn_completed', snapshot: recheck });
          }
        }
      }, effectiveWaitMs);
    };

    const scheduleCheck = () => {
      if (debounceTimer) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(evaluateDom, this.debounceMs);
    };

    const observer = new MutationObserver(scheduleCheck);
    const rootNode = this.doc.body ?? this.doc.documentElement;
    if (rootNode) {
      observer.observe(rootNode, {
        childList: true,
        subtree: true,
        characterData: true,
        attributes: true,
        attributeFilter: ['aria-busy', 'disabled', 'data-streaming', 'data-generating', 'data-status'],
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
