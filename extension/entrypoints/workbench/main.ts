import {
  BridgeDashboardState,
  SIDEPANEL_PORT_NAME,
  SidePanelActionMessage,
} from '../../src/runtime-messages';
import { WebModelPlatform } from '../../src/storage/preferences';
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
    async focusGeminiTab(tabId?: number, platform?: WebModelPlatform) {
      await sendAction({ channel: 'gcb:ui-action', action: 'focusGeminiTab', tabId, platform });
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
