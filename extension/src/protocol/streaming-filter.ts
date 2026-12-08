export interface StreamingGcbPreview {
  envelopeType: 'calls' | 'done' | 'ask' | null;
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
const FENCE_CLOSE_RE = /^[ \t]*```[ \t]*$/;
const LEADING_SR_PREFIX_RE = /^(?:Gemini\s+said|Gemini\s*说|Model\s+said|You\s+said)(?:[:：])?\s*/i;
const CODE_CHROME_LINE_RE =
  /^(?:code\s+snippet|json|gcb|代码片段|copy\s+code|download|复制代码|下载)\s*$/i;
const INLINE_CODE_CHROME_BEFORE_RE =
  /(?:[ \t]*(?:Code\s+snippet|代码片段)(?:[ \t]*(?:Copy\s+code|Download|复制代码|下载))*[ \t]*)$/i;
const TRAILING_CODE_CHROME_RE =
  /[ \t]*(?:Code\s+snippet|代码片段)(?:[ \t]*(?:Copy\s+code|Download|复制代码|下载))*[ \t]*$/i;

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
  tool_lookup: '检索 MCP',
  get_tool_schema: '查看 MCP 参数',
};

export function isLikelyGcbProtocolJsonPrefix(raw: string, allowEarlyBrace = false): boolean {
  const s = raw.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ').trim();
  if (!s.startsWith('{')) return false;
  if (/^\{\s*"v"\s*:\s*1(?:\s*,|\s*\}|\s*$)/.test(s)) return true;
  if (/^\{\s*"type"\s*:\s*"(?:calls|ask|done)"/.test(s)) return true;
  const head = s.slice(0, 140);
  if (/"v"\s*:\s*1\b/.test(head) && (/"type"\s*:\s*"(?:calls|ask|done)"/.test(head) || /"session"\s*:/.test(head))) {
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

  const typeMatch = s.match(/"type"\s*:\s*"(calls|done|ask)"/);
  const envelopeType = (typeMatch?.[1] as StreamingGcbPreview['envelopeType']) ?? null;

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

/**
 * Finds and strips inline DOM-rendered GCB/1 JSON envelopes (both complete and still-streaming
 * unclosed fragments) along with Gemini's preceding "Code snippet" chrome label.
 */
function stripInlineRenderedGcbJson(input: string): {
  text: string;
  hasUnclosed: boolean;
  hasCompleted: boolean;
  lastFragment: string;
} {
  const startRe =
    /\{\s*"v"\s*:\s*1(?:\s*,\s*"type"\s*:\s*"(?:calls|ask|done)"|\s*,\s*"session"\s*:|\s*$|\s*,\s*"[a-z]*"?$)/gi;

  let output = '';
  let cursor = 0;
  let hasUnclosed = false;
  let hasCompleted = false;
  let lastFragment = '';

  while (cursor < input.length) {
    startRe.lastIndex = cursor;
    const match = startRe.exec(input);
    if (!match) {
      output += input.slice(cursor);
      break;
    }

    const braceStart = match.index;
    const before = input.slice(cursor, braceStart);
    const cleanedBefore = before.replace(INLINE_CODE_CHROME_BEFORE_RE, '');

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
      // Unclosed mid-stream GCB JSON object: hide everything from `Code snippet{"v":1...` onward!
      lastFragment = input.slice(braceStart);
      hasUnclosed = true;
      cursor = input.length;
      break;
    }

    const candidate = input.slice(braceStart, endIdx + 1);
    const looksGcb =
      /"v"\s*:\s*1\b/.test(candidate.slice(0, 120)) &&
      /"type"\s*:\s*"(?:calls|ask|done)"/.test(candidate.slice(0, 160));
    if (looksGcb) {
      lastFragment = candidate;
      hasCompleted = true;
      if (cleanedBefore.length > 0 && !cleanedBefore.endsWith('\n')) {
        output += '\n';
      }
      cursor = endIdx + 1;
    } else {
      // Not a GCB envelope; preserve original slice verbatim
      output += before.slice(cleanedBefore.length) + candidate;
      cursor = endIdx + 1;
    }
  }

  return { text: output, hasUnclosed, hasCompleted, lastFragment };
}

/**
 * Strips ```gcb ... ``` protocol fences AND DOM-rendered inline `Code snippet{"v":1,...`
 * JSON envelopes (both complete and currently streaming unclosed blocks) from Gemini's raw
 * response so the primary Workbench chat shows only clean human-readable prose.
 */
export function filterStreamingGcbFence(rawText: string): StreamingFilterResult {
  const normalized = stripLeadingAccessibilityChrome(
    rawText.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' '),
  );
  const lines = normalized.split(/\r?\n/);
  const visibleLines: string[] = [];
  const gcbLines: string[] = [];
  let inGcbFence = false;
  let hasCompletedFence = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!inGcbFence) {
      if (GCB_FENCE_OPEN_RE.test(line)) {
        inGcbFence = true;
        continue;
      }
      // Also hide partial opening marker at the very end of stream like "```g" or "```gc"
      if (/^[ \t]*```[ \t]*g?c?$/i.test(line) && i === lines.length - 1) {
        inGcbFence = true;
        continue;
      }
      visibleLines.push(line);
    } else if (FENCE_CLOSE_RE.test(line)) {
      inGcbFence = false;
      hasCompletedFence = true;
    } else {
      gcbLines.push(line);
    }
  }

  const fenceStripped = visibleLines.join('\n');
  const inline = stripInlineRenderedGcbJson(fenceStripped);

  let cleaned = inline.text;
  const anyStripped = inGcbFence || hasCompletedFence || inline.hasUnclosed || inline.hasCompleted;
  if (anyStripped) {
    cleaned = cleaned
      .split(/\r?\n/)
      .map((l) => l.replace(TRAILING_CODE_CHROME_RE, '').trimEnd())
      .filter((l) => !CODE_CHROME_LINE_RE.test(l.trim()))
      .join('\n');
  } else {
    // Also strip trailing bare "Code snippet" header when a DOM code block is just starting
    const trailingOpen = cleaned.match(
      /([\s\S]*?)(?:Code\s+snippet|代码片段)(?:\s*(?:Copy\s+code|Download|复制代码|下载))*\s*\{\s*(?:"(?:v(?:"(?:\s*:\s*1?)?)?)?)?$/i,
    );
    if (trailingOpen) {
      cleaned = trailingOpen[1]!;
      inline.hasUnclosed = true;
    }
  }

  cleaned = stripLeadingAccessibilityChrome(cleaned)
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const rawGcbFragment = (inline.lastFragment || gcbLines.join('\n')).trim() || undefined;
  const preview = rawGcbFragment ? extractStreamingGcbPreview(rawGcbFragment) : undefined;

  return {
    visibleProse: cleaned,
    inGcbFence: inGcbFence || inline.hasUnclosed,
    hasCompletedFence: hasCompletedFence || inline.hasCompleted,
    rawGcbFragment,
    preview,
  };
}

