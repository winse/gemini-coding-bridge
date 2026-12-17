import { formatDurationMs } from '../../src/activity/model';
import {
  buildCheckpointHandoffPrompt,
  isSessionDegraded,
} from '../../src/agent/loop';
import {
  FileLockDecisionAction,
  formatLockDisplayPath,
  groupFileLocksByOwner,
  ResolveFileLockResult,
} from '../../src/agent/file-lock';
import { collapseRepeatedStatusText } from '../../src/adapter/common/display';
import type { NativeSidebarActionKind } from '../../src/adapter/common/sidebar-conversations';
import {
  APPROVAL_POLICY_OPTIONS,
  buildApprovalCardModel,
  extractSignificantRisks,
  getApprovalPolicyMeta,
} from '../../src/approval/policy-view';
import {
  DEFAULT_WEB_MODEL_PLATFORM,
  formatPlatformConversationShortId,
  getPlatformDescriptor,
  listPlatformDescriptors,
  normalizePlatformId,
} from '../../src/platform/registry';
import { PermissionMode, WorkspaceSummary } from '../../src/native/client';
import { isRefusalPauseReason } from '../../src/protocol/prompt';
import { SubagentRoleName } from '../../src/protocol/schemas';
import {
  extractStreamingGcbPreview,
  filterStreamingGcbFence,
  stripRenderedGcbBlocks,
} from '../../src/protocol/streaming-filter';
import {
  BridgeDashboardState,
  ComposerImageAttachment,
  InPageWorkbenchMode,
} from '../../src/runtime-messages';
import {
  deriveTurnFeedback,
  isAutoSendingCheckpoint,
  resolveCheckpointStatusVisual,
  resolveTaskStatusVisual,
  TaskStatusTone,
} from '../../src/sidepanel/feedback-model';
import {
  ActivityLogEntry,
  BackgroundJobRecord,
  ChatMessage,
  QueuedFollowUpMessage,
  SubagentRunStatus,
  SubagentSummaryRecord,
  TaskCheckpoint,
  ToolCallCardItem,
} from '../../src/storage/indexeddb';
import {
  ApprovalPolicy,
  clampConcurrency,
  FollowUpBehavior,
  MAX_WORKER_CONCURRENCY,
  MIN_WORKER_CONCURRENCY,
  normalizeWorkbenchModeScope,
  WebModelPlatform,
  WorkbenchModeScope,
} from '../../src/storage/preferences';
import { LocalProjectRecord } from '../../src/storage/projects';
import {
  createGeminiThinkingLoader,
  createWorkbenchIcon,
  WorkbenchIconName,
} from '../../src/workbench/icons';
import {
  buildSaveToGlobalLessonsPrompt,
  buildSaveToProjectAgentsPrompt,
  ConversationLessonSuggestion,
  detectConversationLessonSuggestion,
  LessonSaveTarget,
} from '../../src/workbench/lesson-suggestion';
import { renderSafeMarkdown } from '../../src/workbench/markdown';
import {
  buildOptimisticChatMessage,
  isOptimisticChatMessageId,
  OPTIMISTIC_CHAT_MSG_PREFIX,
  OptimisticPendingSend,
  OptimisticSendKind,
  reconcileOptimisticSends,
} from '../../src/workbench/optimistic-send';
import { openProjectModal, ProjectModalHandle } from '../../src/workbench/project-modal';
import {
  buildProcessNarrativeUnits,
  canContinueConversationThread,
  classifyCollapsedAssistantReply,
  classifyToolActivity,
  CollapsedAssistantReplyInfo,
  extractTurnArtifactLinks,
  formatActivityGroupSummary,
  formatActivityItemPreview,
  formatSubagentInlineSummary,
  formatWorkedToggleLabel,
  getTurnWalkthroughMeta,
  groupChatTimelineSegments,
  isCompactReceiptText,
  isLongUserPrompt,
  ToolActivityCategory,
  TurnArtifactLink,
} from '../../src/workbench/timeline';
import {
  clampResizedPaneWidth,
  HIDE_LEFT_BREAKPOINT_PX,
  loadPaneWidthsAsync,
  loadPaneWidthsSync,
  MIN_LEFT_PANE_WIDTH_PX,
  MIN_RIGHT_PANE_WIDTH_PX,
  PersistedPaneWidths,
  resolveEffectivePaneWidths,
  savePaneWidths,
  WorkbenchPaneSide,
} from '../../src/workbench/pane-layout';
import {
  buildConversationShareUrl,
  buildSidebarTreeModel,
  DEFAULT_VISIBLE_SESSIONS_PER_PROJECT,
  formatSessionUpdatedLabel,
  normalizeProjectKey,
  SidebarProjectGroup,
  SidebarSessionItem,
} from '../../src/workbench/sidebar-model';
import {
  autoResizeTextarea,
  COMPOSER_TEXTAREA_MAX_HEIGHT_PX,
  COMPOSER_TEXTAREA_MIN_HEIGHT_PX,
} from '../../src/workbench/textarea-autosize';
import {
  PIN_TOP_OFFSET_PX,
  readPinnedPromptFromStream,
} from '../../src/workbench/pinned-prompt';
import { createWorkbenchShareCaptureController } from '../../src/workbench/share-capture-overlay';
import {
  hashChatMessage,
  hashStringFast,
  hashSubagentForStream,
  KeyedChildDescriptor,
  KeyedNodeEntry,
  reconcileKeyedChildren,
} from '../../src/workbench/stream-reconcile';
import {
  loadWorkbenchUiStateAsync,
  loadWorkbenchUiStateSync,
  parsePersistedWorkbenchUiState,
  PersistedWorkbenchUiState,
  saveWorkbenchUiState,
  SidebarOrganizeMode,
  SidebarSortMode,
  WORKBENCH_UI_STATE_STORAGE_KEY,
  WorkbenchRightTab,
} from '../../src/workbench/workbench-state';

export interface WorkbenchController {
  openSetupPage(): Promise<void>;
  openActivityPage(): Promise<void>;
  focusGeminiTab(tabId?: number, platform?: WebModelPlatform): Promise<void>;
  setInPageWorkbenchMode?(mode: InPageWorkbenchMode | 'toggle' | 'open'): Promise<void>;
  bindCurrentTab?(): Promise<void>;
  failoverPlatform?(targetPlatform: WebModelPlatform): Promise<void>;
  updateOutputFilter?(patch: {
    enableBuiltinCompactor?: boolean;
    enableRtk?: boolean;
  }): Promise<void>;
  sendProtocolReminder?(): Promise<void>;
  refreshMcpHub?(): Promise<void>;
  scanMcpImports?(): Promise<void>;
  importMcpJson?(jsonText: string): Promise<void>;
  toggleMcpServer?(serverId: string, enabled: boolean): Promise<void>;
  removeMcpServer?(serverId: string): Promise<void>;
  updateMcpToolPolicy?(params: {
    serverId: string;
    toolName: string;
    enabled?: boolean;
    readOnlyOverride?: boolean;
  }): Promise<void>;
  setProjectMcpTrust?(workspaceId: string, trusted: boolean): Promise<void>;
  pickWorkspace(): Promise<void>;
  pickFolderOnly?(): Promise<{ workspace: WorkspaceSummary; alreadyAuthorized: boolean }>;
  cancelUncommittedFolders?(workspaceIds: string[]): Promise<void>;
  createProject?(params: {
    name: string;
    folderWorkspaceIds: string[];
    primaryWorkspaceId?: string;
    section?: string;
  }): Promise<LocalProjectRecord | void>;
  updateProject?(params: {
    projectId: string;
    name: string;
    folderWorkspaceIds: string[];
    primaryWorkspaceId: string;
    section?: string | null;
  }): Promise<LocalProjectRecord | void>;
  selectProject?(projectId: string): Promise<void>;
  selectWorkspace(workspaceId: string): Promise<void>;
  revokeWorkspace?(workspaceId: string): Promise<void>;
  deleteProject?(params: {
    projectKey: string;
    projectId?: string | null;
    workspaceId?: string | null;
    removeLocalSessions?: boolean;
  }): Promise<{
    revokedWorkspace?: boolean;
    deletedSessionKeys?: string[];
    deletedCheckpointCount?: number;
  } | void>;
  updatePreferences(patch: {
    mode?: PermissionMode;
    approvalPolicy?: ApprovalPolicy;
    followUpBehavior?: FollowUpBehavior;
    workbenchModeScope?: WorkbenchModeScope;
    compactNativePageHistory?: boolean;
    autoSend?: boolean;
    maxConcurrentWorkers?: number;
    preferredPlatform?: WebModelPlatform;
    aiTimeoutMs?: number;
    aiTimeoutMaxRetries?: number;
    bootstrapIncludeGlobalLessons?: boolean;
    bootstrapIncludeLessonDisciplineRule?: boolean;
  }): Promise<void>;
  startTask(userTask: string): Promise<void>;
  continueTask?(userMessage: string, sendImmediately?: boolean): Promise<void>;
  resetSession?(opts?: {
    workspaceId?: string;
    projectId?: string;
    openInNewTab?: boolean;
    forceInPlace?: boolean;
  }): Promise<{ openedNewTab?: boolean } | void>;
  switchConversation?(params: {
    platform: WebModelPlatform;
    conversationKey: string;
    route?: string;
    sessionTabId?: number;
    openInNewTab?: boolean;
  }): Promise<{
    openedNewTab?: boolean;
    switchedTab?: boolean;
  } | void>;
  renameSession?(params: {
    platform: WebModelPlatform;
    conversationKey: string;
    newTitle: string;
    titleHint?: string;
    syncNative?: boolean;
  }): Promise<{ syncedNative: boolean; reason?: string } | void>;
  deleteSession?(params: {
    platform: WebModelPlatform;
    conversationKey: string;
    titleHint?: string;
    deleteNative?: boolean;
  }): Promise<{ syncedNative: boolean } | void>;
  nativeSidebarAction?(params: {
    platform: WebModelPlatform;
    conversationKey: string;
    action: NativeSidebarActionKind;
    titleHint?: string;
    newTitle?: string;
  }): Promise<{ syncedNative: boolean; reason?: string } | void>;
  enqueueSteering(instruction: string): Promise<void>;
  steerNow?(
    instruction: string,
  ): Promise<'subagent' | 'interrupted' | 'injected' | 'continued' | 'noop' | void>;
  enqueueFollowUp?(message: string): Promise<void>;
  deleteQueuedFollowUp?(id: string): Promise<void>;
  restoreComposerImages?(images: ComposerImageAttachment[]): void;
  steerQueuedFollowUp?(
    id: string,
  ): Promise<'subagent' | 'interrupted' | 'injected' | 'continued' | 'noop' | void>;
  steerSubagent?(subagentId: string, instruction: string): Promise<void>;
  stopSubagent?(subagentId: string): Promise<void>;
  applySubagentWorktree?(subagentId: string): Promise<string[]>;
  discardSubagentWorktree?(subagentId: string): Promise<void>;
  stopBackgroundJob?(jobId: string): Promise<void>;
  confirmSend(opts?: { enableAutoSend?: boolean }): Promise<void>;
  decideApproval(
    decision: 'allow_once' | 'reject',
    opts?: { setApprovalPolicy?: ApprovalPolicy },
  ): Promise<void>;
  resolveFileLock?(decision: FileLockDecisionAction): Promise<ResolveFileLockResult | void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<void>;
  requestCompaction(): Promise<string>;
  restoreLatestCheckpoint(): Promise<string[]>;
}

type RightTab = WorkbenchRightTab;

interface ComposerModeOption {
  id: PermissionMode;
  label: string;
  hint: string;
  description: string;
  icon: WorkbenchIconName;
}

const COMPOSER_MODE_OPTIONS: readonly ComposerModeOption[] = [
  {
    id: 'agent',
    label: 'Agent',
    hint: '自主代理',
    description: '自主读取、编辑代码并按策略执行本地命令与子代理',
    icon: 'infinity',
  },
  {
    id: 'edit',
    label: 'Edit',
    hint: '编辑模式',
    description: '读取代码并按审批策略修改工作区文件',
    icon: 'pencil',
  },
  {
    id: 'ask',
    label: 'Ask',
    hint: '只读问答',
    description: '仅只读检索与问答分析，不修改文件或执行命令',
    icon: 'message-square',
  },
];

function getComposerModeOption(mode: PermissionMode): ComposerModeOption {
  return (
    COMPOSER_MODE_OPTIONS.find((opt) => opt.id === mode) ?? COMPOSER_MODE_OPTIONS[1]!
  );
}

const ROLE_LABELS: Record<SubagentRoleName, string> = {
  explore: 'explore',
  verifier: 'verifier',
  coder: 'coder',
  reviewer: 'reviewer',
};

function formatSubagentStatus(status: SubagentRunStatus): {
  label: string;
  dotClass: string;
  badgeClass: string;
} {
  switch (status) {
    case 'running':
      return { label: '运行中', dotClass: 'wb-dot dot-running pulse', badgeClass: 'wb-status-tag active' };
    case 'waiting_approval':
      return { label: '待审批', dotClass: 'wb-dot dot-warn pulse', badgeClass: 'wb-status-tag warn' };
    case 'completed':
      return { label: '已完成', dotClass: 'wb-dot dot-ok', badgeClass: 'wb-status-tag ok' };
    case 'queued':
      return { label: '排队中', dotClass: 'wb-dot', badgeClass: 'wb-status-tag' };
    case 'paused':
      return { label: '已暂停', dotClass: 'wb-dot dot-warn', badgeClass: 'wb-status-tag warn' };
    case 'failed':
      return { label: '失败', dotClass: 'wb-dot dot-err', badgeClass: 'wb-status-tag err' };
    case 'stopped':
      return { label: '已终止', dotClass: 'wb-dot', badgeClass: 'wb-status-tag' };
  }
}

/**
 * V5 Primary 3-Pane AI Coding Workbench (`workbench.html`).
 * Pure native DOM (`createElement` + `textContent` only — zero `innerHTML`).
 * Studio-grade restrained neutral light aesthetic inspired by Codex Desktop & Antigravity.
 * Features:
 * - Left: Workspace picker & session threads
 * - Center: Clean Markdown chat stream (raw GCB protocol stripped), Smart Sticky Scroll,
 *   Chain-Folded read-only tools, Collapsible Parallel/Chain Subagent Group cards,
 *   Consolidated Subagent/Root Approval cards, Protocol Drift 1-Click Reset & Gemini ⇄ AI Studio Live Failover,
 *   IME-safe Composer with `@subagent` direct steer
 * - Right: Parallel Subagent Fleet & Background Job Inspector, Local MCP Hub, Diff Review + Rollback,
 *   Terminal/Call Output (full uncompacted local buffer), and Round Progress + Output Compactor / RTK + /compact Handoff
 */
export interface MountWorkbenchOptions {
  embedded?: boolean;
}

export function mountWorkbenchApp(
  root: HTMLElement,
  controller: WorkbenchController,
  options: MountWorkbenchOptions = {},
) {
  const isEmbedded = Boolean(options.embedded);
  let state: BridgeDashboardState | null = null;
  let persistedUi: PersistedWorkbenchUiState = loadWorkbenchUiStateSync();
  let hasLocalUiStateMutation = false;

  const initialInPageBucket: 'full' | 'split' =
    isEmbedded && persistedUi.lastInPageMode === 'split' ? 'split' : 'full';
  let showLeft =
    initialInPageBucket === 'split'
      ? (persistedUi.splitShowLeft ?? persistedUi.showLeft ?? true)
      : (persistedUi.showLeft ?? true);
  let showRight =
    initialInPageBucket === 'split'
      ? (persistedUi.splitShowRight ?? persistedUi.showRight ?? true)
      : (persistedUi.showRight ?? true);
  let leftOverlayOpen = false;
  let wasLeftOverlayActive = false;
  let leftOverlayEnterTimer: ReturnType<typeof setTimeout> | null = null;
  let persistentLayoutEl: HTMLElement | null = null;
  let persistentLeftPaneEl: HTMLElement | null = null;
  let persistentLeftResizerEl: HTMLElement | null = null;
  let persistentCenterPaneEl: HTMLElement | null = null;
  let persistentTopbarEl: HTMLElement | null = null;
  let persistentStreamWrapEl: HTMLElement | null = null;
  let persistentStreamEl: HTMLElement | null = null;
  let persistentStreamInnerEl: HTMLElement | null = null;
  let persistentScrollBtnEl: HTMLButtonElement | null = null;
  let persistentPinnedPromptRailEl: HTMLElement | null = null;
  let persistentPinnedPromptBubbleEl: HTMLElement | null = null;
  let persistentPinnedPromptContentEl: HTMLElement | null = null;
  let persistentPinnedPromptAttachEl: HTMLElement | null = null;
  let persistentPinnedPromptToggleBtnEl: HTMLButtonElement | null = null;
  let persistentPinnedPromptToggleLabelEl: HTMLElement | null = null;
  let persistentPinnedPromptToggleChevronEl: SVGSVGElement | null = null;
  let persistentHandoffLampRailEl: HTMLElement | null = null;
  let persistentHandoffLampBtnEl: HTMLButtonElement | null = null;
  let persistentComposerWrapEl: HTMLElement | null = null;
  let persistentTextareaEl: HTMLTextAreaElement | null = null;
  let persistentComposerActionSync: (() => void) | null = null;
  let persistentComposerResize: (() => void) | null = null;
  let persistentRightResizerEl: HTMLElement | null = null;
  let persistentRightPaneEl: HTMLElement | null = null;
  let persistentRightHeaderEl: HTMLElement | null = null;
  let persistentRightTabsEl: HTMLElement | null = null;
  let persistentRightBodyEl: HTMLElement | null = null;
  let persistentLeftBackdropEl: HTMLElement | null = null;
  let persistentToastEl: HTMLElement | null = null;
  let lastLeftPaneSignature: string | null = null;
  let lastTopbarSignature: string | null = null;
  let lastComposerSignature: string | null = null;
  let lastRightHeaderSignature: string | null = null;
  let lastRightBodySignature: string | null = null;
  let lastRightBodyViewKey: string | null = null;
  let lastAppliedPaneWidthKey: string | null = null;
  const streamNodeCache = new Map<string, KeyedNodeEntry>();
  const sanitizeProseCache = new Map<string, string>();
  const pendingUserBubbleChecks: Array<{
    content: HTMLElement;
    toggleBtn: HTMLButtonElement;
    bubble: HTMLElement;
  }> = [];
  let userBubbleCheckScheduled = false;
  let streamScrollingTimer: ReturnType<typeof setTimeout> | null = null;
  let latestIsActiveRun = false;
  let lastLeftAutoCollapsed =
    (window.innerWidth || document.documentElement?.clientWidth || 1280) <= HIDE_LEFT_BREAKPOINT_PX;

  function clearLeftOverlayEntering(layoutEl: HTMLElement | null = persistentLayoutEl): void {
    if (leftOverlayEnterTimer !== null) {
      clearTimeout(leftOverlayEnterTimer);
      leftOverlayEnterTimer = null;
    }
    layoutEl?.classList.remove('left-overlay-entering');
  }
  let savedPaneWidths: PersistedPaneWidths = loadPaneWidthsSync();
  let hasLocalPaneWidthMutation = false;
  let pendingRenderAfterResize = false;
  let wasConnected = root.isConnected;
  let lastHandledResizeEvent: Event | null = null;
  let activeResize: {
    side: WorkbenchPaneSide;
    pointerId: number;
    startX: number;
    startWidthPx: number;
    containerWidth: number;
    otherVisibleWidthPx: number;
    otherWasShrunk: boolean;
    moved: boolean;
    layout: HTMLElement;
    handle: HTMLElement;
  } | null = null;
  let rightTab: RightTab = persistedUi.rightTab ?? 'diff';
  let collapsedProjects = new Set<string>(persistedUi.collapsedProjects ?? []);
  let expandedMoreProjects = new Set<string>(persistedUi.expandedMoreProjects ?? []);
  let pinnedProjects = new Set<string>(persistedUi.pinnedProjects ?? []);
  let pinnedOverrides: Record<string, boolean> = { ...(persistedUi.pinnedOverrides ?? {}) };
  let unreadOverrides: Record<string, boolean> = { ...(persistedUi.unreadOverrides ?? {}) };
  let archivedSessions = new Set<string>(persistedUi.archivedSessions ?? []);
  let customTitles: Record<string, string> = { ...(persistedUi.customTitles ?? {}) };
  let showArchivedSessions = Boolean(persistedUi.showArchivedSessions);
  let sidebarOrganize: SidebarOrganizeMode = persistedUi.sidebarOrganize ?? 'project';
  let sidebarSort: SidebarSortMode = persistedUi.sidebarSort ?? 'recent';
  let projectOrder: string[] = [...(persistedUi.projectOrder ?? [])];
  let sessionOrder: string[] = [...(persistedUi.sessionOrder ?? [])];
  let projectSections: string[] = [...(persistedUi.projectSections ?? [])];
  let projectSectionMap: Record<string, string> = { ...(persistedUi.projectSectionMap ?? {}) };
  let composerIntroPlaceholderUsed = Boolean(persistedUi.composerIntroPlaceholderUsed);
  let expandedChains = new Set<string>();
  let expandedProcessGroups = new Set<string>();
  let expandedUserMsgs = new Set<string>();
  let expandedDriftReplies = new Set<string>();
  let expandedSubagentInline = new Set<string>();
  let collapsedSubagentGroups = new Set<string>();
  let selectedLogIdx: number | null = null;
  let selectedSubagentId: string | null = null;
  let subagentSteerDraft = '';
  type FleetJumpTarget =
    | { kind: 'job'; jobId: string }
    | { kind: 'subagent'; subagentId: string }
    | { kind: 'fleet_overview' };
  let pendingFleetJump: { target: FleetJumpTarget; smooth: boolean } | null = null;
  let activeFleetJumpLanding: { target: FleetJumpTarget; expiresAtMs: number } | null = null;
  let highlightedFleetKey: string | null = null;
  let highlightedFleetTimer: ReturnType<typeof setTimeout> | null = null;
  let expandedMcpServers = new Set<string>();
  let mcpJsonDraft = '';
  let showMcpAddForm = false;
  let draftText = '';
  let attachedImageCount = 0;
  let voiceDictating = false;
  let voiceHasInterim = false;
  let optimisticSendSeq = 0;
  let optimisticSends: OptimisticPendingSend[] = [];
  let activeRunSubmitInFlight = 0;
  let primarySendInFlight = false;
  let stickyBottom = true;
  let showScrollBtn = false;
  let lastStickySessionKey: string | null = null;
  let activeStreamEl: HTMLElement | null = null;
  let activeScrollBtnEl: HTMLElement | null = null;
  let lastStreamScrollTop = 0;
  let isProgrammaticStreamScroll = false;
  let streamResizeObserver: ResizeObserver | null = null;
  let streamMutationObserver: MutationObserver | null = null;
  let streamPinRafId: number | null = null;
  let pinnedPromptKey: string | null = null;
  let pinnedPromptRawText = '';
  let pinnedPromptLastSig: string | null = null;
  let pinnedPromptLastPushPx: number | null = null;
  let pinnedPromptExpanded = false;
  let pinnedPromptCollapsible = false;
  let pinnedPromptTargetEl: HTMLElement | null = null;
  let pinnedPromptSyncQueued = false;
  let pinnedPromptOverflowQueued = false;
  let pinnedJumpHighlightEl: HTMLElement | null = null;
  let pinnedJumpHighlightTimer: ReturnType<typeof setTimeout> | null = null;
  let compactionText: string | null = null;
  const shareCaptureController = createWorkbenchShareCaptureController();

  function clearPinnedJumpHighlight(): void {
    if (pinnedJumpHighlightTimer !== null) {
      clearTimeout(pinnedJumpHighlightTimer);
      pinnedJumpHighlightTimer = null;
    }
    if (pinnedJumpHighlightEl) {
      pinnedJumpHighlightEl.classList.remove('is-jump-highlight');
      pinnedJumpHighlightEl = null;
    }
  }

  function applyPinnedBubbleCollapseClasses(): void {
    const rail = persistentPinnedPromptRailEl;
    const bubble = persistentPinnedPromptBubbleEl;
    const content = persistentPinnedPromptContentEl;
    const toggleBtn = persistentPinnedPromptToggleBtnEl;
    const toggleLabel = persistentPinnedPromptToggleLabelEl;
    const chevron = persistentPinnedPromptToggleChevronEl;
    const isExpanded = !pinnedPromptCollapsible || pinnedPromptExpanded;

    if (rail) {
      rail.classList.toggle('is-expanded', pinnedPromptCollapsible && pinnedPromptExpanded);
    }
    if (bubble) {
      bubble.classList.toggle('is-collapsible', pinnedPromptCollapsible);
      bubble.classList.toggle('is-expanded', isExpanded);
      bubble.classList.toggle('is-collapsed', !isExpanded);
    }
    if (content) {
      content.classList.toggle('is-clamped', !isExpanded);
      content.classList.toggle('is-expanded-scroll', pinnedPromptCollapsible && pinnedPromptExpanded);
      if (!pinnedPromptExpanded) {
        content.scrollTop = 0;
      }
    }
    if (toggleBtn) {
      toggleBtn.hidden = !pinnedPromptCollapsible;
      toggleBtn.setAttribute('aria-expanded', String(isExpanded));
    }
    if (toggleLabel) {
      toggleLabel.textContent = pinnedPromptExpanded ? '收起' : '展开更多';
    }
    if (chevron) {
      chevron.classList.toggle('rotated', pinnedPromptExpanded);
    }
  }

  function setPinnedPromptExpanded(expanded: boolean): void {
    pinnedPromptExpanded = Boolean(expanded && pinnedPromptCollapsible);
    applyPinnedBubbleCollapseClasses();
  }

  function schedulePinnedPromptOverflowCheck(): void {
    if (pinnedPromptOverflowQueued) return;
    pinnedPromptOverflowQueued = true;
    queueMicrotask(() => {
      pinnedPromptOverflowQueued = false;
      const rail = persistentPinnedPromptRailEl;
      const content = persistentPinnedPromptContentEl;
      if (!rail || rail.hidden || !content || !content.isConnected || pinnedPromptExpanded) {
        return;
      }
      if (!pinnedPromptCollapsible || content.clientHeight <= 0) return;
      const actuallyOverflows = content.scrollHeight > content.clientHeight + 2;
      if (!actuallyOverflows) {
        pinnedPromptCollapsible = false;
        applyPinnedBubbleCollapseClasses();
      }
    });
  }

  function hidePinnedPrompt(): void {
    if (pinnedPromptExpanded) {
      pinnedPromptExpanded = false;
      applyPinnedBubbleCollapseClasses();
    }
    pinnedPromptKey = null;
    pinnedPromptRawText = '';
    pinnedPromptLastSig = null;
    pinnedPromptLastPushPx = null;
    pinnedPromptTargetEl = null;
    if (persistentPinnedPromptRailEl) {
      if (!persistentPinnedPromptRailEl.hidden) {
        persistentPinnedPromptRailEl.hidden = true;
      }
      if (persistentPinnedPromptRailEl.style.transform) {
        persistentPinnedPromptRailEl.style.transform = '';
      }
    }
    persistentStreamWrapEl?.classList.remove('has-pinned-prompt');
    persistentStreamWrapEl?.style.removeProperty('--wb-pinned-notice-top');
  }

  function syncPinnedPrompt(): void {
    const stream = persistentStreamEl;
    const streamInner = persistentStreamInnerEl;
    const rail = persistentPinnedPromptRailEl;
    const bubble = persistentPinnedPromptBubbleEl;
    const content = persistentPinnedPromptContentEl;
    const attachEl = persistentPinnedPromptAttachEl;
    if (
      !stream ||
      !streamInner ||
      !rail ||
      !bubble ||
      !content ||
      !attachEl ||
      !root.contains(stream)
    ) {
      return;
    }

    const barHeight =
      !rail.hidden && !pinnedPromptExpanded && bubble.offsetHeight > 0 ? bubble.offsetHeight : 42;
    const result = readPinnedPromptFromStream(stream, streamInner, barHeight);
    if (!result) {
      hidePinnedPrompt();
      return;
    }

    const { resolution, targetPromptEl } = result;
    pinnedPromptTargetEl = targetPromptEl;

    if (pinnedPromptKey !== resolution.key) {
      if (pinnedPromptExpanded) {
        pinnedPromptExpanded = false;
      }
      pinnedPromptKey = resolution.key;
    }

    if (pinnedPromptExpanded && resolution.pushOffsetPx < -8) {
      pinnedPromptExpanded = false;
      applyPinnedBubbleCollapseClasses();
    }

    // Align rail horizontally with `.wb-stream`'s inner width (excluding vertical scrollbar) so the
    // pinned bubble sits at the exact same x-coordinate as the original `.wb-user-bubble`.
    const scrollbarWidth = Math.max(0, stream.offsetWidth - stream.clientWidth);
    const nextRight = scrollbarWidth > 0 ? `${scrollbarWidth}px` : '0px';
    if (rail.style.right !== nextRight) {
      rail.style.right = nextRight;
    }

    if (rail.hidden) {
      rail.hidden = false;
    }
    persistentStreamWrapEl?.classList.add('has-pinned-prompt');

    if (pinnedPromptLastPushPx !== resolution.pushOffsetPx) {
      pinnedPromptLastPushPx = resolution.pushOffsetPx;
      rail.style.transform =
        resolution.pushOffsetPx !== 0 ? `translateY(${resolution.pushOffsetPx}px)` : '';
    }

    const contentSig = `${resolution.key}\u001f${resolution.attachmentCount}\u001f${resolution.rawText}`;
    if (contentSig !== pinnedPromptLastSig) {
      pinnedPromptLastSig = contentSig;
      pinnedPromptRawText = resolution.rawText;
      pinnedPromptCollapsible = resolution.isCollapsible;

      content.textContent = '';
      renderSafeMarkdown(content, resolution.rawText);

      if (resolution.attachmentCount > 0) {
        attachEl.textContent = `${resolution.attachmentCount} 个附件`;
        attachEl.hidden = false;
      } else {
        attachEl.hidden = true;
      }
      bubble.dataset.turnKey = resolution.key;
      bubble.dataset.turnIndex = String(resolution.turnIndex);
      bubble.dataset.turnTotal = String(resolution.totalTurns);
      applyPinnedBubbleCollapseClasses();

      if (pinnedPromptCollapsible && !pinnedPromptExpanded) {
        schedulePinnedPromptOverflowCheck();
      }
    }

    const measuredHeight = bubble.offsetHeight > 0 ? bubble.offsetHeight : barHeight;
    persistentStreamWrapEl?.style.setProperty(
      '--wb-pinned-notice-top',
      `${Math.round(PIN_TOP_OFFSET_PX + measuredHeight + 12)}px`,
    );
  }

  function scheduleSyncPinnedPrompt(): void {
    if (pinnedPromptSyncQueued) return;
    pinnedPromptSyncQueued = true;
    queueMicrotask(() => {
      pinnedPromptSyncQueued = false;
      syncPinnedPrompt();
    });
  }

  function jumpToPinnedPrompt(): void {
    const target = pinnedPromptTargetEl?.isConnected ? pinnedPromptTargetEl : null;
    const stream = persistentStreamEl;
    if (!target || !stream || !root.contains(stream)) return;

    if (pinnedPromptExpanded) {
      setPinnedPromptExpanded(false);
    }

    const deltaTop = target.getBoundingClientRect().top - stream.getBoundingClientRect().top;
    // Land at the original 28px stream top padding so the pinned clone hands back to the real bubble.
    const nextTop = Math.max(0, Math.round(stream.scrollTop + deltaTop - 28));
    const distAfter = stream.scrollHeight - nextTop - stream.clientHeight;
    stickyBottom = distAfter < 48;
    syncStickyBottomClass(stream);
    showScrollBtn = !stickyBottom;
    if (persistentScrollBtnEl) {
      persistentScrollBtnEl.hidden = !showScrollBtn;
    }

    if (typeof stream.scrollTo === 'function') {
      stream.scrollTo({ top: nextTop, behavior: 'smooth' });
    } else {
      stream.scrollTop = nextTop;
    }
    lastStreamScrollTop = nextTop;

    clearPinnedJumpHighlight();
    const highlightTarget = target.querySelector<HTMLElement>('.wb-user-bubble') ?? target;
    highlightTarget.classList.add('is-jump-highlight');
    pinnedJumpHighlightEl = highlightTarget;
    pinnedJumpHighlightTimer = setTimeout(() => {
      pinnedJumpHighlightTimer = null;
      highlightTarget.classList.remove('is-jump-highlight');
      if (pinnedJumpHighlightEl === highlightTarget) {
        pinnedJumpHighlightEl = null;
      }
    }, 950);

    syncPinnedPrompt();
  }

  function teardownStreamPinObservers(): void {
    shareCaptureController.close();
    clearPinnedJumpHighlight();
    if (streamPinRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(streamPinRafId);
    }
    streamPinRafId = null;
    if (streamScrollingTimer !== null) {
      clearTimeout(streamScrollingTimer);
      streamScrollingTimer = null;
    }
    if (streamResizeObserver) {
      streamResizeObserver.disconnect();
      streamResizeObserver = null;
    }
    if (streamMutationObserver) {
      streamMutationObserver.disconnect();
      streamMutationObserver = null;
    }
  }

  function syncStickyBottomClass(targetStream: HTMLElement | null = activeStreamEl): void {
    targetStream?.classList.toggle('is-sticky-bottom', stickyBottom);
  }

  function scheduleUserBubbleOverflowCheck(
    content: HTMLElement,
    toggleBtn: HTMLButtonElement,
    bubble: HTMLElement,
  ): void {
    pendingUserBubbleChecks.push({ content, toggleBtn, bubble });
    if (userBubbleCheckScheduled) return;
    userBubbleCheckScheduled = true;
    queueMicrotask(() => {
      userBubbleCheckScheduled = false;
      const batch = pendingUserBubbleChecks.splice(0, pendingUserBubbleChecks.length);
      // Batch DOM geometry reads before writes to prevent forced synchronous layout thrashing.
      const results: Array<{
        entry: { content: HTMLElement; toggleBtn: HTMLButtonElement; bubble: HTMLElement };
        actuallyOverflows: boolean;
      }> = [];
      for (let i = 0; i < batch.length; i += 1) {
        const entry = batch[i]!;
        if (!entry.content.isConnected || entry.content.clientHeight === 0) continue;
        results.push({
          entry,
          actuallyOverflows: entry.content.scrollHeight > entry.content.clientHeight + 2,
        });
      }
      for (let i = 0; i < results.length; i += 1) {
        const { entry, actuallyOverflows } = results[i]!;
        entry.toggleBtn.hidden = !actuallyOverflows;
        if (!actuallyOverflows) {
          entry.bubble.classList.remove('is-collapsible', 'is-collapsed');
        }
      }
    });
  }

  function pinStreamToBottom(
    targetStream: HTMLElement | null = activeStreamEl,
    targetBtn: HTMLElement | null = activeScrollBtnEl,
  ): void {
    if (shareCaptureController.isActive()) return;
    if (!targetStream || !root.contains(targetStream)) return;
    isProgrammaticStreamScroll = true;
    try {
      targetStream.scrollTop = targetStream.scrollHeight;
      lastStreamScrollTop = targetStream.scrollTop;
    } finally {
      isProgrammaticStreamScroll = false;
    }
    syncStickyBottomClass(targetStream);
    showScrollBtn = false;
    if (targetBtn) targetBtn.hidden = true;
    syncPinnedPrompt();
  }

  function schedulePinStreamToBottom(targetStream: HTMLElement, targetBtn: HTMLElement): void {
    pinStreamToBottom(targetStream, targetBtn);
    queueMicrotask(() => {
      if (stickyBottom && activeStreamEl === targetStream && root.contains(targetStream)) {
        pinStreamToBottom(targetStream, targetBtn);
      }
    });
    if (typeof requestAnimationFrame === 'function') {
      if (streamPinRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(streamPinRafId);
      }
      streamPinRafId = requestAnimationFrame(() => {
        streamPinRafId = null;
        if (stickyBottom && activeStreamEl === targetStream && root.contains(targetStream)) {
          pinStreamToBottom(targetStream, targetBtn);
        }
      });
    }
  }
  let toastMsg: string | null = null;
  let toastTimer: ReturnType<typeof setTimeout> | null = null;
  let resumeInFlight = false;
  let protocolResetInFlight = false;
  let simpleContinueInFlight = false;
  let handoffInFlight = false;
  let handoffPopoverOpen = false;
  let handoffPopoverEl: HTMLDivElement | null = null;
  let handoffClickedInCurrentRun = false;
  let lastHandoffSessionId: string | null = null;
  let lastHandoffTaskWasActive = false;
  let lastHandoffPopoverSig: string | null = null;
  let lessonSaveInFlight: { sessionId: string; target: LessonSaveTarget } | null = null;
  const dismissedLessonKeys = new Set<string>();
  const savedLessonKeys = new Set<string>();
  const seenLessonKeys = new Set<string>();
  let latestActiveLessonSuggestion: ConversationLessonSuggestion | null = null;
  let fileLockActionInFlight: FileLockDecisionAction | null = null;
  let modeMenuOpen = false;
  let modePopoverEl: HTMLDivElement | null = null;
  let optimisticMode: PermissionMode | null = null;
  let modePending = false;
  let approvalMenuOpen = false;
  let approvalPopoverEl: HTMLDivElement | null = null;
  let openQueueMenuId: string | null = null;
  let queueMenuPopoverEl: HTMLDivElement | null = null;
  let openSidebarMenu:
    | { kind: 'session'; compositeKey: string; confirmDelete?: boolean }
    | { kind: 'project'; projectKey: string; confirmDelete?: boolean; openSubmenu?: 'section' }
    | { kind: 'filter'; openSubmenu?: 'organize' | 'sort' }
    | null = null;
  let sidebarMenuPopoverEl: HTMLDivElement | null = null;
  let sidebarSubmenuEl: HTMLDivElement | null = null;
  let activeProjectModal: ProjectModalHandle | null = null;
  let draggedProjectKey: string | null = null;
  let draggedSessionKey: string | null = null;
  let renamingSessionKey: string | null = null;
  let renamingSessionDraft = '';
  let latestSidebarSessionItems = new Map<string, SidebarSessionItem>();
  let latestSidebarProjects = new Map<string, SidebarProjectGroup>();
  let latestArchivedCount = 0;

  function activeLayoutBucket(): 'full' | 'split' {
    if (!isEmbedded) return 'full';
    if (state?.inPageWorkbenchMode === 'split') return 'split';
    if (state?.inPageWorkbenchMode === 'full') return 'full';
    return persistedUi.lastInPageMode === 'split' ? 'split' : 'full';
  }

  function persistUiState(opts: { saveVisibility?: boolean } = {}): void {
    hasLocalUiStateMutation = true;
    const bucket = activeLayoutBucket();
    const next: PersistedWorkbenchUiState = {
      ...persistedUi,
      rightTab,
      collapsedProjects: Array.from(collapsedProjects),
      expandedMoreProjects: Array.from(expandedMoreProjects),
      pinnedProjects: Array.from(pinnedProjects),
      pinnedOverrides: { ...pinnedOverrides },
      unreadOverrides: { ...unreadOverrides },
      archivedSessions: Array.from(archivedSessions),
      customTitles: { ...customTitles },
      showArchivedSessions,
      sidebarOrganize,
      sidebarSort,
      projectOrder: [...projectOrder],
      sessionOrder: [...sessionOrder],
      projectSections: [...projectSections],
      projectSectionMap: { ...projectSectionMap },
      composerIntroPlaceholderUsed,
    };
    if (isEmbedded && (state?.inPageWorkbenchMode === 'full' || state?.inPageWorkbenchMode === 'split')) {
      next.lastInPageMode = state.inPageWorkbenchMode;
    }
    if (opts.saveVisibility !== false) {
      if (bucket === 'split') {
        next.splitShowLeft = showLeft;
        next.splitShowRight = showRight;
      } else {
        next.showLeft = showLeft;
        next.showRight = showRight;
      }
    }
    persistedUi = next;
    saveWorkbenchUiState(next);
  }

  function setRightTabPersisted(nextTab: RightTab, opts: { showInspector?: boolean } = {}): void {
    rightTab = nextTab;
    if (opts.showInspector) {
      showRight = true;
    }
    persistUiState({ saveVisibility: Boolean(opts.showInspector) });
  }

  function el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    className?: string,
    text?: string,
  ): HTMLElementTagNameMap[K] {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  /**
   * Build a topbar tool item that degrades to icon-only when horizontal space is tight.
   * `icon` always stays visible; `label` is hidden by container-query breakpoints based on
   * `tier` (3 = collapses first, 1 = collapses last). `tip` is shown as a floating tooltip.
   */
  function toolItem(
    tag: 'button' | 'span',
    className: string,
    opts: {
      icon: string | Node;
      label: string | Node;
      tip: string;
      testid?: string;
      tier?: 1 | 2 | 3;
      iconOnly?: boolean;
    },
  ): HTMLElementTagNameMap[typeof tag] {
    const extraCls = opts.iconOnly ? 'wb-tool wb-tool-icon-only' : 'wb-tool';
    const node = el(tag, `${className} ${extraCls}`.trim());
    if (tag === 'button') (node as HTMLButtonElement).type = 'button';
    if (opts.testid) node.dataset.testid = opts.testid;
    const icon = el('span', 'wb-tool-icon');
    if (typeof opts.icon === 'string') {
      icon.textContent = opts.icon;
    } else {
      icon.appendChild(opts.icon);
    }
    icon.setAttribute('aria-hidden', 'true');
    const label = el('span', 'wb-tool-label');
    if (typeof opts.label === 'string') {
      label.textContent = opts.label;
    } else {
      label.appendChild(opts.label);
    }
    node.append(icon, label);
    node.dataset.tip = opts.tip;
    node.dataset.tier = String(opts.tier ?? 2);
    node.title = opts.tip;
    node.setAttribute('aria-label', opts.tip);
    return node;
  }

  // Floating tooltip (position: fixed) so it is never clipped by the topbar's or stream's overflow.
  let tipNode: HTMLDivElement | null = null;
  let activeTipTarget: HTMLElement | null = null;
  function showTip(target: HTMLElement): void {
    const text = target.dataset.tip;
    if (!text) return;
    if (!tipNode || !tipNode.isConnected) {
      tipNode = document.createElement('div');
      tipNode.className = 'wb-float-tip';
      tipNode.dataset.testid = 'wb-float-tooltip';
      tipNode.setAttribute('role', 'tooltip');
      document.body.appendChild(tipNode);
    }
    activeTipTarget = target;
    tipNode.textContent = text;
    tipNode.style.display = 'block';
    const r = target.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement?.clientWidth || 1280;
    const vh = window.innerHeight || document.documentElement?.clientHeight || 800;
    const tw = tipNode.offsetWidth;
    const th = tipNode.offsetHeight;
    let left = r.left + r.width / 2 - tw / 2;
    left = Math.max(6, Math.min(left, vw - tw - 6));
    let top = r.bottom + 6;
    if (top + th > vh - 6) top = r.top - th - 6;
    top = Math.max(6, top);
    tipNode.style.left = `${Math.round(left)}px`;
    tipNode.style.top = `${Math.round(top)}px`;
  }
  function hideTip(remove = false): void {
    activeTipTarget = null;
    if (!tipNode) return;
    if (remove) {
      tipNode.remove();
      tipNode = null;
    } else {
      tipNode.style.display = 'none';
    }
  }

  // Rich floating tooltip card for left sidebar session rows (positioned to the right of the row).
  let sessionTipNode: HTMLDivElement | null = null;
  let activeSessionTipKey: string | null = null;
  function hideSessionTip(remove = false): void {
    if (!remove && activeSessionTipKey === null && (!sessionTipNode || sessionTipNode.style.display === 'none')) {
      return;
    }
    activeSessionTipKey = null;
    if (!sessionTipNode) return;
    if (remove) {
      sessionTipNode.remove();
      sessionTipNode = null;
    } else {
      sessionTipNode.style.display = 'none';
    }
  }
  function showSessionTip(row: HTMLElement): void {
    const key = row.dataset.sessionKey;
    if (!key || openSidebarMenu !== null || renamingSessionKey === key) {
      hideSessionTip();
      return;
    }
    const item = latestSidebarSessionItems.get(key);
    if (!item) {
      hideSessionTip();
      return;
    }
    if (!sessionTipNode || !sessionTipNode.isConnected) {
      sessionTipNode = document.createElement('div');
      sessionTipNode.className = 'wb-sidebar-session-tip';
      sessionTipNode.setAttribute('role', 'tooltip');
      sessionTipNode.dataset.testid = 'wb-sidebar-session-tooltip';
      document.body.appendChild(sessionTipNode);
    }
    if (activeSessionTipKey !== key || sessionTipNode.style.display !== 'block') {
      activeSessionTipKey = key;
      sessionTipNode.dataset.sessionKey = key;
      sessionTipNode.textContent = '';
      sessionTipNode.appendChild(el('div', 'wb-sidebar-session-tip-title', item.title));

      const metaRows: HTMLElement[] = [];
      if (item.projectName) {
        const projRow = el('div', 'wb-sidebar-session-tip-row');
        projRow.append(
          createWorkbenchIcon('folder', 'wb-svg-icon wb-sidebar-session-tip-icon'),
          el('span', 'wb-sidebar-session-tip-text', item.projectName),
        );
        metaRows.push(projRow);
      }
      const updatedLabel =
        formatSessionUpdatedLabel(item.updatedAtMs) ||
        (item.relativeTime ? `Updated ${item.relativeTime}` : '');
      if (updatedLabel) {
        const timeRow = el('div', 'wb-sidebar-session-tip-row');
        timeRow.append(
          createWorkbenchIcon('clock', 'wb-svg-icon wb-sidebar-session-tip-icon'),
          el('span', 'wb-sidebar-session-tip-text', updatedLabel),
        );
        metaRows.push(timeRow);
      }
      if (metaRows.length > 0) {
        const metaWrap = el('div', 'wb-sidebar-session-tip-meta');
        metaWrap.append(...metaRows);
        sessionTipNode.appendChild(metaWrap);
      }
      sessionTipNode.style.display = 'block';
    }
    const r = row.getBoundingClientRect();
    const vw = window.innerWidth || document.documentElement?.clientWidth || 1280;
    const vh = window.innerHeight || document.documentElement?.clientHeight || 800;
    const tw = sessionTipNode.offsetWidth || 240;
    const th = sessionTipNode.offsetHeight || 84;
    let left = r.right + 10;
    if (left + tw > vw - 8) {
      left = r.left - tw - 10;
    }
    left = Math.max(8, Math.min(left, Math.max(8, vw - tw - 8)));
    let top = r.top - 4;
    if (top + th > vh - 8) {
      top = vh - th - 8;
    }
    top = Math.max(8, top);
    sessionTipNode.style.left = `${Math.round(left)}px`;
    sessionTipNode.style.top = `${Math.round(top)}px`;
  }

  root.addEventListener('mouseover', (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    // Fast-path: inside chat stream, only do O(1) direct/parent `data-tip` checks instead of
    // ancestor `.closest()` scans while scrolling long histories.
    if (persistentStreamEl && persistentStreamEl.contains(target)) {
      if (activeSessionTipKey !== null) hideSessionTip();
      const streamTip = target.dataset?.tip
        ? target
        : target.parentElement?.dataset?.tip
          ? target.parentElement
          : null;
      if (streamTip) {
        showTip(streamTip);
      } else if (activeTipTarget !== null) {
        hideTip();
      }
      return;
    }
    const tipTarget = target.closest?.('.wb-tool, [data-tip]') as HTMLElement | null;
    if (tipTarget) {
      showTip(tipTarget);
    } else if (activeTipTarget !== null) {
      hideTip();
    }
    const actionBtn = target.closest?.('.wb-sidebar-row-icon-btn') as HTMLElement | null;
    if (actionBtn) {
      hideSessionTip();
      return;
    }
    const sessionRow = target.closest?.('.wb-sidebar-item') as HTMLElement | null;
    if (sessionRow) {
      showSessionTip(sessionRow);
    } else if (activeSessionTipKey !== null) {
      hideSessionTip();
    }
  });
  root.addEventListener('mouseout', (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (persistentStreamEl && persistentStreamEl.contains(target)) {
      if (activeTipTarget !== null) {
        const related = (e as MouseEvent).relatedTarget as Node | null;
        if (!related || !activeTipTarget.contains(related)) {
          hideTip();
        }
      }
      return;
    }
    const tipTarget = target.closest?.('.wb-tool, [data-tip]') as HTMLElement | null;
    if (tipTarget) {
      const related = (e as MouseEvent).relatedTarget as Node | null;
      if (!related || !tipTarget.contains(related)) {
        hideTip();
      }
    }
    const sessionRow = target.closest?.('.wb-sidebar-item') as HTMLElement | null;
    if (sessionRow) {
      const related = (e as MouseEvent).relatedTarget as Node | null;
      if (!related || !sessionRow.contains(related)) {
        hideSessionTip();
      }
    }
  });
  root.addEventListener('focusin', (e) => {
    const target = e.target as HTMLElement | null;
    const tipTarget = target?.closest?.('.wb-tool, [data-tip]') as HTMLElement | null;
    if (tipTarget) showTip(tipTarget);
    const sessionBtn = target?.closest?.('.wb-sidebar-item-btn') as HTMLElement | null;
    const sessionRow = sessionBtn?.closest?.('.wb-sidebar-item') as HTMLElement | null;
    if (sessionRow) showSessionTip(sessionRow);
  });
  root.addEventListener('focusout', () => {
    hideTip();
    hideSessionTip();
  });
  root.addEventListener('mousedown', () => {
    hideTip();
    hideSessionTip();
  });
  root.addEventListener(
    'scroll',
    () => {
      hideTip();
      hideSessionTip();
    },
    { capture: true, passive: true },
  );

  function showToast(msg: string): void {
    toastMsg = msg;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastMsg = null;
      render();
    }, 3200);
    render();
  }

  function getViewportWidth(): number {
    return window.innerWidth || document.documentElement?.clientWidth || 1280;
  }

  function getLayoutContainerWidth(layout: HTMLElement): number {
    const rectWidth = layout.getBoundingClientRect().width;
    if (rectWidth > 0) return rectWidth;
    if (layout.clientWidth > 0) return layout.clientWidth;
    return getViewportWidth();
  }

  function setOrRemoveCssVar(elNode: HTMLElement, name: string, value: string | null): void {
    if (value === null) {
      if (elNode.style.getPropertyValue(name)) {
        elNode.style.removeProperty(name);
      }
      return;
    }
    if (elNode.style.getPropertyValue(name) !== value) {
      elNode.style.setProperty(name, value);
    }
  }

  function applyPaneWidths(layout: HTMLElement): void {
    const effective = resolveEffectivePaneWidths(savedPaneWidths, {
      containerWidth: getLayoutContainerWidth(layout),
      viewportWidth: getViewportWidth(),
      showLeft,
      showRight,
    });

    setOrRemoveCssVar(
      layout,
      '--wb-left-width',
      effective.applyLeftVar && effective.leftVisible ? `${effective.leftPx}px` : null,
    );
    setOrRemoveCssVar(
      layout,
      '--wb-right-width',
      effective.applyRightVar && effective.rightVisible ? `${effective.rightPx}px` : null,
    );

    const leftHandle =
      persistentLeftResizerEl?.parentElement === layout
        ? persistentLeftResizerEl
        : layout.querySelector<HTMLElement>('[data-testid="wb-resizer-left"]');
    if (leftHandle) {
      leftHandle.setAttribute('aria-valuemin', String(MIN_LEFT_PANE_WIDTH_PX));
      leftHandle.setAttribute('aria-valuemax', String(effective.leftMaxPx));
      leftHandle.setAttribute('aria-valuenow', String(effective.leftPx));
    }

    const rightHandle =
      persistentRightResizerEl?.parentElement === layout
        ? persistentRightResizerEl
        : layout.querySelector<HTMLElement>('[data-testid="wb-resizer-right"]');
    if (rightHandle) {
      rightHandle.setAttribute('aria-valuemin', String(MIN_RIGHT_PANE_WIDTH_PX));
      rightHandle.setAttribute('aria-valuemax', String(effective.rightMaxPx));
      rightHandle.setAttribute('aria-valuenow', String(effective.rightPx));
    }
    lastAppliedPaneWidthKey = `${showLeft ? 1 : 0}|${showRight ? 1 : 0}|${savedPaneWidths.leftWidthPx ?? ''}|${savedPaneWidths.rightWidthPx ?? ''}|${getViewportWidth()}`;
  }

  const onResizePointerMove = (e: PointerEvent) => {
    if (!activeResize || e === lastHandledResizeEvent) return;
    if (e.pointerId !== activeResize.pointerId) return;
    lastHandledResizeEvent = e;

    const deltaX = e.clientX - activeResize.startX;
    if (!activeResize.moved && deltaX === 0) return;

    if (!activeResize.moved) {
      activeResize.moved = true;
      if (activeResize.otherWasShrunk && activeResize.otherVisibleWidthPx > 0) {
        savedPaneWidths =
          activeResize.side === 'left'
            ? { ...savedPaneWidths, rightWidthPx: Math.round(activeResize.otherVisibleWidthPx) }
            : { ...savedPaneWidths, leftWidthPx: Math.round(activeResize.otherVisibleWidthPx) };
      }
    }

    const rawWidth =
      activeResize.side === 'left'
        ? activeResize.startWidthPx + deltaX
        : activeResize.startWidthPx - deltaX;
    const nextWidth = clampResizedPaneWidth(
      activeResize.side,
      rawWidth,
      activeResize.containerWidth,
      activeResize.otherVisibleWidthPx,
    );

    hasLocalPaneWidthMutation = true;
    savedPaneWidths =
      activeResize.side === 'left'
        ? { ...savedPaneWidths, leftWidthPx: nextWidth }
        : { ...savedPaneWidths, rightWidthPx: nextWidth };
    applyPaneWidths(activeResize.layout);
  };

  function finishPaneResize(pointerId?: number): void {
    if (!activeResize) return;
    if (pointerId !== undefined && pointerId !== activeResize.pointerId) return;

    const current = activeResize;
    activeResize = null;
    current.layout.classList.remove('is-resizing');
    current.handle.classList.remove('dragging');
    try {
      current.handle.releasePointerCapture?.(current.pointerId);
    } catch {
      // Ignore if capture was already released
    }

    window.removeEventListener('pointermove', onResizePointerMove);
    window.removeEventListener('pointerup', onResizePointerUp);
    window.removeEventListener('pointercancel', onResizePointerUp);
    window.removeEventListener('blur', onResizeWindowBlur);

    if (current.moved) {
      savePaneWidths(savedPaneWidths);
    }
    if (pendingRenderAfterResize) {
      pendingRenderAfterResize = false;
      render();
    }
  }

  const onResizePointerUp = (e: PointerEvent) => {
    if (e === lastHandledResizeEvent) return;
    lastHandledResizeEvent = e;
    finishPaneResize(e.pointerId);
  };

  const onResizeWindowBlur = () => {
    finishPaneResize();
  };

  function createPaneResizer(
    side: WorkbenchPaneSide,
    layout: HTMLElement,
    targetPane: HTMLElement,
    otherPane: HTMLElement,
  ): HTMLElement {
    const handle = el('div', `wb-resizer wb-resizer-${side}`);
    handle.dataset.testid = `wb-resizer-${side}`;
    handle.setAttribute('role', 'separator');
    handle.setAttribute('aria-orientation', 'vertical');
    handle.setAttribute('aria-label', side === 'left' ? '调整左侧栏宽度' : '调整右侧栏宽度');
    handle.tabIndex = 0;
    handle.title =
      side === 'left' ? '拖动调整左侧栏宽度（双击重置）' : '拖动调整右侧栏宽度（双击重置）';

    handle.addEventListener('pointerdown', (e: PointerEvent) => {
      if (e.button !== 0 || activeResize) return;
      const containerWidth = getLayoutContainerWidth(layout);
      const viewportWidth = getViewportWidth();
      const effective = resolveEffectivePaneWidths(savedPaneWidths, {
        containerWidth,
        viewportWidth,
        showLeft,
        showRight,
      });
      if (side === 'left' ? !effective.leftVisible : !effective.rightVisible) {
        return;
      }

      e.preventDefault();
      const targetRectWidth = targetPane.getBoundingClientRect().width;
      const startWidthPx =
        targetRectWidth > 0
          ? targetRectWidth
          : side === 'left'
            ? effective.leftPx
            : effective.rightPx;
      const otherVisible = side === 'left' ? effective.rightVisible : effective.leftVisible;
      const otherRectWidth = otherPane.getBoundingClientRect().width;
      const otherVisibleWidthPx = otherVisible
        ? otherRectWidth > 0
          ? otherRectWidth
          : side === 'left'
            ? effective.rightPx
            : effective.leftPx
        : 0;

      activeResize = {
        side,
        pointerId: e.pointerId,
        startX: e.clientX,
        startWidthPx,
        containerWidth,
        otherVisibleWidthPx,
        otherWasShrunk: side === 'left' ? effective.rightWasShrunk : effective.leftWasShrunk,
        moved: false,
        layout,
        handle,
      };
      layout.classList.add('is-resizing');
      handle.classList.add('dragging');
      handle.setPointerCapture?.(e.pointerId);

      window.addEventListener('pointermove', onResizePointerMove);
      window.addEventListener('pointerup', onResizePointerUp);
      window.addEventListener('pointercancel', onResizePointerUp);
      window.addEventListener('blur', onResizeWindowBlur);
    });

    // Also attach directly so synthetic non-bubbling pointer events work reliably
    handle.addEventListener('pointermove', onResizePointerMove);
    handle.addEventListener('pointerup', onResizePointerUp);
    handle.addEventListener('pointercancel', onResizePointerUp);

    handle.addEventListener('dblclick', (e) => {
      e.preventDefault();
      hasLocalPaneWidthMutation = true;
      savedPaneWidths =
        side === 'left'
          ? { ...savedPaneWidths, leftWidthPx: null }
          : { ...savedPaneWidths, rightWidthPx: null };
      savePaneWidths(savedPaneWidths);
      applyPaneWidths(layout);
    });

    handle.addEventListener('keydown', (e: KeyboardEvent) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      const containerWidth = getLayoutContainerWidth(layout);
      const viewportWidth = getViewportWidth();
      const effective = resolveEffectivePaneWidths(savedPaneWidths, {
        containerWidth,
        viewportWidth,
        showLeft,
        showRight,
      });
      if (side === 'left' ? !effective.leftVisible : !effective.rightVisible) return;

      e.preventDefault();
      const step = e.shiftKey ? 48 : 16;
      const direction = e.key === 'ArrowRight' ? 1 : -1;
      const delta = side === 'left' ? direction * step : -direction * step;
      const currentWidth = side === 'left' ? effective.leftPx : effective.rightPx;
      const otherWidth =
        side === 'left'
          ? effective.rightVisible
            ? effective.rightPx
            : 0
          : effective.leftVisible
            ? effective.leftPx
            : 0;
      const otherShrunk = side === 'left' ? effective.rightWasShrunk : effective.leftWasShrunk;
      if (otherShrunk && otherWidth > 0) {
        savedPaneWidths =
          side === 'left'
            ? { ...savedPaneWidths, rightWidthPx: otherWidth }
            : { ...savedPaneWidths, leftWidthPx: otherWidth };
      }

      const nextWidth = clampResizedPaneWidth(side, currentWidth + delta, containerWidth, otherWidth);
      hasLocalPaneWidthMutation = true;
      savedPaneWidths =
        side === 'left'
          ? { ...savedPaneWidths, leftWidthPx: nextWidth }
          : { ...savedPaneWidths, rightWidthPx: nextWidth };
      savePaneWidths(savedPaneWidths);
      applyPaneWidths(layout);
    });

    return handle;
  }

  function closeModePopover(): void {
    modeMenuOpen = false;
    if (modePopoverEl) {
      modePopoverEl.remove();
      modePopoverEl = null;
    }
    const btn = root.querySelector<HTMLButtonElement>('[data-testid="wb-mode-picker-btn"]');
    if (btn) {
      btn.setAttribute('aria-expanded', 'false');
      btn.classList.remove('open');
    }
  }

  function closeSidebarSubmenu(): void {
    if (sidebarSubmenuEl) {
      sidebarSubmenuEl.remove();
      sidebarSubmenuEl = null;
    }
    if (sidebarMenuPopoverEl) {
      for (const n of Array.from(sidebarMenuPopoverEl.querySelectorAll('.has-sub-open'))) {
        n.classList.remove('has-sub-open');
      }
    }
  }

  function closeSidebarMenu(): void {
    openSidebarMenu = null;
    closeSidebarSubmenu();
    if (sidebarMenuPopoverEl) {
      sidebarMenuPopoverEl.remove();
      sidebarMenuPopoverEl = null;
    }
    for (const node of Array.from(root.querySelectorAll<HTMLElement>('.menu-open'))) {
      node.classList.remove('menu-open');
    }
    for (const btn of Array.from(
      root.querySelectorAll<HTMLButtonElement>(
        '[data-testid="wb-sidebar-item-more"], [data-testid="wb-sidebar-project-more"], [data-testid="wb-sidebar-filter-btn"]',
      ),
    )) {
      btn.setAttribute('aria-expanded', 'false');
      btn.classList.remove('active');
    }
  }

  function selectComposerMode(nextMode: PermissionMode): void {
    closeModePopover();
    const curEffective = optimisticMode ?? state?.preferences.mode ?? 'edit';
    if (curEffective === nextMode && !modePending) return;
    optimisticMode = nextMode;
    modePending = true;
    render();
    void controller
      .updatePreferences({ mode: nextMode })
      .then(() => {
        modePending = false;
        if (state?.preferences.mode === nextMode) {
          optimisticMode = null;
        }
        render();
      })
      .catch((err) => {
        modePending = false;
        optimisticMode = null;
        showToast(err instanceof Error ? err.message : String(err));
      });
  }

  function renderModePopover(anchorBtn: HTMLButtonElement): void {
    if (modePopoverEl) {
      modePopoverEl.remove();
      modePopoverEl = null;
    }
    if (!modeMenuOpen || !anchorBtn.isConnected) return;

    const currentMode: PermissionMode = optimisticMode ?? state?.preferences.mode ?? 'edit';
    const pop = el('div', 'wb-mode-popover') as HTMLDivElement;
    pop.dataset.testid = 'wb-mode-picker-menu';
    pop.setAttribute('role', 'menu');
    pop.setAttribute('aria-label', '选择工作模式');

    for (const opt of COMPOSER_MODE_OPTIONS) {
      const isSelected = currentMode === opt.id;
      const row = el(
        'button',
        `wb-mode-popover-opt ${isSelected ? 'active' : ''}`.trim(),
      ) as HTMLButtonElement;
      row.type = 'button';
      row.dataset.testid = `wb-mode-opt-${opt.id}`;
      row.dataset.mode = opt.id;
      row.setAttribute('role', 'menuitemradio');
      row.setAttribute('aria-checked', String(isSelected));
      row.title = opt.description;

      const iconWrap = el('span', 'wb-mode-popover-icon');
      iconWrap.appendChild(createWorkbenchIcon(opt.icon, 'wb-svg-icon'));

      const labelWrap = el('span', 'wb-mode-popover-main');
      labelWrap.append(
        el('span', 'wb-mode-popover-label', opt.label),
        el('span', 'wb-mode-popover-hint', opt.hint),
      );

      const checkWrap = el('span', 'wb-mode-popover-check');
      if (isSelected) {
        checkWrap.appendChild(createWorkbenchIcon('check', 'wb-svg-icon'));
      }

      row.append(iconWrap, labelWrap, checkWrap);
      row.addEventListener('click', (e) => {
        e.stopPropagation();
        selectComposerMode(opt.id);
      });
      pop.appendChild(row);
    }

    document.body.appendChild(pop);
    modePopoverEl = pop;
    anchorBtn.setAttribute('aria-expanded', 'true');
    anchorBtn.classList.add('open');

    const r = anchorBtn.getBoundingClientRect();
    const winW = window.innerWidth || document.documentElement?.clientWidth || 1280;
    const popW = pop.offsetWidth || 196;
    const popH = pop.offsetHeight || 128;
    const left = Math.max(8, Math.min(r.left, winW - popW - 8));
    const top = Math.max(8, r.top - popH - 6);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  function startInlineSessionRename(item: SidebarSessionItem): void {
    closeSidebarMenu();
    renamingSessionKey = item.compositeKey;
    renamingSessionDraft = item.title;
    render();
    const input = root.querySelector<HTMLInputElement>('[data-testid="wb-sidebar-rename-input"]');
    if (input) {
      input.focus();
      input.select();
    }
  }

  function commitInlineSessionRename(item: SidebarSessionItem): void {
    const nextTitle = renamingSessionDraft.replace(/\s+/g, ' ').trim().slice(0, 160);
    const prevTitle = item.title;
    renamingSessionKey = null;
    renamingSessionDraft = '';
    if (!nextTitle || nextTitle === prevTitle) {
      render();
      return;
    }
    customTitles = { ...customTitles, [item.compositeKey]: nextTitle };
    persistUiState({ saveVisibility: false });
    render();
    const shouldSyncNative =
      item.hasNativeEntry ||
      (Boolean(item.conversationKey) && item.conversationKey !== 'conv:new');
    if (controller.renameSession) {
      void controller
        .renameSession({
          platform: item.platform,
          conversationKey: item.conversationKey,
          newTitle: nextTitle,
          titleHint: prevTitle,
          syncNative: shouldSyncNative,
        })
        .then((res) => {
          showToast(
            res?.syncedNative
              ? `已重命名为「${nextTitle}」（已同步原网页）。`
              : res?.reason
                ? `已重命名为「${nextTitle}」（仅本地生效：${res.reason}）。`
                : `已重命名为「${nextTitle}」。`,
          );
        })
        .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
    } else {
      showToast(`已重命名为「${nextTitle}」。`);
    }
  }

  function togglePinSession(item: SidebarSessionItem): void {
    const nextPinned = !item.isPinned;
    pinnedOverrides = { ...pinnedOverrides, [item.compositeKey]: nextPinned };
    persistUiState({ saveVisibility: false });
    render();
    if (item.hasNativeEntry && controller.nativeSidebarAction) {
      void controller
        .nativeSidebarAction({
          platform: item.platform,
          conversationKey: item.conversationKey,
          action: 'pin',
          titleHint: item.title,
        })
        .catch(() => undefined);
    }
    showToast(nextPinned ? `已置顶「${item.title}」。` : `已取消置顶「${item.title}」。`);
  }

  function toggleUnreadSession(item: SidebarSessionItem): void {
    const nextUnread = !item.isUnread;
    unreadOverrides = { ...unreadOverrides, [item.compositeKey]: nextUnread };
    persistUiState({ saveVisibility: false });
    render();
    if (item.hasNativeEntry && controller.nativeSidebarAction) {
      void controller
        .nativeSidebarAction({
          platform: item.platform,
          conversationKey: item.conversationKey,
          action: 'mark_unread',
          titleHint: item.title,
        })
        .catch(() => undefined);
    }
    showToast(nextUnread ? '已标为未读。' : '已标为已读。');
  }

  function toggleArchiveSession(item: SidebarSessionItem): void {
    const nextArchived = !item.isArchived;
    if (nextArchived) {
      archivedSessions.add(item.compositeKey);
    } else {
      archivedSessions.delete(item.compositeKey);
    }
    persistUiState({ saveVisibility: false });
    render();
    showToast(
      nextArchived
        ? `已归档「${item.title}」（可在顶部筛选图标中查看）。`
        : `已取消归档「${item.title}」。`,
    );
  }

  function togglePinProject(projectKey: string, projectName: string): void {
    const nextPinned = !pinnedProjects.has(projectKey);
    if (nextPinned) pinnedProjects.add(projectKey);
    else pinnedProjects.delete(projectKey);
    persistUiState({ saveVisibility: false });
    render();
    showToast(nextPinned ? `已置顶项目「${projectName}」。` : `已取消置顶项目「${projectName}」。`);
  }

  async function createNewSessionForProject(group?: SidebarProjectGroup): Promise<void> {
    const curState = state?.checkpoint?.state;
    const runningNow = Boolean(
      curState &&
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
        ].includes(curState),
    );
    if (runningNow && controller.resetSession) {
      const hasCustomProjectId = Boolean(group?.projectId && !group.projectId.startsWith('ws:'));
      const res = await controller.resetSession({
        ...(group?.workspaceId ? { workspaceId: group.workspaceId } : {}),
        ...(hasCustomProjectId && group?.projectId ? { projectId: group.projectId } : {}),
        openInNewTab: true,
      });
      if (res && typeof res === 'object' && res.openedNewTab) {
        showToast(
          group
            ? `已在「${group.name}」新开并行会话，原任务仍在后台继续运行。`
            : '已新开并行空白会话，原任务仍在后台继续运行。',
        );
      } else {
        showToast(group ? `已在「${group.name}」新建空白会话。` : '已新建空白会话线程。');
      }
      return;
    }
    if (controller.resetSession) {
      const hasCustomProjectId = Boolean(group?.projectId && !group.projectId.startsWith('ws:'));
      const resetOpts =
        group?.workspaceId || hasCustomProjectId
          ? {
              ...(group?.workspaceId ? { workspaceId: group.workspaceId } : {}),
              ...(hasCustomProjectId && group?.projectId ? { projectId: group.projectId } : {}),
            }
          : undefined;
      const res = await controller.resetSession(resetOpts);
      if (res && typeof res === 'object' && res.openedNewTab) {
        showToast(
          group
            ? `已在「${group.name}」新开并行会话，原任务仍在后台继续运行。`
            : '已新开并行空白会话，原任务仍在后台继续运行。',
        );
      } else {
        showToast(group ? `已在「${group.name}」新建空白会话。` : '已新建空白会话线程。');
      }
    } else {
      if (group?.workspaceId && group.workspaceId !== state?.preferences.selectedWorkspaceId) {
        await controller.selectWorkspace(group.workspaceId);
      }
      showToast(group ? `已切换至项目「${group.name}」。` : '已就绪。');
    }
  }

  function performDeleteSession(item: SidebarSessionItem, deleteNative: boolean): void {
    closeSidebarMenu();
    delete customTitles[item.compositeKey];
    delete pinnedOverrides[item.compositeKey];
    delete unreadOverrides[item.compositeKey];
    archivedSessions.delete(item.compositeKey);
    persistUiState({ saveVisibility: false });

    if (controller.deleteSession) {
      void controller
        .deleteSession({
          platform: item.platform,
          conversationKey: item.conversationKey,
          titleHint: item.title,
          deleteNative,
        })
        .then((res) => {
          showToast(
            deleteNative && res?.syncedNative
              ? `已删除「${item.title}」（含原网页会话）。`
              : `已移除「${item.title}」的本地记录。`,
          );
        })
        .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
    } else if (deleteNative && controller.nativeSidebarAction) {
      void controller
        .nativeSidebarAction({
          platform: item.platform,
          conversationKey: item.conversationKey,
          action: 'delete',
          titleHint: item.title,
        })
        .then(() => showToast(`已请求删除「${item.title}」。`))
        .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
    } else {
      archivedSessions.add(item.compositeKey);
      persistUiState({ saveVisibility: false });
      render();
      showToast(`已从列表隐藏「${item.title}」。`);
    }
  }

  function migrateProjectUiKey(oldKey: string, newKey: string): void {
    if (!oldKey || !newKey || oldKey === newKey) return;
    if (pinnedProjects.delete(oldKey)) pinnedProjects.add(newKey);
    if (collapsedProjects.delete(oldKey)) collapsedProjects.add(newKey);
    if (expandedMoreProjects.delete(oldKey)) expandedMoreProjects.add(newKey);
    if (oldKey in projectSectionMap) {
      projectSectionMap[newKey] = projectSectionMap[oldKey]!;
      delete projectSectionMap[oldKey];
    }
    const idx = projectOrder.indexOf(oldKey);
    if (idx >= 0) {
      projectOrder = projectOrder.filter((k, i) => i === idx || k !== newKey);
      projectOrder[projectOrder.indexOf(oldKey)] = newKey;
    }
    persistUiState({ saveVisibility: false });
  }

  function reorderProjectKeys(sourceKey: string, targetKey: string): void {
    if (!sourceKey || !targetKey || sourceKey === targetKey) return;
    const currentKeys = Array.from(latestSidebarProjects.keys());
    const merged = [
      ...projectOrder.filter((k) => currentKeys.includes(k)),
      ...currentKeys.filter((k) => !projectOrder.includes(k)),
    ];
    const fromIdx = merged.indexOf(sourceKey);
    const toIdx = merged.indexOf(targetKey);
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;
    merged.splice(fromIdx, 1);
    merged.splice(toIdx, 0, sourceKey);
    projectOrder = merged;
    persistUiState({ saveVisibility: false });
    render();
  }

  function reorderSessionKeys(sourceKey: string, targetKey: string, scopeKeys: string[]): void {
    if (!sourceKey || !targetKey || sourceKey === targetKey) return;
    const merged = [
      ...sessionOrder.filter((k) => latestSidebarSessionItems.has(k) || scopeKeys.includes(k)),
      ...scopeKeys.filter((k) => !sessionOrder.includes(k)),
    ];
    const fromIdx = merged.indexOf(sourceKey);
    const toIdx = merged.indexOf(targetKey);
    if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return;
    merged.splice(fromIdx, 1);
    merged.splice(toIdx, 0, sourceKey);
    sessionOrder = merged;
    persistUiState({ saveVisibility: false });
    render();
  }

  function archiveAllChatsInProject(group: SidebarProjectGroup): void {
    let count = 0;
    for (const it of latestSidebarSessionItems.values()) {
      if (it.projectKey !== group.projectKey) continue;
      if (
        it.isRunning ||
        it.hasPendingApproval ||
        it.hasPendingFileLock ||
        it.hasPendingOutbound ||
        it.needsAttention ||
        it.isArchived
      ) {
        continue;
      }
      archivedSessions.add(it.compositeKey);
      count += 1;
    }
    if (count === 0) {
      showToast(`「${group.name}」中没有可归档的非运行中会话。`);
      return;
    }
    persistUiState({ saveVisibility: false });
    render();
    showToast(`已归档「${group.name}」下的 ${count} 条会话（可在筛选菜单查看已归档）。`);
  }

  function assignProjectSection(group: SidebarProjectGroup, sectionName: string | null): void {
    const cleaned = sectionName ? sectionName.replace(/\s+/g, ' ').trim().slice(0, 48) : '';
    if (cleaned) {
      if (!projectSections.includes(cleaned)) {
        projectSections = [...projectSections, cleaned];
      }
      projectSectionMap[group.projectKey] = cleaned;
    } else {
      delete projectSectionMap[group.projectKey];
    }
    persistUiState({ saveVisibility: false });

    if (group.isAuthorized && group.projectId && controller.updateProject && group.folders.length > 0) {
      const primaryId =
        group.folders.find((f) => f.isPrimary)?.workspaceId ??
        group.workspaceId ??
        group.folders[0]!.workspaceId;
      void controller
        .updateProject({
          projectId: group.projectId,
          name: group.name,
          folderWorkspaceIds: group.folders.map((f) => f.workspaceId),
          primaryWorkspaceId: primaryId,
          section: cleaned || null,
        })
        .catch(() => undefined);
    }
    render();
    showToast(
      cleaned
        ? `已将「${group.name}」移入分组「${cleaned}」。`
        : `已将「${group.name}」移出自定义分组。`,
    );
  }

  function openCreateProjectDialog(): void {
    closeSidebarMenu();
    if (!controller.createProject || !controller.pickFolderOnly) {
      void controller.pickWorkspace();
      return;
    }
    activeProjectModal?.close();
    activeProjectModal = openProjectModal(
      { mode: 'create' },
      {
        getAvailableWorkspaces: () => state?.workspaces ?? [],
        pickFolderOnly: () => controller.pickFolderOnly!(),
        cancelUncommittedFolders: controller.cancelUncommittedFolders,
        async onCreate({ name, folderWorkspaceIds, primaryWorkspaceId }) {
          const created = await controller.createProject!({
            name,
            folderWorkspaceIds,
            primaryWorkspaceId,
          });
          const nextKey = normalizeProjectKey(created?.name ?? name);
          if (!projectOrder.includes(nextKey)) {
            const currentKeys = Array.from(latestSidebarProjects.keys());
            projectOrder = [
              ...projectOrder.filter((k) => currentKeys.includes(k)),
              ...currentKeys.filter((k) => !projectOrder.includes(k)),
              nextKey,
            ];
            persistUiState({ saveVisibility: false });
          }
          showToast(
            folderWorkspaceIds.length > 1
              ? `已创建多文件夹项目「${name}」（共 ${folderWorkspaceIds.length} 个源文件夹）。`
              : `已创建项目「${name}」。`,
          );
        },
        async onUpdate() {},
        onClosed() {
          activeProjectModal = null;
        },
      },
      document,
    );
  }

  function openEditProjectDialog(group: SidebarProjectGroup): void {
    closeSidebarMenu();
    if (!group.isAuthorized || !group.projectId || !controller.updateProject || !controller.pickFolderOnly) {
      showToast('当前项目暂不支持编辑源文件夹。');
      return;
    }
    const existingFolders =
      group.folders.length > 0
        ? group.folders
        : group.workspaceId
          ? [
              {
                workspaceId: group.workspaceId,
                name: group.name,
                displayHint: group.displayHint,
                isPrimary: true,
              },
            ]
          : [];
    activeProjectModal?.close();
    activeProjectModal = openProjectModal(
      {
        mode: 'edit',
        projectId: group.projectId,
        projectKey: group.projectKey,
        name: group.name,
        folders: existingFolders,
        localSessionCount: group.localSessionCount,
        section: group.section,
      },
      {
        getAvailableWorkspaces: () => state?.workspaces ?? [],
        pickFolderOnly: () => controller.pickFolderOnly!(),
        cancelUncommittedFolders: controller.cancelUncommittedFolders,
        async onCreate() {},
        async onUpdate({ projectId, name, folderWorkspaceIds, primaryWorkspaceId }) {
          await controller.updateProject!({
            projectId,
            name,
            folderWorkspaceIds,
            primaryWorkspaceId,
          });
          const nextKey = normalizeProjectKey(name);
          if (nextKey !== group.projectKey) {
            migrateProjectUiKey(group.projectKey, nextKey);
          }
          showToast(
            folderWorkspaceIds.length > 1
              ? `已保存项目「${name}」（${folderWorkspaceIds.length} 个源文件夹）。`
              : `已保存项目「${name}」。`,
          );
        },
        async onRemoveProject({ removeLocalSessions }) {
          await executeDeleteProject(group, removeLocalSessions);
        },
        onClosed() {
          activeProjectModal = null;
        },
      },
      document,
    );
  }

  async function executeDeleteProject(
    group: SidebarProjectGroup,
    removeLocalSessions: boolean,
  ): Promise<void> {
    const cleanupLocalUi = (deletedKeys?: readonly string[]) => {
      if (removeLocalSessions || group.localSessionCount === 0) {
        pinnedProjects.delete(group.projectKey);
        collapsedProjects.delete(group.projectKey);
        expandedMoreProjects.delete(group.projectKey);
        delete projectSectionMap[group.projectKey];
        projectOrder = projectOrder.filter((k) => k !== group.projectKey);
      }
      if (removeLocalSessions) {
        const keys = new Set<string>(deletedKeys ?? []);
        for (const it of group.items) keys.add(it.compositeKey);
        for (const it of latestSidebarSessionItems.values()) {
          if (it.projectKey === group.projectKey) keys.add(it.compositeKey);
        }
        for (const ck of keys) {
          delete customTitles[ck];
          delete pinnedOverrides[ck];
          delete unreadOverrides[ck];
          archivedSessions.delete(ck);
        }
        sessionOrder = sessionOrder.filter((k) => !keys.has(k));
      }
      persistUiState({ saveVisibility: false });
      render();
    };

    if (controller.deleteProject) {
      const hasCustomProjectId = Boolean(
        group.isAuthorized && group.projectId && !group.projectId.startsWith('ws:'),
      );
      const res = await controller.deleteProject({
        projectKey: group.projectKey,
        ...(hasCustomProjectId && group.projectId ? { projectId: group.projectId } : {}),
        workspaceId: group.isAuthorized ? group.workspaceId : null,
        removeLocalSessions,
      });
      cleanupLocalUi(res?.deletedSessionKeys);
      if (group.isAuthorized && !removeLocalSessions && group.localSessionCount > 0) {
        showToast(
          `已撤销「${group.name}」的本地授权（保留 ${group.localSessionCount} 条本地会话记录，未删硬盘文件）。`,
        );
      } else if (group.isAuthorized) {
        showToast(`已移除项目「${group.name}」（未删除硬盘文件与原网页会话）。`);
      } else {
        showToast(`已移除「${group.name}」的本地会话记录（未删除原网页会话）。`);
      }
    } else if (group.isAuthorized && group.workspaceId && controller.revokeWorkspace) {
      await controller.revokeWorkspace(group.workspaceId);
      cleanupLocalUi();
      showToast(`已撤销项目「${group.name}」的本地授权（未删除硬盘文件）。`);
    } else {
      throw new Error('当前环境暂不支持删除项目文件夹。');
    }
  }

  function performDeleteProject(group: SidebarProjectGroup, removeLocalSessions: boolean): void {
    closeSidebarMenu();
    void executeDeleteProject(group, removeLocalSessions).catch((err) =>
      showToast(err instanceof Error ? err.message : String(err)),
    );
  }

  function positionFloatingMenu(
    menu: HTMLDivElement,
    anchorBtn: HTMLElement,
    opts: { fallbackW?: number; fallbackH?: number; preferRightEdge?: boolean } = {},
  ): void {
    const r = anchorBtn.getBoundingClientRect();
    const winW = window.innerWidth || document.documentElement?.clientWidth || 1280;
    const winH = window.innerHeight || document.documentElement?.clientHeight || 800;
    const menuW = menu.offsetWidth || opts.fallbackW || 196;
    const menuH = menu.offsetHeight || opts.fallbackH || 220;
    const rawLeft = opts.preferRightEdge ? r.right - menuW : r.left;
    const left = Math.max(8, Math.min(rawLeft, winW - menuW - 8));
    const preferBelow = r.bottom + 6 + menuH <= winH - 8;
    const top = preferBelow ? r.bottom + 6 : Math.max(8, r.top - menuH - 6);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }

  function positionFloatingSubmenu(submenu: HTMLDivElement, parentItemEl: HTMLElement): void {
    const r = parentItemEl.getBoundingClientRect();
    const winW = window.innerWidth || document.documentElement?.clientWidth || 1280;
    const winH = window.innerHeight || document.documentElement?.clientHeight || 800;
    const subW = submenu.offsetWidth || 184;
    const subH = submenu.offsetHeight || 136;
    const preferRight = r.right + 6 + subW <= winW - 8;
    const left = preferRight ? r.right + 6 : Math.max(8, r.left - subW - 6);
    const top = Math.max(8, Math.min(r.top - 4, winH - subH - 8));
    submenu.style.left = `${Math.round(left)}px`;
    submenu.style.top = `${Math.round(top)}px`;
  }

  function renderSidebarMenuPopover(anchorBtn: HTMLButtonElement): void {
    closeSidebarSubmenu();
    if (sidebarMenuPopoverEl) {
      sidebarMenuPopoverEl.remove();
      sidebarMenuPopoverEl = null;
    }
    if (!openSidebarMenu || !anchorBtn.isConnected) return;

    const menu = el('div', 'wb-sidebar-menu') as HTMLDivElement;
    menu.setAttribute('role', 'menu');

    const mkItem = (
      icon: WorkbenchIconName,
      label: string,
      opts: {
        testid?: string;
        danger?: boolean;
        checked?: boolean;
        shortcut?: string;
        hasSubmenu?: boolean;
        subOpen?: boolean;
        onClick: () => void;
      },
    ): HTMLButtonElement => {
      const btn = el(
        'button',
        `wb-sidebar-menu-item ${opts.danger ? 'is-danger' : ''} ${opts.subOpen ? 'has-sub-open' : ''}`.trim(),
      ) as HTMLButtonElement;
      btn.type = 'button';
      if (opts.testid) btn.dataset.testid = opts.testid;
      btn.setAttribute('role', opts.checked !== undefined ? 'menuitemcheckbox' : 'menuitem');
      if (opts.checked !== undefined) btn.setAttribute('aria-checked', String(opts.checked));
      if (opts.hasSubmenu) {
        btn.setAttribute('aria-haspopup', 'menu');
        btn.setAttribute('aria-expanded', String(Boolean(opts.subOpen)));
      }
      btn.append(
        createWorkbenchIcon(icon, 'wb-svg-icon wb-sidebar-menu-icon'),
        el('span', 'wb-sidebar-menu-label', label),
      );
      if (opts.shortcut) {
        btn.appendChild(el('span', 'wb-sidebar-menu-kbd', opts.shortcut));
      }
      if (opts.checked) {
        btn.appendChild(createWorkbenchIcon('check', 'wb-svg-icon wb-sidebar-menu-check'));
      }
      if (opts.hasSubmenu) {
        btn.appendChild(createWorkbenchIcon('chevron-right', 'wb-svg-icon wb-sidebar-menu-arrow'));
      }
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        opts.onClick();
      });
      return btn;
    };

    const showSubmenu = (
      triggerBtn: HTMLButtonElement,
      testid: string,
      populate: (sub: HTMLDivElement) => void,
    ): void => {
      closeSidebarSubmenu();
      const sub = el('div', 'wb-sidebar-menu wb-sidebar-submenu') as HTMLDivElement;
      sub.setAttribute('role', 'menu');
      sub.dataset.testid = testid;
      populate(sub);
      document.body.appendChild(sub);
      sidebarSubmenuEl = sub;
      triggerBtn.classList.add('has-sub-open');
      triggerBtn.setAttribute('aria-expanded', 'true');
      positionFloatingSubmenu(sub, triggerBtn);
    };

    let deferredSubmenu: (() => void) | null = null;

    const addDivider = () => menu.appendChild(el('div', 'wb-sidebar-menu-divider'));

    if (openSidebarMenu.kind === 'session') {
      const sessionMenuState = openSidebarMenu;
      const item = latestSidebarSessionItems.get(sessionMenuState.compositeKey);
      if (!item) {
        closeSidebarMenu();
        return;
      }
      menu.dataset.testid = 'wb-sidebar-item-menu';

      menu.appendChild(
        mkItem('pencil', '重命名', {
          testid: 'wb-sidebar-menu-rename',
          onClick: () => startInlineSessionRename(item),
        }),
      );
      menu.appendChild(
        mkItem('pin', item.isPinned ? '取消置顶' : '置顶此会话', {
          testid: 'wb-sidebar-menu-pin',
          onClick: () => {
            closeSidebarMenu();
            togglePinSession(item);
          },
        }),
      );
      if (item.projectKey && item.projectName) {
        const projKey = item.projectKey;
        const projName = item.projectName;
        const projPinned = pinnedProjects.has(projKey);
        menu.appendChild(
          mkItem('pin', projPinned ? '取消置顶项目' : '置顶整个项目', {
            testid: 'wb-sidebar-menu-pin-project',
            onClick: () => {
              closeSidebarMenu();
              togglePinProject(projKey, projName);
            },
          }),
        );
      }
      menu.appendChild(
        mkItem('mark-unread', item.isUnread ? '标为已读' : '标为未读', {
          testid: 'wb-sidebar-menu-unread',
          onClick: () => {
            closeSidebarMenu();
            toggleUnreadSession(item);
          },
        }),
      );

      addDivider();

      const shareUrl = buildConversationShareUrl(item.platform, item.conversationKey, item.route);
      menu.appendChild(
        mkItem('share', '分享会话', {
          testid: 'wb-sidebar-menu-share',
          onClick: () => {
            closeSidebarMenu();
            if (item.hasNativeEntry && controller.nativeSidebarAction) {
              void controller
                .nativeSidebarAction({
                  platform: item.platform,
                  conversationKey: item.conversationKey,
                  action: 'share',
                  titleHint: item.title,
                })
                .then((res) => {
                  if (res?.syncedNative) {
                    showToast('已在原网页打开分享对话窗口。');
                  } else {
                    void navigator.clipboard?.writeText(shareUrl);
                    showToast('已复制会话链接到剪贴板。');
                  }
                })
                .catch(() => {
                  void navigator.clipboard?.writeText(shareUrl);
                  showToast('已复制会话链接到剪贴板。');
                });
            } else {
              void navigator.clipboard?.writeText(shareUrl);
              showToast('已复制会话链接到剪贴板。');
            }
          },
        }),
      );
      menu.appendChild(
        mkItem('copy', '复制标题', {
          testid: 'wb-sidebar-menu-copy-title',
          onClick: () => {
            closeSidebarMenu();
            void navigator.clipboard?.writeText(item.title);
            showToast('已复制会话标题。');
          },
        }),
      );
      menu.appendChild(
        mkItem('link', '复制链接', {
          testid: 'wb-sidebar-menu-copy-link',
          onClick: () => {
            closeSidebarMenu();
            void navigator.clipboard?.writeText(shareUrl);
            showToast('已复制会话链接。');
          },
        }),
      );
      menu.appendChild(
        mkItem('external-link', '在新页面打开', {
          testid: 'wb-sidebar-menu-open-new-tab',
          onClick: () => {
            closeSidebarMenu();
            if (controller.switchConversation) {
              void controller
                .switchConversation({
                  platform: item.platform,
                  conversationKey: item.conversationKey,
                  route: item.route,
                  openInNewTab: true,
                })
                .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
            } else {
              window.open(shareUrl, '_blank', 'noopener');
            }
          },
        }),
      );
      if (item.platform === 'gemini' && item.hasNativeEntry && controller.nativeSidebarAction) {
        menu.appendChild(
          mkItem('notebook', '添加到 Notebook', {
            testid: 'wb-sidebar-menu-notebook',
            onClick: () => {
              closeSidebarMenu();
              void controller
                .nativeSidebarAction!({
                  platform: item.platform,
                  conversationKey: item.conversationKey,
                  action: 'add_to_notebook',
                  titleHint: item.title,
                })
                .then((res) => {
                  showToast(
                    res?.syncedNative
                      ? '已在 Gemini 网页触发「添加到 Notebook」。'
                      : (res?.reason ?? '当前页面未找到「添加到 Notebook」菜单项。'),
                  );
                })
                .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
            },
          }),
        );
      }

      addDivider();

      menu.appendChild(
        mkItem('archive', item.isArchived ? '取消归档' : '归档', {
          testid: 'wb-sidebar-menu-archive',
          onClick: () => {
            closeSidebarMenu();
            toggleArchiveSession(item);
          },
        }),
      );

      if (sessionMenuState.confirmDelete) {
        const confirmBox = el('div', 'wb-sidebar-delete-confirm');
        confirmBox.dataset.testid = 'wb-sidebar-delete-confirm';
        confirmBox.appendChild(
          el(
            'div',
            'wb-sidebar-delete-hint',
            item.hasLocalCheckpoint && item.hasNativeEntry
              ? '确认删除此会话？'
              : item.hasNativeEntry && !item.hasLocalCheckpoint
                ? '将在原网页删除此会话'
                : '确认移除本地会话记录？',
          ),
        );
        const btnRow = el('div', 'wb-sidebar-delete-btns');
        if (item.hasLocalCheckpoint) {
          const localBtn = el(
            'button',
            'wb-sidebar-confirm-btn danger',
            item.hasNativeEntry ? '仅删本地' : '确认删除',
          ) as HTMLButtonElement;
          localBtn.type = 'button';
          localBtn.dataset.testid = 'wb-sidebar-confirm-delete-local';
          localBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            performDeleteSession(item, false);
          });
          btnRow.appendChild(localBtn);
        }
        if (item.hasNativeEntry) {
          const nativeBtn = el(
            'button',
            'wb-sidebar-confirm-btn danger',
            item.hasLocalCheckpoint ? '同步删网页' : '确认删除',
          ) as HTMLButtonElement;
          nativeBtn.type = 'button';
          nativeBtn.dataset.testid = 'wb-sidebar-confirm-delete-native';
          nativeBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            performDeleteSession(item, true);
          });
          btnRow.appendChild(nativeBtn);
        }
        const cancelBtn = el('button', 'wb-sidebar-confirm-btn', '取消') as HTMLButtonElement;
        cancelBtn.type = 'button';
        cancelBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          openSidebarMenu = { kind: 'session', compositeKey: item.compositeKey, confirmDelete: false };
          renderSidebarMenuPopover(anchorBtn);
        });
        btnRow.appendChild(cancelBtn);
        confirmBox.appendChild(btnRow);
        menu.appendChild(confirmBox);
      } else {
        menu.appendChild(
          mkItem('trash', '删除', {
            testid: 'wb-sidebar-menu-delete',
            danger: true,
            onClick: () => {
              openSidebarMenu = {
                kind: 'session',
                compositeKey: item.compositeKey,
                confirmDelete: true,
              };
              renderSidebarMenuPopover(anchorBtn);
            },
          }),
        );
      }
    } else if (openSidebarMenu.kind === 'project') {
      const projectMenuState = openSidebarMenu;
      const group = latestSidebarProjects.get(projectMenuState.projectKey);
      if (!group) {
        closeSidebarMenu();
        return;
      }
      menu.dataset.testid = 'wb-sidebar-project-menu';
      const pinItem = mkItem('pin', group.isPinned ? '取消置顶' : '置顶', {
        testid: 'wb-sidebar-project-menu-pin',
        shortcut: 'P',
        onClick: () => {
          closeSidebarMenu();
          togglePinProject(group.projectKey, group.name);
        },
      });
      pinItem.addEventListener('mouseenter', () => closeSidebarSubmenu());
      menu.appendChild(pinItem);

      if (group.isAuthorized && group.projectId && controller.updateProject && controller.pickFolderOnly) {
        const editItem = mkItem('settings', '编辑项目', {
          testid: 'wb-sidebar-project-menu-edit',
          shortcut: 'E',
          onClick: () => openEditProjectDialog(group),
        });
        editItem.addEventListener('mouseenter', () => closeSidebarSubmenu());
        menu.appendChild(editItem);
      }

      addDivider();

      const openSectionSub = (secBtn: HTMLButtonElement) => {
        const allSectionNames = Array.from(
          new Set<string>([
            ...projectSections,
            ...Array.from(latestSidebarProjects.values())
              .map((g) => g.section)
              .filter((s): s is string => Boolean(s)),
          ]),
        );
        showSubmenu(secBtn, 'wb-sidebar-section-submenu', (sub) => {
          sub.appendChild(
            mkItem('folder', '无分组', {
              testid: 'wb-sidebar-section-none',
              checked: !group.section,
              onClick: () => {
                closeSidebarMenu();
                assignProjectSection(group, null);
              },
            }),
          );
          for (const secName of allSectionNames) {
            sub.appendChild(
              mkItem('list', secName, {
                checked: group.section === secName,
                onClick: () => {
                  closeSidebarMenu();
                  assignProjectSection(group, secName);
                },
              }),
            );
          }
          sub.appendChild(el('div', 'wb-sidebar-menu-divider'));
          const createRow = el('div', 'wb-sidebar-section-add');
          const secInput = el('input', 'wb-sidebar-section-input') as HTMLInputElement;
          secInput.type = 'text';
          secInput.dataset.testid = 'wb-sidebar-section-input';
          secInput.placeholder = '新建分组名…';
          secInput.maxLength = 48;
          secInput.addEventListener('click', (e) => e.stopPropagation());
          const commitNewSec = () => {
            const val = secInput.value.replace(/\s+/g, ' ').trim();
            if (!val) return;
            closeSidebarMenu();
            assignProjectSection(group, val);
          };
          secInput.addEventListener('keydown', (e) => {
            e.stopPropagation();
            if (e.key === 'Enter' && !e.isComposing) {
              e.preventDefault();
              commitNewSec();
            } else if (e.key === 'Escape') {
              closeSidebarSubmenu();
            }
          });
          const okBtn = el('button', 'wb-sidebar-confirm-btn', '添加') as HTMLButtonElement;
          okBtn.type = 'button';
          okBtn.dataset.testid = 'wb-sidebar-section-add-btn';
          okBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            commitNewSec();
          });
          createRow.append(secInput, okBtn);
          sub.appendChild(createRow);
        });
      };

      const sectionBtn = mkItem('list', '分组', {
        testid: 'wb-sidebar-project-menu-section',
        hasSubmenu: true,
        subOpen: projectMenuState.openSubmenu === 'section',
        onClick: () => {
          openSidebarMenu = {
            kind: 'project',
            projectKey: group.projectKey,
            openSubmenu: 'section',
          };
          openSectionSub(sectionBtn);
        },
      });
      sectionBtn.addEventListener('mouseenter', () => {
        if (openSidebarMenu?.kind === 'project') {
          openSidebarMenu.openSubmenu = 'section';
        }
        openSectionSub(sectionBtn);
      });
      menu.appendChild(sectionBtn);
      if (projectMenuState.openSubmenu === 'section') {
        deferredSubmenu = () => openSectionSub(sectionBtn);
      }

      addDivider();

      const archiveAllItem = mkItem('archive', '归档会话', {
        testid: 'wb-sidebar-project-menu-archive-all',
        shortcut: 'A',
        onClick: () => {
          closeSidebarMenu();
          archiveAllChatsInProject(group);
        },
      });
      archiveAllItem.addEventListener('mouseenter', () => closeSidebarSubmenu());
      menu.appendChild(archiveAllItem);

      addDivider();

      if (projectMenuState.confirmDelete) {
        const confirmBox = el('div', 'wb-sidebar-delete-confirm');
        confirmBox.dataset.testid = 'wb-sidebar-project-delete-confirm';
        const localCount = group.localSessionCount;
        confirmBox.appendChild(
          el(
            'div',
            'wb-sidebar-delete-hint',
            group.isAuthorized && localCount > 0
              ? `含 ${localCount} 条本地记录（不删硬盘文件与网页会话）`
              : group.isAuthorized
                ? '确认移除此项目？（不删硬盘文件）'
                : `确认清理 ${localCount} 条本地记录？（不删网页会话）`,
          ),
        );
        const btnRow = el('div', 'wb-sidebar-delete-btns');
        const confirmAllBtn = el(
          'button',
          'wb-sidebar-confirm-btn danger',
          group.isAuthorized && localCount > 0 ? '删除并清记录' : '确认移除',
        ) as HTMLButtonElement;
        confirmAllBtn.type = 'button';
        confirmAllBtn.dataset.testid = 'wb-sidebar-project-confirm-delete-all';
        confirmAllBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          performDeleteProject(group, true);
        });
        btnRow.appendChild(confirmAllBtn);

        if (group.isAuthorized && localCount > 0) {
          const revokeOnlyBtn = el(
            'button',
            'wb-sidebar-confirm-btn',
            '仅撤销授权',
          ) as HTMLButtonElement;
          revokeOnlyBtn.type = 'button';
          revokeOnlyBtn.dataset.testid = 'wb-sidebar-project-confirm-revoke-only';
          revokeOnlyBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            performDeleteProject(group, false);
          });
          btnRow.appendChild(revokeOnlyBtn);
        }

        const cancelBtn = el('button', 'wb-sidebar-confirm-btn', '取消') as HTMLButtonElement;
        cancelBtn.type = 'button';
        cancelBtn.dataset.testid = 'wb-sidebar-project-confirm-cancel';
        cancelBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          openSidebarMenu = {
            kind: 'project',
            projectKey: group.projectKey,
            confirmDelete: false,
          };
          renderSidebarMenuPopover(anchorBtn);
        });
        btnRow.appendChild(cancelBtn);
        confirmBox.appendChild(btnRow);
        menu.appendChild(confirmBox);
      } else {
        const delItem = mkItem('x', group.isAuthorized ? '移除项目' : '移除本地记录', {
          testid: 'wb-sidebar-project-menu-delete',
          danger: true,
          onClick: () => {
            openSidebarMenu = {
              kind: 'project',
              projectKey: group.projectKey,
              confirmDelete: true,
            };
            renderSidebarMenuPopover(anchorBtn);
          },
        });
        delItem.addEventListener('mouseenter', () => closeSidebarSubmenu());
        menu.appendChild(delItem);
      }
    } else {
      const filterState = openSidebarMenu;
      menu.dataset.testid = 'wb-sidebar-filter-menu';

      const openOrganizeSub = (trigger: HTMLButtonElement) => {
        showSubmenu(trigger, 'wb-sidebar-organize-submenu', (sub) => {
          sub.appendChild(
            mkItem('folder', '按项目分组', {
              testid: 'wb-sidebar-org-project',
              checked: sidebarOrganize === 'project',
              onClick: () => {
                sidebarOrganize = 'project';
                persistUiState({ saveVisibility: false });
                closeSidebarMenu();
                render();
              },
            }),
          );
          sub.appendChild(
            mkItem('monitor', '按通道分组', {
              testid: 'wb-sidebar-org-connection',
              checked: sidebarOrganize === 'connection',
              onClick: () => {
                sidebarOrganize = 'connection';
                persistUiState({ saveVisibility: false });
                closeSidebarMenu();
                render();
              },
            }),
          );
          sub.appendChild(
            mkItem('list', '单一列表', {
              testid: 'wb-sidebar-org-list',
              checked: sidebarOrganize === 'list',
              onClick: () => {
                sidebarOrganize = 'list';
                persistUiState({ saveVisibility: false });
                closeSidebarMenu();
                render();
              },
            }),
          );
        });
      };

      const openSortSub = (trigger: HTMLButtonElement) => {
        showSubmenu(trigger, 'wb-sidebar-sort-submenu', (sub) => {
          sub.appendChild(
            mkItem('calendar', '最近更新', {
              testid: 'wb-sidebar-sort-recent',
              checked: sidebarSort === 'recent',
              onClick: () => {
                sidebarSort = 'recent';
                persistUiState({ saveVisibility: false });
                closeSidebarMenu();
                render();
              },
            }),
          );
          sub.appendChild(
            mkItem('grip-vertical', '手动排序', {
              testid: 'wb-sidebar-sort-manual',
              checked: sidebarSort === 'manual',
              onClick: () => {
                sidebarSort = 'manual';
                persistUiState({ saveVisibility: false });
                closeSidebarMenu();
                render();
                showToast('已切换为手动排序，可拖动会话调整顺序。');
              },
            }),
          );
        });
      };

      const orgBtn = mkItem('sidebar-panel', '侧边栏分组', {
        testid: 'wb-sidebar-menu-organize',
        hasSubmenu: true,
        subOpen: filterState.openSubmenu === 'organize',
        onClick: () => {
          openSidebarMenu = { kind: 'filter', openSubmenu: 'organize' };
          openOrganizeSub(orgBtn);
        },
      });
      orgBtn.addEventListener('mouseenter', () => {
        if (openSidebarMenu?.kind === 'filter') openSidebarMenu.openSubmenu = 'organize';
        openOrganizeSub(orgBtn);
      });
      menu.appendChild(orgBtn);

      const sortBtn = mkItem('arrow-up-down', '会话排序', {
        testid: 'wb-sidebar-menu-sort',
        hasSubmenu: true,
        subOpen: filterState.openSubmenu === 'sort',
        onClick: () => {
          openSidebarMenu = { kind: 'filter', openSubmenu: 'sort' };
          openSortSub(sortBtn);
        },
      });
      sortBtn.addEventListener('mouseenter', () => {
        if (openSidebarMenu?.kind === 'filter') openSidebarMenu.openSubmenu = 'sort';
        openSortSub(sortBtn);
      });
      menu.appendChild(sortBtn);

      if (filterState.openSubmenu === 'organize') {
        deferredSubmenu = () => openOrganizeSub(orgBtn);
      } else if (filterState.openSubmenu === 'sort') {
        deferredSubmenu = () => openSortSub(sortBtn);
      }

      addDivider();
      const archivedItem = mkItem(
        'archive',
        latestArchivedCount > 0 ? `显示已归档 (${latestArchivedCount})` : '显示已归档',
        {
          testid: 'wb-sidebar-filter-archived',
          checked: showArchivedSessions,
          onClick: () => {
            showArchivedSessions = !showArchivedSessions;
            persistUiState({ saveVisibility: false });
            closeSidebarMenu();
            render();
          },
        },
      );
      archivedItem.addEventListener('mouseenter', () => closeSidebarSubmenu());
      menu.appendChild(archivedItem);

      if (sidebarOrganize !== 'list') {
        addDivider();
        const expAll = mkItem('chevron-down', '展开全部', {
          onClick: () => {
            collapsedProjects.clear();
            persistUiState({ saveVisibility: false });
            closeSidebarMenu();
            render();
          },
        });
        expAll.addEventListener('mouseenter', () => closeSidebarSubmenu());
        menu.appendChild(expAll);

        const colAll = mkItem('chevron-right', '收起全部', {
          onClick: () => {
            if (sidebarOrganize === 'connection') {
              collapsedProjects.add('conn:gemini');
              collapsedProjects.add('conn:aistudio');
            } else {
              for (const pk of latestSidebarProjects.keys()) {
                collapsedProjects.add(pk);
              }
            }
            persistUiState({ saveVisibility: false });
            closeSidebarMenu();
            render();
          },
        });
        colAll.addEventListener('mouseenter', () => closeSidebarSubmenu());
        menu.appendChild(colAll);
      }
    }

    document.body.appendChild(menu);
    sidebarMenuPopoverEl = menu;
    anchorBtn.setAttribute('aria-expanded', 'true');
    anchorBtn.classList.add('active');
    anchorBtn.closest('.wb-sidebar-item, .wb-sidebar-project-head')?.classList.add('menu-open');

    positionFloatingMenu(menu, anchorBtn, {
      fallbackW: 204,
      fallbackH:
        openSidebarMenu.kind === 'session'
          ? 300
          : openSidebarMenu.kind === 'project'
            ? openSidebarMenu.confirmDelete
              ? 260
              : 210
            : 184,
      preferRightEdge: false,
    });
    if (deferredSubmenu) {
      deferredSubmenu();
    }
  }

  function closeApprovalPopover(): void {
    approvalMenuOpen = false;
    if (approvalPopoverEl) {
      approvalPopoverEl.remove();
      approvalPopoverEl = null;
    }
    const btn = root.querySelector<HTMLButtonElement>('[data-testid="wb-approval-policy-btn"]');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function closeHandoffPopover(): void {
    handoffPopoverOpen = false;
    lastHandoffPopoverSig = null;
    if (handoffPopoverEl) {
      handoffPopoverEl.remove();
      handoffPopoverEl = null;
    }
    const btn =
      persistentHandoffLampBtnEl ??
      root.querySelector<HTMLButtonElement>('[data-testid="wb-handoff-lamp-btn"]');
    if (btn) {
      btn.setAttribute('aria-expanded', 'false');
      btn.classList.remove('open');
      const tipText = btn.dataset.handoffTip;
      if (tipText) {
        btn.dataset.tip = tipText;
      }
    }
  }

  function resolveLampSuggestions(activeCp: TaskCheckpoint | null): {
    isTaskInProgressForHandoff: boolean;
    deg: ReturnType<typeof isSessionDegraded> | null;
    showHandoff: boolean;
    lesson: ConversationLessonSuggestion;
    showLesson: boolean;
  } {
    const isTaskInProgressForHandoff = Boolean(
      activeCp &&
        activeCp.state !== 'COMPLETED' &&
        activeCp.state !== 'IDLE' &&
        activeCp.state !== 'FAILED' &&
        activeCp.state !== 'STOPPING',
    );
    const deg = activeCp ? isSessionDegraded(activeCp) : null;
    const showHandoff = Boolean(
      activeCp && deg?.degraded && (isTaskInProgressForHandoff || handoffClickedInCurrentRun),
    );
    const lesson = detectConversationLessonSuggestion(activeCp);
    const showLesson = Boolean(
      activeCp &&
        lesson.hasCandidate &&
        !lesson.alreadySaved &&
        !dismissedLessonKeys.has(lesson.evidenceKey) &&
        !savedLessonKeys.has(lesson.evidenceKey),
    );
    return {
      isTaskInProgressForHandoff,
      deg,
      showHandoff,
      lesson,
      showLesson,
    };
  }

  function dispatchLessonSave(
    target: LessonSaveTarget,
    suggestion: ConversationLessonSuggestion,
  ): void {
    const activeCp = state?.checkpoint ?? null;
    if (!activeCp) return;
    if (lessonSaveInFlight && lessonSaveInFlight.sessionId === activeCp.sessionId) return;
    const activeMode: PermissionMode = optimisticMode ?? state?.preferences.mode ?? 'edit';
    if (activeMode === 'ask') {
      showToast('当前为 Ask 只读模式，请先切换为 Edit 或 Agent 模式后再保存经验。');
      return;
    }

    const prompt =
      target === 'project_agents'
        ? buildSaveToProjectAgentsPrompt(suggestion, activeCp.projectName)
        : buildSaveToGlobalLessonsPrompt(suggestion);
    const targetLabel =
      target === 'project_agents' ? '本项目 AGENTS.md' : '用户经验库';

    const isActiveRun = [
      'BINDING',
      'WAIT_AI',
      'PARSE',
      'APPROVAL',
      'EXECUTE',
      'WAIT_SUBAGENTS',
      'WAIT_JOBS',
      'CHECKPOINT',
      'SEND_RESULT',
    ].includes(activeCp.state);
    const selectedWsId =
      state?.preferences.selectedWorkspaceId ?? state?.workspaces[0]?.workspaceId ?? null;
    const canContinueExisting = canContinueConversationThread({
      checkpoint: activeCp,
      isActiveRun,
      hasContinueHandler: Boolean(controller.continueTask),
      selectedWorkspaceId: selectedWsId,
      activeTab: state?.activeTabGemini,
    });

    const saveSessionId = activeCp.sessionId;
    lessonSaveInFlight = { sessionId: saveSessionId, target };
    savedLessonKeys.add(suggestion.evidenceKey);
    seenLessonKeys.add(suggestion.evidenceKey);
    closeHandoffPopover();
    stickyBottom = true;
    showScrollBtn = false;
    pinStreamToBottom();
    render();

    void (async () => {
      if (isActiveRun) {
        if (controller.enqueueFollowUp) {
          await controller.enqueueFollowUp(prompt);
          showToast(`已将「保存到${targetLabel}」加入发送队列，当前任务完成后自动执行。`);
        } else {
          await controller.enqueueSteering(prompt);
          showToast(`已将「保存到${targetLabel}」加入运行中纠偏队列。`);
        }
      } else if (canContinueExisting && controller.continueTask) {
        await controller.continueTask(prompt);
        showToast(`已发送「保存到${targetLabel}」指令。`);
      } else {
        await controller.startTask(prompt);
        showToast(`已发送「保存到${targetLabel}」指令。`);
      }
      markComposerIntroPlaceholderUsed(isActiveRun);
    })()
      .catch((err) => {
        savedLessonKeys.delete(suggestion.evidenceKey);
        showToast(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (lessonSaveInFlight?.sessionId === saveSessionId) {
          lessonSaveInFlight = null;
        }
        render();
      });
  }

  function renderHandoffPopover(anchorBtn: HTMLButtonElement): void {
    if (handoffPopoverEl) {
      handoffPopoverEl.remove();
      handoffPopoverEl = null;
    }
    const activeCp = state?.checkpoint ?? null;
    if (!handoffPopoverOpen || !anchorBtn.isConnected || !activeCp) return;
    const { deg, showHandoff, lesson, showLesson } = resolveLampSuggestions(activeCp);
    if (!showHandoff && !showLesson) {
      closeHandoffPopover();
      return;
    }

    const activeMode: PermissionMode = optimisticMode ?? state?.preferences.mode ?? 'edit';
    const popoverTitle =
      showLesson && showHandoff
        ? '会话优化与经验沉淀'
        : showLesson
          ? '经验沉淀提示'
          : '会话优化建议';

    const pop = el('div', 'wb-handoff-popover') as HTMLDivElement;
    pop.dataset.testid = 'wb-handoff-popover';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', popoverTitle);

    const head = el('div', 'wb-handoff-popover-head');
    const titleWrap = el('div', 'wb-handoff-popover-title-wrap');
    const titleIcon = el('span', 'wb-handoff-popover-badge');
    titleIcon.appendChild(createWorkbenchIcon('lightbulb', 'wb-svg-icon'));
    titleWrap.append(titleIcon, el('span', 'wb-handoff-popover-title', popoverTitle));

    const closeBtn = el('button', 'wb-handoff-popover-close') as HTMLButtonElement;
    closeBtn.type = 'button';
    closeBtn.dataset.testid = 'wb-handoff-popover-close';
    closeBtn.setAttribute('aria-label', '关闭提示弹窗');
    closeBtn.appendChild(createWorkbenchIcon('x', 'wb-svg-icon'));
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeHandoffPopover();
      render();
    });
    head.append(titleWrap, closeBtn);
    pop.appendChild(head);

    if (showLesson) {
      const lessonSec = el('div', 'wb-lesson-popover-section');
      lessonSec.dataset.testid = 'wb-lesson-suggestion-section';
      if (showHandoff) {
        lessonSec.appendChild(el('div', 'wb-popover-section-kicker', '可存储经验'));
      }
      const lessonSummary = el(
        'div',
        'wb-handoff-popover-summary',
        '这次对话中存在可存储的经验，是否保存到本项目 AGENTS.md 或用户经验库？',
      );
      const lessonDesc = el(
        'div',
        'wb-handoff-popover-desc',
        `${lesson.detailText}项目专属目录/脚本规范建议保存到本项目 AGENTS.md；跨项目通用排错经验建议存入用户经验库（~/.gcb/lessons）。`,
      );
      lessonSec.append(lessonSummary, lessonDesc);

      if (activeMode === 'ask') {
        const askNote = el(
          'div',
          'wb-lesson-popover-mode-note',
          '当前为 Ask 只读模式，请先切换为 Edit 或 Agent 模式后再保存。',
        );
        askNote.dataset.testid = 'wb-lesson-ask-mode-note';
        lessonSec.appendChild(askNote);
      }

      const activeLessonSaveTarget =
        lessonSaveInFlight?.sessionId === activeCp.sessionId ? lessonSaveInFlight.target : null;
      const lessonActions = el('div', 'wb-lesson-popover-actions');
      const saveProjectBtn = el(
        'button',
        'wb-btn wb-lesson-popover-btn',
        activeLessonSaveTarget === 'project_agents' ? '正在发送...' : '保存到本项目 AGENTS.md',
      ) as HTMLButtonElement;
      saveProjectBtn.type = 'button';
      saveProjectBtn.dataset.testid = 'wb-btn-save-project-agents';
      saveProjectBtn.disabled = activeMode === 'ask' || activeLessonSaveTarget !== null;
      saveProjectBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        dispatchLessonSave('project_agents', lesson);
      });

      const saveGlobalBtn = el(
        'button',
        'wb-btn wb-btn-primary wb-lesson-popover-btn',
        activeLessonSaveTarget === 'global_lessons' ? '正在发送...' : '保存到用户经验库',
      ) as HTMLButtonElement;
      saveGlobalBtn.type = 'button';
      saveGlobalBtn.dataset.testid = 'wb-btn-save-global-lesson';
      saveGlobalBtn.disabled = activeMode === 'ask' || activeLessonSaveTarget !== null;
      saveGlobalBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        dispatchLessonSave('global_lessons', lesson);
      });

      lessonActions.append(saveProjectBtn, saveGlobalBtn);
      lessonSec.appendChild(lessonActions);

      const lessonFoot = el('div', 'wb-lesson-popover-foot');
      const dismissBtn = el(
        'button',
        'wb-lesson-dismiss-btn',
        '暂不保存',
      ) as HTMLButtonElement;
      dismissBtn.type = 'button';
      dismissBtn.dataset.testid = 'wb-btn-dismiss-lesson-hint';
      dismissBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        dismissedLessonKeys.add(lesson.evidenceKey);
        seenLessonKeys.add(lesson.evidenceKey);
        if (!showHandoff) {
          closeHandoffPopover();
        }
        render();
      });
      lessonFoot.appendChild(dismissBtn);
      lessonSec.appendChild(lessonFoot);
      pop.appendChild(lessonSec);
    }

    if (showLesson && showHandoff) {
      pop.appendChild(el('div', 'wb-handoff-popover-divider'));
    }

    if (showHandoff && deg) {
      const handoffSec = el('div', 'wb-handoff-popover-section');
      handoffSec.dataset.testid = 'wb-handoff-section';
      if (showLesson) {
        handoffSec.appendChild(el('div', 'wb-popover-section-kicker', '新会话接续'));
      }
      const ttftPart = deg.avgTtftMs ? ` · 平均首字延迟 ${(deg.avgTtftMs / 1000).toFixed(1)}s` : '';
      const summary = el(
        'div',
        'wb-handoff-popover-summary',
        `会话较长（${deg.reason}${ttftPart}）· 建议新会话接续以保持响应速度`,
      );
      const desc = el(
        'div',
        'wb-handoff-popover-desc',
        '将自动打包原任务目标、当前进度摘要与已修改文件列表，在干净的新会话中无缝续跑。',
      );

      const actions = el('div', 'wb-handoff-popover-actions');
      const handoffBtn = el(
        'button',
        'wb-btn wb-btn-primary wb-handoff-popover-cta',
        handoffInFlight ? '正在开启新会话接续...' : '开启新会话接续 (Checkpoint Handoff)',
      ) as HTMLButtonElement;
      handoffBtn.type = 'button';
      handoffBtn.disabled = handoffInFlight;
      handoffBtn.dataset.testid = 'wb-btn-checkpoint-handoff';
      handoffBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (handoffInFlight) return;
        const latestCp = state?.checkpoint;
        if (!latestCp) return;
        handoffInFlight = true;
        const prompt = buildCheckpointHandoffPrompt(latestCp);
        closeHandoffPopover();
        handoffClickedInCurrentRun = false;
        render();
        void (async () => {
          if (controller.resetSession) {
            await controller.resetSession({ forceInPlace: true });
          }
          await controller.startTask(prompt);
        })()
          .catch((err) => showToast(err instanceof Error ? err.message : String(err)))
          .finally(() => {
            handoffInFlight = false;
            render();
          });
      });
      actions.appendChild(handoffBtn);
      handoffSec.append(summary, desc, actions);
      pop.appendChild(handoffSec);
    }

    document.body.appendChild(pop);
    handoffPopoverEl = pop;
    const popoverLessonSaveTarget =
      lessonSaveInFlight?.sessionId === activeCp.sessionId ? lessonSaveInFlight.target : '';
    lastHandoffPopoverSig = [
      activeCp.sessionId,
      activeCp.round,
      showHandoff ? 1 : 0,
      deg?.injectedKiB ?? 0,
      deg?.avgTtftMs ?? '',
      handoffInFlight ? 1 : 0,
      showLesson ? 1 : 0,
      lesson.evidenceKey,
      lesson.recovered ? 1 : 0,
      popoverLessonSaveTarget,
      activeMode,
    ].join('|');
    anchorBtn.setAttribute('aria-expanded', 'true');
    anchorBtn.classList.add('open');
    delete anchorBtn.dataset.tip;
    hideTip();

    const r = anchorBtn.getBoundingClientRect();
    const winW = window.innerWidth || document.documentElement?.clientWidth || 1280;
    const popW = pop.offsetWidth || 356;
    const popH = pop.offsetHeight || 168;
    const left = Math.max(8, Math.min(r.right - popW, winW - popW - 8));
    const top = Math.max(8, r.top - popH - 10);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  function closeQueueMoreMenu(): void {
    openQueueMenuId = null;
    if (queueMenuPopoverEl) {
      queueMenuPopoverEl.remove();
      queueMenuPopoverEl = null;
    }
    for (const btn of Array.from(
      root.querySelectorAll<HTMLButtonElement>('[data-testid="wb-queued-msg-more"]'),
    )) {
      btn.setAttribute('aria-expanded', 'false');
      btn.classList.remove('active');
    }
  }

  function iconForApprovalPolicy(policy: ApprovalPolicy): WorkbenchIconName {
    if (policy === 'full_access') return 'shield-alert';
    if (policy === 'smart') return 'shield-check';
    return 'hand';
  }

  function selectApprovalPolicy(policy: ApprovalPolicy): void {
    closeApprovalPopover();
    const curMode = state?.preferences.mode ?? 'edit';
    const hadPending = Boolean(state?.checkpoint?.pendingApproval);
    void controller
      .updatePreferences({ approvalPolicy: policy })
      .then(() => {
        if (policy === 'full_access') {
          if (curMode === 'ask') {
            showToast('已切换为 Full access（当前为 Ask 只读模式，写入与命令仍受限）。');
          } else if (hadPending) {
            showToast('已开启 Full access，正在自动放行当前及后续受控操作。');
          } else {
            showToast('已开启 Full access：将自动放行工作区内编辑、命令与 MCP 工具。');
          }
        } else if (policy === 'smart') {
          showToast('已切换为智能放行：常规操作自动执行，潜在风险仍会弹窗审批。');
        } else {
          showToast('已切换为每次询问：按权限模式请求人工审批。');
        }
      })
      .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
  }

  function renderApprovalPopover(anchorBtn: HTMLButtonElement): void {
    if (approvalPopoverEl) {
      approvalPopoverEl.remove();
      approvalPopoverEl = null;
    }
    if (!approvalMenuOpen || !anchorBtn.isConnected) return;

    const currentPolicy: ApprovalPolicy = state?.preferences.approvalPolicy ?? 'ask';
    const currentMode: PermissionMode = state?.preferences.mode ?? 'edit';

    const pop = el('div', 'wb-approval-popover') as HTMLDivElement;
    pop.dataset.testid = 'wb-approval-policy-menu';
    pop.setAttribute('role', 'menu');

    const header = el('div', 'wb-approval-popover-head');
    header.append(
      el('span', 'wb-approval-popover-title', '如何审批本地操作？'),
      el('span', 'wb-approval-popover-hint', '保留审计日志'),
    );
    pop.appendChild(header);

    for (const opt of APPROVAL_POLICY_OPTIONS) {
      const isSelected = currentPolicy === opt.id;
      const row = el(
        'button',
        `wb-approval-opt ${opt.danger ? 'is-danger' : ''} ${isSelected ? 'active' : ''}`.trim(),
      ) as HTMLButtonElement;
      row.type = 'button';
      row.dataset.testid = `wb-approval-policy-opt-${opt.id}`;
      row.setAttribute('role', 'menuitemradio');
      row.setAttribute('aria-checked', String(isSelected));

      const iconWrap = el('span', 'wb-approval-opt-icon');
      iconWrap.appendChild(createWorkbenchIcon(iconForApprovalPolicy(opt.id), 'wb-svg-icon'));

      const textWrap = el('span', 'wb-approval-opt-body');
      textWrap.append(
        el('span', 'wb-approval-opt-label', opt.label),
        el('span', 'wb-approval-opt-desc', opt.description),
      );

      const checkWrap = el('span', 'wb-approval-opt-check');
      if (isSelected) {
        checkWrap.appendChild(createWorkbenchIcon('check', 'wb-svg-icon'));
      }

      row.append(iconWrap, textWrap, checkWrap);
      row.addEventListener('click', (e) => {
        e.stopPropagation();
        selectApprovalPolicy(opt.id);
      });
      pop.appendChild(row);
    }

    if (currentMode === 'ask') {
      pop.appendChild(
        el(
          'div',
          'wb-approval-popover-foot',
          '当前为 Ask 只读模式：如需修改文件或执行命令，请同时切换至 Edit / Agent。',
        ),
      );
    }

    document.body.appendChild(pop);
    approvalPopoverEl = pop;
    anchorBtn.setAttribute('aria-expanded', 'true');

    const r = anchorBtn.getBoundingClientRect();
    const winW = window.innerWidth || document.documentElement?.clientWidth || 1280;
    const popW = pop.offsetWidth || 318;
    const popH = pop.offsetHeight || 200;
    const left = Math.max(8, Math.min(r.left, winW - popW - 8));
    const top = Math.max(8, r.top - popH - 8);
    pop.style.left = `${Math.round(left)}px`;
    pop.style.top = `${Math.round(top)}px`;
  }

  function editQueuedItemInComposer(item: QueuedFollowUpMessage): void {
    closeQueueMoreMenu();
    draftText = draftText.trim() ? `${item.text}\n${draftText}` : item.text;
    void controller
      .deleteQueuedFollowUp?.(item.id)
      .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
    render();
    if (item.images && item.images.length > 0) {
      controller.restoreComposerImages?.(item.images);
    }
    const ta = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]');
    if (ta) {
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    }
  }

  function renderQueueMoreMenu(item: QueuedFollowUpMessage, anchorBtn: HTMLButtonElement): void {
    if (queueMenuPopoverEl) {
      queueMenuPopoverEl.remove();
      queueMenuPopoverEl = null;
    }
    if (openQueueMenuId !== item.id || !anchorBtn.isConnected) return;

    const currentBehavior: FollowUpBehavior = state?.preferences.followUpBehavior ?? 'queue';
    const menu = el('div', 'wb-queue-more-menu') as HTMLDivElement;
    menu.dataset.testid = 'wb-queued-more-menu';
    menu.setAttribute('role', 'menu');

    const mkItem = (
      icon: WorkbenchIconName,
      label: string,
      testid: string,
      onClick: () => void,
    ): HTMLButtonElement => {
      const btn = el('button', 'wb-queue-menu-item') as HTMLButtonElement;
      btn.type = 'button';
      btn.dataset.testid = testid;
      btn.setAttribute('role', 'menuitem');
      btn.append(createWorkbenchIcon(icon, 'wb-svg-icon'), el('span', undefined, label));
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeQueueMoreMenu();
        onClick();
      });
      return btn;
    };

    menu.appendChild(
      mkItem('pencil', '编辑消息', 'wb-queued-menu-edit', () => {
        editQueuedItemInComposer(item);
      }),
    );

    const nextBehavior: FollowUpBehavior = currentBehavior === 'queue' ? 'steer' : 'queue';
    menu.appendChild(
      mkItem(
        'list-return',
        currentBehavior === 'queue' ? '关闭排队' : '开启排队',
        'wb-queued-menu-toggle-queue',
        () => {
          void controller
            .updatePreferences({ followUpBehavior: nextBehavior })
            .then(() =>
              showToast(
                nextBehavior === 'steer'
                  ? '已关闭默认排队：运行中 Enter 将直接插队（Ctrl+Enter 可临时排队）。'
                  : '已开启默认排队：运行中 Enter 将加入队列（Ctrl+Enter 可直接插队）。',
              ),
            )
            .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
        },
      ),
    );

    document.body.appendChild(menu);
    queueMenuPopoverEl = menu;
    anchorBtn.setAttribute('aria-expanded', 'true');
    anchorBtn.classList.add('active');

    const r = anchorBtn.getBoundingClientRect();
    const winW = window.innerWidth || document.documentElement?.clientWidth || 1280;
    const winH = window.innerHeight || document.documentElement?.clientHeight || 800;
    const menuW = menu.offsetWidth || 168;
    const menuH = menu.offsetHeight || 82;
    const left = Math.max(8, Math.min(r.right - menuW, winW - menuW - 8));
    const preferBelow = r.bottom + 6 + menuH <= winH - 8;
    const top = preferBelow ? r.bottom + 6 : Math.max(8, r.top - menuH - 6);
    menu.style.left = `${Math.round(left)}px`;
    menu.style.top = `${Math.round(top)}px`;
  }

  const onDocPopoverClick = (e: MouseEvent) => {
    if (wasConnected && !root.isConnected) {
      clearLeftOverlayEntering();
      closeModePopover();
      closeApprovalPopover();
      closeHandoffPopover();
      closeQueueMoreMenu();
      closeSidebarMenu();
      hideTip(true);
      hideSessionTip(true);
      document.removeEventListener('click', onDocPopoverClick);
      document.removeEventListener('keydown', onDocPopoverKeyDown);
      return;
    }
    const target = e.target as Node | null;
    if (modeMenuOpen) {
      const mBtn = root.querySelector('[data-testid="wb-mode-picker-btn"]');
      if (
        !(modePopoverEl && target && modePopoverEl.contains(target)) &&
        !(mBtn && target && mBtn.contains(target))
      ) {
        closeModePopover();
      }
    }
    if (approvalMenuOpen) {
      const btn = root.querySelector('[data-testid="wb-approval-policy-btn"]');
      if (
        !(approvalPopoverEl && target && approvalPopoverEl.contains(target)) &&
        !(btn && target && btn.contains(target))
      ) {
        closeApprovalPopover();
      }
    }
    if (handoffPopoverOpen) {
      const hBtn =
        persistentHandoffLampBtnEl ?? root.querySelector('[data-testid="wb-handoff-lamp-btn"]');
      if (
        !(handoffPopoverEl && target && handoffPopoverEl.contains(target)) &&
        !(hBtn && target && hBtn.contains(target))
      ) {
        closeHandoffPopover();
        render();
      }
    }
    if (openQueueMenuId !== null) {
      const hitMore =
        target instanceof HTMLElement &&
        Boolean(target.closest('[data-testid="wb-queued-msg-more"]'));
      if (!(queueMenuPopoverEl && target && queueMenuPopoverEl.contains(target)) && !hitMore) {
        closeQueueMoreMenu();
      }
    }
    if (openSidebarMenu !== null) {
      const hitTrigger =
        target instanceof HTMLElement &&
        Boolean(
          target.closest(
            '[data-testid="wb-sidebar-item-more"], [data-testid="wb-sidebar-project-more"], [data-testid="wb-sidebar-filter-btn"]',
          ),
        );
      if (
        !(sidebarMenuPopoverEl && target && sidebarMenuPopoverEl.contains(target)) &&
        !(sidebarSubmenuEl && target && sidebarSubmenuEl.contains(target)) &&
        !hitTrigger
      ) {
        closeSidebarMenu();
      }
    }
    if (
      pinnedPromptExpanded &&
      !(persistentPinnedPromptBubbleEl && target && persistentPinnedPromptBubbleEl.contains(target))
    ) {
      setPinnedPromptExpanded(false);
    }
  };

  const onDocPopoverKeyDown = (e: KeyboardEvent) => {
    if (wasConnected && !root.isConnected) {
      clearLeftOverlayEntering();
      clearPinnedJumpHighlight();
      closeModePopover();
      closeApprovalPopover();
      closeHandoffPopover();
      closeQueueMoreMenu();
      closeSidebarMenu();
      activeProjectModal?.close();
      hideTip(true);
      hideSessionTip(true);
      document.removeEventListener('click', onDocPopoverClick);
      document.removeEventListener('keydown', onDocPopoverKeyDown);
      return;
    }
    if (e.key === 'Escape') {
      hideTip();
      hideSessionTip();
      const hadHandoff = handoffPopoverOpen;
      const hadPopover =
        modeMenuOpen ||
        approvalMenuOpen ||
        handoffPopoverOpen ||
        openQueueMenuId !== null ||
        openSidebarMenu !== null ||
        pinnedPromptExpanded;
      if (modeMenuOpen) closeModePopover();
      if (approvalMenuOpen) closeApprovalPopover();
      if (handoffPopoverOpen) closeHandoffPopover();
      if (openQueueMenuId !== null) closeQueueMoreMenu();
      if (openSidebarMenu !== null) closeSidebarMenu();
      if (pinnedPromptExpanded) {
        setPinnedPromptExpanded(false);
        if (document.activeElement === persistentPinnedPromptToggleBtnEl) {
          persistentPinnedPromptToggleBtnEl?.blur();
        }
      }
      if (hadHandoff) {
        render();
      } else if (!hadPopover && leftOverlayOpen) {
        leftOverlayOpen = false;
        render();
      }
      return;
    }
    if (
      openSidebarMenu?.kind === 'project' &&
      !openSidebarMenu.confirmDelete &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey
    ) {
      const activeTag = (document.activeElement?.tagName ?? '').toLowerCase();
      if (activeTag === 'input' || activeTag === 'textarea') return;
      const grp = latestSidebarProjects.get(openSidebarMenu.projectKey);
      if (!grp) return;
      const lower = e.key.toLowerCase();
      if (lower === 'p') {
        e.preventDefault();
        closeSidebarMenu();
        togglePinProject(grp.projectKey, grp.name);
      } else if (
        lower === 'e' &&
        grp.isAuthorized &&
        grp.projectId &&
        controller.updateProject &&
        controller.pickFolderOnly
      ) {
        e.preventDefault();
        openEditProjectDialog(grp);
      } else if (lower === 'a') {
        e.preventDefault();
        closeSidebarMenu();
        archiveAllChatsInProject(grp);
      }
    }
  };

  document.addEventListener('click', onDocPopoverClick);
  document.addEventListener('keydown', onDocPopoverKeyDown);

  const onWindowResize = () => {
    if (wasConnected && !root.isConnected) {
      clearLeftOverlayEntering();
      clearPinnedJumpHighlight();
      finishPaneResize();
      closeModePopover();
      closeApprovalPopover();
      closeHandoffPopover();
      closeQueueMoreMenu();
      closeSidebarMenu();
      hideTip(true);
      hideSessionTip(true);
      document.removeEventListener('click', onDocPopoverClick);
      document.removeEventListener('keydown', onDocPopoverKeyDown);
      window.removeEventListener('resize', onWindowResize);
      return;
    }
    if (root.isConnected) {
      wasConnected = true;
    }
    const layout = root.querySelector<HTMLElement>('.wb-layout');
    if (!layout) return;
    if (activeResize) {
      activeResize.containerWidth = getLayoutContainerWidth(layout);
    }
    applyPaneWidths(layout);
    const compTa = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]');
    if (compTa) {
      autoResizeTextarea(compTa, {
        minHeightPx: COMPOSER_TEXTAREA_MIN_HEIGHT_PX,
        maxHeightPx: COMPOSER_TEXTAREA_MAX_HEIGHT_PX,
      });
    }
    if (modeMenuOpen) {
      const mBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-mode-picker-btn"]');
      if (mBtn) renderModePopover(mBtn);
    }
    if (approvalMenuOpen) {
      const aBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-approval-policy-btn"]');
      if (aBtn) renderApprovalPopover(aBtn);
    }
    if (handoffPopoverOpen) {
      const hBtn =
        persistentHandoffLampBtnEl ??
        root.querySelector<HTMLButtonElement>('[data-testid="wb-handoff-lamp-btn"]');
      if (hBtn) renderHandoffPopover(hBtn);
    }
    if (openSidebarMenu) {
      closeSidebarMenu();
    }
    const nextLeftAutoCollapsed = getViewportWidth() <= HIDE_LEFT_BREAKPOINT_PX;
    if (nextLeftAutoCollapsed !== lastLeftAutoCollapsed) {
      lastLeftAutoCollapsed = nextLeftAutoCollapsed;
      if (!nextLeftAutoCollapsed && leftOverlayOpen) {
        leftOverlayOpen = false;
      }
      render();
    }
    scheduleSyncPinnedPrompt();
    if (
      persistentPinnedPromptRailEl &&
      !persistentPinnedPromptRailEl.hidden &&
      !pinnedPromptExpanded
    ) {
      schedulePinnedPromptOverflowCheck();
    }
  };
  window.addEventListener('resize', onWindowResize);

  function renderDiffLines(container: HTMLElement, diffText: string): void {
    const box = el('div', 'wb-diff-box');
    for (const line of diffText.split(/\r?\n/)) {
      const cls =
        line.startsWith('+') && !line.startsWith('+++')
          ? 'add'
          : line.startsWith('-') && !line.startsWith('---')
            ? 'del'
            : line.startsWith('@@')
              ? 'hunk'
              : '';
      box.appendChild(el('div', `wb-diff-line ${cls}`.trim(), line));
    }
    container.appendChild(box);
  }

  function iconForToolCategory(cat: ToolActivityCategory): WorkbenchIconName {
    switch (cat) {
      case 'command':
        return 'terminal';
      case 'read':
        return 'file-text';
      case 'search':
        return 'search';
      case 'edit':
        return 'pencil';
      case 'mcp':
        return 'plug';
      default:
        return 'layers';
    }
  }

  function iconForArtifact(kind: TurnArtifactLink['icon']): WorkbenchIconName {
    switch (kind) {
      case 'json':
        return 'braces';
      case 'folder':
        return 'folder';
      case 'doc':
        return 'file-text';
      default:
        return 'file-code';
    }
  }

  function iconForAgentRole(role: SubagentRoleName): WorkbenchIconName {
    switch (role) {
      case 'explore':
        return 'agent-explore';
      case 'coder':
        return 'agent-coder';
      case 'verifier':
        return 'agent-verifier';
      case 'reviewer':
        return 'agent-reviewer';
    }
  }

  function sanitizeAssistantProse(raw: string): string {
    const cached = sanitizeProseCache.get(raw);
    if (cached !== undefined) return cached;
    const cleaned = stripRenderedGcbBlocks(raw)
      .replace(/\s*(?:Code\s+snippet|代码片段)\s*$/gim, '')
      .trim();
    if (sanitizeProseCache.size >= 512) {
      const oldestKey = sanitizeProseCache.keys().next().value;
      if (oldestKey !== undefined) sanitizeProseCache.delete(oldestKey);
    }
    sanitizeProseCache.set(raw, cleaned);
    return cleaned;
  }

  function formatShortTime(timestampMs: number): string {
    try {
      return new Date(timestampMs).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return '';
    }
  }

  function fleetJumpTargetKey(target: FleetJumpTarget): string | null {
    if (target.kind === 'job') return `job:${target.jobId}`;
    if (target.kind === 'subagent') return `sub:${target.subagentId}`;
    return null;
  }

  function findFleetTargetElement(
    container: HTMLElement,
    target: FleetJumpTarget,
  ): HTMLElement | null {
    if (target.kind === 'job') {
      const cards = container.querySelectorAll<HTMLElement>('[data-job-id]');
      for (const card of cards) {
        if (card.dataset.jobId === target.jobId) return card;
      }
      return null;
    }
    if (target.kind === 'subagent') {
      const cards = container.querySelectorAll<HTMLElement>('[data-subagent-id]');
      for (const card of cards) {
        if (card.dataset.subagentId === target.subagentId) return card;
      }
      return null;
    }
    return null;
  }

  function scrollRightInspectorToElement(
    container: HTMLElement,
    targetEl: HTMLElement,
    smooth: boolean,
  ): void {
    const cRect = container.getBoundingClientRect();
    const tRect = targetEl.getBoundingClientRect();
    if (cRect.height > 0 && tRect.height > 0) {
      const relativeTop = tRect.top - cRect.top + container.scrollTop;
      const desiredTop =
        tRect.height < cRect.height
          ? Math.max(0, relativeTop - Math.round((cRect.height - tRect.height) / 3))
          : Math.max(0, relativeTop - 12);
      if (smooth && typeof container.scrollTo === 'function') {
        try {
          container.scrollTo({ top: desiredTop, behavior: 'smooth' });
          return;
        } catch {
          // fallback below
        }
      }
      container.scrollTop = desiredTop;
      return;
    }
    if (typeof targetEl.scrollIntoView === 'function') {
      try {
        targetEl.scrollIntoView({
          behavior: smooth ? 'smooth' : 'auto',
          block: 'center',
          inline: 'nearest',
        });
      } catch {
        targetEl.scrollIntoView();
      }
    }
  }

  function clearFleetHighlight(rBodyEl: HTMLElement | null = persistentRightBodyEl): void {
    if (highlightedFleetTimer !== null) {
      clearTimeout(highlightedFleetTimer);
      highlightedFleetTimer = null;
    }
    highlightedFleetKey = null;
    if (rBodyEl) {
      for (const node of rBodyEl.querySelectorAll<HTMLElement>(
        '.is-jump-target, .is-jump-highlight',
      )) {
        node.classList.remove('is-jump-target', 'is-jump-highlight');
      }
    }
  }

  function applyFleetHighlight(
    rBodyEl: HTMLElement,
    targetEl: HTMLElement,
    targetKey: string | null,
  ): void {
    clearFleetHighlight(rBodyEl);
    highlightedFleetKey = targetKey;
    targetEl.classList.add('is-jump-target');
    // Force reflow so repeated clicks replay the arrival pulse cleanly
    void targetEl.offsetWidth;
    targetEl.classList.add('is-jump-highlight');
    highlightedFleetTimer = setTimeout(() => {
      highlightedFleetTimer = null;
      highlightedFleetKey = null;
      const host = persistentRightBodyEl;
      if (host) {
        for (const node of host.querySelectorAll<HTMLElement>(
          '.is-jump-target, .is-jump-highlight',
        )) {
          node.classList.remove('is-jump-target', 'is-jump-highlight');
        }
      }
    }, 1600);
  }

  function jumpToFleetTask(target: FleetJumpTarget): void {
    const alreadyOnFleetOverview = showRight && rightTab === 'fleet' && selectedSubagentId === null;
    selectedSubagentId = null;
    setRightTabPersisted('fleet', { showInspector: true });
    pendingFleetJump = { target, smooth: alreadyOnFleetOverview };
    render();
  }

  function resolveLiveStatusTaskTarget(
    cp: TaskCheckpoint | null,
    label: string,
    bgJobs: readonly BackgroundJobRecord[],
    subagents: readonly SubagentSummaryRecord[],
  ): FleetJumpTarget | null {
    if (!cp) return null;
    const isLocalTaskState =
      cp.state === 'WAIT_JOBS' || cp.state === 'WAIT_SUBAGENTS' || cp.state === 'EXECUTE';
    if (!isLocalTaskState) return null;

    const text = `${label} ${cp.currentActivity ?? ''}`;

    // 1. Direct match against any known background job ID
    for (const job of bgJobs) {
      if (text.includes(job.jobId)) {
        return { kind: 'job', jobId: job.jobId };
      }
    }

    // 2. Explicit job-xxx token in label/activity or activeJobId tracked on checkpoint
    const jobIdToken = text.match(/\b(job-[a-zA-Z0-9_-]+)\b/)?.[1];
    if (jobIdToken) {
      const runningJob = [...bgJobs].reverse().find((j) => j.status === 'running');
      if (runningJob) return { kind: 'job', jobId: runningJob.jobId };
      return { kind: 'job', jobId: jobIdToken };
    }
    if (cp.activeJobId && bgJobs.some((j) => j.jobId === cp.activeJobId)) {
      return { kind: 'job', jobId: cp.activeJobId };
    }

    // 3. Explicit subagent ID mentioned in label/activity
    for (const sub of subagents) {
      if (text.includes(sub.subagentId)) {
        return { kind: 'subagent', subagentId: sub.subagentId };
      }
    }

    // 4. Active WAIT_JOBS phase, in-flight job tool call, or job-waiting activity text
    const hasInFlightJobOp = cp.operations.some(
      (o) =>
        o.status === 'IN_FLIGHT' &&
        (o.toolName === 'poll_job' || o.toolName === 'start_job' || o.toolName === 'stop_job'),
    );
    const mentionsBgJob =
      cp.state === 'WAIT_JOBS' ||
      hasInFlightJobOp ||
      /后台命令|后台作业|后台异步命令/.test(text);
    if (mentionsBgJob) {
      const runningJob = [...bgJobs].reverse().find((j) => j.status === 'running');
      const fallbackJob = runningJob ?? bgJobs[bgJobs.length - 1];
      return fallbackJob ? { kind: 'job', jobId: fallbackJob.jobId } : { kind: 'fleet_overview' };
    }

    // 5. Active WAIT_SUBAGENTS phase, in-flight subagent tool call, or subagent activity text
    const hasInFlightSubOp = cp.operations.some(
      (o) =>
        o.status === 'IN_FLIGHT' &&
        (o.toolName === 'spawn_subagents' ||
          o.toolName === 'wait_subagents' ||
          o.toolName === 'followup_subagent' ||
          o.toolName === 'stop_subagent'),
    );
    const mentionsSubagent =
      cp.state === 'WAIT_SUBAGENTS' || hasInFlightSubOp || /子代理/.test(text);
    if (mentionsSubagent) {
      const activeSub = [...subagents]
        .reverse()
        .find(
          (s) =>
            s.status === 'running' || s.status === 'waiting_approval' || s.status === 'queued',
        );
      const fallbackSub = activeSub ?? subagents[subagents.length - 1];
      return fallbackSub
        ? { kind: 'subagent', subagentId: fallbackSub.subagentId }
        : { kind: 'fleet_overview' };
    }

    return null;
  }

  function createLiveStatusRow(opts: {
    testid: string;
    className: string;
    loaderClass?: string;
    label: string;
    target: FleetJumpTarget | null;
  }): HTMLElement {
    if (opts.target) {
      const target = opts.target;
      const btn = el('button', `${opts.className} wb-live-status-clickable`);
      btn.type = 'button';
      btn.dataset.testid = opts.testid;
      btn.dataset.jumpTarget = fleetJumpTargetKey(target) ?? 'fleet';
      btn.title =
        target.kind === 'job'
          ? `点击定位到右侧「任务」面板中的 ${target.jobId}`
          : target.kind === 'subagent'
            ? `点击定位到右侧「任务」面板中的子代理 @${target.subagentId}`
            : '点击打开右侧「任务」面板查看运行中任务';
      btn.append(
        createGeminiThinkingLoader(opts.loaderClass),
        el('span', 'wb-gemini-status-text is-shimmer', opts.label),
        createWorkbenchIcon('chevron-right', 'wb-svg-icon wb-live-status-arrow'),
      );
      btn.addEventListener('click', () => {
        jumpToFleetTask(target);
      });
      return btn;
    }

    const row = el('div', opts.className);
    row.dataset.testid = opts.testid;
    row.append(
      createGeminiThinkingLoader(opts.loaderClass),
      el('span', 'wb-gemini-status-text is-shimmer', opts.label),
    );
    return row;
  }

  function findBackgroundJobForToolItem(
    item: ToolCallCardItem,
    bgJobs: readonly BackgroundJobRecord[],
  ): BackgroundJobRecord | null {
    if (bgJobs.length === 0) return null;
    const searchText = `${item.summary ?? ''} ${item.commandLine ?? ''}`;
    for (const job of bgJobs) {
      if (searchText.includes(job.jobId)) return job;
    }
    if (item.toolName === 'start_job' && item.commandLine) {
      const runningMatch = [...bgJobs]
        .reverse()
        .find((j) => j.status === 'running' && j.commandLine === item.commandLine);
      if (runningMatch) return runningMatch;
      const anyMatch = [...bgJobs].reverse().find((j) => j.commandLine === item.commandLine);
      if (anyMatch) return anyMatch;
    }
    if (item.toolName === 'run_command' && item.commandLine) {
      const runningMatch = [...bgJobs]
        .reverse()
        .find((j) => j.status === 'running' && j.commandLine === item.commandLine);
      if (runningMatch) return runningMatch;
    }
    return null;
  }

  function openInspectorForToolItem(item: ToolCallCardItem, fallbackLogs?: ActivityLogEntry[]): void {
    const matchedBgJob = findBackgroundJobForToolItem(item, state?.checkpoint?.backgroundJobs ?? []);
    if (matchedBgJob) {
      jumpToFleetTask({ kind: 'job', jobId: matchedBgJob.jobId });
      return;
    }
    showRight = true;
    const logs = state?.checkpoint?.logs ?? fallbackLogs ?? [];
    const toolLogs = [...logs]
      .reverse()
      .filter((l) => l.toolName || l.kind === 'tool' || l.kind === 'error');
    const findIdx = (): number => {
      if (item.logId) {
        const byId = toolLogs.findIndex((l) => l.id === item.logId);
        if (byId >= 0) return byId;
      }
      if (item.commandLine) {
        const byCmd = toolLogs.findIndex(
          (l) => l.toolName === item.toolName && l.commandLine === item.commandLine,
        );
        if (byCmd >= 0) return byCmd;
      }
      if (item.targetPaths && item.targetPaths.length > 0) {
        const firstPath = item.targetPaths[0];
        const byPath = toolLogs.findIndex(
          (l) => l.toolName === item.toolName && l.targetPaths?.includes(firstPath!),
        );
        if (byPath >= 0) return byPath;
      }
      const bySummary = toolLogs.findIndex(
        (l) => l.toolName === item.toolName && l.summary === item.summary,
      );
      if (bySummary >= 0) return bySummary;
      return toolLogs.findIndex((l) => l.toolName === item.toolName);
    };
    const idx = findIdx();
    selectedLogIdx = idx >= 0 ? idx : 0;
    setRightTabPersisted(classifyToolActivity(item.toolName) === 'edit' ? 'diff' : 'terminal', {
      showInspector: true,
    });
    render();
  }

  function createCopyActionButton(getText: () => string, label = '复制'): HTMLButtonElement {
    const btn = el('button', 'wb-action-icon-btn');
    btn.type = 'button';
    btn.title = label;
    btn.setAttribute('aria-label', label);
    const iconSlot = el('span', 'wb-action-icon-slot');
    iconSlot.appendChild(createWorkbenchIcon('copy', 'wb-svg-icon'));
    const textSlot = el('span', 'wb-action-label', label);
    btn.append(iconSlot, textSlot);
    btn.addEventListener('click', () => {
      const text = getText();
      if (!text) return;
      void navigator.clipboard?.writeText(text);
      iconSlot.replaceChildren(createWorkbenchIcon('check', 'wb-svg-icon'));
      textSlot.textContent = '已复制';
      btn.classList.add('copied');
      setTimeout(() => {
        if (!btn.isConnected) return;
        iconSlot.replaceChildren(createWorkbenchIcon('copy', 'wb-svg-icon'));
        textSlot.textContent = label;
        btn.classList.remove('copied');
      }, 1400);
    });
    return btn;
  }

  function createShareActionButton(
    anchorTurnEl: HTMLElement,
    platformShort: string,
    label = '分享',
  ): HTMLButtonElement {
    const btn = el('button', 'wb-action-icon-btn');
    btn.type = 'button';
    btn.title = '截取长屏并分享';
    btn.setAttribute('aria-label', label);
    btn.dataset.testid = 'wb-share-turn-btn';
    const iconSlot = el('span', 'wb-action-icon-slot');
    iconSlot.appendChild(createWorkbenchIcon('share', 'wb-svg-icon'));
    const textSlot = el('span', 'wb-action-label', label);
    btn.append(iconSlot, textSlot);
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (
        !persistentLayoutEl ||
        !persistentCenterPaneEl ||
        !persistentStreamWrapEl ||
        !persistentStreamEl ||
        !persistentStreamInnerEl
      ) {
        return;
      }
      shareCaptureController.open({
        layoutEl: persistentLayoutEl,
        centerPaneEl: persistentCenterPaneEl,
        streamWrapEl: persistentStreamWrapEl,
        streamEl: persistentStreamEl,
        streamInnerEl: persistentStreamInnerEl,
        anchorTurnEl,
        getTitlePrefix: () => platformShort || 'GCB',
        onToast: showToast,
        onActiveChange: (active) => {
          if (!active) {
            scheduleSyncPinnedPrompt();
          }
        },
      });
    });
    return btn;
  }

  function renderActivityItemRow(
    item: ToolCallCardItem,
    logs: ActivityLogEntry[],
    opts: { standalone?: boolean; leadingVerb?: string } = {},
  ): HTMLElement {
    const cat = classifyToolActivity(item.toolName);
    const isErr =
      item.status === 'error' ||
      item.status === 'rejected' ||
      (typeof item.exitCode === 'number' && item.exitCode !== 0);
    const btn = el(
      'button',
      `wb-activity-item ${opts.standalone ? 'wb-activity-single' : ''} ${cat === 'command' ? 'is-cmd' : ''} ${isErr ? 'is-err' : ''}`.trim(),
    );
    btn.type = 'button';
    btn.dataset.testid = `wb-tool-card-${item.toolName}`;

    const preview = formatActivityItemPreview(item);
    btn.title = preview ? `${item.toolName}: ${preview}` : item.toolName;

    const left = el('span', 'wb-activity-item-left');
    left.appendChild(createWorkbenchIcon(iconForToolCategory(cat), 'wb-svg-icon wb-activity-icon'));
    if (opts.leadingVerb) {
      left.appendChild(el('span', 'wb-activity-verb', opts.leadingVerb));
    }
    left.appendChild(el('span', 'wb-activity-preview', preview));

    const right = el('span', 'wb-activity-item-right');
    if (item.compactionLabel) {
      right.appendChild(el('span', 'wb-activity-tag', item.compactionLabel));
    }
    if (typeof item.exitCode === 'number' && item.exitCode !== 0) {
      right.appendChild(el('span', 'wb-activity-err', `exit ${item.exitCode}`));
    } else if (item.status === 'error') {
      right.appendChild(el('span', 'wb-activity-err', '失败'));
    } else if (item.status === 'rejected') {
      right.appendChild(el('span', 'wb-activity-err', '已拒绝'));
    } else if (item.status === 'running') {
      right.appendChild(el('span', 'wb-dot dot-running pulse'));
    }
    if (item.durationMs !== undefined && item.durationMs >= 20) {
      right.appendChild(el('span', 'wb-activity-dur', formatDurationMs(item.durationMs)));
    }

    btn.append(left);
    if (right.childNodes.length > 0) {
      btn.append(right);
    }
    btn.addEventListener('click', () => openInspectorForToolItem(item, logs));
    return btn;
  }

  function renderActivityGroup(
    groupKey: string,
    items: readonly ToolCallCardItem[],
    hasReadChain: boolean,
    logs: ActivityLogEntry[],
  ): HTMLElement {
    const summary = formatActivityGroupSummary(items);
    // Standalone single non-chain tool item renders as a crisp one-line flat row without an extra fold
    if (items.length === 1 && !hasReadChain) {
      return renderActivityItemRow(items[0]!, logs, {
        standalone: true,
        leadingVerb: summary.label,
      });
    }

    const isExpanded = expandedChains.has(groupKey);
    const box = el(
      'div',
      `wb-activity-group ${isExpanded ? 'expanded' : ''} ${summary.hasError ? 'has-err' : ''}`.trim(),
    );
    box.dataset.testid = hasReadChain ? 'wb-tool-chain' : 'wb-activity-group';

    const toggle = el('button', 'wb-activity-head wb-chain-toggle');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', String(isExpanded));
    toggle.title = summary.tooltip;

    toggle.append(
      createWorkbenchIcon(iconForToolCategory(summary.icon), 'wb-svg-icon wb-activity-icon'),
      el('span', 'wb-activity-label', summary.label),
    );
    if (summary.detail) {
      toggle.appendChild(el('span', 'wb-activity-detail', summary.detail));
    }
    toggle.appendChild(createWorkbenchIcon('chevron-right', 'wb-svg-icon wb-activity-chevron'));

    toggle.addEventListener('click', () => {
      if (expandedChains.has(groupKey)) expandedChains.delete(groupKey);
      else expandedChains.add(groupKey);
      render();
    });
    box.appendChild(toggle);

    if (isExpanded) {
      const rail = el('div', 'wb-activity-rail');
      for (const it of items) {
        rail.appendChild(renderActivityItemRow(it, logs));
      }
      box.appendChild(rail);
    }
    return box;
  }

  function renderCollapsedDriftReply(
    foldKey: string,
    timestampMs: number,
    sanitizedText: string,
    info: CollapsedAssistantReplyInfo,
  ): HTMLElement {
    const isExpanded = expandedDriftReplies.has(foldKey);
    const box = el(
      'div',
      `wb-activity-group wb-drift-fold ${info.tone === 'warn' ? 'is-warn' : ''} ${isExpanded ? 'expanded' : ''}`.trim(),
    );
    box.dataset.testid = 'wb-drift-reply-fold';
    box.dataset.driftCategory = info.category;

    const toggle = el('button', 'wb-activity-head wb-drift-fold-head');
    toggle.type = 'button';
    toggle.dataset.testid = 'wb-drift-reply-toggle';
    toggle.setAttribute('aria-expanded', String(isExpanded));
    const timeText = formatShortTime(timestampMs);
    toggle.title = timeText ? `${info.tooltip} · ${timeText}` : info.tooltip;

    const iconName: WorkbenchIconName =
      info.category === 'capability_refusal' || info.tone === 'warn'
        ? 'alert-triangle'
        : 'list-return';
    toggle.append(
      createWorkbenchIcon(iconName, 'wb-svg-icon wb-activity-icon wb-drift-fold-icon'),
      el('span', 'wb-activity-label', info.label),
      el('span', 'wb-activity-detail', info.detail),
      createWorkbenchIcon('chevron-right', 'wb-svg-icon wb-activity-chevron'),
    );

    toggle.addEventListener('click', () => {
      if (expandedDriftReplies.has(foldKey)) expandedDriftReplies.delete(foldKey);
      else expandedDriftReplies.add(foldKey);
      render();
    });
    box.appendChild(toggle);

    if (isExpanded) {
      const rail = el('div', 'wb-activity-rail wb-drift-fold-rail');
      rail.dataset.testid = 'wb-drift-reply-body';
      const captionText = timeText ? `${info.caption} · ${timeText}` : info.caption;
      rail.appendChild(el('div', 'wb-drift-fold-caption', captionText));
      const proseHost = el('div', 'md-body wb-drift-fold-prose');
      renderSafeMarkdown(proseHost, sanitizedText);
      rail.appendChild(proseHost);
      box.appendChild(rail);
    }

    return box;
  }

  interface CollapsedDriftFoldEntry {
    foldKey: string;
    round: number;
    timestampMs: number;
    sanitizedText: string;
    info: CollapsedAssistantReplyInfo;
  }

  function renderCollapsedDriftReplyGroup(entries: readonly CollapsedDriftFoldEntry[]): HTMLElement {
    if (entries.length === 1) {
      const only = entries[0]!;
      return renderCollapsedDriftReply(
        only.foldKey,
        only.timestampMs,
        only.sanitizedText,
        only.info,
      );
    }

    const groupKey = `group:${entries[0]!.foldKey}:${entries.length}`;
    const isExpanded = expandedDriftReplies.has(groupKey);
    const hasWarn = entries.some((e) => e.info.tone === 'warn');
    const refusalCount = entries.filter((e) => e.info.category === 'capability_refusal').length;
    const driftCount = entries.length - refusalCount;

    const breakdownParts: string[] = [];
    if (driftCount > 0) breakdownParts.push(`${driftCount} 次未附带工具块`);
    if (refusalCount > 0) breakdownParts.push(`${refusalCount} 次能力限制`);
    const label = hasWarn
      ? `已折起 ${entries.length} 条异常回复`
      : refusalCount > 0
        ? `已折起 ${entries.length} 条异常回复`
        : `已自动自愈 ${entries.length} 次`;
    const detail = `${breakdownParts.join(' · ')} · 点击展开原文`;

    const box = el(
      'div',
      `wb-activity-group wb-drift-fold ${hasWarn ? 'is-warn' : ''} ${isExpanded ? 'expanded' : ''}`.trim(),
    );
    box.dataset.testid = 'wb-drift-reply-fold';
    box.dataset.driftCategory = refusalCount > 0 ? 'capability_refusal' : 'protocol_drift';
    box.dataset.driftCount = String(entries.length);

    const toggle = el('button', 'wb-activity-head wb-drift-fold-head');
    toggle.type = 'button';
    toggle.dataset.testid = 'wb-drift-reply-toggle';
    toggle.setAttribute('aria-expanded', String(isExpanded));
    toggle.title = `${label}（${detail}）`;

    const iconName: WorkbenchIconName =
      hasWarn || refusalCount > 0 ? 'alert-triangle' : 'list-return';
    toggle.append(
      createWorkbenchIcon(iconName, 'wb-svg-icon wb-activity-icon wb-drift-fold-icon'),
      el('span', 'wb-activity-label', label),
      el('span', 'wb-activity-detail', detail),
      createWorkbenchIcon('chevron-right', 'wb-svg-icon wb-activity-chevron'),
    );

    toggle.addEventListener('click', () => {
      if (expandedDriftReplies.has(groupKey)) expandedDriftReplies.delete(groupKey);
      else expandedDriftReplies.add(groupKey);
      render();
    });
    box.appendChild(toggle);

    if (isExpanded) {
      const rail = el('div', 'wb-activity-rail wb-drift-fold-rail');
      rail.dataset.testid = 'wb-drift-reply-body';
      for (const entry of entries) {
        const itemEl = el('div', 'wb-drift-fold-entry');
        const timeText = formatShortTime(entry.timestampMs);
        const captionText = timeText ? `${entry.info.caption} · ${timeText}` : entry.info.caption;
        itemEl.appendChild(el('div', 'wb-drift-fold-caption', captionText));
        const proseHost = el('div', 'md-body wb-drift-fold-prose');
        renderSafeMarkdown(proseHost, entry.sanitizedText);
        itemEl.appendChild(proseHost);
        rail.appendChild(itemEl);
      }
      box.appendChild(rail);
    }

    return box;
  }

  function extractPureFoldedReply(
    msg: ChatMessage,
    isRecovered: boolean,
  ): CollapsedDriftFoldEntry | null {
    if (msg.role !== 'assistant' || msg.parts.length === 0) return null;
    const textChunks: string[] = [];
    for (const part of msg.parts) {
      if (part.kind !== 'text') return null;
      const sanitized = sanitizeAssistantProse(part.text);
      if (sanitized) textChunks.push(sanitized);
    }
    const mergedText = textChunks.join('\n\n').trim();
    if (!mergedText) return null;
    const info = classifyCollapsedAssistantReply(msg, mergedText, { isRecovered });
    if (!info) return null;
    return {
      foldKey: `${msg.id}-drift-0`,
      round: msg.round,
      timestampMs: msg.timestampMs,
      sanitizedText: mergedText,
      info,
    };
  }

  function appendActiveMessagesCoalesced(
    container: HTMLElement,
    list: readonly ChatMessage[],
    isRecoveredAt: (idx: number) => boolean,
    renderOne: (msg: ChatMessage, isRecovered: boolean) => HTMLElement | null,
  ): void {
    let pendingFolded: CollapsedDriftFoldEntry[] = [];
    const flushFolded = () => {
      if (pendingFolded.length === 0) return;
      const wrap = el('div', 'wb-msg wb-msg-assistant wb-msg-live-step is-drift-folded');
      const body = el('div', 'wb-assistant-body');
      body.appendChild(renderCollapsedDriftReplyGroup(pendingFolded));
      wrap.appendChild(body);
      container.appendChild(wrap);
      pendingFolded = [];
    };

    for (let i = 0; i < list.length; i += 1) {
      const msg = list[i]!;
      const recovered = isRecoveredAt(i);
      const folded = extractPureFoldedReply(msg, recovered);
      if (folded) {
        pendingFolded.push(folded);
        continue;
      }
      flushFolded();
      const rendered = renderOne(msg, recovered);
      if (rendered) {
        container.appendChild(rendered);
      }
    }
    flushFolded();
  }

  function renderSubagentInlineRow(
    groupKey: string,
    subagentIds: string[],
    allSubagents: SubagentSummaryRecord[],
  ): HTMLElement {
    const info = formatSubagentInlineSummary(subagentIds, allSubagents);
    const isExpanded = expandedSubagentInline.has(groupKey);
    const box = el('div', `wb-activity-group wb-subagent-inline ${isExpanded ? 'expanded' : ''}`.trim());
    box.dataset.testid = 'wb-subagent-group';

    const toggle = el('button', 'wb-activity-head');
    toggle.type = 'button';
    toggle.setAttribute('aria-expanded', String(isExpanded));
    toggle.title = info.tooltip;

    const glyphs = el('span', 'wb-agent-glyphs');
    const previewRoles: SubagentRoleName[] =
      info.items.length > 0
        ? info.items.slice(0, 3).map((s) => s.role)
        : (['explore', 'coder', 'verifier'] as const).slice(0, Math.min(3, Math.max(1, subagentIds.length)));
    for (let i = 0; i < previewRoles.length; i += 1) {
      const role = previewRoles[i]!;
      glyphs.appendChild(
        createWorkbenchIcon(iconForAgentRole(role), `wb-svg-icon wb-agent-glyph role-${role} slot-${i}`),
      );
    }

    toggle.append(
      glyphs,
      el('span', `wb-activity-label ${info.isRunning ? 'is-shimmer' : ''}`.trim(), info.label),
      createWorkbenchIcon('chevron-right', 'wb-svg-icon wb-activity-chevron'),
    );
    toggle.addEventListener('click', () => {
      if (info.items.length === 0) {
        showRight = true;
        rightTab = 'fleet';
        selectedSubagentId = null;
      } else if (expandedSubagentInline.has(groupKey)) {
        expandedSubagentInline.delete(groupKey);
      } else {
        expandedSubagentInline.add(groupKey);
      }
      render();
    });
    box.appendChild(toggle);

    if (isExpanded && info.items.length > 0) {
      const rail = el('div', 'wb-activity-rail');
      for (const sub of info.items) {
        const st = formatSubagentStatus(sub.status);
        const row = el('button', 'wb-activity-item wb-activity-subagent-item');
        row.type = 'button';
        row.dataset.testid = `wb-subagent-row-${sub.subagentId}`;
        const left = el('span', 'wb-activity-item-left');
        left.append(
          createWorkbenchIcon(iconForAgentRole(sub.role), `wb-svg-icon wb-agent-glyph role-${sub.role}`),
          el('span', 'wb-activity-preview', sub.title),
          el('span', 'wb-subagent-handle', `@${sub.subagentId}`),
        );
        const subElapsed = formatDurationMs(
          Math.max(0, (sub.finishedAtMs ?? Date.now()) - sub.startedAtMs),
        );
        const right = el('span', 'wb-activity-item-right');
        right.append(
          el('span', 'wb-activity-dur', subElapsed),
          el('span', st.badgeClass, st.label),
        );
        row.append(left, right);
        row.addEventListener('click', () => {
          showRight = true;
          rightTab = 'fleet';
          selectedSubagentId = sub.subagentId;
          render();
        });
        rail.appendChild(row);
      }
      box.appendChild(rail);
    }

    return box;
  }

  function renderSubagentGroupCard(
    groupKey: string,
    mode: 'parallel' | 'chain',
    subagentIds: string[],
    allSubagents: SubagentSummaryRecord[],
  ): HTMLElement {
    const byId = new Map(allSubagents.map((s) => [s.subagentId, s]));
    const items = subagentIds
      .map((id) => byId.get(id))
      .filter((s): s is SubagentSummaryRecord => Boolean(s));

    const runningCount = items.filter(
      (s) => s.status === 'running' || s.status === 'queued' || s.status === 'waiting_approval',
    ).length;
    const doneCount = items.filter((s) => s.status === 'completed').length;
    const isCollapsed = collapsedSubagentGroups.has(groupKey);

    const box = el('div', 'wb-subagent-group');
    box.dataset.testid = 'wb-subagent-group';

    const header = el('button', 'wb-subagent-group-head');
    header.type = 'button';

    const headLeft = el('div', 'wb-subagent-head-left');
    headLeft.append(
      el('span', 'wb-subagent-chevron', isCollapsed ? '▸' : '▾'),
      el(
        'span',
        'wb-subagent-group-title',
        mode === 'chain'
          ? `串联子代理流水线 · ${items.length || subagentIds.length} 步`
          : `并行子代理协作 · ${items.length || subagentIds.length} 路并发`,
      ),
    );

    const headRight = el('div', 'wb-subagent-head-right');
    const summaryParts: string[] = [];
    if (runningCount > 0) summaryParts.push(`${runningCount} 运行中`);
    summaryParts.push(`${doneCount}/${items.length || subagentIds.length} 已完成`);
    if (items.length > 0) {
      const minStart = Math.min(...items.map((s) => s.startedAtMs));
      const maxEnd = Math.max(...items.map((s) => s.finishedAtMs ?? Date.now()));
      summaryParts.push(formatDurationMs(Math.max(0, maxEnd - minStart)));
    }
    headRight.appendChild(el('span', 'wb-muted', summaryParts.join(' · ')));

    header.append(headLeft, headRight);
    header.addEventListener('click', () => {
      if (collapsedSubagentGroups.has(groupKey)) collapsedSubagentGroups.delete(groupKey);
      else collapsedSubagentGroups.add(groupKey);
      render();
    });
    box.appendChild(header);

    if (!isCollapsed && items.length > 0) {
      const list = el('div', 'wb-subagent-rows');
      for (const sub of items) {
        const st = formatSubagentStatus(sub.status);
        const row = el('button', 'wb-subagent-row');
        row.type = 'button';
        row.dataset.testid = `wb-subagent-row-${sub.subagentId}`;

        const rowTop = el('div', 'wb-subagent-row-top');
        const rowTitleWrap = el('div', 'wb-subagent-row-title-wrap');
        rowTitleWrap.append(
          el('span', st.dotClass),
          el('span', 'wb-role-tag', ROLE_LABELS[sub.role]),
          el('span', 'wb-subagent-title', sub.title),
          el('span', 'wb-subagent-handle', `@${sub.subagentId}`),
        );
        if (sub.isolation === 'worktree') {
          rowTitleWrap.appendChild(
            el('span', 'wb-role-tag', sub.worktreeApplied ? 'worktree ✓' : 'worktree'),
          );
        }

        const subElapsed = formatDurationMs(
          Math.max(0, (sub.finishedAtMs ?? Date.now()) - sub.startedAtMs),
        );
        const rowMeta = el('div', 'wb-subagent-row-meta');
        rowMeta.append(
          el('span', 'wb-muted', `R${sub.round}/${sub.maxRounds} · ${subElapsed}`),
          el('span', st.badgeClass, st.label),
        );
        rowTop.append(rowTitleWrap, rowMeta);

        const previewLine = (sub.summary ?? sub.currentActivity ?? '').replace(/\s+/g, ' ').trim();
        const subLine = el(
          'div',
          'wb-subagent-row-sub',
          previewLine || '等待返回阶段结论...',
        );

        row.append(rowTop, subLine);
        row.addEventListener('click', () => {
          showRight = true;
          rightTab = 'fleet';
          selectedSubagentId = sub.subagentId;
          render();
        });
        list.appendChild(row);
      }
      box.appendChild(list);
    }

    return box;
  }

  async function handleSubmitSubagentSteer(subagentId: string): Promise<void> {
    const text = subagentSteerDraft.trim();
    if (!text) return;
    subagentSteerDraft = '';
    try {
      if (controller.steerSubagent) {
        await controller.steerSubagent(subagentId, text);
      } else {
        await controller.enqueueSteering(`@${subagentId} ${text}`);
      }
      showToast(`已向子代理 @${subagentId} 发送定向指令。`);
    } catch (err) {
      showToast(`发送失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async function handleResumeClick(wasMismatch: boolean): Promise<void> {
    if (resumeInFlight) return;
    resumeInFlight = true;
    render();
    try {
      await controller.resume();
      const latestCp = state?.checkpoint;
      if (latestCp?.state === 'PAUSED') {
        showToast(latestCp.pauseReason ?? '任务仍处于暂停状态，请先切回原绑定会话或新建会话。');
      } else if (wasMismatch) {
        showToast('已切回原绑定会话并恢复任务。');
      } else {
        showToast('已恢复监听当前会话。');
      }
    } catch (err) {
      showToast(`继续监听失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      resumeInFlight = false;
      render();
    }
  }

  /**
   * 「需要决策」状态下，根据 AI 提问内容推断最后一个按钮的文案与实际发送内容。
   * 普通暂停保持原有「发送「继续」」。
   */
  function resolveDecisionContinueAction(question: string): {
    label: string;
    message: string;
    tip: string;
  } {
    const q = question.replace(/\s+/g, ' ');
    const hasChoices =
      /选项\s*[A-Da-d1-4]|方案\s*[A-Da-d一二三四1-4]|二选一|多选一|\bA\s*[\/、]\s*B\b|\(\s*[A-C]\s*\)/.test(q);
    if (hasChoices) {
      return {
        label: '按推荐方案继续',
        message: '请按你推荐的方案继续推进，无需再次确认。',
        tip: '采纳 AI 推荐的方案，直接发送确认让模型继续推进（如需指定其他选项，请在输入框手动回复）',
      };
    }
    const isPlanConfirm =
      /(方案|计划|修正|修复|设计|思路|步骤|改动)/.test(q) &&
      /(确认|是否|符合预期|同意|可以吗|行吗|开始|动手|实现|改代码|编码|落地)/.test(q);
    if (isPlanConfirm) {
      return {
        label: '按方案实现',
        message: '确认，请按上述方案开始实现。',
        tip: '确认 AI 提出的方案符合预期，发送确认让模型按该方案开始实现（如需调整，请在输入框手动回复）',
      };
    }
    if (/(是否|可以吗|行吗|同意|确认|需要我)/.test(q)) {
      return {
        label: '确认并继续',
        message: '确认，请继续。',
        tip: '同意 AI 的提议，发送确认让模型继续推进任务',
      };
    }
    return {
      label: '按建议继续',
      message: '请按你的建议继续推进。',
      tip: '采纳 AI 的建议，发送确认让模型继续推进任务',
    };
  }

  function pushOptimisticSend(
    kind: OptimisticSendKind,
    text: string,
    opts?: { opensNewTab?: boolean },
  ): OptimisticPendingSend {
    const cpNow = state?.checkpoint ?? null;
    const platformNow: WebModelPlatform =
      (isEmbedded ? state?.activeTabGemini?.platform : undefined) ??
      cpNow?.platform ??
      state?.preferences.preferredPlatform ??
      'gemini';
    optimisticSendSeq += 1;
    const entry: OptimisticPendingSend = {
      id: `${OPTIMISTIC_CHAT_MSG_PREFIX}${optimisticSendSeq}-${Date.now().toString(36)}`,
      kind,
      text,
      timestampMs: Date.now(),
      originSessionId: cpNow?.sessionId ?? null,
      originConversationKey:
        state?.activeTabGemini?.conversationKey ?? cpNow?.binding.conversationKey ?? null,
      originTabId: state?.activeTabGemini?.tabId ?? cpNow?.binding.tabId ?? null,
      baselineMessageCount: cpNow?.messages?.length ?? 0,
      baselineFollowUpCount: cpNow?.followUpQueue?.length ?? 0,
      platformShort: getPlatformDescriptor(platformNow).shortLabel,
      ...(opts?.opensNewTab ? { opensNewTab: true } : {}),
    };
    optimisticSends = [...optimisticSends, entry];
    return entry;
  }

  function removeOptimisticSendById(id: string): boolean {
    const next = optimisticSends.filter((item) => item.id !== id);
    if (next.length === optimisticSends.length) return false;
    optimisticSends = next;
    return true;
  }

  async function handleSimpleContinueClick(
    message = '继续',
    label = '「继续」',
  ): Promise<void> {
    if (simpleContinueInFlight) return;
    simpleContinueInFlight = true;
    const optEntry = pushOptimisticSend('message', message);
    stickyBottom = true;
    showScrollBtn = false;
    render();
    pinStreamToBottom();
    try {
      if (controller.continueTask) {
        await controller.continueTask(message, true);
      } else {
        await controller.startTask(message);
      }
      showToast(`已发送${label}，正在等待模型回复。`);
    } catch (err) {
      removeOptimisticSendById(optEntry.id);
      showToast(`发送${label}失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      simpleContinueInFlight = false;
      render();
    }
  }

  async function handleFailoverTo(targetPlatform: WebModelPlatform): Promise<void> {
    if (!controller.failoverPlatform) return;
    const label = getPlatformDescriptor(targetPlatform).displayName;
    const currentActivePlatform: WebModelPlatform =
      state?.checkpoint?.platform ??
      state?.activeTabGemini?.platform ??
      state?.preferences.preferredPlatform ??
      'gemini';
    const isSamePlatformHandoff = targetPlatform === currentActivePlatform;
    try {
      await controller.failoverPlatform(targetPlatform);
      showToast(
        isSamePlatformHandoff
          ? `已在干净新 ${label} 会话携带任务上下文续跑。`
          : `已切换至 ${label} 通道并携带会话上下文续跑。`,
      );
    } catch (err) {
      showToast(
        `${isSamePlatformHandoff ? '新会话接续' : '切换通道'}失败：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  function markComposerIntroPlaceholderUsed(isActiveRun = false): void {
    if (composerIntroPlaceholderUsed) return;
    composerIntroPlaceholderUsed = true;
    persistUiState({ saveVisibility: false });
    if (!isActiveRun) {
      const ta = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]');
      if (ta) {
        const activePlat =
          (isEmbedded ? state?.activeTabGemini?.platform : undefined) ??
          state?.checkpoint?.platform ??
          state?.preferences.preferredPlatform ??
          'gemini';
        ta.placeholder = `Ask ${getPlatformDescriptor(activePlat).shortLabel}`;
      }
    }
  }

  async function handleSubmitComposer(overrideBehavior?: FollowUpBehavior): Promise<void> {
    const text = draftText.trim();
    if (!text) return;

    // Built-in slash commands (Cursor / Claude Code / OpenCode style)
    if (text === '/compact') {
      draftText = '';
      render();
      try {
        compactionText = await controller.requestCompaction();
        markComposerIntroPlaceholderUsed();
        showRight = true;
        rightTab = 'progress';
        showToast('已生成跨会话交接摘要，可直接复制到新会话续跑。');
      } catch (err) {
        if (!draftText.trim()) draftText = text;
        render();
        showToast(`生成交接摘要失败：${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    if (text === '/undo') {
      draftText = '';
      render();
      try {
        const restored = await controller.restoreLatestCheckpoint();
        markComposerIntroPlaceholderUsed();
        showToast(`已回滚 ${restored.length} 个文件至修改前快照。`);
      } catch (err) {
        if (!draftText.trim()) draftText = text;
        render();
        showToast(`回滚失败：${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    if (text === '/review') {
      draftText = '';
      markComposerIntroPlaceholderUsed();
      showRight = true;
      rightTab = 'diff';
      render();
      return;
    }
    if (text === '/agents') {
      draftText = '';
      markComposerIntroPlaceholderUsed();
      showRight = true;
      rightTab = 'fleet';
      selectedSubagentId = null;
      render();
      return;
    }
    if (text === '/mcp') {
      draftText = '';
      markComposerIntroPlaceholderUsed();
      showRight = true;
      rightTab = 'mcp';
      render();
      return;
    }

    const cp = state?.checkpoint;
    const isActiveRun =
      cp &&
      ['BINDING', 'WAIT_AI', 'PARSE', 'APPROVAL', 'EXECUTE', 'WAIT_SUBAGENTS', 'WAIT_JOBS', 'CHECKPOINT', 'SEND_RESULT'].includes(
        cp.state,
      );

    // Direct `@subagent-id ...` works even after Root paused/completed if the subagent exists!
    const directSubMatch = text.match(/^@([a-zA-Z0-9_-]+)\s+([\s\S]+)$/);
    if (
      directSubMatch &&
      cp?.subagents?.some((s) => s.subagentId === directSubMatch[1]) &&
      controller.steerSubagent
    ) {
      draftText = '';
      render();
      try {
        await controller.steerSubagent(directSubMatch[1]!, directSubMatch[2]!.trim());
        markComposerIntroPlaceholderUsed(Boolean(isActiveRun));
        showToast(`已向子代理 @${directSubMatch[1]} 发送定向指令。`);
      } catch (err) {
        if (!draftText.trim()) draftText = text;
        render();
        showToast(err instanceof Error ? err.message : String(err));
      }
      return;
    }

    const canContinueExisting = (): boolean => {
      const selectedWsId =
        state?.preferences.selectedWorkspaceId ?? state?.workspaces[0]?.workspaceId ?? null;
      return canContinueConversationThread({
        checkpoint: cp,
        isActiveRun: Boolean(isActiveRun),
        hasContinueHandler: Boolean(controller.continueTask),
        selectedWorkspaceId: selectedWsId,
        activeTab: state?.activeTabGemini,
      });
    };

    if (!isActiveRun && primarySendInFlight) {
      return;
    }

    draftText = '';
    stickyBottom = true;
    showScrollBtn = false;

    if (isActiveRun) {
      const effectiveBehavior: FollowUpBehavior =
        overrideBehavior ?? state?.preferences.followUpBehavior ?? 'queue';
      const isQueueAction = effectiveBehavior === 'queue' && Boolean(controller.enqueueFollowUp);
      const optEntry = pushOptimisticSend(isQueueAction ? 'followup' : 'steering', text);
      activeRunSubmitInFlight += 1;
      render();
      if (!isQueueAction) {
        pinStreamToBottom();
      }
      try {
        if (isQueueAction && controller.enqueueFollowUp) {
          await controller.enqueueFollowUp(text);
          showToast('已加入发送队列，当前任务完成后自动发送。');
        } else if (controller.steerNow) {
          const outcome = await controller.steerNow(text);
          if (outcome === 'noop') {
            removeOptimisticSendById(optEntry.id);
          } else if (outcome === 'interrupted') {
            showToast('已中断当前生成并直接插队发送。');
          } else if (outcome === 'continued') {
            showToast('已直接发送后续指令。');
          } else {
            showToast('已直接插队，将在最近轮次边界优先注入给 AI。');
          }
        } else {
          await controller.enqueueSteering(text);
          showToast('已加入运行中纠偏队列，下一轮回传时自动注入给 AI。');
        }
        markComposerIntroPlaceholderUsed(true);
      } catch (err) {
        removeOptimisticSendById(optEntry.id);
        if (!draftText.trim()) draftText = text;
        showToast(err instanceof Error ? err.message : String(err));
      } finally {
        activeRunSubmitInFlight = Math.max(0, activeRunSubmitInFlight - 1);
        if (isQueueAction) {
          // Real followUpQueue item is already applied by controller before resolution (or cleared cleanly in stub tests).
          removeOptimisticSendById(optEntry.id);
        }
        render();
      }
      return;
    }

    const willContinue = canContinueExisting();
    const opensNewTab = Boolean(!willContinue && state?.activeTabGemini?.isExternalConversation);
    const optEntry = pushOptimisticSend('message', text, { opensNewTab });
    primarySendInFlight = true;
    render();
    pinStreamToBottom();
    try {
      if (willContinue) {
        await controller.continueTask!(text);
      } else {
        await controller.startTask(text);
      }
      markComposerIntroPlaceholderUsed(false);
    } catch (err) {
      removeOptimisticSendById(optEntry.id);
      if (!draftText.trim()) draftText = text;
      render();
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      primarySendInFlight = false;
      if (opensNewTab && removeOptimisticSendById(optEntry.id)) {
        render();
      }
    }
  }

  function renderFleetInspector(
    container: HTMLElement,
    subagents: SubagentSummaryRecord[],
    bgJobs: BackgroundJobRecord[],
  ): void {
    const pool = state?.checkpoint?.workerPoolStatus;
    const selectedSub = selectedSubagentId
      ? subagents.find((s) => s.subagentId === selectedSubagentId) ?? null
      : null;

    if (selectedSubagentId && !selectedSub) {
      selectedSubagentId = null;
    }

    if (selectedSub) {
      const detail = el('div', 'wb-subagent-detail');
      detail.dataset.testid = 'wb-subagent-detail';

      const navBar = el('div', 'wb-row');
      const backBtn = el('button', 'wb-btn wb-btn-ghost', '← 返回并行总览');
      backBtn.type = 'button';
      backBtn.dataset.testid = 'wb-subagent-back';
      backBtn.addEventListener('click', () => {
        selectedSubagentId = null;
        render();
      });

      const navRight = el('div', 'wb-composer-left');
      const st = formatSubagentStatus(selectedSub.status);
      navRight.appendChild(el('span', st.badgeClass, st.label));
      if (
        (selectedSub.status === 'running' ||
          selectedSub.status === 'queued' ||
          selectedSub.status === 'waiting_approval') &&
        controller.stopSubagent
      ) {
        const stopSubBtn = el('button', 'wb-btn wb-btn-danger', '终止子代理');
        stopSubBtn.type = 'button';
        stopSubBtn.dataset.testid = 'wb-btn-stop-subagent';
        stopSubBtn.addEventListener('click', () => {
          void controller
            .stopSubagent!(selectedSub.subagentId)
            .then(() => showToast(`已终止子代理 @${selectedSub.subagentId}`))
            .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
        });
        navRight.appendChild(stopSubBtn);
      }
      navBar.append(backBtn, navRight);
      detail.appendChild(navBar);

      // Identity & Scope Card
      const metaCard = el('div', 'wb-fleet-card');
      const titleRow = el('div', 'wb-subagent-row-title-wrap');
      titleRow.append(
        el('span', st.dotClass),
        el('span', 'wb-role-tag', ROLE_LABELS[selectedSub.role]),
        el('strong', undefined, selectedSub.title),
        el('span', 'wb-subagent-handle', `@${selectedSub.subagentId}`),
      );
      metaCard.appendChild(titleRow);

      const scopeInfo: string[] = [
        `轮次 R${selectedSub.round}/${selectedSub.maxRounds}`,
        selectedSub.isolation === 'worktree' ? 'Git Worktree 隔离副本' : '共享工作区路径租约',
      ];
      if (selectedSub.scopePaths && selectedSub.scopePaths.length > 0) {
        scopeInfo.push(`授权路径: ${selectedSub.scopePaths.join(', ')}`);
      }
      metaCard.appendChild(el('div', 'wb-muted', scopeInfo.join(' · ')));
      if (selectedSub.currentActivity) {
        metaCard.appendChild(el('div', 'wb-subagent-activity-line', selectedSub.currentActivity));
      }
      if (
        selectedSub.errorMessage &&
        (selectedSub.status === 'failed' ||
          selectedSub.status === 'paused' ||
          selectedSub.status === 'stopped') &&
        selectedSub.errorMessage !== selectedSub.currentActivity
      ) {
        metaCard.appendChild(el('div', 'wb-badge-err', selectedSub.errorMessage));
      }
      detail.appendChild(metaCard);

      // Git Worktree Diff & Apply Card
      if (
        selectedSub.isolation === 'worktree' &&
        (selectedSub.worktreeWorkspaceId || selectedSub.worktreeDiff)
      ) {
        const wtCard = el('div', 'wb-fleet-card');
        const wtHead = el('div', 'wb-row');
        wtHead.appendChild(
          el('strong', undefined, `Worktree 隔离变更 (${selectedSub.modifiedFiles.length})`),
        );
        if (selectedSub.worktreeApplied) {
          wtHead.appendChild(el('span', 'wb-badge-ok', '✓ 已合入主工作区'));
        } else if (selectedSub.worktreeDiscarded) {
          wtHead.appendChild(el('span', 'wb-status-tag', '已丢弃副本'));
        } else if (selectedSub.worktreeWorkspaceId) {
          const wtBtns = el('div', 'wb-composer-left');
          if (controller.discardSubagentWorktree) {
            const discardBtn = el('button', 'wb-btn wb-btn-danger', '丢弃副本');
            discardBtn.type = 'button';
            discardBtn.dataset.testid = 'wb-btn-discard-worktree';
            discardBtn.addEventListener('click', () => {
              void controller
                .discardSubagentWorktree!(selectedSub.subagentId)
                .then(() => showToast(`已丢弃并清理 @${selectedSub.subagentId} 的独立 Worktree 副本。`))
                .catch((err) => showToast(`清理失败：${err instanceof Error ? err.message : String(err)}`));
            });
            wtBtns.appendChild(discardBtn);
          }
          if (controller.applySubagentWorktree) {
            const applyBtn = el('button', 'wb-btn wb-btn-primary', '合入主工作区');
            applyBtn.type = 'button';
            applyBtn.dataset.testid = 'wb-btn-apply-worktree';
            applyBtn.disabled = selectedSub.modifiedFiles.length === 0;
            applyBtn.addEventListener('click', () => {
              void controller
                .applySubagentWorktree!(selectedSub.subagentId)
                .then((files) =>
                  showToast(`已将 @${selectedSub.subagentId} 的 ${files.length} 个文件合入主工作区（支持 /undo 回滚）。`),
                )
                .catch((err) => showToast(`合入失败：${err instanceof Error ? err.message : String(err)}`));
            });
            wtBtns.appendChild(applyBtn);
          }
          wtHead.appendChild(wtBtns);
        }
        wtCard.appendChild(wtHead);

        if (selectedSub.modifiedFiles.length > 0) {
          const fileRow = el('div', 'wb-composer-left');
          for (const f of selectedSub.modifiedFiles) {
            fileRow.appendChild(el('span', 'md-file-mention', f));
          }
          wtCard.appendChild(fileRow);
        }
        if (selectedSub.worktreeDiff) {
          renderDiffLines(wtCard, selectedSub.worktreeDiff);
        } else {
          wtCard.appendChild(el('div', 'wb-muted', '该 Worktree 尚未产生未提交文件差异。'));
        }
        detail.appendChild(wtCard);
      }

      // Final / Partial Summary Card
      if (selectedSub.summary) {
        const sumCard = el('div', 'wb-fleet-card');
        sumCard.appendChild(el('div', 'wb-sec-label', '子代理产出结论'));
        const mdBox = el('div');
        renderSafeMarkdown(mdBox, selectedSub.summary);
        sumCard.appendChild(mdBox);
        detail.appendChild(sumCard);
      }

      // Isolated Transcript & Tool Calls
      const traceCard = el('div', 'wb-fleet-card');
      traceCard.appendChild(
        el('div', 'wb-sec-label', `独立执行轨迹 (${selectedSub.logs.length} 条记录)`),
      );
      if (selectedSub.logs.length === 0) {
        traceCard.appendChild(el('div', 'wb-muted', '暂无工具调用记录。'));
      } else {
        const logList = el('div', 'wb-subagent-log-list');
        for (const lg of selectedSub.logs.slice(-12)) {
          const line = el('div', 'wb-subagent-log-item');
          line.append(
            el('span', 'wb-tool-name', lg.toolName ?? lg.kind),
            el('span', 'wb-subagent-log-text', `R${lg.round} · ${lg.summary}`),
          );
          logList.appendChild(line);
        }
        traceCard.appendChild(logList);
      }
      detail.appendChild(traceCard);

      // Targeted @subagent Steer / Follow-up Box
      const steerBox = el('div', 'wb-subagent-steer-box');
      const steerInput = el('input', 'wb-subagent-steer-input') as HTMLInputElement;
      steerInput.type = 'text';
      steerInput.dataset.testid = 'wb-subagent-steer-input';
      steerInput.value = subagentSteerDraft;
      steerInput.placeholder = `向 @${selectedSub.subagentId} 发送追加或纠偏指令...`;
      steerInput.addEventListener('input', () => {
        subagentSteerDraft = steerInput.value;
      });
      steerInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.isComposing) {
          e.preventDefault();
          void handleSubmitSubagentSteer(selectedSub.subagentId);
        }
      });

      const steerBtn = el('button', 'wb-btn wb-btn-primary', '发送 →');
      steerBtn.type = 'button';
      steerBtn.dataset.testid = 'wb-subagent-steer-submit';
      steerBtn.addEventListener('click', () => {
        void handleSubmitSubagentSteer(selectedSub.subagentId);
      });
      steerBox.append(steerInput, steerBtn);
      detail.appendChild(steerBox);

      container.appendChild(detail);
      return;
    }

    // Overview Mode
    const workingSubs = subagents.filter(
      (s) => s.status === 'running' || s.status === 'queued' || s.status === 'waiting_approval',
    ).length;
    const doneSubs = subagents.filter((s) => s.status === 'completed').length;
    const runningJobs = bgJobs.filter((j) => j.status === 'running').length;

    const summaryStrip = el('div', 'wb-fleet-card');
    summaryStrip.dataset.testid = 'wb-fleet-summary';
    const sumTop = el('div', 'wb-row');
    sumTop.append(
      el('strong', undefined, '并行子代理与后台作业'),
      el(
        'span',
        'wb-muted',
        pool
          ? `并发槽位 ${pool.activeWorkers}/${pool.maxConcurrency}${pool.degradedSerial ? ' (串行保护)' : ''}`
          : '并发上限 3',
      ),
    );
    const metricsRow = el('div', 'wb-fleet-metrics');
    metricsRow.append(
      el('span', 'wb-fleet-metric', `${workingSubs} 子代理运行中`),
      el('span', 'wb-fleet-metric', `${doneSubs} 已完成`),
      el('span', 'wb-fleet-metric', `${runningJobs} 后台作业`),
    );
    const limitRow = el('div', 'wb-row');
    limitRow.appendChild(el('span', 'wb-muted', '后台并发标签上限'));
    const limitPos = el('span', 'wb-conc-pos');
    limitPos.dataset.testid = 'wb-concurrency-pos';
    limitRow.appendChild(limitPos);

    const currentLimit = clampConcurrency(
      state?.preferences.maxConcurrentWorkers ?? pool?.maxConcurrency ?? 3,
    );
    const sliderWrap = el('div', 'wb-conc-slider-wrap');
    sliderWrap.dataset.testid = 'wb-concurrency-slider-wrap';

    const slider = document.createElement('input');
    slider.type = 'range';
    slider.className = 'wb-conc-slider';
    slider.min = String(MIN_WORKER_CONCURRENCY);
    slider.max = String(MAX_WORKER_CONCURRENCY);
    slider.step = '1';
    slider.value = String(currentLimit);
    slider.dataset.testid = 'wb-concurrency-slider';
    slider.setAttribute('aria-label', '后台并发标签上限');

    const ticksRow = el('div', 'wb-conc-ticks');
    const tickValues = [1, 4, 8, 12, 16] as const;
    const tickButtons: Array<{ value: number; btn: HTMLButtonElement }> = [];

    const syncSliderVisual = (val: number): void => {
      const clamped = clampConcurrency(val);
      const ratio =
        (clamped - MIN_WORKER_CONCURRENCY) / (MAX_WORKER_CONCURRENCY - MIN_WORKER_CONCURRENCY);
      slider.style.setProperty(
        '--wb-slider-pct',
        `calc(7px + (100% - 14px) * ${ratio.toFixed(6)})`,
      );
      slider.title = `后台并发标签上限 ${clamped} / ${MAX_WORKER_CONCURRENCY}`;
      limitPos.textContent = `当前 ${clamped} / ${MAX_WORKER_CONCURRENCY}`;
      for (const item of tickButtons) {
        item.btn.classList.toggle('active', item.value === clamped);
      }
    };

    for (const n of tickValues) {
      const tb = el('button', 'wb-conc-tick', String(n));
      tb.type = 'button';
      tb.dataset.testid = `wb-concurrency-tick-${n}`;
      tb.title = `后台并发标签上限 ${n}`;
      const ratio =
        (n - MIN_WORKER_CONCURRENCY) / (MAX_WORKER_CONCURRENCY - MIN_WORKER_CONCURRENCY);
      if (n === MIN_WORKER_CONCURRENCY) {
        tb.dataset.edge = 'start';
        tb.style.left = '0%';
      } else if (n === MAX_WORKER_CONCURRENCY) {
        tb.dataset.edge = 'end';
        tb.style.left = '100%';
      } else {
        tb.style.left = `calc(7px + (100% - 14px) * ${ratio.toFixed(6)})`;
      }
      tb.addEventListener('click', () => {
        slider.value = String(n);
        syncSliderVisual(n);
        void controller.updatePreferences({ maxConcurrentWorkers: n });
      });
      ticksRow.appendChild(tb);
      tickButtons.push({ value: n, btn: tb });
    }

    slider.addEventListener('input', () => {
      syncSliderVisual(Number(slider.value));
    });
    slider.addEventListener('change', () => {
      const nextLimit = clampConcurrency(Number(slider.value));
      slider.value = String(nextLimit);
      syncSliderVisual(nextLimit);
      void controller.updatePreferences({ maxConcurrentWorkers: nextLimit });
    });

    syncSliderVisual(currentLimit);
    sliderWrap.append(slider, ticksRow);

    summaryStrip.append(sumTop, metricsRow, limitRow, sliderWrap);
    container.appendChild(summaryStrip);

    // Section 1: Subagents
    const subSecLabel = el('div', 'wb-sec-label');
    subSecLabel.append(
      el('span', undefined, `子代理实例 (${subagents.length})`),
      el('span', 'wb-muted', subagents.length > 0 ? '点击查看独立轨迹' : ''),
    );
    container.appendChild(subSecLabel);

    if (subagents.length === 0) {
      container.appendChild(
        el('div', 'wb-muted', '主代理调用 spawn_subagents 后，将在此实时展示各路子代理进度与产出。'),
      );
    } else {
      for (const sub of subagents) {
        const st = formatSubagentStatus(sub.status);
        const card = el(
          'button',
          `wb-fleet-sub-card ${highlightedFleetKey === `sub:${sub.subagentId}` ? 'is-jump-target' : ''}`.trim(),
        );
        card.type = 'button';
        card.dataset.testid = `wb-inspector-sub-${sub.subagentId}`;
        card.dataset.subagentId = sub.subagentId;

        const top = el('div', 'wb-row');
        const left = el('div', 'wb-subagent-row-title-wrap');
        left.append(
          el('span', st.dotClass),
          el('span', 'wb-role-tag', ROLE_LABELS[sub.role]),
          el('strong', 'wb-subagent-title', sub.title),
        );
        top.append(left, el('span', st.badgeClass, st.label));

        const mid = el(
          'div',
          'wb-muted',
          `@${sub.subagentId} · R${sub.round}/${sub.maxRounds} · ${
            sub.isolation === 'worktree'
              ? sub.worktreeApplied
                ? 'Worktree 已合入'
                : 'Worktree 隔离'
              : '共享工作区'
          }`,
        );

        const bottomText = (sub.summary ?? sub.currentActivity ?? '').replace(/\s+/g, ' ').trim();
        const bottom = el('div', 'wb-subagent-row-sub', bottomText || '正在等待响应...');

        card.append(top, mid, bottom);
        card.addEventListener('click', () => {
          selectedSubagentId = sub.subagentId;
          render();
        });
        container.appendChild(card);
      }
    }

    // Section 2: Background Jobs (`start_job`)
    const jobSecLabel = el('div', 'wb-sec-label');
    jobSecLabel.appendChild(el('span', undefined, `后台异步命令 (${bgJobs.length})`));
    container.appendChild(jobSecLabel);

    if (bgJobs.length === 0) {
      container.appendChild(
        el('div', 'wb-muted', '长耗时编译、测试或第三方 CLI 通过 start_job 启动后在此后台流式输出。'),
      );
    } else {
      for (const job of bgJobs) {
        const jCard = el(
          'div',
          `wb-fleet-card ${highlightedFleetKey === `job:${job.jobId}` ? 'is-jump-target' : ''}`.trim(),
        );
        jCard.dataset.testid = `wb-bg-job-card-${job.jobId}`;
        jCard.dataset.jobId = job.jobId;

        const jTop = el('div', 'wb-row');
        jTop.appendChild(el('span', 'wb-tool-name wb-bg-job-cmd', `$ ${job.commandLine}`));

        const jRight = el('div', 'wb-composer-left');
        if (job.compactionLabel) {
          jRight.appendChild(el('span', 'wb-role-tag', job.compactionLabel));
        }
        if (job.status === 'running') {
          jRight.appendChild(el('span', 'wb-status-tag active', '运行中'));
          if (controller.stopBackgroundJob) {
            const stopJobBtn = el('button', 'wb-btn wb-btn-danger', '终止');
            stopJobBtn.type = 'button';
            stopJobBtn.dataset.testid = `wb-btn-stop-job-${job.jobId}`;
            stopJobBtn.addEventListener('click', () => {
              void controller
                .stopBackgroundJob!(job.jobId)
                .then(() => showToast(`已终止后台作业 ${job.jobId}`))
                .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
            });
            jRight.appendChild(stopJobBtn);
          }
        } else if (job.status === 'completed') {
          jRight.appendChild(el('span', 'wb-badge-ok', `exit ${job.exitCode ?? 0}`));
        } else if (job.status === 'failed') {
          jRight.appendChild(el('span', 'wb-badge-err', `exit ${job.exitCode ?? -1}`));
        } else {
          jRight.appendChild(el('span', 'wb-status-tag', '已终止'));
        }
        jTop.appendChild(jRight);
        jCard.appendChild(jTop);

        jCard.appendChild(
          el('div', 'wb-muted', `${job.jobId} · 耗时 ${formatDurationMs(job.durationMs)}`),
        );

        const combinedOut = [job.stdout, job.stderr].filter(Boolean).join('\n').trim();
        if (combinedOut) {
          jCard.appendChild(el('pre', 'wb-pre', combinedOut.slice(-2000)));
        }
        container.appendChild(jCard);
      }
    }
  }

  function renderMcpInspector(container: HTMLElement): void {
    const hub = state?.mcpHub ?? {
      servers: [],
      tools: [],
      projectMcpPath: null,
      projectMcpTrusted: false,
    };
    const candidates = state?.mcpImportCandidates ?? [];
    const currentWsId =
      state?.checkpoint?.binding.workspaceId ??
      state?.preferences.selectedWorkspaceId ??
      state?.workspaces[0]?.workspaceId ??
      null;

    // Dual-Channel Golden Division Guidance Card
    const guideCard = el('div', 'wb-fleet-card');
    guideCard.dataset.testid = 'wb-mcp-dual-channel-card';
    guideCard.append(
      el('strong', undefined, '双通道 MCP 协同边界'),
      el(
        'div',
        'wb-muted',
        '1. 云端公网服务（GitHub / Workspace / Notion 等）：推荐直接在 Gemini 网页的 Customize → Connectors 开启，由 Google 服务器原生零配置执行，不占本地上下文。',
      ),
      el(
        'div',
        'wb-muted',
        '2. 本机命令行与内网服务（SQLite / Docker / Playwright / 内网 API）：在此由 Rust gcb-host 原生托管，使用 local_mcp__* 命名空间与三档安全审批。',
      ),
    );

    const actionRow = el('div', 'wb-composer-left');
    const toggleAddBtn = el(
      'button',
      'wb-btn wb-btn-primary',
      showMcpAddForm ? '收起配置框' : '+ 添加 / 导入 MCP JSON',
    );
    toggleAddBtn.type = 'button';
    toggleAddBtn.dataset.testid = 'wb-btn-toggle-mcp-add';
    toggleAddBtn.addEventListener('click', () => {
      showMcpAddForm = !showMcpAddForm;
      render();
    });
    actionRow.appendChild(toggleAddBtn);

    if (controller.scanMcpImports) {
      const scanBtn = el('button', 'wb-btn', '扫描 Claude/Cursor 配置');
      scanBtn.type = 'button';
      scanBtn.dataset.testid = 'wb-btn-scan-mcp';
      scanBtn.addEventListener('click', () => {
        void controller
          .scanMcpImports!()
          .then(() => showToast('已扫描本机 Claude Desktop / Cursor MCP 配置。'))
          .catch((err) => showToast(`扫描失败：${err instanceof Error ? err.message : String(err)}`));
      });
      actionRow.appendChild(scanBtn);
    }

    if (controller.refreshMcpHub) {
      const refBtn = el('button', 'wb-btn wb-btn-ghost', '↻ 刷新重连');
      refBtn.type = 'button';
      refBtn.dataset.testid = 'wb-btn-refresh-mcp';
      refBtn.addEventListener('click', () => {
        void controller
          .refreshMcpHub!()
          .then(() => showToast('已刷新本地 MCP 连接与工具目录。'))
          .catch((err) => showToast(`刷新失败：${err instanceof Error ? err.message : String(err)}`));
      });
      actionRow.appendChild(refBtn);
    }
    guideCard.appendChild(actionRow);
    container.appendChild(guideCard);

    // Untrusted Project `.mcp.json` Security Gate Banner
    if (hub.projectMcpPath && !hub.projectMcpTrusted && currentWsId && controller.setProjectMcpTrust) {
      const trustCard = el('div', 'wb-decision-card');
      trustCard.dataset.testid = 'wb-mcp-project-trust-card';
      trustCard.append(
        el('strong', undefined, '⚠ 检测到项目级 MCP 配置（待信任授权）'),
        el(
          'div',
          'wb-muted',
          `当前仓库包含 ${hub.projectMcpPath}。为防止陌生仓库自动执行恶意命令，需你确认信任后才会启动其中的本地 MCP 进程。`,
        ),
      );
      const trustBtn = el('button', 'wb-btn wb-btn-attention', '信任并启用此项目 MCP →');
      trustBtn.type = 'button';
      trustBtn.dataset.testid = 'wb-btn-trust-project-mcp';
      trustBtn.addEventListener('click', () => {
        void controller
          .setProjectMcpTrust!(currentWsId, true)
          .then(() => showToast('已信任并加载当前项目的本地 MCP 配置。'))
          .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
      });
      trustCard.appendChild(trustBtn);
      container.appendChild(trustCard);
    }

    // Add / Paste standard `mcpServers` JSON form
    if (showMcpAddForm && controller.importMcpJson) {
      const formCard = el('div', 'wb-fleet-card');
      formCard.dataset.testid = 'wb-mcp-import-form';
      formCard.appendChild(
        el('div', 'wb-sec-label', '粘贴兼容 Claude / Cursor 的 mcpServers JSON（支持 ${ENV_VAR}）'),
      );
      const ta = el('textarea', 'wb-textarea') as HTMLTextAreaElement;
      ta.dataset.testid = 'wb-mcp-json-input';
      ta.rows = 6;
      ta.value =
        mcpJsonDraft ||
        '{\n  "mcpServers": {\n    "sqlite_local": {\n      "command": "uvx",\n      "args": ["mcp-server-sqlite", "--db-path", "./dev.db"]\n    }\n  }\n}';
      if (!mcpJsonDraft) {
        mcpJsonDraft = ta.value;
      }
      ta.addEventListener('input', () => {
        mcpJsonDraft = ta.value;
      });
      const saveBtn = el('button', 'wb-btn wb-btn-primary', '保存并连接 →');
      saveBtn.type = 'button';
      saveBtn.dataset.testid = 'wb-btn-save-mcp-json';
      saveBtn.addEventListener('click', () => {
        void controller
          .importMcpJson!(mcpJsonDraft)
          .then(() => {
            showMcpAddForm = false;
            mcpJsonDraft = '';
            showToast('已导入并保存本地 MCP Server 配置（密钥仅保存在本机 Host）。');
          })
          .catch((err) => showToast(`导入失败：${err instanceof Error ? err.message : String(err)}`));
      });
      formCard.append(ta, saveBtn);
      container.appendChild(formCard);
    }

    // Discovered Claude / Cursor Import Candidates
    if (candidates.length > 0 && controller.importMcpJson) {
      const candSec = el('div', 'wb-fleet-card');
      candSec.dataset.testid = 'wb-mcp-candidates';
      candSec.appendChild(el('div', 'wb-sec-label', `发现本机可导入配置 (${candidates.length})`));
      for (const c of candidates) {
        const row = el('div', 'wb-fleet-card');
        const rTop = el('div', 'wb-row');
        rTop.append(
          el('strong', undefined, `${c.serverId} (${c.sourceApp})`),
          el('span', 'wb-role-tag', c.transport),
        );
        row.appendChild(rTop);
        row.appendChild(el('div', 'wb-muted', c.commandOrUrl));
        if (c.cloudOverlapHint) {
          row.appendChild(el('div', 'wb-muted', `💡 ${c.cloudOverlapHint}`));
        }
        const impBtn = el('button', 'wb-btn', '导入此服务');
        impBtn.type = 'button';
        impBtn.addEventListener('click', () => {
          const payload = JSON.stringify({ mcpServers: { [c.serverId]: c.config } });
          void controller
            .importMcpJson!(payload)
            .then(() => showToast(`已导入 ${c.serverId}`))
            .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
        });
        row.appendChild(impBtn);
        candSec.appendChild(row);
      }
      container.appendChild(candSec);
    }

    // Active / Configured Local MCP Servers List
    const srvLabel = el('div', 'wb-sec-label');
    srvLabel.append(
      el('span', undefined, `本地 MCP 服务 (${hub.servers.length})`),
      el('span', 'wb-muted', `已启用工具 ${hub.tools.length}`),
    );
    container.appendChild(srvLabel);

    if (hub.servers.length === 0) {
      container.appendChild(
        el('div', 'wb-muted', '尚未配置本地 MCP 服务。点击上方「+ 添加 / 导入 MCP JSON」即可接入本机 stdio 或内网 HTTP/SSE 工具。'),
      );
      return;
    }

    for (const srv of hub.servers) {
      const sCard = el('div', 'wb-fleet-card');
      sCard.dataset.testid = `wb-mcp-server-${srv.serverId}`;

      const sTop = el('div', 'wb-row');
      const sTitle = el('div', 'wb-subagent-row-title-wrap');
      const dotCls =
        srv.status === 'connected'
          ? 'wb-dot dot-ok'
          : srv.status === 'error'
            ? 'wb-dot dot-err'
            : 'wb-dot';
      sTitle.append(
        el('span', dotCls),
        el('strong', undefined, srv.serverId),
        el('span', 'wb-role-tag', srv.transport === 'streamable_http' ? 'HTTP/SSE' : 'stdio'),
      );
      if (srv.scope === 'project') {
        sTitle.appendChild(el('span', 'wb-role-tag', '项目级'));
      }

      const sControls = el('div', 'wb-composer-left');
      const statusText =
        srv.status === 'connected'
          ? `${srv.tools.filter((t) => t.enabled).length}/${srv.tools.length} 工具`
          : srv.status === 'untrusted_project'
            ? '待信任'
            : srv.status === 'error'
              ? '连接失败'
              : '已停用';
      sControls.appendChild(
        el(
          'span',
          srv.status === 'connected'
            ? 'wb-status-tag ok'
            : srv.status === 'error'
              ? 'wb-status-tag err'
              : 'wb-status-tag',
          statusText,
        ),
      );

      if (srv.scope === 'global' && controller.toggleMcpServer) {
        const togBtn = el('button', 'wb-btn wb-btn-ghost', srv.enabled ? '停用' : '启用');
        togBtn.type = 'button';
        togBtn.dataset.testid = `wb-mcp-toggle-${srv.serverId}`;
        togBtn.addEventListener('click', () => {
          void controller
            .toggleMcpServer!(srv.serverId, !srv.enabled)
            .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
        });
        sControls.appendChild(togBtn);
      }
      if (srv.scope === 'global' && controller.removeMcpServer) {
        const delBtn = el('button', 'wb-btn wb-btn-danger', '移除');
        delBtn.type = 'button';
        delBtn.addEventListener('click', () => {
          void controller
            .removeMcpServer!(srv.serverId)
            .then(() => showToast(`已移除本地 MCP 服务 ${srv.serverId}`))
            .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
        });
        sControls.appendChild(delBtn);
      }

      sTop.append(sTitle, sControls);
      sCard.appendChild(sTop);

      const endpointDesc =
        srv.transport === 'streamable_http'
          ? srv.url ?? ''
          : `${srv.command ?? ''} ${srv.args.join(' ')}`.trim();
      if (endpointDesc) {
        sCard.appendChild(el('div', 'wb-muted', endpointDesc));
      }
      if (srv.envKeys.length > 0 || srv.headerKeys.length > 0) {
        const secretKeys = [...srv.envKeys, ...srv.headerKeys];
        sCard.appendChild(
          el('div', 'wb-muted', `已托管密钥字段（Host 侧隔离）：${secretKeys.join(', ')}`),
        );
      }
      if (srv.cloudOverlapHint) {
        sCard.appendChild(el('div', 'wb-muted', `💡 ${srv.cloudOverlapHint}`));
      }
      if (srv.lastError) {
        sCard.appendChild(el('div', 'wb-badge-err', `错误：${srv.lastError}`));
      }

      const isExpanded = expandedMcpServers.has(srv.serverId);
      if (srv.tools.length > 0 || srv.stderrTail.length > 0) {
        const expBtn = el(
          'button',
          'wb-btn wb-btn-ghost',
          isExpanded
            ? `▾ 收起工具与日志`
            : `▸ 管理 ${srv.tools.length} 个工具${srv.stderrTail.length > 0 ? ' / 查看排障日志' : ''}`,
        );
        expBtn.type = 'button';
        expBtn.dataset.testid = `wb-mcp-expand-${srv.serverId}`;
        expBtn.addEventListener('click', () => {
          if (isExpanded) expandedMcpServers.delete(srv.serverId);
          else expandedMcpServers.add(srv.serverId);
          render();
        });
        sCard.appendChild(expBtn);
      }

      if (isExpanded) {
        for (const t of srv.tools) {
          const tRow = el('div', 'wb-subagent-log-item');
          const tLeft = el('div', 'wb-subagent-row-title-wrap');
          const chk = document.createElement('input');
          chk.type = 'checkbox';
          chk.checked = t.enabled;
          chk.disabled = srv.scope !== 'global' || !controller.updateMcpToolPolicy;
          chk.addEventListener('change', () => {
            void controller.updateMcpToolPolicy?.({
              serverId: srv.serverId,
              toolName: t.rawName,
              enabled: chk.checked,
            });
          });
          tLeft.append(
            chk,
            el('span', 'wb-tool-name', t.rawName),
            el('span', 'wb-muted', t.effectiveReadOnly ? '只读免批' : '写/需审批'),
          );
          tRow.append(tLeft, el('div', 'wb-muted', t.description.slice(0, 80)));
          sCard.appendChild(tRow);
        }
        if (srv.stderrTail.length > 0) {
          sCard.append(
            el('div', 'wb-muted', 'STDERR 诊断日志'),
            el('pre', 'wb-pre', srv.stderrTail.join('\n')),
          );
        }
      }

      container.appendChild(sCard);
    }
  }

  function render(): void {
    if (activeResize !== null) {
      pendingRenderAfterResize = true;
      return;
    }
    if (root.isConnected) {
      wasConnected = true;
    }

    const nextStickySessionKey =
      state?.checkpoint?.sessionId ?? state?.checkpoint?.binding.conversationKey ?? '__empty__';
    const sessionSwitched =
      lastStickySessionKey !== null && nextStickySessionKey !== lastStickySessionKey;
    if (sessionSwitched) {
      shareCaptureController.close();
      stickyBottom = true;
      showScrollBtn = false;
    }
    lastStickySessionKey = nextStickySessionKey;

    // Preserve active input focus & cursor across background poller re-renders if a pane rebuilds
    const activeEl = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
    const activeTestId = activeEl?.dataset?.testid ?? null;
    const selStart = activeEl && 'selectionStart' in activeEl ? activeEl.selectionStart : null;
    const selEnd = activeEl && 'selectionEnd' in activeEl ? activeEl.selectionEnd : null;

    const cp = state?.checkpoint ?? null;
    const subagents = cp?.subagents ?? [];
    const bgJobs = cp?.backgroundJobs ?? [];
    const feedback = state ? deriveTurnFeedback(state) : null;
    const isActiveRun = Boolean(
      cp &&
        ['BINDING', 'WAIT_AI', 'PARSE', 'APPROVAL', 'EXECUTE', 'WAIT_SUBAGENTS', 'WAIT_JOBS', 'CHECKPOINT', 'SEND_RESULT'].includes(
          cp.state,
        ),
    );
    latestIsActiveRun = isActiveRun;
    const currentPlatform: WebModelPlatform = normalizePlatformId(
      (isEmbedded ? state?.activeTabGemini?.platform : undefined) ??
        (isActiveRun ? cp?.platform : undefined) ??
        state?.preferences.preferredPlatform ??
        DEFAULT_WEB_MODEL_PLATFORM,
    );
    const currentPlatformShort = getPlatformDescriptor(currentPlatform).shortLabel;
    const formatConvShort = (key: string): string => formatPlatformConversationShortId(key, '新会话');
    const boundConvKey = cp?.binding.conversationKey ?? null;
    const activeConvKey = state?.activeTabGemini?.conversationKey ?? null;
    const isBoundConversationMismatch = Boolean(
      cp &&
        cp.state !== 'IDLE' &&
        cp.state !== 'COMPLETED' &&
        boundConvKey &&
        boundConvKey !== 'conv:new' &&
        activeConvKey &&
        activeConvKey !== boundConvKey,
    );
    const viewingSubagent = isBoundConversationMismatch
      ? (subagents.find((s) => s.conversationKey === activeConvKey) ?? null)
      : null;

    const leftAutoCollapsed = getViewportWidth() <= HIDE_LEFT_BREAKPOINT_PX;
    lastLeftAutoCollapsed = leftAutoCollapsed;
    if (!leftAutoCollapsed && leftOverlayOpen) {
      leftOverlayOpen = false;
    }
    const isLeftOverlayActive = leftAutoCollapsed && leftOverlayOpen;
    const isLeftOverlayEntering = isLeftOverlayActive && !wasLeftOverlayActive;
    wasLeftOverlayActive = isLeftOverlayActive;
    const leftEffectivelyOpen = leftAutoCollapsed ? leftOverlayOpen : showLeft;

    let layout = persistentLayoutEl;
    let leftPane = persistentLeftPaneEl;
    let centerPane = persistentCenterPaneEl;
    let topbar = persistentTopbarEl;
    let streamWrap = persistentStreamWrapEl;
    let stream = persistentStreamEl;
    let streamInner = persistentStreamInnerEl;
    let scrollBtn = persistentScrollBtnEl;
    let pinnedPromptRail = persistentPinnedPromptRailEl;
    let handoffLampRail = persistentHandoffLampRailEl;
    let handoffLampBtn = persistentHandoffLampBtnEl;
    let compWrap = persistentComposerWrapEl;
    let rightPane = persistentRightPaneEl;
    let rHeader = persistentRightHeaderEl;
    let rBody = persistentRightBodyEl;
    let layoutFreshlyMounted = false;
    if (
      !layout ||
      layout.parentElement !== root ||
      !leftPane ||
      leftPane.parentElement !== layout ||
      !centerPane ||
      centerPane.parentElement !== layout ||
      !topbar ||
      !streamWrap ||
      !stream ||
      !streamInner ||
      !scrollBtn ||
      !pinnedPromptRail ||
      !handoffLampRail ||
      !handoffLampBtn ||
      !compWrap ||
      !rightPane ||
      rightPane.parentElement !== layout ||
      !rHeader ||
      !rBody
    ) {
      teardownStreamPinObservers();
      clearLeftOverlayEntering(layout);
      streamNodeCache.clear();
      layout = el('div', 'wb-layout');
      leftPane = el('aside', 'wb-left');
      const boundLayout = layout;
      const boundLeftPane = leftPane;
      boundLeftPane.addEventListener('animationend', (e) => {
        if (
          e.target === boundLeftPane &&
          (!e.animationName || e.animationName === 'wb-left-overlay-in')
        ) {
          clearLeftOverlayEntering(boundLayout);
        }
      });

      centerPane = el('main', 'wb-center');
      topbar = el('header', 'wb-topbar');
      streamWrap = el('div', 'wb-stream-wrap');
      stream = el('div', 'wb-stream');
      stream.dataset.testid = 'wb-chat-stream';
      streamInner = el('div', 'wb-stream-inner');
      stream.appendChild(streamInner);

      scrollBtn = el('button', 'wb-scroll-bottom-btn') as HTMLButtonElement;
      scrollBtn.type = 'button';
      scrollBtn.title = '回到底部';
      scrollBtn.setAttribute('aria-label', '回到底部');
      scrollBtn.appendChild(createWorkbenchIcon('arrow-down', 'wb-svg-icon'));
      scrollBtn.hidden = !showScrollBtn;
      const boundStream = stream;
      const boundStreamInner = streamInner;
      const boundScrollBtn = scrollBtn;
      scrollBtn.addEventListener('click', () => {
        stickyBottom = true;
        syncStickyBottomClass(boundStream);
        schedulePinStreamToBottom(boundStream, boundScrollBtn);
      });

      stream.addEventListener(
        'scroll',
        () => {
          if (shareCaptureController.isActive()) {
            return;
          }
          if (isProgrammaticStreamScroll) {
            syncPinnedPrompt();
            return;
          }
          if (!boundStream.classList.contains('is-scrolling')) {
            boundStream.classList.add('is-scrolling');
          }
          if (streamScrollingTimer !== null) {
            clearTimeout(streamScrollingTimer);
          }
          streamScrollingTimer = setTimeout(() => {
            streamScrollingTimer = null;
            boundStream.classList.remove('is-scrolling');
          }, 140);

          const currentTop = boundStream.scrollTop;
          const distFromBottom = boundStream.scrollHeight - currentTop - boundStream.clientHeight;
          const scrolledUp = currentTop < lastStreamScrollTop - 1;
          lastStreamScrollTop = currentTop;

          if (distFromBottom < 48) {
            stickyBottom = true;
          } else if (scrolledUp) {
            stickyBottom = false;
          } else if (stickyBottom) {
            // Async layout growth (e.g. injected bubble thumbnails / composer growth) before a queued
            // scroll event fires should keep the viewport pinned rather than detaching stickyBottom.
            pinStreamToBottom(boundStream, boundScrollBtn);
            return;
          }

          syncStickyBottomClass(boundStream);
          const shouldShow = !stickyBottom;
          if (shouldShow !== showScrollBtn) {
            showScrollBtn = shouldShow;
            boundScrollBtn.hidden = !showScrollBtn;
          }
          syncPinnedPrompt();
        },
        { passive: true },
      );
      stream.addEventListener(
        'load',
        () => {
          if (stickyBottom && activeStreamEl === boundStream) {
            pinStreamToBottom(boundStream, boundScrollBtn);
          } else {
            scheduleSyncPinnedPrompt();
          }
        },
        true,
      );

      pinnedPromptRail = el('div', 'wb-pinned-prompt-rail');
      pinnedPromptRail.dataset.testid = 'wb-pinned-prompt-rail';
      pinnedPromptRail.hidden = true;
      const pinnedPromptShell = el('div', 'wb-pinned-prompt-shell');
      const pinnedPromptBubble = el('div', 'wb-pinned-prompt-bubble');
      pinnedPromptBubble.dataset.testid = 'wb-pinned-prompt';
      pinnedPromptBubble.setAttribute('role', 'region');
      pinnedPromptBubble.setAttribute('aria-label', '当前对话提问');
      pinnedPromptBubble.title = '点击回到原提问位置';

      const pinnedPromptContent = el('div', 'wb-pinned-prompt-content md-body');
      pinnedPromptContent.dataset.testid = 'wb-pinned-prompt-content';

      const pinnedPromptAttach = el('span', 'wb-pinned-prompt-attach');
      pinnedPromptAttach.dataset.testid = 'wb-pinned-prompt-attach';
      pinnedPromptAttach.hidden = true;

      const pinnedPromptToggleBtn = el('button', 'wb-pinned-prompt-toggle') as HTMLButtonElement;
      pinnedPromptToggleBtn.type = 'button';
      pinnedPromptToggleBtn.dataset.testid = 'wb-pinned-prompt-toggle';
      pinnedPromptToggleBtn.hidden = true;
      pinnedPromptToggleBtn.setAttribute('aria-expanded', 'false');
      const pinnedPromptToggleLabel = el('span', undefined, '展开更多');
      const pinnedPromptToggleChevron = createWorkbenchIcon(
        'chevron-down',
        'wb-svg-icon wb-user-toggle-chevron',
      );
      pinnedPromptToggleBtn.append(pinnedPromptToggleLabel, pinnedPromptToggleChevron);
      pinnedPromptToggleBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        setPinnedPromptExpanded(!pinnedPromptExpanded);
      });

      pinnedPromptBubble.addEventListener('click', (e) => {
        const targetEl = e.target instanceof Element ? e.target : null;
        if (targetEl?.closest('button, a')) return;
        const selected = window.getSelection?.()?.toString().trim();
        if (selected) return;
        jumpToPinnedPrompt();
      });

      pinnedPromptBubble.addEventListener(
        'wheel',
        (e) => {
          if (!root.contains(boundStream)) return;
          if (
            pinnedPromptExpanded &&
            pinnedPromptContent.scrollHeight > pinnedPromptContent.clientHeight + 1
          ) {
            const atTop = pinnedPromptContent.scrollTop <= 0;
            const atBottom =
              pinnedPromptContent.scrollTop + pinnedPromptContent.clientHeight >=
              pinnedPromptContent.scrollHeight - 1;
            if ((e.deltaY < 0 && !atTop) || (e.deltaY > 0 && !atBottom)) {
              return;
            }
          }
          const deltaPx =
            e.deltaMode === 1
              ? e.deltaY * 16
              : e.deltaMode === 2
                ? e.deltaY * boundStream.clientHeight
                : e.deltaY;
          if (deltaPx !== 0) {
            e.preventDefault();
            boundStream.scrollTop += deltaPx;
          }
        },
        { passive: false },
      );

      pinnedPromptBubble.append(pinnedPromptContent, pinnedPromptAttach, pinnedPromptToggleBtn);
      pinnedPromptShell.appendChild(pinnedPromptBubble);
      pinnedPromptRail.appendChild(pinnedPromptShell);

      handoffLampRail = el('div', 'wb-handoff-lamp-rail');
      handoffLampRail.dataset.testid = 'wb-handoff-lamp-rail';
      handoffLampRail.hidden = true;
      const handoffLampInner = el('div', 'wb-handoff-lamp-rail-inner');
      handoffLampBtn = el('button', 'wb-handoff-lamp-btn') as HTMLButtonElement;
      handoffLampBtn.type = 'button';
      handoffLampBtn.dataset.testid = 'wb-handoff-lamp-btn';
      handoffLampBtn.setAttribute('aria-haspopup', 'dialog');
      handoffLampBtn.setAttribute('aria-expanded', 'false');
      handoffLampBtn.setAttribute('aria-label', '会话接续优化建议');
      const lampIconWrap = el('span', 'wb-handoff-lamp-icon-wrap');
      lampIconWrap.appendChild(createWorkbenchIcon('lightbulb', 'wb-svg-icon wb-handoff-lamp-icon'));
      handoffLampBtn.appendChild(lampIconWrap);
      const boundHandoffLampBtn = handoffLampBtn;
      handoffLampBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        hideTip();
        if (state?.checkpoint && isSessionDegraded(state.checkpoint).degraded) {
          handoffClickedInCurrentRun = true;
        }
        if (latestActiveLessonSuggestion?.evidenceKey) {
          seenLessonKeys.add(latestActiveLessonSuggestion.evidenceKey);
        }
        if (handoffPopoverOpen && handoffPopoverEl) {
          closeHandoffPopover();
        } else {
          closeModePopover();
          closeApprovalPopover();
          closeQueueMoreMenu();
          closeSidebarMenu();
          handoffPopoverOpen = true;
          renderHandoffPopover(boundHandoffLampBtn);
        }
        render();
      });
      handoffLampInner.appendChild(handoffLampBtn);
      handoffLampRail.appendChild(handoffLampInner);

      streamWrap.append(stream, pinnedPromptRail, scrollBtn, handoffLampRail);
      compWrap = el('div', 'wb-composer-wrap');
      centerPane.append(topbar, streamWrap, compWrap);

      rightPane = el('aside', 'wb-right');
      rHeader = el('div', 'wb-right-header');
      rBody = el('div', 'wb-right-body');
      rBody.dataset.testid = 'wb-right-body';
      const cancelFleetJumpLanding = () => {
        activeFleetJumpLanding = null;
      };
      rBody.addEventListener('wheel', cancelFleetJumpLanding, { passive: true });
      rBody.addEventListener('pointerdown', cancelFleetJumpLanding, { passive: true });
      rightPane.append(rHeader, rBody);

      const leftResizer = createPaneResizer('left', layout, leftPane, rightPane);
      const rightResizer = createPaneResizer('right', layout, rightPane, leftPane);
      layout.append(leftPane, leftResizer, centerPane, rightResizer, rightPane);
      root.replaceChildren(layout);

      persistentLayoutEl = layout;
      persistentLeftPaneEl = leftPane;
      persistentLeftResizerEl = leftResizer;
      persistentCenterPaneEl = centerPane;
      persistentTopbarEl = topbar;
      persistentStreamWrapEl = streamWrap;
      persistentStreamEl = stream;
      persistentStreamInnerEl = streamInner;
      persistentScrollBtnEl = scrollBtn;
      persistentPinnedPromptRailEl = pinnedPromptRail;
      persistentPinnedPromptBubbleEl = pinnedPromptBubble;
      persistentPinnedPromptContentEl = pinnedPromptContent;
      persistentPinnedPromptAttachEl = pinnedPromptAttach;
      persistentPinnedPromptToggleBtnEl = pinnedPromptToggleBtn;
      persistentPinnedPromptToggleLabelEl = pinnedPromptToggleLabel;
      persistentPinnedPromptToggleChevronEl = pinnedPromptToggleChevron;
      pinnedPromptKey = null;
      pinnedPromptRawText = '';
      pinnedPromptLastSig = null;
      pinnedPromptLastPushPx = null;
      pinnedPromptExpanded = false;
      pinnedPromptCollapsible = false;
      pinnedPromptTargetEl = null;
      persistentHandoffLampRailEl = handoffLampRail;
      persistentHandoffLampBtnEl = handoffLampBtn;
      persistentComposerWrapEl = compWrap;
      persistentTextareaEl = null;
      persistentComposerActionSync = null;
      persistentComposerResize = null;
      persistentRightResizerEl = rightResizer;
      persistentRightPaneEl = rightPane;
      persistentRightHeaderEl = rHeader;
      persistentRightTabsEl = null;
      persistentRightBodyEl = rBody;
      persistentLeftBackdropEl = null;
      persistentToastEl = null;
      lastLeftPaneSignature = null;
      lastTopbarSignature = null;
      lastComposerSignature = null;
      lastRightHeaderSignature = null;
      lastRightBodySignature = null;
      lastRightBodyViewKey = null;
      lastAppliedPaneWidthKey = null;
      activeStreamEl = boundStream;
      activeScrollBtnEl = boundScrollBtn;
      syncStickyBottomClass(boundStream);

      // Keep sticky scroll pinned through async image loads, MutationObserver DOM injections,
      // and viewport/composer height resizes (attached ONCE on the persistent scroll container!).
      if (typeof ResizeObserver !== 'undefined') {
        streamResizeObserver = new ResizeObserver(() => {
          if (stickyBottom && activeStreamEl === boundStream) {
            pinStreamToBottom(boundStream, boundScrollBtn);
          } else {
            scheduleSyncPinnedPrompt();
          }
          if (
            persistentPinnedPromptRailEl &&
            !persistentPinnedPromptRailEl.hidden &&
            !pinnedPromptExpanded
          ) {
            schedulePinnedPromptOverflowCheck();
          }
        });
        streamResizeObserver.observe(boundStream);
        streamResizeObserver.observe(boundStreamInner);
      }
      if (typeof MutationObserver !== 'undefined') {
        streamMutationObserver = new MutationObserver(() => {
          if (stickyBottom && activeStreamEl === boundStream) {
            pinStreamToBottom(boundStream, boundScrollBtn);
          } else {
            scheduleSyncPinnedPrompt();
          }
        });
        streamMutationObserver.observe(boundStreamInner, { childList: true, subtree: true });
      }
      layoutFreshlyMounted = true;
    }

    if (sessionSwitched) {
      streamNodeCache.clear();
      streamInner.replaceChildren();
      scrollBtn.hidden = true;
      hidePinnedPrompt();
      syncStickyBottomClass(stream);
      pendingFleetJump = null;
      activeFleetJumpLanding = null;
      clearFleetHighlight(rBody);
    }

    layout.classList.toggle('hide-left', !showLeft);
    layout.classList.toggle('hide-right', !showRight);
    layout.classList.toggle('left-overlay-open', isLeftOverlayActive);
    if (isLeftOverlayEntering) {
      clearLeftOverlayEntering(layout);
      layout.classList.add('left-overlay-entering');
      const activeLayout = layout;
      leftOverlayEnterTimer = setTimeout(() => {
        leftOverlayEnterTimer = null;
        activeLayout.classList.remove('left-overlay-entering');
      }, 220);
    } else if (!isLeftOverlayActive) {
      clearLeftOverlayEntering(layout);
    }

    const createToggleLeftBtn = (): HTMLButtonElement => {
      const btn = toolItem('button', 'wb-btn wb-btn-ghost wb-pane-toggle-btn', {
        icon: createWorkbenchIcon(
          leftEffectivelyOpen ? 'bp-menu-closed' : 'bp-menu-open',
          'wb-svg-icon wb-bp-icon',
        ),
        label: leftEffectivelyOpen ? '收起左侧栏' : '展开左侧栏',
        tip: leftEffectivelyOpen ? '收起左侧栏' : '展开左侧栏',
        testid: 'wb-btn-toggle-left',
        tier: 1,
        iconOnly: true,
      }) as HTMLButtonElement;
      btn.setAttribute('aria-expanded', leftEffectivelyOpen ? 'true' : 'false');
      btn.addEventListener('click', () => {
        hideTip();
        if (getViewportWidth() <= HIDE_LEFT_BREAKPOINT_PX) {
          leftOverlayOpen = !leftOverlayOpen;
          if (!leftOverlayOpen) {
            closeSidebarMenu();
            hideSessionTip();
          }
          render();
          return;
        }
        showLeft = !showLeft;
        persistUiState({ saveVisibility: true });
        render();
      });
      return btn;
    };

    const createToggleRightBtn = (forEmbeddedTopbar = false): HTMLButtonElement => {
      const btn = toolItem('button', 'wb-btn wb-btn-ghost wb-pane-toggle-btn', {
        icon: createWorkbenchIcon(
          showRight ? 'bp-double-chevron-left' : 'bp-double-chevron-right',
          'wb-svg-icon wb-bp-icon',
        ),
        label: forEmbeddedTopbar
          ? showRight
            ? '收起右栏'
            : '检查器'
          : showRight
            ? '收起检查器'
            : '展开检查器',
        tip: showRight ? '收起右侧检查器' : '展开右侧检查器',
        testid: 'wb-btn-toggle-right',
        tier: 1,
        iconOnly: true,
      }) as HTMLButtonElement;
      btn.addEventListener('click', () => {
        hideTip();
        showRight = !showRight;
        persistUiState({ saveVisibility: true });
        render();
      });
      return btn;
    };

    // ================= LEFT PANE =================
    if (isLeftOverlayActive) {
      leftPane.dataset.overlay = 'true';
      leftPane.setAttribute('aria-label', '左侧导航栏（浮层）');
    } else {
      delete leftPane.dataset.overlay;
      leftPane.removeAttribute('aria-label');
    }

    const workspaces = state?.workspaces ?? [];
    const selectedWsId =
      state?.preferences.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null;
    const selectedProjId = state?.preferences.selectedProjectId ?? null;
    const sidebarTree = buildSidebarTreeModel({
      workspaces,
      projects: state?.projects,
      selectedWorkspaceId: selectedWsId,
      selectedProjectId: selectedProjId,
      checkpoint: cp,
      recentSessions: state?.recentSessions ?? [],
      activeTasks: state?.activeTasks ?? [],
      activeTabId: state?.activeTabGemini?.tabId ?? cp?.binding.tabId ?? null,
      nativeConversations: state?.sidebarConversations ?? [],
      activeTabPlatform: state?.activeTabGemini?.platform,
      activeTabConversationKey: state?.activeTabGemini?.conversationKey ?? null,
      activeTabTitle: state?.activeTabGemini?.conversationTitle ?? null,
      pinnedProjects,
      collapsedProjects,
      expandedMoreProjects,
      pinnedOverrides,
      unreadOverrides,
      archivedSessions,
      customTitles,
      showArchivedSessions,
      organizeMode: sidebarOrganize,
      sortMode: sidebarSort,
      projectOrder,
      sessionOrder,
      projectSectionMap,
      maxVisiblePerProject: DEFAULT_VISIBLE_SESSIONS_PER_PROJECT,
    });

    latestSidebarSessionItems = new Map<string, SidebarSessionItem>();
    for (const it of sidebarTree.pinnedItems) latestSidebarSessionItems.set(it.compositeKey, it);
    for (const grp of sidebarTree.projects) {
      for (const it of grp.items) latestSidebarSessionItems.set(it.compositeKey, it);
    }
    latestSidebarProjects = new Map(sidebarTree.projects.map((g) => [g.projectKey, g]));
    latestArchivedCount = sidebarTree.archivedCount;

    let leftPaneSignature: string | null = null;
    try {
      leftPaneSignature = JSON.stringify(
        {
          leftEffectivelyOpen,
          isActiveRun,
          hasResetSession: Boolean(controller.resetSession),
          sidebarTree,
          subagents: subagents.map((s) => [s.subagentId, s.status]),
          activeFleetSubagentId: rightTab === 'fleet' ? selectedSubagentId : null,
          renamingSessionKey,
          sidebarSort,
          showArchivedSessions,
          expandedMoreProjects: Array.from(expandedMoreProjects).sort(),
          hostConnected: Boolean(state?.hostConnected),
          hostError: state?.hostError ?? null,
          hostVersion: state?.hostInfo?.hostVersion ?? null,
          accountKey: state?.account?.accountKey ?? null,
          accountLabel: state?.account?.label ?? null,
        },
        (key, val) => (key === 'updatedAtMs' || key === 'latestUpdatedAtMs' ? undefined : val),
      );
    } catch {
      leftPaneSignature = null;
    }
    const activeRenameInput =
      renamingSessionKey !== null
        ? leftPane.querySelector<HTMLInputElement>('[data-testid="wb-sidebar-rename-input"]')
        : null;
    const preserveActiveRenameInput = Boolean(
      !layoutFreshlyMounted &&
        leftEffectivelyOpen &&
        activeRenameInput &&
        activeRenameInput.dataset.sessionKey === renamingSessionKey,
    );
    const shouldRebuildLeftPane =
      !preserveActiveRenameInput &&
      (layoutFreshlyMounted ||
        leftPaneSignature === null ||
        leftPaneSignature !== lastLeftPaneSignature);
    let rebuiltSessList: HTMLElement | null = null;
    let prevSessScrollTop = 0;

    if (shouldRebuildLeftPane) {
    const prevSessList = leftPane.querySelector<HTMLElement>('.wb-session-list');
    prevSessScrollTop = prevSessList ? prevSessList.scrollTop : 0;
    const manifestVersion =
      typeof chrome !== 'undefined' && typeof chrome.runtime?.getManifest === 'function'
        ? chrome.runtime.getManifest()?.version
        : undefined;
    const appVersionLabel = `v${state?.hostInfo?.hostVersion ?? manifestVersion ?? '0.2.6'}`;
    const brandBar = el('div', 'wb-brand-bar');
    brandBar.append(
      el('span', 'wb-brand-title', 'Gemini Coding Bridge'),
      el('span', 'wb-pill', appVersionLabel),
    );
    if (leftEffectivelyOpen) {
      brandBar.appendChild(createToggleLeftBtn());
    }

    const makeFilterIconBtn = (): HTMLButtonElement => {
      const btn = el(
        'button',
        `wb-sidebar-hdr-btn ${showArchivedSessions || sidebarOrganize !== 'project' || sidebarSort !== 'recent' ? 'is-filtered' : ''} ${openSidebarMenu?.kind === 'filter' ? 'active' : ''}`.trim(),
      ) as HTMLButtonElement;
      btn.type = 'button';
      btn.dataset.testid = 'wb-sidebar-filter-btn';
      btn.title = '排序与筛选会话';
      btn.setAttribute('aria-label', '排序与筛选会话');
      btn.setAttribute('aria-haspopup', 'menu');
      btn.setAttribute('aria-expanded', String(openSidebarMenu?.kind === 'filter'));
      btn.appendChild(createWorkbenchIcon('sliders', 'wb-svg-icon'));
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (openSidebarMenu?.kind === 'filter' && sidebarMenuPopoverEl) {
          closeSidebarMenu();
        } else {
          closeModePopover();
          closeApprovalPopover();
          closeHandoffPopover();
          closeQueueMoreMenu();
          openSidebarMenu = { kind: 'filter' };
          renderSidebarMenuPopover(btn);
        }
      });
      return btn;
    };

    const renderSidebarSessionRow = (
      item: SidebarSessionItem,
      opts: { indented?: boolean; inPinnedSection?: boolean; scopeKeys?: string[] } = {},
    ): HTMLElement => {
      const isMenuOpen =
        openSidebarMenu?.kind === 'session' && openSidebarMenu.compositeKey === item.compositeKey;
      const isRenaming = renamingSessionKey === item.compositeKey;
      const isManualDraggable = sidebarSort === 'manual' && !isRenaming;

      const row = el(
        'div',
        `wb-sidebar-item ${opts.indented ? 'is-indented' : ''} ${item.isActive ? 'active' : ''} ${item.isUnread ? 'is-unread' : ''} ${item.isArchived ? 'is-archived' : ''} ${isMenuOpen ? 'menu-open' : ''} ${isManualDraggable ? 'is-draggable' : ''}`.trim(),
      );
      row.dataset.sessionKey = item.compositeKey;
      if (isManualDraggable) {
        row.draggable = true;
        row.addEventListener('dragstart', (e) => {
          draggedSessionKey = item.compositeKey;
          draggedProjectKey = null;
          row.classList.add('is-dragging');
          try {
            e.dataTransfer?.setData('text/plain', item.compositeKey);
            if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
          } catch {
            // ignore in jsdom
          }
        });
        row.addEventListener('dragover', (e) => {
          if (!draggedSessionKey || draggedSessionKey === item.compositeKey) return;
          e.preventDefault();
          row.classList.add('is-drag-over');
        });
        row.addEventListener('dragleave', () => {
          row.classList.remove('is-drag-over');
        });
        row.addEventListener('drop', (e) => {
          row.classList.remove('is-drag-over');
          if (!draggedSessionKey || draggedSessionKey === item.compositeKey) return;
          e.preventDefault();
          const src = draggedSessionKey;
          draggedSessionKey = null;
          reorderSessionKeys(src, item.compositeKey, opts.scopeKeys ?? [src, item.compositeKey]);
        });
        row.addEventListener('dragend', () => {
          draggedSessionKey = null;
          row.classList.remove('is-dragging', 'is-drag-over');
        });
      }

      if (isRenaming) {
        const input = el('input', 'wb-sidebar-rename-input') as HTMLInputElement;
        input.type = 'text';
        input.dataset.testid = 'wb-sidebar-rename-input';
        input.dataset.sessionKey = item.compositeKey;
        input.value = renamingSessionDraft;
        input.setAttribute('aria-label', '重命名会话');
        let finished = false;
        let imeComposing = false;
        const finishCommit = () => {
          if (finished) return;
          finished = true;
          renamingSessionDraft = input.value;
          commitInlineSessionRename(item);
        };
        const finishCancel = () => {
          if (finished) return;
          finished = true;
          renamingSessionKey = null;
          renamingSessionDraft = '';
          render();
        };
        input.addEventListener('compositionstart', () => {
          imeComposing = true;
        });
        input.addEventListener('compositionend', () => {
          imeComposing = false;
          renamingSessionDraft = input.value;
        });
        input.addEventListener('input', () => {
          renamingSessionDraft = input.value;
        });
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !e.isComposing && !imeComposing && e.keyCode !== 229) {
            e.preventDefault();
            finishCommit();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            finishCancel();
          }
        });
        input.addEventListener('blur', finishCommit);
        row.appendChild(input);
        return row;
      }

      const mainBtn = el('button', 'wb-sidebar-item-btn') as HTMLButtonElement;
      mainBtn.type = 'button';
      mainBtn.dataset.testid = item.isActive
        ? 'wb-active-session-item'
        : 'wb-recent-session-item';
      mainBtn.dataset.sessionKey = item.compositeKey;

      const statusVisual = resolveTaskStatusVisual({
        state: item.state,
        hasPendingApproval: item.hasPendingApproval,
        hasPendingFileLock: item.hasPendingFileLock,
        hasPendingOutbound: item.hasPendingOutbound,
        isAutoSending: item.isAutoSending,
        needsAttention: item.needsAttention,
      });

      const tipParts = [item.title];
      if (statusVisual.showListDot) tipParts.push(statusVisual.tagLabel);
      if (item.projectName) tipParts.push(item.projectName);
      if (typeof item.round === 'number' && item.round > 0) tipParts.push(`R${item.round}`);
      if (item.platform && item.platform !== 'gemini') {
        tipParts.push(getPlatformDescriptor(item.platform).shortLabel);
      }
      if (item.isArchived) tipParts.push('已归档');
      mainBtn.setAttribute('aria-label', tipParts.join(' · '));

      if (statusVisual.showListDot) {
        const toneDotClass =
          statusVisual.tone === 'warn'
            ? 'dot-warn'
            : statusVisual.tone === 'error'
              ? 'dot-err'
              : statusVisual.tone === 'success'
                ? 'dot-ok'
                : statusVisual.tone === 'running'
                  ? 'dot-running'
                  : '';
        const stateDot = el(
          'span',
          `wb-dot ${toneDotClass} ${statusVisual.pulse ? 'pulse' : ''} wb-sidebar-state-dot`.trim(),
        );
        stateDot.dataset.testid = 'wb-sidebar-state-dot';
        stateDot.dataset.statusTone = statusVisual.tone;
        stateDot.title = statusVisual.tooltip;
        mainBtn.appendChild(stateDot);
      } else if (item.isUnread) {
        const unreadDot = el('span', 'wb-sidebar-unread-dot');
        unreadDot.title = '未读';
        mainBtn.appendChild(unreadDot);
      }

      const titleSpan = el('span', 'wb-sidebar-item-title', item.title);
      mainBtn.appendChild(titleSpan);

      mainBtn.addEventListener('click', () => {
        if (item.isUnread) {
          unreadOverrides = { ...unreadOverrides, [item.compositeKey]: false };
          persistUiState({ saveVisibility: false });
        }
        const closedOverlay = leftOverlayOpen;
        if (leftOverlayOpen) {
          leftOverlayOpen = false;
          closeSidebarMenu();
          hideSessionTip();
        }
        if (item.isActive) {
          if (selectedSubagentId !== null) {
            selectedSubagentId = null;
          }
          render();
          return;
        }
        if (!controller.switchConversation) {
          if (closedOverlay) render();
          return;
        }
        if (closedOverlay) render();
        const wasRunningHere = latestIsActiveRun;
        void controller
          .switchConversation({
            platform: item.platform,
            conversationKey: item.conversationKey,
            route: item.route,
            ...(typeof item.tabId === 'number' ? { sessionTabId: item.tabId } : {}),
          })
          .then((res) => {
            if (wasRunningHere && res && typeof res === 'object' && res.openedNewTab) {
              showToast('已在新页签打开会话，原任务仍在后台继续运行。');
            }
          })
          .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
      });

      const meta = el('span', 'wb-sidebar-item-meta');
      if (item.relativeTime) {
        meta.appendChild(el('span', 'wb-sidebar-item-time', item.relativeTime));
      } else if (item.isPinned) {
        const pinBadge = el('span', 'wb-sidebar-pin-mark');
        pinBadge.title = '已置顶';
        pinBadge.appendChild(createWorkbenchIcon('pin', 'wb-svg-icon'));
        meta.appendChild(pinBadge);
      } else if (opts.inPinnedSection) {
        const pinBadge = el('span', 'wb-sidebar-pin-mark');
        pinBadge.appendChild(createWorkbenchIcon('pin', 'wb-svg-icon'));
        meta.appendChild(pinBadge);
      }

      const actions = el('span', 'wb-sidebar-item-actions');
      const archiveBtn = el('button', 'wb-sidebar-row-icon-btn') as HTMLButtonElement;
      archiveBtn.type = 'button';
      archiveBtn.dataset.testid = 'wb-sidebar-item-archive';
      archiveBtn.title = item.isArchived ? '取消归档' : '归档会话';
      archiveBtn.setAttribute('aria-label', item.isArchived ? '取消归档' : '归档会话');
      archiveBtn.appendChild(createWorkbenchIcon('archive', 'wb-svg-icon'));
      archiveBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        closeSidebarMenu();
        toggleArchiveSession(item);
      });

      const moreBtn = el(
        'button',
        `wb-sidebar-row-icon-btn wb-sidebar-more-btn ${isMenuOpen ? 'active' : ''}`.trim(),
      ) as HTMLButtonElement;
      moreBtn.type = 'button';
      moreBtn.dataset.testid = 'wb-sidebar-item-more';
      moreBtn.dataset.sessionKey = item.compositeKey;
      moreBtn.title = '更多操作';
      moreBtn.setAttribute('aria-label', '更多操作');
      moreBtn.setAttribute('aria-haspopup', 'menu');
      moreBtn.setAttribute('aria-expanded', String(isMenuOpen));
      moreBtn.appendChild(createWorkbenchIcon('more-vertical', 'wb-svg-icon'));
      moreBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (
          openSidebarMenu?.kind === 'session' &&
          openSidebarMenu.compositeKey === item.compositeKey &&
          sidebarMenuPopoverEl
        ) {
          closeSidebarMenu();
        } else {
          closeModePopover();
          closeApprovalPopover();
          closeHandoffPopover();
          closeQueueMoreMenu();
          openSidebarMenu = { kind: 'session', compositeKey: item.compositeKey };
          renderSidebarMenuPopover(moreBtn);
        }
      });

      actions.append(archiveBtn, moreBtn);
      row.append(mainBtn, meta, actions);
      return row;
    };

    const appendActiveSubagentTree = (container: HTMLElement, item: SidebarSessionItem): void => {
      if (!item.isActive || subagents.length === 0) return;
      for (const sub of subagents) {
        const st = formatSubagentStatus(sub.status);
        const subBtn = el(
          'button',
          `wb-session-subitem ${selectedSubagentId === sub.subagentId && rightTab === 'fleet' ? 'active' : ''}`.trim(),
        );
        subBtn.type = 'button';
        const subLeft = el('div', 'wb-subagent-row-title-wrap');
        subLeft.append(
          el('span', st.dotClass),
          el('span', 'wb-session-subname', `@${sub.subagentId}`),
        );
        subBtn.append(subLeft, el('span', 'wb-muted', st.label));
        subBtn.addEventListener('click', () => {
          selectedSubagentId = sub.subagentId;
          setRightTabPersisted('fleet', { showInspector: true });
          render();
        });
        container.appendChild(subBtn);
      }
    };

    const sessList = el('div', 'wb-session-list');

    // Section A: Pinned conversations (matching Image 4 & Image 5)
    if (sidebarTree.pinnedItems.length > 0) {
      const pinnedHead = el('div', 'wb-sidebar-sec-head');
      pinnedHead.append(el('span', 'wb-sidebar-sec-title', '已置顶'), makeFilterIconBtn());
      sessList.appendChild(pinnedHead);

      const pinnedList = el('div', 'wb-sidebar-group-items');
      pinnedList.dataset.testid = 'wb-sidebar-pinned-section';
      for (const pItem of sidebarTree.pinnedItems) {
        pinnedList.appendChild(
          renderSidebarSessionRow(pItem, { indented: false, inPinnedSection: true }),
        );
        appendActiveSubagentTree(pinnedList, pItem);
      }
      sessList.appendChild(pinnedList);
    }

    // Section B: Projects / Connections / Flat list (matching Screenshots 1, 2, 4, 5)
    const projHead = el(
      'div',
      `wb-sidebar-sec-head ${sidebarTree.pinnedItems.length > 0 ? 'has-top-gap' : ''}`.trim(),
    );
    const secHeadingLabel =
      sidebarTree.organizeMode === 'connection'
        ? '通道'
        : sidebarTree.organizeMode === 'list'
          ? '全部会话'
          : '项目';
    projHead.appendChild(el('span', 'wb-sidebar-sec-title', secHeadingLabel));
    const projHeadActions = el('div', 'wb-sidebar-hdr-actions');
    if (sidebarTree.pinnedItems.length === 0) {
      projHeadActions.appendChild(makeFilterIconBtn());
    }
    const addWsBtn = el('button', 'wb-sidebar-hdr-btn') as HTMLButtonElement;
    addWsBtn.type = 'button';
    addWsBtn.dataset.testid = 'wb-btn-add-workspace';
    addWsBtn.title = '新建项目（支持添加多个本地文件夹）';
    addWsBtn.setAttribute('aria-label', '新建项目');
    addWsBtn.appendChild(createWorkbenchIcon('plus', 'wb-svg-icon'));
    addWsBtn.addEventListener('click', () => openCreateProjectDialog());
    projHeadActions.appendChild(addWsBtn);
    projHead.appendChild(projHeadActions);
    sessList.appendChild(projHead);

    let assignedPrimaryNewSessTestId = false;

    const renderProjectGroupBlock = (group: SidebarProjectGroup): HTMLElement => {
      const isConn = group.kind === 'connection';
      const isProjMenuOpen =
        !isConn &&
        openSidebarMenu?.kind === 'project' &&
        openSidebarMenu.projectKey === group.projectKey;
      const projWrap = el('div', 'wb-sidebar-project');
      projWrap.dataset.testid = isConn ? 'wb-sidebar-connection' : 'wb-sidebar-project';
      projWrap.dataset.projectKey = group.projectKey;

      const folderHead = el(
        'div',
        `wb-sidebar-project-head ${group.isSelectedWorkspace ? 'is-selected' : ''} ${group.isCollapsed ? 'is-collapsed' : ''} ${isProjMenuOpen ? 'menu-open' : ''}`.trim(),
      );

      if (!isConn) {
        folderHead.draggable = true;
        folderHead.addEventListener('dragstart', (e) => {
          draggedProjectKey = group.projectKey;
          draggedSessionKey = null;
          folderHead.classList.add('is-dragging');
          try {
            e.dataTransfer?.setData('text/plain', group.projectKey);
            if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
          } catch {
            // ignore in jsdom
          }
        });
        folderHead.addEventListener('dragover', (e) => {
          if (!draggedProjectKey || draggedProjectKey === group.projectKey) return;
          e.preventDefault();
          folderHead.classList.add('is-drag-over');
        });
        folderHead.addEventListener('dragleave', () => {
          folderHead.classList.remove('is-drag-over');
        });
        folderHead.addEventListener('drop', (e) => {
          folderHead.classList.remove('is-drag-over');
          if (!draggedProjectKey || draggedProjectKey === group.projectKey) return;
          e.preventDefault();
          const src = draggedProjectKey;
          draggedProjectKey = null;
          reorderProjectKeys(src, group.projectKey);
        });
        folderHead.addEventListener('dragend', () => {
          draggedProjectKey = null;
          folderHead.classList.remove('is-dragging', 'is-drag-over');
        });
      }

      const folderToggle = el('button', 'wb-sidebar-project-btn') as HTMLButtonElement;
      folderToggle.type = 'button';
      folderToggle.setAttribute('aria-expanded', String(!group.isCollapsed));
      if (group.isSelectedWorkspace) {
        folderToggle.setAttribute('aria-current', 'true');
      }
      folderToggle.title = group.displayHint ? `${group.name} (${group.displayHint})` : group.name;
      folderToggle.append(
        createWorkbenchIcon(
          isConn ? 'monitor' : 'folder',
          'wb-svg-icon wb-sidebar-folder-icon',
        ),
        el('span', 'wb-sidebar-project-name', group.name),
      );
      if (!isConn && group.folders.length > 1) {
        const countTag = el(
          'span',
          'wb-sidebar-proj-folder-count',
          String(group.folders.length),
        );
        countTag.dataset.testid = 'wb-sidebar-project-folder-count';
        countTag.title = `包含 ${group.folders.length} 个源文件夹：${group.displayHint ?? ''}`;
        folderToggle.appendChild(countTag);
      }
      if (group.isPinned) {
        const pPin = el('span', 'wb-sidebar-proj-pin');
        pPin.title = '已置顶项目';
        pPin.appendChild(createWorkbenchIcon('pin', 'wb-svg-icon'));
        folderToggle.appendChild(pPin);
      }
      folderToggle.addEventListener('click', () => {
        if (!isConn) {
          const liveCp = state?.checkpoint ?? null;
          const hasBoundConversation = Boolean(
            liveCp && liveCp.state !== 'IDLE' && liveCp.binding.workspaceId,
          );
          const switchingWs = Boolean(
            !hasBoundConversation &&
              group.isAuthorized &&
              group.workspaceId &&
              !group.isSelectedWorkspace,
          );
          if (switchingWs && group.workspaceId) {
            collapsedProjects.delete(group.projectKey);
            persistUiState({ saveVisibility: false });
            if (group.projectId && !group.projectId.startsWith('ws:') && controller.selectProject) {
              void controller.selectProject(group.projectId);
            } else {
              void controller.selectWorkspace(group.workspaceId);
            }
            render();
            return;
          }
        }
        if (collapsedProjects.has(group.projectKey)) {
          collapsedProjects.delete(group.projectKey);
        } else {
          collapsedProjects.add(group.projectKey);
        }
        persistUiState({ saveVisibility: false });
        render();
      });

      const folderActions = el('span', 'wb-sidebar-project-actions');
      if (!isConn) {
        const projMoreBtn = el(
          'button',
          `wb-sidebar-row-icon-btn ${isProjMenuOpen ? 'active' : ''}`.trim(),
        ) as HTMLButtonElement;
        projMoreBtn.type = 'button';
        projMoreBtn.dataset.testid = 'wb-sidebar-project-more';
        projMoreBtn.dataset.projectKey = group.projectKey;
        projMoreBtn.title = '项目操作';
        projMoreBtn.setAttribute('aria-label', `${group.name} 项目操作`);
        projMoreBtn.setAttribute('aria-haspopup', 'menu');
        projMoreBtn.setAttribute('aria-expanded', String(isProjMenuOpen));
        projMoreBtn.appendChild(createWorkbenchIcon('more-horizontal', 'wb-svg-icon'));
        projMoreBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (
            openSidebarMenu?.kind === 'project' &&
            openSidebarMenu.projectKey === group.projectKey &&
            sidebarMenuPopoverEl
          ) {
            closeSidebarMenu();
          } else {
            closeModePopover();
            closeApprovalPopover();
            closeHandoffPopover();
            closeQueueMoreMenu();
            openSidebarMenu = { kind: 'project', projectKey: group.projectKey };
            renderSidebarMenuPopover(projMoreBtn);
          }
        });
        folderActions.appendChild(projMoreBtn);

        if (controller.resetSession) {
          const newBtn = el('button', 'wb-sidebar-row-icon-btn') as HTMLButtonElement;
          newBtn.type = 'button';
          if (!assignedPrimaryNewSessTestId && group.isSelectedWorkspace) {
            newBtn.dataset.testid = 'wb-btn-new-session';
            assignedPrimaryNewSessTestId = true;
          } else {
            newBtn.dataset.testid = 'wb-sidebar-project-new';
          }
          newBtn.title = isActiveRun
            ? `在「${group.name}」新开并行会话（不中断当前任务）`
            : `在「${group.name}」新建会话`;
          newBtn.setAttribute('aria-label', `在 ${group.name} 新建会话`);
          newBtn.appendChild(createWorkbenchIcon('square-pen', 'wb-svg-icon'));
          newBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            void createNewSessionForProject(group).catch((err) =>
              showToast(err instanceof Error ? err.message : String(err)),
            );
          });
          folderActions.appendChild(newBtn);
        }
      }

      folderHead.append(folderToggle, folderActions);
      projWrap.appendChild(folderHead);

      if (!group.isCollapsed && group.visibleItems.length > 0) {
        const itemsWrap = el('div', 'wb-sidebar-group-items');
        const scopeKeys = group.items.map((it) => it.compositeKey);
        for (const sItem of group.visibleItems) {
          itemsWrap.appendChild(renderSidebarSessionRow(sItem, { indented: true, scopeKeys }));
          appendActiveSubagentTree(itemsWrap, sItem);
        }
        if (group.hiddenCount > 0) {
          const moreLink = el(
            'button',
            'wb-sidebar-show-more',
            `显示更多 ${group.hiddenCount} 项`,
          ) as HTMLButtonElement;
          moreLink.type = 'button';
          moreLink.dataset.testid = 'wb-sidebar-show-more';
          moreLink.addEventListener('click', () => {
            expandedMoreProjects.add(group.projectKey);
            persistUiState({ saveVisibility: false });
            render();
          });
          itemsWrap.appendChild(moreLink);
        } else if (
          expandedMoreProjects.has(group.projectKey) &&
          group.items.length > DEFAULT_VISIBLE_SESSIONS_PER_PROJECT
        ) {
          const lessLink = el('button', 'wb-sidebar-show-more', '收起') as HTMLButtonElement;
          lessLink.type = 'button';
          lessLink.addEventListener('click', () => {
            expandedMoreProjects.delete(group.projectKey);
            persistUiState({ saveVisibility: false });
            render();
          });
          itemsWrap.appendChild(lessLink);
        }
        projWrap.appendChild(itemsWrap);
      }

      return projWrap;
    };

    if (sidebarTree.organizeMode === 'list') {
      const flatWrap = el('div', 'wb-sidebar-group-items');
      flatWrap.dataset.testid = 'wb-sidebar-flat-list';
      if (sidebarTree.flatItems.length === 0) {
        const emptyBox = el('div', 'wb-sidebar-empty');
        emptyBox.appendChild(el('span', 'wb-muted', '暂无本地会话记录'));
        sessList.appendChild(emptyBox);
      } else {
        const scopeKeys = sidebarTree.flatItems.map((it) => it.compositeKey);
        for (const sItem of sidebarTree.flatItems) {
          flatWrap.appendChild(renderSidebarSessionRow(sItem, { indented: false, scopeKeys }));
          appendActiveSubagentTree(flatWrap, sItem);
        }
        sessList.appendChild(flatWrap);
      }
    } else if (sidebarTree.organizeMode === 'connection') {
      if (sidebarTree.connections.length === 0) {
        const emptyBox = el('div', 'wb-sidebar-empty');
        emptyBox.appendChild(el('span', 'wb-muted', '暂无通道会话'));
        sessList.appendChild(emptyBox);
      } else {
        for (const cGroup of sidebarTree.connections) {
          sessList.appendChild(renderProjectGroupBlock(cGroup));
        }
      }
    } else if (sidebarTree.projects.length === 0) {
      const emptyBox = el('div', 'wb-sidebar-empty');
      const authBtn = el('button', 'wb-sidebar-empty-btn') as HTMLButtonElement;
      authBtn.type = 'button';
      authBtn.append(
        createWorkbenchIcon('folder-plus', 'wb-svg-icon'),
        el('span', undefined, '新建项目 / 授权目录…'),
      );
      authBtn.addEventListener('click', () => openCreateProjectDialog());
      emptyBox.appendChild(authBtn);
      sessList.appendChild(emptyBox);
    } else if (sidebarTree.sections.length > 0) {
      const unsectioned = sidebarTree.projects.filter((g) => !g.section);
      for (const group of unsectioned) {
        sessList.appendChild(renderProjectGroupBlock(group));
      }
      for (const secName of sidebarTree.sections) {
        const secLabel = el('div', 'wb-sidebar-custom-section-head', secName);
        secLabel.dataset.testid = 'wb-sidebar-custom-section';
        sessList.appendChild(secLabel);
        for (const group of sidebarTree.projects.filter((g) => g.section === secName)) {
          sessList.appendChild(renderProjectGroupBlock(group));
        }
      }
    } else {
      for (const group of sidebarTree.projects) {
        sessList.appendChild(renderProjectGroupBlock(group));
      }
    }

    if (sidebarTree.totalSessionCount === 0 && sidebarTree.projects.length > 0) {
      const hint = el('div', 'wb-sidebar-empty-hint', '发起任务或点击项目右侧 + 开始新会话');
      sessList.appendChild(hint);
    }

    if (showArchivedSessions) {
      const archNote = el('div', 'wb-sidebar-filter-banner');
      archNote.appendChild(el('span', undefined, `正在显示已归档 (${sidebarTree.archivedCount})`));
      const hideArchBtn = el('button', 'wb-sidebar-filter-reset', '隐藏') as HTMLButtonElement;
      hideArchBtn.type = 'button';
      hideArchBtn.addEventListener('click', () => {
        showArchivedSessions = false;
        persistUiState({ saveVisibility: false });
        render();
      });
      archNote.appendChild(hideArchBtn);
      sessList.appendChild(archNote);
    }

    const leftFooter = el('div', 'wb-left-footer');
    const hostLine = el('div', 'wb-row wb-host-line');
    const isHostConnected = Boolean(state?.hostConnected);
    const hostStatus = el(
      'span',
      `wb-host-status ${isHostConnected ? 'is-connected' : 'is-disconnected'}`,
    );
    hostStatus.dataset.testid = 'wb-host-status';
    hostStatus.dataset.status = isHostConnected ? 'connected' : 'disconnected';
    if (!isHostConnected && state?.hostError) {
      hostStatus.title = state.hostError;
    } else {
      hostStatus.title = isHostConnected
        ? '本地 Rust Host 连接正常'
        : '本地助手未连接，请在右侧「配置项」中打开「完整设置」完成绑定';
    }
    const hostDot = el('span', 'wb-host-status-dot');
    hostDot.setAttribute('aria-hidden', 'true');
    hostStatus.append(
      hostDot,
      el('span', 'wb-host-status-label', isHostConnected ? 'Rust Host 已连接' : 'Host 未连接'),
    );
    hostLine.append(
      hostStatus,
      el('span', 'wb-muted wb-host-version', state?.hostInfo ? `v${state.hostInfo.hostVersion}` : ''),
    );
    if (state?.account?.accountKey) {
      const acctLine = el('div', 'wb-account-db-line');
      acctLine.dataset.testid = 'wb-account-db-badge';
      acctLine.title = `当前账号独立历史库：accounts/${state.account.accountKey}/（自动持久备份到本地 Host）`;
      const acctName = state.account.email ?? state.account.label;
      acctLine.append(
        el('span', 'wb-account-db-dot', ''),
        el('span', 'wb-account-db-text', acctName),
      );
      leftFooter.append(acctLine, hostLine);
    } else {
      leftFooter.append(hostLine);
    }
    leftPane.replaceChildren(brandBar, sessList, leftFooter);
    rebuiltSessList = sessList;
    lastLeftPaneSignature = leftPaneSignature;
    }

    // ================= CENTER MAIN CHAT =================
    const outFilter = state?.outputFilter ?? state?.hostInfo?.outputFilter ?? null;
    const activeMcpToolCount = state?.mcpHub?.tools.length ?? 0;
    const mcpServerCount = state?.mcpHub?.servers.length ?? 0;
    const currentViewTabId = state?.activeTabGemini?.tabId ?? cp?.binding.tabId ?? null;
    const otherLiveTasks = (state?.activeTasks ?? []).filter(
      (t) =>
        !(cp && t.sessionId === cp.sessionId) &&
        !(currentViewTabId !== null && t.tabId === currentViewTabId),
    );
    const inPageMode = state?.inPageWorkbenchMode ?? 'full';
    const topbarSignature = JSON.stringify({
      leftEffectivelyOpen,
      showRight,
      isEmbedded,
      inPageMode,
      hostConnected: Boolean(state?.hostConnected),
      feedback: feedback
        ? [feedback.actor, feedback.actorLabel, feedback.isAnimating]
        : null,
      cpTone: !state?.hostConnected ? 'error' : resolveCheckpointStatusVisual(cp).tone,
      outFilter: outFilter
        ? [
            outFilter.enableBuiltinCompactor,
            outFilter.enableRtk,
            outFilter.rtk.available,
            cp?.lastCompactionSavedPercent ?? 0,
          ]
        : null,
      mcp: [activeMcpToolCount, mcpServerCount, Boolean(state?.mcpHub?.projectMcpPath)],
      subagents: subagents.map((s) => s.status),
      bgJobs: bgJobs.map((j) => j.status),
      otherLiveTasks: otherLiveTasks.map((t) => [
        t.sessionId,
        t.tabId,
        t.state,
        t.round,
        t.title,
        t.projectName,
        t.platform,
        t.conversationKey,
        t.hasPendingApproval,
        t.hasPendingFileLock,
        t.hasPendingOutbound,
        t.isAutoSending,
        t.needsAttention,
      ]),
      canSwitchConv: Boolean(controller.switchConversation),
      currentPlatform,
      isActiveRun,
      isBoundConversationMismatch,
      boundConvKey,
      activeTab: state?.activeTabGemini
        ? [
            state.activeTabGemini.platform ?? 'gemini',
            state.activeTabGemini.conversationKey,
            state.activeTabGemini.generating,
            Boolean(state.activeTabGemini.isExternalConversation),
          ]
        : null,
    });
    const shouldRebuildTopbar = layoutFreshlyMounted || topbarSignature !== lastTopbarSignature;
    if (shouldRebuildTopbar) {
    const topLeft = el('div', 'wb-topbar-left');

    if (!leftEffectivelyOpen) {
      topLeft.appendChild(createToggleLeftBtn());
    }

    if (feedback) {
      const cpTone: TaskStatusTone = !state?.hostConnected
        ? 'error'
        : resolveCheckpointStatusVisual(cp).tone;
      const pillCls =
        feedback.actor === 'busy_ai' || feedback.actor === 'busy_local'
          ? 'busy'
          : feedback.actor === 'need_user'
            ? cpTone === 'error'
              ? 'need_user is-error'
              : 'need_user'
            : feedback.actor === 'done'
              ? 'done'
              : '';
      const dotToneCls =
        cpTone === 'running'
          ? 'dot-running'
          : cpTone === 'warn'
            ? 'dot-warn'
            : cpTone === 'error'
              ? 'dot-err'
              : cpTone === 'success'
                ? 'dot-ok'
                : '';
      const statusPill = toolItem('span', `wb-pill ${pillCls}`.trim(), {
        icon: feedback.isAnimating ? '◉' : '○',
        label: feedback.actorLabel,
        tip: `当前状态：${feedback.actorLabel}`,
        testid: 'wb-turn-pill',
        tier: 2,
      });
      statusPill.dataset.statusTone = cpTone;
      statusPill.prepend(
        el('span', `wb-dot ${dotToneCls} ${feedback.isAnimating ? 'pulse' : ''}`.trim()),
      );
      topLeft.appendChild(statusPill);
    }

    // V5 Phase 1: Output Filter / RTK status pill
    if (outFilter) {
      const rtkActive = outFilter.rtk.available && outFilter.enableRtk;
      const compActive = rtkActive || outFilter.enableBuiltinCompactor;
      const savedSuffix =
        cp?.lastCompactionSavedPercent && cp.lastCompactionSavedPercent > 0
          ? ` · 省流 ${cp.lastCompactionSavedPercent}%`
          : '';
      const filterText = rtkActive
        ? `RTK 降噪${savedSuffix}`
        : outFilter.enableBuiltinCompactor
          ? `语义降噪${savedSuffix}`
          : '输出降噪已关';
      const filterPill = toolItem('button', 'wb-pill clickable', {
        icon: createWorkbenchIcon(
          compActive ? 'bp-filter' : 'bp-filter-remove',
          'wb-svg-icon wb-bp-icon',
        ),
        label: filterText,
        tip: `输出降噪：${filterText}（点击打开降噪与 RTK 设置）`,
        testid: 'wb-topbar-output-filter-pill',
        tier: 3,
      });
      filterPill.prepend(el('span', compActive ? 'wb-dot dot-ok' : 'wb-dot'));
      filterPill.addEventListener('click', () => {
        setRightTabPersisted('progress', { showInspector: true });
        render();
      });
      topLeft.appendChild(filterPill);
    }

    if (mcpServerCount > 0 || state?.mcpHub?.projectMcpPath) {
      const mcpLabel = `本地 MCP · ${activeMcpToolCount} 工具`;
      const mcpPill = toolItem('button', 'wb-pill clickable', {
        icon: '⧉',
        label: mcpLabel,
        tip: `${mcpLabel}（点击打开 MCP 面板）`,
        testid: 'wb-topbar-mcp-pill',
        tier: 3,
      });
      mcpPill.prepend(el('span', activeMcpToolCount > 0 ? 'wb-dot dot-ok' : 'wb-dot'));
      mcpPill.addEventListener('click', () => {
        setRightTabPersisted('mcp', { showInspector: true });
        render();
      });
      topLeft.appendChild(mcpPill);
    }

    if (subagents.length > 0 || bgJobs.length > 0) {
      const workingCount = subagents.filter(
        (s) => s.status === 'running' || s.status === 'queued' || s.status === 'waiting_approval',
      ).length;
      const doneCount = subagents.filter((s) => s.status === 'completed').length;
      const runningBg = bgJobs.filter((j) => j.status === 'running').length;
      const fleetLabel = `子代理 ${workingCount > 0 ? `${workingCount} 运行中 · ` : ''}${doneCount}/${subagents.length} 完成${
        runningBg > 0 ? ` · ${runningBg} 后台作业` : ''
      }`;
      const fleetPill = toolItem('button', 'wb-pill clickable', {
        icon: '⇶',
        label: fleetLabel,
        tip: `${fleetLabel}（点击打开「任务」面板）`,
        testid: 'wb-topbar-fleet-pill',
        tier: 3,
      });
      fleetPill.prepend(
        el('span', workingCount > 0 || runningBg > 0 ? 'wb-dot dot-running pulse' : 'wb-dot dot-ok'),
      );
      fleetPill.addEventListener('click', () => {
        selectedSubagentId = null;
        setRightTabPersisted('fleet', { showInspector: true });
        render();
      });
      topLeft.appendChild(fleetPill);
    }

    if (otherLiveTasks.length > 0 && controller.switchConversation) {
      const topOther = otherLiveTasks[0]!;
      const otherWithVisual = otherLiveTasks.map((t) => ({
        task: t,
        visual: resolveTaskStatusVisual({
          state: t.state,
          hasPendingApproval: t.hasPendingApproval,
          hasPendingFileLock: t.hasPendingFileLock,
          hasPendingOutbound: t.hasPendingOutbound,
          isAutoSending: t.isAutoSending,
          needsAttention:
            t.needsAttention ??
            (t.state === 'FAILED' ||
              (t.state === 'PAUSED' &&
                !t.hasPendingApproval &&
                !t.hasPendingFileLock &&
                !t.hasPendingOutbound)),
        }),
      }));
      const otherApprovals = otherWithVisual.filter(
        ({ task }) => Boolean(task.hasPendingApproval) || task.state === 'APPROVAL',
      ).length;
      const otherFileLocks = otherWithVisual.filter(
        ({ task }) =>
          !task.hasPendingApproval && task.state !== 'APPROVAL' && Boolean(task.hasPendingFileLock),
      ).length;
      const otherManualSends = otherWithVisual.filter(
        ({ task, visual }) =>
          visual.tone === 'warn' &&
          !task.hasPendingApproval &&
          task.state !== 'APPROVAL' &&
          !task.hasPendingFileLock,
      ).length;
      const otherRunning = otherWithVisual.filter(({ visual }) => visual.tone === 'running').length;
      const otherErrors = otherWithVisual.filter(({ visual }) => visual.tone === 'error').length;
      const parallelLabel =
        otherApprovals > 0
          ? `另 ${otherApprovals} 任务待审批`
          : otherFileLocks > 0
            ? `另 ${otherFileLocks} 任务文件锁定`
            : otherManualSends > 0
              ? `另 ${otherManualSends} 任务待发送`
              : otherRunning > 0
                ? isActiveRun
                  ? `并行 ${1 + otherRunning} 任务`
                  : `后台 ${otherRunning} 任务`
                : otherErrors > 0
                  ? `另 ${otherErrors} 任务需介入`
                  : `后台 ${otherLiveTasks.length} 任务`;
      const parallelTone: TaskStatusTone =
        otherApprovals > 0 || otherFileLocks > 0 || otherManualSends > 0
          ? 'warn'
          : otherRunning > 0
            ? 'running'
            : otherErrors > 0
              ? 'error'
              : 'idle';
      const parallelCls =
        parallelTone === 'warn'
          ? 'wb-pill clickable need_user'
          : parallelTone === 'error'
            ? 'wb-pill clickable need_user is-error'
            : 'wb-pill clickable busy';
      const parallelDotCls =
        parallelTone === 'warn'
          ? 'wb-dot dot-warn pulse'
          : parallelTone === 'error'
            ? 'wb-dot dot-err'
            : 'wb-dot dot-running pulse';
      const targetName = topOther.title || topOther.projectName || `页签 ${topOther.tabId}`;
      const parallelPill = toolItem('button', parallelCls, {
        icon: '⇄',
        label: parallelLabel,
        tip: `${parallelLabel}（点击切换至：${targetName} · R${topOther.round}）`,
        testid: 'wb-topbar-parallel-pill',
        tier: 2,
      });
      parallelPill.dataset.statusTone = parallelTone;
      parallelPill.prepend(el('span', parallelDotCls));
      parallelPill.addEventListener('click', () => {
        void controller
          .switchConversation!({
            platform: topOther.platform,
            conversationKey: topOther.conversationKey,
            route: topOther.route,
            sessionTabId: topOther.tabId,
          })
          .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
      });
      topLeft.appendChild(parallelPill);
    }

    const topRight = el('div', 'wb-topbar-right');

    // Segmented Channel Switcher built dynamically from compiled platforms in active build flavor
    const compiledPlatforms = listPlatformDescriptors();
    const platformSeg = el('div', 'wb-mode-seg');
    platformSeg.dataset.testid = 'wb-platform-switcher';
    for (const p of compiledPlatforms) {
      const pb = toolItem('button', `wb-mode-btn ${currentPlatform === p.id ? 'active' : ''}`.trim(), {
        icon: p.switcherIcon,
        label: p.shortLabel,
        tip: `切换默认模型入口至 ${p.displayName}`,
        testid: `wb-platform-btn-${p.id}`,
        tier: 1,
      });
      pb.dataset.platformId = p.id;
      pb.addEventListener('click', () => {
        if (currentPlatform === p.id) return;
        if (isActiveRun) {
          showToast('任务正在执行中，如需热备迁移请先暂停或使用交接面板切换。');
          return;
        }
        void controller
          .updatePreferences({ preferredPlatform: p.id })
          .then(() => showToast(`已切换默认模型入口至 ${p.displayName}。`))
          .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
      });
      platformSeg.appendChild(pb);
    }

    let geminiLabel: string;
    let geminiLabelNode: string | Node;
    let geminiTip: string;
    let geminiCls = 'wb-pill clickable wb-channel-pill';
    const hasMatchingChannelTab =
      state?.activeTabGemini &&
      (state.activeTabGemini.platform ?? 'gemini') === currentPlatform;
    const buildChannelLabelNode = (prefix: string, suffix: string): DocumentFragment => {
      const frag = document.createDocumentFragment();
      if (prefix) frag.appendChild(document.createTextNode(prefix));
      frag.appendChild(el('strong', 'wb-channel-name', currentPlatformShort));
      if (suffix) frag.appendChild(document.createTextNode(suffix));
      return frag;
    };
    if (isEmbedded && state?.activeTabGemini) {
      const convShort = formatConvShort(state.activeTabGemini.conversationKey);
      if (isBoundConversationMismatch && boundConvKey) {
        const boundShort = formatConvShort(boundConvKey);
        geminiCls = 'wb-pill clickable wb-channel-pill need_user';
        geminiLabel = `非绑定会话 · 当前 ${convShort} (原 ${boundShort})`;
        geminiLabelNode = geminiLabel;
        geminiTip = `当前页面 (${state.activeTabGemini.conversationKey}) 与主任务绑定会话 (${boundConvKey}) 不一致，点击切换分屏或使用下方「切回原会话并继续」`;
      } else if (state.activeTabGemini.isExternalConversation) {
        geminiCls = 'wb-pill clickable wb-channel-pill';
        geminiLabel = `外部会话 · ${currentPlatformShort} (${convShort}) · 未同步`;
        geminiLabelNode = buildChannelLabelNode('外部会话 · ', ` (${convShort}) · 未同步`);
        geminiTip = `当前网页会话 (${state.activeTabGemini.conversationKey}) 非工作台新建，不进行同步；发送任务将自动新开工作台会话标签页，点击切换分屏查看原网页`;
      } else {
        const statusText = state.activeTabGemini.generating ? '输出中' : '就绪';
        geminiLabel = `当前页已绑定 · ${currentPlatformShort} (${convShort}) · ${statusText}`;
        geminiLabelNode = buildChannelLabelNode('当前页已绑定 · ', ` (${convShort}) · ${statusText}`);
        geminiTip = `已绑定当前标签页 (${state.activeTabGemini.conversationKey})，点击切换分屏查看原网页`;
      }
    } else {
      const suffix = hasMatchingChannelTab
        ? ` 通道 · ${state!.activeTabGemini!.generating ? '流式输出中' : '已就绪'} ↗`
        : ' 通道 · 点击打开 ↗';
      geminiLabel = `${currentPlatformShort}${suffix}`;
      geminiLabelNode = buildChannelLabelNode('', suffix);
      geminiTip = `${geminiLabel}（点击打开或聚焦模型页面）`;
    }
    const geminiPill = toolItem('button', geminiCls, {
      icon: '◉',
      label: geminiLabelNode,
      tip: geminiTip,
      testid: 'wb-gemini-channel-pill',
      tier: 2,
    });
    geminiPill.addEventListener('click', () =>
      void controller.focusGeminiTab(undefined, currentPlatform),
    );

    if (isEmbedded) {
      const splitBtn = toolItem('button', 'wb-btn wb-btn-ghost', {
        icon: createWorkbenchIcon(
          inPageMode === 'split' ? 'bp-fullscreen' : 'bp-split-columns',
          'wb-svg-icon wb-bp-icon',
        ),
        label: inPageMode === 'split' ? '全页' : '分屏',
        tip: inPageMode === 'split' ? '展开为全页主工作台' : '右侧分屏停靠，同时查看原网页',
        testid: 'wb-btn-toggle-split',
        tier: 1,
        iconOnly: true,
      });
      splitBtn.addEventListener('click', () => {
        const nextMode: 'full' | 'split' = inPageMode === 'split' ? 'full' : 'split';
        // Save current layout's visibility before switching buckets
        persistUiState({ saveVisibility: true });
        if (nextMode === 'split') {
          const hasSavedSplit =
            typeof persistedUi.splitShowLeft === 'boolean' ||
            typeof persistedUi.splitShowRight === 'boolean';
          showLeft = hasSavedSplit ? (persistedUi.splitShowLeft ?? false) : false;
          showRight = hasSavedSplit ? (persistedUi.splitShowRight ?? false) : false;
        } else {
          showLeft = persistedUi.showLeft ?? true;
          showRight = persistedUi.showRight ?? true;
        }
        persistedUi = { ...persistedUi, lastInPageMode: nextMode };
        saveWorkbenchUiState(persistedUi);
        render();
        void controller.setInPageWorkbenchMode?.(nextMode);
      });

      const collapseBtn = toolItem('button', 'wb-btn wb-btn-ghost', {
        icon: createWorkbenchIcon('bp-drawer-right-filled', 'wb-svg-icon wb-bp-icon'),
        label: '收起',
        tip: '收起页内工作台，返回原网页（Alt+Shift+G 可随时呼出）',
        testid: 'wb-btn-collapse-inpage',
        tier: 1,
        iconOnly: true,
      });
      collapseBtn.addEventListener('click', () => {
        void controller.setInPageWorkbenchMode?.('hidden');
      });

      if (showRight) {
        topRight.append(geminiPill, splitBtn, collapseBtn);
      } else {
        topRight.append(geminiPill, createToggleRightBtn(true), splitBtn, collapseBtn);
      }
    } else {
      if (showRight) {
        topRight.append(platformSeg, geminiPill);
      } else {
        topRight.append(platformSeg, geminiPill, createToggleRightBtn(false));
      }
    }
    topbar.replaceChildren(topLeft, topRight);
    lastTopbarSignature = topbarSignature;
    }

    // Chat Stream Container with Persistent Scroll Container & Keyed Incremental Reconciliation
    const streamDescriptors: KeyedChildDescriptor[] = [];
    const seenStreamKeys = new Map<string, number>();
    const uniqueKey = (base: string, seen: Map<string, number> = seenStreamKeys): string => {
      const count = seen.get(base) ?? 0;
      seen.set(base, count + 1);
      return count === 0 ? base : `${base}#${count}`;
    };
    const subagentsById = new Map<string, SubagentSummaryRecord>(
      subagents.map((s) => [s.subagentId, s]),
    );
    const messages = cp?.messages ?? [];
    const nextOptimisticRound = Math.max(1, (cp?.round ?? 0) + 1);
    const optimisticStreamMessages: ChatMessage[] = optimisticSends
      .filter((item) => item.kind !== 'followup' && !item.opensNewTab)
      .map((item) => buildOptimisticChatMessage(item, nextOptimisticRound));
    const effectiveMessages =
      optimisticStreamMessages.length > 0
        ? [...messages, ...optimisticStreamMessages]
        : messages;
    const optimisticPrimaryEntry =
      optimisticSends.find((item) => item.kind === 'message') ?? null;
    if (
      effectiveMessages.length === 0 &&
      !optimisticPrimaryEntry &&
      !cp?.streamingText &&
      !cp?.streamingThought &&
      !cp?.streamingInFence
    ) {
      streamInner.dataset.promptTurnTotal = '0';
      streamDescriptors.push({
        key: '__empty_hero__',
        sig: 'empty-hero-v1',
        build: () => {
          const hero = el('div', 'wb-empty-hero');
          const heroDesc = getPlatformDescriptor(currentPlatform);
          const allPlatforms = listPlatformDescriptors();
          const heroSubtitle =
            allPlatforms.length > 1
              ? `支持 ${allPlatforms.map((d) => d.displayName).join(' ⇄ ')} ${allPlatforms.length === 2 ? '双' : '多'}平台热备接力、终端长日志语义降噪与 RTK 压缩、以及协议漂移自动自愈；在这里专注干净对话、统一审批与 Worktree 变更合入。`
              : `当前已接入 ${heroDesc.displayName}，支持本地代码检索编辑、终端长日志语义降噪与 RTK 压缩、以及协议漂移自动自愈；在这里专注干净对话、统一审批与 Worktree 变更合入。`;
          hero.append(
            el('h2', undefined, '以工作台为主界面的多代理并行编程闭环'),
            el('p', undefined, heroSubtitle),
          );
          const quickGrid = el('div', 'wb-quick-prompts');
          for (const sample of [
            '并行检索鉴权、路由与数据库模块的核心调用链并输出架构小结',
            '后台启动全量测试，同时定位并修复最近改动引发的边界异常',
            '审查最近修改的代码，检查潜在并发竞争或资源泄漏隐患',
            '在独立 Worktree 中为工具函数补充单元测试并验证通过',
          ]) {
            const chip = el('button', 'wb-prompt-chip', sample);
            chip.type = 'button';
            chip.addEventListener('click', () => {
              draftText = sample;
              render();
            });
            quickGrid.appendChild(chip);
          }
          hero.appendChild(quickGrid);
          return hero;
        },
      });
    } else {
      const msgPlatformShort = getPlatformDescriptor(cp?.platform ?? currentPlatform).shortLabel;

      const getUserMsgExpansionBits = (msg: ChatMessage): string => {
        if (expandedUserMsgs.size === 0) return '';
        const bits: string[] = [];
        for (let pIdx = 0; pIdx < msg.parts.length; pIdx += 1) {
          if (msg.parts[pIdx]!.kind === 'text') {
            const k = `${msg.id}-u-${pIdx}`;
            if (expandedUserMsgs.has(k)) bits.push(String(pIdx));
          }
        }
        return bits.join(',');
      };

      const getActiveMsgExpansionBits = (msg: ChatMessage): string => {
        if (msg.role === 'user') return getUserMsgExpansionBits(msg);
        const bits: string[] = [];
        for (let pIdx = 0; pIdx < msg.parts.length; pIdx += 1) {
          const part = msg.parts[pIdx]!;
          if (part.kind === 'text' && expandedDriftReplies.has(`${msg.id}-drift-${pIdx}`)) {
            bits.push(`d${pIdx}`);
          } else if (part.kind === 'tool_chain' && expandedChains.has(`${msg.id}-chain-${pIdx}`)) {
            bits.push(`c${pIdx}`);
          } else if (
            part.kind === 'subagent_group' &&
            collapsedSubagentGroups.has(`${msg.id}-sg-${pIdx}`)
          ) {
            bits.push(`sg${pIdx}`);
          }
        }
        return bits.join(',');
      };

      const getSetKeysMatchingIds = (set: ReadonlySet<string>, ids: readonly string[]): string => {
        if (set.size === 0 || ids.length === 0) return '';
        const matched: string[] = [];
        for (const key of set) {
          for (let i = 0; i < ids.length; i += 1) {
            if (key.includes(ids[i]!)) {
              matched.push(key);
              break;
            }
          }
        }
        return matched.length > 1 ? matched.sort().join('\u001f') : (matched[0] ?? '');
      };

      const renderUserMessageBlock = (
        msg: ChatMessage,
        extraClass?: string,
        isTurnPrompt = false,
      ): HTMLElement => {
        const isOptimisticMsg = isOptimisticChatMessageId(msg.id);
        const wrap = el(
          'div',
          `wb-msg wb-msg-user ${isOptimisticMsg ? 'is-optimistic' : ''} ${extraClass ?? ''}`.trim(),
        );
        wrap.dataset.msgId = msg.id;
        wrap.dataset.msgRound = String(msg.round);
        if (isOptimisticMsg) {
          wrap.dataset.optimisticSend = '1';
        }
        if (isTurnPrompt) {
          wrap.dataset.turnPrompt = '1';
        }
        if (msg.domMessageKey) {
          wrap.dataset.domMessageKey = msg.domMessageKey;
        }
        const plainParts: string[] = [];

        for (let pIdx = 0; pIdx < msg.parts.length; pIdx += 1) {
          const part = msg.parts[pIdx]!;
          if (part.kind === 'steering') {
            wrap.appendChild(el('div', 'wb-steer-bubble', `↳ 纠偏：${part.text}`));
          } else if (part.kind === 'text') {
            plainParts.push(part.text);
            const collapsible = isLongUserPrompt(part.text);
            const userMsgKey = `${msg.id}-u-${pIdx}`;
            const isExpanded = !collapsible || expandedUserMsgs.has(userMsgKey);

            const bubble = el(
              'div',
              `wb-user-bubble ${collapsible ? 'is-collapsible' : ''} ${isExpanded ? 'is-expanded' : 'is-collapsed'}`.trim(),
            );
            bubble.dataset.rawUserText = part.text;
            const content = el(
              'div',
              `wb-user-bubble-content md-body ${!isExpanded ? 'is-clamped' : ''}`.trim(),
            );
            renderSafeMarkdown(content, part.text);
            bubble.appendChild(content);

            if (collapsible) {
              const toggleBtn = el('button', 'wb-user-bubble-toggle') as HTMLButtonElement;
              toggleBtn.type = 'button';
              toggleBtn.dataset.testid = 'wb-user-msg-toggle';
              toggleBtn.setAttribute('aria-expanded', String(isExpanded));
              toggleBtn.append(
                el('span', undefined, isExpanded ? '收起' : '展开更多'),
                createWorkbenchIcon(
                  'chevron-down',
                  `wb-svg-icon wb-user-toggle-chevron ${isExpanded ? 'rotated' : ''}`.trim(),
                ),
              );
              toggleBtn.addEventListener('click', () => {
                if (expandedUserMsgs.has(userMsgKey)) expandedUserMsgs.delete(userMsgKey);
                else expandedUserMsgs.add(userMsgKey);
                render();
              });
              bubble.appendChild(toggleBtn);

              if (!isExpanded) {
                scheduleUserBubbleOverflowCheck(content, toggleBtn, bubble);
              }
            }
            wrap.appendChild(bubble);
          }
        }

        const fullUserText = plainParts.join('\n\n').trim();
        if (fullUserText) {
          wrap.dataset.rawUserText = fullUserText;
          if (isOptimisticMsg) {
            const pendingMeta = el('div', 'wb-msg-optimistic-status', '发送中…');
            pendingMeta.dataset.testid = 'wb-optimistic-send-meta';
            wrap.appendChild(pendingMeta);
          } else {
            const actions = el('div', 'wb-msg-actions user');
            const timeText = formatShortTime(msg.timestampMs);
            if (timeText) {
              actions.appendChild(el('span', 'wb-msg-meta-time', timeText));
            }
            actions.appendChild(createCopyActionButton(() => fullUserText, '复制'));
            wrap.appendChild(actions);
          }
        }
        return wrap;
      };

      const renderArtifactFooter = (
        artifacts: readonly TurnArtifactLink[],
        testStatus?: 'not_run' | 'pending_retest' | 'passed' | 'failed' | 'unknown',
      ): HTMLElement | null => {
        const showTest = testStatus === 'passed' || testStatus === 'failed';
        if (artifacts.length === 0 && !showTest) return null;

        const bar = el('div', 'wb-artifact-bar');
        bar.dataset.testid = 'wb-artifact-links';

        const appendSep = () => {
          if (bar.childNodes.length > 0) {
            bar.appendChild(el('span', 'wb-artifact-sep', '·'));
          }
        };

        for (const art of artifacts) {
          appendSep();
          const link = el('button', 'wb-artifact-link');
          link.type = 'button';
          link.title = `查看 ${art.path} 变更 Diff`;
          link.append(
            createWorkbenchIcon(iconForArtifact(art.icon), 'wb-svg-icon wb-artifact-icon'),
            el('span', undefined, art.label),
          );
          link.addEventListener('click', () => {
            showRight = true;
            rightTab = 'diff';
            render();
          });
          bar.appendChild(link);
        }

        if (testStatus === 'passed') {
          appendSep();
          const tag = el('span', 'wb-verify-inline ok');
          tag.append(
            createWorkbenchIcon('check', 'wb-svg-icon wb-verify-icon'),
            el('span', undefined, '测试已通过'),
          );
          bar.appendChild(tag);
        } else if (testStatus === 'failed') {
          appendSep();
          bar.appendChild(el('span', 'wb-verify-inline err', '测试未通过'));
        }

        return bar;
      };

      const isRunInFlight =
        Boolean(cp) &&
        (['WAIT_AI', 'PARSE', 'EXECUTE', 'WAIT_SUBAGENTS', 'WAIT_JOBS'].includes(cp!.state) ||
          isAutoSendingCheckpoint(cp) ||
          cp!.state === 'COMPLETED');

      const renderActiveMessage = (msg: ChatMessage, isRecovered = false): HTMLElement | null => {
        if (msg.role === 'user') {
          return renderUserMessageBlock(msg);
        }
        const wrap = el('div', 'wb-msg wb-msg-assistant wb-msg-live-step');
        const body = el('div', 'wb-assistant-body');
        let renderedCount = 0;
        let foldedCount = 0;
        for (let pIdx = 0; pIdx < msg.parts.length; pIdx += 1) {
          const part = msg.parts[pIdx]!;
          if (part.kind === 'text') {
            const sanitized = sanitizeAssistantProse(part.text);
            if (sanitized) {
              const collapsedInfo = classifyCollapsedAssistantReply(msg, sanitized, {
                isRecovered,
              });
              if (collapsedInfo) {
                body.appendChild(
                  renderCollapsedDriftReply(
                    `${msg.id}-drift-${pIdx}`,
                    msg.timestampMs,
                    sanitized,
                    collapsedInfo,
                  ),
                );
                foldedCount += 1;
              } else {
                const mdHost = el('div', 'md-body');
                renderSafeMarkdown(mdHost, sanitized);
                body.appendChild(mdHost);
              }
              renderedCount += 1;
            }
          } else if (part.kind === 'tool_chain') {
            body.appendChild(
              renderActivityGroup(`${msg.id}-chain-${pIdx}`, part.items, true, cp?.logs ?? []),
            );
            renderedCount += 1;
          } else if (part.kind === 'subagent_group') {
            body.appendChild(
              renderSubagentGroupCard(
                `${msg.id}-sg-${pIdx}`,
                part.mode,
                part.subagentIds,
                subagents,
              ),
            );
            renderedCount += 1;
          } else if (part.kind === 'tool_card') {
            const singleInfo = formatActivityGroupSummary([part.item]);
            body.appendChild(
              renderActivityItemRow(part.item, cp?.logs ?? [], {
                standalone: true,
                leadingVerb: singleInfo.label,
              }),
            );
            renderedCount += 1;
          } else if (part.kind === 'walkthrough') {
            const wtHost = el('div', 'md-body wb-walkthrough-prose');
            wtHost.dataset.testid = 'wb-walkthrough-card';
            renderSafeMarkdown(wtHost, part.summary);
            body.appendChild(wtHost);
            renderedCount += 1;
          }
        }
        if (renderedCount === 0) {
          return null;
        }
        if (renderedCount === foldedCount) {
          wrap.classList.add('is-drift-folded');
        }
        wrap.appendChild(body);
        return wrap;
      };

      const segments = groupChatTimelineSegments(effectiveMessages);
      let promptTurnTotal = 0;
      for (let i = 0; i < segments.length; i += 1) {
        if (segments[i]!.userMessage) promptTurnTotal += 1;
      }
      streamInner.dataset.promptTurnTotal = String(promptTurnTotal);
      let promptTurnCursor = 0;
      for (let sIdx = 0; sIdx < segments.length; sIdx += 1) {
        const seg = segments[sIdx]!;
        const segPromptTurnIndex = seg.userMessage ? (promptTurnCursor += 1) : 0;
        const isLastSegment = sIdx === segments.length - 1;
        const turnKey = uniqueKey(`turn:${seg.key}`);

        if (seg.completed) {
          const isProcExpanded = expandedProcessGroups.has(seg.key);
          const turnMsgIds: string[] = [];
          if (seg.userMessage) turnMsgIds.push(seg.userMessage.id);
          if (isProcExpanded) {
            for (const m of seg.intermediateMessages) turnMsgIds.push(m.id);
          }
          for (const m of seg.finalMessages) turnMsgIds.push(m.id);
          for (const m of seg.trailingMessages) turnMsgIds.push(m.id);

          const completedSigParts: string[] = [
            'done',
            seg.key,
            String(segPromptTurnIndex),
            msgPlatformShort,
            isLastSegment && isRunInFlight ? '1' : '0',
            seg.userMessage
              ? `${hashChatMessage(seg.userMessage)}:${getUserMsgExpansionBits(seg.userMessage)}`
              : '',
            String(seg.intermediateMessages.length),
            `${seg.summary.roundCount}:${seg.summary.readToolCount}:${seg.summary.editToolCount}:${seg.summary.cmdToolCount}:${seg.summary.otherToolCount}:${seg.summary.subagentCount}:${seg.summary.steeringCount}:${seg.summary.elapsedMs ?? ''}`,
            isProcExpanded ? '1' : '0',
          ];
          if (isProcExpanded) {
            for (const m of seg.intermediateMessages) {
              completedSigParts.push(hashChatMessage(m, subagentsById));
            }
          }
          for (const m of seg.finalMessages) {
            completedSigParts.push(hashChatMessage(m, subagentsById));
          }
          for (const m of seg.trailingMessages) {
            completedSigParts.push(hashChatMessage(m, subagentsById));
          }
          completedSigParts.push(
            getSetKeysMatchingIds(expandedChains, turnMsgIds),
            getSetKeysMatchingIds(expandedDriftReplies, turnMsgIds),
            getSetKeysMatchingIds(expandedSubagentInline, turnMsgIds),
            getSetKeysMatchingIds(collapsedSubagentGroups, turnMsgIds),
            getSetKeysMatchingIds(expandedUserMsgs, turnMsgIds),
          );
          const completedTurnSig = hashStringFast(completedSigParts.join('\u001e'));

          streamDescriptors.push({
            key: turnKey,
            sig: completedTurnSig,
            build: () => {
              const turnEl = el('section', 'wb-turn wb-turn-completed');
              turnEl.dataset.testid = 'wb-turn';
              turnEl.dataset.turnKey = seg.key;
              if (segPromptTurnIndex > 0) {
                turnEl.dataset.promptTurnIndex = String(segPromptTurnIndex);
              }

              if (seg.userMessage) {
                turnEl.appendChild(renderUserMessageBlock(seg.userMessage, undefined, true));
              }

              // Codex rule: render borderless `Worked for ... >` disclosure ONLY when intermediate work exists.
              // Pure direct single-round replies have ZERO banner/chrome!
              if (seg.intermediateMessages.length > 0) {
                const procBox = el(
                  'div',
                  `wb-process-group ${isProcExpanded ? 'expanded' : ''}`.trim(),
                );
                procBox.dataset.testid = 'wb-process-group';

                const worked = formatWorkedToggleLabel(seg.summary);
                const toggle = el('button', 'wb-process-toggle');
                toggle.type = 'button';
                toggle.dataset.testid = 'wb-process-toggle';
                toggle.setAttribute('aria-expanded', String(isProcExpanded));
                toggle.title = worked.tooltip;
                toggle.setAttribute('aria-label', worked.tooltip);

                toggle.append(
                  el('span', 'wb-process-primary', worked.primary),
                  createWorkbenchIcon('chevron-right', 'wb-svg-icon wb-process-chevron'),
                );
                if (worked.hoverMeta) {
                  toggle.appendChild(el('span', 'wb-process-hover-meta', worked.hoverMeta));
                }
                toggle.addEventListener('click', () => {
                  if (expandedProcessGroups.has(seg.key)) expandedProcessGroups.delete(seg.key);
                  else expandedProcessGroups.add(seg.key);
                  render();
                });
                procBox.appendChild(toggle);

                if (isProcExpanded) {
                  const stepsWrap = el('div', 'wb-process-steps');
                  stepsWrap.dataset.testid = 'wb-process-steps';
                  const units = buildProcessNarrativeUnits(
                    seg.intermediateMessages,
                    sanitizeAssistantProse,
                  );
                  let pendingUnitFolds: CollapsedDriftFoldEntry[] = [];
                  const flushUnitFolds = () => {
                    if (pendingUnitFolds.length === 0) return;
                    stepsWrap.appendChild(renderCollapsedDriftReplyGroup(pendingUnitFolds));
                    pendingUnitFolds = [];
                  };
                  for (const unit of units) {
                    if (unit.kind === 'collapsed_reply') {
                      pendingUnitFolds.push({
                        foldKey: unit.key,
                        round: unit.round,
                        timestampMs: unit.timestampMs,
                        sanitizedText: unit.text,
                        info: unit.info,
                      });
                      continue;
                    }
                    flushUnitFolds();
                    if (unit.kind === 'commentary') {
                      const commentEl = el('div', 'wb-narrative-commentary md-body');
                      const unitTime = formatShortTime(unit.timestampMs);
                      commentEl.title = unitTime
                        ? `第 ${unit.round} 轮 · ${unitTime}`
                        : `第 ${unit.round} 轮`;
                      renderSafeMarkdown(commentEl, unit.text);
                      stepsWrap.appendChild(commentEl);
                    } else if (unit.kind === 'activity_group') {
                      stepsWrap.appendChild(
                        renderActivityGroup(unit.key, unit.items, unit.hasReadChain, cp?.logs ?? []),
                      );
                    } else if (unit.kind === 'subagent_summary') {
                      stepsWrap.appendChild(
                        renderSubagentInlineRow(unit.key, unit.subagentIds, subagents),
                      );
                    } else if (unit.kind === 'steering') {
                      const steerWrap = el('div', 'wb-msg wb-msg-user');
                      steerWrap.appendChild(el('div', 'wb-steer-bubble', `↳ 纠偏：${unit.text}`));
                      stepsWrap.appendChild(steerWrap);
                    }
                  }
                  flushUnitFolds();
                  procBox.appendChild(stepsWrap);
                }
                turnEl.appendChild(procBox);
              }

              // Final Answer prose (flat, borderless, zero redundant walkthrough card when prose exists)
              const finalWrap = el('div', 'wb-msg wb-msg-assistant wb-msg-final');
              const finalBody = el('div', 'wb-assistant-body');
              const hasPromotedReport = seg.finalMessages.length > 1;
              const copyChunks: string[] = [];
              let renderedProseCount = 0;

              for (let fIdx = 0; fIdx < seg.finalMessages.length; fIdx += 1) {
                const finalMsg = seg.finalMessages[fIdx]!;
                const isDoneReceiptAfterReport =
                  hasPromotedReport && fIdx === seg.finalMessages.length - 1;

                for (let pIdx = 0; pIdx < finalMsg.parts.length; pIdx += 1) {
                  const part = finalMsg.parts[pIdx]!;
                  if (part.kind === 'text') {
                    const sanitized = sanitizeAssistantProse(part.text);
                    if (
                      sanitized &&
                      !(isDoneReceiptAfterReport && isCompactReceiptText(sanitized))
                    ) {
                      const collapsedInfo = classifyCollapsedAssistantReply(finalMsg, sanitized, {
                        isRecovered: fIdx < seg.finalMessages.length - 1,
                      });
                      if (collapsedInfo) {
                        finalBody.appendChild(
                          renderCollapsedDriftReply(
                            `${finalMsg.id}-drift-${pIdx}`,
                            finalMsg.timestampMs,
                            sanitized,
                            collapsedInfo,
                          ),
                        );
                      } else {
                        const mdHost = el('div', 'md-body');
                        renderSafeMarkdown(mdHost, sanitized);
                        finalBody.appendChild(mdHost);
                        copyChunks.push(sanitized);
                        renderedProseCount += 1;
                      }
                    }
                  } else if (part.kind === 'tool_chain') {
                    finalBody.appendChild(
                      renderActivityGroup(
                        `${finalMsg.id}-chain-${pIdx}`,
                        part.items,
                        true,
                        cp?.logs ?? [],
                      ),
                    );
                  } else if (part.kind === 'tool_card') {
                    const singleInfo = formatActivityGroupSummary([part.item]);
                    finalBody.appendChild(
                      renderActivityItemRow(part.item, cp?.logs ?? [], {
                        standalone: true,
                        leadingVerb: singleInfo.label,
                      }),
                    );
                  } else if (part.kind === 'subagent_group') {
                    finalBody.appendChild(
                      renderSubagentInlineRow(
                        `${finalMsg.id}-sg-${pIdx}`,
                        part.subagentIds,
                        subagents,
                      ),
                    );
                  }
                }
              }

              const wtMeta = getTurnWalkthroughMeta(seg.finalMessages);
              if (renderedProseCount === 0 && wtMeta?.summary.trim()) {
                const wtProse = el('div', 'md-body wb-walkthrough-prose');
                wtProse.dataset.testid = 'wb-walkthrough-card';
                renderSafeMarkdown(wtProse, wtMeta.summary.trim());
                finalBody.appendChild(wtProse);
                copyChunks.push(wtMeta.summary.trim());
              }

              const artifacts = extractTurnArtifactLinks(seg);
              const artifactBar = renderArtifactFooter(artifacts, wtMeta?.testStatus);
              if (artifactBar) {
                finalBody.appendChild(artifactBar);
              }

              finalWrap.appendChild(finalBody);

              const fullReplyText = copyChunks.join('\n\n').trim();
              const lastFinalMsg = seg.finalMessages[seg.finalMessages.length - 1];
              if (fullReplyText || lastFinalMsg) {
                const actions = el('div', 'wb-msg-actions assistant');
                if (fullReplyText) {
                  const copyBtn = createCopyActionButton(() => fullReplyText, '复制');
                  copyBtn.dataset.testid = 'wb-copy-reply-btn';
                  actions.appendChild(copyBtn);
                }
                actions.appendChild(createShareActionButton(turnEl, msgPlatformShort));
                const metaBits: string[] = [];
                if (lastFinalMsg) {
                  const tStr = formatShortTime(lastFinalMsg.timestampMs);
                  if (tStr) metaBits.push(tStr);
                }
                metaBits.push(msgPlatformShort);
                if (seg.intermediateMessages.length > 0 && seg.summary.roundCount > 0) {
                  metaBits.push(`共 ${seg.summary.roundCount + 1} 轮`);
                }
                if (metaBits.length > 0) {
                  actions.appendChild(el('span', 'wb-msg-meta-time', metaBits.join(' · ')));
                }
                finalWrap.appendChild(actions);
              }

              if (finalBody.childNodes.length > 0) {
                turnEl.appendChild(finalWrap);
              }

              appendActiveMessagesCoalesced(
                turnEl,
                seg.trailingMessages,
                (tIdx) => tIdx < seg.trailingMessages.length - 1 || (isLastSegment && isRunInFlight),
                renderActiveMessage,
              );
              return turnEl;
            },
          });
        } else {
          // Active / paused turn: reuse the <section> and incrementally reconcile each inner message/drift group
          // so appending round 67 touches ONLY round 67 while rounds 1..66 stay untouched in DOM!
          const activeChildDescriptors: KeyedChildDescriptor[] = [];
          const seenActiveKeys = new Map<string, number>();

          if (seg.userMessage) {
            const uMsg = seg.userMessage;
            activeChildDescriptors.push({
              key: uniqueKey(`user:${uMsg.id}`, seenActiveKeys),
              sig: `${hashChatMessage(uMsg)}:${getUserMsgExpansionBits(uMsg)}`,
              build: () => renderUserMessageBlock(uMsg, undefined, true),
            });
          }

          const activeCombined = [...seg.finalMessages, ...seg.trailingMessages];
          let pendingFolded: CollapsedDriftFoldEntry[] = [];
          const flushFoldedDescriptor = () => {
            if (pendingFolded.length === 0) return;
            const entries = pendingFolded;
            pendingFolded = [];
            const first = entries[0]!;
            const groupExpandKey =
              entries.length === 1
                ? first.foldKey
                : `group:${first.foldKey}:${entries.length}`;
            const foldSig = hashStringFast(
              [
                String(entries.length),
                expandedDriftReplies.has(groupExpandKey) ? '1' : '0',
                ...entries.map(
                  (e) =>
                    `${e.foldKey}:${e.round}:${e.timestampMs}:${e.info.category}:${e.info.tone}:${hashStringFast(e.sanitizedText)}`,
                ),
              ].join('\u001e'),
            );
            activeChildDescriptors.push({
              key: uniqueKey(`drift:${first.foldKey}`, seenActiveKeys),
              sig: foldSig,
              build: () => {
                const wrap = el('div', 'wb-msg wb-msg-assistant wb-msg-live-step is-drift-folded');
                const body = el('div', 'wb-assistant-body');
                body.appendChild(renderCollapsedDriftReplyGroup(entries));
                wrap.appendChild(body);
                return wrap;
              },
            });
          };

          for (let idx = 0; idx < activeCombined.length; idx += 1) {
            const msg = activeCombined[idx]!;
            const recovered =
              idx < activeCombined.length - 1 || (isLastSegment && isRunInFlight);
            const folded = extractPureFoldedReply(msg, recovered);
            if (folded) {
              pendingFolded.push(folded);
              continue;
            }
            flushFoldedDescriptor();
            const msgSig = `${hashChatMessage(msg, subagentsById)}:${recovered ? '1' : '0'}:${getActiveMsgExpansionBits(msg)}`;
            activeChildDescriptors.push({
              key: uniqueKey(`msg:${msg.id}`, seenActiveKeys),
              sig: msgSig,
              build: () => renderActiveMessage(msg, recovered),
            });
          }
          flushFoldedDescriptor();

          streamDescriptors.push({
            key: turnKey,
            sig: `active:${seg.key}`,
            build: () => {
              const turnEl = el('section', 'wb-turn wb-turn-active');
              turnEl.dataset.testid = 'wb-turn';
              turnEl.dataset.turnKey = seg.key;
              if (segPromptTurnIndex > 0) {
                turnEl.dataset.promptTurnIndex = String(segPromptTurnIndex);
              }
              return turnEl;
            },
            patchInPlace: (entry) => {
              if (segPromptTurnIndex > 0) {
                entry.el.dataset.promptTurnIndex = String(segPromptTurnIndex);
              } else {
                delete entry.el.dataset.promptTurnIndex;
              }
              if (!entry.childCache) entry.childCache = new Map<string, KeyedNodeEntry>();
              return reconcileKeyedChildren(entry.el, activeChildDescriptors, entry.childCache);
            },
          });
        }
      }
    }

    // Live Streaming Assistant Bubble (raw GCB fence & inline DOM JSON stripped + structured action preview!)
    const isAutoSending = isAutoSendingCheckpoint(cp);
    const livePlatformShort = getPlatformDescriptor(cp?.platform ?? currentPlatform).shortLabel;
    const liveStreamFiltered = cp?.streamingText ? filterStreamingGcbFence(cp.streamingText) : null;
    const rawLiveVisibleText = liveStreamFiltered?.visibleProse ?? '';
    let liveVisibleText = rawLiveVisibleText;
    if (cp?.state === 'WAIT_AI' && rawLiveVisibleText) {
      const lines = rawLiveVisibleText.replace(/\r\n/g, '\n').split('\n');
      const deduped: string[] = [];
      let inFence = false;
      let prevBulletNorm: string | null = null;
      for (const line of lines) {
        if (/^[ \t]*```/.test(line)) {
          inFence = !inFence;
          prevBulletNorm = null;
          deduped.push(line);
          continue;
        }
        if (inFence) {
          deduped.push(line);
          continue;
        }
        const trimmed = line.trim();
        if (!trimmed) {
          deduped.push(line);
          continue;
        }
        const bulletMatch = trimmed.match(/^[-*]\s+(.+)$/);
        if (bulletMatch) {
          const bulletNorm = bulletMatch[1]!.replace(/\s+/g, ' ').trim();
          if (bulletNorm && bulletNorm === prevBulletNorm) {
            continue;
          }
          prevBulletNorm = bulletNorm;
          deduped.push(line);
          continue;
        }
        prevBulletNorm = null;
        deduped.push(line);
      }
      liveVisibleText = deduped.join('\n').replace(/\n{3,}/g, '\n\n').trim();
      if (liveVisibleText && !liveVisibleText.includes('```')) {
        const nonEmpty = liveVisibleText
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean);
        if (nonEmpty.length >= 2) {
          const stripped = nonEmpty.map((l) => l.replace(/^[-*]\s+/, '').trim());
          const first = stripped[0] ?? '';
          if (first.length > 0 && first.length <= 160 && stripped.every((l) => l === first)) {
            liveVisibleText = first;
          }
        }
      }
    }
    const liveInFence = Boolean(cp?.streamingInFence || liveStreamFiltered?.inGcbFence);
    const livePreview =
      cp?.streamingPreview ??
      liveStreamFiltered?.preview ??
      (liveStreamFiltered?.rawGcbFragment
        ? extractStreamingGcbPreview(liveStreamFiltered.rawGcbFragment)
        : undefined);

    const isActiveRequestPhase =
      Boolean(cp) &&
      ((['WAIT_AI', 'PARSE', 'EXECUTE', 'WAIT_SUBAGENTS', 'WAIT_JOBS'].includes(cp!.state) &&
        !cp!.pendingApproval &&
        !cp!.pendingOutboundText) ||
        (isAutoSending && !cp!.pendingApproval && !isBoundConversationMismatch));
    const trimmedLiveVisible = liveVisibleText.trim();
    const liveThought = (cp?.streamingThought ?? '').trim();
    const isCompactThoughtHeadline =
      Boolean(trimmedLiveVisible) &&
      !liveInFence &&
      isActiveRequestPhase &&
      cp?.state === 'WAIT_AI' &&
      !trimmedLiveVisible.includes('\n') &&
      trimmedLiveVisible.length <= 140 &&
      !/^(?:[#>*`\-]|\d+\.|\|)/.test(trimmedLiveVisible) &&
      !/[。！？!?]$/.test(trimmedLiveVisible);
    const rawActiveThoughtHeadline =
      !liveVisibleText &&
      !liveInFence &&
      Boolean(liveThought) &&
      isActiveRequestPhase &&
      cp?.state === 'WAIT_AI'
        ? liveThought
        : isCompactThoughtHeadline
          ? trimmedLiveVisible
          : '';
    const activeThoughtHeadline = rawActiveThoughtHeadline
      ? collapseRepeatedStatusText(rawActiveThoughtHeadline)
      : '';

    if (cp && (liveVisibleText || liveInFence || activeThoughtHeadline)) {
      const cleanedLiveThought = liveThought ? collapseRepeatedStatusText(liveThought) : '';
      const hasDistinctLiveThought =
        Boolean(cleanedLiveThought) &&
        !/^(?:正在思考|思考中|thinking)(?:[.…\s]*)$/i.test(cleanedLiveThought) &&
        !liveVisibleText.includes(cleanedLiveThought);
      const tailLabel =
        cp.state === 'WAIT_AI'
          ? hasDistinctLiveThought
            ? cleanedLiveThought
            : `${livePlatformShort} 正在生成回复…`
          : cp.currentActivity || '正在处理…';
      const tailTaskTarget =
        !liveInFence && isActiveRequestPhase && !activeThoughtHeadline
          ? resolveLiveStatusTaskTarget(cp, tailLabel, bgJobs, subagents)
          : null;
      const tailTaskTargetKey = tailTaskTarget
        ? (fleetJumpTargetKey(tailTaskTarget) ?? 'fleet')
        : '';
      const liveTailSig = hashStringFast(
        [
          'streaming',
          activeThoughtHeadline ? '1' : '0',
          liveInFence ? '1' : '0',
          isActiveRequestPhase ? '1' : '0',
          cp.state,
          cp.currentActivity ?? '',
          tailTaskTargetKey,
          livePlatformShort,
          hashStringFast(liveVisibleText),
          hashStringFast(activeThoughtHeadline),
          hashStringFast(tailLabel),
          livePreview
            ? `${livePreview.envelopeType ?? ''}|${livePreview.fileCount ?? 0}|${livePreview.actions.join(',')}|${livePreview.subagentTitles.join(',')}`
            : '',
        ].join('\u001e'),
      );
      streamDescriptors.push({
        key: '__live_tail__',
        sig: liveTailSig,
        build: () => {
          const liveWrap = el('div', 'wb-msg wb-msg-assistant wb-msg-streaming');
          liveWrap.dataset.testid = 'wb-live-streaming';
          const liveBody = el('div', 'wb-assistant-body');
          if (activeThoughtHeadline) {
            const thoughtStatusRow = el(
              'div',
              'wb-live-status-row wb-gemini-status-row wb-live-thought-row',
            );
            thoughtStatusRow.dataset.testid = 'wb-live-thought-status';
            thoughtStatusRow.append(
              createGeminiThinkingLoader(),
              el('span', 'wb-gemini-status-text is-shimmer', activeThoughtHeadline),
            );
            liveBody.appendChild(thoughtStatusRow);
          } else if (liveVisibleText) {
            const mdHost = el('div', 'md-body');
            renderSafeMarkdown(mdHost, liveVisibleText);
            liveBody.appendChild(mdHost);
          }
          if (liveInFence) {
            const previewCard = el('div', 'wb-stream-fence-card');
            previewCard.dataset.testid = 'wb-stream-fence-card';
            previewCard.title = '底层 GCB/1 协议信封已自动隐藏';

            const headlineText =
              livePreview?.envelopeType === 'done'
                ? '正在整理最终回复…'
                : livePreview?.envelopeType === 'ask'
                  ? '正在整理需要确认的问题…'
                  : livePreview?.envelopeType === 'results'
                    ? '正在整理回复…'
                    : '正在组装本地工具调用指令';

            const topRow = el('div', 'wb-stream-fence-head');
            const headLeft = el('div', 'wb-stream-fence-pill-inline');
            headLeft.append(
              createGeminiThinkingLoader('wb-gemini-loader-sm'),
              el('span', 'wb-gemini-status-text is-shimmer', headlineText),
            );
            topRow.appendChild(headLeft);
            previewCard.appendChild(topRow);

            if (livePreview && livePreview.actions.length > 0) {
              const chips = el('div', 'wb-stream-action-chips');
              for (const act of livePreview.actions) {
                chips.appendChild(el('span', 'wb-stream-action-chip', act));
              }
              if (livePreview.fileCount && livePreview.fileCount > 0) {
                chips.appendChild(
                  el('span', 'wb-stream-action-chip muted', `${livePreview.fileCount} 个文件`),
                );
              }
              previewCard.appendChild(chips);
            }

            if (livePreview && livePreview.subagentTitles.length > 0) {
              const subList = el('div', 'wb-activity-rail wb-stream-subagent-rail');
              for (const title of livePreview.subagentTitles) {
                subList.appendChild(el('div', 'wb-stream-subagent-item', `准备子代理：${title}`));
              }
              previewCard.appendChild(subList);
            }

            liveBody.appendChild(previewCard);
          } else if (isActiveRequestPhase && !activeThoughtHeadline) {
            liveBody.appendChild(
              createLiveStatusRow({
                testid: 'wb-live-status-tail',
                className: 'wb-live-status-row wb-gemini-status-row wb-live-status-tail',
                loaderClass: 'wb-gemini-loader-sm',
                label: tailLabel,
                target: tailTaskTarget,
              }),
            );
          }
          liveWrap.appendChild(liveBody);
          return liveWrap;
        },
      });
    } else if (isActiveRequestPhase && cp) {
      const label =
        cp.currentActivity ||
        (isAutoSending
          ? `正在自动发送至 ${livePlatformShort}…`
          : cp.state === 'WAIT_AI'
            ? `${livePlatformShort} 正在思考…`
            : '正在执行本地操作…');
      const liveTaskTarget = resolveLiveStatusTaskTarget(cp, label, bgJobs, subagents);
      const liveTaskTargetKey = liveTaskTarget
        ? (fleetJumpTargetKey(liveTaskTarget) ?? 'fleet')
        : '';
      streamDescriptors.push({
        key: '__live_tail__',
        sig: `status:${label}|${liveTaskTargetKey}`,
        build: () =>
          createLiveStatusRow({
            testid: 'wb-live-status',
            className: 'wb-live-status-row wb-gemini-status-row',
            label,
            target: liveTaskTarget,
          }),
      });
    } else if (optimisticPrimaryEntry) {
      const optLabel = optimisticPrimaryEntry.opensNewTab
        ? `正在新标签页创建 ${optimisticPrimaryEntry.platformShort} 工作台会话…`
        : `正在发送至 ${optimisticPrimaryEntry.platformShort}…`;
      streamDescriptors.push({
        key: '__live_tail__',
        sig: `optimistic-status:${optLabel}`,
        build: () =>
          createLiveStatusRow({
            testid: 'wb-live-status',
            className: 'wb-live-status-row wb-gemini-status-row',
            label: optLabel,
            target: null,
          }),
      });
    }

    // Never-Collapsed Inline Approval / Send-Confirm / Pause Decision Cards
    // Gemini Web Native Cloud Connector Confirmation Handoff Card!
    const subWaitingCloud = subagents.find((s) => Boolean(s.nativeConfirmationPending));
    const cloudPendingSummary =
      cp?.nativeConfirmationPending ||
      state?.activeTabGemini?.nativeConfirmationPending ||
      subWaitingCloud?.nativeConfirmationPending ||
      null;
    if (cloudPendingSummary) {
      streamDescriptors.push({
        key: '__card_cloud__',
        sig: `cloud:${subWaitingCloud?.subagentId ?? ''}:${subWaitingCloud?.workerTabId ?? ''}:${cloudPendingSummary}`,
        build: () => {
          const cloudCard = el('div', 'wb-decision-card');
          cloudCard.dataset.testid = 'wb-cloud-connector-confirm-card';
          cloudCard.append(
            el(
              'strong',
              undefined,
              subWaitingCloud
                ? `⚠ 子代理 @${subWaitingCloud.subagentId} 触发了 Gemini 云端连接器确认卡片`
                : '⚠ Gemini 云端连接器 (Customize → Connectors) 正在等待你在网页端确认',
            ),
            el('div', 'wb-muted', cloudPendingSummary),
          );
          const jumpBtn = el('button', 'wb-btn wb-btn-attention', '跳转至 Gemini 页面点击确认 ↗');
          jumpBtn.type = 'button';
          jumpBtn.dataset.testid = 'wb-btn-jump-cloud-confirm';
          jumpBtn.addEventListener('click', () => {
            void controller.focusGeminiTab(subWaitingCloud?.workerTabId);
          });
          cloudCard.appendChild(jumpBtn);
          return cloudCard;
        },
      });
    }

    if (cp?.pendingApproval) {
      const approval = cp.pendingApproval;
      const approvalSig = hashStringFast(
        JSON.stringify({
          approval,
          queueCount: cp.approvalQueueCount ?? 0,
          policy: state?.preferences.approvalPolicy ?? 'ask',
        }),
      );
      streamDescriptors.push({
        key: '__card_decision__',
        sig: `approval:${approvalSig}`,
        build: () => {
          const model = buildApprovalCardModel(approval.preview);
          const card = el('div', 'wb-decision-card');
          card.dataset.testid = 'wb-inline-approval';

          const headRow = el('div', 'wb-row');
          headRow.appendChild(el('strong', undefined, `⚠ 安全审批 · ${model.headline}`));

          const metaBadges = el('div', 'wb-composer-left');
          if (approval.sourceSubagentId) {
            const srcPill = el(
              'span',
              'wb-role-tag',
              `子代理 · ${approval.sourceSubagentRole ?? 'worker'} · @${approval.sourceSubagentId}`,
            );
            srcPill.dataset.testid = 'wb-approval-source-pill';
            metaBadges.appendChild(srcPill);
          }
          if ((cp.approvalQueueCount ?? 0) > 1) {
            metaBadges.appendChild(
              el('span', 'wb-muted', `队列 1/${cp.approvalQueueCount}`),
            );
          }
          if (metaBadges.childNodes.length > 0) {
            headRow.appendChild(metaBadges);
          }

          card.append(
            headRow,
            el(
              'div',
              'wb-muted',
              approval.sourceSubagentTitle
                ? `${approval.sourceSubagentTitle} — ${model.subline}`
                : model.subline,
            ),
          );
          if (approval.preview.diff) {
            renderDiffLines(card, approval.preview.diff);
          } else if (approval.preview.command) {
            card.appendChild(el('pre', 'wb-pre', `$ ${approval.preview.command}`));
          }
          const significantRisks = extractSignificantRisks(approval.preview);
          if (significantRisks.length > 0) {
            const riskBox = el('div', 'wb-approval-risk-line');
            riskBox.append(
              createWorkbenchIcon('alert-triangle', 'wb-svg-icon'),
              el('span', undefined, `风险提示：${significantRisks.join('；')}`),
            );
            card.appendChild(riskBox);
          }
          const btns = el('div', 'wb-composer-left');
          btns.style.flexWrap = 'wrap';
          const allowBtn = el('button', 'wb-btn wb-btn-attention', '允许一次并继续 →');
          allowBtn.type = 'button';
          allowBtn.dataset.testid = 'wb-btn-approve';
          allowBtn.addEventListener('click', () => void controller.decideApproval('allow_once'));
          btns.appendChild(allowBtn);
          if ((state?.preferences.approvalPolicy ?? 'ask') !== 'full_access') {
            const fullBtn = el('button', 'wb-btn wb-btn-full-access', '允许并开启 Full access');
            fullBtn.type = 'button';
            fullBtn.dataset.testid = 'wb-btn-approve-full-access';
            fullBtn.title = '批准本次操作，并自动放行后续工作区内受控编辑、命令与 MCP 调用';
            fullBtn.addEventListener('click', () => {
              void controller
                .decideApproval('allow_once', { setApprovalPolicy: 'full_access' })
                .then(() => showToast('已批准并开启 Full access 自动放行。'))
                .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
            });
            btns.appendChild(fullBtn);
          }
          const rejBtn = el('button', 'wb-btn wb-btn-danger', '拒绝');
          rejBtn.type = 'button';
          rejBtn.addEventListener('click', () => void controller.decideApproval('reject'));
          btns.appendChild(rejBtn);
          card.appendChild(btns);
          return card;
        },
      });
    } else if (cp?.pendingFileLock) {
      const lock = cp.pendingFileLock;
      const lockSig = hashStringFast(
        JSON.stringify({
          lock,
          fileLockActionInFlight,
          resumeInFlight,
          isBoundConversationMismatch,
          boundConvKey,
          canResolve: Boolean(controller.resolveFileLock),
          canSwitch: Boolean(controller.switchConversation),
          activeTaskStates: (state?.activeTasks ?? []).map((t) => [t.sessionId, t.state, t.title]),
        }),
      );
      streamDescriptors.push({
        key: '__card_decision__',
        sig: `lock:${lockSig}`,
        build: () => {
          const card = el('div', 'wb-decision-card wb-file-lock-card');
          card.dataset.testid = 'wb-inline-file-lock';

          const ownerGroups = groupFileLocksByOwner(lock.locks, {
            activeTasks: state?.activeTasks,
            recentSessions: state?.recentSessions,
            currentSubagents: cp.subagents,
          });
          const anyOwnerRunning = ownerGroups.some((g) => g.owner.isActivelyRunning);
          const uniqueFileCount = new Set(lock.locks.map(formatLockDisplayPath)).size;

          const headRow = el('div', 'wb-row');
          const titleWrap = el('div', 'wb-file-lock-title');
          titleWrap.append(
            createWorkbenchIcon('lock', 'wb-svg-icon'),
            el('strong', undefined, '文件被并行会话锁定 · 已暂停等待确认'),
          );
          headRow.appendChild(titleWrap);

          const metaBadges = el('div', 'wb-composer-left');
          if (lock.sourceSubagentId) {
            const srcPill = el(
              'span',
              'wb-role-tag',
              `子代理 · ${lock.sourceSubagentRole ?? 'worker'} · @${lock.sourceSubagentId}`,
            );
            srcPill.dataset.testid = 'wb-lock-source-pill';
            metaBadges.appendChild(srcPill);
          }
          if (uniqueFileCount > 1) {
            metaBadges.appendChild(el('span', 'wb-muted', `${uniqueFileCount} 个文件`));
          }
          if ((lock.retryAttempts ?? 0) > 0) {
            metaBadges.appendChild(el('span', 'wb-muted', `已重试检查 ${lock.retryAttempts} 次`));
          }
          if (metaBadges.childNodes.length > 0) {
            headRow.appendChild(metaBadges);
          }

          card.append(
            headRow,
            el(
              'div',
              'wb-muted',
              lock.sourceSubagentTitle
                ? `子代理「${lock.sourceSubagentTitle}」尝试写入以下文件时被并行会话租约拦截，已先暂停等待你确认接下来操作：`
                : '检测到目标文件正被并行会话锁定，已先暂停写入并停止自动回传，避免覆盖冲突或空转重试。请确认接下来操作：',
            ),
          );

          const groupsBox = el('div', 'wb-lock-groups');
          for (const group of ownerGroups) {
            const grpEl = el('div', 'wb-lock-group');
            const ownerRow = el('div', 'wb-lock-owner-row');
            const ownerLeft = el('div', 'wb-lock-owner-meta');
            ownerLeft.appendChild(el('span', 'wb-lock-owner-label', '占用会话：'));
            ownerLeft.appendChild(el('strong', 'wb-lock-owner-name', group.owner.displayName));
            if (group.owner.displayName !== group.owner.baseSessionId) {
              ownerLeft.appendChild(el('code', 'wb-lock-session-id', group.owner.baseSessionId));
            }
            const statusPill = el(
              'span',
              `wb-lock-status-pill ${group.owner.statusKind}`,
              group.owner.statusLabel,
            );
            ownerLeft.appendChild(statusPill);
            ownerRow.appendChild(ownerLeft);

            if (group.owner.switchTarget && controller.switchConversation) {
              const target = group.owner.switchTarget;
              const inspectBtn = el('button', 'wb-btn wb-btn-sm', '查看占用会话 ↗');
              inspectBtn.type = 'button';
              inspectBtn.dataset.testid = 'wb-btn-lock-inspect-owner';
              inspectBtn.addEventListener('click', () => {
                void controller
                  .switchConversation!(target)
                  .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
              });
              ownerRow.appendChild(inspectBtn);
            } else if (group.owner.isCurrentSubagent && group.owner.subagentId) {
              const subId = group.owner.subagentId;
              const inspectSubBtn = el('button', 'wb-btn wb-btn-sm', `查看 @${subId}`);
              inspectSubBtn.type = 'button';
              inspectSubBtn.dataset.testid = 'wb-btn-lock-inspect-owner';
              inspectSubBtn.addEventListener('click', () => {
                showRight = true;
                rightTab = 'fleet';
                selectedSubagentId = subId;
                render();
              });
              ownerRow.appendChild(inspectSubBtn);
            }

            grpEl.appendChild(ownerRow);

            const fileList = el('div', 'wb-lock-file-list');
            for (const entry of group.entries) {
              const item = el('code', 'wb-lock-file-item', formatLockDisplayPath(entry));
              item.dataset.testid = 'wb-lock-file-path';
              fileList.appendChild(item);
            }
            grpEl.appendChild(fileList);
            groupsBox.appendChild(grpEl);
          }
          card.appendChild(groupsBox);

          if (lock.lastRetryMessage) {
            const retryNote = el('div', 'wb-lock-retry-note', lock.lastRetryMessage);
            retryNote.dataset.testid = 'wb-lock-retry-note';
            card.appendChild(retryNote);
          }

          if (lock.completedSummary) {
            card.appendChild(
              el(
                'div',
                'wb-muted',
                `本轮其余已先完成：${lock.completedSummary}（暂未回传 AI，确认后将一并续接）`,
              ),
            );
          }

          if (anyOwnerRunning) {
            const riskBox = el('div', 'wb-approval-risk-line');
            riskBox.append(
              createWorkbenchIcon('alert-triangle', 'wb-svg-icon'),
              el(
                'span',
                undefined,
                '提示：占用会话仍在运行中；若选择「强制解锁并重试」，会释放其文件写入锁（若文件内容已被对方修改，Host 哈希校验仍会拦截覆盖并通知 AI 重新读取）。',
              ),
            );
            card.appendChild(riskBox);
          }

          const runLockAction = (decision: FileLockDecisionAction) => {
            if (fileLockActionInFlight) return;
            const handler = controller.resolveFileLock;
            if (!handler) {
              if (decision === 'retry') {
                void handleResumeClick(false);
              }
              return;
            }
            fileLockActionInFlight = decision;
            render();
            void handler(decision)
              .then((res) => {
                if (res?.message) {
                  showToast(res.message);
                }
              })
              .catch((err) => showToast(err instanceof Error ? err.message : String(err)))
              .finally(() => {
                fileLockActionInFlight = null;
                render();
              });
          };

          const btns = el('div', 'wb-composer-left');
          btns.style.flexWrap = 'wrap';

          if (isBoundConversationMismatch && boundConvKey) {
            const boundShort = formatConvShort(boundConvKey);
            const returnBtn = el(
              'button',
              'wb-btn wb-btn-attention',
              resumeInFlight ? '正在切回原会话...' : `切回原会话 (${boundShort}) →`,
            );
            returnBtn.type = 'button';
            returnBtn.disabled = resumeInFlight;
            returnBtn.dataset.testid = 'wb-btn-resume';
            returnBtn.addEventListener('click', () => void handleResumeClick(true));
            btns.appendChild(returnBtn);
          } else {
            const retryBtn = el(
              'button',
              'wb-btn wb-btn-attention',
              fileLockActionInFlight === 'retry' ? '正在检查并重试...' : '重试写入并继续 →',
            );
            retryBtn.type = 'button';
            retryBtn.disabled = fileLockActionInFlight !== null;
            retryBtn.dataset.testid = 'wb-btn-lock-retry';
            retryBtn.title = '检查对方是否已释放锁；若已释放将直接重试本轮写入';
            retryBtn.addEventListener('click', () => runLockAction('retry'));
            btns.appendChild(retryBtn);

            if (controller.resolveFileLock) {
              const forceBtn = el(
                'button',
                'wb-btn',
                fileLockActionInFlight === 'force_unlock' ? '正在解锁并重试...' : '强制解锁并重试',
              );
              forceBtn.type = 'button';
              forceBtn.disabled = fileLockActionInFlight !== null;
              forceBtn.dataset.testid = 'wb-btn-lock-force-unlock';
              forceBtn.title = '释放冲突路径的文件写入租约，并立即重试写入';
              forceBtn.addEventListener('click', () => runLockAction('force_unlock'));
              btns.appendChild(forceBtn);

              const skipBtn = el(
                'button',
                'wb-btn',
                fileLockActionInFlight === 'skip_to_ai' ? '正在通知 AI...' : '跳过锁定文件并告知 AI',
              );
              skipBtn.type = 'button';
              skipBtn.disabled = fileLockActionInFlight !== null;
              skipBtn.dataset.testid = 'wb-btn-lock-skip';
              skipBtn.title = '保留对方文件锁，通知 AI 暂时跳过锁定文件并改做其他未锁定任务';
              skipBtn.addEventListener('click', () => runLockAction('skip_to_ai'));
              btns.appendChild(skipBtn);
            }
          }

          const stopBtn = el('button', 'wb-btn wb-btn-danger', '停止任务');
          stopBtn.type = 'button';
          stopBtn.disabled = fileLockActionInFlight !== null;
          stopBtn.dataset.testid = 'wb-btn-lock-stop';
          stopBtn.addEventListener('click', () => {
            void controller
              .stop()
              .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
          });
          btns.appendChild(stopBtn);

          card.appendChild(btns);
          card.appendChild(
            el(
              'div',
              'wb-muted wb-lock-composer-tip',
              '也可直接在下方输入框发送新指令，调整接下来要处理的文件或计划。',
            ),
          );
          return card;
        },
      });
    } else if (
      cp?.pendingOutboundText &&
      (cp.state === 'PAUSED' ||
        (cp.state === 'SEND_RESULT' && (isBoundConversationMismatch || !isAutoSending)))
    ) {
      const outboundSig = hashStringFast(
        JSON.stringify({
          platform: cp.platform,
          isBoundConversationMismatch,
          boundConvKey,
          activeConvKey,
          viewingSubagentId: viewingSubagent?.subagentId ?? null,
          pauseReason: cp.pauseReason ?? null,
          currentActivity: cp.currentActivity ?? null,
          resumeInFlight,
          autoSend: Boolean(state?.preferences.autoSend),
          hasReset: Boolean(controller.resetSession),
        }),
      );
      streamDescriptors.push({
        key: '__card_decision__',
        sig: `outbound:${outboundSig}`,
        build: () => {
          const card = el('div', 'wb-decision-card');
          card.dataset.testid = 'wb-inline-confirm-send';
          const targetName = getPlatformDescriptor(cp.platform ?? currentPlatform).shortLabel;
          if (isBoundConversationMismatch && boundConvKey) {
            const boundShort = formatConvShort(boundConvKey);
            card.append(
              el(
                'strong',
                undefined,
                viewingSubagent
                  ? `当前为子代理 @${viewingSubagent.subagentId} 会话 · 主任务待发结果已隔离`
                  : `当前不在绑定会话 · 待发送结果已暂存`,
              ),
              el(
                'div',
                'wb-muted',
                cp.pauseReason ??
                  `为防止串话，本轮结果不会发送到当前页面 (${activeConvKey})。请先切回原绑定会话 (${boundConvKey})。`,
              ),
            );
            const btns = el('div', 'wb-composer-left');
            btns.style.flexWrap = 'wrap';
            const returnBtn = el(
              'button',
              'wb-btn wb-btn-attention',
              resumeInFlight ? '正在切回原会话...' : `切回原会话 (${boundShort}) 并继续 →`,
            );
            returnBtn.type = 'button';
            returnBtn.disabled = resumeInFlight;
            returnBtn.dataset.testid = 'wb-btn-resume';
            returnBtn.addEventListener('click', () => void handleResumeClick(true));
            btns.appendChild(returnBtn);
            if (controller.resetSession) {
              const resetBtn = el('button', 'wb-btn', '在此会话新建任务');
              resetBtn.type = 'button';
              resetBtn.dataset.testid = 'wb-btn-reset-to-current';
              resetBtn.addEventListener('click', () => {
                void controller
                  .resetSession!()
                  .then(() => showToast('已清空旧任务，可在当前会话发起新任务。'))
                  .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
              });
              btns.appendChild(resetBtn);
            }
            const stopBtn = el('button', 'wb-btn wb-btn-danger', '停止任务');
            stopBtn.type = 'button';
            stopBtn.addEventListener('click', () => {
              void controller
                .stop()
                .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
            });
            btns.appendChild(stopBtn);
            card.appendChild(btns);
          } else {
            card.append(
              el('strong', undefined, `需要你确认 · 待发送下一轮至 ${targetName}`),
              el('div', 'wb-muted', cp.currentActivity ?? cp.pauseReason ?? '本地工具已完成，等待确认发送。'),
            );
            const btns = el('div', 'wb-composer-left');
            btns.style.flexWrap = 'wrap';
            const sendBtn = el('button', 'wb-btn wb-btn-attention', `确认发送到 ${targetName} →`);
            sendBtn.type = 'button';
            sendBtn.dataset.testid = 'wb-btn-confirm-send';
            sendBtn.addEventListener('click', () => {
              void controller
                .confirmSend()
                .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
            });
            btns.appendChild(sendBtn);
            if (!state?.preferences.autoSend) {
              const sendAutoBtn = el('button', 'wb-btn wb-btn-primary', '发送并开启自动续轮 →');
              sendAutoBtn.type = 'button';
              sendAutoBtn.dataset.testid = 'wb-btn-confirm-send-auto';
              sendAutoBtn.addEventListener('click', () => {
                void controller
                  .confirmSend({ enableAutoSend: true })
                  .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
              });
              btns.appendChild(sendAutoBtn);
            }
            const stopBtn = el('button', 'wb-btn wb-btn-danger', '停止任务');
            stopBtn.type = 'button';
            stopBtn.addEventListener('click', () => {
              void controller
                .stop()
                .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
            });
            btns.appendChild(stopBtn);
            card.appendChild(btns);
          }
          return card;
        },
      });
    } else if (cp?.state === 'PAUSED') {
      const pausedSig = hashStringFast(
        JSON.stringify({
          round: cp.round,
          platform: cp.platform ?? currentPlatform,
          aiQuestion: cp.aiQuestion ?? null,
          pauseReason: cp.pauseReason ?? null,
          driftPaused: Boolean(cp.driftPaused),
          refusalPaused: Boolean(cp.refusalPaused),
          consecutiveCapabilityRefusals: cp.consecutiveCapabilityRefusals ?? 0,
          timeoutPaused: Boolean(cp.timeoutPaused),
          platformBlockedPaused: Boolean(cp.platformBlockedPaused),
          aiTimeoutRetryCount: cp.aiTimeoutRetryCount ?? 0,
          aiTimeoutMaxRetries: cp.aiTimeoutMaxRetries ?? 6,
          hasUnsentDraft: Boolean(state?.activeTabGemini?.hasUnsentCurrentRoundDraft),
          isBoundConversationMismatch,
          boundConvKey,
          viewingSubagentId: viewingSubagent?.subagentId ?? null,
          resumeInFlight,
          protocolResetInFlight,
          simpleContinueInFlight,
          hasReset: Boolean(controller.resetSession),
          hasProtocolReminder: Boolean(controller.sendProtocolReminder),
          hasFailover: Boolean(controller.failoverPlatform),
        }),
      );
      streamDescriptors.push({
        key: '__card_decision__',
        sig: `paused:${pausedSig}`,
        build: () => {
          const card = el('div', 'wb-decision-card');
          card.dataset.testid = 'wb-inline-paused';
          const timeoutRetryCount = cp.aiTimeoutRetryCount ?? 0;
          const timeoutRetryMax = cp.aiTimeoutMaxRetries ?? 6;
          const hasUnsentDraftForRound = Boolean(
            !isBoundConversationMismatch && state?.activeTabGemini?.hasUnsentCurrentRoundDraft,
          );
          const isRefusalPaused = Boolean(
            !cp.aiQuestion &&
              !isBoundConversationMismatch &&
              !cp.platformBlockedPaused &&
              !cp.timeoutPaused &&
              (cp.refusalPaused || isRefusalPauseReason(cp.pauseReason)),
          );
          const refusalStreak = cp.consecutiveCapabilityRefusals ?? 0;
          const isPlainTextMissingToolPause = Boolean(
            !cp.driftPaused &&
              !isRefusalPaused &&
              !cp.aiQuestion &&
              !cp.timeoutPaused &&
              !cp.platformBlockedPaused &&
              !hasUnsentDraftForRound &&
              cp.pauseReason &&
              /未请求工具|未输出\s*gcb|普通文本(?:回复|提问)|空回复/.test(cp.pauseReason),
          );
          const pausedHeadline = cp.aiQuestion
            ? 'AI 向你提问 · 需要决策'
            : isBoundConversationMismatch
              ? viewingSubagent
                ? `当前正在查看子代理 @${viewingSubagent.subagentId} 会话 · 主任务已隔离暂停`
                : '当前不在绑定会话 · 主任务已隔离暂停'
              : cp.platformBlockedPaused
                ? '⚠ 当前模型通道触发限流或异常 · 可一键热备切换续跑'
                : cp.timeoutPaused
                  ? timeoutRetryMax > 0
                    ? `⚠ 模型回复连续超时（已自动重试 ${timeoutRetryCount}/${timeoutRetryMax} 次）· 请你确认`
                    : '⚠ 模型回复超时 · 请你确认'
                  : isRefusalPaused
                    ? refusalStreak >= 2
                      ? '⚠ 当前会话已触发模型能力限制循环 · 建议新会话无损接续'
                      : '⚠ 模型触发能力限制/拒答 · 可新会话无损接续或纯文本重试'
                    : cp.driftPaused
                      ? '⚠ 协议漂移自动保护已暂停 · 可一键重置协议或切换通道'
                      : isPlainTextMissingToolPause
                        ? '任务已暂停 · 模型未输出工具代码块'
                        : '任务已暂停 · 需要你介入';
          card.append(
            el('strong', undefined, pausedHeadline),
            el('div', 'wb-muted', cp.pauseReason ?? '请查看原因后决定是否继续。'),
          );
          if (hasUnsentDraftForRound && !(cp.pauseReason ?? '').includes('输入框')) {
            card.appendChild(
              el(
                'div',
                'wb-muted',
                `检测到第 ${cp.round} 轮消息仍停留在左侧输入框未发出，点击下方按钮将自动补发并恢复监听。`,
              ),
            );
          }
          const btns = el('div', 'wb-composer-left');
          btns.style.flexWrap = 'wrap';

          const activePlatform: WebModelPlatform = cp.platform ?? currentPlatform;
          const activePlatformLabel = getPlatformDescriptor(activePlatform).displayName;
          const altPlatformDesc =
            listPlatformDescriptors().find((d) => d.id !== activePlatform) ?? null;
          const altPlatform = altPlatformDesc?.id ?? null;
          const altPlatformLabel = altPlatformDesc?.displayName ?? '';

          if (isBoundConversationMismatch && boundConvKey) {
            const boundShort = formatConvShort(boundConvKey);
            const returnBtn = el(
              'button',
              'wb-btn wb-btn-attention',
              resumeInFlight ? '正在切回原会话...' : `切回原会话 (${boundShort}) 并继续 →`,
            );
            returnBtn.type = 'button';
            returnBtn.disabled = resumeInFlight;
            returnBtn.dataset.testid = 'wb-btn-resume';
            returnBtn.addEventListener('click', () => void handleResumeClick(true));
            btns.appendChild(returnBtn);

            if (viewingSubagent) {
              const inspectSubBtn = el('button', 'wb-btn', `查看 @${viewingSubagent.subagentId} 轨迹`);
              inspectSubBtn.type = 'button';
              inspectSubBtn.addEventListener('click', () => {
                showRight = true;
                rightTab = 'fleet';
                selectedSubagentId = viewingSubagent.subagentId;
                render();
              });
              btns.appendChild(inspectSubBtn);
            }

            if (controller.resetSession) {
              const resetBtn = el('button', 'wb-btn', '在此会话新建任务');
              resetBtn.type = 'button';
              resetBtn.dataset.testid = 'wb-btn-reset-to-current';
              resetBtn.addEventListener('click', () => {
                void controller
                  .resetSession!()
                  .then(() => showToast('已清空旧任务，可在当前会话发起新任务。'))
                  .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
              });
              btns.appendChild(resetBtn);
            }
          }

          const showCleanHandoffBtn = Boolean(
            isRefusalPaused && !isBoundConversationMismatch && controller.failoverPlatform,
          );
          if (showCleanHandoffBtn) {
            const cleanHandoffBtn = el(
              'button',
              'wb-btn wb-btn-attention',
              `新会话无损接续（${activePlatformLabel}）→`,
            );
            cleanHandoffBtn.type = 'button';
            cleanHandoffBtn.dataset.testid = 'wb-btn-clean-handoff';
            cleanHandoffBtn.title =
              '打开干净的新对话并自动携带已清理的任务上下文继续执行，彻底摆脱当前会话的拒答历史污染';
            cleanHandoffBtn.addEventListener('click', () => {
              void handleFailoverTo(activePlatform);
            });
            btns.appendChild(cleanHandoffBtn);
          }

          const showProtocolResetBtn = Boolean(
            (cp.driftPaused || isRefusalPaused || isPlainTextMissingToolPause) &&
              !isBoundConversationMismatch &&
              controller.sendProtocolReminder,
          );
          if (showProtocolResetBtn) {
            const remindLabel = protocolResetInFlight
              ? '正在发送协议提醒...'
              : isRefusalPaused
                ? '纯文本格式重试 →'
                : cp.driftPaused
                  ? '一键发送完整协议重置 →'
                  : '提醒输出工具块并继续 →';
            const remindBtn = el(
              'button',
              showCleanHandoffBtn ? 'wb-btn' : 'wb-btn wb-btn-attention',
              remindLabel,
            );
            remindBtn.type = 'button';
            remindBtn.disabled = protocolResetInFlight;
            remindBtn.dataset.testid = 'wb-btn-protocol-reset';
            remindBtn.addEventListener('click', () => {
              if (protocolResetInFlight) return;
              protocolResetInFlight = true;
              render();
              void controller
                .sendProtocolReminder!()
                .then(() =>
                  showToast(
                    isRefusalPaused
                      ? '已发送纯文本 JSON 格式提醒尝试恢复。'
                      : cp.driftPaused
                        ? '已生成并提交完整 GCB/1 协议重置提醒。'
                        : '已提醒模型补发 gcb 工具代码块并继续。',
                  ),
                )
                .catch((err) => showToast(err instanceof Error ? err.message : String(err)))
                .finally(() => {
                  protocolResetInFlight = false;
                  render();
                });
            });
            btns.appendChild(remindBtn);
          }

          if (controller.failoverPlatform && altPlatform) {
            const failoverBtn = el(
              'button',
              cp.platformBlockedPaused && !isBoundConversationMismatch ? 'wb-btn wb-btn-attention' : 'wb-btn',
              `一键切换至 ${altPlatformLabel} 续跑 →`,
            );
            failoverBtn.type = 'button';
            failoverBtn.dataset.testid = 'wb-btn-failover-platform';
            failoverBtn.addEventListener('click', () => {
              void handleFailoverTo(altPlatform);
            });
            btns.appendChild(failoverBtn);
          }

          if (!isBoundConversationMismatch) {
            const isTimeoutConfirm = Boolean(cp.timeoutPaused && !hasUnsentDraftForRound);
            const isResumeListeningLabel = !hasUnsentDraftForRound && !isTimeoutConfirm;
            const resumeBtn = el(
              'button',
              hasUnsentDraftForRound || isTimeoutConfirm
                ? 'wb-btn wb-btn-attention'
                : showProtocolResetBtn || showCleanHandoffBtn
                  ? 'wb-btn'
                  : 'wb-btn wb-btn-primary',
              resumeInFlight
                ? hasUnsentDraftForRound
                  ? '正在补发...'
                  : isTimeoutConfirm
                    ? '正在重试...'
                    : '正在恢复...'
                : hasUnsentDraftForRound
                  ? '补发输入框消息并继续 →'
                  : isTimeoutConfirm
                    ? timeoutRetryMax > 0
                      ? `确认继续重试（重置 ${timeoutRetryMax} 次）→`
                      : '确认继续重试 →'
                    : '继续监听',
            );
            resumeBtn.type = 'button';
            resumeBtn.disabled = resumeInFlight;
            resumeBtn.dataset.testid = 'wb-btn-resume';
            if (isResumeListeningLabel) {
              const listenTip =
                '不发送新消息，仅恢复监听左侧网页的新回复（适用于你已在左侧手动回复/重新生成，或模型仍在输出时继续接管）';
              resumeBtn.dataset.tip = listenTip;
              resumeBtn.setAttribute('aria-description', listenTip);
            }
            resumeBtn.addEventListener('click', () => {
              hideTip();
              void handleResumeClick(false);
            });
            btns.appendChild(resumeBtn);
          }

          const compactBtn = el('button', 'wb-btn', '生成 /compact 交接单');
          compactBtn.type = 'button';
          compactBtn.addEventListener('click', () => {
            draftText = '/compact';
            void handleSubmitComposer();
          });
          btns.appendChild(compactBtn);

          if (!isBoundConversationMismatch) {
            const decisionAction = cp.aiQuestion
              ? resolveDecisionContinueAction(cp.aiQuestion)
              : null;
            const simpleContinueBtn = el(
              'button',
              'wb-btn',
              simpleContinueInFlight
                ? '正在发送...'
                : (decisionAction?.label ?? '发送「继续」'),
            );
            simpleContinueBtn.type = 'button';
            simpleContinueBtn.disabled = simpleContinueInFlight;
            simpleContinueBtn.dataset.testid = 'wb-btn-send-continue';
            const continueTip =
              decisionAction?.tip ??
              '直接向当前会话发送简单「继续」，让模型沿着当前上下文继续推进任务';
            simpleContinueBtn.dataset.tip = continueTip;
            simpleContinueBtn.setAttribute('aria-description', continueTip);
            simpleContinueBtn.addEventListener('click', () => {
              hideTip();
              if (decisionAction) {
                void handleSimpleContinueClick(decisionAction.message, `「${decisionAction.label}」`);
              } else {
                void handleSimpleContinueClick();
              }
            });
            btns.appendChild(simpleContinueBtn);
          }

          if (cp.timeoutPaused) {
            const stopBtn = el('button', 'wb-btn wb-btn-danger', '停止任务');
            stopBtn.type = 'button';
            stopBtn.dataset.testid = 'wb-btn-timeout-stop';
            stopBtn.addEventListener('click', () => {
              void controller
                .stop()
                .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
            });
            btns.appendChild(stopBtn);
          }
          card.appendChild(btns);
          return card;
        },
      });
    }

    // V6 P2.3 + Global Lessons: Non-intrusive animated lightbulb hint docked above composer right side.
    // Surfaces storable lesson prompts (project AGENTS.md / user global lessons) and/or long-session Checkpoint Handoff.
    const handoffSessionId = cp?.sessionId ?? null;
    const isTaskInProgressForHandoff = Boolean(
      cp &&
        cp.state !== 'COMPLETED' &&
        cp.state !== 'IDLE' &&
        cp.state !== 'FAILED' &&
        cp.state !== 'STOPPING',
    );
    if (handoffSessionId !== lastHandoffSessionId) {
      lastHandoffSessionId = handoffSessionId;
      handoffClickedInCurrentRun = false;
      if (handoffPopoverOpen) closeHandoffPopover();
    } else if (!lastHandoffTaskWasActive && isTaskInProgressForHandoff) {
      handoffClickedInCurrentRun = false;
      if (handoffPopoverOpen) closeHandoffPopover();
    }
    lastHandoffTaskWasActive = isTaskInProgressForHandoff;

    const lampState = cp && !viewingSubagent ? resolveLampSuggestions(cp) : null;
    const showHandoffSection = Boolean(lampState?.showHandoff);
    const showLessonSection = Boolean(lampState?.showLesson);
    latestActiveLessonSuggestion = showLessonSection && lampState ? lampState.lesson : null;
    const showHandoffLamp = Boolean(cp && !viewingSubagent && (showHandoffSection || showLessonSection));
    handoffLampRail.hidden = !showHandoffLamp;
    if (showHandoffLamp && cp && lampState) {
      const handoffDeg = lampState.deg;
      const ttftPart = handoffDeg?.avgTtftMs
        ? ` · 平均首字延迟 ${(handoffDeg.avgTtftMs / 1000).toFixed(1)}s`
        : '';
      const lampTip =
        showLessonSection && showHandoffSection && handoffDeg
          ? `这次对话中存在可存储的经验 · 且会话较长（${handoffDeg.reason}${ttftPart}），点击查看建议`
          : showLessonSection
            ? `这次对话中存在可存储的经验（${lampState.lesson.detailText.replace(/。$/, '')}）· 点击选择保存到本项目 AGENTS.md 或用户经验库`
            : `会话较长（${handoffDeg?.reason ?? ''}${ttftPart}）· 点击查看新会话接续优化建议`;
      const lampAriaLabel =
        showLessonSection && showHandoffSection
          ? '会话优化与经验沉淀建议'
          : showLessonSection
            ? '可存储经验提示'
            : '会话接续优化建议';
      handoffLampBtn.setAttribute('aria-label', lampAriaLabel);
      handoffLampBtn.dataset.handoffTip = lampTip;
      if (handoffPopoverOpen) {
        delete handoffLampBtn.dataset.tip;
      } else {
        handoffLampBtn.dataset.tip = lampTip;
      }
      handoffLampBtn.classList.toggle('open', handoffPopoverOpen);
      const shouldPulseLamp =
        !handoffPopoverOpen &&
        ((showHandoffSection && isTaskInProgressForHandoff) ||
          (showLessonSection && !seenLessonKeys.has(lampState.lesson.evidenceKey)));
      handoffLampBtn.classList.toggle('is-pulsing', shouldPulseLamp);
      handoffLampBtn.setAttribute('aria-expanded', String(handoffPopoverOpen));

      const activeLampMode: PermissionMode = optimisticMode ?? state?.preferences.mode ?? 'edit';
      const activeLampLessonSave =
        lessonSaveInFlight?.sessionId === cp.sessionId ? lessonSaveInFlight.target : '';
      const nextPopoverSig = [
        cp.sessionId,
        cp.round,
        showHandoffSection ? 1 : 0,
        handoffDeg?.injectedKiB ?? 0,
        handoffDeg?.avgTtftMs ?? '',
        handoffInFlight ? 1 : 0,
        showLessonSection ? 1 : 0,
        lampState.lesson.evidenceKey,
        lampState.lesson.recovered ? 1 : 0,
        activeLampLessonSave,
        activeLampMode,
      ].join('|');
      if (
        handoffPopoverOpen &&
        (!handoffPopoverEl || !handoffPopoverEl.isConnected || nextPopoverSig !== lastHandoffPopoverSig)
      ) {
        renderHandoffPopover(handoffLampBtn);
      }
    } else {
      handoffLampBtn.classList.remove('open', 'is-pulsing');
      delete handoffLampBtn.dataset.tip;
      delete handoffLampBtn.dataset.handoffTip;
      if (activeTipTarget === handoffLampBtn) {
        hideTip();
      }
      if (handoffPopoverOpen) {
        closeHandoffPopover();
      }
    }

    const streamMutated = reconcileKeyedChildren(streamInner, streamDescriptors, streamNodeCache);
    scrollBtn.hidden = !showScrollBtn;
    syncStickyBottomClass(stream);

    // Professional IME-Safe Composer + Codex-style Docked Follow-Up Queue Tray
    const followUpBehavior: FollowUpBehavior = state?.preferences.followUpBehavior ?? 'queue';
    const currentApprovalPolicy: ApprovalPolicy = state?.preferences.approvalPolicy ?? 'ask';
    const followUpQueue = cp?.followUpQueue ?? [];
    const optimisticFollowUps = optimisticSends.filter((item) => item.kind === 'followup');
    const totalVisibleQueueCount = followUpQueue.length + optimisticFollowUps.length;
    const currentMode: PermissionMode = optimisticMode ?? state?.preferences.mode ?? 'edit';
    const selectedWsIdForContinue =
      state?.preferences.selectedWorkspaceId ?? state?.workspaces[0]?.workspaceId ?? null;
    const isContinuableThread = canContinueConversationThread({
      checkpoint: cp,
      isActiveRun,
      hasContinueHandler: Boolean(controller.continueTask),
      selectedWorkspaceId: selectedWsIdForContinue,
      activeTab: state?.activeTabGemini,
    });
    const composerSignature = JSON.stringify({
      isActiveRun,
      isContinuableThread,
      isExternalConversation: Boolean(state?.activeTabGemini?.isExternalConversation),
      followUpBehavior,
      currentApprovalPolicy,
      currentMode,
      modeMenuOpen,
      modePending,
      approvalMenuOpen,
      autoSend: Boolean(state?.preferences.autoSend),
      hasPendingFileLock: Boolean(cp?.pendingFileLock),
      currentPlatformShort,
      composerIntroPlaceholderUsed,
      openQueueMenuId,
      queue: followUpQueue.map((q) => [q.id, q.text, q.images?.length ?? 0]),
      optQueue: optimisticFollowUps.map((q) => [q.id, q.text]),
    });
    const shouldRebuildComposer =
      layoutFreshlyMounted ||
      !persistentTextareaEl ||
      !persistentTextareaEl.isConnected ||
      composerSignature !== lastComposerSignature;

    if (shouldRebuildComposer) {
    const nextCompChildren: HTMLElement[] = [];
    if (totalVisibleQueueCount > 0) {
      const dock = el('div', 'wb-queue-dock');
      dock.dataset.testid = 'wb-followup-queue';
      dock.setAttribute('aria-label', `待发送排队消息 (${totalVisibleQueueCount})`);

      for (const qItem of followUpQueue) {
        const row = el('div', 'wb-queue-row');
        row.dataset.testid = 'wb-queued-msg-item';
        row.dataset.queueId = qItem.id;

        const iconWrap = el('span', 'wb-queue-item-icon');
        iconWrap.appendChild(createWorkbenchIcon('list-return', 'wb-svg-icon'));

        const textSpan = el(
          'span',
          'wb-queue-item-text',
          qItem.images && qItem.images.length > 0
            ? `[图片×${qItem.images.length}] ${qItem.text}`
            : qItem.text,
        );
        textSpan.title = `${qItem.text}（双击编辑）`;
        textSpan.addEventListener('dblclick', () => {
          editQueuedItemInComposer(qItem);
        });

        const actions = el('div', 'wb-queue-item-actions');

        const steerBtn = el('button', 'wb-queue-steer-btn') as HTMLButtonElement;
        steerBtn.type = 'button';
        steerBtn.dataset.testid = 'wb-queued-msg-steer';
        steerBtn.title = isActiveRun
          ? '立即插队发送此消息（中断当前等待或优先注入）'
          : '立即发送此排队消息';
        steerBtn.append(
          createWorkbenchIcon('corner-down-right', 'wb-svg-icon'),
          el('span', undefined, isActiveRun ? '插队' : '发送'),
        );
        steerBtn.addEventListener('click', () => {
          closeQueueMoreMenu();
          void controller
            .steerQueuedFollowUp?.(qItem.id)
            .then((outcome) => {
              if (outcome === 'interrupted') {
                showToast('已中断当前生成并插队发送该消息。');
              } else if (outcome === 'continued') {
                showToast('已发送该排队消息。');
              } else if (outcome === 'injected') {
                showToast('已转为插队指令，将在最近轮次边界优先注入。');
              }
            })
            .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
        });

        const delBtn = el('button', 'wb-queue-icon-btn') as HTMLButtonElement;
        delBtn.type = 'button';
        delBtn.dataset.testid = 'wb-queued-msg-delete';
        delBtn.title = '删除排队消息';
        delBtn.setAttribute('aria-label', '删除排队消息');
        delBtn.appendChild(createWorkbenchIcon('trash', 'wb-svg-icon'));
        delBtn.addEventListener('click', () => {
          if (openQueueMenuId === qItem.id) closeQueueMoreMenu();
          void controller
            .deleteQueuedFollowUp?.(qItem.id)
            .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
        });

        const moreBtn = el(
          'button',
          `wb-queue-icon-btn wb-queue-more-btn ${openQueueMenuId === qItem.id ? 'active' : ''}`.trim(),
        ) as HTMLButtonElement;
        moreBtn.type = 'button';
        moreBtn.dataset.testid = 'wb-queued-msg-more';
        moreBtn.dataset.queueId = qItem.id;
        moreBtn.title = '更多操作';
        moreBtn.setAttribute('aria-label', '更多操作');
        moreBtn.setAttribute('aria-haspopup', 'menu');
        moreBtn.setAttribute('aria-expanded', String(openQueueMenuId === qItem.id));
        moreBtn.appendChild(createWorkbenchIcon('more-horizontal', 'wb-svg-icon'));
        moreBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (openQueueMenuId === qItem.id && queueMenuPopoverEl) {
            closeQueueMoreMenu();
          } else {
            closeModePopover();
            closeApprovalPopover();
            closeHandoffPopover();
            closeSidebarMenu();
            openQueueMenuId = qItem.id;
            renderQueueMoreMenu(qItem, moreBtn);
          }
        });

        actions.append(steerBtn, delBtn, moreBtn);
        row.append(iconWrap, textSpan, actions);
        dock.appendChild(row);
      }
      for (const optQ of optimisticFollowUps) {
        const row = el('div', 'wb-queue-row is-optimistic');
        row.dataset.testid = 'wb-queued-msg-item-optimistic';
        row.dataset.queueId = optQ.id;

        const iconWrap = el('span', 'wb-queue-item-icon');
        iconWrap.appendChild(createWorkbenchIcon('list-return', 'wb-svg-icon'));

        const textSpan = el('span', 'wb-queue-item-text', optQ.text);
        const pendingTag = el('span', 'wb-queue-row-pending-tag', '排队中…');
        row.append(iconWrap, textSpan, pendingTag);
        dock.appendChild(row);
      }
      nextCompChildren.push(dock);
    }

    const comp = el('div', `wb-composer ${totalVisibleQueueCount > 0 ? 'has-queue-dock' : ''}`.trim());
    const textarea = el('textarea', 'wb-textarea') as HTMLTextAreaElement;
    textarea.dataset.testid = 'wb-composer-input';
    textarea.rows = 1;
    textarea.value = draftText;
    textarea.placeholder = isActiveRun
      ? followUpBehavior === 'queue'
        ? '任务进行中：Enter 加入排队（完成后自动发送），Ctrl+Enter 直接插队，或 @子代理ID 定向指令...'
        : '任务进行中：Enter 直接插队纠偏，Ctrl+Enter 加入排队，或 @子代理ID 定向指令...'
      : cp?.pendingFileLock
        ? '文件被并行会话锁定，请在上方提示面板确认操作，或直接输入新指令调整计划...'
        : composerIntroPlaceholderUsed
          ? `Ask ${currentPlatformShort}`
          : `描述编程任务（当前通道：${currentPlatformShort}，支持并行子代理拆解、@文件路径 提及，Enter 发送 / Shift+Enter 换行）...`;
    const resizeComposerTextarea = () => {
      autoResizeTextarea(textarea, {
        minHeightPx: COMPOSER_TEXTAREA_MIN_HEIGHT_PX,
        maxHeightPx: COMPOSER_TEXTAREA_MAX_HEIGHT_PX,
      });
    };
    const syncDraftAndComposerAction = () => {
      draftText = textarea.value;
      resizeComposerTextarea();
      syncComposerActionBtn();
    };
    textarea.addEventListener('input', syncDraftAndComposerAction);
    textarea.addEventListener('compositionend', syncDraftAndComposerAction);
    comp.addEventListener('gcb:composer-images-change', (e) => {
      const count = (e as CustomEvent<{ count?: number }>).detail?.count;
      attachedImageCount = typeof count === 'number' ? Math.max(0, count) : 0;
      syncComposerActionBtn();
    });
    comp.addEventListener('gcb:composer-voice-change', (e) => {
      const detail = (e as CustomEvent<{ dictating?: boolean; hasInterim?: boolean }>).detail;
      voiceDictating = Boolean(detail?.dictating);
      voiceHasInterim = Boolean(detail?.hasInterim);
      syncComposerActionBtn();
    });
    textarea.addEventListener('keydown', (e) => {
      // CRITICAL: Guard against Chinese/Japanese IME composition Enter!
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        if (isActiveRun && (e.ctrlKey || e.metaKey)) {
          void handleSubmitComposer(followUpBehavior === 'queue' ? 'steer' : 'queue');
        } else {
          void handleSubmitComposer();
        }
      }
    });

    const compBar = el('div', 'wb-composer-bar');
    const compLeft = el('div', 'wb-composer-left');

    const currentModeMeta = getComposerModeOption(currentMode);
    const modePill = el(
      'button',
      `wb-mode-pill is-${currentMode} ${modeMenuOpen ? 'open' : ''} ${modePending ? 'gcb-ux-pending' : ''}`.trim(),
    ) as HTMLButtonElement;
    modePill.type = 'button';
    modePill.dataset.testid = 'wb-mode-picker-btn';
    modePill.dataset.mode = currentMode;
    modePill.setAttribute('aria-haspopup', 'menu');
    modePill.setAttribute('aria-expanded', String(modeMenuOpen));
    modePill.setAttribute('aria-label', `当前模式：${currentModeMeta.label}`);
    modePill.title = `${currentModeMeta.label} 模式 — ${currentModeMeta.description}`;
    modePill.append(
      createWorkbenchIcon(currentModeMeta.icon, 'wb-svg-icon wb-mode-pill-icon'),
      el('span', 'wb-mode-pill-label', currentModeMeta.label),
      createWorkbenchIcon('chevron-down', 'wb-svg-icon wb-mode-pill-chevron'),
    );
    modePill.addEventListener('click', (e) => {
      e.stopPropagation();
      if (modeMenuOpen && modePopoverEl) {
        closeModePopover();
      } else {
        closeApprovalPopover();
        closeHandoffPopover();
        closeQueueMoreMenu();
        closeSidebarMenu();
        modeMenuOpen = true;
        renderModePopover(modePill);
      }
    });

    const policyMeta = getApprovalPolicyMeta(currentApprovalPolicy);
    const approvalPill = el(
      'button',
      `wb-approval-pill is-${currentApprovalPolicy} ${approvalMenuOpen ? 'open' : ''}`.trim(),
    ) as HTMLButtonElement;
    approvalPill.type = 'button';
    approvalPill.dataset.testid = 'wb-approval-policy-btn';
    approvalPill.setAttribute('aria-haspopup', 'menu');
    approvalPill.setAttribute('aria-expanded', String(approvalMenuOpen));
    approvalPill.title = `操作审批方式：${policyMeta.label} — ${policyMeta.description}`;
    const pillIcon = createWorkbenchIcon(
      iconForApprovalPolicy(currentApprovalPolicy),
      'wb-svg-icon wb-approval-pill-icon',
    );
    const pillLabel = el('span', 'wb-approval-pill-label', policyMeta.shortLabel);
    const pillChevron = el('span', 'wb-approval-pill-chevron', '▾');
    pillChevron.setAttribute('aria-hidden', 'true');
    approvalPill.append(pillIcon, pillLabel, pillChevron);
    approvalPill.addEventListener('click', (e) => {
      e.stopPropagation();
      if (approvalMenuOpen && approvalPopoverEl) {
        closeApprovalPopover();
      } else {
        closeModePopover();
        closeHandoffPopover();
        closeQueueMoreMenu();
        closeSidebarMenu();
        approvalMenuOpen = true;
        renderApprovalPopover(approvalPill);
      }
    });

    const autoLabel = el('label', 'wb-muted');
    autoLabel.style.display = 'inline-flex';
    autoLabel.style.alignItems = 'center';
    autoLabel.style.gap = '4px';
    autoLabel.style.cursor = 'pointer';
    const autoBox = document.createElement('input');
    autoBox.type = 'checkbox';
    autoBox.checked = Boolean(state?.preferences.autoSend);
    autoBox.addEventListener('change', () => {
      void controller.updatePreferences({ autoSend: autoBox.checked });
    });
    autoLabel.append(autoBox, el('span', undefined, '自动续轮'));

    compLeft.append(modePill, approvalPill, autoLabel);

    const compRight = el('div', 'wb-composer-right');
    const submitBtn = el('button', 'wb-btn wb-btn-primary wb-composer-action-btn') as HTMLButtonElement;
    submitBtn.type = 'button';
    submitBtn.dataset.testid = 'wb-composer-submit';
    let currentActionIcon: 'send' | 'stop' | null = null;
    function setActionIcon(kind: 'send' | 'stop'): void {
      if (currentActionIcon === kind) return;
      currentActionIcon = kind;
      submitBtn.replaceChildren(
        createWorkbenchIcon(
          kind === 'stop' ? 'stop-square' : 'arrow-up',
          'wb-svg-icon wb-composer-action-icon',
        ),
      );
    }
    function syncComposerActionBtn(): void {
      const hasInput = draftText.trim().length > 0 || attachedImageCount > 0 || voiceHasInterim;
      const pendingCls = submitBtn.classList.contains('gcb-ux-pending') ? ' gcb-ux-pending' : '';
      if (isActiveRun && !hasInput && !voiceDictating && activeRunSubmitInFlight === 0) {
        submitBtn.hidden = false;
        submitBtn.className = `wb-btn wb-btn-danger wb-composer-action-btn is-stop${pendingCls}`;
        setActionIcon('stop');
        submitBtn.title = '停止当前任务';
        submitBtn.setAttribute('aria-label', '停止当前任务');
        submitBtn.dataset.composerAction = 'stop';
      } else if (isActiveRun) {
        submitBtn.hidden = false;
        submitBtn.className = `wb-btn wb-btn-primary wb-composer-action-btn is-send${pendingCls}`;
        setActionIcon('send');
        submitBtn.title =
          followUpBehavior === 'queue'
            ? '发送（按首选项加入排队，当前任务完成后自动发送；Ctrl+Enter 直接插队）'
            : '发送（按首选项直接插队纠偏，优先注入当前任务；Ctrl+Enter 加入排队）';
        submitBtn.setAttribute(
          'aria-label',
          followUpBehavior === 'queue' ? '发送（加入排队）' : '发送（直接插队）',
        );
        submitBtn.dataset.composerAction = 'submit';
      } else {
        const isExternalIdle = Boolean(
          !isContinuableThread && state?.activeTabGemini?.isExternalConversation,
        );
        const idleLabel = isContinuableThread ? '继续对话' : '发送任务';
        const shouldHide = !hasInput && !voiceDictating;
        submitBtn.hidden = shouldHide;
        submitBtn.className = `wb-btn wb-btn-primary wb-composer-action-btn is-send${shouldHide ? ' is-hidden' : ''}${pendingCls}`;
        setActionIcon('send');
        submitBtn.title = isContinuableThread
          ? '继续当前对话（Enter）'
          : isExternalIdle
            ? '发送任务（将新开工作台会话标签页，不影响当前外部会话）（Enter）'
            : '发送任务（Enter）';
        submitBtn.setAttribute('aria-label', idleLabel);
        submitBtn.dataset.composerAction = 'submit';
      }
    }
    syncComposerActionBtn();
    submitBtn.addEventListener('click', () => {
      if (submitBtn.dataset.composerAction === 'stop') {
        void Promise.resolve(controller.stop()).catch((err) =>
          showToast(err instanceof Error ? err.message : String(err)),
        );
        return;
      }
      void handleSubmitComposer();
    });
    compRight.appendChild(submitBtn);

    compBar.append(compLeft, compRight);
    comp.append(textarea, compBar);
    nextCompChildren.push(comp);
    compWrap.replaceChildren(...nextCompChildren);
    persistentTextareaEl = textarea;
    persistentComposerActionSync = syncComposerActionBtn;
    persistentComposerResize = resizeComposerTextarea;
    lastComposerSignature = composerSignature;
    resizeComposerTextarea();
    } else {
      if (persistentTextareaEl && persistentTextareaEl.value !== draftText) {
        persistentTextareaEl.value = draftText;
        persistentComposerResize?.();
      }
      persistentComposerActionSync?.();
    }

    // ================= RIGHT CONTEXT INSPECTOR =================
    const fleetCount = subagents.length + bgJobs.length;
    const rightHeaderSignature = JSON.stringify({
      showRight,
      rightTab,
      modifiedCount: cp?.modifiedFiles.length ?? 0,
      fleetCount,
      activeMcpToolCount,
    });
    const shouldRebuildRightHeader =
      layoutFreshlyMounted ||
      !persistentRightTabsEl ||
      rightHeaderSignature !== lastRightHeaderSignature;
    let rTabs = persistentRightTabsEl;
    if (shouldRebuildRightHeader) {
      const prevRightTabsScrollLeft = rTabs ? rTabs.scrollLeft : 0;
      const nextHeaderNodes: HTMLElement[] = [];
      if (showRight) {
        nextHeaderNodes.push(createToggleRightBtn(false));
      }
      const nextTabs = el('div', 'wb-right-tabs');
      for (const t of [
        { id: 'fleet', label: fleetCount > 0 ? `任务 (${fleetCount})` : '任务' },
        { id: 'terminal', label: '终端与调用' },
        { id: 'diff', label: `Diff (${cp?.modifiedFiles.length ?? 0})` },
        { id: 'mcp', label: activeMcpToolCount > 0 ? `MCP (${activeMcpToolCount})` : 'MCP' },
        { id: 'progress', label: '配置项' },
      ] as const) {
        const tb = el('button', `wb-rtab ${rightTab === t.id ? 'active' : ''}`.trim(), t.label);
        tb.type = 'button';
        tb.dataset.testid = `wb-rtab-${t.id}`;
        tb.addEventListener('click', () => {
          setRightTabPersisted(t.id);
          render();
        });
        nextTabs.appendChild(tb);
      }
      nextHeaderNodes.push(nextTabs);
      rHeader.replaceChildren(...nextHeaderNodes);
      rTabs = nextTabs;
      persistentRightTabsEl = nextTabs;
      lastRightHeaderSignature = rightHeaderSignature;
      if (prevRightTabsScrollLeft > 0) {
        nextTabs.scrollLeft = prevRightTabsScrollLeft;
      }
      const activeRightTabEl = nextTabs.querySelector('.wb-rtab.active') as HTMLElement | null;
      if (activeRightTabEl && nextTabs.clientWidth > 0) {
        const tabsRect = nextTabs.getBoundingClientRect();
        const tabRect = activeRightTabEl.getBoundingClientRect();
        if (tabsRect.width > 0 && tabRect.width > 0) {
          if (tabRect.left < tabsRect.left) {
            nextTabs.scrollLeft = Math.max(0, nextTabs.scrollLeft - (tabsRect.left - tabRect.left) - 8);
          } else if (tabRect.right > tabsRect.right) {
            nextTabs.scrollLeft += tabRect.right - tabsRect.right + 8;
          }
        }
      }
    }

    if (
      rightTab === 'fleet' &&
      selectedSubagentId &&
      !subagents.some((s) => s.subagentId === selectedSubagentId)
    ) {
      selectedSubagentId = null;
    }
    const rightBodyViewKey =
      rightTab === 'fleet' ? `fleet:${selectedSubagentId ?? ''}` : rightTab;
    rBody.dataset.rightTab = rightTab;
    rBody.dataset.rightViewKey = rightBodyViewKey;

    let rightBodyRebuilt = false;
    if (!showRight && rightTab !== 'progress') {
      // Skip building expensive Diff/Logs/Fleet/MCP DOM while the right inspector is collapsed!
      if (lastRightBodyViewKey !== null && lastRightBodyViewKey !== rightBodyViewKey) {
        rBody.scrollTop = 0;
        rBody.scrollLeft = 0;
      }
      if (rBody.childNodes.length > 0) {
        rBody.replaceChildren();
      }
      lastRightBodySignature = null;
      lastRightBodyViewKey = rightBodyViewKey;
    } else {
      const reversedLogs = [...(cp?.logs ?? [])].reverse();
      let rightBodySignature = '';
      if (rightTab === 'diff') {
        const diffLogs = reversedLogs.filter((l) => Boolean(l.diff));
        rightBodySignature = hashStringFast(
          [
            'diff',
            (cp?.modifiedFiles ?? []).join('\u001f'),
            ...diffLogs.map(
              (dl) =>
                `${dl.id}:${dl.round}:${dl.subagentId ?? ''}:${(dl.targetPaths ?? []).join(',')}:${dl.summary}:${hashStringFast(dl.diff!)}`,
            ),
          ].join('\u001e'),
        );
      } else if (rightTab === 'fleet') {
        rightBodySignature = hashStringFast(
          JSON.stringify({
            tab: 'fleet',
            selectedSubagentId,
            subagents,
            bgJobs,
            pool: cp?.workerPoolStatus ?? null,
            maxWorkers: state?.preferences.maxConcurrentWorkers ?? null,
            aiTimeoutMs: state?.preferences.aiTimeoutMs ?? null,
            aiTimeoutMaxRetries: state?.preferences.aiTimeoutMaxRetries ?? null,
            caps: [
              Boolean(controller.stopSubagent),
              Boolean(controller.steerSubagent),
              Boolean(controller.applySubagentWorktree),
              Boolean(controller.discardSubagentWorktree),
              Boolean(controller.stopBackgroundJob),
              Boolean(controller.switchConversation),
            ],
          }),
        );
      } else if (rightTab === 'mcp') {
        rightBodySignature = hashStringFast(
          JSON.stringify({
            tab: 'mcp',
            hub: state?.mcpHub ?? null,
            candidates: state?.mcpImportCandidates ?? [],
            wsId:
              cp?.binding.workspaceId ??
              state?.preferences.selectedWorkspaceId ??
              state?.workspaces[0]?.workspaceId ??
              null,
            showMcpAddForm,
            expanded: Array.from(expandedMcpServers).sort(),
          }),
        );
      } else if (rightTab === 'terminal') {
        const toolLogs = reversedLogs.filter((l) => l.toolName || l.kind === 'tool' || l.kind === 'error');
        const activeLog = toolLogs.length > 0 ? (toolLogs[selectedLogIdx ?? 0] ?? toolLogs[0]!) : null;
        rightBodySignature = activeLog
          ? hashStringFast(
              [
                'terminal',
                String(toolLogs.length),
                String(selectedLogIdx ?? 0),
                activeLog.id,
                String(activeLog.round),
                activeLog.toolName ?? activeLog.kind,
                String(activeLog.durationMs ?? ''),
                activeLog.compactionLabel ?? '',
                activeLog.commandLine ? hashStringFast(activeLog.commandLine) : '',
                activeLog.stdout ? hashStringFast(activeLog.stdout) : '',
                activeLog.stderr ? hashStringFast(activeLog.stderr) : '',
                activeLog.rawOutputJson ? hashStringFast(activeLog.rawOutputJson) : '',
              ].join('\u001e'),
            )
          : 'terminal:empty';
      } else {
        rightBodySignature = hashStringFast(
          JSON.stringify({
            tab: 'progress',
            followUpBehavior,
            workbenchModeScope: normalizeWorkbenchModeScope(state?.preferences.workbenchModeScope),
            compactNativePageHistory: state?.preferences.compactNativePageHistory !== false,
            currentApprovalPolicy,
            bootstrapIncludeLessonDisciplineRule:
              state?.preferences.bootstrapIncludeLessonDisciplineRule !== false,
            bootstrapIncludeGlobalLessons:
              state?.preferences.bootstrapIncludeGlobalLessons !== false,
            outFilter,
            feedback: feedback ? [feedback.activityLine, feedback.nextActionHint] : null,
            compactionText,
            platform: cp?.platform ?? currentPlatform,
            canFailover: Boolean(controller.failoverPlatform),
            canUpdateFilter: Boolean(controller.updateOutputFilter),
          }),
        );
      }

      const viewKeyChanged =
        lastRightBodyViewKey !== null && lastRightBodyViewKey !== rightBodyViewKey;
      const shouldRebuildRightBody =
        layoutFreshlyMounted || viewKeyChanged || rightBodySignature !== lastRightBodySignature;

      if (shouldRebuildRightBody) {
        rightBodyRebuilt = true;
        const preserveRightScroll = !viewKeyChanged && lastRightBodyViewKey === rightBodyViewKey;
        const prevRightBodyScrollTop = preserveRightScroll ? rBody.scrollTop : 0;
        const prevRightBodyScrollLeft = preserveRightScroll ? rBody.scrollLeft : 0;
        const prevRightInnerScrolls = preserveRightScroll
          ? Array.from(
              rBody.querySelectorAll<HTMLElement>('.wb-diff-box, .wb-subagent-log-list, .wb-pre'),
            ).map((node) => ({ top: node.scrollTop, left: node.scrollLeft }))
          : [];

        const nextBodyFrag = document.createDocumentFragment();
        const nextBodyTarget = el('div');

        if (rightTab === 'diff') {
          const diffLogs = reversedLogs.filter((l) => Boolean(l.diff));
          const headRow = el('div', 'wb-row');
          headRow.appendChild(el('strong', undefined, `已修改文件 (${cp?.modifiedFiles.length ?? 0})`));
          if (cp && cp.modifiedFiles.length > 0) {
            const undoBtn = el('button', 'wb-btn wb-btn-danger', '回滚最近修改');
            undoBtn.dataset.testid = 'wb-btn-rollback';
            undoBtn.addEventListener('click', () => {
              void controller
                .restoreLatestCheckpoint()
                .then((files) => showToast(`已安全回滚 ${files.length} 个文件至修改前快照。`))
                .catch((err) => showToast(`回滚失败：${err instanceof Error ? err.message : String(err)}`));
            });
            headRow.appendChild(undoBtn);
          }
          nextBodyTarget.appendChild(headRow);

          if (diffLogs.length === 0) {
            nextBodyTarget.appendChild(el('div', 'wb-muted', '当前会话尚未产生代码变更 Diff。'));
          } else {
            for (const dl of diffLogs) {
              const prefix = dl.subagentId ? `@${dl.subagentId} · ` : '';
              nextBodyTarget.appendChild(
                el('div', 'wb-muted', `${prefix}R${dl.round} · ${dl.targetPaths?.join(', ') || dl.summary}`),
              );
              renderDiffLines(nextBodyTarget, dl.diff!);
            }
          }
        } else if (rightTab === 'fleet') {
          renderFleetInspector(nextBodyTarget, subagents, bgJobs);
        } else if (rightTab === 'mcp') {
          renderMcpInspector(nextBodyTarget);
        } else if (rightTab === 'terminal') {
          const toolLogs = reversedLogs.filter((l) => l.toolName || l.kind === 'tool' || l.kind === 'error');
          if (toolLogs.length === 0) {
            nextBodyTarget.appendChild(el('div', 'wb-muted', '暂无工具与命令调用输出。'));
          } else {
            const activeLog = toolLogs[selectedLogIdx ?? 0] ?? toolLogs[0]!;
            const termHead = el('div', 'wb-row');
            termHead.appendChild(
              el(
                'span',
                undefined,
                `R${activeLog.round} · ${activeLog.toolName ?? activeLog.kind.toUpperCase()} (${formatDurationMs(activeLog.durationMs)})`,
              ),
            );
            if (activeLog.compactionLabel) {
              termHead.appendChild(el('span', 'wb-role-tag', `AI 回传已降噪 · ${activeLog.compactionLabel}`));
            }
            nextBodyTarget.appendChild(termHead);
            if (activeLog.commandLine) {
              nextBodyTarget.appendChild(el('pre', 'wb-pre', `$ ${activeLog.commandLine}`));
            }
            if (activeLog.stdout) {
              nextBodyTarget.append(
                el('div', 'wb-muted', 'STDOUT（本地完整缓冲）'),
                el('pre', 'wb-pre', activeLog.stdout),
              );
            }
            if (activeLog.stderr) {
              nextBodyTarget.append(
                el('div', 'wb-muted', 'STDERR（本地完整缓冲）'),
                el('pre', 'wb-pre', activeLog.stderr),
              );
            }
            if (!activeLog.stdout && !activeLog.stderr && activeLog.rawOutputJson) {
              nextBodyTarget.append(el('div', 'wb-muted', '返回结果'), el('pre', 'wb-pre', activeLog.rawOutputJson));
            }
          }
        } else {
          // Codex-style Composer & Approval Behavior Preferences Card
          const composerPrefCard = el('div', 'wb-fleet-card');
          composerPrefCard.dataset.testid = 'wb-composer-settings-card';
          composerPrefCard.appendChild(el('strong', undefined, '对话与显示习惯'));

          const followRow = el('div', 'wb-pref-row');
          const followInfo = el('div', 'wb-pref-info');
          followInfo.append(
            el('div', 'wb-pref-title', 'AI 正在干活时发新消息'),
            el(
              'div',
              'wb-muted',
              '默认先排队等它做完，还是直接插队补充要求。按 Ctrl+↵ 可临时使用另一种方式。',
            ),
          );
          const followSeg = el('div', 'wb-mode-seg');
          for (const opt of [
            { id: 'queue', label: '排队' },
            { id: 'steer', label: '插队' },
          ] as const) {
            const fb = el(
              'button',
              `wb-mode-btn ${followUpBehavior === opt.id ? 'active' : ''}`.trim(),
              opt.label,
            ) as HTMLButtonElement;
            fb.type = 'button';
            fb.dataset.testid = `wb-pref-followup-${opt.id}`;
            fb.addEventListener('click', () => {
              void controller.updatePreferences({ followUpBehavior: opt.id });
            });
            followSeg.appendChild(fb);
          }
          followRow.append(followInfo, followSeg);
          composerPrefCard.appendChild(followRow);

          const policyRow = el('div', 'wb-pref-row');
          const policyInfo = el('div', 'wb-pref-info');
          policyInfo.append(
            el('div', 'wb-pref-title', '操作前确认方式'),
            el('div', 'wb-muted', getApprovalPolicyMeta(currentApprovalPolicy).description),
          );
          const policySeg = el('div', 'wb-mode-seg');
          for (const opt of APPROVAL_POLICY_OPTIONS) {
            const pb = el(
              'button',
              `wb-mode-btn ${currentApprovalPolicy === opt.id ? 'active' : ''} ${opt.danger ? 'is-danger' : ''}`.trim(),
              opt.shortLabel,
            ) as HTMLButtonElement;
            pb.type = 'button';
            pb.dataset.testid = `wb-pref-approval-${opt.id}`;
            pb.addEventListener('click', () => selectApprovalPolicy(opt.id));
            policySeg.appendChild(pb);
          }
          policyRow.append(policyInfo, policySeg);
          composerPrefCard.appendChild(policyRow);

          const workbenchModeScope = normalizeWorkbenchModeScope(
            state?.preferences.workbenchModeScope,
          );
          const wbScopeRow = el('div', 'wb-pref-row');
          const wbScopeInfo = el('div', 'wb-pref-info');
          wbScopeInfo.append(
            el('div', 'wb-pref-title', '工作台布局记忆（全屏 / 分屏 / 收起）'),
            el(
              'div',
              'wb-muted',
              workbenchModeScope === 'shared'
                ? '所有对话共用同一套布局，改一次其余对话同步生效。'
                : '每个对话各自记住展开、分屏或收起状态，互不影响。',
            ),
          );
          const wbScopeSeg = el('div', 'wb-mode-seg');
          for (const opt of [
            { id: 'per_conversation', label: '每个单独记住' },
            { id: 'shared', label: '全部保持一致' },
          ] as const) {
            const sb = el(
              'button',
              `wb-mode-btn ${workbenchModeScope === opt.id ? 'active' : ''}`.trim(),
              opt.label,
            ) as HTMLButtonElement;
            sb.type = 'button';
            sb.dataset.testid = `wb-pref-workbench-scope-${opt.id}`;
            sb.addEventListener('click', () => {
              void controller
                .updatePreferences({ workbenchModeScope: opt.id })
                .then(() =>
                  showToast(
                    opt.id === 'shared'
                      ? '工作台布局已切换为：所有对话保持一致。'
                      : '工作台布局已切换为：每个对话单独记住。',
                  ),
                )
                .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
            });
            wbScopeSeg.appendChild(sb);
          }
          wbScopeRow.append(wbScopeInfo, wbScopeSeg);
          composerPrefCard.appendChild(wbScopeRow);

          const compactNativePageHistory = state?.preferences.compactNativePageHistory !== false;
          const nativeDisplayRow = el('div', 'wb-pref-row');
          const nativeDisplayInfo = el('div', 'wb-pref-info');
          nativeDisplayInfo.append(
            el('div', 'wb-pref-title', `${currentPlatformShort} 原生页面显示`),
            el(
              'div',
              'wb-muted',
              compactNativePageHistory
                ? '已开启精简折叠：自动把历史工具记录折叠成小标签，页面更清爽。'
                : `已关闭折叠：保持 ${currentPlatformShort} 原始页面显示效果，不做折叠处理。`,
            ),
          );
          const nativeDisplaySeg = el('div', 'wb-mode-seg');
          for (const opt of [
            { enabled: true, id: 'on', label: '精简折叠' },
            { enabled: false, id: 'off', label: '保持原样' },
          ] as const) {
            const nb = el(
              'button',
              `wb-mode-btn ${compactNativePageHistory === opt.enabled ? 'active' : ''}`.trim(),
              opt.label,
            ) as HTMLButtonElement;
            nb.type = 'button';
            nb.dataset.testid = `wb-pref-native-compact-${opt.id}`;
            nb.addEventListener('click', () => {
              void controller
                .updatePreferences({ compactNativePageHistory: opt.enabled })
                .then(() =>
                  showToast(
                    opt.enabled
                      ? `已开启 ${currentPlatformShort} 原生页面精简折叠。`
                      : `已关闭折叠，恢复 ${currentPlatformShort} 原始页面显示效果。`,
                  ),
                )
                .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
            });
            nativeDisplaySeg.appendChild(nb);
          }
          nativeDisplayRow.append(nativeDisplayInfo, nativeDisplaySeg);
          composerPrefCard.appendChild(nativeDisplayRow);
          nextBodyTarget.appendChild(composerPrefCard);

          // Agent Lessons & Protocol Discipline Rule Card
          const lessonPrefCard = el('div', 'wb-fleet-card');
          lessonPrefCard.dataset.testid = 'wb-lessons-settings-card';
          lessonPrefCard.appendChild(el('strong', undefined, '自动记录排错经验'));

          const lessonRuleEnabled =
            state?.preferences.bootstrapIncludeLessonDisciplineRule !== false;
          const globalLessonsPreloadEnabled =
            state?.preferences.bootstrapIncludeGlobalLessons !== false;

          const lessonRuleLabel = el('label', 'wb-subagent-row-title-wrap');
          lessonRuleLabel.style.cursor = 'pointer';
          const lessonRuleChk = document.createElement('input');
          lessonRuleChk.type = 'checkbox';
          lessonRuleChk.dataset.testid = 'wb-toggle-lesson-discipline';
          lessonRuleChk.checked = lessonRuleEnabled;
          lessonRuleChk.addEventListener('change', () => {
            void controller
              .updatePreferences({ bootstrapIncludeLessonDisciplineRule: lessonRuleChk.checked })
              .then(() =>
                showToast(
                  lessonRuleChk.checked
                    ? '已开启：排错后提醒 AI 记录经验（新对话生效）。'
                    : '已关闭排错经验提醒。',
                ),
              )
              .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
          });
          lessonRuleLabel.append(
            lessonRuleChk,
            el(
              'span',
              undefined,
              '解决报错后提醒 AI 记录经验（下次遇到同类问题自动避坑）',
            ),
          );
          lessonPrefCard.appendChild(lessonRuleLabel);

          const globalLessonsLabel = el('label', 'wb-subagent-row-title-wrap');
          globalLessonsLabel.style.cursor = 'pointer';
          const globalLessonsChk = document.createElement('input');
          globalLessonsChk.type = 'checkbox';
          globalLessonsChk.dataset.testid = 'wb-toggle-global-lessons';
          globalLessonsChk.checked = globalLessonsPreloadEnabled;
          globalLessonsChk.addEventListener('change', () => {
            void controller
              .updatePreferences({ bootstrapIncludeGlobalLessons: globalLessonsChk.checked })
              .then(() =>
                showToast(
                  globalLessonsChk.checked
                    ? '已开启：新对话自动带上个人经验库。'
                    : '已关闭自动带上个人经验库。',
                ),
              )
              .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
          });
          globalLessonsLabel.append(
            globalLessonsChk,
            el('span', undefined, '新对话自动带上个人经验库（~/.gcb/lessons/AGENTS.md）'),
          );
          lessonPrefCard.appendChild(globalLessonsLabel);

          lessonPrefCard.appendChild(
            el(
              'div',
              'wb-muted',
              '开启后，即使你还没建过经验笔记，AI 也会在帮你修好棘手问题后主动建议记下来。',
            ),
          );
          nextBodyTarget.appendChild(lessonPrefCard);

          // V5 Output Compaction & RTK Governance Card
          const filterCard = el('div', 'wb-fleet-card');
          filterCard.dataset.testid = 'wb-output-filter-card';
          filterCard.appendChild(el('strong', undefined, '自动精简冗长日志（省流量、防卡顿）'));

          const builtinEnabled = outFilter?.enableBuiltinCompactor ?? true;
          const rtkEnabled = outFilter?.enableRtk ?? true;
          const rtkAvailable = outFilter?.rtk.available ?? false;

          const builtinLabel = el('label', 'wb-subagent-row-title-wrap');
          builtinLabel.style.cursor = 'pointer';
          const builtinChk = document.createElement('input');
          builtinChk.type = 'checkbox';
          builtinChk.dataset.testid = 'wb-toggle-builtin-compactor';
          builtinChk.checked = builtinEnabled;
          builtinChk.disabled = !controller.updateOutputFilter;
          builtinChk.addEventListener('change', () => {
            void controller
              .updateOutputFilter?.({ enableBuiltinCompactor: builtinChk.checked })
              .then(() =>
                showToast(
                  builtinChk.checked ? '已开启日志自动精简。' : '已关闭日志自动精简。',
                ),
              )
              .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
          });
          builtinLabel.append(
            builtinChk,
            el('span', undefined, '自动折叠刷屏日志（清理乱码和重复成功提示，完整日志仍保留在本地 .gcb/logs）'),
          );
          filterCard.appendChild(builtinLabel);

          const rtkLabel = el('label', 'wb-subagent-row-title-wrap');
          rtkLabel.style.cursor = 'pointer';
          const rtkChk = document.createElement('input');
          rtkChk.type = 'checkbox';
          rtkChk.dataset.testid = 'wb-toggle-rtk';
          rtkChk.checked = rtkEnabled;
          rtkChk.disabled = !controller.updateOutputFilter;
          rtkChk.addEventListener('change', () => {
            void controller
              .updateOutputFilter?.({ enableRtk: rtkChk.checked })
              .then(() =>
                showToast(rtkChk.checked ? '已开启本机 RTK 输出压缩。' : '已关闭本机 RTK 输出压缩。'),
              )
              .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
          });
          rtkLabel.append(rtkChk, el('span', undefined, '使用本机 RTK 工具进一步压缩命令输出（仅限安全的查看和测试命令）'));
          filterCard.appendChild(rtkLabel);

          filterCard.appendChild(
            el(
              'div',
              'wb-muted',
              rtkAvailable
                ? `● 已检测到本机 RTK (${outFilter?.rtk.version || outFilter?.rtk.binaryPath || 'rtk'})`
                : '○ 未安装本机 RTK（不用担心，内置日志精简已自动生效）',
            ),
          );
          nextBodyTarget.appendChild(filterCard);

          // Session Progress & Dual-Platform Hot-Standby Handoff Card
          const handoffCard = el('div', 'wb-fleet-card');
          handoffCard.appendChild(el('strong', undefined, '当前进度与切换平台'));
          if (feedback) {
            handoffCard.appendChild(el('div', 'wb-muted', feedback.activityLine));
            handoffCard.appendChild(el('div', 'wb-muted', feedback.nextActionHint));
          }

          const handoffActions = el('div', 'wb-composer-left');
          handoffActions.style.flexWrap = 'wrap';
          const compactBtn = el('button', 'wb-btn wb-btn-primary', '整理当前进度，方便新开对话继续');
          compactBtn.type = 'button';
          compactBtn.addEventListener('click', () => {
            draftText = '/compact';
            void handleSubmitComposer();
          });
          handoffActions.appendChild(compactBtn);

          if (controller.failoverPlatform) {
            const curPlat = cp?.platform ?? currentPlatform ?? DEFAULT_WEB_MODEL_PLATFORM;
            const altDesc = listPlatformDescriptors().find((d) => d.id !== curPlat) ?? null;
            if (altDesc) {
              const migrateBtn = el('button', 'wb-btn', `带着进度切换到 ${altDesc.displayName} →`);
              migrateBtn.type = 'button';
              migrateBtn.dataset.testid = 'wb-progress-failover-btn';
              migrateBtn.addEventListener('click', () => {
                void handleFailoverTo(altDesc.id);
              });
              handoffActions.appendChild(migrateBtn);
            }
          }

          handoffCard.appendChild(handoffActions);
          if (compactionText) {
            handoffCard.appendChild(el('pre', 'wb-pre', compactionText));
          }
          nextBodyTarget.appendChild(handoffCard);

          // System Setup & Activity Audit Console Card (moved out of left sidebar footer for a cleaner workbench)
          const toolsCard = el('div', 'wb-fleet-card');
          toolsCard.dataset.testid = 'wb-system-tools-card';
          toolsCard.appendChild(el('strong', undefined, '更多设置与操作记录'));
          toolsCard.appendChild(
            el(
              'div',
              'wb-muted',
              '打开完整设置页管理本地助手和代码文件夹，或查看历史操作与代码修改记录。',
            ),
          );
          const toolsActions = el('div', 'wb-row');
          const setupNavBtn = el('button', 'wb-btn', '完整设置');
          setupNavBtn.type = 'button';
          setupNavBtn.dataset.testid = 'wb-btn-open-setup';
          setupNavBtn.addEventListener('click', () => void controller.openSetupPage());
          const actNavBtn = el('button', 'wb-btn', '操作记录 ↗');
          actNavBtn.type = 'button';
          actNavBtn.dataset.testid = 'wb-btn-open-activity';
          actNavBtn.addEventListener('click', () => void controller.openActivityPage());
          toolsActions.append(setupNavBtn, actNavBtn);
          toolsCard.appendChild(toolsActions);
          nextBodyTarget.appendChild(toolsCard);
        }

        while (nextBodyTarget.firstChild) {
          nextBodyFrag.appendChild(nextBodyTarget.firstChild);
        }
        rBody.replaceChildren(nextBodyFrag);
        lastRightBodySignature = rightBodySignature;
        lastRightBodyViewKey = rightBodyViewKey;

        if (viewKeyChanged) {
          rBody.scrollTop = 0;
          rBody.scrollLeft = 0;
        } else if (preserveRightScroll) {
          if (prevRightBodyScrollTop > 0) {
            rBody.scrollTop = prevRightBodyScrollTop;
          }
          if (prevRightBodyScrollLeft > 0) {
            rBody.scrollLeft = prevRightBodyScrollLeft;
          }
          if (prevRightInnerScrolls.length > 0) {
            const nextInnerScrolls = Array.from(
              rBody.querySelectorAll<HTMLElement>('.wb-diff-box, .wb-subagent-log-list, .wb-pre'),
            );
            const count = Math.min(prevRightInnerScrolls.length, nextInnerScrolls.length);
            for (let i = 0; i < count; i += 1) {
              const saved = prevRightInnerScrolls[i]!;
              const target = nextInnerScrolls[i]!;
              if (saved.top > 0) target.scrollTop = saved.top;
              if (saved.left > 0) target.scrollLeft = saved.left;
            }
          }
        }
      }
    }

    if (isLeftOverlayActive) {
      if (!persistentLeftBackdropEl) {
        const leftBackdrop = el('div', 'wb-left-backdrop');
        leftBackdrop.dataset.testid = 'wb-left-backdrop';
        leftBackdrop.setAttribute('aria-hidden', 'true');
        leftBackdrop.addEventListener('click', () => {
          leftOverlayOpen = false;
          closeSidebarMenu();
          hideSessionTip();
          render();
        });
        persistentLeftBackdropEl = leftBackdrop;
      }
      if (persistentLeftBackdropEl.parentElement !== layout) {
        layout.insertBefore(persistentLeftBackdropEl, leftPane);
      }
    } else if (persistentLeftBackdropEl) {
      persistentLeftBackdropEl.remove();
      persistentLeftBackdropEl = null;
    }
    const paneWidthKey = `${showLeft ? 1 : 0}|${showRight ? 1 : 0}|${savedPaneWidths.leftWidthPx ?? ''}|${savedPaneWidths.rightWidthPx ?? ''}|${getViewportWidth()}`;
    if (layoutFreshlyMounted || paneWidthKey !== lastAppliedPaneWidthKey) {
      applyPaneWidths(layout);
      lastAppliedPaneWidthKey = paneWidthKey;
    }
    if (pendingFleetJump) {
      const jump = pendingFleetJump;
      pendingFleetJump = null;
      if (showRight && rightTab === 'fleet') {
        if (jump.target.kind === 'fleet_overview') {
          rBody.scrollTop = 0;
          activeFleetJumpLanding = null;
        } else {
          const targetEl = findFleetTargetElement(rBody, jump.target);
          if (targetEl) {
            scrollRightInspectorToElement(rBody, targetEl, jump.smooth);
            applyFleetHighlight(rBody, targetEl, fleetJumpTargetKey(jump.target));
            activeFleetJumpLanding = jump.smooth
              ? { target: jump.target, expiresAtMs: Date.now() + 550 }
              : null;
          } else {
            activeFleetJumpLanding = null;
          }
        }
      } else {
        activeFleetJumpLanding = null;
      }
    } else if (rightBodyRebuilt && rightTab === 'fleet' && activeFleetJumpLanding) {
      if (Date.now() < activeFleetJumpLanding.expiresAtMs) {
        const targetEl = findFleetTargetElement(rBody, activeFleetJumpLanding.target);
        if (targetEl) {
          scrollRightInspectorToElement(rBody, targetEl, false);
        }
      }
      activeFleetJumpLanding = null;
    }
    if (rebuiltSessList && prevSessScrollTop > 0) {
      rebuiltSessList.scrollTop = prevSessScrollTop;
    }

    if (toastMsg) {
      if (!persistentToastEl || persistentToastEl.parentElement !== root) {
        persistentToastEl = el('div', 'wb-toast', toastMsg);
        root.appendChild(persistentToastEl);
      } else {
        persistentToastEl.textContent = toastMsg;
      }
    } else if (persistentToastEl) {
      persistentToastEl.remove();
      persistentToastEl = null;
    }

    // Keep open floating popovers anchored cleanly when their anchor pane actually rebuilt
    if (modeMenuOpen) {
      const mBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-mode-picker-btn"]');
      if (mBtn) {
        if (shouldRebuildComposer || !modePopoverEl || !modePopoverEl.isConnected) {
          renderModePopover(mBtn);
        }
      } else {
        closeModePopover();
      }
    }
    if (approvalMenuOpen) {
      const aBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-approval-policy-btn"]');
      if (aBtn) {
        if (shouldRebuildComposer || !approvalPopoverEl || !approvalPopoverEl.isConnected) {
          renderApprovalPopover(aBtn);
        }
      } else {
        closeApprovalPopover();
      }
    }
    if (openQueueMenuId !== null) {
      const matchedItem = followUpQueue.find((q) => q.id === openQueueMenuId);
      const mBtn = matchedItem
        ? Array.from(
            root.querySelectorAll<HTMLButtonElement>('[data-testid="wb-queued-msg-more"]'),
          ).find((b) => b.dataset.queueId === matchedItem.id) ?? null
        : null;
      if (matchedItem && mBtn) {
        if (shouldRebuildComposer || !queueMenuPopoverEl || !queueMenuPopoverEl.isConnected) {
          renderQueueMoreMenu(matchedItem, mBtn);
        }
      } else {
        closeQueueMoreMenu();
      }
    }
    if (openSidebarMenu !== null) {
      let anchor: HTMLButtonElement | null = null;
      if (openSidebarMenu.kind === 'filter') {
        anchor = root.querySelector<HTMLButtonElement>('[data-testid="wb-sidebar-filter-btn"]');
      } else if (openSidebarMenu.kind === 'project') {
        const pk = openSidebarMenu.projectKey;
        anchor =
          Array.from(
            root.querySelectorAll<HTMLButtonElement>('[data-testid="wb-sidebar-project-more"]'),
          ).find((b) => b.dataset.projectKey === pk) ?? null;
      } else {
        const sk = openSidebarMenu.compositeKey;
        anchor =
          Array.from(
            root.querySelectorAll<HTMLButtonElement>('[data-testid="wb-sidebar-item-more"]'),
          ).find((b) => b.dataset.sessionKey === sk) ?? null;
      }
      if (anchor) {
        if (shouldRebuildLeftPane || !sidebarMenuPopoverEl || !sidebarMenuPopoverEl.isConnected) {
          renderSidebarMenuPopover(anchor);
        }
      } else {
        closeSidebarMenu();
      }
    }

    activeStreamEl = stream;
    activeScrollBtnEl = scrollBtn;

    // Smart Sticky Scroll: because `.wb-stream` is persistent and never detached across renders,
    // leave `scrollTop` completely untouched while the user is scrolled up reading history!
    if (stickyBottom) {
      if (layoutFreshlyMounted || sessionSwitched || streamMutated) {
        schedulePinStreamToBottom(stream, scrollBtn);
      }
    } else if (streamMutated) {
      const distAfter = stream.scrollHeight - stream.scrollTop - stream.clientHeight;
      if (distAfter < 48) {
        stickyBottom = true;
        schedulePinStreamToBottom(stream, scrollBtn);
      }
    }
    syncPinnedPrompt();

    // Restore active input focus & cursor ONLY if its pane actually rebuilt and detached it
    if (activeTestId && (!activeEl || !activeEl.isConnected)) {
      const restored = root.querySelector<HTMLInputElement | HTMLTextAreaElement>(
        `[data-testid="${activeTestId}"]`,
      );
      if (restored && document.activeElement !== restored) {
        restored.focus({ preventScroll: true });
        if (typeof selStart === 'number' && typeof selEnd === 'number') {
          try {
            restored.setSelectionRange(selStart, selEnd);
          } catch {
            // ignore
          }
        }
      }
    }
  }

  render();
  loadPaneWidthsAsync((loaded) => {
    if (hasLocalPaneWidthMutation || (wasConnected && !root.isConnected)) return;
    savedPaneWidths = loaded;
    const layout = root.querySelector<HTMLElement>('.wb-layout');
    if (layout) {
      applyPaneWidths(layout);
      if (stickyBottom) {
        pinStreamToBottom();
      }
    }
  });
  loadWorkbenchUiStateAsync((loaded) => {
    if (hasLocalUiStateMutation || (wasConnected && !root.isConnected)) return;
    persistedUi = { ...persistedUi, ...loaded };
    const bucket = activeLayoutBucket();
    if (bucket === 'split') {
      if (typeof persistedUi.splitShowLeft === 'boolean') showLeft = persistedUi.splitShowLeft;
      else if (typeof persistedUi.showLeft === 'boolean') showLeft = persistedUi.showLeft;
      if (typeof persistedUi.splitShowRight === 'boolean') showRight = persistedUi.splitShowRight;
      else if (typeof persistedUi.showRight === 'boolean') showRight = persistedUi.showRight;
    } else {
      if (typeof persistedUi.showLeft === 'boolean') showLeft = persistedUi.showLeft;
      if (typeof persistedUi.showRight === 'boolean') showRight = persistedUi.showRight;
    }
    if (persistedUi.rightTab) rightTab = persistedUi.rightTab;
    if (persistedUi.collapsedProjects) collapsedProjects = new Set(persistedUi.collapsedProjects);
    if (persistedUi.expandedMoreProjects) {
      expandedMoreProjects = new Set(persistedUi.expandedMoreProjects);
    }
    if (persistedUi.pinnedProjects) pinnedProjects = new Set(persistedUi.pinnedProjects);
    if (persistedUi.pinnedOverrides) pinnedOverrides = { ...persistedUi.pinnedOverrides };
    if (persistedUi.unreadOverrides) unreadOverrides = { ...persistedUi.unreadOverrides };
    if (persistedUi.archivedSessions) archivedSessions = new Set(persistedUi.archivedSessions);
    if (persistedUi.customTitles) customTitles = { ...persistedUi.customTitles };
    if (typeof persistedUi.showArchivedSessions === 'boolean') {
      showArchivedSessions = persistedUi.showArchivedSessions;
    }
    if (persistedUi.sidebarOrganize) sidebarOrganize = persistedUi.sidebarOrganize;
    if (persistedUi.sidebarSort) sidebarSort = persistedUi.sidebarSort;
    if (persistedUi.projectOrder) projectOrder = [...persistedUi.projectOrder];
    if (persistedUi.sessionOrder) sessionOrder = [...persistedUi.sessionOrder];
    if (persistedUi.projectSections) projectSections = [...persistedUi.projectSections];
    if (persistedUi.projectSectionMap) {
      projectSectionMap = { ...persistedUi.projectSectionMap };
    }
    if (typeof persistedUi.composerIntroPlaceholderUsed === 'boolean') {
      composerIntroPlaceholderUsed = persistedUi.composerIntroPlaceholderUsed;
    }
    render();
  });

  if (
    typeof chrome !== 'undefined' &&
    typeof chrome.storage?.onChanged?.addListener === 'function'
  ) {
    const onUiStorageChanged = (
      changes: Record<string, chrome.storage.StorageChange>,
      areaName: string,
    ): void => {
      if (wasConnected && !root.isConnected) {
        try {
          chrome.storage.onChanged.removeListener(onUiStorageChanged);
        } catch {
          // ignore
        }
        return;
      }
      if (areaName !== 'local' || !(WORKBENCH_UI_STATE_STORAGE_KEY in changes)) return;
      const nextRaw = changes[WORKBENCH_UI_STATE_STORAGE_KEY]?.newValue;
      if (!nextRaw) return;
      const parsed = parsePersistedWorkbenchUiState(nextRaw);
      let changed = false;
      if (parsed.customTitles) {
        const prevSig = JSON.stringify(customTitles);
        const nextSig = JSON.stringify(parsed.customTitles);
        if (prevSig !== nextSig) {
          customTitles = { ...parsed.customTitles };
          persistedUi = { ...persistedUi, customTitles: { ...customTitles } };
          changed = true;
        }
      }
      if (parsed.pinnedOverrides) {
        const prevSig = JSON.stringify(pinnedOverrides);
        const nextSig = JSON.stringify(parsed.pinnedOverrides);
        if (prevSig !== nextSig) {
          pinnedOverrides = { ...parsed.pinnedOverrides };
          persistedUi = { ...persistedUi, pinnedOverrides: { ...pinnedOverrides } };
          changed = true;
        }
      }
      if (parsed.unreadOverrides) {
        const prevSig = JSON.stringify(unreadOverrides);
        const nextSig = JSON.stringify(parsed.unreadOverrides);
        if (prevSig !== nextSig) {
          unreadOverrides = { ...parsed.unreadOverrides };
          persistedUi = { ...persistedUi, unreadOverrides: { ...unreadOverrides } };
          changed = true;
        }
      }
      if (parsed.archivedSessions) {
        const prevArr = Array.from(archivedSessions).sort();
        const nextArr = [...parsed.archivedSessions].sort();
        if (JSON.stringify(prevArr) !== JSON.stringify(nextArr)) {
          archivedSessions = new Set(parsed.archivedSessions);
          persistedUi = { ...persistedUi, archivedSessions: [...parsed.archivedSessions] };
          changed = true;
        }
      }
      if (changed) {
        render();
      }
    };
    try {
      chrome.storage.onChanged.addListener(onUiStorageChanged);
    } catch {
      // Ignore invalidated extension context
    }
  }

  // Restore remembered per-mode side-pane visibility when entering split/full embedded mode;
  // fall back to clean chat-only split ONLY when the user has never saved a split layout preference.
  let prevInPageMode: InPageWorkbenchMode | undefined;
  return {
    updateState(next: BridgeDashboardState) {
      const hadNoSubagents = (state?.checkpoint?.subagents?.length ?? 0) === 0;
      const nowHasSubagents = (next.checkpoint?.subagents?.length ?? 0) > 0;
      if (optimisticMode && next.preferences.mode === optimisticMode) {
        optimisticMode = null;
        modePending = false;
      }
      if (isEmbedded && next.inPageWorkbenchMode && next.inPageWorkbenchMode !== prevInPageMode) {
        if (next.inPageWorkbenchMode === 'split') {
          const hasSavedSplit =
            typeof persistedUi.splitShowLeft === 'boolean' ||
            typeof persistedUi.splitShowRight === 'boolean';
          if (hasSavedSplit) {
            showLeft = persistedUi.splitShowLeft ?? showLeft;
            showRight = persistedUi.splitShowRight ?? showRight;
          } else if (window.innerWidth < 1080) {
            showLeft = false;
            showRight = false;
          }
          if (persistedUi.lastInPageMode !== 'split') {
            persistedUi = { ...persistedUi, lastInPageMode: 'split' };
            saveWorkbenchUiState(persistedUi);
          }
        } else if (next.inPageWorkbenchMode === 'full') {
          if (typeof persistedUi.showLeft === 'boolean') showLeft = persistedUi.showLeft;
          if (typeof persistedUi.showRight === 'boolean') showRight = persistedUi.showRight;
          if (persistedUi.lastInPageMode !== 'full') {
            persistedUi = { ...persistedUi, lastInPageMode: 'full' };
            saveWorkbenchUiState(persistedUi);
          }
        }
        prevInPageMode = next.inPageWorkbenchMode;
      }
      state = next;
      optimisticSends = reconcileOptimisticSends(optimisticSends, next);
      // Automatically switch right pane to Fleet Overview the first time subagents spin up!
      if (hadNoSubagents && nowHasSubagents && rightTab === 'diff' && (next.checkpoint?.modifiedFiles.length ?? 0) === 0) {
        rightTab = 'fleet';
      }
      render();
    },
  };
}
