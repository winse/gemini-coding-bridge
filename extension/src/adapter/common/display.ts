import {
  filterStreamingGcbFence,
  isLikelyGcbProtocolJsonPrefix,
  isLikelyGcbResultsJsonPrefix,
  stripLeadingAccessibilityChrome,
  stripRenderedGcbBlocks,
} from '../../protocol/streaming-filter';
import {
  findTopLevelThoughtsContainers,
  hasThoughtsContainer,
  isHiddenWithinTurn,
  isInsideThoughts,
  isScreenReaderHiddenWithinTurn,
  isThoughtsElement,
} from './dom';
import { ConversationSnapshot } from './types';

const ASSISTANT_CHROME_TAG_SET = new Set([
  'MESSAGE-ACTIONS',
  'RESPONSE-ACTIONS',
  'MS-TURN-HEADER',
  'MS-TURN-FOOTER',
  'MS-CHAT-TURN-OPTIONS',
  'MS-AUTHOR-LABEL',
  'TTS-CONTROL',
  'BARD-AVATAR',
  'TOOL-CALL-STEP',
  'MCP-TOOL-CALL',
  'EXTENSION-PROCESSING',
  'ACTION-CONFIRMATION-CARD',
  'TOOL-CONFIRMATION-CARD',
  'MCP-CONFIRMATION-CARD',
  'EXTENSION-CONFIRMATION-CARD',
  'MAT-PROGRESS-SPINNER',
  'MAT-SPINNER',
  'MAT-ICON',
]);

const ASSISTANT_CHROME_CLASS_SET = new Set([
  'cdk-visually-hidden',
  'sr-only',
  'visually-hidden',
  'response-footer',
  'actions-container-v2',
  'buttons-container',
  'turn-header',
  'turn-footer',
  'turn-timestamp',
  'author-label',
  'role-label',
  'model-turn-header',
  'turn-information',
  'thought-duration',
  'generation-time',
  'material-symbols-outlined',
  'material-icons',
  'google-symbols',
]);

const INLINE_ICON_TAG_SET = new Set(['SVG', 'IMG', 'MAT-ICON', 'MAT-PROGRESS-SPINNER', 'MAT-SPINNER']);
const INLINE_ICON_CLASS_SET = new Set([
  'material-icons',
  'material-symbols-outlined',
  'google-symbols',
]);

function isInlineIconOrSpinnerElement(el: Element): boolean {
  if (INLINE_ICON_TAG_SET.has(el.tagName)) return true;
  const cls = el.classList;
  for (let i = 0; i < cls.length; i += 1) {
    if (INLINE_ICON_CLASS_SET.has(cls[i]!)) return true;
  }
  return false;
}

function isAssistantChromeNonThoughtsElement(el: Element): boolean {
  if (ASSISTANT_CHROME_TAG_SET.has(el.tagName)) return true;
  if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return true;
  if (el.getAttribute('data-gcb-compactor-pill') === 'true') return true;
  const gcbRole = el.getAttribute('data-gcb-role');
  if (gcbRole === 'native-connector-confirm' || gcbRole === 'cloud-connector-busy') return true;
  const dataTestId = el.getAttribute('data-test-id');
  if (dataTestId && dataTestId.includes('confirmation-card')) return true;
  const rawCls = (el as HTMLElement).className;
  const clsStr = typeof rawCls === 'string' ? rawCls : el.getAttribute('class');
  if (clsStr) {
    const clsList = el.classList;
    for (let i = 0; i < clsList.length; i += 1) {
      const token = clsList[i]!;
      if (ASSISTANT_CHROME_CLASS_SET.has(token)) return true;
      if (token.includes('screen-reader')) return true;
    }
    if (clsStr.length >= 17 && /confirmation-card/i.test(clsStr)) return true;
  }
  return false;
}

interface ZeroCloneDisplayContext {
  ignored: Set<Element>;
  replaced: Map<Element, string>;
  calloutKinds: Map<Element, CalloutKind>;
}

const EMPTY_ZERO_CLONE_CTX: ZeroCloneDisplayContext = {
  ignored: new Set(),
  replaced: new Map(),
  calloutKinds: new Map(),
};

/**
 * Reads textContent of `root` while skipping thoughts, chrome, and hidden-el subtrees without cloning.
 */
function readNonChromeText(root: Element, ctx?: ZeroCloneDisplayContext): string {
  const out: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const v = node.nodeValue;
      if (v) out.push(v);
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    if (ctx) {
      const rep = ctx.replaced.get(el);
      if (rep !== undefined) {
        out.push(rep);
        return;
      }
      if (ctx.ignored.has(el)) return;
    }
    if (isThoughtsElement(el) || el.classList.contains('hidden-el')) return;
    if (isAssistantChromeNonThoughtsElement(el)) {
      if (isInlineIconOrSpinnerElement(el) && el.previousSibling && el.nextSibling) {
        out.push(' ');
      }
      return;
    }
    const tag = el.tagName;
    if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'SVG' || tag === 'NOSCRIPT') return;
    for (let c = el.firstChild; c; c = c.nextSibling) {
      walk(c);
    }
  };
  walk(root);
  return out.join('');
}

/**
 * Zero-clone extraction of `el.textContent` with all `<model-thoughts>` containers excluded.
 * Byte-identical to cloning `el`, removing top-level thoughts containers, and reading `.textContent`.
 */
function extractTextSkippingThoughts(el: HTMLElement): string {
  if (!hasThoughtsContainer(el)) {
    return (el.textContent ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  }
  const out: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const v = node.nodeValue;
      if (v) out.push(v);
      return;
    }
    if (node.nodeType !== 1) return;
    const elem = node as Element;
    if (isThoughtsElement(elem)) return;
    const tag = elem.tagName;
    if (tag === 'CODE-BLOCK' || tag === 'MS-CODE-BLOCK' || tag === 'PRE') {
      const t = elem.textContent;
      if (t) out.push(t);
      return;
    }
    for (let c = elem.firstChild; c; c = c.nextSibling) {
      walk(c);
    }
  };
  walk(el);
  return out.join('').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
}

const CHROME_BUTTON_LABEL_RE =
  /^(?:copy(?:\s+code|\s+message)?|download|stop(?:\s+audio|\s+generating|\s+streaming)?|listen|read\s+aloud|speak|good(?:\s+response)?|bad(?:\s+response)?|thumbs?\s*(?:up|down)|helpful|unhelpful|feedback|report|share|more|wrap|unwrap|toggle\s+wrap|word\s+wrap|show\s+thinking|hide\s+thinking|thought|thoughts|thinking|thought\s+for|answer\s+now|skip\s+thinking|show\s+code|hide\s+code|generating\s+code|view\s+code|expand|collapse|redo|rerun|re-run|regenerate|edit|modify|复制(?:代码|消息)?|下载|停止|朗读|播放|好(?:回复)?|差(?:回复)?|点赞|点踩|有帮助|无帮助|反馈|举报|分享|更多|自动换行|切换换行|换行|重新生成|思考|已思考|思考了|立即回答|直接回答|跳过思考|要想那么久吗|显示代码|隐藏代码|生成代码中|展开|收起)/i;

const BLOCK_TAG_NAMES = new Set([
  'P',
  'DIV',
  'SECTION',
  'ARTICLE',
  'ASIDE',
  'HEADER',
  'FOOTER',
  'UL',
  'OL',
  'LI',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'BLOCKQUOTE',
  'TR',
  'TABLE',
  'PRE',
  'HR',
]);

const INLINE_FORMATTING_TAGS = new Set([
  'STRONG',
  'B',
  'EM',
  'I',
  'U',
  'S',
  'DEL',
  'SUB',
  'SUP',
  'MARK',
  'CODE',
  'KBD',
  'SAMP',
  'SMALL',
]);

// Inline icon / spinner matching is performed via `isInlineIconOrSpinnerElement`.

function trimEndHorizontal(s: string): string {
  let end = s.length;
  while (end > 0) {
    const code = s.charCodeAt(end - 1);
    if (code === 32 || code === 9) end -= 1;
    else break;
  }
  return end === s.length ? s : s.slice(0, end);
}

function stripHorizontalSpaceBeforeNewline(s: string): string {
  if (!s.includes('\n')) return s;
  const lines = s.split('\n');
  let changed = false;
  for (let i = 0; i < lines.length - 1; i += 1) {
    const trimmed = trimEndHorizontal(lines[i]!);
    if (trimmed !== lines[i]) {
      lines[i] = trimmed;
      changed = true;
    }
  }
  return changed ? lines.join('\n') : s;
}

function collapseNewlinesToSpace(s: string): string {
  if (!s.includes('\n')) return s;
  const lines = s.split(/\n+/);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const seg = lines[i]!;
    if (i === 0) out.push(seg.trimEnd());
    else if (i === lines.length - 1) out.push(seg.trimStart());
    else out.push(seg.trim());
  }
  return out.join(' ');
}

function trimStartHorizontal(s: string): string {
  let start = 0;
  while (start < s.length) {
    const code = s.charCodeAt(start);
    if (code === 32 || code === 9) start += 1;
    else break;
  }
  return start === 0 ? s : s.slice(start);
}

function collapseHorizNewlinesToSpace(s: string): string {
  if (!s.includes('\n')) return s;
  const lines = s.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const seg = lines[i]!;
    if (i === 0) out.push(trimEndHorizontal(seg));
    else if (i === lines.length - 1) out.push(trimStartHorizontal(seg));
    else out.push(trimStartHorizontal(trimEndHorizontal(seg)));
  }
  return out.join(' ');
}

interface SubtreeBoundaryInfo {
  nonEmpty: boolean;
  firstChunk: string;
  lastChunk: string;
  hasInternalSpace: boolean;
}

function inspectOutRangeBoundary(out: readonly string[], startIdx: number): SubtreeBoundaryInfo {
  let firstChunk = '';
  let lastChunk = '';
  for (let i = startIdx; i < out.length; i += 1) {
    const c = out[i]!;
    if (c.length === 0) continue;
    if (!firstChunk) firstChunk = c;
    lastChunk = c;
  }
  if (!firstChunk) {
    return { nonEmpty: false, firstChunk: '', lastChunk: '', hasInternalSpace: false };
  }
  // Check whether the trimmed range contains internal whitespace without joining giant subtrees.
  let seenNonWs = false;
  let seenWsAfterNonWs = false;
  let hasInternalSpace = false;
  for (let i = startIdx; i < out.length && !hasInternalSpace; i += 1) {
    const c = out[i]!;
    for (let j = 0; j < c.length; j += 1) {
      const ch = c.charCodeAt(j);
      const isWs = ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 160;
      if (isWs) {
        if (seenNonWs) seenWsAfterNonWs = true;
      } else {
        if (seenWsAfterNonWs) {
          hasInternalSpace = true;
          break;
        }
        seenNonWs = true;
      }
    }
  }
  return { nonEmpty: true, firstChunk, lastChunk, hasInternalSpace };
}

