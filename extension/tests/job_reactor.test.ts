import { afterEach, describe, expect, it, vi } from 'vitest';
import { BackgroundJobReactor } from '../src/agent/job-reactor';
import { buildApprovalCardModel } from '../src/approval/policy-view';
import { ToolClient } from '../src/native/client';
import { NativeRpcError } from '../src/native/transport';
import { buildInitialTaskPrompt } from '../src/protocol/prompt';
import { ToolArgsSchemas } from '../src/protocol/schemas';
import { BackgroundJobRecord } from '../src/storage/indexeddb';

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
});
