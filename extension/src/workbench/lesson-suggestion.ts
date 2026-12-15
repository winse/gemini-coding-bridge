import type {
  ActivityLogEntry,
  ChatMessage,
  SubagentSummaryRecord,
  TaskCheckpoint,
  ToolCallCardItem,
} from '../storage/indexeddb';

export type LessonSaveTarget = 'project_agents' | 'global_lessons';

export interface ConversationLessonSuggestion {
  /** True when the conversation contains troubleshooting/error signals worth storing as a lesson. */
  hasCandidate: boolean;
  /** True when `lesson_record` or an `AGENTS.md` edit already succeeded after the latest failure. */
  alreadySaved: boolean;
  /** Number of detected non-trivial command/tool failures in this conversation. */
  failedCount: number;
  /** Up to 3 deduplicated concise labels of failed commands or tools (e.g. `npm run typecheck`). */
  failedLabels: string[];
  /** True when the session showed subsequent recovery (later passing command/test or completion). */
  recovered: boolean;
  /** True when host L2 circuit-breaker or lesson hints appeared in command output. */
  circuitBreakerHit: boolean;
  /** Stable key for per-session dismiss/seen/saved tracking; changes only when new failures occur. */
  evidenceKey: string;
  /** Concise human-readable description of detected troubleshooting signals. */
  detailText: string;
}

type OrderPos = readonly [round: number, seq: number];

interface NormalizedEvent {
  pos: OrderPos;
  dedupeKey: string;
  kind: 'failure' | 'recovery' | 'save_global' | 'save_project';
  label: string;
  circuitBreakerHit?: boolean;
}

const COMMAND_TOOL_NAMES = new Set(['run_command', 'start_job', 'poll_job']);
const LESSON_TOOL_NAMES = new Set(['lesson_search', 'lesson_record']);
const WRITE_TOOL_NAMES = new Set(['edit_files', 'write_file']);

function comparePos(a: OrderPos, b: OrderPos): number {
  if (a[0] !== b[0]) return a[0] - b[0];
  return a[1] - b[1];
}

function isProjectAgentsPath(rawPath: string): boolean {
  const normalized = rawPath.replace(/\\/g, '/').trim().toLowerCase();
  if (!normalized) return false;
  const base = normalized.split('/').pop() ?? normalized;
  return base === 'agents.md';
}

function hasProjectAgentsTarget(paths?: readonly string[]): boolean {
  return Boolean(paths && paths.some((p) => isProjectAgentsPath(p)));
}

function compactLabel(raw: string | undefined | null, maxLen = 44): string {
  if (!raw) return '';
  const cleaned = raw
    .replace(/\s+/g, ' ')
    .replace(/^(?:已?执行命令|执行|运行命令|运行|后台作业完成(?:\s*\([^)]*\))?[:：]?)\s*/u, '')
    .replace(/\s*\[exit\s+-?\d+\]\s*$/i, '')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function isCommandOrWorkTool(toolName?: string, commandLine?: string): boolean {
  if (commandLine && commandLine.trim().length > 0) return true;
  if (!toolName) return false;
  return (
    COMMAND_TOOL_NAMES.has(toolName) ||
    WRITE_TOOL_NAMES.has(toolName) ||
    toolName.startsWith('local_mcp__')
  );
}

function hasCircuitBreakerCue(text?: string | null): boolean {
  if (!text) return false;
  return text.includes('[熔断警告]') || text.includes('[经验库命中') || text.includes('STOP_IDENTICAL_RETRY');
}

function classifyLogEntry(log: ActivityLogEntry, seq: number): NormalizedEvent | null {
  if (log.kind === 'protocol' || log.kind === 'approval' || log.status === 'rejected') {
    return null;
  }
  const round = typeof log.round === 'number' && Number.isFinite(log.round) ? log.round : 0;
  const toolName = log.toolName?.trim() || '';
  const cmdLabel = compactLabel(log.commandLine);
  const label = cmdLabel || compactLabel(log.summary) || toolName || '命令执行';
  const cbHit =
    hasCircuitBreakerCue(log.stderr) ||
    hasCircuitBreakerCue(log.detail) ||
    hasCircuitBreakerCue(log.rawOutputJson);

  if (toolName === 'lesson_record' && log.status === 'ok') {
    return {
      pos: [round, seq],
      dedupeKey: `save_global|${round}|${toolName}`,
      kind: 'save_global',
      label: 'lesson_record',
    };
  }
  if (WRITE_TOOL_NAMES.has(toolName) && log.status === 'ok' && hasProjectAgentsTarget(log.targetPaths)) {
    return {
      pos: [round, seq],
      dedupeKey: `save_project|${round}|agents.md`,
      kind: 'save_project',
      label: 'AGENTS.md',
    };
  }
  if (LESSON_TOOL_NAMES.has(toolName)) {
    return null;
  }

  const exitFailed = typeof log.exitCode === 'number' && log.exitCode !== 0;
  const isFailure =
    (isCommandOrWorkTool(toolName, log.commandLine) && (log.status === 'error' || exitFailed)) ||
    cbHit;
  if (isFailure) {
    return {
      pos: [round, seq],
      dedupeKey: `fail|${round}|${toolName || 'cmd'}|${label.toLowerCase()}`,
      kind: 'failure',
      label,
      circuitBreakerHit: cbHit,
    };
  }

  const isRecoverySuccess =
    isCommandOrWorkTool(toolName, log.commandLine) &&
    log.status === 'ok' &&
    (log.exitCode === undefined || log.exitCode === null || log.exitCode === 0);
  if (isRecoverySuccess) {
    return {
      pos: [round, seq],
      dedupeKey: `ok|${round}|${toolName || 'cmd'}|${label.toLowerCase()}`,
      kind: 'recovery',
      label,
    };
  }

  return null;
}

