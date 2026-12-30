import { ConversationBinding } from '../adapter/common/types';
import type { PendingFileLockConflict } from '../agent/file-lock';
import { PermissionMode, ToolPreviewInfo } from '../native/client';
import { SubagentRoleName, ToolResultItem } from '../protocol/schemas';
import { StreamingGcbPreview } from '../protocol/streaming-filter';
import { ApprovalPolicy, WebModelPlatform } from './preferences';
import { ProjectFolderRef } from './projects';

export type AgentStateName =
  | 'IDLE'
  | 'BINDING'
  | 'WAIT_AI'
  | 'PARSE'
  | 'APPROVAL'
  | 'EXECUTE'
  | 'WAIT_SUBAGENTS'
  | 'WAIT_JOBS'
  | 'CHECKPOINT'
  | 'SEND_RESULT'
  | 'PAUSED'
  | 'STOPPING'
  | 'COMPLETED'
  | 'FAILED';

export interface TrackedOperation {
  operationId: string;
  callId: string;
  toolName: string;
  status: 'PENDING' | 'IN_FLIGHT' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN';
  summary: string;
  result?: ToolResultItem;
}

export interface ActivityLogEntry {
  id?: string;
  timestampMs: number;
  round: number;
  kind: 'info' | 'tool' | 'approval' | 'error' | 'protocol';
  summary: string;
  detail?: string;
  toolName?: string;
  status?: 'ok' | 'error' | 'pending' | 'rejected';
  durationMs?: number;
  exitCode?: number | null;
  commandLine?: string;
  targetPaths?: string[];
  argsJson?: string;
  stdout?: string;
  stderr?: string;
  diff?: string;
  rawOutputJson?: string;
  subagentId?: string;
  compactionLabel?: string;
}

export interface ToolCallCardItem {
  id: string;
  logId?: string;
  toolName: string;
  summary: string;
  status: 'running' | 'ok' | 'error' | 'rejected';
  durationMs?: number;
  exitCode?: number | null;
  addedLines?: number;
  removedLines?: number;
  commandLine?: string;
  targetPaths?: string[];
  compactionLabel?: string;
}

export type SubagentRunStatus =
  | 'queued'
  | 'running'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'paused'
  | 'stopped';

export interface SubagentSummaryRecord {
  subagentId: string;
  canonicalPath: string;
  parentSessionId: string;
  childSessionId: string;
  role: SubagentRoleName;
  title: string;
  prompt: string;
  isolation: 'shared' | 'worktree';
  scopePaths?: string[];
  worktreeWorkspaceId?: string;
  worktreeDiff?: string;
  worktreeApplied?: boolean;
  worktreeDiscarded?: boolean;
  workerTabId?: number;
  conversationKey?: string;
  nativeConfirmationPending?: string | null;
  status: SubagentRunStatus;
  round: number;
  maxRounds: number;
  currentActivity: string;
  summary: string | null;
  errorMessage?: string | null;
  readFiles?: string[];
  modifiedFiles: string[];
  /** V6 P2.3: Cumulative UTF-8 bytes injected across turns in this session (for degradation warning). */
  cumulativeInjectedBytes?: number;
  /** V6 P2.3: Most recent turn Time-To-First-Token in milliseconds. */
  lastTurnTtftMs?: number;
  /** V6 P2.3: Running average Time-To-First-Token in milliseconds across turns. */
  avgTtftMs?: number;
  /** V6 P2.3: Number of TTFT samples recorded in this session. */
  ttftSampleCount?: number;
  testStatus: 'not_run' | 'pending_retest' | 'passed' | 'failed' | 'unknown';
  startedAtMs: number;
  finishedAtMs?: number;
  messages: ChatMessage[];
  logs: ActivityLogEntry[];
}

