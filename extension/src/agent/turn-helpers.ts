import { getPlatformDescriptor, WebModelPlatform } from '../platform/registry';
import {
  isAnyModelCapabilityRefusal,
  isRefusalPauseReason,
} from '../protocol/prompt';
import { PROTOCOL_VERSION, ToolResultItem } from '../protocol/schemas';
import { classifyDomUserTurn } from '../storage/history-sync';
import {
  AgentStateName,
  ChatMessage,
  TaskCheckpoint,
} from '../storage/indexeddb';

const ACTIVE_AGENT_STATES: ReadonlySet<AgentStateName> = new Set([
  'BINDING',
  'WAIT_AI',
  'PARSE',
  'APPROVAL',
  'EXECUTE',
  'WAIT_SUBAGENTS',
  'WAIT_JOBS',
  'CHECKPOINT',
  'SEND_RESULT',
]);

export function isActiveAgentState(state: AgentStateName | undefined | null): boolean {
  return Boolean(state && ACTIVE_AGENT_STATES.has(state));
}

export function resolvePlatformStatusLabel(platform?: WebModelPlatform): string {
  return getPlatformDescriptor(platform ?? 'gemini').statusLabel;
}

export function compactTrackedResult(item: ToolResultItem): ToolResultItem {
  return item.ok
    ? { id: item.id, ok: true }
    : { id: item.id, ok: false, ...(item.error ? { error: item.error } : {}) };
}

export function buildCompactLogOutputPreview(
  toolName: string,
  data: Record<string, unknown>,
): string {
  if (toolName === 'read_files' && Array.isArray(data.files)) {
    const summaryFiles = (data.files as Array<Record<string, unknown>>).map((f) => ({
      path: f.path,
      ...(f.ok === false ? { ok: false, error: f.error } : {}),
      ...(typeof f.startLine === 'number' ? { startLine: f.startLine } : {}),
      ...(typeof f.endLine === 'number' ? { endLine: f.endLine } : {}),
      ...(typeof f.totalLines === 'number' ? { totalLines: f.totalLines } : {}),
      ...(typeof f.truncated === 'boolean' ? { truncated: f.truncated } : {}),
      ...(typeof f.text === 'string' ? { chars: f.text.length } : {}),
    }));
    return JSON.stringify({ files: summaryFiles }, null, 2).slice(0, 6000);
  }
  return JSON.stringify(data, null, 2).slice(0, 6000);
}

