import { defineBackground } from 'wxt/sandbox';
import { deriveAIStudioConversationKey } from '../src/adapter/aistudio';
import { deriveConversationKey } from '../src/adapter/reader';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  ConversationTranscript,
  PlatformAdapter,
  SendReceipt,
} from '../src/adapter/types';
import { AgentRuntime, isActiveAgentState, isUnsentGcbDraftForRound } from '../src/agent/loop';
import { McpCatalogRegistry, McpHubSnapshot, McpImportCandidate } from '../src/mcp/catalog';
import {
  HostHelloInfo,
  NativeHostClient,
  OutputFilterSnapshot,
  WorkspaceSummary,
} from '../src/native/client';
import { NativeTransport } from '../src/native/transport';
import {
  ActiveTaskGuardState,
  BackgroundToContentMessage,
  BridgeDashboardState,
  ContentToBackgroundMessage,
  InPageWorkbenchMode,
  SIDEPANEL_PORT_NAME,
  SidePanelActionMessage,
} from '../src/runtime-messages';
import { deriveBadgeForCheckpoint } from '../src/sidepanel/feedback-model';
import { IndexedDbCheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';
import { SessionThreadSummary, summarizeRecentSessions } from '../src/storage/history-sync';
import { loadPreferences, savePreferences, WebModelPlatform } from '../src/storage/preferences';
import { SubagentOrchestrator } from '../src/subagent/orchestrator';
import { DEFAULT_WORKER_CONCURRENCY } from '../src/subagent/roles';
import { ManagedWorkerTabPool } from '../src/subagent/tab-pool';

export function isTrustedGeminiTabSender(
  sender: chrome.runtime.MessageSender,
): sender is chrome.runtime.MessageSender & {
  tab: chrome.tabs.Tab & { id: number };
} {
  if (sender.id !== chrome.runtime.id) return false;
  if (sender.frameId !== 0) return false;
  if (!sender.tab || typeof sender.tab.id !== 'number') return false;
  const rawUrl = sender.url ?? sender.tab.url ?? '';
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:' && parsed.hostname === 'gemini.google.com';
  } catch {
    return false;
  }
}

export function detectTrustedModelPlatform(
  sender: chrome.runtime.MessageSender,
): WebModelPlatform | null {
  if (sender.id !== chrome.runtime.id) return null;
  if (sender.frameId !== 0) return null;
  if (!sender.tab || typeof sender.tab.id !== 'number') return null;
  const rawUrl = sender.url ?? sender.tab.url ?? '';
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.hostname === 'gemini.google.com') return 'gemini';
    if (parsed.hostname === 'aistudio.google.com') return 'aistudio';
    return null;
  } catch {
    return null;
  }
}

export function isTrustedModelTabSender(
  sender: chrome.runtime.MessageSender,
): sender is chrome.runtime.MessageSender & {
  tab: chrome.tabs.Tab & { id: number };
} {
  return detectTrustedModelPlatform(sender) !== null;
}

/**
 * Verifies sender is a privileged extension page (`workbench.html`, `sidepanel.html`, `setup.html`, `activity.html`)
 * served from `chrome-extension://<our-id>/`, blocking content scripts on external webpages.
 */
export function isTrustedExtensionUiSender(sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id) return false;
  const extOriginPrefix = `chrome-extension://${chrome.runtime.id}/`;
  if (sender.url) {
    return sender.url.startsWith(extOriginPrefix);
  }
  return !sender.tab;
}

export function detectPlatformFromUrl(rawUrl: string | undefined): WebModelPlatform | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.hostname === 'gemini.google.com') return 'gemini';
    if (parsed.hostname === 'aistudio.google.com') return 'aistudio';
    return null;
  } catch {
    return null;
  }
}

/**
 * When `workbench.html?embedded=1` runs inside an iframe injected into a Gemini or AI Studio tab,
 * `sender.tab` identifies the EXACT host tab to bind to — eliminating cross-tab ambiguity!
 */
export function resolveEmbeddedHostModelTab(
  sender: chrome.runtime.MessageSender | undefined,
): { tabId: number; platform: WebModelPlatform } | null {
  if (!sender?.tab || typeof sender.tab.id !== 'number') return null;
  const platform = detectPlatformFromUrl(sender.tab.url);
  if (!platform) return null;
  return { tabId: sender.tab.id, platform };
}

async function sendTopFrameContentCmd<T>(
  tabId: number,
  msg: BackgroundToContentMessage,
): Promise<T> {
  try {
    return (await chrome.tabs.sendMessage(tabId, msg, { frameId: 0 })) as T;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/receiving end does not exist|could not establish connection/i.test(message)) {
      throw new Error(
        '当前 Gemini / AI Studio 页面尚未加载最新扩展脚本（可能刚安装或重载了扩展），请按 F5 刷新当前页面后重试',
      );
    }
    throw err;
  }
}

function getPlatformNewChatUrl(platform: WebModelPlatform): string {
  return platform === 'aistudio'
    ? 'https://aistudio.google.com/prompts/new_chat'
    : 'https://gemini.google.com/app';
}

function getPlatformUrlPattern(platform: WebModelPlatform): string {
  return platform === 'aistudio'
    ? 'https://aistudio.google.com/*'
    : 'https://gemini.google.com/*';
}

function getPlatformOriginPrefix(platform: WebModelPlatform): string {
  return platform === 'aistudio'
    ? 'https://aistudio.google.com/'
    : 'https://gemini.google.com/';
}

function getPlatformDisplayName(platform: WebModelPlatform): string {
  return platform === 'aistudio' ? 'Google AI Studio' : 'Gemini Web';
}

export function buildBoundConversationUrl(
  platform: WebModelPlatform,
  binding: Pick<ConversationBinding, 'conversationKey' | 'route'>,
  currentTabUrl?: string,
): string | null {
  const key = binding.conversationKey;
  if (!key || key === 'conv:new') {
    return null;
  }
  const origin =
    platform === 'aistudio' ? 'https://aistudio.google.com' : 'https://gemini.google.com';

  if (binding.route && binding.route.startsWith('/')) {
    try {
      const candidate = new URL(binding.route, origin);
      if (candidate.origin === origin) {
        const derived =
          platform === 'aistudio'
            ? deriveAIStudioConversationKey(candidate.pathname, candidate.search)
            : deriveConversationKey(candidate.pathname, candidate.search);
        if (derived === key) {
          return candidate.toString();
        }
      }
    } catch {
      // Fall through to key-based URL synthesis
    }
  }

  let accountPrefix = '';
  if (currentTabUrl) {
    try {
      const parsed = new URL(currentTabUrl);
      const acctMatch = parsed.pathname.match(/^(\/u\/\d+)(?=\/|$)/);
      if (acctMatch?.[1]) {
        accountPrefix = acctMatch[1];
      }
    } catch {
      // Ignore malformed currentTabUrl
    }
  }

  if (platform === 'aistudio') {
    if (key.startsWith('aistudio:prompt:')) {
      const id = key.slice('aistudio:prompt:'.length);
      return id ? `${origin}${accountPrefix}/prompts/${encodeURIComponent(id)}` : null;
    }
    if (key.startsWith('aistudio:app:')) {
      const id = key.slice('aistudio:app:'.length);
      return id ? `${origin}${accountPrefix}/apps/${encodeURIComponent(id)}` : null;
    }
    return null;
  }

  if (key.startsWith('conv:')) {
    const id = key.slice('conv:'.length);
    return id && id !== 'new' ? `${origin}${accountPrefix}/app/${encodeURIComponent(id)}` : null;
  }
  return null;
}

const WORKER_TAB_STAGGER_MS = 900;

const GUARD_STATE_LABELS: Partial<Record<TaskCheckpoint['state'], string>> = {
  BINDING: '正在绑定会话',
  WAIT_AI: '正在等待模型回复',
  PARSE: '正在解析工具调用',
  APPROVAL: '等待安全审批',
  EXECUTE: '正在执行本地工具',
  WAIT_SUBAGENTS: '正在等待并行子代理汇聚',
  WAIT_JOBS: '正在等待后台命令完成',
  CHECKPOINT: '正在保存检查点',
  SEND_RESULT: '有待发送的下一轮结果',
};

export function buildNavigationGuardState(cp: TaskCheckpoint | null): ActiveTaskGuardState {
  if (!cp) return { active: false };
  const isActiveRun = cp.state in GUARD_STATE_LABELS;
  const hasPendingOnPause =
    cp.state === 'PAUSED' && Boolean(cp.pendingOutboundText || cp.pendingApproval);
  if (!isActiveRun && !hasPendingOnPause) {
    return { active: false };
  }
  const runningSubagents = (cp.subagents ?? []).filter(
    (s) => s.status === 'running' || s.status === 'queued' || s.status === 'waiting_approval',
  ).length;
  return {
    active: true,
    conversationKey: cp.binding.conversationKey,
    projectName: cp.projectName,
    round: cp.round,
    stateLabel:
      GUARD_STATE_LABELS[cp.state] ??
      (cp.pendingApproval ? '有待确认的安全审批' : '有暂存的待发送结果'),
    runningSubagents,
    hasPendingResult: Boolean(cp.pendingOutboundText || cp.pendingApproval),
  };
}