export interface BackgroundJobRecord {
  jobId: string;
  sessionId: string;
  workspaceId: string;
  commandLine: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  exitCode: number | null;
  startedAtMs: number;
  durationMs: number;
  stdout: string;
  stderr: string;
  stdoutCursor: number;
  stderrCursor: number;
  compactionLabel?: string;
  folderLabel?: string | null;
  pid?: number | null;
  totalStdoutBytes?: number;
  totalStderrBytes?: number;
  lastPolledAtMs?: number;
  lastOutputAtMs?: number;
  pollCount?: number;
  statusMessage?: string | null;
}

export type ChatMessagePart =
  | { kind: 'text'; text: string }
  | { kind: 'tool_chain'; items: ToolCallCardItem[] }
  | { kind: 'tool_card'; item: ToolCallCardItem }
  | {
      kind: 'subagent_group';
      mode: 'parallel' | 'chain';
      subagentIds: string[];
    }
  | { kind: 'steering'; text: string }
  | {
      kind: 'walkthrough';
      summary: string;
      modifiedFiles: string[];
      testStatus: 'not_run' | 'pending_retest' | 'passed' | 'failed' | 'unknown';
      rounds: number;
    }
  | {
      kind: 'model_switch';
      fromModel: string;
      toModel: string;
    };

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  round: number;
  timestampMs: number;
  parts: ChatMessagePart[];
  /** True when this assistant text was preserved from a turn whose protocol envelope triggered drift recovery/error. */
  isDriftRecoveryProse?: boolean;
  /** Original GCB session ID that produced this message (preserved across multi-session merges). */
  originSessionId?: string;
  /** Original GCB round number within `originSessionId` (preserved across cumulative renumbering). */
  originRound?: number;
  /** Stable DOM message key when reconstructed/backfilled from the rendered page transcript. */
  domMessageKey?: string;
}

export interface PendingApprovalEntry {
  approvalKey?: string;
  callId: string;
  operationId: string;
  toolName: string;
  args: Record<string, unknown>;
  preview: ToolPreviewInfo;
  sourceSubagentId?: string;
  sourceSubagentTitle?: string;
  sourceSubagentRole?: SubagentRoleName;
}

export interface QueuedFollowUpMessage {
  id: string;
  text: string;
  createdAtMs: number;
  updatedAtMs?: number;
  /** Images/files attached to this queued message; uploaded to the page right before it is actually sent. */
  images?: Array<{
    id: string;
    name: string;
    mimeType: string;
    dataUrl: string;
    sizeBytes?: number;
    kind?: 'image' | 'document' | 'code' | 'audio' | 'video' | 'archive';
    uploadFileName?: string;
    sourcePath?: string;
  }>;
}

