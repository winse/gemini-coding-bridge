import { defineContentScript } from 'wxt/sandbox';
import { DomGeminiAdapter } from '../src/adapter';
import {
  BackgroundToContentMessage,
  ContentToBackgroundMessage,
} from '../src/runtime-messages';

export default defineContentScript({
  matches: ['https://gemini.google.com/*'],
  runAt: 'document_idle',
  allFrames: false,

  main() {
    if (window.top !== window) {
      return;
    }

    const adapter = new DomGeminiAdapter();

    adapter.observe((event) => {
      const msg: ContentToBackgroundMessage = {
        channel: 'gcb:adapter-event',
        event,
      };
      chrome.runtime.sendMessage(msg).catch(() => {});
    });

    chrome.runtime.onMessage.addListener(
      (raw: unknown, sender, sendResponse) => {
        if (sender.id !== chrome.runtime.id) {
          return false;
        }
        if (!raw || typeof raw !== 'object') {
          return false;
        }
        const msg = raw as Partial<BackgroundToContentMessage>;
        if (msg.channel !== 'gcb:content-cmd') {
          return false;
        }

        void (async () => {
          try {
            if (msg.cmd === 'snapshot') {
              const snapshot = await adapter.snapshot();
              sendResponse({ ok: true, snapshot });
            } else if (msg.cmd === 'send' && typeof msg.text === 'string' && msg.expected) {
              const receipt = await adapter.send(msg.text, msg.expected);
              sendResponse({ ok: true, receipt });
            } else if (msg.cmd === 'stopGeneration') {
              await adapter.stopGeneration();
              sendResponse({ ok: true });
            } else {
              sendResponse({ ok: false, error: 'Unsupported content command' });
            }
          } catch (err) {
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        })();

        return true;
      },
    );
  },
});
