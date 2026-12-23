import { ActivityLogEntry, SubagentSummaryRecord } from '../../storage/indexeddb';
import { collectDiffLogs, el, renderDiffLines } from './dom-helpers';

export interface DiffInspectorPaneContext {
  modifiedFiles: string[];
  hasCheckpoint: boolean;
  reversedLogs: ActivityLogEntry[];
  subagents?: SubagentSummaryRecord[];
  restoreLatestCheckpoint: () => Promise<string[]>;
  showToast: (message: string) => void;
}

export function renderDiffInspectorPane(
  container: HTMLElement,
  ctx: DiffInspectorPaneContext,
): void {
  const diffLogs = collectDiffLogs(ctx.reversedLogs, ctx.subagents);
  const headRow = el('div', 'wb-row');
  headRow.appendChild(el('strong', undefined, `已修改文件 (${ctx.modifiedFiles.length})`));
  if (ctx.hasCheckpoint && ctx.modifiedFiles.length > 0) {
    const undoBtn = el('button', 'wb-btn wb-btn-danger', '回滚最近修改');
    undoBtn.dataset.testid = 'wb-btn-rollback';
    undoBtn.addEventListener('click', () => {
      void ctx
        .restoreLatestCheckpoint()
        .then((files) => ctx.showToast(`已安全回滚 ${files.length} 个文件至修改前快照。`))
        .catch((err) =>
          ctx.showToast(`回滚失败：${err instanceof Error ? err.message : String(err)}`),
        );
    });
    headRow.appendChild(undoBtn);
  }
  container.appendChild(headRow);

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

  for (const dl of diffLogs) {
    const prefix = dl.subagentId ? `@${dl.subagentId} · ` : '';
    container.appendChild(
      el('div', 'wb-muted', `${prefix}R${dl.round} · ${dl.targetPaths?.join(', ') || dl.summary}`),
    );
    renderDiffLines(container, dl.diff!);
  }
}
