import { PermissionMode } from '../native/client';

export interface BridgePreferences {
  mode: PermissionMode;
  /**
   * Default is strictly `false` (manual confirmation before submitting to Gemini Web)
   * per SPEC 1.2 & 14.2.
   */
  autoSend: boolean;
  selectedWorkspaceId: string | null;
  agentAllowedCommands: string[];
  /**
   * Maximum concurrent background Gemini worker tabs for V3 Subagent orchestration (`1..4`, default `3`).
   */
  maxConcurrentWorkers?: number;
}

export const DEFAULT_PREFERENCES: BridgePreferences = {
  mode: 'edit',
  autoSend: false,
  selectedWorkspaceId: null,
  agentAllowedCommands: [],
  maxConcurrentWorkers: 3,
};

const STORAGE_KEY = 'gcb_preferences_v1';
let memoryFallback: BridgePreferences = { ...DEFAULT_PREFERENCES };

function clampConcurrency(val: unknown): number {
  const n = typeof val === 'number' && Number.isFinite(val) ? Math.round(val) : 3;
  return Math.max(1, Math.min(4, n));
}

export async function loadPreferences(): Promise<BridgePreferences> {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    const data = await chrome.storage.local.get(STORAGE_KEY);
    const stored = data[STORAGE_KEY] as Partial<BridgePreferences> | undefined;
    const merged = {
      ...DEFAULT_PREFERENCES,
      ...stored,
    };
    merged.maxConcurrentWorkers = clampConcurrency(merged.maxConcurrentWorkers);
    return merged;
  }
  return { ...memoryFallback };
}

export async function savePreferences(patch: Partial<BridgePreferences>): Promise<BridgePreferences> {
  const current = await loadPreferences();
  const next: BridgePreferences = {
    ...current,
    ...patch,
  };
  next.maxConcurrentWorkers = clampConcurrency(next.maxConcurrentWorkers);
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ [STORAGE_KEY]: next });
  } else {
    memoryFallback = next;
  }
  return next;
}
