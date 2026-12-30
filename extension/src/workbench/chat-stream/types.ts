import {
  stripRenderedGcbBlocks,
  stripTrailingCodeSnippetLines,
} from '../../protocol/streaming-filter';
import {
  ActivityLogEntry,
  BackgroundJobRecord,
  SubagentSummaryRecord,
  TaskCheckpoint,
  ToolCallCardItem,
} from '../../storage/indexeddb';
import { WebModelPlatform } from '../../storage/preferences';
import { FleetJumpTarget } from '../inspector';
import { OptimisticPendingSend } from '../optimistic-send';
import { CollapsedAssistantReplyInfo } from '../timeline';

export interface ChatStreamStore {
  expandedChains: Set<string>;
  expandedProcessGroups: Set<string>;
  expandedUserMsgs: Set<string>;
  expandedDriftReplies: Set<string>;
  expandedSubagentInline: Set<string>;
  collapsedSubagentGroups: Set<string>;
  sanitizeProseCache: Map<string, string>;
}

export function createChatStreamStore(): ChatStreamStore {
  return {
    expandedChains: new Set<string>(),
    expandedProcessGroups: new Set<string>(),
    expandedUserMsgs: new Set<string>(),
    expandedDriftReplies: new Set<string>(),
    expandedSubagentInline: new Set<string>(),
    collapsedSubagentGroups: new Set<string>(),
    sanitizeProseCache: new Map<string, string>(),
  };
}

export interface CollapsedDriftFoldEntry {
  foldKey: string;
  round: number;
  timestampMs: number;
  sanitizedText: string;
  info: CollapsedAssistantReplyInfo;
}

export interface ChatStreamRenderContext {
  store: ChatStreamStore;
  streamInner: HTMLElement;
  checkpoint: TaskCheckpoint | null;
  subagents: SubagentSummaryRecord[];
  bgJobs: BackgroundJobRecord[];
  currentPlatform: WebModelPlatform;
  optimisticSends: readonly OptimisticPendingSend[];
  isAutoSending: boolean;
  isBoundConversationMismatch: boolean;
  render: () => void;
  onSelectQuickPrompt: (prompt: string) => void;
  onScheduleUserBubbleOverflowCheck: (
    content: HTMLElement,
    toggleBtn: HTMLButtonElement,
    bubble: HTMLElement,
  ) => void;
  onInspectToolItem: (item: ToolCallCardItem, fallbackLogs?: ActivityLogEntry[]) => void;
  onOpenDiffInspector: () => void;
  onSelectSubagentInFleet: (subagentId: string | null) => void;
  onShareTurn: (anchorTurnEl: HTMLElement, platformShort: string) => void;
  onJumpToFleetTask: (target: FleetJumpTarget) => void;
}

export function sanitizeAssistantProse(store: ChatStreamStore, raw: string): string {
  const cached = store.sanitizeProseCache.get(raw);
  if (cached !== undefined) return cached;
  const cleaned = stripTrailingCodeSnippetLines(stripRenderedGcbBlocks(raw)).trim();
  if (store.sanitizeProseCache.size >= 512) {
    const oldestKey = store.sanitizeProseCache.keys().next().value;
    if (oldestKey !== undefined) store.sanitizeProseCache.delete(oldestKey);
  }
  store.sanitizeProseCache.set(raw, cleaned);
  return cleaned;
}

export function formatShortTime(timestampMs: number): string {
  try {
    return new Date(timestampMs).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}
