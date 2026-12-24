import { ModelPickerOptionInfo } from '../runtime-messages';
import { isValidPlatformKeyFormat } from '../platform/registry';
import {
  normalizeSelectedModelByPlatform,
  SelectedModelByPlatform,
  WebModelPlatform,
} from '../storage/preferences';

export type WorkbenchRightTab = 'diff' | 'fleet' | 'mcp' | 'terminal' | 'progress';
export type WorkbenchDiffViewMode = 'list' | 'single';
export type SidebarOrganizeMode = 'project' | 'connection' | 'list';
export type SidebarSortMode = 'recent' | 'manual' | 'title';

export type CachedModelOptionsByPlatform = Partial<Record<WebModelPlatform, ModelPickerOptionInfo[]>>;

export interface PersistedWorkbenchUiState {
  showLeft?: boolean;
  showRight?: boolean;
  splitShowLeft?: boolean;
  splitShowRight?: boolean;
  lastInPageMode?: 'full' | 'split';
  rightTab?: WorkbenchRightTab;
  diffViewMode?: WorkbenchDiffViewMode;
  collapsedProjects?: string[];
  expandedMoreProjects?: string[];
  pinnedProjects?: string[];
  pinnedOverrides?: Record<string, boolean>;
  unreadOverrides?: Record<string, boolean>;
  archivedSessions?: string[];
  customTitles?: Record<string, string>;
  showArchivedSessions?: boolean;
  sidebarOrganize?: SidebarOrganizeMode;
  sidebarSort?: SidebarSortMode;
  projectOrder?: string[];
  sessionOrder?: string[];
  projectSections?: string[];
  projectSectionMap?: Record<string, string>;
  composerIntroPlaceholderUsed?: boolean;
  selectedModelByPlatform?: SelectedModelByPlatform;
  cachedModelOptionsByPlatform?: CachedModelOptionsByPlatform;
}

export const WORKBENCH_UI_STATE_STORAGE_KEY = 'gcb_workbench_ui_state_v1';

const VALID_RIGHT_TABS = new Set<WorkbenchRightTab>([
  'diff',
  'fleet',
  'mcp',
  'terminal',
  'progress',
]);

function normalizeStringArray(raw: unknown, maxLen = 200): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxLen) break;
  }
  return out;
}

function normalizeBoolMap(raw: unknown, maxLen = 300): Record<string, boolean> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, boolean> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key || typeof v !== 'boolean') continue;
    out[key] = v;
    count += 1;
    if (count >= maxLen) break;
  }
  return out;
}

function normalizeStringMap(raw: unknown, maxLen = 300): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key || typeof v !== 'string') continue;
    const val = v.replace(/\s+/g, ' ').trim().slice(0, 160);
    if (!val) continue;
    out[key] = val;
    count += 1;
    if (count >= maxLen) break;
  }
  return out;
}

