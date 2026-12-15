import { defineContentScript } from 'wxt/sandbox';
import { installBackgroundKeepAlive } from '../src/inpage/background-keepalive';
import { listBuiltinPlatformMatchPatterns } from '../src/platform/registry';

/**
 * MAIN-world `document_start` shim for built-in platforms (`gemini` & `aistudio`).
 * External plugins register `content-scripts/keepalive.js` dynamically on their own origins.
 */
export default defineContentScript({
  matches: listBuiltinPlatformMatchPatterns(),
  runAt: 'document_start',
  world: 'MAIN',
  allFrames: false,

  main() {
    if (window.top !== window) return;
    installBackgroundKeepAlive(window, document);
  },
});
