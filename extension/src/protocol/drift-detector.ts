import { ExpectedTurnIdentity, formatZodIssues, parseGcbMessage } from './parser';
import {
  buildProtocolReminderPrompt,
  buildRefusalSafeRecoveryPrompt,
  buildSampleToolCallJson,
  isAnyModelCapabilityRefusal,
  PromptPermissionMode,
  TOOL_SIGNATURES,
} from './prompt';
import {
  AskEnvelopeSchema,
  BuiltinToolName,
  CallsEnvelopeSchema,
  DoneEnvelopeSchema,
  ErrorCode,
  isBuiltinToolName,
  isLocalMcpToolName,
  MAX_CALLS_PER_ROUND,
  ParsedAiEnvelope,
  ProtocolError,
  TOOL_NAMES,
  ToolArgsSchemas,
} from './schemas';

export type ProtocolDriftType =
  | 'TYPE_A_WRONG_FENCE_TAG'
  | 'TYPE_B_METADATA_MISMATCH'
  | 'TYPE_C_SHORTHAND_CALL'
  | 'TYPE_D_TRUNCATED_FENCE'
  | 'TYPE_E_SCHEMA_ERROR'
  | 'TYPE_F_MISSING_ENVELOPE';

export interface DiagnoseProtocolDriftOptions {
  /** Skip `TYPE_F_MISSING_ENVELOPE` when background async jobs are running so WAIT_JOBS stays clean. */
  skipMissingEnvelopeCheck?: boolean;
  /** Optional chrome-free DOM prose (`displayProse`) so hidden SR/action-bar labels never pollute Type F detection. */
  cleanDisplayProse?: string;
}

export type ProtocolDriftDiagnosis =
  | {
      kind: 'normalized_envelope';
      driftType: 'TYPE_A_WRONG_FENCE_TAG';
      envelope: ParsedAiEnvelope;
      rawJson: string;
      originalFenceTag: string;
    }
  | {
      kind: 'recoverable_drift';
      driftType: Exclude<ProtocolDriftType, 'TYPE_A_WRONG_FENCE_TAG'>;
      reason: string;
      detectedTool?: string;
      /** Optional raw protocol JSON detected in assistant text so UI prose stays clean when preserved. */
      rawJson?: string;
      buildRecoveryPrompt: (next: ExpectedTurnIdentity) => string;
    }
  | {
      kind: 'no_drift';
    };

interface ExtractedFence {
  tag: string;
  content: string;
  unclosed: boolean;
}

/**
 * Extracts all non-blockquoted fenced code blocks (```<tag> ... ```) from assistant text.
 * Lines beginning with `>` are strictly ignored so quoted examples/history can never trigger drift logic.
 */
function extractNonQuotedFences(markdown: string): ExtractedFence[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const fences: ExtractedFence[] = [];
  let inFence = false;
  let currentTag = '';
  let currentLines: string[] = [];

  for (const line of lines) {
    if (!inFence && /^\s*>/.test(line)) {
      continue;
    }
    const trimmed = line.trim();
    if (!inFence) {
      const openMatch = trimmed.match(/^```([a-zA-Z0-9_-]*)\s*$/);
      if (openMatch) {
        inFence = true;
        currentTag = (openMatch[1] ?? '').toLowerCase();
        currentLines = [];
      }
      continue;
    }

    if (/^```\s*$/.test(trimmed)) {
      fences.push({
        tag: currentTag,
        content: currentLines.join('\n').trim(),
        unclosed: false,
      });
      inFence = false;
      currentTag = '';
      currentLines = [];
    } else {
      currentLines.push(line);
    }
  }

  if (inFence) {
    fences.push({
      tag: currentTag,
      content: currentLines.join('\n').trim(),
      unclosed: true,
    });
  }

  return fences;
}

function stripQuotedLines(markdown: string): string {
  return markdown
    .replace(/\r\n/g, '\n')
    .split('\n')
    .filter((l) => !/^\s*>/.test(l))
    .join('\n')
    .trim();
}

function isKnownToolIdentifier(name: string, extraKnownTools: ReadonlySet<string>): boolean {
  return isBuiltinToolName(name) || isLocalMcpToolName(name) || extraKnownTools.has(name);
}

function tryExtractShorthandToolFromObject(
  obj: Record<string, unknown>,
  extraKnownTools: ReadonlySet<string>,
): string | null {
  // Pattern 1: {"tool": "read_files", "args": {...}} or {"name": "read_files", "arguments": {...}}
  const candidateName =
    typeof obj.tool === 'string'
      ? obj.tool
      : typeof obj.name === 'string'
        ? obj.name
        : typeof obj.tool_name === 'string'
          ? obj.tool_name
          : typeof obj.function === 'string'
            ? obj.function
            : null;

  if (candidateName && isKnownToolIdentifier(candidateName, extraKnownTools)) {
    return candidateName;
  }

  // Pattern 2: {"calls": [{"name": "read_files", ...}]} without GCB header
  if (Array.isArray(obj.calls) && obj.calls.length > 0) {
    const first = obj.calls[0];
    if (first && typeof first === 'object' && !Array.isArray(first)) {
      const n = (first as Record<string, unknown>).name;
      if (typeof n === 'string' && isKnownToolIdentifier(n, extraKnownTools)) {
        return n;
      }
    }
  }

  return null;
}

function extractStandaloneJsonObjects(plainText: string): Array<{ raw: string; parsed: Record<string, unknown> }> {
  const results: Array<{ raw: string; parsed: Record<string, unknown> }> = [];
  // Scan the tail (up to 64 KiB) so long final reports never truncate the trailing GCB envelope.
  const startOffset = Math.max(0, plainText.length - 65_536);
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = startOffset; i < plainText.length; i++) {
    const ch = plainText[i]!;
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          const slice = plainText.slice(start, i + 1);
          try {
            const parsed = JSON.parse(slice);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              results.push({ raw: slice, parsed: parsed as Record<string, unknown> });
            }
          } catch {
            // ignore non-JSON braces
          }
          start = -1;
        }
      }
    }
  }

  return results;
}

function tryNormalizeSafeDoneEnvelope(
  obj: Record<string, unknown>,
  expected: ExpectedTurnIdentity,
  allowOmittedSession: boolean,
): ParsedAiEnvelope | null {
  if (obj.v !== 1 || obj.type !== 'done') return null;
  if (typeof obj.summary !== 'string') return null;
  const trimmedSummary = obj.summary.trim();
  if (!trimmedSummary || trimmedSummary === '...') return null;

  const hasSession = typeof obj.session === 'string' && obj.session.trim().length > 0;
  if (hasSession) {
    if (obj.session !== expected.session) return null;
  } else if (!allowOmittedSession) {
    return null;
  }

  const normalized = DoneEnvelopeSchema.safeParse({
    ...obj,
    v: 1,
    type: 'done',
    session: expected.session,
    request: expected.request,
    round: expected.round,
    summary: trimmedSummary,
  });
  return normalized.success ? normalized.data : null;
}

interface EnvelopeBodyInspection {
  errorCode: ErrorCode;
  issues: string[];
  referencedTools: BuiltinToolName[];
  hasUnknownTool: boolean;
}

const CONFUSABLE_DASH_RE = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g;

function escapeNonAscii(input: string): string {
  let out = '';
  for (const ch of input) {
    const code = ch.codePointAt(0)!;
    if (code < 0x20 || code > 0x7e) {
      out += `\\u${code.toString(16).padStart(4, '0')}`;
    } else {
      out += ch;
    }
  }
  return out;
}

