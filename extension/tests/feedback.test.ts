import { describe, expect, it } from 'vitest';
import { BridgeDashboardState } from '../src/runtime-messages';
import {
  deriveAggregateBadge,
  deriveBadgeForCheckpoint,
  deriveToolbarBadgeState,
  deriveTurnFeedback,
  describeToolCallActivity,
  formatElapsedDuration,
  isAttentionPausedCheckpoint,
  isAutoSendingCheckpoint,
  isPendingManualSendCheckpoint,
  resolveCheckpointStatusVisual,
  resolveTaskStatusVisual,
  TASK_STATUS_COLORS,
} from '../src/sidepanel/feedback-model';
import { TaskCheckpoint } from '../src/storage/indexeddb';

function makeCheckpoint(overrides: Partial<TaskCheckpoint> = {}): TaskCheckpoint {
  return {
    sessionId: 's-feedback',
    projectName: 'conjure',
    os: 'windows',
    binding: {
      tabId: 1,
      documentId: 'doc-1',
      conversationKey: 'conv:demo',
      workspaceId: 'ws-1',
    },
    mode: 'edit',
    autoSend: false,
    state: 'WAIT_AI',
    round: 2,
    maxRounds: 30,
    requestId: 'r2',
    pendingOutboundText: null,
    pendingNextRequestId: null,
    pendingNextRound: null,
    pendingApproval: null,
    activeJobId: null,
    operations: [
      {
        operationId: 'op-1',
        callId: 'c1',
        toolName: 'run_command',
        status: 'SUCCEEDED',
        summary: '正在执行本地命令：dart test',
      },
    ],
    currentActivity: null,
    phaseStartedAtMs: Date.now() - 15_000,
    recentSummary: '执行 1 条命令',
    modifiedFiles: [],
    testStatus: 'not_run',
    pauseReason: null,
    aiQuestion: null,
    finalSummary: null,
    logs: [],
    updatedAtMs: Date.now(),
    ...overrides,
  };
}

function makeState(checkpoint: TaskCheckpoint | null, overrides: Partial<BridgeDashboardState> = {}): BridgeDashboardState {
  return {
    hostConnected: true,
    hostError: null,
    hostInfo: {
      hostName: 'com.geminicoding.bridge',
      hostVersion: '0.1.0',
      protocolVersion: 1,
      os: 'windows',
      arch: 'x86_64',
      maxFrameBytes: 262144,
      capabilities: ['fs', 'jobs', 'git'],
      privilegeNotice: 'Current user privileges',
    },
    workspaces: [
      {
        workspaceId: 'ws-1',
        name: 'conjure',
        displayHint: 'D:\\workspace\\conjure',
        allowSendToGemini: true,
        lastUsedAtMs: Date.now(),
      },
    ],
    preferences: {
      mode: 'edit',
      autoSend: false,
      selectedWorkspaceId: 'ws-1',
      agentAllowedCommands: [],
    },
    activeTabGemini: {
      tabId: 1,
      conversationKey: 'conv:demo',
      documentId: 'doc-1',
      generating: false,
      hasDraft: false,
    },
    checkpoint,
    ...overrides,
  };
}

