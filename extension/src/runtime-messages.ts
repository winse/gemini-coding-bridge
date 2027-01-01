import {
  NativeSidebarActionKind,
  NativeSidebarActionResult,
} from './adapter/common/sidebar-conversations';
import type { AccountIdentity } from './adapter/common/account';
import type { DomHealthReport, PlatformSelectorOverridesMap } from './adapter/common/selector-health';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  ConversationTranscript,
  EditUserTurnResult,
  RetryLastTurnOptions,
  RetryLastTurnResult,
  SendReceipt,
  TextAttachmentPayload,
} from './adapter/common/types';
import { McpHubSnapshot, McpImportCandidate } from './mcp/catalog';
import type { FileLockDecisionAction } from './agent/file-lock';
import type { GeminiComposerToolsSnapshot } from './adapter/gemini/composer-tools';
import type { FlowBatchStatusSnapshot } from './adapter/flow/types';
import {
  DockAgentConfigSnapshot,
  HostHelloInfo,
  OutputFilterSnapshot,
  PermissionMode,
  SelectorOverridesSnapshot,
  WorkspaceFileSuggestItem,
  WorkspaceSummary,
} from './native/client';
import { SessionThreadSummary } from './storage/history-sync';
import { TaskCheckpoint } from './storage/indexeddb';
import {
  ApprovalPolicy,
  BridgePreferences,
  FollowUpBehavior,
  PersistedModelSelection,
  WebModelPlatform,
  WorkbenchModeScope,
} from './storage/preferences';
import { LocalProjectRecord } from './storage/projects';
import { NativeSidebarConversation } from './workbench/sidebar-model';

export const SIDEPANEL_PORT_NAME = 'gcb-sidepanel-ui-port';

export type InPageWorkbenchMode = 'hidden' | 'split' | 'full';

export interface ActiveTaskGuardState {
  active: boolean;
  conversationKey?: string;
  projectName?: string;
  round?: number;
  stateLabel?: string;
  runningSubagents?: number;
  hasPendingResult?: boolean;
}

export type ContentToBackgroundMessage = {
  channel: 'gcb:adapter-event';
  event: AdapterEvent;
};

export interface NavGuardConfirmedMessage {
  channel: 'gcb:nav-guard-confirmed';
  targetUrl: string | null;
  isNewChat: boolean;
}

export interface ModelPickerOptionInfo {
  label: string;
  description?: string;
  selected?: boolean;
  submenuParent?: string;
}

export interface ModelPickerSnapshot {
  currentLabel: string | null;
  options: ModelPickerOptionInfo[];
  /** Whether the underlying page model trigger is currently disabled (e.g. mid-stream). */
  triggerDisabled?: boolean;
  /** True when the active platform only exposes read-only model detection from page settings (e.g. AI Studio). */
  readOnly?: boolean;
  /** Optional raw model identifier extracted alongside display name (e.g. "gemini-4-neon"). */
  modelId?: string;
  /** Set by `selectModelOption` when the selection actually clicked & applied on the page. */
  applied?: boolean;
}

export interface ModelPickerChangedMessage {
  channel: 'gcb:model-picker-changed';
  modelPicker: ModelPickerSnapshot;
}

export interface WorkbenchModeChangedMessage {
  channel: 'gcb:workbench-mode-changed';
  mode: InPageWorkbenchMode;
}

export interface DomHealthReportMessage {
  channel: 'gcb:dom-health-report';
  report: DomHealthReport;
}

export interface ConversationOwnershipCheckMessage {
  channel: 'gcb:check-conversation-ownership';
  conversationKey: string;
  documentId: string;
  generating?: boolean;
  userTurnCount?: number;
  assistantTurnCount?: number;
  accountIdentity?: AccountIdentity;
}

export interface ConversationOwnershipCheckResponse {
  ok: boolean;
  conversationKey?: string;
  /**
   * True when the current tab conversation is NOT managed by GCB (external conversation)
   * and the tab does not have an active/paused bound-task mismatch.
   */
  isExternal?: boolean;
  /** True when the conversation is a known live or persisted GCB conversation (non-new). */
  isKnownGcbConversation?: boolean;
  error?: string;
}

export interface ComposerImageAttachment {
  id: string;
  name: string;
  mimeType: string;
  dataUrl: string;
  sizeBytes?: number;
  kind?: 'image' | 'document' | 'code' | 'audio' | 'video' | 'archive';
  uploadFileName?: string;
  sourcePath?: string;
}

