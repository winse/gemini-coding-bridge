export interface StreamingGcbPreview {
  envelopeType: 'calls' | 'done' | 'ask' | 'results' | null;
  /** Compact human-readable labels for tool calls detected in the partial JSON stream */
  actions: string[];
  /** Titles of subagents currently being drafted inside `spawn_subagents` */
  subagentTitles: string[];
  /** Number of target files detected in a partial `read_files` / `edit_files` call */
  fileCount?: number;
}

export interface StreamingFilterResult {
  /** Clean natural-language prose safe to stream directly into the main chat UI */
  visibleProse: string;
  /** True while Gemini is currently streaming inside an unclosed ```gcb fence or rendered GCB JSON block */
  inGcbFence: boolean;
  /** True if at least one complete ```gcb ... ``` or rendered GCB JSON block was stripped */
  hasCompletedFence: boolean;
  /** Raw GCB JSON fragment stripped from the stream (for structured live action preview) */
  rawGcbFragment?: string;
  /** Structured preview extracted from `rawGcbFragment` */
  preview?: StreamingGcbPreview;
}

const GCB_FENCE_OPEN_RE = /^[ \t]*```[ \t]*gcb\b[^\n]*$/i;
const GENERIC_JSON_OR_PLAIN_FENCE_OPEN_RE = /^[ \t]*```[ \t]*(?:json)?[ \t]*$/i;
const ANY_FENCE_OPEN_RE = /^[ \t]*```/;
const FENCE_CLOSE_RE = /^[ \t]*```[ \t]*$/;
const LEADING_SR_PREFIX_RE = /^(?:#{1,6}[ \t]+)?(?:Gemini\s+said|Gemini\s*[说說]|ChatGPT\s+said|ChatGPT\s*[说說]|Assistant\s+said|Model\s+said|You\s+said|你说|你說)(?:[:：])?\s*/i;
const CODE_CHROME_LINE_RE =
  /^(?:<\/>\s*)?(?:code\s+snippet|code\s+gcb|json|gcb|代码片段|(?:(?:gcb|json|plaintext|text)\s*)?(?:copy(?:\s+code)?|复制(?:代码)?)|download|下载|generating\s+code|show\s+code|hide\s+code|view\s+code|生成代码中|正在生成代码|显示代码|隐藏代码)\s*$/i;

// Suffix-only token matchers evaluated strictly on a short tail slice (<= 32 chars)
// so whitespace runs or long prose never trigger O(N^2) regex backtracking.
const PRIMARY_ONLY_CHROME_SUFFIX_RE =
  /(?:Code\s+snippet|Code\s+Gcb|Generating\s+code|代码片段|生成代码中|正在生成代码)$/i;
const DUAL_CHROME_SUFFIX_RE = /(?:Show\s+code|Hide\s+code|显示代码|隐藏代码)$/i;
const SECONDARY_ONLY_CHROME_SUFFIX_RE = /(?:Copy\s+code|Download|复制代码|下载)$/i;
const PARTIAL_OPEN_BRACE_EXACT_RE =
  /^\{\s*(?:"(?:v(?:"(?:\s*:\s*1(?:\s*,\s*"[a-z]*"?)?)?)?)?)?$/;
const TRAILING_CODE_SNIPPET_SUFFIX_RE = /(?:Code\s+snippet|代码片段)$/i;

function trimEndHorizontalIndex(s: string, end: number): number {
  let i = end;
  while (i > 0) {
    const code = s.charCodeAt(i - 1);
    if (code === 32 || code === 9) i -= 1;
    else break;
  }
  return i;
}

function trimEndWhitespaceIndex(s: string, end: number): number {
  let i = end;
  while (i > 0) {
    const code = s.charCodeAt(i - 1);
    if (code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11 || code === 160) {
      i -= 1;
    } else {
      break;
    }
  }
  return i;
}

