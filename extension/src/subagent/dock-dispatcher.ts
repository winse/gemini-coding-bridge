import { AgentRuntime, isActiveAgentState, WorkerModel } from '../agent/loop';
import type { DockModelCatalog } from './dock-models';
import { McpCatalogRegistry } from '../mcp/catalog';
import { PermissionMode, ToolClient } from '../native/client';
import { HostCommandEnvelope } from '../native/transport';
import { LiveTaskSummary } from '../runtime-messages';
import {
  isAutoSendingCheckpoint,
  isPendingManualSendCheckpoint,
} from '../sidepanel/feedback-model';
import { resolveCheckpointStartedAtMs } from '../storage/history-sync';
import { CheckpointStore, TaskCheckpoint } from '../storage/indexeddb';
import { getPlatformDescriptor, isRegisteredPlatformId, resolvePlatformFromAlias } from '../platform/registry';
import { ApprovalPolicy, normalizePersistedModelSelection, WebModelPlatform } from '../storage/preferences';
import { WorkerLease, WorkerTabPool } from './tab-pool';

export interface DockSlot {
  slotId: string;
  tabId: number;
  taskId: string;
  convId: string;
  sessionId: string;
  workspaceId: string;
  workspaceRoot: string;
  effectiveRoot: string;
  callerAgent: string;
  platform: WebModelPlatform;
  state:
    | 'queued'
    | 'booting_tab'
    | 'thinking'
    | 'running_tools'
    | 'writing_result'
    | 'paused_needs_human'
    | 'parked'
    | 'cancelled'
    | 'failed';
  turnsUsed: number;
  lastActiveAtMs: number;
  conversationUrl?: string | null;
  needsHumanKind?: 'captcha' | 'auth_expired' | 'rate_limit' | 'platform_blocked' | null;
  needsHumanReason?: string | null;
}

class MemoryDockCheckpointStore implements CheckpointStore {
  private latest: TaskCheckpoint | null = null;

  constructor(private readonly mirrorStore?: CheckpointStore) {}

