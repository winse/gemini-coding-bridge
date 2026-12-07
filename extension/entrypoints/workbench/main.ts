import {
  BridgeDashboardState,
  SIDEPANEL_PORT_NAME,
  SidePanelActionMessage,
} from '../../src/runtime-messages';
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

  const port = chrome.runtime.connect({ name: SIDEPANEL_PORT_NAME });

  const app = mountWorkbenchApp(root, {
    async openSetupPage() {
      await sendAction({ channel: 'gcb:ui-action', action: 'openSetupPage' });
    },
    async openActivityPage() {
      await sendAction({ channel: 'gcb:ui-action', action: 'openActivityPage' });
    },
    async focusGeminiTab() {
      await sendAction({ channel: 'gcb:ui-action', action: 'focusGeminiTab' });
    },
    async pickWorkspace() {
      const r = await sendAction({ channel: 'gcb:ui-action', action: 'pickWorkspace' });
      if (r.state) app.updateState(r.state);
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
      const r = await sendAction({
        channel: 'gcb:ui-action',
        action: 'startTask',
        userTask,
      });
      if (r.state) app.updateState(r.state);
    },
    async enqueueSteering(instruction) {
      const r = await sendAction({
        channel: 'gcb:ui-action',
        action: 'enqueueSteering',
        instruction,
      });
      if (r.state) app.updateState(r.state);
    },
    async confirmSend() {
      const r = await sendAction({ channel: 'gcb:ui-action', action: 'confirmSend' });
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
      const r = await sendAction<{ ok: boolean; restoredFiles: string[]; state?: BridgeDashboardState }>({
        channel: 'gcb:ui-action',
        action: 'restoreLatestCheckpoint',
      });
      if (r.state) app.updateState(r.state);
      return r.restoredFiles;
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

  void sendAction({ channel: 'gcb:ui-action', action: 'getState' })
    .then((r) => {
      if (r.state) app.updateState(r.state);
    })
    .catch(() => undefined);
}

bootstrapWorkbench();
