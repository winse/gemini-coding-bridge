import {
  buildActivityLogsFromHostJournal,
  HostExportLogsPayload,
} from '../../src/activity/model';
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

  const journalFallbackCache = new Map<
    string,
    ReturnType<typeof buildActivityLogsFromHostJournal>
  >();

  async function hydrateFromHostJournalIfEmpty(
    next: BridgeDashboardState,
    forceRefresh = false,
  ): Promise<BridgeDashboardState> {
    const cp = next.checkpoint;
    if (!cp || !next.hostConnected || (cp.logs?.length ?? 0) > 0 || !cp.sessionId) {
      return next;
    }
    let fallback = forceRefresh ? undefined : journalFallbackCache.get(cp.sessionId);
    if (!fallback) {
      try {
        const r = await sendAction<{ ok: boolean; exported?: HostExportLogsPayload }>({
          channel: 'gcb:ui-action',
          action: 'exportLogs',
          ...targetField,
        });
        fallback = buildActivityLogsFromHostJournal(r.exported);
        journalFallbackCache.set(cp.sessionId, fallback);
      } catch {
        return next;
      }
    }
    if (fallback.logs.length === 0) {
      return next;
    }
    return {
      ...next,
      checkpoint: {
        ...cp,
        logs: fallback.logs,
        modifiedFiles:
          cp.modifiedFiles.length > 0 ? cp.modifiedFiles : fallback.modifiedFiles,
      },
    };
  }

  let applySeq = 0;
  const applyDashboardState = (next: BridgeDashboardState, forceRefresh = false): void => {
    const seq = ++applySeq;
    app.updateState(next);
    if (next.checkpoint && (next.checkpoint.logs?.length ?? 0) === 0 && next.hostConnected) {
      void hydrateFromHostJournalIfEmpty(next, forceRefresh).then((enriched) => {
        if (seq === applySeq && enriched !== next) {
          app.updateState(enriched);
        }
      });
    }
  };

  const app = mountActivityPageApp(root, {
    async refreshState() {
      const r = await sendAction({ channel: 'gcb:ui-action', action: 'getState', ...targetField });
      if (!r.state) throw new Error('未能读取当前会话状态');
      return hydrateFromHostJournalIfEmpty(r.state, true);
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
      applyDashboardState((raw as { state: BridgeDashboardState }).state);
    }
  });

  void sendAction({ channel: 'gcb:ui-action', action: 'getState', ...targetField })
    .then((r) => {
      if (r.state) applyDashboardState(r.state);
    })
    .catch(() => undefined);
}

bootstrapActivity();
