import { McpHubSnapshot, McpImportCandidate } from '../mcp/catalog';
import { PROTOCOL_VERSION, ToolName } from '../protocol/schemas';
import type { TaskCheckpoint } from '../storage/indexeddb';
import { HostCommandEnvelope, NativeTransport } from './transport';

/** Code points per `history.put` / `history.get` chunk (must stay below the 256 KiB frame cap). */
export const HISTORY_CHUNK_CHARS = 32_000;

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

export interface HostHelloInfo {
  hostName: string;
  hostVersion: string;
  protocolVersion: number;
  os: string;
  arch: string;
  maxFrameBytes: number;
  privilegeNotice: string;
  outputFilter?: OutputFilterSnapshot;
  capabilities: string[];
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
  error?: { code: string; message: string; retryable: boolean };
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

export interface ToolClient {
  hello(): Promise<HostHelloInfo>;
  health(): Promise<Record<string, unknown>>;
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
  getOutputFilterConfig?(): Promise<OutputFilterSnapshot>;
  setOutputFilterConfig?(patch: {
    enableBuiltinCompactor?: boolean;
    enableRtk?: boolean;
  }): Promise<OutputFilterSnapshot>;
  onDisconnect(cb: (reason: string) => void): () => void;
  onHostCommand?(cb: (cmd: HostCommandEnvelope) => void): () => void;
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
    stage: 'queued' | 'booting_tab' | 'thinking' | 'running_tools' | 'writing_result';
    round?: number;
    thinkingSummary?: string;
    toolCallsCount?: number;
    pool?: Array<Record<string, unknown>>;
  }): Promise<void>;
  dockTaskFinish?(params: {
    taskId: string;
    convId?: string;
    status: 'completed' | 'failed' | 'cancelled' | 'timeout';
    finalReply?: string;
    error?: string;
    pool?: Array<Record<string, unknown>>;
  }): Promise<void>;
}

export class NativeHostClient implements ToolClient {
  constructor(private readonly transport: NativeTransport) {}

  onDisconnect(cb: (reason: string) => void): () => void {
    return this.transport.onDisconnect(cb);
  }

  onHostCommand(cb: (cmd: HostCommandEnvelope) => void): () => void {
    return this.transport.onHostCommand(cb);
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
    stage: 'queued' | 'booting_tab' | 'thinking' | 'running_tools' | 'writing_result';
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
    status: 'completed' | 'failed' | 'cancelled' | 'timeout';
    finalReply?: string;
    error?: string;
    pool?: Array<Record<string, unknown>>;
  }): Promise<void> {
    await this.transport.request('dock.task.finish', params, 15_000);
  }

  async hello(): Promise<HostHelloInfo> {
    const res = await this.transport.request('hello', { protocolVersion: PROTOCOL_VERSION }, 10_000);
    return res as unknown as HostHelloInfo;
  }

  async health(): Promise<Record<string, unknown>> {
    return this.transport.request('health', {}, 5_000);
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
    return (await this.transport.request(
      'setup.dock_status',
      {},
      10_000,
    )) as unknown as DockAgentConfigSnapshot;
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
    const res = await this.transport.request('workspace.list', {}, 10_000);
    return (res.workspaces as WorkspaceSummary[]) ?? [];
  }

  /** Reads host-persisted shared projects (cross-browser). `exists=false` when never written. */
  async getProjects(): Promise<{ exists: boolean; projects: unknown[] }> {
    const res = await this.transport.request('projects.get', {}, 10_000);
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
  // Native Messaging frames are capped at 256 KiB, so documents travel in ordered chunks.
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
    const res = await this.transport.request('history.accounts', {}, 10_000);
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
    const res = await this.transport.request('history.list', { accountKey }, 15_000);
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
        const res = await this.transport.request(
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

  async bindSession(params: {
    sessionId: string;
    parentSessionId?: string;
    workspaceId: string;
    mode: PermissionMode;
    scopePaths?: string[];
    agentAllowedCommands?: string[];
    includeBootstrap?: boolean;
  }): Promise<{ projectName: string; bootstrap?: WorkspaceBootstrapSnapshot }> {
    const res = await this.transport.request('session.bind', params, 10_000);
    const bootstrap =
      res.bootstrap && typeof res.bootstrap === 'object'
        ? (res.bootstrap as WorkspaceBootstrapSnapshot)
        : undefined;
    return {
      projectName: String(res.projectName ?? 'workspace'),
      ...(bootstrap ? { bootstrap } : {}),
    };
  }

  async closeSession(sessionId: string): Promise<void> {
    await this.transport.request('session.close', { sessionId }, 10_000);
  }

  async listLeases(workspaceId: string): Promise<PathLeaseInfo[]> {
    const res = await this.transport.request('lease.list', { workspaceId }, 10_000);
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
    const res = await this.transport.request('tool.preview', params, 20_000);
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
    const res = await this.transport.request('tool.approve', params, 15_000);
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
    return this.transport.request('tool.call', params, 65_000);
  }

  async pollJob(params: {
    sessionId: string;
    workspaceId: string;
    jobId: string;
    stdoutCursor: number;
    stderrCursor: number;
    waitMs?: number;
  }): Promise<Record<string, unknown>> {
    return this.transport.request('job.poll', params, 20_000);
  }

  async stopJob(params: {
    sessionId: string;
    workspaceId: string;
    jobId: string;
  }): Promise<Record<string, unknown>> {
    return this.transport.request('job.stop', params, 15_000);
  }

  async operationStatus(operationId: string): Promise<OperationStatusInfo> {
    const res = await this.transport.request('operation.status', { operationId }, 10_000);
    return res as unknown as OperationStatusInfo;
  }

  async exportLogs(sessionId?: string): Promise<SessionExportInfo> {
    const res = await this.transport.request(
      'logs.export',
      sessionId ? { sessionId } : {},
      15_000,
    );
    return res as unknown as SessionExportInfo;
  }

  async listCheckpoints(
    sessionId: string,
  ): Promise<Array<{ checkpointId: string; createdAtMs: number; files: Array<{ relPath: string }> }>> {
    const res = (await this.transport.request('workspace.list_checkpoints', { sessionId })) as {
      checkpoints?: Array<{ checkpointId: string; createdAtMs: number; files: Array<{ relPath: string }> }>;
    };
    return res.checkpoints ?? [];
  }

  async restoreCheckpoint(params: {
    sessionId: string;
    workspaceId: string;
    checkpointId: string;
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
    const res = (await this.transport.request('mcp.import_candidates', {}, 15_000)) as {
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
    return (await this.transport.request('output.get_config', {}, 10_000)) as unknown as OutputFilterSnapshot;
  }

  async setOutputFilterConfig(patch: {
    enableBuiltinCompactor?: boolean;
    enableRtk?: boolean;
  }): Promise<OutputFilterSnapshot> {
    return (await this.transport.request('output.set_config', patch, 10_000)) as unknown as OutputFilterSnapshot;
  }

  async clearLogs(): Promise<Record<string, unknown>> {
    return this.transport.request('logs.clear', {}, 10_000);
  }
}
