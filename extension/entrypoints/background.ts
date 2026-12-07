import { defineBackground } from 'wxt/sandbox';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  PlatformAdapter,
  SendReceipt,
} from '../src/adapter/types';
import { AgentRuntime } from '../src/agent/loop';
import { McpCatalogRegistry, McpHubSnapshot, McpImportCandidate } from '../src/mcp/catalog';
import {
  HostHelloInfo,
  NativeHostClient,
  OutputFilterSnapshot,
  WorkspaceSummary,
} from '../src/native/client';
import { NativeTransport } from '../src/native/transport';
import {
  BackgroundToContentMessage,
  BridgeDashboardState,
  ContentToBackgroundMessage,
  SIDEPANEL_PORT_NAME,
  SidePanelActionMessage,
} from '../src/runtime-messages';
import { deriveBadgeForCheckpoint } from '../src/sidepanel/feedback-model';
import { IndexedDbCheckpointStore } from '../src/storage/indexeddb';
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
    const resp = (await chrome.tabs.sendMessage(tabId, msg)) as {
      ok: boolean;
      snapshot?: ConversationSnapshot;
      error?: string;
    };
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
    const resp = (await chrome.tabs.sendMessage(tabId, msg)) as {
      ok: boolean;
      receipt?: SendReceipt;
      error?: string;
    };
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
    await chrome.tabs.sendMessage(this.boundTabId, msg).catch(() => undefined);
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
      await adapter.snapshot();
      return;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
      await new Promise((r) => setTimeout(r, 350));
    }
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

    const workerPool = new ManagedWorkerTabPool(
      async () => {
        const prefs = await loadPreferences();
        const workerPlatform: WebModelPlatform = prefs.preferredPlatform ?? 'gemini';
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

    chrome.tabs.onRemoved?.addListener((closedTabId) => {
      workerAdaptersByTabId.delete(closedTabId);
      if (workerAdaptersByTabId.size === 0) {
        workerTabGroupId = undefined;
      }
      if (tabAdapter.getTargetTab() === closedTabId) {
        tabAdapter.setTargetTab(null);
      }
    });

    let hostConnected = false;
    let hostError: string | null = null;
    let hostInfo: HostHelloInfo | null = null;
    let outputFilter: OutputFilterSnapshot | null = null;
    let workspaces: WorkspaceSummary[] = [];
    let mcpHub: McpHubSnapshot = mcpCatalog.getSnapshot();
    let mcpImportCandidates: McpImportCandidate[] = [];
    const uiPorts = new Set<chrome.runtime.Port>();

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
      void broadcastDashboardState();
    });

    void runtime.recover();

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

    async function buildDashboardState(): Promise<BridgeDashboardState> {
      const preferences = await loadPreferences();
      const targetPlatform = preferences.preferredPlatform ?? 'gemini';
      tabAdapter.setPreferredPlatform(targetPlatform);

      const cp = runtime.getCheckpoint();
      const isRunBound =
        cp &&
        ['BINDING', 'WAIT_AI', 'PARSE', 'APPROVAL', 'EXECUTE', 'WAIT_SUBAGENTS', 'WAIT_JOBS', 'CHECKPOINT', 'SEND_RESULT'].includes(
          cp.state,
        );

      let activeTabGemini: BridgeDashboardState['activeTabGemini'] = null;
      try {
        const resolved = isRunBound
          ? await tabAdapter.resolveActiveOrBoundTab()
          : await tabAdapter.resolveActiveOrBoundTab(targetPlatform);
        const msg: BackgroundToContentMessage = { channel: 'gcb:content-cmd', cmd: 'snapshot' };
        const resp = (await chrome.tabs.sendMessage(resolved.tabId, msg)) as {
          ok: boolean;
          snapshot?: ConversationSnapshot;
        };
        if (resp?.ok && resp.snapshot) {
          activeTabGemini = {
            tabId: resolved.tabId,
            platform: resolved.platform,
            conversationKey: resp.snapshot.conversationKey,
            documentId: resp.snapshot.documentId,
            generating: resp.snapshot.generating,
            hasDraft: resp.snapshot.draft.length > 0,
            nativeConfirmationPending: resp.snapshot.nativeConfirmationPending ?? null,
          };
        }
      } catch {
        activeTabGemini = null;
      }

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
        checkpoint: cp,
      };
    }

    async function broadcastDashboardState(): Promise<void> {
      if (uiPorts.size === 0) return;
      const state = await buildDashboardState();
      for (const port of uiPorts) {
        try {
          port.postMessage({ channel: 'gcb:dashboard-state', state });
        } catch {
          uiPorts.delete(port);
        }
      }
    }

    chrome.runtime.onConnect.addListener((port) => {
      if (port.name !== SIDEPANEL_PORT_NAME) return;
      if (!port.sender || !isTrustedExtensionUiSender(port.sender)) {
        port.disconnect();
        return;
      }

      uiPorts.add(port);
      runtime.setUiPanelConnected(true);
      void refreshHostConnection();

      port.onDisconnect.addListener(() => {
        uiPorts.delete(port);
        if (uiPorts.size === 0) {
          runtime.setUiPanelConnected(false);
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
        }
        return false;
      }

      if (channel === 'gcb:ui-action') {
        if (!isTrustedExtensionUiSender(sender)) {
          sendResponse({ ok: false, error: 'Untrusted UI action sender rejected' });
          return false;
        }

        const msg = raw as SidePanelActionMessage;
        void (async () => {
          try {
            switch (msg.action) {
              case 'getState': {
                sendResponse({ ok: true, state: await buildDashboardState() });
                break;
              }
              case 'openSetupPage': {
                await chrome.tabs.create({ url: chrome.runtime.getURL('/setup.html') });
                sendResponse({ ok: true, state: await buildDashboardState() });
                break;
              }
              case 'openActivityPage': {
                await chrome.tabs.create({ url: chrome.runtime.getURL('/activity.html') });
                sendResponse({ ok: true, state: await buildDashboardState() });
                break;
              }
              case 'openWorkbenchPage': {
                await chrome.tabs.create({ url: chrome.runtime.getURL('/workbench.html') });
                sendResponse({ ok: true, state: await buildDashboardState() });
                break;
              }
              case 'focusGeminiTab': {
                if (typeof msg.tabId === 'number') {
                  await chrome.tabs.update(msg.tabId, { active: true }).catch(() => undefined);
                } else {
                  const prefs = await loadPreferences();
                  const targetPlatform = msg.platform ?? prefs.preferredPlatform ?? 'gemini';
                  await findOrCreatePlatformTab(targetPlatform, true);
                }
                sendResponse({ ok: true, state: await buildDashboardState() });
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
                const targetPlatform = prefs.preferredPlatform ?? 'gemini';
                workerPool.setMaxConcurrency(prefs.maxConcurrentWorkers ?? DEFAULT_WORKER_CONCURRENCY);
                const wsId = prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId;
                if (!wsId) {
                  throw new Error('请先点击「+ 授权」选择并授权一个本地项目目录');
                }
                tabAdapter.setPreferredPlatform(targetPlatform);
                tabAdapter.setTargetTab(null);
                let targetTabId: number;
                try {
                  const resolved = await tabAdapter.resolveActiveOrBoundTab(targetPlatform);
                  targetTabId = resolved.tabId;
                } catch {
                  // Auto-open target platform tab if not yet opened so user doesn't hit an unnecessary dead-end!
                  targetTabId = await findOrCreatePlatformTab(targetPlatform, false);
                  const probe = new TabMessagingAdapter();
                  probe.setPreferredPlatform(targetPlatform);
                  probe.setTargetTab(targetTabId, targetPlatform);
                  await waitForModelTabReady(probe);
                }
                tabAdapter.setTargetTab(targetTabId, targetPlatform);
                await runtime.startTask({
                  tabId: targetTabId,
                  workspaceId: wsId,
                  userTask: msg.userTask,
                  mode: prefs.mode,
                  autoSend: prefs.autoSend,
                  agentAllowedCommands: prefs.agentAllowedCommands,
                  platform: targetPlatform,
                });
                sendResponse({ ok: true, state: await buildDashboardState() });
                break;
              }
              case 'confirmSend': {
                await runtime.confirmAndSendPending();
                sendResponse({ ok: true, state: await buildDashboardState() });
                break;
              }
              case 'sendProtocolReminder': {
                await runtime.sendProtocolReminder();
                sendResponse({ ok: true, state: await buildDashboardState() });
                break;
              }
              case 'decideApproval': {
                await runtime.decideApproval(msg.decision);
                sendResponse({ ok: true, state: await buildDashboardState() });
                break;
              }
              case 'pause': {
                await runtime.pause();
                sendResponse({ ok: true, state: await buildDashboardState() });
                break;
              }
              case 'resume': {
                await runtime.resume();
                sendResponse({ ok: true, state: await buildDashboardState() });
                break;
              }
              case 'stop': {
                await runtime.stop();
                sendResponse({ ok: true, state: await buildDashboardState() });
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