/**
 * Strips trailing Gemini / AI Studio code-block chrome labels (`Code snippet`, `Generating code`,
 * `Show code`, `Hide code`, `Copy code`, `Download`, etc.) from the end of `text` in O(1) time
 * without unanchored `[ \t]*` regex backtracking.
 */
export function stripTrailingCodeChrome(text: string): string {
  if (!text) return text;
  let pos = trimEndHorizontalIndex(text, text.length);
  let bestCut = -1;

  for (let steps = 0; steps < 32 && pos > 0; steps += 1) {
    const winStart = Math.max(0, pos - 32);
    const slice = text.slice(winStart, pos);

    const primaryOnly = PRIMARY_ONLY_CHROME_SUFFIX_RE.exec(slice);
    if (primaryOnly) {
      bestCut = trimEndHorizontalIndex(text, winStart + primaryOnly.index);
      break;
    }
    const dual = DUAL_CHROME_SUFFIX_RE.exec(slice);
    if (dual) {
      const cutPos = winStart + dual.index;
      bestCut = trimEndHorizontalIndex(text, cutPos);
      pos = trimEndWhitespaceIndex(text, cutPos);
      continue;
    }
    const secondaryOnly = SECONDARY_ONLY_CHROME_SUFFIX_RE.exec(slice);
    if (secondaryOnly) {
      pos = trimEndWhitespaceIndex(text, winStart + secondaryOnly.index);
      continue;
    }
    break;
  }

  return bestCut !== -1 ? text.slice(0, bestCut) : text;
}

/**
 * Strips trailing `Code snippet` / `代码片段` labels from the end of each line in O(N) time.
 */
export function stripTrailingCodeSnippetLines(raw: string): string {
  if (!raw) return raw;
  if (!raw.includes('snippet') && !raw.includes('Snippet') && !raw.includes('SNIPPET') && !raw.includes('代码片段')) {
    return raw;
  }
  const lines = raw.split('\n');
  let changed = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmedEnd = trimEndWhitespaceIndex(line, line.length);
    if (trimmedEnd === 0) continue;
    const winStart = Math.max(0, trimmedEnd - 24);
    const m = TRAILING_CODE_SNIPPET_SUFFIX_RE.exec(line.slice(winStart, trimmedEnd));
    if (m) {
      const cut = trimEndWhitespaceIndex(line, winStart + m.index);
      lines[i] = line.slice(0, cut);
      changed = true;
    }
  }
  return changed ? lines.join('\n') : raw;
}

/**
 * O(1) right-anchored replacement for the previous `/([\s\S]*?)(?:Code snippet|...)...$/`
 * regex, avoiding O(N^2) backtracking on large assistant turns.
 */
function matchTrailingOpenCodeBanner(
  cleaned: string,
): { prefix: string; matchedTail: string } | null {
  if (!cleaned) return null;
  let pos = trimEndWhitespaceIndex(cleaned, cleaned.length);
  if (pos === 0) return null;

  // 1. Optional partial opening GCB JSON fragment at the very end (`{`, `{"v":1,"type`, etc.)
  const braceWinStart = Math.max(0, pos - 96);
  const lastBraceRel = cleaned.slice(braceWinStart, pos).lastIndexOf('{');
  if (lastBraceRel !== -1) {
    const braceAbs = braceWinStart + lastBraceRel;
    if (PARTIAL_OPEN_BRACE_EXACT_RE.test(cleaned.slice(braceAbs, pos))) {
      pos = trimEndWhitespaceIndex(cleaned, braceAbs);
    }
  }

  // 2. Zero or more trailing secondary chrome labels (`Show code`, `Copy code`, `Download`, etc.)
  for (let steps = 0; steps < 32 && pos > 0; steps += 1) {
    const winStart = Math.max(0, pos - 32);
    const slice = cleaned.slice(winStart, pos);
    const dual = DUAL_CHROME_SUFFIX_RE.exec(slice);
    if (dual) {
      pos = trimEndWhitespaceIndex(cleaned, winStart + dual.index);
      continue;
    }
    const sec = SECONDARY_ONLY_CHROME_SUFFIX_RE.exec(slice);
    if (sec) {
      pos = trimEndWhitespaceIndex(cleaned, winStart + sec.index);
      continue;
    }
    break;
  }

  // 3. Required primary banner header (`Code snippet`, `Code Gcb`, `Generating code`, etc.)
  if (pos === 0) return null;
  const hdrWinStart = Math.max(0, pos - 32);
  const hdrMatch = PRIMARY_ONLY_CHROME_SUFFIX_RE.exec(cleaned.slice(hdrWinStart, pos));
  if (!hdrMatch) return null;

  const prefixEnd = hdrWinStart + hdrMatch.index;
  return {
    prefix: cleaned.slice(0, prefixEnd),
    matchedTail: cleaned.slice(prefixEnd),
  };
}

