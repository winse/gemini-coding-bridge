import { isLikelyCompletedProseWithoutDone } from '../protocol/drift-detector';
import { isLikelyModelRefusal, isTransientCapabilityDisclaimer } from '../protocol/prompt';
import { classifyDomUserTurn, repairLeakedDomUserMessages } from '../storage/history-sync';
import {
  ChatMessage,
  SubagentSummaryRecord,
  TaskCheckpoint,
  ToolCallCardItem,
} from '../storage/indexeddb';
import { WebModelPlatform } from '../storage/preferences';

export interface CanContinueConversationParams {
  checkpoint: Pick<TaskCheckpoint, 'state' | 'platform' | 'binding'> | null | undefined;
  isActiveRun: boolean;
  hasContinueHandler: boolean;
  /** Kept for caller compatibility; an existing bound conversation always stays on its own workspace. */
  selectedWorkspaceId?: string | null | undefined;
  activeTab:
    | {
        tabId: number;
        platform?: WebModelPlatform;
        conversationKey: string;
        documentId: string;
      }
    | null
    | undefined;
}

/**
 * Checks whether a checkpoint belongs to the exact conversation currently open in a model tab:
 * - For persisted conversations (`conversationKey !== 'conv:new'`), matches by `(platform, conversationKey)`
 *   even across reopened tabs / browser restarts (different `tabId` / `documentId`).
 * - For unsaved new-chat pages (`conv:new`), requires identical `tabId` and `documentId`.
 */
export function isCheckpointMatchingTabConversation(
  cp: Pick<TaskCheckpoint, 'platform' | 'binding'> | null | undefined,
  activeTab:
    | {
        tabId: number;
        platform?: WebModelPlatform;
        conversationKey: string;
        documentId?: string;
      }
    | null
    | undefined,
): boolean {
  if (!cp || !activeTab) return false;
  const activePlatform = activeTab.platform ?? 'gemini';
  if ((cp.platform ?? 'gemini') !== activePlatform) return false;
  if (cp.binding.conversationKey !== 'conv:new') {
    return activeTab.conversationKey === cp.binding.conversationKey;
  }
  return (
    activeTab.conversationKey === 'conv:new' &&
    activeTab.tabId === cp.binding.tabId &&
    Boolean(activeTab.documentId) &&
    activeTab.documentId === cp.binding.documentId
  );
}

/**
 * Determines whether submitting in the Workbench composer should continue the active checkpoint
 * instead of starting a brand-new `R1` session.
 *
 * Importantly, changing the selected default workspace (e.g. clicking another project folder)
 * must NOT disqualify an already-bound conversation from continuing on its own project workspace.
 */
export function canContinueConversationThread(params: CanContinueConversationParams): boolean {
  const { checkpoint: cp, isActiveRun, hasContinueHandler, activeTab } = params;
  if (!cp || isActiveRun || !hasContinueHandler) return false;
  if (cp.state !== 'COMPLETED' && cp.state !== 'PAUSED') return false;
  return isCheckpointMatchingTabConversation(cp, activeTab);
}

export interface ChatProcessSummary {
  roundCount: number;
  readToolCount: number;
  editToolCount: number;
  cmdToolCount: number;
  otherToolCount: number;
  subagentCount: number;
  steeringCount: number;
  elapsedMs: number | null;
}

export interface ChatTimelineSegment {
  key: string;
  userMessage: ChatMessage | null;
  completed: boolean;
  /** Intermediate exploration/tool/steering rounds collapsed by default once `completed` is true. */
  intermediateMessages: ChatMessage[];
  /** Always-expanded final answer message(s) (includes any adjacent preserved report before a drift-recovery `done` receipt). */
  finalMessages: ChatMessage[];
  /** Any messages appearing after the `walkthrough` message (if a turn later emitted extra notes). */
  trailingMessages: ChatMessage[];
  summary: ChatProcessSummary;
}

const RECEIPT_REFERENCE_RE =
  /详见上一条|上一条回复|前一条回复|补发.*回执|结束状态回执|见上文|previous\s+(?:message|reply|response)|see\s+above/i;

