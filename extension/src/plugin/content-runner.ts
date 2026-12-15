import type { ContentScriptContext } from 'wxt/client';
import { bootstrapPlatformContentScript } from '../inpage/content-bootstrap';
import {
  findPlatformByHostname,
  hydratePluginRegistryFromStorage,
} from '../platform/registry';

export async function runDynamicPluginContentScript(
  ctx: ContentScriptContext,
  win: Window = window,
  doc: Document = document,
): Promise<boolean> {
  if (win.top !== win) return false;
  await hydratePluginRegistryFromStorage();
  const desc = findPlatformByHostname(win.location.hostname);
  if (!desc || !desc.isPlugin) {
    return false;
  }
  bootstrapPlatformContentScript(ctx, {
    platform: desc.id,
    doc,
    win,
  });
  return true;
}