export type BackgroundToContentMessage =
  | { channel: 'gcb:content-cmd'; cmd: 'getRuntimeInfo' }
  | { channel: 'gcb:content-cmd'; cmd: 'snapshot' }
  | { channel: 'gcb:content-cmd'; cmd: 'readTranscript'; maxTurns?: number }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'send' | 'sendWithModel';
      text: string;
      expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>;
      replaceDraft?: boolean;
      desiredModel?: PersistedModelSelection;
      attachment?: TextAttachmentPayload;
    }
  | { channel: 'gcb:content-cmd'; cmd: 'stopGeneration' }
  | { channel: 'gcb:content-cmd'; cmd: 'retryLastTurn'; options?: RetryLastTurnOptions }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'setWorkbenchMode';
      mode: InPageWorkbenchMode | 'toggle' | 'open';
      persist?: boolean;
    }
  | { channel: 'gcb:content-cmd'; cmd: 'getWorkbenchMode' }
  | { channel: 'gcb:content-cmd'; cmd: 'getAccountIdentity' }
  | { channel: 'gcb:content-cmd'; cmd: 'suppressLauncher'; suppressed: boolean }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'syncConversationOwnership';
      conversationKey: string;
      isExternal: boolean;
      allowAutoRestore?: boolean;
    }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'navigateConversation';
      conversationKey: string;
      url: string;
    }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'setNavigationGuard';
      guard: ActiveTaskGuardState;
    }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'getModelPicker';
      openMenu?: boolean;
    }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'selectModelOption';
      label: string;
      submenuParent?: string;
    }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'applyModelSelection';
      selection: PersistedModelSelection;
    }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'attachImages';
      images: ComposerImageAttachment[];
      preserveFocus?: boolean;
      uploadSettleTimeoutMs?: number;
    }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'inspectAttachedImages';
      waitForSettleMs?: number;
    }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'removeAttachedImages';
      removeAll?: boolean;
      names?: string[];
      indices?: number[];
      count?: number;
      preserveFocus?: boolean;
    }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'editUserTurn';
      originalText: string;
      newText: string;
      userTurnIndex: number;
      absoluteUserTurnIndex?: number;
      totalSentUserTurns?: number;
      isUniqueOriginalText?: boolean;
      prevUserText?: string;
      nextUserText?: string;
      domMessageKey?: string;
      targetSessionId?: string;
      targetRound?: number;
      targetRequestId?: string;
      expectedGcbSessionId?: string;
      knownGcbSessionIds?: string[];
      expectedGcbRound?: number;
      hydratedMentionContext?: string;
      desiredModel?: PersistedModelSelection;
      modelChanged?: boolean;
      images?: ComposerImageAttachment[];
      addedImages?: ComposerImageAttachment[];
      removedImageNames?: string[];
      imagesModified?: boolean;
    }
  | { channel: 'gcb:content-cmd'; cmd: 'getComposerTools'; openMenu?: boolean }
  | { channel: 'gcb:content-cmd'; cmd: 'toggleComposerTool'; toolIdOrLabel: string }
  | { channel: 'gcb:content-cmd'; cmd: 'clearComposerDraft' }
  | { channel: 'gcb:content-cmd'; cmd: 'getSidebarConversations' }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'sidebarAction';
      conversationKey: string;
      action: NativeSidebarActionKind;
      titleHint?: string;
      newTitle?: string;
    }
  | {
      channel: 'gcb:content-cmd';
      cmd: 'applySelectorOverrides';
      overrides: PlatformSelectorOverridesMap;
    }
  | { channel: 'gcb:content-cmd'; cmd: 'getDomHealth' };

export interface LiveTaskSummary {
  tabId: number;
  sessionId: string;
  accountKey?: string;
  platform: WebModelPlatform;
  conversationKey: string;
  route?: string;
  workspaceId: string;
  projectId?: string;
  projectName: string;
  title?: string;
  state: TaskCheckpoint['state'];
  round: number;
  currentActivity?: string | null;
  hasPendingApproval?: boolean;
  hasPendingFileLock?: boolean;
  hasPendingOutbound?: boolean;
  isAutoSending?: boolean;
  needsAttention?: boolean;
  /** V8 Dock external caller agent badge (e.g. 'Antigravity', 'Cursor', 'Codex'). */
  dockCallerAgent?: string;
  /** V8 Dock bound workspace root path. */
  dockWorkspaceRoot?: string;
  /** V8 Dock task ID. */
  dockTaskId?: string;
  /** V8 Dock conversation ID. */
  dockConvId?: string;
  /** V12 P2.3: True when a Dock task paused awaiting human Captcha / re-login / rate-limit resolution. */
  dockPausedNeedsHuman?: boolean;
  dockNeedsHumanKind?: 'captcha' | 'auth_expired' | 'rate_limit' | 'platform_blocked';
  dockNeedsHumanReason?: string;
  /** Epoch milliseconds when this live task originally started. */
  startedAtMs?: number;
  updatedAtMs: number;
}