function isLeakedInternalEnvelopeText(raw: string): boolean {
  const text = raw.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ').trim();
  if (!text) return false;
  if (
    /以下(?:为|是)本地工具的?执行结果[（(](?:GCB\/1|仅以系统提供)/.test(text) &&
    (/"type"\s*:\s*"results"/.test(text) || /\[下轮回显标识\]\s*v=1\s*\|/.test(text))
  ) {
    return true;
  }
  return classifyDomUserTurn(text).isInternalGcbEnvelope;
}

function isLeakedInternalUserMessage(msg: ChatMessage): boolean {
  if (msg.role !== 'user' || msg.parts.length === 0) return false;
  let hasText = false;
  for (const part of msg.parts) {
    if (part.kind !== 'text') return false;
    hasText = true;
    if (!isLeakedInternalEnvelopeText(part.text)) return false;
  }
  return hasText;
}

function isTriggeringUserMessage(msg: ChatMessage): boolean {
  return (
    msg.role === 'user' &&
    !isLeakedInternalUserMessage(msg) &&
    msg.parts.some((p) => p.kind === 'text')
  );
}

export const MODEL_SWITCH_TIMELINE_TOOLTIP =
  '在对话中途更改模型会降低性能，且可能导致积分消耗增加。';

export function formatModelSwitchDividerText(fromModel: string, toModel: string): string {
  return `模型已从 ${fromModel.replace(/\s+/g, ' ').trim()} 更改为 ${toModel.replace(/\s+/g, ' ').trim()}`;
}

export function isModelSwitchMessage(msg: Pick<ChatMessage, 'role' | 'parts'>): boolean {
  return msg.role === 'system' && msg.parts.some((p) => p.kind === 'model_switch');
}

/**
 * Appends or coalesces a trailing `model_switch` timeline notice on `messages`:
 * - Consecutive switches before any new user/assistant turn (`A -> B` then `B -> C`) coalesce to `A -> C`.
 * - Switching back to the pre-switch model (`A -> B` then `B -> A`) before any turn runs removes the redundant notice.
 * Returns `true` if `messages` was mutated.
 */
export function appendOrCoalesceModelSwitchMessage(
  messages: ChatMessage[],
  opts: {
    fromModel: string;
    toModel: string;
    round: number;
    sessionId?: string;
    timestampMs?: number;
  },
): boolean {
  const fromClean = opts.fromModel.replace(/\s+/g, ' ').trim();
  const toClean = opts.toModel.replace(/\s+/g, ' ').trim();
  if (!fromClean || !toClean) return false;
  const now = opts.timestampMs ?? Date.now();
  const last = messages.length > 0 ? messages[messages.length - 1]! : null;
  if (
    last &&
    last.role === 'system' &&
    last.parts.length === 1 &&
    last.parts[0]?.kind === 'model_switch'
  ) {
    const origFrom = last.parts[0].fromModel.replace(/\s+/g, ' ').trim();
    const prevTo = last.parts[0].toModel.replace(/\s+/g, ' ').trim();
    if (origFrom.toLowerCase() === toClean.toLowerCase()) {
      messages.pop();
      return true;
    }
    if (prevTo === toClean) {
      return false;
    }
    last.parts = [{ kind: 'model_switch', fromModel: origFrom, toModel: toClean }];
    last.timestampMs = now;
    return true;
  }

  if (fromClean.toLowerCase() === toClean.toLowerCase()) {
    return false;
  }

  messages.push({
    id: `msg-sys-ms-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
    role: 'system',
    round: opts.round,
    ...(opts.sessionId ? { originSessionId: opts.sessionId, originRound: opts.round } : {}),
    timestampMs: now,
    parts: [{ kind: 'model_switch', fromModel: fromClean, toModel: toClean }],
  });
  return true;
}

function isWalkthroughMessage(msg: Pick<ChatMessage, 'role' | 'parts'>): boolean {
  return msg.role === 'assistant' && msg.parts.some((p) => p.kind === 'walkthrough');
}

function getMessagePlainText(msg: ChatMessage): string {
  return msg.parts
    .filter((p): p is { kind: 'text'; text: string } => p.kind === 'text')
    .map((p) => p.text.trim())
    .filter(Boolean)
    .join('\n\n');
}

function hasToolParts(msg: Pick<ChatMessage, 'parts'>): boolean {
  return msg.parts.some(
    (p) => p.kind === 'tool_chain' || p.kind === 'tool_card' || p.kind === 'subagent_group',
  );
}

export type CollapsedAssistantReplyCategory = 'capability_refusal' | 'protocol_drift';

export interface CollapsedAssistantReplyInfo {
  category: CollapsedAssistantReplyCategory;
  tone: 'muted' | 'warn';
  label: string;
  detail: string;
  caption: string;
  tooltip: string;
}

/**
 * Returns true when drift-preserved assistant prose looks like a substantive report or completed
 * summary that should stay expanded rather than collapsing into a compact retry row.
 */
export function isSubstantiveDriftReport(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (isLikelyModelRefusal(trimmed) || isTransientCapabilityDisclaimer(trimmed)) {
    return false;
  }
  if (trimmed.length >= 180) return true;
  if (
    trimmed.length >= 120 &&
    (/(?:^|\n)#{1,4}\s+\S/.test(trimmed) ||
      /(?:^|\n)(?:[-*]|\d+\.)\s+\S/.test(trimmed) ||
      trimmed.includes('```'))
  ) {
    return true;
  }
  return isLikelyCompletedProseWithoutDone(trimmed);
}

/**
 * Classifies noisy assistant replies (false-positive capability disclaimers/refusals or
 * non-substantive protocol-drift turns) so the Workbench folds them into a quiet one-line
 * disclosure by default while preserving full verbatim text on click.
 */
export function classifyCollapsedAssistantReply(
  msg: Pick<ChatMessage, 'id' | 'role' | 'round' | 'parts' | 'isDriftRecoveryProse'>,
  cleanText: string,
  options?: { isRecovered?: boolean },
): CollapsedAssistantReplyInfo | null {
  if (msg.role !== 'assistant') return null;
  const trimmed = cleanText.trim();
  if (!trimmed) return null;
  if (hasToolParts(msg) || isWalkthroughMessage(msg)) {
    return null;
  }

  const isRecovered = options?.isRecovered ?? true;
  const roundPrefix = msg.round > 0 ? `第 ${msg.round} 轮 · ` : '';

  if (isLikelyModelRefusal(trimmed) || isTransientCapabilityDisclaimer(trimmed)) {
    if (isRecovered) {
      return {
        category: 'capability_refusal',
        tone: 'muted',
        label: '已折起异常回复',
        detail: '模型误报能力限制 · 已自动重试',
        caption: `${roundPrefix}模型短暂返回能力限制提示，未执行本地工具，已自动发送协议提醒重试`,
        tooltip: `${roundPrefix}已折起模型能力限制误报（点击展开原文）`,
      };
    }
    return {
      category: 'capability_refusal',
      tone: 'warn',
      label: '模型能力限制回复',
      detail: '已折叠，点击查看原文',
      caption: `${roundPrefix}未包含有效 GCB 工具代码块，当前已暂停或等待处理`,
      tooltip: `${roundPrefix}模型能力限制回复（点击展开原文）`,
    };
  }

  if (msg.isDriftRecoveryProse && !isSubstantiveDriftReport(trimmed)) {
    const isSchemaErr = msg.id.startsWith('msg-err-');
    if (isRecovered) {
      const detail = isSchemaErr ? '协议格式校验重试' : '未附带工具块的中间回复';
      return {
        category: 'protocol_drift',
        tone: 'muted',
        label: '已自动自愈',
        detail,
        caption: `${roundPrefix}未执行本地工具，已自动发送协议提醒继续`,
        tooltip: `${roundPrefix}${detail}（点击展开原文）`,
      };
    }
    const label = isSchemaErr ? '协议校验异常回复' : '未附带工具块的回复';
    return {
      category: 'protocol_drift',
      tone: 'warn',
      label,
      detail: '已折叠，点击查看原文',
      caption: `${roundPrefix}未包含有效 GCB 工具代码块，当前待确认或已暂停`,
      tooltip: `${roundPrefix}${label}（点击展开原文）`,
    };
  }

  return null;
}

function isReportWithoutTools(msg: ChatMessage): boolean {
  return (
    msg.role === 'assistant' &&
    msg.parts.length > 0 &&
    !hasToolParts(msg) &&
    getMessagePlainText(msg).length > 0
  );
}

/**
 * Keeps a full prose report generated right before a protocol-drift self-heal `done` receipt
 * expanded in the final answer section instead of hiding it inside collapsed tool rounds.
 */
function shouldPromotePrecedingReportToFinal(
  candidate: ChatMessage,
  doneMsg: ChatMessage,
): boolean {
  if (!isReportWithoutTools(candidate)) return false;
  if (doneMsg.round - candidate.round > 1) return false;

  const candidateText = getMessagePlainText(candidate);
  if (isLikelyModelRefusal(candidateText) || isTransientCapabilityDisclaimer(candidateText)) {
    return false;
  }
  const doneText = getMessagePlainText(doneMsg);
  if (candidate.isDriftRecoveryProse) {
    return candidateText.length >= 120 || RECEIPT_REFERENCE_RE.test(doneText);
  }
  return candidateText.length >= 120 && RECEIPT_REFERENCE_RE.test(doneText);
}

export function isCompactReceiptText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.length > 0 && trimmed.length <= 260 && RECEIPT_REFERENCE_RE.test(trimmed);
}

function summarizeIntermediateMessages(
  msgs: readonly ChatMessage[],
  anchorEndTimestampMs: number | null,
  turnStartTimestampMs?: number | null,
): ChatProcessSummary {
  let roundCount = 0;
  let readToolCount = 0;
  let editToolCount = 0;
  let cmdToolCount = 0;
  let otherToolCount = 0;
  let steeringCount = 0;
  const subagentIds = new Set<string>();

  for (const msg of msgs) {
    if (msg.role === 'assistant') {
      roundCount += 1;
    }
    for (const part of msg.parts) {
      if (part.kind === 'tool_chain') {
        readToolCount += part.items.length;
      } else if (part.kind === 'tool_card') {
        const name = part.item.toolName;
        if (name === 'edit_files' || name === 'write_file') {
          editToolCount += 1;
        } else if (name === 'run_command' || name === 'start_job') {
          cmdToolCount += 1;
        } else {
          otherToolCount += 1;
        }
      } else if (part.kind === 'subagent_group') {
        for (const id of part.subagentIds) {
          subagentIds.add(id);
        }
      } else if (part.kind === 'steering') {
        steeringCount += 1;
      }
    }
  }

  let elapsedMs: number | null = null;
  const maxReasonableMs = 6 * 3_600_000;
  const candidates = [turnStartTimestampMs, msgs[0]?.timestampMs];
  if (typeof anchorEndTimestampMs === 'number') {
    for (const startTs of candidates) {
      if (typeof startTs === 'number' && anchorEndTimestampMs > startTs) {
        const diff = anchorEndTimestampMs - startTs;
        if (diff <= maxReasonableMs) {
          elapsedMs = diff;
          break;
        }
      }
    }
  }

  return {
    roundCount,
    readToolCount,
    editToolCount,
    cmdToolCount,
    otherToolCount,
    subagentCount: subagentIds.size,
    steeringCount,
    elapsedMs,
  };
}

export function formatCompactElapsedMs(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return '<1s';
  const totalSec = Math.round(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) {
    return secs > 0 ? `${mins}m ${secs}s` : `${mins}m`;
  }
  const hrs = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `${hrs}h ${remMins}m` : `${hrs}h`;
}

export function formatProcessSummaryParts(summary: ChatProcessSummary): {
  title: string;
  meta: string;
} {
  const title =
    summary.roundCount > 0
      ? `已完成 ${summary.roundCount} 轮中间过程`
      : `中间记录 (${summary.steeringCount})`;

  const bits: string[] = [];
  if (summary.readToolCount > 0) bits.push(`探索/读取 ${summary.readToolCount} 项`);
  if (summary.editToolCount > 0) bits.push(`修改 ${summary.editToolCount} 项`);
  if (summary.cmdToolCount > 0) bits.push(`命令 ${summary.cmdToolCount} 条`);
  if (summary.otherToolCount > 0) bits.push(`其他工具 ${summary.otherToolCount} 项`);
  if (summary.subagentCount > 0) bits.push(`子代理 ${summary.subagentCount} 个`);
  if (summary.steeringCount > 0 && summary.roundCount > 0) {
    bits.push(`纠偏 ${summary.steeringCount} 条`);
  }
  if (summary.elapsedMs !== null) {
    bits.push(formatCompactElapsedMs(summary.elapsedMs));
  }

  return {
    title,
    meta: bits.join(' · '),
  };
}

/**
 * Groups flat `TaskCheckpoint.messages` into user-turn segments so completed turns
 * collapse intermediate tool/exploration rounds cleanly (Codex / Antigravity style)
 * while active or paused turns stay fully expanded.
 */
export function groupChatTimelineSegments(
  messages: readonly ChatMessage[],
): ChatTimelineSegment[] {
  const sanitizedMessages = repairLeakedDomUserMessages(messages).messages;
  const buckets: Array<{ userMessage: ChatMessage | null; body: ChatMessage[] }> = [];

  for (const msg of sanitizedMessages) {
    if (isLeakedInternalUserMessage(msg)) {
      continue;
    }
    if (isTriggeringUserMessage(msg)) {
      buckets.push({ userMessage: msg, body: [] });
      continue;
    }
    if (buckets.length === 0) {
      buckets.push({ userMessage: null, body: [msg] });
    } else {
      buckets[buckets.length - 1]!.body.push(msg);
    }
  }

  return buckets.map((bucket, idx) => {
    const body = bucket.body;
    let lastWalkthroughIdx = -1;
    for (let i = body.length - 1; i >= 0; i -= 1) {
      if (isWalkthroughMessage(body[i]!)) {
        lastWalkthroughIdx = i;
        break;
      }
    }

    if (lastWalkthroughIdx === -1) {
      // Historical finished turn (a subsequent user message exists) with earlier tool calls
      // followed by a final non-tool assistant reply (e.g. DOM-backfilled turn without `done` envelope).
      const hasSubsequentTurn = idx < buckets.length - 1;
      let lastNonSwitchIdx = body.length - 1;
      while (lastNonSwitchIdx >= 0 && isModelSwitchMessage(body[lastNonSwitchIdx]!)) {
        lastNonSwitchIdx -= 1;
      }
      const lastMsg = lastNonSwitchIdx >= 0 ? body[lastNonSwitchIdx]! : null;
      const earlierHaveTools =
        lastNonSwitchIdx > 0 &&
        body.slice(0, lastNonSwitchIdx).some((m) => m.role === 'assistant' && hasToolParts(m));
      if (hasSubsequentTurn && lastMsg && isReportWithoutTools(lastMsg) && earlierHaveTools) {
        const intermediateMessages = body.slice(0, lastNonSwitchIdx);
        const trailingMessages = body.slice(lastNonSwitchIdx + 1);
        return {
          key: `proc-${lastMsg.id}`,
          userMessage: bucket.userMessage,
          completed: true,
          intermediateMessages,
          finalMessages: [lastMsg],
          trailingMessages,
          summary: summarizeIntermediateMessages(
            intermediateMessages,
            lastMsg.timestampMs,
            bucket.userMessage?.timestampMs,
          ),
        };
      }
      return {
        key: bucket.userMessage?.id ?? body[0]?.id ?? `seg-${idx}`,
        userMessage: bucket.userMessage,
        completed: false,
        intermediateMessages: [],
        finalMessages: body,
        trailingMessages: [],
        summary: summarizeIntermediateMessages([], null),
      };
    }

    const doneMsg = body[lastWalkthroughIdx]!;
    let finalStartIdx = lastWalkthroughIdx;
    if (
      finalStartIdx > 0 &&
      shouldPromotePrecedingReportToFinal(body[finalStartIdx - 1]!, doneMsg)
    ) {
      finalStartIdx -= 1;
    }

    const intermediateMessages = body.slice(0, finalStartIdx);
    const finalMessages = body.slice(finalStartIdx, lastWalkthroughIdx + 1);
    const trailingMessages = body.slice(lastWalkthroughIdx + 1);

    return {
      key: `proc-${doneMsg.id}`,
      userMessage: bucket.userMessage,
      completed: true,
      intermediateMessages,
      finalMessages,
      trailingMessages,
      summary: summarizeIntermediateMessages(
        intermediateMessages,
        doneMsg.timestampMs,
        bucket.userMessage?.timestampMs,
      ),
    };
  });
}

export type ToolActivityCategory = 'read' | 'search' | 'command' | 'edit' | 'mcp' | 'other';

export function classifyToolActivity(toolName: string): ToolActivityCategory {
  if (toolName.startsWith('local_mcp__')) return 'mcp';
  switch (toolName) {
    case 'read_files':
    case 'list_files':
    case 'project_info':
    case 'git_status':
    case 'git_diff':
    case 'git_log':
    case 'file_tree':
    case 'stat_file':
      return 'read';
    case 'search':
    case 'grep':
    case 'find_files':
    case 'glob':
      return 'search';
    case 'run_command':
    case 'start_job':
    case 'poll_job':
    case 'stop_job':
      return 'command';
    case 'edit_files':
    case 'write_file':
    case 'apply_patch':
    case 'delete_file':
    case 'rename_file':
    case 'create_file':
      return 'edit';
    default:
      return 'other';
  }
}

export type ProcessNarrativeUnit =
  | {
      kind: 'commentary';
      key: string;
      round: number;
      timestampMs: number;
      text: string;
    }
  | {
      kind: 'activity_group';
      key: string;
      primaryCategory: ToolActivityCategory;
      hasReadChain: boolean;
      items: ToolCallCardItem[];
      totalDurationMs: number;
      rounds: number[];
    }
  | {
      kind: 'subagent_summary';
      key: string;
      mode: 'parallel' | 'chain';
      subagentIds: string[];
      round: number;
    }
  | {
      kind: 'collapsed_reply';
      key: string;
      round: number;
      timestampMs: number;
      text: string;
      info: CollapsedAssistantReplyInfo;
    }
  | {
      kind: 'steering';
      key: string;
      text: string;
      timestampMs: number;
    }
  | {
      kind: 'model_switch';
      key: string;
      fromModel: string;
      toModel: string;
      timestampMs: number;
    };

function pickPrimaryCategory(items: readonly ToolCallCardItem[]): ToolActivityCategory {
  const counts: Record<ToolActivityCategory, number> = {
    read: 0,
    search: 0,
    command: 0,
    edit: 0,
    mcp: 0,
    other: 0,
  };
  for (const item of items) {
    counts[classifyToolActivity(item.toolName)] += 1;
  }
  if (counts.command === items.length) return 'command';
  if (counts.edit === items.length) return 'edit';
  if (counts.search === items.length) return 'search';
  if (counts.read === items.length) return 'read';
  if (counts.mcp === items.length) return 'mcp';
  if (counts.read + counts.search === items.length) {
    return counts.search > counts.read ? 'search' : 'read';
  }
  if (counts.edit > 0) return 'edit';
  if (counts.command > 0) return 'command';
  if (counts.mcp > 0) return 'mcp';
  if (counts.read > 0) return 'read';
  if (counts.search > 0) return 'search';
  return 'other';
}

/**
 * Flattens multi-round intermediate messages into a Codex-style narrative sequence:
 * interleaved `commentary` prose, cross-round coalesced `activity_group` rows,
 * compact `subagent_summary` lines, and inline `steering` markers.
 */
export function buildProcessNarrativeUnits(
  messages: readonly ChatMessage[],
  sanitizeText: (raw: string) => string = (raw) => raw.trim(),
): ProcessNarrativeUnit[] {
  const units: ProcessNarrativeUnit[] = [];
  let pendingItems: ToolCallCardItem[] = [];
  let pendingHasReadChain = false;
  let pendingFirstKey = '';
  const pendingRounds = new Set<number>();

  const flushActivities = () => {
    if (pendingItems.length === 0) return;
    const totalDurationMs = pendingItems.reduce((sum, it) => sum + (it.durationMs ?? 0), 0);
    units.push({
      kind: 'activity_group',
      key: `act-${pendingFirstKey}`,
      primaryCategory: pickPrimaryCategory(pendingItems),
      hasReadChain: pendingHasReadChain,
      items: pendingItems,
      totalDurationMs,
      rounds: Array.from(pendingRounds),
    });
    pendingItems = [];
    pendingHasReadChain = false;
    pendingFirstKey = '';
    pendingRounds.clear();
  };

  for (const msg of messages) {
    for (let pIdx = 0; pIdx < msg.parts.length; pIdx += 1) {
      const part = msg.parts[pIdx]!;
      if (part.kind === 'model_switch') {
        flushActivities();
        units.push({
          kind: 'model_switch',
          key: `${msg.id}-ms-${pIdx}`,
          fromModel: part.fromModel,
          toModel: part.toModel,
          timestampMs: msg.timestampMs,
        });
      } else if (part.kind === 'steering') {
        const clean = part.text.trim();
        if (!clean) continue;
        flushActivities();
        units.push({
          kind: 'steering',
          key: `${msg.id}-steer-${pIdx}`,
          text: clean,
          timestampMs: msg.timestampMs,
        });
      } else if (part.kind === 'text' && msg.role === 'assistant') {
        const clean = sanitizeText(part.text).trim();
        if (!clean) continue;
        flushActivities();
        const collapsed = classifyCollapsedAssistantReply(msg, clean, { isRecovered: true });
        if (collapsed) {
          units.push({
            kind: 'collapsed_reply',
            key: `${msg.id}-drift-${pIdx}`,
            round: msg.round,
            timestampMs: msg.timestampMs,
            text: clean,
            info: collapsed,
          });
          continue;
        }
        units.push({
          kind: 'commentary',
          key: `${msg.id}-text-${pIdx}`,
          round: msg.round,
          timestampMs: msg.timestampMs,
          text: clean,
        });
      } else if (part.kind === 'subagent_group') {
        flushActivities();
        units.push({
          kind: 'subagent_summary',
          key: `${msg.id}-sg-${pIdx}`,
          mode: part.mode,
          subagentIds: part.subagentIds,
          round: msg.round,
        });
      } else if (part.kind === 'tool_chain') {
        if (part.items.length === 0) continue;
        if (pendingItems.length === 0) pendingFirstKey = `${msg.id}-p${pIdx}`;
        pendingHasReadChain = true;
        pendingRounds.add(msg.round);
        pendingItems.push(...part.items);
      } else if (part.kind === 'tool_card') {
        if (pendingItems.length === 0) pendingFirstKey = `${msg.id}-p${pIdx}`;
        const cat = classifyToolActivity(part.item.toolName);
        if (cat === 'read' || cat === 'search') pendingHasReadChain = true;
        pendingRounds.add(msg.round);
        pendingItems.push(part.item);
      }
    }
  }

  flushActivities();
  return units;
}

export function formatActivityGroupSummary(items: readonly ToolCallCardItem[]): {
  label: string;
  detail: string | null;
  icon: ToolActivityCategory;
  hasError: boolean;
  tooltip: string;
} {
  const icon = pickPrimaryCategory(items);
  const hasError = items.some(
    (it) =>
      it.status === 'error' ||
      it.status === 'rejected' ||
      (typeof it.exitCode === 'number' && it.exitCode !== 0),
  );

  let readCount = 0;
  let searchCount = 0;
  let cmdCount = 0;
  let editCount = 0;
  let mcpCount = 0;
  let otherCount = 0;
  const mcpServers = new Set<string>();

  for (const item of items) {
    const cat = classifyToolActivity(item.toolName);
    if (cat === 'read') readCount += 1;
    else if (cat === 'search') searchCount += 1;
    else if (cat === 'command') cmdCount += 1;
    else if (cat === 'edit') editCount += 1;
    else if (cat === 'mcp') {
      mcpCount += 1;
      const srv = item.toolName.slice('local_mcp__'.length).split('__')[0];
      if (srv) mcpServers.add(srv);
    } else {
      otherCount += 1;
    }
  }

  const totalMs = items.reduce((acc, it) => acc + (it.durationMs ?? 0), 0);
  const totalDurSuffix = totalMs >= 50 ? ` · ${formatCompactElapsedMs(totalMs)}` : '';

  if (items.length === 1) {
    const single = items[0]!;
    const preview = formatActivityItemPreview(single);
    let verb = '已调用工具';
    if (single.toolName === 'list_files') verb = '已列出目录';
    else if (single.toolName === 'write_file') verb = '已写入文件';
    else if (single.toolName === 'poll_job') verb = '已轮询后台命令';
    else if (single.toolName === 'stop_job') verb = '已停止进程';
    else if (single.toolName === 'lesson_search') verb = '已检索经验库';
    else if (single.toolName === 'lesson_record') verb = '已记录经验';
    else if (single.toolName === 'tool_lookup') verb = '已检索工具目录';
    else if (single.toolName === 'get_tool_schema') verb = '已读取工具 Schema';
    else if (cmdCount === 1) verb = '已执行命令';
    else if (editCount === 1) verb = '已修改文件';
    else if (readCount === 1) verb = '已读取';
    else if (searchCount === 1) verb = '已检索';
    else if (mcpCount === 1) {
      const srv = Array.from(mcpServers)[0];
      verb = srv ? `已调用 ${srv}` : '已调用 MCP 工具';
    }
    return {
      label: verb,
      detail: preview || null,
      icon,
      hasError,
      tooltip: `${verb}${preview ? `：${preview}` : ''}${totalDurSuffix}`,
    };
  }

  let label: string;
  const clauses: string[] = [];
  if (readCount > 0 && searchCount > 0 && cmdCount === 0 && editCount === 0 && mcpCount === 0 && otherCount === 0) {
    label = `已探索 ${readCount + searchCount} 项`;
    clauses.push(`读取 ${readCount} 项`, `检索 ${searchCount} 次`);
  } else if (cmdCount === items.length) {
    label = `已执行 ${cmdCount} 条命令`;
    clauses.push(label);
  } else if (readCount === items.length) {
    label = items.every((it) => it.toolName === 'read_files')
      ? `已读取 ${readCount} 个文件`
      : `已探索 ${readCount} 项`;
    clauses.push(label);
  } else if (searchCount === items.length) {
    label = `已检索 ${searchCount} 次`;
    clauses.push(label);
  } else if (editCount === items.length) {
    label = `已修改 ${editCount} 处文件`;
    clauses.push(label);
  } else if (otherCount === items.length) {
    // Keep generic/Flow tools understandable in the collapsed process rail. The
    // previous "已2项工具" wording hid whether a tool had actually run.
    label = `已调用 ${otherCount} 项工具`;
    clauses.push(label);
  } else if (mcpCount === items.length) {
    const onlySrv = mcpServers.size === 1 ? Array.from(mcpServers)[0] : null;
    label = onlySrv ? `已调用 ${onlySrv} (${mcpCount})` : `已调用 ${mcpCount} 次 MCP 工具`;
    clauses.push(label);
  } else {
    if (readCount + searchCount > 0) clauses.push(`探索 ${readCount + searchCount} 项`);
    if (editCount > 0) clauses.push(`修改 ${editCount} 处`);
    if (cmdCount > 0) clauses.push(`执行 ${cmdCount} 条命令`);
    if (mcpCount > 0) clauses.push(`调用 ${mcpCount} 次 MCP`);
    if (otherCount > 0) clauses.push(`调用 ${otherCount} 项工具`);
    label =
      clauses.length === 1
        ? `已${clauses[0]!}`
        : clauses.length === 2
          ? `已${clauses[0]!}并${clauses[1]!}`
          : `已${clauses.slice(0, -1).join('、')}并${clauses[clauses.length - 1]!}`;
  }

  return {
    label,
    detail: null,
    icon,
    hasError,
    tooltip: `${clauses.join(' · ')}（共 ${items.length} 项${totalDurSuffix}）`,
  };
}

export function formatActivityItemPreview(item: ToolCallCardItem): string {
  const cat = classifyToolActivity(item.toolName);
  if (cat === 'command' && item.commandLine?.trim()) {
    return item.commandLine.trim();
  }
  if (item.toolName.startsWith('local_mcp__')) {
    const rest = item.toolName.slice('local_mcp__'.length);
    const [srv, raw] = rest.split('__');
    const summary = item.summary.trim();
    const head = srv && raw ? `${srv}/${raw}` : item.toolName;
    return summary && summary !== head ? `${head} · ${summary}` : head;
  }
  const rawSummary = item.summary.trim();
  const folderMatch = rawSummary.match(/^(\[[^\]]+\]\s*)/);
  const folderPrefix = folderMatch ? folderMatch[1]! : '';
  const body = rawSummary
    .slice(folderPrefix.length)
    .replace(/^正在/, '')
    .replace(
      /^(?:(?:执行本地命令|执行命令|后台启动命令|启动后台作业|写入修改|写入文件|列出目录|搜索代码|检索本地 MCP 工具目录|检索扩展工具目录|检索全局经验库|记录全局经验库|执行本地工具)[：:]\s*|读取[：:]\s*|读取文件[：:\s]+|读取\s+|读取(?=项目)|等待后台命令完成\s*)/,
      '',
    )
    .trim();
  if (
    (item.toolName === 'get_tool_schema' &&
      (body === '拉取本地 MCP 工具参数 Schema' || body === '拉取扩展工具参数 Schema')) ||
    (item.toolName === 'stop_job' && body === '停止运行中的本地进程')
  ) {
    return folderPrefix.trim();
  }
  const cleanSummary = `${folderPrefix}${body}`.trim();
  if (cleanSummary) return cleanSummary;
  if (item.targetPaths && item.targetPaths.length > 0) {
    return `${folderPrefix}${item.targetPaths.join(', ')}`.trim();
  }
  return item.toolName === 'get_tool_schema' || item.toolName === 'stop_job'
    ? folderPrefix.trim()
    : item.toolName;
}

