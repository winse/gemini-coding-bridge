import { AdapterEvent, PlatformAdapter } from '../adapter/common/types';
import { McpCatalogRegistry } from '../mcp/catalog';
import { PermissionMode, ToolClient, WorkspaceSummary } from '../native/client';
import { ErrorCode, PROTOCOL_VERSION } from '../protocol/schemas';
import { LiveTaskSummary } from '../runtime-messages';
import {
  isAttentionPausedCheckpoint,
  isAutoSendingCheckpoint,
  isPendingManualSendCheckpoint,
} from '../sidepanel/feedback-model';
import {
  isExternalNonWorkbenchCheckpoint,
  SessionThreadSummary,
  summarizeRecentSessions,
} from '../storage/history-sync';
import { CheckpointStore, TaskCheckpoint } from '../storage/indexeddb';
import { ApprovalPolicy, WebModelPlatform } from '../storage/preferences';
import { LocalProjectRecord, ProjectFolderRef } from '../storage/projects';
import { ScopedWorkerTabPool, WorkerTabPool } from '../subagent/tab-pool';
import { normalizeProjectKey, resolveSidebarProjectMeta } from '../workbench/sidebar-model';
import { isCheckpointMatchingTabConversation } from '../workbench/timeline';
import {
  AgentRuntime,
  AgentRuntimeConfig,
  isActiveAgentState,
  SubagentOrchestratorDelegate,
} from './loop';
import { stripCompanionFolderSessionSuffix } from './file-lock';

export interface ResolveStartTaskPlanInput {
  checkpoint: TaskCheckpoint | null | undefined;
  platform: WebModelPlatform;
  conversationKey: string;
  tabId: number;
  documentId?: string;
  isSuppressedConversation: boolean;
  forceNewSession?: boolean;
  fallbackWorkspaceId: string | null;
}

export interface StartTaskPlan {
  workspaceId: string | null;
  matchedCheckpoint: TaskCheckpoint | null;
  shouldAutoContinue: boolean;
}

/**
 * Resolves the authoritative workspace and auto-continuation behavior when launching/sending a task
 * on a tab. An existing conversation thread ALWAYS stays locked to its own `binding.workspaceId`
 * so switching the default workspace or clicking another folder can never hijack the thread.
 */
export function resolveStartTaskPlan(input: ResolveStartTaskPlanInput): StartTaskPlan {
  const cp = input.checkpoint;
  const matchedCheckpoint =
    !input.isSuppressedConversation &&
    cp &&
    !isExternalNonWorkbenchCheckpoint(cp) &&
    cp.state !== 'IDLE' &&
    isCheckpointMatchingTabConversation(cp, {
      platform: input.platform,
      conversationKey: input.conversationKey,
      tabId: input.tabId,
      documentId: input.documentId,
    })
      ? cp
      : null;

  const workspaceId = matchedCheckpoint?.binding.workspaceId || input.fallbackWorkspaceId;
  const shouldAutoContinue = Boolean(
    !input.forceNewSession &&
      matchedCheckpoint &&
      !isActiveAgentState(matchedCheckpoint.state) &&
      (matchedCheckpoint.state === 'COMPLETED' ||
        (matchedCheckpoint.state === 'PAUSED' &&
          !matchedCheckpoint.pendingOutboundText &&
          !matchedCheckpoint.pendingApproval &&
          !matchedCheckpoint.routeMismatchPaused)),
  );

  return {
    workspaceId,
    matchedCheckpoint,
    shouldAutoContinue,
  };
}

export interface ProjectDeletionTarget {
  projectKey: string;
  projectId?: string | null;
  workspaceId?: string | null;
  folderWorkspaceIds?: readonly string[];
  workspaces: readonly WorkspaceSummary[];
  projects?: readonly LocalProjectRecord[];
}

export interface DeleteProjectResult {
  deletedSessionKeys: string[];
  deletedCheckpointCount: number;
}

function matchesProjectCheckpoint(
  cp: TaskCheckpoint,
  target: ProjectDeletionTarget,
): boolean {
  if (target.projectId && cp.projectId && cp.projectId === target.projectId) {
    return true;
  }
  const targetKey = normalizeProjectKey(target.projectKey);
  const meta = resolveSidebarProjectMeta(
    cp.binding.workspaceId,
    cp.projectName,
    target.workspaces,
    target.projects,
    cp.projectId,
  );
  if (meta.projectKey === targetKey) {
    return true;
  }
  if (target.projectId && meta.projectId && meta.projectId === target.projectId) {
    return true;
  }
  const wsIds = new Set<string>();
  if (target.workspaceId) wsIds.add(target.workspaceId);
  for (const id of target.folderWorkspaceIds ?? []) wsIds.add(id);
  if (wsIds.size > 0 && wsIds.has(cp.binding.workspaceId) && !(cp.projectName ?? '').trim()) {
    return true;
  }
  return false;
}

export interface TabAdapterLike extends PlatformAdapter {
  setTargetTab(tabId: number | null, platform?: WebModelPlatform): void;
  getTargetTab(): number | null;
  setPreferredPlatform(platform: WebModelPlatform): void;
  getPreferredPlatform(): WebModelPlatform;
  dispatchFromTrustedTab?(
    tabId: number,
    senderDocumentId: string | undefined,
    event: AdapterEvent,
    senderPlatform?: WebModelPlatform,
  ): void;
}

export interface SlotOrchestratorHandle extends SubagentOrchestratorDelegate {
  setApprovalPolicy?(policy: ApprovalPolicy): void;
  setTimeoutPolicy?(patch: { aiTimeoutMs?: number; aiTimeoutMaxRetries?: number }): void;
  handleWorkerTabClosed?(tabId: number): Promise<void>;
}

export interface TabSessionSlot<TAdapter extends TabAdapterLike = TabAdapterLike> {
  tabId: number;
  platform: WebModelPlatform;
  adapter: TAdapter;
  runtime: AgentRuntime;
  orchestrator: SlotOrchestratorHandle | null;
  scopedPool: ScopedWorkerTabPool | null;
  suppressedAutoSyncKey: string | null;
  syncInFlight: Promise<TaskCheckpoint | null> | null;
  selectedWorkspaceId: string | null;
  selectedProjectId?: string | null;
  reloadingForBoundResume: boolean;
  lastActivityAtMs: number;
  unsubscribeRuntime: () => void;
}

