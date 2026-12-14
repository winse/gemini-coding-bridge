import { NativeSidebarActionKind } from '../../src/adapter/common/sidebar-conversations';
import { FileLockDecisionAction, ResolveFileLockResult } from '../../src/agent/file-lock';
import { WorkspaceSummary } from '../../src/native/client';
import {
  BridgeDashboardState,
  ComposerImageAttachment,
  InPageWorkbenchMode,
  ModelPickerChangedMessage,
  ModelPickerSnapshot,
  SIDEPANEL_PORT_NAME,
  SidePanelActionMessage,
} from '../../src/runtime-messages';
import {
  PersistedModelSelection,
  WebModelPlatform,
} from '../../src/storage/preferences';
import { LocalProjectRecord } from '../../src/storage/projects';
import { mountWorkbenchComposerImages } from '../../src/workbench/composer-images';
import { createComposerImagePrewarmer } from '../../src/workbench/image-prewarm';
import { mountWorkbenchMessageEditor } from '../../src/workbench/message-editor-ui';
import { mountWorkbenchModelPicker } from '../../src/workbench/model-picker-ui';
import {
  loadWorkbenchUiStateAsync,
  loadWorkbenchUiStateSync,
  patchWorkbenchUiState,
} from '../../src/workbench/workbench-state';
import { DockUiController, enhanceWorkbenchWithDockUi } from '../../src/workbench/dock-workbench-ui';
import { enhanceWorkbenchTimelineAndTooltips } from '../../src/workbench/model-switch-and-tooltip-ui';
import { enhanceUiResponsiveness } from '../../src/workbench/responsiveness';
import {
  createBidirectionalNewChatSync,
  navigateModelTabToNewChat,
} from '../../src/workbench/session-sync';
import { isCheckpointMatchingTabConversation } from '../../src/workbench/timeline';
import { mountWorkbenchApp, WorkbenchController } from './ui';

async function sendAction<T = { ok: boolean; state?: BridgeDashboardState; error?: string }>(
  msg: SidePanelActionMessage,
): Promise<T> {
  const resp = (await chrome.runtime.sendMessage(msg)) as T & { ok: boolean; error?: string };
  if (!resp?.ok) {
    throw new Error(resp?.error ?? '操作执行失败');
  }
  return resp;
}

