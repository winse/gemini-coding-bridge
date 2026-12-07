import { formatDurationMs } from '../../src/activity/model';
import { buildApprovalCardModel } from '../../src/approval/policy-view';
import { PermissionMode } from '../../src/native/client';
import { SubagentRoleName } from '../../src/protocol/schemas';
import { BridgeDashboardState } from '../../src/runtime-messages';
import { deriveTurnFeedback } from '../../src/sidepanel/feedback-model';
import {
  ActivityLogEntry,
  BackgroundJobRecord,
  SubagentRunStatus,
  SubagentSummaryRecord,
  ToolCallCardItem,
} from '../../src/storage/indexeddb';
import { WebModelPlatform } from '../../src/storage/preferences';
import { renderSafeMarkdown } from '../../src/workbench/markdown';

export interface WorkbenchController {
  openSetupPage(): Promise<void>;
  openActivityPage(): Promise<void>;
  focusGeminiTab(tabId?: number, platform?: WebModelPlatform): Promise<void>;
  failoverPlatform?(targetPlatform: WebModelPlatform): Promise<void>;
  updateOutputFilter?(patch: {
    enableBuiltinCompactor?: boolean;
    enableRtk?: boolean;
  }): Promise<void>;
  sendProtocolReminder?(): Promise<void>;
  refreshMcpHub?(): Promise<void>;
  scanMcpImports?(): Promise<void>;
  importMcpJson?(jsonText: string): Promise<void>;
  toggleMcpServer?(serverId: string, enabled: boolean): Promise<void>;
  removeMcpServer?(serverId: string): Promise<void>;
  updateMcpToolPolicy?(params: {
    serverId: string;
    toolName: string;
    enabled?: boolean;
    readOnlyOverride?: boolean;
  }): Promise<void>;
  setProjectMcpTrust?(workspaceId: string, trusted: boolean): Promise<void>;
  pickWorkspace(): Promise<void>;
  selectWorkspace(workspaceId: string): Promise<void>;
  updatePreferences(patch: {
    mode?: PermissionMode;
    autoSend?: boolean;
    maxConcurrentWorkers?: number;
    preferredPlatform?: WebModelPlatform;
  }): Promise<void>;
  startTask(userTask: string): Promise<void>;
  enqueueSteering(instruction: string): Promise<void>;
  steerSubagent?(subagentId: string, instruction: string): Promise<void>;
  stopSubagent?(subagentId: string): Promise<void>;
  applySubagentWorktree?(subagentId: string): Promise<string[]>;
  discardSubagentWorktree?(subagentId: string): Promise<void>;
  stopBackgroundJob?(jobId: string): Promise<void>;
  confirmSend(): Promise<void>;
  decideApproval(decision: 'allow_once' | 'reject'): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<void>;
  requestCompaction(): Promise<string>;
  restoreLatestCheckpoint(): Promise<string[]>;
}

type RightTab = 'diff' | 'fleet' | 'mcp' | 'terminal' | 'progress';

const ROLE_LABELS: Record<SubagentRoleName, string> = {
  explore: 'explore',
  verifier: 'verifier',
  coder: 'coder',
  reviewer: 'reviewer',
};

function formatSubagentStatus(status: SubagentRunStatus): {
  label: string;
  dotClass: string;
  badgeClass: string;
} {
  switch (status) {
    case 'running':
      return { label: '运行中', dotClass: 'wb-dot dot-running pulse', badgeClass: 'wb-status-tag active' };
    case 'waiting_approval':
      return { label: '待审批', dotClass: 'wb-dot dot-warn pulse', badgeClass: 'wb-status-tag warn' };
    case 'completed':
      return { label: '已完成', dotClass: 'wb-dot dot-ok', badgeClass: 'wb-status-tag ok' };
    case 'queued':
      return { label: '排队中', dotClass: 'wb-dot', badgeClass: 'wb-status-tag' };
    case 'paused':
      return { label: '已暂停', dotClass: 'wb-dot dot-warn', badgeClass: 'wb-status-tag warn' };
    case 'failed':
      return { label: '失败', dotClass: 'wb-dot dot-err', badgeClass: 'wb-status-tag err' };
    case 'stopped':
      return { label: '已终止', dotClass: 'wb-dot', badgeClass: 'wb-status-tag' };
  }
}

/**
 * V5 Primary 3-Pane AI Coding Workbench (`workbench.html`).
 * Pure native DOM (`createElement` + `textContent` only — zero `innerHTML`).
 * Studio-grade restrained neutral light aesthetic inspired by Codex Desktop & Antigravity.
 * Features:
 * - Left: Workspace picker & session threads
 * - Center: Clean Markdown chat stream (raw GCB protocol stripped), Smart Sticky Scroll,
 *   Chain-Folded read-only tools, Collapsible Parallel/Chain Subagent Group cards,
 *   Consolidated Subagent/Root Approval cards, Protocol Drift 1-Click Reset & Gemini ⇄ AI Studio Live Failover,
 *   IME-safe Composer with `@subagent` direct steer
 * - Right: Parallel Subagent Fleet & Background Job Inspector, Local MCP Hub, Diff Review + Rollback,
 *   Terminal/Call Output (full uncompacted local buffer), and Round Progress + Output Compactor / RTK + /compact Handoff
 */
