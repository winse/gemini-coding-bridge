import { describe, expect, it } from 'vitest';
import { BridgeDashboardState } from '../src/runtime-messages';
import {
  deriveBadgeForCheckpoint,
  deriveTurnFeedback,
  describeToolCallActivity,
  formatElapsedDuration,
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
    expect(fb.badge).toEqual({ text: '待发', color: '#f0a830' });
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

  it('formats elapsed durations cleanly in seconds and minutes', () => {
    expect(formatElapsedDuration(0)).toBe('0s');
    expect(formatElapsedDuration(9_400)).toBe('9s');
    expect(formatElapsedDuration(65_000)).toBe('1m 05s');
  });
});
