import { WorkspaceSummary } from '../native/client';

export interface ProjectFolderRef {
  workspaceId: string;
  /** Disambiguated display/routing folder name (defaults to workspace basename). */
  name: string;
  displayHint?: string;
  isPrimary?: boolean;
}

export interface LocalProjectRecord {
  projectId: string;
  name: string;
  primaryWorkspaceId: string;
  folderWorkspaceIds: string[];
  /** Optional user-defined sidebar section label. */
  section?: string;
  /** True for projects auto-materialized 1:1 from a standalone authorized workspace. */
  autoFromWorkspace?: boolean;
  createdAtMs: number;
  updatedAtMs: number;
}

export const PROJECTS_STORAGE_KEY = 'gcb_projects_v1';
let memoryFallbackProjects: LocalProjectRecord[] = [];

export function makeAutoProjectId(workspaceId: string): string {
  return `ws:${workspaceId}`;
}

export function createCustomProjectId(): string {
  return `proj-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function sanitizeProjectName(raw: string | null | undefined, maxLen = 80): string {
  if (!raw) return '';
  return raw.replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

export function sanitizeSectionName(raw: string | null | undefined, maxLen = 48): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/\s+/g, ' ').trim().slice(0, maxLen);
  return cleaned || undefined;
}

export function normalizeStoredProjects(raw: unknown): LocalProjectRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: LocalProjectRecord[] = [];
  const seenIds = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const projectId = typeof rec.projectId === 'string' ? rec.projectId.trim() : '';
    const name = sanitizeProjectName(typeof rec.name === 'string' ? rec.name : '');
    if (!projectId || !name || seenIds.has(projectId)) continue;

    const rawIds = Array.isArray(rec.folderWorkspaceIds) ? rec.folderWorkspaceIds : [];
    const folderWorkspaceIds: string[] = [];
    const seenWs = new Set<string>();
    for (const w of rawIds) {
      if (typeof w !== 'string') continue;
      const wid = w.trim();
      if (!wid || seenWs.has(wid)) continue;
      seenWs.add(wid);
      folderWorkspaceIds.push(wid);
      if (folderWorkspaceIds.length >= 32) break;
    }
    const rawPrimary =
      typeof rec.primaryWorkspaceId === 'string' ? rec.primaryWorkspaceId.trim() : '';
    if (rawPrimary && !seenWs.has(rawPrimary)) {
      folderWorkspaceIds.unshift(rawPrimary);
    }
    if (folderWorkspaceIds.length === 0) continue;
    const primaryWorkspaceId =
      rawPrimary && folderWorkspaceIds.includes(rawPrimary)
        ? rawPrimary
        : folderWorkspaceIds[0]!;

    // Keep primary at index 0 for deterministic display & prompt ordering
    const orderedIds = [
      primaryWorkspaceId,
      ...folderWorkspaceIds.filter((id) => id !== primaryWorkspaceId),
    ];

    const createdAtMs =
      typeof rec.createdAtMs === 'number' && Number.isFinite(rec.createdAtMs) && rec.createdAtMs > 0
        ? Math.round(rec.createdAtMs)
        : Date.now();
    const updatedAtMs =
      typeof rec.updatedAtMs === 'number' && Number.isFinite(rec.updatedAtMs) && rec.updatedAtMs > 0
        ? Math.round(rec.updatedAtMs)
        : createdAtMs;
    const section = sanitizeSectionName(typeof rec.section === 'string' ? rec.section : undefined);

    seenIds.add(projectId);
    out.push({
      projectId,
      name,
      primaryWorkspaceId,
      folderWorkspaceIds: orderedIds,
      ...(section ? { section } : {}),
      ...(rec.autoFromWorkspace === true ? { autoFromWorkspace: true } : {}),
      createdAtMs,
      updatedAtMs,
    });
    if (out.length >= 200) break;
  }
  return out;
}

/**
 * Reconciles persisted projects against the host's currently authorized workspace list:
 * - Drops revoked workspaceIds from each project; auto-promotes the next folder if primary was revoked.
 * - Drops projects with zero remaining authorized folders.
 * - Drops auto-generated 1:1 wrappers once their folder has been added into a real/custom project.
 * - Materializes a stable 1:1 auto-project for any newly authorized standalone workspace not yet owned.
 */
export function reconcileProjectsWithWorkspaces(
  savedProjects: readonly LocalProjectRecord[],
  workspaces: readonly WorkspaceSummary[],
  nowMs = Date.now(),
): { projects: LocalProjectRecord[]; changed: boolean } {
  const wsById = new Map<string, WorkspaceSummary>();
  for (const w of workspaces) {
    wsById.set(w.workspaceId, w);
  }

  let changed = false;
  const kept: LocalProjectRecord[] = [];
  const explicitlyClaimedWs = new Set<string>();

  // Pass 1: validate explicit (non-auto) projects first so subsumed auto-wrappers are cleanly retired
  for (const proj of savedProjects) {
    if (proj.autoFromWorkspace) continue;
    const validIds = proj.folderWorkspaceIds.filter((id) => wsById.has(id));
    if (validIds.length === 0) {
      changed = true;
      continue;
    }
    const primary = validIds.includes(proj.primaryWorkspaceId)
      ? proj.primaryWorkspaceId
      : validIds[0]!;
    const orderedIds = [primary, ...validIds.filter((id) => id !== primary)];
    if (
      orderedIds.length !== proj.folderWorkspaceIds.length ||
      orderedIds.some((id, idx) => id !== proj.folderWorkspaceIds[idx]) ||
      primary !== proj.primaryWorkspaceId
    ) {
      changed = true;
    }
    for (const id of orderedIds) explicitlyClaimedWs.add(id);
    kept.push({
      ...proj,
      primaryWorkspaceId: primary,
      folderWorkspaceIds: orderedIds,
    });
  }

  // Pass 2: re-insert surviving projects preserving original relative order
  const explicitById = new Map(kept.map((p) => [p.projectId, p]));
  const ordered: LocalProjectRecord[] = [];
  const allClaimedWs = new Set<string>(explicitlyClaimedWs);

  for (const proj of savedProjects) {
    if (!proj.autoFromWorkspace) {
      const updated = explicitById.get(proj.projectId);
      if (updated) ordered.push(updated);
      continue;
    }
    const validIds = proj.folderWorkspaceIds.filter((id) => wsById.has(id));
    if (validIds.length === 0) {
      changed = true;
      continue;
    }
    if (validIds.every((id) => explicitlyClaimedWs.has(id))) {
      // Folder was merged into an explicit multi-folder project -> retire redundant 1:1 wrapper
      changed = true;
      continue;
    }
    const primary = validIds.includes(proj.primaryWorkspaceId)
      ? proj.primaryWorkspaceId
      : validIds[0]!;
    const orderedIds = [primary, ...validIds.filter((id) => id !== primary)];
    if (
      orderedIds.length !== proj.folderWorkspaceIds.length ||
      primary !== proj.primaryWorkspaceId
    ) {
      changed = true;
    }
    for (const id of orderedIds) allClaimedWs.add(id);
    ordered.push({
      ...proj,
      primaryWorkspaceId: primary,
      folderWorkspaceIds: orderedIds,
    });
  }

  // Pass 3: materialize 1:1 projects for standalone authorized workspaces not in any project yet
  let offset = 0;
  for (const w of workspaces) {
    if (allClaimedWs.has(w.workspaceId)) continue;
    allClaimedWs.add(w.workspaceId);
    const stamp = w.lastUsedAtMs && w.lastUsedAtMs > 0 ? w.lastUsedAtMs : nowMs + offset;
    offset += 1;
    ordered.push({
      projectId: makeAutoProjectId(w.workspaceId),
      name: w.name,
      primaryWorkspaceId: w.workspaceId,
      folderWorkspaceIds: [w.workspaceId],
      autoFromWorkspace: true,
      createdAtMs: stamp,
      updatedAtMs: stamp,
    });
    changed = true;
  }

  return { projects: ordered, changed };
}

/**
 * Resolves a project's ordered `ProjectFolderRef[]` (primary first), disambiguating duplicate
 * basenames (e.g. two `client` folders) using a numeric suffix so tool `"folder"` routing stays unique.
 */
export function resolveProjectFolders(
  project: Pick<LocalProjectRecord, 'primaryWorkspaceId' | 'folderWorkspaceIds'>,
  workspaces: readonly WorkspaceSummary[],
): ProjectFolderRef[] {
  const wsById = new Map(workspaces.map((w) => [w.workspaceId, w]));
  const orderedIds = [
    project.primaryWorkspaceId,
    ...project.folderWorkspaceIds.filter((id) => id !== project.primaryWorkspaceId),
  ];
  const baseCounts = new Map<string, number>();
  const resolved: Array<{ ws: WorkspaceSummary; isPrimary: boolean }> = [];
  for (const id of orderedIds) {
    const ws = wsById.get(id);
    if (!ws) continue;
    const key = ws.name.trim().toLowerCase();
    baseCounts.set(key, (baseCounts.get(key) ?? 0) + 1);
    resolved.push({ ws, isPrimary: id === project.primaryWorkspaceId });
  }
  const seenCounts = new Map<string, number>();
  return resolved.map(({ ws, isPrimary }) => {
    const base = ws.name.trim() || ws.workspaceId;
    const key = base.toLowerCase();
    const total = baseCounts.get(key) ?? 1;
    let alias = base;
    if (total > 1) {
      const idx = (seenCounts.get(key) ?? 0) + 1;
      seenCounts.set(key, idx);
      if (idx > 1) {
        alias = `${base} (${idx})`;
      }
    }
    return {
      workspaceId: ws.workspaceId,
      name: alias,
      ...(ws.displayHint ? { displayHint: ws.displayHint } : {}),
      isPrimary,
    };
  });
}

export function findProjectForWorkspaceOrId(
  projects: readonly LocalProjectRecord[],
  opts: { projectId?: string | null; workspaceId?: string | null },
): LocalProjectRecord | undefined {
  if (opts.projectId) {
    const byId = projects.find((p) => p.projectId === opts.projectId);
    if (byId) return byId;
  }
  if (opts.workspaceId) {
    const byPrimary = projects.find((p) => p.primaryWorkspaceId === opts.workspaceId);
    if (byPrimary) return byPrimary;
    const byMember = projects.find((p) => p.folderWorkspaceIds.includes(opts.workspaceId!));
    if (byMember) return byMember;
  }
  return undefined;
}

export async function loadStoredProjects(): Promise<LocalProjectRecord[]> {
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local?.get) {
      const data = await chrome.storage.local.get(PROJECTS_STORAGE_KEY);
      const parsed = normalizeStoredProjects(data[PROJECTS_STORAGE_KEY]);
      memoryFallbackProjects = parsed;
      return parsed;
    }
  } catch {
    // ignore storage errors in tests / invalidated contexts
  }
  return structuredClone(memoryFallbackProjects);
}

/**
 * Cross-browser project sync.
 *
 * Projects live in `chrome.storage.local`, which is scoped to a single browser profile. A second
 * browser connected to the same native host would therefore only see auto-generated 1:1 projects
 * (one per authorized folder) and multi-folder projects would appear "split". To fix this, the
 * user-defined (non-auto) projects are mirrored into the native host, which is shared by all
 * browsers. Auto 1:1 wrappers are always re-derived from the host workspace list, so they are
 * never mirrored.
 */
export function selectExplicitProjects(projects: readonly LocalProjectRecord[]): LocalProjectRecord[] {
  return normalizeStoredProjects(projects).filter((p) => !p.autoFromWorkspace);
}

export function serializeExplicitProjects(projects: readonly LocalProjectRecord[]): string {
  return JSON.stringify(selectExplicitProjects(projects));
}

let hostPushFn: ((explicit: LocalProjectRecord[]) => Promise<void>) | null = null;
/** Serialized explicit projects as last known to be persisted on the host (`null` = unknown). */
let lastHostSyncedJson: string | null = null;

export function configureProjectsHostSync(
  push: ((explicit: LocalProjectRecord[]) => Promise<void>) | null,
): void {
  hostPushFn = push;
  lastHostSyncedJson = null;
}

export function noteHostProjectsSynced(explicit: readonly LocalProjectRecord[]): void {
  lastHostSyncedJson = serializeExplicitProjects(explicit);
}

export async function saveStoredProjects(
  projects: readonly LocalProjectRecord[],
  opts: { skipHost?: boolean } = {},
): Promise<LocalProjectRecord[]> {
  const normalized = normalizeStoredProjects(projects);
  memoryFallbackProjects = structuredClone(normalized);
  try {
    if (typeof chrome !== 'undefined' && chrome.storage?.local?.set) {
      await chrome.storage.local.set({ [PROJECTS_STORAGE_KEY]: normalized });
    }
  } catch {
    // ignore storage errors in tests / invalidated contexts
  }
  if (!opts.skipHost && hostPushFn) {
    const explicit = selectExplicitProjects(normalized);
    const json = JSON.stringify(explicit);
    // Never create an empty host file from an unknown baseline (e.g. a fresh browser profile).
    const skip = json === lastHostSyncedJson || (lastHostSyncedJson === null && explicit.length === 0);
    if (!skip) {
      try {
        await hostPushFn(explicit);
        lastHostSyncedJson = json;
      } catch {
        // Older host without `projects.set` or transient transport error: stay local-only.
      }
    }
  }
  return normalized;
}