function formatIdentityFieldValue(actual: unknown, expectedVal: string | number): string {
  if (actual === undefined) return '缺失';
  if (typeof actual !== typeof expectedVal) {
    return `${JSON.stringify(actual)} (${typeof actual}，应为 ${typeof expectedVal})`;
  }
  if (typeof actual === 'string' && typeof expectedVal === 'string' && actual !== expectedVal) {
    const quoted = JSON.stringify(actual);
    if (actual.trim() === expectedVal) {
      return `${quoted} (含首尾空白)`;
    }
    if (actual.replace(CONFUSABLE_DASH_RE, '-') === expectedVal) {
      return `${quoted} (含非 ASCII 连字符，请使用普通 "-")`;
    }
    if (/[^\x20-\x7E]/.test(actual)) {
      return `${quoted} (转义: "${escapeNonAscii(actual)}")`;
    }
    return quoted;
  }
  return JSON.stringify(actual);
}

function hasExactEnvelopeIdentity(
  obj: Record<string, unknown>,
  expected: ExpectedTurnIdentity,
): boolean {
  return (
    obj.v === 1 &&
    obj.session === expected.session &&
    obj.request === expected.request &&
    obj.round === expected.round
  );
}

function isMatchingNumericStringRound(
  obj: Record<string, unknown>,
  expected: ExpectedTurnIdentity,
): boolean {
  return (
    obj.v === 1 &&
    obj.session === expected.session &&
    obj.request === expected.request &&
    typeof obj.round === 'string' &&
    /^\d+$/.test(obj.round.trim()) &&
    Number(obj.round.trim()) === expected.round
  );
}

function formatIdentityMismatchDetail(
  obj: Record<string, unknown>,
  expected: ExpectedTurnIdentity,
): string {
  const includeVersion = obj.v !== 1;
  const expPrefix = includeVersion ? 'v=1, ' : '';
  const actPrefix = includeVersion ? `v=${formatIdentityFieldValue(obj.v, 1)}, ` : '';
  return `期望 ${expPrefix}session=${JSON.stringify(expected.session)}, request=${JSON.stringify(expected.request)}, round=${expected.round}；实际收到 ${actPrefix}session=${formatIdentityFieldValue(obj.session, expected.session)}, request=${formatIdentityFieldValue(obj.request, expected.request)}, round=${formatIdentityFieldValue(obj.round, expected.round)}`;
}

function buildEnvelopeExample(
  typeVal: unknown,
  next: ExpectedTurnIdentity,
  sampleToolName?: string,
): string {
  if (typeVal === 'done') {
    return `{"v":1,"type":"done","session":"${next.session}","request":"${next.request}","round":${next.round},"summary":"..."}`;
  }
  if (typeVal === 'ask') {
    return `{"v":1,"type":"ask","session":"${next.session}","request":"${next.request}","round":${next.round},"question":"..."}`;
  }
  const tool = sampleToolName ?? '...';
  return `{"v":1,"type":"calls","session":"${next.session}","request":"${next.request}","round":${next.round},"calls":[{"id":"c1","name":"${tool}","args":{}}]}`;
}

function isCandidateGcbObject(
  obj: Record<string, unknown>,
  strictEnvelopeContext: boolean,
): boolean {
  const looksLikeGcb =
    (obj.type === 'calls' && Array.isArray(obj.calls)) ||
    (obj.type === 'done' && typeof obj.summary === 'string') ||
    (obj.type === 'ask' && typeof obj.question === 'string');
  if (looksLikeGcb) return true;
  if (strictEnvelopeContext) {
    return (
      obj.v === 1 ||
      typeof obj.type === 'string' ||
      'session' in obj ||
      'request' in obj ||
      'round' in obj
    );
  }
  return (
    obj.v === 1 &&
    typeof obj.type === 'string' &&
    ('session' in obj || 'request' in obj || 'round' in obj || 'calls' in obj)
  );
}

function inspectEnvelopeBodyIssues(
  obj: Record<string, unknown>,
  expected: ExpectedTurnIdentity,
  priorParseError?: ProtocolError,
): EnvelopeBodyInspection | null {
  const identityFixed: Record<string, unknown> = {
    ...obj,
    v: 1,
    session: expected.session,
    request: expected.request,
    round: expected.round,
  };
  const validated = parseGcbMessage('', expected, [JSON.stringify(identityFixed)]);
  if (validated.kind === 'envelope') {
    return null;
  }

  const issues: string[] = [];
  const pushIssue = (msg: string) => {
    const trimmed = msg.trim();
    if (trimmed && !issues.includes(trimmed)) {
      issues.push(trimmed);
    }
  };
  const referencedTools = new Set<BuiltinToolName>();
  let hasUnknownTool = false;

  if (obj.type === 'calls') {
    if (!Array.isArray(obj.calls)) {
      pushIssue('calls 必须为非空数组');
    } else {
      if (obj.calls.length === 0) {
        pushIssue('calls 不能为空数组（至少 1 个调用；若任务已完成请改用 type="done"）');
      } else if (obj.calls.length > MAX_CALLS_PER_ROUND) {
        pushIssue(
          `calls 包含 ${obj.calls.length} 个调用，超过单轮上限 ${MAX_CALLS_PER_ROUND}（请拆分为多轮）`,
        );
      }

      const envRes = CallsEnvelopeSchema.safeParse(identityFixed);
      if (!envRes.success) {
        for (const issue of envRes.error.issues) {
          const isRedundantLength =
            issue.path.length === 1 &&
            issue.path[0] === 'calls' &&
            (issue.code === 'too_small' || issue.code === 'too_big');
          if (!isRedundantLength) {
            pushIssue(formatZodIssues([issue], 1));
          }
        }
      }

      const seenIds = new Set<string>();
      for (let i = 0; i < Math.min(obj.calls.length, 8); i++) {
        const rawItem = obj.calls[i];
        if (!rawItem || typeof rawItem !== 'object' || Array.isArray(rawItem)) {
          continue;
        }
        const item = rawItem as Record<string, unknown>;
        const idLabel = typeof item.id === 'string' && item.id.trim() ? item.id : `calls[${i}]`;
        if (typeof item.id === 'string' && item.id.trim()) {
          if (seenIds.has(item.id)) {
            pushIssue(`Duplicate call id '${item.id}' in same round`);
          }
          seenIds.add(item.id);
        }
        if ('arguments' in item && !('args' in item)) {
          pushIssue(`${idLabel} 请使用字段名 "args"，而非 "arguments"`);
        }
        if (typeof item.name === 'string' && item.name.length > 0) {
          if (isBuiltinToolName(item.name)) {
            if (item.args && typeof item.args === 'object' && !Array.isArray(item.args)) {
              const argsRes = ToolArgsSchemas[item.name].safeParse(item.args);
              if (!argsRes.success) {
                pushIssue(`[${idLabel}] ${item.name}: ${formatZodIssues(argsRes.error.issues)}`);
                referencedTools.add(item.name);
              }
            } else {
              referencedTools.add(item.name);
            }
          } else if (!item.name.startsWith('local_mcp__')) {
            pushIssue(`[${idLabel}] Unknown tool '${item.name}'`);
            hasUnknownTool = true;
          }
        }
      }
    }
  } else if (obj.type === 'done') {
    const doneRes = DoneEnvelopeSchema.safeParse(identityFixed);
    if (!doneRes.success) {
      pushIssue(
        `Invalid 'done' envelope: ${formatZodIssues(doneRes.error.issues)}（done 仅允许 v, type, session, request, round, summary, tests）`,
      );
    }
  } else if (obj.type === 'ask') {
    const askRes = AskEnvelopeSchema.safeParse(identityFixed);
    if (!askRes.success) {
      pushIssue(
        `Invalid 'ask' envelope: ${formatZodIssues(askRes.error.issues)}（ask 仅允许 v, type, session, request, round, question，可选 options 数组且为 2–4 个字符串）`,
      );
    }
  } else {
    pushIssue(
      `Unsupported GCB message type ${JSON.stringify(obj.type)}（仅支持 "calls" | "done" | "ask"）`,
    );
  }

  if (issues.length === 0 && validated.kind === 'error') {
    pushIssue(validated.error.message);
  }

  const errorCode: ErrorCode =
    priorParseError &&
    priorParseError.code !== 'SESSION_MISMATCH' &&
    priorParseError.code !== 'VERSION_MISMATCH'
      ? priorParseError.code
      : validated.kind === 'error'
        ? validated.error.code
        : 'INVALID_PROTOCOL';

  return {
    errorCode,
    issues: issues.slice(0, 6),
    referencedTools: Array.from(referencedTools),
    hasUnknownTool,
  };
}

