import type { InPageWorkbenchMode } from '../runtime-messages';
import { isNewConversationKey } from './conversation-model';
import type { WebModelPlatform, WorkbenchModeScope } from './preferences';

/**
 * Per-conversation in-page workbench display state (`full` / `split` / `hidden`).
 *
 * Ownership rules (mirroring `conversation-model.ts`):
 *  - When `workbenchModeScope === 'per_conversation'`:
 *    - Every established GCB conversation owns its workbench display state (`full` / `split` / `hidden`)
 *      plus its own `lastOpenMode` (`full` / `split`) for reopening from minimized.
 *    - Changing the workbench state in another conversation never alters an existing conversation's
 *      saved state.
 *    - The global layout (`gcb_inpage_workbench_layout_v1`) tracks the most recent explicit choice made
 *      in any conversation and serves as the starting default for brand-new (`conv:new`) or unrecorded chats.
 *  - When `workbenchModeScope === 'shared'`:
 *    - All conversations share the single global layout state (`gcb_inpage_workbench_layout_v1`).
 *
 * Backed by `chrome.storage.local` so content scripts (Gemini / AI Studio tabs) and the background
 * service worker observe the exact same records, with an in-memory fallback when storage is unavailable.
 */
export const CONVERSATION_WORKBENCH_MODES_STORAGE_KEY = 'gcb:conversationWorkbenchModes:v1';
const MAX_ENTRIES = 400;

export interface PersistedConversationWorkbenchMode {
  mode: InPageWorkbenchMode;
  lastOpenMode?: 'full' | 'split';
  updatedAtMs: number;
}

export type ConversationWorkbenchModeStore = Record<string, PersistedConversationWorkbenchMode>;

const memoryFallback: ConversationWorkbenchModeStore = {};
let writeQueue: Promise<void> = Promise.resolve();

function storageArea(): chrome.storage.StorageArea | null {
  try {
    return (globalThis as { chrome?: typeof chrome }).chrome?.storage?.local ?? null;
  } catch {
    return null;
  }
}

export function isValidWorkbenchMode(v: unknown): v is InPageWorkbenchMode {
  return v === 'full' || v === 'split' || v === 'hidden';
}

export function isValidOpenWorkbenchMode(v: unknown): v is 'full' | 'split' {
  return v === 'full' || v === 'split';
}

export function conversationWorkbenchModeKey(
  platform: WebModelPlatform,
  conversationKey: string,
): string {
  return `${platform}|${conversationKey.trim()}`;
}

export function normalizePersistedConversationWorkbenchMode(
  raw: unknown,
): PersistedConversationWorkbenchMode | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (!isValidWorkbenchMode(obj.mode)) return null;
  const out: PersistedConversationWorkbenchMode = {
    mode: obj.mode,
    updatedAtMs:
      typeof obj.updatedAtMs === 'number' && Number.isFinite(obj.updatedAtMs) && obj.updatedAtMs > 0
        ? Math.round(obj.updatedAtMs)
        : 0,
  };
  if (isValidOpenWorkbenchMode(obj.lastOpenMode)) {
    out.lastOpenMode = obj.lastOpenMode;
  } else if (isValidOpenWorkbenchMode(obj.mode)) {
    out.lastOpenMode = obj.mode;
  }
  return out;
}

export function parseConversationWorkbenchModeStore(
  raw: unknown,
): ConversationWorkbenchModeStore {
  const out: ConversationWorkbenchModeStore = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key) continue;
    const normalized = normalizePersistedConversationWorkbenchMode(v);
    if (normalized) out[key] = normalized;
  }
  return out;
}

function pruneStore(store: ConversationWorkbenchModeStore): void {
  const keys = Object.keys(store);
  if (keys.length <= MAX_ENTRIES) return;
  keys
    .sort((a, b) => (store[a]?.updatedAtMs ?? 0) - (store[b]?.updatedAtMs ?? 0))
    .slice(0, keys.length - MAX_ENTRIES)
    .forEach((k) => delete store[k]);
}

async function readStoreFromArea(
  area: chrome.storage.StorageArea,
): Promise<ConversationWorkbenchModeStore> {
  const raw = (await area.get(CONVERSATION_WORKBENCH_MODES_STORAGE_KEY))?.[
    CONVERSATION_WORKBENCH_MODES_STORAGE_KEY
  ];
  return parseConversationWorkbenchModeStore(raw);
}

function enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(task, task);
  writeQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

export async function readAllConversationWorkbenchModes(): Promise<ConversationWorkbenchModeStore> {
  await writeQueue;
  const area = storageArea();
  if (!area) return { ...memoryFallback };
  try {
    return await readStoreFromArea(area);
  } catch {
    return { ...memoryFallback };
  }
}

