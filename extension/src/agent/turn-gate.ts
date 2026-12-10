import { MUTATING_TOOLS, READ_ONLY_TOOLS, ToolCallItem } from '../protocol/schemas';
import {
  DEFAULT_AI_TIMEOUT_MAX_RETRIES,
  DEFAULT_REQUEST_MAX_RETRIES,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
} from './retry-policy';

/** 0 表示默认不限制最大对话轮次（仅当显式传入正整数 maxRounds 时启用上限，如子代理角色预算）。 */
export const DEFAULT_MAX_ROUNDS = 0;

export function hasRoundLimit(maxRounds: number | null | undefined): maxRounds is number {
  return typeof maxRounds === 'number' && Number.isFinite(maxRounds) && maxRounds > 0;
}

export function formatRoundLabel(round: number, maxRounds?: number | null): string {
  return hasRoundLimit(maxRounds) ? `第 ${round}/${maxRounds} 轮` : `第 ${round} 轮`;
}
export const DEFAULT_AI_TIMEOUT_MS = DEFAULT_STREAM_IDLE_TIMEOUT_MS;
export const DEFAULT_MAX_AI_TIMEOUT_RETRIES = DEFAULT_AI_TIMEOUT_MAX_RETRIES;
export const DEFAULT_MAX_SEND_RETRIES = DEFAULT_REQUEST_MAX_RETRIES;
export const DEFAULT_MAX_IDENTICAL_FAILURES = 2;
export const READ_ONLY_CONCURRENCY = 8;

export function computeOperationId(
  sessionId: string,
  round: number,
  assistantMessageKey: string | null,
  callId: string,
): string {
  const safeMsgKey = (assistantMessageKey ?? 'turn').replace(/[^A-Za-z0-9_:-]/g, '_');
  return `${sessionId}:r${round}:${safeMsgKey}:${callId}`;
}

function extractTargetPaths(call: ToolCallItem): string[] {
  const args = call.args;
  if (call.name === 'read_files' && Array.isArray(args.files)) {
    return args.files
      .map((f) => (f && typeof f === 'object' ? String((f as { path?: unknown }).path ?? '') : ''))
      .filter(Boolean);
  }
  if (call.name === 'edit_files' && Array.isArray(args.edits)) {
    return args.edits
      .map((e) => (e && typeof e === 'object' ? String((e as { path?: unknown }).path ?? '') : ''))
      .filter(Boolean);
  }
  if (call.name === 'write_file' && typeof args.path === 'string') {
    return [args.path];
  }
  return [];
}

export function detectSameRoundPathDependency(calls: ToolCallItem[]): string | null {
  const mutatedPaths = new Set<string>();
  for (const call of calls) {
    // Deduplicate within a single call so multi-hunk edits targeting the same file inside
    // ONE edit_files call are permitted (host applies hunks sequentially and commits atomically),
    // while separate mutating calls targeting the same file in the same round are still rejected.
    const uniquePaths = Array.from(
      new Set(extractTargetPaths(call).map((p) => p.replace(/\\/g, '/'))),
    );
    if (MUTATING_TOOLS.has(call.name)) {
      for (const p of uniquePaths) {
        if (mutatedPaths.has(p)) {
          return `Multiple mutations targeting '${p}' in the same round must be merged or split across rounds`;
        }
        mutatedPaths.add(p);
      }
    } else if (READ_ONLY_TOOLS.has(call.name)) {
      for (const p of uniquePaths) {
        if (mutatedPaths.has(p)) {
          return `Read of '${p}' depends on an earlier mutation in the same batch; place dependent reads in the next round`;
        }
      }
    }
  }
  return null;
}

export class FailureRepeatTracker {
  private lastSignature: string | null = null;
  private count = 0;

  constructor(private readonly threshold = DEFAULT_MAX_IDENTICAL_FAILURES) {}

  recordBatchFailures(failures: Array<{ toolName: string; code: string; message: string }>): boolean {
    if (failures.length === 0) {
      this.lastSignature = null;
      this.count = 0;
      return false;
    }
    const sig = failures.map((f) => `${f.toolName}:${f.code}:${f.message}`).join('|');
    if (sig === this.lastSignature) {
      this.count += 1;
    } else {
      this.lastSignature = sig;
      this.count = 1;
    }
    return this.count >= this.threshold;
  }

  reset(): void {
    this.lastSignature = null;
    this.count = 0;
  }
}
