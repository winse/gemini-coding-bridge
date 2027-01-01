import { reconcileOperations, UNKNOWN_OPERATION_NOTICE } from './operation-recovery';
import { dispatchParallelReads, dispatchRead, safeArgsDigest } from './read-dispatch';
import { isOutboundDelivered, sendRetryDelay } from './outbound-delivery';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  ConversationTranscript,
  PlatformAdapter,
  SendReceipt,
  TextAttachmentPayload,
} from '../adapter/common/types';
import { isSnapshotVisiblyEmpty } from '../adapter/common/display';
import { detectPlatformFromConversationKey, getPlatformDescriptor } from '../platform/registry';
import {
  isSamePayloadText,
  normalizeComparablePayload,
} from '../adapter/common/payload';
import { ProjectFolderRef } from '../storage/projects';
import { PermissionMode, ToolClient, ToolPreviewInfo } from '../native/client';
import { extractCommandLineFromArgs, extractTargetPathsFromArgs } from '../activity/model';
import { shouldAutoApprovePreview } from '../approval/policy-view';
import { describeToolCallActivity } from '../sidepanel/feedback-model';
import { NativeRpcError } from '../native/transport';
import {
  buildAutoPlainTextReminderPrompt,
  buildMissingEnvelopeGuidance,
  diagnoseProtocolDrift,
  inferHintedToolsFromProse,
  isLikelyPlainTextQuestion,
} from '../protocol/drift-detector';
import {
  buildAttachmentFromOutboundResults,
  encodeResultsAttachmentStub,
  encodeResultsEnvelope,
  recompactOutboundResultsMessage,
  utf8ByteLength,
} from '../protocol/encoder';
import { ATTACHMENT_THRESHOLD_BYTES } from '../adapter/common/attachment-sender';
import { SpeculativePrefetchCache } from './prefetch-cache';
import { parseGcbMessage } from '../protocol/parser';
import {
  extractStreamingGcbPreview,
  filterStreamingGcbFence,
  stripRenderedGcbBlocks,
} from '../protocol/streaming-filter';
import {
  buildInitialTaskPrompt,
  buildProtocolReminderPrompt,
  buildRefusalSafeRecoveryPrompt,
  buildSubagentTaskPrompt,
  buildTurnProtocolFooter,
  isAnyModelCapabilityRefusal,
  isRefusalPauseReason,
} from '../protocol/prompt';
import { resolveToolResultOutcome } from './tool-result';
export { resolveToolResultOutcome } from './tool-result';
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
  QueuedFollowUpMessage,
  SubagentSummaryRecord,
  TaskCheckpoint,
  ToolCallCardItem,
  TrackedOperation,
} from '../storage/indexeddb';
import {
  classifyDomUserTurn,
  isExternalNonWorkbenchCheckpoint,
  mergeConversationCheckpoints,
  reconcileCheckpointWithDomTranscript,
  repairLeakedDomUserMessages,
} from '../storage/history-sync';
import {
  ApprovalPolicy,
  normalizeApprovalPolicy,
  PersistedModelSelection,
  WebModelPlatform,
} from '../storage/preferences';
import type { ComposerImageAttachment } from '../runtime-messages';
import {
  computeOperationId,
  DEFAULT_AI_TIMEOUT_MS,
  DEFAULT_MAX_AI_TIMEOUT_RETRIES,
  DEFAULT_MAX_ROUNDS,
  DEFAULT_MAX_SEND_RETRIES,
  BatchFailureEntry,
  FailureRepeatTracker,
  formatRoundLabel,
  hasRoundLimit,
  partitionRoundExecutionPipeline,
} from './turn-gate';
import {
  clampRetryCount,
  ClassifiedRetryDecision,
  classifySendFailure,
  classifySnapshotError,
  computeStreamActivityFingerprint,
  DEFAULT_POLL_ERROR_MAX_RETRIES,
  DEFAULT_REQUEST_RETRY_BASE_DELAY_MS,
  DEFAULT_RETRY_MAX_DELAY_MS,
  DEFAULT_SOFT_GENERATING_GRACE_RETRIES,
  DEFAULT_STREAM_RETRY_BASE_DELAY_MS,
  formatRetryDelayCompact,
  isFatalTabPollError,
  MAX_REQUEST_MAX_RETRIES,
  MAX_STREAM_MAX_RETRIES,
  StreamRetryStepResult,
  StreamRetryTracker,
} from './retry-policy';
import {
  AutonomousLoopGuard,
  consumePendingLoopGuardNudge,
  isReadOnlyAnalysisTask,
} from './loop-guard';
import { BackgroundJobReactor } from './job-reactor';
import {
  DriftRecoveryBudget,
  MAX_CAPABILITY_REFUSAL_AUTO_RETRIES,
  MissingEnvelopeReminderBudget,
} from './recovery-budget';
import {
  buildFileLockPauseReason,
  deduplicateFileLockEntries,
  FILE_LOCK_SKIP_MARKER,
  FileLockDecisionAction,
  FileLockEntry,
  formatLockDisplayPath,
  isUnknownRpcMethodError,
  normalizeLockRelPath,
  ParsedFileLockPair,
  parseFileLockError,
  PendingFileLockBatchState,
  PendingFileLockConflict,
  ResolveFileLockResult,
  stripCompanionFolderSessionSuffix,
} from './file-lock';
import { WorkerPoolStatus } from '../subagent/tab-pool';
import {
  buildCheckpointHandoffPrompt,
  buildCompactLogOutputPreview,
  cleanUserIntentPartText,
  compactTrackedResult,
  extractSubstantiveUserGoalFromMessages,
  formatCompactionLabel,
  getLastAssistantProse,
  isActiveAgentState,
  isMissingProtocolPause,
  isPureContinuationCue,
  isRefusalOrProtocolNoiseText,
  isSessionDegraded,
  isUnsentGcbDraftForRound,
  matchesGcbOutboundIdentity,
  resolvePlatformStatusLabel,
  resolveRecoveredOutboundPayload,
  SESSION_DEGRADATION_BYTES_THRESHOLD,
  SESSION_DEGRADATION_ROUND_THRESHOLD,
  SessionDegradationInfo,
} from './turn-helpers';

export {
  buildCheckpointHandoffPrompt,
  isActiveAgentState,
  isSessionDegraded,
  isUnsentGcbDraftForRound,
  matchesGcbOutboundIdentity,
  SESSION_DEGRADATION_BYTES_THRESHOLD,
  SESSION_DEGRADATION_ROUND_THRESHOLD,
};
export type { SessionDegradationInfo };

const MAX_PERSISTED_LOCK_BATCH_BYTES = 262_144;

export interface ResolveFileLockOptions {
  tabId?: number;
  isOwnerSessionActivelyRunning?: (ownerSessionId: string) => boolean;
  onOwnerSessionClosedFallback?: (ownerSessionId: string) => void;
}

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
  setApprovalPolicy?(policy: ApprovalPolicy): void;
  setSessionAllowAllApprovals?(enabled: boolean): void;
  hasPendingSubagentApproval(): PendingApprovalEntry | null;
  pendingSubagentApprovalCount(): number;
  hasPendingSubagentFileLock?(): PendingFileLockConflict | null;
  resolveSubagentFileLock?(
    subagentId: string,
    action: FileLockDecisionAction,
    options?: ResolveFileLockOptions,
  ): Promise<ResolveFileLockResult>;
  getSubagents(): SubagentSummaryRecord[];
  getPoolStatus(): WorkerPoolStatus;
  steerSubagent(subagentId: string, instruction: string): Promise<void>;
  stopSubagent(subagentId: string): Promise<void>;
  applySubagentWorktree(subagentId: string): Promise<string[]>;
  discardSubagentWorktree(subagentId: string): Promise<void>;
  notifyUserActivity(): void;
  stopAll(): Promise<void>;
  releaseIdleWorkersForBranchHandoff?(stillCurrent: () => boolean): Promise<boolean>;
  reset(): void;
}

export interface AgentRuntimeConfig {
  maxRounds?: number;
  /** Stream idle timeout per wait window in ms (default 300_000 / 5 min, resets on streaming/thought progress). */
  aiTimeoutMs?: number;
  /** Maximum automatic retries on model-reply idle timeout / transient stream error before user confirmation (default 6). */
  aiTimeoutMaxRetries?: number;
  /** Maximum automatic retries on transient outbound `adapter.send()` failures (default 4). */
  sendMaxRetries?: number;
  /** Maximum consecutive transient tab `snapshot()` poll errors tolerated during `WAIT_AI` (default 6). */
  pollErrorMaxRetries?: number;
  /** Initial exponential backoff delay in ms for timeout/stream retries (default 2000). */
  retryBaseDelayMs?: number;
  /** Upper delay cap in ms for exponential backoff (default 60_000). */
  retryMaxDelayMs?: number;
  /** Initial exponential backoff delay in ms for transient outbound `send()` retries (default 250). */
  sendRetryBaseDelayMs?: number;
  /** Number of initial silent-`generating` idle timeouts kept alive as a grace wait before Stop+Retry (default 1). */
  softGeneratingGraceRetries?: number;
  /** Settle wait in ms after clicking Stop before re-snapshotting and retrying (default 350). */
  stopSettleDelayMs?: number;
  /** Optional deterministic PRNG returning `[0, 1)` for backoff jitter tests. */
  retryRandomFn?: () => number;
  aiPollIntervalMs?: number;
  jobPollIntervalMs?: number;
  enforceVerificationBeforeDone?: boolean;
  approvalPolicy?: ApprovalPolicy;
  sessionAllowAllApprovals?: boolean;
  subagentContext?: SubagentRuntimeContext;
  mcpCatalog?: McpCatalogRegistry;
  /** V7 P1: Upload large (>16 KiB) tool result payloads as `.txt` attachments (default `true`). */
  largePayloadAsAttachment?: boolean;
  /** V7 P1: Byte threshold above which tool results switch to `.txt` attachment transport (default `16384`). */
  attachmentThresholdBytes?: number;
  /** Dedicated background worker tabs may replace a stale composer draft from a prior task. */
  dedicatedWorker?: boolean;
}

export interface ContinueConversationInput {
  userMessage: string;
  mode?: PermissionMode;
  approvalPolicy?: ApprovalPolicy;
  autoSend?: boolean;
  agentAllowedCommands?: string[];
  tabId?: number;
  workspaceId?: string;
  projectId?: string;
  projectNameOverride?: string;
  projectFolders?: ProjectFolderRef[];
  sendImmediately?: boolean;
  /** Optional freshly-captured page snapshot to avoid a redundant content-script IPC round-trip. */
  initialSnapshot?: ConversationSnapshot;
  /** When true, return right after `persistAndEmit()` so the caller can acknowledge UI immediately and trigger `confirmAndSendPending()` asynchronously. */
  deferOutboundSend?: boolean;
}

export type SteerDeliveryOutcome =
  | 'subagent'
  | 'interrupted'
  | 'injected'
  | 'continued'
  | 'noop';

export interface EditAndRerunMessageInput {
  originalText: string;
  newText: string;
  userTurnIndex: number;
  messageId?: string;
  domMessageKey?: string;
  mode?: PermissionMode;
  approvalPolicy?: ApprovalPolicy;
  autoSend?: boolean;
  agentAllowedCommands?: string[];
  tabId?: number;
  workspaceId?: string;
  projectId?: string;
  projectNameOverride?: string;
  projectFolders?: ProjectFolderRef[];
  images?: ComposerImageAttachment[];
  addedImages?: ComposerImageAttachment[];
  removedImageNames?: string[];
  imagesModified?: boolean;
  desiredModel?: PersistedModelSelection;
  modelChanged?: boolean;
  /** Allows returning `method: 'fresh-chat-required'` on Turn 0 when inline turn editor cannot edit images. */
  allowFreshChatFallback?: boolean;
}

export interface EditAndRerunMessageResult {
  checkpoint: TaskCheckpoint;
  method: 'native-edit' | 'composer-draft' | 'fresh-chat-required';
}

export interface SyncConversationHistoryInput {
  platform: WebModelPlatform;
  conversationKey: string;
  tabId: number;
  documentId: string;
  route?: string;
  conversationTitle?: string | null;
  workspaceId: string;
  accountKey?: string;
  projectName?: string;
  os?: string;
  mode?: PermissionMode;
  autoSend?: boolean;
  agentAllowedCommands?: string[];
  transcript?: ConversationTranscript | null;
  /** True only when the user explicitly clicks another thread in the sidebar. */
  allowSwitchFromPaused?: boolean;
}



export interface WorkerModel {
  desiredModel: PersistedModelSelection;
  requireModel?: boolean;
}

export interface StartTaskInput {
  workerModel?: WorkerModel;
  tabId: number;
  workspaceId: string;
  accountKey?: string;
  projectId?: string;
  projectNameOverride?: string;
  projectFolders?: ProjectFolderRef[];
  userTask: string;
  mode: PermissionMode;
  approvalPolicy?: ApprovalPolicy;
  autoSend: boolean;
  sessionIdOverride?: string;
  agentAllowedCommands?: string[];
  platform?: WebModelPlatform;
  inheritedModifiedFiles?: string[];
  inheritedTestStatus?: TaskCheckpoint['testStatus'];
  /** Optional freshly-captured page snapshot to avoid a redundant content-script IPC round-trip. */
  initialSnapshot?: ConversationSnapshot;
  /** Optional human-readable model label to record on the initial checkpoint in a single write. */
  initialModelLabel?: string;
  /** When true, return right after `persistAndEmit()` so the caller can acknowledge UI immediately and trigger `confirmAndSendPending()` asynchronously. */
  deferOutboundSend?: boolean;
}

type StateListener = (checkpoint: TaskCheckpoint | null) => void;



export class AgentRuntime {
  private current: TaskCheckpoint | null = null;
  private readonly listeners = new Set<StateListener>();
  private readonly failureTracker = new FailureRepeatTracker();
  private readonly prefetchCache = new SpeculativePrefetchCache();
  private currentTurnWaitStartedAtMs: number | null = null;
  private currentTurnTtftRecorded = false;
  private readonly loopGuard = new AutonomousLoopGuard();
  private readonly driftBudget = new DriftRecoveryBudget();
  private readonly missingEnvelopeBudget = new MissingEnvelopeReminderBudget();
  private readonly enforceVerificationBeforeDone: boolean;
  private readonly maxRounds: number;
  private approvalPolicy: ApprovalPolicy;
  private sessionAllowAllApprovals = false;
  private pendingApprovalAutoPolicy: ApprovalPolicy | 'session' | null = null;
  private followUpSeq = 0;
  private aiTimeoutMs: number;
  private aiTimeoutMaxRetries: number;
  private readonly sendMaxRetries: number;
  private readonly pollErrorMaxRetries: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly sendRetryBaseDelayMs: number;
  private readonly softGeneratingGraceRetries: number;
  private readonly stopSettleDelayMs: number;
  private readonly retryRandomFn?: () => number;
  private readonly streamRetryTracker: StreamRetryTracker;
  private readonly aiPollIntervalMs: number;
  private readonly jobPollIntervalMs: number;
  private readonly subagentContext?: SubagentRuntimeContext;
  private readonly dedicatedWorker: boolean;
  private workerModel?: WorkerModel;
  private mcpCatalog: McpCatalogRegistry;
  private readonly jobReactor: BackgroundJobReactor;
  private orchestrator: SubagentOrchestratorDelegate | null = null;
  private readonly mailboxQueue: string[] = [];

  private uiPanelConnected = true;
  private pauseRequested = false;
  private pausedByRouteSwitch = false;
  private pausedByUser = false;
  private stoppedByUser = false;
  private pausedByUiDisconnect = false;
  private liveReconcileInFlight = false;
  private lastCompletedTurnMissedEnvelope = false;
  private activeToolBatch = false;
  private activeSubagentWait = false;
  private activeJobWait = false;
  private stopRequested = false;
  private awaitingInitialRouteUpgrade = false;
  private needsHostRebind = false;
  private readonly boundFolderSessions = new Map<string, Promise<void>>();
  private activeJobTarget: { sessionId: string; workspaceId: string } | null = null;
  private consecutivePollErrors = 0;
  private transientErrorPollHits = 0;
  private unsentDraftPollHits = 0;
  private aiTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private aiRetryBackoffTimer: ReturnType<typeof setTimeout> | null = null;
  private aiRetryBackoffResolver: ((stillActive: boolean) => void) | null = null;
  private aiPollTimer: ReturnType<typeof setInterval> | null = null;
  private aiPollInFlight = false;
  private timeoutHandlingInFlight = false;
  private aiWaitEpoch = 0;
  private lastAiActivityAtMs = 0;
  private lastAiActivityFingerprint: string | null = null;
  private sendInFlight = false;
  /**
   * Monotonic run generation bumped by every explicit `stop()`. In-flight async work (outbound
   * send retries, local tool batches, background job waits) captures it at start and bails out once
   * it changes, so a stale pre-stop operation can never block, overwrite, or hijack a fresh
   * follow-up started right after Stop (where `stopRequested` has already been reset to false).
   */
  private runEpoch = 0;
  private sendInFlightEpoch = -1;
  private largePayloadAsAttachment = true;
  private attachmentThresholdBytes = ATTACHMENT_THRESHOLD_BYTES;
  private attachmentTransportDisabled = false;
  private observedComposerMaxChars: number | null = null;
  private pendingOutboundAttachment: { stubText: string; attachment: TextAttachmentPayload } | null = null;
  /**
   * Images attached to a steering/follow-up message. They are uploaded into the page composer
   * right before the outbound send (after any generation interrupt has settled), because uploads
   * made while the page is still generating get dropped by Gemini.
   */
  private pendingSteerImages: ComposerImageAttachment[] = [];
  /**
   * Screenshot images produced by tools (e.g. `browser_screenshot`) during the current round.
   * Attached as native image previews to the outbound tool-results turn so Gemini / AI Studio
   * can directly inspect the webpage visually alongside structured JSON metadata.
   */
  private pendingResultImages: ComposerImageAttachment[] = [];
  private pollCandidateSig: string | null = null;
  private pollCandidateHits = 0;
  private readonly ignoredPreEditSignatures = new Set<string>();
  private approvalResolver: ((decision: 'allow_once' | 'reject') => void) | null = null;
  private pendingFileLockBatch: PendingFileLockBatchState | null = null;
  private unsubscribeAdapter: (() => void) | null = null;
  private unsubscribeHostDisconnect: (() => void) | null = null;
  private activeFlowBatchInFlight = false;