function bootstrapWorkbench(): void {
  const root = document.getElementById('workbench-app');
  if (!root) return;

  const searchParams = new URLSearchParams(window.location.search);
  const embedded = searchParams.get('embedded') === '1';
  const rawTabParam = searchParams.get('tabId');
  let focusedModelTabId: number | null =
    !embedded && rawTabParam !== null && /^\d+$/.test(rawTabParam) ? Number(rawTabParam) : null;
  let activePort: chrome.runtime.Port | null = null;

  const sendScopedAction = <T = { ok: boolean; state?: BridgeDashboardState; error?: string }>(
    msg: SidePanelActionMessage,
  ): Promise<T> => {
    const payload: SidePanelActionMessage =
      !embedded && focusedModelTabId !== null && msg.targetTabId === undefined
        ? { ...msg, targetTabId: focusedModelTabId }
        : msg;
    return sendAction<T>(payload);
  };

  const setFocusedModelTab = (tabId: number | null) => {
    if (embedded) return;
    if (tabId === focusedModelTabId) return;
    focusedModelTabId = tabId;
    if (activePort) {
      try {
        activePort.postMessage({ channel: 'gcb:focus-tab', tabId });
      } catch {
        // ignore
      }
    }
  };

  const isLatestTaskActiveRun = (): boolean => {
    const st = sessionSync.getLatestState()?.checkpoint?.state;
    return Boolean(
      st &&
        [
          'BINDING',
          'WAIT_AI',
          'PARSE',
          'APPROVAL',
          'EXECUTE',
          'WAIT_SUBAGENTS',
          'WAIT_JOBS',
          'CHECKPOINT',
          'SEND_RESULT',
        ].includes(st),
    );
  };

  const isLatestExternalConversation = (): boolean =>
    Boolean(sessionSync.getLatestState()?.activeTabGemini?.isExternalConversation);

  const workbenchController: WorkbenchController & DockUiController = {
      async openSetupPage() {
        await sendScopedAction({ channel: 'gcb:ui-action', action: 'openSetupPage' });
      },
      async openActivityPage() {
        await sendScopedAction({ channel: 'gcb:ui-action', action: 'openActivityPage' });
      },
      async focusGeminiTab(tabId?: number, platform?: WebModelPlatform) {
        const r = await sendScopedAction({
          channel: 'gcb:ui-action',
          action: 'focusGeminiTab',
          tabId,
          platform,
        });
        if (r.state) applyState(r.state);
      },
      async setInPageWorkbenchMode(mode: InPageWorkbenchMode | 'toggle' | 'open') {
        const r = await sendScopedAction({
          channel: 'gcb:ui-action',
          action: 'setInPageWorkbenchMode',
          mode,
        });
        if (r.state) applyState(r.state);
      },
      async bindCurrentTab() {
        const r = await sendScopedAction({ channel: 'gcb:ui-action', action: 'bindCurrentTab' });
        if (r.state) applyState(r.state);
      },
    async failoverPlatform(targetPlatform: WebModelPlatform) {
      const r = await sendScopedAction<{
        ok: boolean;
        tabId?: number;
        state?: BridgeDashboardState;
      }>({
        channel: 'gcb:ui-action',
        action: 'failoverPlatform',
        targetPlatform,
      });
      if (!embedded && typeof r.tabId === 'number') setFocusedModelTab(r.tabId);
      if (r.state) applyState(r.state);
    },
    async updateOutputFilter(patch: { enableBuiltinCompactor?: boolean; enableRtk?: boolean }) {
      const r = await sendScopedAction({
        channel: 'gcb:ui-action',
        action: 'updateOutputFilter',
        patch,
      });
      if (r.state) applyState(r.state);
    },
    async sendProtocolReminder() {
      const r = await sendScopedAction({ channel: 'gcb:ui-action', action: 'sendProtocolReminder' });
      if (r.state) applyState(r.state);
    },
    async refreshMcpHub() {
      const r = await sendScopedAction({ channel: 'gcb:ui-action', action: 'refreshMcpHub' });
      if (r.state) applyState(r.state);
    },
    async scanMcpImports() {
      const r = await sendScopedAction({ channel: 'gcb:ui-action', action: 'scanMcpImports' });
      if (r.state) applyState(r.state);
    },
    async importMcpJson(jsonText) {
      const r = await sendScopedAction({ channel: 'gcb:ui-action', action: 'importMcpJson', jsonText });
      if (r.state) applyState(r.state);
    },
    async toggleMcpServer(serverId, enabled) {
      const r = await sendScopedAction({ channel: 'gcb:ui-action', action: 'toggleMcpServer', serverId, enabled });
      if (r.state) applyState(r.state);
    },
    async removeMcpServer(serverId) {
      const r = await sendScopedAction({ channel: 'gcb:ui-action', action: 'removeMcpServer', serverId });
      if (r.state) applyState(r.state);
    },
    async updateMcpToolPolicy(params) {
      const r = await sendScopedAction({ channel: 'gcb:ui-action', action: 'updateMcpToolPolicy', ...params });
      if (r.state) applyState(r.state);
    },
    async setProjectMcpTrust(workspaceId, trusted) {
      const r = await sendScopedAction({ channel: 'gcb:ui-action', action: 'setProjectMcpTrust', workspaceId, trusted });
      if (r.state) applyState(r.state);
    },
    async pickWorkspace() {
      const wasRunning = isLatestTaskActiveRun();
      const r = await sendScopedAction<{
        ok: boolean;
        workspaceId?: string;
        state?: BridgeDashboardState;
      }>({ channel: 'gcb:ui-action', action: 'pickWorkspace' });
      if (r.state) applyState(r.state);
      composerImages.clear();
      await sessionSync.resetBothSides(
        wasRunning
          ? { openInNewTab: true, ...(r.workspaceId ? { workspaceId: r.workspaceId } : {}) }
          : r.workspaceId
            ? { workspaceId: r.workspaceId }
            : undefined,
      );
    },
    async selectWorkspace(workspaceId) {
      const r = await sendScopedAction({
        channel: 'gcb:ui-action',
        action: 'selectWorkspace',
        workspaceId,
      });
      if (r.state) applyState(r.state);
    },
    async selectProject(projectId) {
      const r = await sendScopedAction({
        channel: 'gcb:ui-action',
        action: 'selectProject',
        projectId,
      });
      if (r.state) applyState(r.state);
    },
    async pickFolderOnly() {
      const r = await sendScopedAction<{
        ok: boolean;
        workspace: WorkspaceSummary;
        alreadyAuthorized: boolean;
        state?: BridgeDashboardState;
      }>({ channel: 'gcb:ui-action', action: 'pickFolderOnly' });
      if (r.state) applyState(r.state);
      return { workspace: r.workspace, alreadyAuthorized: Boolean(r.alreadyAuthorized) };
    },
    async cancelUncommittedFolders(workspaceIds) {
      if (workspaceIds.length === 0) return;
      const r = await sendScopedAction({
        channel: 'gcb:ui-action',
        action: 'cancelUncommittedFolders',
        workspaceIds,
      });
      if (r.state) applyState(r.state);
    },
    async createProject(params) {
      const r = await sendScopedAction<{
        ok: boolean;
        project?: LocalProjectRecord;
        state?: BridgeDashboardState;
      }>({
        channel: 'gcb:ui-action',
        action: 'createProject',
        name: params.name,
        folderWorkspaceIds: params.folderWorkspaceIds,
        ...(params.primaryWorkspaceId ? { primaryWorkspaceId: params.primaryWorkspaceId } : {}),
        ...(params.section ? { section: params.section } : {}),
      });
      if (r.state) applyState(r.state);
      return r.project;
    },
    async updateProject(params) {
      const r = await sendScopedAction<{
        ok: boolean;
        project?: LocalProjectRecord;
        state?: BridgeDashboardState;
      }>({
        channel: 'gcb:ui-action',
        action: 'updateProject',
        projectId: params.projectId,
        name: params.name,
        folderWorkspaceIds: params.folderWorkspaceIds,
        primaryWorkspaceId: params.primaryWorkspaceId,
        ...(params.section !== undefined ? { section: params.section } : {}),
      });
      if (r.state) applyState(r.state);
      return r.project;
    },
    async revokeWorkspace(workspaceId) {
      const r = await sendScopedAction({
        channel: 'gcb:ui-action',
        action: 'revokeWorkspace',
        workspaceId,
      });
      if (r.state) applyState(r.state);
    },
    async deleteProject(params) {
      const r = await sendScopedAction<{
        ok: boolean;
        revokedWorkspace?: boolean;
        deletedSessionKeys?: string[];
        deletedCheckpointCount?: number;
        state?: BridgeDashboardState;
      }>({
        channel: 'gcb:ui-action',
        action: 'deleteProject',
        projectKey: params.projectKey,
        ...(params.projectId !== undefined ? { projectId: params.projectId } : {}),
        ...(params.workspaceId !== undefined ? { workspaceId: params.workspaceId } : {}),
        ...(params.removeLocalSessions !== undefined
          ? { removeLocalSessions: params.removeLocalSessions }
          : {}),
      });
      if (r.state) applyState(r.state);
      return {
        revokedWorkspace: Boolean(r.revokedWorkspace),
        deletedSessionKeys: r.deletedSessionKeys ?? [],
        deletedCheckpointCount: r.deletedCheckpointCount ?? 0,
      };
    },
    async updatePreferences(patch) {
      const r = await sendScopedAction({
        channel: 'gcb:ui-action',
        action: 'updatePreferences',
        patch,
      });
      if (r.state) applyState(r.state);
    },
    async startTask(userTask) {
      const deferImagesToBackground = isLatestExternalConversation();
      const attached = deferImagesToBackground
        ? composerImages.consumeImagesForSubmit(userTask)
        : await uploadPendingImagesToPage(userTask);
      try {
        const r = await sendScopedAction<{
          ok: boolean;
          tabId?: number;
          openedNewTab?: boolean;
          state?: BridgeDashboardState;
        }>({
          channel: 'gcb:ui-action',
          action: 'startTask',
          userTask,
          ...(deferImagesToBackground && attached.length > 0 ? { images: attached } : {}),
          ...(modelPickerUi.getCurrentDisplayLabel()
            ? { modelLabel: modelPickerUi.getCurrentDisplayLabel()! }
            : {}),
        });
        imagePrewarmer.markSubmitted(attached);
        if (!embedded && typeof r.tabId === 'number') setFocusedModelTab(r.tabId);
        if (r.state) applyState(r.state);
      } catch (err) {
        composerImages.restoreImages(attached);
        throw err;
      }
    },
    async continueTask(userMessage, sendImmediately) {
      const attached = await uploadPendingImagesToPage(userMessage);
      try {
        const r = await sendScopedAction({
          channel: 'gcb:ui-action',
          action: 'continueTask',
          userMessage,
          sendImmediately,
          ...(modelPickerUi.getCurrentDisplayLabel()
            ? { modelLabel: modelPickerUi.getCurrentDisplayLabel()! }
            : {}),
        });
        imagePrewarmer.markSubmitted(attached);
        if (r.state) applyState(r.state);
      } catch (err) {
        composerImages.restoreImages(attached);
        throw err;
      }
    },
    async resetSession(opts) {
      composerImages.clear({ silent: true });
      return sessionSync.resetBothSides(opts);
    },
    async switchConversation(params) {
      const r = await sendScopedAction<{
        ok: boolean;
        tabId?: number;
        openedNewTab?: boolean;
        switchedTab?: boolean;
        state?: BridgeDashboardState;
      }>({
        channel: 'gcb:ui-action',
        action: 'switchConversation',
        platform: params.platform,
        conversationKey: params.conversationKey,
        route: params.route,
        ...(typeof params.sessionTabId === 'number' ? { sessionTabId: params.sessionTabId } : {}),
        ...(params.openInNewTab ? { openInNewTab: true } : {}),
      });
      if (!embedded && typeof r.tabId === 'number') setFocusedModelTab(r.tabId);
      if (r.state) applyState(r.state);
      return {
        openedNewTab: Boolean(r.openedNewTab),
        switchedTab: Boolean(r.switchedTab),
      };
    },
    async renameSession(params) {
      const r = await sendScopedAction<{
        ok: boolean;
        syncedNative?: boolean;
        state?: BridgeDashboardState;
      }>({
        channel: 'gcb:ui-action',
        action: 'renameSession',
        platform: params.platform,
        conversationKey: params.conversationKey,
        newTitle: params.newTitle,
        titleHint: params.titleHint,
        syncNative: params.syncNative,
      });
      if (r.state) applyState(r.state);
      return { syncedNative: Boolean(r.syncedNative) };
    },
    async deleteSession(params) {
      const r = await sendScopedAction<{
        ok: boolean;
        syncedNative?: boolean;
        state?: BridgeDashboardState;
      }>({
        channel: 'gcb:ui-action',
        action: 'deleteSession',
        platform: params.platform,
        conversationKey: params.conversationKey,
        titleHint: params.titleHint,
        deleteNative: params.deleteNative,
      });
      if (r.state) applyState(r.state);
      return { syncedNative: Boolean(r.syncedNative) };
    },
    async nativeSidebarAction(params: {
      platform: WebModelPlatform;
      conversationKey: string;
      action: NativeSidebarActionKind;
      titleHint?: string;
      newTitle?: string;
    }) {
      const r = await sendScopedAction<{
        ok: boolean;
        syncedNative?: boolean;
        reason?: string;
        state?: BridgeDashboardState;
      }>({
        channel: 'gcb:ui-action',
        action: 'nativeSidebarAction',
        platform: params.platform,
        conversationKey: params.conversationKey,
        sidebarAction: params.action,
        titleHint: params.titleHint,
        newTitle: params.newTitle,
      });
      if (r.state) applyState(r.state);
      return { syncedNative: Boolean(r.syncedNative), reason: r.reason };
    },
    async enqueueSteering(instruction) {
      const attached = await uploadPendingImagesToPage(instruction);
      try {
        const r = await sendScopedAction({
          channel: 'gcb:ui-action',
          action: 'enqueueSteering',
          instruction,
        });
        imagePrewarmer.markSubmitted(attached);
        if (r.state) applyState(r.state);
      } catch (err) {
        composerImages.restoreImages(attached);
        throw err;
      }
    },
    async steerNow(instruction) {
      const attached = await uploadPendingImagesToPage(instruction);
      try {
        const r = await sendScopedAction<{
          ok: boolean;
          outcome?: 'subagent' | 'interrupted' | 'injected' | 'continued' | 'noop';
          state?: BridgeDashboardState;
        }>({
          channel: 'gcb:ui-action',
          action: 'enqueueSteering',
          instruction,
          interrupt: true,
        });
        imagePrewarmer.markSubmitted(attached);
        if (r.state) applyState(r.state);
        return r.outcome;
      } catch (err) {
        composerImages.restoreImages(attached);
        throw err;
      }
    },
    async enqueueFollowUp(message) {
      if (composerImages.getImages().length > 0) {
        throw new Error('排队消息暂不支持附带图片，请改用「插队」或等待当前任务完成后发送');
      }
      const r = await sendScopedAction({
        channel: 'gcb:ui-action',
        action: 'enqueueFollowUp',
        message,
      });
      if (r.state) applyState(r.state);
    },
    async editQueuedFollowUp(id, message) {
      const r = await sendScopedAction({
        channel: 'gcb:ui-action',
        action: 'editQueuedFollowUp',
        id,
        message,
      });
      if (r.state) applyState(r.state);
    },
    async deleteQueuedFollowUp(id) {
      const r = await sendScopedAction({
        channel: 'gcb:ui-action',
        action: 'deleteQueuedFollowUp',
        id,
      });
      if (r.state) applyState(r.state);
    },
    async steerQueuedFollowUp(id) {
      const r = await sendScopedAction<{
        ok: boolean;
        outcome?: 'subagent' | 'interrupted' | 'injected' | 'continued' | 'noop';
        state?: BridgeDashboardState;
      }>({
        channel: 'gcb:ui-action',
        action: 'steerQueuedFollowUp',
        id,
      });
      if (r.state) applyState(r.state);
      return r.outcome;
    },
    async steerSubagent(subagentId, instruction) {
      const r = await sendScopedAction({
        channel: 'gcb:ui-action',
        action: 'steerSubagent',
        subagentId,
        instruction,
      });
      if (r.state) applyState(r.state);
    },
    async stopSubagent(subagentId) {
      const r = await sendScopedAction({
        channel: 'gcb:ui-action',
        action: 'stopSubagent',
        subagentId,
      });
      if (r.state) applyState(r.state);
    },
    async stopDockTask(taskId) {
      const r = await sendScopedAction({
        channel: 'gcb:ui-action',
        action: 'stopDockTask',
        taskId,
      });
      if (r.state) applyState(r.state);
    },
    async takeOverDockTask(taskId) {
      const r = await sendScopedAction<{
        ok: boolean;
        tabId?: number | null;
        state?: BridgeDashboardState;
      }>({
        channel: 'gcb:ui-action',
        action: 'takeOverDockTask',
        taskId,
      });
      if (!embedded && typeof r.tabId === 'number' && r.tabId > 0) {
        setFocusedModelTab(r.tabId);
      }
      if (r.state) applyState(r.state);
      return r.tabId ?? null;
    },
    async applySubagentWorktree(subagentId) {
      const r = await sendScopedAction<{
        ok: boolean;
        appliedFiles: string[];
        state?: BridgeDashboardState;
      }>({
        channel: 'gcb:ui-action',
        action: 'applySubagentWorktree',
        subagentId,
      });
      if (r.state) applyState(r.state);
      return r.appliedFiles;
    },
    async discardSubagentWorktree(subagentId) {
      const r = await sendScopedAction({
        channel: 'gcb:ui-action',
        action: 'discardSubagentWorktree',
        subagentId,
      });
      if (r.state) applyState(r.state);
    },
    async stopBackgroundJob(jobId) {
      const r = await sendScopedAction({
        channel: 'gcb:ui-action',
        action: 'stopBackgroundJob',
        jobId,
      });
      if (r.state) applyState(r.state);
    },
    async confirmSend(opts?: { enableAutoSend?: boolean }) {
      const r = await sendScopedAction({
        channel: 'gcb:ui-action',
        action: 'confirmSend',
        enableAutoSend: opts?.enableAutoSend,
      });
      if (r.state) applyState(r.state);
    },
    async decideApproval(decision, opts) {
      const r = await sendScopedAction({
        channel: 'gcb:ui-action',
        action: 'decideApproval',
        decision,
        ...(opts?.setApprovalPolicy ? { setApprovalPolicy: opts.setApprovalPolicy } : {}),
      });
      if (r.state) applyState(r.state);
    },
    async resolveFileLock(decision: FileLockDecisionAction) {
      const r = await sendScopedAction<{
        ok: boolean;
        result?: ResolveFileLockResult;
        state?: BridgeDashboardState;
      }>({
        channel: 'gcb:ui-action',
        action: 'resolveFileLock',
        decision,
      });
      if (r.state) applyState(r.state);
      return r.result;
    },
    async pause() {
      const r = await sendScopedAction({ channel: 'gcb:ui-action', action: 'pause' });
      if (r.state) applyState(r.state);
    },
    async resume() {
      const r = await sendScopedAction({ channel: 'gcb:ui-action', action: 'resume' });
      if (r.state) applyState(r.state);
    },
    async stop() {
      const r = await sendScopedAction({ channel: 'gcb:ui-action', action: 'stop' });
      if (r.state) applyState(r.state);
    },
    async requestCompaction() {
      const r = await sendScopedAction<{ ok: boolean; handoff: string }>({
        channel: 'gcb:ui-action',
        action: 'requestCompaction',
      });
      return r.handoff;
    },
    async restoreLatestCheckpoint() {
      const r = await sendScopedAction<{
        ok: boolean;
        restoredFiles: string[];
        state?: BridgeDashboardState;
      }>({
        channel: 'gcb:ui-action',
        action: 'restoreLatestCheckpoint',
      });
      if (r.state) applyState(r.state);
      return r.restoredFiles;
    },
  };

  const app = enhanceUiResponsiveness(
    root,
    enhanceWorkbenchTimelineAndTooltips(
      root,
      enhanceWorkbenchWithDockUi(
        root,
        workbenchController,
        mountWorkbenchApp(root, workbenchController, { embedded }),
      ),
    ),
  );

  let reconnectDelayMs = 400;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const resolveActiveModelPlatform = (state?: BridgeDashboardState | null): WebModelPlatform => {
    const s = state ?? sessionSync.getLatestState();
    const urlPlatform = searchParams.get('platform');
    const platform =
      s?.activeTabGemini?.platform ??
      (urlPlatform === 'aistudio' || urlPlatform === 'gemini' ? urlPlatform : undefined) ??
      s?.preferences?.preferredPlatform;
    return platform === 'aistudio' ? 'aistudio' : 'gemini';
  };

  const applyState = (next: BridgeDashboardState) => {
    if (!embedded && typeof next.activeTabGemini?.tabId === 'number') {
      focusedModelTabId = next.activeTabGemini.tabId;
    }
    sessionSync.observeState(next);
    app.updateState(next);

    const nextPlatform = resolveActiveModelPlatform(next);
    const nextTabId = next.activeTabGemini?.tabId ?? next.checkpoint?.binding.tabId ?? null;
    const nextConvKey =
      next.activeTabGemini?.conversationKey ?? next.checkpoint?.binding.conversationKey ?? null;
    const nextRunState = next.checkpoint?.state ?? 'IDLE';
    const isExternalConv = Boolean(next.activeTabGemini?.isExternalConversation);

    const platformChanged = nextPlatform !== lastModelPlatform;
    const isReadOnlyPlatform = nextPlatform === 'aistudio';
    if (!hasHydratedModelContext || platformChanged) {
      hasHydratedModelContext = true;
      lastModelPlatform = nextPlatform;
      if (isReadOnlyPlatform) {
        modelPickerUi.setPersistedContext({
          readOnly: true,
          selection: null,
          options: [],
          restoreOnNextSync: false,
        });
      } else {
        const localUi = loadWorkbenchUiStateSync();
        const savedSelection =
          next.preferences?.selectedModelByPlatform?.[nextPlatform] ??
          localUi.selectedModelByPlatform?.[nextPlatform] ??
          null;
        const savedOptions = localUi.cachedModelOptionsByPlatform?.[nextPlatform];
        modelPickerUi.setPersistedContext({
          readOnly: false,
          selection: savedSelection,
          options: savedOptions,
          restoreOnNextSync: Boolean(savedSelection) && !isExternalConv,
        });
      }
    }

    const tabChanged = nextTabId !== null && nextTabId !== lastModelRefreshTabId;
    const enteredNewChat = nextConvKey === 'conv:new' && lastModelRefreshConvKey !== 'conv:new';
    if (nextTabId !== null) {
      lastModelRefreshTabId = nextTabId;
    }
    if (nextConvKey !== null) {
      lastModelRefreshConvKey = nextConvKey;
    }

    if (platformChanged || tabChanged || enteredNewChat) {
      if (isReadOnlyPlatform || isExternalConv) {
        modelPickerUi.refreshNow({ restoreSaved: false });
      } else {
        const localUi = loadWorkbenchUiStateSync();
        const hasSaved = Boolean(
          next.preferences?.selectedModelByPlatform?.[nextPlatform] ??
            localUi.selectedModelByPlatform?.[nextPlatform],
        );
        modelPickerUi.refreshNow({ restoreSaved: hasSaved });
      }
    } else if (
      !isReadOnlyPlatform &&
      !isExternalConv &&
      lastModelRunState === 'WAIT_AI' &&
      nextRunState !== 'WAIT_AI'
    ) {
      // Page just finished streaming; flush any model switch queued during the active turn.
      modelPickerUi.flushPendingSelection();
    }
    lastModelRunState = nextRunState;
    modelPickerUi.setTaskRunning(
      !isExternalConv && isLatestTaskActiveRun(),
      `${nextPlatform}:${nextTabId ?? ''}:${nextConvKey ?? ''}`,
    );
    imagePrewarmer.handleContextChanged({
      tabId: isExternalConv ? null : nextTabId,
      conversationKey: nextConvKey,
      activeRun: isLatestTaskActiveRun(),
    });
  };

  const sessionSync = createBidirectionalNewChatSync({
    async resetWorkbenchSession(opts) {
      const r = await sendScopedAction<{
        ok: boolean;
        openedNewTab?: boolean;
        tabId?: number;
        state?: BridgeDashboardState;
      }>({
        channel: 'gcb:ui-action',
        action: 'resetSession',
        ...(opts?.openInNewTab ? { openInNewTab: true } : {}),
        ...(opts?.forceInPlace ? { forceInPlace: true } : {}),
        ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
        ...(opts?.projectId ? { projectId: opts.projectId } : {}),
        ...(opts?.platform ? { platform: opts.platform } : {}),
      });
      if (!embedded && r.openedNewTab && typeof r.tabId === 'number') {
        setFocusedModelTab(r.tabId);
      }
      return { state: r.state, openedNewTab: Boolean(r.openedNewTab), tabId: r.tabId };
    },
    async navigateTab(tabId, platform) {
      await navigateModelTabToNewChat(tabId, platform, {
        sendNavigateNewChat(id, url) {
          return chrome.tabs.sendMessage(
            id,
            {
              channel: 'gcb:content-cmd',
              cmd: 'navigateConversation',
              conversationKey: 'conv:new',
              url,
            },
            { frameId: 0 },
          ) as Promise<{ ok?: boolean; method?: 'spa' | 'reload' }>;
        },
        async updateTabUrl(id, url) {
          await chrome.tabs.update(id, { url });
        },
      });
    },
    onStateUpdated(next) {
      app.updateState(next);
    },
  });

  const resolveActiveModelTabId = (): number | null => {
    const s = sessionSync.getLatestState();
    return s?.activeTabGemini?.tabId ?? s?.checkpoint?.binding.tabId ?? null;
  };

  const resolveActiveConversationKey = (): string | null => {
    const s = sessionSync.getLatestState();
    return s?.activeTabGemini?.conversationKey ?? s?.checkpoint?.binding.conversationKey ?? null;
  };

  const composerImages = mountWorkbenchComposerImages(root, {
    onImagesAdded(added) {
      imagePrewarmer.handleImagesAdded(added);
    },
    onImageRemoved(removed, removedIndex) {
      imagePrewarmer.handleImageRemoved(removed, removedIndex);
    },
    onImagesCleared(cleared) {
      imagePrewarmer.handleImagesCleared(cleared);
    },
  });

  const captureWorkbenchComposerFocus = (preserveFocus: boolean) => {
    if (!preserveFocus) return null;
    const input = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]');
    if (!input || document.activeElement !== input) return null;
    return {
      selStart: input.selectionStart,
      selEnd: input.selectionEnd,
    };
  };

  const restoreWorkbenchComposerFocus = (
    snapshot: { selStart: number | null; selEnd: number | null } | null,
  ) => {
    if (!snapshot) return;
    const restoreOnce = () => {
      const input = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]');
      if (!input || !input.isConnected) return;
      const active = document.activeElement;
      const userMovedInsideWorkbench =
        active && active !== document.body && active !== document.documentElement && active !== input;
      if (userMovedInsideWorkbench && document.hasFocus()) return;
      try {
        window.focus();
      } catch {
        // Ignore window focus errors
      }
      try {
        input.focus({ preventScroll: true });
        if (typeof snapshot.selStart === 'number' && typeof snapshot.selEnd === 'number') {
          input.setSelectionRange(snapshot.selStart, snapshot.selEnd);
        }
      } catch {
        // Ignore focus/selection restore errors
      }
    };
    restoreOnce();
    setTimeout(restoreOnce, 90);
  };

  const imagePrewarmer = createComposerImagePrewarmer({
    bridge: {
      async attachImages(tabId, images, opts) {
        const focusSnap = captureWorkbenchComposerFocus(opts.preserveFocus);
        try {
          return (await chrome.tabs
            .sendMessage(
              tabId,
              {
                channel: 'gcb:content-cmd',
                cmd: 'attachImages',
                images,
                preserveFocus: opts.preserveFocus,
                ...(typeof opts.uploadSettleTimeoutMs === 'number'
                  ? { uploadSettleTimeoutMs: opts.uploadSettleTimeoutMs }
                  : {}),
              },
              { frameId: 0 },
            )
            .catch(() => null)) as {
            ok: boolean;
            attachedCount?: number;
            previewCount?: number;
            previewDelta?: number;
            error?: string;
          } | null;
        } finally {
          restoreWorkbenchComposerFocus(focusSnap);
        }
      },
      async inspectAttachedImages(tabId, opts) {
        return (await chrome.tabs
          .sendMessage(
            tabId,
            {
              channel: 'gcb:content-cmd',
              cmd: 'inspectAttachedImages',
              ...(typeof opts?.waitForSettleMs === 'number'
                ? { waitForSettleMs: opts.waitForSettleMs }
                : {}),
            },
            { frameId: 0 },
          )
          .catch(() => null)) as { ok: boolean; previewCount?: number; busy?: boolean } | null;
      },
      async removeAttachedImages(tabId, opts) {
        const focusSnap = captureWorkbenchComposerFocus(Boolean(opts.preserveFocus));
        try {
          return (await chrome.tabs
            .sendMessage(
              tabId,
              {
                channel: 'gcb:content-cmd',
                cmd: 'removeAttachedImages',
                ...opts,
              },
              { frameId: 0 },
            )
            .catch(() => null)) as {
            ok: boolean;
            removedCount?: number;
            remainingCount?: number;
          } | null;
        } finally {
          restoreWorkbenchComposerFocus(focusSnap);
        }
      },
    },
    getContext: () => ({
      tabId: isLatestExternalConversation() ? null : resolveActiveModelTabId(),
      conversationKey: resolveActiveConversationKey(),
      activeRun: isLatestTaskActiveRun(),
    }),
    getPendingImages: () => composerImages.getImages(),
    onStateChange: (imageId, state, detail) => {
      composerImages.setImagePrewarmState(imageId, state, detail);
    },
  });

  const uploadPendingImagesToPage = async (promptText: string): Promise<ComposerImageAttachment[]> => {
    const pending = composerImages.consumeImagesForSubmit(promptText);
    if (pending.length === 0) return [];
    try {
      await imagePrewarmer.prepareImagesForSubmit(pending);
    } catch (err) {
      composerImages.restoreImages(pending);
      throw err;
    }
    return pending;
  };

  const rawPlatformParam = searchParams.get('platform');
  const initialPlatform: WebModelPlatform =
    rawPlatformParam === 'aistudio' ? 'aistudio' : 'gemini';
  const initialReadOnlyModel = initialPlatform === 'aistudio';

  let lastModelRefreshTabId: number | null = null;
  let lastModelRefreshConvKey: string | null = null;
  let lastModelPlatform: WebModelPlatform = initialPlatform;
  let lastModelRunState: string | null = null;
  let hasHydratedModelContext = false;

  const initialLocalUi = loadWorkbenchUiStateSync();
  const persistModelSelection = (selection: PersistedModelSelection): void => {
    const platform = resolveActiveModelPlatform();
    if (platform === 'aistudio') return;
    patchWorkbenchUiState({
      selectedModelByPlatform: {
        [platform]: selection,
      },
    });
    void sendScopedAction({
      channel: 'gcb:ui-action',
      action: 'updatePreferences',
      patch: {
        selectedModelByPlatform: {
          [platform]: selection,
        },
      },
    }).catch(() => undefined);
  };

  const modelPickerUi = mountWorkbenchModelPicker(
    root,
    {
      async fetchModelPicker(openMenu) {
        const tabId = resolveActiveModelTabId();
        if (tabId === null) return null;
        const effectiveOpenMenu =
          resolveActiveModelPlatform() === 'aistudio' || isLatestExternalConversation()
            ? false
            : openMenu;
        const resp = (await chrome.tabs
          .sendMessage(
            tabId,
            { channel: 'gcb:content-cmd', cmd: 'getModelPicker', openMenu: effectiveOpenMenu },
            { frameId: 0 },
          )
          .catch(() => null)) as { ok?: boolean; modelPicker?: ModelPickerSnapshot } | null;
        return resp?.ok && resp.modelPicker ? resp.modelPicker : null;
      },
      async selectModel(label, submenuParent) {
        if (resolveActiveModelPlatform() === 'aistudio' || isLatestExternalConversation()) {
          return null;
        }
        const tabId = resolveActiveModelTabId();
        if (tabId === null) return null;
        const resp = (await chrome.tabs
          .sendMessage(
            tabId,
            { channel: 'gcb:content-cmd', cmd: 'selectModelOption', label, submenuParent },
            { frameId: 0 },
          )
          .catch(() => null)) as { ok?: boolean; modelPicker?: ModelPickerSnapshot } | null;
        return resp?.ok && resp.modelPicker ? resp.modelPicker : null;
      },
      async applyModelSelection(selection) {
        if (resolveActiveModelPlatform() === 'aistudio' || isLatestExternalConversation()) {
          return null;
        }
        const tabId = resolveActiveModelTabId();
        if (tabId === null) return null;
        const resp = (await chrome.tabs
          .sendMessage(
            tabId,
            { channel: 'gcb:content-cmd', cmd: 'applyModelSelection', selection },
            { frameId: 0 },
          )
          .catch(() => null)) as { ok?: boolean; modelPicker?: ModelPickerSnapshot } | null;
        return resp?.ok && resp.modelPicker ? resp.modelPicker : null;
      },
      onSelectionChanged(selection) {
        persistModelSelection(selection);
      },
      onModelSwitched({ fromModel, toModel }) {
        if (isLatestExternalConversation()) return;
        const latest = sessionSync.getLatestState();
        const cp = latest?.checkpoint;
        if (!cp || !cp.messages || cp.messages.length === 0) return;
        if (latest?.activeTabGemini && !isCheckpointMatchingTabConversation(cp, latest.activeTabGemini)) {
          return;
        }
        void sendScopedAction({
          channel: 'gcb:ui-action',
          action: 'recordModelSwitch',
          fromModel,
          toModel,
        })
          .then((r) => {
            if (r.state) applyState(r.state);
          })
          .catch(() => undefined);
      },
      onOptionsCached(options) {
        const platform = resolveActiveModelPlatform();
        if (platform === 'aistudio') return;
        patchWorkbenchUiState({
          cachedModelOptionsByPlatform: {
            [platform]: options,
          },
        });
      },
    },
    document,
    {
      initialReadOnly: initialReadOnlyModel,
      initialSelection: initialReadOnlyModel
        ? null
        : (initialLocalUi.selectedModelByPlatform?.[initialPlatform] ?? null),
      initialOptions: initialReadOnlyModel
        ? undefined
        : initialLocalUi.cachedModelOptionsByPlatform?.[initialPlatform],
    },
  );

  mountWorkbenchMessageEditor(
    root,
    {
      async rerunFromMessage({
        originalText,
        newText,
        userTurnIndex,
        messageId,
        domMessageKey,
        images,
        addedImages,
        removedImageNames,
        imagesModified,
        modelSelection,
        modelChanged,
        previousModelLabel,
      }) {
        const r = await sendScopedAction<{
          ok: boolean;
          method?: 'native-edit' | 'composer-draft' | 'new-chat-rerun';
          state?: BridgeDashboardState;
          error?: string;
        }>({
          channel: 'gcb:ui-action',
          action: 'editAndRerunMessage',
          originalText,
          newText,
          userTurnIndex,
          ...(messageId ? { messageId } : {}),
          ...(domMessageKey ? { domMessageKey } : {}),
          ...(images ? { images } : {}),
          ...(addedImages ? { addedImages } : {}),
          ...(removedImageNames ? { removedImageNames } : {}),
          ...(imagesModified ? { imagesModified } : {}),
          ...(modelSelection ? { modelSelection } : {}),
          ...(modelChanged ? { modelChanged } : {}),
          ...(previousModelLabel ? { previousModelLabel } : {}),
        });
        if (imagesModified) {
          composerImages.setSentImagesForPrompt(newText, images ?? [], originalText);
        } else {
          composerImages.remapSentImagesPrompt(originalText, newText);
        }
        if (r.state) applyState(r.state);
      },
    },
    document,
    {
      modelPicker: modelPickerUi,
      images: {
        getSentImagesForPrompt: (text) => composerImages.getSentImagesForPrompt(text),
        openLightbox: (img) => composerImages.openLightbox(img),
        isLightboxOpen: () => composerImages.isLightboxOpen(),
      },
    },
  );

  loadWorkbenchUiStateAsync((persistedUi) => {
    const platform = resolveActiveModelPlatform();
    if (platform === 'aistudio') {
      modelPickerUi.setPersistedContext({
        readOnly: true,
        selection: null,
        options: [],
        restoreOnNextSync: false,
      });
      if (resolveActiveModelTabId() !== null) {
        modelPickerUi.refreshNow({ restoreSaved: false });
      }
      return;
    }
    const latestState = sessionSync.getLatestState();
    const isExternalConv = Boolean(latestState?.activeTabGemini?.isExternalConversation);
    const savedSelection =
      latestState?.preferences?.selectedModelByPlatform?.[platform] ??
      persistedUi.selectedModelByPlatform?.[platform] ??
      null;
    const savedOptions = persistedUi.cachedModelOptionsByPlatform?.[platform];
    if (savedSelection || (savedOptions && savedOptions.length > 0)) {
      modelPickerUi.setPersistedContext({
        readOnly: false,
        selection: savedSelection,
        options: savedOptions,
        restoreOnNextSync: Boolean(savedSelection) && !isExternalConv,
      });
      if (savedSelection && !isExternalConv && resolveActiveModelTabId() !== null) {
        modelPickerUi.refreshNow({ restoreSaved: true });
      }
    }
  });

  chrome.runtime.onMessage?.addListener((raw: unknown, sender) => {
    sessionSync.handleContentMessage(raw, sender?.tab?.id);
    if (raw && typeof raw === 'object') {
      const mMsg = raw as Partial<ModelPickerChangedMessage>;
      if (mMsg.channel === 'gcb:model-picker-changed' && mMsg.modelPicker) {
        if (isLatestExternalConversation()) return false;
        const activeTabId = resolveActiveModelTabId();
        if (
          activeTabId === null ||
          typeof sender?.tab?.id !== 'number' ||
          sender.tab.id === activeTabId
        ) {
          modelPickerUi.updateSnapshot(mMsg.modelPicker);
        }
      }
    }
    return false;
  });

  const syncStateNow = () => {
    void sendScopedAction({ channel: 'gcb:ui-action', action: 'getState' })
      .then((r) => {
        if (r.state) applyState(r.state);
      })
      .catch(() => undefined);
  };

  const connectPort = () => {
    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    let port: chrome.runtime.Port;
    try {
      port = chrome.runtime.connect({ name: SIDEPANEL_PORT_NAME });
    } catch {
      reconnectTimer = setTimeout(connectPort, reconnectDelayMs);
      reconnectDelayMs = Math.min(3000, Math.round(reconnectDelayMs * 1.6));
      return;
    }

    activePort = port;
    if (!embedded && focusedModelTabId !== null) {
      try {
        port.postMessage({ channel: 'gcb:focus-tab', tabId: focusedModelTabId });
      } catch {
        // ignore
      }
    }
    reconnectDelayMs = 400;
    port.onMessage.addListener((raw: unknown) => {
      if (
        raw &&
        typeof raw === 'object' &&
        (raw as { channel?: string }).channel === 'gcb:dashboard-state'
      ) {
        applyState((raw as { state: BridgeDashboardState }).state);
      }
    });

    pingTimer = setInterval(() => {
      try {
        port.postMessage({ channel: 'gcb:ping' });
      } catch {
        // Handled by onDisconnect
      }
    }, 20_000);

    port.onDisconnect.addListener(() => {
      if (activePort === port) activePort = null;
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connectPort();
      }, reconnectDelayMs);
      reconnectDelayMs = Math.min(3000, Math.round(reconnectDelayMs * 1.6));
    });

    syncStateNow();
  };

  window.addEventListener('focus', syncStateNow);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      syncStateNow();
    }
  });

  connectPort();
}

bootstrapWorkbench();
