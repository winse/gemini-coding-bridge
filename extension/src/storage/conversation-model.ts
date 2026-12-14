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

const memory: Store = {};
let hydrated: Promise<void> | null = null;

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

function hydrate(): Promise<void> {
  if (!hydrated) {
    hydrated = (async () => {
      const area = storageArea();
      if (!area) return;
      try {
        const raw = (await area.get(STORAGE_KEY))?.[STORAGE_KEY] as Store | undefined;
        if (!raw || typeof raw !== 'object') return;
        for (const [k, v] of Object.entries(raw)) {
          // Entries written during this session win over what was on disk.
          if (!(k in memory) && v && typeof v.currentLabel === 'string') memory[k] = v;
        }
      } catch {
        // best-effort
      }
    })();
  }
  return hydrated;
}

async function flush(): Promise<void> {
  const keys = Object.keys(memory);
  if (keys.length > MAX_ENTRIES) {
    keys
      .sort((a, b) => (memory[a]?.updatedAtMs ?? 0) - (memory[b]?.updatedAtMs ?? 0))
      .slice(0, keys.length - MAX_ENTRIES)
      .forEach((k) => delete memory[k]);
  }
  const area = storageArea();
  if (!area) return;
  try {
    await area.set({ [STORAGE_KEY]: { ...memory } });
  } catch {
    // best-effort
  }
}

export async function getConversationModel(
  platform: WebModelPlatform,
  conversationKey: string | null | undefined,
): Promise<PersistedModelSelection | undefined> {
  if (platform === 'aistudio' || isNewConversationKey(conversationKey)) return undefined;
  await hydrate();
  return memory[keyOf(platform, conversationKey!)];
}

/** Returns true when a value was written. */
export async function setConversationModel(
  platform: WebModelPlatform,
  conversationKey: string | null | undefined,
  selection: PersistedModelSelection,
  opts?: { onlyIfAbsent?: boolean },
): Promise<boolean> {
  if (platform === 'aistudio' || isNewConversationKey(conversationKey)) return false;
  await hydrate();
  const k = keyOf(platform, conversationKey!);
  if (opts?.onlyIfAbsent && memory[k]) return false;
  memory[k] = selection;
  await flush();
  return true;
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
  if (params.platform === 'aistudio') return undefined;
  if (isNewConversationKey(params.conversationKey)) return params.globalSelection;
  return getConversationModel(params.platform, params.conversationKey);
}

/** Test helper. */
export function __resetConversationModelsForTests(): void {
  for (const k of Object.keys(memory)) delete memory[k];
  hydrated = null;
}