export function formatCompactionLabel(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const comp = raw as { savedPercent?: number; rtkUsed?: boolean };
  const parts: string[] = [];
  if (comp.rtkUsed) parts.push('RTK');
  if (typeof comp.savedPercent === 'number' && comp.savedPercent > 0) {
    parts.push(`省流 ${comp.savedPercent}%`);
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

export function matchesGcbOutboundIdentity(
  rawText: string | undefined,
  identity: { sessionId: string; requestId: string; round: number },
): boolean {
  if (!rawText) return false;
  const normalized = rawText
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .trim();
  if (!normalized || !normalized.includes(identity.sessionId)) {
    return false;
  }

  // Case A: Prompt-style identity marker (`session="..."`, `request="..."`, `round=N`)
  if (
    normalized.includes(`session="${identity.sessionId}"`) &&
    normalized.includes(`request="${identity.requestId}"`) &&
    new RegExp(`\\bround\\s*=\\s*${identity.round}\\b`).test(normalized)
  ) {
    return true;
  }

  // Case B: GCB/1 results envelope JSON (even if Quill stripped newlines between `<p>` blocks)
  const lastBrace = normalized.lastIndexOf('}');
  if (lastBrace > 0 && normalized.includes('"results"')) {
    const startRe = /\{\s*"v"\s*:\s*1\b/g;
    let match: RegExpExecArray | null;
    let attempts = 0;
    while ((match = startRe.exec(normalized)) !== null && attempts < 16) {
      attempts += 1;
      if (match.index >= lastBrace) break;
      const candidate = normalized.slice(match.index, lastBrace + 1);
      try {
        const obj = JSON.parse(candidate) as {
          v?: unknown;
          type?: unknown;
          session?: unknown;
          next?: { request?: unknown; round?: unknown };
        };
        if (
          obj &&
          typeof obj === 'object' &&
          obj.v === PROTOCOL_VERSION &&
          obj.type === 'results' &&
          obj.session === identity.sessionId &&
          obj.next?.request === identity.requestId &&
          obj.next?.round === identity.round
        ) {
          return true;
        }
      } catch {
        // Ignore non-envelope JSON candidates inside quoted tool output
      }
    }
  }

  return false;
}

export function isUnsentGcbDraftForRound(
  draft: string | undefined,
  identity: { sessionId: string; requestId: string; round: number },
): boolean {
  return matchesGcbOutboundIdentity(draft, identity);
}

export function resolveRecoveredOutboundPayload(cp: TaskCheckpoint, snapDraft: string): string {
  const saved = cp.lastSubmittedOutboundText;
  if (
    saved &&
    isUnsentGcbDraftForRound(saved, {
      sessionId: cp.sessionId,
      requestId: cp.requestId,
      round: cp.round,
    })
  ) {
    return saved;
  }
  return snapDraft;
}

export function cleanUserIntentPartText(rawText: string): string {
  const trimmed = rawText.trim();
  if (!trimmed) return '';
  const classified = classifyDomUserTurn(trimmed);
  if (classified.isInternalGcbEnvelope) return '';
  if (classified.hasGcbWrapper && classified.extractedUserPrompt) {
    return classified.extractedUserPrompt.trim();
  }
  return trimmed;
}

const PURE_CONTINUATION_CUE_RE =
  /^(?:请)?(?:继续|继续吧|继续执行|继续读取|继续检查|继续修改|继续推进|接着来|接着做|往下走|下一步|go\s+on|continue|please\s+continue|keep\s+going|proceed|next)[。.！!~～]*$/i;

export function isPureContinuationCue(text: string): boolean {
  return PURE_CONTINUATION_CUE_RE.test(text.trim());
}

export function isMissingProtocolPause(cp: TaskCheckpoint | null | undefined): boolean {
  if (!cp) return false;
  if (cp.driftPaused) return true;
  const reason = cp.pauseReason ?? '';
  return /未请求工具|未输出\s*gcb|普通文本(?:回复|提问)|空回复|协议格式漂移|协议漂移|协议校验未通过|缺少.*gcb/i.test(
    reason,
  );
}

export function getLastAssistantProse(cp: TaskCheckpoint | null | undefined): string {
  const msgs = cp?.messages;
  if (!msgs || msgs.length === 0) return '';
  let fallback = '';
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m && m.role === 'assistant') {
      const text = m.parts
        .filter((p): p is { kind: 'text'; text: string } => p.kind === 'text')
        .map((p) => p.text)
        .join('\n')
        .trim();
      if (!text) continue;
      if (isAnyModelCapabilityRefusal(text)) {
        if (!fallback) fallback = text;
        continue;
      }
      return text;
    }
  }
  return fallback;
}

export const SESSION_DEGRADATION_ROUND_THRESHOLD = 15;
export const SESSION_DEGRADATION_BYTES_THRESHOLD = 450 * 1024;

export interface SessionDegradationInfo {
  degraded: boolean;
  reason?: string;
  round: number;
  injectedKiB: number;
  avgTtftMs?: number;
}

/** V6 P2.3: Detect when a web session has grown long enough to risk TTFT/context degradation. */
export function isSessionDegraded(
  cp: Pick<TaskCheckpoint, 'round' | 'cumulativeInjectedBytes' | 'avgTtftMs'>,
): SessionDegradationInfo {
  const bytes = cp.cumulativeInjectedBytes ?? 0;
  const injectedKiB = Math.round(bytes / 1024);
  const reasons: string[] = [];
  if (cp.round > SESSION_DEGRADATION_ROUND_THRESHOLD) {
    reasons.push(`已进行 ${cp.round} 轮`);
  }
  if (bytes > SESSION_DEGRADATION_BYTES_THRESHOLD) {
    reasons.push(`累计注入约 ${injectedKiB} KiB`);
  }
  return {
    degraded: reasons.length > 0,
    reason: reasons.length > 0 ? reasons.join('，') : undefined,
    round: cp.round,
    injectedKiB,
    avgTtftMs: cp.avgTtftMs,
  };
}

export function isRefusalOrProtocolNoiseText(text: string | null | undefined): boolean {
  const trimmed = text?.replace(/\s+/g, ' ').trim() ?? '';
  if (!trimmed) return false;
  if (isRefusalPauseReason(trimmed)) return true;
  return /连续协议漂移熔断|协议格式漂移|自动协议提醒|协议漂移自动自愈|DRIFT_|TYPE_[A-F]_|未附带\s*`{0,3}gcb|未输出\s*gcb|缺少.*gcb|已生成协议(?:校准)?提醒/i.test(
    trimmed,
  );
}

export function extractSubstantiveUserGoalFromMessages(
  messages: readonly ChatMessage[] | undefined,
): string {
  if (!messages || messages.length === 0) return '';
  let fallback = '';
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    const text = m.parts
      .filter((p): p is { kind: 'text'; text: string } => p.kind === 'text')
      .map((p) => cleanUserIntentPartText(p.text))
      .filter(Boolean)
      .join('\n')
      .trim();
    if (!text) continue;
    if (!fallback) fallback = text;
    if (!isPureContinuationCue(text)) {
      return text;
    }
  }
  return fallback;
}

/** V6 P2.3: Build a compact, structured Checkpoint Handoff prompt for starting a clean fresh session. */
export function buildCheckpointHandoffPrompt(cp: TaskCheckpoint): string {
  const extractedGoal = extractSubstantiveUserGoalFromMessages(cp.messages);
  const originalGoal = (
    extractedGoal ||
    cp.title ||
    (!isRefusalOrProtocolNoiseText(cp.recentSummary) ? cp.recentSummary : '') ||
    '继续完成当前任务'
  ).slice(0, 1200);
  const cleanSummary = !isRefusalOrProtocolNoiseText(cp.recentSummary)
    ? cp.recentSummary || '正在推进中'
    : '正在推进中';
  const modifiedList =
    cp.modifiedFiles.length > 0 ? cp.modifiedFiles.slice(0, 24).join(', ') : '（暂无已修改文件）';
  return [
    '[Checkpoint Handoff · 新会话接续上下文]',
    `原任务目标：${originalGoal}`,
    `当前进度摘要（已执行 ${cp.round} 轮）：${cleanSummary}`,
    `已修改文件：${modifiedList}`,
    `当前测试状态：${cp.testStatus}`,
    '请基于上述进度继续完成剩余开发与验证工作，避免重复已完成步骤；每轮可见回复末尾请附带唯一完整闭合的 ```gcb JSON 代码块（calls / ask / done）。',
  ].join('\n');
}
