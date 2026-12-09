import { ComposerImageAttachment } from '../runtime-messages';
import { ComposerImagePrewarmState } from './composer-images';

export interface PrewarmTargetContext {
  tabId: number | null;
  conversationKey: string | null;
  activeRun: boolean;
}

export interface PrewarmPageBridge {
  attachImages(
    tabId: number,
    images: ComposerImageAttachment[],
    opts: { preserveFocus: boolean; uploadSettleTimeoutMs?: number },
  ): Promise<{
    ok: boolean;
    attachedCount?: number;
    previewCount?: number;
    previewDelta?: number;
    error?: string;
  } | null>;
  inspectAttachedImages(
    tabId: number,
    opts?: { waitForSettleMs?: number },
  ): Promise<{ ok: boolean; previewCount?: number; busy?: boolean } | null>;
  removeAttachedImages(
    tabId: number,
    opts: {
      removeAll?: boolean;
      names?: string[];
      indices?: number[];
      count?: number;
      preserveFocus?: boolean;
    },
  ): Promise<{ ok: boolean; removedCount?: number; remainingCount?: number } | null>;
}

export interface ComposerImagePrewarmerOptions {
  bridge: PrewarmPageBridge;
  getContext: () => PrewarmTargetContext;
  getPendingImages: () => ComposerImageAttachment[];
  onStateChange?: (imageId: string, state: ComposerImagePrewarmState, detail?: string) => void;
}

export interface ComposerImagePrewarmer {
  handleImagesAdded(added: ComposerImageAttachment[]): void;
  handleImageRemoved(removed: ComposerImageAttachment, removedIndex: number): void;
  handleImagesCleared(cleared: ComposerImageAttachment[]): void;
  handleContextChanged(next?: PrewarmTargetContext): void;
  prepareImagesForSubmit(pending: ComposerImageAttachment[]): Promise<void>;
  markSubmitted(submitted: ComposerImageAttachment[]): void;
  isPrewarmed(imageId: string): boolean;
  waitForIdle(): Promise<void>;
}

interface PrewarmedRecord {
  imageId: string;
  name: string;
  tabId: number;
  contextKey: string;
  observedPreview: boolean;
}

function buildContextKey(tabId: number, conversationKey: string | null): string {
  return `${tabId}::${conversationKey ?? ''}`;
}

