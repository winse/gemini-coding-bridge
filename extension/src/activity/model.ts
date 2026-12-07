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
