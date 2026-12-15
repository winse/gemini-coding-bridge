import { WorkspaceSummary } from '../native/client';
import { LiveTaskSummary } from '../runtime-messages';
import {
  isAttentionPausedCheckpoint,
  isAutoSendingCheckpoint,
  isPendingManualSendCheckpoint,
} from '../sidepanel/feedback-model';
import {
  parseSessionIdStartedAtMs,
  resolveCheckpointStartedAtMs,
  SessionThreadSummary,
} from '../storage/history-sync';
import { ChatMessage, TaskCheckpoint } from '../storage/indexeddb';
import { WebModelPlatform } from '../storage/preferences';
import {
  LocalProjectRecord,
  ProjectFolderRef,
  reconcileProjectsWithWorkspaces,
  resolveProjectFolders,
} from '../storage/projects';
import { SidebarOrganizeMode, SidebarSortMode } from './workbench-state';

export interface NativeSidebarConversation {
  platform: WebModelPlatform;
  conversationKey: string;
  route?: string;
  title: string;
  pinned?: boolean;
  unread?: boolean;
  selected?: boolean;
}

export interface SidebarSessionItem {
  compositeKey: string;
  platform: WebModelPlatform;
  conversationKey: string;
  route?: string;
  sessionId?: string;
  workspaceId?: string;
  projectId?: string | null;
  projectKey: string | null;
  projectName: string | null;
  title: string;
  subtitle?: string;
  round?: number;
  state?: TaskCheckpoint['state'];
  startedAtMs?: number;
  updatedAtMs: number;
  relativeTime: string;
  isActive: boolean;
  isRunning: boolean;
  hasPendingApproval?: boolean;
  hasPendingFileLock?: boolean;
  hasPendingOutbound?: boolean;
  isAutoSending?: boolean;
  needsAttention?: boolean;
  tabId?: number;
  isPinned: boolean;
  isUnread: boolean;
  isArchived: boolean;
  hasLocalCheckpoint: boolean;
  hasNativeEntry: boolean;
  dockCallerAgent?: string;
  dockWorkspaceRoot?: string;
  dockTaskId?: string;
  dockConvId?: string;
}

export interface SidebarProjectGroup {
  projectKey: string;
  projectId: string | null;
  workspaceId: string | null;
  name: string;
  displayHint?: string;
  /** Ordered source folders attached to this project (primary folder first). */
  folders: ProjectFolderRef[];
  /** Optional user-defined sidebar section header. */
  section?: string;
  /** Group origin when rendering by project vs connection (`gemini` / `aistudio`). */
  kind?: 'project' | 'connection';
  isAuthorized: boolean;
  isSelectedWorkspace: boolean;
  isPinned: boolean;
  isCollapsed: boolean;
  items: SidebarSessionItem[];
  visibleItems: SidebarSessionItem[];
  hiddenCount: number;
  /** Total local sessions assigned to this project (including pinned and archived entries). */
  localSessionCount: number;
  latestUpdatedAtMs: number;
}

export interface SidebarTreeModel {
  organizeMode: SidebarOrganizeMode;
  pinnedItems: SidebarSessionItem[];
  projects: SidebarProjectGroup[];
  /** Connection-grouped view (`Gemini Web` / `Google AI Studio`) for `organizeMode === 'connection'`. */
  connections: SidebarProjectGroup[];
  /** Flat non-pinned local sessions for `organizeMode === 'list'`. */
  flatItems: SidebarSessionItem[];
  /** Unique ordered section names currently assigned to at least one project. */
  sections: string[];
  archivedCount: number;
  totalSessionCount: number;
}

export interface BuildSidebarTreeInput {
  workspaces: readonly WorkspaceSummary[];
  /** Optional multi-folder project records; defaults to 1:1 reconciled workspaces when omitted. */
  projects?: readonly LocalProjectRecord[];
  selectedWorkspaceId: string | null;
  selectedProjectId?: string | null;
  checkpoint: TaskCheckpoint | null;
  recentSessions: readonly SessionThreadSummary[];
  /** Live in-memory concurrent tasks across all open tabs (surfaces sibling running & `conv:new` runs). */
  activeTasks?: readonly LiveTaskSummary[];
  activeTabId?: number | null;
  /** Native Gemini / AI Studio sidebar entries used ONLY to match titles, pin/unread status, and native menu availability for local sessions. */
  nativeConversations: readonly NativeSidebarConversation[];
  activeTabPlatform?: WebModelPlatform;
  activeTabConversationKey?: string | null;
  activeTabTitle?: string | null;
  pinnedProjects: ReadonlySet<string>;
  collapsedProjects: ReadonlySet<string>;
  expandedMoreProjects: ReadonlySet<string>;
  pinnedOverrides: Readonly<Record<string, boolean>>;
  unreadOverrides: Readonly<Record<string, boolean>>;
  archivedSessions: ReadonlySet<string>;
  customTitles: Readonly<Record<string, string>>;
  showArchivedSessions: boolean;
  organizeMode?: SidebarOrganizeMode;
  sortMode: SidebarSortMode;
  /** Explicit stable display order of project keys (drag-and-drop / insertion order). */
  projectOrder?: readonly string[];
  /** Explicit manual order of session composite keys when `sortMode === 'manual'`. */
  sessionOrder?: readonly string[];
  /** Optional projectKey -> sectionName overrides for unauthorized/local groups. */
  projectSectionMap?: Readonly<Record<string, string>>;
  maxVisiblePerProject?: number;
  nowMs?: number;
}

