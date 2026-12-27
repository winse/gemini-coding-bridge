import { ToolClient } from '../native/client';
import { BackgroundJobRecord } from '../storage/indexeddb';

export interface JobReactorCallbacks {
  onUpdate(jobs: BackgroundJobRecord[]): void;
  onJobCompleted(job: BackgroundJobRecord, formattedNotification: string, testStatus?: unknown): void;
}

export class BackgroundJobReactor {
  private readonly jobs = new Map<string, BackgroundJobRecord>();
  private readonly activePollers = new Set<string>();
  private readonly waiters = new Set<() => void>();
  private generation = 0;
  private disposed = false;

  constructor(
    private readonly host: ToolClient,
    private readonly callbacks: JobReactorCallbacks,
    private readonly pollIntervalMs = 800,
  ) {}

  getJobs(): BackgroundJobRecord[] {
    return Array.from(this.jobs.values(), (j) => ({ ...j }));
  }

  getJob(jobId: string): BackgroundJobRecord | undefined {
    const rec = this.jobs.get(jobId);
    return rec ? { ...rec } : undefined;
  }

  hasRunningJobs(): boolean {
    for (const j of this.jobs.values()) {
      if (j.status === 'running') return true;
    }
    return false;
  }

  private ensurePollerRunning(jobId: string): void {
    if (this.disposed) return;
    const rec = this.jobs.get(jobId);
    if (!rec || rec.status !== 'running') return;
    if (this.activePollers.has(jobId)) return;
    this.activePollers.add(jobId);
    void this.monitorLoop(jobId, this.generation);
  }

  async waitForJobOrActivity(
    targetJobId?: string,
    timeoutMs?: number,
  ): Promise<{ interrupted: boolean; job?: BackgroundJobRecord }> {
    const checkDone = (): BackgroundJobRecord | null => {
      if (targetJobId) {
        const rec = this.jobs.get(targetJobId);
        if (!rec || rec.status !== 'running') return rec ?? null;
        return null;
      }
      for (const rec of this.jobs.values()) {
        if (rec.status !== 'running') return rec;
      }
      return null;
    };

    if (this.disposed) {
      const existing = targetJobId ? this.jobs.get(targetJobId) : checkDone() ?? undefined;
      return {
        interrupted: true,
        job: existing ? structuredClone(existing) : undefined,
      };
    }

    if (targetJobId) {
      const existing = this.jobs.get(targetJobId);
      if (!existing || existing.status !== 'running') {
        return { interrupted: false, job: existing ? structuredClone(existing) : undefined };
      }
      // Self-heal: never block forever if a running job somehow lost its poller.
      this.ensurePollerRunning(targetJobId);
    } else if (!this.hasRunningJobs()) {
      const anyFinished = checkDone();
      return {
        interrupted: false,
        job: anyFinished ? structuredClone(anyFinished) : undefined,
      };
    } else {
      for (const rec of this.jobs.values()) {
        if (rec.status === 'running') {
          this.ensurePollerRunning(rec.jobId);
        }
      }
    }

    let interrupted = false;
    await new Promise<void>((resolve) => {
      const hasTimeout =
        typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        this.waiters.delete(onWake);
      };
      const onWake = (isExternalInterrupt = false) => {
        if (isExternalInterrupt) {
          interrupted = true;
          cleanup();
          resolve();
          return;
        }
        if (targetJobId) {
          const rec = this.jobs.get(targetJobId);
          if (!rec || rec.status !== 'running') {
            cleanup();
            resolve();
          }
        } else {
          cleanup();
          resolve();
        }
      };
      if (hasTimeout) {
        timer = setTimeout(() => {
          cleanup();
          resolve();
        }, timeoutMs);
      }
      (onWake as unknown as { __fn: (ext?: boolean) => void }).__fn = onWake;
      this.waiters.add(onWake);
    });