export interface TaskCheckpoint {
  sessionId: string;
  /**
   * Google (Gemini) account that owns this conversation. Every account has its own durable
   * database on the native host; unset only for legacy checkpoints created before account tagging.
   */
  accountKey?: string;
  /** Optional multi-folder project identifier owning this conversation thread. */
  projectId?: string;
  projectName: string;
  /** Ordered source folders (primary first) authorized for this task's project. */
  projectFolders?: ProjectFolderRef[];
  /** Human-readable conversation title (synced from native Gemini/AI Studio sidebar or user rename). */
  title?: string;
  os: string;
  platform?: WebModelPlatform;
  binding: ConversationBinding;
  mode: PermissionMode;
  approvalPolicy?: ApprovalPolicy;
  /** When true, all approval-gated tool calls in this session (including Flow batches & subagents) auto-approve without changing global policy. */
  sessionAllowAllApprovals?: boolean;
  autoSend: boolean;
  agentAllowedCommands?: string[];
  state: AgentStateName;
  round: number;
  maxRounds: number;
  requestId: string;
  pendingOutboundText: string | null;
  pendingNextRequestId: string | null;
  pendingNextRound: number | null;
  /** True while an automatic or user-confirmed outbound send is actively in flight (no manual confirmation needed). */
  sendingOutbound?: boolean;
  pendingApproval: PendingApprovalEntry | null;
  approvalQueueCount?: number;
  /** Set when execution paused due to one or more files locked by a parallel session lease. */
  pendingFileLock?: PendingFileLockConflict | null;
  activeJobId: string | null;
  operations: TrackedOperation[];
  currentActivity?: string | null;
  phaseStartedAtMs?: number;
  recentSummary: string;
  modifiedFiles: string[];
  /** V6 P2.3: Cumulative UTF-8 bytes injected across turns in this session. */
  cumulativeInjectedBytes?: number;
  /** V6 P2.3: Most recent turn Time-To-First-Token in milliseconds. */
  lastTurnTtftMs?: number;
  /** V6 P2.3: Running average Time-To-First-Token in milliseconds across turns. */
  avgTtftMs?: number;
  /** V6 P2.3: Number of TTFT samples recorded in this session. */
  ttftSampleCount?: number;
  testStatus: 'not_run' | 'pending_retest' | 'passed' | 'failed' | 'unknown';
  pauseReason: string | null;
  routeMismatchPaused?: boolean;
  driftPaused?: boolean;
  /** True when `PAUSED` specifically due to model capability refusal ("I am a language model / text AI"). */
  refusalPaused?: boolean;
  /** Consecutive capability-refusal/disclaimer turns observed without a valid GCB envelope. */
  consecutiveCapabilityRefusals?: number;
  platformBlockedPaused?: boolean;
  /** V12 P2.3: Specific human-intervention category when `platformBlockedPaused` is true. */
  platformBlockKind?: 'captcha' | 'auth_expired' | 'rate_limit' | 'platform_blocked' | null;
  /** True when `PAUSED` specifically because model reply timed out after exhausting all automatic retries and requires user confirmation. */
  timeoutPaused?: boolean;
  /** Number of automatic model-reply timeout/stream retries consumed in the current round (`0..aiTimeoutMaxRetries`). */
  aiTimeoutRetryCount?: number;
  /** Configured automatic retry budget for the current round (default 6). */
  aiTimeoutMaxRetries?: number;
  /** Epoch timestamp when the next scheduled retry backoff expires (`null` when not sleeping in backoff). */
  aiTimeoutNextRetryAtMs?: number | null;
  /** Last submitted outbound text for the active round (used only to safely recover dropped/timed-out turns; cleared once parsed). */
  lastSubmittedOutboundText?: string | null;
  lastCompactionSavedPercent?: number;
  aiQuestion: string | null;
  /** Structured options supplied by an AI `ask` envelope. The first option is recommended. */
  aiQuestionOptions?: string[] | null;
  finalSummary: string | null;
  logs: ActivityLogEntry[];
  messages?: ChatMessage[];
  subagents?: SubagentSummaryRecord[];
  backgroundJobs?: BackgroundJobRecord[];
  workerPoolStatus?: {
    maxConcurrency: number;
    activeWorkers: number;
    queuedTasks: number;
    degradedSerial: boolean;
  };
  streamingText?: string | null;
  /** Live ephemeral thinking/process status headline while waiting for model reply (never persisted as final prose). */
  streamingThought?: string | null;
  streamingInFence?: boolean;
  streamingPreview?: StreamingGcbPreview | null;
  nativeConfirmationPending?: string | null;
  steeringQueue?: string[];
  followUpQueue?: QueuedFollowUpMessage[];
  /** Persisted with pendingOutboundText until the page confirms this queued message. */
  pendingFollowUp?: QueuedFollowUpMessage & {
    state: 'ready' | 'submitting';
    attachmentCount: number;
  };
  waitBaselineCount?: number;
  waitBaselineKey?: string | null;
  lastProcessedTurnSignature?: string | null;
  /** Session IDs from earlier split checkpoints already merged into this conversation checkpoint. */
  mergedSessionIds?: string[];
  /** Source session when this checkpoint was forked from a native "branch conversation" action. */
  forkedFromSessionId?: string;
  /** Source conversation key when this checkpoint was forked from a native "branch conversation" action. */
  forkedFromConversationKey?: string;
  /** False for pure pre-extension DOM-backfilled chats that have not received the GCB/1 tool prompt yet. */
  protocolBootstrapped?: boolean;
  /** True when this checkpoint was synthesized purely from page DOM (no tool logs/modifiedFiles yet). */
  domSynthesized?: boolean;
  /** V8 Dock external caller badge (e.g. 'Antigravity', 'Cursor', 'Codex', 'Claude Code'). */
  dockCallerAgent?: string;
  /** V8 Dock bound workspace root hint shown in sidebar / inspector. */
  dockWorkspaceRoot?: string;
  /** V8 Dock task identifier for stop / takeover actions. */
  dockTaskId?: string;
  /** V8 Dock conversation identifier (`conv_dock_*`). */
  dockConvId?: string;
  /** Last known human-readable model display label active on this conversation. */
  activeModelLabel?: string;
  /** Epoch milliseconds when this task session was first started. */
  startedAtMs?: number;
  updatedAtMs: number;
}

