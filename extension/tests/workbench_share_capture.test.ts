// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';
import { BridgeDashboardState } from '../src/runtime-messages';
import { TaskCheckpoint } from '../src/storage/indexeddb';
import {
  DEFAULT_IMAGE_SPLICE_URL,
  IMAGE_SPLICE_PROTOCOL,
  openLongScreenshotInImageSplice,
  resetReusableImageSpliceWindow,
  resolveImageSpliceUrl,
} from '../src/workbench/image-splice-bridge';
import {
  applyHorizontalEdgeDrag,
  applyVerticalEdgeDrag,
  computeShareContentBounds,
  computeShareRenderBudget,
  computeShareVisibleFrame,
  createInitialShareSelection,
  isShareSelectionModified,
  planShareRenderTiles,
  reconcileBoundaryWheelExpansion,
  reconcileScrollExpansion,
  resetShareSelection,
  SHARE_MAX_OUTPUT_HEIGHT_PX,
  SHARE_MAX_OUTPUT_PIXELS,
  SHARE_MIN_CROP_WIDTH_PX,
  ShareTurnRect,
  updateShareCaptureWidth,
} from '../src/workbench/share-capture-model';
import {
  buildExportCloneTree,
  clearWorkbenchCssCache,
  sanitizeXml10String,
} from '../src/workbench/share-renderer';
import { buildModelSwitchDividerElement } from '../src/workbench/model-switch-and-tooltip-ui';

function makeController(): WorkbenchController {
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
    renameSession: vi.fn(async () => ({ syncedNative: true })),
    deleteSession: vi.fn(async () => ({ syncedNative: false })),
    nativeSidebarAction: vi.fn(async () => ({ syncedNative: true })),
    enqueueSteering: vi.fn(async () => undefined),
    confirmSend: vi.fn(async () => undefined),
    decideApproval: vi.fn(async () => undefined),
    pause: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    requestCompaction: vi.fn(async () => ''),
    restoreLatestCheckpoint: vi.fn(async () => []),
  };
}

function makeThreeTurnCheckpoint(): TaskCheckpoint {
  const now = 1_765_968_240_000;
  return {
    sessionId: 'sess-share-1',
    projectName: 'gemini-coding-bridge',
    os: 'windows',
    platform: 'chatgpt',
    state: 'COMPLETED',
    round: 3,
    maxRounds: 20,
    requestId: 'req-share-1',
    mode: 'agent',
    approvalPolicy: 'full_access',
    autoSend: true,
    binding: {
      tabId: 7,
      conversationKey: 'chatgpt:c:6b23ae86',
      documentId: 'doc-share-1',
      workspaceId: 'ws-1',
    },
    pendingOutboundText: null,
    pendingNextRequestId: null,
    pendingNextRound: null,
    pendingApproval: null,
    activeJobId: null,
    operations: [],
    recentSummary: 'Foundry 权限分析',
    modifiedFiles: [],
    testStatus: 'not_run',
    pauseReason: null,
    aiQuestion: null,
    finalSummary: null,
    startedAtMs: now - 120_000,
    updatedAtMs: now,
    messages: [
      {
        id: 'u1',
        role: 'user',
        round: 1,
        timestampMs: now - 120_000,
        parts: [{ kind: 'text', text: '第一轮：Ontology 分支隔离什么？' }],
      },
      {
        id: 'a1',
        role: 'assistant',
        round: 1,
        timestampMs: now - 110_000,
        parts: [
          {
            kind: 'text',
            text: '第一轮回答：支持结构定义隔离。\n\n```ts\nconst branch = "main";\n```',
          },
          { kind: 'walkthrough', summary: '第一轮总结', testStatus: 'not_run', modifiedFiles: [], rounds: 1 },
        ],
      },
      {
        id: 'u2',
        role: 'user',
        round: 2,
        timestampMs: now - 60_000,
        parts: [{ kind: 'text', text: '第二轮：权限修改是否必须切回 main branch？' }],
      },
      {
        id: 'a2',
        role: 'assistant',
        round: 2,
        timestampMs: now - 50_000,
        parts: [
          {
            kind: 'text',
            text: '## Branch 隔离结构，不隔离权限？\n\n| 权限或配置 | 分支行为 |\n| --- | --- |\n| Ontology Schema | 支持分支隔离 |\n| Project ACL | 由资源权限体系管理 |',
          },
          { kind: 'walkthrough', summary: '第二轮总结', testStatus: 'not_run', modifiedFiles: [], rounds: 1 },
        ],
      },
      {
        id: 'u3',
        role: 'user',
        round: 3,
        timestampMs: now - 10_000,
        parts: [{ kind: 'text', text: '第三轮：给我一个结论。' }],
      },
      {
        id: 'a3',
        role: 'assistant',
        round: 3,
        timestampMs: now,
        parts: [
          { kind: 'text', text: '第三轮结论：不同权限类型有不同分支行为。' },
          { kind: 'walkthrough', summary: '第三轮总结', testStatus: 'not_run', modifiedFiles: [], rounds: 1 },
        ],
      },
    ],
    logs: [],
    subagents: [],
  };
}

