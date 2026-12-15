import {
  hydratePluginRegistryFromStorage,
  registerPluginPlatforms,
} from '../../src/platform/registry';
import { BridgeDashboardState, SidePanelActionMessage } from '../../src/runtime-messages';
import { mountSetupPageApp } from './ui';

async function sendAction(msg: SidePanelActionMessage): Promise<BridgeDashboardState> {
  const resp = (await chrome.runtime.sendMessage(msg)) as {
    ok: boolean;
    state?: BridgeDashboardState;
    error?: string;
  };
  if (!resp?.ok || !resp.state) {
    throw new Error(resp?.error ?? '执行配置操作失败');
  }
  if (resp.state.hostInfo?.plugins) {
    registerPluginPlatforms(resp.state.hostInfo.plugins);
  }
  return resp.state;
}

async function requestOriginPermissionIfSupported(matchPattern?: string): Promise<void> {
  if (!matchPattern || typeof chrome === 'undefined' || !chrome.permissions?.request) {
    return;
  }
  const granted = await chrome.permissions.request({ origins: [matchPattern] });
  if (!granted) {
    throw new Error(`未授予 ${matchPattern} 域名访问权限，插件脚本暂未激活`);
  }
}

function bootstrapSetup(): void {
  const root = document.getElementById('setup-app');
  if (!root) return;

  void hydratePluginRegistryFromStorage();

  const detectedExtensionId =
    (typeof chrome !== 'undefined' && chrome.runtime?.id) || 'abcdefghijklmnopabcdefghijklmnop';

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
    async installPlugin(pluginId, matchPattern) {
      // Request optional host permission synchronously inside the user gesture before RPC roundtrip
      await requestOriginPermissionIfSupported(matchPattern).catch(() => undefined);
      await sendAction({
        channel: 'gcb:ui-action',
        action: 'installPlugin',
        pluginId,
      });
      return sendAction({ channel: 'gcb:ui-action', action: 'syncPluginPermissions' });
    },
    async uninstallPlugin(pluginId) {
      return sendAction({
        channel: 'gcb:ui-action',
        action: 'uninstallPlugin',
        pluginId,
      });
    },
    async reloadPlugins() {
      return sendAction({ channel: 'gcb:ui-action', action: 'reloadPlugins' });
    },
    async authorizePluginOrigin(matchPattern) {
      await requestOriginPermissionIfSupported(matchPattern);
      return sendAction({ channel: 'gcb:ui-action', action: 'syncPluginPermissions' });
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
        await chrome.tabs.create({ url: 'https://gemini.google.com/app' });
      } else {
        window.open('https://gemini.google.com/app', '_blank', 'noopener');
      }
    },
    async openCompactGeminiWindow(url = 'https://gemini.google.com/app') {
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

  void sendAction({ channel: 'gcb:ui-action', action: 'checkConnection' })
    .then((st) => app.updateDashboard(st))
    .catch(() => undefined);
}

bootstrapSetup();
