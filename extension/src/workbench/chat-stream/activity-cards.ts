import { formatDurationMs } from '../../activity/model';
import { SubagentRoleName } from '../../protocol/schemas';
import {
  ActivityLogEntry,
  BackgroundJobRecord,
  ToolCallCardItem,
} from '../../storage/indexeddb';
import { createWorkbenchIcon, WorkbenchIconName } from '../icons';
import { el } from '../inspector';
import {
  classifyToolActivity,
  formatActivityGroupSummary,
  formatActivityItemPreview,
  ToolActivityCategory,
  TurnArtifactLink,
} from '../timeline';
import { ChatStreamStore } from './types';

export function iconForToolCategory(cat: ToolActivityCategory): WorkbenchIconName {
  switch (cat) {
    case 'command':
      return 'terminal';
    case 'read':
      return 'file-text';
    case 'search':
      return 'search';
    case 'edit':
      return 'pencil';
    case 'mcp':
      return 'plug';
    default:
      return 'layers';
  }
}

export function iconForArtifact(kind: TurnArtifactLink['icon']): WorkbenchIconName {
  switch (kind) {
    case 'json':
      return 'braces';
    case 'folder':
      return 'folder';
    case 'doc':
      return 'file-text';
    default:
      return 'file-code';
  }
}

export function iconForAgentRole(role: SubagentRoleName): WorkbenchIconName {
  switch (role) {
    case 'explore':
      return 'agent-explore';
    case 'coder':
      return 'agent-coder';
    case 'verifier':
      return 'agent-verifier';
    case 'reviewer':
      return 'agent-reviewer';
  }
}

export function findBackgroundJobForToolItem(
  item: ToolCallCardItem,
  bgJobs: readonly BackgroundJobRecord[],
): BackgroundJobRecord | null {
  if (bgJobs.length === 0) return null;
  const searchText = `${item.summary ?? ''} ${item.commandLine ?? ''}`;
  for (const job of bgJobs) {
    if (searchText.includes(job.jobId)) return job;
  }
  if (item.toolName === 'start_job' && item.commandLine) {
    const runningMatch = [...bgJobs]
      .reverse()
      .find((j) => j.status === 'running' && j.commandLine === item.commandLine);
    if (runningMatch) return runningMatch;
    const anyMatch = [...bgJobs].reverse().find((j) => j.commandLine === item.commandLine);
    if (anyMatch) return anyMatch;
  }
  if (item.toolName === 'run_command' && item.commandLine) {
    const runningMatch = [...bgJobs]
      .reverse()
      .find((j) => j.status === 'running' && j.commandLine === item.commandLine);
    if (runningMatch) return runningMatch;
  }
  return null;
}

export function findToolLogInspectorIndex(
  item: ToolCallCardItem,
  logs: readonly ActivityLogEntry[],
): number {
  const toolLogs = [...logs]
    .reverse()
    .filter((l) => l.toolName || l.kind === 'tool' || l.kind === 'error');
  if (item.logId) {
    const byId = toolLogs.findIndex((l) => l.id === item.logId);
    if (byId >= 0) return byId;
  }
  if (item.commandLine) {
    const byCmd = toolLogs.findIndex(
      (l) => l.toolName === item.toolName && l.commandLine === item.commandLine,
    );
    if (byCmd >= 0) return byCmd;
  }
  if (item.targetPaths && item.targetPaths.length > 0) {
    const firstPath = item.targetPaths[0];
    const byPath = toolLogs.findIndex(
      (l) => l.toolName === item.toolName && l.targetPaths?.includes(firstPath!),
    );
    if (byPath >= 0) return byPath;
  }
  const bySummary = toolLogs.findIndex(
    (l) => l.toolName === item.toolName && l.summary === item.summary,
  );
  if (bySummary >= 0) return bySummary;
  const fallback = toolLogs.findIndex((l) => l.toolName === item.toolName);
  return fallback >= 0 ? fallback : 0;
}

