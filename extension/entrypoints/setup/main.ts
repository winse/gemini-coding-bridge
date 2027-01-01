import {
  DEFAULT_WEB_MODEL_PLATFORM,
  getPlatformDescriptor,
} from '../../src/platform/registry';
import { BridgeDashboardState, SidePanelActionMessage } from '../../src/runtime-messages';
import {
  BridgePreferences,
  loadPreferences,
  PREFERENCES_STORAGE_KEY,
} from '../../src/storage/preferences';
import { createUngroupedTab } from '../../src/background/tab-adapter';
import { mountSetupPageApp } from './ui';

async function sendActionRaw<T extends { ok: boolean; state?: BridgeDashboardState; error?: string }>(
  msg: SidePanelActionMessage,
): Promise<T> {
  const resp = (await chrome.runtime.sendMessage(msg)) as T;
  if (!resp?.ok || !resp.state) {
    throw new Error(resp?.error ?? '保存设置失败，请重试');
  }
  return resp;
}

async function sendAction(msg: SidePanelActionMessage): Promise<BridgeDashboardState> {
  const resp = await sendActionRaw<{
    ok: boolean;
    state?: BridgeDashboardState;
    error?: string;
  }>(msg);
  return resp.state!;
}

export function bootstrapSetup(): ReturnType<typeof mountSetupPageApp> | null {
  const root = document.getElementById('setup-app');
  if (!root) return null;

  const detectedExtensionId =
    (typeof chrome !== 'undefined' && chrome.runtime?.id) || 'abcdefghijklmnopabcdefghijklmnop';
  const defaultChatUrl = getPlatformDescriptor(DEFAULT_WEB_MODEL_PLATFORM).newChatUrl;

  const app = mountSetupPageApp(root, {
    detectedExtensionId,
    async checkConnection(reconnect = false) {
      return sendAction({ channel: 'gcb:ui-action', action: 'checkConnection', reconnect });
    },
    async pickHostDir() {
      const resp = await sendActionRaw<{
        ok: boolean;
        directory: string;
        hasHostExe: boolean;
        hostExePath: string;
        state?: BridgeDashboardState;
        error?: string;
      }>({ channel: 'gcb:ui-action', action: 'pickHostDir' });
      return {
        directory: resp.directory,
        hasHostExe: resp.hasHostExe,
        hostExePath: resp.hostExePath,
        state: resp.state!,
      };
    },
    async setHostDir(hostDir) {
      return sendAction({
        channel: 'gcb:ui-action',
        action: 'setHostDir',
        hostDir,
        extensionId: detectedExtensionId,
      });
    },
    async pickWorkspace(allowSubdirectoryDispatch = true) {
      return sendAction({
        channel: 'gcb:ui-action',
        action: 'pickWorkspace',
        allowSubdirectoryDispatch,
      });
    },
    async selectWorkspace(workspaceId) {
      return sendAction({ channel: 'gcb:ui-action', action: 'selectWorkspace', workspaceId });
    },
    async updateWorkspaceOptions(workspaceId, allowSubdirectoryDispatch) {
      return sendAction({
        channel: 'gcb:ui-action',
        action: 'updateWorkspaceOptions',
        workspaceId,
        allowSubdirectoryDispatch,
      });
    },
    async revokeWorkspace(workspaceId) {
      return sendAction({ channel: 'gcb:ui-action', action: 'revokeWorkspace', workspaceId });
    },
    async installDockAgent(params) {
      return sendAction({
        channel: 'gcb:ui-action',
        action: 'installDockAgent',
        target: params.target,
        chromeUserDataDir: params.chromeUserDataDir,
        chromeProfileDirectory: params.chromeProfileDirectory,
      });
    },
    async savePreferences(patch) {
      return sendAction({
        channel: 'gcb:ui-action',
        action: 'updatePreferences',
        patch,
      });
    },
    async openGeminiWeb() {
      if (typeof chrome !== 'undefined' && typeof chrome.tabs?.create === 'function') {
        await createUngroupedTab({ url: defaultChatUrl });
      } else {
        window.open(defaultChatUrl, '_blank', 'noopener');
      }
    },
    async openCompactGeminiWindow(url = defaultChatUrl) {
      if (typeof chrome !== 'undefined' && chrome.windows?.create) {
        await chrome.windows.create({
          url,
          type: 'normal',
          width: 1020,
          height: 760,
          focused: true,
        });
      } else if (typeof chrome !== 'undefined' && typeof chrome.tabs?.create === 'function') {
        await createUngroupedTab({ url });
      } else {
        window.open(url, '_blank', 'noopener,width=1020,height=760');
      }
    },
  });

  if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== 'local' || !changes[PREFERENCES_STORAGE_KEY]?.newValue) return;
      const nextPrefs = changes[PREFERENCES_STORAGE_KEY].newValue as Partial<BridgePreferences>;
      app.syncExternalPreferences?.(nextPrefs);
    });
  }

  // Hydrate persisted global preferences directly from chrome.storage.local first so
  // page open/refresh always reflects saved defaults immediately (without being masked
  // by an unrelated active tab's per-conversation override).
  const initialPrefsPromise =
    typeof chrome !== 'undefined' && chrome.storage?.local
      ? loadPreferences()
          .then((prefs) => {
            app.hydrateInitialPreferences?.(prefs);
            return prefs;
          })
          .catch(() => null)
      : Promise.resolve(null);

  let checkConnectionCompleted = false;

  if (typeof chrome !== 'undefined' && typeof chrome.runtime?.sendMessage === 'function') {
    void sendAction({ channel: 'gcb:ui-action', action: 'getState' })
      .then(async (st) => {
        await initialPrefsPromise;
        if (!checkConnectionCompleted) {
          app.updateDashboard(st);
        }
      })
      .catch(() => undefined);

    void sendAction({ channel: 'gcb:ui-action', action: 'checkConnection' })
      .then(async (st) => {
        await initialPrefsPromise;
        checkConnectionCompleted = true;
        app.updateDashboard(st);
      })
      .catch(() => undefined);
  }

  return app;
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => {
      bootstrapSetup();
    }, { once: true });
  } else {
    bootstrapSetup();
  }
}