export interface RuntimePolicyDefaults {
  approvalPolicy?: ApprovalPolicy;
  aiTimeoutMs?: number;
  aiTimeoutMaxRetries?: number;
}

export interface MultiTaskSessionManagerOptions<TAdapter extends TabAdapterLike> {
  host: ToolClient;
  store: CheckpointStore;
  mcpCatalog?: McpCatalogRegistry;
  sharedWorkerPool?: WorkerTabPool;
  runtimeConfig?: Omit<AgentRuntimeConfig, 'mcpCatalog' | 'subagentContext'>;
  createAdapter(tabId: number, platform: WebModelPlatform): TAdapter;
  createOrchestrator?(params: {
    slot: { readonly tabId: number; readonly platform: WebModelPlatform };
    runtime: AgentRuntime;
    scopedPool: ScopedWorkerTabPool;
    host: ToolClient;
    mcpCatalog: McpCatalogRegistry;
    policies: RuntimePolicyDefaults;
  }): SlotOrchestratorHandle;
  onSlotStateChanged?(slot: TabSessionSlot<TAdapter>, checkpoint: TaskCheckpoint | null): void;
  onAnyStateChanged?(): void;
}

function hasLiveSubagents(cp: TaskCheckpoint): boolean {
  return (cp.subagents ?? []).some(
    (s) => s.status === 'running' || s.status === 'queued' || s.status === 'waiting_approval',
  );
}