// Standalone machine-generated GCB/1 internal prompt wrapper lines that Gemini occasionally echoes verbatim.
const ECHOED_RESULTS_HEADER_LINE_RE =
  /^[ \t]*以下(?:为|是)本地工具的?执行结果[（(](?:GCB\/1|仅以系统提供)[^）)\n]*[）)][：:]?(?:[ \t]*(?:```[ \t]*gcb|Code\s+snippet|代码片段))?[ \t]*$/i;
const ECHOED_ROUND_IDENTITY_LINE_RE =
  /^[ \t]*\[(?:下轮回显标识|本轮标识|内部回传标记)\][ \t]+v=1[ \t]*\|[ \t]*session="[^"\n]+"[ \t]*\|[ \t]*request="[^"\n]+"[ \t]*\|[ \t]*round=\d+(?:[ \t]*\|[^\n]*)?[ \t]*$/i;
const ECHOED_TAIL_INSTRUCTION_LINE_RE =
  /^[ \t]*请(?:继续|基于(?:最新指令|上述最新完成结果)[，,]?)?在(?:同一条)?(?:最终)?(?:可见)?回复末尾(?:立即)?输出(?:唯一\s*1\s*个|一个独立)完整(?:闭合)?的\s*`{0,3}gcb`{0,3}\s*(?:JSON\s*)?代码块[（(](?:type="calls"\s*\|\s*"ask"\s*\|\s*"done"|calls\s*\/\s*ask\s*\/\s*done)[）)]并(?:严格)?回显(?:上述|本轮)标识[^\n]*$/i;
const ECHOED_SUBAGENT_TAIL_LINE_RE =
  /^[ \t]*请(?:继续使用|基于上述最新完成结果继续输出)\s*GCB\/1\s*的\s*`{0,3}gcb`{0,3}\s*代码块[^\n]*回显标识[：:]\s*v=1,\s*session="[^"\n]+"[^\n]*$/i;
const ECHOED_LOOP_NUDGE_LINE_RE =
  /^[ \t]*\[系统节奏提醒\][ \t]+本次任务已连续只读探索\s*\d+\s*轮[^\n]*$/i;
const ECHOED_RESULTS_RECOVERY_BOUNDARY_RE =
  /\r?\n(?=[ \t]*(?:\[(?:下轮回显标识|本轮标识|内部回传标记)\][ \t]+v=1\b|请(?:继续|基于(?:最新指令|上述最新完成结果)[，,]?)?在(?:同一条)?(?:最终)?(?:可见)?回复末尾(?:立即)?输出|\[系统节奏提醒\][ \t]+本次任务已连续只读探索|```[ \t]*(?:\r?\n|$)))/i;

const KNOWN_TOOL_LABELS: Record<string, string> = {
  project_info: '项目概览',
  list_files: '目录结构',
  search: '搜索代码',
  read_files: '读取文件',
  edit_files: '修改文件',
  write_file: '写入文件',
  run_command: '运行命令',
  start_job: '后台命令',
  poll_job: '查询作业',
  stop_job: '停止作业',
  spawn_subagents: '派发子代理',
  wait_subagents: '等待子代理',
  followup_subagent: '追问子代理',
  stop_subagent: '停止子代理',
  tool_lookup: '检索工具',
  get_tool_schema: '查看参数',
  lesson_search: '查询经验库',
  lesson_record: '记录经验库',
};