function shouldInsertInlineElementSpaceByBoundary(
  prevLastChunk: string,
  prevHasInternalSpace: boolean,
  nextFirstChunk: string,
  nextEl: HTMLElement,
): boolean {
  if (
    !prevLastChunk ||
    !nextFirstChunk ||
    /\s$/.test(prevLastChunk) ||
    /^\s/.test(nextFirstChunk)
  ) {
    return false;
  }
  const prevLast = prevLastChunk[prevLastChunk.length - 1]!;
  const nextFirst = nextFirstChunk[0]!;
  if (
    /[\s([{"'“‘—–/-]$/.test(prevLast) ||
    /^[\s)\]}.,;:!?，。；：！？'"”’/-]/.test(nextFirst)
  ) {
    return false;
  }
  const cls = typeof nextEl.className === 'string' ? nextEl.className : '';
  if (
    nextEl.tagName.includes('-') ||
    /\b(?:chip|badge|pill|server|connector|tool-name|ext-name)\b/i.test(cls)
  ) {
    return true;
  }
  if (/[a-z0-9:]/.test(prevLast) && /[A-Z]/.test(nextFirst)) {
    return true;
  }
  if (
    prevHasInternalSpace &&
    /[A-Za-z0-9:]/.test(prevLast) &&
    /[A-Za-z0-9\u4e00-\u9fff]/.test(nextFirst)
  ) {
    return true;
  }
  if (
    (/[\u4e00-\u9fff]/.test(prevLast) && /[A-Za-z0-9]/.test(nextFirst)) ||
    (/[A-Za-z0-9]/.test(prevLast) && /[\u4e00-\u9fff]/.test(nextFirst))
  ) {
    return true;
  }
  return false;
}

type CalloutKind = 'NOTE' | 'TIP' | 'IMPORTANT' | 'WARNING' | 'CAUTION';

const CALLOUT_CONTAINER_SELECTOR = [
  'blockquote',
  'aside',
  '[role="note"]',
  '[role="alert"]',
  '[class*="callout"]',
  '[class*="admonition"]',
  '[class*="alert-box"]',
  '[class*="alert-card"]',
  '[class*="warning-box"]',
  '[class*="warning-card"]',
  '[class*="info-box"]',
  '[class*="tip-box"]',
  '[class*="notice-card"]',
].join(', ');

const STEP_META_HINT_RE =
  /(?:分钟|小时|秒|min|mins|minute|minutes|sec|hour|hr|优先|推荐|可选|必选|验证|排查|低风险|中风险|高风险|侵入|阶段|快捷|optional|recommended|priority|quick|·)/i;

/**
 * Matches standalone AI Studio / Gemini turn metadata timestamp & generation-duration lines, e.g.:
 * - `8:00 AM`, `8:00 AM25.9s`, `9:00 AM 12s`, `9:09 AM1m4.4s`, `Model 8:00 AM`, `8:05 AM · 1m10.9s`
 */
const TURN_METADATA_TIMESTAMP_LINE_RE =
  /^(?:(?:model|gemini)(?:\s*[·•|-]\s*|\s+))?(?:\d{1,2}:\d{2}\s*(?:AM|PM)|(?:上午|下午)?\s*\d{1,2}:\d{2})(?:\s*(?:·|•|-)?\s*(?:\d+h\s*)?(?:\d+m\s*)?\d+(?:\.\d+)?s)?$/i;

const TURN_STANDALONE_DURATION_LINE_RE = /^(?:\d+h\s*)?(?:\d+m\s*)?\d+(?:\.\d+)?s$/i;

const TURN_STANDALONE_ROLE_HEADER_RE =
  /^(?:#{1,6}[ \t]+)?(?:model|gemini|chatgpt(?:\s+said)?[:：]?|assistant(?:\s+said)?[:：]?|thought|thoughts|thinking(?:\s+process)?(?:[.…\s]+)?|thought\s+for\s+(?:(?:\d+\s*[hms]\s*)+|\d+\s*(?:sec(?:ond)?s?|min(?:ute)?s?)|a\s+(?:sec(?:ond)?|few\s+seconds))[>›»]?|(?:show|hide)\s+(?:thinking|thoughts?)|answer\s+now|skip\s+thinking|generating\s+code(?:[.…\s]+)?|show\s+code|hide\s+code|思考中(?:[.…\s]+)?|正在思考(?:[.…\s]+)?|深度思考(?:[.…\s]+)?|已深度思考|思考过程|(?:已思考|思考了)\s*(?:\d+\s*(?:小时|分(?:钟)?|秒|[hms])\s*)+[>›»]?|要想那么久吗[？?]?|(?:显示|隐藏)思考(?:过程)?|生成代码中(?:[.…\s]+)?|正在生成代码(?:[.…\s]+)?|显示代码|隐藏代码)$/i;

const THINKING_ONLY_PLACEHOLDER_LINE_RE =
  /^(?:thinking(?:\s+process)?(?:[.…\s]+)?|deep\s+think(?:ing)?(?:[.…\s]+)?|just\s+a\s+(?:sec|second|moment)(?:[.…\s]+)?|thought\s+for\s+(?:(?:\d+\s*[hms]\s*)+|\d+\s*(?:sec(?:ond)?s?|min(?:ute)?s?)|a\s+(?:sec(?:ond)?|few\s+seconds))[>›»]?|answer\s+now|skip\s+thinking|generating\s+code(?:[.…\s]+)?|思考中(?:[.…\s]+)?|正在思考(?:[.…\s]+)?|深度思考(?:[.…\s]+)?|已深度思考|(?:已思考|思考了)\s*(?:\d+\s*(?:小时|分(?:钟)?|秒|[hms])\s*)+[>›»]?|要想那么久吗[？?]?|生成代码中(?:[.…\s]+)?|正在生成代码(?:[.…\s]+)?)$/i;

function normalizeMetadataProbeLine(line: string): string {
  return line.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ').trim();
}

/**
 * Collapses adjacent duplicated copies of the same status/shimmer phrase
 * (e.g. `正在思考 正在思考`, `正在思考正在思考`, `思考中 思考中`, `Thinking… Thinking…`,
 * `Analyzing files Analyzing files`).
 */
export function collapseRepeatedStatusText(raw: string): string {
  const s = raw
    .replace(/\s+/g, ' ')
    .replace(/\b(Connecting|Connected)\s+to(?=[A-Z\u4e00-\u9fff])/g, '$1 to ')
    .trim();
  if (s.length < 4 || s.length > 360) return s;

  // O(N) spaced repetition check (replaces `/^(.{2,}?)(?:\s+\1)+$/` without regex backtracking)
  const parts = s.split(' ');
  if (parts.length >= 2) {
    const halfParts = Math.floor(parts.length / 2);
    for (let p = 1; p <= halfParts; p += 1) {
      if (parts.length % p !== 0) continue;
      let match = true;
      for (let i = p; i < parts.length; i += 1) {
        if (parts[i] !== parts[i % p]) {
          match = false;
          break;
        }
      }
      if (match) {
        const unit = parts.slice(0, p).join(' ').trim();
        if (unit.length >= 2) {
          return unit;
        }
      }
    }
  }

  // O(N) glued repetition check via minimal period `(s + s).indexOf(s, 1)` (replaces `/^(.{3,}?)\1+$/`)
  const minPeriod = (s + s).indexOf(s, 1);
  if (minPeriod > 0 && minPeriod < s.length && s.length % minPeriod === 0) {
    for (let unitLen = minPeriod; unitLen <= s.length / 2; unitLen += minPeriod) {
      if (unitLen >= 3 && s.length % unitLen === 0) {
        const unit = s.slice(0, unitLen).trim();
        if (unit.length >= 3) {
          return unit;
        }
      }
    }
  }

  return s;
}

function isTurnChromeMetadataLine(trimmed: string): boolean {
  const clean = normalizeMetadataProbeLine(trimmed);
  if (!clean || clean.length > 200) return false;
  const collapsed = collapseRepeatedStatusText(clean);
  return (
    TURN_METADATA_TIMESTAMP_LINE_RE.test(collapsed) ||
    TURN_STANDALONE_DURATION_LINE_RE.test(collapsed) ||
    TURN_STANDALONE_ROLE_HEADER_RE.test(collapsed)
  );
}

/**
 * Returns true when raw assistant turn text contains ONLY a thinking/loading placeholder
 * (e.g. Gemini Web's `Thinking…`, `Gemini said\nThinking…`, `Thinking...`, `正在思考…`)
 * with no substantive visible answer or GCB payload.
 */
export function isThinkingOnlyPlaceholderText(raw: string): boolean {
  if (!raw) return false;
  const normalized = stripLeadingAccessibilityChrome(
    raw.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ').replace(/\r\n/g, '\n'),
  ).trim();
  if (!normalized) return false;
  const lines = normalized
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return false;
  let sawThinkingLine = false;
  for (const line of lines) {
    const collapsed = collapseRepeatedStatusText(line);
    if (THINKING_ONLY_PLACEHOLDER_LINE_RE.test(collapsed)) {
      sawThinkingLine = true;
      continue;
    }
    if (isTurnChromeMetadataLine(collapsed)) {
      continue;
    }
    return false;
  }
  return sawThinkingLine;
}

/**
 * Strips standalone leading/trailing turn timestamp, duration, and streaming-card chrome lines
 * (e.g. AI Studio's `8:00 AM25.9s`, `Model · 8:00 AM`, `13.6s`, `Generating code`, `Show code`,
 * Gemini's `Thinking…`) without touching fenced code blocks or body prose.
 */
export function stripTurnMetadataTimestampLines(raw: string): string {
  if (!raw) return '';
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  let start = 0;
  let end = lines.length - 1;

  while (start <= end) {
    const trimmed = normalizeMetadataProbeLine(lines[start]!);
    if (!trimmed || isTurnChromeMetadataLine(trimmed)) {
      start += 1;
      continue;
    }
    break;
  }

  while (end >= start) {
    const trimmed = normalizeMetadataProbeLine(lines[end]!);
    if (!trimmed || isTurnChromeMetadataLine(trimmed)) {
      end -= 1;
      continue;
    }
    break;
  }

  if (start > end) return '';
  return lines.slice(start, end + 1).join('\n').trim();
}

function classifyIconTokenToCallout(token: string): CalloutKind | null {
  const lower = token.trim().toLowerCase();
  if (!lower) return null;
  if (/(?:warning|report_problem|priority_high|exclamation|triangle)/.test(lower)) {
    return 'WARNING';
  }
  if (/(?:dangerous|error_outline|error|gpp_bad|shield_alert|report|block|cancel|caution)/.test(lower)) {
    return 'CAUTION';
  }
  if (/(?:lightbulb|tips_and_updates|auto_awesome|bolt|tip)/.test(lower)) {
    return 'TIP';
  }
  if (/(?:announcement|campaign|bookmark|feedback|important|star)/.test(lower)) {
    return 'IMPORTANT';
  }
  if (/(?:^info$|\binfo_outline\b|\bhelp_outline\b|\bdescription\b|\bnote\b)/.test(lower)) {
    return 'NOTE';
  }
  return null;
}

const CALLOUT_SUBPART_RE =
  /(?:callout|admonition|alert|warning|info|tip|notice)[-_]?(?:header|head|title|heading|label|icon|badge|body|content|text|footer|actions?)\b/i;

function isCalloutSubpartElement(el: HTMLElement): boolean {
  const cls = typeof el.className === 'string' ? el.className : '';
  return (
    cls.length > 0 &&
    CALLOUT_SUBPART_RE.test(cls) &&
    !/(?:callout|admonition|alert|warning|notice)[-_]?(?:card|box|container|block|wrapper|panel)\b/i.test(
      cls,
    )
  );
}

function classifyCalloutKindFromText(text: string): CalloutKind | null {
  const t = text.trim();
  if (!t) return null;
  if (/(?:危险|高危|破坏性|不可逆|\bdanger\b|\bcaution\b)/i.test(t)) return 'CAUTION';
  if (/(?:风险|警告|警示|\bwarning\b|\bwarn\b)/i.test(t)) return 'WARNING';
  if (/(?:小贴士|技巧|最佳实践|\btip\b)/i.test(t)) return 'TIP';
  if (/(?:重要提示|重要提醒|注意事项|关键提示|\bimportant\b)/i.test(t)) return 'IMPORTANT';
  return null;
}

function detectElementCalloutKind(
  el: HTMLElement,
  ctx: ZeroCloneDisplayContext = EMPTY_ZERO_CLONE_CTX,
): CalloutKind | null {
  if (isCalloutSubpartElement(el)) return null;
  const explicit = ctx.calloutKinds.get(el) ?? el.getAttribute('data-gcb-callout-kind');
  if (
    explicit === 'NOTE' ||
    explicit === 'TIP' ||
    explicit === 'IMPORTANT' ||
    explicit === 'WARNING' ||
    explicit === 'CAUTION'
  ) {
    return explicit;
  }
  const tagLower = el.tagName.toLowerCase();
  const clsLower = typeof el.className === 'string' ? el.className.toLowerCase() : '';
  const combined = `${tagLower} ${clsLower}`;
  const isNamedCallout =
    /(?:callout|admonition|alert-box|alert-card|warning-box|warning-card|info-box|tip-box|notice-card)/.test(
      combined,
    ) ||
    (tagLower.includes('-') && /(?:callout|admonition|alert|warning|notice)/.test(tagLower)) ||
    el.getAttribute('role') === 'note' ||
    el.getAttribute('role') === 'alert';
  if (!isNamedCallout) return null;
  if (/(?:danger|caution|error|critical|destructive)/.test(combined)) return 'CAUTION';
  if (/(?:warn|risk|amber|alert)/.test(combined)) return 'WARNING';
  if (/(?:tip|hint|success|idea)/.test(combined)) return 'TIP';
  if (/(?:important|highlight|purple|indigo)/.test(combined)) return 'IMPORTANT';
  const headHint = (el.firstElementChild?.textContent ?? '').slice(0, 48);
  return classifyCalloutKindFromText(headHint) ?? 'NOTE';
}

function findEnclosingCalloutContainer(start: HTMLElement, root: HTMLElement): HTMLElement | null {
  let cur: HTMLElement | null = start.parentElement;
  for (let depth = 0; depth < 6 && cur && cur !== root; depth += 1) {
    if (!isCalloutSubpartElement(cur)) {
      const t = cur.tagName.toLowerCase();
      const matchesSelector = cur.matches(CALLOUT_CONTAINER_SELECTOR);
      const matchesCustomTag =
        t.includes('-') && /(?:callout|admonition|alert|warning|notice)/.test(t);
      if (matchesSelector || matchesCustomTag) {
        const textLen = (cur.textContent ?? '').trim().length;
        if (textLen >= 10 && textLen <= 4000) {
          return cur;
        }
      }
    }
    cur = cur.parentElement;
  }
  return null;
}

const CALLOUT_ICON_SKIP_SUBTREE_TAGS = new Set([
  'BUTTON',
  'CODE-BLOCK',
  'MS-CODE-BLOCK',
  'PRE',
  'STYLE',
  'SCRIPT',
  'NOSCRIPT',
]);

function recordCalloutIconHint(
  cur: Element,
  root: HTMLElement,
  calloutKinds: Map<Element, CalloutKind>,
): void {
  const tag = cur.tagName;
  const isIcon =
    tag === 'MAT-ICON' ||
    cur.hasAttribute('fonticon') ||
    cur.hasAttribute('data-mat-icon-name') ||
    (tag === 'SVG' && cur.hasAttribute('aria-label')) ||
    cur.classList.contains('material-icons') ||
    cur.classList.contains('material-symbols-outlined') ||
    cur.classList.contains('google-symbols');
  if (!isIcon) return;
  const token = [
    cur.getAttribute('fonticon') ?? '',
    cur.getAttribute('data-mat-icon-name') ?? '',
    cur.getAttribute('aria-label') ?? '',
    tag === 'SVG' ? '' : cur.textContent ?? '',
  ].join(' ');
  const kind = classifyIconTokenToCallout(token);
  if (!kind) return;
  const target = findEnclosingCalloutContainer(cur as HTMLElement, root);
  if (target && !calloutKinds.has(target) && !target.hasAttribute('data-gcb-callout-kind')) {
    calloutKinds.set(target, kind);
  }
}

function serializeInlineChildren(
  el: HTMLElement,
  listDepth: number,
  ctx: ZeroCloneDisplayContext = EMPTY_ZERO_CLONE_CTX,
): string {
  const parts: string[] = [];
  for (let child = el.firstChild; child; child = child.nextSibling) {
    serializeCleanDomText(child, parts, listDepth, ctx);
  }
  return parts.join('').replace(/\r\n/g, '\n');
}

function serializeTableElement(
  tableEl: HTMLElement,
  listDepth: number,
  out: string[],
  ctx: ZeroCloneDisplayContext = EMPTY_ZERO_CLONE_CTX,
): void {
  const rowEls = Array.from(tableEl.getElementsByTagName('tr')).filter(
    (tr) => !ctx.ignored.has(tr) && tr.closest('table') === tableEl,
  );
  if (rowEls.length === 0) return;

  const matrix: string[][] = [];
  const aligns: Array<'left' | 'center' | 'right'> = [];
  for (let r = 0; r < rowEls.length; r += 1) {
    const tr = rowEls[r]!;
    const cells: HTMLTableCellElement[] = [];
    for (let c = tr.firstElementChild; c; c = c.nextElementSibling) {
      if ((c.tagName === 'TH' || c.tagName === 'TD') && !ctx.ignored.has(c)) {
        cells.push(c as HTMLTableCellElement);
      }
    }
    if (cells.length === 0) continue;
    const rowVals = cells.map((cell, cIdx) => {
      if (r === 0) {
        const alignRaw = (cell.getAttribute('align') || cell.style?.textAlign || '').toLowerCase();
        aligns[cIdx] =
          alignRaw === 'center' ? 'center' : alignRaw === 'right' ? 'right' : 'left';
      }
      return collapseNewlinesToSpace(serializeInlineChildren(cell, listDepth, ctx))
        .replace(/\|/g, '\\|')
        .trim();
    });
    matrix.push(rowVals);
  }
  if (matrix.length === 0) return;

  const colCount = Math.max(...matrix.map((r) => r.length));
  if (colCount === 0) return;
  const padRow = (row: string[]) => {
    const padded = [...row];
    while (padded.length < colCount) padded.push('');
    return `| ${padded.join(' | ')} |`;
  };
  const sepRow = `| ${Array.from({ length: colCount }, (_, i) => {
    const a = aligns[i] ?? 'left';
    if (a === 'center') return ':---:';
    if (a === 'right') return '---:';
    return '---';
  }).join(' | ')} |`;

  out.push('\n\n', padRow(matrix[0]!), '\n', sepRow, '\n');
  for (let r = 1; r < matrix.length; r += 1) {
    out.push(padRow(matrix[r]!), '\n');
  }
  out.push('\n');
}

function serializeCalloutElement(
  el: HTMLElement,
  kind: CalloutKind,
  listDepth: number,
  out: string[],
  ctx: ZeroCloneDisplayContext = EMPTY_ZERO_CLONE_CTX,
): void {
  const raw = normalizeSerializedMarkdown(serializeInlineChildren(el, listDepth, ctx));
  if (!raw) return;

  const lines = raw.split('\n');
  let title = '';
  let bodyStartIdx = 0;

  let firstEl: HTMLElement | null = null;
  let explicitTitleEl: HTMLElement | null = null;
  for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
    if (ctx.ignored.has(c) || ctx.replaced.has(c)) continue;
    const h = c as HTMLElement;
    if (!firstEl) firstEl = h;
    const cTag = h.tagName;
    const cCls = typeof h.className === 'string' ? h.className.toLowerCase() : '';
    if (
      !explicitTitleEl &&
      (cTag === 'HEADER' ||
        /^H[1-6]$/.test(cTag) ||
        cCls.includes('title') ||
        cCls.includes('header'))
    ) {
      explicitTitleEl = h;
    }
  }
  if (!explicitTitleEl && firstEl) {
    const firstElTag = firstEl.tagName;
    const firstElCls = typeof firstEl.className === 'string' ? firstEl.className.toLowerCase() : '';
    if (/^H[1-6]$/.test(firstElTag) || /(?:title|header|heading|label)/.test(firstElCls)) {
      explicitTitleEl = firstEl;
    }
  }

  if (explicitTitleEl) {
    const tText = normalizeSerializedMarkdown(serializeInlineChildren(explicitTitleEl, listDepth, ctx))
      .replace(/^#{1,6}\s+/, '')
      .replace(/^\*\*|\*\*$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (tText && tText.length <= 72) {
      title = tText;
      const bodyParts: string[] = [];
      for (let child = el.firstChild; child; child = child.nextSibling) {
        if (child === explicitTitleEl) continue;
        serializeCleanDomText(child, bodyParts, listDepth, ctx);
      }
      const bodyNorm = normalizeSerializedMarkdown(bodyParts.join(''));
      const headerLine = `> [!${kind}] ${title}`;
      if (!bodyNorm) {
        out.push(`\n\n${headerLine}\n\n`);
        return;
      }
      const quotedBody = bodyNorm
        .split('\n')
        .map((ln) => (ln.trim() ? `> ${ln}` : '>'))
        .join('\n');
      out.push(`\n\n${headerLine}\n${quotedBody}\n\n`);
      return;
    }
  }

  const firstNonBlank = lines.findIndex((l) => l.trim().length > 0);
  if (firstNonBlank !== -1) {
    const candidate = lines[firstNonBlank]!
      .replace(/^#{1,6}\s+/, '')
      .replace(/^\*\*(.+)\*\*$/, '$1')
      .trim();
    const restHasBody = lines.slice(firstNonBlank + 1).some((l) => l.trim().length > 0);
    if (
      restHasBody &&
      candidate.length >= 2 &&
      candidate.length <= 48 &&
      !/[。！？.!?]$/.test(candidate)
    ) {
      title = candidate;
      bodyStartIdx = firstNonBlank + 1;
      while (bodyStartIdx < lines.length && !lines[bodyStartIdx]!.trim()) {
        bodyStartIdx += 1;
      }
    }
  }

  const headerLine = title ? `> [!${kind}] ${title}` : `> [!${kind}]`;
  const bodyLines = lines.slice(bodyStartIdx);
  const quoted = bodyLines.map((ln) => (ln.trim() ? `> ${ln}` : '>')).join('\n');
  out.push(`\n\n${headerLine}${quoted ? `\n${quoted}` : ''}\n\n`);
}

function serializeBlockquoteElement(
  el: HTMLElement,
  listDepth: number,
  out: string[],
  ctx: ZeroCloneDisplayContext = EMPTY_ZERO_CLONE_CTX,
): void {
  const inner = normalizeSerializedMarkdown(serializeInlineChildren(el, listDepth, ctx));
  if (!inner) return;
  const quoted = inner
    .split('\n')
    .map((ln) => (ln.trim() ? `> ${ln}` : '>'))
    .join('\n');
  out.push(`\n\n${quoted}\n\n`);
}

function peekLeadingNonWhitespaceChars(
  node: Node,
  maxChars: number,
  ctx: ZeroCloneDisplayContext = EMPTY_ZERO_CLONE_CTX,
): string {
  let acc = '';
  const scanStr = (v: string) => {
    for (let i = 0; i < v.length && acc.length < maxChars; i += 1) {
      const ch = v[i]!;
      if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r' && ch !== '\u00A0') {
        acc += ch;
      }
    }
  };
  const walk = (n: Node): void => {
    if (acc.length >= maxChars) return;
    if (n.nodeType === 3) {
      const v = n.nodeValue;
      if (v) scanStr(v);
      return;
    }
    if (n.nodeType !== 1) return;
    const el = n as Element;
    if (ctx.ignored.has(el)) return;
    const rep = ctx.replaced.get(el);
    if (rep !== undefined) {
      scanStr(rep);
      return;
    }
    const tag = el.tagName;
    if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'SVG' || tag === 'NOSCRIPT') return;
    for (let c = n.firstChild; c && acc.length < maxChars; c = c.nextSibling) {
      walk(c);
    }
  };
  walk(node);
  return acc;
}

const STEPPER_IGNORED_CHILD_TAGS = new Set(['STYLE', 'SCRIPT', 'SVG', 'NOSCRIPT', 'BR', 'HR']);

function extractSingleStepItem(
  stepEl: HTMLElement,
  expectedNum: number,
  listDepth: number,
  ctx: ZeroCloneDisplayContext = EMPTY_ZERO_CLONE_CTX,
): { num: number; title: string; meta: string; body: string } | null {
  if (stepEl.tagName === 'OL' || stepEl.tagName === 'UL' || stepEl.tagName === 'TABLE') {
    return null;
  }
  const numStr = String(expectedNum);
  const headText = peekLeadingNonWhitespaceChars(stepEl, numStr.length + 1, ctx);
  if (!headText.startsWith(numStr)) return null;
  const nextChar = headText.slice(numStr.length);
  if (nextChar && /[\d.]/.test(nextChar)) return null;

  const raw = normalizeSerializedMarkdown(serializeInlineChildren(stepEl, listDepth, ctx));
  if (!raw) return null;

  const lines = raw.split('\n');
  const firstIdx = lines.findIndex((l) => l.trim().length > 0);
  if (firstIdx === -1) return null;
  const firstLine = lines[firstIdx]!.trim();
  if (!/^\d{1,2}$/.test(firstLine)) return null;
  const parsedNum = Number.parseInt(firstLine, 10);
  if (parsedNum !== expectedNum) return null;

  const remaining = lines.slice(firstIdx + 1);
  const titleIdx = remaining.findIndex((l) => l.trim().length > 0);
  if (titleIdx === -1) return null;
  const titleLine = remaining[titleIdx]!
    .replace(/^#{1,6}\s+/, '')
    .replace(/^\*\*(.+)\*\*$/, '$1')
    .trim();
  if (!titleLine || titleLine.length > 80 || /^```/.test(titleLine)) return null;

  let cursor = titleIdx + 1;
  while (cursor < remaining.length && !remaining[cursor]!.trim()) cursor += 1;

  let meta = '';
  if (cursor < remaining.length) {
    const maybeMetaRaw = remaining[cursor]!.trim();
    const maybeMetaPlain = maybeMetaRaw.replace(/^\*(.+)\*$/, '$1').trim();
    const hasMoreAfterMeta = remaining.slice(cursor + 1).some((l) => l.trim().length > 0);
    const hasExplicitMetaEl = Boolean(
      stepEl.querySelector(
        '[class*="subtitle"], [class*="meta"], [class*="duration"], [class*="time"], [class*="tag"]',
      ),
    );
    const isShortNonSentence =
      maybeMetaPlain.length > 0 &&
      maybeMetaPlain.length <= 36 &&
      !/[。！？.!?：:]$/.test(maybeMetaPlain) &&
      !/^(?:[-*]|\d+\.|```|>|\|)/.test(maybeMetaPlain);
    if (
      hasMoreAfterMeta &&
      isShortNonSentence &&
      (STEP_META_HINT_RE.test(maybeMetaPlain) ||
        /^\*[^*]+\*$/.test(maybeMetaRaw) ||
        (hasExplicitMetaEl && maybeMetaPlain.length <= 24))
    ) {
      meta = maybeMetaPlain;
      cursor += 1;
      while (cursor < remaining.length && !remaining[cursor]!.trim()) cursor += 1;
    }
  }

  const body = remaining.slice(cursor).join('\n').trim();
  if (!body) return null;
  return {
    num: parsedNum,
    title: titleLine.replace(/\|/g, '｜'),
    meta: meta.replace(/\|/g, '｜'),
    body,
  };
}

function trySerializeStepperContainer(
  el: HTMLElement,
  listDepth: number,
  out: string[],
  ctx: ZeroCloneDisplayContext = EMPTY_ZERO_CLONE_CTX,
): boolean {
  if (listDepth > 0) return false;
  // Fast O(1) prefix gate: check the very first non-empty child before scanning siblings
  // (avoids allocating full `.textContent` across deeply nested Angular/Gemini wrappers).
  const children: HTMLElement[] = [];
  for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
    const h = child as HTMLElement;
    if (ctx.ignored.has(h) || STEPPER_IGNORED_CHILD_TAGS.has(h.tagName)) continue;
    if (children.length === 0) {
      const lead = peekLeadingNonWhitespaceChars(h, 2, ctx);
      if (!lead) continue;
      if (lead[0] !== '1' || (lead.length > 1 && /[\d.]/.test(lead[1]!))) {
        return false;
      }
      children.push(h);
    } else {
      if (peekLeadingNonWhitespaceChars(h, 1, ctx).length > 0) {
        children.push(h);
      }
    }
  }
  if (children.length < 2) return false;

  const parsedSteps: Array<{ num: number; title: string; meta: string; body: string }> = [];
  for (let i = 0; i < children.length; i += 1) {
    const step = extractSingleStepItem(children[i]!, i + 1, listDepth, ctx);
    if (!step) return false;
    parsedSteps.push(step);
  }

  out.push('\n\n');
  for (const st of parsedSteps) {
    const hdr = st.meta
      ? `:::step ${st.num} | ${st.title} | ${st.meta}`
      : `:::step ${st.num} | ${st.title}`;
    out.push(`${hdr}\n${st.body}\n:::\n\n`);
  }
  return true;
}

function isSafeLinkHref(href: string): boolean {
  const trimmed = href.trim();
  return /^(?:https?:\/\/|mailto:)/i.test(trimmed);
}

function normalizeSerializedMarkdown(raw: string): string {
  const lines = raw.replace(/\r\n/g, '\n').split('\n');
  const cleaned: string[] = [];
  let inFence = false;
  for (const line of lines) {
    if (/^[ \t]*```/.test(line)) {
      inFence = !inFence;
      cleaned.push(trimEndHorizontal(line));
      continue;
    }
    if (inFence) {
      cleaned.push(trimEndHorizontal(line));
      continue;
    }
    const rtrimmed = trimEndHorizontal(line);
    // Preserve intentional indentation on nested markdown list items (`  - `, `  1. `)
    if (/^[ \t]+(?:[-*]|\d+\.)\s+\S/.test(rtrimmed)) {
      cleaned.push(rtrimmed);
    } else if (/^>/.test(rtrimmed) || /^:::/.test(rtrimmed) || /^\|/.test(rtrimmed)) {
      cleaned.push(rtrimmed);
    } else {
      cleaned.push(trimStartHorizontal(rtrimmed));
    }
  }
  return cleaned
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function serializeListItem(
  li: HTMLElement,
  marker: string,
  listDepth: number,
  out: string[],
  ctx: ZeroCloneDisplayContext = EMPTY_ZERO_CLONE_CTX,
): void {
  const indent = '  '.repeat(Math.min(listDepth, 6));
  const nestedBlocks: string[] = [];
  const leadSegments: string[] = [];
  let inlineBuf: string[] = [];

  const flushInline = () => {
    const joined = stripHorizontalSpaceBeforeNewline(inlineBuf.join('').replace(/\r\n/g, '\n'))
      .replace(/\n[ \t]+/g, '\n')
      .replace(/\n{2,}/g, '\n')
      .trim();
    if (joined) {
      leadSegments.push(joined);
    }
    inlineBuf = [];
  };

  for (let child = li.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 1) {
      const childEl = child as HTMLElement;
      if (ctx.ignored.has(childEl)) continue;
      const rep = ctx.replaced.get(childEl);
      if (rep !== undefined) {
        inlineBuf.push(rep);
        continue;
      }
      const cTag = childEl.tagName;
      if (cTag === 'UL' || cTag === 'OL') {
        flushInline();
        const subParts: string[] = [];
        serializeListElement(childEl, listDepth + 1, subParts, ctx);
        const subText = subParts.join('').replace(/^\n+|\n+$/g, '');
        if (subText) nestedBlocks.push(subText);
        continue;
      }
      if (cTag === 'P' || cTag === 'DIV') {
        flushInline();
        const pParts: string[] = [];
        for (let grand = childEl.firstChild; grand; grand = grand.nextSibling) {
          if (
            grand.nodeType === 1 &&
            !ctx.ignored.has(grand as Element) &&
            !ctx.replaced.has(grand as Element) &&
            ((grand as HTMLElement).tagName === 'UL' || (grand as HTMLElement).tagName === 'OL')
          ) {
            const pText = collapseHorizNewlinesToSpace(pParts.join('').replace(/\r\n/g, '\n')).trim();
            if (pText) leadSegments.push(pText);
            pParts.length = 0;
            const subParts: string[] = [];
            serializeListElement(grand as HTMLElement, listDepth + 1, subParts, ctx);
            const subText = subParts.join('').replace(/^\n+|\n+$/g, '');
            if (subText) nestedBlocks.push(subText);
          } else {
            serializeCleanDomText(grand, pParts, listDepth, ctx);
          }
        }
        const pText = stripHorizontalSpaceBeforeNewline(pParts.join('').replace(/\r\n/g, '\n'))
          .replace(/\n[ \t]+/g, '\n')
          .replace(/\n{2,}/g, '\n')
          .trim();
        if (pText) leadSegments.push(pText);
        continue;
      }
    }
    serializeCleanDomText(child, inlineBuf, listDepth, ctx);
  }
  flushInline();

  if (leadSegments.length === 0 && nestedBlocks.length === 0) {
    return;
  }

  if (leadSegments.length > 0) {
    const firstLine = leadSegments[0]!.replace(/\n+/g, ' ').trim();
    if (firstLine) {
      out.push(`\n${indent}${marker}${firstLine}`);
    }
    for (let k = 1; k < leadSegments.length; k += 1) {
      const extra = leadSegments[k]!.replace(/\n+/g, ' ').trim();
      if (extra) {
        out.push(`\n${indent}  ${extra}`);
      }
    }
  }
  for (const sub of nestedBlocks) {
    out.push(`\n${sub}`);
  }
}

function serializeListElement(
  listEl: HTMLElement,
  listDepth: number,
  out: string[],
  ctx: ZeroCloneDisplayContext = EMPTY_ZERO_CLONE_CTX,
): void {
  const isOrdered = listEl.tagName === 'OL';
  const parsedStart = Number.parseInt(listEl.getAttribute('start') ?? '1', 10);
  let counter = Number.isFinite(parsedStart) && parsedStart > 0 ? parsedStart : 1;

  if (listDepth === 0) out.push('\n');
  for (let child = listEl.firstElementChild; child; child = child.nextElementSibling) {
    const childEl = child as HTMLElement;
    if (ctx.ignored.has(childEl)) continue;
    if (childEl.tagName === 'LI') {
      if (isOrdered) {
        const valAttr = childEl.getAttribute('value');
        if (valAttr !== null) {
          const explicitVal = Number.parseInt(valAttr, 10);
          if (Number.isFinite(explicitVal) && explicitVal > 0) counter = explicitVal;
        }
      }
      const marker = isOrdered ? `${counter}. ` : '- ';
      serializeListItem(childEl, marker, listDepth, out, ctx);
      if (isOrdered) counter += 1;
    } else if (childEl.tagName === 'UL' || childEl.tagName === 'OL') {
      serializeListElement(childEl, listDepth + 1, out, ctx);
    } else {
      serializeCleanDomText(childEl, out, listDepth, ctx);
    }
  }
  out.push(listDepth === 0 ? '\n\n' : '\n');
}

function serializeCleanDomText(
  node: Node,
  out: string[],
  listDepth = 0,
  ctx: ZeroCloneDisplayContext = EMPTY_ZERO_CLONE_CTX,
): void {
  if (node.nodeType === 3 /* TEXT_NODE */) {
    const val = node.nodeValue ?? '';
    if (val) out.push(val);
    return;
  }
  if (node.nodeType !== 1 /* ELEMENT_NODE */) return;
  const el = node as HTMLElement;
  if (ctx.ignored.has(el)) return;
  const replacedText = ctx.replaced.get(el);
  if (replacedText !== undefined) {
    if (replacedText) out.push(replacedText);
    return;
  }
  const tag = el.tagName;

  if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'SVG' || tag === 'NOSCRIPT') {
    return;
  }
  if (tag === 'IMG') {
    if (out.length > 0 && !/\s$/.test(out[out.length - 1]!)) {
      out.push(' ');
    }
    return;
  }
  if (el.style?.display === 'none' || el.style?.visibility === 'hidden') {
    return;
  }
  if (tag === 'BR') {
    out.push('\n');
    return;
  }
  if (tag === 'BUTTON') {
    const rawBtnText = readNonChromeText(el, ctx)
      .replace(/[\u200B-\u200D\uFEFF\u00A0]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const label = `${el.getAttribute('aria-label') ?? ''} ${rawBtnText}`
      .replace(/[\u200B-\u200D\uFEFF\u00A0]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (
      !label ||
      !rawBtnText ||
      rawBtnText.length <= 1 ||
      !/[\p{L}\p{N}]/u.test(rawBtnText) ||
      CHROME_BUTTON_LABEL_RE.test(label) ||
      CHROME_BUTTON_LABEL_RE.test(rawBtnText) ||
      el.hasAttribute('aria-expanded') ||
      el.hasAttribute('aria-controls') ||
      el.hasAttribute('aria-haspopup') ||
      Boolean(
        el.closest(
          '.code-block-decoration, code-block, ms-code-block, mat-expansion-panel-header, header, footer, [class*="thought" i], [class*="thinking" i], [class*="reasoning" i], [class*="expansion" i], [class*="toolbar" i], [class*="turn-options" i]',
        ),
      )
    ) {
      return;
    }
    out.push(`\n- ${rawBtnText}\n`);
    return;
  }
  if (tag === 'CODE' && !el.closest('pre')) {
    const inline = normalizeCodeBlockText(readNonChromeText(el, ctx));
    if (
      !inline ||
      isStandaloneGcbV1Json(inline) ||
      isStandaloneGcbResultsJson(inline) ||
      isLikelyGcbProtocolJsonPrefix(inline, false)
    ) {
      return;
    }
    out.push(`\`${inline}\``);
    return;
  }
  if (tag === 'UL' || tag === 'OL') {
    serializeListElement(el, listDepth, out, ctx);
    return;
  }
  if (tag === 'LI') {
    serializeListItem(el, '- ', listDepth, out, ctx);
    out.push('\n');
    return;
  }
  if (/^H[1-6]$/.test(tag)) {
    const level = Number(tag[1]);
    const hParts: string[] = [];
    for (let child = el.firstChild; child; child = child.nextSibling) {
      serializeCleanDomText(child, hParts, listDepth, ctx);
    }
    const hText = hParts.join('').replace(/\s+/g, ' ').trim();
    if (hText) {
      out.push(`\n\n${'#'.repeat(level)} ${hText}\n\n`);
    }
    return;
  }
  if (tag === 'HR') {
    out.push('\n\n---\n\n');
    return;
  }
  if (tag === 'TABLE') {
    serializeTableElement(el, listDepth, out, ctx);
    return;
  }
  const calloutKind = detectElementCalloutKind(el, ctx);
  if (calloutKind) {
    serializeCalloutElement(el, calloutKind, listDepth, out, ctx);
    return;
  }
  if (tag === 'BLOCKQUOTE') {
    serializeBlockquoteElement(el, listDepth, out, ctx);
    return;
  }
  if (tag === 'STRONG' || tag === 'B') {
    const inner = serializeInlineChildren(el, listDepth, ctx).replace(/\s+/g, ' ').trim();
    if (inner) out.push(`**${inner}**`);
    return;
  }
  if (tag === 'EM' || tag === 'I') {
    const inner = serializeInlineChildren(el, listDepth, ctx).replace(/\s+/g, ' ').trim();
    if (inner) out.push(`*${inner}*`);
    return;
  }
  if (tag === 'DEL' || tag === 'S') {
    const inner = serializeInlineChildren(el, listDepth, ctx).replace(/\s+/g, ' ').trim();
    if (inner) out.push(`~~${inner}~~`);
    return;
  }
  if (tag === 'A') {
    const href = el.getAttribute('href') ?? '';
    const label = serializeInlineChildren(el, listDepth, ctx).replace(/\s+/g, ' ').trim();
    if (label && isSafeLinkHref(href) && !href.includes(')')) {
      out.push(`[${label}](${href.trim()})`);
    } else if (label) {
      out.push(label);
    }
    return;
  }
  if (
    (BLOCK_TAG_NAMES.has(tag) || tag.includes('-')) &&
    el.children.length >= 2 &&
    trySerializeStepperContainer(el, listDepth, out, ctx)
  ) {
    return;
  }

  const isBlock = BLOCK_TAG_NAMES.has(tag);
  if (isBlock) out.push('\n');
  let prevChildWasElement = false;
  let prevElementLastChunk = '';
  let prevElementHasSpace = false;
  for (let child = el.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 3) {
      const val = child.nodeValue ?? '';
      if (val) {
        out.push(val);
        prevChildWasElement = false;
        prevElementLastChunk = '';
        prevElementHasSpace = false;
      }
      continue;
    }
    if (child.nodeType !== 1) continue;
    const childEl = child as HTMLElement;
    if (ctx.ignored.has(childEl)) continue;
    const rep = ctx.replaced.get(childEl);
    if (rep !== undefined) {
      if (rep) {
        out.push(rep);
        prevChildWasElement = false;
        prevElementLastChunk = '';
        prevElementHasSpace = false;
      }
      continue;
    }
    const startIdx = out.length;
    serializeCleanDomText(childEl, out, listDepth, ctx);
    const bounds = inspectOutRangeBoundary(out, startIdx);
    if (!bounds.nonEmpty) continue;
    const isFmt = INLINE_FORMATTING_TAGS.has(childEl.tagName);
    if (
      prevChildWasElement &&
      !isFmt &&
      shouldInsertInlineElementSpaceByBoundary(
        prevElementLastChunk,
        prevElementHasSpace,
        bounds.firstChunk,
        childEl,
      )
    ) {
      out.splice(startIdx, 0, ' ');
    }
    prevChildWasElement = !isFmt && !BLOCK_TAG_NAMES.has(childEl.tagName);
    prevElementLastChunk = bounds.lastChunk;
    prevElementHasSpace = bounds.hasInternalSpace;
  }
  if (tag === 'P') {
    out.push('\n\n');
  } else if (isBlock) {
    out.push('\n');
  }
}

export interface AssistantDisplayExtraction {
  displayProse: string;
  streamingGcbBlock: boolean;
  streamingGcbRaw?: string;
}

export interface AssistantTextAndDisplayExtraction extends AssistantDisplayExtraction {
  text: string;
}

const BUILTIN_EXPLICIT_GCB_SELECTORS = new Set([
  'pre code.language-gcb',
  'code[data-language="gcb"]',
  'code-block[data-lang="gcb"] pre',
  'ms-code-block[data-lang="gcb"] pre',
  'pre[data-gcb-fence="true"]',
  '[data-code-block="true"][data-language="gcb"] code',
]);

function matchesBuiltinExplicitGcb(
  container: Element,
  codeEl: Element | null,
  preEl: Element | null,
): boolean {
  const tag = container.tagName;
  if (
    (tag === 'CODE-BLOCK' || tag === 'MS-CODE-BLOCK') &&
    container.getAttribute('data-lang') === 'gcb' &&
    preEl !== null
  ) {
    return true;
  }
  if (
    container.getAttribute('data-code-block') === 'true' &&
    container.getAttribute('data-language') === 'gcb' &&
    codeEl !== null
  ) {
    return true;
  }
  if (
    (tag === 'PRE' && container.getAttribute('data-gcb-fence') === 'true') ||
    (preEl !== null && preEl.getAttribute('data-gcb-fence') === 'true')
  ) {
    return true;
  }
  if (codeEl && codeEl.tagName === 'CODE') {
    if (codeEl.getAttribute('data-language') === 'gcb') return true;
    if (codeEl.classList.contains('language-gcb') && (preEl !== null || tag === 'PRE')) {
      return true;
    }
  }
  return false;
}

/**
 * Zero-clone extraction of both raw assistant text (thoughts stripped, byte-identical to
 * `extractAssistantText`) and structured display Markdown (`extractAssistantDisplay`).
 * Eliminates `cloneNode(true)` and full-subtree `querySelectorAll` overhead on giant turns.
 */
export function extractAssistantTextAndDisplay(
  el: HTMLElement,
  generating: boolean,
  explicitGcbSelectors: readonly string[],
  gcbCodeBlocks: readonly string[],
): AssistantTextAndDisplayExtraction {
  const text = extractTextSkippingThoughts(el);
  const display = extractAssistantDisplayZeroClone(
    el,
    generating,
    explicitGcbSelectors,
    gcbCodeBlocks,
  );
  return { text, ...display };
}

export function extractAssistantDisplay(
  el: HTMLElement,
  generating: boolean,
  explicitGcbSelectors: readonly string[],
  gcbCodeBlocks: readonly string[],
): AssistantDisplayExtraction {
  return extractAssistantDisplayZeroClone(el, generating, explicitGcbSelectors, gcbCodeBlocks);
}

function extractAssistantDisplayZeroClone(
  el: HTMLElement,
  generating: boolean,
  explicitGcbSelectors: readonly string[],
  gcbCodeBlocks: readonly string[],
): AssistantDisplayExtraction {
  let streamingGcbBlock = false;
  let streamingGcbRaw = '';
  const exactGcbSet = new Set(gcbCodeBlocks.map((b) => normalizeCodeBlockText(b)).filter(Boolean));
  const ctx: ZeroCloneDisplayContext = {
    ignored: new Set<Element>(),
    replaced: new Map<Element, string>(),
    calloutKinds: new Map<Element, CalloutKind>(),
  };

  const customExplicitSelectors = explicitGcbSelectors.filter(
    (sel) => !BUILTIN_EXPLICIT_GCB_SELECTORS.has(sel),
  );
  const activeCustomExplicitSelectors = customExplicitSelectors.filter((sel) => {
    try {
      return Boolean(el.querySelector(sel));
    } catch {
      return false;
    }
  });

  const codeContainers: HTMLElement[] = [];
  const bareCodeCandidates: HTMLElement[] = [];

  // Single-pass pruned DFS over live `el` (zero DOM cloning, zero mutations).
  // Identifies thoughts, chrome, callout icon hints, expansion panels, structured code containers,
  // and bare code blocks while skipping code-block subtrees completely.
  const stack: Array<{ node: Element; inBlockquote: boolean; inButton: boolean }> = [];
  for (let c = el.lastElementChild; c; c = c.previousElementSibling) {
    stack.push({ node: c, inBlockquote: false, inButton: false });
  }
  while (stack.length > 0) {
    const frame = stack.pop()!;
    const cur = frame.node;
    const tag = cur.tagName;

    // 1. Thoughts containers: ignore entire subtree
    if (isThoughtsElement(cur)) {
      ctx.ignored.add(cur);
      continue;
    }

    // 2. Callout icon hints MUST be recorded BEFORE chrome icons (`mat-icon`, etc.) are stripped
    if (!frame.inButton && !CALLOUT_ICON_SKIP_SUBTREE_TAGS.has(tag)) {
      recordCalloutIconHint(cur, el, ctx.calloutKinds);
    }

    // 3. Non-thoughts assistant chrome & `.hidden-el`
    if (isAssistantChromeNonThoughtsElement(cur) || cur.classList.contains('hidden-el')) {
      if (
        !cur.classList.contains('hidden-el') &&
        isInlineIconOrSpinnerElement(cur) &&
        cur.previousSibling &&
        cur.nextSibling
      ) {
        ctx.replaced.set(cur, ' ');
      } else {
        ctx.ignored.add(cur);
      }
      continue;
    }

    if (tag === 'SVG' || tag === 'STYLE' || tag === 'SCRIPT' || tag === 'NOSCRIPT') {
      continue;
    }

    // 4. Structured code-block containers (outside blockquotes): collect & skip subtree
    if (
      !frame.inBlockquote &&
      (tag === 'CODE-BLOCK' || tag === 'MS-CODE-BLOCK' || cur.getAttribute('data-code-block') === 'true')
    ) {
      codeContainers.push(cur as HTMLElement);
      continue;
    }

    // 5. Bare `<pre>`, CodeMirror/ARIA code blocks, or standalone `<code>` (outside blockquotes)
    if (
      !frame.inBlockquote &&
      (tag === 'PRE' ||
        tag === 'CODE' ||
        cur.classList.contains('cm-editor') ||
        cur.classList.contains('cm-content') ||
        cur.getAttribute('role') === 'code')
    ) {
      bareCodeCandidates.push(cur as HTMLElement);
      continue;
    }

    // 6. Expansion / thought / generating-code placeholder panels (outside blockquotes)
    if (!frame.inBlockquote) {
      const rawCls = (cur as HTMLElement).className;
      const cls = typeof rawCls === 'string' ? rawCls : '';
      const dataTestId = cur.getAttribute('data-test-id') ?? '';
      const isExpansionCandidate =
        tag === 'MAT-EXPANSION-PANEL' ||
        tag === 'DETAILS' ||
        (cls.length >= 15 &&
          (cls.includes('expansion-panel') || /generating-code|code-generating/i.test(cls))) ||
        (dataTestId.length >= 15 && /generating-code/i.test(dataTestId));
      if (isExpansionCandidate) {
        const headerEl =
          (cur.getElementsByTagName('mat-expansion-panel-header')[0] as HTMLElement | undefined) ??
          (cur.getElementsByTagName('summary')[0] as HTMLElement | undefined) ??
          cur.querySelector<HTMLElement>('[class*="header"]');
        const headerText = normalizeCodeBlockText(headerEl ? readNonChromeText(headerEl, ctx) : '');
        const hasCodeBlock =
          cur.getElementsByTagName('code-block').length > 0 ||
          cur.getElementsByTagName('ms-code-block').length > 0;
        const isThoughtPanel =
          /^(?:thought|thoughts|thinking|reasoning|show\s+think(?:ing)?|hide\s+think(?:ing)?|show\s+thoughts?|hide\s+thoughts?|思考|思考过程)\b/i.test(
            headerText,
          ) ||
          (/(?:thought|thinking|reasoning)/i.test(cls) && !hasCodeBlock);
        if (isThoughtPanel) {
          ctx.ignored.add(cur);
          continue;
        }
        const hasPreOrCode =
          cur.getElementsByTagName('pre').length > 0 ||
          cur.getElementsByTagName('code').length > 0;
        if (!hasPreOrCode) {
          const panelText = normalizeCodeBlockText(readNonChromeText(cur, ctx));
          if (
            /^(?:generating\s+code|生成代码中|正在生成代码)(?:\s+(?:show|hide)\s+code)?(?:\s*[.…]+)?$/i.test(
              panelText,
            )
          ) {
            if (generating) streamingGcbBlock = true;
            ctx.ignored.add(cur);
            continue;
          }
        }
      }
    }

    const nextInBlockquote = frame.inBlockquote || tag === 'BLOCKQUOTE';
    const nextInButton = frame.inButton || tag === 'BUTTON';
    for (let c = cur.lastElementChild; c; c = c.previousElementSibling) {
      stack.push({ node: c, inBlockquote: nextInBlockquote, inButton: nextInButton });
    }
  }

  // Process structured code-block containers in document order
  for (let i = 0; i < codeContainers.length; i += 1) {
    const box = codeContainers[i]!;
    const codeTagEl = (box.getElementsByTagName('code')[0] as HTMLElement | undefined) ?? null;
    const preTagEl = (box.getElementsByTagName('pre')[0] as HTMLElement | undefined) ?? null;
    const codeEl =
      codeTagEl ??
      preTagEl ??
      box.querySelector<HTMLElement>('[data-code-block-source="true"] code, .cm-content');
    const rawCodeText = codeEl?.textContent ?? '';
    const isLastBox = i === codeContainers.length - 1;

    // Ultra-fast path for empty non-streaming `<code-block>` (e.g. 1500+ empty blocks in glitched Gemini threads)
    if (rawCodeText.length === 0 && !generating) {
      const isExplicitEmpty =
        matchesBuiltinExplicitGcb(box, codeTagEl, preTagEl) ||
        (activeCustomExplicitSelectors.length > 0 &&
          activeCustomExplicitSelectors.some(
            (sel) => box.matches(sel) || Boolean(box.querySelector(sel)),
          ));
      if (isExplicitEmpty) {
        streamingGcbBlock = true;
      }
      ctx.ignored.add(box);
      continue;
    }

    const codeText = normalizeCodeBlockText(rawCodeText);
    const attrLang = (
      box.getAttribute('data-language') ??
      codeEl?.getAttribute('data-language') ??
      ''
    )
      .trim()
      .toLowerCase();
    let headerLabel = attrLang;
    if (!headerLabel) {
      const deco = box.getElementsByClassName('code-block-decoration')[0];
      const headerNode =
        deco?.getElementsByTagName('span')[0] ??
        deco ??
        box.getElementsByClassName('language-label')[0] ??
        box.getElementsByTagName('header')[0] ??
        box.querySelector<HTMLElement>('[class*="header"]');
      headerLabel = normalizeCodeBlockText(
        headerNode ? readNonChromeText(headerNode, ctx) : '',
      )
        .toLowerCase()
        .trim();
    }
    const isExplicitGcb =
      matchesBuiltinExplicitGcb(box, codeTagEl, preTagEl) ||
      (activeCustomExplicitSelectors.length > 0 &&
        activeCustomExplicitSelectors.some(
          (sel) => box.matches(sel) || Boolean(box.querySelector(sel)),
        ));
    const isGeneratingCodeHeader =
      headerLabel.includes('generating code') ||
      headerLabel.includes('show code') ||
      headerLabel.includes('生成代码中');
    const isGenericLabel =
      !headerLabel ||
      headerLabel === 'code snippet' ||
      headerLabel === '代码片段' ||
      headerLabel === 'gcb' ||
      headerLabel === 'code gcb' ||
      headerLabel === 'json' ||
      isGeneratingCodeHeader;

    const isCompleteResults = isStandaloneGcbResultsJson(codeText);
    const isPartialResults = !isCompleteResults && isLikelyGcbResultsJsonPrefix(codeText);
    if (isCompleteResults || isPartialResults) {
      if (generating && isPartialResults) {
        if (!streamingGcbRaw && codeText) streamingGcbRaw = codeText;
        streamingGcbBlock = true;
      }
      ctx.ignored.add(box);
      continue;
    }

    const isCompleteGcb = exactGcbSet.has(codeText) || isStandaloneGcbV1Json(codeText);
    const isPartialGcb =
      isExplicitGcb ||
      isLikelyGcbProtocolJsonPrefix(codeText, (generating || isGeneratingCodeHeader) && isGenericLabel) ||
      ((generating || isGeneratingCodeHeader) &&
        isLastBox &&
        isGenericLabel &&
        (codeText === '' || codeText === '{'));

    if (isCompleteGcb || isPartialGcb) {
      if (codeText) streamingGcbRaw = codeText;
      if (generating || !isCompleteGcb) {
        streamingGcbBlock = true;
      }
      ctx.ignored.add(box);
      continue;
    }

    if (!codeText) {
      ctx.ignored.add(box);
      continue;
    }

    // Normal non-GCB code block: emit clean markdown fence without mutating DOM
    const langTag =
      headerLabel &&
      headerLabel !== 'code snippet' &&
      headerLabel !== '代码片段' &&
      !isGeneratingCodeHeader
        ? headerLabel.replace(/[^a-z0-9_+-]/gi, '')
        : '';
    ctx.replaced.set(box, `\n\n\`\`\`${langTag}\n${codeText}\n\`\`\`\n\n`);
  }

  // Process bare `<pre>` and CodeMirror/ARIA code blocks not wrapped in `<code-block>`
  const readCodeElementText = (node: HTMLElement): string => {
    const cmLines = node.getElementsByClassName('cm-line');
    if (cmLines.length > 0) {
      const lines: string[] = [];
      for (let i = 0; i < cmLines.length; i += 1) {
        lines.push(cmLines[i]!.textContent ?? '');
      }
      return lines.join('\n');
    }
    return node.textContent ?? '';
  };
  const stripLeadingCodeHeaderNoise = (raw: string): string => {
    const lines = raw.replace(/\r\n/g, '\n').split('\n');
    while (
      lines.length > 1 &&
      /^(?:<\/>\s*)?(?:(?:gcb|json|plaintext|text)(?:\s*(?:copy(?:\s+code)?|复制(?:代码)?))?|(?:copy(?:\s+code)?|复制(?:代码)?))$/i.test(
        (lines[0] ?? '').trim(),
      )
    ) {
      lines.shift();
    }
    return normalizeCodeBlockText(
      lines
        .join('\n')
        .replace(/^(?:<\/>\s*)?(?:gcb|json|plaintext|text)\s*(?:copy(?:\s+code)?|复制(?:代码)?)?\s*(?=\{)/i, '')
        .replace(/^(?:copy(?:\s+code)?|复制(?:代码)?)\s*(?=\{)/i, ''),
    );
  };

  for (let i = 0; i < bareCodeCandidates.length; i += 1) {
    const pre = bareCodeCandidates[i]!;
    if (ctx.ignored.has(pre)) continue;
    const isBareCodeTag =
      pre.tagName === 'CODE' &&
      !pre.classList.contains('cm-editor') &&
      !pre.classList.contains('cm-content') &&
      pre.getAttribute('role') !== 'code';
    const innerCodeEl = isBareCodeTag
      ? pre
      : ((pre.getElementsByClassName('cm-content')[0] as HTMLElement | undefined) ??
        (pre.getElementsByTagName('code')[0] as HTMLElement | undefined) ??
        pre);
    const preTagEl = pre.tagName === 'PRE' ? pre : null;
    const codeText = stripLeadingCodeHeaderNoise(readCodeElementText(innerCodeEl));
    const isExplicitGcb =
      matchesBuiltinExplicitGcb(pre, innerCodeEl, preTagEl) ||
      (activeCustomExplicitSelectors.length > 0 &&
        activeCustomExplicitSelectors.some(
          (sel) => pre.matches(sel) || Boolean(pre.querySelector(sel)),
        ));
    const isCompleteResults = isStandaloneGcbResultsJson(codeText);
    const isPartialResults = !isCompleteResults && isLikelyGcbResultsJsonPrefix(codeText);
    if (isCompleteResults || isPartialResults) {
      if (generating && isPartialResults) {
        if (!streamingGcbRaw && codeText) streamingGcbRaw = codeText;
        streamingGcbBlock = true;
      }
      ctx.ignored.add(pre);
      continue;
    }

    const isCompleteGcb = exactGcbSet.has(codeText) || isStandaloneGcbV1Json(codeText);
    const isPartialGcb = isExplicitGcb || isLikelyGcbProtocolJsonPrefix(codeText, generating);

    if (isCompleteGcb || isPartialGcb) {
      if (codeText) streamingGcbRaw = codeText;
      if (generating || !isCompleteGcb) {
        streamingGcbBlock = true;
      }
      ctx.ignored.add(pre);
      // Also strip enclosing code-block chrome wrapper (e.g. ChatGPT 2026's `</> gcb` header + icon buttons)
      let wrapper: HTMLElement | null = pre.parentElement;
      for (let depth = 0; depth < 2 && wrapper && wrapper !== el; depth += 1) {
        const nextParent = wrapper.parentElement;
        const residualParts: string[] = [];
        for (let n = wrapper.firstChild; n; n = n.nextSibling) {
          if (n.nodeType === 1) {
            const childElem = n as Element;
            if (ctx.ignored.has(childElem) || childElem.tagName === 'BUTTON') continue;
            residualParts.push(readNonChromeText(childElem, ctx));
          } else if (n.nodeType === 3) {
            residualParts.push(n.nodeValue ?? '');
          }
        }
        const residual = residualParts
          .join(' ')
          .replace(/[\u200B-\u200D\uFEFF\u00A0\s]+/g, ' ')
          .trim();
        if (
          !residual ||
          /^(?:<\/>\s*)?(?:gcb|json|plaintext|text|code\s+snippet|代码片段)(?:\s*(?:copy(?:\s+code)?|复制(?:代码)?))?$/i.test(
            residual,
          )
        ) {
          ctx.ignored.add(wrapper);
          wrapper = nextParent;
        } else {
          break;
        }
      }
    } else if (!isBareCodeTag && codeText) {
      const langCls = innerCodeEl.className.match(/language-([a-z0-9_+-]+)/i)?.[1] ?? '';
      ctx.replaced.set(pre, `\n\n\`\`\`${langCls}\n${codeText}\n\`\`\`\n\n`);
    } else if (!isBareCodeTag && !codeText) {
      ctx.ignored.add(pre);
    }
  }

  const parts: string[] = [];
  serializeCleanDomText(el, parts, 0, ctx);
  const normalizedParts = normalizeSerializedMarkdown(parts.join(''));
  if (
    generating &&
    /(?:^|\n)\s*(?:generating\s+code\.{0,3}|生成代码中\.{0,3}|正在生成代码\.{0,3})\s*(?:\n|$)/i.test(
      normalizedParts,
    )
  ) {
    streamingGcbBlock = true;
  }
  const rawSerialized = stripTurnMetadataTimestampLines(normalizedParts);

  const textFiltered = filterStreamingGcbFence(rawSerialized);
  const cleanedRaw =
    gcbCodeBlocks.length > 0
      ? stripRenderedGcbBlocks(textFiltered.visibleProse, gcbCodeBlocks, { alreadyFiltered: true })
      : textFiltered.visibleProse;
  const cleaned = stripTurnMetadataTimestampLines(cleanedRaw);

  if (textFiltered.inGcbFence) {
    streamingGcbBlock = true;
  }
  if (!streamingGcbRaw && textFiltered.rawGcbFragment) {
    streamingGcbRaw = textFiltered.rawGcbFragment;
  }

  return {
    displayProse: cleaned,
    streamingGcbBlock,
    streamingGcbRaw: streamingGcbRaw || undefined,
  };
}

export function normalizeCodeBlockText(raw: string): string {
  return raw.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ').trim();
}

export function isStandaloneGcbV1Json(raw: string): boolean {
  const normalized = normalizeCodeBlockText(raw);
  if (!normalized.startsWith('{') || !normalized.endsWith('}')) {
    return false;
  }
  const head = normalized.slice(0, 240);
  if (!/"v"\s*:\s*1\b/.test(head) || !/"type"\s*:\s*"(?:calls|ask|done)"/.test(head)) {
    return false;
  }
  try {
    const parsed = JSON.parse(normalized) as Record<string, unknown>;
    return Boolean(
      parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        parsed.v === 1 &&
        (parsed.type === 'calls' || parsed.type === 'ask' || parsed.type === 'done'),
    );
  } catch {
    return false;
  }
}

export function isStandaloneGcbResultsJson(raw: string): boolean {
  const normalized = normalizeCodeBlockText(raw);
  if (!normalized.startsWith('{') || !normalized.endsWith('}')) {
    return false;
  }
  const head = normalized.slice(0, 240);
  if (!/"v"\s*:\s*1\b/.test(head) || !/"type"\s*:\s*"results"/.test(head)) {
    return false;
  }
  try {
    const parsed = JSON.parse(normalized) as Record<string, unknown>;
    return Boolean(
      parsed &&
        typeof parsed === 'object' &&
        !Array.isArray(parsed) &&
        parsed.v === 1 &&
        parsed.type === 'results',
    );
  } catch {
    return false;
  }
}

export function extractAssistantText(el: HTMLElement): string {
  return extractTextSkippingThoughts(el);
}

const USER_CHROME_TAG_SET = new Set([
  'MAT-ICON',
  'MESSAGE-ACTIONS',
  'MS-TURN-HEADER',
  'MS-TURN-FOOTER',
  'MS-CHAT-TURN-OPTIONS',
  'MS-AUTHOR-LABEL',
]);

const USER_CHROME_CLASS_SET = new Set([
  'cdk-visually-hidden',
  'sr-only',
  'visually-hidden',
  'query-actions',
  'action-buttons',
  'turn-header',
  'turn-footer',
  'turn-timestamp',
  'author-label',
  'role-label',
]);

function isUserChromeElement(el: Element): boolean {
  if (USER_CHROME_TAG_SET.has(el.tagName)) return true;
  if (
    el.hasAttribute('hidden') ||
    el.getAttribute('aria-hidden') === 'true' ||
    el.getAttribute('data-gcb-compactor-pill') === 'true'
  ) {
    return true;
  }
  const clsList = el.classList;
  for (let i = 0; i < clsList.length; i += 1) {
    const token = clsList[i]!;
    if (USER_CHROME_CLASS_SET.has(token) || token.includes('screen-reader')) {
      return true;
    }
  }
  return false;
}

export function extractUserText(el: HTMLElement): string {
  const out: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const v = node.nodeValue;
      if (v) out.push(v);
      return;
    }
    if (node.nodeType !== 1) return;
    const elem = node as Element;
    if (isUserChromeElement(elem)) return;
    for (let c = elem.firstChild; c; c = c.nextSibling) {
      walk(c);
    }
  };
  walk(el);
  return out.join('').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
}

const USER_CHROME_BUTTON_RE =
  /^(?:copy|edit|expand|collapse|show more|show less|more|复制|编辑|展开|收起|显示更多|显示更少|更多)$/i;

function serializeUserBlockText(node: Node, out: string[], isRoot = false): void {
  if (node.nodeType === 3) {
    const v = node.nodeValue ?? '';
    if (v) out.push(v);
    return;
  }
  if (node.nodeType !== 1) return;
  const el = node as HTMLElement;
  if (!isRoot && isUserChromeElement(el)) return;
  const tag = el.tagName;
  if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'SVG' || tag === 'NOSCRIPT') return;
  if (tag === 'BR') {
    out.push('\n');
    return;
  }
  if (tag === 'BUTTON') {
    const label = `${el.getAttribute('aria-label') ?? ''} ${extractUserText(el)}`.trim();
    if (!label || USER_CHROME_BUTTON_RE.test(label)) return;
  }
  const isBlock = BLOCK_TAG_NAMES.has(tag);
  if (isBlock) out.push('\n');
  for (let child = el.firstChild; child; child = child.nextSibling) {
    serializeUserBlockText(child, out, false);
  }
  if (isBlock) out.push('\n');
}

