export type GeminiUsageLimitKind = 'weekly' | 'current' | 'other';

export interface GeminiUsageLimitItem {
  id: string;
  kind: GeminiUsageLimitKind;
  /** Display label shown in the Usage panel (e.g. "Current usage", "Weekly limit", "5h limit"). */
  label: string;
  /** Original label parsed from gemini.google.com/usage. */
  rawLabel: string;
  /** Remaining quota percentage in 0..100. */
  remainingPercent: number;
  /** Used quota percentage in 0..100. */
  usedPercent: number;
  /** Raw reset text scraped from the page (e.g. "Resets at 21:29", "Resets on 15 Dec at 12:29"). */
  resetText: string | null;
  /** Best-effort UTC epoch ms parsed from resetText for live countdown rendering. */
  resetsAtMs?: number | null;
}

export interface GeminiUsageSnapshot {
  sourceUrl: string;
  /** Subscription tier badge if visible on the page (e.g. "ULTRA", "PRO"). */
  planBadge?: string | null;
  /** Page-reported freshness label (e.g. "Updated just now", "Updated 2 min ago"). */
  pageUpdatedText?: string | null;
  /** Extra usage toggle status if visible (e.g. "Off", "On"). */
  extraUsageStatus?: string | null;
  items: GeminiUsageLimitItem[];
  fetchedAtMs: number;
  status: 'ok' | 'unauthenticated' | 'error';
  error?: string | null;
}

export interface UsagePageReadResult {
  ready: boolean;
  snapshot: GeminiUsageSnapshot;
}

const MONTH_INDEX: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

const GCB_UI_SELECTOR = '[data-gcb-ui], #gcb-inpage-host, [id^="gcb-"]';
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'SVG', 'MAT-ICON']);
const BLOCK_TAGS = new Set([
  'ADDRESS',
  'ARTICLE',
  'ASIDE',
  'BLOCKQUOTE',
  'BR',
  'BUTTON',
  'DD',
  'DETAILS',
  'DIALOG',
  'DIV',
  'DL',
  'DT',
  'FIELDSET',
  'FIGCAPTION',
  'FIGURE',
  'FOOTER',
  'FORM',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'HEADER',
  'HR',
  'LABEL',
  'LI',
  'MAIN',
  'NAV',
  'OL',
  'P',
  'PRE',
  'SECTION',
  'SUMMARY',
  'TABLE',
  'TBODY',
  'TD',
  'TFOOT',
  'TH',
  'THEAD',
  'TR',
  'UL',
]);

function clampPercent(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.max(0, Math.min(100, Math.round(val)));
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\u00a0/g, ' ').replace(/[ \t]+/g, ' ').trim();
}

function isUsagePercentLine(line: string): { usedPercent: number; remainingPercent: number } | null {
  const usedMatch =
    line.match(/(\d{1,3}(?:\.\d+)?)\s*%\s*(?:used|已使用|已用)/i) ??
    line.match(/(?:已使用|已用)\s*(\d{1,3}(?:\.\d+)?)\s*%/i);
  if (usedMatch?.[1]) {
    const used = clampPercent(Number.parseFloat(usedMatch[1]));
    return { usedPercent: used, remainingPercent: clampPercent(100 - used) };
  }
  const leftMatch =
    line.match(/(\d{1,3}(?:\.\d+)?)\s*%\s*(?:left|remaining|剩余)/i) ??
    line.match(/(?:剩余)\s*(\d{1,3}(?:\.\d+)?)\s*%/i);
  if (leftMatch?.[1]) {
    const remaining = clampPercent(Number.parseFloat(leftMatch[1]));
    return { usedPercent: clampPercent(100 - remaining), remainingPercent: remaining };
  }
  return null;
}

function isResetLine(line: string): boolean {
  return /^(?:resets?\b|重置|将于.*重置)/i.test(line);
}

function extractInlineResetText(line: string): string | null {
  const m = line.match(/((?:resets?\s+(?:at|on|in)\b[^%\r\n]*)|(?:将于[^%\r\n]*重置)|(?:重置[^%\r\n]*))/i);
  return m?.[1] ? normalizeWhitespace(m[1]) : null;
}

