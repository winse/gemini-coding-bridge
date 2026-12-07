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
import { HostHelloInfo, NativeHostClient, WorkspaceSummary } from '../src/native/client';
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
import { loadPreferences, savePreferences } from '../src/storage/preferences';
import { SubagentOrchestrator } from '../src/subagent/orchestrator';
import { DEFAULT_WORKER_CONCURRENCY } from '../src/subagent/roles';
import { ManagedWorkerTabPool } from '../src/subagent/tab-pool';

export function isTrustedGeminiTabSender(sender: chrome.runtime.MessageSender): sender is chrome.runtime.MessageSender & {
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

export function isTrustedExtensionUiSender(sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id) return false;
  const extOriginPrefix = `chrome-extension://${chrome.runtime.id}/`;
  if (sender.url) {
    return sender.url.startsWith(extOriginPrefix);
  }
  return !sender.tab;
}

class TabMessagingAdapter implements PlatformAdapter {
  private boundTabId: number | null = null;
  private readonly listeners = new Set<(event: AdapterEvent) => void>();

  constructor(private readonly excludedWorkerTabIds?: ReadonlySet<number>) {}

  setTargetTab(tabId: number | null): void {
    this.boundTabId = tabId;
  }

  getTargetTab(): number | null {
    return this.boundTabId;
  }

  dispatchFromTrustedTab(tabId: number, senderDocumentId: string | undefined, event: AdapterEvent): void {
    if (this.boundTabId !== null && tabId !== this.boundTabId) {
      return;
    }
    if (this.boundTabId === null && this.excludedWorkerTabIds?.has(tabId)) {
      return;
    }
    const patchedSnapshot: ConversationSnapshot = senderDocumentId
      ? { ...event.snapshot, documentId: senderDocumentId }
      : event.snapshot;
    const patchedEvent: AdapterEvent = { ...event, snapshot: patchedSnapshot } as AdapterEvent;
    for (const cb of this.listeners) {
      cb(patchedEvent);
    }
  }

  async snapshot(): Promise<ConversationSnapshot> {
    const tabId = await this.resolveActiveOrBoundGeminiTab();
    const msg: BackgroundToContentMessage = { channel: 'gcb:content-cmd', cmd: 'snapshot' };
    const resp = (await chrome.tabs.sendMessage(tabId, msg)) as {
      ok: boolean;
      snapshot?: ConversationSnapshot;
      error?: string;
    };
    if (!resp?.ok || !resp.snapshot) {
      throw new Error(resp?.error ?? 'Failed reading Gemini page snapshot');
    }
    return resp.snapshot;
  }

  async send(
    text: string,
    expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
  ): Promise<SendReceipt> {
    const tabId = await this.resolveActiveOrBoundGeminiTab();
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

  async resolveActiveOrBoundGeminiTab(): Promise<number> {
    if (this.boundTabId !== null) {
      return this.boundTabId;
    }
    const isEligibleRootTab = (id: number | undefined): id is number =>
      typeof id === 'number' && !this.excludedWorkerTabIds?.has(id);

    const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const active = activeTabs.find(
      (t) => isEligibleRootTab(t.id) && (t.url ?? '').startsWith('https://gemini.google.com/'),
    );
    if (active && isEligibleRootTab(active.id)) {
      return active.id;
    }
    const anyGemini = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
    const fallback = anyGemini.find((t) => isEligibleRootTab(t.id));
    if (fallback && isEligibleRootTab(fallback.id)) {
      return fallback.id;
    }
    throw new Error('未找到已打开的 https://gemini.google.com 通道标签页，请点击右上角「Gemini 通道」打开');
  }
}

async function waitForGeminiWorkerTabReady(
  adapter: TabMessagingAdapter,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = 'Gemini 工作标签页尚未就绪';
  while (Date.now() < deadline) {
    try {
      await adapter.snapshot();
      return;
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
      await new Promise((r) => setTimeout(r, 350));
    }
  }
  throw new Error(`初始化后台子代理 Gemini 标签页超时：${lastErr}`);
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
        const createdTab = await chrome.tabs.create({
          url: 'https://gemini.google.com/app',
          active: false,
        });
        const workerTabId = createdTab.id;
        if (typeof workerTabId !== 'number') {
          throw new Error('无法创建后台 Gemini 工作标签页');
        }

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
        workerAdapter.setTargetTab(workerTabId);
        workerAdaptersByTabId.set(workerTabId, workerAdapter);

        try {
          await waitForGeminiWorkerTabReady(workerAdapter);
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
    });