export interface BridgeDashboardState {
  hostConnected: boolean;
  hostError: string | null;
  hostInfo: HostHelloInfo | null;
  outputFilter?: OutputFilterSnapshot | null;
  /** V12 P3.2: Hot selector overrides loaded by `gcb-host` from `~/.gcb/selector-overrides.json`. */
  selectorOverrides?: SelectorOverridesSnapshot | null;
  workspaces: WorkspaceSummary[];
  dockAgentStatus?: DockAgentConfigSnapshot | null;
  /** Multi-folder project definitions reconciled with currently authorized workspaces. */
  projects?: LocalProjectRecord[];
  preferences: BridgePreferences;
  mcpHub?: McpHubSnapshot;
  mcpImportCandidates?: McpImportCandidate[];
  activeTabGemini: {
    tabId: number;
    platform?: WebModelPlatform;
    conversationKey: string;
    conversationTitle?: string | null;
    documentId: string;
    generating: boolean;
    hasDraft: boolean;
    hasUnsentCurrentRoundDraft?: boolean;
    nativeConfirmationPending?: string | null;
    boundToCurrentTab?: boolean;
    /**
     * True when this tab currently displays an external conversation NOT created by the Workbench
     * (no Workbench checkpoint). External conversations are never synced or mutated by Workbench.
     */
    isExternalConversation?: boolean;
    /** V12 P3.2: Latest lightweight DOM selector health probe result for the active model tab. */
    domHealth?: DomHealthReport | null;
  } | null;
  /** Currently active tab ID in the focused browser window (may be a non-model page). */
  browserActiveTabId?: number | null;
  inPageWorkbenchMode?: InPageWorkbenchMode;
  /** Google account whose durable history database backs this view (per-account sessions). */
  account?: AccountIdentity | null;
  checkpoint: TaskCheckpoint | null;
  /** Live in-memory task sessions currently running or needing attention across all open tabs. */
  activeTasks?: LiveTaskSummary[];
  /** Compact list of remembered per-conversation checkpoints across Gemini / AI Studio tabs. */
  recentSessions?: SessionThreadSummary[];
  /** Compact metadata snapshot of conversations visible in the native Gemini / AI Studio sidebar. */
  sidebarConversations?: NativeSidebarConversation[];
  /** Google Flow batch status snapshot (populated only in Flow-enabled developer flavors). */
  flowBatchStatus?: FlowBatchStatusSnapshot | null;
}