export function isLikelyGcbResultsJsonPrefix(raw: string): boolean {
  const s = raw.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ').trim();
  if (!s.startsWith('{')) return false;
  const head = s.slice(0, 200);
  if (/^\{\s*"type"\s*:\s*"results"/.test(head)) return true;
  return /"v"\s*:\s*1\b/.test(head) && /"type"\s*:\s*"results"/.test(head);
}

export function isLikelyGcbProtocolJsonPrefix(raw: string, allowEarlyBrace = false): boolean {
  const s = raw.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ').trim();
  if (!s.startsWith('{')) return false;
  if (/^\{\s*"v"\s*:\s*1(?:\s*,|\s*\}|\s*$)/.test(s)) return true;
  if (/^\{\s*"type"\s*:\s*"(?:calls|ask|done|results)"/.test(s)) return true;
  const head = s.slice(0, 200);
  if (
    /"v"\s*:\s*1\b/.test(head) &&
    (/"type"\s*:\s*"(?:calls|ask|done|results)"/.test(head) || /"session"\s*:/.test(head))
  ) {
    return true;
  }
  if (allowEarlyBrace) {
    // Mid-stream very first characters of `{"v":1,...` inside a Gemini "Code snippet" block
    if (/^\{\s*(?:"(?:v(?:"(?:\s*(?::\s*1?)?)?)?)?)?$/.test(s)) return true;
    if (/^\{\s*"v"\s*:\s*1\s*,\s*"(?:t(?:y(?:p(?:e)?)?)?)?"?\s*$/.test(s)) return true;
  }
  return false;
}

export function stripLeadingAccessibilityChrome(text: string): string {
  return text.replace(LEADING_SR_PREFIX_RE, '');
}

function unescapeJsonStringPreview(raw: string): string {
  return raw
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, '\\')
    .replace(/\\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractStreamingGcbPreview(rawFragment: string): StreamingGcbPreview | undefined {
  const s = rawFragment.trim();
  if (!s) return undefined;

  const typeMatch = s.slice(0, 220).match(/"type"\s*:\s*"(calls|done|ask|results)"/);
  const envelopeType = (typeMatch?.[1] as StreamingGcbPreview['envelopeType']) ?? null;

  // Never scan echoed `results` payload file contents for fake `"name"` / `"path"` tool-call chips.
  if (envelopeType === 'results') {
    return { envelopeType: 'results', actions: [], subagentTitles: [] };
  }

  const actions: string[] = [];
  const seenTools = new Set<string>();
  const nameRe = /"name"\s*:\s*"([a-zA-Z0-9_-]+)"/g;
  let m: RegExpExecArray | null;
  while ((m = nameRe.exec(s)) !== null) {
    const tool = m[1]!;
    if (seenTools.has(tool)) continue;
    if (tool in KNOWN_TOOL_LABELS) {
      seenTools.add(tool);
      actions.push(`${KNOWN_TOOL_LABELS[tool]} (${tool})`);
    } else if (tool.startsWith('local_mcp__')) {
      seenTools.add(tool);
      const rest = tool.slice('local_mcp__'.length);
      const [srv, raw] = rest.split('__');
      actions.push(`MCP · ${srv ?? 'local'}/${raw ?? tool}`);
    }
  }

  const subagentTitles: string[] = [];
  if (seenTools.has('spawn_subagents')) {
    const seenTitles = new Set<string>();
    const titleRe = /"title"\s*:\s*"((?:[^"\\]|\\.)+)"/g;
    let tm: RegExpExecArray | null;
    while ((tm = titleRe.exec(s)) !== null) {
      const title = unescapeJsonStringPreview(tm[1]!).slice(0, 44);
      if (title && !seenTitles.has(title)) {
        seenTitles.add(title);
        subagentTitles.push(title);
        if (subagentTitles.length >= 6) break;
      }
    }
  }

  let fileCount: number | undefined;
  if (seenTools.has('read_files') || seenTools.has('edit_files') || seenTools.has('write_file')) {
    const paths = s.match(/"path"\s*:\s*"(?:[^"\\]|\\.)+"/g);
    if (paths && paths.length > 0) {
      fileCount = paths.length;
    }
  }

  if (!envelopeType && actions.length === 0 && subagentTitles.length === 0) {
    return undefined;
  }

  return { envelopeType, actions, subagentTitles, fileCount };
}

