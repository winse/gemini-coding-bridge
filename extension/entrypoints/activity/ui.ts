import {
  ActivityFilterKind,
  computeActivityStats,
  filterActivityEntries,
  formatDurationMs,
} from '../../src/activity/model';
import { formatRoundLabel } from '../../src/agent/turn-gate';
import { BridgeDashboardState } from '../../src/runtime-messages';
import { ActivityLogEntry } from '../../src/storage/indexeddb';

export interface ActivityPageController {
  refreshState(): Promise<BridgeDashboardState>;
  exportHostLogs(): Promise<string>;
}

type DetailTabKey = 'io' | 'args' | 'diff' | 'raw';

/**
 * Pure native DOM renderer (`textContent` only) for the Full-Screen Activity & Call Audit Inspector.
 * Uses a persistent layout shell with localized updates so selecting timeline items, switching detail
 * tabs, typing in search, or receiving background refreshes never resets scroll position or focus.
 */
export function mountActivityPageApp(root: HTMLElement, controller: ActivityPageController) {
  let state: BridgeDashboardState | null = null;
  let filterKind: ActivityFilterKind = 'all';
  let searchQuery = '';
  let selectedEntryId: string | null = null;
  let activeTab: DetailTabKey = 'io';
  let toastText: string | null = null;

  let currentFiltered: ActivityLogEntry[] = [];
  let lastListSignature = '';

  function el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className?: string,
    text?: string,
  ): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function pickDefaultTab(entry: ActivityLogEntry): DetailTabKey {
    if (entry.diff) return 'diff';
    if (entry.stdout || entry.stderr) return 'io';
    if (entry.argsJson) return 'args';
    return 'raw';
  }

  function entryKey(entry: ActivityLogEntry, index: number): string {
    return entry.id ?? `idx-${entry.timestampMs}-${index}`;
  }

  // ==================== PERSISTENT SHELL (MOUNTED ONCE) ====================
  root.replaceChildren();
  const shell = el('div', 'act-shell');

  // 1. Header
  const header = el('header', 'act-header');
  const titleBlock = el('div', 'act-title-block');
  const subtitleEl = el('p', 'act-subtitle');
  titleBlock.append(
    el('h1', 'act-title', 'Gemini Coding Bridge · 活动记录与调用审计台'),
    subtitleEl,
  );

  const kpis = el('div', 'act-kpis');
  const kpiToolsVal = el('strong', undefined, '0');
  const k1 = el('span', 'kpi-pill');
  k1.append('工具调用 ', kpiToolsVal);

  const kpiOkVal = el('strong', undefined, '0');
  const k2 = el('span', 'kpi-pill ok');
  k2.append('成功 ', kpiOkVal);

  const kpiErrVal = el('strong', undefined, '0');
  const k3 = el('span', 'kpi-pill err');
  k3.append('失败/异常 ', kpiErrVal);

  const kpiDurVal = el('strong', undefined, '0 ms');
  const k4 = el('span', 'kpi-pill');
  k4.append('累计耗时 ', kpiDurVal);

  const refreshBtn = el('button', 'btn', '刷新');
  refreshBtn.type = 'button';
  refreshBtn.dataset.testid = 'btn-activity-refresh';
  refreshBtn.addEventListener('click', () => {
    void controller
      .refreshState()
      .then((next) => {
        state = next;
        updateAllSections();
        showToast('已同步最新调用活动记录。');
      })
      .catch((err) => showToast(`刷新失败：${err instanceof Error ? err.message : String(err)}`));
  });

  const exportBtn = el('button', 'btn btn-primary', '导出审计 JSON');
  exportBtn.type = 'button';
  exportBtn.dataset.testid = 'btn-activity-export';
  exportBtn.addEventListener('click', () => {
    void controller
      .exportHostLogs()
      .then((jsonText) => {
        const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = `gcb-audit-${state?.checkpoint?.sessionId ?? 'logs'}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
        showToast('已导出完整 Host 权威审计日志 JSON。');
      })
      .catch((err) => showToast(`导出失败：${err instanceof Error ? err.message : String(err)}`));
  });

  kpis.append(k1, k2, k3, k4, refreshBtn, exportBtn);
  header.append(titleBlock, kpis);
  shell.appendChild(header);

  const toastEl = el('div', 'toast');
  toastEl.hidden = true;
  shell.appendChild(toastEl);

  // 2. Filter Bar (persistent search input & filter pills)
  const toolbar = el('div', 'act-toolbar');
  const filterGroup = el('div', 'filter-pills');
  const filterButtons = new Map<ActivityFilterKind, HTMLButtonElement>();
  for (const f of [
    { id: 'all', label: '全部 (0)' },
    { id: 'tool', label: '工具调用' },
    { id: 'approval', label: '安全审批' },
    { id: 'error', label: '仅看失败' },
    { id: 'protocol', label: '协议轮次' },
  ] as const) {
    const btn = el('button', `filter-btn ${filterKind === f.id ? 'active' : ''}`.trim(), f.label);
    btn.type = 'button';
    btn.dataset.testid = `filter-${f.id}`;
    btn.addEventListener('click', () => {
      if (filterKind === f.id) return;
      filterKind = f.id;
      syncFilterButtons();
      renderTimelineAndDetail(true);
    });
    filterButtons.set(f.id, btn);
    filterGroup.appendChild(btn);
  }

  const searchInput = el('input', 'search-input') as HTMLInputElement;
  searchInput.type = 'search';
  searchInput.placeholder = '按命令、文件路径、stdout/stderr 关键词搜索...';
  searchInput.value = searchQuery;
  searchInput.dataset.testid = 'input-activity-search';
  searchInput.addEventListener('input', () => {
    searchQuery = searchInput.value;
    renderTimelineAndDetail(true);
  });

  toolbar.append(filterGroup, searchInput);
  shell.appendChild(toolbar);

  // 3. Two-Pane Main Inspector
  const workspace = el('div', 'act-workspace');

  // Left Pane: Timeline List
  const listPane = el('section', 'act-list-pane');
  const listHead = el('div', 'pane-head');
  const listTitleEl = el('span', 'pane-title', '调用时间线 (0)');
  listHead.append(listTitleEl, el('span', 'item-meta', '按最新倒序'));
  listPane.appendChild(listHead);

  const listWrap = el('div', 'timeline-list');
  listWrap.dataset.testid = 'activity-timeline-list';
  listPane.appendChild(listWrap);

  // Right Pane: Detailed Call Inspector
  const detailPane = el('section', 'act-detail-pane');
  detailPane.dataset.testid = 'activity-detail-pane';

  workspace.append(listPane, detailPane);
  shell.appendChild(workspace);
  root.appendChild(shell);

  // ==================== LOCALIZED RENDERERS ====================
  function showToast(msg: string): void {
    toastText = msg;
    toastEl.textContent = toastText;
    toastEl.hidden = !toastText;
  }

  function syncFilterButtons(): void {
    for (const [id, btn] of filterButtons.entries()) {
      btn.classList.toggle('active', filterKind === id);
    }
  }

  function renderHeader(allLogs: ActivityLogEntry[]): void {
    const cp = state?.checkpoint ?? null;
    const stats = computeActivityStats(allLogs);
    subtitleEl.textContent = cp
      ? `当前项目：${cp.projectName} · 会话 ${cp.sessionId} · ${formatRoundLabel(cp.round, cp.maxRounds)} · 修改 ${cp.modifiedFiles.length} 个文件`
      : '暂无活动会话记录，在 Gemini 网页端启动任务后将实时同步每次工具调用的完整入参、输出与 Diff';

    kpiToolsVal.textContent = String(stats.toolCalls);
    kpiOkVal.textContent = String(stats.succeededTools);
    kpiErrVal.textContent = String(stats.failedEntries);
    kpiDurVal.textContent = formatDurationMs(stats.totalDurationMs);

    const allBtn = filterButtons.get('all');
    if (allBtn) {
      allBtn.textContent = `全部 (${allLogs.length})`;
    }
  }

  function updateSelectedHighlight(): void {
    const items = listWrap.querySelectorAll<HTMLButtonElement>('.timeline-item');
    for (const btn of Array.from(items)) {
      btn.classList.toggle('selected', btn.dataset.entryKey === selectedEntryId);
    }
  }

  function renderDetailPane(selectedEntry: ActivityLogEntry | null): void {
    detailPane.replaceChildren();

    const detailHead = el('div', 'pane-head');
    detailHead.append(
      el(
        'span',
        'pane-title',
        selectedEntry
          ? `调用详情 · ${selectedEntry.toolName ?? selectedEntry.kind.toUpperCase()}（第 ${selectedEntry.round} 轮）`
          : '调用详情',
      ),
      el(
        'span',
        'item-meta',
        selectedEntry ? new Date(selectedEntry.timestampMs).toLocaleString() : '',
      ),
    );
    detailPane.appendChild(detailHead);

    if (!selectedEntry) {
      detailPane.appendChild(
        el('div', 'empty-box', '在左侧选择任意一条调用记录即可查看完整入参、命令输出与代码 Diff。'),
      );
      return;
    }

    const body = el('div', 'detail-body');

    // Structured 4-cell metadata strip
    const metaStrip = el('div', 'meta-strip');
    const cells: Array<{ label: string; value: string }> = [
      { label: '工具 / 类型', value: selectedEntry.toolName ?? selectedEntry.kind.toUpperCase() },
      {
        label: '执行状态 / 退出码',
        value:
          typeof selectedEntry.exitCode === 'number'
            ? `${selectedEntry.exitCode === 0 ? '成功' : '失败'} (exit ${selectedEntry.exitCode})`
            : selectedEntry.status === 'ok'
              ? '成功'
              : selectedEntry.status === 'error'
                ? '失败'
                : selectedEntry.kind === 'approval'
                  ? '安全审批'
                  : '已记录',
      },
      { label: '实际耗时', value: formatDurationMs(selectedEntry.durationMs) },
      { label: '所属轮次', value: `第 ${selectedEntry.round} 轮` },
    ];
    for (const c of cells) {
      const cell = el('div', 'meta-cell');
      cell.append(el('span', 'meta-label', c.label), el('span', 'meta-value', c.value));
      metaStrip.appendChild(cell);
    }
    body.appendChild(metaStrip);

    // Command line or target file paths highlight
    if (selectedEntry.commandLine) {
      const cmdBanner = el('div', 'command-banner');
      cmdBanner.dataset.testid = 'detail-command-line';
      cmdBanner.appendChild(el('code', 'command-text', `$ ${selectedEntry.commandLine}`));
      const copyCmdBtn = el('button', 'btn', '复制命令');
      copyCmdBtn.type = 'button';
      copyCmdBtn.addEventListener('click', () => {
        void navigator.clipboard?.writeText(selectedEntry.commandLine!);
        showToast('已复制完整命令到剪贴板。');
      });
      cmdBanner.appendChild(copyCmdBtn);
      body.appendChild(cmdBanner);
    }

    if (selectedEntry.targetPaths && selectedEntry.targetPaths.length > 0) {
      const pathsRow = el('div', 'path-chips');
      pathsRow.dataset.testid = 'detail-target-paths';
      for (const p of selectedEntry.targetPaths) {
        pathsRow.appendChild(el('span', 'tag tool', p));
      }
      body.appendChild(pathsRow);
    }

    // 4-Tab Detail Switcher (localized update: only re-renders right detail pane)
    const tabsRow = el('div', 'detail-tabs');
    const tabStrip = el('div', 'tab-strip');
    for (const t of [
      { id: 'io', label: '输出 (stdout / stderr)' },
      { id: 'args', label: '入参 (Args)' },
      { id: 'diff', label: '代码 Diff' },
      { id: 'raw', label: '原始 JSON' },
    ] as const) {
      const tb = el('button', `tab-btn ${activeTab === t.id ? 'active' : ''}`.trim(), t.label);
      tb.type = 'button';
      tb.dataset.testid = `detail-tab-${t.id}`;
      tb.addEventListener('click', () => {
        if (activeTab === t.id) return;
        activeTab = t.id;
        renderDetailPane(selectedEntry);
      });
      tabStrip.appendChild(tb);
    }
    tabsRow.appendChild(tabStrip);
    body.appendChild(tabsRow);

    const contentBox = el('div');
    contentBox.dataset.testid = 'detail-tab-content';

    if (activeTab === 'io') {
      if (selectedEntry.stdout || selectedEntry.stderr) {
        if (selectedEntry.stdout) {
          contentBox.append(
            el('span', 'stream-label', 'STDOUT 标准输出'),
            el('pre', 'code-block', selectedEntry.stdout),
          );
        }
        if (selectedEntry.stderr) {
          const errLbl = el('span', 'stream-label err', 'STDERR 错误输出');
          errLbl.style.marginTop = selectedEntry.stdout ? '10px' : '0';
          contentBox.append(errLbl, el('pre', 'code-block', selectedEntry.stderr));
        }
      } else if (selectedEntry.rawOutputJson || selectedEntry.detail) {
        contentBox.append(
          el('span', 'stream-label', '返回结果摘要'),
          el('pre', 'code-block', selectedEntry.rawOutputJson ?? selectedEntry.detail ?? ''),
        );
      } else {
        contentBox.appendChild(el('div', 'empty-box', '该条目无标准输出内容。'));
      }
    } else if (activeTab === 'args') {
      if (selectedEntry.argsJson) {
        contentBox.appendChild(el('pre', 'code-block', selectedEntry.argsJson));
      } else {
        contentBox.appendChild(el('div', 'empty-box', '该条目未携带工具入参对象。'));
      }
    } else if (activeTab === 'diff') {
      if (selectedEntry.diff) {
        const diffWrap = el('div', 'diff-viewer');
        for (const line of selectedEntry.diff.split(/\r?\n/)) {
          const cls =
            line.startsWith('+') && !line.startsWith('+++')
              ? 'add'
              : line.startsWith('-') && !line.startsWith('---')
                ? 'del'
                : line.startsWith('@@')
                  ? 'hunk'
                  : '';
          diffWrap.appendChild(el('div', `diff-line ${cls}`.trim(), line));
        }
        contentBox.appendChild(diffWrap);
      } else {
        contentBox.appendChild(el('div', 'empty-box', '该调用未产生代码变更 Diff。'));
      }
    } else {
      contentBox.appendChild(
        el(
          'pre',
          'code-block',
          selectedEntry.rawOutputJson ??
            selectedEntry.detail ??
            JSON.stringify(selectedEntry, null, 2),
        ),
      );
    }

    body.appendChild(contentBox);
    detailPane.appendChild(body);
  }

  function renderTimelineAndDetail(resetScroll = false): void {
    const cp = state?.checkpoint ?? null;
    const allLogs = [...(cp?.logs ?? [])].reverse();
    const filtered = filterActivityEntries(allLogs, { kind: filterKind, search: searchQuery });
    currentFiltered = filtered;

    // Ensure selected item stays valid
    let selectedEntry: ActivityLogEntry | null = null;
    if (filtered.length > 0) {
      const matched = filtered.find((e, idx) => entryKey(e, idx) === selectedEntryId);
      if (matched) {
        selectedEntry = matched;
      } else {
        selectedEntry = filtered[0]!;
        selectedEntryId = entryKey(selectedEntry, 0);
        activeTab = pickDefaultTab(selectedEntry);
      }
    } else {
      selectedEntryId = null;
    }

    listTitleEl.textContent = `调用时间线 (${filtered.length})`;

    const nextListSig = filtered
      .map((e, idx) => `${entryKey(e, idx)}:${e.status ?? ''}:${e.exitCode ?? ''}:${e.summary}`)
      .join('|');

    if (nextListSig !== lastListSignature || listWrap.childElementCount === 0) {
      const savedScrollTop = resetScroll ? 0 : listWrap.scrollTop;
      lastListSignature = nextListSig;
      listWrap.replaceChildren();

      if (filtered.length === 0) {
        listWrap.appendChild(el('div', 'empty-box', '没有匹配的调用记录。'));
      } else {
        filtered.forEach((entry, idx) => {
          const key = entryKey(entry, idx);
          const isSelected = key === selectedEntryId;
          const itemBtn = el(
            'button',
            `timeline-item ${isSelected ? 'selected' : ''}`.trim(),
          );
          itemBtn.type = 'button';
          itemBtn.dataset.testid = `timeline-item-${idx}`;
          itemBtn.dataset.entryKey = key;
          itemBtn.addEventListener('click', () => {
            if (selectedEntryId === key) return;
            selectedEntryId = key;
            activeTab = pickDefaultTab(entry);
            // Localized update: only toggle highlight & re-render right detail pane!
            updateSelectedHighlight();
            renderDetailPane(entry);
          });

          const top = el('div', 'item-top');
          const badges = el('div', 'item-badges');
          badges.appendChild(el('span', 'tag', `R${entry.round}`));
          badges.appendChild(
            el('span', `tag ${entry.toolName ? 'tool' : ''}`.trim(), entry.toolName ?? entry.kind.toUpperCase()),
          );
          if (typeof entry.exitCode === 'number') {
            badges.appendChild(
              el('span', `tag ${entry.exitCode === 0 ? 'ok' : 'err'}`, `exit ${entry.exitCode}`),
            );
          } else if (entry.status === 'ok') {
            badges.appendChild(el('span', 'tag ok', '成功'));
          } else if (entry.status === 'error' || entry.kind === 'error') {
            badges.appendChild(el('span', 'tag err', '失败'));
          } else if (entry.kind === 'approval') {
            badges.appendChild(el('span', 'tag warn', '审批'));
          }

          const rightMeta = el(
            'span',
            'item-meta',
            `${entry.durationMs !== undefined ? `${formatDurationMs(entry.durationMs)} · ` : ''}${new Date(entry.timestampMs).toLocaleTimeString()}`,
          );
          top.append(badges, rightMeta);

          const subline =
            entry.commandLine ??
            (entry.targetPaths && entry.targetPaths.length > 0 ? entry.targetPaths.join(', ') : '');

          itemBtn.append(top, el('div', 'item-summary', entry.summary));
          if (subline) {
            itemBtn.appendChild(el('div', 'item-sub', subline));
          }
          listWrap.appendChild(itemBtn);
        });
      }
      listWrap.scrollTop = savedScrollTop;
    } else {
      updateSelectedHighlight();
    }

    renderDetailPane(selectedEntry);
  }

  function updateAllSections(): void {
    const cp = state?.checkpoint ?? null;
    const allLogs = [...(cp?.logs ?? [])].reverse();
    renderHeader(allLogs);
    syncFilterButtons();
    renderTimelineAndDetail(false);
  }

  updateAllSections();

  return {
    updateState(next: BridgeDashboardState) {
      state = next;
      updateAllSections();
    },
    getFilteredCount() {
      return currentFiltered.length;
    },
  };
}
