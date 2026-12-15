import { ConversationTranscript, DomTranscriptTurn } from '../adapter/common/types';
import { DEFAULT_MAX_ROUNDS, hasRoundLimit } from '../agent/turn-gate';
import { PermissionMode } from '../native/client';
import { PROTOCOL_VERSION, READ_ONLY_TOOLS, ToolName } from '../protocol/schemas';
import { stripRenderedGcbBlocks } from '../protocol/streaming-filter';
import {
  describeToolCallActivity,
  isAttentionPausedCheckpoint,
  isAutoSendingCheckpoint,
  isPendingManualSendCheckpoint,
} from '../sidepanel/feedback-model';
import {
  ActivityLogEntry,
  BackgroundJobRecord,
  ChatMessage,
  ChatMessagePart,
  SubagentSummaryRecord,
  TaskCheckpoint,
  ToolCallCardItem,
} from './indexeddb';
import { WebModelPlatform } from './preferences';

export interface SessionThreadSummary {
  sessionId: string;
  platform: WebModelPlatform;
  conversationKey: string;
  route?: string;
  workspaceId: string;
  projectId?: string;
  projectName: string;
  title?: string;
  round: number;
  state: TaskCheckpoint['state'];
  summary: string;
  /** Epoch milliseconds when this conversation task originally started. */
  startedAtMs?: number;
  updatedAtMs: number;
  /** Live bound tabId when this conversation is currently owned by an active/open runtime slot. */
  tabId?: number;
  /** True when a live runtime slot for this conversation is waiting on a user approval decision. */
  hasPendingApproval?: boolean;
  /** True when a live runtime slot for this conversation is paused on a parallel-session file lock. */
  hasPendingFileLock?: boolean;
  /** True when this conversation is waiting for explicit manual send confirmation. */
  hasPendingOutbound?: boolean;
  /** True when `SEND_RESULT` is actively auto-sending in flight. */
  isAutoSending?: boolean;
  /** True when a paused/failed conversation actively needs user intervention. */
  needsAttention?: boolean;
  /** V8 Dock external caller agent badge (e.g. 'Antigravity', 'Cursor', 'Codex'). */
  dockCallerAgent?: string;
  /** V8 Dock bound workspace root path. */
  dockWorkspaceRoot?: string;
  /** V8 Dock task ID. */
  dockTaskId?: string;
  /** V8 Dock conversation ID. */
  dockConvId?: string;
}

export interface ClassifiedDomUserTurn {
  isInternalGcbEnvelope: boolean;
  extractedUserPrompt?: string;
  extractedSteeringTexts?: string[];
  hasGcbWrapper?: boolean;
}

const INTERNAL_ENVELOPE_MARKERS = [
  '以下为本地工具执行结果（GCB/1 附件信封',
  '以下为本地工具执行结果（GCB/1',
  '以下为本地工具执行结果(GCB/1',
  '[系统节奏提醒]',
  '[协议自愈提醒',
  '[格式提醒]',
  '上一条回复中的 GCB/1 协议块缺失或格式无效',
  '[后台异步作业/子代理完成事件通知]',
  '[后台等待已唤醒]',
  '[文件锁冲突处理确认]',
];

const STEERING_HEADERS = [
  '[用户在执行中补充的新指令，请优先遵循并继续处理]',
  '[用户在执行中补充的新指令，请优先遵循]',
  '[用户在执行中直接插队的新指令，请优先遵循]',
];

const LEADING_USER_SR_PREFIX_RE =
  /^(?:You\s+said|你说|你說)(?:[:：])?(?:[ \t]*\n+|[ \t]*(?=(?:以下为本地工具|\[(?:用户|主代理|系统节奏|协议自愈|格式提醒|后台|文件锁)|你是当前用户授权|（请结合上方)))/i;

const GCB_ROUND_IDENTITY_RE =
  /\[(?:本轮标识|下轮回显标识)\]\s*v=1\s*\|\s*session="[^"\n]+"(?:\s*\|\s*request="[^"\n]+")?(?:\s*\|\s*round=\d+)?(?:\s*\|\s*rerun=\d+)?/;

