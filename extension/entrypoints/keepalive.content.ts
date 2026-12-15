import { defineContentScript } from 'wxt/sandbox';
import { installBackgroundKeepAlive } from '../src/inpage/background-keepalive';

/**
 * MAIN-world `document_start` shim that keeps background GCB worker tabs (Dock / subagents)
 * rendering while hidden. Passive on normal user tabs; see `src/inpage/background-keepalive.ts`.
 */
export default defineContentScript({
  matches: [
    'https://gemini.google.com/*',
    'https://aistudio.google.com/*',
    'https://chatgpt.com/*',
  ],
  runAt: 'document_start',
  world: 'MAIN',
  allFrames: false,

  main() {
    if (window.top !== window) return;
    installBackgroundKeepAlive(window, document);
  },
});
