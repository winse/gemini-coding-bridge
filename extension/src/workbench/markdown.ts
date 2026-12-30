import { createWorkbenchIcon, WorkbenchIconName } from './icons';

/**
 * Pure native DOM Markdown renderer (`createElement` + `textContent` + `createElementNS` ONLY — zero `innerHTML`).
 * Safely renders headings, nested bullet/numbered lists, Gemini-style callout/admonition cards (`> [!WARNING]`),
 * vertical numbered steppers (`:::step 1 | Title | Meta ... :::`), GFM pipe tables, blockquotes, horizontal rules,
 * inline code, bold, italic, strikethrough, safe http(s)/mailto links, `@path` file mentions, and fenced code blocks
 * with a one-click Copy button. Also auto-recovers legacy flattened Gemini DOM transcripts (orphan `-` bullets,
 * sequential bare-number steppers, and standalone risk/warning callouts) without mutating fenced code blocks.
 */
interface ParsedListLine {
  indent: number;
  ordered: boolean;
  startNum: number;
  content: string;
}

type CalloutKind = 'note' | 'tip' | 'important' | 'warning' | 'caution';

const CALLOUT_META: Record<CalloutKind, { icon: WorkbenchIconName; defaultTitle: string }> = {
  note: { icon: 'info', defaultTitle: '说明' },
  tip: { icon: 'lightbulb', defaultTitle: '提示' },
  important: { icon: 'bookmark', defaultTitle: '重要提示' },
  warning: { icon: 'alert-triangle', defaultTitle: '风险提示' },
  caution: { icon: 'shield-alert', defaultTitle: '危险警告' },
};

const STEP_META_RE =
  /(?:分钟|小时|秒|min|mins|minute|minutes|sec|hour|hr|优先|推荐|可选|必选|验证|排查|低风险|中风险|高风险|侵入|阶段|快捷|optional|recommended|priority|quick|·)/i;

const VERIFY_PREFIX_RE =
  /^\*?(Verification|验证|验证方式|验证步骤|核验|预期结果)\*?([：:])\*?\s*/i;

function normalizeCalloutKind(raw: string): CalloutKind | null {
  switch (raw.trim().toUpperCase()) {
    case 'NOTE':
    case 'INFO':
      return 'note';
    case 'TIP':
    case 'HINT':
      return 'tip';
    case 'IMPORTANT':
      return 'important';
    case 'WARNING':
    case 'WARN':
      return 'warning';
    case 'CAUTION':
    case 'DANGER':
    case 'ERROR':
      return 'caution';
    default:
      return null;
  }
}

function measureIndentWidth(rawIndent: string): number {
  let width = 0;
  for (const ch of rawIndent) {
    width += ch === '\t' ? 2 : 1;
  }
  return width;
}

function matchListLine(line: string): ParsedListLine | null {
  const ordered = line.match(/^([ \t]*)(\d+)\.\s+(.*)$/);
  if (ordered) {
    const content = ordered[3]!.trim();
    if (!content) return null;
    const startNum = Number.parseInt(ordered[2]!, 10);
    return {
      indent: measureIndentWidth(ordered[1]!),
      ordered: true,
      startNum: Number.isFinite(startNum) && startNum > 0 ? startNum : 1,
      content,
    };
  }
  const unordered = line.match(/^([ \t]*)[-*]\s+(.*)$/);
  if (unordered) {
    const content = unordered[2]!.trim();
    if (!content) return null;
    return {
      indent: measureIndentWidth(unordered[1]!),
      ordered: false,
      startNum: 1,
      content,
    };
  }
  return null;
}

function isHorizontalRuleLine(line: string): boolean {
  return /^[ \t]*(?:[-*_][ \t]*){3,}$/.test(line) && /^([ \t]*)([-*_])(?:\s*\2){2,}[ \t]*$/.test(line);
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) return false;
  const stripped = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  const cells = stripped.split('|');
  if (cells.length === 0) return false;
  return cells.every((c) => /^\s*:?-{3,}:?\s*$/.test(c));
}

function splitTableRowCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '');
  const cells: string[] = [];
  let cur = '';
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (ch === '\\' && trimmed[i + 1] === '|') {
      cur += '|';
      i += 1;
    } else if (ch === '|') {
      cells.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableAlignments(sepLine: string): Array<'left' | 'center' | 'right'> {
  return splitTableRowCells(sepLine).map((cell) => {
    const t = cell.trim();
    const starts = t.startsWith(':');
    const ends = t.endsWith(':');
    if (starts && ends) return 'center';
    if (ends) return 'right';
    return 'left';
  });
}

function isStepStartLine(line: string): boolean {
  return /^:::step\s+\d+\s*\|\s*\S/.test(line.trim());
}

function isBlockStartLine(line: string): boolean {
  return (
    /^[ \t]*```/.test(line) ||
    /^#{1,6}\s+\S/.test(line) ||
    /^>\s?/.test(line) ||
    isStepStartLine(line) ||
    isHorizontalRuleLine(line) ||
    matchListLine(line) !== null
  );
}

/**
 * Repairs legacy stored messages serialized from Gemini `<li><p>text</p></li>` where an empty
 * `-` line sat right above its paragraph text, without touching fenced code blocks.
 */
function preprocessLegacyOrphanBullets(rawLines: readonly string[]): string[] {
  const out: string[] = [];
  let inFence = false;
  let i = 0;
  while (i < rawLines.length) {
    const line = rawLines[i]!;
    if (/^[ \t]*```/.test(line)) {
      inFence = !inFence;
      out.push(line);
      i += 1;
      continue;
    }
    if (!inFence) {
      const bareBullet = line.match(/^([ \t]*)([-*])[ \t]*$/);
      if (bareBullet) {
        let peek = i + 1;
        if (peek < rawLines.length && rawLines[peek]!.trim() === '') {
          peek += 1;
        }
        if (peek < rawLines.length) {
          const nextLine = rawLines[peek]!;
          if (nextLine.trim() !== '' && !isBlockStartLine(nextLine)) {
            out.push(`${bareBullet[1]!}${bareBullet[2]!} ${nextLine.trim()}`);
            i = peek + 1;
            continue;
          }
        }
        // Drop dangling empty bullet marker so no orphan `-` / dot renders
        i += 1;
        continue;
      }
    }
    out.push(line);
    i += 1;
  }
  return out;
}

function classifyStandaloneCalloutHeading(
  line: string,
): { kind: Uppercase<CalloutKind>; title: string } | null {
  const raw = line.trim();
  if (!raw || raw.length > 34 || isBlockStartLine(raw)) return null;
  const cleaned = raw.replace(/^\*\*(.+)\*\*$/, '$1').trim();
  if (/[。！？.!?;；:：]$/.test(cleaned)) return null;

  const warnEmoji = cleaned.match(/^⚠️?\s*(.+)$/);
  if (warnEmoji && warnEmoji[1]!.trim().length >= 2) {
    return { kind: 'WARNING', title: warnEmoji[1]!.trim() };
  }
  const tipEmoji = cleaned.match(/^💡\s*(.+)$/);
  if (tipEmoji && tipEmoji[1]!.trim().length >= 2) {
    return { kind: 'TIP', title: tipEmoji[1]!.trim() };
  }
  const infoEmoji = cleaned.match(/^ℹ️?\s*(.+)$/);
  if (infoEmoji && infoEmoji[1]!.trim().length >= 2) {
    return { kind: 'NOTE', title: infoEmoji[1]!.trim() };
  }

  if (cleaned.length < 3 || cleaned.length > 26) return null;
  if (/(?:危险|高危|破坏性|不可逆)(?:提示|警告|操作|提醒)$/.test(cleaned)) {
    return { kind: 'CAUTION', title: cleaned };
  }
  if (/(?:风险提示|风险提醒|风险警告|安全警告|数据丢失警告|警告|警示)$/.test(cleaned)) {
    return { kind: 'WARNING', title: cleaned };
  }
  if (/(?:重要提示|重要提醒|注意事项|关键提示|特别注意)$/.test(cleaned)) {
    return { kind: 'IMPORTANT', title: cleaned };
  }
  if (/(?:小贴士|实用建议|优化提示)$/.test(cleaned)) {
    return { kind: 'TIP', title: cleaned };
  }
  return null;
}

function isStepMetaCandidate(rawLine: string): boolean {
  const trimmed = rawLine.trim();
  const plain = trimmed.replace(/^\*(.+)\*$/, '$1').trim();
  if (!plain || plain.length > 34) return false;
  if (/[。！？.!?;；:：]$/.test(plain)) return false;
  if (isBlockStartLine(plain) || /^\d{1,2}$/.test(plain)) return false;
  return STEP_META_RE.test(plain) || /^\*[^*]+\*$/.test(trimmed);
}

/**
 * Auto-recovers flattened legacy Gemini rich components inside already-stored plain transcripts:
 * 1) Consecutive bare sequential integers (`1` / Title / optional Meta / Body ... `2` / Title ...) -> `:::step`
 * 2) Standalone explicit risk/warning/tip title + explanatory paragraph -> `> [!WARNING]` callout
 * Strictly preserves fenced code blocks and existing `:::step` blocks untouched.
 */