  async saveCheckpoint(cp: TaskCheckpoint): Promise<void> {
    this.latest = cp;
    if (this.mirrorStore) {
      await this.mirrorStore
        .saveCheckpoint(cp, { updateLatest: false })
        .catch(() => undefined);
    }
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

interface ManagedDockRun {
  workerModel?: WorkerModel;
  taskId: string;
  convId: string;
  sessionId: string;
  workspaceId: string;
  workspaceRoot: string;
  effectiveRoot: string;
  callerAgent: string;
  platform: WebModelPlatform;
  mode: PermissionMode;
  autoApproveSafeEdits: boolean;
  slot: DockSlot;
  runtime: AgentRuntime | null;
  lease: WorkerLease | null;
  parkedSlotId: string | null;
  cancelled: boolean;
  takenOver: boolean;
  startedAtMs: number;
  latestCheckpoint: TaskCheckpoint | null;
}

export interface DockDispatcherOptions {
  discoverModels?: () => Promise<DockModelCatalog>;
  host: ToolClient;
  pool: WorkerTabPool;
  checkpointStore?: CheckpointStore;
  mcpCatalog?: McpCatalogRegistry;
  getPreferences?: () => Promise<{
    dockEnabled?: boolean;
    dockDefaultPlatform?: WebModelPlatform;
    dockMaxConcurrentSlots?: number;
    dockAutoApproveSafeEdits?: boolean;
    approvalPolicy?: ApprovalPolicy;
    aiTimeoutMs?: number;
    aiTimeoutMaxRetries?: number;
  }>;
  buildConversationUrl?: (
    platform: WebModelPlatform,
    conversationKey: string,
    route?: string,
  ) => string | null;
  focusBrowserTab?: (tabId: number) => Promise<void>;
  onStateChanged?: () => void;
}

function readWorkerModel(params: Record<string, unknown>, platform: WebModelPlatform): WorkerModel | undefined {
  if (params.modelSelection != null) {
    const desiredModel = normalizePersistedModelSelection(params.modelSelection);
    const raw = params.modelSelection as Record<string, unknown>;
    if (
      !getPlatformDescriptor(platform).capabilities.supportsDockModelSelection ||
      !desiredModel?.primaryLabel ||
      ((raw.submenuLabel != null || raw.submenuParent != null) && !desiredModel.submenuLabel)
    ) {
      throw new Error('Invalid Gemini Web model selection');
    }
    return { desiredModel, requireModel: true };
  }
  const label = typeof params.model === 'string' ? params.model.trim() : '';
  return label ? { desiredModel: { currentLabel: label, primaryLabel: label } } : undefined;
}

export function formatCallerAgentBadge(raw: string | undefined): string {
  const cleaned = (raw ?? '').trim();
  if (!cleaned) return 'Dock';
  const lower = cleaned.toLowerCase();
  if (lower.includes('antigravity')) return 'Antigravity';
  if (lower.includes('cursor')) return 'Cursor';
  if (lower.includes('codex')) return 'Codex';
  if (lower.includes('claude')) return 'Claude Code';
  return cleaned.slice(0, 24);
}

export function resolveDockTargetPlatform(
  target: string | undefined,
  defaultPlatform: WebModelPlatform = 'gemini',
): WebModelPlatform {
  return resolvePlatformFromAlias(target, defaultPlatform);
}

/**
 * V8 External Agent Reverse Control Dispatcher (`dock-dispatcher.ts`).
 * Consumes `host_command` frames (`dock.dispatch`, `dock.followup`, `dock.cancel`) from `gcb-host`,
 * schedules strictly isolated background worker tabs via `ManagedWorkerTabPool` (NEVER hijacking foreground user tabs),
 * drives the full GCB/1 local tool loop via `AgentRuntime`, and reports live Thinking / Round / Tool progress + terminal state.
 */
export class DockDispatcher {
  private readonly runsByTaskId = new Map<string, ManagedDockRun>();
  private readonly taskIdByConvId = new Map<string, string>();
  private unsubHostCmd: (() => void) | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly opts: DockDispatcherOptions) {
    if (this.opts.host.onHostCommand) {
      this.unsubHostCmd = this.opts.host.onHostCommand((cmd) => {
        void this.handleHostCommand(cmd);
      });
    }
    this.startHeartbeat();
  }

  dispose(): void {
    if (this.unsubHostCmd) {
      this.unsubHostCmd();
      this.unsubHostCmd = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  getSlotsSnapshot(): DockSlot[] {
    return Array.from(this.runsByTaskId.values()).map((r) => ({ ...r.slot }));
  }

  listLiveDockTaskSummaries(): LiveTaskSummary[] {
    const out: LiveTaskSummary[] = [];
    const seenSessionIds = new Set<string>();
    for (const run of this.runsByTaskId.values()) {
      if (seenSessionIds.has(run.sessionId)) continue;
      if (run.cancelled || run.slot.state === 'cancelled' || run.slot.state === 'failed') {
        continue;
      }
      const cp = run.latestCheckpoint;
      const isNeedsHuman = run.slot.state === 'paused_needs_human';
      const isSlotActive =
        run.slot.state === 'queued' ||
        run.slot.state === 'booting_tab' ||
        run.slot.state === 'thinking' ||
        run.slot.state === 'running_tools' ||
        run.slot.state === 'writing_result';
      const isRunning = isSlotActive || (cp ? isActiveAgentState(cp.state) : false);

      if (!isRunning && !isNeedsHuman && !cp?.pendingApproval && !cp?.pendingFileLock) {
        continue;
      }
      seenSessionIds.add(run.sessionId);

      const folderName =
        run.effectiveRoot.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || 'workspace';
      const effectiveState = isNeedsHuman
        ? 'PAUSED'
        : cp && (isActiveAgentState(cp.state) || cp.pendingApproval || cp.pendingFileLock)
          ? cp.state
          : run.slot.state === 'queued'
            ? 'BINDING'
            : 'WAIT_AI';
      const pendingApproval = Boolean(cp?.pendingApproval) || effectiveState === 'APPROVAL';
      const pendingFileLock = Boolean(cp?.pendingFileLock);
      const pendingOutbound = cp ? isPendingManualSendCheckpoint(cp) : false;
      const autoSending = cp ? isAutoSendingCheckpoint(cp) : true;
      out.push({
        tabId: run.slot.tabId,
        sessionId: run.sessionId,
        platform: run.platform,
        conversationKey:
          cp?.binding.conversationKey && cp.binding.conversationKey !== 'conv:new'
            ? cp.binding.conversationKey
            : run.convId,
        route: cp?.binding.route,
        workspaceId: run.workspaceId,
        projectName: cp?.projectName || folderName,
        title: cp?.title || `[${run.callerAgent}] ${folderName}`,
        state: effectiveState,
        round: cp?.round ?? 1,
        currentActivity:
          (isNeedsHuman ? run.slot.needsHumanReason : null) ??
          cp?.currentActivity ??
          (run.slot.state === 'queued'
            ? '排队等待后台 Dock 槽位...'
            : '正在执行外部 Agent 派发任务...'),
        hasPendingApproval: pendingApproval,
        hasPendingFileLock: pendingFileLock,
        hasPendingOutbound: pendingOutbound,
        ...(autoSending ? { isAutoSending: true } : {}),
        needsAttention: isNeedsHuman || pendingApproval || pendingFileLock || pendingOutbound,
        dockCallerAgent: run.callerAgent,
        dockWorkspaceRoot: run.effectiveRoot,
        dockTaskId: run.taskId,
        dockConvId: run.convId,
        ...(isNeedsHuman
          ? {
              dockPausedNeedsHuman: true,
              ...(run.slot.needsHumanKind ? { dockNeedsHumanKind: run.slot.needsHumanKind } : {}),
              ...(run.slot.needsHumanReason
                ? { dockNeedsHumanReason: run.slot.needsHumanReason }
                : {}),
            }
          : {}),
        startedAtMs: cp ? resolveCheckpointStartedAtMs(cp) : run.startedAtMs,
        updatedAtMs: cp?.updatedAtMs ?? run.slot.lastActiveAtMs,
      });
    }
    return out;
  }

  async handleHostCommand(cmd: HostCommandEnvelope): Promise<void> {
    const params = cmd.params ?? {};
    switch (cmd.method) {
      case 'dock.models': {
        let catalog: DockModelCatalog = { source: 'unavailable', models: [], levels: [] };
        const prefs = await this.opts.getPreferences?.().catch(() => undefined);
        if (isRegisteredPlatformId('gemini') && prefs?.dockEnabled !== false && this.opts.discoverModels) {
          if (params.probeOnly) catalog.source = 'probe';
          else catalog = await this.opts.discoverModels().catch(() => catalog);
        }
        await this.opts.host.dockModelsResult?.(cmd.cmdId, catalog).catch(() => undefined);
        break;
      }
      case 'dock.dispatch':
        await this.handleDispatch(params);
        break;
      case 'dock.followup':
        await this.handleFollowup(params);
        break;
      case 'dock.cancel':
        await this.handleCancel(params);
        break;
      case 'dock.resume':
        await this.handleResume(params);
        break;
      default:
        break;
    }
  }

  async stopDockTaskFromUi(taskIdOrConvId: string): Promise<boolean> {
    const run = this.lookupRun(taskIdOrConvId);
    if (!run) return false;
    await this.cancelRunInternal(run, 'Stopped by user in GCB Workbench');
    return true;
  }

  async takeOverDockTaskFromUi(taskIdOrConvId: string): Promise<number | null> {
    const run = this.lookupRun(taskIdOrConvId);
    if (!run) return null;
    run.takenOver = true;
    if (run.runtime && run.slot.state !== 'paused_needs_human') {
      await run.runtime.pause('人工已在工作台接管此外部派发会话').catch(() => undefined);
    }
    if (run.slot.tabId > 0 && this.opts.focusBrowserTab) {
      await this.opts.focusBrowserTab(run.slot.tabId).catch(() => undefined);
    }
    this.opts.onStateChanged?.();
    return run.slot.tabId > 0 ? run.slot.tabId : null;
  }

  /**
   * V12 P2.3: Resumes a `paused_needs_human` Dock task after the user completes Captcha / re-login
   * on the background worker tab without losing task context or starting over.
   */
  async resumeDockTaskFromUi(taskIdOrConvId: string): Promise<boolean> {
    const run = this.lookupRun(taskIdOrConvId);
    if (!run || run.cancelled) return false;
    void this.resumePausedRunInternal(run);
    return true;
  }

  private async handleResume(params: Record<string, unknown>): Promise<void> {
    const key = String(params.taskId ?? params.convId ?? '');
    if (!key) return;
    const run = this.lookupRun(key);
    if (!run || run.cancelled) return;
    await this.resumePausedRunInternal(run);
  }

  private async resumePausedRunInternal(run: ManagedDockRun): Promise<void> {
    if (!run.runtime) return;
    run.takenOver = false;
    run.slot.needsHumanKind = null;
    run.slot.needsHumanReason = null;
    run.slot.state = 'thinking';
    run.slot.lastActiveAtMs = Date.now();
    this.opts.onStateChanged?.();

    let lease: WorkerLease | null = run.lease;
    let acquiredFresh = false;
    try {
      if (!lease && run.parkedSlotId && this.opts.pool.reacquireParked) {
        lease = await this.opts.pool.reacquireParked(run.parkedSlotId);
        if (lease) {
          run.lease = lease;
          acquiredFresh = true;
        }
      }
      await this.opts.host
        .dockTaskProgress?.({
          taskId: run.taskId,
          convId: run.convId,
          tabId: run.slot.tabId > 0 ? run.slot.tabId : undefined,
          stage: 'thinking',
          thinkingSummary: '人工已完成验证/登录，正在恢复执行...',
          pool: this.serializePoolForHost(),
        })
        .catch(() => undefined);

      const runtime = run.runtime;
      await this.driveRuntimeTurn(
        run,
        runtime,
        async () => {
          await runtime.resume();
        },
        { allowSameRoundResume: true },
      );
    } catch (err) {
      if (!run.cancelled) {
        run.slot.state = 'failed';
        const message = err instanceof Error ? err.message : String(err);
        await this.reportFinish(run, 'failed', undefined, message);
      }
    } finally {
      if (lease && acquiredFresh) {
        run.lease = null;
        const currentState = run.slot.state as DockSlot['state'];
        const keepParked = !run.cancelled && currentState !== 'failed';
        if (keepParked && currentState !== 'paused_needs_human') {
          run.slot.state = 'parked';
        } else if (!keepParked) {
          run.parkedSlotId = null;
        }
        await lease.release(keepParked).catch(() => undefined);
      }
      this.opts.onStateChanged?.();
    }
  }

  async handleWorkerTabClosed(tabId: number): Promise<boolean> {
    let matchedAny = false;
    for (const run of this.runsByTaskId.values()) {
      if (run.slot.tabId !== tabId) continue;
      matchedAny = true;
      run.parkedSlotId = null;
      run.lease = null;
      const isActive =
        run.slot.state === 'booting_tab' ||
        run.slot.state === 'thinking' ||
        run.slot.state === 'running_tools' ||
        run.slot.state === 'writing_result';
      if (isActive && !run.cancelled) {
        run.slot.state = 'failed';
        if (run.runtime) {
          await run.runtime.stop().catch(() => undefined);
        }
        await this.reportFinish(
          run,
          'failed',
          undefined,
          'Background worker tab was closed while Dock task was running',
        );
      }
      run.slot.tabId = -1;
    }
    if (matchedAny) {
      this.opts.onStateChanged?.();
    }
    return matchedAny;
  }

  private lookupRun(taskIdOrConvId: string): ManagedDockRun | undefined {
    const direct = this.runsByTaskId.get(taskIdOrConvId);
    if (direct) return direct;
    const mapped = this.taskIdByConvId.get(taskIdOrConvId);
    return mapped ? this.runsByTaskId.get(mapped) : undefined;
  }

  private serializePoolForHost(): Array<Record<string, unknown>> {
    return Array.from(this.runsByTaskId.values())
      .filter((r) => r.slot.tabId > 0)
      .map((r) => ({
        tabId: r.slot.tabId,
        convId: r.convId,
        sessionId: r.sessionId,
        platform: r.platform,
        workspaceRoot: r.workspaceRoot,
        state: r.slot.state,
        turnsUsed: r.slot.turnsUsed,
        lastActiveAtMs: r.slot.lastActiveAtMs,
      }));
  }

  private async handleDispatch(params: Record<string, unknown>): Promise<void> {
    const taskId = String(params.taskId ?? '');
    const convId = String(params.convId ?? '');
    const sessionId = String(params.sessionId ?? '');
    const workspaceId = String(params.workspaceId ?? '');
    const workspaceRoot = String(params.workspaceRoot ?? '');
    const effectiveRoot = String(params.effectiveRoot ?? workspaceRoot);
    const resultRelPath = String(params.resultRelPath ?? `.gcb-task/${taskId}/result.md`);
    const briefRelPath = String(params.briefRelPath ?? `.gcb-task/${taskId}/brief.md`);
    const triggerPrompt =
      typeof params.triggerPrompt === 'string' && params.triggerPrompt.trim().length > 0
        ? params.triggerPrompt
        : `你正在作为本地工程子代理执行独立任务（工作目录：${effectiveRoot}）。请先读取 ${briefRelPath} 并按要求完成所有步骤，将最终结果写入 ${resultRelPath}，最后一行单独写 DONE。`;

    if (!taskId || !convId || !sessionId || !workspaceId) {
      return;
    }

    const prefs = (await this.opts.getPreferences?.().catch(() => undefined)) ?? {};
    if (prefs.dockEnabled === false) {
      await this.opts.host
        .dockTaskFinish?.({
          taskId,
          convId,
          status: 'failed',
          error: 'Dock external dispatch is currently disabled in GCB Workbench settings',
        })
        .catch(() => undefined);
      return;
    }

    if (typeof prefs.dockMaxConcurrentSlots === 'number' && prefs.dockMaxConcurrentSlots >= 1) {
      this.opts.pool.setMaxConcurrency(prefs.dockMaxConcurrentSlots);
    }

    const platform = resolveDockTargetPlatform(
      typeof params.target === 'string' ? params.target : undefined,
      prefs.dockDefaultPlatform ?? 'gemini',
    );
    const callerAgent = formatCallerAgentBadge(
      typeof params.callerAgent === 'string' ? params.callerAgent : undefined,
    );
    const rawMode = String(params.mode ?? 'edit').toLowerCase();
    const autoApproveSafe =
      typeof params.autoApproveSafeEdits === 'boolean'
        ? params.autoApproveSafeEdits
        : prefs.dockAutoApproveSafeEdits !== false;
    const permMode: PermissionMode =
      rawMode === 'read_only' || rawMode === 'ask'
        ? 'ask'
        : rawMode === 'agent' || autoApproveSafe
          ? 'agent'
          : 'edit';
    const effectiveApprovalPolicy: ApprovalPolicy = autoApproveSafe
      ? 'smart'
      : (prefs.approvalPolicy ?? 'ask');

    const now = Date.now();
    const slot: DockSlot = {
      slotId: '',
      tabId: -1,
      taskId,
      convId,
      sessionId,
      workspaceId,
      workspaceRoot,
      effectiveRoot,
      callerAgent,
      platform,
      state: 'queued',
      turnsUsed: 1,
      lastActiveAtMs: now,
      conversationUrl: null,
    };

    const run: ManagedDockRun = {
      taskId,
      convId,
      sessionId,
      workspaceId,
      workspaceRoot,
      effectiveRoot,
      callerAgent,
      platform,
      mode: permMode,
      autoApproveSafeEdits: autoApproveSafe,
      slot,
      runtime: null,
      lease: null,
      parkedSlotId: null,
      cancelled: false,
      takenOver: false,
      startedAtMs: now,
      latestCheckpoint: null,
    };

    this.runsByTaskId.set(taskId, run);
    this.taskIdByConvId.set(convId, taskId);
    this.opts.onStateChanged?.();

    let lease: WorkerLease | null = null;
    try {
      run.workerModel = readWorkerModel(params, platform);
      lease = await this.opts.pool.acquire(convId, { platform });
      if (run.cancelled) {
        await lease.release(false).catch(() => undefined);
        return;
      }

      run.lease = lease;
      run.parkedSlotId = lease.slotId;
      run.slot.slotId = lease.slotId;
      run.slot.tabId = lease.tabId;
      run.slot.state = 'booting_tab';
      run.slot.lastActiveAtMs = Date.now();
      this.opts.onStateChanged?.();

      await this.opts.host
        .dockTaskAck?.({
          taskId,
          convId,
          tabId: lease.tabId,
          platform,
          pool: this.serializePoolForHost(),
        })
        .catch(() => undefined);

      const runtime = new AgentRuntime(
        lease.adapter,
        this.opts.host,
        new MemoryDockCheckpointStore(this.opts.checkpointStore),
        {
          maxRounds: 40,
          approvalPolicy: effectiveApprovalPolicy,
          aiTimeoutMs: prefs.aiTimeoutMs,
          aiTimeoutMaxRetries: prefs.aiTimeoutMaxRetries,
          mcpCatalog: this.opts.mcpCatalog,
          dedicatedWorker: true,
        },
      );
      run.runtime = runtime;

      await this.driveRuntimeTurn(run, runtime, async () => {
        await runtime.startTask({
          tabId: lease!.tabId,
          workspaceId,
          userTask: triggerPrompt,
          mode: permMode,
          autoSend: true,
          sessionIdOverride: sessionId,
          workerModel: run.workerModel,
        });
      });
    } catch (err) {
      if (!run.cancelled) {
        run.slot.state = 'failed';
        const message = err instanceof Error ? err.message : String(err);
        await this.reportFinish(run, 'failed', undefined, message);
      }
    } finally {
      if (lease) {
        run.lease = null;
        const currentState = run.slot.state as DockSlot['state'];
        const keepParked = !run.cancelled && currentState !== 'failed';
        if (keepParked && currentState !== 'paused_needs_human') {
          run.slot.state = 'parked';
        } else if (!keepParked) {
          run.parkedSlotId = null;
        }
        await lease.release(keepParked).catch(() => undefined);
      }
      this.opts.onStateChanged?.();
    }
  }

  private async handleFollowup(params: Record<string, unknown>): Promise<void> {
    const convId = String(params.convId ?? '');
    const taskId = String(params.taskId ?? this.taskIdByConvId.get(convId) ?? '');
    const run = this.lookupRun(convId) ?? (taskId ? this.runsByTaskId.get(taskId) : undefined);

    if (!run) {
      if (taskId || convId) {
        await this.opts.host
          .dockTaskFinish?.({
            taskId: taskId || convId,
            convId,
            status: 'failed',
            error: `Dock conversation '${convId}' not found in extension slot registry`,
          })
          .catch(() => undefined);
      }
      return;
    }

    run.taskId = taskId || run.taskId;
    this.runsByTaskId.set(run.taskId, run);
    this.taskIdByConvId.set(run.convId, run.taskId);
    run.cancelled = false;
    run.takenOver = false;
    run.slot.turnsUsed += 1;
    run.slot.state = 'queued';
    run.slot.lastActiveAtMs = Date.now();
    this.opts.onStateChanged?.();

    const triggerPrompt =
      typeof params.triggerPrompt === 'string' && params.triggerPrompt.trim().length > 0
        ? params.triggerPrompt
        : String(params.text ?? '请继续完成追加任务并将结果写入对应 result.md，最后一行写 DONE。');

    let lease: WorkerLease | null = null;
    try {
      if ('modelSelection' in params || 'model' in params) {
        run.workerModel = readWorkerModel(params, run.platform);
      }
      // 1. Prefer exact parked worker tab holding `convId`
      if (run.parkedSlotId && this.opts.pool.reacquireParked) {
        lease = await this.opts.pool.reacquireParked(run.parkedSlotId);
      }

      let reopenedTab = false;
      if (!lease) {
        // Tab was closed; reopen saved platform conversation URL to preserve context!
        reopenedTab = true;
        lease = await this.opts.pool.acquire(run.convId, {
          platform: run.platform,
          ...(run.slot.conversationUrl ? { resumeUrl: run.slot.conversationUrl } : {}),
        });
        run.parkedSlotId = lease.slotId;
        run.slot.slotId = lease.slotId;
        run.slot.tabId = lease.tabId;
      }

      if (run.cancelled) {
        await lease.release(false).catch(() => undefined);
        return;
      }

      run.lease = lease;
      run.slot.state = 'thinking';
      run.slot.lastActiveAtMs = Date.now();

      await this.opts.host
        .dockTaskAck?.({
          taskId: run.taskId,
          convId: run.convId,
          tabId: lease.tabId,
          platform: run.platform,
          pool: this.serializePoolForHost(),
        })
        .catch(() => undefined);

      if (!run.runtime || reopenedTab) {
        const prefs = (await this.opts.getPreferences?.().catch(() => undefined)) ?? {};
        const effectiveApprovalPolicy: ApprovalPolicy = run.autoApproveSafeEdits
          ? 'smart'
          : (prefs.approvalPolicy ?? 'ask');
        const freshRuntime = new AgentRuntime(
          lease.adapter,
          this.opts.host,
          new MemoryDockCheckpointStore(this.opts.checkpointStore),
          {
            maxRounds: 40,
            approvalPolicy: effectiveApprovalPolicy,
            aiTimeoutMs: prefs.aiTimeoutMs,
            aiTimeoutMaxRetries: prefs.aiTimeoutMaxRetries,
            mcpCatalog: this.opts.mcpCatalog,
            dedicatedWorker: true,
          },
        );
        run.runtime = freshRuntime;
        await this.driveRuntimeTurn(run, freshRuntime, async () => {
          await freshRuntime.startTask({
            tabId: lease!.tabId,
            workspaceId: run.workspaceId,
            userTask: triggerPrompt,
            mode: run.mode,
            autoSend: true,
            sessionIdOverride: run.sessionId,
            workerModel: run.workerModel,
          });
        });
      } else {
        const existingRuntime = run.runtime;
        await this.driveRuntimeTurn(run, existingRuntime, async () => {
          await existingRuntime.continueWithFollowup(triggerPrompt, run.workerModel);
        });
      }
    } catch (err) {
      if (!run.cancelled) {
        run.slot.state = 'failed';
        const message = err instanceof Error ? err.message : String(err);
        await this.reportFinish(run, 'failed', undefined, message);
      }
    } finally {
      if (lease) {
        run.lease = null;
        const currentState = run.slot.state as DockSlot['state'];
        const keepParked = !run.cancelled && currentState !== 'failed';
        if (keepParked && currentState !== 'paused_needs_human') {
          run.slot.state = 'parked';
        } else if (!keepParked) {
          run.parkedSlotId = null;
        }
        await lease.release(keepParked).catch(() => undefined);
      }
      this.opts.onStateChanged?.();
    }
  }

  private async handleCancel(params: Record<string, unknown>): Promise<void> {
    const key = String(params.taskId ?? params.convId ?? '');
    if (!key) return;
    const run = this.lookupRun(key);
    if (!run) return;
    const reason =
      typeof params.reason === 'string' && params.reason === 'timeout'
        ? 'timeout'
        : 'Cancelled by host gcb_cancel';
    await this.cancelRunInternal(run, reason);
  }

  private async cancelRunInternal(run: ManagedDockRun, reason: string): Promise<void> {
    run.cancelled = true;
    run.slot.state = 'cancelled';
    run.slot.lastActiveAtMs = Date.now();

    if (run.runtime) {
      await run.runtime.stop().catch(() => undefined);
    }
    if (run.lease) {
      const l = run.lease;
      run.lease = null;
      run.parkedSlotId = null;
      await l.release(false).catch(() => undefined);
    } else if (run.parkedSlotId && this.opts.pool.reacquireParked) {
      const parked = await this.opts.pool.reacquireParked(run.parkedSlotId).catch(() => null);
      run.parkedSlotId = null;
      if (parked) {
        await parked.release(false).catch(() => undefined);
      }
    }

    const status = reason === 'timeout' ? 'timeout' : 'cancelled';
    await this.reportFinish(run, status, undefined, reason);
    this.opts.onStateChanged?.();
  }

  private async driveRuntimeTurn(
    run: ManagedDockRun,
    runtime: AgentRuntime,
    kickoff: () => Promise<void>,
    opts: { allowSameRoundResume?: boolean } = {},
  ): Promise<void> {
    const baselineRound = opts.allowSameRoundResume ? 0 : (runtime.getCheckpoint()?.round ?? 0);
    let lastProgressKey = '';

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let unsub: (() => void) | null = null;

      const finish = (err?: unknown) => {
        if (settled) return;
        settled = true;
        if (unsub) {
          unsub();
          unsub = null;
        }
        if (err) reject(err);
        else resolve();
      };

      unsub = runtime.subscribe((cp) => {
        if (!cp) return;
        // subscribe() synchronously replays the previous turn, including any failure.
        if (!unsub && baselineRound > 0) return;
        // Tag checkpoint with V8 Dock metadata for Workbench sidebar observability
        cp.dockCallerAgent = run.callerAgent;
        cp.dockWorkspaceRoot = run.effectiveRoot;
        cp.dockTaskId = run.taskId;
        cp.dockConvId = run.convId;
        cp.platform = run.platform;
        run.latestCheckpoint = cp;
        run.slot.lastActiveAtMs = Date.now();

        if (
          cp.binding.conversationKey &&
          cp.binding.conversationKey !== 'conv:new' &&
          this.opts.buildConversationUrl
        ) {
          const url = this.opts.buildConversationUrl(
            run.platform,
            cp.binding.conversationKey,
            cp.binding.route,
          );
          if (url) {
            run.slot.conversationUrl = url;
          }
        }

        if (run.cancelled) {
          finish();
          return;
        }

        const toolCount = (cp.logs ?? []).filter((l) => l.kind === 'tool').length;
        const isNeedsHumanPause = cp.state === 'PAUSED' && Boolean(cp.platformBlockedPaused);
        const stage = isNeedsHumanPause ? 'paused_needs_human' : mapCheckpointStateToDockStage(cp);
        run.slot.state = stage;
        const thinkingSummary = cp.streamingThought || cp.currentActivity || cp.recentSummary;
        const progressKey = `${stage}:${cp.round}:${toolCount}:${thinkingSummary ?? ''}`;
        if (progressKey !== lastProgressKey) {
          lastProgressKey = progressKey;
          void this.opts.host
            .dockTaskProgress?.({
              taskId: run.taskId,
              convId: run.convId,
              tabId: run.slot.tabId > 0 ? run.slot.tabId : undefined,
              stage,
              round: cp.round,
              thinkingSummary: thinkingSummary ?? undefined,
              toolCallsCount: toolCount,
              pool: this.serializePoolForHost(),
            })
            .catch(() => undefined);
        }

        this.opts.onStateChanged?.();

        // A rejected pre-send selection fails before the follow-up round advances.
        if (cp.round <= baselineRound && baselineRound > 0 && cp.state !== 'FAILED') {
          return;
        }

        if (cp.state === 'COMPLETED') {
          run.slot.needsHumanKind = null;
          run.slot.needsHumanReason = null;
          const finalReply = extractBestFinalReply(cp);
          void this.reportFinish(run, 'completed', finalReply).finally(() => finish());
        } else if (cp.state === 'FAILED') {
          void this.reportFinish(
            run,
            'failed',
            extractBestFinalReply(cp),
            cp.pauseReason ?? 'AgentRuntime failed',
          ).finally(() => finish());
        } else if (isNeedsHumanPause) {
          // V12 P2.3: Captcha / Login Expired / Rate Limit -> pause cleanly & notify MCP caller + Workbench UI
          const kind = cp.platformBlockKind ?? 'platform_blocked';
          const reason =
            cp.pauseReason ??
            '检测到网页人机验证（Captcha）、登录过期或限流横幅，需人工接管处理后继续';
          run.slot.state = 'paused_needs_human';
          run.slot.needsHumanKind = kind;
          run.slot.needsHumanReason = reason;
          this.opts.onStateChanged?.();
          void this.reportFinish(run, 'paused_needs_human', undefined, reason, {
            blockKind: kind,
          }).finally(() => finish());
        } else if (
          cp.state === 'PAUSED' &&
          !cp.pendingApproval &&
          !cp.pendingFileLock &&
          cp.pendingOutboundText === null &&
          !run.takenOver
        ) {
          // Terminal pause (e.g. model asked a clarifying question or hit max rounds)
          const finalReply = cp.aiQuestion || extractBestFinalReply(cp);
          void this.reportFinish(run, 'completed', finalReply).finally(() => finish());
        }
      });

      void kickoff().catch((err) => finish(err));
    });
  }

  private async reportFinish(
    run: ManagedDockRun,
    status: 'completed' | 'failed' | 'cancelled' | 'timeout' | 'paused_needs_human',
    finalReply?: string,
    error?: string,
    extra: { blockKind?: string } = {},
  ): Promise<void> {
    await this.opts.host
      .dockTaskFinish?.({
        taskId: run.taskId,
        convId: run.convId,
        status,
        ...(finalReply ? { finalReply } : {}),
        ...(error ? { error } : {}),
        ...(extra.blockKind ? { blockKind: extra.blockKind } : {}),
        ...(run.slot.tabId > 0 ? { tabId: run.slot.tabId } : {}),
        platform: run.platform,
        pool: this.serializePoolForHost(),
      })
      .catch(() => undefined);
  }

  private startHeartbeat(): void {
    this.heartbeatTimer = setInterval(() => {
      for (const run of this.runsByTaskId.values()) {
        if (
          run.lease &&
          (run.slot.state === 'thinking' ||
            run.slot.state === 'running_tools' ||
            run.slot.state === 'writing_result')
        ) {
          // Lightweight snapshot ping to keep worker tab content script alive & check DOM observer health
          void run.lease.adapter.snapshot().catch(() => undefined);
        }
      }
    }, 25_000);
    // Do not block Node/Vitest process exit
    if (typeof (this.heartbeatTimer as unknown as { unref?: () => void }).unref === 'function') {
      (this.heartbeatTimer as unknown as { unref: () => void }).unref();
    }
  }
}

function mapCheckpointStateToDockStage(
  cp: TaskCheckpoint,
): 'queued' | 'booting_tab' | 'thinking' | 'running_tools' | 'writing_result' {
  switch (cp.state) {
    case 'IDLE':
    case 'BINDING':
      return 'booting_tab';
    case 'EXECUTE':
    case 'APPROVAL':
    case 'WAIT_JOBS':
    case 'WAIT_SUBAGENTS': {
      const writesResult = (cp.operations ?? []).some(
        (op) =>
          (op.toolName === 'write_file' || op.toolName === 'edit_files') &&
          op.summary.includes('.gcb-task'),
      );
      return writesResult ? 'writing_result' : 'running_tools';
    }
    default:
      return 'thinking';
  }
}

function extractBestFinalReply(cp: TaskCheckpoint): string {
  if (cp.finalSummary && cp.finalSummary.trim().length > 0) {
    return cp.finalSummary.trim();
  }
  const msgs = cp.messages ?? [];
  for (let i = msgs.length - 1; i >= 0; i -= 1) {
    const m = msgs[i]!;
    if (m.role !== 'assistant') continue;
    const textParts: string[] = [];
    for (const p of m.parts) {
      if (p.kind === 'text' && p.text.trim().length > 0) {
        textParts.push(p.text.trim());
      } else if (p.kind === 'walkthrough' && p.summary.trim().length > 0) {
        textParts.push(p.summary.trim());
      }
    }
    if (textParts.length > 0) {
      return textParts.join('\n\n');
    }
  }
  return cp.recentSummary || '';
}