export function mountWorkbenchApp(root: HTMLElement, controller: WorkbenchController) {
  let state: BridgeDashboardState | null = null;
  let showLeft = true;
  let showRight = true;
  let rightTab: RightTab = 'diff';
  let expandedChains = new Set<string>();
  let collapsedSubagentGroups = new Set<string>();
  let selectedLogIdx: number | null = null;
  let selectedSubagentId: string | null = null;
  let subagentSteerDraft = '';
  let expandedMcpServers = new Set<string>();
  let mcpJsonDraft = '';
  let showMcpAddForm = false;
  let draftText = '';
  let stickyBottom = true;
  let showScrollBtn = false;
  let compactionText: string | null = null;
  let toastMsg: string | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;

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
    toastMsg = msg;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastMsg = null;
      render();
    }, 3200);
    render();
  }

  function renderDiffLines(container: HTMLElement, diffText: string): void {
    const box = el('div', 'wb-diff-box');
    for (const line of diffText.split(/\r?\n/)) {
      const cls =
        line.startsWith('+') && !line.startsWith('+++')
          ? 'add'
          : line.startsWith('-') && !line.startsWith('---')
            ? 'del'
            : line.startsWith('@@')
              ? 'hunk'
              : '';
      box.appendChild(el('div', `wb-diff-line ${cls}`.trim(), line));
    }
    container.appendChild(box);
  }

  function renderToolCard(item: ToolCallCardItem, logs: ActivityLogEntry[]): HTMLElement {
    const btn = el('button', 'wb-tool-card');
    btn.type = 'button';
    btn.dataset.testid = `wb-tool-card-${item.toolName}`;

    const left = el('div', 'wb-tool-left');
    if (item.toolName.startsWith('local_mcp__')) {
      const rest = item.toolName.slice('local_mcp__'.length);
      const [srv, raw] = rest.split('__');
      left.append(
        el('span', 'wb-role-tag', `MCP · ${srv ?? 'local'}`),
        el('span', 'wb-tool-name', raw ?? item.toolName),
        el('span', 'wb-tool-summary', item.summary),
      );
    } else {
      left.append(
        el('span', 'wb-tool-name', item.toolName),
        el('span', 'wb-tool-summary', item.summary),
      );
    }

    const right = el('div', 'wb-tool-right');
    if (item.compactionLabel) {
      right.appendChild(el('span', 'wb-role-tag', item.compactionLabel));
    }
    if (typeof item.exitCode === 'number') {
      right.appendChild(
        el('span', item.exitCode === 0 ? 'wb-badge-ok' : 'wb-badge-err', `exit ${item.exitCode}`),
      );
    } else if (item.status === 'ok') {
      right.appendChild(el('span', 'wb-badge-ok', '✓'));
    } else if (item.status === 'error') {
      right.appendChild(el('span', 'wb-badge-err', '✗'));
    }
    if (item.durationMs !== undefined) {
      right.appendChild(el('span', undefined, formatDurationMs(item.durationMs)));
    }

    btn.append(left, right);
    btn.addEventListener('click', () => {
      showRight = true;
      const reversed = [...logs].reverse();
      const idx = reversed.findIndex(
        (l) => l.toolName === item.toolName && (item.commandLine ? l.commandLine === item.commandLine : true),
      );
      selectedLogIdx = idx >= 0 ? idx : 0;
      rightTab = item.toolName === 'edit_files' || item.toolName === 'write_file' ? 'diff' : 'terminal';
      render();
    });
    return btn;
  }

  function renderSubagentGroupCard(
    groupKey: string,
    mode: 'parallel' | 'chain',
    subagentIds: string[],
    allSubagents: SubagentSummaryRecord[],
  ): HTMLElement {
    const byId = new Map(allSubagents.map((s) => [s.subagentId, s]));
    const items = subagentIds
      .map((id) => byId.get(id))
      .filter((s): s is SubagentSummaryRecord => Boolean(s));

    const runningCount = items.filter(
      (s) => s.status === 'running' || s.status === 'queued' || s.status === 'waiting_approval',
    ).length;
    const doneCount = items.filter((s) => s.status === 'completed').length;
    const isCollapsed = collapsedSubagentGroups.has(groupKey);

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
      if (isCollapsed) collapsedSubagentGroups.delete(groupKey);
      else collapsedSubagentGroups.add(groupKey);
      render();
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
        const subLine = el(
          'div',
          'wb-subagent-row-sub',
          previewLine || '等待返回阶段结论...',
        );

        row.append(rowTop, subLine);
        row.addEventListener('click', () => {
          showRight = true;
          rightTab = 'fleet';
          selectedSubagentId = sub.subagentId;
          render();
        });
        list.appendChild(row);
      }
      box.appendChild(list);
    }

    return box;
  }

  async function handleSubmitSubagentSteer(subagentId: string): Promise<void> {
    const text = subagentSteerDraft.trim();
    if (!text) return;
    subagentSteerDraft = '';
    try {
      if (controller.steerSubagent) {
        await controller.steerSubagent(subagentId, text);
      } else {
        await controller.enqueueSteering(`@${subagentId} ${text}`);
      }
      showToast(`已向子代理 @${subagentId} 发送定向指令。`);
    } catch (err) {
      showToast(`发送失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleFailoverTo(targetPlatform: WebModelPlatform): Promise<void> {
    if (!controller.failoverPlatform) return;
    const label = targetPlatform === 'aistudio' ? 'Google AI Studio' : 'Gemini Web';
    try {
      await controller.failoverPlatform(targetPlatform);
      showToast(`已切换至 ${label} 通道并携带会话上下文续跑。`);
    } catch (err) {
      showToast(`切换通道失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleSubmitComposer(): Promise<void> {
    const text = draftText.trim();
    if (!text) return;

    // Built-in slash commands (Cursor / Claude Code / OpenCode style)
    if (text === '/compact') {
      draftText = '';
      try {
        compactionText = await controller.requestCompaction();
        showRight = true;
        rightTab = 'progress';
        showToast('已生成跨会话交接摘要，可直接复制到新会话续跑。');
      } catch (err) {
        showToast(`生成交接摘要失败：${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    if (text === '/undo') {
      draftText = '';
      try {
        const restored = await controller.restoreLatestCheckpoint();
        showToast(`已回滚 ${restored.length} 个文件至修改前快照。`);
      } catch (err) {
        showToast(`回滚失败：${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    if (text === '/review') {
      draftText = '';
      showRight = true;
      rightTab = 'diff';
      render();
      return;
    }
    if (text === '/agents') {
      draftText = '';
      showRight = true;
      rightTab = 'fleet';
      selectedSubagentId = null;
      render();
      return;
    }
    if (text === '/mcp') {
      draftText = '';
      showRight = true;
      rightTab = 'mcp';
      render();
      return;
    }

    const cp = state?.checkpoint;
    const isActiveRun =
      cp &&
      ['BINDING', 'WAIT_AI', 'PARSE', 'APPROVAL', 'EXECUTE', 'WAIT_SUBAGENTS', 'WAIT_JOBS', 'CHECKPOINT', 'SEND_RESULT'].includes(
        cp.state,
      );

    // Direct `@subagent-id ...` works even after Root paused/completed if the subagent exists!
    const directSubMatch = text.match(/^@([a-zA-Z0-9_-]+)\s+([\s\S]+)$/);
    if (
      directSubMatch &&
      cp?.subagents?.some((s) => s.subagentId === directSubMatch[1]) &&
      controller.steerSubagent
    ) {
      draftText = '';
      try {
        await controller.steerSubagent(directSubMatch[1]!, directSubMatch[2]!.trim());
        showToast(`已向子代理 @${directSubMatch[1]} 发送定向指令。`);
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    draftText = '';
    try {
      if (isActiveRun) {
        await controller.enqueueSteering(text);
        showToast('已加入运行中纠偏队列，下一轮回传时自动注入给 AI。');
      } else {
        await controller.startTask(text);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  }

  function renderFleetInspector(
    container: HTMLElement,
    subagents: SubagentSummaryRecord[],
    bgJobs: BackgroundJobRecord[],
  ): void {
    const pool = state?.checkpoint?.workerPoolStatus;
    const selectedSub = selectedSubagentId
      ? subagents.find((s) => s.subagentId === selectedSubagentId) ?? null
      : null;

    if (selectedSubagentId && !selectedSub) {
      selectedSubagentId = null;
    }

    if (selectedSub) {
      const detail = el('div', 'wb-subagent-detail');
      detail.dataset.testid = 'wb-subagent-detail';

      const navBar = el('div', 'wb-row');
      const backBtn = el('button', 'wb-btn wb-btn-ghost', '← 返回并行总览');
      backBtn.type = 'button';
      backBtn.dataset.testid = 'wb-subagent-back';
      backBtn.addEventListener('click', () => {
        selectedSubagentId = null;
        render();
      });

      const navRight = el('div', 'wb-composer-left');
      const st = formatSubagentStatus(selectedSub.status);
      navRight.appendChild(el('span', st.badgeClass, st.label));
      if (
        (selectedSub.status === 'running' ||
          selectedSub.status === 'queued' ||
          selectedSub.status === 'waiting_approval') &&
        controller.stopSubagent
      ) {
        const stopSubBtn = el('button', 'wb-btn wb-btn-danger', '终止子代理');
        stopSubBtn.type = 'button';
        stopSubBtn.dataset.testid = 'wb-btn-stop-subagent';
        stopSubBtn.addEventListener('click', () => {
          void controller
            .stopSubagent!(selectedSub.subagentId)
            .then(() => showToast(`已终止子代理 @${selectedSub.subagentId}`))
            .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
        });
        navRight.appendChild(stopSubBtn);
      }
      navBar.append(backBtn, navRight);
      detail.appendChild(navBar);

      // Identity & Scope Card
      const metaCard = el('div', 'wb-fleet-card');
      const titleRow = el('div', 'wb-subagent-row-title-wrap');
      titleRow.append(
        el('span', st.dotClass),
        el('span', 'wb-role-tag', ROLE_LABELS[selectedSub.role]),
        el('strong', undefined, selectedSub.title),
        el('span', 'wb-subagent-handle', `@${selectedSub.subagentId}`),
      );
      metaCard.appendChild(titleRow);

      const scopeInfo: string[] = [
        `轮次 R${selectedSub.round}/${selectedSub.maxRounds}`,
        selectedSub.isolation === 'worktree' ? 'Git Worktree 隔离副本' : '共享工作区路径租约',
      ];
      if (selectedSub.scopePaths && selectedSub.scopePaths.length > 0) {
        scopeInfo.push(`授权路径: ${selectedSub.scopePaths.join(', ')}`);
      }
      metaCard.appendChild(el('div', 'wb-muted', scopeInfo.join(' · ')));
      if (selectedSub.currentActivity) {
        metaCard.appendChild(el('div', 'wb-subagent-activity-line', selectedSub.currentActivity));
      }
      detail.appendChild(metaCard);

      // Git Worktree Diff & Apply Card
      if (
        selectedSub.isolation === 'worktree' &&
        (selectedSub.worktreeWorkspaceId || selectedSub.worktreeDiff)
      ) {
        const wtCard = el('div', 'wb-fleet-card');
        const wtHead = el('div', 'wb-row');
        wtHead.appendChild(
          el('strong', undefined, `Worktree 隔离变更 (${selectedSub.modifiedFiles.length})`),
        );
        if (selectedSub.worktreeApplied) {
          wtHead.appendChild(el('span', 'wb-badge-ok', '✓ 已合入主工作区'));
        } else if (selectedSub.worktreeDiscarded) {
          wtHead.appendChild(el('span', 'wb-status-tag', '已丢弃副本'));
        } else if (selectedSub.worktreeWorkspaceId) {
          const wtBtns = el('div', 'wb-composer-left');
          if (controller.discardSubagentWorktree) {
            const discardBtn = el('button', 'wb-btn wb-btn-danger', '丢弃副本');
            discardBtn.type = 'button';
            discardBtn.dataset.testid = 'wb-btn-discard-worktree';
            discardBtn.addEventListener('click', () => {
              void controller
                .discardSubagentWorktree!(selectedSub.subagentId)
                .then(() => showToast(`已丢弃并清理 @${selectedSub.subagentId} 的独立 Worktree 副本。`))
                .catch((err) => showToast(`清理失败：${err instanceof Error ? err.message : String(err)}`));
            });
            wtBtns.appendChild(discardBtn);
          }
          if (controller.applySubagentWorktree) {
            const applyBtn = el('button', 'wb-btn wb-btn-primary', '合入主工作区');
            applyBtn.type = 'button';
            applyBtn.dataset.testid = 'wb-btn-apply-worktree';
            applyBtn.disabled = selectedSub.modifiedFiles.length === 0;
            applyBtn.addEventListener('click', () => {
              void controller
                .applySubagentWorktree!(selectedSub.subagentId)
                .then((files) =>
                  showToast(`已将 @${selectedSub.subagentId} 的 ${files.length} 个文件合入主工作区（支持 /undo 回滚）。`),
                )
                .catch((err) => showToast(`合入失败：${err instanceof Error ? err.message : String(err)}`));
            });
            wtBtns.appendChild(applyBtn);
          }
          wtHead.appendChild(wtBtns);
        }
        wtCard.appendChild(wtHead);

        if (selectedSub.modifiedFiles.length > 0) {
          const fileRow = el('div', 'wb-composer-left');
          for (const f of selectedSub.modifiedFiles) {
            fileRow.appendChild(el('span', 'md-file-mention', f));
          }
          wtCard.appendChild(fileRow);
        }
        if (selectedSub.worktreeDiff) {
          renderDiffLines(wtCard, selectedSub.worktreeDiff);
        } else {
          wtCard.appendChild(el('div', 'wb-muted', '该 Worktree 尚未产生未提交文件差异。'));
        }
        detail.appendChild(wtCard);
      }

      // Final / Partial Summary Card
      if (selectedSub.summary) {
        const sumCard = el('div', 'wb-fleet-card');
        sumCard.appendChild(el('div', 'wb-sec-label', '子代理产出结论'));
        const mdBox = el('div');
        renderSafeMarkdown(mdBox, selectedSub.summary);
        sumCard.appendChild(mdBox);
        detail.appendChild(sumCard);
      }

      // Isolated Transcript & Tool Calls
      const traceCard = el('div', 'wb-fleet-card');
      traceCard.appendChild(
        el('div', 'wb-sec-label', `独立执行轨迹 (${selectedSub.logs.length} 条记录)`),
      );
      if (selectedSub.logs.length === 0) {
        traceCard.appendChild(el('div', 'wb-muted', '暂无工具调用记录。'));
      } else {
        const logList = el('div', 'wb-subagent-log-list');
        for (const lg of selectedSub.logs.slice(-12)) {
          const line = el('div', 'wb-subagent-log-item');
          line.append(
            el('span', 'wb-tool-name', lg.toolName ?? lg.kind),
            el('span', 'wb-subagent-log-text', `R${lg.round} · ${lg.summary}`),
          );
          logList.appendChild(line);
        }
        traceCard.appendChild(logList);
      }
      detail.appendChild(traceCard);

      // Targeted @subagent Steer / Follow-up Box
      const steerBox = el('div', 'wb-subagent-steer-box');
      const steerInput = el('input', 'wb-subagent-steer-input') as HTMLInputElement;
      steerInput.type = 'text';
      steerInput.dataset.testid = 'wb-subagent-steer-input';
      steerInput.value = subagentSteerDraft;
      steerInput.placeholder = `向 @${selectedSub.subagentId} 发送追加或纠偏指令...`;
      steerInput.addEventListener('input', () => {
        subagentSteerDraft = steerInput.value;
      });
      steerInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          void handleSubmitSubagentSteer(selectedSub.subagentId);
        }
      });

      const steerBtn = el('button', 'wb-btn wb-btn-primary', '发送 →');
      steerBtn.type = 'button';
      steerBtn.dataset.testid = 'wb-subagent-steer-submit';
      steerBtn.addEventListener('click', () => {
        void handleSubmitSubagentSteer(selectedSub.subagentId);
      });
      steerBox.append(steerInput, steerBtn);
      detail.appendChild(steerBox);

      container.appendChild(detail);
      return;
    }

    // Overview Mode
    const workingSubs = subagents.filter(
      (s) => s.status === 'running' || s.status === 'queued' || s.status === 'waiting_approval',
    ).length;
    const doneSubs = subagents.filter((s) => s.status === 'completed').length;
    const runningJobs = bgJobs.filter((j) => j.status === 'running').length;

    const summaryStrip = el('div', 'wb-fleet-card');
    summaryStrip.dataset.testid = 'wb-fleet-summary';
    const sumTop = el('div', 'wb-row');
    sumTop.append(
      el('strong', undefined, '并行子代理与后台作业'),
      el(
        'span',
        'wb-muted',
        pool
          ? `并发槽位 ${pool.activeWorkers}/${pool.maxConcurrency}${pool.degradedSerial ? ' (串行保护)' : ''}`
          : '并发上限 3',
      ),
    );
    const metricsRow = el('div', 'wb-fleet-metrics');
    metricsRow.append(
      el('span', 'wb-fleet-metric', `${workingSubs} 子代理运行中`),
      el('span', 'wb-fleet-metric', `${doneSubs} 已完成`),
      el('span', 'wb-fleet-metric', `${runningJobs} 后台作业`),
    );
    const limitRow = el('div', 'wb-row');
    limitRow.appendChild(el('span', 'wb-muted', '后台并发标签上限'));
    const limitSeg = el('div', 'wb-mode-seg');
    const currentLimit = state?.preferences.maxConcurrentWorkers ?? pool?.maxConcurrency ?? 3;
    for (const n of [1, 2, 3, 4] as const) {
      const nb = el(
        'button',
        `wb-mode-btn ${currentLimit === n ? 'active' : ''}`.trim(),
        String(n),
      );
      nb.type = 'button';
      nb.dataset.testid = `wb-concurrency-btn-${n}`;
      nb.addEventListener('click', () => {
        void controller.updatePreferences({ maxConcurrentWorkers: n });
      });
      limitSeg.appendChild(nb);
    }
    limitRow.appendChild(limitSeg);

    summaryStrip.append(sumTop, metricsRow, limitRow);
    container.appendChild(summaryStrip);

    // Section 1: Subagents
    const subSecLabel = el('div', 'wb-sec-label');
    subSecLabel.append(
      el('span', undefined, `子代理实例 (${subagents.length})`),
      el('span', 'wb-muted', subagents.length > 0 ? '点击查看独立轨迹' : ''),
    );
    container.appendChild(subSecLabel);

    if (subagents.length === 0) {
      container.appendChild(
        el('div', 'wb-muted', '主代理调用 spawn_subagents 后，将在此实时展示各路子代理进度与产出。'),
      );
    } else {
      for (const sub of subagents) {
        const st = formatSubagentStatus(sub.status);
        const card = el('button', 'wb-fleet-sub-card');
        card.type = 'button';
        card.dataset.testid = `wb-inspector-sub-${sub.subagentId}`;

        const top = el('div', 'wb-row');
        const left = el('div', 'wb-subagent-row-title-wrap');
        left.append(
          el('span', st.dotClass),
          el('span', 'wb-role-tag', ROLE_LABELS[sub.role]),
          el('strong', 'wb-subagent-title', sub.title),
        );
        top.append(left, el('span', st.badgeClass, st.label));

        const mid = el(
          'div',
          'wb-muted',
          `@${sub.subagentId} · R${sub.round}/${sub.maxRounds} · ${
            sub.isolation === 'worktree'
              ? sub.worktreeApplied
                ? 'Worktree 已合入'
                : 'Worktree 隔离'
              : '共享工作区'
          }`,
        );

        const bottomText = (sub.summary ?? sub.currentActivity ?? '').replace(/\s+/g, ' ').trim();
        const bottom = el('div', 'wb-subagent-row-sub', bottomText || '正在等待响应...');

        card.append(top, mid, bottom);
        card.addEventListener('click', () => {
          selectedSubagentId = sub.subagentId;
          render();
        });
        container.appendChild(card);
      }
    }

    // Section 2: Background Jobs (`start_job`)
    const jobSecLabel = el('div', 'wb-sec-label');
    jobSecLabel.appendChild(el('span', undefined, `后台异步命令 (${bgJobs.length})`));
    container.appendChild(jobSecLabel);

    if (bgJobs.length === 0) {
      container.appendChild(
        el('div', 'wb-muted', '长耗时编译、测试或第三方 CLI 通过 start_job 启动后在此后台流式输出。'),
      );
    } else {
      for (const job of bgJobs) {
        const jCard = el('div', 'wb-fleet-card');
        jCard.dataset.testid = `wb-bg-job-card-${job.jobId}`;

        const jTop = el('div', 'wb-row');
        jTop.appendChild(el('span', 'wb-tool-name', `$ ${job.commandLine}`));

        const jRight = el('div', 'wb-composer-left');
        if (job.compactionLabel) {
          jRight.appendChild(el('span', 'wb-role-tag', job.compactionLabel));
        }
        if (job.status === 'running') {
          jRight.appendChild(el('span', 'wb-status-tag active', '运行中'));
          if (controller.stopBackgroundJob) {
            const stopJobBtn = el('button', 'wb-btn wb-btn-danger', '终止');
            stopJobBtn.type = 'button';
            stopJobBtn.dataset.testid = `wb-btn-stop-job-${job.jobId}`;
            stopJobBtn.addEventListener('click', () => {
              void controller
                .stopBackgroundJob!(job.jobId)
                .then(() => showToast(`已终止后台作业 ${job.jobId}`))
                .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
            });
            jRight.appendChild(stopJobBtn);
          }
        } else if (job.status === 'completed') {
          jRight.appendChild(el('span', 'wb-badge-ok', `exit ${job.exitCode ?? 0}`));
        } else if (job.status === 'failed') {
          jRight.appendChild(el('span', 'wb-badge-err', `exit ${job.exitCode ?? -1}`));
        } else {
          jRight.appendChild(el('span', 'wb-status-tag', '已终止'));
        }
        jTop.appendChild(jRight);
        jCard.appendChild(jTop);

        jCard.appendChild(
          el('div', 'wb-muted', `${job.jobId} · 耗时 ${formatDurationMs(job.durationMs)}`),
        );

        const combinedOut = [job.stdout, job.stderr].filter(Boolean).join('\n').trim();
        if (combinedOut) {
          jCard.appendChild(el('pre', 'wb-pre', combinedOut.slice(-2000)));
        }
        container.appendChild(jCard);
      }
    }
  }

  function renderMcpInspector(container: HTMLElement): void {
    const hub = state?.mcpHub ?? {
      servers: [],
      tools: [],
      projectMcpPath: null,
      projectMcpTrusted: false,
    };
    const candidates = state?.mcpImportCandidates ?? [];
    const currentWsId =
      state?.checkpoint?.binding.workspaceId ??
      state?.preferences.selectedWorkspaceId ??
      state?.workspaces[0]?.workspaceId ??
      null;

    // Dual-Channel Golden Division Guidance Card
    const guideCard = el('div', 'wb-fleet-card');
    guideCard.dataset.testid = 'wb-mcp-dual-channel-card';
    guideCard.append(
      el('strong', undefined, '双通道 MCP 协同边界'),
      el(
        'div',
        'wb-muted',
        '1. 云端公网服务（GitHub / Workspace / Notion 等）：推荐直接在 Gemini 网页的 Customize → Connectors 开启，由 Google 服务器原生零配置执行，不占本地上下文。',
      ),
      el(
        'div',
        'wb-muted',
        '2. 本机命令行与内网服务（SQLite / Docker / Playwright / 内网 API）：在此由 Rust gcb-host 原生托管，使用 local_mcp__* 命名空间与三档安全审批。',
      ),
    );

    const actionRow = el('div', 'wb-composer-left');
    const toggleAddBtn = el(
      'button',
      'wb-btn wb-btn-primary',
      showMcpAddForm ? '收起配置框' : '+ 添加 / 导入 MCP JSON',
    );
    toggleAddBtn.type = 'button';
    toggleAddBtn.dataset.testid = 'wb-btn-toggle-mcp-add';
    toggleAddBtn.addEventListener('click', () => {
      showMcpAddForm = !showMcpAddForm;
      render();
    });
    actionRow.appendChild(toggleAddBtn);

    if (controller.scanMcpImports) {
      const scanBtn = el('button', 'wb-btn', '扫描 Claude/Cursor 配置');
      scanBtn.type = 'button';
      scanBtn.dataset.testid = 'wb-btn-scan-mcp';
      scanBtn.addEventListener('click', () => {
        void controller
          .scanMcpImports!()
          .then(() => showToast('已扫描本机 Claude Desktop / Cursor MCP 配置。'))
          .catch((err) => showToast(`扫描失败：${err instanceof Error ? err.message : String(err)}`));
      });
      actionRow.appendChild(scanBtn);
    }

    if (controller.refreshMcpHub) {
      const refBtn = el('button', 'wb-btn wb-btn-ghost', '↻ 刷新重连');
      refBtn.type = 'button';
      refBtn.dataset.testid = 'wb-btn-refresh-mcp';
      refBtn.addEventListener('click', () => {
        void controller
          .refreshMcpHub!()
          .then(() => showToast('已刷新本地 MCP 连接与工具目录。'))
          .catch((err) => showToast(`刷新失败：${err instanceof Error ? err.message : String(err)}`));
      });
      actionRow.appendChild(refBtn);
    }
    guideCard.appendChild(actionRow);
    container.appendChild(guideCard);

    // Untrusted Project `.mcp.json` Security Gate Banner
    if (hub.projectMcpPath && !hub.projectMcpTrusted && currentWsId && controller.setProjectMcpTrust) {
      const trustCard = el('div', 'wb-decision-card');
      trustCard.dataset.testid = 'wb-mcp-project-trust-card';
      trustCard.append(
        el('strong', undefined, '⚠ 检测到项目级 MCP 配置（待信任授权）'),
        el(
          'div',
          'wb-muted',
          `当前仓库包含 ${hub.projectMcpPath}。为防止陌生仓库自动执行恶意命令，需你确认信任后才会启动其中的本地 MCP 进程。`,
        ),
      );
      const trustBtn = el('button', 'wb-btn wb-btn-attention', '信任并启用此项目 MCP →');
      trustBtn.type = 'button';
      trustBtn.dataset.testid = 'wb-btn-trust-project-mcp';
      trustBtn.addEventListener('click', () => {
        void controller
          .setProjectMcpTrust!(currentWsId, true)
          .then(() => showToast('已信任并加载当前项目的本地 MCP 配置。'))
          .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
      });
      trustCard.appendChild(trustBtn);
      container.appendChild(trustCard);
    }

    // Add / Paste standard `mcpServers` JSON form
    if (showMcpAddForm && controller.importMcpJson) {
      const formCard = el('div', 'wb-fleet-card');
      formCard.dataset.testid = 'wb-mcp-import-form';
      formCard.appendChild(
        el('div', 'wb-sec-label', '粘贴兼容 Claude / Cursor 的 mcpServers JSON（支持 ${ENV_VAR}）'),
      );
      const ta = el('textarea', 'wb-textarea') as HTMLTextAreaElement;
      ta.dataset.testid = 'wb-mcp-json-input';
      ta.rows = 6;
      ta.value =
        mcpJsonDraft ||
        '{\n  "mcpServers": {\n    "sqlite_local": {\n      "command": "uvx",\n      "args": ["mcp-server-sqlite", "--db-path", "./dev.db"]\n    }\n  }\n}';
      if (!mcpJsonDraft) {
        mcpJsonDraft = ta.value;
      }
      ta.addEventListener('input', () => {
        mcpJsonDraft = ta.value;
      });
      const saveBtn = el('button', 'wb-btn wb-btn-primary', '保存并连接 →');
      saveBtn.type = 'button';
      saveBtn.dataset.testid = 'wb-btn-save-mcp-json';
      saveBtn.addEventListener('click', () => {
        void controller
          .importMcpJson!(mcpJsonDraft)
          .then(() => {
            showMcpAddForm = false;
            mcpJsonDraft = '';
            showToast('已导入并保存本地 MCP Server 配置（密钥仅保存在本机 Host）。');
          })
          .catch((err) => showToast(`导入失败：${err instanceof Error ? err.message : String(err)}`));
      });
      formCard.append(ta, saveBtn);
      container.appendChild(formCard);
    }

    // Discovered Claude / Cursor Import Candidates
    if (candidates.length > 0 && controller.importMcpJson) {
      const candSec = el('div', 'wb-fleet-card');
      candSec.dataset.testid = 'wb-mcp-candidates';
      candSec.appendChild(el('div', 'wb-sec-label', `发现本机可导入配置 (${candidates.length})`));
      for (const c of candidates) {
        const row = el('div', 'wb-fleet-card');
        const rTop = el('div', 'wb-row');
        rTop.append(
          el('strong', undefined, `${c.serverId} (${c.sourceApp})`),
          el('span', 'wb-role-tag', c.transport),
        );
        row.appendChild(rTop);
        row.appendChild(el('div', 'wb-muted', c.commandOrUrl));
        if (c.cloudOverlapHint) {
          row.appendChild(el('div', 'wb-muted', `💡 ${c.cloudOverlapHint}`));
        }
        const impBtn = el('button', 'wb-btn', '导入此服务');
        impBtn.type = 'button';
        impBtn.addEventListener('click', () => {
          const payload = JSON.stringify({ mcpServers: { [c.serverId]: c.config } });
          void controller
            .importMcpJson!(payload)
            .then(() => showToast(`已导入 ${c.serverId}`))
            .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
        });
        row.appendChild(impBtn);
        candSec.appendChild(row);
      }
      container.appendChild(candSec);
    }

    // Active / Configured Local MCP Servers List
    const srvLabel = el('div', 'wb-sec-label');
    srvLabel.append(
      el('span', undefined, `本地 MCP 服务 (${hub.servers.length})`),
      el('span', 'wb-muted', `已启用工具 ${hub.tools.length}`),
    );
    container.appendChild(srvLabel);

    if (hub.servers.length === 0) {
      container.appendChild(
        el('div', 'wb-muted', '尚未配置本地 MCP 服务。点击上方「+ 添加 / 导入 MCP JSON」即可接入本机 stdio 或内网 HTTP/SSE 工具。'),
      );
      return;
    }

    for (const srv of hub.servers) {
      const sCard = el('div', 'wb-fleet-card');
      sCard.dataset.testid = `wb-mcp-server-${srv.serverId}`;

      const sTop = el('div', 'wb-row');
      const sTitle = el('div', 'wb-subagent-row-title-wrap');
      const dotCls =
        srv.status === 'connected'
          ? 'wb-dot dot-ok'
          : srv.status === 'error'
            ? 'wb-dot dot-err'
            : 'wb-dot';
      sTitle.append(
        el('span', dotCls),
        el('strong', undefined, srv.serverId),
        el('span', 'wb-role-tag', srv.transport === 'streamable_http' ? 'HTTP/SSE' : 'stdio'),
      );
      if (srv.scope === 'project') {
        sTitle.appendChild(el('span', 'wb-role-tag', '项目级'));
      }

      const sControls = el('div', 'wb-composer-left');
      const statusText =
        srv.status === 'connected'
          ? `${srv.tools.filter((t) => t.enabled).length}/${srv.tools.length} 工具`
          : srv.status === 'untrusted_project'
            ? '待信任'
            : srv.status === 'error'
              ? '连接失败'
              : '已停用';
      sControls.appendChild(
        el(
          'span',
          srv.status === 'connected'
            ? 'wb-status-tag ok'
            : srv.status === 'error'
              ? 'wb-status-tag err'
              : 'wb-status-tag',
          statusText,
        ),
      );

      if (srv.scope === 'global' && controller.toggleMcpServer) {
        const togBtn = el('button', 'wb-btn wb-btn-ghost', srv.enabled ? '停用' : '启用');
        togBtn.type = 'button';
        togBtn.dataset.testid = `wb-mcp-toggle-${srv.serverId}`;
        togBtn.addEventListener('click', () => {
          void controller
            .toggleMcpServer!(srv.serverId, !srv.enabled)
            .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
        });
        sControls.appendChild(togBtn);
      }
      if (srv.scope === 'global' && controller.removeMcpServer) {
        const delBtn = el('button', 'wb-btn wb-btn-danger', '移除');
        delBtn.type = 'button';
        delBtn.addEventListener('click', () => {
          void controller
            .removeMcpServer!(srv.serverId)
            .then(() => showToast(`已移除本地 MCP 服务 ${srv.serverId}`))
            .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
        });
        sControls.appendChild(delBtn);
      }

      sTop.append(sTitle, sControls);
      sCard.appendChild(sTop);

      const endpointDesc =
        srv.transport === 'streamable_http'
          ? srv.url ?? ''
          : `${srv.command ?? ''} ${srv.args.join(' ')}`.trim();
      if (endpointDesc) {
        sCard.appendChild(el('div', 'wb-muted', endpointDesc));
      }
      if (srv.envKeys.length > 0 || srv.headerKeys.length > 0) {
        const secretKeys = [...srv.envKeys, ...srv.headerKeys];
        sCard.appendChild(
          el('div', 'wb-muted', `已托管密钥字段（Host 侧隔离）：${secretKeys.join(', ')}`),
        );
      }
      if (srv.cloudOverlapHint) {
        sCard.appendChild(el('div', 'wb-muted', `💡 ${srv.cloudOverlapHint}`));
      }
      if (srv.lastError) {
        sCard.appendChild(el('div', 'wb-badge-err', `错误：${srv.lastError}`));
      }

      const isExpanded = expandedMcpServers.has(srv.serverId);
      if (srv.tools.length > 0 || srv.stderrTail.length > 0) {
        const expBtn = el(
          'button',
          'wb-btn wb-btn-ghost',
          isExpanded
            ? `▾ 收起工具与日志`
            : `▸ 管理 ${srv.tools.length} 个工具${srv.stderrTail.length > 0 ? ' / 查看排障日志' : ''}`,
        );
        expBtn.type = 'button';
        expBtn.dataset.testid = `wb-mcp-expand-${srv.serverId}`;
        expBtn.addEventListener('click', () => {
          if (isExpanded) expandedMcpServers.delete(srv.serverId);
          else expandedMcpServers.add(srv.serverId);
          render();
        });
        sCard.appendChild(expBtn);
      }

      if (isExpanded) {
        for (const t of srv.tools) {
          const tRow = el('div', 'wb-subagent-log-item');
          const tLeft = el('div', 'wb-subagent-row-title-wrap');
          const chk = document.createElement('input');
          chk.type = 'checkbox';
          chk.checked = t.enabled;
          chk.disabled = srv.scope !== 'global' || !controller.updateMcpToolPolicy;
          chk.addEventListener('change', () => {
            void controller.updateMcpToolPolicy?.({
              serverId: srv.serverId,
              toolName: t.rawName,
              enabled: chk.checked,
            });
          });
          tLeft.append(
            chk,
            el('span', 'wb-tool-name', t.rawName),
            el('span', 'wb-muted', t.effectiveReadOnly ? '只读免批' : '写/需审批'),
          );
          tRow.append(tLeft, el('div', 'wb-muted', t.description.slice(0, 80)));
          sCard.appendChild(tRow);
        }
        if (srv.stderrTail.length > 0) {
          sCard.append(
            el('div', 'wb-muted', 'STDERR 诊断日志'),
            el('pre', 'wb-pre', srv.stderrTail.join('\n')),
          );
        }
      }

      container.appendChild(sCard);
    }
  }

  function render(): void {
    const prevStream = root.querySelector<HTMLElement>('.wb-stream');
    const prevScrollTop = prevStream ? prevStream.scrollTop : 0;

    // Preserve active input focus & cursor across background poller re-renders
    const activeEl = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
    const activeTestId = activeEl?.dataset?.testid ?? null;
    const selStart = activeEl && 'selectionStart' in activeEl ? activeEl.selectionStart : null;
    const selEnd = activeEl && 'selectionEnd' in activeEl ? activeEl.selectionEnd : null;

    root.replaceChildren();
    const cp = state?.checkpoint ?? null;
    const subagents = cp?.subagents ?? [];
    const bgJobs = cp?.backgroundJobs ?? [];
    const feedback = state ? deriveTurnFeedback(state) : null;
    const isActiveRun = Boolean(
      cp &&
        ['BINDING', 'WAIT_AI', 'PARSE', 'APPROVAL', 'EXECUTE', 'WAIT_SUBAGENTS', 'WAIT_JOBS', 'CHECKPOINT', 'SEND_RESULT'].includes(
          cp.state,
        ),
    );
    const currentPlatform: WebModelPlatform =
      (isActiveRun ? cp?.platform : undefined) ??
      state?.preferences.preferredPlatform ??
      'gemini';
    const currentPlatformShort = currentPlatform === 'aistudio' ? 'AI Studio' : 'Gemini';

    const layout = el(
      'div',
      `wb-layout ${!showLeft ? 'hide-left' : ''} ${!showRight ? 'hide-right' : ''}`.trim(),
    );

    // ================= LEFT PANE =================
    const leftPane = el('aside', 'wb-left');
    const brandBar = el('div', 'wb-brand-bar');
    brandBar.append(
      el('span', 'wb-brand-title', 'Gemini Coding Bridge'),
      el('span', 'wb-pill', 'V5'),
    );
    leftPane.appendChild(brandBar);

    const wsSec = el('div', 'wb-left-section');
    const wsHead = el('div', 'wb-sec-label');
    wsHead.append(el('span', undefined, '当前项目工作区'));
    const addWsBtn = el('button', 'wb-btn wb-btn-ghost', '+ 授权');
    addWsBtn.style.padding = '1px 5px';
    addWsBtn.style.fontSize = '11px';
    addWsBtn.addEventListener('click', () => void controller.pickWorkspace());
    wsHead.appendChild(addWsBtn);
    wsSec.appendChild(wsHead);

    const wsSelect = el('select', 'wb-select') as HTMLSelectElement;
    wsSelect.dataset.testid = 'wb-workspace-select';
    const workspaces = state?.workspaces ?? [];
    if (workspaces.length === 0) {
      const opt = el('option', undefined, '未授权项目目录');
      opt.value = '';
      wsSelect.appendChild(opt);
    } else {
      for (const w of workspaces) {
        const opt = el('option', undefined, w.name);
        opt.value = w.workspaceId;
        if (w.workspaceId === state?.preferences.selectedWorkspaceId) {
          opt.selected = true;
        }
        wsSelect.appendChild(opt);
      }
      wsSelect.addEventListener('change', () => {
        if (wsSelect.value) void controller.selectWorkspace(wsSelect.value);
      });
    }
    wsSec.appendChild(wsSelect);
    leftPane.appendChild(wsSec);

    const sessSecHead = el('div', 'wb-left-section');
    sessSecHead.appendChild(el('div', 'wb-sec-label', '会话线程'));
    leftPane.appendChild(sessSecHead);

    const sessList = el('div', 'wb-session-list');
    if (cp) {
      const item = el('button', 'wb-session-item active');
      item.type = 'button';
      const top = el('div', 'wb-session-top');
      top.append(
        el('span', undefined, cp.projectName),
        el('span', 'wb-muted', `${cp.platform === 'aistudio' ? 'AI Studio · ' : ''}R${cp.round}`),
      );
      item.append(top, el('div', 'wb-session-sub', cp.currentActivity ?? cp.recentSummary));
      sessList.appendChild(item);

      // Compact sub-tree of active/completed subagents in left thread sidebar
      for (const sub of subagents) {
        const st = formatSubagentStatus(sub.status);
        const subBtn = el(
          'button',
          `wb-session-subitem ${selectedSubagentId === sub.subagentId && rightTab === 'fleet' ? 'active' : ''}`.trim(),
        );
        subBtn.type = 'button';
        const subLeft = el('div', 'wb-subagent-row-title-wrap');
        subLeft.append(
          el('span', st.dotClass),
          el('span', 'wb-session-subname', `@${sub.subagentId}`),
        );
        subBtn.append(subLeft, el('span', 'wb-muted', st.label));
        subBtn.addEventListener('click', () => {
          showRight = true;
          rightTab = 'fleet';
          selectedSubagentId = sub.subagentId;
          render();
        });
        sessList.appendChild(subBtn);
      }
    } else {
      const empty = el('div', 'wb-muted', '发起任务后将在此记录会话线程。');
      empty.style.padding = '8px 4px';
      sessList.appendChild(empty);
    }
    leftPane.appendChild(sessList);

    const leftFooter = el('div', 'wb-left-footer');
    const hostLine = el('div', 'wb-row');
    hostLine.append(
      el('span', 'wb-muted', state?.hostConnected ? '● Rust Host 已连接' : '○ Host 未连接'),
      el('span', 'wb-muted', state?.hostInfo ? `v${state.hostInfo.hostVersion}` : ''),
    );
    const navRow = el('div', 'wb-row');
    const setupNavBtn = el('button', 'wb-btn', '初始化配置');
    setupNavBtn.addEventListener('click', () => void controller.openSetupPage());
    const actNavBtn = el('button', 'wb-btn', '活动审计 ↗');
    actNavBtn.addEventListener('click', () => void controller.openActivityPage());
    navRow.append(setupNavBtn, actNavBtn);
    leftFooter.append(hostLine, navRow);
    leftPane.appendChild(leftFooter);

    // ================= CENTER MAIN CHAT =================
    const centerPane = el('main', 'wb-center');
    const topbar = el('header', 'wb-topbar');
    const topLeft = el('div', 'wb-topbar-left');

    const toggleLeftBtn = el('button', 'wb-btn wb-btn-ghost', showLeft ? '◧' : '☰');
    toggleLeftBtn.title = '切换左侧栏';
    toggleLeftBtn.addEventListener('click', () => {
      showLeft = !showLeft;
      render();
    });
    topLeft.appendChild(toggleLeftBtn);

    if (feedback) {
      const pillCls =
        feedback.actor === 'busy_ai' || feedback.actor === 'busy_local'
          ? 'busy'
          : feedback.actor === 'need_user'
            ? 'need_user'
            : feedback.actor === 'done'
              ? 'done'
              : '';
      const statusPill = el('span', `wb-pill ${pillCls}`.trim());
      statusPill.dataset.testid = 'wb-turn-pill';
      statusPill.append(
        el('span', `wb-dot ${feedback.isAnimating ? 'pulse' : ''}`.trim()),
        el('span', undefined, feedback.actorLabel),
      );
      topLeft.appendChild(statusPill);
    }

    // V5 Phase 1: Output Filter / RTK status pill
    const outFilter = state?.outputFilter ?? state?.hostInfo?.outputFilter ?? null;
    if (outFilter) {
      const rtkActive = outFilter.rtk.available && outFilter.enableRtk;
      const compActive = rtkActive || outFilter.enableBuiltinCompactor;
      const savedSuffix =
        cp?.lastCompactionSavedPercent && cp.lastCompactionSavedPercent > 0
          ? ` · 省流 ${cp.lastCompactionSavedPercent}%`
          : '';
      const filterText = rtkActive
        ? `RTK 降噪${savedSuffix}`
        : outFilter.enableBuiltinCompactor
          ? `语义降噪${savedSuffix}`
          : '输出降噪已关';
      const filterPill = el('button', 'wb-pill clickable');
      filterPill.type = 'button';
      filterPill.dataset.testid = 'wb-topbar-output-filter-pill';
      filterPill.append(
        el('span', compActive ? 'wb-dot dot-ok' : 'wb-dot'),
        el('span', undefined, filterText),
      );
      filterPill.addEventListener('click', () => {
        showRight = true;
        rightTab = 'progress';
        render();
      });
      topLeft.appendChild(filterPill);
    }

    const activeMcpToolCount = state?.mcpHub?.tools.length ?? 0;
    const mcpServerCount = state?.mcpHub?.servers.length ?? 0;
    if (mcpServerCount > 0 || state?.mcpHub?.projectMcpPath) {
      const mcpPill = el('button', 'wb-pill clickable');
      mcpPill.type = 'button';
      mcpPill.dataset.testid = 'wb-topbar-mcp-pill';
      mcpPill.append(
        el('span', activeMcpToolCount > 0 ? 'wb-dot dot-ok' : 'wb-dot'),
        el('span', undefined, `本地 MCP · ${activeMcpToolCount} 工具`),
      );
      mcpPill.addEventListener('click', () => {
        showRight = true;
        rightTab = 'mcp';
        render();
      });
      topLeft.appendChild(mcpPill);
    }

    if (subagents.length > 0 || bgJobs.length > 0) {
      const workingCount = subagents.filter(
        (s) => s.status === 'running' || s.status === 'queued' || s.status === 'waiting_approval',
      ).length;
      const doneCount = subagents.filter((s) => s.status === 'completed').length;
      const runningBg = bgJobs.filter((j) => j.status === 'running').length;
      const fleetPill = el('button', 'wb-pill clickable');
      fleetPill.type = 'button';
      fleetPill.dataset.testid = 'wb-topbar-fleet-pill';
      fleetPill.append(
        el('span', workingCount > 0 || runningBg > 0 ? 'wb-dot dot-running pulse' : 'wb-dot dot-ok'),
        el(
          'span',
          undefined,
          `子代理 ${workingCount > 0 ? `${workingCount} 运行中 · ` : ''}${doneCount}/${subagents.length} 完成${
            runningBg > 0 ? ` · ${runningBg} 后台作业` : ''
          }`,
        ),
      );
      fleetPill.addEventListener('click', () => {
        showRight = true;
        rightTab = 'fleet';
        selectedSubagentId = null;
        render();
      });
      topLeft.appendChild(fleetPill);
    }

    const topRight = el('div', 'wb-topbar-right');

    // V5 Phase 3: Segmented Dual-Channel Switcher `[Gemini Web | AI Studio]`
    const platformSeg = el('div', 'wb-mode-seg');
    platformSeg.dataset.testid = 'wb-platform-switcher';
    for (const p of [
      { id: 'gemini', label: 'Gemini Web' },
      { id: 'aistudio', label: 'AI Studio' },
    ] as const) {
      const pb = el(
        'button',
        `wb-mode-btn ${currentPlatform === p.id ? 'active' : ''}`.trim(),
        p.label,
      );
      pb.type = 'button';
      pb.dataset.testid = `wb-platform-btn-${p.id}`;
      pb.addEventListener('click', () => {
        if (currentPlatform === p.id) return;
        if (isActiveRun) {
          showToast('任务正在执行中，如需热备迁移请先暂停或使用交接面板切换。');
          return;
        }
        void controller
          .updatePreferences({ preferredPlatform: p.id })
          .then(() =>
            showToast(
              `已切换默认模型入口至 ${p.id === 'aistudio' ? 'Google AI Studio' : 'Gemini Web'}。`,
            ),
          )
          .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
      });
      platformSeg.appendChild(pb);
    }

    const geminiPill = el('button', 'wb-pill clickable');
    geminiPill.type = 'button';
    geminiPill.dataset.testid = 'wb-gemini-channel-pill';
    const hasMatchingChannelTab =
      state?.activeTabGemini &&
      (state.activeTabGemini.platform ?? 'gemini') === currentPlatform;
    geminiPill.textContent = hasMatchingChannelTab
      ? `${currentPlatformShort} 通道 · ${state!.activeTabGemini!.generating ? '流式输出中' : '已就绪'} ↗`
      : `${currentPlatformShort} 通道 · 点击打开 ↗`;
    geminiPill.addEventListener('click', () =>
      void controller.focusGeminiTab(undefined, currentPlatform),
    );

    const toggleRightBtn = el('button', 'wb-btn wb-btn-ghost', showRight ? '收起检查器' : '展开检查器');
    toggleRightBtn.addEventListener('click', () => {
      showRight = !showRight;
      render();
    });

    topRight.append(platformSeg, geminiPill, toggleRightBtn);
    topbar.append(topLeft, topRight);
    centerPane.appendChild(topbar);

    // Chat Stream Container with Smart Sticky Scroll
    const stream = el('div', 'wb-stream');
    stream.dataset.testid = 'wb-chat-stream';
    const streamInner = el('div', 'wb-stream-inner');

    const messages = cp?.messages ?? [];
    if (messages.length === 0 && !cp?.streamingText) {
      const hero = el('div', 'wb-empty-hero');
      hero.append(
        el('h2', undefined, '以工作台为主界面的多代理并行编程闭环'),
        el(
          'p',
          undefined,
          '支持 Gemini Web ⇄ Google AI Studio 双平台热备接力、终端长日志语义降噪与 RTK 压缩、以及协议漂移自动自愈；在这里专注干净对话、统一审批与 Worktree 变更合入。',
        ),
      );
      const quickGrid = el('div', 'wb-quick-prompts');
      for (const sample of [
        '并行检索鉴权、路由与数据库模块的核心调用链并输出架构小结',
        '后台启动全量测试，同时定位并修复最近改动引发的边界异常',
        '审查最近修改的代码，检查潜在并发竞争或资源泄漏隐患',
        '在独立 Worktree 中为工具函数补充单元测试并验证通过',
      ]) {
        const chip = el('button', 'wb-prompt-chip', sample);
        chip.type = 'button';
        chip.addEventListener('click', () => {
          draftText = sample;
          render();
        });
        quickGrid.appendChild(chip);
      }
      hero.appendChild(quickGrid);
      streamInner.appendChild(hero);
    } else {
      const msgPlatformShort = cp?.platform === 'aistudio' ? 'AI Studio' : 'Gemini';
      for (const msg of messages) {
        if (msg.role === 'user') {
          const wrap = el('div', 'wb-msg wb-msg-user');
          for (const part of msg.parts) {
            if (part.kind === 'steering') {
              wrap.appendChild(el('div', 'wb-steer-bubble', `↳ 运行中纠偏：${part.text}`));
            } else if (part.kind === 'text') {
              const bubble = el('div', 'wb-user-bubble');
              renderSafeMarkdown(bubble, part.text);
              wrap.appendChild(bubble);
            }
          }
          streamInner.appendChild(wrap);
        } else {
          const wrap = el('div', 'wb-msg wb-msg-assistant');
          const head = el('div', 'wb-assistant-head');
          head.append(
            el('span', undefined, `${msgPlatformShort} · 第 ${msg.round} 轮`),
            el('span', undefined, new Date(msg.timestampMs).toLocaleTimeString()),
          );
          const body = el('div', 'wb-assistant-body');

          for (let pIdx = 0; pIdx < msg.parts.length; pIdx++) {
            const part = msg.parts[pIdx]!;
            if (part.kind === 'text') {
              const mdHost = el('div');
              renderSafeMarkdown(mdHost, part.text);
              body.appendChild(mdHost);
            } else if (part.kind === 'tool_chain') {
              const chainKey = `${msg.id}-chain-${pIdx}`;
              const isExpanded = expandedChains.has(chainKey);
              const totalMs = part.items.reduce((acc, it) => acc + (it.durationMs ?? 0), 0);
              const chainBox = el('div', 'wb-tool-chain');
              chainBox.dataset.testid = 'wb-tool-chain';

              const toggle = el('button', 'wb-chain-toggle');
              toggle.type = 'button';
              toggle.append(
                el(
                  'span',
                  undefined,
                  `${isExpanded ? '▾' : '▸'} 已探索项目 · 执行 ${part.items.length} 项只读工具`,
                ),
                el('span', 'wb-muted', totalMs > 0 ? formatDurationMs(totalMs) : '点击展开'),
              );
              toggle.addEventListener('click', () => {
                if (isExpanded) expandedChains.delete(chainKey);
                else expandedChains.add(chainKey);
                render();
              });
              chainBox.appendChild(toggle);

              if (isExpanded) {
                const itemsWrap = el('div', 'wb-chain-items');
                for (const it of part.items) {
                  itemsWrap.appendChild(renderToolCard(it, cp?.logs ?? []));
                }
                chainBox.appendChild(itemsWrap);
              }
              body.appendChild(chainBox);
            } else if (part.kind === 'subagent_group') {
              body.appendChild(
                renderSubagentGroupCard(
                  `${msg.id}-sg-${pIdx}`,
                  part.mode,
                  part.subagentIds,
                  subagents,
                ),
              );
            } else if (part.kind === 'tool_card') {
              body.appendChild(renderToolCard(part.item, cp?.logs ?? []));
            } else if (part.kind === 'walkthrough') {
              const wt = el('div', 'wb-walkthrough-card');
              wt.dataset.testid = 'wb-walkthrough-card';
              const wtHead = el('div', 'wb-row');
              wtHead.append(
                el('strong', undefined, `✓ 任务闭环完成 · 共 ${part.rounds} 轮`),
                el(
                  'span',
                  part.testStatus === 'passed' ? 'wb-badge-ok' : 'wb-muted',
                  part.testStatus === 'passed' ? 'Host 测试已通过' : `测试状态：${part.testStatus}`,
                ),
              );
              const summaryDiv = el('div');
              renderSafeMarkdown(summaryDiv, part.summary);
              wt.append(wtHead, summaryDiv);

              if (part.modifiedFiles.length > 0) {
                const filesRow = el('div', 'wb-row');
                const chips = el('div', 'wb-composer-left');
                for (const f of part.modifiedFiles) {
                  chips.appendChild(el('span', 'md-file-mention', f));
                }
                const reviewBtn = el('button', 'wb-btn wb-btn-primary', '审查全部 Diff →');
                reviewBtn.addEventListener('click', () => {
                  showRight = true;
                  rightTab = 'diff';
                  render();
                });
                filesRow.append(chips, reviewBtn);
                wt.appendChild(filesRow);
              }
              body.appendChild(wt);
            }
          }

          wrap.append(head, body);
          streamInner.appendChild(wrap);
        }
      }
    }

    // Live Streaming Assistant Bubble (raw GCB fence stripped!)
    if (cp && (cp.streamingText || cp.streamingInFence)) {
      const livePlatformShort = cp.platform === 'aistudio' ? 'AI Studio' : 'Gemini';
      const liveWrap = el('div', 'wb-msg wb-msg-assistant');
      liveWrap.dataset.testid = 'wb-live-streaming';
      liveWrap.appendChild(
        el('div', 'wb-assistant-head', `${livePlatformShort} · 正在回复第 ${cp.round} 轮...`),
      );
      const liveBody = el('div', 'wb-assistant-body');
      if (cp.streamingText) {
        const mdHost = el('div');
        renderSafeMarkdown(mdHost, cp.streamingText);
        liveBody.appendChild(mdHost);
      }
      if (cp.streamingInFence) {
        const fencePill = el('div', 'wb-stream-fence-pill');
        fencePill.append(
          el('span', 'wb-dot dot-running pulse'),
          el('span', undefined, '正在组装本地工具调用指令（底层协议已自动隐藏）...'),
        );
        liveBody.appendChild(fencePill);
      }
      liveWrap.appendChild(liveBody);
      streamInner.appendChild(liveWrap);
    }

    // Never-Collapsed Inline Approval / Send-Confirm / Pause Decision Cards
    // Gemini Web Native Cloud Connector Confirmation Handoff Card!
    const subWaitingCloud = subagents.find((s) => Boolean(s.nativeConfirmationPending));
    const cloudPendingSummary =
      cp?.nativeConfirmationPending ||
      state?.activeTabGemini?.nativeConfirmationPending ||
      subWaitingCloud?.nativeConfirmationPending ||
      null;
    if (cloudPendingSummary) {
      const cloudCard = el('div', 'wb-decision-card');
      cloudCard.dataset.testid = 'wb-cloud-connector-confirm-card';
      cloudCard.append(
        el(
          'strong',
          undefined,
          subWaitingCloud
            ? `⚠ 子代理 @${subWaitingCloud.subagentId} 触发了 Gemini 云端连接器确认卡片`
            : '⚠ Gemini 云端连接器 (Customize → Connectors) 正在等待你在网页端确认',
        ),
        el('div', 'wb-muted', cloudPendingSummary),
      );
      const jumpBtn = el('button', 'wb-btn wb-btn-attention', '跳转至 Gemini 页面点击确认 ↗');
      jumpBtn.type = 'button';
      jumpBtn.dataset.testid = 'wb-btn-jump-cloud-confirm';
      jumpBtn.addEventListener('click', () => {
        void controller.focusGeminiTab(subWaitingCloud?.workerTabId);
      });
      cloudCard.appendChild(jumpBtn);
      streamInner.appendChild(cloudCard);
    }

    if (cp?.pendingApproval) {
      const approval = cp.pendingApproval;
      const model = buildApprovalCardModel(approval.preview);
      const card = el('div', 'wb-decision-card');
      card.dataset.testid = 'wb-inline-approval';

      const headRow = el('div', 'wb-row');
      headRow.appendChild(el('strong', undefined, `⚠ 安全审批 · ${model.headline}`));

      const metaBadges = el('div', 'wb-composer-left');
      if (approval.sourceSubagentId) {
        const srcPill = el(
          'span',
          'wb-role-tag',
          `子代理 · ${approval.sourceSubagentRole ?? 'worker'} · @${approval.sourceSubagentId}`,
        );
        srcPill.dataset.testid = 'wb-approval-source-pill';
        metaBadges.appendChild(srcPill);
      }
      if ((cp.approvalQueueCount ?? 0) > 1) {
        metaBadges.appendChild(
          el('span', 'wb-muted', `队列 1/${cp.approvalQueueCount}`),
        );
      }
      if (metaBadges.childNodes.length > 0) {
        headRow.appendChild(metaBadges);
      }

      card.append(
        headRow,
        el(
          'div',
          'wb-muted',
          approval.sourceSubagentTitle
            ? `${approval.sourceSubagentTitle} — ${model.subline}`
            : model.subline,
        ),
      );
      if (approval.preview.diff) {
        renderDiffLines(card, approval.preview.diff);
      } else if (approval.preview.command) {
        card.appendChild(el('pre', 'wb-pre', `$ ${approval.preview.command}`));
      }
      const btns = el('div', 'wb-composer-left');
      const allowBtn = el('button', 'wb-btn wb-btn-attention', '允许一次并继续 →');
      allowBtn.dataset.testid = 'wb-btn-approve';
      allowBtn.addEventListener('click', () => void controller.decideApproval('allow_once'));
      const rejBtn = el('button', 'wb-btn wb-btn-danger', '拒绝');
      rejBtn.addEventListener('click', () => void controller.decideApproval('reject'));
      btns.append(allowBtn, rejBtn);
      card.appendChild(btns);
      streamInner.appendChild(card);
    } else if (cp?.pendingOutboundText && (cp.state === 'SEND_RESULT' || cp.state === 'PAUSED')) {
      const card = el('div', 'wb-decision-card');
      card.dataset.testid = 'wb-inline-confirm-send';
      const targetName = cp.platform === 'aistudio' ? 'Google AI Studio' : 'Gemini';
      card.append(
        el('strong', undefined, `需要你确认 · 待发送下一轮至 ${targetName}`),
        el('div', 'wb-muted', cp.currentActivity ?? cp.pauseReason ?? '本地工具已完成，等待确认发送。'),
      );
      const btns = el('div', 'wb-composer-left');
      const sendBtn = el('button', 'wb-btn wb-btn-attention', `确认发送到 ${targetName} →`);
      sendBtn.dataset.testid = 'wb-btn-confirm-send';
      sendBtn.addEventListener('click', () => void controller.confirmSend());
      const stopBtn = el('button', 'wb-btn wb-btn-danger', '停止任务');
      stopBtn.addEventListener('click', () => void controller.stop());
      btns.append(sendBtn, stopBtn);
      card.appendChild(btns);
      streamInner.appendChild(card);
    } else if (cp?.state === 'PAUSED') {
      const card = el('div', 'wb-decision-card');
      card.dataset.testid = 'wb-inline-paused';
      const pausedHeadline = cp.aiQuestion
        ? 'AI 向你提问 · 需要决策'
        : cp.platformBlockedPaused
          ? '⚠ 当前模型通道触发限流或异常 · 可一键热备切换续跑'
          : cp.driftPaused
            ? '⚠ 协议漂移自动保护已暂停 · 可一键重置协议或切换通道'
            : '任务已暂停 · 需要你介入';
      card.append(
        el('strong', undefined, pausedHeadline),
        el('div', 'wb-muted', cp.pauseReason ?? '请查看原因后决定是否继续。'),
      );
      const btns = el('div', 'wb-composer-left');
      btns.style.flexWrap = 'wrap';

      const altPlatform: WebModelPlatform =
        (cp.platform ?? currentPlatform) === 'aistudio' ? 'gemini' : 'aistudio';
      const altPlatformLabel =
        altPlatform === 'aistudio' ? 'Google AI Studio' : 'Gemini Web';

      if (cp.driftPaused && controller.sendProtocolReminder) {
        const remindBtn = el('button', 'wb-btn wb-btn-attention', '一键发送完整协议重置 →');
        remindBtn.type = 'button';
        remindBtn.dataset.testid = 'wb-btn-protocol-reset';
        remindBtn.addEventListener('click', () => {
          void controller
            .sendProtocolReminder!()
            .then(() => showToast('已生成并提交完整 GCB/1 协议重置提醒。'))
            .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
        });
        btns.appendChild(remindBtn);
      }

      if (controller.failoverPlatform) {
        const failoverBtn = el(
          'button',
          cp.platformBlockedPaused ? 'wb-btn wb-btn-attention' : 'wb-btn',
          `一键切换至 ${altPlatformLabel} 续跑 →`,
        );
        failoverBtn.type = 'button';
        failoverBtn.dataset.testid = 'wb-btn-failover-platform';
        failoverBtn.addEventListener('click', () => {
          void handleFailoverTo(altPlatform);
        });
        btns.appendChild(failoverBtn);
      }

      const resumeBtn = el('button', 'wb-btn wb-btn-primary', '继续监听');
      resumeBtn.type = 'button';
      resumeBtn.addEventListener('click', () => void controller.resume());
      const compactBtn = el('button', 'wb-btn', '生成 /compact 交接单');
      compactBtn.type = 'button';
      compactBtn.addEventListener('click', () => {
        draftText = '/compact';
        void handleSubmitComposer();
      });
      btns.append(resumeBtn, compactBtn);
      card.appendChild(btns);
      streamInner.appendChild(card);
    }

    stream.appendChild(streamInner);
    stream.addEventListener('scroll', () => {
      const distFromBottom = stream.scrollHeight - stream.scrollTop - stream.clientHeight;
      stickyBottom = distFromBottom < 48;
      const shouldShow = !stickyBottom;
      if (shouldShow !== showScrollBtn) {
        showScrollBtn = shouldShow;
        const btn = centerPane.querySelector<HTMLElement>('.wb-scroll-bottom-btn');
        if (btn) btn.hidden = !showScrollBtn;
      }
    });
    centerPane.appendChild(stream);

    const scrollBtn = el('button', 'wb-scroll-bottom-btn', '↓ 回到底部');
    scrollBtn.type = 'button';
    scrollBtn.hidden = !showScrollBtn;
    scrollBtn.addEventListener('click', () => {
      stickyBottom = true;
      showScrollBtn = false;
      stream.scrollTop = stream.scrollHeight;
      scrollBtn.hidden = true;
    });
    centerPane.appendChild(scrollBtn);

    // Professional IME-Safe Composer
    const compWrap = el('div', 'wb-composer-wrap');
    const comp = el('div', 'wb-composer');
    const textarea = el('textarea', 'wb-textarea') as HTMLTextAreaElement;
    textarea.dataset.testid = 'wb-composer-input';
    textarea.value = draftText;
    textarea.placeholder = isActiveRun
      ? '任务进行中：直接输入纠偏指令，或使用 @子代理ID 定向指令、/agents · /mcp · /compact · /undo...'
      : `描述编程任务（当前通道：${currentPlatformShort}，支持并行子代理拆解、@文件路径 提及，Enter 发送 / Shift+Enter 换行）...`;
    textarea.addEventListener('input', () => {
      draftText = textarea.value;
    });
    textarea.addEventListener('keydown', (e) => {
      // CRITICAL: Guard against Chinese/Japanese IME composition Enter!
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        void handleSubmitComposer();
      }
    });

    const compBar = el('div', 'wb-composer-bar');
    const compLeft = el('div', 'wb-composer-left');

    const modeSeg = el('div', 'wb-mode-seg');
    const currentMode = state?.preferences.mode ?? 'edit';
    for (const m of [
      { id: 'ask', label: 'Ask' },
      { id: 'edit', label: 'Edit' },
      { id: 'agent', label: 'Agent' },
    ] as const) {
      const mb = el('button', `wb-mode-btn ${currentMode === m.id ? 'active' : ''}`.trim(), m.label);
      mb.type = 'button';
      mb.addEventListener('click', () => void controller.updatePreferences({ mode: m.id }));
      modeSeg.appendChild(mb);
    }

    const autoLabel = el('label', 'wb-muted');
    autoLabel.style.display = 'inline-flex';
    autoLabel.style.alignItems = 'center';
    autoLabel.style.gap = '4px';
    autoLabel.style.cursor = 'pointer';
    const autoBox = document.createElement('input');
    autoBox.type = 'checkbox';
    autoBox.checked = Boolean(state?.preferences.autoSend);
    autoBox.addEventListener('change', () => {
      void controller.updatePreferences({ autoSend: autoBox.checked });
    });
    autoLabel.append(autoBox, el('span', undefined, '自动续轮'));

    compLeft.append(modeSeg, autoLabel);

    const compRight = el('div', 'wb-composer-right');
    if (isActiveRun) {
      const stopBtn = el('button', 'wb-btn wb-btn-danger', '停止');
      stopBtn.type = 'button';
      stopBtn.addEventListener('click', () => void controller.stop());
      compRight.appendChild(stopBtn);
    }
    const submitBtn = el(
      'button',
      isActiveRun ? 'wb-btn wb-btn-attention' : 'wb-btn wb-btn-primary',
      isActiveRun ? '插队纠偏 →' : '发送任务 →',
    );
    submitBtn.type = 'button';
    submitBtn.dataset.testid = 'wb-composer-submit';
    submitBtn.addEventListener('click', () => void handleSubmitComposer());
    compRight.appendChild(submitBtn);

    compBar.append(compLeft, compRight);
    comp.append(textarea, compBar);
    compWrap.appendChild(comp);
    centerPane.appendChild(compWrap);

    // ================= RIGHT CONTEXT INSPECTOR =================
    const rightPane = el('aside', 'wb-right');
    const rTabs = el('div', 'wb-right-tabs');
    const fleetCount = subagents.length + bgJobs.length;
    for (const t of [
      { id: 'diff', label: `变更 Diff (${cp?.modifiedFiles.length ?? 0})` },
      { id: 'fleet', label: fleetCount > 0 ? `并行与后台 (${fleetCount})` : '并行与后台' },
      { id: 'mcp', label: activeMcpToolCount > 0 ? `MCP (${activeMcpToolCount})` : 'MCP' },
      { id: 'terminal', label: '终端与调用' },
      { id: 'progress', label: '进度与交接' },
    ] as const) {
      const tb = el('button', `wb-rtab ${rightTab === t.id ? 'active' : ''}`.trim(), t.label);
      tb.type = 'button';
      tb.dataset.testid = `wb-rtab-${t.id}`;
      tb.addEventListener('click', () => {
        rightTab = t.id;
        render();
      });
      rTabs.appendChild(tb);
    }
    rightPane.appendChild(rTabs);

    const rBody = el('div', 'wb-right-body');
    rBody.dataset.testid = 'wb-right-body';
    const reversedLogs = [...(cp?.logs ?? [])].reverse();

    if (rightTab === 'diff') {
      const diffLogs = reversedLogs.filter((l) => Boolean(l.diff));
      const headRow = el('div', 'wb-row');
      headRow.appendChild(el('strong', undefined, `已修改文件 (${cp?.modifiedFiles.length ?? 0})`));
      if (cp && cp.modifiedFiles.length > 0) {
        const undoBtn = el('button', 'wb-btn wb-btn-danger', '回滚最近修改');
        undoBtn.dataset.testid = 'wb-btn-rollback';
        undoBtn.addEventListener('click', () => {
          void controller
            .restoreLatestCheckpoint()
            .then((files) => showToast(`已安全回滚 ${files.length} 个文件至修改前快照。`))
            .catch((err) => showToast(`回滚失败：${err instanceof Error ? err.message : String(err)}`));
        });
        headRow.appendChild(undoBtn);
      }
      rBody.appendChild(headRow);

      if (diffLogs.length === 0) {
        rBody.appendChild(el('div', 'wb-muted', '当前会话尚未产生代码变更 Diff。'));
      } else {
        for (const dl of diffLogs) {
          const prefix = dl.subagentId ? `@${dl.subagentId} · ` : '';
          rBody.appendChild(
            el('div', 'wb-muted', `${prefix}R${dl.round} · ${dl.targetPaths?.join(', ') || dl.summary}`),
          );
          renderDiffLines(rBody, dl.diff!);
        }
      }
    } else if (rightTab === 'fleet') {
      renderFleetInspector(rBody, subagents, bgJobs);
    } else if (rightTab === 'mcp') {
      renderMcpInspector(rBody);
    } else if (rightTab === 'terminal') {
      const toolLogs = reversedLogs.filter((l) => l.toolName || l.kind === 'tool' || l.kind === 'error');
      if (toolLogs.length === 0) {
        rBody.appendChild(el('div', 'wb-muted', '暂无工具与命令调用输出。'));
      } else {
        const activeLog = toolLogs[selectedLogIdx ?? 0] ?? toolLogs[0]!;
        const termHead = el('div', 'wb-row');
        termHead.appendChild(
          el(
            'span',
            undefined,
            `R${activeLog.round} · ${activeLog.toolName ?? activeLog.kind.toUpperCase()} (${formatDurationMs(activeLog.durationMs)})`,
          ),
        );
        if (activeLog.compactionLabel) {
          termHead.appendChild(el('span', 'wb-role-tag', `AI 回传已降噪 · ${activeLog.compactionLabel}`));
        }
        rBody.appendChild(termHead);
        if (activeLog.commandLine) {
          rBody.appendChild(el('pre', 'wb-pre', `$ ${activeLog.commandLine}`));
        }
        if (activeLog.stdout) {
          rBody.append(
            el('div', 'wb-muted', 'STDOUT（本地完整缓冲）'),
            el('pre', 'wb-pre', activeLog.stdout),
          );
        }
        if (activeLog.stderr) {
          rBody.append(
            el('div', 'wb-muted', 'STDERR（本地完整缓冲）'),
            el('pre', 'wb-pre', activeLog.stderr),
          );
        }
        if (!activeLog.stdout && !activeLog.stderr && activeLog.rawOutputJson) {
          rBody.append(el('div', 'wb-muted', '返回结果'), el('pre', 'wb-pre', activeLog.rawOutputJson));
        }
      }
    } else {
      // V5 Output Compaction & RTK Governance Card
      const filterCard = el('div', 'wb-fleet-card');
      filterCard.dataset.testid = 'wb-output-filter-card';
      filterCard.appendChild(el('strong', undefined, '终端高噪声输出压缩与 RTK 加速'));

      const builtinEnabled = outFilter?.enableBuiltinCompactor ?? true;
      const rtkEnabled = outFilter?.enableRtk ?? true;
      const rtkAvailable = outFilter?.rtk.available ?? false;

      const builtinLabel = el('label', 'wb-subagent-row-title-wrap');
      builtinLabel.style.cursor = 'pointer';
      const builtinChk = document.createElement('input');
      builtinChk.type = 'checkbox';
      builtinChk.dataset.testid = 'wb-toggle-builtin-compactor';
      builtinChk.checked = builtinEnabled;
      builtinChk.disabled = !controller.updateOutputFilter;
      builtinChk.addEventListener('change', () => {
        void controller
          .updateOutputFilter?.({ enableBuiltinCompactor: builtinChk.checked })
          .then(() =>
            showToast(
              builtinChk.checked ? '已开启内置语义输出折叠引擎。' : '已关闭内置语义输出折叠。',
            ),
          )
          .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
      });
      builtinLabel.append(
        builtinChk,
        el('span', undefined, '内置语义输出折叠（ANSI 清洗 / PASS 折叠 / .gcb/logs 无损落盘）'),
      );
      filterCard.appendChild(builtinLabel);

      const rtkLabel = el('label', 'wb-subagent-row-title-wrap');
      rtkLabel.style.cursor = 'pointer';
      const rtkChk = document.createElement('input');
      rtkChk.type = 'checkbox';
      rtkChk.dataset.testid = 'wb-toggle-rtk';
      rtkChk.checked = rtkEnabled;
      rtkChk.disabled = !controller.updateOutputFilter;
      rtkChk.addEventListener('change', () => {
        void controller
          .updateOutputFilter?.({ enableRtk: rtkChk.checked })
          .then(() =>
            showToast(rtkChk.checked ? '已开启本机 RTK 降噪加速。' : '已停用本机 RTK 降噪重写。'),
          )
          .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
      });
      rtkLabel.append(rtkChk, el('span', undefined, '本机 RTK 命令行降噪重写（白名单只读与测试命令）'));
      filterCard.appendChild(rtkLabel);

      filterCard.appendChild(
        el(
          'div',
          'wb-muted',
          rtkAvailable
            ? `● 已检测到本机 RTK (${outFilter?.rtk.version || outFilter?.rtk.binaryPath || 'rtk'})`
            : '○ 未检测到本机 rtk 二进制（当前由内置语义折叠引擎自动兜底保护上下文）',
        ),
      );
      rBody.appendChild(filterCard);

      // Session Progress & Dual-Platform Hot-Standby Handoff Card
      const handoffCard = el('div', 'wb-fleet-card');
      handoffCard.appendChild(el('strong', undefined, '当前轮次状态与双平台热备交接'));
      if (feedback) {
        handoffCard.appendChild(el('div', 'wb-muted', feedback.activityLine));
        handoffCard.appendChild(el('div', 'wb-muted', feedback.nextActionHint));
      }

      const handoffActions = el('div', 'wb-composer-left');
      handoffActions.style.flexWrap = 'wrap';
      const compactBtn = el('button', 'wb-btn wb-btn-primary', '生成 /compact 跨会话交接单');
      compactBtn.type = 'button';
      compactBtn.addEventListener('click', () => {
        draftText = '/compact';
        void handleSubmitComposer();
      });
      handoffActions.appendChild(compactBtn);

      if (controller.failoverPlatform) {
        const altPlatform: WebModelPlatform =
          (cp?.platform ?? currentPlatform) === 'aistudio' ? 'gemini' : 'aistudio';
        const altName = altPlatform === 'aistudio' ? 'Google AI Studio' : 'Gemini Web';
        const migrateBtn = el('button', 'wb-btn', `热备接力至 ${altName} →`);
        migrateBtn.type = 'button';
        migrateBtn.dataset.testid = 'wb-progress-failover-btn';
        migrateBtn.addEventListener('click', () => {
          void handleFailoverTo(altPlatform);
        });
        handoffActions.appendChild(migrateBtn);
      }

      handoffCard.appendChild(handoffActions);
      if (compactionText) {
        handoffCard.appendChild(el('pre', 'wb-pre', compactionText));
      }
      rBody.appendChild(handoffCard);
    }

    rightPane.appendChild(rBody);
    layout.append(leftPane, centerPane, rightPane);
    root.appendChild(layout);

    if (toastMsg) {
      root.appendChild(el('div', 'wb-toast', toastMsg));
    }

    // Restore Smart Sticky Scroll position
    if (stickyBottom) {
      stream.scrollTop = stream.scrollHeight;
    } else {
      stream.scrollTop = prevScrollTop;
    }

    // Restore active input focus & cursor if user was typing during live update
    if (activeTestId) {
      const restored = root.querySelector<HTMLInputElement | HTMLTextAreaElement>(
        `[data-testid="${activeTestId}"]`,
      );
      if (restored) {
        restored.focus();
        if (typeof selStart === 'number' && typeof selEnd === 'number') {
          try {
            restored.setSelectionRange(selStart, selEnd);
          } catch {
            // ignore
          }
        }
      }
    }
  }

  render();

  return {
    updateState(next: BridgeDashboardState) {
      const hadNoSubagents = (state?.checkpoint?.subagents?.length ?? 0) === 0;
      const nowHasSubagents = (next.checkpoint?.subagents?.length ?? 0) > 0;
      state = next;
      // Automatically switch right pane to Fleet Overview the first time subagents spin up!
      if (hadNoSubagents && nowHasSubagents && rightTab === 'diff' && (next.checkpoint?.modifiedFiles.length ?? 0) === 0) {
        rightTab = 'fleet';
      }
      render();
    },
  };
}
