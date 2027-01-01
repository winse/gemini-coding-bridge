import type { NativeSidebarActionKind } from '../../src/adapter/common/sidebar-conversations';
import { FileLockDecisionAction, ResolveFileLockResult } from '../../src/agent/file-lock';
import { WorkspaceSummary } from '../../src/native/client';
import {
  BridgeDashboardState,
  ComposerImageAttachment,
  InPageWorkbenchMode,
  ModelPickerChangedMessage,
  ModelPickerOptionInfo,
  ModelPickerSnapshot,
  SIDEPANEL_PORT_NAME,
  SidePanelActionMessage,
} from '../../src/runtime-messages';
import {
  getConversationModel,
  isNewConversationKey,
  setConversationModel,
} from '../../src/storage/conversation-model';
import {
  PersistedModelSelection,
  WebModelPlatform,
} from '../../src/storage/preferences';
import { LocalProjectRecord } from '../../src/storage/projects';
import { mountWorkbenchComposerImages } from '../../src/workbench/composer-images';
import { createComposerImagePrewarmer } from '../../src/workbench/image-prewarm';
import { mountWorkbenchMessageEditor } from '../../src/workbench/message-editor-ui';
import {
  buildPersistedSelectionFromModelLabel,
  mountWorkbenchModelPicker,
} from '../../src/workbench/model-picker-ui';
import {
  loadWorkbenchUiStateAsync,
  loadWorkbenchUiStateSync,
  patchWorkbenchUiState,
} from '../../src/workbench/workbench-state';
import { COMPILE_ENABLE_FLOW } from '../../src/platform/build-config';
import { DockUiController, enhanceWorkbenchWithDockUi } from '../../src/workbench/dock-workbench-ui';
import { createFlowBatchPillController, enhanceWorkbenchWithFlowBatchPill } from '../../src/workbench/flow-batch-pill';
import { GeminiComposerToolsSnapshot } from '../../src/adapter/gemini/composer-tools';
import { WORKBENCH_HANDOFF_STORAGE_KEY } from '../../src/background/composer-bridge';
import { WorkspaceFileSuggestItem } from '../../src/native/client';
import { mountWorkbenchAtFileSuggest } from '../../src/workbench/at-file-suggest-ui';
import {
  getPlatformDescriptor,
  isRegisteredPlatformId,
  normalizePlatformId,
} from '../../src/platform/registry';
import { mountWorkbenchPlatformSwitcherUi } from '../../src/workbench/platform-switcher-ui';
import { mountWorkbenchComposerCapabilities } from '../../src/workbench/composer-capabilities-ui';
import { enhanceWorkbenchTimelineAndTooltips } from '../../src/workbench/model-switch-and-tooltip-ui';
import { enhanceUiResponsiveness } from '../../src/workbench/responsiveness';
import {
  createBidirectionalNewChatSync,
  navigateModelTabToNewChat,
} from '../../src/workbench/session-sync';
import { isCheckpointMatchingTabConversation } from '../../src/workbench/timeline';
import {
  GCB_HOST_FOCUS_CHANNEL,
  GCB_HOST_SEND_STATE_MESSAGE_TYPE,
  GCB_RESTORE_FOCUS_MESSAGE_TYPE,
  GCB_SET_WORKBENCH_MODE_MESSAGE_TYPE,
  GCB_WORKBENCH_READY_MESSAGE_TYPE,
} from '../../src/inpage/focus-guard';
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

  const isWorkbenchToggleShortcut = (event: KeyboardEvent): boolean =>
    event.altKey &&
    event.shiftKey &&
    (event.code === 'KeyF' || event.key === 'F' || event.key === 'f');

  const postEmbeddedWorkbenchMode = (mode: InPageWorkbenchMode | 'toggle' | 'open'): boolean => {
    if (!embedded) return false;
    try {
      window.parent?.postMessage(
        {
          channel: GCB_HOST_FOCUS_CHANNEL,
          type: GCB_SET_WORKBENCH_MODE_MESSAGE_TYPE,
          mode,
        },
        '*',
      );
      return true;
    } catch {
      return false;
    }
  };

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
        // Apply embedded layout changes through the host window immediately. The background
        // round-trip remains the source of dashboard state, but a transient sender-tab lookup
        // must not leave the visible minimize/split action inert.
        postEmbeddedWorkbenchMode(mode);
        try {
          const r = await sendScopedAction({
            channel: 'gcb:ui-action',
            action: 'setInPageWorkbenchMode',
            mode,
          });
          if (r.state) applyState(r.state);
        } catch (err) {
          // The host-side command above already changed an embedded layout. Avoid turning a
          // successful visible action into an unhandled rejection during extension reconnects.
          if (!embedded) throw err;
        }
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
      if (pendingModelPersistTasks.size > 0) {
        await flushPendingModelPersist();
      }
      const deferImagesToBackground = isLatestExternalConversation();
      const startingFromNewChat =
        !deferImagesToBackground && isNewConversationKey(resolveActiveConversationKey());
      const startTabId = resolveActiveModelTabId();
      if (startingFromNewChat && startTabId !== null) {
        pendingNewChatUpgradeTabId = startTabId;
      }
      const attached = deferImagesToBackground
        ? composerImages.consumeImagesForSubmit(userTask)
        : await uploadPendingImagesToPage(userTask);
      if (deferImagesToBackground && attached.length > 0) {
        await imagePrewarmer.discardPrewarmed(attached);
      }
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
        if (startingFromNewChat) {
          pendingNewChatUpgradeTabId = null;
        }
        composerImages.restoreImages(attached);
        throw err;
      }
    },
    async continueTask(userMessage, sendImmediately) {
      if (pendingModelPersistTasks.size > 0) {
        await flushPendingModelPersist();
      }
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
      pendingNewChatUpgradeTabId = null;
      composerImages.clear({ silent: true });
      return sessionSync.resetBothSides(opts);
    },
    async switchConversation(params) {
      pendingNewChatUpgradeTabId = null;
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
        reason?: string;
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
      return {
        syncedNative: Boolean(r.syncedNative),
        ...(r.reason ? { reason: r.reason } : {}),
      };
    },
    async deleteSession(params) {
      const r = await sendScopedAction<{
        ok: boolean;
        syncedNative?: boolean;
        reason?: string;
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
      return {
        syncedNative: Boolean(r.syncedNative),
        ...(r.reason ? { reason: r.reason } : {}),
      };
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
      await flushPendingModelPersist();
      // Images are uploaded by the background right before the message is actually sent;
      // uploading now would hit a page that is still generating and get dropped.
      const attached = composerImages.consumeImagesForSubmit(instruction);
      if (attached.length > 0) {
        await imagePrewarmer.discardPrewarmed(attached);
      }
      try {
        const r = await sendScopedAction({
          channel: 'gcb:ui-action',
          action: 'enqueueSteering',
          instruction,
          ...(attached.length > 0 ? { images: attached } : {}),
        });
        imagePrewarmer.markSubmitted(attached);
        if (r.state) applyState(r.state);
      } catch (err) {
        composerImages.restoreImages(attached);
        throw err;
      }
    },
    async steerNow(instruction) {
      await flushPendingModelPersist();
      const attached = composerImages.consumeImagesForSubmit(instruction);
      if (attached.length > 0) {
        await imagePrewarmer.discardPrewarmed(attached);
      }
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
          ...(attached.length > 0 ? { images: attached } : {}),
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
      await flushPendingModelPersist();
      // Images are stored with the queued item; the background uploads them together with the
      // text once the current task finishes (or when the item is promoted to a steer).
      const attached = composerImages.consumeImagesForSubmit(message);
      if (attached.length > 0) {
        await imagePrewarmer.discardPrewarmed(attached);
      }
      try {
        const r = await sendScopedAction({
          channel: 'gcb:ui-action',
          action: 'enqueueFollowUp',
          message,
          ...(attached.length > 0 ? { images: attached } : {}),
        });
        imagePrewarmer.markSubmitted(attached);
        if (r.state) applyState(r.state);
      } catch (err) {
        composerImages.restoreImages(attached);
        throw err;
      }
    },
    async deleteQueuedFollowUp(id) {
      const r = await sendScopedAction({
        channel: 'gcb:ui-action',
        action: 'deleteQueuedFollowUp',
        id,
      });
      if (r.state) applyState(r.state);
    },
    restoreComposerImages(images) {
      if (!images || images.length === 0) return;
      for (const img of images) {
        composerImages.setImagePrewarmState(img.id, 'idle');
      }
      composerImages.restoreImages(images);
    },
    async steerQueuedFollowUp(id) {
      await flushPendingModelPersist();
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
    async resumeDockTask(taskId) {
      const r = await sendScopedAction({
        channel: 'gcb:ui-action',
        action: 'resumeDockTask',
        taskId,
      });
      if (r.state) applyState(r.state);
    },
    async reloadSelectorOverrides() {
      const r = await sendScopedAction({
        channel: 'gcb:ui-action',
        action: 'reloadSelectorOverrides',
      });
      if (r.state) applyState(r.state);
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
      await flushPendingModelPersist();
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
      type UndoReply = {
        ok: boolean;
        restoredFiles?: string[];
        confirmation?: { checkpointId: string; files: string[] };
        state?: BridgeDashboardState;
      };
      let r = await sendScopedAction<UndoReply>({
        channel: 'gcb:ui-action',
        action: 'restoreLatestCheckpoint',
      });
      if (r.confirmation) {
        const { checkpointId, files } = r.confirmation;
        if (!window.confirm('旧快照无法核对后续手动修改。确认恢复以下文件并覆盖当前内容？\n' + files.join('\n'))) {
          throw new Error('已取消恢复，文件保持不变');
        }
        r = await sendScopedAction<UndoReply>({
          channel: 'gcb:ui-action',
          action: 'restoreLatestCheckpoint',
          confirmedCheckpointId: checkpointId,
        });
      }
      if (!r.restoredFiles) throw new Error('未收到完整的恢复结果，请核对文件');
      if (r.state) applyState(r.state);
      return r.restoredFiles;
    },
  };

  const baseWorkbenchApp = mountWorkbenchApp(root, workbenchController, { embedded });
  const dockApp = enhanceWorkbenchWithDockUi(root, workbenchController, baseWorkbenchApp);
  const workbenchApp = COMPILE_ENABLE_FLOW
    ? enhanceWorkbenchWithFlowBatchPill(
        root,
        createFlowBatchPillController({
          getState: () => sessionSync.getLatestState(),
          sendScopedAction,
          applyState: (state) => applyState(state),
        }),
        dockApp,
      )
    : dockApp;
  const app = enhanceUiResponsiveness(
    root,
    enhanceWorkbenchTimelineAndTooltips(root, workbenchApp),
  );

  // When the embedded iframe owns focus, key events stay inside this browsing context and never
  // reach the model page's window listener. Forward the shortcut through the host channel so
  // Alt+Shift+F works both while typing in the workbench and while interacting with the page.
  if (embedded) {
    window.addEventListener(
      'keydown',
      (event) => {
        if (!isWorkbenchToggleShortcut(event)) return;
        event.preventDefault();
        event.stopPropagation();
        // A toggle is not idempotent. Send it only once through the host channel because the
        // controller's normal background round-trip also sends the mode to the same host.
        if (!postEmbeddedWorkbenchMode('toggle')) {
          void workbenchController.setInPageWorkbenchMode?.('toggle');
        }
      },
      true,
    );
  }

  let reconnectDelayMs = 400;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  const resolveActiveModelPlatform = (state?: BridgeDashboardState | null): WebModelPlatform => {
    const s = state ?? sessionSync.getLatestState();
    const urlPlatform = searchParams.get('platform');
    const platform =
      s?.activeTabGemini?.platform ??
      (isRegisteredPlatformId(urlPlatform) ? urlPlatform : undefined) ??
      s?.preferences?.preferredPlatform;
    return normalizePlatformId(platform);
  };

  const applyState = (next: BridgeDashboardState) => {
    if (!embedded && typeof next.activeTabGemini?.tabId === 'number') {
      focusedModelTabId = next.activeTabGemini.tabId;
    }
    sessionSync.observeState(next);
    app.updateState(next);
    atSuggestUi.updateDashboardState(next);
    composerCapabilitiesUi.updateState(next);
    platformSwitcherUi.syncState(next);

    const nextPlatform = resolveActiveModelPlatform(next);
    const nextTabId = next.activeTabGemini?.tabId ?? next.checkpoint?.binding.tabId ?? null;
    const nextConvKey =
      next.activeTabGemini?.conversationKey ?? next.checkpoint?.binding.conversationKey ?? null;
    const nextRunState = next.checkpoint?.state ?? 'IDLE';
    const isExternalConv = Boolean(next.activeTabGemini?.isExternalConversation);

    const platformChanged = nextPlatform !== lastModelPlatform;
    const nextPlatformDesc = getPlatformDescriptor(nextPlatform);
    const isReadOnlyPlatform = !nextPlatformDesc.capabilities.supportsInteractiveModelPicker;
    if (!hasHydratedModelContext || platformChanged) {
      hasHydratedModelContext = true;
      lastModelPlatform = nextPlatform;
      if (isReadOnlyPlatform) {
        modelPickerUi.setPersistedContext({
          readOnly: true,
          platformLabel: nextPlatformDesc.shortLabel,
          selection: null,
          options: [],
          restoreOnNextSync: false,
        });
      } else {
        const localUi = loadWorkbenchUiStateSync();
        const savedOptions = localUi.cachedModelOptionsByPlatform?.[nextPlatform];
        // Only prime options / read-only state here; which model to show and restore is decided
        // per conversation by `syncModelContext` below.
        modelPickerUi.setPersistedContext({
          readOnly: false,
          platformLabel: nextPlatformDesc.shortLabel,
          options: savedOptions,
        });
      }
    }

    const prevModelConvKey = lastModelRefreshConvKey;
    const prevModelSessionId = lastModelSessionId;
    const nextSessionId = next.checkpoint?.sessionId ?? null;
    const tabChanged = nextTabId !== null && nextTabId !== lastModelRefreshTabId;
    const convChanged = nextConvKey !== null && nextConvKey !== prevModelConvKey;
    // Same tab, `conv:new` -> real conversation id ONLY after a new chat actually started on this
    // tab (never when clicking an existing historical conversation in the sidebar from a blank tab!).
    const startedNewChatOnThisTab =
      nextTabId !== null && pendingNewChatUpgradeTabId === nextTabId;
    const sameActiveSession = Boolean(
      nextSessionId && prevModelSessionId && nextSessionId === prevModelSessionId,
    );
    const isRouteUpgrade =
      nextTabId !== null &&
      nextTabId === lastModelRefreshTabId &&
      prevModelConvKey !== null &&
      isNewConversationKey(prevModelConvKey) &&
      nextConvKey !== null &&
      !isNewConversationKey(nextConvKey) &&
      (startedNewChatOnThisTab || sameActiveSession);
    if (nextTabId !== null) {
      lastModelRefreshTabId = nextTabId;
    }
    if (nextConvKey !== null) {
      lastModelRefreshConvKey = nextConvKey;
    } else if (tabChanged) {
      lastModelRefreshConvKey = null;
    }
    lastModelSessionId = nextSessionId;
    if (isRouteUpgrade || tabChanged || (nextConvKey !== null && !isNewConversationKey(nextConvKey))) {
      pendingNewChatUpgradeTabId = null;
    }

    if (isRouteUpgrade && !isReadOnlyPlatform && !isExternalConv) {
      const owned = modelPickerUi.getDesiredSelection();
      if (owned) {
        trackModelPersist(
          setConversationModel(nextPlatform, nextConvKey, owned, { onlyIfAbsent: true }),
        );
      }
    }

    const nextContextKey =
      nextTabId !== null || nextConvKey !== null
        ? `${nextPlatform}:${nextTabId ?? ''}:${nextConvKey ?? ''}`
        : undefined;
    modelPickerUi.setTaskRunning(!isExternalConv && isLatestTaskActiveRun(), nextContextKey, {
      isRouteUpgrade,
    });

    if ((platformChanged || tabChanged || convChanged) && !isRouteUpgrade) {
      if (isReadOnlyPlatform) {
        modelPickerUi.refreshNow({ restoreSaved: false });
      } else if (isExternalConv) {
        modelPickerUi.setPersistedContext({
          readOnly: false,
          selection: null,
          restoreOnNextSync: false,
        });
        modelPickerUi.refreshNow({ restoreSaved: false });
      } else {
        const localUi = loadWorkbenchUiStateSync();
        const matchedCp =
          next.checkpoint &&
          (!next.activeTabGemini ||
            isCheckpointMatchingTabConversation(next.checkpoint, next.activeTabGemini))
            ? next.checkpoint
            : null;
        syncModelContext({
          platform: nextPlatform,
          conversationKey: nextConvKey,
          globalSelection:
            next.preferences?.selectedModelByPlatform?.[nextPlatform] ??
            localUi.selectedModelByPlatform?.[nextPlatform] ??
            null,
          checkpointModelLabel: matchedCp?.activeModelLabel ?? null,
          options: localUi.cachedModelOptionsByPlatform?.[nextPlatform],
        });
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
    imagePrewarmer.handleContextChanged({
      tabId: isExternalConv ? null : nextTabId,
      conversationKey: nextConvKey,
      activeRun: isLatestTaskActiveRun(),
    });
    triggerInitialComposerFocusOnce();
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

  let lastFocusedWorkbenchEditable: HTMLElement | null = null;
  const isFocusableEditable = (el: EventTarget | null): el is HTMLElement => {
    if (!(el instanceof HTMLElement) || !el.isConnected) return false;
    if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
      return !el.disabled && !el.readOnly && el.type !== 'hidden' && el.type !== 'file';
    }
    return el.isContentEditable;
  };
  root.addEventListener(
    'focusin',
    (event) => {
      if (isFocusableEditable(event.target)) {
        lastFocusedWorkbenchEditable = event.target;
      }
    },
    true,
  );

  const focusWorkbenchEditableTarget = (
    preferred?: HTMLElement | null,
    opts?: { force?: boolean },
  ): void => {
    const active = document.activeElement;
    if (isFocusableEditable(active)) {
      if (!document.hasFocus()) {
        try {
          window.focus();
        } catch {
          // Ignore window focus errors
        }
        try {
          active.focus({ preventScroll: true });
        } catch {
          try {
            active.focus();
          } catch {
            // Ignore focus restore errors
          }
        }
      }
      return;
    }
    const userMovedToInteractiveControl =
      active instanceof HTMLElement &&
      active !== document.body &&
      active !== document.documentElement &&
      active !== preferred &&
      active.dataset.testid !== 'wb-composer-submit';
    if (!opts?.force && userMovedToInteractiveControl && document.hasFocus()) return;

    const candidate =
      (preferred && isFocusableEditable(preferred) ? preferred : null) ??
      (lastFocusedWorkbenchEditable && isFocusableEditable(lastFocusedWorkbenchEditable)
        ? lastFocusedWorkbenchEditable
        : null) ??
      root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]');
    if (!candidate || !candidate.isConnected) return;
    try {
      window.focus();
    } catch {
      // Ignore window focus errors
    }
    try {
      candidate.focus({ preventScroll: true });
    } catch {
      try {
        candidate.focus();
      } catch {
        // Ignore focus restore errors
      }
    }
  };

  let hasSignaledInitialReady = false;
  let userInteractedBeforeInitFocus = false;
  const markUserInteractedBeforeInit = (event: Event): void => {
    if (event.isTrusted) {
      userInteractedBeforeInitFocus = true;
    }
  };
  root.addEventListener('pointerdown', markUserInteractedBeforeInit, true);
  root.addEventListener('keydown', markUserInteractedBeforeInit, true);

  const triggerInitialComposerFocusOnce = (): void => {
    if (hasSignaledInitialReady) return;
    hasSignaledInitialReady = true;
    root.removeEventListener('pointerdown', markUserInteractedBeforeInit, true);
    root.removeEventListener('keydown', markUserInteractedBeforeInit, true);

    const runInitialFocus = (): void => {
      const shouldFocus = !userInteractedBeforeInitFocus;
      if (shouldFocus) {
        if (baseWorkbenchApp.isComposerSendingLocked()) {
          baseWorkbenchApp.deferFocusRestoreUntilUnlocked();
        } else {
          const composerInput = root.querySelector<HTMLTextAreaElement>(
            '[data-testid="wb-composer-input"]',
          );
          focusWorkbenchEditableTarget(composerInput, { force: true });
        }
      }
      if (embedded) {
        try {
          window.parent?.postMessage(
            {
              channel: GCB_HOST_FOCUS_CHANNEL,
              type: GCB_WORKBENCH_READY_MESSAGE_TYPE,
              shouldFocus,
            },
            '*',
          );
        } catch {
          // Ignore postMessage errors when frame is detached
        }
      }
    };

    if (typeof window.requestAnimationFrame === 'function') {
      window.requestAnimationFrame(() => runInitialFocus());
    } else {
      setTimeout(runInitialFocus, 0);
    }
  };

  if (embedded) {
    window.addEventListener('message', (event: MessageEvent) => {
      if (event.source !== window.parent) return;
      const data = event.data;
      if (
        !data ||
        typeof data !== 'object' ||
        (data as { channel?: unknown }).channel !== GCB_HOST_FOCUS_CHANNEL
      ) {
        return;
      }
      const msgType = (data as { type?: unknown }).type;
      if (msgType === GCB_HOST_SEND_STATE_MESSAGE_TYPE) {
        baseWorkbenchApp.setHostSending(Boolean((data as { sending?: unknown }).sending));
        return;
      }
      if (msgType === GCB_RESTORE_FOCUS_MESSAGE_TYPE) {
        if (baseWorkbenchApp.isComposerSendingLocked()) {
          baseWorkbenchApp.deferFocusRestoreUntilUnlocked();
          return;
        }
        const reason =
          typeof (data as { reason?: unknown }).reason === 'string'
            ? (data as { reason: string }).reason
            : '';
        const isInitialOrOpenFocus =
          reason.startsWith('workbench-init') || reason.startsWith('workbench-open');
        const preferredComposer = isInitialOrOpenFocus
          ? root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')
          : undefined;
        focusWorkbenchEditableTarget(preferredComposer, { force: isInitialOrOpenFocus });
      }
    });
  }

  const captureWorkbenchComposerFocus = (preserveFocus: boolean): HTMLElement | null => {
    if (!preserveFocus) return null;
    const active = document.activeElement;
    if (isFocusableEditable(active)) return active;
    const input = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]');
    return input && document.activeElement === input ? input : null;
  };

  const restoreWorkbenchComposerFocus = (targetEl: HTMLElement | null) => {
    if (!targetEl) return;
    focusWorkbenchEditableTarget(targetEl);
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
  const initialPlatform: WebModelPlatform = normalizePlatformId(rawPlatformParam);
  const initialReadOnlyModel = !getPlatformDescriptor(initialPlatform).capabilities
    .supportsInteractiveModelPicker;

  let lastModelRefreshTabId: number | null = null;
  let lastModelRefreshConvKey: string | null = null;
  let lastModelSessionId: string | null = null;
  let pendingNewChatUpgradeTabId: number | null = null;
  let lastModelPlatform: WebModelPlatform = initialPlatform;
  let lastModelRunState: string | null = null;
  let hasHydratedModelContext = false;
  let modelContextSeq = 0;

  const pendingModelPersistTasks = new Set<Promise<unknown>>();
  const trackModelPersist = (task: Promise<unknown>): void => {
    const settled = task.catch(() => undefined);
    pendingModelPersistTasks.add(settled);
    void settled.finally(() => {
      pendingModelPersistTasks.delete(settled);
    });
  };
  const flushPendingModelPersist = async (): Promise<void> => {
    while (pendingModelPersistTasks.size > 0) {
      await Promise.all(Array.from(pendingModelPersistTasks));
    }
  };

  const initialLocalUi = loadWorkbenchUiStateSync();
  const persistModelSelection = (
    selection: PersistedModelSelection,
    source: 'user' | 'page' | 'restore' | 'baseline' = 'user',
  ): void => {
    const platform = resolveActiveModelPlatform();
    if (!getPlatformDescriptor(platform).capabilities.supportsInteractiveModelPicker) return;
    // 1) The conversation owns its model (independent of every other conversation).
    const activeConvKey = resolveActiveConversationKey() ?? lastModelRefreshConvKey;
    if (activeConvKey && !isLatestExternalConversation()) {
      trackModelPersist(
        setConversationModel(platform, activeConvKey, selection, {
          onlyIfAbsent: source === 'baseline',
        }),
      );
    }
    // 2) The GCB-wide model always tracks the most recent choice made in ANY conversation, and is
    //    only the starting model of brand-new conversations. Restoring/adopting a conversation's
    //    own model is not a new choice, so it must not move the GCB-wide model.
    if (source === 'restore' || source === 'baseline') return;
    patchWorkbenchUiState({
      selectedModelByPlatform: {
        [platform]: selection,
      },
    });
    trackModelPersist(
      sendScopedAction({
        channel: 'gcb:ui-action',
        action: 'updatePreferences',
        patch: {
          selectedModelByPlatform: {
            [platform]: selection,
          },
        },
      }),
    );
  };

  const modelPickerUi = mountWorkbenchModelPicker(
    root,
    {
      async fetchModelPicker(openMenu) {
        const tabId = resolveActiveModelTabId();
        if (tabId === null) return null;
        const effectiveOpenMenu =
          !getPlatformDescriptor(resolveActiveModelPlatform()).capabilities
            .supportsInteractiveModelPicker || isLatestExternalConversation()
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
        if (
          !getPlatformDescriptor(resolveActiveModelPlatform()).capabilities
            .supportsInteractiveModelPicker ||
          isLatestExternalConversation()
        ) {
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
        if (
          !getPlatformDescriptor(resolveActiveModelPlatform()).capabilities
            .supportsInteractiveModelPicker ||
          isLatestExternalConversation()
        ) {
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
      onSelectionChanged(selection, source) {
        if (source === 'user') {
          modelContextSeq += 1;
        }
        persistModelSelection(selection, source);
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
        if (!getPlatformDescriptor(platform).capabilities.supportsInteractiveModelPicker) return;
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
      // Do not seed from global `selectedModelByPlatform` on boot: only brand-new chats (`conv:new`)
      // should take from global, while existing conversations must always use their own model.
      initialSelection: null,
      initialRestoreOnSync: false,
      initialOptions: initialReadOnlyModel
        ? undefined
        : initialLocalUi.cachedModelOptionsByPlatform?.[initialPlatform],
    },
  );

  /**
   * Decide which model a conversation context should show/use:
   *  - unknown conversationKey (`null`) -> wait without forcing global onto an existing chat;
   *  - brand-new chat (`conv:new`) -> GCB-wide (latest) model, restored onto the page;
   *  - existing conversation with a recorded model (or checkpoint activeModelLabel) -> that model;
   *  - existing conversation without one -> keep whatever the page has and adopt it as baseline.
   */
  const syncModelContext = (p: {
    platform: WebModelPlatform;
    conversationKey: string | null;
    globalSelection: PersistedModelSelection | null;
    checkpointModelLabel?: string | null;
    options?: ModelPickerOptionInfo[];
  }): void => {
    const token = ++modelContextSeq;
    if (!p.conversationKey) {
      modelPickerUi.setPersistedContext({
        readOnly: false,
        selection: null,
        options: p.options,
        restoreOnNextSync: false,
      });
      return;
    }
    if (isNewConversationKey(p.conversationKey)) {
      modelPickerUi.setPersistedContext({
        readOnly: false,
        selection: p.globalSelection,
        options: p.options,
        restoreOnNextSync: Boolean(p.globalSelection),
      });
      modelPickerUi.refreshNow({ restoreSaved: Boolean(p.globalSelection) });
      return;
    }
    modelPickerUi.setPersistedContext({
      readOnly: false,
      selection: null,
      options: p.options,
      restoreOnNextSync: false,
    });
    void getConversationModel(p.platform, p.conversationKey).then((owned) => {
      if (token !== modelContextSeq) return;
      const effectiveOwned =
        owned ?? buildPersistedSelectionFromModelLabel(p.checkpointModelLabel, p.options);
      if (effectiveOwned) {
        if (!owned) {
          trackModelPersist(
            setConversationModel(p.platform, p.conversationKey!, effectiveOwned, {
              onlyIfAbsent: true,
            }),
          );
        }
        modelPickerUi.setPersistedContext({
          readOnly: false,
          selection: effectiveOwned,
          options: p.options,
          restoreOnNextSync: true,
        });
        modelPickerUi.refreshNow({ restoreSaved: true });
      } else {
        modelPickerUi.setPersistedContext({
          readOnly: false,
          selection: null,
          options: p.options,
          restoreOnNextSync: false,
        });
        modelPickerUi.refreshNow({ restoreSaved: false });
      }
    });
  };

  const atSuggestUi = mountWorkbenchAtFileSuggest(
    root,
    {
      async suggestWorkspaceFiles({ query, limit, includeDirs }) {
        const r = await sendScopedAction<{
          ok: boolean;
          items?: WorkspaceFileSuggestItem[];
          totalIndexed?: number;
          isMultiFolder?: boolean;
        }>({
          channel: 'gcb:ui-action',
          action: 'suggestWorkspaceFiles',
          query,
          limit,
          includeDirs,
        });
        return {
          items: r.items ?? [],
          totalIndexed: r.totalIndexed ?? 0,
          isMultiFolder: Boolean(r.isMultiFolder),
        };
      },
    },
    document,
  );

  const platformSwitcherUi = mountWorkbenchPlatformSwitcherUi(
    root,
    {
      isEmbedded: embedded,
      async updatePreferences(patch) {
        await sendScopedAction({
          channel: 'gcb:ui-action',
          action: 'updatePreferences',
          patch,
        });
      },
    },
    document,
  );

  const composerCapabilitiesUi = mountWorkbenchComposerCapabilities(
    root,
    {
      onTriggerAtFileSuggest() {
        atSuggestUi.triggerAtSuggestOnComposer();
      },
      onOpenAttachmentPicker() {
        composerImages.openFilePicker();
      },
      async fetchGeminiComposerTools(openMenu = false) {
        if (resolveActiveModelPlatform() !== 'gemini') return null;
        const tabId = resolveActiveModelTabId();
        if (tabId === null) return null;
        const resp = (await chrome.tabs
          .sendMessage(
            tabId,
            { channel: 'gcb:content-cmd', cmd: 'getComposerTools', openMenu },
            { frameId: 0 },
          )
          .catch(() => null)) as { ok?: boolean; composerTools?: GeminiComposerToolsSnapshot } | null;
        return resp?.ok && resp.composerTools ? resp.composerTools : null;
      },
      async toggleGeminiComposerTool(toolIdOrLabel) {
        if (resolveActiveModelPlatform() !== 'gemini') return null;
        const tabId = resolveActiveModelTabId();
        if (tabId === null) return null;
        const resp = (await chrome.tabs
          .sendMessage(
            tabId,
            { channel: 'gcb:content-cmd', cmd: 'toggleComposerTool', toolIdOrLabel },
            { frameId: 0 },
          )
          .catch(() => null)) as { ok?: boolean; composerTools?: GeminiComposerToolsSnapshot } | null;
        return resp?.ok && resp.composerTools ? resp.composerTools : null;
      },
    },
    document,
  );

  const applyIncomingDraftHandoff = (draftText: string) => {
    const trimmed = draftText.trim();
    if (!trimmed) return;
    const ta = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]');
    if (!ta) return;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
    const nextVal = ta.value.trim() ? `${ta.value.trimEnd()}\n${trimmed}` : trimmed;
    if (setter) {
      setter.call(ta, nextVal);
    } else {
      ta.value = nextVal;
    }
    ta.focus();
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  };

  if (typeof chrome !== 'undefined' && chrome.storage?.local?.get) {
    chrome.storage.local.get(WORKBENCH_HANDOFF_STORAGE_KEY, (items) => {
      const entry = items?.[WORKBENCH_HANDOFF_STORAGE_KEY] as
        | { tabId?: number; draftText?: string; ts?: number }
        | undefined;
      if (
        entry?.draftText &&
        typeof entry.ts === 'number' &&
        Date.now() - entry.ts < 30_000
      ) {
        chrome.storage.local.remove(WORKBENCH_HANDOFF_STORAGE_KEY, () => {});
        setTimeout(() => applyIncomingDraftHandoff(entry.draftText!), 120);
      }
    });
  }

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
    if (!getPlatformDescriptor(platform).capabilities.supportsInteractiveModelPicker) {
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
    const savedOptions = persistedUi.cachedModelOptionsByPlatform?.[platform];
    // Only seed cached options. Which model a conversation shows/restores is resolved per
    // conversation in `syncModelContext` (new chat -> GCB-wide model; existing -> its own).
    if (savedOptions && savedOptions.length > 0) {
      modelPickerUi.setPersistedContext({ readOnly: false, options: savedOptions });
    }
  });

  chrome.runtime.onMessage?.addListener((raw: unknown, sender) => {
    sessionSync.handleContentMessage(raw, sender?.tab?.id);
    if (raw && typeof raw === 'object') {
      if ((raw as { channel?: string }).channel === 'gcb:workbench-draft-handoff') {
        const handoff = raw as { tabId?: number; draftText?: string };
        const activeTabId = resolveActiveModelTabId();
        if (
          handoff.draftText &&
          (activeTabId === null || handoff.tabId === undefined || handoff.tabId === activeTabId)
        ) {
          if (typeof chrome !== 'undefined' && chrome.storage?.local?.remove) {
            chrome.storage.local.remove(WORKBENCH_HANDOFF_STORAGE_KEY, () => {});
          }
          applyIncomingDraftHandoff(handoff.draftText);
        }
        return false;
      }
      const mMsg = raw as Partial<ModelPickerChangedMessage>;
      if (mMsg.channel === 'gcb:model-picker-changed' && mMsg.modelPicker) {
        if (isLatestExternalConversation()) return false;
        const activeTabId = resolveActiveModelTabId();
        if (
          activeTabId !== null &&
          typeof sender?.tab?.id === 'number' &&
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