function appendToolGuidanceLines(
  lines: string[],
  inspection: EnvelopeBodyInspection,
): void {
  if (inspection.referencedTools.length > 0) {
    lines.push('[相关内置工具正确签名]');
    for (const toolName of inspection.referencedTools) {
      lines.push(TOOL_SIGNATURES[toolName]);
    }
  }
  if (inspection.hasUnknownTool) {
    lines.push(
      `[可用内置工具] ${TOOL_NAMES.join(', ')}（本地 MCP 工具须带 local_mcp__<server>__<tool> 前缀；云端原生工具请直接调用，勿写入 gcb 块）`,
    );
  }
}

function buildTruncatedDiagnosis(rawJson?: string): ProtocolDriftDiagnosis {
  return {
    kind: 'recoverable_drift',
    driftType: 'TYPE_D_TRUNCATED_FENCE',
    reason: '检测到 ```gcb 代码块未闭合（输出超长被截断）',
    rawJson,
    buildRecoveryPrompt: (next) =>
      [
        '[协议自愈提醒 · 输出截断 (DRIFT_TRUNCATED_FENCE)]',
        '你上一条回复末尾的 ```gcb 代码块因单次输出过长被截断，未执行任何操作。',
        '请将操作拆分为更小的单步调用（或用 edit_files 分段修改，减小单次 write_file 体积），仅输出一个完整闭合的 ```gcb 代码块并准确回显本轮标识：',
        '```gcb',
        `{"v":1,"type":"calls","session":"${next.session}","request":"${next.request}","round":${next.round},"calls":[{"id":"c1","name":"...","args":{}}]}`,
        '```',
      ].join('\n'),
  };
}

function buildMultiBlockDiagnosis(count: number, rawJson?: string): ProtocolDriftDiagnosis {
  return {
    kind: 'recoverable_drift',
    driftType: 'TYPE_E_SCHEMA_ERROR',
    reason: `GCB/1 协议校验失败 [INVALID_PROTOCOL]：本轮检测到 ${count} 个独立 GCB 代码块（每轮最多允许 1 个）`,
    rawJson,
    buildRecoveryPrompt: (next) =>
      [
        '[协议自愈提醒 · 多个代码块冲突 (DRIFT_SCHEMA_ERROR: INVALID_PROTOCOL)]',
        `上一条回复包含 ${count} 个独立的 GCB 代码块（每轮最多允许 1 个），为防歧义未执行任何操作。`,
        `请合并为唯一 1 个独立完整的 \`\`\`gcb 代码块（无需重复大段正文，calls 最多 ${MAX_CALLS_PER_ROUND} 个），并严格回显以下最新标识：`,
        '```gcb',
        buildEnvelopeExample('calls', next),
        '```',
      ].join('\n'),
  };
}

function buildJsonSyntaxErrorDiagnosis(
  parseErrMsg: string,
  rawJson: string,
): ProtocolDriftDiagnosis {
  const shortErr = parseErrMsg.slice(0, 180);
  return {
    kind: 'recoverable_drift',
    driftType: 'TYPE_E_SCHEMA_ERROR',
    reason: `GCB/1 代码块 JSON 语法无效 [INVALID_PROTOCOL]：${shortErr}`,
    rawJson,
    buildRecoveryPrompt: (next) =>
      [
        '[协议自愈提醒 · JSON 语法无效 (DRIFT_SCHEMA_ERROR: INVALID_PROTOCOL)]',
        `上一条回复中的 \`\`\`gcb 代码块 JSON 解析失败（${shortErr}），未执行任何操作。`,
        '请修正 JSON 语法（确保双引号、转义符与逗号合法，无尾逗号或注释），仅输出唯一 1 个独立完整的 ```gcb 代码块并严格回显以下最新标识：',
        '```gcb',
        buildEnvelopeExample('calls', next),
        '```',
      ].join('\n'),
  };
}

function buildSchemaErrorDiagnosis(
  parsedObj: Record<string, unknown>,
  rawJson: string,
  inspection: EnvelopeBodyInspection,
  opts?: { nonGcbFenceTag?: string; stringRoundSlip?: boolean },
): ProtocolDriftDiagnosis {
  const extraIssues = opts?.stringRoundSlip
    ? ['round 必须为 JSON 整数（不要加双引号）', ...inspection.issues]
    : inspection.issues;
  const joinedSummary = extraIssues.join('；');
  const conciseSummary =
    joinedSummary.length > 220 ? `${joinedSummary.slice(0, 217)}...` : joinedSummary;
  const fenceHint = opts?.nonGcbFenceTag
    ? `，并将代码块围栏标签从 ${opts.nonGcbFenceTag} 改为 \`\`\`gcb`
    : '';
  const leadLine = opts?.stringRoundSlip
    ? '上一条回复的 session/request 匹配，但 round 类型及信封内容未通过严格 Schema 校验，未执行任何操作：'
    : '上一条回复的轮次标识正确，但 GCB/1 信封内容未通过严格 Schema 校验，未执行任何操作：';

  return {
    kind: 'recoverable_drift',
    driftType: 'TYPE_E_SCHEMA_ERROR',
    reason: `GCB/1 协议内容校验失败 [${inspection.errorCode}]：${conciseSummary}`,
    rawJson,
    buildRecoveryPrompt: (next) => {
      const lines = [
        `[协议自愈提醒 · 参数/结构校验失败 (DRIFT_SCHEMA_ERROR: ${inspection.errorCode})]`,
        leadLine,
        ...extraIssues.map((msg) => `- ${msg}`),
      ];
      appendToolGuidanceLines(lines, inspection);
      lines.push(
        `请修正上述字段后（无需重复大段正文），仅输出唯一 1 个独立完整的 \`\`\`gcb 代码块（每轮最多 ${MAX_CALLS_PER_ROUND} 个调用）${fenceHint}，并严格回显以下最新标识：`,
        '```gcb',
        buildEnvelopeExample(parsedObj.type, next, inspection.referencedTools[0]),
        '```',
      );
      return lines.join('\n');
    },
  };
}

function buildMetadataMismatchDiagnosis(
  parsedObj: Record<string, unknown>,
  expected: ExpectedTurnIdentity,
  rawJson: string,
  nonGcbFenceTag?: string,
): ProtocolDriftDiagnosis {
  const mismatchDetail = formatIdentityMismatchDetail(parsedObj, expected);
  const bodyIssues = inspectEnvelopeBodyIssues(parsedObj, expected);
  const fenceHint = nonGcbFenceTag
    ? `（同时将围栏标签从 ${nonGcbFenceTag} 改为 \`\`\`gcb）`
    : '';
  return {
    kind: 'recoverable_drift',
    driftType: 'TYPE_B_METADATA_MISMATCH',
    reason: `GCB/1 信封标识漏写或轮号过期（${mismatchDetail}）`,
    rawJson,
    buildRecoveryPrompt: (next) => {
      const lines = [
        '[协议自愈提醒 · 轮次标识不匹配 (DRIFT_METADATA_MISMATCH)]',
        `上一条回复的协议头与当轮标识不一致（${mismatchDetail}），为防重放未执行。`,
      ];
      if (bodyIssues && bodyIssues.issues.length > 0) {
        lines.push('同时检测到以下信封内容校验问题，请一并修正：');
        for (const msg of bodyIssues.issues) {
          lines.push(`- ${msg}`);
        }
        appendToolGuidanceLines(lines, bodyIssues);
      }
      lines.push(
        `请使用 \`\`\`gcb 围栏重新输出本轮回执/指令${fenceHint}（无需重复大段正文），并严格回显以下最新标识：`,
        '```gcb',
        buildEnvelopeExample(parsedObj.type, next, bodyIssues?.referencedTools[0]),
        '```',
      );
      return lines.join('\n');
    },
  };
}

