import type { SubagentRoleName, ToolCallItem, ToolName, ToolResultItem } from '../protocol/schemas';
import type { LiveTaskSummary } from '../runtime-messages';
import type { SessionThreadSummary } from '../storage/history-sync';
import type { AgentStateName, SubagentSummaryRecord } from '../storage/indexeddb';
import type { WebModelPlatform } from '../storage/preferences';

export type FileLockDecisionAction = 'retry' | 'force_unlock' | 'skip_to_ai';

export interface FileLockEntry {
  path: string;
  ownerSessionId: string;
  workspaceId: string;
  folderLabel?: string | null;
}

export interface PendingFileLockBatchState {
  calls: ToolCallItem[];
  assistantMessageKey: string | null;
  assistantProse: string;
  completedResults: ToolResultItem[];
  spawnedGroups: Array<{ mode: 'parallel' | 'chain'; ids: string[] }>;
  readCount: number;
  editCount: number;
  cmdCount: number;
  subCount: number;
  failuresForGate: Array<{ toolName: string; code: string; message: string }>;
  blockedCallId: string;
}

export interface PendingFileLockConflict {
  callId: string;
  toolName: ToolName;
  operationId: string;
  workspaceId: string;
  folderLabel?: string | null;
  locks: FileLockEntry[];
  ownerSessionId: string;
  rawMessage: string;
  completedSummary?: string | null;
  remainingCallCount?: number;
  sourceSubagentId?: string;
  sourceSubagentTitle?: string;
  sourceSubagentRole?: SubagentRoleName;
  detectedAtMs: number;
  retryAttempts?: number;
  lastRetryMessage?: string | null;
  /** Serializable snapshot of the suspended tool batch (omitted when payload exceeds persistence cap). */
  batchState?: PendingFileLockBatchState;
}

export interface ResolveFileLockResult {
  resolved: boolean;
  stillLocked: boolean;
  releasedCount?: number;
  usedSessionCloseFallback?: boolean;
  message: string;
}

export interface ParsedFileLockPair {
  path: string;
  ownerSessionId: string;
}

export interface ResolvedLockOwnerInfo {
  ownerSessionId: string;
  baseSessionId: string;
  displayName: string;
  statusLabel: string;
  statusKind: 'running' | 'approval' | 'paused' | 'completed' | 'subagent' | 'stale';
  isActivelyRunning: boolean;
  isCurrentSubagent: boolean;
  subagentId?: string;
  switchTarget?: {
    platform: WebModelPlatform;
    conversationKey: string;
    route?: string;
    sessionTabId?: number;
  };
}

export interface LockOwnerGroup {
  ownerSessionId: string;
  owner: ResolvedLockOwnerInfo;
  entries: FileLockEntry[];
}

export const FILE_LOCK_SKIP_MARKER = '[文件锁冲突处理确认]';

