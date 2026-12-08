import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  ConversationTranscript,
  PlatformAdapter,
} from '../adapter/types';
import { PermissionMode, ToolClient, ToolPreviewInfo } from '../native/client';
import { extractCommandLineFromArgs, extractTargetPathsFromArgs } from '../activity/model';
import { describeToolCallActivity } from '../sidepanel/feedback-model';
import { NativeRpcError } from '../native/transport';
import { diagnoseProtocolDrift } from '../protocol/drift-detector';
import { encodeResultsEnvelope } from '../protocol/encoder';
import { parseGcbMessage } from '../protocol/parser';
import {
  extractStreamingGcbPreview,
  filterStreamingGcbFence,
  stripRenderedGcbBlocks,
} from '../protocol/streaming-filter';
import {
  buildInitialTaskPrompt,
  buildProtocolReminderPrompt,
  buildSubagentTaskPrompt,
  isLikelyModelRefusal,
} from '../protocol/prompt';
import { McpCatalogRegistry } from '../mcp/catalog';
import {
  ErrorCode,
  LOCAL_MCP_PREFIX,
  META_TOOLS,
  MUTATING_TOOLS,
  ORCHESTRATION_TOOLS,
  ParsedAiEnvelope,
  PROTOCOL_VERSION,
  READ_ONLY_TOOLS,
  SubagentRoleName,
  ToolCallItem,
  ToolName,
  ToolResultItem,
} from '../protocol/schemas';
import {
  ActivityLogEntry,
  AgentStateName,
  ChatMessage,
  ChatMessagePart,
  CheckpointStore,
  PendingApprovalEntry,
  SubagentSummaryRecord,
  TaskCheckpoint,
  ToolCallCardItem,
  TrackedOperation,
} from '../storage/indexeddb';
import {
  mergeConversationCheckpoints,
  reconcileCheckpointWithDomTranscript,
} from '../storage/history-sync';
import { WebModelPlatform } from '../storage/preferences';
import {
  computeOperationId,
  DEFAULT_AI_TIMEOUT_MS,
  DEFAULT_MAX_ROUNDS,
  detectSameRoundPathDependency,
  FailureRepeatTracker,
  READ_ONLY_CONCURRENCY,
} from './turn-gate';
import { AutonomousLoopGuard, isReadOnlyAnalysisTask } from './loop-guard';
import { BackgroundJobReactor } from './job-reactor';
import { DriftRecoveryBudget } from './recovery-budget';
import { WorkerPoolStatus } from '../subagent/tab-pool';

export interface SubagentRuntimeContext {
  subagentId: string;
  parentSessionId: string;
  role: SubagentRoleName;
  title: string;
  scopePaths?: string[];
  allowedTools: ReadonlySet<ToolName>;
  requestParentApproval(entry: PendingApprovalEntry): Promise<'allow_once' | 'reject'>;
  onPlatformBlocked?(): void;
}

export interface SubagentOrchestratorDelegate {
  handleOrchestrationCall(
    parentCheckpoint: TaskCheckpoint,
    call: ToolCallItem,
  ): Promise<{ result: ToolResultItem; spawnedIds?: string[]; spawnMode?: 'parallel' | 'chain' }>;
  decideQueuedSubagentApproval(decision: 'allow_once' | 'reject'): boolean;
  hasPendingSubagentApproval(): PendingApprovalEntry | null;
  pendingSubagentApprovalCount(): number;
  getSubagents(): SubagentSummaryRecord[];
  getPoolStatus(): WorkerPoolStatus;
  steerSubagent(subagentId: string, instruction: string): Promise<void>;
  stopSubagent(subagentId: string): Promise<void>;
  applySubagentWorktree(subagentId: string): Promise<string[]>;
  discardSubagentWorktree(subagentId: string): Promise<void>;
  notifyUserActivity(): void;
  stopAll(): Promise<void>;
  reset(): void;
}

export interface AgentRuntimeConfig {
  maxRounds?: number;
  aiTimeoutMs?: number;
  aiPollIntervalMs?: number;
  jobPollIntervalMs?: number;
  enforceVerificationBeforeDone?: boolean;
  subagentContext?: SubagentRuntimeContext;
  mcpCatalog?: McpCatalogRegistry;
}

export interface ContinueConversationInput {
  userMessage: string;
  mode?: PermissionMode;
  autoSend?: boolean;
  agentAllowedCommands?: string[];
  tabId?: number;
  workspaceId?: string;
  sendImmediately?: boolean;
}

export interface SyncConversationHistoryInput {
  platform: WebModelPlatform;
  conversationKey: string;
  tabId: number;
  documentId: string;
  route?: string;
  workspaceId: string;
  projectName?: string;
  os?: string;
  mode?: PermissionMode;
  autoSend?: boolean;
  agentAllowedCommands?: string[];
  transcript?: ConversationTranscript | null;
  /** True only when the user explicitly clicks another thread in the sidebar. */
  allowSwitchFromPaused?: boolean;
}

const ACTIVE_AGENT_STATES: ReadonlySet<AgentStateName> = new Set([
  'BINDING',
  'WAIT_AI',
  'PARSE',
  'APPROVAL',
  'EXECUTE',
  'WAIT_SUBAGENTS',
  'WAIT_JOBS',
  'CHECKPOINT',
  'SEND_RESULT',
]);

export function isActiveAgentState(state: AgentStateName | undefined | null): boolean {
  return Boolean(state && ACTIVE_AGENT_STATES.has(state));
}

export interface StartTaskInput {
  tabId: number;
  workspaceId: string;
  userTask: string;
  mode: PermissionMode;
  autoSend: boolean;
  sessionIdOverride?: string;
  agentAllowedCommands?: string[];
  platform?: WebModelPlatform;
  inheritedModifiedFiles?: string[];
  inheritedTestStatus?: TaskCheckpoint['testStatus'];
}

type StateListener = (checkpoint: TaskCheckpoint | null) => void;

function formatCompactionLabel(raw: unknown): string | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const comp = raw as { savedPercent?: number; rtkUsed?: boolean };
  const parts: string[] = [];
  if (comp.rtkUsed) parts.push('RTK');
  if (typeof comp.savedPercent === 'number' && comp.savedPercent > 0) {
    parts.push(`省流 ${comp.savedPercent}%`);
  }
  return parts.length > 0 ? parts.join(' · ') : undefined;
}

export function matchesGcbOutboundIdentity(
  rawText: string | undefined,
  identity: { sessionId: string; requestId: string; round: number },
): boolean {
  if (!rawText) return false;
  const normalized = rawText
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\u00A0/g, ' ')
    .trim();
  if (!normalized || !normalized.includes(identity.sessionId)) {
    return false;
  }

  // Case A: Prompt-style identity marker (`session="..."`, `request="..."`, `round=N`)
  if (
    normalized.includes(`session="${identity.sessionId}"`) &&
    normalized.includes(`request="${identity.requestId}"`) &&
    new RegExp(`\\bround\\s*=\\s*${identity.round}\\b`).test(normalized)
  ) {
    return true;
  }

  // Case B: GCB/1 results envelope JSON (even if Quill stripped newlines between `<p>` blocks)
  const lastBrace = normalized.lastIndexOf('}');
  if (lastBrace > 0 && normalized.includes('"results"')) {
    const startRe = /\{\s*"v"\s*:\s*1\b/g;
    let match: RegExpExecArray | null;
    let attempts = 0;
    while ((match = startRe.exec(normalized)) !== null && attempts < 16) {
      attempts += 1;
      if (match.index >= lastBrace) break;
      const candidate = normalized.slice(match.index, lastBrace + 1);
      try {
        const obj = JSON.parse(candidate) as {
          v?: unknown;
          type?: unknown;
          session?: unknown;
          next?: { request?: unknown; round?: unknown };
        };
        if (
          obj &&
          typeof obj === 'object' &&
          obj.v === PROTOCOL_VERSION &&
          obj.type === 'results' &&
          obj.session === identity.sessionId &&
          obj.next?.request === identity.requestId &&
          obj.next?.round === identity.round
        ) {
          return true;
        }
      } catch {
        // Ignore non-envelope JSON candidates inside quoted tool output
      }
    }
  }

  return false;
}

export function isUnsentGcbDraftForRound(
  draft: string | undefined,
  identity: { sessionId: string; requestId: string; round: number },
): boolean {
  return matchesGcbOutboundIdentity(draft, identity);
}

export class AgentRuntime {
  private current: TaskCheckpoint | null = null;
  private readonly listeners = new Set<StateListener>();
  private readonly failureTracker = new FailureRepeatTracker();
  private readonly loopGuard = new AutonomousLoopGuard();
  private readonly driftBudget = new DriftRecoveryBudget();
  private readonly enforceVerificationBeforeDone: boolean;
  private readonly maxRounds: number;
  private readonly aiTimeoutMs: number;
  private readonly aiPollIntervalMs: number;
  private readonly jobPollIntervalMs: number;
  private readonly subagentContext?: SubagentRuntimeContext;
  private mcpCatalog: McpCatalogRegistry;
  private readonly jobReactor: BackgroundJobReactor;
  private orchestrator: SubagentOrchestratorDelegate | null = null;
  private readonly mailboxQueue: string[] = [];

  private uiPanelConnected = true;
  private pauseRequested = false;
  private pausedByRouteSwitch = false;
  private activeToolBatch = false;
  private activeSubagentWait = false;
  private activeJobWait = false;
  private stopRequested = false;
  private awaitingInitialRouteUpgrade = false;
  private needsHostRebind = false;
  private consecutivePollErrors = 0;
  private unsentDraftPollHits = 0;
  private aiTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private aiPollTimer: ReturnType<typeof setInterval> | null = null;
  private aiPollInFlight = false;
  private pollCandidateSig: string | null = null;
  private approvalResolver: ((decision: 'allow_once' | 'reject') => void) | null = null;
  private unsubscribeAdapter: (() => void) | null = null;

  constructor(
    private readonly adapter: PlatformAdapter,
    private readonly host: ToolClient,
    private readonly store: CheckpointStore,
    config: AgentRuntimeConfig = {},
  ) {
    this.maxRounds = config.maxRounds ?? DEFAULT_MAX_ROUNDS;
    this.aiTimeoutMs = config.aiTimeoutMs ?? DEFAULT_AI_TIMEOUT_MS;
    this.aiPollIntervalMs = config.aiPollIntervalMs ?? 1500;
    this.jobPollIntervalMs = config.jobPollIntervalMs ?? 800;
    this.enforceVerificationBeforeDone = config.enforceVerificationBeforeDone ?? false;
    this.subagentContext = config.subagentContext;
    this.mcpCatalog = config.mcpCatalog ?? new McpCatalogRegistry();

    this.jobReactor = new BackgroundJobReactor(
      this.host,
      {
        onUpdate: (jobs) => {
          if (this.current) {
            this.current.backgroundJobs = jobs;
            this.emit();
          }
        },
        onJobCompleted: (job, notification) => {
          this.mailboxQueue.push(notification);
          if (this.current) {
            const lower = job.commandLine.toLowerCase();
            if (
              lower.includes('test') ||
              lower.includes('vitest') ||
              lower.includes('pytest') ||
              lower.includes('jest') ||
              lower.includes('cargo check')
            ) {
              this.current.testStatus = job.exitCode === 0 ? 'passed' : 'failed';
            }
            this.appendLog(
              'tool',
              `后台作业完成 (${job.jobId})：${job.commandLine} [exit ${job.exitCode ?? -1}]`,
              job.stdout || job.stderr,
              {
                toolName: 'start_job',
                status: job.exitCode === 0 ? 'ok' : 'error',
                durationMs: job.durationMs,
                exitCode: job.exitCode,
                commandLine: job.commandLine,
                stdout: job.stdout,
                stderr: job.stderr,
                compactionLabel: job.compactionLabel,
              },
            );
            void this.persistAndEmit();
          }
        },
      },
      Math.max(25, this.jobPollIntervalMs),
    );

    this.unsubscribeAdapter = this.adapter.observe((ev) => {
      void this.onAdapterEvent(ev);
    });

    this.host.onDisconnect((reason) => {
      void this.onHostDisconnected(reason);
    });
  }

  attachOrchestrator(orchestrator: SubagentOrchestratorDelegate): void {
    this.orchestrator = orchestrator;
  }

  attachMcpCatalog(catalog: McpCatalogRegistry): void {
    this.mcpCatalog = catalog;
  }

  getMcpCatalog(): McpCatalogRegistry {
    return this.mcpCatalog;
  }

  pushMailboxNotification(notification: string): void {
    this.mailboxQueue.push(notification);
  }

  syncSubagentSnapshot(): void {
    if (!this.current || !this.orchestrator) return;
    this.current.subagents = this.orchestrator.getSubagents();
    this.current.workerPoolStatus = this.orchestrator.getPoolStatus();
    for (const sub of this.current.subagents) {
      if (sub.isolation === 'shared' || sub.worktreeApplied) {
        for (const f of sub.modifiedFiles) {
          if (!this.current.modifiedFiles.includes(f)) {
            this.current.modifiedFiles.push(f);
          }
        }
      }
    }
    const subApproval = this.orchestrator.hasPendingSubagentApproval();
    const totalSubApprovals = this.orchestrator.pendingSubagentApprovalCount();
    this.current.approvalQueueCount =
      (this.approvalResolver ? 1 : 0) + totalSubApprovals;
    if (!this.approvalResolver) {
      this.current.pendingApproval = subApproval;
    }
    this.emit();
  }

  async steerSubagent(subagentId: string, instruction: string): Promise<void> {
    if (!this.orchestrator) throw new Error('当前会话未启用子代理编排器');
    await this.orchestrator.steerSubagent(subagentId, instruction);
    this.syncSubagentSnapshot();
    await this.persistAndEmit();
  }

  async stopSubagent(subagentId: string): Promise<void> {
    if (!this.orchestrator) return;
    await this.orchestrator.stopSubagent(subagentId);
    this.syncSubagentSnapshot();
    await this.persistAndEmit();
  }

  async applySubagentWorktree(subagentId: string): Promise<string[]> {
    if (!this.orchestrator || !this.current) {
      throw new Error('当前无活动会话可合入 Worktree');
    }
    const preSub = this.orchestrator.getSubagents().find((s) => s.subagentId === subagentId);
    const appliedFiles = await this.orchestrator.applySubagentWorktree(subagentId);
    for (const f of appliedFiles) {
      if (!this.current.modifiedFiles.includes(f)) {
        this.current.modifiedFiles.push(f);
      }
    }
    if (preSub?.worktreeDiff) {
      this.appendLog(
        'tool',
        `已合入子代理 ${subagentId} 的 Git Worktree 变更 (${appliedFiles.length} 个文件)`,
        preSub.worktreeDiff,
        {
          toolName: 'edit_files',
          status: 'ok',
          targetPaths: appliedFiles,
          diff: preSub.worktreeDiff,
          subagentId,
        },
      );
    }
    this.syncSubagentSnapshot();
    await this.persistAndEmit();
    return appliedFiles;
  }

  async discardSubagentWorktree(subagentId: string): Promise<void> {
    if (!this.orchestrator || !this.current) {
      throw new Error('当前无活动会话可清理 Worktree');
    }
    await this.orchestrator.discardSubagentWorktree(subagentId);
    this.appendLog('info', `已丢弃并清理子代理 ${subagentId} 的 Git Worktree 隔离副本`);
    this.syncSubagentSnapshot();
    await this.persistAndEmit();
  }

  async stopBackgroundJob(jobId: string): Promise<void> {
    if (!this.current) return;
    await this.host
      .stopJob({
        sessionId: this.current.sessionId,
        workspaceId: this.current.binding.workspaceId,
        jobId,
      })
      .catch(() => undefined);
    this.jobReactor.markStopped(jobId);
    await this.persistAndEmit();
  }

