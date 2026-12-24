import { ActivityLogEntry } from '../../storage/indexeddb';
import { createWorkbenchIcon } from '../icons';
import { hashStringFast } from '../stream-reconcile';
import {
  buildDiffCardElement,
  buildUncoveredModifiedFilesCard,
  collectUncoveredModifiedFiles,
  formatDiffEntryHeading,
  formatDiffTimestamp,
  resolveActiveDiffIndex,
  scrollContainerToDiffCard,
  summarizeDiffEntryPaths,
} from './diff-pane';
import {
  computeDiffStats,
  diffLogEntryKey,
  DiffViewMode,
  el,
} from './dom-helpers';

export interface DiffFullscreenData {
  modifiedFiles: string[];
  hasCheckpoint: boolean;
  diffLogs: ActivityLogEntry[];
  viewMode: DiffViewMode;
  selectedDiffKey: string | null;
  collapsedDiffKeys: ReadonlySet<string>;
}

export interface DiffFullscreenCallbacks {
  onChangeViewMode: (mode: DiffViewMode) => void;
  onSelectDiffKey: (key: string) => void;
  onToggleCollapseDiff: (key: string) => void;
  onRestoreLatestCheckpoint: () => Promise<string[]>;
  onShowToast: (message: string) => void;
  onClose?: () => void;
}

export interface DiffFullscreenController {
  isOpen(): boolean;
  open(data: DiffFullscreenData): void;
  update(data: DiffFullscreenData): void;
  close(): void;
}

function copyTextToClipboard(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => fallbackCopyText(text));
  }
  return Promise.resolve(fallbackCopyText(text));
}

function fallbackCopyText(text: string): boolean {
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return target.isContentEditable;
}