function diagnoseParsedEnvelopeObject(
  parsedObj: Record<string, unknown>,
  rawJson: string,
  expected: ExpectedTurnIdentity,
  opts: {
    allowOmittedSessionForDone: boolean;
    strictEnvelopeContext: boolean;
    nonGcbFenceTag?: string;
    priorParseError?: ProtocolError;
  },
): ProtocolDriftDiagnosis | null {
  // 1. Safe same-session `done` normalization (tolerates minor `request`/`round` echo slip)
  const normalizedDone = tryNormalizeSafeDoneEnvelope(
    parsedObj,
    expected,
    opts.allowOmittedSessionForDone,
  );
  if (normalizedDone) {
    return {
      kind: 'normalized_envelope',
      driftType: 'TYPE_A_WRONG_FENCE_TAG',
      envelope: normalizedDone,
      rawJson,
      originalFenceTag: opts.nonGcbFenceTag
        ? `${opts.nonGcbFenceTag}:done`
        : '(done-identity-normalized)',
    };
  }

  // 2. Exact `v=1` + `session` + `request` match with stringified integer `round` (e.g. "2" -> 2)
  const stringRoundSlip = isMatchingNumericStringRound(parsedObj, expected);
  if (stringRoundSlip) {
    const coerced = { ...parsedObj, round: expected.round };
    const coercedValidated = parseGcbMessage('', expected, [JSON.stringify(coerced)]);
    if (coercedValidated.kind === 'envelope') {
      return {
        kind: 'normalized_envelope',
        driftType: 'TYPE_A_WRONG_FENCE_TAG',
        envelope: coercedValidated.envelope,
        rawJson,
        originalFenceTag: opts.nonGcbFenceTag
          ? `${opts.nonGcbFenceTag}:round-number-normalized`
          : '(round-number-normalized)',
      };
    }
    const inspection = inspectEnvelopeBodyIssues(parsedObj, expected, opts.priorParseError);
    if (inspection) {
      return buildSchemaErrorDiagnosis(parsedObj, rawJson, inspection, {
        nonGcbFenceTag: opts.nonGcbFenceTag,
        stringRoundSlip: true,
      });
    }
  }

  // 3. Exact identity (`v=1`, `session`, `request`, `round`) -> NEVER emit TYPE_B_METADATA_MISMATCH!
  if (hasExactEnvelopeIdentity(parsedObj, expected)) {
    const validated = parseGcbMessage('', expected, [rawJson]);
    if (validated.kind === 'envelope') {
      if (opts.nonGcbFenceTag) {
        return {
          kind: 'normalized_envelope',
          driftType: 'TYPE_A_WRONG_FENCE_TAG',
          envelope: validated.envelope,
          rawJson,
          originalFenceTag: opts.nonGcbFenceTag,
        };
      }
      return { kind: 'no_drift' };
    }
    const inspection = inspectEnvelopeBodyIssues(parsedObj, expected, opts.priorParseError);
    if (inspection) {
      return buildSchemaErrorDiagnosis(parsedObj, rawJson, inspection, {
        nonGcbFenceTag: opts.nonGcbFenceTag,
      });
    }
    return null;
  }

  // 4. Genuine header/identity drift (`v`, `session`, `request`, or `round` mismatch)
  if (isCandidateGcbObject(parsedObj, opts.strictEnvelopeContext)) {
    return buildMetadataMismatchDiagnosis(parsedObj, expected, rawJson, opts.nonGcbFenceTag);
  }

  return null;
}

/**
 * V5 Phase 2 Protocol Drift Detector:
 * - Type A: Wrong fence tag (e.g. ```json or bare ```) around a 100% valid GCB/1 envelope with exact
 *           `v=1` + `session` + `request` + `round` match (or numeric-string `round` when `session` &
 *           `request` strictly match) -> zero-round lossless extraction!
 *           Also normalizes a unique zero-side-effect same-session `done` envelope directly even when
 *           the model had a minor `request`/`round` echo slip (e.g. `request:"r13", round:14`) so the
 *           turn finishes immediately with its full prose report instead of forcing an extra receipt round.
 * - Type B: GCB envelope whose `v`/`session`/`request`/`round` genuinely drifted -> NEVER execute,
 *           prompt recovery with exact type/version/character diff (and any secondary body issues).
 * - Type C: Bare JSON or shorthand tool call (`{"tool","args"}`, `{"name","arguments"}`, `tool_code`) -> NEVER execute, prompt recovery.
 * - Type D: Unclosed/truncated `gcb` (or GCB-JSON) fence -> NEVER execute, guide model to split into smaller calls.
 * - Type E: Exact-identity GCB envelope that failed strict JSON/schema/tool-name/arg/block-count validation ->
 *           NEVER misreport as metadata mismatch; report exact error code, field path(s), and tool signatures.
 * - Type F: Short plain-text action narration (e.g. "接下来读取 ui.ts..." / "继续读取..." / "Let me read...")
 *           where the model stopped without emitting ANY ```gcb block -> NEVER execute anything; guide the model
 *           to immediately emit a single closed ```gcb block with inferred tool signatures.
 */
