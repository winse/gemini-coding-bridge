import { PermissionMode } from '../native/client';

export type WebModelPlatform = 'gemini' | 'aistudio';

export interface BridgePreferences {
  mode: PermissionMode;
  /**
   * Default is strictly `false` (manual confirmation before submitting to web model)
   * per SPEC 1.2 & 14.2.
   */
  autoSend: boolean;
  selectedWorkspaceId: string | null;
  agentAllowedCommands: string[];
  /**
   * Maximum concurrent background worker tabs for V3 Subagent orchestration (`1..4`, default `3`).
   */
  maxConcurrentWorkers?: number;
  /**
   * Active primary inference web channel (`'gemini'` = Gemini Web, `'aistudio'` = Google AI Studio).
   */
  preferredPlatform?: WebModelPlatform;
}

export const DEFAULT_PREFERENCES: BridgePreferences = {
  mode: 'edit',
  autoSend: false,
  selectedWorkspaceId: null,
  agentAllowedCommands: [],
  maxConcurrentWorkers: 3,
  preferredPlatform: 'gemini',
};

const STORAGE_KEY = 'gcb_preferences_v1';
let memoryFallback: BridgePreferences = { ...DEFAULT_PREFERENCES };

function clampConcurrency(val: unknown): number {
  const n = typeof val === 'number' && Number.isFinite(val) ? Math.round(val) : 3;
  return Math.max(1, Math.min(4, n));
}

function normalizePlatform(val: unknown): WebModelPlatform {
  return val === 'aistudio' ? 'aistudio' : 'gemini';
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
    merged.preferredPlatform = normalizePlatform(merged.preferredPlatform);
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
  next.preferredPlatform = normalizePlatform(next.preferredPlatform);
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ [STORAGE_KEY]: next });
  } else {
    memoryFallback = next;
  }
  return next;
}
