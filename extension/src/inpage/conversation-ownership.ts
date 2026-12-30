import type { AccountIdentity } from '../adapter/common/account';
import type { AdapterEvent, ConversationSnapshot } from '../adapter/common/types';
import type {
  ConversationOwnershipCheckMessage,
  ConversationOwnershipCheckResponse,
} from '../runtime-messages';
import type { InPageWorkbenchHostHandle } from './workbench-host';

export function isSnapshotRequiringOwnershipCheck(
  snap: Pick<
    ConversationSnapshot,
    'conversationKey' | 'generating' | 'userTurnCount' | 'assistantTurnCount'
  >,
): boolean {
  return (
    snap.conversationKey !== 'conv:new' ||
    Boolean(snap.generating || snap.userTurnCount > 0 || snap.assistantTurnCount > 0)
  );
}

export interface InPageConversationOwnershipOptions {
  workbench: InPageWorkbenchHostHandle;
  readSnapshot: () => ConversationSnapshot;
  /** Optional cheap URL-only conversation key reader so periodic polling avoids full DOM snapshots. */
  readConversationKeyFromUrl?: () => string;
  readAccount?: () => AccountIdentity;
  checkOwnership: (
    req: ConversationOwnershipCheckMessage,
  ) => Promise<ConversationOwnershipCheckResponse | null | undefined>;
  isContextValid: () => boolean;
  initialSnapshot?: ConversationSnapshot;
  win?: Window;
  retryDelayMs?: number;
}

export interface InPageConversationOwnershipController {
  handleAdapterEvent(event: AdapterEvent): void;
  handlePageSupported(): void;
  checkRouteIfChanged(): void;
  applyPushResult(params: {
    conversationKey: string;
    isExternal: boolean;
    allowAutoRestore?: boolean;
  }): void;
  dispose(): void;
}

/**
 * Keeps the in-page workbench's external-conversation auto-minimize gate synchronized with
 * background GCB session ownership across initial loads, SPA navigations, native starts on
 * `/app` or `/prompts/new_chat`, `/usage` transitions, and delayed host-history restores.
 */
