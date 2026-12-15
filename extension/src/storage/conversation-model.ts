import { getPlatformDescriptor } from '../platform/registry';
import type { PersistedModelSelection, WebModelPlatform } from './preferences';

/**
 * Per-conversation model selection.
 *
 * Model ownership rules:
 *  - Every conversation owns its model. Once a conversation exists, changing the model in another
 *    conversation must never affect it.
 *  - `BridgePreferences.selectedModelByPlatform` is the single GCB-wide model: it always holds the
 *    most recent selection made in any conversation, and is only the *starting* model for brand-new
 *    conversations (`conv:new`).
 *
 * This module stores the per-conversation branch. It is backed by `chrome.storage.local` so both
 * the Workbench UI and the background service worker see the same data (with an in-memory
 * fallback when the extension storage API is unavailable, e.g. unit tests).
 */
const STORAGE_KEY = 'gcb:conversationModels:v1';
const MAX_ENTRIES = 400;

type Store = Record<string, PersistedModelSelection>;

const memoryFallback: Store = {};
let writeQueue: Promise<void> = Promise.resolve();

function storageArea(): chrome.storage.StorageArea | null {
  try {
    return (globalThis as { chrome?: typeof chrome }).chrome?.storage?.local ?? null;
  } catch {
    return null;
  }
}

export function isNewConversationKey(key: string | null | undefined): boolean {
  const k = (key ?? '').trim();
  return !k || k === 'conv:new' || k.endsWith(':conv:new');
}

function keyOf(platform: WebModelPlatform, conversationKey: string): string {
  return `${platform}|${conversationKey.trim()}`;
}

function isValidSelection(v: unknown): v is PersistedModelSelection {
  return Boolean(
    v &&
      typeof v === 'object' &&
      typeof (v as PersistedModelSelection).currentLabel === 'string' &&
      (v as PersistedModelSelection).currentLabel.trim().length > 0,
  );
}

function pruneStore(store: Store): void {
  const keys = Object.keys(store);
  if (keys.length <= MAX_ENTRIES) return;
  keys
    .sort((a, b) => (store[a]?.updatedAtMs ?? 0) - (store[b]?.updatedAtMs ?? 0))
    .slice(0, keys.length - MAX_ENTRIES)
    .forEach((k) => delete store[k]);
}

async function readStoreFromArea(area: chrome.storage.StorageArea): Promise<Store> {
  const raw = (await area.get(STORAGE_KEY))?.[STORAGE_KEY] as Record<string, unknown> | undefined;
  const out: Store = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [k, v] of Object.entries(raw)) {
    if (isValidSelection(v)) out[k] = v;
  }
  return out;
}

function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(task, task);
  writeQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export async function getConversationModel(
  platform: WebModelPlatform,
  conversationKey: string | null | undefined,
): Promise<PersistedModelSelection | undefined> {
  if (!getPlatformDescriptor(platform).capabilities.supportsInteractiveModelPicker || isNewConversationKey(conversationKey)) return undefined;
  const k = keyOf(platform, conversationKey!);
  await writeQueue;
  const area = storageArea();
  if (!area) return memoryFallback[k];
  try {
    // Always read fresh from `chrome.storage.local`: Workbench tabs and the background service
    // worker run in separate JS contexts, so a long-lived in-memory cache would serve stale models
    // after the user switches models in Workbench and cause the background sender to revert them.
    const store = await readStoreFromArea(area);
    return store[k];
  } catch {
    return memoryFallback[k];
  }
}

/** Returns true when a value was written. */
export async function setConversationModel(
  platform: WebModelPlatform,
  conversationKey: string | null | undefined,
  selection: PersistedModelSelection,
  opts?: { onlyIfAbsent?: boolean },
): Promise<boolean> {
  if (!getPlatformDescriptor(platform).capabilities.supportsInteractiveModelPicker || isNewConversationKey(conversationKey)) return false;
  const k = keyOf(platform, conversationKey!);
  const nextSelection: PersistedModelSelection = { ...selection };
  return enqueueWrite(async () => {
    const area = storageArea();
    if (!area) {
      if (opts?.onlyIfAbsent && memoryFallback[k]) return false;
      memoryFallback[k] = nextSelection;
      pruneStore(memoryFallback);
      return true;
    }
    try {
      // Read-modify-write against live storage so concurrent updates from other tabs/contexts
      // are never overwritten by a stale local snapshot.
      const store = await readStoreFromArea(area);
      if (opts?.onlyIfAbsent && store[k]) return false;
      store[k] = nextSelection;
      pruneStore(store);
      memoryFallback[k] = nextSelection;
      pruneStore(memoryFallback);
      await area.set({ [STORAGE_KEY]: store });
      return true;
    } catch {
      if (opts?.onlyIfAbsent && memoryFallback[k]) return false;
      memoryFallback[k] = nextSelection;
      pruneStore(memoryFallback);
      return true;
    }
  });
}

/**
 * The model that must be on the page for a conversation:
 *  - brand-new conversation -> the GCB-wide (latest) model;
 *  - existing conversation  -> its own recorded model (or `undefined` = leave the page alone).
 */
export async function resolveConversationModel(params: {
  platform: WebModelPlatform;
  conversationKey: string | null | undefined;
  globalSelection?: PersistedModelSelection;
}): Promise<PersistedModelSelection | undefined> {
  if (!getPlatformDescriptor(params.platform).capabilities.supportsInteractiveModelPicker) return undefined;
  if (isNewConversationKey(params.conversationKey)) return params.globalSelection;
  return getConversationModel(params.platform, params.conversationKey);
}

/** Test helper. */
export function __resetConversationModelsForTests(): void {
  for (const k of Object.keys(memoryFallback)) delete memoryFallback[k];
  writeQueue = Promise.resolve();
}
