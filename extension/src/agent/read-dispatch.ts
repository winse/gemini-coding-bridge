import type { ToolCallItem, ToolResultItem } from '../protocol/schemas';
import type { TaskCheckpoint, TrackedOperation } from '../storage/indexeddb';
import { computeOperationId, READ_ONLY_CONCURRENCY, type BatchFailureEntry } from './turn-gate';
import { compactTrackedResult } from './turn-helpers';

export function safeArgsDigest(args: Record<string, unknown>): string {
  try {
    return JSON.stringify(args).slice(0, 240);
  } catch {
    return '';
  }
}

interface ReadContext {
  checkpoint: TaskCheckpoint;
  assistantMessageKey: string | null;
  results: Map<string, ToolResultItem>;
  failures: BatchFailureEntry[];
  invoke: (call: ToolCallItem, operationId: string) => Promise<ToolResultItem>;
  aborted: () => boolean;
}

/** Share accounting between parallel reads and reads following a mutation. */
export async function dispatchRead(context: ReadContext, call: ToolCallItem): Promise<number> {
  const { checkpoint, assistantMessageKey, results, failures } = context;
  const operationId = computeOperationId(checkpoint.sessionId, checkpoint.round, assistantMessageKey, call.id);
  const tracked: TrackedOperation = {
    operationId, callId: call.id, toolName: call.name, status: 'IN_FLIGHT', summary: call.name,
  };
  checkpoint.operations.push(tracked);
  const item = await context.invoke(call, operationId);
  if (context.aborted()) return 0;
  tracked.status = item.ok ? 'SUCCEEDED' : 'FAILED';
  tracked.result = compactTrackedResult(item);
  results.set(call.id, item);
  if (item.ok) {
    return call.name === 'read_files' && Array.isArray(item.data?.files) ? item.data.files.length : 1;
  }
  if (item.error) {
    failures.push({
      toolName: call.name,
      code: item.error.code,
      message: item.error.message,
      argsDigest: safeArgsDigest(call.args),
    });
  }
  return 0;
}

export async function dispatchParallelReads(
  context: ReadContext,
  calls: ToolCallItem[],
  afterChunk: (more: boolean) => void | Promise<void>,
): Promise<number> {
  let count = 0;
  for (let i = 0; i < calls.length; i += READ_ONLY_CONCURRENCY) {
    if (context.aborted()) break;
    const chunk = calls.slice(i, i + READ_ONLY_CONCURRENCY);
    const counts = await Promise.all(chunk.map(call => dispatchRead(context, call)));
    if (context.aborted()) break;
    count += counts.reduce((total, n) => total + n, 0);
    await afterChunk(i + READ_ONLY_CONCURRENCY < calls.length);
  }
  return count;
}
