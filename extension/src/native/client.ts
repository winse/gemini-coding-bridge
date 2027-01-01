import { McpHubSnapshot, McpImportCandidate } from '../mcp/catalog';
import { COMPILE_ENABLE_FLOW, COMPILE_INCLUDE_FLOW_CODE } from '../platform/build-config';
import { isActiveBrowserControlEnabled } from '../protocol/bootstrap-config';
import { PROTOCOL_VERSION, READ_ONLY_TOOLS, ToolName } from '../protocol/schemas';
import type { FlowExtensionEvent } from '../adapter/flow/types';
import type { TaskCheckpoint } from '../storage/indexeddb';
import type { DockModelCatalog } from '../subagent/dock-models';
import { HostCommandEnvelope, NativeRpcError, NativeTransport } from './transport';

/** Code points per `history.put` / `history.get` chunk (must stay below the 768 KiB frame cap). */
export const HISTORY_CHUNK_CHARS = 32_000;

export interface BindSessionParams {
  sessionId: string;
  parentSessionId?: string;
  workspaceId: string;
  mode: PermissionMode;
  scopePaths?: string[];
  agentAllowedCommands?: string[];
  includeBootstrap?: boolean;
}

const IDEMPOTENT_READ_METHODS: ReadonlySet<string> = new Set([
  'hello',
  'health',
  'output.get_config',
  'workspace.list',
  'setup.dock_status',
  'projects.get',
  'history.accounts',
  'history.list',
  'history.get',
  'workspace.list_checkpoints',
  'workspace.suggest_files',
  'workspace.resolve_mentions',
  'workspace.read_file_chunk',
  'mcp.list_servers',
  'mcp.import_candidates',
  'lease.list',
  'operation.status',
  'logs.export',
]);

export type PermissionMode = 'ask' | 'edit' | 'agent';

export interface RtkStatusInfo {
  available: boolean;
  enabled: boolean;
  binaryPath?: string | null;
  version?: string | null;
}

export interface OutputFilterSnapshot {
  enableBuiltinCompactor: boolean;
  enableRtk: boolean;
  rtk: RtkStatusInfo;
}

export interface SelectorAnchorOverrideRule {
  primary?: string[];
  fallback?: string[];
  semantic?: string[];
  mode?: 'prepend' | 'replace';
}

export interface SelectorOverridesSnapshot {
  path: string;
  exists: boolean;
  valid: boolean;
  error?: string | null;
  updatedAtMs: number;
  overrides: Record<string, Record<string, SelectorAnchorOverrideRule>>;
}

export interface HostHelloInfo {
  hostName: string;
  hostVersion: string;
  buildCommit?: string | null;
  protocolVersion: number;
  os: string;
  arch: string;
  maxFrameBytes: number;
  privilegeNotice: string;
  hostExePath?: string;
  hostDir?: string;
  defaultHostDir?: string;
  manifestPath?: string;
  usingDefaultHostDir?: boolean;
  outputFilter?: OutputFilterSnapshot;
  selectorOverrides?: SelectorOverridesSnapshot;
  capabilities: string[];
}

export interface PickHostDirResult {
  directory: string;
  hasHostExe: boolean;
  hostExePath: string;
}

export interface HostDirUpdateReport {
  ok: boolean;
  hostDir: string;
  hostExePath: string;
  defaultHostDir: string;
  usingDefault: boolean;
  manifestPath: string;
  registryWritten: boolean;
}

export interface WorkspaceBootstrapSnapshot {
  projectName?: string;
  os?: string;
  languages?: string[];
  scripts?: string[];
  cargoMembers?: string[];
  tree?: string[];
  treeTruncatedCount?: number;
  git?: {
    branch?: string | null;
    status?: string[];
    statusTruncatedCount?: number;
  } | null;
  instructions?: {
    path: string;
    content: string;
    truncated?: boolean;
    keptLines?: number;
    totalBytes?: number;
    headings?: string[];
  } | null;
  globalLessons?: {
    path: string;
    content: string;
    truncated?: boolean;
    keptLines?: number;
    totalBytes?: number;
    redacted?: boolean;
  } | null;
  durationMs?: number;
}

export interface WorkspaceSummary {
  workspaceId: string;
  name: string;
  displayHint: string;
  allowSendToGemini: boolean;
  allowSubdirectoryDispatch?: boolean;
  lastUsedAtMs: number;
}

export interface DockAgentConfigSnapshot {
  antigravity: boolean;
  cursor: boolean;
  codex: boolean;
  claude: boolean;
  skillInstalled: boolean;
  skillPath: string;
  chromeUserDataDir?: string | null;
  chromeProfileDirectory?: string | null;
  daemonOnline: boolean;
  daemonPort?: number | null;
  extensionConnected: boolean;
}

export interface InstallDockAgentReport {
  ok: boolean;
  dryRun: boolean;
  hostExePath: string;
  skillPath: string;
  skillWritten: boolean;
  agents: Array<{
    agent: string;
    configPath: string;
    backupPath?: string | null;
    written: boolean;
    dryRun: boolean;
    note: string;
  }>;
}

export interface WorktreeDiffInfo {
  modifiedFiles: string[];
  deletedFiles: string[];
  diff: string;
}

export interface PathLeaseInfo {
  path: string;
  ownerSessionId: string;
}