function classifyToolCard(card: ToolCallCardItem, round: number, seq: number): NormalizedEvent | null {
  if (card.status === 'rejected' || card.status === 'running') {
    return null;
  }
  const toolName = card.toolName?.trim() || '';
  const cmdLabel = compactLabel(card.commandLine);
  const label = cmdLabel || compactLabel(card.summary) || toolName || '命令执行';

  if (toolName === 'lesson_record' && card.status === 'ok') {
    return {
      pos: [round, seq],
      dedupeKey: `save_global|${round}|${toolName}`,
      kind: 'save_global',
      label: 'lesson_record',
    };
  }
  if (WRITE_TOOL_NAMES.has(toolName) && card.status === 'ok' && hasProjectAgentsTarget(card.targetPaths)) {
    return {
      pos: [round, seq],
      dedupeKey: `save_project|${round}|agents.md`,
      kind: 'save_project',
      label: 'AGENTS.md',
    };
  }
  if (LESSON_TOOL_NAMES.has(toolName)) {
    return null;
  }

  const exitFailed = typeof card.exitCode === 'number' && card.exitCode !== 0;
  if (isCommandOrWorkTool(toolName, card.commandLine) && (card.status === 'error' || exitFailed)) {
    return {
      pos: [round, seq],
      dedupeKey: `fail|${round}|${toolName || 'cmd'}|${label.toLowerCase()}`,
      kind: 'failure',
      label,
    };
  }

  if (
    isCommandOrWorkTool(toolName, card.commandLine) &&
    card.status === 'ok' &&
    (card.exitCode === undefined || card.exitCode === null || card.exitCode === 0)
  ) {
    return {
      pos: [round, seq],
      dedupeKey: `ok|${round}|${toolName || 'cmd'}|${label.toLowerCase()}`,
      kind: 'recovery',
      label,
    };
  }

  return null;
}

function collectEventsFromStream(
  logs: readonly ActivityLogEntry[] | undefined,
  messages: readonly ChatMessage[] | undefined,
  events: NormalizedEvent[],
  seqCounter: { value: number },
): void {
  const logKeyCounts = new Map<string, number>();

  if (logs) {
    for (const log of logs) {
      const ev = classifyLogEntry(log, seqCounter.value++);
      if (!ev) continue;
      logKeyCounts.set(ev.dedupeKey, (logKeyCounts.get(ev.dedupeKey) ?? 0) + 1);
      events.push(ev);
    }
  }

  const pushMessageEvent = (ev: NormalizedEvent | null): void => {
    if (!ev) return;
    const remaining = logKeyCounts.get(ev.dedupeKey) ?? 0;
    if (remaining > 0) {
      logKeyCounts.set(ev.dedupeKey, remaining - 1);
      return;
    }
    events.push(ev);
  };

  if (messages) {
    for (const msg of messages) {
      const round = typeof msg.round === 'number' && Number.isFinite(msg.round) ? msg.round : 0;
      for (const part of msg.parts ?? []) {
        if (part.kind === 'tool_card') {
          pushMessageEvent(classifyToolCard(part.item, round, seqCounter.value++));
        } else if (part.kind === 'tool_chain') {
          for (const item of part.items ?? []) {
            pushMessageEvent(classifyToolCard(item, round, seqCounter.value++));
          }
        }
      }
    }
  }
}

export type LessonDetectionCheckpoint = Pick<
  TaskCheckpoint,
  'sessionId' | 'state' | 'testStatus' | 'logs' | 'messages' | 'subagents' | 'domSynthesized'
>;

/**
 * Detects whether the active conversation contains concrete troubleshooting/error experience
 * worth offering to persist into either the project's `AGENTS.md` or the user's global
 * `~/.gcb/lessons/` library.
 */
