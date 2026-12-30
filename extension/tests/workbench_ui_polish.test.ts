// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';
import {
  performNativeSidebarAction,
  readActiveConversationTitle,
  readSidebarConversations,
} from '../src/adapter/common/sidebar-conversations';
import {
  INPAGE_WORKBENCH_HOST_ID,
  INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY,
  mountInPageWorkbenchHost,
} from '../src/inpage/workbench-host';
import { BridgeDashboardState } from '../src/runtime-messages';
import { BackgroundJobRecord, TaskCheckpoint } from '../src/storage/indexeddb';
import { DEFAULT_PREFERENCES, loadPreferences } from '../src/storage/preferences';
import {
  LocalProjectRecord,
  reconcileProjectsWithWorkspaces,
  resolveProjectFolders,
} from '../src/storage/projects';
import { mountWorkbenchMessageEditor } from '../src/workbench/message-editor-ui';
import {
  buildSidebarTreeModel,
  formatRelativeTimeCompact,
  resolveSessionDisplayTitle,
} from '../src/workbench/sidebar-model';
import {
  autoResizeTextarea,
  COMPOSER_TEXTAREA_MAX_HEIGHT_PX,
  COMPOSER_TEXTAREA_MIN_HEIGHT_PX,
} from '../src/workbench/textarea-autosize';
import { canContinueConversationThread } from '../src/workbench/timeline';
import { WORKBENCH_UI_STATE_STORAGE_KEY } from '../src/workbench/workbench-state';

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
    ...overrides,
  };
}

function makeState(overrides: Partial<BridgeDashboardState> = {}): BridgeDashboardState {
  return {
    hostConnected: true,
    hostError: null,
    hostInfo: {
      hostName: 'gcb-host',
      hostVersion: '0.1.0',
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
      {
        workspaceId: 'ws-2',
        name: 'joda_time',
        displayHint: 'E:\\winsegit\\joda_time',
        allowSendToGemini: true,
        lastUsedAtMs: 1_699_000_000_000,
      },
    ],
    preferences: {
      mode: 'agent',
      approvalPolicy: 'full_access',
      autoSend: true,
      selectedWorkspaceId: 'ws-1',
      maxConcurrentWorkers: 4,
      preferredPlatform: 'gemini',
      agentAllowedCommands: [],
    },
    activeTabGemini: {
      tabId: 10,
      platform: 'gemini',
      conversationKey: 'conv:1ad71896',
      conversationTitle: '工作台UI调整',
      documentId: 'doc-1',
      generating: false,
      hasDraft: false,
    },
    checkpoint: null,
    recentSessions: [],
    sidebarConversations: [],
    ...overrides,
  };
}