function classifyLimitLabel(rawLabel: string): { kind: GeminiUsageLimitKind; label: string } {
  const lower = rawLabel.toLowerCase();
  if (/weekly|每周|周限额|本周/.test(lower)) {
    return { kind: 'weekly', label: 'Weekly limit' };
  }
  if (/^5\s*h(?:our)?\s*limit$/i.test(rawLabel) || /5\s*小时|5h\s*limit/i.test(lower)) {
    return { kind: 'current', label: '5h limit' };
  }
  if (/current\s*usage|当前用量|当前使用|短期|daily|每日|hourly/i.test(lower)) {
    return { kind: 'current', label: rawLabel };
  }
  return { kind: 'other', label: rawLabel };
}

function cleanLabelText(raw: string): string {
  return normalizeWhitespace(
    raw
      .replace(/(\d{1,3}(?:\.\d+)?)\s*%\s*(?:used|left|remaining|已使用|已用|剩余)/gi, '')
      .replace(/(?:已使用|已用|剩余)\s*(\d{1,3}(?:\.\d+)?)\s*%/gi, '')
      .replace(/(?:resets?\s+(?:at|on|in)\b[^%\r\n]*)/gi, '')
      .replace(/[\u24d8\u2139ⓘℹ️]+/g, '')
      .replace(/\b(?:info_outline|info|help_outline|help)\b$/i, ''),
  );
}

function parseHourMinute(hourStr: string, minStr: string, meridiem?: string): { hour: number; minute: number } | null {
  let hour = Number.parseInt(hourStr, 10);
  const minute = Number.parseInt(minStr, 10);
  if (!Number.isFinite(hour) || !Number.isFinite(minute) || minute < 0 || minute > 59) {
    return null;
  }
  if (meridiem) {
    const m = meridiem.toLowerCase();
    if (hour < 1 || hour > 12) return null;
    if (m === 'pm' && hour < 12) hour += 12;
    if (m === 'am' && hour === 12) hour = 0;
  } else if (hour < 0 || hour > 23) {
    return null;
  }
  return { hour, minute };
}

/**
 * Parses common Gemini usage reset timestamps into epoch ms relative to `nowMs`:
 * - "Resets in 3d 21h" / "Resets in 2h 1m"
 * - "Resets at 21:29" / "Resets at 11:29 AM"
 * - "Resets on 15 Dec at 12:29" / "Resets on Dec 15 at 12:29"
 * - "12月15日 12:29 重置" / "将于 11:29 重置"
 */