function makeDashboardState(checkpoint: TaskCheckpoint | null): BridgeDashboardState {
  return {
    hostConnected: true,
    hostError: null,
    hostInfo: {
      hostName: 'gcb-host',
      hostVersion: '0.2.7',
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
        lastUsedAtMs: 1_765_968_240_000,
      },
    ],
    preferences: {
      mode: 'agent',
      approvalPolicy: 'full_access',
      autoSend: true,
      selectedWorkspaceId: 'ws-1',
      maxConcurrentWorkers: 4,
      preferredPlatform: 'chatgpt',
      agentAllowedCommands: [],
    },
    activeTabGemini: {
      tabId: 7,
      platform: 'chatgpt',
      conversationKey: 'chatgpt:c:6b23ae86',
      conversationTitle: 'Foundry 权限分析',
      documentId: 'doc-share-1',
      generating: false,
      hasDraft: false,
    },
    checkpoint,
    recentSessions: [],
    sidebarConversations: [],
  };
}

describe('Share Capture State Machine & Budget Model', () => {
  const turns: ShareTurnRect[] = [
    { index: 0, turnKey: 't0', top: 40, bottom: 520 },
    { index: 1, turnKey: 't1', top: 550, bottom: 1180 },
    { index: 2, turnKey: 't2', top: 1210, bottom: 1850 },
    { index: 3, turnKey: 't3', top: 1880, bottom: 2360 },
  ];

  it('defaults to the anchored single turn at full workbench width without false expansion', () => {
    const state = createInitialShareSelection(1, turns.length, 840);
    expect(state.startIndex).toBe(1);
    expect(state.endIndex).toBe(1);
    expect(state.cropLeftPx).toBe(0);
    expect(state.cropRightPx).toBe(840);
    expect(isShareSelectionModified(state)).toBe(false);

    // Zero scroll delta never expands even when adjacent turns peek in viewport
    const unchanged = reconcileScrollExpansion(state, turns, {
      prevScrollTop: 450,
      nextScrollTop: 450,
      viewportHeight: 900,
    });
    expect(unchanged.expandedDirection).toBeNull();
    expect(unchanged.state.startIndex).toBe(1);
    expect(unchanged.state.endIndex).toBe(1);
  });

  it('auto-expands upward on scroll up and downward on scroll down without losing earlier turns', () => {
    let state = createInitialShareSelection(1, turns.length, 840);

    // Scroll UP so turn 0 bottom (520) enters viewport (> scrollTop + 36)
    const upRes = reconcileScrollExpansion(state, turns, {
      prevScrollTop: 550,
      nextScrollTop: 460,
      viewportHeight: 600,
    });
    expect(upRes.expandedDirection).toBe('up');
    expect(upRes.addedCount).toBe(1);
    expect(upRes.state.startIndex).toBe(0);
    expect(upRes.state.endIndex).toBe(1);
    state = upRes.state;

    // Now scroll DOWN so turn 2 top (1210) enters viewport (< scrollTop + 600 - 36)
    const downRes = reconcileScrollExpansion(state, turns, {
      prevScrollTop: 460,
      nextScrollTop: 700,
      viewportHeight: 600,
    });
    expect(downRes.expandedDirection).toBe('down');
    expect(downRes.addedCount).toBe(1);
    // Turn 0 stays included!
    expect(downRes.state.startIndex).toBe(0);
    expect(downRes.state.endIndex).toBe(2);
    expect(isShareSelectionModified(downRes.state)).toBe(true);

    // Reset restores [1, 1] & full width
    const reset = resetShareSelection(downRes.state, turns.length, 840);
    expect(reset.startIndex).toBe(1);
    expect(reset.endIndex).toBe(1);
    expect(isShareSelectionModified(reset)).toBe(false);
  });

  it('supports boundary wheel expansion for short non-scrollable conversations', () => {
    const shortTurns: ShareTurnRect[] = [
      { index: 0, turnKey: 's0', top: 20, bottom: 140 },
      { index: 1, turnKey: 's1', top: 170, bottom: 290 },
      { index: 2, turnKey: 's2', top: 320, bottom: 440 },
    ];
    let state = createInitialShareSelection(1, shortTurns.length, 760);

    // Small wheel delta below threshold accumulates first
    const w1 = reconcileBoundaryWheelExpansion(state, shortTurns, {
      scrollTop: 0,
      viewportHeight: 700,
      scrollHeight: 460,
      wheelDeltaY: -25,
      accumulatedDeltaY: 0,
    });
    expect(w1.expandedDirection).toBeNull();
    expect(w1.nextAccumulatedDeltaY).toBe(-25);

    // Next upward wheel crosses threshold -> joins turn 0
    const w2 = reconcileBoundaryWheelExpansion(w1.state, shortTurns, {
      scrollTop: 0,
      viewportHeight: 700,
      scrollHeight: 460,
      wheelDeltaY: -25,
      accumulatedDeltaY: w1.nextAccumulatedDeltaY,
    });
    expect(w2.expandedDirection).toBe('up');
    expect(w2.state.startIndex).toBe(0);
    state = w2.state;

    // Downward wheel at bottom joins turn 2
    const w3 = reconcileBoundaryWheelExpansion(state, shortTurns, {
      scrollTop: 0,
      viewportHeight: 700,
      scrollHeight: 460,
      wheelDeltaY: 60,
      accumulatedDeltaY: 0,
    });
    expect(w3.expandedDirection).toBe('down');
    expect(w3.state.endIndex).toBe(2);
  });

  it('supports vertical edge drag to shrink back a turn and horizontal crop with min-width clamping', () => {
    let state = createInitialShareSelection(1, turns.length, 840);
    // Expand to [0, 2]
    state = { ...state, startIndex: 0, endIndex: 2 };

    // Drag top handle downward past turn 0's bottom (520) -> shrinks startIndex back to 1
    const shrunk = applyVerticalEdgeDrag(state, turns, 'top', 580, 2400);
    expect(shrunk.startIndex).toBe(1);
    expect(shrunk.endIndex).toBe(2);

    // Drag left/right handles respecting min width 240px
    const hLeft = applyHorizontalEdgeDrag(shrunk, 'left', 100);
    expect(hLeft.cropLeftPx).toBe(100);
    const hTooNarrow = applyHorizontalEdgeDrag(hLeft, 'right', 150);
    expect(hTooNarrow.cropRightPx).toBe(100 + SHARE_MIN_CROP_WIDTH_PX);

    // Full-width state tracks container resize automatically
    const full = createInitialShareSelection(1, turns.length, 840);
    const resized = updateShareCaptureWidth(full, 620);
    expect(resized.captureWidthPx).toBe(620);
    expect(resized.cropRightPx).toBe(620);

    // Visible frame projects hiddenAbovePx & hiddenBelowPx cleanly
    const bounds = computeShareContentBounds(state, turns, 2400);
    expect(bounds.heightPx).toBeGreaterThan(1500);
    const vis = computeShareVisibleFrame(state, turns, 600, 500, 2400);
    expect(vis.hiddenAbovePx).toBeGreaterThan(0);
    expect(vis.hiddenBelowPx).toBeGreaterThan(0);
    expect(vis.turnCount).toBe(3);
  });

  it('enforces Retina DPR and 16Mpx / 16000px ceilings with contiguous tile slicing', () => {
    // Normal single turn at 1x display upgrades to crisp 1.5x
    const normal1x = computeShareRenderBudget(840, 1200, 1);
    expect(normal1x.effectiveScale).toBe(1.5);
    expect(normal1x.downscaled).toBe(false);
    expect(normal1x.outWidth).toBe(1260);
    expect(normal1x.outHeight).toBe(1800);

    // Retina 2x display keeps crisp 2x
    const retina2x = computeShareRenderBudget(840, 2200, 2);
    expect(retina2x.effectiveScale).toBe(2);
    expect(retina2x.outWidth).toBe(1680);
    expect(retina2x.outHeight).toBe(4400);

    // Extreme mega-long conversation smoothly caps within 16Mpx and 16,000px height
    const mega = computeShareRenderBudget(900, 18_000, 2);
    expect(mega.downscaled).toBe(true);
    expect(mega.outHeight).toBeLessThanOrEqual(SHARE_MAX_OUTPUT_HEIGHT_PX);
    expect(mega.outWidth * mega.outHeight).toBeLessThanOrEqual(SHARE_MAX_OUTPUT_PIXELS);

    // Tiles cover exact output height seamlessly
    const tiles = planShareRenderTiles(6100, 12200, 2400);
    expect(tiles.length).toBe(3);
    expect(tiles[0]!.destTopPx).toBe(0);
    expect(tiles[0]!.destTopPx + tiles[0]!.destHeightPx).toBe(tiles[1]!.destTopPx);
    expect(tiles[1]!.destTopPx + tiles[1]!.destHeightPx).toBe(tiles[2]!.destTopPx);
    const last = tiles[tiles.length - 1]!;
    expect(last.destTopPx + last.destHeightPx).toBe(12200);
  });
});