function normalizeModelOptionList(raw: unknown, maxLen = 40): ModelPickerOptionInfo[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ModelPickerOptionInfo[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.label !== 'string') continue;
    const label = rec.label.replace(/\s+/g, ' ').trim().slice(0, 120);
    if (!label) continue;
    const submenuParent =
      typeof rec.submenuParent === 'string'
        ? rec.submenuParent.replace(/\s+/g, ' ').trim().slice(0, 80) || undefined
        : undefined;
    const key = `${(submenuParent ?? '').toLowerCase()}::${label.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const description =
      typeof rec.description === 'string'
        ? rec.description.replace(/\s+/g, ' ').trim().slice(0, 160) || undefined
        : undefined;
    out.push({
      label,
      ...(description ? { description } : {}),
      selected: Boolean(rec.selected),
      ...(submenuParent ? { submenuParent } : {}),
    });
    if (out.length >= maxLen) break;
  }
  return out.length > 0 ? out : undefined;
}

function normalizeCachedModelOptionsByPlatform(
  raw: unknown,
): CachedModelOptionsByPlatform | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: CachedModelOptionsByPlatform = {};
  for (const [platform, val] of Object.entries(obj)) {
    if (!isValidPlatformKeyFormat(platform)) continue;
    const list = normalizeModelOptionList(val);
    if (list) out[platform] = list;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function parsePersistedWorkbenchUiState(raw: unknown): PersistedWorkbenchUiState {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {};
  }
  const obj = raw as Record<string, unknown>;
  const out: PersistedWorkbenchUiState = {};

  if (typeof obj.showLeft === 'boolean') out.showLeft = obj.showLeft;
  if (typeof obj.showRight === 'boolean') out.showRight = obj.showRight;
  if (typeof obj.splitShowLeft === 'boolean') out.splitShowLeft = obj.splitShowLeft;
  if (typeof obj.splitShowRight === 'boolean') out.splitShowRight = obj.splitShowRight;
  if (obj.lastInPageMode === 'full' || obj.lastInPageMode === 'split') {
    out.lastInPageMode = obj.lastInPageMode;
  }
  if (typeof obj.rightTab === 'string' && VALID_RIGHT_TABS.has(obj.rightTab as WorkbenchRightTab)) {
    out.rightTab = obj.rightTab as WorkbenchRightTab;
  }
  if (obj.diffViewMode === 'list' || obj.diffViewMode === 'single') {
    out.diffViewMode = obj.diffViewMode;
  }

  const collapsedProjects = normalizeStringArray(obj.collapsedProjects);
  if (collapsedProjects) out.collapsedProjects = collapsedProjects;

  const expandedMoreProjects = normalizeStringArray(obj.expandedMoreProjects);
  if (expandedMoreProjects) out.expandedMoreProjects = expandedMoreProjects;

  const pinnedProjects = normalizeStringArray(obj.pinnedProjects);
  if (pinnedProjects) out.pinnedProjects = pinnedProjects;

  const pinnedOverrides = normalizeBoolMap(obj.pinnedOverrides);
  if (pinnedOverrides) out.pinnedOverrides = pinnedOverrides;

  const unreadOverrides = normalizeBoolMap(obj.unreadOverrides);
  if (unreadOverrides) out.unreadOverrides = unreadOverrides;

  const archivedSessions = normalizeStringArray(obj.archivedSessions, 300);
  if (archivedSessions) out.archivedSessions = archivedSessions;

  const customTitles = normalizeStringMap(obj.customTitles);
  if (customTitles) out.customTitles = customTitles;

  if (typeof obj.showArchivedSessions === 'boolean') {
    out.showArchivedSessions = obj.showArchivedSessions;
  }
  if (
    obj.sidebarOrganize === 'project' ||
    obj.sidebarOrganize === 'connection' ||
    obj.sidebarOrganize === 'list'
  ) {
    out.sidebarOrganize = obj.sidebarOrganize;
  }
  if (obj.sidebarSort === 'recent' || obj.sidebarSort === 'manual' || obj.sidebarSort === 'title') {
    out.sidebarSort = obj.sidebarSort;
  }
  const projectOrder = normalizeStringArray(obj.projectOrder, 200);
  if (projectOrder) out.projectOrder = projectOrder;
  const sessionOrder = normalizeStringArray(obj.sessionOrder, 500);
  if (sessionOrder) out.sessionOrder = sessionOrder;
  const projectSections = normalizeStringArray(obj.projectSections, 60);
  if (projectSections) out.projectSections = projectSections;
  const projectSectionMap = normalizeStringMap(obj.projectSectionMap, 200);
  if (projectSectionMap) out.projectSectionMap = projectSectionMap;
  if (typeof obj.composerIntroPlaceholderUsed === 'boolean') {
    out.composerIntroPlaceholderUsed = obj.composerIntroPlaceholderUsed;
  }

  const selectedModelByPlatform = normalizeSelectedModelByPlatform(obj.selectedModelByPlatform);
  if (selectedModelByPlatform) {
    out.selectedModelByPlatform = selectedModelByPlatform;
  }

  const cachedModelOptionsByPlatform = normalizeCachedModelOptionsByPlatform(
    obj.cachedModelOptionsByPlatform,
  );
  if (cachedModelOptionsByPlatform) {
    out.cachedModelOptionsByPlatform = cachedModelOptionsByPlatform;
  }

  return out;
}

export function loadWorkbenchUiStateSync(): PersistedWorkbenchUiState {
  try {
    const raw = window.localStorage?.getItem(WORKBENCH_UI_STATE_STORAGE_KEY);
    if (!raw) return {};
    return parsePersistedWorkbenchUiState(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function loadWorkbenchUiStateAsync(
  onLoaded: (state: PersistedWorkbenchUiState) => void,
): void {
  try {
    if (typeof chrome !== 'undefined' && typeof chrome.storage?.local?.get === 'function') {
      void Promise.resolve(chrome.storage.local.get(WORKBENCH_UI_STATE_STORAGE_KEY))
        .then((data) => {
          if (!data || typeof data !== 'object') return;
          const record = data as Record<string, unknown>;
          if (!(WORKBENCH_UI_STATE_STORAGE_KEY in record)) return;
          onLoaded(parsePersistedWorkbenchUiState(record[WORKBENCH_UI_STATE_STORAGE_KEY]));
        })
        .catch(() => undefined);
    }
  } catch {
    // Ignore storage access failure in detached/invalidated context
  }
}

export function saveWorkbenchUiState(next: PersistedWorkbenchUiState): void {
  const existing = loadWorkbenchUiStateSync();
  const merged: PersistedWorkbenchUiState = {
    ...(existing.selectedModelByPlatform
      ? { selectedModelByPlatform: existing.selectedModelByPlatform }
      : {}),
    ...(existing.cachedModelOptionsByPlatform
      ? { cachedModelOptionsByPlatform: existing.cachedModelOptionsByPlatform }
      : {}),
    ...next,
  };
  const normalized = parsePersistedWorkbenchUiState(merged);
  try {
    if (window.localStorage) {
      window.localStorage.setItem(WORKBENCH_UI_STATE_STORAGE_KEY, JSON.stringify(normalized));
    }
  } catch {
    // Ignore SecurityError / QuotaExceededError
  }

  try {
    if (typeof chrome !== 'undefined' && typeof chrome.storage?.local?.set === 'function') {
      void Promise.resolve(
        chrome.storage.local.set({ [WORKBENCH_UI_STATE_STORAGE_KEY]: normalized }),
      ).catch(() => undefined);
    }
  } catch {
    // Ignore invalidated extension context
  }
}

export function patchWorkbenchUiState(
  patch: Partial<PersistedWorkbenchUiState>,
): PersistedWorkbenchUiState {
  const current = loadWorkbenchUiStateSync();
  const merged: PersistedWorkbenchUiState = {
    ...current,
    ...patch,
    ...(patch.selectedModelByPlatform
      ? {
          selectedModelByPlatform: {
            ...(current.selectedModelByPlatform ?? {}),
            ...patch.selectedModelByPlatform,
          },
        }
      : {}),
    ...(patch.cachedModelOptionsByPlatform
      ? {
          cachedModelOptionsByPlatform: {
            ...(current.cachedModelOptionsByPlatform ?? {}),
            ...patch.cachedModelOptionsByPlatform,
          },
        }
      : {}),
  };
  saveWorkbenchUiState(merged);
  return parsePersistedWorkbenchUiState(merged);
}
