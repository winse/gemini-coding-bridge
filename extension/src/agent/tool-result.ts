import { LOCAL_MCP_PREFIX, type ErrorCode, type ToolResultItem } from '../protocol/schemas';

/**
 * Normalizes inner tool result payloads (`pausedNeedsHuman: true` or `data.ok === false`, such as
 * `flow_batch_run` pauses or missing-approval blocks) so they are NEVER masked by an outer `ok: true`,
 * while preserving the complete structured `data` payload alongside a protocol `error`.
 */
export function resolveToolResultOutcome(
  callName: string,
  data: Record<string, unknown>,
  callId: string,
): { item: ToolResultItem; isInnerFailure: boolean } {
  if (callName.startsWith(LOCAL_MCP_PREFIX) && data.isError === true) {
    const message = typeof data.text === 'string' && data.text.trim() ? data.text : 'MCP 工具执行失败';
    return {
      item: {
        id: callId,
        ok: false,
        error: { code: 'MCP_TOOL_ERROR', message: message.slice(0, 2000), retryable: false, details: data },
      },
      isInnerFailure: true,
    };
  }
  const innerPaused = data.pausedNeedsHuman === true;
  const innerFailed = innerPaused || data.ok === false;
  if (!innerFailed) {
    return {
      item: {
        id: callId,
        ok: true,
        data,
      },
      isInnerFailure: false,
    };
  }

  const reason =
    typeof data.reason === 'string' && data.reason.trim()
      ? data.reason.trim()
      : typeof data.blockedReason === 'string' && data.blockedReason.trim()
        ? data.blockedReason.trim()
        : 'TOOL_REPORTED_FAILURE';
  const detail =
    typeof data.detail === 'string' && data.detail.trim()
      ? data.detail.trim()
      : typeof data.message === 'string' && data.message.trim()
        ? data.message.trim()
        : `${callName} reported ok=false (${reason})`;
  const code: ErrorCode =
    ['MISSING_APPROVED_FRAMES', 'BUDGET_REQUIRED', 'BUDGET_EXCEEDED', 'STALE_INPUTS'].includes(reason) ||
    (data.approvalRequired === true && !innerPaused)
      ? 'APPROVAL_REQUIRED'
      : 'PLATFORM_BLOCKED';

  return {
    item: {
      id: callId,
      ok: false,
      error: {
        code,
        message: `[${reason}] ${detail}`,
        retryable: false,
      },
      data,
    },
    isInnerFailure: true,
  };
}