function isEchoedInternalWrapperLine(line: string): boolean {
  return (
    ECHOED_RESULTS_HEADER_LINE_RE.test(line) ||
    ECHOED_ROUND_IDENTITY_LINE_RE.test(line) ||
    ECHOED_TAIL_INSTRUCTION_LINE_RE.test(line) ||
    ECHOED_SUBAGENT_TAIL_LINE_RE.test(line) ||
    ECHOED_LOOP_NUDGE_LINE_RE.test(line)
  );
}

/**
 * Removes standalone machine-generated GCB/1 wrapper lines (results header, `[下轮回显标识]`,
 * trailing `请在同一条回复末尾...` prompt instruction, and loop-guard nudges) when echoed
 * outside normal non-GCB fenced code blocks.
 */
function stripEchoedInternalGcbWrappers(input: string): { text: string; strippedAny: boolean } {
  const lines = input.split(/\r?\n/);
  const out: string[] = [];
  let inCodeFence = false;
  let strippedAny = false;

  for (const line of lines) {
    if (!inCodeFence && ANY_FENCE_OPEN_RE.test(line)) {
      inCodeFence = true;
      out.push(line);
      continue;
    }
    if (inCodeFence) {
      if (FENCE_CLOSE_RE.test(line)) {
        inCodeFence = false;
      }
      out.push(line);
      continue;
    }
    if (isEchoedInternalWrapperLine(line)) {
      strippedAny = true;
      continue;
    }
    out.push(line);
  }

  return { text: out.join('\n'), strippedAny };
}

/**
 * Finds and strips inline DOM-rendered GCB/1 JSON envelopes (both complete and still-streaming
 * unclosed fragments, including echoed `type:"results"` envelopes) along with Gemini's preceding
 * "Code snippet" chrome label.
 */
