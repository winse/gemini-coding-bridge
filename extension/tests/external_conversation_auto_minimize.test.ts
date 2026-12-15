// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import backgroundDef, { evaluateExternalWorkbenchOwnership } from '../entrypoints/background';
import type { ConversationSnapshot } from '../src/adapter/common/types';
import {
  createInPageConversationOwnershipController,
  isSnapshotRequiringOwnershipCheck,
} from '../src/inpage/conversation-ownership';
import {
  INPAGE_WORKBENCH_HOST_ID,
  INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY,
  mountInPageWorkbenchHost,
} from '../src/inpage/workbench-host';
import type {
  ConversationOwnershipCheckMessage,
  ConversationOwnershipCheckResponse,
} from '../src/runtime-messages';
import { IndexedDbCheckpointStore, type TaskCheckpoint } from '../src/storage/indexeddb';

const EXT_ID = 'gcb-ext-auto-min-id';

function makeSnapshot(overrides: Partial<ConversationSnapshot> = {}): ConversationSnapshot {
  return {
    route: '/app',
    documentId: 'doc-1',
    conversationKey: 'conv:new',
    generating: false,
    draft: '',
    assistantTurnCount: 0,
    userTurnCount: 0,
    assistantMessageKey: null,
    userMessageKey: null,
    text: '',
    gcbCodeBlocks: [],
    error: null,
    platformBlocked: false,
    composerReady: true,
    ...overrides,
  };
}

function setupLayoutStorage(initial: Record<string, unknown>) {
  const stored: Record<string, unknown> = { ...initial };
  const setSpy = vi.fn(async (obj: Record<string, unknown>) => {
    Object.assign(stored, obj);
  });
  (globalThis as unknown as { chrome: unknown }).chrome = {
    runtime: { id: EXT_ID },
    storage: {
      local: {
        get: vi.fn(async (key: string) => (key in stored ? { [key]: stored[key] } : {})),
        set: setSpy,
      },
    },
  };
  return { stored, setSpy };
}

