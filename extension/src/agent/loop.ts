import { AdapterEvent, ConversationBinding, PlatformAdapter } from '../adapter/types';
import { PermissionMode, ToolClient, ToolPreviewInfo } from '../native/client';
import { extractCommandLineFromArgs, extractTargetPathsFromArgs } from '../activity/model';
import { describeToolCallActivity } from '../sidepanel/feedback-model';
import { NativeRpcError } from '../native/transport';
import { encodeResultsEnvelope } from '../protocol/encoder';
import { parseGcbMessage } from '../protocol/parser';
import { filterStreamingGcbFence } from '../protocol/streaming-filter';
import { buildInitialTaskPrompt, buildProtocolReminderPrompt } from '../protocol/prompt';
import {
  ErrorCode,
  MUTATING_TOOLS,
  PROTOCOL_VERSION,
  READ_ONLY_TOOLS,
  ToolCallItem,
  ToolResultItem,
} from '../protocol/schemas';
import {
  ActivityLogEntry,
  ChatMessage,
  ChatMessagePart,
  CheckpointStore,
  TaskCheckpoint,
  ToolCallCardItem,
  TrackedOperation,
} from '../storage/indexeddb';
import {
  computeOperationId,
  DEFAULT_AI_TIMEOUT_MS,
  DEFAULT_MAX_ROUNDS,
  detectSameRoundPathDependency,
  FailureRepeatTracker,
  READ_ONLY_CONCURRENCY,
} from './turn-gate';
import { AutonomousLoopGuard } from './loop-guard';

export interface AgentRuntimeConfig {
  maxRounds?: number;
  aiTimeoutMs?: number;
  jobPollIntervalMs?: number;
  enforceVerificationBeforeDone?: boolean;
}

export interface StartTaskInput {
  tabId: number;
  workspaceId: string;
  userTask: string;
  mode: PermissionMode;
  autoSend: boolean;
  agentAllowedCommands?: string[];
}

type StateListener = (checkpoint: TaskCheckpoint | null) => void;

export class AgentRuntime {
  private current: TaskCheckpoint | null = null;
  private readonly listeners = new Set<StateListener>();
  private readonly failureTracker = new FailureRepeatTracker();
  private readonly loopGuard = new AutonomousLoopGuard();
  private readonly enforceVerificationBeforeDone: boolean;
  private readonly maxRounds: number;
  private readonly aiTimeoutMs: number;
  private readonly jobPollIntervalMs: number;

  private uiPanelConnected = true;
  private pauseRequested = false;
  private stopRequested = false;
  private awaitingInitialRouteUpgrade = false;
  private aiTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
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
    this.jobPollIntervalMs = config.jobPollIntervalMs ?? 350;
    this.enforceVerificationBeforeDone = config.enforceVerificationBeforeDone ?? false;

    this.unsubscribeAdapter = this.adapter.observe((ev) => {
      void this.onAdapterEvent(ev);
    });

