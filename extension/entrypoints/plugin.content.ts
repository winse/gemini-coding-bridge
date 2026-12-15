import { defineContentScript } from 'wxt/sandbox';
import { runDynamicPluginContentScript } from '../src/plugin/content-runner';

/**
 * Runtime-registered universal Lite Plugin content script (content-scripts/plugin.js).
 * Not added to static manifest.json content_scripts and adds zero install-time host_permissions;
 * dynamically mounted onto active plugin origins via chrome.scripting.registerContentScripts.
 */
export default defineContentScript({
  registration: 'runtime',
  matches: [],
  runAt: 'document_idle',
  allFrames: false,

  main(ctx) {
    void runDynamicPluginContentScript(ctx);
  },
});