describe('Share Export Clone Sanitization (Keep Single Bottom Meta Only)', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    clearWorkbenchCssCache();
  });

  it('strips interactive buttons everywhere and keeps ONLY the single bottom-most assistant meta footer', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = mountWorkbenchApp(root, makeController());
    ui.updateState(makeDashboardState(makeThreeTurnCheckpoint()));

    const streamEl = root.querySelector<HTMLElement>('[data-testid="wb-chat-stream"]')!;
    const turnEls = Array.from(streamEl.querySelectorAll<HTMLElement>('section.wb-turn'));
    expect(turnEls.length).toBe(3);

    const turnRects: ShareTurnRect[] = turnEls.map((el, i) => ({
      index: i,
      turnKey: el.dataset.turnKey || `t${i}`,
      top: 20 + i * 320,
      bottom: 300 + i * 320,
    }));

    const selection = {
      ...createInitialShareSelection(1, turnEls.length, 820),
      startIndex: 0,
      endIndex: 2,
    };

    const built = buildExportCloneTree({
      streamEl,
      turnElements: turnEls,
      turnRects,
      selection,
      doc: document,
    });

    expect(built.turnCount).toBe(3);
    expect(built.captureWidthPx).toBe(820);
    // All interactive copy/share buttons and user action strips are removed
    expect(built.rootEl.querySelectorAll('.wb-action-icon-btn').length).toBe(0);
    expect(built.rootEl.querySelectorAll('.md-copy-btn').length).toBe(0);
    expect(built.rootEl.querySelectorAll('.wb-msg-actions.user').length).toBe(0);

    // Strictly ONE bottom-most assistant timestamp/model metadata bar is preserved
    const keptBars = built.rootEl.querySelectorAll('.wb-msg-actions.assistant.wb-share-keep-meta');
    expect(keptBars.length).toBe(1);
    expect(built.rootEl.querySelectorAll('.wb-msg-actions.assistant').length).toBe(1);
    expect(keptBars[0]!.textContent).toContain('ChatGPT');

    // Kept bar belongs to the last selected turn (Turn 3)
    const clonedTurns = built.rootEl.querySelectorAll('section.wb-turn');
    expect(clonedTurns[0]!.querySelector('.wb-msg-actions.assistant')).toBeNull();
    expect(clonedTurns[1]!.querySelector('.wb-msg-actions.assistant')).toBeNull();
    expect(clonedTurns[2]!.querySelector('.wb-msg-actions.assistant.wb-share-keep-meta')).not.toBeNull();

    // User bubbles, tables, and code blocks remain intact
    expect(built.rootEl.querySelectorAll('.wb-user-bubble').length).toBe(3);
    expect(built.rootEl.querySelectorAll('table').length).toBeGreaterThan(0);
    expect(built.rootEl.querySelectorAll('pre').length).toBeGreaterThan(0);
  });

  it('strips XML 1.0 illegal NUL/control bytes (e.g. model-switch data-switch-sig \\u0000) while preserving valid emojis', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = mountWorkbenchApp(root, makeController());
    ui.updateState(makeDashboardState(makeThreeTurnCheckpoint()));

    const streamEl = root.querySelector<HTMLElement>('[data-testid="wb-chat-stream"]')!;
    const turnEls = Array.from(streamEl.querySelectorAll<HTMLElement>('section.wb-turn'));
    // Inject a real model-switch divider containing literal `\u0000` in `data-switch-sig`
    const divider = buildModelSwitchDividerElement('6.3 Astra Pro', '6.2 Sol Pro', document);
    expect(divider.dataset.switchSig).toContain('\u0000');
    turnEls[1]!.appendChild(divider);

    const turnRects: ShareTurnRect[] = turnEls.map((el, i) => ({
      index: i,
      turnKey: el.dataset.turnKey || `t${i}`,
      top: 20 + i * 320,
      bottom: 300 + i * 320,
    }));

    const built = buildExportCloneTree({
      streamEl,
      turnElements: turnEls,
      turnRects,
      selection: createInitialShareSelection(1, turnEls.length, 820),
      doc: document,
    });

    const serialized = sanitizeXml10String(new XMLSerializer().serializeToString(built.rootEl));
    expect(serialized).not.toContain('\u0000');
    expect(serialized).not.toContain('data-switch-sig');
    expect(serialized).toContain('6.3 Astra Pro');
    expect(serialized).toContain('6.2 Sol Pro');

    // Direct sanitizer check: strips NUL, C0 controls, numeric refs, lone surrogates; keeps emoji + tab/newline
    const dirty = `A\u0000B\u0008C\u001bD&#0;&#x0;&#8;E\uD800F\t\n🚀`;
    expect(sanitizeXml10String(dirty)).toBe('ABCDE\t\n🚀'.replace('DE', 'DEF'));
  });

  it('uses zero innerHTML across all new share-capture modules', () => {
    const files = [
      '../src/workbench/share-capture-model.ts',
      '../src/workbench/share-renderer.ts',
      '../src/workbench/image-splice-bridge.ts',
      '../src/workbench/share-capture-overlay.ts',
    ];
    for (const rel of files) {
      const src = readFileSync(resolve(__dirname, rel), 'utf8');
      expect(src).not.toMatch(/\.innerHTML\s*=/);
    }
  });
});

