import {
  BridgeDashboardState,
  SIDEPANEL_PORT_NAME,
  SidePanelActionMessage,
} from '../../src/runtime-messages';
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

  const port = chrome.runtime.connect({ name: SIDEPANEL_PORT_NAME });

  const app = mountSidePanelApp(root, {
    async openSetupPage() {
      await sendUiAction({ channel: 'gcb:ui-action', action: 'openSetupPage' });
    },
    async openActivityPage() {
      await sendUiAction({ channel: 'gcb:ui-action', action: 'openActivityPage' });
    },
    async openWorkbenchPage() {
      await sendUiAction({ channel: 'gcb:ui-action', action: 'openWorkbenchPage' });
    },
    async checkConnection() {
      const r = await sendUiAction({ channel: 'gcb:ui-action', action: 'checkConnection' });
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
    async confirmSend() {
      const r = await sendUiAction({ channel: 'gcb:ui-action', action: 'confirmSend' });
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
  });

  port.onMessage.addListener((raw: unknown) => {
    if (
      raw &&
      typeof raw === 'object' &&
      (raw as { channel?: string }).channel === 'gcb:dashboard-state'
    ) {
      app.updateState((raw as { state: BridgeDashboardState }).state);
    }
  });

  void sendUiAction({ channel: 'gcb:ui-action', action: 'getState' })
    .then((r) => {
      if (r.state) app.updateState(r.state);
    })
    .catch(() => undefined);
}

bootstrap();
