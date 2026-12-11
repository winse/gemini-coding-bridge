import { parseGcbMessage } from '../protocol/parser';
import { ToolCallItem, ToolResultItem } from '../protocol/schemas';

export const PREFETCH_ELIGIBLE_TOOLS = new Set<string>([
  'read_files',
  'search',
  'list_files',
]);

export const DEFAULT_PREFETCH_TTL_MS = 15_000;

interface PrefetchEntry {
  key: string;
  createdAtMs: number;
  promise: Promise<ToolResultItem>;
}

export function buildPrefetchKey(
  session: string,
  request: string,
  round: number,
  call: Pick<ToolCallItem, 'id' | 'name' | 'args'>,
): string {
  let argsJson = '';
  try {
    argsJson = JSON.stringify(call.args);
  } catch {
    argsJson = '';
  }
  return `${session}|${request}|${round}|${call.id}|${call.name}|${argsJson}`;
}

/**
 * V6 P2.2: Speculative read-only pre-fetch cache.
 * During `turn_streaming`, once a closed ```gcb``` block matching the active
 * (session, request, round) triple appears, eligible read-only calls
 * (`read_files`, `search`, `list_files`) are dispatched immediately and cached
 * for 15s so `turn_completed` consumes them with near-zero latency.
 */
export class SpeculativePrefetchCache {
  private readonly entries = new Map<string, PrefetchEntry>();
  private readonly ttlMs: number;

  constructor(ttlMs = DEFAULT_PREFETCH_TTL_MS) {
    this.ttlMs = ttlMs;
  }

  /**
   * Inspect a streaming assistant text snapshot; if it already contains a valid,
   * closed `calls` envelope matching `(session, request, round)`, speculatively
   * start any eligible read-only calls not yet in flight.
   * Returns the number of newly launched speculative calls.
   */
  maybePrefetchFromStreamingText(
    streamingText: string,
    expected: { session: string; request: string; round: number },
    dispatcher: (call: ToolCallItem) => Promise<ToolResultItem>,
    nowMs = Date.now(),
  ): number {
    this.pruneExpired(nowMs);
    if (!streamingText.includes('```')) return 0;

    const parsed = parseGcbMessage(streamingText, expected);
    if (parsed.kind !== 'envelope' || parsed.envelope.type !== 'calls') {
      return 0;
    }

    let launched = 0;
    for (const call of parsed.envelope.calls) {
      if (!PREFETCH_ELIGIBLE_TOOLS.has(call.name)) {
        // Stop before any mutating call so we never prefetch a read that depends on a mutation
        break;
      }
      const key = buildPrefetchKey(expected.session, expected.request, expected.round, call);
      if (this.entries.has(key)) continue;

      const promise = dispatcher(call).catch((err): ToolResultItem => ({
        id: call.id,
        ok: false,
        error: {
          code: 'UNKNOWN_OUTCOME',
          message: err instanceof Error ? err.message : String(err),
          retryable: true,
        },
      }));
      this.entries.set(key, { key, createdAtMs: nowMs, promise });
      launched += 1;
    }
    return launched;
  }

  /**
   * Consume a prefetched result if present and within TTL.
   * Deletes the entry upon consumption so stale results are never reused.
   */
  consume(
    session: string,
    request: string,
    round: number,
    call: Pick<ToolCallItem, 'id' | 'name' | 'args'>,
    nowMs = Date.now(),
  ): Promise<ToolResultItem> | null {
    this.pruneExpired(nowMs);
    if (!PREFETCH_ELIGIBLE_TOOLS.has(call.name)) return null;
    const key = buildPrefetchKey(session, request, round, call);
    const hit = this.entries.get(key);
    if (!hit) return null;
    this.entries.delete(key);
    if (nowMs - hit.createdAtMs > this.ttlMs) {
      return null;
    }
    return hit.promise;
  }

  /** Clear all cached prefetches (call on round transition, mutation, or session reset). */
  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }

  private pruneExpired(nowMs: number): void {
    for (const [k, v] of this.entries.entries()) {
      if (nowMs - v.createdAtMs > this.ttlMs) {
        this.entries.delete(k);
      }
    }
  }
}
