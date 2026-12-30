import {
  AgentRuntime,
  ResolveFileLockOptions,
  SubagentOrchestratorDelegate,
} from '../agent/loop';
import {
  FileLockDecisionAction,
  PendingFileLockConflict,
  ResolveFileLockResult,
} from '../agent/file-lock';
import { shouldAutoApprovePreview } from '../approval/policy-view';
import { McpCatalogRegistry } from '../mcp/catalog';
import { ToolClient } from '../native/client';
import {
  READ_ONLY_TOOLS,
  SubagentRoleName,
  SubagentTaskSpec,
  ToolCallItem,
  ToolName,
  ToolResultItem,
} from '../protocol/schemas';
import {
  CheckpointStore,
  PendingApprovalEntry,
  SubagentRunStatus,
  SubagentSummaryRecord,
  TaskCheckpoint,
} from '../storage/indexeddb';
import { ApprovalPolicy, normalizeApprovalPolicy } from '../storage/preferences';
import {
  intersectSubagentAllowedTools,
  intersectSubagentPermissionMode,
  SUBAGENT_ROLE_PROFILES,
  truncateSubagentOutput,
} from './roles';
import { WorkerLease, WorkerPoolStatus, WorkerTabPool } from './tab-pool';

class MemoryCheckpointStore implements CheckpointStore {
  private latest: TaskCheckpoint | null = null;
  async saveCheckpoint(cp: TaskCheckpoint): Promise<void> {
    this.latest = cp;
  }
  async loadLatestCheckpoint(): Promise<TaskCheckpoint | null> {
    return this.latest;
  }
  async loadCheckpoint(): Promise<TaskCheckpoint | null> {
    return this.latest;
  }
  async clearAll(): Promise<void> {
    this.latest = null;
  }
}

interface ManagedSubagentInstance {
  record: SubagentSummaryRecord;
  runtime: AgentRuntime | null;
  lease: WorkerLease | null;
  destroyParkedTab: (() => Promise<void>) | null;
  activePromise: Promise<SubagentSummaryRecord> | null;
}

interface QueuedApprovalItem {
  entry: PendingApprovalEntry;
  resolve: (decision: 'allow_once' | 'reject') => void;
}

export class SubagentOrchestrator implements SubagentOrchestratorDelegate {
  private readonly instances = new Map<string, ManagedSubagentInstance>();
  private readonly approvalQueue: QueuedApprovalItem[] = [];
  private readonly activityWaiters = new Set<(userSteerInterrupt?: boolean) => void>();
  private idCollisionCounters = new Map<string, number>();
  private sessionAllowAllApprovals = false;

  constructor(
    private readonly host: ToolClient,
    private readonly pool: WorkerTabPool,
    private readonly callbacks: {
      onStateChanged(): void;
      pushRootMailbox(notification: string): void;
      aiTimeoutMs?: number;
      aiTimeoutMaxRetries?: number;
      approvalPolicy?: ApprovalPolicy;
      jobPollIntervalMs?: number;
      mcpCatalog?: McpCatalogRegistry;
    },
  ) {}

  setApprovalPolicy(policy: ApprovalPolicy): void {
    const normalized = normalizeApprovalPolicy(policy);
    this.callbacks.approvalPolicy = normalized;
    for (const inst of this.instances.values()) {
      void inst.runtime?.setPreferences({ approvalPolicy: normalized });
    }
    let resolvedAny = false;
    for (let i = this.approvalQueue.length - 1; i >= 0; i -= 1) {
      const queued = this.approvalQueue[i]!;
      if (shouldAutoApprovePreview(normalized, queued.entry.preview)) {
        this.approvalQueue.splice(i, 1);
        queued.resolve('allow_once');
        resolvedAny = true;
      }
    }
    if (resolvedAny) {
      this.notifyActivity(false);
      this.callbacks.onStateChanged();
    }
  }

  setSessionAllowAllApprovals(enabled: boolean): void {
    const next = Boolean(enabled);
    this.sessionAllowAllApprovals = next;
    for (const inst of this.instances.values()) {
      inst.runtime?.setSessionAllowAllApprovals?.(next);
    }
    if (!next || this.approvalQueue.length === 0) {
      return;
    }
    while (this.approvalQueue.length > 0) {
      const queued = this.approvalQueue.shift();
      queued?.resolve('allow_once');
    }
    this.notifyActivity(false);
    this.callbacks.onStateChanged();
  }

