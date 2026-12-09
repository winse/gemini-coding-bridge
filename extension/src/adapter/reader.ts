import {
  filterStreamingGcbFence,
  isLikelyGcbProtocolJsonPrefix,
  isLikelyGcbResultsJsonPrefix,
  stripRenderedGcbBlocks,
} from '../protocol/streaming-filter';
import {
  GEMINI_SELECTORS,
  isElementVisible,
  isHiddenWithinTurn,
  isInsideGcbUi,
  isInsideThoughts,
  PLATFORM_BLOCK_KEYWORDS,
  queryAllOrdered,
  queryFirstVisible,
  THOUGHTS_CONTAINER_SELECTOR,
} from './selectors';
import { ConversationSnapshot, ConversationTranscript, DomTranscriptTurn } from './types';
import { classifyDomUserTurn } from '../storage/history-sync';

const ASSISTANT_CHROME_SELECTOR = [
  THOUGHTS_CONTAINER_SELECTOR,
  '.cdk-visually-hidden',
  '.sr-only',
  '.visually-hidden',
  '[class*="screen-reader"]',
  'message-actions',
  'response-actions',
  '.response-footer',
  '.actions-container-v2',
  '.buttons-container',
  'tts-control',
  'bard-avatar',
  'mat-progress-spinner',
  'mat-spinner',
  'mat-icon',
  '[hidden]',
  '[aria-hidden="true"]',
].join(', ');

const CHROME_BUTTON_LABEL_RE =
  /^(?:copy|copy code|download|stop|stop audio|listen|read aloud|good response|bad response|share|more|show thinking|hide thinking|redo|modify|复制|复制代码|下载|停止|朗读|好|差|分享|更多|重新生成)/i;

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
  return cls.length > 0 && CALLOUT_SUBPART_RE.test(cls) && !/(?:callout|admonition|alert|warning|notice)[-_]?(?:card|box|container|block|wrapper|panel)\b/i.test(cls);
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

