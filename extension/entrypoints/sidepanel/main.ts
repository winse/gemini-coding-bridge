import {
  BridgeDashboardState,
  LiveTaskSummary,
  SIDEPANEL_PORT_NAME,
  SidePanelActionMessage,
} from '../../src/runtime-messages';
import { FileLockDecisionAction, ResolveFileLockResult } from '../../src/agent/file-lock';
import { WebModelPlatform } from '../../src/storage/preferences';
import { enhanceUiResponsiveness } from '../../src/workbench/responsiveness';
import { mountSidePanelApp } from './ui';

async function sendUiAction<T = { ok: boolean; state?: BridgeDashboardState; error?: string }>(
  msg: SidePanelActionMessage,
): Promise<T> {
  const resp = (await chrome.runtime.sendMessage(msg)) as T & { ok: boolean; error?: string };
  if (!resp?.ok) {
    throw new Error(resp?.error ?? '操作执行失败');
  }
  return resp;
}

function bootstrap(): void {
  const root = document.getElementById('app');
  if (!root) return;

  const detectedExtensionId =
    (typeof chrome !== 'undefined' && chrome.runtime?.id) || '';

  const app = enhanceUiResponsiveness(
    root,
    mountSidePanelApp(root, {
    extensionId: detectedExtensionId,
    async openSetupPage() {
      await sendUiAction({ channel: 'gcb:ui-action', action: 'openSetupPage' });
    },
    async openActivityPage() {
      await sendUiAction({ channel: 'gcb:ui-action', action: 'openActivityPage' });
    },
    async openWorkbenchPage() {
      await sendUiAction({ channel: 'gcb:ui-action', action: 'openWorkbenchPage' });
    },
    async openTaskTab(tabId: number, platform?: WebModelPlatform) {
      const r = await sendUiAction({
        channel: 'gcb:ui-action',
        action: 'focusGeminiTab',
        tabId,
        platform,
      });
      if (r.state) app.updateState(r.state);
    },
    async switchTask(task: LiveTaskSummary) {
      const r = await sendUiAction({
        channel: 'gcb:ui-action',
        action: 'switchConversation',
        platform: task.platform,
        conversationKey: task.conversationKey,
        route: task.route,
        sessionTabId: task.tabId,
      });
      if (r.state) app.updateState(r.state);
    },
    async checkConnection() {
      const r = await sendUiAction({ channel: 'gcb:ui-action', action: 'checkConnection' });
      if (r.state) app.updateState(r.state);
    },
    async openUsagePage() {
      const r = await sendUiAction({ channel: 'gcb:ui-action', action: 'openUsagePage' });
      if (r.state) app.updateState(r.state);
    },
    async pickWorkspace() {
      const r = await sendUiAction({ channel: 'gcb:ui-action', action: 'pickWorkspace' });
      if (r.state) app.updateState(r.state);
    },
    async selectWorkspace(workspaceId) {
      const r = await sendUiAction({
        channel: 'gcb:ui-action',
        action: 'selectWorkspace',
        workspaceId,
      });
      if (r.state) app.updateState(r.state);
    },
    async revokeWorkspace(workspaceId) {
      const r = await sendUiAction({
        channel: 'gcb:ui-action',
        action: 'revokeWorkspace',
        workspaceId,
      });
      if (r.state) app.updateState(r.state);
    },
    async updatePreferences(patch) {
      const r = await sendUiAction({
        channel: 'gcb:ui-action',
        action: 'updatePreferences',
        patch,
      });
      if (r.state) app.updateState(r.state);
    },
    async startTask(userTask) {
      const r = await sendUiAction({
        channel: 'gcb:ui-action',
        action: 'startTask',
        userTask,
      });
      if (r.state) app.updateState(r.state);
    },
    async confirmSend(opts?: { enableAutoSend?: boolean }) {
      const r = await sendUiAction({
        channel: 'gcb:ui-action',
        action: 'confirmSend',
        enableAutoSend: opts?.enableAutoSend,
      });
      if (r.state) app.updateState(r.state);
    },
    async sendProtocolReminder() {
      const r = await sendUiAction({
        channel: 'gcb:ui-action',
        action: 'sendProtocolReminder',
      });
      if (r.state) app.updateState(r.state);
    },
    async decideApproval(decision) {
      const r = await sendUiAction({
        channel: 'gcb:ui-action',
        action: 'decideApproval',
        decision,
      });
      if (r.state) app.updateState(r.state);
    },
    async resolveFileLock(decision: FileLockDecisionAction) {
      const r = await sendUiAction<{
        ok: boolean;
        result?: ResolveFileLockResult;
        state?: BridgeDashboardState;
      }>({
        channel: 'gcb:ui-action',
        action: 'resolveFileLock',
        decision,
      });
      if (r.state) app.updateState(r.state);
      return r.result;
    },
    async pause() {
      const r = await sendUiAction({ channel: 'gcb:ui-action', action: 'pause' });
      if (r.state) app.updateState(r.state);
    },
    async resume() {
      const r = await sendUiAction({ channel: 'gcb:ui-action', action: 'resume' });
      if (r.state) app.updateState(r.state);
    },
    async stop() {
      const r = await sendUiAction({ channel: 'gcb:ui-action', action: 'stop' });
      if (r.state) app.updateState(r.state);
    },
    async exportLogs() {
      const r = await sendUiAction<{ ok: boolean; exported: unknown }>({
        channel: 'gcb:ui-action',
        action: 'exportLogs',
      });
      return JSON.stringify(r.exported, null, 2);
    },
    async clearLogs() {
      const r = await sendUiAction({ channel: 'gcb:ui-action', action: 'clearLogs' });
      if (r.state) app.updateState(r.state);
    },
    }),
  );

  let reconnectDelayMs = 400;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const syncStateNow = () => {
    void sendUiAction({ channel: 'gcb:ui-action', action: 'getState' })
      .then((r) => {
        if (r.state) app.updateState(r.state);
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
        app.updateState((raw as { state: BridgeDashboardState }).state);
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

  connectPort();
}

bootstrap();
