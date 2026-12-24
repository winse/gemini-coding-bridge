import { ActivityLogEntry, SubagentSummaryRecord } from '../../storage/indexeddb';
import { createWorkbenchIcon } from '../icons';
import {
  collectDiffLogs,
  computeDiffStats,
  diffLogEntryKey,
  DiffViewMode,
  el,
  renderDiffLines,
} from './dom-helpers';

export interface DiffInspectorPaneContext {
  modifiedFiles: string[];
  hasCheckpoint: boolean;
  reversedLogs: ActivityLogEntry[];
  subagents?: SubagentSummaryRecord[];
  viewMode?: DiffViewMode;
  selectedDiffKey?: string | null;
  collapsedDiffKeys?: ReadonlySet<string>;
  onChangeViewMode?: (mode: DiffViewMode) => void;
  onSelectDiffKey?: (key: string, opts?: { scrollIntoView?: boolean }) => void;
  onToggleCollapseDiff?: (key: string) => void;
  onOpenFullscreen?: (initialDiffKey?: string | null) => void;
  restoreLatestCheckpoint: () => Promise<string[]>;
  showToast: (message: string) => void;
}

export function resolveActiveDiffIndex(
  diffLogs: readonly ActivityLogEntry[],
  selectedDiffKey?: string | null,
): number {
  if (diffLogs.length === 0) return -1;
  if (selectedDiffKey) {
    const idx = diffLogs.findIndex((dl) => diffLogEntryKey(dl) === selectedDiffKey);
    if (idx >= 0) return idx;
  }
  return 0;
}

export function formatDiffEntryHeading(dl: ActivityLogEntry): string {
  const prefix = dl.subagentId ? `@${dl.subagentId} · ` : '';
  return `${prefix}R${dl.round} · ${dl.targetPaths?.join(', ') || dl.summary}`;
}

export function formatDiffTimestamp(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '';
  try {
    const d = new Date(ts);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  } catch {
    return '';
  }
}

export function basenameOfPath(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/').replace(/\/+$/, '');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

export function summarizeDiffEntryPaths(dl: ActivityLogEntry, parsedFiles?: readonly string[]): string {
  const paths =
    dl.targetPaths && dl.targetPaths.length > 0
      ? dl.targetPaths
      : parsedFiles && parsedFiles.length > 0
        ? parsedFiles
        : [];
  if (paths.length === 0) return dl.summary;
  const firstBase = basenameOfPath(paths[0]!);
  if (paths.length === 1) return firstBase;
  return `${firstBase} 等 ${paths.length} 个文件`;
}

export function formatDiffJumpOptionLabel(
  dl: ActivityLogEntry,
  index: number,
  total: number,
): string {
  const stats = computeDiffStats(dl.diff ?? '');
  const prefix = dl.subagentId ? `@${dl.subagentId} ` : '';
  const filesSummary = summarizeDiffEntryPaths(dl, stats.files);
  const statPart =
    stats.added > 0 || stats.removed > 0 ? ` (+${stats.added}/-${stats.removed})` : '';
  return `${index + 1}/${total} · ${prefix}R${dl.round} · ${filesSummary}${statPart}`;
}

export function collectUncoveredModifiedFiles(
  modifiedFiles: readonly string[],
  diffLogs: readonly ActivityLogEntry[],
): string[] {
  if (modifiedFiles.length === 0 || diffLogs.length === 0) return [];
  const covered = new Set<string>();
  const addNormalized = (raw: string): void => {
    const norm = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (norm) covered.add(norm);
  };
  for (const dl of diffLogs) {
    for (const p of dl.targetPaths ?? []) addNormalized(p);
    if (dl.diff) {
      for (const f of computeDiffStats(dl.diff).files) addNormalized(f);
    }
  }
  const uncovered: string[] = [];
  for (const mf of modifiedFiles) {
    const norm = mf.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!norm) continue;
    let matched = covered.has(norm);
    if (!matched) {
      for (const c of covered) {
        if (norm.endsWith(`/${c}`) || c.endsWith(`/${norm}`)) {
          matched = true;
          break;
        }
      }
    }
    if (!matched) uncovered.push(mf);
  }
  return uncovered;
}

