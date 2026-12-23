import { DEFAULT_WEB_MODEL_PLATFORM, normalizePlatformId } from '../platform/registry';
import { isActiveAgentState } from '../agent/loop';
import { isExternalNonWorkbenchCheckpoint } from '../storage/history-sync';
import { formatModelDisplayLabel, resolveModelDisplayLabel } from '../adapter/common/model-picker-labels';
import {
  applyEditRerunModelSwitchOnCheckpoint,
  initializeCheckpointStartAndModel,
  recordModelSwitchOnCheckpoint,
} from '../agent/checkpoint-model-switch';
import { isCheckpointMatchingTabConversation } from '../workbench/timeline';
import { resolveStartTaskPlan, TabSessionSlot } from '../agent/session-manager';
import { ConversationSnapshot } from '../adapter/common/types';
import { InPageWorkbenchMode } from '../runtime-messages';
import {
  loadPreferences,
  PersistedModelSelection,
  savePreferences,
  WebModelPlatform,
} from '../storage/preferences';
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
  detectPlatformFromUrl,
  deriveTabConversationKey,
  getPlatformDisplayName,
  getPlatformNewChatUrl,
  getPlatformUrlPattern,
  hasStartedTabConversation,
  ModelTabRef,
  resolveExistingConversationTabId,
  sendTopFrameContentCmd,
  TabMessagingAdapter,
} from './tab-adapter';
import { getPlatformDescriptor } from '../platform/registry';
import { resolveConversationModel, setConversationModel } from '../storage/conversation-model';
import { BackgroundActionEnv, UiActionInvocation } from './ui-action-env';

function resolveEffectiveActionModelLabel(
  platform: WebModelPlatform,
  explicitLabel: string | undefined,
  savedSel: { currentLabel: string; submenuLabel?: string } | undefined,
): string | undefined {
  const cleanExplicit = (explicitLabel ?? '').replace(/\s+/g, ' ').trim();
  if (cleanExplicit) return cleanExplicit;
  if (!getPlatformDescriptor(platform).capabilities.supportsInteractiveModelPicker || !savedSel?.currentLabel) return undefined;
  const formatted =
    formatModelDisplayLabel(
      resolveModelDisplayLabel(savedSel.currentLabel, [], savedSel.submenuLabel),
    ) || savedSel.currentLabel;
  const cleanSaved = formatted.replace(/\s+/g, ' ').trim();
  return cleanSaved || undefined;
}

