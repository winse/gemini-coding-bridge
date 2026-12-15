import { defineContentScript } from 'wxt/sandbox';
import {
  inspectGeminiComposerToolsWithMenu,
  readGeminiComposerToolsSnapshot,
  toggleGeminiComposerTool,
} from '../src/adapter/gemini/composer-tools';
import { bootstrapPlatformContentScript } from '../src/inpage/content-bootstrap';
import { getPlatformDescriptor } from '../src/platform/registry';

export default defineContentScript({
  matches: [getPlatformDescriptor('gemini').matchPattern],
  runAt: 'document_idle',
  allFrames: false,

  main(ctx) {
    bootstrapPlatformContentScript(ctx, {
      platform: 'gemini',
      async onExtraCommand({ msg, doc, focusGuard, sendResponse }) {
        if (msg.cmd === 'getComposerTools') {
          const composerTools = msg.openMenu
            ? await focusGuard.run('getComposerTools', () =>
                inspectGeminiComposerToolsWithMenu(doc),
              )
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
      },
    });
  },
});
