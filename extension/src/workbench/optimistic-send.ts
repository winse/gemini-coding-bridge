import { BridgeDashboardState } from '../runtime-messages';
import { ChatMessage } from '../storage/indexeddb';
import { isNewConversationKey } from '../storage/conversation-model';

export const OPTIMISTIC_CHAT_MSG_PREFIX = 'opt-msg-';

export type OptimisticSendKind = 'message' | 'steering' | 'followup';

export interface OptimisticPendingSend {
  id: string;
  kind: OptimisticSendKind;
  text: string;
  timestampMs: number;
  originSessionId: string | null;
  originConversationKey: string | null;
  originTabId: number | null;
  baselineMessageCount: number;
  baselineFollowUpCount: number;
  platformShort: string;
  /** True when submitting from an idle external conversation (opens a new Workbench tab). */
  opensNewTab?: boolean;
}

export function isOptimisticChatMessageId(id: string | undefined | null): boolean {
  return typeof id === 'string' && id.startsWith(OPTIMISTIC_CHAT_MSG_PREFIX);
}

export function normalizeOptimisticMatchText(text: string): string {
  return text.replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
}

function messageMatchesOptimisticText(msg: ChatMessage, targetNorm: string): boolean {
  if (msg.role !== 'user' || !targetNorm) return false;
  for (let i = 0; i < msg.parts.length; i += 1) {
    const part = msg.parts[i]!;
    if (
      (part.kind === 'text' || part.kind === 'steering') &&
      normalizeOptimisticMatchText(part.text) === targetNorm
    ) {
      return true;
    }
  }
  return false;
}

export function isOptimisticSendConfirmedByState(
  entry: OptimisticPendingSend,
  state: BridgeDashboardState | null | undefined,
): boolean {
  const cp = state?.checkpoint;
  if (!cp) return false;

  const targetNorm = normalizeOptimisticMatchText(entry.text);
  if (!targetNorm) return true;

  const msgs = cp.messages ?? [];
  const sameSession = Boolean(entry.originSessionId && cp.sessionId === entry.originSessionId);
  const msgScanStart = sameSession ? Math.min(entry.baselineMessageCount, msgs.length) : 0;

  if (entry.kind === 'followup') {
    const queue = cp.followUpQueue ?? [];
    const queueScanStart = sameSession
      ? Math.min(entry.baselineFollowUpCount, queue.length)
      : 0;
    for (let i = queueScanStart; i < queue.length; i += 1) {
      if (normalizeOptimisticMatchText(queue[i]!.text) === targetNorm) {
        return true;
      }
    }
    // Also confirmed if the active turn finished and already drained the follow-up into `cp.messages`.
    for (let i = msgScanStart; i < msgs.length; i += 1) {
      if (messageMatchesOptimisticText(msgs[i]!, targetNorm)) {
        return true;
      }
    }
    return false;
  }

  for (let i = msgScanStart; i < msgs.length; i += 1) {
    if (messageMatchesOptimisticText(msgs[i]!, targetNorm)) {
      return true;
    }
  }

  return false;
}

export function shouldDropOptimisticSendOnContextChange(
  entry: OptimisticPendingSend,
  state: BridgeDashboardState | null | undefined,
): boolean {
  if (!state) return false;

  const nextTabId = state.activeTabGemini?.tabId ?? state.checkpoint?.binding.tabId ?? null;
  const nextConvKey =
    state.activeTabGemini?.conversationKey ?? state.checkpoint?.binding.conversationKey ?? null;
  const nextSessionId = state.checkpoint?.sessionId ?? null;

  // User switched to another tab (unless this send intentionally opened a new tab).
  if (
    !entry.opensNewTab &&
    entry.originTabId !== null &&
    nextTabId !== null &&
    nextTabId !== entry.originTabId
  ) {
    return true;
  }

  // User navigated away from a concrete conversation to a different conversation.
  if (
    !entry.opensNewTab &&
    entry.originConversationKey &&
    !isNewConversationKey(entry.originConversationKey) &&
    nextConvKey &&
    nextConvKey !== entry.originConversationKey
  ) {
    return true;
  }

  // User explicitly reset an existing session back to empty.
  if (entry.originSessionId !== null && nextSessionId === null) {
    return true;
  }

  // Starting from a blank new chat, user clicked into another concrete conversation with no active session for our send.
  if (
    !entry.opensNewTab &&
    entry.originSessionId === null &&
    isNewConversationKey(entry.originConversationKey) &&
    nextConvKey &&
    !isNewConversationKey(nextConvKey) &&
    nextSessionId === null
  ) {
    return true;
  }

  return false;
}

export function reconcileOptimisticSends(
  entries: readonly OptimisticPendingSend[],
  state: BridgeDashboardState | null | undefined,
): OptimisticPendingSend[] {
  if (entries.length === 0) return [];
  const remaining: OptimisticPendingSend[] = [];
  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (
      isOptimisticSendConfirmedByState(entry, state) ||
      shouldDropOptimisticSendOnContextChange(entry, state)
    ) {
      continue;
    }
    remaining.push(entry);
  }
  return remaining;
}

export function buildOptimisticChatMessage(
  entry: OptimisticPendingSend,
  round: number,
): ChatMessage {
  return {
    id: entry.id,
    role: 'user',
    round,
    timestampMs: entry.timestampMs,
    parts: [
      entry.kind === 'steering'
        ? { kind: 'steering', text: entry.text }
        : { kind: 'text', text: entry.text },
    ],
  };
}
