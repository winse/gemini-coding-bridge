import { ToolClient } from '../native/client';
import { BackgroundJobRecord } from '../storage/indexeddb';

export interface JobReactorCallbacks {
  onUpdate(jobs: BackgroundJobRecord[]): void;
  onJobCompleted(job: BackgroundJobRecord, formattedNotification: string): void;
}

/**
 * Non-blocking Background Job Reactor (Phase 2).
 * Allows the Root Agent (or Subagents) to launch slow builds, test suites, or 3rd-party CLI commands
 * via `start_job` and immediately continue reading/editing other files without head-of-line waiting.
 * Streams incremental stdout/stderr at 800ms intervals into the Workbench inspector, pushes a synthetic
 * `<background_job_completed>` notification upon exit, and wakes any `WAIT_JOBS` suspension immediately
 * with zero wasted LLM polling rounds.
 */
export class BackgroundJobReactor {
  private readonly jobs = new Map<string, BackgroundJobRecord>();
  private readonly activePollers = new Set<string>();
  private readonly waiters = new Set<() => void>();
  private disposed = false;

  constructor(
    private readonly host: ToolClient,
    private readonly callbacks: JobReactorCallbacks,
    private readonly pollIntervalMs = 800,
  ) {}

  getJobs(): BackgroundJobRecord[] {
    return Array.from(this.jobs.values());
  }

  getJob(jobId: string): BackgroundJobRecord | undefined {
    return this.jobs.get(jobId);
  }

  hasRunningJobs(): boolean {
    for (const j of this.jobs.values()) {
      if (j.status === 'running') return true;
    }
    return false;
  }

  /**
   * Suspends locally (zero LLM polling turns) until:
   * - `targetJobId` (if specified) finishes, OR
   * - ANY running background job finishes (if `targetJobId` omitted), OR
   * - external user steering / stop interrupts via `notifyExternalActivity()`, OR
   * - `timeoutMs` elapses.
   */
  async waitForJobOrActivity(
    targetJobId?: string,
    timeoutMs = 180_000,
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

    if (targetJobId) {
      const existing = this.jobs.get(targetJobId);
      if (existing && existing.status !== 'running') {
        return { interrupted: false, job: structuredClone(existing) };
      }
    } else if (!this.hasRunningJobs()) {
      const anyFinished = checkDone();
      return {
        interrupted: false,
        job: anyFinished ? structuredClone(anyFinished) : undefined,
      };
    }

    let interrupted = false;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(onWake);
        resolve();
      }, timeoutMs);
      const onWake = (isExternalInterrupt = false) => {
        if (isExternalInterrupt) {
          interrupted = true;
          clearTimeout(timer);
          this.waiters.delete(onWake);
          resolve();
          return;
        }
        if (targetJobId) {
          const rec = this.jobs.get(targetJobId);
          if (!rec || rec.status !== 'running') {
            clearTimeout(timer);
            this.waiters.delete(onWake);
            resolve();
          }
        } else {
          clearTimeout(timer);
          this.waiters.delete(onWake);
          resolve();
        }
      };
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
  }): BackgroundJobRecord {
    const record: BackgroundJobRecord = {
      jobId: input.jobId,
      sessionId: input.sessionId,
      workspaceId: input.workspaceId,
      commandLine: input.commandLine,
      status: 'running',
      exitCode: null,
      startedAtMs: Date.now(),
      durationMs: 0,
      stdout: input.initialStdout ?? '',
      stderr: input.initialStderr ?? '',
      stdoutCursor: input.stdoutCursor ?? 0,
      stderrCursor: input.stderrCursor ?? 0,
    };
    this.jobs.set(record.jobId, record);
    this.callbacks.onUpdate(this.getJobs());

    if (!this.activePollers.has(record.jobId)) {
      this.activePollers.add(record.jobId);
      void this.monitorLoop(record.jobId);
    }
    return record;
  }

  markStopped(jobId: string): void {
    const rec = this.jobs.get(jobId);
    if (rec && rec.status === 'running') {
      rec.status = 'stopped';
      rec.durationMs = Date.now() - rec.startedAtMs;
      this.activePollers.delete(jobId);
      this.callbacks.onUpdate(this.getJobs());
      this.wakeCompletionWaiters();
    }
  }

  async stopAll(): Promise<void> {
    this.disposed = true;
    const running = Array.from(this.jobs.values()).filter((j) => j.status === 'running');
    this.activePollers.clear();
    await Promise.all(
      running.map(async (j) => {
        j.status = 'stopped';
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

  reset(): void {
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

  private async monitorLoop(jobId: string): Promise<void> {
    while (!this.disposed && this.activePollers.has(jobId)) {
      const rec = this.jobs.get(jobId);
      if (!rec || rec.status !== 'running') {
        this.activePollers.delete(jobId);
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

        if (this.disposed || !this.activePollers.has(jobId)) return;

        if (typeof polled.stdout === 'string' && polled.stdout.length > 0) {
          rec.stdout = (rec.stdout + polled.stdout).slice(-12_288);
        }
        if (typeof polled.stderr === 'string' && polled.stderr.length > 0) {
          rec.stderr = (rec.stderr + polled.stderr).slice(-12_288);
        }
        rec.stdoutCursor = Number(polled.stdoutCursor ?? rec.stdoutCursor);
        rec.stderrCursor = Number(polled.stderrCursor ?? rec.stderrCursor);
        rec.durationMs =
          typeof polled.durationMs === 'number' ? polled.durationMs : Date.now() - rec.startedAtMs;

        if (polled.running !== true) {
          const exitCode = typeof polled.exitCode === 'number' ? polled.exitCode : -1;
          rec.exitCode = exitCode;
          rec.status = exitCode === 0 ? 'completed' : 'failed';
          this.activePollers.delete(jobId);
          this.callbacks.onUpdate(this.getJobs());

          const tailOutput =
            [
              rec.stdout ? `STDOUT:\n${rec.stdout.slice(-2400)}` : '',
              rec.stderr ? `STDERR:\n${rec.stderr.slice(-2400)}` : '',
            ]
              .filter(Boolean)
              .join('\n') || '(无输出)';

          const notification = [
            `<background_job_completed jobId="${rec.jobId}" command=${JSON.stringify(rec.commandLine)} exitCode="${exitCode}" durationMs="${rec.durationMs}">`,
            tailOutput,
            `</background_job_completed>`,
          ].join('\n');

          this.callbacks.onJobCompleted(rec, notification);
          this.wakeCompletionWaiters();
          return;
        }

        this.callbacks.onUpdate(this.getJobs());
      } catch (err) {
        rec.status = 'failed';
        rec.stderr = `${rec.stderr}\n${err instanceof Error ? err.message : String(err)}`.trim();
        this.activePollers.delete(jobId);
        this.callbacks.onUpdate(this.getJobs());
        this.callbacks.onJobCompleted(
          rec,
          `<background_job_completed jobId="${rec.jobId}" command=${JSON.stringify(rec.commandLine)} exitCode="-1" status="error">\n${rec.stderr.slice(-1200)}\n</background_job_completed>`,
        );
        this.wakeCompletionWaiters();
        return;
      }

      await new Promise((r) => setTimeout(r, this.pollIntervalMs));
    }
  }
}