  setTimeoutPolicy(patch: { aiTimeoutMs?: number; aiTimeoutMaxRetries?: number }): void {
    if (typeof patch.aiTimeoutMs === 'number' && Number.isFinite(patch.aiTimeoutMs) && patch.aiTimeoutMs > 0) {
      this.callbacks.aiTimeoutMs = patch.aiTimeoutMs;
    }
    if (typeof patch.aiTimeoutMaxRetries === 'number' && Number.isFinite(patch.aiTimeoutMaxRetries)) {
      this.callbacks.aiTimeoutMaxRetries = patch.aiTimeoutMaxRetries;
    }
    for (const inst of this.instances.values()) {
      void inst.runtime?.setPreferences({
        aiTimeoutMs: patch.aiTimeoutMs,
        aiTimeoutMaxRetries: patch.aiTimeoutMaxRetries,
      });
    }
  }

  getSubagents(): SubagentSummaryRecord[] {
    return Array.from(this.instances.values()).map((inst) => structuredClone(inst.record));
  }

  getPoolStatus(): WorkerPoolStatus {
    return this.pool.getStatus();
  }

  hasPendingSubagentApproval(): PendingApprovalEntry | null {
    return this.approvalQueue[0]?.entry ?? null;
  }

  pendingSubagentApprovalCount(): number {
    return this.approvalQueue.length;
  }

  hasPendingSubagentFileLock(): PendingFileLockConflict | null {
    for (const inst of this.instances.values()) {
      const lock = inst.runtime?.getCheckpoint()?.pendingFileLock;
      if (lock) return structuredClone(lock);
    }
    return null;
  }

  async resolveSubagentFileLock(
    subagentId: string,
    action: FileLockDecisionAction,
    options?: ResolveFileLockOptions,
  ): Promise<ResolveFileLockResult> {
    const inst = this.instances.get(subagentId);
    if (!inst?.runtime) {
      throw new Error(`未找到子代理 '${subagentId}' 或其会话已关闭`);
    }
    const res = await inst.runtime.resolveFileLock(action, options);
    if (res.resolved && inst.record.status === 'paused') {
      inst.record.status = 'running';
      inst.record.errorMessage = null;
    }
    this.notifyActivity(false);
    this.callbacks.onStateChanged();
    return res;
  }

  decideQueuedSubagentApproval(decision: 'allow_once' | 'reject'): boolean {
    const head = this.approvalQueue.shift();
    if (!head) return false;
    head.resolve(decision);
    this.notifyActivity(false);
    this.callbacks.onStateChanged();
    return true;
  }

  notifyUserActivity(): void {
    this.notifyActivity(true);
  }

  async handleOrchestrationCall(
    parentCp: TaskCheckpoint,
    call: ToolCallItem,
  ): Promise<{ result: ToolResultItem; spawnedIds?: string[]; spawnMode?: 'parallel' | 'chain' }> {
    switch (call.name) {
      case 'spawn_subagents':
        return this.handleSpawn(parentCp, call);
      case 'wait_subagents':
        return { result: await this.handleWait(call) };
      case 'followup_subagent':
        return { result: await this.handleFollowup(parentCp, call) };
      case 'stop_subagent':
        return { result: await this.handleStopOne(call) };
      default:
        return {
          result: {
            id: call.id,
            ok: false,
            error: {
              code: 'TOOL_NOT_FOUND',
              message: `Unsupported orchestration tool '${call.name}'`,
              retryable: false,
            },
          },
        };
    }
  }

  async steerSubagent(subagentId: string, instruction: string): Promise<void> {
    const inst = this.instances.get(subagentId);
    if (!inst) throw new Error(`未找到子代理 '${subagentId}'`);
    if (inst.runtime && inst.record.status === 'running') {
      await inst.runtime.enqueueSteering(instruction);
      this.callbacks.onStateChanged();
    } else if (inst.runtime) {
      inst.record.status = 'running';
      this.callbacks.onStateChanged();
      void this.runFollowupTurn(inst, instruction);
    }
  }