function preprocessLegacyStructuredBlocks(lines: readonly string[]): string[] {
  const out: string[] = [];
  let inFence = false;
  let inExplicitStep = false;
  let i = 0;

  const nextNonBlank = (from: number): number => {
    let k = from;
    while (k < lines.length && lines[k]!.trim() === '') k += 1;
    return k;
  };

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (/^[ \t]*```/.test(line)) {
      inFence = !inFence;
      out.push(line);
      i += 1;
      continue;
    }
    if (inFence) {
      out.push(line);
      i += 1;
      continue;
    }
    if (isStepStartLine(trimmed)) {
      inExplicitStep = true;
      out.push(line);
      i += 1;
      continue;
    }
    if (inExplicitStep) {
      if (trimmed === ':::') inExplicitStep = false;
      out.push(line);
      i += 1;
      continue;
    }

    // 1. Consecutive flattened Gemini stepper (`1` ... `2` ... `N`)
    const prevIsBoundary = i === 0 || lines[i - 1]!.trim() === '' || /^#{1,6}\s+/.test(lines[i - 1]!);
    if (prevIsBoundary && trimmed === '1') {
      const recovered: Array<{ num: number; title: string; meta: string; bodyLines: string[] }> = [];
      let cursor = i;
      let expected = 1;
      let validRun = true;

      while (cursor < lines.length && expected <= 20) {
        const numIdx = nextNonBlank(cursor);
        if (numIdx >= lines.length || lines[numIdx]!.trim() !== String(expected)) {
          break;
        }
        const titleIdx = nextNonBlank(numIdx + 1);
        if (titleIdx >= lines.length) {
          validRun = false;
          break;
        }
        const titleRaw = lines[titleIdx]!.trim();
        const title = titleRaw.replace(/^\*\*(.+)\*\*$/, '$1').trim();
        if (
          !title ||
          title.length > 72 ||
          isBlockStartLine(titleRaw) ||
          /^\d{1,2}$/.test(title)
        ) {
          validRun = false;
          break;
        }

        let bodyStart = nextNonBlank(titleIdx + 1);
        let meta = '';
        if (bodyStart < lines.length && isStepMetaCandidate(lines[bodyStart]!)) {
          const afterMeta = nextNonBlank(bodyStart + 1);
          if (
            afterMeta < lines.length &&
            lines[afterMeta]!.trim() !== String(expected + 1) &&
            !/^#{1,6}\s+/.test(lines[afterMeta]!)
          ) {
            meta = lines[bodyStart]!.trim().replace(/^\*(.+)\*$/, '$1').trim();
            bodyStart = afterMeta;
          }
        }

        // Collect body lines until next sequential integer `expected + 1` or section boundary
        const bodyLines: string[] = [];
        let scan = bodyStart;
        let sawFenceInStep = false;
        let sawVerifyLine = false;
        while (scan < lines.length) {
          const sLine = lines[scan]!;
          const sTrim = sLine.trim();
          if (/^[ \t]*```/.test(sLine)) {
            sawFenceInStep = !sawFenceInStep;
            bodyLines.push(sLine);
            scan += 1;
            continue;
          }
          if (sawFenceInStep) {
            bodyLines.push(sLine);
            scan += 1;
            continue;
          }
          const sPrevBlank = scan === bodyStart || lines[scan - 1]!.trim() === '';
          if (sPrevBlank && sTrim === String(expected + 1)) {
            break;
          }
          if (/^#{1,6}\s+/.test(sLine) || isHorizontalRuleLine(sLine) || isStepStartLine(sTrim)) {
            break;
          }
          if (sPrevBlank && classifyStandaloneCalloutHeading(sTrim)) {
            break;
          }
          if (sawVerifyLine && sPrevBlank && sTrim !== '' && !VERIFY_PREFIX_RE.test(sTrim)) {
            // Trailing summary paragraph after the last step's Verification line
            const hasMoreStep = sTrim === String(expected + 1);
            if (!hasMoreStep) break;
          }
          if (VERIFY_PREFIX_RE.test(sTrim)) {
            sawVerifyLine = true;
          }
          bodyLines.push(sLine);
          scan += 1;
        }

        // Trim trailing blank lines in bodyLines
        while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1]!.trim() === '') {
          bodyLines.pop();
        }
        if (bodyLines.length === 0 || sawFenceInStep) {
          validRun = false;
          break;
        }

        recovered.push({
          num: expected,
          title: title.replace(/\|/g, '｜'),
          meta: meta.replace(/\|/g, '｜'),
          bodyLines,
        });
        cursor = scan;
        expected += 1;
      }

      if (validRun && recovered.length >= 2) {
        for (const st of recovered) {
          const hdr = st.meta
            ? `:::step ${st.num} | ${st.title} | ${st.meta}`
            : `:::step ${st.num} | ${st.title}`;
          out.push(hdr, ...st.bodyLines, ':::', '');
        }
        i = cursor;
        continue;
      }
    }

    // 2. Standalone explicit warning/risk/tip callout title + body paragraph
    if (prevIsBoundary) {
      const callout = classifyStandaloneCalloutHeading(trimmed);
      if (callout) {
        const bodyIdx = nextNonBlank(i + 1);
        if (bodyIdx < lines.length && bodyIdx <= i + 2) {
          const firstBody = lines[bodyIdx]!.trim();
          if (
            firstBody.length >= 16 &&
            !isBlockStartLine(firstBody) &&
            !/^\d{1,2}$/.test(firstBody)
          ) {
            const paraLines: string[] = [];
            let scan = bodyIdx;
            while (
              scan < lines.length &&
              lines[scan]!.trim() !== '' &&
              !isBlockStartLine(lines[scan]!)
            ) {
              paraLines.push(lines[scan]!);
              scan += 1;
            }
            out.push(`> [!${callout.kind}] ${callout.title}`);
            for (const pLn of paraLines) {
              out.push(`> ${pLn}`);
            }
            out.push('');
            i = scan;
            continue;
          }
        }
      }
    }

    out.push(line);
    i += 1;
  }

  return out;
}

