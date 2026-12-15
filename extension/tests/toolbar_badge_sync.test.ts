// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import backgroundDef, { deriveTabConversationKey } from '../entrypoints/background';
import { AgentRuntime } from '../src/agent/loop';
import { ToolClient } from '../src/native/client';
import { IndexedDbCheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';
import { WebModelPlatform } from '../src/storage/preferences';
import { DockDispatcher, DockSlot } from '../src/subagent/dock-dispatcher';
import { WorkerTabPool } from '../src/subagent/tab-pool';

const EXT_ID = 'gcb-badge-test-ext';

interface FakeTab {
  id: number;
  url?: string;
  pendingUrl?: string;
  windowId: number;
  index: number;
  active: boolean;
  groupId: number;
}

function makePersistedCheckpoint(overrides: Partial<TaskCheckpoint> & {
  sessionId: string;
  conversationKey: string;
  tabId: number;
}): TaskCheckpoint {
  const { sessionId, conversationKey, tabId, ...rest } = overrides;
  return {
    sessionId,
    platform: 'gemini',
    accountKey: 'test@example.com',
    projectName: 'gemini-coding-bridge',
    os: 'windows',
    binding: {
      tabId,
      documentId: `doc-${tabId}`,
      conversationKey,
      workspaceId: 'ws-main',
    },
    mode: 'agent',
    autoSend: true,
    state: 'COMPLETED',
    round: 10,
    maxRounds: 0,
    requestId: 'r10',
    pendingOutboundText: null,
    pendingNextRequestId: null,
    pendingNextRound: null,
    pendingApproval: null,
    activeJobId: null,
    operations: [],
    currentActivity: null,
    recentSummary: '任务完成',
    modifiedFiles: ['docs/README.md'],
    testStatus: 'pending_retest',
    pauseReason: null,
    aiQuestion: null,
    finalSummary: 'docs 目录整理完成',
    logs: [],
    updatedAtMs: Date.now(),
    ...rest,
  };
}

function createFakeChromeBadgeEnv(initialTabs: FakeTab[]) {
  const tabs = new Map<number, FakeTab>();
  for (const t of initialTabs) {
    tabs.set(t.id, { ...t });
  }
  const storageLocal = new Map<string, unknown>();

  type MessageListener = (
    msg: unknown,
    sender: chrome.runtime.MessageSender,
    sendResponse: (resp?: unknown) => void,
  ) => boolean | void;
  type TabRemovedListener = (tabId: number) => void;
  type TabUpdatedListener = (tabId: number, changeInfo: chrome.tabs.TabChangeInfo) => void;
  type TabActivatedListener = (activeInfo: { tabId: number; windowId: number }) => void;

  const messageListeners: MessageListener[] = [];
  const tabRemovedListeners: TabRemovedListener[] = [];
  const tabUpdatedListeners: TabUpdatedListener[] = [];
  const tabActivatedListeners: TabActivatedListener[] = [];

  const badgeHistory: Array<{ text: string; color?: string; title?: string }> = [];
  let currentBadge: { text: string; color?: string; title?: string } = { text: '' };

  const setBadgeText = vi.fn(async ({ text }: { text?: string }) => {
    currentBadge = { ...currentBadge, text: text ?? '' };
    badgeHistory.push({ ...currentBadge });
  });
  const setBadgeBackgroundColor = vi.fn(async ({ color }: { color: string }) => {
    currentBadge = { ...currentBadge, color };
    if (badgeHistory.length > 0) {
      badgeHistory[badgeHistory.length - 1]!.color = color;
    }
  });
  const setBadgeTextColor = vi.fn(async () => undefined);
  const setTitle = vi.fn(async ({ title }: { title: string }) => {
    currentBadge = { ...currentBadge, title };
    if (badgeHistory.length > 0) {
      badgeHistory[badgeHistory.length - 1]!.title = title;
    }
  });

  const sendMessageToTab = vi.fn(
    async (
      tabId: number,
      msg: { channel?: string; cmd?: string; url?: string },
    ): Promise<Record<string, unknown>> => {
      const tab = tabs.get(tabId);
      if (!tab) throw new Error('No tab');
      if (msg.cmd === 'getWorkbenchMode') return { ok: true, mode: 'full' };
      if (msg.cmd === 'setWorkbenchMode') return { ok: true, mode: 'full' };
      if (msg.cmd === 'getAccountIdentity') {
        return {
          ok: true,
          identity: {
            accountKey: 'test@example.com',
            email: 'test@example.com',
            label: 'test@example.com',
            source: 'dom',
          },
        };
      }
      if (msg.cmd === 'getSidebarConversations') return { ok: true, conversations: [] };
      if (msg.cmd === 'readTranscript') return { ok: true, transcript: { turns: [] } };
      if (msg.cmd === 'stopGeneration') return { ok: true };
      if (msg.cmd === 'snapshot') {
        const rawUrl = tab.url ?? '';
        const isAiStudio = rawUrl.startsWith('https://aistudio.google.com');
        const platform: WebModelPlatform = isAiStudio ? 'aistudio' : 'gemini';
        const convKey = deriveTabConversationKey(platform, tab) ?? 'conv:new';
        return {
          ok: true,
          snapshot: {
            route: rawUrl ? new URL(rawUrl).pathname : '/app',
            documentId: `doc-${tabId}`,
            conversationKey: convKey,
            generating: false,
            draft: '',
            assistantTurnCount: convKey === 'conv:new' ? 0 : 1,
            userTurnCount: convKey === 'conv:new' ? 0 : 1,
            assistantMessageKey: convKey === 'conv:new' ? null : `a-${tabId}`,
            userMessageKey: convKey === 'conv:new' ? null : `u-${tabId}`,
            text: '',
            gcbCodeBlocks: [],
            error: null,
            platformBlocked: false,
            composerReady: true,
          },
        };
      }
      if (msg.cmd === 'navigateConversation' && msg.url) {
        tab.url = msg.url;
        tab.pendingUrl = undefined;
        return { ok: true, method: 'spa' };
      }
      return { ok: true };
    },
  );

  const matchesPattern = (url: string | undefined, pattern: string): boolean => {
    if (!url) return false;
    return pattern.endsWith('*') ? url.startsWith(pattern.slice(0, -1)) : url === pattern;
  };

  const fakeChrome = {
    runtime: {
      id: EXT_ID,
      getURL: (p: string) => `chrome-extension://${EXT_ID}${p.startsWith('/') ? p : `/${p}`}`,
      onInstalled: { addListener: vi.fn() },
      onStartup: { addListener: vi.fn() },
      onSuspend: { addListener: vi.fn() },
      onConnect: { addListener: vi.fn() },
      onMessage: {
        addListener: (cb: MessageListener) => {
          messageListeners.push(cb);
        },
      },
      connectNative: vi.fn(() => {
        throw new Error('no native host in badge sync test');
      }),
    },
    action: {
      setBadgeText,
      setBadgeBackgroundColor,
      setBadgeTextColor,
      setTitle,
    },
    sidePanel: {
      setPanelBehavior: vi.fn(async () => undefined),
    },
    storage: {
      local: {
        get: vi.fn(async (key?: string | string[] | Record<string, unknown>) => {
          if (typeof key === 'string') {
            return storageLocal.has(key) ? { [key]: storageLocal.get(key) } : {};
          }
          if (Array.isArray(key)) {
            const out: Record<string, unknown> = {};
            for (const k of key) {
              if (storageLocal.has(k)) out[k] = storageLocal.get(k);
            }
            return out;
          }
          const out: Record<string, unknown> = {};
          for (const [k, v] of storageLocal.entries()) out[k] = v;
          return out;
        }),
        set: vi.fn(async (items: Record<string, unknown>) => {
          for (const [k, v] of Object.entries(items)) storageLocal.set(k, v);
        }),
        remove: vi.fn(async (keys: string | string[]) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) storageLocal.delete(k);
        }),
      },
    },
    tabs: {
      get: vi.fn(async (tabId: number) => {
        const t = tabs.get(tabId);
        if (!t) throw new Error(`No tab ${tabId}`);
        return { ...t };
      }),
      query: vi.fn(async (queryInfo: chrome.tabs.QueryInfo) =>
        Array.from(tabs.values())
          .filter((t) => {
            if (typeof queryInfo.active === 'boolean' && t.active !== queryInfo.active) return false;
            if (typeof queryInfo.windowId === 'number' && t.windowId !== queryInfo.windowId) return false;
            if (typeof queryInfo.url === 'string' && !matchesPattern(t.url, queryInfo.url)) return false;
            return true;
          })
          .map((t) => ({ ...t })),
      ),
      create: vi.fn(async () => ({ id: 999 })),
      update: vi.fn(async (tabId: number, props: chrome.tabs.UpdateProperties) => {
        const tab = tabs.get(tabId);
        if (!tab) throw new Error(`No tab ${tabId}`);
        if (props.active) {
          for (const other of tabs.values()) {
            if (other.windowId === tab.windowId) other.active = false;
          }
          tab.active = true;
        }
        if (typeof props.url === 'string') {
          tab.url = props.url;
          tab.pendingUrl = undefined;
        }
        return { ...tab };
      }),
      remove: vi.fn(async (tabId: number) => {
        tabs.delete(tabId);
      }),
      sendMessage: sendMessageToTab,
      onRemoved: {
        addListener: (cb: TabRemovedListener) => tabRemovedListeners.push(cb),
      },
      onUpdated: {
        addListener: (cb: TabUpdatedListener) => tabUpdatedListeners.push(cb),
      },
      onActivated: {
        addListener: (cb: TabActivatedListener) => tabActivatedListeners.push(cb),
      },
    },
    windows: {
      WINDOW_ID_NONE: -1,
      update: vi.fn(async (windowId: number) => ({ id: windowId, focused: true })),
      onFocusChanged: { addListener: vi.fn() },
    },
  };

  (globalThis as unknown as { chrome: unknown }).chrome = fakeChrome;
  backgroundDef.main();

  const dispatchUiAction = async <T = Record<string, unknown>>(
    msg: Record<string, unknown>,
    sender: Partial<chrome.runtime.MessageSender> = {},
  ): Promise<T> => {
    const fullSender: chrome.runtime.MessageSender = {
      id: EXT_ID,
      url: `chrome-extension://${EXT_ID}/workbench.html?embedded=1`,
      ...sender,
    };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('UI action response timeout')), 5000);
      for (const listener of messageListeners) {
        const handled = listener(msg, fullSender, (resp) => {
          clearTimeout(timer);
          resolve(resp as T);
        });
        if (handled) return;
      }
      clearTimeout(timer);
      reject(new Error('Unhandled UI action'));
    });
  };

  const emitAdapterRouteChanged = (tabId: number, url: string, conversationKey: string) => {
    const tab = tabs.get(tabId);
    const previousKey = tab ? (deriveTabConversationKey('gemini', tab) ?? 'conv:new') : 'conv:new';
    if (tab) {
      tab.url = url;
      tab.pendingUrl = undefined;
    }
    const sender: chrome.runtime.MessageSender = {
      id: EXT_ID,
      url,
      frameId: 0,
      documentId: `doc-${tabId}`,
      tab: { id: tabId, url, index: 0, windowId: 1, active: true, highlighted: true, incognito: false, pinned: false, selected: true, discarded: false, autoDiscardable: false, groupId: -1 },
    };
    for (const listener of messageListeners) {
      listener(
        {
          channel: 'gcb:adapter-event',
          event: {
            type: 'route_changed',
            previousKey,
            currentKey: conversationKey,
            snapshot: {
              route: new URL(url).pathname,
              documentId: `doc-${tabId}`,
              conversationKey,
              generating: false,
              draft: '',
              assistantTurnCount: 0,
              userTurnCount: 0,
              assistantMessageKey: null,
              userMessageKey: null,
              text: '',
              gcbCodeBlocks: [],
              error: null,
            },
          },
        },
        sender,
        () => undefined,
      );
    }
  };

  const emitTabUpdatedComplete = (tabId: number) => {
    for (const cb of tabUpdatedListeners) {
      cb(tabId, { status: 'complete' });
    }
  };

  const emitTabRemoved = (tabId: number) => {
    tabs.delete(tabId);
    for (const cb of tabRemovedListeners) {
      cb(tabId);
    }
  };

  return {
    tabs,
    getBadge: () => ({ ...currentBadge }),
    badgeHistory,
    setBadgeText,
    setTitle,
    dispatchUiAction,
    emitAdapterRouteChanged,
    emitTabUpdatedComplete,
    emitTabRemoved,
  };
}