const GCB_TRAILER_AFTER_ID_RE =
  /^\s*(?:\|\s*(?:末尾输出|请在可见回复末尾输出)|请(?:继续|基于(?:最新指令|上述最新完成结果)[，,]?)?在(?:同一条)?(?:最终)?(?:可见)?回复末尾(?:立即)?输出|请继续使用\s*GCB\/1\s*的|请直接在本条(?:最终)?(?:可见)?回复末尾|请按标准\s*GCB\/1\s*协议输出|请将操作拆分为更小的单步调用|\[当前任务目标\]|\[最近进展\]|\[内置本地工具签名\]|\[输出格式示例\]|\[协议自愈提醒|\[协议提醒\]|\[格式提醒\]|说明：(?:请按纯文本在回复末尾输出|思考过程))/;

const GCB_PROTOCOL_SIGNAL_RE =
  /(?:\[(?:本轮标识|下轮回显标识)\]\s*v=1\s*\||请(?:继续|基于(?:最新指令|上述最新完成结果)[，,]?)?在(?:同一条)?(?:最终)?(?:可见)?回复末尾(?:立即)?输出|请继续使用\s*GCB\/1\s*的|请直接在本条(?:最终)?(?:可见)?回复末尾|请按标准\s*GCB\/1\s*协议输出|\[内置本地工具签名\]|\[输出格式示例\]|\[文件锁冲突处理确认\]|（请结合上方已有对话历史)/;

const EMBEDDED_INTERNAL_ENVELOPE_RE =
  /(?:\[协议自愈提醒|\[格式提醒\]|\[系统节奏提醒\]|\[后台异步作业\/子代理完成事件通知\]|\[后台等待已唤醒\]|上一条回复中的\s*GCB\/1\s*协议块缺失或格式无效)/;

function unwrapFollowupBlock(section: string): string {
  const firstClose = section.indexOf(']');
  const afterHeader = firstClose !== -1 ? section.slice(firstClose + 1) : section;
  const idIdx = afterHeader.search(/(?:\n|\s*)\[本轮标识\]\s*v=1\s*\|/);
  const tailIdx =
    idIdx !== -1
      ? idIdx
      : afterHeader.search(/(?:\n|\s*)请(?:继续)?在(?:同一条)?(?:最终)?(?:可见)?回复末尾(?:立即)?输出/);
  return (tailIdx !== -1 ? afterHeader.slice(0, tailIdx) : afterHeader).trim();
}

function unwrapSubagentFollowupBlock(section: string): string {
  const firstClose = section.indexOf(']');
  const afterHeader = firstClose !== -1 ? section.slice(firstClose + 1) : section;
  const idIdx = afterHeader.search(/(?:\n|\s*)\[本轮标识\]\s*v=1\s*\|/);
  const tailIdx =
    idIdx !== -1
      ? idIdx
      : afterHeader.search(
          /(?:\n|\s*)(?:请继续使用\s*GCB\/1\s*的|请(?:继续)?在(?:同一条)?(?:最终)?(?:可见)?回复末尾(?:立即)?输出)/,
        );
  return (tailIdx !== -1 ? afterHeader.slice(0, tailIdx) : afterHeader).trim();
}

function unwrapMidGenSteeringBlock(section: string): string[] {
  const firstClose = section.indexOf(']');
  const afterHeader = firstClose !== -1 ? section.slice(firstClose + 1) : section;
  const idIdx = afterHeader.search(/(?:\n|\s*)\[本轮标识\]\s*v=1\s*\|/);
  const tailIdx =
    idIdx !== -1
      ? idIdx
      : afterHeader.search(/(?:\n|\s*)请基于最新指令/);
  const content = (tailIdx !== -1 ? afterHeader.slice(0, tailIdx) : afterHeader).trim();
  return content
    .split('\n')
    .map((l) => l.replace(/^\s*[-*]\s+/, '').trim())
    .filter(Boolean);
}

function stripGcbMentionContextFromRawTurn(text: string): string {
  if (!text.includes('[GCB_MENTION_CONTEXT_START]')) {
    return text;
  }
  return text
    .replace(/\n*\[GCB_MENTION_CONTEXT_START\][\s\S]*?\[GCB_MENTION_CONTEXT_END\]\n*/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
}

function normalizeRawTurnText(raw: string): string {
  const base = raw
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/\r\n/g, '\n');
  return stripGcbMentionContextFromRawTurn(base).trim();
}

/**
 * Classifies a rendered user turn from Gemini / AI Studio DOM:
 * - Filters out machine-generated GCB tool results, protocol reminders, and mailbox notifications.
 * - Extracts injected mid-run steering instructions if prepended to an internal envelope.
 * - Unwraps clean user task / follow-up text from GCB prompt templates.
 * - Keeps plain non-GCB user messages verbatim.
 */
export function classifyDomUserTurn(rawText: string): ClassifiedDomUserTurn {
  const text = normalizeRawTurnText(rawText);
  if (!text) {
    return { isInternalGcbEnvelope: true };
  }

  let body = text.replace(LEADING_USER_SR_PREFIX_RE, '').trim();
  const steeringTexts: string[] = [];

  const matchedSteerHeader = STEERING_HEADERS.find((hdr) => body.startsWith(hdr));
  if (matchedSteerHeader) {
    const rest = body.slice(matchedSteerHeader.length).replace(/^\s*\n?/, '');
    // Steering bullets end before the next internal marker (`[后台...]`, `以下为本地工具...`, or `[本轮标识]`)
    let splitIdx = -1;
    for (const marker of INTERNAL_ENVELOPE_MARKERS) {
      const idx = rest.indexOf(marker);
      if (idx !== -1 && (splitIdx === -1 || idx < splitIdx)) {
        splitIdx = idx;
      }
    }
    const idMarkerIdx = rest.search(/(?:\n|\s*)\[本轮标识\]\s*v=1\s*\|/);
    if (idMarkerIdx !== -1 && (splitIdx === -1 || idMarkerIdx < splitIdx)) {
      splitIdx = idMarkerIdx;
    }
    const steerSection = splitIdx === -1 ? rest : rest.slice(0, splitIdx);
    for (const line of steerSection.split('\n')) {
      const cleaned = line.replace(/^\s*[-*]\s+/, '').trim();
      if (cleaned) steeringTexts.push(cleaned);
    }
    body = splitIdx === -1 ? '' : rest.slice(splitIdx).trim();
    if (!body || /^\[本轮标识\]\s*v=1\s*\|/.test(body)) {
      return {
        isInternalGcbEnvelope: true,
        extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
        hasGcbWrapper: true,
      };
    }
  }

  // File-lock skip note prepended ahead of a real `[用户追问 · ...]` follow-up (`continueUserConversation`)
  if (body.startsWith('[文件锁冲突处理确认]')) {
    const lockFollowupIdx = body.indexOf('[用户追问 ·');
    if (lockFollowupIdx !== -1) {
      const extracted = unwrapFollowupBlock(body.slice(lockFollowupIdx));
      if (extracted) {
        return {
          isInternalGcbEnvelope: false,
          extractedUserPrompt: extracted,
          extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
          hasGcbWrapper: true,
        };
      }
    }
  }

  // Machine-generated tool results, drift reminders, protocol reminders, mailbox notifications
  if (INTERNAL_ENVELOPE_MARKERS.some((marker) => body.startsWith(marker))) {
    return {
      isInternalGcbEnvelope: true,
      extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
      hasGcbWrapper: true,
    };
  }

  // Follow-up user prompt wrapper (`continueUserConversation`)
  if (body.startsWith('[用户追问 ·')) {
    const extracted = unwrapFollowupBlock(body);
    if (!extracted) {
      return {
        isInternalGcbEnvelope: true,
        extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
        hasGcbWrapper: true,
      };
    }
    return {
      isInternalGcbEnvelope: false,
      extractedUserPrompt: extracted,
      extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
      hasGcbWrapper: true,
    };
  }

  // Immediate mid-generation steering wrapper (`steerImmediately`)
  if (body.startsWith('[用户在生成中直接插队纠偏 ·') || body.startsWith('[用户在生成中补充提示 ·')) {
    const steerItems = unwrapMidGenSteeringBlock(body);
    const mergedSteers = [...steeringTexts, ...steerItems];
    return {
      isInternalGcbEnvelope: true,
      extractedSteeringTexts: mergedSteers.length > 0 ? mergedSteers : undefined,
      hasGcbWrapper: true,
    };
  }

  // Subagent follow-up prompt wrapper (`continueWithFollowup`)
  if (body.startsWith('[主代理追加指令 ·')) {
    const extracted = unwrapSubagentFollowupBlock(body);
    if (!extracted) {
      return {
        isInternalGcbEnvelope: true,
        extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
        hasGcbWrapper: true,
      };
    }
    return {
      isInternalGcbEnvelope: false,
      extractedUserPrompt: extracted,
      extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
      hasGcbWrapper: true,
    };
  }

  // Initial task prompt wrapper (`buildInitialTaskPrompt` / `buildSubagentTaskPrompt`)
  const looksLikeSystemPrompt =
    body.includes('你是当前用户授权本地项目「') ||
    (body.includes('[本轮标识] v=1 | session=') && body.includes('[内置本地工具签名]')) ||
    (body.includes('[本轮标识] v=1 | session=') && body.includes('[当前任务需求]'));
  if (looksLikeSystemPrompt) {
    const reqIdx = body.lastIndexOf('[用户需求]');
    if (reqIdx !== -1) {
      const extracted = body.slice(reqIdx + '[用户需求]'.length).trim();
      if (extracted) {
        return {
          isInternalGcbEnvelope: false,
          extractedUserPrompt: extracted,
          hasGcbWrapper: true,
        };
      }
    }
    const subIdx = body.lastIndexOf('[当前任务需求]');
    if (subIdx !== -1) {
      const extracted = body.slice(subIdx + '[当前任务需求]'.length).trim();
      if (extracted) {
        return {
          isInternalGcbEnvelope: false,
          extractedUserPrompt: extracted,
          hasGcbWrapper: true,
        };
      }
    }
  }

  // Also guard against internal results envelope with stray leading whitespace/prefix
  if (
    /以下(?:为|是)本地工具的?执行结果[（(](?:GCB\/1|仅以系统提供)/.test(body) &&
    (/"type"\s*:\s*"results"/.test(body) || /\[下轮回显标识\]\s*v=1\s*\|/.test(body))
  ) {
    return {
      isInternalGcbEnvelope: true,
      extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
      hasGcbWrapper: true,
    };
  }

  // Corrupted / duplicated GCB follow-up wrapper where a leading fragment (e.g. from partial Quill replacement)
  // appears before the intact `[用户追问 · ...]` / `[主代理追加指令 · ...]` / mid-gen steering wrapper.
  const embeddedFollowupIdx = body.indexOf('[用户追问 ·');
  if (embeddedFollowupIdx > 0) {
    const prefix = body.slice(0, embeddedFollowupIdx);
    const suffix = body.slice(embeddedFollowupIdx);
    if (GCB_PROTOCOL_SIGNAL_RE.test(prefix) && GCB_PROTOCOL_SIGNAL_RE.test(suffix)) {
      const extracted = unwrapFollowupBlock(suffix);
      if (!extracted) {
        return {
          isInternalGcbEnvelope: true,
          extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
          hasGcbWrapper: true,
        };
      }
      return {
        isInternalGcbEnvelope: false,
        extractedUserPrompt: extracted,
        extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
        hasGcbWrapper: true,
      };
    }
  }

  const embeddedSubagentIdx = body.indexOf('[主代理追加指令 ·');
  if (embeddedSubagentIdx > 0) {
    const prefix = body.slice(0, embeddedSubagentIdx);
    const suffix = body.slice(embeddedSubagentIdx);
    if (GCB_PROTOCOL_SIGNAL_RE.test(prefix) && GCB_PROTOCOL_SIGNAL_RE.test(suffix)) {
      const extracted = unwrapSubagentFollowupBlock(suffix);
      if (!extracted) {
        return {
          isInternalGcbEnvelope: true,
          extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
          hasGcbWrapper: true,
        };
      }
      return {
        isInternalGcbEnvelope: false,
        extractedUserPrompt: extracted,
        extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
        hasGcbWrapper: true,
      };
    }
  }

  const embeddedSteerIdx = Math.max(
    body.indexOf('[用户在生成中直接插队纠偏 ·'),
    body.indexOf('[用户在生成中补充提示 ·'),
  );
  if (embeddedSteerIdx > 0) {
    const prefix = body.slice(0, embeddedSteerIdx);
    const suffix = body.slice(embeddedSteerIdx);
    if (GCB_PROTOCOL_SIGNAL_RE.test(prefix) && GCB_PROTOCOL_SIGNAL_RE.test(suffix)) {
      const steerItems = unwrapMidGenSteeringBlock(suffix);
      const mergedSteers = [...steeringTexts, ...steerItems];
      return {
        isInternalGcbEnvelope: true,
        extractedSteeringTexts: mergedSteers.length > 0 ? mergedSteers : undefined,
        hasGcbWrapper: true,
      };
    }
  }

  // Embedded internal protocol/drift/mailbox envelopes with stray prefix or duplicated fragment
  const embeddedInternalMatch = EMBEDDED_INTERNAL_ENVELOPE_RE.exec(body);
  if (
    embeddedInternalMatch &&
    (GCB_ROUND_IDENTITY_RE.test(body) ||
      body.includes('[内置本地工具签名]') ||
      body.includes('[输出格式示例]'))
  ) {
    const prefix = body.slice(0, embeddedInternalMatch.index).trim();
    if (!prefix || GCB_PROTOCOL_SIGNAL_RE.test(prefix)) {
      return {
        isInternalGcbEnvelope: true,
        extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
        hasGcbWrapper: true,
      };
    }
  }

  // Missing-header follow-up turn: `<userPrompt>[本轮标识] v=1 | session="..." ... <GCB trailer>`
  const idMatch = GCB_ROUND_IDENTITY_RE.exec(body);
  if (idMatch) {
    const afterId = body.slice(idMatch.index + idMatch[0].length);
    if (GCB_TRAILER_AFTER_ID_RE.test(afterId)) {
      const beforeId = body.slice(0, idMatch.index).trim();
      if (!beforeId || INTERNAL_ENVELOPE_MARKERS.some((marker) => beforeId.startsWith(marker))) {
        return {
          isInternalGcbEnvelope: true,
          extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
          hasGcbWrapper: true,
        };
      }
      return {
        isInternalGcbEnvelope: false,
        extractedUserPrompt: beforeId,
        extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
        hasGcbWrapper: true,
      };
    }
  }

  return {
    isInternalGcbEnvelope: false,
    extractedUserPrompt: body,
    extractedSteeringTexts: steeringTexts.length > 0 ? steeringTexts : undefined,
    hasGcbWrapper: false,
  };
}

function normalizeComparable(text: string): string {
  return text
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/```[a-z0-9_+-]*/gi, ''))
    .replace(/[`*_#>]/g, '')
    .replace(/(?:^|\n)\s*(?:[-*•]|\d+\.)\s+/g, ' ')
    .replace(/(?:^|\n)\s*[-*•]\s*(?=\n|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function extractMessageText(msg: ChatMessage): string {
  return msg.parts
    .filter((p): p is { kind: 'text'; text: string } => p.kind === 'text')
    .map((p) => stripRenderedGcbBlocks(p.text).trim())
    .filter(Boolean)
    .join('\n\n');
}

function extractWalkthroughSummary(msg: ChatMessage): string {
  const wt = msg.parts.find(
    (p): p is Extract<ChatMessagePart, { kind: 'walkthrough' }> => p.kind === 'walkthrough',
  );
  return wt?.summary?.trim() ?? '';
}

function hasLegacyOrphanBulletLines(text: string): boolean {
  const matches = text.match(/(?:^|\n)[ \t]*[-*][ \t]*(?=\n\S)/g);
  return Boolean(matches && matches.length >= 2);
}

interface ParsedGcbBlockMeta {
  session?: string;
  request?: string;
  round?: number;
  type: 'calls' | 'ask' | 'done';
  summary?: string;
  question?: string;
  tests?: 'not_run' | 'pending_retest' | 'passed' | 'failed' | 'unknown';
  calls?: Array<{ id: string; name: string; args: Record<string, unknown> }>;
}

function parseFirstGcbBlock(blocks: readonly string[] | undefined): ParsedGcbBlockMeta | null {
  if (!blocks || blocks.length === 0) return null;
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const raw = blocks[i]?.trim();
    if (!raw || !raw.startsWith('{')) continue;
    try {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) continue;
      if (obj.v !== PROTOCOL_VERSION) continue;
      const type = obj.type;
      if (type !== 'calls' && type !== 'ask' && type !== 'done') continue;
      const session = typeof obj.session === 'string' ? obj.session : undefined;
      const request = typeof obj.request === 'string' ? obj.request : undefined;
      const round =
        typeof obj.round === 'number' && Number.isFinite(obj.round) ? obj.round : undefined;
      if (type === 'done') {
        const testsRaw = obj.tests;
        const tests =
          testsRaw === 'passed' ||
          testsRaw === 'failed' ||
          testsRaw === 'not_run' ||
          testsRaw === 'pending_retest' ||
          testsRaw === 'unknown'
            ? testsRaw
            : 'not_run';
        return {
          session,
          request,
          round,
          type,
          summary: typeof obj.summary === 'string' ? obj.summary.trim() : undefined,
          tests,
        };
      }
      if (type === 'ask') {
        return {
          session,
          request,
          round,
          type,
          question: typeof obj.question === 'string' ? obj.question.trim() : undefined,
        };
      }
      const calls: Array<{ id: string; name: string; args: Record<string, unknown> }> = [];
      if (Array.isArray(obj.calls)) {
        for (let cIdx = 0; cIdx < obj.calls.length; cIdx += 1) {
          const item = obj.calls[cIdx] as Record<string, unknown> | null;
          if (!item || typeof item !== 'object') continue;
          const name = typeof item.name === 'string' ? item.name : '';
          if (!name) continue;
          const id = typeof item.id === 'string' ? item.id : `c${cIdx + 1}`;
          const args =
            item.args && typeof item.args === 'object' && !Array.isArray(item.args)
              ? (item.args as Record<string, unknown>)
              : {};
          calls.push({ id, name, args });
        }
      }
      return { session, request, round, type, calls };
    } catch {
      // Ignore unparseable block
    }
  }
  return null;
}

function summarizeSynthesizedToolCall(name: string, args: Record<string, unknown>): string {
  try {
    return describeToolCallActivity({
      id: 'dom',
      name: name as ToolName,
      args,
    }).replace(/^正在/, '');
  } catch {
    return `执行 ${name}`;
  }
}

const MIN_PLAUSIBLE_EPOCH_MS = 1_577_836_800_000; // 2020-01-01T00:00:00Z
const MAX_PLAUSIBLE_EPOCH_MS = 4_102_444_800_000; // 2100-01-01T00:00:00Z

export function parseSessionIdStartedAtMs(sessionId: string | null | undefined): number | undefined {
  if (!sessionId) return undefined;
  const m = /^s-([0-9a-z]{8,9})-[0-9a-z]{2,10}$/i.exec(sessionId.trim());
  if (!m?.[1]) return undefined;
  const parsed = Number.parseInt(m[1], 36);
  if (
    Number.isFinite(parsed) &&
    parsed >= MIN_PLAUSIBLE_EPOCH_MS &&
    parsed <= MAX_PLAUSIBLE_EPOCH_MS
  ) {
    return parsed;
  }
  return undefined;
}

export function resolveCheckpointStartedAtMs(
  cp: Pick<TaskCheckpoint, 'startedAtMs' | 'sessionId' | 'messages' | 'logs' | 'updatedAtMs'>,
): number {
  const candidates: number[] = [];
  if (typeof cp.startedAtMs === 'number' && Number.isFinite(cp.startedAtMs) && cp.startedAtMs > 0) {
    candidates.push(cp.startedAtMs);
  }
  for (const msg of cp.messages ?? []) {
    if (
      typeof msg.timestampMs === 'number' &&
      Number.isFinite(msg.timestampMs) &&
      msg.timestampMs > 0
    ) {
      candidates.push(msg.timestampMs);
      break;
    }
  }
  for (const log of cp.logs ?? []) {
    if (
      typeof log.timestampMs === 'number' &&
      Number.isFinite(log.timestampMs) &&
      log.timestampMs > 0
    ) {
      candidates.push(log.timestampMs);
      break;
    }
  }
  const fromId = parseSessionIdStartedAtMs(cp.sessionId);
  if (fromId !== undefined) {
    candidates.push(fromId);
  }
  if (candidates.length > 0) {
    return Math.min(...candidates);
  }
  return typeof cp.updatedAtMs === 'number' && Number.isFinite(cp.updatedAtMs) && cp.updatedAtMs > 0
    ? cp.updatedAtMs
    : 0;
}

function earliestTimestamp(cp: TaskCheckpoint): number {
  return resolveCheckpointStartedAtMs(cp);
}

const QUICK_GCB_USER_WRAPPER_HINT_RE =
  /\[|以下(?:为|是)本地工具|你是当前用户授权|上一条回复中的\s*GCB\/1|请继续在(?:同一条)?回复末尾输出|请基于最新指令|请继续使用\s*GCB\/1/;

/**
 * Retroactively repairs persisted user messages that leaked raw GCB protocol wrappers or
 * internal envelopes from DOM backfill (`msg-dom-u-*`):
 * - Drops leaked internal GCB envelopes (tool results, drift reminders, protocol notices).
 * - Deduplicates a wrapped `msg-dom-u-*` copy that matches the preceding unfinished user turn,
 *   transferring its `domMessageKey` so future DOM reconciliations stay anchored.
 * - Unwraps any standalone wrapped `msg-dom-u-*` message in place so raw `[本轮标识]` /
 *   `[用户追问 · ...]` boilerplate never surfaces in the Workbench.
 */
export function repairLeakedDomUserMessages(
  messages: readonly ChatMessage[],
): { messages: ChatMessage[]; changed: boolean } {
  if (messages.length === 0) {
    return { messages: [], changed: false };
  }

  let mightHaveLeakedUser = false;
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i]!;
    if (m.role !== 'user') continue;
    for (let j = 0; j < m.parts.length; j += 1) {
      const p = m.parts[j]!;
      if (p.kind === 'text' && QUICK_GCB_USER_WRAPPER_HINT_RE.test(p.text)) {
        mightHaveLeakedUser = true;
        break;
      }
    }
    if (mightHaveLeakedUser) break;
  }
  if (!mightHaveLeakedUser) {
    return { messages: messages as ChatMessage[], changed: false };
  }

  const out: ChatMessage[] = [];
  let changed = false;
  let lastUserMsg: ChatMessage | null = null;
  let hasCompletedSinceLastUser = false;

  for (const rawMsg of messages) {
    if (rawMsg.role === 'assistant') {
      if (rawMsg.parts.some((p) => p.kind === 'walkthrough')) {
        hasCompletedSinceLastUser = true;
      }
      out.push(rawMsg);
      continue;
    }

    if (rawMsg.role !== 'user') {
      out.push(rawMsg);
      continue;
    }

    const isDomSynthesizedUser = rawMsg.id.startsWith('msg-dom-u-');
    const textParts = rawMsg.parts.filter(
      (p): p is { kind: 'text'; text: string } => p.kind === 'text',
    );
    if (textParts.length === 0) {
      out.push(rawMsg);
      continue;
    }

    const nonTextParts = rawMsg.parts.filter((p) => p.kind !== 'text');
    let allTextInternal = true;
    let msgModified = false;
    let msgHadWrapper = false;
    const cleanedParts: ChatMessagePart[] = [...nonTextParts];

    for (const tp of textParts) {
      const classified = classifyDomUserTurn(tp.text);
      if (classified.isInternalGcbEnvelope) {
        msgHadWrapper = true;
        msgModified = true;
        if (classified.extractedSteeringTexts && classified.extractedSteeringTexts.length > 0) {
          for (const st of classified.extractedSteeringTexts) {
            cleanedParts.push({ kind: 'steering', text: st });
          }
        }
        continue;
      }
      allTextInternal = false;
      if (
        classified.hasGcbWrapper &&
        classified.extractedUserPrompt &&
        (isDomSynthesizedUser || Boolean(rawMsg.domMessageKey))
      ) {
        msgHadWrapper = true;
        if (classified.extractedUserPrompt !== tp.text) {
          msgModified = true;
        }
        cleanedParts.push({ kind: 'text', text: classified.extractedUserPrompt });
      } else {
        cleanedParts.push(tp);
      }
    }

    if (allTextInternal) {
      changed = true;
      if (cleanedParts.length > 0) {
        out.push({ ...rawMsg, parts: cleanedParts });
      }
      continue;
    }

    if (msgHadWrapper && isDomSynthesizedUser) {
      const cleanedText = cleanedParts
        .filter((p): p is { kind: 'text'; text: string } => p.kind === 'text')
        .map((p) => p.text.trim())
        .filter(Boolean)
        .join('\n\n');
      const cleanedNorm = normalizeComparable(cleanedText);
      if (
        cleanedNorm &&
        lastUserMsg &&
        !hasCompletedSinceLastUser &&
        normalizeComparable(extractMessageText(lastUserMsg)) === cleanedNorm &&
        (!lastUserMsg.domMessageKey ||
          !rawMsg.domMessageKey ||
          lastUserMsg.domMessageKey === rawMsg.domMessageKey)
      ) {
        if (!lastUserMsg.domMessageKey && rawMsg.domMessageKey) {
          const prevIdx = out.lastIndexOf(lastUserMsg);
          if (prevIdx !== -1) {
            const patched: ChatMessage = { ...lastUserMsg, domMessageKey: rawMsg.domMessageKey };
            out[prevIdx] = patched;
            lastUserMsg = patched;
          }
        }
        changed = true;
        continue;
      }
    }

    const nextMsg = msgModified ? { ...rawMsg, parts: cleanedParts } : rawMsg;
    if (msgModified) {
      changed = true;
    }
    out.push(nextMsg);
    if (nextMsg.parts.some((p) => p.kind === 'text')) {
      lastUserMsg = nextMsg;
      hasCompletedSinceLastUser = false;
    }
  }

  return { messages: changed ? out : [...messages], changed };
}

/**
 * Merges multiple historical IndexedDB checkpoints belonging to the same `(platform, conversationKey)`
 * into a single ordered timeline. Completely idempotent via `mergedSessionIds` + message ID deduplication.
 */
export function mergeConversationCheckpoints(
  checkpoints: readonly TaskCheckpoint[],
): { checkpoint: TaskCheckpoint; changed: boolean } | null {
  if (checkpoints.length === 0) return null;

  const sorted = [...checkpoints].sort((a, b) => {
    const updDiff = (a.updatedAtMs ?? 0) - (b.updatedAtMs ?? 0);
    if (updDiff !== 0) return updDiff;
    return earliestTimestamp(a) - earliestTimestamp(b);
  });

  if (sorted.length === 1) {
    const single = structuredClone(sorted[0]!);
    const repaired = repairLeakedDomUserMessages(single.messages ?? []);
    if (repaired.changed) {
      single.messages = repaired.messages;
      return { checkpoint: single, changed: true };
    }
    return { checkpoint: single, changed: false };
  }

  // Skip any older checkpoint whose sessionId is already recorded in a newer checkpoint's mergedSessionIds
  const alreadyMergedIntoNewer = new Set<string>();
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    const cp = sorted[i]!;
    if (alreadyMergedIntoNewer.has(cp.sessionId)) continue;
    for (const prevId of cp.mergedSessionIds ?? []) {
      if (prevId !== cp.sessionId) {
        alreadyMergedIntoNewer.add(prevId);
      }
    }
  }

  const activeChain = sorted.filter((cp) => !alreadyMergedIntoNewer.has(cp.sessionId));
  if (activeChain.length <= 1) {
    const single = structuredClone(activeChain[0] ?? sorted[sorted.length - 1]!);
    const repaired = repairLeakedDomUserMessages(single.messages ?? []);
    if (repaired.changed) {
      single.messages = repaired.messages;
      return { checkpoint: single, changed: true };
    }
    return {
      checkpoint: single,
      changed: false,
    };
  }

  const latest = structuredClone(activeChain[activeChain.length - 1]!);
  const mergedMessages: ChatMessage[] = [];
  const seenMsgIds = new Set<string>();
  const mergedLogs: ActivityLogEntry[] = [];
  const seenLogKeys = new Set<string>();
  const subagentMap = new Map<string, SubagentSummaryRecord>();
  const jobMap = new Map<string, BackgroundJobRecord>();
  const modifiedFileSet = new Set<string>();
  const mergedSessionIdSet = new Set<string>();

  let roundOffset = 0;

  for (const rawCp of activeChain) {
    mergedSessionIdSet.add(rawCp.sessionId);
    for (const id of rawCp.mergedSessionIds ?? []) {
      mergedSessionIdSet.add(id);
    }

    let maxDisplayRoundInCp = 0;
    const msgs = rawCp.messages ?? [];
    for (const m of msgs) {
      if (seenMsgIds.has(m.id)) continue;
      seenMsgIds.add(m.id);
      const clone = structuredClone(m);
      clone.originSessionId = clone.originSessionId ?? rawCp.sessionId;
      clone.originRound = clone.originRound ?? m.round;
      const baseRound = Number.isFinite(m.round) && m.round > 0 ? m.round : 1;
      clone.round = roundOffset + baseRound;
      if (baseRound > maxDisplayRoundInCp) {
        maxDisplayRoundInCp = baseRound;
      }
      mergedMessages.push(clone);
    }

    const cpRoundSpan = Math.max(
      maxDisplayRoundInCp,
      Number.isFinite(rawCp.round) && rawCp.round > 0 ? rawCp.round : 0,
    );

    for (const log of rawCp.logs ?? []) {
      const key = log.id ?? `${log.timestampMs}|${log.round}|${log.kind}|${log.summary}`;
      if (seenLogKeys.has(key)) continue;
      seenLogKeys.add(key);
      const clone = structuredClone(log);
      clone.round = roundOffset + (Number.isFinite(log.round) ? log.round : 0);
      mergedLogs.push(clone);
    }

    for (const sub of rawCp.subagents ?? []) {
      subagentMap.set(sub.subagentId, structuredClone(sub));
    }
    for (const job of rawCp.backgroundJobs ?? []) {
      jobMap.set(job.jobId, structuredClone(job));
    }
    for (const f of rawCp.modifiedFiles ?? []) {
      modifiedFileSet.add(f);
    }

    roundOffset += cpRoundSpan;
  }

  const repairedMerged = repairLeakedDomUserMessages(mergedMessages);
  latest.messages = repairedMerged.messages;
  latest.logs = mergedLogs.slice(-500);
  latest.subagents = Array.from(subagentMap.values());
  latest.backgroundJobs = Array.from(jobMap.values());
  latest.modifiedFiles = Array.from(modifiedFileSet);
  latest.mergedSessionIds = Array.from(mergedSessionIdSet);
  latest.round = Math.max(latest.round, roundOffset);
  if (!latest.accountKey) {
    for (let i = activeChain.length - 1; i >= 0; i -= 1) {
      const candidateAccount = activeChain[i]?.accountKey?.trim();
      if (candidateAccount) {
        latest.accountKey = candidateAccount;
        break;
      }
    }
  }
  if (!activeChain.every((c) => c.domSynthesized === true)) {
    delete latest.domSynthesized;
  }
  if (!hasRoundLimit(DEFAULT_MAX_ROUNDS)) {
    latest.maxRounds = DEFAULT_MAX_ROUNDS;
  } else if (hasRoundLimit(latest.maxRounds) && latest.round >= latest.maxRounds) {
    latest.maxRounds = latest.round + 30;
  }
  if (!latest.title) {
    for (let i = activeChain.length - 1; i >= 0; i -= 1) {
      const candidateTitle = activeChain[i]?.title?.trim();
      if (candidateTitle) {
        latest.title = candidateTitle;
        break;
      }
    }
  }
  latest.protocolBootstrapped = activeChain.some((c) => c.protocolBootstrapped !== false);
  const chainStartCandidates = activeChain
    .map((c) => resolveCheckpointStartedAtMs(c))
    .filter((ts) => ts > 0);
  if (chainStartCandidates.length > 0) {
    latest.startedAtMs = Math.min(...chainStartCandidates);
  }
  if (!latest.activeModelLabel) {
    for (let i = activeChain.length - 1; i >= 0; i -= 1) {
      const candidateModel = activeChain[i]?.activeModelLabel?.trim();
      if (candidateModel) {
        latest.activeModelLabel = candidateModel;
        break;
      }
    }
  }

  return { checkpoint: latest, changed: true };
}

interface DomCandidate {
  domIndex: number;
  messageKey: string;
  role: 'user' | 'assistant';
  kind: 'user_text' | 'steering' | 'assistant';
  text: string;
  normText: string;
  meta: ParsedGcbBlockMeta | null;
  normSummary: string;
  isDriftPrecedingReminder: boolean;
  hasGcbSignal: boolean;
  rawTurn: DomTranscriptTurn;
}

function buildDomCandidates(turns: readonly DomTranscriptTurn[]): {
  candidates: DomCandidate[];
  hasAnyGcbProtocol: boolean;
  latestGcbSessionId: string | null;
  assistantTurnCount: number;
  lastAssistantKey: string | null;
} {
  const candidates: DomCandidate[] = [];
  let hasAnyGcbProtocol = false;
  let latestGcbSessionId: string | null = null;
  let assistantTurnCount = 0;
  let lastAssistantKey: string | null = null;

  for (let i = 0; i < turns.length; i += 1) {
    const turn = turns[i]!;
    if (turn.role === 'user') {
      let classified: ClassifiedDomUserTurn;
      if (typeof turn.isInternalGcbEnvelope === 'boolean') {
        classified = {
          isInternalGcbEnvelope: turn.isInternalGcbEnvelope,
          extractedUserPrompt: turn.extractedUserPrompt,
          extractedSteeringTexts: turn.extractedSteeringTexts,
          hasGcbWrapper:
            turn.isInternalGcbEnvelope ||
            (turn.extractedUserPrompt !== undefined &&
              turn.extractedUserPrompt.trim() !== normalizeRawTurnText(turn.rawText)),
        };
        // Re-verify non-internal turns against the latest classifier so stale content scripts
        // can never leak newly recognized or corrupted GCB wrappers into Workbench history.
        if (!classified.isInternalGcbEnvelope) {
          const rechecked = classifyDomUserTurn(classified.extractedUserPrompt ?? turn.rawText);
          if (rechecked.isInternalGcbEnvelope || rechecked.hasGcbWrapper) {
            classified = {
              isInternalGcbEnvelope: rechecked.isInternalGcbEnvelope,
              extractedUserPrompt: rechecked.extractedUserPrompt,
              extractedSteeringTexts:
                rechecked.extractedSteeringTexts ?? classified.extractedSteeringTexts,
              hasGcbWrapper: true,
            };
          }
        }
      } else {
        classified = classifyDomUserTurn(turn.rawText);
      }

      if (classified.hasGcbWrapper) {
        hasAnyGcbProtocol = true;
      }

      if (classified.extractedSteeringTexts && classified.extractedSteeringTexts.length > 0) {
        for (let sIdx = 0; sIdx < classified.extractedSteeringTexts.length; sIdx += 1) {
          const st = classified.extractedSteeringTexts[sIdx]!;
          const norm = normalizeComparable(st);
          if (!norm) continue;
          candidates.push({
            domIndex: i,
            messageKey: `${turn.messageKey}:steer-${sIdx}`,
            role: 'user',
            kind: 'steering',
            text: st,
            normText: norm,
            meta: null,
            normSummary: '',
            isDriftPrecedingReminder: false,
            hasGcbSignal: true,
            rawTurn: turn,
          });
        }
      }

      if (classified.isInternalGcbEnvelope) continue;
      const cleanPrompt = (classified.extractedUserPrompt ?? turn.rawText).trim();
      const norm = normalizeComparable(cleanPrompt);
      if (!norm) continue;
      candidates.push({
        domIndex: i,
        messageKey: turn.messageKey,
        role: 'user',
        kind: 'user_text',
        text: cleanPrompt,
        normText: norm,
        meta: null,
        normSummary: '',
        isDriftPrecedingReminder: false,
        hasGcbSignal: Boolean(classified.hasGcbWrapper),
        rawTurn: turn,
      });
      continue;
    }

    // Assistant turn
    assistantTurnCount += 1;
    lastAssistantKey = turn.messageKey;
    const meta = parseFirstGcbBlock(turn.gcbCodeBlocks);
    if (meta) {
      hasAnyGcbProtocol = true;
      if (meta.session) {
        latestGcbSessionId = meta.session;
      }
    }
    const prose = stripRenderedGcbBlocks(turn.displayProse ?? turn.rawText ?? '')
      .replace(/\s*(?:Code\s+snippet|代码片段)\s*$/gim, '')
      .trim();
    const norm = normalizeComparable(prose);
    const normSummary = meta?.summary ? normalizeComparable(meta.summary) : '';

    if (!norm && !meta) continue;

    // Check if the immediately following user turn in the DOM was a protocol drift reminder
    const nextTurn = turns[i + 1];
    const nextRaw = nextTurn?.role === 'user' ? normalizeRawTurnText(nextTurn.rawText) : '';
    const isDriftPrecedingReminder =
      nextRaw.startsWith('[协议自愈提醒') ||
      nextRaw.startsWith('[格式提醒]') ||
      nextRaw.startsWith('上一条回复中的 GCB/1 协议块缺失或格式无效');

    candidates.push({
      domIndex: i,
      messageKey: turn.messageKey,
      role: 'assistant',
      kind: 'assistant',
      text: prose,
      normText: norm,
      meta,
      normSummary,
      isDriftPrecedingReminder,
      hasGcbSignal: Boolean(meta),
      rawTurn: turn,
    });
  }

  return {
    candidates,
    hasAnyGcbProtocol,
    latestGcbSessionId,
    assistantTurnCount,
    lastAssistantKey,
  };
}

function assistantTextsMatch(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const minLen = Math.min(a.length, b.length);
  if (minLen >= 24) {
    const headLen = Math.min(80, minLen);
    if (a.slice(0, headLen) === b.slice(0, headLen)) return true;
    const tailLen = Math.min(64, minLen);
    if (minLen >= 60 && a.slice(-tailLen) === b.slice(-tailLen)) return true;
    if (a.includes(b.slice(0, Math.min(60, b.length))) || b.includes(a.slice(0, Math.min(60, a.length)))) {
      return true;
    }
  }
  return false;
}

function candidateMatchesMessage(
  cand: DomCandidate,
  msg: ChatMessage,
  fallbackSessionId: string,
): boolean {
  if (msg.domMessageKey && msg.domMessageKey === cand.messageKey) {
    return true;
  }

  if (cand.kind === 'steering') {
    if (msg.role !== 'user') return false;
    return msg.parts.some(
      (p) => p.kind === 'steering' && normalizeComparable(p.text) === cand.normText,
    );
  }

  if (cand.kind === 'user_text') {
    if (msg.role !== 'user') return false;
    const msgNorm = normalizeComparable(extractMessageText(msg));
    if (!msgNorm) return false;
    if (msgNorm === cand.normText) return true;
    const minLen = Math.min(msgNorm.length, cand.normText.length);
    if (minLen >= 32) {
      const prefix = Math.min(80, minLen);
      if (msgNorm.slice(0, prefix) === cand.normText.slice(0, prefix)) return true;
    }
    return false;
  }

  // Assistant match
  if (msg.role !== 'assistant') return false;

  // 1. Exact GCB envelope identity (session + round) when compatible part kind
  if (cand.meta?.session && typeof cand.meta.round === 'number') {
    const msgSession = msg.originSessionId ?? fallbackSessionId;
    const msgRound = msg.originRound ?? msg.round;
    if (msgSession === cand.meta.session && msgRound === cand.meta.round) {
      const msgHasWalkthrough = msg.parts.some((p) => p.kind === 'walkthrough');
      const msgHasTools = msg.parts.some(
        (p) => p.kind === 'tool_chain' || p.kind === 'tool_card' || p.kind === 'subagent_group',
      );
      if (cand.meta.type === 'done' && (msgHasWalkthrough || msg.isDriftRecoveryProse)) {
        return true;
      }
      if (cand.meta.type === 'calls' && msgHasTools) {
        return true;
      }
      if (cand.meta.type === 'ask' && !msgHasWalkthrough && !msgHasTools) {
        return true;
      }
    }
  }

  // 2. Walkthrough summary exact/prefix match
  if (cand.normSummary) {
    const msgWt = normalizeComparable(extractWalkthroughSummary(msg));
    if (msgWt && assistantTextsMatch(cand.normSummary, msgWt)) {
      return true;
    }
  }

  // 3. Display prose match
  const msgNorm = normalizeComparable(extractMessageText(msg));
  if (cand.normText && msgNorm && assistantTextsMatch(cand.normText, msgNorm)) {
    return true;
  }

  // 4. Tool call IDs match (for tool-only rounds with empty prose)
  if (cand.meta?.type === 'calls' && cand.meta.calls && cand.meta.calls.length > 0 && !cand.normText && !msgNorm) {
    const msgTools: string[] = [];
    for (const p of msg.parts) {
      if (p.kind === 'tool_chain') {
        for (const it of p.items) msgTools.push(it.toolName);
      } else if (p.kind === 'tool_card') {
        msgTools.push(p.item.toolName);
      }
    }
    if (
      msgTools.length === cand.meta.calls.length &&
      msgTools.every((n, idx) => n === cand.meta!.calls![idx]!.name)
    ) {
      return true;
    }
  }

  return false;
}

function materializeCandidateMessage(
  cand: DomCandidate,
  displayRound: number,
  timestampMs: number,
  idSuffix: string,
): ChatMessage {
  if (cand.kind === 'steering') {
    return {
      id: `msg-dom-st-${idSuffix}`,
      role: 'user',
      round: displayRound,
      timestampMs,
      parts: [{ kind: 'steering', text: cand.text }],
      domMessageKey: cand.messageKey,
    };
  }

  if (cand.kind === 'user_text') {
    return {
      id: `msg-dom-u-${idSuffix}`,
      role: 'user',
      round: displayRound,
      timestampMs,
      parts: [{ kind: 'text', text: cand.text }],
      domMessageKey: cand.messageKey,
    };
  }

  const parts: ChatMessagePart[] = [];
  if (cand.text) {
    parts.push({ kind: 'text', text: cand.text });
  }

  const meta = cand.meta;
  if (meta?.type === 'calls' && meta.calls && meta.calls.length > 0) {
    const readItems: ToolCallCardItem[] = [];
    const otherItems: ToolCallCardItem[] = [];
    for (const call of meta.calls) {
      const card: ToolCallCardItem = {
        id: `${idSuffix}-${call.id}`,
        toolName: call.name,
        summary: summarizeSynthesizedToolCall(call.name, call.args),
        status: 'ok',
      };
      if (READ_ONLY_TOOLS.has(call.name as ToolName)) {
        readItems.push(card);
      } else {
        otherItems.push(card);
      }
    }
    if (readItems.length > 0) {
      parts.push({ kind: 'tool_chain', items: readItems });
    }
    for (const it of otherItems) {
      parts.push({ kind: 'tool_card', item: it });
    }
  } else if (meta?.type === 'ask' && meta.question && !cand.text.includes(meta.question)) {
    parts.push({ kind: 'text', text: meta.question });
  } else if (meta?.type === 'done' && !cand.isDriftPrecedingReminder) {
    parts.push({
      kind: 'walkthrough',
      summary: meta.summary || '已完成本轮回复。',
      modifiedFiles: [],
      testStatus: meta.tests ?? 'not_run',
      rounds: meta.round ?? displayRound,
    });
  }

  if (parts.length === 0) {
    parts.push({ kind: 'text', text: meta?.summary || '（已同步历史回复）' });
  }

  return {
    id: `msg-dom-a-${idSuffix}`,
    role: 'assistant',
    round: displayRound,
    timestampMs,
    parts,
    isDriftRecoveryProse: cand.isDriftPrecedingReminder || undefined,
    originSessionId: meta?.session,
    originRound: meta?.round,
    domMessageKey: cand.messageKey,
  };
}

function interpolateTimestamp(
  prevTs: number | null,
  nextTs: number | null,
  stepIndex: number,
  totalSteps: number,
  nowMs: number,
): number {
  if (prevTs !== null && nextTs !== null && nextTs > prevTs) {
    const gap = nextTs - prevTs;
    return Math.round(prevTs + (gap * (stepIndex + 1)) / (totalSteps + 1));
  }
  if (nextTs !== null) {
    return Math.max(0, nextTs - (totalSteps - stepIndex) * 1000);
  }
  if (prevTs !== null) {
    return prevTs + (stepIndex + 1) * 1000;
  }
  return Math.max(0, nowMs - (totalSteps - stepIndex) * 1000);
}

export interface DomReconcileFallback {
  platform: WebModelPlatform;
  tabId: number;
  workspaceId: string;
  accountKey?: string;
  projectId?: string;
  projectName: string;
  os: string;
  mode: PermissionMode;
  autoSend: boolean;
  agentAllowedCommands?: string[];
  nowMs?: number;
  /** When true (e.g. active PAUSED task), never mutate cp.state/round/waitBaseline metadata. */
  preserveRuntimeMeta?: boolean;
}

/**
 * Returns true for legacy checkpoints that were auto-synthesized purely from an external
 * (non-Workbench) Gemini / AI Studio conversation and never ran a Workbench GCB/1 turn.
 */
export function isExternalNonWorkbenchCheckpoint(
  cp: Pick<TaskCheckpoint, 'protocolBootstrapped'> | null | undefined,
): boolean {
  return Boolean(cp && cp.protocolBootstrapped === false);
}

/**
 * Non-destructively reconciles an existing Workbench checkpoint with the currently visible
 * Gemini / AI Studio DOM transcript:
 * - Never deletes already-saved IndexedDB messages (safe against virtual scrolling / lazy load).
 * - Backfills missing earlier turns, dropped middle turns (e.g. R14 drift report between R13 and R15),
 *   and manually-sent later turns in exact chronological position via monotone anchor alignment.
 * - Repairs legacy orphan `"-"` bullet lines on matched stored assistant messages using fresh DOM prose.
 * - Strictly refuses to synthesize new checkpoints for external (non-Workbench) conversations (`!baseCp`).
 */
export function reconcileCheckpointWithDomTranscript(
  baseCp: TaskCheckpoint | null,
  transcript: ConversationTranscript | null,
  fallback: DomReconcileFallback,
): { checkpoint: TaskCheckpoint | null; changed: boolean } {
  // Workbench ONLY manages sessions it created itself; never import external web conversations.
  if (!baseCp || isExternalNonWorkbenchCheckpoint(baseCp)) {
    return { checkpoint: null, changed: false };
  }

  const nowMs = fallback.nowMs ?? Date.now();
  const turns = transcript?.turns ?? [];

  // Existing Workbench checkpoint -> heal any previously leaked DOM user wrappers first.
  const cp = structuredClone(baseCp);
  const repairedInitial = repairLeakedDomUserMessages(cp.messages ?? []);
  let changed = repairedInitial.changed;
  if (repairedInitial.changed) {
    cp.messages = repairedInitial.messages;
  }

  if (turns.length === 0) {
    return { checkpoint: cp, changed };
  }

  const {
    candidates,
    hasAnyGcbProtocol,
    assistantTurnCount,
    lastAssistantKey,
  } = buildDomCandidates(turns);

  if (candidates.length === 0) {
    return { checkpoint: cp, changed };
  }

  // Existing Workbench checkpoint -> monotone anchor alignment (never delete stored messages!)
  const existing = cp.messages ?? [];

  // Compute globally optimal monotone matching `(candIdx -> msgIdx)` via LCS DP
  // so a repeated short message (e.g. "ok" / "继续") never greedily skips real earlier turns.
  const n = candidates.length;
  const m = existing.length;
  const anchors: Array<{ candIdx: number; msgIdx: number }> = [];
  if (n > 0 && m > 0) {
    const matchGrid: Uint8Array = new Uint8Array(n * m);
    const dp: Int32Array = new Int32Array((n + 1) * (m + 1));
    const cols = m + 1;
    for (let i = n - 1; i >= 0; i -= 1) {
      const cand = candidates[i]!;
      for (let j = m - 1; j >= 0; j -= 1) {
        if (candidateMatchesMessage(cand, existing[j]!, cp.sessionId)) {
          matchGrid[i * m + j] = 1;
          dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)]! + 1;
        } else {
          const skipCand = dp[(i + 1) * cols + j]!;
          const skipMsg = dp[i * cols + (j + 1)]!;
          dp[i * cols + j] = skipCand >= skipMsg ? skipCand : skipMsg;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (
        matchGrid[i * m + j] === 1 &&
        dp[i * cols + j] === dp[(i + 1) * cols + (j + 1)]! + 1
      ) {
        anchors.push({ candIdx: i, msgIdx: j });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j]! >= dp[i * cols + (j + 1)]!) {
        i += 1;
      } else {
        j += 1;
      }
    }
  }

  const countRichMarkers = (text: string): number => {
    let score = 0;
    const callouts = text.match(/^>\s*\[!(?:NOTE|INFO|TIP|IMPORTANT|WARNING|CAUTION|DANGER)\]/gim);
    if (callouts) score += callouts.length * 3;
    const steps = text.match(/^:::step\s+\d+/gm);
    if (steps) score += steps.length * 2;
    const tables = text.match(/^\|(?:\s*:?-{3,}:?\s*\|)+/gm);
    if (tables) score += tables.length * 3;
    const quotes = text.match(/^>\s+\S/gm);
    if (quotes) score += quotes.length;
    return score;
  };

  // Repair legacy orphan `-` bullet prose or upgrade flattened prose when fresh DOM extraction carries richer structure
  for (const anchor of anchors) {
    const cand = candidates[anchor.candIdx]!;
    const msg = existing[anchor.msgIdx]!;
    if (cand.kind === 'assistant' && cand.text && !hasLegacyOrphanBulletLines(cand.text)) {
      const textPartIdx = msg.parts.findIndex((p) => p.kind === 'text');
      if (textPartIdx !== -1) {
        const storedText = (msg.parts[textPartIdx] as { kind: 'text'; text: string }).text;
        const upgradesStructure =
          cand.text.length >= storedText.length * 0.75 &&
          countRichMarkers(cand.text) > countRichMarkers(storedText);
        if (hasLegacyOrphanBulletLines(storedText) || upgradesStructure) {
          msg.parts[textPartIdx] = { kind: 'text', text: cand.text };
          changed = true;
        }
      }
    }
    if (!msg.domMessageKey) {
      msg.domMessageKey = cand.messageKey;
    }
  }

  const convTag = (transcript?.conversationKey ?? cp.binding.conversationKey)
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(-8) || 'hist';

  const result: ChatMessage[] = [];
  let prevCandIdx = -1;
  let prevMsgIdx = -1;

  const insertGapCandidates = (
    startCand: number,
    endCand: number,
    prevMsg: ChatMessage | null,
    nextMsg: ChatMessage | null,
  ) => {
    const count = endCand - startCand;
    if (count <= 0) return;
    changed = true;
    const prevTs = prevMsg?.timestampMs ?? null;
    const nextTs = nextMsg?.timestampMs ?? null;
    const baseRound = prevMsg?.round ?? 0;

    let assistantOffset = 0;
    for (let k = 0; k < count; k += 1) {
      const cIdx = startCand + k;
      const cand = candidates[cIdx]!;
      if (cand.kind === 'assistant') assistantOffset += 1;

      let displayRound: number;
      if (
        cand.meta?.round &&
        (!cand.meta.session || cand.meta.session === prevMsg?.originSessionId || cand.meta.session === nextMsg?.originSessionId) &&
        prevMsg &&
        nextMsg &&
        cand.meta.round > prevMsg.round &&
        cand.meta.round < nextMsg.round
      ) {
        displayRound = cand.meta.round;
      } else if (prevMsg && nextMsg && nextMsg.round - prevMsg.round > assistantOffset) {
        displayRound = prevMsg.round + Math.max(1, assistantOffset);
      } else if (prevMsg) {
        displayRound = baseRound + Math.max(1, cand.kind === 'user_text' ? assistantOffset + 1 : assistantOffset);
      } else {
        displayRound = Math.max(1, cand.kind === 'user_text' ? assistantOffset + 1 : assistantOffset);
      }

      const ts = interpolateTimestamp(prevTs, nextTs, k, count, nowMs);
      result.push(
        materializeCandidateMessage(cand, displayRound, ts, `${convTag}-${nowMs.toString(36)}-${cIdx}`),
      );
    }
  };

  if (anchors.length === 0) {
    // No overlap found: prepend earlier DOM history ahead of existing messages when existing starts later
    // (only insert if existing is empty or DOM has genuine distinct turns without matching existing)
    if (existing.length === 0) {
      insertGapCandidates(0, candidates.length, null, null);
    } else {
      // Check if latest existing message is clearly newer than all DOM turns or vice versa;
      // safest default when user started a fresh session on an old conversation is DOM precedes existing.
      insertGapCandidates(0, candidates.length, null, existing[0]!);
      result.push(...existing);
    }
  } else {
    for (const anchor of anchors) {
      // Push any stored messages that appeared between previous anchor and this anchor
      for (let m = prevMsgIdx + 1; m < anchor.msgIdx; m += 1) {
        result.push(existing[m]!);
      }
      const prevMsg = result.length > 0 ? result[result.length - 1]! : null;
      const nextMsg = existing[anchor.msgIdx]!;
      insertGapCandidates(prevCandIdx + 1, anchor.candIdx, prevMsg, nextMsg);
      result.push(nextMsg);
      prevCandIdx = anchor.candIdx;
      prevMsgIdx = anchor.msgIdx;
    }

    // Remaining stored messages after last anchor
    for (let m = prevMsgIdx + 1; m < existing.length; m += 1) {
      result.push(existing[m]!);
    }
    // Trailing new DOM turns after last anchor (e.g. user sent directly in left Gemini pane)
    const lastExisting = result.length > 0 ? result[result.length - 1]! : null;
    insertGapCandidates(prevCandIdx + 1, candidates.length, lastExisting, null);
  }

  if (changed) {
    // Ensure round numbers stay monotonically non-decreasing if we prepended earlier history
    let maxRoundSeen = 0;
    let needsMonotonicBump = false;
    for (const m of result) {
      if (m.role === 'assistant') {
        if (m.round < maxRoundSeen) {
          needsMonotonicBump = true;
          break;
        }
        maxRoundSeen = m.round;
      }
    }
    if (needsMonotonicBump) {
      let runningRound = 0;
      for (const m of result) {
        if (m.role === 'assistant') {
          runningRound += 1;
          m.originRound = m.originRound ?? m.round;
          m.round = runningRound;
        } else {
          m.originRound = m.originRound ?? m.round;
          m.round = Math.max(1, runningRound + 1);
        }
      }
    }
    cp.messages = result;

    if (!fallback.preserveRuntimeMeta) {
      const highestRound = result.reduce(
        (acc, m) => (m.role === 'assistant' && m.round > acc ? m.round : acc),
        cp.round,
      );
      cp.round = Math.max(cp.round, highestRound);
      if (!hasRoundLimit(DEFAULT_MAX_ROUNDS)) {
        cp.maxRounds = DEFAULT_MAX_ROUNDS;
      } else if (hasRoundLimit(cp.maxRounds) && cp.round >= cp.maxRounds) {
        cp.maxRounds = cp.round + 30;
      }
      if (assistantTurnCount > (cp.waitBaselineCount ?? 0)) {
        cp.waitBaselineCount = assistantTurnCount;
        cp.waitBaselineKey = lastAssistantKey;
      }
      if (hasAnyGcbProtocol && cp.protocolBootstrapped === false) {
        cp.protocolBootstrapped = true;
      }
    }
  }

  // Always keep binding tab/document/route fresh when safe
  if (!fallback.preserveRuntimeMeta && transcript) {
    if (cp.binding.conversationKey === transcript.conversationKey) {
      if (cp.binding.tabId !== fallback.tabId) {
        cp.binding.tabId = fallback.tabId;
      }
      if (cp.binding.documentId !== transcript.documentId) {
        cp.binding.documentId = transcript.documentId;
      }
      if (transcript.route && cp.binding.route !== transcript.route) {
        cp.binding.route = transcript.route;
      }
    }
  }

  return { checkpoint: cp, changed };
}

/**
 * Produces compact sidebar thread summaries grouped uniquely by `(platform, conversationKey)`
 * sorted most-recently-updated first.
 */
export function summarizeRecentSessions(
  checkpoints: readonly TaskCheckpoint[],
  maxCount = 12,
): SessionThreadSummary[] {
  const byKey = new Map<string, TaskCheckpoint[]>();
  for (const cp of checkpoints) {
    if (isExternalNonWorkbenchCheckpoint(cp)) continue;
    const platform: WebModelPlatform = cp.platform ?? 'gemini';
    const convKey = cp.binding?.conversationKey;
    if (!convKey || convKey === 'conv:new') continue;
    const mapKey = `${platform}::${convKey}`;
    const list = byKey.get(mapKey);
    if (list) list.push(cp);
    else byKey.set(mapKey, [cp]);
  }

  const summaries: SessionThreadSummary[] = [];
  for (const list of byKey.values()) {
    const sorted = [...list].sort((a, b) => (a.updatedAtMs ?? 0) - (b.updatedAtMs ?? 0));
    const mergedIntoNewer = new Set<string>();
    for (let i = sorted.length - 1; i >= 0; i -= 1) {
      const item = sorted[i]!;
      if (mergedIntoNewer.has(item.sessionId)) continue;
      for (const prevId of item.mergedSessionIds ?? []) {
        if (prevId !== item.sessionId) mergedIntoNewer.add(prevId);
      }
    }
    const activeChain = sorted.filter((item) => !mergedIntoNewer.has(item.sessionId));
    const latest = activeChain[activeChain.length - 1] ?? sorted[sorted.length - 1]!;
    const totalRound =
      activeChain.length > 1
        ? activeChain.reduce(
            (sum, item) => sum + (Number.isFinite(item.round) && item.round > 0 ? item.round : 0),
            0,
          )
        : latest.round;

    let resolvedTitle = latest.title?.trim() || undefined;
    if (!resolvedTitle) {
      for (let i = activeChain.length - 1; i >= 0; i -= 1) {
        const t = activeChain[i]?.title?.trim();
        if (t) {
          resolvedTitle = t;
          break;
        }
      }
    }
    if (!resolvedTitle) {
      outer: for (const item of activeChain) {
        for (const msg of item.messages ?? []) {
          if (msg.role !== 'user') continue;
          for (const part of msg.parts) {
            if (part.kind !== 'text') continue;
            const firstLine = part.text
              .replace(/\r\n/g, '\n')
              .split('\n')
              .map((l) => l.replace(/^[#>*\-\s]+/, '').replace(/[`*_~]/g, '').replace(/\s+/g, ' ').trim())
              .find((l) => l.length > 0);
            if (firstLine) {
              resolvedTitle = firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
              break outer;
            }
          }
        }
      }
    }

    const pendingApproval = Boolean(latest.pendingApproval) || latest.state === 'APPROVAL';
    const pendingOutbound = isPendingManualSendCheckpoint(latest);
    const autoSending = isAutoSendingCheckpoint(latest);
    const needsAttention = isAttentionPausedCheckpoint(latest);
    const startCandidates = activeChain
      .map((item) => resolveCheckpointStartedAtMs(item))
      .filter((ts) => ts > 0);
    const startedAtMs =
      startCandidates.length > 0 ? Math.min(...startCandidates) : (latest.updatedAtMs ?? 0);
    summaries.push({
      sessionId: latest.sessionId,
      platform: latest.platform ?? 'gemini',
      conversationKey: latest.binding.conversationKey,
      route: latest.binding.route,
      workspaceId: latest.binding.workspaceId,
      ...(latest.projectId ? { projectId: latest.projectId } : {}),
      projectName: latest.projectName,
      ...(resolvedTitle ? { title: resolvedTitle } : {}),
      round: Math.max(latest.round, totalRound),
      state: latest.state,
      summary: latest.currentActivity ?? latest.finalSummary ?? latest.recentSummary ?? '',
      ...(startedAtMs > 0 ? { startedAtMs } : {}),
      updatedAtMs: latest.updatedAtMs ?? 0,
      ...(pendingApproval ? { hasPendingApproval: true } : {}),
      ...(latest.pendingFileLock ? { hasPendingFileLock: true } : {}),
      ...(pendingOutbound ? { hasPendingOutbound: true } : {}),
      ...(autoSending ? { isAutoSending: true } : {}),
      ...(needsAttention ? { needsAttention: true } : {}),
      ...(latest.dockCallerAgent ? { dockCallerAgent: latest.dockCallerAgent } : {}),
      ...(latest.dockWorkspaceRoot ? { dockWorkspaceRoot: latest.dockWorkspaceRoot } : {}),
      ...(latest.dockTaskId ? { dockTaskId: latest.dockTaskId } : {}),
      ...(latest.dockConvId ? { dockConvId: latest.dockConvId } : {}),
    });
  }

  summaries.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  return summaries.slice(0, maxCount);
}