describe('ImageSplice Cross-App Handoff Bridge (image-splice-handoff/v1)', () => {
  beforeEach(() => {
    resetReusableImageSpliceWindow();
    window.localStorage.clear();
  });

  afterEach(() => {
    resetReusableImageSpliceWindow();
    vi.restoreAllMocks();
  });

  it('completes 2-way postMessage handshake, rejects untrusted origins, and reuses window with openInNewTab', async () => {
    const posted: Array<{ data: unknown; origin: string }> = [];
    const mockEditorWin = {
      closed: false,
      focus: vi.fn(),
      postMessage: vi.fn((data: unknown, origin: string) => {
        posted.push({ data, origin });
        const msg = data as Record<string, unknown>;
        if (msg.type === 'image_splice:import') {
          queueMicrotask(() => {
            window.dispatchEvent(
              new MessageEvent('message', {
                origin: 'https://winse.github.io',
                source: mockEditorWin as unknown as MessageEventSource,
                data: {
                  protocol: IMAGE_SPLICE_PROTOCOL,
                  type: 'image_splice:imported',
                  handoffId: msg.handoffId,
                  ok: true,
                  width: 1680,
                  height: 2400,
                },
              }),
            );
          });
        }
      }),
    } as unknown as Window;

    const openSpy = vi.spyOn(window, 'open').mockImplementation((url) => {
      const parsed = new URL(String(url));
      const handoffId = parsed.searchParams.get('handoff')!;
      // 1) Untrusted origin ping MUST be ignored
      queueMicrotask(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: 'https://evil.example',
            source: mockEditorWin as unknown as MessageEventSource,
            data: { protocol: IMAGE_SPLICE_PROTOCOL, type: 'image_splice:ready', handoffId },
          }),
        );
      });
      // 2) Legitimate origin ready ping triggers import
      setTimeout(() => {
        window.dispatchEvent(
          new MessageEvent('message', {
            origin: 'https://winse.github.io',
            source: mockEditorWin as unknown as MessageEventSource,
            data: { protocol: IMAGE_SPLICE_PROTOCOL, type: 'image_splice:ready', handoffId },
          }),
        );
      }, 15);
      return mockEditorWin;
    });

    const blob = new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], { type: 'image/png' });
    const copySpy = vi.fn(async () => ({ ok: true }));

    // First send opens a new tab and completes handshake
    const res1 = await openLongScreenshotInImageSplice({
      blob,
      width: 1680,
      height: 2400,
      title: 'ChatGPT · 2 轮对话',
      copyToClipboard: copySpy,
      handoffTimeoutMs: 1000,
    });
    expect(res1.status).toBe('imported');
    expect(res1.reusedWindow).toBe(false);
    expect(res1.copiedToClipboard).toBe(true);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(posted.length).toBe(1);
    expect(posted[0]!.origin).toBe('https://winse.github.io');
    expect((posted[0]!.data as Record<string, unknown>).openInNewTab).toBe(false);

    // Second send reuses open window with openInNewTab: true (no second window.open!)
    const res2 = await openLongScreenshotInImageSplice({
      blob,
      width: 1680,
      height: 3100,
      title: 'ChatGPT · 3 轮对话',
      copyToClipboard: copySpy,
      reuseTimeoutMs: 500,
    });
    expect(res2.status).toBe('imported');
    expect(res2.reusedWindow).toBe(true);
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(posted.length).toBe(2);
    expect((posted[1]!.data as Record<string, unknown>).openInNewTab).toBe(true);
    expect(mockEditorWin.focus).toHaveBeenCalledTimes(1);
  });

  it('falls back gracefully to clipboard + chrome tab when popup is blocked or remote times out', async () => {
    const blob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' });
    const fallbackTab = vi.fn();

    // Case 1: popup blocked
    vi.spyOn(window, 'open').mockReturnValueOnce(null);
    const blocked = await openLongScreenshotInImageSplice({
      blob,
      width: 800,
      height: 1200,
      title: 'Test',
      copyToClipboard: async () => ({ ok: true }),
      openFallbackTab: fallbackTab,
    });
    expect(blocked.status).toBe('popup_blocked_fallback');
    expect(blocked.copiedToClipboard).toBe(true);
    expect(fallbackTab).toHaveBeenCalledWith(DEFAULT_IMAGE_SPLICE_URL);

    // Case 2: remote page does not send ready (e.g. stale cache) -> clipboard fallback
    const silentWin = { closed: false, postMessage: vi.fn(), focus: vi.fn() } as unknown as Window;
    vi.spyOn(window, 'open').mockReturnValueOnce(silentWin);
    const timedOut = await openLongScreenshotInImageSplice({
      blob,
      width: 800,
      height: 1200,
      title: 'Test',
      copyToClipboard: async () => ({ ok: true }),
      handoffTimeoutMs: 220,
    });
    expect(timedOut.status).toBe('clipboard_fallback');
    expect(timedOut.copiedToClipboard).toBe(true);

    // URL validation accepts https & loopback http, rejects javascript:
    expect(resolveImageSpliceUrl('http://127.0.0.1:4173/')).toBe('http://127.0.0.1:4173/');
    expect(resolveImageSpliceUrl('javascript:alert(1)')).toBe(DEFAULT_IMAGE_SPLICE_URL);
  });
});

