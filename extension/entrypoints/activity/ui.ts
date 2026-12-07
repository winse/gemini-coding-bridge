import {
  ActivityFilterKind,
  computeActivityStats,
  filterActivityEntries,
  formatDurationMs,
} from '../../src/activity/model';
import { BridgeDashboardState } from '../../src/runtime-messages';
import { ActivityLogEntry } from '../../src/storage/indexeddb';

export interface ActivityPageController {
  refreshState(): Promise<BridgeDashboardState>;
  exportHostLogs(): Promise<string>;
}

type DetailTabKey = 'io' | 'args' | 'diff' | 'raw';

/**
 * Pure native DOM renderer (`textContent` only) for the Full-Screen Activity & Call Audit Inspector.
 * Solves WebCodex's opaque activity logs by exposing exact input args, commands, target files,
 * wall-clock duration, exit codes, separated stdout/stderr, and colorized unified diffs.
 */
export function mountActivityPageApp(root: HTMLElement, controller: ActivityPageController) {
  let state: BridgeDashboardState | null = null;
  let filterKind: ActivityFilterKind = 'all';
  let searchQuery = '';
  let selectedEntryId: string | null = null;
  let activeTab: DetailTabKey = 'io';
  let toastText: string | null = null;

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

  function showToast(msg: string): void {
    toastText = msg;
    render();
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

  function render(): void {
    root.replaceChildren();
    const shell = el('div', 'act-shell');
    const cp = state?.checkpoint ?? null;
    const allLogs = [...(cp?.logs ?? [])].reverse();
    const stats = computeActivityStats(allLogs);
    const filtered = filterActivityEntries(allLogs, { kind: filterKind, search: searchQuery });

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

    // 1. Header with KPI pills & actions
    const header = el('header', 'act-header');
    const titleBlock = el('div', 'act-title-block');
    titleBlock.append(
      el('h1', 'act-title', 'Gemini Coding Bridge · 活动记录与调用审计台'),
      el(
        'p',
        'act-subtitle',
        cp
          ? `当前项目：${cp.projectName} · 会话 ${cp.sessionId} · 第 ${cp.round}/${cp.maxRounds} 轮 · 修改 ${cp.modifiedFiles.length} 个文件`
          : '暂无活动会话记录，在 Gemini 网页端启动任务后将实时同步每次工具调用的完整入参、输出与 Diff',
      ),
    );

    const kpis = el('div', 'act-kpis');
    const k1 = el('span', 'kpi-pill');
    k1.append('工具调用 ', el('strong', undefined, String(stats.toolCalls)));
    const k2 = el('span', 'kpi-pill ok');
    k2.append('成功 ', el('strong', undefined, String(stats.succeededTools)));
    const k3 = el('span', 'kpi-pill err');
    k3.append('失败/异常 ', el('strong', undefined, String(stats.failedEntries)));
    const k4 = el('span', 'kpi-pill');
    k4.append('累计耗时 ', el('strong', undefined, formatDurationMs(stats.totalDurationMs)));

    const refreshBtn = el('button', 'btn', '刷新');
    refreshBtn.dataset.testid = 'btn-activity-refresh';
    refreshBtn.addEventListener('click', () => {
      void controller
        .refreshState()
        .then((next) => {
          state = next;
          showToast('已同步最新调用活动记录。');
        })
        .catch((err) => showToast(`刷新失败：${err instanceof Error ? err.message : String(err)}`));
    });

    const exportBtn = el('button', 'btn btn-primary', '导出审计 JSON');
    exportBtn.dataset.testid = 'btn-activity-export';
    exportBtn.addEventListener('click', () => {
      void controller
        .exportHostLogs()
        .then((jsonText) => {
          const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
          const url = URL.createObjectURL(blob);
          const a = document.createElement('a');
          a.href = url;
          a.download = `gcb-audit-${cp?.sessionId ?? 'logs'}.json`;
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

    if (toastText) {
      shell.appendChild(el('div', 'toast', toastText));
    }

    // 2. Filter Bar
    const toolbar = el('div', 'act-toolbar');
    const filterGroup = el('div', 'filter-pills');
    for (const f of [
      { id: 'all', label: `全部 (${allLogs.length})` },
      { id: 'tool', label: '工具调用' },
      { id: 'approval', label: '安全审批' },
      { id: 'error', label: '仅看失败' },
      { id: 'protocol', label: '协议轮次' },
    ] as const) {
      const btn = el(
        'button',
        `filter-btn ${filterKind === f.id ? 'active' : ''}`.trim(),
        f.label,
      );
      btn.type = 'button';
      btn.dataset.testid = `filter-${f.id}`;
      btn.addEventListener('click', () => {
        filterKind = f.id;
        render();
      });
      filterGroup.appendChild(btn);
    }

    const searchInput = el('input', 'search-input') as HTMLInputElement;
    searchInput.type = 'search';
    searchInput.placeholder = '按命令、文件路径、stdout/stderr 关键词搜索...';
    searchInput.value = searchQuery;
    searchInput.dataset.testid = 'input-activity-search';
    searchInput.addEventListener('input', () => {
      searchQuery = searchInput.value;
      render();
    });

    toolbar.append(filterGroup, searchInput);
    shell.appendChild(toolbar);

    // 3. Two-Pane Main Inspector
    const workspace = el('div', 'act-workspace');

    // Left Pane: Timeline List
    const listPane = el('section', 'act-list-pane');
    const listHead = el('div', 'pane-head');
    listHead.append(
      el('span', 'pane-title', `调用时间线 (${filtered.length})`),
      el('span', 'item-meta', '按最新倒序'),
    );
    listPane.appendChild(listHead);

    const listWrap = el('div', 'timeline-list');
    listWrap.dataset.testid = 'activity-timeline-list';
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
        itemBtn.addEventListener('click', () => {
          selectedEntryId = key;
          activeTab = pickDefaultTab(entry);
          render();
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
    listPane.appendChild(listWrap);

    // Right Pane: Detailed Call Inspector
    const detailPane = el('section', 'act-detail-pane');
    detailPane.dataset.testid = 'activity-detail-pane';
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
      detailPane.appendChild(el('div', 'empty-box', '在左侧选择任意一条调用记录即可查看完整入参、命令输出与代码 Diff。'));
    } else {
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
        copyCmdBtn.addEventListener('click', () => {
          void navigator.clipboard?.writeText(selectedEntry!.commandLine!);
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

      // 4-Tab Detail Switcher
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
          activeTab = t.id;
          render();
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
            const cls = line.startsWith('+') && !line.startsWith('+++')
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

    workspace.append(listPane, detailPane);
    shell.appendChild(workspace);
    root.appendChild(shell);
  }

  render();

  return {
    updateState(next: BridgeDashboardState) {
      state = next;
      render();
    },
  };
}