export interface ToolPreviewInfo {
  operationId: string;
  tool: ToolName;
  requiresApproval: boolean;
  summary: string;
  diff?: string;
  command?: string;
  cwd?: string;
  timeoutMs?: number | null;
  files?: Array<Record<string, unknown>>;
  expectedHashes: string[];
  risks: string[];
  privilegeNotice?: string;
}

export interface OperationStatusInfo {
  operationId: string;
  found: boolean;
  toolName?: string;
  state: 'PREPARED' | 'STARTED' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' | 'NOT_FOUND';
  beforeHashes?: Record<string, string | null>;
  afterHashes?: Record<string, string>;
  currentHashes?: Record<string, string | null>;
  cachedResult?: Record<string, unknown>;
  error?: { code: string; message: string; retryable: boolean; details?: Record<string, unknown> };
  sessionSummary?: {
    modifiedFiles: string[];
    lastTestStatus: string;
  };
}

export interface SessionExportInfo {
  dataDirHint: string;
  session?: {
    sessionId: string;
    workspaceId: string;
    mode: PermissionMode;
    modifiedFiles: string[];
    lastTestStatus: string;
  };
  operations: Array<Record<string, unknown>>;
}

export interface WorkspaceFileSuggestItem {
  workspaceId: string;
  folderName: string;
  isPrimaryWorkspace: boolean;
  relativePath: string;
  isDir: boolean;
  size: number;
  mtimeMs: number;
  gitActive: boolean;
  score: number;
  matchIndices: number[];
}

export interface WorkspaceSuggestFilesResult {
  items: WorkspaceFileSuggestItem[];
  totalIndexed: number;
  indexWarm: boolean;
}

export interface WorkspaceMentionTarget {
  rawToken: string;
  folderName?: string;
  relativePath: string;
  startLine?: number;
  endLine?: number;
}

export type ResolvedWorkspaceMentionItem =
  | {
      rawToken: string;
      kind: 'inline_text';
      workspaceId: string;
      folderName: string;
      isPrimaryWorkspace: boolean;
      relativePath: string;
      totalLines: number;
      sizeBytes: number;
      hash: string;
      text: string;
    }
  | {
      rawToken: string;
      kind: 'line_slice';
      workspaceId: string;
      folderName: string;
      isPrimaryWorkspace: boolean;
      relativePath: string;
      startLine: number;
      endLine: number;
      totalLines: number;
      sizeBytes: number;
      truncated: boolean;
      hash: string;
      text: string;
    }
  | {
      rawToken: string;
      kind: 'outline';
      workspaceId: string;
      folderName: string;
      isPrimaryWorkspace: boolean;
      relativePath: string;
      totalLines: number;
      sizeBytes: number;
      symbolCount: number;
      truncated: boolean;
      hash: string;
      text: string;
    }
  | {
      rawToken: string;
      kind: 'directory';
      workspaceId: string;
      folderName: string;
      isPrimaryWorkspace: boolean;
      relativePath: string;
      entries: string[];
    }
  | {
      rawToken: string;
      kind: 'attachment_ref';
      attachmentKind: 'image' | 'document';
      workspaceId: string;
      folderName: string;
      isPrimaryWorkspace: boolean;
      relativePath: string;
      mimeType: string;
      sizeBytes: number;
    }
  | {
      rawToken: string;
      kind: 'unresolved';
      reason: string;
    };

export interface WorkspaceResolveMentionsResult {
  items: ResolvedWorkspaceMentionItem[];
  usedInlineBytes: number;
}

export interface WorkspaceFileChunkResult {
  workspaceId: string;
  relativePath: string;
  mimeType: string;
  totalBytes: number;
  offsetBytes: number;
  readBytes: number;
  eof: boolean;
  base64Data: string;
}

