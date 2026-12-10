import { describe, expect, it, vi } from 'vitest';
import {
  classifySendFailure,
  classifySnapshotError,
  clampPreferenceAiTimeoutMs,
  clampRetryCount,
  computeBackoffDelayMs,
  DEFAULT_AI_TIMEOUT_MAX_RETRIES,
  DEFAULT_REQUEST_MAX_RETRIES,
  DEFAULT_RETRY_MAX_DELAY_MS,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  MAX_STREAM_MAX_RETRIES,
  parseRetryAfterMs,
  StreamRetryTracker,
} from '../src/agent/retry-policy';
import {
  DEFAULT_AI_TIMEOUT_MS,
  DEFAULT_MAX_AI_TIMEOUT_RETRIES,
  DEFAULT_MAX_SEND_RETRIES,
} from '../src/agent/turn-gate';
import { AgentRuntime } from '../src/agent/loop';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  PlatformAdapter,
  RetryLastTurnOptions,
  RetryLastTurnResult,
  SendReceipt,
} from '../src/adapter/common/types';
import { DomGeminiAdapter } from '../src/adapter/gemini';
import { DomAIStudioAdapter, readAIStudioSnapshot } from '../src/adapter/aistudio';
import { readDomSnapshot } from '../src/adapter/gemini/reader';
import { ToolClient } from '../src/native/client';
import { CheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';
import { deriveTurnFeedback } from '../src/sidepanel/feedback-model';
import { mountWorkbenchApp } from '../entrypoints/workbench/ui';

class MemoryStore implements CheckpointStore {
  latest: TaskCheckpoint | null = null;
  async saveCheckpoint(cp: TaskCheckpoint): Promise<void> {
    this.latest = structuredClone(cp);
  }
  async loadLatestCheckpoint(): Promise<TaskCheckpoint | null> {
    return this.latest ? structuredClone(this.latest) : null;
  }
  async loadCheckpoint(sessionId: string): Promise<TaskCheckpoint | null> {
    return this.latest?.sessionId === sessionId ? structuredClone(this.latest) : null;
  }
  async clearAll(): Promise<void> {
    this.latest = null;
  }
}

function createMockHost(): ToolClient {
  return {
    hello: vi.fn(async () => ({
      protocolVersion: 1,
      hostVersion: '0.1.0',
      os: 'windows',
      workspaces: [],
    })),
    listWorkspaces: vi.fn(async () => []),
    pickWorkspace: vi.fn(async () => ({ workspaceId: 'ws-1', name: 'demo', rootPath: 'e:/demo' })),
    revokeWorkspace: vi.fn(async () => undefined),
    bindSession: vi.fn(async () => ({
      sessionId: 's-1',
      workspaceId: 'ws-1',
      projectName: 'demo',
      os: 'windows',
      mode: 'agent',
    })),
    closeSession: vi.fn(async () => undefined),
    previewTool: vi.fn(async () => ({
      requiresApproval: false,
      summary: 'noop',
      riskLevel: 'low' as const,
      kind: 'read' as const,
    })),
    grantApprovalOnce: vi.fn(async () => ({ approvalId: 'ap-1', expiresAtMs: Date.now() + 60_000 })),
    executeTool: vi.fn(async () => ({ ok: true, data: {} })),
    operationStatus: vi.fn(async () => ({ found: false })),
    pollJob: vi.fn(async () => ({ running: false, exitCode: 0 })),
    stopJob: vi.fn(async () => undefined),
    onDisconnect: vi.fn(() => () => undefined),
  } as unknown as ToolClient;
}

function makeBaseSnapshot(overrides: Partial<ConversationSnapshot> = {}): ConversationSnapshot {
  return {
    route: '/app/abc123',
    conversationKey: 'conv:abc123',
    assistantMessageKey: null,
    userMessageKey: null,
    assistantTurnCount: 0,
    userTurnCount: 0,
    text: '',
    gcbCodeBlocks: [],
    displayProse: '',
    thinkingTextLength: 0,
    generating: false,
    cloudToolBusy: false,
    nativeConfirmationPending: null,
    draft: '',
    composerReady: true,
    lastUserText: '',
    error: null,
    platformBlocked: false,
    documentId: 'doc-1',
    ...overrides,
  };
}

function makeDoneEnvelope(sessionId: string, requestId = 'r1', round = 1, summary = '全部完成'): string {
  const json = JSON.stringify({
    v: 1,
    type: 'done',
    session: sessionId,
    request: requestId,
    round,
    summary,
  });
  return `已完成。\n\`\`\`gcb\n${json}\n\`\`\``;
}

describe('Codex-modeled Timeout & Retry Policy', () => {
  it('exposes upgraded 300s idle timeout, 6 stream retries, 4 send retries, and safe clamps', () => {
    expect(DEFAULT_AI_TIMEOUT_MS).toBe(300_000);
    expect(DEFAULT_STREAM_IDLE_TIMEOUT_MS).toBe(300_000);
    expect(DEFAULT_MAX_AI_TIMEOUT_RETRIES).toBe(6);
    expect(DEFAULT_AI_TIMEOUT_MAX_RETRIES).toBe(6);
    expect(DEFAULT_MAX_SEND_RETRIES).toBe(4);
    expect(DEFAULT_REQUEST_MAX_RETRIES).toBe(4);

    expect(clampRetryCount(undefined, 6, MAX_STREAM_MAX_RETRIES)).toBe(6);
    expect(clampRetryCount(-5, 6, MAX_STREAM_MAX_RETRIES)).toBe(0);
    expect(clampRetryCount(999, 6, MAX_STREAM_MAX_RETRIES)).toBe(100);
    expect(clampPreferenceAiTimeoutMs(5_000)).toBe(30_000);
    expect(clampPreferenceAiTimeoutMs(9_999_999)).toBe(1_800_000);
    expect(clampPreferenceAiTimeoutMs(600_000)).toBe(600_000);
  });

  it('computes capped exponential backoff with ±10% jitter and prevents high-attempt overflow', () => {
    const mid = () => 0.5; // jitter = 1.0
    const low = () => 0.0; // jitter = 0.9
    const high = () => 0.999999; // jitter ~= 1.1

    expect(computeBackoffDelayMs(0, { baseDelayMs: 200, randomFn: mid })).toBe(200);
    expect(computeBackoffDelayMs(1, { baseDelayMs: 200, randomFn: mid })).toBe(200);
    expect(computeBackoffDelayMs(2, { baseDelayMs: 200, randomFn: mid })).toBe(400);
    expect(computeBackoffDelayMs(3, { baseDelayMs: 200, randomFn: mid })).toBe(800);
    expect(computeBackoffDelayMs(1, { baseDelayMs: 1000, randomFn: low })).toBe(900);
    expect(computeBackoffDelayMs(1, { baseDelayMs: 1000, randomFn: high })).toBe(1100);

    // High attempt must clamp cleanly instead of overflowing to Infinity/NaN (Codex cap fix)
    const huge = computeBackoffDelayMs(500, {
      baseDelayMs: 2000,
      maxDelayMs: DEFAULT_RETRY_MAX_DELAY_MS,
      randomFn: high,
    });
    expect(Number.isFinite(huge)).toBe(true);
    expect(huge).toBe(DEFAULT_RETRY_MAX_DELAY_MS);
  });

  it('parses English and Chinese server Retry-After hints accurately', () => {
    expect(parseRetryAfterMs('Please try again in 11.054s.')).toBe(11_054);
    expect(parseRetryAfterMs('Rate limit hit. Retry in 1m 30s')).toBe(90_000);
    expect(parseRetryAfterMs('Retry-After: 45')).toBe(45_000);
    expect(parseRetryAfterMs('请求过于频繁，请 30 秒后重试')).toBe(30_000);
    expect(parseRetryAfterMs('服务繁忙，2 分钟后再试')).toBe(120_000);
    expect(parseRetryAfterMs('请稍等 15 秒')).toBe(15_000);
    expect(parseRetryAfterMs('Try again in 2 hours')).toBe(7_200_000);
    expect(parseRetryAfterMs('Something went wrong')).toBeNull();
  });

  it('classifies terminal vs retryable snapshot and send errors without masking real failures', () => {
    expect(
      classifySnapshotError({
        platformBlocked: false,
        error: 'Your input exceeds the context window of this model.',
      })?.policy,
    ).toBe('never');

    expect(
      classifySnapshotError({
        platformBlocked: false,
        error: '401 Unauthorized: please sign in again',
      })?.policy,
    ).toBe('never');

    expect(
      classifySnapshotError({
        platformBlocked: false,
        error: 'This request violated our content policy.',
      })?.policy,
    ).toBe('never');

    // Long server cooldown (>3 min) treated as terminal so user can switch platforms
    expect(
      classifySnapshotError({
        platformBlocked: true,
        error: 'Rate limit reached. Try again in 2 hours.',
      })?.category,
    ).toBe('cooldown_too_long');

    // Short server-directed rate limit uses server advice
    const shortRl = classifySnapshotError({
      platformBlocked: true,
      error: 'Rate limit reached. Please try again in 12s.',
    });
    expect(shortRl?.policy).toBe('server_directed');
    expect(shortRl?.retryAfterMs).toBe(12_000);

    // Permanent quota/captcha without retry hint stays terminal
    expect(
      classifySnapshotError({
        platformBlocked: true,
        error: 'Quota exceeded for your account',
      })?.policy,
    ).toBe('never');

    // Transient web glitch is retryable with backoff
    expect(
      classifySnapshotError({
        platformBlocked: false,
        error: 'Something went wrong. Please try again.',
      })?.policy,
    ).toBe('backoff');

    // Send failure taxonomy
    expect(classifySendFailure({ code: 'USER_REJECTED', message: 'draft' }).policy).toBe('never');
    expect(classifySendFailure({ code: 'SESSION_MISMATCH', message: 'moved' }).policy).toBe('never');
    expect(classifySendFailure({ code: 'PLATFORM_BLOCKED', message: 'quota' }).policy).toBe('never');
    expect(classifySendFailure({ code: 'SEND_NOT_CONFIRMED', message: 'stuck' }).policy).toBe('backoff');
    expect(
      classifySendFailure({
        code: 'INVALID_PROTOCOL',
        message: 'Send button unavailable or disabled after populating prompt',
      }).policy,
    ).toBe('backoff');
  });

  it('keeps server Retry-After advice strictly within maxRetries budget (never extends limit)', () => {
    const tracker = new StreamRetryTracker(6, 2000, 60_000, () => 0.5);
    for (let i = 1; i <= 6; i += 1) {
      const step = tracker.consumeAttempt({
        turnKey: 's1:1:r1',
        reason: 'timeout',
        retryAfterMs: i === 2 ? 15_000 : null,
      });
      expect(step.shouldRetry).toBe(true);
      expect(step.attempt).toBe(i);
      if (i === 2) {
        expect(step.usedServerAdvice).toBe(true);
        expect(step.delayMs).toBe(15_000);
        expect(step.isLongWait).toBe(true);
      }
    }
    const exhausted = tracker.consumeAttempt({
      turnKey: 's1:1:r1',
      reason: 'timeout',
      retryAfterMs: 5_000,
    });
    expect(exhausted.shouldRetry).toBe(false);
    expect(exhausted.attempt).toBe(6);
    expect(tracker.isExhaustedFor('s1:1:r1')).toBe(true);
  });
});

describe('AgentRuntime Timeout Retry & User Confirmation Loop', () => {
  it('retries exactly 6 times on repeated timeout, pauses for user confirmation, and resets on resume()', async () => {
    const snap = makeBaseSnapshot();
    const sentPayloads: string[] = [];
    const retryAttemptsObserved: number[] = [];

    const adapter: PlatformAdapter = {
      snapshot: vi.fn(async () => structuredClone(snap)),
      send: vi.fn(async (text: string, _expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>): Promise<SendReceipt> => {
        sentPayloads.push(text);
        snap.userTurnCount += 1;
        snap.lastUserText = text;
        snap.generating = false; // Dropped silently after submit
        return {
          ok: true,
          submittedAtMs: Date.now(),
          userMessageKey: `u-${snap.userTurnCount}`,
          assistantBaselineKey: snap.assistantMessageKey,
          assistantBaselineCount: snap.assistantTurnCount,
        };
      }),
      observe: () => () => undefined,
      stopGeneration: vi.fn(async () => undefined),
      markTurnBaseline: vi.fn(),
    };

    const store = new MemoryStore();
    const runtime = new AgentRuntime(adapter, createMockHost(), store, {
      aiTimeoutMs: 35,
      // Default aiTimeoutMaxRetries MUST be 6!
      retryBaseDelayMs: 4,
      retryMaxDelayMs: 12,
      aiPollIntervalMs: 25,
      stopSettleDelayMs: 0,
      retryRandomFn: () => 0.5,
    });

    runtime.subscribe((cp) => {
      if (cp?.state === 'WAIT_AI' && (cp.aiTimeoutRetryCount ?? 0) > 0) {
        if (!retryAttemptsObserved.includes(cp.aiTimeoutRetryCount!)) {
          retryAttemptsObserved.push(cp.aiTimeoutRetryCount!);
        }
      }
    });

    await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '优化顶部栏',
      mode: 'agent',
      autoSend: true,
      sessionIdOverride: 's-retry6',
    });

    await vi.waitFor(
      () => {
        const cp = runtime.getCheckpoint();
        expect(cp?.state).toBe('PAUSED');
        expect(cp?.timeoutPaused).toBe(true);
      },
      { timeout: 4000, interval: 15 },
    );

    const pausedCp = runtime.getCheckpoint()!;
    expect(retryAttemptsObserved).toEqual([1, 2, 3, 4, 5, 6]);
    expect(pausedCp.aiTimeoutRetryCount).toBe(6);
    expect(pausedCp.aiTimeoutMaxRetries).toBe(6);
    expect(pausedCp.pauseReason).toContain('6/6');
    expect(pausedCp.pauseReason).toContain('确认');
    // 1 initial send + 6 automatic retry resends = 7 sends
    expect(sentPayloads.length).toBe(7);

    // Verify feedback model renders dedicated timeout confirmation state
    const fb = deriveTurnFeedback({
      hostConnected: true,
      hostError: null,
      hostInfo: null,
      workspaces: [],
      preferences: { mode: 'agent', autoSend: true, selectedWorkspaceId: 'ws-1', agentAllowedCommands: [] },
      activeTabGemini: null,
      checkpoint: pausedCp,
    });
    expect(fb.actor).toBe('need_user');
    expect(fb.actorLabel).toContain('6/6');

    // Verify Workbench renders attention confirmation button + explicit stop button
    const uiRoot = document.createElement('div');
    document.body.appendChild(uiRoot);
    const ui = mountWorkbenchApp(
      uiRoot,
      {
        openSetupPage: vi.fn(async () => undefined),
        openActivityPage: vi.fn(async () => undefined),
        focusGeminiTab: vi.fn(async () => undefined),
        pickWorkspace: vi.fn(async () => undefined),
        selectWorkspace: vi.fn(async () => undefined),
        updatePreferences: vi.fn(async () => undefined),
        startTask: vi.fn(async () => undefined),
        enqueueSteering: vi.fn(async () => undefined),
        confirmSend: vi.fn(async () => undefined),
        decideApproval: vi.fn(async () => undefined),
        pause: vi.fn(async () => undefined),
        resume: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
        requestCompaction: vi.fn(async () => ''),
        restoreLatestCheckpoint: vi.fn(async () => []),
      },
      { embedded: true },
    );
    ui.updateState({
      hostConnected: true,
      hostError: null,
      hostInfo: null,
      workspaces: [],
      preferences: { mode: 'agent', autoSend: true, selectedWorkspaceId: 'ws-1', agentAllowedCommands: [] },
      activeTabGemini: {
        tabId: 1,
        platform: 'gemini',
        conversationKey: 'conv:abc123',
        documentId: 'doc-1',
        generating: false,
        hasDraft: false,
        hasUnsentCurrentRoundDraft: false,
      },
      checkpoint: pausedCp,
    });
    const card = uiRoot.querySelector('[data-testid="wb-inline-paused"]')!;
    expect(card.textContent).toContain('6/6');
    const resumeBtn = uiRoot.querySelector<HTMLButtonElement>('[data-testid="wb-btn-resume"]')!;
    expect(resumeBtn.classList.contains('wb-btn-attention')).toBe(true);
    expect(resumeBtn.textContent).toContain('确认继续重试');
    expect(uiRoot.querySelector('[data-testid="wb-btn-timeout-stop"]')).not.toBeNull();
    uiRoot.remove();

    // User confirms retry via resume(): budget resets to 0/6 and round payload is force-resent!
    const sendCountBeforeResume = sentPayloads.length;
    await runtime.resume();
    expect(sentPayloads.length).toBe(sendCountBeforeResume + 1);
    expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    expect(runtime.getCheckpoint()?.timeoutPaused).toBe(false);
    expect(runtime.getCheckpoint()?.aiTimeoutRetryCount).toBe(0);

    // Model now completes cleanly
    const doneText = makeDoneEnvelope('s-retry6', 'r1', 1);
    snap.assistantTurnCount = 1;
    snap.assistantMessageKey = 'a-1';
    snap.text = doneText;
    snap.gcbCodeBlocks = [
      JSON.stringify({ v: 1, type: 'done', session: 's-retry6', request: 'r1', round: 1, summary: '全部完成' }),
    ];
    await vi.waitFor(
      () => {
        expect(runtime.getCheckpoint()?.state).toBe('COMPLETED');
      },
      { timeout: 1500, interval: 15 },
    );
    expect(runtime.getCheckpoint()?.lastSubmittedOutboundText).toBeNull();
    runtime.dispose();
  });

  it('resets idle watchdog while streaming thought tokens or text, and suspends during nativeConfirmationPending', async () => {
    const snap = makeBaseSnapshot();
    const listeners = new Set<(ev: AdapterEvent) => void>();

    const adapter: PlatformAdapter = {
      snapshot: vi.fn(async () => structuredClone(snap)),
      send: vi.fn(async () => {
        snap.userTurnCount = 1;
        snap.assistantTurnCount = 1;
        snap.assistantMessageKey = 'a-thinking';
        snap.generating = true;
        snap.thinkingTextLength = 10;
        return {
          ok: true,
          submittedAtMs: Date.now(),
          userMessageKey: 'u-1',
          assistantBaselineKey: null,
          assistantBaselineCount: 0,
        };
      }),
      observe: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      stopGeneration: vi.fn(async () => undefined),
      markTurnBaseline: vi.fn(),
    };

    const runtime = new AgentRuntime(adapter, createMockHost(), new MemoryStore(), {
      aiTimeoutMs: 70,
      aiTimeoutMaxRetries: 2,
      retryBaseDelayMs: 5,
      aiPollIntervalMs: 15,
    });

    await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '深度推理任务',
      mode: 'agent',
      autoSend: true,
      sessionIdOverride: 's-thoughts',
    });

    // Advance thinkingTextLength across >180ms (over 2.5x aiTimeoutMs) while snap.text stays empty!
    for (let i = 1; i <= 6; i += 1) {
      await new Promise((r) => setTimeout(r, 30));
      snap.thinkingTextLength = 10 + i * 25;
    }
    expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    expect(runtime.getCheckpoint()?.aiTimeoutRetryCount).toBe(0);

    // Pause watchdog during native Cloud Connector confirmation card
    snap.nativeConfirmationPending = 'Allow Google Drive access?';
    await new Promise((r) => setTimeout(r, 110));
    expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    expect(runtime.getCheckpoint()?.aiTimeoutRetryCount).toBe(0);

    // Finish cleanly
    snap.nativeConfirmationPending = null;
    snap.generating = false;
    snap.text = makeDoneEnvelope('s-thoughts', 'r1', 1);
    snap.gcbCodeBlocks = [
      JSON.stringify({ v: 1, type: 'done', session: 's-thoughts', request: 'r1', round: 1, summary: '全部完成' }),
    ];
    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.state).toBe('COMPLETED');
    });
    runtime.dispose();
  });

  it('consumes an already-finished reply on timeout deadline snapshot check without retrying or pausing', async () => {
    const snap = makeBaseSnapshot();
    let snapshotCalls = 0;

    const adapter: PlatformAdapter = {
      snapshot: vi.fn(async () => {
        snapshotCalls += 1;
        // Reply appears right on the timeout deadline snapshot check (poll disabled!)
        if (snapshotCalls >= 3) {
          snap.generating = false;
          snap.assistantTurnCount = 1;
          snap.assistantMessageKey = 'a-late';
          snap.text = makeDoneEnvelope('s-snapfirst', 'r1', 1);
          snap.gcbCodeBlocks = [
            JSON.stringify({ v: 1, type: 'done', session: 's-snapfirst', request: 'r1', round: 1, summary: '全部完成' }),
          ];
        }
        return structuredClone(snap);
      }),
      send: vi.fn(async () => {
        snap.userTurnCount = 1;
        snap.generating = true;
        return {
          ok: true,
          submittedAtMs: Date.now(),
          userMessageKey: 'u-1',
          assistantBaselineKey: null,
          assistantBaselineCount: 0,
        };
      }),
      observe: () => () => undefined,
      stopGeneration: vi.fn(async () => undefined),
      markTurnBaseline: vi.fn(),
    };

    const runtime = new AgentRuntime(adapter, createMockHost(), new MemoryStore(), {
      aiTimeoutMs: 45,
      aiPollIntervalMs: 0, // disable interval polling to isolate deadline snapshot check
    });

    await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '检查状态',
      mode: 'agent',
      autoSend: true,
      sessionIdOverride: 's-snapfirst',
    });

    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.state).toBe('COMPLETED');
    });
    expect(runtime.getCheckpoint()?.aiTimeoutRetryCount).toBe(0);
    expect(runtime.getCheckpoint()?.timeoutPaused).toBe(false);
    runtime.dispose();
  });

  it('keeps silent generating alive on grace retry 1, then calls stopGeneration() and recovers completed turn on retry 2', async () => {
    const snap = makeBaseSnapshot();
    const stopSpy = vi.fn(async () => {
      // Simulate stuck Stop spinner clearing to reveal an already-printed completed reply!
      snap.generating = false;
      snap.assistantTurnCount = 1;
      snap.assistantMessageKey = 'a-stuck';
      snap.text = makeDoneEnvelope('s-grace', 'r1', 1);
      snap.gcbCodeBlocks = [
        JSON.stringify({ v: 1, type: 'done', session: 's-grace', request: 'r1', round: 1, summary: '全部完成' }),
      ];
    });

    const adapter: PlatformAdapter = {
      snapshot: vi.fn(async () => structuredClone(snap)),
      send: vi.fn(async () => {
        snap.userTurnCount = 1;
        snap.generating = true;
        return {
          ok: true,
          submittedAtMs: Date.now(),
          userMessageKey: 'u-1',
          assistantBaselineKey: null,
          assistantBaselineCount: 0,
        };
      }),
      observe: () => () => undefined,
      stopGeneration: stopSpy,
      markTurnBaseline: vi.fn(),
    };

    const retry1Stopped: boolean[] = [];
    const runtime = new AgentRuntime(adapter, createMockHost(), new MemoryStore(), {
      aiTimeoutMs: 40,
      aiTimeoutMaxRetries: 6,
      softGeneratingGraceRetries: 1,
      retryBaseDelayMs: 5,
      stopSettleDelayMs: 0,
      aiPollIntervalMs: 0,
      retryRandomFn: () => 0.5,
    });

    runtime.subscribe((cp) => {
      if (cp?.aiTimeoutRetryCount === 1 && cp.currentActivity?.includes('保持当前推理')) {
        retry1Stopped.push(stopSpy.mock.calls.length > 0);
      }
    });

    await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '慢推理测试',
      mode: 'agent',
      autoSend: true,
      sessionIdOverride: 's-grace',
    });

    await vi.waitFor(
      () => {
        expect(runtime.getCheckpoint()?.state).toBe('COMPLETED');
      },
      { timeout: 2000, interval: 15 },
    );
    expect(retry1Stopped).toEqual([false]);
    expect(stopSpy).toHaveBeenCalledTimes(1);
    runtime.dispose();
  });

  it('never masks terminal context-window errors behind generic idle timeout (Codex Issue #43140)', async () => {
    const snap = makeBaseSnapshot();
    const adapter: PlatformAdapter = {
      snapshot: vi.fn(async () => structuredClone(snap)),
      send: vi.fn(async () => {
        snap.userTurnCount = 1;
        snap.generating = false;
        snap.error = 'Your input exceeds the context window of this model.';
        return {
          ok: true,
          submittedAtMs: Date.now(),
          userMessageKey: 'u-1',
          assistantBaselineKey: null,
          assistantBaselineCount: 0,
        };
      }),
      observe: () => () => undefined,
      stopGeneration: vi.fn(async () => undefined),
      markTurnBaseline: vi.fn(),
    };

    const runtime = new AgentRuntime(adapter, createMockHost(), new MemoryStore(), {
      aiTimeoutMs: 60_000,
      aiPollIntervalMs: 15,
    });

    await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '超大上下文',
      mode: 'agent',
      autoSend: true,
      sessionIdOverride: 's-ctx',
    });

    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.state).toBe('PAUSED');
    });
    const cp = runtime.getCheckpoint()!;
    expect(cp.timeoutPaused).toBe(false);
    expect(cp.aiTimeoutRetryCount).toBe(0);
    expect(cp.pauseReason).toContain('/compact');
    expect(cp.pauseReason).toContain('context window');
    runtime.dispose();
  });

  it('retries transient SEND_NOT_CONFIRMED, deduplicates landed prompts, and never retries USER_REJECTED', async () => {
    const snap = makeBaseSnapshot();
    let sendCalls = 0;
    const adapter: PlatformAdapter = {
      snapshot: vi.fn(async () => structuredClone(snap)),
      send: vi.fn(async (text: string): Promise<SendReceipt> => {
        sendCalls += 1;
        if (sendCalls === 1) {
          return {
            ok: false,
            submittedAtMs: Date.now(),
            userMessageKey: null,
            assistantBaselineKey: null,
            assistantBaselineCount: 0,
            error: { code: 'SEND_NOT_CONFIRMED', message: 'not cleared yet' },
          };
        }
        // On second failure, simulate the prompt ACTUALLY landing right after returning unconfirmed
        if (sendCalls === 2) {
          snap.draft = '';
          snap.lastUserText = text;
          snap.userTurnCount = 1;
          return {
            ok: false,
            submittedAtMs: Date.now(),
            userMessageKey: null,
            assistantBaselineKey: null,
            assistantBaselineCount: 0,
            error: { code: 'SEND_NOT_CONFIRMED', message: 'delayed hydration' },
          };
        }
        throw new Error('Should not duplicate send once prompt landed in DOM!');
      }),
      observe: () => () => undefined,
      stopGeneration: vi.fn(async () => undefined),
      markTurnBaseline: vi.fn(),
    };

    const runtime = new AgentRuntime(adapter, createMockHost(), new MemoryStore(), {
      sendMaxRetries: 4,
      sendRetryBaseDelayMs: 5,
      aiTimeoutMs: 5000,
      aiPollIntervalMs: 0,
      retryRandomFn: () => 0.5,
    });

    await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '验证发送重试去重',
      mode: 'agent',
      autoSend: true,
      sessionIdOverride: 's-sendretry',
    });

    expect(sendCalls).toBe(2);
    expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    runtime.dispose();

    // Now confirm USER_REJECTED is NEVER retried
    let rejectedCalls = 0;
    const rejAdapter: PlatformAdapter = {
      snapshot: vi.fn(async () => makeBaseSnapshot({ draft: 'user typing...' })),
      send: vi.fn(async (): Promise<SendReceipt> => {
        rejectedCalls += 1;
        return {
          ok: false,
          submittedAtMs: Date.now(),
          userMessageKey: null,
          assistantBaselineKey: null,
          assistantBaselineCount: 0,
          error: { code: 'USER_REJECTED', message: 'Composer has unsent user draft' },
        };
      }),
      observe: () => () => undefined,
      stopGeneration: vi.fn(async () => undefined),
      markTurnBaseline: vi.fn(),
    };

    const runtime2 = new AgentRuntime(rejAdapter, createMockHost(), new MemoryStore(), {
      sendMaxRetries: 4,
      sendRetryBaseDelayMs: 5,
    });
    await runtime2.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '保护草稿',
      mode: 'agent',
      autoSend: true,
      sessionIdOverride: 's-noretry',
    });
    expect(rejectedCalls).toBe(1);
    expect(runtime2.getCheckpoint()?.state).toBe('PAUSED');
    expect(runtime2.getCheckpoint()?.pauseReason).toContain('USER_REJECTED');
    runtime2.dispose();
  });

  it('uses adapter.retryLastTurn() cleanly on transient stream error recovery', async () => {
    const snap = makeBaseSnapshot();
    const retryCalls: RetryLastTurnOptions[] = [];
    const adapter: PlatformAdapter = {
      snapshot: vi.fn(async () => structuredClone(snap)),
      send: vi.fn(async () => {
        snap.userTurnCount = 1;
        snap.error = 'Something went wrong';
        snap.generating = false;
        return {
          ok: true,
          submittedAtMs: Date.now(),
          userMessageKey: 'u-1',
          assistantBaselineKey: null,
          assistantBaselineCount: 0,
        };
      }),
      retryLastTurn: vi.fn(async (opts?: RetryLastTurnOptions): Promise<RetryLastTurnResult> => {
        retryCalls.push(opts ?? {});
        snap.error = null;
        snap.assistantTurnCount = 1;
        snap.assistantMessageKey = 'a-retried';
        snap.text = makeDoneEnvelope('s-nativeretry', 'r1', 1);
        snap.gcbCodeBlocks = [
          JSON.stringify({ v: 1, type: 'done', session: 's-nativeretry', request: 'r1', round: 1, summary: '全部完成' }),
        ];
        return { ok: true, method: 'error-retry' };
      }),
      observe: () => () => undefined,
      stopGeneration: vi.fn(async () => undefined),
      markTurnBaseline: vi.fn(),
    };

    const runtime = new AgentRuntime(adapter, createMockHost(), new MemoryStore(), {
      aiTimeoutMs: 60_000, // Fast-recovery should kick in after 2 error polls without waiting 60s!
      retryBaseDelayMs: 5,
      aiPollIntervalMs: 15,
      retryRandomFn: () => 0.5,
    });

    await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '触发原生重试',
      mode: 'agent',
      autoSend: true,
      sessionIdOverride: 's-nativeretry',
    });

    await vi.waitFor(
      () => {
        expect(runtime.getCheckpoint()?.state).toBe('COMPLETED');
      },
      { timeout: 1500, interval: 15 },
    );
    expect(retryCalls.length).toBe(1);
    runtime.dispose();
  });

  it('does not reset the retry budget on partial drip tokens (prevents infinite drip-stall loops)', async () => {
    const snap = makeBaseSnapshot();
    let dripCounter = 0;

    const adapter: PlatformAdapter = {
      snapshot: vi.fn(async () => structuredClone(snap)),
      send: vi.fn(async () => {
        snap.userTurnCount += 1;
        snap.assistantTurnCount = 1;
        snap.assistantMessageKey = 'a-drip';
        snap.generating = true;
        // Emit 1 fresh character on each resend attempt, then stall again!
        dripCounter += 1;
        snap.text = 'x'.repeat(dripCounter);
        return {
          ok: true,
          submittedAtMs: Date.now(),
          userMessageKey: `u-${snap.userTurnCount}`,
          assistantBaselineKey: null,
          assistantBaselineCount: 0,
        };
      }),
      observe: () => () => undefined,
      stopGeneration: vi.fn(async () => {
        snap.generating = false;
      }),
      markTurnBaseline: vi.fn(),
    };

    const runtime = new AgentRuntime(adapter, createMockHost(), new MemoryStore(), {
      aiTimeoutMs: 30,
      aiTimeoutMaxRetries: 3,
      softGeneratingGraceRetries: 0,
      retryBaseDelayMs: 3,
      stopSettleDelayMs: 0,
      aiPollIntervalMs: 0,
      retryRandomFn: () => 0.5,
    });

    await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '防慢滴死循环',
      mode: 'agent',
      autoSend: true,
      sessionIdOverride: 's-drip',
    });

    await vi.waitFor(
      () => {
        expect(runtime.getCheckpoint()?.state).toBe('PAUSED');
        expect(runtime.getCheckpoint()?.timeoutPaused).toBe(true);
      },
      { timeout: 3000, interval: 15 },
    );
    expect(runtime.getCheckpoint()?.aiTimeoutRetryCount).toBe(3);
    expect(runtime.getCheckpoint()?.pauseReason).toContain('3/3');
    runtime.dispose();
  });

  it('tolerates transient poll errors up to budget and pauses immediately on fatal tab close', async () => {
    const snap = makeBaseSnapshot({ generating: true });
    let failCount = 0;
    let triggerFatal = false;

    const adapter: PlatformAdapter = {
      snapshot: vi.fn(async () => {
        if (triggerFatal) {
          throw new Error('No tab with id: 42');
        }
        if (failCount > 0) {
          failCount -= 1;
          throw new Error('Could not establish connection. Receiving end does not exist.');
        }
        return structuredClone(snap);
      }),
      send: vi.fn(async () => ({
        ok: true,
        submittedAtMs: Date.now(),
        userMessageKey: 'u-1',
        assistantBaselineKey: null,
        assistantBaselineCount: 0,
      })),
      observe: () => () => undefined,
      stopGeneration: vi.fn(async () => undefined),
      markTurnBaseline: vi.fn(),
    };

    const runtime = new AgentRuntime(adapter, createMockHost(), new MemoryStore(), {
      aiTimeoutMs: 10_000,
      pollErrorMaxRetries: 6,
      aiPollIntervalMs: 12,
    });

    await runtime.startTask({
      tabId: 42,
      workspaceId: 'ws-1',
      userTask: '轮询容错',
      mode: 'agent',
      autoSend: true,
      sessionIdOverride: 's-poll',
    });

    // Inject 4 transient errors (< 6) -> runtime must stay WAIT_AI!
    failCount = 4;
    await new Promise((r) => setTimeout(r, 90));
    expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');

    // Inject fatal closed tab error -> pauses immediately!
    triggerFatal = true;
    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.state).toBe('PAUSED');
    });
    expect(runtime.getCheckpoint()?.pauseReason).toContain('No tab with id: 42');
    runtime.dispose();
  });
});

