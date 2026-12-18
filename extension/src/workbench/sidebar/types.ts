import type { NativeSidebarActionKind } from '../../adapter/common/sidebar-conversations';
import { WorkspaceSummary } from '../../native/client';
import { BridgeDashboardState } from '../../runtime-messages';
import { WebModelPlatform } from '../../storage/preferences';
import { LocalProjectRecord } from '../../storage/projects';
import { ProjectModalHandle } from '../project-modal';
import { SidebarProjectGroup, SidebarSessionItem } from '../sidebar-model';
import {
  PersistedWorkbenchUiState,
  SidebarOrganizeMode,
  SidebarSortMode,
} from '../workbench-state';

export type OpenSidebarMenuState =
  | { kind: 'session'; compositeKey: string; confirmDelete?: boolean }
  | { kind: 'project'; projectKey: string; confirmDelete?: boolean; openSubmenu?: 'section' }
  | { kind: 'filter'; openSubmenu?: 'organize' | 'sort' }
  | null;

export interface LeftSidebarStore {
  collapsedProjects: Set<string>;
  expandedMoreProjects: Set<string>;
  pinnedProjects: Set<string>;
  pinnedOverrides: Record<string, boolean>;
  unreadOverrides: Record<string, boolean>;
  archivedSessions: Set<string>;
  customTitles: Record<string, string>;
  showArchivedSessions: boolean;
  sidebarOrganize: SidebarOrganizeMode;
  sidebarSort: SidebarSortMode;
  projectOrder: string[];
  sessionOrder: string[];
  projectSections: string[];
  projectSectionMap: Record<string, string>;
  openSidebarMenu: OpenSidebarMenuState;
  sidebarMenuPopoverEl: HTMLDivElement | null;
  sidebarSubmenuEl: HTMLDivElement | null;
  activeProjectModal: ProjectModalHandle | null;
  draggedProjectKey: string | null;
  draggedSessionKey: string | null;
  renamingSessionKey: string | null;
  renamingSessionDraft: string;
  latestSidebarSessionItems: Map<string, SidebarSessionItem>;
  latestSidebarProjects: Map<string, SidebarProjectGroup>;
  latestArchivedCount: number;
  lastLeftPaneSignature: string | null;
}

export interface LeftSidebarControllerCallbacks {
  pickWorkspace(): Promise<void>;
  pickFolderOnly?(): Promise<{ workspace: WorkspaceSummary; alreadyAuthorized: boolean }>;
  cancelUncommittedFolders?(workspaceIds: string[]): Promise<void>;
  createProject?(params: {
    name: string;
    folderWorkspaceIds: string[];
    primaryWorkspaceId?: string;
    section?: string;
  }): Promise<LocalProjectRecord | void>;
  updateProject?(params: {
    projectId: string;
    name: string;
    folderWorkspaceIds: string[];
    primaryWorkspaceId: string;
    section?: string | null;
  }): Promise<LocalProjectRecord | void>;
  selectProject?(projectId: string): Promise<void>;
  selectWorkspace(workspaceId: string): Promise<void>;
  revokeWorkspace?(workspaceId: string): Promise<void>;
  deleteProject?(params: {
    projectKey: string;
    projectId?: string | null;
    workspaceId?: string | null;
    removeLocalSessions?: boolean;
  }): Promise<{
    revokedWorkspace?: boolean;
    deletedSessionKeys?: string[];
    deletedCheckpointCount?: number;
  } | void>;
  resetSession?(opts?: {
    workspaceId?: string;
    projectId?: string;
    openInNewTab?: boolean;
    forceInPlace?: boolean;
  }): Promise<{ openedNewTab?: boolean } | void>;
  switchConversation?(params: {
    platform: WebModelPlatform;
    conversationKey: string;
    route?: string;
    sessionTabId?: number;
    openInNewTab?: boolean;
  }): Promise<{
    openedNewTab?: boolean;
    switchedTab?: boolean;
  } | void>;
  renameSession?(params: {
    platform: WebModelPlatform;
    conversationKey: string;
    newTitle: string;
    titleHint?: string;
    syncNative?: boolean;
  }): Promise<{ syncedNative: boolean; reason?: string } | void>;
  deleteSession?(params: {
    platform: WebModelPlatform;
    conversationKey: string;
    titleHint?: string;
    deleteNative?: boolean;
  }): Promise<{ syncedNative: boolean; reason?: string } | void>;
  nativeSidebarAction?(params: {
    platform: WebModelPlatform;
    conversationKey: string;
    action: NativeSidebarActionKind;
    titleHint?: string;
    newTitle?: string;
  }): Promise<{ syncedNative: boolean; reason?: string } | void>;
}

