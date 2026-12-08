import {
  BridgeDashboardState,
  ComposerImageAttachment,
  InPageWorkbenchMode,
  ModelPickerChangedMessage,
  ModelPickerSnapshot,
  SIDEPANEL_PORT_NAME,
  SidePanelActionMessage,
} from '../../src/runtime-messages';
import { WebModelPlatform } from '../../src/storage/preferences';
import { mountWorkbenchComposerImages } from '../../src/workbench/composer-images';
import { mountWorkbenchMessageEditor } from '../../src/workbench/message-editor-ui';
import { mountWorkbenchModelPicker } from '../../src/workbench/model-picker-ui';
import { enhanceUiResponsiveness } from '../../src/workbench/responsiveness';
import {
  createBidirectionalNewChatSync,
  navigateModelTabToNewChat,
} from '../../src/workbench/session-sync';
import { mountWorkbenchApp } from './ui';

async function sendAction<T = { ok: boolean; state?: BridgeDashboardState; error?: string }>(
  msg: SidePanelActionMessage,
): Promise<T> {
  const resp = (await chrome.runtime.sendMessage(msg)) as T & { ok: boolean; error?: string };
  if (!resp?.ok) {
    throw new Error(resp?.error ?? '操作执行失败');
  }
  return resp;
}

function bootstrapWorkbench(): void {
  const root = document.getElementById('workbench-app');
  if (!root) return;

  const searchParams = new URLSearchParams(window.location.search);
  const embedded = searchParams.get('embedded') === '1';

  const app = enhanceUiResponsiveness(
    root,
    mountWorkbenchApp(
    root,
    {
      async openSetupPage() {
        await sendAction({ channel: 'gcb:ui-action', action: 'openSetupPage' });
      },
      async openActivityPage() {
        await sendAction({ channel: 'gcb:ui-action', action: 'openActivityPage' });
      },
      async focusGeminiTab(tabId?: number, platform?: WebModelPlatform) {
        const r = await sendAction({
          channel: 'gcb:ui-action',
          action: 'focusGeminiTab',
          tabId,
          platform,
        });
        if (r.state) app.updateState(r.state);
      },
      async setInPageWorkbenchMode(mode: InPageWorkbenchMode | 'toggle') {
        const r = await sendAction({
          channel: 'gcb:ui-action',
          action: 'setInPageWorkbenchMode',
          mode,
        });
        if (r.state) app.updateState(r.state);
      },
      async bindCurrentTab() {
        const r = await sendAction({ channel: 'gcb:ui-action', action: 'bindCurrentTab' });
        if (r.state) app.updateState(r.state);
      },
    async failoverPlatform(targetPlatform: WebModelPlatform) {
      const r = await sendAction({
        channel: 'gcb:ui-action',
        action: 'failoverPlatform',
        targetPlatform,
      });
      if (r.state) app.updateState(r.state);
    },
    async updateOutputFilter(patch: { enableBuiltinCompactor?: boolean; enableRtk?: boolean }) {
      const r = await sendAction({
        channel: 'gcb:ui-action',
        action: 'updateOutputFilter',
        patch,
      });
      if (r.state) app.updateState(r.state);
    },
    async sendProtocolReminder() {
      const r = await sendAction({ channel: 'gcb:ui-action', action: 'sendProtocolReminder' });
      if (r.state) app.updateState(r.state);
    },
    async refreshMcpHub() {
      const r = await sendAction({ channel: 'gcb:ui-action', action: 'refreshMcpHub' });
      if (r.state) app.updateState(r.state);
    },
    async scanMcpImports() {
      const r = await sendAction({ channel: 'gcb:ui-action', action: 'scanMcpImports' });
      if (r.state) app.updateState(r.state);
    },
    async importMcpJson(jsonText) {
      const r = await sendAction({ channel: 'gcb:ui-action', action: 'importMcpJson', jsonText });
      if (r.state) app.updateState(r.state);
    },
    async toggleMcpServer(serverId, enabled) {
      const r = await sendAction({ channel: 'gcb:ui-action', action: 'toggleMcpServer', serverId, enabled });
      if (r.state) app.updateState(r.state);
    },
    async removeMcpServer(serverId) {
      const r = await sendAction({ channel: 'gcb:ui-action', action: 'removeMcpServer', serverId });
      if (r.state) app.updateState(r.state);
    },
    async updateMcpToolPolicy(params) {
      const r = await sendAction({ channel: 'gcb:ui-action', action: 'updateMcpToolPolicy', ...params });
      if (r.state) app.updateState(r.state);
    },
    async setProjectMcpTrust(workspaceId, trusted) {
      const r = await sendAction({ channel: 'gcb:ui-action', action: 'setProjectMcpTrust', workspaceId, trusted });
      if (r.state) app.updateState(r.state);
    },
    async pickWorkspace() {
      const r = await sendAction({ channel: 'gcb:ui-action', action: 'pickWorkspace' });
      if (r.state) applyState(r.state);
      composerImages.clear();
      await sessionSync.resetBothSides();
    },
    async selectWorkspace(workspaceId) {
      const r = await sendAction({
        channel: 'gcb:ui-action',
        action: 'selectWorkspace',
        workspaceId,
      });
      if (r.state) app.updateState(r.state);
    },
    async updatePreferences(patch) {
      const r = await sendAction({
        channel: 'gcb:ui-action',
        action: 'updatePreferences',
        patch,
      });
      if (r.state) app.updateState(r.state);
    },
    async startTask(userTask) {
      const attached = await uploadPendingImagesToPage(userTask);
      try {
        const r = await sendAction({
          channel: 'gcb:ui-action',
          action: 'startTask',
          userTask,
        });
        if (r.state) app.updateState(r.state);
      } catch (err) {
        composerImages.restoreImages(attached);
        throw err;
      }
    },
    async continueTask(userMessage, sendImmediately) {
      const attached = await uploadPendingImagesToPage(userMessage);
      try {
        const r = await sendAction({
          channel: 'gcb:ui-action',
          action: 'continueTask',
          userMessage,
          sendImmediately,
        });
        if (r.state) app.updateState(r.state);
      } catch (err) {
        composerImages.restoreImages(attached);
        throw err;
      }
    },
    async resetSession() {
      composerImages.clear();
      await sessionSync.resetBothSides();
    },
    async switchConversation(params) {
      const r = await sendAction({
        channel: 'gcb:ui-action',
        action: 'switchConversation',
        platform: params.platform,
        conversationKey: params.conversationKey,
        route: params.route,
      });
      if (r.state) app.updateState(r.state);
    },
    async enqueueSteering(instruction) {
      const attached = await uploadPendingImagesToPage(instruction);
      try {
        const r = await sendAction({
          channel: 'gcb:ui-action',
          action: 'enqueueSteering',
          instruction,
        });
        if (r.state) app.updateState(r.state);
      } catch (err) {
        composerImages.restoreImages(attached);
        throw err;
      }
    },
    async steerSubagent(subagentId, instruction) {
      const r = await sendAction({
        channel: 'gcb:ui-action',
        action: 'steerSubagent',
        subagentId,
        instruction,
      });
      if (r.state) app.updateState(r.state);
    },
    async stopSubagent(subagentId) {
      const r = await sendAction({
        channel: 'gcb:ui-action',
        action: 'stopSubagent',
        subagentId,
      });
      if (r.state) app.updateState(r.state);
    },
    async applySubagentWorktree(subagentId) {
      const r = await sendAction<{
        ok: boolean;
        appliedFiles: string[];
        state?: BridgeDashboardState;
      }>({
        channel: 'gcb:ui-action',
        action: 'applySubagentWorktree',
        subagentId,
      });
      if (r.state) app.updateState(r.state);
      return r.appliedFiles;
    },
    async discardSubagentWorktree(subagentId) {
      const r = await sendAction({
        channel: 'gcb:ui-action',
        action: 'discardSubagentWorktree',
        subagentId,
      });
      if (r.state) app.updateState(r.state);
    },
    async stopBackgroundJob(jobId) {
      const r = await sendAction({
        channel: 'gcb:ui-action',
        action: 'stopBackgroundJob',
        jobId,
      });
      if (r.state) app.updateState(r.state);
    },
    async confirmSend(opts?: { enableAutoSend?: boolean }) {
      const r = await sendAction({
        channel: 'gcb:ui-action',
        action: 'confirmSend',
        enableAutoSend: opts?.enableAutoSend,
      });
      if (r.state) app.updateState(r.state);
    },
    async decideApproval(decision) {
      const r = await sendAction({
        channel: 'gcb:ui-action',
        action: 'decideApproval',
        decision,
      });
      if (r.state) app.updateState(r.state);
    },
    async pause() {
      const r = await sendAction({ channel: 'gcb:ui-action', action: 'pause' });
      if (r.state) app.updateState(r.state);
    },
    async resume() {
      const r = await sendAction({ channel: 'gcb:ui-action', action: 'resume' });
      if (r.state) app.updateState(r.state);
    },
    async stop() {
      const r = await sendAction({ channel: 'gcb:ui-action', action: 'stop' });
      if (r.state) app.updateState(r.state);
    },
    async requestCompaction() {
      const r = await sendAction<{ ok: boolean; handoff: string }>({
        channel: 'gcb:ui-action',
        action: 'requestCompaction',
      });
      return r.handoff;
    },
    async restoreLatestCheckpoint() {
      const r = await sendAction<{
        ok: boolean;
        restoredFiles: string[];
        state?: BridgeDashboardState;
      }>({
        channel: 'gcb:ui-action',
        action: 'restoreLatestCheckpoint',
      });
      if (r.state) app.updateState(r.state);
      return r.restoredFiles;
    },
    },
    { embedded },
    ),
  );

  let reconnectDelayMs = 400;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const applyState = (next: BridgeDashboardState) => {
    sessionSync.observeState(next);
    app.updateState(next);
    const nextTabId = next.activeTabGemini?.tabId ?? next.checkpoint?.binding.tabId ?? null;
    if (nextTabId !== null && nextTabId !== lastModelRefreshTabId) {
      lastModelRefreshTabId = nextTabId;
      modelPickerUi.refreshNow();
    }
  };

  const sessionSync = createBidirectionalNewChatSync({
    async resetWorkbenchSession() {
      const r = await sendAction({ channel: 'gcb:ui-action', action: 'resetSession' });
      return r.state;
    },
    async navigateTab(tabId, platform) {
      await navigateModelTabToNewChat(tabId, platform, {
        sendNavigateNewChat(id, url) {
          return chrome.tabs.sendMessage(
            id,
            {
              channel: 'gcb:content-cmd',
              cmd: 'navigateConversation',
              conversationKey: 'conv:new',
              url,
            },
            { frameId: 0 },
          ) as Promise<{ ok?: boolean; method?: 'spa' | 'reload' }>;
        },
        async updateTabUrl(id, url) {
          await chrome.tabs.update(id, { url });
        },
      });
    },
    onStateUpdated(next) {
      app.updateState(next);
    },
  });

  const resolveActiveModelTabId = (): number | null => {
    const s = sessionSync.getLatestState();
    return s?.activeTabGemini?.tabId ?? s?.checkpoint?.binding.tabId ?? null;
  };

  const composerImages = mountWorkbenchComposerImages(root);

  mountWorkbenchMessageEditor(root, {
    async rerunFromMessage({ originalText, newText, userTurnIndex }) {
      const latest = sessionSync.getLatestState();
      const cp = latest?.checkpoint;
      const activeStates = new Set([
        'BINDING',
        'WAIT_AI',
        'PARSE',
        'APPROVAL',
        'EXECUTE',
        'WAIT_SUBAGENTS',
        'WAIT_JOBS',
        'CHECKPOINT',
        'SEND_RESULT',
      ]);
      if (cp && activeStates.has(cp.state)) {
        await sendAction({ channel: 'gcb:ui-action', action: 'stop' }).catch(() => undefined);
      }

      const tabId = resolveActiveModelTabId();
      if (tabId !== null) {
        const editResp = (await chrome.tabs
          .sendMessage(
            tabId,
            {
              channel: 'gcb:content-cmd',
              cmd: 'editUserTurn',
              originalText,
              newText,
              userTurnIndex,
            },
            { frameId: 0 },
          )
          .catch(() => null)) as { ok?: boolean; method?: 'native-edit' | 'not-found' } | null;

        if (editResp?.ok && editResp.method === 'native-edit') {
          // Wait briefly for Gemini to truncate later turns & start streaming, then re-sync & resume loop
          await new Promise((r) => setTimeout(r, 450));
          const synced = await sendAction({ channel: 'gcb:ui-action', action: 'bindCurrentTab' }).catch(() => null);
          if (synced?.state) applyState(synced.state);
          await sendAction({ channel: 'gcb:ui-action', action: 'resume', navigateToBound: false }).catch(() => undefined);
          setTimeout(syncStateNow, 1500);
          return;
        }
      }

      // Fallback when page does not expose an inline Edit button: re-send as a new prompt
      if (cp) {
        const r = await sendAction({
          channel: 'gcb:ui-action',
          action: 'continueTask',
          userMessage: newText,
          sendImmediately: true,
        });
        if (r.state) applyState(r.state);
      } else {
        const r = await sendAction({
          channel: 'gcb:ui-action',
          action: 'startTask',
          userTask: newText,
        });
        if (r.state) applyState(r.state);
      }
    },
  });

  const uploadPendingImagesToPage = async (promptText: string): Promise<ComposerImageAttachment[]> => {
    const pending = composerImages.consumeImagesForSubmit(promptText);
    if (pending.length === 0) return [];
    const tabId = resolveActiveModelTabId();
    if (tabId !== null) {
      const resp = (await chrome.tabs
        .sendMessage(
          tabId,
          { channel: 'gcb:content-cmd', cmd: 'attachImages', images: pending },
          { frameId: 0 },
        )
        .catch(() => null)) as { ok?: boolean; error?: string } | null;
      if (resp && resp.ok === false) {
        composerImages.restoreImages(pending);
        throw new Error(resp.error ?? '图片上传到左侧页面失败');
      }
    }
    return pending;
  };

  let lastModelRefreshTabId: number | null = null;
  const modelPickerUi = mountWorkbenchModelPicker(root, {
    async fetchModelPicker(openMenu) {
      const tabId = resolveActiveModelTabId();
      if (tabId === null) return null;
      const resp = (await chrome.tabs
        .sendMessage(
          tabId,
          { channel: 'gcb:content-cmd', cmd: 'getModelPicker', openMenu },
          { frameId: 0 },
        )
        .catch(() => null)) as { ok?: boolean; modelPicker?: ModelPickerSnapshot } | null;
      return resp?.ok && resp.modelPicker ? resp.modelPicker : null;
    },
    async selectModel(label, submenuParent) {
      const tabId = resolveActiveModelTabId();
      if (tabId === null) return null;
      const resp = (await chrome.tabs
        .sendMessage(
          tabId,
          { channel: 'gcb:content-cmd', cmd: 'selectModelOption', label, submenuParent },
          { frameId: 0 },
        )
        .catch(() => null)) as { ok?: boolean; modelPicker?: ModelPickerSnapshot } | null;
      return resp?.ok && resp.modelPicker ? resp.modelPicker : null;
    },
  });

  chrome.runtime.onMessage?.addListener((raw: unknown, sender) => {
    sessionSync.handleContentMessage(raw, sender?.tab?.id);
    if (raw && typeof raw === 'object') {
      const mMsg = raw as Partial<ModelPickerChangedMessage>;
      if (mMsg.channel === 'gcb:model-picker-changed' && mMsg.modelPicker) {
        const activeTabId = resolveActiveModelTabId();
        if (
          activeTabId === null ||
          typeof sender?.tab?.id !== 'number' ||
          sender.tab.id === activeTabId
        ) {
          modelPickerUi.updateSnapshot(mMsg.modelPicker);
        }
      }
    }
    return false;
  });

  const syncStateNow = () => {
    void sendAction({ channel: 'gcb:ui-action', action: 'getState' })
      .then((r) => {
        if (r.state) applyState(r.state);
      })
      .catch(() => undefined);
  };

  const connectPort = () => {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    let port: chrome.runtime.Port;
    try {
      port = chrome.runtime.connect({ name: SIDEPANEL_PORT_NAME });
    } catch {
      reconnectTimer = setTimeout(connectPort, reconnectDelayMs);
      reconnectDelayMs = Math.min(3000, Math.round(reconnectDelayMs * 1.6));
      return;
    }

    reconnectDelayMs = 400;
    port.onMessage.addListener((raw: unknown) => {
      if (
        raw &&
        typeof raw === 'object' &&
        (raw as { channel?: string }).channel === 'gcb:dashboard-state'
      ) {
        applyState((raw as { state: BridgeDashboardState }).state);
      }
    });

    pingTimer = setInterval(() => {
      try {
        port.postMessage({ channel: 'gcb:ping' });
      } catch {
        // Handled by onDisconnect
      }
    }, 20_000);

    port.onDisconnect.addListener(() => {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectPort();
      }, reconnectDelayMs);
      reconnectDelayMs = Math.min(3000, Math.round(reconnectDelayMs * 1.6));
    });

    syncStateNow();
  };

  window.addEventListener('focus', syncStateNow);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      syncStateNow();
    }
  });

  connectPort();
}

bootstrapWorkbench();
