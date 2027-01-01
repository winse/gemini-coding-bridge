import { isActiveAgentState } from '../agent/loop';
import { resolveStartTaskPlan } from '../agent/session-manager';
import { ConversationSnapshot } from '../adapter/common/types';
import { InPageWorkbenchMode } from '../runtime-messages';
import { deleteConversationWorkbenchMode } from '../storage/conversation-workbench-mode';
import { loadPreferences, savePreferences, WebModelPlatform } from '../storage/preferences';
import {
  createCustomProjectId,
  findProjectForWorkspaceOrId,
  LocalProjectRecord,
  resolveProjectFolders,
  sanitizeProjectName,
  sanitizeSectionName,
  saveStoredProjects,
} from '../storage/projects';
import { DEFAULT_WORKER_CONCURRENCY } from '../subagent/roles';
import {
  activateTabAndWindow,
  buildBoundConversationUrl,
  buildNewConversationTabCreateProperties,
  createUngroupedTab,
  detectPlatformFromUrl,
  deriveTabConversationKey,
  getPlatformDisplayName,
  getPlatformNewChatUrl,
  getPlatformUrlPattern,
  hasStartedTabConversation,
  ModelTabRef,
  resolveExistingConversationTabId,
  resolveWorkerConversationTabId,
  sendTopFrameContentCmd,
} from './tab-adapter';
import { BackgroundActionEnv, UiActionInvocation } from './ui-action-env';

