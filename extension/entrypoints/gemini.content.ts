import { defineContentScript } from 'wxt/sandbox';
import {
  deriveConversationKey,
  DomGeminiAdapter,
  isInsideGcbUi,
  readConversationTranscript,
} from '../src/adapter';
import { attachImagesToPageComposer } from '../src/adapter/image-uploader';
import { editUserTurnInPage } from '../src/adapter/turn-editor';
import {
  inspectModelPickerWithMenu,
  readModelPickerSnapshot,
  selectModelPickerOption,
} from '../src/adapter/model-picker';
import {
  findNewChatTriggerElement,
  mountConversationNavigationGuard,
} from '../src/inpage/navigation-guard';
import { mountInPageWorkbenchHost } from '../src/inpage/workbench-host';
import {
  BackgroundToContentMessage,
  ContentToBackgroundMessage,
  ModelPickerChangedMessage,
  NavGuardConfirmedMessage,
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
    const inPageWorkbench = mountInPageWorkbenchHost({ platform: 'gemini' });
    const navGuard = mountConversationNavigationGuard({
      platform: 'gemini',
      onConfirmLeave(target) {
        const msg: NavGuardConfirmedMessage = {
          channel: 'gcb:nav-guard-confirmed',
          targetUrl: target.targetUrl,
          isNewChat: Boolean(target.isNewChat),
        };
        chrome.runtime.sendMessage(msg).catch(() => {});
      },
    });

    let lastReportedModelLabel: string | null = null;
    const emitModelPickerIfChanged = () => {
      const mp = readModelPickerSnapshot(document, 'gemini');
      if (mp.currentLabel && mp.currentLabel !== lastReportedModelLabel) {
        lastReportedModelLabel = mp.currentLabel;
        const mMsg: ModelPickerChangedMessage = {
          channel: 'gcb:model-picker-changed',
          modelPicker: mp,
        };
        chrome.runtime.sendMessage(mMsg).catch(() => {});
      }
    };
    setInterval(emitModelPickerIfChanged, 1200);
    setTimeout(emitModelPickerIfChanged, 400);

    adapter.observe((event) => {
      if (event.type === 'platform_blocked' || event.type === 'native_confirmation_pending') {
        inPageWorkbench.setStatusDot('warn');
      } else if (event.type === 'turn_streaming' || event.snapshot.generating) {
        inPageWorkbench.setStatusDot('busy');
      } else {
        inPageWorkbench.setStatusDot('idle');
      }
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
            } else if (msg.cmd === 'readTranscript') {
              const snap = await adapter.snapshot();
              const transcript = readConversationTranscript(
                document,
                window.location.href,
                snap.documentId,
              );
              sendResponse({ ok: true, transcript });
            } else if (msg.cmd === 'send' && typeof msg.text === 'string' && msg.expected) {
              const receipt = await adapter.send(msg.text, msg.expected);
              sendResponse({ ok: true, receipt });
            } else if (msg.cmd === 'stopGeneration') {
              await adapter.stopGeneration();
              sendResponse({ ok: true });
            } else if (msg.cmd === 'setWorkbenchMode' && msg.mode) {
              const mode = inPageWorkbench.setMode(msg.mode);
              sendResponse({ ok: true, mode });
            } else if (msg.cmd === 'getWorkbenchMode') {
              sendResponse({ ok: true, mode: inPageWorkbench.getMode() });
            } else if (msg.cmd === 'suppressLauncher') {
              const suppressed = Boolean(msg.suppressed);
              inPageWorkbench.setLauncherSuppressed(suppressed);
              if (suppressed) {
                navGuard.updateState({ active: false });
              }
              sendResponse({ ok: true });
            } else if (msg.cmd === 'setNavigationGuard' && msg.guard) {
              navGuard.updateState(msg.guard);
              sendResponse({ ok: true });
            } else if (
              msg.cmd === 'navigateConversation' &&
              typeof msg.conversationKey === 'string' &&
              typeof msg.url === 'string'
            ) {
              const parsed = new URL(msg.url, window.location.origin);
              if (parsed.protocol !== 'https:' || parsed.origin !== window.location.origin) {
                sendResponse({ ok: false, error: 'Refused cross-origin navigation' });
                return;
              }
              navGuard.bypassFor(3000);
              let clickedSpa = false;
              if (msg.conversationKey === 'conv:new') {
                const beforeKey = deriveConversationKey(window.location.pathname, window.location.search);
                const newChatEl = findNewChatTriggerElement(document, 'gemini');
                if (newChatEl) {
                  newChatEl.click();
                  if (beforeKey === 'conv:new') {
                    clickedSpa = true;
                  } else {
                    const deadline = Date.now() + 350;
                    while (Date.now() < deadline) {
                      if (deriveConversationKey(window.location.pathname, window.location.search) === 'conv:new') {
                        clickedSpa = true;
                        break;
                      }
                      await new Promise((r) => setTimeout(r, 35));
                    }
                  }
                }
              }
              const anchors = clickedSpa
                ? []
                : Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'));
              for (const anchor of anchors) {
                if (isInsideGcbUi(anchor)) continue;
                try {
                  const candidate = new URL(anchor.href, window.location.origin);
                  if (
                    candidate.origin === window.location.origin &&
                    deriveConversationKey(candidate.pathname, candidate.search) ===
                      msg.conversationKey
                  ) {
                    anchor.click();
                    clickedSpa = true;
                    break;
                  }
                } catch {
                  // Ignore malformed href
                }
              }
              if (clickedSpa) {
                sendResponse({ ok: true, method: 'spa' });
              } else {
                inPageWorkbench.scheduleReopenAfterReload();
                sendResponse({ ok: true, method: 'reload' });
              }
            } else if (msg.cmd === 'getModelPicker') {
              const modelPicker = msg.openMenu
                ? await inspectModelPickerWithMenu(document, 'gemini')
                : readModelPickerSnapshot(document, 'gemini');
              if (modelPicker.currentLabel) lastReportedModelLabel = modelPicker.currentLabel;
              sendResponse({ ok: true, modelPicker });
            } else if (msg.cmd === 'selectModelOption' && typeof msg.label === 'string') {
              const modelPicker = await selectModelPickerOption(document, 'gemini', msg.label, msg.submenuParent);
              if (modelPicker.currentLabel) lastReportedModelLabel = modelPicker.currentLabel;
              sendResponse({ ok: true, modelPicker });
            } else if (msg.cmd === 'attachImages' && Array.isArray(msg.images)) {
              const result = await attachImagesToPageComposer(document, 'gemini', msg.images);
              sendResponse({ ok: true, ...result });
            } else if (
              msg.cmd === 'editUserTurn' &&
              typeof msg.originalText === 'string' &&
              typeof msg.newText === 'string'
            ) {
              const result = await editUserTurnInPage(document, 'gemini', {
                originalText: msg.originalText,
                newText: msg.newText,
                userTurnIndex: typeof msg.userTurnIndex === 'number' ? msg.userTurnIndex : 0,
              });
              sendResponse({ ok: true, ...result });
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