export function formatWorkedToggleLabel(summary: ChatProcessSummary): {
  primary: string;
  hoverMeta: string;
  tooltip: string;
} {
  const elapsed = summary.elapsedMs !== null ? formatCompactElapsedMs(summary.elapsedMs) : null;
  const primary = elapsed
    ? `已耗时 ${elapsed}`
    : summary.roundCount > 0
      ? `已完成 ${summary.roundCount} 轮`
      : summary.steeringCount > 0
        ? `中间纠偏 ${summary.steeringCount} 条`
        : '查看过程';

  const bits: string[] = [];
  if (elapsed && summary.roundCount > 0) bits.push(`${summary.roundCount} 轮`);
  if (summary.readToolCount > 0) bits.push(`探索 ${summary.readToolCount} 项`);
  if (summary.editToolCount > 0) bits.push(`修改 ${summary.editToolCount} 项`);
  if (summary.cmdToolCount > 0) bits.push(`命令 ${summary.cmdToolCount} 条`);
  if (summary.otherToolCount > 0) bits.push(`工具 ${summary.otherToolCount} 项`);
  if (summary.subagentCount > 0) bits.push(`子代理 ${summary.subagentCount} 个`);
  if (summary.steeringCount > 0 && summary.roundCount > 0) bits.push(`纠偏 ${summary.steeringCount} 条`);

  const hoverMeta = bits.join(' · ');
  const tooltip = hoverMeta ? `${primary}（${hoverMeta}）` : primary;
  return { primary, hoverMeta, tooltip };
}

