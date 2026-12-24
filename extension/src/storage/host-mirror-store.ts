import { isExternalNonWorkbenchCheckpoint } from './history-sync';
import {
  CheckpointStore,
  compactPersistedLogs,
  compactPersistedOperations,
  SaveCheckpointOptions,
  TaskCheckpoint,
} from './indexeddb';

/**
 * Durable per-Google-account mirror of conversation checkpoints.
 *
 * IndexedDB remains the fast working cache, but Chrome can wipe it at any time (clear site data,
 * profile reset, extension reinstall under a new ID). Every checkpoint is therefore also written to
 * the native host's per-account database (`%LOCALAPPDATA%\GeminiCodingBridge\accounts\<account>\`)
 * and restored from there ("hydrated") before a conversation is reconciled with the page DOM.
 */

const SESSION_ID_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,127}$/;

export function isMirrorableSessionId(id: string | undefined | null): id is string {
  return typeof id === 'string' && SESSION_ID_RE.test(id);
}

export interface HistorySummary {
  sessionId: string;
  updatedAtMs: number;
  platform?: string;
  conversationKey?: string;
  title?: string;
  projectName?: string;
  round?: number;
  state?: string;
  messageCount?: number;
  logCount?: number;
  bytes?: number;
}

export interface HistoryListing {
  exists: boolean;
  label?: string;
  items: HistorySummary[];
  total: number;
  truncated: boolean;
}

/** Subset of `NativeHostClient` used by the mirror (structural, so tests can fake it). */
export interface HistoryHostApi {
  listHistory(accountKey: string): Promise<HistoryListing>;
  getHistory(accountKey: string, sessionId: string): Promise<TaskCheckpoint | null>;
  putHistory(params: {
    accountKey: string;
    accountLabel?: string;
    sessionId: string;
    json: string;
  }): Promise<void>;
  deleteHistory(accountKey: string, sessionId: string): Promise<void>;
}

export interface MirrorAccount {
  accountKey: string;
  label?: string;
  source?: 'dom' | 'url-index';
}

/**
 * Detects a lossy DOM-reconstructed checkpoint (no tool logs) so it can never overwrite
 * a richer checkpoint already durably stored on the host (e.g. if the host reconnected after
 * an IndexedDB wipe).
 */
export function isLossyDomPlaceholder(local: TaskCheckpoint, host: HistorySummary): boolean {
  if ((host.logCount ?? 0) <= 0) return false;
  if ((local.logs?.length ?? 0) > 0) return false;
  if (local.domSynthesized === true) return true;
  const hostRound = host.round ?? 0;
  return hostRound > 0 && (local.round ?? 0) <= hostRound;
}

export interface MirrorMeta {
  /** Sessions deleted locally whose host deletion has not been confirmed yet (never resurrect them). */
  tombstones: Record<string, string[]>;
  /** Account that adopted all pre-existing untagged (legacy) checkpoints, set once. */
  legacyAdoptedBy?: string;
}

export interface MirrorMetaStore {
  load(): Promise<MirrorMeta>;
  save(meta: MirrorMeta): Promise<void>;
}

export const MIRROR_META_STORAGE_KEY = 'gcb_history_mirror_meta_v1';

export function createChromeMirrorMetaStore(): MirrorMetaStore {
  let memory: MirrorMeta = { tombstones: {} };
  return {
    async load() {
      try {
        if (typeof chrome !== 'undefined' && chrome.storage?.local?.get) {
          const data = await chrome.storage.local.get(MIRROR_META_STORAGE_KEY);
          const raw = data?.[MIRROR_META_STORAGE_KEY] as Partial<MirrorMeta> | undefined;
          if (raw && typeof raw === 'object') {
            memory = {
              tombstones:
                raw.tombstones && typeof raw.tombstones === 'object' ? raw.tombstones : {},
              ...(typeof raw.legacyAdoptedBy === 'string'
                ? { legacyAdoptedBy: raw.legacyAdoptedBy }
                : {}),
            };
          }
        }
      } catch {
        // fall back to memory
      }
      return structuredClone(memory);
    },
    async save(meta) {
      memory = structuredClone(meta);
      try {
        if (typeof chrome !== 'undefined' && chrome.storage?.local?.set) {
          await chrome.storage.local.set({ [MIRROR_META_STORAGE_KEY]: meta });
        }
      } catch {
        // ignore
      }
    },
  };
}

