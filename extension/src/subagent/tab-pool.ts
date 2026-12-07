import { PlatformAdapter } from '../adapter/types';
import { DEFAULT_WORKER_CONCURRENCY } from './roles';

export interface WorkerLease {
  slotId: string;
  tabId: number;
  adapter: PlatformAdapter;
  /**
   * Releases the concurrency semaphore slot so queued subagents can immediately start.
   * When `keepTabForFollowup` is true, the underlying worker tab remains parked for
   * multi-turn `followup_subagent` / `@subagent` resumption until `destroyTab()` or `disposeAll()`.
   */
  release(keepTabForFollowup?: boolean): Promise<void>;
  /**
   * Explicitly closes/disposes the underlying worker tab.
   */
  destroyTab(): Promise<void>;
}

export interface WorkerPoolStatus {
  maxConcurrency: number;
  activeWorkers: number;
  queuedTasks: number;
  degradedSerial: boolean;
}

export interface WorkerTabPool {
  acquire(subagentId: string): Promise<WorkerLease>;
  getStatus(): WorkerPoolStatus;
  setMaxConcurrency(limit: number): void;
  degradeToSerial(): void;
  disposeAll(): Promise<void>;
}

/**
 * Bounded concurrency worker pool (`MAX_CONCURRENCY = 3` by default, inspired by Pi Agent & codex-rs ResidencySlot).
 * Supports both real Chrome background Gemini tabs (`createSlot` backed by `chrome.tabs.create({ active: false })`)
 * and deterministic in-memory adapters for automated Vitest tests.
 */
export class ManagedWorkerTabPool implements WorkerTabPool {
  private maxConcurrency: number;
  private activeCount = 0;
  private degradedSerial = false;
  private readonly waitQueue: Array<() => void> = [];
  private readonly liveSlots = new Map<
    string,
    { slotId: string; tabId: number; adapter: PlatformAdapter; destroy: () => Promise<void> }
  >();
  private readonly parkedSlots = new Map<
    string,
    { slotId: string; tabId: number; adapter: PlatformAdapter; destroy: () => Promise<void> }
  >();
  private slotSeq = 0;

  constructor(
    private readonly createSlot: (slotId: string, subagentId: string) => Promise<{
      tabId: number;
      adapter: PlatformAdapter;
      destroy: () => Promise<void>;
    }>,
    initialMaxConcurrency = DEFAULT_WORKER_CONCURRENCY,
    private readonly onStatusChange?: (status: WorkerPoolStatus) => void,
  ) {
    this.maxConcurrency = Math.max(1, Math.min(4, initialMaxConcurrency));
  }

  get effectiveLimit(): number {
    return this.degradedSerial ? 1 : this.maxConcurrency;
  }

  getStatus(): WorkerPoolStatus {
    return {
      maxConcurrency: this.effectiveLimit,
      activeWorkers: this.activeCount,
      queuedTasks: this.waitQueue.length,
      degradedSerial: this.degradedSerial,
    };
  }

  setMaxConcurrency(limit: number): void {
    this.maxConcurrency = Math.max(1, Math.min(4, limit));
    this.pumpQueue();
    this.emitStatus();
  }

  degradeToSerial(): void {
    if (!this.degradedSerial) {
      this.degradedSerial = true;
      this.emitStatus();
    }
  }

  async acquire(subagentId: string): Promise<WorkerLease> {
    if (this.activeCount >= this.effectiveLimit) {
      await new Promise<void>((resolve) => {
        this.waitQueue.push(resolve);
        this.emitStatus();
      });
    }

    this.activeCount += 1;
    this.emitStatus();

    try {
      this.slotSeq += 1;
      const slotId = `worker-${this.slotSeq}`;
      const created = await this.createSlot(slotId, subagentId);
      const slot = {
        slotId,
        tabId: created.tabId,
        adapter: created.adapter,
        destroy: created.destroy,
      };

      this.liveSlots.set(slot.slotId, slot);
      let released = false;
      let destroyed = false;

      const destroyTab = async (): Promise<void> => {
        if (destroyed) return;
        destroyed = true;
        this.liveSlots.delete(slot.slotId);
        this.parkedSlots.delete(slot.slotId);
        await slot.destroy().catch(() => undefined);
      };

      return {
        slotId: slot.slotId,
        tabId: slot.tabId,
        adapter: slot.adapter,
        release: async (keepTabForFollowup = true) => {
          if (released) return;
          released = true;
          this.liveSlots.delete(slot.slotId);
          if (keepTabForFollowup && !destroyed) {
            this.parkedSlots.set(slot.slotId, slot);
          } else {
            await destroyTab();
          }
          this.activeCount = Math.max(0, this.activeCount - 1);
          this.pumpQueue();
          this.emitStatus();
        },
        destroyTab,
      };
    } catch (err) {
      this.activeCount = Math.max(0, this.activeCount - 1);
      this.pumpQueue();
      this.emitStatus();
      throw err;
    }
  }

  async disposeAll(): Promise<void> {
    this.waitQueue.splice(0, this.waitQueue.length);
    const all = [...Array.from(this.liveSlots.values()), ...Array.from(this.parkedSlots.values())];
    this.liveSlots.clear();
    this.parkedSlots.clear();
    this.activeCount = 0;
    await Promise.all(all.map((s) => s.destroy().catch(() => undefined)));
    this.emitStatus();
  }

  private pumpQueue(): void {
    while (this.activeCount < this.effectiveLimit && this.waitQueue.length > 0) {
      const next = this.waitQueue.shift();
      next?.();
    }
  }

  private emitStatus(): void {
    this.onStatusChange?.(this.getStatus());
  }
}
