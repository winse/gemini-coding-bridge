import { ActivityLogEntry } from '../storage/indexeddb';

export type ActivityFilterKind = 'all' | 'tool' | 'approval' | 'error' | 'protocol';

export interface ActivityFilterState {
  kind: ActivityFilterKind;
  search: string;
}

export interface ActivitySummaryStats {
  totalEntries: number;
  toolCalls: number;
  succeededTools: number;
  failedEntries: number;
  totalDurationMs: number;
}

export function formatDurationMs(ms: number | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return '-';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

export function computeActivityStats(logs: ActivityLogEntry[]): ActivitySummaryStats {
  let toolCalls = 0;
  let succeededTools = 0;
  let failedEntries = 0;
  let totalDurationMs = 0;

  for (const entry of logs) {
    if (entry.kind === 'tool' || entry.toolName) {
      toolCalls += 1;
      if (entry.status === 'ok') {
        succeededTools += 1;
      }
    }
    if (entry.kind === 'error' || entry.status === 'error' || entry.status === 'rejected') {
      failedEntries += 1;
    }
    if (typeof entry.durationMs === 'number' && entry.durationMs > 0) {
      totalDurationMs += entry.durationMs;
    }
  }

  return {
    totalEntries: logs.length,
    toolCalls,
    succeededTools,
    failedEntries,
    totalDurationMs,
  };
}

export function filterActivityEntries(
  logs: ActivityLogEntry[],
  filter: ActivityFilterState,
): ActivityLogEntry[] {
  const q = filter.search.trim().toLowerCase();
  return logs.filter((entry) => {
    if (filter.kind === 'error') {
      const isErr =
        entry.kind === 'error' || entry.status === 'error' || entry.status === 'rejected';
      if (!isErr) return false;
    } else if (filter.kind !== 'all' && entry.kind !== filter.kind) {
      return false;
    }

    if (!q) return true;
    const haystack = [
      entry.summary,
      entry.toolName ?? '',
      entry.commandLine ?? '',
      ...(entry.targetPaths ?? []),
      entry.stdout ?? '',
      entry.stderr ?? '',
      entry.diff ?? '',
      entry.detail ?? '',
    ]
      .join('\n')
      .toLowerCase();
    return haystack.includes(q);
  });
}

export function extractTargetPathsFromArgs(args: Record<string, unknown>): string[] {
  const paths: string[] = [];
  if (typeof args.path === 'string' && args.path.trim()) {
    paths.push(args.path.trim());
  }
  if (Array.isArray(args.files)) {
    for (const f of args.files) {
      if (f && typeof f === 'object' && typeof (f as { path?: unknown }).path === 'string') {
        paths.push(((f as { path: string }).path).trim());
      }
    }
  }
  if (Array.isArray(args.edits)) {
    for (const e of args.edits) {
      if (e && typeof e === 'object' && typeof (e as { path?: unknown }).path === 'string') {
        const p = ((e as { path: string }).path).trim();
        if (p && !paths.includes(p)) paths.push(p);
      }
    }
  }
  return paths;
}

export function extractCommandLineFromArgs(args: Record<string, unknown>): string | undefined {
  const prog = typeof args.program === 'string' ? args.program.trim() : '';
  const argList = Array.isArray(args.args) ? args.args.map(String).join(' ') : '';
  const combined = `${prog} ${argList}`.trim();
  if (combined) return combined;
  if (typeof args.script === 'string' && args.script.trim()) {
    return args.script.trim();
  }
  return undefined;
}

export interface HostJournalOperationLike {
  operationId?: string;
  sessionId?: string;
  workspaceId?: string;
  toolName?: string;
  state?: string;
  updatedAtMs?: number;
  beforeHashes?: Record<string, string | null>;
  afterHashes?: Record<string, string>;
  cachedResult?: Record<string, unknown> | null;
  error?: { code?: string; message?: string } | null;
}

export interface HostExportLogsPayload {
  session?: { modifiedFiles?: string[] } | null;
  operations?: HostJournalOperationLike[];
}

function parseRoundFromOperationId(opId: string | undefined): number {
  if (!opId) return 0;
  const m = /:r(\d+)(?::|$)/.exec(opId);
  return m ? Number(m[1]) : 0;
}

/**
 * Converts durable Rust Host `journal.jsonl` operations (`logs.export`) into UI `ActivityLogEntry[]`
 * so the Activity Audit Console still shows tool history even when a checkpoint was reconstructed
 * from DOM without local `cp.logs`.
 */
export function buildActivityLogsFromHostJournal(
  exported: HostExportLogsPayload | null | undefined,
): { logs: ActivityLogEntry[]; modifiedFiles: string[] } {
  const ops = Array.isArray(exported?.operations) ? exported.operations : [];
  if (ops.length === 0) {
    return { logs: [], modifiedFiles: [] };
  }

  // Keep the latest state per operationId (journal.jsonl records PREPARED -> STARTED -> SUCCEEDED/FAILED).
  const byOpId = new Map<string, HostJournalOperationLike>();
  for (let i = 0; i < ops.length; i += 1) {
    const op = ops[i];
    if (!op || typeof op !== 'object') continue;
    const key = typeof op.operationId === 'string' && op.operationId ? op.operationId : `op-${i}`;
    byOpId.set(key, op);
  }

  const ordered = Array.from(byOpId.entries()).sort(
    (a, b) => (a[1].updatedAtMs ?? 0) - (b[1].updatedAtMs ?? 0),
  );
  const modifiedSet = new Set<string>(
    Array.isArray(exported?.session?.modifiedFiles) ? exported.session.modifiedFiles : [],
  );

  const logs: ActivityLogEntry[] = ordered.map(([opId, op], idx) => {
    const stateUpper = (op.state ?? '').toUpperCase();
    const status: ActivityLogEntry['status'] =
      stateUpper === 'SUCCEEDED'
        ? 'ok'
        : stateUpper === 'FAILED' || stateUpper === 'UNKNOWN'
          ? 'error'
          : 'pending';
    const toolName = op.toolName || 'tool';
    const round = parseRoundFromOperationId(op.operationId);
    const cached =
      op.cachedResult && typeof op.cachedResult === 'object' ? op.cachedResult : undefined;

    const targetPathSet = new Set<string>();
    for (const p of Object.keys(op.afterHashes ?? {})) {
      targetPathSet.add(p);
      modifiedSet.add(p);
    }
    for (const p of Object.keys(op.beforeHashes ?? {})) {
      targetPathSet.add(p);
    }
    if (typeof cached?.path === 'string' && cached.path.trim()) {
      targetPathSet.add(cached.path.trim());
    }
    if (Array.isArray(cached?.modifiedFiles)) {
      for (const f of cached.modifiedFiles) {
        if (typeof f === 'string' && f.trim()) {
          targetPathSet.add(f.trim());
          modifiedSet.add(f.trim());
        }
      }
    }
    const targetPaths = Array.from(targetPathSet);

    const stdout =
      typeof cached?.uiStdout === 'string' && cached.uiStdout.length > 0
        ? cached.uiStdout
        : typeof cached?.stdout === 'string'
          ? cached.stdout
          : undefined;
    const stderr =
      typeof cached?.uiStderr === 'string' && cached.uiStderr.length > 0
        ? cached.uiStderr
        : typeof cached?.stderr === 'string'
          ? cached.stderr
          : undefined;
    const diff =
      typeof cached?.uiDiff === 'string' && cached.uiDiff.length > 0
        ? cached.uiDiff
        : typeof cached?.diff === 'string' && cached.diff.length > 0
          ? cached.diff
          : undefined;
    const exitCode = typeof cached?.exitCode === 'number' ? cached.exitCode : undefined;
    const durationMs = typeof cached?.durationMs === 'number' ? cached.durationMs : undefined;
    const commandLine =
      typeof cached?.commandLine === 'string' && cached.commandLine.trim()
        ? cached.commandLine.trim()
        : undefined;

    const pathHint = targetPaths.length > 0 ? ` · ${targetPaths.slice(0, 3).join(', ')}` : '';
    const errHint = op.error?.message ? ` · ${op.error.message}` : '';
    const summary = `[Host 审计日志] ${toolName}${pathHint}${errHint}`;

    let rawOutputJson: string | undefined;
    try {
      rawOutputJson = JSON.stringify(cached ?? op.error ?? op, null, 2);
    } catch {
      rawOutputJson = undefined;
    }

    return {
      id: `journal-${opId}-${idx}`,
      timestampMs: typeof op.updatedAtMs === 'number' ? op.updatedAtMs : Date.now(),
      round,
      kind: status === 'error' ? 'error' : 'tool',
      summary,
      ...(op.error?.message ? { detail: op.error.message } : {}),
      toolName,
      status,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
      ...(commandLine ? { commandLine } : {}),
      ...(targetPaths.length > 0 ? { targetPaths } : {}),
      ...(stdout ? { stdout } : {}),
      ...(stderr ? { stderr } : {}),
      ...(diff ? { diff } : {}),
      ...(rawOutputJson ? { rawOutputJson } : {}),
    };
  });

  return { logs, modifiedFiles: Array.from(modifiedSet) };
}