export type SidePanelActionPayload =
  | { channel: 'gcb:ui-action'; action: 'getState' }
  | { channel: 'gcb:ui-action'; action: 'openSetupPage' }
  | { channel: 'gcb:ui-action'; action: 'openActivityPage' }
  | {
      channel: 'gcb:ui-action';
      action: 'openWorkbenchPage';
      mode?: InPageWorkbenchMode | 'toggle' | 'open';
      standalone?: boolean;
    }
  | {
      channel: 'gcb:ui-action';
      action: 'setInPageWorkbenchMode';
      mode: InPageWorkbenchMode | 'toggle' | 'open';
    }
  | { channel: 'gcb:ui-action'; action: 'bindCurrentTab' }
  | { channel: 'gcb:ui-action'; action: 'focusGeminiTab'; tabId?: number; platform?: WebModelPlatform }
  | { channel: 'gcb:ui-action'; action: 'failoverPlatform'; targetPlatform: WebModelPlatform }
  | {
      channel: 'gcb:ui-action';
      action: 'updateOutputFilter';
      patch: { enableBuiltinCompactor?: boolean; enableRtk?: boolean };
    }
  | {
      channel: 'gcb:ui-action';
      action: 'enqueueSteering';
      instruction: string;
      interrupt?: boolean;
      /** Images uploaded by the background right before the steering message is actually sent. */
      images?: ComposerImageAttachment[];
    }
  | {
      channel: 'gcb:ui-action';
      action: 'enqueueFollowUp';
      message: string;
      /** Stored with the queued item and uploaded right before it is sent. */
      images?: ComposerImageAttachment[];
    }
  | { channel: 'gcb:ui-action'; action: 'editQueuedFollowUp'; id: string; message: string }
  | { channel: 'gcb:ui-action'; action: 'deleteQueuedFollowUp'; id: string }
  | { channel: 'gcb:ui-action'; action: 'steerQueuedFollowUp'; id: string }
  | { channel: 'gcb:ui-action'; action: 'steerSubagent'; subagentId: string; instruction: string }
  | { channel: 'gcb:ui-action'; action: 'stopSubagent'; subagentId: string }
  | { channel: 'gcb:ui-action'; action: 'stopDockTask'; taskId: string }
  | { channel: 'gcb:ui-action'; action: 'takeOverDockTask'; taskId: string; tabId?: number }
  | { channel: 'gcb:ui-action'; action: 'resumeDockTask'; taskId: string }
  | { channel: 'gcb:ui-action'; action: 'applySubagentWorktree'; subagentId: string }
  | { channel: 'gcb:ui-action'; action: 'discardSubagentWorktree'; subagentId: string }
  | { channel: 'gcb:ui-action'; action: 'stopBackgroundJob'; jobId: string }
  | { channel: 'gcb:ui-action'; action: 'requestCompaction' }
  | { channel: 'gcb:ui-action'; action: 'restoreLatestCheckpoint'; confirmedCheckpointId?: string }
  | { channel: 'gcb:ui-action'; action: 'inspectRuntimeVersions' }
  | { channel: 'gcb:ui-action'; action: 'checkConnection'; reconnect?: boolean }
  | { channel: 'gcb:ui-action'; action: 'pickHostDir' }
  | { channel: 'gcb:ui-action'; action: 'setHostDir'; hostDir?: string | null; extensionId?: string }
  | { channel: 'gcb:ui-action'; action: 'reloadSelectorOverrides' }
  | { channel: 'gcb:ui-action'; action: 'openUsagePage' }
  | { channel: 'gcb:ui-action'; action: 'pickWorkspace'; allowSubdirectoryDispatch?: boolean }
  | { channel: 'gcb:ui-action'; action: 'updateWorkspaceOptions'; workspaceId: string; allowSubdirectoryDispatch: boolean }
  | { channel: 'gcb:ui-action'; action: 'installDockAgent'; target: string; chromeUserDataDir?: string; chromeProfileDirectory?: string; dryRun?: boolean }
  | { channel: 'gcb:ui-action'; action: 'pickFolderOnly' }
  | { channel: 'gcb:ui-action'; action: 'cancelUncommittedFolders'; workspaceIds: string[] }
  | {
      channel: 'gcb:ui-action';
      action: 'createProject';
      name: string;
      folderWorkspaceIds: string[];
      primaryWorkspaceId?: string;
      section?: string;
    }
  | {
      channel: 'gcb:ui-action';
      action: 'updateProject';
      projectId: string;
      name: string;
      folderWorkspaceIds: string[];
      primaryWorkspaceId: string;
      section?: string | null;
    }
  | { channel: 'gcb:ui-action'; action: 'selectProject'; projectId: string }
  | { channel: 'gcb:ui-action'; action: 'selectWorkspace'; workspaceId: string }
  | { channel: 'gcb:ui-action'; action: 'revokeWorkspace'; workspaceId: string }
  | {
      channel: 'gcb:ui-action';
      action: 'deleteProject';
      projectKey: string;
      projectId?: string | null;
      workspaceId?: string | null;
      removeLocalSessions?: boolean;
    }
  | { channel: 'gcb:ui-action'; action: 'refreshMcpHub' }
  | { channel: 'gcb:ui-action'; action: 'scanMcpImports' }
  | { channel: 'gcb:ui-action'; action: 'importMcpJson'; jsonText: string }
  | { channel: 'gcb:ui-action'; action: 'toggleMcpServer'; serverId: string; enabled: boolean }
  | { channel: 'gcb:ui-action'; action: 'removeMcpServer'; serverId: string }
  | {
      channel: 'gcb:ui-action';
      action: 'updateMcpToolPolicy';
      serverId: string;
      toolName: string;
      enabled?: boolean;
      readOnlyOverride?: boolean;
    }
  | { channel: 'gcb:ui-action'; action: 'setProjectMcpTrust'; workspaceId: string; trusted: boolean }
  | {
      channel: 'gcb:ui-action';
      action: 'updatePreferences';
      patch: {
        mode?: PermissionMode;
        approvalPolicy?: ApprovalPolicy;
        followUpBehavior?: FollowUpBehavior;
        workbenchModeScope?: WorkbenchModeScope;
        showInPageMinimizeButton?: boolean;
        showSidebarAccountEmail?: boolean;
        autoSend?: boolean;
        agentAllowedCommands?: string[];
        selectedWorkspaceId?: string | null;
        maxConcurrentWorkers?: number;
        preferredPlatform?: WebModelPlatform;
        aiTimeoutMs?: number;
        aiTimeoutMaxRetries?: number;
        selectedModelByPlatform?: BridgePreferences['selectedModelByPlatform'];
        dockEnabled?: boolean;
        dockDefaultPlatform?: WebModelPlatform;
        dockMaxConcurrentSlots?: number;
        dockAutoApproveSafeEdits?: boolean;
        compactNativePageHistory?: boolean;
        largePayloadAsAttachment?: boolean;
        bootstrapIncludeTree?: boolean;
        bootstrapIncludeGitStatus?: boolean;
        bootstrapIncludeProjectInstructions?: boolean;
        bootstrapIncludeGlobalLessons?: boolean;
        bootstrapIncludeLessonDisciplineRule?: boolean;
        bootstrapIncludeMcpTools?: boolean;
        browserControlEnabled?: boolean;
      };
    }
  | {
      channel: 'gcb:ui-action';
      action: 'startTask';
      userTask: string;
      forceNewSession?: boolean;
      images?: ComposerImageAttachment[];
      modelLabel?: string;
    }
  | {
      channel: 'gcb:ui-action';
      action: 'continueTask';
      userMessage: string;
      sendImmediately?: boolean;
      modelLabel?: string;
    }
  | {
      channel: 'gcb:ui-action';
      action: 'recordModelSwitch';
      fromModel?: string;
      toModel: string;
    }
  | {
      channel: 'gcb:ui-action';
      action: 'editAndRerunMessage';
      originalText: string;
      newText: string;
      userTurnIndex: number;
      messageId?: string;
      domMessageKey?: string;
      images?: ComposerImageAttachment[];
      addedImages?: ComposerImageAttachment[];
      removedImageNames?: string[];
      imagesModified?: boolean;
      modelSelection?: PersistedModelSelection;
      modelChanged?: boolean;
      previousModelLabel?: string;
    }
  | {
      channel: 'gcb:ui-action';
      action: 'resetSession';
      /** Open a fresh parallel model tab without stopping the current task. */
      openInNewTab?: boolean;
      /** Force in-place reset on the current tab (e.g. native New Chat navigation sync). */
      forceInPlace?: boolean;
      workspaceId?: string;
      projectId?: string;
      platform?: WebModelPlatform;
    }
  | {
      channel: 'gcb:ui-action';
      action: 'switchConversation';
      platform: WebModelPlatform;
      conversationKey: string;
      route?: string;
      /** Explicit live tabId when switching directly to a running tab (including `conv:new`). */
      sessionTabId?: number;
      /** Always open the conversation in a fresh foreground browser tab without reusing existing/current tabs. */
      openInNewTab?: boolean;
    }
  | {
      channel: 'gcb:ui-action';
      action: 'renameSession';
      platform: WebModelPlatform;
      conversationKey: string;
      newTitle: string;
      titleHint?: string;
      syncNative?: boolean;
    }
  | {
      channel: 'gcb:ui-action';
      action: 'deleteSession';
      platform: WebModelPlatform;
      conversationKey: string;
      titleHint?: string;
      deleteNative?: boolean;
    }
  | {
      channel: 'gcb:ui-action';
      action: 'nativeSidebarAction';
      platform: WebModelPlatform;
      conversationKey: string;
      sidebarAction: NativeSidebarActionKind;
      titleHint?: string;
      newTitle?: string;
    }
  | { channel: 'gcb:ui-action'; action: 'confirmSend'; enableAutoSend?: boolean }
  | { channel: 'gcb:ui-action'; action: 'sendProtocolReminder' }
  | {
      channel: 'gcb:ui-action';
      action: 'decideApproval';
      decision: 'allow_once' | 'allow_session' | 'reject';
      setApprovalPolicy?: ApprovalPolicy;
    }
  | {
      channel: 'gcb:ui-action';
      action: 'resolveFileLock';
      decision: FileLockDecisionAction;
    }
  | { channel: 'gcb:ui-action'; action: 'pause' }
  | { channel: 'gcb:ui-action'; action: 'resume'; navigateToBound?: boolean }
  | { channel: 'gcb:ui-action'; action: 'stop' }
  | {
      channel: 'gcb:ui-action';
      action: 'suggestWorkspaceFiles';
      query: string;
      workspaceIds?: string[];
      limit?: number;
      includeDirs?: boolean;
    }
  | {
      channel: 'gcb:ui-action';
      action: 'readWorkspaceAttachment';
      workspaceId: string;
      relativePath: string;
    }
  | { channel: 'gcb:ui-action'; action: 'exportLogs' }
  | { channel: 'gcb:ui-action'; action: 'clearLogs' }
  | { channel: 'gcb:ui-action'; action: 'pauseFlowBatch'; projectId?: string }
  | { channel: 'gcb:ui-action'; action: 'resumeFlowBatch'; projectId?: string }
  | { channel: 'gcb:ui-action'; action: 'focusFlowTab' }
  | { channel: 'gcb:ui-action'; action: 'reInspectFlow' };

