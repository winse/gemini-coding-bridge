import { PermissionMode } from '../native/client';

export interface BridgePreferences {
  mode: PermissionMode;
  autoSend: boolean;
  selectedWorkspaceId: string | null;
  agentAllowedCommands: string[];
}

export const DEFAULT_PREFERENCES: BridgePreferences = {
  mode: 'edit',
  autoSend: false,
  selectedWorkspaceId: null,
  agentAllowedCommands: [],
};

const STORAGE_KEY = 'gcb_preferences_v1';
let memoryFallback: BridgePreferences = { ...DEFAULT_PREFERENCES };

export async function loadPreferences(): Promise<BridgePreferences> {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    const data = await chrome.storage.local.get(STORAGE_KEY);
    const stored = data[STORAGE_KEY] as Partial<BridgePreferences> | undefined;
    return {
      ...DEFAULT_PREFERENCES,
      ...stored,
    };
  }
  return { ...memoryFallback };
}

export async function savePreferences(patch: Partial<BridgePreferences>): Promise<BridgePreferences> {
  const current = await loadPreferences();
  const next: BridgePreferences = {
    ...current,
    ...patch,
  };
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ [STORAGE_KEY]: next });
  } else {
    memoryFallback = next;
  }
  return next;
}
