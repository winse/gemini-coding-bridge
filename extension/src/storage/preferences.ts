import {
  DEFAULT_WEB_MODEL_PLATFORM,
  isValidPlatformKeyFormat,
  normalizePlatformId,
  WebModelPlatform,
} from '../platform/registry';
import {
  setActiveBrowserControlEnabled,
  setActiveRoundOneBootstrapOptions,
} from '../protocol/bootstrap-config';
import { PermissionMode } from '../native/client';
import {
  clampPreferenceAiTimeoutMs,
  clampRetryCount,
  DEFAULT_AI_TIMEOUT_MAX_RETRIES,
  DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  MAX_STREAM_MAX_RETRIES,
} from '../agent/retry-policy';

export type { WebModelPlatform };

export interface PersistedModelSelection {
  /** Display label shown on the model picker trigger (e.g. "Neon High", "Auto"). */
  currentLabel: string;
  /** Primary menu option label to click when restoring (e.g. "Deeper analysis", "Auto"). */
  primaryLabel?: string;
  /** Optional submenu group label (e.g. "Thinking level"). */
  submenuParent?: string;
  /** Optional submenu option label (e.g. "Medium", "High"). */
  submenuLabel?: string;
  /** Timestamp (ms) of the last model update. */
  updatedAtMs?: number;
}

export type SelectedModelByPlatform = Partial<Record<WebModelPlatform, PersistedModelSelection>>;

export function normalizePersistedModelSelection(raw: unknown): PersistedModelSelection | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const clean = (v: unknown): string | undefined => {
    if (typeof v !== 'string') return undefined;
    const s = v.replace(/\s+/g, ' ').trim().slice(0, 120);
    return s || undefined;
  };
  const currentLabel = clean(obj.currentLabel);
  const primaryLabel = clean(obj.primaryLabel);
  const submenuParent = clean(obj.submenuParent);
  const submenuLabel = clean(obj.submenuLabel);
  const resolvedCurrent = currentLabel ?? primaryLabel;
  if (!resolvedCurrent) return null;
  const out: PersistedModelSelection = { currentLabel: resolvedCurrent };
  if (primaryLabel) out.primaryLabel = primaryLabel;
  if (submenuParent && submenuLabel) {
    out.submenuParent = submenuParent;
    out.submenuLabel = submenuLabel;
  }
  if (typeof obj.updatedAtMs === 'number' && Number.isFinite(obj.updatedAtMs) && obj.updatedAtMs > 0) {
    out.updatedAtMs = Math.round(obj.updatedAtMs);
  }
  return out;
}