class TabMessagingAdapter implements PlatformAdapter {
  private boundTabId: number | null = null;
  private boundPlatform: WebModelPlatform | null = null;
  private preferredPlatform: WebModelPlatform = 'gemini';
  private readonly listeners = new Set<(event: AdapterEvent) => void>();

  constructor(private readonly excludedWorkerTabIds?: ReadonlySet<number>) {}

  setPreferredPlatform(platform: WebModelPlatform): void {
    this.preferredPlatform = platform;
  }

  getPreferredPlatform(): WebModelPlatform {
    return this.boundPlatform ?? this.preferredPlatform;
  }

  setTargetTab(tabId: number | null, platform?: WebModelPlatform): void {
    this.boundTabId = tabId;
    this.boundPlatform = tabId === null ? null : (platform ?? this.preferredPlatform);
  }

  getTargetTab(): number | null {
    return this.boundTabId;
  }

  dispatchFromTrustedTab(
    tabId: number,
    senderDocumentId: string | undefined,
    event: AdapterEvent,
    senderPlatform?: WebModelPlatform,
  ): void {
    if (this.boundTabId !== null && tabId !== this.boundTabId) {
      return;
    }
    if (this.boundTabId === null) {
      if (this.excludedWorkerTabIds?.has(tabId)) {
        return;
      }
      if (senderPlatform && senderPlatform !== this.preferredPlatform) {
        return;
      }
    }
    const patchedSnapshot: ConversationSnapshot =
      event.snapshot.documentId || !senderDocumentId
        ? event.snapshot
        : { ...event.snapshot, documentId: senderDocumentId };
    const patchedEvent: AdapterEvent = { ...event, snapshot: patchedSnapshot } as AdapterEvent;
    for (const cb of this.listeners) {
      cb(patchedEvent);
    }
  }

  async snapshot(): Promise<ConversationSnapshot> {
    const { tabId, platform } = await this.resolveActiveOrBoundTab();
    const msg: BackgroundToContentMessage = { channel: 'gcb:content-cmd', cmd: 'snapshot' };
    const resp = await sendTopFrameContentCmd<{
      ok: boolean;
      snapshot?: ConversationSnapshot;
      error?: string;
    }>(tabId, msg);
    if (!resp?.ok || !resp.snapshot) {
      throw new Error(resp?.error ?? `Failed reading ${getPlatformDisplayName(platform)} page snapshot`);
    }
    return resp.snapshot;
  }

  async send(
    text: string,
    expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
  ): Promise<SendReceipt> {
    const { tabId } = await this.resolveActiveOrBoundTab();
    const msg: BackgroundToContentMessage = {
      channel: 'gcb:content-cmd',
      cmd: 'send',
      text,
      expected,
    };
    const resp = await sendTopFrameContentCmd<{
      ok: boolean;
      receipt?: SendReceipt;
      error?: string;
    }>(tabId, msg);
    if (!resp?.ok || !resp.receipt) {
      return {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: null,
        assistantBaselineKey: null,
        assistantBaselineCount: 0,
        error: {
          code: 'INVALID_PROTOCOL',
          message: resp?.error ?? 'Content script failed submitting message',
        },
      };
    }
    return resp.receipt;
  }

  async stopGeneration(): Promise<void> {
    if (this.boundTabId === null) return;
    const msg: BackgroundToContentMessage = {
      channel: 'gcb:content-cmd',
      cmd: 'stopGeneration',
    };
    await sendTopFrameContentCmd(this.boundTabId, msg).catch(() => undefined);
  }