describe('Workbench UI Polish Upgrades (6 Requirements)', () => {
  const prevChrome = (globalThis as { chrome?: unknown }).chrome;

  beforeEach(() => {
    document.body.innerHTML = '';
    window.localStorage.clear();
    window.sessionStorage.clear();
    document.getElementById(INPAGE_WORKBENCH_HOST_ID)?.remove();
  });

  afterEach(() => {
    document.body.innerHTML = '';
    window.localStorage.clear();
    window.sessionStorage.clear();
    if (prevChrome === undefined) {
      delete (globalThis as { chrome?: unknown }).chrome;
    } else {
      (globalThis as { chrome?: unknown }).chrome = prevChrome;
    }
  });

  it('1. renders composer Ask/Edit/Agent selector as a compact dropdown pill with checkmarked menu and keyboard dismiss', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const controller = makeController();
    const ui = mountWorkbenchApp(root, controller);
    ui.updateState(makeState());

    const pill = root.querySelector<HTMLButtonElement>('[data-testid="wb-mode-picker-btn"]')!;
    expect(pill).not.toBeNull();
    expect(pill.dataset.mode).toBe('agent');
    expect(pill.getAttribute('aria-haspopup')).toBe('menu');
    expect(pill.getAttribute('aria-expanded')).toBe('false');
    expect(pill.textContent).toContain('Agent');
    expect(root.querySelector('.wb-composer .wb-mode-seg')).toBeNull();

    // Open menu
    pill.click();
    const menu = document.querySelector<HTMLElement>('[data-testid="wb-mode-picker-menu"]')!;
    expect(menu).not.toBeNull();
    expect(pill.getAttribute('aria-expanded')).toBe('true');

    const agentOpt = menu.querySelector<HTMLButtonElement>('[data-testid="wb-mode-opt-agent"]')!;
    const editOpt = menu.querySelector<HTMLButtonElement>('[data-testid="wb-mode-opt-edit"]')!;
    const askOpt = menu.querySelector<HTMLButtonElement>('[data-testid="wb-mode-opt-ask"]')!;
    expect(agentOpt.getAttribute('aria-checked')).toBe('true');
    expect(agentOpt.querySelector('.wb-mode-popover-check svg')).not.toBeNull();
    expect(editOpt.getAttribute('aria-checked')).toBe('false');
    expect(askOpt.getAttribute('aria-checked')).toBe('false');

    // Escape closes menu cleanly
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.querySelector('[data-testid="wb-mode-picker-menu"]')).toBeNull();

    // Reopen and pick Ask
    root.querySelector<HTMLButtonElement>('[data-testid="wb-mode-picker-btn"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-testid="wb-mode-opt-ask"]')!.click();
    expect(controller.updatePreferences).toHaveBeenCalledWith({ mode: 'ask' });
    expect(document.querySelector('[data-testid="wb-mode-picker-menu"]')).toBeNull();
    expect(
      root.querySelector<HTMLButtonElement>('[data-testid="wb-mode-picker-btn"]')?.dataset.mode,
    ).toBe('ask');

    root.remove();
  });

  it('2. renders right-pane concurrency limit range slider (1..16) and commits preference updates', () => {
    const css = readFileSync(
      resolve(__dirname, '../entrypoints/workbench/style.css'),
      'utf-8',
    );
    expect(css).toMatch(/\.wb-conc-slider\s*\{/);
    expect(css).toMatch(/\.wb-conc-ticks\s*\{/);

    const root = document.createElement('div');
    document.body.appendChild(root);
    const controller = makeController();
    const ui = mountWorkbenchApp(root, controller);
    ui.updateState(makeState());

    expect(root.querySelector('.wb-layout')?.classList.contains('hide-right')).toBe(true);
    root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-toggle-right"]')!.click();
    root.querySelector<HTMLButtonElement>('[data-testid="wb-rtab-fleet"]')!.click();
    const slider = root.querySelector<HTMLInputElement>('[data-testid="wb-concurrency-slider"]')!;
    const pos = root.querySelector<HTMLElement>('[data-testid="wb-concurrency-pos"]')!;
    expect(slider).not.toBeNull();
    expect(slider.type).toBe('range');
    expect(slider.min).toBe('1');
    expect(slider.max).toBe('16');
    expect(slider.value).toBe('4');
    expect(pos.textContent).toBe('当前 4 / 16');

    // Live preview during drag without prematurely spamming IPC
    slider.value = '12';
    slider.dispatchEvent(new Event('input', { bubbles: true }));
    expect(pos.textContent).toBe('当前 12 / 16');
    expect(controller.updatePreferences).not.toHaveBeenCalled();

    // Commit on change
    slider.dispatchEvent(new Event('change', { bubbles: true }));
    expect(controller.updatePreferences).toHaveBeenCalledWith({ maxConcurrentWorkers: 12 });

    // Quick scale tick click
    const tick16 = root.querySelector<HTMLButtonElement>('[data-testid="wb-concurrency-tick-16"]')!;
    tick16.click();
    expect(controller.updatePreferences).toHaveBeenCalledWith({ maxConcurrentWorkers: 16 });
    root.remove();
  });

  it('3a. remembers in-page workbench overlay mode (split/full/hidden) across mounts without worker tabs clobbering it', async () => {
    const storeMap = new Map<string, unknown>();
    (globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn(async (key: string) =>
            storeMap.has(key) ? { [key]: storeMap.get(key) } : {},
          ),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            for (const [k, v] of Object.entries(obj)) storeMap.set(k, v);
          }),
        },
      },
    };

    const url = () => 'chrome-extension://test/workbench.html?embedded=1&platform=gemini';
    const host1 = mountInPageWorkbenchHost({ platform: 'gemini', resolveIframeUrl: url });
    host1.setMode('split');
    expect(storeMap.get(INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY)).toMatchObject({
      mode: 'split',
      lastOpenMode: 'split',
    });
    host1.dispose();

    // Next page open automatically restores split mode!
    const host2 = mountInPageWorkbenchHost({ platform: 'gemini', resolveIframeUrl: url });
    await vi.waitFor(() => {
      expect(host2.getMode()).toBe('split');
    });

    // Background worker tab suppression MUST NOT overwrite saved split mode!
    host2.setLauncherSuppressed(true);
    expect(host2.getMode()).toBe('hidden');
    expect(storeMap.get(INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY)).toMatchObject({
      mode: 'split',
      lastOpenMode: 'split',
    });
    host2.dispose();

    // Explicit user collapse saves 'hidden', while 'open' reopens lastOpenMode ('split')
    const host3 = mountInPageWorkbenchHost({ platform: 'gemini', resolveIframeUrl: url });
    await vi.waitFor(() => {
      expect(host3.getMode()).toBe('split');
    });
    host3.setMode('hidden');
    expect(storeMap.get(INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY)).toMatchObject({
      mode: 'hidden',
      lastOpenMode: 'split',
    });
    host3.dispose();

    const host4 = mountInPageWorkbenchHost({ platform: 'gemini', resolveIframeUrl: url });
    await Promise.resolve();
    await Promise.resolve();
    expect(host4.getMode()).toBe('hidden');
    expect(host4.setMode('open')).toBe('split');
    host4.dispose();
  });

  it('3b. remembers left pane visibility and active right tab across remounts while keeping right inspector collapsed by default', () => {
    const prevWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 980 });
    try {
      const root1 = document.createElement('div');
      document.body.appendChild(root1);
      const ui1 = mountWorkbenchApp(root1, makeController(), { embedded: true });
      ui1.updateState(makeState({ inPageWorkbenchMode: 'split' }));

      // First-time narrow split starts collapsed; user expands both panes & picks fleet tab
      root1.querySelector<HTMLButtonElement>('[data-testid="wb-btn-toggle-left"]')!.click();
      root1.querySelector<HTMLButtonElement>('[data-testid="wb-btn-toggle-right"]')!.click();
      root1.querySelector<HTMLButtonElement>('[data-testid="wb-rtab-fleet"]')!.click();

      const savedRaw = window.localStorage.getItem(WORKBENCH_UI_STATE_STORAGE_KEY);
      expect(savedRaw).not.toBeNull();
      const saved = JSON.parse(savedRaw!);
      expect(saved.splitShowLeft).toBe(true);
      expect(saved.splitShowRight).toBeUndefined();
      expect(saved.showRight).toBeUndefined();
      expect(saved.rightTab).toBe('fleet');
      root1.remove();

      // Reopen embedded workbench in narrow split -> left pane & fleet tab restore, while right inspector starts collapsed
      const root2 = document.createElement('div');
      document.body.appendChild(root2);
      const ui2 = mountWorkbenchApp(root2, makeController(), { embedded: true });
      ui2.updateState(makeState({ inPageWorkbenchMode: 'split' }));

      const layout2 = root2.querySelector<HTMLElement>('.wb-layout')!;
      expect(layout2.classList.contains('hide-left')).toBe(false);
      expect(layout2.classList.contains('hide-right')).toBe(true);
      expect(
        root2.querySelector('[data-testid="wb-rtab-fleet"]')?.classList.contains('active'),
      ).toBe(true);
      root2.remove();
    } finally {
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: prevWidth,
      });
    }
  });

  it('4. auto-grows multiline textareas up to maxHeight and enables scrollbar only when content exceeds maxHeight', () => {
    const ta = document.createElement('textarea');
    document.body.appendChild(ta);

    let fakeScrollH = 88;
    Object.defineProperty(ta, 'scrollHeight', {
      configurable: true,
      get: () => fakeScrollH,
    });

    // Below maxHeight -> expands smoothly with NO scrollbar
    const r1 = autoResizeTextarea(ta, {
      minHeightPx: COMPOSER_TEXTAREA_MIN_HEIGHT_PX,
      maxHeightPx: COMPOSER_TEXTAREA_MAX_HEIGHT_PX,
    });
    expect(r1).toEqual({ heightPx: 88, scrollable: false });
    expect(ta.style.height).toBe('88px');
    expect(ta.style.overflowY).toBe('hidden');

    // Above maxHeight -> clamps at maxHeight and shows scrollbar
    fakeScrollH = 340;
    const r2 = autoResizeTextarea(ta, {
      minHeightPx: COMPOSER_TEXTAREA_MIN_HEIGHT_PX,
      maxHeightPx: COMPOSER_TEXTAREA_MAX_HEIGHT_PX,
    });
    expect(r2).toEqual({ heightPx: COMPOSER_TEXTAREA_MAX_HEIGHT_PX, scrollable: true });
    expect(ta.style.height).toBe(`${COMPOSER_TEXTAREA_MAX_HEIGHT_PX}px`);
    expect(ta.style.overflowY).toBe('auto');

    // Shrinking text back down collapses height and hides scrollbar again
    fakeScrollH = 26;
    const r3 = autoResizeTextarea(ta, {
      minHeightPx: COMPOSER_TEXTAREA_MIN_HEIGHT_PX,
      maxHeightPx: COMPOSER_TEXTAREA_MAX_HEIGHT_PX,
    });
    expect(r3).toEqual({ heightPx: COMPOSER_TEXTAREA_MIN_HEIGHT_PX, scrollable: false });
    expect(ta.style.overflowY).toBe('hidden');

    // Verify inline editor textarea also triggers autosize and hidden bubble CSS fix exists
    const root = document.createElement('div');
    root.innerHTML =
      '<div class="wb-msg wb-msg-user" data-msg-id="m1" data-raw-user-text="line1\nline2"><div class="wb-user-bubble"><div class="wb-user-bubble-content">line1\nline2</div></div><div class="wb-msg-actions user"></div></div>';
    document.body.appendChild(root);
    const editorHandle = mountWorkbenchMessageEditor(root, {
      rerunFromMessage: vi.fn(async () => undefined),
    });
    root.querySelector<HTMLButtonElement>('[data-testid="wb-user-msg-edit"]')!.click();
    const editTa = root.querySelector<HTMLTextAreaElement>(
      '[data-testid="wb-inline-edit-textarea"]',
    )!;
    expect(editTa.style.overflowY).toBe('hidden');
    expect(editTa.dataset.scrollable).toBe('false');
    editorHandle.dispose();

    const css = readFileSync(
      resolve(__dirname, '../entrypoints/workbench/ux-polish.css'),
      'utf-8',
    );
    expect(css).toContain('.wb-user-bubble[hidden]');
    expect(css).toContain('max-height: 200px;');
    expect(css).toContain('max-height: 240px;');
  });

  it('5. renders bottom-left Host connection status green when connected and red when disconnected', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = mountWorkbenchApp(root, makeController());

    ui.updateState(makeState({ hostConnected: true }));
    const conn = root.querySelector<HTMLElement>('[data-testid="wb-host-status"]')!;
    expect(conn.classList.contains('is-connected')).toBe(true);
    expect(conn.classList.contains('is-disconnected')).toBe(false);
    expect(conn.dataset.status).toBe('connected');
    expect(conn.textContent).toContain('Rust Host 已连接');

    ui.updateState(makeState({ hostConnected: false, hostError: 'pipe closed' }));
    const disc = root.querySelector<HTMLElement>('[data-testid="wb-host-status"]')!;
    expect(disc.classList.contains('is-disconnected')).toBe(true);
    expect(disc.classList.contains('is-connected')).toBe(false);
    expect(disc.dataset.status).toBe('disconnected');
    expect(disc.textContent).toContain('Host 未连接');
    expect(disc.title).toBe('pipe closed');

    const css = readFileSync(
      resolve(__dirname, '../entrypoints/workbench/ux-polish.css'),
      'utf-8',
    );
    expect(css).toContain('.wb-host-status.is-connected');
    expect(css).toContain('#22c55e');
    expect(css).toContain('.wb-host-status.is-disconnected');
    expect(css).toContain('#ef4444');
    root.remove();
  });

  it('5b. places setup and activity audit buttons inside the right control panel instead of the left footer', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const controller = makeController();
    const ui = mountWorkbenchApp(root, controller);
    ui.updateState(makeState({ hostConnected: true }));

    const leftFooter = root.querySelector('.wb-left-footer')!;
    expect(leftFooter.textContent).not.toContain('初始化配置');
    expect(leftFooter.textContent).not.toContain('活动审计');

    root.querySelector<HTMLButtonElement>('[data-testid="wb-rtab-progress"]')!.click();
    const toolsCard = root.querySelector<HTMLElement>('[data-testid="wb-system-tools-card"]')!;
    expect(toolsCard).toBeTruthy();

    const setupBtn = toolsCard.querySelector<HTMLButtonElement>('[data-testid="wb-btn-open-setup"]')!;
    expect(setupBtn.className).toContain('wb-btn-highlight');
    expect(setupBtn.textContent).toBe('完整设置页 ↗');
    setupBtn.click();
    toolsCard.querySelector<HTMLButtonElement>('[data-testid="wb-btn-open-activity"]')!.click();
    expect(controller.openSetupPage).toHaveBeenCalledTimes(1);
    expect(controller.openActivityPage).toHaveBeenCalledTimes(1);
    root.remove();
  });

  it('6a. resolves real conversation titles, formats relative time, groups by project, pins, and folds >6 items', () => {
    const now = 1_700_000_000_000;
    expect(formatRelativeTimeCompact(now - 20_000, now)).toBe('刚刚');
    expect(formatRelativeTimeCompact(now - 16 * 60_000, now)).toBe('16m');
    expect(formatRelativeTimeCompact(now - 3 * 3_600_000, now)).toBe('3h');
    expect(formatRelativeTimeCompact(now - 9 * 86_400_000, now)).toBe('9d');

    // Never uses transient status lines like "检测到会话切换" as display title
    expect(
      resolveSessionDisplayTitle({
        nativeTitle: '工作台UI调整',
        summary: '检测到会话切换 (conv:1ad71896)',
        projectName: 'gemini-coding-bridge',
        conversationKey: 'conv:1ad71896',
      }),
    ).toBe('工作台UI调整');

    const recentSessions = Array.from({ length: 8 }, (_, idx) => ({
      sessionId: `s-${idx}`,
      platform: 'gemini' as const,
      conversationKey: `conv:id${idx}`,
      workspaceId: 'ws-1',
      projectName: 'gemini-coding-bridge',
      title: `会话 ${idx + 1}`,
      round: idx + 1,
      state: 'COMPLETED' as const,
      summary: `摘要 ${idx + 1}`,
      updatedAtMs: now - (idx + 1) * 3_600_000,
    }));

    const tree = buildSidebarTreeModel({
      workspaces: makeState().workspaces,
      selectedWorkspaceId: 'ws-1',
      checkpoint: null,
      recentSessions,
      nativeConversations: [
        // Matches local session conv:id0 -> enriches real title & pin state
        {
          platform: 'gemini',
          conversationKey: 'conv:id0',
          title: '工作台UI调整',
          pinned: true,
        },
        // Matches local session conv:id1 -> enriches real title & unread dot
        {
          platform: 'gemini',
          conversationKey: 'conv:id1',
          title: 'Header Layout Optimization',
          unread: true,
        },
        // Unlinked everyday Gemini chats -> MUST NOT appear in Pinned or Projects
        {
          platform: 'gemini',
          conversationKey: 'conv:pin-native',
          title: '婴儿电子相册制作计划',
          pinned: true,
        },
        {
          platform: 'gemini',
          conversationKey: 'conv:other-native',
          title: 'Plan my dinners for this week',
          unread: true,
        },
      ],
      pinnedProjects: new Set(),
      collapsedProjects: new Set(),
      expandedMoreProjects: new Set(),
      pinnedOverrides: {},
      unreadOverrides: {},
      archivedSessions: new Set(),
      customTitles: {},
      showArchivedSessions: false,
      sortMode: 'recent',
      nowMs: now,
    });

    // Only matched local pinned session appears in Pinned; unlinked Gemini pinned chat is excluded
    expect(tree.pinnedItems.map((i) => i.title)).toEqual(['工作台UI调整']);
    expect(tree.pinnedItems[0]?.hasNativeEntry).toBe(true);
    expect(tree.projects[0]?.name).toBe('gemini-coding-bridge');
    // Remaining 7 local sessions (id1..id7) -> 6 visible + 1 hidden
    expect(tree.projects[0]?.visibleItems).toHaveLength(6);
    expect(tree.projects[0]?.hiddenCount).toBe(1);
    expect(tree.projects[0]?.visibleItems[0]?.title).toBe('Header Layout Optimization');
    expect(tree.projects[0]?.visibleItems[0]?.isUnread).toBe(true);
    expect(tree.totalSessionCount).toBe(8);
    const allTitles = [
      ...tree.pinnedItems.map((i) => i.title),
      ...tree.projects.flatMap((p) => p.items.map((i) => i.title)),
    ];
    expect(allTitles).not.toContain('婴儿电子相册制作计划');
    expect(allTitles).not.toContain('Plan my dinners for this week');
  });

  it('6b. supports inline rename, pin, unread, archive, Show More, and two-step delete in the redesigned left sidebar', async () => {
    const now = Date.now();
    const recentSessions = Array.from({ length: 7 }, (_, idx) => ({
      sessionId: `s-${idx}`,
      platform: 'gemini' as const,
      conversationKey: `conv:c${idx}`,
      route: `/app/c${idx}`,
      workspaceId: 'ws-1',
      projectName: 'gemini-coding-bridge',
      title: idx === 0 ? '工作台UI调整' : `历史任务 ${idx}`,
      round: 2,
      state: 'COMPLETED' as const,
      summary: '已完成',
      updatedAtMs: now - (idx + 1) * 600_000,
    }));

    const root = document.createElement('div');
    document.body.appendChild(root);
    const controller = makeController();
    const ui = mountWorkbenchApp(root, controller);
    ui.updateState(
      makeState({
        recentSessions,
        sidebarConversations: [
          {
            platform: 'gemini',
            conversationKey: 'conv:c0',
            route: '/app/c0',
            title: '工作台UI调整',
          },
          {
            platform: 'gemini',
            conversationKey: 'conv:unrelated-chat',
            route: '/app/unrelated-chat',
            title: '婴儿电子相册制作计划',
            pinned: true,
          },
        ],
      }),
    );

    // Unlinked Gemini conversations never appear in Workbench sidebar DOM
    expect(root.querySelector('.wb-session-list')?.textContent).not.toContain(
      '婴儿电子相册制作计划',
    );
    expect(root.querySelector('[data-testid="wb-sidebar-native-section"]')).toBeNull();

    // Show More reveals the 7th conversation
    const showMoreBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-show-more"]')!;
    expect(showMoreBtn.textContent).toContain('显示更多 1 项');
    showMoreBtn.click();
    expect(root.querySelectorAll('[data-testid="wb-recent-session-item"]').length).toBe(7);

    // Open `⋮` menu on first item -> Pin moves it into Pinned section
    const moreBtn = root.querySelector<HTMLButtonElement>(
      '[data-testid="wb-sidebar-item-more"][data-session-key="gemini::conv:c0"]',
    )!;
    moreBtn.click();
    const menu = document.querySelector('[data-testid="wb-sidebar-item-menu"]')!;
    expect(menu.textContent).toContain('重命名');
    expect(menu.textContent).toContain('置顶此会话');
    expect(menu.textContent).toContain('置顶整个项目');
    expect(menu.textContent).toContain('标为未读');
    expect(menu.textContent).toContain('分享会话');
    expect(menu.textContent).toContain('复制链接');
    expect(menu.textContent).toContain('在新页面打开');
    expect(menu.textContent).toContain('添加到 Notebook');
    expect(menu.textContent).toContain('归档');
    expect(menu.textContent).toContain('删除');

    document
      .querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-menu-open-new-tab"]')!
      .click();
    expect(controller.switchConversation).toHaveBeenCalledWith({
      platform: 'gemini',
      conversationKey: 'conv:c0',
      route: '/app/c0',
      openInNewTab: true,
    });

    moreBtn.click();
    document.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-menu-pin"]')!.click();
    expect(root.querySelector('[data-testid="wb-sidebar-pinned-section"]')?.textContent).toContain(
      '工作台UI调整',
    );
    expect(controller.nativeSidebarAction).toHaveBeenCalledWith(
      expect.objectContaining({ conversationKey: 'conv:c0', action: 'pin' }),
    );

    // Inline rename -> Enter commits and invokes renameSession
    root
      .querySelector<HTMLButtonElement>(
        '[data-testid="wb-sidebar-item-more"][data-session-key="gemini::conv:c0"]',
      )!
      .click();
    document.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-menu-rename"]')!.click();
    const renameInput = root.querySelector<HTMLInputElement>(
      '[data-testid="wb-sidebar-rename-input"]',
    )!;
    renameInput.value = '工作台交互升级';
    renameInput.dispatchEvent(new Event('input', { bubbles: true }));
    renameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(root.querySelector('[data-testid="wb-sidebar-pinned-section"]')?.textContent).toContain(
      '工作台交互升级',
    );
    expect(controller.renameSession).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationKey: 'conv:c0',
        newTitle: '工作台交互升级',
        syncNative: true,
      }),
    );

    // Mark unread adds blue indicator
    root
      .querySelector<HTMLButtonElement>(
        '[data-testid="wb-sidebar-item-more"][data-session-key="gemini::conv:c0"]',
      )!
      .click();
    document.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-menu-unread"]')!.click();
    expect(root.querySelector('.wb-sidebar-unread-dot')).not.toBeNull();

    // Two-step inline delete offers local-only & sync-native buttons
    root
      .querySelector<HTMLButtonElement>(
        '[data-testid="wb-sidebar-item-more"][data-session-key="gemini::conv:c0"]',
      )!
      .click();
    document.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-menu-delete"]')!.click();
    const confirmLocal = document.querySelector<HTMLButtonElement>(
      '[data-testid="wb-sidebar-confirm-delete-local"]',
    )!;
    expect(
      document.querySelector('[data-testid="wb-sidebar-confirm-delete-native"]'),
    ).not.toBeNull();
    confirmLocal.click();
    expect(controller.deleteSession).toHaveBeenCalledWith(
      expect.objectContaining({ conversationKey: 'conv:c0', deleteNative: false }),
    );

    root.remove();
  });

  it('6c. reads Gemini native sidebar titles/pins/unread and executes native rename/pin menu actions', async () => {
    document.body.innerHTML = `
      <bard-sidenav>
        <div class="conversation-items-container pinned">
          <a data-test-id="conversation" href="/app/aaa11122">
            <span class="conversation-title">Spark SQL 设计者解答用户疑问</span>
            <mat-icon fonticon="keep">keep</mat-icon>
          </a>
          <button data-test-id="actions-menu-button" aria-haspopup="menu">more_vert</button>
        </div>
        <div class="conversation-items-container selected">
          <a data-test-id="conversation" class="selected" href="/app/bbb33344">
            <span class="conversation-title">工作台UI调整</span>
          </a>
          <button id="menu-b" data-test-id="actions-menu-button" aria-haspopup="menu">more_vert</button>
        </div>
        <div class="conversation-items-container unread">
          <a data-test-id="conversation" href="/app/ccc55566">
            <span class="conversation-title">Header Layout Optimization</span>
          </a>
        </div>
      </bard-sidenav>
      <div class="cdk-overlay-container"></div>
    `;

    const list = readSidebarConversations(
      document,
      'gemini',
      'https://gemini.google.com/app/bbb33344',
    );
    expect(list).toHaveLength(3);
    expect(list[0]).toMatchObject({
      conversationKey: 'conv:aaa11122',
      title: 'Spark SQL 设计者解答用户疑问',
      pinned: true,
    });
    expect(list[1]).toMatchObject({
      conversationKey: 'conv:bbb33344',
      title: '工作台UI调整',
      selected: true,
    });
    expect(list[2]).toMatchObject({
      conversationKey: 'conv:ccc55566',
      title: 'Header Layout Optimization',
      unread: true,
    });
    expect(
      readActiveConversationTitle(document, 'gemini', 'https://gemini.google.com/app/bbb33344'),
    ).toBe('工作台UI调整');

    // Simulate clicking native Pin through menu overlay
    let pinClicked = false;
    document.getElementById('menu-b')!.addEventListener('click', () => {
      const overlay = document.querySelector('.cdk-overlay-container')!;
      overlay.innerHTML =
        '<div class="mat-mdc-menu-panel" role="menu"><button role="menuitem">Pin</button><button role="menuitem">Rename</button></div>';
      overlay.querySelector('button')!.addEventListener('click', () => {
        pinClicked = true;
      });
    });

    const res = await performNativeSidebarAction(
      document,
      'gemini',
      'https://gemini.google.com/app/bbb33344',
      { conversationKey: 'conv:bbb33344', action: 'pin' },
    );
    expect(res.syncedNative).toBe(true);
    expect(pinClicked).toBe(true);
  });

  it('7. shows full composer intro placeholder only once globally, then switches to Ask Gemini', async () => {
    const storageBag: Record<string, unknown> = {};
    (globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn(async (key: string) =>
            key in storageBag ? { [key]: storageBag[key] } : {},
          ),
          set: vi.fn(async (items: Record<string, unknown>) => {
            Object.assign(storageBag, items);
          }),
        },
      },
    };

    const root1 = document.createElement('div');
    document.body.appendChild(root1);
    const controller = makeController();
    const app1 = mountWorkbenchApp(root1, controller);
    app1.updateState(makeState());

    const textarea1 = root1.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!;
    expect(textarea1.placeholder).toContain('描述编程任务（当前通道：Gemini');

    textarea1.value = '帮我排查构建问题';
    textarea1.dispatchEvent(new Event('input', { bubbles: true }));
    root1.querySelector<HTMLButtonElement>('[data-testid="wb-composer-submit"]')!.click();
    await vi.waitFor(() => {
      expect(controller.startTask).toHaveBeenCalledWith('帮我排查构建问题');
    });

    expect(textarea1.placeholder).toBe('Ask Gemini');
    expect(JSON.parse(window.localStorage.getItem(WORKBENCH_UI_STATE_STORAGE_KEY)!)).toMatchObject({
      composerIntroPlaceholderUsed: true,
    });
    expect(storageBag[WORKBENCH_UI_STATE_STORAGE_KEY]).toMatchObject({
      composerIntroPlaceholderUsed: true,
    });

    // Re-mount in a fresh session/origin where only chrome.storage.local has the global flag
    root1.remove();
    window.localStorage.clear();
    const root2 = document.createElement('div');
    document.body.appendChild(root2);
    const app2 = mountWorkbenchApp(root2, makeController());
    app2.updateState(makeState());

    await vi.waitFor(() => {
      const textarea2 = root2.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!;
      expect(textarea2.placeholder).toBe('Ask Gemini');
    });
    root2.remove();
  });

  it('8. renders floating rich tooltip card with title, folder, and updated time on sidebar session hover', () => {
    const now = new Date(2026, 11, 8, 23, 30, 0).getTime();
    const updatedAt = new Date(2026, 11, 8, 22, 48, 0).getTime();
    vi.useFakeTimers();
    vi.setSystemTime(now);
    try {
      const root = document.createElement('div');
      document.body.appendChild(root);
      const ui = mountWorkbenchApp(root, makeController());
      ui.updateState(
        makeState({
          recentSessions: [
            {
              sessionId: 's-foundry',
              platform: 'gemini',
              conversationKey: 'conv:foundry-plan',
              route: '/app/foundry-plan',
              workspaceId: 'ws-1',
              projectName: 'foundry',
              title: 'Palantir Foundry Demo Implementation Plan',
              round: 3,
              state: 'COMPLETED',
              summary: '已完成',
              updatedAtMs: updatedAt,
            },
          ],
        }),
      );

      const row = root.querySelector<HTMLElement>('.wb-sidebar-item[data-session-key="gemini::conv:foundry-plan"]')!;
      const mainBtn = row.querySelector<HTMLButtonElement>('.wb-sidebar-item-btn')!;
      expect(mainBtn.title).toBe('');

      mainBtn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      const tip = document.querySelector<HTMLElement>('[data-testid="wb-sidebar-session-tooltip"]')!;
      expect(tip).not.toBeNull();
      expect(tip.style.display).toBe('block');
      expect(tip.querySelector('.wb-sidebar-session-tip-title')?.textContent).toBe(
        'Palantir Foundry Demo Implementation Plan',
      );
      const rows = Array.from(tip.querySelectorAll('.wb-sidebar-session-tip-row')).map((n) =>
        n.textContent?.trim(),
      );
      expect(rows).toEqual(['foundry', 'Updated 22:48']);

      // Hovering row action buttons hides the session tooltip so native button titles don't collide
      const archiveBtn = row.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-item-archive"]')!;
      archiveBtn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      expect(tip.style.display).toBe('none');

      // Hovering back shows it, and leaving the row hides it
      mainBtn.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      expect(tip.style.display).toBe('block');
      mainBtn.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
      expect(tip.style.display).toBe('none');

      root.remove();
    } finally {
      vi.useRealTimers();
    }
  });

  it('9. keeps stopped task locked to its bound project when clicking another folder in sidebar', async () => {
    const stoppedCp: TaskCheckpoint = {
      sessionId: 's-blueprint',
      projectName: 'gemini-coding-bridge',
      title: 'Blueprint图标替换',
      os: 'windows',
      platform: 'gemini',
      binding: {
        tabId: 10,
        documentId: 'doc-1',
        conversationKey: 'conv:3dae8070',
        route: '/app/3dae8070',
        workspaceId: 'ws-1',
      },
      mode: 'agent',
      autoSend: true,
      state: 'PAUSED',
      pauseReason: '任务已停止，子代理、本地子进程与临时授权已回收',
      round: 5,
      maxRounds: 24,
      requestId: 'r5',
      pendingApproval: null,
      approvalQueueCount: 0,
      pendingOutboundText: null,
      pendingNextRequestId: null,
      pendingNextRound: null,
      activeJobId: null,
      operations: [],
      recentSummary: '',
      aiQuestion: null,
      finalSummary: null,
      messages: [
        {
          id: 'u1',
          role: 'user',
          round: 1,
          timestampMs: 1_700_000_000_000,
          parts: [{ kind: 'text', text: '替换 Blueprint 图标' }],
        },
      ],
      logs: [],
      modifiedFiles: [],
      testStatus: 'not_run',
      updatedAtMs: 1_700_000_100_000,
    };

    const activeTab = {
      tabId: 10,
      platform: 'gemini' as const,
      conversationKey: 'conv:3dae8070',
      conversationTitle: 'Blueprint图标替换',
      documentId: 'doc-1',
      generating: false,
      hasDraft: false,
    };

    // Pure continuation guard stays true even if selectedWorkspaceId differs from cp.binding.workspaceId
    expect(
      canContinueConversationThread({
        checkpoint: stoppedCp,
        isActiveRun: false,
        hasContinueHandler: true,
        selectedWorkspaceId: 'ws-open-foundry',
        activeTab,
      }),
    ).toBe(true);

    const root = document.createElement('div');
    document.body.appendChild(root);
    const controller = makeController();
    const ui = mountWorkbenchApp(root, controller);

    const workspaces = [
      {
        workspaceId: 'ws-1',
        name: 'gemini-coding-bridge',
        displayHint: '.../winsegit/gemini-coding-bridge',
        allowSendToGemini: true,
        lastUsedAtMs: 1_700_000_100_000,
      },
      {
        workspaceId: 'ws-open-foundry',
        name: 'open-foundry',
        displayHint: '.../winsegit/open-foundry',
        allowSendToGemini: true,
        lastUsedAtMs: 1_700_000_050_000,
      },
    ];

    ui.updateState(
      makeState({
        workspaces,
        preferences: {
          ...makeState().preferences,
          selectedWorkspaceId: 'ws-1',
        },
        activeTabGemini: activeTab,
        checkpoint: stoppedCp,
      }),
    );

    // Clicking another project folder while a stopped task is loaded only toggles collapse/expand
    const openFoundryBtn = root.querySelector<HTMLButtonElement>(
      '[data-testid="wb-sidebar-project"][data-project-key="open-foundry"] .wb-sidebar-project-btn',
    )!;
    expect(openFoundryBtn.getAttribute('aria-expanded')).toBe('true');
    openFoundryBtn.click();
    expect(controller.selectWorkspace).not.toHaveBeenCalled();
    expect(
      root
        .querySelector<HTMLButtonElement>(
          '[data-testid="wb-sidebar-project"][data-project-key="open-foundry"] .wb-sidebar-project-btn',
        )
        ?.getAttribute('aria-expanded'),
    ).toBe('false');

    // Submitting "继续" continues the existing thread (even if selectedWorkspaceId was externally changed)
    ui.updateState(
      makeState({
        workspaces,
        preferences: {
          ...makeState().preferences,
          selectedWorkspaceId: 'ws-open-foundry',
        },
        activeTabGemini: activeTab,
        checkpoint: stoppedCp,
      }),
    );
    const submitBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-submit"]')!;
    expect(submitBtn.hidden).toBe(true);
    expect(submitBtn.getAttribute('aria-label')).toBe('继续对话');
    const textarea = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!;
    textarea.value = '继续';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    expect(submitBtn.hidden).toBe(false);
    submitBtn.click();
    await vi.waitFor(() => {
      expect(controller.continueTask).toHaveBeenCalledWith('继续');
    });
    expect(controller.startTask).not.toHaveBeenCalled();

    // Clicking '+' on open-foundry explicitly passes workspaceId to resetSession without mutating first
    const openFoundryNewBtn = root.querySelector<HTMLButtonElement>(
      '[data-testid="wb-sidebar-project"][data-project-key="open-foundry"] [data-testid="wb-sidebar-project-new"], [data-testid="wb-sidebar-project"][data-project-key="open-foundry"] [data-testid="wb-btn-new-session"]',
    )!;
    openFoundryNewBtn.click();
    await vi.waitFor(() => {
      expect(controller.resetSession).toHaveBeenCalledWith({ workspaceId: 'ws-open-foundry' });
    });
    expect(controller.selectWorkspace).not.toHaveBeenCalled();

    // On a blank new chat (checkpoint === null), clicking another authorized folder selects that workspace
    ui.updateState(
      makeState({
        workspaces,
        preferences: {
          ...makeState().preferences,
          selectedWorkspaceId: 'ws-1',
        },
        activeTabGemini: {
          tabId: 10,
          platform: 'gemini',
          conversationKey: 'conv:new',
          documentId: 'doc-new',
          generating: false,
          hasDraft: false,
        },
        checkpoint: null,
      }),
    );
    root
      .querySelector<HTMLButtonElement>(
        '[data-testid="wb-sidebar-project"][data-project-key="open-foundry"] .wb-sidebar-project-btn',
      )!
      .click();
    expect(controller.selectWorkspace).toHaveBeenCalledWith('ws-open-foundry');
    root.remove();
  });

  it('10. supports two-step sidebar project folder deletion for empty, populated, and unauthorized groups', async () => {
    const deleteProjectSpy = vi.fn(
      async (params: {
        projectKey: string;
        workspaceId?: string | null;
        removeLocalSessions?: boolean;
      }) => {
        if (params.projectKey === 'open-foundry' && params.removeLocalSessions !== false) {
          return {
            revokedWorkspace: true,
            deletedSessionKeys: ['gemini::conv:of-1', 'gemini::conv:of-arch'],
            deletedCheckpointCount: 2,
          };
        }
        return {
          revokedWorkspace: Boolean(params.workspaceId),
          deletedSessionKeys: [],
          deletedCheckpointCount: 0,
        };
      },
    );

    const workspaces = [
      {
        workspaceId: 'ws-1',
        name: 'gemini-coding-bridge',
        displayHint: '.../gemini-coding-bridge',
        allowSendToGemini: true,
        lastUsedAtMs: 3_000,
      },
      {
        workspaceId: 'ws-of',
        name: 'open-foundry',
        displayHint: '.../open-foundry',
        allowSendToGemini: true,
        lastUsedAtMs: 2_000,
      },
      {
        workspaceId: 'ws-av',
        name: 'AgentVault',
        displayHint: '.../AgentVault',
        allowSendToGemini: true,
        lastUsedAtMs: 1_000,
      },
    ];

    const recentSessions = [
      {
        sessionId: 's-of-1',
        platform: 'gemini' as const,
        conversationKey: 'conv:of-1',
        workspaceId: 'ws-of',
        projectName: 'open-foundry',
        title: 'Foundry 会话',
        round: 2,
        state: 'COMPLETED' as const,
        summary: '完成',
        updatedAtMs: 2_500,
      },
      {
        sessionId: 's-of-arch',
        platform: 'gemini' as const,
        conversationKey: 'conv:of-arch',
        workspaceId: 'ws-of',
        projectName: 'open-foundry',
        title: '归档会话',
        round: 1,
        state: 'COMPLETED' as const,
        summary: '归档',
        updatedAtMs: 2_400,
      },
      // Unauthorized ghost folder whose legacy checkpoint carries ws-1 but distinct projectName
      {
        sessionId: 's-ghost',
        platform: 'gemini' as const,
        conversationKey: 'conv:ghost-1',
        workspaceId: 'ws-1',
        projectName: 'legacy-repo',
        title: '历史仓库会话',
        round: 1,
        state: 'COMPLETED' as const,
        summary: '完成',
        updatedAtMs: 1_500,
      },
    ];

    // Verify localSessionCount includes archived & pinned sessions
    const tree = buildSidebarTreeModel({
      workspaces,
      selectedWorkspaceId: 'ws-1',
      checkpoint: null,
      recentSessions,
      nativeConversations: [],
      pinnedProjects: new Set(),
      collapsedProjects: new Set(),
      expandedMoreProjects: new Set(),
      pinnedOverrides: { 'gemini::conv:of-1': true },
      unreadOverrides: {},
      archivedSessions: new Set(['gemini::conv:of-arch']),
      customTitles: {},
      showArchivedSessions: false,
      sortMode: 'recent',
    });
    const ofGroup = tree.projects.find((p) => p.projectKey === 'open-foundry')!;
    expect(ofGroup.items).toHaveLength(0); // one is pinned, one is archived
    expect(ofGroup.localSessionCount).toBe(2);

    // Seed local UI state to verify cleanup on successful delete (and preservation on rejection)
    window.localStorage.setItem(
      WORKBENCH_UI_STATE_STORAGE_KEY,
      JSON.stringify({
        pinnedProjects: ['open-foundry', 'agentvault'],
        archivedSessions: ['gemini::conv:of-arch'],
        customTitles: { 'gemini::conv:of-1': '自定义标题' },
      }),
    );

    const root = document.createElement('div');
    document.body.appendChild(root);
    const controller = makeController({ deleteProject: deleteProjectSpy });
    const ui = mountWorkbenchApp(root, controller);
    ui.updateState(makeState({ workspaces, recentSessions }));

    // A. Empty authorized folder (AgentVault): shows single confirm delete (no revoke-only button)
    root
      .querySelector<HTMLButtonElement>(
        '[data-testid="wb-sidebar-project-more"][data-project-key="agentvault"]',
      )!
      .click();
    const delAv = document.querySelector<HTMLButtonElement>(
      '[data-testid="wb-sidebar-project-menu-delete"]',
    )!;
    expect(delAv.textContent).toContain('移除项目');
    delAv.click();
    expect(
      document.querySelector('[data-testid="wb-sidebar-project-confirm-revoke-only"]'),
    ).toBeNull();
    document
      .querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-project-confirm-delete-all"]')!
      .click();
    await vi.waitFor(() => {
      expect(deleteProjectSpy).toHaveBeenCalledWith({
        projectKey: 'agentvault',
        workspaceId: 'ws-av',
        removeLocalSessions: true,
      });
    });

    // B. Populated authorized folder (open-foundry): offers both "删除并清记录" and "仅撤销授权"
    root
      .querySelector<HTMLButtonElement>(
        '[data-testid="wb-sidebar-project-more"][data-project-key="open-foundry"]',
      )!
      .click();
    document
      .querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-project-menu-delete"]')!
      .click();
    const revokeOnlyBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="wb-sidebar-project-confirm-revoke-only"]',
    )!;
    expect(revokeOnlyBtn).not.toBeNull();
    revokeOnlyBtn.click();
    await vi.waitFor(() => {
      expect(deleteProjectSpy).toHaveBeenCalledWith({
        projectKey: 'open-foundry',
        workspaceId: 'ws-of',
        removeLocalSessions: false,
      });
    });

    // Rejecting delete preserves pinnedProjects & customTitles
    deleteProjectSpy.mockRejectedValueOnce(new Error('该项目文件夹下有任务正在运行，请先停止后再删除'));
    root
      .querySelector<HTMLButtonElement>(
        '[data-testid="wb-sidebar-project-more"][data-project-key="open-foundry"]',
      )!
      .click();
    document
      .querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-project-menu-delete"]')!
      .click();
    document
      .querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-project-confirm-delete-all"]')!
      .click();
    await Promise.resolve();
    await Promise.resolve();
    const afterFail = JSON.parse(window.localStorage.getItem(WORKBENCH_UI_STATE_STORAGE_KEY)!);
    expect(afterFail.pinnedProjects).toContain('open-foundry');
    expect(afterFail.customTitles?.['gemini::conv:of-1']).toBe('自定义标题');

    // Successful delete with removeLocalSessions=true cleans persisted UI overrides
    root
      .querySelector<HTMLButtonElement>(
        '[data-testid="wb-sidebar-project-more"][data-project-key="open-foundry"]',
      )!
      .click();
    document
      .querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-project-menu-delete"]')!
      .click();
    document
      .querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-project-confirm-delete-all"]')!
      .click();
    await vi.waitFor(() => {
      const saved = JSON.parse(window.localStorage.getItem(WORKBENCH_UI_STATE_STORAGE_KEY)!);
      expect(saved.pinnedProjects ?? []).not.toContain('open-foundry');
      expect(saved.archivedSessions ?? []).not.toContain('gemini::conv:of-arch');
      expect(saved.customTitles?.['gemini::conv:of-1']).toBeUndefined();
    });

    // C. Unauthorized ghost folder (legacy-repo): passes workspaceId: null so ws-1 is never revoked
    root
      .querySelector<HTMLButtonElement>(
        '[data-testid="wb-sidebar-project-more"][data-project-key="legacy-repo"]',
      )!
      .click();
    const delGhost = document.querySelector<HTMLButtonElement>(
      '[data-testid="wb-sidebar-project-menu-delete"]',
    )!;
    expect(delGhost.textContent).toContain('移除本地记录');
    delGhost.click();
    document
      .querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-project-confirm-delete-all"]')!
      .click();
    await vi.waitFor(() => {
      expect(deleteProjectSpy).toHaveBeenCalledWith({
        projectKey: 'legacy-repo',
        workspaceId: null,
        removeLocalSessions: true,
      });
    });

    root.remove();
  });

  it('11. keeps project folder order stable on selection/activity and supports two-level organize & chat-sort flyouts, sections, and archive-all', async () => {
    const workspaces = [
      {
        workspaceId: 'ws-1',
        name: 'gemini-coding-bridge',
        displayHint: '.../gemini-coding-bridge',
        allowSendToGemini: true,
        lastUsedAtMs: 1_000,
      },
      {
        workspaceId: 'ws-2',
        name: 'open-foundry',
        displayHint: '.../open-foundry',
        allowSendToGemini: true,
        lastUsedAtMs: 2_000,
      },
      {
        workspaceId: 'ws-3',
        name: 'AgentVault',
        displayHint: '.../AgentVault',
        allowSendToGemini: true,
        lastUsedAtMs: 9_999,
      },
    ];

    const recentSessions = [
      {
        sessionId: 's-gcb',
        platform: 'gemini' as const,
        conversationKey: 'conv:gcb-1',
        workspaceId: 'ws-1',
        projectName: 'gemini-coding-bridge',
        title: 'GCB 老会话',
        round: 1,
        state: 'COMPLETED' as const,
        summary: '完成',
        updatedAtMs: 100,
      },
      {
        sessionId: 's-av-old',
        platform: 'gemini' as const,
        conversationKey: 'conv:av-old',
        workspaceId: 'ws-3',
        projectName: 'AgentVault',
        title: 'AV 较早会话',
        round: 1,
        state: 'COMPLETED' as const,
        summary: '完成',
        updatedAtMs: 200,
      },
      {
        sessionId: 's-av-new',
        platform: 'aistudio' as const,
        conversationKey: 'aistudio:prompt:av-new',
        workspaceId: 'ws-3',
        projectName: 'AgentVault',
        title: 'AV 最新会话',
        round: 2,
        state: 'COMPLETED' as const,
        summary: '完成',
        updatedAtMs: 99_999,
      },
    ];

    // Selecting ws-3 (which also has the newest session) MUST NOT jump AgentVault above gemini-coding-bridge!
    const treeSelected3 = buildSidebarTreeModel({
      workspaces,
      selectedWorkspaceId: 'ws-3',
      checkpoint: null,
      recentSessions,
      nativeConversations: [],
      pinnedProjects: new Set(),
      collapsedProjects: new Set(),
      expandedMoreProjects: new Set(),
      pinnedOverrides: {},
      unreadOverrides: {},
      archivedSessions: new Set(),
      customTitles: {},
      showArchivedSessions: false,
      sortMode: 'recent',
    });
    expect(treeSelected3.projects.map((p) => p.name)).toEqual([
      'gemini-coding-bridge',
      'open-foundry',
      'AgentVault',
    ]);
    // Inside AgentVault, chats STILL sort by last updated descending!
    expect(treeSelected3.projects[2]!.items.map((i) => i.title)).toEqual([
      'AV 最新会话',
      'AV 较早会话',
    ]);

    // Explicit pin & manual projectOrder are respected stably
    const treeOrdered = buildSidebarTreeModel({
      workspaces,
      selectedWorkspaceId: 'ws-1',
      checkpoint: null,
      recentSessions,
      nativeConversations: [],
      pinnedProjects: new Set(['open-foundry']),
      collapsedProjects: new Set(),
      expandedMoreProjects: new Set(),
      pinnedOverrides: {},
      unreadOverrides: {},
      archivedSessions: new Set(),
      customTitles: {},
      showArchivedSessions: false,
      sortMode: 'manual',
      projectOrder: ['agentvault', 'gemini-coding-bridge', 'open-foundry'],
      sessionOrder: ['gemini::conv:av-old', 'aistudio::aistudio:prompt:av-new'],
    });
    expect(treeOrdered.projects.map((p) => p.name)).toEqual([
      'open-foundry',
      'AgentVault',
      'gemini-coding-bridge',
    ]);
    expect(treeOrdered.projects[1]!.items.map((i) => i.title)).toEqual([
      'AV 较早会话',
      'AV 最新会话',
    ]);

    // Mount UI and exercise two-level sliders flyout menu (Organize sidebar > & Sort chats by >)
    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = mountWorkbenchApp(root, makeController());
    ui.updateState(
      makeState({
        workspaces,
        preferences: { ...makeState().preferences, selectedWorkspaceId: 'ws-3' },
        recentSessions,
      }),
    );

    // Organize -> By connection
    root.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-filter-btn"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-menu-organize"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-org-connection"]')!.click();
    const connNodes = Array.from(root.querySelectorAll('[data-testid="wb-sidebar-connection"]'));
    expect(connNodes.map((n) => n.getAttribute('data-project-key'))).toEqual([
      'conn:gemini',
      'conn:aistudio',
    ]);

    // Organize -> In one list
    root.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-filter-btn"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-menu-organize"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-org-list"]')!.click();
    expect(root.querySelector('[data-testid="wb-sidebar-flat-list"]')).not.toBeNull();
    expect(root.querySelectorAll('[data-testid="wb-recent-session-item"]').length).toBe(3);

    // Sort chats by -> Manual order makes session rows draggable
    root.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-filter-btn"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-menu-sort"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-sort-manual"]')!.click();
    expect(
      root.querySelector<HTMLElement>('.wb-sidebar-item')?.draggable,
    ).toBe(true);

    // Switch back to By project -> test Section > and Archive chats (shortcut 'A')
    root.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-filter-btn"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-menu-organize"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-org-project"]')!.click();

    root
      .querySelector<HTMLButtonElement>(
        '[data-testid="wb-sidebar-project-more"][data-project-key="agentvault"]',
      )!
      .click();
    document
      .querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-project-menu-section"]')!
      .click();
    const secInput = document.querySelector<HTMLInputElement>(
      '[data-testid="wb-sidebar-section-input"]',
    )!;
    secInput.value = '核心仓库';
    document.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-section-add-btn"]')!.click();
    expect(root.querySelector('[data-testid="wb-sidebar-custom-section"]')?.textContent).toBe(
      '核心仓库',
    );

    // Open AgentVault menu and press 'a' shortcut to archive its chats
    root
      .querySelector<HTMLButtonElement>(
        '[data-testid="wb-sidebar-project-more"][data-project-key="agentvault"]',
      )!
      .click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    expect(
      root.querySelectorAll(
        '[data-testid="wb-sidebar-project"][data-project-key="agentvault"] [data-testid="wb-recent-session-item"]',
      ).length,
    ).toBe(0);

    root.remove();
  });

  it('12. upgrades folders into multi-folder projects via Create/Edit modals and reconciles workspaces cleanly', async () => {
    const workspaces = [
      {
        workspaceId: 'ws-fc',
        name: 'foundry-client',
        displayHint: '.../code/foundry-client',
        allowSendToGemini: true,
        lastUsedAtMs: 1_000,
      },
      {
        workspaceId: 'ws-of',
        name: 'open-foundry',
        displayHint: '.../code/open-foundry',
        allowSendToGemini: true,
        lastUsedAtMs: 2_000,
      },
      {
        workspaceId: 'ws-py',
        name: 'foundry-python-client',
        displayHint: '.../code/foundry-python-client',
        allowSendToGemini: true,
        lastUsedAtMs: 3_000,
      },
    ];

    // Reconcile retires auto 1:1 wrappers once claimed by a multi-folder project
    const multiProj: LocalProjectRecord = {
      projectId: 'proj-foundry',
      name: 'foundry',
      primaryWorkspaceId: 'ws-fc',
      folderWorkspaceIds: ['ws-fc', 'ws-of'],
      createdAtMs: 100,
      updatedAtMs: 200,
    };
    const rec = reconcileProjectsWithWorkspaces(
      [
        {
          projectId: 'ws:ws-of',
          name: 'open-foundry',
          primaryWorkspaceId: 'ws-of',
          folderWorkspaceIds: ['ws-of'],
          autoFromWorkspace: true,
          createdAtMs: 50,
          updatedAtMs: 50,
        },
        multiProj,
      ],
      workspaces,
    );
    expect(rec.projects.map((p) => p.name)).toEqual(['foundry', 'foundry-python-client']);

    // Duplicate folder basenames are disambiguated
    const dupFolders = resolveProjectFolders(
      { primaryWorkspaceId: 'w1', folderWorkspaceIds: ['w1', 'w2'] },
      [
        { workspaceId: 'w1', name: 'client', displayHint: '.../a/client', allowSendToGemini: true, lastUsedAtMs: 1 },
        { workspaceId: 'w2', name: 'client', displayHint: '.../b/client', allowSendToGemini: true, lastUsedAtMs: 2 },
      ],
    );
    expect(dupFolders.map((f) => f.name)).toEqual(['client', 'client (2)']);

    // Create project modal: pick fresh folder + add existing folder + promote Primary + submit
    const freshWs = {
      workspaceId: 'ws-ts',
      name: 'foundry-typescript-client',
      displayHint: '.../code/foundry-typescript-client',
      allowSendToGemini: true,
      lastUsedAtMs: 4_000,
    };
    const pickFolderOnlySpy = vi.fn(async () => ({ workspace: freshWs, alreadyAuthorized: false }));
    const cancelUncommittedSpy = vi.fn(async () => undefined);
    const createProjectSpy = vi.fn(async (p) => ({
      projectId: 'proj-new',
      name: p.name,
      primaryWorkspaceId: p.primaryWorkspaceId ?? p.folderWorkspaceIds[0]!,
      folderWorkspaceIds: p.folderWorkspaceIds,
      createdAtMs: 500,
      updatedAtMs: 500,
    }));
    const updateProjectSpy = vi.fn(async () => undefined);
    const deleteProjectSpy = vi.fn(async () => ({
      revokedWorkspace: true,
      deletedSessionKeys: [],
      deletedCheckpointCount: 0,
    }));

    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = mountWorkbenchApp(
      root,
      makeController({
        pickFolderOnly: pickFolderOnlySpy,
        cancelUncommittedFolders: cancelUncommittedSpy,
        createProject: createProjectSpy,
        updateProject: updateProjectSpy,
        deleteProject: deleteProjectSpy,
      }),
    );
    ui.updateState(
      makeState({
        workspaces,
        projects: [multiProj],
        recentSessions: [
          {
            sessionId: 's-of-member',
            platform: 'gemini',
            conversationKey: 'conv:member-1',
            workspaceId: 'ws-of',
            projectName: 'open-foundry',
            title: '子目录历史会话',
            round: 1,
            state: 'COMPLETED',
            summary: 'ok',
            updatedAtMs: 5_000,
          },
        ],
      }),
    );

    // Multi-folder project displays folder-count badge "2" and groups member folder's session
    const foundryNode = root.querySelector<HTMLElement>(
      '[data-testid="wb-sidebar-project"][data-project-key="foundry"]',
    )!;
    expect(
      foundryNode.querySelector('[data-testid="wb-sidebar-project-folder-count"]')?.textContent,
    ).toBe('2');
    expect(foundryNode.textContent).toContain('子目录历史会话');

    // Open Create project modal -> pick fresh folder -> Cancel revokes uncommitted folder!
    root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-add-workspace"]')!.click();
    expect(document.querySelector('[data-testid="wb-create-project-modal"]')).not.toBeNull();
    document.querySelector<HTMLButtonElement>('[data-testid="wb-project-modal-add-folder"]')!.click();
    await vi.waitFor(() => {
      expect(
        document.querySelectorAll('[data-testid="wb-project-modal-folder-row"]').length,
      ).toBe(1);
    });
    document.querySelector<HTMLButtonElement>('[data-testid="wb-project-modal-cancel"]')!.click();
    expect(cancelUncommittedSpy).toHaveBeenCalledWith(['ws-ts']);

    // Reopen Create project modal -> add fresh + pick existing + rename + promote Primary -> Create
    root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-add-workspace"]')!.click();
    document.querySelector<HTMLButtonElement>('[data-testid="wb-project-modal-add-folder"]')!.click();
    await vi.waitFor(() => {
      expect(
        document.querySelectorAll('[data-testid="wb-project-modal-folder-row"]').length,
      ).toBe(1);
    });
    document.querySelector<HTMLButtonElement>('[data-testid="wb-project-modal-pick-existing"]')!.click();
    document
      .querySelector<HTMLButtonElement>(
        '[data-testid="wb-project-modal-existing-list"] button[data-workspace-id="ws-py"]',
      )!
      .click();
    document.querySelector<HTMLButtonElement>('[data-testid="wb-project-modal-set-primary"]')!.click();
    const nameInput = document.querySelector<HTMLInputElement>(
      '[data-testid="wb-project-modal-name"]',
    )!;
    nameInput.value = 'sdk-suite';
    nameInput.dispatchEvent(new Event('input', { bubbles: true }));
    document.querySelector<HTMLButtonElement>('[data-testid="wb-project-modal-submit"]')!.click();
    await vi.waitFor(() => {
      expect(createProjectSpy).toHaveBeenCalledWith({
        name: 'sdk-suite',
        folderWorkspaceIds: ['ws-py', 'ws-ts'],
        primaryWorkspaceId: 'ws-py',
      });
    });

    // Open Edit project modal via project `...` menu shortcut 'e', add ws-py, save
    root
      .querySelector<HTMLButtonElement>(
        '[data-testid="wb-sidebar-project-more"][data-project-key="foundry"]',
      )!
      .click();
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true }));
    expect(document.querySelector('[data-testid="wb-edit-project-modal"]')).not.toBeNull();
    expect(
      document.querySelectorAll('[data-testid="wb-project-modal-folder-row"]').length,
    ).toBe(2);
    document.querySelector<HTMLButtonElement>('[data-testid="wb-project-modal-pick-existing"]')!.click();
    document
      .querySelector<HTMLButtonElement>(
        '[data-testid="wb-project-modal-existing-list"] button[data-workspace-id="ws-py"]',
      )!
      .click();
    document.querySelector<HTMLButtonElement>('[data-testid="wb-project-modal-submit"]')!.click();
    await vi.waitFor(() => {
      expect(updateProjectSpy).toHaveBeenCalledWith({
        projectId: 'proj-foundry',
        name: 'foundry',
        folderWorkspaceIds: ['ws-fc', 'ws-of', 'ws-py'],
        primaryWorkspaceId: 'ws-fc',
      });
    });

    // Remove local project inside Edit modal passes projectId
    root
      .querySelector<HTMLButtonElement>(
        '[data-testid="wb-sidebar-project-more"][data-project-key="foundry"]',
      )!
      .click();
    document
      .querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-project-menu-edit"]')!
      .click();
    document.querySelector<HTMLButtonElement>('[data-testid="wb-project-modal-remove"]')!.click();
    document
      .querySelector<HTMLButtonElement>('[data-testid="wb-project-modal-confirm-remove-all"]')!
      .click();
    await vi.waitFor(() => {
      expect(deleteProjectSpy).toHaveBeenCalledWith({
        projectKey: 'foundry',
        projectId: 'proj-foundry',
        workspaceId: 'ws-fc',
        removeLocalSessions: true,
      });
    });

    root.remove();
  });

  it('renders BlueprintJS 16px SVG icons for topbar drawer, output filter, split/full, and right-pane controls', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const controller = makeController();
    const ui = mountWorkbenchApp(root, controller, { embedded: true });
    ui.updateState(
      makeState({
        inPageWorkbenchMode: 'split',
        preferences: { ...makeState().preferences, showInPageMinimizeButton: true },
        outputFilter: {
          enableBuiltinCompactor: true,
          enableRtk: false,
          rtk: { available: false, enabled: false, binaryPath: null, version: null },
        },
      }),
    );

    const leftBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-toggle-left"]')!;
    const filterPill = root.querySelector<HTMLButtonElement>('[data-testid="wb-topbar-output-filter-pill"]')!;
    const rightBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-toggle-right"]')!;
    const splitBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-toggle-split"]')!;

    expect(leftBtn.classList.contains('wb-tool-icon-only')).toBe(true);
    expect(leftBtn.closest('.wb-topbar-left')).not.toBeNull();
    expect(leftBtn.querySelector('svg[data-bp-icon]')?.getAttribute('data-bp-icon')).toBe('menu-open');
    expect(filterPill.querySelector('svg[data-bp-icon]')?.getAttribute('data-bp-icon')).toBe('filter');
    expect(rightBtn.classList.contains('wb-tool-icon-only')).toBe(true);
    expect(rightBtn.closest('.wb-topbar-right')).not.toBeNull();
    expect(rightBtn.querySelector('svg[data-bp-icon]')?.getAttribute('data-bp-icon')).toBe('double-chevron-right');
    expect(splitBtn.classList.contains('wb-tool-icon-only')).toBe(true);
    expect(splitBtn.querySelector('svg[data-bp-icon]')?.getAttribute('data-bp-icon')).toBe('fullscreen');
    const collapseBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-collapse-inpage"]')!;
    expect(collapseBtn).not.toBeNull();
    expect(collapseBtn.closest('.wb-topbar-right')).not.toBeNull();
    expect(collapseBtn.nextElementSibling).toBe(splitBtn);
    collapseBtn.click();
    expect(controller.setInPageWorkbenchMode).toHaveBeenCalledWith('hidden');
    expect(splitBtn.nextElementSibling).toBe(rightBtn);

    // Toggle left/right panes and switch to full mode + disabled filter -> icons reflect state and buttons move to panel left
    leftBtn.click();
    root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-toggle-right"]')!.click();
    ui.updateState(
      makeState({
        inPageWorkbenchMode: 'full',
        preferences: { ...makeState().preferences, showInPageMinimizeButton: true },
        outputFilter: {
          enableBuiltinCompactor: false,
          enableRtk: false,
          rtk: { available: false, enabled: false, binaryPath: null, version: null },
        },
      }),
    );

    const expandedLeftBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-toggle-left"]')!;
    const expandedRightBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-toggle-right"]')!;
    const brandBar = root.querySelector('.wb-brand-bar');
    expect(expandedLeftBtn.closest('.wb-brand-bar')).not.toBeNull();
    expect(brandBar?.firstElementChild?.classList.contains('wb-brand-title')).toBe(true);
    expect(brandBar?.firstElementChild?.nextElementSibling?.classList.contains('wb-pill')).toBe(true);
    expect(brandBar?.firstElementChild?.nextElementSibling?.textContent).toMatch(/^v\d+\.\d+\.\d+/);
    expect(brandBar?.lastElementChild).toBe(expandedLeftBtn);
    expect(root.querySelector('.wb-topbar-left [data-testid="wb-btn-toggle-left"]')).toBeNull();
    expect(expandedRightBtn.closest('.wb-right-header')).not.toBeNull();
    expect(root.querySelector('.wb-right-header')?.firstElementChild).toBe(expandedRightBtn);
    expect(root.querySelector('.wb-topbar-right [data-testid="wb-btn-toggle-right"]')).toBeNull();

    expect(
      expandedLeftBtn.querySelector('svg[data-bp-icon]')?.getAttribute('data-bp-icon'),
    ).toBe('menu-closed');
    expect(
      root.querySelector('[data-testid="wb-topbar-output-filter-pill"] svg[data-bp-icon]')?.getAttribute('data-bp-icon'),
    ).toBe('filter-remove');
    expect(
      expandedRightBtn.querySelector('svg[data-bp-icon]')?.getAttribute('data-bp-icon'),
    ).toBe('double-chevron-left');
    expect(
      root.querySelector('[data-testid="wb-btn-toggle-split"] svg[data-bp-icon]')?.getAttribute('data-bp-icon'),
    ).toBe('split-columns');

    // Collapse both panes again -> the right-pane toggle occupies the trailing topbar slot
    expandedLeftBtn.click();
    root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-toggle-right"]')!.click();
    const collapsedLeftBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-toggle-left"]')!;
    const collapsedRightBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-toggle-right"]')!;
    expect(collapsedLeftBtn.closest('.wb-topbar-left')).not.toBeNull();
    expect(root.querySelector('.wb-topbar-left')?.firstElementChild).toBe(collapsedLeftBtn);
    expect(collapsedRightBtn.closest('.wb-topbar-right')).not.toBeNull();
    expect(collapsedRightBtn.previousElementSibling?.getAttribute('data-testid')).toBe('wb-btn-toggle-split');
    expect(collapsedRightBtn.previousElementSibling?.previousElementSibling?.getAttribute('data-testid')).toBe(
      'wb-btn-collapse-inpage',
    );
    expect(collapsedRightBtn.nextElementSibling).toBeNull();

    root.remove();
  });

  it('keeps the minimize shortcut affordance independent from the visible button preference', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const controller = makeController();
    const ui = mountWorkbenchApp(root, controller, { embedded: true });

    ui.updateState(
      makeState({
        inPageWorkbenchMode: 'full',
        preferences: { ...makeState().preferences, showInPageMinimizeButton: false },
      }),
    );

    expect(root.querySelector('[data-testid="wb-btn-collapse-inpage"]')).toBeNull();
    expect(root.querySelector('[data-testid="wb-btn-toggle-split"]')).not.toBeNull();
    root.remove();
  });
  it('keeps chat stream pinned to bottom across async layout growth while respecting user upward scroll', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const controller = makeController();
    const ui = mountWorkbenchApp(root, controller);

    ui.updateState(
      makeState({
        checkpoint: {
          sessionId: 'sess-scroll-1',
          workspaceId: 'ws-1',
          projectName: 'gemini-coding-bridge',
          binding: { platform: 'gemini', conversationKey: 'conv:scroll-1', tabId: 1, url: 'https://gemini.google.com/app/scroll-1' },
          platform: 'gemini',
          round: 1,
          state: 'WAIT_AI',
          messages: [
            {
              id: 'm1',
              role: 'user',
              round: 1,
              timestampMs: 1000,
              parts: [{ kind: 'text', text: '第一条消息' }],
            },
          ],
          streamingText: '正在生成中...',
          modifiedFiles: [],
          subagents: [],
          backgroundJobs: [],
          followUpQueue: [],
          updatedAtMs: 1000,
        } as any,
      }),
    );

    const stream = root.querySelector<HTMLElement>('.wb-stream')!;
    const scrollBtn = root.querySelector<HTMLButtonElement>('.wb-scroll-bottom-btn')!;
    let mockScrollHeight = 1000;
    Object.defineProperty(stream, 'clientHeight', { configurable: true, get: () => 400 });
    Object.defineProperty(stream, 'scrollHeight', { configurable: true, get: () => mockScrollHeight });

    // Simulate initial pinned position at bottom (max scrollTop = 600)
    stream.scrollTop = 600;
    stream.dispatchEvent(new Event('scroll'));
    expect(scrollBtn.hidden).toBe(true);

    // Async DOM/image growth increases scrollHeight before a queued scroll event fires (scrollTop did NOT move up)
    mockScrollHeight = 1280;
    stream.dispatchEvent(new Event('scroll'));
    expect(stream.scrollTop).toBe(1280);
    expect(scrollBtn.hidden).toBe(true);

    // Async child mutation inside .wb-stream-inner (e.g. injected image thumbnail) also re-pins to bottom
    mockScrollHeight = 1420;
    const inner = root.querySelector<HTMLElement>('.wb-stream-inner')!;
    inner.appendChild(document.createElement('div'));
    await Promise.resolve();
    expect(stream.scrollTop).toBe(1420);
    expect(scrollBtn.hidden).toBe(true);

    // User explicitly scrolls UP -> detaches stickyBottom and reveals scroll-to-bottom button
    stream.scrollTop = 700;
    stream.dispatchEvent(new Event('scroll'));
    expect(scrollBtn.hidden).toBe(false);

    // Clicking the floating down-arrow button re-pins to bottom and hides it
    scrollBtn.click();
    expect(stream.scrollTop).toBe(1420);
    expect(scrollBtn.hidden).toBe(true);

    // User scrolls up again, then switches to another session -> stickyBottom resets to true
    stream.scrollTop = 500;
    stream.dispatchEvent(new Event('scroll'));
    expect(scrollBtn.hidden).toBe(false);

    ui.updateState(
      makeState({
        checkpoint: {
          sessionId: 'sess-scroll-2',
          workspaceId: 'ws-1',
          projectName: 'gemini-coding-bridge',
          binding: { platform: 'gemini', conversationKey: 'conv:scroll-2', tabId: 1, url: 'https://gemini.google.com/app/scroll-2' },
          platform: 'gemini',
          round: 1,
          state: 'COMPLETED',
          messages: [
            {
              id: 'm2',
              role: 'user',
              round: 1,
              timestampMs: 2000,
              parts: [{ kind: 'text', text: '新会话消息' }],
            },
          ],
          modifiedFiles: [],
          subagents: [],
          backgroundJobs: [],
          followUpQueue: [],
          updatedAtMs: 2000,
        } as any,
      }),
    );
    expect(root.querySelector<HTMLButtonElement>('.wb-scroll-bottom-btn')!.hidden).toBe(true);

    root.remove();
  });

  it('renders right terminal tab content unconstrained without inner scroll containers', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = mountWorkbenchApp(root, makeController());

    ui.updateState(
      makeState({
        checkpoint: {
          sessionId: 'sess-term-scroll',
          workspaceId: 'ws-1',
          projectName: 'gemini-coding-bridge',
          binding: {
            platform: 'gemini',
            conversationKey: 'conv:term-scroll',
            tabId: 1,
            url: 'https://gemini.google.com/app/term-scroll',
          },
          platform: 'gemini',
          round: 1,
          state: 'COMPLETED',
          messages: [],
          modifiedFiles: [],
          subagents: [],
          backgroundJobs: [],
          followUpQueue: [],
          logs: [
            {
              id: 'log-1',
              round: 1,
              kind: 'tool',
              toolName: 'search',
              durationMs: 13,
              summary: 'search',
              rawOutputJson: JSON.stringify({ matches: Array.from({ length: 40 }, (_, i) => ({ line: i + 1 })) }, null, 2),
              timestampMs: 1000,
            },
          ],
          updatedAtMs: 1000,
        } as any,
      }),
    );

    root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-toggle-right"]')!.click();
    root.querySelector<HTMLButtonElement>('[data-testid="wb-rtab-terminal"]')!.click();
    const rBody = root.querySelector<HTMLElement>('[data-testid="wb-right-body"]')!;
    expect(rBody.dataset.rightTab).toBe('terminal');
    expect(rBody.querySelectorAll('.wb-pre').length).toBeGreaterThan(0);

    const styleCss = readFileSync(
      resolve(__dirname, '../entrypoints/workbench/style.css'),
      'utf-8',
    );
    expect(styleCss).toContain(".wb-right-body[data-right-tab='terminal'] > *");
    expect(styleCss).toContain(".wb-right-body[data-right-tab='terminal'] .wb-pre");
    expect(styleCss).toMatch(
      /\.wb-right-body\[data-right-tab='terminal'\] \.wb-pre \{[^}]*max-height: none;[^}]*overflow: visible;/s,
    );

    root.remove();
  });

  it('renders Gemini-inspired constellation loader and shimmer animation for live thinking, streaming, and fence states', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = mountWorkbenchApp(root, makeController());

    const baseCp = {
      sessionId: 'sess-gemini-anim',
      workspaceId: 'ws-1',
      projectName: 'gemini-coding-bridge',
      binding: {
        platform: 'gemini' as const,
        conversationKey: 'conv:gemini-anim',
        tabId: 1,
        url: 'https://gemini.google.com/app/gemini-anim',
      },
      platform: 'gemini' as const,
      round: 2,
      state: 'WAIT_AI' as const,
      messages: [],
      modifiedFiles: [],
      subagents: [],
      backgroundJobs: [],
      followUpQueue: [],
      logs: [],
      updatedAtMs: 1000,
    };

    // 1. Compact single-line thinking headline (like Gemini's live reasoning status) gets constellation loader + shimmer
    ui.updateState(
      makeState({
        checkpoint: {
          ...baseCp,
          streamingText: 'Refactoring image preheating and focus preservation logic',
          streamingInFence: false,
        } as any,
      }),
    );
    const thoughtRow = root.querySelector('[data-testid="wb-live-thought-status"]');
    expect(thoughtRow).not.toBeNull();
    expect(thoughtRow?.textContent).toContain('Refactoring image preheating and focus preservation logic');
    expect(thoughtRow?.querySelector('[data-testid="wb-gemini-loader"]')).not.toBeNull();
    expect(thoughtRow?.querySelectorAll('.wb-gemini-dot').length).toBe(4);
    expect(thoughtRow?.querySelector('.is-shimmer')?.textContent).toBe(
      'Refactoring image preheating and focus preservation logic',
    );

    // 1b. Duplicated short thinking status (e.g. ChatGPT stacked shimmer `正在思考 正在思考`) collapses to a single phrase
    ui.updateState(
      makeState({
        checkpoint: {
          ...baseCp,
          streamingText: null,
          streamingThought: '正在思考 正在思考',
          streamingInFence: false,
        } as any,
      }),
    );
    expect(root.querySelector('[data-testid="wb-live-thought-status"] .is-shimmer')?.textContent).toBe(
      '正在思考',
    );

    // 2. Empty-stream WAIT_AI live status row uses minimal 4-dot loader + shimmer
    ui.updateState(
      makeState({
        checkpoint: {
          ...baseCp,
          streamingText: null,
          streamingInFence: false,
          currentActivity: 'Gemini 正在思考…',
        } as any,
      }),
    );
    const liveStatus = root.querySelector('[data-testid="wb-live-status"]');
    expect(liveStatus).not.toBeNull();
    expect(liveStatus?.classList.contains('wb-gemini-status-row')).toBe(true);
    expect(liveStatus?.querySelector('[data-testid="wb-gemini-loader"]')).not.toBeNull();
    expect(liveStatus?.querySelector('.is-shimmer')?.textContent).toContain('Gemini 正在思考');

    // 3. Multi-line streaming prose shows markdown body plus trailing live indicator
    ui.updateState(
      makeState({
        checkpoint: {
          ...baseCp,
          streamingText: '先分析现有结构。\n\n- 修改 `icons.ts`\n- 更新 `style.css`',
          streamingInFence: false,
        } as any,
      }),
    );
    expect(root.querySelector('[data-testid="wb-live-thought-status"]')).toBeNull();
    expect(root.querySelector('[data-testid="wb-live-streaming"] .md-body')).not.toBeNull();
    const tailStatus = root.querySelector('[data-testid="wb-live-status-tail"]');
    expect(tailStatus).not.toBeNull();
    expect(tailStatus?.querySelector('[data-testid="wb-gemini-loader"]')).not.toBeNull();

    // 3b. When streaming commentary prose coexists with a distinct live search/thought step, surface it in the tail row
    ui.updateState(
      makeState({
        checkpoint: {
          ...baseCp,
          streamingText: '关键是区分「权限修改的入口」与「权限隔离的范围」，我查一下官方文档。',
          streamingThought: '查询 Foundry 本体分支权限配置',
          streamingInFence: false,
        } as any,
      }),
    );
    expect(root.querySelector('[data-testid="wb-live-streaming"] .md-body')?.textContent).toContain(
      '关键是区分「权限修改的入口」与「权限隔离的范围」',
    );
    expect(root.querySelector('[data-testid="wb-live-status-tail"] .is-shimmer')?.textContent).toBe(
      '查询 Foundry 本体分支权限配置',
    );

    // 4. Streaming GCB fence preview card uses compact 4-dot loader
    ui.updateState(
      makeState({
        checkpoint: {
          ...baseCp,
          streamingText: '正在执行下一步。',
          streamingInFence: true,
        } as any,
      }),
    );
    const fenceCard = root.querySelector('[data-testid="wb-stream-fence-card"]');
    expect(fenceCard).not.toBeNull();
    expect(fenceCard?.querySelector('[data-testid="wb-gemini-loader"]')).not.toBeNull();

    // 5. CSS defines minimal 4-dot pulse keyframe & reduced-motion fallback
    const styleCss = readFileSync(
      resolve(__dirname, '../entrypoints/workbench/style.css'),
      'utf-8',
    );
    expect(styleCss).toContain('@keyframes wb-gemini-dot-pulse');
    expect(styleCss).toContain('@keyframes wb-shimmer');
    expect(styleCss).toContain('prefers-reduced-motion: reduce');

    root.remove();
  });

  it('highlights and bolds the platform name inside the topbar channel status pill', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = mountWorkbenchApp(root, makeController(), { embedded: true });

    // Embedded Gemini bound pill highlights "Gemini"
    ui.updateState(
      makeState({
        activeTabGemini: {
          tabId: 1,
          conversationKey: 'conv:new',
          documentId: 'doc-1',
          generating: false,
          hasDraft: false,
          boundToCurrentTab: true,
          platform: 'gemini',
        },
      }),
    );
    const pill = root.querySelector('[data-testid="wb-gemini-channel-pill"]')!;
    const nameEl = pill.querySelector<HTMLElement>('strong.wb-channel-name');
    expect(nameEl).not.toBeNull();
    expect(nameEl?.textContent).toBe('Gemini');
    expect(pill.textContent).toContain('当前页已绑定 · Gemini (新会话) · 就绪');

    // Embedded AI Studio bound pill highlights "AI Studio"
    ui.updateState(
      makeState({
        preferences: { ...makeState().preferences, preferredPlatform: 'aistudio' },
        activeTabGemini: {
          tabId: 2,
          conversationKey: 'aistudio:prompt:abc12345',
          documentId: 'doc-2',
          generating: true,
          hasDraft: false,
          boundToCurrentTab: true,
          platform: 'aistudio',
        },
      }),
    );
    const aiNameEl = root.querySelector<HTMLElement>('[data-testid="wb-gemini-channel-pill"] strong.wb-channel-name');
    expect(aiNameEl?.textContent).toBe('AI Studio');
    expect(root.querySelector('[data-testid="wb-gemini-channel-pill"]')?.textContent).toContain(
      '当前页已绑定 · AI Studio (abc12345) · 输出中',
    );

    // Embedded external conversation shows explicit unsynced status and new-tab submit hint
    ui.updateState(
      makeState({
        checkpoint: null,
        preferences: { ...makeState().preferences, preferredPlatform: 'gemini' },
        activeTabGemini: {
          tabId: 3,
          conversationKey: 'conv:e58cc337',
          documentId: 'doc-3',
          generating: true,
          hasDraft: false,
          boundToCurrentTab: false,
          isExternalConversation: true,
          platform: 'gemini',
        },
      }),
    );
    const extPill = root.querySelector<HTMLElement>('[data-testid="wb-gemini-channel-pill"]')!;
    expect(extPill.textContent).toContain('外部会话 · Gemini (e58cc337) · 未同步');
    expect(extPill.querySelector('strong.wb-channel-name')?.textContent).toBe('Gemini');
    const submitBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-submit"]')!;
    expect(submitBtn.hidden).toBe(true);
    expect(submitBtn.getAttribute('aria-label')).toBe('发送任务');
    expect(submitBtn.title).toContain('新开工作台会话标签页');

    // Standalone mode also bolds platform name
    const standaloneRoot = document.createElement('div');
    document.body.appendChild(standaloneRoot);
    const standaloneUi = mountWorkbenchApp(standaloneRoot, makeController(), { embedded: false });
    standaloneUi.updateState(makeState({ activeTabGemini: null }));
    const standaloneName = standaloneRoot.querySelector<HTMLElement>(
      '[data-testid="wb-gemini-channel-pill"] strong.wb-channel-name',
    );
    expect(standaloneName?.textContent).toBe('Gemini');
    expect(standaloneRoot.querySelector('[data-testid="wb-gemini-channel-pill"]')?.textContent).toContain(
      'Gemini 通道 · 点击打开 ↗',
    );

    const styleCss = readFileSync(
      resolve(__dirname, '../entrypoints/workbench/style.css'),
      'utf-8',
    );
    expect(styleCss).toMatch(/\.wb-pill \.wb-channel-name \{[^}]*font-weight: 700;/s);

    standaloneRoot.remove();
    root.remove();
  });

  it('preserves right inspector tab bar horizontal scroll position when switching to the rightmost tab', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = mountWorkbenchApp(root, makeController());
    ui.updateState(makeState());

    const toggleRightBtn = root.querySelector('[data-testid="wb-btn-toggle-right"]') as HTMLButtonElement | null;
    expect(toggleRightBtn).not.toBeNull();
    toggleRightBtn!.click();

    const rightTabsBefore = root.querySelector('.wb-right-tabs') as HTMLElement | null;
    expect(rightTabsBefore).not.toBeNull();
    rightTabsBefore!.scrollLeft = 180;

    const progressTab = root.querySelector('[data-testid="wb-rtab-progress"]') as HTMLButtonElement | null;
    expect(progressTab).not.toBeNull();
    progressTab!.click();

    const rightTabsAfter = root.querySelector('.wb-right-tabs') as HTMLElement | null;
    expect(rightTabsAfter).not.toBeNull();
    expect(rightTabsAfter!.scrollLeft).toBe(180);
    expect(
      root.querySelector('[data-testid="wb-rtab-progress"]')?.classList.contains('active'),
    ).toBe(true);

    root.remove();
  });

  it('preserves right inspector body scroll position after clicking buttons, toasts, and state updates', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    let failoverResolve!: () => void;
    const ctrl = makeController({
      failoverPlatform: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            failoverResolve = resolve;
          }),
      ),
    });
    const ui = mountWorkbenchApp(root, ctrl);
    ui.updateState(makeState());

    // Open right inspector and switch to 配置项 (progress) tab
    const toggleRightBtn = root.querySelector('[data-testid="wb-btn-toggle-right"]') as HTMLButtonElement;
    toggleRightBtn.click();
    const progressTab = root.querySelector('[data-testid="wb-rtab-progress"]') as HTMLButtonElement;
    progressTab.click();

    const rBodyBefore = root.querySelector<HTMLElement>('[data-testid="wb-right-body"]')!;
    expect(rBodyBefore).not.toBeNull();
    rBodyBefore.scrollTop = 260;

    // Clicking the handoff button triggers async failover + showToast() -> full render()
    const failoverBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-progress-failover-btn"]')!;
    expect(failoverBtn).not.toBeNull();
    failoverBtn.click();
    failoverResolve();
    await Promise.resolve();
    await Promise.resolve();

    const rBodyAfterToast = root.querySelector<HTMLElement>('[data-testid="wb-right-body"]')!;
    expect(rBodyAfterToast).not.toBeNull();
    expect(rBodyAfterToast.scrollTop).toBe(260);
    expect(root.querySelector('.wb-toast')?.textContent).toContain('已切换至');

    // Subsequent background state update must also keep the right body scroll position
    ui.updateState(makeState());
    const rBodyAfterPush = root.querySelector<HTMLElement>('[data-testid="wb-right-body"]')!;
    expect(rBodyAfterPush.scrollTop).toBe(260);

    // Switching to another right tab resets right body scroll position to top (0)
    const diffTab = root.querySelector<HTMLButtonElement>('[data-testid="wb-rtab-diff"]')!;
    diffTab.click();
    const rBodyAfterTabSwitch = root.querySelector<HTMLElement>('[data-testid="wb-right-body"]')!;
    expect(rBodyAfterTabSwitch.dataset.rightTab).toBe('diff');
    expect(rBodyAfterTabSwitch.scrollTop).toBe(0);

    root.remove();
  });

  it('jumps from running background-job live status and running tool card to the exact task card and wraps long job commands', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = mountWorkbenchApp(root, makeController());

    const longCmd =
      'pwsh.exe -NoProfile -File .\\demo\\agri-digital-map-v3\\scripts\\run-smoke-verification-pipeline.ps1 -Resume -Verbose';
    const baseCheckpoint: TaskCheckpoint = {
      sessionId: 's-bg-jump',
      projectName: 'open-foundry',
      os: 'windows',
      binding: {
        tabId: 10,
        conversationKey: 'conv:bg-jump',
        documentId: 'doc-bg-jump',
        workspaceId: 'ws-1',
      },
      mode: 'agent',
      autoSend: true,
      state: 'WAIT_JOBS',
      round: 6,
      maxRounds: 20,
      requestId: 'r6',
      pendingOutboundText: null,
      pendingNextRequestId: null,
      pendingNextRound: null,
      pendingApproval: null,
      activeJobId: null,
      currentActivity: '正在等待后台命令完成 (job-8a5fd74e63f6)',
      recentSummary: '正在等待后台命令完成',
      operations: [
        {
          operationId: 'op-poll-1',
          callId: 'c-poll-1',
          toolName: 'poll_job',
          status: 'IN_FLIGHT',
          summary: '正在等待后台命令完成 (job-8a5fd74e63f6)',
        },
      ],
      modifiedFiles: [],
      testStatus: 'not_run',
      pauseReason: null,
      finalSummary: null,
      aiQuestion: null,
      logs: [
        {
          id: 'log-1',
          round: 5,
          timestampMs: 1_700_000_000_000,
          kind: 'tool',
          toolName: 'run_command',
          summary: '执行命令 docker ps',
          commandLine: 'docker ps',
          stdout: 'CONTAINER_LIST_OK',
        },
      ],
      messages: [
        {
          id: 'm-1',
          role: 'assistant',
          round: 5,
          timestampMs: 1_700_000_001_000,
          parts: [
            {
              kind: 'tool_card',
              item: {
                id: 'tc-done',
                toolName: 'run_command',
                summary: '执行本地命令：docker ps',
                status: 'ok',
                commandLine: 'docker ps',
              },
            },
            {
              kind: 'tool_card',
              item: {
                id: 'tc-bg',
                toolName: 'run_command',
                summary: `执行本地命令：${longCmd}`,
                status: 'ok',
                commandLine: longCmd,
              },
            },
          ],
        },
      ],
      backgroundJobs: [
        {
          jobId: 'job-bf8638f1c134',
          sessionId: 's-bg-jump',
          workspaceId: 'ws-1',
          commandLine: 'Move-Item -LiteralPath .\\demo\\agri-digital-map-v3\\evidence\\old.log',
          status: 'failed',
          exitCode: 1,
          startedAtMs: 1_700_000_000_000,
          durationMs: 1335_120,
          stdout: 'failed output',
          stderr: '',
          stdoutCursor: 13,
          stderrCursor: 0,
        },
        {
          jobId: 'job-8a5fd74e63f6',
          sessionId: 's-bg-jump',
          workspaceId: 'ws-1',
          commandLine: longCmd,
          status: 'running',
          exitCode: null,
          startedAtMs: 1_700_001_340_000,
          durationMs: 199_270,
          stdout: 'SOURCE_VERIFIED crop_season rows=5730',
          stderr: '',
          stdoutCursor: 37,
          stderrCursor: 0,
        },
      ],
      subagents: [
        {
          subagentId: 'coder-1',
          canonicalPath: '/root/coder-1',
          parentSessionId: 's-bg-jump',
          childSessionId: 's-bg-jump-coder-1',
          role: 'coder',
          title: '修复脚本路径',
          prompt: '修复脚本路径',
          status: 'running',
          isolation: 'shared',
          round: 1,
          maxRounds: 8,
          summary: null,
          modifiedFiles: [],
          testStatus: 'not_run',
          startedAtMs: 1_700_001_000_000,
          currentActivity: '正在检查脚本',
          messages: [],
          logs: [],
        },
      ],
      streamingText: null,
      streamingInFence: false,
      steeringQueue: [],
      updatedAtMs: 1_700_001_540_000,
    };

    ui.updateState(makeState({ checkpoint: baseCheckpoint }));

    // Ensure right inspector starts on a DIFFERENT tab (diff) and collapsed
    const diffTab = root.querySelector<HTMLButtonElement>('[data-testid="wb-rtab-diff"]');
    diffTab?.click();
    const layout = root.querySelector<HTMLElement>('.wb-layout')!;
    if (!layout.classList.contains('hide-right')) {
      root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-toggle-right"]')?.click();
    }
    expect(layout.classList.contains('hide-right')).toBe(true);

    // 1. Live status row for waiting background job is rendered as a clickable button targeting job-8a5fd74e63f6
    const liveStatus = root.querySelector<HTMLElement>('[data-testid="wb-live-status"]')!;
    expect(liveStatus).not.toBeNull();
    expect(liveStatus.tagName).toBe('BUTTON');
    expect(liveStatus.classList.contains('wb-live-status-clickable')).toBe(true);
    expect(liveStatus.dataset.jumpTarget).toBe('job:job-8a5fd74e63f6');
    expect(liveStatus.textContent).toContain('正在等待后台命令完成 (job-8a5fd74e63f6)');

    // Spy scrollIntoView (used as fallback when jsdom bounding rects are 0x0)
    const origScrollIntoView = Element.prototype.scrollIntoView;
    const scrollIntoViewSpy = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoViewSpy;
    try {
      // Clicking opens right inspector, switches to 任务 (fleet), scrolls to and highlights the exact job card
      liveStatus.click();
      expect(layout.classList.contains('hide-right')).toBe(false);
      const rBody = root.querySelector<HTMLElement>('[data-testid="wb-right-body"]')!;
      expect(rBody.dataset.rightTab).toBe('fleet');

      const targetJobCard = root.querySelector<HTMLElement>(
        '[data-testid="wb-bg-job-card-job-8a5fd74e63f6"]',
      )!;
      expect(targetJobCard).not.toBeNull();
      expect(targetJobCard.classList.contains('is-jump-target')).toBe(true);
      expect(targetJobCard.classList.contains('is-jump-highlight')).toBe(true);
      expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);

      // Verify real geometry scroll computation (when layout rects are non-zero)
      const rBodyRectSpy = vi.spyOn(rBody, 'getBoundingClientRect').mockReturnValue({
        top: 100,
        bottom: 600,
        left: 0,
        right: 360,
        width: 360,
        height: 500,
        x: 0,
        y: 100,
        toJSON: () => ({}),
      });
      const cardRectSpy = vi.spyOn(targetJobCard, 'getBoundingClientRect').mockReturnValue({
        top: 1400,
        bottom: 1660,
        left: 14,
        right: 346,
        width: 332,
        height: 260,
        x: 14,
        y: 1400,
        toJSON: () => ({}),
      });
      const scrollToSpy = vi.fn();
      rBody.scrollTo = scrollToSpy;
      rBody.scrollTop = 0;
      liveStatus.click();
      // Already on fleet overview -> smooth scrollTo targeting relativeTop (1300) - (500 - 260)/3 (80) = 1220
      expect(scrollToSpy).toHaveBeenCalledWith({ top: 1220, behavior: 'smooth' });
      rBodyRectSpy.mockRestore();
      cardRectSpy.mockRestore();

      // 2. Long background job command has auto-wrap class and CSS rules
      const cmdSpan = targetJobCard.querySelector<HTMLElement>('.wb-tool-name.wb-bg-job-cmd')!;
      expect(cmdSpan).not.toBeNull();
      expect(cmdSpan.textContent).toBe(`$ ${longCmd}`);

      const styleCss = readFileSync(
        resolve(__dirname, '../entrypoints/workbench/style.css'),
        'utf-8',
      );
      expect(styleCss).toMatch(
        /\.wb-tool-name\.wb-bg-job-cmd \{[^}]*white-space: pre-wrap;[^}]*overflow-wrap: anywhere;[^}]*word-break: break-word;/s,
      );
      expect(styleCss).toMatch(/\.wb-fleet-card \{[^}]*min-width: 0;[^}]*max-width: 100%;/s);

      // 3. When already viewing a subagent detail inside fleet tab, clicking WAIT_JOBS (even without explicit jobId in label) returns to overview & scrolls to running job
      root.querySelector<HTMLButtonElement>('[data-testid="wb-inspector-sub-coder-1"]')!.click();
      expect(root.querySelector('[data-testid="wb-subagent-detail"]')).not.toBeNull();

      ui.updateState(
        makeState({
          checkpoint: {
            ...baseCheckpoint,
            currentActivity: '后台异步命令仍在运行，等待退出后自动唤醒主代理...',
            operations: [],
          },
        }),
      );
      const genericWaitBtn = root.querySelector<HTMLElement>('[data-testid="wb-live-status"]')!;
      expect(genericWaitBtn.tagName).toBe('BUTTON');
      expect(genericWaitBtn.dataset.jumpTarget).toBe('job:job-8a5fd74e63f6');
      scrollIntoViewSpy.mockClear();
      genericWaitBtn.click();
      expect(root.querySelector('[data-testid="wb-subagent-detail"]')).toBeNull();
      expect(
        root
          .querySelector<HTMLElement>('[data-testid="wb-bg-job-card-job-8a5fd74e63f6"]')
          ?.classList.contains('is-jump-target'),
      ).toBe(true);
      expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);

      // 4. Clicking WAIT_SUBAGENTS jumps to the active subagent card in 任务 tab
      ui.updateState(
        makeState({
          checkpoint: {
            ...baseCheckpoint,
            state: 'WAIT_SUBAGENTS',
            currentActivity: '正在等待后台子代理汇聚结论',
            operations: [],
          },
        }),
      );
      const waitSubBtn = root.querySelector<HTMLElement>('[data-testid="wb-live-status"]')!;
      expect(waitSubBtn.tagName).toBe('BUTTON');
      expect(waitSubBtn.dataset.jumpTarget).toBe('sub:coder-1');
      scrollIntoViewSpy.mockClear();
      waitSubBtn.click();
      expect(
        root
          .querySelector<HTMLElement>('[data-testid="wb-inspector-sub-coder-1"]')
          ?.classList.contains('is-jump-target'),
      ).toBe(true);
      expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);

      // 5. Normal WAIT_AI live status remains non-clickable div
      ui.updateState(
        makeState({
          checkpoint: {
            ...baseCheckpoint,
            state: 'WAIT_AI',
            currentActivity: 'Gemini 正在思考…',
            operations: [],
          },
        }),
      );
      const aiStatus = root.querySelector<HTMLElement>('[data-testid="wb-live-status"]')!;
      expect(aiStatus.tagName).toBe('DIV');
      expect(aiStatus.classList.contains('wb-live-status-clickable')).toBe(false);

      // 6. Clicking a completed non-background run_command opens terminal tab; clicking the running auto-backgrounded run_command jumps to its fleet job card
      const cmdButtons = root.querySelectorAll<HTMLButtonElement>('[data-testid="wb-tool-card-run_command"]');
      expect(cmdButtons.length).toBeGreaterThanOrEqual(2);
      // Completed docker ps -> terminal
      cmdButtons[0]!.click();
      expect(root.querySelector<HTMLElement>('[data-testid="wb-right-body"]')?.dataset.rightTab).toBe(
        'terminal',
      );
      // Running longCmd -> fleet job card
      scrollIntoViewSpy.mockClear();
      cmdButtons[1]!.click();
      expect(root.querySelector<HTMLElement>('[data-testid="wb-right-body"]')?.dataset.rightTab).toBe(
        'fleet',
      );
      expect(
        root
          .querySelector<HTMLElement>('[data-testid="wb-bg-job-card-job-8a5fd74e63f6"]')
          ?.classList.contains('is-jump-target'),
      ).toBe(true);
      expect(scrollIntoViewSpy).toHaveBeenCalledTimes(1);
    } finally {
      Element.prototype.scrollIntoView = origScrollIntoView;
      root.remove();
    }
  });

  it('always displays live progress, heartbeat, elapsed time, and log output/placeholder for background jobs', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = mountWorkbenchApp(root, makeController());
    const now = Date.now();
    const jobCmd = 'pwsh.exe -NoProfile -File scripts/start-gateway-worker-docker.ps1';

    const makeWaitCheckpoint = (jobPatch: Partial<BackgroundJobRecord>): TaskCheckpoint => ({
      sessionId: 's-live-progress',
      projectName: 'foundry',
      os: 'windows',
      binding: {
        tabId: 1,
        documentId: 'doc-live',
        conversationKey: 'conv:live-job',
        route: '/app/live-job',
        workspaceId: 'ws-1',
      },
      mode: 'agent',
      autoSend: true,
      state: 'WAIT_JOBS',
      round: 11,
      maxRounds: 20,
      requestId: 'r11',
      pendingOutboundText: null,
      pendingNextRequestId: null,
      pendingNextRound: null,
      pendingApproval: null,
      activeJobId: null,
      currentActivity: '正在等待后台命令完成 (job-f00edeefa2c3)',
      recentSummary: '正在等待后台命令完成',
      operations: [
        {
          operationId: 'op-poll-live',
          callId: 'c1',
          toolName: 'poll_job',
          status: 'IN_FLIGHT',
          summary: '正在等待后台命令完成 (job-f00edeefa2c3)',
        },
      ],
      modifiedFiles: [],
      testStatus: 'not_run',
      pauseReason: null,
      finalSummary: null,
      aiQuestion: null,
      logs: [],
      messages: [],
      backgroundJobs: [
        {
          jobId: 'job-f00edeefa2c3',
          sessionId: 's-live-progress::folder::ws-sub',
          workspaceId: 'ws-sub',
          commandLine: jobCmd,
          status: 'running',
          exitCode: null,
          startedAtMs: now - 28_000,
          durationMs: 28_000,
          stdout: '',
          stderr: '',
          stdoutCursor: 0,
          stderrCursor: 0,
          folderLabel: 'open-foundry',
          pid: 4242,
          pollCount: 4,
          lastPolledAtMs: now - 400,
          ...jobPatch,
        },
      ],
      subagents: [],
      streamingText: null,
      streamingInFence: false,
      steeringQueue: [],
      phaseStartedAtMs: now - 28_000,
      updatedAtMs: now,
    });

    try {
      // 1. Even with EMPTY stdout/stderr, both chat stream live status and fleet card show heartbeat, elapsed time, and reassuring log box
      ui.updateState(makeState({ checkpoint: makeWaitCheckpoint({}) }));

      const liveStatus = root.querySelector<HTMLElement>('[data-testid="wb-live-status"]')!;
      expect(liveStatus.textContent).toContain('正在等待后台命令完成 (job-f00edeefa2c3)');
      const liveElapsed = liveStatus.querySelector<HTMLElement>('[data-testid="wb-live-status-elapsed"]')!;
      expect(liveElapsed).not.toBeNull();
      expect(liveElapsed.textContent).toMatch(/^已耗时 \d+(?:s|m \d{2}s)$/);
      const liveDetail = liveStatus.querySelector<HTMLElement>('[data-testid="wb-live-status-detail"]')!;
      expect(liveDetail).not.toBeNull();
      expect(liveDetail.textContent).toContain('心跳正常');

      // Clicking the live status row opens the right inspector directly to the fleet job card
      liveStatus.click();

      const jobCard = root.querySelector<HTMLElement>('[data-testid="wb-bg-job-card-job-f00edeefa2c3"]')!;
      expect(jobCard.textContent).toContain('open-foundry');
      expect(jobCard.textContent).toContain('PID 4242');
      expect(jobCard.textContent).toContain('已耗时');
      expect(jobCard.textContent).not.toContain('耗时 0 ms');

      const progressBar = jobCard.querySelector<HTMLElement>(
        '[data-testid="wb-bg-job-progress-job-f00edeefa2c3"]',
      )!;
      expect(progressBar).not.toBeNull();
      expect(progressBar.textContent).toContain('心跳正常');

      const logPre = jobCard.querySelector<HTMLElement>(
        '[data-testid="wb-bg-job-log-job-f00edeefa2c3"]',
      )!;
      expect(logPre).not.toBeNull();
      expect(logPre.classList.contains('is-empty')).toBe(true);
      expect(logPre.textContent).toContain('暂未收到 stdout / stderr 输出');

      // 2. Once stdout streams in, BOTH live status row and fleet job card MUST patch in-place
      // (same DOM nodes -> zero enter-animation replay, zero flicker, zero position shift!)
      ui.updateState(
        makeState({
          checkpoint: makeWaitCheckpoint({
            stdout: '[postgres] container ready\n[gateway] healthcheck passed on :8443\n',
            stdoutCursor: 64,
            totalStdoutBytes: 2273,
            lastOutputAtMs: now - 200,
          }),
        }),
      );

      expect(root.querySelector('[data-testid="wb-live-status"]')).toBe(liveStatus);
      const liveDetailUpdated = root.querySelector<HTMLElement>(
        '[data-testid="wb-live-status-detail"]',
      )!;
      expect(liveDetailUpdated).toBe(liveDetail);
      expect(liveDetailUpdated.textContent).toContain('[gateway] healthcheck passed on :8443');

      const updatedCard = root.querySelector<HTMLElement>(
        '[data-testid="wb-bg-job-card-job-f00edeefa2c3"]',
      )!;
      expect(updatedCard).toBe(jobCard);
      expect(updatedCard.textContent).toContain('2.2 KB');
      const updatedLog = updatedCard.querySelector<HTMLElement>(
        '[data-testid="wb-bg-job-log-job-f00edeefa2c3"]',
      )!;
      expect(updatedLog).toBe(logPre);
      expect(updatedLog.classList.contains('is-empty')).toBe(false);
      expect(updatedLog.textContent).toContain('[postgres] container ready');
      expect(updatedLog.textContent).toContain('[gateway] healthcheck passed on :8443');
    } finally {
      root.remove();
    }
  });

  it('highlights the selected sidebar project prominently with accent styling and aria-current', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = mountWorkbenchApp(root, makeController());
    ui.updateState(
      makeState({
        workspaces: [
          {
            workspaceId: 'ws-foundry',
            name: 'foundry',
            displayHint: 'D:/foundry',
            allowSendToGemini: true,
            lastUsedAtMs: 100,
          },
          {
            workspaceId: 'ws-gcb',
            name: 'gemini-coding-bridge',
            displayHint: 'D:/gemini-coding-bridge',
            allowSendToGemini: true,
            lastUsedAtMs: 200,
          },
        ],
        preferences: {
          ...makeState().preferences,
          selectedWorkspaceId: 'ws-gcb',
        },
      }),
    );

    const selectedHead = root.querySelector<HTMLElement>(
      '[data-testid="wb-sidebar-project"][data-project-key="gemini-coding-bridge"] .wb-sidebar-project-head',
    )!;
    const otherHead = root.querySelector<HTMLElement>(
      '[data-testid="wb-sidebar-project"][data-project-key="foundry"] .wb-sidebar-project-head',
    )!;
    expect(selectedHead.classList.contains('is-selected')).toBe(true);
    expect(selectedHead.querySelector('.wb-sidebar-project-btn')?.getAttribute('aria-current')).toBe(
      'true',
    );
    expect(otherHead.classList.contains('is-selected')).toBe(false);
    expect(otherHead.querySelector('.wb-sidebar-project-btn')?.getAttribute('aria-current')).toBeNull();

    const uxPolishCss = readFileSync(
      resolve(__dirname, '../entrypoints/workbench/ux-polish.css'),
      'utf-8',
    );
    expect(uxPolishCss).toMatch(
      /\.wb-sidebar-project-head\.is-selected \{[^}]*background: transparent;[^}]*color: var\(--text-link-hover\);/s,
    );
    expect(uxPolishCss).toMatch(
      /\.wb-sidebar-project-head\.is-selected \.wb-sidebar-project-btn \{[^}]*font-weight: 700;/s,
    );
    expect(uxPolishCss).toMatch(
      /\.wb-sidebar-project-head\.is-selected::before \{[^}]*background: var\(--accent-dot\);/s,
    );
    expect(uxPolishCss).toMatch(
      /\.wb-sidebar-project-head\.is-selected \.wb-sidebar-folder-icon \{[^}]*color: var\(--accent-dot\);/s,
    );
    root.remove();
  });

  it('renders right inspector tabs in order: 任务, 终端与调用, Diff, MCP, 配置项', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = mountWorkbenchApp(root, makeController());
    ui.updateState(makeState());

    const toggleRightBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-toggle-right"]');
    expect(toggleRightBtn).not.toBeNull();
    toggleRightBtn!.click();

    const tabButtons = Array.from(root.querySelectorAll<HTMLButtonElement>('.wb-right-tabs .wb-rtab'));
    expect(tabButtons.map((btn) => btn.dataset.testid)).toEqual([
      'wb-rtab-fleet',
      'wb-rtab-terminal',
      'wb-rtab-diff',
      'wb-rtab-mcp',
      'wb-rtab-progress',
    ]);
    expect(tabButtons.map((btn) => btn.textContent?.trim())).toEqual([
      '任务',
      '终端与调用',
      'Diff (0)',
      'MCP',
      '配置项',
    ]);
    root.remove();
  });

  it('defaults to Agent mode, smart approval, auto-continue enabled, and right inspector collapsed', async () => {
    expect(DEFAULT_PREFERENCES.mode).toBe('agent');
    expect(DEFAULT_PREFERENCES.approvalPolicy).toBe('smart');
    expect(DEFAULT_PREFERENCES.autoSend).toBe(true);
    expect(DEFAULT_PREFERENCES.showInPageMinimizeButton).toBe(false);
    expect(DEFAULT_PREFERENCES.showSidebarAccountEmail).toBe(false);

    const prevChrome = (globalThis as { chrome?: unknown }).chrome;
    (globalThis as { chrome?: unknown }).chrome = {
      storage: {
        local: {
          get: vi.fn(async () => ({})),
          set: vi.fn(async () => undefined),
        },
      },
    };
    try {
      const loaded = await loadPreferences();
      expect(loaded.mode).toBe('agent');
      expect(loaded.showInPageMinimizeButton).toBe(false);
      expect(loaded.showSidebarAccountEmail).toBe(false);
      expect(loaded.approvalPolicy).toBe('smart');
      expect(loaded.autoSend).toBe(true);
    } finally {
      (globalThis as { chrome?: unknown }).chrome = prevChrome;
    }

    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = mountWorkbenchApp(root, makeController());

    // Even before first state push, initial composer & right pane defaults match
    expect(root.querySelector('.wb-layout')?.classList.contains('hide-right')).toBe(true);
    expect(root.querySelector('[data-testid="wb-mode-picker-btn"]')?.textContent).toContain('Agent');
    expect(root.querySelector('[data-testid="wb-approval-policy-btn"]')?.textContent).toContain('智能放行');
    expect(root.querySelector<HTMLInputElement>('.wb-composer-left input[type="checkbox"]')?.checked).toBe(true);

    ui.updateState(
      makeState({
        preferences: {
          ...DEFAULT_PREFERENCES,
          selectedWorkspaceId: 'ws-1',
        },
      }),
    );

    const layout = root.querySelector<HTMLElement>('.wb-layout')!;
    expect(layout.classList.contains('hide-right')).toBe(true);
    expect(root.querySelector('.wb-topbar-right [data-testid="wb-btn-toggle-right"]')).not.toBeNull();
    expect(root.querySelector('[data-testid="wb-mode-picker-btn"]')?.textContent).toContain('Agent');
    expect(root.querySelector('[data-testid="wb-approval-policy-btn"]')?.textContent).toContain('智能放行');
    const autoCheck = root.querySelector<HTMLInputElement>('.wb-composer-left input[type="checkbox"]')!;
    expect(autoCheck).not.toBeNull();
    expect(autoCheck.checked).toBe(true);

    // Toggling the left pane must not persist showRight
    root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-toggle-left"]')!.click();
    const savedAfterLeftToggle = JSON.parse(
      window.localStorage.getItem(WORKBENCH_UI_STATE_STORAGE_KEY) || '{}',
    );
    expect(savedAfterLeftToggle.showLeft).toBe(false);
    expect(savedAfterLeftToggle.showRight).toBeUndefined();

    root.remove();

    // Even when legacy storage has showRight/splitShowRight = true, fresh mount and split->full toggle keep right panel collapsed
    window.localStorage.setItem(
      WORKBENCH_UI_STATE_STORAGE_KEY,
      JSON.stringify({ showLeft: true, showRight: true, splitShowRight: true }),
    );
    const rootLegacy = document.createElement('div');
    document.body.appendChild(rootLegacy);
    const uiLegacy = mountWorkbenchApp(rootLegacy, makeController(), { embedded: true });
    uiLegacy.updateState(makeState({ inPageWorkbenchMode: 'split' }));
    expect(rootLegacy.querySelector('.wb-layout')?.classList.contains('hide-right')).toBe(true);
    rootLegacy.querySelector<HTMLButtonElement>('[data-testid="wb-btn-toggle-split"]')!.click();
    expect(rootLegacy.querySelector('.wb-layout')?.classList.contains('hide-right')).toBe(true);
    const savedAfterSplitSwitch = JSON.parse(
      window.localStorage.getItem(WORKBENCH_UI_STATE_STORAGE_KEY) || '{}',
    );
    expect(savedAfterSplitSwitch.showRight).toBeUndefined();
    expect(savedAfterSplitSwitch.splitShowRight).toBeUndefined();
    rootLegacy.remove();
  });
});