const PRIMARY_LOCK_RE =
  /File\s+'([^']+)'\s+is\s+currently\s+locked\s+by\s+parallel\s+session\s+'([^']+)'/i;
const EXTRA_LOCK_BLOCK_RE = /\(also locked:\s*([^)]+)\)/i;
const EXTRA_LOCK_PAIR_RE = /'([^']+)'\s+by\s+'([^']+)'/g;
const SUBAGENT_SESSION_RE = /^sub-([a-z0-9]+)-([a-z0-9_-]+)-[a-z0-9]{4}$/i;

const ACTIVE_OWNER_STATES: ReadonlySet<AgentStateName> = new Set([
  'BINDING',
  'WAIT_AI',
  'PARSE',
  'APPROVAL',
  'EXECUTE',
  'WAIT_SUBAGENTS',
  'WAIT_JOBS',
  'CHECKPOINT',
  'SEND_RESULT',
  'STOPPING',
]);

export function normalizeLockRelPath(raw: string): string {
  return raw
    .replace(/\\/g, '/')
    .trim()
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+|\/+$/g, '');
}

export function stripCompanionFolderSessionSuffix(sessionId: string): string {
  const idx = sessionId.indexOf('::folder::');
  return idx >= 0 ? sessionId.slice(0, idx) : sessionId;
}

export function formatLockDisplayPath(entry: Pick<FileLockEntry, 'path' | 'folderLabel'>): string {
  const normalized = normalizeLockRelPath(entry.path) || entry.path;
  if (entry.folderLabel && entry.folderLabel.trim()) {
    return `${entry.folderLabel.trim()}/${normalized}`;
  }
  return normalized;
}

/**
 * Extracts parallel-session write lease lock conflicts from a Host RPC error.
 * Returns an empty array for ordinary `PATCH_CONFLICT` errors (such as `oldText` mismatch).
 */
export function parseFileLockError(
  err: { code?: string; message?: string } | null | undefined,
): ParsedFileLockPair[] {
  if (!err?.message) return [];
  if (err.code && err.code !== 'PATCH_CONFLICT') return [];

  const primary = PRIMARY_LOCK_RE.exec(err.message);
  if (!primary) return [];

  const out: ParsedFileLockPair[] = [];
  const seen = new Set<string>();
  const pushPair = (rawPath: string, rawOwner: string) => {
    const path = normalizeLockRelPath(rawPath);
    const ownerSessionId = rawOwner.trim();
    if (!path || !ownerSessionId) return;
    const key = `${path}::${ownerSessionId}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ path, ownerSessionId });
  };

  pushPair(primary[1] ?? '', primary[2] ?? '');

  const extraBlock = EXTRA_LOCK_BLOCK_RE.exec(err.message);
  if (extraBlock?.[1]) {
    EXTRA_LOCK_PAIR_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = EXTRA_LOCK_PAIR_RE.exec(extraBlock[1])) !== null) {
      pushPair(match[1] ?? '', match[2] ?? '');
    }
  }

  return out;
}

export function deduplicateFileLockEntries(entries: readonly FileLockEntry[]): FileLockEntry[] {
  const out: FileLockEntry[] = [];
  const seen = new Set<string>();
  for (const item of entries) {
    const path = normalizeLockRelPath(item.path);
    const ownerSessionId = item.ownerSessionId.trim();
    const workspaceId = item.workspaceId.trim();
    if (!path || !ownerSessionId) continue;
    const key = `${workspaceId}::${path}::${ownerSessionId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      path,
      ownerSessionId,
      workspaceId,
      ...(item.folderLabel ? { folderLabel: item.folderLabel } : {}),
    });
  }
  return out;
}

export function buildFileLockPauseReason(
  conflict: Pick<PendingFileLockConflict, 'locks' | 'ownerSessionId' | 'sourceSubagentId'>,
): string {
  const uniquePaths: string[] = [];
  const uniqueOwners: string[] = [];
  for (const item of conflict.locks) {
    const label = formatLockDisplayPath(item);
    if (!uniquePaths.includes(label)) uniquePaths.push(label);
    const baseOwner = stripCompanionFolderSessionSuffix(item.ownerSessionId);
    if (!uniqueOwners.includes(baseOwner)) uniqueOwners.push(baseOwner);
  }
  const firstPath = uniquePaths[0] ?? '目标文件';
  const pathText =
    uniquePaths.length > 1 ? `${firstPath} 等 ${uniquePaths.length} 个文件` : firstPath;
  const ownerFallback = stripCompanionFolderSessionSuffix(conflict.ownerSessionId);
  const ownerText =
    uniqueOwners.length > 1
      ? `${uniqueOwners[0]} 等 ${uniqueOwners.length} 个并行会话`
      : uniqueOwners[0] ?? ownerFallback;
  const subPrefix = conflict.sourceSubagentId ? `子代理 @${conflict.sourceSubagentId} 编辑 ` : '文件 ';
  return `${subPrefix}${pathText} 正被并行会话 ${ownerText} 锁定，已暂停等待你确认接下来操作`;
}

