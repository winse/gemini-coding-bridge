import { defineContentScript } from 'wxt/sandbox';
import {
  deriveConversationKey,
  DomGeminiAdapter,
  isInsideGcbUi,
  readConversationTranscript,
} from '../src/adapter';
import {
  attachMixedFilesToPageComposer,
  removeMixedFilesFromPageComposer,
} from '../src/adapter/common/composer-attachments';
import {
  findPageComposerInput,
  inspectAttachedImagesInPageComposer,
} from '../src/adapter/common/image-uploader';
import { populateComposer } from '../src/adapter/common/payload';
import {
  inspectGeminiComposerToolsWithMenu,
  readGeminiComposerToolsSnapshot,
  toggleGeminiComposerTool,
} from '../src/adapter/gemini/composer-tools';
import { editUserTurnInPage } from '../src/adapter/common/turn-editor';
import {
  ensureModelSelectionApplied,
  inspectModelPickerWithMenu,
  readModelPickerSnapshot,
  selectModelPickerOption,
} from '../src/adapter/common/model-picker';
import {
  performNativeSidebarAction,
  readActiveConversationTitle,
  readSidebarConversations,
} from '../src/adapter/common/sidebar-conversations';
import {
  isLiveModelPageSupported,
  normalizeGeminiPathname,
  watchSupportedModelPage,
} from '../src/adapter/common/supported-pages';
import {
  findNewChatTriggerElement,
  mountConversationNavigationGuard,
} from '../src/inpage/navigation-guard';
import { readAccountIdentity } from '../src/adapter/common/account';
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
  createInPageConversationOwnershipController,
  isSnapshotRequiringOwnershipCheck,
} from '../src/inpage/conversation-ownership';
import { mountInPageWorkbenchHost } from '../src/inpage/workbench-host';
import { setBackgroundKeepAliveFlag } from '../src/inpage/background-keepalive';
import { mountNativeDomCompactor } from '../src/adapter/common/native-dom-compactor';
import { loadPreferences } from '../src/storage/preferences';
import {
  BackgroundToContentMessage,
  ContentToBackgroundMessage,
  ConversationOwnershipCheckResponse,
  ModelPickerChangedMessage,
  NavGuardConfirmedMessage,
} from '../src/runtime-messages';

