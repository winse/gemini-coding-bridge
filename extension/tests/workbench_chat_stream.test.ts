// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';
import { BridgeDashboardState } from '../src/runtime-messages';
import { ChatMessage, TaskCheckpoint, ToolCallCardItem } from '../src/storage/indexeddb';
import {
  appendChatTimelineDescriptors,
  createChatStreamStore,
  createLiveStatusRow,
  dedupeStreamingWaitAiProse,
  extractPureFoldedReply,
  findBackgroundJobForToolItem,
  findToolLogInspectorIndex,
  renderActivityGroup,
  renderArtifactFooter,
  renderCollapsedDriftReplyGroup,
  renderSubagentGroupCard,
  renderSubagentInlineRow,
  resolveLiveStatusTaskTarget,
  sanitizeAssistantProse,
} from '../src/workbench/chat-stream';
import {
  KeyedChildDescriptor,
  KeyedNodeEntry,
  reconcileKeyedChildren,
} from '../src/workbench/stream-reconcile';

function makeCheckpoint(overrides: Partial<TaskCheckpoint> = {}): TaskCheckpoint {
  return {
    sessionId: 'sess-chat-1',
    projectName: 'bridge',
    os: 'windows',
    platform: 'gemini',
    binding: {
      tabId: 11,
      workspaceId: 'ws-1',
      conversationKey: 'gemini:chat1234',
      documentId: 'doc-1',
      route: '/app/chat1234',
    },
    mode: 'agent',
    approvalPolicy: 'ask',
    autoSend: true,
    state: 'IDLE',
    round: 1,
    maxRounds: 20,
    requestId: 'req-1',
    pendingOutboundText: null,
    pendingNextRequestId: null,
    pendingNextRound: null,
    pendingApproval: null,
    activeJobId: null,
    operations: [],
    recentSummary: '',
    modifiedFiles: [],
    testStatus: 'not_run',
    pauseReason: null,
    aiQuestion: null,
    finalSummary: null,
    messages: [],
    logs: [],
    steeringQueue: [],
    followUpQueue: [],
    updatedAtMs: Date.now(),
    ...overrides,
  };
}

function makeDashboardState(overrides: Partial<BridgeDashboardState> = {}): BridgeDashboardState {
  return {
    hostConnected: true,
    hostError: null,
    hostInfo: {
      hostName: 'gcb-host',
      hostVersion: '0.2.7',
      protocolVersion: 1,
      os: 'windows',
      arch: 'x64',
      maxFrameBytes: 786432,
      privilegeNotice: 'local',
      capabilities: [],
    },
    workspaces: [
      {
        workspaceId: 'ws-1',
        name: 'bridge',
        displayHint: 'E:\\winsegit\\gemini-coding-bridge',
        allowSendToGemini: true,
        lastUsedAtMs: 1_700_000_000_000,
      },
    ],
    projects: [],
    preferences: {
      selectedWorkspaceId: 'ws-1',
      mode: 'agent',
      approvalPolicy: 'ask',
      followUpBehavior: 'queue',
      autoSend: true,
      preferredPlatform: 'gemini',
      agentAllowedCommands: [],
    },
    activeTabGemini: {
      tabId: 11,
      platform: 'gemini',
      conversationKey: 'gemini:chat1234',
      conversationTitle: '抽离对话流模块',
      documentId: 'doc-1',
      generating: false,
      hasDraft: false,
    },
    checkpoint: makeCheckpoint(),
    activeTasks: [],
    recentSessions: [],
    ...overrides,
  };
}