export function createCopyActionButton(
  getText: () => string,
  label = '复制',
): HTMLButtonElement {
  const btn = el('button', 'wb-action-icon-btn');
  btn.type = 'button';
  btn.title = label;
  btn.setAttribute('aria-label', label);
  const iconSlot = el('span', 'wb-action-icon-slot');
  iconSlot.appendChild(createWorkbenchIcon('copy', 'wb-svg-icon'));
  const textSlot = el('span', 'wb-action-label', label);
  btn.append(iconSlot, textSlot);
  btn.addEventListener('click', () => {
    const text = getText();
    if (!text) return;
    void navigator.clipboard?.writeText(text);
    iconSlot.replaceChildren(createWorkbenchIcon('check', 'wb-svg-icon'));
    textSlot.textContent = '已复制';
    btn.classList.add('copied');
    setTimeout(() => {
      if (!btn.isConnected) return;
      iconSlot.replaceChildren(createWorkbenchIcon('copy', 'wb-svg-icon'));
      textSlot.textContent = label;
      btn.classList.remove('copied');
    }, 1400);
  });
  return btn;
}

export function createShareActionButton(
  anchorTurnEl: HTMLElement,
  platformShort: string,
  onShareTurn: (anchorTurnEl: HTMLElement, platformShort: string) => void,
  label = '分享',
): HTMLButtonElement {
  const btn = el('button', 'wb-action-icon-btn');
  btn.type = 'button';
  btn.title = '截取长屏并分享';
  btn.setAttribute('aria-label', label);
  btn.dataset.testid = 'wb-share-turn-btn';
  const iconSlot = el('span', 'wb-action-icon-slot');
  iconSlot.appendChild(createWorkbenchIcon('share', 'wb-svg-icon'));
  const textSlot = el('span', 'wb-action-label', label);
  btn.append(iconSlot, textSlot);
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    onShareTurn(anchorTurnEl, platformShort);
  });
  return btn;
}

export function renderActivityItemRow(
  item: ToolCallCardItem,
  logs: ActivityLogEntry[],
  onInspectToolItem: (item: ToolCallCardItem, fallbackLogs?: ActivityLogEntry[]) => void,
  opts: { standalone?: boolean; leadingVerb?: string } = {},
): HTMLElement {
  const cat = classifyToolActivity(item.toolName);
  const isErr =
    item.status === 'error' ||
    item.status === 'rejected' ||
    (typeof item.exitCode === 'number' && item.exitCode !== 0);
  const btn = el(
    'button',
    `wb-activity-item ${opts.standalone ? 'wb-activity-single' : ''} ${cat === 'command' ? 'is-cmd' : ''} ${isErr ? 'is-err' : ''}`.trim(),
  );
  btn.type = 'button';
  btn.dataset.testid = `wb-tool-card-${item.toolName}`;

  const preview = formatActivityItemPreview(item);
  btn.title = preview ? `${item.toolName}: ${preview}` : item.toolName;

  const left = el('span', 'wb-activity-item-left');
  left.appendChild(createWorkbenchIcon(iconForToolCategory(cat), 'wb-svg-icon wb-activity-icon'));
  if (opts.leadingVerb) {
    left.appendChild(el('span', 'wb-activity-verb', opts.leadingVerb));
  }
  left.appendChild(el('span', 'wb-activity-preview', preview));

  const right = el('span', 'wb-activity-item-right');
  if (item.compactionLabel) {
    right.appendChild(el('span', 'wb-activity-tag', item.compactionLabel));
  }
  if (typeof item.exitCode === 'number' && item.exitCode !== 0) {
    right.appendChild(el('span', 'wb-activity-err', `exit ${item.exitCode}`));
  } else if (item.status === 'error') {
    right.appendChild(el('span', 'wb-activity-err', '失败'));
  } else if (item.status === 'rejected') {
    right.appendChild(el('span', 'wb-activity-err', '已拒绝'));
  } else if (item.status === 'running') {
    right.appendChild(el('span', 'wb-dot dot-running pulse'));
  }
  if (item.durationMs !== undefined && item.durationMs >= 20) {
    right.appendChild(el('span', 'wb-activity-dur', formatDurationMs(item.durationMs)));
  }

  btn.append(left);
  if (right.childNodes.length > 0) {
    btn.append(right);
  }
  btn.addEventListener('click', () => onInspectToolItem(item, logs));
  return btn;
}

