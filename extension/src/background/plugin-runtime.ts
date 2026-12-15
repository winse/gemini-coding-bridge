import {
  DEFAULT_WEB_MODEL_PLATFORM,
  hydratePluginRegistryFromStorage,
  isRegisteredPlatformId,
  listLoadedPluginSpecs,
  registerPluginPlatforms,
} from '../platform/registry';
import {
  LOADED_PLUGINS_STORAGE_KEY,
  parseValidPluginSpecs,
  PluginRegistrySnapshot,
  WebPlatformPluginSpec,
} from '../plugin/schema';
import { loadPreferences, savePreferences } from '../storage/preferences';
import { BackgroundActionEnv, UiActionInvocation } from './ui-action-env';

const PLUGIN_SCRIPT_ID_PREFIX = 'gcb-plugin-main-';
const PLUGIN_KEEPALIVE_ID_PREFIX = 'gcb-plugin-keepalive-';

void hydratePluginRegistryFromStorage();

export async function hasPluginOriginPermission(matchPattern: string): Promise<boolean> {
  if (typeof chrome === 'undefined' || !chrome.permissions?.contains) {
    return false;
  }
  try {
    return await chrome.permissions.contains({ origins: [matchPattern] });
  } catch {
    return false;
  }
}

export async function enrichPluginRegistryPermissions(
  snapshot: PluginRegistrySnapshot | undefined | null,
): Promise<PluginRegistrySnapshot | undefined> {
  if (!snapshot) return undefined;
  const catalog = await Promise.all(
    (snapshot.catalog ?? []).map(async (item) => ({
      ...item,
      permissionGranted: await hasPluginOriginPermission(item.matchPattern),
    })),
  );
  return {
    ...snapshot,
    catalog,
  };
}

async function syncDynamicPluginContentScripts(
  specs: readonly WebPlatformPluginSpec[],
): Promise<void> {
  if (typeof chrome === 'undefined' || !chrome.scripting?.getRegisteredContentScripts) {
    return;
  }

  const permittedSpecs: WebPlatformPluginSpec[] = [];
  for (const spec of specs) {
    if (await hasPluginOriginPermission(spec.matchPattern)) {
      permittedSpecs.push(spec);
    }
  }

  const desiredMainIds = new Set(permittedSpecs.map((s) => `${PLUGIN_SCRIPT_ID_PREFIX}${s.id}`));
  const desiredKeepIds = new Set(
    permittedSpecs.map((s) => `${PLUGIN_KEEPALIVE_ID_PREFIX}${s.id}`),
  );

  try {
    const existing = await chrome.scripting.getRegisteredContentScripts();
    const staleIds = existing
      .map((s) => s.id)
      .filter(
        (id) =>
          (id.startsWith(PLUGIN_SCRIPT_ID_PREFIX) && !desiredMainIds.has(id)) ||
          (id.startsWith(PLUGIN_KEEPALIVE_ID_PREFIX) && !desiredKeepIds.has(id)),
      );
    if (staleIds.length > 0) {
      await chrome.scripting.unregisterContentScripts({ ids: staleIds }).catch(() => undefined);
    }

    const existingById = new Map(existing.map((s) => [s.id, s]));
    const toRegister: chrome.scripting.RegisteredContentScript[] = [];
    const toUpdateIds: string[] = [];

    for (const spec of permittedSpecs) {
      const mainId = `${PLUGIN_SCRIPT_ID_PREFIX}${spec.id}`;
      const keepId = `${PLUGIN_KEEPALIVE_ID_PREFIX}${spec.id}`;
      const prevMain = existingById.get(mainId);
      if (!prevMain || prevMain.matches?.[0] !== spec.matchPattern) {
        if (prevMain) toUpdateIds.push(mainId);
        toRegister.push({
          id: mainId,
          js: ['content-scripts/plugin.js'],
          matches: [spec.matchPattern],
          runAt: 'document_idle',
          allFrames: false,
        });
      }
      const prevKeep = existingById.get(keepId);
      if (!prevKeep || prevKeep.matches?.[0] !== spec.matchPattern) {
        if (prevKeep) toUpdateIds.push(keepId);
        toRegister.push({
          id: keepId,
          js: ['content-scripts/keepalive.js'],
          matches: [spec.matchPattern],
          runAt: 'document_start',
          world: 'MAIN',
          allFrames: false,
        });
      }
    }

    if (toUpdateIds.length > 0) {
      await chrome.scripting.unregisterContentScripts({ ids: toUpdateIds }).catch(() => undefined);
    }
    if (toRegister.length > 0) {
      await chrome.scripting.registerContentScripts(toRegister);
    }
  } catch {
    // Ignore scripting registration errors in unit tests or unsupported environments
  }
}

