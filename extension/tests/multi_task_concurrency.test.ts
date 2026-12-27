// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mountSidePanelApp } from '../entrypoints/sidepanel/ui';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  SendReceipt,
} from '../src/adapter/common/types';
import {
  MultiTaskSessionManager,
  resolveStartTaskPlan,
  TabAdapterLike,
} from '../src/agent/session-manager';
import { ToolClient } from '../src/native/client';
import { buildInitialTaskPrompt } from '../src/protocol/prompt';
import { ToolArgsSchemas } from '../src/protocol/schemas';
import { BridgeDashboardState, LiveTaskSummary } from '../src/runtime-messages';
import { deriveAggregateBadge } from '../src/sidepanel/feedback-model';
import { IndexedDbCheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';
import { DEFAULT_PREFERENCES, WebModelPlatform } from '../src/storage/preferences';
import { SubagentOrchestrator } from '../src/subagent/orchestrator';
import { ManagedWorkerTabPool, WorkerAcquireContext } from '../src/subagent/tab-pool';
import { createBidirectionalNewChatSync } from '../src/workbench/session-sync';
import { buildSidebarTreeModel } from '../src/workbench/sidebar-model';

class FakeTabAdapter implements TabAdapterLike {
  private boundTabId: number | null;
  private platform: WebModelPlatform;
  private listeners = new Set<(ev: AdapterEvent) => void>();
  private turnCount = 0;
  private lastText = '';
  public sentPayloads: string[] = [];
  public conversationKey: string;
  public documentId: string;
  public route: string;

  constructor(tabId: number, platform: WebModelPlatform, conversationKey: string) {
    this.boundTabId = tabId;
    this.platform = platform;
    this.conversationKey = conversationKey;
    this.documentId = `doc-tab-${tabId}`;
    this.route =
      platform === 'aistudio'
        ? conversationKey === 'conv:new'
          ? '/prompts/new_chat'
          : `/prompts/${conversationKey.replace('aistudio:prompt:', '')}`
        : conversationKey === 'conv:new'
          ? '/app'
          : `/app/${conversationKey.replace('conv:', '')}`;
  }

  setTargetTab(tabId: number | null, platform?: WebModelPlatform): void {
    this.boundTabId = tabId;
    if (platform) this.platform = platform;
  }

  getTargetTab(): number | null {
    return this.boundTabId;
  }

  setPreferredPlatform(platform: WebModelPlatform): void {
    this.platform = platform;
  }

  getPreferredPlatform(): WebModelPlatform {
    return this.platform;
  }

  dispatchFromTrustedTab(
    tabId: number,
    _senderDocumentId: string | undefined,
    event: AdapterEvent,
  ): void {
    if (this.boundTabId !== null && tabId !== this.boundTabId) return;
    for (const cb of this.listeners) cb(event);
  }

  async snapshot(): Promise<ConversationSnapshot> {
    return {
      route: this.route,
      documentId: this.documentId,
      conversationKey: this.conversationKey,
      generating: false,
      draft: '',
      assistantTurnCount: this.turnCount,
      userTurnCount: this.sentPayloads.length,
      assistantMessageKey: this.turnCount > 0 ? `m-${this.boundTabId}-${this.turnCount}` : null,
      userMessageKey:
        this.sentPayloads.length > 0 ? `u-${this.boundTabId}-${this.sentPayloads.length}` : null,
      text: this.lastText,
      gcbCodeBlocks: [],
      error: null,
      platformBlocked: false,
      composerReady: true,
    };
  }

  async send(
    text: string,
    expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
  ): Promise<SendReceipt> {
    if (
      expected.documentId !== this.documentId ||
      expected.conversationKey !== this.conversationKey
    ) {
      return {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: null,
        assistantBaselineKey: null,
        assistantBaselineCount: this.turnCount,
        error: {
          code: 'SESSION_MISMATCH',
          message: `Binding mismatch on tab ${this.boundTabId}`,
        },
      };
    }
    this.sentPayloads.push(text);
    return {
      ok: true,
      submittedAtMs: Date.now(),
      userMessageKey: `u-${this.boundTabId}-${this.sentPayloads.length}`,
      assistantBaselineKey: this.turnCount > 0 ? `m-${this.boundTabId}-${this.turnCount}` : null,
      assistantBaselineCount: this.turnCount,
    };
  }

  async stopGeneration(): Promise<void> {}

  observe(listener: (event: AdapterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  markTurnBaseline(): void {}

  async emitAssistantReply(text: string): Promise<void> {
    this.turnCount += 1;
    this.lastText = text;
    const snap = await this.snapshot();
    const ev: AdapterEvent = {
      type: 'turn_completed',
      snapshot: snap,
    };
    for (const cb of this.listeners) cb(ev);
  }
}

function createFakeHost() {
  const boundSessions = new Map<string, { workspaceId: string; mode: string }>();
  const closedSessions: string[] = [];
  const disconnectListeners = new Set<(reason: string) => void>();
  const opStatuses = new Map<
    string,
    {
      found: boolean;
      state: 'SUCCEEDED' | 'FAILED' | 'UNKNOWN' | 'NOT_FOUND';
      cachedResult?: Record<string, unknown>;
      error?: { code: string; message: string; retryable: boolean; details?: Record<string, unknown> };
    }
  >();
  const projectNames: Record<string, string> = {
    'ws-alpha': 'AlphaApp',
    'ws-beta': 'BetaService',
  };

  const client: ToolClient = {
    hello: vi.fn(async () => ({
      hostName: 'com.geminicoding.bridge',
      hostVersion: '0.5.0',
      protocolVersion: 1,
      os: 'windows',
      arch: 'x86_64',
      maxFrameBytes: 262144,
      privilegeNotice: 'user',
      capabilities: ['rpc.asyncMultiplexed'],
    })),
    health: vi.fn(async () => ({ status: 'ok' })),
    pickWorkspace: vi.fn(async () => ({
      workspaceId: 'ws-alpha',
      name: 'AlphaApp',
      displayHint: '.../AlphaApp',
      allowSendToGemini: true,
      lastUsedAtMs: Date.now(),
    })),
    listWorkspaces: vi.fn(async () => [
      {
        workspaceId: 'ws-alpha',
        name: 'AlphaApp',
        displayHint: '.../AlphaApp',
        allowSendToGemini: true,
        lastUsedAtMs: Date.now(),
      },
      {
        workspaceId: 'ws-beta',
        name: 'BetaService',
        displayHint: '.../BetaService',
        allowSendToGemini: true,
        lastUsedAtMs: Date.now() - 1000,
      },
    ]),
    revokeWorkspace: vi.fn(async () => undefined),
    bindSession: vi.fn(async (params) => {
      boundSessions.set(params.sessionId, {
        workspaceId: params.workspaceId,
        mode: params.mode,
      });
      return { projectName: projectNames[params.workspaceId] ?? params.workspaceId };
    }),
    closeSession: vi.fn(async (sessionId) => {
      boundSessions.delete(sessionId);
      closedSessions.push(sessionId);
    }),
    previewTool: vi.fn(async (params) => ({
      operationId: params.operationId,
      tool: params.name,
      requiresApproval: false,
      summary: `run ${params.name}`,
      expectedHashes: [],
      risks: [],
    })),
    approveTool: vi.fn(async () => ({
      approvalId: `apr-${Math.random().toString(36).slice(2, 8)}`,
      expiresAtMs: Date.now() + 60_000,
    })),
    callTool: vi.fn(async (params) => ({
      ok: true,
      sessionId: params.sessionId,
      workspaceId: params.workspaceId,
      tool: params.name,
      files: [{ path: `${params.workspaceId}/README.md`, content: 'hello' }],
    })),
    pollJob: vi.fn(async () => ({ status: 'completed', exitCode: 0, stdout: '', stderr: '' })),
    stopJob: vi.fn(async () => ({ stopped: true })),
    operationStatus: vi.fn(async (operationId) => {
      const custom = opStatuses.get(operationId);
      if (custom) return { operationId, ...custom };
      return { operationId, found: false, state: 'NOT_FOUND' as const };
    }),
    exportLogs: vi.fn(async () => ({ dataDirHint: 'test', operations: [] })),
    clearLogs: vi.fn(async () => ({ clearedOperations: 0 })),
    onDisconnect: (cb) => {
      disconnectListeners.add(cb);
      return () => disconnectListeners.delete(cb);
    },
  };

  return { client, boundSessions, closedSessions, disconnectListeners, opStatuses };
}

async function waitUntil(pred: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
}

function makeMockController(overrides: Partial<WorkbenchController> = {}): WorkbenchController {
  return {
    openSetupPage: vi.fn(async () => undefined),
    openActivityPage: vi.fn(async () => undefined),
    focusGeminiTab: vi.fn(async () => undefined),
    pickWorkspace: vi.fn(async () => undefined),
    selectWorkspace: vi.fn(async () => undefined),
    updatePreferences: vi.fn(async () => undefined),
    startTask: vi.fn(async () => undefined),
    continueTask: vi.fn(async () => undefined),
    resetSession: vi.fn(async () => ({ openedNewTab: false })),
    switchConversation: vi.fn(async () => ({ openedNewTab: false, switchedTab: true })),
    enqueueSteering: vi.fn(async () => undefined),
    confirmSend: vi.fn(async () => undefined),
    decideApproval: vi.fn(async () => undefined),
    pause: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    requestCompaction: vi.fn(async () => 'handoff'),
    restoreLatestCheckpoint: vi.fn(async () => []),
    ...overrides,
  };
}

function makeSampleCheckpoint(
  overrides: Partial<TaskCheckpoint> & { sessionId: string; tabId?: number; convKey?: string },
): TaskCheckpoint {
  const { tabId = 101, convKey = `conv:${overrides.sessionId}`, ...rest } = overrides;
  return {
    projectName: 'AlphaApp',
    os: 'windows',
    platform: 'gemini',
    binding: {
      tabId,
      documentId: `doc-${tabId}`,
      conversationKey: convKey,
      route: `/app/${convKey.replace('conv:', '')}`,
      workspaceId: 'ws-alpha',
    },
    mode: 'edit',
    autoSend: true,
    state: 'WAIT_AI',
    round: 1,
    maxRounds: 20,
    requestId: 'r1',
    pendingOutboundText: null,
    pendingNextRequestId: null,
    pendingNextRound: null,
    pendingApproval: null,
    activeJobId: null,
    operations: [],
    recentSummary: '正在执行',
    modifiedFiles: [],
    testStatus: 'not_run',
    pauseReason: null,
    aiQuestion: null,
    finalSummary: null,
    logs: [],
    messages: [],
    updatedAtMs: Date.now(),
    ...rest,
  };
}

describe('Multi-Task Concurrency over Single Shared Database', () => {
  let store: IndexedDbCheckpointStore;

  beforeEach(async () => {
    store = new IndexedDbCheckpointStore();
    await store.clearAll();
  });

  it('runs 3 independent multi-round tasks concurrently across Gemini & AI Studio tabs sharing ONE IndexedDB', async () => {
    const host = createFakeHost();
    const initialConvKeys = new Map<number, string>([
      [10, 'conv:task-alpha'],
      [20, 'conv:task-beta'],
      [30, 'aistudio:prompt:task-gamma'],
    ]);

    const manager = new MultiTaskSessionManager<FakeTabAdapter>({
      host: host.client,
      store,
      runtimeConfig: { aiPollIntervalMs: 5000, aiTimeoutMs: 60_000 },
      createAdapter: (tabId, platform) =>
        new FakeTabAdapter(tabId, platform, initialConvKeys.get(tabId) ?? 'conv:new'),
    });
    manager.setGlobalUiConnected(true);

    const slotA = manager.getOrCreateSlot(10, 'gemini');
    const slotB = manager.getOrCreateSlot(20, 'gemini');
    const slotC = manager.getOrCreateSlot(30, 'aistudio');

    // Launch all 3 tasks simultaneously against different conversations & workspaces
    await Promise.all([
      slotA.runtime.startTask({
        tabId: 10,
        workspaceId: 'ws-alpha',
        userTask: '分析 Alpha 入口',
        mode: 'ask',
        autoSend: true,
        platform: 'gemini',
      }),
      slotB.runtime.startTask({
        tabId: 20,
        workspaceId: 'ws-beta',
        userTask: '检查 Beta 路由',
        mode: 'edit',
        autoSend: true,
        platform: 'gemini',
      }),
      slotC.runtime.startTask({
        tabId: 30,
        workspaceId: 'ws-alpha',
        userTask: '排查 AI Studio 日志',
        mode: 'agent',
        autoSend: true,
        platform: 'aistudio',
      }),
    ]);

    expect(manager.getActiveRunningCount()).toBe(3);
    expect(manager.listLiveTaskSummaries()).toHaveLength(3);

    const cpA = slotA.runtime.getCheckpoint()!;
    const cpB = slotB.runtime.getCheckpoint()!;
    const cpC = slotC.runtime.getCheckpoint()!;
    expect(new Set([cpA.sessionId, cpB.sessionId, cpC.sessionId]).size).toBe(3);

    // Interleave round-1 tool calls across all 3 tabs concurrently
    await Promise.all([
      slotA.adapter.emitAssistantReply(
        `先读 Alpha。\n\`\`\`gcb\n{"v":1,"type":"calls","session":"${cpA.sessionId}","request":"r1","round":1,"calls":[{"id":"c1","name":"project_info","args":{}}]}\n\`\`\``,
      ),
      slotB.adapter.emitAssistantReply(
        `先读 Beta。\n\`\`\`gcb\n{"v":1,"type":"calls","session":"${cpB.sessionId}","request":"r1","round":1,"calls":[{"id":"c1","name":"list_files","args":{"path":"."}}]}\n\`\`\``,
      ),
      slotC.adapter.emitAssistantReply(
        `直接完成 C。\n\`\`\`gcb\n{"v":1,"type":"done","session":"${cpC.sessionId}","request":"r1","round":1,"summary":"Gamma 完成"}\n\`\`\``,
      ),
    ]);

    await waitUntil(
      () =>
        slotC.runtime.getCheckpoint()?.state === 'COMPLETED' &&
        slotA.runtime.getCheckpoint()?.round === 2 &&
        slotA.runtime.getCheckpoint()?.state === 'WAIT_AI' &&
        slotB.runtime.getCheckpoint()?.round === 2 &&
        slotB.runtime.getCheckpoint()?.state === 'WAIT_AI',
    );

    // C finishing must NOT affect A and B still running in round 2!
    expect(manager.getActiveRunningCount()).toBe(2);
    expect(host.closedSessions).toContain(cpC.sessionId);
    expect(host.closedSessions).not.toContain(cpA.sessionId);
    expect(host.closedSessions).not.toContain(cpB.sessionId);

    // Dispatching an event from tab 10 only hits slotA, never slotB
    const bReq = slotB.runtime.getCheckpoint()!.requestId;
    const aReq = slotA.runtime.getCheckpoint()!.requestId;
    await slotA.adapter.emitAssistantReply(
      `\`\`\`gcb\n{"v":1,"type":"done","session":"${cpA.sessionId}","request":"${aReq}","round":2,"summary":"Alpha 完成"}\n\`\`\``,
    );
    await waitUntil(() => slotA.runtime.getCheckpoint()?.state === 'COMPLETED');
    expect(slotB.runtime.getCheckpoint()?.state).toBe('WAIT_AI');

    await slotB.adapter.emitAssistantReply(
      `\`\`\`gcb\n{"v":1,"type":"done","session":"${cpB.sessionId}","request":"${bReq}","round":2,"summary":"Beta 完成"}\n\`\`\``,
    );
    await waitUntil(() => slotB.runtime.getCheckpoint()?.state === 'COMPLETED');
    expect(manager.getActiveRunningCount()).toBe(0);

    // All 3 checkpoints coexist cleanly inside the SINGLE shared IndexedDB database!
    const allPersisted = await store.listCheckpoints();
    expect(allPersisted).toHaveLength(3);
    const byId = new Map(allPersisted.map((c) => [c.sessionId, c]));
    expect(byId.get(cpA.sessionId)?.finalSummary).toBe('Alpha 完成');
    expect(byId.get(cpB.sessionId)?.finalSummary).toBe('Beta 完成');
    expect(byId.get(cpC.sessionId)?.finalSummary).toBe('Gamma 完成');

    manager.disposeAll();
    expect(host.disconnectListeners.size).toBe(0);
  });

  it('allows multiple concurrent conv:new tabs while blocking duplicate active runs on the same conversationKey', async () => {
    const host = createFakeHost();
    const convKeys = new Map<number, string>([
      [1, 'conv:new'],
      [2, 'conv:new'],
      [3, 'conv:shared-thread'],
      [4, 'conv:shared-thread'],
    ]);
    const manager = new MultiTaskSessionManager<FakeTabAdapter>({
      host: host.client,
      store,
      runtimeConfig: { aiPollIntervalMs: 5000, aiTimeoutMs: 60_000 },
      createAdapter: (tabId, platform) =>
        new FakeTabAdapter(tabId, platform, convKeys.get(tabId) ?? 'conv:new'),
    });
    manager.setGlobalUiConnected(true);

    const s1 = manager.getOrCreateSlot(1, 'gemini');
    const s2 = manager.getOrCreateSlot(2, 'gemini');
    await s1.runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-alpha',
      userTask: '新对话 1',
      mode: 'ask',
      autoSend: true,
      platform: 'gemini',
    });
    expect(() => manager.assertNoConflictingActiveRun('gemini', 'conv:new', 2)).not.toThrow();
    await s2.runtime.startTask({
      tabId: 2,
      workspaceId: 'ws-alpha',
      userTask: '新对话 2',
      mode: 'ask',
      autoSend: true,
      platform: 'gemini',
    });
    expect(manager.getActiveRunningCount()).toBe(2);

    const s3 = manager.getOrCreateSlot(3, 'gemini');
    await s3.runtime.startTask({
      tabId: 3,
      workspaceId: 'ws-alpha',
      userTask: '共享会话任务',
      mode: 'ask',
      autoSend: true,
      platform: 'gemini',
    });
    expect(() =>
      manager.assertNoConflictingActiveRun('gemini', 'conv:shared-thread', 4),
    ).toThrow(/正在另一标签页运行中/);
    // Same tab does not conflict with itself; different platform does not conflict either
    expect(() =>
      manager.assertNoConflictingActiveRun('gemini', 'conv:shared-thread', 3),
    ).not.toThrow();
    expect(() =>
      manager.assertNoConflictingActiveRun('aistudio', 'conv:shared-thread', 4),
    ).not.toThrow();

    manager.disposeAll();
  });

  it('isolates ScopedWorkerTabPool disposal & platform across concurrent Gemini and AI Studio slots', async () => {
    const host = createFakeHost();
    let nextWorkerId = 900;
    const createdWorkers: Array<{ tabId: number; context?: WorkerAcquireContext; destroyed: boolean }> =
      [];

    const sharedPool = new ManagedWorkerTabPool(async (_slotId, _subId, context) => {
      const tabId = ++nextWorkerId;
      const entry = { tabId, context, destroyed: false };
      createdWorkers.push(entry);
      const adapter = new FakeTabAdapter(tabId, context?.platform ?? 'gemini', `conv:w-${tabId}`);
      return {
        tabId,
        adapter,
        destroy: async () => {
          entry.destroyed = true;
        },
      };
    }, 4);

    const manager = new MultiTaskSessionManager<FakeTabAdapter>({
      host: host.client,
      store,
      sharedWorkerPool: sharedPool,
      runtimeConfig: { aiPollIntervalMs: 5000, aiTimeoutMs: 60_000 },
      createAdapter: (tabId, platform) => new FakeTabAdapter(tabId, platform, `conv:root-${tabId}`),
      createOrchestrator: ({ runtime, scopedPool, host: h, mcpCatalog }) =>
        new SubagentOrchestrator(h, scopedPool, {
          onStateChanged: () => runtime.syncSubagentSnapshot(),
          pushRootMailbox: (n) => runtime.pushMailboxNotification(n),
          mcpCatalog,
        }),
    });

    const gemSlot = manager.getOrCreateSlot(11, 'gemini');
    const aiSlot = manager.getOrCreateSlot(22, 'aistudio');

    const leaseGem = await gemSlot.scopedPool!.acquire('explore-gem');
    const leaseAi = await aiSlot.scopedPool!.acquire('explore-ai');

    expect(createdWorkers[0]?.context).toEqual({ platform: 'gemini', ownerTabId: 11 });
    expect(createdWorkers[1]?.context).toEqual({ platform: 'aistudio', ownerTabId: 22 });
    expect(sharedPool.getStatus().activeWorkers).toBe(2);

    // Stopping Gemini slot's orchestrator destroys ONLY Gemini's worker tab, leaving AI Studio's alive!
    await gemSlot.orchestrator!.stopAll();
    expect(createdWorkers.find((w) => w.tabId === leaseGem.tabId)?.destroyed).toBe(true);
    expect(createdWorkers.find((w) => w.tabId === leaseAi.tabId)?.destroyed).toBe(false);
    expect(sharedPool.getStatus().activeWorkers).toBe(1);

    await leaseAi.release(false);
    expect(sharedPool.getStatus().activeWorkers).toBe(0);
    manager.disposeAll();
  });

  it('recovers legacy MCP errors and structured failures in every interrupted session without a second call', async () => {
    const host = createFakeHost();
    const details = { text: 'read failed', isError: true };
    host.opStatuses.set('read', { found: true, state: 'SUCCEEDED', cachedResult: details });
    host.opStatuses.set('write', {
      found: true, state: 'FAILED',
      error: { code: 'MCP_TOOL_ERROR', message: 'write failed', retryable: false, details: { text: 'write failed' } },
    });
    for (const id of ['read', 'write']) {
      await store.saveCheckpoint(makeSampleCheckpoint({
        sessionId: id, convKey: 'conv:' + id, state: 'EXECUTE', updatedAtMs: 1000,
        operations: [{
          operationId: id, callId: id, toolName: 'local_mcp__sample__' + id, status: 'IN_FLIGHT', summary: id,
        }],
      }));
    }
    const manager = new MultiTaskSessionManager<FakeTabAdapter>({
      host: host.client, store,
      createAdapter: (tabId, platform) => new FakeTabAdapter(tabId, platform, 'conv:new'),
    });
    try {
      await manager.recoverAllInterruptedCheckpoints();
      await manager.recoverAllInterruptedCheckpoints();
      for (const id of ['read', 'write']) {
        const cp = await store.loadCheckpoint(id);
        expect(cp?.operations[0]).toMatchObject({
          status: 'FAILED',
          result: { id, ok: false, error: { code: 'MCP_TOOL_ERROR', details: { text: id + ' failed' } } },
        });
        expect(cp?.logs.some(log => log.summary.includes('已在 Host 成功完成'))).toBe(false);
      }
      expect(host.client.operationStatus).toHaveBeenCalledTimes(2);
      expect(host.client.callTool).not.toHaveBeenCalled();
    } finally {
      manager.disposeAll();
    }
  });

  it('recovers ALL interrupted active checkpoints in the shared DB on restart without zombie running dots', async () => {
    const host = createFakeHost();
    host.opStatuses.set('op-done', {
      found: true,
      state: 'SUCCEEDED',
      cachedResult: { ok: true },
    });
    host.opStatuses.set('op-lost', {
      found: false,
      state: 'NOT_FOUND',
    });

    const cp1 = makeSampleCheckpoint({
      sessionId: 's-wait',
      convKey: 'conv:aaa',
      state: 'WAIT_AI',
      sendingOutbound: true,
      updatedAtMs: 1000,
    });
    const cp2 = makeSampleCheckpoint({
      sessionId: 's-exec',
      convKey: 'conv:bbb',
      state: 'EXECUTE',
      operations: [
        {
          operationId: 'op-done',
          callId: 'c1',
          toolName: 'edit_files',
          status: 'IN_FLIGHT',
          summary: 'edit a.ts',
        },
        {
          operationId: 'op-lost',
          callId: 'c2',
          toolName: 'run_command',
          status: 'IN_FLIGHT',
          summary: 'npm test',
        },
      ],
      updatedAtMs: 2000,
    });
    const cp3 = makeSampleCheckpoint({
      sessionId: 's-latest-done',
      convKey: 'conv:ccc',
      state: 'COMPLETED',
      finalSummary: 'all good',
      updatedAtMs: 3000,
    });

    await store.saveCheckpoint(cp1, { preserveUpdatedAt: true });
    await store.saveCheckpoint(cp2, { preserveUpdatedAt: true });
    await store.saveCheckpoint(cp3, { preserveUpdatedAt: true });

    const manager = new MultiTaskSessionManager<FakeTabAdapter>({
      host: host.client,
      store,
      createAdapter: (tabId, platform) => new FakeTabAdapter(tabId, platform, 'conv:new'),
    });

    const recovered = await manager.recoverAllInterruptedCheckpoints();
    expect(recovered.map((c) => c.sessionId).sort()).toEqual(['s-exec', 's-wait']);

    const r1 = await store.loadCheckpoint('s-wait');
    const r2 = await store.loadCheckpoint('s-exec');
    const latest = await store.loadLatestCheckpoint();

    expect(r1?.state).toBe('PAUSED');
    expect(r1?.sendingOutbound).toBe(false);
    expect(r1?.updatedAtMs).toBe(1000);

    expect(r2?.state).toBe('PAUSED');
    expect(r2?.pauseReason).toContain('UNKNOWN_OUTCOME');
    expect(r2?.operations.find((o) => o.operationId === 'op-done')?.status).toBe('SUCCEEDED');
    expect(r2?.operations.find((o) => o.operationId === 'op-lost')?.status).toBe('UNKNOWN');
    expect(r2?.updatedAtMs).toBe(2000);

    // __latest_session_id__ preserved (still points to s-latest-done)
    expect(latest?.sessionId).toBe('s-latest-done');
    manager.disposeAll();
  });

  it('pauses and releases leases only for a closed tab while sibling tab keeps running and isolates workspace/preferences', async () => {
    const host = createFakeHost();
    const manager = new MultiTaskSessionManager<FakeTabAdapter>({
      host: host.client,
      store,
      runtimeConfig: { aiPollIntervalMs: 5000, aiTimeoutMs: 60_000 },
      createAdapter: (tabId, platform) => new FakeTabAdapter(tabId, platform, `conv:tab-${tabId}`),
    });
    manager.setGlobalUiConnected(true);

    const slot1 = manager.getOrCreateSlot(101, 'gemini');
    const slot2 = manager.getOrCreateSlot(202, 'gemini');
    manager.setSlotWorkspace(101, 'ws-alpha');
    manager.setSlotWorkspace(202, 'ws-beta');

    await slot1.runtime.startTask({
      tabId: 101,
      workspaceId: 'ws-alpha',
      userTask: '任务 1',
      mode: 'ask',
      autoSend: true,
      platform: 'gemini',
    });
    await slot2.runtime.startTask({
      tabId: 202,
      workspaceId: 'ws-beta',
      userTask: '任务 2',
      mode: 'edit',
      autoSend: true,
      platform: 'gemini',
    });

    const sid1 = slot1.runtime.getCheckpoint()!.sessionId;
    const sid2 = slot2.runtime.getCheckpoint()!.sessionId;

    // Changing mode & autoSend on tab 202 must NOT alter tab 101
    await manager.updatePreferencesForSlot(202, { mode: 'agent', autoSend: false });
    expect(slot1.runtime.getCheckpoint()?.mode).toBe('ask');
    expect(slot1.runtime.getCheckpoint()?.autoSend).toBe(true);
    expect(slot2.runtime.getCheckpoint()?.mode).toBe('agent');
    expect(slot2.runtime.getCheckpoint()?.autoSend).toBe(false);
    expect(manager.getEffectiveWorkspaceId(101, 'ws-beta')).toBe('ws-alpha');
    expect(manager.getEffectiveWorkspaceId(202, 'ws-alpha')).toBe('ws-beta');

    // Rename propagates to live slot + shared DB; delete blocks active conversation on any tab
    await manager.renameConversation('gemini', 'conv:tab-101', 'Alpha 调查');
    expect(slot1.runtime.getCheckpoint()?.title).toBe('Alpha 调查');
    await expect(manager.deleteConversation('gemini', 'conv:tab-101')).rejects.toThrow(
      /正在运行/,
    );

    // Close tab 101 -> only sid1 paused & closed, sid2 still running, listener unsubscribed
    expect(host.disconnectListeners.size).toBe(2);
    await manager.handleTabClosed(101);
    expect(host.disconnectListeners.size).toBe(1);
    expect(host.closedSessions).toContain(sid1);
    expect(host.closedSessions).not.toContain(sid2);
    expect(manager.hasSlot(101)).toBe(false);
    expect(slot2.runtime.getCheckpoint()?.state).toBe('WAIT_AI');

    const saved1 = await store.loadCheckpoint(sid1);
    expect(saved1?.state).toBe('PAUSED');
    expect(saved1?.pauseReason).toContain('标签页已关闭');

    manager.disposeAll();
    expect(host.disconnectListeners.size).toBe(0);
  });

  it('overlays live sibling runs (including conv:new and approvals) in sidebar tree & computes aggregate badge', () => {
    const activeTasks: LiveTaskSummary[] = [
      {
        tabId: 10,
        sessionId: 's-1',
        platform: 'gemini',
        conversationKey: 'conv:111',
        workspaceId: 'ws-alpha',
        projectName: 'AlphaApp',
        title: '当前运行任务',
        state: 'WAIT_AI',
        round: 2,
        updatedAtMs: 5000,
      },
      {
        tabId: 20,
        sessionId: 's-2',
        platform: 'gemini',
        conversationKey: 'conv:222',
        workspaceId: 'ws-beta',
        projectName: 'BetaService',
        title: '待审批任务',
        state: 'APPROVAL',
        round: 3,
        hasPendingApproval: true,
        updatedAtMs: 6000,
      },
      {
        tabId: 30,
        sessionId: 's-3',
        platform: 'aistudio',
        conversationKey: 'conv:new',
        workspaceId: 'ws-alpha',
        projectName: 'AlphaApp',
        title: '刚发起的新会话',
        state: 'WAIT_AI',
        round: 1,
        updatedAtMs: 7000,
      },
    ];

    const cp1 = makeSampleCheckpoint({
      sessionId: 's-1',
      tabId: 10,
      convKey: 'conv:111',
      title: '当前运行任务',
      state: 'WAIT_AI',
      round: 2,
      updatedAtMs: 5000,
    });

    const tree = buildSidebarTreeModel({
      workspaces: [
        {
          workspaceId: 'ws-alpha',
          name: 'AlphaApp',
          displayHint: '.../AlphaApp',
          allowSendToGemini: true,
          lastUsedAtMs: 7000,
        },
        {
          workspaceId: 'ws-beta',
          name: 'BetaService',
          displayHint: '.../BetaService',
          allowSendToGemini: true,
          lastUsedAtMs: 6000,
        },
      ],
      selectedWorkspaceId: 'ws-alpha',
      checkpoint: cp1,
      recentSessions: [],
      activeTasks,
      activeTabId: 10,
      nativeConversations: [],
      pinnedProjects: new Set(),
      collapsedProjects: new Set(),
      expandedMoreProjects: new Set(),
      pinnedOverrides: {},
      unreadOverrides: {},
      archivedSessions: new Set(),
      customTitles: {},
      showArchivedSessions: false,
      sortMode: 'recent',
    });

    const allItems = tree.projects.flatMap((p) => p.items);
    const siblingNew = allItems.find((i) => i.tabId === 30);
    const siblingApproval = allItems.find((i) => i.tabId === 20);
    expect(siblingNew?.isRunning).toBe(true);
    expect(siblingNew?.title).toBe('刚发起的新会话');
    expect(siblingApproval?.hasPendingApproval).toBe(true);
    expect(siblingApproval?.tabId).toBe(20);

    // Aggregate badge priority checks
    expect(
      deriveAggregateBadge([
        makeSampleCheckpoint({ sessionId: 'a', state: 'WAIT_AI' }),
        makeSampleCheckpoint({ sessionId: 'b', state: 'EXECUTE' }),
      ]),
    ).toEqual({ text: '2··', color: '#2563eb', textColor: '#ffffff' });

    expect(
      deriveAggregateBadge([
        makeSampleCheckpoint({ sessionId: 'a', state: 'WAIT_AI' }),
        makeSampleCheckpoint({ sessionId: 'b', state: 'APPROVAL' }),
      ]),
    ).toEqual({ text: '审批', color: '#d97706', textColor: '#ffffff' });

    expect(
      deriveAggregateBadge([
        makeSampleCheckpoint({ sessionId: 'a', state: 'APPROVAL' }),
        makeSampleCheckpoint({ sessionId: 'b', state: 'APPROVAL' }),
      ]),
    ).toEqual({ text: '审2', color: '#d97706', textColor: '#ffffff' });
  });

  it('allows switching conversations & spawning parallel new sessions in Workbench UI while a task is actively running', async () => {
    const switchSpy = vi.fn(async () => ({ openedNewTab: true, switchedTab: true }));
    const resetSpy = vi.fn(async () => ({ openedNewTab: true }));
    const selectWsSpy = vi.fn(async () => undefined);

    const root = document.createElement('div');
    document.body.appendChild(root);

    const app = mountWorkbenchApp(
      root,
      makeMockController({
        switchConversation: switchSpy,
        resetSession: resetSpy,
        selectWorkspace: selectWsSpy,
      }),
    );

    const activeTasks: LiveTaskSummary[] = [
      {
        tabId: 10,
        sessionId: 's-run-1',
        platform: 'gemini',
        conversationKey: 'conv:run-1',
        workspaceId: 'ws-alpha',
        projectName: 'AlphaApp',
        title: '运行中的任务 A',
        state: 'WAIT_AI',
        round: 2,
        updatedAtMs: 5000,
      },
      {
        tabId: 20,
        sessionId: 's-run-2',
        platform: 'gemini',
        conversationKey: 'conv:run-2',
        workspaceId: 'ws-beta',
        projectName: 'BetaService',
        title: '待审批任务 B',
        state: 'APPROVAL',
        round: 4,
        hasPendingApproval: true,
        updatedAtMs: 6000,
      },
    ];

    const state: BridgeDashboardState = {
      hostConnected: true,
      hostError: null,
      hostInfo: null,
      workspaces: [
        {
          workspaceId: 'ws-alpha',
          name: 'AlphaApp',
          displayHint: '.../AlphaApp',
          allowSendToGemini: true,
          lastUsedAtMs: 5000,
        },
        {
          workspaceId: 'ws-beta',
          name: 'BetaService',
          displayHint: '.../BetaService',
          allowSendToGemini: true,
          lastUsedAtMs: 6000,
        },
      ],
      preferences: { ...DEFAULT_PREFERENCES, selectedWorkspaceId: 'ws-alpha' },
      activeTabGemini: {
        tabId: 10,
        platform: 'gemini',
        conversationKey: 'conv:run-1',
        documentId: 'doc-10',
        generating: true,
        hasDraft: false,
      },
      checkpoint: makeSampleCheckpoint({
        sessionId: 's-run-1',
        tabId: 10,
        convKey: 'conv:run-1',
        title: '运行中的任务 A',
        state: 'WAIT_AI',
        round: 2,
      }),
      activeTasks,
      recentSessions: [
        {
          sessionId: 's-run-2',
          platform: 'gemini',
          conversationKey: 'conv:run-2',
          workspaceId: 'ws-beta',
          projectName: 'BetaService',
          title: '待审批任务 B',
          round: 4,
          state: 'APPROVAL',
          summary: '等待审批',
          updatedAtMs: 6000,
          tabId: 20,
          hasPendingApproval: true,
        },
      ],
    };

    app.updateState(state);

    // 1. Clicking another sidebar session while WAIT_AI is NO LONGER blocked!
    const otherRow = root.querySelector<HTMLButtonElement>(
      '[data-testid="wb-recent-session-item"]',
    );
    expect(otherRow).not.toBeNull();
    otherRow!.click();
    await Promise.resolve();
    expect(switchSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        platform: 'gemini',
        conversationKey: 'conv:run-2',
        sessionTabId: 20,
      }),
    );

    // 2. Topbar parallel-tasks pill announces sibling pending approval and jumps on click
    const parallelPill = root.querySelector<HTMLButtonElement>(
      '[data-testid="wb-topbar-parallel-pill"]',
    );
    expect(parallelPill).not.toBeNull();
    expect(parallelPill!.textContent).toContain('另 1 任务待审批');
    parallelPill!.click();
    await Promise.resolve();
    expect(switchSpy).toHaveBeenCalledTimes(2);

    // 3. Clicking '+' on BetaService while AlphaApp is running spawns parallel tab WITHOUT switching AlphaApp's workspace!
    const betaNewBtn = root.querySelector<HTMLButtonElement>(
      '[data-testid="wb-sidebar-project-new"]',
    );
    expect(betaNewBtn).not.toBeNull();
    betaNewBtn!.click();
    await Promise.resolve();
    expect(selectWsSpy).not.toHaveBeenCalled();
    expect(resetSpy).toHaveBeenCalledWith({
      workspaceId: 'ws-beta',
      openInNewTab: true,
    });

    // 4. Side Panel renders clickable parallel-task bar when >= 2 tasks are live
    const spRoot = document.createElement('div');
    document.body.appendChild(spRoot);
    const spSwitchSpy = vi.fn(async () => undefined);
    const spApp = mountSidePanelApp(spRoot, {
      switchTask: spSwitchSpy,
      checkConnection: vi.fn(async () => undefined),
      pickWorkspace: vi.fn(async () => undefined),
      selectWorkspace: vi.fn(async () => undefined),
      revokeWorkspace: vi.fn(async () => undefined),
      updatePreferences: vi.fn(async () => undefined),
      startTask: vi.fn(async () => undefined),
      confirmSend: vi.fn(async () => undefined),
      sendProtocolReminder: vi.fn(async () => undefined),
      decideApproval: vi.fn(async () => undefined),
      pause: vi.fn(async () => undefined),
      resume: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      exportLogs: vi.fn(async () => '{}'),
      clearLogs: vi.fn(async () => undefined),
    });
    spApp.updateState(state);
    const spBtns = spRoot.querySelectorAll<HTMLButtonElement>(
      '[data-testid="sp-parallel-task-btn"]',
    );
    expect(spBtns.length).toBe(2);
    spBtns[1]!.click();
    await Promise.resolve();
    expect(spSwitchSpy).toHaveBeenCalledWith(expect.objectContaining({ tabId: 20 }));

    root.remove();
    spRoot.remove();
  });

  it('skips navigating the running tab when resetWorkbenchSession returns openedNewTab: true', async () => {
    const navigateTab = vi.fn(async () => undefined);
    const resetWorkbenchSession = vi.fn(async () => ({ openedNewTab: true }));

    const sync = createBidirectionalNewChatSync({
      resetWorkbenchSession,
      navigateTab,
    });
    sync.observeState({
      hostConnected: true,
      hostError: null,
      hostInfo: null,
      workspaces: [],
      preferences: { ...DEFAULT_PREFERENCES },
      activeTabGemini: {
        tabId: 10,
        platform: 'gemini',
        conversationKey: 'conv:busy',
        documentId: 'doc-10',
        generating: true,
        hasDraft: false,
      },
      checkpoint: makeSampleCheckpoint({
        sessionId: 's-busy',
        tabId: 10,
        convKey: 'conv:busy',
        state: 'WAIT_AI',
      }),
    });

    const result = await sync.resetBothSides({ openInNewTab: true, workspaceId: 'ws-beta' });
    expect(result).toEqual({ openedNewTab: true });
    expect(resetWorkbenchSession).toHaveBeenCalledWith({
      openInNewTab: true,
      workspaceId: 'ws-beta',
    });
    expect(navigateTab).not.toHaveBeenCalled();

    // Native Gemini "New chat" confirmed leave still resets in-place with forceInPlace: true
    sync.handleContentMessage(
      { channel: 'gcb:nav-guard-confirmed', targetUrl: null, isNewChat: true },
      10,
    );
    await Promise.resolve();
    expect(resetWorkbenchSession).toHaveBeenLastCalledWith({ forceInPlace: true });
  });

  it('resolveStartTaskPlan locks existing paused/failed/conv:new threads to their bound workspace', () => {
    const pausedCp = makeSampleCheckpoint({
      sessionId: 's-gcb',
      tabId: 10,
      convKey: 'conv:3dae8070',
      state: 'PAUSED',
      projectName: 'gemini-coding-bridge',
      binding: {
        tabId: 10,
        documentId: 'doc-10',
        conversationKey: 'conv:3dae8070',
        route: '/app/3dae8070',
        workspaceId: 'ws-gcb',
      },
      pendingApproval: null,
      pendingOutboundText: null,
    });

    // Stopped task with fallback changed to open-foundry -> stays locked to ws-gcb & auto-continues
    expect(
      resolveStartTaskPlan({
        checkpoint: pausedCp,
        platform: 'gemini',
        conversationKey: 'conv:3dae8070',
        tabId: 10,
        documentId: 'doc-10',
        isSuppressedConversation: false,
        fallbackWorkspaceId: 'ws-open-foundry',
      }),
    ).toMatchObject({
      workspaceId: 'ws-gcb',
      shouldAutoContinue: true,
    });

    // Failed task on the same conversation -> cannot auto-continue, still locked to ws-gcb
    expect(
      resolveStartTaskPlan({
        checkpoint: { ...pausedCp, state: 'FAILED' },
        platform: 'gemini',
        conversationKey: 'conv:3dae8070',
        tabId: 10,
        documentId: 'doc-10',
        isSuppressedConversation: false,
        fallbackWorkspaceId: 'ws-open-foundry',
      }),
    ).toMatchObject({
      workspaceId: 'ws-gcb',
      shouldAutoContinue: false,
    });

    // Unsaved conv:new paused on the same tabId + documentId -> stays locked to ws-gcb
    const pausedNewCp = makeSampleCheckpoint({
      sessionId: 's-new-gcb',
      tabId: 10,
      convKey: 'conv:new',
      state: 'PAUSED',
      binding: {
        tabId: 10,
        documentId: 'doc-10',
        conversationKey: 'conv:new',
        route: '/app',
        workspaceId: 'ws-gcb',
      },
    });
    expect(
      resolveStartTaskPlan({
        checkpoint: pausedNewCp,
        platform: 'gemini',
        conversationKey: 'conv:new',
        tabId: 10,
        documentId: 'doc-10',
        isSuppressedConversation: false,
        fallbackWorkspaceId: 'ws-open-foundry',
      }),
    ).toMatchObject({
      workspaceId: 'ws-gcb',
      shouldAutoContinue: true,
    });

    // After resetSession (suppressed conversation) or on a different convKey -> uses selected fallback
    expect(
      resolveStartTaskPlan({
        checkpoint: pausedCp,
        platform: 'gemini',
        conversationKey: 'conv:3dae8070',
        tabId: 10,
        documentId: 'doc-10',
        isSuppressedConversation: true,
        fallbackWorkspaceId: 'ws-open-foundry',
      }),
    ).toEqual({
      workspaceId: 'ws-open-foundry',
      matchedCheckpoint: null,
      shouldAutoContinue: false,
    });
    expect(
      resolveStartTaskPlan({
        checkpoint: pausedCp,
        platform: 'gemini',
        conversationKey: 'conv:new',
        tabId: 10,
        documentId: 'doc-11',
        isSuppressedConversation: false,
        fallbackWorkspaceId: 'ws-open-foundry',
      }),
    ).toEqual({
      workspaceId: 'ws-open-foundry',
      matchedCheckpoint: null,
      shouldAutoContinue: false,
    });
  });

  it('MultiTaskSessionManager.deleteProject guards running tasks, suppresses auto-sync resurrection, and isolates sibling projects', async () => {
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();
    const fakeHost = createFakeHost();
    const manager = new MultiTaskSessionManager({
      host: fakeHost.client,
      store,
      createAdapter: (tabId, platform) => new FakeTabAdapter(tabId, platform, `conv:tab-${tabId}`),
    });

    const workspaces = [
      {
        workspaceId: 'ws-alpha',
        name: 'AlphaApp',
        displayHint: '.../AlphaApp',
        allowSendToGemini: true,
        lastUsedAtMs: 5000,
      },
      {
        workspaceId: 'ws-beta',
        name: 'BetaService',
        displayHint: '.../BetaService',
        allowSendToGemini: true,
        lastUsedAtMs: 4000,
      },
    ];

    const cpAlpha = makeSampleCheckpoint({
      sessionId: 's-alpha-1',
      tabId: 101,
      convKey: 'conv:tab-101',
      projectName: 'AlphaApp',
      state: 'WAIT_AI',
    });
    const cpAlphaLegacyOther = makeSampleCheckpoint({
      sessionId: 's-legacy-other',
      tabId: 103,
      convKey: 'conv:legacy',
      projectName: 'LegacyRepo',
      state: 'COMPLETED',
      binding: {
        tabId: 103,
        documentId: 'doc-103',
        conversationKey: 'conv:legacy',
        route: '/app/legacy',
        workspaceId: 'ws-alpha',
      },
    });
    const cpBeta = makeSampleCheckpoint({
      sessionId: 's-beta-1',
      tabId: 202,
      convKey: 'conv:tab-202',
      projectName: 'BetaService',
      state: 'PAUSED',
      binding: {
        tabId: 202,
        documentId: 'doc-202',
        conversationKey: 'conv:tab-202',
        route: '/app/tab-202',
        workspaceId: 'ws-beta',
      },
    });

    await store.saveCheckpoint(cpAlpha);
    await store.saveCheckpoint(cpAlphaLegacyOther);
    await store.saveCheckpoint(cpBeta);

    // Load live slots: tab 101 running AlphaApp, tab 202 paused BetaService
    const slotAlpha = manager.getOrCreateSlot(101, 'gemini');
    await slotAlpha.runtime.startTask({
      tabId: 101,
      workspaceId: 'ws-alpha',
      userTask: 'running alpha task',
      mode: 'edit',
      autoSend: true,
      platform: 'gemini',
    });
    const slotBeta = manager.getOrCreateSlot(202, 'gemini');
    await slotBeta.runtime.syncConversationHistory({
      platform: 'gemini',
      conversationKey: 'conv:tab-202',
      tabId: 202,
      documentId: 'doc-tab-202',
      workspaceId: 'ws-beta',
      projectName: 'BetaService',
    });

    expect(manager.hasBoundCheckpoint(101)).toBe(true);
    expect(manager.hasBoundCheckpoint(202)).toBe(true);

    // Running project cannot be deleted
    await expect(
      manager.deleteProject({
        projectKey: 'alphaapp',
        workspaceId: 'ws-alpha',
        workspaces,
        removeLocalSessions: true,
      }),
    ).rejects.toThrow('正在运行');

    // Revoke-only (removeLocalSessions: false) keeps persisted checkpoints intact
    const revokeOnlyRes = await manager.deleteProject({
      projectKey: 'betaservice',
      workspaceId: 'ws-beta',
      workspaces,
      removeLocalSessions: false,
    });
    expect(revokeOnlyRes).toEqual({ deletedSessionKeys: [], deletedCheckpointCount: 0 });
    expect(await store.loadCheckpoint('s-beta-1')).not.toBeNull();

    // Full delete removes BetaService checkpoints, resets tab 202 slot, and suppresses auto-sync resurrection
    const delBeta = await manager.deleteProject({
      projectKey: 'betaservice',
      workspaceId: 'ws-beta',
      workspaces,
      removeLocalSessions: true,
    });
    expect(delBeta.deletedSessionKeys).toEqual(['gemini::conv:tab-202']);
    expect(delBeta.deletedCheckpointCount).toBe(1);
    expect(slotBeta.runtime.getCheckpoint()).toBeNull();
    expect(slotBeta.suppressedAutoSyncKey).toBe('gemini::conv:tab-202');
    expect(await store.loadCheckpoint('s-beta-1')).toBeNull();

    // Deleting distinct-projectName LegacyRepo (with legacy ws-alpha id) never touches AlphaApp
    const delLegacy = await manager.deleteProject({
      projectKey: 'legacyrepo',
      workspaceId: null,
      workspaces,
      removeLocalSessions: true,
    });
    expect(delLegacy.deletedSessionKeys).toEqual(['gemini::conv:legacy']);
    expect(await store.loadCheckpoint('s-legacy-other')).toBeNull();
    expect(await store.loadCheckpoint('s-alpha-1')).not.toBeNull();

    await slotAlpha.runtime.stop();
    manager.disposeAll();
  });

  it('routes multi-folder project tool calls to companion host sessions and strips folder arg', async () => {
    // 1. Prompt omits [多文件夹项目] for single-folder projects and includes it for multi-folder projects
    const singlePrompt = buildInitialTaskPrompt({
      session: 's-1',
      request: 'r1',
      round: 1,
      projectName: 'AlphaApp',
      projectFolders: [{ name: 'AlphaApp', isPrimary: true }],
      os: 'windows',
      userTask: 'hi',
    });
    expect(singlePrompt).not.toContain('[多文件夹项目]');

    const multiPrompt = buildInitialTaskPrompt({
      session: 's-1',
      request: 'r1',
      round: 1,
      projectName: 'foundry',
      projectFolders: [
        { name: 'AlphaApp', isPrimary: true },
        { name: 'BetaService', isPrimary: false },
      ],
      os: 'windows',
      userTask: 'inspect both repos',
    });
    expect(multiPrompt).toContain('[多文件夹项目]');
    expect(multiPrompt).toContain('AlphaApp（主目录 / Primary）');
    expect(multiPrompt).toContain('- BetaService');

    // 2. Strict Zod schemas accept optional `folder` on workspace tools
    expect(ToolArgsSchemas.list_files.safeParse({ folder: 'BetaService', path: 'src' }).success).toBe(true);
    expect(ToolArgsSchemas.project_info.safeParse({ folder: 'BetaService' }).success).toBe(true);
    expect(ToolArgsSchemas.list_files.safeParse({ unknownField: 1 }).success).toBe(false);

    // 3. AgentRuntime lazily binds companion host session for secondary folder & cleans up on stop
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();
    const fakeHost = createFakeHost();
    const adapter = new FakeTabAdapter(303, 'gemini', 'conv:multi-1');
    const manager = new MultiTaskSessionManager({
      host: fakeHost.client,
      store,
      createAdapter: () => adapter,
    });

    manager.setGlobalUiConnected(true);
    const slot = manager.getOrCreateSlot(303, 'gemini');
    const cp = await slot.runtime.startTask({
      tabId: 303,
      workspaceId: 'ws-alpha',
      projectId: 'proj-foundry',
      projectNameOverride: 'foundry',
      projectFolders: [
        { workspaceId: 'ws-alpha', name: 'AlphaApp', isPrimary: true },
        { workspaceId: 'ws-beta', name: 'BetaService', isPrimary: false },
      ],
      userTask: 'check beta',
      mode: 'edit',
      autoSend: true,
      platform: 'gemini',
    });
    expect(cp.projectName).toBe('foundry');
    expect(cp.projectId).toBe('proj-foundry');

    // Emit AI turn calling list_files on secondary folder BetaService + unknown folder
    const callsPayload = JSON.stringify({
      v: 1,
      type: 'calls',
      session: cp.sessionId,
      request: 'r1',
      round: 1,
      calls: [
        { id: 'c1', name: 'list_files', args: { folder: 'BetaService', path: 'src' } },
        { id: 'c2', name: 'list_files', args: { folder: 'MissingRepo' } },
      ],
    });
    await adapter.emitAssistantReply(`\`\`\`gcb\n${callsPayload}\n\`\`\``);

    await vi.waitFor(() => {
      expect(fakeHost.client.callTool).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: `${cp.sessionId}::folder::ws-beta`,
          workspaceId: 'ws-beta',
          name: 'list_files',
          args: { path: 'src' },
        }),
      );
    });
    expect(fakeHost.client.bindSession).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: `${cp.sessionId}::folder::ws-beta`,
        parentSessionId: cp.sessionId,
        workspaceId: 'ws-beta',
      }),
    );

    await vi.waitFor(() => {
      const lastSent = adapter.sentPayloads[adapter.sentPayloads.length - 1] ?? '';
      expect(lastSent).toContain('INVALID_ARGS');
      expect(lastSent).toContain('MissingRepo');
    });

    await slot.runtime.stop();
    expect(fakeHost.client.closeSession).toHaveBeenCalledWith(cp.sessionId);
    manager.disposeAll();
  });

  it('renders consistent status dot colors in Workbench sidebar and colored status tags after task names in Side Panel', () => {
    const activeTasks: LiveTaskSummary[] = [
      {
        tabId: 10,
        sessionId: 's-send-1',
        platform: 'gemini',
        conversationKey: 'conv:send-1',
        workspaceId: 'ws-alpha',
        projectName: 'AlphaApp',
        title: '把后台并发数调高一点，先改成16个',
        state: 'SEND_RESULT',
        round: 6,
        hasPendingOutbound: true,
        updatedAtMs: 8000,
      },
      {
        tabId: 20,
        sessionId: 's-send-2',
        platform: 'gemini',
        conversationKey: 'conv:send-2',
        workspaceId: 'ws-alpha',
        projectName: 'AlphaApp',
        title: '借鉴Gemini请求动画',
        state: 'SEND_RESULT',
        round: 4,
        hasPendingOutbound: true,
        updatedAtMs: 7500,
      },
      {
        tabId: 30,
        sessionId: 's-run-3',
        platform: 'gemini',
        conversationKey: 'conv:run-3',
        workspaceId: 'ws-alpha',
        projectName: 'AlphaApp',
        title: '左侧面板修复',
        state: 'WAIT_AI',
        round: 35,
        updatedAtMs: 9000,
      },
      {
        tabId: 40,
        sessionId: 's-fail-4',
        platform: 'gemini',
        conversationKey: 'conv:fail-4',
        workspaceId: 'ws-alpha',
        projectName: 'AlphaApp',
        title: '构建异常排查',
        state: 'FAILED',
        round: 3,
        needsAttention: true,
        updatedAtMs: 7000,
      },
    ];

    const state: BridgeDashboardState = {
      hostConnected: true,
      hostError: null,
      hostInfo: null,
      workspaces: [
        {
          workspaceId: 'ws-alpha',
          name: 'AlphaApp',
          displayHint: '.../AlphaApp',
          allowSendToGemini: true,
          lastUsedAtMs: 9000,
        },
      ],
      preferences: { ...DEFAULT_PREFERENCES, selectedWorkspaceId: 'ws-alpha' },
      activeTabGemini: {
        tabId: 30,
        platform: 'gemini',
        conversationKey: 'conv:run-3',
        documentId: 'doc-30',
        generating: true,
        hasDraft: false,
      },
      checkpoint: makeSampleCheckpoint({
        sessionId: 's-run-3',
        tabId: 30,
        convKey: 'conv:run-3',
        title: '左侧面板修复',
        state: 'WAIT_AI',
        round: 35,
        updatedAtMs: 9000,
      }),
      activeTasks,
      recentSessions: [
        {
          sessionId: 's-send-1',
          platform: 'gemini',
          conversationKey: 'conv:send-1',
          workspaceId: 'ws-alpha',
          projectName: 'AlphaApp',
          title: '把后台并发数调高一点，先改成16个',
          round: 6,
          state: 'SEND_RESULT',
          summary: '待确认发送',
          updatedAtMs: 8000,
          tabId: 10,
          hasPendingOutbound: true,
        },
        {
          sessionId: 's-send-2',
          platform: 'gemini',
          conversationKey: 'conv:send-2',
          workspaceId: 'ws-alpha',
          projectName: 'AlphaApp',
          title: '借鉴Gemini请求动画',
          round: 4,
          state: 'SEND_RESULT',
          summary: '待确认发送',
          updatedAtMs: 7500,
          tabId: 20,
          hasPendingOutbound: true,
        },
        {
          sessionId: 's-fail-4',
          platform: 'gemini',
          conversationKey: 'conv:fail-4',
          workspaceId: 'ws-alpha',
          projectName: 'AlphaApp',
          title: '构建异常排查',
          round: 3,
          state: 'FAILED',
          summary: '失败',
          updatedAtMs: 7000,
          tabId: 40,
          needsAttention: true,
        },
        {
          sessionId: 's-done-5',
          platform: 'gemini',
          conversationKey: 'conv:done-5',
          workspaceId: 'ws-alpha',
          projectName: 'AlphaApp',
          title: '历史已完成任务',
          round: 5,
          state: 'COMPLETED',
          summary: '已完成',
          updatedAtMs: 1000,
        },
      ],
    };

    // 1. Workbench left sidebar: dots strictly reflect each task's status color
    const wbRoot = document.createElement('div');
    document.body.appendChild(wbRoot);
    const wbApp = mountWorkbenchApp(wbRoot, makeMockController());
    wbApp.updateState(state);

    const getSidebarDot = (convKey: string) =>
      wbRoot.querySelector<HTMLElement>(
        `.wb-sidebar-item[data-session-key="gemini::${convKey}"] [data-testid="wb-sidebar-state-dot"]`,
      );

    const runDot = getSidebarDot('conv:run-3');
    expect(runDot).not.toBeNull();
    expect(runDot!.dataset.statusTone).toBe('running');
    expect(runDot!.classList.contains('dot-running')).toBe(true);

    const sendDot1 = getSidebarDot('conv:send-1');
    expect(sendDot1).not.toBeNull();
    expect(sendDot1!.dataset.statusTone).toBe('warn');
    expect(sendDot1!.classList.contains('dot-warn')).toBe(true);
    expect(sendDot1!.classList.contains('dot-running')).toBe(false);

    const sendDot2 = getSidebarDot('conv:send-2');
    expect(sendDot2).not.toBeNull();
    expect(sendDot2!.dataset.statusTone).toBe('warn');
    expect(sendDot2!.classList.contains('dot-warn')).toBe(true);

    const failDot = getSidebarDot('conv:fail-4');
    expect(failDot).not.toBeNull();
    expect(failDot!.dataset.statusTone).toBe('error');
    expect(failDot!.classList.contains('dot-err')).toBe(true);

    expect(getSidebarDot('conv:done-5')).toBeNull();

    // Topbar parallel pill highlights the 2 pending outbound tasks in warn tone
    const topParallel = wbRoot.querySelector<HTMLElement>('[data-testid="wb-topbar-parallel-pill"]')!;
    expect(topParallel.textContent).toContain('另 2 任务待发送');
    expect(topParallel.dataset.statusTone).toBe('warn');

    // 2. Side Panel management card: each task shows leading colored dot + name + trailing status tag
    const spRoot = document.createElement('div');
    document.body.appendChild(spRoot);
    const spApp = mountSidePanelApp(spRoot, {
      switchTask: vi.fn(async () => undefined),
      checkConnection: vi.fn(async () => undefined),
      pickWorkspace: vi.fn(async () => undefined),
      selectWorkspace: vi.fn(async () => undefined),
      revokeWorkspace: vi.fn(async () => undefined),
      updatePreferences: vi.fn(async () => undefined),
      startTask: vi.fn(async () => undefined),
      confirmSend: vi.fn(async () => undefined),
      sendProtocolReminder: vi.fn(async () => undefined),
      decideApproval: vi.fn(async () => undefined),
      pause: vi.fn(async () => undefined),
      resume: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      exportLogs: vi.fn(async () => '{}'),
      clearLogs: vi.fn(async () => undefined),
    });
    spApp.updateState(state);

    const spBtns = Array.from(
      spRoot.querySelectorAll<HTMLButtonElement>('[data-testid="sp-parallel-task-btn"]'),
    );
    expect(spBtns.length).toBe(4);

    // Non-current 待发送 items have warn dot + warn tag + are NOT styled as is-current
    expect(spBtns[0]!.classList.contains('is-current')).toBe(false);
    expect(spBtns[0]!.querySelector('[data-testid="sp-parallel-task-dot"]')?.getAttribute('data-status-tone')).toBe('warn');
    expect(spBtns[0]!.querySelector('[data-testid="sp-parallel-task-name"]')?.textContent).toBe('把后台并发数调高一点，先改成16个');
    expect(spBtns[0]!.querySelector('[data-testid="sp-parallel-task-tag"]')?.textContent).toBe('待发送');
    expect(spBtns[0]!.querySelector('[data-testid="sp-parallel-task-tag"]')?.getAttribute('data-status-tone')).toBe('warn');

    expect(spBtns[1]!.classList.contains('is-current')).toBe(false);
    expect(spBtns[1]!.querySelector('[data-testid="sp-parallel-task-tag"]')?.textContent).toBe('待发送');

    // Only the currently monitored tab (tabId 30) is marked is-current, with running dot & 运行中 tag
    expect(spBtns[2]!.classList.contains('is-current')).toBe(true);
    expect(spBtns[2]!.querySelector('[data-testid="sp-parallel-task-dot"]')?.getAttribute('data-status-tone')).toBe('running');
    expect(spBtns[2]!.querySelector('[data-testid="sp-parallel-task-tag"]')?.textContent).toBe('运行中');

    // Failed task shows error dot & 失败 tag
    expect(spBtns[3]!.classList.contains('is-current')).toBe(false);
    expect(spBtns[3]!.querySelector('[data-testid="sp-parallel-task-dot"]')?.getAttribute('data-status-tone')).toBe('error');
    expect(spBtns[3]!.querySelector('[data-testid="sp-parallel-task-tag"]')?.textContent).toBe('失败');

    wbRoot.remove();
    spRoot.remove();
  });

  it('MultiTaskSessionManager.recoverAllInterruptedCheckpoints purges legacy external DOM-synthesized checkpoints while preserving real Workbench sessions', async () => {
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();
    const fakeHost = createFakeHost();
    const manager = new MultiTaskSessionManager({
      host: fakeHost.client,
      store,
      createAdapter: (tabId, platform) => new FakeTabAdapter(tabId, platform, `conv:tab-${tabId}`),
    });

    const realCp = makeSampleCheckpoint({
      sessionId: 's-wb-real',
      tabId: 101,
      convKey: 'conv:wb-real',
      projectName: 'gemini-coding-bridge',
      state: 'COMPLETED',
    });
    const externalLegacyCp = makeSampleCheckpoint({
      sessionId: 's-dom-e58cc337',
      tabId: 102,
      convKey: 'conv:e58cc337',
      projectName: 'gemini-coding-bridge',
      state: 'COMPLETED',
      protocolBootstrapped: false,
      domSynthesized: true,
    });
    await store.saveCheckpoint(realCp);
    await store.saveCheckpoint(externalLegacyCp);

    await manager.recoverAllInterruptedCheckpoints();

    expect(await store.loadCheckpoint('s-wb-real')).not.toBeNull();
    expect(await store.loadCheckpoint('s-dom-e58cc337')).toBeNull();
    expect(manager.getFallbackLatestCheckpoint()).toBeNull();
    manager.disposeAll();
  });
});
