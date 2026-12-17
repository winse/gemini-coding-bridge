// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  PlatformAdapter,
  SendReceipt,
} from '../src/adapter/common/types';
import { AgentRuntime } from '../src/agent/loop';
import { ToolClient } from '../src/native/client';
import { PROTOCOL_VERSION } from '../src/protocol/schemas';
import { BridgeDashboardState } from '../src/runtime-messages';
import { IndexedDbCheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';
import { mountWorkbenchComposerImages } from '../src/workbench/composer-images';
import { mountWorkbenchMessageEditor } from '../src/workbench/message-editor-ui';
import {
  OptimisticPendingSend,
  reconcileOptimisticSends,
} from '../src/workbench/optimistic-send';

function makeBaseState(overrides?: Partial<BridgeDashboardState>): BridgeDashboardState {
  return {
    hostConnected: true,
    hostError: null,
    hostInfo: null,
    workspaces: [
      {
        workspaceId: 'ws-1',
        name: 'demo-repo',
        displayHint: 'E:\\demo-repo',
        allowSendToGemini: true,
        lastUsedAtMs: Date.now(),
      },
    ],
    preferences: {
      mode: 'edit',
      approvalPolicy: 'ask',
      autoSend: true,
      agentAllowedCommands: [],
      selectedWorkspaceId: 'ws-1',
      preferredPlatform: 'gemini',
      followUpBehavior: 'queue',
    },
    activeTabGemini: {
      tabId: 10,
      platform: 'gemini',
      conversationKey: 'conv:new',
      documentId: 'doc-1',
      generating: false,
      hasDraft: false,
      boundToCurrentTab: true,
    },
    checkpoint: null,
    recentSessions: [],
    activeTasks: [],
    ...overrides,
  };
}

function makeCompletedCheckpoint(overrides?: Partial<TaskCheckpoint>): TaskCheckpoint {
  const now = Date.now();
  return {
    sessionId: 's-existing-1',
    projectName: 'demo-repo',
    os: 'windows',
    platform: 'gemini',
    binding: {
      tabId: 10,
      documentId: 'doc-1',
      conversationKey: 'conv:abc123',
      route: '/app/abc123',
      workspaceId: 'ws-1',
    },
    mode: 'edit',
    approvalPolicy: 'ask',
    autoSend: true,
    state: 'COMPLETED',
    round: 1,
    maxRounds: 20,
    requestId: 'r1',
    pendingOutboundText: null,
    pendingNextRequestId: null,
    pendingNextRound: null,
    sendingOutbound: false,
    pendingApproval: null,
    activeJobId: null,
    operations: [],
    currentActivity: null,
    recentSummary: '已完成',
    modifiedFiles: [],
    testStatus: 'not_run',
    pauseReason: null,
    aiQuestion: null,
    finalSummary: '首轮回复完成',
    logs: [],
    messages: [
      {
        id: 'msg-u-1',
        role: 'user',
        round: 1,
        timestampMs: now - 5000,
        parts: [{ kind: 'text', text: '继续' }],
      },
      {
        id: 'msg-a-1',
        role: 'assistant',
        round: 1,
        timestampMs: now - 1000,
        parts: [
          {
            kind: 'walkthrough',
            summary: '首轮回复完成',
            modifiedFiles: [],
            testStatus: 'not_run',
            rounds: 1,
          },
        ],
      },
    ],
    subagents: [],
    backgroundJobs: [],
    followUpQueue: [],
    updatedAtMs: now,
    ...overrides,
  };
}

function makeStubController(overrides?: Partial<WorkbenchController>): WorkbenchController {
  return {
    openSetupPage: vi.fn(async () => undefined),
    openActivityPage: vi.fn(async () => undefined),
    focusGeminiTab: vi.fn(async () => undefined),
    pickWorkspace: vi.fn(async () => undefined),
    selectWorkspace: vi.fn(async () => undefined),
    updatePreferences: vi.fn(async () => undefined),
    startTask: vi.fn(async () => undefined),
    continueTask: vi.fn(async () => undefined),
    resetSession: vi.fn(async () => ({ openedNewTab: false })),
    enqueueSteering: vi.fn(async () => undefined),
    steerNow: vi.fn(async () => 'injected' as const),
    enqueueFollowUp: vi.fn(async () => undefined),
    confirmSend: vi.fn(async () => undefined),
    decideApproval: vi.fn(async () => undefined),
    pause: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    requestCompaction: vi.fn(async () => ''),
    restoreLatestCheckpoint: vi.fn(async () => []),
    ...overrides,
  };
}

describe('Optimistic send reconciliation (pure logic)', () => {
  it('handles duplicate prompt text across turns via baselineMessageCount without premature clearing', () => {
    const entry: OptimisticPendingSend = {
      id: 'opt-msg-2-test',
      kind: 'message',
      text: '继续',
      timestampMs: Date.now(),
      originSessionId: 's-existing-1',
      originConversationKey: 'conv:abc123',
      originTabId: 10,
      baselineMessageCount: 2,
      baselineFollowUpCount: 0,
      platformShort: 'Gemini',
    };

    // Before backend appends turn 2, turn 1 ALSO had text "继续", so entry MUST remain pending
    const beforeState = makeBaseState({
      activeTabGemini: {
        tabId: 10,
        platform: 'gemini',
        conversationKey: 'conv:abc123',
        documentId: 'doc-1',
        generating: false,
        hasDraft: false,
        boundToCurrentTab: true,
      },
      checkpoint: makeCompletedCheckpoint(),
    });
    expect(reconcileOptimisticSends([entry], beforeState)).toHaveLength(1);

    // Once backend appends turn 2 user message at index 2, entry reconciles away cleanly
    const cpAfter = makeCompletedCheckpoint({
      state: 'SEND_RESULT',
      sendingOutbound: true,
      round: 2,
    });
    cpAfter.messages!.push({
      id: 'msg-u-2',
      role: 'user',
      round: 2,
      timestampMs: Date.now(),
      parts: [{ kind: 'text', text: '继续' }],
    });
    const afterState = makeBaseState({
      activeTabGemini: beforeState.activeTabGemini,
      checkpoint: cpAfter,
    });
    expect(reconcileOptimisticSends([entry], afterState)).toHaveLength(0);
  });

  it('survives conv:new -> real conversationKey upgrade and drops on tab/conversation switch', () => {
    const entry: OptimisticPendingSend = {
      id: 'opt-msg-1-new',
      kind: 'message',
      text: '新建任务',
      timestampMs: Date.now(),
      originSessionId: null,
      originConversationKey: 'conv:new',
      originTabId: 10,
      baselineMessageCount: 0,
      baselineFollowUpCount: 0,
      platformShort: 'Gemini',
    };

    // Still waiting on same tab conv:new -> keep
    expect(reconcileOptimisticSends([entry], makeBaseState())).toHaveLength(1);

    // User switched to a different tab -> drop
    expect(
      reconcileOptimisticSends(
        [entry],
        makeBaseState({
          activeTabGemini: {
            tabId: 99,
            platform: 'gemini',
            conversationKey: 'conv:other',
            documentId: 'doc-99',
            generating: false,
            hasDraft: false,
          },
        }),
      ),
    ).toHaveLength(0);

    // Same tab created new session and upgraded route with persisted message -> confirmed & removed
    const startedCp = makeCompletedCheckpoint({
      sessionId: 's-new-1',
      state: 'SEND_RESULT',
      sendingOutbound: true,
      messages: [
        {
          id: 'msg-u-new',
          role: 'user',
          round: 1,
          timestampMs: Date.now(),
          parts: [{ kind: 'text', text: '新建任务' }],
        },
      ],
    });
    expect(
      reconcileOptimisticSends(
        [entry],
        makeBaseState({
          activeTabGemini: {
            tabId: 10,
            platform: 'gemini',
            conversationKey: 'conv:abc123',
            documentId: 'doc-1',
            generating: false,
            hasDraft: false,
          },
          checkpoint: startedCp,
        }),
      ),
    ).toHaveLength(0);
  });
});

describe('Workbench 0ms optimistic send UI', () => {
  it('clears composer, hides empty hero, shows optimistic user bubble + sending loader at 0ms, skips inline edit button, and deduplicates on state push', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    let resolveStart: (() => void) | null = null;
    const controller = makeStubController({
      startTask: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveStart = resolve;
          }),
      ),
    });

    const app = mountWorkbenchApp(root, controller);
    const editor = mountWorkbenchMessageEditor(root, {
      rerunFromMessage: vi.fn(async () => undefined),
    });
    app.updateState(makeBaseState());

    expect(root.querySelector('.wb-empty-hero')).not.toBeNull();

    const ta = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!;
    ta.value = '帮我排查发送滞后问题';
    ta.dispatchEvent(new Event('input'));
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: false }));

    // Synchronous 0ms checks BEFORE startTask resolves!
    expect(controller.startTask).toHaveBeenCalledWith('帮我排查发送滞后问题');
    expect(root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!.value).toBe('');
    expect(root.querySelector('.wb-empty-hero')).toBeNull();

    const optMsg = root.querySelector<HTMLElement>('.wb-msg.wb-msg-user[data-optimistic-send="1"]');
    expect(optMsg).not.toBeNull();
    expect(optMsg!.textContent).toContain('帮我排查发送滞后问题');
    expect(optMsg!.querySelector('[data-testid="wb-optimistic-send-meta"]')?.textContent).toContain('发送中');
    // Inline message editor MUST NOT attach an edit button onto an optimistic unsent bubble
    expect(optMsg!.querySelector('[data-testid="wb-user-msg-edit"]')).toBeNull();

    const liveStatus = root.querySelector('[data-testid="wb-live-status"]');
    expect(liveStatus?.textContent).toContain('正在发送至 Gemini');

    // Backend pushes real SEND_RESULT checkpoint -> seamless deduplication (exactly 1 user bubble!)
    const realCp = makeCompletedCheckpoint({
      sessionId: 's-real-1',
      state: 'SEND_RESULT',
      sendingOutbound: true,
      currentActivity: '初始任务提示词已生成，正在自动发送到 Gemini...',
      messages: [
        {
          id: 'msg-u-real-1',
          role: 'user',
          round: 1,
          timestampMs: Date.now(),
          parts: [{ kind: 'text', text: '帮我排查发送滞后问题' }],
        },
      ],
    });
    app.updateState(makeBaseState({ checkpoint: realCp }));
    resolveStart!();
    await Promise.resolve();

    const userMsgs = root.querySelectorAll('.wb-msg.wb-msg-user');
    expect(userMsgs).toHaveLength(1);
    expect(root.querySelector('.wb-msg.wb-msg-user[data-optimistic-send="1"]')).toBeNull();
    expect(userMsgs[0]!.textContent).toContain('帮我排查发送滞后问题');

    editor.dispose();
    root.remove();
  });

  it('rolls back optimistic bubble and restores draft on error (while preserving newer user input)', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    let rejectStart: ((err: Error) => void) | null = null;
    const controller = makeStubController({
      startTask: vi.fn(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectStart = reject;
          }),
      ),
    });

    const app = mountWorkbenchApp(root, controller);
    app.updateState(makeBaseState());

    const ta = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!;
    ta.value = '会失败的消息';
    ta.dispatchEvent(new Event('input'));
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: false }));

    expect(root.querySelector('.wb-msg.wb-msg-user[data-optimistic-send="1"]')).not.toBeNull();
    expect(root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!.value).toBe('');

    rejectStart!(new Error('请先授权工作区'));
    await vi.waitFor(() => {
      expect(root.querySelector('.wb-msg.wb-msg-user[data-optimistic-send="1"]')).toBeNull();
      expect(root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!.value).toBe(
        '会失败的消息',
      );
    });

    // If the user starts typing something new before a failure arrives, do NOT overwrite their new text
    let rejectSecond: ((err: Error) => void) | null = null;
    controller.startTask = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSecond = reject;
        }),
    );
    const ta2 = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!;
    ta2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: false }));
    ta2.value = '我新打的草稿';
    ta2.dispatchEvent(new Event('input'));

    rejectSecond!(new Error('临时错误'));
    await vi.waitFor(() => {
      expect(root.querySelector('.wb-msg.wb-msg-user[data-optimistic-send="1"]')).toBeNull();
    });
    expect(root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!.value).toBe(
      '我新打的草稿',
    );

    root.remove();
  });

  it('decorates optimistic user bubble with sent image thumbnails immediately on submit', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    let imgHandle: ReturnType<typeof mountWorkbenchComposerImages> | null = null;
    const controller = makeStubController({
      startTask: vi.fn((userTask: string) => {
        imgHandle?.consumeImagesForSubmit(userTask);
        return new Promise<void>(() => undefined);
      }),
    });

    const app = mountWorkbenchApp(root, controller);
    imgHandle = mountWorkbenchComposerImages(root);
    app.updateState(makeBaseState());

    const pngFile = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], 'ui.png', {
      type: 'image/png',
    });
    await imgHandle.addFiles([pngFile]);

    const ta = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!;
    ta.value = '看下这张截图';
    ta.dispatchEvent(new Event('input'));
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: false }));

    await vi.waitFor(() => {
      const bubble = root.querySelector('.wb-msg.wb-msg-user[data-optimistic-send="1"] .wb-user-bubble');
      expect(bubble).not.toBeNull();
      expect(bubble!.querySelectorAll('[data-testid="wb-user-bubble-images"] img')).toHaveLength(1);
    });

    imgHandle.dispose();
    root.remove();
  });

  it('shows 0ms optimistic follow-up queue row during active run and clears cleanly on settle', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    let resolveQueue: (() => void) | null = null;
    const controller = makeStubController({
      enqueueFollowUp: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            resolveQueue = resolve;
          }),
      ),
    });

    const app = mountWorkbenchApp(root, controller);
    app.updateState(
      makeBaseState({
        checkpoint: makeCompletedCheckpoint({
          state: 'WAIT_AI',
          finalSummary: null,
        }),
      }),
    );

    const ta = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!;
    ta.value = '下一轮补一下边界测试';
    ta.dispatchEvent(new Event('input'));
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: false }));

    // Optimistic queued row appears immediately at 0ms while enqueueFollowUp is still pending
    expect(root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!.value).toBe('');
    const optRow = root.querySelector('[data-testid="wb-queued-msg-item-optimistic"]');
    expect(optRow?.textContent).toContain('下一轮补一下边界测试');
    expect(optRow?.textContent).toContain('排队中');
    // Submit button remains in submit mode while in-flight (never flips prematurely to stop)
    expect(
      root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-submit"]')!.dataset
        .composerAction,
    ).toBe('submit');

    resolveQueue!();
    await vi.waitFor(() => {
      expect(root.querySelector('[data-testid="wb-queued-msg-item-optimistic"]')).toBeNull();
      expect(
        root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-submit"]')!.dataset
          .composerAction,
      ).toBe('stop');
    });

    root.remove();
  });
});