  observe(listener: (event: AdapterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  markTurnBaseline(_snapshot: ConversationSnapshot): void {}

  async resolveActiveOrBoundTab(
    platformOverride?: WebModelPlatform,
  ): Promise<{ tabId: number; platform: WebModelPlatform }> {
    if (this.boundTabId !== null && !platformOverride) {
      return {
        tabId: this.boundTabId,
        platform: this.boundPlatform ?? this.preferredPlatform,
      };
    }
    const targetPlatform = platformOverride ?? this.preferredPlatform;
    const isEligibleRootTab = (id: number | undefined): id is number =>
      typeof id === 'number' && !this.excludedWorkerTabIds?.has(id);

    const originPrefix = getPlatformOriginPrefix(targetPlatform);
    const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const active = activeTabs.find(
      (t) => isEligibleRootTab(t.id) && (t.url ?? '').startsWith(originPrefix),
    );
    if (active && isEligibleRootTab(active.id)) {
      return { tabId: active.id, platform: targetPlatform };
    }

    const anyMatching = await chrome.tabs.query({ url: getPlatformUrlPattern(targetPlatform) });
    const fallback = anyMatching.find((t) => isEligibleRootTab(t.id));
    if (fallback && isEligibleRootTab(fallback.id)) {
      return { tabId: fallback.id, platform: targetPlatform };
    }

    const label = getPlatformDisplayName(targetPlatform);
    throw new Error(
      `未找到已打开的 ${label} (${originPrefix}) 通道标签页，请点击右上角「${targetPlatform === 'aistudio' ? 'AI Studio' : 'Gemini'} 通道」打开`,
    );
  }

  async resolveActiveOrBoundGeminiTab(): Promise<number> {
    const resolved = await this.resolveActiveOrBoundTab();
    return resolved.tabId;
  }
}

async function waitForModelTabReady(
  adapter: TabMessagingAdapter,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = '模型工作标签页尚未就绪';
  while (Date.now() < deadline) {
    try {
      const snap = await adapter.snapshot();
      if (snap.composerReady !== false) {
        return;
      }
      lastErr = '模型页面输入框尚未挂载完成';
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error(`初始化模型工作标签页超时：${lastErr}`);
}

export default defineBackground({
  type: 'module',
  main() {
    if (chrome.sidePanel?.setPanelBehavior) {
      chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined);
    }

    chrome.runtime.onInstalled.addListener((details) => {
      if (details.reason === 'install') {
        chrome.tabs
          .create({ url: chrome.runtime.getURL('/setup.html') })
          .catch(() => undefined);
      }
    });

    const transport = new NativeTransport();
    const hostClient = new NativeHostClient(transport);
    const store = new IndexedDbCheckpointStore();

    // Registry of background subagent worker tabs (`tabId -> TabMessagingAdapter`)
    // strictly isolated from the Root conversation tab!
    const workerAdaptersByTabId = new Map<number, TabMessagingAdapter>();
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

    const mcpCatalog = new McpCatalogRegistry();
    const tabAdapter = new TabMessagingAdapter(workerTabIdSet);
    const runtime = new AgentRuntime(tabAdapter, hostClient, store, { mcpCatalog });

    let nextWorkerLaunchAtMs = 0;

    const workerPool = new ManagedWorkerTabPool(
      async () => {
        // Stagger simultaneous background tab launches slightly so Gemini Web doesn't receive
        // a burst of brand-new automated conversations in the exact same millisecond.
        const now = Date.now();
        const scheduledAt = Math.max(now, nextWorkerLaunchAtMs);
        nextWorkerLaunchAtMs = scheduledAt + WORKER_TAB_STAGGER_MS;
        if (scheduledAt > now) {
          await new Promise((r) => setTimeout(r, scheduledAt - now));
        }

        const prefs = await loadPreferences();
        const workerPlatform: WebModelPlatform =
          runtime.getCheckpoint()?.platform ?? prefs.preferredPlatform ?? 'gemini';
        const createdTab = await chrome.tabs.create({
          url: getPlatformNewChatUrl(workerPlatform),
          active: false,
        });
        const workerTabId = createdTab.id;
        if (typeof workerTabId !== 'number') {
          throw new Error(`无法创建后台 ${getPlatformDisplayName(workerPlatform)} 工作标签页`);
        }

        // Group background worker tabs tidily together when Chrome supports tabs.group
        if (typeof chrome.tabs?.group === 'function') {
          try {
            workerTabGroupId = await chrome.tabs.group(
              workerTabGroupId !== undefined
                ? { tabIds: [workerTabId], groupId: workerTabGroupId }
                : { tabIds: [workerTabId] },
            );
          } catch {
            workerTabGroupId = undefined;
          }
        }

        const workerAdapter = new TabMessagingAdapter();
        workerAdapter.setPreferredPlatform(workerPlatform);
        workerAdapter.setTargetTab(workerTabId, workerPlatform);
        workerAdaptersByTabId.set(workerTabId, workerAdapter);

        try {
          await waitForModelTabReady(workerAdapter);
          await sendTopFrameContentCmd(workerTabId, {
            channel: 'gcb:content-cmd',
            cmd: 'suppressLauncher',
            suppressed: true,
          }).catch(() => undefined);
        } catch (err) {
          workerAdaptersByTabId.delete(workerTabId);
          await chrome.tabs.remove(workerTabId).catch(() => undefined);
          throw err;
        }

        return {
          tabId: workerTabId,
          adapter: workerAdapter,
          destroy: async () => {
            workerAdaptersByTabId.delete(workerTabId);
            if (workerAdaptersByTabId.size === 0) {
              workerTabGroupId = undefined;
            }
            await chrome.tabs.remove(workerTabId).catch(() => undefined);
          },
        };
      },
      DEFAULT_WORKER_CONCURRENCY,
      () => {
        runtime.syncSubagentSnapshot();
      },
    );

    void loadPreferences().then((prefs) => {
      workerPool.setMaxConcurrency(prefs.maxConcurrentWorkers ?? DEFAULT_WORKER_CONCURRENCY);
      tabAdapter.setPreferredPlatform(prefs.preferredPlatform ?? 'gemini');
    });

    const orchestrator = new SubagentOrchestrator(hostClient, workerPool, {
      onStateChanged: () => {
        runtime.syncSubagentSnapshot();
      },
      pushRootMailbox: (notification) => {
        runtime.pushMailboxNotification(notification);
      },
      mcpCatalog,
    });
    runtime.attachOrchestrator(orchestrator);

    let lastGuardedTabId: number | null = null;
    let lastGuardPayload = '';

    function syncNavigationGuard(cp: TaskCheckpoint | null, force = false): void {
      const nextGuard = buildNavigationGuardState(cp);
      const nextTabId =
        nextGuard.active && cp && !workerAdaptersByTabId.has(cp.binding.tabId)
          ? cp.binding.tabId
          : null;
      const serialized = JSON.stringify(nextGuard);

      if (lastGuardedTabId !== null && lastGuardedTabId !== nextTabId) {
        const prevTab = lastGuardedTabId;
        lastGuardedTabId = null;
        lastGuardPayload = '';
        void sendTopFrameContentCmd(prevTab, {
          channel: 'gcb:content-cmd',
          cmd: 'setNavigationGuard',
          guard: { active: false },
        }).catch(() => undefined);
      }

      if (nextTabId === null) {
        return;
      }
      if (!force && lastGuardedTabId === nextTabId && lastGuardPayload === serialized) {
        return;
      }
      lastGuardedTabId = nextTabId;
      lastGuardPayload = serialized;
      void sendTopFrameContentCmd(nextTabId, {
        channel: 'gcb:content-cmd',
        cmd: 'setNavigationGuard',
        guard: nextGuard,
      }).catch(() => undefined);
    }

    chrome.tabs.onRemoved?.addListener((closedTabId) => {
      const wasWorker = workerAdaptersByTabId.delete(closedTabId);
      if (workerAdaptersByTabId.size === 0) {
        workerTabGroupId = undefined;
      }
      if (wasWorker) {
        void orchestrator.handleWorkerTabClosed(closedTabId);
      }
      if (lastGuardedTabId === closedTabId) {
        lastGuardedTabId = null;
        lastGuardPayload = '';
      }
      if (tabAdapter.getTargetTab() === closedTabId) {
        tabAdapter.setTargetTab(null);
      }
      const pendingSync = deferredSyncTimers.get(closedTabId);
      if (pendingSync) {
        clearTimeout(pendingSync);
        deferredSyncTimers.delete(closedTabId);
      }
    });

    chrome.tabs.onUpdated?.addListener((updatedTabId, changeInfo) => {
      if (workerAdaptersByTabId.has(updatedTabId)) {
        return;
      }
      if (changeInfo.status === 'complete') {
        const cp = runtime.getCheckpoint();
        if (cp && cp.binding.tabId === updatedTabId) {
          syncNavigationGuard(cp, true);
        }
        const isTrackedForSync =
          uiPorts.size > 0 &&
          (tabAdapter.getTargetTab() === updatedTabId ||
            Array.from(portHostTabs.values()).some((h) => h.tabId === updatedTabId));
        if (isTrackedForSync) {
          void chrome.tabs
            .get(updatedTabId)
            .then((tabInfo) => {
              const p = detectPlatformFromUrl(tabInfo?.url);
              if (p) {
                return syncTabConversationHistory(
                  { tabId: updatedTabId, platform: p },
                  { retryIfEmpty: true },
                );
              }
              return undefined;
            })
            .catch(() => undefined);
        }
      }
      if (!changeInfo.url || uiPorts.size === 0) {
        return;
      }
      const isTrackedHost =
        tabAdapter.getTargetTab() === updatedTabId ||
        Array.from(portHostTabs.values()).some((h) => h.tabId === updatedTabId);
      if (isTrackedHost) {
        void broadcastDashboardState();
      }
    });

    chrome.tabs.onActivated?.addListener((activeInfo) => {
      if (uiPorts.size === 0 || workerAdaptersByTabId.has(activeInfo.tabId)) {
        return;
      }
      const cp = runtime.getCheckpoint();
      if (cp && (isActiveAgentState(cp.state) || cp.state === 'PAUSED')) {
        return;
      }
      void chrome.tabs
        .get(activeInfo.tabId)
        .then(async (tabInfo) => {
          const p = detectPlatformFromUrl(tabInfo?.url);
          if (!p) return;
          tabAdapter.setTargetTab(activeInfo.tabId, p);
          await syncTabConversationHistory({ tabId: activeInfo.tabId, platform: p });
          await broadcastDashboardState();
        })
        .catch(() => undefined);
    });

    let hostConnected = false;
    let hostError: string | null = null;
    let hostInfo: HostHelloInfo | null = null;
    let outputFilter: OutputFilterSnapshot | null = null;
    let workspaces: WorkspaceSummary[] = [];
    let mcpHub: McpHubSnapshot = mcpCatalog.getSnapshot();
    let mcpImportCandidates: McpImportCandidate[] = [];
    const uiPorts = new Set<chrome.runtime.Port>();
    const portHostTabs = new Map<
      chrome.runtime.Port,
      { tabId: number; platform: WebModelPlatform }
    >();
    let uiDisconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let reloadingForBoundResume = false;
    let suppressedAutoSyncKey: string | null = null;
    let syncInFlight: Promise<TaskCheckpoint | null> | null = null;
    const deferredSyncTimers = new Map<number, ReturnType<typeof setTimeout>>();
    let cachedRecentSessions: SessionThreadSummary[] | undefined;
    let recentSessionsDirty = true;
    let lastRecentCacheSig = '';

    async function getRecentSessionsCached(
      activeCp: TaskCheckpoint | null,
    ): Promise<SessionThreadSummary[] | undefined> {
      const sig = activeCp
        ? `${activeCp.sessionId}|${activeCp.binding.conversationKey}|${activeCp.state}|${activeCp.round}|${activeCp.mergedSessionIds?.length ?? 0}`
        : 'none';
      if (!recentSessionsDirty && sig === lastRecentCacheSig) {
        return cachedRecentSessions;
      }
      try {
        const allSaved = await store.listCheckpoints();
        cachedRecentSessions = summarizeRecentSessions(allSaved, 12);
        recentSessionsDirty = false;
        lastRecentCacheSig = sig;
      } catch {
        // Keep last good list on transient IDB error
      }
      return cachedRecentSessions;
    }

    async function syncTabConversationHistory(
      target: { tabId: number; platform: WebModelPlatform } | null | undefined,
      opts: { retryIfEmpty?: boolean; ignoreSuppression?: boolean } = {},
    ): Promise<TaskCheckpoint | null> {
      await recoveryReady;
      const curCp = runtime.getCheckpoint();
      if (curCp && isActiveAgentState(curCp.state)) {
        return curCp;
      }
      const resolved =
        target ??
        (await resolveActiveModelTabAnyPlatform()) ??
        (tabAdapter.getTargetTab() !== null && !workerAdaptersByTabId.has(tabAdapter.getTargetTab()!)
          ? {
              tabId: tabAdapter.getTargetTab()!,
              platform: tabAdapter.getPreferredPlatform(),
            }
          : null);
      if (!resolved || workerAdaptersByTabId.has(resolved.tabId)) {
        return runtime.getCheckpoint();
      }

      const run = async (): Promise<TaskCheckpoint | null> => {
        const snapResp = await sendTopFrameContentCmd<{
          ok: boolean;
          snapshot?: ConversationSnapshot;
        }>(resolved.tabId, { channel: 'gcb:content-cmd', cmd: 'snapshot' }).catch(() => null);
        if (!snapResp?.ok || !snapResp.snapshot) {
          return runtime.getCheckpoint();
        }
        const snap = snapResp.snapshot;
        const compositeKey = `${resolved.platform}::${snap.conversationKey}`;
        if (!opts.ignoreSuppression && suppressedAutoSyncKey) {
          if (suppressedAutoSyncKey === compositeKey) {
            return runtime.getCheckpoint();
          }
          // User moved to another conversation -> lift suppression automatically
          suppressedAutoSyncKey = null;
        }

        let transcript: ConversationTranscript | null = null;
        if (snap.conversationKey !== 'conv:new') {
          const trResp = await sendTopFrameContentCmd<{
            ok: boolean;
            transcript?: ConversationTranscript;
          }>(resolved.tabId, { channel: 'gcb:content-cmd', cmd: 'readTranscript' }).catch(
            () => null,
          );
          if (trResp?.ok && trResp.transcript) {
            transcript = trResp.transcript;
          }
        }

        const prefs = await loadPreferences();
        const wsId = prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? '';
        const wsName =
          workspaces.find((w) => w.workspaceId === wsId)?.name ??
          workspaces[0]?.name ??
          '当前项目';

        const synced = await runtime.syncConversationHistory({
          platform: resolved.platform,
          conversationKey: snap.conversationKey,
          tabId: resolved.tabId,
          documentId: snap.documentId,
          route: snap.route,
          workspaceId: wsId,
          projectName: wsName,
          os: hostInfo?.os ?? 'windows',
          mode: prefs.mode,
          autoSend: prefs.autoSend,
          agentAllowedCommands: prefs.agentAllowedCommands,
          transcript,
        });

        // Gemini/AI Studio SPAs often update the URL before hydrating historical message DOM.
        // Schedule a single delayed retry when opening a non-new conversation with 0 turns yet.
        if (
          opts.retryIfEmpty &&
          snap.conversationKey !== 'conv:new' &&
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

      const chained = (syncInFlight ?? Promise.resolve(null)).then(run, run);
      syncInFlight = chained;
      try {
        return await chained;
      } finally {
        if (syncInFlight === chained) {
          syncInFlight = null;
        }
      }
    }

    runtime.setUiPanelConnected(false);

    async function refreshHostConnection(): Promise<void> {
      try {
        hostInfo = await hostClient.hello();
        outputFilter =
          hostInfo.outputFilter ??
          (await hostClient.getOutputFilterConfig().catch(() => null));
        workspaces = await hostClient.listWorkspaces();
        const prefs = await loadPreferences();
        tabAdapter.setPreferredPlatform(prefs.preferredPlatform ?? 'gemini');
        const wsId = prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null;
        try {
          mcpHub = await hostClient.listMcpServers(wsId);
          mcpCatalog.updateSnapshot(mcpHub);
        } catch {
          // Keep existing snapshot if MCP refresh fails
        }
        hostConnected = true;
        hostError = null;
      } catch (err) {
        hostConnected = false;
        hostInfo = null;
        hostError = err instanceof Error ? err.message : String(err);
      }
      await broadcastDashboardState();
    }

    hostClient.onDisconnect((reason) => {
      hostConnected = false;
      hostError = reason;
      void broadcastDashboardState();
    });

    runtime.subscribe((cp) => {
      if (typeof chrome !== 'undefined' && chrome.action?.setBadgeText) {
        const badge = deriveBadgeForCheckpoint(cp);
        chrome.action.setBadgeText({ text: badge.text }).catch(() => undefined);
        if (badge.text && chrome.action.setBadgeBackgroundColor) {
          chrome.action.setBadgeBackgroundColor({ color: badge.color }).catch(() => undefined);
        }
      }
      syncNavigationGuard(cp);
      void broadcastDashboardState();
    });

    const recoveryReady = runtime.recover().catch(() => null);

    async function findOrCreatePlatformTab(
      targetPlatform: WebModelPlatform,
      activateTab = false,
    ): Promise<number> {
      const existingTabs = await chrome.tabs.query({
        url: getPlatformUrlPattern(targetPlatform),
      });
      const reusable = existingTabs.find(
        (t) => typeof t.id === 'number' && !workerAdaptersByTabId.has(t.id),
      );
      if (reusable && typeof reusable.id === 'number') {
        if (activateTab) {
          await chrome.tabs.update(reusable.id, { active: true }).catch(() => undefined);
        }
        return reusable.id;
      }

      const created = await chrome.tabs.create({
        url: getPlatformNewChatUrl(targetPlatform),
        active: activateTab,
      });
      if (typeof created.id !== 'number') {
        throw new Error(`无法打开 ${getPlatformDisplayName(targetPlatform)} 标签页`);
      }
      return created.id;
    }

    async function resolveActiveModelTabAnyPlatform(): Promise<{
      tabId: number;
      platform: WebModelPlatform;
    } | null> {
      const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
      for (const t of activeTabs) {
        if (typeof t.id !== 'number' || workerAdaptersByTabId.has(t.id)) continue;
        const p = detectPlatformFromUrl(t.url);
        if (p) return { tabId: t.id, platform: p };
      }
      return null;
    }

    async function buildDashboardState(
      preferredHostTab?: { tabId: number; platform: WebModelPlatform } | null,
    ): Promise<BridgeDashboardState> {
      const preferences = await loadPreferences();
      const targetPlatform = preferredHostTab?.platform ?? preferences.preferredPlatform ?? 'gemini';
      tabAdapter.setPreferredPlatform(preferences.preferredPlatform ?? 'gemini');

      const cp = runtime.getCheckpoint();
      const isRunBound = Boolean(
        cp &&
          ['BINDING', 'WAIT_AI', 'PARSE', 'APPROVAL', 'EXECUTE', 'WAIT_SUBAGENTS', 'WAIT_JOBS', 'CHECKPOINT', 'SEND_RESULT'].includes(
            cp.state,
          ),
      );

      let activeTabGemini: BridgeDashboardState['activeTabGemini'] = null;
      let inPageWorkbenchMode: InPageWorkbenchMode | undefined;
      try {
        const resolved = preferredHostTab
          ? preferredHostTab
          : isRunBound
            ? await tabAdapter.resolveActiveOrBoundTab()
            : (await resolveActiveModelTabAnyPlatform()) ??
              (await tabAdapter.resolveActiveOrBoundTab(targetPlatform));
        const resp = await sendTopFrameContentCmd<{
          ok: boolean;
          snapshot?: ConversationSnapshot;
        }>(resolved.tabId, { channel: 'gcb:content-cmd', cmd: 'snapshot' });
        if (resp?.ok && resp.snapshot) {
          const boundTab = tabAdapter.getTargetTab();
          activeTabGemini = {
            tabId: resolved.tabId,
            platform: resolved.platform,
            conversationKey: resp.snapshot.conversationKey,
            documentId: resp.snapshot.documentId,
            generating: resp.snapshot.generating,
            hasDraft: resp.snapshot.draft.length > 0,
            hasUnsentCurrentRoundDraft: Boolean(
              cp &&
                !cp.pendingOutboundText &&
                !resp.snapshot.generating &&
                resp.snapshot.conversationKey === cp.binding.conversationKey &&
                isUnsentGcbDraftForRound(resp.snapshot.draft, {
                  sessionId: cp.sessionId,
                  requestId: cp.requestId,
                  round: cp.round,
                }),
            ),
            nativeConfirmationPending: resp.snapshot.nativeConfirmationPending ?? null,
            boundToCurrentTab: Boolean(
              preferredHostTab ||
                (boundTab !== null && boundTab === resolved.tabId) ||
                (cp && cp.binding.tabId === resolved.tabId),
            ),
          };
        }
        if (preferredHostTab) {
          const modeResp = await sendTopFrameContentCmd<{
            ok: boolean;
            mode?: InPageWorkbenchMode;
          }>(resolved.tabId, { channel: 'gcb:content-cmd', cmd: 'getWorkbenchMode' }).catch(
            () => null,
          );
          if (modeResp?.ok && modeResp.mode) {
            inPageWorkbenchMode = modeResp.mode;
          }
        }
      } catch {
        activeTabGemini = null;
      }

      const recentSessions = await getRecentSessionsCached(cp);

      return {
        hostConnected,
        hostError,
        hostInfo,
        outputFilter,
        workspaces,
        preferences,
        mcpHub: mcpCatalog.getSnapshot(),
        mcpImportCandidates,
        activeTabGemini,
        inPageWorkbenchMode,
        checkpoint: cp,
        recentSessions,
      };
    }

    async function broadcastDashboardState(): Promise<void> {
      if (uiPorts.size === 0) return;
      let sharedState: BridgeDashboardState | null = null;
      const hostStateCache = new Map<number, BridgeDashboardState>();
      for (const port of Array.from(uiPorts)) {
        try {
          const hostTab = portHostTabs.get(port);
          let stateToSend: BridgeDashboardState;
          if (hostTab) {
            const cached = hostStateCache.get(hostTab.tabId);
            if (cached) {
              stateToSend = cached;
            } else {
              stateToSend = await buildDashboardState(hostTab);
              hostStateCache.set(hostTab.tabId, stateToSend);
            }
          } else {
            if (!sharedState) {
              sharedState = await buildDashboardState();
            }
            stateToSend = sharedState;
          }
          port.postMessage({ channel: 'gcb:dashboard-state', state: stateToSend });
        } catch {
          uiPorts.delete(port);
          portHostTabs.delete(port);
        }
      }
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
        const cp = runtime.getCheckpoint();
        const isActiveRun = Boolean(
          cp &&
            ['BINDING', 'WAIT_AI', 'PARSE', 'APPROVAL', 'EXECUTE', 'WAIT_SUBAGENTS', 'WAIT_JOBS', 'CHECKPOINT', 'SEND_RESULT'].includes(
              cp.state,
            ),
        );
        if (!isActiveRun) {
          tabAdapter.setTargetTab(embeddedHost.tabId, embeddedHost.platform);
        }
      }
      runtime.setUiPanelConnected(true);
      syncNavigationGuard(runtime.getCheckpoint(), true);
      void recoveryReady.then(async () => {
        syncNavigationGuard(runtime.getCheckpoint(), true);
        await refreshHostConnection();
        await syncTabConversationHistory(embeddedHost, { retryIfEmpty: true });
        await broadcastDashboardState();
      });

      port.onMessage.addListener((raw: unknown) => {
        if (raw && typeof raw === 'object' && (raw as { channel?: string }).channel === 'gcb:ping') {
          try {
            port.postMessage({ channel: 'gcb:pong', ts: Date.now() });
          } catch {
            // ignore
          }
        }
      });

      port.onDisconnect.addListener(() => {
        uiPorts.delete(port);
        portHostTabs.delete(port);
        if (uiPorts.size === 0) {
          // Debounce disconnect briefly so Side Panel <-> in-page switch or port reconnect never pauses mid-turn!
          if (uiDisconnectTimer) clearTimeout(uiDisconnectTimer);
          uiDisconnectTimer = setTimeout(() => {
            uiDisconnectTimer = null;
            if (uiPorts.size === 0 && !reloadingForBoundResume) {
              runtime.setUiPanelConnected(false);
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
        const msg = raw as ContentToBackgroundMessage;
        const workerTarget = workerAdaptersByTabId.get(sender.tab.id);
        if (workerTarget) {
          workerTarget.dispatchFromTrustedTab(
            sender.tab.id,
            sender.documentId,
            msg.event,
            senderPlatform,
          );
        } else {
          tabAdapter.dispatchFromTrustedTab(
            sender.tab.id,
            sender.documentId,
            msg.event,
            senderPlatform,
          );
          if (msg.event.type === 'route_changed' && uiPorts.size > 0) {
            void syncTabConversationHistory(
              { tabId: sender.tab.id, platform: senderPlatform },
              { retryIfEmpty: true },
            ).finally(() => {
              void broadcastDashboardState();
            });
          }
        }
        return false;
      }

      if (channel === 'gcb:ui-action') {
        if (!isTrustedExtensionUiSender(sender)) {
          sendResponse({ ok: false, error: 'Untrusted UI action sender rejected' });
          return false;
        }

        const msg = raw as SidePanelActionMessage;
        const senderHostTab = resolveEmbeddedHostModelTab(sender);
        void (async () => {
          try {
            await recoveryReady;
            switch (msg.action) {
              case 'getState': {
                sendResponse({ ok: true, state: await buildDashboardState(senderHostTab) });
                break;
              }
              case 'openSetupPage': {
                await chrome.tabs.create({ url: chrome.runtime.getURL('/setup.html') });
                sendResponse({ ok: true, state: await buildDashboardState(senderHostTab) });
                break;
              }
              case 'openActivityPage': {
                await chrome.tabs.create({ url: chrome.runtime.getURL('/activity.html') });
                sendResponse({ ok: true, state: await buildDashboardState(senderHostTab) });
                break;
              }
              case 'openWorkbenchPage': {
                if (msg.standalone) {
                  await chrome.tabs.create({ url: chrome.runtime.getURL('/workbench.html') });
                  sendResponse({ ok: true, state: await buildDashboardState(senderHostTab) });
                  break;
                }
                const prefs = await loadPreferences();
                const fallbackPlatform = prefs.preferredPlatform ?? 'gemini';
                let target = senderHostTab ?? (await resolveActiveModelTabAnyPlatform());
                if (!target) {
                  const boundId = tabAdapter.getTargetTab();
                  if (boundId !== null && !workerAdaptersByTabId.has(boundId)) {
                    const tabInfo = await chrome.tabs.get(boundId).catch(() => null);
                    const p = detectPlatformFromUrl(tabInfo?.url);
                    if (tabInfo?.id && p) {
                      target = { tabId: tabInfo.id, platform: p };
                    }
                  }
                }
                if (!target) {
                  const tabId = await findOrCreatePlatformTab(fallbackPlatform, true);
                  target = { tabId, platform: fallbackPlatform };
                } else {
                  await chrome.tabs.update(target.tabId, { active: true }).catch(() => undefined);
                }

                const probe = new TabMessagingAdapter();
                probe.setPreferredPlatform(target.platform);
                probe.setTargetTab(target.tabId, target.platform);
                await waitForModelTabReady(probe, 10_000);

                const cp = runtime.getCheckpoint();
                const isActiveRun = Boolean(
                  cp &&
                    ['BINDING', 'WAIT_AI', 'PARSE', 'APPROVAL', 'EXECUTE', 'WAIT_SUBAGENTS', 'WAIT_JOBS', 'CHECKPOINT', 'SEND_RESULT'].includes(
                      cp.state,
                    ),
                );
                if (!isActiveRun) {
                  tabAdapter.setTargetTab(target.tabId, target.platform);
                }

                await sendTopFrameContentCmd(target.tabId, {
                  channel: 'gcb:content-cmd',
                  cmd: 'setWorkbenchMode',
                  mode: msg.mode ?? 'full',
                });
                sendResponse({ ok: true, state: await buildDashboardState(target) });
                break;
              }
              case 'setInPageWorkbenchMode': {
                const target =
                  senderHostTab ??
                  (await resolveActiveModelTabAnyPlatform()) ??
                  (tabAdapter.getTargetTab() !== null
                    ? {
                        tabId: tabAdapter.getTargetTab()!,
                        platform: tabAdapter.getPreferredPlatform(),
                      }
                    : null);
                if (!target) {
                  throw new Error('未找到可切换页内工作台的 Gemini / AI Studio 标签页');
                }
                await sendTopFrameContentCmd(target.tabId, {
                  channel: 'gcb:content-cmd',
                  cmd: 'setWorkbenchMode',
                  mode: msg.mode,
                });
                const nextState = await buildDashboardState(senderHostTab ?? target);
                await broadcastDashboardState();
                sendResponse({ ok: true, state: nextState });
                break;
              }
              case 'bindCurrentTab': {
                const target = senderHostTab ?? (await resolveActiveModelTabAnyPlatform());
                if (!target) {
                  throw new Error('请先切到一个已打开的 Gemini 或 Google AI Studio 页面');
                }
                suppressedAutoSyncKey = null;
                tabAdapter.setPreferredPlatform(target.platform);
                tabAdapter.setTargetTab(target.tabId, target.platform);
                await savePreferences({ preferredPlatform: target.platform });
                await syncTabConversationHistory(target, {
                  retryIfEmpty: true,
                  ignoreSuppression: true,
                });
                const nextState = await buildDashboardState(target);
                await broadcastDashboardState();
                sendResponse({ ok: true, state: nextState });
                break;
              }
              case 'focusGeminiTab': {
                if (
                  senderHostTab &&
                  (typeof msg.tabId !== 'number' || msg.tabId === senderHostTab.tabId) &&
                  (!msg.platform || msg.platform === senderHostTab.platform)
                ) {
                  // Inside the in-page workbench: toggle split view so user directly interacts with the page underneath!
                  const cur = await sendTopFrameContentCmd<{
                    ok: boolean;
                    mode?: InPageWorkbenchMode;
                  }>(senderHostTab.tabId, {
                    channel: 'gcb:content-cmd',
                    cmd: 'getWorkbenchMode',
                  }).catch(() => null);
                  const nextMode: InPageWorkbenchMode = cur?.mode === 'split' ? 'hidden' : 'split';
                  await sendTopFrameContentCmd(senderHostTab.tabId, {
                    channel: 'gcb:content-cmd',
                    cmd: 'setWorkbenchMode',
                    mode: nextMode,
                  });
                  sendResponse({ ok: true, state: await buildDashboardState(senderHostTab) });
                  break;
                }
                if (typeof msg.tabId === 'number') {
                  await chrome.tabs.update(msg.tabId, { active: true }).catch(() => undefined);
                } else {
                  const prefs = await loadPreferences();
                  const targetPlatform = msg.platform ?? prefs.preferredPlatform ?? 'gemini';
                  await findOrCreatePlatformTab(targetPlatform, true);
                }
                sendResponse({ ok: true, state: await buildDashboardState(senderHostTab) });
                break;
              }
              case 'failoverPlatform': {
                const targetPlatform = msg.targetPlatform;
                const prefs = await savePreferences({ preferredPlatform: targetPlatform });
                tabAdapter.setPreferredPlatform(targetPlatform);

                const prevCp = runtime.getCheckpoint();
                const handoff = prevCp ? runtime.buildCompactionHandoff() : '';
                const inheritedModifiedFiles = prevCp ? [...prevCp.modifiedFiles] : [];
                const inheritedTestStatus = prevCp?.testStatus ?? 'not_run';
                const wsId =
                  prevCp?.binding.workspaceId ??
                  prefs.selectedWorkspaceId ??
                  workspaces[0]?.workspaceId;

                if (prevCp && prevCp.state !== 'IDLE' && prevCp.state !== 'COMPLETED') {
                  await runtime.stop();
                }

                const targetTabId = await findOrCreatePlatformTab(targetPlatform, false);
                const probeAdapter = new TabMessagingAdapter();
                probeAdapter.setPreferredPlatform(targetPlatform);
                probeAdapter.setTargetTab(targetTabId, targetPlatform);
                await waitForModelTabReady(probeAdapter);

                tabAdapter.setTargetTab(targetTabId, targetPlatform);

                if (prevCp && wsId && handoff) {
                  await runtime.startTask({
                    tabId: targetTabId,
                    workspaceId: wsId,
                    userTask: handoff,
                    mode: prefs.mode,
                    autoSend: prefs.autoSend,
                    agentAllowedCommands: prefs.agentAllowedCommands,
                    platform: targetPlatform,
                    inheritedModifiedFiles,
                    inheritedTestStatus,
                  });
                }

                const state = await buildDashboardState();
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'updateOutputFilter': {
                outputFilter = await hostClient.setOutputFilterConfig(msg.patch);
                if (hostInfo) {
                  hostInfo = { ...hostInfo, outputFilter };
                }
                const state = await buildDashboardState();
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'enqueueSteering': {
                await runtime.enqueueSteering(msg.instruction);
                sendResponse({ ok: true, state: await buildDashboardState() });
                break;
              }
              case 'steerSubagent': {
                await runtime.steerSubagent(msg.subagentId, msg.instruction);
                sendResponse({ ok: true, state: await buildDashboardState() });
                break;
              }
              case 'stopSubagent': {
                await runtime.stopSubagent(msg.subagentId);
                sendResponse({ ok: true, state: await buildDashboardState() });
                break;
              }
              case 'applySubagentWorktree': {
                const appliedFiles = await runtime.applySubagentWorktree(msg.subagentId);
                sendResponse({ ok: true, appliedFiles, state: await buildDashboardState() });
                break;
              }
              case 'discardSubagentWorktree': {
                await runtime.discardSubagentWorktree(msg.subagentId);
                sendResponse({ ok: true, state: await buildDashboardState() });
                break;
              }
              case 'stopBackgroundJob': {
                await runtime.stopBackgroundJob(msg.jobId);
                sendResponse({ ok: true, state: await buildDashboardState() });
                break;
              }
              case 'requestCompaction': {
                const handoff = runtime.buildCompactionHandoff();
                sendResponse({ ok: true, handoff });
                break;
              }
              case 'restoreLatestCheckpoint': {
                const cp = runtime.getCheckpoint();
                if (!cp) throw new Error('当前无活动会话可回滚');
                const cps = await hostClient.listCheckpoints(cp.sessionId);
                const latest = cps[cps.length - 1];
                if (!latest) throw new Error('当前会话暂无可回滚的文件快照');
                const res = await hostClient.restoreCheckpoint({
                  sessionId: cp.sessionId,
                  workspaceId: cp.binding.workspaceId,
                  checkpointId: latest.checkpointId,
                });
                sendResponse({ ok: true, restoredFiles: res.restoredFiles, state: await buildDashboardState() });
                break;
              }
              case 'checkConnection': {
                await refreshHostConnection();
                sendResponse({ ok: true, state: await buildDashboardState() });
                break;
              }
              case 'pickWorkspace': {
                const ws = await hostClient.pickWorkspace(true);
                workspaces = await hostClient.listWorkspaces();
                await savePreferences({ selectedWorkspaceId: ws.workspaceId });
                hostConnected = true;
                hostError = null;
                const state = await buildDashboardState();
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'selectWorkspace': {
                await savePreferences({ selectedWorkspaceId: msg.workspaceId });
                try {
                  mcpHub = await hostClient.listMcpServers(msg.workspaceId);
                  mcpCatalog.updateSnapshot(mcpHub);
                } catch {
                  // ignore
                }
                const state = await buildDashboardState();
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'revokeWorkspace': {
                await hostClient.revokeWorkspace(msg.workspaceId);
                workspaces = await hostClient.listWorkspaces();
                const prefs = await loadPreferences();
                if (prefs.selectedWorkspaceId === msg.workspaceId) {
                  await savePreferences({
                    selectedWorkspaceId: workspaces[0]?.workspaceId ?? null,
                  });
                }
                const state = await buildDashboardState();
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'refreshMcpHub': {
                const prefs = await loadPreferences();
                const wsId = prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null;
                mcpHub = await hostClient.refreshMcpTools(wsId);
                mcpCatalog.updateSnapshot(mcpHub);
                const state = await buildDashboardState();
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'scanMcpImports': {
                mcpImportCandidates = await hostClient.listMcpImportCandidates();
                const state = await buildDashboardState();
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'importMcpJson': {
                const prefs = await loadPreferences();
                const wsId = prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null;
                mcpHub = await hostClient.importMcpJson(msg.jsonText, wsId);
                mcpCatalog.updateSnapshot(mcpHub);
                const state = await buildDashboardState();
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'toggleMcpServer': {
                const prefs = await loadPreferences();
                const wsId = prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null;
                mcpHub = await hostClient.toggleMcpServer(msg.serverId, msg.enabled, wsId);
                mcpCatalog.updateSnapshot(mcpHub);
                const state = await buildDashboardState();
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'removeMcpServer': {
                const prefs = await loadPreferences();
                const wsId = prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null;
                mcpHub = await hostClient.removeMcpServer(msg.serverId, wsId);
                mcpCatalog.updateSnapshot(mcpHub);
                const state = await buildDashboardState();
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'updateMcpToolPolicy': {
                const prefs = await loadPreferences();
                const wsId = prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null;
                mcpHub = await hostClient.updateMcpToolPolicy({
                  serverId: msg.serverId,
                  toolName: msg.toolName,
                  enabled: msg.enabled,
                  readOnlyOverride: msg.readOnlyOverride,
                  workspaceId: wsId,
                });
                mcpCatalog.updateSnapshot(mcpHub);
                const state = await buildDashboardState();
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'setProjectMcpTrust': {
                mcpHub = await hostClient.setProjectMcpTrust(msg.workspaceId, msg.trusted);
                mcpCatalog.updateSnapshot(mcpHub);
                const state = await buildDashboardState();
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'updatePreferences': {
                const updated = await savePreferences(msg.patch);
                workerPool.setMaxConcurrency(updated.maxConcurrentWorkers ?? DEFAULT_WORKER_CONCURRENCY);
                if (msg.patch.preferredPlatform) {
                  tabAdapter.setPreferredPlatform(msg.patch.preferredPlatform);
                  const cp = runtime.getCheckpoint();
                  const isActive =
                    cp &&
                    ['BINDING', 'WAIT_AI', 'PARSE', 'APPROVAL', 'EXECUTE', 'WAIT_SUBAGENTS', 'WAIT_JOBS', 'CHECKPOINT', 'SEND_RESULT'].includes(
                      cp.state,
                    );
                  if (!isActive) {
                    tabAdapter.setTargetTab(null);
                  }
                }
                await runtime.setPreferences({
                  mode: updated.mode,
                  autoSend: updated.autoSend,
                });
                const state = await buildDashboardState();
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'startTask': {
                const prefs = await loadPreferences();
                workerPool.setMaxConcurrency(prefs.maxConcurrentWorkers ?? DEFAULT_WORKER_CONCURRENCY);
                const wsId = prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId;
                if (!wsId) {
                  throw new Error('请先点击「+ 授权」选择并授权一个本地项目目录');
                }

                let targetTabId: number;
                let targetPlatform: WebModelPlatform;

                if (senderHostTab && !workerAdaptersByTabId.has(senderHostTab.tabId)) {
                  // Deterministic same-tab binding when launched from the in-page workbench!
                  targetTabId = senderHostTab.tabId;
                  targetPlatform = senderHostTab.platform;
                  if (prefs.preferredPlatform !== targetPlatform) {
                    await savePreferences({ preferredPlatform: targetPlatform });
                  }
                } else {
                  const activeModel = await resolveActiveModelTabAnyPlatform();
                  if (activeModel) {
                    targetTabId = activeModel.tabId;
                    targetPlatform = activeModel.platform;
                  } else {
                    targetPlatform = prefs.preferredPlatform ?? 'gemini';
                    tabAdapter.setPreferredPlatform(targetPlatform);
                    tabAdapter.setTargetTab(null);
                    try {
                      const resolved = await tabAdapter.resolveActiveOrBoundTab(targetPlatform);
                      targetTabId = resolved.tabId;
                    } catch {
                      targetTabId = await findOrCreatePlatformTab(targetPlatform, false);
                      const probe = new TabMessagingAdapter();
                      probe.setPreferredPlatform(targetPlatform);
                      probe.setTargetTab(targetTabId, targetPlatform);
                      await waitForModelTabReady(probe);
                    }
                  }
                }

                tabAdapter.setPreferredPlatform(targetPlatform);
                tabAdapter.setTargetTab(targetTabId, targetPlatform);

                // Never wipe/reset history to R1 when sending into an existing conversation thread
                // (e.g. reopened in a new tab after browser restart), unless forceNewSession was requested.
                let continuedExisting = false;
                if (!msg.forceNewSession) {
                  const preSnap = await tabAdapter.snapshot().catch(() => null);
                  const convKey = preSnap?.conversationKey ?? 'conv:new';
                  const compositeKey = `${targetPlatform}::${convKey}`;
                  if (convKey !== 'conv:new' && suppressedAutoSyncKey !== compositeKey) {
                    await syncTabConversationHistory(
                      { tabId: targetTabId, platform: targetPlatform },
                      { retryIfEmpty: false },
                    );
                    const syncedCp = runtime.getCheckpoint();
                    const canAutoContinue = Boolean(
                      syncedCp &&
                        !isActiveAgentState(syncedCp.state) &&
                        (syncedCp.state === 'COMPLETED' ||
                          (syncedCp.state === 'PAUSED' &&
                            !syncedCp.pendingOutboundText &&
                            !syncedCp.pendingApproval &&
                            !syncedCp.routeMismatchPaused)) &&
                        (syncedCp.platform ?? 'gemini') === targetPlatform &&
                        syncedCp.binding.conversationKey === convKey &&
                        (!syncedCp.binding.workspaceId || syncedCp.binding.workspaceId === wsId),
                    );
                    if (canAutoContinue) {
                      suppressedAutoSyncKey = null;
                      await runtime.continueUserConversation({
                        userMessage: msg.userTask,
                        mode: prefs.mode,
                        autoSend: prefs.autoSend,
                        agentAllowedCommands: prefs.agentAllowedCommands,
                        tabId: targetTabId,
                        workspaceId: wsId,
                      });
                      continuedExisting = true;
                    }
                  }
                }

                if (!continuedExisting) {
                  suppressedAutoSyncKey = null;
                  await runtime.startTask({
                    tabId: targetTabId,
                    workspaceId: wsId,
                    userTask: msg.userTask,
                    mode: prefs.mode,
                    autoSend: prefs.autoSend,
                    agentAllowedCommands: prefs.agentAllowedCommands,
                    platform: targetPlatform,
                  });
                }
                sendResponse({ ok: true, state: await buildDashboardState(senderHostTab) });
                break;
              }
              case 'continueTask': {
                const prefs = await loadPreferences();
                const cp = runtime.getCheckpoint();
                if (!cp) {
                  throw new Error('当前无历史会话可继续，请直接发送新任务');
                }
                const targetTab = senderHostTab ?? (await resolveActiveModelTabAnyPlatform());
                if (targetTab && !workerAdaptersByTabId.has(targetTab.tabId)) {
                  tabAdapter.setPreferredPlatform(targetTab.platform);
                  tabAdapter.setTargetTab(targetTab.tabId, targetTab.platform);
                } else {
                  tabAdapter.setTargetTab(cp.binding.tabId, cp.platform ?? 'gemini');
                }
                suppressedAutoSyncKey = null;
                const wsIdForContinue =
                  cp.binding.workspaceId ||
                  prefs.selectedWorkspaceId ||
                  workspaces[0]?.workspaceId ||
                  undefined;
                await runtime.continueUserConversation({
                  userMessage: msg.userMessage,
                  mode: prefs.mode,
                  autoSend: prefs.autoSend,
                  agentAllowedCommands: prefs.agentAllowedCommands,
                  tabId: targetTab?.tabId ?? cp.binding.tabId,
                  workspaceId: wsIdForContinue,
                  sendImmediately: msg.sendImmediately,
                });
                sendResponse({ ok: true, state: await buildDashboardState(senderHostTab) });
                break;
              }
              case 'resetSession': {
                const activeTarget = senderHostTab ?? (await resolveActiveModelTabAnyPlatform());
                if (activeTarget) {
                  const snapResp = await sendTopFrameContentCmd<{
                    ok: boolean;
                    snapshot?: ConversationSnapshot;
                  }>(activeTarget.tabId, { channel: 'gcb:content-cmd', cmd: 'snapshot' }).catch(
                    () => null,
                  );
                  if (
                    snapResp?.ok &&
                    snapResp.snapshot &&
                    snapResp.snapshot.conversationKey !== 'conv:new'
                  ) {
                    suppressedAutoSyncKey = `${activeTarget.platform}::${snapResp.snapshot.conversationKey}`;
                  } else {
                    suppressedAutoSyncKey = null;
                  }
                } else {
                  suppressedAutoSyncKey = null;
                }
                await runtime.resetSession();
                recentSessionsDirty = true;
                if (senderHostTab) {
                  tabAdapter.setTargetTab(senderHostTab.tabId, senderHostTab.platform);
                } else {
                  tabAdapter.setTargetTab(null);
                }
                const nextState = await buildDashboardState(senderHostTab);
                await broadcastDashboardState();
                sendResponse({ ok: true, state: nextState });
                break;
              }
              case 'switchConversation': {
                const cur = runtime.getCheckpoint();
                if (cur && isActiveAgentState(cur.state)) {
                  throw new Error('当前有任务正在运行，请先暂停或停止后再切换会话线程');
                }
                suppressedAutoSyncKey = null;
                const targetPlatform = msg.platform;
                const targetConvKey = msg.conversationKey;

                let targetTabId: number | null = null;
                const existingPlatformTabs = await chrome.tabs
                  .query({ url: getPlatformUrlPattern(targetPlatform) })
                  .catch(() => []);
                for (const t of existingPlatformTabs) {
                  if (typeof t.id !== 'number' || workerAdaptersByTabId.has(t.id) || !t.url) continue;
                  try {
                    const u = new URL(t.url);
                    const key =
                      targetPlatform === 'aistudio'
                        ? deriveAIStudioConversationKey(u.pathname, u.search)
                        : deriveConversationKey(u.pathname, u.search);
                    if (key === targetConvKey) {
                      targetTabId = t.id;
                      break;
                    }
                  } catch {
                    // ignore malformed URL
                  }
                }

                if (targetTabId !== null) {
                  if (!senderHostTab || senderHostTab.tabId !== targetTabId) {
                    await chrome.tabs.update(targetTabId, { active: true }).catch(() => undefined);
                  }
                } else if (senderHostTab && senderHostTab.platform === targetPlatform) {
                  targetTabId = senderHostTab.tabId;
                } else {
                  targetTabId = await findOrCreatePlatformTab(targetPlatform, true);
                }

                const tabInfo = await chrome.tabs.get(targetTabId).catch(() => null);
                const targetUrl = buildBoundConversationUrl(
                  targetPlatform,
                  { conversationKey: targetConvKey, route: msg.route },
                  tabInfo?.url,
                );
                const currentSnap = await sendTopFrameContentCmd<{
                  ok: boolean;
                  snapshot?: ConversationSnapshot;
                }>(targetTabId, { channel: 'gcb:content-cmd', cmd: 'snapshot' }).catch(() => null);

                tabAdapter.setPreferredPlatform(targetPlatform);
                tabAdapter.setTargetTab(targetTabId, targetPlatform);

                if (targetUrl && currentSnap?.snapshot?.conversationKey !== targetConvKey) {
                  const navResp = await sendTopFrameContentCmd<{
                    ok: boolean;
                    method?: 'spa' | 'reload';
                  }>(targetTabId, {
                    channel: 'gcb:content-cmd',
                    cmd: 'navigateConversation',
                    conversationKey: targetConvKey,
                    url: targetUrl,
                  }).catch(() => ({ ok: false as const, method: 'reload' as const }));
                  if (!navResp?.ok || navResp.method !== 'spa') {
                    await chrome.tabs.update(targetTabId, { url: targetUrl }).catch(() => undefined);
                  }
                }

                const prefs = await loadPreferences();
                const wsId = prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? '';
                const wsName =
                  workspaces.find((w) => w.workspaceId === wsId)?.name ??
                  workspaces[0]?.name ??
                  '当前项目';
                await runtime.syncConversationHistory({
                  platform: targetPlatform,
                  conversationKey: targetConvKey,
                  tabId: targetTabId,
                  documentId: currentSnap?.snapshot?.documentId ?? '',
                  route: msg.route,
                  workspaceId: wsId,
                  projectName: wsName,
                  os: hostInfo?.os ?? 'windows',
                  mode: prefs.mode,
                  autoSend: prefs.autoSend,
                  agentAllowedCommands: prefs.agentAllowedCommands,
                  transcript: null,
                  allowSwitchFromPaused: true,
                });
                recentSessionsDirty = true;

                void syncTabConversationHistory(
                  { tabId: targetTabId, platform: targetPlatform },
                  { retryIfEmpty: true, ignoreSuppression: true },
                ).then(() => broadcastDashboardState());

                const nextState = await buildDashboardState(
                  senderHostTab ?? { tabId: targetTabId, platform: targetPlatform },
                );
                await broadcastDashboardState();
                sendResponse({ ok: true, state: nextState });
                break;
              }
              case 'confirmSend': {
                if (msg.enableAutoSend) {
                  await savePreferences({ autoSend: true });
                  await runtime.setPreferences({ autoSend: true });
                }
                const cp = runtime.getCheckpoint();
                let targetTab =
                  senderHostTab && !workerAdaptersByTabId.has(senderHostTab.tabId)
                    ? senderHostTab
                    : null;
                if (!targetTab && cp) {
                  const boundTabInfo = await chrome.tabs.get(cp.binding.tabId).catch(() => null);
                  const boundPlatform = detectPlatformFromUrl(boundTabInfo?.url);
                  if (
                    boundTabInfo?.id !== undefined &&
                    boundPlatform &&
                    !workerAdaptersByTabId.has(boundTabInfo.id)
                  ) {
                    targetTab = { tabId: boundTabInfo.id, platform: boundPlatform };
                  } else {
                    targetTab = await resolveActiveModelTabAnyPlatform();
                  }
                }
                if (targetTab) {
                  tabAdapter.setPreferredPlatform(targetTab.platform);
                  tabAdapter.setTargetTab(targetTab.tabId, targetTab.platform);
                }
                await runtime.confirmAndSendPending({
                  allowDocumentRebind: true,
                  tabId: targetTab?.tabId,
                });
                sendResponse({ ok: true, state: await buildDashboardState(senderHostTab ?? targetTab) });
                break;
              }
              case 'sendProtocolReminder': {
                await runtime.sendProtocolReminder();
                sendResponse({ ok: true, state: await buildDashboardState(senderHostTab) });
                break;
              }
              case 'decideApproval': {
                await runtime.decideApproval(msg.decision);
                sendResponse({ ok: true, state: await buildDashboardState(senderHostTab) });
                break;
              }
              case 'pause': {
                await runtime.pause();
                sendResponse({ ok: true, state: await buildDashboardState(senderHostTab) });
                break;
              }
              case 'resume': {
                const cp = runtime.getCheckpoint();
                let navigated = false;
                let targetTab = senderHostTab && !workerAdaptersByTabId.has(senderHostTab.tabId)
                  ? senderHostTab
                  : null;

                if (!targetTab && cp) {
                  const boundTabInfo = await chrome.tabs.get(cp.binding.tabId).catch(() => null);
                  const boundPlatform = detectPlatformFromUrl(boundTabInfo?.url);
                  if (
                    boundTabInfo?.id !== undefined &&
                    boundPlatform &&
                    !workerAdaptersByTabId.has(boundTabInfo.id)
                  ) {
                    targetTab = { tabId: boundTabInfo.id, platform: boundPlatform };
                  } else {
                    targetTab = await resolveActiveModelTabAnyPlatform();
                  }
                }

                if (targetTab) {
                  tabAdapter.setPreferredPlatform(targetTab.platform);
                  tabAdapter.setTargetTab(targetTab.tabId, targetTab.platform);
                }

                if (
                  cp &&
                  msg.navigateToBound !== false &&
                  cp.binding.conversationKey !== 'conv:new'
                ) {
                  const currentSnap = await tabAdapter.snapshot().catch(() => null);
                  if (currentSnap && currentSnap.conversationKey !== cp.binding.conversationKey) {
                    const resolvedTabId = targetTab?.tabId ?? tabAdapter.getTargetTab();
                    const boundPlatform: WebModelPlatform =
                      cp.platform ?? targetTab?.platform ?? 'gemini';
                    if (resolvedTabId !== null) {
                      const tabInfo = await chrome.tabs.get(resolvedTabId).catch(() => null);
                      const targetUrl = buildBoundConversationUrl(
                        boundPlatform,
                        cp.binding,
                        tabInfo?.url,
                      );
                      if (targetUrl) {
                        const prevModeResp = await sendTopFrameContentCmd<{
                          ok: boolean;
                          mode?: InPageWorkbenchMode;
                        }>(resolvedTabId, {
                          channel: 'gcb:content-cmd',
                          cmd: 'getWorkbenchMode',
                        }).catch(() => null);
                        const prevMode = prevModeResp?.ok ? prevModeResp.mode : undefined;

                        const navResp = await sendTopFrameContentCmd<{
                          ok: boolean;
                          method?: 'spa' | 'reload';
                        }>(resolvedTabId, {
                          channel: 'gcb:content-cmd',
                          cmd: 'navigateConversation',
                          conversationKey: cp.binding.conversationKey,
                          url: targetUrl,
                        }).catch(() => ({ ok: false as const, method: 'reload' as const }));

                        let switchedViaSpa = false;
                        if (navResp?.ok && navResp.method === 'spa') {
                          const spaDeadline = Date.now() + 2800;
                          while (Date.now() < spaDeadline) {
                            await new Promise((r) => setTimeout(r, 140));
                            const probeSnap = await tabAdapter.snapshot().catch(() => null);
                            if (probeSnap?.conversationKey === cp.binding.conversationKey) {
                              switchedViaSpa = true;
                              // Give SPA framework a brief beat to swap message DOM off the old chat
                              const domSettleDeadline = Date.now() + 700;
                              while (Date.now() < domSettleDeadline) {
                                const settled = await tabAdapter.snapshot().catch(() => null);
                                if (
                                  settled &&
                                  (settled.text !== currentSnap.text ||
                                    settled.assistantMessageKey !== currentSnap.assistantMessageKey)
                                ) {
                                  break;
                                }
                                await new Promise((r) => setTimeout(r, 120));
                              }
                              break;
                            }
                          }
                        }

                        if (!switchedViaSpa) {
                          const oldDocId = currentSnap.documentId;
                          const hadUiConnected = uiPorts.size > 0;
                          reloadingForBoundResume = hadUiConnected;
                          if (uiDisconnectTimer) {
                            clearTimeout(uiDisconnectTimer);
                            uiDisconnectTimer = null;
                          }
                          try {
                            await sendTopFrameContentCmd(resolvedTabId, {
                              channel: 'gcb:content-cmd',
                              cmd: 'setNavigationGuard',
                              guard: { active: false },
                            }).catch(() => undefined);
                            await chrome.tabs.update(resolvedTabId, { url: targetUrl });
                            const reloadDeadline = Date.now() + 15_000;
                            const expectsHistory =
                              (cp.waitBaselineCount ?? 0) > 0 ||
                              (cp.messages ?? []).some((m) => m.role === 'assistant');
                            let hydratedSnap: ConversationSnapshot | null = null;
                            while (Date.now() < reloadDeadline) {
                              await new Promise((r) => setTimeout(r, 250));
                              const probeSnap = await tabAdapter.snapshot().catch(() => null);
                              if (
                                probeSnap &&
                                probeSnap.conversationKey === cp.binding.conversationKey &&
                                probeSnap.documentId !== oldDocId &&
                                probeSnap.composerReady !== false
                              ) {
                                hydratedSnap = probeSnap;
                                break;
                              }
                            }
                            if (hydratedSnap && expectsHistory && hydratedSnap.assistantTurnCount === 0) {
                              const historyDeadline = Math.min(reloadDeadline, Date.now() + 3500);
                              while (Date.now() < historyDeadline) {
                                await new Promise((r) => setTimeout(r, 200));
                                const histSnap = await tabAdapter.snapshot().catch(() => null);
                                if (histSnap && histSnap.assistantTurnCount > 0 && !histSnap.generating) {
                                  break;
                                }
                              }
                            }
                            if (prevMode === 'full' || prevMode === 'split') {
                              await sendTopFrameContentCmd(resolvedTabId, {
                                channel: 'gcb:content-cmd',
                                cmd: 'setWorkbenchMode',
                                mode: prevMode,
                              }).catch(() => undefined);
                              if (hadUiConnected) {
                                runtime.setUiPanelConnected(true);
                              }
                            }
                          } finally {
                            reloadingForBoundResume = false;
                            if (uiPorts.size === 0 && hadUiConnected) {
                              uiDisconnectTimer = setTimeout(() => {
                                uiDisconnectTimer = null;
                                if (uiPorts.size === 0) {
                                  runtime.setUiPanelConnected(false);
                                }
                              }, 5000);
                            }
                          }
                        }

                        tabAdapter.setPreferredPlatform(boundPlatform);
                        tabAdapter.setTargetTab(resolvedTabId, boundPlatform);
                        navigated = true;
                      }
                    }
                  }
                }

                await runtime.resume({
                  deferImmediateTurnCheck: navigated,
                  tabId: targetTab?.tabId,
                });
                const nextState = await buildDashboardState(senderHostTab ?? targetTab);
                await broadcastDashboardState();
                sendResponse({ ok: true, state: nextState });
                break;
              }
              case 'stop': {
                await runtime.stop();
                sendResponse({ ok: true, state: await buildDashboardState(senderHostTab) });
                break;
              }
              case 'exportLogs': {
                const cp = runtime.getCheckpoint();
                const exported = await hostClient.exportLogs(cp?.sessionId);
                sendResponse({ ok: true, exported });
                break;
              }
              case 'clearLogs': {
                await hostClient.clearLogs();
                sendResponse({ ok: true, state: await buildDashboardState() });
                break;
              }
            }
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