export async function handleConversationControlUiAction(
  env: BackgroundActionEnv,
  call: UiActionInvocation,
): Promise<boolean> {
  const {
    hostClient,
    store,
    mcpCatalog,
    workerAdaptersByTabId,
    workerPool,
    sessionManager,
    dockDispatcher,
    pendingDraftWorkspaceIds,
    uiPorts,
    usageService,
  } = env;
  const resolveTabAccount = env.resolveTabAccount.bind(env);
  const refreshToolbarBadge = env.refreshToolbarBadge.bind(env);
  const pullProjectsFromHost = env.pullProjectsFromHost.bind(env);
  const syncProjectsWithWorkspaces = env.syncProjectsWithWorkspaces.bind(env);
  const resolveRuntimeProjectInfo = env.resolveRuntimeProjectInfo.bind(env);
  const clearDeletedProjectOnSlots = env.clearDeletedProjectOnSlots.bind(env);
  const probeReady = env.probeReady.bind(env);
  const readTabWorkbenchMode = env.readTabWorkbenchMode.bind(env);
  const ensureInPageWorkbenchOpen = env.ensureInPageWorkbenchOpen.bind(env);
  const resolveModelTabById = env.resolveModelTabById.bind(env);
  const resolveActiveModelTabAnyPlatform = env.resolveActiveModelTabAnyPlatform.bind(env);
  const findExistingPlatformTab = env.findExistingPlatformTab.bind(env);
  const findOrCreatePlatformTab = env.findOrCreatePlatformTab.bind(env);
  const recordClientFocus = env.recordClientFocus.bind(env);
  const resolveSenderTargetTab = env.resolveSenderTargetTab.bind(env);
  const resolveControlSlot = env.resolveControlSlot.bind(env);
  const hasPersistedWorkbenchConversation = env.hasPersistedWorkbenchConversation.bind(env);
  const syncTabConversationHistory = env.syncTabConversationHistory.bind(env);
  const refreshHostConnection = env.refreshHostConnection.bind(env);
  const buildDashboardState = env.buildDashboardState.bind(env);
  const broadcastDashboardState = env.broadcastDashboardState.bind(env);

  const {
    msg,
    sender,
    sendResponse,
    senderHostTab,
    isEmbedded,
    isStandaloneWorkbench,
    isSidePanel,
    stateFor,
  } = call;
  void isStandaloneWorkbench;

  switch (msg.action) {
              case 'switchConversation': {
                const targetPlatform = msg.platform;
                const targetConvKey = msg.conversationKey;
                const callerTab = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                const callerTabInfo = callerTab
                  ? await chrome.tabs.get(callerTab.tabId).catch(() => null)
                  : null;
                const callerMode =
                  isEmbedded && senderHostTab
                    ? await readTabWorkbenchMode(senderHostTab.tabId)
                    : null;

                const forceNewTab = Boolean(msg.openInNewTab);

                // 1. One address = one tab: if the target conversation is already open in any browser
                // tab, switch to it (even for "open in new tab"; only blank New Chat may duplicate).
                const tabLookupDeps = {
                  targetPlatform,
                  targetConvKey,
                  sessionTabId: msg.sessionTabId,
                  isWorkerTab: (id: number) => workerAdaptersByTabId.has(id),
                  getTab: (id: number) => chrome.tabs.get(id).catch(() => null),
                  queryPlatformTabs: (platform: WebModelPlatform) =>
                    chrome.tabs.query({ url: getPlatformUrlPattern(platform) }).catch(() => []),
                };
                const existingTabId =
                  forceNewTab && targetConvKey === 'conv:new'
                    ? null
                    : await resolveExistingConversationTabId({
                        ...tabLookupDeps,
                        callerWindowId: callerTabInfo?.windowId,
                        findSlotTabIdByConversation: (platform, convKey) =>
                          sessionManager.findSlotByConversation(platform, convKey)?.tabId ?? null,
                        listTrackedSlotTabIds: () => sessionManager.getAllSlots().map((s) => s.tabId),
                        isTabRunning: (id) => sessionManager.isTabRunning(id),
                        getSlotPlatform: (id) => sessionManager.getSlot(id)?.platform ?? null,
                      });

                // 1b. The conversation lives in a background worker tab (GCB Dock / subagent): just
                // bring that tab to the front. Never open a duplicate tab for the same URL, and never
                // bind a foreground session slot onto the worker's own runtime.
                if (existingTabId === null) {
                  const workerTabId = await resolveWorkerConversationTabId(tabLookupDeps);
                  if (workerTabId !== null) {
                    if (!senderHostTab || senderHostTab.tabId !== workerTabId) {
                      await activateTabAndWindow(workerTabId);
                    }
                    const workerState = await stateFor(isEmbedded ? senderHostTab : callerTab);
                    sendResponse({
                      ok: true,
                      tabId: workerTabId,
                      openedNewTab: false,
                      switchedTab: !callerTab || callerTab.tabId !== workerTabId,
                      state: workerState,
                    });
                    return true;
                  }
                }

                let targetTabId: number;
                let createdNewTab = false;
                let switchedToDifferentTab = false;
                let reusedCrossPlatform = false;
                let cachedCallerSnap: ConversationSnapshot | null | undefined;

                if (existingTabId !== null) {
                  targetTabId = existingTabId;
                  switchedToDifferentTab = !callerTab || callerTab.tabId !== targetTabId;
                  if (isEmbedded || isSidePanel || forceNewTab) {
                    if (!senderHostTab || senderHostTab.tabId !== targetTabId) {
                      await activateTabAndWindow(targetTabId);
                    }
                    if (isEmbedded && switchedToDifferentTab) {
                      void ensureInPageWorkbenchOpen(targetTabId, targetPlatform, callerMode, 5_000, {
                        conversationKey: targetConvKey,
                        respectSavedState: true,
                      });
                    }
                  }
                } else {
                  let canReuseCaller = false;
                  if (!forceNewTab && callerTab) {
                    const callerRunning = sessionManager.isTabRunning(callerTab.tabId);
                    if (!callerRunning) {
                      const snapResp = await sendTopFrameContentCmd<{
                        ok: boolean;
                        snapshot?: ConversationSnapshot;
                      }>(callerTab.tabId, { channel: 'gcb:content-cmd', cmd: 'snapshot' }).catch(
                        () => null,
                      );
                      cachedCallerSnap = snapResp?.ok ? (snapResp.snapshot ?? null) : null;
                      const callerSlot = sessionManager.getSlot(callerTab.tabId);
                      canReuseCaller = !hasStartedTabConversation({
                        platform: callerTab.platform,
                        tab: callerTabInfo,
                        snapshot: cachedCallerSnap,
                        checkpoint: callerSlot?.runtime.getCheckpoint() ?? null,
                        isRunning: callerRunning,
                      });
                    }
                  }

                  // 2. If the current tab has not started a conversation yet, open directly in-place.
                  if (canReuseCaller && callerTab) {
                    targetTabId = callerTab.tabId;
                    reusedCrossPlatform = callerTab.platform !== targetPlatform;
                  } else {
                    // 3. Otherwise open in a normal foreground tab next to the current tab (no tab group).
                    const samePlatformCallerUrl =
                      callerTab && callerTab.platform === targetPlatform
                        ? callerTabInfo?.url
                        : undefined;
                    const initialUrl =
                      buildBoundConversationUrl(
                        targetPlatform,
                        { conversationKey: targetConvKey, route: msg.route },
                        samePlatformCallerUrl,
                      ) ?? getPlatformNewChatUrl(targetPlatform);
                    const created = await createUngroupedTab(
                      buildNewConversationTabCreateProperties(
                        initialUrl,
                        forceNewTab || isEmbedded || isSidePanel,
                        callerTab?.tabId ?? null,
                        callerTabInfo,
                      ),
                    );
                    if (typeof created.id !== 'number') {
                      throw new Error(`无法打开 ${getPlatformDisplayName(targetPlatform)} 会话标签页`);
                    }
                    targetTabId = created.id;
                    createdNewTab = true;
                    switchedToDifferentTab = true;
                  }
                }

                const waitForTabPlatformCommit = async (
                  tabId: number,
                  platform: WebModelPlatform,
                  timeoutMs = 10_000,
                ): Promise<void> => {
                  const deadline = Date.now() + timeoutMs;
                  while (Date.now() < deadline) {
                    const info = await chrome.tabs.get(tabId).catch(() => null);
                    if (info && detectPlatformFromUrl(info.url) === platform) {
                      return;
                    }
                    await new Promise((r) => setTimeout(r, 150));
                  }
                };

                const targetRef: ModelTabRef = { tabId: targetTabId, platform: targetPlatform };
                const destSlot = sessionManager.getOrCreateSlot(targetTabId, targetPlatform);
                destSlot.suppressedAutoSyncKey = null;
                recordClientFocus(sender, targetTabId);

                const destIsRunning = sessionManager.isTabRunning(targetTabId);
                if (!destIsRunning && targetConvKey !== 'conv:new') {
                  let currentDocId = '';
                  let didCrossPlatformReload = false;
                  let didReloadWithoutContentScript = false;
                  if (!createdNewTab) {
                    const tabInfo =
                      callerTab && callerTab.tabId === targetTabId && callerTabInfo
                        ? callerTabInfo
                        : await chrome.tabs.get(targetTabId).catch(() => null);
                    const targetUrl = buildBoundConversationUrl(
                      targetPlatform,
                      { conversationKey: targetConvKey, route: msg.route },
                      reusedCrossPlatform ? undefined : tabInfo?.url,
                    );
                    if (reusedCrossPlatform) {
                      if (targetUrl) {
                        await chrome.tabs
                          .update(targetTabId, { url: targetUrl })
                          .catch(() => undefined);
                        didCrossPlatformReload = true;
                      }
                    } else {
                      const currentSnap =
                        callerTab &&
                        callerTab.tabId === targetTabId &&
                        cachedCallerSnap !== undefined
                          ? cachedCallerSnap
                          : await sendTopFrameContentCmd<{
                              ok: boolean;
                              snapshot?: ConversationSnapshot;
                            }>(targetTabId, { channel: 'gcb:content-cmd', cmd: 'snapshot' })
                              .then((r) => (r?.ok ? (r.snapshot ?? null) : null))
                              .catch(() => null);
                      currentDocId = currentSnap?.documentId ?? '';
                      const tabAlreadyOnTarget =
                        deriveTabConversationKey(targetPlatform, tabInfo) === targetConvKey;
                      const shouldNavigate = Boolean(
                        targetUrl &&
                          (currentSnap
                            ? currentSnap.conversationKey !== targetConvKey
                            : !tabAlreadyOnTarget),
                      );
                      if (shouldNavigate && targetUrl) {
                        const navResp = await sendTopFrameContentCmd<{
                          ok: boolean;
                          method?: 'spa' | 'reload';
                        }>(targetTabId, {
                          channel: 'gcb:content-cmd',
                          cmd: 'navigateConversation',
                          conversationKey: targetConvKey,
                          url: targetUrl,
                        }).catch(() => ({ ok: false as const, method: 'reload' as const }));
                        if (!navResp?.ok || navResp.method !== 'spa') {
                          await chrome.tabs
                            .update(targetTabId, { url: targetUrl })
                            .catch(() => undefined);
                          if (!navResp?.ok) {
                            didReloadWithoutContentScript = true;
                          }
                        }
                      }
                    }
                  }

                  const prefs = await loadPreferences();
                  const wsId =
                    sessionManager.getEffectiveWorkspaceId(
                      targetTabId,
                      prefs.selectedWorkspaceId ?? env.workspaces[0]?.workspaceId ?? null,
                    ) ?? '';
                  const wsName =
                    env.workspaces.find((w) => w.workspaceId === wsId)?.name ??
                    env.workspaces[0]?.name ??
                    '当前项目';
                  const destAccount = await resolveTabAccount(targetTabId).catch(() => null);
                  const synced = await destSlot.runtime.syncConversationHistory({
                    platform: targetPlatform,
                    conversationKey: targetConvKey,
                    tabId: targetTabId,
                    documentId: currentDocId,
                    route: msg.route,
                    workspaceId: wsId,
                    ...(destAccount ? { accountKey: destAccount.accountKey } : {}),
                    projectName: wsName,
                    os: env.hostInfo?.os ?? 'windows',
                    mode: prefs.mode,
                    autoSend: prefs.autoSend,
                    agentAllowedCommands: prefs.agentAllowedCommands,
                    transcript: null,
                    allowSwitchFromPaused: true,
                  });
                  if (synced?.binding.workspaceId) {
                    destSlot.selectedWorkspaceId = synced.binding.workspaceId;
                  }
                  env.recentSessionsDirty = true;

                  if (createdNewTab || didCrossPlatformReload || didReloadWithoutContentScript) {
                    void (async () => {
                      if (didCrossPlatformReload) {
                        await waitForTabPlatformCommit(targetTabId, targetPlatform, 10_000);
                      }
                      await probeReady(targetTabId, targetPlatform, 12_000);
                      if (isEmbedded) {
                        await ensureInPageWorkbenchOpen(
                          targetTabId,
                          targetPlatform,
                          callerMode,
                          3_000,
                          {
                            conversationKey: targetConvKey,
                            respectSavedState: true,
                          },
                        );
                      }
                      await syncTabConversationHistory(targetRef, {
                        retryIfEmpty: true,
                        ignoreSuppression: true,
                      });
                      await broadcastDashboardState();
                    })().catch(() => undefined);
                  } else {
                    void syncTabConversationHistory(targetRef, {
                      retryIfEmpty: true,
                      ignoreSuppression: true,
                    }).then(() => broadcastDashboardState());
                  }
                } else if (reusedCrossPlatform && !destIsRunning) {
                  await chrome.tabs
                    .update(targetTabId, { url: getPlatformNewChatUrl(targetPlatform) })
                    .catch(() => undefined);
                  if (isEmbedded) {
                    void waitForTabPlatformCommit(targetTabId, targetPlatform, 10_000)
                      .then(() =>
                        ensureInPageWorkbenchOpen(targetTabId, targetPlatform, callerMode, 8_000, {
                          conversationKey: 'conv:new',
                          respectSavedState: true,
                        }),
                      )
                      .catch(() => undefined);
                  }
                } else if (createdNewTab && isEmbedded) {
                  void ensureInPageWorkbenchOpen(targetTabId, targetPlatform, callerMode, 10_000, {
                    conversationKey: targetConvKey,
                    respectSavedState: true,
                  });
                }

                // For embedded workbench that jumped to a different tab, keep returning senderHostTab's
                // own state to the old iframe so the old tab never renders another tab's checkpoint!
                const responseTarget =
                  isEmbedded && switchedToDifferentTab ? senderHostTab! : targetRef;
                const nextState = await buildDashboardState(responseTarget, {
                  includeInPageMode: isEmbedded,
                });
                refreshToolbarBadge();
                await broadcastDashboardState();
                sendResponse({
                  ok: true,
                  tabId: targetTabId,
                  openedNewTab: createdNewTab,
                  switchedTab: switchedToDifferentTab,
                  state: nextState,
                });
                return true;
              }
              case 'renameSession': {
                const newTitle = msg.newTitle.replace(/\s+/g, ' ').trim().slice(0, 160);
                if (!newTitle) {
                  throw new Error('会话标题不能为空');
                }
                await sessionManager.renameConversation(msg.platform, msg.conversationKey, newTitle);
                env.recentSessionsDirty = true;

                let syncedNative = false;
                let reason: string | undefined;
                if (msg.syncNative !== false) {
                  const target =
                    senderHostTab && senderHostTab.platform === msg.platform
                      ? senderHostTab
                      : await findExistingPlatformTab(msg.platform);
                  if (target) {
                    const actResp = await sendTopFrameContentCmd<{
                      ok: boolean;
                      syncedNative?: boolean;
                      reason?: string;
                    }>(target.tabId, {
                      channel: 'gcb:content-cmd',
                      cmd: 'sidebarAction',
                      conversationKey: msg.conversationKey,
                      action: 'rename',
                      titleHint: msg.titleHint,
                      newTitle,
                    }).catch(() => null);
                    syncedNative = Boolean(actResp?.ok && actResp.syncedNative);
                    reason = actResp?.reason;
                    env.invalidateSidebarCache?.(target.tabId);
                  }
                }
                const nextState = await stateFor();
                await broadcastDashboardState();
                sendResponse({
                  ok: true,
                  syncedNative,
                  ...(reason ? { reason } : {}),
                  state: nextState,
                });
                return true;
              }
              case 'deleteSession': {
                await sessionManager.deleteConversation(msg.platform, msg.conversationKey);
                void deleteConversationWorkbenchMode(msg.platform, msg.conversationKey);
                env.recentSessionsDirty = true;
                refreshToolbarBadge();

                let syncedNative = false;
                let reason: string | undefined;
                let nativeTargetTabId: number | null = null;
                if (msg.deleteNative) {
                  const target =
                    senderHostTab && senderHostTab.platform === msg.platform
                      ? senderHostTab
                      : await findExistingPlatformTab(msg.platform);
                  if (target) {
                    nativeTargetTabId = target.tabId;
                    const actResp = await sendTopFrameContentCmd<{
                      ok: boolean;
                      syncedNative?: boolean;
                      reason?: string;
                    }>(target.tabId, {
                      channel: 'gcb:content-cmd',
                      cmd: 'sidebarAction',
                      conversationKey: msg.conversationKey,
                      action: 'delete',
                      titleHint: msg.titleHint,
                    }).catch((err) => ({
                      ok: false,
                      syncedNative: false,
                      reason: err instanceof Error ? err.message : String(err),
                    }));
                    syncedNative = Boolean(actResp?.ok && actResp.syncedNative);
                    reason = actResp?.reason;
                    env.invalidateSidebarCache?.(target.tabId);
                  } else {
                    reason = '当前未找到已打开的对应网页标签页';
                  }
                }
                const nextState = await stateFor();
                await broadcastDashboardState();
                if (
                  msg.deleteNative &&
                  syncedNative &&
                  nativeTargetTabId !== null &&
                  nextState.sidebarConversations?.some(
                    (c) =>
                      c.platform === msg.platform && c.conversationKey === msg.conversationKey,
                  )
                ) {
                  const tabIdToRefresh = nativeTargetTabId;
                  setTimeout(() => {
                    env.invalidateSidebarCache?.(tabIdToRefresh);
                    void broadcastDashboardState().catch(() => undefined);
                  }, 1500);
                }
                sendResponse({
                  ok: true,
                  syncedNative,
                  ...(reason ? { reason } : {}),
                  state: nextState,
                });
                return true;
              }
              case 'nativeSidebarAction': {
                const target =
                  senderHostTab && senderHostTab.platform === msg.platform
                    ? senderHostTab
                    : await findExistingPlatformTab(msg.platform);
                let syncedNative = false;
                let reason: string | undefined;
                if (target) {
                  const actResp = await sendTopFrameContentCmd<{
                    ok: boolean;
                    syncedNative?: boolean;
                    reason?: string;
                  }>(target.tabId, {
                    channel: 'gcb:content-cmd',
                    cmd: 'sidebarAction',
                    conversationKey: msg.conversationKey,
                    action: msg.sidebarAction,
                    titleHint: msg.titleHint,
                    newTitle: msg.newTitle,
                  }).catch((err) => ({
                    ok: false,
                    syncedNative: false,
                    reason: err instanceof Error ? err.message : String(err),
                  }));
                  syncedNative = Boolean(actResp?.ok && actResp.syncedNative);
                  reason = actResp?.reason;
                  env.invalidateSidebarCache?.(target.tabId);
                } else {
                  reason = '当前未找到已打开的对应网页标签页';
                }
                const nextState = await stateFor();
                await broadcastDashboardState();
                sendResponse({
                  ok: true,
                  syncedNative,
                  ...(reason ? { reason } : {}),
                  state: nextState,
                });
                return true;
              }
              case 'confirmSend': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无待发送的任务会话');
                if (msg.enableAutoSend) {
                  await savePreferences({ autoSend: true });
                  await resolved.slot.runtime.setPreferences({ autoSend: true });
                }
                const cp = resolved.slot.runtime.getCheckpoint();
                if (cp) {
                  sessionManager.assertNoConflictingActiveRun(
                    cp.platform ?? resolved.slot.platform,
                    cp.binding.conversationKey,
                    resolved.slot.tabId,
                  );
                }
                await resolved.slot.runtime.confirmAndSendPending({
                  allowDocumentRebind: true,
                  tabId: resolved.slot.tabId,
                  replaceDraft: true,
                });
                env.recentSessionsDirty = true;
                sendResponse({ ok: true, state: await stateFor(senderHostTab ?? resolved.target) });
                return true;
              }
              case 'sendProtocolReminder': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无活动会话可发送协议提醒');
                const cp = resolved.slot.runtime.getCheckpoint();
                if (cp) {
                  sessionManager.assertNoConflictingActiveRun(
                    cp.platform ?? resolved.slot.platform,
                    cp.binding.conversationKey,
                    resolved.slot.tabId,
                  );
                }
                await resolved.slot.runtime.sendProtocolReminder({ tabId: resolved.slot.tabId });
                sendResponse({ ok: true, state: await stateFor(senderHostTab ?? resolved.target) });
                return true;
              }
              case 'decideApproval': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无待审批的操作');
                if (msg.setApprovalPolicy) {
                  const updated = await savePreferences({
                    approvalPolicy: msg.setApprovalPolicy,
                  });
                  await sessionManager.updatePreferencesForSlot(resolved.slot.tabId, {
                    approvalPolicy: updated.approvalPolicy,
                  });
                }
                await resolved.slot.runtime.decideApproval(msg.decision);
                const state = await stateFor(senderHostTab ?? resolved.target);
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                return true;
              }
              case 'resolveFileLock': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无待处理的文件锁冲突');
                const cp = resolved.slot.runtime.getCheckpoint();
                if (cp) {
                  sessionManager.assertNoConflictingActiveRun(
                    cp.platform ?? resolved.slot.platform,
                    cp.binding.conversationKey,
                    resolved.slot.tabId,
                  );
                }
                const result = await resolved.slot.runtime.resolveFileLock(msg.decision, {
                  tabId: resolved.slot.tabId,
                  isOwnerSessionActivelyRunning: (ownerId) =>
                    sessionManager.isSessionActivelyRunning(ownerId),
                  onOwnerSessionClosedFallback: (ownerId) =>
                    sessionManager.markSessionNeedsHostRebind(ownerId),
                });
                env.recentSessionsDirty = true;
                refreshToolbarBadge();
                const state = await stateFor(senderHostTab ?? resolved.target);
                await broadcastDashboardState();
                sendResponse({ ok: true, result, state });
                return true;
              }
              case 'pause': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (resolved) {
                  await resolved.slot.runtime.pause();
                }
                env.recentSessionsDirty = true;
                refreshToolbarBadge();
                sendResponse({ ok: true, state: await stateFor(senderHostTab ?? resolved?.target) });
                return true;
              }
              case 'resume': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无可恢复的暂停会话');
                const { slot } = resolved;
                const cp = slot.runtime.getCheckpoint();
                if (cp) {
                  sessionManager.assertNoConflictingActiveRun(
                    cp.platform ?? slot.platform,
                    cp.binding.conversationKey,
                    slot.tabId,
                  );
                }

                let navigated = false;
                if (
                  cp &&
                  msg.navigateToBound !== false &&
                  cp.binding.conversationKey !== 'conv:new'
                ) {
                  const currentSnap = await slot.adapter.snapshot().catch(() => null);
                  if (currentSnap && currentSnap.conversationKey !== cp.binding.conversationKey) {
                    const resolvedTabId = slot.tabId;
                    const boundPlatform: WebModelPlatform = cp.platform ?? slot.platform;
                    const tabInfo = await chrome.tabs.get(resolvedTabId).catch(() => null);
                    const targetUrl = buildBoundConversationUrl(
                      boundPlatform,
                      cp.binding,
                      tabInfo?.url,
                    );
                    if (targetUrl) {
                      const prevMode = await readTabWorkbenchMode(resolvedTabId);
                      const navResp = await sendTopFrameContentCmd<{
                        ok: boolean;
                        method?: 'spa' | 'reload';
                      }>(resolvedTabId, {
                        channel: 'gcb:content-cmd',
                        cmd: 'navigateConversation',
                        conversationKey: cp.binding.conversationKey,
                        url: targetUrl,
                      }).catch(() => ({ ok: false as const, method: 'reload' as const }));

                      let switchedViaSpa = false;
                      if (navResp?.ok && navResp.method === 'spa') {
                        const spaDeadline = Date.now() + 2800;
                        while (Date.now() < spaDeadline) {
                          await new Promise((r) => setTimeout(r, 140));
                          const probeSnap = await slot.adapter.snapshot().catch(() => null);
                          if (probeSnap?.conversationKey === cp.binding.conversationKey) {
                            switchedViaSpa = true;
                            const domSettleDeadline = Date.now() + 700;
                            while (Date.now() < domSettleDeadline) {
                              const settled = await slot.adapter.snapshot().catch(() => null);
                              if (
                                settled &&
                                (settled.text !== currentSnap.text ||
                                  settled.assistantMessageKey !== currentSnap.assistantMessageKey)
                              ) {
                                break;
                              }
                              await new Promise((r) => setTimeout(r, 120));
                            }
                            break;
                          }
                        }
                      }

                      if (!switchedViaSpa) {
                        const oldDocId = currentSnap.documentId;
                        const hadUiConnected = uiPorts.size > 0;
                        slot.reloadingForBoundResume = hadUiConnected;
                        if (env.uiDisconnectTimer) {
                          clearTimeout(env.uiDisconnectTimer);
                          env.uiDisconnectTimer = null;
                        }
                        try {
                          await sendTopFrameContentCmd(resolvedTabId, {
                            channel: 'gcb:content-cmd',
                            cmd: 'setNavigationGuard',
                            guard: { active: false },
                          }).catch(() => undefined);
                          await chrome.tabs.update(resolvedTabId, { url: targetUrl });
                          const reloadDeadline = Date.now() + 15_000;
                          const expectsHistory =
                            (cp.waitBaselineCount ?? 0) > 0 ||
                            (cp.messages ?? []).some((m) => m.role === 'assistant');
                          let hydratedSnap: ConversationSnapshot | null = null;
                          while (Date.now() < reloadDeadline) {
                            await new Promise((r) => setTimeout(r, 250));
                            const probeSnap = await slot.adapter.snapshot().catch(() => null);
                            if (
                              probeSnap &&
                              probeSnap.conversationKey === cp.binding.conversationKey &&
                              probeSnap.documentId !== oldDocId &&
                              probeSnap.composerReady !== false
                            ) {
                              hydratedSnap = probeSnap;
                              break;
                            }
                          }
                          if (hydratedSnap && expectsHistory && hydratedSnap.assistantTurnCount === 0) {
                            const historyDeadline = Math.min(reloadDeadline, Date.now() + 3500);
                            while (Date.now() < historyDeadline) {
                              await new Promise((r) => setTimeout(r, 200));
                              const histSnap = await slot.adapter.snapshot().catch(() => null);
                              if (histSnap && histSnap.assistantTurnCount > 0 && !histSnap.generating) {
                                break;
                              }
                            }
                          }
                          if (prevMode === 'full' || prevMode === 'split') {
                            await sendTopFrameContentCmd(resolvedTabId, {
                              channel: 'gcb:content-cmd',
                              cmd: 'setWorkbenchMode',
                              mode: prevMode,
                              persist: false,
                            }).catch(() => undefined);
                            if (hadUiConnected) {
                              slot.runtime.setUiPanelConnected(true);
                            }
                          }
                        } finally {
                          slot.reloadingForBoundResume = false;
                          if (uiPorts.size === 0 && hadUiConnected) {
                            env.uiDisconnectTimer = setTimeout(() => {
                              env.uiDisconnectTimer = null;
                              if (uiPorts.size === 0 && !sessionManager.isAnySlotReloadingForResume()) {
                                sessionManager.setGlobalUiConnected(false);
                              }
                            }, 5000);
                          }
                        }
                      }

                      slot.platform = boundPlatform;
                      slot.adapter.setPreferredPlatform(boundPlatform);
                      slot.adapter.setTargetTab(resolvedTabId, boundPlatform);
                      navigated = true;
                    }
                  }
                }

                await slot.runtime.resume({
                  deferImmediateTurnCheck: navigated,
                  tabId: slot.tabId,
                });
                env.recentSessionsDirty = true;
                refreshToolbarBadge();
                const nextState = await stateFor(senderHostTab ?? resolved.target);
                await broadcastDashboardState();
                sendResponse({ ok: true, state: nextState });
                return true;
              }
              case 'stop': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (resolved) {
                  await resolved.slot.runtime.stop();
                }
                env.recentSessionsDirty = true;
                refreshToolbarBadge();
                sendResponse({ ok: true, state: await stateFor(senderHostTab ?? resolved?.target) });
                return true;
              }
              case 'exportLogs': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                const cp =
                  resolved?.slot.runtime.getCheckpoint() ??
                  sessionManager.getFallbackLatestCheckpoint();
                const exported = await hostClient.exportLogs(cp?.sessionId);
                sendResponse({ ok: true, exported });
                return true;
              }
              case 'clearLogs': {
                await hostClient.clearLogs();
                sendResponse({ ok: true, state: await stateFor() });
                return true;
              }
    default:
      return false;
  }
  return true;
}
