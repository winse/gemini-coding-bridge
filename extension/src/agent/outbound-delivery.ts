import type { ConversationSnapshot } from '../adapter/common/types';
import { userTurnMatchesPayload } from '../adapter/common/payload';
import type { TaskCheckpoint } from '../storage/indexeddb';
import { computeBackoffDelayMs } from './retry-policy';
import { matchesGcbOutboundIdentity } from './turn-helpers';

/** Verify the same conversation, request and optional replacement text before any send or retry. */
export function isOutboundDelivered(
  snapshot: ConversationSnapshot | null,
  checkpoint: TaskCheckpoint,
  text: string,
  attachmentStub: string | null,
  replaceDraft = false,
): snapshot is ConversationSnapshot {
  const { binding } = checkpoint;
  return Boolean(
    snapshot &&
    snapshot.documentId === binding.documentId &&
    (binding.conversationKey === 'conv:new' || snapshot.conversationKey === binding.conversationKey) &&
    snapshot.draft.length === 0 &&
    matchesGcbOutboundIdentity(snapshot.lastUserText, {
      sessionId: checkpoint.sessionId,
      requestId: checkpoint.pendingNextRequestId ?? checkpoint.requestId,
      round: checkpoint.pendingNextRound ?? checkpoint.round,
    }) &&
    (!replaceDraft || userTurnMatchesPayload(snapshot.lastUserText, text) ||
      (attachmentStub && userTurnMatchesPayload(snapshot.lastUserText, attachmentStub))),
  );
}

export function sendRetryDelay(
  attempt: number, retryAfterMs: number | null, baseDelayMs: number, maxDelayMs: number,
  randomFn?: () => number,
): number {
  return retryAfterMs !== null
    ? Math.min(maxDelayMs, retryAfterMs)
    : computeBackoffDelayMs(attempt, { baseDelayMs, maxDelayMs, randomFn });
}
