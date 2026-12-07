import { ConversationBinding } from '../adapter/types';
import { PermissionMode, ToolPreviewInfo } from '../native/client';
import { ToolResultItem } from '../protocol/schemas';

export type AgentStateName =
  | 'IDLE'
  | 'BINDING'
  | 'WAIT_AI'
  | 'PARSE'
  | 'APPROVAL'
  | 'EXECUTE'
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
}

export type ChatMessagePart =
  | { kind: 'text'; text: string }
  | { kind: 'tool_chain'; items: ToolCallCardItem[] }
  | { kind: 'tool_card'; item: ToolCallCardItem }
  | { kind: 'steering'; text: string }
  | {
      kind: 'walkthrough';
      summary: string;
      modifiedFiles: string[];
      testStatus: 'not_run' | 'pending_retest' | 'passed' | 'failed' | 'unknown';
      rounds: number;
    };

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  round: number;
  timestampMs: number;
  parts: ChatMessagePart[];
}

export interface TaskCheckpoint {
  sessionId: string;
  projectName: string;
  os: string;
  binding: ConversationBinding;
  mode: PermissionMode;
  autoSend: boolean;
  state: AgentStateName;
  round: number;
  maxRounds: number;
  requestId: string;
  pendingOutboundText: string | null;
  pendingNextRequestId: string | null;
  pendingNextRound: number | null;
  pendingApproval: {
    callId: string;
    operationId: string;
    toolName: string;
    args: Record<string, unknown>;
    preview: ToolPreviewInfo;
  } | null;
  activeJobId: string | null;
  operations: TrackedOperation[];
  currentActivity?: string | null;
  phaseStartedAtMs?: number;
  recentSummary: string;
  modifiedFiles: string[];
  testStatus: 'not_run' | 'pending_retest' | 'passed' | 'failed' | 'unknown';
  pauseReason: string | null;
  aiQuestion: string | null;
  finalSummary: string | null;
  logs: ActivityLogEntry[];
  messages?: ChatMessage[];
  streamingText?: string | null;
  streamingInFence?: boolean;
  steeringQueue?: string[];
  updatedAtMs: number;
}

export interface CheckpointStore {
  saveCheckpoint(cp: TaskCheckpoint): Promise<void>;
  loadLatestCheckpoint(): Promise<TaskCheckpoint | null>;
  loadCheckpoint(sessionId: string): Promise<TaskCheckpoint | null>;
  clearAll(): Promise<void>;
}

const DB_NAME = 'gcb_agent_db_v1';
const STORE_NAME = 'checkpoints';
const META_KEY_LATEST = '__latest_session_id__';

/**
 * IndexedDB checkpoint storage (SPEC 2.2 & 9.2).
 * Persists agent state across MV3 Service Worker hibernation without backing up full source files.
 */
export class IndexedDbCheckpointStore implements CheckpointStore {
  private dbPromise: Promise<IDBDatabase> | null = null;

  private openDb(): Promise<IDBDatabase> {
    if (this.dbPromise) return this.dbPromise;
    this.dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('Failed opening IndexedDB'));
    });
    return this.dbPromise;
  }

  async saveCheckpoint(cp: TaskCheckpoint): Promise<void> {
    const db = await this.openDb();
    // Bound stored log entries to 60 items so IndexedDB stays tiny
    const bounded: TaskCheckpoint = {
      ...cp,
      logs: cp.logs.slice(-60),
      updatedAtMs: Date.now(),
    };
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(bounded, bounded.sessionId);
      store.put(bounded.sessionId, META_KEY_LATEST);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB write failed'));
    });
  }

  async loadCheckpoint(sessionId: string): Promise<TaskCheckpoint | null> {
    const db = await this.openDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(sessionId);
      req.onsuccess = () => resolve((req.result as TaskCheckpoint | undefined) ?? null);
      req.onerror = () => reject(req.error ?? new Error('IndexedDB read failed'));
    });
  }

  async loadLatestCheckpoint(): Promise<TaskCheckpoint | null> {
    const db = await this.openDb();
    const latestId = await new Promise<string | null>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(META_KEY_LATEST);
      req.onsuccess = () => resolve((req.result as string | undefined) ?? null);
      req.onerror = () => reject(req.error ?? new Error('IndexedDB read latest failed'));
    });
    if (!latestId) return null;
    return this.loadCheckpoint(latestId);
  }

  async clearAll(): Promise<void> {
    const db = await this.openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB clear failed'));
    });
  }
}