describe('Extension toolbar icon badge synchronization', () => {
  const originalChrome = (globalThis as unknown as { chrome?: unknown }).chrome;

  afterEach(async () => {
    (globalThis as unknown as { chrome?: unknown }).chrome = originalChrome;
    vi.restoreAllMocks();
    const store = new IndexedDbCheckpointStore();
    await store.clearAll().catch(() => undefined);
  });

  it('shows green ✓ (never red 介入) when foreground tab is COMPLETED and background tab holds a non-attention PAUSED session', async () => {
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();

    // Tab 1: earlier conversation that was stopped / paused without needing intervention
    await store.saveCheckpoint(
      makePersistedCheckpoint({
        sessionId: 's-bg-stopped',
        conversationKey: 'conv:bgstopped111',
        tabId: 1,
        state: 'PAUSED',
        pauseReason: '任务已停止，子代理、本地子进程与临时授权已回收',
        aiQuestion: null,
      }),
    );
    // Tab 2: active conversation completed cleanly (like `docs目录整理一下`)
    await store.saveCheckpoint(
      makePersistedCheckpoint({
        sessionId: 's-fg-done',
        conversationKey: 'conv:77dc79c41a6f7d8f',
        tabId: 2,
        state: 'COMPLETED',
        finalSummary: 'docs 目录整理完成',
      }),
    );

    const env = createFakeChromeBadgeEnv([
      {
        id: 1,
        url: 'https://gemini.google.com/app/bgstopped111',
        windowId: 1,
        index: 0,
        active: false,
        groupId: -1,
      },
      {
        id: 2,
        url: 'https://gemini.google.com/app/77dc79c41a6f7d8f',
        windowId: 1,
        index: 1,
        active: true,
        groupId: -1,
      },
    ]);

    // Cold boot before any tab sync must clear any stale persisted badge (no fallbackLatestCheckpoint leak)
    await vi.waitFor(() => {
      expect(env.setBadgeText).toHaveBeenCalled();
    });
    expect(env.getBadge().text).toBe('');

    // Load Tab 1 (stopped PAUSED) into its live slot -> stays idle (not red 介入)
    await env.dispatchUiAction(
      {
        channel: 'gcb:ui-action',
        action: 'switchConversation',
        platform: 'gemini',
        conversationKey: 'conv:bgstopped111',
        targetTabId: 1,
      },
      { tab: { id: 1, url: 'https://gemini.google.com/app/bgstopped111' } as chrome.tabs.Tab },
    );
    expect(env.getBadge().text).toBe('');

    // Load Tab 2 (COMPLETED) into its live slot -> toolbar badge becomes green ✓, NOT red 介入!
    await env.dispatchUiAction(
      {
        channel: 'gcb:ui-action',
        action: 'switchConversation',
        platform: 'gemini',
        conversationKey: 'conv:77dc79c41a6f7d8f',
        targetTabId: 2,
      },
      { tab: { id: 2, url: 'https://gemini.google.com/app/77dc79c41a6f7d8f' } as chrome.tabs.Tab },
    );

    await vi.waitFor(() => {
      expect(env.getBadge().text).toBe('✓');
    });
    expect(env.getBadge().color).toBe('#16a34a');
    expect(env.getBadge().title).toBe('Gemini Coding Bridge · 任务已完成');
  });

  it('clears residual attention flags on AgentRuntime.stop() and clears the toolbar badge', async () => {
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();

    await store.saveCheckpoint(
      makePersistedCheckpoint({
        sessionId: 's-attn-stop',
        conversationKey: 'conv:attnstop222',
        tabId: 10,
        state: 'PAUSED',
        aiQuestion: '请问是否继续执行数据库迁移？',
        driftPaused: true,
        platformBlockedPaused: true,
        routeMismatchPaused: true,
        pauseReason: 'AI 提问',
      }),
    );

    const env = createFakeChromeBadgeEnv([
      {
        id: 10,
        url: 'https://gemini.google.com/app/attnstop222',
        windowId: 1,
        index: 0,
        active: true,
        groupId: -1,
      },
    ]);

    await env.dispatchUiAction(
      {
        channel: 'gcb:ui-action',
        action: 'switchConversation',
        platform: 'gemini',
        conversationKey: 'conv:attnstop222',
        targetTabId: 10,
      },
      { tab: { id: 10, url: 'https://gemini.google.com/app/attnstop222' } as chrome.tabs.Tab },
    );
    await vi.waitFor(() => {
      expect(env.getBadge().text).toBe('介入');
    });

    // Stopping the task must clear ALL attention flags and reset the toolbar badge to empty!
    const stopRes = await env.dispatchUiAction<{ ok: boolean; state: { checkpoint: TaskCheckpoint } }>(
      {
        channel: 'gcb:ui-action',
        action: 'stop',
        targetTabId: 10,
      },
      { tab: { id: 10, url: 'https://gemini.google.com/app/attnstop222' } as chrome.tabs.Tab },
    );
    expect(stopRes.ok).toBe(true);
    expect(stopRes.state.checkpoint.aiQuestion).toBeNull();
    expect(stopRes.state.checkpoint.driftPaused).toBe(false);
    expect(stopRes.state.checkpoint.platformBlockedPaused).toBe(false);
    expect(stopRes.state.checkpoint.routeMismatchPaused).toBe(false);

    await vi.waitFor(() => {
      expect(env.getBadge().text).toBe('');
    });
    expect(env.getBadge().title).toBe('Gemini Coding Bridge');
  });

  it('detaches zombie slots when a tab navigates away to a non-model URL (redacted url: undefined) or resets/closes', async () => {
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();

    await store.saveCheckpoint(
      makePersistedCheckpoint({
        sessionId: 's-failed-tab',
        conversationKey: 'conv:failedtab333',
        tabId: 20,
        state: 'FAILED',
        pauseReason: '执行失败',
      }),
    );
    await store.saveCheckpoint(
      makePersistedCheckpoint({
        sessionId: 's-done-tab',
        conversationKey: 'conv:donetab444',
        tabId: 21,
        state: 'COMPLETED',
      }),
    );

    const env = createFakeChromeBadgeEnv([
      {
        id: 20,
        url: 'https://gemini.google.com/app/failedtab333',
        windowId: 1,
        index: 0,
        active: false,
        groupId: -1,
      },
      {
        id: 21,
        url: 'https://gemini.google.com/app/donetab444',
        windowId: 1,
        index: 1,
        active: true,
        groupId: -1,
      },
    ]);

    // Load both tabs: failed tab triggers 介入
    await env.dispatchUiAction(
      {
        channel: 'gcb:ui-action',
        action: 'switchConversation',
        platform: 'gemini',
        conversationKey: 'conv:failedtab333',
        targetTabId: 20,
      },
      { tab: { id: 20, url: 'https://gemini.google.com/app/failedtab333' } as chrome.tabs.Tab },
    );
    await env.dispatchUiAction(
      {
        channel: 'gcb:ui-action',
        action: 'switchConversation',
        platform: 'gemini',
        conversationKey: 'conv:donetab444',
        targetTabId: 21,
      },
      { tab: { id: 21, url: 'https://gemini.google.com/app/donetab444' } as chrome.tabs.Tab },
    );
    await vi.waitFor(() => {
      expect(env.getBadge().text).toBe('介入');
    });

    // User navigates Tab 20 to GitHub (under ADR-02 minimal host_permissions, Chrome redacts url to undefined)
    env.tabs.get(20)!.url = undefined;
    env.tabs.get(20)!.pendingUrl = undefined;
    env.emitTabUpdatedComplete(20);

    // Zombie slot is detached and badge immediately switches to Tab 21's green ✓!
    await vi.waitFor(() => {
      expect(env.getBadge().text).toBe('✓');
    });

    // Resetting Tab 21 clears the badge to '' instead of falling back to fallbackLatestCheckpoint
    await env.dispatchUiAction(
      {
        channel: 'gcb:ui-action',
        action: 'resetSession',
        forceInPlace: true,
        targetTabId: 21,
      },
      { tab: { id: 21, url: 'https://gemini.google.com/app/donetab444' } as chrome.tabs.Tab },
    );
    await vi.waitFor(() => {
      expect(env.getBadge().text).toBe('');
    });
  });

  it('re-syncs a tracked slot and clears the badge on route_changed even when no UI ports are connected', async () => {
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();

    await store.saveCheckpoint(
      makePersistedCheckpoint({
        sessionId: 's-failed-nav',
        conversationKey: 'conv:failednav555',
        tabId: 30,
        state: 'FAILED',
        pauseReason: '执行失败',
      }),
    );

    const env = createFakeChromeBadgeEnv([
      {
        id: 30,
        url: 'https://gemini.google.com/app/failednav555',
        windowId: 1,
        index: 0,
        active: true,
        groupId: -1,
      },
    ]);

    await env.dispatchUiAction(
      {
        channel: 'gcb:ui-action',
        action: 'switchConversation',
        platform: 'gemini',
        conversationKey: 'conv:failednav555',
        targetTabId: 30,
      },
      { tab: { id: 30, url: 'https://gemini.google.com/app/failednav555' } as chrome.tabs.Tab },
    );
    await vi.waitFor(() => {
      expect(env.getBadge().text).toBe('介入');
    });

    // With uiPorts.size === 0, user navigates Tab 30 to a fresh New Chat -> route_changed updates slot & clears badge
    env.emitAdapterRouteChanged(30, 'https://gemini.google.com/app', 'conv:new');
    await vi.waitFor(() => {
      expect(env.getBadge().text).toBe('');
    });
  });

  it('DockDispatcher.listLiveDockTaskSummaries avoids false 待发 during autoSend and deduplicates followups', () => {
    const fakeHost = {
      onHostCommand: undefined,
    } as unknown as ToolClient;
    const fakePool = {
      acquire: vi.fn(),
    } as unknown as WorkerTabPool;

    const dispatcher = new DockDispatcher({
      host: fakeHost,
      pool: fakePool,
    });

    const autoSendCp = makePersistedCheckpoint({
      sessionId: 's-dock-1',
      conversationKey: 'conv:dock1',
      tabId: 77,
      state: 'SEND_RESULT',
      autoSend: true,
      sendingOutbound: true,
      pendingOutboundText: '```gcb\n{"v":1,"type":"results"}\n```',
    });

    const run = {
      taskId: 'task-2',
      convId: 'dock-conv-1',
      sessionId: 's-dock-1',
      workspaceId: 'ws-main',
      workspaceRoot: 'E:\\repo',
      effectiveRoot: 'E:\\repo',
      callerAgent: 'Antigravity',
      platform: 'gemini' as WebModelPlatform,
      mode: 'agent' as const,
      autoApproveSafeEdits: true,
      slot: {
        slotId: 'slot-1',
        tabId: 77,
        taskId: 'task-2',
        convId: 'dock-conv-1',
        sessionId: 's-dock-1',
        workspaceId: 'ws-main',
        workspaceRoot: 'E:\\repo',
        effectiveRoot: 'E:\\repo',
        callerAgent: 'Antigravity',
        platform: 'gemini' as WebModelPlatform,
        state: 'thinking' as DockSlot['state'],
        turnsUsed: 2,
        lastActiveAtMs: Date.now(),
      },
      runtime: null as AgentRuntime | null,
      lease: null,
      parkedSlotId: null,
      cancelled: false,
      takenOver: false,
      startedAtMs: Date.now() - 5000,
      latestCheckpoint: autoSendCp,
    };

    // Simulate two taskIds pointing to the same run after handleFollowup
    const internalRuns = (dispatcher as unknown as { runsByTaskId: Map<string, unknown> }).runsByTaskId;
    internalRuns.set('task-1', run);
    internalRuns.set('task-2', run);

    const summaries = dispatcher.listLiveDockTaskSummaries();
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.hasPendingOutbound).toBe(false);
    expect(summaries[0]!.isAutoSending).toBe(true);

    // During a queued followup before turn 2 emits, stale COMPLETED checkpoint must report BINDING (running)
    run.slot.state = 'queued';
    run.latestCheckpoint = makePersistedCheckpoint({
      sessionId: 's-dock-1',
      conversationKey: 'conv:dock1',
      tabId: 77,
      state: 'COMPLETED',
    });
    const queuedSummaries = dispatcher.listLiveDockTaskSummaries();
    expect(queuedSummaries).toHaveLength(1);
    expect(queuedSummaries[0]!.state).toBe('BINDING');

    // Once cancelled or parked (completed), it leaves live Dock summaries cleanly
    run.slot.state = 'parked';
    expect(dispatcher.listLiveDockTaskSummaries()).toHaveLength(0);

    dispatcher.dispose();
  });
});