export function extractUserTurnBlockText(el: HTMLElement): string {
  const out: string[] = [];
  serializeUserBlockText(el, out, true);
  const normalized = stripHorizontalSpaceBeforeNewline(
    out
      .join('')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/\u00A0/g, ' ')
      .replace(/\r\n/g, '\n'),
  )
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return stripTurnMetadataTimestampLines(normalized);
}

/**
 * Measures raw character length of reasoning/thought containers inside an assistant turn.
 * Used strictly as a monotonic progress signal for the stream idle watchdog so deep-reasoning
 * turns (e.g. Neon High / Deep Think) do not time out while thought tokens are actively streaming.
 */
export function measureAssistantThoughtsLength(el: HTMLElement | null): number {
  if (!el) return 0;
  const nodes = findTopLevelThoughtsContainers(el);
  if (nodes.length === 0) return 0;
  let total = 0;
  for (let i = 0; i < nodes.length; i += 1) {
    total += (nodes[i]!.textContent ?? '').replace(/[\u200B-\u200D\uFEFF\s]+/g, '').length;
  }
  return total;
}

const THOUGHT_STATUS_HEADER_SELECTOR = [
  '[data-test-id="thoughts-header-button"]',
  '[data-test-id="thoughts-header-button-content"]',
  '[data-test-id*="thought-header" i]',
  '[data-test-id*="thought-summary" i]',
  '[data-test-id*="thinking-header" i]',
  '[data-test-id*="thinking-summary" i]',
  '[data-test-id*="thinking-status" i]',
  '[data-test-id*="thinking-title" i]',
  '[data-test-id*="processing" i]',
  '.thoughts-header-button-content',
  '.thoughts-header-button',
  '.thoughts-header',
  '.thought-header',
  '.thought-summary',
  '.thinking-header',
  '.thinking-summary',
  '.thinking-status',
  '.thinking-title',
  '.thinking-indicator',
  '.processing-state',
  '[class*="thought-header" i]',
  '[class*="thought-summary" i]',
  '[class*="thinking-header" i]',
  '[class*="thinking-summary" i]',
  '[class*="thinking-status" i]',
  '[class*="thinking-title" i]',
  '[class*="processing-state" i]',
  '[class*="reasoning-header" i]',
  '[class*="reasoning-summary" i]',
  'thought-header',
  'thought-summary',
  'thinking-status',
  'thinking-indicator',
  'processing-state',
  'response-processing-state',
  'tool-call-step',
  'mcp-tool-call',
  'extension-processing',
  'model-thoughts button',
  'thoughts-container button',
  'thinking-process button',
  'ms-thought-chunk button',
  'ms-thought-summary button',
  'ms-thinking-block button',
  'ms-thought-panel button',
  '[class*="thought" i] button[aria-expanded]',
  '[class*="thinking" i] button[aria-expanded]',
  '[class*="thought" i] mat-expansion-panel-header',
  '[class*="thinking" i] mat-expansion-panel-header',
  'model-thoughts mat-expansion-panel-header',
  'ms-thought-chunk mat-expansion-panel-header',
  '[role="status"]',
  '[aria-live="polite"]',
].join(', ');

