import {
  FileLockDecisionAction,
  ResolveFileLockResult,
} from '../../src/agent/file-lock';
import type { NativeSidebarActionKind } from '../../src/adapter/common/sidebar-conversations';
import { getApprovalPolicyMeta } from '../../src/approval/policy-view';
import {
  DEFAULT_WEB_MODEL_PLATFORM,
  formatPlatformConversationShortId,
  getPlatformDescriptor,
  listPlatformDescriptors,
  normalizePlatformId,
} from '../../src/platform/registry';
import { PermissionMode, WorkspaceSummary } from '../../src/native/client';
import {
  BridgeDashboardState,
  ComposerImageAttachment,
  InPageWorkbenchMode,
} from '../../src/runtime-messages';
import {
  deriveTurnFeedback,
  formatElapsedDuration,
  isAutoSendingCheckpoint,
  resolveCheckpointStatusVisual,
  resolveTaskStatusVisual,
  TaskStatusTone,
} from '../../src/sidepanel/feedback-model';
import {
  ActivityLogEntry,
  ToolCallCardItem,
} from '../../src/storage/indexeddb';
import {
  ApprovalPolicy,
  DEFAULT_PREFERENCES,
  FollowUpBehavior,
  WebModelPlatform,
  WorkbenchModeScope,
} from '../../src/storage/preferences';
import { LocalProjectRecord } from '../../src/storage/projects';
import { createWorkbenchIcon } from '../../src/workbench/icons';
import {
  OPTIMISTIC_CHAT_MSG_PREFIX,
  OptimisticPendingSend,
  OptimisticSendKind,
  reconcileOptimisticSends,
} from '../../src/workbench/optimistic-send';
import {
  canContinueConversationThread,
  classifyToolActivity,
} from '../../src/workbench/timeline';
import {
  clampResizedPaneWidth,
  EffectivePaneWidths,
  loadPaneWidthsAsync,
  loadPaneWidthsSync,
  MIN_CENTER_PANE_WIDTH_PX,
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
  KeyedChildDescriptor,
  KeyedNodeEntry,
  reconcileKeyedChildren,
} from '../../src/workbench/stream-reconcile';
import {
  appendChatTimelineDescriptors,
  createChatStreamStore,
  findBackgroundJobForToolItem,
  findToolLogInspectorIndex,
} from '../../src/workbench/chat-stream';
import {
  buildRightInspectorTabsConfig,
  collectDiffLogs,
  computeFleetStructuralSignature,
  computeProgressStructuralSignature,
  computeRightInspectorSignature,
  createDiffFullscreenController,
  DiffViewMode,
  el,
  findDiffLogKeyForToolItem,
  findFleetTargetElement,
  fleetJumpTargetKey,
  FleetJumpTarget,
  patchProgressFeedbackInPlace,
  patchRunningBackgroundJobsInPlace,
  renderDiffInspectorPane,
  renderFleetInspectorPane,
  renderMcpInspectorPane,
  renderProgressSettingsInspectorPane,
  renderTerminalInspectorPane,
  scrollContainerToDiffCard,
  scrollRightInspectorToElement,
} from '../../src/workbench/inspector';
import {
  appendStreamDecisionCardDescriptors,
  createDecisionCardsStore,
} from '../../src/workbench/decision-cards';
import {
  attachWorkbenchTooltipListeners,
  closeAllFloatingPopovers,
  closeQueueMoreMenu,
  createFloatingTooltipController,
  createTopbarToolItem,
  createWorkbenchPopoversStore,
  editQueuedItemInComposer,
  getComposerModeOption,
  getEffectiveComposerMode,
  handleEscapeFloatingPopovers,
  handleHandoffLampClick,
  handleOutsideFloatingPopoversClick,
  iconForApprovalPolicy,
  reanchorFloatingPopoversAfterRender,
  reanchorFloatingPopoversOnResize,
  selectApprovalPolicy,
  syncHandoffLampRail,
  syncOptimisticModeOnStateUpdate,
  toggleApprovalPopover,
  toggleModePopover,
  toggleQueueMoreMenu,
  WorkbenchPopoversDeps,
} from '../../src/workbench/popovers';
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
    showInPageMinimizeButton?: boolean;
    showSidebarAccountEmail?: boolean;
    browserControlEnabled?: boolean;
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
  }): Promise<{ syncedNative: boolean; reason?: string } | void>;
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
    decision: 'allow_once' | 'allow_session' | 'reject',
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
  // Right inspector always starts collapsed by default on mount.
  let showRight = false;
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
  let persistentComposerEl: HTMLElement | null = null;
  let persistentTextareaEl: HTMLTextAreaElement | null = null;
  let persistentComposerPlaceholder = '';
  let persistentComposerActionSync: (() => void) | null = null;
  let persistentComposerResize: (() => void) | null = null;
  let hostSending = false;
  let composerSendingLocked = false;
  let restoreComposerFocusOnUnlock = false;
  let savedComposerSelectionBeforeLock: { start: number; end: number } | null = null;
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
  let lastRightFleetStructuralSig: string | null = null;
  let lastRightProgressStructuralSig: string | null = null;
  let lastAppliedPaneWidthKey: string | null = null;
  const streamNodeCache = new Map<string, KeyedNodeEntry>();
  const pendingUserBubbleChecks: Array<{
    content: HTMLElement;
    toggleBtn: HTMLButtonElement;
    bubble: HTMLElement;
  }> = [];
  let userBubbleCheckScheduled = false;
  let streamScrollingTimer: ReturnType<typeof setTimeout> | null = null;
  let latestIsActiveRun = false;
  let savedPaneWidths: PersistedPaneWidths = loadPaneWidthsSync();
  const initialViewportWidth =
    window.innerWidth || document.documentElement?.clientWidth || 1280;
  const initialEffectivePane = resolveEffectivePaneWidths(savedPaneWidths, {
    containerWidth: initialViewportWidth,
    viewportWidth: initialViewportWidth,
    showLeft,
    showRight,
  });
  let lastLeftAutoCollapsed = !initialEffectivePane.canDockLeft;
  let lastRightAutoHidden = initialEffectivePane.rightAutoHidden;

  function clearLeftOverlayEntering(layoutEl: HTMLElement | null = persistentLayoutEl): void {
    if (leftOverlayEnterTimer !== null) {
      clearTimeout(leftOverlayEnterTimer);
      leftOverlayEnterTimer = null;
    }
    layoutEl?.classList.remove('left-overlay-entering');
  }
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
  let diffViewMode: DiffViewMode = persistedUi.diffViewMode ?? 'list';
  let selectedDiffKey: string | null = null;
  let collapsedDiffKeys = new Set<string>();
  let pendingDiffJump: { key: string; smooth: boolean } | null = null;
  let pendingDiffResetTop = false;
  let lastDiffSessionId: string | null = null;
  let diffFullscreenTempExpandedFromSplit = false;
  const sidebarStore = createLeftSidebarStore(persistedUi);
  const chatStreamStore = createChatStreamStore();
  let composerIntroPlaceholderUsed = Boolean(persistedUi.composerIntroPlaceholderUsed);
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
  let liveElapsedTimer: ReturnType<typeof setInterval> | null = null;
  let compactionText: string | null = null;
  const shareCaptureController = createWorkbenchShareCaptureController();

  function buildDiffFullscreenData() {
    const cp = state?.checkpoint ?? null;
    const reversedLogs = [...(cp?.logs ?? [])].reverse();
    const diffLogs = collectDiffLogs(reversedLogs, cp?.subagents ?? []);
    return {
      modifiedFiles: cp?.modifiedFiles ?? [],
      hasCheckpoint: Boolean(cp),
      diffLogs,
      viewMode: diffViewMode,
      selectedDiffKey,
      collapsedDiffKeys,
    };
  }

  const diffFullscreenController = createDiffFullscreenController(root, {
    onChangeViewMode: (mode) => {
      diffViewMode = mode;
      persistUiState({ saveVisibility: false });
      render();
    },
    onSelectDiffKey: (key) => {
      selectedDiffKey = key;
      collapsedDiffKeys.delete(key);
      if (diffViewMode === 'list') {
        pendingDiffJump = { key, smooth: false };
      } else {
        pendingDiffResetTop = true;
      }
      render();
    },
    onToggleCollapseDiff: (key) => {
      if (collapsedDiffKeys.has(key)) collapsedDiffKeys.delete(key);
      else collapsedDiffKeys.add(key);
      render();
    },
    onRestoreLatestCheckpoint: () => controller.restoreLatestCheckpoint(),
    onShowToast: (msg) => showToast(msg),
    onClose: () => {
      if (diffFullscreenTempExpandedFromSplit) {
        diffFullscreenTempExpandedFromSplit = false;
        if (state?.inPageWorkbenchMode === 'full') {
          void controller.setInPageWorkbenchMode?.('split');
        }
      }
    },
  });

  function openDiffFullscreen(initialDiffKey?: string | null): void {
    if (initialDiffKey !== undefined) {
      selectedDiffKey = initialDiffKey;
      if (initialDiffKey) collapsedDiffKeys.delete(initialDiffKey);
    }
    if (
      isEmbedded &&
      state?.inPageWorkbenchMode === 'split' &&
      controller.setInPageWorkbenchMode
    ) {
      diffFullscreenTempExpandedFromSplit = true;
      void controller.setInPageWorkbenchMode('full');
    }
    diffFullscreenController.open(buildDiffFullscreenData());
  }

  function refreshLiveElapsedNodes(): void {
    if (!root.isConnected) {
      if (liveElapsedTimer !== null) {
        clearInterval(liveElapsedTimer);
        liveElapsedTimer = null;
      }
      return;
    }
    const now = Date.now();
    const nodes = root.querySelectorAll<HTMLElement>('[data-live-elapsed-start]');
    if (nodes.length === 0) {
      if (liveElapsedTimer !== null) {
        clearInterval(liveElapsedTimer);
        liveElapsedTimer = null;
      }
      return;
    }
    for (const node of nodes) {
      const startMs = Number(node.dataset.liveElapsedStart);
      if (!Number.isFinite(startMs) || startMs <= 0) continue;
      const prefix = node.dataset.liveElapsedPrefix ?? '';
      const nextText = `${prefix}${formatElapsedDuration(Math.max(0, now - startMs))}`;
      if (node.textContent !== nextText) {
        node.textContent = nextText;
      }
    }
  }

  function syncLiveElapsedTimer(shouldRun: boolean): void {
    if (!shouldRun || !root.isConnected) {
      if (liveElapsedTimer !== null) {
        clearInterval(liveElapsedTimer);
        liveElapsedTimer = null;
      }
      return;
    }
    if (liveElapsedTimer === null) {
      liveElapsedTimer = setInterval(refreshLiveElapsedNodes, 1000);
    }
  }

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

      content.textContent = resolution.rawText;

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
  const decisionStore = createDecisionCardsStore();
  const popoversStore = createWorkbenchPopoversStore();

  function activeLayoutBucket(): 'full' | 'split' {
    if (!isEmbedded) return 'full';
    if (state?.inPageWorkbenchMode === 'split') return 'split';
    if (state?.inPageWorkbenchMode === 'full') return 'full';
    return persistedUi.lastInPageMode === 'split' ? 'split' : 'full';
  }

  function persistUiState(opts: { saveVisibility?: boolean | 'left' | 'right' } = {}): void {
    hasLocalUiStateMutation = true;
    const bucket = activeLayoutBucket();
    const next: PersistedWorkbenchUiState = {
      ...persistedUi,
      rightTab,
      diffViewMode,
      ...serializeLeftSidebarPersistedFields(sidebarStore),
      composerIntroPlaceholderUsed,
    };
    if (
      !diffFullscreenTempExpandedFromSplit &&
      isEmbedded &&
      (state?.inPageWorkbenchMode === 'full' || state?.inPageWorkbenchMode === 'split')
    ) {
      next.lastInPageMode = state.inPageWorkbenchMode;
    }
    const saveVis = opts.saveVisibility;
    if (saveVis !== false) {
      const saveLeft = saveVis === undefined || saveVis === true || saveVis === 'left';
      if (bucket === 'split') {
        if (saveLeft) next.splitShowLeft = showLeft;
      } else {
        if (saveLeft) next.showLeft = showLeft;
      }
    }
    delete next.showRight;
    delete next.splitShowRight;
    persistedUi = next;
    saveWorkbenchUiState(next);
  }

  const closeSidebarMenu = (): void => closeLeftSidebarMenu(sidebarStore, root);
  const popoversDeps: WorkbenchPopoversDeps = {
    root,
    controller,
    getState: () => state,
    getHandoffLampBtn: () => persistentHandoffLampBtnEl,
    getDraftText: () => draftText,
    setDraftText: (next) => {
      draftText = next;
    },
    onPinStreamToBottomForLessonSave: () => {
      stickyBottom = true;
      showScrollBtn = false;
      pinStreamToBottom();
    },
    markComposerIntroPlaceholderUsed: (isActiveRun) =>
      markComposerIntroPlaceholderUsed(isActiveRun),
    hideTip: (remove) => hideTip(remove),
    getActiveTipTarget: () => floatingTooltip.getActiveTarget(),
    closeSidebarMenu,
    render: () => render(),
    showToast: (msg) => showToast(msg),
  };
  const sidebarDeps: LeftSidebarActionDeps = {
    root,
    controller,
    getState: () => state,
    getLatestIsActiveRun: () => latestIsActiveRun,
    persistUiState,
    render: () => render(),
    showToast: (msg) => showToast(msg),
    closeOtherPopovers: () => {
      closeAllFloatingPopovers(popoversStore, popoversDeps);
    },
  };

  function setRightTabPersisted(nextTab: RightTab, opts: { showInspector?: boolean } = {}): void {
    rightTab = nextTab;
    if (opts.showInspector) {
      showRight = true;
    }
    persistUiState({ saveVisibility: false });
  }



  const toolItem = createTopbarToolItem;
  const floatingTooltip = createFloatingTooltipController();
  const hideTip = (remove = false): void => floatingTooltip.hide(remove);
  const sessionTooltip = createSidebarSessionTooltipController(sidebarStore);
  const hideSessionTip = (remove = false): void => sessionTooltip.hide(remove);
  attachWorkbenchTooltipListeners({
    root,
    getStreamEl: () => persistentStreamEl,
    tooltip: floatingTooltip,
    sessionTooltip,
  });


  function showToast(msg: string): void {
    toastMsg = msg;
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastTimer = null;
      toastMsg = null;
      if (!root.isConnected || typeof document === 'undefined') return;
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

  function computeEffectivePaneWidths(
    layout: HTMLElement | null = persistentLayoutEl,
  ): EffectivePaneWidths {
    const viewportWidth = getViewportWidth();
    const containerWidth = layout
      ? getLayoutContainerWidth(layout)
      : getLayoutContainerWidth(root);
    return resolveEffectivePaneWidths(savedPaneWidths, {
      containerWidth,
      viewportWidth,
      showLeft,
      showRight,
    });
  }

  function applyPaneWidths(layout: HTMLElement): EffectivePaneWidths {
    const containerWidth = getLayoutContainerWidth(layout);
    const viewportWidth = getViewportWidth();
    const effective = resolveEffectivePaneWidths(savedPaneWidths, {
      containerWidth,
      viewportWidth,
      showLeft,
      showRight,
    });

    layout.classList.toggle('auto-hide-left', effective.leftAutoHidden);
    layout.classList.toggle('auto-hide-right', effective.rightAutoHidden);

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
    lastAppliedPaneWidthKey = `${showLeft ? 1 : 0}|${showRight ? 1 : 0}|${savedPaneWidths.leftWidthPx ?? ''}|${savedPaneWidths.rightWidthPx ?? ''}|${Math.round(containerWidth)}|${viewportWidth}`;
    return effective;
  }

  function syncAutoHideState(
    effective: EffectivePaneWidths,
    opts: { deferRender?: boolean } = {},
  ): boolean {
    const nextLeftAutoCollapsed = !effective.canDockLeft;
    const nextRightAutoHidden = effective.rightAutoHidden;
    if (
      nextLeftAutoCollapsed === lastLeftAutoCollapsed &&
      nextRightAutoHidden === lastRightAutoHidden
    ) {
      return false;
    }
    lastLeftAutoCollapsed = nextLeftAutoCollapsed;
    lastRightAutoHidden = nextRightAutoHidden;
    if (!nextLeftAutoCollapsed && leftOverlayOpen) {
      leftOverlayOpen = false;
    }
    if (opts.deferRender) {
      pendingRenderAfterResize = true;
    } else {
      render();
    }
    return true;
  }

  const onResizePointerMove = (e: PointerEvent) => {
    if (!activeResize || e === lastHandledResizeEvent) return;
    if (e.pointerId !== activeResize.pointerId) return;
    lastHandledResizeEvent = e;

    const deltaX = e.clientX - activeResize.startX;
    if (!activeResize.moved && deltaX === 0) return;

    if (!activeResize.moved) {
      activeResize.moved = true;
      if (
        activeResize.side === 'left' &&
        activeResize.otherWasShrunk &&
        activeResize.otherVisibleWidthPx > 0
      ) {
        savedPaneWidths = {
          ...savedPaneWidths,
          rightWidthPx: Math.round(activeResize.otherVisibleWidthPx),
        };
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
      activeResize.side === 'left' ? activeResize.otherVisibleWidthPx : 0,
    );

    hasLocalPaneWidthMutation = true;
    savedPaneWidths =
      activeResize.side === 'left'
        ? { ...savedPaneWidths, leftWidthPx: nextWidth }
        : { ...savedPaneWidths, rightWidthPx: nextWidth };
    const effective = applyPaneWidths(activeResize.layout);
    syncAutoHideState(effective, { deferRender: true });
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
      const effective = applyPaneWidths(layout);
      syncAutoHideState(effective);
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
      if (side === 'left' && otherShrunk && otherWidth > 0) {
        savedPaneWidths = { ...savedPaneWidths, rightWidthPx: otherWidth };
      }

      const nextWidth = clampResizedPaneWidth(
        side,
        currentWidth + delta,
        containerWidth,
        side === 'left' ? otherWidth : 0,
      );
      hasLocalPaneWidthMutation = true;
      savedPaneWidths =
        side === 'left'
          ? { ...savedPaneWidths, leftWidthPx: nextWidth }
          : { ...savedPaneWidths, rightWidthPx: nextWidth };
      savePaneWidths(savedPaneWidths);
      const nextEffective = applyPaneWidths(layout);
      syncAutoHideState(nextEffective);
    });

    return handle;
  }















  const onDocPopoverClick = (e: MouseEvent) => {
    if (wasConnected && !root.isConnected) {
      clearLeftOverlayEntering();
      closeAllFloatingPopovers(popoversStore, popoversDeps);
      closeSidebarMenu();
      hideTip(true);
      hideSessionTip(true);
      document.removeEventListener('click', onDocPopoverClick);
      document.removeEventListener('keydown', onDocPopoverKeyDown);
      return;
    }
    const target = e.target as Node | null;
    handleOutsideFloatingPopoversClick(popoversStore, popoversDeps, target);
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
      closeAllFloatingPopovers(popoversStore, popoversDeps);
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
      const hadNonPopoverOverlay =
        sidebarStore.openSidebarMenu !== null || pinnedPromptExpanded;
      const { closedAny, closedHandoff } = handleEscapeFloatingPopovers(
        popoversStore,
        popoversDeps,
      );
      const hadPopover = closedAny || hadNonPopoverOverlay;
      if (sidebarStore.openSidebarMenu !== null) closeSidebarMenu();
      if (pinnedPromptExpanded) {
        setPinnedPromptExpanded(false);
        if (document.activeElement === persistentPinnedPromptToggleBtnEl) {
          persistentPinnedPromptToggleBtnEl?.blur();
        }
      }
      if (closedHandoff) {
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
      closeAllFloatingPopovers(popoversStore, popoversDeps);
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
    const effective = applyPaneWidths(layout);
    const compTa = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]');
    if (compTa) {
      autoResizeTextarea(compTa, {
        minHeightPx: COMPOSER_TEXTAREA_MIN_HEIGHT_PX,
        maxHeightPx: COMPOSER_TEXTAREA_MAX_HEIGHT_PX,
      });
    }
    reanchorFloatingPopoversOnResize(popoversStore, popoversDeps);
    if (sidebarStore.openSidebarMenu) {
      closeSidebarMenu();
    }
    syncAutoHideState(effective, { deferRender: Boolean(activeResize) });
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



  function openInspectorForToolItem(item: ToolCallCardItem, fallbackLogs?: ActivityLogEntry[]): void {
    const matchedBgJob = findBackgroundJobForToolItem(item, state?.checkpoint?.backgroundJobs ?? []);
    if (matchedBgJob) {
      jumpToFleetTask({ kind: 'job', jobId: matchedBgJob.jobId });
      return;
    }
    const isEditTool = classifyToolActivity(item.toolName) === 'edit';
    const alreadyOnDiff = showRight && rightTab === 'diff';
    showRight = true;
    const logs = state?.checkpoint?.logs ?? fallbackLogs ?? [];
    selectedLogIdx = findToolLogInspectorIndex(item, logs);
    if (isEditTool) {
      const diffLogs = collectDiffLogs([...logs].reverse(), state?.checkpoint?.subagents);
      const matchedKey = findDiffLogKeyForToolItem(item, diffLogs);
      if (matchedKey) {
        selectedDiffKey = matchedKey;
        collapsedDiffKeys.delete(matchedKey);
        if (diffViewMode === 'list') {
          pendingDiffJump = { key: matchedKey, smooth: alreadyOnDiff };
        } else {
          pendingDiffResetTop = true;
        }
      }
    }
    setRightTabPersisted(isEditTool ? 'diff' : 'terminal', {
      showInspector: true,
    });
    render();
  }

  function openShareCaptureForTurn(anchorTurnEl: HTMLElement, platformShort: string): void {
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
    if (decisionStore.simpleContinueInFlight) return;
    decisionStore.simpleContinueInFlight = true;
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
      decisionStore.simpleContinueInFlight = false;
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

  function resolveSendingPlatformShort(): string {
    const activePlat: WebModelPlatform =
      (isEmbedded ? state?.activeTabGemini?.platform : undefined) ??
      state?.checkpoint?.platform ??
      state?.preferences.preferredPlatform ??
      'gemini';
    return getPlatformDescriptor(activePlat).shortLabel;
  }

  function computeIsComposerSendingLocked(): boolean {
    if (hostSending) return true;
    const cp = state?.checkpoint ?? null;
    if (!cp || cp.state !== 'SEND_RESULT') return false;
    const activeConvKey = state?.activeTabGemini?.conversationKey ?? null;
    const boundConvKey = cp.binding.conversationKey;
    const isMismatch = Boolean(
      isEmbedded &&
        activeConvKey &&
        boundConvKey &&
        boundConvKey !== 'conv:new' &&
        activeConvKey !== boundConvKey,
    );
    if (isMismatch) return false;
    return cp.sendingOutbound === true || isAutoSendingCheckpoint(cp);
  }

  function applyComposerSendingLockState(
    platformShortLabel?: string,
    preRebuildFocus?: {
      wasComposerFocused?: boolean;
      selStart?: number | null;
      selEnd?: number | null;
    },
  ): void {
    const nextLocked = computeIsComposerSendingLocked();
    const wasLocked = composerSendingLocked;
    composerSendingLocked = nextLocked;

    const ta = persistentTextareaEl;
    const comp = persistentComposerEl;
    if (!ta || !ta.isConnected) return;

    if (nextLocked && !wasLocked) {
      if (document.activeElement === ta || preRebuildFocus?.wasComposerFocused) {
        restoreComposerFocusOnUnlock = true;
        if (
          typeof preRebuildFocus?.selStart === 'number' &&
          typeof preRebuildFocus?.selEnd === 'number'
        ) {
          savedComposerSelectionBeforeLock = {
            start: preRebuildFocus.selStart,
            end: preRebuildFocus.selEnd,
          };
        } else {
          try {
            savedComposerSelectionBeforeLock = {
              start: ta.selectionStart ?? ta.value.length,
              end: ta.selectionEnd ?? ta.value.length,
            };
          } catch {
            savedComposerSelectionBeforeLock = null;
          }
        }
      }
      draftText = ta.value;
    }

    ta.disabled = nextLocked;
    if (nextLocked) {
      ta.setAttribute('aria-disabled', 'true');
      const label = platformShortLabel ?? resolveSendingPlatformShort();
      ta.placeholder = `正在向 ${label} 发送消息，暂禁输入…`;
      comp?.classList.add('is-sending-locked');
      if (comp) comp.dataset.sendingLocked = '1';
    } else {
      ta.removeAttribute('aria-disabled');
      if (persistentComposerPlaceholder) {
        ta.placeholder = persistentComposerPlaceholder;
      }
      comp?.classList.remove('is-sending-locked');
      if (comp) comp.dataset.sendingLocked = '0';
    }

    persistentComposerActionSync?.();

    if (!nextLocked && wasLocked && restoreComposerFocusOnUnlock) {
      restoreComposerFocusOnUnlock = false;
      const savedSel = savedComposerSelectionBeforeLock;
      savedComposerSelectionBeforeLock = null;
      const active = document.activeElement;
      const userMovedElsewhere =
        active instanceof HTMLElement &&
        active !== document.body &&
        active !== document.documentElement &&
        active !== ta &&
        active.dataset.testid !== 'wb-composer-submit';
      if (!userMovedElsewhere) {
        if (!document.hasFocus()) {
          try {
            window.focus();
          } catch {
            // Ignore window focus errors
          }
        }
        try {
          ta.focus({ preventScroll: true });
        } catch {
          try {
            ta.focus();
          } catch {
            // Ignore focus restore errors
          }
        }
        if (savedSel) {
          try {
            const maxPos = ta.value.length;
            ta.setSelectionRange(
              Math.min(savedSel.start, maxPos),
              Math.min(savedSel.end, maxPos),
            );
          } catch {
            // Ignore selection restore errors
          }
        }
      }
    }
  }

  function markComposerIntroPlaceholderUsed(isActiveRun = false): void {
    if (composerIntroPlaceholderUsed) return;
    composerIntroPlaceholderUsed = true;
    persistUiState({ saveVisibility: false });
    if (!isActiveRun) {
      const nextPlaceholder = `Ask ${resolveSendingPlatformShort()}`;
      persistentComposerPlaceholder = nextPlaceholder;
      const ta = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]');
      if (ta && !composerSendingLocked) {
        ta.placeholder = nextPlaceholder;
      }
    }
  }

  async function handleSubmitComposer(overrideBehavior?: FollowUpBehavior): Promise<void> {
    if (composerSendingLocked) return;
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

    const effectivePane = computeEffectivePaneWidths(persistentLayoutEl);
    const leftAutoCollapsed = !effectivePane.canDockLeft;
    lastLeftAutoCollapsed = leftAutoCollapsed;
    lastRightAutoHidden = effectivePane.rightAutoHidden;
    if (!leftAutoCollapsed && leftOverlayOpen) {
      leftOverlayOpen = false;
    }
    const isLeftOverlayActive = leftAutoCollapsed && leftOverlayOpen;
    const isLeftOverlayEntering = isLeftOverlayActive && !wasLeftOverlayActive;
    wasLeftOverlayActive = isLeftOverlayActive;
    const leftEffectivelyOpen = leftAutoCollapsed ? leftOverlayOpen : showLeft;
    const rightEffectivelyOpen = effectivePane.rightVisible;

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

      const pinnedPromptContent = el('div', 'wb-pinned-prompt-content');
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
        handleHandoffLampClick(popoversStore, popoversDeps, boundHandoffLampBtn);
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
      lastRightFleetStructuralSig = null;
      lastRightProgressStructuralSig = null;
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
    layout.classList.toggle('auto-hide-left', effectivePane.leftAutoHidden);
    layout.classList.toggle('hide-right', !showRight);
    layout.classList.toggle('auto-hide-right', effectivePane.rightAutoHidden);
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
        if (!computeEffectivePaneWidths().canDockLeft) {
          leftOverlayOpen = !leftOverlayOpen;
          if (!leftOverlayOpen) {
            closeSidebarMenu();
            hideSessionTip();
          }
          render();
          return;
        }
        showLeft = !showLeft;
        persistUiState({ saveVisibility: 'left' });
        render();
      });
      return btn;
    };

    const createToggleRightBtn = (forEmbeddedTopbar = false): HTMLButtonElement => {
      const btn = toolItem('button', 'wb-btn wb-btn-ghost wb-pane-toggle-btn', {
        icon: createWorkbenchIcon(
          rightEffectivelyOpen ? 'bp-double-chevron-left' : 'bp-double-chevron-right',
          'wb-svg-icon wb-bp-icon',
        ),
        label: forEmbeddedTopbar
          ? rightEffectivelyOpen
            ? '收起右栏'
            : '检查器'
          : rightEffectivelyOpen
            ? '收起检查器'
            : '展开检查器',
        tip: rightEffectivelyOpen ? '收起右侧检查器' : '展开右侧检查器',
        testid: 'wb-btn-toggle-right',
        tier: 1,
        iconOnly: true,
      }) as HTMLButtonElement;
      btn.addEventListener('click', () => {
        hideTip();
        const eff = computeEffectivePaneWidths();
        if (!eff.canDockRight) {
          showToast(
            `当前宽度不足，至少需要 ${MIN_CENTER_PANE_WIDTH_PX + MIN_RIGHT_PANE_WIDTH_PX}px 才能展开右侧面板`,
          );
          return;
        }
        showRight = !showRight;
        render();
      });
      return btn;
    };

    // ================= LEFT PANE =================
    const { rebuiltSessList, prevSessScrollTop, prevSessScrollLeft, shouldRebuildLeftPane } =
      renderLeftSidebarPane({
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
      rightEffectivelyOpen,
      isEmbedded,
      inPageMode,
      showInPageMinimizeButton: state?.preferences.showInPageMinimizeButton === true,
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
        // Save current layout's left-pane visibility before switching buckets
        persistUiState({ saveVisibility: 'left' });
        if (nextMode === 'split') {
          const hasSavedSplit = typeof persistedUi.splitShowLeft === 'boolean';
          showLeft = hasSavedSplit ? (persistedUi.splitShowLeft ?? false) : false;
          showRight = false;
        } else {
          showLeft = persistedUi.showLeft ?? true;
          showRight = false;
        }
        persistedUi = { ...persistedUi, lastInPageMode: nextMode };
        saveWorkbenchUiState(persistedUi);
        render();
        void controller.setInPageWorkbenchMode?.(nextMode);
      });

      const embeddedTopbarButtons: HTMLElement[] = [geminiPill];
      if (inPageMode !== 'hidden' && state?.preferences.showInPageMinimizeButton === true) {
        // Keep the minimize action immediately to the left of the full-page/split button.
        // Alt+Shift+F remains available when this optional button is hidden.
        const collapseBtn = toolItem('button', 'wb-btn wb-btn-ghost', {
          icon: createWorkbenchIcon('bp-drawer-right-filled', 'wb-svg-icon wb-bp-icon'),
          label: '收起',
          tip: '收起页内工作台，返回原网页（Alt+Shift+F 可随时呼出）',
          testid: 'wb-btn-collapse-inpage',
          tier: 1,
          iconOnly: true,
        });
        collapseBtn.addEventListener('click', () => {
          void controller.setInPageWorkbenchMode?.('hidden');
        });
        embeddedTopbarButtons.push(collapseBtn);
      }
      embeddedTopbarButtons.push(splitBtn);
      if (!rightEffectivelyOpen) embeddedTopbarButtons.push(createToggleRightBtn(true));
      topRight.append(...embeddedTopbarButtons);
    } else {
      if (rightEffectivelyOpen) {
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
    const isAutoSending = isAutoSendingCheckpoint(cp);
    appendChatTimelineDescriptors(streamDescriptors, {
      store: chatStreamStore,
      streamInner,
      checkpoint: cp,
      subagents,
      bgJobs,
      currentPlatform,
      optimisticSends,
      isAutoSending,
      isBoundConversationMismatch,
      render: () => render(),
      onSelectQuickPrompt: (sample) => {
        draftText = sample;
        render();
      },
      onScheduleUserBubbleOverflowCheck: (content, toggleBtn, bubble) =>
        scheduleUserBubbleOverflowCheck(content, toggleBtn, bubble),
      onInspectToolItem: (item, fallbackLogs) => openInspectorForToolItem(item, fallbackLogs),
      onOpenDiffInspector: () => {
        showRight = true;
        rightTab = 'diff';
        render();
      },
      onSelectSubagentInFleet: (subId) => {
        showRight = true;
        rightTab = 'fleet';
        selectedSubagentId = subId;
        render();
      },
      onShareTurn: (anchorTurnEl, platformShort) =>
        openShareCaptureForTurn(anchorTurnEl, platformShort),
      onJumpToFleetTask: (target) => jumpToFleetTask(target),
    });

    // Never-Collapsed Inline Approval / File-Lock / Send-Confirm / Pause Decision Cards
    appendStreamDecisionCardDescriptors(streamDescriptors, {
      store: decisionStore,
      controller,
      state,
      getState: () => state,
      checkpoint: cp,
      subagents,
      currentPlatform,
      isAutoSending,
      isBoundConversationMismatch,
      boundConvKey,
      activeConvKey,
      viewingSubagent,
      formatConvShort,
      render: () => render(),
      showToast: (msg) => showToast(msg),
      hideTip: () => hideTip(),
      onInspectSubagent: (subId) => {
        showRight = true;
        rightTab = 'fleet';
        selectedSubagentId = subId;
        render();
      },
      onRequestCompact: () => {
        draftText = '/compact';
        void handleSubmitComposer();
      },
      onSimpleContinueClick: (message, label) => handleSimpleContinueClick(message, label),
      onFailoverTo: (targetPlatform) => handleFailoverTo(targetPlatform),
    });











    syncHandoffLampRail({
      store: popoversStore,
      deps: popoversDeps,
      checkpoint: cp,
      viewingSubagent,
      handoffLampRail,
      handoffLampBtn,
    });

    const streamMutated = reconcileKeyedChildren(streamInner, streamDescriptors, streamNodeCache);
    scrollBtn.hidden = !showScrollBtn;
    syncStickyBottomClass(stream);

    // Professional IME-Safe Composer + Codex-style Docked Follow-Up Queue Tray
    const followUpBehavior: FollowUpBehavior = state?.preferences.followUpBehavior ?? 'queue';
    const currentApprovalPolicy: ApprovalPolicy =
      state?.preferences.approvalPolicy ?? DEFAULT_PREFERENCES.approvalPolicy ?? 'smart';
    const currentAutoSend = state?.preferences.autoSend ?? DEFAULT_PREFERENCES.autoSend;
    const followUpQueue = cp?.followUpQueue ?? [];
    const optimisticFollowUps = optimisticSends.filter((item) => item.kind === 'followup');
    const totalVisibleQueueCount = followUpQueue.length + optimisticFollowUps.length;
    const currentMode: PermissionMode = getEffectiveComposerMode(popoversStore, state);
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
      modeMenuOpen: popoversStore.modeMenuOpen,
      modePending: popoversStore.modePending,
      approvalMenuOpen: popoversStore.approvalMenuOpen,
      autoSend: currentAutoSend,
      hasPendingFileLock: Boolean(cp?.pendingFileLock),
      currentPlatformShort,
      composerIntroPlaceholderUsed,
      openQueueMenuId: popoversStore.openQueueMenuId,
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
          editQueuedItemInComposer(popoversStore, popoversDeps, qItem);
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
          closeQueueMoreMenu(popoversStore, root);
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
          if (popoversStore.openQueueMenuId === qItem.id) {
            closeQueueMoreMenu(popoversStore, root);
          }
          void controller
            .deleteQueuedFollowUp?.(qItem.id)
            .catch((err) => showToast(err instanceof Error ? err.message : String(err)));
        });

        const moreBtn = el(
          'button',
          `wb-queue-icon-btn wb-queue-more-btn ${popoversStore.openQueueMenuId === qItem.id ? 'active' : ''}`.trim(),
        ) as HTMLButtonElement;
        moreBtn.type = 'button';
        moreBtn.dataset.testid = 'wb-queued-msg-more';
        moreBtn.dataset.queueId = qItem.id;
        moreBtn.title = '更多操作';
        moreBtn.setAttribute('aria-label', '更多操作');
        moreBtn.setAttribute('aria-haspopup', 'menu');
        moreBtn.setAttribute(
          'aria-expanded',
          String(popoversStore.openQueueMenuId === qItem.id),
        );
        moreBtn.appendChild(createWorkbenchIcon('more-horizontal', 'wb-svg-icon'));
        moreBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          toggleQueueMoreMenu(popoversStore, popoversDeps, qItem, moreBtn);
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
      `wb-mode-pill is-${currentMode} ${popoversStore.modeMenuOpen ? 'open' : ''} ${popoversStore.modePending ? 'gcb-ux-pending' : ''}`.trim(),
    ) as HTMLButtonElement;
    modePill.type = 'button';
    modePill.dataset.testid = 'wb-mode-picker-btn';
    modePill.dataset.mode = currentMode;
    modePill.setAttribute('aria-haspopup', 'menu');
    modePill.setAttribute('aria-expanded', String(popoversStore.modeMenuOpen));
    modePill.setAttribute('aria-label', `当前模式：${currentModeMeta.label}`);
    modePill.title = `${currentModeMeta.label} 模式 — ${currentModeMeta.description}`;
    modePill.append(
      createWorkbenchIcon(currentModeMeta.icon, 'wb-svg-icon wb-mode-pill-icon'),
      el('span', 'wb-mode-pill-label', currentModeMeta.label),
      createWorkbenchIcon('chevron-down', 'wb-svg-icon wb-mode-pill-chevron'),
    );
    modePill.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleModePopover(popoversStore, popoversDeps, modePill);
    });

    const policyMeta = getApprovalPolicyMeta(currentApprovalPolicy);
    const approvalPill = el(
      'button',
      `wb-approval-pill is-${currentApprovalPolicy} ${popoversStore.approvalMenuOpen ? 'open' : ''}`.trim(),
    ) as HTMLButtonElement;
    approvalPill.type = 'button';
    approvalPill.dataset.testid = 'wb-approval-policy-btn';
    approvalPill.setAttribute('aria-haspopup', 'menu');
    approvalPill.setAttribute('aria-expanded', String(popoversStore.approvalMenuOpen));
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
      toggleApprovalPopover(popoversStore, popoversDeps, approvalPill);
    });

    const autoLabel = el('label', 'wb-muted');
    autoLabel.style.display = 'inline-flex';
    autoLabel.style.alignItems = 'center';
    autoLabel.style.gap = '4px';
    autoLabel.style.cursor = 'pointer';
    const autoBox = document.createElement('input');
    autoBox.type = 'checkbox';
    autoBox.checked = currentAutoSend;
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
      submitBtn.disabled = composerSendingLocked && submitBtn.dataset.composerAction !== 'stop';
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
    persistentComposerEl = comp;
    persistentTextareaEl = textarea;
    persistentComposerPlaceholder = textarea.placeholder;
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
    applyComposerSendingLockState(currentPlatformShort, {
      wasComposerFocused: activeTestId === 'wb-composer-input',
      selStart,
      selEnd,
    });

    // ================= RIGHT CONTEXT INSPECTOR =================
    const fleetCount = subagents.length + bgJobs.length;
    const rightHeaderSignature = JSON.stringify({
      rightEffectivelyOpen,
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
      if (rightEffectivelyOpen) {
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

    const activeDiffSessionId = cp?.sessionId ?? null;
    if (activeDiffSessionId !== lastDiffSessionId) {
      lastDiffSessionId = activeDiffSessionId;
      selectedDiffKey = null;
      collapsedDiffKeys.clear();
      pendingDiffJump = null;
      pendingDiffResetTop = false;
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
    if (!rightEffectivelyOpen && rightTab !== 'progress') {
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
      lastRightFleetStructuralSig = null;
      lastRightProgressStructuralSig = null;
    } else {
      const reversedLogs = [...(cp?.logs ?? [])].reverse();
      const currentMcpWorkspaceId =
        cp?.binding.workspaceId ??
        state?.preferences.selectedWorkspaceId ??
        state?.workspaces[0]?.workspaceId ??
        null;
      const fleetCapabilities = [
        Boolean(controller.stopSubagent),
        Boolean(controller.steerSubagent),
        Boolean(controller.applySubagentWorktree),
        Boolean(controller.discardSubagentWorktree),
        Boolean(controller.stopBackgroundJob),
        Boolean(controller.switchConversation),
      ] as const;
      const rightBodySignature = computeRightInspectorSignature({
        rightTab,
        checkpoint: cp,
        reversedLogs,
        subagents,
        bgJobs,
        selectedSubagentId,
        selectedLogIdx,
        diffViewMode,
        selectedDiffKey,
        collapsedDiffKeys,
        maxConcurrentWorkers: state?.preferences.maxConcurrentWorkers ?? null,
        aiTimeoutMs: state?.preferences.aiTimeoutMs ?? null,
        aiTimeoutMaxRetries: state?.preferences.aiTimeoutMaxRetries ?? null,
        fleetCapabilities,
        mcpHub: state?.mcpHub ?? null,
        mcpImportCandidates: state?.mcpImportCandidates ?? [],
        workspaceId: currentMcpWorkspaceId,
        showMcpAddForm,
        expandedMcpServers,
        followUpBehavior,
        workbenchModeScope: state?.preferences.workbenchModeScope,
        showInPageMinimizeButton: state?.preferences.showInPageMinimizeButton === true,
        showSidebarAccountEmail: state?.preferences.showSidebarAccountEmail === true,
        browserControlEnabled: state?.preferences.browserControlEnabled === true,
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

      const fleetStructuralSig =
        rightTab === 'fleet'
          ? computeFleetStructuralSignature({
              selectedSubagentId,
              subagents,
              bgJobs,
              pool: cp?.workerPoolStatus ?? null,
              maxWorkers: state?.preferences.maxConcurrentWorkers ?? null,
              aiTimeoutMs: state?.preferences.aiTimeoutMs ?? null,
              aiTimeoutMaxRetries: state?.preferences.aiTimeoutMaxRetries ?? null,
              caps: fleetCapabilities,
            })
          : null;

      const progressStructuralSig =
        rightTab === 'progress'
          ? computeProgressStructuralSignature({
              followUpBehavior,
              workbenchModeScope: state?.preferences.workbenchModeScope,
              showInPageMinimizeButton: state?.preferences.showInPageMinimizeButton === true,
              showSidebarAccountEmail: state?.preferences.showSidebarAccountEmail === true,
              compactNativePageHistory: state?.preferences.compactNativePageHistory !== false,
              currentApprovalPolicy,
              bootstrapIncludeLessonDisciplineRule:
                state?.preferences.bootstrapIncludeLessonDisciplineRule !== false,
              bootstrapIncludeGlobalLessons:
                state?.preferences.bootstrapIncludeGlobalLessons !== false,
              outFilter,
              compactionText,
              platform: cp?.platform ?? currentPlatform,
              canFailover: Boolean(controller.failoverPlatform),
              canUpdateFilter: Boolean(controller.updateOutputFilter),
            })
          : null;

      let patchedFleetInPlace = false;
      if (
        shouldRebuildRightBody &&
        rightTab === 'fleet' &&
        !layoutFreshlyMounted &&
        !viewKeyChanged &&
        selectedSubagentId === null &&
        fleetStructuralSig !== null &&
        fleetStructuralSig === lastRightFleetStructuralSig &&
        bgJobs.some((j) => j.status === 'running')
      ) {
        if (patchRunningBackgroundJobsInPlace(rBody, bgJobs)) {
          patchedFleetInPlace = true;
          lastRightBodySignature = rightBodySignature;
        }
      }

      let patchedProgressInPlace = false;
      if (
        shouldRebuildRightBody &&
        rightTab === 'progress' &&
        !layoutFreshlyMounted &&
        !viewKeyChanged &&
        progressStructuralSig !== null &&
        progressStructuralSig === lastRightProgressStructuralSig
      ) {
        if (patchProgressFeedbackInPlace(rBody, feedback)) {
          patchedProgressInPlace = true;
          lastRightBodySignature = rightBodySignature;
        }
      }

      if (shouldRebuildRightBody && !patchedFleetInPlace && !patchedProgressInPlace) {
        rightBodyRebuilt = true;
        const preserveRightScroll = !viewKeyChanged && lastRightBodyViewKey === rightBodyViewKey;
        const prevRightBodyScrollTop = preserveRightScroll ? rBody.scrollTop : 0;
        const prevRightBodyScrollLeft = preserveRightScroll ? rBody.scrollLeft : 0;
        const preservedDockCard =
          rightTab === 'progress' && preserveRightScroll
            ? (Array.from(rBody.children).find(
                (node): node is HTMLElement =>
                  node instanceof HTMLElement &&
                  node.dataset.testid === 'wb-dock-settings-card',
              ) ?? null)
            : null;
        const prevRightInnerScrolls = preserveRightScroll
          ? Array.from(
              rBody.querySelectorAll<HTMLElement>('.wb-diff-box, .wb-subagent-log-list, .wb-pre'),
            ).map((node) => ({
              top: node.scrollTop,
              left: node.scrollLeft,
              atBottom: node.scrollHeight - node.scrollTop - node.clientHeight <= 24,
              isRunningJobLog: node.dataset.jobRunning === '1',
            }))
          : [];

        const nextBodyFrag = document.createDocumentFragment();
        const nextBodyTarget = el('div');

        if (rightTab === 'diff') {
          renderDiffInspectorPane(nextBodyTarget, {
            modifiedFiles: cp?.modifiedFiles ?? [],
            hasCheckpoint: Boolean(cp),
            reversedLogs,
            subagents,
            viewMode: diffViewMode,
            selectedDiffKey,
            collapsedDiffKeys,
            onChangeViewMode: (nextMode) => {
              diffViewMode = nextMode;
              if (nextMode === 'single') {
                pendingDiffResetTop = true;
              } else if (selectedDiffKey) {
                pendingDiffJump = { key: selectedDiffKey, smooth: false };
              }
              persistUiState({ saveVisibility: false });
              render();
            },
            onSelectDiffKey: (nextKey, opts) => {
              selectedDiffKey = nextKey;
              collapsedDiffKeys.delete(nextKey);
              if (diffViewMode === 'single') {
                pendingDiffResetTop = true;
              } else if (opts?.scrollIntoView) {
                pendingDiffJump = { key: nextKey, smooth: true };
              }
              render();
            },
            onToggleCollapseDiff: (key) => {
              if (collapsedDiffKeys.has(key)) collapsedDiffKeys.delete(key);
              else collapsedDiffKeys.add(key);
              render();
            },
            onOpenFullscreen: (initialKey) => openDiffFullscreen(initialKey),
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
            showInPageMinimizeButton: state?.preferences.showInPageMinimizeButton === true,
            showSidebarAccountEmail: state?.preferences.showSidebarAccountEmail === true,
            browserControlEnabled: state?.preferences.browserControlEnabled === true,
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
            onSelectApprovalPolicy: (policy) =>
              selectApprovalPolicy(popoversStore, popoversDeps, policy),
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
          // Preserve any externally injected V8 Dock settings card in its exact slot BEFORE
          // `rBody.replaceChildren(...)` so `rBody.scrollHeight` never temporarily shrinks and
          // clamps `rBody.scrollTop` upward before the Dock enhancer runs!
          if (preservedDockCard) {
            const filterCard = nextBodyTarget.querySelector(
              '[data-testid="wb-output-filter-card"]',
            );
            if (filterCard && filterCard.parentElement === nextBodyTarget) {
              nextBodyTarget.insertBefore(preservedDockCard, filterCard);
            } else {
              nextBodyTarget.appendChild(preservedDockCard);
            }
          }
        }

        while (nextBodyTarget.firstChild) {
          nextBodyFrag.appendChild(nextBodyTarget.firstChild);
        }
        rBody.replaceChildren(nextBodyFrag);
        lastRightBodySignature = rightBodySignature;
        lastRightBodyViewKey = rightBodyViewKey;
        lastRightFleetStructuralSig = fleetStructuralSig;
        lastRightProgressStructuralSig = progressStructuralSig;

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
          const nextInnerScrolls = Array.from(
            rBody.querySelectorAll<HTMLElement>('.wb-diff-box, .wb-subagent-log-list, .wb-pre'),
          );
          for (let i = 0; i < nextInnerScrolls.length; i += 1) {
            const target = nextInnerScrolls[i]!;
            const saved = prevRightInnerScrolls[i];
            const isRunningJobLog = target.dataset.jobRunning === '1';
            if (isRunningJobLog && (!saved || saved.atBottom)) {
              target.scrollTop = target.scrollHeight;
            } else if (saved) {
              if (saved.top > 0) target.scrollTop = saved.top;
              if (saved.left > 0) target.scrollLeft = saved.left;
            }
          }
        }
      }
    }

    syncLiveElapsedTimer(
      isActiveRun || bgJobs.some((j) => j.status === 'running'),
    );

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
    const paneWidthKey = `${showLeft ? 1 : 0}|${showRight ? 1 : 0}|${savedPaneWidths.leftWidthPx ?? ''}|${savedPaneWidths.rightWidthPx ?? ''}|${Math.round(getLayoutContainerWidth(layout))}|${getViewportWidth()}`;
    if (layoutFreshlyMounted || paneWidthKey !== lastAppliedPaneWidthKey) {
      applyPaneWidths(layout);
    }
    if (pendingDiffResetTop) {
      pendingDiffResetTop = false;
      if (showRight && rightTab === 'diff') {
        rBody.scrollTop = 0;
        rBody.scrollLeft = 0;
      }
    } else if (pendingDiffJump) {
      const jump = pendingDiffJump;
      pendingDiffJump = null;
      if (showRight && rightTab === 'diff') {
        scrollContainerToDiffCard(rBody, jump.key, jump.smooth);
      }
    }

    if (diffFullscreenController.isOpen()) {
      diffFullscreenController.update(buildDiffFullscreenData());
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
    if (rebuiltSessList) {
      if (prevSessScrollTop > 0 && rebuiltSessList.scrollTop !== prevSessScrollTop) {
        rebuiltSessList.scrollTop = prevSessScrollTop;
      }
      if (prevSessScrollLeft > 0 && rebuiltSessList.scrollLeft !== prevSessScrollLeft) {
        rebuiltSessList.scrollLeft = prevSessScrollLeft;
      }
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
    reanchorFloatingPopoversAfterRender(popoversStore, popoversDeps, {
      shouldRebuildComposer,
      followUpQueue,
    });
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
      if (restored && !restored.disabled && document.activeElement !== restored) {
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
      const effective = applyPaneWidths(layout);
      syncAutoHideState(effective);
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
    } else {
      if (typeof persistedUi.showLeft === 'boolean') showLeft = persistedUi.showLeft;
    }
    if (persistedUi.rightTab) rightTab = persistedUi.rightTab;
    if (persistedUi.diffViewMode) diffViewMode = persistedUi.diffViewMode;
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
      syncOptimisticModeOnStateUpdate(popoversStore, next.preferences.mode);
      if (isEmbedded && next.inPageWorkbenchMode && next.inPageWorkbenchMode !== prevInPageMode) {
        if (next.inPageWorkbenchMode === 'split') {
          const hasSavedSplit = typeof persistedUi.splitShowLeft === 'boolean';
          if (hasSavedSplit) {
            showLeft = persistedUi.splitShowLeft ?? showLeft;
          } else if (window.innerWidth < 1080) {
            showLeft = false;
          }
          showRight = false;
          if (persistedUi.lastInPageMode !== 'split') {
            persistedUi = { ...persistedUi, lastInPageMode: 'split' };
            saveWorkbenchUiState(persistedUi);
          }
        } else if (next.inPageWorkbenchMode === 'full') {
          if (!diffFullscreenTempExpandedFromSplit) {
            if (typeof persistedUi.showLeft === 'boolean') showLeft = persistedUi.showLeft;
            if (persistedUi.lastInPageMode !== 'full') {
              persistedUi = { ...persistedUi, lastInPageMode: 'full' };
              saveWorkbenchUiState(persistedUi);
            }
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
    setHostSending(sending: boolean) {
      const next = Boolean(sending);
      if (hostSending === next) return;
      hostSending = next;
      applyComposerSendingLockState();
    },
    isComposerSendingLocked() {
      return composerSendingLocked;
    },
    deferFocusRestoreUntilUnlocked() {
      if (composerSendingLocked) {
        restoreComposerFocusOnUnlock = true;
      }
    },
  };
}