export function renderActivityGroup(
  store: ChatStreamStore,
  groupKey: string,
  items: readonly ToolCallCardItem[],
  hasReadChain: boolean,
  logs: ActivityLogEntry[],
  callbacks: {
    render: () => void;
    onInspectToolItem: (item: ToolCallCardItem, fallbackLogs?: ActivityLogEntry[]) => void;
  },
): HTMLElement {
  const summary = formatActivityGroupSummary(items);
  // Standalone single non-chain tool item renders as a crisp one-line flat row without an extra fold
  if (items.length === 1 && !hasReadChain) {
    return renderActivityItemRow(items[0]!, logs, callbacks.onInspectToolItem, {
      standalone: true,
      leadingVerb: summary.label,
    });
  }

  const isExpanded = store.expandedChains.has(groupKey);
  const box = el(
    'div',
    `wb-activity-group ${isExpanded ? 'expanded' : ''} ${summary.hasError ? 'has-err' : ''}`.trim(),
  );
  box.dataset.testid = hasReadChain ? 'wb-tool-chain' : 'wb-activity-group';

  const toggle = el('button', 'wb-activity-head wb-chain-toggle');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', String(isExpanded));
  toggle.title = summary.tooltip;

  toggle.append(
    createWorkbenchIcon(iconForToolCategory(summary.icon), 'wb-svg-icon wb-activity-icon'),
    el('span', 'wb-activity-label', summary.label),
  );
  if (summary.detail) {
    toggle.appendChild(el('span', 'wb-activity-detail', summary.detail));
  }
  toggle.appendChild(createWorkbenchIcon('chevron-right', 'wb-svg-icon wb-activity-chevron'));

  toggle.addEventListener('click', () => {
    if (store.expandedChains.has(groupKey)) store.expandedChains.delete(groupKey);
    else store.expandedChains.add(groupKey);
    callbacks.render();
  });
  box.appendChild(toggle);

  if (isExpanded) {
    const rail = el('div', 'wb-activity-rail');
    for (const it of items) {
      rail.appendChild(renderActivityItemRow(it, logs, callbacks.onInspectToolItem));
    }
    box.appendChild(rail);
  }
  return box;
}

export function renderArtifactFooter(
  artifacts: readonly TurnArtifactLink[],
  testStatus: 'not_run' | 'pending_retest' | 'passed' | 'failed' | 'unknown' | undefined,
  onOpenDiffInspector: () => void,
): HTMLElement | null {
  const showTest = testStatus === 'passed' || testStatus === 'failed';
  if (artifacts.length === 0 && !showTest) return null;

  const bar = el('div', 'wb-artifact-bar');
  bar.dataset.testid = 'wb-artifact-links';

  const appendSep = () => {
    if (bar.childNodes.length > 0) {
      bar.appendChild(el('span', 'wb-artifact-sep', '·'));
    }
  };

  for (const art of artifacts) {
    appendSep();
    const link = el('button', 'wb-artifact-link');
    link.type = 'button';
    link.title = `查看 ${art.path} 变更 Diff`;
    link.append(
      createWorkbenchIcon(iconForArtifact(art.icon), 'wb-svg-icon wb-artifact-icon'),
      el('span', undefined, art.label),
    );
    link.addEventListener('click', () => {
      onOpenDiffInspector();
    });
    bar.appendChild(link);
  }

  if (testStatus === 'passed') {
    appendSep();
    const tag = el('span', 'wb-verify-inline ok');
    tag.append(
      createWorkbenchIcon('check', 'wb-svg-icon wb-verify-icon'),
      el('span', undefined, '测试已通过'),
    );
    bar.appendChild(tag);
  } else if (testStatus === 'failed') {
    appendSep();
    bar.appendChild(el('span', 'wb-verify-inline err', '测试未通过'));
  }

  return bar;
}
