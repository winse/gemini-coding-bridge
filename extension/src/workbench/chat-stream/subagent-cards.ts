import { formatDurationMs } from '../../activity/model';
import { SubagentRoleName } from '../../protocol/schemas';
import { SubagentSummaryRecord } from '../../storage/indexeddb';
import { createWorkbenchIcon } from '../icons';
import { el, formatSubagentStatus, ROLE_LABELS } from '../inspector';
import { formatSubagentInlineSummary } from '../timeline';
import { iconForAgentRole } from './activity-cards';
import { ChatStreamStore } from './types';

export function renderSubagentInlineRow(
  store: ChatStreamStore,
  groupKey: string,
  subagentIds: string[],
  allSubagents: SubagentSummaryRecord[],
  callbacks: {
    render: () => void;
    onSelectSubagentInFleet: (subagentId: string | null) => void;
  },
): HTMLElement {
  const info = formatSubagentInlineSummary(subagentIds, allSubagents);
  const isExpanded = store.expandedSubagentInline.has(groupKey);
  const box = el(
    'div',
    `wb-activity-group wb-subagent-inline ${isExpanded ? 'expanded' : ''}`.trim(),
  );
  box.dataset.testid = 'wb-subagent-group';

  const toggle = el('button', 'wb-activity-head');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', String(isExpanded));
  toggle.title = info.tooltip;

  const glyphs = el('span', 'wb-agent-glyphs');
  const previewRoles: SubagentRoleName[] =
    info.items.length > 0
      ? info.items.slice(0, 3).map((s) => s.role)
      : (['explore', 'coder', 'verifier'] as const).slice(
          0,
          Math.min(3, Math.max(1, subagentIds.length)),
        );
  for (let i = 0; i < previewRoles.length; i += 1) {
    const role = previewRoles[i]!;
    glyphs.appendChild(
      createWorkbenchIcon(
        iconForAgentRole(role),
        `wb-svg-icon wb-agent-glyph role-${role} slot-${i}`,
      ),
    );
  }

  toggle.append(
    glyphs,
    el('span', `wb-activity-label ${info.isRunning ? 'is-shimmer' : ''}`.trim(), info.label),
    createWorkbenchIcon('chevron-right', 'wb-svg-icon wb-activity-chevron'),
  );
  toggle.addEventListener('click', () => {
    if (info.items.length === 0) {
      callbacks.onSelectSubagentInFleet(null);
      return;
    }
    if (store.expandedSubagentInline.has(groupKey)) {
      store.expandedSubagentInline.delete(groupKey);
    } else {
      store.expandedSubagentInline.add(groupKey);
    }
    callbacks.render();
  });
  box.appendChild(toggle);

  if (isExpanded && info.items.length > 0) {
    const rail = el('div', 'wb-activity-rail');
    for (const sub of info.items) {
      const st = formatSubagentStatus(sub.status);
      const row = el('button', 'wb-activity-item wb-activity-subagent-item');
      row.type = 'button';
      row.dataset.testid = `wb-subagent-row-${sub.subagentId}`;
      const left = el('span', 'wb-activity-item-left');
      left.append(
        createWorkbenchIcon(
          iconForAgentRole(sub.role),
          `wb-svg-icon wb-agent-glyph role-${sub.role}`,
        ),
        el('span', 'wb-activity-preview', sub.title),
        el('span', 'wb-subagent-handle', `@${sub.subagentId}`),
      );
      const subElapsed = formatDurationMs(
        Math.max(0, (sub.finishedAtMs ?? Date.now()) - sub.startedAtMs),
      );
      const right = el('span', 'wb-activity-item-right');
      right.append(el('span', 'wb-activity-dur', subElapsed), el('span', st.badgeClass, st.label));
      row.append(left, right);
      row.addEventListener('click', () => {
        callbacks.onSelectSubagentInFleet(sub.subagentId);
      });
      rail.appendChild(row);
    }
    box.appendChild(rail);
  }

  return box;
}

