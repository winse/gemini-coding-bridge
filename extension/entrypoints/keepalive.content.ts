import { defineContentScript } from 'wxt/sandbox';
import { installBackgroundKeepAlive } from '../src/inpage/background-keepalive';
import { listCompiledMatchPatterns } from '../src/platform/build-config';

/**
 * MAIN-world `document_start` shim for compiled platforms in the active build flavor.
 * Intentionally imports only `build-config` + `background-keepalive` so `keepalive.js` stays ~4 KB.
 */
export default defineContentScript({
  matches: listCompiledMatchPatterns(),
  runAt: 'document_start',
  world: 'MAIN',
  allFrames: false,

  main() {
    if (window.top !== window) return;
    installBackgroundKeepAlive(window, document);
  },
});