export function scrollContainerToDiffCard(
  scrollContainer: HTMLElement,
  diffKey: string,
  smooth: boolean,
): boolean {
  const cards = scrollContainer.querySelectorAll<HTMLElement>('[data-diff-key]');
  let targetEl: HTMLElement | null = null;
  for (const card of cards) {
    if (card.dataset.diffKey === diffKey) {
      targetEl = card;
      break;
    }
  }
  if (!targetEl) return false;

  const stickyBar = scrollContainer.querySelector<HTMLElement>('.wb-diff-sticky-bar');
  const stickyHeight = stickyBar ? stickyBar.getBoundingClientRect().height : 0;
  const cRect = scrollContainer.getBoundingClientRect();
  const tRect = targetEl.getBoundingClientRect();
  if (cRect.height > 0 && tRect.height > 0) {
    const relativeTop = tRect.top - cRect.top + scrollContainer.scrollTop;
    const desiredTop = Math.max(0, relativeTop - stickyHeight - 10);
    if (smooth && typeof scrollContainer.scrollTo === 'function') {
      try {
        scrollContainer.scrollTo({ top: desiredTop, behavior: 'smooth' });
        return true;
      } catch {
        // fallback below
      }
    }
    scrollContainer.scrollTop = desiredTop;
    return true;
  }
  if (typeof targetEl.scrollIntoView === 'function') {
    try {
      targetEl.scrollIntoView({
        behavior: smooth ? 'smooth' : 'auto',
        block: 'start',
        inline: 'nearest',
      });
      return true;
    } catch {
      targetEl.scrollIntoView();
      return true;
    }
  }
  return false;
}

export function buildDiffCardElement(params: {
  dl: ActivityLogEntry;
  index: number;
  total: number;
  isActive: boolean;
  isCollapsed: boolean;
  showLineNumbers?: boolean;
  noWrap?: boolean;
  allowCollapse?: boolean;
  onSelect?: () => void;
  onToggleCollapse?: () => void;
  onOpenFullscreen?: () => void;
  onCopyDiff?: () => void;
  testIdPrefix?: string;
}): HTMLElement {
  const {
    dl,
    index,
    total,
    isActive,
    isCollapsed,
    showLineNumbers = false,
    noWrap = false,
    allowCollapse = true,
    onSelect,
    onToggleCollapse,
    onOpenFullscreen,
    onCopyDiff,
    testIdPrefix = 'wb-diff-card',
  } = params;
  const entryKey = diffLogEntryKey(dl);
  const stats = computeDiffStats(dl.diff ?? '');

  const card = el(
    'section',
    `wb-diff-card ${isActive ? 'is-active' : ''} ${isCollapsed ? 'is-collapsed' : ''}`.trim(),
  );
  card.dataset.diffIndex = String(index);
  card.dataset.diffKey = entryKey;
  card.dataset.testid = `${testIdPrefix}-${index}`;

  const header = el('div', 'wb-diff-card-head');

  const metaLeft = el('div', 'wb-diff-card-meta');
  const titleRow = el('div', 'wb-diff-card-title-row');
  titleRow.appendChild(el('span', 'wb-diff-index-badge', `#${index + 1}/${total}`));
  if (stats.added > 0) {
    titleRow.appendChild(el('span', 'wb-diff-stat-add', `+${stats.added}`));
  }
  if (stats.removed > 0) {
    titleRow.appendChild(el('span', 'wb-diff-stat-del', `-${stats.removed}`));
  }
  const tsText = formatDiffTimestamp(dl.timestampMs);
  if (tsText) {
    titleRow.appendChild(el('span', 'wb-diff-card-time', tsText));
  }
  metaLeft.appendChild(titleRow);

  const headingEl = el('div', 'wb-diff-card-heading', formatDiffEntryHeading(dl));
  headingEl.title = formatDiffEntryHeading(dl);
  metaLeft.appendChild(headingEl);

  if (onSelect) {
    metaLeft.classList.add('is-clickable');
    metaLeft.addEventListener('click', () => onSelect());
  }
  header.appendChild(metaLeft);

  const actions = el('div', 'wb-diff-card-actions');
  if (onCopyDiff) {
    const copyBtn = el('button', 'wb-btn wb-btn-ghost wb-diff-icon-btn');
    copyBtn.type = 'button';
    copyBtn.title = '复制此条 Diff';
    copyBtn.setAttribute('aria-label', '复制此条 Diff');
    copyBtn.dataset.testid = `${testIdPrefix}-copy-${index}`;
    copyBtn.appendChild(createWorkbenchIcon('copy', 'wb-svg-icon'));
    copyBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      onCopyDiff();
    });
    actions.appendChild(copyBtn);
  }
  if (onOpenFullscreen) {
    const fsBtn = el('button', 'wb-btn wb-btn-ghost wb-diff-icon-btn');
    fsBtn.type = 'button';
    fsBtn.title = '全屏查看此条 Diff';
    fsBtn.setAttribute('aria-label', '全屏查看此条 Diff');
    fsBtn.dataset.testid = `${testIdPrefix}-fullscreen-${index}`;
    fsBtn.appendChild(createWorkbenchIcon('bp-fullscreen', 'wb-svg-icon wb-bp-icon'));
    fsBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      onOpenFullscreen();
    });
    actions.appendChild(fsBtn);
  }
  if (allowCollapse && onToggleCollapse) {
    const collapseBtn = el('button', 'wb-btn wb-btn-ghost wb-diff-icon-btn');
    collapseBtn.type = 'button';
    collapseBtn.title = isCollapsed ? '展开 Diff' : '折叠 Diff';
    collapseBtn.setAttribute('aria-label', isCollapsed ? '展开 Diff' : '折叠 Diff');
    collapseBtn.setAttribute('aria-expanded', String(!isCollapsed));
    collapseBtn.dataset.testid = `${testIdPrefix}-toggle-${index}`;
    collapseBtn.appendChild(
      createWorkbenchIcon(isCollapsed ? 'chevron-right' : 'chevron-down', 'wb-svg-icon'),
    );
    collapseBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      onToggleCollapse();
    });
    actions.appendChild(collapseBtn);
  }
  header.appendChild(actions);
  card.appendChild(header);

  if (!isCollapsed) {
    const body = el('div', 'wb-diff-card-body');
    renderDiffLines(body, dl.diff ?? '', { showLineNumbers, noWrap });
    card.appendChild(body);
  }

  return card;
}