export interface ToolClient {
  hello(opts?: { browserControlEnabled?: boolean }): Promise<HostHelloInfo>;
  health(): Promise<Record<string, unknown>>;
  disconnect?(): void;
  pickHostDir?(): Promise<PickHostDirResult>;
  setHostDir?(params: {
    hostDir?: string | null;
    extensionId?: string;
  }): Promise<HostDirUpdateReport>;
  pickWorkspace(
    allowSendToGemini: boolean,
    opts?: { allowSubdirectoryDispatch?: boolean },
  ): Promise<WorkspaceSummary>;
  listWorkspaces(): Promise<WorkspaceSummary[]>;
  revokeWorkspace(workspaceId: string): Promise<void>;
  updateWorkspaceOptions?(params: {
    workspaceId: string;
    allowSubdirectoryDispatch?: boolean;
  }): Promise<WorkspaceSummary>;
  getDockAgentStatus?(): Promise<DockAgentConfigSnapshot>;
  installDockAgent?(params: {
    target?: string;
    dryRun?: boolean;
    chromeUserDataDir?: string;
    chromeProfileDirectory?: string;
    chromeBin?: string;
  }): Promise<{ report: InstallDockAgentReport; dockStatus: DockAgentConfigSnapshot }>;
  bindSession(params: {
    sessionId: string;
    parentSessionId?: string;
    workspaceId: string;
    mode: PermissionMode;
    scopePaths?: string[];
    agentAllowedCommands?: string[];
    includeBootstrap?: boolean;
  }): Promise<{ projectName: string; bootstrap?: WorkspaceBootstrapSnapshot }>;
  isSessionBound?(sessionId: string): boolean;
  closeSession(sessionId: string): Promise<void>;
  listLeases?(workspaceId: string): Promise<PathLeaseInfo[]>;
  releaseLeases?(params: {
    workspaceId: string;
    paths?: string[];
    ownerSessionId?: string;
  }): Promise<{ released: PathLeaseInfo[]; releasedCount: number }>;
  previewTool(params: {
    sessionId: string;
    workspaceId: string;
    operationId: string;
    name: ToolName;
    args: Record<string, unknown>;
  }): Promise<ToolPreviewInfo>;
  approveTool(params: {
    sessionId: string;
    workspaceId: string;
    operationId: string;
    name: ToolName;
    args: Record<string, unknown>;
    decision: 'allow_once' | 'reject';
  }): Promise<{ approvalId: string; expiresAtMs: number }>;
  callTool(params: {
    sessionId: string;
    workspaceId: string;
    operationId: string;
    name: ToolName;
    args: Record<string, unknown>;
    approvalId?: string;
  }): Promise<Record<string, unknown>>;
  pollJob(params: {
    sessionId: string;
    workspaceId: string;
    jobId: string;
    stdoutCursor: number;
    stderrCursor: number;
    waitMs?: number;
  }): Promise<Record<string, unknown>>;
  stopJob(params: {
    sessionId: string;
    workspaceId: string;
    jobId: string;
  }): Promise<Record<string, unknown>>;
  operationStatus(operationId: string): Promise<OperationStatusInfo>;
  exportLogs(sessionId?: string): Promise<SessionExportInfo>;
  clearLogs(): Promise<Record<string, unknown>>;
  createWorktree?(params: {
    parentWorkspaceId: string;
    parentSessionId: string;
    subagentId: string;
  }): Promise<{ worktreeWorkspaceId: string; workspace: WorkspaceSummary }>;
  diffWorktree?(worktreeWorkspaceId: string): Promise<WorktreeDiffInfo>;
  applyWorktree?(params: {
    worktreeWorkspaceId: string;
    paths?: string[];
  }): Promise<{ ok: boolean; appliedFiles: string[] }>;
  cleanupWorktree?(worktreeWorkspaceId: string): Promise<{ cleaned: boolean }>;
  listMcpServers?(workspaceId?: string | null): Promise<McpHubSnapshot>;
  refreshMcpTools?(workspaceId?: string | null): Promise<McpHubSnapshot>;
  importMcpJson?(jsonText: string, workspaceId?: string | null): Promise<McpHubSnapshot>;
  toggleMcpServer?(
    serverId: string,
    enabled: boolean,
    workspaceId?: string | null,
  ): Promise<McpHubSnapshot>;
  removeMcpServer?(serverId: string, workspaceId?: string | null): Promise<McpHubSnapshot>;
  updateMcpToolPolicy?(params: {
    serverId: string;
    toolName: string;
    enabled?: boolean;
    readOnlyOverride?: boolean;
    workspaceId?: string | null;
  }): Promise<McpHubSnapshot>;
  listMcpImportCandidates?(): Promise<McpImportCandidate[]>;
  setProjectMcpTrust?(workspaceId: string, trusted: boolean): Promise<McpHubSnapshot>;
  suggestWorkspaceFiles?(params: {
    workspaceIds: string[];
    query: string;
    limit?: number;
    includeDirs?: boolean;
  }): Promise<WorkspaceSuggestFilesResult>;
  resolveWorkspaceMentions?(params: {
    workspaceIds: string[];
    mentions: WorkspaceMentionTarget[];
    maxFullFileBytes?: number;
    maxTotalInlineBytes?: number;
  }): Promise<WorkspaceResolveMentionsResult>;
  readWorkspaceFileChunk?(params: {
    workspaceId: string;
    relativePath: string;
    offsetBytes: number;
    maxBytes?: number;
  }): Promise<WorkspaceFileChunkResult>;
  getOutputFilterConfig?(): Promise<OutputFilterSnapshot>;
  setOutputFilterConfig?(patch: {
    enableBuiltinCompactor?: boolean;
    enableRtk?: boolean;
  }): Promise<OutputFilterSnapshot>;
  onDisconnect(cb: (reason: string) => void): () => void;
  onHostCommand?(cb: (cmd: HostCommandEnvelope) => void): () => void;
  dockModelsResult?(cmdId: string, catalog: DockModelCatalog): Promise<void>;
  dockTaskAck?(params: {
    taskId: string;
    convId?: string;
    tabId: number;
    platform: string;
    pool?: Array<Record<string, unknown>>;
  }): Promise<void>;
  dockTaskProgress?(params: {
    taskId: string;
    convId?: string;
    tabId?: number;
    stage:
      | 'queued'
      | 'booting_tab'
      | 'thinking'
      | 'running_tools'
      | 'writing_result'
      | 'paused_needs_human';
    round?: number;
    thinkingSummary?: string;
    toolCallsCount?: number;
    pool?: Array<Record<string, unknown>>;
  }): Promise<void>;
  dockTaskFinish?(params: {
    taskId: string;
    convId?: string;
    status: 'completed' | 'failed' | 'cancelled' | 'timeout' | 'paused_needs_human';
    finalReply?: string;
    error?: string;
    blockKind?: string;
    tabId?: number;
    platform?: string;
    pool?: Array<Record<string, unknown>>;
  }): Promise<void>;
  getSelectorOverrides?(): Promise<SelectorOverridesSnapshot>;
  reportFlowEvent?(event: FlowExtensionEvent): Promise<Record<string, unknown>>;
  reportBrowserResult?(requestId: string, result: Record<string, unknown>): Promise<Record<string, unknown>>;
  pauseFlowBatch?(params?: { projectId?: string; reason?: string }): Promise<Record<string, unknown>>;
  resumeFlowBatch?(params?: { projectId?: string }): Promise<Record<string, unknown>>;
}

