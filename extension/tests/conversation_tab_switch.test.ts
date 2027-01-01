// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import backgroundDef, {
  buildNewConversationTabCreateProperties,
  createUngroupedTab,
  deriveTabConversationKey,
  groupBackgroundWorkerTab,
  hasStartedTabConversation,
  isExternalTabConversation,
  resolveExistingConversationTabId,
  resolveWorkerConversationTabId,
  TAB_GROUP_ID_NONE,
} from '../entrypoints/background';
import { WebModelPlatform } from '../src/storage/preferences';

const EXT_ID = 'gcb-test-ext-id';

interface FakeTab {
  id: number;
  url?: string;
  pendingUrl?: string;
  windowId: number;
  index: number;
  active: boolean;
  groupId: number;
  pinned?: boolean;
  openerTabId?: number;
}

function createFakeChromeEnv(
  initialTabs: FakeTab[],
  opts?: { autoGroupOnOpener?: boolean; enableFakeHost?: boolean },
) {
  const tabs = new Map<number, FakeTab>();
  for (const t of initialTabs) {
    tabs.set(t.id, { ...t });
  }
  let nextTabId = Math.max(0, ...initialTabs.map((t) => t.id)) + 1;
  let nextGroupId = 100;
  const storageLocal = new Map<string, unknown>();

  type MessageListener = (
    msg: unknown,
    sender: chrome.runtime.MessageSender,
    sendResponse: (resp?: unknown) => void,
  ) => boolean | void;
  const messageListeners: MessageListener[] = [];

  const sendMessageToTab = vi.fn(
    async (
      tabId: number,
      msg: { channel?: string; cmd?: string; url?: string },
    ): Promise<Record<string, unknown>> => {
      const tab = tabs.get(tabId);
      if (!tab) throw new Error('No tab');
      if (msg.cmd === 'getWorkbenchMode') {
        return { ok: true, mode: 'full' };
      }
      if (msg.cmd === 'setWorkbenchMode') {
        return { ok: true, mode: 'full' };
      }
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
      if (msg.cmd === 'getSidebarConversations') {
        return { ok: true, conversations: [] };
      }
      if (msg.cmd === 'readTranscript') {
        return { ok: true, transcript: { turns: [] } };
      }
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
      if (msg.cmd === 'attachImages') {
        return { ok: true, attachedCount: 1, previewCount: 1, previewDelta: 1 };
      }
      if (msg.cmd === 'send') {
        return {
          ok: true,
          receipt: {
            ok: true,
            submittedAtMs: Date.now(),
            userMessageKey: `u-sent-${tabId}`,
            assistantBaselineKey: null,
            assistantBaselineCount: 0,
          },
        };
      }
      return { ok: true };
    },
  );

  const tabsCreate = vi.fn(async (createProps: chrome.tabs.CreateProperties) => {
    const id = nextTabId++;
    const windowId = createProps.windowId ?? 1;
    const windowTabs = Array.from(tabs.values())
      .filter((t) => t.windowId === windowId)
      .sort((a, b) => a.index - b.index);
    const index =
      typeof createProps.index === 'number' ? createProps.index : windowTabs.length;
    if (createProps.active) {
      for (const wt of windowTabs) wt.active = false;
    }
    const opener =
      typeof createProps.openerTabId === 'number' ? tabs.get(createProps.openerTabId) : undefined;
    const autoGroupId =
      opts?.autoGroupOnOpener && opener && opener.groupId >= 0
        ? opener.groupId
        : TAB_GROUP_ID_NONE;
    const created: FakeTab = {
      id,
      url: createProps.url,
      windowId,
      index,
      active: Boolean(createProps.active),
      groupId: autoGroupId,
      openerTabId: createProps.openerTabId,
    };
    tabs.set(id, created);
    return { ...created };
  });

  const tabsUpdate = vi.fn(async (tabId: number, props: chrome.tabs.UpdateProperties) => {
    const tab = tabs.get(tabId);
    if (!tab) throw new Error(`Tab ${tabId} not found`);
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
  });

  const tabsGroup = vi.fn(async (options: chrome.tabs.GroupOptions) => {
    const rawIds = options.tabIds;
    const ids = Array.isArray(rawIds) ? rawIds : typeof rawIds === 'number' ? [rawIds] : [];
    for (const id of ids) {
      const t = tabs.get(id);
      if (!t) throw new Error(`No tab with id: ${id}`);
      if (t.pinned) throw new Error('Pinned tabs cannot be grouped');
    }
    const gid = typeof options.groupId === 'number' ? options.groupId : nextGroupId++;
    for (const id of ids) {
      const t = tabs.get(id)!;
      t.groupId = gid;
    }
    return gid;
  });

  const tabsUngroup = vi.fn(async (rawIds: number | number[]) => {
    const ids = Array.isArray(rawIds) ? rawIds : [rawIds];
    for (const id of ids) {
      const tab = tabs.get(id);
      if (!tab) throw new Error(`No tab with id: ${id}`);
      tab.groupId = TAB_GROUP_ID_NONE;
    }
  });

  const windowsUpdate = vi.fn(async (windowId: number, _info: chrome.windows.UpdateInfo) => ({
    id: windowId,
    focused: true,
  }));

  const matchesPattern = (url: string | undefined, pattern: string): boolean => {
    if (!url) return false;
    if (pattern.endsWith('*')) {
      return url.startsWith(pattern.slice(0, -1));
    }
    return url === pattern;
  };

  const fakeChrome = {
    runtime: {
      id: EXT_ID,
      getURL: (p: string) => `chrome-extension://${EXT_ID}${p.startsWith('/') ? p : `/${p}`}`,
      onInstalled: { addListener: vi.fn() },
      onConnect: { addListener: vi.fn() },
      onMessage: {
        addListener: (cb: MessageListener) => {
          messageListeners.push(cb);
        },
      },
      connectNative: vi.fn(() => {
        if (!opts?.enableFakeHost) {
          throw new Error('no native host in unit test');
        }
        const msgListeners: Array<(msg: unknown) => void> = [];
        return {
          onMessage: { addListener: (cb: (msg: unknown) => void) => msgListeners.push(cb) },
          onDisconnect: { addListener: vi.fn() },
          disconnect: vi.fn(),
          postMessage: (req: { id: string; method: string; params?: Record<string, unknown> }) => {
            let result: Record<string, unknown> = {};
            if (req.method === 'hello') {
              result = {
                hostName: 'com.geminicoding.bridge',
                hostVersion: '0.2.0',
                protocolVersion: 1,
                os: 'windows',
                arch: 'x86_64',
                maxFrameBytes: 262144,
                capabilities: ['fs', 'jobs', 'git'],
                privilegeNotice: 'test',
              };
            } else if (req.method === 'workspace.list') {
              result = {
                workspaces: [
                  {
                    workspaceId: 'ws-main',
                    name: 'gemini-coding-bridge',
                    displayHint: 'E:\\winsegit\\gemini-coding-bridge',
                    allowSendToGemini: true,
                    lastUsedAtMs: Date.now(),
                  },
                ],
              };
            } else if (req.method === 'session.bind') {
              result = {
                sessionId: req.params?.sessionId ?? 's-1',
                workspaceId: req.params?.workspaceId ?? 'ws-main',
                projectName: 'gemini-coding-bridge',
              };
            } else if (req.method === 'projects.get') {
              result = { exists: false, projects: [] };
            } else if (req.method === 'mcp.list_servers' || req.method === 'mcp.refresh_tools') {
              result = {
                servers: [],
                tools: [],
                projectMcpPath: null,
                projectMcpTrusted: false,
                projectMcpServerCount: 0,
              };
            } else if (req.method === 'history.list') {
              result = { exists: true, items: [], total: 0, truncated: false };
            } else if (req.method === 'history.put' || req.method === 'history.delete') {
              result = { ok: true };
            }
            queueMicrotask(() => {
              for (const cb of msgListeners) {
                cb({ v: 1, id: req.id, ok: true, result });
              }
            });
          },
        };
      }),
    },
    action: {
      setBadgeText: vi.fn(async () => undefined),
      setBadgeBackgroundColor: vi.fn(async () => undefined),
      setBadgeTextColor: vi.fn(async () => undefined),
      setTitle: vi.fn(async () => undefined),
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
      query: vi.fn(async (queryInfo: chrome.tabs.QueryInfo) => {
        return Array.from(tabs.values())
          .filter((t) => {
            if (typeof queryInfo.active === 'boolean' && t.active !== queryInfo.active) {
              return false;
            }
            if (typeof queryInfo.windowId === 'number' && t.windowId !== queryInfo.windowId) {
              return false;
            }
            if (typeof queryInfo.url === 'string' && !matchesPattern(t.url, queryInfo.url)) {
              return false;
            }
            return true;
          })
          .map((t) => ({ ...t }));
      }),
      create: tabsCreate,
      update: tabsUpdate,
      group: tabsGroup,
      ungroup: tabsUngroup,
      remove: vi.fn(async (tabId: number) => {
        tabs.delete(tabId);
      }),
      sendMessage: sendMessageToTab,
      onRemoved: { addListener: vi.fn() },
      onUpdated: { addListener: vi.fn() },
      onActivated: { addListener: vi.fn() },
    },
    windows: {
      update: windowsUpdate,
    },
    // Intentionally omit `tabGroups` to match minimal MV3 manifest permissions (ADR-02).
  };

  (globalThis as unknown as { chrome: unknown }).chrome = fakeChrome;
  backgroundDef.main();

  const dispatchUiAction = async <T = Record<string, unknown>>(
    msg: Record<string, unknown>,
    sender: Partial<chrome.runtime.MessageSender>,
  ): Promise<T> => {
    const fullSender: chrome.runtime.MessageSender = {
      id: EXT_ID,
      url: `chrome-extension://${EXT_ID}/workbench.html?embedded=1`,
      ...sender,
    };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('switchConversation response timeout')), 5000);
      let handled = false;
      for (const listener of messageListeners) {
        const asyncResp = listener(msg, fullSender, (resp) => {
          clearTimeout(timer);
          resolve(resp as T);
        });
        if (asyncResp) {
          handled = true;
          break;
        }
      }
      if (!handled) {
        clearTimeout(timer);
        reject(new Error('Message was not handled by background listener'));
      }
    });
  };

  return {
    tabs,
    tabsCreate,
    tabsUpdate,
    tabsGroup,
    tabsUngroup,
    windowsUpdate,
    sendMessageToTab,
    dispatchUiAction,
  };
}