/**
 * Strips both Markdown ```gcb fences AND DOM-rendered standalone GCB JSON code blocks
 * (including Gemini Web's inline "Code snippet" chrome label and "Gemini said" SR prefix)
 * so clean human prose renders in the Workbench without duplicating raw JSON envelopes.
 */
export function stripRenderedGcbBlocks(rawText: string, gcbCodeBlocks?: readonly string[]): string {
  let working = rawText.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ');

  if (gcbCodeBlocks && gcbCodeBlocks.length > 0) {
    for (const block of gcbCodeBlocks) {
      const needle = block.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ').trim();
      if (!needle) continue;
      let idx = working.indexOf(needle);
      while (idx !== -1) {
        const before = working.slice(0, idx).replace(INLINE_CODE_CHROME_BEFORE_RE, '');
        const after = working.slice(idx + needle.length);
        const sep = before.length > 0 && after.trim().length > 0 ? '\n' : '';
        working = `${before}${sep}${after}`;
        idx = working.indexOf(needle, before.length + sep.length);
      }
    }
  }

  const filtered = filterStreamingGcbFence(working);
  let cleaned = filtered.visibleProse;

  if (gcbCodeBlocks && gcbCodeBlocks.length > 0) {
    cleaned = cleaned
      .replace(/^[ \t]*```[ \t]*(?:json|gcb)?[ \t]*\r?\n[ \t]*```[ \t]*$/gim, '')
      .split(/\r?\n/)
      .map((line) => line.replace(TRAILING_CODE_CHROME_RE, '').trimEnd())
      .filter((line) => !CODE_CHROME_LINE_RE.test(line.trim()))
      .join('\n');
  }

  return stripLeadingAccessibilityChrome(cleaned)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