  async stopSubagent(subagentId: string): Promise<void> {
    const inst = this.instances.get(subagentId);
    if (!inst) return;
    for (let i = this.approvalQueue.length - 1; i >= 0; i--) {
      if (this.approvalQueue[i]!.entry.sourceSubagentId === subagentId) {
        const [removed] = this.approvalQueue.splice(i, 1);
        removed!.resolve('reject');
      }
    }
    if (inst.runtime) {
      await inst.runtime.stop().catch(() => undefined);
    }
    if (inst.lease) {
      await inst.lease.release(false).catch(() => undefined);
      inst.lease = null;
    }
    if (inst.destroyParkedTab) {
      await inst.destroyParkedTab().catch(() => undefined);
      inst.destroyParkedTab = null;
    }
    inst.record.status = 'stopped';
    inst.record.finishedAtMs = Date.now();
    inst.record.currentActivity = '已手动终止并释放工作槽位';
    this.notifyActivity(false);
    this.callbacks.onStateChanged();
  }

  async handleWorkerTabClosed(tabId: number): Promise<void> {
    const matched = Array.from(this.instances.values()).filter(
      (inst) =>
        inst.record.workerTabId === tabId &&
        (inst.record.status === 'running' ||
          inst.record.status === 'queued' ||
          inst.record.status === 'waiting_approval'),
    );
    for (const inst of matched) {
      const subagentId = inst.record.subagentId;
      for (let i = this.approvalQueue.length - 1; i >= 0; i--) {
        if (this.approvalQueue[i]!.entry.sourceSubagentId === subagentId) {
          const [removed] = this.approvalQueue.splice(i, 1);
          removed!.resolve('reject');
        }
      }
      if (inst.runtime) {
        await inst.runtime.stop().catch(() => undefined);
      }
      if (inst.lease) {
        await inst.lease.release(false).catch(() => undefined);
        inst.lease = null;
      }
      inst.destroyParkedTab = null;
      inst.record.status = 'stopped';
      inst.record.finishedAtMs = Date.now();
      inst.record.errorMessage = '后台工作标签页已被关闭';
      inst.record.currentActivity = '后台工作标签页已关闭，子代理已终止';
      inst.record.summary =
        '[子代理中断] 后台工作标签页已被关闭，请主代理按需重试或直接完成该子任务。';
    }
    if (matched.length > 0) {
      this.notifyActivity(false);
      this.callbacks.onStateChanged();
    }
  }

  async applySubagentWorktree(subagentId: string): Promise<string[]> {
    const inst = this.instances.get(subagentId);
    if (!inst || !inst.record.worktreeWorkspaceId) {
      throw new Error(`子代理 '${subagentId}' 未使用独立 Git Worktree`);
    }
    if (!this.host.applyWorktree) {
      throw new Error('当前 Host 版本不支持 worktree.apply');
    }
    const res = await this.host.applyWorktree({
      worktreeWorkspaceId: inst.record.worktreeWorkspaceId,
    });
    inst.record.worktreeApplied = true;
    this.callbacks.onStateChanged();
    return res.appliedFiles;
  }

  async discardSubagentWorktree(subagentId: string): Promise<void> {
    const inst = this.instances.get(subagentId);
    if (!inst || !inst.record.worktreeWorkspaceId) {
      throw new Error(`子代理 '${subagentId}' 未使用独立 Git Worktree`);
    }
    if (!this.host.cleanupWorktree) {
      throw new Error('当前 Host 版本不支持 worktree.cleanup');
    }
    const wtId = inst.record.worktreeWorkspaceId;
    const result = await this.host.cleanupWorktree(wtId);
    if (!result.cleaned) throw new Error('Host 未确认清理，请使用 git worktree list 核对保留的副本');
    inst.record.worktreeDiscarded = true;
    inst.record.worktreeWorkspaceId = undefined;
    inst.record.currentActivity = '已丢弃并清理独立 Git Worktree 副本';
    this.callbacks.onStateChanged();
  }