export interface LeftSidebarActionDeps {
  root: HTMLElement;
  controller: LeftSidebarControllerCallbacks;
  getState: () => BridgeDashboardState | null;
  getLatestIsActiveRun: () => boolean;
  persistUiState: (opts?: { saveVisibility?: boolean }) => void;
  render: () => void;
  showToast: (msg: string) => void;
  closeOtherPopovers: () => void;
}

export function createLeftSidebarStore(
  persistedUi: PersistedWorkbenchUiState,
): LeftSidebarStore {
  return {
    collapsedProjects: new Set<string>(persistedUi.collapsedProjects ?? []),
    expandedMoreProjects: new Set<string>(persistedUi.expandedMoreProjects ?? []),
    pinnedProjects: new Set<string>(persistedUi.pinnedProjects ?? []),
    pinnedOverrides: { ...(persistedUi.pinnedOverrides ?? {}) },
    unreadOverrides: { ...(persistedUi.unreadOverrides ?? {}) },
    archivedSessions: new Set<string>(persistedUi.archivedSessions ?? []),
    customTitles: { ...(persistedUi.customTitles ?? {}) },
    showArchivedSessions: Boolean(persistedUi.showArchivedSessions),
    sidebarOrganize: persistedUi.sidebarOrganize ?? 'project',
    sidebarSort: persistedUi.sidebarSort ?? 'recent',
    projectOrder: [...(persistedUi.projectOrder ?? [])],
    sessionOrder: [...(persistedUi.sessionOrder ?? [])],
    projectSections: [...(persistedUi.projectSections ?? [])],
    projectSectionMap: { ...(persistedUi.projectSectionMap ?? {}) },
    openSidebarMenu: null,
    sidebarMenuPopoverEl: null,
    sidebarSubmenuEl: null,
    activeProjectModal: null,
    draggedProjectKey: null,
    draggedSessionKey: null,
    renamingSessionKey: null,
    renamingSessionDraft: '',
    latestSidebarSessionItems: new Map<string, SidebarSessionItem>(),
    latestSidebarProjects: new Map<string, SidebarProjectGroup>(),
    latestArchivedCount: 0,
    lastLeftPaneSignature: null,
  };
}

export function serializeLeftSidebarPersistedFields(
  store: LeftSidebarStore,
): Pick<
  PersistedWorkbenchUiState,
  | 'collapsedProjects'
  | 'expandedMoreProjects'
  | 'pinnedProjects'
  | 'pinnedOverrides'
  | 'unreadOverrides'
  | 'archivedSessions'
  | 'customTitles'
  | 'showArchivedSessions'
  | 'sidebarOrganize'
  | 'sidebarSort'
  | 'projectOrder'
  | 'sessionOrder'
  | 'projectSections'
  | 'projectSectionMap'
> {
  return {
    collapsedProjects: Array.from(store.collapsedProjects),
    expandedMoreProjects: Array.from(store.expandedMoreProjects),
    pinnedProjects: Array.from(store.pinnedProjects),
    pinnedOverrides: { ...store.pinnedOverrides },
    unreadOverrides: { ...store.unreadOverrides },
    archivedSessions: Array.from(store.archivedSessions),
    customTitles: { ...store.customTitles },
    showArchivedSessions: store.showArchivedSessions,
    sidebarOrganize: store.sidebarOrganize,
    sidebarSort: store.sidebarSort,
    projectOrder: [...store.projectOrder],
    sessionOrder: [...store.sessionOrder],
    projectSections: [...store.projectSections],
    projectSectionMap: { ...store.projectSectionMap },
  };
}