export function createInPageConversationOwnershipController(
  options: InPageConversationOwnershipOptions,
): InPageConversationOwnershipController {
  const win = options.win ?? window;
  const retryDelayMs = Math.max(50, options.retryDelayMs ?? 450);

  const initialSnap = options.initialSnapshot ?? options.readSnapshot();
  let lastSeenConvKey = initialSnap.conversationKey;
  let lastObservedNewChatStarted =
    initialSnap.conversationKey === 'conv:new' && isSnapshotRequiringOwnershipCheck(initialSnap);
  let lastResolvedConvKey: string | null = isSnapshotRequiringOwnershipCheck(initialSnap)
    ? null
    : initialSnap.conversationKey;
  let checkSeq = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearRetryTimer = () => {
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const scheduleRetry = (targetKey: string, nextAttempt: number) => {
    clearRetryTimer();
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (disposed || !options.isContextValid()) return;
      const liveSnap = options.readSnapshot();
      if (liveSnap.conversationKey === targetKey && isSnapshotRequiringOwnershipCheck(liveSnap)) {
        verifySnapshot(liveSnap, nextAttempt);
      }
    }, retryDelayMs);
  };

  const verifySnapshot = (snap: ConversationSnapshot, attempt = 0): void => {
    clearRetryTimer();
    if (disposed || !options.isContextValid()) return;
    checkSeq += 1;
    const seq = checkSeq;
    const targetKey = snap.conversationKey;

    const req: ConversationOwnershipCheckMessage = {
      channel: 'gcb:check-conversation-ownership',
      conversationKey: snap.conversationKey,
      documentId: snap.documentId,
      generating: snap.generating,
      userTurnCount: snap.userTurnCount,
      assistantTurnCount: snap.assistantTurnCount,
      ...(options.readAccount ? { accountIdentity: options.readAccount() } : {}),
    };

    void Promise.resolve(options.checkOwnership(req))
      .then((resp) => {
        if (disposed || !options.isContextValid() || seq !== checkSeq) return;
        const liveConvKey = options.readConversationKeyFromUrl
          ? options.readConversationKeyFromUrl()
          : options.readSnapshot().conversationKey;
        if (liveConvKey !== targetKey) return;
        if (resp?.ok && typeof resp.isExternal === 'boolean') {
          lastResolvedConvKey = targetKey;
          if (resp.isExternal) {
            options.workbench.setConversationAutoOpenState('external', {
              conversationKey: targetKey,
            });
          } else {
            options.workbench.setConversationAutoOpenState('allowed', {
              conversationKey: targetKey,
              allowAutoRestore: true,
            });
          }
          return;
        }
        if (attempt < 1) {
          scheduleRetry(targetKey, attempt + 1);
        }
      })
      .catch(() => {
        if (disposed || !options.isContextValid() || seq !== checkSeq) return;
        if (attempt < 1) {
          scheduleRetry(targetKey, attempt + 1);
        }
      });
  };

  const handleConversationTransition = (snap: ConversationSnapshot): void => {
    lastSeenConvKey = snap.conversationKey;
    lastObservedNewChatStarted =
      snap.conversationKey === 'conv:new' && isSnapshotRequiringOwnershipCheck(snap);

    if (isSnapshotRequiringOwnershipCheck(snap)) {
      lastResolvedConvKey = null;
      options.workbench.setConversationAutoOpenState('pending', {
        conversationKey: snap.conversationKey,
      });
      verifySnapshot(snap);
      return;
    }

    clearRetryTimer();
    checkSeq += 1;
    const prevState = options.workbench.getConversationAutoOpenState();
    lastResolvedConvKey = snap.conversationKey;
    options.workbench.setConversationAutoOpenState('allowed', {
      conversationKey: snap.conversationKey,
      allowAutoRestore: prevState !== 'external',
    });
  };

  const checkRouteIfChanged = (): void => {
    if (disposed || !options.isContextValid()) return;
    // Fast O(1) URL check: avoid a full DOM `readSnapshot()` every 1.2s when staying on an existing thread.
    if (options.readConversationKeyFromUrl) {
      const urlKey = options.readConversationKeyFromUrl();
      if (urlKey === lastSeenConvKey && urlKey !== 'conv:new') {
        return;
      }
    }
    const snap = options.readSnapshot();
    if (snap.conversationKey !== lastSeenConvKey) {
      handleConversationTransition(snap);
      return;
    }
    if (snap.conversationKey === 'conv:new') {
      const started = isSnapshotRequiringOwnershipCheck(snap);
      if (started && !lastObservedNewChatStarted) {
        lastObservedNewChatStarted = true;
        lastResolvedConvKey = null;
        verifySnapshot(snap);
      } else if (!started && lastObservedNewChatStarted) {
        lastObservedNewChatStarted = false;
        clearRetryTimer();
        checkSeq += 1;
        const prevState = options.workbench.getConversationAutoOpenState();
        lastResolvedConvKey = 'conv:new';
        options.workbench.setConversationAutoOpenState('allowed', {
          conversationKey: 'conv:new',
          allowAutoRestore: prevState !== 'external',
        });
      }
    }
  };

  const onNavEvent = () => {
    checkRouteIfChanged();
  };
  win.addEventListener('popstate', onNavEvent);
  win.addEventListener('hashchange', onNavEvent);

  if (isSnapshotRequiringOwnershipCheck(initialSnap)) {
    verifySnapshot(initialSnap);
  }

  return {
    handleAdapterEvent(event: AdapterEvent) {
      if (disposed || !options.isContextValid()) return;
      const snap = event.snapshot;
      if (event.type === 'route_changed' || snap.conversationKey !== lastSeenConvKey) {
        handleConversationTransition(snap);
        return;
      }
      if (snap.conversationKey === 'conv:new') {
        const started = isSnapshotRequiringOwnershipCheck(snap);
        if (started && !lastObservedNewChatStarted) {
          lastObservedNewChatStarted = true;
          lastResolvedConvKey = null;
          verifySnapshot(snap);
        } else if (!started && lastObservedNewChatStarted) {
          lastObservedNewChatStarted = false;
          clearRetryTimer();
          checkSeq += 1;
          const prevState = options.workbench.getConversationAutoOpenState();
          lastResolvedConvKey = 'conv:new';
          options.workbench.setConversationAutoOpenState('allowed', {
            conversationKey: 'conv:new',
            allowAutoRestore: prevState !== 'external',
          });
        }
      }
    },

    handlePageSupported() {
      if (disposed || !options.isContextValid()) return;
      const snap = options.readSnapshot();
      if (snap.conversationKey !== lastSeenConvKey) {
        handleConversationTransition(snap);
        return;
      }
      if (isSnapshotRequiringOwnershipCheck(snap)) {
        if (lastResolvedConvKey !== snap.conversationKey) {
          options.workbench.setConversationAutoOpenState('pending', {
            conversationKey: snap.conversationKey,
          });
          verifySnapshot(snap);
        }
        return;
      }
      if (lastResolvedConvKey !== snap.conversationKey) {
        const prevState = options.workbench.getConversationAutoOpenState();
        lastResolvedConvKey = snap.conversationKey;
        options.workbench.setConversationAutoOpenState('allowed', {
          conversationKey: snap.conversationKey,
          allowAutoRestore: prevState !== 'external',
        });
      }
    },

    checkRouteIfChanged,

    applyPushResult(params: {
      conversationKey: string;
      isExternal: boolean;
      allowAutoRestore?: boolean;
    }) {
      if (disposed || !options.isContextValid()) return;
      const liveConvKey = options.readConversationKeyFromUrl
        ? options.readConversationKeyFromUrl()
        : options.readSnapshot().conversationKey;
      if (liveConvKey !== params.conversationKey) return;
      clearRetryTimer();
      checkSeq += 1;
      lastSeenConvKey = params.conversationKey;
      lastResolvedConvKey = params.conversationKey;
      if (params.isExternal) {
        options.workbench.setConversationAutoOpenState('external', {
          conversationKey: params.conversationKey,
        });
      } else {
        options.workbench.setConversationAutoOpenState('allowed', {
          conversationKey: params.conversationKey,
          allowAutoRestore: params.allowAutoRestore !== false,
        });
      }
    },

    dispose() {
      disposed = true;
      clearRetryTimer();
      win.removeEventListener('popstate', onNavEvent);
      win.removeEventListener('hashchange', onNavEvent);
    },
  };
}
