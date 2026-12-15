import { defineContentScript } from 'wxt/sandbox';
import {
  deriveChatGptConversationKey,
  DomChatGptAdapter,
  readChatGptTranscript,
  writeChatGptInput,
} from '../src/adapter/chatgpt';
import { readAccountIdentity } from '../src/adapter/common/account';
import {
  attachMixedFilesToPageComposer,
  removeMixedFilesFromPageComposer,
} from '../src/adapter/common/composer-attachments';
import { isInsideGcbUi } from '../src/adapter/common/dom';
import {
  findPageComposerInput,
  inspectAttachedImagesInPageComposer,
} from '../src/adapter/common/image-uploader';
import {
  ensureModelSelectionApplied,
  inspectModelPickerWithMenu,
  readModelPickerSnapshot,
  selectModelPickerOption,
} from '../src/adapter/common/model-picker';
import { mountNativeDomCompactor } from '../src/adapter/common/native-dom-compactor';
import {
  performNativeSidebarAction,
  readActiveConversationTitle,
  readSidebarConversations,
} from '../src/adapter/common/sidebar-conversations';
import {
  isLiveModelPageSupported,
  watchSupportedModelPage,
} from '../src/adapter/common/supported-pages';
import { editUserTurnInPage } from '../src/adapter/common/turn-editor';
import { setBackgroundKeepAliveFlag } from '../src/inpage/background-keepalive';
import {
  createContentScriptContextGuard,
  isExtensionContextInvalidatedError,
  isExtensionContextValid,
} from '../src/inpage/extension-context';
import {
  createHostFocusGuard,
  registerHostFocusGuard,
  unregisterHostFocusGuard,
} from '../src/inpage/focus-guard';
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
import { loadPreferences } from '../src/storage/preferences';

