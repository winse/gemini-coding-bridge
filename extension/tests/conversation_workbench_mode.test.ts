// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import backgroundDef from '../entrypoints/background';
import { mountSetupPageApp } from '../entrypoints/setup/ui';
import { mountSidePanelApp } from '../entrypoints/sidepanel/ui';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';
import {
  INPAGE_WORKBENCH_HOST_ID,
  INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY,
  mountInPageWorkbenchHost,
} from '../src/inpage/workbench-host';
import { BridgeDashboardState, InPageWorkbenchMode } from '../src/runtime-messages';
import {
  __resetConversationWorkbenchModesForTests,
  CONVERSATION_WORKBENCH_MODES_STORAGE_KEY,
  conversationWorkbenchModeKey,
  deleteConversationWorkbenchMode,
  getConversationWorkbenchMode,
  resolveConversationWorkbenchMode,
  setConversationWorkbenchMode,
} from '../src/storage/conversation-workbench-mode';
import {
  DEFAULT_PREFERENCES,
  normalizeWorkbenchModeScope,
  PREFERENCES_STORAGE_KEY,
} from '../src/storage/preferences';

const EXT_ID = 'gcb-wb-scope-test-ext';

function installMockChromeStorage(
  initial: Record<string, unknown> = {},
  opts?: { setDelayMs?: number },
) {
  const disk: Record<string, unknown> = structuredClone(initial);
  const listeners = new Set<
    (changes: Record<string, chrome.storage.StorageChange>, area: string) => void
  >();
  const prevChrome = (globalThis as { chrome?: unknown }).chrome;
  const setSpy = vi.fn(async (items: Record<string, unknown>) => {
    if (opts?.setDelayMs) {
      await new Promise((r) => setTimeout(r, opts.setDelayMs));
    }
    const changes: Record<string, chrome.storage.StorageChange> = {};
    for (const [k, v] of Object.entries(items)) {
      const oldValue = disk[k] === undefined ? undefined : structuredClone(disk[k]);
      const newValue = structuredClone(v);
      disk[k] = newValue;
      changes[k] = { oldValue, newValue };
    }
    for (const fn of Array.from(listeners)) {
      fn(changes, 'local');
    }
  });
  const area = {
    get: vi.fn(async (key: string) => {
      const val = disk[key];
      return val === undefined ? {} : { [key]: structuredClone(val) };
    }),
    set: setSpy,
  };
  (globalThis as { chrome?: unknown }).chrome = {
    runtime: { id: EXT_ID },
    storage: {
      local: area,
      onChanged: {
        addListener: vi.fn((fn) => listeners.add(fn)),
        removeListener: vi.fn((fn) => listeners.delete(fn)),
      },
    },
  };
  return {
    disk,
    setSpy,
    listeners,
    emitExternalChange(key: string, nextVal: unknown) {
      const oldValue = disk[key] === undefined ? undefined : structuredClone(disk[key]);
      const newValue = structuredClone(nextVal);
      disk[key] = newValue;
      const changes: Record<string, chrome.storage.StorageChange> = {
        [key]: { oldValue, newValue },
      };
      for (const fn of Array.from(listeners)) {
        fn(changes, 'local');
      }
    },
    restore() {
      if (prevChrome === undefined) {
        delete (globalThis as { chrome?: unknown }).chrome;
      } else {
        (globalThis as { chrome?: unknown }).chrome = prevChrome;
      }
    },
  };
}

function makeDashboardState(overrides: Partial<BridgeDashboardState> = {}): BridgeDashboardState {
  return {
    hostConnected: true,
    hostError: null,
    hostInfo: {
      hostName: 'gcb-host',
      protocolVersion: 1,
      hostVersion: '0.2.4',
      os: 'windows',
      arch: 'x86_64',
      maxFrameBytes: 1_048_576,
      capabilities: [],
      privilegeNotice: 'ok',
    },
    workspaces: [
      {
        workspaceId: 'ws-1',
        name: 'demo',
        displayHint: 'E:/demo',
        allowSendToGemini: true,
        lastUsedAtMs: 1,
      },
    ],
    preferences: {
      ...DEFAULT_PREFERENCES,
      selectedWorkspaceId: 'ws-1',
    },
    activeTabGemini: {
      tabId: 10,
      platform: 'gemini',
      conversationKey: 'conv:a',
      documentId: 'doc-10',
      generating: false,
      hasDraft: false,
    },
    inPageWorkbenchMode: 'full',
    checkpoint: null,
    activeTasks: [],
    recentSessions: [],
    ...overrides,
  };
}

