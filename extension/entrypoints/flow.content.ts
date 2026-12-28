import { defineContentScript } from 'wxt/sandbox';
import {
  applyLearnedSelectors,
  applySelectorOverrides,
  SELECTOR_LEARNED_STORAGE_KEY,
  SELECTOR_OVERRIDES_STORAGE_KEY,
  setLearnedSelectorsPersistor,
} from '../src/adapter/common/selector-health';
import { executeFlowShotInPage } from '../src/adapter/flow/controller';
import { inspectFlowPage, waitForFlowPageReady } from '../src/adapter/flow/inspector';
import {
  FLOW_NET_HANDSHAKE_EVENT,
  FLOW_NET_MESSAGE_SOURCE,
  FlowContentCommandMessage,
  FlowExtensionEvent,
  FlowInspectSnapshot,
  FlowNetHookEvent,
  FlowNetPostMessageEnvelope,
  FlowTrustedInputResponseMessage,
} from '../src/adapter/flow/types';
import { setBackgroundKeepAliveFlag } from '../src/inpage/background-keepalive';
import {
  COMPILE_ENABLE_FLOW,
  FLOW_MATCH_PATTERNS,
} from '../src/platform/build-config';

const MAX_BUFFERED_NET_EVENTS = 128;
const INSPECT_HYDRATION_TIMEOUT_MS = 8_000;
const RECOVERY_OBSERVER_TTL_MS = 60_000;
const RECOVERY_DEBOUNCE_MS = 500;
const ROUTE_RECHECK_INTERVAL_MS = 900;

function generateRandomHexNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Renders a minimal, non-intrusive GCB Flow automation indicator in the corner of the managed Flow tab.
 * Uses strictly `document.createElement` (ZERO `innerHTML`) and `data-gcb-ui="true"` isolation.
 */
function mountFlowInPageBadge(doc: Document): {
  update: (label: string, tone: 'idle' | 'running' | 'paused') => void;
} {
  let badgeEl: HTMLDivElement | null = null;
  let dotEl: HTMLSpanElement | null = null;
  let textEl: HTMLSpanElement | null = null;

  const ensureMounted = (): void => {
    if (badgeEl && badgeEl.isConnected) return;
    if (!doc.body) return;
    badgeEl = doc.createElement('div');
    badgeEl.setAttribute('data-gcb-ui', 'true');
    badgeEl.setAttribute('data-testid', 'gcb-flow-tab-badge');
    Object.assign(badgeEl.style, {
      position: 'fixed',
      right: '14px',
      bottom: '14px',
      zIndex: '2147483640',
      display: 'inline-flex',
      alignItems: 'center',
      gap: '6px',
      padding: '5px 10px',
      borderRadius: '999px',
      fontSize: '12px',
      fontFamily: 'system-ui, -apple-system, sans-serif',
      fontWeight: '500',
      backgroundColor: 'rgba(17, 24, 39, 0.88)',
      color: '#f9fafb',
      boxShadow: '0 2px 8px rgba(0, 0, 0, 0.24)',
      pointerEvents: 'none',
      userSelect: 'none',
    });

    dotEl = doc.createElement('span');
    Object.assign(dotEl.style, {
      width: '7px',
      height: '7px',
      borderRadius: '50%',
      backgroundColor: '#10b981',
      flexShrink: '0',
    });

    textEl = doc.createElement('span');
    textEl.textContent = 'GCB Flow 就绪';

    badgeEl.appendChild(dotEl);
    badgeEl.appendChild(textEl);
    doc.body.appendChild(badgeEl);
  };

  return {
    update(label, tone) {
      ensureMounted();
      if (!textEl || !dotEl) return;
      textEl.textContent = label;
      dotEl.style.backgroundColor =
        tone === 'paused' ? '#f59e0b' : tone === 'running' ? '#3b82f6' : '#10b981';
    },
  };
}

