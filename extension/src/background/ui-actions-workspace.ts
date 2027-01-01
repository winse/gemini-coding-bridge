import { DEFAULT_WEB_MODEL_PLATFORM, normalizePlatformId } from '../platform/registry';
import { isActiveAgentState } from '../agent/loop';
import { resolveStartTaskPlan } from '../agent/session-manager';
import { ConversationSnapshot } from '../adapter/common/types';
import { InPageWorkbenchMode } from '../runtime-messages';
import { INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY } from '../inpage/workbench-host';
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
import { streamWorkspaceFileAsDataUrl } from '../native/client';
import { classifyAttachmentKind, ComposerAttachment, resolveSafeUploadFileInfo } from '../adapter/common/composer-attachments';
import { resolveAuthorizedProjectWorkspaceIds } from './composer-bridge';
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
  sendTopFrameContentCmd,
} from './tab-adapter';
import { BackgroundActionEnv, UiActionInvocation } from './ui-action-env';

export async function handleWorkspaceAndSystemUiAction(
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
              case 'getState': {
                sendResponse({ ok: true, state: await stateFor() });
                return true;
              }
              case 'openSetupPage': {
                await createUngroupedTab({ url: chrome.runtime.getURL('/setup.html') });
                sendResponse({ ok: true, state: await stateFor() });
                return true;
              }
              case 'openActivityPage': {
                const target = await resolveSenderTargetTab(sender, msg.targetTabId);
                const baseUrl = chrome.runtime.getURL('/activity.html');
                const url = target ? `${baseUrl}?tabId=${target.tabId}` : baseUrl;
                await createUngroupedTab({ url });
                sendResponse({ ok: true, state: await stateFor(target) });
                return true;
              }
              case 'openWorkbenchPage': {
                if (msg.standalone) {
                  await createUngroupedTab({ url: chrome.runtime.getURL('/workbench.html') });
                  sendResponse({ ok: true, state: await stateFor() });
                  break;
                }
                const prefs = await loadPreferences();
                const fallbackPlatform = normalizePlatformId(
                  prefs.preferredPlatform ?? DEFAULT_WEB_MODEL_PLATFORM,
                );
                let target = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                if (!target) {
                  target = await resolveActiveModelTabAnyPlatform();
                }
                if (!target) {
                  const found = await findOrCreatePlatformTab(fallbackPlatform, true);
                  target = { tabId: found.tabId, platform: fallbackPlatform };
                } else {
                  await activateTabAndWindow(target.tabId);
                }

                await probeReady(target.tabId, target.platform, 10_000);
                sessionManager.getOrCreateSlot(target.tabId, target.platform);
                recordClientFocus(sender, target.tabId);

                await sendTopFrameContentCmd(target.tabId, {
                  channel: 'gcb:content-cmd',
                  cmd: 'setWorkbenchMode',
                  mode: msg.mode ?? 'open',
                });
                sendResponse({
                  ok: true,
                  state: await buildDashboardState(target, { includeInPageMode: true }),
                });
                return true;
              }
              case 'setInPageWorkbenchMode': {
                const target = await resolveSenderTargetTab(sender, msg.targetTabId);
                if (!target) {
                  throw new Error('未找到可切换页内工作台的 Gemini / AI Studio 标签页');
                }
                await sendTopFrameContentCmd(target.tabId, {
                  channel: 'gcb:content-cmd',
                  cmd: 'setWorkbenchMode',
                  mode: msg.mode,
                });
                const nextState = await buildDashboardState(senderHostTab ?? target, {
                  includeInPageMode: true,
                });
                await broadcastDashboardState();
                sendResponse({ ok: true, state: nextState });
                return true;
              }
              case 'bindCurrentTab': {
                const target =
                  senderHostTab ??
                  (typeof msg.targetTabId === 'number'
                    ? await resolveModelTabById(msg.targetTabId)
                    : null) ??
                  (await resolveActiveModelTabAnyPlatform());
                if (!target) {
                  throw new Error('请先切到一个已打开的 Gemini 或 Google AI Studio 页面');
                }
                const slot = sessionManager.getOrCreateSlot(target.tabId, target.platform);
                slot.suppressedAutoSyncKey = null;
                recordClientFocus(sender, target.tabId);
                await savePreferences({ preferredPlatform: target.platform });
                if (!sessionManager.isTabRunning(target.tabId)) {
                  await syncTabConversationHistory(target, {
                    retryIfEmpty: true,
                    ignoreSuppression: true,
                  });
                }
                const nextState = await stateFor(target);
                await broadcastDashboardState();
                sendResponse({ ok: true, state: nextState });
                return true;
              }
              case 'focusGeminiTab': {
                if (
                  senderHostTab &&
                  (typeof msg.tabId !== 'number' || msg.tabId === senderHostTab.tabId) &&
                  (!msg.platform || msg.platform === senderHostTab.platform)
                ) {
                  const curMode = await readTabWorkbenchMode(senderHostTab.tabId);
                  const nextMode: InPageWorkbenchMode = curMode === 'split' ? 'hidden' : 'split';
                  await sendTopFrameContentCmd(senderHostTab.tabId, {
                    channel: 'gcb:content-cmd',
                    cmd: 'setWorkbenchMode',
                    mode: nextMode,
                  });
                  sendResponse({ ok: true, state: await stateFor(senderHostTab) });
                  break;
                }
                let focusedTarget: ModelTabRef | undefined;
                if (typeof msg.tabId === 'number') {
                  const existingTab = await chrome.tabs.get(msg.tabId).catch(() => null);
                  if (existingTab && typeof existingTab.id === 'number') {
                    await activateTabAndWindow(existingTab.id);
                    const resolved = await resolveModelTabById(existingTab.id);
                    if (resolved) {                      recordClientFocus(sender, resolved.tabId);
                      focusedTarget = resolved;
                    }
                  }
                }
                if (!focusedTarget) {
                  const prefs = await loadPreferences();
                  const targetPlatform = normalizePlatformId(
                    msg.platform ?? prefs.preferredPlatform ?? DEFAULT_WEB_MODEL_PLATFORM,
                  );
                  const found = await findOrCreatePlatformTab(targetPlatform, true);
                  focusedTarget = { tabId: found.tabId, platform: targetPlatform };
                  recordClientFocus(sender, found.tabId);
                }
                const nextState = await stateFor(focusedTarget);
                await broadcastDashboardState();
                sendResponse({ ok: true, state: nextState });
                return true;
              }
              case 'failoverPlatform': {
                const targetPlatform = msg.targetPlatform;
                const prefs = await savePreferences({ preferredPlatform: targetPlatform });
                const prevResolved = await resolveControlSlot(sender, msg.targetTabId);
                const prevSlot = prevResolved?.slot ?? null;
                const prevCp = prevSlot?.runtime.getCheckpoint() ?? null;
                const callerMode =
                  isEmbedded && senderHostTab
                    ? await readTabWorkbenchMode(senderHostTab.tabId)
                    : null;

                const handoff = prevSlot && prevCp ? prevSlot.runtime.buildCompactionHandoff() : '';
                const inheritedModifiedFiles = prevCp ? [...prevCp.modifiedFiles] : [];
                const inheritedTestStatus = prevCp?.testStatus ?? 'not_run';
                const wsId =
                  prevCp?.binding.workspaceId ??
                  prevSlot?.selectedWorkspaceId ??
                  prefs.selectedWorkspaceId ??
                  env.workspaces[0]?.workspaceId;

                if (prevSlot && prevCp && prevCp.state !== 'IDLE' && prevCp.state !== 'COMPLETED') {
                  await prevSlot.runtime.stop();
                }

                // Never hijack another actively running, external, or the poisoned source tab when failing over!
                const { tabId: targetTabId } = await findOrCreatePlatformTab(
                  targetPlatform,
                  isEmbedded || isSidePanel,
                  { preferIdle: true, preferBlankNewChat: true, excludeTabId: prevSlot?.tabId },
                );
                await probeReady(targetTabId, targetPlatform);
                if (isEmbedded) {
                  await ensureInPageWorkbenchOpen(targetTabId, targetPlatform, callerMode, 4_000);
                }

                const newSlot = sessionManager.getOrCreateSlot(targetTabId, targetPlatform);
                if (wsId) newSlot.selectedWorkspaceId = wsId;
                recordClientFocus(sender, targetTabId);

                if (prevCp && wsId && handoff) {
                  const failoverAccount = await resolveTabAccount(targetTabId).catch(() => null);
                  await newSlot.runtime.startTask({
                    tabId: targetTabId,
                    workspaceId: wsId,
                    ...(failoverAccount ? { accountKey: failoverAccount.accountKey } : {}),
                    ...(prevCp.projectId ? { projectId: prevCp.projectId } : {}),
                    ...(prevCp.projectName ? { projectNameOverride: prevCp.projectName } : {}),
                    ...(prevCp.projectFolders && prevCp.projectFolders.length > 0
                      ? { projectFolders: prevCp.projectFolders }
                      : {}),
                    userTask: handoff,
                    mode: prevCp.mode ?? prefs.mode,
                    approvalPolicy: prevCp.approvalPolicy ?? prefs.approvalPolicy,
                    autoSend: prevCp.autoSend ?? prefs.autoSend,
                    agentAllowedCommands: prefs.agentAllowedCommands,
                    platform: targetPlatform,
                    inheritedModifiedFiles,
                    inheritedTestStatus,
                  });
                }

                env.recentSessionsDirty = true;
                const newTarget: ModelTabRef = { tabId: targetTabId, platform: targetPlatform };
                const state = await stateFor(isEmbedded ? senderHostTab : newTarget);
                await broadcastDashboardState();
                sendResponse({ ok: true, tabId: targetTabId, state });
                return true;
              }
              case 'updateOutputFilter': {
                env.outputFilter = await hostClient.setOutputFilterConfig(msg.patch);
                if (env.hostInfo) {
                  env.hostInfo = { ...env.hostInfo, outputFilter: env.outputFilter };
                }
                const state = await stateFor();
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                return true;
              }
              case 'enqueueSteering': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无活动会话可发送纠偏指令');
                const steerImages = msg.images && msg.images.length > 0 ? msg.images : undefined;
                const outcome = msg.interrupt
                  ? await resolved.slot.runtime.steerImmediately(msg.instruction, {
                      ...(steerImages ? { images: steerImages } : {}),
                      deferOutboundSend: true,
                    })
                  : (await resolved.slot.runtime.enqueueSteering(
                      msg.instruction,
                      steerImages ? { images: steerImages } : undefined,
                    ),
                    'injected' as const);
                const state = await stateFor(senderHostTab ?? resolved.target, {
                  allowCachedSidebar: true,
                  preferFreshCachedSnapshot: true,
                });
                sendResponse({ ok: true, outcome, state });
                void broadcastDashboardState();
                if (msg.interrupt) {
                  const liveCp = resolved.slot.runtime.getCheckpoint();
                  if (liveCp?.state === 'SEND_RESULT' && liveCp.sendingOutbound) {
                    void resolved.slot.runtime.confirmAndSendPending().catch(() => undefined);
                  }
                }
                return true;
              }
              case 'enqueueFollowUp': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无活动会话可加入排队消息');
                const item = await resolved.slot.runtime.enqueueFollowUp(
                  msg.message,
                  msg.images && msg.images.length > 0 ? { images: msg.images } : undefined,
                );
                const state = await stateFor(senderHostTab ?? resolved.target, {
                  allowCachedSidebar: true,
                  preferFreshCachedSnapshot: true,
                });
                sendResponse({ ok: true, item, state });
                void broadcastDashboardState();
                return true;
              }
              case 'editQueuedFollowUp': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无活动会话');
                const updated = await resolved.slot.runtime.editQueuedFollowUp(msg.id, msg.message);
                const state = await stateFor(senderHostTab ?? resolved.target);
                await broadcastDashboardState();
                sendResponse({ ok: true, updated, state });
                return true;
              }
              case 'deleteQueuedFollowUp': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无活动会话');
                const deleted = await resolved.slot.runtime.deleteQueuedFollowUp(msg.id);
                const state = await stateFor(senderHostTab ?? resolved.target);
                await broadcastDashboardState();
                sendResponse({ ok: true, deleted, state });
                return true;
              }
              case 'steerQueuedFollowUp': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无活动会话');
                const cp = resolved.slot.runtime.getCheckpoint();
                if (cp && !isActiveAgentState(cp.state)) {
                  sessionManager.assertNoConflictingActiveRun(
                    cp.platform ?? resolved.slot.platform,
                    cp.binding.conversationKey,
                    resolved.slot.tabId,
                  );
                }
                const outcome = await resolved.slot.runtime.steerQueuedFollowUp(msg.id);
                const state = await stateFor(senderHostTab ?? resolved.target);
                await broadcastDashboardState();
                sendResponse({ ok: true, outcome, state });
                return true;
              }
              case 'steerSubagent': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前会话未启用子代理编排器');
                await resolved.slot.runtime.steerSubagent(msg.subagentId, msg.instruction);
                sendResponse({ ok: true, state: await stateFor(senderHostTab ?? resolved.target) });
                return true;
              }
              case 'stopSubagent': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (resolved) {
                  await resolved.slot.runtime.stopSubagent(msg.subagentId);
                }
                sendResponse({ ok: true, state: await stateFor(senderHostTab ?? resolved?.target) });
                return true;
              }
              case 'applySubagentWorktree': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无活动会话可合入 Worktree');
                const appliedFiles = await resolved.slot.runtime.applySubagentWorktree(
                  msg.subagentId,
                );
                sendResponse({
                  ok: true,
                  appliedFiles,
                  state: await stateFor(senderHostTab ?? resolved.target),
                });
                return true;
              }
              case 'discardSubagentWorktree': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无活动会话可清理 Worktree');
                await resolved.slot.runtime.discardSubagentWorktree(msg.subagentId);
                sendResponse({ ok: true, state: await stateFor(senderHostTab ?? resolved.target) });
                return true;
              }
              case 'stopDockTask': {
                const stopped = await dockDispatcher.stopDockTaskFromUi(msg.taskId);
                env.recentSessionsDirty = true;
                refreshToolbarBadge();
                const state = await stateFor();
                await broadcastDashboardState();
                sendResponse({ ok: true, stopped, state });
                return true;
              }
              case 'takeOverDockTask': {
                const focusedTabId = await dockDispatcher.takeOverDockTaskFromUi(msg.taskId);
                if (typeof focusedTabId === 'number' && focusedTabId > 0) {
                  recordClientFocus(sender, focusedTabId);
                }
                env.recentSessionsDirty = true;
                const state = await stateFor();
                await broadcastDashboardState();
                sendResponse({ ok: true, tabId: focusedTabId, state });
                return true;
              }
              case 'resumeDockTask': {
                const resumed = await dockDispatcher.resumeDockTaskFromUi(msg.taskId);
                env.recentSessionsDirty = true;
                refreshToolbarBadge();
                const state = await stateFor();
                await broadcastDashboardState();
                sendResponse({ ok: true, resumed, state });
                return true;
              }
              case 'stopBackgroundJob': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (resolved) {
                  await resolved.slot.runtime.stopBackgroundJob(msg.jobId);
                }
                sendResponse({ ok: true, state: await stateFor(senderHostTab ?? resolved?.target) });
                return true;
              }
              case 'requestCompaction': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                const handoff = resolved ? resolved.slot.runtime.buildCompactionHandoff() : '';
                sendResponse({ ok: true, handoff });
                return true;
              }
              case 'restoreLatestCheckpoint': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                const cp = resolved?.slot.runtime.getCheckpoint();
                if (!cp) throw new Error('当前无活动会话可回滚');
                const cps = await hostClient.listCheckpoints(cp.sessionId);
                const latest = cps[cps.length - 1];
                if (!latest) throw new Error('当前会话暂无可回滚的文件快照');
                if (!latest.workspaceId || typeof latest.requiresConfirmation !== 'boolean') {
                  throw new Error('当前 Host 缺少快照归属或写后校验信息，请更新 Host 后再撤销');
                }
                if (msg.confirmedCheckpointId && msg.confirmedCheckpointId !== latest.checkpointId) {
                  throw new Error('快照已更新，请重新核对要撤销的文件');
                }
                if (latest.requiresConfirmation && !msg.confirmedCheckpointId) {
                  sendResponse({
                    ok: true,
                    confirmation: {
                      checkpointId: latest.checkpointId,
                      files: latest.files.map((file) => file.relPath),
                    },
                  });
                  return true;
                }
                const res = await hostClient.restoreCheckpoint({
                  sessionId: cp.sessionId,
                  workspaceId: latest.workspaceId,
                  checkpointId: latest.checkpointId,
                  ...(msg.confirmedCheckpointId ? { confirmLegacy: true } : {}),
                });
                sendResponse({
                  ok: true,
                  restoredFiles: res.restoredFiles,
                  state: await stateFor(senderHostTab ?? resolved?.target),
                });
                return true;
              }
              case 'checkConnection': {
                // Initial setup checks and polling must never tear down a running host.
                if (msg.reconnect === true) {
                  if (sessionManager.getAllSlots().some((s) => sessionManager.isTabRunning(s.tabId))) {
                    throw new Error('仍有任务运行中，请在空闲时重连 Host');
                  }
                  hostClient.disconnect?.();
                  await new Promise<void>((r) => setTimeout(r, 120));
                }
                await refreshHostConnection();
                sendResponse({ ok: true, state: await stateFor() });
                return true;
              }
              case 'pickHostDir': {
                if (!hostClient.pickHostDir) {
                  throw new Error('当前环境不支持选择本地助手目录');
                }
                let picked;
                try {
                  picked = await hostClient.pickHostDir();
                } catch (err) {
                  const raw = err instanceof Error ? err.message : String(err);
                  if (/Unknown RPC method/i.test(raw)) {
                    throw new Error(
                      '当前连接的本地助手版本较旧，不支持在线浏览目录；请先同步新版 gcb-host.exe 后重试',
                    );
                  }
                  throw err;
                }
                sendResponse({
                  ok: true,
                  directory: picked.directory,
                  hasHostExe: picked.hasHostExe,
                  hostExePath: picked.hostExePath,
                  state: await stateFor(),
                });
                return true;
              }
              case 'setHostDir': {
                if (!hostClient.setHostDir) {
                  throw new Error('当前环境不支持修改本地助手目录');
                }
                let report;
                try {
                  report = await hostClient.setHostDir({
                    hostDir: msg.hostDir ?? null,
                    extensionId:
                      msg.extensionId ??
                      (typeof chrome !== 'undefined' ? chrome.runtime?.id : undefined),
                  });
                } catch (err) {
                  const raw = err instanceof Error ? err.message : String(err);
                  if (/Unknown RPC method/i.test(raw)) {
                    throw new Error(
                      '当前连接的本地助手版本较旧，不支持在线切换目录；请先更新安装目录中的 gcb-host.exe 后重试',
                    );
                  }
                  throw err;
                }
                // Force-close the current Native Messaging Host process so Chrome immediately
                // spawns the executable at the newly configured path on reconnect.
                hostClient.disconnect?.();
                await new Promise<void>((r) => setTimeout(r, 120));
                await refreshHostConnection();
                sendResponse({
                  ok: true,
                  report,
                  state: await stateFor(),
                });
                return true;
              }
              case 'reloadSelectorOverrides': {
                await env.reloadSelectorOverrides?.();
                sendResponse({ ok: true, state: await stateFor() });
                return true;
              }
              case 'openUsagePage': {
                await usageService.openUsagePage();
                sendResponse({ ok: true, state: await stateFor() });
                return true;
              }
              case 'pickWorkspace': {
                const ws = await hostClient.pickWorkspace(true, {
                  allowSubdirectoryDispatch: msg.allowSubdirectoryDispatch,
                });
                pendingDraftWorkspaceIds.delete(ws.workspaceId);
                env.workspaces = await hostClient.listWorkspaces();
                await syncProjectsWithWorkspaces();
                const matchedProj = findProjectForWorkspaceOrId(env.projects, {
                  workspaceId: ws.workspaceId,
                });
                await savePreferences({
                  selectedWorkspaceId: ws.workspaceId,
                  selectedProjectId: matchedProj?.projectId ?? null,
                });
                const target = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                if (target && !sessionManager.isTabRunning(target.tabId)) {
                  const s = sessionManager.getOrCreateSlot(target.tabId, target.platform);
                  s.selectedWorkspaceId = ws.workspaceId;
                  s.selectedProjectId = matchedProj?.projectId ?? null;
                }
                env.hostConnected = true;
                env.hostError = null;
                const state = await stateFor(target ?? undefined);
                await broadcastDashboardState();
                sendResponse({
                  ok: true,
                  workspaceId: ws.workspaceId,
                  projectId: matchedProj?.projectId ?? null,
                  state,
                });
                return true;
              }
              case 'pickFolderOnly': {
                const beforeIds = new Set(env.workspaces.map((w) => w.workspaceId));
                const ws = await hostClient.pickWorkspace(true);
                const alreadyAuthorized = beforeIds.has(ws.workspaceId);
                if (!alreadyAuthorized) {
                  pendingDraftWorkspaceIds.add(ws.workspaceId);
                }
                env.workspaces = await hostClient.listWorkspaces();
                env.hostConnected = true;
                env.hostError = null;
                sendResponse({
                  ok: true,
                  workspace: ws,
                  alreadyAuthorized,
                  state: await stateFor(),
                });
                return true;
              }
              case 'cancelUncommittedFolders': {
                const ids = Array.isArray(msg.workspaceIds) ? msg.workspaceIds : [];
                let revokedAny = false;
                for (const rawId of ids) {
                  const id = typeof rawId === 'string' ? rawId.trim() : '';
                  if (!id || !pendingDraftWorkspaceIds.has(id)) continue;
                  pendingDraftWorkspaceIds.delete(id);
                  const usedByProject = env.projects.some((p) => p.folderWorkspaceIds.includes(id));
                  if (!usedByProject) {
                    await hostClient.revokeWorkspace(id).catch(() => undefined);
                    revokedAny = true;
                  }
                }
                if (revokedAny) {
                  env.workspaces = await hostClient.listWorkspaces().catch(() => env.workspaces);
                  await syncProjectsWithWorkspaces();
                  await broadcastDashboardState();
                }
                sendResponse({ ok: true, state: await stateFor() });
                return true;
              }
              case 'createProject': {
                const cleanedName = sanitizeProjectName(msg.name);
                if (!cleanedName) {
                  throw new Error('项目名称不能为空');
                }
                env.workspaces = await hostClient.listWorkspaces().catch(() => env.workspaces);
                const validWsSet = new Set(env.workspaces.map((w) => w.workspaceId));
                const uniqueIds: string[] = [];
                const seen = new Set<string>();
                for (const rawId of msg.folderWorkspaceIds ?? []) {
                  const id = typeof rawId === 'string' ? rawId.trim() : '';
                  if (!id || seen.has(id) || !validWsSet.has(id)) continue;
                  seen.add(id);
                  uniqueIds.push(id);
                }
                if (uniqueIds.length === 0) {
                  throw new Error('请至少添加一个本地源文件夹');
                }
                const primaryId =
                  msg.primaryWorkspaceId && uniqueIds.includes(msg.primaryWorkspaceId)
                    ? msg.primaryWorkspaceId
                    : uniqueIds[0]!;
                const orderedIds = [primaryId, ...uniqueIds.filter((id) => id !== primaryId)];
                for (const id of orderedIds) {
                  pendingDraftWorkspaceIds.delete(id);
                }
                await pullProjectsFromHost();
                const now = Date.now();
                const section = sanitizeSectionName(msg.section);
                const created: LocalProjectRecord = {
                  projectId: createCustomProjectId(),
                  name: cleanedName,
                  primaryWorkspaceId: primaryId,
                  folderWorkspaceIds: orderedIds,
                  ...(section ? { section } : {}),
                  createdAtMs: now,
                  updatedAtMs: now,
                };
                // Append at end so existing env.projects never jump around
                env.projects = [...env.projects, created];
                await syncProjectsWithWorkspaces();
                env.projects = await saveStoredProjects(env.projects);

                const folders = resolveProjectFolders(created, env.workspaces);
                await sessionManager.syncProjectMetadataAcrossCheckpoints({
                  projectId: created.projectId,
                  projectName: created.name,
                  projectFolders: folders,
                });

                const target = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                if (!target || !sessionManager.hasBoundCheckpoint(target.tabId)) {
                  await savePreferences({
                    selectedWorkspaceId: primaryId,
                    selectedProjectId: created.projectId,
                  });
                  if (target) {
                    const s = sessionManager.getOrCreateSlot(target.tabId, target.platform);
                    s.selectedWorkspaceId = primaryId;
                    s.selectedProjectId = created.projectId;
                  }
                }
                env.recentSessionsDirty = true;
                const state = await stateFor(target ?? undefined);
                await broadcastDashboardState();
                sendResponse({ ok: true, project: created, state });
                return true;
              }
              case 'updateProject': {
                await pullProjectsFromHost();
                const idx = env.projects.findIndex((p) => p.projectId === msg.projectId);
                if (idx < 0) {
                  throw new Error('未找到要编辑的项目');
                }
                const existing = env.projects[idx]!;
                const cleanedName = sanitizeProjectName(msg.name);
                if (!cleanedName) {
                  throw new Error('项目名称不能为空');
                }
                env.workspaces = await hostClient.listWorkspaces().catch(() => env.workspaces);
                const validWsSet = new Set(env.workspaces.map((w) => w.workspaceId));
                const uniqueIds: string[] = [];
                const seen = new Set<string>();
                for (const rawId of msg.folderWorkspaceIds ?? []) {
                  const id = typeof rawId === 'string' ? rawId.trim() : '';
                  if (!id || seen.has(id) || !validWsSet.has(id)) continue;
                  seen.add(id);
                  uniqueIds.push(id);
                }
                if (uniqueIds.length === 0) {
                  throw new Error('项目至少需要保留 1 个源文件夹；若要删除请点击「移除本地项目」');
                }
                const primaryId = uniqueIds.includes(msg.primaryWorkspaceId)
                  ? msg.primaryWorkspaceId
                  : uniqueIds[0]!;
                const orderedIds = [primaryId, ...uniqueIds.filter((id) => id !== primaryId)];

                const removedIds = existing.folderWorkspaceIds.filter(
                  (id: string) => !orderedIds.includes(id),
                );
                const otherProjects = env.projects.filter((p) => p.projectId !== existing.projectId);
                const orphanRemovedIds = removedIds.filter(
                  (id: string) => !otherProjects.some((p) => p.folderWorkspaceIds.includes(id)),
                );
                if (orphanRemovedIds.length > 0) {
                  sessionManager.assertNoRunningTasksForWorkspaces(
                    orphanRemovedIds,
                    '被移除的源文件夹中有任务正在运行，请先停止后再保存',
                  );
                }

                for (const id of orderedIds) {
                  pendingDraftWorkspaceIds.delete(id);
                }

                const nextSection =
                  msg.section === undefined
                    ? existing.section
                    : sanitizeSectionName(msg.section ?? undefined);
                const updatedProj: LocalProjectRecord = {
                  projectId: existing.projectId,
                  name: cleanedName,
                  primaryWorkspaceId: primaryId,
                  folderWorkspaceIds: orderedIds,
                  ...(nextSection ? { section: nextSection } : {}),
                  createdAtMs: existing.createdAtMs,
                  updatedAtMs: Date.now(),
                };
                const nextProjects = [...env.projects];
                nextProjects[idx] = updatedProj;
                env.projects = nextProjects;

                for (const remId of orphanRemovedIds) {
                  pendingDraftWorkspaceIds.delete(remId);
                  await hostClient.revokeWorkspace(remId).catch(() => undefined);
                }
                if (orphanRemovedIds.length > 0) {
                  env.workspaces = await hostClient.listWorkspaces().catch(() => env.workspaces);
                  const fallbackWs = orderedIds[0] ?? env.workspaces[0]?.workspaceId ?? null;
                  const prefs = await loadPreferences();
                  if (prefs.selectedWorkspaceId && orphanRemovedIds.includes(prefs.selectedWorkspaceId)) {
                    await savePreferences({ selectedWorkspaceId: fallbackWs });
                  }
                  for (const remId of orphanRemovedIds) {
                    sessionManager.clearRevokedWorkspace(remId, fallbackWs);
                  }
                }

                await syncProjectsWithWorkspaces();
                env.projects = await saveStoredProjects(env.projects);

                const folders = resolveProjectFolders(updatedProj, env.workspaces);
                await sessionManager.syncProjectMetadataAcrossCheckpoints({
                  projectId: updatedProj.projectId,
                  projectName: updatedProj.name,
                  projectFolders: folders,
                  previousFolderWorkspaceIds: existing.folderWorkspaceIds,
                });

                env.recentSessionsDirty = true;
                const state = await stateFor();
                await broadcastDashboardState();
                sendResponse({ ok: true, project: updatedProj, state });
                return true;
              }
              case 'selectProject': {
                const proj = env.projects.find((p) => p.projectId === msg.projectId);
                if (!proj) {
                  throw new Error('未找到目标项目');
                }
                await savePreferences({
                  selectedProjectId: proj.projectId,
                  selectedWorkspaceId: proj.primaryWorkspaceId,
                });
                const target = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                const targetHasBoundConv = Boolean(
                  target && sessionManager.hasBoundCheckpoint(target.tabId),
                );
                if (target && !targetHasBoundConv) {
                  const s = sessionManager.getOrCreateSlot(target.tabId, target.platform);
                  s.selectedProjectId = proj.projectId;
                  s.selectedWorkspaceId = proj.primaryWorkspaceId;
                }
                const mcpWsId =
                  target && targetHasBoundConv
                    ? (sessionManager.getSlot(target.tabId)?.runtime.getCheckpoint()?.binding
                        .workspaceId ??
                      sessionManager.getEffectiveWorkspaceId(target.tabId, proj.primaryWorkspaceId))
                    : proj.primaryWorkspaceId;
                try {
                  env.mcpHub = await hostClient.listMcpServers(mcpWsId);
                  mcpCatalog.updateSnapshot(env.mcpHub);
                } catch {
                  // ignore
                }
                const state = await stateFor(target ?? undefined);
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                return true;
              }
              case 'selectWorkspace': {
                const matchedProj = findProjectForWorkspaceOrId(env.projects, {
                  workspaceId: msg.workspaceId,
                });
                await savePreferences({
                  selectedWorkspaceId: msg.workspaceId,
                  ...(matchedProj ? { selectedProjectId: matchedProj.projectId } : {}),
                });
                const target = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                const targetHasBoundConv = Boolean(
                  target && sessionManager.hasBoundCheckpoint(target.tabId),
                );
                if (target && !targetHasBoundConv) {
                  const s = sessionManager.getOrCreateSlot(target.tabId, target.platform);
                  s.selectedWorkspaceId = msg.workspaceId;
                  if (matchedProj) s.selectedProjectId = matchedProj.projectId;
                }
                const mcpWsId =
                  target && targetHasBoundConv
                    ? (sessionManager.getSlot(target.tabId)?.runtime.getCheckpoint()?.binding
                        .workspaceId ??
                      sessionManager.getEffectiveWorkspaceId(target.tabId, msg.workspaceId))
                    : msg.workspaceId;
                try {
                  env.mcpHub = await hostClient.listMcpServers(mcpWsId);
                  mcpCatalog.updateSnapshot(env.mcpHub);
                } catch {
                  // ignore
                }
                const state = await stateFor(target ?? undefined);
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                return true;
              }
              case 'updateWorkspaceOptions': {
                await hostClient.updateWorkspaceOptions({
                  workspaceId: msg.workspaceId,
                  allowSubdirectoryDispatch: msg.allowSubdirectoryDispatch,
                });
                env.workspaces = await hostClient.listWorkspaces();
                const state = await stateFor();
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                return true;
              }
              case 'installDockAgent': {
                const res = await hostClient.installDockAgent({
                  target: msg.target,
                  dryRun: msg.dryRun,
                  chromeUserDataDir: msg.chromeUserDataDir,
                  chromeProfileDirectory: msg.chromeProfileDirectory,
                });
                env.dockAgentStatus = res.dockStatus;
                const state = await stateFor();
                await broadcastDashboardState();
                sendResponse({ ok: true, report: res.report, dockStatus: res.dockStatus, state });
                return true;
              }
              case 'revokeWorkspace': {
                pendingDraftWorkspaceIds.delete(msg.workspaceId);
                await hostClient.revokeWorkspace(msg.workspaceId);
                env.workspaces = await hostClient.listWorkspaces();
                await syncProjectsWithWorkspaces();
                const replacement = env.workspaces[0]?.workspaceId ?? null;
                const replacementProj = env.projects[0]?.projectId ?? null;
                const prefs = await loadPreferences();
                if (prefs.selectedWorkspaceId === msg.workspaceId) {
                  await savePreferences({
                    selectedWorkspaceId: replacement,
                    selectedProjectId: replacementProj,
                  });
                }
                sessionManager.clearRevokedWorkspace(msg.workspaceId, replacement);
                try {
                  env.mcpHub = await hostClient.listMcpServers(replacement);
                  mcpCatalog.updateSnapshot(env.mcpHub);
                } catch {
                  // ignore
                }
                const state = await stateFor();
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                return true;
              }
              case 'deleteProject': {
                await pullProjectsFromHost();
                const prevWorkspaces = [...env.workspaces];
                const prevProjects = [...env.projects];
                const rawProjId = msg.projectId?.trim() || null;
                const rawWsId = msg.workspaceId?.trim() || null;
                const targetProj = rawProjId
                  ? prevProjects.find((p) => p.projectId === rawProjId)
                  : rawWsId
                    ? prevProjects.find(
                        (p) =>
                          p.primaryWorkspaceId === rawWsId ||
                          p.folderWorkspaceIds.includes(rawWsId),
                      )
                    : undefined;
                const otherProjects = targetProj
                  ? prevProjects.filter((p) => p.projectId !== targetProj.projectId)
                  : prevProjects;
                const candidateWsIds = targetProj
                  ? targetProj.folderWorkspaceIds
                  : rawWsId
                    ? [rawWsId]
                    : [];
                const wsIdsToRevoke = candidateWsIds.filter(
                  (id: string) =>
                    prevWorkspaces.some((w) => w.workspaceId === id) &&
                    !otherProjects.some((p) => p.folderWorkspaceIds.includes(id)),
                );
                const removeLocalSessions = msg.removeLocalSessions !== false;

                sessionManager.assertNoRunningTasksForProject({
                  projectKey: msg.projectKey,
                  projectId: targetProj?.projectId ?? rawProjId,
                  workspaceId: wsIdsToRevoke[0] ?? null,
                  folderWorkspaceIds: wsIdsToRevoke,
                  workspaces: prevWorkspaces,
                  projects: prevProjects,
                  includeLocalSessions: removeLocalSessions,
                });

                let revokedWorkspace = false;
                for (const wid of wsIdsToRevoke) {
                  pendingDraftWorkspaceIds.delete(wid);
                  try {
                    await hostClient.revokeWorkspace(wid);
                    revokedWorkspace = true;
                  } catch (err) {
                    const refreshed = await hostClient.listWorkspaces().catch(() => null);
                    if (refreshed && !refreshed.some((w) => w.workspaceId === wid)) {
                      env.workspaces = refreshed;
                      revokedWorkspace = true;
                    } else {
                      throw err;
                    }
                  }
                }

                if (targetProj) {
                  env.projects = env.projects.filter((p) => p.projectId !== targetProj.projectId);
                  env.projects = await saveStoredProjects(env.projects);
                }

                if (wsIdsToRevoke.length > 0 || targetProj) {
                  if (wsIdsToRevoke.length > 0) {
                    env.workspaces = await hostClient.listWorkspaces();
                  }
                  await syncProjectsWithWorkspaces();
                  const replacement = env.workspaces[0]?.workspaceId ?? null;
                  const replacementProj = env.projects[0]?.projectId ?? null;
                  const prefs = await loadPreferences();
                  const patch: Partial<{
                    selectedWorkspaceId: string | null;
                    selectedProjectId: string | null;
                  }> = {};
                  if (
                    prefs.selectedWorkspaceId &&
                    wsIdsToRevoke.includes(prefs.selectedWorkspaceId)
                  ) {
                    patch.selectedWorkspaceId = replacement;
                  }
                  if (targetProj && prefs.selectedProjectId === targetProj.projectId) {
                    patch.selectedProjectId = replacementProj;
                    if (patch.selectedWorkspaceId === undefined) {
                      patch.selectedWorkspaceId = env.projects[0]?.primaryWorkspaceId ?? replacement;
                    }
                  }
                  if (Object.keys(patch).length > 0) {
                    await savePreferences(patch);
                  }
                  for (const wid of wsIdsToRevoke) {
                    sessionManager.clearRevokedWorkspace(wid, replacement);
                  }
                  if (targetProj) {
                    clearDeletedProjectOnSlots(targetProj.projectId, replacementProj);
                  }
                  try {
                    env.mcpHub = await hostClient.listMcpServers(replacement);
                    mcpCatalog.updateSnapshot(env.mcpHub);
                  } catch {
                    // ignore
                  }
                }

                const deleted = await sessionManager.deleteProject({
                  projectKey: msg.projectKey,
                  projectId: targetProj?.projectId ?? rawProjId,
                  workspaceId: targetProj?.primaryWorkspaceId ?? rawWsId,
                  folderWorkspaceIds: candidateWsIds,
                  workspaces: prevWorkspaces,
                  projects: prevProjects,
                  removeLocalSessions,
                });

                env.recentSessionsDirty = true;
                refreshToolbarBadge();
                const state = await stateFor();
                await broadcastDashboardState();
                sendResponse({
                  ok: true,
                  revokedWorkspace,
                  deletedSessionKeys: deleted.deletedSessionKeys,
                  deletedCheckpointCount: deleted.deletedCheckpointCount,
                  state,
                });
                return true;
              }
              case 'refreshMcpHub': {
                const prefs = await loadPreferences();
                const target = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                const wsId = sessionManager.getEffectiveWorkspaceId(
                  target?.tabId ?? null,
                  prefs.selectedWorkspaceId ?? env.workspaces[0]?.workspaceId ?? null,
                );
                env.mcpHub = await hostClient.refreshMcpTools(wsId);
                mcpCatalog.updateSnapshot(env.mcpHub);
                const state = await stateFor(target ?? undefined);
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                return true;
              }
              case 'scanMcpImports': {
                env.mcpImportCandidates = await hostClient.listMcpImportCandidates();
                const state = await stateFor();
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                return true;
              }
              case 'importMcpJson': {
                const prefs = await loadPreferences();
                const target = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                const wsId = sessionManager.getEffectiveWorkspaceId(
                  target?.tabId ?? null,
                  prefs.selectedWorkspaceId ?? env.workspaces[0]?.workspaceId ?? null,
                );
                env.mcpHub = await hostClient.importMcpJson(msg.jsonText, wsId);
                mcpCatalog.updateSnapshot(env.mcpHub);
                const state = await stateFor(target ?? undefined);
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                return true;
              }
              case 'toggleMcpServer': {
                const prefs = await loadPreferences();
                const target = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                const wsId = sessionManager.getEffectiveWorkspaceId(
                  target?.tabId ?? null,
                  prefs.selectedWorkspaceId ?? env.workspaces[0]?.workspaceId ?? null,
                );
                env.mcpHub = await hostClient.toggleMcpServer(msg.serverId, msg.enabled, wsId);
                mcpCatalog.updateSnapshot(env.mcpHub);
                const state = await stateFor(target ?? undefined);
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                return true;
              }
              case 'removeMcpServer': {
                const prefs = await loadPreferences();
                const target = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                const wsId = sessionManager.getEffectiveWorkspaceId(
                  target?.tabId ?? null,
                  prefs.selectedWorkspaceId ?? env.workspaces[0]?.workspaceId ?? null,
                );
                env.mcpHub = await hostClient.removeMcpServer(msg.serverId, wsId);
                mcpCatalog.updateSnapshot(env.mcpHub);
                const state = await stateFor(target ?? undefined);
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                return true;
              }
              case 'updateMcpToolPolicy': {
                const prefs = await loadPreferences();
                const target = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                const wsId = sessionManager.getEffectiveWorkspaceId(
                  target?.tabId ?? null,
                  prefs.selectedWorkspaceId ?? env.workspaces[0]?.workspaceId ?? null,
                );
                env.mcpHub = await hostClient.updateMcpToolPolicy({
                  serverId: msg.serverId,
                  toolName: msg.toolName,
                  enabled: msg.enabled,
                  readOnlyOverride: msg.readOnlyOverride,
                  workspaceId: wsId,
                });
                mcpCatalog.updateSnapshot(env.mcpHub);
                const state = await stateFor(target ?? undefined);
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                return true;
              }
              case 'setProjectMcpTrust': {
                env.mcpHub = await hostClient.setProjectMcpTrust(msg.workspaceId, msg.trusted);
                mcpCatalog.updateSnapshot(env.mcpHub);
                const state = await stateFor();
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                return true;
              }
              case 'updatePreferences': {
                const updated = await savePreferences(msg.patch);
                if (msg.patch.workbenchModeScope === 'shared' && isEmbedded && senderHostTab) {
                  const activeMode = await readTabWorkbenchMode(senderHostTab.tabId);
                  if (
                    (activeMode === 'full' || activeMode === 'split') &&
                    typeof chrome !== 'undefined' &&
                    chrome.storage?.local
                  ) {
                    const layoutStore = (await chrome.storage.local
                      .get(INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY)
                      .catch(() => ({}))) as Record<string, unknown> | undefined;
                    const existing = layoutStore?.[INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY] as
                      | Record<string, unknown>
                      | undefined;
                    await chrome.storage.local
                      .set({
                        [INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY]: {
                          ...(existing && typeof existing === 'object' ? existing : {}),
                          mode: activeMode,
                          lastOpenMode: activeMode,
                        },
                      })
                      .catch(() => undefined);
                  }
                }
                workerPool.setMaxConcurrency(
                  Math.max(
                    updated.maxConcurrentWorkers ?? DEFAULT_WORKER_CONCURRENCY,
                    updated.dockEnabled !== false ? (updated.dockMaxConcurrentSlots ?? 3) : 1,
                  ),
                );
                if (msg.patch.dockEnabled === true && !env.hostConnected) {
                  void refreshHostConnection();
                }
                if (msg.patch.browserControlEnabled !== undefined && env.hostConnected) {
                  void hostClient
                    .hello({ browserControlEnabled: updated.browserControlEnabled === true })
                    .catch(() => undefined);
                }
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                await sessionManager.updatePreferencesForSlot(resolved?.slot.tabId ?? null, {
                  ...(msg.patch.mode !== undefined ? { mode: updated.mode } : {}),
                  ...(msg.patch.approvalPolicy !== undefined
                    ? { approvalPolicy: updated.approvalPolicy }
                    : {}),
                  ...(msg.patch.autoSend !== undefined ? { autoSend: updated.autoSend } : {}),
                  ...(msg.patch.aiTimeoutMs !== undefined
                    ? { aiTimeoutMs: updated.aiTimeoutMs }
                    : {}),
                  ...(msg.patch.aiTimeoutMaxRetries !== undefined
                    ? { aiTimeoutMaxRetries: updated.aiTimeoutMaxRetries }
                    : {}),
                });
                if (
                  msg.patch.selectedWorkspaceId !== undefined &&
                  resolved &&
                  !sessionManager.hasBoundCheckpoint(resolved.slot.tabId)
                ) {
                  resolved.slot.selectedWorkspaceId = updated.selectedWorkspaceId;
                }
                const state = await stateFor(senderHostTab ?? resolved?.target);
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                return true;
              }
              case 'suggestWorkspaceFiles': {
                if (!hostClient.suggestWorkspaceFiles) {
                  sendResponse({ ok: true, items: [], isMultiFolder: false, totalIndexed: 0 });
                  return true;
                }
                const prefs = await loadPreferences();
                const target = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                const slot =
                  target ? sessionManager.getSlot(target.tabId) : null;
                const primaryWs = sessionManager.getEffectiveWorkspaceId(
                  target?.tabId ?? null,
                  prefs.selectedWorkspaceId ?? env.workspaces[0]?.workspaceId ?? null,
                );
                const resolvedProj = resolveAuthorizedProjectWorkspaceIds(
                  primaryWs,
                  slot?.runtime.getCheckpoint()?.projectId ??
                    slot?.selectedProjectId ??
                    prefs.selectedProjectId,
                  env.workspaces,
                  env.projects,
                );
                const requestedWs =
                  Array.isArray(msg.workspaceIds) && msg.workspaceIds.length > 0
                    ? msg.workspaceIds.filter((id) =>
                        env.workspaces.some((w) => w.workspaceId === id && w.allowSendToGemini),
                      )
                    : resolvedProj.workspaceIds;
                if (requestedWs.length === 0) {
                  sendResponse({ ok: true, items: [], isMultiFolder: false, totalIndexed: 0 });
                  return true;
                }
                const res = await hostClient.suggestWorkspaceFiles({
                  workspaceIds: requestedWs,
                  query: msg.query ?? '',
                  limit: msg.limit ?? 24,
                  includeDirs: msg.includeDirs !== false,
                });
                sendResponse({
                  ok: true,
                  items: res.items ?? [],
                  totalIndexed: res.totalIndexed ?? 0,
                  isMultiFolder: requestedWs.length > 1 || resolvedProj.isMultiFolder,
                });
                return true;
              }
              case 'readWorkspaceAttachment': {
                const ws = env.workspaces.find(
                  (w) => w.workspaceId === msg.workspaceId && w.allowSendToGemini,
                );
                if (!ws) {
                  throw new Error('目标工作区未授权或已撤销');
                }
                const streamed = await streamWorkspaceFileAsDataUrl(hostClient, {
                  workspaceId: ws.workspaceId,
                  relativePath: msg.relativePath,
                  maxTotalBytes: 8 * 1024 * 1024,
                });
                const baseName = msg.relativePath.split('/').pop() || 'file';
                const att: ComposerAttachment = {
                  id: `wb-ws-att-${Date.now()}`,
                  name: baseName,
                  mimeType: streamed.mimeType,
                  dataUrl: streamed.dataUrl,
                  sizeBytes: streamed.sizeBytes,
                  kind: classifyAttachmentKind(baseName, streamed.mimeType),
                  sourcePath: msg.relativePath,
                };
                att.uploadFileName = resolveSafeUploadFileInfo(att).uploadName;
                sendResponse({ ok: true, attachment: att });
                return true;
              }
    default:
      return false;
  }
  return true;
}
