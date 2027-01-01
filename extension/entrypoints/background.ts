import { defineBackground } from 'wxt/sandbox';
import { collectRuntimeVersions, type ComponentRuntimeInfo } from '../src/build-info';
import {
  AccountIdentity,
  accountIndexFromUrl,
  buildAccountLabel,
  fallbackAccountKey,
} from '../src/adapter/common/account';
import {
  DomHealthReport,
  PlatformSelectorOverridesMap,
  SELECTOR_OVERRIDES_STORAGE_KEY,
} from '../src/adapter/common/selector-health';
import {
  ConversationSnapshot,
  ConversationTranscript,
} from '../src/adapter/common/types';
import { isActiveAgentState, isUnsentGcbDraftForRound } from '../src/agent/loop';
import { MultiTaskSessionManager, TabSessionSlot } from '../src/agent/session-manager';
import { McpCatalogRegistry, McpHubSnapshot, McpImportCandidate } from '../src/mcp/catalog';
import {
  DockAgentConfigSnapshot,
  HostHelloInfo,
  NativeHostClient,
  OutputFilterSnapshot,
  SelectorOverridesSnapshot,
  WorkspaceSummary,
} from '../src/native/client';
import { NativeTransport } from '../src/native/transport';
import { BrowserControlCoordinator } from '../src/background/browser-coordinator';
import { GeminiUsageService } from '../src/background/gemini-usage-service';
import {
  activateTabAndWindow,
  buildBoundConversationUrl,
  buildNavigationGuardState,
  createUngroupedTab,
  detectPlatformFromUrl,
  detectTrustedModelPlatform,
  deriveTabConversationKey,
  evaluateExternalWorkbenchOwnership,
  getPlatformDisplayName,
  getPlatformNewChatUrl,
  getPlatformUrlPattern,
  groupBackgroundWorkerTab,
  isExternalTabConversation,
  isTrustedExtensionUiSender,
  isTrustedModelTabSender,
  ModelTabRef,
  resolveEmbeddedHostModelTab,
  sendTopFrameContentCmd,
  TabMessagingAdapter,
  waitForModelTabReady,
} from '../src/background/tab-adapter';
import {
  BackgroundActionEnv,
  BuildDashboardStateOptions,
  UiActionInvocation,
} from '../src/background/ui-action-env';
import { handleConversationControlUiAction } from '../src/background/ui-actions-control';
import { handleTaskLifecycleUiAction } from '../src/background/ui-actions-task';
import { buildSessionTabWorkspaceAccessor, createTabOutboundMentionHydrator, handleTrustedComposerBridgeMessage } from '../src/background/composer-bridge';
import { handleWorkspaceAndSystemUiAction } from '../src/background/ui-actions-workspace';
import {
  DEFAULT_WEB_MODEL_PLATFORM,
  isSupportedPlatformUrl as isSupportedModelPageUrl,
  listPlatformDescriptors,
  normalizePlatformId,
} from '../src/platform/registry';
import {
  BridgeDashboardState,
  ContentToBackgroundMessage,
  ConversationOwnershipCheckMessage,
  ConversationOwnershipCheckResponse,
  DomHealthReportMessage,
  InPageWorkbenchMode,
  SIDEPANEL_PORT_NAME,
  ComposerBridgeMessage,
  SidePanelActionMessage,
} from '../src/runtime-messages';
import { deriveToolbarBadgeState } from '../src/sidepanel/feedback-model';
import { HostMirroredCheckpointStore } from '../src/storage/host-mirror-store';
import { IndexedDbCheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';
import {
  extractGcbSessionRefs,
  forkCheckpointForBranchedConversation,
  isExternalNonWorkbenchCheckpoint,
  mergeConversationCheckpoints,
  SessionThreadSummary,
} from '../src/storage/history-sync';
import { isCheckpointMatchingTabConversation } from '../src/workbench/timeline';
import { INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY } from '../src/inpage/workbench-host';
import { resolveConversationWorkbenchMode } from '../src/storage/conversation-workbench-mode';
import {
  loadPreferences,
  normalizeWorkbenchModeScope,
  WebModelPlatform,
} from '../src/storage/preferences';
import {
  configureProjectsHostSync,
  findProjectForWorkspaceOrId,
  loadStoredProjects,
  LocalProjectRecord,
  noteHostProjectsSynced,
  normalizeStoredProjects,
  ProjectFolderRef,
  reconcileProjectsWithWorkspaces,
  resolveProjectFolders,
  saveStoredProjects,
  selectExplicitProjects,
  serializeExplicitProjects,
} from '../src/storage/projects';
import { NativeSidebarConversation } from '../src/workbench/sidebar-model';
import { COMPILE_ENABLE_FLOW } from '../src/platform/build-config';
import {
  FlowBackgroundCoordinator,
  isFlowRuntimeMessageChannel,
} from '../src/background/flow-coordinator';
import { DockDispatcher } from '../src/subagent/dock-dispatcher';
import { createDockModelDiscovery } from '../src/subagent/dock-models';
import type { ModelPickerSnapshot } from '../src/runtime-messages';
import { parsePersistedWorkbenchUiState, WORKBENCH_UI_STATE_STORAGE_KEY } from '../src/workbench/workbench-state';
import { SubagentOrchestrator } from '../src/subagent/orchestrator';
import { DEFAULT_WORKER_CONCURRENCY } from '../src/subagent/roles';
import { ManagedWorkerTabPool } from '../src/subagent/tab-pool';

export * from '../src/background/tab-adapter';

const WORKER_TAB_STAGGER_MS = 900;

export default defineBackground({
  type: 'module',
  main() {
    if (chrome.sidePanel?.setPanelBehavior) {
      chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined);
    }

    chrome.runtime.onInstalled.addListener((details) => {
      if (details.reason === 'install') {
        createUngroupedTab({ url: chrome.runtime.getURL('/setup.html') })
          .catch(() => undefined);
      }
    });

    const transport = new NativeTransport();
    const hostClient = new NativeHostClient(transport);
    // IndexedDB (`gcb_agent_db_v1`) is the fast local working cache; every checkpoint is mirrored
    // to a durable per-Google-account database on the local Rust Host (`accounts/<accountKey>/`).
    const ACCOUNT_INDEX_MAP_STORAGE_KEY = 'gcb_account_index_map_v1';
    const TAB_ACCOUNT_CACHE_TTL_MS = 60_000;
    const tabAccountCache = new Map<
      number,
      { urlIndex: number; identity: AccountIdentity; cachedAtMs: number }
    >();
    const urlIndexAccountCache = new Map<number, AccountIdentity>();
    let urlIndexMapLoaded = false;
    let urlIndexMapLoadPromise: Promise<void> | null = null;

    const ensureUrlIndexMapLoaded = (): Promise<void> => {
      if (urlIndexMapLoaded) return Promise.resolve();
      if (urlIndexMapLoadPromise) return urlIndexMapLoadPromise;
      urlIndexMapLoadPromise = (async () => {
        try {
          if (typeof chrome !== 'undefined' && chrome.storage?.local?.get) {
            const data = await chrome.storage.local.get(ACCOUNT_INDEX_MAP_STORAGE_KEY);
            const raw = data?.[ACCOUNT_INDEX_MAP_STORAGE_KEY];
            if (raw && typeof raw === 'object') {
              for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
                const idx = Number(k);
                if (!Number.isInteger(idx) || idx < 0 || !v || typeof v !== 'object') continue;
                const rec = v as Partial<AccountIdentity>;
                if (typeof rec.accountKey === 'string' && rec.accountKey && rec.source === 'dom') {
                  urlIndexAccountCache.set(idx, {
                    accountKey: rec.accountKey,
                    ...(typeof rec.email === 'string' ? { email: rec.email } : {}),
                    ...(typeof rec.displayName === 'string'
                      ? { displayName: rec.displayName }
                      : {}),
                    label: typeof rec.label === 'string' ? rec.label : rec.accountKey,
                    source: 'dom',
                  });
                }
              }
            }
          }
        } catch {
          // ignore storage errors
        } finally {
          urlIndexMapLoaded = true;
        }
      })();
      return urlIndexMapLoadPromise;
    };

    const persistUrlIndexAccountCache = (): void => {
      try {
        if (typeof chrome !== 'undefined' && chrome.storage?.local?.set) {
          const obj: Record<string, AccountIdentity> = {};
          for (const [idx, id] of urlIndexAccountCache.entries()) {
            if (id.source === 'dom') {
              obj[String(idx)] = id;
            }
          }
          void Promise.resolve(
            chrome.storage.local.set({ [ACCOUNT_INDEX_MAP_STORAGE_KEY]: obj }),
          ).catch(() => undefined);
        }
      } catch {
        // ignore
      }
    };

    const resolveTabAccount = async (
      tabId: number,
      opts?: { waitForEmail?: boolean },
    ): Promise<AccountIdentity | null> => {
      await ensureUrlIndexMapLoaded();
      const tabInfo = await chrome.tabs.get(tabId).catch(() => null);
      const tabUrl = tabInfo?.url ?? '';
      const urlIndex = tabUrl ? accountIndexFromUrl(tabUrl) : 0;

      const freshCached = tabAccountCache.get(tabId);
      if (
        freshCached &&
        freshCached.urlIndex === urlIndex &&
        freshCached.identity.source === 'dom' &&
        Date.now() - freshCached.cachedAtMs < TAB_ACCOUNT_CACHE_TTL_MS
      ) {
        return freshCached.identity;
      }

      const probe = async (): Promise<AccountIdentity | null> => {
        const resp = await sendTopFrameContentCmd<{
          ok: boolean;
          identity?: AccountIdentity;
        }>(tabId, { channel: 'gcb:content-cmd', cmd: 'getAccountIdentity' }).catch(() => null);
        return resp?.ok && resp.identity?.accountKey ? resp.identity : null;
      };

      let identity = await probe();
      if (opts?.waitForEmail && (!identity || identity.source !== 'dom')) {
        for (const delayMs of [250, 450, 700]) {
          await new Promise((r) => setTimeout(r, delayMs));
          const retry = await probe();
          if (retry) {
            identity = retry;
            if (retry.source === 'dom') break;
          }
        }
      }

      const now = Date.now();
      if (identity && identity.source === 'dom') {
        tabAccountCache.set(tabId, { urlIndex, identity, cachedAtMs: now });
        if (urlIndexAccountCache.get(urlIndex)?.accountKey !== identity.accountKey) {
          urlIndexAccountCache.set(urlIndex, identity);
          persistUrlIndexAccountCache();
        }
        return identity;
      }

      const prevTab = tabAccountCache.get(tabId);
      if (prevTab && prevTab.urlIndex === urlIndex && prevTab.identity.source === 'dom') {
        return prevTab.identity;
      }

      const cachedByIndex = urlIndexAccountCache.get(urlIndex);
      if (cachedByIndex && cachedByIndex.source === 'dom') {
        tabAccountCache.set(tabId, { urlIndex, identity: cachedByIndex, cachedAtMs: now });
        return cachedByIndex;
      }

      if (identity) {
        tabAccountCache.set(tabId, { urlIndex, identity, cachedAtMs: now });
        return identity;
      }

      if (tabUrl && detectPlatformFromUrl(tabUrl)) {
        const synth: AccountIdentity = {
          accountKey: fallbackAccountKey(tabUrl),
          label: buildAccountLabel(undefined, undefined, tabUrl),
          source: 'url-index',
        };
        tabAccountCache.set(tabId, { urlIndex, identity: synth, cachedAtMs: now });
        return synth;
      }

      return null;
    };

    const localStore = new IndexedDbCheckpointStore();
    const store = new HostMirroredCheckpointStore(localStore, hostClient, {
      resolveAccount: async (cp) => {
        if (cp.accountKey) {
          return { accountKey: cp.accountKey };
        }
        const tabId = cp.binding?.tabId;
        if (typeof tabId === 'number') {
          const acct = await resolveTabAccount(tabId).catch(() => null);
          if (acct) {
            return { accountKey: acct.accountKey, label: acct.label, source: acct.source };
          }
        }
        return null;
      },
      onRestored: (_accountKey, restored) => {
        if (restored > 0) {
          recentSessionsDirty = true;
          void broadcastDashboardState();
        }
      },
    });
    chrome.runtime.onSuspend?.addListener(() => {
      void store.flushPending();
    });
    const mcpCatalog = new McpCatalogRegistry();

    // Registry of background subagent worker tabs (`tabId -> TabMessagingAdapter`)
    // strictly isolated from all user-facing root conversation tabs.
    const workerAdaptersByTabId = new Map<number, TabMessagingAdapter>();
    const workerOwnerByTabId = new Map<number, number>();
    let workerTabGroupId: number | undefined;

    const workerTabIdSet: ReadonlySet<number> = {
      has: (id: number) => workerAdaptersByTabId.has(id),
      get size() {
        return workerAdaptersByTabId.size;
      },
      [Symbol.iterator]: () => workerAdaptersByTabId.keys(),
      entries: () => {
        throw new Error('Not implemented');
      },
      keys: () => workerAdaptersByTabId.keys(),
      values: () => workerAdaptersByTabId.keys(),
      forEach: (cb) => workerAdaptersByTabId.forEach((_v, k) => cb(k, k, workerTabIdSet)),
    };

    let nextWorkerLaunchAtMs = 0;

    const workerPool = new ManagedWorkerTabPool(
      async (_slotId, _subagentId, context) => {
        // Stagger simultaneous background tab launches slightly so Gemini Web doesn't receive
        // a burst of brand-new automated conversations in the exact same millisecond.
        const now = Date.now();
        const scheduledAt = Math.max(now, nextWorkerLaunchAtMs);
        nextWorkerLaunchAtMs = scheduledAt + WORKER_TAB_STAGGER_MS;
        if (scheduledAt > now) {
          await new Promise((r) => setTimeout(r, scheduledAt - now));
        }

        const prefs = await loadPreferences();
        const workerPlatform: WebModelPlatform = normalizePlatformId(
          context?.platform ?? prefs.preferredPlatform ?? DEFAULT_WEB_MODEL_PLATFORM,
        );
        const createdTab = await chrome.tabs.create({
          url: context?.resumeUrl || getPlatformNewChatUrl(workerPlatform),
          active: false,
        });
        const workerTabId = createdTab.id;
        if (typeof workerTabId !== 'number') {
          throw new Error(`无法创建后台 ${getPlatformDisplayName(workerPlatform)} 工作标签页`);
        }
        if (typeof chrome.tabs?.update === 'function') {
          void chrome.tabs.update(workerTabId, { autoDiscardable: false }).catch(() => undefined);
        }

        workerTabGroupId = await groupBackgroundWorkerTab({
          workerTabId,
          existingGroupId: workerTabGroupId,
          windowId: createdTab.windowId,
          groupTabs:
            typeof chrome.tabs?.group === 'function'
              ? (opts) => chrome.tabs.group(opts)
              : null,
        });

        const workerAdapter = new TabMessagingAdapter();
        workerAdapter.setPreferredPlatform(workerPlatform);
        workerAdapter.setTargetTab(workerTabId, workerPlatform);
        workerAdaptersByTabId.set(workerTabId, workerAdapter);
        if (typeof context?.ownerTabId === 'number') {
          workerOwnerByTabId.set(workerTabId, context.ownerTabId);
        }

        try {
          await waitForModelTabReady(workerAdapter);
          await sendTopFrameContentCmd(workerTabId, {
            channel: 'gcb:content-cmd',
            cmd: 'suppressLauncher',
            suppressed: true,
          }).catch(() => undefined);
        } catch (err) {
          workerAdaptersByTabId.delete(workerTabId);
          workerOwnerByTabId.delete(workerTabId);
          await chrome.tabs.remove(workerTabId).catch(() => undefined);
          throw err;
        }

        return {
          tabId: workerTabId,
          adapter: workerAdapter,
          destroy: async () => {
            workerAdaptersByTabId.delete(workerTabId);
            workerOwnerByTabId.delete(workerTabId);
            if (workerAdaptersByTabId.size === 0) {
              workerTabGroupId = undefined;
            }
            await chrome.tabs.remove(workerTabId).catch(() => undefined);
          },
        };
      },
      DEFAULT_WORKER_CONCURRENCY,
      () => {
        sessionManager.syncAllSubagentSnapshots();
      },
    );

    const guardedTabPayloads = new Map<number, string>();

    function syncNavigationGuardForTab(
      tabId: number,
      cp: TaskCheckpoint | null,
      force = false,
    ): void {
      if (workerAdaptersByTabId.has(tabId)) return;
      const nextGuard = buildNavigationGuardState(cp);
      if (!nextGuard.active) {
        if (guardedTabPayloads.has(tabId) || force) {
          guardedTabPayloads.delete(tabId);
          void sendTopFrameContentCmd(tabId, {
            channel: 'gcb:content-cmd',
            cmd: 'setNavigationGuard',
            guard: { active: false },
          }).catch(() => undefined);
        }
        return;
      }
      const serialized = JSON.stringify(nextGuard);
      if (!force && guardedTabPayloads.get(tabId) === serialized) {
        return;
      }
      guardedTabPayloads.set(tabId, serialized);
      void sendTopFrameContentCmd(tabId, {
        channel: 'gcb:content-cmd',
        cmd: 'setNavigationGuard',
        guard: nextGuard,
      }).catch(() => undefined);
    }

    let lastToolbarBadgeSig: string | null = null;

    function refreshToolbarBadge(): void {
      if (typeof chrome === 'undefined' || !chrome.action?.setBadgeText) return;
      const liveCps = sessionManager.listLiveCheckpoints();
      const seenSessionIds = new Set(liveCps.map((cp) => cp.sessionId));
      const liveDockTasks = dockDispatcher
        .listLiveDockTaskSummaries()
        .filter((task) => !seenSessionIds.has(task.sessionId));
      const { badge, title } = deriveToolbarBadgeState([...liveCps, ...liveDockTasks]);
      const sig = `${badge.text}|${badge.color}|${badge.textColor}|${title}`;
      if (sig === lastToolbarBadgeSig) return;
      lastToolbarBadgeSig = sig;
      chrome.action.setBadgeText({ text: badge.text }).catch(() => undefined);
      if (badge.text && chrome.action.setBadgeBackgroundColor) {
        chrome.action.setBadgeBackgroundColor({ color: badge.color }).catch(() => undefined);
      }
      if (badge.text && chrome.action.setBadgeTextColor) {
        chrome.action.setBadgeTextColor({ color: badge.textColor }).catch(() => undefined);
      }
      if (chrome.action.setTitle) {
        chrome.action.setTitle({ title }).catch(() => undefined);
      }
    }

    const getEffectiveTabWorkspace = buildSessionTabWorkspaceAccessor(() => sessionManager);
    const tabMentionHydrator = createTabOutboundMentionHydrator({
      hostClient,
      getWorkspaces: () => workspaces,
      getProjects: () => projects,
      getEffectiveTabWorkspace,
    });

    const sessionManager = new MultiTaskSessionManager<TabMessagingAdapter>({
      host: hostClient,
      store,
      mcpCatalog,
      sharedWorkerPool: workerPool,
      createAdapter: () => new TabMessagingAdapter(workerTabIdSet, tabMentionHydrator),
      createOrchestrator: ({ runtime, scopedPool, host, mcpCatalog: catalog, policies }) =>
        new SubagentOrchestrator(host, scopedPool, {
          onStateChanged: () => {
            runtime.syncSubagentSnapshot();
          },
          pushRootMailbox: (notification) => {
            runtime.pushMailboxNotification(notification);
          },
          approvalPolicy: policies.approvalPolicy ?? 'smart',
          aiTimeoutMs: policies.aiTimeoutMs,
          aiTimeoutMaxRetries: policies.aiTimeoutMaxRetries,
          mcpCatalog: catalog,
        }),
      onSlotStateChanged: (slot, cp) => {
        upsertCachedPersistedCheckpoint(cp);
        refreshToolbarBadge();
        syncNavigationGuardForTab(slot.tabId, cp);
      },
      onAnyStateChanged: () => {
        void broadcastDashboardState();
      },
    });

    const dockDispatcher = new DockDispatcher({
      host: hostClient,
      pool: workerPool,
      discoverModels: createDockModelDiscovery(
        workerPool,
        async (tabId) => {
          const response = await sendTopFrameContentCmd<{ ok: boolean; modelPicker?: ModelPickerSnapshot }>(
            tabId, { channel: 'gcb:content-cmd', cmd: 'getModelPicker', openMenu: true },
          );
          return response.ok ? response.modelPicker : undefined;
        },
        async () => {
          const data = await chrome.storage.local.get(WORKBENCH_UI_STATE_STORAGE_KEY);
          const ui = parsePersistedWorkbenchUiState(data[WORKBENCH_UI_STATE_STORAGE_KEY]);
          return ui.cachedModelOptionsByPlatform?.gemini ?? [];
        },
      ),
      checkpointStore: store,
      mcpCatalog,
      getPreferences: () => loadPreferences(),
      buildConversationUrl: (platform, conversationKey, route) =>
        buildBoundConversationUrl(platform, { conversationKey, route }),
      focusBrowserTab: async (tabId) => {
        await sendTopFrameContentCmd(tabId, {
          channel: 'gcb:content-cmd',
          cmd: 'suppressLauncher',
          suppressed: false,
        }).catch(() => undefined);
        await activateTabAndWindow(tabId);
      },
      onStateChanged: () => {
        recentSessionsDirty = true;
        refreshToolbarBadge();
        void broadcastDashboardState();
      },
    });

    const flowCoordinator = COMPILE_ENABLE_FLOW
      ? FlowBackgroundCoordinator.register({
          host: hostClient,
          onBatchStatusChanged: () => {
            void broadcastDashboardState();
          },
        })
      : null;

    const browserCoordinator = COMPILE_ENABLE_FLOW
      ? BrowserControlCoordinator.register({
          host: hostClient,
          isEnabled: async () => (await loadPreferences()).browserControlEnabled === true,
        })
      : null;
    void browserCoordinator;

    void loadPreferences().then((prefs) => {
      const effectivePoolConcurrency = Math.max(
        prefs.maxConcurrentWorkers ?? DEFAULT_WORKER_CONCURRENCY,
        prefs.dockEnabled !== false ? (prefs.dockMaxConcurrentSlots ?? 3) : 1,
      );
      workerPool.setMaxConcurrency(effectivePoolConcurrency);
      void sessionManager.applyDefaultPolicies(
        {
          approvalPolicy: prefs.approvalPolicy,
          aiTimeoutMs: prefs.aiTimeoutMs,
          aiTimeoutMaxRetries: prefs.aiTimeoutMaxRetries,
        },
        { applyApprovalToExisting: true },
      );
      if (prefs.dockEnabled !== false) {
        void refreshHostConnection();
      }
    });

    chrome.runtime.onStartup?.addListener(() => {
      void loadPreferences().then((prefs) => {
        if (prefs.dockEnabled !== false) {
          void refreshHostConnection();
        }
      });
    });

    let hostConnected = false;
    let hostError: string | null = null;
    let hostInfo: HostHelloInfo | null = null;
    let outputFilter: OutputFilterSnapshot | null = null;
    let workspaces: WorkspaceSummary[] = [];
    let dockAgentStatus: DockAgentConfigSnapshot | null = null;
    let projects: LocalProjectRecord[] = [];
    let projectsLoaded = false;
    /** Newly picked workspaceIds inside an open Create/Edit Project modal before Save/Cancel. */
    const pendingDraftWorkspaceIds = new Set<string>();
    let mcpHub: McpHubSnapshot = mcpCatalog.getSnapshot();
    let mcpImportCandidates: McpImportCandidate[] = [];

    configureProjectsHostSync(async (explicit) => {
      await hostClient.setProjects(explicit);
    });

    /**
     * Pulls user-defined (multi-folder) projects from the native host so every browser profile
     * connected to the same host shows identical projects. The host is authoritative once its
     * `projects.json` exists; before that, this browser's local projects are migrated up.
     */
    async function pullProjectsFromHost(): Promise<void> {
      if (!projectsLoaded) {
        projects = await loadStoredProjects();
        projectsLoaded = true;
      }
      try {
        const res = await hostClient.getProjects();
        const localExplicit = selectExplicitProjects(projects);
        if (!res.exists) {
          if (localExplicit.length > 0) {
            await hostClient.setProjects(localExplicit);
            noteHostProjectsSynced(localExplicit);
          }
          return;
        }
        const hostExplicit = selectExplicitProjects(normalizeStoredProjects(res.projects));
        noteHostProjectsSynced(hostExplicit);
        if (serializeExplicitProjects(hostExplicit) !== serializeExplicitProjects(localExplicit)) {
          const autos = projects.filter((p) => p.autoFromWorkspace);
          projects = await saveStoredProjects([...hostExplicit, ...autos], { skipHost: true });
        }
      } catch {
        // Older host without `projects.get`/`projects.set`: keep browser-local projects only.
      }
    }

    async function syncProjectsWithWorkspaces(
      opts: { pullFromHost?: boolean } = {},
    ): Promise<LocalProjectRecord[]> {
      if (!projectsLoaded) {
        projects = await loadStoredProjects();
        projectsLoaded = true;
      }
      if (opts.pullFromHost) {
        await pullProjectsFromHost();
      }
      const visibleWorkspaces = workspaces.filter(
        (w) => !pendingDraftWorkspaceIds.has(w.workspaceId),
      );
      const { projects: reconciled, changed } = reconcileProjectsWithWorkspaces(
        projects,
        visibleWorkspaces,
      );
      projects = reconciled;
      if (changed) {
        projects = await saveStoredProjects(projects);
      }
      return projects;
    }

    function resolveRuntimeProjectInfo(opts: {
      projectId?: string | null;
      workspaceId?: string | null;
    }): {
      projectId?: string;
      projectNameOverride?: string;
      projectFolders?: ProjectFolderRef[];
    } {
      const proj = findProjectForWorkspaceOrId(projects, opts);
      if (!proj) return {};
      const folders = resolveProjectFolders(proj, workspaces);
      return {
        projectId: proj.projectId,
        projectNameOverride: proj.name,
        ...(folders.length > 0 ? { projectFolders: folders } : {}),
      };
    }

    function clearDeletedProjectOnSlots(deletedProjectId: string, replacementProjectId: string | null): void {
      for (const s of sessionManager.getAllSlots()) {
        if (s.selectedProjectId === deletedProjectId) {
          s.selectedProjectId = replacementProjectId;
        }
      }
    }

    const uiPorts = new Set<chrome.runtime.Port>();
    const portHostTabs = new Map<chrome.runtime.Port, ModelTabRef>();
    const portStandaloneTabIds = new Map<chrome.runtime.Port, number>();
    const standaloneTabFocus = new Map<number, number>();
    let sidePanelFocusTabId: number | null = null;
    let uiDisconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const deferredSyncTimers = new Map<number, ReturnType<typeof setTimeout>>();
    const externalCheckWithoutHostTabs = new Map<
      number,
      { platform: WebModelPlatform; conversationKey: string }
    >();
    let cachedPersistedCheckpoints: TaskCheckpoint[] = [];
    let cachedPersistedLoaded = false;
    let recentSessionsDirty = true;
    let lastRecentCacheSig = '';
    const cachedSidebarByTab = new Map<number, NativeSidebarConversation[]>();
    const cachedSidebarFetchedAtByTab = new Map<number, number>();
    const SIDEBAR_BROADCAST_CACHE_TTL_MS = 2500;
    const recentTabSnapshotCache = new Map<
      number,
      { snapshot: ConversationSnapshot; capturedAtMs: number }
    >();
    const FRESH_SNAPSHOT_CACHE_TTL_MS = 1500;
    const lastSyncedTranscriptSigByTab = new Map<number, string>();

    function upsertCachedPersistedCheckpoint(cp: TaskCheckpoint | null | undefined): void {
      if (!cachedPersistedLoaded || !cp || isExternalNonWorkbenchCheckpoint(cp)) {
        return;
      }
      const merged = cp.mergedSessionIds?.length ? new Set(cp.mergedSessionIds) : null;
      const next: TaskCheckpoint[] = [];
      let replaced = false;
      for (let i = 0; i < cachedPersistedCheckpoints.length; i += 1) {
        const item = cachedPersistedCheckpoints[i]!;
        if (merged?.has(item.sessionId)) continue;
        if (item.sessionId === cp.sessionId) {
          next.push(cp);
          replaced = true;
        } else {
          next.push(item);
        }
      }
      if (!replaced) {
        next.push(cp);
      }
      cachedPersistedCheckpoints = next;
    }

    function buildStructuralSessionsSignature(): string {
      const slots = sessionManager.getAllSlots();
      if (slots.length === 0) {
        const fb = sessionManager.getFallbackLatestCheckpoint();
        return fb
          ? `fb:${fb.sessionId}|${fb.binding.conversationKey}|${fb.mergedSessionIds?.length ?? 0}`
          : 'none';
      }
      const parts: string[] = [];
      for (const slot of slots) {
        const cp = slot.runtime.getCheckpoint();
        if (!cp) {
          parts.push(`${slot.tabId}:empty`);
          continue;
        }
        parts.push(
          `${slot.tabId}:${cp.sessionId}|${cp.binding.conversationKey}|${cp.mergedSessionIds?.length ?? 0}`,
        );
      }
      parts.sort();
      return parts.join(';');
    }
    const backfilledTitleCache = new Map<string, string>();
    const domHealthByTabId = new Map<number, DomHealthReport>();
    let selectorOverrides: SelectorOverridesSnapshot | null = null;
    const usageService = new GeminiUsageService({ activateTabAndWindow });

    async function pushSelectorOverridesToOpenTabs(
      snapshot: SelectorOverridesSnapshot | null,
    ): Promise<void> {
      const overridesMap: PlatformSelectorOverridesMap =
        snapshot && snapshot.valid && snapshot.overrides ? snapshot.overrides : {};
      try {
        if (typeof chrome !== 'undefined' && chrome.storage?.local?.set) {
          await chrome.storage.local.set({ [SELECTOR_OVERRIDES_STORAGE_KEY]: overridesMap });
        }
      } catch {
        // Ignore storage write error
      }
      if (typeof chrome === 'undefined' || !chrome.tabs?.query) return;
      const allTabs = await chrome.tabs.query({}).catch(() => []);
      await Promise.all(
        allTabs.map(async (t) => {
          if (typeof t.id !== 'number' || !t.url || !detectPlatformFromUrl(t.url)) return;
          const resp = await sendTopFrameContentCmd<{
            ok: boolean;
            domHealth?: DomHealthReport;
          }>(t.id, {
            channel: 'gcb:content-cmd',
            cmd: 'applySelectorOverrides',
            overrides: overridesMap,
          }).catch(() => null);
          if (resp?.ok && resp.domHealth) {
            domHealthByTabId.set(t.id, resp.domHealth);
          }
        }),
      );
    }

    async function reloadSelectorOverridesFromHost(): Promise<void> {
      const snap = await hostClient.getSelectorOverrides().catch(() => null);
      if (snap) {
        selectorOverrides = snap;
        await pushSelectorOverridesToOpenTabs(snap);
        await broadcastDashboardState();
      }
    }

    function probeReady(tabId: number, platform: WebModelPlatform, timeoutMs = 15_000): Promise<void> {
      const probe = new TabMessagingAdapter();
      probe.setPreferredPlatform(platform);
      probe.setTargetTab(tabId, platform);
      return waitForModelTabReady(probe, timeoutMs);
    }

    async function readTabWorkbenchMode(tabId: number): Promise<InPageWorkbenchMode | null> {
      const resp = await sendTopFrameContentCmd<{
        ok: boolean;
        mode?: InPageWorkbenchMode;
      }>(tabId, { channel: 'gcb:content-cmd', cmd: 'getWorkbenchMode' }).catch(() => null);
      return resp?.ok && resp.mode ? resp.mode : null;
    }

    async function ensureInPageWorkbenchOpen(
      tabId: number,
      platform: WebModelPlatform,
      preferredMode?: InPageWorkbenchMode | null,
      waitTimeoutMs = 8_000,
      opts?: {
        conversationKey?: string | null;
        respectSavedState?: boolean;
      },
    ): Promise<void> {
      await probeReady(tabId, platform, waitTimeoutMs).catch(() => undefined);
      const currentMode = await readTabWorkbenchMode(tabId);
      if (opts?.respectSavedState) {
        const prefs = await loadPreferences();
        const scope = normalizeWorkbenchModeScope(prefs.workbenchModeScope);
        const layoutStore = (await chrome.storage?.local
          ?.get(INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY)
          .catch(() => ({}))) as Record<string, unknown> | undefined;
        const rawLayout = layoutStore?.[INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY] as
          | { mode?: InPageWorkbenchMode; lastOpenMode?: 'full' | 'split' }
          | undefined;
        const globalMode =
          rawLayout?.mode === 'full' || rawLayout?.mode === 'split' || rawLayout?.mode === 'hidden'
            ? rawLayout.mode
            : null;
        const globalLastOpenMode =
          rawLayout?.lastOpenMode === 'full' || rawLayout?.lastOpenMode === 'split'
            ? rawLayout.lastOpenMode
            : null;
        const resolved = await resolveConversationWorkbenchMode({
          scope,
          platform,
          conversationKey: opts.conversationKey,
          globalMode,
          globalLastOpenMode,
        });
        if (resolved.mode === 'hidden') {
          if (currentMode && currentMode !== 'hidden') {
            await sendTopFrameContentCmd(tabId, {
              channel: 'gcb:content-cmd',
              cmd: 'setWorkbenchMode',
              mode: 'hidden',
              persist: false,
            }).catch(() => undefined);
          }
          return;
        }
        if (resolved.mode === 'full' || resolved.mode === 'split') {
          if (currentMode === resolved.mode) {
            return;
          }
          await sendTopFrameContentCmd(tabId, {
            channel: 'gcb:content-cmd',
            cmd: 'setWorkbenchMode',
            mode: resolved.mode,
            persist: false,
          }).catch(() => undefined);
          return;
        }
        if (currentMode === 'full' || currentMode === 'split') {
          return;
        }
        const fallbackMode: InPageWorkbenchMode | 'open' =
          preferredMode === 'full' || preferredMode === 'split' ? preferredMode : 'open';
        await sendTopFrameContentCmd(tabId, {
          channel: 'gcb:content-cmd',
          cmd: 'setWorkbenchMode',
          mode: fallbackMode,
          persist: false,
        }).catch(() => undefined);
        return;
      }

      if (currentMode === 'full' || currentMode === 'split') {
        return;
      }
      const nextMode: InPageWorkbenchMode | 'open' =
        preferredMode === 'full' || preferredMode === 'split' ? preferredMode : 'open';
      await sendTopFrameContentCmd(tabId, {
        channel: 'gcb:content-cmd',
        cmd: 'setWorkbenchMode',
        mode: nextMode,
      }).catch(() => undefined);
    }

    async function resolveModelTabById(tabId: number): Promise<ModelTabRef | null> {
      if (workerAdaptersByTabId.has(tabId)) return null;
      const tabInfo = await chrome.tabs.get(tabId).catch(() => null);
      if (!tabInfo || typeof tabInfo.id !== 'number') return null;
      const platform = detectPlatformFromUrl(tabInfo.url);
      if (!platform) return null;
      return { tabId: tabInfo.id, platform };
    }

    async function resolveActiveModelTabAnyPlatform(): Promise<ModelTabRef | null> {
      const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
      for (const t of activeTabs) {
        if (typeof t.id !== 'number' || workerAdaptersByTabId.has(t.id)) {
          continue;
        }
        const p = detectPlatformFromUrl(t.url);
        if (p) return { tabId: t.id, platform: p };
      }
      return null;
    }

    async function findExistingPlatformTab(
      targetPlatform: WebModelPlatform,
      opts?: { preferIdle?: boolean; preferBlankNewChat?: boolean; excludeTabId?: number },
    ): Promise<ModelTabRef | null> {
      const isEligible = (tab: chrome.tabs.Tab): tab is chrome.tabs.Tab & { id: number } =>
        typeof tab.id === 'number' &&
        (opts?.excludeTabId === undefined || tab.id !== opts.excludeTabId) &&
        !workerAdaptersByTabId.has(tab.id) &&
        (!opts?.preferIdle || !sessionManager.isTabRunning(tab.id)) &&
        (!opts?.preferBlankNewChat ||
          (deriveTabConversationKey(targetPlatform, tab) === 'conv:new' &&
            !sessionManager.hasBoundCheckpoint(tab.id)));

      const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
      const activeMatch = activeTabs.find(
        (t) => isEligible(t) && isSupportedModelPageUrl(targetPlatform, t.url),
      );
      if (activeMatch && typeof activeMatch.id === 'number') {
        return { tabId: activeMatch.id, platform: targetPlatform };
      }

      const allMatching = await chrome.tabs
        .query({ url: getPlatformUrlPattern(targetPlatform) })
        .catch(() => []);
      const fallback = allMatching.find(
        (t) => isEligible(t) && isSupportedModelPageUrl(targetPlatform, t.url),
      );
      if (fallback && typeof fallback.id === 'number') {
        return { tabId: fallback.id, platform: targetPlatform };
      }
      return null;
    }

    async function findOrCreatePlatformTab(
      targetPlatform: WebModelPlatform,
      activateTab = false,
      opts?: {
        preferIdle?: boolean;
        preferBlankNewChat?: boolean;
        url?: string;
        excludeTabId?: number;
      },
    ): Promise<{ tabId: number; created: boolean }> {
      if (!opts?.url) {
        const existing = await findExistingPlatformTab(targetPlatform, {
          preferIdle: opts?.preferIdle,
          preferBlankNewChat: opts?.preferBlankNewChat,
          excludeTabId: opts?.excludeTabId,
        });
        if (existing) {
          if (activateTab) {
            await activateTabAndWindow(existing.tabId);
          }
          return { tabId: existing.tabId, created: false };
        }
      }

      const created = await createUngroupedTab({
        url: opts?.url ?? getPlatformNewChatUrl(targetPlatform),
        active: activateTab,
      });
      if (typeof created.id !== 'number') {
        throw new Error(`无法打开 ${getPlatformDisplayName(targetPlatform)} 标签页`);
      }
      return { tabId: created.id, created: true };
    }

    function recordClientFocus(
      sender: chrome.runtime.MessageSender | undefined,
      modelTabId: number | null,
    ): void {
      if (resolveEmbeddedHostModelTab(sender)) return;
      const uiTabId = sender?.tab?.id;
      if (typeof uiTabId === 'number') {
        if (modelTabId === null) standaloneTabFocus.delete(uiTabId);
        else standaloneTabFocus.set(uiTabId, modelTabId);
      } else {
        sidePanelFocusTabId = modelTabId;
      }
    }

    async function resolveSenderTargetTab(
      sender: chrome.runtime.MessageSender | undefined,
      explicitTabId?: number,
      opts?: { fallbackAnyTab?: boolean; platformOverride?: WebModelPlatform },
    ): Promise<ModelTabRef | null> {
      const embedded = resolveEmbeddedHostModelTab(sender);
      if (embedded && !workerAdaptersByTabId.has(embedded.tabId)) {
        return embedded;
      }

      if (typeof explicitTabId === 'number') {
        const explicit = await resolveModelTabById(explicitTabId);
        if (explicit) return explicit;
      }

      const uiTabId = sender?.tab?.id;
      if (typeof uiTabId === 'number') {
        const focusedId = standaloneTabFocus.get(uiTabId);
        if (typeof focusedId === 'number') {
          const resolved = await resolveModelTabById(focusedId);
          if (resolved) return resolved;
          standaloneTabFocus.delete(uiTabId);
        }
      } else if (sidePanelFocusTabId !== null) {
        const resolved = await resolveModelTabById(sidePanelFocusTabId);
        if (resolved) return resolved;
        sidePanelFocusTabId = null;
      }

      if (opts?.fallbackAnyTab === false) {
        return null;
      }

      const activeAny = await resolveActiveModelTabAnyPlatform();
      if (activeAny && (!opts?.platformOverride || activeAny.platform === opts.platformOverride)) {
        return activeAny;
      }

      const recentSlot = sessionManager.getMostRecentSlot({ preferActive: true });
      if (recentSlot) {
        const resolved = await resolveModelTabById(recentSlot.tabId);
        if (resolved && (!opts?.platformOverride || resolved.platform === opts.platformOverride)) {
          return resolved;
        }
      }

      const prefs = await loadPreferences();
      const targetPlatform = normalizePlatformId(
        opts?.platformOverride ?? prefs.preferredPlatform ?? DEFAULT_WEB_MODEL_PLATFORM,
      );
      const byPref = await findExistingPlatformTab(targetPlatform);
      if (byPref) return byPref;

      if (!opts?.platformOverride) {
        for (const desc of listPlatformDescriptors()) {
          if (desc.id === targetPlatform) continue;
          const fallbackTab = await findExistingPlatformTab(desc.id);
          if (fallbackTab) return fallbackTab;
        }
      }
      return null;
    }

    /**
     * Resolves the authoritative slot for control actions (`pause`, `stop`, `decideApproval`,
     * `confirmSend`, steering, queue edits, subagents, jobs). If the requesting tab has no own
     * checkpoint but is viewing the exact same `conversationKey` actively owned by a sibling tab,
     * routes safely to that owning slot so mirrored tabs stay coherent.
     */
    async function resolveControlSlot(
      sender: chrome.runtime.MessageSender | undefined,
      explicitTabId?: number,
    ): Promise<{ slot: TabSessionSlot<TabMessagingAdapter>; target: ModelTabRef } | null> {
      const target = await resolveSenderTargetTab(sender, explicitTabId);
      if (!target) {
        const recent = sessionManager.getMostRecentSlot({ preferActive: true });
        if (!recent) return null;
        return { slot: recent, target: { tabId: recent.tabId, platform: recent.platform } };
      }

      const ownSlot = sessionManager.getOrCreateSlot(target.tabId, target.platform);
      if (ownSlot.runtime.getCheckpoint()) {
        return { slot: ownSlot, target };
      }

      const snapResp = await sendTopFrameContentCmd<{
        ok: boolean;
        snapshot?: ConversationSnapshot;
      }>(target.tabId, { channel: 'gcb:content-cmd', cmd: 'snapshot' }).catch(() => null);
      const convKey = snapResp?.ok ? snapResp.snapshot?.conversationKey : undefined;
      if (convKey && convKey !== 'conv:new') {
        const activeOwner = sessionManager.findConflictingActiveSlot(
          target.platform,
          convKey,
          target.tabId,
        );
        if (activeOwner) {
          return {
            slot: activeOwner,
            target: { tabId: activeOwner.tabId, platform: activeOwner.platform },
          };
        }
      }

      return { slot: ownSlot, target };
    }

    function isTrackedModelTab(tabId: number): boolean {
      if (workerAdaptersByTabId.has(tabId)) return false;
      if (sessionManager.hasSlot(tabId)) return true;
      if (sidePanelFocusTabId === tabId) return true;
      for (const h of portHostTabs.values()) {
        if (h.tabId === tabId) return true;
      }
      for (const focusedId of standaloneTabFocus.values()) {
        if (focusedId === tabId) return true;
      }
      return false;
    }

    function backfillMatchedNativeTitles(
      nativeList: readonly NativeSidebarConversation[] | undefined,
      recent: readonly SessionThreadSummary[] | undefined,
      activeCp: TaskCheckpoint | null,
      activeTab: BridgeDashboardState['activeTabGemini'],
    ): void {
      const titleByKey = new Map<string, string>();
      for (const nc of nativeList ?? []) {
        const cleaned = nc.title?.replace(/\s+/g, ' ').trim();
        if (cleaned && nc.conversationKey && nc.conversationKey !== 'conv:new') {
          titleByKey.set(`${nc.platform}::${nc.conversationKey}`, cleaned);
        }
      }
      const activeTitle = activeTab?.conversationTitle?.replace(/\s+/g, ' ').trim();
      if (
        activeTab &&
        activeTitle &&
        activeTab.conversationKey &&
        activeTab.conversationKey !== 'conv:new'
      ) {
        const ck = `${activeTab.platform ?? 'gemini'}::${activeTab.conversationKey}`;
        if (!titleByKey.has(ck)) {
          titleByKey.set(ck, activeTitle);
        }
      }
      if (titleByKey.size === 0) return;

      const candidates: Array<{
        platform: WebModelPlatform;
        conversationKey: string;
        sessionId: string;
      }> = [];
      for (const s of recent ?? []) {
        if (s.conversationKey && s.conversationKey !== 'conv:new') {
          candidates.push({
            platform: s.platform,
            conversationKey: s.conversationKey,
            sessionId: s.sessionId,
          });
        }
      }
      if (activeCp && activeCp.binding.conversationKey !== 'conv:new') {
        candidates.push({
          platform: activeCp.platform ?? 'gemini',
          conversationKey: activeCp.binding.conversationKey,
          sessionId: activeCp.sessionId,
        });
      }

      const seen = new Set<string>();
      for (const c of candidates) {
        const ck = `${c.platform}::${c.conversationKey}`;
        if (seen.has(ck)) continue;
        seen.add(ck);
        const nativeTitle = titleByKey.get(ck);
        if (!nativeTitle) continue;
        if (backfilledTitleCache.get(ck) === nativeTitle) continue;
        backfilledTitleCache.set(ck, nativeTitle);
        void store
          .loadCheckpoint(c.sessionId)
          .then(async (saved) => {
            if (saved && !saved.title?.trim()) {
              await store.updateCheckpointTitle(saved.sessionId, nativeTitle);
              recentSessionsDirty = true;
            }
          })
          .catch(() => undefined);
      }
    }

    async function ensureAccountHydrated(
      tabId: number,
      opts?: { waitForEmail?: boolean; force?: boolean },
    ): Promise<AccountIdentity | null> {
      const acct = await resolveTabAccount(tabId, { waitForEmail: opts?.waitForEmail }).catch(
        () => null,
      );
      if (!acct) return null;
      await store
        .hydrateAccount(
          { accountKey: acct.accountKey, label: acct.label, source: acct.source },
          { force: opts?.force },
        )
        .catch(() => undefined);
      return acct;
    }

    async function getRecentSessionsCached(
      accountKey?: string | null,
    ): Promise<SessionThreadSummary[]> {
      const sig = buildStructuralSessionsSignature();
      if (recentSessionsDirty || !cachedPersistedLoaded || sig !== lastRecentCacheSig) {
        try {
          cachedPersistedCheckpoints = await store.listCheckpoints();
          cachedPersistedLoaded = true;
          recentSessionsDirty = false;
          lastRecentCacheSig = sig;
        } catch {
          // Keep last good persisted list on transient IDB error
        }
      }
      const scoped = accountKey
        ? cachedPersistedCheckpoints.filter((cp) => !cp.accountKey || cp.accountKey === accountKey)
        : cachedPersistedCheckpoints;
      return sessionManager.mergeLiveSlotsIntoRecentSessions(scoped, 50, accountKey);
    }

    async function hasPersistedWorkbenchConversation(
      platform: WebModelPlatform,
      conversationKey: string,
      accountKey?: string | null,
    ): Promise<boolean> {
      if (!conversationKey || conversationKey === 'conv:new') {
        return false;
      }
      const list = await store
        .loadCheckpointsForConversation(platform, conversationKey)
        .catch(() => []);
      return list.some(
        (item) =>
          !isExternalNonWorkbenchCheckpoint(item) &&
          (!accountKey || !item.accountKey || item.accountKey === accountKey),
      );
    }

    /**
     * Detects a conversation produced by the platform's native "branch / fork conversation" action
     * (e.g. Gemini 「分支」): the page is not yet a known Workbench conversation, but its rendered turns
     * carry GCB/1 identities of a known Workbench session. Adopts a forked checkpoint that inherits
     * the source history and round numbering so the Workbench never restarts the branch at round 1.
     */
    const branchAdoptInFlight = new Map<number, Promise<TaskCheckpoint | null>>();

    function tryAdoptBranchedConversation(
      target: ModelTabRef,
      opts: {
        snapshot?: ConversationSnapshot | null;
        accountKey?: string | null;
        ignoreSuppression?: boolean;
        stopLiveWork?: boolean;
      } = {},
    ): Promise<TaskCheckpoint | null> {
      const pending = branchAdoptInFlight.get(target.tabId);
      if (pending) {
        // An explicit send must not be swallowed by a concurrent passive attempt that refused
        // because the source task still had live work: re-run with `stopLiveWork` afterwards.
        return opts.stopLiveWork
          ? pending.then((res) => res ?? tryAdoptBranchedConversation(target, opts))
          : pending;
      }
      const run = adoptBranchedConversationOnce(target, opts).finally(() => {
        if (branchAdoptInFlight.get(target.tabId) === run) {
          branchAdoptInFlight.delete(target.tabId);
        }
      });
      branchAdoptInFlight.set(target.tabId, run);
      return run;
    }

    async function adoptBranchedConversationOnce(
      target: ModelTabRef,
      opts: {
        snapshot?: ConversationSnapshot | null;
        accountKey?: string | null;
        ignoreSuppression?: boolean;
        stopLiveWork?: boolean;
      } = {},
    ): Promise<TaskCheckpoint | null> {
      if (workerAdaptersByTabId.has(target.tabId)) return null;
      const slot = sessionManager.getOrCreateSlot(target.tabId, target.platform);
      const cur = slot.runtime.getCheckpoint();
      if (cur && (isActiveAgentState(cur.state) || cur.state === 'STOPPING')) return null;

      let snap = opts.snapshot ?? null;
      if (!snap) {
        const snapResp = await sendTopFrameContentCmd<{
          ok: boolean;
          snapshot?: ConversationSnapshot;
        }>(target.tabId, { channel: 'gcb:content-cmd', cmd: 'snapshot' }).catch(() => null);
        snap = snapResp?.ok ? (snapResp.snapshot ?? null) : null;
      }
      if (!snap) return null;
      const pageStarted =
        snap.conversationKey !== 'conv:new' || snap.userTurnCount > 0 || snap.assistantTurnCount > 0;
      if (!pageStarted) return null;
      if (
        !opts.ignoreSuppression &&
        slot.suppressedAutoSyncKey === `${target.platform}::${snap.conversationKey}`
      ) {
        return null;
      }
      if (
        cur &&
        !isExternalNonWorkbenchCheckpoint(cur) &&
        isCheckpointMatchingTabConversation(cur, {
          tabId: target.tabId,
          platform: target.platform,
          conversationKey: snap.conversationKey,
          documentId: snap.documentId,
        })
      ) {
        return null;
      }
      // The branch point is the latest rendered turn: its GCB envelope (assistant block) or round
      // footer (user wrapper) carries the source session identity and round. Cheap check first.
      const refs = extractGcbSessionRefs([
        ...(snap.gcbCodeBlocks ?? []),
        snap.streamingGcbRaw,
        snap.lastUserText,
      ]);
      if (refs.length === 0) return null;
      if (
        snap.conversationKey !== 'conv:new' &&
        (await hasPersistedWorkbenchConversation(target.platform, snap.conversationKey))
      ) {
        return null;
      }

      for (const ref of refs) {
        const seed = await store.loadCheckpoint(ref.session).catch(() => null);
        if (!seed || isExternalNonWorkbenchCheckpoint(seed)) continue;
        if ((seed.platform ?? 'gemini') !== target.platform) continue;
        if (opts.accountKey && seed.accountKey && seed.accountKey !== opts.accountKey) continue;
        const srcKey = seed.binding.conversationKey;
        if (!srcKey || srcKey === 'conv:new' || srcKey === snap.conversationKey) continue;
        const chain = await store
          .loadCheckpointsForConversation(target.platform, srcKey)
          .catch(() => [] as TaskCheckpoint[]);
        const liveSrc = sessionManager.findSlotByConversation(target.platform, srcKey)?.runtime.getCheckpoint();
        const pool = chain.filter((c) => !isExternalNonWorkbenchCheckpoint(c) && c.sessionId !== liveSrc?.sessionId);
        if (liveSrc && !isExternalNonWorkbenchCheckpoint(liveSrc)) pool.push(liveSrc);
        if (pool.length === 0) pool.push(seed);
        const source = mergeConversationCheckpoints(pool)?.checkpoint ?? seed;
        const fork = forkCheckpointForBranchedConversation(source, {
          refs,
          platform: target.platform,
          tabId: target.tabId,
          conversationKey: snap.conversationKey,
          documentId: snap.documentId,
          route: snap.route,
          ...(opts.accountKey ? { accountKey: opts.accountKey } : {}),
          assistantTurnCount: snap.assistantTurnCount,
          assistantMessageKey: snap.assistantMessageKey,
        });
        const adopted = await slot.runtime.adoptForkedCheckpoint(fork, {
          stopLiveWork: Boolean(opts.stopLiveWork),
        });
        if (!adopted) {
          if (opts.stopLiveWork) {
            throw new Error('原会话尚有运行或未确认的任务，请先停止并核对后再继续分支会话');
          }
          return null;
        }
        slot.suppressedAutoSyncKey = null;
        if (
          fork.binding.workspaceId &&
          workspaces.some((w) => w.workspaceId === fork.binding.workspaceId)
        ) {
          slot.selectedWorkspaceId = fork.binding.workspaceId;
          if (fork.projectId) slot.selectedProjectId = fork.projectId;
        }
        recentSessionsDirty = true;
        return slot.runtime.getCheckpoint();
      }
      return null;
    }

    async function syncTabConversationHistory(
      target: ModelTabRef | null | undefined,
      opts: {
        retryIfEmpty?: boolean;
        ignoreSuppression?: boolean;
        prefetchedSnapshot?: ConversationSnapshot | null;
        waitForEmail?: boolean;
      } = {},
    ): Promise<TaskCheckpoint | null> {
      await recoveryReady;
      const resolved = target ?? (await resolveActiveModelTabAnyPlatform());
      if (!resolved || workerAdaptersByTabId.has(resolved.tabId)) {
        return null;
      }

      const slot = sessionManager.getOrCreateSlot(resolved.tabId, resolved.platform);
      const curCp = slot.runtime.getCheckpoint();
      if (curCp && isActiveAgentState(curCp.state)) {
        return curCp;
      }

      const run = async (): Promise<TaskCheckpoint | null> => {
        const latestCur = slot.runtime.getCheckpoint();
        if (latestCur && isActiveAgentState(latestCur.state)) {
          return latestCur;
        }
        let snap: ConversationSnapshot | null = opts.prefetchedSnapshot ?? null;
        if (!snap) {
          const snapResp = await sendTopFrameContentCmd<{
            ok: boolean;
            snapshot?: ConversationSnapshot;
          }>(resolved.tabId, { channel: 'gcb:content-cmd', cmd: 'snapshot' }).catch(() => null);
          if (!snapResp?.ok || !snapResp.snapshot) {
            return slot.runtime.getCheckpoint();
          }
          snap = snapResp.snapshot;
        }
        recentTabSnapshotCache.set(resolved.tabId, { snapshot: snap, capturedAtMs: Date.now() });
        const compositeKey = `${resolved.platform}::${snap.conversationKey}`;
        if (!opts.ignoreSuppression && slot.suppressedAutoSyncKey) {
          if (slot.suppressedAutoSyncKey === compositeKey) {
            return slot.runtime.getCheckpoint();
          }
          slot.suppressedAutoSyncKey = null;
        }

        // Prevent a duplicate idle tab viewing another tab's actively running conversation
        // from overwriting the running tab's authoritative checkpoint in the shared DB!
        if (
          snap.conversationKey !== 'conv:new' &&
          sessionManager.findConflictingActiveSlot(
            resolved.platform,
            snap.conversationKey,
            resolved.tabId,
          )
        ) {
          return slot.runtime.getCheckpoint();
        }

        // Hydrate this Google account's durable Host DB BEFORE checking known Workbench sessions
        // so a wiped IndexedDB is restored with full messages, modifiedFiles, and activity logs.
        const tabAccount = await ensureAccountHydrated(resolved.tabId, {
          waitForEmail: opts.waitForEmail ?? true,
        });

        const curMatchesThisWorkbenchConv = Boolean(
          latestCur &&
            !isExternalNonWorkbenchCheckpoint(latestCur) &&
            (latestCur.platform ?? 'gemini') === resolved.platform &&
            latestCur.binding.conversationKey === snap.conversationKey,
        );
        const isKnownWorkbenchConv =
          snap.conversationKey !== 'conv:new' &&
          (curMatchesThisWorkbenchConv ||
            (await hasPersistedWorkbenchConversation(
              resolved.platform,
              snap.conversationKey,
              tabAccount?.accountKey,
            )));

        // Native "branch conversation" of a Workbench thread: inherit the source history and rounds.
        if (!isKnownWorkbenchConv) {
          const forked = await tryAdoptBranchedConversation(resolved, {
            snapshot: snap,
            accountKey: tabAccount?.accountKey ?? null,
            ignoreSuppression: opts.ignoreSuppression,
          }).catch(() => null);
          if (forked) {
            return forked;
          }
        }

        // External (non-Workbench) conversation: never read/import its DOM transcript or save a checkpoint.
        // Only detach an idle previous Workbench checkpoint if this tab navigated away to an external chat.
        if (snap.conversationKey !== 'conv:new' && !isKnownWorkbenchConv) {
          if (latestCur) {
            await slot.runtime.syncConversationHistory({
              platform: resolved.platform,
              conversationKey: snap.conversationKey,
              tabId: resolved.tabId,
              documentId: snap.documentId,
              route: snap.route,
              workspaceId: '',
              ...(tabAccount ? { accountKey: tabAccount.accountKey } : {}),
              transcript: null,
            });
          }
          return slot.runtime.getCheckpoint();
        }

        let transcript: ConversationTranscript | null = null;
        let skippedTranscriptRead = false;
        if (snap.conversationKey !== 'conv:new' && isKnownWorkbenchConv) {
          const transcriptStateSig = `${resolved.platform}|${snap.conversationKey}|${snap.userTurnCount}|${snap.assistantTurnCount}|${snap.userMessageKey ?? ''}|${snap.assistantMessageKey ?? ''}`;
          let existingRichCp: TaskCheckpoint | null =
            curMatchesThisWorkbenchConv && latestCur ? latestCur : null;
          if (!existingRichCp) {
            const persistedForConv = await store
              .loadCheckpointsForConversation(resolved.platform, snap.conversationKey)
              .catch(() => [] as TaskCheckpoint[]);
            const validPersisted = persistedForConv.filter(
              (item) =>
                !isExternalNonWorkbenchCheckpoint(item) &&
                (!tabAccount?.accountKey ||
                  !item.accountKey ||
                  item.accountKey === tabAccount.accountKey),
            );
            if (validPersisted.length > 0) {
              existingRichCp = validPersisted[validPersisted.length - 1]!;
            }
          }
          const hasRichMessages = Boolean(
            existingRichCp &&
              !existingRichCp.domSynthesized &&
              (existingRichCp.messages?.length ?? 0) > 0,
          );
          const alreadyAtLatestTurn = Boolean(
            hasRichMessages &&
              existingRichCp &&
              snap.assistantTurnCount > 0 &&
              snap.assistantMessageKey &&
              snap.userTurnCount <= snap.assistantTurnCount &&
              ((existingRichCp.waitBaselineKey === snap.assistantMessageKey &&
                existingRichCp.waitBaselineCount === snap.assistantTurnCount) ||
                Boolean(
                  existingRichCp.lastProcessedTurnSignature?.startsWith(
                    `${snap.conversationKey}|${snap.assistantTurnCount}|${snap.assistantMessageKey}|`,
                  ),
                )),
          );
          if (
            lastSyncedTranscriptSigByTab.get(resolved.tabId) === transcriptStateSig ||
            alreadyAtLatestTurn
          ) {
            skippedTranscriptRead = true;
            lastSyncedTranscriptSigByTab.set(resolved.tabId, transcriptStateSig);
          } else {
            const maxTurns =
              hasRichMessages && (existingRichCp?.messages?.length ?? 0) >= 12 ? 40 : undefined;
            const trResp = await sendTopFrameContentCmd<{
              ok: boolean;
              transcript?: ConversationTranscript;
            }>(resolved.tabId, {
              channel: 'gcb:content-cmd',
              cmd: 'readTranscript',
              ...(maxTurns !== undefined ? { maxTurns } : {}),
            }).catch(() => null);
            if (trResp?.ok && trResp.transcript) {
              transcript = trResp.transcript;
              if (trResp.transcript.turns.length > 0) {
                lastSyncedTranscriptSigByTab.set(resolved.tabId, transcriptStateSig);
              }
            }
          }
        }

        const prefs = await loadPreferences();
        const wsId =
          sessionManager.getEffectiveWorkspaceId(
            resolved.tabId,
            prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null,
          ) ?? '';
        const wsName =
          workspaces.find((w) => w.workspaceId === wsId)?.name ??
          workspaces[0]?.name ??
          '当前项目';

        const synced = await slot.runtime.syncConversationHistory({
          platform: resolved.platform,
          conversationKey: snap.conversationKey,
          tabId: resolved.tabId,
          documentId: snap.documentId,
          route: snap.route,
          conversationTitle: snap.conversationTitle ?? null,
          workspaceId: wsId,
          ...(tabAccount ? { accountKey: tabAccount.accountKey } : {}),
          projectName: wsName,
          os: hostInfo?.os ?? 'windows',
          mode: prefs.mode,
          autoSend: prefs.autoSend,
          agentAllowedCommands: prefs.agentAllowedCommands,
          transcript,
        });

        if (
          synced?.binding.workspaceId &&
          workspaces.some((w) => w.workspaceId === synced.binding.workspaceId)
        ) {
          slot.selectedWorkspaceId = synced.binding.workspaceId;
        }

        // First inspect left Gemini/AI Studio live state: if the Workbench is not running local commands
        // and is currently stopped (`PAUSED`) while the bound left conversation is still generating,
        // synchronize session state and resume live listening before any further UI/recovery handling.
        if (
          synced &&
          synced.state === 'PAUSED' &&
          (snap.generating || snap.cloudToolBusy || Boolean(snap.nativeConfirmationPending))
        ) {
          const reconciled = await slot.runtime
            .reconcileWithLivePageSnapshot(snap, {
              platform: resolved.platform,
              tabId: resolved.tabId,
              source: 'history_sync',
            })
            .catch(() => false);
          if (reconciled) {
            recentSessionsDirty = true;
            return slot.runtime.getCheckpoint();
          }
        }

        if (
          opts.retryIfEmpty &&
          isKnownWorkbenchConv &&
          !skippedTranscriptRead &&
          (!transcript || transcript.turns.length === 0)
        ) {
          const prevTimer = deferredSyncTimers.get(resolved.tabId);
          if (prevTimer) clearTimeout(prevTimer);
          const timer = setTimeout(() => {
            deferredSyncTimers.delete(resolved.tabId);
            void syncTabConversationHistory(resolved, {
              retryIfEmpty: false,
              ignoreSuppression: opts.ignoreSuppression,
            }).then(() => broadcastDashboardState());
          }, 1100);
          deferredSyncTimers.set(resolved.tabId, timer);
        }

        return synced;
      };

      const chained = (slot.syncInFlight ?? Promise.resolve(null)).then(run, run);
      slot.syncInFlight = chained;
      try {
        return await chained;
      } finally {
        if (slot.syncInFlight === chained) {
          slot.syncInFlight = null;
        }
      }
    }

    async function refreshHostConnection(): Promise<void> {
      try {
        const prefsBeforeHello = await loadPreferences();
        hostInfo = await hostClient.hello({
          browserControlEnabled: prefsBeforeHello.browserControlEnabled === true,
        });
        outputFilter =
          hostInfo.outputFilter ??
          (await hostClient.getOutputFilterConfig().catch(() => null));
        if (hostInfo.selectorOverrides) {
          selectorOverrides = hostInfo.selectorOverrides;
          void pushSelectorOverridesToOpenTabs(selectorOverrides);
        }
        workspaces = await hostClient.listWorkspaces();
        dockAgentStatus = await hostClient.getDockAgentStatus().catch(() => null);
        await syncProjectsWithWorkspaces({ pullFromHost: true });
        const prefs = await loadPreferences();
        const wsId = prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null;
        try {
          mcpHub = await hostClient.listMcpServers(wsId);
          mcpCatalog.updateSnapshot(mcpHub);
        } catch {
          // Keep existing snapshot if MCP refresh fails
        }
        const wasHostConnected = hostConnected;
        hostConnected = true;
        hostError = null;
        // Re-hydrate connected tabs' per-account Host DBs and flush any queued offline uploads.
        const tabIdsToHydrate = new Set<number>();
        for (const h of portHostTabs.values()) tabIdsToHydrate.add(h.tabId);
        for (const s of sessionManager.getAllSlots()) tabIdsToHydrate.add(s.tabId);
        if (sidePanelFocusTabId !== null) tabIdsToHydrate.add(sidePanelFocusTabId);
        for (const focusedId of standaloneTabFocus.values()) tabIdsToHydrate.add(focusedId);
        for (const tid of externalCheckWithoutHostTabs.keys()) tabIdsToHydrate.add(tid);
        if (tabIdsToHydrate.size > 0) {
          let restoredAny = false;
          await Promise.all(
            Array.from(tabIdsToHydrate).map(async (tid) => {
              const pendingExternal = externalCheckWithoutHostTabs.get(tid);
              const acct = await resolveTabAccount(tid).catch(() => null);
              if (!acct) {
                if (pendingExternal) externalCheckWithoutHostTabs.delete(tid);
                return;
              }
              const res = await store
                .hydrateAccount(
                  { accountKey: acct.accountKey, label: acct.label, source: acct.source },
                  { force: !wasHostConnected || Boolean(pendingExternal) },
                )
                .catch(() => null);
              if (res && res.restored > 0) {
                restoredAny = true;
                if (!sessionManager.isTabRunning(tid)) {
                  const ref = await resolveModelTabById(tid);
                  if (ref) {
                    await syncTabConversationHistory(ref, { retryIfEmpty: false }).catch(
                      () => undefined,
                    );
                  }
                }
              }
              if (pendingExternal) {
                externalCheckWithoutHostTabs.delete(tid);
                const acctFilter = acct.source === 'dom' ? acct.accountKey : undefined;
                const knownNow = await hasPersistedWorkbenchConversation(
                  pendingExternal.platform,
                  pendingExternal.conversationKey,
                  acctFilter,
                );
                if (knownNow) {
                  void sendTopFrameContentCmd(tid, {
                    channel: 'gcb:content-cmd',
                    cmd: 'syncConversationOwnership',
                    conversationKey: pendingExternal.conversationKey,
                    isExternal: false,
                    allowAutoRestore: true,
                  }).catch(() => undefined);
                }
              }
            }),
          );
          if (restoredAny) {
            recentSessionsDirty = true;
          }
        }
        void store.flushPending();
      } catch (err) {
        hostConnected = false;
        hostInfo = null;
        hostError = err instanceof Error ? err.message : String(err);
      }
      await broadcastDashboardState();
    }

    let autoReconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let lastAutoReconnectAttemptMs = 0;

    function ensureHostConnectedInBackground(): void {
      if (hostConnected || transport.isConnected) return;
      const now = Date.now();
      if (now - lastAutoReconnectAttemptMs < 1500) return;
      lastAutoReconnectAttemptMs = now;
      void loadPreferences()
        .then((prefs) => {
          if (prefs.dockEnabled !== false && !hostConnected) {
            return refreshHostConnection();
          }
          return undefined;
        })
        .catch(() => undefined);
    }

    hostClient.onDisconnect((reason) => {
      hostConnected = false;
      hostError = reason;
      void broadcastDashboardState();
      if (autoReconnectTimer) clearTimeout(autoReconnectTimer);
      autoReconnectTimer = setTimeout(() => {
        autoReconnectTimer = null;
        ensureHostConnectedInBackground();
      }, 2000);
    });

    sessionManager.setGlobalUiConnected(false);
    const recoveryReady = sessionManager
      .recoverAllInterruptedCheckpoints()
      .then(() => {
        recentSessionsDirty = true;
        refreshToolbarBadge();
      })
      .catch(() => undefined);

    async function cleanupDetachedTab(tabId: number): Promise<void> {
      standaloneTabFocus.delete(tabId);
      for (const [uiTabId, focusedModelTabId] of Array.from(standaloneTabFocus.entries())) {
        if (focusedModelTabId === tabId) {
          standaloneTabFocus.delete(uiTabId);
        }
      }
      if (sidePanelFocusTabId === tabId) {
        sidePanelFocusTabId = null;
      }
      guardedTabPayloads.delete(tabId);
      const pendingSync = deferredSyncTimers.get(tabId);
      if (pendingSync) {
        clearTimeout(pendingSync);
        deferredSyncTimers.delete(tabId);
      }
      cachedSidebarByTab.delete(tabId);
      cachedSidebarFetchedAtByTab.delete(tabId);
      recentTabSnapshotCache.delete(tabId);
      lastSyncedTranscriptSigByTab.delete(tabId);
      tabAccountCache.delete(tabId);
      externalCheckWithoutHostTabs.delete(tabId);

      const hadSlot = await sessionManager.handleTabClosed(tabId);
      if (hadSlot) {
        recentSessionsDirty = true;
        refreshToolbarBadge();
        void broadcastDashboardState();
      }
    }

    chrome.tabs.onRemoved?.addListener((closedTabId) => {
      externalCheckWithoutHostTabs.delete(closedTabId);
      domHealthByTabId.delete(closedTabId);
      const wasWorker = workerAdaptersByTabId.delete(closedTabId);
      const ownerTabId = workerOwnerByTabId.get(closedTabId);
      workerOwnerByTabId.delete(closedTabId);
      if (workerAdaptersByTabId.size === 0) {
        workerTabGroupId = undefined;
      }
      if (wasWorker) {
        void sessionManager.handleWorkerTabClosed(closedTabId, ownerTabId);
        void dockDispatcher.handleWorkerTabClosed(closedTabId);
        return;
      }

      void cleanupDetachedTab(closedTabId);
    });

    chrome.tabs.onUpdated?.addListener((updatedTabId, changeInfo) => {
      if (workerAdaptersByTabId.has(updatedTabId)) {
        return;
      }
      if (changeInfo.url || changeInfo.status === 'loading') {
        recentTabSnapshotCache.delete(updatedTabId);
        lastSyncedTranscriptSigByTab.delete(updatedTabId);
        if (changeInfo.url) {
          const prevAcct = tabAccountCache.get(updatedTabId);
          if (prevAcct && prevAcct.urlIndex !== accountIndexFromUrl(changeInfo.url)) {
            tabAccountCache.delete(updatedTabId);
          }
        }
      }
      if (changeInfo.status === 'complete') {
        const slot = sessionManager.getSlot(updatedTabId);
        if (slot) {
          syncNavigationGuardForTab(updatedTabId, slot.runtime.getCheckpoint(), true);
        }
        const shouldInspectTab =
          Boolean(slot) || (uiPorts.size > 0 && isTrackedModelTab(updatedTabId));
        if (shouldInspectTab) {
          void chrome.tabs
            .get(updatedTabId)
            .then(async (tabInfo) => {
              const p =
                detectPlatformFromUrl(tabInfo?.url) ??
                detectPlatformFromUrl(tabInfo?.pendingUrl);
              if (p) {
                await syncTabConversationHistory(
                  { tabId: updatedTabId, platform: p },
                  { retryIfEmpty: true },
                );
                refreshToolbarBadge();
                if (uiPorts.size > 0) {
                  void broadcastDashboardState();
                }
                return;
              }
              // Tab finished navigating away from Gemini/AI Studio (under ADR-02 minimal
              // host_permissions, non-model URLs are redacted to `undefined`). Detach idle slots
              // immediately so abandoned conversations never leave stale toolbar badges.
              const liveSlot = sessionManager.getSlot(updatedTabId);
              if (
                liveSlot &&
                !liveSlot.reloadingForBoundResume &&
                !sessionManager.isTabRunning(updatedTabId)
              ) {
                await cleanupDetachedTab(updatedTabId);
              }
            })
            .catch(() => undefined);
        }
      }
      if (changeInfo.url && uiPorts.size > 0 && isTrackedModelTab(updatedTabId)) {
        void broadcastDashboardState();
      }
    });

    function hasNonEmbeddedUiPorts(): boolean {
      for (const port of uiPorts) {
        if (!portHostTabs.has(port)) return true;
      }
      return false;
    }

    async function resolveFocusedBrowserTabId(): Promise<number | null> {
      const focused = await chrome.tabs
        .query({ active: true, lastFocusedWindow: true })
        .catch(() => []);
      const focusedId = focused.find((t) => typeof t.id === 'number')?.id;
      if (typeof focusedId === 'number') return focusedId;
      const current = await chrome.tabs
        .query({ active: true, currentWindow: true })
        .catch(() => []);
      const currentId = current.find((t) => typeof t.id === 'number')?.id;
      return typeof currentId === 'number' ? currentId : null;
    }

    chrome.tabs.onActivated?.addListener((activeInfo) => {
      if (uiPorts.size === 0 || workerAdaptersByTabId.has(activeInfo.tabId)) {
        return;
      }
      void chrome.tabs
        .get(activeInfo.tabId)
        .then(async (tabInfo) => {
          const p = detectPlatformFromUrl(tabInfo?.url);
          if (!p) {
            if (hasNonEmbeddedUiPorts()) {
              await broadcastDashboardState();
            }
            return;
          }
          // Side Panel tracks whichever Gemini/AI Studio tab the user focuses — even while other tabs run!
          sidePanelFocusTabId = activeInfo.tabId;
          if (!sessionManager.isTabRunning(activeInfo.tabId)) {
            await syncTabConversationHistory({ tabId: activeInfo.tabId, platform: p });
          }
          refreshToolbarBadge();
          await broadcastDashboardState();
        })
        .catch(() => undefined);
    });

    chrome.windows?.onFocusChanged?.addListener((windowId) => {
      if (
        windowId === chrome.windows.WINDOW_ID_NONE ||
        uiPorts.size === 0 ||
        !hasNonEmbeddedUiPorts()
      ) {
        return;
      }
      void broadcastDashboardState();
    });

    async function buildDashboardState(
      preferredTarget?: ModelTabRef | null,
      opts?: BuildDashboardStateOptions,
    ): Promise<BridgeDashboardState> {
      const [basePreferences, target, browserActiveTabId] = await Promise.all([
        loadPreferences(),
        preferredTarget !== undefined
          ? Promise.resolve(preferredTarget)
          : resolveSenderTargetTab(undefined),
        resolveFocusedBrowserTabId(),
      ]);

      const slot = target ? sessionManager.getSlot(target.tabId) : undefined;
      let cp: TaskCheckpoint | null =
        slot?.runtime.getCheckpoint() ??
        (target ? null : sessionManager.getFallbackLatestCheckpoint());
      if (cp && isExternalNonWorkbenchCheckpoint(cp)) {
        cp = null;
      }

      let activeTabGemini: BridgeDashboardState['activeTabGemini'] = null;
      let liveSnapshot: ConversationSnapshot | null = null;
      let mirroredFromSibling = false;
      let inPageWorkbenchMode: InPageWorkbenchMode | undefined;
      let sidebarConversations: NativeSidebarConversation[] | undefined;
      let account: AccountIdentity | null = null;

      if (target) {
        const cachedSidebar = cachedSidebarByTab.get(target.tabId);
        const cachedSidebarAt = cachedSidebarFetchedAtByTab.get(target.tabId) ?? 0;
        const canReuseSidebar = Boolean(
          opts?.allowCachedSidebar &&
            cachedSidebar &&
            Date.now() - cachedSidebarAt < SIDEBAR_BROADCAST_CACHE_TTL_MS,
        );

        const freshCachedSnap =
          opts?.prefetchedSnapshot ??
          (opts?.preferFreshCachedSnapshot
            ? (() => {
                const entry = recentTabSnapshotCache.get(target.tabId);
                return entry && Date.now() - entry.capturedAtMs < FRESH_SNAPSHOT_CACHE_TTL_MS
                  ? entry.snapshot
                  : null;
              })()
            : null);

        const [resolvedAccount, snapResult, sideResult, modeResult] = await Promise.all([
          resolveTabAccount(target.tabId).catch(() => null),
          freshCachedSnap
            ? Promise.resolve<{ ok: boolean; snapshot?: ConversationSnapshot } | null>({
                ok: true,
                snapshot: freshCachedSnap,
              })
            : sendTopFrameContentCmd<{
                ok: boolean;
                snapshot?: ConversationSnapshot;
              }>(target.tabId, { channel: 'gcb:content-cmd', cmd: 'snapshot' }).catch(() => null),
          canReuseSidebar
            ? Promise.resolve<null>(null)
            : sendTopFrameContentCmd<{
                ok: boolean;
                conversations?: NativeSidebarConversation[];
                activeTitle?: string | null;
              }>(target.tabId, { channel: 'gcb:content-cmd', cmd: 'getSidebarConversations' }).catch(
                () => null,
              ),
          opts?.includeInPageMode
            ? readTabWorkbenchMode(target.tabId).catch(() => null)
            : Promise.resolve<InPageWorkbenchMode | null>(null),
        ]);

        account = resolvedAccount;
        if (account && hostConnected) {
          void store.hydrateAccount({
            accountKey: account.accountKey,
            label: account.label,
            source: account.source,
          });
        }

        if (snapResult?.ok && snapResult.snapshot) {
          liveSnapshot = snapResult.snapshot;
          if (!opts?.preferFreshCachedSnapshot || !freshCachedSnap) {
            recentTabSnapshotCache.set(target.tabId, {
              snapshot: liveSnapshot,
              capturedAtMs: Date.now(),
            });
          }
          // If this idle tab manually opened the exact same URL actively owned by a sibling tab,
          // mirror the live checkpoint read-through so the user sees live truth rather than blank state.
          if (!cp && liveSnapshot.conversationKey !== 'conv:new') {
            const activeOwner = sessionManager.findConflictingActiveSlot(
              target.platform,
              liveSnapshot.conversationKey,
              target.tabId,
            );
            if (activeOwner) {
              const ownerCp = activeOwner.runtime.getCheckpoint();
              if (ownerCp && !isExternalNonWorkbenchCheckpoint(ownerCp)) {
                cp = ownerCp;
                mirroredFromSibling = true;
              }
            }
          }
          if (
            !mirroredFromSibling &&
            slot &&
            cp &&
            cp.state === 'PAUSED' &&
            (liveSnapshot.generating ||
              liveSnapshot.cloudToolBusy ||
              Boolean(liveSnapshot.nativeConfirmationPending))
          ) {
            const syncedRunning = await slot.runtime
              .reconcileWithLivePageSnapshot(liveSnapshot, {
                platform: target.platform,
                tabId: target.tabId,
                source: 'dashboard_sync',
              })
              .catch(() => false);
            if (syncedRunning) {
              recentSessionsDirty = true;
              cp = slot.runtime.getCheckpoint();
            }
          }
          activeTabGemini = {
            tabId: target.tabId,
            platform: target.platform,
            conversationKey: liveSnapshot.conversationKey,
            ...(liveSnapshot.conversationTitle
              ? { conversationTitle: liveSnapshot.conversationTitle }
              : {}),
            documentId: liveSnapshot.documentId,
            generating: liveSnapshot.generating,
            hasDraft: liveSnapshot.draft.length > 0,
            hasUnsentCurrentRoundDraft: Boolean(
              cp &&
                !mirroredFromSibling &&
                !cp.pendingOutboundText &&
                !liveSnapshot.generating &&
                liveSnapshot.conversationKey === cp.binding.conversationKey &&
                isUnsentGcbDraftForRound(liveSnapshot.draft, {
                  sessionId: cp.sessionId,
                  requestId: cp.requestId,
                  round: cp.round,
                }),
            ),
            nativeConfirmationPending: liveSnapshot.nativeConfirmationPending ?? null,
            boundToCurrentTab: !mirroredFromSibling,
            ...(domHealthByTabId.get(target.tabId)
              ? { domHealth: domHealthByTabId.get(target.tabId)! }
              : {}),
          };
        }

        if (canReuseSidebar) {
          sidebarConversations = cachedSidebar;
        } else if (sideResult?.ok && Array.isArray(sideResult.conversations)) {
          sidebarConversations = sideResult.conversations;
          cachedSidebarByTab.set(target.tabId, sideResult.conversations);
          cachedSidebarFetchedAtByTab.set(target.tabId, Date.now());
          if (activeTabGemini && !activeTabGemini.conversationTitle && sideResult.activeTitle) {
            activeTabGemini.conversationTitle = sideResult.activeTitle;
          }
        } else {
          sidebarConversations = cachedSidebar;
        }

        if (opts?.includeInPageMode && modeResult) {
          inPageWorkbenchMode = modeResult;
        }
      }

      const isLiveOrPausedCp = Boolean(
        cp && (isActiveAgentState(cp.state) || cp.state === 'PAUSED' || cp.state === 'STOPPING'),
      );
      const hasAuthorizedBoundWs = Boolean(
        cp &&
          cp.state !== 'IDLE' &&
          cp.binding.workspaceId &&
          workspaces.some((w) => w.workspaceId === cp.binding.workspaceId),
      );
      const effectiveWorkspaceId =
        (hasAuthorizedBoundWs ? cp!.binding.workspaceId : null) ??
        slot?.selectedWorkspaceId ??
        basePreferences.selectedWorkspaceId;
      const boundProject = hasAuthorizedBoundWs
        ? findProjectForWorkspaceOrId(projects, {
            projectId: cp?.projectId,
            workspaceId: cp?.binding.workspaceId,
          })
        : undefined;
      const effectiveProjectId =
        boundProject?.projectId ??
        (slot?.selectedProjectId && projects.some((p) => p.projectId === slot.selectedProjectId)
          ? slot.selectedProjectId
          : null) ??
        (basePreferences.selectedProjectId &&
        projects.some((p) => p.projectId === basePreferences.selectedProjectId)
          ? basePreferences.selectedProjectId
          : null) ??
        findProjectForWorkspaceOrId(projects, { workspaceId: effectiveWorkspaceId })?.projectId ??
        projects[0]?.projectId ??
        null;
      const effectivePreferences = {
        ...basePreferences,
        selectedWorkspaceId: effectiveWorkspaceId,
        selectedProjectId: effectiveProjectId,
        ...(isLiveOrPausedCp && cp
          ? {
              mode: cp.mode ?? basePreferences.mode,
              approvalPolicy: cp.approvalPolicy ?? basePreferences.approvalPolicy,
              autoSend:
                typeof cp.autoSend === 'boolean' ? cp.autoSend : basePreferences.autoSend,
            }
          : {}),
      };

      const recentSessions = await getRecentSessionsCached(account?.accountKey);
      const seenLiveSessionIds = new Set<string>();
      const activeTasks = [
        ...sessionManager.listLiveTaskSummaries(account?.accountKey),
        ...dockDispatcher.listLiveDockTaskSummaries(),
      ].filter((item) => {
        if (seenLiveSessionIds.has(item.sessionId)) return false;
        seenLiveSessionIds.add(item.sessionId);
        return true;
      });
      if (target && liveSnapshot && activeTabGemini) {
        const knownWorkbenchKeys = new Set<string>();
        for (const s of recentSessions) {
          knownWorkbenchKeys.add(`${s.platform}::${s.conversationKey}`);
        }
        for (const t of activeTasks) {
          if (t.conversationKey && t.conversationKey !== 'conv:new') {
            knownWorkbenchKeys.add(`${t.platform}::${t.conversationKey}`);
          }
        }
        const isExternal = isExternalTabConversation({
          platform: target.platform,
          snapshot: liveSnapshot,
          tabId: target.tabId,
          checkpoint: cp,
          knownWorkbenchConversationKeys: knownWorkbenchKeys,
        });
        activeTabGemini = {
          ...activeTabGemini,
          boundToCurrentTab: !mirroredFromSibling && !isExternal,
          ...(isExternal ? { isExternalConversation: true } : {}),
        };
      }
      backfillMatchedNativeTitles(sidebarConversations, recentSessions, cp, activeTabGemini);

      return {
        hostConnected,
        hostError,
        hostInfo,
        outputFilter,
        selectorOverrides,
        workspaces,
        dockAgentStatus,
        projects,
        preferences: effectivePreferences,
        mcpHub: mcpCatalog.getSnapshot(),
        mcpImportCandidates,
        activeTabGemini,
        browserActiveTabId,
        inPageWorkbenchMode,
        account,
        checkpoint: cp,
        activeTasks,
        recentSessions,
        ...(sidebarConversations ? { sidebarConversations } : {}),
        ...(COMPILE_ENABLE_FLOW && flowCoordinator
          ? { flowBatchStatus: flowCoordinator.getBatchStatusSnapshot() }
          : {}),
      };
    }

    let broadcastInFlight: Promise<void> | null = null;
    let broadcastNeedsRerun = false;

    async function runSingleBroadcastPass(): Promise<void> {
      if (uiPorts.size === 0) return;
      const stateCache = new Map<string, BridgeDashboardState>();
      let defaultTargetResolved = false;
      let defaultTarget: ModelTabRef | null = null;

      for (const port of Array.from(uiPorts)) {
        try {
          const embeddedHost = portHostTabs.get(port);
          let target: ModelTabRef | null = null;
          const includeInPageMode = Boolean(embeddedHost);

          if (embeddedHost) {
            target = embeddedHost;
          } else {
            const standaloneUiTabId = portStandaloneTabIds.get(port);
            const focusedId =
              standaloneUiTabId !== undefined
                ? standaloneTabFocus.get(standaloneUiTabId)
                : sidePanelFocusTabId ?? undefined;
            if (typeof focusedId === 'number') {
              target = await resolveModelTabById(focusedId);
              if (!target) {
                if (standaloneUiTabId !== undefined) {
                  standaloneTabFocus.delete(standaloneUiTabId);
                } else {
                  sidePanelFocusTabId = null;
                }
              }
            }
            if (!target) {
              if (!defaultTargetResolved) {
                defaultTarget = await resolveSenderTargetTab(undefined);
                defaultTargetResolved = true;
              }
              target = defaultTarget;
            }
          }

          const cacheKey = `${target ? target.tabId : 'none'}:${includeInPageMode ? '1' : '0'}`;
          let stateToSend = stateCache.get(cacheKey);
          if (!stateToSend) {
            stateToSend = await buildDashboardState(target, {
              includeInPageMode,
              allowCachedSidebar: true,
              preferFreshCachedSnapshot: true,
            });
            stateCache.set(cacheKey, stateToSend);
          }
          port.postMessage({ channel: 'gcb:dashboard-state', state: stateToSend });
        } catch {
          uiPorts.delete(port);
          portHostTabs.delete(port);
          portStandaloneTabIds.delete(port);
        }
      }
    }

    async function broadcastDashboardState(): Promise<void> {
      if (uiPorts.size === 0) return;
      if (broadcastInFlight) {
        broadcastNeedsRerun = true;
        await broadcastInFlight;
        return;
      }
      const runLoop = (async () => {
        try {
          do {
            broadcastNeedsRerun = false;
            await runSingleBroadcastPass();
          } while (broadcastNeedsRerun && uiPorts.size > 0);
        } finally {
          broadcastInFlight = null;
        }
      })();
      broadcastInFlight = runLoop;
      await runLoop;
    }

    chrome.runtime.onConnect.addListener((port) => {
      if (port.name !== SIDEPANEL_PORT_NAME) return;
      if (!port.sender || !isTrustedExtensionUiSender(port.sender)) {
        port.disconnect();
        return;
      }

      if (uiDisconnectTimer) {
        clearTimeout(uiDisconnectTimer);
        uiDisconnectTimer = null;
      }

      uiPorts.add(port);
      const embeddedHost = resolveEmbeddedHostModelTab(port.sender);
      if (embeddedHost && !workerAdaptersByTabId.has(embeddedHost.tabId)) {
        portHostTabs.set(port, embeddedHost);
        const slot = sessionManager.getOrCreateSlot(embeddedHost.tabId, embeddedHost.platform);
        syncNavigationGuardForTab(embeddedHost.tabId, slot.runtime.getCheckpoint(), true);
      } else if (typeof port.sender.tab?.id === 'number') {
        portStandaloneTabIds.set(port, port.sender.tab.id);
      }

      sessionManager.setGlobalUiConnected(true);
      void recoveryReady.then(async () => {
        if (embeddedHost && !workerAdaptersByTabId.has(embeddedHost.tabId)) {
          const slot = sessionManager.getSlot(embeddedHost.tabId);
          if (slot) {
            syncNavigationGuardForTab(embeddedHost.tabId, slot.runtime.getCheckpoint(), true);
          }
        }
        await refreshHostConnection();
        const initialTarget = embeddedHost ?? (await resolveSenderTargetTab(port.sender));
        if (initialTarget && !sessionManager.isTabRunning(initialTarget.tabId)) {
          await syncTabConversationHistory(initialTarget, { retryIfEmpty: true });
        }
        refreshToolbarBadge();
        await broadcastDashboardState();
      });

      port.onMessage.addListener((raw: unknown) => {
        if (!raw || typeof raw !== 'object') return;
        const payload = raw as { channel?: string; tabId?: unknown };
        if (payload.channel === 'gcb:ping') {
          try {
            port.postMessage({ channel: 'gcb:pong', ts: Date.now() });
          } catch {
            // ignore
          }
        } else if (payload.channel === 'gcb:focus-tab' && !portHostTabs.has(port)) {
          const nextTabId = typeof payload.tabId === 'number' ? payload.tabId : null;
          recordClientFocus(port.sender, nextTabId);
          void broadcastDashboardState();
        }
      });

      port.onDisconnect.addListener(() => {
        uiPorts.delete(port);
        portHostTabs.delete(port);
        portStandaloneTabIds.delete(port);
        if (uiPorts.size === 0) {
          // Debounce disconnect briefly so Side Panel <-> in-page switch or port reconnect never pauses mid-turn.
          if (uiDisconnectTimer) clearTimeout(uiDisconnectTimer);
          uiDisconnectTimer = setTimeout(() => {
            uiDisconnectTimer = null;
            if (uiPorts.size === 0 && !sessionManager.isAnySlotReloadingForResume()) {
              sessionManager.setGlobalUiConnected(false);
            }
          }, 2500);
        }
      });
    });

    chrome.runtime.onMessage.addListener((raw: unknown, sender, sendResponse) => {
      if (!raw || typeof raw !== 'object') return false;
      const channel = (raw as { channel?: string }).channel;

      if (channel === 'gcb:adapter-event') {
        const senderPlatform = detectTrustedModelPlatform(sender);
        if (!senderPlatform || !isTrustedModelTabSender(sender)) {
          return false;
        }
        ensureHostConnectedInBackground();
        const msg = raw as ContentToBackgroundMessage;
        const tabId = sender.tab.id;
        if (sender.tab.autoDiscardable !== false && typeof chrome.tabs?.update === 'function') {
          void chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => undefined);
        }
        const workerTarget = workerAdaptersByTabId.get(tabId);
        if (workerTarget) {
          workerTarget.dispatchFromTrustedTab(tabId, sender.documentId, msg.event, senderPlatform);
        } else {
          if (msg.event?.snapshot) {
            recentTabSnapshotCache.set(tabId, {
              snapshot: msg.event.snapshot,
              capturedAtMs: Date.now(),
            });
          }
          // Strictly dispatch ONLY to this exact tab's runtime slot — zero cross-tab leakage!
          sessionManager.dispatchAdapterEvent(tabId, sender.documentId, msg.event, senderPlatform);
          if (
            msg.event.type === 'route_changed' &&
            (sessionManager.hasSlot(tabId) || (uiPorts.size > 0 && isTrackedModelTab(tabId)))
          ) {
            cachedSidebarFetchedAtByTab.delete(tabId);
            lastSyncedTranscriptSigByTab.delete(tabId);
            void syncTabConversationHistory(
              { tabId, platform: senderPlatform },
              { retryIfEmpty: true, prefetchedSnapshot: msg.event.snapshot },
            ).finally(() => {
              refreshToolbarBadge();
              void broadcastDashboardState();
            });
          }
        }
        return false;
      }

      if (channel === 'gcb:dom-health-report') {
        const senderPlatform = detectTrustedModelPlatform(sender);
        if (!senderPlatform || !isTrustedModelTabSender(sender)) {
          return false;
        }
        const msg = raw as DomHealthReportMessage;
        if (msg.report && typeof sender.tab?.id === 'number') {
          domHealthByTabId.set(sender.tab.id, msg.report);
          if (uiPorts.size > 0) {
            void broadcastDashboardState();
          }
        }
        return false;
      }

      if (COMPILE_ENABLE_FLOW && flowCoordinator && isFlowRuntimeMessageChannel(channel)) {
        return flowCoordinator.ensure().handleRuntimeMessage(raw, sender, sendResponse);
      }

      if (channel === 'gcb:workbench-mode-changed') {
        const senderPlatform = detectTrustedModelPlatform(sender);
        if (!senderPlatform || !isTrustedModelTabSender(sender)) {
          return false;
        }
        if (uiPorts.size > 0) {
          void broadcastDashboardState();
        }
        return false;
      }

      if (channel === 'gcb:check-conversation-ownership') {
        const senderPlatform = detectTrustedModelPlatform(sender);
        if (!senderPlatform || !isTrustedModelTabSender(sender)) {
          sendResponse({ ok: false, error: 'Untrusted conversation ownership sender rejected' });
          return false;
        }
        ensureHostConnectedInBackground();
        const msg = raw as ConversationOwnershipCheckMessage;
        const tabId = sender.tab.id;
        void (async () => {
          try {
            await recoveryReady;
            if (workerAdaptersByTabId.has(tabId)) {
              const resp: ConversationOwnershipCheckResponse = {
                ok: true,
                conversationKey: msg.conversationKey,
                isExternal: false,
                isKnownGcbConversation: true,
              };
              sendResponse(resp);
              return;
            }

            const tabUrl = sender.tab.url ?? '';
            const urlIndex = tabUrl ? accountIndexFromUrl(tabUrl) : 0;
            await ensureUrlIndexMapLoaded();
            let account: AccountIdentity | null = null;
            if (msg.accountIdentity?.accountKey && msg.accountIdentity.source === 'dom') {
              account = msg.accountIdentity;
              tabAccountCache.set(tabId, { urlIndex, identity: account, cachedAtMs: Date.now() });
              if (urlIndexAccountCache.get(urlIndex)?.accountKey !== account.accountKey) {
                urlIndexAccountCache.set(urlIndex, account);
                persistUrlIndexAccountCache();
              }
            } else {
              const cachedTab = tabAccountCache.get(tabId);
              if (
                cachedTab &&
                cachedTab.urlIndex === urlIndex &&
                cachedTab.identity.source === 'dom'
              ) {
                account = cachedTab.identity;
              } else {
                const cachedByIndex = urlIndexAccountCache.get(urlIndex);
                if (cachedByIndex && cachedByIndex.source === 'dom') {
                  account = cachedByIndex;
                  tabAccountCache.set(tabId, {
                    urlIndex,
                    identity: cachedByIndex,
                    cachedAtMs: Date.now(),
                  });
                } else if (msg.accountIdentity?.accountKey) {
                  account = msg.accountIdentity;
                }
              }
            }

            const knownKeys = new Set<string>();
            for (const s of sessionManager.getAllSlots()) {
              const slotCp = s.runtime.getCheckpoint();
              if (
                slotCp &&
                !isExternalNonWorkbenchCheckpoint(slotCp) &&
                slotCp.binding.conversationKey !== 'conv:new'
              ) {
                knownKeys.add(`${slotCp.platform ?? s.platform}::${slotCp.binding.conversationKey}`);
              }
            }
            for (const t of dockDispatcher.listLiveDockTaskSummaries()) {
              if (t.conversationKey && t.conversationKey !== 'conv:new') {
                knownKeys.add(`${t.platform}::${t.conversationKey}`);
              }
            }

            const compositeKey = `${senderPlatform}::${msg.conversationKey}`;
            if (msg.conversationKey !== 'conv:new' && !knownKeys.has(compositeKey)) {
              const acctFilter = account?.source === 'dom' ? account.accountKey : undefined;
              let persisted = await hasPersistedWorkbenchConversation(
                senderPlatform,
                msg.conversationKey,
                acctFilter,
              );
              if (!persisted && hostConnected && account) {
                await store
                  .hydrateAccount({
                    accountKey: account.accountKey,
                    label: account.label,
                    source: account.source,
                  })
                  .catch(() => undefined);
                persisted = await hasPersistedWorkbenchConversation(
                  senderPlatform,
                  msg.conversationKey,
                  acctFilter,
                );
              }
              if (!persisted && !sessionManager.isTabRunning(tabId)) {
                const senderRef: ModelTabRef = { tabId, platform: senderPlatform };
                const forked = await tryAdoptBranchedConversation(senderRef, {
                  accountKey: acctFilter ?? null,
                }).catch(() => null);
                if (forked) {
                  persisted = true;
                  void broadcastDashboardState();
                }
              }
              if (persisted) {
                knownKeys.add(compositeKey);
              }
            }

            const ownCp = sessionManager.getSlot(tabId)?.runtime.getCheckpoint() ?? null;
            const result = evaluateExternalWorkbenchOwnership({
              platform: senderPlatform,
              snapshot: {
                conversationKey: msg.conversationKey,
                documentId: msg.documentId,
                generating: Boolean(msg.generating),
                userTurnCount: typeof msg.userTurnCount === 'number' ? msg.userTurnCount : 0,
                assistantTurnCount:
                  typeof msg.assistantTurnCount === 'number' ? msg.assistantTurnCount : 0,
              },
              tabId,
              ownCheckpoint: ownCp,
              knownWorkbenchConversationKeys: knownKeys,
            });

            if (result.isExternal && !hostConnected && msg.conversationKey !== 'conv:new') {
              externalCheckWithoutHostTabs.set(tabId, {
                platform: senderPlatform,
                conversationKey: msg.conversationKey,
              });
            } else {
              externalCheckWithoutHostTabs.delete(tabId);
            }

            const resp: ConversationOwnershipCheckResponse = {
              ok: true,
              conversationKey: msg.conversationKey,
              isExternal: result.isExternal,
              isKnownGcbConversation: result.isKnownGcbConversation,
            };
            sendResponse(resp);
          } catch (err) {
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        })();
        return true;
      }

      if (channel === 'gcb:composer-bridge') {
        const senderPlatform = detectTrustedModelPlatform(sender);
        if (!senderPlatform || !isTrustedModelTabSender(sender)) {
          sendResponse({ ok: false, error: 'Untrusted composer-bridge sender rejected' });
          return false;
        }
        const tabId = sender.tab.id;
        void recoveryReady
          .then(() =>
            handleTrustedComposerBridgeMessage(
              {
                hostClient,
                getHostConnected: () => hostConnected,
                ensureHostConnected: ensureHostConnectedInBackground,
                getWorkspaces: () => workspaces,
                getProjects: () => projects,
                getEffectiveTabWorkspace,
                ensureInPageWorkbenchOpen,
                broadcastDashboardState,
              },
              tabId,
              senderPlatform,
              raw as ComposerBridgeMessage,
            ),
          )
          .then((res) => sendResponse(res))
          .catch((err) =>
            sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }),
          );
        return true;
      }

      if (channel === 'gcb:ui-action') {
        if (!isTrustedExtensionUiSender(sender)) {
          sendResponse({ ok: false, error: 'Untrusted UI action sender rejected' });
          return false;
        }

        const msg = raw as SidePanelActionMessage;
        if (msg.action === 'inspectRuntimeVersions') {
          void collectRuntimeVersions(transport, async () => {
            const target = await resolveSenderTargetTab(sender, msg.targetTabId, { fallbackAnyTab: false });
            if (!target) return null;
            const reply = await sendTopFrameContentCmd<{ ok: boolean; runtimeInfo?: ComponentRuntimeInfo }>(
              target.tabId, { channel: 'gcb:content-cmd', cmd: 'getRuntimeInfo' },
            );
            return reply?.ok ? reply.runtimeInfo ?? null : null;
          }).then(sendResponse, () => sendResponse(null));
          return true;
        }
        const senderHostTab = resolveEmbeddedHostModelTab(sender);
        const isEmbedded = Boolean(senderHostTab && !workerAdaptersByTabId.has(senderHostTab.tabId));
        const isStandaloneWorkbench = !isEmbedded && typeof sender.tab?.id === 'number';
        const isSidePanel = !isEmbedded && !isStandaloneWorkbench;

        const stateFor = async (
          explicitTarget?: ModelTabRef | null,
          opts?: Omit<BuildDashboardStateOptions, 'includeInPageMode'>,
        ): Promise<BridgeDashboardState> => {
          const target =
            explicitTarget !== undefined
              ? explicitTarget
              : await resolveSenderTargetTab(sender, msg.targetTabId);
          return buildDashboardState(target, { includeInPageMode: isEmbedded, ...opts });
        };

        const actionEnv: BackgroundActionEnv = {
          hostClient,
          store,
          mcpCatalog,
          workerAdaptersByTabId,
          workerPool,
          sessionManager,
          dockDispatcher,
          pendingDraftWorkspaceIds,
          uiPorts,
          usageService,
          get hostConnected() {
            return hostConnected;
          },
          set hostConnected(v) {
            hostConnected = v;
          },
          get hostError() {
            return hostError;
          },
          set hostError(v) {
            hostError = v;
          },
          get hostInfo() {
            return hostInfo;
          },
          set hostInfo(v) {
            hostInfo = v;
          },
          get outputFilter() {
            return outputFilter;
          },
          set outputFilter(v) {
            outputFilter = v;
          },
          get workspaces() {
            return workspaces;
          },
          set workspaces(v) {
            workspaces = v;
          },
          get dockAgentStatus() {
            return dockAgentStatus;
          },
          set dockAgentStatus(v) {
            dockAgentStatus = v;
          },
          get projects() {
            return projects;
          },
          set projects(v) {
            projects = v;
          },
          get mcpHub() {
            return mcpHub;
          },
          set mcpHub(v) {
            mcpHub = v;
          },
          get mcpImportCandidates() {
            return mcpImportCandidates;
          },
          set mcpImportCandidates(v) {
            mcpImportCandidates = v;
          },
          get uiDisconnectTimer() {
            return uiDisconnectTimer;
          },
          set uiDisconnectTimer(v) {
            uiDisconnectTimer = v;
          },
          get recentSessionsDirty() {
            return recentSessionsDirty;
          },
          set recentSessionsDirty(v) {
            recentSessionsDirty = v;
          },
          resolveTabAccount,
          refreshToolbarBadge,
          pullProjectsFromHost,
          syncProjectsWithWorkspaces,
          resolveRuntimeProjectInfo,
          clearDeletedProjectOnSlots,
          probeReady,
          readTabWorkbenchMode,
          ensureInPageWorkbenchOpen,
          resolveModelTabById,
          resolveActiveModelTabAnyPlatform,
          findExistingPlatformTab,
          findOrCreatePlatformTab,
          recordClientFocus,
          resolveSenderTargetTab,
          resolveControlSlot,
          hasPersistedWorkbenchConversation,
          tryAdoptBranchedConversation,
          syncTabConversationHistory,
          refreshHostConnection,
          reloadSelectorOverrides: reloadSelectorOverridesFromHost,
          buildDashboardState,
          broadcastDashboardState,
          upsertCachedCheckpoint: upsertCachedPersistedCheckpoint,
          invalidateSidebarCache(tabId?: number) {
            if (typeof tabId === 'number') {
              cachedSidebarByTab.delete(tabId);
              cachedSidebarFetchedAtByTab.delete(tabId);
            } else {
              cachedSidebarByTab.clear();
              cachedSidebarFetchedAtByTab.clear();
            }
          },
        };

        const invocation: UiActionInvocation = {
          msg,
          sender,
          sendResponse,
          senderHostTab,
          isEmbedded,
          isStandaloneWorkbench,
          isSidePanel,
          stateFor,
        };

        void (async () => {
          try {
            await recoveryReady;
            if (COMPILE_ENABLE_FLOW && flowCoordinator) {
              if (msg.action === 'pauseFlowBatch') {
                await hostClient.pauseFlowBatch({ projectId: msg.projectId });
                sendResponse({ ok: true, state: await stateFor() });
                return;
              }
              if (msg.action === 'resumeFlowBatch') {
                await hostClient.resumeFlowBatch({ projectId: msg.projectId });
                sendResponse({ ok: true, state: await stateFor() });
                return;
              }
              if (msg.action === 'focusFlowTab') {
                await flowCoordinator.ensure().focusManagedFlowTab();
                sendResponse({ ok: true, state: await stateFor() });
                return;
              }
              if (msg.action === 'reInspectFlow') {
                await flowCoordinator.ensure().inspectManagedFlowTab({
                  ensureTabOpen: true,
                  autoDisableAgentMode: false,
                });
                sendResponse({ ok: true, state: await stateFor() });
                return;
              }
            }
            if (await handleWorkspaceAndSystemUiAction(actionEnv, invocation)) return;
            if (await handleTaskLifecycleUiAction(actionEnv, invocation)) return;
            await handleConversationControlUiAction(actionEnv, invocation);
          } catch (err) {
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        })();
        return true;
      }

      return false;
    });
  },
});