export interface SaveCheckpointOptions {
  /** Whether to update `__latest_session_id__` (default `true`). Set `false` during bulk recovery. */
  updateLatest?: boolean;
  /** Whether to keep the checkpoint's existing `updatedAtMs` instead of stamping `Date.now()` (default `false`). */
  preserveUpdatedAt?: boolean;
}

export interface CheckpointStore {
  saveCheckpoint(cp: TaskCheckpoint, options?: SaveCheckpointOptions): Promise<void>;
  loadLatestCheckpoint(): Promise<TaskCheckpoint | null>;
  loadCheckpoint(sessionId: string): Promise<TaskCheckpoint | null>;
  clearAll(): Promise<void>;
  /** Optional: list all persisted checkpoints across conversations, newest first. */
  listCheckpoints?(): Promise<TaskCheckpoint[]>;
  /** Optional: list all persisted checkpoints bound to a specific non-new conversation, oldest first. */
  loadCheckpointsForConversation?(
    platform: WebModelPlatform,
    conversationKey: string,
  ): Promise<TaskCheckpoint[]>;
  /** Optional: update a saved checkpoint's title in place without changing `updatedAtMs` or `__latest_session_id__`. */
  updateCheckpointTitle?(sessionId: string, title: string): Promise<void>;
  /** Optional: delete a single session checkpoint without clearing unrelated conversations. */
  deleteCheckpoint?(sessionId: string): Promise<void>;
  /** Optional: detach `__latest_session_id__` without wiping saved per-conversation history. */
  clearLatestPointer?(): Promise<void>;
}

const DB_NAME = 'gcb_agent_db_v1';
const STORE_NAME = 'checkpoints';
const META_KEY_LATEST = '__latest_session_id__';

// Module-level secondary index `(platform::conversationKey) -> Set<sessionId>` shared across
// instances of `IndexedDbCheckpointStore` so `loadCheckpointsForConversation` avoids full-DB
// multi-megabyte cursor scans after the first population.
let convIndexPopulated = false;
const convIndexByCompositeKey = new Map<string, Set<string>>();
const sessionCompositeKeyById = new Map<string, string>();

function makeConvCompositeKey(platform: WebModelPlatform | undefined, conversationKey: string | undefined): string | null {
  if (!conversationKey || conversationKey === 'conv:new') return null;
  return `${platform ?? 'gemini'}::${conversationKey}`;
}

function unindexCheckpointId(sessionId: string): void {
  const prevKey = sessionCompositeKeyById.get(sessionId);
  if (!prevKey) return;
  sessionCompositeKeyById.delete(sessionId);
  const bucket = convIndexByCompositeKey.get(prevKey);
  if (bucket) {
    bucket.delete(sessionId);
    if (bucket.size === 0) {
      convIndexByCompositeKey.delete(prevKey);
    }
  }
}

function indexCheckpointRecord(cp: Pick<TaskCheckpoint, 'sessionId' | 'platform' | 'binding'>): void {
  unindexCheckpointId(cp.sessionId);
  const composite = makeConvCompositeKey(cp.platform, cp.binding?.conversationKey);
  if (!composite) return;
  let bucket = convIndexByCompositeKey.get(composite);
  if (!bucket) {
    bucket = new Set<string>();
    convIndexByCompositeKey.set(composite, bucket);
  }
  bucket.add(cp.sessionId);
  sessionCompositeKeyById.set(cp.sessionId, composite);
}