export async function handleTaskLifecycleUiAction(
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

  const markCheckpointUpdated = (cp: ReturnType<TabSessionSlot<TabMessagingAdapter>['runtime']['getCheckpoint']>) => {
    if (env.upsertCachedCheckpoint) {
      env.upsertCachedCheckpoint(cp);
    } else {
      env.recentSessionsDirty = true;
    }
  };

  const dispatchDeferredOutboundSend = (
    targetSlot: TabSessionSlot<TabMessagingAdapter>,
    platform: WebModelPlatform,
    opts?: {
      initialSnapshot?: ConversationSnapshot | null;
      startModelSel?: PersistedModelSelection;
    },
  ) => {
    const liveCp = targetSlot.runtime.getCheckpoint();
    if (!liveCp || liveCp.state !== 'SEND_RESULT' || !liveCp.sendingOutbound) {
      return;
    }
    void targetSlot.runtime
      .confirmAndSendPending(
        opts?.initialSnapshot ? { initialSnapshot: opts.initialSnapshot } : undefined,
      )
      .then(async () => {
        if (opts?.startModelSel) {
          const postCp = targetSlot.runtime.getCheckpoint();
          if (
            postCp?.binding.conversationKey &&
            postCp.binding.conversationKey !== 'conv:new'
          ) {
            await setConversationModel(
              platform,
              postCp.binding.conversationKey,
              opts.startModelSel,
              { onlyIfAbsent: true },
            ).catch(() => undefined);
          }
        }
      })
      .catch(() => undefined);
  };

  switch (msg.action) {
              case 'startTask': {
                const prefs = await loadPreferences();
                workerPool.setMaxConcurrency(
                  prefs.maxConcurrentWorkers ?? DEFAULT_WORKER_CONCURRENCY,
                );

                let target: ModelTabRef | null = null;
                if (senderHostTab && !workerAdaptersByTabId.has(senderHostTab.tabId)) {
                  // Deterministic same-tab binding when launched from the in-page workbench.
                  target = senderHostTab;
                  if (prefs.preferredPlatform !== target.platform) {
                    await savePreferences({ preferredPlatform: target.platform });
                  }
                } else {
                  const candidate = await resolveSenderTargetTab(sender, msg.targetTabId, {
                    fallbackAnyTab: false,
                  });
                  if (candidate && !sessionManager.isTabRunning(candidate.tabId)) {
                    target = candidate;
                  } else {
                    const activeModel = await resolveActiveModelTabAnyPlatform();
                    if (activeModel && !sessionManager.isTabRunning(activeModel.tabId)) {
                      target = activeModel;
                    } else {
                      const targetPlatform = normalizePlatformId(
                        prefs.preferredPlatform ?? DEFAULT_WEB_MODEL_PLATFORM,
                      );
                      const found = await findOrCreatePlatformTab(targetPlatform, false, {
                        preferIdle: true,
                        preferBlankNewChat: true,
                      });
                      if (found.created) {
                        await probeReady(found.tabId, targetPlatform);
                      }
                      target = { tabId: found.tabId, platform: targetPlatform };
                    }
                  }
                }

                const { tabId: targetTabId, platform: targetPlatform } = target;
                if (sessionManager.isTabRunning(targetTabId)) {
                  throw new Error(
                    '当前标签页已有任务正在运行，请先排队/插队，或点击左侧「+」新开并行会话页签',
                  );
                }

                const slot = sessionManager.getOrCreateSlot(targetTabId, targetPlatform);
                const preSnap = await slot.adapter.snapshot().catch(() => null);
                if (preSnap && preSnap.composerReady === false) {
                  throw new Error(
                    `当前 ${getPlatformDisplayName(targetPlatform)} 页面未检测到可用输入框（可能不是对话页或尚未加载完成），请切换到有效对话页后再发送任务`,
                  );
                }
                const convKey = preSnap?.conversationKey ?? 'conv:new';
                sessionManager.assertNoConflictingActiveRun(targetPlatform, convKey, targetTabId);
                // New chat -> GCB-wide (latest) model; existing conversation -> its own model.
                const startModelSel = await resolveConversationModel({
                  platform: targetPlatform,
                  conversationKey: convKey,
                  globalSelection: prefs.selectedModelByPlatform?.[targetPlatform],
                });

                const compositeKey = `${targetPlatform}::${convKey}`;
                const isSuppressedConv = slot.suppressedAutoSyncKey === compositeKey;
                const existingCp = slot.runtime.getCheckpoint();
                const alreadySyncedConv = Boolean(
                  existingCp &&
                    !isExternalNonWorkbenchCheckpoint(existingCp) &&
                    isCheckpointMatchingTabConversation(existingCp, {
                      platform: targetPlatform,
                      conversationKey: convKey,
                      tabId: targetTabId,
                      documentId: preSnap?.documentId,
                    }),
                );
                if (convKey !== 'conv:new' && !isSuppressedConv && !alreadySyncedConv) {
                  await syncTabConversationHistory(target, {
                    retryIfEmpty: false,
                    prefetchedSnapshot: preSnap,
                    waitForEmail: false,
                  });
                }
                // Native "branch conversation" of a Workbench thread (possibly still on an un-keyed
                // new-chat route): inherit the source history/rounds instead of restarting at R1.
                // An explicit send here hands the tab over to the branch, stopping the previous
                // task's live background work (it stays saved as PAUSED in its own conversation).
                if (!isSuppressedConv && !alreadySyncedConv && env.tryAdoptBranchedConversation) {
                  const latestCp = slot.runtime.getCheckpoint();
                  const nowMatches = Boolean(
                    preSnap &&
                      latestCp &&
                      !isExternalNonWorkbenchCheckpoint(latestCp) &&
                      isCheckpointMatchingTabConversation(latestCp, {
                        platform: targetPlatform,
                        conversationKey: convKey,
                        tabId: targetTabId,
                        documentId: preSnap.documentId,
                      }),
                  );
                  if (!nowMatches) {
                    const startAcct = await resolveTabAccount(targetTabId).catch(() => null);
                    await env
                      .tryAdoptBranchedConversation(target, {
                        snapshot: preSnap,
                        accountKey: startAcct?.accountKey ?? null,
                        stopLiveWork: true,
                      })
                      .catch(() => null);
                  }
                }

                const fallbackWsId = sessionManager.getEffectiveWorkspaceId(
                  targetTabId,
                  prefs.selectedWorkspaceId ?? env.workspaces[0]?.workspaceId ?? null,
                );
                const plan = resolveStartTaskPlan({
                  checkpoint: slot.runtime.getCheckpoint(),
                  platform: targetPlatform,
                  conversationKey: convKey,
                  tabId: targetTabId,
                  documentId: preSnap?.documentId,
                  isSuppressedConversation: isSuppressedConv,
                  forceNewSession: msg.forceNewSession,
                  fallbackWorkspaceId: fallbackWsId,
                });
                const wsId = plan.workspaceId;
                if (!wsId) {
                  throw new Error('请先点击「+ 授权」选择并授权一个本地项目目录');
                }
                const projMetaForStart = resolveRuntimeProjectInfo({
                  projectId:
                    plan.matchedCheckpoint?.projectId ??
                    slot.selectedProjectId ??
                    prefs.selectedProjectId,
                  workspaceId: wsId,
                });
                if (env.workspaces.some((w) => w.workspaceId === wsId)) {
                  slot.selectedWorkspaceId = wsId;
                  if (projMetaForStart.projectId) {
                    slot.selectedProjectId = projMetaForStart.projectId;
                  }
                }
                recordClientFocus(sender, targetTabId);

                await sessionManager.updatePreferencesForSlot(targetTabId, {
                  approvalPolicy: prefs.approvalPolicy,
                  aiTimeoutMs: prefs.aiTimeoutMs,
                  aiTimeoutMaxRetries: prefs.aiTimeoutMaxRetries,
                });

                // Never wipe/reset history to R1 when sending into an existing Workbench thread
                // unless forceNewSession was requested. Conversely, if the current tab holds an
                // external (non-Workbench) conversation, open a clean new Workbench tab instead
                // of injecting a coding task into the user's external chat!
                const targetTabInfo = await chrome.tabs.get(targetTabId).catch(() => null);
                const shouldIsolateExternalTab =
                  !plan.shouldAutoContinue &&
                  !plan.matchedCheckpoint &&
                  hasStartedTabConversation({
                    platform: targetPlatform,
                    tab: targetTabInfo,
                    snapshot: preSnap,
                    checkpoint: null,
                    isRunning: false,
                  });

                if (shouldIsolateExternalTab) {
                  const callerMode =
                    isEmbedded && senderHostTab
                      ? await readTabWorkbenchMode(senderHostTab.tabId)
                      : null;
                  const created = await chrome.tabs.create(
                    buildNewConversationTabCreateProperties(
                      getPlatformNewChatUrl(targetPlatform),
                      isEmbedded || isSidePanel,
                      targetTabId,
                      targetTabInfo,
                    ),
                  );
                  if (typeof created.id !== 'number') {
                    throw new Error(`无法新建 ${getPlatformDisplayName(targetPlatform)} 工作台会话标签页`);
                  }
                  const newTabId = created.id;
                  const newTarget: ModelTabRef = { tabId: newTabId, platform: targetPlatform };
                  const newSlot = sessionManager.getOrCreateSlot(newTabId, targetPlatform);
                  if (env.workspaces.some((w) => w.workspaceId === wsId)) {
                    newSlot.selectedWorkspaceId = wsId;
                    if (projMetaForStart.projectId) {
                      newSlot.selectedProjectId = projMetaForStart.projectId;
                    }
                  }
                  recordClientFocus(sender, newTabId);
                  await sessionManager.updatePreferencesForSlot(newTabId, {
                    approvalPolicy: prefs.approvalPolicy,
                    aiTimeoutMs: prefs.aiTimeoutMs,
                    aiTimeoutMaxRetries: prefs.aiTimeoutMaxRetries,
                  });

                  await probeReady(newTabId, targetPlatform, 15_000);
                  if (isEmbedded) {
                    await ensureInPageWorkbenchOpen(newTabId, targetPlatform, callerMode, 4_000);
                  }
                  if (msg.images && msg.images.length > 0) {
                    const imgResp = await sendTopFrameContentCmd<{ ok: boolean; error?: string }>(
                      newTabId,
                      {
                        channel: 'gcb:content-cmd',
                        cmd: 'attachImages',
                        images: msg.images,
                        preserveFocus: false,
                        uploadSettleTimeoutMs: 6_000,
                      },
                    ).catch(() => null);
                    if (imgResp && imgResp.ok === false) {
                      throw new Error(imgResp.error ?? '图片上传到新建工作台页面失败');
                    }
                  }

                  const startAccount = await resolveTabAccount(newTabId).catch(() => null);
                  const isolatedStartSel = prefs.selectedModelByPlatform?.[targetPlatform];
                  const isolatedModelLabel = resolveEffectiveActionModelLabel(
                    targetPlatform,
                    msg.modelLabel,
                    isolatedStartSel,
                  );
                  await newSlot.runtime.startTask({
                    tabId: newTabId,
                    workspaceId: wsId,
                    ...(startAccount ? { accountKey: startAccount.accountKey } : {}),
                    ...projMetaForStart,
                    userTask: msg.userTask,
                    mode: prefs.mode,
                    approvalPolicy: prefs.approvalPolicy,
                    autoSend: prefs.autoSend,
                    agentAllowedCommands: prefs.agentAllowedCommands,
                    platform: targetPlatform,
                    initialModelLabel: isolatedModelLabel,
                    deferOutboundSend: true,
                  });
                  const isolatedCp = newSlot.runtime.getCheckpoint();
                  if (
                    isolatedStartSel &&
                    isolatedCp?.binding.conversationKey &&
                    isolatedCp.binding.conversationKey !== 'conv:new'
                  ) {
                    await setConversationModel(
                      targetPlatform,
                      isolatedCp.binding.conversationKey,
                      isolatedStartSel,
                      { onlyIfAbsent: true },
                    );
                  }
                  if (
                    initializeCheckpointStartAndModel(isolatedCp, {
                      modelLabel: isolatedModelLabel,
                    })
                  ) {
                    await store
                      .saveCheckpoint(isolatedCp!, { preserveUpdatedAt: true })
                      .catch(() => undefined);
                  }
                  markCheckpointUpdated(isolatedCp);
                  const responseTarget = isEmbedded ? senderHostTab! : newTarget;
                  const nextState = await buildDashboardState(responseTarget, {
                    includeInPageMode: isEmbedded,
                    allowCachedSidebar: true,
                  });
                  sendResponse({
                    ok: true,
                    openedNewTab: true,
                    tabId: newTabId,
                    state: nextState,
                  });
                  void broadcastDashboardState();
                  dispatchDeferredOutboundSend(newSlot, targetPlatform, {
                    startModelSel: isolatedStartSel,
                  });
                  break;
                }

                let continuedExisting = false;
                let responseSnapshot: ConversationSnapshot | null = preSnap;
                let deferredModelSel: PersistedModelSelection | undefined;
                if (plan.shouldAutoContinue) {
                  slot.suppressedAutoSyncKey = null;
                  recordModelSwitchOnCheckpoint(slot.runtime.getCheckpoint(), {
                    toModel: resolveEffectiveActionModelLabel(
                      targetPlatform,
                      msg.modelLabel,
                      startModelSel,
                    ),
                  });
                  await slot.runtime.continueUserConversation({
                    userMessage: msg.userTask,
                    mode: prefs.mode,
                    approvalPolicy: prefs.approvalPolicy,
                    autoSend: prefs.autoSend,
                    agentAllowedCommands: prefs.agentAllowedCommands,
                    tabId: targetTabId,
                    workspaceId: wsId,
                    ...projMetaForStart,
                    ...(preSnap ? { initialSnapshot: preSnap } : {}),
                    deferOutboundSend: true,
                  });
                  continuedExisting = true;
                }

                if (!continuedExisting) {
                  slot.suppressedAutoSyncKey = null;
                  const hadImagesToAttach = Boolean(msg.images && msg.images.length > 0);
                  if (hadImagesToAttach) {
                    const imgResp = await sendTopFrameContentCmd<{ ok: boolean; error?: string }>(
                      targetTabId,
                      {
                        channel: 'gcb:content-cmd',
                        cmd: 'attachImages',
                        images: msg.images!,
                        preserveFocus: false,
                        uploadSettleTimeoutMs: 6_000,
                      },
                    ).catch(() => null);
                    if (imgResp && imgResp.ok === false) {
                      throw new Error(imgResp.error ?? '图片上传到左侧页面失败');
                    }
                    responseSnapshot = null;
                  }
                  const initialModelLabel = resolveEffectiveActionModelLabel(
                    targetPlatform,
                    msg.modelLabel,
                    startModelSel,
                  );
                  const startAccount = await resolveTabAccount(targetTabId).catch(() => null);
                  await slot.runtime.startTask({
                    tabId: targetTabId,
                    workspaceId: wsId,
                    ...(startAccount ? { accountKey: startAccount.accountKey } : {}),
                    ...projMetaForStart,
                    userTask: msg.userTask,
                    mode: prefs.mode,
                    approvalPolicy: prefs.approvalPolicy,
                    autoSend: prefs.autoSend,
                    agentAllowedCommands: prefs.agentAllowedCommands,
                    platform: targetPlatform,
                    ...(responseSnapshot ? { initialSnapshot: responseSnapshot } : {}),
                    initialModelLabel,
                    deferOutboundSend: true,
                  });
                  const startedCp = slot.runtime.getCheckpoint();
                  deferredModelSel = startModelSel;
                  if (
                    startModelSel &&
                    startedCp?.binding.conversationKey &&
                    startedCp.binding.conversationKey !== 'conv:new'
                  ) {
                    await setConversationModel(
                      targetPlatform,
                      startedCp.binding.conversationKey,
                      startModelSel,
                      { onlyIfAbsent: true },
                    );
                  }
                  if (
                    initializeCheckpointStartAndModel(startedCp, {
                      modelLabel: initialModelLabel,
                    })
                  ) {
                    await store
                      .saveCheckpoint(startedCp!, { preserveUpdatedAt: true })
                      .catch(() => undefined);
                  }
                }
                markCheckpointUpdated(slot.runtime.getCheckpoint());
                const nextStartState = await stateFor(target, {
                  prefetchedSnapshot: responseSnapshot,
                  allowCachedSidebar: true,
                  preferFreshCachedSnapshot: true,
                });
                sendResponse({ ok: true, tabId: targetTabId, state: nextStartState });
                dispatchDeferredOutboundSend(slot, targetPlatform, {
                  initialSnapshot: responseSnapshot,
                  startModelSel: deferredModelSel,
                });
                return true;
              }
              case 'continueTask': {
                const [prefs, target] = await Promise.all([
                  loadPreferences(),
                  resolveSenderTargetTab(sender, msg.targetTabId),
                ]);
                if (!target) {
                  throw new Error('当前无历史会话可继续，请直接发送新任务');
                }
                const slot = sessionManager.getOrCreateSlot(target.tabId, target.platform);
                const cp = slot.runtime.getCheckpoint();
                if (!cp) {
                  const snapResp = await sendTopFrameContentCmd<{
                    ok: boolean;
                    snapshot?: ConversationSnapshot;
                  }>(target.tabId, { channel: 'gcb:content-cmd', cmd: 'snapshot' }).catch(
                    () => null,
                  );
                  if (snapResp?.ok && snapResp.snapshot?.conversationKey) {
                    sessionManager.assertNoConflictingActiveRun(
                      target.platform,
                      snapResp.snapshot.conversationKey,
                      target.tabId,
                    );
                  }
                  throw new Error('当前无历史会话可继续，请直接发送新任务');
                }
                sessionManager.assertNoConflictingActiveRun(
                  cp.platform ?? target.platform,
                  cp.binding.conversationKey,
                  target.tabId,
                );
                slot.suppressedAutoSyncKey = null;
                recordClientFocus(sender, target.tabId);
                const wsIdForContinue =
                  cp.binding.workspaceId ||
                  slot.selectedWorkspaceId ||
                  prefs.selectedWorkspaceId ||
                  env.workspaces[0]?.workspaceId ||
                  undefined;
                const projMetaForContinue = resolveRuntimeProjectInfo({
                  projectId: cp.projectId,
                  workspaceId: wsIdForContinue,
                });
                const [continueModelSel, continueSnap] = await Promise.all([
                  resolveConversationModel({
                    platform: target.platform,
                    conversationKey: cp.binding.conversationKey,
                    globalSelection: prefs.selectedModelByPlatform?.[target.platform],
                  }),
                  slot.adapter.snapshot().catch(() => null),
                ]);
                recordModelSwitchOnCheckpoint(cp, {
                  toModel: resolveEffectiveActionModelLabel(
                    target.platform,
                    msg.modelLabel,
                    continueModelSel,
                  ),
                });
                await slot.runtime.continueUserConversation({
                  userMessage: msg.userMessage,
                  mode: prefs.mode,
                  approvalPolicy: prefs.approvalPolicy,
                  autoSend: prefs.autoSend,
                  agentAllowedCommands: prefs.agentAllowedCommands,
                  tabId: target.tabId,
                  workspaceId: wsIdForContinue,
                  ...projMetaForContinue,
                  sendImmediately: msg.sendImmediately,
                  ...(continueSnap ? { initialSnapshot: continueSnap } : {}),
                  deferOutboundSend: true,
                });
                markCheckpointUpdated(slot.runtime.getCheckpoint());
                const nextContinueState = await stateFor(target, {
                  prefetchedSnapshot: continueSnap,
                  allowCachedSidebar: true,
                  preferFreshCachedSnapshot: true,
                });
                sendResponse({ ok: true, state: nextContinueState });
                dispatchDeferredOutboundSend(slot, target.platform, {
                  initialSnapshot: continueSnap,
                });
                return true;
              }
              case 'recordModelSwitch': {
                const target = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                if (!target) {
                  sendResponse({ ok: true, changed: false });
                  return true;
                }
                const slot = sessionManager.getSlot(target.tabId);
                const cp = slot?.runtime.getCheckpoint() ?? null;
                if (!slot || !cp || isExternalNonWorkbenchCheckpoint(cp)) {
                  sendResponse({ ok: true, changed: false });
                  return true;
                }
                const snapResp = await sendTopFrameContentCmd<{
                  ok: boolean;
                  snapshot?: ConversationSnapshot;
                }>(target.tabId, { channel: 'gcb:content-cmd', cmd: 'snapshot' }).catch(
                  () => null,
                );
                if (
                  snapResp?.ok &&
                  snapResp.snapshot &&
                  !isCheckpointMatchingTabConversation(cp, {
                    tabId: target.tabId,
                    platform: target.platform,
                    conversationKey: snapResp.snapshot.conversationKey,
                    documentId: snapResp.snapshot.documentId,
                  })
                ) {
                  sendResponse({ ok: true, changed: false });
                  return true;
                }
                const { messageMutated, labelMutated } = recordModelSwitchOnCheckpoint(cp, {
                  fromModel: msg.fromModel,
                  toModel: msg.toModel,
                });
                if (messageMutated || labelMutated) {
                  await store
                    .saveCheckpoint(cp, { preserveUpdatedAt: true })
                    .catch(() => undefined);
                }
                const nextState = await stateFor(target);
                if (messageMutated) {
                  await broadcastDashboardState();
                }
                sendResponse({ ok: true, changed: messageMutated, state: nextState });
                return true;
              }
              case 'editAndRerunMessage': {
                let prefs = await loadPreferences();
                const target = await resolveSenderTargetTab(sender, msg.targetTabId);
                if (!target) {
                  throw new Error('当前无历史会话可编辑，请直接在底部输入框发送新任务');
                }
                const supportsPicker = getPlatformDescriptor(target.platform).capabilities
                  .supportsInteractiveModelPicker;
                if (msg.modelChanged && msg.modelSelection && supportsPicker) {
                  prefs = await savePreferences({
                    selectedModelByPlatform: {
                      ...(prefs.selectedModelByPlatform ?? {}),
                      [target.platform]: msg.modelSelection,
                    },
                  });
                }
                const effectiveDesiredModelFromMsg = supportsPicker
                  ? msg.modelSelection
                  : undefined;
                const slot = sessionManager.getOrCreateSlot(target.tabId, target.platform);
                const cp = slot.runtime.getCheckpoint();
                // The edited conversation's own model (not the GCB-wide one) unless the user just changed it.
                const effectiveDesiredModel = !supportsPicker
                    ? undefined
                    : (effectiveDesiredModelFromMsg ??
                      (await resolveConversationModel({
                        platform: target.platform,
                        conversationKey: cp?.binding.conversationKey,
                        globalSelection: prefs.selectedModelByPlatform?.[target.platform],
                      })));
                if (effectiveDesiredModelFromMsg && cp) {
                  await setConversationModel(
                    target.platform,
                    cp.binding.conversationKey,
                    effectiveDesiredModelFromMsg,
                  );
                }
                const preEditModelLabel = cp?.activeModelLabel;
                if (!cp) {
                  throw new Error('当前无历史会话可编辑，请直接在底部输入框发送新任务');
                }
                sessionManager.assertNoConflictingActiveRun(
                  cp.platform ?? target.platform,
                  cp.binding.conversationKey,
                  target.tabId,
                );
                slot.suppressedAutoSyncKey = null;
                const wsIdForEdit =
                  cp.binding.workspaceId ||
                  slot.selectedWorkspaceId ||
                  prefs.selectedWorkspaceId ||
                  env.workspaces[0]?.workspaceId ||
                  undefined;
                const projMetaForEdit = resolveRuntimeProjectInfo({
                  projectId: cp.projectId,
                  workspaceId: wsIdForEdit,
                });
                const editRes = await slot.runtime.editAndRerunMessage({
                  originalText: msg.originalText,
                  newText: msg.newText,
                  userTurnIndex: msg.userTurnIndex,
                  messageId: msg.messageId,
                  domMessageKey: msg.domMessageKey,
                  mode: prefs.mode,
                  approvalPolicy: prefs.approvalPolicy,
                  autoSend: prefs.autoSend,
                  agentAllowedCommands: prefs.agentAllowedCommands,
                  tabId: target.tabId,
                  workspaceId: wsIdForEdit,
                  ...projMetaForEdit,
                  ...(msg.images ? { images: msg.images } : {}),
                  ...(msg.addedImages ? { addedImages: msg.addedImages } : {}),
                  ...(msg.removedImageNames ? { removedImageNames: msg.removedImageNames } : {}),
                  ...(msg.imagesModified ? { imagesModified: true } : {}),
                  ...(effectiveDesiredModel ? { desiredModel: effectiveDesiredModel } : {}),
                  ...(msg.modelChanged ? { modelChanged: true } : {}),
                  allowFreshChatFallback: true,
                });

                if (editRes.method === 'fresh-chat-required') {
                  // Turn 0 with modified images on a platform whose inline turn editor doesn't accept image uploads:
                  // cleanly navigate the current tab to a fresh chat, apply the chosen model, upload the full image set, and re-run!
                  const newChatUrl = getPlatformNewChatUrl(target.platform);
                  const navResp = await sendTopFrameContentCmd<{
                    ok: boolean;
                    method?: 'spa' | 'reload';
                  }>(target.tabId, {
                    channel: 'gcb:content-cmd',
                    cmd: 'navigateConversation',
                    conversationKey: 'conv:new',
                    url: newChatUrl,
                  }).catch(() => null);
                  if (!navResp?.ok || navResp.method === 'reload') {
                    await chrome.tabs.update(target.tabId, { url: newChatUrl });
                  }
                  await probeReady(target.tabId, target.platform, 12_000);
                  const settleDeadline = Date.now() + 5_000;
                  while (Date.now() < settleDeadline) {
                    const snapResp = await sendTopFrameContentCmd<{
                      ok: boolean;
                      snapshot?: ConversationSnapshot;
                    }>(target.tabId, {
                      channel: 'gcb:content-cmd',
                      cmd: 'snapshot',
                    }).catch(() => null);
                    if (
                      snapResp?.ok &&
                      snapResp.snapshot?.conversationKey === 'conv:new' &&
                      snapResp.snapshot.composerReady !== false
                    ) {
                      break;
                    }
                    await new Promise((r) => setTimeout(r, 120));
                  }
                  if (effectiveDesiredModel && supportsPicker) {
                    await sendTopFrameContentCmd(target.tabId, {
                      channel: 'gcb:content-cmd',
                      cmd: 'applyModelSelection',
                      selection: effectiveDesiredModel,
                    }).catch(() => null);
                  }
                  if (msg.images && msg.images.length > 0) {
                    const imgResp = await sendTopFrameContentCmd<{ ok: boolean; error?: string }>(
                      target.tabId,
                      {
                        channel: 'gcb:content-cmd',
                        cmd: 'attachImages',
                        images: msg.images,
                        preserveFocus: false,
                        uploadSettleTimeoutMs: 6_000,
                      },
                    ).catch(() => null);
                    if (imgResp && imgResp.ok === false) {
                      throw new Error(imgResp.error ?? '图片上传到新建对话失败');
                    }
                  }
                  const prevSessionId = slot.runtime.getCheckpoint()?.sessionId;
                  await slot.runtime.resetSession();
                  if (
                    prevSessionId &&
                    sessionManager.getFallbackLatestCheckpoint()?.sessionId === prevSessionId
                  ) {
                    sessionManager.clearFallbackLatestCheckpoint();
                  }
                  const startAccount = await resolveTabAccount(target.tabId).catch(() => null);
                  await slot.runtime.startTask({
                    tabId: target.tabId,
                    workspaceId: wsIdForEdit ?? cp.binding.workspaceId,
                    ...(startAccount ? { accountKey: startAccount.accountKey } : {}),
                    ...projMetaForEdit,
                    userTask: msg.newText,
                    mode: prefs.mode,
                    approvalPolicy: prefs.approvalPolicy,
                    autoSend: prefs.autoSend,
                    agentAllowedCommands: prefs.agentAllowedCommands,
                    platform: target.platform,
                  });
                  const rerunCp = slot.runtime.getCheckpoint();
                  if (effectiveDesiredModel && rerunCp?.binding.conversationKey) {
                    await setConversationModel(
                      target.platform,
                      rerunCp.binding.conversationKey,
                      effectiveDesiredModel,
                      { onlyIfAbsent: true },
                    );
                  }
                  if (
                    initializeCheckpointStartAndModel(rerunCp, {
                      modelLabel: resolveEffectiveActionModelLabel(
                        target.platform,
                        undefined,
                        effectiveDesiredModel,
                      ),
                    })
                  ) {
                    await store
                      .saveCheckpoint(rerunCp!, { preserveUpdatedAt: true })
                      .catch(() => undefined);
                  }
                  env.recentSessionsDirty = true;
                  const nextState = await stateFor(target);
                  await broadcastDashboardState();
                  sendResponse({ ok: true, method: 'new-chat-rerun', state: nextState });
                  break;
                }

                if (
                  applyEditRerunModelSwitchOnCheckpoint(slot.runtime.getCheckpoint(), {
                    desiredModel: effectiveDesiredModel,
                    modelChanged: msg.modelChanged,
                    previousModelLabel: msg.previousModelLabel || preEditModelLabel,
                  })
                ) {
                  await store
                    .saveCheckpoint(slot.runtime.getCheckpoint()!, { preserveUpdatedAt: true })
                    .catch(() => undefined);
                }
                env.recentSessionsDirty = true;
                const nextState = await stateFor(target);
                await broadcastDashboardState();
                sendResponse({ ok: true, method: editRes.method, state: nextState });
                return true;
              }
              case 'resetSession': {
                const prefs = await loadPreferences();
                const callerTab = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                const callerRunning = Boolean(
                  callerTab && sessionManager.isTabRunning(callerTab.tabId),
                );
                const callerTabInfo = callerTab
                  ? await chrome.tabs.get(callerTab.tabId).catch(() => null)
                  : null;
                let callerHasExternalConv = false;
                if (!msg.forceInPlace && !msg.openInNewTab && !callerRunning && callerTab) {
                  const callerSnapResp = await sendTopFrameContentCmd<{
                    ok: boolean;
                    snapshot?: ConversationSnapshot;
                  }>(callerTab.tabId, { channel: 'gcb:content-cmd', cmd: 'snapshot' }).catch(
                    () => null,
                  );
                  const callerSnap = callerSnapResp?.ok ? (callerSnapResp.snapshot ?? null) : null;
                  const callerSlot = sessionManager.getSlot(callerTab.tabId);
                  const callerCp = callerSlot?.runtime.getCheckpoint() ?? null;
                  const hasMatchingWorkbenchCp = Boolean(
                    callerCp &&
                      !isExternalNonWorkbenchCheckpoint(callerCp) &&
                      callerSnap &&
                      isCheckpointMatchingTabConversation(callerCp, {
                        platform: callerTab.platform,
                        conversationKey: callerSnap.conversationKey,
                        tabId: callerTab.tabId,
                        documentId: callerSnap.documentId,
                      }),
                  );
                  if (
                    !hasMatchingWorkbenchCp &&
                    hasStartedTabConversation({
                      platform: callerTab.platform,
                      tab: callerTabInfo,
                      snapshot: callerSnap,
                      checkpoint: null,
                      isRunning: false,
                    })
                  ) {
                    const convKey =
                      callerSnap?.conversationKey ||
                      deriveTabConversationKey(callerTab.platform, callerTabInfo);
                    const hasSavedWorkbenchCp = Boolean(
                      convKey &&
                        convKey !== 'conv:new' &&
                        (await hasPersistedWorkbenchConversation(callerTab.platform, convKey)),
                    );
                    callerHasExternalConv = !hasSavedWorkbenchCp;
                  }
                }
                const shouldOpenNewTab =
                  !msg.forceInPlace &&
                  (Boolean(msg.openInNewTab) || callerRunning || callerHasExternalConv);

                if (shouldOpenNewTab) {
                  // Preserve the actively running task or external conversation! Open a fresh parallel tab instead.
                  const targetPlatform: WebModelPlatform =
                    msg.platform ??
                    callerTab?.platform ??
                    prefs.preferredPlatform ??
                    'gemini';
                  const callerMode =
                    isEmbedded && senderHostTab
                      ? await readTabWorkbenchMode(senderHostTab.tabId)
                      : null;
                  const created = await chrome.tabs.create(
                    buildNewConversationTabCreateProperties(
                      getPlatformNewChatUrl(targetPlatform),
                      isEmbedded || isSidePanel,
                      callerTab?.tabId ?? null,
                      callerTabInfo,
                    ),
                  );
                  if (typeof created.id !== 'number') {
                    throw new Error(`无法新建 ${getPlatformDisplayName(targetPlatform)} 并行会话标签页`);
                  }
                  const newTabId = created.id;
                  const newSlot = sessionManager.getOrCreateSlot(newTabId, targetPlatform);
                  const resetProj = findProjectForWorkspaceOrId(env.projects, {
                    projectId: msg.projectId,
                    workspaceId: msg.workspaceId,
                  });
                  const resolvedResetWs =
                    msg.workspaceId ??
                    resetProj?.primaryWorkspaceId ??
                    sessionManager.getEffectiveWorkspaceId(
                      callerTab?.tabId ?? null,
                      prefs.selectedWorkspaceId,
                    );
                  newSlot.selectedWorkspaceId = resolvedResetWs;
                  newSlot.selectedProjectId =
                    resetProj?.projectId ??
                    (msg.workspaceId
                      ? null
                      : callerTab
                        ? (sessionManager.getSlot(callerTab.tabId)?.selectedProjectId ??
                          prefs.selectedProjectId ??
                          null)
                        : (prefs.selectedProjectId ?? null));
                  if (msg.workspaceId || resetProj) {
                    await savePreferences({
                      selectedWorkspaceId: resolvedResetWs,
                      ...(resetProj ? { selectedProjectId: resetProj.projectId } : {}),
                    });
                  }
                  recordClientFocus(sender, newTabId);

                  await probeReady(newTabId, targetPlatform, 10_000).catch(() => undefined);
                  if (isEmbedded) {
                    await ensureInPageWorkbenchOpen(newTabId, targetPlatform, callerMode, 4_000);
                  }

                  env.recentSessionsDirty = true;
                  const newTarget: ModelTabRef = { tabId: newTabId, platform: targetPlatform };
                  const nextState = await buildDashboardState(
                    isEmbedded ? senderHostTab : newTarget,
                    { includeInPageMode: isEmbedded },
                  );
                  await broadcastDashboardState();
                  sendResponse({
                    ok: true,
                    openedNewTab: true,
                    tabId: newTabId,
                    state: nextState,
                  });
                  break;
                }

                // In-place reset on an idle/paused tab (or after native New Chat navigation).
                // Never touches any sibling tab's running runtime!
                if (callerTab) {
                  const slot = sessionManager.getOrCreateSlot(callerTab.tabId, callerTab.platform);
                  const snapResp = await sendTopFrameContentCmd<{
                    ok: boolean;
                    snapshot?: ConversationSnapshot;
                  }>(callerTab.tabId, { channel: 'gcb:content-cmd', cmd: 'snapshot' }).catch(
                    () => null,
                  );
                  if (
                    snapResp?.ok &&
                    snapResp.snapshot &&
                    snapResp.snapshot.conversationKey !== 'conv:new'
                  ) {
                    slot.suppressedAutoSyncKey = `${callerTab.platform}::${snapResp.snapshot.conversationKey}`;
                  } else {
                    slot.suppressedAutoSyncKey = null;
                  }
                  const inPlaceProj = findProjectForWorkspaceOrId(env.projects, {
                    projectId: msg.projectId,
                    workspaceId: msg.workspaceId,
                  });
                  const inPlaceWs = msg.workspaceId ?? inPlaceProj?.primaryWorkspaceId ?? null;
                  if (inPlaceWs) {
                    slot.selectedWorkspaceId = inPlaceWs;
                    slot.selectedProjectId = inPlaceProj?.projectId ?? null;
                    await savePreferences({
                      selectedWorkspaceId: inPlaceWs,
                      ...(inPlaceProj ? { selectedProjectId: inPlaceProj.projectId } : {}),
                    });
                    try {
                      env.mcpHub = await hostClient.listMcpServers(inPlaceWs);
                      mcpCatalog.updateSnapshot(env.mcpHub);
                    } catch {
                      // ignore
                    }
                  } else {
                    slot.selectedWorkspaceId = null;
                    slot.selectedProjectId = null;
                  }
                  const prevSessionId = slot.runtime.getCheckpoint()?.sessionId;
                  await slot.runtime.resetSession();
                  if (
                    prevSessionId &&
                    sessionManager.getFallbackLatestCheckpoint()?.sessionId === prevSessionId
                  ) {
                    sessionManager.clearFallbackLatestCheckpoint();
                  }
                } else {
                  sessionManager.clearFallbackLatestCheckpoint();
                  await store.clearLatestPointer().catch(() => undefined);
                }

                env.recentSessionsDirty = true;
                refreshToolbarBadge();
                const nextState = await stateFor(callerTab ?? undefined);
                await broadcastDashboardState();
                sendResponse({ ok: true, openedNewTab: false, state: nextState });
                return true;
              }
    default:
      return false;
  }
  return true;
}
