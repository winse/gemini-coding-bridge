export interface ActiveAtMentionMatch {
  /** Character index of `@` in the source string. */
  startOffset: number;
  /** Current caret character index in the source string (`>= startOffset + 1`). */
  endOffset: number;
  /** Verbatim substring from `@` up to `endOffset` (e.g. `@host\src\rpc.rs:10-20`). */
  rawToken: string;
  /** Normalized path query sent to `workspace.suggest_files` (forward slashes, line range stripped). */
  cleanPathQuery: string;
  /** Preserved trailing line range suffix if typed by user (e.g. `:10-20` or `#L10-L20`). */
  lineRangeSuffix: string;
  startLine?: number;
  endLine?: number;
  isQuoted: boolean;
}

export interface ParsedMentionReference {
  rawToken: string;
  startOffset: number;
  endOffset: number;
  relativePath: string;
  folderName?: string;
  startLine?: number;
  endLine?: number;
}

export interface ActiveSlashCommandMatch {
  startOffset: number;
  endOffset: number;
  query: string;
}

export interface BuiltinSlashCommandDef {
  command: string;
  title: string;
  description: string;
}

export const BUILTIN_WORKBENCH_SLASH_COMMANDS: readonly BuiltinSlashCommandDef[] = [
  {
    command: '/undo',
    title: '回滚最近修改',
    description: '将本地文件一键恢复至最近一轮修改前的快照',
  },
  {
    command: '/review',
    title: '打开 Diff 审阅',
    description: '展开右侧 Diff 页签集中检查本会话全部文件变更',
  },
  {
    command: '/agents',
    title: '查看并行任务与子代理',
    description: '展开右侧任务页签查看子代理轨迹与后台进程状态',
  },
  {
    command: '/mcp',
    title: '管理本地 MCP 工具',
    description: '展开右侧 MCP 页签导入、开关或配置本地工具服务',
  },
  {
    command: '/compact',
    title: '生成会话交接摘要',
    description: '打包当前上下文进展摘要，便于新开会话或跨平台热备续跑',
  },
];