function joinNaturalChineseList(items: readonly string[]): string {
  if (items.length === 0) return '';
  if (items.length === 1) return items[0]!;
  if (items.length === 2) return `${items[0]!} 和 ${items[1]!}`;
  return `${items.slice(0, -1).join('、')} 和 ${items[items.length - 1]!}`;
}

function shortenAgentDisplayName(sub: SubagentSummaryRecord): string {
  const title = sub.title.trim();
  if (!title) return sub.subagentId;
  return title.length <= 16 ? title : `${title.slice(0, 15)}…`;
}

export function formatSubagentInlineSummary(
  subagentIds: readonly string[],
  allSubagents: readonly SubagentSummaryRecord[],
): {
  items: SubagentSummaryRecord[];
  label: string;
  isRunning: boolean;
  hasError: boolean;
  tooltip: string;
} {
  const byId = new Map(allSubagents.map((s) => [s.subagentId, s]));
  const items = subagentIds
    .map((id) => byId.get(id))
    .filter((s): s is SubagentSummaryRecord => Boolean(s));
  const total = items.length || subagentIds.length;

  const running = items.filter(
    (s) => s.status === 'running' || s.status === 'queued' || s.status === 'waiting_approval',
  );
  const completed = items.filter((s) => s.status === 'completed');
  const failed = items.filter((s) => s.status === 'failed');

  const isRunning = running.length > 0;
  const hasError = failed.length > 0;

  if (items.length === 0) {
    const names = subagentIds.length <= 3 ? joinNaturalChineseList(subagentIds) : `${total} 个子代理`;
    return {
      items,
      label: `${names} 协作记录`,
      isRunning: false,
      hasError: false,
      tooltip: `共 ${total} 个子代理`,
    };
  }

  let label: string;
  if (items.length <= 3 && completed.length === items.length) {
    label = `${joinNaturalChineseList(items.map(shortenAgentDisplayName))} 已完成`;
  } else if (items.length <= 3 && running.length === items.length) {
    label = `${joinNaturalChineseList(items.map(shortenAgentDisplayName))} 运行中`;
  } else if (isRunning) {
    label = `${running.length} 个子代理运行中 · ${completed.length}/${total} 已完成`;
  } else if (hasError) {
    label = `${total} 个子代理已结束（${failed.length} 个失败）`;
  } else if (completed.length === total) {
    label = `${total} 个子代理已完成`;
  } else {
    label = `${completed.length}/${total} 个子代理已完成`;
  }

  const tooltip = items.map((s) => `${s.title} (@${s.subagentId})`).join(' / ');
  return { items, label, isRunning, hasError, tooltip };
}

