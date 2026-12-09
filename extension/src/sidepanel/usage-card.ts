import {
  formatUsageResetCountdown,
  GeminiUsageLimitItem,
  GeminiUsageSnapshot,
} from '../adapter/usage-reader';

const SVG_NS = 'http://www.w3.org/2000/svg';

export interface UsageCardOptions {
  usage?: GeminiUsageSnapshot | null;
  refreshing?: boolean;
  nowMs?: number;
  onRefresh?: () => void;
  onOpenUsagePage?: () => void;
}

function createSvgEl<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string>,
): SVGElementTagNameMap[K] {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    node.setAttribute(k, v);
  }
  return node;
}

function createRefreshIconSvg(): SVGSVGElement {
  const svg = createSvgEl('svg', {
    viewBox: '0 0 16 16',
    width: '14',
    height: '14',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.7',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  });
  svg.appendChild(
    createSvgEl('path', {
      d: 'M13.5 8a5.5 5.5 0 1 1-1.45-3.73L13.5 5.75',
    }),
  );
  svg.appendChild(
    createSvgEl('polyline', {
      points: '13.5 2.5 13.5 5.75 10.25 5.75',
    }),
  );
  return svg;
}

function resolveUsageTone(remainingPercent: number): 'ok' | 'warn' | 'low' {
  if (remainingPercent <= 10) return 'low';
  if (remainingPercent <= 25) return 'warn';
  return 'ok';
}

function createProgressRingSvg(remainingPercent: number): SVGSVGElement {
  const clamped = Math.max(0, Math.min(100, Math.round(remainingPercent)));
  const radius = 8.5;
  const circumference = 2 * Math.PI * radius;
  const dashOffset = circumference * (1 - clamped / 100);

  const svg = createSvgEl('svg', {
    viewBox: '0 0 22 22',
    width: '18',
    height: '18',
    class: `gcb-usage-ring tone-${resolveUsageTone(clamped)}`,
    'aria-hidden': 'true',
  });

  svg.appendChild(
    createSvgEl('circle', {
      cx: '11',
      cy: '11',
      r: String(radius),
      class: 'gcb-usage-ring-track',
    }),
  );

  if (clamped > 0) {
    svg.appendChild(
      createSvgEl('circle', {
        cx: '11',
        cy: '11',
        r: String(radius),
        class: 'gcb-usage-ring-fill',
        'stroke-dasharray': circumference.toFixed(2),
        'stroke-dashoffset': dashOffset.toFixed(2),
      }),
    );
  }

  return svg;
}

function formatUpdatedMeta(usage: GeminiUsageSnapshot, nowMs: number): string {
  const diffSec = Math.max(0, Math.floor((nowMs - usage.fetchedAtMs) / 1000));
  if (diffSec < 15) return '刚刚更新';
  if (diffSec < 60) return `${diffSec}s 前更新`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m 前更新`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h 前更新`;
  return new Date(usage.fetchedAtMs).toLocaleTimeString();
}

function createUsageRow(item: GeminiUsageLimitItem, nowMs: number): HTMLElement {
  const tone = resolveUsageTone(item.remainingPercent);
  const usedClamped = Math.max(0, Math.min(100, Math.round(item.usedPercent)));

  const box = document.createElement('div');
  box.className = 'gcb-usage-item-box';
  box.dataset.testid = `usage-item-${item.kind}`;
  const rawHint = [
    `${item.label}: ${item.usedPercent}% used (${item.remainingPercent}% left)`,
    item.resetText ?? '',
  ]
    .filter(Boolean)
    .join(' · ');
  if (rawHint) {
    box.title = rawHint;
  }

  const topRow = document.createElement('div');
  topRow.className = 'gcb-usage-item-top';

  const labelEl = document.createElement('div');
  labelEl.className = 'gcb-usage-item-label';
  labelEl.textContent = item.label;

  const stats = document.createElement('div');
  stats.className = 'gcb-usage-item-stats';

  const usedEl = document.createElement('span');
  usedEl.className = 'gcb-usage-item-used';
  usedEl.dataset.testid = 'usage-item-used';
  usedEl.textContent = `${item.usedPercent}% used`;

  const leftPctEl = document.createElement('span');
  leftPctEl.className = 'gcb-usage-item-pct';
  leftPctEl.dataset.testid = 'usage-item-pct';
  leftPctEl.textContent = `${item.remainingPercent}% left`;

  stats.append(usedEl, leftPctEl, createProgressRingSvg(item.remainingPercent));
  topRow.append(labelEl, stats);
  box.appendChild(topRow);

  // Horizontal progress bar mirroring gemini.google.com/usage
  const barTrack = document.createElement('div');
  barTrack.className = 'gcb-usage-bar-track';
  barTrack.setAttribute('role', 'progressbar');
  barTrack.setAttribute('aria-valuenow', String(usedClamped));
  barTrack.setAttribute('aria-valuemin', '0');
  barTrack.setAttribute('aria-valuemax', '100');
  barTrack.setAttribute('aria-label', `${item.label} ${usedClamped}% used`);

  const barFill = document.createElement('div');
  barFill.className = `gcb-usage-bar-fill tone-${tone}`;
  barFill.dataset.testid = 'usage-item-bar-fill';
  barFill.style.width = `${usedClamped}%`;
  barTrack.appendChild(barFill);
  box.appendChild(barTrack);

  const rawReset = item.resetText?.trim() || '';
  const countdown = formatUsageResetCountdown(item, nowMs);
  if (rawReset || countdown) {
    const resetRow = document.createElement('div');
    resetRow.className = 'gcb-usage-item-reset-row';

    const primaryReset = document.createElement('span');
    primaryReset.className = 'gcb-usage-item-reset';
    primaryReset.dataset.testid = 'usage-item-reset';
    primaryReset.textContent = rawReset || countdown;
    resetRow.appendChild(primaryReset);

    if (rawReset && countdown && countdown.toLowerCase() !== rawReset.toLowerCase()) {
      const countdownEl = document.createElement('span');
      countdownEl.className = 'gcb-usage-item-countdown';
      countdownEl.dataset.testid = 'usage-item-countdown';
      countdownEl.textContent = countdown;
      resetRow.appendChild(countdownEl);
    }
    box.appendChild(resetRow);
  }

  return box;
}

export function renderUsageCard(opts: UsageCardOptions): HTMLElement {
  const nowMs = opts.nowMs ?? Date.now();
  const usage = opts.usage ?? null;
  const refreshing = Boolean(opts.refreshing);

  const card = document.createElement('section');
  card.className = 'gcb-card gcb-usage-card';
  card.dataset.testid = 'card-usage';

  const header = document.createElement('div');
  header.className = 'gcb-usage-header';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'gcb-usage-title-wrap';
  const titleEl = document.createElement('span');
  titleEl.className = 'gcb-usage-kicker';
  titleEl.textContent = 'Usage';
  titleWrap.appendChild(titleEl);

  if (usage?.planBadge) {
    const badge = document.createElement('span');
    badge.className = 'gcb-usage-plan-badge';
    badge.dataset.testid = 'usage-plan-badge';
    badge.textContent = usage.planBadge;
    titleWrap.appendChild(badge);
  }

  if (usage?.fetchedAtMs) {
    const updatedEl = document.createElement('span');
    updatedEl.className = 'gcb-usage-updated';
    updatedEl.dataset.testid = 'usage-updated-at';
    updatedEl.textContent = formatUpdatedMeta(usage, nowMs);
    if (usage.pageUpdatedText) {
      updatedEl.title = usage.pageUpdatedText;
    }
    titleWrap.appendChild(updatedEl);
  }

  const headerRight = document.createElement('div');
  headerRight.className = 'gcb-usage-header-actions';

  if (opts.onOpenUsagePage) {
    const openBtn = document.createElement('button');
    openBtn.type = 'button';
    openBtn.className = 'gcb-usage-link-btn';
    openBtn.dataset.testid = 'btn-open-usage-page';
    openBtn.title = '打开 gemini.google.com/usage 查看详情';
    openBtn.textContent = '详情 ↗';
    openBtn.addEventListener('click', () => opts.onOpenUsagePage?.());
    headerRight.appendChild(openBtn);
  }

  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = `gcb-usage-refresh-btn${refreshing ? ' spinning' : ''}`;
  refreshBtn.dataset.testid = 'btn-refresh-usage';
  refreshBtn.title = refreshing ? '正在获取最新使用量...' : '刷新 Gemini 最新使用量';
  refreshBtn.setAttribute('aria-label', refreshBtn.title);
  refreshBtn.disabled = refreshing || !opts.onRefresh;
  refreshBtn.appendChild(createRefreshIconSvg());
  if (opts.onRefresh) {
    refreshBtn.addEventListener('click', () => opts.onRefresh?.());
  }
  headerRight.appendChild(refreshBtn);

  header.append(titleWrap, headerRight);
  card.appendChild(header);

  if (usage && usage.items.length > 0) {
    const list = document.createElement('div');
    list.className = 'gcb-usage-list';
    list.dataset.testid = 'usage-list';
    for (const item of usage.items) {
      list.appendChild(createUsageRow(item, nowMs));
    }
    card.appendChild(list);
  } else if (refreshing) {
    const loadingEl = document.createElement('div');
    loadingEl.className = 'gcb-usage-empty';
    loadingEl.dataset.testid = 'usage-empty';
    loadingEl.textContent = '正在从 gemini.google.com/usage 获取最新使用量...';
    card.appendChild(loadingEl);
  } else {
    const emptyEl = document.createElement('div');
    emptyEl.className = 'gcb-usage-empty';
    emptyEl.dataset.testid = 'usage-empty';
    emptyEl.textContent =
      usage?.error || '暂无使用量数据，点击右上角刷新按钮从 gemini.google.com/usage 获取。';
    card.appendChild(emptyEl);
  }

  if (usage?.status === 'error' && usage.items.length > 0 && usage.error) {
    const warnEl = document.createElement('div');
    warnEl.className = 'gcb-usage-footnote';
    warnEl.dataset.testid = 'usage-error-note';
    warnEl.textContent = `上次刷新失败（显示缓存）：${usage.error}`;
    card.appendChild(warnEl);
  } else if (usage?.status === 'unauthenticated' && usage.items.length > 0 && usage.error) {
    const warnEl = document.createElement('div');
    warnEl.className = 'gcb-usage-footnote';
    warnEl.dataset.testid = 'usage-error-note';
    warnEl.textContent = usage.error;
    card.appendChild(warnEl);
  }

  return card;
}