    this.host.onDisconnect((reason) => {
      void this.onHostDisconnected(reason);
    });
  }

  dispose(): void {
    this.clearAiTimer();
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
    if (!connected && this.current) {
      // SPEC 3.3: Closing Side Panel allows current approved operation to complete,
      // but prevents auto-sending the next round until reopened and re-confirmed.
      this.pauseRequested = true;
      this.appendLog('info', 'Side Panel 已关闭：当前批准操作完成后将暂停发送下一轮');
      void this.persistAndEmit();
    }
  }

  async recover(): Promise<TaskCheckpoint | null> {
    const saved = await this.store.loadLatestCheckpoint();
    if (!saved) return null;
    this.current = saved;

    if (saved.state === 'COMPLETED' || saved.state === 'IDLE') {
      this.emit();
      return this.current;
    }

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

    // Reconcile any IN_FLIGHT operations with Host authoritative journal (SPEC 9.2 & 10.2)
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
    } else if (
      this.current.state !== 'COMPLETED' &&
      this.current.state !== 'FAILED'
    ) {
      await this.transitionToPaused('已从检查点恢复任务状态，请确认会话绑定后继续');
    }

    return this.current;
  }

  async startTask(input: StartTaskInput): Promise<TaskCheckpoint> {
    this.clearAiTimer();
    this.failureTracker.reset();
    this.loopGuard.reset();
    this.pauseRequested = false;
    this.stopRequested = false;

    const hello = await this.host.hello();
    if (hello.protocolVersion !== PROTOCOL_VERSION) {
      throw new Error(`Protocol version mismatch: Host=${hello.protocolVersion}`);
    }

    const snap = await this.adapter.snapshot();
    const sessionId = `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const requestId = 'r1';

    const binding: ConversationBinding = {
      tabId: input.tabId,
      documentId: snap.documentId,
      conversationKey: snap.conversationKey,
      workspaceId: input.workspaceId,
    };

    const bound = await this.host.bindSession({
      sessionId,
      workspaceId: input.workspaceId,
      mode: input.mode,
      agentAllowedCommands: input.agentAllowedCommands,
    });

    const initialPrompt = buildInitialTaskPrompt({
      session: sessionId,
      request: requestId,
      round: 1,
      projectName: bound.projectName,
      os: hello.os,
      userTask: input.userTask,
    });

    this.current = {
      sessionId,
      projectName: bound.projectName,
      os: hello.os,
      binding,
      mode: input.mode,
      autoSend: input.autoSend,
      state: 'SEND_RESULT',
      round: 1,
      maxRounds: this.maxRounds,
      requestId,
      pendingOutboundText: initialPrompt,
      pendingNextRequestId: requestId,
      pendingNextRound: 1,
      pendingApproval: null,
      activeJobId: null,
      operations: [],
      currentActivity: '初始任务提示词已生成，等待确认发送到 Gemini',
      phaseStartedAtMs: Date.now(),
      recentSummary: '已初始化任务与会话基线',
      modifiedFiles: [],
      testStatus: 'not_run',
      pauseReason: null,
      aiQuestion: null,
      finalSummary: null,
      logs: [
        {
          timestampMs: Date.now(),
          round: 1,
          kind: 'info',
          summary: `绑定项目 ${bound.projectName}（模式：${input.mode.toUpperCase()}）`,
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
      streamingText: null,
      streamingInFence: false,
      steeringQueue: [],
      updatedAtMs: Date.now(),
    };

    this.adapter.markTurnBaseline(snap);
    await this.persistAndEmit();

    if (this.current.autoSend && this.uiPanelConnected) {
      await this.confirmAndSendPending();
    } else {
      this.current.pauseReason = '待人工确认发送初始任务至 Gemini';
      await this.persistAndEmit();
    }

    return this.current;
  }

  async confirmAndSendPending(): Promise<void> {
    const cp = this.current;
    const outboundText = cp?.pendingOutboundText;
    if (!cp || !outboundText) {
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

    // Check if sending from /app upgraded URL immediately to /app/<id>
    const postSendSnap = await this.adapter.snapshot();
    if (wasNewConversation && postSendSnap.conversationKey !== 'conv:new') {
      cp.binding.conversationKey = postSendSnap.conversationKey;
      this.awaitingInitialRouteUpgrade = false;
    }

    cp.round = cp.pendingNextRound ?? cp.round;
    cp.requestId = cp.pendingNextRequestId ?? cp.requestId;
    cp.pendingOutboundText = null;
    cp.pendingNextRequestId = null;
    cp.pendingNextRound = null;
    cp.pauseReason = null;
    cp.aiQuestion = null;
    cp.state = 'WAIT_AI';
    cp.phaseStartedAtMs = Date.now();
    cp.currentActivity = `已提交第 ${cp.round} 轮上下文，正在等待 Gemini 网页端回复...`;
    this.appendLog('protocol', `已提交第 ${cp.round} 轮消息 (${cp.requestId})，等待 Gemini 回复`);
    await this.persistAndEmit();
    this.armAiTimeout();
  }

  async sendProtocolReminder(): Promise<void> {
    if (!this.current) return;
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
    cp.state = 'SEND_RESULT';
    cp.phaseStartedAtMs = Date.now();
    cp.currentActivity = '已生成协议格式提醒消息，等待确认发送到 Gemini';
    cp.pauseReason = '已生成协议格式提醒，请确认发送';
    await this.persistAndEmit();
  }

  async decideApproval(decision: 'allow_once' | 'reject'): Promise<void> {
    if (this.approvalResolver) {
      const resolve = this.approvalResolver;
      this.approvalResolver = null;
      resolve(decision);
    }
  }

  async pause(reason = '用户已暂停任务'): Promise<void> {
    this.pauseRequested = true;
    this.clearAiTimer();
    if (this.current && this.current.state === 'WAIT_AI') {
      await this.transitionToPaused(reason);
    } else if (this.current) {
      this.current.pauseReason = reason;
      await this.persistAndEmit();
    }
  }

  async resume(): Promise<void> {
    if (!this.current) return;
    this.pauseRequested = false;
    const snap = await this.adapter.snapshot();
    if (
      snap.documentId !== this.current.binding.documentId ||
      snap.conversationKey !== this.current.binding.conversationKey
    ) {
      await this.transitionToPaused(
        `当前页面会话 (${snap.conversationKey}) 与绑定会话 (${this.current.binding.conversationKey}) 不一致，请切回原会话或重新开始`,
      );
      return;
    }

    if (this.current.pendingOutboundText) {
      this.current.state = 'SEND_RESULT';
      await this.persistAndEmit();
      if (this.current.autoSend && this.uiPanelConnected) {
        await this.confirmAndSendPending();
      }
      return;
    }

    this.current.state = 'WAIT_AI';
    this.current.phaseStartedAtMs = Date.now();
    this.current.currentActivity = `继续监听第 ${this.current.round} 轮 Gemini 回复...`;
    this.current.pauseReason = null;
    await this.persistAndEmit();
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
      this.current.pauseReason = '任务已停止，本地子进程与临时授权已回收';
      this.appendLog('info', '用户停止任务，已清理会话授权与运行中进程');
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
    await this.persistAndEmit();
  }

  buildCompactionHandoff(): string {
    const cp = this.current;
    if (!cp) return '';
    const filesLine = cp.modifiedFiles.length > 0 ? cp.modifiedFiles.join(', ') : '无';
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
      '## 最近关键进展',
      recentLogs || '- 无',
      '\n请基于上述上下文在新会话中继续推进未完成目标。',
    ]
      .filter(Boolean)
      .join('\n');
  }

  private async onHostDisconnected(reason: string): Promise<void> {
    this.clearAiTimer();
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
      if (
        this.awaitingInitialRouteUpgrade &&
        cp.binding.conversationKey === 'conv:new' &&
        event.currentKey !== 'conv:new'
      ) {
        cp.binding.conversationKey = event.currentKey;
        this.awaitingInitialRouteUpgrade = false;
        this.appendLog('info', `新会话路由已锁定为 ${event.currentKey}`);
        await this.persistAndEmit();
        return;
      }

      if (
        cp.state !== 'COMPLETED' &&
        cp.state !== 'IDLE' &&
        event.currentKey !== cp.binding.conversationKey
      ) {
        await this.transitionToPaused(
          `检测到 Gemini 会话切换 (${cp.binding.conversationKey} → ${event.currentKey})，旧任务结果已隔离，绝不注入新会话`,
        );
      }
      return;
    }

    if (event.type === 'platform_blocked') {
      await this.transitionToPaused(`平台限制 [PLATFORM_BLOCKED]：${event.reason}`);
      return;
    }

    if (event.type === 'turn_streaming') {
      if (cp.state !== 'WAIT_AI') return;
      if (
        event.snapshot.documentId !== cp.binding.documentId ||
        event.snapshot.conversationKey !== cp.binding.conversationKey
      ) {
        return;
      }
      const filtered = filterStreamingGcbFence(event.snapshot.text);
      cp.streamingText = filtered.visibleProse || null;
      cp.streamingInFence = filtered.inGcbFence;
      this.emit();
      return;
    }

    if (event.type === 'turn_completed') {
      if (cp.state !== 'WAIT_AI') return;
      if (
        event.snapshot.documentId !== cp.binding.documentId ||
        event.snapshot.conversationKey !== cp.binding.conversationKey
      ) {
        return;
      }

      this.clearAiTimer();
      await this.processCompletedTurn(
        event.snapshot.text,
        event.snapshot.assistantMessageKey,
        event.snapshot.gcbCodeBlocks,
      );
    }
  }

  private async processCompletedTurn(
    assistantText: string,
    assistantMessageKey: string | null,
    gcbCodeBlocks: string[],
  ): Promise<void> {
    if (!this.current) return;
    const cp = this.current;
    cp.state = 'PARSE';
    cp.phaseStartedAtMs = Date.now();
    cp.streamingText = null;
    cp.streamingInFence = false;
    cp.currentActivity = '已收到 Gemini 完整回复，正在解析工具调用指令...';
    await this.persistAndEmit();

    const parsed = parseGcbMessage(
      assistantText,
      {
        session: cp.sessionId,
        request: cp.requestId,
        round: cp.round,
      },
      gcbCodeBlocks,
    );

    const cleanProse = filterStreamingGcbFence(assistantText).visibleProse;

    if (parsed.kind === 'plain_text') {
      if (cleanProse) {
        this.pushMessage({
          id: `msg-a-${Date.now().toString(36)}`,
          role: 'assistant',
          round: cp.round,
          timestampMs: Date.now(),
          parts: [{ kind: 'text', text: cleanProse }],
        });
      }
      this.appendLog('info', 'Gemini 返回普通文本回复（无 GCB 工具块），已暂停等待用户查看');
      await this.transitionToPaused('Gemini 返回普通文本回复（未请求工具），任务已暂停');
      return;
    }

    if (parsed.kind === 'error') {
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

    const env = parsed.envelope;

    if (env.type === 'ask') {
      cp.aiQuestion = env.question;
      this.appendLog('info', `AI 请求用户确认：${env.question}`);
      await this.transitionToPaused(`AI 需要你的确认：${env.question}`);
      return;
    }

    if (env.type === 'done') {
      // CRITICAL (SPEC 6.1): Reconcile modified files & test status from Host authoritative records,
      // never trusting AI's self-reported test status!
      try {
        const exported = await this.host.exportLogs(cp.sessionId);
        if (exported.session) {
          cp.modifiedFiles = exported.session.modifiedFiles;
          cp.testStatus = this.normalizeTestStatus(exported.session.lastTestStatus);
        }
      } catch {
        // Keep tracked local status if export unavailable
      }

      // Verification-Driven Completion Gate ("干到死")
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
      if (cleanProse) {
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

    const resultsById = new Map<string, ToolResultItem>();
    const failuresForGate: Array<{ toolName: string; code: string; message: string }> = [];
    let readCount = 0;
    let editCount = 0;
    let cmdCount = 0;

    const readCalls = calls.filter((c) => READ_ONLY_TOOLS.has(c.name));
    const sequentialCalls = calls.filter((c) => !READ_ONLY_TOOLS.has(c.name));

    cp.state = 'EXECUTE';
    cp.phaseStartedAtMs = Date.now();
    cp.currentActivity = readCalls[0] ? describeToolCallActivity(readCalls[0]) : (sequentialCalls[0] ? describeToolCallActivity(sequentialCalls[0]) : '正在执行本地工具...');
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

    // 2. Run mutating and job-control calls sequentially in declared order
    for (const call of sequentialCalls) {
      if (this.stopRequested) return;
      const opId = computeOperationId(cp.sessionId, cp.round, assistantMessageKey, call.id);
      let approvalId: string | undefined;

      if (MUTATING_TOOLS.has(call.name)) {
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
          cp.pendingApproval = {
            callId: call.id,
            operationId: opId,
            toolName: call.name,
            args: call.args,
            preview,
          };
          this.appendLog('approval', `等待用户批准：${preview.summary}`, preview.diff ?? preview.command, {
            toolName: call.name,
            status: 'pending',
            commandLine: preview.command ?? extractCommandLineFromArgs(call.args),
            targetPaths: preview.files?.length ? preview.files.map((f) => typeof f === 'string' ? f : String((f as { path?: unknown }).path ?? '')).filter(Boolean) : extractTargetPathsFromArgs(call.args),
            argsJson: JSON.stringify(call.args, null, 2),
            diff: preview.diff,
          });
          await this.persistAndEmit();

          const decision = await this.waitForUserApproval();
          cp.pendingApproval = null;

          if (this.stopRequested) return;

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

      cp.state = 'EXECUTE';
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
      await this.persistAndEmit(); // Persist IN_FLIGHT BEFORE side-effecting RPC!

      const resultItem = await this.invokeSingleCall(call, opId, approvalId);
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
        } else if (call.name === 'run_command' || call.name === 'start_job') {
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
    if (editCount > 0) summaryParts.push(`修改 ${editCount} 个文件`);
    if (cmdCount > 0) summaryParts.push(`执行 ${cmdCount} 条命令`);
    const summaryLine = summaryParts.join(' · ') || `执行 ${calls.length} 个工具调用`;

    // Build structured ChatMessage parts: optional prose + Chain-Folded read-only tools + individual edit/command cards
    const msgParts: ChatMessagePart[] = [];
    if (assistantProse.trim()) {
      msgParts.push({ kind: 'text', text: assistantProse.trim() });
    }
    const readCardItems: ToolCallCardItem[] = [];
    const mutatingCardItems: ToolCallCardItem[] = [];
    for (const c of calls) {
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
      };
      if (READ_ONLY_TOOLS.has(c.name)) {
        readCardItems.push(card);
      } else {
        mutatingCardItems.push(card);
      }
    }
    if (readCardItems.length > 0) {
      msgParts.push({ kind: 'tool_chain', items: readCardItems });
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

    const doomVerdict = this.loopGuard.recordToolBatch(
      calls,
      editCount > 0,
      failuresForGate.map((f) => `${f.toolName}:${f.code}:${f.message}`),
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

      // If run_command exceeded short UI threshold and returned running:true + jobId,
      // poll the SAME jobId until completion before sealing the round result (SPEC 8.2 & 14.1)!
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
      const stdout = typeof data.stdout === 'string' ? data.stdout.slice(0, 8000) : undefined;
      const stderr = typeof data.stderr === 'string' ? data.stderr.slice(0, 8000) : undefined;
      const diff = typeof data.diff === 'string' ? data.diff.slice(0, 8000) : undefined;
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
          stdout,
          stderr,
          diff,
          rawOutputJson,
        },
      );

      return {
        id: call.id,
        ok: true,
        data,
      };
    } catch (err) {
      const durationMs = Date.now() - startedAtMs;
      const protoErr = this.toProtocolError(err);
      this.appendLog('error', `${call.name} 失败 [${protoErr.code}]：${protoErr.message}`, protoErr.message, {
        toolName: call.name,
        status: 'error',
        durationMs,
        commandLine,
        targetPaths,
        argsJson,
        stderr: protoErr.message,
        rawOutputJson: JSON.stringify(protoErr, null, 2),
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
          stdout: outChunks,
          stderr: errChunks,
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
    if (cp.steeringQueue && cp.steeringQueue.length > 0) {
      const steerBlock = cp.steeringQueue.map((s) => `- ${s}`).join('\n');
      cp.steeringQueue = [];
      outbound = `[用户在执行中补充的新指令，请优先遵循]\n${steerBlock}\n\n${outbound}`;
    }
    cp.pendingOutboundText = outbound;
    cp.pendingNextRound = nextRound;
    cp.pendingNextRequestId = nextRequest;

    if (cp.round >= cp.maxRounds) {
      await this.transitionToPaused(`已达到单任务最大轮次上限 (${cp.maxRounds} 轮)，请核查后决定是否继续`);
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

    if (this.pauseRequested || !this.uiPanelConnected) {
      await this.transitionToPaused(
        !this.uiPanelConnected
          ? 'Side Panel 已断开，本轮结果已保存，重新打开面板确认后再发送'
          : (cp.pauseReason ?? '任务已暂停，结果待发送'),
      );
      return;
    }

    cp.state = 'SEND_RESULT';
    cp.phaseStartedAtMs = Date.now();
    cp.currentActivity = `第 ${cp.round} 轮本地工具已完成（${summaryLine}），等待确认发送至 Gemini`;
    await this.persistAndEmit();

    if (cp.autoSend) {
      await this.confirmAndSendPending();
    } else {
      cp.pauseReason = `第 ${cp.round} 轮执行完毕（${summaryLine}），未开启自动回传，待你确认发送至 Gemini`;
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

  private armAiTimeout(): void {
    this.clearAiTimer();
    this.aiTimeoutTimer = setTimeout(() => {
      void this.transitionToPaused(
        `等待 Gemini 回复超时 (${Math.round(this.aiTimeoutMs / 1000)} 秒)，已暂停任务`,
      );
    }, this.aiTimeoutMs);
  }

  private clearAiTimer(): void {
    if (this.aiTimeoutTimer) {
      clearTimeout(this.aiTimeoutTimer);
      this.aiTimeoutTimer = null;
    }
  }

  private async transitionToPaused(reason: string): Promise<void> {
    this.clearAiTimer();
    if (!this.current) return;
    this.current.state = 'PAUSED';
    this.current.phaseStartedAtMs = Date.now();
    this.current.currentActivity = reason;
    this.current.pauseReason = reason;
    await this.persistAndEmit();
  }

  private pushMessage(msg: ChatMessage): void {
    if (!this.current) return;
    if (!this.current.messages) {
      this.current.messages = [];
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
    if (this.current) {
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