export function isUnknownRpcMethodError(err: unknown, methodName: string): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return msg.includes('Unknown RPC method') && msg.includes(methodName);
}

export function resolveLockOwnerSession(
  ownerSessionId: string,
  context: {
    activeTasks?: readonly LiveTaskSummary[];
    recentSessions?: readonly SessionThreadSummary[];
    currentSubagents?: readonly SubagentSummaryRecord[];
  },
): ResolvedLockOwnerInfo {
  const baseSessionId = stripCompanionFolderSessionSuffix(ownerSessionId.trim());

  // 1. Sibling subagent owned by the current session
  const ownSub = (context.currentSubagents ?? []).find(
    (sub) => sub.childSessionId === baseSessionId || sub.childSessionId === ownerSessionId,
  );
  if (ownSub) {
    const running =
      ownSub.status === 'running' ||
      ownSub.status === 'queued' ||
      ownSub.status === 'waiting_approval';
    const statusLabel =
      ownSub.status === 'waiting_approval'
        ? `等待审批 · R${ownSub.round}`
        : ownSub.status === 'running'
          ? `运行中 · R${ownSub.round}`
          : ownSub.status === 'queued'
            ? '排队中'
            : ownSub.status === 'paused'
              ? '已暂停'
              : ownSub.status === 'completed'
                ? '已完成'
                : '已停止';
    return {
      ownerSessionId,
      baseSessionId,
      displayName: ownSub.title ? `子代理 @${ownSub.subagentId}（${ownSub.title}）` : `子代理 @${ownSub.subagentId}`,
      statusLabel,
      statusKind: running ? (ownSub.status === 'waiting_approval' ? 'approval' : 'running') : 'subagent',
      isActivelyRunning: running,
      isCurrentSubagent: true,
      subagentId: ownSub.subagentId,
    };
  }

  // 2. Live top-level task across open browser tabs
  const liveExact = (context.activeTasks ?? []).find((t) => t.sessionId === baseSessionId);
  if (liveExact) {
    const isRunning = ACTIVE_OWNER_STATES.has(liveExact.state);
    const isApproval = Boolean(liveExact.hasPendingApproval) || liveExact.state === 'APPROVAL';
    const statusLabel = isApproval
      ? `等待审批 · R${liveExact.round}`
      : liveExact.hasPendingFileLock
        ? `文件锁定暂停 · R${liveExact.round}`
        : isRunning
          ? `运行中 · R${liveExact.round}`
          : liveExact.state === 'PAUSED'
            ? `已暂停 · R${liveExact.round}`
            : liveExact.state === 'COMPLETED'
              ? '已完成'
              : '已中断';
    return {
      ownerSessionId,
      baseSessionId,
      displayName: liveExact.title || liveExact.projectName || baseSessionId,
      statusLabel,
      statusKind: isApproval
        ? 'approval'
        : isRunning
          ? 'running'
          : liveExact.state === 'COMPLETED'
            ? 'completed'
            : 'paused',
      isActivelyRunning: isRunning,
      isCurrentSubagent: false,
      switchTarget: {
        platform: liveExact.platform,
        conversationKey: liveExact.conversationKey,
        route: liveExact.route,
        sessionTabId: liveExact.tabId,
      },
    };
  }

  // 3. Recent persisted session thread
  const recentExact = (context.recentSessions ?? []).find((s) => s.sessionId === baseSessionId);
  if (recentExact) {
    const isRunning = ACTIVE_OWNER_STATES.has(recentExact.state);
    const statusLabel = isRunning
      ? `运行中 · R${recentExact.round}`
      : recentExact.state === 'PAUSED'
        ? `已暂停 · R${recentExact.round}`
        : recentExact.state === 'COMPLETED'
          ? '已完成（锁可能尚未释放）'
          : '已中断';
    return {
      ownerSessionId,
      baseSessionId,
      displayName: recentExact.title || recentExact.projectName || baseSessionId,
      statusLabel,
      statusKind: isRunning
        ? 'running'
        : recentExact.state === 'COMPLETED'
          ? 'completed'
          : 'paused',
      isActivelyRunning: isRunning,
      isCurrentSubagent: false,
      switchTarget: {
        platform: recentExact.platform,
        conversationKey: recentExact.conversationKey,
        route: recentExact.route,
        ...(typeof recentExact.tabId === 'number' ? { sessionTabId: recentExact.tabId } : {}),
      },
    };
  }

  // 4. Child subagent belonging to another parallel session (`sub-<shortParent8>-<subId>-<rand4>`)
  const subMatch = SUBAGENT_SESSION_RE.exec(baseSessionId);
  if (subMatch) {
    const parentShort = subMatch[1] ?? '';
    const subId = subMatch[2] ?? 'worker';
    const parentPrefix = `s-${parentShort}`;
    const parentLive = (context.activeTasks ?? []).find(
      (t) => t.sessionId.startsWith(parentPrefix) || t.sessionId.replace(/^s-/, '').startsWith(parentShort),
    );
    if (parentLive) {
      const isRunning = ACTIVE_OWNER_STATES.has(parentLive.state);
      const parentTitle = parentLive.title || parentLive.projectName || parentLive.sessionId;
      return {
        ownerSessionId,
        baseSessionId,
        displayName: `${parentTitle} 的子代理 @${subId}`,
        statusLabel: isRunning ? `主任务运行中 · R${parentLive.round}` : `主任务已暂停 · R${parentLive.round}`,
        statusKind: isRunning ? 'running' : 'paused',
        isActivelyRunning: isRunning,
        isCurrentSubagent: false,
        subagentId: subId,
        switchTarget: {
          platform: parentLive.platform,
          conversationKey: parentLive.conversationKey,
          route: parentLive.route,
          sessionTabId: parentLive.tabId,
        },
      };
    }
    const parentRecent = (context.recentSessions ?? []).find(
      (s) => s.sessionId.startsWith(parentPrefix) || s.sessionId.replace(/^s-/, '').startsWith(parentShort),
    );
    if (parentRecent) {
      const parentTitle = parentRecent.title || parentRecent.projectName || parentRecent.sessionId;
      return {
        ownerSessionId,
        baseSessionId,
        displayName: `${parentTitle} 的子代理 @${subId}`,
        statusLabel: parentRecent.state === 'COMPLETED' ? '主任务已完成' : '主任务已暂停',
        statusKind: parentRecent.state === 'COMPLETED' ? 'completed' : 'paused',
        isActivelyRunning: false,
        isCurrentSubagent: false,
        subagentId: subId,
        switchTarget: {
          platform: parentRecent.platform,
          conversationKey: parentRecent.conversationKey,
          route: parentRecent.route,
          ...(typeof parentRecent.tabId === 'number' ? { sessionTabId: parentRecent.tabId } : {}),
        },
      };
    }
  }

  return {
    ownerSessionId,
    baseSessionId,
    displayName: baseSessionId,
    statusLabel: '未找到活跃会话（可能为残留锁）',
    statusKind: 'stale',
    isActivelyRunning: false,
    isCurrentSubagent: false,
  };
}

export function groupFileLocksByOwner(
  locks: readonly FileLockEntry[],
  context: {
    activeTasks?: readonly LiveTaskSummary[];
    recentSessions?: readonly SessionThreadSummary[];
    currentSubagents?: readonly SubagentSummaryRecord[];
  },
): LockOwnerGroup[] {
  const groups = new Map<string, LockOwnerGroup>();
  for (const entry of locks) {
    const baseKey = stripCompanionFolderSessionSuffix(entry.ownerSessionId.trim());
    let group = groups.get(baseKey);
    if (!group) {
      group = {
        ownerSessionId: entry.ownerSessionId,
        owner: resolveLockOwnerSession(entry.ownerSessionId, context),
        entries: [],
      };
      groups.set(baseKey, group);
    }
    group.entries.push(entry);
  }
  return Array.from(groups.values());
}