function stripInlineRenderedGcbJson(input: string): {
  text: string;
  hasUnclosed: boolean;
  hasCompleted: boolean;
  lastFragment: string;
} {
  const startRe =
    /\{\s*(?:"v"\s*:\s*1(?:\s*,\s*"type"\s*:\s*"(?:calls|ask|done|results)"|\s*,\s*"session"\s*:|\s*$|\s*,\s*"[a-z]*"?\s*$)|"type"\s*:\s*"(?:calls|ask|done|results)"\s*,\s*"v"\s*:\s*1\b)/gi;

  let output = '';
  let cursor = 0;
  let hasUnclosed = false;
  let hasCompleted = false;
  let lastFragment = '';
  let lastNonResultsFragment = '';

  while (cursor < input.length) {
    startRe.lastIndex = cursor;
    const match = startRe.exec(input);
    if (!match) {
      output += input.slice(cursor);
      break;
    }

    const braceStart = match.index;
    const before = input.slice(cursor, braceStart);
    const cleanedBefore = stripTrailingCodeChrome(before);
    const headProbe = input.slice(braceStart, braceStart + 200);
    const startsAsResults = /"type"\s*:\s*"results"/.test(headProbe);

    // Scan for matching closing brace accounting for JSON strings & escapes
    let depth = 0;
    let inString = false;
    let escaped = false;
    let endIdx = -1;
    for (let i = braceStart; i < input.length; i++) {
      const ch = input[i]!;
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
        depth += 1;
      } else if (ch === '}') {
        depth -= 1;
        if (depth === 0) {
          endIdx = i;
          break;
        }
      }
    }

    output += cleanedBefore;
    if (endIdx === -1) {
      // Defensive boundary recovery: if an echoed `type:"results"` JSON was truncated or had a
      // mangled quote before `[下轮回显标识]` / closing fence, cut only up to that boundary so
      // real assistant prose appearing afterward is never swallowed.
      if (startsAsResults) {
        const rest = input.slice(braceStart);
        const boundary = ECHOED_RESULTS_RECOVERY_BOUNDARY_RE.exec(rest);
        if (boundary && boundary.index > 0) {
          hasCompleted = true;
          if (cleanedBefore.length > 0 && !cleanedBefore.endsWith('\n')) {
            output += '\n';
          }
          cursor = braceStart + boundary.index;
          continue;
        }
      }
      // Unclosed mid-stream GCB JSON object: hide everything from `Code snippet{"v":1...` onward!
      lastFragment = input.slice(braceStart);
      if (!startsAsResults) {
        lastNonResultsFragment = lastFragment;
      }
      hasUnclosed = true;
      cursor = input.length;
      break;
    }

    const candidate = input.slice(braceStart, endIdx + 1);
    const candHead = candidate.slice(0, 200);
    const looksGcb =
      /"v"\s*:\s*1\b/.test(candHead) &&
      /"type"\s*:\s*"(?:calls|ask|done|results)"/.test(candHead);
    if (looksGcb) {
      const isResults = /"type"\s*:\s*"results"/.test(candHead);
      if (!isResults) {
        lastNonResultsFragment = candidate;
        lastFragment = candidate;
      }
      hasCompleted = true;
      let nextCursor = endIdx + 1;
      if (/```[ \t]*(?:gcb|json)?[ \t]*$/i.test(cleanedBefore)) {
        const trailingClose = input.slice(nextCursor).match(/^[ \t]*```/);
        if (trailingClose) {
          nextCursor += trailingClose[0].length;
        }
      }
      if (cleanedBefore.length > 0 && !cleanedBefore.endsWith('\n')) {
        output += '\n';
      }
      cursor = nextCursor;
    } else {
      // Not a GCB envelope; preserve original slice verbatim
      output += before.slice(cleanedBefore.length) + candidate;
      cursor = endIdx + 1;
    }
  }

  return {
    text: output,
    hasUnclosed,
    hasCompleted,
    lastFragment: lastNonResultsFragment || lastFragment,
  };
}

/**
 * Strips ```gcb ... ``` protocol fences, echoed internal `type:"results"` data envelopes
 * (fenced or bare), echoed internal GCB/1 wrapper lines, AND DOM-rendered inline
 * `Code snippet{"v":1,...` JSON envelopes (both complete and currently streaming unclosed
 * blocks) from Gemini's raw response so the primary Workbench chat shows only clean
 * human-readable prose.
 */
