import {
  DEFAULT_WEB_MODEL_PLATFORM,
  getPlatformDescriptor,
} from '../../src/platform/registry';
import { BridgeDashboardState, SidePanelActionMessage } from '../../src/runtime-messages';
import {
  BridgePreferences,
  PREFERENCES_STORAGE_KEY,
} from '../../src/storage/preferences';
import { mountSetupPageApp } from './ui';

async function sendAction(msg: SidePanelActionMessage): Promise<BridgeDashboardState> {
  const resp = (await chrome.runtime.sendMessage(msg)) as {
    ok: boolean;
    state?: BridgeDashboardState;
    error?: string;
  };
  if (!resp?.ok || !resp.state) {
    throw new Error(resp?.error ?? '保存设置失败，请重试');
  }
  return resp.state;
}

function bootstrapSetup(): void {
  const root = document.getElementById('setup-app');
  if (!root) return;

  const detectedExtensionId =
    (typeof chrome !== 'undefined' && chrome.runtime?.id) || 'abcdefghijklmnopabcdefghijklmnop';
  const defaultChatUrl = getPlatformDescriptor(DEFAULT_WEB_MODEL_PLATFORM).newChatUrl;

  const app = mountSetupPageApp(root, {
    detectedExtensionId,
    async checkConnection() {
      return sendAction({ channel: 'gcb:ui-action', action: 'checkConnection' });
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
      if (typeof chrome !== 'undefined' && chrome.tabs?.create) {
        await chrome.tabs.create({ url: defaultChatUrl });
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
      } else if (typeof chrome !== 'undefined' && chrome.tabs?.create) {
        await chrome.tabs.create({ url });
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
}

if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', bootstrapSetup, { once: true });
  } else {
    bootstrapSetup();
  }
}