function extractFallbackTitle(cp: TaskCheckpoint): string | undefined {
  const direct = cp.title?.trim();
  if (direct) return direct;
  for (const msg of cp.messages ?? []) {
    if (msg.role !== 'user') continue;
    for (const part of msg.parts) {
      if (part.kind !== 'text') continue;
      const line = part.text
        .replace(/\r\n/g, '\n')
        .split('\n')
        .map((l) => l.replace(/^[#>*\-\s]+/, '').replace(/[`*_~]/g, '').replace(/\s+/g, ' ').trim())
        .find((l) => l.length > 0);
      if (line) {
        return line.length > 80 ? `${line.slice(0, 77)}...` : line;
      }
    }
  }
  return undefined;
}

/**
 * Coordinates multiple independent per-tab `AgentRuntime` instances over ONE shared
 * `CheckpointStore` (IndexedDB), ONE multiplexed `ToolClient` (Native Host), and ONE
 * bounded `WorkerTabPool` (via per-slot `ScopedWorkerTabPool` isolation).
 *
 * Guarantees:
 * - Tab A and Tab B (across windows, Gemini Web, or Google AI Studio) execute full multi-round
 *   tool loops truly concurrently without cancelling or overwriting each other.
 * - All slots persist to the exact same checkpoint store, keyed uniquely by `sessionId`.
 * - Two tabs cannot run conflicting active loops against the exact same non-new conversation key,
 *   while unlimited brand-new (`conv:new`) conversations can launch in parallel.
 * - Startup recovery reconciles EVERY interrupted active checkpoint in the store so no zombie
 *   "running" dots linger after a browser or MV3 service-worker restart.
 */
export class MultiTaskSessionManager<TAdapter extends TabAdapterLike = TabAdapterLike> {
  private readonly slotsByTabId = new Map<number, TabSessionSlot<TAdapter>>();
  private readonly mcpCatalog: McpCatalogRegistry;
  private policyDefaults: RuntimePolicyDefaults = {};
  private globalUiConnected = false;
  private fallbackLatestCheckpoint: TaskCheckpoint | null = null;

  constructor(private readonly options: MultiTaskSessionManagerOptions<TAdapter>) {
    this.mcpCatalog = options.mcpCatalog ?? new McpCatalogRegistry();
  }

  getSlot(tabId: number): TabSessionSlot<TAdapter> | undefined {
    return this.slotsByTabId.get(tabId);
  }

  hasSlot(tabId: number): boolean {
    return this.slotsByTabId.has(tabId);
  }

  getAllSlots(): TabSessionSlot<TAdapter>[] {
    return Array.from(this.slotsByTabId.values());
  }

  get slotCount(): number {
    return this.slotsByTabId.size;
  }

  getOrCreateSlot(tabId: number, platform: WebModelPlatform): TabSessionSlot<TAdapter> {
    const existing = this.slotsByTabId.get(tabId);
    if (existing) {
      if (existing.platform !== platform && !this.isTabRunning(tabId)) {
        existing.platform = platform;
        existing.adapter.setPreferredPlatform(platform);
        existing.adapter.setTargetTab(tabId, platform);
      }
      return existing;
    }

    const adapter = this.options.createAdapter(tabId, platform);
    adapter.setPreferredPlatform(platform);
    adapter.setTargetTab(tabId, platform);

    const runtime = new AgentRuntime(adapter, this.options.host, this.options.store, {
      ...this.options.runtimeConfig,
      approvalPolicy: this.policyDefaults.approvalPolicy ?? this.options.runtimeConfig?.approvalPolicy,
      aiTimeoutMs: this.policyDefaults.aiTimeoutMs ?? this.options.runtimeConfig?.aiTimeoutMs,
      aiTimeoutMaxRetries:
        this.policyDefaults.aiTimeoutMaxRetries ?? this.options.runtimeConfig?.aiTimeoutMaxRetries,
      mcpCatalog: this.mcpCatalog,
    });
    runtime.setUiPanelConnected(this.globalUiConnected);

    const slot: TabSessionSlot<TAdapter> = {
      tabId,
      platform,
      adapter,
      runtime,
      orchestrator: null,
      scopedPool: null,
      suppressedAutoSyncKey: null,
      syncInFlight: null,
      selectedWorkspaceId: null,
      selectedProjectId: null,
      reloadingForBoundResume: false,
      lastActivityAtMs: Date.now(),
      unsubscribeRuntime: () => undefined,
    };

    if (this.options.sharedWorkerPool && this.options.createOrchestrator) {
      const scopedPool = new ScopedWorkerTabPool(this.options.sharedWorkerPool, () => ({
        platform: slot.runtime.getCheckpoint()?.platform ?? slot.platform,
        ownerTabId: slot.tabId,
      }));
      const orchestrator = this.options.createOrchestrator({
        slot,
        runtime,
        scopedPool,
        host: this.options.host,
        mcpCatalog: this.mcpCatalog,
        policies: { ...this.policyDefaults },
      });
      slot.scopedPool = scopedPool;
      slot.orchestrator = orchestrator;
      runtime.attachOrchestrator(orchestrator);
    }

    let initialized = false;
    slot.unsubscribeRuntime = runtime.subscribe((cp) => {
      if (!initialized) {
        initialized = true;
        return;
      }
      slot.lastActivityAtMs = Date.now();
      if (cp) {
        this.fallbackLatestCheckpoint = cp;
      }
      this.options.onSlotStateChanged?.(slot, cp);
      this.options.onAnyStateChanged?.();
    });

    this.slotsByTabId.set(tabId, slot);
    return slot;
  }

  isTabRunning(tabId: number): boolean {
    const cp = this.slotsByTabId.get(tabId)?.runtime.getCheckpoint();
    return Boolean(cp && (isActiveAgentState(cp.state) || cp.state === 'STOPPING'));
  }

  getRunningTabIds(): number[] {
    const ids: number[] = [];
    for (const slot of this.slotsByTabId.values()) {
      const cp = slot.runtime.getCheckpoint();
      if (cp && (isActiveAgentState(cp.state) || cp.state === 'STOPPING')) {
        ids.push(slot.tabId);
      }
    }
    return ids;
  }

  getActiveRunningCount(): number {
    return this.getRunningTabIds().length;
  }

  isSessionActivelyRunning(ownerSessionId: string): boolean {
    const baseId = stripCompanionFolderSessionSuffix(ownerSessionId.trim());
    if (!baseId) return false;
    for (const slot of this.slotsByTabId.values()) {
      const cp = slot.runtime.getCheckpoint();
      if (!cp || isExternalNonWorkbenchCheckpoint(cp)) continue;
      if (cp.sessionId === baseId) {
        return isActiveAgentState(cp.state) || cp.state === 'STOPPING';
      }
      const matchedSub = (cp.subagents ?? []).find((s) => s.childSessionId === baseId);
      if (matchedSub) {
        return (
          matchedSub.status === 'running' ||
          matchedSub.status === 'queued' ||
          matchedSub.status === 'waiting_approval'
        );
      }
    }
    return false;
  }

  markSessionNeedsHostRebind(ownerSessionId: string): void {
    const baseId = stripCompanionFolderSessionSuffix(ownerSessionId.trim());
    if (!baseId) return;
    for (const slot of this.slotsByTabId.values()) {
      const cp = slot.runtime.getCheckpoint();
      if (cp && cp.sessionId === baseId) {
        slot.runtime.markNeedsHostRebind();
      }
    }
  }

  findSlotByConversation(
    platform: WebModelPlatform,
    conversationKey: string,
    opts?: { activeOnly?: boolean; excludeTabId?: number },
  ): TabSessionSlot<TAdapter> | undefined {
    if (!conversationKey || conversationKey === 'conv:new') {
      return undefined;
    }
    let bestIdle: TabSessionSlot<TAdapter> | undefined;
    for (const slot of this.slotsByTabId.values()) {
      if (opts?.excludeTabId !== undefined && slot.tabId === opts.excludeTabId) continue;
      const cp = slot.runtime.getCheckpoint();
      if (!cp) continue;
      if ((cp.platform ?? 'gemini') !== platform) continue;
      if (cp.binding.conversationKey !== conversationKey) continue;
      if (isActiveAgentState(cp.state) || cp.state === 'STOPPING') {
        return slot;
      }
      if (!opts?.activeOnly) {
        if (!bestIdle || (cp.updatedAtMs ?? 0) > (bestIdle.runtime.getCheckpoint()?.updatedAtMs ?? 0)) {
          bestIdle = slot;
        }
      }
    }
    return opts?.activeOnly ? undefined : bestIdle;
  }

  findConflictingActiveSlot(
    platform: WebModelPlatform,
    conversationKey: string,
    requesterTabId: number,
  ): TabSessionSlot<TAdapter> | undefined {
    return this.findSlotByConversation(platform, conversationKey, {
      activeOnly: true,
      excludeTabId: requesterTabId,
    });
  }

  assertNoConflictingActiveRun(
    platform: WebModelPlatform,
    conversationKey: string,
    requesterTabId: number,
  ): void {
    const conflict = this.findConflictingActiveSlot(platform, conversationKey, requesterTabId);
    if (!conflict) return;
    const shortKey = conversationKey.replace(/^(?:conv:|aistudio:(?:prompt|app):)/, '').slice(0, 8);
    throw new Error(
      `该会话 (${shortKey}) 正在另一标签页运行中，请直接从左侧栏切换到对应会话查看或操作，避免重复发送串话`,
    );
  }

  getMostRecentSlot(opts?: { preferActive?: boolean }): TabSessionSlot<TAdapter> | undefined {
    let bestActive: TabSessionSlot<TAdapter> | undefined;
    let bestAny: TabSessionSlot<TAdapter> | undefined;
    for (const slot of this.slotsByTabId.values()) {
      const cp = slot.runtime.getCheckpoint();
      const score = Math.max(slot.lastActivityAtMs, cp?.updatedAtMs ?? 0);
      if (cp && (isActiveAgentState(cp.state) || cp.state === 'STOPPING')) {
        const prevScore = bestActive
          ? Math.max(bestActive.lastActivityAtMs, bestActive.runtime.getCheckpoint()?.updatedAtMs ?? 0)
          : -1;
        if (score >= prevScore) bestActive = slot;
      }
      const prevAny = bestAny
        ? Math.max(bestAny.lastActivityAtMs, bestAny.runtime.getCheckpoint()?.updatedAtMs ?? 0)
        : -1;
      if (score >= prevAny) bestAny = slot;
    }
    return opts?.preferActive && bestActive ? bestActive : bestAny;
  }

  setGlobalUiConnected(connected: boolean): void {
    this.globalUiConnected = connected;
    for (const slot of this.slotsByTabId.values()) {
      if (!connected && slot.reloadingForBoundResume) {
        continue;
      }
      slot.runtime.setUiPanelConnected(connected);
    }
  }

  isAnySlotReloadingForResume(): boolean {
    for (const slot of this.slotsByTabId.values()) {
      if (slot.reloadingForBoundResume) return true;
    }
    return false;
  }

  async applyDefaultPolicies(
    policies: RuntimePolicyDefaults,
    opts?: { applyApprovalToExisting?: boolean },
  ): Promise<void> {
    this.policyDefaults = { ...this.policyDefaults, ...policies };
    const tasks: Promise<void>[] = [];
    for (const slot of this.slotsByTabId.values()) {
      const runtimePatch: {
        approvalPolicy?: ApprovalPolicy;
        aiTimeoutMs?: number;
        aiTimeoutMaxRetries?: number;
      } = {};
      if (opts?.applyApprovalToExisting && policies.approvalPolicy !== undefined) {
        runtimePatch.approvalPolicy = policies.approvalPolicy;
        slot.orchestrator?.setApprovalPolicy?.(policies.approvalPolicy);
      }
      if (policies.aiTimeoutMs !== undefined) {
        runtimePatch.aiTimeoutMs = policies.aiTimeoutMs;
      }
      if (policies.aiTimeoutMaxRetries !== undefined) {
        runtimePatch.aiTimeoutMaxRetries = policies.aiTimeoutMaxRetries;
      }
      if (
        policies.aiTimeoutMs !== undefined ||
        policies.aiTimeoutMaxRetries !== undefined
      ) {
        slot.orchestrator?.setTimeoutPolicy?.({
          aiTimeoutMs: policies.aiTimeoutMs,
          aiTimeoutMaxRetries: policies.aiTimeoutMaxRetries,
        });
      }
      if (Object.keys(runtimePatch).length > 0) {
        tasks.push(slot.runtime.setPreferences(runtimePatch));
      }
    }
    await Promise.all(tasks);
  }

  async updatePreferencesForSlot(
    targetTabId: number | null,
    patch: {
      mode?: PermissionMode;
      approvalPolicy?: ApprovalPolicy;
      autoSend?: boolean;
      aiTimeoutMs?: number;
      aiTimeoutMaxRetries?: number;
    },
  ): Promise<void> {
    if (patch.approvalPolicy !== undefined) {
      this.policyDefaults.approvalPolicy = patch.approvalPolicy;
    }
    if (patch.aiTimeoutMs !== undefined) {
      this.policyDefaults.aiTimeoutMs = patch.aiTimeoutMs;
    }
    if (patch.aiTimeoutMaxRetries !== undefined) {
      this.policyDefaults.aiTimeoutMaxRetries = patch.aiTimeoutMaxRetries;
    }

    // Timeout settings apply globally to all live runtimes & orchestrators.
    if (patch.aiTimeoutMs !== undefined || patch.aiTimeoutMaxRetries !== undefined) {
      await Promise.all(
        Array.from(this.slotsByTabId.values()).map(async (slot) => {
          slot.orchestrator?.setTimeoutPolicy?.({
            aiTimeoutMs: patch.aiTimeoutMs,
            aiTimeoutMaxRetries: patch.aiTimeoutMaxRetries,
          });
          await slot.runtime.setPreferences({
            aiTimeoutMs: patch.aiTimeoutMs,
            aiTimeoutMaxRetries: patch.aiTimeoutMaxRetries,
          });
        }),
      );
    }

    // Per-task mode / autoSend / approvalPolicy apply ONLY to the requesting tab's slot
    // so toggling one tab to Agent/Full-access never alters an unrelated running tab.
    const targetSlot = targetTabId !== null ? this.slotsByTabId.get(targetTabId) : undefined;
    if (targetSlot) {
      if (patch.approvalPolicy !== undefined) {
        targetSlot.orchestrator?.setApprovalPolicy?.(patch.approvalPolicy);
      }
      const slotPatch: {
        mode?: PermissionMode;
        approvalPolicy?: ApprovalPolicy;
        autoSend?: boolean;
      } = {};
      if (patch.mode !== undefined) slotPatch.mode = patch.mode;
      if (patch.approvalPolicy !== undefined) slotPatch.approvalPolicy = patch.approvalPolicy;
      if (patch.autoSend !== undefined) slotPatch.autoSend = patch.autoSend;
      if (Object.keys(slotPatch).length > 0) {
        await targetSlot.runtime.setPreferences(slotPatch);
      }
    }
  }

  hasBoundCheckpoint(tabId: number): boolean {
    const cp = this.slotsByTabId.get(tabId)?.runtime.getCheckpoint();
    return Boolean(cp && cp.state !== 'IDLE' && cp.binding.workspaceId);
  }

  setSlotWorkspace(tabId: number, workspaceId: string | null): void {
    const slot = this.slotsByTabId.get(tabId);
    if (slot) {
      slot.selectedWorkspaceId = workspaceId;
    }
  }

  getEffectiveWorkspaceId(tabId: number | null, fallbackWorkspaceId: string | null): string | null {
    if (tabId !== null) {
      const slot = this.slotsByTabId.get(tabId);
      if (slot?.selectedWorkspaceId) {
        return slot.selectedWorkspaceId;
      }
    }
    return fallbackWorkspaceId;
  }

  assertNoRunningTasksForProject(
    params: ProjectDeletionTarget & { includeLocalSessions?: boolean },
  ): void {
    const checkLocal = params.includeLocalSessions !== false;
    const revokedWsSet = new Set<string>();
    if (params.workspaceId) revokedWsSet.add(params.workspaceId);
    for (const id of params.folderWorkspaceIds ?? []) revokedWsSet.add(id);

    for (const slot of this.slotsByTabId.values()) {
      const cp = slot.runtime.getCheckpoint();
      if (!cp || isExternalNonWorkbenchCheckpoint(cp)) continue;
      if (!isActiveAgentState(cp.state) && cp.state !== 'STOPPING') continue;
      const matchesWs =
        revokedWsSet.size > 0 &&
        (revokedWsSet.has(cp.binding.workspaceId) ||
          Boolean(cp.projectFolders?.some((f) => revokedWsSet.has(f.workspaceId))));
      const matchesLocal = checkLocal && matchesProjectCheckpoint(cp, params);
      if (matchesWs || matchesLocal) {
        throw new Error('该项目文件夹下有任务正在运行，请先停止后再删除');
      }
    }
  }

  assertNoRunningTasksForWorkspaces(workspaceIds: readonly string[], reason?: string): void {
    if (workspaceIds.length === 0) return;
    const set = new Set(workspaceIds);
    for (const slot of this.slotsByTabId.values()) {
      const cp = slot.runtime.getCheckpoint();
      if (!cp || isExternalNonWorkbenchCheckpoint(cp)) continue;
      if (!isActiveAgentState(cp.state) && cp.state !== 'STOPPING') continue;
      if (
        set.has(cp.binding.workspaceId) ||
        cp.projectFolders?.some((f) => set.has(f.workspaceId))
      ) {
        throw new Error(reason ?? '目标文件夹下有任务正在运行，请先停止后再移除');
      }
    }
  }

  async syncProjectMetadataAcrossCheckpoints(params: {
    projectId: string;
    projectName: string;
    projectFolders: ProjectFolderRef[];
    previousFolderWorkspaceIds?: readonly string[];
  }): Promise<void> {
    const folderSet = new Set<string>([
      ...params.projectFolders.map((f) => f.workspaceId),
      ...(params.previousFolderWorkspaceIds ?? []),
    ]);
    for (const slot of this.slotsByTabId.values()) {
      const cp = slot.runtime.getCheckpoint();
      if (!cp || isExternalNonWorkbenchCheckpoint(cp)) continue;
      const belongs =
        cp.projectId === params.projectId ||
        (!cp.projectId &&
          folderSet.has(cp.binding.workspaceId) &&
          params.projectFolders.some(
            (f) => f.name.trim().toLowerCase() === cp.projectName.trim().toLowerCase(),
          ));
      if (belongs) {
        await slot.runtime.updateProjectMetadata({
          projectId: params.projectId,
          projectName: params.projectName,
          projectFolders: params.projectFolders,
        });
      }
    }
    if (this.options.store.listCheckpoints) {
      const all = await this.options.store.listCheckpoints().catch(() => []);
      for (const item of all) {
        if (item.projectId !== params.projectId) continue;
        if (
          item.projectName !== params.projectName ||
          JSON.stringify(item.projectFolders ?? []) !== JSON.stringify(params.projectFolders)
        ) {
          await this.options.store
            .saveCheckpoint(
              {
                ...item,
                projectName: params.projectName,
                projectFolders: params.projectFolders.map((f) => ({ ...f })),
              },
              { updateLatest: false, preserveUpdatedAt: true },
            )
            .catch(() => undefined);
        }
      }
    }
    if (this.fallbackLatestCheckpoint?.projectId === params.projectId) {
      this.fallbackLatestCheckpoint = {
        ...this.fallbackLatestCheckpoint,
        projectName: params.projectName,
        projectFolders: params.projectFolders.map((f) => ({ ...f })),
      };
    }
  }

  clearRevokedWorkspace(revokedWorkspaceId: string, replacementWorkspaceId: string | null): void {
    for (const slot of this.slotsByTabId.values()) {
      if (slot.selectedWorkspaceId === revokedWorkspaceId) {
        slot.selectedWorkspaceId = replacementWorkspaceId;
      }
    }
  }

  syncAllSubagentSnapshots(): void {
    for (const slot of this.slotsByTabId.values()) {
      slot.runtime.syncSubagentSnapshot();
    }
  }

  async handleWorkerTabClosed(workerTabId: number, ownerTabId?: number): Promise<void> {
    if (ownerTabId !== undefined) {
      const owner = this.slotsByTabId.get(ownerTabId);
      if (owner?.orchestrator?.handleWorkerTabClosed) {
        await owner.orchestrator.handleWorkerTabClosed(workerTabId);
        return;
      }
    }
    await Promise.all(
      Array.from(this.slotsByTabId.values()).map((slot) =>
        slot.orchestrator?.handleWorkerTabClosed?.(workerTabId).catch(() => undefined),
      ),
    );
  }

  async handleTabClosed(closedTabId: number): Promise<boolean> {
    const slot = this.slotsByTabId.get(closedTabId);
    if (!slot) return false;
    this.slotsByTabId.delete(closedTabId);
    try {
      await slot.runtime.handleBoundTabClosed();
      const latestCp = slot.runtime.getCheckpoint();
      if (latestCp && this.fallbackLatestCheckpoint?.sessionId === latestCp.sessionId) {
        this.fallbackLatestCheckpoint = structuredClone(latestCp);
      }
    } finally {
      slot.unsubscribeRuntime();
      slot.runtime.dispose();
    }
    this.options.onAnyStateChanged?.();
    return true;
  }

  dispatchAdapterEvent(
    tabId: number,
    senderDocumentId: string | undefined,
    event: AdapterEvent,
    senderPlatform?: WebModelPlatform,
  ): boolean {
    const slot = this.slotsByTabId.get(tabId);
    if (!slot) return false;
    slot.adapter.dispatchFromTrustedTab?.(tabId, senderDocumentId, event, senderPlatform);
    return true;
  }

  getFallbackLatestCheckpoint(): TaskCheckpoint | null {
    return this.fallbackLatestCheckpoint ? structuredClone(this.fallbackLatestCheckpoint) : null;
  }

  clearFallbackLatestCheckpoint(): void {
    this.fallbackLatestCheckpoint = null;
  }

  /**
   * Scans the shared `CheckpointStore` on startup/service-worker wake and reconciles EVERY
   * interrupted active checkpoint (across all tabs from before the restart) against Host journal
   * truth, transitioning each safely to `PAUSED` without leaving zombie running indicators.
   */
  async recoverAllInterruptedCheckpoints(): Promise<TaskCheckpoint[]> {
    const allSaved: TaskCheckpoint[] = this.options.store.listCheckpoints
      ? await this.options.store.listCheckpoints().catch(() => [])
      : (() => [])();

    if (allSaved.length === 0) {
      const single = await this.options.store.loadLatestCheckpoint().catch(() => null);
      if (single) allSaved.push(single);
    }

    // Purge legacy DOM-synthesized external conversations saved by older versions so they never reappear.
    const workbenchSaved: TaskCheckpoint[] = [];
    for (const cp of allSaved) {
      if (isExternalNonWorkbenchCheckpoint(cp)) {
        await this.options.store.deleteCheckpoint?.(cp.sessionId).catch(() => undefined);
        continue;
      }
      workbenchSaved.push(cp);
    }

    const candidates = workbenchSaved.filter(
      (cp) =>
        isActiveAgentState(cp.state) ||
        cp.state === 'STOPPING' ||
        Boolean(cp.sendingOutbound) ||
        hasLiveSubagents(cp),
    );

    let hostCheckDone = false;
    let hostFailureReason: string | null = null;
    const ensureHostChecked = async (): Promise<void> => {
      if (hostCheckDone) return;
      hostCheckDone = true;
      try {
        const hello = await this.options.host.hello();
        if (hello.protocolVersion !== PROTOCOL_VERSION) {
          hostFailureReason = `Host 协议版本不兼容 (${hello.protocolVersion} != ${PROTOCOL_VERSION})`;
        }
      } catch (err) {
        hostFailureReason = `恢复时无法连接本地 Host: ${err instanceof Error ? err.message : String(err)}`;
      }
    };

    const recovered: TaskCheckpoint[] = [];
    for (const rawCp of candidates) {
      const cp = structuredClone(rawCp);
      cp.sendingOutbound = false;

      if (cp.subagents && cp.subagents.length > 0) {
        for (const sub of cp.subagents) {
          if (
            sub.status === 'running' ||
            sub.status === 'queued' ||
            sub.status === 'waiting_approval'
          ) {
            sub.status = 'paused';
            sub.finishedAtMs = sub.finishedAtMs ?? Date.now();
            sub.currentActivity = '扩展后台已重启，原后台子代理连接已中断';
            sub.errorMessage = sub.errorMessage ?? '扩展后台已重启，原后台子代理连接已中断';
          }
        }
      }

      const wasActive = isActiveAgentState(cp.state) || cp.state === 'STOPPING';
      if (wasActive) {
        await ensureHostChecked();
        cp.pendingApproval = null;
        cp.approvalQueueCount = 0;
        cp.aiTimeoutNextRetryAtMs = null;

        if (hostFailureReason) {
          cp.state = 'PAUSED';
          cp.pauseReason = hostFailureReason;
          cp.currentActivity = hostFailureReason;
        } else {
          let foundUnknown = false;
          for (const op of cp.operations ?? []) {
            if (op.status !== 'IN_FLIGHT') continue;
            try {
              const status = await this.options.host.operationStatus(op.operationId);
              if (status.found && status.state === 'SUCCEEDED') {
                op.status = 'SUCCEEDED';
                op.result = {
                  id: op.callId,
                  ok: true,
                  data: status.cachedResult ?? {},
                };
                cp.logs.push({
                  id: `log-rec-${Date.now().toString(36)}-${cp.logs.length + 1}`,
                  timestampMs: Date.now(),
                  round: cp.round,
                  kind: 'info',
                  summary: `对账恢复：操作 ${op.toolName} (${op.callId}) 已在 Host 成功完成`,
                });
              } else if (status.found && status.state === 'FAILED' && status.error) {
                op.status = 'FAILED';
                op.result = {
                  id: op.callId,
                  ok: false,
                  error: {
                    code: status.error.code as ErrorCode,
                    message: status.error.message,
                    retryable: status.error.retryable,
                  },
                };
              } else {
                op.status = 'UNKNOWN';
                foundUnknown = true;
                const hashComparison = status.currentHashes
                  ? `before=${JSON.stringify(status.beforeHashes ?? {})}, current=${JSON.stringify(status.currentHashes)}`
                  : '无文件哈希基线（Shell 操作禁止自动重跑）';
                cp.logs.push({
                  id: `log-rec-${Date.now().toString(36)}-${cp.logs.length + 1}`,
                  timestampMs: Date.now(),
                  round: cp.round,
                  kind: 'error',
                  summary: `未知副作用 (UNKNOWN_OUTCOME)：${op.toolName} 在断线前处于执行中`,
                  detail: hashComparison,
                });
              }
            } catch (err) {
              op.status = 'UNKNOWN';
              foundUnknown = true;
              cp.logs.push({
                id: `log-rec-${Date.now().toString(36)}-${cp.logs.length + 1}`,
                timestampMs: Date.now(),
                round: cp.round,
                kind: 'error',
                summary: `未知副作用 (UNKNOWN_OUTCOME)：查询 ${op.toolName} 状态失败`,
                detail: err instanceof Error ? err.message : String(err),
              });
            }
          }

          cp.state = 'PAUSED';
          cp.pauseReason = foundUnknown
            ? '检测到断线前存在未确认副作用 (UNKNOWN_OUTCOME)，请先核对本地文件或日志，不会自动重跑'
            : '已从检查点恢复任务状态，请确认会话绑定后继续';
          cp.currentActivity = cp.pauseReason;
        }
      }

      await this.options.store
        .saveCheckpoint(cp, { updateLatest: false, preserveUpdatedAt: true })
        .catch(() => undefined);
      recovered.push(cp);
    }

    const latest = await this.options.store
      .loadLatestCheckpoint()
      .catch(() => recovered[0] ?? null);
    this.fallbackLatestCheckpoint =
      latest && !isExternalNonWorkbenchCheckpoint(latest) ? latest : null;
    return recovered;
  }

  listLiveCheckpoints(): TaskCheckpoint[] {
    const out: TaskCheckpoint[] = [];
    for (const slot of this.slotsByTabId.values()) {
      const cp = slot.runtime.getCheckpoint();
      if (cp) out.push(cp);
    }
    return out;
  }

  buildLiveStateSignature(): string {
    if (this.slotsByTabId.size === 0) {
      const fb = this.fallbackLatestCheckpoint;
      return fb
        ? `fb:${fb.sessionId}|${fb.binding.conversationKey}|${fb.title ?? ''}|${fb.state}|${fb.round}`
        : 'none';
    }
    const parts: string[] = [];
    for (const slot of this.slotsByTabId.values()) {
      const cp = slot.runtime.getCheckpoint();
      if (!cp) {
        parts.push(`${slot.tabId}:empty`);
        continue;
      }
      parts.push(
        `${slot.tabId}:${cp.sessionId}|${cp.binding.conversationKey}|${cp.title ?? ''}|${cp.state}|${cp.round}|${cp.pendingApproval ? 1 : 0}|${cp.pendingFileLock ? 1 : 0}|${isPendingManualSendCheckpoint(cp) ? 1 : 0}|${isAutoSendingCheckpoint(cp) ? 1 : 0}|${isAttentionPausedCheckpoint(cp) ? 1 : 0}|${cp.mergedSessionIds?.length ?? 0}`,
      );
    }
    parts.sort();
    return parts.join(';');
  }

  listLiveTaskSummaries(accountKey?: string | null): LiveTaskSummary[] {
    const items: LiveTaskSummary[] = [];
    for (const slot of this.slotsByTabId.values()) {
      const cp = slot.runtime.getCheckpoint();
      if (!cp || isExternalNonWorkbenchCheckpoint(cp)) continue;
      if (accountKey && cp.accountKey && cp.accountKey !== accountKey) continue;
      const isRunning = isActiveAgentState(cp.state) || cp.state === 'STOPPING';
      const needsAttention = isAttentionPausedCheckpoint(cp);
      if (!isRunning && !needsAttention) continue;
      const title = extractFallbackTitle(cp);
      const pendingApproval = Boolean(cp.pendingApproval) || cp.state === 'APPROVAL';
      const pendingFileLock = Boolean(cp.pendingFileLock);
      const pendingOutbound = isPendingManualSendCheckpoint(cp);
      const autoSending = isAutoSendingCheckpoint(cp);
      items.push({
        tabId: slot.tabId,
        sessionId: cp.sessionId,
        ...(cp.accountKey ? { accountKey: cp.accountKey } : {}),
        platform: cp.platform ?? slot.platform,
        conversationKey: cp.binding.conversationKey,
        route: cp.binding.route,
        workspaceId: cp.binding.workspaceId,
        ...(cp.projectId ? { projectId: cp.projectId } : {}),
        projectName: cp.projectName,
        ...(title ? { title } : {}),
        state: cp.state,
        round: cp.round,
        currentActivity: cp.currentActivity ?? cp.pauseReason ?? null,
        hasPendingApproval: pendingApproval,
        hasPendingFileLock: pendingFileLock,
        hasPendingOutbound: pendingOutbound,
        ...(autoSending ? { isAutoSending: true } : {}),
        ...(needsAttention ? { needsAttention: true } : {}),
        updatedAtMs: cp.updatedAtMs ?? slot.lastActivityAtMs,
      });
    }

    const priority = (t: LiveTaskSummary): number => {
      if (t.hasPendingApproval) return 0;
      if (t.hasPendingFileLock) return 1;
      if (t.hasPendingOutbound) return 2;
      if (isActiveAgentState(t.state) || t.state === 'STOPPING') return 3;
      return 4;
    };
    items.sort((a, b) => {
      const pd = priority(a) - priority(b);
      if (pd !== 0) return pd;
      return (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0);
    });
    return items;
  }

  /**
   * Produces a unified sidebar session list from the single shared DB checkpoints,
   * overlaid with authoritative live in-memory state from every active `TabSessionSlot`.
   */
  mergeLiveSlotsIntoRecentSessions(
    persistedCheckpoints: readonly TaskCheckpoint[],
    maxCount = 50,
    accountKey?: string | null,
  ): SessionThreadSummary[] {
    const base = summarizeRecentSessions(persistedCheckpoints, maxCount);
    const byKey = new Map<string, SessionThreadSummary>();
    for (const item of base) {
      byKey.set(`${item.platform}::${item.conversationKey}`, { ...item });
    }

    // Apply idle slots first, then active slots so an active slot always wins on the same key.
    const slots = Array.from(this.slotsByTabId.values()).sort((a, b) => {
      const aRun = this.isTabRunning(a.tabId) ? 1 : 0;
      const bRun = this.isTabRunning(b.tabId) ? 1 : 0;
      return aRun - bRun;
    });

    for (const slot of slots) {
      const cp = slot.runtime.getCheckpoint();
      if (!cp || isExternalNonWorkbenchCheckpoint(cp)) continue;
      const platform: WebModelPlatform = cp.platform ?? slot.platform;
      const convKey = cp.binding.conversationKey;
      if (!convKey || convKey === 'conv:new') continue;
      const key = `${platform}::${convKey}`;
      const existing = byKey.get(key);
      // Never surface another Google account's live conversation in this account's list.
      if (accountKey && cp.accountKey && cp.accountKey !== accountKey) continue;
      const liveTitle = extractFallbackTitle(cp) ?? existing?.title;
      const pendingApproval = Boolean(cp.pendingApproval) || cp.state === 'APPROVAL';
      const pendingFileLock = Boolean(cp.pendingFileLock);
      const pendingOutbound = isPendingManualSendCheckpoint(cp);
      const autoSending = isAutoSendingCheckpoint(cp);
      const needsAttention = isAttentionPausedCheckpoint(cp);
      byKey.set(key, {
        sessionId: cp.sessionId,
        platform,
        conversationKey: convKey,
        route: cp.binding.route ?? existing?.route,
        workspaceId: cp.binding.workspaceId || existing?.workspaceId || '',
        ...(cp.projectId || existing?.projectId
          ? { projectId: cp.projectId ?? existing?.projectId }
          : {}),
        projectName: cp.projectName || existing?.projectName || '当前项目',
        ...(liveTitle ? { title: liveTitle } : {}),
        round: Math.max(cp.round, existing?.round ?? 0),
        state: cp.state,
        summary: cp.currentActivity ?? cp.finalSummary ?? cp.recentSummary ?? existing?.summary ?? '',
        updatedAtMs: Math.max(cp.updatedAtMs ?? 0, existing?.updatedAtMs ?? 0),
        tabId: slot.tabId,
        hasPendingApproval: pendingApproval,
        hasPendingFileLock: pendingFileLock,
        hasPendingOutbound: pendingOutbound,
        ...(autoSending ? { isAutoSending: true } : {}),
        ...(needsAttention ? { needsAttention: true } : {}),
      });
    }

    return Array.from(byKey.values())
      .sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0))
      .slice(0, maxCount);
  }

  async renameConversation(
    platform: WebModelPlatform,
    conversationKey: string,
    newTitle: string,
  ): Promise<void> {
    const cleaned = newTitle.replace(/\s+/g, ' ').trim().slice(0, 160);
    if (!cleaned) return;

    if (this.options.store.loadCheckpointsForConversation) {
      const list = await this.options.store
        .loadCheckpointsForConversation(platform, conversationKey)
        .catch(() => []);
      for (const item of list) {
        if (item.title !== cleaned) {
          if (this.options.store.updateCheckpointTitle) {
            await this.options.store
              .updateCheckpointTitle(item.sessionId, cleaned)
              .catch(() => undefined);
          } else {
            await this.options.store
              .saveCheckpoint({ ...item, title: cleaned }, { updateLatest: false, preserveUpdatedAt: true })
              .catch(() => undefined);
          }
        }
      }
    }

    for (const slot of this.slotsByTabId.values()) {
      const cp = slot.runtime.getCheckpoint();
      if (
        cp &&
        (cp.platform ?? 'gemini') === platform &&
        cp.binding.conversationKey === conversationKey
      ) {
        await slot.runtime.setConversationTitle(platform, conversationKey, cleaned);
      }
    }

    if (
      this.fallbackLatestCheckpoint &&
      (this.fallbackLatestCheckpoint.platform ?? 'gemini') === platform &&
      this.fallbackLatestCheckpoint.binding.conversationKey === conversationKey
    ) {
      this.fallbackLatestCheckpoint = { ...this.fallbackLatestCheckpoint, title: cleaned };
    }
  }

  async deleteConversation(platform: WebModelPlatform, conversationKey: string): Promise<void> {
    const activeSlot = this.findSlotByConversation(platform, conversationKey, { activeOnly: true });
    if (activeSlot) {
      throw new Error('该会话有任务正在运行，请先停止后再删除');
    }

    for (const slot of this.slotsByTabId.values()) {
      const cp = slot.runtime.getCheckpoint();
      if (
        cp &&
        (cp.platform ?? 'gemini') === platform &&
        cp.binding.conversationKey === conversationKey
      ) {
        if (conversationKey && conversationKey !== 'conv:new') {
          slot.suppressedAutoSyncKey = `${platform}::${conversationKey}`;
        }
        await slot.runtime.resetSession();
      }
    }

    if (this.options.store.loadCheckpointsForConversation && this.options.store.deleteCheckpoint) {
      const list = await this.options.store
        .loadCheckpointsForConversation(platform, conversationKey)
        .catch(() => []);
      for (const item of list) {
        await this.options.store.deleteCheckpoint(item.sessionId).catch(() => undefined);
      }
    }

    if (
      this.fallbackLatestCheckpoint &&
      (this.fallbackLatestCheckpoint.platform ?? 'gemini') === platform &&
      this.fallbackLatestCheckpoint.binding.conversationKey === conversationKey
    ) {
      this.fallbackLatestCheckpoint = null;
    }
  }

  async deleteProject(
    params: ProjectDeletionTarget & { removeLocalSessions?: boolean },
  ): Promise<DeleteProjectResult> {
    const removeLocal = params.removeLocalSessions !== false;
    this.assertNoRunningTasksForProject({
      ...params,
      includeLocalSessions: removeLocal,
    });

    if (!removeLocal) {
      return { deletedSessionKeys: [], deletedCheckpointCount: 0 };
    }

    const deletedKeySet = new Set<string>();
    let deletedCheckpointCount = 0;

    for (const slot of this.slotsByTabId.values()) {
      const cp = slot.runtime.getCheckpoint();
      if (cp && matchesProjectCheckpoint(cp, params)) {
        const platform: WebModelPlatform = cp.platform ?? slot.platform;
        const convKey = cp.binding.conversationKey;
        if (convKey && convKey !== 'conv:new') {
          const composite = `${platform}::${convKey}`;
          deletedKeySet.add(composite);
          slot.suppressedAutoSyncKey = composite;
        }
        await slot.runtime.resetSession();
      }
    }

    if (this.options.store.listCheckpoints && this.options.store.deleteCheckpoint) {
      const all = await this.options.store.listCheckpoints().catch(() => []);
      for (const item of all) {
        if (!matchesProjectCheckpoint(item, params)) continue;
        const platform: WebModelPlatform = item.platform ?? 'gemini';
        const convKey = item.binding?.conversationKey;
        if (convKey && convKey !== 'conv:new') {
          deletedKeySet.add(`${platform}::${convKey}`);
        }
        await this.options.store.deleteCheckpoint(item.sessionId).catch(() => undefined);
        deletedCheckpointCount += 1;
      }
    }

    if (
      this.fallbackLatestCheckpoint &&
      matchesProjectCheckpoint(this.fallbackLatestCheckpoint, params)
    ) {
      this.fallbackLatestCheckpoint = null;
    }

    return {
      deletedSessionKeys: Array.from(deletedKeySet),
      deletedCheckpointCount,
    };
  }

  disposeAll(): void {
    for (const slot of this.slotsByTabId.values()) {
      slot.unsubscribeRuntime();
      slot.runtime.dispose();
    }
    this.slotsByTabId.clear();
  }
}