describe('SidePanel Turn Feedback Model (Auto Running vs Need User Intervention)', () => {
  it('clearly flags WAIT_AI as auto-running with pulsing animation and no user action required', () => {
    const fb = deriveTurnFeedback(
      makeState(makeCheckpoint({ state: 'WAIT_AI' }), {
        activeTabGemini: {
          tabId: 1,
          conversationKey: 'conv:demo',
          documentId: 'doc-1',
          generating: true,
          hasDraft: false,
        },
      }),
    );

    expect(fb.actor).toBe('busy_ai');
    expect(fb.isAnimating).toBe(true);
    expect(fb.actorLabel).toContain('无需操作');
    expect(fb.activityLine).toContain('流式输出');
    expect(fb.showElapsedTimer).toBe(true);
    expect(fb.roundSteps[0]).toMatchObject({ key: 'ai', status: 'active' });
    expect(fb.badge.text).toBe('···');
  });

  it('clearly flags EXECUTE as local host working with exact tool activity description', () => {
    const activity = describeToolCallActivity({
      id: 'c1',
      name: 'run_command',
      args: { program: 'mvn.cmd', args: ['test', '-Dtest=OrderTest'] },
    });
    expect(activity).toBe('正在执行本地命令：mvn.cmd test -Dtest=OrderTest');

    const fb = deriveTurnFeedback(
      makeState(makeCheckpoint({ state: 'EXECUTE', currentActivity: activity, autoSend: false })),
    );
    expect(fb.actor).toBe('busy_local');
    expect(fb.isAnimating).toBe(true);
    expect(fb.activityLine).toBe(activity);
    expect(fb.nextActionHint).toContain('待确认发送');
    expect(fb.roundSteps[2]).toMatchObject({ key: 'exec', status: 'active' });
  });

  it('uses actionable descriptions for Flow tools instead of the generic local-tool label', () => {
    expect(
      describeToolCallActivity({ id: 'flow-inspect', name: 'flow_inspect', args: {} }),
    ).toBe('正在检查 Flow 页面、登录态与选择器');
    expect(
      describeToolCallActivity({
        id: 'flow-videos',
        name: 'flow_batch_run',
        args: { stage: 'videos' },
      }),
    ).toBe('正在提交 Flow 生视频批次');
  });

  it('unmistakably flags SEND_RESULT (autoSend=false) as need_user with amber badge and reply step waiting', () => {
    const fb = deriveTurnFeedback(
      makeState(
        makeCheckpoint({
          state: 'SEND_RESULT',
          pendingOutboundText: '```gcb\n{"v":1,"type":"results"}\n```',
        }),
      ),
    );

    expect(fb.actor).toBe('need_user');
    expect(fb.isAnimating).toBe(false);
    expect(fb.actorLabel).toContain('需要你介入');
    expect(fb.nextActionHint).toContain('确认发送到 Gemini');
    expect(fb.roundSteps[3]).toMatchObject({ key: 'reply', status: 'waiting_user' });
    expect(fb.badge).toEqual({ text: '待发', color: '#d97706', textColor: '#ffffff' });
  });

  it('treats SEND_RESULT as active busy_local while auto-sending or in-flight, not need_user', () => {
    const autoCp = makeCheckpoint({
      state: 'SEND_RESULT',
      autoSend: true,
      sendingOutbound: true,
      pendingOutboundText: '```gcb\n{"v":1,"type":"results"}\n```',
      currentActivity: '第 3 轮本地工具已完成（读取/搜索 3 项），正在自动发送至 Gemini...',
    });
    expect(isAutoSendingCheckpoint(autoCp)).toBe(true);
    const fb = deriveTurnFeedback(makeState(autoCp));
    expect(fb.actor).toBe('busy_local');
    expect(fb.isAnimating).toBe(true);
    expect(fb.actorLabel).toContain('正在发送下一轮');
    expect(fb.roundSteps[3]).toMatchObject({ key: 'reply', status: 'active' });
    expect(fb.badge).toEqual({ text: '···', color: '#2563eb', textColor: '#ffffff' });

    // If explicitly parked (sendingOutbound=false, e.g. UI disconnected or autoSend enabled after pausing), still require confirmation!
    const parkedAutoCp = makeCheckpoint({
      state: 'SEND_RESULT',
      autoSend: true,
      sendingOutbound: false,
      pendingOutboundText: '```gcb\n{"v":1,"type":"results"}\n```',
      pauseReason: '待人工确认发送',
    });
    expect(isAutoSendingCheckpoint(parkedAutoCp)).toBe(false);
    const parkedFb = deriveTurnFeedback(makeState(parkedAutoCp));
    expect(parkedFb.actor).toBe('need_user');
    expect(parkedFb.nextActionHint).not.toContain('autoSend=关');
    expect(parkedFb.nextActionHint).toContain('确认发送到 Gemini');
    expect(parkedFb.badge).toEqual({ text: '待发', color: '#d97706', textColor: '#ffffff' });
  });

  it('gives explicit guidance when AI asks a clarifying question (PAUSED + aiQuestion)', () => {
    const fb = deriveTurnFeedback(
      makeState(
        makeCheckpoint({
          state: 'PAUSED',
          aiQuestion: '请问是否需要同步修改数据库迁移脚本？',
          pauseReason: 'AI 需要你的确认：请问是否需要同步修改数据库迁移脚本？',
        }),
      ),
    );

    expect(fb.actor).toBe('need_user');
    expect(fb.actorLabel).toContain('AI 向你提问');
    expect(fb.activityLine).toContain('数据库迁移脚本');
    expect(fb.nextActionHint).toContain('继续监听');
    expect(deriveBadgeForCheckpoint(makeCheckpoint({ state: 'APPROVAL' })).text).toBe('审批');
  });

  it('omits round cap in headline when maxRounds is unlimited (0) and shows cap when explicit limit is set', () => {
    const unlimitedFb = deriveTurnFeedback(
      makeState(makeCheckpoint({ state: 'WAIT_AI', round: 62, maxRounds: 0 })),
    );
    expect(unlimitedFb.headline).toContain('第 62 轮');
    expect(unlimitedFb.headline).not.toContain('/0');
    expect(unlimitedFb.headline).not.toContain('/50');

    const limitedFb = deriveTurnFeedback(
      makeState(makeCheckpoint({ state: 'WAIT_AI', round: 4, maxRounds: 15 })),
    );
    expect(limitedFb.headline).toContain('第 4/15 轮');
  });

  it('formats elapsed durations cleanly in seconds and minutes', () => {
    expect(formatElapsedDuration(0)).toBe('0s');
    expect(formatElapsedDuration(9_400)).toBe('9s');
    expect(formatElapsedDuration(65_000)).toBe('1m 05s');
  });

  it('keeps task status dot colors, tags, and toolbar badges strictly consistent across all states', () => {
    const runningCp = makeCheckpoint({ state: 'WAIT_AI' });
    const autoSendCp = makeCheckpoint({
      state: 'SEND_RESULT',
      autoSend: true,
      sendingOutbound: true,
      pendingOutboundText: 'payload',
    });
    const manualSendCp = makeCheckpoint({
      state: 'SEND_RESULT',
      autoSend: false,
      pendingOutboundText: 'payload',
    });
    const pausedOutboundCp = makeCheckpoint({
      state: 'PAUSED',
      pendingOutboundText: 'payload',
      pauseReason: '待人工确认发送',
    });
    const approvalCp = makeCheckpoint({ state: 'APPROVAL' });
    const fileLockCp = makeCheckpoint({
      state: 'PAUSED',
      pendingFileLock: {
        callId: 'c-lock',
        toolName: 'edit_files',
        operationId: 'op-lock',
        workspaceId: 'ws-1',
        ownerSessionId: 's-other',
        rawMessage: 'FILE_LOCKED',
        detectedAtMs: Date.now(),
        locks: [
          {
            path: 'src/app.ts',
            ownerSessionId: 's-other',
            workspaceId: 'ws-1',
          },
        ],
      },
    });
    const pausedAttentionCp = makeCheckpoint({
      state: 'PAUSED',
      aiQuestion: '是否继续？',
      pauseReason: 'AI 提问',
    });
    const stoppedCp = makeCheckpoint({
      state: 'PAUSED',
      pauseReason: '任务已停止，子代理、本地子进程与临时授权已回收',
    });
    const failedCp = makeCheckpoint({ state: 'FAILED', pauseReason: '命令异常' });
    const doneCp = makeCheckpoint({ state: 'COMPLETED' });

    expect(resolveCheckpointStatusVisual(runningCp)).toMatchObject({
      tone: 'running',
      tagLabel: '运行中',
      color: TASK_STATUS_COLORS.running,
      pulse: true,
      showListDot: true,
    });
    expect(deriveBadgeForCheckpoint(runningCp).color).toBe(TASK_STATUS_COLORS.running);

    expect(resolveCheckpointStatusVisual(autoSendCp)).toMatchObject({
      tone: 'running',
      tagLabel: '运行中',
      color: TASK_STATUS_COLORS.running,
      showListDot: true,
    });
    expect(deriveBadgeForCheckpoint(autoSendCp).color).toBe(TASK_STATUS_COLORS.running);

    expect(isPendingManualSendCheckpoint(manualSendCp)).toBe(true);
    expect(resolveCheckpointStatusVisual(manualSendCp)).toMatchObject({
      tone: 'warn',
      tagLabel: '待发送',
      color: TASK_STATUS_COLORS.warn,
      pulse: true,
      showListDot: true,
    });
    expect(deriveBadgeForCheckpoint(manualSendCp)).toMatchObject({
      text: '待发',
      color: TASK_STATUS_COLORS.warn,
    });

    expect(isPendingManualSendCheckpoint(pausedOutboundCp)).toBe(true);
    expect(resolveCheckpointStatusVisual(pausedOutboundCp)).toMatchObject({
      tone: 'warn',
      tagLabel: '待发送',
      color: TASK_STATUS_COLORS.warn,
      showListDot: true,
    });
    expect(deriveBadgeForCheckpoint(pausedOutboundCp)).toMatchObject({
      text: '待发',
      color: TASK_STATUS_COLORS.warn,
    });
    expect(deriveAggregateBadge([runningCp, pausedOutboundCp])).toMatchObject({
      text: '待发',
      color: TASK_STATUS_COLORS.warn,
    });

    expect(resolveCheckpointStatusVisual(approvalCp)).toMatchObject({
      tone: 'warn',
      tagLabel: '待审批',
      color: TASK_STATUS_COLORS.warn,
      showListDot: true,
    });
    expect(resolveCheckpointStatusVisual(fileLockCp)).toMatchObject({
      tone: 'warn',
      tagLabel: '文件锁定',
      color: TASK_STATUS_COLORS.warn,
      showListDot: true,
    });
    expect(resolveCheckpointStatusVisual(pausedAttentionCp)).toMatchObject({
      tone: 'error',
      tagLabel: '需介入',
      color: TASK_STATUS_COLORS.error,
      pulse: false,
      showListDot: true,
    });
    expect(resolveCheckpointStatusVisual(stoppedCp)).toMatchObject({
      tone: 'error',
      tagLabel: '已暂停',
      color: TASK_STATUS_COLORS.error,
      showListDot: false,
    });
    expect(resolveCheckpointStatusVisual(failedCp)).toMatchObject({
      tone: 'error',
      tagLabel: '失败',
      color: TASK_STATUS_COLORS.error,
      showListDot: true,
    });
    expect(resolveCheckpointStatusVisual(doneCp)).toMatchObject({
      tone: 'success',
      tagLabel: '已完成',
      color: TASK_STATUS_COLORS.success,
      showListDot: false,
    });

    // Synthetic SEND_RESULT summary without explicit flags still defaults to amber 待发送
    expect(resolveTaskStatusVisual({ state: 'SEND_RESULT' })).toMatchObject({
      tone: 'warn',
      tagLabel: '待发送',
      color: TASK_STATUS_COLORS.warn,
      showListDot: true,
    });
  });

  it('never shows red 介入 for non-attention PAUSED sessions and keeps completed/dock states consistent', () => {
    const stoppedCp = makeCheckpoint({
      sessionId: 's-stopped',
      state: 'PAUSED',
      pauseReason: '任务已停止，子代理、本地子进程与临时授权已回收',
    });
    const manualPausedCp = makeCheckpoint({
      sessionId: 's-manual-pause',
      state: 'PAUSED',
      pauseReason: '用户已暂停任务',
    });
    const recoveredPausedCp = makeCheckpoint({
      sessionId: 's-recovered',
      state: 'PAUSED',
      pauseReason: '已从检查点恢复任务状态，请确认会话绑定后继续',
    });
    const routeMismatchCp = makeCheckpoint({
      sessionId: 's-route-mismatch',
      state: 'PAUSED',
      routeMismatchPaused: true,
      pauseReason: '当前不在绑定会话',
    });
    const aiQuestionCp = makeCheckpoint({
      sessionId: 's-question',
      state: 'PAUSED',
      aiQuestion: '请问是否继续？',
      pauseReason: 'AI 提问',
    });
    const failedCp = makeCheckpoint({
      sessionId: 's-failed',
      state: 'FAILED',
      pauseReason: '命令执行失败',
    });
    const doneCp = makeCheckpoint({
      sessionId: 's-done',
      state: 'COMPLETED',
      finalSummary: 'docs 目录整理完成',
    });

    // Non-attention PAUSED checkpoints clear the single badge to idle (not 介入)
    expect(isAttentionPausedCheckpoint(stoppedCp)).toBe(false);
    expect(isAttentionPausedCheckpoint(manualPausedCp)).toBe(false);
    expect(isAttentionPausedCheckpoint(recoveredPausedCp)).toBe(false);
    expect(deriveBadgeForCheckpoint(stoppedCp).text).toBe('');
    expect(deriveBadgeForCheckpoint(manualPausedCp).text).toBe('');
    expect(deriveBadgeForCheckpoint(recoveredPausedCp).text).toBe('');

    // Alone, non-attention PAUSED sessions aggregate to empty idle badge (never 介入 and never ✓)
    expect(deriveToolbarBadgeState([stoppedCp, manualPausedCp])).toEqual({
      badge: { text: '', color: TASK_STATUS_COLORS.idle, textColor: '#ffffff' },
      title: 'Gemini Coding Bridge',
    });

    // Alongside a COMPLETED session, non-attention PAUSED never overrides ✓ with red 介入
    expect(deriveToolbarBadgeState([stoppedCp, recoveredPausedCp, doneCp])).toEqual({
      badge: { text: '✓', color: TASK_STATUS_COLORS.success, textColor: '#ffffff' },
      title: 'Gemini Coding Bridge · 任务已完成',
    });

    // Genuine attention-requiring PAUSED / FAILED sessions DO surface red 介入
    expect(isAttentionPausedCheckpoint(routeMismatchCp)).toBe(true);
    expect(deriveBadgeForCheckpoint(routeMismatchCp).text).toBe('介入');
    expect(deriveToolbarBadgeState([doneCp, routeMismatchCp])).toEqual({
      badge: { text: '介入', color: TASK_STATUS_COLORS.error, textColor: '#ffffff' },
      title: 'Gemini Coding Bridge · 1 个任务需介入',
    });
    expect(deriveToolbarBadgeState([doneCp, aiQuestionCp, failedCp])).toEqual({
      badge: { text: '介入', color: TASK_STATUS_COLORS.error, textColor: '#ffffff' },
      title: 'Gemini Coding Bridge · 2 个任务需介入',
    });

    // Live Dock task summaries integrate cleanly alongside tab checkpoints
    expect(
      deriveToolbarBadgeState([
        doneCp,
        { state: 'WAIT_AI', isAutoSending: true, hasPendingOutbound: false },
      ]),
    ).toEqual({
      badge: { text: '···', color: TASK_STATUS_COLORS.running, textColor: '#ffffff' },
      title: 'Gemini Coding Bridge · 1 个任务运行中',
    });
    expect(
      deriveToolbarBadgeState([
        makeCheckpoint({ sessionId: 's-run', state: 'WAIT_AI' }),
        { state: 'SEND_RESULT', isAutoSending: true, hasPendingOutbound: false },
      ]),
    ).toEqual({
      badge: { text: '2··', color: TASK_STATUS_COLORS.running, textColor: '#ffffff' },
      title: 'Gemini Coding Bridge · 2 个任务运行中',
    });
    expect(
      deriveToolbarBadgeState([
        doneCp,
        { state: 'APPROVAL', hasPendingApproval: true, needsAttention: true },
      ]),
    ).toEqual({
      badge: { text: '审批', color: TASK_STATUS_COLORS.warn, textColor: '#ffffff' },
      title: 'Gemini Coding Bridge · 1 个任务待审批',
    });
  });
});