export const DEFAULT_VISIBLE_SESSIONS_PER_PROJECT = 6;

const ACTIVE_RUN_STATES = new Set<TaskCheckpoint['state']>([
  'BINDING',
  'WAIT_AI',
  'PARSE',
  'APPROVAL',
  'EXECUTE',
  'WAIT_SUBAGENTS',
  'WAIT_JOBS',
  'CHECKPOINT',
  'SEND_RESULT',
  'STOPPING',
]);

const TRANSIENT_STATUS_RE =
  /^(?:检测到会话切换|正在自动发送|正在等待|正在执行|正在解析|正在绑定|正在保存|正在同步|已从当前页面同步|任务已暂停|任务已停止|任务已完成|等待用户|等待审批|点击切换并查看完整历史|已就绪)/;

const GENERIC_PLATFORM_TITLE_RE =
  /^(?:gemini|google gemini|google ai studio|ai studio|new chat|untitled prompt|新对话|新聊天)$/i;

export function makeSessionCompositeKey(
  platform: WebModelPlatform,
  conversationKey: string,
): string {
  return `${platform}::${conversationKey}`;
}

export function formatConversationShortId(conversationKey: string): string {
  return conversationKey === 'conv:new'
    ? '新会话'
    : conversationKey.replace(/^(?:conv:|aistudio:(?:prompt|app):|chatgpt:c:)/, '').slice(0, 8);
}

export function formatRelativeTimeCompact(timestampMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return '';
  const diffMs = Math.max(0, nowMs - timestampMs);
  const minuteMs = 60_000;
  const hourMs = 3_600_000;
  const dayMs = 86_400_000;
  const monthMs = 30 * dayMs;
  const yearMs = 365 * dayMs;

  if (diffMs < minuteMs) return '刚刚';
  if (diffMs < hourMs) return `${Math.floor(diffMs / minuteMs)}m`;
  if (diffMs < dayMs) return `${Math.floor(diffMs / hourMs)}h`;
  if (diffMs < monthMs) return `${Math.floor(diffMs / dayMs)}d`;
  if (diffMs < yearMs) return `${Math.floor(diffMs / monthMs)}mo`;
  return `${Math.floor(diffMs / yearMs)}y`;
}

function formatSessionTimestampValue(timestampMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(timestampMs) || timestampMs <= 0) return '';
  const d = new Date(timestampMs);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date(nowMs);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  const hhmm = `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) return hhmm;
  const mmdd = `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  if (d.getFullYear() === now.getFullYear()) return `${mmdd} ${hhmm}`;
  return `${d.getFullYear()}-${mmdd} ${hhmm}`;
}

export function formatSessionStartedLabel(timestampMs: number, nowMs = Date.now()): string {
  const formatted = formatSessionTimestampValue(timestampMs, nowMs);
  return formatted ? `Started ${formatted}` : '';
}

export function formatSessionUpdatedLabel(timestampMs: number, nowMs = Date.now()): string {
  const formatted = formatSessionTimestampValue(timestampMs, nowMs);
  return formatted ? `Updated ${formatted}` : '';
}

export function isTransientStatusText(raw: string | null | undefined): boolean {
  const cleaned = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned) return true;
  return TRANSIENT_STATUS_RE.test(cleaned);
}