export function createDiffFullscreenController(
  hostEl: HTMLElement,
  callbacks: DiffFullscreenCallbacks,
): DiffFullscreenController {
  let overlayEl: HTMLElement | null = null;
  let mainScrollEl: HTMLElement | null = null;
  let sidebarScrollEl: HTMLElement | null = null;
  let currentData: DiffFullscreenData | null = null;
  let lastRenderSig: string | null = null;
  let sidebarOpen = true;
  let noWrap = true;
  let pendingScrollKey: string | null = null;
  let pendingResetTop = false;

  const computeSig = (data: DiffFullscreenData): string => {
    const collapsed = Array.from(data.collapsedDiffKeys).sort().join(',');
    return hashStringFast(
      [
        data.viewMode,
        data.selectedDiffKey ?? '',
        collapsed,
        sidebarOpen ? '1' : '0',
        noWrap ? '1' : '0',
        data.hasCheckpoint ? '1' : '0',
        data.modifiedFiles.join('\u001f'),
        ...data.diffLogs.map(
          (dl) =>
            `${diffLogEntryKey(dl)}:${dl.round}:${(dl.targetPaths ?? []).join(',')}:${dl.summary}:${hashStringFast(dl.diff ?? '')}`,
        ),
      ].join('\u001e'),
    );
  };

  const selectIndex = (nextIdx: number, opts?: { smooth?: boolean }): void => {
    if (!currentData) return;
    const { diffLogs, viewMode } = currentData;
    if (nextIdx < 0 || nextIdx >= diffLogs.length) return;
    const nextKey = diffLogEntryKey(diffLogs[nextIdx]!);
    if (viewMode === 'list') {
      pendingScrollKey = nextKey;
    } else {
      pendingResetTop = true;
    }
    currentData = { ...currentData, selectedDiffKey: nextKey };
    callbacks.onSelectDiffKey(nextKey);
    renderOverlay({ smoothScroll: opts?.smooth ?? true });
  };

  const onKeyDown = (e: KeyboardEvent): void => {
    if (!overlayEl || !overlayEl.isConnected) {
      close();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (e.metaKey || e.ctrlKey || e.altKey || isEditableKeyboardTarget(e.target)) {
      return;
    }
    if (!currentData || currentData.diffLogs.length <= 1) return;
    const activeIdx = resolveActiveDiffIndex(currentData.diffLogs, currentData.selectedDiffKey);
    if (e.key === 'ArrowLeft' || e.key === '[') {
      if (activeIdx > 0) {
        e.preventDefault();
        e.stopPropagation();
        selectIndex(activeIdx - 1, { smooth: true });
      }
    } else if (e.key === 'ArrowRight' || e.key === ']') {
      if (activeIdx >= 0 && activeIdx < currentData.diffLogs.length - 1) {
        e.preventDefault();
        e.stopPropagation();
        selectIndex(activeIdx + 1, { smooth: true });
      }
    }
  };

  const renderOverlay = (opts?: { force?: boolean; smoothScroll?: boolean }): void => {
    if (!overlayEl || !currentData) return;
    const sig = computeSig(currentData);
    if (!opts?.force && sig === lastRenderSig && !pendingScrollKey && !pendingResetTop) {
      return;
    }

    const prevMainTop = mainScrollEl ? mainScrollEl.scrollTop : 0;
    const prevMainLeft = mainScrollEl ? mainScrollEl.scrollLeft : 0;
    const prevSidebarTop = sidebarScrollEl ? sidebarScrollEl.scrollTop : 0;

    const data = currentData;
    const { diffLogs, viewMode, modifiedFiles, hasCheckpoint, collapsedDiffKeys } = data;
    const activeIdx = resolveActiveDiffIndex(diffLogs, data.selectedDiffKey);
    const activeEntry = activeIdx >= 0 ? diffLogs[activeIdx]! : null;
    const uncoveredFiles = collectUncoveredModifiedFiles(modifiedFiles, diffLogs);

    const header = el('header', 'wb-diff-fs-header');

    // Left header group
    const hLeft = el('div', 'wb-diff-fs-header-left');
    if (diffLogs.length > 0) {
      const sbToggle = el('button', 'wb-btn wb-btn-ghost wb-diff-icon-btn');
      sbToggle.type = 'button';
      sbToggle.dataset.testid = 'wb-diff-fs-toggle-sidebar';
      sbToggle.title = sidebarOpen ? '收起变更目录侧栏' : '展开变更目录侧栏';
      sbToggle.setAttribute('aria-label', sbToggle.title);
      sbToggle.setAttribute('aria-pressed', String(sidebarOpen));
      sbToggle.appendChild(createWorkbenchIcon('sidebar-panel', 'wb-svg-icon'));
      sbToggle.addEventListener('click', () => {
        sidebarOpen = !sidebarOpen;
        renderOverlay({ force: true });
      });
      hLeft.appendChild(sbToggle);
    }

    hLeft.appendChild(el('strong', 'wb-diff-fs-title', '代码变更 Diff'));
    hLeft.appendChild(el('span', 'wb-diff-count-pill', `已修改 ${modifiedFiles.length} 个文件`));
    if (diffLogs.length > 0) {
      hLeft.appendChild(el('span', 'wb-diff-count-pill', `共 ${diffLogs.length} 条记录`));
    }
    header.appendChild(hLeft);

    // Center navigation & view controls
    const hCenter = el('div', 'wb-diff-fs-header-center');
    if (diffLogs.length > 0) {
      const modeSeg = el('div', 'wb-diff-mode-seg');
      modeSeg.setAttribute('role', 'group');
      modeSeg.setAttribute('aria-label', '全屏 Diff 查看模式');
      const allBtn = el(
        'button',
        `wb-diff-mode-btn ${viewMode === 'list' ? 'active' : ''}`.trim(),
        '全部列表',
      );
      allBtn.type = 'button';
      allBtn.dataset.testid = 'wb-diff-fs-mode-all';
      allBtn.setAttribute('aria-pressed', String(viewMode === 'list'));
      allBtn.addEventListener('click', () => {
        if (viewMode === 'list') return;
        currentData = { ...data, viewMode: 'list' };
        if (activeEntry) pendingScrollKey = diffLogEntryKey(activeEntry);
        callbacks.onChangeViewMode('list');
        renderOverlay({ force: true, smoothScroll: false });
      });

      const singleBtn = el(
        'button',
        `wb-diff-mode-btn ${viewMode === 'single' ? 'active' : ''}`.trim(),
        '逐条翻阅',
      );
      singleBtn.type = 'button';
      singleBtn.dataset.testid = 'wb-diff-fs-mode-single';
      singleBtn.setAttribute('aria-pressed', String(viewMode === 'single'));
      singleBtn.addEventListener('click', () => {
        if (viewMode === 'single') return;
        currentData = { ...data, viewMode: 'single' };
        pendingResetTop = true;
        callbacks.onChangeViewMode('single');
        renderOverlay({ force: true });
      });
      modeSeg.append(allBtn, singleBtn);
      hCenter.appendChild(modeSeg);

      const stepper = el('div', 'wb-diff-stepper');
      const prevBtn = el('button', 'wb-btn wb-diff-step-btn', '‹ 上一条');
      prevBtn.type = 'button';
      prevBtn.dataset.testid = 'wb-diff-fs-prev';
      prevBtn.title = '上一条变更（较新 · 快捷键 ← / [）';
      prevBtn.disabled = activeIdx <= 0;
      prevBtn.addEventListener('click', () => selectIndex(activeIdx - 1, { smooth: true }));

      const counter = el('span', 'wb-diff-counter', `${activeIdx + 1} / ${diffLogs.length}`);
      counter.dataset.testid = 'wb-diff-fs-counter';

      const nextBtn = el('button', 'wb-btn wb-diff-step-btn', '下一条 ›');
      nextBtn.type = 'button';
      nextBtn.dataset.testid = 'wb-diff-fs-next';
      nextBtn.title = '下一条变更（较早 · 快捷键 → / ]）';
      nextBtn.disabled = activeIdx >= diffLogs.length - 1;
      nextBtn.addEventListener('click', () => selectIndex(activeIdx + 1, { smooth: true }));

      stepper.append(prevBtn, counter, nextBtn);
      hCenter.appendChild(stepper);

      const wrapBtn = el(
        'button',
        `wb-btn ${noWrap ? '' : 'wb-btn-active-subtle'}`.trim(),
        noWrap ? '横向滚动' : '自动换行',
      );
      wrapBtn.type = 'button';
      wrapBtn.dataset.testid = 'wb-diff-fs-wrap-toggle';
      wrapBtn.title = noWrap ? '当前为横向滚动不折行，点击切换为自动换行' : '当前为自动换行，点击切换为横向滚动';
      wrapBtn.addEventListener('click', () => {
        noWrap = !noWrap;
        renderOverlay({ force: true });
      });
      hCenter.appendChild(wrapBtn);
    }
    header.appendChild(hCenter);

    // Right actions
    const hRight = el('div', 'wb-diff-fs-header-right');
    if (diffLogs.length > 0) {
      const copyBtn = el('button', 'wb-btn wb-diff-fs-copy-btn');
      copyBtn.type = 'button';
      copyBtn.dataset.testid = 'wb-diff-fs-copy';
      copyBtn.append(
        createWorkbenchIcon('copy', 'wb-svg-icon'),
        el('span', undefined, viewMode === 'single' ? '复制当前' : '复制全部'),
      );
      copyBtn.addEventListener('click', () => {
        const payload =
          viewMode === 'single' && activeEntry
            ? activeEntry.diff ?? ''
            : diffLogs
                .map((dl) => `# ${formatDiffEntryHeading(dl)}\n${dl.diff ?? ''}`)
                .join('\n\n');
        void copyTextToClipboard(payload).then((ok) => {
          callbacks.onShowToast(
            ok
              ? viewMode === 'single'
                ? '已复制当前 Diff 到剪贴板。'
                : `已复制全部 ${diffLogs.length} 条 Diff 到剪贴板。`
              : '复制失败，请手动选中复制。',
          );
        });
      });
      hRight.appendChild(copyBtn);
    }

    if (hasCheckpoint && modifiedFiles.length > 0) {
      const undoBtn = el('button', 'wb-btn wb-btn-danger', '回滚最近修改');
      undoBtn.type = 'button';
      undoBtn.dataset.testid = 'wb-diff-fs-rollback';
      undoBtn.addEventListener('click', () => {
        void callbacks
          .onRestoreLatestCheckpoint()
          .then((files) => callbacks.onShowToast(`已安全回滚 ${files.length} 个文件至修改前快照。`))
          .catch((err) =>
            callbacks.onShowToast(`回滚失败：${err instanceof Error ? err.message : String(err)}`),
          );
      });
      hRight.appendChild(undoBtn);
    }

    const closeBtn = el('button', 'wb-btn wb-diff-fs-close-btn');
    closeBtn.type = 'button';
    closeBtn.dataset.testid = 'wb-diff-fs-close';
    closeBtn.title = '退出全屏 (Esc)';
    closeBtn.setAttribute('aria-label', '退出全屏');
    closeBtn.append(
      createWorkbenchIcon('x', 'wb-svg-icon'),
      el('span', undefined, '退出全屏'),
    );
    closeBtn.addEventListener('click', () => close());
    hRight.appendChild(closeBtn);
    header.appendChild(hRight);

    // Body: Left sidebar navigation + Main diff viewport
    const body = el('div', 'wb-diff-fs-body');
    let nextSidebarEl: HTMLElement | null = null;

    if (sidebarOpen && diffLogs.length > 0) {
      const sidebar = el('aside', 'wb-diff-fs-sidebar');
      sidebar.dataset.testid = 'wb-diff-fs-sidebar';
      const sbHead = el('div', 'wb-diff-fs-sidebar-head');
      sbHead.append(
        el('span', 'wb-diff-fs-sidebar-title', `变更目录 (${diffLogs.length})`),
        el('span', 'wb-diff-fs-kbd-hint', '← / → 翻页'),
      );
      sidebar.appendChild(sbHead);

      const sbList = el('div', 'wb-diff-fs-sidebar-list');
      for (let i = 0; i < diffLogs.length; i += 1) {
        const dl = diffLogs[i]!;
        const stats = computeDiffStats(dl.diff ?? '');
        const itemBtn = el(
          'button',
          `wb-diff-fs-nav-item ${i === activeIdx ? 'is-active' : ''}`.trim(),
        );
        itemBtn.type = 'button';
        itemBtn.dataset.testid = `wb-diff-fs-nav-${i}`;
        itemBtn.title = formatDiffEntryHeading(dl);

        const topRow = el('div', 'wb-diff-fs-nav-top');
        const roundLabel = `${dl.subagentId ? `@${dl.subagentId} · ` : ''}R${dl.round}`;
        topRow.append(
          el('span', 'wb-diff-index-badge', `#${i + 1}`),
          el('span', 'wb-diff-fs-nav-round', roundLabel),
        );
        const tsText = formatDiffTimestamp(dl.timestampMs);
        if (tsText) {
          topRow.appendChild(el('span', 'wb-diff-card-time', tsText));
        }

        const pathLine = el(
          'div',
          'wb-diff-fs-nav-path',
          summarizeDiffEntryPaths(dl, stats.files),
        );

        const statsRow = el('div', 'wb-diff-fs-nav-stats');
        if (stats.added > 0) statsRow.appendChild(el('span', 'wb-diff-stat-add', `+${stats.added}`));
        if (stats.removed > 0) statsRow.appendChild(el('span', 'wb-diff-stat-del', `-${stats.removed}`));
        const fileCount =
          dl.targetPaths && dl.targetPaths.length > 0 ? dl.targetPaths.length : stats.files.length;
        if (fileCount > 1) {
          statsRow.appendChild(el('span', 'wb-diff-card-time', `${fileCount} 个文件`));
        }

        itemBtn.append(topRow, pathLine);
        if (statsRow.childNodes.length > 0) {
          itemBtn.appendChild(statsRow);
        }
        itemBtn.addEventListener('click', () => selectIndex(i, { smooth: true }));
        sbList.appendChild(itemBtn);
      }

      if (uncoveredFiles.length > 0) {
        const uncSec = el('div', 'wb-diff-fs-sidebar-uncovered');
        uncSec.appendChild(
          el('div', 'wb-diff-fs-sidebar-uncovered-title', `其余已修改文件 (${uncoveredFiles.length})`),
        );
        for (const f of uncoveredFiles) {
          const item = el('div', 'wb-diff-fs-sidebar-uncovered-item', f);
          item.title = f;
          uncSec.appendChild(item);
        }
        sbList.appendChild(uncSec);
      }

      sidebar.appendChild(sbList);
      body.appendChild(sidebar);
      nextSidebarEl = sbList;
    }

    const main = el('main', 'wb-diff-fs-main');
    main.dataset.testid = 'wb-diff-fs-main';
    main.dataset.diffViewMode = viewMode;

    if (diffLogs.length === 0) {
      if (modifiedFiles.length === 0) {
        main.appendChild(el('div', 'wb-muted', '当前会话尚未产生代码变更 Diff。'));
      } else {
        main.appendChild(
          el(
            'div',
            'wb-muted',
            '已记录以下修改文件（历史日志未保留 Diff 详情，新的代码修改将自动展示完整 Diff）：',
          ),
        );
        const list = el('div', 'wb-diff-box');
        for (const file of modifiedFiles) {
          list.appendChild(el('div', 'wb-diff-line', file));
        }
        main.appendChild(list);
      }
    } else if (viewMode === 'single' && activeEntry) {
      main.appendChild(
        buildDiffCardElement({
          dl: activeEntry,
          index: activeIdx,
          total: diffLogs.length,
          isActive: true,
          isCollapsed: false,
          showLineNumbers: true,
          noWrap,
          allowCollapse: false,
          testIdPrefix: 'wb-diff-fs-card',
          onCopyDiff: () => {
            void copyTextToClipboard(activeEntry.diff ?? '').then((ok) => {
              callbacks.onShowToast(ok ? '已复制当前 Diff 到剪贴板。' : '复制失败。');
            });
          },
        }),
      );
      if (diffLogs.length > 1) {
        const footerNav = el('div', 'wb-diff-single-footer');
        const prevFooter = el('button', 'wb-btn wb-diff-step-btn', '‹ 上一条变更');
        prevFooter.type = 'button';
        prevFooter.disabled = activeIdx <= 0;
        prevFooter.addEventListener('click', () => selectIndex(activeIdx - 1, { smooth: true }));

        const nextFooter = el('button', 'wb-btn wb-diff-step-btn', '下一条变更 ›');
        nextFooter.type = 'button';
        nextFooter.disabled = activeIdx >= diffLogs.length - 1;
        nextFooter.addEventListener('click', () => selectIndex(activeIdx + 1, { smooth: true }));

        footerNav.append(
          prevFooter,
          el('span', 'wb-diff-counter', `${activeIdx + 1} / ${diffLogs.length}`),
          nextFooter,
        );
        main.appendChild(footerNav);
      }
      if (uncoveredFiles.length > 0) {
        main.appendChild(buildUncoveredModifiedFilesCard(uncoveredFiles));
      }
    } else {
      for (let i = 0; i < diffLogs.length; i += 1) {
        const dl = diffLogs[i]!;
        const entryKey = diffLogEntryKey(dl);
        main.appendChild(
          buildDiffCardElement({
            dl,
            index: i,
            total: diffLogs.length,
            isActive: i === activeIdx,
            isCollapsed: collapsedDiffKeys.has(entryKey),
            showLineNumbers: true,
            noWrap,
            allowCollapse: true,
            testIdPrefix: 'wb-diff-fs-card',
            onSelect: () => {
              if (currentData?.selectedDiffKey === entryKey) return;
              currentData = { ...data, selectedDiffKey: entryKey };
              callbacks.onSelectDiffKey(entryKey);
              renderOverlay({ force: true });
            },
            onToggleCollapse: () => {
              callbacks.onToggleCollapseDiff(entryKey);
            },
            onCopyDiff: () => {
              void copyTextToClipboard(dl.diff ?? '').then((ok) => {
                callbacks.onShowToast(ok ? `已复制 #${i + 1} Diff 到剪贴板。` : '复制失败。');
              });
            },
          }),
        );
      }
      if (uncoveredFiles.length > 0) {
        main.appendChild(buildUncoveredModifiedFilesCard(uncoveredFiles));
      }
    }

    body.appendChild(main);
    overlayEl.replaceChildren(header, body);
    mainScrollEl = main;
    sidebarScrollEl = nextSidebarEl;
    lastRenderSig = sig;

    if (pendingResetTop) {
      pendingResetTop = false;
      main.scrollTop = 0;
      main.scrollLeft = 0;
    } else if (pendingScrollKey) {
      const targetKey = pendingScrollKey;
      pendingScrollKey = null;
      scrollContainerToDiffCard(main, targetKey, Boolean(opts?.smoothScroll));
    } else {
      if (prevMainTop > 0) main.scrollTop = prevMainTop;
      if (prevMainLeft > 0) main.scrollLeft = prevMainLeft;
    }

    if (nextSidebarEl && prevSidebarTop > 0) {
      nextSidebarEl.scrollTop = prevSidebarTop;
    }
    const activeNavItem = nextSidebarEl?.querySelector<HTMLElement>('.wb-diff-fs-nav-item.is-active');
    if (activeNavItem && typeof activeNavItem.scrollIntoView === 'function') {
      try {
        activeNavItem.scrollIntoView({ block: 'nearest' });
      } catch {
        // ignore
      }
    }
  };

  const open = (data: DiffFullscreenData): void => {
    currentData = data;
    if (!overlayEl) {
      overlayEl = el('div', 'wb-diff-fullscreen-overlay wb-modal');
      overlayEl.dataset.testid = 'wb-diff-fullscreen-overlay';
      overlayEl.setAttribute('role', 'dialog');
      overlayEl.setAttribute('aria-modal', 'true');
      overlayEl.setAttribute('aria-label', '全屏查看代码变更 Diff');
      hostEl.appendChild(overlayEl);
      document.addEventListener('keydown', onKeyDown, true);
    } else if (!overlayEl.isConnected) {
      hostEl.appendChild(overlayEl);
    }
    if (data.viewMode === 'list' && data.selectedDiffKey) {
      pendingScrollKey = data.selectedDiffKey;
    } else {
      pendingResetTop = true;
    }
    renderOverlay({ force: true, smoothScroll: false });
  };

  const update = (data: DiffFullscreenData): void => {
    if (!overlayEl) return;
    if (!overlayEl.isConnected) {
      close();
      return;
    }
    currentData = data;
    renderOverlay();
  };

  const close = (): void => {
    if (!overlayEl) return;
    document.removeEventListener('keydown', onKeyDown, true);
    overlayEl.remove();
    overlayEl = null;
    mainScrollEl = null;
    sidebarScrollEl = null;
    currentData = null;
    lastRenderSig = null;
    pendingScrollKey = null;
    pendingResetTop = false;
    callbacks.onClose?.();
  };

  return {
    isOpen: () => Boolean(overlayEl && overlayEl.isConnected),
    open,
    update,
    close,
  };
}