export type SidePanelActionMessage = SidePanelActionPayload & {
  /** Optional explicit model tab target used by standalone Workbench, Side Panel, and Activity pages. */
  targetTabId?: number;
};

export type ContentCommandResponse =
  | { ok: true; runtimeInfo: import('./build-info').ComponentRuntimeInfo }
  | { ok: true; snapshot: ConversationSnapshot }
  | { ok: true; transcript: ConversationTranscript }
  | { ok: true; receipt: SendReceipt }
  | { ok: true; mode: InPageWorkbenchMode }
  | { ok: true; method: 'spa' | 'reload' }
  | { ok: true; modelPicker: ModelPickerSnapshot }
  | { ok: true; attachedCount: number; method: 'paste' | 'file-input' | 'drop' }
  | { ok: true; previewCount: number; busy: boolean }
  | { ok: true; removedCount: number; remainingCount: number }
  | ({ ok: true } & EditUserTurnResult)
  | { ok: true; retryResult: RetryLastTurnResult }
  | { ok: true; conversations: NativeSidebarConversation[]; activeTitle?: string | null }
  | ({ ok: true } & NativeSidebarActionResult)
  | { ok: true; composerTools: GeminiComposerToolsSnapshot }
  | { ok: true; domHealth: DomHealthReport }
  | { ok: true }
  | { ok: false; error: string };

