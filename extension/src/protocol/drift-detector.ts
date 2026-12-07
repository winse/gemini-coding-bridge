import { ExpectedTurnIdentity, parseGcbMessage } from './parser';
import { isBuiltinToolName, isLocalMcpToolName, ParsedAiEnvelope } from './schemas';

export type ProtocolDriftType =
  | 'TYPE_A_WRONG_FENCE_TAG'
  | 'TYPE_B_METADATA_MISMATCH'
  | 'TYPE_C_SHORTHAND_CALL'
  | 'TYPE_D_TRUNCATED_FENCE';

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
  // Scan balanced `{ ... }` top-level candidates (bounded to prevent pathological scans)
  const maxScan = Math.min(plainText.length, 32_768);
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;

  for (let i = 0; i < maxScan; i++) {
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

/**
 * V5 Phase 2 Four-Class Protocol Drift Detector:
 * - Type A: Wrong fence tag (e.g. ```json or bare ```) around a 100% valid GCB/1 envelope with exact
 *           `v=1` + `session` + `request` + `round` match -> zero-round lossless extraction!
 * - Type B: GCB envelope structure present, but `session`/`request`/`round` missing or stale -> NEVER execute, prompt recovery.
 * - Type C: Bare JSON or shorthand tool call (`{"tool","args"}`, `{"name","arguments"}`, `tool_code`) -> NEVER execute, prompt recovery.
 * - Type D: Unclosed/truncated `gcb` (or GCB-JSON) fence -> NEVER execute, guide model to split into smaller calls.
 */
export function diagnoseProtocolDrift(
  rawAssistantText: string,
  expected: ExpectedTurnIdentity,
  extraKnownTools: ReadonlySet<string> = new Set(),
): ProtocolDriftDiagnosis {
  const fences = extractNonQuotedFences(rawAssistantText);

  // 1. Check Type D: Unclosed/truncated ```gcb fence (or unclosed json fence starting a GCB envelope)
  const truncatedFence = fences.find(
    (f) =>
      f.unclosed &&
      (f.tag === 'gcb' ||
        ((f.tag === 'json' || f.tag === '') && /"v"\s*:\s*1/.test(f.content) && /"session"\s*:/.test(f.content))),
  );
  if (truncatedFence) {
    return {
      kind: 'recoverable_drift',
      driftType: 'TYPE_D_TRUNCATED_FENCE',
      reason: '检测到 ```gcb 代码块未闭合（输出超长被截断）',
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

  // 2. Inspect closed non-gcb fences (e.g. ```json or ```) AND gcb fences with metadata mismatch
  const closedFences = fences.filter((f) => !f.unclosed);
  const typeACandidates: Array<{ envelope: ParsedAiEnvelope; rawJson: string; tag: string }> = [];

  for (const fence of closedFences) {
    let parsedObj: Record<string, unknown> | null = null;
    try {
      const val = JSON.parse(fence.content);
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        parsedObj = val as Record<string, unknown>;
      }
    } catch {
      parsedObj = null;
    }

    if (parsedObj) {
      // Type A check: non-gcb fence tag (`json`, ``, etc.), exact triple match, 100% valid GCB/1 schema!
      if (
        fence.tag !== 'gcb' &&
        parsedObj.v === 1 &&
        parsedObj.session === expected.session &&
        parsedObj.request === expected.request &&
        parsedObj.round === expected.round
      ) {
        const validated = parseGcbMessage('', expected, [fence.content]);
        if (validated.kind === 'envelope') {
          typeACandidates.push({
            envelope: validated.envelope,
            rawJson: fence.content,
            tag: fence.tag || '(bare-fence)',
          });
          continue;
        }
      }

      // Type B check: looks like a GCB envelope (`type` in calls/done/ask with `calls`/`summary`/`question`),
      // but `v`, `session`, `request`, or `round` drifted or was omitted!
      const looksLikeGcbEnvelope =
        (parsedObj.type === 'calls' && Array.isArray(parsedObj.calls)) ||
        (parsedObj.type === 'done' && typeof parsedObj.summary === 'string') ||
        (parsedObj.type === 'ask' && typeof parsedObj.question === 'string');

      if (looksLikeGcbEnvelope) {
        const mismatchDetail = `期望 session="${expected.session}", request="${expected.request}", round=${expected.round}；实际收到 session="${String(parsedObj.session ?? '')}", request="${String(parsedObj.request ?? '')}", round=${String(parsedObj.round ?? '')}`;
        return {
          kind: 'recoverable_drift',
          driftType: 'TYPE_B_METADATA_MISMATCH',
          reason: `GCB/1 信封标识漏写或轮号过期（${mismatchDetail}）`,
          buildRecoveryPrompt: (next) =>
            [
              '[协议自愈提醒 · 轮次标识不匹配 (DRIFT_METADATA_MISMATCH)]',
              `上一条回复的协议头与当轮标识不一致（${mismatchDetail}），为防重放未执行。`,
              '请使用 ```gcb 围栏重新输出本轮指令，并严格回显以下最新标识：',
              '```gcb',
              `{"v":1,"type":"calls","session":"${next.session}","request":"${next.request}","round":${next.round},"calls":[{"id":"c1","name":"...","args":{}}]}`,
              '```',
            ].join('\n'),
        };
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

  // 3. Scan non-quoted plain text for bare unfenced JSON shorthand or bare GCB envelopes
  const cleanText = stripQuotedLines(rawAssistantText);
  if (cleanText.includes('{') && cleanText.includes('}')) {
    const bareObjects = extractStandaloneJsonObjects(cleanText);
    for (const item of bareObjects) {
      const obj = item.parsed;
      const looksLikeGcbEnvelope =
        (obj.type === 'calls' && Array.isArray(obj.calls)) ||
        (obj.type === 'done' && typeof obj.summary === 'string') ||
        (obj.type === 'ask' && typeof obj.question === 'string');
      if (looksLikeGcbEnvelope) {
        return {
          kind: 'recoverable_drift',
          driftType: 'TYPE_B_METADATA_MISMATCH',
          reason: '检测到未包裹在 ```gcb 代码块中的裸协议 JSON 或标识缺失',
          buildRecoveryPrompt: (next) =>
            [
              '[协议自愈提醒 · 缺少 ```gcb 代码块围栏]',
              '请勿输出裸 JSON。所有本地操作必须包裹在独立完整的 ```gcb 代码块中，并回显以下最新标识：',
              '```gcb',
              `{"v":1,"type":"calls","session":"${next.session}","request":"${next.request}","round":${next.round},"calls":[{"id":"c1","name":"...","args":{}}]}`,
              '```',
            ].join('\n'),
        };
      }

      const shorthandTool = tryExtractShorthandToolFromObject(obj, extraKnownTools);
      if (shorthandTool) {
        return buildShorthandDiagnosis(shorthandTool);
      }
    }
  }

  return { kind: 'no_drift' };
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