export function sanitizeConversationTitle(raw: string | null | undefined): string {
  if (!raw) return '';
  const firstLine = raw
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!firstLine) return '';
  const stripped = firstLine
    .replace(/^[#>*\-\s]+/, '')
    .replace(/[`*_~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!stripped || GENERIC_PLATFORM_TITLE_RE.test(stripped)) return '';
  return stripped.length > 80 ? `${stripped.slice(0, 77)}...` : stripped;
}

export function extractFirstUserPromptTitle(messages: readonly ChatMessage[] | undefined): string {
  if (!messages || messages.length === 0) return '';
  for (const msg of messages) {
    if (msg.role !== 'user') continue;
    for (const part of msg.parts) {
      if (part.kind !== 'text') continue;
      const cleaned = sanitizeConversationTitle(part.text);
      if (cleaned) return cleaned;
    }
  }
  return '';
}

export function resolveSessionDisplayTitle(opts: {
  customTitle?: string | null;
  nativeTitle?: string | null;
  checkpointTitle?: string | null;
  firstUserPrompt?: string | null;
  summary?: string | null;
  projectName?: string | null;
  conversationKey: string;
}): string {
  const custom = sanitizeConversationTitle(opts.customTitle);
  if (custom) return custom;

  const native = sanitizeConversationTitle(opts.nativeTitle);
  if (native) return native;

  const cpTitle = sanitizeConversationTitle(opts.checkpointTitle);
  if (cpTitle && !isTransientStatusText(cpTitle)) return cpTitle;

  const promptTitle = sanitizeConversationTitle(opts.firstUserPrompt);
  if (promptTitle) return promptTitle;

  const summary = sanitizeConversationTitle(opts.summary);
  if (summary && !isTransientStatusText(summary)) return summary;

  const proj = (opts.projectName ?? '').trim();
  const shortId = formatConversationShortId(opts.conversationKey);
  if (opts.conversationKey === 'conv:new') {
    return proj ? `${proj} · 新会话` : '新会话';
  }
  return proj ? `${proj} · ${shortId}` : `会话 ${shortId}`;
}

export function buildConversationShareUrl(
  platform: WebModelPlatform,
  conversationKey: string,
  route?: string,
): string {
  const origin =
    platform === 'aistudio'
      ? 'https://aistudio.google.com'
      : platform === 'chatgpt'
        ? 'https://chatgpt.com'
        : 'https://gemini.google.com';
  if (route && route.startsWith('/')) {
    try {
      const u = new URL(route, origin);
      if (u.origin === origin) return u.toString();
    } catch {
      // fall through
    }
  }
  if (conversationKey === 'conv:new') {
    if (platform === 'aistudio') return `${origin}/prompts/new_chat`;
    if (platform === 'chatgpt') return `${origin}/`;
    return `${origin}/app`;
  }
  if (platform === 'chatgpt') {
    const id = conversationKey.startsWith('chatgpt:c:')
      ? conversationKey.slice('chatgpt:c:'.length)
      : conversationKey;
    return id ? `${origin}/c/${encodeURIComponent(id)}` : `${origin}/`;
  }
  if (platform === 'aistudio') {
    if (conversationKey.startsWith('aistudio:prompt:')) {
      return `${origin}/prompts/${encodeURIComponent(conversationKey.slice('aistudio:prompt:'.length))}`;
    }
    if (conversationKey.startsWith('aistudio:app:')) {
      return `${origin}/apps/${encodeURIComponent(conversationKey.slice('aistudio:app:'.length))}`;
    }
    return origin;
  }
  const id = conversationKey.startsWith('conv:')
    ? conversationKey.slice('conv:'.length)
    : conversationKey;
  return `${origin}/app/${encodeURIComponent(id)}`;
}

export function normalizeProjectKey(name: string): string {
  return name.trim().toLowerCase() || 'default';
}

export interface ResolvedSidebarProjectMeta {
  projectKey: string;
  projectId: string | null;
  projectName: string;
  workspaceId: string | null;
}

export function buildProjectKeyMap(
  projects: readonly LocalProjectRecord[],
): Map<string, string> {
  const counts = new Map<string, number>();
  for (const p of projects) {
    const base = normalizeProjectKey(p.name);
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  const map = new Map<string, string>();
  for (const p of projects) {
    const base = normalizeProjectKey(p.name);
    map.set(p.projectId, (counts.get(base) ?? 0) > 1 ? `${base}::${p.projectId}` : base);
  }
  return map;
}

export function resolveSidebarProjectMeta(
  workspaceId: string | undefined,
  projectName: string | undefined,
  workspaces: readonly WorkspaceSummary[],
  projects?: readonly LocalProjectRecord[],
  projectId?: string | null,
): ResolvedSidebarProjectMeta {
  const rawName = (projectName ?? '').trim();
  const wsById = new Map(workspaces.map((w) => [w.workspaceId, w]));

  if (projects && projects.length > 0) {
    const keyById = buildProjectKeyMap(projects);
    const toMeta = (proj: LocalProjectRecord): ResolvedSidebarProjectMeta => ({
      projectKey: keyById.get(proj.projectId) ?? normalizeProjectKey(proj.name),
      projectId: proj.projectId,
      projectName: proj.name,
      workspaceId: proj.primaryWorkspaceId,
    });

    if (projectId) {
      const byId = projects.find((p) => p.projectId === projectId);
      if (byId) return toMeta(byId);
    }

    if (workspaceId) {
      const matchedProj =
        projects.find((p) => p.primaryWorkspaceId === workspaceId) ??
        projects.find((p) => p.folderWorkspaceIds.includes(workspaceId));
      if (matchedProj) {
        const lowerRaw = rawName.toLowerCase();
        const matchesProjOrFolderName =
          !rawName ||
          lowerRaw === matchedProj.name.trim().toLowerCase() ||
          matchedProj.folderWorkspaceIds.some(
            (wid) => wsById.get(wid)?.name.trim().toLowerCase() === lowerRaw,
          );
        if (matchesProjOrFolderName) {
          return toMeta(matchedProj);
        }
        // Distinct historical project name sharing a legacy workspaceId stays separated
        const byOtherProjName = projects.find(
          (p) => normalizeProjectKey(p.name) === normalizeProjectKey(rawName),
        );
        if (byOtherProjName) return toMeta(byOtherProjName);
        return {
          projectKey: normalizeProjectKey(rawName),
          projectId: null,
          projectName: rawName,
          workspaceId: null,
        };
      }
    }

    if (rawName) {
      const targetKey = normalizeProjectKey(rawName);
      const byProjName = projects.find((p) => normalizeProjectKey(p.name) === targetKey);
      if (byProjName) return toMeta(byProjName);
      const byFolderName = projects.find((p) =>
        p.folderWorkspaceIds.some(
          (wid) => normalizeProjectKey(wsById.get(wid)?.name ?? '') === targetKey,
        ),
      );
      if (byFolderName) return toMeta(byFolderName);
      return {
        projectKey: targetKey,
        projectId: null,
        projectName: rawName,
        workspaceId: null,
      };
    }

    const fallbackName = '当前项目';
    return {
      projectKey: normalizeProjectKey(fallbackName),
      projectId: null,
      projectName: fallbackName,
      workspaceId: null,
    };
  }

  const matchedWs = workspaceId ? wsById.get(workspaceId) : undefined;
  const findWsByName = (name: string): WorkspaceSummary | undefined => {
    const key = normalizeProjectKey(name);
    return workspaces.find((w) => normalizeProjectKey(w.name) === key);
  };
  if (matchedWs) {
    // If a checkpoint explicitly recorded a distinct project name (e.g. legacy/rebound workspace),
    // respect that project name so separate repos stay clearly grouped.
    if (rawName && rawName.toLowerCase() !== matchedWs.name.trim().toLowerCase()) {
      const wsByName = findWsByName(rawName);
      return {
        projectKey: normalizeProjectKey(rawName),
        projectId: null,
        projectName: rawName,
        workspaceId: wsByName?.workspaceId ?? null,
      };
    }
    return {
      projectKey: normalizeProjectKey(matchedWs.name),
      projectId: null,
      projectName: matchedWs.name,
      workspaceId: matchedWs.workspaceId,
    };
  }
  if (rawName) {
    const wsByName = findWsByName(rawName);
    return {
      projectKey: normalizeProjectKey(rawName),
      projectId: null,
      projectName: wsByName?.name ?? rawName,
      workspaceId: wsByName?.workspaceId ?? null,
    };
  }
  const fallbackName = '当前项目';
  return {
    projectKey: normalizeProjectKey(fallbackName),
    projectId: null,
    projectName: fallbackName,
    workspaceId: null,
  };
}

function compareItems(
  a: SidebarSessionItem,
  b: SidebarSessionItem,
  mode: SidebarSortMode,
  sessionOrderMap?: ReadonlyMap<string, number>,
): number {
  if (mode === 'manual' && sessionOrderMap) {
    const aOrd = sessionOrderMap.get(a.compositeKey);
    const bOrd = sessionOrderMap.get(b.compositeKey);
    if (aOrd !== undefined && bOrd !== undefined && aOrd !== bOrd) return aOrd - bOrd;
    if (aOrd !== undefined && bOrd === undefined) return -1;
    if (aOrd === undefined && bOrd !== undefined) return 1;
  }
  if (mode === 'title') {
    return a.title.localeCompare(b.title, 'zh-CN');
  }
  const diff = (b.updatedAtMs || 0) - (a.updatedAtMs || 0);
  if (diff !== 0) return diff;
  if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
  return a.title.localeCompare(b.title, 'zh-CN');
}

function sliceWithActiveVisible(
  items: readonly SidebarSessionItem[],
  maxVisible: number,
  expanded: boolean,
): { visible: SidebarSessionItem[]; hiddenCount: number } {
  if (expanded || items.length <= maxVisible) {
    return { visible: [...items], hiddenCount: 0 };
  }
  const head = items.slice(0, maxVisible);
  const activeOutside = items.slice(maxVisible).find((it) => it.isActive);
  if (activeOutside) {
    const visible = [...head.slice(0, Math.max(0, maxVisible - 1)), activeOutside];
    return { visible, hiddenCount: Math.max(0, items.length - visible.length) };
  }
  return { visible: head, hiddenCount: items.length - head.length };
}

export function buildSidebarTreeModel(input: BuildSidebarTreeInput): SidebarTreeModel {
  const nowMs = input.nowMs ?? Date.now();
  const maxVisible = Math.max(1, input.maxVisiblePerProject ?? DEFAULT_VISIBLE_SESSIONS_PER_PROJECT);
  const organizeMode: SidebarOrganizeMode = input.organizeMode ?? 'project';

  const effectiveProjects: LocalProjectRecord[] = reconcileProjectsWithWorkspaces(
    input.projects ?? [],
    input.workspaces,
    nowMs,
  ).projects;
  const projectKeyById = buildProjectKeyMap(effectiveProjects);

  const wsById = new Map<string, WorkspaceSummary>();
  for (const w of input.workspaces) {
    wsById.set(w.workspaceId, w);
  }

  const activeSelectedWsId =
    input.selectedWorkspaceId ?? input.workspaces[0]?.workspaceId ?? null;
  const activeSelectedProjId =
    input.selectedProjectId ??
    (activeSelectedWsId
      ? (effectiveProjects.find((p) => p.primaryWorkspaceId === activeSelectedWsId)?.projectId ??
        effectiveProjects.find((p) => p.folderWorkspaceIds.includes(activeSelectedWsId))
          ?.projectId ??
        null)
      : null) ??
    effectiveProjects[0]?.projectId ??
    null;

  const sessionOrderMap = new Map<string, number>();
  (input.sessionOrder ?? []).forEach((ck, idx) => {
    if (!sessionOrderMap.has(ck)) sessionOrderMap.set(ck, idx);
  });

  const nativeByKey = new Map<string, NativeSidebarConversation>();
  for (const nc of input.nativeConversations) {
    if (!nc.conversationKey || nc.conversationKey === 'conv:new') continue;
    const ck = makeSessionCompositeKey(nc.platform, nc.conversationKey);
    if (!nativeByKey.has(ck)) {
      nativeByKey.set(ck, nc);
    }
  }

  const resolveProjectMeta = (
    workspaceId: string | undefined,
    projectName: string | undefined,
    projectId?: string | null,
  ): ResolvedSidebarProjectMeta =>
    resolveSidebarProjectMeta(
      workspaceId,
      projectName,
      input.workspaces,
      effectiveProjects,
      projectId,
    );

  const sessionMap = new Map<string, SidebarSessionItem>();
  const cp = input.checkpoint;
  const activeCpPlatform: WebModelPlatform | null = cp ? (cp.platform ?? 'gemini') : null;
  const activeCpConvKey: string | null = cp?.binding.conversationKey ?? null;
  const activeCpCompositeKey =
    cp && activeCpPlatform && activeCpConvKey
      ? makeSessionCompositeKey(activeCpPlatform, activeCpConvKey)
      : null;

  const computePinned = (ck: string, native?: NativeSidebarConversation): boolean => {
    if (ck in input.pinnedOverrides) return Boolean(input.pinnedOverrides[ck]);
    return Boolean(native?.pinned);
  };
  const computeUnread = (
    ck: string,
    isActive: boolean,
    native?: NativeSidebarConversation,
  ): boolean => {
    if (ck in input.unreadOverrides) return Boolean(input.unreadOverrides[ck]);
    if (isActive) return false;
    return Boolean(native?.unread);
  };

  // 1. Remembered sessions from IndexedDB
  for (const s of input.recentSessions) {
    if (!s.conversationKey || s.conversationKey === 'conv:new') continue;
    const ck = makeSessionCompositeKey(s.platform, s.conversationKey);
    const native = nativeByKey.get(ck);
    const isActive = Boolean(
      (activeCpCompositeKey && ck === activeCpCompositeKey) ||
        (!cp &&
          input.activeTabConversationKey &&
          input.activeTabConversationKey !== 'conv:new' &&
          (input.activeTabPlatform ?? 'gemini') === s.platform &&
          input.activeTabConversationKey === s.conversationKey),
    );
    const proj = resolveProjectMeta(s.workspaceId, s.projectName, s.projectId);
    const title = resolveSessionDisplayTitle({
      customTitle: input.customTitles[ck],
      nativeTitle:
        native?.title ??
        (isActive && input.activeTabTitle ? input.activeTabTitle : undefined),
      checkpointTitle: s.title,
      summary: s.summary,
      projectName: proj.projectName,
      conversationKey: s.conversationKey,
    });
    const isArchived = input.archivedSessions.has(ck);
    sessionMap.set(ck, {
      compositeKey: ck,
      platform: s.platform,
      conversationKey: s.conversationKey,
      route: s.route ?? native?.route,
      sessionId: s.sessionId,
      workspaceId: proj.workspaceId ?? s.workspaceId,
      projectId: proj.projectId ?? s.projectId ?? null,
      projectKey: proj.projectKey,
      projectName: proj.projectName,
      title,
      subtitle: !isTransientStatusText(s.summary) ? s.summary : undefined,
      round: s.round,
      state: s.state,
      startedAtMs:
        (typeof s.startedAtMs === 'number' && s.startedAtMs > 0 ? s.startedAtMs : undefined) ??
        parseSessionIdStartedAtMs(s.sessionId) ??
        (s.updatedAtMs ?? 0),
      updatedAtMs: s.updatedAtMs ?? 0,
      relativeTime: formatRelativeTimeCompact(s.updatedAtMs ?? 0, nowMs),
      isActive,
      isRunning: ACTIVE_RUN_STATES.has(s.state),
      hasPendingApproval: Boolean(s.hasPendingApproval || s.state === 'APPROVAL'),
      hasPendingFileLock: Boolean(s.hasPendingFileLock),
      ...(s.hasPendingOutbound !== undefined ? { hasPendingOutbound: s.hasPendingOutbound } : {}),
      ...(s.isAutoSending !== undefined ? { isAutoSending: s.isAutoSending } : {}),
      ...(s.needsAttention !== undefined ? { needsAttention: s.needsAttention } : {}),
      ...(typeof s.tabId === 'number' ? { tabId: s.tabId } : {}),
      isPinned: computePinned(ck, native),
      isUnread: computeUnread(ck, isActive, native),
      isArchived,
      hasLocalCheckpoint: true,
      hasNativeEntry: Boolean(native),
      ...(s.dockCallerAgent ? { dockCallerAgent: s.dockCallerAgent } : {}),
      ...(s.dockWorkspaceRoot ? { dockWorkspaceRoot: s.dockWorkspaceRoot } : {}),
      ...(s.dockTaskId ? { dockTaskId: s.dockTaskId } : {}),
      ...(s.dockConvId ? { dockConvId: s.dockConvId } : {}),
    });
  }

  // 2. Active checkpoint (overrides / inserts if conv:new or newer than cached recentSessions)
  if (cp && activeCpPlatform && activeCpConvKey && activeCpCompositeKey) {
    const existing = sessionMap.get(activeCpCompositeKey);
    const native = nativeByKey.get(activeCpCompositeKey);
    const proj = resolveProjectMeta(cp.binding.workspaceId, cp.projectName, cp.projectId);
    const matchesActiveTab = Boolean(
      input.activeTabConversationKey &&
        (input.activeTabPlatform ?? 'gemini') === activeCpPlatform &&
        input.activeTabConversationKey === activeCpConvKey,
    );
    const title = resolveSessionDisplayTitle({
      customTitle: input.customTitles[activeCpCompositeKey],
      nativeTitle:
        native?.title ?? (matchesActiveTab && input.activeTabTitle ? input.activeTabTitle : undefined),
      checkpointTitle: cp.title ?? existing?.title,
      firstUserPrompt: extractFirstUserPromptTitle(cp.messages),
      summary: cp.finalSummary ?? cp.recentSummary ?? cp.currentActivity,
      projectName: proj.projectName,
      conversationKey: activeCpConvKey,
    });
    const updatedAtMs = Math.max(cp.updatedAtMs ?? 0, existing?.updatedAtMs ?? 0);
    const cpStartedAt = resolveCheckpointStartedAtMs(cp);
    const startedAtMs =
      existing?.startedAtMs && existing.startedAtMs > 0 && cpStartedAt > 0
        ? Math.min(existing.startedAtMs, cpStartedAt)
        : (cpStartedAt || existing?.startedAtMs || updatedAtMs);
    const isArchived = input.archivedSessions.has(activeCpCompositeKey);
    sessionMap.set(activeCpCompositeKey, {
      compositeKey: activeCpCompositeKey,
      platform: activeCpPlatform,
      conversationKey: activeCpConvKey,
      route: cp.binding.route ?? existing?.route ?? native?.route,
      sessionId: cp.sessionId,
      workspaceId: proj.workspaceId ?? cp.binding.workspaceId,
      projectId: proj.projectId ?? cp.projectId ?? null,
      projectKey: proj.projectKey,
      projectName: proj.projectName,
      title,
      subtitle:
        cp.currentActivity && !isTransientStatusText(cp.currentActivity)
          ? cp.currentActivity
          : cp.recentSummary && !isTransientStatusText(cp.recentSummary)
            ? cp.recentSummary
            : existing?.subtitle,
      round: cp.round,
      state: cp.state,
      startedAtMs,
      updatedAtMs,
      relativeTime: formatRelativeTimeCompact(updatedAtMs, nowMs),
      isActive: true,
      isRunning: ACTIVE_RUN_STATES.has(cp.state),
      hasPendingApproval: Boolean(cp.pendingApproval || cp.state === 'APPROVAL'),
      hasPendingFileLock: Boolean(cp.pendingFileLock),
      hasPendingOutbound: isPendingManualSendCheckpoint(cp),
      isAutoSending: isAutoSendingCheckpoint(cp),
      needsAttention: isAttentionPausedCheckpoint(cp),
      tabId: cp.binding.tabId,
      isPinned: computePinned(activeCpCompositeKey, native),
      isUnread: computeUnread(activeCpCompositeKey, true, native),
      isArchived,
      hasLocalCheckpoint: true,
      hasNativeEntry: Boolean(native),
      ...(cp.dockCallerAgent ?? existing?.dockCallerAgent
        ? { dockCallerAgent: cp.dockCallerAgent ?? existing?.dockCallerAgent }
        : {}),
      ...(cp.dockWorkspaceRoot ?? existing?.dockWorkspaceRoot
        ? { dockWorkspaceRoot: cp.dockWorkspaceRoot ?? existing?.dockWorkspaceRoot }
        : {}),
      ...(cp.dockTaskId ?? existing?.dockTaskId
        ? { dockTaskId: cp.dockTaskId ?? existing?.dockTaskId }
        : {}),
      ...(cp.dockConvId ?? existing?.dockConvId
        ? { dockConvId: cp.dockConvId ?? existing?.dockConvId }
        : {}),
    });
  }

  // 3. Overlay sibling live tasks (including brand-new `conv:new` tasks running in other tabs)
  for (const lt of input.activeTasks ?? []) {
    const isSameAsActiveCp = Boolean(
      cp && (lt.sessionId === cp.sessionId || (lt.conversationKey !== 'conv:new' && lt.platform === activeCpPlatform && lt.conversationKey === activeCpConvKey)),
    );
    if (isSameAsActiveCp) continue;
    const isNewConv = !lt.conversationKey || lt.conversationKey === 'conv:new';
    if (isNewConv && input.activeTabId != null && lt.tabId === input.activeTabId) {
      continue;
    }
    const ck = isNewConv
      ? `${lt.platform}::conv:new::tab:${lt.tabId}`
      : makeSessionCompositeKey(lt.platform, lt.conversationKey);
    const existing = sessionMap.get(ck);
    const native = isNewConv ? undefined : nativeByKey.get(ck);
    const proj = resolveProjectMeta(lt.workspaceId, lt.projectName, lt.projectId);
    const title = resolveSessionDisplayTitle({
      customTitle: input.customTitles[ck],
      nativeTitle: native?.title,
      checkpointTitle: lt.title ?? existing?.title,
      summary: lt.currentActivity,
      projectName: proj.projectName,
      conversationKey: isNewConv ? 'conv:new' : lt.conversationKey,
    });
    const updatedAtMs = Math.max(lt.updatedAtMs ?? 0, existing?.updatedAtMs ?? 0);
    const ltStartedAt =
      (typeof lt.startedAtMs === 'number' && lt.startedAtMs > 0 ? lt.startedAtMs : undefined) ??
      parseSessionIdStartedAtMs(lt.sessionId) ??
      (lt.updatedAtMs ?? 0);
    const startedAtMs =
      existing?.startedAtMs && existing.startedAtMs > 0 && ltStartedAt > 0
        ? Math.min(existing.startedAtMs, ltStartedAt)
        : (ltStartedAt || existing?.startedAtMs || updatedAtMs);
    const isArchived = input.archivedSessions.has(ck);
    sessionMap.set(ck, {
      compositeKey: ck,
      platform: lt.platform,
      conversationKey: isNewConv ? 'conv:new' : lt.conversationKey,
      route: lt.route ?? existing?.route ?? native?.route,
      sessionId: lt.sessionId,
      workspaceId: proj.workspaceId ?? lt.workspaceId,
      projectId: proj.projectId ?? lt.projectId ?? null,
      projectKey: proj.projectKey,
      projectName: proj.projectName,
      title,
      subtitle:
        lt.currentActivity && !isTransientStatusText(lt.currentActivity)
          ? lt.currentActivity
          : existing?.subtitle,
      round: Math.max(lt.round, existing?.round ?? 0),
      state: lt.state,
      startedAtMs,
      updatedAtMs,
      relativeTime: formatRelativeTimeCompact(updatedAtMs, nowMs),
      isActive: false,
      isRunning: ACTIVE_RUN_STATES.has(lt.state),
      hasPendingApproval: Boolean(lt.hasPendingApproval || lt.state === 'APPROVAL'),
      hasPendingFileLock: Boolean(lt.hasPendingFileLock),
      ...(lt.hasPendingOutbound !== undefined ? { hasPendingOutbound: lt.hasPendingOutbound } : {}),
      ...(lt.isAutoSending !== undefined ? { isAutoSending: lt.isAutoSending } : {}),
      needsAttention: Boolean(
        lt.needsAttention ||
          lt.state === 'FAILED' ||
          (lt.state === 'PAUSED' &&
            !lt.hasPendingApproval &&
            !lt.hasPendingFileLock &&
            !lt.hasPendingOutbound),
      ),
      tabId: lt.tabId,
      isPinned: computePinned(ck, native),
      isUnread: computeUnread(ck, false, native),
      isArchived,
      hasLocalCheckpoint: true,
      hasNativeEntry: Boolean(native),
      ...(lt.dockCallerAgent ?? existing?.dockCallerAgent
        ? { dockCallerAgent: lt.dockCallerAgent ?? existing?.dockCallerAgent }
        : {}),
      ...(lt.dockWorkspaceRoot ?? existing?.dockWorkspaceRoot
        ? { dockWorkspaceRoot: lt.dockWorkspaceRoot ?? existing?.dockWorkspaceRoot }
        : {}),
      ...(lt.dockTaskId ?? existing?.dockTaskId
        ? { dockTaskId: lt.dockTaskId ?? existing?.dockTaskId }
        : {}),
      ...(lt.dockConvId ?? existing?.dockConvId
        ? { dockConvId: lt.dockConvId ?? existing?.dockConvId }
        : {}),
    });
  }

  // Only render Workbench's own local sessions (never mix unlinked everyday Gemini/AI Studio chats into the sidebar).
  const allLocalItems = Array.from(sessionMap.values());
  const archivedCount = allLocalItems.filter((it) => it.isArchived).length;

  const isVisibleArchivedFilter = (it: SidebarSessionItem): boolean =>
    input.showArchivedSessions || !it.isArchived || it.isActive;

  // Build Pinned list strictly from Workbench's own sessions
  const pinnedItems = allLocalItems
    .filter((it) => it.isPinned && isVisibleArchivedFilter(it))
    .sort((a, b) => compareItems(a, b, input.sortMode, sessionOrderMap));
  const pinnedKeys = new Set(pinnedItems.map((it) => it.compositeKey));

  // Seed project groups from reconciled projects (preserving stable creation/list order)
  const groupMap = new Map<
    string,
    {
      projectKey: string;
      projectId: string | null;
      workspaceId: string | null;
      name: string;
      displayHint?: string;
      folders: ProjectFolderRef[];
      section?: string;
      isAuthorized: boolean;
      isSelectedWorkspace: boolean;
      lastUsedAtMs: number;
      stableRank: number;
      items: SidebarSessionItem[];
    }
  >();

  let nextStableRank = 0;
  for (const p of effectiveProjects) {
    const pk = projectKeyById.get(p.projectId) ?? normalizeProjectKey(p.name);
    const folders = resolveProjectFolders(p, input.workspaces);
    const primaryWs = wsById.get(p.primaryWorkspaceId);
    const section = p.section ?? input.projectSectionMap?.[pk];
    const isSelected = Boolean(
      (activeSelectedProjId && p.projectId === activeSelectedProjId) ||
        (!activeSelectedProjId &&
          activeSelectedWsId &&
          p.folderWorkspaceIds.includes(activeSelectedWsId)),
    );
    groupMap.set(pk, {
      projectKey: pk,
      projectId: p.projectId,
      workspaceId: p.primaryWorkspaceId,
      name: p.name,
      displayHint:
        folders.length > 1
          ? folders.map((f) => (f.isPrimary ? `${f.name} (主)` : f.name)).join(' · ')
          : primaryWs?.displayHint,
      folders,
      ...(section ? { section } : {}),
      isAuthorized: true,
      isSelectedWorkspace: isSelected,
      lastUsedAtMs: Math.max(primaryWs?.lastUsedAtMs ?? 0, p.updatedAtMs ?? 0),
      stableRank: nextStableRank++,
      items: [],
    });
  }

  const localCountByProjectKey = new Map<string, number>();
  for (const item of allLocalItems) {
    const pk = item.projectKey ?? normalizeProjectKey('当前项目');
    localCountByProjectKey.set(pk, (localCountByProjectKey.get(pk) ?? 0) + 1);
    if (!isVisibleArchivedFilter(item)) continue;
    let group = groupMap.get(pk);
    if (!group) {
      const section = input.projectSectionMap?.[pk];
      group = {
        projectKey: pk,
        projectId: null,
        workspaceId: item.workspaceId ?? null,
        name: item.projectName ?? '当前项目',
        folders: [],
        ...(section ? { section } : {}),
        isAuthorized: false,
        isSelectedWorkspace: Boolean(item.workspaceId && item.workspaceId === activeSelectedWsId),
        lastUsedAtMs: item.updatedAtMs,
        stableRank: nextStableRank++,
        items: [],
      };
      groupMap.set(pk, group);
    }
    group.items.push(item);
    if (item.updatedAtMs > group.lastUsedAtMs) {
      group.lastUsedAtMs = item.updatedAtMs;
    }
  }

  const projectOrderMap = new Map<string, number>();
  (input.projectOrder ?? []).forEach((pk, idx) => {
    if (!projectOrderMap.has(pk)) projectOrderMap.set(pk, idx);
  });

  const rankedProjects = Array.from(groupMap.values()).map((g) => {
    const projectItems = g.items
      .filter((it) => !pinnedKeys.has(it.compositeKey))
      .sort((a, b) => compareItems(a, b, input.sortMode, sessionOrderMap));
    const isExpandedMore = input.expandedMoreProjects.has(g.projectKey);
    const sliced = sliceWithActiveVisible(projectItems, maxVisible, isExpandedMore);
    const isCollapsed = input.collapsedProjects.has(g.projectKey);
    const groupObj: SidebarProjectGroup = {
      projectKey: g.projectKey,
      projectId: g.projectId,
      workspaceId: g.workspaceId,
      name: g.name,
      displayHint: g.displayHint,
      folders: g.folders,
      ...(g.section ? { section: g.section } : {}),
      kind: 'project',
      isAuthorized: g.isAuthorized,
      isSelectedWorkspace: g.isSelectedWorkspace,
      isPinned: input.pinnedProjects.has(g.projectKey),
      isCollapsed,
      items: projectItems,
      visibleItems: isCollapsed ? [] : sliced.visible,
      hiddenCount: isCollapsed ? 0 : sliced.hiddenCount,
      localSessionCount: localCountByProjectKey.get(g.projectKey) ?? 0,
      latestUpdatedAtMs: g.lastUsedAtMs,
    };
    return { group: groupObj, stableRank: g.stableRank };
  });

  // Sort projects STABLY: pinned first, then explicit persisted `projectOrder`, then stable creation/input rank.
  // Never re-sort projects on `isSelectedWorkspace` or `latestUpdatedAtMs` so selecting/running a task
  // never jumps its project folder to the top!
  rankedProjects.sort((a, b) => {
    if (a.group.isPinned !== b.group.isPinned) return a.group.isPinned ? -1 : 1;
    const aOrd = projectOrderMap.get(a.group.projectKey);
    const bOrd = projectOrderMap.get(b.group.projectKey);
    if (aOrd !== undefined && bOrd !== undefined && aOrd !== bOrd) return aOrd - bOrd;
    if (aOrd !== undefined && bOrd === undefined) return -1;
    if (aOrd === undefined && bOrd !== undefined) return 1;
    return a.stableRank - b.stableRank;
  });

  const projects: SidebarProjectGroup[] = rankedProjects.map((r) => r.group);

  const flatItems = allLocalItems
    .filter((it) => isVisibleArchivedFilter(it) && !pinnedKeys.has(it.compositeKey))
    .sort((a, b) => compareItems(a, b, input.sortMode, sessionOrderMap));

  const connectionSpecs: Array<{ platform: WebModelPlatform; key: string; name: string }> = [
    { platform: 'gemini', key: 'conn:gemini', name: 'Gemini Web' },
    { platform: 'aistudio', key: 'conn:aistudio', name: 'Google AI Studio' },
    { platform: 'chatgpt', key: 'conn:chatgpt', name: 'ChatGPT Web' },
  ];
  const connections: SidebarProjectGroup[] = [];
  for (const spec of connectionSpecs) {
    const connAll = allLocalItems.filter((it) => it.platform === spec.platform);
    const connVisible = connAll
      .filter((it) => isVisibleArchivedFilter(it) && !pinnedKeys.has(it.compositeKey))
      .sort((a, b) => compareItems(a, b, input.sortMode, sessionOrderMap));
    if (connAll.length === 0 && spec.platform !== (input.activeTabPlatform ?? 'gemini')) {
      continue;
    }
    const isExpandedMore = input.expandedMoreProjects.has(spec.key);
    const sliced = sliceWithActiveVisible(connVisible, maxVisible, isExpandedMore);
    const isCollapsed = input.collapsedProjects.has(spec.key);
    connections.push({
      projectKey: spec.key,
      projectId: null,
      workspaceId: null,
      name: spec.name,
      folders: [],
      kind: 'connection',
      isAuthorized: false,
      isSelectedWorkspace: (input.activeTabPlatform ?? 'gemini') === spec.platform,
      isPinned: false,
      isCollapsed,
      items: connVisible,
      visibleItems: isCollapsed ? [] : sliced.visible,
      hiddenCount: isCollapsed ? 0 : sliced.hiddenCount,
      localSessionCount: connAll.length,
      latestUpdatedAtMs: connAll.reduce((m, it) => Math.max(m, it.updatedAtMs || 0), 0),
    });
  }

  const sections: string[] = [];
  const seenSections = new Set<string>();
  for (const p of projects) {
    if (p.section && !seenSections.has(p.section)) {
      seenSections.add(p.section);
      sections.push(p.section);
    }
  }

  return {
    organizeMode,
    pinnedItems,
    projects,
    connections,
    flatItems,
    sections,
    archivedCount,
    totalSessionCount: allLocalItems.length,
  };
}