describe('AgentRuntime backend fast dispatch & includeBootstrap optimizations', () => {
  function makeMockHarness() {
    let snap: ConversationSnapshot = {
      documentId: 'doc-fast-1',
      conversationKey: 'conv:fast-1',
      route: '/app/fast-1',
      text: '',
      gcbCodeBlocks: [],
      generating: false,
      draft: '',
      composerReady: true,
      userTurnCount: 0,
      assistantTurnCount: 0,
      assistantMessageKey: null,
      userMessageKey: null,
      lastUserText: '',
      error: null,
      platformBlocked: false,
    };
    const listeners = new Set<(ev: AdapterEvent) => void>();
    let releaseSend: (() => void) | null = null;
    let holdSend = false;

    const adapter: PlatformAdapter & {
      snapshotSpy: ReturnType<typeof vi.fn>;
      sendSpy: ReturnType<typeof vi.fn>;
      setHoldSend(v: boolean): void;
      releasePendingSend(): void;
      getSnap(): ConversationSnapshot;
      setSnap(next: Partial<ConversationSnapshot>): void;
    } = {
      snapshotSpy: vi.fn(async () => ({ ...snap })),
      sendSpy: vi.fn(async () => {
        if (holdSend) {
          await new Promise<void>((resolve) => {
            releaseSend = resolve;
          });
        }
        return {
          ok: true,
          submittedAtMs: Date.now(),
          userMessageKey: 'u:next',
          assistantBaselineKey: snap.assistantMessageKey,
          assistantBaselineCount: snap.assistantTurnCount,
        } satisfies SendReceipt;
      }),
      setHoldSend(v: boolean) {
        holdSend = v;
      },
      releasePendingSend() {
        const fn = releaseSend;
        releaseSend = null;
        fn?.();
      },
      getSnap() {
        return { ...snap };
      },
      setSnap(next: Partial<ConversationSnapshot>) {
        snap = { ...snap, ...next };
      },
      async snapshot() {
        return this.snapshotSpy();
      },
      async send(text: string, expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>) {
        return this.sendSpy(text, expected);
      },
      observe(cb: (ev: AdapterEvent) => void) {
        listeners.add(cb);
        return () => {
          listeners.delete(cb);
        };
      },
      markTurnBaseline() {
        // noop
      },
      async stopGeneration() {
        // noop
      },
    };

    const bindCalls: Array<Parameters<ToolClient['bindSession']>[0]> = [];
    const host: ToolClient = {
      hello: vi.fn(async () => ({
        hostName: 'gcb-host',
        hostVersion: '0.2.4',
        protocolVersion: PROTOCOL_VERSION,
        os: 'windows',
        arch: 'x86_64',
        maxFrameBytes: 262_144,
        privilegeNotice: '',
        capabilities: [],
      })),
      health: vi.fn(async () => ({ ok: true })),
      pickWorkspace: vi.fn(async () => ({
        workspaceId: 'ws-1',
        name: 'demo',
        displayHint: 'E:\\demo',
        allowSendToGemini: true,
        lastUsedAtMs: Date.now(),
      })),
      listWorkspaces: vi.fn(async () => []),
      revokeWorkspace: vi.fn(async () => undefined),
      bindSession: vi.fn(async (params) => {
        bindCalls.push(params);
        return {
          projectName: 'demo',
          ...(params.includeBootstrap !== false
            ? { bootstrap: { projectName: 'demo', languages: ['TypeScript'], tree: ['src/'] } }
            : {}),
        };
      }),
      closeSession: vi.fn(async () => undefined),
      previewTool: vi.fn(async () => {
        throw new Error('unused');
      }),
      approveTool: vi.fn(async () => {
        throw new Error('unused');
      }),
      callTool: vi.fn(async () => ({})),
      pollJob: vi.fn(async () => ({})),
      stopJob: vi.fn(async () => ({})),
      operationStatus: vi.fn(async () => ({ operationId: 'op', found: false, state: 'NOT_FOUND' as const })),
      exportLogs: vi.fn(async () => ({ dataDirHint: '', operations: [] })),
      clearLogs: vi.fn(async () => ({})),
      onDisconnect: vi.fn(() => () => undefined),
    };

    return { adapter, host, bindCalls };
  }

  it('passes includeBootstrap=true on R1 startTask, includeBootstrap=false on bootstrapped follow-ups, and skips redundant snapshots when initialSnapshot is provided', async () => {
    const { adapter, host, bindCalls } = makeMockHarness();
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();
    const runtime = new AgentRuntime(adapter, host, store);
    runtime.setUiPanelConnected(true);

    const preSnap = adapter.getSnap();
    adapter.snapshotSpy.mockClear();

    // 1. startTask with initialSnapshot + deferOutboundSend returns immediately in SEND_RESULT without blocking on slow adapter.send()!
    adapter.setHoldSend(true);
    const started = await runtime.startTask({
      tabId: 10,
      workspaceId: 'ws-1',
      userTask: '第一轮任务',
      mode: 'edit',
      autoSend: true,
      initialSnapshot: preSnap,
      initialModelLabel: 'Gemini 2.5 Pro',
      deferOutboundSend: true,
    });

    expect(started.state).toBe('SEND_RESULT');
    expect(started.sendingOutbound).toBe(true);
    expect(started.activeModelLabel).toBe('Gemini 2.5 Pro');
    expect(started.messages?.at(-1)?.parts).toEqual([{ kind: 'text', text: '第一轮任务' }]);
    expect(adapter.snapshotSpy).toHaveBeenCalledTimes(0);
    expect(adapter.sendSpy).toHaveBeenCalledTimes(0);
    expect(bindCalls).toHaveLength(1);
    expect(bindCalls[0]!.includeBootstrap).toBe(true);

    // Triggering deferred confirmAndSendPending with initialSnapshot skips redundant pre-send snapshot and transitions cleanly to WAIT_AI
    const sendPromise = runtime.confirmAndSendPending({ initialSnapshot: preSnap });
    await vi.waitFor(() => {
      expect(adapter.sendSpy).toHaveBeenCalledTimes(1);
    });
    // Only post-send snapshot (not pre-send) should run after release
    expect(adapter.snapshotSpy).toHaveBeenCalledTimes(0);
    adapter.releasePendingSend();
    await sendPromise;
    expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    expect(adapter.snapshotSpy).toHaveBeenCalledTimes(1);

    // 2. Follow-up continueUserConversation on bootstrapped session passes includeBootstrap=false & reuses initialSnapshot!
    const cp = runtime.getCheckpoint()!;
    cp.state = 'COMPLETED';
    adapter.snapshotSpy.mockClear();
    adapter.sendSpy.mockClear();
    const continueSnap = adapter.getSnap();

    const continued = await runtime.continueUserConversation({
      userMessage: '第二轮追问',
      autoSend: true,
      sendImmediately: true,
      initialSnapshot: continueSnap,
      deferOutboundSend: true,
    });

    expect(continued.state).toBe('SEND_RESULT');
    expect(continued.sendingOutbound).toBe(true);
    expect(continued.messages?.at(-1)?.parts).toEqual([{ kind: 'text', text: '第二轮追问' }]);
    expect(adapter.snapshotSpy).toHaveBeenCalledTimes(0);
    expect(adapter.sendSpy).toHaveBeenCalledTimes(0);
    expect(bindCalls).toHaveLength(2);
    expect(bindCalls[1]!.includeBootstrap).toBe(false);

    // 3. Unbootstrapped DOM-backfilled chat (protocolBootstrapped=false) STILL requests includeBootstrap=true!
    continued.state = 'COMPLETED';
    continued.protocolBootstrapped = false;
    const bootstrappedFollowup = await runtime.continueUserConversation({
      userMessage: '补引导追问',
      autoSend: true,
      sendImmediately: true,
      initialSnapshot: continueSnap,
      deferOutboundSend: true,
    });
    expect(bootstrappedFollowup.protocolBootstrapped).toBe(true);
    expect(bindCalls).toHaveLength(3);
    expect(bindCalls[2]!.includeBootstrap).toBe(true);

    runtime.dispose();
  });
});
