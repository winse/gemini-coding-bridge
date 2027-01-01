import type { ContentScriptContext } from 'wxt/client';
import { compiledBuild } from '../build-info';
import { readAccountIdentity } from '../adapter/common/account';
import {
  attachMixedFilesToPageComposer,
  removeMixedFilesFromPageComposer,
} from '../adapter/common/composer-attachments';
import { isInsideGcbUi } from '../adapter/common/dom';
import {
  applySelectorOverrides,
  applyLearnedSelectors,
  setLearnedSelectorsPersistor,
  SELECTOR_LEARNED_STORAGE_KEY,
  SELECTOR_OVERRIDES_STORAGE_KEY,
} from '../adapter/common/selector-health';
import { inspectAttachedImagesInPageComposer } from '../adapter/common/image-uploader';
import {
  applyRequiredModel,
  ensureModelSelectionApplied,
  inspectModelPickerWithMenu,
  readModelPickerSnapshot,
  selectModelPickerOption,
} from '../adapter/common/model-picker';
import { mountNativeDomCompactor } from '../adapter/common/native-dom-compactor';
import {
  performNativeSidebarAction,
  readActiveConversationTitle,
  readSidebarConversations,
} from '../adapter/common/sidebar-conversations';
import {
  isLiveModelPageSupported,
  watchSupportedModelPage,
} from '../adapter/common/supported-pages';
import { editUserTurnInPage } from '../adapter/common/turn-editor';
import { getPlatformDomDriver } from '../adapter/registry';
import { getPlatformDescriptor, WebModelPlatform } from '../platform/registry';
import {
  BackgroundToContentMessage,
  ContentToBackgroundMessage,
  ConversationOwnershipCheckResponse,
  DomHealthReportMessage,
  InPageWorkbenchMode,
  ModelPickerChangedMessage,
  NavGuardConfirmedMessage,
  WorkbenchModeChangedMessage,
} from '../runtime-messages';
import {
  DEFAULT_PREFERENCES,
  loadPreferences,
  normalizeWorkbenchModeScope,
  PREFERENCES_STORAGE_KEY,
} from '../storage/preferences';
import { setBackgroundKeepAliveFlag } from './background-keepalive';
import { acquireHostComposerSendLock } from './composer-send-lock';
import {
  createInPageConversationOwnershipController,
  isSnapshotRequiringOwnershipCheck,
} from './conversation-ownership';
import {
  ContentScriptContextGuard,
  createContentScriptContextGuard,
  isExtensionContextInvalidatedError,
  isExtensionContextValid,
} from './extension-context';
import {
  createHostFocusGuard,
  HostFocusGuard,
  registerHostFocusGuard,
  unregisterHostFocusGuard,
} from './focus-guard';
import {
  findNewChatTriggerElement,
  mountConversationNavigationGuard,
} from './navigation-guard';
import { mountInPageWorkbenchHost } from './workbench-host';

/** Upper bound for best-effort model-picker sync right before an outbound send. */
const SEND_MODEL_SYNC_TIMEOUT_MS = 8_000;

export interface PlatformContentScriptExtrasContext {
  readonly doc: Document;
  readonly win: Window;
  readonly initialWorkbenchMode: InPageWorkbenchMode;
  readonly initialPageSupported: boolean;
  readonly contextGuard: ContentScriptContextGuard;
}

export interface PlatformContentScriptExtrasHandle {
  onWorkbenchModeChange?(mode: InPageWorkbenchMode): void;
  onPageSupportChange?(supported: boolean): void;
  dispose?(): void;
}

export interface PlatformExtraCommandContext {
  readonly msg: Partial<BackgroundToContentMessage>;
  readonly doc: Document;
  readonly win: Window;
  readonly focusGuard: HostFocusGuard;
  readonly sendResponse: (payload: unknown) => void;
}

export interface BootstrapPlatformContentScriptOptions {
  readonly platform: WebModelPlatform;
  readonly doc?: Document;
  readonly win?: Window;
  onMountExtras?(
    ctx: PlatformContentScriptExtrasContext,
  ): PlatformContentScriptExtrasHandle | void;
  onExtraCommand?(ctx: PlatformExtraCommandContext): Promise<boolean> | boolean;
}

