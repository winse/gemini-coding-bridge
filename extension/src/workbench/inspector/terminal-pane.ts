import { formatDurationMs } from '../../activity/model';
import { ActivityLogEntry } from '../../storage/indexeddb';
import { el } from './dom-helpers';

export interface TerminalInspectorPaneContext {
  reversedLogs: ActivityLogEntry[];
  selectedLogIdx: number | null;
}

export function renderTerminalInspectorPane(
  container: HTMLElement,
  ctx: TerminalInspectorPaneContext,
): void {
  const toolLogs = ctx.reversedLogs.filter(
    (l) => l.toolName || l.kind === 'tool' || l.kind === 'error',
  );
  if (toolLogs.length === 0) {
    container.appendChild(el('div', 'wb-muted', '暂无工具与命令调用输出。'));
    return;
  }

  const activeLog = toolLogs[ctx.selectedLogIdx ?? 0] ?? toolLogs[0]!;
  const termHead = el('div', 'wb-row');
  termHead.appendChild(
    el(
      'span',
      undefined,
      `R${activeLog.round} · ${activeLog.toolName ?? activeLog.kind.toUpperCase()} (${formatDurationMs(activeLog.durationMs)})`,
    ),
  );
  if (activeLog.compactionLabel) {
    termHead.appendChild(
      el('span', 'wb-role-tag', `AI 回传已降噪 · ${activeLog.compactionLabel}`),
    );
  }
  container.appendChild(termHead);

  if (activeLog.commandLine) {
    container.appendChild(el('pre', 'wb-pre', `$ ${activeLog.commandLine}`));
  }
  if (activeLog.stdout) {
    container.append(
      el('div', 'wb-muted', 'STDOUT（本地完整缓冲）'),
      el('pre', 'wb-pre', activeLog.stdout),
    );
  }
  if (activeLog.stderr) {
    container.append(
      el('div', 'wb-muted', 'STDERR（本地完整缓冲）'),
      el('pre', 'wb-pre', activeLog.stderr),
    );
  }
  if (!activeLog.stdout && !activeLog.stderr && activeLog.rawOutputJson) {
    container.append(
      el('div', 'wb-muted', '返回结果'),
      el('pre', 'wb-pre', activeLog.rawOutputJson),
    );
  }
}