export interface HostMirrorOptions {
  /** Resolves which Google account owns a checkpoint (usually via its bound browser tab). */
  resolveAccount(cp: TaskCheckpoint): Promise<MirrorAccount | null>;
  meta?: MirrorMetaStore;
  /** Debounce while a task is actively running. */
  activeDebounceMs?: number;
  /** Debounce for settled states (completed / paused / failed). */
  idleDebounceMs?: number;
  /** Upper bound a continuously-updated checkpoint may wait before being uploaded. */
  maxWaitMs?: number;
  /** Delay before retrying a failed upload. */
  retryMs?: number;
  /** Delay before retrying a failed hydration. */
  hydrateRetryMs?: number;
  /** Newest sessions restored synchronously by `hydrateAccount`; the rest continue in background. */
  eagerLimit?: number;
  /** Max activity log entries kept in the host copy (IndexedDB keeps only the newest 80). */
  maxHostLogs?: number;
  /** Called after sessions were restored from the host into the local cache. */
  onRestored?: (accountKey: string, restored: number) => void;
  now?: () => number;
}

export interface HydrateResult {
  accountKey: string;
  restored: number;
  pushed: number;
  adoptedLegacy: number;
  error?: string;
}

interface PendingMirror {
  accountKey: string;
  label?: string;
  cp: TaskCheckpoint;
  stamp: number;
  firstQueuedAtMs: number;
  timer: ReturnType<typeof setTimeout> | null;
}