    let hostConnected = false;
    let hostError: string | null = null;
    let hostInfo: HostHelloInfo | null = null;
    let workspaces: WorkspaceSummary[] = [];
    let mcpHub: McpHubSnapshot = mcpCatalog.getSnapshot();
    let mcpImportCandidates: McpImportCandidate[] = [];
    const uiPorts = new Set<chrome.runtime.Port>();

    runtime.setUiPanelConnected(false);

    async function refreshHostConnection(): Promise<void> {
      try {
        hostInfo = await hostClient.hello();
        workspaces = await hostClient.listWorkspaces();
        const prefs = await loadPreferences();
        const wsId = prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null;
        try {
          mcpHub = await hostClient.listMcpServers(wsId);
          mcpCatalog.updateSnapshot(mcpHub);
        } catch {
          // ignore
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

    async function buildDashboardState(): Promise<BridgeDashboardState> {
      const preferences = await loadPreferences();
      let activeTabGemini: BridgeDashboardState['activeTabGemini'] = null;
      try {
        const tabId = await tabAdapter.resolveActiveOrBoundGeminiTab();
        const snap = await tabAdapter.snapshot();
        activeTabGemini = {
          tabId,
          conversationKey: snap.conversationKey,
          documentId: snap.documentId,
          generating: snap.generating,
          hasDraft: snap.draft.length > 0,
          nativeConfirmationPending: snap.nativeConfirmationPending ?? null,
        };
      } catch {
        activeTabGemini = null;
      }

      return {
        hostConnected,
        hostError,
        hostInfo,
        workspaces,
        preferences,
        mcpHub: mcpCatalog.getSnapshot(),
        mcpImportCandidates,
        activeTabGemini,
        checkpoint: runtime.getCheckpoint(),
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
        if (!isTrustedGeminiTabSender(sender)) {
          return false;
        }
        const msg = raw as ContentToBackgroundMessage;
        const workerTarget = workerAdaptersByTabId.get(sender.tab.id);
        if (workerTarget) {
          workerTarget.dispatchFromTrustedTab(sender.tab.id, sender.documentId, msg.event);
        } else {
          tabAdapter.dispatchFromTrustedTab(sender.tab.id, sender.documentId, msg.event);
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
                  const geminiTabs = await chrome.tabs.query({ url: 'https://gemini.google.com/*' });
                  const rootTab = geminiTabs.find(
                    (t) => typeof t.id === 'number' && !workerAdaptersByTabId.has(t.id),
                  );
                  if (rootTab?.id !== undefined) {
                    await chrome.tabs.update(rootTab.id, { active: true });
                  } else {
                    await chrome.tabs.create({ url: 'https://gemini.google.com/app' });
                  }
                }
                sendResponse({ ok: true, state: await buildDashboardState() });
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
                tabAdapter.setTargetTab(null);
                const tabId = await tabAdapter.resolveActiveOrBoundGeminiTab();
                tabAdapter.setTargetTab(tabId);
                await runtime.startTask({
                  tabId,
                  workspaceId: wsId,
                  userTask: msg.userTask,
                  mode: prefs.mode,
                  autoSend: prefs.autoSend,
                  agentAllowedCommands: prefs.agentAllowedCommands,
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
