import { describe, expect, it, vi } from 'vitest';
import { PlatformAdapter } from '../src/adapter/common/types';
import { AgentRuntime } from '../src/agent/loop';
import { ToolClient } from '../src/native/client';
import {
  extractGcbSessionRefs,
  forkCheckpointForBranchedConversation,
} from '../src/storage/history-sync';
import { ChatMessage, CheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';
import {
  canContinueConversationThread,
  isCheckpointMatchingTabConversation,
} from '../src/workbench/timeline';

const SRC_SESSION = 's-mxzoeonb-3e3a';

function msg(role: 'user' | 'assistant', round: number, text: string): ChatMessage {
  return {
    id: `m-${role}-${round}`,
    role,
    round,
    timestampMs: 1_700_000_000_000 + round * 1000 + (role === 'assistant' ? 500 : 0),
    parts: [{ kind: 'text', text }],
  };
}

function buildSource(rounds: number): TaskCheckpoint {
  const messages: ChatMessage[] = [];
  for (let r = 1; r <= rounds; r += 1) {
    messages.push(msg('user', r, `user ${r}`), msg('assistant', r, `assistant ${r}`));
  }
  return {
    sessionId: SRC_SESSION,
    projectName: 'gemini-coding-bridge',
    os: 'windows',
    platform: 'gemini',
    binding: {
      tabId: 11,
      documentId: 'doc-src',
      conversationKey: 'conv:aaaa1111',
      workspaceId: 'ws-1',
    },
    mode: 'agent',
    autoSend: true,
    state: 'WAIT_JOBS',
    round: rounds,
    maxRounds: 0,
    requestId: `r${rounds}`,
    pendingOutboundText: 'pending',
    pendingNextRequestId: `r${rounds + 1}`,
    pendingNextRound: rounds + 1,
    pendingApproval: null,
    activeJobId: 'job-1',
    operations: [],
    recentSummary: '',
    modifiedFiles: ['host/src/lib.rs'],
    testStatus: 'not_run',
    pauseReason: null,
    aiQuestion: null,
    finalSummary: null,
    logs: Array.from({ length: rounds }, (_, i) => ({
      timestampMs: 1_700_000_000_000 + i,
      round: i + 1,
      kind: 'info' as const,
      summary: `log ${i + 1}`,
    })),
    messages,
    backgroundJobs: [
      {
        jobId: 'job-1',
        sessionId: SRC_SESSION,
        workspaceId: 'ws-1',
        commandLine: 'rg foo',
        status: 'running',
        exitCode: null,
        startedAtMs: 0,
        durationMs: 0,
        stdout: '',
        stderr: '',
        stdoutCursor: 0,
        stderrCursor: 0,
      },
    ],
    protocolBootstrapped: true,
    updatedAtMs: 1_700_000_100_000,
  } as TaskCheckpoint;
}

describe('native branch conversation fork', () => {
  it('extracts GCB session identities from envelopes and round footers', () => {
    const refs = extractGcbSessionRefs([
      `以下为本地工具执行结果：\`\`\`gcb{"v":1,"type":"results","session":"${SRC_SESSION}","request":"r77","round":77}`,
      `{"v":1,"type":"calls","session":"${SRC_SESSION}","request":"r78","round":78,"calls":[]}`,
      `[本轮标识] v=1 | session="s-other1234-ab" | request="r3" | round=3`,
      'plain external chat text',
      null,
    ]);
    expect(refs[0]).toEqual({ session: SRC_SESSION, round: 78 });
    expect(refs).toContainEqual({ session: 's-other1234-ab', round: 3 });
    expect(refs).toHaveLength(2);
  });

  it('inherits source history up to the branch point instead of restarting at round 1', () => {
    const source = buildSource(80);
    const fork = forkCheckpointForBranchedConversation(source, {
      refs: [{ session: SRC_SESSION, round: 78 }],
      platform: 'gemini',
      tabId: 22,
      conversationKey: 'conv:0359adb2',
      documentId: 'doc-branch',
      assistantTurnCount: 78,
      assistantMessageKey: 'a-78',
      newSessionId: 's-mxzzzzzz-beef',
      nowMs: 1_700_000_200_000,
    });

    expect(fork.sessionId).toBe('s-mxzzzzzz-beef');
    expect(fork.forkedFromSessionId).toBe(SRC_SESSION);
    expect(fork.forkedFromConversationKey).toBe('conv:aaaa1111');
    expect(fork.round).toBe(78);
    expect(fork.requestId).toBe('r78');
    expect(fork.state).toBe('COMPLETED');
    expect(fork.messages).toHaveLength(78 * 2);
    expect(fork.messages!.at(-1)!.round).toBe(78);
    expect(fork.messages!.every((m) => m.originSessionId === SRC_SESSION)).toBe(true);
    expect(fork.logs.every((l) => l.round <= 78)).toBe(true);
    expect(fork.binding).toMatchObject({
      tabId: 22,
      documentId: 'doc-branch',
      conversationKey: 'conv:0359adb2',
      workspaceId: 'ws-1',
    });
    expect(fork.pendingOutboundText).toBeNull();
    expect(fork.activeJobId).toBeNull();
    expect(fork.backgroundJobs).toEqual([]);
    expect(fork.modifiedFiles).toEqual(['host/src/lib.rs']);
    expect(fork.waitBaselineCount).toBe(78);
    // Source checkpoint must be untouched.
    expect(source.messages).toHaveLength(160);
    expect(source.sessionId).toBe(SRC_SESSION);

    const activeTab = {
      tabId: 22,
      platform: 'gemini' as const,
      conversationKey: 'conv:0359adb2',
      documentId: 'doc-branch',
    };
    expect(isCheckpointMatchingTabConversation(fork, activeTab)).toBe(true);
    expect(
      canContinueConversationThread({
        checkpoint: fork,
        isActiveRun: false,
        hasContinueHandler: true,
        selectedWorkspaceId: 'ws-other',
        activeTab,
      }),
    ).toBe(true);
  });

  it('runtime refuses passive adoption while the source task has live jobs, and takes over on explicit send', async () => {
    const saved = new Map<string, TaskCheckpoint>();
    const store: CheckpointStore = {
      saveCheckpoint: async (cp) => {
        saved.set(cp.sessionId, structuredClone(cp));
      },
      loadLatestCheckpoint: async () => null,
      loadCheckpoint: async (id) => saved.get(id) ?? null,
      clearAll: async () => saved.clear(),
    };
    const stopJob = vi.fn(async () => ({ stopped: true }));
    const closeSession = vi.fn(async () => undefined);
    const host = {
      onDisconnect: () => () => undefined,
      // Background job never finishes on its own.
      pollJob: () => new Promise(() => undefined),
      stopJob,
      closeSession,
    } as unknown as ToolClient;
    const adapter = {
      observe: () => () => undefined,
      snapshot: async () => {
        throw new Error('page must not be touched');
      },
      stopGeneration: vi.fn(async () => undefined),
      markTurnBaseline: () => undefined,
    } as unknown as PlatformAdapter;
    const runtime = new AgentRuntime(adapter, host, store, { jobPollIntervalMs: 10 });

    const source = buildSource(80);
    source.state = 'PAUSED';
    source.routeMismatchPaused = true;
    source.backgroundJobs = [];
    source.activeJobId = null;
    const internals = runtime as unknown as {
      current: TaskCheckpoint | null;
      jobReactor: { registerStartedJob(i: Record<string, unknown>): unknown; hasRunningJobs(): boolean };
    };
    internals.current = source;
    internals.jobReactor.registerStartedJob({
      jobId: 'job-live',
      sessionId: SRC_SESSION,
      workspaceId: 'ws-1',
      commandLine: 'cargo test',
    });
    expect(internals.jobReactor.hasRunningJobs()).toBe(true);

    const makeFork = () =>
      forkCheckpointForBranchedConversation(source, {
        refs: [{ session: SRC_SESSION, round: 78 }],
        platform: 'gemini',
        tabId: 11,
        conversationKey: 'conv:0359adb2',
        documentId: 'doc-branch',
      });

    expect(await runtime.adoptForkedCheckpoint(makeFork())).toBe(false);
    expect(runtime.getCheckpoint()?.sessionId).toBe(SRC_SESSION);
    expect(stopJob).not.toHaveBeenCalled();

    const fork = makeFork();
    expect(await runtime.adoptForkedCheckpoint(fork, { stopLiveWork: true })).toBe(true);
    expect(stopJob).toHaveBeenCalledTimes(1);
    expect(closeSession).toHaveBeenCalledWith(SRC_SESSION);
    expect(internals.jobReactor.hasRunningJobs()).toBe(false);
    expect(adapter.stopGeneration).not.toHaveBeenCalled();

    const live = runtime.getCheckpoint()!;
    expect(live.sessionId).toBe(fork.sessionId);
    expect(live.round).toBe(78);
    expect(live.backgroundJobs).toEqual([]);
    expect(live.binding.conversationKey).toBe('conv:0359adb2');

    // Source task stays resumable in its own conversation, saved as PAUSED with the job stopped.
    const savedSource = saved.get(SRC_SESSION)!;
    expect(savedSource.state).toBe('PAUSED');
    expect(savedSource.binding.conversationKey).toBe('conv:aaaa1111');
    expect(savedSource.messages).toHaveLength(160);
    expect(savedSource.backgroundJobs?.find((j) => j.jobId === 'job-live')?.status).toBe('stopped');
    expect(saved.get(fork.sessionId)?.round).toBe(78);
    runtime.dispose();
  });

  it('keeps the full history when the branch point cannot be located', () => {
    const fork = forkCheckpointForBranchedConversation(buildSource(5), {
      refs: [{ session: SRC_SESSION, round: null }],
      platform: 'gemini',
      tabId: 3,
      conversationKey: 'conv:new',
      documentId: 'doc-new',
    });
    expect(fork.round).toBe(5);
    expect(fork.messages).toHaveLength(10);
    expect(fork.binding.conversationKey).toBe('conv:new');
  });
});

// Exercise the actual AgentRuntime adoption entry point in addition to history construction.
describe('native branch runtime handoff', () => {
  async function setup() {
    const source = buildSource(5);
    source.state = 'COMPLETED';
    source.pendingOutboundText = null;
    source.activeJobId = null;
    source.backgroundJobs = [];
    const saved = new Map<string, TaskCheckpoint>([[source.sessionId, structuredClone(source)]]);
    let latest = source.sessionId;
    const store = {
      loadLatestCheckpoint: vi.fn(async () => structuredClone(saved.get(latest) ?? null)),
      saveCheckpoint: vi.fn(async (cp: TaskCheckpoint) => {
        saved.set(cp.sessionId, structuredClone(cp));
        latest = cp.sessionId;
      }),
    } as unknown as CheckpointStore;
    const host = {
      onDisconnect: vi.fn(() => () => undefined),
      closeSession: vi.fn(async (_id: string) => undefined),
      stopJob: vi.fn(async (_params: { sessionId: string; workspaceId: string; jobId: string }) => ({ stopped: true })),
    };
    const adapter = {
      observe: vi.fn(() => () => undefined),
      stopGeneration: vi.fn(async () => undefined),
    };
    const rt = new AgentRuntime(
      adapter as unknown as PlatformAdapter,
      host as unknown as ToolClient,
      store,
      { aiPollIntervalMs: 0 },
    );
    await rt.recover();
    const cur = rt.getCheckpoint()!;
    const fork = forkCheckpointForBranchedConversation(cur, {
      refs: [{ session: SRC_SESSION, round: 4 }],
      platform: 'gemini', tabId: 22, conversationKey: 'conv:branch',
      documentId: 'doc-branch', newSessionId: 's-branch',
    });
    return { rt, cur, fork, saved, host, adapter, store };
  }

  function addRunningJob(cp: TaskCheckpoint) {
    cp.backgroundJobs = buildSource(5).backgroundJobs;
    cp.activeJobId = 'job-1';
  }

  it('passively adopts idle history but refuses to detach the source with live work', async () => {
    const { rt, cur, fork, host, saved } = await setup();
    try {
      addRunningJob(cur);
      expect(await rt.adoptForkedCheckpoint(fork)).toBe(false);
      expect(rt.getCheckpoint()).toBe(cur);
      expect(host.stopJob).not.toHaveBeenCalled();
      expect(await rt.syncConversationHistory({
        platform: 'gemini', tabId: 22, documentId: 'doc-branch',
        conversationKey: 'conv:branch', workspaceId: 'ws-1', transcript: null,
      })).toBe(cur);
      cur.backgroundJobs = [];
      cur.activeJobId = null;
      expect(await rt.adoptForkedCheckpoint(fork)).toBe(true);
      expect(saved.get('s-branch')?.round).toBe(4);
      expect(host.closeSession).not.toHaveBeenCalled();
    } finally { rt.dispose(); }
  });

  it('explicit handoff stops the old job, rejects approval, saves the source, then adopts', async () => {
    const { rt, cur, fork, host, saved, adapter } = await setup();
    try {
      addRunningJob(cur);
      const reject = vi.fn();
      Object.assign(rt, { approvalResolver: reject });
      cur.pendingApproval = {
        callId: 'c1', operationId: 'op1', toolName: 'run_command',
        args: {}, preview: { operationId: 'op1', tool: 'run_command', requiresApproval: true,
          summary: 'pending command', expectedHashes: [], risks: [] },
      };
      expect(await rt.adoptForkedCheckpoint(fork, { stopLiveWork: true })).toBe(true);
      expect(reject).toHaveBeenCalledWith('reject');
      expect(host.stopJob).toHaveBeenCalledWith({ sessionId: SRC_SESSION, workspaceId: 'ws-1', jobId: 'job-1' });
      expect(host.closeSession).toHaveBeenCalledWith(SRC_SESSION);
      expect(adapter.stopGeneration).not.toHaveBeenCalled();
      expect(saved.get(SRC_SESSION)).toMatchObject({
        state: 'PAUSED', activeJobId: null, pendingApproval: null, round: 5,
        backgroundJobs: [{ jobId: 'job-1', status: 'stopped' }],
      });
      expect(rt.getCheckpoint()).toMatchObject({ sessionId: 's-branch', round: 4, state: 'COMPLETED' });
    } finally { rt.dispose(); }
  });

  it('keeps the source when the Host cannot confirm stop; a passive retry cannot bypass it', async () => {
    const { rt, cur, fork, host, saved } = await setup();
    try {
      addRunningJob(cur);
      host.stopJob.mockResolvedValueOnce({ stopped: false });
      expect(await rt.adoptForkedCheckpoint(fork, { stopLiveWork: true })).toBe(false);
      expect(rt.getCheckpoint()).toBe(cur);
      expect(saved.get(SRC_SESSION)?.backgroundJobs?.[0]?.status).toBe('running');
      expect(host.closeSession).not.toHaveBeenCalled();
      expect(await rt.adoptForkedCheckpoint(fork)).toBe(false);
      host.closeSession.mockRejectedValueOnce(new Error('disconnected'));
      expect(await rt.adoptForkedCheckpoint(fork, { stopLiveWork: true })).toBe(false);
      expect(await rt.adoptForkedCheckpoint(fork)).toBe(false);
      expect(saved.has('s-branch')).toBe(false);
      expect(await rt.adoptForkedCheckpoint(fork, { stopLiveWork: true })).toBe(true);
    } finally { rt.dispose(); }
  });

  it('refuses uninterruptible tool batches and queued children even on explicit send', async () => {
    const { rt, cur, fork, host } = await setup();
    try {
      Object.assign(rt, { activeToolBatch: true });
      expect(await rt.adoptForkedCheckpoint(fork, { stopLiveWork: true })).toBe(false);
      Object.assign(rt, { activeToolBatch: false });
      cur.subagents = [{ status: 'queued', subagentId: 'queued-child' }] as TaskCheckpoint['subagents'];
      expect(await rt.adoptForkedCheckpoint(fork, { stopLiveWork: true })).toBe(false);
      expect(rt.getCheckpoint()).toBe(cur);
      expect(host.closeSession).not.toHaveBeenCalled();
    } finally { rt.dispose(); }
  });

  it('does not overwrite a different checkpoint that becomes current while stop is awaiting', async () => {
    const { rt, cur, fork, host, saved, store } = await setup();
    try {
      addRunningJob(cur);
      let release!: (value: { stopped: boolean }) => void;
      host.stopJob.mockImplementationOnce(() => new Promise((resolve) => { release = resolve; }));
      const adopting = rt.adoptForkedCheckpoint(fork, { stopLiveWork: true });
      expect(cur.state).toBe('STOPPING');
      const other = { ...fork, sessionId: 's-other', binding: { ...fork.binding, conversationKey: 'conv:other' } };
      await store.saveCheckpoint(other);
      await rt.recover();
      release({ stopped: true });
      expect(await adopting).toBe(false);
      expect(rt.getCheckpoint()?.sessionId).toBe('s-other');
      expect(saved.has('s-branch')).toBe(false);
      expect(host.closeSession).not.toHaveBeenCalled();
    } finally { rt.dispose(); }
  });
});
