// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';
import { BridgeDashboardState } from '../src/runtime-messages';
import { ChatMessage, TaskCheckpoint } from '../src/storage/indexeddb';
import {
  PIN_TOP_OFFSET_PX,
  PinnedTurnMetrics,
  resolvePinnedTurnPrompt,
} from '../src/workbench/pinned-prompt';

function makeController(overrides: Partial<WorkbenchController> = {}): WorkbenchController {
  return {
    openSetupPage: vi.fn(async () => undefined),
    openActivityPage: vi.fn(async () => undefined),
    focusGeminiTab: vi.fn(async () => undefined),
    setInPageWorkbenchMode: vi.fn(async () => undefined),
    pickWorkspace: vi.fn(async () => undefined),
    selectWorkspace: vi.fn(async () => undefined),
    updatePreferences: vi.fn(async () => undefined),
    startTask: vi.fn(async () => undefined),
    continueTask: vi.fn(async () => undefined),
    resetSession: vi.fn(async () => undefined),
    switchConversation: vi.fn(async () => undefined),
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

function mockRect(el: Element, top: number, bottom: number, width = 720): void {
  const height = Math.max(0, bottom - top);
  Object.defineProperty(el, 'getBoundingClientRect', {
    configurable: true,
    value: () => ({
      top,
      bottom,
      left: 0,
      right: width,
      width,
      height,
      x: 0,
      y: top,
      toJSON: () => ({}),
    }),
  });
}

function makeMultiTurnState(opts: {
  sessionId?: string;
  messages: ChatMessage[];
  streamingText?: string | null;
  state?: TaskCheckpoint['state'];
}): BridgeDashboardState {
  const sessionId = opts.sessionId ?? 'sess-pinned-prompt';
  return {
    hostConnected: true,
    hostError: null,
    hostInfo: {
      hostName: 'gcb-host',
      hostVersion: '0.2.3',
      protocolVersion: 1,
      os: 'windows',
      arch: 'x64',
      maxFrameBytes: 262144,
      privilegeNotice: 'local',
      capabilities: [],
    },
    workspaces: [
      {
        workspaceId: 'ws-1',
        name: 'gemini-coding-bridge',
        displayHint: 'E:\\winsegit\\gemini-coding-bridge',
        allowSendToGemini: true,
        lastUsedAtMs: 1_700_000_000_000,
      },
    ],
    preferences: {
      mode: 'agent',
      approvalPolicy: 'full_access',
      autoSend: true,
      selectedWorkspaceId: 'ws-1',
      preferredPlatform: 'gemini',
      agentAllowedCommands: [],
    },
    activeTabGemini: {
      tabId: 12,
      platform: 'gemini',
      conversationKey: `conv:${sessionId}`,
      conversationTitle: '提交并推送',
      documentId: 'doc-1',
      generating: opts.state === 'WAIT_AI',
      hasDraft: false,
    },
    checkpoint: {
      sessionId,
      workspaceId: 'ws-1',
      projectName: 'gemini-coding-bridge',
      binding: {
        platform: 'gemini',
        conversationKey: `conv:${sessionId}`,
        tabId: 12,
        documentId: 'doc-1',
        workspaceId: 'ws-1',
      },
      platform: 'gemini',
      round: 8,
      maxRounds: 0,
      state: opts.state ?? 'WAIT_AI',
      messages: opts.messages,
      logs: [],
      streamingText: opts.streamingText ?? null,
      modifiedFiles: [],
      subagents: [],
      backgroundJobs: [],
      followUpQueue: [],
      testStatus: 'not_run',
      recentSummary: '',
      updatedAtMs: 1_700_000_200_000,
    } as unknown as TaskCheckpoint,
    recentSessions: [],
    sidebarConversations: [],
  };
}

describe('Pinned Turn Prompt (Original Bubble Style + Seamless Handoff)', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    document.body.innerHTML = '';
    window.localStorage.clear();
    window.sessionStorage.clear();
    vi.useRealTimers();
  });

  it('hands off seamlessly at PIN_TOP_OFFSET_PX for normal bubbles, waits on tall expanded bubbles, and covers live streaming tail', () => {
    const turn = (overrides: Partial<PinnedTurnMetrics>): PinnedTurnMetrics => ({
      key: 'u-1',
      turnIndex: 1,
      totalTurns: 1,
      rawText: '提交代码，并从服务器更新代码',
      attachmentCount: 0,
      isEditing: false,
      turnTop: 68,
      turnBottom: 900,
      promptTop: 68,
      promptBottom: 108,
      ...overrides,
    });

    // At rest (28px below viewportTop=40) -> hidden
    expect(
      resolvePinnedTurnPrompt({
        viewportTop: 40,
        streamInnerBottom: 900,
        barHeight: 40,
        turns: [turn({ turnTop: 68, promptTop: 68, promptBottom: 108, turnBottom: 900 })],
      }),
    ).toBeNull();

    // Seamless sticky handoff the instant top hits viewportTop + PIN_TOP_OFFSET_PX (50px)
    const seamlessHit = resolvePinnedTurnPrompt({
      viewportTop: 40,
      streamInnerBottom: 900,
      barHeight: 40,
      turns: [
        turn({
          turnTop: 40 + PIN_TOP_OFFSET_PX,
          promptTop: 40 + PIN_TOP_OFFSET_PX,
          promptBottom: 40 + PIN_TOP_OFFSET_PX + 40,
          turnBottom: 900,
        }),
      ],
    });
    expect(seamlessHit).not.toBeNull();
    expect(seamlessHit?.key).toBe('u-1');
    expect(seamlessHit?.rawText).toBe('提交代码，并从服务器更新代码');
    expect(seamlessHit?.isCollapsible).toBe(false);
    expect(seamlessHit?.pushOffsetPx).toBe(0);

    // Tall/expanded original bubble still being read -> do not pin yet
    expect(
      resolvePinnedTurnPrompt({
        viewportTop: 40,
        streamInnerBottom: 1400,
        barHeight: 40,
        turns: [
          turn({
            isOriginalExpanded: true,
            turnTop: -80,
            promptTop: -80,
            promptBottom: 220,
            turnBottom: 1400,
          }),
        ],
      }),
    ).toBeNull();

    // Round 1 live streaming (turn section itself only wraps the user bubble, streamInnerBottom extends to 900) -> pinned!
    const streamingPinned = resolvePinnedTurnPrompt({
      viewportTop: 40,
      streamInnerBottom: 900,
      barHeight: 40,
      turns: [turn({ turnTop: -120, promptTop: -120, promptBottom: -80, turnBottom: -70 })],
    });
    expect(streamingPinned?.key).toBe('u-1');

    // Inline editing suppresses the pinned bubble
    expect(
      resolvePinnedTurnPrompt({
        viewportTop: 40,
        streamInnerBottom: 900,
        barHeight: 40,
        turns: [
          turn({
            isEditing: true,
            turnTop: -120,
            promptTop: -120,
            promptBottom: -80,
            turnBottom: 900,
          }),
        ],
      }),
    ).toBeNull();
  });

  it('pushes Turn 1 smoothly upward as Turn 2 approaches and hands off seamlessly to Turn 2 at PIN_TOP_OFFSET_PX', () => {
    const baseTurns = (scrollY: number): PinnedTurnMetrics[] => [
      {
        key: 'u-1',
        turnIndex: 1,
        totalTurns: 2,
        rawText: '第一步先排查测试失败原因',
        attachmentCount: 0,
        isEditing: false,
        turnTop: 28 - scrollY,
        turnBottom: 900 - scrollY,
        promptTop: 28 - scrollY,
        promptBottom: 68 - scrollY,
      },
      {
        key: 'u-2',
        turnIndex: 2,
        totalTurns: 2,
        rawText: '提交代码，并从服务器更新代码',
        attachmentCount: 0,
        isEditing: false,
        turnTop: 930 - scrollY,
        turnBottom: 1900 - scrollY,
        promptTop: 930 - scrollY,
        promptBottom: 970 - scrollY,
      },
    ];

    // Deep inside Turn 1
    const inTurn1 = resolvePinnedTurnPrompt({
      viewportTop: 0,
      streamInnerBottom: 1968 - 300,
      barHeight: 40,
      turns: baseTurns(300),
    });
    expect(inTurn1?.key).toBe('u-1');
    expect(inTurn1?.pushOffsetPx).toBe(0);

    // Turn 2 rising into clearance zone (clearance = 10 + 40 + 16 = 66; nextTurnTop = 930 - 894 = 36 -> push = -30)
    const pushingOut = resolvePinnedTurnPrompt({
      viewportTop: 0,
      streamInnerBottom: 1968 - 894,
      barHeight: 40,
      turns: baseTurns(894),
    });
    expect(pushingOut?.key).toBe('u-1');
    expect(pushingOut?.pushOffsetPx).toBe(-30);

    // Turn 2 reaches top resting offset (turnTop = 930 - 920 = 10 = PIN_TOP_OFFSET_PX) -> seamless switch to Turn 2!
    const handoffTurn2 = resolvePinnedTurnPrompt({
      viewportTop: 0,
      streamInnerBottom: 1968 - 920,
      barHeight: 40,
      turns: baseTurns(920),
    });
    expect(handoffTurn2?.key).toBe('u-2');
    expect(handoffTurn2?.pushOffsetPx).toBe(0);
  });

  it('does not flicker a pinned bubble for trivial 1-line answers shorter than the minimum threshold', () => {
    expect(
      resolvePinnedTurnPrompt({
        viewportTop: 0,
        streamInnerBottom: 900,
        barHeight: 40,
        turns: [
          {
            key: 'u-short',
            turnIndex: 1,
            totalTurns: 2,
            rawText: '你好',
            attachmentCount: 0,
            isEditing: false,
            turnTop: -30,
            turnBottom: 40,
            promptTop: -30,
            promptBottom: 10,
          },
          {
            key: 'u-2',
            turnIndex: 2,
            totalTurns: 2,
            rawText: '第二个问题',
            attachmentCount: 0,
            isEditing: false,
            turnTop: 70,
            turnBottom: 900,
            promptTop: 70,
            promptBottom: 110,
          },
        ],
      }),
    ).toBeNull();
  });

  it('renders the original dark bubble style in workbench DOM, supports native 展开更多/收起, aligns for scrollbar width, and jumps back on click', () => {
    const longPrompt =
      '请帮我完成以下三件事：\n1. 排查长回复滚动体验\n2. 保持原样式把提问 pin 在顶部\n3. 补充单元测试并验证构建';
    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = mountWorkbenchApp(root, makeController());

    ui.updateState(
      makeMultiTurnState({
        messages: [
          {
            id: 'm-u1',
            role: 'user',
            round: 1,
            timestampMs: 1_700_000_000_000,
            parts: [{ kind: 'text', text: longPrompt }],
          },
          {
            id: 'm-a1',
            role: 'assistant',
            round: 1,
            timestampMs: 1_700_000_005_000,
            parts: [
              { kind: 'text', text: '第一轮长回复内容。' },
              {
                kind: 'walkthrough',
                summary: '第一轮完成',
                modifiedFiles: [],
                testStatus: 'passed',
                rounds: 1,
              },
            ],
          },
          {
            id: 'm-u2',
            role: 'user',
            round: 2,
            timestampMs: 1_700_000_010_000,
            parts: [{ kind: 'text', text: '提交代码，并从服务器更新代码' }],
          },
          {
            id: 'm-a2',
            role: 'assistant',
            round: 2,
            timestampMs: 1_700_000_015_000,
            parts: [{ kind: 'text', text: '正在执行 git status 与测试检查…' }],
          },
        ],
        streamingText: '第 8 轮本地工具已完成，正在自动发送至 Gemini…',
      }),
    );

    const streamWrap = root.querySelector<HTMLElement>('.wb-stream-wrap')!;
    const stream = root.querySelector<HTMLElement>('.wb-stream')!;
    const streamInner = root.querySelector<HTMLElement>('.wb-stream-inner')!;
    const rail = root.querySelector<HTMLElement>('[data-testid="wb-pinned-prompt-rail"]')!;
    const pinnedBubble = root.querySelector<HTMLElement>('[data-testid="wb-pinned-prompt"]')!;
    const contentEl = root.querySelector<HTMLElement>('[data-testid="wb-pinned-prompt-content"]')!;
    const toggleBtn = root.querySelector<HTMLButtonElement>(
      '[data-testid="wb-pinned-prompt-toggle"]',
    )!;
    const attachEl = root.querySelector<HTMLElement>('[data-testid="wb-pinned-prompt-attach"]')!;
    const turns = Array.from(root.querySelectorAll<HTMLElement>('[data-testid="wb-turn"]'));
    expect(turns).toHaveLength(2);

    const prompt1 = turns[0]!.querySelector<HTMLElement>('[data-turn-prompt="1"]')!;
    const bubble1 = prompt1.querySelector<HTMLElement>('.wb-user-bubble')!;
    const prompt2 = turns[1]!.querySelector<HTMLElement>('[data-turn-prompt="1"]')!;
    const bubble2 = prompt2.querySelector<HTMLElement>('.wb-user-bubble')!;

    // Verify pinned rail does NOT pollute `.wb-user-bubble` queries used by composer-images / editor
    expect(root.querySelectorAll('.wb-user-bubble')).toHaveLength(2);

    // Inject an attachment chip on Turn 1
    const attachChip = document.createElement('span');
    attachChip.dataset.testid = 'wb-user-bubble-file-chip';
    bubble1.appendChild(attachChip);

    Object.defineProperty(stream, 'clientHeight', { configurable: true, get: () => 500 });
    Object.defineProperty(stream, 'scrollHeight', { configurable: true, get: () => 2400 });
    Object.defineProperty(stream, 'offsetWidth', { configurable: true, get: () => 1015 });
    Object.defineProperty(stream, 'clientWidth', { configurable: true, get: () => 1000 });
    const scrollToSpy = vi.fn(({ top }: { top: number }) => {
      stream.scrollTop = top;
    });
    (stream as unknown as { scrollTo: typeof scrollToSpy }).scrollTo = scrollToSpy;

    const applyMockScrollLayout = (scrollTop: number) => {
      stream.scrollTop = scrollTop;
      mockRect(stream, 40, 540);
      mockRect(streamInner, 68 - scrollTop, 2400 - scrollTop);
      // Turn 1: y = 68..1100 (collapsed bubble height = 100px)
      mockRect(turns[0]!, 68 - scrollTop, 1100 - scrollTop);
      mockRect(prompt1, 68 - scrollTop, 168 - scrollTop);
      mockRect(bubble1, 68 - scrollTop, 168 - scrollTop);
      // Turn 2: y = 1130..1600 (short bubble height = 40px)
      mockRect(turns[1]!, 1130 - scrollTop, 1600 - scrollTop);
      mockRect(prompt2, 1130 - scrollTop, 1170 - scrollTop);
      mockRect(bubble2, 1130 - scrollTop, 1170 - scrollTop);
    };

    // 1. At top of conversation (promptTop = 68 > 40 + 10): hidden
    applyMockScrollLayout(0);
    stream.dispatchEvent(new Event('scroll'));
    expect(rail.hidden).toBe(true);
    expect(streamWrap.classList.contains('has-pinned-prompt')).toBe(false);

    // 2. Scroll into Turn 1 -> pins original collapsible dark bubble + matches 15px scrollbar offset
    applyMockScrollLayout(420);
    stream.dispatchEvent(new Event('scroll'));
    expect(rail.hidden).toBe(false);
    expect(rail.style.right).toBe('15px');
    expect(streamWrap.classList.contains('has-pinned-prompt')).toBe(true);
    expect(pinnedBubble.classList.contains('is-collapsible')).toBe(true);
    expect(contentEl.classList.contains('is-clamped')).toBe(true);
    expect(contentEl.textContent).toContain('请帮我完成以下三件事');
    expect(toggleBtn.hidden).toBe(false);
    expect(attachEl.hidden).toBe(false);
    expect(attachEl.textContent).toContain('1');

    // 3. Click 展开更多 -> expands in place inside dark bubble; Escape collapses it cleanly
    toggleBtn.click();
    expect(contentEl.classList.contains('is-clamped')).toBe(false);
    expect(contentEl.classList.contains('is-expanded-scroll')).toBe(true);
    expect(toggleBtn.textContent).toContain('收起');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(contentEl.classList.contains('is-clamped')).toBe(true);
    expect(toggleBtn.textContent).toContain('展开更多');

    // Re-expand and verify clicking outside collapses it
    toggleBtn.click();
    expect(contentEl.classList.contains('is-clamped')).toBe(false);
    document.body.click();
    expect(contentEl.classList.contains('is-clamped')).toBe(true);

    // 4. Scroll down into Turn 2's live streaming tail -> pins Turn 2's clean short black pill (no toggle!)
    applyMockScrollLayout(1850);
    stream.dispatchEvent(new Event('scroll'));
    expect(rail.hidden).toBe(false);
    expect(pinnedBubble.classList.contains('is-collapsible')).toBe(false);
    expect(contentEl.textContent?.trim()).toBe('提交代码，并从服务器更新代码');
    expect(toggleBtn.hidden).toBe(true);
    expect(attachEl.hidden).toBe(true);

    // 5. Clicking the pinned bubble jumps smoothly back to Turn 2's original bubble
    pinnedBubble.click();
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    expect(scrollToSpy).toHaveBeenCalledWith({
      top: expect.any(Number),
      behavior: 'smooth',
    });
    expect(stream.classList.contains('is-sticky-bottom')).toBe(false);
    expect(bubble2.classList.contains('is-jump-highlight')).toBe(true);

    // 6. Switching to a new empty session hides the pinned bubble
    ui.updateState(
      makeMultiTurnState({
        sessionId: 'sess-empty',
        messages: [],
        streamingText: null,
        state: 'IDLE',
      }),
    );
    expect(rail.hidden).toBe(true);
    expect(streamWrap.classList.contains('has-pinned-prompt')).toBe(false);

    root.remove();
  });

  it('matches original dark user-bubble styling without backdrop-filter in ux-polish.css', () => {
    const css = readFileSync(
      resolve(__dirname, '../entrypoints/workbench/ux-polish.css'),
      'utf-8',
    );
    const startIdx = css.indexOf('.wb-pinned-prompt-rail {');
    expect(startIdx).toBeGreaterThan(-1);
    const pinnedCss = css.slice(startIdx);
    expect(pinnedCss).toContain('.wb-pinned-prompt-bubble');
    expect(pinnedCss).toContain('background: var(--bg-user-bubble);');
    expect(pinnedCss).toContain('color: var(--text-user-bubble);');
    expect(pinnedCss).toContain('align-items: flex-end;');
    expect(pinnedCss).not.toContain('backdrop-filter');
    expect(pinnedCss).toContain('white-space: pre-wrap;');
  });

  it('renders pinned prompt content as plain text without Markdown or raw JSON cards', () => {
    const rawPrompt = [
      JSON.stringify(
        {
          url: '/project/demo',
          boxTag: 'FLOW-CREATIVE-AGENT-PROMPT-BOX',
          entries: Array.from({ length: 30 }, (_, i) => ({
            index: i,
            html: `<button data-id="${i}">Submit</button>`,
          })),
        },
        null,
        2,
      ),
      '---',
      '**没有触发**',
    ].join('\n');

    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = mountWorkbenchApp(root, makeController());

    ui.updateState(
      makeMultiTurnState({
        messages: [
          {
            id: 'm-u-raw',
            role: 'user',
            round: 1,
            timestampMs: 1_700_000_000_000,
            parts: [{ kind: 'text', text: rawPrompt }],
          },
          {
            id: 'm-a-raw',
            role: 'assistant',
            round: 1,
            timestampMs: 1_700_000_005_000,
            parts: [{ kind: 'text', text: '正在分析日志。' }],
          },
        ],
      }),
    );

    const stream = root.querySelector<HTMLElement>('.wb-stream')!;
    const streamInner = root.querySelector<HTMLElement>('.wb-stream-inner')!;
    const rail = root.querySelector<HTMLElement>('[data-testid="wb-pinned-prompt-rail"]')!;
    const contentEl = root.querySelector<HTMLElement>('[data-testid="wb-pinned-prompt-content"]')!;
    const turn = root.querySelector<HTMLElement>('[data-testid="wb-turn"]')!;
    const promptEl = turn.querySelector<HTMLElement>('[data-turn-prompt="1"]')!;
    const bubbleEl = promptEl.querySelector<HTMLElement>('.wb-user-bubble')!;

    Object.defineProperty(stream, 'clientHeight', { configurable: true, get: () => 500 });
    Object.defineProperty(stream, 'scrollHeight', { configurable: true, get: () => 1600 });
    stream.scrollTop = 360;
    mockRect(stream, 40, 540);
    mockRect(streamInner, 68 - 360, 1600 - 360);
    mockRect(turn, 68 - 360, 1100 - 360);
    mockRect(promptEl, 68 - 360, 168 - 360);
    mockRect(bubbleEl, 68 - 360, 168 - 360);

    stream.dispatchEvent(new Event('scroll'));

    expect(rail.hidden).toBe(false);
    expect(contentEl.classList.contains('md-body')).toBe(false);
    expect(contentEl.classList.contains('is-clamped')).toBe(true);
    expect(contentEl.children.length).toBe(0);
    expect(contentEl.textContent).toBe(rawPrompt);
    expect(contentEl.querySelector('.md-code-wrap, [data-testid="md-raw-output-block"], hr, strong')).toBeNull();

    root.remove();
  });
});
