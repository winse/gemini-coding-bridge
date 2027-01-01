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
  ToolCallCardItem,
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

export type DiffViewMode = 'list' | 'single';

export interface DiffStats {
  added: number;
  removed: number;
  files: string[];
}

export interface RenderDiffLinesOptions {
  showLineNumbers?: boolean;
  noWrap?: boolean;
}

export function diffLogEntryKey(
  entry: Pick<ActivityLogEntry, 'id' | 'subagentId' | 'round' | 'timestampMs' | 'targetPaths' | 'diff'>,
): string {
  const sub = entry.subagentId ?? '';
  if (entry.id && entry.id.length > 0) {
    return `${sub}:${entry.id}`;
  }
  const paths = (entry.targetPaths ?? []).join(',');
  const diffHash = entry.diff ? hashStringFast(entry.diff) : '';
  return `${sub}:r${entry.round}@${entry.timestampMs}:${paths}:${diffHash}`;
}

export function computeDiffStats(diffText: string): DiffStats {
  let added = 0;
  let removed = 0;
  const files: string[] = [];
  const seenFiles = new Set<string>();
  let pendingOldPath: string | null = null;

  const pushFile = (raw: string): void => {
    const cleaned = raw.trim().replace(/^[ab]\//, '');
    if (!cleaned || cleaned === '/dev/null' || seenFiles.has(cleaned)) return;
    seenFiles.add(cleaned);
    files.push(cleaned);
  };

  for (const line of diffText.split(/\r?\n/)) {
    if (line.startsWith('--- ')) {
      pendingOldPath = line.slice(4).trim();
      continue;
    }
    if (line.startsWith('+++ ')) {
      const nextPath = line.slice(4).trim();
      if (nextPath && nextPath !== '/dev/null') {
        pushFile(nextPath);
      } else if (pendingOldPath) {
        pushFile(pendingOldPath);
      }
      pendingOldPath = null;
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      added += 1;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      removed += 1;
    }
  }
  return { added, removed, files };
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s+@@/;

export function renderDiffLines(
  container: HTMLElement,
  diffText: string,
  opts?: RenderDiffLinesOptions,
): HTMLElement {
  const showLineNumbers = Boolean(opts?.showLineNumbers);
  const noWrap = Boolean(opts?.noWrap);
  const boxClasses = ['wb-diff-box'];
  if (showLineNumbers) boxClasses.push('has-line-numbers');
  if (noWrap) boxClasses.push('is-nowrap');
  const box = el('div', boxClasses.join(' '));

  let oldLineNum: number | null = null;
  let newLineNum: number | null = null;

  for (const line of diffText.split(/\r?\n/)) {
    const isFileHead =
      line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('diff --git ');
    const isAdd = line.startsWith('+') && !line.startsWith('+++');
    const isDel = line.startsWith('-') && !line.startsWith('---');
    const isHunk = line.startsWith('@@');
    const cls = isAdd ? 'add' : isDel ? 'del' : isHunk ? 'hunk' : isFileHead ? 'file-head' : '';

    if (!showLineNumbers) {
      box.appendChild(el('div', `wb-diff-line ${cls}`.trim(), line));
      continue;
    }

    let oldLabel = '';
    let newLabel = '';
    if (isHunk) {
      const m = HUNK_HEADER_RE.exec(line);
      if (m) {
        oldLineNum = Number.parseInt(m[1]!, 10);
        newLineNum = Number.parseInt(m[2]!, 10);
      } else {
        oldLineNum = null;
        newLineNum = null;
      }
    } else if (isFileHead) {
      oldLineNum = null;
      newLineNum = null;
    } else if (isAdd) {
      if (newLineNum !== null) {
        newLabel = String(newLineNum);
        newLineNum += 1;
      }
    } else if (isDel) {
      if (oldLineNum !== null) {
        oldLabel = String(oldLineNum);
        oldLineNum += 1;
      }
    } else if (!line.startsWith('\\') && !line.startsWith('... (')) {
      if (oldLineNum !== null) {
        oldLabel = String(oldLineNum);
        oldLineNum += 1;
      }
      if (newLineNum !== null) {
        newLabel = String(newLineNum);
        newLineNum += 1;
      }
    }

    const row = el('div', `wb-diff-line ${cls}`.trim());
    row.append(
      el('span', 'wb-diff-ln wb-diff-ln-old', oldLabel),
      el('span', 'wb-diff-ln wb-diff-ln-new', newLabel),
      el('span', 'wb-diff-code', line),
    );
    box.appendChild(row);
  }
  container.appendChild(box);
  return box;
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
  diffViewMode?: DiffViewMode;
  selectedDiffKey?: string | null;
  collapsedDiffKeys?: ReadonlySet<string>;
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
  showInPageMinimizeButton?: boolean;
  showSidebarAccountEmail?: boolean;
  browserControlEnabled?: boolean;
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

export function computeProgressStructuralSignature(params: {
  followUpBehavior: FollowUpBehavior;
  workbenchModeScope: WorkbenchModeScope | undefined;
  showInPageMinimizeButton?: boolean;
  showSidebarAccountEmail?: boolean;
  browserControlEnabled?: boolean;
  compactNativePageHistory: boolean;
  currentApprovalPolicy: ApprovalPolicy;
  bootstrapIncludeLessonDisciplineRule: boolean;
  bootstrapIncludeGlobalLessons: boolean;
  outFilter: OutputFilterSnapshot | null | undefined;
  compactionText: string | null;
  platform: WebModelPlatform;
  canFailover: boolean;
  canUpdateFilter: boolean;
}): string {
  return hashStringFast(
    JSON.stringify({
      tab: 'progress',
      followUpBehavior: params.followUpBehavior,
      workbenchModeScope: normalizeWorkbenchModeScope(params.workbenchModeScope),
      showInPageMinimizeButton: params.showInPageMinimizeButton,
      showSidebarAccountEmail: params.showSidebarAccountEmail,
      browserControlEnabled: params.browserControlEnabled,
      compactNativePageHistory: params.compactNativePageHistory,
      currentApprovalPolicy: params.currentApprovalPolicy,
      bootstrapIncludeLessonDisciplineRule: params.bootstrapIncludeLessonDisciplineRule,
      bootstrapIncludeGlobalLessons: params.bootstrapIncludeGlobalLessons,
      outFilter: params.outFilter,
      compactionText: params.compactionText,
      platform: params.platform,
      canFailover: params.canFailover,
      canUpdateFilter: params.canUpdateFilter,
    }),
  );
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
    const normalized = subId && !entry.subagentId ? { ...entry, subagentId: subId } : entry;
    const key = diffLogEntryKey(normalized);
    if (seen.has(key)) return;
    seen.add(key);
    collected.push(normalized);
  };

  for (const entry of reversedLogs) {
    pushIfDiff(entry);
  }

  let needsSort = false;
  if (subagents) {
    for (const sub of subagents) {
      if (sub.isolation === 'shared' && Array.isArray(sub.logs)) {
        for (let i = sub.logs.length - 1; i >= 0; i -= 1) {
          const before = collected.length;
          pushIfDiff(sub.logs[i]!, sub.subagentId);
          if (collected.length > before) {
            needsSort = true;
          }
        }
      } else if (sub.isolation === 'worktree' && sub.worktreeApplied && sub.worktreeDiff) {
        const alreadyPresent = collected.some(
          (entry) => entry.subagentId === sub.subagentId && entry.diff === sub.worktreeDiff,
        );
        if (!alreadyPresent) {
          const before = collected.length;
          pushIfDiff(
            {
              id: `worktree-${sub.subagentId}`,
              timestampMs: sub.finishedAtMs ?? sub.startedAtMs,
              round: sub.round,
              kind: 'tool',
              toolName: 'edit_files',
              summary: `已合入 Worktree 变更 (${sub.modifiedFiles.length} 个文件)`,
              targetPaths: sub.modifiedFiles.length > 0 ? [...sub.modifiedFiles] : undefined,
              diff: sub.worktreeDiff,
              subagentId: sub.subagentId,
            },
            sub.subagentId,
          );
          if (collected.length > before) {
            needsSort = true;
          }
        }
      }
    }
  }

  if (needsSort) {
    collected.sort((a, b) => b.timestampMs - a.timestampMs);
  }
  return collected;
}

export function findDiffLogKeyForToolItem(
  item: Pick<ToolCallCardItem, 'logId' | 'toolName' | 'targetPaths' | 'summary'>,
  diffLogs: readonly ActivityLogEntry[],
): string | null {
  if (diffLogs.length === 0) return null;
  if (item.logId) {
    const byId = diffLogs.find((dl) => dl.id === item.logId);
    if (byId) return diffLogEntryKey(byId);
  }
  if (item.targetPaths && item.targetPaths.length > 0) {
    const firstPath = item.targetPaths[0]!;
    const byExactPaths = diffLogs.find(
      (dl) =>
        dl.targetPaths &&
        dl.targetPaths.length === item.targetPaths!.length &&
        item.targetPaths!.every((p) => dl.targetPaths!.includes(p)),
    );
    if (byExactPaths) return diffLogEntryKey(byExactPaths);
    const byFirstPath = diffLogs.find(
      (dl) => dl.targetPaths?.includes(firstPath) || dl.diff?.includes(firstPath),
    );
    if (byFirstPath) return diffLogEntryKey(byFirstPath);
  }
  const bySummary = diffLogs.find((dl) => dl.summary === item.summary);
  if (bySummary) return diffLogEntryKey(bySummary);
  return diffLogEntryKey(diffLogs[0]!);
}

export function computeRightInspectorSignature(params: RightInspectorSignatureParams): string {
  const { rightTab, checkpoint: cp, reversedLogs } = params;
  if (rightTab === 'diff') {
    const diffLogs = collectDiffLogs(reversedLogs, params.subagents);
    const collapsedList = params.collapsedDiffKeys
      ? Array.from(params.collapsedDiffKeys).sort().join(',')
      : '';
    return hashStringFast(
      [
        'diff',
        params.diffViewMode ?? 'list',
        params.selectedDiffKey ?? '',
        collapsedList,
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
      showInPageMinimizeButton: params.showInPageMinimizeButton,
      showSidebarAccountEmail: params.showSidebarAccountEmail,
      browserControlEnabled: params.browserControlEnabled,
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