const ACTIVE_STATES = new Set<TaskCheckpoint['state']>([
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

export function isUnsupportedHostError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /Unknown RPC method/i.test(msg);
}

export class HostMirroredCheckpointStore implements CheckpointStore {
  private readonly meta: MirrorMetaStore;
  private readonly pending = new Map<string, PendingMirror>();
  private readonly hydrations = new Map<string, Promise<HydrateResult>>();
  private readonly lastHydrateFailAt = new Map<string, number>();
  private readonly labels = new Map<string, string>();
  private chain: Promise<void> = Promise.resolve();
  private metaQueue: Promise<unknown> = Promise.resolve();
  private unsupported = false;
  private lastError: string | null = null;

  private readonly activeDebounceMs: number;
  private readonly idleDebounceMs: number;
  private readonly maxWaitMs: number;
  private readonly retryMs: number;
  private readonly hydrateRetryMs: number;
  private readonly eagerLimit: number;
  private readonly maxHostLogs: number;
  private readonly now: () => number;

  constructor(
    private readonly local: CheckpointStore,
    private readonly host: HistoryHostApi,
    private readonly options: HostMirrorOptions,
  ) {
    this.meta = options.meta ?? createChromeMirrorMetaStore();
    this.activeDebounceMs = options.activeDebounceMs ?? 3_000;
    this.idleDebounceMs = options.idleDebounceMs ?? 300;
    this.maxWaitMs = options.maxWaitMs ?? 15_000;
    this.retryMs = options.retryMs ?? 30_000;
    this.hydrateRetryMs = options.hydrateRetryMs ?? 15_000;
    this.eagerLimit = options.eagerLimit ?? 40;
    this.maxHostLogs = options.maxHostLogs ?? 1_000;
    this.now = options.now ?? (() => Date.now());
  }

  getMirrorStatus(): { pending: number; unsupported: boolean; lastError: string | null } {
    return { pending: this.pending.size, unsupported: this.unsupported, lastError: this.lastError };
  }

  // ---------------------------------------------------------------------------------------------
  // CheckpointStore (local cache + mirror)
  // ---------------------------------------------------------------------------------------------

  async saveCheckpoint(cp: TaskCheckpoint, options?: SaveCheckpointOptions): Promise<void> {
    const stamp =
      options?.preserveUpdatedAt && typeof cp.updatedAtMs === 'number' && cp.updatedAtMs > 0
        ? cp.updatedAtMs
        : this.now();

    let label: string | undefined;
    if (!cp.accountKey) {
      const acct = await this.safeResolve(cp);
      if (acct) {
        cp.accountKey = acct.accountKey;
        label = acct.label;
      }
    }
    if (cp.accountKey && label) this.labels.set(cp.accountKey, label);

    // Persist locally with the exact stamp so local/host `updatedAtMs` stay comparable.
    await this.local.saveCheckpoint({ ...cp, updatedAtMs: stamp }, {
      ...options,
      preserveUpdatedAt: true,
    });

    if (cp.accountKey && isMirrorableSessionId(cp.sessionId) && !isExternalNonWorkbenchCheckpoint(cp)) {
      this.scheduleMirror(cp.accountKey, cp, stamp, label);
    }
  }

  loadLatestCheckpoint(): Promise<TaskCheckpoint | null> {
    return this.local.loadLatestCheckpoint();
  }

  loadCheckpoint(sessionId: string): Promise<TaskCheckpoint | null> {
    return this.local.loadCheckpoint(sessionId);
  }

  clearAll(): Promise<void> {
    // Intentionally local-only: the durable host copy must survive cache resets.
    return this.local.clearAll();
  }

  async listCheckpoints(): Promise<TaskCheckpoint[]> {
    return (await this.local.listCheckpoints?.()) ?? [];
  }

  async loadCheckpointsForConversation(
    platform: Parameters<NonNullable<CheckpointStore['loadCheckpointsForConversation']>>[0],
    conversationKey: string,
  ): Promise<TaskCheckpoint[]> {
    return (await this.local.loadCheckpointsForConversation?.(platform, conversationKey)) ?? [];
  }

  async updateCheckpointTitle(sessionId: string, title: string): Promise<void> {
    if (this.local.updateCheckpointTitle) {
      await this.local.updateCheckpointTitle(sessionId, title);
    }
    const cp = await this.local.loadCheckpoint(sessionId).catch(() => null);
    if (cp?.accountKey && isMirrorableSessionId(cp.sessionId)) {
      this.scheduleMirror(cp.accountKey, cp, cp.updatedAtMs ?? this.now());
    }
  }

  async deleteCheckpoint(sessionId: string): Promise<void> {
    const cp = await this.local.loadCheckpoint(sessionId).catch(() => null);
    if (this.local.deleteCheckpoint) {
      await this.local.deleteCheckpoint(sessionId);
    }
    for (const [key, entry] of Array.from(this.pending.entries())) {
      if (entry.cp.sessionId === sessionId) {
        if (entry.timer) clearTimeout(entry.timer);
        this.pending.delete(key);
      }
    }
    if (cp?.accountKey && isMirrorableSessionId(sessionId) && !this.unsupported) {
      await this.addTombstone(cp.accountKey, sessionId);
      try {
        await this.host.deleteHistory(cp.accountKey, sessionId);
        await this.removeTombstone(cp.accountKey, sessionId);
      } catch (err) {
        this.noteError(err);
      }
    }
  }

  async clearLatestPointer(): Promise<void> {
    await this.local.clearLatestPointer?.();
  }

  // ---------------------------------------------------------------------------------------------
  // Mirror queue
  // ---------------------------------------------------------------------------------------------

  private async safeResolve(cp: TaskCheckpoint): Promise<MirrorAccount | null> {
    try {
      return await this.options.resolveAccount(cp);
    } catch {
      return null;
    }
  }

  private noteError(err: unknown): void {
    if (isUnsupportedHostError(err)) {
      this.unsupported = true;
    }
    this.lastError = err instanceof Error ? err.message : String(err);
  }

  private scheduleMirror(
    accountKey: string,
    cp: TaskCheckpoint,
    stamp: number,
    label?: string,
    opts?: { delayMs?: number },
  ): void {
    if (this.unsupported) return;
    const key = `${accountKey}|${cp.sessionId}`;
    const nowMs = this.now();
    const prev = this.pending.get(key);
    if (prev?.timer) clearTimeout(prev.timer);
    const firstQueuedAtMs = prev?.firstQueuedAtMs ?? nowMs;
    const baseDelay =
      opts?.delayMs ?? (ACTIVE_STATES.has(cp.state) ? this.activeDebounceMs : this.idleDebounceMs);
    const delay = Math.max(0, Math.min(baseDelay, firstQueuedAtMs + this.maxWaitMs - nowMs));
    const entry: PendingMirror = {
      accountKey,
      label: label ?? prev?.label ?? this.labels.get(accountKey),
      cp,
      stamp,
      firstQueuedAtMs,
      timer: null,
    };
    entry.timer = setTimeout(() => {
      entry.timer = null;
      void this.flushKey(key);
    }, delay);
    this.pending.set(key, entry);
  }

  private flushKey(key: string): Promise<void> {
    const entry = this.pending.get(key);
    if (!entry) return this.chain;
    if (entry.timer) clearTimeout(entry.timer);
    this.pending.delete(key);
    this.chain = this.chain.then(() => this.upload(key, entry)).catch(() => undefined);
    return this.chain;
  }

  /** Uploads every queued checkpoint immediately and waits for completion. */
  async flushPending(): Promise<void> {
    for (const key of Array.from(this.pending.keys())) {
      void this.flushKey(key);
    }
    await this.chain;
  }

  private async upload(key: string, entry: PendingMirror): Promise<void> {
    if (this.unsupported) return;
    try {
      const doc: TaskCheckpoint = {
        ...entry.cp,
        accountKey: entry.accountKey,
        updatedAtMs: entry.stamp,
        logs: compactPersistedLogs(entry.cp.logs, this.maxHostLogs),
        operations: compactPersistedOperations(entry.cp.operations),
        streamingText: null,
        streamingThought: null,
        streamingPreview: null,
      };
      await this.host.putHistory({
        accountKey: entry.accountKey,
        ...(entry.label ? { accountLabel: entry.label } : {}),
        sessionId: entry.cp.sessionId,
        json: JSON.stringify(doc),
      });
      this.lastError = null;
    } catch (err) {
      this.noteError(err);
      if (!this.unsupported && !this.pending.has(key)) {
        this.scheduleMirror(entry.accountKey, entry.cp, entry.stamp, entry.label, {
          delayMs: this.retryMs,
        });
      }
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Tombstones / metadata
  // ---------------------------------------------------------------------------------------------

  private mutateMeta<T>(fn: (meta: MirrorMeta) => T): Promise<T> {
    const run = async (): Promise<T> => {
      const meta = await this.meta.load();
      meta.tombstones ??= {};
      const out = fn(meta);
      await this.meta.save(meta);
      return out;
    };
    const next = this.metaQueue.then(run, run);
    this.metaQueue = next.catch(() => undefined);
    return next;
  }

  private addTombstone(accountKey: string, sessionId: string): Promise<void> {
    return this.mutateMeta((m) => {
      const list = new Set(m.tombstones[accountKey] ?? []);
      list.add(sessionId);
      m.tombstones[accountKey] = Array.from(list);
    });
  }

  private removeTombstone(accountKey: string, sessionId: string): Promise<void> {
    return this.mutateMeta((m) => {
      const list = (m.tombstones[accountKey] ?? []).filter((id) => id !== sessionId);
      if (list.length > 0) m.tombstones[accountKey] = list;
      else delete m.tombstones[accountKey];
    });
  }

  // ---------------------------------------------------------------------------------------------
  // Hydration (host -> local cache) + backfill (local cache -> host)
  // ---------------------------------------------------------------------------------------------

  /**
   * Reconciles the local cache with the account's durable host database. Memoized per account for
   * the lifetime of this store; failed attempts are retried after `hydrateRetryMs`.
   * Must run BEFORE a conversation is reconciled with the page DOM so a wiped IndexedDB is
   * restored from the host instead of being rebuilt from (lossy) DOM text.
   */
  hydrateAccount(
    account: MirrorAccount,
    opts?: { force?: boolean },
  ): Promise<HydrateResult> {
    const { accountKey } = account;
    if (account.label) this.labels.set(accountKey, account.label);
    const failedAt = this.lastHydrateFailAt.get(accountKey);
    if (failedAt !== undefined && this.now() - failedAt < this.hydrateRetryMs && !opts?.force) {
      return Promise.resolve({
        accountKey,
        restored: 0,
        pushed: 0,
        adoptedLegacy: 0,
        error: this.lastError ?? 'host unavailable',
      });
    }
    const existing = this.hydrations.get(accountKey);
    if (existing && !opts?.force) return existing;

    const p = this.doHydrate(account).catch((err): HydrateResult => {
      this.hydrations.delete(accountKey);
      this.lastHydrateFailAt.set(accountKey, this.now());
      this.noteError(err);
      return {
        accountKey,
        restored: 0,
        pushed: 0,
        adoptedLegacy: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    });
    this.hydrations.set(accountKey, p);
    return p;
  }

  private async doHydrate(account: MirrorAccount): Promise<HydrateResult> {
    const { accountKey } = account;
    if (this.unsupported) {
      return { accountKey, restored: 0, pushed: 0, adoptedLegacy: 0, error: 'host unsupported' };
    }
    const listing = await this.host.listHistory(accountKey);
    this.lastHydrateFailAt.delete(accountKey);
    const hostMap = new Map(listing.items.map((i) => [i.sessionId, i]));

    // Tombstoned sessions (deleted locally, host delete unconfirmed): retry deletion, never restore.
    const meta = await this.meta.load();
    const tomb = new Set(meta.tombstones?.[accountKey] ?? []);
    for (const sid of Array.from(tomb)) {
      try {
        await this.host.deleteHistory(accountKey, sid);
        await this.removeTombstone(accountKey, sid);
        tomb.delete(sid);
        hostMap.delete(sid);
      } catch (err) {
        this.noteError(err);
        hostMap.delete(sid);
      }
    }

    const localAll = (await this.local.listCheckpoints?.().catch(() => [])) ?? [];

    // One-time adoption of pre-mirroring (untagged) checkpoints by the first real signed-in account.
    // Never let a transient `url-index` fallback (e.g. `google-u0` during page boot) steal legacy data.
    let adoptedLegacy = 0;
    const adoptNow = !meta.legacyAdoptedBy && account.source !== 'url-index';
    if (adoptNow) {
      for (const cp of localAll) {
        if (
          cp.accountKey ||
          !isMirrorableSessionId(cp.sessionId) ||
          isExternalNonWorkbenchCheckpoint(cp)
        ) {
          continue;
        }
        cp.accountKey = accountKey;
        await this.local
          .saveCheckpoint(cp, { updateLatest: false, preserveUpdatedAt: true })
          .catch(() => undefined);
        adoptedLegacy += 1;
      }
      await this.mutateMeta((m) => {
        m.legacyAdoptedBy ??= accountKey;
      });
    }

    const localMap = new Map<string, TaskCheckpoint>();
    for (const cp of localAll) {
      if (cp.accountKey === accountKey && !isExternalNonWorkbenchCheckpoint(cp)) {
        localMap.set(cp.sessionId, cp);
      }
    }

    // Backfill: local newer / missing on host -> queue upload (never push a lossy DOM placeholder over a richer host record).
    let pushed = 0;
    for (const cp of localMap.values()) {
      if (!isMirrorableSessionId(cp.sessionId) || tomb.has(cp.sessionId)) continue;
      const h = hostMap.get(cp.sessionId);
      if (h && isLossyDomPlaceholder(cp, h)) continue;
      if (!h || (cp.updatedAtMs ?? 0) > h.updatedAtMs) {
        this.scheduleMirror(accountKey, cp, cp.updatedAtMs ?? this.now(), account.label, {
          delayMs: 0,
        });
        pushed += 1;
      }
    }

    // Restore: host newer, richer than a lossy DOM placeholder, or missing locally -> fetch (newest first).
    const toFetch = listing.items
      .filter((h) => {
        if (tomb.has(h.sessionId) || !isMirrorableSessionId(h.sessionId)) return false;
        const l = localMap.get(h.sessionId);
        return !l || h.updatedAtMs > (l.updatedAtMs ?? 0) || isLossyDomPlaceholder(l, h);
      })
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);

    const eager = toFetch.slice(0, this.eagerLimit);
    const rest = toFetch.slice(this.eagerLimit);
    const restoredEager = await this.restoreBatch(accountKey, eager);
    if (rest.length > 0) {
      void this.restoreBatch(accountKey, rest).then((n) => {
        if (n > 0) this.options.onRestored?.(accountKey, n);
      });
    }
    if (restoredEager > 0) this.options.onRestored?.(accountKey, restoredEager);
    if (pushed > 0) void this.flushPending();

    return { accountKey, restored: restoredEager, pushed, adoptedLegacy };
  }

  private async restoreBatch(accountKey: string, items: HistorySummary[]): Promise<number> {
    let restored = 0;
    for (const item of items) {
      try {
        const cp = await this.host.getHistory(accountKey, item.sessionId);
        if (!cp || cp.sessionId !== item.sessionId) continue;
        if (isExternalNonWorkbenchCheckpoint(cp)) {
          // Purge legacy DOM-synthesized external conversations mirrored by older versions.
          await this.host.deleteHistory(accountKey, item.sessionId).catch(() => undefined);
          continue;
        }
        // A live runtime may have saved something newer while we were downloading;
        // still allow a rich host checkpoint to replace a lossy DOM placeholder.
        const current = await this.local.loadCheckpoint(item.sessionId).catch(() => null);
        if (
          current &&
          (current.updatedAtMs ?? 0) >= (cp.updatedAtMs ?? item.updatedAtMs) &&
          !isLossyDomPlaceholder(current, item)
        ) {
          continue;
        }
        cp.accountKey = accountKey;
        await this.local.saveCheckpoint(cp, { updateLatest: false, preserveUpdatedAt: true });
        restored += 1;
      } catch (err) {
        this.noteError(err);
        if (this.unsupported) break;
      }
    }
    return restored;
  }
}