export function hydrateLeftSidebarStore(
  store: LeftSidebarStore,
  persistedUi: PersistedWorkbenchUiState,
): void {
  if (persistedUi.collapsedProjects) {
    store.collapsedProjects = new Set(persistedUi.collapsedProjects);
  }
  if (persistedUi.expandedMoreProjects) {
    store.expandedMoreProjects = new Set(persistedUi.expandedMoreProjects);
  }
  if (persistedUi.pinnedProjects) {
    store.pinnedProjects = new Set(persistedUi.pinnedProjects);
  }
  if (persistedUi.pinnedOverrides) {
    store.pinnedOverrides = { ...persistedUi.pinnedOverrides };
  }
  if (persistedUi.unreadOverrides) {
    store.unreadOverrides = { ...persistedUi.unreadOverrides };
  }
  if (persistedUi.archivedSessions) {
    store.archivedSessions = new Set(persistedUi.archivedSessions);
  }
  if (persistedUi.customTitles) {
    store.customTitles = { ...persistedUi.customTitles };
  }
  if (typeof persistedUi.showArchivedSessions === 'boolean') {
    store.showArchivedSessions = persistedUi.showArchivedSessions;
  }
  if (persistedUi.sidebarOrganize) {
    store.sidebarOrganize = persistedUi.sidebarOrganize;
  }
  if (persistedUi.sidebarSort) {
    store.sidebarSort = persistedUi.sidebarSort;
  }
  if (persistedUi.projectOrder) {
    store.projectOrder = [...persistedUi.projectOrder];
  }
  if (persistedUi.sessionOrder) {
    store.sessionOrder = [...persistedUi.sessionOrder];
  }
  if (persistedUi.projectSections) {
    store.projectSections = [...persistedUi.projectSections];
  }
  if (persistedUi.projectSectionMap) {
    store.projectSectionMap = { ...persistedUi.projectSectionMap };
  }
}

export function syncLeftSidebarFromStorageChange(
  store: LeftSidebarStore,
  parsed: PersistedWorkbenchUiState,
): {
  changed: boolean;
  persistedPatch: Partial<PersistedWorkbenchUiState>;
} {
  let changed = false;
  const persistedPatch: Partial<PersistedWorkbenchUiState> = {};

  if (parsed.customTitles) {
    const prevSig = JSON.stringify(store.customTitles);
    const nextSig = JSON.stringify(parsed.customTitles);
    if (prevSig !== nextSig) {
      store.customTitles = { ...parsed.customTitles };
      persistedPatch.customTitles = { ...store.customTitles };
      changed = true;
    }
  }
  if (parsed.pinnedOverrides) {
    const prevSig = JSON.stringify(store.pinnedOverrides);
    const nextSig = JSON.stringify(parsed.pinnedOverrides);
    if (prevSig !== nextSig) {
      store.pinnedOverrides = { ...parsed.pinnedOverrides };
      persistedPatch.pinnedOverrides = { ...store.pinnedOverrides };
      changed = true;
    }
  }
  if (parsed.unreadOverrides) {
    const prevSig = JSON.stringify(store.unreadOverrides);
    const nextSig = JSON.stringify(parsed.unreadOverrides);
    if (prevSig !== nextSig) {
      store.unreadOverrides = { ...parsed.unreadOverrides };
      persistedPatch.unreadOverrides = { ...store.unreadOverrides };
      changed = true;
    }
  }
  if (parsed.archivedSessions) {
    const prevArr = Array.from(store.archivedSessions).sort();
    const nextArr = [...parsed.archivedSessions].sort();
    if (JSON.stringify(prevArr) !== JSON.stringify(nextArr)) {
      store.archivedSessions = new Set(parsed.archivedSessions);
      persistedPatch.archivedSessions = [...parsed.archivedSessions];
      changed = true;
    }
  }

  return { changed, persistedPatch };
}