  // A branch handoff must not discard the source's worktrees or leave parked workers behind.
  async releaseIdleWorkersForBranchHandoff(stillCurrent: () => boolean): Promise<boolean> {
    const instances = Array.from(this.instances.values());
    const isIdle = () => stillCurrent() && this.approvalQueue.length === 0 &&
      instances.every((inst) => {
        const cp = inst.runtime?.getCheckpoint();
        return inst.record.status !== 'running' && inst.record.status !== 'queued' &&
          inst.record.status !== 'waiting_approval' && !cp?.activeJobId && !cp?.pendingApproval &&
          !cp?.pendingFileLock && !cp?.sendingOutbound &&
          !cp?.backgroundJobs?.some((job) => job.status === 'running');
      });
    if (!isIdle()) return false;
    // Terminal records can precede the final diff/release callback. Wait for it so it cannot
    // publish old state to the new branch. A stuck promise is a reason to refuse handoff.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settled = await Promise.race([
      Promise.all(instances.map((inst) => inst.activePromise)).then(() => true, () => false),
      new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), 1000); }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
    if (!settled || !isIdle()) return false;
    for (const inst of instances) {
      if (!isIdle()) return false;
      if (inst.lease) {
        await inst.lease.release(false);
        inst.lease = null;
      }
      if (inst.destroyParkedTab) {
        await inst.destroyParkedTab();
        inst.destroyParkedTab = null;
      }
      if (!isIdle()) return false;
      inst.runtime?.dispose();
      inst.runtime = null;
    }
    return isIdle();
  }

  async stopAll(): Promise<void> {
    while (this.approvalQueue.length > 0) {
      const item = this.approvalQueue.shift();
      item?.resolve('reject');
    }
    const allIds = Array.from(this.instances.keys());
    await Promise.all(
      allIds.map(async (id) => {
        const inst = this.instances.get(id);
        if (!inst) return;
        if (inst.runtime) {
          await inst.runtime.stop().catch(() => undefined);
        }
        if (inst.lease) {
          await inst.lease.release(false).catch(() => undefined);
          inst.lease = null;
        }
        if (inst.destroyParkedTab) {
          await inst.destroyParkedTab().catch(() => undefined);
          inst.destroyParkedTab = null;
        }
        // Keep unpublished edits available for review until an explicit discard.
        if (inst.record.worktreeWorkspaceId && !inst.record.worktreeApplied) {
          inst.record.currentActivity = '独立 Git Worktree 已保留，可检查差异后合入或丢弃';
        }
        if (
          inst.record.status === 'running' ||
          inst.record.status === 'queued' ||
          inst.record.status === 'waiting_approval'
        ) {
          inst.record.status = 'stopped';
          inst.record.finishedAtMs = Date.now();
        }
      }),
    );
    await this.pool.disposeAll().catch(() => undefined);
    this.notifyActivity(true);
    this.callbacks.onStateChanged();
  }

  reset(): void {
    this.instances.clear();
    this.approvalQueue.splice(0);
    this.idCollisionCounters.clear();
    this.sessionAllowAllApprovals = false;
  }

  private allocateSubagentId(preferredId: string | undefined, role: SubagentRoleName): string {
    const base =
      (preferredId ?? role)
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 36) || role;

    if (!this.instances.has(base)) {
      this.idCollisionCounters.set(base, 1);
      return base;
    }
    const nextNum = (this.idCollisionCounters.get(base) ?? 1) + 1;
    this.idCollisionCounters.set(base, nextNum);
    return `${base}-${nextNum}`;
  }

  private async handleSpawn(
    parentCp: TaskCheckpoint,
    call: ToolCallItem,
  ): Promise<{ result: ToolResultItem; spawnedIds: string[]; spawnMode: 'parallel' | 'chain' }> {
    const mode = call.args.mode === 'chain' ? 'chain' : 'parallel';
    const shouldWait = call.args.wait !== false;
    const rawTasks = (call.args.tasks as SubagentTaskSpec[]) ?? [];

    const createdInstances: ManagedSubagentInstance[] = rawTasks.map((spec) => {
      const role: SubagentRoleName = spec.role ?? 'explore';
      const profile = SUBAGENT_ROLE_PROFILES[role];
      const subagentId = this.allocateSubagentId(spec.id, role);
      const shortParent = parentCp.sessionId.replace(/^s-/, '').slice(0, 8);
      const rand4 = Math.random().toString(36).slice(2, 6).padEnd(4, '0');
      const childSessionId = `sub-${shortParent}-${subagentId}-${rand4}`;

      const record: SubagentSummaryRecord = {
        subagentId,
        canonicalPath: `/root/${subagentId}`,
        parentSessionId: parentCp.sessionId,
        childSessionId,
        role,
        title: spec.title,
        prompt: spec.prompt,
        isolation: spec.isolation ?? 'shared',
        scopePaths: spec.scopePaths,
        status: 'queued',
        round: 1,
        maxRounds: profile.maxRounds,
        currentActivity: '排队等待分配后台推理槽位...',
        summary: null,
        errorMessage: null,
        readFiles: [],
        modifiedFiles: [],
        testStatus: 'not_run',
        startedAtMs: Date.now(),
        messages: [],
        logs: [],
      };
      const inst: ManagedSubagentInstance = {
        record,
        runtime: null,
        lease: null,
        destroyParkedTab: null,
        activePromise: null,
      };
      this.instances.set(subagentId, inst);
      return inst;
    });

    const spawnedIds = createdInstances.map((i) => i.record.subagentId);
    this.callbacks.onStateChanged();

    const executeBatch = async (): Promise<SubagentSummaryRecord[]> => {
      if (mode === 'chain') {
        const chainOutputs: SubagentSummaryRecord[] = [];
        let prevSummary = '';
        for (let idx = 0; idx < createdInstances.length; idx++) {
          const inst = createdInstances[idx]!;
          inst.record.prompt = inst.record.prompt.replace(/\{previous\}/g, prevSummary);
          const finished = await this.launchSingleInstance(parentCp, inst);
          chainOutputs.push(finished);
          if (finished.status !== 'completed') {
            for (let rem = idx + 1; rem < createdInstances.length; rem++) {
              createdInstances[rem]!.record.status = 'stopped';
              createdInstances[rem]!.record.finishedAtMs = Date.now();
              createdInstances[rem]!.record.currentActivity = `因前序步骤 ${inst.record.subagentId} 未完成而跳过`;
              chainOutputs.push(structuredClone(createdInstances[rem]!.record));
            }
            this.callbacks.onStateChanged();
            break;
          }
          prevSummary = finished.summary ?? '';
        }
        return chainOutputs;
      }

      return Promise.all(
        createdInstances.map((inst) => this.launchSingleInstance(parentCp, inst)),
      );
    };

    if (!shouldWait) {
      void executeBatch().then((records) => {
        for (const rec of records) {
          this.callbacks.pushRootMailbox(this.formatSubagentXmlReport(rec));
        }
        this.notifyActivity(false);
      });

      return {
        spawnedIds,
        spawnMode: mode,
        result: {
          id: call.id,
          ok: true,
          data: {
            mode,
            background: true,
            spawned: spawnedIds,
            status: 'running',
            guidance:
              '子代理已在后台并行启动。请先继续处理不重叠的文件或分析工作，随后调用 wait_subagents 汇聚结论，切勿重复执行子代理的任务。',
          },
        },
      };
    }

    const finishedRecords = await executeBatch();
    return {
      spawnedIds,
      spawnMode: mode,
      result: {
        id: call.id,
        ok: true,
        data: {
          mode,
          completedCount: finishedRecords.filter((r) => r.status === 'completed').length,
          totalCount: finishedRecords.length,
          subagents: finishedRecords.map((r) => this.toCompactProtocolPayload(r)),
        },
      },
    };
  }

  private async launchSingleInstance(
    parentCp: TaskCheckpoint,
    inst: ManagedSubagentInstance,
  ): Promise<SubagentSummaryRecord> {
    const runPromise = (async (): Promise<SubagentSummaryRecord> => {
      const rec = inst.record;
      const profile = SUBAGENT_ROLE_PROFILES[rec.role];
      const effectiveMode = intersectSubagentPermissionMode(parentCp.mode, rec.role);
      const effectiveAllowedTools = intersectSubagentAllowedTools(effectiveMode, rec.role);

      let lease: WorkerLease | null = null;
      try {
        lease = await this.pool.acquire(rec.subagentId);
        inst.lease = lease;
        rec.workerTabId = lease.tabId;
        inst.destroyParkedTab = () => lease!.destroyTab();
        rec.status = 'running';
        rec.currentActivity = '已分配独立推理通道，正在绑定工作区...';
        this.callbacks.onStateChanged();

        let targetWorkspaceId = parentCp.binding.workspaceId;
        if (rec.isolation === 'worktree') {
          if (!this.host.createWorktree) {
            throw new Error('Host 不支持 worktree.create，请改用 shared 隔离模式');
          }
          const wt = await this.host.createWorktree({
            parentWorkspaceId: parentCp.binding.workspaceId,
            parentSessionId: parentCp.sessionId,
            subagentId: rec.subagentId,
          });
          targetWorkspaceId = wt.worktreeWorkspaceId;
          rec.worktreeWorkspaceId = wt.worktreeWorkspaceId;
        }

        const childRuntime = new AgentRuntime(
          lease.adapter,
          this.host,
          new MemoryCheckpointStore(),
          {
            maxRounds: profile.maxRounds,
            approvalPolicy: this.callbacks.approvalPolicy ?? parentCp.approvalPolicy,
            sessionAllowAllApprovals:
              this.sessionAllowAllApprovals || Boolean(parentCp.sessionAllowAllApprovals),
            aiTimeoutMs: this.callbacks.aiTimeoutMs,
            aiTimeoutMaxRetries: this.callbacks.aiTimeoutMaxRetries,
            jobPollIntervalMs: this.callbacks.jobPollIntervalMs,
            mcpCatalog: this.callbacks.mcpCatalog,
            subagentContext: {
              subagentId: rec.subagentId,
              parentSessionId: parentCp.sessionId,
              role: rec.role,
              title: rec.title,
              scopePaths: rec.scopePaths,
              allowedTools: effectiveAllowedTools,
              onPlatformBlocked: () => {
                this.pool.degradeToSerial();
              },
              requestParentApproval: (entry) => this.enqueueSubagentApproval(inst, entry),
            },
          },
        );
        inst.runtime = childRuntime;

        let settledInitial = false;
        let resolveInitial!: () => void;
        const doneSignal = new Promise<void>((resolve) => {
          resolveInitial = resolve;
        });

        childRuntime.subscribe((childCp) => {
          if (!childCp) return;
          if (childCp.binding.conversationKey && childCp.binding.conversationKey !== 'conv:new') {
            rec.conversationKey = childCp.binding.conversationKey;
          }
          rec.round = childCp.round;
          rec.currentActivity = childCp.currentActivity ?? childCp.recentSummary;
          rec.modifiedFiles = [...childCp.modifiedFiles];
          rec.testStatus = childCp.testStatus;
          rec.nativeConfirmationPending = childCp.nativeConfirmationPending ?? null;
          rec.messages = structuredClone(childCp.messages ?? []);
          rec.logs = structuredClone(childCp.logs ?? []);
          if (childCp.nativeConfirmationPending) {
            this.callbacks.onStateChanged();
          }

          const readSet = new Set<string>(rec.readFiles ?? []);
          for (const lg of childCp.logs) {
            if (lg.toolName && READ_ONLY_TOOLS.has(lg.toolName as ToolName) && lg.targetPaths) {
              for (const p of lg.targetPaths) {
                if (p) readSet.add(p);
              }
            }
          }
          rec.readFiles = Array.from(readSet);

          if (childCp.state === 'COMPLETED') {
            rec.status = 'completed';
            rec.summary = childCp.finalSummary ?? childCp.recentSummary;
            rec.finishedAtMs = Date.now();
            this.callbacks.onStateChanged();
            if (!settledInitial) {
              settledInitial = true;
              resolveInitial();
            }
          } else if (childCp.state === 'PAUSED' && childCp.pendingFileLock) {
            rec.status = 'paused';
            rec.errorMessage = childCp.pauseReason;
            rec.currentActivity =
              childCp.pauseReason ?? '文件被并行会话锁定，已暂停等待确认';
            this.callbacks.onStateChanged();
          } else if (childCp.state === 'PAUSED' || childCp.state === 'FAILED') {
            rec.status = childCp.state === 'FAILED' ? 'failed' : 'paused';
            rec.errorMessage = childCp.pauseReason;
            rec.summary =
              childCp.finalSummary ??
              `[未完全闭环 · ${childCp.pauseReason ?? '已暂停'}] 最近进展：${childCp.recentSummary}`;
            rec.finishedAtMs = Date.now();
            this.callbacks.onStateChanged();
            if (!settledInitial) {
              settledInitial = true;
              resolveInitial();
            }
          } else {
            if (rec.status === 'paused') {
              rec.status = 'running';
              rec.errorMessage = null;
            }
            this.callbacks.onStateChanged();
          }
        });

        await childRuntime.startTask({
          tabId: lease.tabId,
          workspaceId: targetWorkspaceId,
          userTask: rec.prompt,
          mode: effectiveMode,
          autoSend: profile.forceAutoSend,
          sessionIdOverride: rec.childSessionId,
          agentAllowedCommands: parentCp.agentAllowedCommands,
        });

        await doneSignal;

        if (rec.worktreeWorkspaceId && this.host.diffWorktree) {
          const wtDiff = await this.host.diffWorktree(rec.worktreeWorkspaceId).catch(() => null);
          if (wtDiff) {
            rec.worktreeDiff = wtDiff.diff;
            rec.modifiedFiles = wtDiff.modifiedFiles;
          }
        }
      } catch (err) {
        rec.status = 'failed';
        rec.errorMessage = err instanceof Error ? err.message : String(err);
        rec.summary = `子代理启动或执行异常：${rec.errorMessage}`;
        rec.finishedAtMs = Date.now();
      } finally {
        if (lease) {
          inst.lease = null;
          // Discard dead worker tabs immediately when Round 1 failed outright (e.g. model refusal/startup error)
          const keepTab = !(rec.status === 'failed' && rec.round <= 1);
          await lease.release(keepTab).catch(() => undefined);
        }
        this.notifyActivity(false);
        this.callbacks.onStateChanged();
      }

      return structuredClone(rec);
    })();

    inst.activePromise = runPromise;
    return runPromise;
  }

  private async runFollowupTurn(
    inst: ManagedSubagentInstance,
    followUpPrompt: string,
  ): Promise<SubagentSummaryRecord> {
    const rec = inst.record;
    if (!inst.runtime) {
      throw new Error(`子代理 '${rec.subagentId}' 会话不可恢复`);
    }

    const prevRound = inst.runtime.getCheckpoint()?.round ?? 0;
    rec.status = 'running';
    rec.errorMessage = null;
    rec.finishedAtMs = undefined;
    rec.currentActivity = '收到追加指令，正在继续推进...';
    this.callbacks.onStateChanged();

    const p = new Promise<SubagentSummaryRecord>((resolve) => {
      let settled = false;
      let unsub: (() => void) | null = null;
      const finish = (snapshot: SubagentSummaryRecord) => {
        if (settled) return;
        settled = true;
        if (unsub) {
          unsub();
          unsub = null;
        }
        resolve(snapshot);
      };

      unsub = inst.runtime!.subscribe((childCp) => {
        if (!childCp) return;
        if (childCp.round <= prevRound) return;
        if (
          (childCp.state === 'COMPLETED' ||
            childCp.state === 'PAUSED' ||
            childCp.state === 'FAILED') &&
          childCp.pendingOutboundText === null &&
          !childCp.pendingFileLock
        ) {
          finish(structuredClone(inst.record));
        }
      });

      void inst.runtime!.continueWithFollowup(followUpPrompt).catch((err) => {
        rec.status = 'failed';
        rec.errorMessage = err instanceof Error ? err.message : String(err);
        finish(structuredClone(rec));
      });
    });

    inst.activePromise = p;
    let out = await p;
    if (rec.worktreeWorkspaceId && this.host.diffWorktree) {
      const wtDiff = await this.host.diffWorktree(rec.worktreeWorkspaceId).catch(() => null);
      if (wtDiff) {
        rec.worktreeDiff = wtDiff.diff;
        rec.modifiedFiles = wtDiff.modifiedFiles;
        out = structuredClone(rec);
      }
    }
    this.notifyActivity(false);
    this.callbacks.onStateChanged();
    return out;
  }

  private async handleWait(call: ToolCallItem): Promise<ToolResultItem> {
    const requestedIds = Array.isArray(call.args.ids)
      ? (call.args.ids as string[])
      : Array.from(this.instances.keys());
    const timeoutMs = typeof call.args.timeoutMs === 'number' ? call.args.timeoutMs : 300_000;

    const isSettledStatus = (id: string) => {
      const inst = this.instances.get(id);
      if (!inst) return true;
      if (inst.runtime?.getCheckpoint()?.pendingFileLock) return false;
      const st = inst.record.status;
      return st !== 'running' && st !== 'queued' && st !== 'waiting_approval';
    };

    const isAllSettled = () => requestedIds.every((id) => isSettledStatus(id));

    let interruptedByUserSteer = false;

    if (!isAllSettled()) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          this.activityWaiters.delete(check);
          resolve();
        }, timeoutMs);
        const check = (userSteer = false) => {
          if (userSteer) {
            interruptedByUserSteer = true;
            clearTimeout(timer);
            this.activityWaiters.delete(check);
            resolve();
            return;
          }
          if (isAllSettled()) {
            clearTimeout(timer);
            this.activityWaiters.delete(check);
            resolve();
          }
        };
        this.activityWaiters.add(check);
      });
    }

    const records = requestedIds
      .map((id) => this.instances.get(id)?.record)
      .filter((r): r is SubagentSummaryRecord => Boolean(r));

    return {
      id: call.id,
      ok: true,
      data: {
        timedOut: !interruptedByUserSteer && !isAllSettled(),
        interruptedByUserSteer,
        subagents: records.map((r) => this.toCompactProtocolPayload(r)),
      },
    };
  }

  private async handleFollowup(
    _parentCp: TaskCheckpoint,
    call: ToolCallItem,
  ): Promise<ToolResultItem> {
    const targetId = String(call.args.id ?? '');
    const prompt = String(call.args.prompt ?? '');
    const shouldWait = call.args.wait !== false;

    const inst = this.instances.get(targetId);
    if (!inst) {
      return {
        id: call.id,
        ok: false,
        error: {
          code: 'INVALID_ARGS',
          message: `Unknown subagentId '${targetId}'. Available: ${Array.from(this.instances.keys()).join(', ') || 'none'}`,
          retryable: false,
        },
      };
    }

    if (inst.record.status === 'running' && inst.runtime) {
      await inst.runtime.enqueueSteering(prompt);
      return {
        id: call.id,
        ok: true,
        data: {
          subagentId: targetId,
          status: 'running',
          steered: true,
        },
      };
    }

    const runPromise = this.runFollowupTurn(inst, prompt);
    if (!shouldWait) {
      void runPromise.then((rec) => {
        this.callbacks.pushRootMailbox(this.formatSubagentXmlReport(rec));
      });
      return {
        id: call.id,
        ok: true,
        data: { subagentId: targetId, status: 'running', background: true },
      };
    }

    const updated = await runPromise;
    return {
      id: call.id,
      ok: true,
      data: this.toCompactProtocolPayload(updated),
    };
  }

  private async handleStopOne(call: ToolCallItem): Promise<ToolResultItem> {
    const targetId = String(call.args.id ?? '');
    if (!this.instances.has(targetId)) {
      return {
        id: call.id,
        ok: false,
        error: {
          code: 'INVALID_ARGS',
          message: `Unknown subagentId '${targetId}'`,
          retryable: false,
        },
      };
    }
    await this.stopSubagent(targetId);
    return {
      id: call.id,
      ok: true,
      data: { subagentId: targetId, status: 'stopped' },
    };
  }

  private enqueueSubagentApproval(
    inst: ManagedSubagentInstance,
    entry: PendingApprovalEntry,
  ): Promise<'allow_once' | 'reject'> {
    const prevStatus: SubagentRunStatus = inst.record.status;
    inst.record.status = 'waiting_approval';
    inst.record.currentActivity = `等待安全审批：${entry.preview.summary}`;

    return new Promise<'allow_once' | 'reject'>((resolve) => {
      this.approvalQueue.push({
        entry: {
          ...entry,
          approvalKey: `${inst.record.subagentId}:${entry.operationId}`,
          sourceSubagentId: inst.record.subagentId,
          sourceSubagentTitle: inst.record.title,
          sourceSubagentRole: inst.record.role,
        },
        resolve: (decision) => {
          if (inst.record.status === 'waiting_approval') {
            inst.record.status = decision === 'allow_once' ? 'running' : prevStatus;
          }
          resolve(decision);
        },
      });
      this.callbacks.onStateChanged();
    });
  }

  private toCompactProtocolPayload(rec: SubagentSummaryRecord): Record<string, unknown> {
    const durationMs = Math.max(0, (rec.finishedAtMs ?? Date.now()) - rec.startedAtMs);
    return {
      subagentId: rec.subagentId,
      canonicalPath: rec.canonicalPath,
      role: rec.role,
      title: rec.title,
      status: rec.status,
      roundsUsed: rec.round,
      durationMs,
      readFiles: rec.readFiles ?? [],
      modifiedFiles: rec.modifiedFiles,
      testStatus: rec.testStatus,
      worktreeWorkspaceId: rec.worktreeWorkspaceId,
      resumableWithFollowup: true,
      summary: truncateSubagentOutput(
        rec.summary ?? rec.errorMessage ?? '(无摘要输出)',
      ),
    };
  }

  private formatSubagentXmlReport(rec: SubagentSummaryRecord): string {
    const body = truncateSubagentOutput(rec.summary ?? rec.errorMessage ?? '(无输出)');
    const durationMs = Math.max(0, (rec.finishedAtMs ?? Date.now()) - rec.startedAtMs);
    return [
      `<subagent_completed id="${rec.subagentId}" role="${rec.role}" status="${rec.status}" rounds="${rec.round}" durationMs="${durationMs}" readFiles=${JSON.stringify((rec.readFiles ?? []).join(','))} modifiedFiles=${JSON.stringify(rec.modifiedFiles.join(','))}>`,
      body,
      `</subagent_completed>`,
    ].join('\n');
  }

  private notifyActivity(userSteerInterrupt: boolean): void {
    for (const cb of Array.from(this.activityWaiters)) {
      cb(userSteerInterrupt);
    }
  }
}