  constructor(
    private readonly adapter: PlatformAdapter,
    private readonly host: ToolClient,
    private readonly store: CheckpointStore,
    config: AgentRuntimeConfig = {},
  ) {
    this.maxRounds =
      typeof config.maxRounds === 'number' && Number.isFinite(config.maxRounds) && config.maxRounds > 0
        ? Math.floor(config.maxRounds)
        : DEFAULT_MAX_ROUNDS;
    this.approvalPolicy = normalizeApprovalPolicy(config.approvalPolicy);
    this.sessionAllowAllApprovals = Boolean(config.sessionAllowAllApprovals);
    this.aiTimeoutMs =
      typeof config.aiTimeoutMs === 'number' && Number.isFinite(config.aiTimeoutMs) && config.aiTimeoutMs > 0
        ? config.aiTimeoutMs
        : DEFAULT_AI_TIMEOUT_MS;
    this.aiTimeoutMaxRetries = clampRetryCount(
      config.aiTimeoutMaxRetries,
      DEFAULT_MAX_AI_TIMEOUT_RETRIES,
      MAX_STREAM_MAX_RETRIES,
    );
    this.sendMaxRetries = clampRetryCount(
      config.sendMaxRetries,
      DEFAULT_MAX_SEND_RETRIES,
      MAX_REQUEST_MAX_RETRIES,
    );
    this.pollErrorMaxRetries = clampRetryCount(
      config.pollErrorMaxRetries,
      DEFAULT_POLL_ERROR_MAX_RETRIES,
      MAX_STREAM_MAX_RETRIES,
    );
    this.retryBaseDelayMs = Math.max(0, config.retryBaseDelayMs ?? DEFAULT_STREAM_RETRY_BASE_DELAY_MS);
    this.retryMaxDelayMs = Math.max(
      this.retryBaseDelayMs,
      config.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS,
    );
    this.sendRetryBaseDelayMs = Math.max(
      0,
      config.sendRetryBaseDelayMs ?? DEFAULT_REQUEST_RETRY_BASE_DELAY_MS,
    );
    this.softGeneratingGraceRetries = Math.max(
      0,
      Math.floor(config.softGeneratingGraceRetries ?? DEFAULT_SOFT_GENERATING_GRACE_RETRIES),
    );
    this.stopSettleDelayMs = Math.max(0, config.stopSettleDelayMs ?? 350);
    this.retryRandomFn = config.retryRandomFn;
    this.streamRetryTracker = new StreamRetryTracker(
      this.aiTimeoutMaxRetries,
      this.retryBaseDelayMs,
      this.retryMaxDelayMs,
      this.retryRandomFn,
    );
    this.aiPollIntervalMs = config.aiPollIntervalMs ?? 1500;
    this.jobPollIntervalMs = config.jobPollIntervalMs ?? 800;
    this.enforceVerificationBeforeDone = config.enforceVerificationBeforeDone ?? false;
    this.subagentContext = config.subagentContext;
    this.dedicatedWorker = config.dedicatedWorker === true;
    this.mcpCatalog = config.mcpCatalog ?? new McpCatalogRegistry();
    this.largePayloadAsAttachment = config.largePayloadAsAttachment !== false;
    this.attachmentThresholdBytes =
      typeof config.attachmentThresholdBytes === 'number' && config.attachmentThresholdBytes > 0
        ? Math.floor(config.attachmentThresholdBytes)
        : ATTACHMENT_THRESHOLD_BYTES;

    this.jobReactor = new BackgroundJobReactor(
      this.host,
      {
        onUpdate: (jobs) => {
          if (this.current) {
            const existing = this.current.backgroundJobs ?? [];
            const liveById = new Map(jobs.map((j) => [j.jobId, j]));
            const merged = existing.map((j) => liveById.get(j.jobId) ?? j);
            const seen = new Set(existing.map((j) => j.jobId));
            for (const j of jobs) {
              if (!seen.has(j.jobId)) merged.push(j);
            }
            this.current.backgroundJobs = merged;
            this.emit();
          }
        },
        onJobCompleted: (job, notification, testStatus) => {
          this.mailboxQueue.push(notification);
          if (this.current) {
            this.applyHostTestStatus(testStatus);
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

    this.unsubscribeHostDisconnect = this.host.onDisconnect((reason) => {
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
    const subLock = this.orchestrator.hasPendingSubagentFileLock?.() ?? null;
    const hasOwnLock = Boolean(
      this.pendingFileLockBatch ||
        (this.current.pendingFileLock && !this.current.pendingFileLock.sourceSubagentId),
    );
    if (!hasOwnLock) {
      this.current.pendingFileLock = subLock;
    }
    this.emit();
  }

  markNeedsHostRebind(): void {
    this.needsHostRebind = true;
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
    const tracked =
      this.jobReactor.getJob(jobId) ??
      this.current.backgroundJobs?.find((j) => j.jobId === jobId);
    await this.host
      .stopJob({
        sessionId: tracked?.sessionId ?? this.current.sessionId,
        workspaceId: tracked?.workspaceId ?? this.current.binding.workspaceId,
        jobId,
      })
      .catch(() => undefined);
    this.jobReactor.markStopped(jobId);
    if (this.current.backgroundJobs) {
      const rec = this.current.backgroundJobs.find((j) => j.jobId === jobId);
      if (rec && rec.status === 'running') {
        rec.status = 'stopped';
        rec.durationMs = Math.max(rec.durationMs, Date.now() - rec.startedAtMs);
        rec.statusMessage = '已手动终止';
      }
    }
    await this.persistAndEmit();
  }

  dispose(): void {
    this.clearAiTimer();
    void this.jobReactor.dispose();
    if (this.unsubscribeAdapter) {
      this.unsubscribeAdapter();
      this.unsubscribeAdapter = null;
    }
    if (this.unsubscribeHostDisconnect) {
      this.unsubscribeHostDisconnect();
      this.unsubscribeHostDisconnect = null;
    }
  }

  /**
   * Gracefully pauses this runtime when its bound browser tab is closed while another tab's
   * tasks may continue running. Releases this session's Host write leases, pending approvals,
   * background job pollers, and scoped subagents, while preserving `pendingOutboundText` so
   * the user can reopen the conversation from the shared database and resume later.
   */
  async handleBoundTabClosed(
    reason = '绑定标签页已关闭，任务已暂停，可在侧边栏重新打开该会话继续',
  ): Promise<void> {
    this.pauseRequested = true;
    this.pausedByRouteSwitch = false;
    this.pausedByUser = false;
    this.pausedByUiDisconnect = false;
    this.clearAiTimer();

    if (this.approvalResolver) {
      const resolve = this.approvalResolver;
      this.approvalResolver = null;
      resolve('reject');
    }

    await this.jobReactor.stopAll().catch(() => undefined);
    if (!this.subagentContext && this.orchestrator) {
      await this.orchestrator.stopAll().catch(() => undefined);
    }

    if (this.current) {
      const wasActive =
        isActiveAgentState(this.current.state) || this.current.state === 'STOPPING';
      const hadLiveSession =
        this.current.state !== 'COMPLETED' && this.current.state !== 'IDLE';
      if (hadLiveSession) {
        await this.host.closeSession(this.current.sessionId).catch(() => undefined);
        this.boundFolderSessions.clear();
        this.needsHostRebind = true;
      }
      if (wasActive || this.current.pendingApproval || this.current.sendingOutbound) {
        this.current.pendingApproval = null;
        this.current.approvalQueueCount = 0;
        this.current.sendingOutbound = false;
        this.current.aiTimeoutNextRetryAtMs = null;
        this.current.state = 'PAUSED';
        this.current.pauseReason = reason;
        this.current.currentActivity = reason;
        this.needsHostRebind = true;
        this.appendLog('info', reason);
        await this.persistAndEmit();
      }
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
      if (!this.pauseRequested) {
        this.pausedByUiDisconnect = true;
        this.pauseRequested = true;
      }
      this.appendLog('info', 'Side Panel 已关闭：当前批准操作完成后将暂停发送下一轮');
      void this.persistAndEmit();
    } else if (connected && this.pausedByUiDisconnect) {
      this.pausedByUiDisconnect = false;
      this.pauseRequested = false;
    }
  }

  private normalizeCheckpointRoundLimit(cp: TaskCheckpoint, minRound?: number): void {
    if (!hasRoundLimit(this.maxRounds)) {
      cp.maxRounds = 0;
      return;
    }
    if (!hasRoundLimit(cp.maxRounds)) {
      cp.maxRounds = this.maxRounds;
    }
    if (typeof minRound === 'number' && minRound > cp.maxRounds) {
      cp.maxRounds = minRound + this.maxRounds - 1;
    }
  }

  async recover(): Promise<TaskCheckpoint | null> {
    const saved = await this.store.loadLatestCheckpoint();
    if (!saved || isExternalNonWorkbenchCheckpoint(saved)) return null;
    const repairedMessages = repairLeakedDomUserMessages(saved.messages ?? []);
    if (repairedMessages.changed) {
      saved.messages = repairedMessages.messages;
    }
    this.current = saved;
    this.sessionAllowAllApprovals = Boolean(saved.sessionAllowAllApprovals);
    this.orchestrator?.setSessionAllowAllApprovals?.(this.sessionAllowAllApprovals);
    this.normalizeCheckpointRoundLimit(this.current);
    this.current.sendingOutbound = false;
    this.current.streamingThought = null;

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

    if (this.current.backgroundJobs && this.current.backgroundJobs.length > 0) {
      const liveJobIds = new Set(
        this.jobReactor
          .getJobs()
          .filter((j) => j.status === 'running')
          .map((j) => j.jobId),
      );
      for (const job of this.current.backgroundJobs) {
        if (job.status === 'running' && !liveJobIds.has(job.jobId)) {
          job.status = 'stopped';
          job.durationMs = Math.max(job.durationMs, Date.now() - job.startedAtMs);
          job.statusMessage = job.statusMessage ?? '扩展后台已重启，原后台命令已中断';
        }
      }
    }

    if (saved.state === 'COMPLETED' || saved.state === 'IDLE') {
      if (repairedMessages.changed) {
        await this.store.saveCheckpoint(this.current).catch(() => undefined);
      }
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

    const foundUnknown = await reconcileOperations(
      this.current.operations, this.host,
      (kind, summary, detail) => this.appendLog(kind, summary, detail),
      (name, item) => this.applyToolTestStatus(name, item),
    );
    if (foundUnknown) {
      await this.transitionToPaused(UNKNOWN_OPERATION_NOTICE);
    } else if (this.current.state !== 'COMPLETED' && this.current.state !== 'FAILED') {
      await this.transitionToPaused('已从检查点恢复任务状态，请确认会话绑定后继续');
    }

    return this.current;
  }

  async startTask(input: StartTaskInput): Promise<TaskCheckpoint> {
    this.workerModel = this.dedicatedWorker ? input.workerModel : undefined;
    this.runEpoch += 1;
    this.pendingSteerImages = [];
    this.pendingResultImages = [];
    const prevSessionId =
      this.current &&
      this.current.state !== 'COMPLETED' &&
      this.current.state !== 'IDLE' &&
      this.current.sessionId !== input.sessionIdOverride
        ? this.current.sessionId
        : null;
    if (prevSessionId) {
      await this.host.closeSession(prevSessionId).catch(() => undefined);
    }
    this.clearAiTimer();
    this.failureTracker.reset();
    this.loopGuard.reset();
    this.driftBudget.reset();
    this.missingEnvelopeBudget.reset();
    this.streamRetryTracker.reset();
    this.jobReactor.reset();
    this.mailboxQueue.splice(0);
    if (!this.subagentContext) {
      this.sessionAllowAllApprovals = false;
      if (this.orchestrator) {
        await this.orchestrator.stopAll();
        this.orchestrator.reset();
      }
    }
    this.pauseRequested = false;
    this.pausedByRouteSwitch = false;
    this.pausedByUser = false;
    this.stoppedByUser = false;
    this.pausedByUiDisconnect = false;
    this.lastCompletedTurnMissedEnvelope = false;
    this.activeToolBatch = false;
    this.pendingFileLockBatch = null;
    this.activeSubagentWait = false;
    this.activeJobWait = false;
    this.stopRequested = false;
    this.needsHostRebind = false;
    this.boundFolderSessions.clear();
    this.activeJobTarget = null;
    this.consecutivePollErrors = 0;
    this.unsentDraftPollHits = 0;
    this.ignoredPreEditSignatures.clear();

    const [hello, snap] = await Promise.all([
      this.host.hello(),
      input.initialSnapshot ? Promise.resolve(input.initialSnapshot) : this.adapter.snapshot(),
    ]);
    if (hello.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error(`Protocol version mismatch: Host=${hello.protocolVersion}`);
    }

    const sessionId =
      input.sessionIdOverride ??
      `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const requestId = 'r1';
    const platform: WebModelPlatform =
      input.platform ?? detectPlatformFromConversationKey(snap.conversationKey, 'gemini');
    const platformLabel = resolvePlatformStatusLabel(platform);

    const binding: ConversationBinding = {
      tabId: input.tabId,
      documentId: snap.documentId,
      conversationKey: snap.conversationKey,
      route: snap.route,
      workspaceId: input.workspaceId,
    };

    const [bound, mcpSnap] = await Promise.all([
      this.host.bindSession({
        sessionId,
        parentSessionId: this.subagentContext?.parentSessionId,
        workspaceId: input.workspaceId,
        mode: input.mode,
        scopePaths: this.subagentContext?.scopePaths,
        agentAllowedCommands: input.agentAllowedCommands,
        includeBootstrap: !this.subagentContext,
      }),
      !this.subagentContext && this.host.listMcpServers
        ? this.host.listMcpServers(input.workspaceId).catch(() => null)
        : Promise.resolve(null),
    ]);
    if (mcpSnap) {
      this.mcpCatalog.updateSnapshot(mcpSnap);
    }
    const readOnlyMcpOnly =
      input.mode === 'ask' ||
      this.subagentContext?.role === 'explore' ||
      this.subagentContext?.role === 'reviewer';
    const activeMcpTools = this.mcpCatalog.getActiveTools({ readOnlyOnly: readOnlyMcpOnly });

    const resolvedProjectName = input.projectNameOverride?.trim() || bound.projectName;
    const resolvedFolders =
      input.projectFolders && input.projectFolders.length > 0
        ? input.projectFolders.map((f) => ({ ...f }))
        : undefined;

    const initialPrompt = this.subagentContext
      ? buildSubagentTaskPrompt({
          session: sessionId,
          request: requestId,
          round: 1,
          projectName: resolvedProjectName,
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
          projectName: resolvedProjectName,
          ...(resolvedFolders && resolvedFolders.length > 1
            ? { projectFolders: resolvedFolders }
            : {}),
          os: hello.os,
          mode: input.mode,
          userTask: input.userTask,
          enableSubagents: Boolean(this.orchestrator),
          mcpTools: activeMcpTools,
          readOnlyMcpOnly,
          supportsCloudConnectors: getPlatformDescriptor(input.platform ?? 'gemini').capabilities
            .supportsCloudConnectors,
          bootstrap: bound.bootstrap,
        });

    if (input.approvalPolicy !== undefined) {
      this.approvalPolicy = normalizeApprovalPolicy(input.approvalPolicy);
    }

    const willAutoSend =
      input.autoSend && (this.uiPanelConnected || Boolean(this.subagentContext));

    const startNow = Date.now();
    const cleanInitialModelLabel = (input.initialModelLabel ?? '').replace(/\s+/g, ' ').trim();
    this.current = {
      sessionId,
      ...(input.accountKey ? { accountKey: input.accountKey } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      projectName: resolvedProjectName,
      ...(resolvedFolders ? { projectFolders: resolvedFolders } : {}),
      os: hello.os,
      platform,
      binding,
      mode: input.mode,
      approvalPolicy: this.approvalPolicy,
      ...(this.sessionAllowAllApprovals ? { sessionAllowAllApprovals: true } : {}),
      autoSend: input.autoSend,
      agentAllowedCommands: input.agentAllowedCommands,
      state: 'SEND_RESULT',
      round: 1,
      maxRounds: this.maxRounds,
      requestId,
      pendingOutboundText: initialPrompt,
      pendingNextRequestId: requestId,
      pendingNextRound: 1,
      sendingOutbound: willAutoSend,
      pendingApproval: null,
      approvalQueueCount: 0,
      pendingFileLock: null,
      activeJobId: null,
      operations: [],
      currentActivity: willAutoSend
        ? `初始任务提示词已生成，正在自动发送到 ${platformLabel}...`
        : `初始任务提示词已生成，等待确认发送到 ${platformLabel}`,
      phaseStartedAtMs: startNow,
      recentSummary: '已初始化任务与会话基线',
      modifiedFiles: input.inheritedModifiedFiles ? [...input.inheritedModifiedFiles] : [],
      testStatus: input.inheritedTestStatus ?? 'not_run',
      pauseReason: willAutoSend ? null : `待人工确认发送初始任务至 ${platformLabel}`,
      routeMismatchPaused: false,
      driftPaused: false,
      refusalPaused: false,
      consecutiveCapabilityRefusals: 0,
      platformBlockedPaused: false,
      aiQuestion: null,
      aiQuestionOptions: null,
      finalSummary: null,
      logs: [
        {
          timestampMs: startNow,
          round: 1,
          kind: 'info',
          summary: `绑定项目 ${bound.projectName}（通道：${platformLabel} · 模式：${input.mode.toUpperCase()}）`,
        },
      ],
      messages: [
        {
          id: `msg-u-${startNow.toString(36)}`,
          role: 'user',
          round: 1,
          timestampMs: startNow,
          parts: [{ kind: 'text', text: input.userTask }],
        },
      ],
      subagents: [],
      backgroundJobs: [],
      workerPoolStatus: this.orchestrator?.getPoolStatus(),
      streamingText: null,
      streamingThought: null,
      streamingInFence: false,
      steeringQueue: [],
      followUpQueue: [],
      waitBaselineCount: snap.assistantTurnCount,
      waitBaselineKey: snap.assistantMessageKey,
      lastProcessedTurnSignature: null,
      ...(cleanInitialModelLabel ? { activeModelLabel: cleanInitialModelLabel } : {}),
      startedAtMs: startNow,
      updatedAtMs: startNow,
    };

    this.adapter.markTurnBaseline(snap);
    await this.persistAndEmit();

    if (willAutoSend && !input.deferOutboundSend) {
      await this.confirmAndSendPending({ initialSnapshot: snap });
    }

    return this.current;
  }

  /**
   * Used by `followup_subagent` to continue an existing completed or paused subagent session
   * in its preserved conversation context without re-reading files from scratch.
   */
  async continueWithFollowup(followUpPrompt: string, workerModel?: WorkerModel): Promise<void> {
    const cp = this.current;
    if (!cp) return;
    if (this.dedicatedWorker) this.workerModel = workerModel;

    this.runEpoch += 1;
    this.pauseRequested = false;
    this.pausedByRouteSwitch = false;
    this.pausedByUser = false;
    this.stoppedByUser = false;
    this.pausedByUiDisconnect = false;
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
      includeBootstrap: false,
    });
    this.needsHostRebind = false;

    const nextRound = cp.round + 1;
    const nextReq = `r${nextRound}`;
    cp.finalSummary = null;
    cp.pauseReason = null;
    cp.routeMismatchPaused = false;
    cp.driftPaused = false;
    cp.refusalPaused = false;
    cp.consecutiveCapabilityRefusals = 0;
    cp.platformBlockedPaused = false;
    cp.platformBlockKind = null;
    cp.aiQuestion = null;
    cp.aiQuestionOptions = null;
    cp.pendingNextRound = nextRound;
    cp.pendingNextRequestId = nextReq;
    cp.pendingOutboundText = [
      `[主代理追加指令 · 请在当前上下文基础上继续执行]`,
      followUpPrompt.trim(),
      '',
      buildTurnProtocolFooter({
        session: cp.sessionId,
        request: nextReq,
        round: nextRound,
        label: '本轮标识',
      }),
    ].join('\n');
    const platformLabel = resolvePlatformStatusLabel(cp.platform);
    cp.state = 'SEND_RESULT';
    cp.sendingOutbound = true;
    cp.phaseStartedAtMs = Date.now();
    cp.currentActivity = `正在自动发送追加指令至 ${platformLabel}...`;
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
  async continueUserConversation(
    input: ContinueConversationInput,
    queued?: QueuedFollowUpMessage,
  ): Promise<TaskCheckpoint> {
    const cp = this.current;
    if (!cp) {
      throw new Error('当前无历史会话可继续，请直接发起新任务');
    }

    if (cp.pendingFollowUp) {
      throw new Error('请先核对并处理待发的排队消息，或停止当前任务');
    }
    const trimmed = input.userMessage.trim();
    if (!trimmed) {
      throw new Error('请输入要发送的消息内容');
    }

    this.clearAiTimer();
    this.failureTracker.reset();
    this.loopGuard.reset();
    this.driftBudget.reset();
    this.missingEnvelopeBudget.reset();
    this.resetAiRetryState(cp);
    this.pauseRequested = false;
    this.pausedByRouteSwitch = false;
    this.pausedByUser = false;
    this.stoppedByUser = false;
    this.pausedByUiDisconnect = false;
    this.stopRequested = false;
    this.consecutivePollErrors = 0;
    this.ignoredPreEditSignatures.clear();

    const previousEpoch = this.runEpoch;
    const snap = input.initialSnapshot ?? (await this.adapter.snapshot());
    if (this.current !== cp || this.runEpoch !== previousEpoch) return cp;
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
    if (input.approvalPolicy !== undefined) {
      this.approvalPolicy = normalizeApprovalPolicy(input.approvalPolicy);
      cp.approvalPolicy = this.approvalPolicy;
    }
    this.sessionAllowAllApprovals = Boolean(cp.sessionAllowAllApprovals);
    this.orchestrator?.setSessionAllowAllApprovals?.(this.sessionAllowAllApprovals);
    if (typeof input.autoSend === 'boolean') {
      cp.autoSend = input.autoSend;
    }
    if (input.agentAllowedCommands) {
      cp.agentAllowedCommands = input.agentAllowedCommands;
    }

    const continuationEpoch = ++this.runEpoch;
    const needsBootstrap = cp.protocolBootstrapped === false;
    const [bound, continueMcpSnap] = await Promise.all([
      this.host.bindSession({
        sessionId: cp.sessionId,
        parentSessionId: this.subagentContext?.parentSessionId,
        workspaceId: cp.binding.workspaceId,
        mode: cp.mode,
        scopePaths: this.subagentContext?.scopePaths,
        agentAllowedCommands: cp.agentAllowedCommands,
        includeBootstrap: needsBootstrap,
      }),
      needsBootstrap && !this.subagentContext && this.host.listMcpServers
        ? this.host.listMcpServers(cp.binding.workspaceId).catch(() => null)
        : Promise.resolve(null),
    ]);
    if (this.current !== cp || this.runEpoch !== continuationEpoch) return cp;
    if (queued && (cp.followUpQueue?.[0] !== queued || queued.text !== trimmed)) return cp;
    if (continueMcpSnap) {
      this.mcpCatalog.updateSnapshot(continueMcpSnap);
    }
    if (input.projectId) {
      cp.projectId = input.projectId;
    }
    if (input.projectFolders && input.projectFolders.length > 0) {
      cp.projectFolders = input.projectFolders.map((f) => ({ ...f }));
    }
    if (input.projectNameOverride?.trim()) {
      cp.projectName = input.projectNameOverride.trim();
    } else if (bound?.projectName && (!cp.projectId || !cp.projectName?.trim())) {
      cp.projectName = bound.projectName;
    }
    this.needsHostRebind = false;
    this.boundFolderSessions.clear();
    this.unsentDraftPollHits = 0;

    const nextRound = cp.round + 1;
    const nextReq = `r${nextRound}`;
    this.normalizeCheckpointRoundLimit(cp, nextRound);

    const priorMissedProtocol =
      isMissingProtocolPause(cp) || this.lastCompletedTurnMissedEnvelope;
    const rawLastSnapText = snap.gcbCodeBlocks.length === 0 ? snap.text : '';
    const priorWasRefusal =
      Boolean(cp.refusalPaused) ||
      (cp.consecutiveCapabilityRefusals ?? 0) > 0 ||
      isRefusalPauseReason(cp.pauseReason) ||
      isAnyModelCapabilityRefusal(rawLastSnapText);
    const activeUserTaskGoal = this.getActiveUserTaskIntentText(cp);
    const priorAssistantProse =
      getLastAssistantProse(cp) ||
      (!isAnyModelCapabilityRefusal(rawLastSnapText) ? rawLastSnapText : '');
    const needsMissingEnvelopeReminder =
      priorMissedProtocol ||
      priorWasRefusal ||
      (isPureContinuationCue(trimmed) &&
        snap.gcbCodeBlocks.length === 0 &&
        snap.text.trim().length > 0 &&
        !cp.finalSummary);

    const platformLabel = resolvePlatformStatusLabel(cp.platform);
    const priorFileLock = cp.pendingFileLock ?? null;
    const priorFileLockBatch = this.pendingFileLockBatch ?? priorFileLock?.batchState ?? null;
    this.lastCompletedTurnMissedEnvelope = false;
    cp.finalSummary = null;
    cp.pauseReason = null;
    cp.routeMismatchPaused = false;
    cp.driftPaused = false;
    cp.refusalPaused = false;
    cp.platformBlockedPaused = false;
    cp.platformBlockKind = null;
    cp.aiQuestion = null;
    cp.aiQuestionOptions = null;
    cp.pendingApproval = null;
    cp.pendingFileLock = null;
    delete cp.domSynthesized;
    this.pendingFileLockBatch = null;
    cp.pendingNextRound = nextRound;
    cp.pendingNextRequestId = nextReq;

    let lockContextNote = '';
    if (priorFileLock) {
      const lockedLabels = Array.from(new Set(priorFileLock.locks.map(formatLockDisplayPath)));
      if (priorFileLockBatch) {
        const partialMap = new Map<string, ToolResultItem>();
        for (const r of priorFileLockBatch.completedResults) {
          partialMap.set(r.id, r);
        }
        partialMap.set(priorFileLock.callId, {
          id: priorFileLock.callId,
          ok: false,
          error: {
            code: 'PATCH_CONFLICT',
            message: priorFileLock.rawMessage,
            retryable: false,
          },
        });
        const shownCalls = priorFileLockBatch.calls.filter((c) => partialMap.has(c.id));
        this.pushToolBatchAssistantMessage(
          cp,
          shownCalls,
          partialMap,
          priorFileLockBatch.spawnedGroups,
          priorFileLockBatch.assistantProse,
        );
      }
      const completedPart = priorFileLock.completedSummary
        ? `（该轮其余已完成：${priorFileLock.completedSummary}）`
        : '';
      lockContextNote = `${FILE_LOCK_SKIP_MARKER}\n上一轮对被并行会话锁定的文件（${lockedLabels.join('、')}）的修改已暂停且未写入${completedPart}。请按下方用户的最新指示继续处理，勿擅自反复重试锁定文件。\n\n`;
    }

    if (cp.protocolBootstrapped === false) {
      const readOnlyMcpOnly = cp.mode === 'ask';
      const activeMcpTools = this.mcpCatalog.getActiveTools({ readOnlyOnly: readOnlyMcpOnly });
      const bootstrapPrompt = buildInitialTaskPrompt({
        session: cp.sessionId,
        request: nextReq,
        round: nextRound,
        projectName: cp.projectName,
        os: cp.os || 'windows',
        mode: cp.mode,
        userTask: trimmed,
        enableSubagents: Boolean(this.orchestrator),
        mcpTools: activeMcpTools,
        readOnlyMcpOnly,
        supportsCloudConnectors: getPlatformDescriptor(cp.platform ?? 'gemini').capabilities
          .supportsCloudConnectors,
        bootstrap: bound.bootstrap,
      });
      cp.pendingOutboundText = `（请结合上方已有对话历史继续处理以下请求）\n${bootstrapPrompt}`;
      cp.protocolBootstrapped = true;
    } else if (priorWasRefusal) {
      const effectiveGoal =
        isPureContinuationCue(trimmed) && activeUserTaskGoal ? activeUserTaskGoal : trimmed;
      const hintedTools = inferHintedToolsFromProse(priorAssistantProse || effectiveGoal);
      cp.pendingOutboundText = [
        '[用户追问 · 请在当前会话上下文基础上继续]',
        trimmed,
        '',
        `[本轮标识] v=1 | session="${cp.sessionId}" | request="${nextReq}" | round=${nextRound}`,
        buildRefusalSafeRecoveryPrompt({
          session: cp.sessionId,
          request: nextReq,
          round: nextRound,
          projectName: cp.projectName,
          os: cp.os,
          mode: cp.mode,
          enableSubagents: !this.subagentContext,
          preferredTool: hintedTools[0],
          hintedTools,
          taskContext: effectiveGoal,
          recentProgress: priorAssistantProse,
          omitHeader: true,
          omitRoundIdentity: true,
        }),
      ].join('\n');
    } else if (needsMissingEnvelopeReminder) {
      const effectiveGoal =
        isPureContinuationCue(trimmed) && activeUserTaskGoal ? activeUserTaskGoal : trimmed;
      const hintedTools = inferHintedToolsFromProse(priorAssistantProse || effectiveGoal);
      const taskGoalLine =
        isPureContinuationCue(trimmed) && activeUserTaskGoal && activeUserTaskGoal !== trimmed
          ? `[当前任务目标] ${activeUserTaskGoal.replace(/\s+/g, ' ').trim().slice(0, 180)}`
          : '';
      cp.pendingOutboundText = [
        '[用户追问 · 请在当前会话上下文基础上继续]',
        trimmed,
        '',
        `[本轮标识] v=1 | session="${cp.sessionId}" | request="${nextReq}" | round=${nextRound}`,
        taskGoalLine,
        buildMissingEnvelopeGuidance(
          { session: cp.sessionId, request: nextReq, round: nextRound },
          hintedTools,
        ),
      ]
        .filter((line, idx) => line !== '' || idx === 2)
        .join('\n');
    } else {
      cp.pendingOutboundText = [
        '[用户追问 · 请在当前会话上下文基础上继续]',
        trimmed,
        '',
        buildTurnProtocolFooter({
          session: cp.sessionId,
          request: nextReq,
          round: nextRound,
          label: '本轮标识',
        }),
      ].join('\n');
    }
    if (lockContextNote && cp.pendingOutboundText) {
      cp.pendingOutboundText = `${lockContextNote}${cp.pendingOutboundText}`;
    }
    const shouldSendNow =
      input.sendImmediately ??
      (cp.autoSend && (this.uiPanelConnected || Boolean(this.subagentContext)));
    cp.state = 'SEND_RESULT';
    cp.sendingOutbound = shouldSendNow;
    cp.phaseStartedAtMs = Date.now();
    cp.currentActivity = shouldSendNow
      ? `已准备第 ${nextRound} 轮追问，正在发送到 ${platformLabel}...`
      : `已准备第 ${nextRound} 轮追问，等待确认发送到 ${platformLabel}`;
    cp.pauseReason = shouldSendNow
      ? null
      : `待人工确认发送第 ${nextRound} 轮追问至 ${platformLabel}`;
    this.pushMessage({
      id: `msg-u-${Date.now().toString(36)}`,
      role: 'user',
      round: nextRound,
      timestampMs: Date.now(),
      parts: [{ kind: 'text', text: trimmed }],
    });
    this.adapter.markTurnBaseline(snap);
    if (queued) {
      // Move the item and its attachments into the outbound record in a single checkpoint.
      cp.followUpQueue!.shift();
      cp.pendingFollowUp = {
        ...queued, state: 'ready', attachmentCount: queued.images?.length ?? 0,
      };
    }
    await this.persistAndEmit();

    if (this.current !== cp || this.runEpoch !== continuationEpoch) return cp;
    if (shouldSendNow && !input.deferOutboundSend) {
      await this.confirmAndSendPending({ initialSnapshot: snap });
    }

    return cp;
  }

  private isOwnReplaceableDraft(
    draft: string,
    cp: TaskCheckpoint,
    originalText: string,
    newText: string,
  ): boolean {
    const trimmed = draft.trim();
    if (!trimmed) return true;
    if (isSamePayloadText(trimmed, originalText) || isSamePayloadText(trimmed, newText)) {
      return true;
    }
    if (cp.pendingOutboundText && isSamePayloadText(trimmed, cp.pendingOutboundText)) {
      return true;
    }
    if (cp.sessionId && trimmed.includes(cp.sessionId)) {
      return true;
    }
    if ((cp.mergedSessionIds ?? []).some((id) => id && trimmed.includes(id))) {
      return true;
    }
    if (trimmed.startsWith('（请结合上方已有对话历史继续处理以下请求）')) {
      return true;
    }
    if (classifyDomUserTurn(trimmed).hasGcbWrapper) {
      return true;
    }
    const normOrig = normalizeComparablePayload(originalText);
    if (normOrig.length >= 6 && normalizeComparablePayload(trimmed).includes(normOrig)) {
      return true;
    }
    return false;
  }

  private async absorbConversationCheckpointIds(cp: TaskCheckpoint): Promise<void> {
    if (!cp.binding.conversationKey || cp.binding.conversationKey === 'conv:new') {
      return;
    }
    if (!this.store.loadCheckpointsForConversation) {
      return;
    }
    try {
      const stored = await this.store.loadCheckpointsForConversation(
        cp.platform ?? 'gemini',
        cp.binding.conversationKey,
      );
      if (stored.length <= 1) return;
      const mergedIds = new Set<string>(cp.mergedSessionIds ?? []);
      mergedIds.add(cp.sessionId);
      for (const item of stored) {
        mergedIds.add(item.sessionId);
        for (const prev of item.mergedSessionIds ?? []) {
          mergedIds.add(prev);
        }
      }
      cp.mergedSessionIds = Array.from(mergedIds);
    } catch {
      // Non-fatal: active checkpoint itself is still persisted
    }
  }

  private maybeClearIgnoredPreEditSignatures(snap: ConversationSnapshot, cp: TaskCheckpoint): void {
    if (this.ignoredPreEditSignatures.size === 0) return;
    if (snap.generating || snap.assistantTurnCount <= (cp.waitBaselineCount ?? 0)) {
      if (cp.lastProcessedTurnSignature && this.ignoredPreEditSignatures.has(cp.lastProcessedTurnSignature)) {
        cp.lastProcessedTurnSignature = null;
      }
      this.ignoredPreEditSignatures.clear();
    }
  }

  /**
   * Edits a historical (or still-unsent draft) user message in place, truncates any subsequent
   * turns from the Workbench timeline, and re-executes from that exact turn without ever appending
   * duplicate history cards.
   */
  async editAndRerunMessage(input: EditAndRerunMessageInput): Promise<EditAndRerunMessageResult> {
    const cp = this.current;
    if (!cp) {
      throw new Error('当前无历史会话可编辑，请直接在底部输入框发送新任务');
    }

    const trimmedNew = input.newText.trim();
    if (!trimmedNew) {
      throw new Error('请输入修改后的消息内容');
    }

    const platformLabel = resolvePlatformStatusLabel(cp.platform);

    // 1. Cleanly halt any active execution before inspecting or editing the page DOM.
    const wasActive = isActiveAgentState(cp.state);
    let stoppedGeneration = false;
    if (wasActive) {
      this.runEpoch += 1;
      this.clearAiTimer();
      this.pauseRequested = true;
      this.activeToolBatch = false;
      this.activeSubagentWait = false;
      this.activeJobWait = false;
      if (this.approvalResolver) {
        const resolve = this.approvalResolver;
        this.approvalResolver = null;
        resolve('reject');
      }
      await this.jobReactor.stopAll().catch(() => undefined);
      if (!this.subagentContext && this.orchestrator) {
        await this.orchestrator.stopAll().catch(() => undefined);
      }
      if (cp.activeJobId) {
        const jobTarget = this.activeJobTarget;
        await this.host
          .stopJob({
            sessionId: jobTarget?.sessionId ?? cp.sessionId,
            workspaceId: jobTarget?.workspaceId ?? cp.binding.workspaceId,
            jobId: cp.activeJobId,
          })
          .catch(() => undefined);
        cp.activeJobId = null;
        this.activeJobTarget = null;
      }
      if (cp.state === 'WAIT_AI') {
        stoppedGeneration = true;
        await this.adapter.stopGeneration().catch(() => undefined);
      }
    }

    let snap = await this.adapter.snapshot();
    if (snap.generating) {
      stoppedGeneration = true;
      await this.adapter.stopGeneration().catch(() => undefined);
      const stopDeadline = Date.now() + 1200;
      while (snap.generating && Date.now() < stopDeadline) {
        await new Promise((r) => setTimeout(r, 80));
        snap = await this.adapter.snapshot().catch(() => snap);
      }
    }

    if (
      cp.binding.conversationKey === 'conv:new' &&
      snap.documentId === cp.binding.documentId &&
      snap.conversationKey !== 'conv:new'
    ) {
      cp.binding.conversationKey = snap.conversationKey;
      cp.binding.route = snap.route;
      this.awaitingInitialRouteUpgrade = false;
    }

    if (snap.conversationKey !== cp.binding.conversationKey) {
      throw new Error(
        `当前页面会话 (${snap.conversationKey}) 与绑定会话 (${cp.binding.conversationKey}) 不一致，请先切回原会话后再编辑重试`,
      );
    }

    if (snap.documentId !== cp.binding.documentId) {
      if (snap.conversationKey === 'conv:new' && snap.userTurnCount > 0) {
        throw new Error('新会话页面已刷新，请点击「+ 新建会话」重新发起');
      }
      cp.binding.documentId = snap.documentId;
    }
    cp.binding.route = snap.route;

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
    if (input.approvalPolicy !== undefined) {
      this.approvalPolicy = normalizeApprovalPolicy(input.approvalPolicy);
      cp.approvalPolicy = this.approvalPolicy;
    }
    this.sessionAllowAllApprovals = Boolean(cp.sessionAllowAllApprovals);
    this.orchestrator?.setSessionAllowAllApprovals?.(this.sessionAllowAllApprovals);
    if (typeof input.autoSend === 'boolean') {
      cp.autoSend = input.autoSend;
    }
    if (input.agentAllowedCommands) {
      cp.agentAllowedCommands = input.agentAllowedCommands;
    }

    // 2. Locate exact target user message in checkpoint timeline.
    const messages = cp.messages ?? [];
    const realUserMsgIndices: number[] = [];
    for (let i = 0; i < messages.length; i += 1) {
      const m = messages[i]!;
      if (m.role === 'user' && m.parts.some((p) => p.kind === 'text')) {
        realUserMsgIndices.push(i);
      }
    }
    const extractPlainText = (m: ChatMessage): string =>
      m.parts
        .filter((p): p is { kind: 'text'; text: string } => p.kind === 'text')
        .map((p) => p.text.trim())
        .filter(Boolean)
        .join('\n\n')
        .trim();

    let targetMsgIdx = -1;
    if (input.messageId) {
      targetMsgIdx = realUserMsgIndices.find((idx) => messages[idx]!.id === input.messageId) ?? -1;
    }
    if (targetMsgIdx === -1 && input.domMessageKey) {
      targetMsgIdx =
        realUserMsgIndices.find((idx) => messages[idx]!.domMessageKey === input.domMessageKey) ?? -1;
    }
    if (
      targetMsgIdx === -1 &&
      input.userTurnIndex >= 0 &&
      input.userTurnIndex < realUserMsgIndices.length
    ) {
      targetMsgIdx = realUserMsgIndices[input.userTurnIndex]!;
    }
    if (targetMsgIdx === -1 && input.originalText.trim()) {
      const targetNorm = normalizeComparablePayload(input.originalText);
      const matching = realUserMsgIndices.filter(
        (idx) => normalizeComparablePayload(extractPlainText(messages[idx]!)) === targetNorm,
      );
      if (matching.length > 0) {
        const preferred = Math.max(0, Math.min(realUserMsgIndices.length - 1, input.userTurnIndex));
        targetMsgIdx = matching.reduce((best, cur) =>
          Math.abs(realUserMsgIndices.indexOf(cur) - preferred) <
          Math.abs(realUserMsgIndices.indexOf(best) - preferred)
            ? cur
            : best,
        );
      }
    }
    if (targetMsgIdx === -1) {
      throw new Error('未找到要编辑的历史消息，请刷新会话后重试');
    }

    const targetMsg = messages[targetMsgIdx]!;
    const rawOriginalText = extractPlainText(targetMsg) || input.originalText.trim();
    const targetUserPos = realUserMsgIndices.indexOf(targetMsgIdx);
    const hasAssistantAfterTarget = messages
      .slice(targetMsgIdx + 1)
      .some((m) => m.role === 'assistant');

    // 3. Inspect live page transcript to distinguish unsent composer drafts from already-sent DOM turns.
    const transcript = (await this.adapter.readTranscript?.().catch(() => null)) ?? null;
    const isRealDomUserTurn = (t: ConversationTranscript['turns'][number]): boolean => {
      if (t.role !== 'user') return false;
      const isInternal =
        typeof t.isInternalGcbEnvelope === 'boolean'
          ? t.isInternalGcbEnvelope
          : classifyDomUserTurn(t.rawText).isInternalGcbEnvelope;
      if (isInternal) return false;
      const clean = (
        t.extractedUserPrompt ??
        classifyDomUserTurn(t.rawText).extractedUserPrompt ??
        t.rawText
      ).trim();
      return clean.length > 0;
    };

    const knownSessionIds = new Set<string>([
      cp.sessionId,
      ...(cp.mergedSessionIds ?? []),
    ]);
    const extractGcbIdentityFromRaw = (
      raw: string | undefined | null,
    ): { sessionId: string; requestId: string; round: number } | null => {
      if (!raw) return null;
      const normalized = raw.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\u00A0/g, ' ');
      const markerMatch = normalized.match(
        /session\s*=\s*"([^"]+)"[\s|,;、]+request\s*=\s*"([^"]+)"[\s|,;、]+(?:整数\s*)?round\s*=\s*(\d+)/,
      );
      if (markerMatch) {
        const r = Number(markerMatch[3]);
        if (Number.isInteger(r) && r >= 1) {
          return { sessionId: markerMatch[1]!, requestId: markerMatch[2]!, round: r };
        }
      }
      const jsonMatch = normalized.match(
        /"session"\s*:\s*"([^"]+)"\s*,\s*"request"\s*:\s*"([^"]+)"\s*,\s*"round"\s*:\s*(\d+)/,
      );
      if (jsonMatch) {
        const r = Number(jsonMatch[3]);
        if (Number.isInteger(r) && r >= 1) {
          return { sessionId: jsonMatch[1]!, requestId: jsonMatch[2]!, round: r };
        }
      }
      return null;
    };

    const domTurns = transcript?.turns ?? [];
    const domRealUserTurns = domTurns.filter(isRealDomUserTurn);
    let lastDomAssistantIdx = -1;
    for (let i = domTurns.length - 1; i >= 0; i -= 1) {
      if (domTurns[i]!.role === 'assistant') {
        lastDomAssistantIdx = i;
        break;
      }
    }
    const domTailAfterLastDomAssistantCount = domTurns
      .slice(lastDomAssistantIdx + 1)
      .filter(isRealDomUserTurn).length;

    const targetOriginRound =
      Number.isFinite(targetMsg.originRound) && (targetMsg.originRound ?? 0) >= 1
        ? targetMsg.originRound!
        : Number.isFinite(targetMsg.round) && targetMsg.round >= 1
          ? targetMsg.round
          : null;

    const targetMatchedInDom = Boolean(
      (targetMsg.domMessageKey &&
        domRealUserTurns.some((t) => t.messageKey === targetMsg.domMessageKey)) ||
        (targetOriginRound !== null &&
          domRealUserTurns.some((t) => {
            const id = extractGcbIdentityFromRaw(t.rawText);
            return Boolean(id && knownSessionIds.has(id.sessionId) && id.round === targetOriginRound);
          })),
    );

    // A conversation only has zero sent user turns when NEITHER the page DOM (including virtualized
    // internal tool-result turns / assistant turns) NOR the checkpoint holds any prior sent turns.
    // Never treat a long virtualized chat whose visible DOM window only contains internal GCB
    // tool-result envelopes (`domTurns.length > 0 && domRealUserTurns.length === 0`) as empty!
    const hasAnyDomTurn =
      snap.userTurnCount > 0 || snap.assistantTurnCount > 0 || domTurns.length > 0;
    const hasAnyAssistantInCheckpoint = messages.some((m) => m.role === 'assistant');
    const hasZeroSentUserTurns = !hasAnyDomTurn && !hasAnyAssistantInCheckpoint;

    let lastAssistantMsgIdx = -1;
    for (let i = targetMsgIdx - 1; i >= 0; i -= 1) {
      if (messages[i]!.role === 'assistant') {
        lastAssistantMsgIdx = i;
        break;
      }
    }
    const tailUserMsgIndices = realUserMsgIndices.filter((idx) => idx > lastAssistantMsgIdx);
    const tailOffset = tailUserMsgIndices.indexOf(targetMsgIdx);

    // Anchor tail counting to the last checkpoint-recorded assistant in DOM so a partial
    // streaming assistant left behind by `stopGeneration()` doesn't misclassify a sent turn as unsent.
    let domTailRealUserCountForTarget = domTailAfterLastDomAssistantCount;
    if (!hasAssistantAfterTarget && transcript !== null) {
      if (lastAssistantMsgIdx === -1) {
        domTailRealUserCountForTarget = domRealUserTurns.length;
      } else {
        const lastCpAssistant = messages[lastAssistantMsgIdx]!;
        const candidateKeys = new Set<string>(
          [lastCpAssistant.domMessageKey, cp.waitBaselineKey].filter(
            (k): k is string => Boolean(k),
          ),
        );
        const lastCpAssistantRound =
          Number.isFinite(lastCpAssistant.originRound) && (lastCpAssistant.originRound ?? 0) >= 1
            ? lastCpAssistant.originRound!
            : Number.isFinite(lastCpAssistant.round) && lastCpAssistant.round >= 1
              ? lastCpAssistant.round
              : null;
        let matchedCpAssistantDomIdx = -1;
        for (let i = domTurns.length - 1; i >= 0; i -= 1) {
          const t = domTurns[i]!;
          if (t.role !== 'assistant') continue;
          if (t.messageKey && candidateKeys.has(t.messageKey)) {
            matchedCpAssistantDomIdx = i;
            break;
          }
          if (lastCpAssistantRound !== null) {
            const blocks = t.gcbCodeBlocks && t.gcbCodeBlocks.length > 0 ? t.gcbCodeBlocks : [t.rawText];
            if (
              blocks.some((blk) => {
                const id = extractGcbIdentityFromRaw(blk);
                return Boolean(
                  id && knownSessionIds.has(id.sessionId) && id.round === lastCpAssistantRound,
                );
              })
            ) {
              matchedCpAssistantDomIdx = i;
              break;
            }
          }
        }
        if (matchedCpAssistantDomIdx !== -1) {
          domTailRealUserCountForTarget = domTurns
            .slice(matchedCpAssistantDomIdx + 1)
            .filter(isRealDomUserTurn).length;
        }
      }
    }

    let isUnsent = false;
    let unsentCollapseStartIdx = targetMsgIdx;
    if (hasZeroSentUserTurns) {
      isUnsent = true;
      unsentCollapseStartIdx = 0;
    } else if (!hasAssistantAfterTarget && !targetMatchedInDom) {
      if (transcript !== null) {
        if (tailOffset >= domTailRealUserCountForTarget) {
          isUnsent = true;
          unsentCollapseStartIdx =
            tailUserMsgIndices[domTailRealUserCountForTarget] ?? targetMsgIdx;
        }
      } else if (
        Boolean(cp.pendingOutboundText) ||
        (snap.draft.length > 0 &&
          this.isOwnReplaceableDraft(snap.draft, cp, rawOriginalText, trimmedNew))
      ) {
        isUnsent = true;
        unsentCollapseStartIdx = targetMsgIdx;
      }
    }

    const domMaxGcbRound = hasZeroSentUserTurns
      ? 0
      : domTurns.reduce((maxR, t) => {
          const sources =
            t.role === 'user'
              ? [t.rawText]
              : t.gcbCodeBlocks && t.gcbCodeBlocks.length > 0
                ? t.gcbCodeBlocks
                : [t.rawText];
          let nextMax = maxR;
          for (const src of sources) {
            const id = extractGcbIdentityFromRaw(src);
            if (id && knownSessionIds.has(id.sessionId) && id.round > nextMax) {
              nextMax = id.round;
            }
          }
          return nextMax;
        }, 0);

    const preservedSteeringParts = targetMsg.parts.filter(
      (p): p is { kind: 'steering'; text: string } => p.kind === 'steering',
    );

    // 4A. Unsent turn (e.g. pending initial/follow-up draft still inside the composer or awaiting send):
    // Collapse any duplicate unsent user cards, overwrite our own draft in-place (preserving uploaded images), and send.
    if (isUnsent) {
      // In full-screen workbench the page composer is hidden, so any stale draft is simply overwritten (replaceDraft: true below).
      if (
        !snap.workbenchFull &&
        snap.draft.length > 0 &&
        !this.isOwnReplaceableDraft(snap.draft, cp, rawOriginalText, trimmedNew)
      ) {
        if (wasActive) {
          await this.transitionToPaused(
            '左侧输入框存在其他未发送草稿，请先清空或发送后再重新执行',
          );
        }
        throw new Error('左侧页面输入框包含其他未发送草稿，请先清空或发送后再重新执行');
      }
      const bound = await this.host.bindSession({
        sessionId: cp.sessionId,
        parentSessionId: this.subagentContext?.parentSessionId,
        workspaceId: cp.binding.workspaceId,
        mode: cp.mode,
        scopePaths: this.subagentContext?.scopePaths,
        agentAllowedCommands: cp.agentAllowedCommands,
        includeBootstrap: hasZeroSentUserTurns || cp.protocolBootstrapped === false,
      });
      if (bound?.projectName) {
        cp.projectName = bound.projectName;
      }
      this.needsHostRebind = false;

      const keptPrefix = hasZeroSentUserTurns ? [] : messages.slice(0, unsentCollapseStartIdx);
      const prevMaxRound = keptPrefix.reduce(
        (acc, m) => (m.role !== 'system' && Number.isFinite(m.round) && m.round > acc ? m.round : acc),
        0,
      );
      const effectivePrevRound = hasZeroSentUserTurns
        ? 0
        : Math.max(prevMaxRound, domMaxGcbRound);
      const targetRound = hasZeroSentUserTurns ? 1 : Math.max(1, effectivePrevRound + 1);
      const targetReq = `r${targetRound}`;
      this.normalizeCheckpointRoundLimit(cp, targetRound);

      let outboundText: string;
      if (hasZeroSentUserTurns || cp.protocolBootstrapped === false) {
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
        const prompt = buildInitialTaskPrompt({
          session: cp.sessionId,
          request: targetReq,
          round: targetRound,
          projectName: cp.projectName,
          os: cp.os || 'windows',
          mode: cp.mode,
          userTask: trimmedNew,
          enableSubagents: Boolean(this.orchestrator),
          mcpTools: activeMcpTools,
          readOnlyMcpOnly,
          supportsCloudConnectors: getPlatformDescriptor(cp.platform ?? 'gemini').capabilities
            .supportsCloudConnectors,
          bootstrap: bound.bootstrap,
        });
        outboundText = hasZeroSentUserTurns
          ? prompt
          : `（请结合上方已有对话历史继续处理以下请求）\n${prompt}`;
        cp.protocolBootstrapped = true;
      } else {
        outboundText = [
          '[用户追问 · 请在当前会话上下文基础上继续]',
          trimmedNew,
          '',
          buildTurnProtocolFooter({
            session: cp.sessionId,
            request: targetReq,
            round: targetRound,
            label: '本轮标识',
          }),
        ].join('\n');
      }

      const editedMsg: ChatMessage = {
        id: targetMsg.id,
        role: 'user',
        round: targetRound,
        originSessionId: cp.sessionId,
        originRound: targetRound,
        timestampMs: Date.now(),
        parts: [...preservedSteeringParts, { kind: 'text', text: trimmedNew }],
      };

      this.clearAiTimer();
      this.failureTracker.reset();
      this.loopGuard.reset();
      this.driftBudget.reset();
      this.missingEnvelopeBudget.reset();
      this.pauseRequested = false;
      this.pausedByRouteSwitch = false;
      this.pausedByUser = false;
      this.stoppedByUser = false;
      this.pausedByUiDisconnect = false;
      this.lastCompletedTurnMissedEnvelope = false;
      this.stopRequested = false;
      this.consecutivePollErrors = 0;
      this.unsentDraftPollHits = 0;
      this.pollCandidateSig = null;
      this.ignoredPreEditSignatures.clear();

      cp.messages = [...keptPrefix, editedMsg];
      cp.round = targetRound;
      cp.requestId = targetReq;
      cp.pendingOutboundText = outboundText;
      cp.pendingNextRound = targetRound;
      cp.pendingNextRequestId = targetReq;
      cp.pendingApproval = null;
      cp.approvalQueueCount = 0;
      cp.pendingFileLock = null;
      this.pendingFileLockBatch = null;
      cp.activeJobId = null;
      cp.operations = [];
      cp.steeringQueue = [];
      cp.finalSummary = null;
      cp.aiQuestion = null;
      cp.aiQuestionOptions = null;
      cp.pauseReason = null;
      cp.routeMismatchPaused = false;
      cp.driftPaused = false;
      cp.refusalPaused = false;
      cp.consecutiveCapabilityRefusals = 0;
      cp.platformBlockedPaused = false;
    cp.platformBlockKind = null;
      cp.nativeConfirmationPending = null;
      this.clearStreamingPreview(cp);
      cp.waitBaselineCount = snap.assistantTurnCount;
      cp.waitBaselineKey = snap.assistantMessageKey;
      cp.state = 'SEND_RESULT';
      cp.sendingOutbound = true;
      cp.phaseStartedAtMs = Date.now();
      cp.currentActivity = `已修正第 ${targetRound} 轮请求，正在重新发送到 ${platformLabel}...`;
      this.appendLog('info', `已原地修正未发送的第 ${targetRound} 轮请求并重新发送`);

      await this.absorbConversationCheckpointIds(cp);
      this.adapter.markTurnBaseline(snap);
      await this.persistAndEmit();

      if (
        this.adapter.syncComposerImages &&
        (input.imagesModified || (input.images && input.images.length > 0))
      ) {
        await this.adapter.syncComposerImages({
          images: input.images ?? [],
          ...(input.addedImages ? { addedImages: input.addedImages } : {}),
          ...(input.removedImageNames ? { removedImageNames: input.removedImageNames } : {}),
          ...(input.imagesModified ? { imagesModified: true } : {}),
        });
      }

      await this.confirmAndSendPending({
        allowDocumentRebind: true,
        tabId: input.tabId,
        replaceDraft: true,
        ...(input.desiredModel ? { desiredModel: input.desiredModel } : {}),
      });

      return { checkpoint: this.current!, method: 'composer-draft' };
    }

    // 4B. Already-sent turn in page DOM: perform native in-place edit without ever falling back to appending a duplicate card.
    if (!this.adapter.editUserTurn) {
      throw new Error('当前通道适配器不支持原地编辑历史消息');
    }

    let domUserTurnIndex = targetUserPos;
    let totalSentUserMsgs = Math.max(targetUserPos + 1, realUserMsgIndices.length);
    if (transcript !== null) {
      let globalLastAssistantIdx = -1;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        if (messages[i]!.role === 'assistant') {
          globalLastAssistantIdx = i;
          break;
        }
      }
      const globalTailUserCount = realUserMsgIndices.filter(
        (idx) => idx > globalLastAssistantIdx,
      ).length;
      const unsentTailCount = Math.max(
        0,
        globalTailUserCount - domTailAfterLastDomAssistantCount,
      );
      totalSentUserMsgs = Math.max(targetUserPos + 1, realUserMsgIndices.length - unsentTailCount);
      if (domRealUserTurns.length < totalSentUserMsgs) {
        // Keep negative shifted indices negative so scrolled-out earlier turns never silently
        // clamp to index 0 and overwrite an unrelated visible turn.
        domUserTurnIndex = domRealUserTurns.length - (totalSentUserMsgs - targetUserPos);
      }
    }

    const normOriginalForUniqueness = normalizeComparablePayload(rawOriginalText);
    const sameTextUserCount = normOriginalForUniqueness
      ? realUserMsgIndices.filter(
          (idx) =>
            normalizeComparablePayload(extractPlainText(messages[idx]!)) ===
            normOriginalForUniqueness,
        ).length
      : 0;
    const isUniqueOriginalText = sameTextUserCount === 1;
    const prevUserText =
      targetUserPos > 0 ? extractPlainText(messages[realUserMsgIndices[targetUserPos - 1]!]!) : '';
    const nextUserText =
      targetUserPos + 1 < realUserMsgIndices.length
        ? extractPlainText(messages[realUserMsgIndices[targetUserPos + 1]!]!)
        : '';

    const keptPrefix = messages.slice(0, targetMsgIdx);
    const prevPrefixMaxRound = keptPrefix.reduce(
      (acc, m) => (m.role !== 'system' && Number.isFinite(m.round) && m.round > acc ? m.round : acc),
      0,
    );
    const minExpectedRound = prevPrefixMaxRound + 1;
    const preferredTargetRound = Math.max(
      minExpectedRound,
      Number.isFinite(targetMsg.round) && targetMsg.round >= 1 ? targetMsg.round : 1,
    );

    const editResult = await this.adapter.editUserTurn({
      originalText: rawOriginalText,
      newText: trimmedNew,
      userTurnIndex: domUserTurnIndex,
      absoluteUserTurnIndex: targetUserPos,
      totalSentUserTurns: totalSentUserMsgs,
      isUniqueOriginalText,
      ...(prevUserText ? { prevUserText } : {}),
      ...(nextUserText ? { nextUserText } : {}),
      domMessageKey: targetMsg.domMessageKey ?? input.domMessageKey,
      targetSessionId: cp.sessionId,
      targetRound: preferredTargetRound,
      targetRequestId: `r${preferredTargetRound}`,
      expectedGcbSessionId: targetMsg.originSessionId ?? cp.sessionId,
      knownGcbSessionIds: Array.from(knownSessionIds),
      ...(targetOriginRound !== null ? { expectedGcbRound: targetOriginRound } : {}),
      ...(input.desiredModel ? { desiredModel: input.desiredModel } : {}),
      ...(input.modelChanged ? { modelChanged: true } : {}),
      ...(input.images ? { images: input.images } : {}),
      ...(input.addedImages ? { addedImages: input.addedImages } : {}),
      ...(input.removedImageNames ? { removedImageNames: input.removedImageNames } : {}),
      ...(input.imagesModified ? { imagesModified: true } : {}),
    });

    if (editResult.method !== 'native-edit') {
      if (editResult.imagesUnsupportedInInlineEditor) {
        const isFirstUserTurn = targetUserPos === 0;
        if (isFirstUserTurn && input.allowFreshChatFallback) {
          return { checkpoint: cp, method: 'fresh-chat-required' };
        }
        const detailReason =
          input.addedImages && input.addedImages.length > 0
            ? `左侧 ${platformLabel} 页面的历史追问原地编辑不支持新增图片${isFirstUserTurn ? '' : '（仅首条消息可自动重开新对话附带图片）'}；请移除新增图片后重试，或在底部输入框直接附带图片发送`
            : `左侧 ${platformLabel} 页面的历史追问原地编辑不支持移除已发送图片${isFirstUserTurn ? '' : '（仅首条消息可自动重开新对话替换图片）'}；请保留原图仅修改文字/模型，或在底部输入框重新发送`;
        if (stoppedGeneration || wasActive) {
          await this.transitionToPaused(`未能原地编辑消息：${detailReason}`);
        }
        throw new Error(detailReason);
      }
      const reason =
        editResult.reason ??
        `未能在左侧 ${platformLabel} 页面找到该消息的「编辑」按钮（不会重复追加历史卡片）`;
      if (stoppedGeneration || wasActive) {
        await this.transitionToPaused(`未能原地编辑消息：${reason}`);
      }
      throw new Error(reason);
    }

    const bound = await this.host.bindSession({
      sessionId: cp.sessionId,
      parentSessionId: this.subagentContext?.parentSessionId,
      workspaceId: cp.binding.workspaceId,
      mode: cp.mode,
      scopePaths: this.subagentContext?.scopePaths,
      agentAllowedCommands: cp.agentAllowedCommands,
      includeBootstrap: false,
    });
    if (input.projectId) {
      cp.projectId = input.projectId;
    }
    if (input.projectFolders && input.projectFolders.length > 0) {
      cp.projectFolders = input.projectFolders.map((f) => ({ ...f }));
    }
    if (input.projectNameOverride?.trim()) {
      cp.projectName = input.projectNameOverride.trim();
    } else if (bound?.projectName && (!cp.projectId || !cp.projectName?.trim())) {
      cp.projectName = bound.projectName;
    }
    this.needsHostRebind = false;
    this.boundFolderSessions.clear();

    const targetRound =
      editResult.gcbIdentity && editResult.gcbIdentity.round >= minExpectedRound
        ? editResult.gcbIdentity.round
        : preferredTargetRound;
    const targetReq =
      editResult.gcbIdentity && editResult.gcbIdentity.round >= minExpectedRound
        ? editResult.gcbIdentity.requestId
        : `r${targetRound}`;
    this.normalizeCheckpointRoundLimit(cp, targetRound);

    const editedMsg: ChatMessage = {
      id: targetMsg.id,
      role: 'user',
      round: targetRound,
      originSessionId: cp.sessionId,
      originRound: targetRound,
      timestampMs: Date.now(),
      domMessageKey: editResult.editedDomMessageKey,
      parts: [...preservedSteeringParts, { kind: 'text', text: trimmedNew }],
    };

    this.clearAiTimer();
    this.failureTracker.reset();
    this.loopGuard.reset();
    this.driftBudget.reset();
    this.missingEnvelopeBudget.reset();
    this.resetAiRetryState(cp);
    this.pauseRequested = false;
    this.pausedByRouteSwitch = false;
    this.pausedByUser = false;
    this.stoppedByUser = false;
    this.pausedByUiDisconnect = false;
    this.stopRequested = false;
    this.consecutivePollErrors = 0;
    this.unsentDraftPollHits = 0;
    this.pollCandidateSig = null;
    this.ignoredPreEditSignatures.clear();
    const preEditSnapSig =
      snap.text.length > 0 && snap.assistantTurnCount > (editResult.baselineAssistantCount ?? 0)
        ? this.computeTurnSignature(snap)
        : null;
    if (preEditSnapSig) {
      this.ignoredPreEditSignatures.add(preEditSnapSig);
    }
    if (editResult.replacedAssistantSignature) {
      this.ignoredPreEditSignatures.add(editResult.replacedAssistantSignature);
    }
    if (editResult.preEditTailSignature) {
      this.ignoredPreEditSignatures.add(editResult.preEditTailSignature);
    }

    cp.messages = [...keptPrefix, editedMsg];
    cp.round = targetRound;
    cp.requestId = targetReq;
    if (editResult.gcbIdentity) {
      cp.protocolBootstrapped = true;
    }
    cp.pendingOutboundText = null;
    cp.pendingNextRound = null;
    cp.pendingNextRequestId = null;
    cp.pendingApproval = null;
    cp.approvalQueueCount = 0;
    cp.pendingFileLock = null;
    this.pendingFileLockBatch = null;
    cp.activeJobId = null;
    cp.operations = [];
    cp.steeringQueue = [];
    cp.finalSummary = null;
    cp.aiQuestion = null;
    cp.aiQuestionOptions = null;
    cp.pauseReason = null;
    cp.routeMismatchPaused = false;
    cp.driftPaused = false;
    cp.refusalPaused = false;
    cp.consecutiveCapabilityRefusals = 0;
    cp.platformBlockedPaused = false;
    cp.platformBlockKind = null;
    cp.nativeConfirmationPending = null;
    this.clearStreamingPreview(cp);
    cp.waitBaselineCount = editResult.baselineAssistantCount ?? 0;
    cp.waitBaselineKey = editResult.baselineAssistantKey ?? null;
    cp.lastProcessedTurnSignature =
      editResult.replacedAssistantSignature ??
      editResult.preEditTailSignature ??
      preEditSnapSig ??
      null;
    cp.state = 'WAIT_AI';
    cp.phaseStartedAtMs = Date.now();
    cp.currentActivity = `已在 ${platformLabel} 原地修正第 ${targetRound} 轮请求，正在等待重新生成回复...`;
    this.appendLog(
      'info',
      `已原地编辑第 ${targetRound} 轮请求 (${targetReq}) 并从此处重新执行，已截断后续旧消息`,
    );

    const wasNewConversation = cp.binding.conversationKey === 'conv:new';
    if (wasNewConversation) {
      this.awaitingInitialRouteUpgrade = true;
    }

    await this.absorbConversationCheckpointIds(cp);
    await this.persistAndEmit();

    const postSnap = await this.adapter.snapshot().catch(() => null);
    if (postSnap) {
      this.maybeClearIgnoredPreEditSignatures(postSnap, cp);
      if (wasNewConversation && postSnap.conversationKey !== 'conv:new') {
        cp.binding.conversationKey = postSnap.conversationKey;
        cp.binding.route = postSnap.route;
        this.awaitingInitialRouteUpgrade = false;
        await this.persistAndEmit();
      } else if (postSnap.conversationKey === cp.binding.conversationKey) {
        cp.binding.route = postSnap.route;
      }
      if (this.isNewCompletedSnapshot(postSnap, cp)) {
        cp.lastProcessedTurnSignature = this.computeTurnSignature(postSnap);
        this.ignoredPreEditSignatures.clear();
        await this.processCompletedTurn(
          postSnap.text,
          postSnap.assistantMessageKey,
          postSnap.gcbCodeBlocks,
          postSnap.displayProse,
        );
        return { checkpoint: this.current!, method: 'native-edit' };
      }
    }

    this.resetAiRetryState(cp);
    this.armAiTimeout(postSnap ?? undefined);
    return { checkpoint: this.current!, method: 'native-edit' };
  }

  private hasLiveWorkForBranchHandoff(cp: TaskCheckpoint): boolean {
    const isLiveSubagent = (sub: SubagentSummaryRecord) =>
      sub.status === 'running' || sub.status === 'queued' || sub.status === 'waiting_approval';
    return Boolean(
      this.isWorkbenchRunningLocalCommands(cp) ||
      cp.pauseReason?.startsWith('分支交接未能确认原会话停止') ||
      this.pendingFileLockBatch ||
      cp.activeJobId ||
      this.jobReactor.hasRunningJobs() ||
      cp.backgroundJobs?.some((job) => job.status === 'running') ||
      cp.subagents?.some(isLiveSubagent) ||
      this.orchestrator?.getSubagents().some(isLiveSubagent) ||
      this.orchestrator?.hasPendingSubagentApproval() ||
      this.orchestrator?.hasPendingSubagentFileLock?.(),
    );
  }

  private async stopLiveWorkForBranchHandoff(cp: TaskCheckpoint): Promise<boolean> {
    // Never switch while an uninterruptible send or tool call is still in flight.
    if (this.isSendActive() || (this.activeToolBatch && !this.approvalResolver)) return false;
    const isLive = (sub: SubagentSummaryRecord) =>
      sub.status === 'running' || sub.status === 'queued' || sub.status === 'waiting_approval';
    if (cp.subagents?.some(isLive) || this.orchestrator?.getSubagents().some(isLive) ||
        this.orchestrator?.hasPendingSubagentApproval() || this.orchestrator?.hasPendingSubagentFileLock?.()) {
      return false;
    }
    const epoch = ++this.runEpoch;
    this.stopRequested = true;
    this.pauseRequested = true;
    this.clearAiTimer();
    cp.state = 'STOPPING';
    const stillStopping = () =>
      this.current === cp && this.runEpoch === epoch && this.stopRequested && cp.state === 'STOPPING';

    const resolve = this.approvalResolver;
    this.approvalResolver = null;
    resolve?.('reject');

    try {
      // Stop known jobs under their original session/workspace, not the newly viewed branch.
      const jobs = new Map<string, { sessionId: string; workspaceId: string; jobId: string }>();
      for (const job of [...(cp.backgroundJobs ?? []), ...this.jobReactor.getJobs()]) {
        if (job.status === 'running') {
          jobs.set(job.jobId, { sessionId: job.sessionId, workspaceId: job.workspaceId, jobId: job.jobId });
        }
      }
      if (cp.activeJobId && !jobs.has(cp.activeJobId)) {
        jobs.set(cp.activeJobId, {
          ...(this.activeJobTarget ?? { sessionId: cp.sessionId, workspaceId: cp.binding.workspaceId }),
          jobId: cp.activeJobId,
        });
      }
      for (const job of jobs.values()) {
        if (!stillStopping()) return false;
        const result = await this.host.stopJob(job);
        if (!stillStopping()) return false;
        if (result.stopped !== true) throw new Error('后台作业尚未确认停止');
        this.jobReactor.markStopped(job.jobId);
        const record = cp.backgroundJobs?.find((item) => item.jobId === job.jobId);
        if (record?.status === 'running') {
          record.status = 'stopped';
          record.durationMs = Math.max(record.durationMs, Date.now() - record.startedAtMs);
          record.statusMessage = '分支交接：已停止';
        }
        if (cp.activeJobId === job.jobId) cp.activeJobId = null;
      }
      this.activeJobTarget = null;

      // Queued/starting children can acquire a worker after stopSubagent returns.
      // Refuse until the orchestrator can prove it is quiescent instead of abandoning them.
      if (this.orchestrator?.getSubagents().length) {
        if (!this.orchestrator.releaseIdleWorkersForBranchHandoff ||
            !(await this.orchestrator.releaseIdleWorkersForBranchHandoff(stillStopping))) {
          throw new Error('子代理仍在运行或等待启动，请先停止子代理后重试');
        }
        if (!stillStopping()) return false;
        this.syncSubagentSnapshot();
      }
      if (cp.subagents?.some((sub) => sub.status === 'running' ||
          sub.status === 'queued' || sub.status === 'waiting_approval')) {
        throw new Error('原会话仍有未确认状态的子代理');
      }

      await this.host.closeSession(cp.sessionId);
      if (!stillStopping()) return false;
      this.boundFolderSessions.clear();
      this.needsHostRebind = true;
      cp.pendingApproval = null;
      cp.approvalQueueCount = 0;
      cp.pendingFileLock = null;
      this.pendingFileLockBatch = null;
      cp.sendingOutbound = false;
      cp.pendingOutboundText = null;
      cp.lastSubmittedOutboundText = null;
      cp.aiTimeoutNextRetryAtMs = null;
      cp.state = 'PAUSED';
      cp.pauseReason = '原会话已停止，分支交接后可返回原会话继续';
      cp.currentActivity = cp.pauseReason;
      await this.persistAndEmit();
      return this.current === cp && this.runEpoch === epoch && this.stopRequested;
    } catch (err) {
      if (this.current === cp && this.runEpoch === epoch && this.stopRequested &&
          (cp.state === 'STOPPING' || cp.state === 'PAUSED')) {
        cp.state = 'PAUSED';
        cp.pauseReason = `分支交接未能确认原会话停止：${err instanceof Error ? err.message : String(err)}`;
        cp.currentActivity = cp.pauseReason;
        await this.persistAndEmit();
      }
      return false;
    }
  }

  /**
   * Adopts a checkpoint forked from a native "branch conversation" action (the branched page already
   * holds the source history), so the Workbench keeps the inherited timeline and round numbering
   * instead of restarting at round 1.
   *
   * While the previous (source) task in this runtime still owns live work (background jobs, subagents,
   * a pending approval or an in-flight tool batch), passive adoption is refused. When the user
   * explicitly sends in the branch (`stopLiveWork: true`), safely stoppable work is stopped and the
   * source task is persisted as `PAUSED` under its own session. Unsettled child agents or tool
   * calls must be stopped first; handoff must not abandon them or discard their worktrees.
   */
  async adoptForkedCheckpoint(
    fork: TaskCheckpoint,
    opts?: { stopLiveWork?: boolean },
  ): Promise<boolean> {
    if (this.subagentContext) return false;
    const cur = this.current;
    if (cur && (isActiveAgentState(cur.state) || cur.state === 'STOPPING')) return false;
    if (cur && this.hasLiveWorkForBranchHandoff(cur)) {
      if (!opts?.stopLiveWork) return false;
      if (!(await this.stopLiveWorkForBranchHandoff(cur))) return false;
      if (this.current !== cur || isActiveAgentState(cur.state) ||
          this.hasLiveWorkForBranchHandoff(cur)) return false;
    }

    if (this.orchestrator?.getSubagents().length) {
      const epoch = this.runEpoch;
      const stillCurrent = () => this.current === cur && this.runEpoch === epoch &&
        (!cur || (!isActiveAgentState(cur.state) && !this.hasLiveWorkForBranchHandoff(cur)));
      if (!this.orchestrator.releaseIdleWorkersForBranchHandoff ||
          !(await this.orchestrator.releaseIdleWorkersForBranchHandoff(stillCurrent)) ||
          !stillCurrent()) return false;
    }
    this.runEpoch += 1;
    this.clearAiTimer();
    this.jobReactor.reset();
    this.orchestrator?.reset();
    this.mailboxQueue.splice(0);
    this.pendingOutboundAttachment = null;
    this.pendingSteerImages = [];
    this.pendingResultImages = [];
    this.streamRetryTracker.reset();
    this.awaitingInitialRouteUpgrade = false;
    this.pollCandidateSig = null;
    this.pauseRequested = false;
    this.pausedByRouteSwitch = false;
    this.pausedByUser = false;
    this.stoppedByUser = false;
    this.pausedByUiDisconnect = false;
    this.lastCompletedTurnMissedEnvelope = false;
    this.activeToolBatch = false;
    this.pendingFileLockBatch = null;
    this.activeSubagentWait = false;
    this.activeJobWait = false;
    this.stopRequested = false;
    this.boundFolderSessions.clear();
    this.activeJobTarget = null;
    this.consecutivePollErrors = 0;
    this.unsentDraftPollHits = 0;
    this.ignoredPreEditSignatures.clear();
    this.needsHostRebind = true;

    this.normalizeCheckpointRoundLimit(fork, fork.round);
    this.sessionAllowAllApprovals = Boolean(fork.sessionAllowAllApprovals);
    this.orchestrator?.setSessionAllowAllApprovals?.(this.sessionAllowAllApprovals);
    this.current = fork;
    this.appendLog(
      'info',
      `检测到原生分支会话：已继承原会话 ${fork.forkedFromConversationKey ?? ''} 的历史（截至第 ${fork.round} 轮），后续从第 ${fork.round + 1} 轮继续`,
    );
    await this.persistAndEmit();
    return true;
  }

  async resetSession(): Promise<void> {
    if (this.current && this.current.state !== 'COMPLETED' && this.current.state !== 'IDLE') {
      await this.stop();
    } else {
      this.clearAiTimer();
      await this.jobReactor.stopAll().catch(() => undefined);
    }
    this.current = null;
    this.sessionAllowAllApprovals = false;
    this.orchestrator?.setSessionAllowAllApprovals?.(false);
    this.pendingSteerImages = [];
    this.pendingResultImages = [];
    this.streamRetryTracker.reset();
    this.awaitingInitialRouteUpgrade = false;
    this.pollCandidateSig = null;
    this.pauseRequested = false;
    this.pausedByRouteSwitch = false;
    this.pausedByUser = false;
    this.stoppedByUser = false;
    this.pausedByUiDisconnect = false;
    this.lastCompletedTurnMissedEnvelope = false;
    this.activeToolBatch = false;
    this.pendingFileLockBatch = null;
    this.activeSubagentWait = false;
    this.activeJobWait = false;
    this.stopRequested = false;
    this.needsHostRebind = false;
    this.boundFolderSessions.clear();
    this.activeJobTarget = null;
    this.consecutivePollErrors = 0;
    this.unsentDraftPollHits = 0;
    this.ignoredPreEditSignatures.clear();
    if (this.store.clearLatestPointer) {
      await this.store.clearLatestPointer().catch(() => undefined);
    } else {
      await this.store.clearAll().catch(() => undefined);
    }
    this.emit();
  }

  async setConversationTitle(
    platform: WebModelPlatform,
    conversationKey: string,
    newTitle: string,
  ): Promise<void> {
    const cleaned = newTitle.replace(/\s+/g, ' ').trim().slice(0, 160);
    if (!cleaned) return;
    if (this.store.loadCheckpointsForConversation) {
      const list = await this.store
        .loadCheckpointsForConversation(platform, conversationKey)
        .catch(() => []);
      for (const item of list) {
        if (item.title !== cleaned) {
          if (this.store.updateCheckpointTitle) {
            await this.store.updateCheckpointTitle(item.sessionId, cleaned).catch(() => undefined);
          } else {
            await this.store.saveCheckpoint({ ...item, title: cleaned }).catch(() => undefined);
          }
        }
      }
    }
    if (
      this.current &&
      (this.current.platform ?? 'gemini') === platform &&
      this.current.binding.conversationKey === conversationKey
    ) {
      this.current = { ...this.current, title: cleaned };
      if (this.store.updateCheckpointTitle) {
        await this.store.updateCheckpointTitle(this.current.sessionId, cleaned).catch(() => undefined);
      } else {
        await this.store.saveCheckpoint(this.current).catch(() => undefined);
      }
      this.emit();
    }
  }

  async deleteConversationHistory(
    platform: WebModelPlatform,
    conversationKey: string,
  ): Promise<void> {
    const isCurrent = Boolean(
      this.current &&
        (this.current.platform ?? 'gemini') === platform &&
        this.current.binding.conversationKey === conversationKey,
    );
    if (isCurrent) {
      await this.resetSession();
    }
    if (this.store.loadCheckpointsForConversation && this.store.deleteCheckpoint) {
      const list = await this.store
        .loadCheckpointsForConversation(platform, conversationKey)
        .catch(() => []);
      for (const item of list) {
        await this.store.deleteCheckpoint(item.sessionId).catch(() => undefined);
      }
    }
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

    if (cur && (cur.state === 'STOPPING' || (!isSameConv && this.hasLiveWorkForBranchHandoff(cur)))) {
      return cur;
    }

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

    const storedRaw =
      (await this.store
        .loadCheckpointsForConversation?.(input.platform, input.conversationKey)
        .catch(() => [])) ?? [];
    const stored = storedRaw.filter(
      (item) =>
        !isExternalNonWorkbenchCheckpoint(item) &&
        (!input.accountKey || !item.accountKey || item.accountKey === input.accountKey),
    );

    const curValid = cur && !isExternalNonWorkbenchCheckpoint(cur) ? cur : null;
    const pool: TaskCheckpoint[] = [];
    let includedCur = false;
    let replacedLossyCur = false;
    for (const item of stored) {
      const curIsLossy = Boolean(
        curValid &&
          isSameConv &&
          item.sessionId === curValid.sessionId &&
          (curValid.logs?.length ?? 0) === 0 &&
          (item.logs?.length ?? 0) > 0 &&
          (curValid.domSynthesized === true || (curValid.round ?? 0) <= (item.round ?? 0)),
      );
      if (curValid && isSameConv && item.sessionId === curValid.sessionId && !curIsLossy) {
        pool.push(curValid);
        includedCur = true;
      } else {
        if (curIsLossy) replacedLossyCur = true;
        pool.push(item);
      }
    }
    if (curValid && isSameConv && !includedCur && !replacedLossyCur) {
      pool.push(curValid);
    }

    const merged = mergeConversationCheckpoints(pool);
    const baseCp = merged?.checkpoint ?? null;
    if (!baseCp) {
      // External / non-Workbench conversation: never synthesize or import a checkpoint from DOM.
      if (cur && (!isSameConv || isExternalNonWorkbenchCheckpoint(cur))) {
        this.current = null;
        this.needsHostRebind = false;
        this.emit();
      }
      return null;
    }
    const mergeChanged = Boolean(merged?.changed);
    const preserveRuntimeMeta = Boolean(baseCp.state === 'PAUSED');

    const matchingTranscript =
      input.transcript && input.transcript.conversationKey === input.conversationKey
        ? input.transcript
        : null;

    const reconciled = reconcileCheckpointWithDomTranscript(baseCp, matchingTranscript, {
      platform: input.platform,
      tabId: input.tabId,
      workspaceId: input.workspaceId,
      ...(input.accountKey ? { accountKey: input.accountKey } : {}),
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

    const accountTagged = Boolean(input.accountKey && !nextCp.accountKey);
    if (accountTagged && input.accountKey) {
      nextCp.accountKey = input.accountKey;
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
    const incomingTitle = input.conversationTitle?.trim();
    const titleUpdated = Boolean(incomingTitle && nextCp.title !== incomingTitle);
    if (incomingTitle && !nextCp.title) {
      nextCp.title = incomingTitle;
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
    const contentChanged =
      mergeChanged ||
      reconciled.changed ||
      replacedLossyCur ||
      accountTagged ||
      (titleUpdated && !cur?.title);

    if (!switchedConversation && !bindingUpdated && !contentChanged) {
      return this.current;
    }

    if (switchedConversation) {
      this.needsHostRebind = true;
      this.pollCandidateSig = null;
      this.unsentDraftPollHits = 0;
      this.sessionAllowAllApprovals = Boolean(nextCp.sessionAllowAllApprovals);
      this.orchestrator?.setSessionAllowAllApprovals?.(this.sessionAllowAllApprovals);
    }

    this.normalizeCheckpointRoundLimit(nextCp);
    this.current = nextCp;
    if (contentChanged || switchedConversation) {
      await this.store
        .saveCheckpoint(nextCp, replacedLossyCur ? { preserveUpdatedAt: true } : undefined)
        .catch(() => undefined);
    }
    this.emit();
    return this.current;
  }

  async confirmAndSendPending(options?: {
    allowDocumentRebind?: boolean;
    tabId?: number;
    replaceDraft?: boolean;
    desiredModel?: PersistedModelSelection;
    /** Force re-submitting even when the same round's user message is already the last rendered turn (used on explicit user retry after timeout exhaustion). */
    forceResend?: boolean;
    /** Optional freshly-captured page snapshot to skip a redundant pre-send snapshot IPC. */
    initialSnapshot?: ConversationSnapshot;
  }): Promise<void> {
    // A send left hanging from before an explicit Stop (older run epoch) must never block new sends.
    if (this.isSendActive()) {
      return;
    }
    const cp = this.current;
    let outboundText = cp?.pendingOutboundText;
    if (!cp || !outboundText) {
      return;
    }
    const replaceDraft = Boolean(options?.replaceDraft || this.dedicatedWorker);

    const sendEpoch = this.runEpoch;
    const isSendStale = () => this.runEpoch !== sendEpoch || this.current !== cp;
    this.sendInFlight = true;
    this.sendInFlightEpoch = sendEpoch;
    try {
      if (typeof options?.tabId === 'number') {
        cp.binding.tabId = options.tabId;
      }

      if (cp.state === 'PAUSED' || options?.allowDocumentRebind) {
        this.loopGuard.acknowledgeUserContinue();
        this.failureTracker.reset();
      }

      const platformLabel = resolvePlatformStatusLabel(cp.platform);
      const targetRound = cp.pendingNextRound ?? cp.round;
      const targetRequestId = cp.pendingNextRequestId ?? cp.requestId;
      if (!cp.sendingOutbound || cp.state !== 'SEND_RESULT') {
        cp.state = 'SEND_RESULT';
        cp.sendingOutbound = true;
        cp.pauseReason = null;
        cp.currentActivity = `正在发送第 ${targetRound} 轮内容至 ${platformLabel}...`;
        this.emit();
      }

      if (!(await this.ensureHostSessionBound(cp))) {
        return;
      }
      if (isSendStale()) return;

      const preSnap =
        !options?.allowDocumentRebind &&
        options?.initialSnapshot &&
        options.initialSnapshot.documentId === cp.binding.documentId
          ? options.initialSnapshot
          : await this.adapter.snapshot().catch(() => null);
      if (isSendStale()) return;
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
      const pendingAttachmentStub =
        this.pendingOutboundAttachment &&
        !this.attachmentTransportDisabled &&
        this.pendingOutboundAttachment.attachment.fallbackFullText === outboundText
          ? this.pendingOutboundAttachment.stubText
          : null;
      if (!options?.forceResend && isOutboundDelivered(
        preSnap, cp, outboundText, pendingAttachmentStub, replaceDraft,
      )) {
        if (cp.binding.conversationKey === 'conv:new' && preSnap.conversationKey !== 'conv:new') {
          cp.binding.conversationKey = preSnap.conversationKey;
          this.awaitingInitialRouteUpgrade = false;
        }
        cp.binding.route = preSnap.route;
        this.pauseRequested = false;
        this.pausedByRouteSwitch = false;
        this.pausedByUser = false;
        this.stoppedByUser = false;
        this.pausedByUiDisconnect = false;
        this.consecutivePollErrors = 0;
        this.unsentDraftPollHits = 0;
        this.pollCandidateSig = null;
        cp.round = targetRound;
        cp.requestId = targetRequestId;
        cp.pendingOutboundText = null;
        delete cp.pendingFollowUp;
        cp.pendingNextRequestId = null;
        cp.pendingNextRound = null;
        cp.lastSubmittedOutboundText = outboundText;
        cp.sendingOutbound = false;
        cp.pauseReason = null;
        cp.routeMismatchPaused = false;
        cp.driftPaused = false;
        cp.refusalPaused = false;
        cp.platformBlockedPaused = false;
    cp.platformBlockKind = null;
        cp.aiQuestion = null;
        cp.aiQuestionOptions = null;
        this.resetAiRetryState(cp);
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
          this.sendInFlight = false;
          await this.processCompletedTurn(
            preSnap.text,
            preSnap.assistantMessageKey,
            preSnap.gcbCodeBlocks,
            preSnap.displayProse,
          );
          return;
        }
        this.armAiTimeout(preSnap);
        return;
      }

      this.pauseRequested = false;
      this.pausedByUser = false;
      this.stoppedByUser = false;
      this.pausedByUiDisconnect = false;
      const pending = cp.pendingFollowUp;
      if (pending?.state === 'submitting' && !options?.forceResend) {
        await this.transitionToPaused('排队消息送达未确认，请核对网页记录，不会自动重发');
        return;
      }
      const steerImages = pending ? pending.images ?? [] : this.pendingSteerImages;
      const resultImages = pending ? [] : this.pendingResultImages;
      if (pending && (steerImages.length !== pending.attachmentCount ||
          steerImages.some((file) => !file.dataUrl && !file.sourcePath))) {
        await this.transitionToPaused('排队消息附件缺失，请重新添加后发送');
        return;
      }
      const outboundImages = [...steerImages, ...resultImages];
      if (outboundImages.length > 0) {
        if (!preSnap || preSnap.documentId !== cp.binding.documentId ||
            preSnap.conversationKey !== cp.binding.conversationKey) {
          await this.transitionToPaused('请切回绑定会话后再上传附件');
          return;
        }
        if (this.adapter.syncComposerImages) {
          try {
            await this.adapter.syncComposerImages({ images: outboundImages, replaceAll: true });
            if (isSendStale()) return;
            this.pendingSteerImages = [];
            this.pendingResultImages = [];
          } catch (err) {
            if (isSendStale()) return;
            await this.transitionToPaused(
              `图片上传到 ${platformLabel} 失败：${err instanceof Error ? err.message : String(err)}`,
            );
            return;
          }
        } else if (steerImages.length > 0) {
          await this.transitionToPaused('当前页面不支持上传附件，消息尚未发送');
          return;
        } else {
          this.appendLog(
            'protocol',
            '当前页面适配器不支持图片附件上传，已跳过网页截图附件直传并仅回传结构化结果',
          );
          this.pendingResultImages = [];
        }
      }
      const wasNewConversation = cp.binding.conversationKey === 'conv:new';
      if (wasNewConversation) {
        this.awaitingInitialRouteUpgrade = true;
      }

      let receipt: SendReceipt | null = null;
      let sendRetriesUsed = 0;
      let truncationRecoveries = 0;
      let triedTruncationAttachment = false;
      let forceReplaceDraft = Boolean(options?.replaceDraft);
      let alreadySubmittedSnap: ConversationSnapshot | null = null;
      const maxSendAttempts = pending ? 0 : this.sendMaxRetries;

      for (let attempt = 0; attempt <= maxSendAttempts; attempt += 1) {
        if (this.pauseRequested || this.stopRequested || isSendStale()) {
          this.awaitingInitialRouteUpgrade = false;
          return;
        }
        const activeAttachment =
          this.pendingOutboundAttachment &&
          !this.attachmentTransportDisabled &&
          this.pendingOutboundAttachment.attachment.fallbackFullText === outboundText
            ? this.pendingOutboundAttachment
            : null;
        try {
          const sendText = activeAttachment ? activeAttachment.stubText : outboundText;
          const sendOpts = {
            ...(forceReplaceDraft || replaceDraft ? { replaceDraft: true } : {}),
            ...(this.dedicatedWorker ? { dedicatedWorker: true } : {}),
            ...(options?.desiredModel ? { desiredModel: options.desiredModel } : {}),
            ...this.workerModel,
            ...(activeAttachment ? { attachment: activeAttachment.attachment } : {}),
          };
          if (pending) {
            pending.state = 'submitting';
            await this.persistAndEmit();
            if (isSendStale() || this.pauseRequested || this.stopRequested) return;
          }
          receipt = await this.adapter.send(
            sendText,
            {
              documentId: cp.binding.documentId,
              conversationKey: cp.binding.conversationKey,
            },
            Object.keys(sendOpts).length > 0 ? sendOpts : undefined,
          );
          if (isSendStale()) {
            this.awaitingInitialRouteUpgrade = false;
            return;
          }
          if (receipt.attachmentFallbackUsed) {
            this.attachmentTransportDisabled = true;
            this.appendLog(
              'protocol',
              '[V7 P1] 附件传输超时或失败，已自动回退纯文本发送并置位当前会话熔断',
            );
          }
          if (receipt.ok) {
            this.pendingOutboundAttachment = null;
          }
        } catch (err) {
          this.awaitingInitialRouteUpgrade = false;
          if (isSendStale()) return;
          if (this.workerModel?.requireModel) {
            await this.transitionToFailed(err instanceof Error ? err.message : String(err));
            return;
          }
          const retryNote =
            sendRetriesUsed > 0 ? `（已自动重试 ${sendRetriesUsed}/${maxSendAttempts} 次）` : '';
          await this.transitionToPaused(
            `发送异常 (SEND_ERROR)${retryNote}：${err instanceof Error ? err.message : String(err)}`,
          );
          return;
        }

        if (receipt.ok) {
          break;
        }

        if (this.workerModel?.requireModel && receipt.error?.code === 'INVALID_PROTOCOL') {
          await this.transitionToFailed(receipt.error.message);
          return;
        }

        if (receipt.error?.code === 'COMPOSER_TRUNCATED') {
          if (pending) {
            pending.state = 'ready';
          }
          const observedCap =
            typeof receipt.composerMaxChars === 'number' &&
            Number.isFinite(receipt.composerMaxChars) &&
            receipt.composerMaxChars > 0
              ? Math.floor(receipt.composerMaxChars)
              : null;
          if (observedCap !== null) {
            this.observedComposerMaxChars =
              this.observedComposerMaxChars === null
                ? observedCap
                : Math.min(this.observedComposerMaxChars, observedCap);
          }
          if (
            !triedTruncationAttachment &&
            !activeAttachment &&
            !this.attachmentTransportDisabled &&
            this.largePayloadAsAttachment
          ) {
            const upgraded = buildAttachmentFromOutboundResults(outboundText);
            if (upgraded) {
              triedTruncationAttachment = true;
              this.pendingOutboundAttachment = upgraded;
              forceReplaceDraft = true;
              cp.currentActivity = `${platformLabel} 输入框超长截断，正在切换 .txt 附件发送...`;
              this.appendLog(
                'protocol',
                `检测到 ${platformLabel} 输入框截断（约 ${observedCap ?? '?'} 字符），自动切换 .txt 附件重试发送`,
              );
              await this.persistAndEmit();
              attempt -= 1;
              continue;
            }
          }
          if (observedCap !== null && truncationRecoveries < 2) {
            const compacted = recompactOutboundResultsMessage(
              outboundText,
              observedCap,
              cp.platform,
            );
            if (compacted && compacted.length < outboundText.length) {
              truncationRecoveries += 1;
              const prevLen = outboundText.length;
              outboundText = compacted;
              cp.pendingOutboundText = compacted;
              this.pendingOutboundAttachment = null;
              forceReplaceDraft = true;
              cp.currentActivity = `${platformLabel} 输入框上限约 ${observedCap} 字符，已自动压缩工具结果至 ${compacted.length} 字符并重新发送...`;
              this.appendLog(
                'protocol',
                `检测到 ${platformLabel} 输入框字符上限约 ${observedCap} 字符（原待发 ${prevLen} 字符被截断），已自动压缩工具结果信封至 ${compacted.length} 字符并重新发送`,
              );
              await this.persistAndEmit();
              attempt -= 1;
              continue;
            }
          }
        }

        // `UNKNOWN_OUTCOME` is normally terminal because a click may already have landed.
        // When the exact payload is still present in the composer, however, the page has
        // not accepted this attempt. Audit the live snapshot before deciding to pause so
        // Dock can recover from a transient Gemini send acknowledgement without risking a
        // duplicate prompt.
        let retryableUnknownOutcome = false;
        if (
          receipt.error?.code === 'UNKNOWN_OUTCOME' &&
          !options?.forceResend &&
          attempt < maxSendAttempts
        ) {
          const auditSnap = await this.adapter.snapshot().catch(() => null);
          if (isSendStale()) return;
          if (isOutboundDelivered(auditSnap, cp, outboundText, pendingAttachmentStub, replaceDraft)) {
            alreadySubmittedSnap = auditSnap;
            break;
          }
          const expectedDraft = activeAttachment ? activeAttachment.stubText : outboundText;
          const auditDraft = (auditSnap as ConversationSnapshot | null)?.draft ?? '';
          retryableUnknownOutcome = auditDraft.length > 0 && isSamePayloadText(auditDraft, expectedDraft);
          if (retryableUnknownOutcome) {
            this.appendLog(
              'protocol',
              '发送回执未确认，但输入框仍保留原消息且网页未记录该消息，准备安全重试',
            );
          }
        }
        const sendDecision = retryableUnknownOutcome
          ? classifySendFailure({
              ...receipt.error,
              code: 'SEND_NOT_CONFIRMED',
            })
          : classifySendFailure(receipt.error);
        if (
          pending &&
          (receipt.error?.code === 'USER_REJECTED' ||
            receipt.error?.code === 'SEND_NOT_DISPATCHED' ||
            receipt.error?.code === 'COMPOSER_TRUNCATED')
        ) {
          pending.state = 'ready';
        }
        if (sendDecision.category === 'platform_blocked') {
          cp.platformBlockedPaused = true;
          this.subagentContext?.onPlatformBlocked?.();
        }
        if (sendDecision.policy === 'never' || attempt >= maxSendAttempts) {
          this.awaitingInitialRouteUpgrade = false;
          const retryNote =
            sendRetriesUsed > 0 ? `（已自动重试 ${sendRetriesUsed}/${maxSendAttempts} 次）` : '';
          await this.transitionToPaused(
            `发送失败 (${receipt.error?.code ?? 'SEND_ERROR'})${retryNote}：${receipt.error?.message ?? '请检查输入框草稿或页面状态'}`,
          );
          return;
        }

        sendRetriesUsed = attempt + 1;
        const waitMs = sendRetryDelay(
          sendRetriesUsed, sendDecision.retryAfterMs, this.sendRetryBaseDelayMs,
          this.retryMaxDelayMs, this.retryRandomFn,
        );
        const codeLabel = receipt.error?.code ?? 'SEND_ERROR';
        cp.currentActivity = `发送未确认 (${codeLabel})，正在自动重试 (${sendRetriesUsed}/${maxSendAttempts}，${formatRetryDelayCompact(waitMs)} 后)...`;
        this.appendLog(
          'protocol',
          `[发送自动重试 ${sendRetriesUsed}/${maxSendAttempts}] ${codeLabel}：${receipt.error?.message ?? ''}`,
        );
        await this.persistAndEmit();
        if (waitMs > 0) {
          await new Promise<void>((resolve) => setTimeout(resolve, waitMs));
        }
        if (this.pauseRequested || this.stopRequested || isSendStale()) {
          this.awaitingInitialRouteUpgrade = false;
          return;
        }

        // Before re-clicking send, verify the prior attempt did not actually land in the DOM!
        if (!options?.forceResend) {
          const checkSnap = await this.adapter.snapshot().catch(() => null);
          if (isSendStale()) return;
          if (isOutboundDelivered(checkSnap, cp, outboundText, pendingAttachmentStub, replaceDraft)) {
            alreadySubmittedSnap = checkSnap;
            this.appendLog(
              'protocol',
              `发送重试前复检：第 ${targetRound} 轮消息 (${targetRequestId}) 已成功发出，跳过重复提交`,
            );
            break;
          }
        }
      }

      if (alreadySubmittedSnap) {
        if (this.isStaleHistoricalSnapshot(alreadySubmittedSnap, cp)) {
          cp.waitBaselineCount = alreadySubmittedSnap.assistantTurnCount;
          cp.waitBaselineKey = alreadySubmittedSnap.assistantMessageKey;
        }
      } else if (receipt?.ok) {
        cp.waitBaselineCount = receipt.assistantBaselineCount;
        cp.waitBaselineKey = receipt.assistantBaselineKey;
      } else {
        this.awaitingInitialRouteUpgrade = false;
        await this.transitionToPaused('发送失败 (SEND_ERROR)：未能确认消息发出，请检查页面状态后重试');
        return;
      }
      this.pollCandidateSig = null;
      this.unsentDraftPollHits = 0;
      this.transientErrorPollHits = 0;
      this.ignoredPreEditSignatures.clear();

      const postSendSnap = alreadySubmittedSnap ?? (await this.adapter.snapshot());
      if (isSendStale()) return;
      if (wasNewConversation && postSendSnap.conversationKey !== 'conv:new') {
        cp.binding.conversationKey = postSendSnap.conversationKey;
        cp.binding.route = postSendSnap.route;
        this.awaitingInitialRouteUpgrade = false;
      } else if (postSendSnap.conversationKey === cp.binding.conversationKey) {
        cp.binding.route = postSendSnap.route;
      }

      this.pausedByRouteSwitch = false;
      this.pausedByUser = false;
      this.stoppedByUser = false;
      this.pausedByUiDisconnect = false;
      this.consecutivePollErrors = 0;
      cp.round = targetRound;
      cp.requestId = targetRequestId;
      cp.pendingOutboundText = null;
      delete cp.pendingFollowUp;
      cp.pendingNextRequestId = null;
      cp.pendingNextRound = null;
      cp.lastSubmittedOutboundText = outboundText;
      cp.sendingOutbound = false;
      cp.pauseReason = null;
      cp.routeMismatchPaused = false;
      cp.driftPaused = false;
      cp.refusalPaused = false;
      cp.platformBlockedPaused = false;
    cp.platformBlockKind = null;
      cp.aiQuestion = null;
      cp.aiQuestionOptions = null;
      cp.pendingFileLock = null;
      this.resetAiRetryState(cp);
      this.clearStreamingPreview(cp);
      cp.state = 'WAIT_AI';
      cp.phaseStartedAtMs = Date.now();
      cp.currentActivity = `已提交第 ${cp.round} 轮上下文，正在等待 ${platformLabel} 回复...`;
      this.appendLog('protocol', `已提交第 ${cp.round} 轮消息 (${cp.requestId})，等待 ${platformLabel} 回复`);
      await this.persistAndEmit();
      if (alreadySubmittedSnap && this.isNewCompletedSnapshot(alreadySubmittedSnap, cp)) {
        cp.lastProcessedTurnSignature = this.computeTurnSignature(alreadySubmittedSnap);
        this.sendInFlight = false;
        await this.processCompletedTurn(
          alreadySubmittedSnap.text,
          alreadySubmittedSnap.assistantMessageKey,
          alreadySubmittedSnap.gcbCodeBlocks,
          alreadySubmittedSnap.displayProse,
        );
        return;
      }
      this.armAiTimeout(postSendSnap);
    } finally {
      if (this.sendInFlightEpoch === sendEpoch) {
        this.sendInFlight = false;
      }
      if (
        !isSendStale() &&
        this.current === cp &&
        cp.state === 'SEND_RESULT' &&
        cp.sendingOutbound
      ) {
        cp.sendingOutbound = false;
        this.emit();
      }
    }
  }

  async sendProtocolReminder(options?: { tabId?: number }): Promise<void> {
    if (!this.current) return;
    const cp = this.current;
    this.clearAiTimer();
    this.driftBudget.noteExplicitUserAction();
    this.missingEnvelopeBudget.noteExplicitUserAction();
    this.loopGuard.acknowledgeUserContinue();
    this.failureTracker.reset();
    this.resetAiRetryState(cp);
    if (!(await this.ensureHostSessionBound(cp))) {
      return;
    }
    this.pauseRequested = false;
    this.pausedByRouteSwitch = false;
    this.pausedByUser = false;
    this.stoppedByUser = false;
    this.pausedByUiDisconnect = false;
    this.stopRequested = false;
    this.consecutivePollErrors = 0;
    this.transientErrorPollHits = 0;
    this.unsentDraftPollHits = 0;
    this.lastCompletedTurnMissedEnvelope = false;

    const nextRound = cp.round + 1;
    const nextReq = `r${nextRound}`;
    this.normalizeCheckpointRoundLimit(cp, nextRound);
    const isRefusalRecovery =
      Boolean(cp.refusalPaused) ||
      (cp.consecutiveCapabilityRefusals ?? 0) > 0 ||
      isRefusalPauseReason(cp.pauseReason);
    const activeTaskGoal = this.getActiveUserTaskIntentText(cp);
    const recentProse = getLastAssistantProse(cp);
    const hintedTools = inferHintedToolsFromProse(recentProse || activeTaskGoal);
    cp.pendingOutboundText = buildProtocolReminderPrompt({
      session: cp.sessionId,
      request: nextReq,
      round: nextRound,
      projectName: cp.projectName,
      os: cp.os,
      mode: cp.mode,
      enableSubagents: !this.subagentContext,
      lastError: cp.pauseReason,
      preferredTool: hintedTools[0],
      hintedTools,
      taskContext: activeTaskGoal,
      recentProgress: recentProse,
      refusalSafe: isRefusalRecovery,
    });
    cp.pendingNextRound = nextRound;
    cp.pendingNextRequestId = nextReq;
    cp.driftPaused = false;
    cp.refusalPaused = false;
    cp.routeMismatchPaused = false;
    cp.platformBlockedPaused = false;
    cp.platformBlockKind = null;
    cp.aiQuestion = null;
    cp.aiQuestionOptions = null;
    cp.pendingFileLock = null;
    this.pendingFileLockBatch = null;
    const platformLabel = resolvePlatformStatusLabel(cp.platform);
    const willAutoSend = cp.autoSend && (this.uiPanelConnected || Boolean(this.subagentContext));
    cp.state = 'SEND_RESULT';
    cp.sendingOutbound = willAutoSend;
    cp.phaseStartedAtMs = Date.now();
    cp.currentActivity = willAutoSend
      ? `已生成协议格式提醒消息，正在自动发送到 ${platformLabel}...`
      : '已生成协议格式提醒消息，等待确认发送';
    cp.pauseReason = willAutoSend ? null : '已生成协议格式提醒，请确认发送';
    await this.persistAndEmit();
    if (willAutoSend) {
      await this.confirmAndSendPending({
        allowDocumentRebind: true,
        tabId: options?.tabId,
      });
    }
  }

  setSessionAllowAllApprovals(enabled: boolean): void {
    const next = Boolean(enabled);
    this.sessionAllowAllApprovals = next;
    if (this.current) {
      this.current.sessionAllowAllApprovals = next || undefined;
    }
    this.orchestrator?.setSessionAllowAllApprovals?.(next);
    if (next && this.approvalResolver) {
      this.pendingApprovalAutoPolicy = 'session';
      const resolve = this.approvalResolver;
      this.approvalResolver = null;
      resolve('allow_once');
      this.syncSubagentSnapshot();
    }
  }

  async decideApproval(decision: 'allow_once' | 'allow_session' | 'reject'): Promise<void> {
    const resolvedDecision: 'allow_once' | 'reject' =
      decision === 'reject' ? 'reject' : 'allow_once';
    if (decision === 'allow_session') {
      this.sessionAllowAllApprovals = true;
      if (this.current) {
        this.current.sessionAllowAllApprovals = true;
        this.appendLog('approval', '已开启本次会话内全部自动放行（仅限当前会话，不影响全局审批策略）');
      }
      this.orchestrator?.setSessionAllowAllApprovals?.(true);
    }
    if (this.approvalResolver) {
      if (decision === 'allow_session') {
        this.pendingApprovalAutoPolicy = 'session';
      }
      const resolve = this.approvalResolver;
      this.approvalResolver = null;
      resolve(resolvedDecision);
      this.syncSubagentSnapshot();
      if (decision === 'allow_session' && this.current) {
        await this.persistAndEmit().catch(() => undefined);
      }
      return;
    }
    const decidedSub = this.orchestrator?.decideQueuedSubagentApproval(resolvedDecision);
    if (decidedSub || decision === 'allow_session') {
      this.syncSubagentSnapshot();
    }
    if (decision === 'allow_session' && this.current) {
      await this.persistAndEmit().catch(() => undefined);
    }
  }

  async resolveFileLock(
    decision: FileLockDecisionAction,
    options?: ResolveFileLockOptions,
  ): Promise<ResolveFileLockResult> {
    if (!this.current) {
      throw new Error('当前无活动会话可处理文件锁冲突');
    }
    const cp = this.current;

    if (
      !this.subagentContext &&
      cp.pendingFileLock?.sourceSubagentId &&
      this.orchestrator?.resolveSubagentFileLock
    ) {
      const subRes = await this.orchestrator.resolveSubagentFileLock(
        cp.pendingFileLock.sourceSubagentId,
        decision,
        options,
      );
      this.syncSubagentSnapshot();
      await this.persistAndEmit();
      return subRes;
    }

    const conflict = cp.pendingFileLock;
    if (!conflict) {
      return {
        resolved: true,
        stillLocked: false,
        message: '当前没有待处理的文件锁冲突',
      };
    }

    if (this.activeToolBatch) {
      throw new Error('本地工具批次正在执行中，请稍候再试');
    }

    if (typeof options?.tabId === 'number') {
      cp.binding.tabId = options.tabId;
    }

    this.driftBudget.noteExplicitUserAction();
    this.missingEnvelopeBudget.noteExplicitUserAction();
    this.loopGuard.acknowledgeUserContinue();
    this.failureTracker.reset();
    this.pauseRequested = false;
    this.pausedByRouteSwitch = false;
    this.pausedByUser = false;
    this.stoppedByUser = false;
    this.pausedByUiDisconnect = false;
    this.stopRequested = false;

    if (!(await this.ensureHostSessionBound(cp))) {
      return {
        resolved: false,
        stillLocked: true,
        message: cp.pauseReason ?? '无法重新绑定本地 Host 会话',
      };
    }

    const batch = this.pendingFileLockBatch ?? conflict.batchState ?? null;
    let totalReleased = 0;
    let usedSessionCloseFallback = false;

    if (decision === 'force_unlock') {
      const grouped = new Map<
        string,
        { workspaceId: string; ownerSessionId: string; paths: string[] }
      >();
      for (const entry of conflict.locks) {
        const wsId = entry.workspaceId || conflict.workspaceId;
        const owner = entry.ownerSessionId || conflict.ownerSessionId;
        const key = `${wsId}::${owner}`;
        let group = grouped.get(key);
        if (!group) {
          group = { workspaceId: wsId, ownerSessionId: owner, paths: [] };
          grouped.set(key, group);
        }
        const normPath = normalizeLockRelPath(entry.path);
        if (normPath && !group.paths.includes(normPath)) {
          group.paths.push(normPath);
        }
      }

      for (const group of grouped.values()) {
        let releasedViaLeaseRpc = false;
        if (this.host.releaseLeases) {
          try {
            const relRes = await this.host.releaseLeases({
              workspaceId: group.workspaceId,
              paths: group.paths,
              ownerSessionId: group.ownerSessionId,
            });
            totalReleased += relRes.releasedCount;
            releasedViaLeaseRpc = true;
          } catch (err) {
            if (!isUnknownRpcMethodError(err, 'lease.release')) {
              throw err;
            }
          }
        }
        if (!releasedViaLeaseRpc) {
          const baseOwner = stripCompanionFolderSessionSuffix(group.ownerSessionId);
          const ownerActive =
            options?.isOwnerSessionActivelyRunning?.(group.ownerSessionId) ?? false;
          if (ownerActive) {
            throw new Error(
              `当前本地 Host 暂不支持单文件强制解锁，且占用会话 ${baseOwner} 仍在运行中；请先等待或停止该会话，或重启更新后的本地 Host`,
            );
          }
          await this.host.closeSession(group.ownerSessionId);
          options?.onOwnerSessionClosedFallback?.(group.ownerSessionId);
          usedSessionCloseFallback = true;
          totalReleased += group.paths.length;
        }
      }

      const lockedLabels = Array.from(new Set(conflict.locks.map(formatLockDisplayPath)));
      this.appendLog(
        'approval',
        usedSessionCloseFallback
          ? `用户已强制关闭非活跃占用会话并释放文件锁：${lockedLabels.join('、')}`
          : `用户已强制释放文件写入锁（${totalReleased} 项）：${lockedLabels.join('、')}`,
        conflict.rawMessage,
        {
          toolName: conflict.toolName,
          status: 'ok',
          targetPaths: lockedLabels,
          subagentId: this.subagentContext?.subagentId,
        },
      );
    }

    if (decision === 'retry' || decision === 'force_unlock') {
      if (!batch) {
        cp.pendingFileLock = null;
        cp.pauseReason = null;
        this.pendingFileLockBatch = null;
        const lockedLabels = Array.from(new Set(conflict.locks.map(formatLockDisplayPath)));
        const fallbackResults: ToolResultItem[] = [
          {
            id: conflict.callId,
            ok: false,
            error: {
              code: 'PATCH_CONFLICT',
              message:
                decision === 'force_unlock'
                  ? `Lock released by user, but cached edit payload was unavailable after reload; please re-read and re-apply edits to: ${lockedLabels.join(', ')}`
                  : conflict.rawMessage,
              retryable: true,
            },
          },
        ];
        const header = `${FILE_LOCK_SKIP_MARKER}\n用户已确认${
          decision === 'force_unlock' ? '强制解锁并重试' : '重试写入'
        }文件（${lockedLabels.join('、')}），但因扩展重启未保留上轮完整补丁参数；请先重新读取最新文件与哈希后再提交修改。`;
        await this.stageNextRoundResults(
          fallbackResults,
          '文件锁已确认处理，请 AI 重新提交修改',
          false,
          undefined,
          header,
        );
        return {
          resolved: true,
          stillLocked: false,
          releasedCount: totalReleased,
          usedSessionCloseFallback,
          message: '已通知 AI 重新读取并提交修改',
        };
      }

      cp.pendingFileLock = null;
      cp.pauseReason = null;
      this.pendingFileLockBatch = null;
      await this.executeToolBatch(
        batch.calls,
        batch.assistantMessageKey,
        batch.assistantProse,
        {
          state: batch,
          priorRetryAttempts: conflict.retryAttempts ?? 0,
          previousBlockedCallId: conflict.callId,
        },
      );

      if (this.current?.pendingFileLock) {
        return {
          resolved: false,
          stillLocked: true,
          releasedCount: totalReleased,
          usedSessionCloseFallback,
          message:
            this.current.pendingFileLock.lastRetryMessage ??
            this.current.pauseReason ??
            '文件仍被并行会话锁定，已保持暂停',
        };
      }

      return {
        resolved: true,
        stillLocked: false,
        releasedCount: totalReleased,
        usedSessionCloseFallback,
        message:
          decision === 'force_unlock'
            ? `已释放文件锁${totalReleased > 0 ? `（${totalReleased} 项）` : ''}并继续执行`
            : '锁已解除，已重试写入并继续执行',
      };
    }

    // decision === 'skip_to_ai'
    cp.pendingFileLock = null;
    cp.pauseReason = null;
    this.pendingFileLockBatch = null;

    const lockedLabels = Array.from(new Set(conflict.locks.map(formatLockDisplayPath)));
    const lockByPath = new Map<string, FileLockEntry>();
    for (const entry of conflict.locks) {
      const norm = normalizeLockRelPath(entry.path);
      if (norm) {
        lockByPath.set(norm, entry);
      }
    }

    const calls = batch?.calls ?? [
      {
        id: conflict.callId,
        name: conflict.toolName,
        args: {},
      },
    ];
    const resultsById = new Map<string, ToolResultItem>();
    for (const res of batch?.completedResults ?? []) {
      resultsById.set(res.id, res);
    }

    for (const call of calls) {
      if (resultsById.has(call.id)) continue;
      if (call.id === conflict.callId) {
        resultsById.set(call.id, {
          id: call.id,
          ok: false,
          error: {
            code: 'PATCH_CONFLICT',
            message: conflict.rawMessage,
            retryable: false,
          },
        });
        continue;
      }
      const targetPaths = extractTargetPathsFromArgs(call.args).map(normalizeLockRelPath);
      const matchedLock = targetPaths
        .map((p) => lockByPath.get(p))
        .find((entry): entry is FileLockEntry => Boolean(entry));
      if (matchedLock) {
        resultsById.set(call.id, {
          id: call.id,
          ok: false,
          error: {
            code: 'PATCH_CONFLICT',
            message: `File '${matchedLock.path}' is currently locked by parallel session '${matchedLock.ownerSessionId}'; user chose to skip locked files for now`,
            retryable: false,
          },
        });
      } else {
        resultsById.set(call.id, {
          id: call.id,
          ok: false,
          error: {
            code: 'USER_REJECTED',
            message:
              'Skipped because an earlier call in this round hit a parallel-session file lock and the user chose to report the lock to the AI before continuing.',
            retryable: false,
          },
        });
      }
    }

    this.appendLog(
      'info',
      `用户选择跳过锁定文件并通知 AI 继续：${lockedLabels.join('、')}`,
      conflict.rawMessage,
      {
        toolName: conflict.toolName,
        status: 'ok',
        targetPaths: lockedLabels,
        subagentId: this.subagentContext?.subagentId,
      },
    );

    const header = `${FILE_LOCK_SKIP_MARKER}\n用户已确认暂时跳过仍被并行会话锁定的文件：${lockedLabels.join('、')}。\n请勿反复重试写入这些锁定文件；请先处理其他未锁定的修改或检查，或向用户说明当前阻塞并等待进一步指示。`;
    await this.finalizeToolBatchOutcome(cp, {
      calls,
      resultsById,
      spawnedGroups: batch?.spawnedGroups ?? [],
      assistantProse: batch?.assistantProse ?? '',
      readCount: batch?.readCount ?? 0,
      editCount: batch?.editCount ?? 0,
      cmdCount: batch?.cmdCount ?? 0,
      subCount: batch?.subCount ?? 0,
      failuresForGate: batch?.failuresForGate ?? [],
      bypassFailurePause: true,
      outboundHeader: header,
    });

    return {
      resolved: true,
      stillLocked: false,
      message: '已跳过锁定文件并通知 AI 继续',
    };
  }

  async pause(reason = '用户已暂停任务'): Promise<void> {
    this.pauseRequested = true;
    this.pausedByRouteSwitch = false;
    this.pausedByUser = true;
    this.pausedByUiDisconnect = false;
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

  private isWorkbenchRunningLocalCommands(cp: TaskCheckpoint): boolean {
    return Boolean(
      this.activeToolBatch ||
        this.activeJobWait ||
        this.activeSubagentWait ||
        this.isSendActive() ||
        this.approvalResolver ||
        cp.pendingApproval ||
        cp.pendingFileLock ||
        cp.sendingOutbound ||
        cp.state === 'EXECUTE' ||
        cp.state === 'WAIT_JOBS' ||
        cp.state === 'WAIT_SUBAGENTS' ||
        cp.state === 'APPROVAL' ||
        cp.state === 'CHECKPOINT' ||
        cp.state === 'PARSE' ||
        cp.state === 'BINDING' ||
        cp.state === 'SEND_RESULT' ||
        cp.state === 'STOPPING',
    );
  }

  private isStaleRecoverableOutbound(cp: TaskCheckpoint): boolean {
    const text = cp.pendingOutboundText;
    if (!text || cp.pendingFollowUp) return false;
    // Never silently discard real unsubmitted local tool results, job wakeups, or file-lock confirmations.
    if (
      text.includes('以下为本地工具执行结果（GCB/1') ||
      text.includes('以下为本地工具执行结果(GCB/1') ||
      text.includes('[后台异步作业/子代理完成事件通知]') ||
      text.includes('[后台等待已唤醒]') ||
      text.includes('[文件锁冲突处理确认]')
    ) {
      return false;
    }
    if (cp.pendingNextRound === null || cp.pendingNextRound === cp.round) {
      return true;
    }
    return Boolean(
      cp.driftPaused ||
        text.includes('[协议自愈提醒') ||
        text.includes('[格式提醒]') ||
        text.includes('上一条回复中的 GCB/1 协议块缺失或格式无效'),
    );
  }

  private syncLiveStreamingPreviewFromSnapshot(
    cp: TaskCheckpoint,
    snap: ConversationSnapshot,
  ): void {
    const pendingThought =
      snap.pendingAssistantTurn && snap.generating
        ? (snap.thinkingStatus ?? '').trim() || null
        : null;
    if (pendingThought) {
      cp.streamingText = null;
      cp.streamingThought = pendingThought;
      cp.streamingInFence = false;
      cp.streamingPreview = null;
      return;
    }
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
    if (!hasNew) {
      return;
    }
    const nextThought = (snap.thinkingStatus ?? '').trim() || null;
    const hasContentOrFence = snap.text.length > 0 || Boolean(snap.streamingGcbBlock);
    if (!hasContentOrFence && !nextThought) {
      return;
    }
    const filtered = hasContentOrFence
      ? filterStreamingGcbFence(snap.displayProse ?? snap.text)
      : null;
    const rawFrag = snap.streamingGcbRaw || filtered?.rawGcbFragment || '';
    cp.streamingText = filtered?.visibleProse || null;
    cp.streamingThought = nextThought;
    cp.streamingInFence = Boolean(snap.streamingGcbBlock || filtered?.inGcbFence);
    cp.streamingPreview = rawFrag ? (extractStreamingGcbPreview(rawFrag) ?? null) : null;
  }

  /**
   * Reconciles a stopped (`PAUSED`) Workbench checkpoint against the live left-pane
   * Gemini / AI Studio conversation state before applying follow-up logic:
   * 1. First inspect the left conversation's live state (`generating` / `cloudToolBusy` / `nativeConfirmationPending`).
   * 2. Verify the Workbench is NOT running local commands/tools and is itself in a stopped (`PAUSED`) state.
   * 3. Sync conversation state from the left session, then combine with Workbench own state
   *    (respecting explicit user Stop/Pause, `UNKNOWN_OUTCOME` audits, and real unsubmitted local tool results)
   *    to seamlessly re-enter `WAIT_AI` and resume live streaming/polling when left Gemini is still running.
   */
  async reconcileWithLivePageSnapshot(
    snap: ConversationSnapshot,
    options?: {
      platform?: WebModelPlatform;
      tabId?: number;
      source?: 'adapter_event' | 'dashboard_sync' | 'history_sync' | 'ui_reconnect';
    },
  ): Promise<boolean> {
    if (this.subagentContext || this.liveReconcileInFlight) {
      return false;
    }
    const cp = this.current;
    if (!cp || isExternalNonWorkbenchCheckpoint(cp)) {
      return false;
    }
    if (options?.platform && (cp.platform ?? 'gemini') !== options.platform) {
      return false;
    }

    // Step 1: First inspect the left Gemini / AI Studio conversation state.
    const leftRunning = Boolean(
      snap.generating || snap.cloudToolBusy || snap.nativeConfirmationPending,
    );
    if (!leftRunning) {
      return false;
    }

    // Step 2: Confirm the Workbench is NOT running local commands and is itself already stopped (`PAUSED`).
    if (this.isWorkbenchRunningLocalCommands(cp) || cp.state !== 'PAUSED') {
      return false;
    }
    if (this.stoppedByUser || this.pausedByUser) {
      return false;
    }
    if ((cp.operations ?? []).some((op) => op.status === 'UNKNOWN')) {
      return false;
    }

    this.liveReconcileInFlight = true;
    try {
      await this.tryLockInitialRouteUpgrade(snap);
      if (this.current !== cp || cp.state !== 'PAUSED' || this.isWorkbenchRunningLocalCommands(cp)) {
        return false;
      }

      const sameConversation =
        cp.binding.conversationKey === 'conv:new'
          ? snap.conversationKey === 'conv:new' && snap.documentId === cp.binding.documentId
          : snap.conversationKey === cp.binding.conversationKey;
      if (!sameConversation) {
        return false;
      }

      // Step 3: Sync session state from left Gemini, then combine with Workbench own state.
      let promotedPendingOutbound = false;
      let clearedStalePendingOutbound = false;
      if (cp.pendingOutboundText) {
        const targetRound = cp.pendingNextRound ?? cp.round;
        const targetRequestId = cp.pendingNextRequestId ?? cp.requestId;
        const alreadySubmitted =
          snap.draft.length === 0 &&
          matchesGcbOutboundIdentity(snap.lastUserText, {
            sessionId: cp.sessionId,
            requestId: targetRequestId,
            round: targetRound,
          });
        if (alreadySubmitted) {
          cp.round = targetRound;
          cp.requestId = targetRequestId;
          cp.lastSubmittedOutboundText = cp.pendingOutboundText;
          cp.pendingOutboundText = null;
          delete cp.pendingFollowUp;
          cp.pendingNextRound = null;
          cp.pendingNextRequestId = null;
          promotedPendingOutbound = true;
        } else if (this.isStaleRecoverableOutbound(cp)) {
          cp.pendingOutboundText = null;
          cp.pendingNextRound = null;
          cp.pendingNextRequestId = null;
          clearedStalePendingOutbound = true;
        } else {
          // Real unsubmitted local tool results or user follow-up must not be discarded.
          return false;
        }
      }

      if (
        snap.conversationKey !== 'conv:new' &&
        snap.documentId &&
        snap.documentId !== cp.binding.documentId
      ) {
        cp.binding.documentId = snap.documentId;
      }
      if (snap.route) {
        cp.binding.route = snap.route;
      }
      if (typeof options?.tabId === 'number') {
        cp.binding.tabId = options.tabId;
      }
      const incomingTitle = snap.conversationTitle?.trim();
      if (incomingTitle && !cp.title) {
        cp.title = incomingTitle;
      }

      if (cp.driftPaused && cp.messages && cp.messages.length > 0) {
        const lastMsg = cp.messages[cp.messages.length - 1];
        if (
          lastMsg &&
          lastMsg.role === 'assistant' &&
          lastMsg.round === cp.round &&
          lastMsg.isDriftRecoveryProse === true
        ) {
          cp.messages.pop();
        }
      }

      const currentSig = this.computeTurnSignature(snap);
      if (
        promotedPendingOutbound ||
        clearedStalePendingOutbound ||
        cp.driftPaused ||
        cp.lastProcessedTurnSignature === currentSig
      ) {
        cp.lastProcessedTurnSignature = null;
      }

      if (this.isStaleHistoricalSnapshot(snap, cp)) {
        cp.waitBaselineCount = snap.assistantTurnCount;
        cp.waitBaselineKey = snap.assistantMessageKey;
      }

      if (!(await this.ensureHostSessionBound(cp))) {
        return false;
      }
      if (
        this.current !== cp ||
        cp.state !== 'PAUSED' ||
        this.stoppedByUser ||
        this.pausedByUser ||
        this.isWorkbenchRunningLocalCommands(cp)
      ) {
        return false;
      }

      this.pauseRequested = false;
      this.pausedByRouteSwitch = false;
      this.pausedByUiDisconnect = false;
      this.consecutivePollErrors = 0;
      this.transientErrorPollHits = 0;
      this.unsentDraftPollHits = 0;
      this.pollCandidateSig = null;
      this.pollCandidateHits = 0;

      cp.routeMismatchPaused = false;
      cp.driftPaused = false;
      cp.refusalPaused = false;
      cp.platformBlockedPaused = false;
    cp.platformBlockKind = null;
      cp.aiQuestion = null;
      cp.aiQuestionOptions = null;
      cp.sendingOutbound = false;
      cp.pauseReason = null;
      cp.nativeConfirmationPending = snap.nativeConfirmationPending ?? null;
      this.resetAiRetryState(cp);

      const platformLabel = resolvePlatformStatusLabel(cp.platform);
      cp.state = 'WAIT_AI';
      cp.phaseStartedAtMs = Date.now();
      cp.currentActivity = snap.nativeConfirmationPending
        ? `等待你在 ${platformLabel} 网页端确认云端连接器操作：${snap.nativeConfirmationPending}`
        : `检测到左侧 ${platformLabel} 会话仍在运行中，已自动同步并继续监听第 ${cp.round} 轮回复...`;
      this.clearStreamingPreview(cp);
      this.syncLiveStreamingPreviewFromSnapshot(cp, snap);
      this.appendLog(
        'info',
        `已同步左侧 ${platformLabel} 运行中状态 (${options?.source ?? 'sync'})，继续监听第 ${cp.round} 轮回复`,
      );
      await this.persistAndEmit();
      this.armAiTimeout(snap);
      return true;
    } finally {
      this.liveReconcileInFlight = false;
    }
  }

  async resume(options?: { deferImmediateTurnCheck?: boolean; tabId?: number }): Promise<void> {
    if (!this.current) return;
    const cp = this.current;
    this.driftBudget.noteExplicitUserAction();
    this.missingEnvelopeBudget.noteExplicitUserAction();
    this.loopGuard.acknowledgeUserContinue();
    this.failureTracker.reset();
    const resumeEpoch = this.runEpoch;
    const snap = await this.adapter.snapshot();
    if (this.current !== cp || this.runEpoch !== resumeEpoch) return;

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
    // Returning to the same batch must not invalidate the promises delivering its results.
    if (!this.activeToolBatch && !this.activeJobWait) this.runEpoch += 1;
    const boundEpoch = this.runEpoch;
    if (!(await this.ensureHostSessionBound(cp))) return;
    if (this.current !== cp || this.runEpoch !== boundEpoch) return;
    this.pauseRequested = false;
    this.pausedByRouteSwitch = false;
    this.pausedByUser = false;
    this.stoppedByUser = false;
    this.pausedByUiDisconnect = false;
    this.stopRequested = false;
    this.consecutivePollErrors = 0;
    this.transientErrorPollHits = 0;
    this.unsentDraftPollHits = 0;
    const wasTimeoutPaused = Boolean(cp.timeoutPaused);
    const wasDriftPaused = Boolean(cp.driftPaused);
    cp.routeMismatchPaused = false;
    cp.driftPaused = false;
    cp.refusalPaused = false;
    cp.platformBlockedPaused = false;
    cp.platformBlockKind = null;
    this.resetAiRetryState(cp);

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

    if (cp.pendingFileLock) {
      await this.resolveFileLock('retry', { tabId: options?.tabId });
      return;
    }

    if (cp.pendingOutboundText) {
      const platformLabel = resolvePlatformStatusLabel(cp.platform);
      const targetRound = cp.pendingNextRound ?? cp.round;
      const targetRequestId = cp.pendingNextRequestId ?? cp.requestId;
      const alreadySubmitted =
        snap.draft.length === 0 &&
        matchesGcbOutboundIdentity(snap.lastUserText, {
          sessionId: cp.sessionId,
          requestId: targetRequestId,
          round: targetRound,
        });
      const leftGenerating = Boolean(snap.generating || snap.cloudToolBusy);
      if (alreadySubmitted) {
        cp.round = targetRound;
        cp.requestId = targetRequestId;
        cp.lastSubmittedOutboundText = cp.pendingOutboundText;
        cp.pendingOutboundText = null;
        delete cp.pendingFollowUp;
        cp.pendingNextRound = null;
        cp.pendingNextRequestId = null;
        cp.lastProcessedTurnSignature = null;
      } else if (cp.pendingFollowUp?.state === 'submitting') {
        await this.transitionToPaused('排队消息送达未确认，请核对网页记录，不会自动重发');
        return;
      } else if (leftGenerating && this.isStaleRecoverableOutbound(cp)) {
        cp.pendingOutboundText = null;
        cp.pendingNextRound = null;
        cp.pendingNextRequestId = null;
        cp.lastProcessedTurnSignature = null;
      } else if (leftGenerating) {
        cp.state = 'SEND_RESULT';
        cp.sendingOutbound = false;
        cp.phaseStartedAtMs = Date.now();
        cp.pauseReason = `左侧 ${platformLabel} 正在生成回复，待生成完成后再发送待发结果`;
        cp.currentActivity = cp.pauseReason;
        await this.persistAndEmit();
        return;
      } else {
        const willAutoSend = cp.autoSend && (this.uiPanelConnected || Boolean(this.subagentContext));
        cp.state = 'SEND_RESULT';
        cp.sendingOutbound = willAutoSend;
        cp.phaseStartedAtMs = Date.now();
        cp.currentActivity = willAutoSend
          ? `正在自动发送待发内容至 ${platformLabel}...`
          : `待发内容已就绪，等待确认发送至 ${platformLabel}`;
        cp.pauseReason = willAutoSend ? null : `待你确认发送至 ${platformLabel}`;
        await this.persistAndEmit();
        if (willAutoSend) {
          await this.confirmAndSendPending();
        }
        return;
      }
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
      const platformLabel = resolvePlatformStatusLabel(cp.platform);
      const willAutoSend = cp.autoSend && (this.uiPanelConnected || Boolean(this.subagentContext));
      const recoveredPayload = resolveRecoveredOutboundPayload(cp, snap.draft);
      cp.pendingOutboundText = recoveredPayload;
      cp.pendingNextRound = cp.round;
      cp.pendingNextRequestId = cp.requestId;
      cp.state = 'SEND_RESULT';
      cp.sendingOutbound = willAutoSend;
      cp.phaseStartedAtMs = Date.now();
      cp.pauseReason = willAutoSend
        ? null
        : `检测到第 ${cp.round} 轮消息仍滞留在输入框未发送，待你确认补发至 ${platformLabel}`;
      this.clearStreamingPreview(cp);
      cp.currentActivity = willAutoSend
        ? `检测到第 ${cp.round} 轮消息仍滞留在输入框未发送，正在自动补发至 ${platformLabel}...`
        : `检测到第 ${cp.round} 轮消息仍滞留在输入框未发送，等待确认补发至 ${platformLabel}`;
      this.appendLog(
        'protocol',
        `恢复检测：第 ${cp.round} 轮消息 (${cp.requestId}) 仍滞留在输入框未发送，准备补发`,
      );
      await this.persistAndEmit();
      if (willAutoSend) {
        await this.confirmAndSendPending(
          !isSamePayloadText(snap.draft, recoveredPayload) ? { replaceDraft: true } : undefined,
        );
      }
      return;
    }

    if (this.isStaleHistoricalSnapshot(snap, cp)) {
      cp.waitBaselineCount = snap.assistantTurnCount;
      cp.waitBaselineKey = snap.assistantMessageKey;
    }
    if ((snap.generating || snap.cloudToolBusy) && (wasDriftPaused || cp.lastProcessedTurnSignature === this.computeTurnSignature(snap))) {
      cp.lastProcessedTurnSignature = null;
    }
    this.clearStreamingPreview(cp);
    if (snap.generating || snap.cloudToolBusy) {
      this.syncLiveStreamingPreviewFromSnapshot(cp, snap);
    }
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

    // When the user explicitly confirms retrying after exhausting all automatic timeout retries,
    // actively re-trigger an idle/stopped turn (native retry button or saved round payload) with a fresh budget.
    if (wasTimeoutPaused && !snap.generating && !snap.cloudToolBusy) {
      const nativeRetry = !this.workerModel?.requireModel && this.adapter.retryLastTurn
        ? await this.adapter
            .retryLastTurn({
              baselineAssistantCount: cp.waitBaselineCount,
              baselineAssistantKey: cp.waitBaselineKey,
            })
            .catch(() => ({ ok: false as const, method: 'not-found' as const }))
        : { ok: false as const, method: 'not-found' as const };
      if (nativeRetry.ok) {
        this.appendLog(
          'protocol',
          `用户确认超时重试：已通过网页端原生操作 (${nativeRetry.method}) 重新触发第 ${cp.round} 轮，重试计数已重置 (0/${this.aiTimeoutMaxRetries})`,
        );
        cp.currentActivity = `已确认重试第 ${cp.round} 轮（已重置 ${this.aiTimeoutMaxRetries} 次自动重试额度），等待回复...`;
        await this.persistAndEmit();
        const postRetrySnap = await this.adapter.snapshot().catch(() => snap);
        this.armAiTimeout(postRetrySnap);
        return;
      }
      if (cp.lastSubmittedOutboundText && snap.draft.trim().length === 0) {
        cp.pendingOutboundText = cp.lastSubmittedOutboundText;
        cp.pendingNextRound = cp.round;
        cp.pendingNextRequestId = cp.requestId;
        cp.state = 'SEND_RESULT';
        cp.sendingOutbound = true;
        cp.phaseStartedAtMs = Date.now();
        cp.currentActivity = `已确认重试第 ${cp.round} 轮，正在重新提交并重置 ${this.aiTimeoutMaxRetries} 次自动重试额度...`;
        this.appendLog(
          'protocol',
          `用户确认超时重试：正在重新发送第 ${cp.round} 轮消息 (${cp.requestId})，重试计数已重置 (0/${this.aiTimeoutMaxRetries})`,
        );
        await this.persistAndEmit();
        await this.confirmAndSendPending({
          allowDocumentRebind: true,
          tabId: options?.tabId,
          forceResend: true,
        });
        return;
      }
    }

    this.armAiTimeout(snap);
  }

  /** True only while an outbound send belonging to the current (post-stop) run is in flight. */
  private isSendActive(): boolean {
    return this.sendInFlight && this.sendInFlightEpoch === this.runEpoch;
  }

  async stop(): Promise<void> {
    const stopEpoch = ++this.runEpoch;
    const targetCp = this.current;
    const isStopStale = () => this.runEpoch !== stopEpoch || this.current !== targetCp;
    this.stopRequested = true;
    this.activeToolBatch = false;
    this.activeSubagentWait = false;
    this.activeJobWait = false;
    this.stoppedByUser = true;
    this.pauseRequested = true;
    this.pausedByUser = false;
    this.pausedByUiDisconnect = false;
    this.pendingSteerImages = [];
    this.pendingResultImages = [];
    this.clearAiTimer();

    if (this.approvalResolver) {
      const resolve = this.approvalResolver;
      this.approvalResolver = null;
      resolve('reject');
    }

    await this.adapter.stopGeneration().catch(() => undefined);
    if (isStopStale()) return;
    await this.jobReactor.stopAll().catch(() => undefined);
    if (isStopStale()) return;

    if (this.activeFlowBatchInFlight) {
      this.activeFlowBatchInFlight = false;
      await this.host
        .pauseFlowBatch?.({ reason: 'USER_STOPPED_TASK' })
        .catch(() => undefined);
      if (isStopStale()) return;
    }

    if (!this.subagentContext && this.orchestrator) {
      await this.orchestrator.stopAll().catch(() => undefined);
    }

    if (targetCp && !isStopStale()) {
      targetCp.state = 'STOPPING';
      await this.persistAndEmit().catch(() => {
        this.emit();
      });
      if (isStopStale()) return;

      if (targetCp.activeJobId) {
        const jobTarget = this.activeJobTarget;
        await this.host
          .stopJob({
            sessionId: jobTarget?.sessionId ?? targetCp.sessionId,
            workspaceId: jobTarget?.workspaceId ?? targetCp.binding.workspaceId,
            jobId: targetCp.activeJobId,
          })
          .catch(() => undefined);
        if (isStopStale()) return;
        targetCp.activeJobId = null;
        this.activeJobTarget = null;
      }

      await this.host.closeSession(targetCp.sessionId).catch(() => undefined);
      if (isStopStale()) return;
      this.boundFolderSessions.clear();
      this.needsHostRebind = true;

      targetCp.pendingApproval = null;
      targetCp.pendingFileLock = null;
      this.pendingFileLockBatch = null;
      targetCp.pendingOutboundText = null;
      delete targetCp.pendingFollowUp;
      targetCp.lastSubmittedOutboundText = null;
      targetCp.sendingOutbound = false;
      targetCp.timeoutPaused = false;
      targetCp.aiQuestion = null;
      targetCp.aiQuestionOptions = null;
      targetCp.driftPaused = false;
      targetCp.platformBlockedPaused = false;
      targetCp.routeMismatchPaused = false;
      targetCp.aiTimeoutNextRetryAtMs = null;
      this.streamRetryTracker.reset();
      targetCp.state = 'PAUSED';
      targetCp.pauseReason = '任务已停止，子代理、本地子进程与临时授权已回收';
      this.appendLog('info', '停止任务，已清理会话授权、子代理与运行中进程');
      await this.persistAndEmit().catch(() => {
        this.emit();
      });
    }
  }

  async setPreferences(patch: {
    mode?: PermissionMode;
    approvalPolicy?: ApprovalPolicy;
    autoSend?: boolean;
    aiTimeoutMs?: number;
    aiTimeoutMaxRetries?: number;
  }): Promise<void> {
    if (patch.approvalPolicy !== undefined) {
      this.approvalPolicy = normalizeApprovalPolicy(patch.approvalPolicy);
      this.orchestrator?.setApprovalPolicy?.(this.approvalPolicy);
    }
    if (
      typeof patch.aiTimeoutMs === 'number' &&
      Number.isFinite(patch.aiTimeoutMs) &&
      patch.aiTimeoutMs > 0
    ) {
      this.aiTimeoutMs = patch.aiTimeoutMs;
      if (this.current?.state === 'WAIT_AI' && !this.timeoutHandlingInFlight) {
        this.rescheduleAiIdleTimer();
      }
    }
    if (typeof patch.aiTimeoutMaxRetries === 'number' && Number.isFinite(patch.aiTimeoutMaxRetries)) {
      this.aiTimeoutMaxRetries = clampRetryCount(
        patch.aiTimeoutMaxRetries,
        DEFAULT_MAX_AI_TIMEOUT_RETRIES,
        MAX_STREAM_MAX_RETRIES,
      );
      this.streamRetryTracker.setMaxRetries(this.aiTimeoutMaxRetries);
      if (this.current) {
        this.current.aiTimeoutMaxRetries = this.aiTimeoutMaxRetries;
      }
    }
    if (!this.current) return;
    if (patch.mode) {
      this.current.mode = patch.mode;
    }
    if (patch.approvalPolicy !== undefined) {
      this.current.approvalPolicy = this.approvalPolicy;
      if (
        this.approvalResolver &&
        this.current.pendingApproval &&
        shouldAutoApprovePreview(this.approvalPolicy, this.current.pendingApproval.preview)
      ) {
        this.pendingApprovalAutoPolicy = this.approvalPolicy;
        const resolve = this.approvalResolver;
        this.approvalResolver = null;
        resolve('allow_once');
      }
      this.syncSubagentSnapshot();
    }
    if (typeof patch.autoSend === 'boolean') {
      this.current.autoSend = patch.autoSend;
    }
    await this.persistAndEmit();
  }

  async enqueueFollowUp(
    message: string,
    options?: { images?: ComposerImageAttachment[] },
  ): Promise<QueuedFollowUpMessage | null> {
    const trimmed = message.trim();
    if (!this.current || !trimmed) return null;
    if (!this.current.followUpQueue) {
      this.current.followUpQueue = [];
    }
    this.followUpSeq += 1;
    const item: QueuedFollowUpMessage = {
      id: `fq-${Date.now().toString(36)}-${this.followUpSeq}`,
      text: trimmed,
      createdAtMs: Date.now(),
      ...(options?.images && options.images.length > 0 ? { images: [...options.images] } : {}),
    };
    this.current.followUpQueue.push(item);
    this.appendLog('info', `已加入后续排队消息 (#${this.current.followUpQueue.length})：${trimmed.slice(0, 80)}`);
    await this.persistAndEmit();
    return item;
  }

  async editQueuedFollowUp(id: string, message: string): Promise<boolean> {
    const trimmed = message.trim();
    const queue = this.current?.followUpQueue;
    if (!this.current || !queue || !trimmed) return false;
    const item = queue.find((q) => q.id === id);
    if (!item) return false;
    item.text = trimmed;
    item.updatedAtMs = Date.now();
    this.appendLog('info', `已更新排队消息：${trimmed.slice(0, 80)}`);
    await this.persistAndEmit();
    return true;
  }

  async deleteQueuedFollowUp(id: string): Promise<boolean> {
    const queue = this.current?.followUpQueue;
    if (!this.current || !queue) return false;
    const idx = queue.findIndex((q) => q.id === id);
    if (idx < 0) return false;
    const [removed] = queue.splice(idx, 1);
    if (removed) {
      this.appendLog('info', `已移除排队消息：${removed.text.slice(0, 80)}`);
    }
    await this.persistAndEmit();
    return true;
  }

  async steerQueuedFollowUp(id: string): Promise<SteerDeliveryOutcome> {
    const queue = this.current?.followUpQueue;
    if (!this.current || !queue) return 'noop';
    const idx = queue.findIndex((q) => q.id === id);
    if (idx < 0) return 'noop';
    const [item] = queue.splice(idx, 1);
    if (!item) return 'noop';
    await this.persistAndEmit();
    try {
      return await this.steerImmediately(
        item.text,
        item.images && item.images.length > 0 ? { images: item.images } : undefined,
      );
    } catch (err) {
      if (this.current?.followUpQueue) {
        this.current.followUpQueue.splice(Math.min(idx, this.current.followUpQueue.length), 0, item);
        await this.persistAndEmit();
      }
      throw err;
    }
  }

  async steerImmediately(
    instruction: string,
    options?: { images?: ComposerImageAttachment[]; deferOutboundSend?: boolean },
  ): Promise<SteerDeliveryOutcome> {
    const trimmed = instruction.trim();
    const cp = this.current;
    if (!cp || !trimmed) return 'noop';
    this.driftBudget.noteExplicitUserAction();
    this.missingEnvelopeBudget.noteExplicitUserAction();
    this.loopGuard.acknowledgeUserContinue();

    const directSubMatch = trimmed.match(/^@([a-zA-Z0-9_-]+)\s+([\s\S]+)$/);
    if (directSubMatch && this.orchestrator) {
      const targetId = directSubMatch[1]!;
      const msg = directSubMatch[2]!.trim();
      const exists = this.orchestrator.getSubagents().some((s) => s.subagentId === targetId);
      if (exists) {
        await this.orchestrator.steerSubagent(targetId, msg);
        this.appendLog('info', `已向子代理 ${targetId} 发送定向纠偏：${msg.slice(0, 60)}`);
        await this.persistAndEmit();
        return 'subagent';
      }
    }

    if (options?.images && options.images.length > 0) {
      this.pendingSteerImages = [...options.images];
    }

    // If session is idle/completed/paused without pending outbound or approval, continue directly.
    if (
      cp.state === 'COMPLETED' ||
      cp.state === 'IDLE' ||
      (cp.state === 'PAUSED' && !cp.pendingOutboundText && !cp.pendingApproval)
    ) {
      await this.continueUserConversation({
        userMessage: trimmed,
        mode: cp.mode,
        approvalPolicy: this.approvalPolicy,
        autoSend: cp.autoSend,
        agentAllowedCommands: cp.agentAllowedCommands,
        sendImmediately: this.uiPanelConnected || Boolean(this.subagentContext),
        ...(options?.deferOutboundSend ? { deferOutboundSend: true } : {}),
      });
      return 'continued';
    }

    // If waiting for manual send confirmation on a staged message, prepend steering right into it.
    if (cp.state === 'SEND_RESULT' && !cp.sendingOutbound && cp.pendingOutboundText) {
      cp.pendingOutboundText = `[用户在执行中直接插队的新指令，请优先遵循]\n- ${trimmed}\n\n${cp.pendingOutboundText}`;
      this.pushMessage({
        id: `msg-steer-${Date.now().toString(36)}`,
        role: 'user',
        round: cp.round,
        timestampMs: Date.now(),
        parts: [{ kind: 'steering', text: trimmed }],
      });
      this.appendLog('info', `已直接插队注入待发送消息：${trimmed.slice(0, 80)}`);
      await this.persistAndEmit();
      return 'injected';
    }

    // When actively waiting for model reply, interrupt generation (only if actually generating)
    // and dispatch the steering/continuation turn immediately.
    if (cp.state === 'WAIT_AI' && !this.isSendActive() && !this.timeoutHandlingInFlight) {
      this.clearAiTimer();
      const beforeStop = await this.adapter.snapshot().catch(() => null);
      const wasActivelyGenerating = Boolean(
        !beforeStop || beforeStop.generating || beforeStop.cloudToolBusy,
      );

      let afterStop = beforeStop;
      if (wasActivelyGenerating) {
        await this.adapter.stopGeneration().catch(() => undefined);
        afterStop = await this.adapter.snapshot().catch(() => null);
        if (this.stopSettleDelayMs > 0) {
          const stepMs = Math.max(40, Math.min(200, this.stopSettleDelayMs));
          const maxWaitMs = Math.max(this.stopSettleDelayMs, 750);
          const deadline = Date.now() + maxWaitMs;
          while (
            afterStop &&
            (afterStop.generating || afterStop.cloudToolBusy) &&
            Date.now() < deadline &&
            !this.stopRequested &&
            this.current === cp
          ) {
            await new Promise((r) => setTimeout(r, stepMs));
            afterStop = await this.adapter.snapshot().catch(() => null);
          }
        }
      }

      if (this.stopRequested || this.current !== cp) {
        this.pendingSteerImages = [];
        return 'noop';
      }

      const sameBoundDoc = Boolean(
        afterStop &&
          afterStop.documentId === cp.binding.documentId &&
          (cp.binding.conversationKey === 'conv:new' ||
            afterStop.conversationKey === cp.binding.conversationKey),
      );

      if (sameBoundDoc && afterStop && !afterStop.generating && !afterStop.cloudToolBusy) {
        if (
          cp.binding.conversationKey === 'conv:new' &&
          afterStop.conversationKey !== 'conv:new'
        ) {
          cp.binding.conversationKey = afterStop.conversationKey;
          cp.binding.route = afterStop.route;
          this.awaitingInitialRouteUpgrade = false;
        }
        const isNewPartialTurn =
          afterStop.assistantTurnCount > (cp.waitBaselineCount ?? 0) ||
          (Boolean(afterStop.assistantMessageKey) &&
            afterStop.assistantMessageKey !== cp.waitBaselineKey);
        const afterStopSig = this.computeTurnSignature(afterStop);
        const prevTurnMissedGcb =
          !wasActivelyGenerating &&
          !isNewPartialTurn &&
          afterStop.text.trim().length > 0 &&
          afterStop.gcbCodeBlocks.length === 0 &&
          !this.hasMatchingGcbEnvelope(afterStop, cp) &&
          (this.lastCompletedTurnMissedEnvelope ||
            afterStopSig === cp.lastProcessedTurnSignature);

        if (afterStop.text.trim().length > 0 && !this.hasMatchingGcbEnvelope(afterStop, cp)) {
          this.ignoredPreEditSignatures.add(afterStopSig);
          if (isNewPartialTurn) {
            const partialProse = stripRenderedGcbBlocks(
              afterStop.displayProse ?? afterStop.text,
            ).trim();
            if (partialProse) {
              this.pushMessage({
                id: `msg-partial-r${cp.round}-${Date.now().toString(36)}`,
                role: 'assistant',
                round: cp.round,
                timestampMs: Date.now(),
                parts: [
                  {
                    kind: 'text',
                    text: wasActivelyGenerating
                      ? `${partialProse}\n\n_(已因用户直接插队中断)_`
                      : partialProse,
                  },
                ],
              });
            }
          }
        }
        this.clearStreamingPreview(cp);

        const priorSteers = cp.steeringQueue?.splice(0) ?? [];
        const allSteers = [...priorSteers, trimmed];
        const nextRound = cp.round + 1;
        const nextReq = `r${nextRound}`;
        this.normalizeCheckpointRoundLimit(cp, nextRound);

        const platformLabel = resolvePlatformStatusLabel(cp.platform);
        const isIdleContinuation = !wasActivelyGenerating;
        const isPureContinue = allSteers.length === 1 && isPureContinuationCue(trimmed);
        const priorWasRefusal =
          Boolean(cp.refusalPaused) ||
          (cp.consecutiveCapabilityRefusals ?? 0) > 0 ||
          isAnyModelCapabilityRefusal(afterStop.gcbCodeBlocks.length === 0 ? afterStop.text : '');
        const activeTaskGoal = this.getActiveUserTaskIntentText(cp);
        const recentProse = getLastAssistantProse(cp);
        const needsProtocolGuidance =
          prevTurnMissedGcb ||
          priorWasRefusal ||
          (isIdleContinuation &&
            isPureContinue &&
            afterStop.gcbCodeBlocks.length === 0 &&
            afterStop.text.trim().length > 0);
        const headerLine = isIdleContinuation
          ? '[用户追问 · 请在当前会话上下文基础上继续]'
          : isPureContinue
            ? '[用户在生成中补充提示 · 请继续当前思路并在末尾输出工具块]'
            : '[用户在生成中直接插队纠偏 · 请立即停止上轮未完成思路并优先遵循]';
        const effectiveGoal = isPureContinue && activeTaskGoal ? activeTaskGoal : trimmed;
        const hintedTools = inferHintedToolsFromProse(
          recentProse || (!isAnyModelCapabilityRefusal(afterStop.text) ? afterStop.text : '') || effectiveGoal,
        );
        const guidanceTail = priorWasRefusal
          ? buildRefusalSafeRecoveryPrompt({
              session: cp.sessionId,
              request: nextReq,
              round: nextRound,
              projectName: cp.projectName,
              os: cp.os,
              mode: cp.mode,
              enableSubagents: !this.subagentContext,
              preferredTool: hintedTools[0],
              hintedTools,
              taskContext: effectiveGoal,
              recentProgress: recentProse,
              omitHeader: true,
              omitRoundIdentity: true,
            })
          : needsProtocolGuidance
            ? [
                isPureContinue && activeTaskGoal && activeTaskGoal !== trimmed
                  ? `[当前任务目标] ${activeTaskGoal.replace(/\s+/g, ' ').trim().slice(0, 180)}`
                  : '',
                buildMissingEnvelopeGuidance(
                  { session: cp.sessionId, request: nextReq, round: nextRound },
                  hintedTools,
                ),
              ]
                .filter(Boolean)
                .join('\n')
            : '请基于最新指令在同一条可见回复末尾立即输出唯一 1 个完整闭合的 ```gcb JSON 代码块（type="calls" | "ask" | "done"）并严格回显本轮标识（v=1、session、request、整数 round）；思考过程不会被解析，切勿仅输出纯文本行动预告或空回复而不附带代码块。';

        this.lastCompletedTurnMissedEnvelope = false;
        cp.refusalPaused = false;
        cp.pendingNextRound = nextRound;
        cp.pendingNextRequestId = nextReq;
        cp.pendingOutboundText = [
          headerLine,
          allSteers.length > 1 ? allSteers.map((s) => `- ${s}`).join('\n') : trimmed,
          '',
          `[本轮标识] v=1 | session="${cp.sessionId}" | request="${nextReq}" | round=${nextRound}`,
          guidanceTail,
        ].join('\n');
        const shouldSendNow = this.uiPanelConnected || Boolean(this.subagentContext);
        cp.state = 'SEND_RESULT';
        cp.sendingOutbound = shouldSendNow;
        cp.phaseStartedAtMs = Date.now();
        cp.pauseReason = shouldSendNow
          ? null
          : isIdleContinuation
            ? `已准备第 ${nextRound} 轮后续指令，等待确认发送至 ${platformLabel}`
            : `已准备第 ${nextRound} 轮插队指令，等待确认发送至 ${platformLabel}`;
        cp.currentActivity = shouldSendNow
          ? isIdleContinuation
            ? `当前页面未在生成，正在直接发送后续指令至 ${platformLabel}...`
            : `已中断当前生成，正在直接插队发送到 ${platformLabel}...`
          : isIdleContinuation
            ? `已准备后续指令，等待确认发送至 ${platformLabel}`
            : `已中断当前生成，等待确认发送插队指令至 ${platformLabel}`;
        this.pushMessage({
          id: `${isIdleContinuation ? 'msg-u' : 'msg-steer'}-${Date.now().toString(36)}`,
          role: 'user',
          round: nextRound,
          timestampMs: Date.now(),
          parts: [{ kind: isIdleContinuation ? 'text' : 'steering', text: trimmed }],
        });
        this.appendLog(
          'info',
          isIdleContinuation
            ? `页面当前未在生成，已直接发送后续指令${needsProtocolGuidance ? '（附带协议补发提醒）' : ''}：${trimmed.slice(0, 80)}`
            : `已中断当前生成并直接插队发送：${trimmed.slice(0, 80)}`,
        );
        await this.persistAndEmit();
        if (shouldSendNow && !options?.deferOutboundSend) {
          await this.confirmAndSendPending({ initialSnapshot: afterStop });
        }
        return isIdleContinuation ? 'continued' : 'interrupted';
      }

      // Could not stop cleanly (still generating or switched tab): re-arm listener & fall back to queue injection.
      if (cp.state === 'WAIT_AI') {
        this.armAiTimeout(afterStop ?? undefined);
      }
    }

    await this.enqueueSteering(trimmed, {
      ...(options?.images && options.images.length > 0 ? { images: options.images } : {}),
    });
    return 'injected';
  }

  async enqueueSteering(
    instruction: string,
    options?: { interrupt?: boolean; images?: ComposerImageAttachment[] },
  ): Promise<void> {
    if (options?.interrupt) {
      await this.steerImmediately(
        instruction,
        options.images && options.images.length > 0 ? { images: options.images } : undefined,
      );
      return;
    }
    const trimmed = instruction.trim();
    if (!this.current || !trimmed) return;
    this.driftBudget.noteExplicitUserAction();
    this.missingEnvelopeBudget.noteExplicitUserAction();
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

    if (options?.images && options.images.length > 0) {
      this.pendingSteerImages = [...options.images];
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
    const originalGoal = (
      this.getActiveUserTaskIntentText(cp) ||
      extractSubstantiveUserGoalFromMessages(cp.messages) ||
      cp.title ||
      ''
    )
      .trim()
      .slice(0, 1200);
    const filesLine = cp.modifiedFiles.length > 0 ? cp.modifiedFiles.join(', ') : '无';
    const subLines = (cp.subagents ?? [])
      .map(
        (s) =>
          `- [${s.role}] ${s.subagentId} (${s.status}): ${(s.summary ?? s.currentActivity).slice(0, 140)}`,
      )
      .join('\n');
    const cleanLogs = cp.logs
      .filter((l) => !isRefusalOrProtocolNoiseText(l.summary))
      .slice(-8)
      .map((l) => `- [R${l.round}] ${l.summary}`)
      .join('\n');
    const cleanPauseReason =
      cp.pauseReason && !isRefusalOrProtocolNoiseText(cp.pauseReason) ? cp.pauseReason : '';
    const lastProse = getLastAssistantProse(cp);
    const cleanLastProse =
      lastProse && !isRefusalOrProtocolNoiseText(lastProse)
        ? lastProse.replace(/\s+/g, ' ').trim().slice(0, 400)
        : '';
    return [
      `# 会话交接摘要（项目：${cp.projectName} · 原会话 ${cp.sessionId}）`,
      originalGoal ? `- 原任务目标：${originalGoal}` : '',
      `- 已完成轮次：${formatRoundLabel(cp.round, cp.maxRounds)}`,
      `- 已修改文件：${filesLine}`,
      `- Host 权威测试状态：${cp.testStatus}`,
      cleanPauseReason ? `- 当前状态/卡点：${cleanPauseReason}` : '',
      subLines ? `## 子代理产出摘要\n${subLines}` : '',
      cleanLastProse ? `## 上一阶段代码分析/进度摘要\n${cleanLastProse}` : '',
      '## 最近关键进展',
      cleanLogs || '- 无',
      '\n请基于上述上下文在新会话中继续推进未完成目标。',
    ]
      .filter(Boolean)
      .join('\n');
  }

  private async onHostDisconnected(reason: string): Promise<void> {
    this.clearAiTimer();
    this.needsHostRebind = true;
    this.boundFolderSessions.clear();
    if (!this.current) return;
    if (
      this.current.state === 'COMPLETED' ||
      this.current.state === 'FAILED' ||
      this.current.state === 'IDLE'
    ) {
      return;
    }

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

      if (
        cp.state === 'COMPLETED' ||
        cp.state === 'FAILED' ||
        cp.state === 'IDLE' ||
        cp.state === 'STOPPING'
      ) {
        return;
      }

      if (event.currentKey === cp.binding.conversationKey) {
        if (
          cp.state === 'PAUSED' &&
          (this.pausedByRouteSwitch || cp.routeMismatchPaused) &&
          event.snapshot.documentId === cp.binding.documentId
        ) {
          await this.resume({ deferImmediateTurnCheck: true });
        } else if (
          !this.subagentContext &&
          cp.state === 'PAUSED' &&
          (event.snapshot.generating ||
            event.snapshot.cloudToolBusy ||
            Boolean(event.snapshot.nativeConfirmationPending))
        ) {
          await this.reconcileWithLivePageSnapshot(event.snapshot, { source: 'adapter_event' });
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
      const errDecision = classifySnapshotError({
        platformBlocked: true,
        error: event.snapshot.error ?? event.reason,
      });
      if (
        cp.state === 'WAIT_AI' &&
        errDecision &&
        errDecision.policy === 'server_directed'
      ) {
        void this.handleAiIdleTimeout(this.aiWaitEpoch, errDecision);
        return;
      }
      cp.platformBlockedPaused = true;
      cp.platformBlockKind =
        event.blockKind ?? event.snapshot.platformBlockKind ?? 'platform_blocked';
      this.subagentContext?.onPlatformBlocked?.();
      await this.transitionToPaused(
        errDecision?.reason ?? `平台限制 [PLATFORM_BLOCKED]：${event.reason}`,
      );
      return;
    }

    if (event.type === 'native_confirmation_pending') {
      await this.tryLockInitialRouteUpgrade(event.snapshot);
      if (
        event.snapshot.documentId === cp.binding.documentId &&
        event.snapshot.conversationKey === cp.binding.conversationKey
      ) {
        if (cp.state === 'WAIT_AI') {
          this.refreshAiIdleDeadline();
        }
        cp.nativeConfirmationPending = event.summary;
        cp.currentActivity = `等待你在 ${resolvePlatformStatusLabel(cp.platform)} 网页端确认云端连接器操作：${event.summary}`;
        await this.persistAndEmit();
      }
      return;
    }

    if (event.type === 'snapshot') {
      await this.tryLockInitialRouteUpgrade(event.snapshot);
      this.maybeClearIgnoredPreEditSignatures(event.snapshot, cp);
      if (
        !this.subagentContext &&
        cp.state === 'PAUSED' &&
        (event.snapshot.generating ||
          event.snapshot.cloudToolBusy ||
          Boolean(event.snapshot.nativeConfirmationPending))
      ) {
        const synced = await this.reconcileWithLivePageSnapshot(event.snapshot, {
          source: 'adapter_event',
        });
        if (synced) return;
      }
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
      if (cp.state === 'PAUSED') {
        if (
          !this.subagentContext &&
          (event.snapshot.generating ||
            event.snapshot.cloudToolBusy ||
            Boolean(event.snapshot.nativeConfirmationPending))
        ) {
          await this.reconcileWithLivePageSnapshot(event.snapshot, { source: 'adapter_event' });
        }
        return;
      }
      if (cp.state !== 'WAIT_AI') return;
      await this.tryLockInitialRouteUpgrade(event.snapshot);
      if (
        event.snapshot.documentId !== cp.binding.documentId ||
        event.snapshot.conversationKey !== cp.binding.conversationKey
      ) {
        return;
      }
      this.maybeClearIgnoredPreEditSignatures(event.snapshot, cp);
      const nextPendingThought =
        event.snapshot.pendingAssistantTurn && event.snapshot.generating
          ? (event.snapshot.thinkingStatus ?? '').trim() || null
          : null;
      if (nextPendingThought) {
        this.noteAiStreamActivity(event.snapshot);
        if (
          (cp.streamingThought ?? null) !== nextPendingThought ||
          cp.streamingText !== null ||
          Boolean(cp.streamingInFence) ||
          cp.streamingPreview !== null
        ) {
          cp.streamingText = null;
          cp.streamingThought = nextPendingThought;
          cp.streamingInFence = false;
          cp.streamingPreview = null;
          this.emit();
        }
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
      this.noteAiStreamActivity(event.snapshot);
      // V6 P2.3: Record TTFT on first streaming token/content of the turn
      if (!this.currentTurnTtftRecorded && this.currentTurnWaitStartedAtMs !== null) {
        const ttftMs = Math.max(0, Date.now() - this.currentTurnWaitStartedAtMs);
        const prevCount = cp.ttftSampleCount ?? 0;
        const prevAvg = cp.avgTtftMs ?? ttftMs;
        cp.lastTurnTtftMs = ttftMs;
        cp.ttftSampleCount = prevCount + 1;
        cp.avgTtftMs = Math.round((prevAvg * prevCount + ttftMs) / (prevCount + 1));
        this.currentTurnTtftRecorded = true;
      }
      // V6 P2.2: Speculatively prefetch closed read-only gcb calls while AI finishes streaming
      if (
        event.snapshot.text.includes('```') &&
        !this.needsHostRebind &&
        this.host.isSessionBound?.(cp.sessionId) !== false
      ) {
        this.prefetchCache.maybePrefetchFromStreamingText(
          event.snapshot.text,
          { session: cp.sessionId, request: cp.requestId, round: cp.round },
          (prefetchCall) =>
            this.invokeSingleCall(
              prefetchCall,
              computeOperationId(cp.sessionId, cp.round, event.snapshot.assistantMessageKey, prefetchCall.id),
              undefined,
              undefined,
              true,
            ),
        );
      }
      const hasContentOrFence =
        event.snapshot.text.length > 0 || Boolean(event.snapshot.streamingGcbBlock);
      const filtered = hasContentOrFence
        ? filterStreamingGcbFence(event.snapshot.displayProse ?? event.snapshot.text)
        : null;
      const rawFrag = event.snapshot.streamingGcbRaw || filtered?.rawGcbFragment || '';
      const nextStreaming = filtered?.visibleProse || null;
      const nextThought = (event.snapshot.thinkingStatus ?? '').trim() || null;
      const nextInFence = Boolean(event.snapshot.streamingGcbBlock || filtered?.inGcbFence);
      const nextPreview = rawFrag ? (extractStreamingGcbPreview(rawFrag) ?? null) : null;
      const previewChanged =
        JSON.stringify(cp.streamingPreview ?? null) !== JSON.stringify(nextPreview);
      if (
        cp.streamingText !== nextStreaming ||
        (cp.streamingThought ?? null) !== nextThought ||
        Boolean(cp.streamingInFence) !== nextInFence ||
        previewChanged
      ) {
        cp.streamingText = nextStreaming;
        cp.streamingThought = nextThought;
        cp.streamingInFence = nextInFence;
        cp.streamingPreview = nextPreview;
        this.emit();
      }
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

      if (
        event.snapshot.gcbCodeBlocks.length === 0 &&
        event.snapshot.error &&
        classifySnapshotError(event.snapshot)
      ) {
        return;
      }

      const sig = this.computeTurnSignature(event.snapshot);
      this.maybeClearIgnoredPreEditSignatures(event.snapshot, cp);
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
    this.resetAiRetryState(cp);
    cp.lastSubmittedOutboundText = null;
    cp.state = 'PARSE';
    cp.phaseStartedAtMs = Date.now();
    cp.streamingText = null;
    cp.streamingThought = null;
    cp.streamingInFence = false;
    cp.streamingPreview = null;
    cp.nativeConfirmationPending = null;
    cp.currentActivity = '已收到模型完整回复，正在解析工具调用指令...';
    this.emit();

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
        parsed.kind === 'error' ? parsed.error : undefined,
        {
          skipMissingEnvelopeCheck: this.jobReactor.hasRunningJobs(),
          cleanDisplayProse: cleanProse,
        },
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
      }

      // Before treating a non-envelope turn as protocol drift, plain text, or a pause condition,
      // re-check the live left-pane Gemini / AI Studio session state so transient DOM glitches
      // (such as opening a sidebar Rename dialog) never interrupt a still-running generation.
      if (!env) {
        const liveSnap = await this.adapter.snapshot().catch(() => null);
        if (
          this.current === cp &&
          !this.stopRequested &&
          !this.pauseRequested &&
          liveSnap &&
          liveSnap.documentId === cp.binding.documentId &&
          (liveSnap.conversationKey === cp.binding.conversationKey ||
            (cp.binding.conversationKey === 'conv:new' && liveSnap.conversationKey !== 'conv:new')) &&
          (liveSnap.generating || liveSnap.cloudToolBusy || Boolean(liveSnap.nativeConfirmationPending))
        ) {
          await this.tryLockInitialRouteUpgrade(liveSnap);
          cp.lastProcessedTurnSignature = null;
          cp.nativeConfirmationPending = liveSnap.nativeConfirmationPending ?? null;
          cp.state = 'WAIT_AI';
          cp.phaseStartedAtMs = Date.now();
          const platformLabel = resolvePlatformStatusLabel(cp.platform);
          cp.currentActivity = liveSnap.nativeConfirmationPending
            ? `等待你在 ${platformLabel} 网页端确认云端连接器操作：${liveSnap.nativeConfirmationPending}`
            : `检测到左侧 ${platformLabel} 仍在生成第 ${cp.round} 轮回复，继续监听...`;
          this.clearStreamingPreview(cp);
          this.syncLiveStreamingPreviewFromSnapshot(cp, liveSnap);
          this.appendLog(
            'info',
            `复检左侧 ${platformLabel} 会话仍在运行中，忽略提前结束信号并继续监听`,
          );
          await this.persistAndEmit();
          this.armAiTimeout(liveSnap);
          return;
        }
      }

      if (!env && driftDiag.kind === 'recoverable_drift') {
        if (driftDiag.driftType === 'TYPE_F_MISSING_ENVELOPE') {
          const priorAssistantProse = getLastAssistantProse(cp);
          const preservedProse = stripRenderedGcbBlocks(baseProseSource, gcbCodeBlocks);
          await this.handleMissingEnvelopeTurn({
            cp,
            assistantText,
            cleanProse: preservedProse,
            reason: driftDiag.reason,
            priorAssistantProse,
            alreadyPushedProse: false,
          });
          return;
        }
        this.lastCompletedTurnMissedEnvelope = true;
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
        // In full-screen workbench the page composer is hidden and overwritten on send, so a leftover draft never blocks recovery.
        const hasComposerDraft = Boolean(
          latestSnap && !latestSnap.workbenchFull && latestSnap.draft.trim().length > 0,
        );
        const uiAvailable = this.uiPanelConnected || Boolean(this.subagentContext);
        const nextRound = cp.round + 1;
        const nextReq = `r${nextRound}`;
        const recoveryPrompt = driftDiag.buildRecoveryPrompt({
          session: cp.sessionId,
          request: nextReq,
          round: nextRound,
        });

        const auditDetail = driftDiag.rawJson
          ? `${driftDiag.rawJson.slice(0, 800)}\n---\n${assistantText.slice(0, 400)}`
          : gcbCodeBlocks.length > 0
            ? `${gcbCodeBlocks.join('\n').slice(0, 800)}\n---\n${assistantText.slice(0, 400)}`
            : assistantText.slice(0, 600);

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
            auditDetail,
          );
          cp.pendingOutboundText = recoveryPrompt;
          cp.pendingNextRound = nextRound;
          cp.pendingNextRequestId = nextReq;
          cp.driftPaused = false;
          cp.pauseReason = null;
          cp.state = 'SEND_RESULT';
          cp.sendingOutbound = true;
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
          cp.sendingOutbound = false;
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
        this.appendLog('error', breakerMsg, auditDetail);
        await this.transitionToPaused(breakerMsg);
        return;
      }
    }

    if (!env && parsed.kind === 'plain_text') {
      const priorAssistantProse = getLastAssistantProse(cp);
      const trimmedProse = cleanProse.trim();
      const anyCapabilityRefusal = isAnyModelCapabilityRefusal(trimmedProse);
      const questionDetected =
        Boolean(trimmedProse) && !anyCapabilityRefusal && isLikelyPlainTextQuestion(trimmedProse);
      const hasRunningJobs =
        this.jobReactor.hasRunningJobs() && !this.stopRequested && !this.pauseRequested;

      if (trimmedProse && (hasRunningJobs || anyCapabilityRefusal || questionDetected)) {
        this.pushMessage({
          id: `msg-a-${Date.now().toString(36)}`,
          role: 'assistant',
          round: cp.round,
          timestampMs: Date.now(),
          parts: [{ kind: 'text', text: trimmedProse }],
          isDriftRecoveryProse: anyCapabilityRefusal || undefined,
        });
      }
      if (hasRunningJobs) {
        cp.state = 'WAIT_JOBS';
        cp.phaseStartedAtMs = Date.now();
        cp.currentActivity = '后台异步命令仍在运行，等待退出后自动唤醒主代理...';
        this.appendLog('info', '进入 WAIT_JOBS 零轮询挂起态，等待后台作业退出自动唤醒');
        const jobWaitEpoch = this.runEpoch;
        this.activeJobWait = true;
        try {
          await this.persistAndEmit();
          if (this.current !== cp || this.runEpoch !== jobWaitEpoch) return;
          await this.jobReactor.waitForJobOrActivity();
        } finally {
          if (this.current === cp && this.runEpoch === jobWaitEpoch) this.activeJobWait = false;
        }
        if (this.stopRequested || this.runEpoch !== jobWaitEpoch || this.current !== cp) return;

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
          buildTurnProtocolFooter({
            session: cp.sessionId,
            request: nextReq,
            round: nextRound,
            label: '本轮标识',
            hint: '请基于上述最新完成结果，在同一条可见回复末尾立即输出唯一 1 个完整闭合的 ```gcb JSON 代码块（type="calls" | "ask" | "done"）并严格回显上述标识（v=1、session、request、整数 round）；思考过程不会被解析，切勿仅输出纯文本或空回复。',
          }),
        ]
          .filter(Boolean)
          .join('\n');
        if (this.pauseRequested || this.pausedByRouteSwitch) {
          await this.transitionToPaused(cp.pauseReason ?? '后台作业已完成，结果待发送');
          return;
        }
        const platformLabel = resolvePlatformStatusLabel(cp.platform);
        const willAutoSend =
          cp.autoSend && (this.uiPanelConnected || Boolean(this.subagentContext));
        cp.state = 'SEND_RESULT';
        cp.sendingOutbound = willAutoSend;
        cp.phaseStartedAtMs = Date.now();
        cp.currentActivity = willAutoSend
          ? `后台作业已完成并自动唤醒，正在自动发送至 ${platformLabel}...`
          : `后台作业已完成并自动唤醒，等待确认发送至 ${platformLabel}`;
        cp.pauseReason = willAutoSend
          ? null
          : `后台作业已完成，待你确认发送至 ${platformLabel}`;
        await this.persistAndEmit();
        if (willAutoSend) {
          await this.confirmAndSendPending();
        }
        return;
      }
      if (this.subagentContext && anyCapabilityRefusal) {
        const excerpt = trimmedProse.slice(0, 180);
        cp.finalSummary = `[子代理触发模型拒答/能力限制] 模型回复：「${excerpt}」。请主代理改用 list_files / search / read_files 在当前主会话中直接完成该子任务，切勿重复派发相同子代理。`;
        this.subagentContext.onPlatformBlocked?.();
        this.appendLog('error', `子代理触发模型拒答/能力限制：${excerpt}`);
        await this.transitionToFailed(`模型返回拒答/能力限制：${excerpt}`);
        return;
      }
      if (anyCapabilityRefusal) {
        this.lastCompletedTurnMissedEnvelope = true;
        const streak = (cp.consecutiveCapabilityRefusals ?? 0) + 1;
        cp.consecutiveCapabilityRefusals = streak;
        const excerpt = trimmedProse.slice(0, 120);
        const priorDriftConsumed = this.driftBudget.getRemaining() === 0;
        let hasComposerDraft = false;

        // Directly auto-retry 1-2 times (bounded by MAX_CAPABILITY_REFUSAL_AUTO_RETRIES and
        // missingEnvelopeBudget) on ANY capability refusal / language-model boilerplate reply
        // before pausing, since web models frequently emit transient false-positive refusals
        // that recover immediately on a calm pure-text JSON re-prompt.
        if (streak <= MAX_CAPABILITY_REFUSAL_AUTO_RETRIES) {
          const latestSnap = await this.adapter.snapshot().catch(() => null);
          hasComposerDraft = Boolean(
            latestSnap && !latestSnap.workbenchFull && latestSnap.draft.trim().length > 0,
          );
          const uiAvailable = this.uiPanelConnected || Boolean(this.subagentContext);
          if (
            this.missingEnvelopeBudget.canAutoRemind({
              autoSend: cp.autoSend,
              hasComposerDraft,
              uiAvailable,
              priorDriftConsumed,
            })
          ) {
            const step = this.missingEnvelopeBudget.consume(priorDriftConsumed);
            if (step) {
              const nextRound = cp.round + 1;
              const nextReq = `r${nextRound}`;
              this.normalizeCheckpointRoundLimit(cp, nextRound);
              const activeTaskGoal = this.getActiveUserTaskIntentText(cp);
              const hintedTools = inferHintedToolsFromProse(priorAssistantProse || activeTaskGoal);
              const effectiveHints =
                hintedTools.length > 0 ? hintedTools : (['read_files', 'edit_files', 'search'] as const);
              const reminderPrompt = buildRefusalSafeRecoveryPrompt({
                session: cp.sessionId,
                request: nextReq,
                round: nextRound,
                projectName: cp.projectName,
                os: cp.os,
                mode: cp.mode,
                enableSubagents: !this.subagentContext,
                preferredTool: effectiveHints[0],
                hintedTools: effectiveHints,
                taskContext: activeTaskGoal,
                recentProgress: priorAssistantProse,
                attempt: step.attempt,
              });
              const platformLabel = resolvePlatformStatusLabel(cp.platform);
              this.appendLog(
                'protocol',
                `[能力限制自动重试 ${step.attempt}/${step.max}] 检测到模型能力限制/拒答回复，已改用纯文本 JSON 提示重试`,
                trimmedProse.slice(0, 600),
              );
              cp.pendingOutboundText = reminderPrompt;
              cp.pendingNextRound = nextRound;
              cp.pendingNextRequestId = nextReq;
              cp.driftPaused = false;
              cp.refusalPaused = false;
              cp.pauseReason = null;
              cp.state = 'SEND_RESULT';
              cp.sendingOutbound = true;
              cp.phaseStartedAtMs = Date.now();
              cp.currentActivity = `检测到 ${platformLabel} 能力限制回复，正在自动重试 (${step.attempt}/${step.max})...`;
              await this.persistAndEmit();
              await this.confirmAndSendPending();
              return;
            }
          }
        }

        const maxAllowed = this.missingEnvelopeBudget.getMax(priorDriftConsumed);
        const usedRetries = this.missingEnvelopeBudget.getUsed();
        const retryExhaustedNote =
          usedRetries > 0 ? `已自动重试 ${usedRetries}/${maxAllowed} 次，` : '';
        cp.driftPaused = true;
        cp.refusalPaused = true;
        this.appendLog('error', `模型返回拒答/能力限制（连续第 ${streak} 次）：${excerpt}`);
        const pauseMsg = hasComposerDraft
          ? `模型返回拒答/能力限制（「${excerpt}」；输入框存在未发送草稿，已停止自动重试），推荐点击「新会话无损接续 →」在干净新会话续跑，或尝试「纯文本格式重试」/ 切换至备用通道`
          : streak >= 2
            ? `当前会话已连续 ${streak} 次触发模型拒答/能力限制（${retryExhaustedNote}最新回复：「${excerpt}」），上下文已被拒答记录污染，继续在本会话内发送提醒通常无法修正；推荐点击「新会话无损接续 →」在干净新会话续跑，或切换至备用通道`
            : `模型返回拒答/能力限制（「${excerpt}」），推荐点击「新会话无损接续 →」在干净新会话续跑，或尝试「纯文本格式重试」/ 切换至备用通道`;
        await this.transitionToPaused(pauseMsg);
        return;
      }
      const platformLabel = resolvePlatformStatusLabel(cp.platform);
      if (questionDetected) {
        this.lastCompletedTurnMissedEnvelope = true;
        if (this.subagentContext) {
          cp.finalSummary = trimmedProse.slice(0, 4000);
          this.appendLog('info', '子代理返回普通文本提问（无 GCB 工具块），已暂停');
          await this.transitionToPaused(
            `模型返回普通文本回复（未输出 gcb 代码块）：${trimmedProse.slice(0, 120)}`,
          );
          return;
        }
        this.appendLog('info', `${platformLabel} 返回普通文本提问（无 GCB 工具块），已暂停等待回复`);
        await this.transitionToPaused(
          `${platformLabel} 返回普通文本提问（未请求工具），任务已暂停；请直接回复或点击「提醒输出工具块并继续」`,
        );
        return;
      }
      const missingReason = trimmedProse
        ? `${platformLabel} 返回普通文本回复（未附带 \`\`\`gcb 工具代码块）`
        : `${platformLabel} 返回空回复（未输出任何可见文本或 \`\`\`gcb 工具代码块）`;
      await this.handleMissingEnvelopeTurn({
        cp,
        assistantText,
        cleanProse: trimmedProse,
        reason: missingReason,
        priorAssistantProse,
        alreadyPushedProse: false,
      });
      return;
    }

    if (!env && parsed.kind === 'error') {
      this.lastCompletedTurnMissedEnvelope = true;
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
    this.lastCompletedTurnMissedEnvelope = false;
    cp.consecutiveCapabilityRefusals = 0;
    cp.refusalPaused = false;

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
        cp.aiQuestionOptions = env.options ?? null;
        cp.finalSummary = `[需要主代理补充决策] ${env.question}`;
        await this.transitionToPaused(`子代理请求决策：${env.question}`);
        return;
      }
      cp.aiQuestion = env.question;
      cp.aiQuestionOptions = env.options ?? null;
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
          if (this.current === cp) this.applyHostTestStatus(exported.session.lastTestStatus);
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

      // If the user injected steering instructions before the model returned `done`,
      // preserve this turn's summary and continue immediately instead of dropping the steer!
      if (
        !this.subagentContext &&
        cp.steeringQueue &&
        cp.steeringQueue.length > 0 &&
        !this.stopRequested &&
        !this.pauseRequested
      ) {
        const pendingSteers = cp.steeringQueue.splice(0);
        const replyProse = cleanProse || env.summary;
        if (replyProse) {
          this.pushMessage({
            id: `msg-done-steer-${Date.now().toString(36)}`,
            role: 'assistant',
            round: cp.round,
            timestampMs: Date.now(),
            parts: [{ kind: 'text', text: replyProse }],
          });
        }
        const nextRound = cp.round + 1;
        const nextReq = `r${nextRound}`;
        this.normalizeCheckpointRoundLimit(cp, nextRound);
        const platformLabel = resolvePlatformStatusLabel(cp.platform);
        cp.pendingNextRound = nextRound;
        cp.pendingNextRequestId = nextReq;
        cp.pendingOutboundText = [
          '[用户在执行中补充的新指令，请优先遵循并继续处理]',
          pendingSteers.map((s) => `- ${s}`).join('\n'),
          '',
          buildTurnProtocolFooter({
            session: cp.sessionId,
            request: nextReq,
            round: nextRound,
            label: '本轮标识',
          }),
        ].join('\n');
        const willAutoSend = cp.autoSend && this.uiPanelConnected;
        cp.state = 'SEND_RESULT';
        cp.sendingOutbound = willAutoSend;
        cp.phaseStartedAtMs = Date.now();
        cp.currentActivity = willAutoSend
          ? `检测到待处理插队指令，正在自动发送到 ${platformLabel}...`
          : `检测到待处理插队指令，等待确认发送到 ${platformLabel}`;
        cp.pauseReason = willAutoSend ? null : `有待发送的插队纠偏指令，待确认发送至 ${platformLabel}`;
        this.appendLog('info', `本轮结束前收到 ${pendingSteers.length} 条插队指令，自动续跑下一轮`);
        await this.persistAndEmit();
        if (willAutoSend) {
          await this.confirmAndSendPending();
        }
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
      this.boundFolderSessions.clear();
      this.needsHostRebind = true;
      await this.persistAndEmit();

      // Auto-drain the next queued follow-up message once the active task finishes cleanly.
      if (
        !this.subagentContext &&
        cp.followUpQueue &&
        cp.followUpQueue.length > 0 &&
        !this.stopRequested &&
        !this.pauseRequested &&
        this.current === cp
      ) {
        const nextQueued = cp.followUpQueue[0]!;
        this.appendLog('info', `自动开始执行下一条排队消息：${nextQueued.text.slice(0, 80)}`);
        try {
          await this.continueUserConversation({
            userMessage: nextQueued.text,
            mode: cp.mode,
            approvalPolicy: this.approvalPolicy,
            autoSend: cp.autoSend,
            agentAllowedCommands: cp.agentAllowedCommands,
          }, nextQueued);
        } catch (err) {
          if (this.current === cp && (cp.pendingFollowUp?.id === nextQueued.id || cp.followUpQueue?.includes(nextQueued))) {
            const reason = `自动发送排队消息失败（已保留）：${err instanceof Error ? err.message : String(err)}`;
            this.appendLog('error', reason);
            await this.transitionToPaused(reason);
          }
        }
      }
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

    // V6 P1.3: Same-round read/write/command dependencies are executed sequentially via partitionRoundExecutionPipeline
    await this.executeToolBatch(env.calls, assistantMessageKey, cleanProse);
  }

  private async executeToolBatch(
    calls: ToolCallItem[],
    assistantMessageKey: string | null,
    assistantProse = '',
    resumeBatch?: {
      state: PendingFileLockBatchState;
      priorRetryAttempts: number;
      previousBlockedCallId: string;
    },
  ): Promise<void> {
    if (!this.current) return;
    const cp = this.current;
    const executionEpoch = this.runEpoch;
    this.activeToolBatch = true;
    try {
      if (!(await this.ensureHostSessionBound(cp))) return;
      if (this.current !== cp || this.runEpoch !== executionEpoch || this.stopRequested) return;
      await this.executeToolBatchInner(
        cp,
        calls,
        assistantMessageKey,
        assistantProse,
        resumeBatch,
      );
    } finally {
      if (this.current === cp && this.runEpoch === executionEpoch) this.activeToolBatch = false;
    }
  }

  private async executeToolBatchInner(
    cp: TaskCheckpoint,
    calls: ToolCallItem[],
    assistantMessageKey: string | null,
    assistantProse = '',
    resumeBatch?: {
      state: PendingFileLockBatchState;
      priorRetryAttempts: number;
      previousBlockedCallId: string;
    },
  ): Promise<void> {
    if (!resumeBatch) {
      this.pendingResultImages = [];
    }
    const resultsById = new Map<string, ToolResultItem>();
    for (const prev of resumeBatch?.state.completedResults ?? []) {
      resultsById.set(prev.id, prev);
    }
    const failuresForGate: BatchFailureEntry[] = [
      ...(resumeBatch?.state.failuresForGate ?? []),
    ];
    const spawnedGroups: Array<{ mode: 'parallel' | 'chain'; ids: string[] }> = [
      ...(resumeBatch?.state.spawnedGroups ?? []),
    ];
    let readCount = resumeBatch?.state.readCount ?? 0;
    let editCount = resumeBatch?.state.editCount ?? 0;
    let cmdCount = resumeBatch?.state.cmdCount ?? 0;
    let subCount = resumeBatch?.state.subCount ?? 0;

    const isReadOnlyCall = (c: ToolCallItem): boolean => {
      if (READ_ONLY_TOOLS.has(c.name)) return true;
      if (c.name.startsWith(LOCAL_MCP_PREFIX)) {
        const desc = this.mcpCatalog.findTool(c.name);
        return Boolean(desc?.effectiveReadOnly);
      }
      return false;
    };
    const pipeline = partitionRoundExecutionPipeline(calls, isReadOnlyCall);
    const readCalls = pipeline.initialParallelReads.filter((c) => !resultsById.has(c.id));
    const sequentialCalls = pipeline.sequentialCalls;
    const nextPendingSeq = sequentialCalls.find((c) => !resultsById.has(c.id));

    const isPureReadBatch = readCalls.length > 0 && sequentialCalls.length === 0;
    const batchEpoch = this.runEpoch;
    const isBatchAborted = () =>
      this.stopRequested || this.runEpoch !== batchEpoch || this.current !== cp;
    cp.state = 'EXECUTE';
    cp.phaseStartedAtMs = Date.now();
    cp.currentActivity = readCalls[0]
      ? describeToolCallActivity(readCalls[0])
      : nextPendingSeq
        ? describeToolCallActivity(nextPendingSeq)
        : '正在执行本地工具...';
    if (isPureReadBatch) {
      this.emit();
    } else {
      await this.persistAndEmit();
    }

    const readContext = {
      checkpoint: cp,
      assistantMessageKey,
      results: resultsById,
      failures: failuresForGate,
      invoke: (call: ToolCallItem, id: string) => this.invokeSingleCall(call, id, undefined),
      aborted: isBatchAborted,
    };
    if (readCalls.length > 0) {
      readCount += await dispatchParallelReads(readContext, readCalls, (more) => {
        if (more) this.emit();
        else if (!isPureReadBatch) return this.persistAndEmit();
      });
      if (isBatchAborted()) return;
    }

    // 2. Run orchestration, mutating, dependent-read, and job-control calls sequentially in declared order
    let priorFileMutationFailed = false;
    for (let seqIdx = 0; seqIdx < sequentialCalls.length; seqIdx++) {
      const call = sequentialCalls[seqIdx]!;
      if (resultsById.has(call.id)) continue;
      if (isBatchAborted()) return;

      // V6 P1.3: Post-mutation dependent read-only calls run in declared sequential order
      if (isReadOnlyCall(call)) {
        readCount += await dispatchRead(readContext, call);
        if (isBatchAborted()) return;
        continue;
      }

      // V6 P1.3: Skip dependent shell commands if an earlier file edit/write in the same round failed
      if (priorFileMutationFailed && (call.name === 'run_command' || call.name === 'start_job')) {
        resultsById.set(call.id, {
          id: call.id,
          ok: false,
          error: {
            code: 'INVALID_ARGS',
            message: 'SKIPPED_DUE_TO_PRIOR_FAILURE: 同轮前置文件修改失败，已跳过后续命令执行',
            retryable: true,
          },
        });
        continue;
      }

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
        if (willWaitSubagents) this.activeSubagentWait = true;
        let orchRes: Awaited<ReturnType<SubagentOrchestratorDelegate['handleOrchestrationCall']>>;
        try {
          await this.persistAndEmit();
          if (isBatchAborted()) return;
          orchRes = await this.orchestrator.handleOrchestrationCall(cp, call);
        } finally {
          if (!isBatchAborted()) this.activeSubagentWait = false;
        }
        if (isBatchAborted()) return;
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
      let previewDiff: string | undefined;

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

      let resolvedTarget: {
        sessionId: string;
        workspaceId: string;
        forwardedArgs: Record<string, unknown>;
        folderLabel: string | null;
        isSecondary: boolean;
      };
      try {
        resolvedTarget = await this.resolveToolExecutionTarget(cp, call);
      } catch (err) {
        const rpcErr = this.toProtocolError(err);
        resultsById.set(call.id, { id: call.id, ok: false, error: rpcErr });
        failuresForGate.push({
          toolName: call.name,
          code: rpcErr.code,
          message: rpcErr.message,
        });
        this.appendLog('error', `目录路由失败 (${call.name})：${rpcErr.message}`);
        continue;
      }

      if (MUTATING_TOOLS.has(call.name) || call.name.startsWith(LOCAL_MCP_PREFIX)) {
        let preview: ToolPreviewInfo;
        try {
          preview = await this.host.previewTool({
            sessionId: resolvedTarget.sessionId,
            workspaceId: resolvedTarget.workspaceId,
            operationId: opId,
            name: call.name,
            args: resolvedTarget.forwardedArgs,
          });
        } catch (err) {
          const rpcErr = this.toProtocolError(err);
          const parsedLocks = parseFileLockError(rpcErr);
          if (parsedLocks.length > 0) {
            await this.pauseForFileLockConflict({
              cp,
              calls,
              remainingSequentialCalls: sequentialCalls.slice(seqIdx),
              call,
              operationId: opId,
              resolvedTarget,
              parsedLocks,
              rawMessage: rpcErr.message,
              assistantMessageKey,
              assistantProse,
              resultsById,
              spawnedGroups,
              readCount,
              editCount,
              cmdCount,
              subCount,
              failuresForGate,
              resumeBatch,
            });
            return;
          }
          resultsById.set(call.id, { id: call.id, ok: false, error: rpcErr });
          if (call.name === 'edit_files' || call.name === 'write_file') {
            priorFileMutationFailed = true;
          }
          failuresForGate.push({
            toolName: call.name,
            code: rpcErr.code,
            message: rpcErr.message,
            argsDigest: safeArgsDigest(call.args),
          });
          this.appendLog('error', `预览失败 (${call.name})：${rpcErr.message}`);
          continue;
        }

        previewDiff =
          typeof preview.diff === 'string' && preview.diff.trim().length > 0
            ? preview.diff
            : undefined;

        if (preview.requiresApproval) {
          const sessionAutoApproved =
            this.sessionAllowAllApprovals || Boolean(cp.sessionAllowAllApprovals);
          const autoApprovedByPolicy: ApprovalPolicy | 'session' | null = sessionAutoApproved
            ? 'session'
            : call.name !== 'flow_batch_run' &&
                shouldAutoApprovePreview(this.approvalPolicy, preview)
              ? this.approvalPolicy
              : null;
          if (autoApprovedByPolicy) {
            const grant = await this.host.approveTool({
              sessionId: resolvedTarget.sessionId,
              workspaceId: resolvedTarget.workspaceId,
              operationId: opId,
              name: call.name,
              args: resolvedTarget.forwardedArgs,
              decision: 'allow_once',
            });
            approvalId = grant.approvalId;
            const policyLabel =
              autoApprovedByPolicy === 'session'
                ? '本次会话自动放行'
                : autoApprovedByPolicy === 'full_access'
                  ? 'Full access'
                  : '智能放行';
            this.appendLog(
              'approval',
              `${policyLabel} 自动批准：${preview.summary}`,
              preview.diff ?? preview.command,
              {
                toolName: call.name,
                status: 'ok',
                commandLine: preview.command ?? extractCommandLineFromArgs(call.args),
                targetPaths: preview.files?.length
                  ? preview.files
                      .map((f) =>
                        typeof f === 'string' ? f : String((f as { path?: unknown }).path ?? ''),
                      )
                      .filter(Boolean)
                  : extractTargetPathsFromArgs(call.args),
                argsJson: JSON.stringify(call.args, null, 2),
                subagentId: this.subagentContext?.subagentId,
              },
            );
          } else {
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
              subagentId: this.subagentContext?.subagentId,
            });
            const decisionPromise = this.subagentContext
              ? null
              : this.waitForUserApproval();
            await this.persistAndEmit();

            const decision = this.subagentContext
              ? await this.subagentContext.requestParentApproval(approvalEntry)
              : await decisionPromise!;
            const resolvedByAutoPolicy = this.pendingApprovalAutoPolicy;
            this.pendingApprovalAutoPolicy = null;
            cp.pendingApproval = this.orchestrator?.hasPendingSubagentApproval() ?? null;

            if (isBatchAborted()) return;

            if (decision === 'reject') {
              await this.host
                .approveTool({
                  sessionId: resolvedTarget.sessionId,
                  workspaceId: resolvedTarget.workspaceId,
                  operationId: opId,
                  name: call.name,
                  args: resolvedTarget.forwardedArgs,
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
              sessionId: resolvedTarget.sessionId,
              workspaceId: resolvedTarget.workspaceId,
              operationId: opId,
              name: call.name,
              args: resolvedTarget.forwardedArgs,
              decision: 'allow_once',
            });
            approvalId = grant.approvalId;
            this.appendLog(
              'approval',
              resolvedByAutoPolicy === 'session'
                ? `用户允许（本次会话内都允许）：${preview.summary}`
                : resolvedByAutoPolicy
                  ? `${resolvedByAutoPolicy === 'full_access' ? 'Full access' : '智能放行'} 已自动放行：${preview.summary}`
                  : `用户允许一次：${preview.summary}`,
            );
          }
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
      if (isBatchAborted()) return;

      let resultItem: ToolResultItem;
      if (reactorTargetJob) {
        this.activeJobWait = true;
        let waited: Awaited<ReturnType<BackgroundJobReactor['waitForJobOrActivity']>>;
        try {
          waited = await this.jobReactor.waitForJobOrActivity(reactorTargetJob.jobId);
        } finally {
          if (!isBatchAborted()) this.activeJobWait = false;
        }
        if (isBatchAborted()) return;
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
        resultItem = await this.invokeSingleCall(
          call,
          opId,
          approvalId,
          resolvedTarget,
          false,
          previewDiff,
        );
      }
      if (isBatchAborted()) return;

      tracked.status = resultItem.ok
        ? 'SUCCEEDED'
        : resultItem.error?.code === 'UNKNOWN_OUTCOME'
          ? 'UNKNOWN'
          : 'FAILED';
      tracked.result = compactTrackedResult(resultItem);
      resultsById.set(call.id, resultItem);
      this.applyToolTestStatus(call.name, resultItem);

      if (resultItem.ok && resultItem.data) {
        if (call.name === 'edit_files' || call.name === 'write_file') {
          if (resultItem.data.rolledBack !== true) {
            const appliedFiles = Array.isArray(resultItem.data.files)
              ? (resultItem.data.files as Array<{ path?: string }>)
              : [];
            editCount += Math.max(1, appliedFiles.length);
            for (const f of appliedFiles) {
              if (!f.path) continue;
              const labelPath =
                resolvedTarget.isSecondary && resolvedTarget.folderLabel
                  ? `${resolvedTarget.folderLabel}/${f.path}`
                  : f.path;
              if (!cp.modifiedFiles.includes(labelPath)) {
                cp.modifiedFiles.push(labelPath);
              }
            }
          }
        } else if (call.name === 'start_job') {
          cmdCount += 1;
          if (typeof resultItem.data.jobId === 'string') {
            this.jobReactor.registerStartedJob({
              jobId: resultItem.data.jobId,
              sessionId: resolvedTarget.sessionId,
              workspaceId: resolvedTarget.workspaceId,
              commandLine:
                extractCommandLineFromArgs(call.args) ??
                String(resultItem.data.command ?? resultItem.data.jobId),
              initialStdout: typeof resultItem.data.stdout === 'string' ? resultItem.data.stdout : '',
              initialStderr: typeof resultItem.data.stderr === 'string' ? resultItem.data.stderr : '',
              stdoutCursor: Number(resultItem.data.stdoutCursor ?? 0),
              stderrCursor: Number(resultItem.data.stderrCursor ?? 0),
              initialDurationMs:
                typeof resultItem.data.durationMs === 'number' ? resultItem.data.durationMs : 0,
              totalStdoutBytes:
                typeof resultItem.data.totalStdoutBytes === 'number'
                  ? resultItem.data.totalStdoutBytes
                  : undefined,
              totalStderrBytes:
                typeof resultItem.data.totalStderrBytes === 'number'
                  ? resultItem.data.totalStderrBytes
                  : undefined,
              pid: typeof resultItem.data.pid === 'number' ? resultItem.data.pid : null,
              folderLabel: resolvedTarget.folderLabel,
            });
          }
        } else if (call.name === 'stop_job') {
          if (typeof call.args.jobId === 'string') {
            this.jobReactor.markStopped(call.args.jobId);
          }
        } else if (call.name === 'run_command') {
          cmdCount += 1;
          if (resultItem.data.running === true && typeof resultItem.data.jobId === 'string') {
            this.jobReactor.registerStartedJob({
              jobId: resultItem.data.jobId,
              sessionId: resolvedTarget.sessionId,
              workspaceId: resolvedTarget.workspaceId,
              commandLine:
                extractCommandLineFromArgs(call.args) ??
                String(resultItem.data.command ?? resultItem.data.jobId),
              initialStdout: typeof resultItem.data.stdout === 'string' ? resultItem.data.stdout : '',
              initialStderr: typeof resultItem.data.stderr === 'string' ? resultItem.data.stderr : '',
              stdoutCursor: Number(resultItem.data.stdoutCursor ?? 0),
              stderrCursor: Number(resultItem.data.stderrCursor ?? 0),
              initialDurationMs:
                typeof resultItem.data.durationMs === 'number' ? resultItem.data.durationMs : 0,
              totalStdoutBytes:
                typeof resultItem.data.totalStdoutBytes === 'number'
                  ? resultItem.data.totalStdoutBytes
                  : undefined,
              totalStderrBytes:
                typeof resultItem.data.totalStderrBytes === 'number'
                  ? resultItem.data.totalStderrBytes
                  : undefined,
              pid: typeof resultItem.data.pid === 'number' ? resultItem.data.pid : null,
              folderLabel: resolvedTarget.folderLabel,
            });
            if (!resultItem.data.note) {
              resultItem.data.note =
                'Command still running in background; completion will be auto-delivered to mailbox (no need to poll unless streaming logs needed)';
            }
          }
        }
      } else if (resultItem.error) {
        const parsedLocks = parseFileLockError(resultItem.error);
        if (parsedLocks.length > 0) {
          resultsById.delete(call.id);
          const opIdx = cp.operations.lastIndexOf(tracked);
          if (opIdx >= 0) {
            cp.operations.splice(opIdx, 1);
          }
          await this.pauseForFileLockConflict({
            cp,
            calls,
            remainingSequentialCalls: sequentialCalls.slice(seqIdx),
            call,
            operationId: opId,
            resolvedTarget,
            parsedLocks,
            rawMessage: resultItem.error.message,
            assistantMessageKey,
            assistantProse,
            resultsById,
            spawnedGroups,
            readCount,
            editCount,
            cmdCount,
            subCount,
            failuresForGate,
            resumeBatch,
          });
          return;
        }
        if (resultItem.error.code === 'UNKNOWN_OUTCOME') {
          await this.transitionToPaused(
            `操作 ${call.name} 状态未知 (UNKNOWN_OUTCOME)，请人工核对后再继续`,
          );
          return;
        }
        if (call.name === 'edit_files' || call.name === 'write_file') {
          priorFileMutationFailed = true;
        }
        failuresForGate.push({
          toolName: call.name,
          code: resultItem.error.code,
          message: resultItem.error.message,
          argsDigest: safeArgsDigest(call.args),
        });
      }

      await this.persistAndEmit();
    }

    if (isBatchAborted()) return;
    await this.finalizeToolBatchOutcome(cp, {
      calls,
      resultsById,
      spawnedGroups,
      assistantProse,
      readCount,
      editCount,
      cmdCount,
      subCount,
      failuresForGate,
    });
  }

  private async collectSameBatchFileLocks(
    cp: TaskCheckpoint,
    remainingSequentialCalls: readonly ToolCallItem[],
    initialLocks: readonly FileLockEntry[],
    primaryTarget: {
      sessionId: string;
      workspaceId: string;
      folderLabel: string | null;
    },
  ): Promise<FileLockEntry[]> {
    const collected: FileLockEntry[] = [...initialLocks];
    if (!this.host.listLeases) {
      return deduplicateFileLockEntries(collected);
    }

    const leaseCache = new Map<string, Array<{ path: string; ownerSessionId: string }>>();
    const fetchLeases = async (workspaceId: string) => {
      const cached = leaseCache.get(workspaceId);
      if (cached) return cached;
      const list = await this.host.listLeases!(workspaceId).catch(() => []);
      leaseCache.set(workspaceId, list);
      return list;
    };

    for (let i = 0; i < remainingSequentialCalls.length; i++) {
      const candidate = remainingSequentialCalls[i]!;
      if (candidate.name !== 'edit_files' && candidate.name !== 'write_file') continue;
      let target: {
        sessionId: string;
        workspaceId: string;
        forwardedArgs: Record<string, unknown>;
        folderLabel: string | null;
      };
      if (i === 0) {
        target = {
          sessionId: primaryTarget.sessionId,
          workspaceId: primaryTarget.workspaceId,
          forwardedArgs: candidate.args,
          folderLabel: primaryTarget.folderLabel,
        };
      } else {
        try {
          target = await this.resolveToolExecutionTarget(cp, candidate);
        } catch {
          continue;
        }
      }
      const leases = await fetchLeases(target.workspaceId);
      if (leases.length === 0) continue;
      const ownerByPath = new Map<string, string>();
      for (const lease of leases) {
        const norm = normalizeLockRelPath(lease.path);
        if (norm && lease.ownerSessionId && lease.ownerSessionId !== target.sessionId) {
          ownerByPath.set(norm, lease.ownerSessionId);
        }
      }
      for (const rawPath of extractTargetPathsFromArgs(target.forwardedArgs)) {
        const norm = normalizeLockRelPath(rawPath);
        const owner = ownerByPath.get(norm);
        if (owner) {
          collected.push({
            path: norm,
            ownerSessionId: owner,
            workspaceId: target.workspaceId,
            folderLabel: target.folderLabel,
          });
        }
      }
    }

    return deduplicateFileLockEntries(collected);
  }

  private async pauseForFileLockConflict(params: {
    cp: TaskCheckpoint;
    calls: ToolCallItem[];
    remainingSequentialCalls: readonly ToolCallItem[];
    call: ToolCallItem;
    operationId: string;
    resolvedTarget: {
      sessionId: string;
      workspaceId: string;
      forwardedArgs: Record<string, unknown>;
      folderLabel: string | null;
      isSecondary: boolean;
    };
    parsedLocks: readonly ParsedFileLockPair[];
    rawMessage: string;
    assistantMessageKey: string | null;
    assistantProse: string;
    resultsById: Map<string, ToolResultItem>;
    spawnedGroups: Array<{ mode: 'parallel' | 'chain'; ids: string[] }>;
    readCount: number;
    editCount: number;
    cmdCount: number;
    subCount: number;
    failuresForGate: Array<{ toolName: string; code: string; message: string }>;
    resumeBatch?: {
      state: PendingFileLockBatchState;
      priorRetryAttempts: number;
      previousBlockedCallId: string;
    };
  }): Promise<void> {
    const {
      cp,
      calls,
      remainingSequentialCalls,
      call,
      operationId,
      resolvedTarget,
      parsedLocks,
      rawMessage,
      assistantMessageKey,
      assistantProse,
      resultsById,
      spawnedGroups,
      readCount,
      editCount,
      cmdCount,
      subCount,
      failuresForGate,
      resumeBatch,
    } = params;

    const initialLocks: FileLockEntry[] = parsedLocks.map((pair) => ({
      path: pair.path,
      ownerSessionId: pair.ownerSessionId,
      workspaceId: resolvedTarget.workspaceId,
      ...(resolvedTarget.folderLabel ? { folderLabel: resolvedTarget.folderLabel } : {}),
    }));

    const locks = await this.collectSameBatchFileLocks(
      cp,
      remainingSequentialCalls,
      initialLocks,
      resolvedTarget,
    );
    const primaryOwner =
      locks[0]?.ownerSessionId ?? parsedLocks[0]?.ownerSessionId ?? 'unknown';

    const completedParts: string[] = [];
    if (readCount > 0) completedParts.push(`读取/搜索 ${readCount} 项`);
    if (subCount > 0) completedParts.push(`协同 ${subCount} 个子代理`);
    if (editCount > 0) completedParts.push(`修改 ${editCount} 个文件`);
    if (cmdCount > 0) completedParts.push(`执行 ${cmdCount} 条命令`);
    const completedSummary = completedParts.length > 0 ? completedParts.join(' · ') : null;

    const batchState: PendingFileLockBatchState = {
      calls: structuredClone(calls),
      assistantMessageKey,
      assistantProse,
      completedResults: structuredClone(Array.from(resultsById.values())),
      spawnedGroups: structuredClone(spawnedGroups),
      readCount,
      editCount,
      cmdCount,
      subCount,
      failuresForGate: structuredClone(failuresForGate),
      blockedCallId: call.id,
    };
    this.pendingFileLockBatch = batchState;

    let persistableBatch: PendingFileLockBatchState | undefined;
    try {
      if (JSON.stringify(batchState).length <= MAX_PERSISTED_LOCK_BATCH_BYTES) {
        persistableBatch = batchState;
      }
    } catch {
      persistableBatch = undefined;
    }

    const isSameCallRetry = Boolean(
      resumeBatch && resumeBatch.previousBlockedCallId === call.id,
    );
    const retryAttempts = isSameCallRetry ? (resumeBatch?.priorRetryAttempts ?? 0) + 1 : 0;
    const baseReason = buildFileLockPauseReason({
      locks,
      ownerSessionId: primaryOwner,
      sourceSubagentId: this.subagentContext?.subagentId,
    });
    const lastRetryMessage = isSameCallRetry
      ? `第 ${retryAttempts} 次重试检查：${baseReason}`
      : null;

    const conflict: PendingFileLockConflict = {
      callId: call.id,
      toolName: call.name,
      operationId,
      workspaceId: resolvedTarget.workspaceId,
      ...(resolvedTarget.folderLabel ? { folderLabel: resolvedTarget.folderLabel } : {}),
      locks,
      ownerSessionId: primaryOwner,
      rawMessage,
      ...(completedSummary ? { completedSummary } : {}),
      remainingCallCount: remainingSequentialCalls.length,
      ...(this.subagentContext
        ? {
            sourceSubagentId: this.subagentContext.subagentId,
            sourceSubagentTitle: this.subagentContext.title,
            sourceSubagentRole: this.subagentContext.role,
          }
        : {}),
      detectedAtMs: Date.now(),
      retryAttempts,
      lastRetryMessage,
      ...(persistableBatch ? { batchState: persistableBatch } : {}),
    };

    cp.pendingFileLock = conflict;
    cp.pendingOutboundText = null;
    cp.pendingNextRequestId = null;
    cp.pendingNextRound = null;

    const lockedLabels = Array.from(new Set(locks.map(formatLockDisplayPath)));
    this.appendLog(
      'error',
      isSameCallRetry ? lastRetryMessage! : baseReason,
      rawMessage,
      {
        toolName: call.name,
        status: 'error',
        targetPaths: lockedLabels,
        stderr: rawMessage,
        subagentId: this.subagentContext?.subagentId,
      },
    );
    this.activeToolBatch = false;
    await this.transitionToPaused(baseReason);
  }

  private pushToolBatchAssistantMessage(
    cp: TaskCheckpoint,
    calls: readonly ToolCallItem[],
    resultsById: ReadonlyMap<string, ToolResultItem>,
    spawnedGroups: ReadonlyArray<{ mode: 'parallel' | 'chain'; ids: string[] }>,
    assistantProse: string,
  ): void {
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
        summary: describeToolCallActivity(c).replace(/^(\[[^\]]+\]\s*)?正在/, '$1'),
        status: !r?.ok || (exitCode !== null && exitCode !== 0) ? 'error' : 'ok',
        durationMs: typeof data?.durationMs === 'number' ? data.durationMs : undefined,
        exitCode,
        commandLine: extractCommandLineFromArgs(c.args),
        targetPaths: extractTargetPathsFromArgs(c.args),
        compactionLabel: formatCompactionLabel(data?.compaction),
      };
      if (
        READ_ONLY_TOOLS.has(c.name) ||
        (c.name.startsWith(LOCAL_MCP_PREFIX) && this.mcpCatalog.findTool(c.name)?.effectiveReadOnly)
      ) {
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
  }

  private async finalizeToolBatchOutcome(
    cp: TaskCheckpoint,
    params: {
      calls: ToolCallItem[];
      resultsById: Map<string, ToolResultItem>;
      spawnedGroups: Array<{ mode: 'parallel' | 'chain'; ids: string[] }>;
      assistantProse: string;
      readCount: number;
      editCount: number;
      cmdCount: number;
      subCount: number;
      failuresForGate: BatchFailureEntry[];
      bypassFailurePause?: boolean;
      outboundHeader?: string;
    },
  ): Promise<void> {
    const {
      calls,
      resultsById,
      spawnedGroups,
      assistantProse,
      readCount,
      editCount,
      cmdCount,
      subCount,
      failuresForGate,
      bypassFailurePause,
      outboundHeader,
    } = params;

    // V5 Phase 2: Reset 1-retry drift budget ONLY if at least 1 substantive non-meta tool succeeded!
    const succeededToolNames = calls
      .filter((c) => resultsById.get(c.id)?.ok === true)
      .map((c) => c.name);
    this.driftBudget.noteToolBatchOutcome(succeededToolNames);
    this.missingEnvelopeBudget.noteToolBatchOutcome(succeededToolNames);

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

    this.pushToolBatchAssistantMessage(cp, calls, resultsById, spawnedGroups, assistantProse);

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
      if (
        c.name === 'search' &&
        Array.isArray(data?.matches) &&
        data.matches.length === 0 &&
        (!Array.isArray(data?.fallbackMatches) || data.fallbackMatches.length === 0)
      ) {
        emptyResultCallIds.add(c.id);
      } else if (
        c.name === 'list_files' &&
        Array.isArray(data?.entries) &&
        data.entries.length === 0
      ) {
        emptyResultCallIds.add(c.id);
      } else if (c.name === 'read_files' && Array.isArray(data?.files) && data.files.length === 0) {
        emptyResultCallIds.add(c.id);
      } else if (
        c.name === 'poll_job' &&
        data?.running === true &&
        !String(data?.stdout ?? '') &&
        !String(data?.stderr ?? '')
      ) {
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
    if (doomVerdict.nudgeMessage) {
      consumePendingLoopGuardNudge();
    }
    const repeatedFailure = this.failureTracker.recordBatchFailures(failuresForGate);
    await this.stageNextRoundResults(
      orderedResults,
      summaryLine,
      bypassFailurePause ? false : repeatedFailure,
      bypassFailurePause ? undefined : doomVerdict.tripped ? doomVerdict.reason : undefined,
      outboundHeader,
      doomVerdict.nudgeMessage ?? null,
    );
  }

  async updateProjectMetadata(patch: {
    projectId?: string;
    projectName?: string;
    projectFolders?: ProjectFolderRef[];
  }): Promise<void> {
    if (!this.current) return;
    let changed = false;
    if (patch.projectId !== undefined && this.current.projectId !== patch.projectId) {
      this.current.projectId = patch.projectId;
      changed = true;
    }
    if (
      patch.projectName !== undefined &&
      patch.projectName.trim() &&
      this.current.projectName !== patch.projectName.trim()
    ) {
      this.current.projectName = patch.projectName.trim();
      changed = true;
    }
    if (patch.projectFolders !== undefined) {
      this.current.projectFolders = patch.projectFolders.map((f) => ({ ...f }));
      changed = true;
    }
    if (changed) {
      await this.store
        .saveCheckpoint(this.current, { updateLatest: false, preserveUpdatedAt: true })
        .catch(() => undefined);
      this.emit();
    }
  }

  private async resolveToolExecutionTarget(
    cp: TaskCheckpoint,
    call: ToolCallItem,
  ): Promise<{
    sessionId: string;
    workspaceId: string;
    forwardedArgs: Record<string, unknown>;
    folderLabel: string | null;
    isSecondary: boolean;
  }> {
    if (
      (call.name === 'poll_job' || call.name === 'stop_job') &&
      typeof call.args.jobId === 'string'
    ) {
      const trackedJob =
        this.jobReactor.getJob(call.args.jobId) ??
        cp.backgroundJobs?.find((j) => j.jobId === call.args.jobId);
      if (trackedJob) {
        return {
          sessionId: trackedJob.sessionId,
          workspaceId: trackedJob.workspaceId,
          forwardedArgs: call.args,
          folderLabel: trackedJob.folderLabel ?? null,
          isSecondary: trackedJob.workspaceId !== cp.binding.workspaceId,
        };
      }
    }

    const rawFolder = typeof call.args.folder === 'string' ? call.args.folder.trim() : '';
    if (!rawFolder) {
      return {
        sessionId: cp.sessionId,
        workspaceId: cp.binding.workspaceId,
        forwardedArgs: call.args,
        folderLabel: null,
        isSecondary: false,
      };
    }

    const forwardedArgs: Record<string, unknown> = { ...call.args };
    delete forwardedArgs.folder;

    const folders = cp.projectFolders ?? [];
    const needle = rawFolder.toLowerCase();
    const matched = folders.find(
      (f) => f.name.trim().toLowerCase() === needle || f.workspaceId.toLowerCase() === needle,
    );

    if (!matched) {
      if (
        folders.length === 0 &&
        (needle === cp.projectName.trim().toLowerCase() ||
          needle === cp.binding.workspaceId.toLowerCase())
      ) {
        return {
          sessionId: cp.sessionId,
          workspaceId: cp.binding.workspaceId,
          forwardedArgs,
          folderLabel: cp.projectName,
          isSecondary: false,
        };
      }
      const available =
        folders.length > 0 ? folders.map((f) => f.name).join(', ') : cp.projectName;
      throw new NativeRpcError({
        code: 'INVALID_ARGS',
        message: `未知源文件夹 "${rawFolder}"；当前项目已授权目录：${available}`,
        retryable: false,
      });
    }

    if (matched.workspaceId === cp.binding.workspaceId) {
      return {
        sessionId: cp.sessionId,
        workspaceId: cp.binding.workspaceId,
        forwardedArgs,
        folderLabel: matched.name,
        isSecondary: false,
      };
    }

    // Secondary folder inside the multi-folder project -> lazily bind a companion host session
    // parented to `cp.sessionId` so Host `closeSession(cp.sessionId)` tears it down automatically.
    // Deduplicate concurrent binds when parallel read-only calls hit the same secondary folder.
    const companionSessionId = `${cp.sessionId}::folder::${matched.workspaceId}`;
    const cacheKey = `${companionSessionId}:${cp.mode}`;
    let bindPromise = this.boundFolderSessions.get(cacheKey);
    if (!bindPromise) {
      bindPromise = this.host
        .bindSession({
          sessionId: companionSessionId,
          parentSessionId: cp.sessionId,
          workspaceId: matched.workspaceId,
          mode: cp.mode,
          agentAllowedCommands: cp.agentAllowedCommands,
        })
        .then(() => undefined)
        .catch((err) => {
          this.boundFolderSessions.delete(cacheKey);
          throw err;
        });
      this.boundFolderSessions.set(cacheKey, bindPromise);
    }
    await bindPromise;
    return {
      sessionId: companionSessionId,
      workspaceId: matched.workspaceId,
      forwardedArgs,
      folderLabel: matched.name,
      isSecondary: true,
    };
  }

  private async invokeSingleCall(
    call: ToolCallItem,
    operationId: string,
    approvalId: string | undefined,
    target?: {
      sessionId: string;
      workspaceId: string;
      forwardedArgs: Record<string, unknown>;
      folderLabel: string | null;
      isSecondary: boolean;
    },
    fromPrefetch = false,
    fallbackDiff?: string,
  ): Promise<ToolResultItem> {
    if (!this.current) {
      return {
        id: call.id,
        ok: false,
        error: { code: 'SESSION_MISMATCH', message: 'No active session', retryable: false },
      };
    }
    const cp = this.current;
    const invocationEpoch = this.runEpoch;
    const isStale = () => this.current !== cp || this.runEpoch !== invocationEpoch;
    const staleResult: ToolResultItem = {
      id: call.id, ok: false,
      error: { code: 'SESSION_MISMATCH', message: '任务已切换或停止', retryable: false },
    };

    if (!fromPrefetch) {
      const prefetched = this.prefetchCache.consume(cp.sessionId, cp.requestId, cp.round, call);
      if (prefetched) {
        return prefetched;
      }
    }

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
      const effectiveTarget = target ?? (await this.resolveToolExecutionTarget(cp, call));
      if (isStale()) return staleResult;
      const execSessionId = effectiveTarget.sessionId;
      const execWorkspaceId = effectiveTarget.workspaceId;
      const execArgs = effectiveTarget.forwardedArgs;

      let data: Record<string, unknown>;
      const isFlowBatchCall = call.name === 'flow_batch_run';
      if (isFlowBatchCall) {
        this.activeFlowBatchInFlight = true;
      }
      try {
        data = await this.host.callTool({
          sessionId: execSessionId,
          workspaceId: execWorkspaceId,
          operationId,
          name: call.name,
          args: execArgs,
          approvalId,
        });
      } finally {
        if (isFlowBatchCall && !isStale()) {
          this.activeFlowBatchInFlight = false;
        }
      }
      if (isStale()) return staleResult;

      if (
        call.name === 'run_command' &&
        data.running === true &&
        typeof data.jobId === 'string' &&
        data.promotedToBackground !== true &&
        call.args.backgroundOnTimeout !== true
      ) {
        data = await this.drainRunningJobToCompletion(
          data.jobId,
          String(data.stdout ?? ''),
          String(data.stderr ?? ''),
          Number(data.stdoutCursor ?? 0),
          Number(data.stderrCursor ?? 0),
          { sessionId: execSessionId, workspaceId: execWorkspaceId },
        );
      }

      if (isStale()) return staleResult;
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
      const rolledBack = data.rolledBack === true;
      const rawDiff = rolledBack
        ? undefined
        : typeof data.uiDiff === 'string' && data.uiDiff.length > 0
          ? data.uiDiff
          : typeof data.diff === 'string' && data.diff.length > 0
            ? data.diff
            : fallbackDiff;
      const diff = rawDiff ? rawDiff.slice(0, 65_536) : undefined;
      const compactionLabel = formatCompactionLabel(data.compaction);
      const compSaved = (data.compaction as { savedPercent?: number } | undefined)?.savedPercent;
      if (typeof compSaved === 'number' && compSaved > 0) {
        cp.lastCompactionSavedPercent = compSaved;
      }

      // Strip UI-only uncompacted buffers before serializing back into the LLM context window!
      if (
        'uiStdout' in data ||
        'uiStderr' in data ||
        'uiDiff' in data ||
        'finalStdout' in data ||
        'finalStderr' in data
      ) {
        const cleaned = { ...data };
        delete cleaned.uiStdout;
        delete cleaned.uiStderr;
        delete cleaned.uiDiff;
        delete cleaned.finalStdout;
        delete cleaned.finalStderr;
        data = cleaned;
      }

      // Extract inline screenshot payloads (`imageBase64`) into native multimodal attachments
      // so Gemini / AI Studio visually sees the webpage instead of receiving huge base64 text.
      if (typeof data.imageBase64 === 'string' && data.imageBase64.length > 0) {
        const rawB64 = data.imageBase64;
        const mimeType =
          typeof data.mimeType === 'string' && data.mimeType.startsWith('image/')
            ? data.mimeType
            : 'image/jpeg';
        const ext = mimeType === 'image/png' ? 'png' : 'jpg';
        const tabTag = typeof data.tabId === 'number' ? `tab${data.tabId}` : 'page';
        const imgName = `gcb-screenshot-r${cp.round}-${tabTag}-${call.id}.${ext}`;
        if (this.pendingResultImages.length < 4) {
          this.pendingResultImages.push({
            id: `tool-img-${cp.round}-${call.id}-${Date.now().toString(36)}`,
            name: imgName,
            mimeType,
            dataUrl: `data:${mimeType};base64,${rawB64}`,
            sizeBytes:
              typeof data.bytes === 'number'
                ? data.bytes
                : Math.floor((rawB64.length * 3) / 4),
            kind: 'image',
          });
        }
        const cleanedImg = { ...data };
        delete cleanedImg.imageBase64;
        cleanedImg.imageAttached = true;
        cleanedImg.imageAttachmentName = imgName;
        data = cleanedImg;
      }

      if (call.name.startsWith(LOCAL_MCP_PREFIX) && data.isError === true && typeof data.text === 'string') {
        data = {
          ...data,
          text: this.mcpCatalog.enrichErrorWithSchema(call.name, data.text),
        };
      }

      const rawOutputJson = buildCompactLogOutputPreview(call.name, data);
      const isCmdFailed = exitCode !== null && exitCode !== 0;
      const resolvedOutcome = resolveToolResultOutcome(call.name, data, call.id);

      this.appendLog(
        'tool',
        `${describeToolCallActivity(call).replace(/^正在/, '')}`,
        rawOutputJson.slice(0, 1200),
        {
          toolName: call.name,
          status: isCmdFailed || resolvedOutcome.isInnerFailure ? 'error' : 'ok',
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

      return resolvedOutcome.item;
    } catch (err) {
      const durationMs = Date.now() - startedAtMs;
      if (isStale()) return staleResult;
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
    target?: { sessionId: string; workspaceId: string },
  ): Promise<Record<string, unknown>> {
    const cp = this.current!;
    const pollEpoch = this.runEpoch;
    const isCurrent = () => this.current === cp && this.runEpoch === pollEpoch;
    const pollSessionId = target?.sessionId ?? cp.sessionId;
    const pollWorkspaceId = target?.workspaceId ?? cp.binding.workspaceId;
    cp.activeJobId = jobId;
    this.activeJobTarget = { sessionId: pollSessionId, workspaceId: pollWorkspaceId };
    await this.persistAndEmit();

    let outChunks = initialStdout;
    let errChunks = initialStderr;
    let outCursor = initialOutCursor;
    let errCursor = initialErrCursor;

    while (!this.stopRequested && isCurrent()) {
      const polled = await this.host.pollJob({
        sessionId: pollSessionId,
        workspaceId: pollWorkspaceId,
        jobId,
        stdoutCursor: outCursor,
        stderrCursor: errCursor,
        waitMs: this.jobPollIntervalMs,
      });
      if (!isCurrent()) break;

      if (typeof polled.stdout === 'string' && polled.stdout.length > 0) {
        outChunks = (outChunks + polled.stdout).slice(-32_768);
      }
      if (typeof polled.stderr === 'string' && polled.stderr.length > 0) {
        errChunks = (errChunks + polled.stderr).slice(-32_768);
      }
      outCursor = Number(polled.stdoutCursor ?? outCursor);
      errCursor = Number(polled.stderrCursor ?? errCursor);

      if (polled.running !== true) {
        cp.activeJobId = null;
        this.activeJobTarget = null;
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

    if (isCurrent()) cp.activeJobId = null;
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
    outboundHeader?: string,
    nudgeMessage: string | null = null,
  ): Promise<void> {
    if (!this.current) return;
    const cp = this.current;

    cp.state = 'CHECKPOINT';
    cp.recentSummary = summaryLine;

    this.prefetchCache.clear();
    const nextRound = cp.round + 1;
    const nextRequest = `r${nextRound}`;
    const isSingleFileRead =
      results.length === 1 &&
      results[0]?.ok === true &&
      Array.isArray((results[0].data as { files?: unknown[] } | undefined)?.files) &&
      ((results[0].data as { files: unknown[] }).files.length === 1);
    const budgetMode = isSingleFileRead ? 'hard' : 'soft';
    const platformCaps = getPlatformDescriptor(cp.platform ?? 'gemini').capabilities;
    const defaultBudgetBytes =
      budgetMode === 'hard' ? platformCaps.maxTurnPayloadBytes : platformCaps.softTurnPayloadBytes;
    const observedInlineBudgetBytes =
      this.observedComposerMaxChars !== null
        ? Math.max(1024, Math.floor(this.observedComposerMaxChars * 0.82))
        : null;
    const inlineOnlyBudgetBytes =
      observedInlineBudgetBytes !== null &&
      (this.attachmentTransportDisabled || !this.largePayloadAsAttachment)
        ? Math.min(defaultBudgetBytes, observedInlineBudgetBytes)
        : undefined;
    const encoded = encodeResultsEnvelope({
      session: cp.sessionId,
      request: cp.requestId,
      round: cp.round,
      results,
      nextRequest,
      nextRound,
      platform: cp.platform,
      budgetMode,
      ...(inlineOnlyBudgetBytes !== undefined ? { maxPayloadBytes: inlineOnlyBudgetBytes } : {}),
      nudge: nudgeMessage,
    });

    let outbound = encoded.formattedMessage;
    let mailBlockText: string | undefined;
    let steerBlockText: string | undefined;
    if (this.pendingResultImages.length > 0) {
      const names = this.pendingResultImages.map((img) => img.name).join(', ');
      const imgNotice = `[本轮工具已自动附带 ${this.pendingResultImages.length} 张网页截图原生图片附件 (${names})，请直接结合图片画面与下方 JSON 元数据进行分析]`;
      outboundHeader = outboundHeader && outboundHeader.trim()
        ? `${outboundHeader.trim()}\n\n${imgNotice}`
        : imgNotice;
    }
    if (outboundHeader && outboundHeader.trim()) {
      outbound = `${outboundHeader.trim()}\n\n${outbound}`;
    }
    if (this.mailboxQueue.length > 0) {
      const mailBlock = this.mailboxQueue.splice(0).join('\n\n');
      mailBlockText = `[后台异步作业/子代理完成事件通知]\n${mailBlock}`;
      outbound = `${mailBlockText}\n\n${outbound}`;
    }
    if (cp.steeringQueue && cp.steeringQueue.length > 0) {
      const steerBlock = cp.steeringQueue.map((s) => `- ${s}`).join('\n');
      cp.steeringQueue = [];
      steerBlockText = `[用户在执行中补充的新指令，请优先遵循]\n${steerBlock}`;
      outbound = `${steerBlockText}\n\n${outbound}`;
    }
    const outboundBytes = utf8ByteLength(outbound);
    cp.cumulativeInjectedBytes = (cp.cumulativeInjectedBytes ?? 0) + outboundBytes;
    this.currentTurnWaitStartedAtMs = Date.now();
    this.currentTurnTtftRecorded = false;
    cp.pendingOutboundText = outbound;
    const effectiveAttachmentThreshold =
      observedInlineBudgetBytes !== null
        ? Math.min(this.attachmentThresholdBytes, observedInlineBudgetBytes)
        : this.attachmentThresholdBytes;
    if (
      this.largePayloadAsAttachment &&
      !this.attachmentTransportDisabled &&
      outboundBytes > effectiveAttachmentThreshold
    ) {
      this.pendingOutboundAttachment = encodeResultsAttachmentStub({
        session: cp.sessionId,
        request: cp.requestId,
        round: cp.round,
        nextRequest,
        nextRound,
        filename: `gcb-results-r${cp.round}.txt`,
        attachmentContent: JSON.stringify(encoded.envelope, null, 2),
        fallbackFullText: outbound,
        steeringBlock: steerBlockText,
        mailboxBlock: mailBlockText,
        outboundHeader: outboundHeader?.trim() || undefined,
        nudge: encoded.nudge,
      });
    } else {
      this.pendingOutboundAttachment = null;
    }
    cp.pendingNextRound = nextRound;
    cp.pendingNextRequestId = nextRequest;

    if (hasRoundLimit(cp.maxRounds) && cp.round >= cp.maxRounds) {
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

    const platformLabel = resolvePlatformStatusLabel(cp.platform);
    const willAutoSend = cp.autoSend;
    cp.state = 'SEND_RESULT';
    cp.sendingOutbound = willAutoSend;
    cp.phaseStartedAtMs = Date.now();
    cp.currentActivity = willAutoSend
      ? `第 ${cp.round} 轮本地工具已完成（${summaryLine}），正在自动发送至 ${platformLabel}...`
      : `第 ${cp.round} 轮本地工具已完成（${summaryLine}），等待确认发送至 ${platformLabel}`;
    cp.pauseReason = willAutoSend
      ? null
      : `第 ${cp.round} 轮执行完毕（${summaryLine}），未开启自动回传，待你确认发送至 ${platformLabel}`;
    await this.persistAndEmit();

    if (willAutoSend) {
      await this.confirmAndSendPending();
    }
  }

  private applyToolTestStatus(toolName: string, result: ToolResultItem): void {
    const edit = toolName === 'edit_files' || toolName === 'write_file';
    if (!edit && !['run_command', 'start_job', 'poll_job'].includes(toolName)) return;
    if (this.current && edit && result.ok && result.data?.rolledBack !== true) {
      this.current.testStatus = 'pending_retest';
    }
    this.applyHostTestStatus(result.ok ? result.data?.testStatus : result.error?.details?.testStatus);
  }

  private applyHostTestStatus(raw: unknown): void {
    if (this.current && (raw === 'passed' || raw === 'failed' || raw === 'pending_retest')) {
      this.current.testStatus = raw;
    }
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
    const clientHasBinding = this.host.isSessionBound?.(cp.sessionId);
    if (!this.needsHostRebind && clientHasBinding !== false) return true;
    try {
      await this.host.bindSession({
        sessionId: cp.sessionId,
        parentSessionId: this.subagentContext?.parentSessionId,
        workspaceId: cp.binding.workspaceId,
        mode: cp.mode,
        scopePaths: this.subagentContext?.scopePaths,
        agentAllowedCommands: cp.agentAllowedCommands,
        includeBootstrap: false,
      });
      this.needsHostRebind = false;
      this.boundFolderSessions.clear();
      return true;
    } catch (err) {
      await this.transitionToPaused(
        `恢复时无法重新绑定本地 Host 会话：${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  private clearStreamingPreview(cp: TaskCheckpoint): boolean {
    if (!cp.streamingText && !cp.streamingThought && !cp.streamingInFence && !cp.streamingPreview) {
      return false;
    }
    cp.streamingText = null;
    cp.streamingThought = null;
    cp.streamingInFence = false;
    cp.streamingPreview = null;
    return true;
  }

  private isStaleHistoricalSnapshot(snap: ConversationSnapshot, cp: TaskCheckpoint): boolean {
    const sig = this.computeTurnSignature(snap);
    if (sig === cp.lastProcessedTurnSignature || this.ignoredPreEditSignatures.has(sig)) {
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

  private async handleMissingEnvelopeTurn(params: {
    cp: TaskCheckpoint;
    assistantText: string;
    cleanProse: string;
    reason: string;
    priorAssistantProse: string;
    alreadyPushedProse: boolean;
  }): Promise<void> {
    const { cp, assistantText, cleanProse, reason, priorAssistantProse, alreadyPushedProse } =
      params;
    this.lastCompletedTurnMissedEnvelope = true;
    const trimmedProse = cleanProse.trim();
    const isEmptyReply = trimmedProse.length === 0;
    if (trimmedProse && !alreadyPushedProse) {
      this.pushMessage({
        id: `msg-drift-r${cp.round}-${Date.now().toString(36)}`,
        role: 'assistant',
        round: cp.round,
        timestampMs: Date.now(),
        parts: [{ kind: 'text', text: trimmedProse }],
        isDriftRecoveryProse: true,
      });
    }

    const latestSnap = await this.adapter.snapshot().catch(() => null);
    const hasComposerDraft = Boolean(
      latestSnap && !latestSnap.workbenchFull && latestSnap.draft.trim().length > 0,
    );
    const uiAvailable = this.uiPanelConnected || Boolean(this.subagentContext);
    const priorDriftConsumed = this.driftBudget.getRemaining() === 0;
    const nextRound = cp.round + 1;
    const nextReq = `r${nextRound}`;
    const platformLabel = resolvePlatformStatusLabel(cp.platform);
    const altPlatformLabel = cp.platform === 'aistudio' ? 'Gemini Web' : 'AI Studio';
    const code = isEmptyReply ? 'DRIFT_EMPTY_REPLY' : 'TYPE_F_MISSING_ENVELOPE';
    const auditDetail = (trimmedProse || assistantText || '(empty reply)').slice(0, 600);

    if (
      this.missingEnvelopeBudget.canAutoRemind({
        autoSend: cp.autoSend,
        hasComposerDraft,
        uiAvailable,
        priorDriftConsumed,
      })
    ) {
      const step = this.missingEnvelopeBudget.consume(priorDriftConsumed);
      if (step) {
        this.normalizeCheckpointRoundLimit(cp, nextRound);
        const reminderPrompt = buildAutoPlainTextReminderPrompt({
          next: { session: cp.sessionId, request: nextReq, round: nextRound },
          attempt: step.attempt,
          maxAttempts: step.max,
          isEmptyReply,
          cleanProse: trimmedProse,
          priorAssistantProse,
          taskContext: this.getActiveUserTaskIntentText(cp),
          projectName: cp.projectName,
          os: cp.os,
          mode: cp.mode,
          enableSubagents: !this.subagentContext,
          lastError: reason,
        });
        this.appendLog(
          'protocol',
          `[自动协议提醒 ${step.attempt}/${step.max} · ${code}] ${reason}`,
          auditDetail,
        );
        cp.pendingOutboundText = reminderPrompt;
        cp.pendingNextRound = nextRound;
        cp.pendingNextRequestId = nextReq;
        cp.driftPaused = false;
        cp.pauseReason = null;
        cp.state = 'SEND_RESULT';
        cp.sendingOutbound = true;
        cp.phaseStartedAtMs = Date.now();
        cp.currentActivity = isEmptyReply
          ? `检测到 ${platformLabel} 返回空回复（未输出工具块），正在自动提醒补发 (${step.attempt}/${step.max})...`
          : `检测到 ${platformLabel} 未输出 gcb 工具代码块，正在自动提醒补发 (${step.attempt}/${step.max})...`;
        await this.persistAndEmit();
        await this.confirmAndSendPending();
        return;
      }
    }

    const maxAllowed = this.missingEnvelopeBudget.getMax(priorDriftConsumed);
    if (!cp.autoSend && this.missingEnvelopeBudget.getRemaining(priorDriftConsumed) > 0) {
      const nextAttempt = this.missingEnvelopeBudget.getUsed() + 1;
      const reminderPrompt = buildAutoPlainTextReminderPrompt({
        next: { session: cp.sessionId, request: nextReq, round: nextRound },
        attempt: nextAttempt,
        maxAttempts: maxAllowed,
        isEmptyReply,
        cleanProse: trimmedProse,
        priorAssistantProse,
        taskContext: this.getActiveUserTaskIntentText(cp),
        projectName: cp.projectName,
        os: cp.os,
        mode: cp.mode,
        enableSubagents: !this.subagentContext,
        lastError: reason,
      });
      this.appendLog(
        'protocol',
        `检测到 ${code}：${reason}（已生成协议提醒，待确认发送）`,
        auditDetail,
      );
      cp.pendingOutboundText = reminderPrompt;
      cp.pendingNextRound = nextRound;
      cp.pendingNextRequestId = nextReq;
      cp.driftPaused = true;
      cp.state = 'SEND_RESULT';
      cp.sendingOutbound = false;
      cp.phaseStartedAtMs = Date.now();
      cp.currentActivity = `${reason}，待你确认发送协议提醒`;
      cp.pauseReason = `${reason}（已生成协议提醒，待你确认发送）`;
      await this.persistAndEmit();
      return;
    }

    if (this.subagentContext && trimmedProse) {
      cp.finalSummary = trimmedProse.slice(0, 4000);
    }
    cp.driftPaused = true;
    const breakerMsg = hasComposerDraft
      ? `${reason}（输入框存在未发送草稿，已停止自动提醒）`
      : isEmptyReply
        ? `连续协议漂移熔断 [DRIFT_EMPTY_REPLY]：${platformLabel} 连续返回空回复（未输出任何可见文本或 gcb 工具块，已自动提醒 ${maxAllowed}/${maxAllowed} 次），可一键发送完整协议重置或切换至 ${altPlatformLabel} 续跑`
        : `连续协议漂移熔断 [TYPE_F_MISSING_ENVELOPE]：${reason}（已自动提醒 ${maxAllowed}/${maxAllowed} 次，可一键发送完整协议重置或切换至 ${altPlatformLabel} 续跑）`;
    this.appendLog('error', breakerMsg, auditDetail);
    await this.transitionToPaused(breakerMsg);
  }

  private isNewCompletedSnapshot(snap: ConversationSnapshot, cp: TaskCheckpoint): boolean {
    if (
      (snap.text.length === 0 && !snap.hasResponseActions) ||
      snap.generating ||
      snap.cloudToolBusy ||
      Boolean(snap.nativeConfirmationPending)
    ) {
      return false;
    }
    if (this.isStaleHistoricalSnapshot(snap, cp)) {
      return false;
    }
    if (
      (snap.streamingGcbBlock || filterStreamingGcbFence(snap.text).inGcbFence) &&
      snap.gcbCodeBlocks.length === 0
    ) {
      return false;
    }
    if (snap.gcbCodeBlocks.length === 0 && snap.error && classifySnapshotError(snap)) {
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
        const fatalTab = isFatalTabPollError(err);
        if (
          (fatalTab || this.consecutivePollErrors >= this.pollErrorMaxRetries) &&
          this.current &&
          this.current.state === 'WAIT_AI'
        ) {
          const msg = err instanceof Error ? err.message : String(err);
          const retrySuffix =
            !fatalTab && this.consecutivePollErrors > 1
              ? `（已连续重试 ${this.consecutivePollErrors}/${this.pollErrorMaxRetries} 次）`
              : '';
          const reason = `绑定标签页不可用或已关闭${retrySuffix}：${msg}`;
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

      const errDecision = classifySnapshotError(snap);
      if (errDecision?.policy === 'never') {
        if (
          errDecision.category === 'platform_blocked' ||
          errDecision.category === 'cooldown_too_long'
        ) {
          cp.platformBlockedPaused = true;
          this.subagentContext?.onPlatformBlocked?.();
        }
        await this.transitionToPaused(errDecision.reason);
        return;
      }

      if (snap.nativeConfirmationPending) {
        this.pollCandidateSig = null;
        this.pollCandidateHits = 0;
        this.transientErrorPollHits = 0;
        this.refreshAiIdleDeadline();
        if (cp.nativeConfirmationPending !== snap.nativeConfirmationPending) {
          cp.nativeConfirmationPending = snap.nativeConfirmationPending;
          cp.currentActivity = `等待你在 ${resolvePlatformStatusLabel(cp.platform)} 网页端确认云端连接器操作：${snap.nativeConfirmationPending}`;
          await this.persistAndEmit();
        }
        return;
      } else if (cp.nativeConfirmationPending) {
        cp.nativeConfirmationPending = null;
        this.emit();
      }

      this.maybeClearIgnoredPreEditSignatures(snap, cp);

      if (snap.generating || snap.cloudToolBusy) {
        this.pollCandidateSig = null;
        this.pollCandidateHits = 0;
        this.unsentDraftPollHits = 0;
        this.transientErrorPollHits = 0;
        const pendingThought =
          snap.pendingAssistantTurn && snap.generating
            ? (snap.thinkingStatus ?? '').trim() || null
            : null;
        if (pendingThought) {
          this.noteAiStreamActivity(snap);
          if (
            (cp.streamingThought ?? null) !== pendingThought ||
            cp.streamingText !== null ||
            Boolean(cp.streamingInFence) ||
            cp.streamingPreview !== null
          ) {
            cp.streamingText = null;
            cp.streamingThought = pendingThought;
            cp.streamingInFence = false;
            cp.streamingPreview = null;
            this.emit();
          }
        } else if (!this.isStaleHistoricalSnapshot(snap, cp)) {
          const baseCount = cp.waitBaselineCount ?? 0;
          const baseKey = cp.waitBaselineKey ?? null;
          const hasNew =
            this.hasMatchingGcbEnvelope(snap, cp) ||
            snap.assistantTurnCount > baseCount ||
            (snap.assistantMessageKey !== null &&
              snap.assistantMessageKey !== baseKey &&
              snap.assistantTurnCount >= Math.max(1, baseCount));
          if (hasNew) {
            // Reset idle watchdog whenever text, GCB fence, or model-thoughts length/status genuinely advances!
            this.noteAiStreamActivity(snap);
          }
          const nextThought = (snap.thinkingStatus ?? '').trim() || null;
          const hasContentOrFence = snap.text.length > 0 || Boolean(snap.streamingGcbBlock);
          if (hasNew && (hasContentOrFence || nextThought)) {
            const filtered = hasContentOrFence
              ? filterStreamingGcbFence(snap.displayProse ?? snap.text)
              : null;
            const nextStreaming = filtered?.visibleProse || null;
            const nextInFence = Boolean(snap.streamingGcbBlock || filtered?.inGcbFence);
            const rawFrag = snap.streamingGcbRaw || filtered?.rawGcbFragment || '';
            const nextPreview = rawFrag ? (extractStreamingGcbPreview(rawFrag) ?? null) : null;
            const previewChanged =
              JSON.stringify(cp.streamingPreview ?? null) !== JSON.stringify(nextPreview);
            if (
              cp.streamingText !== nextStreaming ||
              (cp.streamingThought ?? null) !== nextThought ||
              Boolean(cp.streamingInFence) !== nextInFence ||
              previewChanged
            ) {
              cp.streamingText = nextStreaming;
              cp.streamingThought = nextThought;
              cp.streamingInFence = nextInFence;
              cp.streamingPreview = nextPreview;
              this.emit();
            }
          }
        }
        // Wall-clock fallback check in case MV3 timer throttled or machine resumed from sleep.
        if (
          !this.timeoutHandlingInFlight &&
          this.lastAiActivityAtMs > 0 &&
          Date.now() - this.lastAiActivityAtMs >= this.aiTimeoutMs
        ) {
          void this.handleAiIdleTimeout(this.aiWaitEpoch, errDecision);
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
        this.pollCandidateHits = 0;
        this.unsentDraftPollHits += 1;
        if (this.unsentDraftPollHits >= 2) {
          cp.pendingOutboundText = resolveRecoveredOutboundPayload(cp, snap.draft);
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
        this.pollCandidateHits = 0;
        if (this.clearStreamingPreview(cp)) {
          this.emit();
        }
        // Fast-recover transient web stream errors (e.g. "Something went wrong" / short 429)
        // after 2 consecutive idle polls instead of sitting for the full 300s idle window.
        if (
          errDecision &&
          (errDecision.policy === 'backoff' || errDecision.policy === 'server_directed') &&
          !this.timeoutHandlingInFlight
        ) {
          this.transientErrorPollHits += 1;
          if (this.transientErrorPollHits >= 2) {
            this.transientErrorPollHits = 0;
            void this.handleAiIdleTimeout(this.aiWaitEpoch, errDecision);
          }
          return;
        }
        this.transientErrorPollHits = 0;
        if (
          !this.timeoutHandlingInFlight &&
          this.lastAiActivityAtMs > 0 &&
          Date.now() - this.lastAiActivityAtMs >= this.aiTimeoutMs
        ) {
          void this.handleAiIdleTimeout(this.aiWaitEpoch, errDecision);
        }
        return;
      }
      this.transientErrorPollHits = 0;

      const sig = this.computeTurnSignature(snap);
      const pollSig = `${sig}|th=${snap.thinkingTextLength ?? 0}|gcb=${snap.gcbCodeBlocks.length}`;
      const hasEnvelopeSignal =
        snap.gcbCodeBlocks.length > 0 || this.hasMatchingGcbEnvelope(snap, cp);
      const requiredPollHits =
        !hasEnvelopeSignal && (cp.platform === 'aistudio' || !snap.hasResponseActions)
          ? isSnapshotVisiblyEmpty(snap)
            ? 4
            : 3
          : 2;

      if (this.pollCandidateSig === pollSig) {
        this.pollCandidateHits += 1;
        if (this.pollCandidateHits >= requiredPollHits) {
          this.pollCandidateSig = null;
          this.pollCandidateHits = 0;
          cp.lastProcessedTurnSignature = sig;
          this.clearAiTimer();
          await this.processCompletedTurn(
            snap.text,
            snap.assistantMessageKey,
            snap.gcbCodeBlocks,
            snap.displayProse,
          );
        }
      } else {
        this.pollCandidateSig = pollSig;
        this.pollCandidateHits = 1;
      }
    } finally {
      this.aiPollInFlight = false;
    }
  }

  private resetAiRetryState(cp: TaskCheckpoint | null): void {
    this.streamRetryTracker.reset();
    this.transientErrorPollHits = 0;
    if (cp) {
      cp.timeoutPaused = false;
      cp.aiTimeoutRetryCount = 0;
      cp.aiTimeoutMaxRetries = this.aiTimeoutMaxRetries;
      cp.aiTimeoutNextRetryAtMs = null;
    }
  }

  private isPostBaselineTurn(snap: ConversationSnapshot, cp: TaskCheckpoint): boolean {
    const baseCount = cp.waitBaselineCount ?? 0;
    const baseKey = cp.waitBaselineKey ?? null;
    return (
      this.hasMatchingGcbEnvelope(snap, cp) ||
      snap.assistantTurnCount > baseCount ||
      (snap.assistantMessageKey !== null &&
        snap.assistantMessageKey !== baseKey &&
        snap.assistantTurnCount >= Math.max(1, baseCount))
    );
  }

  private refreshAiIdleDeadline(): void {
    this.lastAiActivityAtMs = Date.now();
    if (!this.timeoutHandlingInFlight && this.current?.state === 'WAIT_AI') {
      this.rescheduleAiIdleTimer();
    }
  }

  private noteAiStreamActivity(snap: ConversationSnapshot): boolean {
    const fp = computeStreamActivityFingerprint(snap);
    if (this.lastAiActivityFingerprint === fp) {
      return false;
    }
    this.lastAiActivityFingerprint = fp;
    this.refreshAiIdleDeadline();
    return true;
  }

  private rescheduleAiIdleTimer(): void {
    if (this.aiTimeoutTimer) {
      clearTimeout(this.aiTimeoutTimer);
      this.aiTimeoutTimer = null;
    }
    const epoch = this.aiWaitEpoch;
    this.aiTimeoutTimer = setTimeout(() => {
      void this.handleAiIdleTimeout(epoch);
    }, this.aiTimeoutMs);
  }

  private sleepForWaitEpoch(delayMs: number, epoch: number): Promise<boolean> {
    if (delayMs <= 0) {
      return Promise.resolve(epoch === this.aiWaitEpoch && !this.pauseRequested && !this.stopRequested);
    }
    if (this.aiRetryBackoffTimer) {
      clearTimeout(this.aiRetryBackoffTimer);
      this.aiRetryBackoffTimer = null;
    }
    if (this.aiRetryBackoffResolver) {
      const prev = this.aiRetryBackoffResolver;
      this.aiRetryBackoffResolver = null;
      prev(false);
    }
    return new Promise<boolean>((resolve) => {
      this.aiRetryBackoffResolver = resolve;
      this.aiRetryBackoffTimer = setTimeout(() => {
        this.aiRetryBackoffTimer = null;
        this.aiRetryBackoffResolver = null;
        resolve(
          epoch === this.aiWaitEpoch &&
            !this.pauseRequested &&
            !this.stopRequested &&
            this.current?.state === 'WAIT_AI',
        );
      }, delayMs);
    });
  }

  private async handleAiIdleTimeout(
    epoch: number,
    preClassifiedError: ClassifiedRetryDecision | null = null,
  ): Promise<void> {
    if (this.timeoutHandlingInFlight) return;
    if (epoch !== this.aiWaitEpoch) return;
    if (this.pauseRequested || this.stopRequested) return;
    const cp = this.current;
    if (!cp || cp.state !== 'WAIT_AI') return;

    this.timeoutHandlingInFlight = true;
    if (this.aiTimeoutTimer) {
      clearTimeout(this.aiTimeoutTimer);
      this.aiTimeoutTimer = null;
    }

    try {
      const isEpochStillActive = () =>
        epoch === this.aiWaitEpoch &&
        !this.pauseRequested &&
        !this.stopRequested &&
        this.current === cp &&
        cp.state === 'WAIT_AI';

      let snap: ConversationSnapshot | null = null;
      let snapErrMsg: string | null = null;
      try {
        snap = await this.adapter.snapshot();
        this.consecutivePollErrors = 0;
      } catch (err) {
        if (!isEpochStillActive()) return;
        snapErrMsg = err instanceof Error ? err.message : String(err);
        if (isFatalTabPollError(err)) {
          const reason = `绑定标签页不可用或已关闭：${snapErrMsg}`;
          if (this.subagentContext) {
            await this.transitionToFailed(reason);
          } else {
            await this.transitionToPaused(reason);
          }
          return;
        }
      }

      if (!isEpochStillActive()) return;

      if (snap) {
        await this.tryLockInitialRouteUpgrade(snap);
        if (!isEpochStillActive()) return;

        if (snap.documentId === cp.binding.documentId) {
          if (snap.conversationKey !== cp.binding.conversationKey) {
            this.pauseRequested = true;
            this.pausedByRouteSwitch = true;
            cp.routeMismatchPaused = true;
            await this.transitionToPaused(
              `检测到会话切换 (${cp.binding.conversationKey} → ${snap.conversationKey})，旧任务结果已隔离，绝不注入新会话`,
            );
            return;
          }

          // Anti-error-masking check (Codex Issue #43140): preserve real terminal upstream errors!
          const freshErr = classifySnapshotError(snap);
          if (freshErr?.policy === 'never') {
            if (
              freshErr.category === 'platform_blocked' ||
              freshErr.category === 'cooldown_too_long'
            ) {
              cp.platformBlockedPaused = true;
              this.subagentContext?.onPlatformBlocked?.();
            }
            await this.transitionToPaused(freshErr.reason);
            return;
          }

          if (snap.nativeConfirmationPending) {
            this.lastAiActivityAtMs = Date.now();
            this.rescheduleAiIdleTimer();
            return;
          }

          this.maybeClearIgnoredPreEditSignatures(snap, cp);

          // Snapshot-first recovery: if the reply finished right at the deadline, consume it immediately!
          if (this.isNewCompletedSnapshot(snap, cp)) {
            cp.lastProcessedTurnSignature = this.computeTurnSignature(snap);
            this.clearAiTimer();
            await this.processCompletedTurn(
              snap.text,
              snap.assistantMessageKey,
              snap.gcbCodeBlocks,
              snap.displayProse,
            );
            return;
          }

          // If new streaming/thought tokens arrived since the last check (and not triggered by a dead error banner),
          // extend the idle window without consuming retry budget.
          if (
            !preClassifiedError &&
            (snap.generating || snap.cloudToolBusy) &&
            !this.isStaleHistoricalSnapshot(snap, cp) &&
            this.isPostBaselineTurn(snap, cp)
          ) {
            const fp = computeStreamActivityFingerprint(snap);
            if (this.lastAiActivityFingerprint !== null && fp !== this.lastAiActivityFingerprint) {
              this.lastAiActivityFingerprint = fp;
              this.lastAiActivityAtMs = Date.now();
              this.rescheduleAiIdleTimer();
              return;
            }
          }
        }
      }

      const activeErr = (snap ? classifySnapshotError(snap) : null) ?? preClassifiedError;
      const timeoutSec = Math.max(1, Math.round(this.aiTimeoutMs / 1000));
      const turnKey = `${cp.sessionId}:${cp.round}:${cp.requestId}`;
      const baseReason = activeErr
        ? `模型流异常 (${activeErr.reason})`
        : snapErrMsg
          ? `标签页轮询异常 (${snapErrMsg})`
          : `等待模型回复超时 (${timeoutSec} 秒无新进展)`;

      const step = this.streamRetryTracker.consumeAttempt({
        turnKey,
        reason: baseReason,
        retryAfterMs: activeErr?.retryAfterMs ?? null,
      });

      const platformLabel = resolvePlatformStatusLabel(cp.platform);

      if (!step.shouldRetry) {
        cp.timeoutPaused = true;
        cp.aiTimeoutRetryCount = step.attempt;
        cp.aiTimeoutMaxRetries = step.maxRetries;
        cp.aiTimeoutNextRetryAtMs = null;
        if (
          snap &&
          snap.documentId === cp.binding.documentId &&
          !snap.generating &&
          isUnsentGcbDraftForRound(snap.draft, {
            sessionId: cp.sessionId,
            requestId: cp.requestId,
            round: cp.round,
          })
        ) {
          cp.pendingOutboundText = resolveRecoveredOutboundPayload(cp, snap.draft);
          cp.pendingNextRound = cp.round;
          cp.pendingNextRequestId = cp.requestId;
        }
        const stateHint = activeErr
          ? `（最近异常：${activeErr.reason.slice(0, 120)}）`
          : snapErrMsg
            ? `（最近通信异常：${snapErrMsg.slice(0, 120)}）`
            : snap?.generating
              ? '（页面仍显示生成中但连续无新内容输出）'
              : '（页面已停止生成且未收到完整回复）';
        const pauseMsg =
          step.maxRetries > 0
            ? `等待模型回复超时 (${timeoutSec} 秒)，已自动重试 ${step.attempt}/${step.maxRetries} 次仍超时${stateHint}，请确认是否继续重试或切换通道`
            : `等待模型回复超时 (${timeoutSec} 秒)${stateHint}，已暂停任务，请确认是否继续`;
        this.appendLog('error', `[超时重试耗尽 ${step.attempt}/${step.maxRetries}] ${pauseMsg}`);
        await this.transitionToPaused(pauseMsg);
        return;
      }

      cp.timeoutPaused = false;
      cp.aiTimeoutRetryCount = step.attempt;
      cp.aiTimeoutMaxRetries = step.maxRetries;
      cp.aiTimeoutNextRetryAtMs = step.delayMs > 0 ? Date.now() + step.delayMs : null;

      const delayDesc =
        step.delayMs > 0
          ? step.usedServerAdvice
            ? `按服务端建议等待 ${formatRetryDelayCompact(step.delayMs)} 后重试`
            : `${formatRetryDelayCompact(step.delayMs)} 后重试`
          : '立即重试';
      const triggerPrefix = activeErr
        ? `检测到 ${platformLabel} 瞬时异常`
        : snapErrMsg
          ? `标签页读取暂歇`
          : `等待模型回复空闲超时 (${timeoutSec} 秒)`;
      cp.currentActivity = `${triggerPrefix}，正在自动重试 (${step.attempt}/${step.maxRetries}，${delayDesc})...`;
      this.appendLog(
        'protocol',
        `[自动重试 ${step.attempt}/${step.maxRetries}] ${baseReason} — ${delayDesc}`,
      );
      await this.persistAndEmit();

      if (step.delayMs > 0) {
        const stillActive = await this.sleepForWaitEpoch(step.delayMs, epoch);
        if (!stillActive || !isEpochStillActive()) return;
      }

      cp.aiTimeoutNextRetryAtMs = null;

      const postWaitSnap = await this.adapter.snapshot().catch(() => null);
      if (!isEpochStillActive()) return;

      if (postWaitSnap && postWaitSnap.documentId === cp.binding.documentId) {
        if (postWaitSnap.conversationKey !== cp.binding.conversationKey) {
          this.pauseRequested = true;
          this.pausedByRouteSwitch = true;
          cp.routeMismatchPaused = true;
          await this.transitionToPaused(
            `检测到会话切换 (${cp.binding.conversationKey} → ${postWaitSnap.conversationKey})，旧任务结果已隔离，绝不注入新会话`,
          );
          return;
        }
        const postErr = classifySnapshotError(postWaitSnap);
        if (postErr?.policy === 'never') {
          if (
            postErr.category === 'platform_blocked' ||
            postErr.category === 'cooldown_too_long'
          ) {
            cp.platformBlockedPaused = true;
            this.subagentContext?.onPlatformBlocked?.();
          }
          await this.transitionToPaused(postErr.reason);
          return;
        }
        if (postWaitSnap.nativeConfirmationPending) {
          this.lastAiActivityAtMs = Date.now();
          this.rescheduleAiIdleTimer();
          return;
        }
        this.maybeClearIgnoredPreEditSignatures(postWaitSnap, cp);
        if (this.isNewCompletedSnapshot(postWaitSnap, cp)) {
          cp.lastProcessedTurnSignature = this.computeTurnSignature(postWaitSnap);
          this.clearAiTimer();
          await this.processCompletedTurn(
            postWaitSnap.text,
            postWaitSnap.assistantMessageKey,
            postWaitSnap.gcbCodeBlocks,
            postWaitSnap.displayProse,
          );
          return;
        }
      }

      const outcome = await this.performTimeoutRecoveryAction(
        postWaitSnap,
        cp,
        step,
        activeErr,
        epoch,
      );
      if (outcome === 'completed' || outcome === 'halted' || !isEpochStillActive()) {
        return;
      }

      const outcomeDescMap: Record<string, string> = {
        'grace-listen': '检测到页面仍在生成，保持当前推理并继续监听',
        'resent-draft': '已补发输入框滞留消息',
        'resent-payload': '已重新提交本轮上下文',
        'native-error-retry': '已点击网页端错误重试按钮',
        'native-regenerate': '已触发网页端重新生成',
        'native-rerun-user': '已重跑本轮用户消息',
        'stop-and-retry': '已中止卡死生成并触发网页端重试',
        'stop-and-resend': '已中止卡死生成并重新提交本轮消息',
        'stop-and-relisten': '已中止卡死生成并继续监听',
        relisten: '已重新进入监听等待',
      };
      const outcomeDesc = outcomeDescMap[outcome] ?? '继续监听回复';
      cp.phaseStartedAtMs = Date.now();
      cp.currentActivity = `第 ${cp.round} 轮自动重试 (${step.attempt}/${step.maxRetries})：${outcomeDesc}，等待 ${platformLabel} 回复...`;
      await this.persistAndEmit();

      const afterRecoverySnap = await this.adapter.snapshot().catch(() => postWaitSnap);
      if (!isEpochStillActive()) return;
      this.lastAiActivityAtMs = Date.now();
      this.lastAiActivityFingerprint = afterRecoverySnap
        ? computeStreamActivityFingerprint(afterRecoverySnap)
        : null;
      this.rescheduleAiIdleTimer();
    } finally {
      this.timeoutHandlingInFlight = false;
    }
  }

  private async performTimeoutRecoveryAction(
    snap: ConversationSnapshot | null,
    cp: TaskCheckpoint,
    step: StreamRetryStepResult,
    activeErr: ClassifiedRetryDecision | null,
    epoch: number,
  ): Promise<string> {
    const canAutoSubmit = Boolean(
      cp.autoSend && (this.uiPanelConnected || Boolean(this.subagentContext)),
    );
    const savedOutbound = cp.lastSubmittedOutboundText ?? null;
    const isEpochStillActive = () =>
      epoch === this.aiWaitEpoch &&
      !this.pauseRequested &&
      !this.stopRequested &&
      this.current === cp &&
      cp.state === 'WAIT_AI';

    if (!snap || snap.documentId !== cp.binding.documentId) {
      return 'relisten';
    }

    const trySendPayload = async (
      payload: string,
      successTag: string,
      replaceDraft = false,
    ): Promise<string | null> => {
      try {
        const receipt = await this.adapter.send(
          payload,
          {
            documentId: cp.binding.documentId,
            conversationKey: cp.binding.conversationKey,
          },
          replaceDraft || this.workerModel ? { replaceDraft, ...this.workerModel } : undefined,
        );
        if (!isEpochStillActive()) return 'halted';
        if (this.workerModel?.requireModel && receipt.error?.code === 'INVALID_PROTOCOL') {
          await this.transitionToFailed(receipt.error.message);
          return 'halted';
        }
        if (receipt.ok) {
          cp.waitBaselineCount = receipt.assistantBaselineCount;
          cp.waitBaselineKey = receipt.assistantBaselineKey;
          this.pollCandidateSig = null;
          this.unsentDraftPollHits = 0;
          return successTag;
        }
        const sendDecision = classifySendFailure(receipt.error);
        if (sendDecision.policy === 'never') {
          if (sendDecision.category === 'platform_blocked') {
            cp.platformBlockedPaused = true;
            this.subagentContext?.onPlatformBlocked?.();
          }
          await this.transitionToPaused(
            `超时自动重试 (${step.attempt}/${step.maxRetries}) 中止 (${receipt.error?.code ?? 'SEND_ERROR'})：${sendDecision.reason}`,
          );
          return 'halted';
        }
        this.appendLog(
          'protocol',
          `[自动重试 ${step.attempt}/${step.maxRetries}] 重发未确认 (${receipt.error?.code ?? 'SEND_ERROR'})，将继续等待下一轮重试`,
        );
      } catch (err) {
        if (!isEpochStillActive()) return 'halted';
        if (this.workerModel?.requireModel) {
          await this.transitionToFailed(err instanceof Error ? err.message : String(err));
          return 'halted';
        }
        if (isFatalTabPollError(err)) {
          const reason = `绑定标签页不可用或已关闭：${err instanceof Error ? err.message : String(err)}`;
          if (this.subagentContext) await this.transitionToFailed(reason);
          else await this.transitionToPaused(reason);
          return 'halted';
        }
      }
      return null;
    };

    const tryNativeRetry = async (prefix: 'native' | 'stop-and'): Promise<string | null> => {
      if (this.workerModel?.requireModel || !this.adapter.retryLastTurn) return null;
      const res = await this.adapter
        .retryLastTurn({
          baselineAssistantCount: cp.waitBaselineCount,
          baselineAssistantKey: cp.waitBaselineKey,
        })
        .catch(() => ({ ok: false as const, method: 'not-found' as const }));
      if (!isEpochStillActive()) return 'halted';
      if (res.ok) {
        this.pollCandidateSig = null;
        return prefix === 'stop-and' ? 'stop-and-retry' : `native-${res.method}`;
      }
      return null;
    };

    if (!snap.generating && !snap.cloudToolBusy) {
      if (
        isUnsentGcbDraftForRound(snap.draft, {
          sessionId: cp.sessionId,
          requestId: cp.requestId,
          round: cp.round,
        })
      ) {
        if (canAutoSubmit) {
          const recoveredPayload = resolveRecoveredOutboundPayload(cp, snap.draft);
          const sentTag = await trySendPayload(
            recoveredPayload,
            'resent-draft',
            !isSamePayloadText(snap.draft, recoveredPayload),
          );
          if (sentTag) return sentTag;
        }
        return 'relisten';
      }

      const nativeTag = await tryNativeRetry('native');
      if (nativeTag) return nativeTag;

      if (canAutoSubmit && savedOutbound && snap.draft.trim().length === 0) {
        const sentTag = await trySendPayload(savedOutbound, 'resent-payload');
        if (sentTag) return sentTag;
      }

      return 'relisten';
    }

    // Still marked `generating` or `cloudToolBusy` with zero new text/thought progress.
    // On early grace attempt(s) without an error banner, avoid aborting deep reasoning (e.g. Neon High).
    if (!activeErr && step.attempt <= this.softGeneratingGraceRetries) {
      return 'grace-listen';
    }

    // Stuck spinning across consecutive idle windows (or explicit error while stuck): Stop + re-trigger.
    await this.adapter.stopGeneration().catch(() => undefined);
    if (!isEpochStillActive()) return 'halted';
    if (this.stopSettleDelayMs > 0) {
      const settled = await this.sleepForWaitEpoch(this.stopSettleDelayMs, epoch);
      if (!settled || !isEpochStillActive()) return 'halted';
    }

    const afterStop = await this.adapter.snapshot().catch(() => null);
    if (!isEpochStillActive()) return 'halted';

    // Only treat `afterStop` as completed if a valid matching GCB/1 envelope for this exact
    // round was already rendered behind a stuck Stop spinner — never consume a truncated
    // partial plain-text fragment left behind by our own `stopGeneration()` click!
    if (
      afterStop &&
      afterStop.documentId === cp.binding.documentId &&
      this.hasMatchingGcbEnvelope(afterStop, cp) &&
      this.isNewCompletedSnapshot(afterStop, cp)
    ) {
      cp.lastProcessedTurnSignature = this.computeTurnSignature(afterStop);
      this.clearAiTimer();
      await this.processCompletedTurn(
        afterStop.text,
        afterStop.assistantMessageKey,
        afterStop.gcbCodeBlocks,
        afterStop.displayProse,
      );
      return 'completed';
    }

    if (
      afterStop &&
      afterStop.documentId === cp.binding.documentId &&
      afterStop.text.length > 0 &&
      !this.hasMatchingGcbEnvelope(afterStop, cp)
    ) {
      this.ignoredPreEditSignatures.add(this.computeTurnSignature(afterStop));
    }

    if (afterStop && !afterStop.generating && !afterStop.cloudToolBusy) {
      const nativeTag = await tryNativeRetry('stop-and');
      if (nativeTag) return nativeTag;

      if (canAutoSubmit && savedOutbound && afterStop.draft.trim().length === 0) {
        const sentTag = await trySendPayload(savedOutbound, 'stop-and-resend');
        if (sentTag) return sentTag;
      }
    }

    return 'stop-and-relisten';
  }

  private armAiTimeout(initialSnap?: ConversationSnapshot): void {
    this.clearAiTimer();
    this.pollCandidateSig = null;
    this.pollCandidateHits = 0;
    this.lastAiActivityAtMs = Date.now();
    this.lastAiActivityFingerprint = initialSnap
      ? computeStreamActivityFingerprint(initialSnap)
      : null;
    if (this.current) {
      this.current.aiTimeoutMaxRetries = this.aiTimeoutMaxRetries;
      if (typeof this.current.aiTimeoutRetryCount !== 'number') {
        this.current.aiTimeoutRetryCount = this.streamRetryTracker.getRetries();
      }
    }
    this.rescheduleAiIdleTimer();
    if (this.aiPollIntervalMs > 0) {
      this.aiPollTimer = setInterval(() => {
        void this.pollWaitAiSnapshot();
      }, this.aiPollIntervalMs);
    }
  }

  private clearAiTimer(): void {
    this.aiWaitEpoch += 1;
    if (this.aiTimeoutTimer) {
      clearTimeout(this.aiTimeoutTimer);
      this.aiTimeoutTimer = null;
    }
    if (this.aiRetryBackoffTimer) {
      clearTimeout(this.aiRetryBackoffTimer);
      this.aiRetryBackoffTimer = null;
    }
    if (this.aiRetryBackoffResolver) {
      const resolve = this.aiRetryBackoffResolver;
      this.aiRetryBackoffResolver = null;
      resolve(false);
    }
    if (this.aiPollTimer) {
      clearInterval(this.aiPollTimer);
      this.aiPollTimer = null;
    }
    this.pollCandidateSig = null;
    this.pollCandidateHits = 0;
    this.unsentDraftPollHits = 0;
    this.transientErrorPollHits = 0;
    this.lastAiActivityAtMs = 0;
    this.lastAiActivityFingerprint = null;
  }

  private async transitionToPaused(reason: string): Promise<void> {
    this.clearAiTimer();
    if (!this.current) return;
    this.current.streamingText = null;
    this.current.streamingThought = null;
    this.current.streamingInFence = false;
    this.current.streamingPreview = null;
    this.current.sendingOutbound = false;
    this.current.aiTimeoutNextRetryAtMs = null;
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
    this.current.streamingThought = null;
    this.current.streamingInFence = false;
    this.current.streamingPreview = null;
    this.current.sendingOutbound = false;
    this.current.aiTimeoutNextRetryAtMs = null;
    this.current.state = 'FAILED';
    this.current.phaseStartedAtMs = Date.now();
    this.current.currentActivity = reason;
    this.current.pauseReason = reason;
    await this.persistAndEmit();
  }

  private getActiveUserTaskIntentText(cp: TaskCheckpoint): string {
    const messages = cp.messages ?? [];
    let latestTask = '';
    let fallbackTask = '';
    const trailingSteers: string[] = [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const msg = messages[i];
      if (!msg || msg.role !== 'user') continue;
      for (let j = msg.parts.length - 1; j >= 0; j -= 1) {
        const part = msg.parts[j];
        if (!part) continue;
        if (part.kind === 'steering' && part.text.trim()) {
          if (!isPureContinuationCue(part.text.trim())) {
            trailingSteers.unshift(part.text.trim());
          }
        } else if (part.kind === 'text' && part.text.trim()) {
          const text = cleanUserIntentPartText(part.text);
          if (!text) continue;
          if (!fallbackTask) {
            fallbackTask = text;
          }
          if (!isPureContinuationCue(text)) {
            latestTask = text;
            break;
          }
        }
      }
      if (latestTask) break;
    }
    return [latestTask || fallbackTask, ...trailingSteers].filter(Boolean).join('\n');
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

  private toProtocolError(err: unknown): NonNullable<ToolResultItem['error']> {
    if (err instanceof NativeRpcError) {
      return {
        code: err.code,
        message: err.message,
        retryable: err.retryable,
        ...(err.details ? { details: err.details } : {}),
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