export async function getConversationWorkbenchMode(
  platform: WebModelPlatform,
  conversationKey: string | null | undefined,
): Promise<PersistedConversationWorkbenchMode | undefined> {
  if (isNewConversationKey(conversationKey)) return undefined;
  const k = conversationWorkbenchModeKey(platform, conversationKey!);
  await writeQueue;
  const area = storageArea();
  if (!area) return memoryFallback[k];
  try {
    const store = await readStoreFromArea(area);
    return store[k];
  } catch {
    return memoryFallback[k];
  }
}

/** Returns true when a value was written. */
export async function setConversationWorkbenchMode(
  platform: WebModelPlatform,
  conversationKey: string | null | undefined,
  state: {
    mode: InPageWorkbenchMode;
    lastOpenMode?: 'full' | 'split';
    updatedAtMs?: number;
  },
  opts?: { onlyIfAbsent?: boolean },
): Promise<boolean> {
  if (isNewConversationKey(conversationKey) || !isValidWorkbenchMode(state.mode)) return false;
  const k = conversationWorkbenchModeKey(platform, conversationKey!);
  const nextEntry: PersistedConversationWorkbenchMode = {
    mode: state.mode,
    ...(isValidOpenWorkbenchMode(state.lastOpenMode)
      ? { lastOpenMode: state.lastOpenMode }
      : isValidOpenWorkbenchMode(state.mode)
        ? { lastOpenMode: state.mode }
        : {}),
    updatedAtMs:
      typeof state.updatedAtMs === 'number' && Number.isFinite(state.updatedAtMs) && state.updatedAtMs > 0
        ? Math.round(state.updatedAtMs)
        : Date.now(),
  };
  return enqueueWrite(async () => {
    const area = storageArea();
    if (!area) {
      if (opts?.onlyIfAbsent && memoryFallback[k]) return false;
      memoryFallback[k] = nextEntry;
      pruneStore(memoryFallback);
      return true;
    }
    try {
      const store = await readStoreFromArea(area);
      if (opts?.onlyIfAbsent && store[k]) return false;
      store[k] = nextEntry;
      pruneStore(store);
      memoryFallback[k] = nextEntry;
      pruneStore(memoryFallback);
      await area.set({ [CONVERSATION_WORKBENCH_MODES_STORAGE_KEY]: store });
      return true;
    } catch {
      if (opts?.onlyIfAbsent && memoryFallback[k]) return false;
      memoryFallback[k] = nextEntry;
      pruneStore(memoryFallback);
      return true;
    }
  });
}

export async function deleteConversationWorkbenchMode(
  platform: WebModelPlatform,
  conversationKey: string | null | undefined,
): Promise<void> {
  if (isNewConversationKey(conversationKey)) return;
  const k = conversationWorkbenchModeKey(platform, conversationKey!);
  await enqueueWrite(async () => {
    delete memoryFallback[k];
    const area = storageArea();
    if (!area) return;
    try {
      const store = await readStoreFromArea(area);
      if (!(k in store)) return;
      delete store[k];
      await area.set({ [CONVERSATION_WORKBENCH_MODES_STORAGE_KEY]: store });
    } catch {
      // Ignore storage failure
    }
  });
}

export interface ResolvedConversationWorkbenchMode {
  mode?: InPageWorkbenchMode;
  lastOpenMode?: 'full' | 'split';
  source: 'conversation' | 'global' | 'none';
}

export async function resolveConversationWorkbenchMode(params: {
  scope: WorkbenchModeScope;
  platform: WebModelPlatform;
  conversationKey: string | null | undefined;
  globalMode?: InPageWorkbenchMode | null;
  globalLastOpenMode?: 'full' | 'split' | null;
}): Promise<ResolvedConversationWorkbenchMode> {
  const validGlobalMode = isValidWorkbenchMode(params.globalMode) ? params.globalMode : undefined;
  const validGlobalLastOpen = isValidOpenWorkbenchMode(params.globalLastOpenMode)
    ? params.globalLastOpenMode
    : isValidOpenWorkbenchMode(validGlobalMode)
      ? validGlobalMode
      : undefined;

  if (params.scope === 'per_conversation' && !isNewConversationKey(params.conversationKey)) {
    const owned = await getConversationWorkbenchMode(params.platform, params.conversationKey);
    if (owned) {
      return {
        mode: owned.mode,
        lastOpenMode:
          owned.lastOpenMode ??
          (isValidOpenWorkbenchMode(owned.mode) ? owned.mode : validGlobalLastOpen),
        source: 'conversation',
      };
    }
  }

  if (validGlobalMode) {
    return {
      mode: validGlobalMode,
      lastOpenMode: validGlobalLastOpen,
      source: 'global',
    };
  }

  return {
    lastOpenMode: validGlobalLastOpen,
    source: 'none',
  };
}

/** Test helper. */
export function __resetConversationWorkbenchModesForTests(): void {
  for (const k of Object.keys(memoryFallback)) delete memoryFallback[k];
  writeQueue = Promise.resolve();
}