describe('auto-minimize workbench when current conversation is not in GCB', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
    document.getElementById(INPAGE_WORKBENCH_HOST_ID)?.remove();
    sessionStorage.clear();
  });

  describe('evaluateExternalWorkbenchOwnership', () => {
    it('classifies blank New Chat, GCB sessions, route upgrades, bound mismatches, and external chats', () => {
      // Blank New Chat -> ready for GCB (not external)
      expect(
        evaluateExternalWorkbenchOwnership({
          platform: 'gemini',
          tabId: 10,
          snapshot: makeSnapshot({ conversationKey: 'conv:new' }),
          ownCheckpoint: null,
        }),
      ).toEqual({ isExternal: false, isKnownGcbConversation: false, hasBoundTaskMismatch: false });

      // Natively started New Chat without GCB checkpoint -> external
      expect(
        evaluateExternalWorkbenchOwnership({
          platform: 'gemini',
          tabId: 10,
          snapshot: makeSnapshot({ conversationKey: 'conv:new', userTurnCount: 1, generating: true }),
          ownCheckpoint: null,
        }),
      ).toEqual({ isExternal: true, isKnownGcbConversation: false, hasBoundTaskMismatch: false });

      // GCB-owned New Chat -> known GCB
      expect(
        evaluateExternalWorkbenchOwnership({
          platform: 'gemini',
          tabId: 10,
          snapshot: makeSnapshot({ conversationKey: 'conv:new', documentId: 'doc-10', userTurnCount: 1 }),
          ownCheckpoint: {
            platform: 'gemini',
            state: 'WAIT_AI',
            protocolBootstrapped: true,
            binding: { tabId: 10, documentId: 'doc-10', conversationKey: 'conv:new', workspaceId: 'ws-1' },
          },
        }),
      ).toEqual({ isExternal: false, isKnownGcbConversation: true, hasBoundTaskMismatch: false });

      // Initial route upgrade race (conv:new -> conv:new_gcb_1 while active on same tab/document) -> known GCB
      expect(
        evaluateExternalWorkbenchOwnership({
          platform: 'gemini',
          tabId: 10,
          snapshot: makeSnapshot({ conversationKey: 'conv:new_gcb_1', documentId: 'doc-10', generating: true }),
          ownCheckpoint: {
            platform: 'gemini',
            state: 'WAIT_AI',
            protocolBootstrapped: true,
            binding: { tabId: 10, documentId: 'doc-10', conversationKey: 'conv:new', workspaceId: 'ws-1' },
          },
        }),
      ).toEqual({ isExternal: false, isKnownGcbConversation: true, hasBoundTaskMismatch: false });

      // Active/paused task bound to another conversation -> keep mismatch banner visible (not auto-minimized)
      expect(
        evaluateExternalWorkbenchOwnership({
          platform: 'gemini',
          tabId: 10,
          snapshot: makeSnapshot({ conversationKey: 'conv:3a45028f9f35ca8b', documentId: 'doc-10' }),
          ownCheckpoint: {
            platform: 'gemini',
            state: 'PAUSED',
            protocolBootstrapped: true,
            binding: { tabId: 10, documentId: 'doc-10', conversationKey: 'conv:gcb_bound', workspaceId: 'ws-1' },
          },
        }),
      ).toEqual({ isExternal: false, isKnownGcbConversation: false, hasBoundTaskMismatch: true });

      // Completed prior GCB checkpoint on another conversation -> current unknown chat IS external
      expect(
        evaluateExternalWorkbenchOwnership({
          platform: 'gemini',
          tabId: 10,
          snapshot: makeSnapshot({ conversationKey: 'conv:3a45028f9f35ca8b', documentId: 'doc-10' }),
          ownCheckpoint: {
            platform: 'gemini',
            state: 'COMPLETED',
            protocolBootstrapped: true,
            binding: { tabId: 10, documentId: 'doc-10', conversationKey: 'conv:gcb_old', workspaceId: 'ws-1' },
          },
        }),
      ).toEqual({ isExternal: true, isKnownGcbConversation: false, hasBoundTaskMismatch: false });

      // Known persisted/live GCB conversation -> not external
      expect(
        evaluateExternalWorkbenchOwnership({
          platform: 'aistudio',
          tabId: 12,
          snapshot: makeSnapshot({ conversationKey: 'aistudio:prompt:gcb_p1', documentId: 'doc-12' }),
          ownCheckpoint: null,
          knownWorkbenchConversationKeys: new Set(['aistudio::aistudio:prompt:gcb_p1']),
        }),
      ).toEqual({ isExternal: false, isKnownGcbConversation: true, hasBoundTaskMismatch: false });

      // Unknown external Gemini conversation -> external
      expect(
        evaluateExternalWorkbenchOwnership({
          platform: 'gemini',
          tabId: 10,
          snapshot: makeSnapshot({ conversationKey: 'conv:3a45028f9f35ca8b', documentId: 'doc-10' }),
          ownCheckpoint: null,
          knownWorkbenchConversationKeys: new Set(['gemini::conv:gcb_other']),
        }),
      ).toEqual({ isExternal: true, isKnownGcbConversation: false, hasBoundTaskMismatch: false });

      // Legacy DOM-synthesized checkpoint (protocolBootstrapped=false) -> still external
      expect(
        evaluateExternalWorkbenchOwnership({
          platform: 'gemini',
          tabId: 10,
          snapshot: makeSnapshot({ conversationKey: 'conv:3a45028f9f35ca8b', documentId: 'doc-10' }),
          ownCheckpoint: {
            platform: 'gemini',
            state: 'COMPLETED',
            protocolBootstrapped: false,
            binding: {
              tabId: 10,
              documentId: 'doc-10',
              conversationKey: 'conv:3a45028f9f35ca8b',
              workspaceId: 'ws-1',
            },
          },
        }),
      ).toEqual({ isExternal: true, isKnownGcbConversation: false, hasBoundTaskMismatch: false });
    });
  });

  describe('mountInPageWorkbenchHost external auto-minimize gating', () => {
    it('never flashes open on initial external conversation load and preserves persisted open layout', async () => {
      const { stored, setSpy } = setupLayoutStorage({
        [INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY]: { mode: 'full', lastOpenMode: 'full' },
      });

      const host = mountInPageWorkbenchHost({
        platform: 'gemini',
        initialPageSupported: true,
        initialConversationAutoOpen: 'pending',
        initialConversationKey: 'conv:3a45028f9f35ca8b',
        resolveIframeUrl: () => `chrome-extension://${EXT_ID}/workbench.html?embedded=1&platform=gemini`,
      });

      // Let persisted layout load resolve while ownership check is still pending
      await Promise.resolve();
      await Promise.resolve();

      const shadow = document.getElementById(INPAGE_WORKBENCH_HOST_ID)!.shadowRoot!;
      const launcher = shadow.querySelector<HTMLButtonElement>('[data-testid="gcb-inpage-launcher"]')!;

      // Must stay hidden while pending (no flicker!)
      expect(host.getMode()).toBe('hidden');
      expect(shadow.querySelector('iframe')).toBeNull();
      expect(launcher.hidden).toBe(false);

      // Ownership check confirms external -> remains hidden, launcher stays visible, persisted layout untouched
      host.setConversationAutoOpenState('external', { conversationKey: 'conv:3a45028f9f35ca8b' });
      expect(host.getMode()).toBe('hidden');
      expect(shadow.querySelector('iframe')).toBeNull();
      expect(launcher.hidden).toBe(false);
      expect(setSpy).not.toHaveBeenCalled();
      expect(stored[INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY]).toMatchObject({ mode: 'full', lastOpenMode: 'full' });

      host.dispose();
    });

    it('opens persisted mode once pending check confirms a GCB conversation (including late composer mount)', async () => {
      setupLayoutStorage({
        [INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY]: { mode: 'split', lastOpenMode: 'split' },
      });

      const host = mountInPageWorkbenchHost({
        platform: 'gemini',
        initialPageSupported: false,
        initialConversationAutoOpen: 'pending',
        initialConversationKey: 'conv:gcb_123',
        resolveIframeUrl: () => `chrome-extension://${EXT_ID}/workbench.html?embedded=1&platform=gemini`,
      });

      await Promise.resolve();
      await Promise.resolve();

      // Composer mounts before ownership check resolves -> must wait for ownership check
      host.setPageSupported(true);
      expect(host.getMode()).toBe('hidden');

      // Background confirms GCB conversation -> restores saved split mode cleanly
      host.setConversationAutoOpenState('allowed', { conversationKey: 'conv:gcb_123', allowAutoRestore: true });
      expect(host.getMode()).toBe('split');

      host.dispose();
    });

    it('auto-minimizes on SPA switch to external chat without overwriting persisted mode, restores on GCB chat, and honors manual open per conversation', async () => {
      const { stored, setSpy } = setupLayoutStorage({
        [INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY]: { mode: 'split', lastOpenMode: 'split' },
      });

      const host = mountInPageWorkbenchHost({
        platform: 'gemini',
        initialPageSupported: true,
        initialConversationAutoOpen: 'allowed',
        initialConversationKey: 'conv:gcb_1',
        resolveIframeUrl: () => `chrome-extension://${EXT_ID}/workbench.html?embedded=1&platform=gemini`,
      });

      await vi.waitFor(() => {
        expect(host.getMode()).toBe('split');
      });

      // Navigate SPA to external conversation -> pending (no blink), then external -> auto-minimizes without persisting
      setSpy.mockClear();
      host.setConversationAutoOpenState('pending', { conversationKey: 'conv:ext_1' });
      expect(host.getMode()).toBe('split');
      host.setConversationAutoOpenState('external', { conversationKey: 'conv:ext_1' });
      expect(host.getMode()).toBe('hidden');
      expect(setSpy).not.toHaveBeenCalled();
      expect(stored[INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY]).toMatchObject({ mode: 'split', lastOpenMode: 'split' });

      // Navigate from external chat -> native blank New Chat (allowAutoRestore=false) -> stays minimized
      host.setConversationAutoOpenState('allowed', { conversationKey: 'conv:new', allowAutoRestore: false });
      expect(host.getMode()).toBe('hidden');

      // Navigate to a GCB conversation -> auto-restores prior open mode (split)
      host.setConversationAutoOpenState('pending', { conversationKey: 'conv:gcb_2' });
      host.setConversationAutoOpenState('allowed', { conversationKey: 'conv:gcb_2', allowAutoRestore: true });
      expect(host.getMode()).toBe('split');

      // Navigate to external chat -> auto-minimizes, then user manually opens launcher -> STAYS open!
      host.setConversationAutoOpenState('external', { conversationKey: 'conv:ext_1' });
      expect(host.getMode()).toBe('hidden');
      const shadow = document.getElementById(INPAGE_WORKBENCH_HOST_ID)!.shadowRoot!;
      shadow.querySelector<HTMLButtonElement>('[data-testid="gcb-inpage-launcher"]')!.click();
      expect(host.getMode()).toBe('split');

      // Re-asserting external for the SAME conversation must NOT collapse user's manual open
      host.setConversationAutoOpenState('external', { conversationKey: 'conv:ext_1' });
      expect(host.getMode()).toBe('split');

      // Navigating to a DIFFERENT external conversation resets manual override and auto-minimizes again
      host.setConversationAutoOpenState('external', { conversationKey: 'conv:ext_2' });
      expect(host.getMode()).toBe('hidden');

      host.dispose();
    });

    it('keeps workbench open if user manually opens while ownership check is still pending', async () => {
      setupLayoutStorage({
        [INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY]: { mode: 'full', lastOpenMode: 'full' },
      });

      const host = mountInPageWorkbenchHost({
        platform: 'gemini',
        initialPageSupported: true,
        initialConversationAutoOpen: 'pending',
        initialConversationKey: 'conv:ext_pending',
        resolveIframeUrl: () => `chrome-extension://${EXT_ID}/workbench.html?embedded=1&platform=gemini`,
      });

      await Promise.resolve();
      await Promise.resolve();

      // User clicks launcher before background replies
      expect(host.setMode('toggle')).toBe('full');
      // Background replies external for the same conversation -> must NOT slam shut
      host.setConversationAutoOpenState('external', { conversationKey: 'conv:ext_pending' });
      expect(host.getMode()).toBe('full');

      host.dispose();
    });

    it('does not flash open when returning from /usage onto an external conversation', async () => {
      setupLayoutStorage({
        [INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY]: { mode: 'full', lastOpenMode: 'full' },
      });

      const host = mountInPageWorkbenchHost({
        platform: 'gemini',
        initialPageSupported: true,
        initialConversationAutoOpen: 'allowed',
        initialConversationKey: 'conv:gcb_1',
        resolveIframeUrl: () => `chrome-extension://${EXT_ID}/workbench.html?embedded=1&platform=gemini`,
      });

      await vi.waitFor(() => {
        expect(host.getMode()).toBe('full');
      });

      // Navigate to /usage -> hidden, saves modeBeforeUnsupported='full'
      host.setPageSupported(false);
      expect(host.getMode()).toBe('hidden');

      // Return onto an external conversation -> pending gates setPageSupported(true), external clears modeBeforeUnsupported
      host.setConversationAutoOpenState('pending', { conversationKey: 'conv:ext_from_usage' });
      host.setPageSupported(true);
      expect(host.getMode()).toBe('hidden');

      host.setConversationAutoOpenState('external', { conversationKey: 'conv:ext_from_usage' });
      expect(host.getMode()).toBe('hidden');

      host.dispose();
    });
  });

  describe('createInPageConversationOwnershipController', () => {
    it('drives initial load, SPA route transitions, native new-chat starts, retries, and delayed host restores', async () => {
      vi.useFakeTimers();
      setupLayoutStorage({
        [INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY]: { mode: 'full', lastOpenMode: 'full' },
      });

      let liveSnap = makeSnapshot({ route: '/app/3a45028f9f35ca8b', conversationKey: 'conv:3a45028f9f35ca8b' });
      const checkResults = new Map<string, ConversationOwnershipCheckResponse>([
        ['conv:3a45028f9f35ca8b', { ok: true, conversationKey: 'conv:3a45028f9f35ca8b', isExternal: true }],
        ['conv:gcb_1', { ok: true, conversationKey: 'conv:gcb_1', isExternal: false, isKnownGcbConversation: true }],
        ['conv:new', { ok: true, conversationKey: 'conv:new', isExternal: true }],
      ]);
      let failOnceKey: string | null = 'conv:gcb_1';
      const checkOwnership = vi.fn(
        async (req: ConversationOwnershipCheckMessage): Promise<ConversationOwnershipCheckResponse | null> => {
          if (failOnceKey === req.conversationKey) {
            failOnceKey = null;
            return null;
          }
          return checkResults.get(req.conversationKey) ?? { ok: true, conversationKey: req.conversationKey, isExternal: true };
        },
      );

      expect(isSnapshotRequiringOwnershipCheck(liveSnap)).toBe(true);
      const host = mountInPageWorkbenchHost({
        platform: 'gemini',
        initialPageSupported: true,
        initialConversationAutoOpen: 'pending',
        initialConversationKey: liveSnap.conversationKey,
        resolveIframeUrl: () => `chrome-extension://${EXT_ID}/workbench.html?embedded=1&platform=gemini`,
      });

      const controller = createInPageConversationOwnershipController({
        workbench: host,
        readSnapshot: () => liveSnap,
        checkOwnership,
        isContextValid: () => true,
        initialSnapshot: liveSnap,
        retryDelayMs: 100,
      });

      await vi.advanceTimersByTimeAsync(10);
      expect(checkOwnership).toHaveBeenCalledTimes(1);
      expect(host.getConversationAutoOpenState()).toBe('external');
      expect(host.getMode()).toBe('hidden');

      // Push restore from host hydration for the current conversation -> restores workbench!
      controller.applyPushResult({
        conversationKey: 'conv:3a45028f9f35ca8b',
        isExternal: false,
        allowAutoRestore: true,
      });
      expect(host.getMode()).toBe('full');

      // SPA route change to a GCB conversation whose first check transiently fails -> retries and stays open
      liveSnap = makeSnapshot({ route: '/app/gcb_1', conversationKey: 'conv:gcb_1' });
      controller.handleAdapterEvent({
        type: 'route_changed',
        previousKey: 'conv:3a45028f9f35ca8b',
        currentKey: 'conv:gcb_1',
        snapshot: liveSnap,
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(host.getMode()).toBe('full'); // pending does not blink!
      await vi.advanceTimersByTimeAsync(120);
      expect(host.getConversationAutoOpenState()).toBe('allowed');
      expect(host.getMode()).toBe('full');

      // Navigate to blank New Chat (conv:new, 0 turns), then user types natively (turns 0 -> 1) -> auto-minimizes!
      liveSnap = makeSnapshot({ route: '/app', conversationKey: 'conv:new', userTurnCount: 0 });
      controller.handleAdapterEvent({
        type: 'route_changed',
        previousKey: 'conv:gcb_1',
        currentKey: 'conv:new',
        snapshot: liveSnap,
      });
      expect(host.getMode()).toBe('full');

      liveSnap = makeSnapshot({ route: '/app', conversationKey: 'conv:new', userTurnCount: 1, generating: true });
      controller.handleAdapterEvent({ type: 'snapshot', snapshot: liveSnap });
      await vi.advanceTimersByTimeAsync(10);
      expect(host.getConversationAutoOpenState()).toBe('external');
      expect(host.getMode()).toBe('hidden');

      controller.dispose();
      host.dispose();
    });
  });

  describe('background gcb:check-conversation-ownership handler', () => {
    it('returns isExternal=true for non-GCB conversations and isExternal=false for persisted GCB conversations and blank New Chat', async () => {
      const storageLocal = new Map<string, unknown>();
      type MsgListener = (
        raw: unknown,
        sender: chrome.runtime.MessageSender,
        sendResponse: (resp?: unknown) => void,
      ) => boolean | void;
      const listeners: MsgListener[] = [];

      const store = new IndexedDbCheckpointStore();
      const gcbCp: TaskCheckpoint = {
        sessionId: 'sess-gcb-known-1',
        title: 'GCB Coding Session',
        projectName: 'gemini-coding-bridge',
        platform: 'gemini',
        os: 'windows',
        protocolBootstrapped: true,
        binding: {
          tabId: 50,
          documentId: 'doc-50',
          conversationKey: 'conv:gcb_saved_999',
          workspaceId: 'ws-1',
          route: '/app/gcb_saved_999',
        },
        mode: 'agent',
        autoSend: true,
        state: 'COMPLETED',
        round: 2,
        maxRounds: 30,
        requestId: 'r2',
        pendingOutboundText: null,
        pendingNextRequestId: null,
        pendingNextRound: null,
        pendingApproval: null,
        activeJobId: null,
        operations: [],
        recentSummary: '',
        messages: [],
        logs: [],
        modifiedFiles: [],
        testStatus: 'not_run',
        pauseReason: null,
        aiQuestion: null,
        finalSummary: null,
        updatedAtMs: Date.now() - 5_000,
      };
      await store.saveCheckpoint(gcbCp);

      (globalThis as unknown as { chrome: unknown }).chrome = {
        runtime: {
          id: EXT_ID,
          getURL: (p: string) => `chrome-extension://${EXT_ID}${p}`,
          onInstalled: { addListener: vi.fn() },
          onStartup: { addListener: vi.fn() },
          onSuspend: { addListener: vi.fn() },
          onConnect: { addListener: vi.fn() },
          onMessage: { addListener: (fn: MsgListener) => listeners.push(fn) },
          connectNative: vi.fn(() => {
            throw new Error('host unavailable');
          }),
        },
        sidePanel: { setPanelBehavior: vi.fn(async () => undefined) },
        action: {
          setBadgeText: vi.fn(async () => undefined),
          setBadgeBackgroundColor: vi.fn(async () => undefined),
          setBadgeTextColor: vi.fn(async () => undefined),
          setTitle: vi.fn(async () => undefined),
        },
        storage: {
          local: {
            get: vi.fn(async (key: string) =>
              storageLocal.has(key) ? { [key]: storageLocal.get(key) } : {},
            ),
            set: vi.fn(async (obj: Record<string, unknown>) => {
              for (const [k, v] of Object.entries(obj)) storageLocal.set(k, v);
            }),
          },
        },
        tabs: {
          get: vi.fn(async () => null),
          query: vi.fn(async () => []),
          sendMessage: vi.fn(async () => ({ ok: true })),
          onRemoved: { addListener: vi.fn() },
          onUpdated: { addListener: vi.fn() },
          onActivated: { addListener: vi.fn() },
        },
        windows: {
          WINDOW_ID_NONE: -1,
          onFocusChanged: { addListener: vi.fn() },
        },
      };

      backgroundDef.main();

      const dispatch = (
        msg: ConversationOwnershipCheckMessage,
        sender: chrome.runtime.MessageSender,
      ): Promise<ConversationOwnershipCheckResponse> =>
        new Promise((resolve) => {
          for (const fn of listeners) {
            const handled = fn(msg, sender, (resp) => resolve(resp as ConversationOwnershipCheckResponse));
            if (handled === true) return;
          }
          resolve({ ok: false, error: 'Unhandled' });
        });

      // 1. Untrusted sender (non-model URL) is rejected
      const untrusted = await dispatch(
        {
          channel: 'gcb:check-conversation-ownership',
          conversationKey: 'conv:3a45028f9f35ca8b',
          documentId: 'doc-1',
        },
        {
          id: EXT_ID,
          frameId: 0,
          url: 'https://evil.example.com/app/3a45028f9f35ca8b',
          tab: { id: 1, url: 'https://evil.example.com/app/3a45028f9f35ca8b' } as chrome.tabs.Tab,
        },
      );
      expect(untrusted.ok).toBe(false);

      // 2. External Gemini conversation NOT in GCB -> isExternal: true
      const extResp = await dispatch(
        {
          channel: 'gcb:check-conversation-ownership',
          conversationKey: 'conv:3a45028f9f35ca8b',
          documentId: 'doc-10',
          userTurnCount: 2,
          assistantTurnCount: 2,
        },
        {
          id: EXT_ID,
          frameId: 0,
          url: 'https://gemini.google.com/app/3a45028f9f35ca8b',
          tab: { id: 10, url: 'https://gemini.google.com/app/3a45028f9f35ca8b' } as chrome.tabs.Tab,
        },
      );
      expect(extResp).toEqual({
        ok: true,
        conversationKey: 'conv:3a45028f9f35ca8b',
        isExternal: true,
        isKnownGcbConversation: false,
      });

      // 3. Persisted GCB conversation -> isExternal: false, isKnownGcbConversation: true
      const gcbResp = await dispatch(
        {
          channel: 'gcb:check-conversation-ownership',
          conversationKey: 'conv:gcb_saved_999',
          documentId: 'doc-51',
          userTurnCount: 2,
          assistantTurnCount: 2,
        },
        {
          id: EXT_ID,
          frameId: 0,
          url: 'https://gemini.google.com/app/gcb_saved_999',
          tab: { id: 51, url: 'https://gemini.google.com/app/gcb_saved_999' } as chrome.tabs.Tab,
        },
      );
      expect(gcbResp).toEqual({
        ok: true,
        conversationKey: 'conv:gcb_saved_999',
        isExternal: false,
        isKnownGcbConversation: true,
      });

      // 4. Blank New Chat -> isExternal: false
      const newChatResp = await dispatch(
        {
          channel: 'gcb:check-conversation-ownership',
          conversationKey: 'conv:new',
          documentId: 'doc-52',
          userTurnCount: 0,
          assistantTurnCount: 0,
          generating: false,
        },
        {
          id: EXT_ID,
          frameId: 0,
          url: 'https://gemini.google.com/app',
          tab: { id: 52, url: 'https://gemini.google.com/app' } as chrome.tabs.Tab,
        },
      );
      expect(newChatResp).toEqual({
        ok: true,
        conversationKey: 'conv:new',
        isExternal: false,
        isKnownGcbConversation: false,
      });

      // 5. External AI Studio conversation -> isExternal: true
      const aiStudioExt = await dispatch(
        {
          channel: 'gcb:check-conversation-ownership',
          conversationKey: 'aistudio:prompt:ext_prompt_7',
          documentId: 'doc-53',
          userTurnCount: 1,
          assistantTurnCount: 1,
        },
        {
          id: EXT_ID,
          frameId: 0,
          url: 'https://aistudio.google.com/prompts/ext_prompt_7',
          tab: { id: 53, url: 'https://aistudio.google.com/prompts/ext_prompt_7' } as chrome.tabs.Tab,
        },
      );
      expect(aiStudioExt).toEqual({
        ok: true,
        conversationKey: 'aistudio:prompt:ext_prompt_7',
        isExternal: true,
        isKnownGcbConversation: false,
      });

      await store.deleteCheckpoint('sess-gcb-known-1');
    });
  });
});