    const settled = targetJobId ? this.jobs.get(targetJobId) : checkDone() ?? undefined;
    return {
      interrupted,
      job: settled ? structuredClone(settled) : undefined,
    };
  }

  notifyExternalActivity(): void {
    for (const w of Array.from(this.waiters)) {
      const fn = (w as unknown as { __fn?: (ext?: boolean) => void }).__fn;
      if (fn) fn(true);
      else w();
    }
  }

  registerStartedJob(input: {
    jobId: string;
    sessionId: string;
    workspaceId: string;
    commandLine: string;
    initialStdout?: string;
    initialStderr?: string;
    stdoutCursor?: number;
    stderrCursor?: number;
    initialDurationMs?: number;
    totalStdoutBytes?: number;
    totalStderrBytes?: number;
    pid?: number | null;
    folderLabel?: string | null;
  }): BackgroundJobRecord {
    const now = Date.now();
    const initialDurationMs =
      typeof input.initialDurationMs === 'number' &&
      Number.isFinite(input.initialDurationMs) &&
      input.initialDurationMs > 0
        ? Math.floor(input.initialDurationMs)
        : 0;
    const initialStdout = (input.initialStdout ?? '').slice(-12_288);
    const initialStderr = (input.initialStderr ?? '').slice(-12_288);
    const stdoutCursor = Number(input.stdoutCursor ?? 0);
    const stderrCursor = Number(input.stderrCursor ?? 0);
    const hasInitialOutput = initialStdout.length > 0 || initialStderr.length > 0;
    const totalStdoutBytes =
      typeof input.totalStdoutBytes === 'number' && Number.isFinite(input.totalStdoutBytes)
        ? Math.max(0, Math.floor(input.totalStdoutBytes))
        : Math.max(stdoutCursor, initialStdout.length);
    const totalStderrBytes =
      typeof input.totalStderrBytes === 'number' && Number.isFinite(input.totalStderrBytes)
        ? Math.max(0, Math.floor(input.totalStderrBytes))
        : Math.max(stderrCursor, initialStderr.length);

    const record: BackgroundJobRecord = {
      jobId: input.jobId,
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      commandLine: input.commandLine,
      status: this.disposed ? 'stopped' : 'running',
      exitCode: null,
      startedAtMs: now - initialDurationMs,
      durationMs: initialDurationMs,
      stdout: initialStdout,
      stderr: initialStderr,
      stdoutCursor,
      stderrCursor,
      folderLabel: input.folderLabel ?? null,
      pid: typeof input.pid === 'number' ? input.pid : null,
      totalStdoutBytes,
      totalStderrBytes,
      lastPolledAtMs: initialDurationMs > 0 ? now : undefined,
      lastOutputAtMs: hasInitialOutput ? now : undefined,
      pollCount: 0,
      statusMessage: this.disposed ? '后台任务管理器已释放' : null,
    };
    this.jobs.set(record.jobId, record);
    this.callbacks.onUpdate(this.getJobs());

    if (!this.disposed) {
      this.ensurePollerRunning(record.jobId);
    }
    return { ...record };
  }

  markStopped(jobId: string, reason = '已手动终止'): void {
    const rec = this.jobs.get(jobId);
    if (rec && rec.status === 'running') {
      rec.status = 'stopped';
      rec.durationMs = Math.max(rec.durationMs, Date.now() - rec.startedAtMs);
      rec.statusMessage = reason;
      this.activePollers.delete(jobId);
      this.callbacks.onUpdate(this.getJobs());
      this.wakeCompletionWaiters();
    }
  }

  /**
   * Stops all currently running jobs in this reactor without permanently disabling future
   * jobs registered after the user resumes or continues the conversation.
   */
  async stopAll(): Promise<void> {
    this.generation += 1;
    const running = Array.from(this.jobs.values()).filter((j) => j.status === 'running');
    this.activePollers.clear();
    const now = Date.now();
    await Promise.all(
      running.map(async (j) => {
        j.status = 'stopped';
        j.durationMs = Math.max(j.durationMs, now - j.startedAtMs);
        j.statusMessage = '任务已停止';
        await this.host
          .stopJob({
            sessionId: j.sessionId,
            workspaceId: j.workspaceId,
            jobId: j.jobId,
          })
          .catch(() => undefined);
      }),
    );
    this.callbacks.onUpdate(this.getJobs());
    this.notifyExternalActivity();
  }

  /**
   * Permanently disposes this reactor (only for AgentRuntime teardown).
   */
  async dispose(): Promise<void> {
    this.disposed = true;
    await this.stopAll();
  }

  reset(): void {
    this.generation += 1;
    this.disposed = false;
    this.activePollers.clear();
    this.jobs.clear();
    this.notifyExternalActivity();
    this.waiters.clear();
  }

  private wakeCompletionWaiters(): void {
    for (const w of Array.from(this.waiters)) {
      w();
    }
  }

  private async monitorLoop(jobId: string, gen: number): Promise<void> {
    let consecutiveTransientTimeouts = 0;
    const maxTransientTimeouts = 5;

    try {
      while (!this.disposed && gen === this.generation && this.activePollers.has(jobId)) {
        const rec = this.jobs.get(jobId);
        if (!rec || rec.status !== 'running') {
          return;
        }

        try {
          const polled = await this.host.pollJob({
            sessionId: rec.sessionId,
            workspaceId: rec.workspaceId,
            jobId: rec.jobId,
            stdoutCursor: rec.stdoutCursor,
            stderrCursor: rec.stderrCursor,
            waitMs: Math.min(this.pollIntervalMs, 1000),
          });
          consecutiveTransientTimeouts = 0;

          if (this.disposed || gen !== this.generation || !this.activePollers.has(jobId)) return;

          const now = Date.now();
          let gotNewOutput = false;
          if (typeof polled.stdout === 'string' && polled.stdout.length > 0) {
            rec.stdout = (rec.stdout + polled.stdout).slice(-12_288);
            gotNewOutput = true;
          }
          if (typeof polled.stderr === 'string' && polled.stderr.length > 0) {
            rec.stderr = (rec.stderr + polled.stderr).slice(-12_288);
            gotNewOutput = true;
          }
          rec.stdoutCursor = Number(polled.stdoutCursor ?? rec.stdoutCursor);
          rec.stderrCursor = Number(polled.stderrCursor ?? rec.stderrCursor);
          rec.durationMs =
            typeof polled.durationMs === 'number'
              ? polled.durationMs
              : Math.max(rec.durationMs, now - rec.startedAtMs);
          rec.lastPolledAtMs = now;
          rec.pollCount = (rec.pollCount ?? 0) + 1;
          rec.statusMessage = null;
          if (typeof polled.pid === 'number') {
            rec.pid = polled.pid;
          }
          if (typeof polled.totalStdoutBytes === 'number') {
            rec.totalStdoutBytes = polled.totalStdoutBytes;
          } else {
            rec.totalStdoutBytes = Math.max(rec.totalStdoutBytes ?? 0, rec.stdoutCursor);
          }
          if (typeof polled.totalStderrBytes === 'number') {
            rec.totalStderrBytes = polled.totalStderrBytes;
          } else {
            rec.totalStderrBytes = Math.max(rec.totalStderrBytes ?? 0, rec.stderrCursor);
          }
          if (gotNewOutput) {
            rec.lastOutputAtMs = now;
          } else if (typeof polled.lastOutputAgeMs === 'number' && Number.isFinite(polled.lastOutputAgeMs)) {
            rec.lastOutputAtMs = Math.max(rec.startedAtMs, now - Math.max(0, polled.lastOutputAgeMs));
          }

          if (polled.running !== true) {
            const exitCode = typeof polled.exitCode === 'number' ? polled.exitCode : -1;
            rec.exitCode = exitCode;
            rec.status = exitCode === 0 ? 'completed' : 'failed';
            if (typeof polled.uiStdout === 'string' && polled.uiStdout.length > 0) {
              rec.stdout = polled.uiStdout;
            }
            if (typeof polled.uiStderr === 'string' && polled.uiStderr.length > 0) {
              rec.stderr = polled.uiStderr;
            }
            const comp = polled.compaction as
              | { savedPercent?: number; rtkUsed?: boolean }
              | undefined;
            if (comp && (comp.rtkUsed || (comp.savedPercent ?? 0) > 0)) {
              rec.compactionLabel = [
                comp.rtkUsed ? 'RTK' : '',
                (comp.savedPercent ?? 0) > 0 ? `省流 ${comp.savedPercent}%` : '',
              ]
                .filter(Boolean)
                .join(' · ');
            }

            this.activePollers.delete(jobId);
            this.callbacks.onUpdate(this.getJobs());

            const aiOut =
              typeof polled.finalStdout === 'string' ? polled.finalStdout : rec.stdout.slice(-2400);
            const aiErr =
              typeof polled.finalStderr === 'string' ? polled.finalStderr : rec.stderr.slice(-2400);

            const tailOutput =
              [aiOut ? `STDOUT:\n${aiOut}` : '', aiErr ? `STDERR:\n${aiErr}` : '']
                .filter(Boolean)
                .join('\n') || '(无输出)';

            const notification = [
              `<background_job_completed jobId="${rec.jobId}" command=${JSON.stringify(rec.commandLine)} exitCode="${exitCode}" durationMs="${rec.durationMs}">`,
              tailOutput,
              `</background_job_completed>`,
            ].join('\n');

            this.callbacks.onJobCompleted(structuredClone(rec), notification, polled.testStatus);
            this.wakeCompletionWaiters();
            return;
          }

          this.callbacks.onUpdate(this.getJobs());
        } catch (err) {
          if (this.disposed || gen !== this.generation || !this.activePollers.has(jobId)) return;
          const errCode = (err as { code?: unknown } | null)?.code;
          const errMsg = err instanceof Error ? err.message : String(err);
          rec.durationMs = Math.max(rec.durationMs, Date.now() - rec.startedAtMs);
          if (
            errCode === 'TIMEOUT' &&
            consecutiveTransientTimeouts < maxTransientTimeouts
          ) {
            consecutiveTransientTimeouts += 1;
            rec.statusMessage = `主机轮询超时，自动重试 (${consecutiveTransientTimeouts}/${maxTransientTimeouts})...`;
            this.callbacks.onUpdate(this.getJobs());
            await new Promise((r) => setTimeout(r, this.pollIntervalMs));
            continue;
          }
          rec.status = 'failed';
          rec.statusMessage = errMsg;
          rec.stderr = `${rec.stderr}\n${errMsg}`.trim();
          this.activePollers.delete(jobId);
          this.callbacks.onUpdate(this.getJobs());
          this.callbacks.onJobCompleted(
            structuredClone(rec),
            `<background_job_completed jobId="${rec.jobId}" command=${JSON.stringify(rec.commandLine)} exitCode="-1" status="error">\n${rec.stderr.slice(-1200)}\n</background_job_completed>`,
          );
          this.wakeCompletionWaiters();
          return;
        }

        await new Promise((r) => setTimeout(r, this.pollIntervalMs));
      }
    } finally {
      if (this.generation === gen) {
        this.activePollers.delete(jobId);
      }
    }
  }
}
