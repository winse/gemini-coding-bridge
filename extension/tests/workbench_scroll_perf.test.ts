// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';
import { BridgeDashboardState } from '../src/runtime-messages';
import { ChatMessage, TaskCheckpoint } from '../src/storage/indexeddb';
import { mountWorkbenchComposerImages } from '../src/workbench/composer-images';
import { DockUiController, enhanceWorkbenchWithDockUi } from '../src/workbench/dock-workbench-ui';
import { mountWorkbenchMessageEditor } from '../src/workbench/message-editor-ui';
import {
  areDashboardStatesEqual,
  enhanceUiResponsiveness,
} from '../src/workbench/responsiveness';
import {
  hashStringFast,
  KeyedNodeEntry,
  reconcileKeyedChildren,
} from '../src/workbench/stream-reconcile';

function makeController(
  overrides: Partial<WorkbenchController & DockUiController> = {},
): WorkbenchController & DockUiController {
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

function makeLongActiveRunState(params: {
  roundCount: number;
  streamingText?: string | null;
  parallelCount?: number;
  sessionId?: string;
}): BridgeDashboardState {
  const sessionId = params.sessionId ?? 'sess-long-scroll';
  const messages: ChatMessage[] = [
    {
      id: 'm-user-0',
      role: 'user',
      round: 1,
      timestampMs: 1_700_000_000_000,
      parts: [{ kind: 'text', text: '优化工作台内容区长对话滚动卡顿问题' }],
    },
    {
      id: 'm-done-0',
      role: 'assistant',
      round: 1,
      timestampMs: 1_700_000_005_000,
      parts: [
        { kind: 'text', text: '第一轮已完成分析，准备进入第二轮重构。' },
        {
          kind: 'walkthrough',
          summary: '第一轮分析完成',
          modifiedFiles: [],
          testStatus: 'not_run',
          rounds: 1,
        },
      ],
    },
    {
      id: 'm-user-1',
      role: 'user',
      round: 2,
      timestampMs: 1_700_000_010_000,
      parts: [{ kind: 'text', text: '开始执行完整优化并跑测试' }],
    },
  ];

  const logs: TaskCheckpoint['logs'] = [];
  for (let r = 1; r <= params.roundCount; r += 1) {
    const logId = `log-r-${r}`;
    messages.push({
      id: `m-step-${r}`,
      role: 'assistant',
      round: r + 1,
      timestampMs: 1_700_000_010_000 + r * 2000,
      parts: [
        { kind: 'text', text: `第 ${r} 轮检查模块 \`src/module_${r}.ts\` 并整理变更。` },
        {
          kind: 'tool_card',
          item: {
            id: `call-${r}`,
            logId,
            toolName: 'read_files',
            summary: `读取 src/module_${r}.ts`,
            status: 'ok',
            durationMs: 42,
            targetPaths: [`src/module_${r}.ts`],
          },
        },
      ],
    });
    logs.push({
      id: logId,
      timestampMs: 1_700_000_010_000 + r * 2000,
      round: r + 1,
      kind: 'tool',
      toolName: 'read_files',
      summary: `读取 src/module_${r}.ts`,
      targetPaths: [`src/module_${r}.ts`],
      durationMs: 42,
      rawOutputJson: JSON.stringify({ file: `src/module_${r}.ts`, round: r }),
    });
  }

  return {
    hostConnected: true,
    hostError: null,
    hostInfo: {
      hostName: 'gcb-host',
      hostVersion: '0.2.0',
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
      preferredPlatform: 'aistudio',
      agentAllowedCommands: [],
    },
    activeTabGemini: {
      tabId: 10,
      platform: 'aistudio',
      conversationKey: `aistudio:prompt:${sessionId}`,
      conversationTitle: '长对话滚动优化',
      documentId: 'doc-1',
      generating: true,
      hasDraft: false,
    },
    activeTasks: Array.from({ length: params.parallelCount ?? 2 }, (_, idx) => ({
      sessionId: `other-${idx}`,
      tabId: 100 + idx,
      workspaceId: 'ws-1',
      platform: 'aistudio' as const,
      conversationKey: `aistudio:prompt:other-${idx}`,
      title: `并行任务 ${idx + 1}`,
      projectName: 'gemini-coding-bridge',
      state: 'WAIT_AI' as const,
      round: 5 + idx,
      updatedAtMs: 1_700_000_100_000 + idx * 1000,
    })),
    checkpoint: {
      sessionId,
      workspaceId: 'ws-1',
      projectName: 'gemini-coding-bridge',
      binding: {
        platform: 'aistudio',
        conversationKey: `aistudio:prompt:${sessionId}`,
        tabId: 10,
        documentId: 'doc-1',
        workspaceId: 'ws-1',
      },
      platform: 'aistudio',
      round: params.roundCount + 1,
      maxRounds: 0,
      state: 'WAIT_AI',
      messages,
      logs,
      operations: [],
      streamingText: params.streamingText ?? 'Thinking...',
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

describe('Workbench Content Area Scroll Performance Optimizations', () => {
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

  it('keeps .wb-stream, completed turns, and prior active rounds persistent across streaming ticks and new rounds', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = mountWorkbenchApp(root, makeController());

    ui.updateState(makeLongActiveRunState({ roundCount: 40, streamingText: '正在分析第 41 轮…' }));

    const streamBefore = root.querySelector<HTMLElement>('.wb-stream')!;
    const streamInnerBefore = root.querySelector<HTMLElement>('.wb-stream-inner')!;
    const textareaBefore = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!;
    const completedTurnBefore = root.querySelector<HTMLElement>('.wb-turn-completed')!;
    const activeTurnBefore = root.querySelector<HTMLElement>('.wb-turn-active')!;
    const activeStepsBefore = Array.from(activeTurnBefore.querySelectorAll<HTMLElement>('.wb-msg-live-step'));
    expect(activeStepsBefore).toHaveLength(40);
    const firstStepBefore = activeStepsBefore[0]!;
    const lastStepBefore = activeStepsBefore[39]!;

    // Simulate user scrolling UP to read history while task streams
    Object.defineProperty(streamBefore, 'clientHeight', { configurable: true, get: () => 500 });
    Object.defineProperty(streamBefore, 'scrollHeight', { configurable: true, get: () => 8000 });
    streamBefore.scrollTop = 7500;
    streamBefore.dispatchEvent(new Event('scroll'));
    streamBefore.scrollTop = 1800;
    streamBefore.dispatchEvent(new Event('scroll'));
    expect(streamBefore.classList.contains('is-sticky-bottom')).toBe(false);

    // 1. Live streaming token update + parallel task change -> ZERO rebuild of stream container, turns, or prior steps
    ui.updateState(
      makeLongActiveRunState({
        roundCount: 40,
        streamingText: '正在分析第 41 轮并准备调用 edit_files 工具…',
        parallelCount: 3,
      }),
    );

    expect(root.querySelector('.wb-stream')).toBe(streamBefore);
    expect(root.querySelector('.wb-stream-inner')).toBe(streamInnerBefore);
    expect(root.querySelector('[data-testid="wb-composer-input"]')).toBe(textareaBefore);
    expect(root.querySelector('.wb-turn-completed')).toBe(completedTurnBefore);
    expect(root.querySelector('.wb-turn-active')).toBe(activeTurnBefore);
    const stepsAfterStream = Array.from(activeTurnBefore.querySelectorAll<HTMLElement>('.wb-msg-live-step'));
    expect(stepsAfterStream[0]).toBe(firstStepBefore);
    expect(stepsAfterStream[39]).toBe(lastStepBefore);
    // Scrolled-up reading position must stay completely undisturbed!
    expect(streamBefore.scrollTop).toBe(1800);

    // 2. Round 41 completes and appends 1 new step -> rounds 1..40 stay 100% reused in place!
    ui.updateState(makeLongActiveRunState({ roundCount: 41, streamingText: 'Thinking...' }));
    expect(root.querySelector('.wb-stream')).toBe(streamBefore);
    const stepsAfterAppend = Array.from(activeTurnBefore.querySelectorAll<HTMLElement>('.wb-msg-live-step'));
    expect(stepsAfterAppend).toHaveLength(41);
    expect(stepsAfterAppend[0]).toBe(firstStepBefore);
    expect(stepsAfterAppend[39]).toBe(lastStepBefore);
    expect(stepsAfterAppend[40]!.textContent).toContain('第 41 轮');
    expect(streamBefore.scrollTop).toBe(1800);

    // 3. Clicking a cached round-1 tool card still resolves live logs accurately (no stale log closure)
    const firstToolBtn = firstStepBefore.querySelector<HTMLButtonElement>('[data-testid="wb-tool-card-read_files"]')!;
    firstToolBtn.click();
    const rBody = root.querySelector<HTMLElement>('[data-testid="wb-right-body"]')!;
    expect(rBody.dataset.rightTab).toBe('terminal');
    expect(rBody.textContent).toContain('src/module_1.ts');

    root.remove();
  });

  it('defers background state updates during active wheel scrolling and flushes once scroll settles (or immediately on session switch)', () => {
    vi.useFakeTimers();
    const root = document.createElement('div');
    document.body.appendChild(root);

    const stream = document.createElement('div');
    stream.className = 'wb-stream';
    const child = document.createElement('div');
    stream.appendChild(child);
    root.appendChild(stream);

    const updateSpy = vi.fn();
    const enhanced = enhanceUiResponsiveness(root, { updateState: updateSpy });

    const s1 = makeLongActiveRunState({ roundCount: 5, streamingText: 'chunk 1' });
    enhanced.updateState(s1);
    expect(updateSpy).toHaveBeenCalledTimes(1);

    // Identical deep clone is deduplicated with zero JSON serialization
    enhanced.updateState(makeLongActiveRunState({ roundCount: 5, streamingText: 'chunk 1' }));
    expect(updateSpy).toHaveBeenCalledTimes(1);

    // Active wheel scroll on .wb-stream defers incoming streaming pushes
    child.dispatchEvent(new Event('wheel', { bubbles: true }));
    const s2 = makeLongActiveRunState({ roundCount: 5, streamingText: 'chunk 2' });
    const s3 = makeLongActiveRunState({ roundCount: 5, streamingText: 'chunk 3' });
    enhanced.updateState(s2);
    enhanced.updateState(s3);
    expect(updateSpy).toHaveBeenCalledTimes(1);

    // After wheel debounce settles, only the latest coalesced state (s3) flushes!
    vi.advanceTimersByTime(130);
    expect(updateSpy).toHaveBeenCalledTimes(2);
    expect(updateSpy).toHaveBeenLastCalledWith(s3);

    // Session switch during wheel scroll flushes immediately without delay
    child.dispatchEvent(new Event('wheel', { bubbles: true }));
    const sOther = makeLongActiveRunState({
      roundCount: 1,
      streamingText: 'other',
      sessionId: 'sess-other',
    });
    enhanced.updateState(sOther);
    expect(updateSpy).toHaveBeenCalledTimes(3);
    expect(updateSpy).toHaveBeenLastCalledWith(sOther);

    enhanced.dispose();
    root.remove();
  });

  it('compares nested dashboard states accurately via zero-allocation areDashboardStatesEqual', () => {
    const a = makeLongActiveRunState({ roundCount: 10, streamingText: 'hello' });
    const b = makeLongActiveRunState({ roundCount: 10, streamingText: 'hello' });
    const c = makeLongActiveRunState({ roundCount: 10, streamingText: 'hello!' });
    expect(areDashboardStatesEqual(a, b)).toBe(true);
    expect(areDashboardStatesEqual(a, c)).toBe(false);
    expect(areDashboardStatesEqual({ x: 1, y: undefined }, { x: 1 })).toBe(true);
    expect(areDashboardStatesEqual({ x: 1 }, { x: 1, y: 2 })).toBe(false);
  });

  it('reconcileKeyedChildren preserves unchanged nodes, patches changed items, and removes stale entries', () => {
    const parent = document.createElement('div');
    const cache = new Map<string, KeyedNodeEntry>();

    const makeItem = (key: string, text: string) => ({
      key,
      sig: hashStringFast(text),
      build: () => {
        const d = document.createElement('div');
        d.textContent = text;
        return d;
      },
    });

    reconcileKeyedChildren(parent, [makeItem('a', 'A1'), makeItem('b', 'B1'), makeItem('c', 'C1')], cache);
    const nodeA = parent.children[0]!;
    const nodeB = parent.children[1]!;
    const nodeC = parent.children[2]!;

    // Mutate only 'b' and append 'd'
    const mutated = reconcileKeyedChildren(
      parent,
      [makeItem('a', 'A1'), makeItem('b', 'B2'), makeItem('c', 'C1'), makeItem('d', 'D1')],
      cache,
    );
    expect(mutated).toBe(true);
    expect(parent.children).toHaveLength(4);
    expect(parent.children[0]).toBe(nodeA);
    expect(parent.children[1]).not.toBe(nodeB);
    expect(parent.children[1]!.textContent).toBe('B2');
    expect(parent.children[2]).toBe(nodeC);
    expect(parent.children[3]!.textContent).toBe('D1');

    // No-op pass reports mutated=false
    const noOp = reconcileKeyedChildren(
      parent,
      [makeItem('a', 'A1'), makeItem('b', 'B2'), makeItem('c', 'C1'), makeItem('d', 'D1')],
      cache,
    );
    expect(noOp).toBe(false);
  });

  it('keeps helper MutationObservers working for newly added user bubbles while skipping streaming noise', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = mountWorkbenchApp(root, makeController());
    const editor = mountWorkbenchMessageEditor(root, {
      rerunFromMessage: vi.fn(async () => undefined),
    });
    const images = mountWorkbenchComposerImages(root);

    ui.updateState(makeLongActiveRunState({ roundCount: 3, streamingText: 'stream 1' }));
    await Promise.resolve();

    const editBtns = root.querySelectorAll('[data-testid="wb-user-msg-edit"]');
    expect(editBtns.length).toBe(2);
    expect(await images.addFiles([new File(['note'], 'notes.txt', { type: 'text/plain' })])).toBe(1);
    expect(root.querySelector('.wb-composer [data-testid="wb-composer-image-strip"]')).not.toBeNull();

    // Streaming updates keep existing edit buttons intact without duplicating them
    ui.updateState(makeLongActiveRunState({ roundCount: 3, streamingText: 'stream 2' }));
    await Promise.resolve();
    expect(root.querySelectorAll('[data-testid="wb-user-msg-edit"]').length).toBe(2);
    expect(root.querySelector('.wb-composer [data-testid="wb-composer-image-strip"]')).not.toBeNull();

    images.dispose();
    editor.dispose();
    root.remove();
  });

  it('applies CSS scroll, content-visibility, layer isolation, and removes scroll-frame backdrop-filter in style.css', () => {
    const css = readFileSync(resolve(__dirname, '../entrypoints/workbench/style.css'), 'utf-8');
    expect(css).toContain('overscroll-behavior: contain;');
    expect(css).toContain('contain: layout style paint;');
    expect(css).toContain('content-visibility: auto;');
    expect(css).toContain('contain-intrinsic-size: auto 180px;');
    expect(css).toContain('.wb-stream.is-sticky-bottom');
    expect(css).toContain('.wb-stream.is-scrolling .wb-activity-item');

    const scrollBtnBlock = css.match(/\.wb-scroll-bottom-btn\s*\{[^}]*\}/)?.[0] ?? '';
    expect(scrollBtnBlock).toContain('rgba(255, 255, 255, 0.96)');
    expect(scrollBtnBlock).not.toContain('backdrop-filter');

    const sessListBlock = css.match(/\.wb-session-list\s*\{[^}]*\}/)?.[0] ?? '';
    expect(sessListBlock).toContain('overflow-anchor: none;');
    expect(sessListBlock).toContain('overscroll-behavior: contain;');

    const rightBodyBlock = css.match(/\.wb-right-body\s*\{[^}]*\}/)?.[0] ?? '';
    expect(rightBodyBlock).toContain('overflow-anchor: none;');
    expect(rightBodyBlock).toContain('overscroll-behavior: contain;');
    expect(css).toMatch(/\.wb-right-body > \*\s*\{[^}]*flex-shrink:\s*0;/s);
  });

  it('keeps right inspector 配置项 scrolled to bottom (no jump to middle) when center loads new content or settings rebuild with V8 Dock card', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      const ctrl = makeController();
      const baseApp = mountWorkbenchApp(root, ctrl);
      const app = enhanceWorkbenchWithDockUi(root, ctrl, baseApp);

      const state1 = makeLongActiveRunState({
        roundCount: 19,
        streamingText: '正在排查第 19 轮问题…',
      });
      state1.checkpoint!.state = 'WAIT_AI';
      state1.checkpoint!.round = 19;
      state1.outputFilter = {
        enableBuiltinCompactor: true,
        enableRtk: true,
        rtk: { enabled: true, available: false },
      };
      app.updateState(state1);

      // Open right inspector and switch to 配置项 (progress) tab
      const toggleRightBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-toggle-right"]');
      if (toggleRightBtn && root.querySelector('.wb-layout')?.classList.contains('hide-right')) {
        toggleRightBtn.click();
      }
      const progressTab = root.querySelector<HTMLButtonElement>('[data-testid="wb-rtab-progress"]')!;
      expect(progressTab).not.toBeNull();
      progressTab.click();

      const rBody = root.querySelector<HTMLElement>('[data-testid="wb-right-body"]')!;
      expect(rBody.dataset.rightTab).toBe('progress');
      const dockCardBefore = rBody.querySelector<HTMLElement>('[data-testid="wb-dock-settings-card"]')!;
      const filterCardBefore = rBody.querySelector<HTMLElement>('[data-testid="wb-output-filter-card"]')!;
      const handoffCardBefore = rBody.querySelector<HTMLElement>('[data-testid="wb-progress-handoff-card"]')!;
      expect(dockCardBefore).not.toBeNull();
      expect(filterCardBefore).not.toBeNull();
      expect(handoffCardBefore).not.toBeNull();

      // Simulate Chromium's real layout + scrollTop clamping behavior:
      // - Without the ~400px V8 Dock card, scrollHeight is 1400 (max scrollTop = 600)
      // - With the V8 Dock card present, scrollHeight is 1800 (max scrollTop = 1000)
      // Any DOM replacement that temporarily drops the Dock card clamps scrollTop down to 600!
      let rawScrollTop = 0;
      const clientHeight = 800;
      const computeScrollHeight = () =>
        rBody.querySelector('[data-testid="wb-dock-settings-card"]') ? 1800 : 1400;
      const clampScrollTop = () => {
        const maxTop = Math.max(0, computeScrollHeight() - clientHeight);
        if (rawScrollTop > maxTop) rawScrollTop = maxTop;
        if (rawScrollTop < 0) rawScrollTop = 0;
      };
      Object.defineProperty(rBody, 'clientHeight', { configurable: true, get: () => clientHeight });
      Object.defineProperty(rBody, 'scrollHeight', { configurable: true, get: computeScrollHeight });
      Object.defineProperty(rBody, 'scrollTop', {
        configurable: true,
        get: () => rawScrollTop,
        set: (v: number) => {
          rawScrollTop = Number(v) || 0;
          clampScrollTop();
        },
      });
      const origReplaceChildren = rBody.replaceChildren.bind(rBody);
      rBody.replaceChildren = (...nodes: (Node | string)[]) => {
        origReplaceChildren(...nodes);
        clampScrollTop();
      };

      // User scrolls right panel all the way to the bottom (Image 2 state: scrollTop = 1000)
      rBody.scrollTop = 1000;
      expect(rBody.scrollTop).toBe(1000);

      // 1. Center content loads round 20 + state changes (feedback activityLine/nextActionHint change)
      const state2 = makeLongActiveRunState({
        roundCount: 20,
        streamingText: '已提交第 20 轮上下文，正在等待 Gemini 回复...',
      });
      state2.checkpoint!.state = 'EXECUTE';
      state2.checkpoint!.round = 20;
      state2.outputFilter = state1.outputFilter;
      app.updateState(state2);

      // Scrollbar must stay pinned at exact bottom (1000), NOT jump to 600 (middle)!
      expect(rBody.scrollTop).toBe(1000);
      // Progress tab DOM & Dock card must be patched in-place without rebuilding!
      expect(rBody.querySelector('[data-testid="wb-dock-settings-card"]')).toBe(dockCardBefore);
      expect(rBody.querySelector('[data-testid="wb-output-filter-card"]')).toBe(filterCardBefore);
      expect(rBody.querySelector('[data-testid="wb-progress-handoff-card"]')).toBe(handoffCardBefore);
      expect(handoffCardBefore.textContent).toContain('执行工具调用');

      // 2. Center advances again to round 21 WAIT_AI
      const state3 = makeLongActiveRunState({
        roundCount: 21,
        streamingText: 'Thinking on round 21...',
      });
      state3.checkpoint!.state = 'WAIT_AI';
      state3.checkpoint!.round = 21;
      state3.outputFilter = state1.outputFilter;
      app.updateState(state3);
      expect(rBody.scrollTop).toBe(1000);
      expect(rBody.querySelector('[data-testid="wb-dock-settings-card"]')).toBe(dockCardBefore);
      expect(handoffCardBefore.textContent).toContain('21');

      // 3. Even when a structural setting inside 配置项 changes (forcing rBody rebuild),
      //    preserving the Dock card before replaceChildren prevents scrollTop clamping!
      const state4 = makeLongActiveRunState({
        roundCount: 21,
        streamingText: 'Thinking on round 21...',
      });
      state4.checkpoint!.state = 'WAIT_AI';
      state4.checkpoint!.round = 21;
      state4.outputFilter = {
        enableBuiltinCompactor: true,
        enableRtk: false,
        rtk: { enabled: false, available: false },
      };
      app.updateState(state4);
      expect(rBody.scrollTop).toBe(1000);
      expect(rBody.querySelector('[data-testid="wb-dock-settings-card"]')).not.toBeNull();

      // 4. Updating a V8 Dock preference while scrolled to the bottom also keeps scrollTop = 1000!
      const state5 = makeLongActiveRunState({
        roundCount: 21,
        streamingText: 'Thinking on round 21...',
      });
      state5.checkpoint!.state = 'WAIT_AI';
      state5.checkpoint!.round = 21;
      state5.outputFilter = state4.outputFilter;
      state5.preferences = { ...state5.preferences, dockMaxConcurrentSlots: 4 };
      app.updateState(state5);
      expect(rBody.scrollTop).toBe(1000);
    } finally {
      root.remove();
    }
  });

  it('maintains strictly independent scroll positions across left, center, and right panels during live updates', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      const ctrl = makeController();
      const app = enhanceWorkbenchWithDockUi(root, ctrl, mountWorkbenchApp(root, ctrl));

      const s1 = makeLongActiveRunState({ roundCount: 10, streamingText: 'round 10 streaming' });
      s1.checkpoint!.round = 10;
      s1.checkpoint!.state = 'WAIT_AI';
      app.updateState(s1);

      const layout = root.querySelector<HTMLElement>('.wb-layout')!;
      if (layout.classList.contains('hide-right')) {
        root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-toggle-right"]')?.click();
      }
      root.querySelector<HTMLButtonElement>('[data-testid="wb-rtab-progress"]')!.click();

      const leftList = root.querySelector<HTMLElement>('.wb-session-list')!;
      const centerStream = root.querySelector<HTMLElement>('.wb-stream')!;
      const rightBody = root.querySelector<HTMLElement>('[data-testid="wb-right-body"]')!;

      Object.defineProperty(centerStream, 'clientHeight', { configurable: true, get: () => 600 });
      Object.defineProperty(centerStream, 'scrollHeight', { configurable: true, get: () => 5000 });
      centerStream.scrollTop = 4400;
      centerStream.dispatchEvent(new Event('scroll'));
      centerStream.scrollTop = 1250;
      centerStream.dispatchEvent(new Event('scroll'));

      leftList.scrollTop = 340;
      rightBody.scrollTop = 920;

      // Push a state update that changes left sidebar (round/state), center stream (new round),
      // and right progress card (feedback) simultaneously
      const s2 = makeLongActiveRunState({ roundCount: 11, streamingText: 'round 11 executing' });
      s2.checkpoint!.round = 11;
      s2.checkpoint!.state = 'EXECUTE';
      app.updateState(s2);

      // All three scroll containers remain persistent DOM nodes with independent scrollTops
      expect(root.querySelector('.wb-session-list')).toBe(leftList);
      expect(root.querySelector('.wb-stream')).toBe(centerStream);
      expect(root.querySelector('[data-testid="wb-right-body"]')).toBe(rightBody);
      expect(leftList.scrollTop).toBe(340);
      expect(centerStream.scrollTop).toBe(1250);
      expect(rightBody.scrollTop).toBe(920);
    } finally {
      root.remove();
    }
  });
});