export function buildUncoveredModifiedFilesCard(uncoveredFiles: readonly string[]): HTMLElement {
  const wrap = el('section', 'wb-diff-uncovered-card');
  wrap.dataset.testid = 'wb-diff-uncovered-files';
  wrap.appendChild(
    el(
      'div',
      'wb-muted wb-diff-uncovered-head',
      `其余已修改文件 (${uncoveredFiles.length})（较早日志未保留 Diff 详情）：`,
    ),
  );
  const list = el('div', 'wb-diff-box wb-diff-file-list-box');
  for (const file of uncoveredFiles) {
    list.appendChild(el('div', 'wb-diff-line', file));
  }
  wrap.appendChild(list);
  return wrap;
}

export function renderDiffInspectorPane(
  container: HTMLElement,
  ctx: DiffInspectorPaneContext,
): void {
  const diffLogs = collectDiffLogs(ctx.reversedLogs, ctx.subagents);
  const hasExternalState = Boolean(ctx.onChangeViewMode || ctx.onSelectDiffKey);

  let localViewMode: DiffViewMode = ctx.viewMode ?? 'list';
  let localSelectedKey: string | null = ctx.selectedDiffKey ?? null;
  const localCollapsed = new Set<string>(ctx.collapsedDiffKeys ?? []);

  const renderInternal = (): void => {
    container.replaceChildren();
    const viewMode = hasExternalState ? (ctx.viewMode ?? 'list') : localViewMode;
    const selectedKey = hasExternalState ? (ctx.selectedDiffKey ?? null) : localSelectedKey;
    const collapsedKeys = hasExternalState ? (ctx.collapsedDiffKeys ?? localCollapsed) : localCollapsed;
    const activeIdx = resolveActiveDiffIndex(diffLogs, selectedKey);
    const activeEntry = activeIdx >= 0 ? diffLogs[activeIdx]! : null;
    const activeKey = activeEntry ? diffLogEntryKey(activeEntry) : null;

    const selectByIndex = (nextIdx: number): void => {
      if (nextIdx < 0 || nextIdx >= diffLogs.length) return;
      const nextKey = diffLogEntryKey(diffLogs[nextIdx]!);
      if (ctx.onSelectDiffKey) {
        ctx.onSelectDiffKey(nextKey, { scrollIntoView: true });
      } else {
        localSelectedKey = nextKey;
        renderInternal();
        scrollContainerToDiffCard(container, nextKey, true);
      }
    };

    const setViewMode = (nextMode: DiffViewMode): void => {
      if (nextMode === viewMode) return;
      if (ctx.onChangeViewMode) {
        ctx.onChangeViewMode(nextMode);
      } else {
        localViewMode = nextMode;
        renderInternal();
      }
    };

    const toggleCollapse = (key: string): void => {
      if (ctx.onToggleCollapseDiff) {
        ctx.onToggleCollapseDiff(key);
      } else {
        if (localCollapsed.has(key)) localCollapsed.delete(key);
        else localCollapsed.add(key);
        renderInternal();
      }
    };

    // Sticky top header & navigation toolbar
    const stickyBar = el('div', 'wb-diff-sticky-bar');

    const headRow = el('div', 'wb-row wb-diff-head-row');
    const titleWrap = el('div', 'wb-diff-head-title');
    titleWrap.appendChild(el('strong', undefined, `已修改文件 (${ctx.modifiedFiles.length})`));
    if (diffLogs.length > 0) {
      titleWrap.appendChild(el('span', 'wb-diff-count-pill', `${diffLogs.length} 条 Diff`));
    }
    headRow.appendChild(titleWrap);

    const headActions = el('div', 'wb-diff-head-actions');
    if (ctx.onOpenFullscreen && (diffLogs.length > 0 || ctx.modifiedFiles.length > 0)) {
      const fsBtn = el('button', 'wb-btn wb-diff-fullscreen-btn');
      fsBtn.type = 'button';
      fsBtn.dataset.testid = 'wb-btn-diff-fullscreen';
      fsBtn.title = '全屏查看 Diff（整个页面最大化）';
      fsBtn.append(
        createWorkbenchIcon('bp-fullscreen', 'wb-svg-icon wb-bp-icon'),
        el('span', undefined, '全屏'),
      );
      fsBtn.addEventListener('click', () => {
        ctx.onOpenFullscreen?.(activeKey);
      });
      headActions.appendChild(fsBtn);
    }

    if (ctx.hasCheckpoint && ctx.modifiedFiles.length > 0) {
      const undoBtn = el('button', 'wb-btn wb-btn-danger', '回滚最近修改');
      undoBtn.type = 'button';
      undoBtn.dataset.testid = 'wb-btn-rollback';
      undoBtn.addEventListener('click', () => {
        void ctx
          .restoreLatestCheckpoint()
          .then((files) => ctx.showToast(`已安全回滚 ${files.length} 个文件至修改前快照。`))
          .catch((err) =>
            ctx.showToast(`回滚失败：${err instanceof Error ? err.message : String(err)}`),
          );
      });
      headActions.appendChild(undoBtn);
    }
    headRow.appendChild(headActions);
    stickyBar.appendChild(headRow);

    if (diffLogs.length > 0) {
      const navBar = el('div', 'wb-diff-nav-bar');

      const modeSeg = el('div', 'wb-diff-mode-seg');
      modeSeg.setAttribute('role', 'group');
      modeSeg.setAttribute('aria-label', 'Diff 查看模式');
      const allBtn = el(
        'button',
        `wb-diff-mode-btn ${viewMode === 'list' ? 'active' : ''}`.trim(),
        '全部列表',
      );
      allBtn.type = 'button';
      allBtn.dataset.testid = 'wb-diff-mode-all';
      allBtn.setAttribute('aria-pressed', String(viewMode === 'list'));
      allBtn.addEventListener('click', () => setViewMode('list'));

      const singleBtn = el(
        'button',
        `wb-diff-mode-btn ${viewMode === 'single' ? 'active' : ''}`.trim(),
        '逐条翻阅',
      );
      singleBtn.type = 'button';
      singleBtn.dataset.testid = 'wb-diff-mode-single';
      singleBtn.setAttribute('aria-pressed', String(viewMode === 'single'));
      singleBtn.addEventListener('click', () => setViewMode('single'));
      modeSeg.append(allBtn, singleBtn);
      navBar.appendChild(modeSeg);

      const stepper = el('div', 'wb-diff-stepper');
      const prevBtn = el('button', 'wb-btn wb-diff-step-btn', '‹ 上一条');
      prevBtn.type = 'button';
      prevBtn.dataset.testid = 'wb-diff-prev';
      prevBtn.title = '上一条变更（较新）';
      prevBtn.disabled = activeIdx <= 0;
      prevBtn.addEventListener('click', () => selectByIndex(activeIdx - 1));

      const counter = el(
        'span',
        'wb-diff-counter',
        `${activeIdx + 1} / ${diffLogs.length}`,
      );
      counter.dataset.testid = 'wb-diff-counter';

      const nextBtn = el('button', 'wb-btn wb-diff-step-btn', '下一条 ›');
      nextBtn.type = 'button';
      nextBtn.dataset.testid = 'wb-diff-next';
      nextBtn.title = '下一条变更（较早）';
      nextBtn.disabled = activeIdx >= diffLogs.length - 1;
      nextBtn.addEventListener('click', () => selectByIndex(activeIdx + 1));

      stepper.append(prevBtn, counter, nextBtn);
      navBar.appendChild(stepper);
      stickyBar.appendChild(navBar);

      if (diffLogs.length > 1) {
        const jumpSelect = el('select', 'wb-diff-jump-select') as HTMLSelectElement;
        jumpSelect.dataset.testid = 'wb-diff-jump-select';
        jumpSelect.setAttribute('aria-label', '快速跳转到指定 Diff 记录');
        for (let i = 0; i < diffLogs.length; i += 1) {
          const dl = diffLogs[i]!;
          const opt = document.createElement('option');
          opt.value = String(i);
          opt.textContent = formatDiffJumpOptionLabel(dl, i, diffLogs.length);
          if (i === activeIdx) opt.selected = true;
          jumpSelect.appendChild(opt);
        }
        jumpSelect.addEventListener('change', () => {
          const idx = Number.parseInt(jumpSelect.value, 10);
          if (Number.isFinite(idx)) selectByIndex(idx);
        });
        stickyBar.appendChild(jumpSelect);
      }
    }

    container.appendChild(stickyBar);

    if (diffLogs.length === 0) {
      if (ctx.modifiedFiles.length === 0) {
        container.appendChild(el('div', 'wb-muted', '当前会话尚未产生代码变更 Diff。'));
        return;
      }
      container.appendChild(
        el(
          'div',
          'wb-muted',
          '已记录以下修改文件（历史日志未保留 Diff 详情，新的代码修改将自动展示完整 Diff）：',
        ),
      );
      const list = el('div', 'wb-diff-box');
      for (const file of ctx.modifiedFiles) {
        list.appendChild(el('div', 'wb-diff-line', file));
      }
      container.appendChild(list);
      return;
    }

    const listWrap = el('div', 'wb-diff-list');
    listWrap.dataset.testid = 'wb-diff-list';
    listWrap.dataset.diffViewMode = viewMode;

    if (viewMode === 'single' && activeEntry) {
      const entryKey = diffLogEntryKey(activeEntry);
      listWrap.appendChild(
        buildDiffCardElement({
          dl: activeEntry,
          index: activeIdx,
          total: diffLogs.length,
          isActive: true,
          isCollapsed: false,
          allowCollapse: false,
          onOpenFullscreen: ctx.onOpenFullscreen
            ? () => ctx.onOpenFullscreen?.(entryKey)
            : undefined,
        }),
      );

      if (diffLogs.length > 1) {
        const footerNav = el('div', 'wb-diff-single-footer');
        const prevFooter = el('button', 'wb-btn wb-diff-step-btn', '‹ 上一条变更');
        prevFooter.type = 'button';
        prevFooter.disabled = activeIdx <= 0;
        prevFooter.addEventListener('click', () => selectByIndex(activeIdx - 1));

        const nextFooter = el('button', 'wb-btn wb-diff-step-btn', '下一条变更 ›');
        nextFooter.type = 'button';
        nextFooter.disabled = activeIdx >= diffLogs.length - 1;
        nextFooter.addEventListener('click', () => selectByIndex(activeIdx + 1));

        footerNav.append(
          prevFooter,
          el('span', 'wb-diff-counter', `${activeIdx + 1} / ${diffLogs.length}`),
          nextFooter,
        );
        listWrap.appendChild(footerNav);
      }
    } else {
      for (let i = 0; i < diffLogs.length; i += 1) {
        const dl = diffLogs[i]!;
        const entryKey = diffLogEntryKey(dl);
        listWrap.appendChild(
          buildDiffCardElement({
            dl,
            index: i,
            total: diffLogs.length,
            isActive: i === activeIdx,
            isCollapsed: collapsedKeys.has(entryKey),
            allowCollapse: true,
            onSelect: () => {
              if (ctx.onSelectDiffKey) {
                ctx.onSelectDiffKey(entryKey, { scrollIntoView: false });
              } else {
                localSelectedKey = entryKey;
                renderInternal();
              }
            },
            onToggleCollapse: () => toggleCollapse(entryKey),
            onOpenFullscreen: ctx.onOpenFullscreen
              ? () => ctx.onOpenFullscreen?.(entryKey)
              : undefined,
          }),
        );
      }
    }

    const uncoveredFiles = collectUncoveredModifiedFiles(ctx.modifiedFiles, diffLogs);
    if (uncoveredFiles.length > 0) {
      listWrap.appendChild(buildUncoveredModifiedFilesCard(uncoveredFiles));
    }

    container.appendChild(listWrap);
  };

  renderInternal();
}