export async function syncLoadedPluginsWithBrowser(
  rawSpecs: unknown,
): Promise<WebPlatformPluginSpec[]> {
  const specs = parseValidPluginSpecs(rawSpecs);
  registerPluginPlatforms(specs);

  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    try {
      await chrome.storage.local.set({ [LOADED_PLUGINS_STORAGE_KEY]: specs });
    } catch {
      // Ignore storage write errors
    }
  }

  await syncDynamicPluginContentScripts(specs);

  // If the user's preferredPlatform or dockDefaultPlatform pointed to an uninstalled plugin,
  // reset gracefully back to built-in Gemini Web.
  try {
    const prefs = await loadPreferences();
    const patch: Record<string, unknown> = {};
    if (prefs.preferredPlatform && !isRegisteredPlatformId(prefs.preferredPlatform)) {
      patch.preferredPlatform = DEFAULT_WEB_MODEL_PLATFORM;
    }
    if (prefs.dockDefaultPlatform && !isRegisteredPlatformId(prefs.dockDefaultPlatform)) {
      patch.dockDefaultPlatform = DEFAULT_WEB_MODEL_PLATFORM;
    }
    if (Object.keys(patch).length > 0) {
      await savePreferences(patch);
    }
  } catch {
    // Ignore preference fallback errors
  }

  return specs;
}

export async function handlePluginUiAction(
  env: BackgroundActionEnv,
  call: UiActionInvocation,
): Promise<boolean> {
  const { msg, sendResponse, stateFor } = call;

  const applySnapshotAndRespond = async (snap: PluginRegistrySnapshot) => {
    const specs = await syncLoadedPluginsWithBrowser(snap.loaded);
    const enriched = await enrichPluginRegistryPermissions(snap);
    if (env.hostInfo) {
      env.hostInfo = {
        ...env.hostInfo,
        plugins: specs,
        pluginRegistry: enriched,
      };
    }
    await env.broadcastDashboardState();
    sendResponse({
      ok: true,
      pluginRegistry: enriched,
      state: await stateFor(),
    });
  };

  switch (msg.action) {
    case 'reloadPlugins': {
      const snap = await env.hostClient.reloadPlugins();
      await applySnapshotAndRespond(snap);
      return true;
    }
    case 'installPlugin': {
      const snap = await env.hostClient.installPlugin(msg.pluginId);
      await applySnapshotAndRespond(snap);
      return true;
    }
    case 'uninstallPlugin': {
      const snap = await env.hostClient.uninstallPlugin(msg.pluginId);
      await applySnapshotAndRespond(snap);
      return true;
    }
    case 'syncPluginPermissions': {
      await syncDynamicPluginContentScripts(listLoadedPluginSpecs());
      if (env.hostInfo?.pluginRegistry) {
        env.hostInfo = {
          ...env.hostInfo,
          pluginRegistry: await enrichPluginRegistryPermissions(env.hostInfo.pluginRegistry),
        };
      }
      await env.broadcastDashboardState();
      sendResponse({
        ok: true,
        pluginRegistry: env.hostInfo?.pluginRegistry,
        state: await stateFor(),
      });
      return true;
    }
    default:
      return false;
  }
}