export function detectConversationLessonSuggestion(
  cp: LessonDetectionCheckpoint | null | undefined,
): ConversationLessonSuggestion {
  const empty: ConversationLessonSuggestion = {
    hasCandidate: false,
    alreadySaved: false,
    failedCount: 0,
    failedLabels: [],
    recovered: false,
    circuitBreakerHit: false,
    evidenceKey: '',
    detailText: '',
  };

  if (!cp) return empty;
  const hasAnyLogs = (cp.logs?.length ?? 0) > 0;
  const hasAnyMessages = (cp.messages?.length ?? 0) > 0;
  const hasAnySubagents = (cp.subagents?.length ?? 0) > 0;
  if (cp.domSynthesized && !hasAnyLogs && !hasAnyMessages && !hasAnySubagents) {
    return empty;
  }

  const events: NormalizedEvent[] = [];
  const seqCounter = { value: 1 };

  collectEventsFromStream(cp.logs, cp.messages, events, seqCounter);

  if (cp.subagents) {
    for (const sub of cp.subagents as readonly SubagentSummaryRecord[]) {
      collectEventsFromStream(sub.logs, sub.messages, events, seqCounter);
    }
  }

  let failedCount = 0;
  const failedLabels: string[] = [];
  const failedLabelsLower = new Set<string>();
  let firstFailurePos: OrderPos | null = null;
  let lastFailurePos: OrderPos | null = null;
  let lastSavePos: OrderPos | null = null;
  let hasPostFailureSuccess = false;
  let circuitBreakerHit = false;

  for (const ev of events) {
    if (ev.kind === 'failure') {
      failedCount += 1;
      if (ev.circuitBreakerHit) circuitBreakerHit = true;
      if (!firstFailurePos || comparePos(ev.pos, firstFailurePos) < 0) {
        firstFailurePos = ev.pos;
      }
      if (!lastFailurePos || comparePos(ev.pos, lastFailurePos) > 0) {
        lastFailurePos = ev.pos;
      }
      const lower = ev.label.toLowerCase();
      if (ev.label && !failedLabelsLower.has(lower) && failedLabels.length < 3) {
        failedLabelsLower.add(lower);
        failedLabels.push(ev.label);
      }
    } else if (ev.kind === 'save_global' || ev.kind === 'save_project') {
      if (!lastSavePos || comparePos(ev.pos, lastSavePos) > 0) {
        lastSavePos = ev.pos;
      }
    }
  }

  if (failedCount === 0 || !firstFailurePos || !lastFailurePos) {
    return empty;
  }

  for (const ev of events) {
    if (ev.kind === 'recovery' && comparePos(ev.pos, firstFailurePos) > 0) {
      hasPostFailureSuccess = true;
      break;
    }
  }

  const recovered =
    hasPostFailureSuccess || cp.testStatus === 'passed' || cp.state === 'COMPLETED';
  const alreadySaved = Boolean(lastSavePos && comparePos(lastSavePos, lastFailurePos) >= 0);

  const evidenceKey = `${cp.sessionId}|${failedCount}|${lastFailurePos[0]}|${failedLabels.join(',')}`;
  const labelPreview = failedLabels.length > 0 ? `（${failedLabels.join('、')}）` : '';
  const statusCue = circuitBreakerHit
    ? '并触发过失败熔断'
    : recovered
      ? '并已排查恢复'
      : '';
  const detailText = `检测到本次对话出现 ${failedCount} 次命令/工具报错${labelPreview}${statusCue}。`;

  return {
    hasCandidate: true,
    alreadySaved,
    failedCount,
    failedLabels,
    recovered,
    circuitBreakerHit,
    evidenceKey,
    detailText,
  };
}

export function buildSaveToProjectAgentsPrompt(
  suggestion: ConversationLessonSuggestion,
  projectName?: string | null,
): string {
  const proj = projectName?.trim() || '当前项目';
  const failedHint =
    suggestion.failedLabels.length > 0
      ? `（重点回顾本次出现的报错或踩坑：${suggestion.failedLabels.join('、')}）`
      : '';
  return [
    `请提炼本次对话中属于「${proj}」特有的开发/构建/测试目录规范或踩坑经验${failedHint}，保存到项目根目录的 AGENTS.md：`,
    '1. 先用 read_files 检查根目录是否已有 AGENTS.md；如已存在请查重合并，保持条理精简、不重复赘述、不包含任何密钥或敏感信息。',
    '2. 仅写入与本仓库直接相关的规范（如正确执行目录 cwd、脚本命令、测试与验证方式、项目架构约束）；使用 edit_files 或 write_file 落盘。',
    '3. 保存完成后简要汇报新增或更新的要点。',
  ].join('\n');
}

export function buildSaveToGlobalLessonsPrompt(
  suggestion: ConversationLessonSuggestion,
): string {
  const failedHint =
    suggestion.failedLabels.length > 0
      ? `（重点回顾本次出现的报错与排查过程：${suggestion.failedLabels.join('、')}）`
      : '';
  return [
    `请提炼本次对话中具备跨项目复用价值的排错经验${failedHint}，调用 lesson_record 保存到用户全局经验库（~/.gcb/lessons/）：`,
    '1. 准确填写 title、commands、fingerprints（关键报错特征子串）、rootCause（已确认根因）、solution（正确做法）、forbiddenAttempts（禁止的无效尝试）、verification（验证方法）与 tags，注意不要包含密钥或项目私有凭据。',
    '2. 若已有同类条目，lesson_record 会自动查重并递增出现次数；如需核对可先调 lesson_search。',
    '3. 保存完成后简要汇报记录的经验编号（如 L00x）与核心要点。',
  ].join('\n');
}
