import {
  extractModelShortNameFromOption,
  isAutoModelLabel,
  normalizeModelPickerHierarchy,
  resolveModelDisplayLabel,
} from '../adapter/common/model-picker-labels';
import { THINKING_LEVEL_TRIGGER_RE } from '../adapter/common/model-picker-shared';
import type { ModelPickerOptionInfo, ModelPickerSnapshot } from '../runtime-messages';
import type { WorkerTabPool } from './tab-pool';

export interface DockModelCatalog {
  source: 'live' | 'cached' | 'unavailable' | 'probe';
  currentModel?: string;
  models: Array<{ name: string; primaryLabel: string; auto: boolean }>;
  levels: Array<{ label: string; submenuParent: string }>;
}

export function geminiCatalog(
  options: ModelPickerOptionInfo[],
  source: DockModelCatalog['source'],
  currentLabel?: string | null,
): DockModelCatalog {
  const catalog: DockModelCatalog = { source, models: [], levels: [] };
  for (const item of normalizeModelPickerHierarchy(options, null)) {
    const { label, submenuParent } = item;
    if (submenuParent) {
      if (
        THINKING_LEVEL_TRIGGER_RE.test(submenuParent) &&
        !catalog.levels.some((l) => l.label.toLowerCase() === label.toLowerCase())
      ) {
        catalog.levels.push({ label, submenuParent });
      }
    } else if (!THINKING_LEVEL_TRIGGER_RE.test(label)) {
      const name = extractModelShortNameFromOption(item);
      if (!name || catalog.models.some((m) => m.name.toLowerCase() === name.toLowerCase())) continue;
      catalog.models.push({ name, primaryLabel: label, auto: isAutoModelLabel(name) });
    }
  }
  // Only a live trigger can identify the page default. A cached menu may belong
  // to a different tab or account.
  if (source === 'live' && currentLabel) {
    const current = resolveModelDisplayLabel(currentLabel, options).modelName.toLowerCase();
    const match = catalog.models.find((m) => m.name.toLowerCase() === current);
    if (match) catalog.currentModel = match.name;
  }
  return catalog;
}

// Never open a menu on a user's foreground tab or borrow a parked conversation.
// Coalesce simultaneous ACP sessions and keep only a short-lived successful read.
export function createDockModelDiscovery(
  pool: WorkerTabPool,
  inspect: (tabId: number) => Promise<ModelPickerSnapshot | undefined>,
  cached: () => Promise<ModelPickerOptionInfo[]>,
): () => Promise<DockModelCatalog> {
  let recent: { at: number; catalog: DockModelCatalog } | undefined;
  let pending: Promise<DockModelCatalog | undefined> | undefined;
  async function readLive() {
    const status = pool.getStatus();
    if (status.activeWorkers >= status.maxConcurrency || status.queuedTasks) return;
    const lease = await pool.acquire('dock-model-picker', { platform: 'gemini' });
    try {
      const snapshot = await withDeadline(inspect(lease.tabId), 4000);
      if (!snapshot || snapshot.readOnly || snapshot.triggerDisabled) return;
      const catalog = geminiCatalog(snapshot.options, 'live', snapshot.currentLabel);
      if (catalog.models.length) {
        recent = { at: Date.now(), catalog };
        return catalog;
      }
    } finally {
      await lease.release(false);
    }
  }
  return async () => {
    if (recent && Date.now() - recent.at < 60_000) return recent.catalog;
    pending ??= readLive()
      .catch(() => undefined)
      .finally(() => { pending = undefined; });
    const live = await withDeadline(pending, 4500);
    if (live) return live;
    const options = await cached().catch(() => []);
    return geminiCatalog(options, options.length ? 'cached' : 'unavailable');
  };
}

async function withDeadline<T>(task: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      task,
      new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