export function diagnoseProtocolDrift(
  rawAssistantText: string,
  expected: ExpectedTurnIdentity,
  extraKnownTools: ReadonlySet<string> = new Set(),
  domExtractedGcbBlocks: readonly string[] = [],
  priorParseError?: ProtocolError,
  options?: DiagnoseProtocolDriftOptions,
): ProtocolDriftDiagnosis {
  // 0. Inspect structured DOM code blocks first (Gemini Web renders ```gcb without backticks in textContent!)
  const domBlocks = domExtractedGcbBlocks.map((b) => b.trim()).filter(Boolean);
  if (domBlocks.length > 1) {
    return buildMultiBlockDiagnosis(domBlocks.length, domBlocks[0]);
  }
  if (domBlocks.length === 1) {
    const rawBlock = domBlocks[0]!;
    let parsedObj: Record<string, unknown> | null = null;
    let jsonParseErrMsg: string | null = null;
    try {
      const val = JSON.parse(rawBlock);
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        parsedObj = val as Record<string, unknown>;
      } else {
        jsonParseErrMsg = 'GCB payload must be a JSON object';
      }
    } catch (err) {
      jsonParseErrMsg = err instanceof Error ? err.message : String(err);
    }

    if (!parsedObj) {
      if (rawBlock.startsWith('{') && !rawBlock.endsWith('}')) {
        return buildTruncatedDiagnosis(rawBlock);
      }
      return buildJsonSyntaxErrorDiagnosis(jsonParseErrMsg ?? 'invalid JSON', rawBlock);
    }

    const domDiag = diagnoseParsedEnvelopeObject(parsedObj, rawBlock, expected, {
      allowOmittedSessionForDone: true,
      strictEnvelopeContext: true,
      priorParseError,
    });
    if (domDiag) {
      return domDiag;
    }

    const shorthandTool = tryExtractShorthandToolFromObject(parsedObj, extraKnownTools);
    if (shorthandTool) {
      return buildShorthandDiagnosis(shorthandTool);
    }
  }

  const fences = extractNonQuotedFences(rawAssistantText);

  // 1. Check Type D: Unclosed/truncated ```gcb fence (or unclosed json fence starting a GCB envelope)
  const truncatedFence = fences.find(
    (f) =>
      f.unclosed &&
      (f.tag === 'gcb' ||
        ((f.tag === 'json' || f.tag === '') && /"v"\s*:\s*1/.test(f.content) && /"session"\s*:/.test(f.content))),
  );
  if (truncatedFence) {
    return buildTruncatedDiagnosis();
  }

  // 2. Inspect closed non-gcb fences (e.g. ```json or ```) AND gcb fences with metadata or schema errors
  const closedFences = fences.filter((f) => !f.unclosed);
  const closedGcbFences = closedFences.filter((f) => f.tag === 'gcb');
  if (closedGcbFences.length > 1) {
    return buildMultiBlockDiagnosis(closedGcbFences.length, closedGcbFences[0]?.content);
  }

  const typeACandidates: Array<{ envelope: ParsedAiEnvelope; rawJson: string; tag: string }> = [];

  for (const fence of closedFences) {
    let parsedObj: Record<string, unknown> | null = null;
    let jsonParseErrMsg: string | null = null;
    try {
      const val = JSON.parse(fence.content);
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        parsedObj = val as Record<string, unknown>;
      } else if (fence.tag === 'gcb') {
        jsonParseErrMsg = 'GCB payload must be a JSON object';
      }
    } catch (err) {
      if (fence.tag === 'gcb') {
        jsonParseErrMsg = err instanceof Error ? err.message : String(err);
      }
      parsedObj = null;
    }

    if (!parsedObj && fence.tag === 'gcb') {
      return buildJsonSyntaxErrorDiagnosis(jsonParseErrMsg ?? 'invalid JSON', fence.content);
    }

    if (parsedObj) {
      const isGcbFence = fence.tag === 'gcb';
      const diag = diagnoseParsedEnvelopeObject(parsedObj, fence.content, expected, {
        allowOmittedSessionForDone: isGcbFence,
        strictEnvelopeContext: isGcbFence,
        nonGcbFenceTag: isGcbFence ? undefined : fence.tag || '(bare-fence)',
        priorParseError: isGcbFence ? priorParseError : undefined,
      });
      if (diag) {
        if (diag.kind === 'normalized_envelope') {
          typeACandidates.push({
            envelope: diag.envelope,
            rawJson: diag.rawJson,
            tag: diag.originalFenceTag,
          });
          continue;
        }
        if (diag.kind === 'no_drift') {
          return diag;
        }
        return diag;
      }

      // Type C check inside fenced block: shorthand `{"tool": "read_files", "args": {...}}`
      const shorthandTool = tryExtractShorthandToolFromObject(parsedObj, extraKnownTools);
      if (shorthandTool) {
        return buildShorthandDiagnosis(shorthandTool);
      }
    }

    // Type C check for `tool_code` / Python-style invocation of known local tools (e.g. ```tool_code\nread_files(...)```)
    if (fence.tag === 'tool_code' || fence.tag === 'python') {
      const callMatch = fence.content.match(/\b([a-zA-Z0-9_]+)\s*\(/);
      if (callMatch?.[1] && isKnownToolIdentifier(callMatch[1], extraKnownTools)) {
        return buildShorthandDiagnosis(callMatch[1]);
      }
    }
  }

  // Only accept Type A zero-round normalization if there was strictly 1 unambiguous valid envelope!
  if (typeACandidates.length === 1) {
    const winner = typeACandidates[0]!;
    return {
      kind: 'normalized_envelope',
      driftType: 'TYPE_A_WRONG_FENCE_TAG',
      envelope: winner.envelope,
      rawJson: winner.rawJson,
      originalFenceTag: winner.tag,
    };
  }
  if (typeACandidates.length > 1) {
    return buildMultiBlockDiagnosis(typeACandidates.length, typeACandidates[0]?.rawJson);
  }

  // 3. Scan non-quoted plain text for bare unfenced JSON shorthand or bare GCB envelopes.
  //    Zero-side-effect `done` / `ask` envelopes with strictly exact (v, session, request, round)
  //    match can be normalized losslessly without wasting an extra round; `calls` & shorthands
  //    remain strictly blocked as `recoverable_drift`!
  const cleanText = stripQuotedLines(rawAssistantText);
  if (cleanText.includes('{') && cleanText.includes('}')) {
    const bareObjects = extractStandaloneJsonObjects(cleanText);
    const bareSafeDoneOrAsk: Array<{ envelope: ParsedAiEnvelope; rawJson: string; type: 'done' | 'ask' }> = [];
    let firstBareDrift: { raw: string; parsed: Record<string, unknown>; type: 'calls' | 'done' | 'ask' } | null = null;
    let firstShorthandTool: string | null = null;

    for (const item of bareObjects) {
      const obj = item.parsed;
      const isCalls = obj.type === 'calls' && Array.isArray(obj.calls);
      const isDone = obj.type === 'done' && typeof obj.summary === 'string';
      const isAsk = obj.type === 'ask' && typeof obj.question === 'string';

      if (isCalls) {
        if (!firstBareDrift) firstBareDrift = { raw: item.raw, parsed: obj, type: 'calls' };
        continue;
      }

      if (isDone) {
        const normalizedBareDone = tryNormalizeSafeDoneEnvelope(obj, expected, false);
        if (normalizedBareDone) {
          bareSafeDoneOrAsk.push({
            envelope: normalizedBareDone,
            rawJson: item.raw,
            type: 'done',
          });
          continue;
        }
        if (!firstBareDrift) firstBareDrift = { raw: item.raw, parsed: obj, type: 'done' };
        continue;
      }

      if (isAsk) {
        if (
          obj.v === 1 &&
          obj.session === expected.session &&
          obj.request === expected.request &&
          obj.round === expected.round
        ) {
          const validated = parseGcbMessage('', expected, [item.raw]);
          if (validated.kind === 'envelope' && validated.envelope.type === 'ask') {
            bareSafeDoneOrAsk.push({
              envelope: validated.envelope,
              rawJson: item.raw,
              type: 'ask',
            });
            continue;
          }
        }
        if (!firstBareDrift) firstBareDrift = { raw: item.raw, parsed: obj, type: 'ask' };
        continue;
      }

      if (!firstShorthandTool) {
        firstShorthandTool = tryExtractShorthandToolFromObject(obj, extraKnownTools);
      }
    }

    if (bareSafeDoneOrAsk.length === 1 && !firstBareDrift && !firstShorthandTool) {
      const winner = bareSafeDoneOrAsk[0]!;
      return {
        kind: 'normalized_envelope',
        driftType: 'TYPE_A_WRONG_FENCE_TAG',
        envelope: winner.envelope,
        rawJson: winner.rawJson,
        originalFenceTag: `(bare-${winner.type})`,
      };
    }

    if (firstBareDrift) {
      const driftTypeKind = firstBareDrift.type;
      const bareBodyIssues = inspectEnvelopeBodyIssues(firstBareDrift.parsed, expected);
      const bareIdentityDiff = !hasExactEnvelopeIdentity(firstBareDrift.parsed, expected)
        ? formatIdentityMismatchDetail(firstBareDrift.parsed, expected)
        : null;
      return {
        kind: 'recoverable_drift',
        driftType: 'TYPE_B_METADATA_MISMATCH',
        reason: bareBodyIssues
          ? `检测到未包裹在 \`\`\`gcb 代码块中的裸协议 JSON，且内容校验失败 [${bareBodyIssues.errorCode}]：${bareBodyIssues.issues[0] ?? ''}`
          : bareIdentityDiff
            ? `检测到未包裹在 \`\`\`gcb 代码块中的裸协议 JSON（${bareIdentityDiff}）`
            : '检测到未包裹在 ```gcb 代码块中的裸协议 JSON（缺少代码块围栏）',
        rawJson: firstBareDrift.raw,
        buildRecoveryPrompt: (next) => {
          const lines = [
            '[协议自愈提醒 · 缺少 ```gcb 代码块围栏]',
            driftTypeKind === 'done'
              ? '请勿输出裸 JSON。无需重复上一条正文，请仅用独立完整的 ```gcb 代码块补发结束状态回执并回显以下最新标识：'
              : driftTypeKind === 'ask'
                ? '请勿输出裸 JSON。请用独立完整的 ```gcb 代码块补发确认问题并回显以下最新标识：'
                : '请勿输出裸 JSON。所有本地操作必须包裹在独立完整的 ```gcb 代码块中，并回显以下最新标识：',
          ];
          if (bareIdentityDiff) {
            lines.push(`- 标识差异：${bareIdentityDiff}`);
          }
          if (bareBodyIssues && bareBodyIssues.issues.length > 0) {
            for (const msg of bareBodyIssues.issues) {
              lines.push(`- ${msg}`);
            }
            appendToolGuidanceLines(lines, bareBodyIssues);
          }
          lines.push(
            '```gcb',
            buildEnvelopeExample(driftTypeKind, next, bareBodyIssues?.referencedTools[0]),
            '```',
          );
          return lines.join('\n');
        },
      };
    }

    if (firstShorthandTool) {
      return buildShorthandDiagnosis(firstShorthandTool);
    }
  }

  // 4. Check Type F: Short plain-text action narration where the model announced imminent local tool work
  //    (e.g. "接下来读取..." / "继续读取..." / "Let me inspect...") and stopped without ANY ```gcb block.
  const proseForMissingCheck =
    options?.cleanDisplayProse !== undefined
      ? stripQuotedLines(options.cleanDisplayProse)
      : cleanText;
  if (
    !options?.skipMissingEnvelopeCheck &&
    closedFences.length === 0 &&
    domBlocks.length === 0 &&
    isMissingEnvelopeActionNarration(proseForMissingCheck)
  ) {
    const hintedTools = inferHintedToolsFromProse(proseForMissingCheck);
    return buildMissingEnvelopeDiagnosis(hintedTools);
  }

  return { kind: 'no_drift' };
}