const THOUGHT_STATUS_NOISE_SELECTOR = [
  'style',
  'script',
  'svg',
  'noscript',
  'mat-icon',
  '.material-icons',
  '.material-symbols-outlined',
  '.google-symbols',
  '.cdk-visually-hidden',
  '.sr-only',
  '.visually-hidden',
  '[class*="screen-reader"]',
  '.thought-duration',
  '.generation-time',
  '.turn-timestamp',
  'mat-progress-spinner',
  'mat-spinner',
].join(', ');

const THOUGHT_STATUS_NON_CONTENT_CHROME_SELECTOR = [
  'message-actions',
  'response-actions',
  '.response-footer',
  '.actions-container-v2',
  '.buttons-container',
  'ms-turn-footer',
  'ms-chat-turn-options',
  '.turn-footer',
  'tts-control',
  'action-confirmation-card',
  'tool-confirmation-card',
  '[data-test-id*="confirmation-card"]',
  '[role="alert"]',
  '.error-banner',
  'ms-error-message',
  '.hallucination-disclaimer',
  '[class*="disclaimer" i]',
].join(', ');

const GENERIC_THOUGHT_STATUS_RE =
  /^(?:(?:show|hide|view|expand|collapse)\s+(?:thinking|thoughts?|reasoning|code|more|less)|model\s+thoughts?|thoughts?|thinking(?:\s+process)?|deep\s+think(?:ing)?|reasoning|(?:thought|thinking)\s+for\s+(?:(?:a\s+)?(?:few|less\s+than\s+a)\s+(?:seconds?|minutes?)|(?:\d+(?:\.\d+)?\s*(?:h|hr|hrs|hours?|m|min|mins|minutes?|s|sec|secs|seconds?)\s*)+)|answer\s+now|skip\s+thinking|generating\s+code(?:\s+(?:show|hide)\s+code)?|copy(?:\s+code)?|download|stop(?:\s+(?:generating|response|audio))?|cancel|loading|listen|read\s+aloud|good\s+response|bad\s+response|share|more|redo|retry|rerun|re-run|regenerate|edit|modify|model|gemini|assistant|code\s+snippet|json|gcb|gemini\s+(?:is\s+ai\s+and\s+)?can\s+make\s+mistakes|(?:显示|隐藏|查看|展开|收起)(?:思考|思考过程|代码)|思考|思考中|正在思考|思考过程|深度思考|(?:已)?思考了?\s*[\d.\s分秒小时]+|立即回答|直接回答|跳过思考|停止(?:生成|回应|回答)?|取消|加载中|生成代码中|正在生成代码|复制(?:代码)?|代码片段|更多|分享|重新生成|编辑|gemini\s*可能会出错)[.…:：!?！？\s]*$/i;