export function parseResetTimeMs(resetText: string | null | undefined, nowMs = Date.now()): number | null {
  if (!resetText) return null;
  const text = normalizeWhitespace(resetText);
  if (!text) return null;

  const relMatch = text.match(
    /(?:resets?\s+in|将在)\s*(?:(\d+)\s*(?:d|day|days|天))?\s*(?:(\d+)\s*(?:h|hr|hrs|hour|hours|小时))?\s*(?:(\d+)\s*(?:m|min|mins|minute|minutes|分钟))?/i,
  );
  if (relMatch && (relMatch[1] || relMatch[2] || relMatch[3])) {
    const days = relMatch[1] ? Number.parseInt(relMatch[1], 10) : 0;
    const hours = relMatch[2] ? Number.parseInt(relMatch[2], 10) : 0;
    const mins = relMatch[3] ? Number.parseInt(relMatch[3], 10) : 0;
    const deltaMs = ((days * 24 + hours) * 60 + mins) * 60_000;
    if (deltaMs > 0) return nowMs + deltaMs;
  }

  const now = new Date(nowMs);

  const dayMonthMatch = text.match(
    /\b(\d{1,2})\s+([A-Za-z]{3,9})(?:,?\s*(\d{4}))?(?:\s*(?:at|,)\s*|\s+)(\d{1,2}):(\d{2})(?:\s*(am|pm))?\b/i,
  );
  const monthDayMatch = dayMonthMatch
    ? null
    : text.match(
        /\b([A-Za-z]{3,9})\s+(\d{1,2})(?:,?\s*(\d{4}))?(?:\s*(?:at|,)\s*|\s+)(\d{1,2}):(\d{2})(?:\s*(am|pm))?\b/i,
      );

  if (dayMonthMatch || monthDayMatch) {
    const dayStr = dayMonthMatch ? dayMonthMatch[1] : monthDayMatch?.[2];
    const monthStr = dayMonthMatch ? dayMonthMatch[2] : monthDayMatch?.[1];
    const yearStr = dayMonthMatch ? dayMonthMatch[3] : monthDayMatch?.[3];
    const hourStr = dayMonthMatch ? dayMonthMatch[4] : monthDayMatch?.[4];
    const minStr = dayMonthMatch ? dayMonthMatch[5] : monthDayMatch?.[5];
    const meridiemStr = dayMonthMatch ? dayMonthMatch[6] : monthDayMatch?.[6];
    const day = dayStr ? Number.parseInt(dayStr, 10) : NaN;
    const monthKey = monthStr ? monthStr.toLowerCase() : '';
    const hm = hourStr && minStr ? parseHourMinute(hourStr, minStr, meridiemStr) : null;
    const month = MONTH_INDEX[monthKey];
    if (month !== undefined && hm && day >= 1 && day <= 31) {
      const year = yearStr ? Number.parseInt(yearStr, 10) : now.getFullYear();
      let candidate = new Date(year, month, day, hm.hour, hm.minute, 0, 0).getTime();
      if (!yearStr && candidate < nowMs - 12 * 3600_000) {
        candidate = new Date(year + 1, month, day, hm.hour, hm.minute, 0, 0).getTime();
      }
      return candidate;
    }
  }

  const zhDateMatch = text.match(/(\d{1,2})\s*月\s*(\d{1,2})\s*日.*?(\d{1,2}):(\d{2})/);
  if (zhDateMatch?.[1] && zhDateMatch[2] && zhDateMatch[3] && zhDateMatch[4]) {
    const month = Number.parseInt(zhDateMatch[1], 10) - 1;
    const day = Number.parseInt(zhDateMatch[2], 10);
    const hm = parseHourMinute(zhDateMatch[3], zhDateMatch[4]);
    if (month >= 0 && month <= 11 && day >= 1 && day <= 31 && hm) {
      let candidate = new Date(now.getFullYear(), month, day, hm.hour, hm.minute, 0, 0).getTime();
      if (candidate < nowMs - 12 * 3600_000) {
        candidate = new Date(now.getFullYear() + 1, month, day, hm.hour, hm.minute, 0, 0).getTime();
      }
      return candidate;
    }
  }

  const timeOnlyMatch = text.match(/(?:at|于|在)?\s*(\d{1,2}):(\d{2})(?:\s*(am|pm))?\b/i);
  if (timeOnlyMatch?.[1] && timeOnlyMatch[2]) {
    const hm = parseHourMinute(timeOnlyMatch[1], timeOnlyMatch[2], timeOnlyMatch[3]);
    if (hm) {
      let candidate = new Date(
        now.getFullYear(),
        now.getMonth(),
        now.getDate(),
        hm.hour,
        hm.minute,
        0,
        0,
      ).getTime();
      if (candidate <= nowMs - 60_000) {
        candidate += 24 * 3600_000;
      }
      return candidate;
    }
  }

  return null;
}

/**
 * Formats a reset line into concise countdown style:
 * "Resets in 3d 21h", "Resets in 2h 1m", "Resets in 14m", falling back to raw text.
 */
export function formatUsageResetCountdown(
  item: Pick<GeminiUsageLimitItem, 'resetText' | 'resetsAtMs'>,
  nowMs = Date.now(),
): string {
  const targetMs = item.resetsAtMs ?? parseResetTimeMs(item.resetText, nowMs);
  if (typeof targetMs === 'number' && Number.isFinite(targetMs)) {
    const diffMs = targetMs - nowMs;
    if (diffMs <= 60_000 && diffMs >= -60_000) {
      return 'Resets soon';
    }
    if (diffMs > 60_000) {
      const totalMinutes = Math.max(1, Math.ceil(diffMs / 60_000));
      const days = Math.floor(totalMinutes / (24 * 60));
      const hours = Math.floor((totalMinutes % (24 * 60)) / 60);
      const minutes = totalMinutes % 60;
      if (days > 0) {
        return hours > 0 ? `Resets in ${days}d ${hours}h` : `Resets in ${days}d`;
      }
      if (hours > 0) {
        return minutes > 0 ? `Resets in ${hours}h ${minutes}m` : `Resets in ${hours}h`;
      }
      return `Resets in ${minutes}m`;
    }
  }
  return item.resetText?.trim() || '';
}