const LONG_CODE_COLLAPSE_LINES = 18;
const LONG_CODE_COLLAPSE_CHARS = 1800;
const RAW_OUTPUT_PARAGRAPH_MIN_CHARS = 900;

function formatCompactCharCount(chars: number): string {
  if (chars >= 1000) {
    const k = Math.round(chars / 100) / 10;
    return `${k}k 字符`;
  }
  return `${chars} 字符`;
}

/**
 * Detects giant unfenced raw JSON or raw tool/log dump paragraphs so they render inside a
 * compact collapsible monospace card instead of flooding the chat viewport, while never
 * collapsing ordinary Chinese or English prose paragraphs.
 */
function classifyLongRawOutputParagraph(
  rawPara: string,
): { lang: string; metaLabel: string } | null {
  const trimmed = rawPara.trim();
  if (trimmed.length < RAW_OUTPUT_PARAGRAPH_MIN_CHARS) return null;

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const jsonKeyMatches = trimmed.match(/"[^"\n]{1,48}"\s*:/g);
    if (jsonKeyMatches && jsonKeyMatches.length >= 3) {
      return { lang: 'json', metaLabel: '原始 JSON 输出' };
    }
  }

  const lines = trimmed.split('\n');
  const escapedNewlineCount = (trimmed.match(/\\n/g) ?? []).length;
  const escapedQuoteCount = (trimmed.match(/\\"/g) ?? []).length;
  if (escapedNewlineCount >= 6 || escapedQuoteCount >= 8) {
    return { lang: 'output', metaLabel: '长段原始输出' };
  }

  const syntaxChars = (trimmed.match(/[{}[\]"\\:;=<>/|]/g) ?? []).length;
  const syntaxRatio = syntaxChars / trimmed.length;
  const maxSingleLineLen = lines.reduce((acc, l) => (l.length > acc ? l.length : acc), 0);
  if (maxSingleLineLen >= RAW_OUTPUT_PARAGRAPH_MIN_CHARS && syntaxRatio >= 0.12) {
    return { lang: 'output', metaLabel: '长段原始输出' };
  }

  if (lines.length >= 16 && syntaxRatio >= 0.08) {
    return { lang: 'output', metaLabel: '长段日志输出' };
  }

  return null;
}

function createCodeBlockElement(
  lang: string,
  codeText: string,
  options: {
    softWrap?: boolean;
    metaLabel?: string;
    collapsedByDefault?: boolean;
    isRawOutput?: boolean;
  } = {},
): HTMLElement {
  const lineCount = codeText ? codeText.split('\n').length : 0;
  const charCount = codeText.length;
  const collapsible = Boolean(
    options.collapsedByDefault ||
      lineCount > LONG_CODE_COLLAPSE_LINES ||
      charCount > LONG_CODE_COLLAPSE_CHARS,
  );

  const wrap = document.createElement('div');
  wrap.className = [
    'md-code-wrap',
    collapsible ? 'is-collapsible is-collapsed' : '',
    options.isRawOutput ? 'is-raw-output' : '',
  ]
    .filter(Boolean)
    .join(' ');
  if (options.isRawOutput) {
    wrap.dataset.testid = 'md-raw-output-block';
  }

  const head = document.createElement('div');
  head.className = 'md-code-head';

  const headLeft = document.createElement('div');
  headLeft.className = 'md-code-head-left';

  const langBadge = document.createElement('span');
  langBadge.className = 'md-code-lang';
  langBadge.textContent = lang;
  headLeft.appendChild(langBadge);

  if (collapsible || options.metaLabel) {
    const sizeText =
      lineCount <= 2 && charCount >= 400
        ? formatCompactCharCount(charCount)
        : `${lineCount} 行`;
    const metaText = options.metaLabel ? `${options.metaLabel} · ${sizeText}` : sizeText;
    const metaEl = document.createElement('span');
    metaEl.className = 'md-code-meta';
    metaEl.textContent = metaText;
    headLeft.appendChild(metaEl);
  }

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'md-copy-btn';
  copyBtn.textContent = '复制';
  copyBtn.addEventListener('click', () => {
    void navigator.clipboard?.writeText(codeText);
    copyBtn.textContent = '已复制';
    setTimeout(() => {
      copyBtn.textContent = '复制';
    }, 1200);
  });

  head.append(headLeft, copyBtn);

  const body = document.createElement('div');
  body.className = 'md-code-body';

  const pre = document.createElement('pre');
  pre.className = options.softWrap ? 'md-code-pre is-soft-wrap' : 'md-code-pre';
  const codeEl = document.createElement('code');
  codeEl.textContent = codeText;
  pre.appendChild(codeEl);
  body.appendChild(pre);

  wrap.append(head, body);

  if (collapsible) {
    const expandLabel =
      lineCount <= 2 && charCount >= 400
        ? `展开全部（${formatCompactCharCount(charCount)}）`
        : `展开全部（共 ${lineCount} 行）`;
    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'md-code-toggle';
    toggleBtn.dataset.testid = 'md-code-toggle';
    toggleBtn.setAttribute('aria-expanded', 'false');

    const labelSpan = document.createElement('span');
    labelSpan.textContent = expandLabel;
    const chevron = createWorkbenchIcon('chevron-down', 'wb-svg-icon md-code-toggle-chevron');
    toggleBtn.append(labelSpan, chevron);

    toggleBtn.addEventListener('click', () => {
      const nowExpanded = wrap.classList.contains('is-collapsed');
      wrap.classList.toggle('is-collapsed', !nowExpanded);
      wrap.classList.toggle('is-expanded', nowExpanded);
      toggleBtn.setAttribute('aria-expanded', String(nowExpanded));
      labelSpan.textContent = nowExpanded ? '收起' : expandLabel;
      chevron.classList.toggle('rotated', nowExpanded);
    });

    wrap.appendChild(toggleBtn);
  }

  return wrap;
}

export function renderSafeMarkdown(
  container: HTMLElement,
  markdownText: string,
  opts: { nested?: boolean } = {},
): void {
  const outRoot = document.createDocumentFragment();
  const baseLines = preprocessLegacyOrphanBullets(markdownText.split(/\r?\n/));
  const lines = opts.nested ? baseLines : preprocessLegacyStructuredBlocks(baseLines);
  let i = 0;

  while (i < lines.length) {
    const line = lines[i]!;

    // 1. Fenced code block
    const fenceMatch = line.match(/^[ \t]*```([a-zA-Z0-9_+-]*)[ \t]*$/);
    if (fenceMatch) {
      const lang = fenceMatch[1] || 'text';
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^[ \t]*```[ \t]*$/.test(lines[i]!)) {
        codeLines.push(lines[i]!);
        i += 1;
      }
      if (i < lines.length) i += 1; // skip closing fence

      const codeText = codeLines.join('\n');
      // Skip completely empty fenced code blocks (e.g. broken Gemini responses with 1500+ empty blocks)
      // so they never bloat the workbench DOM with thousands of blank cards.
      if (!codeText.trim()) {
        continue;
      }
      outRoot.appendChild(createCodeBlockElement(lang, codeText));
      continue;
    }

    // 2. Blank line
    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 3. Gemini-style numbered vertical stepper (`:::step N | Title | OptionalMeta ... :::`)
    if (isStepStartLine(line)) {
      const stepper = document.createElement('ol');
      stepper.className = 'md-stepper';
      stepper.dataset.testid = 'md-stepper';

      while (i < lines.length) {
        if (!lines[i]!.trim()) {
          let peek = i + 1;
          while (peek < lines.length && !lines[peek]!.trim()) peek += 1;
          if (peek < lines.length && isStepStartLine(lines[peek]!)) {
            i = peek;
            continue;
          }
          break;
        }
        const headerMatch = lines[i]!.trim().match(/^:::step\s+(\d+)\s*\|\s*(.+)$/);
        if (!headerMatch) break;

        const stepNum = headerMatch[1]!;
        const restParts = headerMatch[2]!.split('|').map((s) => s.trim());
        const stepTitle = restParts[0] ?? '';
        const stepMeta = restParts.length >= 2 ? restParts.slice(1).join(' · ').trim() : '';

        i += 1;
        const stepBodyLines: string[] = [];
        let insideInnerFence = false;
        while (i < lines.length) {
          const cur = lines[i]!;
          if (/^[ \t]*```/.test(cur)) {
            insideInnerFence = !insideInnerFence;
            stepBodyLines.push(cur);
            i += 1;
            continue;
          }
          if (!insideInnerFence && cur.trim() === ':::') {
            i += 1;
            break;
          }
          stepBodyLines.push(cur);
          i += 1;
        }

        const li = document.createElement('li');
        li.className = 'md-step';

        const track = document.createElement('div');
        track.className = 'md-step-track';
        const badge = document.createElement('span');
        badge.className = 'md-step-badge';
        badge.textContent = stepNum;
        const connector = document.createElement('span');
        connector.className = 'md-step-line';
        connector.setAttribute('aria-hidden', 'true');
        track.append(badge, connector);

        const content = document.createElement('div');
        content.className = 'md-step-content';

        const titleEl = document.createElement('div');
        titleEl.className = 'md-step-title';
        appendInlineNodes(titleEl, stepTitle);
        content.appendChild(titleEl);

        if (stepMeta) {
          const metaEl = document.createElement('div');
          metaEl.className = 'md-step-meta';
          appendInlineNodes(metaEl, stepMeta);
          content.appendChild(metaEl);
        }

        const bodyText = stepBodyLines.join('\n').trim();
        if (bodyText) {
          const bodyEl = document.createElement('div');
          bodyEl.className = 'md-step-body md-body';
          renderSafeMarkdown(bodyEl, bodyText, { nested: true });
          content.appendChild(bodyEl);
        }

        li.append(track, content);
        stepper.appendChild(li);
      }

      outRoot.appendChild(stepper);
      continue;
    }

    // 4. Horizontal rule (`---`, `***`, `___`)
    if (isHorizontalRuleLine(line)) {
      const hr = document.createElement('hr');
      hr.className = 'md-hr';
      outRoot.appendChild(hr);
      i += 1;
      continue;
    }

    // 5. Heading (h1-h6)
    const headingMatch = line.match(/^(#{1,6})\s+(.+?)\s*$/);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const cssLevel = Math.min(3, level);
      const h = document.createElement(level === 1 ? 'h3' : level === 2 ? 'h4' : 'h5');
      h.className = `md-h md-h${cssLevel}`;
      appendInlineNodes(h, headingMatch[2]!);
      outRoot.appendChild(h);
      i += 1;
      continue;
    }

    // 6. GFM pipe table
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      isTableSeparatorLine(lines[i + 1]!)
    ) {
      const headers = splitTableRowCells(line);
      const aligns = parseTableAlignments(lines[i + 1]!);
      i += 2;
      const bodyRows: string[][] = [];
      while (
        i < lines.length &&
        lines[i]!.trim() !== '' &&
        lines[i]!.includes('|') &&
        !isBlockStartLine(lines[i]!)
      ) {
        bodyRows.push(splitTableRowCells(lines[i]!));
        i += 1;
      }

      const colCount = Math.max(headers.length, aligns.length, ...bodyRows.map((r) => r.length));
      const wrap = document.createElement('div');
      wrap.className = 'md-table-wrap';
      const table = document.createElement('table');
      table.className = 'md-table';

      const thead = document.createElement('thead');
      const hTr = document.createElement('tr');
      for (let c = 0; c < colCount; c += 1) {
        const th = document.createElement('th');
        const align = aligns[c];
        if (align && align !== 'left') th.style.textAlign = align;
        appendInlineNodes(th, headers[c] ?? '');
        hTr.appendChild(th);
      }
      thead.appendChild(hTr);
      table.appendChild(thead);

      if (bodyRows.length > 0) {
        const tbody = document.createElement('tbody');
        for (const r of bodyRows) {
          const tr = document.createElement('tr');
          for (let c = 0; c < colCount; c += 1) {
            const td = document.createElement('td');
            const align = aligns[c];
            if (align && align !== 'left') td.style.textAlign = align;
            appendInlineNodes(td, r[c] ?? '');
            tr.appendChild(td);
          }
          tbody.appendChild(tr);
        }
        table.appendChild(tbody);
      }

      wrap.appendChild(table);
      outRoot.appendChild(wrap);
      continue;
    }

    // 7. Unordered / ordered list (supports nested indentation and `<ol start>`)
    const firstListItem = matchListLine(line);
    if (firstListItem) {
      const createListEl = (ordered: boolean, startNum: number, nested: boolean) => {
        const el = document.createElement(ordered ? 'ol' : 'ul');
        el.className = nested ? 'md-list md-list-nested' : 'md-list';
        if (ordered && startNum !== 1) {
          (el as HTMLOListElement).start = startNum;
        }
        return el;
      };

      const rootList = createListEl(firstListItem.ordered, firstListItem.startNum, false);
      const stack: Array<{
        indent: number;
        ordered: boolean;
        listEl: HTMLUListElement | HTMLOListElement;
        lastLi: HTMLLIElement | null;
      }> = [
        {
          indent: firstListItem.indent,
          ordered: firstListItem.ordered,
          listEl: rootList,
          lastLi: null,
        },
      ];

      while (i < lines.length) {
        const curLine = lines[i]!;
        if (!curLine.trim()) {
          const nextNonBlank = lines[i + 1];
          const nextItem = nextNonBlank !== undefined ? matchListLine(nextNonBlank) : null;
          if (
            nextItem &&
            (nextItem.indent > stack[0]!.indent || nextItem.ordered === stack[0]!.ordered)
          ) {
            i += 1;
            continue;
          }
          break;
        }

        const item = matchListLine(curLine);
        if (!item) {
          const top = stack[stack.length - 1]!;
          const rawLead = curLine.match(/^([ \t]+)\S/);
          if (
            top.lastLi &&
            rawLead &&
            measureIndentWidth(rawLead[1]!) >= top.indent + 2 &&
            !isBlockStartLine(curLine)
          ) {
            top.lastLi.appendChild(document.createElement('br'));
            appendInlineNodes(top.lastLi, curLine.trim());
            i += 1;
            continue;
          }
          break;
        }

        while (stack.length > 1 && item.indent < stack[stack.length - 1]!.indent) {
          stack.pop();
        }

        let top = stack[stack.length - 1]!;
        if (item.indent > top.indent && top.lastLi) {
          const nestedList = createListEl(item.ordered, item.startNum, true);
          top.lastLi.appendChild(nestedList);
          top = {
            indent: item.indent,
            ordered: item.ordered,
            listEl: nestedList,
            lastLi: null,
          };
          stack.push(top);
        } else if (item.ordered !== top.ordered) {
          if (stack.length === 1) {
            break;
          }
          stack.pop();
          const parent = stack[stack.length - 1]!;
          if (!parent.lastLi) break;
          const siblingNested = createListEl(item.ordered, item.startNum, true);
          parent.lastLi.appendChild(siblingNested);
          top = {
            indent: item.indent,
            ordered: item.ordered,
            listEl: siblingNested,
            lastLi: null,
          };
          stack.push(top);
        }

        const li = document.createElement('li');
        appendInlineNodes(li, item.content);
        top.listEl.appendChild(li);
        top.lastLi = li;
        i += 1;
      }

      outRoot.appendChild(rootList);
      continue;
    }

    // 8. Blockquote & Gemini / GitHub-style Callout Card (`> [!WARNING] Title`)
    if (/^>\s?/.test(line)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i]!)) {
        quoteLines.push(lines[i]!.replace(/^>\s?/, ''));
        i += 1;
      }

      const firstQuote = quoteLines[0]?.trim() ?? '';
      const alertMatch = firstQuote.match(/^\[!([A-Za-z]+)\](?:\s+(.*))?$/);
      const alertKind = alertMatch ? normalizeCalloutKind(alertMatch[1]!) : null;

      if (alertKind) {
        const meta = CALLOUT_META[alertKind];
        const titleText = alertMatch![2]?.trim() || meta.defaultTitle;
        const bodyText = quoteLines.slice(1).join('\n').trim();

        const card = document.createElement('aside');
        card.className = `md-callout is-${alertKind}`;
        card.dataset.testid = `md-callout-${alertKind}`;
        card.setAttribute('role', alertKind === 'warning' || alertKind === 'caution' ? 'alert' : 'note');

        const head = document.createElement('div');
        head.className = 'md-callout-head';
        head.appendChild(createWorkbenchIcon(meta.icon, 'wb-svg-icon md-callout-icon'));
        const titleEl = document.createElement('span');
        titleEl.className = 'md-callout-title';
        appendInlineNodes(titleEl, titleText);
        head.appendChild(titleEl);
        card.appendChild(head);

        if (bodyText) {
          const bodyEl = document.createElement('div');
          bodyEl.className = 'md-callout-body md-body';
          renderSafeMarkdown(bodyEl, bodyText, { nested: true });
          card.appendChild(bodyEl);
        }

        outRoot.appendChild(card);
        continue;
      }

      const bq = document.createElement('blockquote');
      bq.className = 'md-quote md-body';
      renderSafeMarkdown(bq, quoteLines.join('\n'), { nested: true });
      outRoot.appendChild(bq);
      continue;
    }

    // 9. Paragraph (collect contiguous plain lines; always advance at least 1 line to guarantee termination)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() !== '' &&
      (paraLines.length === 0 ||
        (!isBlockStartLine(lines[i]!) &&
          !(lines[i]!.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1]!))))
    ) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    if (paraLines.length === 0) {
      i += 1;
      continue;
    }
    const rawPara = paraLines.join('\n');
    const rawDumpMeta = !opts.nested ? classifyLongRawOutputParagraph(rawPara) : null;
    if (rawDumpMeta) {
      outRoot.appendChild(
        createCodeBlockElement(rawDumpMeta.lang, rawPara.trim(), {
          softWrap: true,
          metaLabel: rawDumpMeta.metaLabel,
          collapsedByDefault: true,
          isRawOutput: true,
        }),
      );
      continue;
    }
    const p = document.createElement('p');
    const verifyMatch = rawPara.match(VERIFY_PREFIX_RE);
    if (verifyMatch) {
      p.className = 'md-p md-verify-p';
      const em = document.createElement('em');
      em.className = 'md-verify-label';
      em.textContent = `${verifyMatch[1]!}${verifyMatch[2]!}`;
      p.appendChild(em);
      if (verifyMatch[2] === ':') {
        p.appendChild(document.createTextNode(' '));
      }
      appendInlineNodes(p, rawPara.slice(verifyMatch[0]!.length));
    } else {
      p.className = 'md-p';
      appendInlineNodes(p, rawPara);
    }
    outRoot.appendChild(p);
  }
  container.replaceChildren(outRoot);
}

function isSafeExternalUrl(raw: string): boolean {
  return /^(?:https?:\/\/|mailto:)/i.test(raw.trim());
}

function appendInlineNodes(parent: HTMLElement, text: string, depth = 0): void {
  if (depth > 4) {
    parent.appendChild(document.createTextNode(text));
    return;
  }
  // Tokenize inline `code`, [label](url), **bold**, ~~strike~~, *italic*, and @path/to/file safely
  const tokenRe =
    /(`[^`\n]+`|\[[^\]\n]+\]\((?:[^()\n]+)\)|\*\*(?!\s)[^*\n]+?(?<!\s)\*\*|~~(?!\s)[^~\n]+?(?<!\s)~~|(?<!\*)\*(?!\s|\*)[^*\n]+?(?<!\s|\*)\*(?!\*)|@[a-zA-Z0-9_./\\-]+\.[a-zA-Z0-9_-]+)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parent.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
    }
    const tok = match[0]!;
    if (tok.startsWith('`') && tok.endsWith('`')) {
      const code = document.createElement('code');
      code.className = 'md-inline-code';
      code.textContent = tok.slice(1, -1);
      parent.appendChild(code);
    } else if (tok.startsWith('[')) {
      const linkMatch = tok.match(/^\[([^\]\n]+)\]\(([^()\n]+)\)$/);
      if (linkMatch && isSafeExternalUrl(linkMatch[2]!)) {
        const a = document.createElement('a');
        a.className = 'md-link';
        a.href = linkMatch[2]!.trim();
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        appendInlineNodes(a, linkMatch[1]!, depth + 1);
        parent.appendChild(a);
      } else {
        parent.appendChild(document.createTextNode(tok));
      }
    } else if (tok.startsWith('**') && tok.endsWith('**')) {
      const strong = document.createElement('strong');
      appendInlineNodes(strong, tok.slice(2, -2), depth + 1);
      parent.appendChild(strong);
    } else if (tok.startsWith('~~') && tok.endsWith('~~')) {
      const del = document.createElement('del');
      del.className = 'md-del';
      appendInlineNodes(del, tok.slice(2, -2), depth + 1);
      parent.appendChild(del);
    } else if (tok.startsWith('*') && tok.endsWith('*')) {
      const em = document.createElement('em');
      em.className = 'md-em';
      appendInlineNodes(em, tok.slice(1, -1), depth + 1);
      parent.appendChild(em);
    } else if (tok.startsWith('@')) {
      const chip = document.createElement('span');
      chip.className = 'md-file-mention';
      chip.textContent = tok;
      parent.appendChild(chip);
    }
    lastIdx = match.index + tok.length;
  }

  if (lastIdx < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIdx)));
  }
}