const INVALID_PRECEDING_AT_CHAR_RE = /[A-Za-z0-9._+-]/;
const VALID_PRECEDING_AT_CHAR_RE =
  /[\s([{"'（【《「『,;:、。，：；！？\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/;

const UNQUOTED_MENTION_DELIMITER_RE =
  /[\s,;()[\]{}"'<>`，。、；！？（）【】《》「」『』“”‘’]/;

const LINE_RANGE_SUFFIX_RE = /(?::(\d+)(?:-(\d*))?|#L(\d+)(?:-L?(\d*))?)$/i;

/** Known Gemini Cloud Connectors (`ADR-10`) offered as cloud-extension completions. */
export const GEMINI_CLOUD_CONNECTORS: readonly {
  handle: string;
  label: string;
  description: string;
}[] = [
  { handle: '@Google Drive', label: 'Google Drive', description: '检索并引用云端硬盘文档与表格' },
  { handle: '@Gmail', label: 'Gmail', description: '检索邮件会话与草稿上下文' },
  { handle: '@Google Docs', label: 'Google Docs', description: '读取在线文档正文内容' },
  { handle: '@YouTube', label: 'YouTube', description: '搜索与解析 YouTube 视频字幕' },
  { handle: '@GitHub', label: 'GitHub Connector', description: '调用 Gemini 云端 GitHub 连接器' },
];

const KNOWN_CONNECTOR_LOWER_SET = new Set([
  'gmail',
  'google drive',
  'google docs',
  'google workspace',
  'google maps',
  'google flights',
  'google hotels',
  'youtube',
  'youtube music',
  'github',
  'spotify',
]);

export function isInsideUnclosedCodeFence(textBeforeCaret: string): boolean {
  let fenceCount = 0;
  const re = /```/g;
  while (re.exec(textBeforeCaret) !== null) {
    fenceCount += 1;
  }
  return fenceCount % 2 === 1;
}

export function isValidAtTriggerBoundary(text: string, atIndex: number): boolean {
  if (atIndex <= 0) return true;
  const prev = text[atIndex - 1]!;
  if (INVALID_PRECEDING_AT_CHAR_RE.test(prev)) {
    return false;
  }
  return VALID_PRECEDING_AT_CHAR_RE.test(prev);
}

export function stripWorkspaceRootPrefix(
  normalizedPath: string,
  workspaceRootHints?: readonly string[],
): string {
  if (!workspaceRootHints || workspaceRootHints.length === 0) {
    return normalizedPath;
  }
  const lower = normalizedPath.toLowerCase();
  for (const rawHint of workspaceRootHints) {
    const cleanHint = rawHint
      .trim()
      .replace(/\\/g, '/')
      .replace(/^\/\/\?\//, '')
      .replace(/\/+$/, '');
    if (!cleanHint || cleanHint.startsWith('.../')) continue;
    const prefix = `${cleanHint.toLowerCase()}/`;
    if (lower.startsWith(prefix)) {
      return normalizedPath.slice(prefix.length);
    }
  }
  return normalizedPath;
}

export function splitLineRangeFromPath(rawPath: string): {
  cleanPath: string;
  lineRangeSuffix: string;
  startLine?: number;
  endLine?: number;
} {
  const m = rawPath.match(LINE_RANGE_SUFFIX_RE);
  if (!m || m.index === undefined || m.index === 0) {
    return { cleanPath: rawPath, lineRangeSuffix: '' };
  }
  const head = rawPath.slice(0, m.index);
  // Do not treat Windows drive root `C:10` as a line range
  if (/^[A-Za-z]$/.test(head)) {
    return { cleanPath: rawPath, lineRangeSuffix: '' };
  }
  const suffix = rawPath.slice(m.index);
  const sRaw = m[1] || m[3];
  const eRaw = m[2] || m[4];
  const startLine = sRaw ? Math.max(1, Number.parseInt(sRaw, 10)) : undefined;
  const endLine =
    eRaw && eRaw.length > 0 ? Math.max(startLine ?? 1, Number.parseInt(eRaw, 10)) : startLine;
  return {
    cleanPath: head,
    lineRangeSuffix: suffix,
    ...(startLine !== undefined ? { startLine } : {}),
    ...(endLine !== undefined ? { endLine } : {}),
  };
}

export function parseActiveAtMentionAtCaret(
  text: string,
  caretOffset: number,
  options?: {
    workspaceRootHints?: readonly string[];
    forceOpenInCodeFence?: boolean;
  },
): ActiveAtMentionMatch | null {
  if (!text || caretOffset <= 0 || caretOffset > text.length) {
    return null;
  }
  const prefix = text.slice(0, caretOffset);
  if (!options?.forceOpenInCodeFence && isInsideUnclosedCodeFence(prefix)) {
    return null;
  }

  // Scan backwards on the current line to locate the nearest candidate `@`
  const lastNewline = Math.max(prefix.lastIndexOf('\n'), prefix.lastIndexOf('\r'));
  const lineStart = lastNewline + 1;

  for (let i = caretOffset - 1; i >= lineStart; i -= 1) {
    const ch = prefix[i];
    if (ch !== '@') continue;
    if (!isValidAtTriggerBoundary(prefix, i)) {
      continue;
    }

    const afterAt = prefix.slice(i + 1);
    if (afterAt.startsWith('"')) {
      const inner = afterAt.slice(1);
      // If closing quote already appeared before caret, token has ended
      if (inner.includes('"')) {
        return null;
      }
      const norm = stripWorkspaceRootPrefix(inner.replace(/\\/g, '/'), options?.workspaceRootHints);
      const split = splitLineRangeFromPath(norm);
      return {
        startOffset: i,
        endOffset: caretOffset,
        rawToken: prefix.slice(i),
        cleanPathQuery: split.cleanPath,
        lineRangeSuffix: split.lineRangeSuffix,
        startLine: split.startLine,
        endLine: split.endLine,
        isQuoted: true,
      };
    }

    // Unquoted `@query` ends on whitespace or ASCII/CJK sentence delimiters
    if (UNQUOTED_MENTION_DELIMITER_RE.test(afterAt) || afterAt.includes('@')) {
      continue;
    }

    const norm = stripWorkspaceRootPrefix(afterAt.replace(/\\/g, '/'), options?.workspaceRootHints);
    const split = splitLineRangeFromPath(norm);
    return {
      startOffset: i,
      endOffset: caretOffset,
      rawToken: prefix.slice(i),
      cleanPathQuery: split.cleanPath,
      lineRangeSuffix: split.lineRangeSuffix,
      startLine: split.startLine,
      endLine: split.endLine,
      isQuoted: false,
    };
  }

  return null;
}

export function parseActiveSlashCommandAtCaret(
  text: string,
  caretOffset: number,
): ActiveSlashCommandMatch | null {
  if (!text.startsWith('/') || caretOffset <= 0 || caretOffset > text.length) {
    return null;
  }
  const before = text.slice(0, caretOffset);
  if (!/^\/[a-zA-Z0-9_-]*$/.test(before)) {
    return null;
  }
  const after = text.slice(caretOffset);
  if (after.trim().length > 0) {
    return null;
  }
  return {
    startOffset: 0,
    endOffset: caretOffset,
    query: before.slice(1).toLowerCase(),
  };
}

export function formatCompletedMentionToken(params: {
  relativePath: string;
  folderName?: string;
  isMultiFolder?: boolean;
  isPrimaryWorkspace?: boolean;
  isDir?: boolean;
  lineRangeSuffix?: string;
  drillDownDir?: boolean;
}): string {
  const cleanRel = params.relativePath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const withFolder =
    params.isMultiFolder && params.folderName && !params.isPrimaryWorkspace
      ? `${params.folderName}/${cleanRel}`
      : cleanRel;
  const withDirSlash = params.isDir ? `${withFolder}/` : withFolder;
  const suffix = !params.isDir && params.lineRangeSuffix ? params.lineRangeSuffix : '';
  const combined = `${withDirSlash}${suffix}`;
  const needsQuotes = /\s/.test(combined);
  const formatted = needsQuotes ? `@"${combined}"` : `@${combined}`;
  if (params.drillDownDir && params.isDir && !needsQuotes) {
    return formatted;
  }
  return `${formatted} `;
}

function maskFencedCodeBlocks(text: string): string {
  return text.replace(/```[\s\S]*?(?:```|$)/g, (m) => ' '.repeat(m.length));
}

/**
 * Extracts plausible local file/directory `@` mentions from user prose for pre-send hydration.
 * Ignores fenced code blocks, email addresses, bare `@subagent` IDs without path/ext cues,
 * and known cloud `@Connectors`.
 */
export function extractAllFileMentionsFromText(
  text: string,
  options?: {
    workspaceRootHints?: readonly string[];
    knownSubagentIds?: ReadonlySet<string>;
  },
): ParsedMentionReference[] {
  if (!text || !text.includes('@')) return [];
  const masked = maskFencedCodeBlocks(text);
  const results: ParsedMentionReference[] = [];
  const seenKeys = new Set<string>();

  const tokenRe = /@(?:"([^"\r\n]+)"|([^\s@,;()[\]{}"'<>`，。、；！？（）【】《》「」『』“”‘’]+))/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(masked)) !== null) {
    const startOffset = match.index;
    if (!isValidAtTriggerBoundary(masked, startOffset)) {
      continue;
    }
    const rawToken = text.slice(startOffset, startOffset + match[0].length);
    let body = (match[1] ?? match[2] ?? '').trim();
    // Strip trailing sentence punctuation on unquoted tokens (e.g. `@src/rpc.rs.`)
    if (!match[1]) {
      body = body.replace(/[。，、；！？.,;!?）)】》]+$/g, '');
    }
    if (!body) continue;

    const lowerBody = body.toLowerCase();
    if (KNOWN_CONNECTOR_LOWER_SET.has(lowerBody)) {
      continue;
    }
    if (options?.knownSubagentIds?.has(body)) {
      continue;
    }

    const norm = stripWorkspaceRootPrefix(body.replace(/\\/g, '/'), options?.workspaceRootHints);
    const split = splitLineRangeFromPath(norm);
    const rel = split.cleanPath.replace(/^\.\//, '');
    if (!rel) continue;

    // Require a path separator, file extension dot, or known extensionless filename so `@Component` / `@author` decorators are ignored
    const looksLikePathOrFile =
      rel.includes('/') ||
      /\.[A-Za-z0-9]{1,12}$/.test(rel) ||
      /^(?:Makefile|Dockerfile|Cargo\.lock|Procfile|Gemfile|Justfile|LICENSE|README)$/i.test(rel);
    if (!looksLikePathOrFile) {
      continue;
    }

    const dedupKey = `${rel}::${split.startLine ?? ''}::${split.endLine ?? ''}`;
    if (seenKeys.has(dedupKey)) continue;
    seenKeys.add(dedupKey);

    results.push({
      rawToken,
      startOffset,
      endOffset: startOffset + rawToken.length,
      relativePath: rel,
      ...(split.startLine !== undefined ? { startLine: split.startLine } : {}),
      ...(split.endLine !== undefined ? { endLine: split.endLine } : {}),
    });
  }

  return results;
}
