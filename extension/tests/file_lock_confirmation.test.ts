// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { mountSidePanelApp, SidePanelActions } from '../entrypoints/sidepanel/ui';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  PlatformAdapter,
  SendReceipt,
} from '../src/adapter/common/types';
import {
  FILE_LOCK_SKIP_MARKER,
  groupFileLocksByOwner,
  parseFileLockError,
  PendingFileLockConflict,
  resolveLockOwnerSession,
} from '../src/agent/file-lock';
import { AgentRuntime } from '../src/agent/loop';
import { PathLeaseInfo, ToolClient, ToolPreviewInfo } from '../src/native/client';
import { NativeRpcError } from '../src/native/transport';
import { deriveAggregateBadge, deriveTurnFeedback } from '../src/sidepanel/feedback-model';
import { classifyDomUserTurn } from '../src/storage/history-sync';
import { IndexedDbCheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';

class MockLockAdapter implements PlatformAdapter {
  private readonly listeners = new Set<(ev: AdapterEvent) => void>();
  readonly sentMessages: string[] = [];
  snap: ConversationSnapshot = {
    conversationKey: 'conv:lock-1',
    route: '/app/lock-1',
    documentId: 'doc-lock-1',
    assistantTurnCount: 0,
    assistantMessageKey: null,
    userTurnCount: 0,
    userMessageKey: null,
    generating: false,
    text: '',
    draft: '',
    error: null,
    platformBlocked: false,
    gcbCodeBlocks: [],
  };

  observe(listener: (ev: AdapterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async snapshot(): Promise<ConversationSnapshot> {
    return { ...this.snap };
  }

  async send(
    text: string,
    _expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
  ): Promise<SendReceipt> {
    this.sentMessages.push(text);
    const nextUserCount = this.snap.userTurnCount + 1;
    const userMessageKey = `u-${nextUserCount}`;
    this.snap = { ...this.snap, draft: '', userTurnCount: nextUserCount, userMessageKey };
    return {
      ok: true,
      submittedAtMs: Date.now(),
      userMessageKey,
      assistantBaselineKey: this.snap.assistantMessageKey,
      assistantBaselineCount: this.snap.assistantTurnCount,
    };
  }

  async stopGeneration(): Promise<void> {
    this.snap.generating = false;
  }

  markTurnBaseline(snapshot: ConversationSnapshot): void {
    this.snap = { ...snapshot };
  }

  emitReply(gcbJson: string, prose = ''): void {
    const rawText = prose ? `${prose}\n\`\`\`gcb\n${gcbJson}\n\`\`\`` : `\`\`\`gcb\n${gcbJson}\n\`\`\``;
    this.snap = {
      ...this.snap,
      assistantTurnCount: this.snap.assistantTurnCount + 1,
      assistantMessageKey: `a-${this.snap.assistantTurnCount + 1}`,
      generating: false,
      text: rawText,
      displayProse: prose,
      gcbCodeBlocks: [gcbJson],
    };
    for (const cb of this.listeners) {
      cb({ type: 'turn_completed', snapshot: { ...this.snap } });
    }
  }
}

class MockLockHost implements ToolClient {
  readonly leases = new Map<string, string>();
  readonly executedCalls: Array<{ name: string; paths: string[] }> = [];
  readonly closedSessions: string[] = [];
  readonly releasedLeasesCalls: Array<{ workspaceId: string; paths?: string[]; ownerSessionId?: string }> = [];
  supportsLeaseRelease = true;

  private extractPaths(name: string, args: Record<string, unknown>): string[] {
    if (name === 'edit_files' && Array.isArray(args.edits)) {
      return (args.edits as Array<{ path?: string }>).map((e) => String(e.path ?? '')).filter(Boolean);
    }
    if (name === 'write_file' && typeof args.path === 'string') {
      return [args.path];
    }
    return [];
  }

  private checkLease(sessionId: string, paths: string[]): void {
    const conflicts: Array<[string, string]> = [];
    for (const p of paths) {
      const owner = this.leases.get(p);
      if (owner && owner !== sessionId) {
        conflicts.push([p, owner]);
      }
    }
    if (conflicts.length === 1) {
      const [p, owner] = conflicts[0]!;
      throw new NativeRpcError({
        code: 'PATCH_CONFLICT',
        message: `File '${p}' is currently locked by parallel session '${owner}'; coordinate non-overlapping scopes or use worktree isolation`,
        retryable: false,
      });
    }
    if (conflicts.length > 1) {
      const [firstPath, firstOwner] = conflicts[0]!;
      const extras = conflicts.slice(1).map(([p, o]) => `'${p}' by '${o}'`).join(', ');
      throw new NativeRpcError({
        code: 'PATCH_CONFLICT',
        message: `File '${firstPath}' is currently locked by parallel session '${firstOwner}' (also locked: ${extras}); coordinate non-overlapping scopes or use worktree isolation`,
        retryable: false,
      });
    }
  }

  async hello() {
    return {
      hostName: 'mock-host',
      hostVersion: '0.1.0',
      protocolVersion: 1,
      os: 'windows',
      arch: 'x86_64',
      maxFrameBytes: 4_194_304,
      privilegeNotice: '',
      capabilities: ['filesystem.pathLeases', 'filesystem.pathLeaseControl'],
    };
  }
  async health() {
    return { status: 'ok' };
  }
  async pickWorkspace() {
    return { workspaceId: 'ws-1', name: 'demo', displayHint: 'demo', allowSendToGemini: true, lastUsedAtMs: 0 };
  }
  async listWorkspaces() {
    return [];
  }
  async revokeWorkspace() {}
  async bindSession() {
    return { projectName: 'gemini-coding-bridge' };
  }
  async closeSession(sessionId: string) {
    this.closedSessions.push(sessionId);
    for (const [p, owner] of Array.from(this.leases.entries())) {
      if (owner === sessionId) this.leases.delete(p);
    }
  }
  async listLeases(_workspaceId: string): Promise<PathLeaseInfo[]> {
    return Array.from(this.leases.entries()).map(([path, ownerSessionId]) => ({
      path,
      ownerSessionId,
    }));
  }
  async releaseLeases(params: {
    workspaceId: string;
    paths?: string[];
    ownerSessionId?: string;
  }): Promise<{ released: PathLeaseInfo[]; releasedCount: number }> {
    this.releasedLeasesCalls.push(params);
    if (!this.supportsLeaseRelease) {
      throw new NativeRpcError({
        code: 'INVALID_PROTOCOL',
        message: "Unknown RPC method 'lease.release'",
        retryable: false,
      });
    }
    const released: PathLeaseInfo[] = [];
    for (const [path, owner] of Array.from(this.leases.entries())) {
      if (params.ownerSessionId && owner !== params.ownerSessionId) continue;
      if (params.paths && params.paths.length > 0 && !params.paths.includes(path)) continue;
      this.leases.delete(path);
      released.push({ path, ownerSessionId: owner });
    }
    return { released, releasedCount: released.length };
  }
  async previewTool(params: {
    sessionId: string;
    workspaceId: string;
    operationId: string;
    name: string;
    args: Record<string, unknown>;
  }): Promise<ToolPreviewInfo> {
    const paths = this.extractPaths(params.name, params.args);
    this.checkLease(params.sessionId, paths);
    return {
      operationId: params.operationId,
      tool: params.name as ToolPreviewInfo['tool'],
      requiresApproval: false,
      summary: `修改 ${paths.join(', ')}`,
      expectedHashes: [],
      risks: [],
    };
  }
  async approveTool() {
    return { approvalId: 'apr-1', expiresAtMs: Date.now() + 60_000 };
  }
  async callTool(params: {
    sessionId: string;
    workspaceId: string;
    operationId: string;
    name: string;
    args: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    const paths = this.extractPaths(params.name, params.args);
    this.checkLease(params.sessionId, paths);
    for (const p of paths) {
      this.leases.set(p, params.sessionId);
    }
    this.executedCalls.push({ name: params.name, paths });
    return {
      files: paths.map((path) => ({ path })),
      durationMs: 5,
    };
  }
  async pollJob() {
    return { running: false };
  }
  async stopJob() {
    return { stopped: true };
  }
  async operationStatus(operationId: string) {
    return { operationId, found: false, state: 'NOT_FOUND' as const };
  }
  async exportLogs() {
    return { dataDirHint: '', operations: [] };
  }
  async clearLogs() {
    return {};
  }
  onDisconnect() {
    return () => {};
  }
}

describe('file-lock error parsing, pause confirmation runtime, and UI prompt panels', () => {
  it('parses single and multi-file lease lock errors while ignoring ordinary patch mismatches', () => {
    expect(
      parseFileLockError({
        code: 'PATCH_CONFLICT',
        message:
          "File 'extension/entrypoints/workbench/ux-polish.css' is currently locked by parallel session 's-mxfkif1x-v6tx'; coordinate non-overlapping scopes or use worktree isolation",
      }),
    ).toEqual([
      {
        path: 'extension/entrypoints/workbench/ux-polish.css',
        ownerSessionId: 's-mxfkif1x-v6tx',
      },
    ]);

    expect(
      parseFileLockError({
        code: 'PATCH_CONFLICT',
        message:
          "File 'a.ts' is currently locked by parallel session 's-1' (also locked: 'b.ts' by 's-1', 'c.ts' by 's-2'); coordinate non-overlapping scopes or use worktree isolation",
      }),
    ).toEqual([
      { path: 'a.ts', ownerSessionId: 's-1' },
      { path: 'b.ts', ownerSessionId: 's-1' },
      { path: 'c.ts', ownerSessionId: 's-2' },
    ]);

    // Ordinary oldText mismatch is NOT a file lock
    expect(
      parseFileLockError({
        code: 'PATCH_CONFLICT',
        message: "Exact target snippet 'oldText' not found in 'extension/entrypoints/workbench/ui.ts'",
      }),
    ).toEqual([]);
  });

  it('resolves lock owners across active tasks, recent sessions, subagents, companion folders, and stale leases', () => {
    const activeTasks = [
      {
        tabId: 42,
        sessionId: 's-mxfkif1x-v6tx',
        platform: 'gemini' as const,
        conversationKey: 'conv:other',
        route: '/app/other',
        workspaceId: 'ws-1',
        projectName: 'gemini-coding-bridge',
        title: '侧边栏折叠按钮调整',
        state: 'WAIT_AI' as const,
        round: 4,
        updatedAtMs: 1_700_000_000_000,
      },
    ];

    const exact = resolveLockOwnerSession('s-mxfkif1x-v6tx::folder::ws-2', { activeTasks });
    expect(exact.displayName).toBe('侧边栏折叠按钮调整');
    expect(exact.isActivelyRunning).toBe(true);
    expect(exact.switchTarget?.sessionTabId).toBe(42);

    const siblingSub = resolveLockOwnerSession('sub-mxfkif1x-coder-ab12', { activeTasks });
    expect(siblingSub.displayName).toContain('侧边栏折叠按钮调整');
    expect(siblingSub.displayName).toContain('@coder');

    const stale = resolveLockOwnerSession('s-dead-0000', { activeTasks });
    expect(stale.statusKind).toBe('stale');
    expect(stale.isActivelyRunning).toBe(false);

    const groups = groupFileLocksByOwner(
      [
        { path: 'extension/entrypoints/workbench/ux-polish.css', ownerSessionId: 's-mxfkif1x-v6tx', workspaceId: 'ws-1' },
        { path: 'extension/entrypoints/workbench/ui.ts', ownerSessionId: 's-mxfkif1x-v6tx', workspaceId: 'ws-1' },
      ],
      { activeTasks },
    );
    expect(groups).toHaveLength(1);
    expect(groups[0]!.entries).toHaveLength(2);
  });

  it('pauses immediately on locked files without auto-sending to AI, retries safely, and completes after unlock', async () => {
    const adapter = new MockLockAdapter();
    const host = new MockLockHost();
    host.leases.set('extension/entrypoints/workbench/ux-polish.css', 's-mxfkif1x-v6tx');
    host.leases.set('extension/entrypoints/workbench/ui.ts', 's-mxfkif1x-v6tx');
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();

    const runtime = new AgentRuntime(adapter, host, store);
    const cp0 = await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '调整并发上限并更新滑轨样式',
      mode: 'agent',
      autoSend: true,
    });
    expect(adapter.sentMessages).toHaveLength(1);

    // Round 1 emits 3 edits: test file (unlocked) + ux-polish.css (locked) + ui.ts (locked)
    const callsJson = JSON.stringify({
      v: 1,
      type: 'calls',
      session: cp0.sessionId,
      request: 'r1',
      round: 1,
      calls: [
        { id: 'c1', name: 'edit_files', args: { edits: [{ path: 'extension/tests/v3_subagent.test.ts', oldText: 'a', newText: 'b', expectedHash: 'h1' }] } },
        { id: 'c2', name: 'edit_files', args: { edits: [{ path: 'extension/entrypoints/workbench/ux-polish.css', oldText: 'a', newText: 'b', expectedHash: 'h2' }] } },
        { id: 'c3', name: 'edit_files', args: { edits: [{ path: 'extension/entrypoints/workbench/ui.ts', oldText: 'a', newText: 'b', expectedHash: 'h3' }] } },
      ],
    });
    adapter.emitReply(callsJson, '补充单测并更新滑轨样式');

    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.state).toBe('PAUSED');
    });

    const pausedCp = runtime.getCheckpoint()!;
    expect(pausedCp.pendingFileLock).not.toBeNull();
    expect(pausedCp.pendingFileLock!.locks.map((l) => l.path)).toEqual([
      'extension/entrypoints/workbench/ux-polish.css',
      'extension/entrypoints/workbench/ui.ts',
    ]);
    expect(pausedCp.pendingFileLock!.completedSummary).toContain('修改 1 个文件');
    expect(pausedCp.pendingOutboundText).toBeNull();
    // Crucial: MUST NOT auto-send lock failures back to Gemini!
    expect(adapter.sentMessages).toHaveLength(1);
    expect(host.executedCalls).toHaveLength(1);

    // Retrying while still locked keeps task paused, increments retryAttempts, and sends nothing to AI
    const stillLockedRes = await runtime.resolveFileLock('retry');
    expect(stillLockedRes.resolved).toBe(false);
    expect(stillLockedRes.stillLocked).toBe(true);
    expect(runtime.getCheckpoint()?.state).toBe('PAUSED');
    expect(runtime.getCheckpoint()?.pendingFileLock?.retryAttempts).toBe(1);
    expect(runtime.getCheckpoint()?.pendingFileLock?.lastRetryMessage).toContain('第 1 次重试');
    expect(adapter.sentMessages).toHaveLength(1);
    // Already-succeeded edit c1 was NOT re-executed
    expect(host.executedCalls).toHaveLength(1);

    // Parallel session finishes and releases locks -> Retry now executes c2 & c3 and resumes AI loop!
    await host.closeSession('s-mxfkif1x-v6tx');
    const okRes = await runtime.resolveFileLock('retry');
    expect(okRes.resolved).toBe(true);
    expect(okRes.stillLocked).toBe(false);
    expect(runtime.getCheckpoint()?.pendingFileLock).toBeNull();
    expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    expect(runtime.getCheckpoint()?.round).toBe(2);
    expect(adapter.sentMessages).toHaveLength(2);
    expect(host.executedCalls.map((c) => c.paths[0])).toEqual([
      'extension/tests/v3_subagent.test.ts',
      'extension/entrypoints/workbench/ux-polish.css',
      'extension/entrypoints/workbench/ui.ts',
    ]);
  });

  it('supports force_unlock (including older-host fallback safety) and skip_to_ai actions', async () => {
    // Part A: force_unlock with native lease.release
    const adapterA = new MockLockAdapter();
    const hostA = new MockLockHost();
    hostA.leases.set('src/a.ts', 's-other');
    const storeA = new IndexedDbCheckpointStore();
    await storeA.clearAll();
    const rtA = new AgentRuntime(adapterA, hostA, storeA);
    const cpA = await rtA.startTask({
      tabId: 2,
      workspaceId: 'ws-1',
      userTask: '修改 a.ts',
      mode: 'agent',
      autoSend: true,
    });
    adapterA.emitReply(
      JSON.stringify({
        v: 1,
        type: 'calls',
        session: cpA.sessionId,
        request: 'r1',
        round: 1,
        calls: [{ id: 'c1', name: 'edit_files', args: { edits: [{ path: 'src/a.ts', oldText: 'x', newText: 'y', expectedHash: 'h' }] } }],
      }),
    );
    await vi.waitFor(() => expect(rtA.getCheckpoint()?.pendingFileLock).not.toBeNull());

    // Simulate older Host without lease.release when owner is actively running -> safely rejects!
    hostA.supportsLeaseRelease = false;
    await expect(
      rtA.resolveFileLock('force_unlock', { isOwnerSessionActivelyRunning: () => true }),
    ).rejects.toThrow(/仍在运行中/);
    expect(rtA.getCheckpoint()?.state).toBe('PAUSED');

    // Now enable native lease.release -> releases lease and completes edit!
    hostA.supportsLeaseRelease = true;
    const forceRes = await rtA.resolveFileLock('force_unlock', {
      isOwnerSessionActivelyRunning: () => true,
    });
    expect(forceRes.resolved).toBe(true);
    expect(forceRes.releasedCount).toBe(1);
    expect(rtA.getCheckpoint()?.state).toBe('WAIT_AI');
    expect(hostA.executedCalls).toHaveLength(1);

    // Part B: skip_to_ai keeps lock untouched and sends structured lock skip notice to AI
    const adapterB = new MockLockAdapter();
    const hostB = new MockLockHost();
    hostB.leases.set('src/locked.ts', 's-busy');
    const storeB = new IndexedDbCheckpointStore();
    await storeB.clearAll();
    const rtB = new AgentRuntime(adapterB, hostB, storeB);
    const cpB = await rtB.startTask({
      tabId: 3,
      workspaceId: 'ws-1',
      userTask: '修改 locked.ts',
      mode: 'agent',
      autoSend: true,
    });
    adapterB.emitReply(
      JSON.stringify({
        v: 1,
        type: 'calls',
        session: cpB.sessionId,
        request: 'r1',
        round: 1,
        calls: [{ id: 'c1', name: 'edit_files', args: { edits: [{ path: 'src/locked.ts', oldText: 'x', newText: 'y', expectedHash: 'h' }] } }],
      }),
    );
    await vi.waitFor(() => expect(rtB.getCheckpoint()?.pendingFileLock).not.toBeNull());

    const skipRes = await rtB.resolveFileLock('skip_to_ai');
    expect(skipRes.resolved).toBe(true);
    expect(hostB.leases.get('src/locked.ts')).toBe('s-busy');
    expect(rtB.getCheckpoint()?.pendingFileLock).toBeNull();
    expect(rtB.getCheckpoint()?.state).toBe('WAIT_AI');
    const outbound = adapterB.sentMessages[1] ?? '';
    expect(outbound).toContain(FILE_LOCK_SKIP_MARKER);
    expect(outbound).toContain('PATCH_CONFLICT');
    expect(classifyDomUserTurn(outbound).isInternalGcbEnvelope).toBe(true);
  });

  it('renders the inline file-lock confirmation panel in Workbench and Side Panel with badges', async () => {
    const conflict: PendingFileLockConflict = {
      callId: 'c2',
      toolName: 'edit_files',
      operationId: 'op-2',
      workspaceId: 'ws-1',
      ownerSessionId: 's-mxfkif1x-v6tx',
      rawMessage: "File 'extension/entrypoints/workbench/ux-polish.css' is currently locked by parallel session 's-mxfkif1x-v6tx'",
      completedSummary: '修改 1 个文件',
      detectedAtMs: 1_700_000_000_000,
      retryAttempts: 1,
      lastRetryMessage: '第 1 次重试检查：文件仍被并行会话 s-mxfkif1x-v6tx 锁定',
      locks: [
        { path: 'extension/entrypoints/workbench/ux-polish.css', ownerSessionId: 's-mxfkif1x-v6tx', workspaceId: 'ws-1' },
        { path: 'extension/entrypoints/workbench/ui.ts', ownerSessionId: 's-mxfkif1x-v6tx', workspaceId: 'ws-1' },
      ],
    };

    const cp: TaskCheckpoint = {
      sessionId: 's-cur',
      projectName: 'gemini-coding-bridge',
      os: 'windows',
      binding: { tabId: 1, documentId: 'd1', conversationKey: 'conv:1', workspaceId: 'ws-1' },
      mode: 'agent',
      autoSend: true,
      state: 'PAUSED',
      round: 5,
      maxRounds: 60,
      requestId: 'r5',
      pendingOutboundText: null,
      pendingNextRequestId: null,
      pendingNextRound: null,
      pendingApproval: null,
      pendingFileLock: conflict,
      activeJobId: null,
      operations: [],
      recentSummary: '修改 1 个文件',
      modifiedFiles: ['extension/tests/v3_subagent.test.ts'],
      testStatus: 'pending_retest',
      pauseReason: '文件 extension/entrypoints/workbench/ux-polish.css 等 2 个文件正被并行会话 s-mxfkif1x-v6tx 锁定，已暂停等待你确认接下来操作',
      aiQuestion: null,
      finalSummary: null,
      logs: [],
      messages: [],
      updatedAtMs: 1_700_000_000_000,
    };

    const activeTasks = [
      {
        tabId: 9,
        sessionId: 's-mxfkif1x-v6tx',
        platform: 'gemini' as const,
        conversationKey: 'conv:owner',
        route: '/app/owner',
        workspaceId: 'ws-1',
        projectName: 'gemini-coding-bridge',
        title: '侧边栏折叠按钮调整',
        state: 'WAIT_AI' as const,
        round: 3,
        updatedAtMs: 1_700_000_000_000,
      },
    ];

    const state = {
      hostConnected: true,
      hostError: null,
      hostInfo: null,
      workspaces: [],
      preferences: {
        mode: 'agent' as const,
        autoSend: true,
        selectedWorkspaceId: 'ws-1',
        agentAllowedCommands: [],
      },
      activeTabGemini: {
        tabId: 1,
        platform: 'gemini' as const,
        conversationKey: 'conv:1',
        documentId: 'd1',
        generating: false,
        hasDraft: false,
      },
      checkpoint: cp,
      activeTasks,
    };

    expect(deriveAggregateBadge([cp]).text).toBe('锁定');
    expect(deriveTurnFeedback(state).actorLabel).toContain('文件被锁定');

    const resolveFileLock = vi.fn(async () => ({
      resolved: true,
      stillLocked: false,
      message: '已处理',
    }));
    const switchConversation = vi.fn(async () => ({ switchedTab: true }));
    const stop = vi.fn(async () => undefined);

    const wbRoot = document.createElement('div');
    document.body.appendChild(wbRoot);
    try {
      const controller: WorkbenchController = {
        openSetupPage: vi.fn(async () => undefined),
        openActivityPage: vi.fn(async () => undefined),
        focusGeminiTab: vi.fn(async () => undefined),
        pickWorkspace: vi.fn(async () => undefined),
        selectWorkspace: vi.fn(async () => undefined),
        updatePreferences: vi.fn(async () => undefined),
        startTask: vi.fn(async () => undefined),
        switchConversation,
        enqueueSteering: vi.fn(async () => undefined),
        confirmSend: vi.fn(async () => undefined),
        decideApproval: vi.fn(async () => undefined),
        resolveFileLock,
        pause: vi.fn(async () => undefined),
        resume: vi.fn(async () => undefined),
        stop,
        requestCompaction: vi.fn(async () => ''),
        restoreLatestCheckpoint: vi.fn(async () => []),
      };
      const wb = mountWorkbenchApp(wbRoot, controller);
      wb.updateState(state);

      const card = wbRoot.querySelector('[data-testid="wb-inline-file-lock"]')!;
      expect(card).not.toBeNull();
      expect(card.textContent).toContain('侧边栏折叠按钮调整');
      expect(card.textContent).toContain('extension/entrypoints/workbench/ux-polish.css');
      expect(card.textContent).toContain('extension/entrypoints/workbench/ui.ts');
      expect(card.querySelector('[data-testid="wb-lock-retry-note"]')?.textContent).toContain('第 1 次重试');

      card.querySelector<HTMLButtonElement>('[data-testid="wb-btn-lock-inspect-owner"]')!.click();
      expect(switchConversation).toHaveBeenCalledWith(
        expect.objectContaining({ conversationKey: 'conv:owner', sessionTabId: 9 }),
      );

      wbRoot.querySelector<HTMLButtonElement>('[data-testid="wb-btn-lock-retry"]')!.click();
      await vi.waitFor(() => {
        expect(resolveFileLock).toHaveBeenCalledWith('retry');
        expect(
          wbRoot.querySelector<HTMLButtonElement>('[data-testid="wb-btn-lock-force-unlock"]')!.disabled,
        ).toBe(false);
      });

      wbRoot.querySelector<HTMLButtonElement>('[data-testid="wb-btn-lock-force-unlock"]')!.click();
      await vi.waitFor(() => {
        expect(resolveFileLock).toHaveBeenCalledWith('force_unlock');
        expect(
          wbRoot.querySelector<HTMLButtonElement>('[data-testid="wb-btn-lock-skip"]')!.disabled,
        ).toBe(false);
      });

      wbRoot.querySelector<HTMLButtonElement>('[data-testid="wb-btn-lock-skip"]')!.click();
      await vi.waitFor(() => {
        expect(resolveFileLock).toHaveBeenCalledWith('skip_to_ai');
        expect(
          wbRoot.querySelector<HTMLButtonElement>('[data-testid="wb-btn-lock-stop"]')!.disabled,
        ).toBe(false);
      });

      wbRoot.querySelector<HTMLButtonElement>('[data-testid="wb-btn-lock-stop"]')!.click();
      expect(stop).toHaveBeenCalled();
    } finally {
      wbRoot.remove();
    }

    // Side Panel also renders the dedicated file-lock confirmation card
    const spRoot = document.createElement('div');
    document.body.appendChild(spRoot);
    try {
      const spResolve = vi.fn(async () => ({ resolved: true, stillLocked: false, message: 'ok' }));
      const spActions: SidePanelActions = {
        checkConnection: vi.fn(async () => undefined),
        pickWorkspace: vi.fn(async () => undefined),
        selectWorkspace: vi.fn(async () => undefined),
        revokeWorkspace: vi.fn(async () => undefined),
        updatePreferences: vi.fn(async () => undefined),
        startTask: vi.fn(async () => undefined),
        confirmSend: vi.fn(async () => undefined),
        sendProtocolReminder: vi.fn(async () => undefined),
        decideApproval: vi.fn(async () => undefined),
        resolveFileLock: spResolve,
        pause: vi.fn(async () => undefined),
        resume: vi.fn(async () => undefined),
        stop: vi.fn(async () => undefined),
        exportLogs: vi.fn(async () => ''),
        clearLogs: vi.fn(async () => undefined),
      };
      const sp = mountSidePanelApp(spRoot, spActions);
      sp.updateState(state);
      const spCard = spRoot.querySelector('[data-testid="card-file-lock"]')!;
      expect(spCard).not.toBeNull();
      expect(spCard.textContent).toContain('侧边栏折叠按钮调整');
      spCard.querySelector<HTMLButtonElement>('[data-testid="btn-lock-force-unlock"]')!.click();
      await vi.waitFor(() => expect(spResolve).toHaveBeenCalledWith('force_unlock'));
    } finally {
      spRoot.remove();
    }
  });
});