describe('Adapter Thought-Length Measurement & Safe retryLastTurn()', () => {
  it('measures model-thoughts text length and refuses regenerating pre-baseline turns in Gemini Web', async () => {
    window.history.replaceState({}, '', '/app/test123');
    document.body.innerHTML = `
      <div class="conversation-container">
        <user-query>round 1</user-query>
        <model-response data-message-id="m1">
          <model-thoughts>thinking step one two three</model-thoughts>
          <p>old reply</p>
          <button aria-label="Redo">Redo</button>
        </model-response>
      </div>
    `;
    const oldRedo = document.querySelector<HTMLButtonElement>('button[aria-label="Redo"]')!;
    const oldClicked = vi.fn();
    oldRedo.addEventListener('click', oldClicked);

    const fakeWin = {
      location: { href: 'https://gemini.google.com/app/test123' },
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window),
    } as unknown as Window;

    const snap = readDomSnapshot(document, 'https://gemini.google.com/app/test123', 'd1');
    expect(snap.thinkingTextLength).toBeGreaterThan(10);

    const adapter = new DomGeminiAdapter({ doc: document, win: fakeWin });
    // Pre-baseline assistant turn MUST NOT be regenerated!
    const denied = await adapter.retryLastTurn({
      baselineAssistantCount: 1,
      baselineAssistantKey: snap.assistantMessageKey,
    });
    expect(denied.ok).toBe(false);
    expect(oldClicked).not.toHaveBeenCalled();

    // Post-baseline assistant turn CAN be regenerated safely
    const allowed = await adapter.retryLastTurn({
      baselineAssistantCount: 0,
      baselineAssistantKey: null,
    });
    expect(allowed).toEqual({ ok: true, method: 'regenerate' });
    expect(oldClicked).toHaveBeenCalledTimes(1);

    // Explicit alert banner Retry button takes highest priority
    const alertDiv = document.createElement('div');
    alertDiv.setAttribute('role', 'alert');
    alertDiv.innerHTML = 'Something went wrong <button type="button">Retry</button>';
    document.body.appendChild(alertDiv);
    const alertBtn = alertDiv.querySelector('button')!;
    const alertClicked = vi.fn();
    alertBtn.addEventListener('click', alertClicked);

    const errRetry = await adapter.retryLastTurn({
      baselineAssistantCount: 1,
      baselineAssistantKey: snap.assistantMessageKey,
    });
    expect(errRetry).toEqual({ ok: true, method: 'error-retry' });
    expect(alertClicked).toHaveBeenCalledTimes(1);
    document.body.innerHTML = '';
  });

  it('measures ms-thought-chunk length and reruns unanswered user turn in AI Studio', async () => {
    document.body.innerHTML = `
      <ms-chat-turn data-turn-role="model">
        <ms-thought-chunk>deep reasoning tokens</ms-thought-chunk>
        <p>r1 ok</p>
      </ms-chat-turn>
      <ms-chat-turn data-turn-role="user">
        <p>r2 prompt</p>
        <button aria-label="Rerun turn">Rerun</button>
      </ms-chat-turn>
    `;
    const fakeWin = {
      location: { href: 'https://aistudio.google.com/prompts/p123' },
      addEventListener: window.addEventListener.bind(window),
      removeEventListener: window.removeEventListener.bind(window),
    } as unknown as Window;

    const snap = readAIStudioSnapshot(document, 'https://aistudio.google.com/prompts/p123', 'ad1');
    expect(snap.thinkingTextLength).toBeGreaterThan(10);

    const rerunBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Rerun turn"]')!;
    const rerunClicked = vi.fn();
    rerunBtn.addEventListener('click', rerunClicked);

    const adapter = new DomAIStudioAdapter({ doc: document, win: fakeWin });
    const res = await adapter.retryLastTurn({ baselineAssistantCount: 1 });
    expect(res).toEqual({ ok: true, method: 'rerun-user' });
    expect(rerunClicked).toHaveBeenCalledTimes(1);
    document.body.innerHTML = '';
  });
});