function rebuildConversationIndex(items: readonly TaskCheckpoint[]): void {
  convIndexByCompositeKey.clear();
  sessionCompositeKeyById.clear();
  for (let i = 0; i < items.length; i += 1) {
    indexCheckpointRecord(items[i]!);
  }
  convIndexPopulated = true;
}

function resetConversationIndex(): void {
  convIndexPopulated = false;
  convIndexByCompositeKey.clear();
  sessionCompositeKeyById.clear();
}

function isClosingOrClosedDbError(err: unknown): boolean {
  if (!err) return false;
  const name =
    typeof err === 'object' && 'name' in err && typeof (err as { name?: unknown }).name === 'string'
      ? (err as { name: string }).name
      : '';
  const message =
    err instanceof Error
      ? err.message
      : typeof err === 'object' &&
          'message' in err &&
          typeof (err as { message?: unknown }).message === 'string'
        ? (err as { message: string }).message
        : String(err);
  if (name === 'InvalidStateError') {
    return /closing|closed|not open|transaction/i.test(message) || message.length === 0;
  }
  return /database connection is closing|connection is closed|IDBDatabase.*closing/i.test(message);
}

export function compactPersistedLogs(
  logs: readonly ActivityLogEntry[] | undefined,
  maxLogs = 500,
  maxPreservedDiffLogs = 120,
): ActivityLogEntry[] {
  if (!Array.isArray(logs) || logs.length === 0) return [];
  if (logs.length <= maxLogs) return [...logs];
  const cutoff = logs.length - maxLogs;
  const tail = logs.slice(cutoff);
  if (maxPreservedDiffLogs <= 0) return tail;
  const olderDiffs = logs
    .slice(0, cutoff)
    .filter((entry) => typeof entry.diff === 'string' && entry.diff.trim().length > 0);
  if (olderDiffs.length === 0) return tail;
  return [...olderDiffs.slice(-maxPreservedDiffLogs), ...tail];
}

export function compactPersistedOperations(
  ops: TrackedOperation[] | undefined,
  maxTerminal = 100,
): TrackedOperation[] {
  if (!Array.isArray(ops) || ops.length === 0) return [];
  const active: TrackedOperation[] = [];
  const terminal: TrackedOperation[] = [];
  for (const op of ops) {
    const cleaned: TrackedOperation =
      op.result && op.result.data
        ? {
            ...op,
            result: op.result.ok
              ? { id: op.result.id, ok: true }
              : {
                  id: op.result.id,
                  ok: false,
                  ...(op.result.error ? { error: op.result.error } : {}),
                },
          }
        : op;
    if (cleaned.status === 'IN_FLIGHT' || cleaned.status === 'UNKNOWN') {
      active.push(cleaned);
    } else {
      terminal.push(cleaned);
    }
  }
  const keptTerminal = terminal.length > maxTerminal ? terminal.slice(-maxTerminal) : terminal;
  return [...keptTerminal, ...active];
}

export class IndexedDbCheckpointStore implements CheckpointStore {
  private dbPromise: Promise<IDBDatabase> | null = null;
  private activeDb: IDBDatabase | null = null;

  private invalidateDb(
    expectedDb?: IDBDatabase,
    expectedPromise?: Promise<IDBDatabase>,
    closeDb = false,
  ): void {
    if (!expectedDb || this.activeDb === expectedDb) {
      this.activeDb = null;
    }
    if (!expectedPromise || this.dbPromise === expectedPromise) {
      this.dbPromise = null;
    }
    if (closeDb && expectedDb) {
      try {
        expectedDb.close();
      } catch {
        // Ignore errors closing an already-closing/closed IDBDatabase handle
      }
    }
  }