function detectElementCalloutKind(el: HTMLElement): CalloutKind | null {
  if (isCalloutSubpartElement(el)) return null;
  const explicit = el.getAttribute('data-gcb-callout-kind');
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

function tagCalloutHintsBeforeStrip(clone: HTMLElement): void {
  const iconNodes = Array.from(
    clone.querySelectorAll<HTMLElement>(
      'mat-icon, [fonticon], [data-mat-icon-name], .material-icons, .material-symbols-outlined, .google-symbols, svg[aria-label]',
    ),
  );
  for (const icon of iconNodes) {
    if (icon.closest('button, code-block, ms-code-block, pre')) continue;
    const token = [
      icon.getAttribute('fonticon') ?? '',
      icon.getAttribute('data-mat-icon-name') ?? '',
      icon.getAttribute('aria-label') ?? '',
      icon.tagName === 'SVG' ? '' : icon.textContent ?? '',
    ].join(' ');
    const kind = classifyIconTokenToCallout(token);
    if (!kind) continue;

    const target = findEnclosingCalloutContainer(icon, clone);
    if (target && !target.hasAttribute('data-gcb-callout-kind')) {
      target.setAttribute('data-gcb-callout-kind', kind);
    }
  }
}

function serializeInlineChildren(el: HTMLElement, listDepth: number): string {
  const parts: string[] = [];
  for (const child of Array.from(el.childNodes)) {
    serializeCleanDomText(child, parts, listDepth);
  }
  return parts.join('').replace(/\r\n/g, '\n');
}

function serializeTableElement(tableEl: HTMLElement, listDepth: number, out: string[]): void {
  const rowEls = Array.from(tableEl.querySelectorAll<HTMLTableRowElement>('tr')).filter(
    (tr) => tr.closest('table') === tableEl,
  );
  if (rowEls.length === 0) return;

  const matrix: string[][] = [];
  const aligns: Array<'left' | 'center' | 'right'> = [];
  for (let r = 0; r < rowEls.length; r += 1) {
    const tr = rowEls[r]!;
    const cells = Array.from(tr.children).filter(
      (c): c is HTMLTableCellElement => c.tagName === 'TH' || c.tagName === 'TD',
    );
    if (cells.length === 0) continue;
    const rowVals = cells.map((cell, cIdx) => {
      if (r === 0) {
        const alignRaw = (cell.getAttribute('align') || cell.style?.textAlign || '').toLowerCase();
        aligns[cIdx] =
          alignRaw === 'center' ? 'center' : alignRaw === 'right' ? 'right' : 'left';
      }
      return serializeInlineChildren(cell, listDepth)
        .replace(/\s*\n+\s*/g, ' ')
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
): void {
  const raw = normalizeSerializedMarkdown(serializeInlineChildren(el, listDepth));
  if (!raw) return;

  const lines = raw.split('\n');
  let title = '';
  let bodyStartIdx = 0;

  const firstEl = el.firstElementChild as HTMLElement | null;
  const firstElTag = firstEl?.tagName ?? '';
  const firstElCls = typeof firstEl?.className === 'string' ? firstEl.className.toLowerCase() : '';
  const explicitTitleEl =
    el.querySelector<HTMLElement>(
      ':scope > [class*="title"], :scope > [class*="header"], :scope > header, :scope > h1, :scope > h2, :scope > h3, :scope > h4, :scope > h5, :scope > h6',
    ) ??
    (firstEl && (/^H[1-6]$/.test(firstElTag) || /(?:title|header|heading|label)/.test(firstElCls))
      ? firstEl
      : null);

  if (explicitTitleEl) {
    const tText = normalizeSerializedMarkdown(serializeInlineChildren(explicitTitleEl, listDepth))
      .replace(/^#{1,6}\s+/, '')
      .replace(/^\*\*|\*\*$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (tText && tText.length <= 72) {
      title = tText;
      const bodyParts: string[] = [];
      for (const child of Array.from(el.childNodes)) {
        if (child === explicitTitleEl) continue;
        serializeCleanDomText(child, bodyParts, listDepth);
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

function serializeBlockquoteElement(el: HTMLElement, listDepth: number, out: string[]): void {
  const inner = normalizeSerializedMarkdown(serializeInlineChildren(el, listDepth));
  if (!inner) return;
  const quoted = inner
    .split('\n')
    .map((ln) => (ln.trim() ? `> ${ln}` : '>'))
    .join('\n');
  out.push(`\n\n${quoted}\n\n`);
}

function extractSingleStepItem(
  stepEl: HTMLElement,
  expectedNum: number,
  listDepth: number,
): { num: number; title: string; meta: string; body: string } | null {
  if (stepEl.tagName === 'OL' || stepEl.tagName === 'UL' || stepEl.tagName === 'TABLE') {
    return null;
  }
  const numStr = String(expectedNum);
  const headText = (stepEl.textContent ?? '').trimStart().slice(0, numStr.length + 1);
  if (!headText.startsWith(numStr)) return null;
  const nextChar = headText.slice(numStr.length);
  if (nextChar && /[\d.]/.test(nextChar)) return null;

  const raw = normalizeSerializedMarkdown(serializeInlineChildren(stepEl, listDepth));
  if (!raw) return null;

  const lines = raw.split('\n');
  const firstIdx = lines.findIndex((l) => l.trim().length > 0);
  if (firstIdx === -1) return null;
  const firstLine = lines[firstIdx]!.trim();
  if (!/^\d{1,2}$/.test(firstLine)) return null;
  const parsedNum = Number.parseInt(firstLine, 10);
  if (parsedNum !== expectedNum) return null;

  const remaining = lines.slice(firstIdx + 1);
  let titleIdx = remaining.findIndex((l) => l.trim().length > 0);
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
      stepEl.querySelector('[class*="subtitle"], [class*="meta"], [class*="duration"], [class*="time"], [class*="tag"]'),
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
): boolean {
  if (listDepth > 0) return false;
  const children = Array.from(el.children).filter(
    (c): c is HTMLElement =>
      c.nodeType === 1 &&
      !['STYLE', 'SCRIPT', 'SVG', 'NOSCRIPT', 'BR', 'HR'].includes(c.tagName) &&
      (c.textContent ?? '').trim().length > 0,
  );
  if (children.length < 2) return false;

  const parsedSteps: Array<{ num: number; title: string; meta: string; body: string }> = [];
  for (let i = 0; i < children.length; i += 1) {
    const step = extractSingleStepItem(children[i]!, i + 1, listDepth);
    if (!step) return false;
    parsedSteps.push(step);
  }

  out.push('\n\n');
  for (const st of parsedSteps) {
    const hdr = st.meta ? `:::step ${st.num} | ${st.title} | ${st.meta}` : `:::step ${st.num} | ${st.title}`;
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
      cleaned.push(line.replace(/[ \t]+$/, ''));
      continue;
    }
    if (inFence) {
      cleaned.push(line.replace(/[ \t]+$/, ''));
      continue;
    }
    const rtrimmed = line.replace(/[ \t]+$/, '');
    // Preserve intentional indentation on nested markdown list items (`  - `, `  1. `)
    if (/^[ \t]+(?:[-*]|\d+\.)\s+\S/.test(rtrimmed)) {
      cleaned.push(rtrimmed);
    } else if (/^>/.test(rtrimmed) || /^:::/.test(rtrimmed) || /^\|/.test(rtrimmed)) {
      cleaned.push(rtrimmed);
    } else {
      cleaned.push(rtrimmed.replace(/^[ \t]+/, ''));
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
): void {
  const indent = '  '.repeat(Math.min(listDepth, 6));
  const nestedBlocks: string[] = [];
  const leadSegments: string[] = [];
  let inlineBuf: string[] = [];

  const flushInline = () => {
    const joined = inlineBuf
      .join('')
      .replace(/\r\n/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n[ \t]+/g, '\n')
      .replace(/\n{2,}/g, '\n')
      .trim();
    if (joined) {
      leadSegments.push(joined);
    }
    inlineBuf = [];
  };

  for (const child of Array.from(li.childNodes)) {
    if (child.nodeType === 1) {
      const childEl = child as HTMLElement;
      const cTag = childEl.tagName;
      if (cTag === 'UL' || cTag === 'OL') {
        flushInline();
        const subParts: string[] = [];
        serializeListElement(childEl, listDepth + 1, subParts);
        const subText = subParts.join('').replace(/^\n+|\n+$/g, '');
        if (subText) nestedBlocks.push(subText);
        continue;
      }
      if (cTag === 'P' || cTag === 'DIV') {
        flushInline();
        // Recurse so a `<p>` or `<div>` wrapping a nested list splits cleanly too
        const pParts: string[] = [];
        for (const grand of Array.from(childEl.childNodes)) {
          if (grand.nodeType === 1 && ((grand as HTMLElement).tagName === 'UL' || (grand as HTMLElement).tagName === 'OL')) {
            const pText = pParts
              .join('')
              .replace(/\r\n/g, '\n')
              .replace(/[ \t]*\n[ \t]*/g, ' ')
              .trim();
            if (pText) leadSegments.push(pText);
            pParts.length = 0;
            const subParts: string[] = [];
            serializeListElement(grand as HTMLElement, listDepth + 1, subParts);
            const subText = subParts.join('').replace(/^\n+|\n+$/g, '');
            if (subText) nestedBlocks.push(subText);
          } else {
            serializeCleanDomText(grand, pParts, listDepth);
          }
        }
        const pText = pParts
          .join('')
          .replace(/\r\n/g, '\n')
          .replace(/[ \t]+\n/g, '\n')
          .replace(/\n[ \t]+/g, '\n')
          .replace(/\n{2,}/g, '\n')
          .trim();
        if (pText) leadSegments.push(pText);
        continue;
      }
    }
    serializeCleanDomText(child, inlineBuf, listDepth);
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

function serializeListElement(listEl: HTMLElement, listDepth: number, out: string[]): void {
  const isOrdered = listEl.tagName === 'OL';
  const parsedStart = Number.parseInt(listEl.getAttribute('start') ?? '1', 10);
  let counter = Number.isFinite(parsedStart) && parsedStart > 0 ? parsedStart : 1;

  if (listDepth === 0) out.push('\n');
  for (const child of Array.from(listEl.children)) {
    const childEl = child as HTMLElement;
    if (childEl.tagName === 'LI') {
      if (isOrdered) {
        const valAttr = childEl.getAttribute('value');
        if (valAttr !== null) {
          const explicitVal = Number.parseInt(valAttr, 10);
          if (Number.isFinite(explicitVal) && explicitVal > 0) counter = explicitVal;
        }
      }
      const marker = isOrdered ? `${counter}. ` : '- ';
      serializeListItem(childEl, marker, listDepth, out);
      if (isOrdered) counter += 1;
    } else if (childEl.tagName === 'UL' || childEl.tagName === 'OL') {
      serializeListElement(childEl, listDepth + 1, out);
    } else {
      serializeCleanDomText(childEl, out, listDepth);
    }
  }
  out.push(listDepth === 0 ? '\n\n' : '\n');
}

function serializeCleanDomText(node: Node, out: string[], listDepth = 0): void {
  if (node.nodeType === 3 /* TEXT_NODE */) {
    const val = node.nodeValue ?? '';
    if (val) out.push(val);
    return;
  }
  if (node.nodeType !== 1 /* ELEMENT_NODE */) return;
  const el = node as HTMLElement;
  const tag = el.tagName;

  if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'SVG' || tag === 'NOSCRIPT') {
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
    const label = `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`.trim();
    if (!label || CHROME_BUTTON_LABEL_RE.test(label) || el.closest('.code-block-decoration')) {
      return;
    }
    // Render clickable follow-up suggestion chips cleanly on their own bullet lines
    const chipText = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (chipText) {
      out.push(`\n- ${chipText}\n`);
    }
    return;
  }
  if (tag === 'CODE' && !el.closest('pre')) {
    const inline = (el.textContent ?? '').trim();
    if (inline) {
      out.push(`\`${inline}\``);
    }
    return;
  }
  if (tag === 'UL' || tag === 'OL') {
    serializeListElement(el, listDepth, out);
    return;
  }
  if (tag === 'LI') {
    serializeListItem(el, '- ', listDepth, out);
    out.push('\n');
    return;
  }
  if (/^H[1-6]$/.test(tag)) {
    const level = Number(tag[1]);
    const hParts: string[] = [];
    for (const child of Array.from(el.childNodes)) {
      serializeCleanDomText(child, hParts, listDepth);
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
    serializeTableElement(el, listDepth, out);
    return;
  }
  const calloutKind = detectElementCalloutKind(el);
  if (calloutKind) {
    serializeCalloutElement(el, calloutKind, listDepth, out);
    return;
  }
  if (tag === 'BLOCKQUOTE') {
    serializeBlockquoteElement(el, listDepth, out);
    return;
  }
  if (tag === 'STRONG' || tag === 'B') {
    const inner = serializeInlineChildren(el, listDepth).replace(/\s+/g, ' ').trim();
    if (inner) out.push(`**${inner}**`);
    return;
  }
  if (tag === 'EM' || tag === 'I') {
    const inner = serializeInlineChildren(el, listDepth).replace(/\s+/g, ' ').trim();
    if (inner) out.push(`*${inner}*`);
    return;
  }
  if (tag === 'DEL' || tag === 'S') {
    const inner = serializeInlineChildren(el, listDepth).replace(/\s+/g, ' ').trim();
    if (inner) out.push(`~~${inner}~~`);
    return;
  }
  if (tag === 'A') {
    const href = el.getAttribute('href') ?? '';
    const label = serializeInlineChildren(el, listDepth).replace(/\s+/g, ' ').trim();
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
    trySerializeStepperContainer(el, listDepth, out)
  ) {
    return;
  }

  const isBlock = BLOCK_TAG_NAMES.has(tag);
  if (isBlock) out.push('\n');
  for (const child of Array.from(el.childNodes)) {
    serializeCleanDomText(child, out, listDepth);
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

export function extractAssistantDisplay(
  el: HTMLElement,
  generating: boolean,
  explicitGcbSelectors: readonly string[],
  gcbCodeBlocks: readonly string[],
): AssistantDisplayExtraction {
  const clone = el.cloneNode(true) as HTMLElement;

  // Preserve semantic callout icons (`mat-icon` warning/info/tip/error) BEFORE stripping chrome icons
  tagCalloutHintsBeforeStrip(clone);

  // Strip hidden/accessibility/action chrome and <model-thoughts>
  for (const node of Array.from(clone.querySelectorAll(ASSISTANT_CHROME_SELECTOR))) {
    node.remove();
  }
  // Remove any element hidden via computed CSS on the live DOM that lacks inline display:none
  const liveHiddenCheck = Array.from(el.querySelectorAll<HTMLElement>('mat-progress-spinner, .hidden-el'));
  if (liveHiddenCheck.length > 0) {
    for (const node of Array.from(clone.querySelectorAll<HTMLElement>('.hidden-el'))) {
      node.remove();
    }
  }

  let streamingGcbBlock = false;
  let streamingGcbRaw = '';
  const exactGcbSet = new Set(gcbCodeBlocks.map((b) => normalizeCodeBlockText(b)).filter(Boolean));

  // Inspect structured code-block containers first (Gemini `<code-block>` & AI Studio `<ms-code-block>`)
  const codeContainers = Array.from(clone.querySelectorAll<HTMLElement>('code-block, ms-code-block'));
  for (let i = 0; i < codeContainers.length; i++) {
    const box = codeContainers[i]!;
    if (!box.isConnected || box.closest('blockquote')) continue;
    const codeEl = box.querySelector<HTMLElement>('pre code, pre, code');
    const codeText = normalizeCodeBlockText(codeEl?.textContent ?? '');
    const headerLabel = normalizeCodeBlockText(
      box.querySelector<HTMLElement>('.code-block-decoration span, .code-block-decoration, .language-label')
        ?.textContent ?? '',
    ).toLowerCase();
    const isExplicitGcb = explicitGcbSelectors.some((sel) => box.matches(sel) || Boolean(box.querySelector(sel)));
    const isGenericLabel =
      !headerLabel ||
      headerLabel === 'code snippet' ||
      headerLabel === '代码片段' ||
      headerLabel === 'gcb' ||
      headerLabel === 'json';
    const isLastBox = i === codeContainers.length - 1;

    const isCompleteResults = isStandaloneGcbResultsJson(codeText);
    const isPartialResults = !isCompleteResults && isLikelyGcbResultsJsonPrefix(codeText);
    if (isCompleteResults || isPartialResults) {
      if (generating && isPartialResults) {
        if (!streamingGcbRaw && codeText) streamingGcbRaw = codeText;
        streamingGcbBlock = true;
      }
      box.remove();
      continue;
    }

    const isCompleteGcb = exactGcbSet.has(codeText) || isStandaloneGcbV1Json(codeText);
    const isPartialGcb =
      isExplicitGcb ||
      isLikelyGcbProtocolJsonPrefix(codeText, generating && isGenericLabel) ||
      (generating && isLastBox && isGenericLabel && (codeText === '' || codeText === '{'));

    if (isCompleteGcb || isPartialGcb) {
      if (codeText) streamingGcbRaw = codeText;
      if (generating || !isCompleteGcb) {
        streamingGcbBlock = true;
      }
      box.remove();
      continue;
    }

    // Normal non-GCB code block: replace chrome with clean markdown fence for renderSafeMarkdown
    const langTag =
      headerLabel && headerLabel !== 'code snippet' && headerLabel !== '代码片段'
        ? headerLabel.replace(/[^a-z0-9_+-]/gi, '')
        : '';
    const replacement = el.ownerDocument.createTextNode(`\n\n\`\`\`${langTag}\n${codeText}\n\`\`\`\n\n`);
    box.replaceWith(replacement);
  }

  // Also inspect bare `<pre>` elements not wrapped in `<code-block>`
  const barePres = Array.from(clone.querySelectorAll<HTMLElement>('pre'));
  for (const pre of barePres) {
    if (!pre.isConnected || pre.closest('blockquote')) continue;
    const codeEl = pre.querySelector<HTMLElement>('code') ?? pre;
    const codeText = normalizeCodeBlockText(codeEl.textContent ?? '');
    const isExplicitGcb = explicitGcbSelectors.some((sel) => pre.matches(sel) || Boolean(pre.querySelector(sel)));
    const isCompleteResults = isStandaloneGcbResultsJson(codeText);
    const isPartialResults = !isCompleteResults && isLikelyGcbResultsJsonPrefix(codeText);
    if (isCompleteResults || isPartialResults) {
      if (generating && isPartialResults) {
        if (!streamingGcbRaw && codeText) streamingGcbRaw = codeText;
        streamingGcbBlock = true;
      }
      pre.remove();
      continue;
    }

    const isCompleteGcb = exactGcbSet.has(codeText) || isStandaloneGcbV1Json(codeText);
    const isPartialGcb = isExplicitGcb || isLikelyGcbProtocolJsonPrefix(codeText, generating);

    if (isCompleteGcb || isPartialGcb) {
      if (codeText) streamingGcbRaw = codeText;
      if (generating || !isCompleteGcb) {
        streamingGcbBlock = true;
      }
      pre.remove();
    } else if (codeText) {
      const langCls = codeEl.className.match(/language-([a-z0-9_+-]+)/i)?.[1] ?? '';
      pre.replaceWith(
        el.ownerDocument.createTextNode(`\n\n\`\`\`${langCls}\n${codeText}\n\`\`\`\n\n`),
      );
    }
  }

  const parts: string[] = [];
  serializeCleanDomText(clone, parts, 0);
  const rawSerialized = normalizeSerializedMarkdown(parts.join(''));

  const textFiltered = filterStreamingGcbFence(rawSerialized);
  const cleaned = gcbCodeBlocks.length > 0
    ? stripRenderedGcbBlocks(textFiltered.visibleProse, gcbCodeBlocks)
    : textFiltered.visibleProse;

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
  if (!el.querySelector(THOUGHTS_CONTAINER_SELECTOR)) {
    return (el.textContent ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  }
  const clone = el.cloneNode(true) as HTMLElement;
  for (const node of Array.from(clone.querySelectorAll(THOUGHTS_CONTAINER_SELECTOR))) {
    node.remove();
  }
  return (clone.textContent ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
}

export function deriveConversationKey(pathname: string, search = ''): string {
  const cleaned = pathname.replace(/\/+$/, '') || '/app';
  const appMatch = cleaned.match(/\/app\/([A-Za-z0-9_-]+)/);
  if (appMatch?.[1]) {
    return `conv:${appMatch[1]}`;
  }
  const gemMatch = cleaned.match(/\/gem\/[^/]+\/([A-Za-z0-9_-]+)/);
  if (gemMatch?.[1]) {
    return `conv:${gemMatch[1]}`;
  }
  const params = new URLSearchParams(search);
  const queryConv = params.get('chat') || params.get('c');
  if (queryConv) {
    return `conv:${queryConv}`;
  }
  return 'conv:new';
}

export function computeStableMessageKey(el: HTMLElement, prefix: 'a' | 'u', index: number): string {
  const explicitId =
    el.getAttribute('data-message-id') ||
    el.getAttribute('id') ||
    el.getAttribute('data-turn-id');
  if (explicitId) {
    return `${prefix}:${explicitId}`;
  }
  const textLen = (el.textContent ?? '').trim().length;
  return `${prefix}:idx-${index}:len-${textLen}`;
}

const USER_CHROME_SELECTOR = [
  '.cdk-visually-hidden',
  '.sr-only',
  '.visually-hidden',
  '[class*="screen-reader"]',
  'mat-icon',
  'message-actions',
  '.query-actions',
  '.action-buttons',
  '[hidden]',
  '[aria-hidden="true"]',
].join(', ');

function extractUserText(el: HTMLElement): string {
  if (!el.querySelector(USER_CHROME_SELECTOR)) {
    return (el.textContent ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  }
  const clone = el.cloneNode(true) as HTMLElement;
  for (const node of Array.from(clone.querySelectorAll(USER_CHROME_SELECTOR))) {
    node.remove();
  }
  return (clone.textContent ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
}

const USER_CHROME_BUTTON_RE =
  /^(?:copy|edit|expand|collapse|show more|show less|more|复制|编辑|展开|收起|显示更多|显示更少|更多)$/i;

function serializeUserBlockText(node: Node, out: string[]): void {
  if (node.nodeType === 3) {
    const v = node.nodeValue ?? '';
    if (v) out.push(v);
    return;
  }
  if (node.nodeType !== 1) return;
  const el = node as HTMLElement;
  const tag = el.tagName;
  if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'SVG' || tag === 'NOSCRIPT') return;
  if (tag === 'BR') {
    out.push('\n');
    return;
  }
  if (tag === 'BUTTON') {
    const label = `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`.trim();
    if (!label || USER_CHROME_BUTTON_RE.test(label)) return;
  }
  const isBlock = BLOCK_TAG_NAMES.has(tag);
  if (isBlock) out.push('\n');
  for (const child of Array.from(el.childNodes)) {
    serializeUserBlockText(child, out);
  }
  if (isBlock) out.push('\n');
}

export function extractUserTurnBlockText(el: HTMLElement): string {
  const clone = el.cloneNode(true) as HTMLElement;
  for (const node of Array.from(clone.querySelectorAll(USER_CHROME_SELECTOR))) {
    node.remove();
  }
  const out: string[] = [];
  serializeUserBlockText(clone, out);
  return out
    .join('')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractGeminiAssistantGcbBlocks(el: HTMLElement): string[] {
  const gcbCodeBlocks: string[] = [];
  for (const sel of GEMINI_SELECTORS.gcbCodeBlocks) {
    const blocks = Array.from(el.querySelectorAll<HTMLElement>(sel));
    if (blocks.length > 0) {
      const seenExplicit = new Set<string>();
      for (const block of blocks) {
        if (
          block.closest('blockquote') ||
          isInsideThoughts(block) ||
          isHiddenWithinTurn(block, el)
        ) {
          continue;
        }
        const codeText = normalizeCodeBlockText(block.textContent ?? '');
        if (codeText && !isStandaloneGcbResultsJson(codeText) && !seenExplicit.has(codeText)) {
          seenExplicit.add(codeText);
          gcbCodeBlocks.push(codeText);
        }
      }
      if (gcbCodeBlocks.length > 0) {
        break;
      }
    }
  }
  // Gemini Web renders unknown fence languages (like ```gcb) as generic "Code snippet" blocks
  // without language-gcb attributes. Fallback to detecting standalone GCB/1 JSON code blocks.
  if (gcbCodeBlocks.length === 0) {
    const seen = new Set<string>();
    const genericBlocks = Array.from(
      el.querySelectorAll<HTMLElement>('pre code, code-block pre, code-block code, pre'),
    );
    for (const block of genericBlocks) {
      if (
        block.closest('blockquote') ||
        isInsideThoughts(block) ||
        isHiddenWithinTurn(block, el)
      ) {
        continue;
      }
      if (block.tagName === 'PRE' && block.querySelector('code')) continue;
      const codeText = normalizeCodeBlockText(block.textContent ?? '');
      if (!codeText || seen.has(codeText)) {
        continue;
      }
      if (isStandaloneGcbV1Json(codeText)) {
        seen.add(codeText);
        gcbCodeBlocks.push(codeText);
      }
    }
  }
  return gcbCodeBlocks;
}

export function readConversationTranscript(
  doc: Document,
  locationHref: string,
  documentId: string,
  maxTurns = 200,
): ConversationTranscript {
  const url = new URL(locationHref, 'https://gemini.google.com');
  const route = `${url.pathname}${url.search}`;
  const conversationKey = deriveConversationKey(url.pathname, url.search);

  const userEls = queryAllOrdered(doc, GEMINI_SELECTORS.userMessages);
  const assistantEls = queryAllOrdered(doc, GEMINI_SELECTORS.assistantMessages);
  const lastAssistant = assistantEls.length > 0 ? assistantEls[assistantEls.length - 1]! : null;

  const stopBtn = queryFirstVisible<HTMLButtonElement>(
    doc,
    GEMINI_SELECTORS.stopButtons,
    (btn) =>
      btn.getAttribute('data-gcb-role') === 'stop-button' ||
      !btn.closest('model-response, [data-message-author-role="model"]'),
  );
  const generating = Boolean(
    (stopBtn && !stopBtn.disabled && stopBtn.getAttribute('aria-disabled') !== 'true') ||
      queryFirstVisible(doc, GEMINI_SELECTORS.streamingIndicators) ||
      (lastAssistant &&
        (lastAssistant.getAttribute('data-streaming') === 'true' ||
          lastAssistant.getAttribute('aria-busy') === 'true')),
  );

  const combined: Array<{ role: 'user' | 'assistant'; el: HTMLElement; roleIdx: number }> = [];
  userEls.forEach((el, roleIdx) => combined.push({ role: 'user', el, roleIdx }));
  assistantEls.forEach((el, roleIdx) => combined.push({ role: 'assistant', el, roleIdx }));
  combined.sort((a, b) => {
    if (a.el === b.el) return 0;
    const pos = a.el.compareDocumentPosition(b.el);
    if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
    if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
    return 0;
  });

  const sliced = combined.length > maxTurns ? combined.slice(combined.length - maxTurns) : combined;
  const turns: DomTranscriptTurn[] = [];

  for (let i = 0; i < sliced.length; i += 1) {
    const item = sliced[i]!;
    if (item.role === 'user') {
      const rawText = extractUserTurnBlockText(item.el);
      if (!rawText) continue;
      const classified = classifyDomUserTurn(rawText);
      turns.push({
        role: 'user',
        index: item.roleIdx,
        messageKey: computeStableMessageKey(item.el, 'u', item.roleIdx),
        rawText,
        isInternalGcbEnvelope: classified.isInternalGcbEnvelope,
        extractedUserPrompt: classified.extractedUserPrompt,
        extractedSteeringTexts: classified.extractedSteeringTexts,
      });
    } else {
      // Skip the trailing assistant turn while actively streaming so we don't freeze half-written output
      if (generating && item.el === lastAssistant) {
        continue;
      }
      const gcbCodeBlocks = extractGeminiAssistantGcbBlocks(item.el);
      const rawText = extractAssistantText(item.el);
      const display = extractAssistantDisplay(
        item.el,
        false,
        GEMINI_SELECTORS.gcbCodeBlocks,
        gcbCodeBlocks,
      );
      if (!display.displayProse && gcbCodeBlocks.length === 0 && !rawText) continue;
      turns.push({
        role: 'assistant',
        index: item.roleIdx,
        messageKey: computeStableMessageKey(item.el, 'a', item.roleIdx),
        rawText,
        displayProse: display.displayProse,
        gcbCodeBlocks,
      });
    }
  }

  return {
    route,
    conversationKey,
    documentId,
    generating,
    turns,
  };
}

export function readComposerDraft(doc: Document): string {
  const input = queryFirstVisible<HTMLElement>(doc, GEMINI_SELECTORS.composerInputs);
  if (!input) return '';
  if (input instanceof HTMLTextAreaElement || input instanceof HTMLInputElement) {
    return input.value.trim();
  }
  return (input.textContent ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
}

const RESPONSE_ACTIONS_SELECTOR =
  'message-actions, response-actions, .response-footer, .actions-container-v2';

function hasVisibleResponseActions(el: HTMLElement | null): boolean {
  if (!el) return false;
  const containers = Array.from(el.querySelectorAll<HTMLElement>(RESPONSE_ACTIONS_SELECTOR));
  for (const container of containers) {
    if (isInsideThoughts(container) || isHiddenWithinTurn(container, el)) continue;
    const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('button'));
    if (
      buttons.some(
        (b) =>
          !isHiddenWithinTurn(b, el) &&
          !b.disabled &&
          b.getAttribute('aria-disabled') !== 'true',
      )
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Measures raw character length of reasoning/thought containers inside an assistant turn.
 * Used strictly as a monotonic progress signal for the stream idle watchdog so deep-reasoning
 * turns (e.g. Neon High / Deep Think) do not time out while thought tokens are actively streaming.
 */
export function measureAssistantThoughtsLength(el: HTMLElement | null): number {
  if (!el) return 0;
  const nodes = Array.from(el.querySelectorAll<HTMLElement>(THOUGHTS_CONTAINER_SELECTOR));
  if (nodes.length === 0) return 0;
  let total = 0;
  for (const node of nodes) {
    // Avoid double-counting nested thought containers
    if (node.parentElement?.closest(THOUGHTS_CONTAINER_SELECTOR)) continue;
    total += (node.textContent ?? '').replace(/[\u200B-\u200D\uFEFF\s]+/g, '').length;
  }
  return total;
}

export function readDomSnapshot(
  doc: Document,
  locationHref: string,
  documentId: string,
): ConversationSnapshot {
  const url = new URL(locationHref, 'https://gemini.google.com');
  const route = `${url.pathname}${url.search}`;
  const conversationKey = deriveConversationKey(url.pathname, url.search);

  const assistantEls = queryAllOrdered(doc, GEMINI_SELECTORS.assistantMessages);
  const userEls = queryAllOrdered(doc, GEMINI_SELECTORS.userMessages);

  const lastAssistant = assistantEls.length > 0 ? assistantEls[assistantEls.length - 1]! : null;
  const lastUser = userEls.length > 0 ? userEls[userEls.length - 1]! : null;

  const assistantMessageKey = lastAssistant
    ? computeStableMessageKey(lastAssistant, 'a', assistantEls.length - 1)
    : null;
  const userMessageKey = lastUser
    ? computeStableMessageKey(lastUser, 'u', userEls.length - 1)
    : null;

  const text = lastAssistant ? extractAssistantText(lastAssistant) : '';

  const gcbCodeBlocks = lastAssistant ? extractGeminiAssistantGcbBlocks(lastAssistant) : [];

  const stopBtn = queryFirstVisible<HTMLButtonElement>(
    doc,
    GEMINI_SELECTORS.stopButtons,
    (btn) =>
      btn.getAttribute('data-gcb-role') === 'stop-button' ||
      !btn.closest('model-response, [data-message-author-role="model"]'),
  );
  const stopGeneratingActive = Boolean(
    stopBtn && !stopBtn.disabled && stopBtn.getAttribute('aria-disabled') !== 'true',
  );
  const cloudToolBusy = Boolean(
    lastAssistant &&
      queryFirstVisible(
        lastAssistant,
        GEMINI_SELECTORS.cloudConnectorBusyIndicators,
        (el) => !isInsideThoughts(el),
      ),
  );
  const assistantAriaBusy = Boolean(
    lastAssistant &&
      (lastAssistant.getAttribute('aria-busy') === 'true' ||
        queryFirstVisible(lastAssistant, ['[aria-busy="true"]'], (el) => !isInsideThoughts(el))),
  );
  const busyIndicator = Boolean(
    queryFirstVisible(doc, GEMINI_SELECTORS.streamingIndicators) ||
      (lastAssistant && lastAssistant.getAttribute('data-streaming') === 'true') ||
      assistantAriaBusy ||
      cloudToolBusy,
  );
  const generating = stopGeneratingActive || busyIndicator;

  let nativeConfirmationPending: string | null = null;
  if (lastAssistant) {
    const confirmCard = queryFirstVisible<HTMLElement>(
      lastAssistant,
      GEMINI_SELECTORS.nativeConnectorConfirmCards,
      (el) => !isInsideThoughts(el),
    );
    if (confirmCard) {
      const enabledButtons = Array.from(confirmCard.querySelectorAll<HTMLButtonElement>('button')).filter(
        (b) => !b.disabled,
      );
      if (enabledButtons.length > 0) {
        const rawSummary = (confirmCard.textContent ?? '').replace(/\s+/g, ' ').trim();
        nativeConfirmationPending = rawSummary.slice(0, 160) || 'Gemini 云端连接器请求操作确认';
      }
    }
  }

  const composerEl = queryFirstVisible<HTMLElement>(doc, GEMINI_SELECTORS.composerInputs);
  const composerReady = Boolean(composerEl);
  const draft = composerEl
    ? composerEl instanceof HTMLTextAreaElement || composerEl instanceof HTMLInputElement
      ? composerEl.value.trim()
      : (composerEl.textContent ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').trim()
    : '';
  const lastUserText = lastUser ? extractUserText(lastUser) : '';

  let error: string | null = null;
  let platformBlocked = false;
  for (const sel of GEMINI_SELECTORS.platformAlertBanners) {
    const alerts = Array.from(doc.querySelectorAll<HTMLElement>(sel));
    for (const alertEl of alerts) {
      if (isInsideGcbUi(alertEl) || !isElementVisible(alertEl)) continue;
      const msg = (alertEl.textContent ?? '').trim();
      if (!msg) continue;
      error = msg;
      const lower = msg.toLowerCase();
      if (PLATFORM_BLOCK_KEYWORDS.some((kw) => lower.includes(kw))) {
        platformBlocked = true;
      }
    }
  }

  const display = lastAssistant
    ? extractAssistantDisplay(lastAssistant, generating, GEMINI_SELECTORS.gcbCodeBlocks, gcbCodeBlocks)
    : { displayProse: '', streamingGcbBlock: false, streamingGcbRaw: undefined };
  const hasResponseActions = hasVisibleResponseActions(lastAssistant);
  const thinkingTextLength = measureAssistantThoughtsLength(lastAssistant);

  return {
    route,
    conversationKey,
    assistantMessageKey,
    userMessageKey,
    assistantTurnCount: assistantEls.length,
    userTurnCount: userEls.length,
    text,
    gcbCodeBlocks,
    displayProse: display.displayProse,
    hasResponseActions,
    streamingGcbBlock: display.streamingGcbBlock,
    streamingGcbRaw: display.streamingGcbRaw,
    thinkingTextLength,
    generating,
    cloudToolBusy,
    nativeConfirmationPending,
    draft,
    composerReady,
    lastUserText,
    error,
    platformBlocked,
    documentId,
  };
}