export function createComposerImagePrewarmer(
  options: ComposerImagePrewarmerOptions,
): ComposerImagePrewarmer {
  const { bridge, getContext, getPendingImages, onStateChange } = options;

  const prewarmedById = new Map<string, PrewarmedRecord>();
  const queuedOrInFlightIds = new Set<string>();
  const canceledIds = new Set<string>();
  let activeContextKey: string | null = null;
  let opChain: Promise<void> = Promise.resolve();

  const setState = (imageId: string, state: ComposerImagePrewarmState, detail?: string) => {
    onStateChange?.(imageId, state, detail);
  };

  const enqueueOp = (fn: () => Promise<void>): Promise<void> => {
    const next = opChain.then(fn, fn);
    opChain = next.catch(() => undefined);
    return next;
  };

  const isStillPendingInComposer = (imageId: string): boolean => {
    return getPendingImages().some((item) => item.id === imageId);
  };

  const getPrewarmedOrderIndex = (imageId: string, contextKey: string): number => {
    let idx = 0;
    for (const rec of prewarmedById.values()) {
      if (rec.contextKey !== contextKey) continue;
      if (rec.imageId === imageId) return idx;
      idx += 1;
    }
    return -1;
  };

  const schedulePrewarmForImages = (targets: ComposerImageAttachment[]): void => {
    const ctx = getContext();
    if (ctx.tabId === null || ctx.activeRun) {
      return;
    }
    const targetTabId = ctx.tabId;
    const targetContextKey = buildContextKey(targetTabId, ctx.conversationKey);
    activeContextKey = targetContextKey;

    const toQueue = targets.filter((img) => {
      if (canceledIds.has(img.id)) return false;
      const existing = prewarmedById.get(img.id);
      if (existing && existing.contextKey === targetContextKey) return false;
      if (queuedOrInFlightIds.has(img.id)) return false;
      return true;
    });

    if (toQueue.length === 0) return;

    for (const img of toQueue) {
      queuedOrInFlightIds.add(img.id);
      setState(img.id, 'prewarming');
    }

    for (const img of toQueue) {
      void enqueueOp(async () => {
        try {
          if (canceledIds.has(img.id) || !isStillPendingInComposer(img.id)) {
            return;
          }
          const liveCtx = getContext();
          if (liveCtx.tabId === null || liveCtx.activeRun) {
            setState(img.id, 'idle');
            return;
          }
          const liveKey = buildContextKey(liveCtx.tabId, liveCtx.conversationKey);
          const already = prewarmedById.get(img.id);
          if (already && already.contextKey === liveKey) {
            setState(img.id, 'ready');
            return;
          }

          const resp = await bridge
            .attachImages(liveCtx.tabId, [img], {
              preserveFocus: true,
              uploadSettleTimeoutMs: 12_000,
            })
            .catch(() => null);

          if (resp?.ok && (resp.attachedCount ?? 1) > 0) {
            if (canceledIds.has(img.id) || !isStillPendingInComposer(img.id)) {
              await bridge
                .removeAttachedImages(liveCtx.tabId, {
                  names: [img.name],
                  count: 1,
                  preserveFocus: true,
                })
                .catch(() => null);
              return;
            }

            const postCtx = getContext();
            const postKey =
              postCtx.tabId !== null
                ? buildContextKey(postCtx.tabId, postCtx.conversationKey)
                : null;
            if (postKey !== liveKey) {
              setState(img.id, 'idle');
              return;
            }

            prewarmedById.set(img.id, {
              imageId: img.id,
              name: img.name,
              tabId: liveCtx.tabId,
              contextKey: liveKey,
              observedPreview: (resp.previewDelta ?? 0) > 0,
            });
            setState(img.id, 'ready');
          } else {
            setState(img.id, 'failed', resp?.error);
          }
        } catch {
          setState(img.id, 'failed');
        } finally {
          queuedOrInFlightIds.delete(img.id);
        }
      });
    }
  };

  return {
    handleImagesAdded(added: ComposerImageAttachment[]) {
      if (!added || added.length === 0) return;
      for (const img of added) {
        canceledIds.delete(img.id);
      }
      schedulePrewarmForImages(added);
    },

    handleImageRemoved(removed: ComposerImageAttachment, removedIndex: number) {
      canceledIds.add(removed.id);
      const rec = prewarmedById.get(removed.id);
      if (!rec) return;

      const ctx = getContext();
      const currentKey =
        ctx.tabId !== null ? buildContextKey(ctx.tabId, ctx.conversationKey) : null;
      const orderIdx = getPrewarmedOrderIndex(removed.id, rec.contextKey);
      prewarmedById.delete(removed.id);

      if (currentKey === rec.contextKey && ctx.tabId !== null) {
        const targetTabId = ctx.tabId;
        const idxToUse = orderIdx >= 0 ? orderIdx : removedIndex;
        void enqueueOp(async () => {
          await bridge
            .removeAttachedImages(targetTabId, {
              names: [rec.name],
              indices: idxToUse >= 0 ? [idxToUse] : undefined,
              count: 1,
              preserveFocus: true,
            })
            .catch(() => null);
        });
      }
    },

    handleImagesCleared(cleared: ComposerImageAttachment[]) {
      if (!cleared || cleared.length === 0) return;
      const ctx = getContext();
      const currentKey =
        ctx.tabId !== null ? buildContextKey(ctx.tabId, ctx.conversationKey) : null;

      let hadPrewarmedInCurrentContext = false;
      for (const img of cleared) {
        canceledIds.add(img.id);
        const rec = prewarmedById.get(img.id);
        if (rec) {
          if (currentKey && rec.contextKey === currentKey) {
            hadPrewarmedInCurrentContext = true;
          }
          prewarmedById.delete(img.id);
        }
      }

      if (hadPrewarmedInCurrentContext && ctx.tabId !== null) {
        const targetTabId = ctx.tabId;
        void enqueueOp(async () => {
          await bridge
            .removeAttachedImages(targetTabId, {
              removeAll: true,
              preserveFocus: true,
            })
            .catch(() => null);
        });
      }
    },

    handleContextChanged(next?: PrewarmTargetContext) {
      const ctx = next ?? getContext();
      const nextKey =
        ctx.tabId !== null ? buildContextKey(ctx.tabId, ctx.conversationKey) : null;

      if (nextKey !== activeContextKey) {
        activeContextKey = nextKey;
        for (const [id, rec] of prewarmedById.entries()) {
          if (rec.contextKey !== nextKey) {
            prewarmedById.delete(id);
            setState(id, 'idle');
          }
        }
      }

      if (ctx.tabId !== null && !ctx.activeRun) {
        const pending = getPendingImages();
        if (pending.length > 0) {
          schedulePrewarmForImages(pending);
        }
      }
    },

    async prepareImagesForSubmit(pending: ComposerImageAttachment[]): Promise<void> {
      if (!pending || pending.length === 0) return;
      const ctx = getContext();
      if (ctx.tabId === null) return;
      const targetTabId = ctx.tabId;
      const currentKey = buildContextKey(targetTabId, ctx.conversationKey);

      await opChain;

      const prewarmedForCurrent: ComposerImageAttachment[] = [];
      let missing: ComposerImageAttachment[] = [];
      for (const img of pending) {
        const rec = prewarmedById.get(img.id);
        if (rec && rec.contextKey === currentKey) {
          prewarmedForCurrent.push(img);
        } else {
          missing.push(img);
        }
      }

      if (prewarmedForCurrent.length > 0) {
        const expectedObservableCount = prewarmedForCurrent.filter(
          (img) => prewarmedById.get(img.id)?.observedPreview,
        ).length;
        const inspected = await bridge
          .inspectAttachedImages(targetTabId, { waitForSettleMs: 6000 })
          .catch(() => null);

        if (
          expectedObservableCount > 0 &&
          inspected?.ok &&
          typeof inspected.previewCount === 'number' &&
          inspected.previewCount < expectedObservableCount
        ) {
          if (inspected.previewCount > 0) {
            await bridge
              .removeAttachedImages(targetTabId, { removeAll: true, preserveFocus: false })
              .catch(() => null);
          }
          for (const img of prewarmedForCurrent) {
            prewarmedById.delete(img.id);
          }
          missing = [...pending];
        }
      }

      if (missing.length === 0) {
        return;
      }

      const resp = await bridge
        .attachImages(targetTabId, missing, {
          preserveFocus: false,
          uploadSettleTimeoutMs: 6000,
        })
        .catch(() => null);
      if (resp && resp.ok === false) {
        throw new Error(resp.error ?? '图片上传到左侧页面失败');
      }

      if (!resp || resp.ok) {
        const sawPreview = (resp?.previewDelta ?? 0) > 0;
        for (const img of missing) {
          prewarmedById.set(img.id, {
            imageId: img.id,
            name: img.name,
            tabId: targetTabId,
            contextKey: currentKey,
            observedPreview: sawPreview,
          });
          setState(img.id, 'ready');
        }
      }
    },

    markSubmitted(submitted: ComposerImageAttachment[]) {
      if (!submitted || submitted.length === 0) return;
      for (const img of submitted) {
        prewarmedById.delete(img.id);
        canceledIds.delete(img.id);
      }
    },

    isPrewarmed(imageId: string): boolean {
      const ctx = getContext();
      if (ctx.tabId === null) return false;
      const rec = prewarmedById.get(imageId);
      return Boolean(rec && rec.contextKey === buildContextKey(ctx.tabId, ctx.conversationKey));
    },

    waitForIdle(): Promise<void> {
      return opChain;
    },
  };
}
