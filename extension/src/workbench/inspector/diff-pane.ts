import { ActivityLogEntry } from '../../storage/indexeddb';
import { el, renderDiffLines } from './dom-helpers';

export interface DiffInspectorPaneContext {
  modifiedFiles: string[];
  hasCheckpoint: boolean;
  reversedLogs: ActivityLogEntry[];
  restoreLatestCheckpoint: () => Promise<string[]>;
  showToast: (message: string) => void;
}

export function renderDiffInspectorPane(
  container: HTMLElement,
  ctx: DiffInspectorPaneContext,
): void {
  const diffLogs = ctx.reversedLogs.filter((l) => Boolean(l.diff));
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
    container.appendChild(el('div', 'wb-muted', '当前会话尚未产生代码变更 Diff。'));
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