export default defineContentScript({
  matches: ['https://gemini.google.com/*'],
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

    const adapter = new DomGeminiAdapter();
    let isPageGenerating = false;
    const domCompactor = mountNativeDomCompactor({
      platform: 'gemini',
      enabled: true,
      isGenerating: () => isPageGenerating,
    });
    contextGuard.onInvalidated(() => domCompactor.dispose({ preserveDom: true }));
    const initialPageSupported = isLiveModelPageSupported('gemini', window.location.href, document);
    const initialSnapshot = adapter.snapshotSync();
    const initialNeedsOwnershipCheck = isSnapshotRequiringOwnershipCheck(initialSnapshot);
    const inPageWorkbench = mountInPageWorkbenchHost({
      platform: 'gemini',
      initialPageSupported,
      initialConversationAutoOpen: initialNeedsOwnershipCheck ? 'pending' : 'allowed',
      initialConversationKey: initialSnapshot.conversationKey,
      onModeChange(nextMode) {
        domCompactor.setWorkbenchOccluded(nextMode === 'full');
      },
      onContextInvalidated() {
        contextGuard.markInvalidated();
      },
    });
    const ownershipController = createInPageConversationOwnershipController({
      workbench: inPageWorkbench,
      readSnapshot: () => adapter.snapshotSync(),
      readAccount: () => readAccountIdentity(document, window.location.href),
      checkOwnership: (req) =>
        contextGuard.sendMessage<ConversationOwnershipCheckResponse>(req),
      isContextValid: () => contextGuard.isValid(),
      initialSnapshot,
    });
    contextGuard.onInvalidated(() => ownershipController.dispose());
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
        const nextPrefs = changes.gcb_preferences_v1.newValue as { compactNativePageHistory?: boolean };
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
      platform: 'gemini',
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
        disabled !== lastReportedModelDisabled
      ) {
        lastReportedModelLabel = mp.currentLabel;
        lastReportedModelDisabled = disabled;
        const mMsg: ModelPickerChangedMessage = {
          channel: 'gcb:model-picker-changed',
          modelPicker: mp,
        };
        void contextGuard.sendMessage(mMsg);
      }
    };
    const emitModelPickerIfChanged = () => {
      if (!contextGuard.isValid()) return;
      ownershipController.checkRouteIfChanged();
      if (!inPageWorkbench.isPageSupported()) return;
      reportModelPickerSnapshot(readModelPickerSnapshot(document, 'gemini'));
    };
    const pageSupport = watchSupportedModelPage({
      platform: 'gemini',
      onChange(supported) {
        if (!contextGuard.isValid()) return;
        if (supported) {
          ownershipController.handlePageSupported();
        }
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
      void contextGuard.sendMessage(msg);
      ownershipController.handleAdapterEvent(event);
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
                'gemini',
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
                'gemini',
                window.location.href,
              );
              const activeTitle = readActiveConversationTitle(
                document,
                'gemini',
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
                performNativeSidebarAction(document, 'gemini', window.location.href, {
                  conversationKey,
                  action: sidebarAction,
                  titleHint: typeof msg.titleHint === 'string' ? msg.titleHint : undefined,
                  newTitle: typeof msg.newTitle === 'string' ? msg.newTitle : undefined,
                }),
              );
              sendResponse({ ok: true, ...result });
            } else if (msg.cmd === 'readTranscript') {
              const snap = await adapter.snapshot();
              const transcript = readConversationTranscript(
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
                    const appliedPicker = await ensureModelSelectionApplied(
                      document,
                      'gemini',
                      msg.desiredModel,
                    );
                    reportModelPickerSnapshot(appliedPicker);
                  } catch {
                    // Best-effort model sync before sending; never block outgoing turn
                  }
                }
                const sendOpts = {
                  // Full-screen workbench only: the native composer is hidden, so stale text is overwritten.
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
                    error: '当前页面不是受支持的 Gemini 对话页或未检测到输入框，无法打开主工作台',
                  });
                  return;
                }
              }
              const mode = inPageWorkbench.setMode(msg.mode);
              sendResponse({ ok: true, mode });
            } else if (msg.cmd === 'getAccountIdentity') {
              sendResponse({ ok: true, identity: readAccountIdentity(document, window.location.href) });
            } else if (msg.cmd === 'getWorkbenchMode') {
              sendResponse({ ok: true, mode: inPageWorkbench.getMode() });
            } else if (msg.cmd === 'suppressLauncher') {
              const suppressed = Boolean(msg.suppressed);
              inPageWorkbench.setLauncherSuppressed(suppressed);
              // Launcher suppression marks a background worker tab (Dock / subagent): keep it
              // rendering while hidden so streamed replies reach the DOM adapter. Stays on after a
              // manual takeover (suppressed=false) because follow-ups reuse the same parked tab.
              if (suppressed) setBackgroundKeepAliveFlag(document, true);
              if (suppressed) {
                navGuard.updateState({ active: false });
              }
              sendResponse({ ok: true });
            } else if (
              msg.cmd === 'syncConversationOwnership' &&
              typeof msg.conversationKey === 'string'
            ) {
              ownershipController.applyPushResult({
                conversationKey: msg.conversationKey,
                isExternal: Boolean(msg.isExternal),
                allowAutoRestore: msg.allowAutoRestore,
              });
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
              if (!clickedSpa && msg.conversationKey.startsWith('conv:')) {
                const rawId = msg.conversationKey.slice('conv:'.length);
                const convEls = Array.from(
                  document.querySelectorAll<HTMLElement>(
                    '[data-test-id="conversation"], conversation-list-item',
                  ),
                );
                for (const item of convEls) {
                  if (isInsideGcbUi(item)) continue;
                  const dataId = (item.getAttribute('data-conversation-id') ?? '').replace(/^c_/, '');
                  const jslog = item.getAttribute('jslog') ?? '';
                  if (
                    (dataId && dataId === rawId) ||
                    (rawId.length >= 6 && jslog.includes(`c_${rawId}`))
                  ) {
                    item.click();
                    clickedSpa = true;
                    break;
                  }
                }
              }
              if (clickedSpa) {
                sendResponse({ ok: true, method: 'spa' });
              } else {
                inPageWorkbench.scheduleReopenAfterReload();
                sendResponse({ ok: true, method: 'reload' });
              }
            } else if (msg.cmd === 'getComposerTools') {
              const composerTools = msg.openMenu
                ? await focusGuard.run('getComposerTools', () =>
                    inspectGeminiComposerToolsWithMenu(document),
                  )
                : readGeminiComposerToolsSnapshot(document);
              sendResponse({ ok: true, composerTools });
            } else if (msg.cmd === 'toggleComposerTool' && typeof msg.toolIdOrLabel === 'string') {
              const targetTool = msg.toolIdOrLabel;
              const composerTools = await focusGuard.run('toggleComposerTool', () =>
                toggleGeminiComposerTool(document, targetTool),
              );
              sendResponse({ ok: true, composerTools });
            } else if (msg.cmd === 'clearComposerDraft') {
              const comp = findPageComposerInput(document, 'gemini');
              if (comp) {
                populateComposer(document, comp, '');
              }
              sendResponse({ ok: true });
            } else if (msg.cmd === 'getModelPicker') {
              const modelPicker = msg.openMenu
                ? await focusGuard.run('getModelPicker', () =>
                    inspectModelPickerWithMenu(document, 'gemini'),
                  )
                : readModelPickerSnapshot(document, 'gemini');
              if (modelPicker.currentLabel) {
                lastReportedModelLabel = modelPicker.currentLabel;
                lastReportedModelDisabled = Boolean(modelPicker.triggerDisabled);
              }
              sendResponse({ ok: true, modelPicker });
            } else if (msg.cmd === 'selectModelOption' && typeof msg.label === 'string') {
              const targetLabel = msg.label;
              const modelPicker = await focusGuard.run('selectModelOption', () =>
                selectModelPickerOption(document, 'gemini', targetLabel, msg.submenuParent),
              );
              if (modelPicker.currentLabel) {
                lastReportedModelLabel = modelPicker.currentLabel;
                lastReportedModelDisabled = Boolean(modelPicker.triggerDisabled);
              }
              sendResponse({ ok: true, modelPicker });
            } else if (msg.cmd === 'applyModelSelection' && msg.selection) {
              const targetSelection = msg.selection;
              const modelPicker = await focusGuard.run('applyModelSelection', () =>
                ensureModelSelectionApplied(document, 'gemini', targetSelection),
              );
              if (modelPicker.currentLabel) {
                lastReportedModelLabel = modelPicker.currentLabel;
                lastReportedModelDisabled = Boolean(modelPicker.triggerDisabled);
              }
              sendResponse({ ok: true, modelPicker });
            } else if (msg.cmd === 'attachImages' && Array.isArray(msg.images)) {
              const imagesToAttach = msg.images;
              const result = await focusGuard.run('attachImages', () =>
                attachMixedFilesToPageComposer(document, 'gemini', imagesToAttach, {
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
                removeMixedFilesFromPageComposer(document, 'gemini', {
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
                      'gemini',
                      msg.desiredModel,
                    );
                    reportModelPickerSnapshot(appliedPicker);
                  } catch {
                    // Best-effort model sync before editing; never block rerun
                  }
                }
                return editUserTurnInPage(
                  document,
                  'gemini',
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
                adapter.markTurnBaseline(
                  {
                    ...snap,
                    assistantTurnCount: result.baselineAssistantCount ?? 0,
                    assistantMessageKey: result.baselineAssistantKey ?? null,
                  },
                  [result.replacedAssistantSignature, result.preEditTailSignature],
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