const MAX_MISSING_ENVELOPE_PROSE_CHARS = 900;

const QUESTION_CLOSING_RE = /[?？]\s*$/;
const CLARIFICATION_REQUEST_RE =
  /(?:^|[，,、：:\s])(?:请确认|请你确认|请您确认|请问|是否需要|是否希望|是否同意|是否允许|你希望|你想(?:要|用|选)?|请选择|请告诉我|请回复|等待你的(?:确认|回复|决定))|\b(?:please\s+confirm|would\s+you\s+like|do\s+you\s+want|which\s+(?:one|option)|let\s+me\s+know\s+(?:if|which|whether))\b/i;

const USER_DIRECTED_CLAUSE_RE =
  /(?:你可以|您可以|请你|请您|请先(?:在|手动|确认|选择)|建议你|麻烦你|由你|手动(?:运行|执行|修改|打开|检查|查看))|\b(?:you\s+(?:can|could|may|should|might\s+want\s+to|need\s+to)|please\s+(?:run|execute|check|confirm|choose|select|reply|open|edit)|try\s+running)\b/i;

const BACKGROUND_WAIT_ONLY_RE =
  /(?:等待后台|后台.*(?:仍在运行|继续运行|完成后|退出后)|waiting\s+for\s+(?:the\s+)?background)/i;

const NEGATED_SPAN_ZH_RE =
  /(?:不(?:需要|必|用|要|再|会|能|打算|准备)|无需|无须|暂不|先不|没必要)/;

const MISSING_ENVELOPE_ZH_CLAUSE_RE =
  /(?:^|[，,、：:\s])(?:(?:接下来|下面|现在|随后|接着|然后|继续|正在|马上|立即|立刻|让我|我先|我将|我会|我来|准备|下一步|重新|再次|先)(?:去|来|会|将|开始|一起|批量|并发|直接|分别|同步|逐个|进一步|尝试)?[^\n，,。！？!?;；]{0,24}(?:读取|读一下|读该|读出|查看|看一下|看下|检查|定位|搜索|检索|查找|排查|列出|浏览|扫描|打开|核查|核对|修改|编辑|更新|写入|新建|创建|替换|重构|修复|补齐|补充|运行|执行|跑一下|测试|验证|构建|编译|调用|派发)(?![了过完])|开始(?:读取|查看|检查|定位|搜索|检索|查找|排查|修改|编辑|重构|修复|实现|运行|执行|测试|验证|构建|编译)(?![了过完]))/g;

const COMPLETED_CLOSING_SENTENCE_RE =
  /(?:^(?:已(?:经)?(?:全部|所有)?完成|所有[^。！？!?\n]{0,16}(?:已)?通过|修改已(?:经)?(?:全部)?完成|以上为|总结[:：])|(?:已经|均已|全部)(?:完成|通过|修复)$|\b(?:all\s+tests?\s+(?:pass|passed)|changes?\s+(?:are\s+)?complete|completed\s+successfully)\b)/i;

