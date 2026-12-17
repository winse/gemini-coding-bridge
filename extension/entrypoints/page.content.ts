import { defineContentScript } from 'wxt/sandbox';
import {
  inspectGeminiComposerToolsWithMenu,
  readGeminiComposerToolsSnapshot,
  toggleGeminiComposerTool,
} from '../src/adapter/gemini/composer-tools';
import {
  bootstrapPlatformContentScript,
  PlatformExtraCommandContext,
} from '../src/inpage/content-bootstrap';
import {
  COMPILE_ENABLE_GOOGLE,
  listCompiledMatchPatterns,
} from '../src/platform/build-config';
import { findPlatformByHostname } from '../src/platform/registry';

export async function handleNativeComposerToolCommand(
  ctx: PlatformExtraCommandContext,
): Promise<boolean> {
  const { msg, doc, focusGuard, sendResponse } = ctx;
  if (msg.cmd === 'getComposerTools') {
    const composerTools = msg.openMenu
      ? await focusGuard.run('getComposerTools', () => inspectGeminiComposerToolsWithMenu(doc))
      : readGeminiComposerToolsSnapshot(doc);
    sendResponse({ ok: true, composerTools });
    return true;
  }
  if (msg.cmd === 'toggleComposerTool' && typeof msg.toolIdOrLabel === 'string') {
    const targetTool = msg.toolIdOrLabel;
    const composerTools = await focusGuard.run('toggleComposerTool', () =>
      toggleGeminiComposerTool(doc, targetTool),
    );
    sendResponse({ ok: true, composerTools });
    return true;
  }
  return false;
}

/**
 * Unified model-page content script (`content-scripts/page.js`).
 * Statically matched ONLY to the platforms included in the active compile-time build flavor
 * (`google` = Gemini + AI Studio, `chatgpt` = ChatGPT Web, `all` = Gemini + AI Studio + ChatGPT).
 */
export default defineContentScript({
  matches: listCompiledMatchPatterns(),
  runAt: 'document_idle',
  allFrames: false,

  main(ctx) {
    if (window.top !== window) return;
    const desc = findPlatformByHostname(window.location.hostname);
    if (!desc) return;
    bootstrapPlatformContentScript(ctx, {
      platform: desc.id,
      ...(COMPILE_ENABLE_GOOGLE && desc.capabilities.supportsNativeComposerTools
        ? { onExtraCommand: handleNativeComposerToolCommand }
        : {}),
    });
  },
});