export default defineContentScript({
  matches: ['https://chatgpt.com/*'],
  runAt: 'document_idle',
  allFrames: false,

  main(ctx) {
    if (window.top !== window) {
      return;
    }

    const contextGuard = createContentScriptContextGuard(ctx);
    if (!contextGuard.isValid()) {
      return;
    }

    const adapter = new DomChatGptAdapter();
    let isPageGenerating = false;
    const domCompactor = mountNativeDomCompactor({
      platform: 'chatgpt',
      enabled: true,
      isGenerating: () => isPageGenerating,
    });
    contextGuard.onInvalidated(() => domCompactor.dispose({ preserveDom: true }));

    const initialPageSupported = isLiveModelPageSupported(
      'chatgpt',
      window.location.href,
      document,
    );
    const inPageWorkbench = mountInPageWorkbenchHost({
      platform: 'chatgpt',
      initialPageSupported,
      onModeChange(nextMode) {
        domCompactor.setWorkbenchOccluded(nextMode === 'full');
      },
      onContextInvalidated() {
        contextGuard.markInvalidated();
      },
    });
    const focusGuard = createHostFocusGuard({
      doc: document,
      target: {
        isWorkbenchFocused: () => inPageWorkbench.hasWorkbenchFocus(),
        isWorkbenchOccludingPage: () => inPageWorkbench.getMode() === 'full',
        restoreWorkbenchFocus: (reason) => inPageWorkbench.restoreWorkbenchFocus(reason),
        isInsideWorkbenchHost: (node) => inPageWorkbench.isInsideHost(node),
      },
    });
    registerHostFocusGuard(document, focusGuard);
    contextGuard.onInvalidated(() => {
      unregisterHostFocusGuard(document, focusGuard);
      focusGuard.dispose();
      inPageWorkbench.handleContextInvalidated();
    });
    domCompactor.setWorkbenchOccluded(inPageWorkbench.getMode() === 'full');
    void loadPreferences()
      .then((prefs) => {
        if (!contextGuard.isValid()) return;
        domCompactor.setEnabled(prefs.compactNativePageHistory !== false);
        domCompactor.setWorkbenchOccluded(inPageWorkbench.getMode() === 'full');
      })
      .catch(() => {});
    if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
      const onStorageChanged = (
        changes: Record<string, chrome.storage.StorageChange>,
        area: string,
      ) => {
        if (!contextGuard.isValid()) return;
        if (area !== 'local' || !changes.gcb_preferences_v1?.newValue) return;
        const nextPrefs = changes.gcb_preferences_v1.newValue as {
          compactNativePageHistory?: boolean;
        };
        domCompactor.setEnabled(nextPrefs.compactNativePageHistory !== false);
        domCompactor.setWorkbenchOccluded(inPageWorkbench.getMode() === 'full');
      };
      try {
        chrome.storage.onChanged.addListener(onStorageChanged);
        contextGuard.onInvalidated(() => {
          try {
            chrome.storage.onChanged.removeListener(onStorageChanged);
          } catch {
            // Extension context already invalidated
          }
        });
      } catch (err) {
        if (isExtensionContextInvalidatedError(err) || !isExtensionContextValid()) {
          contextGuard.markInvalidated();
          return;
        }
      }
    }

    const navGuard = mountConversationNavigationGuard({
      platform: 'chatgpt',
      onConfirmLeave(target) {
        const msg: NavGuardConfirmedMessage = {
          channel: 'gcb:nav-guard-confirmed',
          targetUrl: target.targetUrl,
          isNewChat: Boolean(target.isNewChat),
        };
        void contextGuard.sendMessage(msg);
      },
    });
    contextGuard.onInvalidated(() => navGuard.dispose());

    let lastReportedModelLabel: string | null = null;
    let lastReportedModelId: string | undefined = undefined;
    let lastReportedModelDisabled: boolean | undefined = undefined;
    const reportModelPickerSnapshot = (
      mp: ReturnType<typeof readModelPickerSnapshot>,
      force = false,
    ) => {
      if (!contextGuard.isValid() || !mp.currentLabel) return;
      const disabled = Boolean(mp.triggerDisabled);
      if (
        force ||
        mp.currentLabel !== lastReportedModelLabel ||
        mp.modelId !== lastReportedModelId ||
        disabled !== lastReportedModelDisabled
      ) {
        lastReportedModelLabel = mp.currentLabel;
        lastReportedModelId = mp.modelId;
        lastReportedModelDisabled = disabled;
        const mMsg: ModelPickerChangedMessage = {
          channel: 'gcb:model-picker-changed',
          modelPicker: mp,
        };
        void contextGuard.sendMessage(mMsg);
      }
    };
    const emitModelPickerIfChanged = () => {
      if (!contextGuard.isValid() || !inPageWorkbench.isPageSupported()) return;
      reportModelPickerSnapshot(readModelPickerSnapshot(document, 'chatgpt'));
    };

    const pageSupport = watchSupportedModelPage({
      platform: 'chatgpt',
      onChange(supported) {
        if (!contextGuard.isValid()) return;
        inPageWorkbench.setPageSupported(supported);
        if (!supported) {
          navGuard.updateState({ active: false });
        } else {
          emitModelPickerIfChanged();
          void adapter
            .snapshot()
            .then((snapshot) => {
              if (!contextGuard.isValid()) return;
              const msg: ContentToBackgroundMessage = {
                channel: 'gcb:adapter-event',
                event: { type: 'snapshot', snapshot },
              };
              return contextGuard.sendMessage(msg);
            })
            .catch(() => {});
        }
      },
    });
    contextGuard.onInvalidated(() => pageSupport.dispose());
    const modelPickerInterval = setInterval(emitModelPickerIfChanged, 1200);
    const modelPickerInitTimer = setTimeout(emitModelPickerIfChanged, 400);
    contextGuard.onInvalidated(() => {
      clearInterval(modelPickerInterval);
      clearTimeout(modelPickerInitTimer);
    });

    const stopObserving = adapter.observe((event) => {
      if (!contextGuard.isValid()) return;
      isPageGenerating = Boolean(event.snapshot.generating);
      if (!isPageGenerating) {
        domCompactor.scan();
      }
      if (event.type === 'platform_blocked') {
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
      void contextGuard.sendMessage(msg);
    });
    contextGuard.onInvalidated(() => stopObserving());

    const onRuntimeMessage = (
      raw: unknown,
      sender: chrome.runtime.MessageSender,
      rawSendResponse: (response?: unknown) => void,
    ) => {
      const runtimeId = contextGuard.getRuntimeId();
      if (!runtimeId || sender.id !== runtimeId) {
        return false;
      }
      if (!raw || typeof raw !== 'object') {
        return false;
      }
      const msg = raw as Partial<BackgroundToContentMessage>;
      if (msg.channel !== 'gcb:content-cmd') {
        return false;
      }
      const sendResponse = (payload: unknown) =>
        contextGuard.safeSendResponse(rawSendResponse, payload);

      void (async () => {
        try {
          if (msg.cmd === 'snapshot') {
            const snapshot = await adapter.snapshot();
            const conversationTitle = readActiveConversationTitle(
              document,
              'chatgpt',
              window.location.href,
            );
            sendResponse({
              ok: true,
              snapshot: {
                ...snapshot,
                ...(conversationTitle ? { conversationTitle } : {}),
                workbenchFull: inPageWorkbench.getMode() === 'full',
              },
            });
          } else if (msg.cmd === 'getSidebarConversations') {
            const conversations = readSidebarConversations(
              document,
              'chatgpt',
              window.location.href,
            );
            const activeTitle = readActiveConversationTitle(
              document,
              'chatgpt',
              window.location.href,
            );
            sendResponse({ ok: true, conversations, activeTitle });
          } else if (
            msg.cmd === 'sidebarAction' &&
            typeof msg.conversationKey === 'string' &&
            typeof msg.action === 'string'
          ) {
            const conversationKey = msg.conversationKey;
            const sidebarAction = msg.action;
            const result = await focusGuard.run('sidebarAction', () =>
              performNativeSidebarAction(document, 'chatgpt', window.location.href, {
                conversationKey,
                action: sidebarAction,
                titleHint: typeof msg.titleHint === 'string' ? msg.titleHint : undefined,
                newTitle: typeof msg.newTitle === 'string' ? msg.newTitle : undefined,
              }),
            );
            sendResponse({ ok: true, ...result });
          } else if (msg.cmd === 'readTranscript') {
            const snap = await adapter.snapshot();
            const transcript = readChatGptTranscript(
              document,
              window.location.href,
              snap.documentId,
            );
            sendResponse({ ok: true, transcript });
          } else if (msg.cmd === 'send' && typeof msg.text === 'string' && msg.expected) {
            const sendText = msg.text;
            const sendExpected = msg.expected;
            const receipt = await focusGuard.run('send', async () => {
              if (msg.desiredModel) {
                try {
                  const applied = await ensureModelSelectionApplied(
                    document,
                    'chatgpt',
                    msg.desiredModel,
                  );
                  reportModelPickerSnapshot(applied);
                } catch {
                  // Best-effort model sync before sending
                }
              } else {
                reportModelPickerSnapshot(readModelPickerSnapshot(document, 'chatgpt'));
              }
              const sendOpts = {
                ...(msg.replaceDraft || inPageWorkbench.getMode() === 'full'
                  ? { replaceDraft: true }
                  : {}),
                ...(msg.attachment ? { attachment: msg.attachment } : {}),
              };
              return adapter.send(
                sendText,
                sendExpected,
                Object.keys(sendOpts).length > 0 ? sendOpts : undefined,
              );
            });
            sendResponse({ ok: true, receipt });
          } else if (msg.cmd === 'stopGeneration') {
            await focusGuard.run('stopGeneration', () => adapter.stopGeneration());
            sendResponse({ ok: true });
          } else if (msg.cmd === 'retryLastTurn') {
            const retryResult = await focusGuard.run('retryLastTurn', () =>
              adapter.retryLastTurn(msg.options),
            );
            sendResponse({ ok: true, retryResult });
          } else if (msg.cmd === 'setWorkbenchMode' && msg.mode) {
            if (msg.mode !== 'hidden') {
              const supportedNow = pageSupport.recheck();
              inPageWorkbench.setPageSupported(supportedNow);
              if (!supportedNow) {
                sendResponse({
                  ok: false,
                  error: '当前页面不是受支持的 ChatGPT 对话页或未检测到输入框，无法打开主工作台',
                });
                return;
              }
            }
            const mode = inPageWorkbench.setMode(msg.mode);
            sendResponse({ ok: true, mode });
          } else if (msg.cmd === 'getAccountIdentity') {
            sendResponse({
              ok: true,
              identity: readAccountIdentity(document, window.location.href),
            });
          } else if (msg.cmd === 'getWorkbenchMode') {
            sendResponse({ ok: true, mode: inPageWorkbench.getMode() });
          } else if (msg.cmd === 'suppressLauncher') {
            const suppressed = Boolean(msg.suppressed);
            inPageWorkbench.setLauncherSuppressed(suppressed);
            if (suppressed) setBackgroundKeepAliveFlag(document, true);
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
              const beforeKey = deriveChatGptConversationKey(
                window.location.pathname,
                window.location.search,
              );
              const newChatEl = findNewChatTriggerElement(document, 'chatgpt');
              if (newChatEl) {
                newChatEl.click();
                if (beforeKey === 'conv:new') {
                  clickedSpa = true;
                } else {
                  const deadline = Date.now() + 350;
                  while (Date.now() < deadline) {
                    if (
                      deriveChatGptConversationKey(
                        window.location.pathname,
                        window.location.search,
                      ) === 'conv:new'
                    ) {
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
                  deriveChatGptConversationKey(candidate.pathname, candidate.search) ===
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
          } else if (msg.cmd === 'clearComposerDraft') {
            const comp = findPageComposerInput(document, 'chatgpt');
            if (comp) {
              writeChatGptInput(comp, '');
            }
            sendResponse({ ok: true });
          } else if (msg.cmd === 'getModelPicker') {
            const modelPicker = msg.openMenu
              ? await focusGuard.run('getModelPicker', () =>
                  inspectModelPickerWithMenu(document, 'chatgpt'),
                )
              : readModelPickerSnapshot(document, 'chatgpt');
            if (modelPicker.currentLabel) {
              lastReportedModelLabel = modelPicker.currentLabel;
              lastReportedModelId = modelPicker.modelId;
              lastReportedModelDisabled = Boolean(modelPicker.triggerDisabled);
            }
            sendResponse({ ok: true, modelPicker });
          } else if (msg.cmd === 'selectModelOption' && typeof msg.label === 'string') {
            const targetLabel = msg.label;
            const modelPicker = await focusGuard.run('selectModelOption', () =>
              selectModelPickerOption(document, 'chatgpt', targetLabel, msg.submenuParent),
            );
            if (modelPicker.currentLabel) {
              lastReportedModelLabel = modelPicker.currentLabel;
              lastReportedModelId = modelPicker.modelId;
              lastReportedModelDisabled = Boolean(modelPicker.triggerDisabled);
            }
            sendResponse({ ok: true, modelPicker });
          } else if (msg.cmd === 'applyModelSelection' && msg.selection) {
            const targetSelection = msg.selection;
            const modelPicker = await focusGuard.run('applyModelSelection', () =>
              ensureModelSelectionApplied(document, 'chatgpt', targetSelection),
            );
            if (modelPicker.currentLabel) {
              lastReportedModelLabel = modelPicker.currentLabel;
              lastReportedModelId = modelPicker.modelId;
              lastReportedModelDisabled = Boolean(modelPicker.triggerDisabled);
            }
            sendResponse({ ok: true, modelPicker });
          } else if (msg.cmd === 'attachImages' && Array.isArray(msg.images)) {
            const imagesToAttach = msg.images;
            const result = await focusGuard.run('attachImages', () =>
              attachMixedFilesToPageComposer(document, 'chatgpt', imagesToAttach, {
                preserveFocus: Boolean(msg.preserveFocus),
                ...(typeof msg.uploadSettleTimeoutMs === 'number'
                  ? { uploadSettleTimeoutMs: msg.uploadSettleTimeoutMs }
                  : {}),
              }),
            );
            sendResponse({ ok: true, ...result });
          } else if (msg.cmd === 'inspectAttachedImages') {
            const result = await inspectAttachedImagesInPageComposer(
              document,
              typeof msg.waitForSettleMs === 'number' ? msg.waitForSettleMs : 0,
            );
            sendResponse({ ok: true, ...result });
          } else if (msg.cmd === 'removeAttachedImages') {
            const result = await focusGuard.run('removeAttachedImages', () =>
              removeMixedFilesFromPageComposer(document, 'chatgpt', {
                removeAll: Boolean(msg.removeAll),
                names: Array.isArray(msg.names) ? msg.names : undefined,
                indices: Array.isArray(msg.indices) ? msg.indices : undefined,
                count: typeof msg.count === 'number' ? msg.count : undefined,
                preserveFocus: Boolean(msg.preserveFocus),
              }),
            );
            sendResponse({ ok: true, ...result });
          } else if (
            msg.cmd === 'editUserTurn' &&
            typeof msg.originalText === 'string' &&
            typeof msg.newText === 'string'
          ) {
            const originalText = msg.originalText;
            const newText = msg.newText;
            const result = await focusGuard.run('editUserTurn', async () => {
              if (msg.desiredModel) {
                try {
                  const appliedPicker = await ensureModelSelectionApplied(
                    document,
                    'chatgpt',
                    msg.desiredModel,
                  );
                  reportModelPickerSnapshot(appliedPicker);
                } catch {
                  // Best-effort model sync before editing
                }
              }
              return editUserTurnInPage(
                document,
                'chatgpt',
                {
                  originalText,
                  newText,
                  userTurnIndex: typeof msg.userTurnIndex === 'number' ? msg.userTurnIndex : 0,
                  domMessageKey:
                    typeof msg.domMessageKey === 'string' ? msg.domMessageKey : undefined,
                  targetSessionId:
                    typeof msg.targetSessionId === 'string' ? msg.targetSessionId : undefined,
                  hydratedMentionContext:
                    typeof msg.hydratedMentionContext === 'string'
                      ? msg.hydratedMentionContext
                      : undefined,
                  desiredModel: msg.desiredModel,
                  modelChanged: Boolean(msg.modelChanged),
                  images: Array.isArray(msg.images) ? msg.images : undefined,
                  addedImages: Array.isArray(msg.addedImages) ? msg.addedImages : undefined,
                  removedImageNames: Array.isArray(msg.removedImageNames)
                    ? msg.removedImageNames
                    : undefined,
                  imagesModified: Boolean(msg.imagesModified),
                },
                window.location.href,
              );
            });
            if (result.method === 'native-edit') {
              const snap = await adapter.snapshot();
              adapter.armSubmissionCycleAfterEdit(
                {
                  ...snap,
                  assistantTurnCount: result.baselineAssistantCount ?? 0,
                  assistantMessageKey: result.baselineAssistantKey ?? null,
                },
                result.replacedAssistantTexts ?? [],
              );
            }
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
    };

    try {
      chrome.runtime.onMessage.addListener(onRuntimeMessage);
      contextGuard.onInvalidated(() => {
        try {
          chrome.runtime.onMessage.removeListener(onRuntimeMessage);
        } catch {
          // Extension context already invalidated
        }
      });
    } catch (err) {
      if (isExtensionContextInvalidatedError(err) || !isExtensionContextValid()) {
        contextGuard.markInvalidated();
      }
    }
  },
});