export interface TurnArtifactLink {
  path: string;
  label: string;
  icon: 'json' | 'folder' | 'doc' | 'code';
}

function classifyArtifactIcon(rawPath: string): TurnArtifactLink['icon'] {
  const normalized = rawPath.replace(/\\/g, '/').trim();
  if (normalized.endsWith('/')) return 'folder';
  const base = normalized.split('/').pop() ?? normalized;
  if (!base.includes('.')) return 'folder';
  const ext = base.split('.').pop()?.toLowerCase() ?? '';
  if (['json', 'jsonc', 'yaml', 'yml', 'toml', 'ini', 'env', 'lock'].includes(ext)) return 'json';
  if (['md', 'mdx', 'txt', 'rst', 'pdf', 'csv', 'log'].includes(ext)) return 'doc';
  return 'code';
}

export function extractTurnArtifactLinks(segment: ChatTimelineSegment): TurnArtifactLink[] {
  const orderedPaths: string[] = [];
  const seen = new Set<string>();
  const addPath = (raw: string) => {
    const cleaned = raw.trim();
    if (!cleaned) return;
    const norm = cleaned.replace(/\\/g, '/');
    if (seen.has(norm)) return;
    seen.add(norm);
    orderedPaths.push(norm);
  };

  for (const msg of [...segment.finalMessages, ...segment.intermediateMessages]) {
    for (const part of msg.parts) {
      if (part.kind === 'walkthrough') {
        for (const f of part.modifiedFiles) addPath(f);
      } else if (part.kind === 'tool_card') {
        if (classifyToolActivity(part.item.toolName) === 'edit' && part.item.targetPaths) {
          for (const f of part.item.targetPaths) addPath(f);
        }
      }
    }
  }

  const baseCounts = new Map<string, number>();
  for (const p of orderedPaths) {
    const trimmed = p.replace(/\/+$/, '');
    const base = trimmed.split('/').pop() ?? p;
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
  }

  return orderedPaths.map((p) => {
    const trimmed = p.replace(/\/+$/, '');
    const parts = trimmed.split('/').filter(Boolean);
    const base = parts[parts.length - 1] ?? p;
    const label =
      (baseCounts.get(base) ?? 0) > 1 && parts.length >= 2
        ? `${parts[parts.length - 2]!}/${base}`
        : base;
    return {
      path: p,
      label,
      icon: classifyArtifactIcon(p),
    };
  });
}