const TERSE_ZH_ACTION_RE =
  /^(?:读取|查看|检查|搜索|检索|定位|修改|编辑|写入|运行|执行)\s*[`'"“]?(?:[a-zA-Z0-9_./\\-]+\.[a-zA-Z0-9]{1,8}|npm|pnpm|yarn|vitest|cargo|pytest|git|tsc)\b/i;

const MISSING_ENVELOPE_EN_ACTION_RE =
  /(?:^|[\s,:;(])(?:i(?:'ll|'m\s+going\s+to|\s+will|\s+am\s+going\s+to)|let\s+me|let's|next,?\s*(?:i(?:'ll|\s+will)\s+)?|now\s+(?:i(?:'ll|\s+will)|let's|let\s+me)\s+|(?:continuing|going|proceeding)\s+to)(?:\s+(?:first|now|also|quickly|directly|keep))?\s+(?:read|inspect|check|search|grep|find|locate|list|open|examine|look\s+at|view|edit|modify|update|write|create|patch|fix|refactor|remove|delete|run|execute|test|verify|build|compile|call)\b/gi;

const MISSING_ENVELOPE_EN_GERUND_RE =
  /^(?:reading|inspecting|checking|searching|locating|listing|opening|examining|editing|modifying|updating|writing|patching|running|executing|testing|verifying|building|compiling)\b/i;

const EN_GERUND_COMPLETED_PREDICATE_RE =
  /\b(?:failed|passed|succeeded|returned|showed|shows|reveals|revealed|is\s+not|was|were|took|completed|finished|did\s+not|didn't)\b/i;

const EN_NEGATED_SPAN_RE = /\b(?:not|never|don't|cannot|can't|won't|unable|no\s+need)\b/i;

const HINT_TOOL_RULES: ReadonlyArray<{ tool: BuiltinToolName; pattern: RegExp }> = [
  {
    tool: 'read_files',
    pattern: /读取|读一下|读该|读出|上下文|行号|\bread(?:ing)?\b|\binspect(?:ing)?\b|\bopen(?:ing)?\b|\bview\b/i,
  },
  {
    tool: 'search',
    pattern: /搜索|检索|查找|定位|\bsearch(?:ing)?\b|\bgrep\b|\bfind\b|\blocat(?:e|ing)\b/i,
  },
  {
    tool: 'list_files',
    pattern: /列出|目录结构|文件列表|\blist(?:ing)?\b/i,
  },
  {
    tool: 'edit_files',
    pattern: /修改|编辑|替换|更新|重构|修复|补齐|改动|\bedit(?:ing)?\b|\bmodif(?:y|ying)\b|\bupdat(?:e|ing)\b|\bpatch(?:ing)?\b|\bfix\b|\brefactor\b/i,
  },
  {
    tool: 'write_file',
    pattern: /新建|写入|创建|\bwrit(?:e|ing)\b|\bcreate\b/i,
  },
  {
    tool: 'run_command',
    pattern:
      /运行|执行|跑一下|测试|验证|构建|编译|typecheck|vitest|pytest|cargo|npm|pnpm|\brun(?:ning)?\b|\bexecut(?:e|ing)\b|\btest(?:ing)?\b|\bverif(?:y|ying)\b|\bbuild(?:ing)?\b|\bcompil(?:e|ing)\b/i,
  },
  {
    tool: 'spawn_subagents',
    pattern: /子代理|并行委派|派发.*子任务|\bsubagents?\b/i,
  },
  {
    tool: 'project_info',
    pattern: /项目信息|仓库概况/i,
  },
];

/**
 * Infers up to 3 relevant built-in tool names from a short assistant narration line
 * so protocol recovery prompts can supply exact signatures and a matching fenced example.
 */
export function inferHintedToolsFromProse(text: string): BuiltinToolName[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  const hinted: BuiltinToolName[] = [];
  const push = (tool: BuiltinToolName) => {
    if (!hinted.includes(tool) && hinted.length < 3) {
      hinted.push(tool);
    }
  };
  for (const name of TOOL_NAMES) {
    if (new RegExp(`\\b${name}\\b`).test(trimmed)) {
      push(name);
    }
  }
  for (const rule of HINT_TOOL_RULES) {
    if (rule.pattern.test(trimmed)) {
      push(rule.tool);
    }
  }
  return hinted;
}

/**
 * Detects concise plain-text assistant turns that announce an imminent local tool action
 * (e.g. "接下来读取 ui.ts..." / "继续读取..." / "Let me inspect package.json") without emitting
 * a `gcb` fenced block. Refusals, questions, user-directed instructions, long reports, and
 * background-wait status notes strictly return `false`.
 */
export function isMissingEnvelopeActionNarration(plainText: string): boolean {
  const normalized = plainText.replace(/\r\n/g, '\n').trim();
  if (normalized.length < 4 || normalized.length > MAX_MISSING_ENVELOPE_PROSE_CHARS) {
    return false;
  }
  if (isAnyModelCapabilityRefusal(normalized)) {
    return false;
  }
  if (QUESTION_CLOSING_RE.test(normalized)) {
    return false;
  }
  if (BACKGROUND_WAIT_ONLY_RE.test(normalized)) {
    return false;
  }

  const tailWindow = normalized.length > 360 ? normalized.slice(-360) : normalized;
  const sentences = tailWindow
    .split(/(?:[。！？!?;；]+|\.(?=\s|$))/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (sentences.length === 0) {
    return false;
  }

  const lastSentence = sentences[sentences.length - 1]!;
  if (CLARIFICATION_REQUEST_RE.test(lastSentence) || COMPLETED_CLOSING_SENTENCE_RE.test(lastSentence)) {
    return false;
  }

  const candidateSentences =
    sentences.length >= 2 ? [lastSentence, sentences[sentences.length - 2]!] : [lastSentence];

  for (const sentence of candidateSentences) {
    if (CLARIFICATION_REQUEST_RE.test(sentence)) {
      continue;
    }
    // Check clause-by-clause so user-directed advice ("你可以运行...") never false-positives.
    const clauses = sentence
      .split(/[，,\n]+/)
      .map((c) => c.trim())
      .filter(Boolean);

    for (const clause of clauses) {
      if (USER_DIRECTED_CLAUSE_RE.test(clause)) {
        continue;
      }
      if (TERSE_ZH_ACTION_RE.test(clause) && !NEGATED_SPAN_ZH_RE.test(clause)) {
        return true;
      }
      MISSING_ENVELOPE_ZH_CLAUSE_RE.lastIndex = 0;
      for (const m of clause.matchAll(MISSING_ENVELOPE_ZH_CLAUSE_RE)) {
        if (!NEGATED_SPAN_ZH_RE.test(m[0])) {
          return true;
        }
      }
      MISSING_ENVELOPE_EN_ACTION_RE.lastIndex = 0;
      for (const m of clause.matchAll(MISSING_ENVELOPE_EN_ACTION_RE)) {
        if (!EN_NEGATED_SPAN_RE.test(m[0])) {
          return true;
        }
      }
      if (
        MISSING_ENVELOPE_EN_GERUND_RE.test(clause) &&
        !EN_NEGATED_SPAN_RE.test(clause) &&
        !EN_GERUND_COMPLETED_PREDICATE_RE.test(clause)
      ) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Returns true when a plain-text assistant reply directly asks the user a clarifying question
 * (so the runtime should pause for human input instead of auto-reminding for a `gcb` block).
 */
export function isLikelyPlainTextQuestion(plainText: string): boolean {
  const normalized = stripQuotedLines(plainText);
  if (!normalized) return false;
  if (QUESTION_CLOSING_RE.test(normalized)) {
    return true;
  }
  const tailWindow = normalized.length > 280 ? normalized.slice(-280) : normalized;
  const sentences = tailWindow
    .split(/(?:[。！？!?;；]+|\.(?=\s|$))/)
    .map((s) => s.trim())
    .filter(Boolean);
  const lastSentence = sentences[sentences.length - 1] ?? '';
  return CLARIFICATION_REQUEST_RE.test(lastSentence);
}

/**
 * Returns true when a plain-text reply without a `gcb` block looks like a completed summary/report
 * that simply omitted the trailing `type="done"` receipt envelope.
 */
export function isLikelyCompletedProseWithoutDone(plainText: string): boolean {
  const normalized = stripQuotedLines(plainText);
  if (!normalized) return false;
  if (isAnyModelCapabilityRefusal(normalized)) {
    return false;
  }
  if (isMissingEnvelopeActionNarration(normalized)) return false;
  const tailWindow = normalized.length > 360 ? normalized.slice(-360) : normalized;
  const sentences = tailWindow
    .split(/(?:[。！？!?;；]+|\.(?=\s|$))/)
    .map((s) => s.trim())
    .filter(Boolean);
  const lastSentence = sentences[sentences.length - 1] ?? '';
  if (COMPLETED_CLOSING_SENTENCE_RE.test(lastSentence)) {
    return true;
  }
  return (
    normalized.length >= 260 &&
    (/(?:^|\n)#{1,4}\s+\S/.test(normalized) || /(?:^|\n)(?:[-*]|\d+\.)\s+\S/.test(normalized))
  );
}

/**
 * Builds the automatic machine-generated protocol reminder (`[协议自愈提醒 ...]`) when a completed
 * model turn is empty or lacks any ` ```gcb ` envelope:
 * - Attempt 1: concise targeted reminder tailored to empty reply / completed report / missing `calls`.
 * - Attempt 2+: escalated full protocol reminder containing all built-in tool signatures.
 */
export function buildAutoPlainTextReminderPrompt(params: {
  next: ExpectedTurnIdentity;
  attempt: number;
  maxAttempts: number;
  isEmptyReply: boolean;
  cleanProse: string;
  priorAssistantProse?: string;
  taskContext?: string | null;
  projectName: string;
  os: string;
  mode?: PromptPermissionMode;
  enableSubagents: boolean;
  lastError?: string | null;
}): string {
  const { next, attempt, maxAttempts, isEmptyReply, cleanProse } = params;
  const isCapabilityDisclaimer = !isEmptyReply && isAnyModelCapabilityRefusal(cleanProse);
  const hintSource = isCapabilityDisclaimer
    ? params.priorAssistantProse?.trim() || params.taskContext?.trim() || ''
    : cleanProse.trim() || params.priorAssistantProse?.trim() || params.taskContext?.trim() || '';
  const inferred = inferHintedToolsFromProse(hintSource);
  const effectiveHints: BuiltinToolName[] =
    inferred.length > 0 ? inferred : ['read_files', 'edit_files', 'search'];
  const primaryTool: BuiltinToolName = effectiveHints[0] ?? 'read_files';
  const taskLine = (() => {
    const compact = (params.taskContext ?? '')
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .join(' / ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!compact) return '';
    return `[当前任务目标] ${compact.length > 160 ? `${compact.slice(0, 157)}...` : compact}`;
  })();

  const progressLine = (() => {
    const compact = (params.priorAssistantProse ?? '')
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!compact || isAnyModelCapabilityRefusal(compact)) return '';
    return `[最近进展] ${compact.length > 160 ? `${compact.slice(0, 157)}...` : compact}`;
  })();

  if (isCapabilityDisclaimer) {
    return buildRefusalSafeRecoveryPrompt({
      session: next.session,
      request: next.request,
      round: next.round,
      projectName: params.projectName,
      os: params.os,
      mode: params.mode,
      enableSubagents: params.enableSubagents,
      preferredTool: primaryTool,
      hintedTools: effectiveHints,
      taskContext: params.taskContext,
      recentProgress: params.priorAssistantProse,
      attempt,
    });
  }

  if (attempt >= 2) {
    const code = isEmptyReply ? 'DRIFT_EMPTY_REPLY' : 'DRIFT_MISSING_ENVELOPE';
    const fullPrompt = buildProtocolReminderPrompt({
      session: next.session,
      request: next.request,
      round: next.round,
      projectName: params.projectName,
      os: params.os,
      mode: params.mode,
      enableSubagents: params.enableSubagents,
      lastError: params.lastError,
      preferredTool: primaryTool,
      hintedTools: effectiveHints,
      taskContext: params.taskContext,
      recentProgress: params.priorAssistantProse,
    });
    return `[协议自愈提醒 · 格式补充 (${code} ${attempt}/${maxAttempts})]\n${fullPrompt}`;
  }

  if (isEmptyReply) {
    const lines = [
      `[协议自愈提醒 · 空回复缺少 \`\`\`gcb 工具代码块 (DRIFT_EMPTY_REPLY ${attempt}/${maxAttempts})]`,
      '上一条可见回复为空（或仅停留在思考过程 Thoughts 中，未输出正文或 ```gcb 代码块），当前未执行任何操作。',
      taskLine,
      progressLine,
      '注意：思考过程不会被解析。请直接在本条最终可见回复末尾输出唯一 1 个完整闭合的 ```gcb JSON 代码块（围栏标签必须为 ```gcb，round 为整数；继续调用用 type="calls"，已全部完成用 type="done"，需我确认用 type="ask"），并严格回显以下最新标识：',
      '[相关内置工具正确签名]',
      ...effectiveHints.slice(0, 3).map((t) => TOOL_SIGNATURES[t]),
      '```gcb',
      `{"v":1,"type":"calls","session":"${next.session}","request":"${next.request}","round":${next.round},"calls":[${buildSampleToolCallJson(primaryTool)}]}`,
      '```',
      `完成示例：{"v":1,"type":"done","session":"${next.session}","request":"${next.request}","round":${next.round},"summary":"...","tests":"passed"|"failed"|"not_run"}`,
      `确认示例：{"v":1,"type":"ask","session":"${next.session}","request":"${next.request}","round":${next.round},"question":"..."}`,
    ];
    return lines.filter(Boolean).join('\n');
  }

  if (isLikelyCompletedProseWithoutDone(cleanProse)) {
    return [
      `[协议自愈提醒 · 缺少结束/工具 \`\`\`gcb 代码块 (DRIFT_MISSING_ENVELOPE ${attempt}/${maxAttempts})]`,
      '上一条可见回复仅输出了纯文本正文，未附带 ```gcb 代码块（思考过程不会被解析）。',
      '无需重复正文：请直接在本条可见回复中补发唯一 1 个完整闭合的 ```gcb JSON 代码块（round 为整数；任务已全部完成用 type="done"；仍需继续读写文件或运行命令用 type="calls"；需我确认用 type="ask"），严格回显以下最新标识：',
      '```gcb',
      `{"v":1,"type":"done","session":"${next.session}","request":"${next.request}","round":${next.round},"summary":"...","tests":"passed"|"failed"|"not_run"}`,
      '```',
      `如需继续调用工具：{"v":1,"type":"calls","session":"${next.session}","request":"${next.request}","round":${next.round},"calls":[${buildSampleToolCallJson(primaryTool)}]}`,
      `如需用户确认：{"v":1,"type":"ask","session":"${next.session}","request":"${next.request}","round":${next.round},"question":"..."}`,
    ].join('\n');
  }

  return [
    `[协议自愈提醒 · 缺少 \`\`\`gcb 工具代码块 (DRIFT_MISSING_ENVELOPE ${attempt}/${maxAttempts})]`,
    taskLine,
    cleanProse.length < 40 ? progressLine : '',
    buildMissingEnvelopeGuidance(next, effectiveHints),
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Shared high-signal reminder snippet instructing the model to emit a closed ` ```gcb ` envelope
 * immediately instead of repeating prose-only action narrations.
 */
export function buildMissingEnvelopeGuidance(
  next: ExpectedTurnIdentity,
  hintedTools: readonly BuiltinToolName[] = [],
): string {
  const primaryTool: BuiltinToolName = hintedTools[0] ?? 'read_files';
  const lines = [
    '[协议提醒] 上一条可见回复未包含完整闭合的 ```gcb JSON 代码块（未执行任何工具，也未结束任务）。',
    '请勿重复解释或输出“接下来读取/检查…”等纯文本预告，也勿仅在思考过程（Thoughts）中写出调用；请直接在本条最终可见回复末尾输出唯一 1 个完整闭合的 ```gcb JSON 代码块（围栏标签必须为 ```gcb，round 为整数；继续操作用 type="calls"，已完成用 type="done"，需确认用 type="ask"），严格回显以下本轮标识：',
  ];
  if (hintedTools.length > 0) {
    lines.push('[相关内置工具正确签名]');
    for (const tool of hintedTools.slice(0, 3)) {
      lines.push(TOOL_SIGNATURES[tool]);
    }
  }
  lines.push(
    '```gcb',
    `{"v":1,"type":"calls","session":"${next.session}","request":"${next.request}","round":${next.round},"calls":[${buildSampleToolCallJson(primaryTool)}]}`,
    '```',
    `完成示例：{"v":1,"type":"done","session":"${next.session}","request":"${next.request}","round":${next.round},"summary":"...","tests":"passed"|"failed"|"not_run"}`,
    `确认示例：{"v":1,"type":"ask","session":"${next.session}","request":"${next.request}","round":${next.round},"question":"..."}`,
  );
  return lines.join('\n');
}

function buildMissingEnvelopeDiagnosis(hintedTools: BuiltinToolName[]): ProtocolDriftDiagnosis {
  const primaryTool = hintedTools[0];
  return {
    kind: 'recoverable_drift',
    driftType: 'TYPE_F_MISSING_ENVELOPE',
    detectedTool: primaryTool,
    reason: '模型仅输出了纯文本行动预告，未附带 ```gcb 工具代码块（未执行任何本地操作）',
    buildRecoveryPrompt: (next) =>
      [
        '[协议自愈提醒 · 缺少 ```gcb 工具代码块 (DRIFT_MISSING_ENVELOPE)]',
        buildMissingEnvelopeGuidance(next, hintedTools),
      ].join('\n'),
  };
}

function buildShorthandDiagnosis(detectedTool: string): ProtocolDriftDiagnosis {
  return {
    kind: 'recoverable_drift',
    driftType: 'TYPE_C_SHORTHAND_CALL',
    detectedTool,
    reason: `检测到裸 JSON / 简写工具调用 (${detectedTool})，未按 GCB/1 协议封装`,
    buildRecoveryPrompt: (next) =>
      [
        `[协议自愈提醒 · 简写格式拦截 (DRIFT_SHORTHAND_DETECTED: ${detectedTool})]`,
        `检测到你尝试以简写格式调用本地工具 "${detectedTool}"。为确保安全，简写块不会被直接执行。`,
        '请按标准 GCB/1 协议输出一个独立完整的 ```gcb 代码块并准确回显本轮标识：',
        '```gcb',
        `{"v":1,"type":"calls","session":"${next.session}","request":"${next.request}","round":${next.round},"calls":[{"id":"c1","name":"${detectedTool}","args":{}}]}`,
        '```',
      ].join('\n'),
  };
}