/**
 * Shared content-script runtime bootstrapper for all registered web model platforms
 * (built-in `gemini` / `aistudio` as well as dynamically registered Lite Plugins).
 * Integrates v0.2.4 external-conversation ownership auto-minimize, native DOM compaction,
 * focus guard, navigation guard, mixed-file attachment transport, and platform command hooks.
 */
export function bootstrapPlatformContentScript(
  ctx: ContentScriptContext,
  options: BootstrapPlatformContentScriptOptions,
): void {
  const win = options.win ?? window;
  const doc = options.doc ?? document;
  if (win.top !== win) {
    return;
  }

  const contextGuard = createContentScriptContextGuard(ctx);
  if (!contextGuard.isValid()) {
    return;
  }

  const { platform } = options;
  const descriptor = getPlatformDescriptor(platform);
  const driver = getPlatformDomDriver(platform);

  const adapter = driver.createAdapter({ doc, win });
  let isPageGenerating = false;
  const domCompactor = mountNativeDomCompactor({
    platform,
    doc,
    enabled: false,
    isGenerating: () => isPageGenerating,
  });
  contextGuard.onInvalidated(() => domCompactor.dispose({ preserveDom: true }));

  const initialPageSupported = isLiveModelPageSupported(platform, win.location.href, doc);
  const initialSnapshot = adapter.snapshotSync();
  const initialNeedsOwnershipCheck = isSnapshotRequiringOwnershipCheck(initialSnapshot);
  let extrasHandle: PlatformContentScriptExtrasHandle | null = null;
  let lastNotifiedWorkbenchMode: InPageWorkbenchMode = 'hidden';

  const inPageWorkbench = mountInPageWorkbenchHost({
    platform,
    doc,
    win,
    initialPageSupported,
    initialConversationAutoOpen: initialNeedsOwnershipCheck ? 'pending' : 'allowed',
    initialConversationKey: initialSnapshot.conversationKey,
    attachStorageListener: false,
    onModeChange(nextMode) {
      domCompactor.setWorkbenchOccluded(nextMode === 'full');
      extrasHandle?.onWorkbenchModeChange?.(nextMode);
      if (nextMode !== lastNotifiedWorkbenchMode) {
        lastNotifiedWorkbenchMode = nextMode;
        const modeMsg: WorkbenchModeChangedMessage = {
          channel: 'gcb:workbench-mode-changed',
          mode: nextMode,
        };
        void contextGuard.sendMessage(modeMsg);
      }
    },
    onContextInvalidated() {
      contextGuard.markInvalidated();
    },
  });
  lastNotifiedWorkbenchMode = inPageWorkbench.getMode();

  const ownershipController = createInPageConversationOwnershipController({
    workbench: inPageWorkbench,
    readSnapshot: () => adapter.snapshotSync(),
    readConversationKeyFromUrl: () =>
      descriptor.deriveConversationKey(win.location.pathname, win.location.search),
    readAccount: () => readAccountIdentity(doc, win.location.href),
    checkOwnership: (req) => contextGuard.sendMessage<ConversationOwnershipCheckResponse>(req),
    isContextValid: () => contextGuard.isValid(),
    initialSnapshot,
    win,
  });
  contextGuard.onInvalidated(() => ownershipController.dispose());

  if (options.onMountExtras) {
    const mounted = options.onMountExtras({
      doc,
      win,
      initialWorkbenchMode: inPageWorkbench.getMode(),
      initialPageSupported,
      contextGuard,
    });
    if (mounted) {
      extrasHandle = mounted;
      if (mounted.dispose) {
        contextGuard.onInvalidated(() => mounted.dispose?.());
      }
    }
  }

  const focusGuard = createHostFocusGuard({
    doc,
    target: {
      isWorkbenchFocused: () => inPageWorkbench.hasWorkbenchFocus(),
      isWorkbenchOccludingPage: () => inPageWorkbench.getMode() === 'full',
      restoreWorkbenchFocus: (reason) => inPageWorkbench.restoreWorkbenchFocus(reason),
      isInsideWorkbenchHost: (node) => inPageWorkbench.isInsideHost(node),
    },
  });
  registerHostFocusGuard(doc, focusGuard);
  contextGuard.onInvalidated(() => {
    unregisterHostFocusGuard(doc, focusGuard);
    focusGuard.dispose();
    inPageWorkbench.handleContextInvalidated();
  });

  let prefSyncSeq = 0;
  const applyCompactPreference = (enabled: boolean) => {
    domCompactor.setEnabled(enabled);
    domCompactor.setWorkbenchOccluded(inPageWorkbench.getMode() === 'full');
  };

  domCompactor.setWorkbenchOccluded(inPageWorkbench.getMode() === 'full');
  const initialPrefSeq = ++prefSyncSeq;
  void loadPreferences()
    .then((prefs) => {
      if (!contextGuard.isValid() || initialPrefSeq !== prefSyncSeq) return;
      inPageWorkbench.setModeScope(normalizeWorkbenchModeScope(prefs.workbenchModeScope));
      applyCompactPreference(prefs.compactNativePageHistory !== false);
    })
    .catch(() => {});

  // V12 P3.2: Hydrate hot selector overrides pushed from `gcb-host` (`~/.gcb/selector-overrides.json`)
  // and run a lightweight post-init DOM health probe reporting exact degraded/broken anchor names.
  let lastDomHealthSig = '';
  let domHealthTimer: ReturnType<typeof setTimeout> | null = null;
  const emitDomHealthProbe = (force = false) => {
    if (!contextGuard.isValid() || !inPageWorkbench.isPageSupported()) return;
    const report = driver.probeDomHealth(doc, win.location.href);
    const sig = `${report.status}:${report.failedAnchors.join(',')}:${report.degradedAnchors.join(',')}:${report.overridesApplied ? 1 : 0}`;
    if (!force && sig === lastDomHealthSig) return;
    lastDomHealthSig = sig;
    const healthMsg: DomHealthReportMessage = {
      channel: 'gcb:dom-health-report',
      report,
    };
    void contextGuard.sendMessage(healthMsg);
  };
  const scheduleDomHealthProbe = (delayMs = 1500, force = false) => {
    if (domHealthTimer !== null) {
      clearTimeout(domHealthTimer);
    }
    domHealthTimer = setTimeout(() => {
      domHealthTimer = null;
      emitDomHealthProbe(force);
    }, delayMs);
  };
  contextGuard.onInvalidated(() => {
    if (domHealthTimer !== null) {
      clearTimeout(domHealthTimer);
      domHealthTimer = null;
    }
  });

  if (typeof chrome !== 'undefined' && chrome.storage?.local?.get) {
    if (chrome.storage.local.set) {
      setLearnedSelectorsPersistor((map) => {
        if (!contextGuard.isValid()) return;
        void Promise.resolve(
          chrome.storage.local.set({ [SELECTOR_LEARNED_STORAGE_KEY]: map }),
        ).catch(() => {});
      });
      contextGuard.onInvalidated(() => setLearnedSelectorsPersistor(null));
    }
    void Promise.resolve(
      chrome.storage.local.get([SELECTOR_OVERRIDES_STORAGE_KEY, SELECTOR_LEARNED_STORAGE_KEY]),
    )
      .then((res) => {
        if (!contextGuard.isValid()) return;
        const learned = res?.[SELECTOR_LEARNED_STORAGE_KEY];
        if (learned && typeof learned === 'object') {
          applyLearnedSelectors(learned);
        }
        const stored = res?.[SELECTOR_OVERRIDES_STORAGE_KEY];
        if (stored && typeof stored === 'object') {
          applySelectorOverrides(stored);
        }
        if (inPageWorkbench.isPageSupported()) {
          scheduleDomHealthProbe(1500, true);
        }
      })
      .catch(() => {
        if (inPageWorkbench.isPageSupported()) {
          scheduleDomHealthProbe(1500, true);
        }
      });
  } else if (initialPageSupported) {
    scheduleDomHealthProbe(1500, true);
  }

  if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
    const onStorageChanged = (
      changes: Record<string, chrome.storage.StorageChange>,
      area: string,
    ) => {
      if (!contextGuard.isValid()) return;
      inPageWorkbench.handleStorageChanged(changes, area);
      if (area === 'local' && SELECTOR_OVERRIDES_STORAGE_KEY in changes) {
        applySelectorOverrides(changes[SELECTOR_OVERRIDES_STORAGE_KEY]?.newValue ?? {});
        scheduleDomHealthProbe(150, true);
      }
      if (area === 'local' && SELECTOR_LEARNED_STORAGE_KEY in changes) {
        // Keep sibling tabs in sync with the latest last-known-good selectors (no re-persist -> no ping-pong).
        applyLearnedSelectors(changes[SELECTOR_LEARNED_STORAGE_KEY]?.newValue ?? {});
      }
      if (area !== 'local' || !(PREFERENCES_STORAGE_KEY in changes)) return;
      prefSyncSeq += 1;
      const rawNext = changes[PREFERENCES_STORAGE_KEY]?.newValue;
      const nextPrefs =
        rawNext && typeof rawNext === 'object'
          ? (rawNext as {
              compactNativePageHistory?: boolean;
              workbenchModeScope?: unknown;
            })
          : null;
      if (nextPrefs && 'workbenchModeScope' in nextPrefs) {
        inPageWorkbench.setModeScope(normalizeWorkbenchModeScope(nextPrefs.workbenchModeScope));
      } else if (!nextPrefs) {
        inPageWorkbench.setModeScope(normalizeWorkbenchModeScope(DEFAULT_PREFERENCES.workbenchModeScope));
      }
      const nextCompactEnabled = nextPrefs
        ? nextPrefs.compactNativePageHistory !== false
        : DEFAULT_PREFERENCES.compactNativePageHistory !== false;
      applyCompactPreference(nextCompactEnabled);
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
    platform,
    doc,
    win,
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
  const updateCachedModelState = (mp: ReturnType<typeof readModelPickerSnapshot>) => {
    if (mp.currentLabel) {
      lastReportedModelLabel = mp.currentLabel;
      lastReportedModelId = mp.modelId;
      lastReportedModelDisabled = Boolean(mp.triggerDisabled);
    }
  };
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
      updateCachedModelState(mp);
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
    reportModelPickerSnapshot(readModelPickerSnapshot(doc, platform));
  };

  const pageSupport = watchSupportedModelPage({
    platform,
    doc,
    win,
    onChange(supported) {
      if (!contextGuard.isValid()) return;
      if (supported) {
        ownershipController.handlePageSupported();
      }
      inPageWorkbench.setPageSupported(supported);
      extrasHandle?.onPageSupportChange?.(supported);
      if (!supported) {
        navGuard.updateState({ active: false });
      } else {
        emitModelPickerIfChanged();
        scheduleDomHealthProbe(1200, true);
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

  let lastSentAdapterSnapshotSig = '';
  const buildAdapterSnapshotSig = (snap: ReturnType<typeof adapter.snapshotSync>): string =>
    [
      snap.route,
      snap.conversationKey,
      snap.assistantTurnCount,
      snap.userTurnCount,
      snap.assistantMessageKey ?? '',
      snap.userMessageKey ?? '',
      snap.generating ? '1' : '0',
      snap.cloudToolBusy ? '1' : '0',
      snap.nativeConfirmationPending ?? '',
      snap.draft,
      snap.composerReady === false ? '0' : '1',
      snap.error ?? '',
      snap.platformBlocked ? '1' : '0',
      snap.platformBlockKind ?? '',
      snap.hasResponseActions ? '1' : '0',
      snap.streamingGcbBlock ? '1' : '0',
      snap.thinkingStatus ?? '',
      snap.thinkingTextLength ?? 0,
      snap.text.length,
      snap.displayProse?.length ?? 0,
      snap.gcbCodeBlocks.length,
      snap.lastUserText?.length ?? 0,
    ].join('\u001f');

  const stopObserving = adapter.observe((event) => {
    if (!contextGuard.isValid()) return;
    const wasGenerating = isPageGenerating;
    isPageGenerating = Boolean(event.snapshot.generating);
    // Avoid redundant synchronous full-history scans on every idle snapshot; `domCompactor`'s own
    // MutationObserver handles DOM additions, and here we only force a post-generation / route pass.
    if (
      !isPageGenerating &&
      (wasGenerating || event.type === 'turn_completed' || event.type === 'route_changed')
    ) {
      domCompactor.scan();
    }
    if (event.type === 'platform_blocked' || event.type === 'native_confirmation_pending') {
      inPageWorkbench.setStatusDot('warn');
    } else if (event.type === 'turn_streaming' || event.snapshot.generating) {
      inPageWorkbench.setStatusDot('busy');
    } else {
      inPageWorkbench.setStatusDot('idle');
    }
    if (event.type === 'snapshot') {
      const sig = buildAdapterSnapshotSig(event.snapshot);
      if (sig === lastSentAdapterSnapshotSig) {
        ownershipController.handleAdapterEvent(event);
        return;
      }
      lastSentAdapterSnapshotSig = sig;
    } else {
      lastSentAdapterSnapshotSig = buildAdapterSnapshotSig(event.snapshot);
    }
    const msg: ContentToBackgroundMessage = {
      channel: 'gcb:adapter-event',
      event,
    };
    void contextGuard.sendMessage(msg);
    ownershipController.handleAdapterEvent(event);
  });
  contextGuard.onInvalidated(() => stopObserving());

  const supportsInteractivePicker = descriptor.capabilities.supportsInteractiveModelPicker;

  // Serialize host-composer attachment operations so concurrent prewarm / background commands
  // never race each other's preview baselines and cause duplicate uploads.
  let attachmentOpChain: Promise<void> = Promise.resolve();
  const serializeAttachmentOp = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = attachmentOpChain.then(fn, fn);
    attachmentOpChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };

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
        if (msg.cmd === 'getRuntimeInfo') {
          sendResponse({ ok: true, runtimeInfo: compiledBuild });
        } else if (msg.cmd === 'snapshot') {
          const snapshot = await adapter.snapshot();
          const conversationTitle = readActiveConversationTitle(doc, platform, win.location.href);
          sendResponse({
            ok: true,
            snapshot: {
              ...snapshot,
              ...(conversationTitle ? { conversationTitle } : {}),
              workbenchFull: inPageWorkbench.getMode() === 'full',
            },
          });
        } else if (msg.cmd === 'getSidebarConversations') {
          const conversations = readSidebarConversations(doc, platform, win.location.href);
          const activeTitle = readActiveConversationTitle(doc, platform, win.location.href);
          sendResponse({ ok: true, conversations, activeTitle });
        } else if (
          msg.cmd === 'sidebarAction' &&
          typeof msg.conversationKey === 'string' &&
          typeof msg.action === 'string'
        ) {
          const conversationKey = msg.conversationKey;
          const sidebarAction = msg.action;
          const result = await focusGuard.run('sidebarAction', () =>
            performNativeSidebarAction(doc, platform, win.location.href, {
              conversationKey,
              action: sidebarAction,
              titleHint: typeof msg.titleHint === 'string' ? msg.titleHint : undefined,
              newTitle: typeof msg.newTitle === 'string' ? msg.newTitle : undefined,
            }),
          );
          sendResponse({ ok: true, ...result });
        } else if (msg.cmd === 'readTranscript') {
          const maxTurns =
            typeof msg.maxTurns === 'number' && Number.isFinite(msg.maxTurns) && msg.maxTurns > 0
              ? Math.floor(msg.maxTurns)
              : undefined;
          const transcript = driver.readTranscript(
            doc,
            win.location.href,
            initialSnapshot.documentId,
            maxTurns,
          );
          sendResponse({ ok: true, transcript });
        } else if ((msg.cmd === 'send' || msg.cmd === 'sendWithModel') && typeof msg.text === 'string' && msg.expected) {
          const required = msg.cmd === 'sendWithModel';
          if (required && (!descriptor.capabilities.supportsDockModelSelection || !supportsInteractivePicker || !msg.desiredModel)) {
            throw new Error('Web model selection is unavailable. Prompt not sent.');
          }
          const sendText = msg.text;
          const sendExpected = msg.expected;
          const receipt = await focusGuard.run(
            'send',
            async () => {
              const releaseComposerLock = acquireHostComposerSendLock(doc, {
                findComposer: (d) => driver.findComposer(d),
              });
              inPageWorkbench.setHostSending(true);
              try {
                if (!supportsInteractivePicker) {
                  reportModelPickerSnapshot(readModelPickerSnapshot(doc, platform));
                } else if (msg.desiredModel) {
                  try {
                    // Bound both interactive best-effort sync and strict Dock verification.
                    let pickerTimer: ReturnType<typeof setTimeout> | null = null;
                    const appliedPicker = await Promise.race([
                      required
                        ? applyRequiredModel(doc, platform, msg.desiredModel)
                        : ensureModelSelectionApplied(doc, platform, msg.desiredModel),
                      new Promise<null>((resolve) => {
                        pickerTimer = setTimeout(() => resolve(null), SEND_MODEL_SYNC_TIMEOUT_MS);
                      }),
                    ]).finally(() => {
                      if (pickerTimer !== null) clearTimeout(pickerTimer);
                    });
                    if (appliedPicker) {
                      reportModelPickerSnapshot(appliedPicker);
                    } else if (required) {
                      throw new Error('Web model verification timed out. Prompt not sent.');
                    }
                  } catch (err) {
                    if (required) throw err;
                  }
                } else {
                  reportModelPickerSnapshot(readModelPickerSnapshot(doc, platform));
                }
                const sendOpts = {
                  ...(msg.replaceDraft || inPageWorkbench.getMode() === 'full'
                    ? { replaceDraft: true }
                    : {}),
                  ...(msg.attachment ? { attachment: msg.attachment } : {}),
                };
                return await adapter.send(
                  sendText,
                  sendExpected,
                  Object.keys(sendOpts).length > 0 ? sendOpts : undefined,
                );
              } finally {
                releaseComposerLock();
                inPageWorkbench.setHostSending(false);
              }
            },
            { deferRestoreUntilComplete: true },
          );
          sendResponse({ ok: true, receipt });
        } else if (msg.cmd === 'stopGeneration') {
          await focusGuard.run('stopGeneration', () => adapter.stopGeneration());
          sendResponse({ ok: true });
        } else if (msg.cmd === 'retryLastTurn') {
          const retryResult = await focusGuard.run('retryLastTurn', () =>
            adapter.retryLastTurn
              ? adapter.retryLastTurn(msg.options)
              : Promise.resolve({ ok: false, method: 'not-found' as const }),
          );
          sendResponse({ ok: true, retryResult });
        } else if (msg.cmd === 'setWorkbenchMode' && msg.mode) {
          if (msg.mode !== 'hidden') {
            const supportedNow = pageSupport.recheck();
            inPageWorkbench.setPageSupported(supportedNow);
            if (!supportedNow) {
              sendResponse({
                ok: false,
                error: `当前页面不是受支持的 ${descriptor.shortLabel} 对话页或未检测到输入框，无法打开主工作台`,
              });
              return;
            }
          }
          const mode = inPageWorkbench.setMode(msg.mode, { persist: msg.persist });
          sendResponse({ ok: true, mode });
        } else if (msg.cmd === 'getAccountIdentity') {
          sendResponse({ ok: true, identity: readAccountIdentity(doc, win.location.href) });
        } else if (msg.cmd === 'getWorkbenchMode') {
          sendResponse({ ok: true, mode: inPageWorkbench.getMode() });
        } else if (msg.cmd === 'suppressLauncher') {
          const suppressed = Boolean(msg.suppressed);
          inPageWorkbench.setLauncherSuppressed(suppressed);
          if (suppressed) setBackgroundKeepAliveFlag(doc, true);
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
          const parsed = new URL(msg.url, win.location.origin);
          if (parsed.protocol !== 'https:' || parsed.origin !== win.location.origin) {
            sendResponse({ ok: false, error: 'Refused cross-origin navigation' });
            return;
          }
          navGuard.bypassFor(3000);
          let clickedSpa = false;
          if (msg.conversationKey === 'conv:new') {
            const beforeKey = descriptor.deriveConversationKey(
              win.location.pathname,
              win.location.search,
            );
            const newChatEl = findNewChatTriggerElement(doc, platform);
            if (newChatEl) {
              newChatEl.click();
              if (beforeKey === 'conv:new') {
                clickedSpa = true;
              } else {
                const deadline = Date.now() + 350;
                while (Date.now() < deadline) {
                  if (
                    descriptor.deriveConversationKey(
                      win.location.pathname,
                      win.location.search,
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
            : Array.from(doc.querySelectorAll<HTMLAnchorElement>('a[href]'));
          for (const anchor of anchors) {
            if (isInsideGcbUi(anchor)) continue;
            try {
              const candidate = new URL(anchor.href, win.location.origin);
              if (
                candidate.origin === win.location.origin &&
                descriptor.deriveConversationKey(candidate.pathname, candidate.search) ===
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
          if (!clickedSpa && driver.navigation.trySpaFallbackNavigate) {
            clickedSpa = driver.navigation.trySpaFallbackNavigate(doc, msg.conversationKey);
          }
          if (clickedSpa) {
            sendResponse({ ok: true, method: 'spa' });
          } else {
            inPageWorkbench.scheduleReopenAfterReload(msg.conversationKey);
            sendResponse({ ok: true, method: 'reload' });
          }
        } else if (msg.cmd === 'clearComposerDraft') {
          driver.clearComposerDraft(doc);
          sendResponse({ ok: true });
        } else if (msg.cmd === 'getModelPicker') {
          const modelPicker =
            msg.openMenu && supportsInteractivePicker
              ? await focusGuard.run('getModelPicker', () =>
                  inspectModelPickerWithMenu(doc, platform),
                )
              : readModelPickerSnapshot(doc, platform);
          updateCachedModelState(modelPicker);
          sendResponse({ ok: true, modelPicker });
        } else if (msg.cmd === 'selectModelOption' && typeof msg.label === 'string') {
          const targetLabel = msg.label;
          const modelPicker = supportsInteractivePicker
            ? await focusGuard.run('selectModelOption', () =>
                selectModelPickerOption(doc, platform, targetLabel, msg.submenuParent),
              )
            : await selectModelPickerOption(doc, platform, targetLabel, msg.submenuParent);
          updateCachedModelState(modelPicker);
          sendResponse({ ok: true, modelPicker });
        } else if (msg.cmd === 'applyModelSelection' && msg.selection) {
          const targetSelection = msg.selection;
          const modelPicker = supportsInteractivePicker
            ? await focusGuard.run('applyModelSelection', () =>
                ensureModelSelectionApplied(doc, platform, targetSelection),
              )
            : await ensureModelSelectionApplied(doc, platform, targetSelection);
          updateCachedModelState(modelPicker);
          sendResponse({ ok: true, modelPicker });
        } else if (msg.cmd === 'attachImages' && Array.isArray(msg.images)) {
          const imagesToAttach = msg.images;
          const result = await serializeAttachmentOp(() =>
            focusGuard.run('attachImages', () =>
              attachMixedFilesToPageComposer(doc, platform, imagesToAttach, {
                preserveFocus: Boolean(msg.preserveFocus),
                ...(typeof msg.uploadSettleTimeoutMs === 'number'
                  ? { uploadSettleTimeoutMs: msg.uploadSettleTimeoutMs }
                  : {}),
              }),
            ),
          );
          sendResponse({ ok: true, ...result });
        } else if (msg.cmd === 'inspectAttachedImages') {
          const result = await serializeAttachmentOp(() =>
            inspectAttachedImagesInPageComposer(
              doc,
              typeof msg.waitForSettleMs === 'number' ? msg.waitForSettleMs : 0,
              platform,
            ),
          );
          sendResponse({ ok: true, ...result });
        } else if (msg.cmd === 'removeAttachedImages') {
          const result = await serializeAttachmentOp(() =>
            focusGuard.run('removeAttachedImages', () =>
              removeMixedFilesFromPageComposer(doc, platform, {
                removeAll: Boolean(msg.removeAll),
                names: Array.isArray(msg.names) ? msg.names : undefined,
                indices: Array.isArray(msg.indices) ? msg.indices : undefined,
                count: typeof msg.count === 'number' ? msg.count : undefined,
                preserveFocus: Boolean(msg.preserveFocus),
              }),
            ),
          );
          sendResponse({ ok: true, ...result });
        } else if (
          msg.cmd === 'editUserTurn' &&
          typeof msg.originalText === 'string' &&
          typeof msg.newText === 'string'
        ) {
          const originalText = msg.originalText;
          const newText = msg.newText;
          const result = await focusGuard.run(
            'editUserTurn',
            async () => {
              if (supportsInteractivePicker && msg.desiredModel) {
                try {
                  const appliedPicker = await ensureModelSelectionApplied(
                    doc,
                    platform,
                    msg.desiredModel,
                  );
                  reportModelPickerSnapshot(appliedPicker);
                } catch {
                  // Best-effort model sync before editing; never block rerun
                }
              }
              return editUserTurnInPage(
                doc,
                platform,
                {
                  originalText,
                  newText,
                  userTurnIndex: typeof msg.userTurnIndex === 'number' ? msg.userTurnIndex : 0,
                  absoluteUserTurnIndex:
                    typeof msg.absoluteUserTurnIndex === 'number'
                      ? msg.absoluteUserTurnIndex
                      : undefined,
                  totalSentUserTurns:
                    typeof msg.totalSentUserTurns === 'number'
                      ? msg.totalSentUserTurns
                      : undefined,
                  isUniqueOriginalText:
                    typeof msg.isUniqueOriginalText === 'boolean'
                      ? msg.isUniqueOriginalText
                      : undefined,
                  prevUserText:
                    typeof msg.prevUserText === 'string' ? msg.prevUserText : undefined,
                  nextUserText:
                    typeof msg.nextUserText === 'string' ? msg.nextUserText : undefined,
                  domMessageKey:
                    typeof msg.domMessageKey === 'string' ? msg.domMessageKey : undefined,
                  targetSessionId:
                    typeof msg.targetSessionId === 'string' ? msg.targetSessionId : undefined,
                  targetRound:
                    typeof msg.targetRound === 'number' ? msg.targetRound : undefined,
                  targetRequestId:
                    typeof msg.targetRequestId === 'string' ? msg.targetRequestId : undefined,
                  expectedGcbSessionId:
                    typeof msg.expectedGcbSessionId === 'string'
                      ? msg.expectedGcbSessionId
                      : undefined,
                  knownGcbSessionIds: Array.isArray(msg.knownGcbSessionIds)
                    ? msg.knownGcbSessionIds.filter((s): s is string => typeof s === 'string')
                    : undefined,
                  expectedGcbRound:
                    typeof msg.expectedGcbRound === 'number' ? msg.expectedGcbRound : undefined,
                  hydratedMentionContext:
                    typeof msg.hydratedMentionContext === 'string'
                      ? msg.hydratedMentionContext
                      : undefined,
                  ...(supportsInteractivePicker && msg.desiredModel
                    ? { desiredModel: msg.desiredModel }
                    : {}),
                  modelChanged: Boolean(msg.modelChanged),
                  images: Array.isArray(msg.images) ? msg.images : undefined,
                  addedImages: Array.isArray(msg.addedImages) ? msg.addedImages : undefined,
                  removedImageNames: Array.isArray(msg.removedImageNames)
                    ? msg.removedImageNames
                    : undefined,
                  imagesModified: Boolean(msg.imagesModified),
                },
                win.location.href,
              );
            },
            { deferRestoreUntilComplete: true },
          );
          if (result.method === 'native-edit') {
            const snap = await adapter.snapshot();
            driver.applyPostNativeEditBaseline(adapter, snap, result);
          }
          sendResponse({ ok: true, ...result });
        } else if (msg.cmd === 'applySelectorOverrides') {
          applySelectorOverrides(msg.overrides ?? {});
          const domHealth = driver.probeDomHealth(doc, win.location.href);
          lastDomHealthSig = `${domHealth.status}:${domHealth.failedAnchors.join(',')}:${domHealth.degradedAnchors.join(',')}:${domHealth.overridesApplied ? 1 : 0}`;
          sendResponse({ ok: true, domHealth });
        } else if (msg.cmd === 'getDomHealth') {
          const domHealth = driver.probeDomHealth(doc, win.location.href);
          sendResponse({ ok: true, domHealth });
        } else if (options.onExtraCommand) {
          const handled = await options.onExtraCommand({
            msg,
            doc,
            win,
            focusGuard,
            sendResponse,
          });
          if (!handled) {
            sendResponse({ ok: false, error: 'Unsupported content command' });
          }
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
}
