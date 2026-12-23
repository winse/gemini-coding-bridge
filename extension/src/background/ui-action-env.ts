import { AccountIdentity } from '../adapter/common/account';
import { ConversationSnapshot } from '../adapter/common/types';
import { MultiTaskSessionManager, TabSessionSlot } from '../agent/session-manager';
import { GeminiUsageService } from './gemini-usage-service';
import { McpCatalogRegistry, McpHubSnapshot, McpImportCandidate } from '../mcp/catalog';
import {
  DockAgentConfigSnapshot,
  HostHelloInfo,
  NativeHostClient,
  OutputFilterSnapshot,
  WorkspaceSummary,
} from '../native/client';
import {
  BridgeDashboardState,
  InPageWorkbenchMode,
  SidePanelActionMessage,
} from '../runtime-messages';
import { HostMirroredCheckpointStore } from '../storage/host-mirror-store';
import { TaskCheckpoint } from '../storage/indexeddb';
import { WebModelPlatform } from '../storage/preferences';
import { LocalProjectRecord, ProjectFolderRef } from '../storage/projects';
import { DockDispatcher } from '../subagent/dock-dispatcher';
import { ManagedWorkerTabPool } from '../subagent/tab-pool';
import { ModelTabRef, TabMessagingAdapter } from './tab-adapter';

export interface BuildDashboardStateOptions {
  includeInPageMode?: boolean;
  allowCachedSidebar?: boolean;
  prefetchedSnapshot?: ConversationSnapshot | null;
  preferFreshCachedSnapshot?: boolean;
}

export interface BackgroundActionEnv {
  readonly hostClient: NativeHostClient;
  readonly store: HostMirroredCheckpointStore;
  readonly mcpCatalog: McpCatalogRegistry;
  readonly workerAdaptersByTabId: Map<number, TabMessagingAdapter>;
  readonly workerPool: ManagedWorkerTabPool;
  readonly sessionManager: MultiTaskSessionManager<TabMessagingAdapter>;
  readonly dockDispatcher: DockDispatcher;
  readonly pendingDraftWorkspaceIds: Set<string>;
  readonly uiPorts: Set<chrome.runtime.Port>;
  readonly usageService: GeminiUsageService;

  hostConnected: boolean;
  hostError: string | null;
  hostInfo: HostHelloInfo | null;
  outputFilter: OutputFilterSnapshot | null;
  workspaces: WorkspaceSummary[];
  dockAgentStatus: DockAgentConfigSnapshot | null;
  projects: LocalProjectRecord[];
  mcpHub: McpHubSnapshot;
  mcpImportCandidates: McpImportCandidate[];
  uiDisconnectTimer: ReturnType<typeof setTimeout> | null;
  recentSessionsDirty: boolean;

  resolveTabAccount(tabId: number, opts?: { waitForEmail?: boolean }): Promise<AccountIdentity | null>;
  refreshToolbarBadge(): void;
  pullProjectsFromHost(): Promise<void>;
  syncProjectsWithWorkspaces(opts?: { pullFromHost?: boolean }): Promise<LocalProjectRecord[]>;
  resolveRuntimeProjectInfo(opts: {
    projectId?: string | null;
    workspaceId?: string | null;
  }): {
    projectId?: string;
    projectNameOverride?: string;
    projectFolders?: ProjectFolderRef[];
  };
  clearDeletedProjectOnSlots(deletedProjectId: string, replacementProjectId: string | null): void;
  probeReady(tabId: number, platform: WebModelPlatform, timeoutMs?: number): Promise<void>;
  readTabWorkbenchMode(tabId: number): Promise<InPageWorkbenchMode | null>;
  ensureInPageWorkbenchOpen(
    tabId: number,
    platform: WebModelPlatform,
    preferredMode?: InPageWorkbenchMode | null,
    waitTimeoutMs?: number,
    opts?: {
      conversationKey?: string | null;
      respectSavedState?: boolean;
    },
  ): Promise<void>;
  resolveModelTabById(tabId: number): Promise<ModelTabRef | null>;
  resolveActiveModelTabAnyPlatform(): Promise<ModelTabRef | null>;
  findExistingPlatformTab(
    targetPlatform: WebModelPlatform,
    opts?: { preferIdle?: boolean; preferBlankNewChat?: boolean; excludeTabId?: number },
  ): Promise<ModelTabRef | null>;
  findOrCreatePlatformTab(
    targetPlatform: WebModelPlatform,
    activateTab?: boolean,
    opts?: {
      preferIdle?: boolean;
      preferBlankNewChat?: boolean;
      url?: string;
      excludeTabId?: number;
    },
  ): Promise<{ tabId: number; created: boolean }>;
  recordClientFocus(sender: chrome.runtime.MessageSender | undefined, modelTabId: number | null): void;
  resolveSenderTargetTab(
    sender: chrome.runtime.MessageSender | undefined,
    explicitTabId?: number,
    opts?: { fallbackAnyTab?: boolean; platformOverride?: WebModelPlatform },
  ): Promise<ModelTabRef | null>;
  resolveControlSlot(
    sender: chrome.runtime.MessageSender | undefined,
    explicitTabId?: number,
  ): Promise<{ slot: TabSessionSlot<TabMessagingAdapter>; target: ModelTabRef } | null>;
  hasPersistedWorkbenchConversation(
    platform: WebModelPlatform,
    conversationKey: string,
    accountKey?: string | null,
  ): Promise<boolean>;
  /** Adopts a native "branch conversation" fork of a known Workbench thread on this tab (inherits history/rounds). */
  tryAdoptBranchedConversation?(
    target: ModelTabRef,
    opts?: {
      snapshot?: ConversationSnapshot | null;
      accountKey?: string | null;
      ignoreSuppression?: boolean;
      /** Stop the previous task's live jobs/subagents/approval first (explicit user send in the branch). */
      stopLiveWork?: boolean;
    },
  ): Promise<TaskCheckpoint | null>;
  syncTabConversationHistory(
    target: ModelTabRef | null | undefined,
    opts?: {
      retryIfEmpty?: boolean;
      ignoreSuppression?: boolean;
      prefetchedSnapshot?: ConversationSnapshot | null;
      waitForEmail?: boolean;
    },
  ): Promise<TaskCheckpoint | null>;
  refreshHostConnection(): Promise<void>;
  reloadSelectorOverrides?(): Promise<void>;
  buildDashboardState(
    preferredTarget?: ModelTabRef | null,
    opts?: BuildDashboardStateOptions,
  ): Promise<BridgeDashboardState>;
  broadcastDashboardState(): Promise<void>;
  upsertCachedCheckpoint?(cp: TaskCheckpoint | null): void;
  invalidateSidebarCache?(tabId?: number): void;
}

export interface UiActionInvocation {
  msg: SidePanelActionMessage;
  sender: chrome.runtime.MessageSender;
  sendResponse: (response?: unknown) => void;
  senderHostTab: ModelTabRef | null;
  isEmbedded: boolean;
  isStandaloneWorkbench: boolean;
  isSidePanel: boolean;
  stateFor: (
    explicitTarget?: ModelTabRef | null,
    opts?: Omit<BuildDashboardStateOptions, 'includeInPageMode'>,
  ) => Promise<BridgeDashboardState>;
}