function makeController(overrides: Partial<WorkbenchController> = {}): WorkbenchController {
  return {
    openSetupPage: vi.fn(async () => undefined),
    openActivityPage: vi.fn(async () => undefined),
    focusGeminiTab: vi.fn(async () => undefined),
    pickWorkspace: vi.fn(async () => undefined),
    selectWorkspace: vi.fn(async () => undefined),
    updatePreferences: vi.fn(async () => undefined),
    startTask: vi.fn(async () => undefined),
    continueTask: vi.fn(async () => undefined),
    enqueueSteering: vi.fn(async () => undefined),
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

afterEach(() => {
  document.body.replaceChildren();
});

describe('Extracted Chat Stream Module', () => {
  it('sanitizes assistant prose with bounded cache and dedupes WAIT_AI streaming bullets', () => {
    const store = createChatStreamStore();
    const raw = '分析完毕。\n```gcb\n{"type":"done"}\n```\n代码片段';
    expect(sanitizeAssistantProse(store, raw)).toBe('分析完毕。');
    expect(store.sanitizeProseCache.get(raw)).toBe('分析完毕。');

    const duplicated = '- 读取配置\n- 读取配置\n- 校验Schema\n```ts\n- keep\n- keep\n```';
    expect(dedupeStreamingWaitAiProse(duplicated)).toBe(
      '- 读取配置\n- 校验Schema\n```ts\n- keep\n- keep\n```',
    );
    expect(dedupeStreamingWaitAiProse('正在检查模块依赖\n正在检查模块依赖')).toBe(
      '正在检查模块依赖',
    );
  });

  it('resolves live status fleet targets, background job matches, and activity groups', () => {
    const bgJobs = [
      {
        jobId: 'job-vitest-1',
        commandLine: 'npx vitest run',
        status: 'running',
        startedAtMs: Date.now() - 1000,
      } as any,
    ];
    const subagents = [
      {
        subagentId: 'sub-explore-1',
        role: 'explore',
        title: '检索对话流引用',
        status: 'running',
        round: 1,
        maxRounds: 6,
        startedAtMs: Date.now() - 1500,
      } as any,
    ];

    const cpJobs = makeCheckpoint({
      state: 'WAIT_JOBS',
      currentActivity: '等待后台命令完成',
    });
    expect(resolveLiveStatusTaskTarget(cpJobs, '正在等待后台作业', bgJobs, subagents)).toEqual({
      kind: 'job',
      jobId: 'job-vitest-1',
    });

    const cpSubs = makeCheckpoint({
      state: 'WAIT_SUBAGENTS',
      currentActivity: '等待子代理汇总',
    });
    expect(resolveLiveStatusTaskTarget(cpSubs, '子代理执行中', bgJobs, subagents)).toEqual({
      kind: 'subagent',
      subagentId: 'sub-explore-1',
    });

    const jumped: unknown[] = [];
    const statusBtn = createLiveStatusRow(
      {
        testid: 'wb-live-status',
        className: 'wb-live-status-row',
        label: '后台测试运行中',
        target: { kind: 'job', jobId: 'job-vitest-1' },
      },
      (t) => jumped.push(t),
    );
    statusBtn.click();
    expect(jumped).toEqual([{ kind: 'job', jobId: 'job-vitest-1' }]);

    const cmdItem: ToolCallCardItem = {
      id: 'c-1',
      toolName: 'start_job',
      summary: '启动测试',
      commandLine: 'npx vitest run',
      status: 'running',
    };
    expect(findBackgroundJobForToolItem(cmdItem, bgJobs)?.jobId).toBe('job-vitest-1');

    const logs = [
      { id: 'l-1', timestampMs: 1, kind: 'tool', toolName: 'read_files', summary: 'a.ts' },
      { id: 'l-2', timestampMs: 2, kind: 'tool', toolName: 'edit_files', summary: 'b.ts' },
    ] as any;
    expect(
      findToolLogInspectorIndex(
        { id: 'c-2', toolName: 'read_files', logId: 'l-1', summary: 'a.ts', status: 'ok' },
        logs,
      ),
    ).toBe(1);

    const store = createChatStreamStore();
    let renderCalls = 0;
    const inspected: string[] = [];
    const readItems: ToolCallCardItem[] = [
      { id: 'r-1', toolName: 'read_files', summary: 'ui.ts', status: 'ok', durationMs: 42 },
      { id: 'r-2', toolName: 'search', summary: 'streamDescriptors', status: 'ok' },
    ];
    const collapsedChain = renderActivityGroup(store, 'chain-1', readItems, true, logs, {
      render: () => {
        renderCalls += 1;
      },
      onInspectToolItem: (it) => inspected.push(it.id),
    });
    expect(collapsedChain.dataset.testid).toBe('wb-tool-chain');
    collapsedChain.querySelector<HTMLButtonElement>('.wb-chain-toggle')?.click();
    expect(renderCalls).toBe(1);
    expect(store.expandedChains.has('chain-1')).toBe(true);

    const expandedChain = renderActivityGroup(store, 'chain-1', readItems, true, logs, {
      render: () => undefined,
      onInspectToolItem: (it) => inspected.push(it.id),
    });
    expandedChain.querySelector<HTMLButtonElement>('[data-testid="wb-tool-card-read_files"]')?.click();
    expect(inspected).toEqual(['r-1']);

    let diffOpened = 0;
    const footer = renderArtifactFooter(
      [{ path: 'src/workbench/chat-stream/index.ts', label: 'index.ts', icon: 'code' }],
      'passed',
      () => {
        diffOpened += 1;
      },
    );
    expect(footer?.textContent).toContain('测试已通过');
    footer?.querySelector<HTMLButtonElement>('.wb-artifact-link')?.click();
    expect(diffOpened).toBe(1);
  });

  it('coalesces collapsed drift/refusal replies and renders subagent inline & group cards', () => {
    const store = createChatStreamStore();
    const driftMsg1: ChatMessage = {
      id: 'm-d1',
      role: 'assistant',
      round: 2,
      timestampMs: 1_700_000_000_000,
      isDriftRecoveryProse: true,
      parts: [{ kind: 'text', text: '我接下来先读取文件结构。' }],
    };
    const driftMsg2: ChatMessage = {
      id: 'm-d2',
      role: 'assistant',
      round: 3,
      timestampMs: 1_700_000_005_000,
      isDriftRecoveryProse: true,
      parts: [{ kind: 'text', text: '作为一个文本语言模型，我无法直接访问本地硬盘。' }],
    };
    const e1 = extractPureFoldedReply(store, driftMsg1, true);
    const e2 = extractPureFoldedReply(store, driftMsg2, true);
    expect(e1).not.toBeNull();
    expect(e2).not.toBeNull();

    let rerenders = 0;
    const groupEl = renderCollapsedDriftReplyGroup(store, [e1!, e2!], () => {
      rerenders += 1;
    });
    expect(groupEl.dataset.testid).toBe('wb-drift-reply-fold');
    expect(groupEl.dataset.driftCount).toBe('2');
    groupEl.querySelector<HTMLButtonElement>('[data-testid="wb-drift-reply-toggle"]')?.click();
    expect(rerenders).toBe(1);

    const expandedGroupEl = renderCollapsedDriftReplyGroup(store, [e1!, e2!], () => undefined);
    expect(expandedGroupEl.querySelector('[data-testid="wb-drift-reply-body"]')?.textContent).toContain(
      '读取文件结构',
    );

    const selectedSubs: Array<string | null> = [];
    const subagents = [
      {
        subagentId: 'sub-a',
        role: 'coder',
        title: '实现时间线渲染器',
        status: 'completed',
        isolation: 'worktree',
        worktreeApplied: true,
        round: 3,
        maxRounds: 8,
        startedAtMs: 1000,
        finishedAtMs: 3200,
        summary: '已完成 timeline-renderer.ts',
      } as any,
    ];
    const inlineEl = renderSubagentInlineRow(store, 'sg-inline', ['sub-a'], subagents, {
      render: () => undefined,
      onSelectSubagentInFleet: (id) => selectedSubs.push(id),
    });
    inlineEl.querySelector<HTMLButtonElement>('.wb-activity-head')?.click();
    const expandedInlineEl = renderSubagentInlineRow(store, 'sg-inline', ['sub-a'], subagents, {
      render: () => undefined,
      onSelectSubagentInFleet: (id) => selectedSubs.push(id),
    });
    expandedInlineEl.querySelector<HTMLButtonElement>('[data-testid="wb-subagent-row-sub-a"]')?.click();
    expect(selectedSubs).toEqual(['sub-a']);

    const cardEl = renderSubagentGroupCard(store, 'sg-card', 'parallel', ['sub-a'], subagents, {
      render: () => undefined,
      onSelectSubagentInFleet: (id) => selectedSubs.push(id),
    });
    expect(cardEl.textContent).toContain('worktree ✓');
  });

  it('reconciles empty hero, active turns, and live fence previews end-to-end', () => {
    const store = createChatStreamStore();
    const streamInner = document.createElement('div');
    const cache = new Map<string, KeyedNodeEntry>();
    let pickedPrompt = '';

    const emptyDesc: KeyedChildDescriptor[] = [];
    appendChatTimelineDescriptors(emptyDesc, {
      store,
      streamInner,
      checkpoint: makeCheckpoint(),
      subagents: [],
      bgJobs: [],
      currentPlatform: 'gemini',
      optimisticSends: [],
      isAutoSending: false,
      isBoundConversationMismatch: false,
      render: () => undefined,
      onSelectQuickPrompt: (p) => {
        pickedPrompt = p;
      },
      onScheduleUserBubbleOverflowCheck: () => undefined,
      onInspectToolItem: () => undefined,
      onOpenDiffInspector: () => undefined,
      onSelectSubagentInFleet: () => undefined,
      onShareTurn: () => undefined,
      onJumpToFleetTask: () => undefined,
    });
    reconcileKeyedChildren(streamInner, emptyDesc, cache);
    expect(streamInner.dataset.promptTurnTotal).toBe('0');
    streamInner.querySelector<HTMLButtonElement>('.wb-prompt-chip')?.click();
    expect(pickedPrompt.length).toBeGreaterThan(5);

    const root = document.createElement('div');
    document.body.appendChild(root);
    const app = mountWorkbenchApp(root, makeController());

    const activeState = makeDashboardState({
      checkpoint: makeCheckpoint({
        state: 'WAIT_AI',
        round: 2,
        streamingText: '准备调用工具\n```gcb\n{"type":"tool_calls","calls":[{"name":"read_files"}]}',
        streamingInFence: true,
        streamingPreview: {
          envelopeType: 'calls',
          actions: ['读取文件'],
          fileCount: 2,
          subagentTitles: [],
        },
        messages: [
          {
            id: 'u-1',
            role: 'user',
            round: 1,
            timestampMs: 1_700_000_000_000,
            parts: [{ kind: 'text', text: '把对话流拆分为独立模块' }],
          },
          {
            id: 'a-1',
            role: 'assistant',
            round: 1,
            timestampMs: 1_700_000_002_000,
            parts: [
              { kind: 'text', text: '先检查 `ui.ts` 时间线边界。' },
              {
                kind: 'tool_chain',
                items: [
                  {
                    id: 'c-1',
                    toolName: 'read_files',
                    summary: 'entrypoints/workbench/ui.ts',
                    status: 'ok',
                  },
                ],
              },
            ],
          },
        ],
      }),
    });
    app.updateState(activeState);

    const firstMsgEl = root.querySelector('[data-msg-id="u-1"]');
    expect(firstMsgEl).not.toBeNull();
    expect(root.querySelector('[data-testid="wb-stream-fence-card"]')?.textContent).toContain(
      '读取文件',
    );

    app.updateState(
      makeDashboardState({
        checkpoint: makeCheckpoint({
          state: 'EXECUTE',
          round: 2,
          messages: [
            ...activeState.checkpoint!.messages!,
            {
              id: 'a-2',
              role: 'assistant',
              round: 2,
              timestampMs: 1_700_000_006_000,
              parts: [{ kind: 'text', text: '正在写入 `chat-stream/` 子模块。' }],
            },
          ],
        }),
      }),
    );
    expect(root.querySelector('[data-msg-id="u-1"]')).toBe(firstMsgEl);
    root.remove();
  });

  it('renders user prompts as literal plain text without Markdown or raw JSON output formatting', () => {
    const rawJsonUserPrompt = [
      JSON.stringify(
        {
          url: '/project/1124fef2-1c57-46b9-87fe-dd7e59896510',
          boxTag: 'FLOW-CREATIVE-AGENT-PROMPT-BOX',
          items: Array.from({ length: 28 }, (_, i) => ({
            id: `node-${i + 1}`,
            snippet: '<div class="compact-layout agent-card">raw</div>',
          })),
        },
        null,
        2,
      ),
      '---',
      '### **没有触发** `foo`',
    ].join('\n');

    const root = document.createElement('div');
    document.body.appendChild(root);
    const app = mountWorkbenchApp(root, makeController());

    app.updateState(
      makeDashboardState({
        checkpoint: makeCheckpoint({
          state: 'COMPLETED',
          round: 1,
          messages: [
            {
              id: 'u-raw-json',
              role: 'user',
              round: 1,
              timestampMs: 1_700_000_000_000,
              parts: [{ kind: 'text', text: rawJsonUserPrompt }],
            },
            {
              id: 'a-md',
              role: 'assistant',
              round: 1,
              timestampMs: 1_700_000_005_000,
              parts: [{ kind: 'text', text: '**已排查** `flow.content.ts`' }],
            },
          ],
        }),
      }),
    );

    const userBubble = root.querySelector<HTMLElement>('[data-msg-id="u-raw-json"] .wb-user-bubble')!;
    const userContent = userBubble.querySelector<HTMLElement>('.wb-user-bubble-content')!;
    expect(userContent.classList.contains('md-body')).toBe(false);
    expect(userContent.classList.contains('is-clamped')).toBe(true);
    expect(userContent.children.length).toBe(0);
    expect(userContent.textContent).toBe(rawJsonUserPrompt);
    expect(userBubble.querySelector('.md-code-wrap')).toBeNull();
    expect(userBubble.querySelector('[data-testid="md-raw-output-block"]')).toBeNull();
    expect(userBubble.querySelector('hr, strong, code, pre, h3, h4, h5')).toBeNull();

    // Assistant replies continue rendering Markdown normally
    const assistantBody = root.querySelector<HTMLElement>('.wb-msg-assistant .wb-assistant-body')!;
    expect(assistantBody.querySelector('strong')?.textContent).toBe('已排查');
    expect(assistantBody.querySelector('code.md-inline-code')?.textContent).toBe('flow.content.ts');

    root.remove();
  });
});
