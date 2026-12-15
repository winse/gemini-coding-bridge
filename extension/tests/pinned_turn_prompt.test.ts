// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';
import { BridgeDashboardState } from '../src/runtime-messages';
import { ChatMessage, TaskCheckpoint } from '../src/storage/indexeddb';
import {
  formatPinnedPromptPreview,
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

describe('Pinned Turn Prompt Bar (pure geometry resolver + workbench DOM integration)', () => {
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

  it('stays hidden while the user prompt is visible, pins once scrolled past top, and extends last turn through live streaming tail', () => {
    const turn = (overrides: Partial<PinnedTurnMetrics>): PinnedTurnMetrics => ({
      key: 'u-1',
      turnIndex: 1,
      totalTurns: 1,
      rawText: '提交并push',
      previewText: formatPinnedPromptPreview('提交并push'),
      attachmentCount: 0,
      isEditing: false,
      turnTop: 28,
      turnBottom: 800,
      promptTop: 28,
      promptBottom: 68,
      ...overrides,
    });

    // Prompt fully visible -> not pinned
    expect(
      resolvePinnedTurnPrompt({
        viewportTop: 40,
        streamInnerBottom: 900,
        barHeight: 40,
        turns: [turn({ turnTop: 68, promptTop: 68, promptBottom: 108, turnBottom: 900 })],
      }),
    ).toBeNull();

    // Tall/expanded prompt still partially visible in viewport -> not pinned yet
    expect(
      resolvePinnedTurnPrompt({
        viewportTop: 40,
        streamInnerBottom: 1400,
        barHeight: 40,
        turns: [turn({ turnTop: -80, promptTop: -80, promptBottom: 160, turnBottom: 1400 })],
      }),
    ).toBeNull();

    // Prompt scrolled above top edge during Round 1 live streaming (turn itself only holds the
    // prompt bubble, while streaming reply extends streamInnerBottom to 900) -> pinned!
    const streamingPinned = resolvePinnedTurnPrompt({
      viewportTop: 40,
      streamInnerBottom: 900,
      barHeight: 40,
      turns: [turn({ turnTop: -120, promptTop: -120, promptBottom: -80, turnBottom: -70 })],
    });
    expect(streamingPinned).not.toBeNull();
    expect(streamingPinned?.key).toBe('u-1');
    expect(streamingPinned?.previewText).toBe('提交并push');
    expect(streamingPinned?.pushOffsetPx).toBe(0);

    // Inline editing suppresses the pinned bar for that turn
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

  it('switches cleanly across multiple turns and smoothly pushes the pinned bar up as the next turn approaches', () => {
    const baseTurns = (scrollY: number): PinnedTurnMetrics[] => [
      {
        key: 'u-1',
        turnIndex: 1,
        totalTurns: 2,
        rawText: '第一步先排查测试失败原因',
        previewText: '第一步先排查测试失败原因',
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
        rawText: '提交并push',
        previewText: '提交并push',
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
    expect(inTurn1?.turnIndex).toBe(1);
    expect(inTurn1?.totalTurns).toBe(2);
    expect(inTurn1?.pushOffsetPx).toBe(0);

    // Approaching Turn 2 (nextTurnTop = 930 - 898 = 32 < clearance 52) -> smooth negative pushOffsetPx!
    const pushingOut = resolvePinnedTurnPrompt({
      viewportTop: 0,
      streamInnerBottom: 1968 - 898,
      barHeight: 40,
      turns: baseTurns(898),
    });
    expect(pushingOut?.key).toBe('u-1');
    expect(pushingOut?.pushOffsetPx).toBe(-20);

    // Turn 2's bubble visible right at the top (turnTop = 930 - 930 = 0, promptBottom = 40) -> hidden
    expect(
      resolvePinnedTurnPrompt({
        viewportTop: 0,
        streamInnerBottom: 1968 - 930,
        barHeight: 40,
        turns: baseTurns(930),
      }),
    ).toBeNull();

    // Scrolled into Turn 2's long answer -> pins Turn 2!
    const inTurn2 = resolvePinnedTurnPrompt({
      viewportTop: 0,
      streamInnerBottom: 1968 - 1100,
      barHeight: 40,
      turns: baseTurns(1100),
    });
    expect(inTurn2?.key).toBe('u-2');
    expect(inTurn2?.turnIndex).toBe(2);
    expect(inTurn2?.totalTurns).toBe(2);
    expect(inTurn2?.pushOffsetPx).toBe(0);
  });

  it('does not flicker a pinned bar for trivial 1-line answers shorter than the minimum threshold', () => {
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
            previewText: '你好',
            attachmentCount: 0,
            isEditing: false,
            turnTop: -30,
            turnBottom: 40, // only 30px answer below promptBottom=10
            promptTop: -30,
            promptBottom: 10,
          },
          {
            key: 'u-2',
            turnIndex: 2,
            totalTurns: 2,
            rawText: '第二个问题',
            previewText: '第二个问题',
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

  it('pins each turn prompt in the workbench DOM, supports expand/collapse for multi-line prompts, and jumps back to the question', () => {
    const longPrompt =
      '请帮我完成以下三件事：\n1. 排查长回复滚动体验\n2. 给每一对话把提问 pin 在顶部\n3. 补充单元测试并验证构建';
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
            parts: [{ kind: 'text', text: '提交并push' }],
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
    const badge = root.querySelector<HTMLElement>('[data-testid="wb-pinned-prompt-badge"]')!;
    const textEl = root.querySelector<HTMLElement>('[data-testid="wb-pinned-prompt-text"]')!;
    const mainBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-pinned-prompt-main"]')!;
    const expandBtn = root.querySelector<HTMLButtonElement>(
      '[data-testid="wb-pinned-prompt-expand"]',
    )!;
    const jumpBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-pinned-prompt-jump"]')!;
    const bodyEl = root.querySelector<HTMLElement>('[data-testid="wb-pinned-prompt-body"]')!;
    const turns = Array.from(root.querySelectorAll<HTMLElement>('[data-testid="wb-turn"]'));
    expect(turns).toHaveLength(2);

    const prompt1 = turns[0]!.querySelector<HTMLElement>('[data-turn-prompt="1"]')!;
    const bubble1 = prompt1.querySelector<HTMLElement>('.wb-user-bubble')!;
    const prompt2 = turns[1]!.querySelector<HTMLElement>('[data-turn-prompt="1"]')!;
    const bubble2 = prompt2.querySelector<HTMLElement>('.wb-user-bubble')!;

    // Inject an attachment chip on Turn 1 to verify attachment badge rendering
    const attachChip = document.createElement('span');
    attachChip.dataset.testid = 'wb-user-bubble-file-chip';
    bubble1.appendChild(attachChip);

    Object.defineProperty(stream, 'clientHeight', { configurable: true, get: () => 500 });
    Object.defineProperty(stream, 'scrollHeight', { configurable: true, get: () => 2400 });
    const scrollToSpy = vi.fn(({ top }: { top: number }) => {
      stream.scrollTop = top;
    });
    (stream as unknown as { scrollTo: typeof scrollToSpy }).scrollTo = scrollToSpy;

    const applyMockScrollLayout = (scrollTop: number) => {
      stream.scrollTop = scrollTop;
      mockRect(stream, 40, 540);
      mockRect(streamInner, 68 - scrollTop, 2400 - scrollTop);
      // Turn 1: y = 68..1100 (bubble: 68..150)
      mockRect(turns[0]!, 68 - scrollTop, 1100 - scrollTop);
      mockRect(prompt1, 68 - scrollTop, 150 - scrollTop);
      mockRect(bubble1, 68 - scrollTop, 150 - scrollTop);
      // Turn 2: y = 1130..1600 (bubble: 1130..1170), plus live streaming extends streamInner to 2400
      mockRect(turns[1]!, 1130 - scrollTop, 1600 - scrollTop);
      mockRect(prompt2, 1130 - scrollTop, 1170 - scrollTop);
      mockRect(bubble2, 1130 - scrollTop, 1170 - scrollTop);
    };

    // 1. At top of conversation: pinned bar is hidden
    applyMockScrollLayout(0);
    stream.dispatchEvent(new Event('scroll'));
    expect(rail.hidden).toBe(true);
    expect(streamWrap.classList.contains('has-pinned-prompt')).toBe(false);

    // 2. Scroll into Turn 1's answer -> Turn 1's multi-line prompt pins with 1/2 badge + expand + attachment
    applyMockScrollLayout(420);
    stream.dispatchEvent(new Event('scroll'));
    expect(rail.hidden).toBe(false);
    expect(streamWrap.classList.contains('has-pinned-prompt')).toBe(true);
    expect(badge.textContent).toContain('提问 1/2');
    expect(textEl.textContent).toBe(formatPinnedPromptPreview(longPrompt));
    expect(root.querySelector<HTMLElement>('[data-testid="wb-pinned-prompt-attach"]')?.hidden).toBe(
      false,
    );
    expect(expandBtn.hidden).toBe(false);
    expect(bodyEl.hidden).toBe(true);

    // 3. Click expand -> lazily renders full Markdown prompt; Escape collapses it cleanly
    expandBtn.click();
    expect(bodyEl.hidden).toBe(false);
    expect(bodyEl.textContent).toContain('给每一对话把提问 pin 在顶部');
    expect(expandBtn.getAttribute('aria-expanded')).toBe('true');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(bodyEl.hidden).toBe(true);
    expect(expandBtn.getAttribute('aria-expanded')).toBe('false');

    // Re-expand via main button click, then verify clicking outside collapses it
    mainBtn.click();
    expect(bodyEl.hidden).toBe(false);
    document.body.click();
    expect(bodyEl.hidden).toBe(true);

    // 4. Scroll all the way down into Turn 2's live streaming tail -> pins Turn 2 ("提交并push")
    applyMockScrollLayout(1850);
    stream.dispatchEvent(new Event('scroll'));
    expect(rail.hidden).toBe(false);
    expect(badge.textContent).toContain('提问 2/2');
    expect(textEl.textContent).toBe('提交并push');
    expect(expandBtn.hidden).toBe(true);

    // 5. Click jump button -> scrolls back to Turn 2's prompt, disables stickyBottom, highlights bubble
    jumpBtn.click();
    expect(scrollToSpy).toHaveBeenCalledTimes(1);
    expect(scrollToSpy).toHaveBeenCalledWith({
      top: expect.any(Number),
      behavior: 'smooth',
    });
    expect(stream.classList.contains('is-sticky-bottom')).toBe(false);
    expect(bubble2.classList.contains('is-jump-highlight')).toBe(true);

    // 6. Switching to a new empty session immediately hides the pinned prompt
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

  it('defines scroll-safe pinned prompt CSS without backdrop-filter in ux-polish.css', () => {
    const css = readFileSync(
      resolve(__dirname, '../entrypoints/workbench/ux-polish.css'),
      'utf-8',
    );
    const startIdx = css.indexOf('.wb-pinned-prompt-rail {');
    expect(startIdx).toBeGreaterThan(-1);
    const pinnedCss = css.slice(startIdx);
    expect(pinnedCss).toContain('.wb-pinned-prompt-card');
    expect(pinnedCss).toContain('.wb-stream-wrap.has-pinned-prompt .wb-model-switch-notice');
    expect(pinnedCss).not.toContain('backdrop-filter');
  });
});