export function renderSubagentGroupCard(
  store: ChatStreamStore,
  groupKey: string,
  mode: 'parallel' | 'chain',
  subagentIds: string[],
  allSubagents: SubagentSummaryRecord[],
  callbacks: {
    render: () => void;
    onSelectSubagentInFleet: (subagentId: string | null) => void;
  },
): HTMLElement {
  const byId = new Map(allSubagents.map((s) => [s.subagentId, s]));
  const items = subagentIds
    .map((id) => byId.get(id))
    .filter((s): s is SubagentSummaryRecord => Boolean(s));

  const runningCount = items.filter(
    (s) => s.status === 'running' || s.status === 'queued' || s.status === 'waiting_approval',
  ).length;
  const doneCount = items.filter((s) => s.status === 'completed').length;
  const isCollapsed = store.collapsedSubagentGroups.has(groupKey);

  const box = el('div', 'wb-subagent-group');
  box.dataset.testid = 'wb-subagent-group';

  const header = el('button', 'wb-subagent-group-head');
  header.type = 'button';

  const headLeft = el('div', 'wb-subagent-head-left');
  headLeft.append(
    el('span', 'wb-subagent-chevron', isCollapsed ? '▸' : '▾'),
    el(
      'span',
      'wb-subagent-group-title',
      mode === 'chain'
        ? `串联子代理流水线 · ${items.length || subagentIds.length} 步`
        : `并行子代理协作 · ${items.length || subagentIds.length} 路并发`,
    ),
  );

  const headRight = el('div', 'wb-subagent-head-right');
  const summaryParts: string[] = [];
  if (runningCount > 0) summaryParts.push(`${runningCount} 运行中`);
  summaryParts.push(`${doneCount}/${items.length || subagentIds.length} 已完成`);
  if (items.length > 0) {
    const minStart = Math.min(...items.map((s) => s.startedAtMs));
    const maxEnd = Math.max(...items.map((s) => s.finishedAtMs ?? Date.now()));
    summaryParts.push(formatDurationMs(Math.max(0, maxEnd - minStart)));
  }
  headRight.appendChild(el('span', 'wb-muted', summaryParts.join(' · ')));

  header.append(headLeft, headRight);
  header.addEventListener('click', () => {
    if (store.collapsedSubagentGroups.has(groupKey)) store.collapsedSubagentGroups.delete(groupKey);
    else store.collapsedSubagentGroups.add(groupKey);
    callbacks.render();
  });
  box.appendChild(header);

  if (!isCollapsed && items.length > 0) {
    const list = el('div', 'wb-subagent-rows');
    for (const sub of items) {
      const st = formatSubagentStatus(sub.status);
      const row = el('button', 'wb-subagent-row');
      row.type = 'button';
      row.dataset.testid = `wb-subagent-row-${sub.subagentId}`;

      const rowTop = el('div', 'wb-subagent-row-top');
      const rowTitleWrap = el('div', 'wb-subagent-row-title-wrap');
      rowTitleWrap.append(
        el('span', st.dotClass),
        el('span', 'wb-role-tag', ROLE_LABELS[sub.role]),
        el('span', 'wb-subagent-title', sub.title),
        el('span', 'wb-subagent-handle', `@${sub.subagentId}`),
      );
      if (sub.isolation === 'worktree') {
        rowTitleWrap.appendChild(
          el('span', 'wb-role-tag', sub.worktreeApplied ? 'worktree ✓' : 'worktree'),
        );
      }

      const subElapsed = formatDurationMs(
        Math.max(0, (sub.finishedAtMs ?? Date.now()) - sub.startedAtMs),
      );
      const rowMeta = el('div', 'wb-subagent-row-meta');
      rowMeta.append(
        el('span', 'wb-muted', `R${sub.round}/${sub.maxRounds} · ${subElapsed}`),
        el('span', st.badgeClass, st.label),
      );
      rowTop.append(rowTitleWrap, rowMeta);

      const previewLine = (sub.summary ?? sub.currentActivity ?? '').replace(/\s+/g, ' ').trim();
      const subLine = el('div', 'wb-subagent-row-sub', previewLine || '等待返回阶段结论...');

      row.append(rowTop, subLine);
      row.addEventListener('click', () => {
        callbacks.onSelectSubagentInFleet(sub.subagentId);
      });
      list.appendChild(row);
    }
    box.appendChild(list);
  }

  return box;
}