describe('sidebar conversation switching and tab grouping', () => {
  const originalChrome = (globalThis as unknown as { chrome?: unknown }).chrome;

  afterEach(() => {
    (globalThis as unknown as { chrome?: unknown }).chrome = originalChrome;
    vi.restoreAllMocks();
  });

  describe('deriveTabConversationKey & hasStartedTabConversation', () => {
    it('prefers pendingUrl over committed url and handles multi-account Gemini & AI Studio routes', () => {
      expect(
        deriveTabConversationKey('gemini', {
          url: 'https://gemini.google.com/u/1/app/old111',
          pendingUrl: 'https://gemini.google.com/u/1/app/new222',
        }),
      ).toBe('conv:new222');

      expect(
        deriveTabConversationKey('gemini', {
          url: '',
          pendingUrl: 'https://gemini.google.com/app/loading99',
        }),
      ).toBe('conv:loading99');

      expect(
        deriveTabConversationKey('aistudio', {
          url: 'https://aistudio.google.com/u/2/prompts/new_chat',
        }),
      ).toBe('conv:new');

      expect(
        deriveTabConversationKey('aistudio', {
          url: 'https://aistudio.google.com/prompts/prompt-abc',
        }),
      ).toBe('aistudio:prompt:prompt-abc');

      expect(
        deriveTabConversationKey('gemini', {
          url: 'https://aistudio.google.com/prompts/prompt-abc',
        }),
      ).toBeNull();
    });

    it('treats blank New Chat pages (including unsent drafts or stale completed old checkpoints) as not started', () => {
      expect(
        hasStartedTabConversation({
          platform: 'gemini',
          tab: { url: 'https://gemini.google.com/app' },
          snapshot: {
            conversationKey: 'conv:new',
            generating: false,
            userTurnCount: 0,
            assistantTurnCount: 0,
          },
          checkpoint: null,
        }),
      ).toBe(false);

      expect(
        hasStartedTabConversation({
          platform: 'aistudio',
          tab: { url: 'https://aistudio.google.com/prompts/new_chat' },
          snapshot: null,
          checkpoint: null,
        }),
      ).toBe(false);

      // Tab manually navigated to New Chat while old idle COMPLETED checkpoint has not been cleared yet
      expect(
        hasStartedTabConversation({
          platform: 'gemini',
          tab: { url: 'https://gemini.google.com/app' },
          snapshot: {
            conversationKey: 'conv:new',
            generating: false,
            userTurnCount: 0,
            assistantTurnCount: 0,
          },
          checkpoint: {
            state: 'COMPLETED',
            platform: 'gemini',
            round: 2,
            messages: [],
            pendingApproval: null,
            pendingOutboundText: null,
            binding: {
              tabId: 10,
              documentId: 'doc-10',
              conversationKey: 'conv:old',
              workspaceId: 'ws-1',
            },
          },
        }),
      ).toBe(false);

      // Actively navigating back to blank New Chat (`pendingUrl` overrides stale old snapshot)
      expect(
        hasStartedTabConversation({
          platform: 'gemini',
          tab: {
            url: 'https://gemini.google.com/app/old',
            pendingUrl: 'https://gemini.google.com/app',
          },
          snapshot: {
            conversationKey: 'conv:old',
            generating: false,
            userTurnCount: 2,
            assistantTurnCount: 2,
          },
          checkpoint: null,
        }),
      ).toBe(false);
    });

    it('detects started conversations across URL keys, live conv:new turns, running tasks, and pending approvals', () => {
      // Idle/native conversation with no checkpoint
      expect(
        hasStartedTabConversation({
          platform: 'gemini',
          tab: { url: 'https://gemini.google.com/app/native123' },
          snapshot: null,
          checkpoint: null,
        }),
      ).toBe(true);

      // Brand-new conv:new still generating first turn
      expect(
        hasStartedTabConversation({
          platform: 'gemini',
          tab: { url: 'https://gemini.google.com/app' },
          snapshot: {
            conversationKey: 'conv:new',
            generating: true,
            userTurnCount: 1,
            assistantTurnCount: 0,
          },
          checkpoint: null,
        }),
      ).toBe(true);

      // Brand-new conv:new whose checkpoint already started (e.g. failed/paused before route changed)
      expect(
        hasStartedTabConversation({
          platform: 'gemini',
          tab: { url: 'https://gemini.google.com/app' },
          snapshot: {
            conversationKey: 'conv:new',
            generating: false,
            userTurnCount: 0,
            assistantTurnCount: 0,
          },
          checkpoint: {
            state: 'FAILED',
            platform: 'gemini',
            round: 1,
            messages: [],
            pendingApproval: null,
            pendingOutboundText: null,
            binding: {
              tabId: 10,
              documentId: 'doc-10',
              conversationKey: 'conv:new',
              workspaceId: 'ws-1',
            },
          },
        }),
      ).toBe(true);

      // Paused checkpoint holding an unapproved action even if URL drifted to New Chat
      expect(
        hasStartedTabConversation({
          platform: 'gemini',
          tab: { url: 'https://gemini.google.com/app' },
          snapshot: {
            conversationKey: 'conv:new',
            generating: false,
            userTurnCount: 0,
            assistantTurnCount: 0,
          },
          checkpoint: {
            state: 'PAUSED',
            platform: 'gemini',
            round: 1,
            messages: [],
            pendingOutboundText: null,
            pendingApproval: {
              callId: 'call-1',
              operationId: 'op-1',
              toolName: 'run_command',
              args: {},
              preview: {
                operationId: 'op-1',
                tool: 'run_command',
                requiresApproval: true,
                summary: 'npm test',
                expectedHashes: [],
                risks: [],
              },
            },
            binding: {
              tabId: 10,
              documentId: 'doc-10',
              conversationKey: 'conv:old',
              workspaceId: 'ws-1',
            },
          },
        }),
      ).toBe(true);
    });
  });

  describe('resolveExistingConversationTabId', () => {
    it('ignores stale sessionTabId that navigated away, excludes worker tabs, and matches pendingUrl & priority', async () => {
      const tabStore = new Map<
        number,
        { id: number; url?: string; pendingUrl?: string; windowId: number }
      >([
        [10, { id: 10, url: 'https://gemini.google.com/app/other', windowId: 1 }],
        [11, { id: 11, url: 'https://gemini.google.com/app/target', windowId: 1 }], // worker
        [12, { id: 12, url: 'https://gemini.google.com/app/target', windowId: 2 }], // idle other window
        [13, { id: 13, url: 'https://gemini.google.com/app/target', windowId: 1 }], // idle same window
        [14, { id: 14, url: '', pendingUrl: 'https://gemini.google.com/app/pending1', windowId: 1 }],
        [15, { id: 15, url: 'https://gemini.google.com/app/promoted', windowId: 1 }], // running promoted from conv:new
      ]);

      const baseParams = {
        callerWindowId: 1,
        isWorkerTab: (id: number) => id === 11,
        getTab: async (id: number) => tabStore.get(id) ?? null,
        queryPlatformTabs: async () =>
          Array.from(tabStore.values()).filter((t) =>
            (t.url ?? '').startsWith('https://gemini.google.com/'),
          ),
        findSlotTabIdByConversation: () => null,
        listTrackedSlotTabIds: () => [14, 15],
        isTabRunning: (id: number) => id === 15,
        getSlotPlatform: () => 'gemini' as const,
      };

      // Stale sessionTabId=10 (now on conv:other) must NOT hijack tab 10; worker 11 ignored; same-window 13 beats 12
      expect(
        await resolveExistingConversationTabId({
          ...baseParams,
          targetPlatform: 'gemini',
          targetConvKey: 'conv:target',
          sessionTabId: 10,
        }),
      ).toBe(13);

      // Running tab beats same-window idle tab
      expect(
        await resolveExistingConversationTabId({
          ...baseParams,
          targetPlatform: 'gemini',
          targetConvKey: 'conv:target',
          isTabRunning: (id) => id === 12,
        }),
      ).toBe(12);

      // Tracked slot still loading via pendingUrl is detected without duplicating the tab
      expect(
        await resolveExistingConversationTabId({
          ...baseParams,
          targetPlatform: 'gemini',
          targetConvKey: 'conv:pending1',
        }),
      ).toBe(14);

      // Clicking a live running conv:new row right after Gemini promoted its URL still finds tab 15
      expect(
        await resolveExistingConversationTabId({
          ...baseParams,
          targetPlatform: 'gemini',
          targetConvKey: 'conv:new',
          sessionTabId: 15,
        }),
      ).toBe(15);

      // Never returns a stale tab when target is not open anywhere
      expect(
        await resolveExistingConversationTabId({
          ...baseParams,
          targetPlatform: 'gemini',
          targetConvKey: 'conv:missing',
          sessionTabId: 10,
        }),
      ).toBeNull();
    });
  });

  describe('groupBackgroundWorkerTab & buildNewConversationTabCreateProperties', () => {
    it('positions new foreground conversation tabs next to ungrouped/unpinned callers and omits index for pinned callers', () => {
      expect(
        buildNewConversationTabCreateProperties('https://gemini.google.com/app/b', true, 10, {
          windowId: 3,
          index: 4,
          pinned: false,
        }),
      ).toEqual({
        url: 'https://gemini.google.com/app/b',
        active: true,
        windowId: 3,
        index: 5,
        openerTabId: 10,
      });

      expect(
        buildNewConversationTabCreateProperties('https://gemini.google.com/app/b', true, 10, {
          windowId: 3,
          index: 0,
          pinned: true,
        }),
      ).toEqual({
        url: 'https://gemini.google.com/app/b',
        active: true,
        windowId: 3,
        openerTabId: 10,
      });
    });

    it('removes an opener-inherited group from regular tabs while leaving worker grouping explicit', async () => {
      const env = createFakeChromeEnv(
        [
          {
            id: 10,
            url: 'https://gemini.google.com/app/convA',
            windowId: 5,
            index: 2,
            active: true,
            groupId: 42,
          },
        ],
        { autoGroupOnOpener: true },
      );

      const created = await createUngroupedTab({
        url: 'https://gemini.google.com/app/convB',
        active: true,
        windowId: 5,
        index: 3,
        openerTabId: 10,
      });

      expect(created.id).toBe(11);
      expect(env.tabsUngroup).toHaveBeenCalledWith(11);
      expect(env.tabs.get(11)?.groupId).toBe(TAB_GROUP_ID_NONE);
      expect(env.tabsGroup).not.toHaveBeenCalled();
    });

    it('groups background subagent worker tabs, reuses existing worker group, falls back if group vanished, and degrades gracefully', async () => {
      // First background worker tab creates a new tab group
      const createSpy = vi.fn(async () => 77);
      expect(
        await groupBackgroundWorkerTab({
          workerTabId: 20,
          windowId: 3,
          groupTabs: createSpy,
        }),
      ).toBe(77);
      expect(createSpy).toHaveBeenCalledWith({
        tabIds: [20],
        createProperties: { windowId: 3 },
      });

      // Subsequent background worker tab joins the existing worker group
      const joinSpy = vi.fn(async () => 77);
      expect(
        await groupBackgroundWorkerTab({
          workerTabId: 21,
          existingGroupId: 77,
          windowId: 3,
          groupTabs: joinSpy,
        }),
      ).toBe(77);
      expect(joinSpy).toHaveBeenCalledWith({ groupId: 77, tabIds: [21] });

      // Stale/dissolved worker group falls back to creating a fresh worker group
      const fallbackSpy = vi
        .fn<((opts: chrome.tabs.GroupOptions) => Promise<number>)>()
        .mockRejectedValueOnce(new Error('No group with id: 77'))
        .mockResolvedValueOnce(88);
      expect(
        await groupBackgroundWorkerTab({
          workerTabId: 22,
          existingGroupId: 77,
          windowId: 2,
          groupTabs: fallbackSpy,
        }),
      ).toBe(88);
      expect(fallbackSpy).toHaveBeenNthCalledWith(1, { groupId: 77, tabIds: [22] });
      expect(fallbackSpy).toHaveBeenNthCalledWith(2, {
        tabIds: [22],
        createProperties: { windowId: 2 },
      });

      // Unavailable or failing chrome.tabs.group degrades gracefully without throwing
      expect(
        await groupBackgroundWorkerTab({
          workerTabId: 23,
          groupTabs: null,
        }),
      ).toBeUndefined();

      expect(
        await groupBackgroundWorkerTab({
          workerTabId: 24,
          groupTabs: vi.fn(async () => {
            throw new Error('Tab groups unsupported');
          }),
        }),
      ).toBeUndefined();
    });
  });

  describe('background switchConversation handler end-to-end', () => {
    it('Case 1: switches to an already-open tab (even from a blank current tab) without creating duplicates or reloading a loading tab', async () => {
      const env = createFakeChromeEnv([
        {
          id: 1,
          url: 'https://gemini.google.com/app',
          windowId: 1,
          index: 0,
          active: true,
          groupId: TAB_GROUP_ID_NONE,
        },
        {
          id: 2,
          url: 'https://gemini.google.com/app/alpha123',
          windowId: 2,
          index: 0,
          active: false,
          groupId: TAB_GROUP_ID_NONE,
        },
      ]);

      // Simulate tab 2 content script still loading / discarded when snapshot is requested
      const baseSend = env.sendMessageToTab.getMockImplementation()!;
      env.sendMessageToTab.mockImplementation(async (tabId, msg) => {
        if (tabId === 2 && msg.cmd === 'snapshot') {
          throw new Error('Could not establish connection. Receiving end does not exist.');
        }
        return baseSend(tabId, msg);
      });

      const resp = await env.dispatchUiAction<{
        ok: boolean;
        tabId: number;
        openedNewTab: boolean;
        switchedTab: boolean;
      }>(
        {
          channel: 'gcb:ui-action',
          action: 'switchConversation',
          platform: 'gemini',
          conversationKey: 'conv:alpha123',
        },
        { tab: { id: 1, url: 'https://gemini.google.com/app' } as chrome.tabs.Tab },
      );

      expect(resp.ok).toBe(true);
      expect(resp.tabId).toBe(2);
      expect(resp.openedNewTab).toBe(false);
      expect(resp.switchedTab).toBe(true);
      expect(env.tabsCreate).not.toHaveBeenCalled();
      expect(env.tabsGroup).not.toHaveBeenCalled();
      expect(env.tabsUpdate).toHaveBeenCalledWith(2, { active: true });
      // Must NOT force-reload tab 2 when its URL already matches conv:alpha123
      expect(env.tabsUpdate).not.toHaveBeenCalledWith(
        2,
        expect.objectContaining({ url: expect.any(String) }),
      );
      expect(env.windowsUpdate).toHaveBeenCalledWith(2, { focused: true });
    });

    it('Case 2: opens directly in current tab when current tab has not started a conversation yet (same-platform & cross-platform)', async () => {
      const env = createFakeChromeEnv([
        {
          id: 1,
          url: 'https://gemini.google.com/u/1/app',
          windowId: 1,
          index: 0,
          active: true,
          groupId: TAB_GROUP_ID_NONE,
        },
      ]);

      const samePlatformResp = await env.dispatchUiAction<{
        ok: boolean;
        tabId: number;
        openedNewTab: boolean;
        switchedTab: boolean;
      }>(
        {
          channel: 'gcb:ui-action',
          action: 'switchConversation',
          platform: 'gemini',
          conversationKey: 'conv:beta456',
        },
        { tab: { id: 1, url: 'https://gemini.google.com/u/1/app' } as chrome.tabs.Tab },
      );

      expect(samePlatformResp.ok).toBe(true);
      expect(samePlatformResp.tabId).toBe(1);
      expect(samePlatformResp.openedNewTab).toBe(false);
      expect(samePlatformResp.switchedTab).toBe(false);
      expect(env.tabsCreate).not.toHaveBeenCalled();
      expect(env.tabsGroup).not.toHaveBeenCalled();
      expect(env.tabs.get(1)?.url).toBe('https://gemini.google.com/u/1/app/beta456');

      // Reset tab 1 back to blank Gemini New Chat and click an AI Studio conversation
      env.tabs.get(1)!.url = 'https://gemini.google.com/u/1/app';
      const crossPlatformResp = await env.dispatchUiAction<{
        ok: boolean;
        tabId: number;
        openedNewTab: boolean;
        switchedTab: boolean;
      }>(
        {
          channel: 'gcb:ui-action',
          action: 'switchConversation',
          platform: 'aistudio',
          conversationKey: 'aistudio:prompt:p789',
        },
        { tab: { id: 1, url: 'https://gemini.google.com/u/1/app' } as chrome.tabs.Tab },
      );

      expect(crossPlatformResp.ok).toBe(true);
      expect(crossPlatformResp.tabId).toBe(1);
      expect(crossPlatformResp.openedNewTab).toBe(false);
      expect(crossPlatformResp.switchedTab).toBe(false);
      expect(env.tabsCreate).not.toHaveBeenCalled();
      expect(env.tabsGroup).not.toHaveBeenCalled();
      // Does not leak Gemini /u/1 account prefix onto AI Studio URL
      expect(env.tabs.get(1)?.url).toBe('https://aistudio.google.com/prompts/p789');
    });

    it('Case 3: opens in a new ungrouped foreground tab next to the current idle conversation without creating a tab group', async () => {
      const env = createFakeChromeEnv([
        {
          id: 10,
          url: 'https://gemini.google.com/app/convA',
          windowId: 5,
          index: 2,
          active: true,
          groupId: TAB_GROUP_ID_NONE,
        },
      ]);

      // First click: current tab is idle on conv:convA -> opens conv:convB in new ungrouped tab 11 next to tab 10
      const first = await env.dispatchUiAction<{
        ok: boolean;
        tabId: number;
        openedNewTab: boolean;
        switchedTab: boolean;
      }>(
        {
          channel: 'gcb:ui-action',
          action: 'switchConversation',
          platform: 'gemini',
          conversationKey: 'conv:convB',
          sessionTabId: 10, // Stale hint pointing to tab 10 must be ignored!
        },
        { tab: { id: 10, url: 'https://gemini.google.com/app/convA' } as chrome.tabs.Tab },
      );

      expect(first.ok).toBe(true);
      expect(first.tabId).toBe(11);
      expect(first.openedNewTab).toBe(true);
      expect(first.switchedTab).toBe(true);
      expect(env.tabsCreate).toHaveBeenCalledWith({
        url: 'https://gemini.google.com/app/convB',
        active: true,
        windowId: 5,
        index: 3,
        openerTabId: 10,
      });
      expect(env.tabsGroup).not.toHaveBeenCalled();
      expect(env.tabs.get(10)?.groupId).toBe(TAB_GROUP_ID_NONE);
      expect(env.tabs.get(11)?.groupId).toBe(TAB_GROUP_ID_NONE);
      expect(env.tabs.get(10)?.url).toBe('https://gemini.google.com/app/convA');

      // Second click from tab 11: opens conv:convC (AI Studio) in new ungrouped tab 12
      const second = await env.dispatchUiAction<{
        ok: boolean;
        tabId: number;
        openedNewTab: boolean;
        switchedTab: boolean;
      }>(
        {
          channel: 'gcb:ui-action',
          action: 'switchConversation',
          platform: 'aistudio',
          conversationKey: 'aistudio:prompt:convC',
        },
        { tab: { id: 11, url: 'https://gemini.google.com/app/convB' } as chrome.tabs.Tab },
      );

      expect(second.ok).toBe(true);
      expect(second.tabId).toBe(12);
      expect(second.openedNewTab).toBe(true);
      expect(second.switchedTab).toBe(true);
      expect(env.tabsGroup).not.toHaveBeenCalled();
      expect(env.tabs.get(12)?.groupId).toBe(TAB_GROUP_ID_NONE);

      // Third click from tab 12 back to conv:convA (already open in tab 10): switches to tab 10 directly
      const third = await env.dispatchUiAction<{
        ok: boolean;
        tabId: number;
        openedNewTab: boolean;
        switchedTab: boolean;
      }>(
        {
          channel: 'gcb:ui-action',
          action: 'switchConversation',
          platform: 'gemini',
          conversationKey: 'conv:convA',
        },
        { tab: { id: 12, url: 'https://aistudio.google.com/prompts/convC' } as chrome.tabs.Tab },
      );

      expect(third.ok).toBe(true);
      expect(third.tabId).toBe(10);
      expect(third.openedNewTab).toBe(false);
      expect(third.switchedTab).toBe(true);
      expect(env.tabsGroup).not.toHaveBeenCalled();
      expect(env.tabs.get(10)?.active).toBe(true);
    });

    it('Case 4: openInNewTab=true never duplicates an already-open conversation address; it switches to that tab instead', async () => {
      const env = createFakeChromeEnv([
        {
          id: 1,
          url: 'https://gemini.google.com/u/1/app',
          windowId: 1,
          index: 0,
          active: true,
          groupId: TAB_GROUP_ID_NONE,
        },
        {
          id: 2,
          url: 'https://gemini.google.com/u/1/app/alpha123',
          windowId: 1,
          index: 1,
          active: false,
          groupId: TAB_GROUP_ID_NONE,
        },
      ]);

      const resp = await env.dispatchUiAction<{
        ok: boolean;
        tabId: number;
        openedNewTab: boolean;
        switchedTab: boolean;
      }>(
        {
          channel: 'gcb:ui-action',
          action: 'switchConversation',
          platform: 'gemini',
          conversationKey: 'conv:alpha123',
          openInNewTab: true,
        },
        { tab: { id: 1, url: 'https://gemini.google.com/u/1/app' } as chrome.tabs.Tab },
      );

      expect(resp.ok).toBe(true);
      expect(resp.tabId).toBe(2);
      expect(resp.openedNewTab).toBe(false);
      expect(resp.switchedTab).toBe(true);
      expect(env.tabsCreate).not.toHaveBeenCalled();
      expect(env.tabs.get(2)?.active).toBe(true);
      expect(env.tabs.get(1)?.url).toBe('https://gemini.google.com/u/1/app');

      // A conversation that is not open anywhere still opens a fresh foreground tab.
      const fresh = await env.dispatchUiAction<{
        ok: boolean;
        tabId: number;
        openedNewTab: boolean;
      }>(
        {
          channel: 'gcb:ui-action',
          action: 'switchConversation',
          platform: 'gemini',
          conversationKey: 'conv:beta456',
          openInNewTab: true,
        },
        { tab: { id: 1, url: 'https://gemini.google.com/u/1/app' } as chrome.tabs.Tab },
      );
      expect(fresh.ok).toBe(true);
      expect(fresh.openedNewTab).toBe(true);
      expect(env.tabsCreate).toHaveBeenCalledTimes(1);
      expect(env.tabsGroup).not.toHaveBeenCalled();
    });

    it('Case 5: resolveWorkerConversationTabId finds a background worker tab already showing the conversation', async () => {
      const tabs = new Map<number, { id: number; url: string; windowId: number }>([
        [7, { id: 7, url: 'https://gemini.google.com/app/2ad82e0229cf3e96', windowId: 1 }],
        [8, { id: 8, url: 'https://gemini.google.com/app/2ad82e0229cf3e96', windowId: 1 }],
        [9, { id: 9, url: 'https://gemini.google.com/app/other', windowId: 1 }],
      ]);
      const workerIds = new Set([8, 9]);
      const deps = {
        targetPlatform: 'gemini' as WebModelPlatform,
        isWorkerTab: (id: number) => workerIds.has(id),
        getTab: async (id: number) => (tabs.get(id) as chrome.tabs.Tab | undefined) ?? null,
        queryPlatformTabs: async () => Array.from(tabs.values()) as chrome.tabs.Tab[],
      };

      expect(
        await resolveWorkerConversationTabId({ ...deps, targetConvKey: 'conv:2ad82e0229cf3e96' }),
      ).toBe(8);
      expect(
        await resolveWorkerConversationTabId({
          ...deps,
          targetConvKey: 'conv:2ad82e0229cf3e96',
          sessionTabId: 8,
        }),
      ).toBe(8);
      expect(
        await resolveWorkerConversationTabId({ ...deps, targetConvKey: 'conv:missing' }),
      ).toBeNull();
      expect(await resolveWorkerConversationTabId({ ...deps, targetConvKey: 'conv:new' })).toBeNull();
    });
  });

  describe('external conversation isolation (Workbench-only session management)', () => {
    it('classifies blank New Chat, bound/persisted Workbench sessions, and external web chats accurately', () => {
      // Blank New Chat is ready for Workbench (NOT external)
      expect(
        isExternalTabConversation({
          platform: 'gemini',
          tabId: 1,
          snapshot: {
            conversationKey: 'conv:new',
            documentId: 'doc-1',
            generating: false,
            userTurnCount: 0,
            assistantTurnCount: 0,
          },
          checkpoint: null,
        }),
      ).toBe(false);

      // New Chat where the user already typed directly in Gemini Web (no Workbench checkpoint) IS external
      expect(
        isExternalTabConversation({
          platform: 'gemini',
          tabId: 1,
          snapshot: {
            conversationKey: 'conv:new',
            documentId: 'doc-1',
            generating: true,
            userTurnCount: 1,
            assistantTurnCount: 0,
          },
          checkpoint: null,
        }),
      ).toBe(true);

      // Non-new conversation with no checkpoint and not in known Workbench sessions IS external
      expect(
        isExternalTabConversation({
          platform: 'gemini',
          tabId: 1,
          snapshot: {
            conversationKey: 'conv:e58cc337',
            documentId: 'doc-1',
            generating: true,
            userTurnCount: 2,
            assistantTurnCount: 1,
          },
          checkpoint: null,
          knownWorkbenchConversationKeys: new Set(['gemini::conv:wb123']),
        }),
      ).toBe(true);

      // Known persisted Workbench session is NOT external
      expect(
        isExternalTabConversation({
          platform: 'gemini',
          tabId: 1,
          snapshot: {
            conversationKey: 'conv:wb123',
            documentId: 'doc-1',
            generating: false,
            userTurnCount: 2,
            assistantTurnCount: 2,
          },
          checkpoint: null,
          knownWorkbenchConversationKeys: new Set(['gemini::conv:wb123']),
        }),
      ).toBe(false);

      // Legacy external DOM-synthesized checkpoint (protocolBootstrapped=false) does NOT mark a chat as Workbench-owned
      expect(
        isExternalTabConversation({
          platform: 'gemini',
          tabId: 1,
          snapshot: {
            conversationKey: 'conv:e58cc337',
            documentId: 'doc-1',
            generating: false,
            userTurnCount: 1,
            assistantTurnCount: 1,
          },
          checkpoint: {
            platform: 'gemini',
            protocolBootstrapped: false,
            binding: {
              tabId: 1,
              documentId: 'doc-1',
              conversationKey: 'conv:e58cc337',
              workspaceId: 'ws-1',
            },
          },
        }),
      ).toBe(true);
    });

    it('never syncs external Gemini conversations, opens a new tab on resetSession, and isolates startTask + images onto a fresh tab', async () => {
      const env = createFakeChromeEnv(
        [
          {
            id: 10,
            url: 'https://gemini.google.com/app/e58cc337',
            windowId: 1,
            index: 2,
            active: true,
            groupId: TAB_GROUP_ID_NONE,
          },
        ],
        { enableFakeHost: true },
      );

      // Simulate external chat returning real DOM turns if readTranscript were ever mistakenly called
      const baseSend = env.sendMessageToTab.getMockImplementation()!;
      env.sendMessageToTab.mockImplementation(async (tabId, msg) => {
        if (tabId === 10 && msg.cmd === 'readTranscript') {
          return {
            ok: true,
            transcript: {
              route: '/app/e58cc337',
              conversationKey: 'conv:e58cc337',
              documentId: 'doc-10',
              generating: false,
              turns: [
                {
                  role: 'user',
                  index: 0,
                  messageKey: 'u:0',
                  rawText: 'fork MCP-SuperAssistant-G',
                  isInternalGcbEnvelope: false,
                  extractedUserPrompt: 'fork MCP-SuperAssistant-G',
                },
              ],
            },
          };
        }
        return baseSend(tabId, msg);
      });

      const sender = {
        tab: { id: 10, url: 'https://gemini.google.com/app/e58cc337' } as chrome.tabs.Tab,
      };

      // Initialize host workspaces
      await env.dispatchUiAction({ channel: 'gcb:ui-action', action: 'checkConnection' }, sender);

      // 1. bindCurrentTab / getState on an external chat must NOT scrape readTranscript or synthesize a checkpoint
      const bindResp = await env.dispatchUiAction<{
        ok: boolean;
        state: {
          checkpoint: unknown;
          recentSessions: Array<{ conversationKey: string }>;
          activeTabGemini: {
            conversationKey: string;
            isExternalConversation?: boolean;
            boundToCurrentTab?: boolean;
          } | null;
        };
      }>({ channel: 'gcb:ui-action', action: 'bindCurrentTab' }, sender);

      expect(bindResp.ok).toBe(true);
      expect(bindResp.state.checkpoint).toBeNull();
      expect(bindResp.state.recentSessions.some((s) => s.conversationKey === 'conv:e58cc337')).toBe(
        false,
      );
      expect(bindResp.state.activeTabGemini?.conversationKey).toBe('conv:e58cc337');
      expect(bindResp.state.activeTabGemini?.isExternalConversation).toBe(true);
      expect(bindResp.state.activeTabGemini?.boundToCurrentTab).toBe(false);
      expect(env.sendMessageToTab).not.toHaveBeenCalledWith(
        10,
        expect.objectContaining({ cmd: 'readTranscript' }),
        expect.anything(),
      );

      // 2. Clicking `+ 新建` (resetSession) from an external chat opens a new tab instead of navigating tab 10 away
      const resetResp = await env.dispatchUiAction<{
        ok: boolean;
        openedNewTab: boolean;
        tabId: number;
      }>({ channel: 'gcb:ui-action', action: 'resetSession' }, sender);

      expect(resetResp.ok).toBe(true);
      expect(resetResp.openedNewTab).toBe(true);
      expect(resetResp.tabId).toBe(11);
      expect(env.tabs.get(10)?.url).toBe('https://gemini.google.com/app/e58cc337');
      expect(env.tabs.get(11)?.url).toBe('https://gemini.google.com/app');

      // 3. Submitting startTask (with attached images) while on external tab 10 must open a fresh Workbench tab (12)
      //    and attach images + send ONLY on tab 12, leaving external tab 10 completely untouched!
      const startResp = await env.dispatchUiAction<{
        ok: boolean;
        openedNewTab?: boolean;
        tabId: number;
        state: { checkpoint: unknown };
      }>(
        {
          channel: 'gcb:ui-action',
          action: 'startTask',
          userTask: '优化工作台代码',
          images: [
            {
              id: 'img-1',
              name: 'spec.png',
              mimeType: 'image/png',
              dataUrl: 'data:image/png;base64,AA==',
            },
          ],
        },
        sender,
      );

      expect(startResp).toMatchObject({ ok: true, openedNewTab: true, tabId: 12 });
      expect(startResp.state.checkpoint).toBeNull(); // Old embedded tab 10 stays isolated
      expect(env.tabs.get(10)?.url).toBe('https://gemini.google.com/app/e58cc337');
      expect(env.tabs.get(12)?.url).toBe('https://gemini.google.com/app');
      expect(env.sendMessageToTab).not.toHaveBeenCalledWith(
        10,
        expect.objectContaining({ cmd: 'attachImages' }),
        expect.anything(),
      );
      expect(env.sendMessageToTab).not.toHaveBeenCalledWith(
        10,
        expect.objectContaining({ cmd: 'send' }),
        expect.anything(),
      );
      expect(env.sendMessageToTab).toHaveBeenCalledWith(
        12,
        expect.objectContaining({ cmd: 'attachImages' }),
        expect.anything(),
      );
    });
  });
});