export class NativeHostClient implements ToolClient {
  private readonly boundSessions = new Map<string, BindSessionParams>();
  private readonly sessionsNeedingRebind = new Set<string>();
  private readonly inFlightRebinds = new Map<string, Promise<void>>();

  constructor(private readonly transport: NativeTransport) {
    this.transport.onDisconnect(() => {
      for (const sid of this.boundSessions.keys()) {
        this.sessionsNeedingRebind.add(sid);
      }
    });
  }

  private async requestReadOnly(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 30_000,
  ): Promise<Record<string, unknown>> {
    try {
      return await this.transport.request(method, params, timeoutMs);
    } catch (err) {
      if (
        err instanceof NativeRpcError &&
        err.code === 'HOST_UNAVAILABLE' &&
        err.retryable &&
        IDEMPOTENT_READ_METHODS.has(method)
      ) {
        return await this.transport.request(method, params, timeoutMs);
      }
      throw err;
    }
  }

  private async replaySessionBindOnce(sessionId: string): Promise<boolean> {
    const saved = this.boundSessions.get(sessionId);
    if (!saved) return false;
    const existing = this.inFlightRebinds.get(sessionId);
    if (existing) {
      await existing;
      return true;
    }
    const task = (async () => {
      try {
        await this.transport.request(
          'session.bind',
          { ...saved, includeBootstrap: false },
          10_000,
        );
        this.sessionsNeedingRebind.delete(sessionId);
      } finally {
        this.inFlightRebinds.delete(sessionId);
      }
    })();
    this.inFlightRebinds.set(sessionId, task);
    await task;
    return true;
  }

  private async requestSessionScoped(
    sessionId: string,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    isIdempotentOnDisconnect = false,
  ): Promise<Record<string, unknown>> {
    if (this.sessionsNeedingRebind.has(sessionId)) {
      await this.replaySessionBindOnce(sessionId);
    }
    try {
      return await this.transport.request(method, params, timeoutMs);
    } catch (err) {
      if (err instanceof NativeRpcError && this.boundSessions.has(sessionId)) {
        const isUnboundSession =
          err.code === 'SESSION_MISMATCH' && /is not bound/i.test(err.message);
        const isRetryableDisconnect =
          isIdempotentOnDisconnect && err.code === 'HOST_UNAVAILABLE' && err.retryable;
        if (isUnboundSession || isRetryableDisconnect) {
          const rebound = await this.replaySessionBindOnce(sessionId);
          if (rebound) {
            return await this.transport.request(method, params, timeoutMs);
          }
        }
      }
      throw err;
    }
  }

  onDisconnect(cb: (reason: string) => void): () => void {
    return this.transport.onDisconnect(cb);
  }

  disconnect(): void {
    this.transport.disconnect();
  }

  onHostCommand(cb: (cmd: HostCommandEnvelope) => void): () => void {
    return this.transport.onHostCommand(cb);
  }

  async dockModelsResult(cmdId: string, catalog: DockModelCatalog): Promise<void> {
    await this.transport.request('dock.models.result', { cmdId, catalog }, 5_000);
  }

  async dockTaskAck(params: {
    taskId: string;
    convId?: string;
    tabId: number;
    platform: string;
    pool?: Array<Record<string, unknown>>;
  }): Promise<void> {
    await this.transport.request('dock.task.ack', params, 10_000);
  }

  async dockTaskProgress(params: {
    taskId: string;
    convId?: string;
    tabId?: number;
    stage:
      | 'queued'
      | 'booting_tab'
      | 'thinking'
      | 'running_tools'
      | 'writing_result'
      | 'paused_needs_human';
    round?: number;
    thinkingSummary?: string;
    toolCallsCount?: number;
    pool?: Array<Record<string, unknown>>;
  }): Promise<void> {
    await this.transport.request('dock.task.progress', params, 10_000);
  }

  async dockTaskFinish(params: {
    taskId: string;
    convId?: string;
    status: 'completed' | 'failed' | 'cancelled' | 'timeout' | 'paused_needs_human';
    finalReply?: string;
    error?: string;
    blockKind?: string;
    tabId?: number;
    platform?: string;
    pool?: Array<Record<string, unknown>>;
  }): Promise<void> {
    await this.transport.request('dock.task.finish', params, 15_000);
  }

  async getSelectorOverrides(): Promise<SelectorOverridesSnapshot> {
    return (await this.requestReadOnly(
      'selectors.get_overrides',
      {},
      10_000,
    )) as unknown as SelectorOverridesSnapshot;
  }

  async hello(opts?: { browserControlEnabled?: boolean }): Promise<HostHelloInfo> {
    const browserControlEnabled =
      COMPILE_ENABLE_FLOW && (opts?.browserControlEnabled ?? isActiveBrowserControlEnabled());
    const res = (await this.requestReadOnly(
      'hello',
      {
        protocolVersion: PROTOCOL_VERSION,
        flowAdapterEnabled: COMPILE_ENABLE_FLOW,
        browserControlEnabled,
      },
      10_000,
    )) as unknown as HostHelloInfo;
    return res;
  }