  dispose(): void {
    this.clearAiTimer();
    void this.jobReactor.stopAll();
    if (this.unsubscribeAdapter) {
      this.unsubscribeAdapter();
      this.unsubscribeAdapter = null;
    }
  }

  getCheckpoint(): TaskCheckpoint | null {
    return this.current;
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    listener(this.current);
    return () => this.listeners.delete(listener);
  }

  setUiPanelConnected(connected: boolean): void {
    this.uiPanelConnected = connected;
    if (!connected && this.current && !this.subagentContext) {
      this.pauseRequested = true;
      this.appendLog('info', 'Side Panel 已关闭：当前批准操作完成后将暂停发送下一轮');
      void this.persistAndEmit();
    }
  }

  async recover(): Promise<TaskCheckpoint | null> {
    const saved = await this.store.loadLatestCheckpoint();
    if (!saved) return null;
    this.current = saved;

    if (this.current.subagents && this.current.subagents.length > 0) {
      const liveIds = new Set((this.orchestrator?.getSubagents() ?? []).map((s) => s.subagentId));
      for (const sub of this.current.subagents) {
        if (
          (sub.status === 'running' || sub.status === 'queued' || sub.status === 'waiting_approval') &&
          !liveIds.has(sub.subagentId)
        ) {
          sub.status = 'paused';
          sub.finishedAtMs = sub.finishedAtMs ?? Date.now();
          sub.currentActivity = '扩展后台已重启，原后台子代理连接已中断';
          sub.errorMessage = sub.errorMessage ?? '扩展后台已重启，原后台子代理连接已中断';
        }
      }
    }

    if (saved.state === 'COMPLETED' || saved.state === 'IDLE') {
      this.emit();
      return this.current;
    }

    this.needsHostRebind = true;

    try {
      const hello = await this.host.hello();
      if (hello.protocolVersion !== PROTOCOL_VERSION) {
        await this.transitionToPaused(
          `Host 协议版本不兼容 (${hello.protocolVersion} != ${PROTOCOL_VERSION})`,
        );
        return this.current;
      }
    } catch (err) {
      await this.transitionToPaused(
        `恢复时无法连接本地 Host: ${err instanceof Error ? err.message : String(err)}`,
      );
      return this.current;
    }

    let foundUnknown = false;
    for (const op of this.current.operations) {
      if (op.status === 'IN_FLIGHT') {
        const status = await this.host.operationStatus(op.operationId);
        if (status.found && status.state === 'SUCCEEDED') {
          op.status = 'SUCCEEDED';
          op.result = {
            id: op.callId,
            ok: true,
            data: status.cachedResult ?? {},
          };
          this.appendLog('info', `对账恢复：操作 ${op.toolName} (${op.callId}) 已在 Host 成功完成`);
        } else if (status.found && status.state === 'FAILED' && status.error) {
          op.status = 'FAILED';
          op.result = {
            id: op.callId,
            ok: false,
            error: {
              code: status.error.code as ErrorCode,
              message: status.error.message,
              retryable: status.error.retryable,
            },
          };
        } else {
          op.status = 'UNKNOWN';
          foundUnknown = true;
          const hashComparison = status.currentHashes
            ? `before=${JSON.stringify(status.beforeHashes ?? {})}, current=${JSON.stringify(status.currentHashes)}`
            : '无文件哈希基线（Shell 操作禁止自动重跑）';
          this.appendLog(
            'error',
            `未知副作用 (UNKNOWN_OUTCOME)：${op.toolName} 在断线前处于执行中`,
            hashComparison,
          );
        }
      }
    }

    if (foundUnknown) {
      await this.transitionToPaused(
        '检测到断线前存在未确认副作用 (UNKNOWN_OUTCOME)，请先核对本地文件或日志，不会自动重跑',
      );
    } else if (this.current.state !== 'COMPLETED' && this.current.state !== 'FAILED') {
      await this.transitionToPaused('已从检查点恢复任务状态，请确认会话绑定后继续');
    }

    return this.current;
  }