function sortUsageItems(items: GeminiUsageLimitItem[]): GeminiUsageLimitItem[] {
  const rank = (kind: GeminiUsageLimitKind): number => {
    if (kind === 'current') return 0;
    if (kind === 'weekly') return 1;
    return 2;
  };
  return [...items].sort((a, b) => rank(a.kind) - rank(b.kind));
}

function isNoiseLine(line: string): boolean {
  return (
    !line ||
    /^usage limits?$/i.test(line) ||
    /^your plan/i.test(line) ||
    /^learn more$/i.test(line) ||
    /^updated\b/i.test(line) ||
    /^upgrade$/i.test(line) ||
    /^get \d+x/i.test(line) ||
    /^usage settings$/i.test(line) ||
    /^extra usage$/i.test(line) ||
    /^(?:ultra|pro|plus|free|advanced)$/i.test(line) ||
    /^(?:info|info_outline|help|help_outline|chevron_right|open_in_new|arrow_forward)$/i.test(line) ||
    /^gcb\s*主工作台$/i.test(line)
  );
}

function isCandidateLabelLine(line: string): boolean {
  const cleaned = cleanLabelText(line);
  return Boolean(
    cleaned &&
      !isUsagePercentLine(cleaned) &&
      !isResetLine(cleaned) &&
      !isNoiseLine(cleaned),
  );
}

/**
 * Pure text parser for `https://gemini.google.com/usage` page text.
 */