  async health(): Promise<Record<string, unknown>> {
    return this.requestReadOnly('health', {}, 5_000);
  }

  async pickWorkspace(
    allowSendToGemini: boolean,
    opts?: { allowSubdirectoryDispatch?: boolean },
  ): Promise<WorkspaceSummary> {
    const res = await this.transport.request(
      'workspace.pick',
      {
        allowSendToGemini,
        ...(typeof opts?.allowSubdirectoryDispatch === 'boolean'
          ? { allowSubdirectoryDispatch: opts.allowSubdirectoryDispatch }
          : {}),
      },
      120_000,
    );
    return res.workspace as WorkspaceSummary;
  }

  async updateWorkspaceOptions(params: {
    workspaceId: string;
    allowSubdirectoryDispatch?: boolean;
  }): Promise<WorkspaceSummary> {
    const res = await this.transport.request('workspace.update_options', params, 10_000);
    return res.workspace as WorkspaceSummary;
  }

  async getDockAgentStatus(): Promise<DockAgentConfigSnapshot> {
    return (await this.requestReadOnly(
      'setup.dock_status',
      {},
      10_000,
    )) as unknown as DockAgentConfigSnapshot;
  }

  async pickHostDir(): Promise<PickHostDirResult> {
    return (await this.transport.request(
      'setup.pick_host_dir',
      {},
      120_000,
    )) as unknown as PickHostDirResult;
  }

  async setHostDir(params: {
    hostDir?: string | null;
    extensionId?: string;
  }): Promise<HostDirUpdateReport> {
    return (await this.transport.request(
      'setup.set_host_dir',
      {
        hostDir: params.hostDir ?? null,
        ...(params.extensionId ? { extensionId: params.extensionId } : {}),
      },
      15_000,
    )) as unknown as HostDirUpdateReport;
  }

  async installDockAgent(params: {
    target?: string;
    dryRun?: boolean;
    chromeUserDataDir?: string;
    chromeProfileDirectory?: string;
    chromeBin?: string;
  }): Promise<{ report: InstallDockAgentReport; dockStatus: DockAgentConfigSnapshot }> {
    return (await this.transport.request(
      'setup.install_agent',
      params,
      20_000,
    )) as unknown as { report: InstallDockAgentReport; dockStatus: DockAgentConfigSnapshot };
  }

  async listWorkspaces(): Promise<WorkspaceSummary[]> {
    const res = await this.requestReadOnly('workspace.list', {}, 10_000);
    return (res.workspaces as WorkspaceSummary[]) ?? [];
  }

  /** Reads host-persisted shared projects (cross-browser). `exists=false` when never written. */
  async getProjects(): Promise<{ exists: boolean; projects: unknown[] }> {
    const res = await this.requestReadOnly('projects.get', {}, 10_000);
    return {
      exists: res.exists === true,
      projects: Array.isArray(res.projects) ? (res.projects as unknown[]) : [],
    };
  }

  async setProjects(projects: unknown[]): Promise<void> {
    await this.transport.request('projects.set', { projects }, 10_000);
  }

  // ---------------------------------------------------------------------------------------------
  // Durable per-Google-account conversation history (host `accounts/<accountKey>/` database).
  // Native Messaging frames are capped at 768 KiB, so documents travel in 32k-character chunks.
  // ---------------------------------------------------------------------------------------------

  async listHistoryAccounts(): Promise<
    Array<{
      accountKey: string;
      label: string;
      sessionCount: number;
      lastSeenAtMs: number;
      latestUpdatedAtMs: number;
    }>
  > {
    const res = await this.requestReadOnly('history.accounts', {}, 10_000);
    return Array.isArray(res.accounts)
      ? (res.accounts as Array<{
          accountKey: string;
          label: string;
          sessionCount: number;
          lastSeenAtMs: number;
          latestUpdatedAtMs: number;
        }>)
      : [];
  }

  async listHistory(accountKey: string): Promise<{
    exists: boolean;
    label?: string;
    items: Array<{
      sessionId: string;
      updatedAtMs: number;
      platform?: string;
      conversationKey?: string;
      title?: string;
      projectName?: string;
      round?: number;
      state?: string;
      messageCount?: number;
      logCount?: number;
      bytes?: number;
    }>;
    total: number;
    truncated: boolean;
  }> {
    const res = await this.requestReadOnly('history.list', { accountKey }, 15_000);
    return {
      exists: res.exists === true,
      ...(typeof res.label === 'string' && res.label ? { label: res.label } : {}),
      items: Array.isArray(res.items)
        ? (res.items as Array<{ sessionId: string; updatedAtMs: number }>).filter(
            (i) => i && typeof i.sessionId === 'string' && typeof i.updatedAtMs === 'number',
          )
        : [],
      total: typeof res.total === 'number' ? res.total : 0,
      truncated: res.truncated === true,
    };
  }

