import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  PlatformAdapter,
  SendReceipt,
} from '../src/adapter/common/types';
import { BackgroundJobReactor } from '../src/agent/job-reactor';
import { AgentRuntime } from '../src/agent/loop';
import { buildApprovalCardModel } from '../src/approval/policy-view';
import { ToolClient } from '../src/native/client';
import { NativeRpcError } from '../src/native/transport';
import { buildInitialTaskPrompt } from '../src/protocol/prompt';
import { PROTOCOL_VERSION, ToolArgsSchemas } from '../src/protocol/schemas';
import { BackgroundJobRecord, IndexedDbCheckpointStore } from '../src/storage/indexeddb';

function createMockHost(
  pollImpl: (params: {
    sessionId: string;
    workspaceId: string;
    jobId: string;
    stdoutCursor: number;
    stderrCursor: number;
    waitMs?: number;
  }) => Promise<Record<string, unknown>>,
): ToolClient {
  return {
    pollJob: pollImpl,
    stopJob: async () => ({ stopped: true }),
  } as unknown as ToolClient;
}

describe('Unlimited background job duration & BackgroundJobReactor resilience', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('allows unlimited / omitted / zero / multi-hour timeoutMs on start_job and run_command schemas', () => {
    expect(ToolArgsSchemas.start_job.safeParse({ program: 'cargo', args: ['build'] }).success).toBe(true);
    expect(
      ToolArgsSchemas.start_job.safeParse({ program: 'cargo', args: ['build'], timeoutMs: 0 }).success,
    ).toBe(true);
    expect(
      ToolArgsSchemas.start_job.safeParse({ program: 'cargo', args: ['build'], timeoutMs: 86_400_000 }).success,
    ).toBe(true);
    expect(
      ToolArgsSchemas.start_job.safeParse({ program: 'cargo', args: ['build'], timeoutMs: -1 }).success,
    ).toBe(false);

    expect(ToolArgsSchemas.run_command.safeParse({ program: 'npm', args: ['test'] }).success).toBe(true);
    expect(
      ToolArgsSchemas.run_command.safeParse({ program: 'npm', args: ['test'], timeoutMs: 0 }).success,
    ).toBe(true);
    expect(
      ToolArgsSchemas.run_command.safeParse({ program: 'npm', args: ['test'], timeoutMs: 7_200_000 }).success,
    ).toBe(true);
    expect(
      ToolArgsSchemas.run_command.safeParse({ program: 'npm', args: ['test'], timeoutMs: -5 }).success,
    ).toBe(false);
  });

  it('communicates unlimited background job duration in prompts and approval cards', () => {
    const winPrompt = buildInitialTaskPrompt({
      session: 's1',
      request: 'r1',
      round: 1,
      projectName: 'demo',
      os: 'windows',
      mode: 'agent',
      userTask: 'run indexing',
    });
    expect(winPrompt).toContain('不限运行时长');

    const linuxPrompt = buildInitialTaskPrompt({
      session: 's2',
      request: 'r1',
      round: 1,
      projectName: 'demo',
      os: 'linux',
      mode: 'agent',
      userTask: 'run indexing',
    });
    expect(linuxPrompt).toContain('不限运行时长');
    expect(linuxPrompt).not.toContain('shell:"powershell"|"cmd"');

    const unlimitedCard = buildApprovalCardModel({
      operationId: 'op-1',
      tool: 'start_job',
      requiresApproval: true,
      summary: '执行 long-index',
      command: 'long-index',
      cwd: '.',
      timeoutMs: null,
      expectedHashes: [],
      risks: [],
    });
    expect(unlimitedCard.expandableDetailBody).toContain('超时上限: 不限时');

    const boundedCard = buildApprovalCardModel({
      operationId: 'op-2',
      tool: 'run_command',
      requiresApproval: true,
      summary: '执行 curl',
      command: 'curl',
      cwd: '.',
      timeoutMs: 10_000,
      expectedHashes: [],
      risks: [],
    });
    expect(boundedCard.expandableDetailBody).toContain('超时上限: 10 秒');
  });

  it('waits past 5 minutes and past 1 hour in waitForJobOrActivity without premature timeout', async () => {
    vi.useFakeTimers();

    let finished = false;
    const completed: BackgroundJobRecord[] = [];
    const host = createMockHost(async ({ jobId }) => {
      if (!finished) {
        return {
          jobId,
          running: true,
          stdout: '',
          stderr: '',
          stdoutCursor: 0,
          stderrCursor: 0,
          durationMs: Date.now(),
        };
      }
      return {
        jobId,
        running: false,
        exitCode: 0,
        stdout: 'DONE AFTER 2 HOURS\n',
        stderr: '',
        finalStdout: 'DONE AFTER 2 HOURS\n',
        finalStderr: '',
        stdoutCursor: 19,
        stderrCursor: 0,
        durationMs: 7_200_000,
      };
    });

    const reactor = new BackgroundJobReactor(
      host,
      {
        onUpdate: () => {},
        onJobCompleted: (job) => completed.push(job),
      },
      60_000,
    );

    reactor.registerStartedJob({
      jobId: 'job-2h',
      sessionId: 's1',
      workspaceId: 'ws1',
      commandLine: 'build-all-indexes',
    });

    let waitAnySettled = false;
    let waitSpecificSettled = false;
    const waitAnyPromise = reactor.waitForJobOrActivity().then((res) => {
      waitAnySettled = true;
      return res;
    });
    const waitSpecificPromise = reactor.waitForJobOrActivity('job-2h').then((res) => {
      waitSpecificSettled = true;
      return res;
    });

    // Advance 2 hours (well past both the old 5-min reactor wait cap and 1-hour host cap)
    await vi.advanceTimersByTimeAsync(7_200_000);
    expect(waitAnySettled).toBe(false);
    expect(waitSpecificSettled).toBe(false);
    expect(reactor.hasRunningJobs()).toBe(true);

    // Now finish the job and advance one poll interval
    finished = true;
    await vi.advanceTimersByTimeAsync(60_000);

    const [anyRes, specificRes] = await Promise.all([waitAnyPromise, waitSpecificPromise]);
    expect(anyRes.interrupted).toBe(false);
    expect(anyRes.job?.status).toBe('completed');
    expect(specificRes.interrupted).toBe(false);
    expect(specificRes.job?.status).toBe('completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]?.exitCode).toBe(0);
  });

  it('returns immediately when waitForJobOrActivity is given an unknown targetJobId', async () => {
    const reactor = new BackgroundJobReactor(
      createMockHost(async () => ({ running: false })),
      { onUpdate: () => {}, onJobCompleted: () => {} },
      100,
    );
    const res = await reactor.waitForJobOrActivity('job-does-not-exist');
    expect(res).toEqual({ interrupted: false, job: undefined });
  });

  it('retries transient pollJob TIMEOUT errors during long-running jobs without falsely failing', async () => {
    vi.useFakeTimers();

    let calls = 0;
    const completed: BackgroundJobRecord[] = [];
    const host = createMockHost(async ({ jobId }) => {
      calls += 1;
      if (calls <= 2) {
        throw new NativeRpcError({
          code: 'TIMEOUT',
          message: "Native Host RPC 'job.poll' timed out after 20000ms",
          retryable: true,
        });
      }
      return {
        jobId,
        running: false,
        exitCode: 0,
        stdout: 'RECOVERED_OK\n',
        stderr: '',
        finalStdout: 'RECOVERED_OK\n',
        finalStderr: '',
        stdoutCursor: 13,
        stderrCursor: 0,
        durationMs: 300,
      };
    });

    const reactor = new BackgroundJobReactor(
      host,
      {
        onUpdate: () => {},
        onJobCompleted: (job) => completed.push(job),
      },
      100,
    );

    reactor.registerStartedJob({
      jobId: 'job-transient',
      sessionId: 's1',
      workspaceId: 'ws1',
      commandLine: 'heavy-build',
    });

    const waitPromise = reactor.waitForJobOrActivity('job-transient');
    await vi.advanceTimersByTimeAsync(500);
    const res = await waitPromise;

    expect(calls).toBe(3);
    expect(res.job?.status).toBe('completed');
    expect(res.job?.exitCode).toBe(0);
    expect(completed).toHaveLength(1);
    expect(completed[0]?.status).toBe('completed');
  });

  it('continues polling and waking newly registered jobs after stopAll() (stop -> continue regression)', async () => {
    vi.useFakeTimers();

    const stoppedCalls: Array<{ sessionId: string; workspaceId: string; jobId: string }> = [];
    let secondPolls = 0;
    const updates: BackgroundJobRecord[][] = [];
    const completed: BackgroundJobRecord[] = [];
    const host = {
      pollJob: async (params: {
        sessionId: string;
        workspaceId: string;
        jobId: string;
        stdoutCursor: number;
        stderrCursor: number;
      }) => {
        if (params.jobId === 'job-first') {
          return {
            jobId: params.jobId,
            running: true,
            stdout: '',
            stderr: '',
            stdoutCursor: 0,
            stderrCursor: 0,
            durationMs: 100,
          };
        }
        secondPolls += 1;
        if (secondPolls === 1) {
          return {
            jobId: params.jobId,
            running: true,
            pid: 9876,
            stdout: '[gateway] starting...\n',
            stderr: '',
            stdoutCursor: 2229,
            stderrCursor: 0,
            totalStdoutBytes: 2229,
            totalStderrBytes: 0,
            durationMs: 26_200,
            lastOutputAgeMs: 10,
          };
        }
        return {
          jobId: params.jobId,
          running: false,
          exitCode: 0,
          pid: 9876,
          stdout: '[gateway] ready!\n',
          stderr: '',
          finalStdout: '[gateway] starting...\n[gateway] ready!\n',
          finalStderr: '',
          uiStdout: 'initial\n[gateway] starting...\n[gateway] ready!\n',
          uiStderr: '',
          stdoutCursor: 2246,
          stderrCursor: 0,
          totalStdoutBytes: 2246,
          totalStderrBytes: 0,
          durationMs: 28_500,
        };
      },
      stopJob: async (params: { sessionId: string; workspaceId: string; jobId: string }) => {
        stoppedCalls.push(params);
        return { stopped: true };
      },
    } as unknown as ToolClient;

    const reactor = new BackgroundJobReactor(
      host,
      {
        onUpdate: (jobs) => updates.push(jobs),
        onJobCompleted: (job) => completed.push(job),
      },
      100,
    );

    // 1. User runs a job, then clicks Stop -> stopAll()
    reactor.registerStartedJob({
      jobId: 'job-first',
      sessionId: 's-1',
      workspaceId: 'ws-main',
      commandLine: 'echo first',
    });
    await reactor.stopAll();
    expect(stoppedCalls).toHaveLength(1);
    expect(reactor.getJob('job-first')?.status).toBe('stopped');

    // 2. User sends "继续" and a new run_command promotes to background in a secondary folder!
    const reg = reactor.registerStartedJob({
      jobId: 'job-second',
      sessionId: 's-1::folder::ws-sub',
      workspaceId: 'ws-sub',
      commandLine: 'pwsh.exe -File start-gateway.ps1',
      initialStdout: 'initial 25s output\n',
      initialDurationMs: 25_001,
      stdoutCursor: 2209,
      stderrCursor: 0,
      totalStdoutBytes: 2209,
      pid: 9876,
      folderLabel: 'open-foundry',
    });

    // Immediately reflects initial output & duration (never stuck at 0 ms or empty logs!)
    expect(reg.status).toBe('running');
    expect(reg.durationMs).toBe(25_001);
    expect(reg.stdout).toBe('initial 25s output\n');
    expect(reg.pid).toBe(9876);
    expect(reg.folderLabel).toBe('open-foundry');

    const waitPromise = reactor.waitForJobOrActivity('job-second');

    // First poll streams incremental stdout & updates duration/heartbeat
    await vi.advanceTimersByTimeAsync(120);
    expect(secondPolls).toBeGreaterThanOrEqual(1);
    const liveSnap = reactor.getJob('job-second');
    expect(liveSnap?.stdout).toContain('[gateway] starting...');
    expect(liveSnap?.durationMs).toBeGreaterThanOrEqual(26_200);

    // Second poll completes the job and wakes waitForJobOrActivity cleanly
    await vi.advanceTimersByTimeAsync(200);
    const waitRes = await waitPromise;
    expect(waitRes.interrupted).toBe(false);
    expect(waitRes.job?.status).toBe('completed');
    expect(waitRes.job?.exitCode).toBe(0);
    expect(waitRes.job?.durationMs).toBe(28_500);
    expect(completed).toHaveLength(1);
    expect(completed[0]?.jobId).toBe('job-second');
  });

  it('returns immediately from waitForJobOrActivity after permanent dispose() instead of hanging', async () => {
    const reactor = new BackgroundJobReactor(
      createMockHost(async () => ({ running: true, stdout: '', stderr: '' })),
      { onUpdate: () => {}, onJobCompleted: () => {} },
      100,
    );
    await reactor.dispose();
    const rec = reactor.registerStartedJob({
      jobId: 'job-after-dispose',
      sessionId: 's1',
      workspaceId: 'ws1',
      commandLine: 'echo noop',
    });
    expect(rec.status).toBe('stopped');
    const waited = await reactor.waitForJobOrActivity('job-after-dispose');
    expect(waited.interrupted).toBe(true);
    expect(waited.job?.status).toBe('stopped');
  });

  it('AgentRuntime stop -> continueUserConversation still polls promoted multi-folder background jobs and routes stopBackgroundJob accurately', async () => {
    const listeners = new Set<(ev: AdapterEvent) => void>();
    const snap: ConversationSnapshot = {
      route: '/app/conv-bg-e2e',
      conversationKey: 'conv:bg-e2e',
      assistantMessageKey: 'a:0',
      userMessageKey: 'u:0',
      assistantTurnCount: 1,
      userTurnCount: 1,
      text: '',
      gcbCodeBlocks: [],
      generating: false,
      draft: '',
      error: null,
      platformBlocked: false,
      documentId: 'doc-bg-e2e',
    };
    const adapter: PlatformAdapter = {
      snapshot: async () => structuredClone(snap),
      send: async (
        _text: string,
        expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
      ): Promise<SendReceipt> => {
        if (snap.documentId !== expected.documentId || snap.conversationKey !== expected.conversationKey) {
          return {
            ok: false,
            submittedAtMs: Date.now(),
            userMessageKey: null,
            assistantBaselineKey: null,
            assistantBaselineCount: snap.assistantTurnCount,
            error: { code: 'SESSION_MISMATCH', message: 'mismatch' },
          };
        }
        snap.userTurnCount += 1;
        snap.userMessageKey = `u:${snap.userTurnCount}`;
        return {
          ok: true,
          submittedAtMs: Date.now(),
          userMessageKey: snap.userMessageKey,
          assistantBaselineKey: snap.assistantMessageKey,
          assistantBaselineCount: snap.assistantTurnCount,
        };
      },
      observe: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      stopGeneration: async () => {},
      markTurnBaseline: async () => {},
    };

    const pollCalls: Array<{ sessionId: string; workspaceId: string; jobId: string }> = [];
    const stopCalls: Array<{ sessionId: string; workspaceId: string; jobId: string }> = [];

    const host = {
      hello: async () => ({
        hostName: 'gcb-host',
        hostVersion: '0.3.0',
        protocolVersion: PROTOCOL_VERSION,
        os: 'windows',
        arch: 'x86_64',
        maxFrameBytes: 768 * 1024,
        privilegeNotice: '',
        capabilities: [],
      }),
      health: async () => ({ ok: true }),
      bindSession: async () => ({ projectName: 'foundry-client' }),
      closeSession: async () => {},
      previewTool: async (p: { operationId: string; name: string }) => ({
        operationId: p.operationId,
        tool: p.name,
        requiresApproval: false,
        summary: 'run bg script',
        expectedHashes: [],
        risks: [],
      }),
      approveTool: async () => ({ approvalId: 'app-1', expiresAtMs: Date.now() + 60_000 }),
      callTool: async () => ({
        jobId: 'job-e2e-multi',
        status: 'running',
        running: true,
        promotedToBackground: true,
        pid: 7777,
        durationMs: 25_001,
        stdout: '[postgres] container ready\n[gateway] booting...\n',
        stderr: '',
        stdoutCursor: 48,
        stderrCursor: 0,
        totalStdoutBytes: 48,
        totalStderrBytes: 0,
      }),
      pollJob: async (p: { sessionId: string; workspaceId: string; jobId: string }) => {
        pollCalls.push({ sessionId: p.sessionId, workspaceId: p.workspaceId, jobId: p.jobId });
        return {
          jobId: p.jobId,
          running: true,
          pid: 7777,
          durationMs: 27_500,
          stdout: '[gateway] healthy\n',
          stderr: '',
          stdoutCursor: 66,
          stderrCursor: 0,
          totalStdoutBytes: 66,
          totalStderrBytes: 0,
          lastOutputAgeMs: 5,
        };
      },
      stopJob: async (p: { sessionId: string; workspaceId: string; jobId: string }) => {
        stopCalls.push(p);
        return { stopped: true };
      },
      operationStatus: async (operationId: string) => ({
        operationId,
        found: false,
        state: 'NOT_FOUND',
      }),
      exportLogs: async () => ({ dataDirHint: '', operations: [] }),
      clearLogs: async () => ({}),
      onDisconnect: () => () => {},
    } as unknown as ToolClient;

    const store = new IndexedDbCheckpointStore();
    const runtime = new AgentRuntime(adapter, host, store, {
      jobPollIntervalMs: 30,
      aiPollIntervalMs: 50,
    });
    runtime.setUiPanelConnected(true);

    try {
      const cp1 = await runtime.startTask({
        workspaceId: 'ws-primary',
        projectNameOverride: 'foundry',
        projectFolders: [
          { workspaceId: 'ws-primary', name: 'foundry-client', isPrimary: true },
          { workspaceId: 'ws-secondary', name: 'open-foundry', isPrimary: false },
        ],
        mode: 'agent',
        approvalPolicy: 'full_access',
        autoSend: true,
        tabId: 1,
        userTask: 'start gateway',
      });
      await runtime.stop();

      // User continues the conversation after stopping (exact sequence from screenshot!)
      await runtime.continueUserConversation({
        userMessage: '继续',
        autoSend: true,
        mode: 'agent',
        approvalPolicy: 'full_access',
        tabId: 1,
      });

      const cur = runtime.getCheckpoint()!;
      const envelope = JSON.stringify({
        v: 1,
        type: 'calls',
        session: cur.sessionId,
        request: cur.requestId,
        round: cur.round,
        calls: [
          {
            id: 'c1',
            name: 'run_command',
            args: {
              folder: 'open-foundry',
              program: 'pwsh.exe',
              args: ['-NoProfile', '-File', 'scripts/start-gateway-worker-docker.ps1'],
            },
          },
        ],
      });
      const fullReply = `按共享 Spark 配置重建 Gateway 与 Worker。\n\`\`\`gcb\n${envelope}\n\`\`\``;
      snap.assistantTurnCount += 1;
      snap.assistantMessageKey = `a:${snap.assistantTurnCount}`;
      snap.text = fullReply;
      snap.gcbCodeBlocks = [envelope];
      for (const l of listeners) {
        l({ type: 'turn_completed', snapshot: structuredClone(snap) });
      }

      // Wait briefly for the background poller to run at least once
      const deadline = Date.now() + 2000;
      while (pollCalls.length === 0 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }

      expect(pollCalls.length).toBeGreaterThanOrEqual(1);
      expect(pollCalls[0]).toEqual({
        sessionId: `${cp1.sessionId}::folder::ws-secondary`,
        workspaceId: 'ws-secondary',
        jobId: 'job-e2e-multi',
      });

      const liveJob = runtime.getCheckpoint()?.backgroundJobs?.find((j) => j.jobId === 'job-e2e-multi');
      expect(liveJob).toBeDefined();
      expect(liveJob?.folderLabel).toBe('open-foundry');
      expect(liveJob?.pid).toBe(7777);
      expect(liveJob?.durationMs).toBeGreaterThanOrEqual(25_001);
      expect(liveJob?.stdout).toContain('[postgres] container ready');
      expect(liveJob?.stdout).toContain('[gateway] healthy');

      // Clicking "终止" in UI MUST route stopJob to the secondary folder session, not ws-primary
      await runtime.stopBackgroundJob('job-e2e-multi');
      const stopForMulti = stopCalls.find((c) => c.jobId === 'job-e2e-multi');
      expect(stopForMulti).toEqual({
        sessionId: `${cp1.sessionId}::folder::ws-secondary`,
        workspaceId: 'ws-secondary',
        jobId: 'job-e2e-multi',
      });
      expect(
        runtime.getCheckpoint()?.backgroundJobs?.find((j) => j.jobId === 'job-e2e-multi')?.status,
      ).toBe('stopped');
    } finally {
      runtime.dispose();
    }
  });
});
