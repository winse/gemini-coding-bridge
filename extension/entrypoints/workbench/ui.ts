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
  SubagentSummaryRecord,
  TaskCheckpoint,
  ToolCallCardItem,
} from '../../src/storage/indexeddb';
import {
  ApprovalPolicy,
  FollowUpBehavior,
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
  buildRightInspectorTabsConfig,
  computeRightInspectorSignature,
  el,
  findFleetTargetElement,
  fleetJumpTargetKey,
  FleetJumpTarget,
  formatSubagentStatus,
  renderDiffInspectorPane,
  renderDiffLines,
  renderFleetInspectorPane,
  renderMcpInspectorPane,
  renderProgressSettingsInspectorPane,
  renderTerminalInspectorPane,
  ROLE_LABELS,
  scrollRightInspectorToElement,
} from '../../src/workbench/inspector';
import {
  closeSidebarMenu as closeLeftSidebarMenu,
  createLeftSidebarStore,
  createSidebarSessionTooltipController,
  handleProjectMenuKeyShortcut,
  hydrateLeftSidebarStore,
  isClickOutsideSidebarMenu,
  LeftSidebarActionDeps,
  reanchorOpenSidebarMenu,
  renderLeftSidebarPane,
  serializeLeftSidebarPersistedFields,
  syncLeftSidebarFromStorageChange,
} from '../../src/workbench/sidebar';
import {
  loadWorkbenchUiStateAsync,
  loadWorkbenchUiStateSync,
  parsePersistedWorkbenchUiState,
  PersistedWorkbenchUiState,
  saveWorkbenchUiState,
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
  const sidebarStore = createLeftSidebarStore(persistedUi);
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
      ...serializeLeftSidebarPersistedFields(sidebarStore),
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

  const closeSidebarMenu = (): void => closeLeftSidebarMenu(sidebarStore, root);
  const sidebarDeps: LeftSidebarActionDeps = {
    root,
    controller,
    getState: () => state,
    getLatestIsActiveRun: () => latestIsActiveRun,
    persistUiState,
    render: () => render(),
    showToast: (msg) => showToast(msg),
    closeOtherPopovers: () => {
      closeModePopover();
      closeApprovalPopover();
      closeHandoffPopover();
      closeQueueMoreMenu();
    },
  };

  function setRightTabPersisted(nextTab: RightTab, opts: { showInspector?: boolean } = {}): void {
    rightTab = nextTab;
    if (opts.showInspector) {
      showRight = true;
    }
    persistUiState({ saveVisibility: Boolean(opts.showInspector) });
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

  const sessionTooltip = createSidebarSessionTooltipController(sidebarStore);
  const showSessionTip = (row: HTMLElement): void => sessionTooltip.show(row);
  const hideSessionTip = (remove = false): void => sessionTooltip.hide(remove);

  root.addEventListener('mouseover', (e) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;
    // Fast-path: inside chat stream, only do O(1) direct/parent `data-tip` checks instead of
    // ancestor `.closest()` scans while scrolling long histories.
    if (persistentStreamEl && persistentStreamEl.contains(target)) {
      if (sessionTooltip.isActive()) hideSessionTip();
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
    } else if (sessionTooltip.isActive()) {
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
    if (sidebarStore.openSidebarMenu !== null && isClickOutsideSidebarMenu(sidebarStore, target)) {
      closeSidebarMenu();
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
      sidebarStore.activeProjectModal?.close();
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
        sidebarStore.openSidebarMenu !== null ||
        pinnedPromptExpanded;
      if (modeMenuOpen) closeModePopover();
      if (approvalMenuOpen) closeApprovalPopover();
      if (handoffPopoverOpen) closeHandoffPopover();
      if (openQueueMenuId !== null) closeQueueMoreMenu();
      if (sidebarStore.openSidebarMenu !== null) closeSidebarMenu();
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
    handleProjectMenuKeyShortcut(sidebarStore, sidebarDeps, e);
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
    if (sidebarStore.openSidebarMenu) {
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
      sidebarStore.lastLeftPaneSignature = null;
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
    const { rebuiltSessList, prevSessScrollTop, shouldRebuildLeftPane } = renderLeftSidebarPane({
      leftPane,
      store: sidebarStore,
      deps: sidebarDeps,
      state,
      checkpoint: cp,
      subagents,
      isLeftOverlayActive,
      leftEffectivelyOpen,
      layoutFreshlyMounted,
      isActiveRun,
      rightTab,
      selectedSubagentId,
      isLeftOverlayOpen: () => leftOverlayOpen,
      onDismissLeftOverlay: () => {
        leftOverlayOpen = false;
        closeSidebarMenu();
        hideSessionTip();
      },
      onClearSelectedSubagent: () => {
        if (selectedSubagentId !== null) {
          selectedSubagentId = null;
        }
      },
      onSelectSubagentInFleet: (subId) => {
        selectedSubagentId = subId;
        setRightTabPersisted('fleet', { showInspector: true });
        render();
      },
      createToggleLeftBtn,
    });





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
      for (const t of buildRightInspectorTabsConfig({
        fleetCount,
        modifiedCount: cp?.modifiedFiles.length ?? 0,
        activeMcpToolCount,
      })) {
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
      const currentMcpWorkspaceId =
        cp?.binding.workspaceId ??
        state?.preferences.selectedWorkspaceId ??
        state?.workspaces[0]?.workspaceId ??
        null;
      const rightBodySignature = computeRightInspectorSignature({
        rightTab,
        checkpoint: cp,
        reversedLogs,
        subagents,
        bgJobs,
        selectedSubagentId,
        selectedLogIdx,
        maxConcurrentWorkers: state?.preferences.maxConcurrentWorkers ?? null,
        aiTimeoutMs: state?.preferences.aiTimeoutMs ?? null,
        aiTimeoutMaxRetries: state?.preferences.aiTimeoutMaxRetries ?? null,
        fleetCapabilities: [
          Boolean(controller.stopSubagent),
          Boolean(controller.steerSubagent),
          Boolean(controller.applySubagentWorktree),
          Boolean(controller.discardSubagentWorktree),
          Boolean(controller.stopBackgroundJob),
          Boolean(controller.switchConversation),
        ],
        mcpHub: state?.mcpHub ?? null,
        mcpImportCandidates: state?.mcpImportCandidates ?? [],
        workspaceId: currentMcpWorkspaceId,
        showMcpAddForm,
        expandedMcpServers,
        followUpBehavior,
        workbenchModeScope: state?.preferences.workbenchModeScope,
        compactNativePageHistory: state?.preferences.compactNativePageHistory !== false,
        currentApprovalPolicy,
        bootstrapIncludeLessonDisciplineRule:
          state?.preferences.bootstrapIncludeLessonDisciplineRule !== false,
        bootstrapIncludeGlobalLessons:
          state?.preferences.bootstrapIncludeGlobalLessons !== false,
        outFilter,
        feedback,
        compactionText,
        platform: cp?.platform ?? currentPlatform,
        canFailover: Boolean(controller.failoverPlatform),
        canUpdateFilter: Boolean(controller.updateOutputFilter),
      });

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
          renderDiffInspectorPane(nextBodyTarget, {
            modifiedFiles: cp?.modifiedFiles ?? [],
            hasCheckpoint: Boolean(cp),
            reversedLogs,
            restoreLatestCheckpoint: () => controller.restoreLatestCheckpoint(),
            showToast,
          });
        } else if (rightTab === 'fleet') {
          renderFleetInspectorPane(nextBodyTarget, {
            subagents,
            bgJobs,
            workerPoolStatus: cp?.workerPoolStatus,
            maxConcurrentWorkers: state?.preferences.maxConcurrentWorkers,
            selectedSubagentId,
            subagentSteerDraft,
            highlightedFleetKey,
            onSelectSubagent: (nextId, shouldRender) => {
              selectedSubagentId = nextId;
              if (shouldRender) render();
            },
            onSteerDraftChange: (draft) => {
              subagentSteerDraft = draft;
            },
            onSubmitSubagentSteer: (subId) => handleSubmitSubagentSteer(subId),
            onUpdateMaxConcurrentWorkers: (limit) =>
              controller.updatePreferences({ maxConcurrentWorkers: limit }),
            stopSubagent: controller.stopSubagent
              ? (subId) => controller.stopSubagent!(subId)
              : undefined,
            discardSubagentWorktree: controller.discardSubagentWorktree
              ? (subId) => controller.discardSubagentWorktree!(subId)
              : undefined,
            applySubagentWorktree: controller.applySubagentWorktree
              ? (subId) => controller.applySubagentWorktree!(subId)
              : undefined,
            stopBackgroundJob: controller.stopBackgroundJob
              ? (jobId) => controller.stopBackgroundJob!(jobId)
              : undefined,
            showToast,
          });
        } else if (rightTab === 'mcp') {
          renderMcpInspectorPane(nextBodyTarget, {
            mcpHub: state?.mcpHub,
            mcpImportCandidates: state?.mcpImportCandidates,
            currentWorkspaceId: currentMcpWorkspaceId,
            showMcpAddForm,
            mcpJsonDraft,
            expandedMcpServers,
            onToggleAddForm: () => {
              showMcpAddForm = !showMcpAddForm;
              render();
            },
            onMcpJsonDraftChange: (draft) => {
              mcpJsonDraft = draft;
            },
            onMcpJsonImported: () => {
              showMcpAddForm = false;
              mcpJsonDraft = '';
            },
            onToggleExpandServer: (serverId) => {
              if (expandedMcpServers.has(serverId)) expandedMcpServers.delete(serverId);
              else expandedMcpServers.add(serverId);
              render();
            },
            scanMcpImports: controller.scanMcpImports
              ? () => controller.scanMcpImports!()
              : undefined,
            refreshMcpHub: controller.refreshMcpHub
              ? () => controller.refreshMcpHub!()
              : undefined,
            setProjectMcpTrust: controller.setProjectMcpTrust
              ? (wsId, trusted) => controller.setProjectMcpTrust!(wsId, trusted)
              : undefined,
            importMcpJson: controller.importMcpJson
              ? (jsonText) => controller.importMcpJson!(jsonText)
              : undefined,
            toggleMcpServer: controller.toggleMcpServer
              ? (serverId, enabled) => controller.toggleMcpServer!(serverId, enabled)
              : undefined,
            removeMcpServer: controller.removeMcpServer
              ? (serverId) => controller.removeMcpServer!(serverId)
              : undefined,
            updateMcpToolPolicy: controller.updateMcpToolPolicy
              ? (params) => controller.updateMcpToolPolicy!(params)
              : undefined,
            showToast,
          });
        } else if (rightTab === 'terminal') {
          renderTerminalInspectorPane(nextBodyTarget, {
            reversedLogs,
            selectedLogIdx,
          });
        } else {
          renderProgressSettingsInspectorPane(nextBodyTarget, {
            followUpBehavior,
            currentApprovalPolicy,
            workbenchModeScope: state?.preferences.workbenchModeScope,
            compactNativePageHistory: state?.preferences.compactNativePageHistory !== false,
            currentPlatformShort,
            activeSessionPlatform: cp?.platform ?? currentPlatform,
            bootstrapIncludeLessonDisciplineRule:
              state?.preferences.bootstrapIncludeLessonDisciplineRule !== false,
            bootstrapIncludeGlobalLessons:
              state?.preferences.bootstrapIncludeGlobalLessons !== false,
            outFilter,
            feedback,
            compactionText,
            updatePreferences: (patch) => controller.updatePreferences(patch),
            updateOutputFilter: controller.updateOutputFilter
              ? (patch) => controller.updateOutputFilter!(patch)
              : undefined,
            onSelectApprovalPolicy: (policy) => selectApprovalPolicy(policy),
            onRequestCompact: () => {
              draftText = '/compact';
              void handleSubmitComposer();
            },
            canFailover: Boolean(controller.failoverPlatform),
            onFailoverTo: (targetPlatform) => handleFailoverTo(targetPlatform),
            openSetupPage: () => controller.openSetupPage(),
            openActivityPage: () => controller.openActivityPage(),
            showToast,
          });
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
    reanchorOpenSidebarMenu(sidebarStore, sidebarDeps, shouldRebuildLeftPane);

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
    hydrateLeftSidebarStore(sidebarStore, persistedUi);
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
      const { changed, persistedPatch } = syncLeftSidebarFromStorageChange(sidebarStore, parsed);
      if (changed) {
        persistedUi = { ...persistedUi, ...persistedPatch };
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