const ICON_LIGATURE_TOKEN_RE =
  /^(?:expand_more|expand_less|keyboard_arrow_down|keyboard_arrow_up|chevron_right|chevron_left|auto_awesome|spark|sparkles|progress_activity|more_horiz|more_vert|pending|psychology|lightbulb|content_copy|thumb_up|thumb_down|close|check|done|refresh|replay|stop|play_arrow|volume_up|share|edit|delete|info|warning|error|arrow_drop_down|arrow_drop_up)$/i;

const THOUGHT_LINE_BREAK_TAGS = new Set([
  ...BLOCK_TAG_NAMES,
  'BUTTON',
  'SUMMARY',
  'MAT-EXPANSION-PANEL-HEADER',
  'MAT-PANEL-TITLE',
  'MAT-PANEL-DESCRIPTION',
]);

export function cleanThinkingStatusCandidate(raw: string): string | null {
  if (!raw) return null;
  let cleaned = raw
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/^[\s•·.…\-–—*⚡✨💭🧠]+/, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;

  // Strip trailing timestamp or elapsed duration glued onto thought headers (e.g. "... 13.6s", "... 8:00 AM25.9s")
  // Evaluated strictly on a short tail slice (<= 48 chars) to prevent O(N^2) backtracking on long inputs.
  if (cleaned.length <= 48) {
    cleaned = cleaned
      .replace(
        /(?:\s*[·•|-]\s*|\s+)(?:\d{1,2}:\d{2}\s*(?:AM|PM)|(?:上午|下午)?\s*\d{1,2}:\d{2})(?:\s*(?:·|•|-)?\s*(?:\d+h\s*)?(?:\d+m\s*)?\d+(?:\.\d+)?s)?$/i,
        '',
      )
      .replace(/(?:\s*[·•|-]\s*|\s+)(?:\d+h\s*)?(?:\d+m\s*)?\d+(?:\.\d+)?s$/i, '');
  } else {
    const tailOffset = cleaned.length - 48;
    const strippedTail = cleaned
      .slice(tailOffset)
      .replace(
        /(?:\s*[·•|-]\s*|\s+)(?:\d{1,2}:\d{2}\s*(?:AM|PM)|(?:上午|下午)?\s*\d{1,2}:\d{2})(?:\s*(?:·|•|-)?\s*(?:\d+h\s*)?(?:\d+m\s*)?\d+(?:\.\d+)?s)?$/i,
        '',
      )
      .replace(/(?:\s*[·•|-]\s*|\s+)(?:\d+h\s*)?(?:\d+m\s*)?\d+(?:\.\d+)?s$/i, '');
    cleaned = `${cleaned.slice(0, tailOffset)}${strippedTail}`;
  }
  cleaned = cleaned.replace(/^[\s•·.…\-–—*⚡✨💭🧠]+/, '').trim();
  cleaned = collapseRepeatedStatusText(cleaned);
  cleaned = cleaned.replace(/\b(Connecting|Connected)\s+to(?=[A-Z\u4e00-\u9fff])/g, '$1 to ');
  if (!cleaned) return null;

  // Must contain at least 2 alphanumeric or CJK characters
  const meaningfulChars = cleaned.replace(/[^\p{L}\p{N}]/gu, '');
  if (meaningfulChars.length < 2) return null;

  if (
    isTurnChromeMetadataLine(cleaned) ||
    GENERIC_THOUGHT_STATUS_RE.test(cleaned) ||
    ICON_LIGATURE_TOKEN_RE.test(cleaned)
  ) {
    return null;
  }

  // Never surface raw JSON / GCB protocol snippets or fenced code as thinking status
  if (
    /^(?:```|\{|\[)/.test(cleaned) ||
    /"v"\s*:\s*1\b/.test(cleaned) ||
    /"type"\s*:\s*"(?:calls|ask|done|results)"/i.test(cleaned)
  ) {
    return null;
  }

  if (cleaned.length > 180) {
    cleaned = `${cleaned.slice(0, 179).trimEnd()}…`;
  }
  return cleaned;
}

const THOUGHT_STATUS_NOISE_TAGS = new Set([
  'STYLE',
  'SCRIPT',
  'SVG',
  'NOSCRIPT',
  'MAT-ICON',
  'MAT-PROGRESS-SPINNER',
  'MAT-SPINNER',
]);

const THOUGHT_STATUS_NOISE_CLASSES = new Set([
  'material-icons',
  'material-symbols-outlined',
  'google-symbols',
  'cdk-visually-hidden',
  'sr-only',
  'visually-hidden',
  'thought-duration',
  'generation-time',
  'turn-timestamp',
]);

const THOUGHT_STATUS_NON_CONTENT_TAGS = new Set([
  'MESSAGE-ACTIONS',
  'RESPONSE-ACTIONS',
  'MS-TURN-FOOTER',
  'MS-CHAT-TURN-OPTIONS',
  'TTS-CONTROL',
  'ACTION-CONFIRMATION-CARD',
  'TOOL-CONFIRMATION-CARD',
  'MS-ERROR-MESSAGE',
]);

const THOUGHT_STATUS_NON_CONTENT_CLASSES = new Set([
  'response-footer',
  'actions-container-v2',
  'buttons-container',
  'turn-footer',
  'error-banner',
  'hallucination-disclaimer',
]);

function isThoughtStatusNoiseElement(el: Element): boolean {
  if (THOUGHT_STATUS_NOISE_TAGS.has(el.tagName)) return true;
  const clsList = el.classList;
  for (let i = 0; i < clsList.length; i += 1) {
    const t = clsList[i]!;
    if (THOUGHT_STATUS_NOISE_CLASSES.has(t) || t.includes('screen-reader')) return true;
  }
  return false;
}

function isThoughtStatusNonContentChrome(el: Element): boolean {
  if (THOUGHT_STATUS_NON_CONTENT_TAGS.has(el.tagName)) return true;
  if (el.getAttribute('role') === 'alert') return true;
  const testId = el.getAttribute('data-test-id') ?? '';
  if (testId && testId.includes('confirmation-card')) return true;
  const clsList = el.classList;
  for (let i = 0; i < clsList.length; i += 1) {
    const t = clsList[i]!;
    if (THOUGHT_STATUS_NON_CONTENT_CLASSES.has(t)) return true;
  }
  const rawCls = (el as HTMLElement).className;
  if (typeof rawCls === 'string' && rawCls.length >= 10 && /disclaimer/i.test(rawCls)) return true;
  return false;
}

function collectCleanTextLinesFromNode(
  el: HTMLElement,
  opts: {
    stripHidden: boolean;
    stripAriaHidden?: boolean;
    stripCode: boolean;
    stripChromeContainers: boolean;
  },
): string[] {
  const out: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const val = node.nodeValue ?? '';
      if (val) out.push(val);
      return;
    }
    if (node.nodeType !== 1) return;
    const h = node as HTMLElement;
    const tag = h.tagName;
    if (isThoughtStatusNoiseElement(h)) {
      if (isInlineIconOrSpinnerElement(h)) {
        out.push(' ');
      }
      return;
    }
    if (opts.stripHidden) {
      if (h.hasAttribute('hidden')) return;
      if (opts.stripAriaHidden !== false && h.getAttribute('aria-hidden') === 'true') return;
      if (h.style?.display === 'none' || h.style?.visibility === 'hidden') return;
    }
    if (
      opts.stripCode &&
      (tag === 'PRE' || tag === 'CODE' || tag === 'CODE-BLOCK' || tag === 'MS-CODE-BLOCK' || tag === 'BLOCKQUOTE')
    ) {
      return;
    }
    if (opts.stripChromeContainers && isThoughtStatusNonContentChrome(h)) {
      return;
    }
    if (tag === 'IMG') {
      out.push(' ');
      return;
    }
    if (tag === 'BR') {
      out.push('\n');
      return;
    }
    const isBreak = THOUGHT_LINE_BREAK_TAGS.has(tag);
    if (isBreak) out.push('\n');
    let prevChildWasElement = false;
    let prevElementLastChunk = '';
    let prevElementHasSpace = false;
    for (let child = h.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === 3) {
        const val = child.nodeValue ?? '';
        if (val) {
          out.push(val);
          prevChildWasElement = false;
          prevElementLastChunk = '';
          prevElementHasSpace = false;
        }
        continue;
      }
      if (child.nodeType !== 1) continue;
      const childEl = child as HTMLElement;
      const startIdx = out.length;
      walk(childEl);
      const bounds = inspectOutRangeBoundary(out, startIdx);
      if (!bounds.nonEmpty) continue;
      const isFmt = INLINE_FORMATTING_TAGS.has(childEl.tagName);
      if (
        prevChildWasElement &&
        !isFmt &&
        shouldInsertInlineElementSpaceByBoundary(
          prevElementLastChunk,
          prevElementHasSpace,
          bounds.firstChunk,
          childEl,
        )
      ) {
        out.splice(startIdx, 0, ' ');
      }
      prevChildWasElement = !isFmt && !THOUGHT_LINE_BREAK_TAGS.has(childEl.tagName);
      prevElementLastChunk = bounds.lastChunk;
      prevElementHasSpace = bounds.hasInternalSpace;
    }
    if (isBreak) out.push('\n');
  };
  walk(el);

  const lines: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of out.join('').split('\n')) {
    const candidate = cleanThinkingStatusCandidate(rawLine);
    if (candidate && !seen.has(candidate)) {
      seen.add(candidate);
      lines.push(candidate);
    }
  }
  return lines;
}

function isStandaloneThoughtHeading(el: HTMLElement, container: HTMLElement): boolean {
  const tag = el.tagName;
  if (/^H[1-6]$/.test(tag)) return true;
  if (tag !== 'STRONG' && tag !== 'B') return false;
  const ownNorm = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (!ownNorm || ownNorm.length > 140) return false;
  const blockParent = el.closest<HTMLElement>('p, div, li, section, article, header');
  if (!blockParent || !container.contains(blockParent)) return true;
  const parentNorm = (blockParent.textContent ?? '').replace(/\s+/g, ' ').trim();
  if (parentNorm === ownNorm) return true;
  // Also accept `<p><strong>Step title</strong><br>details...</p>`
  if (blockParent.firstElementChild === el) {
    const nextSib = el.nextSibling;
    if (
      nextSib &&
      nextSib.nodeType === 1 &&
      (nextSib as HTMLElement).tagName === 'BR'
    ) {
      return true;
    }
  }
  return false;
}

function extractThinkingStatusFromThoughtContainer(container: HTMLElement, root: HTMLElement): string | null {
  // 1. Prefer the latest standalone step heading inside the thought stream (e.g. `**Fixing image paste focus stealing**`)
  const headingEls = Array.from(
    container.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6, strong, b'),
  );
  let latestHeading: string | null = null;
  for (const h of headingEls) {
    if (
      h.closest('pre, code, code-block, ms-code-block, blockquote, button') ||
      isScreenReaderHiddenWithinTurn(h, root)
    ) {
      continue;
    }
    if (!isStandaloneThoughtHeading(h, container)) continue;
    const cleaned = cleanThinkingStatusCandidate(h.textContent ?? '');
    if (cleaned) {
      latestHeading = cleaned;
    }
  }
  if (latestHeading) {
    return latestHeading;
  }

  // 2. Fallback: extract clean lines from thought container (supporting unrendered `**Heading**` markdown too)
  const clone = container.cloneNode(true) as HTMLElement;
  for (const noise of Array.from(clone.querySelectorAll(THOUGHT_STATUS_NOISE_SELECTOR))) {
    noise.remove();
  }
  for (const code of Array.from(clone.querySelectorAll('pre, code, code-block, ms-code-block, blockquote'))) {
    code.remove();
  }
  const rawText = (clone.textContent ?? '').replace(/\r\n/g, '\n');
  let latestMdHeading: string | null = null;
  for (const rawLine of rawText.split('\n')) {
    const m = rawLine.trim().match(/^\*\*(.+?)\*\*$/);
    if (m?.[1]) {
      const cleaned = cleanThinkingStatusCandidate(m[1]);
      if (cleaned) latestMdHeading = cleaned;
    }
  }
  if (latestMdHeading) {
    return latestMdHeading;
  }

  const lines = collectCleanTextLinesFromNode(container, {
    stripHidden: false,
    stripCode: true,
    stripChromeContainers: true,
  });
  return lines.length > 0 ? lines[lines.length - 1]! : null;
}

export interface ExtractThinkingStatusOptions {
  /**
   * When true (active generation with empty visible prose and no streaming GCB block),
   * falls back to scanning visible non-chrome status text inside the turn so obfuscated
   * Gemini/AI Studio thinking status bars without `thought`/`thinking` class names are still captured.
   */
  allowFallbackScan?: boolean;
}

/**
 * Extracts the latest clean, single-line live thinking/process status headline from an assistant
 * turn (or pending post-user turn container) without ever polluting `displayProse` or `text`.
 */
export function extractAssistantThinkingStatus(
  el: HTMLElement | null,
  options: ExtractThinkingStatusOptions = {},
): string | null {
  if (!el) return null;

  // Tier 1: Explicit visible thinking/process header or status elements
  const headerMatches: HTMLElement[] = [];
  if (el.matches(THOUGHT_STATUS_HEADER_SELECTOR)) {
    headerMatches.push(el);
  }
  headerMatches.push(...Array.from(el.querySelectorAll<HTMLElement>(THOUGHT_STATUS_HEADER_SELECTOR)));

  let bestHeaderStatus: string | null = null;
  for (const node of headerMatches) {
    if (
      node.closest(
        'pre, code, code-block, ms-code-block, blockquote, message-actions, response-actions, .response-footer, action-confirmation-card, tool-confirmation-card, [role="alert"], ms-error-message, [data-test-id="thoughts-content"], .thoughts-content',
      ) ||
      isHiddenWithinTurn(node, el)
    ) {
      continue;
    }
    let lines = collectCleanTextLinesFromNode(node, {
      stripHidden: true,
      stripCode: true,
      stripChromeContainers: true,
    });
    if (lines.length === 0) {
      lines = collectCleanTextLinesFromNode(node, {
        stripHidden: true,
        stripAriaHidden: false,
        stripCode: true,
        stripChromeContainers: true,
      });
    }
    if (lines.length > 0) {
      bestHeaderStatus = lines[lines.length - 1]!;
    }
  }
  if (bestHeaderStatus) {
    return bestHeaderStatus;
  }

  // Tier 2: Explicit thought containers (including collapsed `thoughts-content` / `ms-thought-chunk` / thought expansion panels)
  const thoughtContainers: HTMLElement[] = [];
  if (isThoughtsElement(el)) {
    thoughtContainers.push(el);
  } else {
    thoughtContainers.push(...findTopLevelThoughtsContainers(el));
  }
  for (const panel of Array.from(
    el.querySelectorAll<HTMLElement>('mat-expansion-panel, [class*="expansion-panel"], details, [class*="thought-wrapper" i], [class*="thinking-wrapper" i]'),
  )) {
    if (panel.closest('pre, code, blockquote') || isInsideThoughts(panel, el)) {
      continue;
    }
    const headerText = normalizeCodeBlockText(
      panel.querySelector<HTMLElement>('mat-expansion-panel-header, summary, [class*="header"]')
        ?.textContent ?? '',
    );
    const isThoughtWrap =
      /^(?:thought|thoughts|thinking|show\s+thinking|hide\s+thinking|思考|思考过程)\b/i.test(headerText) ||
      (/\bthought\b|\bthinking\b/i.test(panel.className) && !panel.querySelector('pre, code'));
    if (isThoughtWrap) {
      thoughtContainers.push(panel);
    }
  }

  for (let i = thoughtContainers.length - 1; i >= 0; i -= 1) {
    const status = extractThinkingStatusFromThoughtContainer(thoughtContainers[i]!, el);
    if (status) {
      return status;
    }
  }

  // Tier 3: Obfuscated-class fallback scan (strictly when generating with empty visible prose & no GCB stream)
  if (options.allowFallbackScan) {
    const lines = collectCleanTextLinesFromNode(el, {
      stripHidden: true,
      stripCode: true,
      stripChromeContainers: true,
    });
    if (lines.length > 0) {
      return lines[lines.length - 1]!;
    }
  }

  return null;
}

export function extractRawGcbFences(markdown: string): string[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: string[] = [];
  let inFence = false;
  let buf: string[] = [];
  for (const line of lines) {
    if (!inFence && /^\s*>/.test(line)) continue;
    const t = line.trim();
    if (!inFence) {
      if (/^```gcb\s*$/i.test(t)) {
        inFence = true;
        buf = [];
      }
    } else if (/^```\s*$/.test(t)) {
      const joined = buf.join('\n').trim();
      if (joined) blocks.push(joined);
      inFence = false;
      buf = [];
    } else {
      buf.push(line);
    }
  }
  return blocks;
}

export function hasUnclosedGcbFence(text: string): boolean {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let open = false;
  for (const line of lines) {
    if (/^\s*>/.test(line)) continue;
    const t = line.trim();
    if (!open && /^```gcb\s*$/i.test(t)) {
      open = true;
    } else if (open && /^```\s*$/.test(t)) {
      open = false;
    }
  }
  return open;
}

export function isSnapshotVisiblyEmpty(
  snap: Pick<ConversationSnapshot, 'gcbCodeBlocks' | 'streamingGcbBlock' | 'displayProse' | 'text'>,
): boolean {
  if (snap.gcbCodeBlocks.length > 0 || snap.streamingGcbBlock) {
    return false;
  }
  if (snap.displayProse === undefined) {
    return stripTurnMetadataTimestampLines(snap.text).trim().length === 0;
  }
  return (
    snap.displayProse.trim().length === 0 &&
    !snap.text.includes('```') &&
    !/"v"\s*:\s*1/.test(snap.text)
  );
}