export function filterStreamingGcbFence(rawText: string): StreamingFilterResult {
  const normalized = stripLeadingAccessibilityChrome(
    rawText.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' '),
  );
  const lines = normalized.split(/\r?\n/);
  const visibleLines: string[] = [];
  let fenceState: 'none' | 'gcb' | 'candidate_json' | 'other' = 'none';
  let candidateFenceOpenLine = '';
  let candidateFenceLines: string[] = [];
  let currentGcbLines: string[] = [];
  let lastGcbFenceRaw = '';
  let lastNonResultsGcbFenceRaw = '';
  let hasCompletedFence = false;

  const commitGcbBlock = (rawBlock: string) => {
    const trimmed = rawBlock.trim();
    if (!trimmed) return;
    lastGcbFenceRaw = trimmed;
    if (!isLikelyGcbResultsJsonPrefix(trimmed)) {
      lastNonResultsGcbFenceRaw = trimmed;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fenceState === 'gcb') {
      if (FENCE_CLOSE_RE.test(line)) {
        commitGcbBlock(currentGcbLines.join('\n'));
        currentGcbLines = [];
        fenceState = 'none';
        hasCompletedFence = true;
      } else {
        currentGcbLines.push(line);
      }
      continue;
    }

    if (fenceState === 'other') {
      visibleLines.push(line);
      if (FENCE_CLOSE_RE.test(line)) {
        fenceState = 'none';
      }
      continue;
    }

    if (fenceState === 'candidate_json') {
      if (FENCE_CLOSE_RE.test(line)) {
        const joined = candidateFenceLines.join('\n').trim();
        if (isLikelyGcbProtocolJsonPrefix(joined)) {
          commitGcbBlock(joined);
          hasCompletedFence = true;
        } else {
          visibleLines.push(candidateFenceOpenLine, ...candidateFenceLines, line);
        }
        fenceState = 'none';
        candidateFenceOpenLine = '';
        candidateFenceLines = [];
      } else {
        candidateFenceLines.push(line);
        // Once the first non-empty line is available, immediately decide whether this is a GCB
        // envelope (so streaming echoed `results` inside ```json hides in real time) or a normal
        // code block (flushed immediately so normal code still streams cleanly).
        const firstNonEmpty = candidateFenceLines.find((l) => l.trim().length > 0);
        if (firstNonEmpty !== undefined) {
          const trimmedFirst = firstNonEmpty.trim();
          if (isLikelyGcbProtocolJsonPrefix(trimmedFirst, false)) {
            fenceState = 'gcb';
            currentGcbLines = [...candidateFenceLines];
            candidateFenceOpenLine = '';
            candidateFenceLines = [];
          } else if (trimmedFirst.length >= 2 && !/^\{\s*(?:"(?:v|t)?)?$/.test(trimmedFirst)) {
            visibleLines.push(candidateFenceOpenLine, ...candidateFenceLines);
            fenceState = 'other';
            candidateFenceOpenLine = '';
            candidateFenceLines = [];
          }
        }
      }
      continue;
    }

    if (GCB_FENCE_OPEN_RE.test(line)) {
      fenceState = 'gcb';
      currentGcbLines = [];
      continue;
    }
    if (GENERIC_JSON_OR_PLAIN_FENCE_OPEN_RE.test(line)) {
      fenceState = 'candidate_json';
      candidateFenceOpenLine = line;
      candidateFenceLines = [];
      continue;
    }
    // Also hide partial opening marker at the very end of stream like "```g" or "```gc"
    if (/^[ \t]*```[ \t]*g?c?$/i.test(line) && i === lines.length - 1) {
      fenceState = 'gcb';
      currentGcbLines = [];
      continue;
    }
    if (ANY_FENCE_OPEN_RE.test(line)) {
      fenceState = 'other';
      visibleLines.push(line);
      continue;
    }
    visibleLines.push(line);
  }

  let inGcbFence = fenceState === 'gcb';
  if (inGcbFence && currentGcbLines.length > 0) {
    commitGcbBlock(currentGcbLines.join('\n'));
  }
  if (fenceState === 'candidate_json') {
    const joined = candidateFenceLines.join('\n').trim();
    if (isLikelyGcbProtocolJsonPrefix(joined, true)) {
      inGcbFence = true;
      commitGcbBlock(joined);
    } else {
      visibleLines.push(candidateFenceOpenLine, ...candidateFenceLines);
    }
  }

  const fenceStripped = visibleLines.join('\n');
  const inline = stripInlineRenderedGcbJson(fenceStripped);

  let cleaned = inline.text;
  const wrapperCleaned = stripEchoedInternalGcbWrappers(cleaned);
  cleaned = wrapperCleaned.text;

  const anyStripped =
    inGcbFence ||
    hasCompletedFence ||
    inline.hasUnclosed ||
    inline.hasCompleted ||
    wrapperCleaned.strippedAny;
  if (anyStripped) {
    cleaned = cleaned
      .replace(/^[ \t]*```[ \t]*(?:json|gcb)?[ \t]*\r?\n[ \t]*```[ \t]*$/gim, '')
      .split(/\r?\n/)
      .map((l) => stripTrailingCodeChrome(l).trimEnd())
      .filter((l) => !CODE_CHROME_LINE_RE.test(l.trim()))
      .join('\n');
  } else {
    // Also strip trailing bare "Code snippet" or AI Studio "Generating code / Show code" header
    // when a DOM code block is just starting (e.g. `{`, `{"v"`, `{"v":1`, `{"v":1,"type"`).
    const trailingOpen = matchTrailingOpenCodeBanner(cleaned);
    if (trailingOpen) {
      const matchedTail = trailingOpen.matchedTail;
      const isGeneratingBanner = /(?:Generating\s+code|生成代码中|正在生成代码)/i.test(matchedTail);
      if (isGeneratingBanner || matchedTail.includes('{')) {
        const bracePos = matchedTail.indexOf('{');
        if (bracePos >= 0 && !inline.lastFragment) {
          inline.lastFragment = matchedTail.slice(bracePos).trim();
        }
        cleaned = trailingOpen.prefix;
        inline.hasUnclosed = true;
      }
    }
  }

  cleaned = stripLeadingAccessibilityChrome(cleaned)
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const rawGcbFragment =
    (
      inline.lastFragment ||
      lastNonResultsGcbFenceRaw ||
      lastGcbFenceRaw
    ).trim() || undefined;
  const preview = rawGcbFragment ? extractStreamingGcbPreview(rawGcbFragment) : undefined;

  return {
    visibleProse: cleaned,
    inGcbFence: inGcbFence || inline.hasUnclosed,
    hasCompletedFence: hasCompletedFence || inline.hasCompleted || wrapperCleaned.strippedAny,
    rawGcbFragment,
    preview,
  };
}

/**
 * Strips both Markdown ```gcb fences AND DOM-rendered standalone GCB JSON code blocks
 * (including Gemini Web's inline "Code snippet" chrome label and "Gemini said" SR prefix)
 * so clean human prose renders in the Workbench without duplicating raw JSON envelopes.
 */
export function stripRenderedGcbBlocks(
  rawText: string,
  gcbCodeBlocks?: readonly string[],
  opts?: { alreadyFiltered?: boolean },
): string {
  let working = rawText.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ');
  let removedExplicitBlock = false;

  if (gcbCodeBlocks && gcbCodeBlocks.length > 0) {
    for (const block of gcbCodeBlocks) {
      const needle = block.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ').trim();
      if (!needle) continue;
      let idx = working.indexOf(needle);
      while (idx !== -1) {
        removedExplicitBlock = true;
        const before = stripTrailingCodeChrome(working.slice(0, idx));
        const after = working.slice(idx + needle.length);
        const sep = before.length > 0 && after.trim().length > 0 ? '\n' : '';
        working = `${before}${sep}${after}`;
        idx = working.indexOf(needle, before.length + sep.length);
      }
    }
  }

  let cleaned =
    opts?.alreadyFiltered && !removedExplicitBlock
      ? working
      : filterStreamingGcbFence(working).visibleProse;

  if (gcbCodeBlocks && gcbCodeBlocks.length > 0) {
    cleaned = cleaned
      .replace(/^[ \t]*```[ \t]*(?:json|gcb)?[ \t]*\r?\n[ \t]*```[ \t]*$/gim, '')
      .split(/\r?\n/)
      .map((line) => stripTrailingCodeChrome(line).trimEnd())
      .filter((line) => !CODE_CHROME_LINE_RE.test(line.trim()) && line.trim() !== '`')
      .join('\n');
  }

  return stripLeadingAccessibilityChrome(cleaned)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