  async startTask(input: StartTaskInput): Promise<TaskCheckpoint> {
    this.clearAiTimer();
    this.failureTracker.reset();
    this.loopGuard.reset();
    this.driftBudget.reset();
    this.jobReactor.reset();
    this.mailboxQueue.splice(0);
    if (!this.subagentContext && this.orchestrator) {
      await this.orchestrator.stopAll();
      this.orchestrator.reset();
    }
    this.pauseRequested = false;
    this.pausedByRouteSwitch = false;
    this.activeToolBatch = false;
    this.activeSubagentWait = false;
    this.activeJobWait = false;
    this.stopRequested = false;
    this.needsHostRebind = false;
    this.consecutivePollErrors = 0;
    this.unsentDraftPollHits = 0;

    const hello = await this.host.hello();
    if (hello.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error(`Protocol version mismatch: Host=${hello.protocolVersion}`);
    }

    const snap = await this.adapter.snapshot();
    const sessionId =
      input.sessionIdOverride ??
      `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const requestId = 'r1';
    const platform: WebModelPlatform =
      input.platform ??
      (snap.conversationKey.startsWith('aistudio:') ? 'aistudio' : 'gemini');
    const platformLabel = platform === 'aistudio' ? 'Google AI Studio' : 'Gemini';

    const binding: ConversationBinding = {
      tabId: input.tabId,
      documentId: snap.documentId,
      conversationKey: snap.conversationKey,
      route: snap.route,
      workspaceId: input.workspaceId,
    };

    const bound = await this.host.bindSession({
      sessionId,
      parentSessionId: this.subagentContext?.parentSessionId,
      workspaceId: input.workspaceId,
      mode: input.mode,
      scopePaths: this.subagentContext?.scopePaths,
      agentAllowedCommands: input.agentAllowedCommands,
    });

    if (!this.subagentContext && this.host.listMcpServers) {
      try {
        const mcpSnap = await this.host.listMcpServers(input.workspaceId);
        this.mcpCatalog.updateSnapshot(mcpSnap);
      } catch {
        // Non-fatal if MCP catalog unavailable
      }
    }
    const readOnlyMcpOnly =
      input.mode === 'ask' ||
      this.subagentContext?.role === 'explore' ||
      this.subagentContext?.role === 'reviewer';
    const activeMcpTools = this.mcpCatalog.getActiveTools({ readOnlyOnly: readOnlyMcpOnly });

    const initialPrompt = this.subagentContext
      ? buildSubagentTaskPrompt({
          session: sessionId,
          request: requestId,
          round: 1,
          projectName: bound.projectName,
          os: hello.os,
          subagentId: this.subagentContext.subagentId,
          role: this.subagentContext.role,
          title: this.subagentContext.title,
          scopePaths: this.subagentContext.scopePaths,
          allowedTools: this.subagentContext.allowedTools,
          taskPrompt: input.userTask,
          mcpTools: activeMcpTools,
          readOnlyMcpOnly,
        })
      : buildInitialTaskPrompt({
          session: sessionId,
          request: requestId,
          round: 1,
          projectName: bound.projectName,
          os: hello.os,
          userTask: input.userTask,
          enableSubagents: Boolean(this.orchestrator),
          mcpTools: activeMcpTools,
          readOnlyMcpOnly,
        });

    this.current = {
      sessionId,
      projectName: bound.projectName,
      os: hello.os,
      platform,
      binding,
      mode: input.mode,
      autoSend: input.autoSend,
      agentAllowedCommands: input.agentAllowedCommands,
      state: 'SEND_RESULT',
      round: 1,
      maxRounds: this.maxRounds,
      requestId,
      pendingOutboundText: initialPrompt,
      pendingNextRequestId: requestId,
      pendingNextRound: 1,
      pendingApproval: null,
      approvalQueueCount: 0,
      activeJobId: null,
      operations: [],
      currentActivity: `初始任务提示词已生成，等待确认发送到 ${platformLabel}`,
      phaseStartedAtMs: Date.now(),
      recentSummary: '已初始化任务与会话基线',
      modifiedFiles: input.inheritedModifiedFiles ? [...input.inheritedModifiedFiles] : [],
      testStatus: input.inheritedTestStatus ?? 'not_run',
      pauseReason: null,
      routeMismatchPaused: false,
      driftPaused: false,
      platformBlockedPaused: false,
      aiQuestion: null,
      finalSummary: null,
      logs: [
        {
          timestampMs: Date.now(),
          round: 1,
          kind: 'info',
          summary: `绑定项目 ${bound.projectName}（通道：${platformLabel} · 模式：${input.mode.toUpperCase()}）`,
        },
      ],
      messages: [
        {
          id: `msg-u-${Date.now().toString(36)}`,
          role: 'user',
          round: 1,
          timestampMs: Date.now(),
          parts: [{ kind: 'text', text: input.userTask }],
        },
      ],
      subagents: [],
      backgroundJobs: [],
      workerPoolStatus: this.orchestrator?.getPoolStatus(),
      streamingText: null,
      streamingInFence: false,
      steeringQueue: [],
      waitBaselineCount: snap.assistantTurnCount,
      waitBaselineKey: snap.assistantMessageKey,
      lastProcessedTurnSignature: null,
      updatedAtMs: Date.now(),
    };

    this.adapter.markTurnBaseline(snap);
    await this.persistAndEmit();

    if (this.current.autoSend && (this.uiPanelConnected || Boolean(this.subagentContext))) {
      await this.confirmAndSendPending();
    } else {
      this.current.pauseReason = `待人工确认发送初始任务至 ${platformLabel}`;
      await this.persistAndEmit();
    }

    return this.current;
  }

  /**
   * Used by `followup_subagent` to continue an existing completed or paused subagent session
   * in its preserved conversation context without re-reading files from scratch.
   */
  async continueWithFollowup(followUpPrompt: string): Promise<void> {
    const cp = this.current;
    if (!cp) return;

    this.pauseRequested = false;
    this.pausedByRouteSwitch = false;
    this.stopRequested = false;
    this.consecutivePollErrors = 0;
    this.unsentDraftPollHits = 0;
    this.loopGuard.acknowledgeUserContinue();
    this.failureTracker.reset();

    await this.host.bindSession({
      sessionId: cp.sessionId,
      parentSessionId: this.subagentContext?.parentSessionId,
      workspaceId: cp.binding.workspaceId,
      mode: cp.mode,
      scopePaths: this.subagentContext?.scopePaths,
    });
    this.needsHostRebind = false;

    const nextRound = cp.round + 1;
    const nextReq = `r${nextRound}`;
    cp.finalSummary = null;
    cp.pauseReason = null;
    cp.routeMismatchPaused = false;
    cp.driftPaused = false;
    cp.platformBlockedPaused = false;
    cp.aiQuestion = null;
    cp.pendingNextRound = nextRound;
    cp.pendingNextRequestId = nextReq;
    cp.pendingOutboundText = [
      `[主代理追加指令 · 请在当前上下文基础上继续执行]`,
      followUpPrompt.trim(),
      '',
      `请继续使用 GCB/1 的 \`\`\`gcb 代码块输出本轮操作或 done 结论，回显标识：v=1, session="${cp.sessionId}", request="${nextReq}", round=${nextRound}`,
    ].join('\n');
    cp.state = 'SEND_RESULT';
    this.pushMessage({
      id: `msg-fu-${Date.now().toString(36)}`,
      role: 'user',
      round: nextRound,
      timestampMs: Date.now(),
      parts: [{ kind: 'text', text: followUpPrompt.trim() }],
    });
    await this.persistAndEmit();
    await this.confirmAndSendPending();
  }

  /**
   * Continues an existing root session (after `COMPLETED` or `PAUSED`) inside the same
   * conversation thread without clearing chat history, diff logs, or re-sending the full system prompt.
   */
  async continueUserConversation(input: ContinueConversationInput): Promise<TaskCheckpoint> {
    const cp = this.current;
    if (!cp) {
      throw new Error('当前无历史会话可继续，请直接发起新任务');
    }

    const trimmed = input.userMessage.trim();
    if (!trimmed) {
      throw new Error('请输入要发送的消息内容');
    }

    this.clearAiTimer();
    this.failureTracker.reset();
    this.loopGuard.reset();
    this.driftBudget.reset();
    this.pauseRequested = false;
    this.pausedByRouteSwitch = false;
    this.stopRequested = false;
    this.consecutivePollErrors = 0;

    const snap = await this.adapter.snapshot();
    if (
      cp.binding.conversationKey === 'conv:new' &&
      snap.documentId === cp.binding.documentId &&
      snap.conversationKey !== 'conv:new'
    ) {
      cp.binding.conversationKey = snap.conversationKey;
      cp.binding.route = snap.route;
      this.awaitingInitialRouteUpgrade = false;
      this.appendLog('info', `新会话路由已锁定为 ${snap.conversationKey}`);
    }

    if (snap.conversationKey !== cp.binding.conversationKey) {
      throw new Error(
        `当前页面会话 (${snap.conversationKey}) 与历史会话 (${cp.binding.conversationKey}) 不一致，请切回原会话或点击「+ 新建会话」`,
      );
    }

    cp.binding.route = snap.route;

    if (snap.documentId !== cp.binding.documentId) {
      if (snap.conversationKey === 'conv:new') {
        throw new Error('新会话页面已刷新，请点击「+ 新建会话」重新发起');
      }
      cp.binding.documentId = snap.documentId;
      this.appendLog('info', '检测到同会话页面已刷新，已重新绑定当前页面文档');
    }

    if (typeof input.tabId === 'number') {
      cp.binding.tabId = input.tabId;
    }
    if (input.workspaceId && !cp.binding.workspaceId) {
      cp.binding.workspaceId = input.workspaceId;
    }
    if (!cp.binding.workspaceId) {
      throw new Error('请先点击「+ 授权」选择并授权一个本地项目目录');
    }
    if (input.mode) {
      cp.mode = input.mode;
    }
    if (typeof input.autoSend === 'boolean') {
      cp.autoSend = input.autoSend;
    }
    if (input.agentAllowedCommands) {
      cp.agentAllowedCommands = input.agentAllowedCommands;
    }

    const bound = await this.host.bindSession({
      sessionId: cp.sessionId,
      parentSessionId: this.subagentContext?.parentSessionId,
      workspaceId: cp.binding.workspaceId,
      mode: cp.mode,
      scopePaths: this.subagentContext?.scopePaths,
      agentAllowedCommands: cp.agentAllowedCommands,
    });
    if (bound?.projectName) {
      cp.projectName = bound.projectName;
    }
    this.needsHostRebind = false;
    this.unsentDraftPollHits = 0;

    const nextRound = cp.round + 1;
    const nextReq = `r${nextRound}`;
    if (nextRound > cp.maxRounds) {
      cp.maxRounds = nextRound + this.maxRounds - 1;
    }

    const platformLabel = cp.platform === 'aistudio' ? 'Google AI Studio' : 'Gemini';
    cp.finalSummary = null;
    cp.pauseReason = null;
    cp.routeMismatchPaused = false;
    cp.driftPaused = false;
    cp.platformBlockedPaused = false;
    cp.aiQuestion = null;
    cp.pendingApproval = null;
    cp.pendingNextRound = nextRound;
    cp.pendingNextRequestId = nextReq;

    if (cp.protocolBootstrapped === false) {
      if (!this.subagentContext && this.host.listMcpServers) {
        try {
          const mcpSnap = await this.host.listMcpServers(cp.binding.workspaceId);
          this.mcpCatalog.updateSnapshot(mcpSnap);
        } catch {
          // Non-fatal if MCP catalog unavailable
        }
      }
      const readOnlyMcpOnly = cp.mode === 'ask';
      const activeMcpTools = this.mcpCatalog.getActiveTools({ readOnlyOnly: readOnlyMcpOnly });
      const bootstrapPrompt = buildInitialTaskPrompt({
        session: cp.sessionId,
        request: nextReq,
        round: nextRound,
        projectName: cp.projectName,
        os: cp.os || 'windows',
        userTask: trimmed,
        enableSubagents: Boolean(this.orchestrator),
        mcpTools: activeMcpTools,
        readOnlyMcpOnly,
      });
      cp.pendingOutboundText = `（请结合上方已有对话历史继续处理以下请求）\n${bootstrapPrompt}`;
      cp.protocolBootstrapped = true;
    } else {
      cp.pendingOutboundText = [
        '[用户追问 · 请在当前会话上下文基础上继续]',
        trimmed,
        '',
        `[本轮标识] v=1 | session="${cp.sessionId}" | request="${nextReq}" | round=${nextRound}`,
        '请继续在回复末尾输出一个独立完整的 ```gcb 代码块（calls / ask / done）并严格回显本轮标识。',
      ].join('\n');
    }
    cp.state = 'SEND_RESULT';
    cp.phaseStartedAtMs = Date.now();
    cp.currentActivity = `已准备第 ${nextRound} 轮追问，等待发送到 ${platformLabel}`;
    this.pushMessage({
      id: `msg-u-${Date.now().toString(36)}`,
      role: 'user',
      round: nextRound,
      timestampMs: Date.now(),
      parts: [{ kind: 'text', text: trimmed }],
    });
    this.adapter.markTurnBaseline(snap);
    await this.persistAndEmit();

    const shouldSendNow =
      input.sendImmediately ??
      (cp.autoSend && (this.uiPanelConnected || Boolean(this.subagentContext)));
    if (shouldSendNow) {
      await this.confirmAndSendPending();
    } else {
      cp.pauseReason = `待人工确认发送第 ${nextRound} 轮追问至 ${platformLabel}`;
      await this.persistAndEmit();
    }

    return cp;
  }

  async resetSession(): Promise<void> {
    if (this.current && this.current.state !== 'COMPLETED' && this.current.state !== 'IDLE') {
      await this.stop();
    } else {
      this.clearAiTimer();
      await this.jobReactor.stopAll().catch(() => undefined);
    }
    this.current = null;
    this.awaitingInitialRouteUpgrade = false;
    this.pollCandidateSig = null;
    this.pauseRequested = false;
    this.pausedByRouteSwitch = false;
    this.activeToolBatch = false;
    this.activeSubagentWait = false;
    this.activeJobWait = false;
    this.stopRequested = false;
    this.needsHostRebind = false;
    this.consecutivePollErrors = 0;
    this.unsentDraftPollHits = 0;
    if (this.store.clearLatestPointer) {
      await this.store.clearLatestPointer().catch(() => undefined);
    } else {
      await this.store.clearAll().catch(() => undefined);
    }
    this.emit();
  }

  /**
   * Synchronizes the active Workbench checkpoint 1-to-1 with the currently viewed left-pane
   * `(platform, conversationKey)` by merging any split IndexedDB sessions and non-destructively
   * backfilling missing visible DOM turns.
   *
   * Strictly no-op during active runs or when switching away from a paused unfinished task
   * so cross-conversation isolation is never disturbed.
   */
  async syncConversationHistory(
    input: SyncConversationHistoryInput,
  ): Promise<TaskCheckpoint | null> {
    if (this.subagentContext) return this.current;

    const cur = this.current;
    if (cur && isActiveAgentState(cur.state)) {
      return cur;
    }

    const curPlatform: WebModelPlatform = cur?.platform ?? 'gemini';
    const isSameConv = Boolean(
      cur &&
        curPlatform === input.platform &&
        (input.conversationKey !== 'conv:new'
          ? cur.binding.conversationKey === input.conversationKey
          : cur.binding.conversationKey === 'conv:new' &&
            cur.binding.tabId === input.tabId &&
            cur.binding.documentId === input.documentId),
    );

    if (cur && cur.state === 'PAUSED') {
      if (!isSameConv && !input.allowSwitchFromPaused) {
        return cur;
      }
      if (isSameConv && cur.routeMismatchPaused) {
        return cur;
      }
    }

    if (!input.conversationKey || input.conversationKey === 'conv:new') {
      if (cur && isSameConv) {
        return cur;
      }
      if (cur) {
        this.current = null;
        this.needsHostRebind = false;
        this.emit();
      }
      return null;
    }

    const stored =
      (await this.store
        .loadCheckpointsForConversation?.(input.platform, input.conversationKey)
        .catch(() => [])) ?? [];

    const pool: TaskCheckpoint[] = [];
    let includedCur = false;
    for (const item of stored) {
      if (cur && isSameConv && item.sessionId === cur.sessionId) {
        pool.push(cur);
        includedCur = true;
      } else {
        pool.push(item);
      }
    }
    if (cur && isSameConv && !includedCur) {
      pool.push(cur);
    }

    const merged = mergeConversationCheckpoints(pool);
    const baseCp = merged?.checkpoint ?? null;
    const mergeChanged = Boolean(merged?.changed);
    const preserveRuntimeMeta = Boolean(baseCp && baseCp.state === 'PAUSED');

    const matchingTranscript =
      input.transcript && input.transcript.conversationKey === input.conversationKey
        ? input.transcript
        : null;

    const reconciled = reconcileCheckpointWithDomTranscript(baseCp, matchingTranscript, {
      platform: input.platform,
      tabId: input.tabId,
      workspaceId: input.workspaceId,
      projectName: input.projectName?.trim() || '当前项目',
      os: input.os || cur?.os || 'windows',
      mode: input.mode ?? cur?.mode ?? 'edit',
      autoSend: input.autoSend ?? cur?.autoSend ?? true,
      agentAllowedCommands: input.agentAllowedCommands ?? cur?.agentAllowedCommands,
      preserveRuntimeMeta,
    });

    const nextCp = reconciled.checkpoint;
    if (!nextCp) {
      if (cur && !isSameConv) {
        this.current = null;
        this.needsHostRebind = false;
        this.emit();
      }
      return null;
    }

    if (!preserveRuntimeMeta) {
      nextCp.binding.tabId = input.tabId;
      if (input.documentId) {
        nextCp.binding.documentId = input.documentId;
      }
      if (input.route) {
        nextCp.binding.route = input.route;
      }
      if (!nextCp.binding.workspaceId && input.workspaceId) {
        nextCp.binding.workspaceId = input.workspaceId;
        if (input.projectName?.trim()) {
          nextCp.projectName = input.projectName.trim();
        }
      }
    }

    const switchedConversation =
      !cur ||
      cur.sessionId !== nextCp.sessionId ||
      cur.binding.conversationKey !== nextCp.binding.conversationKey ||
      curPlatform !== (nextCp.platform ?? 'gemini');
    const bindingUpdated = Boolean(
      cur &&
        !switchedConversation &&
        (cur.binding.tabId !== nextCp.binding.tabId ||
          cur.binding.documentId !== nextCp.binding.documentId ||
          cur.binding.route !== nextCp.binding.route),
    );
    const contentChanged = mergeChanged || reconciled.changed;

    if (!switchedConversation && !bindingUpdated && !contentChanged) {
      return this.current;
    }

    if (switchedConversation) {
      this.needsHostRebind = true;
      this.pollCandidateSig = null;
      this.unsentDraftPollHits = 0;
    }

    this.current = nextCp;
    if (contentChanged || switchedConversation) {
      await this.store.saveCheckpoint(nextCp).catch(() => undefined);
    }
    this.emit();
    return this.current;
  }

  async confirmAndSendPending(options?: {
    allowDocumentRebind?: boolean;
    tabId?: number;
  }): Promise<void> {
    const cp = this.current;
    const outboundText = cp?.pendingOutboundText;
    if (!cp || !outboundText) {
      return;
    }

    if (typeof options?.tabId === 'number') {
      cp.binding.tabId = options.tabId;
    }

    if (cp.state === 'PAUSED' || options?.allowDocumentRebind) {
      this.loopGuard.acknowledgeUserContinue();
      this.failureTracker.reset();
    }

    if (!(await this.ensureHostSessionBound(cp))) {
      return;
    }

    const targetRound = cp.pendingNextRound ?? cp.round;
    const targetRequestId = cp.pendingNextRequestId ?? cp.requestId;
    const preSnap = await this.adapter.snapshot().catch(() => null);
    if (preSnap && options?.allowDocumentRebind) {
      if (
        cp.binding.conversationKey === 'conv:new' &&
        preSnap.documentId === cp.binding.documentId &&
        preSnap.conversationKey !== 'conv:new'
      ) {
        cp.binding.conversationKey = preSnap.conversationKey;
        cp.binding.route = preSnap.route;
        this.awaitingInitialRouteUpgrade = false;
        this.appendLog('info', `新会话路由已锁定为 ${preSnap.conversationKey}`);
      }
      if (
        preSnap.conversationKey === cp.binding.conversationKey &&
        preSnap.conversationKey !== 'conv:new' &&
        preSnap.documentId !== cp.binding.documentId
      ) {
        cp.binding.documentId = preSnap.documentId;
        cp.binding.route = preSnap.route;
        this.appendLog('info', '检测到原会话页面已刷新，已确认重新绑定当前文档');
      }
    }

    // If the user already clicked the native Send button on the web page manually,
    // promote straight to WAIT_AI without duplicating the prompt!
    if (
      preSnap &&
      preSnap.documentId === cp.binding.documentId &&
      (cp.binding.conversationKey === 'conv:new' ||
        preSnap.conversationKey === cp.binding.conversationKey) &&
      preSnap.draft.length === 0 &&
      matchesGcbOutboundIdentity(preSnap.lastUserText, {
        sessionId: cp.sessionId,
        requestId: targetRequestId,
        round: targetRound,
      })
    ) {
      const platformLabel = cp.platform === 'aistudio' ? 'Google AI Studio' : 'Gemini';
      if (cp.binding.conversationKey === 'conv:new' && preSnap.conversationKey !== 'conv:new') {
        cp.binding.conversationKey = preSnap.conversationKey;
        this.awaitingInitialRouteUpgrade = false;
      }
      cp.binding.route = preSnap.route;
      this.pauseRequested = false;
      this.pausedByRouteSwitch = false;
      this.consecutivePollErrors = 0;
      this.unsentDraftPollHits = 0;
      this.pollCandidateSig = null;
      cp.round = targetRound;
      cp.requestId = targetRequestId;
      cp.pendingOutboundText = null;
      cp.pendingNextRequestId = null;
      cp.pendingNextRound = null;
      cp.pauseReason = null;
      cp.routeMismatchPaused = false;
      cp.driftPaused = false;
      cp.platformBlockedPaused = false;
      cp.aiQuestion = null;
      this.clearStreamingPreview(cp);
      if (this.isStaleHistoricalSnapshot(preSnap, cp)) {
        cp.waitBaselineCount = preSnap.assistantTurnCount;
        cp.waitBaselineKey = preSnap.assistantMessageKey;
      }
      cp.state = 'WAIT_AI';
      cp.phaseStartedAtMs = Date.now();
      cp.currentActivity = `检测到第 ${cp.round} 轮消息已在网页端发出，正在等待 ${platformLabel} 回复...`;
      this.appendLog(
        'protocol',
        `检测到第 ${cp.round} 轮消息 (${cp.requestId}) 已在网页端发出，跳过重复发送并继续监听`,
      );
      await this.persistAndEmit();
      if (this.isNewCompletedSnapshot(preSnap, cp)) {
        cp.lastProcessedTurnSignature = this.computeTurnSignature(preSnap);
        await this.processCompletedTurn(
          preSnap.text,
          preSnap.assistantMessageKey,
          preSnap.gcbCodeBlocks,
          preSnap.displayProse,
        );
        return;
      }
      this.armAiTimeout();
      return;
    }

    this.pauseRequested = false;
    const wasNewConversation = cp.binding.conversationKey === 'conv:new';
    if (wasNewConversation) {
      this.awaitingInitialRouteUpgrade = true;
    }

    const receipt = await this.adapter.send(outboundText, {
      documentId: cp.binding.documentId,
      conversationKey: cp.binding.conversationKey,
    });

    if (!receipt.ok) {
      this.awaitingInitialRouteUpgrade = false;
      await this.transitionToPaused(
        `发送失败 (${receipt.error?.code ?? 'SEND_ERROR'})：${receipt.error?.message ?? '请检查输入框草稿或页面状态'}`,
      );
      return;
    }

    cp.waitBaselineCount = receipt.assistantBaselineCount;
    cp.waitBaselineKey = receipt.assistantBaselineKey;
    this.pollCandidateSig = null;
    this.unsentDraftPollHits = 0;

    const postSendSnap = await this.adapter.snapshot();
    if (wasNewConversation && postSendSnap.conversationKey !== 'conv:new') {
      cp.binding.conversationKey = postSendSnap.conversationKey;
      cp.binding.route = postSendSnap.route;
      this.awaitingInitialRouteUpgrade = false;
    } else if (postSendSnap.conversationKey === cp.binding.conversationKey) {
      cp.binding.route = postSendSnap.route;
    }

    const platformLabel = cp.platform === 'aistudio' ? 'Google AI Studio' : 'Gemini';
    this.pausedByRouteSwitch = false;
    this.consecutivePollErrors = 0;
    cp.round = targetRound;
    cp.requestId = targetRequestId;
    cp.pendingOutboundText = null;
    cp.pendingNextRequestId = null;
    cp.pendingNextRound = null;
    cp.pauseReason = null;
    cp.routeMismatchPaused = false;
    cp.driftPaused = false;
    cp.platformBlockedPaused = false;
    cp.aiQuestion = null;
    this.clearStreamingPreview(cp);
    cp.state = 'WAIT_AI';
    cp.phaseStartedAtMs = Date.now();
    cp.currentActivity = `已提交第 ${cp.round} 轮上下文，正在等待 ${platformLabel} 回复...`;
    this.appendLog('protocol', `已提交第 ${cp.round} 轮消息 (${cp.requestId})，等待 ${platformLabel} 回复`);
    await this.persistAndEmit();
    this.armAiTimeout();
  }

  async sendProtocolReminder(): Promise<void> {
    if (!this.current) return;
    this.driftBudget.noteExplicitUserAction();
    const cp = this.current;
    const nextRound = cp.round + 1;
    const nextReq = `r${nextRound}`;
    cp.pendingOutboundText = buildProtocolReminderPrompt({
      session: cp.sessionId,
      request: nextReq,
      round: nextRound,
      projectName: cp.projectName,
      os: cp.os,
    });
    cp.pendingNextRound = nextRound;
    cp.pendingNextRequestId = nextReq;
    cp.driftPaused = false;
    cp.platformBlockedPaused = false;
    cp.state = 'SEND_RESULT';
    cp.phaseStartedAtMs = Date.now();
    cp.currentActivity = '已生成协议格式提醒消息，等待确认发送';
    cp.pauseReason = '已生成协议格式提醒，请确认发送';
    await this.persistAndEmit();
    if (cp.autoSend && (this.uiPanelConnected || Boolean(this.subagentContext))) {
      await this.confirmAndSendPending();
    }
  }

  async decideApproval(decision: 'allow_once' | 'reject'): Promise<void> {
    if (this.approvalResolver) {
      const resolve = this.approvalResolver;
      this.approvalResolver = null;
      resolve(decision);
      this.syncSubagentSnapshot();
      return;
    }
    if (this.orchestrator?.decideQueuedSubagentApproval(decision)) {
      this.syncSubagentSnapshot();
    }
  }

  async pause(reason = '用户已暂停任务'): Promise<void> {
    this.pauseRequested = true;
    this.pausedByRouteSwitch = false;
    this.clearAiTimer();
    if (this.current) {
      this.current.routeMismatchPaused = false;
    }
    if (this.current && this.current.state === 'WAIT_AI') {
      await this.transitionToPaused(reason);
    } else if (this.current) {
      this.current.pauseReason = reason;
      await this.persistAndEmit();
    }
  }

  async resume(options?: { deferImmediateTurnCheck?: boolean; tabId?: number }): Promise<void> {
    if (!this.current) return;
    const cp = this.current;
    this.driftBudget.noteExplicitUserAction();
    this.loopGuard.acknowledgeUserContinue();
    this.failureTracker.reset();
    const snap = await this.adapter.snapshot();

    if (
      cp.binding.conversationKey === 'conv:new' &&
      snap.documentId === cp.binding.documentId &&
      snap.conversationKey !== 'conv:new'
    ) {
      cp.binding.conversationKey = snap.conversationKey;
      cp.binding.route = snap.route;
      this.awaitingInitialRouteUpgrade = false;
      this.appendLog('info', `新会话路由已锁定为 ${snap.conversationKey}`);
    }

    if (snap.conversationKey !== cp.binding.conversationKey) {
      this.pauseRequested = true;
      this.pausedByRouteSwitch = true;
      cp.routeMismatchPaused = true;
      const matchedSub = (cp.subagents ?? []).find(
        (s) => s.conversationKey === snap.conversationKey,
      );
      await this.transitionToPaused(
        matchedSub
          ? `当前页面会话 (${snap.conversationKey}) 是子代理 @${matchedSub.subagentId} 的后台会话，与主任务绑定会话 (${cp.binding.conversationKey}) 不一致，请切回原会话或重新开始`
          : `当前页面会话 (${snap.conversationKey}) 与绑定会话 (${cp.binding.conversationKey}) 不一致，请切回原会话或重新开始`,
      );
      return;
    }

    if (snap.documentId !== cp.binding.documentId) {
      if (snap.conversationKey === 'conv:new') {
        await this.transitionToPaused(
          '当前新会话页面已刷新，无法自动续接，请重新发起任务或切回原会话',
        );
        return;
      }
      cp.binding.documentId = snap.documentId;
      this.appendLog('info', '检测到原会话页面已刷新，已确认重新绑定当前文档');
    }

    if (typeof options?.tabId === 'number') {
      cp.binding.tabId = options.tabId;
    }
    cp.binding.route = snap.route;
    if (!(await this.ensureHostSessionBound(cp))) {
      return;
    }
    this.pauseRequested = false;
    this.pausedByRouteSwitch = false;
    this.consecutivePollErrors = 0;
    this.unsentDraftPollHits = 0;
    cp.routeMismatchPaused = false;
    cp.driftPaused = false;
    cp.platformBlockedPaused = false;

    if (this.approvalResolver || cp.pendingApproval) {
      cp.state = 'APPROVAL';
      cp.phaseStartedAtMs = Date.now();
      cp.pauseReason = null;
      cp.currentActivity = cp.pendingApproval
        ? `等待你审批：${cp.pendingApproval.preview.summary}`
        : '等待你审批当前操作...';
      await this.persistAndEmit();
      return;
    }

    if (cp.pendingOutboundText) {
      cp.state = 'SEND_RESULT';
      cp.phaseStartedAtMs = Date.now();
      cp.pauseReason = null;
      await this.persistAndEmit();
      if (cp.autoSend && (this.uiPanelConnected || Boolean(this.subagentContext))) {
        await this.confirmAndSendPending();
      }
      return;
    }

    if (this.activeSubagentWait) {
      cp.state = 'WAIT_SUBAGENTS';
      cp.phaseStartedAtMs = Date.now();
      cp.pauseReason = null;
      cp.currentActivity = '已切回原会话，继续等待后台子代理汇聚结论...';
      await this.persistAndEmit();
      return;
    }

    if (this.activeJobWait) {
      cp.state = 'WAIT_JOBS';
      cp.phaseStartedAtMs = Date.now();
      cp.pauseReason = null;
      cp.currentActivity = '已切回原会话，继续等待后台异步命令完成...';
      await this.persistAndEmit();
      return;
    }

    if (this.activeToolBatch) {
      cp.state = 'EXECUTE';
      cp.phaseStartedAtMs = Date.now();
      cp.pauseReason = null;
      cp.currentActivity = '已切回原会话，继续执行本地工具...';
      await this.persistAndEmit();
      return;
    }

    // Recover when a prior unconfirmed send left this exact round's GCB message unsent inside the composer.
    if (
      !snap.generating &&
      isUnsentGcbDraftForRound(snap.draft, {
        sessionId: cp.sessionId,
        requestId: cp.requestId,
        round: cp.round,
      })
    ) {
      cp.pendingOutboundText = snap.draft;
      cp.pendingNextRound = cp.round;
      cp.pendingNextRequestId = cp.requestId;
      cp.state = 'SEND_RESULT';
      cp.phaseStartedAtMs = Date.now();
      cp.pauseReason = null;
      this.clearStreamingPreview(cp);
      cp.currentActivity = `检测到第 ${cp.round} 轮消息仍滞留在输入框未发送，准备补发...`;
      this.appendLog(
        'protocol',
        `恢复检测：第 ${cp.round} 轮消息 (${cp.requestId}) 仍滞留在输入框未发送，准备补发`,
      );
      await this.persistAndEmit();
      if (cp.autoSend && (this.uiPanelConnected || Boolean(this.subagentContext))) {
        await this.confirmAndSendPending();
      } else {
        const platformLabel = cp.platform === 'aistudio' ? 'Google AI Studio' : 'Gemini';
        cp.pauseReason = `检测到第 ${cp.round} 轮消息仍滞留在输入框未发送，待你确认补发至 ${platformLabel}`;
        await this.persistAndEmit();
      }
      return;
    }

    if (this.isStaleHistoricalSnapshot(snap, cp)) {
      cp.waitBaselineCount = snap.assistantTurnCount;
      cp.waitBaselineKey = snap.assistantMessageKey;
    }
    this.clearStreamingPreview(cp);
    cp.state = 'WAIT_AI';
    cp.phaseStartedAtMs = Date.now();
    cp.currentActivity = `继续监听第 ${cp.round} 轮回复...`;
    cp.pauseReason = null;
    this.pollCandidateSig = null;
    await this.persistAndEmit();

    // If the model already finished replying before resume, process immediately.
    // After a cross-conversation SPA navigation, defer plain-text checks to the stability poll
    // so momentary stale DOM from the previous conversation can never be consumed as this turn's reply!
    const allowImmediate =
      !options?.deferImmediateTurnCheck || this.hasMatchingGcbEnvelope(snap, cp);
    if (allowImmediate && this.isNewCompletedSnapshot(snap, cp)) {
      cp.lastProcessedTurnSignature = this.computeTurnSignature(snap);
      await this.processCompletedTurn(
        snap.text,
        snap.assistantMessageKey,
        snap.gcbCodeBlocks,
        snap.displayProse,
      );
      return;
    }

    this.armAiTimeout();
  }

  async stop(): Promise<void> {
    this.stopRequested = true;
    this.pauseRequested = true;
    this.clearAiTimer();

    if (this.approvalResolver) {
      const resolve = this.approvalResolver;
      this.approvalResolver = null;
      resolve('reject');
    }

    await this.adapter.stopGeneration().catch(() => undefined);
    await this.jobReactor.stopAll().catch(() => undefined);

    if (!this.subagentContext && this.orchestrator) {
      await this.orchestrator.stopAll().catch(() => undefined);
    }

    if (this.current) {
      this.current.state = 'STOPPING';
      await this.persistAndEmit();

      if (this.current.activeJobId) {
        await this.host
          .stopJob({
            sessionId: this.current.sessionId,
            workspaceId: this.current.binding.workspaceId,
            jobId: this.current.activeJobId,
          })
          .catch(() => undefined);
        this.current.activeJobId = null;
      }

      await this.host.closeSession(this.current.sessionId).catch(() => undefined);
      this.current.pendingApproval = null;
      this.current.pendingOutboundText = null;
      this.current.state = 'PAUSED';
      this.current.pauseReason = '任务已停止，子代理、本地子进程与临时授权已回收';
      this.appendLog('info', '停止任务，已清理会话授权、子代理与运行中进程');
      await this.persistAndEmit();
    }
  }

  async setPreferences(patch: { mode?: PermissionMode; autoSend?: boolean }): Promise<void> {
    if (!this.current) return;
    if (patch.mode) {
      this.current.mode = patch.mode;
    }
    if (typeof patch.autoSend === 'boolean') {
      this.current.autoSend = patch.autoSend;
    }
    await this.persistAndEmit();
  }

  async enqueueSteering(instruction: string): Promise<void> {
    const trimmed = instruction.trim();
    if (!this.current || !trimmed) return;
    this.driftBudget.noteExplicitUserAction();
    this.loopGuard.acknowledgeUserContinue();

    // Support `@subagent-id <message>` direct addressing (Pi Agent / codex-rs style)!
    const directSubMatch = trimmed.match(/^@([a-zA-Z0-9_-]+)\s+([\s\S]+)$/);
    if (directSubMatch && this.orchestrator) {
      const targetId = directSubMatch[1]!;
      const msg = directSubMatch[2]!.trim();
      const exists = this.orchestrator.getSubagents().some((s) => s.subagentId === targetId);
      if (exists) {
        await this.orchestrator.steerSubagent(targetId, msg);
        this.appendLog('info', `已向子代理 ${targetId} 发送定向纠偏：${msg.slice(0, 60)}`);
        await this.persistAndEmit();
        return;
      }
    }

    if (!this.current.steeringQueue) {
      this.current.steeringQueue = [];
    }
    this.current.steeringQueue.push(trimmed);
    this.pushMessage({
      id: `msg-steer-${Date.now().toString(36)}`,
      role: 'user',
      round: this.current.round,
      timestampMs: Date.now(),
      parts: [{ kind: 'steering', text: trimmed }],
    });
    this.appendLog('info', `已加入运行中纠偏指令：${trimmed.slice(0, 80)}`);
    this.orchestrator?.notifyUserActivity();
    this.jobReactor.notifyExternalActivity();
    await this.persistAndEmit();
  }

  buildCompactionHandoff(): string {
    const cp = this.current;
    if (!cp) return '';
    const filesLine = cp.modifiedFiles.length > 0 ? cp.modifiedFiles.join(', ') : '无';
    const subLines = (cp.subagents ?? [])
      .map(
        (s) =>
          `- [${s.role}] ${s.subagentId} (${s.status}): ${(s.summary ?? s.currentActivity).slice(0, 140)}`,
      )
      .join('\n');
    const recentLogs = cp.logs
      .slice(-8)
      .map((l) => `- [R${l.round}] ${l.summary}`)
      .join('\n');
    return [
      `# 会话交接摘要（项目：${cp.projectName} · 原会话 ${cp.sessionId}）`,
      `- 已完成轮次：${cp.round}/${cp.maxRounds}`,
      `- 已修改文件：${filesLine}`,
      `- Host 权威测试状态：${cp.testStatus}`,
      cp.pauseReason ? `- 当前状态/卡点：${cp.pauseReason}` : '',
      subLines ? `## 子代理产出摘要\n${subLines}` : '',
      '## 最近关键进展',
      recentLogs || '- 无',
      '\n请基于上述上下文在新会话中继续推进未完成目标。',
    ]
      .filter(Boolean)
      .join('\n');
  }

  private async onHostDisconnected(reason: string): Promise<void> {
    this.clearAiTimer();
    this.needsHostRebind = true;
    if (!this.current) return;
    if (this.current.state === 'COMPLETED' || this.current.state === 'IDLE') return;

    let hadInFlight = false;
    for (const op of this.current.operations) {
      if (op.status === 'IN_FLIGHT') {
        op.status = 'UNKNOWN';
        hadInFlight = true;
      }
    }
    this.current.pendingApproval = null;
    await this.transitionToPaused(
      hadInFlight
        ? `本地 Host 连接断开 (${reason})：执行中操作已标记为 UNKNOWN，禁止自动重试`
        : `本地 Host 连接断开 (${reason})，已暂停任务`,
    );
  }

  private async onAdapterEvent(event: AdapterEvent): Promise<void> {
    if (!this.current) return;
    const cp = this.current;

    if (event.type === 'route_changed') {
      if (await this.tryLockInitialRouteUpgrade(event.snapshot)) {
        return;
      }

      if (cp.state === 'COMPLETED' || cp.state === 'IDLE' || cp.state === 'STOPPING') {
        return;
      }

      if (event.currentKey === cp.binding.conversationKey) {
        if (
          cp.state === 'PAUSED' &&
          (this.pausedByRouteSwitch || cp.routeMismatchPaused) &&
          event.snapshot.documentId === cp.binding.documentId
        ) {
          await this.resume({ deferImmediateTurnCheck: true });
        }
        return;
      }

      if (cp.state === 'PAUSED' && !this.pausedByRouteSwitch && !cp.routeMismatchPaused) {
        return;
      }

      this.pauseRequested = true;
      this.pausedByRouteSwitch = true;
      cp.routeMismatchPaused = true;
      const matchedSub = (cp.subagents ?? []).find(
        (s) => s.conversationKey === event.currentKey,
      );
      const reason = matchedSub
        ? `检测到会话切换 (${cp.binding.conversationKey} → ${event.currentKey})：当前页为子代理 @${matchedSub.subagentId} 的后台会话，主任务结果已隔离，绝不注入当前会话（建议在右侧「并行与后台」查看子代理轨迹）`
        : this.activeSubagentWait
          ? `检测到会话切换 (${cp.binding.conversationKey} → ${event.currentKey})：后台子代理仍在隔离标签页运行，旧任务结果已隔离，绝不注入新会话`
          : `检测到会话切换 (${cp.binding.conversationKey} → ${event.currentKey})，旧任务结果已隔离，绝不注入新会话`;
      await this.transitionToPaused(reason);
      return;
    }

    if (event.type === 'platform_blocked') {
      cp.platformBlockedPaused = true;
      this.subagentContext?.onPlatformBlocked?.();
      await this.transitionToPaused(`平台限制 [PLATFORM_BLOCKED]：${event.reason}`);
      return;
    }

    if (event.type === 'native_confirmation_pending') {
      await this.tryLockInitialRouteUpgrade(event.snapshot);
      if (
        event.snapshot.documentId === cp.binding.documentId &&
        event.snapshot.conversationKey === cp.binding.conversationKey
      ) {
        cp.nativeConfirmationPending = event.summary;
        cp.currentActivity = `等待你在 Gemini 网页端确认云端连接器操作：${event.summary}`;
        await this.persistAndEmit();
      }
      return;
    }

    if (event.type === 'snapshot') {
      await this.tryLockInitialRouteUpgrade(event.snapshot);
      if (
        cp.nativeConfirmationPending &&
        !event.snapshot.nativeConfirmationPending &&
        event.snapshot.documentId === cp.binding.documentId &&
        event.snapshot.conversationKey === cp.binding.conversationKey
      ) {
        cp.nativeConfirmationPending = null;
        this.emit();
      }
      return;
    }

    if (event.type === 'turn_streaming') {
      if (cp.state !== 'WAIT_AI') return;
      await this.tryLockInitialRouteUpgrade(event.snapshot);
      if (
        event.snapshot.documentId !== cp.binding.documentId ||
        event.snapshot.conversationKey !== cp.binding.conversationKey
      ) {
        return;
      }
      if (this.isStaleHistoricalSnapshot(event.snapshot, cp)) {
        return;
      }
      const baseCount = cp.waitBaselineCount ?? 0;
      const baseKey = cp.waitBaselineKey ?? null;
      const hasNew =
        this.hasMatchingGcbEnvelope(event.snapshot, cp) ||
        event.snapshot.assistantTurnCount > baseCount ||
        (event.snapshot.assistantMessageKey !== null &&
          event.snapshot.assistantMessageKey !== baseKey &&
          event.snapshot.assistantTurnCount >= Math.max(1, baseCount));
      if (!hasNew) {
        return;
      }
      const filtered = filterStreamingGcbFence(event.snapshot.displayProse ?? event.snapshot.text);
      const rawFrag = event.snapshot.streamingGcbRaw || filtered.rawGcbFragment || '';
      cp.streamingText = filtered.visibleProse || null;
      cp.streamingInFence = Boolean(event.snapshot.streamingGcbBlock || filtered.inGcbFence);
      cp.streamingPreview = rawFrag ? (extractStreamingGcbPreview(rawFrag) ?? null) : null;
      this.emit();
      return;
    }

    if (event.type === 'turn_completed') {
      if (cp.state !== 'WAIT_AI') return;
      await this.tryLockInitialRouteUpgrade(event.snapshot);
      if (
        event.snapshot.documentId !== cp.binding.documentId ||
        event.snapshot.conversationKey !== cp.binding.conversationKey
      ) {
        return;
      }

      const sig = this.computeTurnSignature(event.snapshot);
      if (sig === cp.lastProcessedTurnSignature || this.isStaleHistoricalSnapshot(event.snapshot, cp)) {
        if (this.clearStreamingPreview(cp)) {
          this.emit();
        }
        return;
      }
      cp.lastProcessedTurnSignature = sig;

      this.clearAiTimer();
      await this.processCompletedTurn(
        event.snapshot.text,
        event.snapshot.assistantMessageKey,
        event.snapshot.gcbCodeBlocks,
        event.snapshot.displayProse,
      );
    }
  }

  private async processCompletedTurn(
    assistantText: string,
    assistantMessageKey: string | null,
    gcbCodeBlocks: string[],
    displayProse?: string,
  ): Promise<void> {
    if (!this.current) return;
    const cp = this.current;
    cp.state = 'PARSE';
    cp.phaseStartedAtMs = Date.now();
    cp.streamingText = null;
    cp.streamingInFence = false;
    cp.streamingPreview = null;
    cp.nativeConfirmationPending = null;
    cp.currentActivity = '已收到模型完整回复，正在解析工具调用指令...';
    await this.persistAndEmit();

    const expectedIdentity = {
      session: cp.sessionId,
      request: cp.requestId,
      round: cp.round,
    };

    const parsed = parseGcbMessage(assistantText, expectedIdentity, gcbCodeBlocks);
    const baseProseSource = displayProse !== undefined ? displayProse : assistantText;
    let cleanProse = stripRenderedGcbBlocks(baseProseSource, gcbCodeBlocks);

    let env: ParsedAiEnvelope | null = parsed.kind === 'envelope' ? parsed.envelope : null;

    // V5 Phase 2: Four-Class Protocol Drift Detection & 1-Retry Failure-Chain Self-Healing
    if (!env) {
      const extraMcpTools = new Set<string>();
      for (const t of this.mcpCatalog.getActiveTools()) {
        extraMcpTools.add(t.qualifiedName);
        extraMcpTools.add(t.rawName);
      }
      const driftDiag = diagnoseProtocolDrift(
        assistantText,
        expectedIdentity,
        extraMcpTools,
        gcbCodeBlocks,
      );

      if (driftDiag.kind === 'normalized_envelope') {
        // Type A: Wrong fence tag (e.g. ```json or ```) or zero-side-effect bare done/ask with exact triple match -> zero-round lossless execution!
        env = driftDiag.envelope;
        cleanProse = stripRenderedGcbBlocks(baseProseSource, [
          ...gcbCodeBlocks,
          driftDiag.rawJson,
        ]);
        this.appendLog(
          'protocol',
          `fence_tag_normalized：自动归一化围栏标签 (${driftDiag.originalFenceTag} -> gcb)，零轮次无损执行`,
        );
      } else if (driftDiag.kind === 'recoverable_drift') {
        // Always preserve visible assistant prose (e.g. a full codebase analysis report!) before auto-recovering or pausing
        const preservedProse = stripRenderedGcbBlocks(
          baseProseSource,
          driftDiag.rawJson ? [...gcbCodeBlocks, driftDiag.rawJson] : gcbCodeBlocks,
        );
        if (preservedProse) {
          this.pushMessage({
            id: `msg-drift-r${cp.round}-${Date.now().toString(36)}`,
            role: 'assistant',
            round: cp.round,
            timestampMs: Date.now(),
            parts: [{ kind: 'text', text: preservedProse }],
            isDriftRecoveryProse: true,
          });
        }
        const latestSnap = await this.adapter.snapshot().catch(() => null);
        const hasComposerDraft = Boolean(latestSnap && latestSnap.draft.trim().length > 0);
        const uiAvailable = this.uiPanelConnected || Boolean(this.subagentContext);
        const nextRound = cp.round + 1;
        const nextReq = `r${nextRound}`;
        const recoveryPrompt = driftDiag.buildRecoveryPrompt({
          session: cp.sessionId,
          request: nextReq,
          round: nextRound,
        });

        if (
          this.driftBudget.canAutoRecover({
            autoSend: cp.autoSend,
            hasComposerDraft,
            uiAvailable,
          }) &&
          this.driftBudget.consume()
        ) {
          this.appendLog(
            'protocol',
            `[协议漂移自动自愈 1/1 · ${driftDiag.driftType}] ${driftDiag.reason}`,
            assistantText.slice(0, 500),
          );
          cp.pendingOutboundText = recoveryPrompt;
          cp.pendingNextRound = nextRound;
          cp.pendingNextRequestId = nextReq;
          cp.driftPaused = false;
          cp.state = 'SEND_RESULT';
          cp.phaseStartedAtMs = Date.now();
          cp.currentActivity = `检测到协议格式漂移 (${driftDiag.driftType})，正在自动补发 1 次协议校准指令...`;
          await this.persistAndEmit();
          await this.confirmAndSendPending();
          return;
        }

        if (!cp.autoSend && this.driftBudget.getRemaining() > 0) {
          this.appendLog(
            'protocol',
            `检测到协议格式漂移 (${driftDiag.driftType})：${driftDiag.reason}（已生成校准提醒，待确认发送）`,
          );
          cp.pendingOutboundText = recoveryPrompt;
          cp.pendingNextRound = nextRound;
          cp.pendingNextRequestId = nextReq;
          cp.driftPaused = true;
          cp.state = 'SEND_RESULT';
          cp.phaseStartedAtMs = Date.now();
          cp.currentActivity = `${driftDiag.reason}，待你确认发送协议校准指令`;
          cp.pauseReason = `${driftDiag.reason}（已生成协议校准提醒，待你确认发送）`;
          await this.persistAndEmit();
          return;
        }

        cp.driftPaused = true;
        const breakerMsg = hasComposerDraft
          ? `协议格式漂移 (${driftDiag.driftType})：${driftDiag.reason}（输入框存在未发送草稿，已停止自动补发）`
          : `连续协议漂移熔断 [${driftDiag.driftType}]：${driftDiag.reason}（自动自愈限额 1/1 已耗尽，可一键发送完整协议重置或切换至 AI Studio 续跑）`;
        this.appendLog('error', breakerMsg, assistantText.slice(0, 600));
        await this.transitionToPaused(breakerMsg);
        return;
      }
    }

    if (!env && parsed.kind === 'plain_text') {
      if (cleanProse) {
        this.pushMessage({
          id: `msg-a-${Date.now().toString(36)}`,
          role: 'assistant',
          round: cp.round,
          timestampMs: Date.now(),
          parts: [{ kind: 'text', text: cleanProse }],
        });
      }
      if (this.jobReactor.hasRunningJobs() && !this.stopRequested && !this.pauseRequested) {
        cp.state = 'WAIT_JOBS';
        cp.phaseStartedAtMs = Date.now();
        cp.currentActivity = '后台异步命令仍在运行，等待退出后自动唤醒主代理...';
        this.appendLog('info', '进入 WAIT_JOBS 零轮询挂起态，等待后台作业退出自动唤醒');
        await this.persistAndEmit();

        this.activeJobWait = true;
        try {
          await this.jobReactor.waitForJobOrActivity();
        } finally {
          this.activeJobWait = false;
        }
        if (this.stopRequested || this.current !== cp) return;

        const nextRound = cp.round + 1;
        const nextReq = `r${nextRound}`;
        const mailBlock = this.mailboxQueue.splice(0).join('\n\n');
        const steerBlock =
          cp.steeringQueue && cp.steeringQueue.length > 0
            ? `[用户在执行中补充的新指令，请优先遵循]\n${cp.steeringQueue.splice(0).map((s) => `- ${s}`).join('\n')}\n\n`
            : '';
        cp.pendingNextRound = nextRound;
        cp.pendingNextRequestId = nextReq;
        cp.pendingOutboundText = [
          steerBlock,
          mailBlock ? `[后台异步作业/子代理完成事件通知]\n${mailBlock}` : '[后台等待已唤醒]',
          '',
          `请基于上述最新完成结果继续输出 GCB/1 的 \`\`\`gcb 代码块，回显标识：v=1, session="${cp.sessionId}", request="${nextReq}", round=${nextRound}`,
        ]
          .filter(Boolean)
          .join('\n');
        cp.state = 'SEND_RESULT';
        cp.phaseStartedAtMs = Date.now();
        cp.currentActivity = '后台作业已完成并自动唤醒，准备发送至模型';
        await this.persistAndEmit();
        if (cp.autoSend && (this.uiPanelConnected || Boolean(this.subagentContext))) {
          await this.confirmAndSendPending();
        }
        return;
      }
      const refusalDetected = isLikelyModelRefusal(cleanProse);
      if (this.subagentContext) {
        if (refusalDetected) {
          const excerpt = cleanProse.slice(0, 180);
          cp.finalSummary = `[子代理触发模型拒答/能力限制] 模型回复：「${excerpt}」。请主代理改用 list_files / search / read_files 在当前主会话中直接完成该子任务，切勿重复派发相同子代理。`;
          this.subagentContext.onPlatformBlocked?.();
          this.appendLog('error', `子代理触发模型拒答/能力限制：${excerpt}`);
          await this.transitionToFailed(`模型返回拒答/能力限制：${excerpt}`);
          return;
        }
        if (cleanProse) {
          cp.finalSummary = cleanProse.slice(0, 4000);
        }
        this.appendLog('info', '子代理返回普通文本回复（无 GCB 工具块），已暂停');
        await this.transitionToPaused(
          cleanProse
            ? `模型返回普通文本回复（未输出 gcb 代码块）：${cleanProse.slice(0, 120)}`
            : 'Gemini 返回普通文本回复（未请求工具），任务已暂停',
        );
        return;
      }
      if (refusalDetected) {
        cp.driftPaused = true;
        const excerpt = cleanProse.slice(0, 120);
        this.appendLog('error', `模型返回拒答/能力限制：${excerpt}`);
        await this.transitionToPaused(
          `模型返回拒答/能力限制（「${excerpt}」），可点击「一键发送完整协议重置」重申由本地扩展执行 JSON 工具块，或切换至备用通道续跑`,
        );
        return;
      }
      this.appendLog('info', 'Gemini 返回普通文本回复（无 GCB 工具块），已暂停');
      await this.transitionToPaused('Gemini 返回普通文本回复（未请求工具），任务已暂停');
      return;
    }

    if (!env && parsed.kind === 'error') {
      if (cleanProse) {
        this.pushMessage({
          id: `msg-err-r${cp.round}-${Date.now().toString(36)}`,
          role: 'assistant',
          round: cp.round,
          timestampMs: Date.now(),
          parts: [{ kind: 'text', text: cleanProse }],
          isDriftRecoveryProse: true,
        });
      }
      cp.driftPaused = true;
      this.appendLog(
        'error',
        `协议校验未通过 [${parsed.error.code}]：${parsed.error.message}`,
        assistantText.slice(0, 600),
      );
      await this.transitionToPaused(
        `协议校验未通过 [${parsed.error.code}]：${parsed.error.message}`,
      );
      return;
    }

    if (!env) return;

    if (env.type === 'ask') {
      if (cleanProse && cleanProse.trim() !== env.question.trim()) {
        this.pushMessage({
          id: `msg-ask-r${cp.round}-${Date.now().toString(36)}`,
          role: 'assistant',
          round: cp.round,
          timestampMs: Date.now(),
          parts: [{ kind: 'text', text: cleanProse }],
        });
      }
      if (this.subagentContext) {
        cp.aiQuestion = env.question;
        cp.finalSummary = `[需要主代理补充决策] ${env.question}`;
        await this.transitionToPaused(`子代理请求决策：${env.question}`);
        return;
      }
      cp.aiQuestion = env.question;
      this.appendLog('info', `AI 请求用户确认：${env.question}`);
      await this.transitionToPaused(`AI 需要你的确认：${env.question}`);
      return;
    }

    if (env.type === 'done') {
      try {
        const exported = await this.host.exportLogs(cp.sessionId);
        if (exported.session) {
          for (const f of exported.session.modifiedFiles) {
            if (!cp.modifiedFiles.includes(f)) {
              cp.modifiedFiles.push(f);
            }
          }
          const exportedTest = this.normalizeTestStatus(exported.session.lastTestStatus);
          if (exportedTest !== 'unknown' && exportedTest !== 'not_run') {
            cp.testStatus = exportedTest;
          }
        }
      } catch {
        // Keep tracked local status if export unavailable
      }

      const gate = this.loopGuard.evaluateDoneGate(
        cp.modifiedFiles.length,
        cp.testStatus,
        this.enforceVerificationBeforeDone,
      );
      if (!gate.allowDone && gate.rejectionFeedback) {
        this.appendLog('info', gate.rejectionFeedback);
        await this.stageNextRoundResults(
          [
            {
              id: 'verification-gate',
              ok: false,
              error: {
                code: 'INVALID_PROTOCOL',
                message: gate.rejectionFeedback,
                retryable: true,
              },
            },
          ],
          '完工门禁拦截：需先完成构建/测试验证',
        );
        return;
      }

      cp.finalSummary = env.summary;
      cp.recentSummary = `任务完成 · 修改 ${cp.modifiedFiles.length} 个文件`;
      cp.state = 'COMPLETED';
      cp.phaseStartedAtMs = Date.now();
      cp.currentActivity = env.summary;
      cp.pauseReason = null;
      const doneParts: ChatMessagePart[] = [];
      if (cleanProse && cleanProse.trim() !== env.summary.trim()) {
        doneParts.push({ kind: 'text', text: cleanProse });
      }
      doneParts.push({
        kind: 'walkthrough',
        summary: env.summary,
        modifiedFiles: [...cp.modifiedFiles],
        testStatus: cp.testStatus,
        rounds: cp.round,
      });
      this.pushMessage({
        id: `msg-done-${Date.now().toString(36)}`,
        role: 'assistant',
        round: cp.round,
        timestampMs: Date.now(),
        parts: doneParts,
      });
      this.appendLog('info', `任务完成：${env.summary}`);
      await this.host.closeSession(cp.sessionId).catch(() => undefined);
      await this.persistAndEmit();
      return;
    }

    // env.type === 'calls'
    // 1. Subagent Role Capability & Depth=1 Anti-Recursion Guard!
    if (this.subagentContext) {
      const forbidden = env.calls.find(
        (c) =>
          !c.name.startsWith(LOCAL_MCP_PREFIX) &&
          !this.subagentContext!.allowedTools.has(c.name),
      );
      if (forbidden) {
        const deniedMsg = ORCHESTRATION_TOOLS.has(forbidden.name)
          ? `禁止嵌套递归分派子代理 (${forbidden.name})：子代理深度上限为 1`
          : `角色 '${this.subagentContext.role}' 无权调用工具 '${forbidden.name}'`;
        const errResults: ToolResultItem[] = env.calls.map((c) => ({
          id: c.id,
          ok: false,
          error: {
            code: 'PERMISSION_DENIED',
            message: deniedMsg,
            retryable: false,
          },
        }));
        await this.stageNextRoundResults(errResults, `权限拦截：${forbidden.name}`);
        return;
      }
    }

    const depConflict = detectSameRoundPathDependency(env.calls);
    if (depConflict) {
      const conflictResults: ToolResultItem[] = env.calls.map((c) => ({
        id: c.id,
        ok: false,
        error: {
          code: 'INVALID_ARGS',
          message: depConflict,
          retryable: true,
        },
      }));
      await this.stageNextRoundResults(conflictResults, '同轮读写依赖冲突，已要求拆轮');
      return;
    }

    await this.executeToolBatch(env.calls, assistantMessageKey, cleanProse);
  }

  private async executeToolBatch(
    calls: ToolCallItem[],
    assistantMessageKey: string | null,
    assistantProse = '',
  ): Promise<void> {
    if (!this.current) return;
    const cp = this.current;
    this.activeToolBatch = true;
    try {
      await this.executeToolBatchInner(cp, calls, assistantMessageKey, assistantProse);
    } finally {
      this.activeToolBatch = false;
    }
  }

  private async executeToolBatchInner(
    cp: TaskCheckpoint,
    calls: ToolCallItem[],
    assistantMessageKey: string | null,
    assistantProse = '',
  ): Promise<void> {
    const resultsById = new Map<string, ToolResultItem>();
    const failuresForGate: Array<{ toolName: string; code: string; message: string }> = [];
    const spawnedGroups: Array<{ mode: 'parallel' | 'chain'; ids: string[] }> = [];
    let readCount = 0;
    let editCount = 0;
    let cmdCount = 0;
    let subCount = 0;

    const isReadOnlyCall = (c: ToolCallItem): boolean => {
      if (READ_ONLY_TOOLS.has(c.name)) return true;
      if (c.name.startsWith(LOCAL_MCP_PREFIX)) {
        const desc = this.mcpCatalog.findTool(c.name);
        return Boolean(desc?.effectiveReadOnly);
      }
      return false;
    };
    const readCalls = calls.filter(isReadOnlyCall);
    const sequentialCalls = calls.filter((c) => !isReadOnlyCall(c));

    cp.state = 'EXECUTE';
    cp.phaseStartedAtMs = Date.now();
    cp.currentActivity = readCalls[0]
      ? describeToolCallActivity(readCalls[0])
      : sequentialCalls[0]
        ? describeToolCallActivity(sequentialCalls[0])
        : '正在执行本地工具...';
    await this.persistAndEmit();

    // 1. Run read-only calls with bounded concurrency (max 2)
    for (let i = 0; i < readCalls.length; i += READ_ONLY_CONCURRENCY) {
      if (this.stopRequested) return;
      const chunk = readCalls.slice(i, i + READ_ONLY_CONCURRENCY);
      await Promise.all(
        chunk.map(async (call) => {
          const opId = computeOperationId(cp.sessionId, cp.round, assistantMessageKey, call.id);
          const tracked: TrackedOperation = {
            operationId: opId,
            callId: call.id,
            toolName: call.name,
            status: 'IN_FLIGHT',
            summary: `${call.name}`,
          };
          cp.operations.push(tracked);
          const item = await this.invokeSingleCall(call, opId, undefined);
          tracked.status = item.ok ? 'SUCCEEDED' : 'FAILED';
          tracked.result = item;
          resultsById.set(call.id, item);
          if (item.ok) {
            if (call.name === 'read_files' && Array.isArray((item.data as { files?: unknown[] })?.files)) {
              readCount += ((item.data as { files: unknown[] }).files).length;
            } else {
              readCount += 1;
            }
          } else if (item.error) {
            failuresForGate.push({
              toolName: call.name,
              code: item.error.code,
              message: item.error.message,
            });
          }
        }),
      );
      await this.persistAndEmit();
    }

    // 2. Run orchestration, mutating, and job-control calls sequentially in declared order
    for (const call of sequentialCalls) {
      if (this.stopRequested) return;

      // V3 Subagent Orchestration Virtual Tools
      if (ORCHESTRATION_TOOLS.has(call.name)) {
        if (!this.orchestrator) {
          resultsById.set(call.id, {
            id: call.id,
            ok: false,
            error: {
              code: 'TOOL_NOT_FOUND',
              message: 'Subagent orchestrator is not enabled on this runtime',
              retryable: false,
            },
          });
          continue;
        }
        const willWaitSubagents =
          call.name === 'wait_subagents' ||
          ((call.name === 'spawn_subagents' || call.name === 'followup_subagent') &&
            call.args.wait !== false);
        if (willWaitSubagents) {
          cp.state = 'WAIT_SUBAGENTS';
          cp.phaseStartedAtMs = Date.now();
        }
        cp.currentActivity = describeToolCallActivity(call);
        await this.persistAndEmit();

        if (willWaitSubagents) {
          this.activeSubagentWait = true;
        }
        let orchRes: Awaited<ReturnType<SubagentOrchestratorDelegate['handleOrchestrationCall']>>;
        try {
          orchRes = await this.orchestrator.handleOrchestrationCall(cp, call);
        } finally {
          this.activeSubagentWait = false;
        }
        if (this.stopRequested || this.current !== cp) return;
        if (cp.state === 'WAIT_SUBAGENTS') {
          cp.state = 'EXECUTE';
        }
        resultsById.set(call.id, orchRes.result);
        if (orchRes.spawnedIds && orchRes.spawnedIds.length > 0) {
          subCount += orchRes.spawnedIds.length;
          spawnedGroups.push({
            mode: orchRes.spawnMode ?? 'parallel',
            ids: orchRes.spawnedIds,
          });
        }
        this.syncSubagentSnapshot();
        for (const sub of cp.subagents ?? []) {
          if (sub.isolation === 'shared') {
            for (const f of sub.modifiedFiles) {
              if (!cp.modifiedFiles.includes(f)) {
                cp.modifiedFiles.push(f);
                editCount += 1;
              }
            }
          }
        }
        await this.persistAndEmit();
        continue;
      }

      const opId = computeOperationId(cp.sessionId, cp.round, assistantMessageKey, call.id);
      let approvalId: string | undefined;

      if (call.name.startsWith(LOCAL_MCP_PREFIX)) {
        const readOnlyOnly =
          cp.mode === 'ask' ||
          this.subagentContext?.role === 'explore' ||
          this.subagentContext?.role === 'reviewer';
        const preflight = this.mcpCatalog.preflightValidateMcpCall(call.name, call.args, {
          readOnlyOnly,
        });
        if (!preflight.ok) {
          const preErr = {
            code: preflight.code,
            message: preflight.message,
            retryable: preflight.retryable,
          };
          resultsById.set(call.id, { id: call.id, ok: false, error: preErr });
          failuresForGate.push({
            toolName: call.name,
            code: preErr.code,
            message: preErr.message,
          });
          this.appendLog('error', `MCP 本地预检拦截 (${call.name})：${preErr.message}`);
          continue;
        }
      }

      if (MUTATING_TOOLS.has(call.name) || call.name.startsWith(LOCAL_MCP_PREFIX)) {
        let preview: ToolPreviewInfo;
        try {
          preview = await this.host.previewTool({
            sessionId: cp.sessionId,
            workspaceId: cp.binding.workspaceId,
            operationId: opId,
            name: call.name,
            args: call.args,
          });
        } catch (err) {
          const rpcErr = this.toProtocolError(err);
          resultsById.set(call.id, { id: call.id, ok: false, error: rpcErr });
          failuresForGate.push({
            toolName: call.name,
            code: rpcErr.code,
            message: rpcErr.message,
          });
          this.appendLog('error', `预览失败 (${call.name})：${rpcErr.message}`);
          continue;
        }

        if (preview.requiresApproval) {
          cp.state = 'APPROVAL';
          cp.phaseStartedAtMs = Date.now();
          cp.currentActivity = `等待你审批：${preview.summary}`;
          const approvalEntry: PendingApprovalEntry = {
            callId: call.id,
            operationId: opId,
            toolName: call.name,
            args: call.args,
            preview,
            sourceSubagentId: this.subagentContext?.subagentId,
            sourceSubagentTitle: this.subagentContext?.title,
            sourceSubagentRole: this.subagentContext?.role,
          };
          cp.pendingApproval = approvalEntry;
          this.appendLog('approval', `等待用户批准：${preview.summary}`, preview.diff ?? preview.command, {
            toolName: call.name,
            status: 'pending',
            commandLine: preview.command ?? extractCommandLineFromArgs(call.args),
            targetPaths: preview.files?.length
              ? preview.files
                  .map((f) =>
                    typeof f === 'string' ? f : String((f as { path?: unknown }).path ?? ''),
                  )
                  .filter(Boolean)
              : extractTargetPathsFromArgs(call.args),
            argsJson: JSON.stringify(call.args, null, 2),
            diff: preview.diff,
            subagentId: this.subagentContext?.subagentId,
          });
          const decisionPromise = this.subagentContext
            ? null
            : this.waitForUserApproval();
          await this.persistAndEmit();

          const decision = this.subagentContext
            ? await this.subagentContext.requestParentApproval(approvalEntry)
            : await decisionPromise!;
          cp.pendingApproval = this.orchestrator?.hasPendingSubagentApproval() ?? null;

          if (this.stopRequested || this.current !== cp) return;

          if (decision === 'reject') {
            await this.host
              .approveTool({
                sessionId: cp.sessionId,
                workspaceId: cp.binding.workspaceId,
                operationId: opId,
                name: call.name,
                args: call.args,
                decision: 'reject',
              })
              .catch(() => undefined);

            const rejErr = {
              code: 'USER_REJECTED' as const,
              message: `User rejected ${call.name} (${preview.summary})`,
              retryable: false,
            };
            resultsById.set(call.id, { id: call.id, ok: false, error: rejErr });
            this.appendLog('approval', `用户已拒绝：${preview.summary}`);
            await this.transitionToPaused(`已拒绝执行「${preview.summary}」，任务已暂停`);
            return;
          }

          const grant = await this.host.approveTool({
            sessionId: cp.sessionId,
            workspaceId: cp.binding.workspaceId,
            operationId: opId,
            name: call.name,
            args: call.args,
            decision: 'allow_once',
          });
          approvalId = grant.approvalId;
          this.appendLog('approval', `用户允许一次：${preview.summary}`);
        }
      }

      const reactorTargetJob =
        call.name === 'poll_job' && typeof call.args.jobId === 'string'
          ? this.jobReactor.getJob(call.args.jobId)
          : undefined;

      cp.state = reactorTargetJob && reactorTargetJob.status === 'running' ? 'WAIT_JOBS' : 'EXECUTE';
      cp.phaseStartedAtMs = Date.now();
      const callDesc = describeToolCallActivity(call);
      cp.currentActivity = callDesc;
      const tracked: TrackedOperation = {
        operationId: opId,
        callId: call.id,
        toolName: call.name,
        status: 'IN_FLIGHT',
        summary: callDesc,
      };
      cp.operations.push(tracked);
      await this.persistAndEmit();

      let resultItem: ToolResultItem;
      if (reactorTargetJob) {
        this.activeJobWait = true;
        let waited: Awaited<ReturnType<BackgroundJobReactor['waitForJobOrActivity']>>;
        try {
          waited = await this.jobReactor.waitForJobOrActivity(reactorTargetJob.jobId);
        } finally {
          this.activeJobWait = false;
        }
        if (this.stopRequested || this.current !== cp) return;
        const snapJob = waited.job ?? this.jobReactor.getJob(reactorTargetJob.jobId) ?? reactorTargetJob;
        if (cp.state === 'WAIT_JOBS') {
          cp.state = 'EXECUTE';
        }
        resultItem = {
          id: call.id,
          ok: true,
          data: {
            jobId: snapJob.jobId,
            running: snapJob.status === 'running',
            exitCode: snapJob.exitCode,
            stdout: snapJob.stdout,
            stderr: snapJob.stderr,
            durationMs: snapJob.durationMs,
            interruptedByUserSteer: waited.interrupted,
          },
        };
      } else {
        resultItem = await this.invokeSingleCall(call, opId, approvalId);
      }
      if (this.stopRequested) return;

      tracked.status = resultItem.ok
        ? 'SUCCEEDED'
        : resultItem.error?.code === 'UNKNOWN_OUTCOME'
          ? 'UNKNOWN'
          : 'FAILED';
      tracked.result = resultItem;
      resultsById.set(call.id, resultItem);

      if (resultItem.ok && resultItem.data) {
        if (call.name === 'edit_files' || call.name === 'write_file') {
          const appliedFiles = Array.isArray(resultItem.data.files)
            ? (resultItem.data.files as Array<{ path?: string }>)
            : [];
          editCount += Math.max(1, appliedFiles.length);
          for (const f of appliedFiles) {
            if (f.path && !cp.modifiedFiles.includes(f.path)) {
              cp.modifiedFiles.push(f.path);
            }
          }
          cp.testStatus = 'pending_retest';
        } else if (call.name === 'start_job') {
          cmdCount += 1;
          if (typeof resultItem.data.jobId === 'string') {
            this.jobReactor.registerStartedJob({
              jobId: resultItem.data.jobId,
              sessionId: cp.sessionId,
              workspaceId: cp.binding.workspaceId,
              commandLine:
                extractCommandLineFromArgs(call.args) ??
                String(resultItem.data.command ?? resultItem.data.jobId),
              stdoutCursor: Number(resultItem.data.stdoutCursor ?? 0),
              stderrCursor: Number(resultItem.data.stderrCursor ?? 0),
            });
          }
        } else if (call.name === 'stop_job') {
          if (typeof call.args.jobId === 'string') {
            this.jobReactor.markStopped(call.args.jobId);
          }
        } else if (call.name === 'run_command') {
          cmdCount += 1;
          this.updateTestStatusFromCommand(call, resultItem.data);
        }
      } else if (resultItem.error) {
        if (resultItem.error.code === 'UNKNOWN_OUTCOME') {
          await this.transitionToPaused(
            `操作 ${call.name} 状态未知 (UNKNOWN_OUTCOME)，请人工核对后再继续`,
          );
          return;
        }
        failuresForGate.push({
          toolName: call.name,
          code: resultItem.error.code,
          message: resultItem.error.message,
        });
      }

      await this.persistAndEmit();
    }

    // V5 Phase 2: Reset 1-retry drift budget ONLY if at least 1 substantive non-meta tool succeeded!
    const succeededToolNames = calls
      .filter((c) => resultsById.get(c.id)?.ok === true)
      .map((c) => c.name);
    this.driftBudget.noteToolBatchOutcome(succeededToolNames);

    const orderedResults: ToolResultItem[] = calls.map(
      (c) =>
        resultsById.get(c.id) ?? {
          id: c.id,
          ok: false,
          error: {
            code: 'UNKNOWN_OUTCOME',
            message: 'Missing tool execution result',
            retryable: false,
          },
        },
    );

    const summaryParts: string[] = [];
    if (readCount > 0) summaryParts.push(`读取/搜索 ${readCount} 项`);
    if (subCount > 0) summaryParts.push(`协同 ${subCount} 个子代理`);
    if (editCount > 0) summaryParts.push(`修改 ${editCount} 个文件`);
    if (cmdCount > 0) summaryParts.push(`执行 ${cmdCount} 条命令`);
    const summaryLine = summaryParts.join(' · ') || `执行 ${calls.length} 个工具调用`;

    const msgParts: ChatMessagePart[] = [];
    if (assistantProse.trim()) {
      msgParts.push({ kind: 'text', text: assistantProse.trim() });
    }
    const readCardItems: ToolCallCardItem[] = [];
    const mutatingCardItems: ToolCallCardItem[] = [];
    for (const c of calls) {
      if (c.name === 'spawn_subagents') continue; // Rendered via dedicated subagent_group card!
      const r = resultsById.get(c.id);
      const data = r?.data as Record<string, unknown> | undefined;
      const exitCode = typeof data?.exitCode === 'number' ? data.exitCode : null;
      const card: ToolCallCardItem = {
        id: c.id,
        toolName: c.name,
        summary: describeToolCallActivity(c).replace(/^正在/, ''),
        status: !r?.ok || (exitCode !== null && exitCode !== 0) ? 'error' : 'ok',
        durationMs: typeof data?.durationMs === 'number' ? data.durationMs : undefined,
        exitCode,
        commandLine: extractCommandLineFromArgs(c.args),
        targetPaths: extractTargetPathsFromArgs(c.args),
        compactionLabel: formatCompactionLabel(data?.compaction),
      };
      if (READ_ONLY_TOOLS.has(c.name) || (c.name.startsWith(LOCAL_MCP_PREFIX) && this.mcpCatalog.findTool(c.name)?.effectiveReadOnly)) {
        readCardItems.push(card);
      } else {
        mutatingCardItems.push(card);
      }
    }
    if (readCardItems.length > 0) {
      msgParts.push({ kind: 'tool_chain', items: readCardItems });
    }
    for (const sg of spawnedGroups) {
      msgParts.push({ kind: 'subagent_group', mode: sg.mode, subagentIds: sg.ids });
    }
    for (const mc of mutatingCardItems) {
      msgParts.push({ kind: 'tool_card', item: mc });
    }
    if (msgParts.length > 0) {
      this.pushMessage({
        id: `msg-r${cp.round}-${Date.now().toString(36)}`,
        role: 'assistant',
        round: cp.round,
        timestampMs: Date.now(),
        parts: msgParts,
      });
    }

    const failedCallIds = new Set<string>();
    const emptyResultCallIds = new Set<string>();
    const editedPaths: string[] = [];
    let settledSubagentWait = false;
    for (const c of calls) {
      const r = resultsById.get(c.id);
      const data = r?.data as Record<string, unknown> | undefined;
      const exitCode = typeof data?.exitCode === 'number' ? data.exitCode : null;
      if (!r?.ok || (exitCode !== null && exitCode !== 0)) {
        failedCallIds.add(c.id);
        continue;
      }
      if (c.name === 'search' && Array.isArray(data?.matches) && data.matches.length === 0) {
        emptyResultCallIds.add(c.id);
      } else if (
        c.name === 'list_files' &&
        Array.isArray(data?.entries) &&
        data.entries.length === 0
      ) {
        emptyResultCallIds.add(c.id);
      } else if (c.name === 'read_files' && Array.isArray(data?.files) && data.files.length === 0) {
        emptyResultCallIds.add(c.id);
      } else if (c.name === 'edit_files' || c.name === 'write_file') {
        const appliedFiles = Array.isArray(data?.files)
          ? (data.files as Array<{ path?: string }>)
          : [];
        for (const f of appliedFiles) {
          if (f.path) editedPaths.push(f.path);
        }
        if (appliedFiles.length === 0) {
          editedPaths.push(...extractTargetPathsFromArgs(c.args));
        }
      } else if (
        (c.name === 'wait_subagents' && data?.timedOut !== true) ||
        c.name === 'followup_subagent'
      ) {
        settledSubagentWait = true;
      }
    }

    const readOnlyContext =
      cp.mode === 'ask' ||
      this.subagentContext?.role === 'explore' ||
      this.subagentContext?.role === 'reviewer' ||
      isReadOnlyAnalysisTask(this.getActiveUserTaskIntentText(cp));

    const doomVerdict = this.loopGuard.recordToolBatch(
      calls,
      editCount > 0 || subCount > 0 || settledSubagentWait,
      failuresForGate.map((f) => `${f.toolName}:${f.code}:${f.message}`),
      {
        readOnlyContext,
        failedCallIds,
        emptyResultCallIds,
        editedPaths,
      },
    );
    const repeatedFailure = this.failureTracker.recordBatchFailures(failuresForGate);
    await this.stageNextRoundResults(
      orderedResults,
      summaryLine,
      repeatedFailure,
      doomVerdict.tripped ? doomVerdict.reason : undefined,
    );
  }

  private async invokeSingleCall(
    call: ToolCallItem,
    operationId: string,
    approvalId: string | undefined,
  ): Promise<ToolResultItem> {
    if (!this.current) {
      return {
        id: call.id,
        ok: false,
        error: { code: 'SESSION_MISMATCH', message: 'No active session', retryable: false },
      };
    }
    const cp = this.current;

    const startedAtMs = Date.now();
    const readOnlyOnly =
      cp.mode === 'ask' ||
      this.subagentContext?.role === 'explore' ||
      this.subagentContext?.role === 'reviewer';

    if (META_TOOLS.has(call.name)) {
      const metaRes = this.mcpCatalog.executeMetaTool(
        call.name as 'tool_lookup' | 'get_tool_schema',
        call.args,
        { readOnlyOnly },
      );
      this.appendLog('tool', `${describeToolCallActivity(call).replace(/^正在/, '')}`, JSON.stringify(metaRes).slice(0, 800), {
        toolName: call.name,
        status: 'ok',
        durationMs: Math.max(1, Date.now() - startedAtMs),
        subagentId: this.subagentContext?.subagentId,
      });
      return {
        id: call.id,
        ok: true,
        data: metaRes,
      };
    }

    if (call.name.startsWith(LOCAL_MCP_PREFIX)) {
      const preflight = this.mcpCatalog.preflightValidateMcpCall(call.name, call.args, {
        readOnlyOnly,
      });
      if (!preflight.ok) {
        this.appendLog('error', `MCP 本地预检拦截 (${call.name})：${preflight.message}`);
        return {
          id: call.id,
          ok: false,
          error: {
            code: preflight.code,
            message: preflight.message,
            retryable: preflight.retryable,
          },
        };
      }
    }

    const targetPaths = extractTargetPathsFromArgs(call.args);
    const commandLine = extractCommandLineFromArgs(call.args);
    const argsJson = JSON.stringify(call.args, null, 2).slice(0, 4000);

    try {
      let data = await this.host.callTool({
        sessionId: cp.sessionId,
        workspaceId: cp.binding.workspaceId,
        operationId,
        name: call.name,
        args: call.args,
        approvalId,
      });

      if (call.name === 'run_command' && data.running === true && typeof data.jobId === 'string') {
        data = await this.drainRunningJobToCompletion(
          data.jobId,
          String(data.stdout ?? ''),
          String(data.stderr ?? ''),
          Number(data.stdoutCursor ?? 0),
          Number(data.stderrCursor ?? 0),
        );
      }

      const durationMs =
        typeof data.durationMs === 'number' ? data.durationMs : Date.now() - startedAtMs;
      const exitCode = typeof data.exitCode === 'number' ? data.exitCode : null;
      // Dual-track output: Workbench UI shows full local `uiStdout` (up to 16KB), while AI gets compacted `stdout`!
      const uiStdout =
        typeof data.uiStdout === 'string' && data.uiStdout.length > 0
          ? data.uiStdout.slice(0, 16_384)
          : typeof data.stdout === 'string'
            ? data.stdout.slice(0, 8000)
            : undefined;
      const uiStderr =
        typeof data.uiStderr === 'string' && data.uiStderr.length > 0
          ? data.uiStderr.slice(0, 16_384)
          : typeof data.stderr === 'string'
            ? data.stderr.slice(0, 8000)
            : undefined;
      const diff = typeof data.diff === 'string' ? data.diff.slice(0, 8000) : undefined;
      const compactionLabel = formatCompactionLabel(data.compaction);
      const compSaved = (data.compaction as { savedPercent?: number } | undefined)?.savedPercent;
      if (typeof compSaved === 'number' && compSaved > 0) {
        cp.lastCompactionSavedPercent = compSaved;
      }

      // Strip UI-only uncompacted buffers before serializing back into the LLM context window!
      if ('uiStdout' in data || 'uiStderr' in data || 'finalStdout' in data || 'finalStderr' in data) {
        const cleaned = { ...data };
        delete cleaned.uiStdout;
        delete cleaned.uiStderr;
        delete cleaned.finalStdout;
        delete cleaned.finalStderr;
        data = cleaned;
      }

      const rawOutputJson = JSON.stringify(data, null, 2).slice(0, 6000);
      const isCmdFailed = exitCode !== null && exitCode !== 0;

      this.appendLog(
        'tool',
        `${describeToolCallActivity(call).replace(/^正在/, '')}`,
        rawOutputJson.slice(0, 1200),
        {
          toolName: call.name,
          status: isCmdFailed ? 'error' : 'ok',
          durationMs,
          exitCode,
          commandLine,
          targetPaths,
          argsJson,
          stdout: uiStdout,
          stderr: uiStderr,
          diff,
          rawOutputJson,
          subagentId: this.subagentContext?.subagentId,
          compactionLabel,
        },
      );

      if (call.name.startsWith(LOCAL_MCP_PREFIX) && data.isError === true && typeof data.text === 'string') {
        data = {
          ...data,
          text: this.mcpCatalog.enrichErrorWithSchema(call.name, data.text),
        };
      }

      return {
        id: call.id,
        ok: true,
        data,
      };
    } catch (err) {
      const durationMs = Date.now() - startedAtMs;
      const rawProtoErr = this.toProtocolError(err);
      const protoErr = call.name.startsWith(LOCAL_MCP_PREFIX)
        ? {
            ...rawProtoErr,
            message: this.mcpCatalog.enrichErrorWithSchema(call.name, rawProtoErr.message),
          }
        : rawProtoErr;
      this.appendLog('error', `${call.name} 失败 [${protoErr.code}]：${protoErr.message}`, protoErr.message, {
        toolName: call.name,
        status: 'error',
        durationMs,
        commandLine,
        targetPaths,
        argsJson,
        stderr: protoErr.message,
        rawOutputJson: JSON.stringify(protoErr, null, 2),
        subagentId: this.subagentContext?.subagentId,
      });
      return {
        id: call.id,
        ok: false,
        error: protoErr,
      };
    }
  }

  private async drainRunningJobToCompletion(
    jobId: string,
    initialStdout: string,
    initialStderr: string,
    initialOutCursor: number,
    initialErrCursor: number,
  ): Promise<Record<string, unknown>> {
    const cp = this.current!;
    cp.activeJobId = jobId;
    await this.persistAndEmit();

    let outChunks = initialStdout;
    let errChunks = initialStderr;
    let outCursor = initialOutCursor;
    let errCursor = initialErrCursor;

    while (!this.stopRequested) {
      const polled = await this.host.pollJob({
        sessionId: cp.sessionId,
        workspaceId: cp.binding.workspaceId,
        jobId,
        stdoutCursor: outCursor,
        stderrCursor: errCursor,
        waitMs: this.jobPollIntervalMs,
      });

      if (typeof polled.stdout === 'string' && polled.stdout.length > 0) {
        outChunks = (outChunks + polled.stdout).slice(-6144);
      }
      if (typeof polled.stderr === 'string' && polled.stderr.length > 0) {
        errChunks = (errChunks + polled.stderr).slice(-6144);
      }
      outCursor = Number(polled.stdoutCursor ?? outCursor);
      errCursor = Number(polled.stderrCursor ?? errCursor);

      if (polled.running !== true) {
        cp.activeJobId = null;
        await this.persistAndEmit();
        return {
          ...polled,
          running: false,
          stdout: typeof polled.finalStdout === 'string' ? polled.finalStdout : outChunks,
          stderr: typeof polled.finalStderr === 'string' ? polled.finalStderr : errChunks,
          uiStdout: typeof polled.uiStdout === 'string' ? polled.uiStdout : outChunks,
          uiStderr: typeof polled.uiStderr === 'string' ? polled.uiStderr : errChunks,
        };
      }
    }

    cp.activeJobId = null;
    throw new NativeRpcError({
      code: 'USER_REJECTED',
      message: 'Job stopped by user',
      retryable: false,
    });
  }

  private async stageNextRoundResults(
    results: ToolResultItem[],
    summaryLine: string,
    repeatedFailure = false,
    doomReason?: string,
  ): Promise<void> {
    if (!this.current) return;
    const cp = this.current;

    cp.state = 'CHECKPOINT';
    cp.recentSummary = summaryLine;

    const nextRound = cp.round + 1;
    const nextRequest = `r${nextRound}`;
    const encoded = encodeResultsEnvelope({
      session: cp.sessionId,
      request: cp.requestId,
      round: cp.round,
      results,
      nextRequest,
      nextRound,
    });

    let outbound = encoded.formattedMessage;
    if (this.mailboxQueue.length > 0) {
      const mailBlock = this.mailboxQueue.splice(0).join('\n\n');
      outbound = `[后台异步作业/子代理完成事件通知]\n${mailBlock}\n\n${outbound}`;
    }
    if (cp.steeringQueue && cp.steeringQueue.length > 0) {
      const steerBlock = cp.steeringQueue.map((s) => `- ${s}`).join('\n');
      cp.steeringQueue = [];
      outbound = `[用户在执行中补充的新指令，请优先遵循]\n${steerBlock}\n\n${outbound}`;
    }
    cp.pendingOutboundText = outbound;
    cp.pendingNextRound = nextRound;
    cp.pendingNextRequestId = nextRequest;

    if (cp.round >= cp.maxRounds) {
      await this.transitionToPaused(`已达到最大轮次上限 (${cp.maxRounds} 轮)，请核查后决定是否继续`);
      return;
    }

    if (doomReason) {
      await this.transitionToPaused(doomReason);
      return;
    }

    if (repeatedFailure) {
      await this.transitionToPaused('检测到连续 2 次相同工具失败，已自动暂停避免死循环');
      return;
    }

    if (this.pauseRequested || (!this.uiPanelConnected && !this.subagentContext)) {
      if (this.pausedByRouteSwitch) {
        cp.routeMismatchPaused = true;
      }
      await this.transitionToPaused(
        !this.uiPanelConnected && !this.subagentContext
          ? 'Side Panel 已断开，本轮结果已保存，重新打开面板确认后再发送'
          : this.pausedByRouteSwitch
            ? `本轮执行已完成（${summaryLine}），因当前页面不在绑定会话 (${cp.binding.conversationKey})，结果已暂存，切回原会话后即可继续`
            : (cp.pauseReason ?? '任务已暂停，结果待发送'),
      );
      return;
    }

    const platformLabel = cp.platform === 'aistudio' ? 'Google AI Studio' : 'Gemini';
    cp.state = 'SEND_RESULT';
    cp.phaseStartedAtMs = Date.now();
    cp.currentActivity = `第 ${cp.round} 轮本地工具已完成（${summaryLine}），等待确认发送至 ${platformLabel}`;
    await this.persistAndEmit();

    if (cp.autoSend) {
      await this.confirmAndSendPending();
    } else {
      cp.pauseReason = `第 ${cp.round} 轮执行完毕（${summaryLine}），未开启自动回传，待你确认发送至 ${platformLabel}`;
      await this.persistAndEmit();
    }
  }

  private updateTestStatusFromCommand(
    call: ToolCallItem,
    data: Record<string, unknown>,
  ): void {
    if (!this.current) return;
    const label = `${String(call.args.program ?? '')} ${Array.isArray(call.args.args) ? call.args.args.join(' ') : ''} ${String(call.args.script ?? '')}`.toLowerCase();
    if (
      label.includes('test') ||
      label.includes('vitest') ||
      label.includes('pytest') ||
      label.includes('jest')
    ) {
      const code = typeof data.exitCode === 'number' ? data.exitCode : -1;
      this.current.testStatus = code === 0 ? 'passed' : 'failed';
    }
  }

  private normalizeTestStatus(raw: string): TaskCheckpoint['testStatus'] {
    if (raw === 'passed' || raw === 'failed' || raw === 'pending_retest' || raw === 'not_run') {
      return raw;
    }
    return 'unknown';
  }

  private waitForUserApproval(): Promise<'allow_once' | 'reject'> {
    return new Promise((resolve) => {
      this.approvalResolver = resolve;
    });
  }

  private computeTurnSignature(snap: ConversationSnapshot): string {
    return `${snap.conversationKey}|${snap.assistantTurnCount}|${snap.assistantMessageKey ?? ''}|${snap.text}`;
  }

  private hasMatchingGcbEnvelope(snap: ConversationSnapshot, cp: TaskCheckpoint): boolean {
    if (!snap.gcbCodeBlocks || snap.gcbCodeBlocks.length === 0) return false;
    for (const raw of snap.gcbCodeBlocks) {
      try {
        const obj = JSON.parse(raw) as Record<string, unknown>;
        if (
          obj &&
          typeof obj === 'object' &&
          !Array.isArray(obj) &&
          obj.v === 1 &&
          obj.session === cp.sessionId &&
          obj.request === cp.requestId &&
          obj.round === cp.round &&
          (obj.type === 'calls' || obj.type === 'ask' || obj.type === 'done')
        ) {
          return true;
        }
      } catch {
        // Ignore malformed block here
      }
    }
    return false;
  }

  private async ensureHostSessionBound(cp: TaskCheckpoint): Promise<boolean> {
    if (!this.needsHostRebind) return true;
    try {
      await this.host.bindSession({
        sessionId: cp.sessionId,
        parentSessionId: this.subagentContext?.parentSessionId,
        workspaceId: cp.binding.workspaceId,
        mode: cp.mode,
        scopePaths: this.subagentContext?.scopePaths,
        agentAllowedCommands: cp.agentAllowedCommands,
      });
      this.needsHostRebind = false;
      return true;
    } catch (err) {
      await this.transitionToPaused(
        `恢复时无法重新绑定本地 Host 会话：${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  private clearStreamingPreview(cp: TaskCheckpoint): boolean {
    if (!cp.streamingText && !cp.streamingInFence && !cp.streamingPreview) {
      return false;
    }
    cp.streamingText = null;
    cp.streamingInFence = false;
    cp.streamingPreview = null;
    return true;
  }

  private isStaleHistoricalSnapshot(snap: ConversationSnapshot, cp: TaskCheckpoint): boolean {
    if (this.computeTurnSignature(snap) === cp.lastProcessedTurnSignature) {
      return true;
    }
    if (snap.gcbCodeBlocks && snap.gcbCodeBlocks.length > 0) {
      for (const raw of snap.gcbCodeBlocks) {
        try {
          const obj = JSON.parse(raw) as Record<string, unknown>;
          if (
            obj &&
            typeof obj === 'object' &&
            !Array.isArray(obj) &&
            obj.v === PROTOCOL_VERSION &&
            obj.session === cp.sessionId &&
            typeof obj.round === 'number' &&
            obj.round < cp.round &&
            (obj.type === 'calls' || obj.type === 'ask' || obj.type === 'done')
          ) {
            // Never discard a brand-new `done` reply whose model echoed `round - 1` by mistake;
            // only treat `done` as stale history if that earlier round already recorded a walkthrough!
            if (obj.type === 'done') {
              const priorRoundCompleted = (cp.messages ?? []).some(
                (m) =>
                  m.role === 'assistant' &&
                  m.round === obj.round &&
                  m.parts.some((p) => p.kind === 'walkthrough'),
              );
              if (!priorRoundCompleted) {
                continue;
              }
            }
            return true;
          }
        } catch {
          // Ignore malformed block
        }
      }
    }
    return false;
  }

  private isNewCompletedSnapshot(snap: ConversationSnapshot, cp: TaskCheckpoint): boolean {
    if (
      snap.text.length === 0 ||
      snap.generating ||
      snap.cloudToolBusy ||
      Boolean(snap.nativeConfirmationPending)
    ) {
      return false;
    }
    if (this.isStaleHistoricalSnapshot(snap, cp)) {
      return false;
    }
    if (filterStreamingGcbFence(snap.text).inGcbFence && snap.gcbCodeBlocks.length === 0) {
      return false;
    }
    if (this.hasMatchingGcbEnvelope(snap, cp)) {
      return true;
    }
    const baseCount = cp.waitBaselineCount ?? 0;
    const baseKey = cp.waitBaselineKey ?? null;
    if (cp.platform === 'aistudio') {
      return snap.assistantTurnCount > baseCount;
    }
    return (
      snap.assistantTurnCount > baseCount ||
      (snap.assistantMessageKey !== null &&
        snap.assistantMessageKey !== baseKey &&
        snap.assistantTurnCount >= Math.max(1, baseCount))
    );
  }

  private async tryLockInitialRouteUpgrade(snap: ConversationSnapshot): Promise<boolean> {
    const cp = this.current;
    if (!cp) return false;
    const canLock =
      this.awaitingInitialRouteUpgrade ||
      (cp.pendingOutboundText === null && (cp.state === 'WAIT_AI' || cp.state === 'PAUSED'));
    if (
      canLock &&
      cp.binding.conversationKey === 'conv:new' &&
      snap.documentId === cp.binding.documentId &&
      snap.conversationKey !== 'conv:new'
    ) {
      cp.binding.conversationKey = snap.conversationKey;
      cp.binding.route = snap.route;
      this.awaitingInitialRouteUpgrade = false;
      this.appendLog('info', `新会话路由已锁定为 ${snap.conversationKey}`);
      await this.persistAndEmit();
      return true;
    }
    return false;
  }

  private async pollWaitAiSnapshot(): Promise<void> {
    if (this.aiPollInFlight) return;
    if (!this.current || this.current.state !== 'WAIT_AI') return;

    this.aiPollInFlight = true;
    try {
      let snap: ConversationSnapshot;
      try {
        snap = await this.adapter.snapshot();
        this.consecutivePollErrors = 0;
      } catch (err) {
        this.consecutivePollErrors += 1;
        if (this.consecutivePollErrors >= 3 && this.current && this.current.state === 'WAIT_AI') {
          const msg = err instanceof Error ? err.message : String(err);
          const reason = `绑定标签页不可用或已关闭：${msg}`;
          if (this.subagentContext) {
            await this.transitionToFailed(reason);
          } else {
            await this.transitionToPaused(reason);
          }
        }
        return;
      }
      if (!this.current || this.current.state !== 'WAIT_AI') {
        return;
      }
      const cp = this.current;
      if (snap.documentId !== cp.binding.documentId) {
        return;
      }

      await this.tryLockInitialRouteUpgrade(snap);

      if (snap.conversationKey !== cp.binding.conversationKey) {
        this.pauseRequested = true;
        this.pausedByRouteSwitch = true;
        cp.routeMismatchPaused = true;
        await this.transitionToPaused(
          `检测到会话切换 (${cp.binding.conversationKey} → ${snap.conversationKey})，旧任务结果已隔离，绝不注入新会话`,
        );
        return;
      }

      if (snap.platformBlocked) {
        cp.platformBlockedPaused = true;
        this.subagentContext?.onPlatformBlocked?.();
        await this.transitionToPaused(`平台限制 [PLATFORM_BLOCKED]：${snap.error ?? 'Platform blocked'}`);
        return;
      }

      if (snap.nativeConfirmationPending) {
        this.pollCandidateSig = null;
        if (cp.nativeConfirmationPending !== snap.nativeConfirmationPending) {
          cp.nativeConfirmationPending = snap.nativeConfirmationPending;
          cp.currentActivity = `等待你在 Gemini 网页端确认云端连接器操作：${snap.nativeConfirmationPending}`;
          await this.persistAndEmit();
        }
        return;
      } else if (cp.nativeConfirmationPending) {
        cp.nativeConfirmationPending = null;
        this.emit();
      }

      if (snap.generating || snap.cloudToolBusy) {
        this.pollCandidateSig = null;
        this.unsentDraftPollHits = 0;
        if (this.isStaleHistoricalSnapshot(snap, cp)) {
          return;
        }
        const baseCount = cp.waitBaselineCount ?? 0;
        const baseKey = cp.waitBaselineKey ?? null;
        const hasNew =
          this.hasMatchingGcbEnvelope(snap, cp) ||
          snap.assistantTurnCount > baseCount ||
          (snap.assistantMessageKey !== null &&
            snap.assistantMessageKey !== baseKey &&
            snap.assistantTurnCount >= Math.max(1, baseCount));
        if (hasNew && snap.text.length > 0) {
          const filtered = filterStreamingGcbFence(snap.displayProse ?? snap.text);
          const nextStreaming = filtered.visibleProse || null;
          const nextInFence = Boolean(snap.streamingGcbBlock || filtered.inGcbFence);
          const rawFrag = snap.streamingGcbRaw || filtered.rawGcbFragment || '';
          const nextPreview = rawFrag ? (extractStreamingGcbPreview(rawFrag) ?? null) : null;
          const previewChanged =
            JSON.stringify(cp.streamingPreview ?? null) !== JSON.stringify(nextPreview);
          if (
            cp.streamingText !== nextStreaming ||
            cp.streamingInFence !== nextInFence ||
            previewChanged
          ) {
            cp.streamingText = nextStreaming;
            cp.streamingInFence = nextInFence;
            cp.streamingPreview = nextPreview;
            this.emit();
          }
        }
        return;
      }

      if (
        isUnsentGcbDraftForRound(snap.draft, {
          sessionId: cp.sessionId,
          requestId: cp.requestId,
          round: cp.round,
        })
      ) {
        this.pollCandidateSig = null;
        this.unsentDraftPollHits += 1;
        if (this.unsentDraftPollHits >= 2) {
          cp.pendingOutboundText = snap.draft;
          cp.pendingNextRound = cp.round;
          cp.pendingNextRequestId = cp.requestId;
          this.appendLog(
            'error',
            `检测到第 ${cp.round} 轮消息 (${cp.requestId}) 仍滞留在输入框未发出，已暂停避免空等超时`,
          );
          await this.transitionToPaused(
            `检测到第 ${cp.round} 轮消息仍滞留在输入框未发送，已暂停任务；请点击「确认发送」重试或在左侧页面手动点击发送`,
          );
        }
        return;
      }
      this.unsentDraftPollHits = 0;

      if (!this.isNewCompletedSnapshot(snap, cp)) {
        this.pollCandidateSig = null;
        if (this.clearStreamingPreview(cp)) {
          this.emit();
        }
        return;
      }

      const sig = this.computeTurnSignature(snap);
      if (this.pollCandidateSig === sig) {
        cp.lastProcessedTurnSignature = sig;
        this.clearAiTimer();
        await this.processCompletedTurn(
          snap.text,
          snap.assistantMessageKey,
          snap.gcbCodeBlocks,
          snap.displayProse,
        );
      } else {
        this.pollCandidateSig = sig;
      }
    } finally {
      this.aiPollInFlight = false;
    }
  }

  private armAiTimeout(): void {
    this.clearAiTimer();
    this.pollCandidateSig = null;
    this.aiTimeoutTimer = setTimeout(() => {
      void this.transitionToPaused(
        `等待模型回复超时 (${Math.round(this.aiTimeoutMs / 1000)} 秒)，已暂停任务`,
      );
    }, this.aiTimeoutMs);
    if (this.aiPollIntervalMs > 0) {
      this.aiPollTimer = setInterval(() => {
        void this.pollWaitAiSnapshot();
      }, this.aiPollIntervalMs);
    }
  }

  private clearAiTimer(): void {
    if (this.aiTimeoutTimer) {
      clearTimeout(this.aiTimeoutTimer);
      this.aiTimeoutTimer = null;
    }
    if (this.aiPollTimer) {
      clearInterval(this.aiPollTimer);
      this.aiPollTimer = null;
    }
    this.pollCandidateSig = null;
    this.unsentDraftPollHits = 0;
  }

  private async transitionToPaused(reason: string): Promise<void> {
    this.clearAiTimer();
    if (!this.current) return;
    this.current.streamingText = null;
    this.current.streamingInFence = false;
    this.current.streamingPreview = null;
    this.current.state = 'PAUSED';
    this.current.phaseStartedAtMs = Date.now();
    this.current.currentActivity = reason;
    this.current.pauseReason = reason;
    await this.persistAndEmit();
  }

  private async transitionToFailed(reason: string): Promise<void> {
    this.clearAiTimer();
    if (!this.current) return;
    this.current.streamingText = null;
    this.current.streamingInFence = false;
    this.current.streamingPreview = null;
    this.current.state = 'FAILED';
    this.current.phaseStartedAtMs = Date.now();
    this.current.currentActivity = reason;
    this.current.pauseReason = reason;
    await this.persistAndEmit();
  }

  private getActiveUserTaskIntentText(cp: TaskCheckpoint): string {
    const messages = cp.messages ?? [];
    let latestTask = '';
    const trailingSteers: string[] = [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (!msg || msg.role !== 'user') continue;
      for (let j = msg.parts.length - 1; j >= 0; j -= 1) {
        const part = msg.parts[j];
        if (!part) continue;
        if (part.kind === 'steering' && part.text.trim()) {
          trailingSteers.unshift(part.text.trim());
        } else if (part.kind === 'text' && part.text.trim()) {
          latestTask = part.text.trim();
          break;
        }
      }
      if (latestTask) break;
    }
    return [latestTask, ...trailingSteers].filter(Boolean).join('\n');
  }

  private pushMessage(msg: ChatMessage): void {
    if (!this.current) return;
    if (!this.current.messages) {
      this.current.messages = [];
    }
    if (!msg.originSessionId) {
      msg.originSessionId = this.current.sessionId;
    }
    if (msg.originRound === undefined) {
      msg.originRound = msg.round;
    }
    this.current.messages.push(msg);
  }

  private appendLog(
    kind: ActivityLogEntry['kind'],
    summary: string,
    detail?: string,
    extra?: Partial<ActivityLogEntry>,
  ): void {
    if (!this.current) return;
    this.current.logs.push({
      id: `log-${Date.now().toString(36)}-${this.current.logs.length + 1}`,
      timestampMs: Date.now(),
      round: this.current.round,
      kind,
      summary,
      detail,
      ...extra,
    });
  }

  private toProtocolError(err: unknown): { code: ErrorCode; message: string; retryable: boolean } {
    if (err instanceof NativeRpcError) {
      return {
        code: err.code,
        message: err.message,
        retryable: err.retryable,
      };
    }
    return {
      code: 'HOST_UNAVAILABLE',
      message: err instanceof Error ? err.message : String(err),
      retryable: false,
    };
  }

  private async persistAndEmit(): Promise<void> {
    if (this.current && !this.subagentContext) {
      await this.store.saveCheckpoint(this.current);
    }
    this.emit();
  }

  private emit(): void {
    for (const cb of this.listeners) {
      cb(this.current ? structuredClone(this.current) : null);
    }
  }
}