export default defineContentScript({
  exclude: COMPILE_ENABLE_FLOW ? [] : ['chrome'],
  matches: [...FLOW_MATCH_PATTERNS],
  runAt: 'document_idle',
  allFrames: false,

  main() {
    if (!COMPILE_ENABLE_FLOW) return;
    if (window.top !== window) return;

    // 1. Hydrate local selector hot-overrides & self-learned selectors before handling inspect/exec commands
    const storageReady: Promise<void> =
      typeof chrome !== 'undefined' && chrome.storage?.local
        ? Promise.resolve(
            chrome.storage.local.get([
              SELECTOR_OVERRIDES_STORAGE_KEY,
              SELECTOR_LEARNED_STORAGE_KEY,
            ]),
          )
            .then((stored) => {
              if (stored?.[SELECTOR_OVERRIDES_STORAGE_KEY]) {
                applySelectorOverrides(stored[SELECTOR_OVERRIDES_STORAGE_KEY]);
              }
              if (stored?.[SELECTOR_LEARNED_STORAGE_KEY]) {
                applyLearnedSelectors(stored[SELECTOR_LEARNED_STORAGE_KEY]);
              }
            })
            .catch(() => undefined)
        : Promise.resolve();

    // 2. Establish random session nonce handshake with MAIN-world `flow-net-hook.content.ts`
    const sessionNonce = generateRandomHexNonce();
    const bufferedNetEvents: FlowNetHookEvent[] = [];

    window.addEventListener('message', (evt: MessageEvent) => {
      if (evt.source !== window) return;
      const data = evt.data as Partial<FlowNetPostMessageEnvelope> | null;
      if (!data || data.source !== FLOW_NET_MESSAGE_SOURCE) return;
      if (data.nonce !== sessionNonce || !data.payload) return;
      bufferedNetEvents.push(data.payload);
      if (bufferedNetEvents.length > MAX_BUFFERED_NET_EVENTS) {
        bufferedNetEvents.splice(0, bufferedNetEvents.length - MAX_BUFFERED_NET_EVENTS);
      }
    });

    window.dispatchEvent(
      new CustomEvent(FLOW_NET_HANDSHAKE_EVENT, {
        detail: { nonce: sessionNonce },
      }),
    );

    const drainNetEventsSince = (sinceMs: number): FlowNetHookEvent[] =>
      bufferedNetEvents.filter((e) => e.timestampMs >= sinceMs);

    const forwardEvent = (event: FlowExtensionEvent): void => {
      void chrome.runtime
        .sendMessage({ channel: 'gcb:flow-event', event })
        .catch(() => undefined);
    };

    const badge = mountFlowInPageBadge(document);

    const updateBadgeForInspect = (snap: FlowInspectSnapshot): void => {
      badge.update(
        snap.captchaDetected
          ? 'GCB Flow 需完成人机验证'
          : snap.authenticated
            ? 'GCB Flow 已连接'
            : 'GCB Flow 待登录',
        snap.captchaDetected || !snap.authenticated ? 'paused' : 'idle',
      );
    };

    let hasReceivedExplicitInspect = false;
    let recoveryObserver: MutationObserver | null = null;
    let recoveryDebounceTimer: ReturnType<typeof setTimeout> | null = null;
    let recoveryTtlTimer: ReturnType<typeof setTimeout> | null = null;

    const disarmRecoveryObserver = (): void => {
      if (recoveryDebounceTimer !== null) {
        clearTimeout(recoveryDebounceTimer);
        recoveryDebounceTimer = null;
      }
      if (recoveryTtlTimer !== null) {
        clearTimeout(recoveryTtlTimer);
        recoveryTtlTimer = null;
      }
      recoveryObserver?.disconnect();
      recoveryObserver = null;
    };

    const armRecoveryObserver = (): void => {
      disarmRecoveryObserver();
      const root = document.documentElement ?? document.body;
      if (typeof MutationObserver !== 'function' || !root) return;

      const checkRecovered = (): void => {
        const snap = inspectFlowPage(document, window.location.href, {
          autoDisableAgentMode: false,
        });
        if (
          snap.authenticated &&
          !snap.captchaDetected &&
          snap.brokenAnchors.length === 0 &&
          snap.degradedAnchors.length === 0
        ) {
          disarmRecoveryObserver();
          updateBadgeForInspect(snap);
          forwardEvent({
            type: 'flow.inspect_result',
            requestId: '',
            authenticated: snap.authenticated,
            activeRoute: snap.activeRoute,
            agentModeDisabled: snap.agentModeDisabled,
            captchaDetected: snap.captchaDetected,
            ...(snap.captchaDetail ? { captchaDetail: snap.captchaDetail } : {}),
            ...(snap.creditsRemaining !== undefined
              ? { creditsRemaining: snap.creditsRemaining }
              : {}),
            availableModels: snap.availableModels,
            degradedAnchors: snap.degradedAnchors,
            brokenAnchors: snap.brokenAnchors,
            ...(snap.readyAssets ? { readyAssets: snap.readyAssets } : {}),
            sanitizedSummary: snap.sanitizedSummary,
          });
        }
      };

      try {
        recoveryObserver = new MutationObserver(() => {
          if (recoveryDebounceTimer !== null) {
            clearTimeout(recoveryDebounceTimer);
          }
          recoveryDebounceTimer = setTimeout(() => {
            recoveryDebounceTimer = null;
            checkRecovered();
          }, RECOVERY_DEBOUNCE_MS);
        });
        recoveryObserver.observe(root, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ['style', 'class', 'hidden', 'aria-hidden', 'contenteditable', 'role'],
        });
        recoveryTtlTimer = setTimeout(() => {
          disarmRecoveryObserver();
        }, RECOVERY_OBSERVER_TTL_MS);
      } catch {
        disarmRecoveryObserver();
      }
    };

    // Flow is an SPA. The content script survives project/chat route changes, so a
    // one-time inspect can leave the Workbench showing a broken-anchor result from the
    // previous route. Re-check after every URL change and publish the settled snapshot
    // (including a broken result) so the banner tracks the current Flow page.
    let observedHref = window.location.href;
    let routeProbeSequence = 0;
    setInterval(() => {
      const nextHref = window.location.href;
      if (nextHref === observedHref) return;
      observedHref = nextHref;
      const sequence = ++routeProbeSequence;
      void storageReady
        .then(() =>
          waitForFlowPageReady(document, () => window.location.href, {
            autoDisableAgentMode: false,
            timeoutMs: INSPECT_HYDRATION_TIMEOUT_MS,
          }),
        )
        .then((snap) => {
          if (sequence !== routeProbeSequence) return;
          updateBadgeForInspect(snap);
          if (
            snap.authenticated &&
            !snap.captchaDetected &&
            snap.brokenAnchors.length === 0 &&
            snap.degradedAnchors.length === 0
          ) {
            disarmRecoveryObserver();
          } else {
            armRecoveryObserver();
          }
          forwardEvent({
            type: 'flow.inspect_result',
            requestId: '',
            authenticated: snap.authenticated,
            activeRoute: snap.activeRoute,
            agentModeDisabled: snap.agentModeDisabled,
            captchaDetected: snap.captchaDetected,
            ...(snap.captchaDetail ? { captchaDetail: snap.captchaDetail } : {}),
            ...(snap.creditsRemaining !== undefined
              ? { creditsRemaining: snap.creditsRemaining }
              : {}),
            availableModels: snap.availableModels,
            degradedAnchors: snap.degradedAnchors,
            brokenAnchors: snap.brokenAnchors,
            ...(snap.readyAssets ? { readyAssets: snap.readyAssets } : {}),
            sanitizedSummary: snap.sanitizedSummary,
          });
        })
        .catch(() => undefined);
    }, ROUTE_RECHECK_INTERVAL_MS);

    // Passive healthy-only boot sync: if the user manually refreshes a Flow tab after a broken/stale
    // banner, clear the Workbench banner automatically once Angular finishes hydrating (never pops new errors).
    const passiveBootTimer = setTimeout(() => {
      if (hasReceivedExplicitInspect) return;
      void storageReady
        .then(() =>
          waitForFlowPageReady(document, () => window.location.href, {
            autoDisableAgentMode: false,
            timeoutMs: INSPECT_HYDRATION_TIMEOUT_MS,
          }),
        )
        .then((snap) => {
          if (hasReceivedExplicitInspect) return;
          if (
            !snap.authenticated ||
            snap.captchaDetected ||
            snap.brokenAnchors.length > 0 ||
            snap.degradedAnchors.length > 0
          ) {
            // Keep watching so a stale banner is cleared once Angular finishes mounting.
            armRecoveryObserver();
            return;
          }
          if (
            snap.authenticated &&
            !snap.captchaDetected &&
            snap.brokenAnchors.length === 0 &&
            snap.degradedAnchors.length === 0
          ) {
            forwardEvent({
              type: 'flow.inspect_result',
              requestId: '',
              authenticated: snap.authenticated,
              activeRoute: snap.activeRoute,
              agentModeDisabled: snap.agentModeDisabled,
              captchaDetected: snap.captchaDetected,
              ...(snap.creditsRemaining !== undefined
                ? { creditsRemaining: snap.creditsRemaining }
                : {}),
              availableModels: snap.availableModels,
              degradedAnchors: snap.degradedAnchors,
              brokenAnchors: snap.brokenAnchors,
              ...(snap.readyAssets ? { readyAssets: snap.readyAssets } : {}),
              sanitizedSummary: snap.sanitizedSummary,
            });
          }
        })
        .catch(() => undefined);
    }, 1_000);

    if (typeof chrome !== 'undefined' && chrome.storage?.local) {
      setLearnedSelectorsPersistor((learnedMap) => {
        void chrome.storage.local
          .set({ [SELECTOR_LEARNED_STORAGE_KEY]: learnedMap })
          .catch(() => undefined);
      });

      chrome.storage.onChanged?.addListener((changes, area) => {
        if (area === 'local' && changes[SELECTOR_OVERRIDES_STORAGE_KEY]) {
          applySelectorOverrides(changes[SELECTOR_OVERRIDES_STORAGE_KEY].newValue);
          // Re-probe DOM health immediately so Workbench Flow degradation banner updates without manual re-inspect
          const snap = inspectFlowPage(document, window.location.href, {
            autoDisableAgentMode: false,
          });
          if (snap.brokenAnchors.length === 0 && snap.degradedAnchors.length === 0) {
            disarmRecoveryObserver();
          }
          forwardEvent({
            type: 'flow.inspect_result',
            requestId: '',
            authenticated: snap.authenticated,
            activeRoute: snap.activeRoute,
            agentModeDisabled: snap.agentModeDisabled,
            captchaDetected: snap.captchaDetected,
            ...(snap.captchaDetail ? { captchaDetail: snap.captchaDetail } : {}),
            ...(snap.creditsRemaining !== undefined
              ? { creditsRemaining: snap.creditsRemaining }
              : {}),
            availableModels: snap.availableModels,
            degradedAnchors: snap.degradedAnchors,
            brokenAnchors: snap.brokenAnchors,
            ...(snap.readyAssets ? { readyAssets: snap.readyAssets } : {}),
            sanitizedSummary: snap.sanitizedSummary,
          });
        }
      });
    }

    // 3. Handle commands routed from background `FlowBackgroundCoordinator`
    let activeShotAborted = false;
    chrome.runtime.onMessage.addListener((rawMsg: unknown, _sender, sendResponse) => {
      const msg = rawMsg as Partial<FlowContentCommandMessage> | null;
      if (!msg || msg.channel !== 'gcb:flow-cmd' || !msg.command) {
        return false;
      }

      const cmd = msg.command;
      if (cmd.type === 'flow.inspect') {
        hasReceivedExplicitInspect = true;
        clearTimeout(passiveBootTimer);
        setBackgroundKeepAliveFlag(document, true);
        void storageReady
          .then(() =>
            waitForFlowPageReady(document, () => window.location.href, {
              autoDisableAgentMode: cmd.autoDisableAgentMode,
              timeoutMs: INSPECT_HYDRATION_TIMEOUT_MS,
            }),
          )
          .then((snap) => {
            const event: FlowExtensionEvent = {
              type: 'flow.inspect_result',
              requestId: cmd.requestId,
              authenticated: snap.authenticated,
              activeRoute: snap.activeRoute,
              agentModeDisabled: snap.agentModeDisabled,
              captchaDetected: snap.captchaDetected,
              ...(snap.captchaDetail ? { captchaDetail: snap.captchaDetail } : {}),
              ...(snap.creditsRemaining !== undefined
                ? { creditsRemaining: snap.creditsRemaining }
                : {}),
              availableModels: snap.availableModels,
              degradedAnchors: snap.degradedAnchors,
              brokenAnchors: snap.brokenAnchors,
              ...(snap.readyAssets ? { readyAssets: snap.readyAssets } : {}),
              sanitizedSummary: snap.sanitizedSummary,
            };
            updateBadgeForInspect(snap);
            if (
              !snap.authenticated ||
              snap.brokenAnchors.length > 0 ||
              snap.degradedAnchors.length > 0
            ) {
              armRecoveryObserver();
            } else {
              disarmRecoveryObserver();
            }
            forwardEvent(event);
            sendResponse({ ok: true, event });
          })
          .catch((err) => {
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        return true;
      }

      if (cmd.type === 'flow.pause_queue') {
        activeShotAborted = true;
        badge.update(
          cmd.reason ? `GCB Flow 已暂停 (${cmd.reason})` : 'GCB Flow 已暂停',
          'paused',
        );
        sendResponse({ ok: true });
        return false;
      }

      if (cmd.type === 'flow.exec_shot') {
        activeShotAborted = false;
        hasReceivedExplicitInspect = true;
        clearTimeout(passiveBootTimer);
        setBackgroundKeepAliveFlag(document, true);
        badge.update(
          `GCB Flow 渲染镜头 #${cmd.shotId}${cmd.dryRun ? ' (DryRun)' : ''}`,
          'running',
        );
        let highlightedBtn: HTMLButtonElement | null = null;
        let savedBtnOutline = '';
        let savedBtnOutlineOffset = '';
        let savedBtnBoxShadow = '';
        const clearHumanClickHighlight = (): void => {
          if (highlightedBtn) {
            highlightedBtn.style.outline = savedBtnOutline;
            highlightedBtn.style.outlineOffset = savedBtnOutlineOffset;
            highlightedBtn.style.boxShadow = savedBtnBoxShadow;
            highlightedBtn = null;
          }
        };
        void storageReady
          .then(() =>
            executeFlowShotInPage(document, window.location.href, cmd, {
              drainNetEventsSince,
              shouldAbort: () => activeShotAborted,
              humanClickHandoffTimeoutMs: 90_000,
              onAwaitingHumanClick: ({ shotId, creditCostZero, button }) => {
                clearHumanClickHighlight();
                if (button && button.isConnected) {
                  highlightedBtn = button;
                  savedBtnOutline = button.style.outline;
                  savedBtnOutlineOffset = button.style.outlineOffset;
                  savedBtnBoxShadow = button.style.boxShadow;
                  button.style.outline = '3px solid #f59e0b';
                  button.style.outlineOffset = '3px';
                  button.style.boxShadow = '0 0 0 6px rgba(245, 158, 11, 0.35)';
                  button.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
                }
                badge.update(
                  creditCostZero
                    ? `请点亮框 → 发送镜头 #${shotId}（0积分真实点击校验，点完自动静默保存）`
                    : `请点亮框 → 确认发送镜头 #${shotId}（点完自动静默保存）`,
                  'paused',
                );
                void chrome.runtime
                  .sendMessage({ channel: 'gcb:flow-focus-window' })
                  .catch(() => undefined);
              },
              dispatchTrustedInput: async (req) => {
                const resp = (await chrome.runtime.sendMessage({
                  channel: 'gcb:flow-trusted-input',
                  ...req,
                })) as FlowTrustedInputResponseMessage | undefined;
                return resp ?? { ok: false, error: 'No response from background trusted-input proxy' };
              },
              onHumanClickCaptured: () => {
                clearHumanClickHighlight();
                badge.update(`GCB Flow 渲染镜头 #${cmd.shotId} · 已发送，静默落盘中…`, 'running');
              },
              onEvent: (ev) => {
                if (ev.type === 'flow.paused_needs_human') {
                  badge.update(`GCB Flow 需人工处理: ${ev.reason}`, 'paused');
                }
                forwardEvent(ev);
              },
              onDiscoveredAssetIds: async (assetIds) => {
                await chrome.runtime
                  .sendMessage({
                    channel: 'gcb:flow-slot-assets',
                    requestId: cmd.requestId,
                    assetIds,
                  })
                  .catch(() => undefined);
              },
              saveMediaToLoopback: async ({
                ticket,
                mediaUrl,
                base64Data,
                mimeType,
                inProjectAssetId,
              }) => {
                const resp = (await chrome.runtime.sendMessage({
                  channel: 'gcb:flow-save-media-loopback',
                  requestId: cmd.requestId,
                  shotId: cmd.shotId,
                  ticket,
                  ...(mediaUrl ? { mediaUrl } : {}),
                  ...(base64Data ? { base64Data } : {}),
                  ...(mimeType ? { mimeType } : {}),
                  ...(inProjectAssetId ? { inProjectAssetId } : {}),
                })) as
                  | {
                      ok: boolean;
                      savedRelPath?: string;
                      bytes?: number;
                      error?: string;
                      wrongMediaType?: boolean;
                    }
                  | undefined;
                return resp ?? { ok: false, error: 'No response from background loopback save proxy' };
              },
              triggerDirectUrlDownload: async (url) => {
                await chrome.runtime.sendMessage({
                  channel: 'gcb:flow-direct-download',
                  url,
                });
              },
            }),
          )
          .then((res) => {
            clearHumanClickHighlight();
            if (res.status === 'dry_run_ok') {
              badge.update(`GCB Flow 镜头 #${cmd.shotId} 预检就绪`, 'idle');
            } else if (res.status !== 'paused_needs_human') {
              const confirmedSaved = (res.savedSilentlyCount ?? 0) >= cmd.outputCount;
              badge.update(
                confirmedSaved
                  ? `GCB Flow 镜头 #${cmd.shotId} 已落盘`
                  : `GCB Flow 镜头 #${cmd.shotId} 已触发下载，等待落盘校验`,
                confirmedSaved ? 'idle' : 'running',
              );
            }
            sendResponse({ ok: true, ...res });
          })
          .catch((err) => {
            clearHumanClickHighlight();
            badge.update(`GCB Flow 镜头 #${cmd.shotId} 异常`, 'paused');
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        return true;
      }

      return false;
    });
  },
});