/**
 * Restricted, read-only / tab-scoped bridge channel exclusively for trusted top-frame
 * model-page content script (`page.content.ts`).
 * Never exposes mutating shell/file tools or privileged `gcb:ui-action` operations.
 */
export type ComposerBridgeMessage =
  | { channel: 'gcb:composer-bridge'; action: 'getContext' }
  | { channel: 'gcb:composer-bridge'; action: 'selectWorkspace'; workspaceId: string }
  | {
      channel: 'gcb:composer-bridge';
      action: 'suggestFiles';
      query: string;
      workspaceId?: string;
      limit?: number;
      includeDirs?: boolean;
    }
  | {
      channel: 'gcb:composer-bridge';
      action: 'hydrateMentionAttachment';
      workspaceId?: string;
      relativePath: string;
      startLine?: number;
      endLine?: number;
    }
  | {
      channel: 'gcb:composer-bridge';
      action: 'handoffToWorkbench';
      draftText: string;
      workspaceId?: string;
    };

export interface ComposerBridgeContextSnapshot {
  hostConnected: boolean;
  selectedWorkspaceId: string | null;
  selectedProjectName: string | null;
  isMultiFolder: boolean;
  workspaces: Array<{
    workspaceId: string;
    name: string;
    displayHint: string;
  }>;
}

export type ComposerBridgeResponse =
  | { ok: true; context: ComposerBridgeContextSnapshot }
  | { ok: true; items: WorkspaceFileSuggestItem[]; isMultiFolder: boolean }
  | { ok: true; attachment: ComposerImageAttachment }
  | { ok: true; handedOff: boolean }
  | { ok: false; error: string };