export interface TurnWalkthroughMeta {
  summary: string;
  modifiedFiles: string[];
  testStatus: 'not_run' | 'pending_retest' | 'passed' | 'failed' | 'unknown';
  rounds: number;
}

export function getTurnWalkthroughMeta(
  finalMessages: readonly ChatMessage[],
): TurnWalkthroughMeta | null {
  for (let i = finalMessages.length - 1; i >= 0; i -= 1) {
    const msg = finalMessages[i]!;
    for (let j = msg.parts.length - 1; j >= 0; j -= 1) {
      const part = msg.parts[j]!;
      if (part.kind === 'walkthrough') {
        return {
          summary: part.summary,
          modifiedFiles: part.modifiedFiles,
          testStatus: part.testStatus,
          rounds: part.rounds,
        };
      }
    }
  }
  return null;
}

/**
 * Predicts whether a user prompt exceeds ~3 visual lines inside the right-aligned chat bubble,
 * enabling Codex-style `Show more / Show less` collapsing deterministically even before layout measurement.
 */
export function isLongUserPrompt(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const lines = trimmed.split(/\r?\n/);
  if (lines.length > 3) return true;

  const lineCapacity = 60;
  let estimatedLines = 0;
  for (const line of lines) {
    let units = 0;
    for (const ch of line) {
      units += ch.charCodeAt(0) > 0x2e7f ? 2 : 1;
    }
    estimatedLines += Math.max(1, Math.ceil(units / lineCapacity));
    if (estimatedLines > 3) return true;
  }
  return false;
}