describe('per-conversation & shared workbench state (full / split / hidden)', () => {
  let restoreChrome: (() => void) | null = null;

  beforeEach(() => {
    __resetConversationWorkbenchModesForTests();
  });

  afterEach(() => {
    restoreChrome?.();
    restoreChrome = null;
    __resetConversationWorkbenchModesForTests();
    document.body.innerHTML = '';
    document.getElementById(INPAGE_WORKBENCH_HOST_ID)?.remove();
    sessionStorage.clear();
    localStorage.clear();
  });

  describe('storage layer & preference normalization', () => {
    it('defaults workbenchModeScope to per_conversation and normalizes values safely', () => {
      expect(DEFAULT_PREFERENCES.workbenchModeScope).toBe('per_conversation');
      expect(normalizeWorkbenchModeScope(undefined)).toBe('per_conversation');
      expect(normalizeWorkbenchModeScope('unknown')).toBe('per_conversation');
      expect(normalizeWorkbenchModeScope('per_conversation')).toBe('per_conversation');
      expect(normalizeWorkbenchModeScope('shared')).toBe('shared');
    });

    it('isolates per-conversation states across chats and platforms, preserves lastOpenMode when hidden, and respects shared scope', async () => {
      const mock = installMockChromeStorage();
      restoreChrome = mock.restore;

      expect(await setConversationWorkbenchMode('gemini', 'conv:new', { mode: 'split' })).toBe(false);

      await setConversationWorkbenchMode('gemini', 'conv:a', { mode: 'full', lastOpenMode: 'full' });
      await setConversationWorkbenchMode('gemini', 'conv:b', { mode: 'hidden', lastOpenMode: 'split' });
      await setConversationWorkbenchMode('aistudio', 'conv:a', { mode: 'split', lastOpenMode: 'split' });

      expect(
        await setConversationWorkbenchMode(
          'gemini',
          'conv:a',
          { mode: 'hidden', lastOpenMode: 'split' },
          { onlyIfAbsent: true },
        ),
      ).toBe(false);

      // Per-conversation resolution
      expect(
        await resolveConversationWorkbenchMode({
          scope: 'per_conversation',
          platform: 'gemini',
          conversationKey: 'conv:a',
          globalMode: 'hidden',
          globalLastOpenMode: 'split',
        }),
      ).toEqual({ mode: 'full', lastOpenMode: 'full', source: 'conversation' });

      expect(
        await resolveConversationWorkbenchMode({
          scope: 'per_conversation',
          platform: 'gemini',
          conversationKey: 'conv:b',
          globalMode: 'full',
          globalLastOpenMode: 'full',
        }),
      ).toEqual({ mode: 'hidden', lastOpenMode: 'split', source: 'conversation' });

      expect(
        await resolveConversationWorkbenchMode({
          scope: 'per_conversation',
          platform: 'aistudio',
          conversationKey: 'conv:a',
          globalMode: 'full',
          globalLastOpenMode: 'full',
        }),
      ).toEqual({ mode: 'split', lastOpenMode: 'split', source: 'conversation' });

      // Brand-new & unrecorded conversations fall back to global state
      expect(
        await resolveConversationWorkbenchMode({
          scope: 'per_conversation',
          platform: 'gemini',
          conversationKey: 'conv:new',
          globalMode: 'split',
          globalLastOpenMode: 'split',
        }),
      ).toEqual({ mode: 'split', lastOpenMode: 'split', source: 'global' });

      expect(
        await resolveConversationWorkbenchMode({
          scope: 'per_conversation',
          platform: 'gemini',
          conversationKey: 'conv:unrecorded',
          globalMode: 'split',
          globalLastOpenMode: 'split',
        }),
      ).toEqual({ mode: 'split', lastOpenMode: 'split', source: 'global' });

      // Shared mode ignores per-conversation entries and always uses global state
      expect(
        await resolveConversationWorkbenchMode({
          scope: 'shared',
          platform: 'gemini',
          conversationKey: 'conv:b',
          globalMode: 'full',
          globalLastOpenMode: 'full',
        }),
      ).toEqual({ mode: 'full', lastOpenMode: 'full', source: 'global' });

      // Deleting a conversation cleans up its saved workbench state
      await deleteConversationWorkbenchMode('gemini', 'conv:b');
      expect(await getConversationWorkbenchMode('gemini', 'conv:b')).toBeUndefined();
    });

    it('performs concurrent-safe read-modify-write across tabs and serializes writes before reads', async () => {
      const mock = installMockChromeStorage({}, { setDelayMs: 10 });
      restoreChrome = mock.restore;

      await setConversationWorkbenchMode('gemini', 'conv:a', { mode: 'full' });
      // Another tab writes conv:b directly into storage
      (mock.disk[CONVERSATION_WORKBENCH_MODES_STORAGE_KEY] as Record<string, unknown>)[
        conversationWorkbenchModeKey('gemini', 'conv:b')
      ] = { mode: 'split', lastOpenMode: 'split', updatedAtMs: Date.now() };

      const writePromise = setConversationWorkbenchMode('gemini', 'conv:a', {
        mode: 'hidden',
        lastOpenMode: 'full',
      });
      const readA = await getConversationWorkbenchMode('gemini', 'conv:a');
      const readB = await getConversationWorkbenchMode('gemini', 'conv:b');
      await writePromise;

      expect(readA?.mode).toBe('hidden');
      expect(readA?.lastOpenMode).toBe('full');
      expect(readB?.mode).toBe('split');
    });
  });

  describe('mountInPageWorkbenchHost per_conversation vs shared state machine', () => {
    it('restores independent full / split / hidden states across SPA conversation switches without clobbering global state', async () => {
      const mock = installMockChromeStorage({
        [PREFERENCES_STORAGE_KEY]: { workbenchModeScope: 'per_conversation' },
        [INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY]: { mode: 'full', lastOpenMode: 'full' },
        [CONVERSATION_WORKBENCH_MODES_STORAGE_KEY]: {
          [conversationWorkbenchModeKey('gemini', 'conv:a')]: {
            mode: 'full',
            lastOpenMode: 'full',
            updatedAtMs: 100,
          },
          [conversationWorkbenchModeKey('gemini', 'conv:b')]: {
            mode: 'split',
            lastOpenMode: 'split',
            updatedAtMs: 200,
          },
          [conversationWorkbenchModeKey('gemini', 'conv:c')]: {
            mode: 'hidden',
            lastOpenMode: 'split',
            updatedAtMs: 300,
          },
        },
      });
      restoreChrome = mock.restore;

      const host = mountInPageWorkbenchHost({
        platform: 'gemini',
        initialPageSupported: true,
        initialConversationAutoOpen: 'pending',
        initialConversationKey: 'conv:a',
        resolveIframeUrl: () => `chrome-extension://${EXT_ID}/workbench.html?embedded=1&platform=gemini`,
      });

      await Promise.resolve();
      await Promise.resolve();

      host.setConversationAutoOpenState('allowed', { conversationKey: 'conv:a', allowAutoRestore: true });
      expect(host.getMode()).toBe('full');

      // Switch to conv:b -> switches to split without touching global layout
      mock.setSpy.mockClear();
      host.setConversationAutoOpenState('pending', { conversationKey: 'conv:b' });
      expect(host.getMode()).toBe('full');
      host.setConversationAutoOpenState('allowed', { conversationKey: 'conv:b', allowAutoRestore: true });
      expect(host.getMode()).toBe('split');
      expect(mock.setSpy).not.toHaveBeenCalled();

      // Switch to conv:c -> switches to hidden (minimized) without touching global layout
      host.setConversationAutoOpenState('pending', { conversationKey: 'conv:c' });
      host.setConversationAutoOpenState('allowed', { conversationKey: 'conv:c', allowAutoRestore: true });
      expect(host.getMode()).toBe('hidden');
      expect(mock.setSpy).not.toHaveBeenCalled();

      // Clicking toggle on minimized conv:c reopens using conv:c's own lastOpenMode ('split'), not global 'full'!
      expect(host.setMode('toggle')).toBe('split');
      expect(mock.disk[INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY]).toMatchObject({
        mode: 'split',
        lastOpenMode: 'split',
      });

      // Switch back to conv:a -> still 'full' even though global is now 'split'!
      host.setConversationAutoOpenState('pending', { conversationKey: 'conv:a' });
      host.setConversationAutoOpenState('allowed', { conversationKey: 'conv:a', allowAutoRestore: true });
      expect(host.getMode()).toBe('full');

      // Switch to brand-new conv:new -> uses latest global state ('split')!
      host.setConversationAutoOpenState('allowed', { conversationKey: 'conv:new', allowAutoRestore: true });
      expect(host.getMode()).toBe('split');

      host.dispose();
    });

    it('adopts baseline for unrecorded chats and preserves current mode on conv:new -> conv:id route upgrades', async () => {
      const mock = installMockChromeStorage({
        [PREFERENCES_STORAGE_KEY]: { workbenchModeScope: 'per_conversation' },
        [INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY]: { mode: 'full', lastOpenMode: 'full' },
      });
      restoreChrome = mock.restore;

      const host = mountInPageWorkbenchHost({
        platform: 'gemini',
        initialPageSupported: true,
        initialConversationAutoOpen: 'allowed',
        initialConversationKey: 'conv:old_1',
        resolveIframeUrl: () => `chrome-extension://${EXT_ID}/workbench.html?embedded=1&platform=gemini`,
      });

      await vi.waitFor(() => {
        expect(host.getMode()).toBe('full');
      });

      // Baseline for conv:old_1 was adopted -> switching conv:old_2 to split must NOT alter conv:old_1!
      host.setConversationAutoOpenState('pending', { conversationKey: 'conv:old_2' });
      host.setConversationAutoOpenState('allowed', { conversationKey: 'conv:old_2', allowAutoRestore: true });
      expect(host.getMode()).toBe('full');
      host.setMode('split');

      // Wait for async per-conversation write
      await vi.waitFor(async () => {
        expect((await getConversationWorkbenchMode('gemini', 'conv:old_2'))?.mode).toBe('split');
      });

      // Returning to conv:old_1 keeps 'full'
      host.setConversationAutoOpenState('pending', { conversationKey: 'conv:old_1' });
      host.setConversationAutoOpenState('allowed', { conversationKey: 'conv:old_1', allowAutoRestore: true });
      expect(host.getMode()).toBe('full');

      // New chat opens in global 'split', then another tab changes global to 'hidden';
      // when this new chat upgrades to conv:fresh_99, it keeps 'split' and saves it for conv:fresh_99!
      host.setConversationAutoOpenState('allowed', { conversationKey: 'conv:new', allowAutoRestore: true });
      expect(host.getMode()).toBe('split');
      mock.emitExternalChange(INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY, {
        mode: 'hidden',
        lastOpenMode: 'split',
      });
      // In per_conversation mode, remote global change must NOT collapse this already-open tab!
      expect(host.getMode()).toBe('split');

      host.setConversationAutoOpenState('pending', { conversationKey: 'conv:fresh_99' });
      host.setConversationAutoOpenState('allowed', { conversationKey: 'conv:fresh_99', allowAutoRestore: true });
      expect(host.getMode()).toBe('split');
      await vi.waitFor(async () => {
        expect((await getConversationWorkbenchMode('gemini', 'conv:fresh_99'))?.mode).toBe('split');
      });

      host.dispose();
    });

    it('in shared mode syncs all open GCB tabs via storage changes while leaving external chats minimized', async () => {
      const mock = installMockChromeStorage({
        [PREFERENCES_STORAGE_KEY]: { workbenchModeScope: 'shared' },
        [INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY]: { mode: 'full', lastOpenMode: 'full' },
        [CONVERSATION_WORKBENCH_MODES_STORAGE_KEY]: {
          // Stale per-conversation record must be ignored in shared mode
          [conversationWorkbenchModeKey('gemini', 'conv:b')]: {
            mode: 'hidden',
            lastOpenMode: 'split',
            updatedAtMs: 100,
          },
        },
      });
      restoreChrome = mock.restore;

      const doc2 = document.implementation.createHTMLDocument('tab2');
      const doc3 = document.implementation.createHTMLDocument('tab3');
      const url = () => `chrome-extension://${EXT_ID}/workbench.html?embedded=1&platform=gemini`;

      const tabA = mountInPageWorkbenchHost({
        platform: 'gemini',
        initialConversationAutoOpen: 'allowed',
        initialConversationKey: 'conv:a',
        resolveIframeUrl: url,
      });
      const tabB = mountInPageWorkbenchHost({
        platform: 'gemini',
        doc: doc2,
        initialConversationAutoOpen: 'allowed',
        initialConversationKey: 'conv:b',
        resolveIframeUrl: url,
      });
      const tabExt = mountInPageWorkbenchHost({
        platform: 'gemini',
        doc: doc3,
        initialConversationAutoOpen: 'external',
        initialConversationKey: 'conv:ext_only',
        resolveIframeUrl: url,
      });

      await vi.waitFor(() => {
        expect(tabA.getMode()).toBe('full');
        expect(tabB.getMode()).toBe('full');
      });
      expect(tabExt.getMode()).toBe('hidden');

      // Changing tabA to split syncs tabB to split immediately, does not write per-conversation map,
      // and keeps external tabExt hidden!
      tabA.setMode('split');
      await vi.waitFor(() => {
        expect(tabB.getMode()).toBe('split');
      });
      expect(tabExt.getMode()).toBe('hidden');
      const convMap = mock.disk[CONVERSATION_WORKBENCH_MODES_STORAGE_KEY] as Record<string, unknown>;
      expect(convMap[conversationWorkbenchModeKey('gemini', 'conv:a')]).toBeUndefined();

      // Changing tabA to hidden syncs tabB to hidden too
      tabA.setMode('hidden');
      await vi.waitFor(() => {
        expect(tabB.getMode()).toBe('hidden');
      });

      // Switching preference back to per_conversation via storage change stops global cross-tab syncing
      mock.emitExternalChange(PREFERENCES_STORAGE_KEY, { workbenchModeScope: 'per_conversation' });
      expect(tabA.getModeScope()).toBe('per_conversation');
      expect(tabB.getModeScope()).toBe('per_conversation');

      tabA.setMode('full');
      await Promise.resolve();
      await Promise.resolve();
      expect(tabA.getMode()).toBe('full');
      expect(tabB.getMode()).toBe('hidden');

      tabA.dispose();
      tabB.dispose();
      tabExt.dispose();
    });

    it('commits manual mode changed during pending ownership only if confirmed allowed, never if external', async () => {
      const mock = installMockChromeStorage({
        [PREFERENCES_STORAGE_KEY]: { workbenchModeScope: 'per_conversation' },
        [INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY]: { mode: 'full', lastOpenMode: 'full' },
      });
      restoreChrome = mock.restore;
      const url = () => `chrome-extension://${EXT_ID}/workbench.html?embedded=1&platform=gemini`;

      // Case 1: pending -> user chooses split -> confirmed allowed -> persists to both global & conv
      const host1 = mountInPageWorkbenchHost({
        platform: 'gemini',
        initialConversationAutoOpen: 'pending',
        initialConversationKey: 'conv:gcb_pending',
        resolveIframeUrl: url,
      });
      await Promise.resolve();
      await Promise.resolve();

      mock.setSpy.mockClear();
      host1.setMode('split');
      expect(host1.getMode()).toBe('split');
      expect(mock.setSpy).not.toHaveBeenCalled();

      host1.setConversationAutoOpenState('allowed', {
        conversationKey: 'conv:gcb_pending',
        allowAutoRestore: true,
      });
      await vi.waitFor(async () => {
        expect((await getConversationWorkbenchMode('gemini', 'conv:gcb_pending'))?.mode).toBe('split');
      });
      expect(mock.disk[INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY]).toMatchObject({ mode: 'split' });
      host1.dispose();

      // Case 2: pending -> user chooses full -> confirmed external -> stays open locally but NEVER writes to storage
      const host2 = mountInPageWorkbenchHost({
        platform: 'gemini',
        initialConversationAutoOpen: 'pending',
        initialConversationKey: 'conv:ext_pending',
        resolveIframeUrl: url,
      });
      await Promise.resolve();
      await Promise.resolve();

      mock.setSpy.mockClear();
      host2.setMode('full');
      expect(host2.getMode()).toBe('full');
      host2.setConversationAutoOpenState('external', { conversationKey: 'conv:ext_pending' });
      expect(host2.getMode()).toBe('full');
      await Promise.resolve();
      await Promise.resolve();
      expect(mock.setSpy).not.toHaveBeenCalled();
      expect(await getConversationWorkbenchMode('gemini', 'conv:ext_pending')).toBeUndefined();
      expect(mock.disk[INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY]).toMatchObject({ mode: 'split' });
      host2.dispose();
    });

    it('lets saved per-conversation state win over sessionStorage reload-reopen token', async () => {
      const mock = installMockChromeStorage({
        [PREFERENCES_STORAGE_KEY]: { workbenchModeScope: 'per_conversation' },
        [INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY]: { mode: 'full', lastOpenMode: 'full' },
        [CONVERSATION_WORKBENCH_MODES_STORAGE_KEY]: {
          [conversationWorkbenchModeKey('gemini', 'conv:saved_split')]: {
            mode: 'split',
            lastOpenMode: 'split',
            updatedAtMs: 500,
          },
        },
      });
      restoreChrome = mock.restore;
      const url = () => `chrome-extension://${EXT_ID}/workbench.html?embedded=1&platform=gemini`;

      const host1 = mountInPageWorkbenchHost({
        platform: 'gemini',
        initialConversationAutoOpen: 'allowed',
        initialConversationKey: 'conv:new',
        resolveIframeUrl: url,
      });
      host1.setMode('full');
      host1.scheduleReopenAfterReload('conv:saved_split');
      host1.dispose();

      const host2 = mountInPageWorkbenchHost({
        platform: 'gemini',
        initialConversationAutoOpen: 'pending',
        initialConversationKey: 'conv:saved_split',
        resolveIframeUrl: url,
      });
      await Promise.resolve();
      await Promise.resolve();

      // Still hidden while pending (no premature full flash!)
      expect(host2.getMode()).toBe('hidden');
      host2.setConversationAutoOpenState('allowed', {
        conversationKey: 'conv:saved_split',
        allowAutoRestore: true,
      });
      expect(host2.getMode()).toBe('split');
      host2.dispose();
    });
  });

  describe('settings UI controls across Workbench, Setup Page, and Side Panel', () => {
    it('renders and toggles workbenchModeScope in Workbench right-panel preferences card', () => {
      const updatePreferences = vi.fn(async () => undefined);
      const controller: WorkbenchController = {
        openSetupPage: vi.fn(async () => undefined),
        openActivityPage: vi.fn(async () => undefined),
        focusGeminiTab: vi.fn(async () => undefined),
        pickWorkspace: vi.fn(async () => undefined),
        selectWorkspace: vi.fn(async () => undefined),
        updatePreferences,
        startTask: vi.fn(async () => undefined),
        enqueueSteering: vi.fn(async () => undefined),
        confirmSend: vi.fn(async () => undefined),
        decideApproval: vi.fn(async () => undefined),
        pause: vi.fn(async () => undefined),
        resume: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
        requestCompaction: vi.fn(async () => ''),
        restoreLatestCheckpoint: vi.fn(async () => []),
      };

      const root = document.createElement('div');
      document.body.appendChild(root);
      const ui = mountWorkbenchApp(root, controller, { embedded: true });
      ui.updateState(makeDashboardState());

      root.querySelector<HTMLButtonElement>('[data-testid="wb-rtab-progress"]')!.click();
      const perConvBtn = root.querySelector<HTMLButtonElement>(
        '[data-testid="wb-pref-workbench-scope-per_conversation"]',
      )!;
      const sharedBtn = root.querySelector<HTMLButtonElement>(
        '[data-testid="wb-pref-workbench-scope-shared"]',
      )!;
      expect(perConvBtn.classList.contains('active')).toBe(true);
      expect(sharedBtn.classList.contains('active')).toBe(false);

      sharedBtn.click();
      expect(updatePreferences).toHaveBeenCalledWith({ workbenchModeScope: 'shared' });

      ui.updateState(
        makeDashboardState({
          preferences: {
            ...DEFAULT_PREFERENCES,
            selectedWorkspaceId: 'ws-1',
            workbenchModeScope: 'shared',
          },
        }),
      );
      expect(
        root
          .querySelector<HTMLButtonElement>('[data-testid="wb-pref-workbench-scope-shared"]')!
          .classList.contains('active'),
      ).toBe(true);
    });

    it('renders and saves workbenchModeScope in Setup Page preferences card', async () => {
      const savePreferences = vi.fn(async (patch) =>
        makeDashboardState({
          preferences: {
            ...DEFAULT_PREFERENCES,
            selectedWorkspaceId: 'ws-1',
            workbenchModeScope: patch.workbenchModeScope ?? 'per_conversation',
          },
        }),
      );
      const root = document.createElement('div');
      document.body.appendChild(root);
      const app = mountSetupPageApp(root, {
        detectedExtensionId: 'a'.repeat(32),
        checkConnection: vi.fn(async () => makeDashboardState()),
        pickWorkspace: vi.fn(async () => makeDashboardState()),
        savePreferences,
        openGeminiWeb: vi.fn(async () => undefined),
      });
      app.updateDashboard(makeDashboardState());

      const sharedOpt = root.querySelector<HTMLButtonElement>(
        '[data-testid="workbench-scope-option-shared"]',
      )!;
      expect(sharedOpt).not.toBeNull();
      sharedOpt.click();

      await vi.waitFor(() => {
        expect(savePreferences).toHaveBeenCalledWith(
          expect.objectContaining({ workbenchModeScope: 'shared' }),
        );
        expect(root.querySelector('[data-testid="setup-toast"]')?.textContent).toContain('已自动保存');
      });
    });

    it('renders and updates workbenchModeScope in Side Panel settings drawer', () => {
      const updatePreferences = vi.fn(async () => undefined);
      const root = document.createElement('div');
      document.body.appendChild(root);
      const app = mountSidePanelApp(root, {
        checkConnection: vi.fn(async () => undefined),
        pickWorkspace: vi.fn(async () => undefined),
        selectWorkspace: vi.fn(async () => undefined),
        revokeWorkspace: vi.fn(async () => undefined),
        updatePreferences,
        startTask: vi.fn(async () => undefined),
        confirmSend: vi.fn(async () => undefined),
        sendProtocolReminder: vi.fn(async () => undefined),
        decideApproval: vi.fn(async () => undefined),
        pause: vi.fn(async () => undefined),
        resume: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
        exportLogs: vi.fn(async () => ''),
        clearLogs: vi.fn(async () => undefined),
      });
      app.updateState(makeDashboardState());

      // Open settings panel via gear toggle
      const settingsBtn = root.querySelector<HTMLButtonElement>('[data-testid="btn-settings"]')!;
      expect(settingsBtn).not.toBeNull();
      settingsBtn.click();

      const sel = root.querySelector<HTMLSelectElement>(
        '[data-testid="select-workbench-mode-scope"]',
      )!;
      expect(sel).not.toBeNull();
      expect(sel.value).toBe('per_conversation');

      sel.value = 'shared';
      sel.dispatchEvent(new Event('change'));
      expect(updatePreferences).toHaveBeenCalledWith({ workbenchModeScope: 'shared' });
    });
  });

  describe('background switchConversation & updatePreferences scope integration', () => {
    it('respects saved per-conversation mode (split / hidden) on switchConversation and syncs active mode when switching to shared', async () => {
      const storageLocal = new Map<string, unknown>([
        [PREFERENCES_STORAGE_KEY, { ...DEFAULT_PREFERENCES, workbenchModeScope: 'per_conversation' }],
        [INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY, { mode: 'full', lastOpenMode: 'full' }],
        [
          CONVERSATION_WORKBENCH_MODES_STORAGE_KEY,
          {
            [conversationWorkbenchModeKey('gemini', 'conv:split_chat')]: {
              mode: 'split',
              lastOpenMode: 'split',
              updatedAtMs: 1000,
            },
            [conversationWorkbenchModeKey('gemini', 'conv:hidden_chat')]: {
              mode: 'hidden',
              lastOpenMode: 'full',
              updatedAtMs: 1001,
            },
          },
        ],
      ]);

      const tabModes = new Map<number, InPageWorkbenchMode>([
        [10, 'full'],
        [20, 'hidden'],
        [30, 'hidden'],
      ]);
      const tabs = new Map<number, { id: number; url: string; windowId: number; index: number; active: boolean }>([
        [10, { id: 10, url: 'https://gemini.google.com/app/caller_chat', windowId: 1, index: 0, active: true }],
        [20, { id: 20, url: 'https://gemini.google.com/app/split_chat', windowId: 1, index: 1, active: false }],
        [30, { id: 30, url: 'https://gemini.google.com/app/hidden_chat', windowId: 1, index: 2, active: false }],
      ]);

      type MsgListener = (
        raw: unknown,
        sender: chrome.runtime.MessageSender,
        sendResponse: (resp?: unknown) => void,
      ) => boolean | void;
      const listeners: MsgListener[] = [];
      const setModeCalls: Array<{ tabId: number; mode: unknown; persist?: boolean }> = [];

      const prevChrome = (globalThis as { chrome?: unknown }).chrome;
      restoreChrome = () => {
        if (prevChrome === undefined) {
          delete (globalThis as { chrome?: unknown }).chrome;
        } else {
          (globalThis as { chrome?: unknown }).chrome = prevChrome;
        }
      };

      (globalThis as { chrome?: unknown }).chrome = {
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
              storageLocal.has(key) ? { [key]: structuredClone(storageLocal.get(key)) } : {},
            ),
            set: vi.fn(async (obj: Record<string, unknown>) => {
              for (const [k, v] of Object.entries(obj)) storageLocal.set(k, structuredClone(v));
            }),
          },
        },
        tabs: {
          get: vi.fn(async (id: number) => tabs.get(id) ?? null),
          query: vi.fn(async () => Array.from(tabs.values())),
          update: vi.fn(async (id: number, props: Record<string, unknown>) => {
            const t = tabs.get(id);
            if (t && typeof props.active === 'boolean') t.active = props.active;
            return t ?? null;
          }),
          sendMessage: vi.fn(
            async (
              tabId: number,
              msg: { cmd?: string; mode?: InPageWorkbenchMode; persist?: boolean },
            ) => {
              if (msg.cmd === 'getWorkbenchMode') {
                return { ok: true, mode: tabModes.get(tabId) ?? 'hidden' };
              }
              if (msg.cmd === 'setWorkbenchMode' && msg.mode) {
                setModeCalls.push({ tabId, mode: msg.mode, persist: msg.persist });
                if (msg.mode === 'full' || msg.mode === 'split' || msg.mode === 'hidden') {
                  tabModes.set(tabId, msg.mode);
                }
                return { ok: true, mode: tabModes.get(tabId) };
              }
              if (msg.cmd === 'getAccountIdentity') {
                return {
                  ok: true,
                  identity: { accountKey: 'a@b.com', email: 'a@b.com', label: 'a@b.com', source: 'dom' },
                };
              }
              if (msg.cmd === 'getSidebarConversations') {
                return { ok: true, conversations: [] };
              }
              if (msg.cmd === 'snapshot') {
                const t = tabs.get(tabId);
                const convKey = t?.url.includes('split_chat')
                  ? 'conv:split_chat'
                  : t?.url.includes('hidden_chat')
                    ? 'conv:hidden_chat'
                    : 'conv:caller_chat';
                return {
                  ok: true,
                  snapshot: {
                    route: '/app/' + convKey.slice(5),
                    documentId: `doc-${tabId}`,
                    conversationKey: convKey,
                    generating: false,
                    draft: '',
                    assistantTurnCount: 1,
                    userTurnCount: 1,
                    assistantMessageKey: `a-${tabId}`,
                    userMessageKey: `u-${tabId}`,
                    text: '',
                    gcbCodeBlocks: [],
                    error: null,
                    platformBlocked: false,
                    composerReady: true,
                  },
                };
              }
              return { ok: true };
            },
          ),
          onRemoved: { addListener: vi.fn() },
          onUpdated: { addListener: vi.fn() },
          onActivated: { addListener: vi.fn() },
        },
        windows: {
          WINDOW_ID_NONE: -1,
          update: vi.fn(async () => undefined),
          onFocusChanged: { addListener: vi.fn() },
        },
      };

      backgroundDef.main();

      const embeddedSender: chrome.runtime.MessageSender = {
        id: EXT_ID,
        frameId: 1,
        url: `chrome-extension://${EXT_ID}/workbench.html?embedded=1&platform=gemini`,
        tab: tabs.get(10) as unknown as chrome.tabs.Tab,
      };

      const dispatchUi = (msg: Record<string, unknown>) =>
        new Promise<Record<string, unknown>>((resolve) => {
          for (const fn of listeners) {
            if (fn(msg, embeddedSender, (r) => resolve((r ?? {}) as Record<string, unknown>)) === true) {
              return;
            }
          }
          resolve({ ok: false });
        });

      // 1. Switch from full tab 10 -> tab 20 (saved 'split'): MUST open tab 20 in 'split' with persist: false!
      const resSplit = await dispatchUi({
        channel: 'gcb:ui-action',
        action: 'switchConversation',
        platform: 'gemini',
        conversationKey: 'conv:split_chat',
      });
      expect(resSplit.ok).toBe(true);
      await vi.waitFor(() => {
        expect(setModeCalls).toContainEqual({ tabId: 20, mode: 'split', persist: false });
      });

      // 2. Switch from full tab 10 -> tab 30 (saved 'hidden'): MUST NOT force-open tab 30!
      setModeCalls.length = 0;
      const resHidden = await dispatchUi({
        channel: 'gcb:ui-action',
        action: 'switchConversation',
        platform: 'gemini',
        conversationKey: 'conv:hidden_chat',
      });
      expect(resHidden.ok).toBe(true);
      await new Promise((r) => setTimeout(r, 30));
      expect(setModeCalls.filter((c) => c.tabId === 30)).toEqual([]);
      expect(tabModes.get(30)).toBe('hidden');

      // 3. Switching to shared mode from embedded tab 10 (currently 'split') updates global layout to 'split'
      //    so tab 10 doesn't snap to a stale global 'hidden' state!
      storageLocal.set(INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY, { mode: 'hidden', lastOpenMode: 'full' });
      tabModes.set(10, 'split');
      const resPref = await dispatchUi({
        channel: 'gcb:ui-action',
        action: 'updatePreferences',
        patch: { workbenchModeScope: 'shared' },
      });
      expect(resPref.ok).toBe(true);
      expect(storageLocal.get(INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY)).toMatchObject({
        mode: 'split',
        lastOpenMode: 'split',
      });
    });
  });
});