  /** Downloads one stored checkpoint (all chunks); `null` when absent. Retries once if it changed mid-download. */
  async getHistory<T = TaskCheckpoint>(accountKey: string, sessionId: string): Promise<T | null> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      let offset = 0;
      let etag: string | null = null;
      let text = '';
      let changed = false;
      for (;;) {
        const res = await this.requestReadOnly(
          'history.get',
          { accountKey, sessionId, offset },
          20_000,
        );
        if (res.exists !== true) return null;
        const chunkEtag = typeof res.etag === 'string' ? res.etag : '';
        if (etag !== null && chunkEtag !== etag) {
          changed = true;
          break;
        }
        etag = chunkEtag;
        const data = typeof res.data === 'string' ? res.data : '';
        text += data;
        offset += Array.from(data).length;
        if (res.done === true || data.length === 0) break;
      }
      if (changed) continue;
      try {
        return JSON.parse(text) as T;
      } catch {
        if (attempt === 1) throw new Error(`history.get returned corrupt JSON for ${sessionId}`);
      }
    }
    return null;
  }

  async putHistory(params: {
    accountKey: string;
    accountLabel?: string;
    sessionId: string;
    json: string;
  }): Promise<void> {
    const chars = Array.from(params.json);
    const total = Math.max(1, Math.ceil(chars.length / HISTORY_CHUNK_CHARS));
    const uploadId = `up-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    for (let i = 0; i < total; i += 1) {
      await this.transport.request(
        'history.put',
        {
          accountKey: params.accountKey,
          ...(params.accountLabel ? { accountLabel: params.accountLabel } : {}),
          sessionId: params.sessionId,
          uploadId,
          index: i,
          count: total,
          data: chars.slice(i * HISTORY_CHUNK_CHARS, (i + 1) * HISTORY_CHUNK_CHARS).join(''),
        },
        20_000,
      );
    }
  }

  async deleteHistory(accountKey: string, sessionId: string): Promise<void> {
    await this.transport.request('history.delete', { accountKey, sessionId }, 10_000);
  }

  async revokeWorkspace(workspaceId: string): Promise<void> {
    await this.transport.request('workspace.revoke', { workspaceId }, 10_000);
  }

  async bindSession(
    params: BindSessionParams,
  ): Promise<{ projectName: string; bootstrap?: WorkspaceBootstrapSnapshot }> {
    const res = await this.transport.request(
      'session.bind',
      params as unknown as Record<string, unknown>,
      10_000,
    );
    this.boundSessions.set(params.sessionId, {
      ...params,
      ...(params.scopePaths ? { scopePaths: [...params.scopePaths] } : {}),
      ...(params.agentAllowedCommands
        ? { agentAllowedCommands: [...params.agentAllowedCommands] }
        : {}),
      includeBootstrap: false,
    });
    this.sessionsNeedingRebind.delete(params.sessionId);
    const bootstrap =
      res.bootstrap && typeof res.bootstrap === 'object'
        ? (res.bootstrap as WorkspaceBootstrapSnapshot)
        : undefined;
    return {
      projectName: String(res.projectName ?? 'workspace'),
      ...(bootstrap ? { bootstrap } : {}),
    };
  }

  isSessionBound(sessionId: string): boolean {
    return this.boundSessions.has(sessionId) && !this.sessionsNeedingRebind.has(sessionId);
  }

  async closeSession(sessionId: string): Promise<void> {
    const toDelete = new Set<string>([sessionId]);
    for (const [sid, saved] of this.boundSessions.entries()) {
      if (saved.parentSessionId === sessionId) {
        toDelete.add(sid);
      }
    }
    for (const sid of toDelete) {
      this.boundSessions.delete(sid);
      this.sessionsNeedingRebind.delete(sid);
      this.inFlightRebinds.delete(sid);
    }
    await this.transport.request('session.close', { sessionId }, 10_000);
  }

  async listLeases(workspaceId: string): Promise<PathLeaseInfo[]> {
    const res = await this.requestReadOnly('lease.list', { workspaceId }, 10_000);
    return Array.isArray(res.leases) ? (res.leases as PathLeaseInfo[]) : [];
  }

  async releaseLeases(params: {
    workspaceId: string;
    paths?: string[];
    ownerSessionId?: string;
  }): Promise<{ released: PathLeaseInfo[]; releasedCount: number }> {
    const res = await this.transport.request('lease.release', params, 10_000);
    const released = Array.isArray(res.released) ? (res.released as PathLeaseInfo[]) : [];
    const releasedCount =
      typeof res.releasedCount === 'number' ? res.releasedCount : released.length;
    return { released, releasedCount };
  }

  async previewTool(params: {
    sessionId: string;
    workspaceId: string;
    operationId: string;
    name: ToolName;
    args: Record<string, unknown>;
  }): Promise<ToolPreviewInfo> {
    const res = await this.requestSessionScoped(
      params.sessionId,
      'tool.preview',
      params,
      20_000,
      true,
    );
    return res as unknown as ToolPreviewInfo;
  }

  async approveTool(params: {
    sessionId: string;
    workspaceId: string;
    operationId: string;
    name: ToolName;
    args: Record<string, unknown>;
    decision: 'allow_once' | 'reject';
  }): Promise<{ approvalId: string; expiresAtMs: number }> {
    const res = await this.requestSessionScoped(
      params.sessionId,
      'tool.approve',
      params,
      15_000,
      false,
    );
    return res as unknown as { approvalId: string; expiresAtMs: number };
  }

  async callTool(params: {
    sessionId: string;
    workspaceId: string;
    operationId: string;
    name: ToolName;
    args: Record<string, unknown>;
    approvalId?: string;
  }): Promise<Record<string, unknown>> {
    const isReadOnlyTool = READ_ONLY_TOOLS.has(params.name);
    // Long-running Flow media generation & FFmpeg post-production pipelines can legitimately run
    // for many minutes (Veo 3.1 video clips + batch cooldowns); never abort them at 65s.
    const timeoutMs =
      COMPILE_INCLUDE_FLOW_CODE && params.name === 'flow_batch_run'
        ? 1_800_000
        : COMPILE_INCLUDE_FLOW_CODE && params.name === 'flow_assemble_video'
          ? 600_000
          : 65_000;
    return this.requestSessionScoped(
      params.sessionId,
      'tool.call',
      params,
      timeoutMs,
      isReadOnlyTool,
    );
  }

  async pollJob(params: {
    sessionId: string;
    workspaceId: string;
    jobId: string;
    stdoutCursor: number;
    stderrCursor: number;
    waitMs?: number;
  }): Promise<Record<string, unknown>> {
    return this.requestSessionScoped(params.sessionId, 'job.poll', params, 20_000, true);
  }

  async stopJob(params: {
    sessionId: string;
    workspaceId: string;
    jobId: string;
  }): Promise<Record<string, unknown>> {
    return this.requestSessionScoped(params.sessionId, 'job.stop', params, 15_000, false);
  }

  async operationStatus(operationId: string): Promise<OperationStatusInfo> {
    const res = await this.requestReadOnly('operation.status', { operationId }, 10_000);
    return res as unknown as OperationStatusInfo;
  }

  async exportLogs(sessionId?: string): Promise<SessionExportInfo> {
    const res = await this.requestReadOnly(
      'logs.export',
      sessionId ? { sessionId } : {},
      15_000,
    );
    return res as unknown as SessionExportInfo;
  }

  async listCheckpoints(
    sessionId: string,
  ): Promise<Array<{ checkpointId: string; workspaceId?: string; requiresConfirmation?: boolean; createdAtMs: number; files: Array<{ relPath: string }> }>> {
    const res = (await this.requestReadOnly('workspace.list_checkpoints', { sessionId })) as {
      checkpoints?: Array<{ checkpointId: string; createdAtMs: number; files: Array<{ relPath: string }> }>;
    };
    return res.checkpoints ?? [];
  }

  async restoreCheckpoint(params: {
    sessionId: string;
    workspaceId: string;
    checkpointId: string;
    confirmLegacy?: boolean;
  }): Promise<{ ok: boolean; restoredFiles: string[] }> {
    return (await this.transport.request('workspace.restore_checkpoint', params)) as {
      ok: boolean;
      restoredFiles: string[];
    };
  }

  async createWorktree(params: {
    parentWorkspaceId: string;
    parentSessionId: string;
    subagentId: string;
  }): Promise<{ worktreeWorkspaceId: string; workspace: WorkspaceSummary }> {
    return (await this.transport.request('worktree.create', params, 30_000)) as unknown as {
      worktreeWorkspaceId: string;
      workspace: WorkspaceSummary;
    };
  }

  async diffWorktree(worktreeWorkspaceId: string): Promise<WorktreeDiffInfo> {
    return (await this.transport.request(
      'worktree.diff',
      { worktreeWorkspaceId },
      15_000,
    )) as unknown as WorktreeDiffInfo;
  }

  async applyWorktree(params: {
    worktreeWorkspaceId: string;
    paths?: string[];
  }): Promise<{ ok: boolean; appliedFiles: string[] }> {
    return (await this.transport.request('worktree.apply', params, 30_000)) as unknown as {
      ok: boolean;
      appliedFiles: string[];
    };
  }

  async cleanupWorktree(worktreeWorkspaceId: string): Promise<{ cleaned: boolean }> {
    return (await this.transport.request(
      'worktree.cleanup',
      { worktreeWorkspaceId },
      20_000,
    )) as unknown as { cleaned: boolean };
  }

  async listMcpServers(workspaceId?: string | null): Promise<McpHubSnapshot> {
    return (await this.transport.request(
      'mcp.list_servers',
      workspaceId ? { workspaceId } : {},
      45_000,
    )) as unknown as McpHubSnapshot;
  }

  async refreshMcpTools(workspaceId?: string | null): Promise<McpHubSnapshot> {
    return (await this.transport.request(
      'mcp.refresh_tools',
      workspaceId ? { workspaceId } : {},
      45_000,
    )) as unknown as McpHubSnapshot;
  }

  async importMcpJson(jsonText: string, workspaceId?: string | null): Promise<McpHubSnapshot> {
    return (await this.transport.request(
      'mcp.import_json',
      { jsonText, ...(workspaceId ? { workspaceId } : {}) },
      45_000,
    )) as unknown as McpHubSnapshot;
  }

  async toggleMcpServer(
    serverId: string,
    enabled: boolean,
    workspaceId?: string | null,
  ): Promise<McpHubSnapshot> {
    return (await this.transport.request(
      'mcp.toggle_server',
      { serverId, enabled, ...(workspaceId ? { workspaceId } : {}) },
      45_000,
    )) as unknown as McpHubSnapshot;
  }

  async removeMcpServer(serverId: string, workspaceId?: string | null): Promise<McpHubSnapshot> {
    return (await this.transport.request(
      'mcp.remove_server',
      { serverId, ...(workspaceId ? { workspaceId } : {}) },
      20_000,
    )) as unknown as McpHubSnapshot;
  }

  async updateMcpToolPolicy(params: {
    serverId: string;
    toolName: string;
    enabled?: boolean;
    readOnlyOverride?: boolean;
    workspaceId?: string | null;
  }): Promise<McpHubSnapshot> {
    return (await this.transport.request('mcp.update_tool', params, 25_000)) as unknown as McpHubSnapshot;
  }

  async listMcpImportCandidates(): Promise<McpImportCandidate[]> {
    const res = (await this.requestReadOnly('mcp.import_candidates', {}, 15_000)) as {
      candidates?: McpImportCandidate[];
    };
    return res.candidates ?? [];
  }

  async setProjectMcpTrust(workspaceId: string, trusted: boolean): Promise<McpHubSnapshot> {
    return (await this.transport.request(
      'mcp.set_project_trust',
      { workspaceId, trusted },
      45_000,
    )) as unknown as McpHubSnapshot;
  }

  async getOutputFilterConfig(): Promise<OutputFilterSnapshot> {
    return (await this.requestReadOnly('output.get_config', {}, 10_000)) as unknown as OutputFilterSnapshot;
  }

  async setOutputFilterConfig(patch: {
    enableBuiltinCompactor?: boolean;
    enableRtk?: boolean;
  }): Promise<OutputFilterSnapshot> {
    return (await this.transport.request('output.set_config', patch, 10_000)) as unknown as OutputFilterSnapshot;
  }

  async suggestWorkspaceFiles(params: {
    workspaceIds: string[];
    query: string;
    limit?: number;
    includeDirs?: boolean;
  }): Promise<WorkspaceSuggestFilesResult> {
    return (await this.requestReadOnly(
      'workspace.suggest_files',
      params,
      8_000,
    )) as unknown as WorkspaceSuggestFilesResult;
  }

  async resolveWorkspaceMentions(params: {
    workspaceIds: string[];
    mentions: WorkspaceMentionTarget[];
    maxFullFileBytes?: number;
    maxTotalInlineBytes?: number;
  }): Promise<WorkspaceResolveMentionsResult> {
    return (await this.requestReadOnly(
      'workspace.resolve_mentions',
      params,
      15_000,
    )) as unknown as WorkspaceResolveMentionsResult;
  }

  async readWorkspaceFileChunk(params: {
    workspaceId: string;
    relativePath: string;
    offsetBytes: number;
    maxBytes?: number;
  }): Promise<WorkspaceFileChunkResult> {
    return (await this.requestReadOnly(
      'workspace.read_file_chunk',
      params,
      15_000,
    )) as unknown as WorkspaceFileChunkResult;
  }

  async clearLogs(): Promise<Record<string, unknown>> {
    return this.transport.request('logs.clear', {}, 10_000);
  }

  async reportFlowEvent(event: FlowExtensionEvent): Promise<Record<string, unknown>> {
    return this.transport.request('flow.event', { event }, 15_000);
  }

  async reportBrowserResult(
    requestId: string,
    result: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    return this.transport.request('browser.result', { requestId, result }, 20_000);
  }

  async pauseFlowBatch(params?: { projectId?: string; reason?: string }): Promise<Record<string, unknown>> {
    return this.transport.request('flow.pause', params ?? {}, 15_000);
  }

  async resumeFlowBatch(params?: { projectId?: string }): Promise<Record<string, unknown>> {
    return this.transport.request('flow.resume', params ?? {}, 30_000);
  }
}

export async function streamWorkspaceFileAsDataUrl(
  client: Pick<ToolClient, 'readWorkspaceFileChunk'>,
  params: {
    workspaceId: string;
    relativePath: string;
    maxTotalBytes?: number;
  },
): Promise<{ dataUrl: string; mimeType: string; sizeBytes: number }> {
  if (!client.readWorkspaceFileChunk) {
    throw new Error('Host does not support workspace.read_file_chunk');
  }
  const maxAllowed = params.maxTotalBytes ?? 10 * 1024 * 1024;
  const byteChunks: Uint8Array[] = [];
  let offsetBytes = 0;
  let mimeType = 'application/octet-stream';
  let totalLength = 0;

  for (let guard = 0; guard < 160; guard += 1) {
    const chunk = await client.readWorkspaceFileChunk({
      workspaceId: params.workspaceId,
      relativePath: params.relativePath,
      offsetBytes,
      maxBytes: 96 * 1024,
    });
    mimeType = chunk.mimeType || mimeType;
    if (chunk.totalBytes > maxAllowed) {
      throw new Error(`文件体积 (${Math.round(chunk.totalBytes / 1024)} KB) 超出挂载上限`);
    }
    if (chunk.base64Data) {
      const bin = atob(chunk.base64Data);
      const arr = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i += 1) {
        arr[i] = bin.charCodeAt(i);
      }
      byteChunks.push(arr);
      totalLength += arr.length;
    }
    offsetBytes += chunk.readBytes;
    if (chunk.eof || chunk.readBytes === 0) {
      break;
    }
  }

  const merged = new Uint8Array(totalLength);
  let pos = 0;
  for (const part of byteChunks) {
    merged.set(part, pos);
    pos += part.length;
  }

  // Encode merged bytes into a single Base64 Data URL in 32 KiB chunks (avoid call stack overflow)
  let binaryStr = '';
  const step = 0x8000;
  for (let i = 0; i < merged.length; i += step) {
    const sub = merged.subarray(i, Math.min(i + step, merged.length));
    let chunkStr = '';
    for (let j = 0; j < sub.length; j += 1) {
      chunkStr += String.fromCharCode(sub[j]!);
    }
    binaryStr += chunkStr;
  }
  return {
    dataUrl: `data:${mimeType};base64,${btoa(binaryStr)}`,
    mimeType,
    sizeBytes: totalLength,
  };
}