export function normalizeSelectedModelByPlatform(raw: unknown): SelectedModelByPlatform | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: SelectedModelByPlatform = {};
  for (const [platform, val] of Object.entries(obj)) {
    if (!isValidPlatformKeyFormat(platform)) continue;
    const normalized = normalizePersistedModelSelection(val);
    if (normalized) {
      out[platform] = normalized;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Codex-style tool execution approval policy:
 * - `'ask'`: Always prompt according to the active `PermissionMode` (safe default).
 * - `'smart'`: Auto-approve routine edits/commands; prompt only when potentially unsafe risks are detected.
 * - `'full_access'`: Auto-approve all approval-gated workspace edits, commands, and MCP calls (audit log & host hard guards remain active).
 */
export type ApprovalPolicy = 'ask' | 'smart' | 'full_access';

/**
 * Codex-style follow-up submission behavior while a task is actively running:
 * - `'queue'`: Enqueue follow-up messages into the docked tray and run them sequentially once the active task finishes.
 * - `'steer'`: Immediately steer the running task (interrupting `WAIT_AI` or injecting at the next boundary).
 */
export type FollowUpBehavior = 'queue' | 'steer';

/**
 * Persistence scope for the in-page workbench display state (`full` / `split` / `hidden`):
 * - `'per_conversation'`: Each conversation saves and restores its own workbench state independently;
 *   the global state tracks the most recent user choice and serves as the starting default for new chats.
 * - `'shared'`: All conversations share a single global workbench state.
 */
export type WorkbenchModeScope = 'per_conversation' | 'shared';

export interface BridgePreferences {
  mode: PermissionMode;
  /**
   * Default is `'smart'` (auto-approve routine edits/commands and prompt on high-risk actions).
   */
  approvalPolicy?: ApprovalPolicy;
  /**
   * Default is `'queue'` (press Ctrl+Enter to temporarily invert between Queue and Steer).
   */
  followUpBehavior?: FollowUpBehavior;
  /**
   * Persistence scope for in-page workbench display state (`full` / `split` / `hidden`).
   * Default is `'per_conversation'` so each conversation remembers its own layout state while
   * the global state acts as the default for new conversations; set `'shared'` to share one state globally.
   */
  workbenchModeScope?: WorkbenchModeScope;
  /** Show the in-page workbench minimize button (default `false`). The Alt+Shift+F shortcut remains available when hidden. */
  showInPageMinimizeButton?: boolean;
  /** Show the current account email/badge at the bottom of the workbench left sidebar (default `false` for privacy). */
  showSidebarAccountEmail?: boolean;
  /**
   * Default is `true` (automatically continue turns by sending tool results back to the web model).
   */
  autoSend: boolean;
  selectedWorkspaceId: string | null;
  selectedProjectId?: string | null;
  agentAllowedCommands: string[];
  /**
   * Maximum concurrent background worker tabs for V3 Subagent orchestration (`1..16`, default `3`).
   */
  maxConcurrentWorkers?: number;
  /**
   * Active primary inference web channel (`'gemini'` = Gemini Web, `'aistudio'` = Google AI Studio).
   */
  preferredPlatform?: WebModelPlatform;
  /**
   * Stream idle timeout in milliseconds when awaiting model reply (`30_000..1_800_000`, default `300_000` / 5 min).
   */
  aiTimeoutMs?: number;
  /**
   * Maximum automatic retries on model-reply timeout before pausing for user confirmation (`0..100`, default `6`).
   */
  aiTimeoutMaxRetries?: number;
  /**
   * Last selected web model per platform (`gemini` / `aistudio`), restored on initialization
   * and synced before each outgoing agent request.
   */
  selectedModelByPlatform?: SelectedModelByPlatform;
  /**
   * V7 P0: Collapse historical GCB envelopes and code blocks on the native web page (default `true`).
   */
  compactNativePageHistory?: boolean;
  /**
   * V7 P1: Upload large (>16 KiB) tool result payloads as `.txt` attachments when supported (default `true`).
   */
  largePayloadAsAttachment?: boolean;
  /**
   * V8 P2: Enable external Agent reverse dispatch (GeminiDock mode via `gcb-host mcp-stdio` / `/mcp`, default `true`).
   */
  dockEnabled?: boolean;
  /**
   * V8 P2: Default target platform when external Agent calls `gcb_dispatch` with `target: 'auto'` (default `'gemini'`).
   */
  dockDefaultPlatform?: WebModelPlatform;
  /**
   * V8 P2: Maximum concurrent background Dock worker slots (`1..16`, default `3`).
   */
  dockMaxConcurrentSlots?: number;
  /**
   * V8 P2: Allow Dock subagents to auto-approve routine safe edits and risk-free test commands (default `false`; risky commands always block).
   */
  dockAutoApproveSafeEdits?: boolean;
  /**
   * Round-1 Bootstrap Control: preload tech stack, package scripts & depth-2 directory tree into first turn (default `true`).
   */
  bootstrapIncludeTree?: boolean;
  /**
   * Round-1 Bootstrap Control: preload Git branch and dirty working-tree summary into first turn (default `true`).
   */
  bootstrapIncludeGitStatus?: boolean;
  /**
   * Round-1 Bootstrap Control: preload project guidelines (`AGENTS.md` / `GEMINI.md` / `CLAUDE.md`) into first turn (default `true`).
   */
  bootstrapIncludeProjectInstructions?: boolean;
  /**
   * Round-1 Bootstrap Control: preload global cross-project Agent Lessons index (`~/.gcb/lessons/AGENTS.md`, <= 4 KiB) into first turn (default `true`).
   */
  bootstrapIncludeGlobalLessons?: boolean;
  /**
   * Round-1 Protocol Discipline Rule: always include concise troubleshooting & `lesson_record` / `AGENTS.md` recording discipline in Round-1 prompt even before `~/.gcb/lessons/AGENTS.md` exists (default `true`).
   */
  bootstrapIncludeLessonDisciplineRule?: boolean;
  /**
   * Round-1 Bootstrap Control: expose active local MCP Hub tool catalog in first turn (default `true`).
   */
  bootstrapIncludeMcpTools?: boolean;
  /**
   * Enable general CDP browser vision & control tools (`browser_*`) for inspecting/controlling arbitrary tabs
   * (default `false`; does NOT affect Google Flow media automation).
   */
  browserControlEnabled?: boolean;
}

export const MIN_WORKER_CONCURRENCY = 1;
export const MAX_WORKER_CONCURRENCY = 16;

export const DEFAULT_PREFERENCES: BridgePreferences = {
  mode: 'agent',
  approvalPolicy: 'smart',
  followUpBehavior: 'queue',
  workbenchModeScope: 'per_conversation',
  showInPageMinimizeButton: false,
  showSidebarAccountEmail: false,
  autoSend: true,
  selectedWorkspaceId: null,
  agentAllowedCommands: [],
  maxConcurrentWorkers: 3,
  preferredPlatform: 'gemini',
  aiTimeoutMs: DEFAULT_STREAM_IDLE_TIMEOUT_MS,
  aiTimeoutMaxRetries: DEFAULT_AI_TIMEOUT_MAX_RETRIES,
  compactNativePageHistory: true,
  largePayloadAsAttachment: true,
  dockEnabled: true,
  dockDefaultPlatform: 'gemini',
  dockMaxConcurrentSlots: 3,
  dockAutoApproveSafeEdits: false,
  bootstrapIncludeTree: true,
  bootstrapIncludeGitStatus: true,
  bootstrapIncludeProjectInstructions: true,
  bootstrapIncludeGlobalLessons: true,
  bootstrapIncludeLessonDisciplineRule: true,
  bootstrapIncludeMcpTools: true,
  browserControlEnabled: false,
};

export const PREFERENCES_STORAGE_KEY = 'gcb_preferences_v1';
const STORAGE_KEY = PREFERENCES_STORAGE_KEY;
let memoryFallback: BridgePreferences = { ...DEFAULT_PREFERENCES };

export function clampConcurrency(val: unknown): number {
  const n = typeof val === 'number' && Number.isFinite(val) ? Math.round(val) : 3;
  return Math.max(MIN_WORKER_CONCURRENCY, Math.min(MAX_WORKER_CONCURRENCY, n));
}

function normalizePlatform(val: unknown): WebModelPlatform {
  return normalizePlatformId(val, DEFAULT_WEB_MODEL_PLATFORM);
}

export function normalizeApprovalPolicy(
  val: unknown,
  fallback: ApprovalPolicy = 'ask',
): ApprovalPolicy {
  if (val === 'ask' || val === 'smart' || val === 'full_access') return val;
  return fallback;
}

export function normalizeFollowUpBehavior(val: unknown): FollowUpBehavior {
  return val === 'steer' ? 'steer' : 'queue';
}

export function normalizeWorkbenchModeScope(val: unknown): WorkbenchModeScope {
  return val === 'shared' ? 'shared' : 'per_conversation';
}

export async function loadPreferences(): Promise<BridgePreferences> {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    const data = await chrome.storage.local.get(STORAGE_KEY);
    const stored = data[STORAGE_KEY] as Partial<BridgePreferences> | undefined;
    const merged = {
      ...DEFAULT_PREFERENCES,
      ...stored,
    };
    merged.approvalPolicy = normalizeApprovalPolicy(
      merged.approvalPolicy,
      DEFAULT_PREFERENCES.approvalPolicy ?? 'smart',
    );
    merged.followUpBehavior = normalizeFollowUpBehavior(merged.followUpBehavior);
    merged.workbenchModeScope = normalizeWorkbenchModeScope(merged.workbenchModeScope);
    merged.showInPageMinimizeButton = merged.showInPageMinimizeButton === true;
    merged.showSidebarAccountEmail = merged.showSidebarAccountEmail === true;
    merged.maxConcurrentWorkers = clampConcurrency(merged.maxConcurrentWorkers);
    merged.preferredPlatform = normalizePlatform(merged.preferredPlatform);
    merged.aiTimeoutMs = clampPreferenceAiTimeoutMs(merged.aiTimeoutMs);
    merged.compactNativePageHistory = merged.compactNativePageHistory !== false;
    merged.largePayloadAsAttachment = merged.largePayloadAsAttachment !== false;
    merged.dockEnabled = merged.dockEnabled !== false;
    merged.dockDefaultPlatform = normalizePlatform(merged.dockDefaultPlatform ?? merged.preferredPlatform);
    merged.dockMaxConcurrentSlots = clampConcurrency(merged.dockMaxConcurrentSlots ?? merged.maxConcurrentWorkers);
    merged.dockAutoApproveSafeEdits = merged.dockAutoApproveSafeEdits === true;
    merged.bootstrapIncludeTree = merged.bootstrapIncludeTree !== false;
    merged.bootstrapIncludeGitStatus = merged.bootstrapIncludeGitStatus !== false;
    merged.bootstrapIncludeProjectInstructions = merged.bootstrapIncludeProjectInstructions !== false;
    merged.bootstrapIncludeGlobalLessons = merged.bootstrapIncludeGlobalLessons !== false;
    merged.bootstrapIncludeLessonDisciplineRule = merged.bootstrapIncludeLessonDisciplineRule !== false;
    merged.bootstrapIncludeMcpTools = merged.bootstrapIncludeMcpTools !== false;
    merged.browserControlEnabled = merged.browserControlEnabled === true;
    merged.aiTimeoutMaxRetries = clampRetryCount(
      merged.aiTimeoutMaxRetries,
      DEFAULT_AI_TIMEOUT_MAX_RETRIES,
      MAX_STREAM_MAX_RETRIES,
    );
    const normSelectedModels = normalizeSelectedModelByPlatform(merged.selectedModelByPlatform);
    if (normSelectedModels) {
      merged.selectedModelByPlatform = normSelectedModels;
    } else {
      delete merged.selectedModelByPlatform;
    }
    setActiveRoundOneBootstrapOptions({
      includeTree: merged.bootstrapIncludeTree,
      includeGitStatus: merged.bootstrapIncludeGitStatus,
      includeProjectInstructions: merged.bootstrapIncludeProjectInstructions,
      includeGlobalLessons: merged.bootstrapIncludeGlobalLessons,
      includeLessonDisciplineRule: merged.bootstrapIncludeLessonDisciplineRule,
      includeMcpTools: merged.bootstrapIncludeMcpTools,
    });
    setActiveBrowserControlEnabled(merged.browserControlEnabled);
    return merged;
  }
  return { ...memoryFallback };
}

let savePreferencesQueue: Promise<unknown> = Promise.resolve();

async function savePreferencesInternal(
  patch: Partial<BridgePreferences>,
): Promise<BridgePreferences> {
  const current = await loadPreferences();
  const mergedSelectedModels =
    patch.selectedModelByPlatform !== undefined
      ? {
          ...(current.selectedModelByPlatform ?? {}),
          ...patch.selectedModelByPlatform,
        }
      : current.selectedModelByPlatform;
  const next: BridgePreferences = {
    ...current,
    ...patch,
  };
  next.approvalPolicy = normalizeApprovalPolicy(
    next.approvalPolicy,
    DEFAULT_PREFERENCES.approvalPolicy ?? 'smart',
  );
  next.followUpBehavior = normalizeFollowUpBehavior(next.followUpBehavior);
  next.workbenchModeScope = normalizeWorkbenchModeScope(next.workbenchModeScope);
  next.showInPageMinimizeButton = next.showInPageMinimizeButton === true;
  next.showSidebarAccountEmail = next.showSidebarAccountEmail === true;
  next.maxConcurrentWorkers = clampConcurrency(next.maxConcurrentWorkers);
  next.preferredPlatform = normalizePlatform(next.preferredPlatform);
  next.aiTimeoutMs = clampPreferenceAiTimeoutMs(next.aiTimeoutMs);
  next.compactNativePageHistory = next.compactNativePageHistory !== false;
  next.largePayloadAsAttachment = next.largePayloadAsAttachment !== false;
  next.dockEnabled = next.dockEnabled !== false;
  next.dockDefaultPlatform = normalizePlatform(next.dockDefaultPlatform ?? next.preferredPlatform);
  next.dockMaxConcurrentSlots = clampConcurrency(next.dockMaxConcurrentSlots ?? next.maxConcurrentWorkers);
  next.dockAutoApproveSafeEdits = next.dockAutoApproveSafeEdits === true;
  next.bootstrapIncludeTree = next.bootstrapIncludeTree !== false;
  next.bootstrapIncludeGitStatus = next.bootstrapIncludeGitStatus !== false;
  next.bootstrapIncludeProjectInstructions = next.bootstrapIncludeProjectInstructions !== false;
  next.bootstrapIncludeGlobalLessons = next.bootstrapIncludeGlobalLessons !== false;
  next.bootstrapIncludeLessonDisciplineRule = next.bootstrapIncludeLessonDisciplineRule !== false;
  next.bootstrapIncludeMcpTools = next.bootstrapIncludeMcpTools !== false;
  next.browserControlEnabled = next.browserControlEnabled === true;
  next.aiTimeoutMaxRetries = clampRetryCount(
    next.aiTimeoutMaxRetries,
    DEFAULT_AI_TIMEOUT_MAX_RETRIES,
    MAX_STREAM_MAX_RETRIES,
  );
  const normSelectedModels = normalizeSelectedModelByPlatform(mergedSelectedModels);
  if (normSelectedModels) {
    next.selectedModelByPlatform = normSelectedModels;
  } else {
    delete next.selectedModelByPlatform;
  }
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    await chrome.storage.local.set({ [STORAGE_KEY]: next });
  } else {
    memoryFallback = next;
  }
  setActiveRoundOneBootstrapOptions({
    includeTree: next.bootstrapIncludeTree,
    includeGitStatus: next.bootstrapIncludeGitStatus,
    includeProjectInstructions: next.bootstrapIncludeProjectInstructions,
    includeGlobalLessons: next.bootstrapIncludeGlobalLessons,
    includeLessonDisciplineRule: next.bootstrapIncludeLessonDisciplineRule,
    includeMcpTools: next.bootstrapIncludeMcpTools,
  });
  setActiveBrowserControlEnabled(next.browserControlEnabled);
  return next;
}

export function savePreferences(
  patch: Partial<BridgePreferences>,
): Promise<BridgePreferences> {
  const nextRun = savePreferencesQueue.then(() => savePreferencesInternal(patch));
  savePreferencesQueue = nextRun.catch(() => undefined);
  return nextRun;
}
