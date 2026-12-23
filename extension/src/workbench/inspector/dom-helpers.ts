import { McpHubSnapshot, McpImportCandidate } from '../../mcp/catalog';
import { OutputFilterSnapshot } from '../../native/client';
import { SubagentRoleName } from '../../protocol/schemas';
import { TurnFeedbackModel } from '../../sidepanel/feedback-model';
import {
  ActivityLogEntry,
  BackgroundJobRecord,
  SubagentRunStatus,
  SubagentSummaryRecord,
  TaskCheckpoint,
} from '../../storage/indexeddb';
import {
  ApprovalPolicy,
  FollowUpBehavior,
  normalizeWorkbenchModeScope,
  WebModelPlatform,
  WorkbenchModeScope,
} from '../../storage/preferences';
import { hashStringFast } from '../stream-reconcile';
import { WorkbenchRightTab } from '../workbench-state';

export type FleetJumpTarget =
  | { kind: 'job'; jobId: string }
  | { kind: 'subagent'; subagentId: string }
  | { kind: 'fleet_overview' };

export const ROLE_LABELS: Record<SubagentRoleName, string> = {
  explore: 'explore',
  verifier: 'verifier',
  coder: 'coder',
  reviewer: 'reviewer',
};

export function formatSubagentStatus(status: SubagentRunStatus): {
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

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function renderDiffLines(container: HTMLElement, diffText: string): void {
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

export function fleetJumpTargetKey(target: FleetJumpTarget): string | null {
  if (target.kind === 'job') return `job:${target.jobId}`;
  if (target.kind === 'subagent') return `sub:${target.subagentId}`;
  return null;
}

export function findFleetTargetElement(
  container: HTMLElement,
  target: FleetJumpTarget,
): HTMLElement | null {
  if (target.kind === 'job') {
    const cards = container.querySelectorAll<HTMLElement>('[data-job-id]');
    for (const card of cards) {
      if (card.dataset.jobId === target.jobId) return card;
    }
    return null;
  }
  if (target.kind === 'subagent') {
    const cards = container.querySelectorAll<HTMLElement>('[data-subagent-id]');
    for (const card of cards) {
      if (card.dataset.subagentId === target.subagentId) return card;
    }
    return null;
  }
  return null;
}

export function scrollRightInspectorToElement(
  container: HTMLElement,
  targetEl: HTMLElement,
  smooth: boolean,
): void {
  const cRect = container.getBoundingClientRect();
  const tRect = targetEl.getBoundingClientRect();
  if (cRect.height > 0 && tRect.height > 0) {
    const relativeTop = tRect.top - cRect.top + container.scrollTop;
    const desiredTop =
      tRect.height < cRect.height
        ? Math.max(0, relativeTop - Math.round((cRect.height - tRect.height) / 3))
        : Math.max(0, relativeTop - 12);
    if (smooth && typeof container.scrollTo === 'function') {
      try {
        container.scrollTo({ top: desiredTop, behavior: 'smooth' });
        return;
      } catch {
        // fallback below
      }
    }
    container.scrollTop = desiredTop;
    return;
  }
  if (typeof targetEl.scrollIntoView === 'function') {
    try {
      targetEl.scrollIntoView({
        behavior: smooth ? 'smooth' : 'auto',
        block: 'center',
        inline: 'nearest',
      });
    } catch {
      targetEl.scrollIntoView();
    }
  }
}

export function buildRightInspectorTabsConfig(params: {
  fleetCount: number;
  modifiedCount: number;
  activeMcpToolCount: number;
}): ReadonlyArray<{ id: WorkbenchRightTab; label: string }> {
  const { fleetCount, modifiedCount, activeMcpToolCount } = params;
  return [
    { id: 'fleet', label: fleetCount > 0 ? `任务 (${fleetCount})` : '任务' },
    { id: 'terminal', label: '终端与调用' },
    { id: 'diff', label: `Diff (${modifiedCount})` },
    { id: 'mcp', label: activeMcpToolCount > 0 ? `MCP (${activeMcpToolCount})` : 'MCP' },
    { id: 'progress', label: '配置项' },
  ];
}

export interface RightInspectorSignatureParams {
  rightTab: WorkbenchRightTab;
  checkpoint: TaskCheckpoint | null;
  reversedLogs: ActivityLogEntry[];
  subagents: SubagentSummaryRecord[];
  bgJobs: BackgroundJobRecord[];
  selectedSubagentId: string | null;
  selectedLogIdx: number | null;
  maxConcurrentWorkers: number | null;
  aiTimeoutMs: number | null;
  aiTimeoutMaxRetries: number | null;
  fleetCapabilities: readonly boolean[];
  mcpHub: McpHubSnapshot | null;
  mcpImportCandidates: McpImportCandidate[];
  workspaceId: string | null;
  showMcpAddForm: boolean;
  expandedMcpServers: ReadonlySet<string>;
  followUpBehavior: FollowUpBehavior;
  workbenchModeScope: WorkbenchModeScope | undefined;
  compactNativePageHistory: boolean;
  currentApprovalPolicy: ApprovalPolicy;
  bootstrapIncludeLessonDisciplineRule: boolean;
  bootstrapIncludeGlobalLessons: boolean;
  outFilter: OutputFilterSnapshot | null | undefined;
  feedback: Pick<TurnFeedbackModel, 'activityLine' | 'nextActionHint'> | null;
  compactionText: string | null;
  platform: WebModelPlatform;
  canFailover: boolean;
  canUpdateFilter: boolean;
}

export function computeFleetStructuralSignature(params: {
  selectedSubagentId: string | null;
  subagents: SubagentSummaryRecord[];
  bgJobs: BackgroundJobRecord[];
  pool: TaskCheckpoint['workerPoolStatus'] | null | undefined;
  maxWorkers: number | null;
  aiTimeoutMs: number | null;
  aiTimeoutMaxRetries: number | null;
  caps: readonly boolean[];
}): string {
  const structuralBgJobs = params.bgJobs.map((j) =>
    j.status === 'running'
      ? {
          jobId: j.jobId,
          commandLine: j.commandLine,
          status: j.status,
          folderLabel: j.folderLabel ?? null,
          compactionLabel: j.compactionLabel ?? '',
        }
      : j,
  );
  return hashStringFast(
    JSON.stringify({
      selectedSubagentId: params.selectedSubagentId,
      subagents: params.subagents,
      bgJobs: structuralBgJobs,
      pool: params.pool ?? null,
      maxWorkers: params.maxWorkers,
      aiTimeoutMs: params.aiTimeoutMs,
      aiTimeoutMaxRetries: params.aiTimeoutMaxRetries,
      caps: params.caps,
    }),
  );
}

export function collectDiffLogs(
  reversedLogs: readonly ActivityLogEntry[],
  subagents?: readonly SubagentSummaryRecord[],
): ActivityLogEntry[] {
  const collected: ActivityLogEntry[] = [];
  const seen = new Set<string>();
  const pushIfDiff = (entry: ActivityLogEntry, fallbackSubagentId?: string): void => {
    if (!entry.diff) return;
    const subId = entry.subagentId ?? fallbackSubagentId;
    const key = `${subId ?? ''}:${entry.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    collected.push(subId && !entry.subagentId ? { ...entry, subagentId: subId } : entry);
  };

  for (const entry of reversedLogs) {
    pushIfDiff(entry);
  }

  let addedSharedSubDiff = false;
  if (subagents) {
    for (const sub of subagents) {
      if (sub.isolation !== 'shared' || !Array.isArray(sub.logs)) continue;
      for (let i = sub.logs.length - 1; i >= 0; i -= 1) {
        const before = collected.length;
        pushIfDiff(sub.logs[i]!, sub.subagentId);
        if (collected.length > before) {
          addedSharedSubDiff = true;
        }
      }
    }
  }

  if (addedSharedSubDiff) {
    collected.sort((a, b) => b.timestampMs - a.timestampMs);
  }
  return collected;
}

export function computeRightInspectorSignature(params: RightInspectorSignatureParams): string {
  const { rightTab, checkpoint: cp, reversedLogs } = params;
  if (rightTab === 'diff') {
    const diffLogs = collectDiffLogs(reversedLogs, params.subagents);
    return hashStringFast(
      [
        'diff',
        (cp?.modifiedFiles ?? []).join('\u001f'),
        ...diffLogs.map(
          (dl) =>
            `${dl.id}:${dl.round}:${dl.subagentId ?? ''}:${(dl.targetPaths ?? []).join(',')}:${dl.summary}:${hashStringFast(dl.diff!)}`,
        ),
      ].join('\u001e'),
    );
  }

  if (rightTab === 'fleet') {
    const sigBgJobs = params.bgJobs.map((j) =>
      j.status === 'running'
        ? {
            jobId: j.jobId,
            commandLine: j.commandLine,
            status: j.status,
            folderLabel: j.folderLabel ?? null,
            pid: j.pid ?? null,
            stdout: j.stdout,
            stderr: j.stderr,
            stdoutCursor: j.stdoutCursor,
            stderrCursor: j.stderrCursor,
            totalStdoutBytes: j.totalStdoutBytes ?? 0,
            totalStderrBytes: j.totalStderrBytes ?? 0,
            compactionLabel: j.compactionLabel ?? '',
            statusMessage: j.statusMessage ?? null,
            hasHeartbeat: (j.pollCount ?? 0) > 0 || Boolean(j.lastPolledAtMs),
            // Refresh silence/heartbeat label coarsely every 5s when output is idle;
            // elapsed seconds tick smoothly in-place every 1s without DOM replacement.
            heartbeatBucket: Math.floor(Math.max(0, j.durationMs) / 5_000),
          }
        : j,
    );
    return hashStringFast(
      JSON.stringify({
        tab: 'fleet',
        selectedSubagentId: params.selectedSubagentId,
        subagents: params.subagents,
        bgJobs: sigBgJobs,
        pool: cp?.workerPoolStatus ?? null,
        maxWorkers: params.maxConcurrentWorkers,
        aiTimeoutMs: params.aiTimeoutMs,
        aiTimeoutMaxRetries: params.aiTimeoutMaxRetries,
        caps: params.fleetCapabilities,
      }),
    );
  }

  if (rightTab === 'mcp') {
    return hashStringFast(
      JSON.stringify({
        tab: 'mcp',
        hub: params.mcpHub,
        candidates: params.mcpImportCandidates,
        wsId: params.workspaceId,
        showMcpAddForm: params.showMcpAddForm,
        expanded: Array.from(params.expandedMcpServers).sort(),
      }),
    );
  }

  if (rightTab === 'terminal') {
    const toolLogs = reversedLogs.filter(
      (l) => l.toolName || l.kind === 'tool' || l.kind === 'error',
    );
    const activeLog =
      toolLogs.length > 0 ? (toolLogs[params.selectedLogIdx ?? 0] ?? toolLogs[0]!) : null;
    return activeLog
      ? hashStringFast(
          [
            'terminal',
            String(toolLogs.length),
            String(params.selectedLogIdx ?? 0),
            activeLog.id,
            String(activeLog.round),
            activeLog.toolName ?? activeLog.kind,
            String(activeLog.durationMs ?? ''),
            activeLog.compactionLabel ?? '',
            activeLog.commandLine ? hashStringFast(activeLog.commandLine) : '',
            activeLog.stdout ? hashStringFast(activeLog.stdout) : '',
            activeLog.stderr ? hashStringFast(activeLog.stderr) : '',
            activeLog.rawOutputJson ? hashStringFast(activeLog.rawOutputJson) : '',
          ].join('\u001e'),
        )
      : 'terminal:empty';
  }

  return hashStringFast(
    JSON.stringify({
      tab: 'progress',
      followUpBehavior: params.followUpBehavior,
      workbenchModeScope: normalizeWorkbenchModeScope(params.workbenchModeScope),
      compactNativePageHistory: params.compactNativePageHistory,
      currentApprovalPolicy: params.currentApprovalPolicy,
      bootstrapIncludeLessonDisciplineRule: params.bootstrapIncludeLessonDisciplineRule,
      bootstrapIncludeGlobalLessons: params.bootstrapIncludeGlobalLessons,
      outFilter: params.outFilter,
      feedback: params.feedback
        ? [params.feedback.activityLine, params.feedback.nextActionHint]
        : null,
      compactionText: params.compactionText,
      platform: params.platform,
      canFailover: params.canFailover,
      canUpdateFilter: params.canUpdateFilter,
    }),
  );
}