  private openDb(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    const opening = new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        resetConversationIndex();
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        this.activeDb = db;
        db.onclose = () => {
          this.invalidateDb(db, opening);
        };
        db.onversionchange = () => {
          this.invalidateDb(db, opening, true);
        };
        resolve(db);
      };
      req.onerror = () => {
        if (this.dbPromise === opening) {
          this.dbPromise = null;
        }
        reject(req.error ?? new Error('Failed opening IndexedDB'));
      };
    });
    this.dbPromise = opening;
    return opening;
  }

  private async withDb<T>(op: (db: IDBDatabase) => Promise<T>): Promise<T> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const openedPromise = this.openDb();
      const db = await openedPromise;
      try {
        return await op(db);
      } catch (err) {
        lastErr = err;
        const invalidatedMidFlight = this.activeDb !== db;
        if (attempt === 0 && (invalidatedMidFlight || isClosingOrClosedDbError(err))) {
          this.invalidateDb(db, openedPromise, true);
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  async saveCheckpoint(cp: TaskCheckpoint, options?: SaveCheckpointOptions): Promise<void> {
    const shouldUpdateLatest = options?.updateLatest !== false;
    const bounded: TaskCheckpoint = {
      ...cp,
      logs: compactPersistedLogs(cp.logs, 500),
      operations: compactPersistedOperations(cp.operations),
      updatedAtMs:
        options?.preserveUpdatedAt && typeof cp.updatedAtMs === 'number' && cp.updatedAtMs > 0
          ? cp.updatedAtMs
          : Date.now(),
    };
    await this.withDb(
      (db) =>
        new Promise<void>((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          store.put(bounded, bounded.sessionId);
          if (shouldUpdateLatest) {
            store.put(bounded.sessionId, META_KEY_LATEST);
          }
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error('IndexedDB write failed'));
          tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write aborted'));
        }),
    );
    if (convIndexPopulated) {
      indexCheckpointRecord(bounded);
    }
  }

  async loadCheckpoint(sessionId: string): Promise<TaskCheckpoint | null> {
    return this.withDb(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, 'readonly');
          const req = tx.objectStore(STORE_NAME).get(sessionId);
          req.onsuccess = () => resolve((req.result as TaskCheckpoint | undefined) ?? null);
          req.onerror = () => reject(req.error ?? new Error('IndexedDB read failed'));
          tx.onabort = () => reject(tx.error ?? new Error('IndexedDB read aborted'));
        }),
    );
  }

  async loadLatestCheckpoint(): Promise<TaskCheckpoint | null> {
    const latestId = await this.withDb(
      (db) =>
        new Promise<string | null>((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, 'readonly');
          const req = tx.objectStore(STORE_NAME).get(META_KEY_LATEST);
          req.onsuccess = () => resolve((req.result as string | undefined) ?? null);
          req.onerror = () => reject(req.error ?? new Error('IndexedDB meta read failed'));
          tx.onabort = () => reject(tx.error ?? new Error('IndexedDB meta read aborted'));
        }),
    );
    if (!latestId) return null;
    return this.loadCheckpoint(latestId);
  }

  async listCheckpoints(): Promise<TaskCheckpoint[]> {
    return this.withDb(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, 'readonly');
          const store = tx.objectStore(STORE_NAME);
          const items: TaskCheckpoint[] = [];
          const req = store.openCursor();
          req.onsuccess = () => {
            const cursor = req.result;
            if (!cursor) {
              items.sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0));
              rebuildConversationIndex(items);
              resolve(items);
              return;
            }
            if (cursor.key !== META_KEY_LATEST) {
              const val = cursor.value as Partial<TaskCheckpoint> | null | undefined;
              if (val && typeof val === 'object' && typeof val.sessionId === 'string' && val.binding) {
                items.push(val as TaskCheckpoint);
              }
            }
            cursor.continue();
          };
          req.onerror = () => reject(req.error ?? new Error('IndexedDB cursor read failed'));
          tx.onabort = () => reject(tx.error ?? new Error('IndexedDB cursor read aborted'));
        }),
    );
  }

  async loadCheckpointsForConversation(
    platform: WebModelPlatform,
    conversationKey: string,
  ): Promise<TaskCheckpoint[]> {
    if (!conversationKey || conversationKey === 'conv:new') {
      return [];
    }
    if (!convIndexPopulated) {
      const all = await this.listCheckpoints();
      return all
        .filter(
          (cp) =>
            (cp.platform ?? 'gemini') === platform &&
            cp.binding?.conversationKey === conversationKey,
        )
        .sort((a, b) => (a.updatedAtMs ?? 0) - (b.updatedAtMs ?? 0));
    }
    const composite = makeConvCompositeKey(platform, conversationKey);
    const ids = composite ? convIndexByCompositeKey.get(composite) : undefined;
    if (!ids || ids.size === 0) {
      return [];
    }
    const idList = Array.from(ids);
    return this.withDb(
      (db) =>
        new Promise<TaskCheckpoint[]>((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, 'readonly');
          const store = tx.objectStore(STORE_NAME);
          const results: TaskCheckpoint[] = [];
          for (let i = 0; i < idList.length; i += 1) {
            const req = store.get(idList[i]!);
            req.onsuccess = () => {
              const cp = req.result as TaskCheckpoint | undefined;
              if (
                cp &&
                typeof cp === 'object' &&
                (cp.platform ?? 'gemini') === platform &&
                cp.binding?.conversationKey === conversationKey
              ) {
                results.push(cp);
              }
            };
          }
          tx.oncomplete = () => {
            results.sort((a, b) => (a.updatedAtMs ?? 0) - (b.updatedAtMs ?? 0));
            resolve(results);
          };
          tx.onerror = () => reject(tx.error ?? new Error('IndexedDB conversation read failed'));
          tx.onabort = () => reject(tx.error ?? new Error('IndexedDB conversation read aborted'));
        }),
    );
  }

  async updateCheckpointTitle(sessionId: string, title: string): Promise<void> {
    await this.withDb(
      (db) =>
        new Promise<void>((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          const req = store.get(sessionId);
          req.onsuccess = () => {
            const existing = req.result as TaskCheckpoint | undefined;
            if (existing && typeof existing === 'object') {
              store.put({ ...existing, title }, sessionId);
            }
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error('IndexedDB title update failed'));
          tx.onabort = () => reject(tx.error ?? new Error('IndexedDB title update aborted'));
        }),
    );
  }

  async deleteCheckpoint(sessionId: string): Promise<void> {
    await this.withDb(
      (db) =>
        new Promise<void>((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          const store = tx.objectStore(STORE_NAME);
          store.delete(sessionId);
          const latestReq = store.get(META_KEY_LATEST);
          latestReq.onsuccess = () => {
            if (latestReq.result === sessionId) {
              store.delete(META_KEY_LATEST);
            }
          };
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error('IndexedDB delete failed'));
          tx.onabort = () => reject(tx.error ?? new Error('IndexedDB delete aborted'));
        }),
    );
    if (convIndexPopulated) {
      unindexCheckpointId(sessionId);
    }
  }

  async clearLatestPointer(): Promise<void> {
    await this.withDb(
      (db) =>
        new Promise<void>((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          tx.objectStore(STORE_NAME).delete(META_KEY_LATEST);
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error('IndexedDB meta delete failed'));
          tx.onabort = () => reject(tx.error ?? new Error('IndexedDB meta delete aborted'));
        }),
    );
  }

  async clearAll(): Promise<void> {
    await this.withDb(
      (db) =>
        new Promise<void>((resolve, reject) => {
          const tx = db.transaction(STORE_NAME, 'readwrite');
          tx.objectStore(STORE_NAME).clear();
          tx.oncomplete = () => resolve();
          tx.onerror = () => reject(tx.error ?? new Error('IndexedDB clear failed'));
          tx.onabort = () => reject(tx.error ?? new Error('IndexedDB clear aborted'));
        }),
    );
    resetConversationIndex();
  }
}