export function parseGeminiUsageText(
  rawText: string,
  opts?: { sourceUrl?: string; nowMs?: number },
): GeminiUsageSnapshot {
  const nowMs = opts?.nowMs ?? Date.now();
  const sourceUrl = opts?.sourceUrl ?? 'https://gemini.google.com/usage';
  const lines = rawText
    .split(/\r?\n/)
    .map((line) => normalizeWhitespace(line))
    .filter(Boolean);

  let planBadge: string | null = null;
  let pageUpdatedText: string | null = null;
  let extraUsageStatus: string | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line) continue;
    if (!planBadge) {
      const headingBadge = line.match(/^usage limits?\s*(ultra|pro|plus|advanced|free)$/i);
      if (headingBadge?.[1]) {
        planBadge = headingBadge[1].toUpperCase();
      } else if (/^usage limits?$/i.test(line) && i + 1 < lines.length) {
        const next = lines[i + 1];
        if (next && /^(ultra|pro|plus|advanced|free)$/i.test(next)) {
          planBadge = next.toUpperCase();
        }
      }
    }
    if (!pageUpdatedText && /^(?:updated\b|更新于|已更新)/i.test(line)) {
      pageUpdatedText = line;
    }
    if (!extraUsageStatus && /^extra usage$/i.test(line) && i + 1 < lines.length) {
      const rawNext = lines[i + 1];
      const next = rawNext ? rawNext.replace(/[>›]+$/g, '').trim() : '';
      if (/^(on|off|开启|关闭)$/i.test(next)) {
        extraUsageStatus = next;
      }
    }
  }

  const items: GeminiUsageLimitItem[] = [];
  const seenIds = new Set<string>();
  const claimedResetIndices = new Set<number>();

  for (let i = 0; i < lines.length; i += 1) {
    const currentLine = lines[i];
    if (!currentLine) continue;
    const pct = isUsagePercentLine(currentLine);
    if (!pct) continue;

    let rawLabel = cleanLabelText(currentLine);
    let labelIdx = i;
    if (!rawLabel || isResetLine(rawLabel) || isNoiseLine(rawLabel)) {
      rawLabel = '';
      for (let back = 1; back <= 3 && i - back >= 0; back += 1) {
        const idx = i - back;
        const prevLine = lines[idx];
        if (!prevLine) continue;
        if (isUsagePercentLine(prevLine)) break;
        if (isResetLine(prevLine)) continue;
        const candidate = cleanLabelText(prevLine);
        if (candidate && !isResetLine(candidate) && !isNoiseLine(candidate)) {
          rawLabel = candidate;
          labelIdx = idx;
          break;
        }
      }
    }
    if (!rawLabel) continue;

    let resetText: string | null = extractInlineResetText(currentLine);

    // Prefer reset text that appears between labelIdx and the percent line (e.g. Weekly limit / Resets on ... / 2% used)
    if (!resetText && labelIdx < i) {
      for (let idx = labelIdx + 1; idx < i; idx += 1) {
        const candidate = lines[idx];
        if (candidate && !claimedResetIndices.has(idx) && isResetLine(candidate)) {
          resetText = candidate;
          claimedResetIndices.add(idx);
          break;
        }
      }
    }

    // Otherwise scan forward up to 2 lines, stopping at the next item's label or percent line
    if (!resetText) {
      for (let step = 1; step <= 2 && i + step < lines.length; step += 1) {
        const idx = i + step;
        const candidate = lines[idx];
        if (!candidate) continue;
        if (isUsagePercentLine(candidate)) break;
        if (isResetLine(candidate) && !claimedResetIndices.has(idx)) {
          resetText = candidate;
          claimedResetIndices.add(idx);
          break;
        }
        if (isCandidateLabelLine(candidate)) break;
      }
    }

    // Final fallback: immediately preceding unclaimed reset line
    if (!resetText && i - 1 >= 0 && !claimedResetIndices.has(i - 1)) {
      const prev = lines[i - 1];
      if (prev && isResetLine(prev)) {
        resetText = prev;
        claimedResetIndices.add(i - 1);
      }
    }

    const classified = classifyLimitLabel(rawLabel);
    const id = `${classified.kind}:${classified.label.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
    if (seenIds.has(id)) continue;
    seenIds.add(id);

    items.push({
      id,
      kind: classified.kind,
      label: classified.label,
      rawLabel,
      usedPercent: pct.usedPercent,
      remainingPercent: pct.remainingPercent,
      resetText,
      resetsAtMs: parseResetTimeMs(resetText, nowMs),
    });
  }

  const sorted = sortUsageItems(items);

  if (sorted.length === 0) {
    const joined = lines.join(' ');
    if (/sign in|log in|登录/i.test(joined) && !/usage limits/i.test(joined)) {
      return {
        sourceUrl,
        planBadge,
        pageUpdatedText,
        extraUsageStatus,
        items: [],
        fetchedAtMs: nowMs,
        status: 'unauthenticated',
        error: '请先在浏览器中登录 Gemini 账号后再刷新使用量',
      };
    }
  }

  return {
    sourceUrl,
    planBadge,
    pageUpdatedText,
    extraUsageStatus,
    items: sorted,
    fetchedAtMs: nowMs,
    status: sorted.length > 0 ? 'ok' : 'error',
    error: sorted.length > 0 ? null : '暂未在 Gemini Usage 页面检测到用量数据',
  };
}

function isHiddenElement(el: HTMLElement): boolean {
  if (el.hidden || el.getAttribute('aria-hidden') === 'true') {
    return true;
  }
  const styleAttr = el.style;
  if (styleAttr?.display === 'none' || styleAttr?.visibility === 'hidden') {
    return true;
  }
  const win = el.ownerDocument?.defaultView;
  if (win && typeof win.getComputedStyle === 'function' && el.isConnected) {
    try {
      const cs = win.getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility === 'hidden') {
        return true;
      }
    } catch {
      // Ignore computedStyle errors
    }
  }
  return false;
}

function isBlockLikeElement(el: HTMLElement): boolean {
  const tag = el.tagName.toUpperCase();
  if (BLOCK_TAGS.has(tag) || tag.includes('-')) {
    return true;
  }
  const win = el.ownerDocument?.defaultView;
  if (win && typeof win.getComputedStyle === 'function' && el.isConnected) {
    try {
      const display = win.getComputedStyle(el).display;
      if (
        display === 'block' ||
        display === 'flex' ||
        display === 'grid' ||
        display === 'list-item' ||
        display.startsWith('table')
      ) {
        return true;
      }
    } catch {
      // Ignore computedStyle errors
    }
  }
  return false;
}

function walkLiveDomToText(root: HTMLElement): string {
  const parts: string[] = [];

  const pushBreak = () => {
    if (parts.length > 0 && parts[parts.length - 1] !== '\n') {
      parts.push('\n');
    }
  };

  const pushSpace = () => {
    const last = parts[parts.length - 1];
    if (last && !/[\s\n]$/.test(last)) {
      parts.push(' ');
    }
  };

  const visit = (node: Node) => {
    if (node.nodeType === 3) {
      const text = node.textContent?.replace(/\s+/g, ' ') ?? '';
      if (text.trim()) {
        parts.push(text.trim());
      }
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as HTMLElement;
    const tag = el.tagName.toUpperCase();
    if (SKIP_TAGS.has(tag)) return;
    if (el.matches?.(GCB_UI_SELECTOR)) return;
    if (isHiddenElement(el)) return;

    const block = isBlockLikeElement(el);
    if (block) {
      pushBreak();
    } else {
      pushSpace();
    }

    if (tag === 'BR') {
      pushBreak();
      return;
    }

    if (el.shadowRoot) {
      for (const child of Array.from(el.shadowRoot.childNodes)) {
        visit(child);
      }
    }
    for (const child of Array.from(el.childNodes)) {
      visit(child);
    }

    if (block) {
      pushBreak();
    } else {
      pushSpace();
    }
  };

  visit(root);
  return parts.join('');
}

function extractLiveElementText(root: HTMLElement): string {
  // On a live, connected DOM node with no GCB UI descendants, native innerText accurately
  // preserves CSS layout line breaks (flex/grid/block). Detached clones lose layout breaks.
  const hasGcbUi = Boolean(root.querySelector?.(GCB_UI_SELECTOR));
  if (root.isConnected && !hasGcbUi && typeof root.innerText === 'string') {
    const liveInner = root.innerText.trim();
    if (liveInner.includes('\n')) {
      return liveInner;
    }
  }
  return walkLiveDomToText(root).trim();
}

/**
 * Reads usage limits directly from the live `https://gemini.google.com/usage` DOM.
 */
export function readGeminiUsageFromDocument(
  doc: Document,
  currentUrl: string,
  nowMs = Date.now(),
): UsagePageReadResult {
  let host = '';
  try {
    host = new URL(currentUrl).hostname;
  } catch {
    // Ignore malformed URL
  }
  if (host && host !== 'gemini.google.com') {
    return {
      ready: true,
      snapshot: {
        sourceUrl: currentUrl,
        items: [],
        fetchedAtMs: nowMs,
        status: 'unauthenticated',
        error: '当前页面已跳转至登录页，请先登录 Gemini 账号',
      },
    };
  }

  const mainRoot = doc.querySelector<HTMLElement>('main, [role="main"]');
  let snapshot: GeminiUsageSnapshot | null = null;

  if (mainRoot) {
    snapshot = parseGeminiUsageText(extractLiveElementText(mainRoot), {
      sourceUrl: currentUrl,
      nowMs,
    });
  }

  const fallbackRoot = doc.body ?? doc.documentElement;
  if ((!snapshot || snapshot.items.length === 0) && fallbackRoot && fallbackRoot !== mainRoot) {
    const fallbackSnap = parseGeminiUsageText(extractLiveElementText(fallbackRoot), {
      sourceUrl: currentUrl,
      nowMs,
    });
    if (!snapshot || fallbackSnap.items.length > snapshot.items.length || fallbackSnap.status === 'unauthenticated') {
      snapshot = fallbackSnap;
    }
  }

  const finalSnap =
    snapshot ??
    parseGeminiUsageText('', {
      sourceUrl: currentUrl,
      nowMs,
    });
  const ready = finalSnap.status === 'ok' || finalSnap.status === 'unauthenticated';
  return { ready, snapshot: finalSnap };
}