describe('Workbench Share Button & Overlay UI Wiring', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    window.localStorage.clear();
  });

  it('places Share button immediately to the right of Copy and opens/dismisses icon+tooltip overlay', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = mountWorkbenchApp(root, makeController());
    ui.updateState(makeDashboardState(makeThreeTurnCheckpoint()));

    const actionBars = Array.from(root.querySelectorAll<HTMLElement>('.wb-msg-actions.assistant'));
    expect(actionBars.length).toBe(3);

    // Verify exact order inside assistant actions: Copy -> Share -> Timestamp/Platform
    const lastBar = actionBars[2]!;
    const children = Array.from(lastBar.children) as HTMLElement[];
    expect(children[0]?.dataset.testid).toBe('wb-copy-reply-btn');
    expect(children[1]?.dataset.testid).toBe('wb-share-turn-btn');
    expect(children[1]?.textContent?.trim()).toBe('分享');
    expect(children[2]?.classList.contains('wb-msg-meta-time')).toBe(true);

    // Click Share -> overlay mounts, layout enters capturing mode, toolbar uses icon + tooltip
    children[1]!.click();
    const layout = root.querySelector<HTMLElement>('.wb-layout')!;
    expect(layout.classList.contains('is-share-capturing')).toBe(true);
    expect(root.querySelector('[data-testid="wb-share-overlay"]')).not.toBeNull();
    expect(root.querySelector('[data-testid="wb-share-dim-badge"]')?.textContent).toContain('已选 1 轮');

    const toolbarBtns = [
      'wb-share-reset-btn',
      'wb-share-download-btn',
      'wb-share-edit-btn',
      'wb-share-cancel-btn',
      'wb-share-confirm-btn',
    ];
    for (const id of toolbarBtns) {
      const btn = root.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
      expect(btn).not.toBeNull();
      expect(btn?.querySelector('svg')).not.toBeNull();
      expect((btn?.dataset.tooltip ?? '').length).toBeGreaterThan(2);
      expect((btn?.title ?? '').length).toBeGreaterThan(2);
    }

    // Escape closes overlay cleanly
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(layout.classList.contains('is-share-capturing')).toBe(false);
    expect(root.querySelector('[data-testid="wb-share-overlay"]')).toBeNull();
  });
});
