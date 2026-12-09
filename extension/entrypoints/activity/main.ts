import {
  BridgeDashboardState,
  SIDEPANEL_PORT_NAME,
  SidePanelActionMessage,
} from '../../src/runtime-messages';
import { mountActivityPageApp } from './ui';

async function sendAction<T = { ok: boolean; state?: BridgeDashboardState; error?: string }>(
  msg: SidePanelActionMessage,
): Promise<T> {
  const resp = (await chrome.runtime.sendMessage(msg)) as T & { ok: boolean; error?: string };
  if (!resp?.ok) {
    throw new Error(resp?.error ?? '加载活动记录失败');
  }
  return resp;
}

function bootstrapActivity(): void {
  const root = document.getElementById('activity-app');
  if (!root) return;

  const rawTabId = new URLSearchParams(window.location.search).get('tabId');
  const parsedTabId = rawTabId !== null && /^\d+$/.test(rawTabId) ? Number(rawTabId) : null;
  const targetField = parsedTabId !== null ? { targetTabId: parsedTabId } : {};

  const port = chrome.runtime.connect({ name: SIDEPANEL_PORT_NAME });
  if (parsedTabId !== null) {
    try {
      port.postMessage({ channel: 'gcb:focus-tab', tabId: parsedTabId });
    } catch {
      // ignore
    }
  }

  const app = mountActivityPageApp(root, {
    async refreshState() {
      const r = await sendAction({ channel: 'gcb:ui-action', action: 'getState', ...targetField });
      if (!r.state) throw new Error('未能读取当前会话状态');
      return r.state;
    },
    async exportHostLogs() {
      const r = await sendAction<{ ok: boolean; exported: unknown }>({
        channel: 'gcb:ui-action',
        action: 'exportLogs',
        ...targetField,
      });
      return JSON.stringify(r.exported, null, 2);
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

  void sendAction({ channel: 'gcb:ui-action', action: 'getState', ...targetField })
    .then((r) => {
      if (r.state) app.updateState(r.state);
    })
    .catch(() => undefined);
}

bootstrapActivity();
