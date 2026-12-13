import { PlatformAdapter } from '../adapter/common/types';
import {
  MAX_WORKER_CONCURRENCY,
  MIN_WORKER_CONCURRENCY,
  WebModelPlatform,
} from '../storage/preferences';
import { DEFAULT_WORKER_CONCURRENCY } from './roles';

export interface WorkerAcquireContext {
  platform?: WebModelPlatform;
  ownerTabId?: number;
  /** Optional explicit URL when recovering a closed Dock conversation tab by its saved conversation URL. */
  resumeUrl?: string;
}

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
  acquire(subagentId: string, context?: WorkerAcquireContext): Promise<WorkerLease>;
  reacquireParked?(slotId: string): Promise<WorkerLease | null>;
  getStatus(): WorkerPoolStatus;
  setMaxConcurrency(limit: number): void;
  degradeToSerial(): void;
  disposeAll(): Promise<void>;
}

/**
 * Bounded concurrency worker pool (`MAX_CONCURRENCY = 3` by default, configurable `1..16`, inspired by Pi Agent & codex-rs ResidencySlot).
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
    private readonly createSlot: (
      slotId: string,
      subagentId: string,
      context?: WorkerAcquireContext,
    ) => Promise<{
      tabId: number;
      adapter: PlatformAdapter;
      destroy: () => Promise<void>;
    }>,
    initialMaxConcurrency = DEFAULT_WORKER_CONCURRENCY,
    private readonly onStatusChange?: (status: WorkerPoolStatus) => void,
  ) {
    this.maxConcurrency = Math.max(
      MIN_WORKER_CONCURRENCY,
      Math.min(MAX_WORKER_CONCURRENCY, Math.round(initialMaxConcurrency)),
    );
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
    this.maxConcurrency = Math.max(
      MIN_WORKER_CONCURRENCY,
      Math.min(MAX_WORKER_CONCURRENCY, Math.round(limit)),
    );
    this.pumpQueue();
    this.emitStatus();
  }

  degradeToSerial(): void {
    if (!this.degradedSerial) {
      this.degradedSerial = true;
      this.emitStatus();
    }
  }

  async acquire(subagentId: string, context?: WorkerAcquireContext): Promise<WorkerLease> {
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
      const created = await this.createSlot(slotId, subagentId, context);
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

  async reacquireParked(slotId: string): Promise<WorkerLease | null> {
    if (!this.parkedSlots.has(slotId)) {
      return null;
    }
    if (this.activeCount >= this.effectiveLimit) {
      await new Promise<void>((resolve) => {
        this.waitQueue.push(resolve);
        this.emitStatus();
      });
    }
    const slot = this.parkedSlots.get(slotId);
    if (!slot) {
      this.pumpQueue();
      return null;
    }
    this.parkedSlots.delete(slotId);
    this.activeCount += 1;
    this.liveSlots.set(slot.slotId, slot);
    this.emitStatus();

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

/**
 * Per-task scoped view over a shared `WorkerTabPool`.
 * Shares the global concurrency semaphore across simultaneous root tasks, attaches the owning
 * root task's `platform` / `ownerTabId` when acquiring worker tabs, and ensures `disposeAll()`
 * ONLY tears down leases acquired by this root task without disrupting sibling tasks.
 */
export class ScopedWorkerTabPool implements WorkerTabPool {
  private readonly ownedLeases = new Set<WorkerLease>();

  constructor(
    private readonly sharedPool: WorkerTabPool,
    private readonly resolveContext: () => WorkerAcquireContext,
  ) {}

  async acquire(subagentId: string, context?: WorkerAcquireContext): Promise<WorkerLease> {
    const merged: WorkerAcquireContext = {
      ...this.resolveContext(),
      ...context,
    };
    const inner = await this.sharedPool.acquire(subagentId, merged);
    const wrapped: WorkerLease = {
      slotId: inner.slotId,
      tabId: inner.tabId,
      adapter: inner.adapter,
      release: async (keepTabForFollowup = true) => {
        await inner.release(keepTabForFollowup);
        if (!keepTabForFollowup) {
          this.ownedLeases.delete(wrapped);
        }
      },
      destroyTab: async () => {
        this.ownedLeases.delete(wrapped);
        await inner.destroyTab();
      },
    };
    this.ownedLeases.add(wrapped);
    return wrapped;
  }

  getStatus(): WorkerPoolStatus {
    return this.sharedPool.getStatus();
  }

  setMaxConcurrency(limit: number): void {
    this.sharedPool.setMaxConcurrency(limit);
  }

  degradeToSerial(): void {
    this.sharedPool.degradeToSerial();
  }

  async disposeAll(): Promise<void> {
    const mine = Array.from(this.ownedLeases);
    this.ownedLeases.clear();
    await Promise.all(
      mine.map(async (lease) => {
        await lease.release(false).catch(() => undefined);
        await lease.destroyTab().catch(() => undefined);
      }),
    );
  }
}
