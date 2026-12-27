import type { ToolClient } from '../native/client';
import type { ErrorCode, ToolResultItem } from '../protocol/schemas';
import type { TrackedOperation } from '../storage/indexeddb';
import { resolveToolResultOutcome } from './tool-result';

export const UNKNOWN_OPERATION_NOTICE =
  '检测到断线前存在未确认副作用 (UNKNOWN_OUTCOME)，请先核对本地文件或日志，不会自动重跑';

/** Both startup paths consult journal receipts only. Never reissue a tool call here. */
export async function reconcileOperations(
  operations: TrackedOperation[],
  host: Pick<ToolClient, 'operationStatus'>,
  log: (kind: 'info' | 'error', summary: string, detail?: string) => void,
  onResult?: (name: string, result: ToolResultItem) => void,
): Promise<boolean> {
  let foundUnknown = false;
  for (const op of operations) {
    if (op.status !== 'IN_FLIGHT') continue;
    const receipt = await host.operationStatus(op.operationId).catch((error: unknown) => {
      log('error', `未知副作用 (UNKNOWN_OUTCOME)：查询 ${op.toolName} 状态失败`,
        error instanceof Error ? error.message : String(error));
      return null;
    });
    if (receipt?.found && receipt.state === 'SUCCEEDED') {
      op.result = resolveToolResultOutcome(op.toolName, receipt.cachedResult ?? {}, op.callId).item;
    } else if (receipt?.found && receipt.state === 'FAILED' && receipt.error) {
      op.result = {
        id: op.callId, ok: false,
        error: { ...receipt.error, code: receipt.error.code as ErrorCode },
      };
    } else if (receipt && !receipt.found && op.toolName === 'poll_job') {
      op.result = {
        id: op.callId, ok: false,
        error: {
          code: 'HOST_UNAVAILABLE',
          message: '扩展重启或断线前正在等待后台命令完成，原轮询已中断',
          retryable: true,
        },
      };
    } else {
      op.status = 'UNKNOWN';
      foundUnknown = true;
      if (receipt) {
        const detail = receipt.currentHashes
          ? `before=${JSON.stringify(receipt.beforeHashes ?? {})}, current=${JSON.stringify(receipt.currentHashes)}`
          : '无文件哈希基线（Shell 操作禁止自动重跑）';
        log('error', `未知副作用 (UNKNOWN_OUTCOME)：${op.toolName} 在断线前处于执行中`, detail);
      }
      continue;
    }
    op.status = op.result.ok ? 'SUCCEEDED' : 'FAILED';
    onResult?.(op.toolName, op.result);
    log(op.result.ok ? 'info' : 'error',
      `对账恢复：操作 ${op.toolName} (${op.callId}) ${op.result.ok ? '已在 Host 成功完成' : '执行失败'}`);
  }
  return foundUnknown;
}
