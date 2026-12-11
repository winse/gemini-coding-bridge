import { defineBackground } from 'wxt/sandbox';
import {
  AccountIdentity,
  accountIndexFromUrl,
  buildAccountLabel,
  fallbackAccountKey,
} from '../src/adapter/common/account';
import { deriveAIStudioConversationKey } from '../src/adapter/aistudio';
import { deriveConversationKey } from '../src/adapter/gemini/reader';
import {
  detectSupportedPlatformFromUrl,
  isSupportedModelPageUrl,
} from '../src/adapter/common/supported-pages';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  ConversationTranscript,
  EditUserTurnParams,
  EditUserTurnResult,
  PlatformAdapter,
  RetryLastTurnOptions,
  RetryLastTurnResult,
  SendMessageOptions,
  SendReceipt,
  SyncComposerImagesParams,
} from '../src/adapter/common/types';
import { AgentRuntime, isActiveAgentState, isUnsentGcbDraftForRound } from '../src/agent/loop';
import {
  MultiTaskSessionManager,
  resolveStartTaskPlan,
  TabSessionSlot,
} from '../src/agent/session-manager';
import { McpCatalogRegistry, McpHubSnapshot, McpImportCandidate } from '../src/mcp/catalog';
import {
  HostHelloInfo,
  NativeHostClient,
  OutputFilterSnapshot,
  WorkspaceSummary,
} from '../src/native/client';
import { NativeTransport } from '../src/native/transport';
import { GeminiUsageService } from '../src/background/gemini-usage-service';
import {
  ActiveTaskGuardState,
  BackgroundToContentMessage,
  BridgeDashboardState,
  ContentToBackgroundMessage,
  InPageWorkbenchMode,
  SIDEPANEL_PORT_NAME,
  SidePanelActionMessage,
} from '../src/runtime-messages';
import {
  deriveAggregateBadge,
  deriveBadgeForCheckpoint,
  isAutoSendingCheckpoint,
} from '../src/sidepanel/feedback-model';
import { HostMirroredCheckpointStore } from '../src/storage/host-mirror-store';
import { IndexedDbCheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';
import {
  isExternalNonWorkbenchCheckpoint,
  SessionThreadSummary,
  summarizeRecentSessions,
} from '../src/storage/history-sync';
import { loadPreferences, savePreferences, WebModelPlatform } from '../src/storage/preferences';
import {
  configureProjectsHostSync,
  createCustomProjectId,
  findProjectForWorkspaceOrId,
  loadStoredProjects,
  LocalProjectRecord,
  noteHostProjectsSynced,
  normalizeStoredProjects,
  ProjectFolderRef,
  reconcileProjectsWithWorkspaces,
  selectExplicitProjects,
  serializeExplicitProjects,
  resolveProjectFolders,
  sanitizeProjectName,
  sanitizeSectionName,
  saveStoredProjects,
} from '../src/storage/projects';
import { NativeSidebarConversation } from '../src/workbench/sidebar-model';
import { isCheckpointMatchingTabConversation } from '../src/workbench/timeline';
import { SubagentOrchestrator } from '../src/subagent/orchestrator';
import { DEFAULT_WORKER_CONCURRENCY } from '../src/subagent/roles';
import { ManagedWorkerTabPool } from '../src/subagent/tab-pool';

export function isTrustedGeminiTabSender(
  sender: chrome.runtime.MessageSender,
): sender is chrome.runtime.MessageSender & {
  tab: chrome.tabs.Tab & { id: number };
} {
  if (sender.id !== chrome.runtime.id) return false;
  if (sender.frameId !== 0) return false;
  if (!sender.tab || typeof sender.tab.id !== 'number') return false;
  const rawUrl = sender.url ?? sender.tab.url ?? '';
  return isSupportedModelPageUrl('gemini', rawUrl);
}

export function detectTrustedModelPlatform(
  sender: chrome.runtime.MessageSender,
): WebModelPlatform | null {
  if (sender.id !== chrome.runtime.id) return null;
  if (sender.frameId !== 0) return null;
  if (!sender.tab || typeof sender.tab.id !== 'number') return null;
  const rawUrl = sender.url ?? sender.tab.url ?? '';
  return detectSupportedPlatformFromUrl(rawUrl);
}

export function isTrustedModelTabSender(
  sender: chrome.runtime.MessageSender,
): sender is chrome.runtime.MessageSender & {
  tab: chrome.tabs.Tab & { id: number };
} {
  return detectTrustedModelPlatform(sender) !== null;
}

/**
 * Verifies sender is a privileged extension page (`workbench.html`, `sidepanel.html`, `setup.html`, `activity.html`)
 * served from `chrome-extension://<our-id>/`, blocking content scripts on external webpages.
 */
export function isTrustedExtensionUiSender(sender: chrome.runtime.MessageSender): boolean {
  if (sender.id !== chrome.runtime.id) return false;
  const extOriginPrefix = `chrome-extension://${chrome.runtime.id}/`;
  if (sender.url) {
    return sender.url.startsWith(extOriginPrefix);
  }
  return !sender.tab;
}

export function detectPlatformFromUrl(rawUrl: string | undefined): WebModelPlatform | null {
  return detectSupportedPlatformFromUrl(rawUrl);
}

/**
 * When `workbench.html?embedded=1` runs inside an iframe injected into a Gemini or AI Studio tab,
 * `sender.tab` identifies the EXACT host tab to bind to — eliminating cross-tab ambiguity!
 */
export function resolveEmbeddedHostModelTab(
  sender: chrome.runtime.MessageSender | undefined,
): { tabId: number; platform: WebModelPlatform } | null {
  if (!sender?.tab || typeof sender.tab.id !== 'number') return null;
  const platform = detectPlatformFromUrl(sender.tab.url);
  if (!platform) return null;
  return { tabId: sender.tab.id, platform };
}

async function sendTopFrameContentCmd<T>(
  tabId: number,
  msg: BackgroundToContentMessage,
): Promise<T> {
  try {
    return (await chrome.tabs.sendMessage(tabId, msg, { frameId: 0 })) as T;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/receiving end does not exist|could not establish connection/i.test(message)) {
      throw new Error(
        '当前 Gemini / AI Studio 页面尚未加载最新扩展脚本（可能刚安装或重载了扩展），请按 F5 刷新当前页面后重试',
      );
    }
    throw err;
  }
}

function getPlatformNewChatUrl(platform: WebModelPlatform): string {
  return platform === 'aistudio'
    ? 'https://aistudio.google.com/prompts/new_chat'
    : 'https://gemini.google.com/app';
}

function getPlatformUrlPattern(platform: WebModelPlatform): string {
  return platform === 'aistudio'
    ? 'https://aistudio.google.com/*'
    : 'https://gemini.google.com/*';
}

function getPlatformOriginPrefix(platform: WebModelPlatform): string {
  return platform === 'aistudio'
    ? 'https://aistudio.google.com/'
    : 'https://gemini.google.com/';
}

function getPlatformDisplayName(platform: WebModelPlatform): string {
  return platform === 'aistudio' ? 'Google AI Studio' : 'Gemini Web';
}

export function buildBoundConversationUrl(
  platform: WebModelPlatform,
  binding: Pick<ConversationBinding, 'conversationKey' | 'route'>,
  currentTabUrl?: string,
): string | null {
  const key = binding.conversationKey;
  if (!key || key === 'conv:new') {
    return null;
  }
  const origin =
    platform === 'aistudio' ? 'https://aistudio.google.com' : 'https://gemini.google.com';

  if (binding.route && binding.route.startsWith('/')) {
    try {
      const candidate = new URL(binding.route, origin);
      if (candidate.origin === origin) {
        const derived =
          platform === 'aistudio'
            ? deriveAIStudioConversationKey(candidate.pathname, candidate.search)
            : deriveConversationKey(candidate.pathname, candidate.search);
        if (derived === key) {
          return candidate.toString();
        }
      }
    } catch {
      // Fall through to key-based URL synthesis
    }
  }

  let accountPrefix = '';
  if (currentTabUrl) {
    try {
      const parsed = new URL(currentTabUrl);
      const acctMatch = parsed.pathname.match(/^(\/u\/\d+)(?=\/|$)/);
      if (acctMatch?.[1]) {
        accountPrefix = acctMatch[1];
      }
    } catch {
      // Ignore malformed currentTabUrl
    }
  }

  if (platform === 'aistudio') {
    if (key.startsWith('aistudio:prompt:')) {
      const id = key.slice('aistudio:prompt:'.length);
      return id ? `${origin}${accountPrefix}/prompts/${encodeURIComponent(id)}` : null;
    }
    if (key.startsWith('aistudio:app:')) {
      const id = key.slice('aistudio:app:'.length);
      return id ? `${origin}${accountPrefix}/apps/${encodeURIComponent(id)}` : null;
    }
    return null;
  }

  if (key.startsWith('conv:')) {
    const id = key.slice('conv:'.length);
    return id && id !== 'new' ? `${origin}${accountPrefix}/app/${encodeURIComponent(id)}` : null;
  }
  return null;
}

export const TAB_GROUP_ID_NONE = -1;

type TabUrlLike = Pick<chrome.tabs.Tab, 'url' | 'pendingUrl'>;
type SwitchCandidateTab = Pick<chrome.tabs.Tab, 'id' | 'url' | 'pendingUrl' | 'windowId'>;

function deriveConversationKeyFromUrl(
  platform: WebModelPlatform,
  rawUrl: string | undefined,
): string | null {
  if (!rawUrl || detectPlatformFromUrl(rawUrl) !== platform) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl);
    return platform === 'aistudio'
      ? deriveAIStudioConversationKey(parsed.pathname, parsed.search)
      : deriveConversationKey(parsed.pathname, parsed.search);
  } catch {
    return null;
  }
}

export function deriveTabConversationKey(
  platform: WebModelPlatform,
  tab: TabUrlLike | null | undefined,
): string | null {
  if (!tab) return null;
  const candidateUrl = tab.pendingUrl || tab.url;
  return deriveConversationKeyFromUrl(platform, candidateUrl);
}

export interface CallerTabConversationState {
  platform: WebModelPlatform;
  tab?: TabUrlLike | null;
  snapshot?: Pick<
    ConversationSnapshot,
    'conversationKey' | 'generating' | 'userTurnCount' | 'assistantTurnCount'
  > | null;
  checkpoint?: Pick<
    TaskCheckpoint,
    | 'state'
    | 'platform'
    | 'round'
    | 'messages'
    | 'pendingApproval'
    | 'pendingOutboundText'
    | 'binding'
  > | null;
  isRunning?: boolean;
}

/**
 * Determines whether the caller's current model tab already has an active or started
 * conversation (as opposed to a blank New Chat page where a clicked session can open in-place).
 */
export function hasStartedTabConversation(input: CallerTabConversationState): boolean {
  if (input.isRunning) {
    return true;
  }
  const cp = input.checkpoint ?? null;
  if (cp && (isActiveAgentState(cp.state) || cp.state === 'STOPPING')) {
    return true;
  }
  if (cp && cp.state === 'PAUSED' && Boolean(cp.pendingApproval || cp.pendingOutboundText)) {
    return true;
  }

  const pendingUrl = input.tab?.pendingUrl;
  let effectiveConvKey: string | null = null;
  if (pendingUrl) {
    const pendingPlatform = detectPlatformFromUrl(pendingUrl);
    if (pendingPlatform) {
      effectiveConvKey = deriveConversationKeyFromUrl(pendingPlatform, pendingUrl);
      if (effectiveConvKey && effectiveConvKey !== 'conv:new') {
        return true;
      }
    }
  } else {
    effectiveConvKey =
      input.snapshot?.conversationKey || deriveTabConversationKey(input.platform, input.tab);
    if (effectiveConvKey && effectiveConvKey !== 'conv:new') {
      return true;
    }
    if (input.snapshot) {
      if (
        input.snapshot.generating ||
        input.snapshot.userTurnCount > 0 ||
        input.snapshot.assistantTurnCount > 0
      ) {
        return true;
      }
    }
  }

  if (cp) {
    const cpPlatform: WebModelPlatform = cp.platform ?? 'gemini';
    const hasStartedCp =
      cp.state !== 'IDLE' || cp.round > 0 || (cp.messages?.length ?? 0) > 0;
    if (hasStartedCp && cp.binding.conversationKey === 'conv:new' && cpPlatform === input.platform) {
      return true;
    }
    if (hasStartedCp && effectiveConvKey === null) {
      return true;
    }
  }

  return false;
}

export interface IsExternalTabConversationParams {
  platform: WebModelPlatform;
  snapshot: Pick<
    ConversationSnapshot,
    'conversationKey' | 'documentId' | 'generating' | 'userTurnCount' | 'assistantTurnCount'
  >;
  tabId: number;
  checkpoint: Pick<TaskCheckpoint, 'platform' | 'binding' | 'protocolBootstrapped'> | null | undefined;
  knownWorkbenchConversationKeys?: ReadonlySet<string>;
}

/**
 * Returns true when the tab's currently visible conversation was NOT created/owned by the Workbench:
 * - A blank New Chat page (`conv:new` with 0 turns and not generating) is NOT external (ready to start).
 * - A `conv:new` page with turns or active generation and no matching Workbench checkpoint IS external.
 * - Any non-new conversation with no matching Workbench checkpoint and no persisted Workbench entry IS external.
 */
export function isExternalTabConversation(params: IsExternalTabConversationParams): boolean {
  const { platform, snapshot, tabId, checkpoint, knownWorkbenchConversationKeys } = params;
  const validCp =
    checkpoint && !isExternalNonWorkbenchCheckpoint(checkpoint) ? checkpoint : null;
  if (
    validCp &&
    isCheckpointMatchingTabConversation(validCp, {
      platform,
      conversationKey: snapshot.conversationKey,
      tabId,
      documentId: snapshot.documentId,
    })
  ) {
    return false;
  }
  if (snapshot.conversationKey === 'conv:new') {
    return Boolean(
      snapshot.generating || snapshot.userTurnCount > 0 || snapshot.assistantTurnCount > 0,
    );
  }
  const compositeKey = `${platform}::${snapshot.conversationKey}`;
  if (knownWorkbenchConversationKeys?.has(compositeKey)) {
    return false;
  }
  return true;
}

export interface ResolveExistingConversationTabParams {
  targetPlatform: WebModelPlatform;
  targetConvKey: string;
  sessionTabId?: number;
  callerWindowId?: number;
  isWorkerTab(tabId: number): boolean;
  getTab(tabId: number): Promise<SwitchCandidateTab | null>;
  queryPlatformTabs(platform: WebModelPlatform): Promise<SwitchCandidateTab[]>;
  findSlotTabIdByConversation(platform: WebModelPlatform, convKey: string): number | null;
  listTrackedSlotTabIds(): number[];
  isTabRunning(tabId: number): boolean;
  getSlotPlatform(tabId: number): WebModelPlatform | null;
}

/**
 * Finds an already-open non-worker browser tab displaying `(targetPlatform, targetConvKey)`.
 * Always verifies live `pendingUrl` / `url` so stale `sessionTabId` hints cannot hijack a tab
 * that has already navigated away to another conversation or to New Chat.
 */
export async function resolveExistingConversationTabId(
  params: ResolveExistingConversationTabParams,
): Promise<number | null> {
  const { targetPlatform, targetConvKey } = params;

  if (typeof params.sessionTabId === 'number' && !params.isWorkerTab(params.sessionTabId)) {
    const hinted = await params.getTab(params.sessionTabId).catch(() => null);
    if (hinted && typeof hinted.id === 'number') {
      const hintedKey = deriveTabConversationKey(targetPlatform, hinted);
      if (targetConvKey === 'conv:new') {
        if (hintedKey === 'conv:new') {
          return hinted.id;
        }
        const hintedPlatform =
          detectPlatformFromUrl(hinted.pendingUrl || hinted.url) ??
          params.getSlotPlatform(hinted.id);
        if (params.isTabRunning(hinted.id) && hintedPlatform === targetPlatform) {
          return hinted.id;
        }
      } else if (hintedKey === targetConvKey) {
        return hinted.id;
      }
    }
  }

  if (targetConvKey === 'conv:new') {
    return null;
  }

  const slotTabId = params.findSlotTabIdByConversation(targetPlatform, targetConvKey);
  if (typeof slotTabId === 'number' && !params.isWorkerTab(slotTabId)) {
    const slotTab = await params.getTab(slotTabId).catch(() => null);
    if (
      slotTab &&
      typeof slotTab.id === 'number' &&
      deriveTabConversationKey(targetPlatform, slotTab) === targetConvKey
    ) {
      return slotTab.id;
    }
  }

  const queriedTabs = await params.queryPlatformTabs(targetPlatform).catch(() => []);
  const byId = new Map<number, SwitchCandidateTab>();
  for (const t of queriedTabs) {
    if (typeof t.id !== 'number' || params.isWorkerTab(t.id)) continue;
    byId.set(t.id, t);
  }

  // `chrome.tabs.query({ url })` only matches committed URLs; also check tracked slots
  // so tabs still loading via `pendingUrl` are caught instead of opening duplicates.
  const trackedIds = new Set(params.listTrackedSlotTabIds());
  for (const tid of trackedIds) {
    if (byId.has(tid) || params.isWorkerTab(tid)) continue;
    const t = await params.getTab(tid).catch(() => null);
    if (t && typeof t.id === 'number') {
      byId.set(t.id, t);
    }
  }

  let bestTabId: number | null = null;
  let bestScore = -1;
  for (const tab of byId.values()) {
    if (typeof tab.id !== 'number') continue;
    if (deriveTabConversationKey(targetPlatform, tab) !== targetConvKey) continue;
    const score =
      (params.isTabRunning(tab.id) ? 4 : 0) +
      (typeof params.callerWindowId === 'number' && tab.windowId === params.callerWindowId ? 2 : 0) +
      (trackedIds.has(tab.id) ? 1 : 0);
    if (score > bestScore) {
      bestScore = score;
      bestTabId = tab.id;
    }
  }

  return bestTabId;
}

export function buildNewConversationTabCreateProperties(
  initialUrl: string,
  active: boolean,
  callerTabId: number | null,
  callerTabInfo?: Pick<chrome.tabs.Tab, 'windowId' | 'index' | 'pinned'> | null,
): chrome.tabs.CreateProperties {
  return {
    url: initialUrl,
    active,
    ...(typeof callerTabInfo?.windowId === 'number' ? { windowId: callerTabInfo.windowId } : {}),
    ...(typeof callerTabInfo?.index === 'number' && !callerTabInfo.pinned
      ? { index: callerTabInfo.index + 1 }
      : {}),
    ...(typeof callerTabId === 'number' ? { openerTabId: callerTabId } : {}),
  };
}

/**
 * Places a background subagent worker tab into the dedicated worker tab group.
 * Only background subagent tabs use Chrome tab groups; regular foreground conversation tabs stay ungrouped.
 * - If `existingGroupId` is provided, joins that group first (falling back to creating a new group
 *   if the previous group was closed/ungrouped or belongs to another window).
 * - Gracefully degrades and returns `undefined` when `chrome.tabs.group` is unavailable or throws.
 */
export async function groupBackgroundWorkerTab(params: {
  workerTabId: number;
  existingGroupId?: number;
  windowId?: number;
  groupTabs?: ((options: chrome.tabs.GroupOptions) => Promise<number>) | null;
}): Promise<number | undefined> {
  if (typeof params.groupTabs !== 'function') {
    return undefined;
  }

  if (typeof params.existingGroupId === 'number' && params.existingGroupId >= 0) {
    try {
      return await params.groupTabs({
        tabIds: [params.workerTabId],
        groupId: params.existingGroupId,
      });
    } catch {
      // Previous worker group may have been dissolved or reside in another window; fall back to a new group.
    }
  }

  try {
    return await params.groupTabs({
      tabIds: [params.workerTabId],
      ...(typeof params.windowId === 'number'
        ? { createProperties: { windowId: params.windowId } }
        : {}),
    });
  } catch {
    return undefined;
  }
}

const WORKER_TAB_STAGGER_MS = 900;

const GUARD_STATE_LABELS: Partial<Record<TaskCheckpoint['state'], string>> = {
  BINDING: '正在绑定会话',
  WAIT_AI: '正在等待模型回复',
  PARSE: '正在解析工具调用',
  APPROVAL: '等待安全审批',
  EXECUTE: '正在执行本地工具',
  WAIT_SUBAGENTS: '正在等待并行子代理汇聚',
  WAIT_JOBS: '正在等待后台命令完成',
  CHECKPOINT: '正在保存检查点',
  SEND_RESULT: '有待发送的下一轮结果',
};

export function buildNavigationGuardState(cp: TaskCheckpoint | null): ActiveTaskGuardState {
  if (!cp) return { active: false };
  const isActiveRun = cp.state in GUARD_STATE_LABELS;
  const hasPendingOnPause =
    cp.state === 'PAUSED' && Boolean(cp.pendingOutboundText || cp.pendingApproval);
  if (!isActiveRun && !hasPendingOnPause) {
    return { active: false };
  }
  const runningSubagents = (cp.subagents ?? []).filter(
    (s) => s.status === 'running' || s.status === 'queued' || s.status === 'waiting_approval',
  ).length;
  return {
    active: true,
    conversationKey: cp.binding.conversationKey,
    projectName: cp.projectName,
    round: cp.round,
    stateLabel:
      cp.state === 'SEND_RESULT' && isAutoSendingCheckpoint(cp)
        ? '正在自动发送下一轮结果'
        : (GUARD_STATE_LABELS[cp.state] ??
            (cp.pendingApproval ? '有待确认的安全审批' : '有暂存的待发送结果')),
    runningSubagents,
    hasPendingResult: Boolean(cp.pendingOutboundText || cp.pendingApproval),
  };
}

class TabMessagingAdapter implements PlatformAdapter {
  private boundTabId: number | null = null;
  private boundPlatform: WebModelPlatform | null = null;
  private preferredPlatform: WebModelPlatform = 'gemini';
  private readonly listeners = new Set<(event: AdapterEvent) => void>();

  constructor(private readonly excludedWorkerTabIds?: ReadonlySet<number>) {}

  setPreferredPlatform(platform: WebModelPlatform): void {
    this.preferredPlatform = platform;
  }

  getPreferredPlatform(): WebModelPlatform {
    return this.boundPlatform ?? this.preferredPlatform;
  }

  setTargetTab(tabId: number | null, platform?: WebModelPlatform): void {
    this.boundTabId = tabId;
    this.boundPlatform = tabId === null ? null : (platform ?? this.preferredPlatform);
  }

  getTargetTab(): number | null {
    return this.boundTabId;
  }

  dispatchFromTrustedTab(
    tabId: number,
    senderDocumentId: string | undefined,
    event: AdapterEvent,
    senderPlatform?: WebModelPlatform,
  ): void {
    if (this.boundTabId !== null && tabId !== this.boundTabId) {
      return;
    }
    if (this.boundTabId === null) {
      if (this.excludedWorkerTabIds?.has(tabId)) {
        return;
      }
      if (senderPlatform && senderPlatform !== this.preferredPlatform) {
        return;
      }
    }
    const patchedSnapshot: ConversationSnapshot =
      event.snapshot.documentId || !senderDocumentId
        ? event.snapshot
        : { ...event.snapshot, documentId: senderDocumentId };
    const patchedEvent: AdapterEvent = { ...event, snapshot: patchedSnapshot } as AdapterEvent;
    for (const cb of this.listeners) {
      cb(patchedEvent);
    }
  }

  async snapshot(): Promise<ConversationSnapshot> {
    const { tabId, platform } = await this.resolveActiveOrBoundTab();
    const msg: BackgroundToContentMessage = { channel: 'gcb:content-cmd', cmd: 'snapshot' };
    const resp = await sendTopFrameContentCmd<{
      ok: boolean;
      snapshot?: ConversationSnapshot;
      error?: string;
    }>(tabId, msg);
    if (!resp?.ok || !resp.snapshot) {
      throw new Error(
        resp?.error ?? `Failed reading ${getPlatformDisplayName(platform)} page snapshot`,
      );
    }
    return resp.snapshot;
  }

  async send(
    text: string,
    expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
    options?: SendMessageOptions,
  ): Promise<SendReceipt> {
    const { tabId, platform } = await this.resolveActiveOrBoundTab();
    const prefs = await loadPreferences().catch(() => null);
    const desiredModel =
      platform === 'aistudio'
        ? undefined
        : (options?.desiredModel ?? prefs?.selectedModelByPlatform?.[platform]);
    const msg: BackgroundToContentMessage = {
      channel: 'gcb:content-cmd',
      cmd: 'send',
      text,
      expected,
      ...(options?.replaceDraft ? { replaceDraft: true } : {}),
      ...(options?.attachment ? { attachment: options.attachment } : {}),
      ...(desiredModel ? { desiredModel } : {}),
    };
    const resp = await sendTopFrameContentCmd<{
      ok: boolean;
      receipt?: SendReceipt;
      error?: string;
    }>(tabId, msg);
    if (!resp?.ok || !resp.receipt) {
      return {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: null,
        assistantBaselineKey: null,
        assistantBaselineCount: 0,
        error: {
          code: 'INVALID_PROTOCOL',
          message: resp?.error ?? 'Content script failed submitting message',
        },
      };
    }
    return resp.receipt;
  }

  async readTranscript(): Promise<ConversationTranscript> {
    const { tabId, platform } = await this.resolveActiveOrBoundTab();
    const msg: BackgroundToContentMessage = { channel: 'gcb:content-cmd', cmd: 'readTranscript' };
    const resp = await sendTopFrameContentCmd<{
      ok: boolean;
      transcript?: ConversationTranscript;
      error?: string;
    }>(tabId, msg);
    if (!resp?.ok || !resp.transcript) {
      throw new Error(
        resp?.error ?? `Failed reading ${getPlatformDisplayName(platform)} conversation transcript`,
      );
    }
    return resp.transcript;
  }

  async editUserTurn(params: EditUserTurnParams): Promise<EditUserTurnResult> {
    const { tabId, platform } = await this.resolveActiveOrBoundTab();
    const prefs = await loadPreferences().catch(() => null);
    const desiredModel =
      platform === 'aistudio'
        ? undefined
        : (params.desiredModel ?? prefs?.selectedModelByPlatform?.[platform]);
    const msg: BackgroundToContentMessage = {
      channel: 'gcb:content-cmd',
      cmd: 'editUserTurn',
      originalText: params.originalText,
      newText: params.newText,
      userTurnIndex: params.userTurnIndex,
      ...(params.domMessageKey ? { domMessageKey: params.domMessageKey } : {}),
      ...(params.targetSessionId ? { targetSessionId: params.targetSessionId } : {}),
      ...(desiredModel ? { desiredModel } : {}),
      ...(params.modelChanged ? { modelChanged: true } : {}),
      ...(params.images ? { images: params.images } : {}),
      ...(params.addedImages ? { addedImages: params.addedImages } : {}),
      ...(params.removedImageNames ? { removedImageNames: params.removedImageNames } : {}),
      ...(params.imagesModified ? { imagesModified: true } : {}),
    };
    const resp = await sendTopFrameContentCmd<
      ({ ok: true } & EditUserTurnResult) | { ok: false; error?: string }
    >(tabId, msg);
    if (!resp?.ok) {
      return {
        method: 'not-found',
        reason: resp?.error ?? '内容脚本执行原地编辑失败，请刷新左侧页面后重试',
      };
    }
    const { ok: _ok, ...result } = resp;
    return result;
  }

  async syncComposerImages(params: SyncComposerImagesParams): Promise<void> {
    const { tabId } = await this.resolveActiveOrBoundTab();
    const inspected = await sendTopFrameContentCmd<{
      ok: boolean;
      previewCount?: number;
      busy?: boolean;
    }>(tabId, {
      channel: 'gcb:content-cmd',
      cmd: 'inspectAttachedImages',
      waitForSettleMs: 3_000,
    }).catch(() => null);
    const existingPreviews =
      inspected?.ok && typeof inspected.previewCount === 'number' ? inspected.previewCount : 0;

    if (params.imagesModified) {
      const removedCount = params.removedImageNames?.length ?? 0;
      const addedImages = params.addedImages ?? [];
      if (removedCount > 0) {
        if (existingPreviews > 0) {
          await sendTopFrameContentCmd(tabId, {
            channel: 'gcb:content-cmd',
            cmd: 'removeAttachedImages',
            removeAll: true,
            preserveFocus: false,
          }).catch(() => null);
        }
        if (params.images.length > 0) {
          const imgResp = await sendTopFrameContentCmd<{ ok: boolean; error?: string }>(tabId, {
            channel: 'gcb:content-cmd',
            cmd: 'attachImages',
            images: params.images,
            preserveFocus: false,
            uploadSettleTimeoutMs: 6_000,
          }).catch(() => null);
          if (imgResp && imgResp.ok === false) {
            throw new Error(imgResp.error ?? '图片上传到左侧页面失败');
          }
        }
        return;
      }
      if (addedImages.length > 0) {
        const expectedExisting = Math.max(0, params.images.length - addedImages.length);
        if (existingPreviews === expectedExisting) {
          const imgResp = await sendTopFrameContentCmd<{ ok: boolean; error?: string }>(tabId, {
            channel: 'gcb:content-cmd',
            cmd: 'attachImages',
            images: addedImages,
            preserveFocus: false,
            uploadSettleTimeoutMs: 6_000,
          }).catch(() => null);
          if (imgResp && imgResp.ok === false) {
            throw new Error(imgResp.error ?? '新增图片上传到左侧页面失败');
          }
        } else {
          if (existingPreviews > 0) {
            await sendTopFrameContentCmd(tabId, {
              channel: 'gcb:content-cmd',
              cmd: 'removeAttachedImages',
              removeAll: true,
              preserveFocus: false,
            }).catch(() => null);
          }
          const imgResp = await sendTopFrameContentCmd<{ ok: boolean; error?: string }>(tabId, {
            channel: 'gcb:content-cmd',
            cmd: 'attachImages',
            images: params.images,
            preserveFocus: false,
            uploadSettleTimeoutMs: 6_000,
          }).catch(() => null);
          if (imgResp && imgResp.ok === false) {
            throw new Error(imgResp.error ?? '图片上传到左侧页面失败');
          }
        }
        return;
      }
    }

    if (params.images.length > 0 && existingPreviews === 0) {
      const imgResp = await sendTopFrameContentCmd<{ ok: boolean; error?: string }>(tabId, {
        channel: 'gcb:content-cmd',
        cmd: 'attachImages',
        images: params.images,
        preserveFocus: false,
        uploadSettleTimeoutMs: 6_000,
      }).catch(() => null);
      if (imgResp && imgResp.ok === false) {
        throw new Error(imgResp.error ?? '图片上传到左侧页面失败');
      }
    }
  }

  async stopGeneration(): Promise<void> {
    if (this.boundTabId === null) return;
    const msg: BackgroundToContentMessage = {
      channel: 'gcb:content-cmd',
      cmd: 'stopGeneration',
    };
    await sendTopFrameContentCmd(this.boundTabId, msg).catch(() => undefined);
  }

  async retryLastTurn(options?: RetryLastTurnOptions): Promise<RetryLastTurnResult> {
    if (this.boundTabId === null) {
      return { ok: false, method: 'not-found', reason: 'No bound tab' };
    }
    const msg: BackgroundToContentMessage = {
      channel: 'gcb:content-cmd',
      cmd: 'retryLastTurn',
      ...(options ? { options } : {}),
    };
    const resp = await sendTopFrameContentCmd<{
      ok: boolean;
      retryResult?: RetryLastTurnResult;
      error?: string;
    }>(this.boundTabId, msg).catch(() => null);
    if (!resp?.ok || !resp.retryResult) {
      return {
        ok: false,
        method: 'not-found',
        reason: resp?.error ?? 'Native retry command unavailable',
      };
    }
    return resp.retryResult;
  }

  observe(listener: (event: AdapterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  markTurnBaseline(_snapshot: ConversationSnapshot): void {}

  async resolveActiveOrBoundTab(
    platformOverride?: WebModelPlatform,
  ): Promise<{ tabId: number; platform: WebModelPlatform }> {
    if (this.boundTabId !== null && !platformOverride) {
      return {
        tabId: this.boundTabId,
        platform: this.boundPlatform ?? this.preferredPlatform,
      };
    }
    const targetPlatform = platformOverride ?? this.preferredPlatform;
    const isEligibleRootTab = (id: number | undefined): id is number =>
      typeof id === 'number' && !this.excludedWorkerTabIds?.has(id);

    const originPrefix = getPlatformOriginPrefix(targetPlatform);
    const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const active = activeTabs.find(
      (t) => isEligibleRootTab(t.id) && isSupportedModelPageUrl(targetPlatform, t.url),
    );
    if (active && isEligibleRootTab(active.id)) {
      return { tabId: active.id, platform: targetPlatform };
    }

    const anyMatching = await chrome.tabs.query({ url: getPlatformUrlPattern(targetPlatform) });
    const fallback = anyMatching.find(
      (t) => isEligibleRootTab(t.id) && isSupportedModelPageUrl(targetPlatform, t.url),
    );
    if (fallback && isEligibleRootTab(fallback.id)) {
      return { tabId: fallback.id, platform: targetPlatform };
    }

    const label = getPlatformDisplayName(targetPlatform);
    throw new Error(
      `未找到已打开的 ${label} (${originPrefix}) 通道标签页，请点击右上角「${targetPlatform === 'aistudio' ? 'AI Studio' : 'Gemini'} 通道」打开`,
    );
  }

  async resolveActiveOrBoundGeminiTab(): Promise<number> {
    const resolved = await this.resolveActiveOrBoundTab();
    return resolved.tabId;
  }
}

async function waitForModelTabReady(
  adapter: TabMessagingAdapter,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastErr = '模型工作标签页尚未就绪';
  while (Date.now() < deadline) {
    try {
      const snap = await adapter.snapshot();
      if (snap.composerReady !== false) {
        return;
      }
      lastErr = '模型页面输入框尚未挂载完成';
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error(`初始化模型工作标签页超时：${lastErr}`);
}

async function activateTabAndWindow(tabId: number): Promise<void> {
  const updated = await chrome.tabs.update(tabId, { active: true }).catch(() => null);
  if (updated && typeof updated.windowId === 'number' && chrome.windows?.update) {
    await chrome.windows.update(updated.windowId, { focused: true }).catch(() => undefined);
  }
}

type ModelTabRef = { tabId: number; platform: WebModelPlatform };

export default defineBackground({
  type: 'module',
  main() {
    if (chrome.sidePanel?.setPanelBehavior) {
      chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined);
    }

    chrome.runtime.onInstalled.addListener((details) => {
      if (details.reason === 'install') {
        chrome.tabs
          .create({ url: chrome.runtime.getURL('/setup.html') })
          .catch(() => undefined);
      }
    });

    const transport = new NativeTransport();
    const hostClient = new NativeHostClient(transport);
    // IndexedDB (`gcb_agent_db_v1`) is the fast local working cache; every checkpoint is mirrored
    // to a durable per-Google-account database on the local Rust Host (`accounts/<accountKey>/`).
    const ACCOUNT_INDEX_MAP_STORAGE_KEY = 'gcb_account_index_map_v1';
    const tabAccountCache = new Map<number, { urlIndex: number; identity: AccountIdentity }>();
    const urlIndexAccountCache = new Map<number, AccountIdentity>();
    let urlIndexMapLoaded = false;
    let urlIndexMapLoadPromise: Promise<void> | null = null;

    const ensureUrlIndexMapLoaded = (): Promise<void> => {
      if (urlIndexMapLoaded) return Promise.resolve();
      if (urlIndexMapLoadPromise) return urlIndexMapLoadPromise;
      urlIndexMapLoadPromise = (async () => {
        try {
          if (typeof chrome !== 'undefined' && chrome.storage?.local?.get) {
            const data = await chrome.storage.local.get(ACCOUNT_INDEX_MAP_STORAGE_KEY);
            const raw = data?.[ACCOUNT_INDEX_MAP_STORAGE_KEY];
            if (raw && typeof raw === 'object') {
              for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
                const idx = Number(k);
                if (!Number.isInteger(idx) || idx < 0 || !v || typeof v !== 'object') continue;
                const rec = v as Partial<AccountIdentity>;
                if (typeof rec.accountKey === 'string' && rec.accountKey && rec.source === 'dom') {
                  urlIndexAccountCache.set(idx, {
                    accountKey: rec.accountKey,
                    ...(typeof rec.email === 'string' ? { email: rec.email } : {}),
                    ...(typeof rec.displayName === 'string'
                      ? { displayName: rec.displayName }
                      : {}),
                    label: typeof rec.label === 'string' ? rec.label : rec.accountKey,
                    source: 'dom',
                  });
                }
              }
            }
          }
        } catch {
          // ignore storage errors
        } finally {
          urlIndexMapLoaded = true;
        }
      })();
      return urlIndexMapLoadPromise;
    };

    const persistUrlIndexAccountCache = (): void => {
      try {
        if (typeof chrome !== 'undefined' && chrome.storage?.local?.set) {
          const obj: Record<string, AccountIdentity> = {};
          for (const [idx, id] of urlIndexAccountCache.entries()) {
            if (id.source === 'dom') {
              obj[String(idx)] = id;
            }
          }
          void Promise.resolve(
            chrome.storage.local.set({ [ACCOUNT_INDEX_MAP_STORAGE_KEY]: obj }),
          ).catch(() => undefined);
        }
      } catch {
        // ignore
      }
    };

    const resolveTabAccount = async (
      tabId: number,
      opts?: { waitForEmail?: boolean },
    ): Promise<AccountIdentity | null> => {
      await ensureUrlIndexMapLoaded();
      const tabInfo = await chrome.tabs.get(tabId).catch(() => null);
      const tabUrl = tabInfo?.url ?? '';
      const urlIndex = tabUrl ? accountIndexFromUrl(tabUrl) : 0;

      const probe = async (): Promise<AccountIdentity | null> => {
        const resp = await sendTopFrameContentCmd<{
          ok: boolean;
          identity?: AccountIdentity;
        }>(tabId, { channel: 'gcb:content-cmd', cmd: 'getAccountIdentity' }).catch(() => null);
        return resp?.ok && resp.identity?.accountKey ? resp.identity : null;
      };

      let identity = await probe();
      if (opts?.waitForEmail && (!identity || identity.source !== 'dom')) {
        for (const delayMs of [250, 450, 700]) {
          await new Promise((r) => setTimeout(r, delayMs));
          const retry = await probe();
          if (retry) {
            identity = retry;
            if (retry.source === 'dom') break;
          }
        }
      }

      if (identity && identity.source === 'dom') {
        tabAccountCache.set(tabId, { urlIndex, identity });
        if (urlIndexAccountCache.get(urlIndex)?.accountKey !== identity.accountKey) {
          urlIndexAccountCache.set(urlIndex, identity);
          persistUrlIndexAccountCache();
        }
        return identity;
      }

      const prevTab = tabAccountCache.get(tabId);
      if (prevTab && prevTab.urlIndex === urlIndex && prevTab.identity.source === 'dom') {
        return prevTab.identity;
      }

      const cachedByIndex = urlIndexAccountCache.get(urlIndex);
      if (cachedByIndex && cachedByIndex.source === 'dom') {
        tabAccountCache.set(tabId, { urlIndex, identity: cachedByIndex });
        return cachedByIndex;
      }

      if (identity) {
        tabAccountCache.set(tabId, { urlIndex, identity });
        return identity;
      }

      if (tabUrl && detectPlatformFromUrl(tabUrl)) {
        const synth: AccountIdentity = {
          accountKey: fallbackAccountKey(tabUrl),
          label: buildAccountLabel(undefined, undefined, tabUrl),
          source: 'url-index',
        };
        tabAccountCache.set(tabId, { urlIndex, identity: synth });
        return synth;
      }

      return null;
    };

    const localStore = new IndexedDbCheckpointStore();
    const store = new HostMirroredCheckpointStore(localStore, hostClient, {
      resolveAccount: async (cp) => {
        if (cp.accountKey) {
          return { accountKey: cp.accountKey };
        }
        const tabId = cp.binding?.tabId;
        if (typeof tabId === 'number') {
          const acct = await resolveTabAccount(tabId).catch(() => null);
          if (acct) {
            return { accountKey: acct.accountKey, label: acct.label, source: acct.source };
          }
        }
        return null;
      },
      onRestored: (_accountKey, restored) => {
        if (restored > 0) {
          recentSessionsDirty = true;
          void broadcastDashboardState();
        }
      },
    });
    chrome.runtime.onSuspend?.addListener(() => {
      void store.flushPending();
    });
    const mcpCatalog = new McpCatalogRegistry();

    // Registry of background subagent worker tabs (`tabId -> TabMessagingAdapter`)
    // strictly isolated from all user-facing root conversation tabs.
    const workerAdaptersByTabId = new Map<number, TabMessagingAdapter>();
    const workerOwnerByTabId = new Map<number, number>();
    let workerTabGroupId: number | undefined;

    const workerTabIdSet: ReadonlySet<number> = {
      has: (id: number) => workerAdaptersByTabId.has(id),
      get size() {
        return workerAdaptersByTabId.size;
      },
      [Symbol.iterator]: () => workerAdaptersByTabId.keys(),
      entries: () => {
        throw new Error('Not implemented');
      },
      keys: () => workerAdaptersByTabId.keys(),
      values: () => workerAdaptersByTabId.keys(),
      forEach: (cb) => workerAdaptersByTabId.forEach((_v, k) => cb(k, k, workerTabIdSet)),
    };

    let nextWorkerLaunchAtMs = 0;

    const workerPool = new ManagedWorkerTabPool(
      async (_slotId, _subagentId, context) => {
        // Stagger simultaneous background tab launches slightly so Gemini Web doesn't receive
        // a burst of brand-new automated conversations in the exact same millisecond.
        const now = Date.now();
        const scheduledAt = Math.max(now, nextWorkerLaunchAtMs);
        nextWorkerLaunchAtMs = scheduledAt + WORKER_TAB_STAGGER_MS;
        if (scheduledAt > now) {
          await new Promise((r) => setTimeout(r, scheduledAt - now));
        }

        const prefs = await loadPreferences();
        const workerPlatform: WebModelPlatform =
          context?.platform ?? prefs.preferredPlatform ?? 'gemini';
        const createdTab = await chrome.tabs.create({
          url: getPlatformNewChatUrl(workerPlatform),
          active: false,
        });
        const workerTabId = createdTab.id;
        if (typeof workerTabId !== 'number') {
          throw new Error(`无法创建后台 ${getPlatformDisplayName(workerPlatform)} 工作标签页`);
        }

        workerTabGroupId = await groupBackgroundWorkerTab({
          workerTabId,
          existingGroupId: workerTabGroupId,
          windowId: createdTab.windowId,
          groupTabs:
            typeof chrome.tabs?.group === 'function'
              ? (opts) => chrome.tabs.group(opts)
              : null,
        });

        const workerAdapter = new TabMessagingAdapter();
        workerAdapter.setPreferredPlatform(workerPlatform);
        workerAdapter.setTargetTab(workerTabId, workerPlatform);
        workerAdaptersByTabId.set(workerTabId, workerAdapter);
        if (typeof context?.ownerTabId === 'number') {
          workerOwnerByTabId.set(workerTabId, context.ownerTabId);
        }

        try {
          await waitForModelTabReady(workerAdapter);
          await sendTopFrameContentCmd(workerTabId, {
            channel: 'gcb:content-cmd',
            cmd: 'suppressLauncher',
            suppressed: true,
          }).catch(() => undefined);
        } catch (err) {
          workerAdaptersByTabId.delete(workerTabId);
          workerOwnerByTabId.delete(workerTabId);
          await chrome.tabs.remove(workerTabId).catch(() => undefined);
          throw err;
        }

        return {
          tabId: workerTabId,
          adapter: workerAdapter,
          destroy: async () => {
            workerAdaptersByTabId.delete(workerTabId);
            workerOwnerByTabId.delete(workerTabId);
            if (workerAdaptersByTabId.size === 0) {
              workerTabGroupId = undefined;
            }
            await chrome.tabs.remove(workerTabId).catch(() => undefined);
          },
        };
      },
      DEFAULT_WORKER_CONCURRENCY,
      () => {
        sessionManager.syncAllSubagentSnapshots();
      },
    );

    const guardedTabPayloads = new Map<number, string>();

    function syncNavigationGuardForTab(
      tabId: number,
      cp: TaskCheckpoint | null,
      force = false,
    ): void {
      if (workerAdaptersByTabId.has(tabId)) return;
      const nextGuard = buildNavigationGuardState(cp);
      if (!nextGuard.active) {
        if (guardedTabPayloads.has(tabId) || force) {
          guardedTabPayloads.delete(tabId);
          void sendTopFrameContentCmd(tabId, {
            channel: 'gcb:content-cmd',
            cmd: 'setNavigationGuard',
            guard: { active: false },
          }).catch(() => undefined);
        }
        return;
      }
      const serialized = JSON.stringify(nextGuard);
      if (!force && guardedTabPayloads.get(tabId) === serialized) {
        return;
      }
      guardedTabPayloads.set(tabId, serialized);
      void sendTopFrameContentCmd(tabId, {
        channel: 'gcb:content-cmd',
        cmd: 'setNavigationGuard',
        guard: nextGuard,
      }).catch(() => undefined);
    }

    function refreshToolbarBadge(): void {
      if (typeof chrome === 'undefined' || !chrome.action?.setBadgeText) return;
      const liveCps = sessionManager.listLiveCheckpoints();
      const badge = deriveAggregateBadge(
        liveCps.length > 0 ? liveCps : [sessionManager.getFallbackLatestCheckpoint()],
      );
      chrome.action.setBadgeText({ text: badge.text }).catch(() => undefined);
      if (badge.text && chrome.action.setBadgeBackgroundColor) {
        chrome.action.setBadgeBackgroundColor({ color: badge.color }).catch(() => undefined);
      }
      if (badge.text && chrome.action.setBadgeTextColor) {
        chrome.action.setBadgeTextColor({ color: badge.textColor }).catch(() => undefined);
      }
    }

    const sessionManager = new MultiTaskSessionManager<TabMessagingAdapter>({
      host: hostClient,
      store,
      mcpCatalog,
      sharedWorkerPool: workerPool,
      createAdapter: () => new TabMessagingAdapter(workerTabIdSet),
      createOrchestrator: ({ runtime, scopedPool, host, mcpCatalog: catalog, policies }) =>
        new SubagentOrchestrator(host, scopedPool, {
          onStateChanged: () => {
            runtime.syncSubagentSnapshot();
          },
          pushRootMailbox: (notification) => {
            runtime.pushMailboxNotification(notification);
          },
          approvalPolicy: policies.approvalPolicy ?? 'ask',
          aiTimeoutMs: policies.aiTimeoutMs,
          aiTimeoutMaxRetries: policies.aiTimeoutMaxRetries,
          mcpCatalog: catalog,
        }),
      onSlotStateChanged: (slot, cp) => {
        refreshToolbarBadge();
        syncNavigationGuardForTab(slot.tabId, cp);
      },
      onAnyStateChanged: () => {
        void broadcastDashboardState();
      },
    });

    void loadPreferences().then((prefs) => {
      workerPool.setMaxConcurrency(prefs.maxConcurrentWorkers ?? DEFAULT_WORKER_CONCURRENCY);
      void sessionManager.applyDefaultPolicies(
        {
          approvalPolicy: prefs.approvalPolicy,
          aiTimeoutMs: prefs.aiTimeoutMs,
          aiTimeoutMaxRetries: prefs.aiTimeoutMaxRetries,
        },
        { applyApprovalToExisting: true },
      );
    });

    let hostConnected = false;
    let hostError: string | null = null;
    let hostInfo: HostHelloInfo | null = null;
    let outputFilter: OutputFilterSnapshot | null = null;
    let workspaces: WorkspaceSummary[] = [];
    let projects: LocalProjectRecord[] = [];
    let projectsLoaded = false;
    /** Newly picked workspaceIds inside an open Create/Edit Project modal before Save/Cancel. */
    const pendingDraftWorkspaceIds = new Set<string>();
    let mcpHub: McpHubSnapshot = mcpCatalog.getSnapshot();
    let mcpImportCandidates: McpImportCandidate[] = [];

    configureProjectsHostSync(async (explicit) => {
      await hostClient.setProjects(explicit);
    });

    /**
     * Pulls user-defined (multi-folder) projects from the native host so every browser profile
     * connected to the same host shows identical projects. The host is authoritative once its
     * `projects.json` exists; before that, this browser's local projects are migrated up.
     */
    async function pullProjectsFromHost(): Promise<void> {
      if (!projectsLoaded) {
        projects = await loadStoredProjects();
        projectsLoaded = true;
      }
      try {
        const res = await hostClient.getProjects();
        const localExplicit = selectExplicitProjects(projects);
        if (!res.exists) {
          if (localExplicit.length > 0) {
            await hostClient.setProjects(localExplicit);
            noteHostProjectsSynced(localExplicit);
          }
          return;
        }
        const hostExplicit = selectExplicitProjects(normalizeStoredProjects(res.projects));
        noteHostProjectsSynced(hostExplicit);
        if (serializeExplicitProjects(hostExplicit) !== serializeExplicitProjects(localExplicit)) {
          const autos = projects.filter((p) => p.autoFromWorkspace);
          projects = await saveStoredProjects([...hostExplicit, ...autos], { skipHost: true });
        }
      } catch {
        // Older host without `projects.get`/`projects.set`: keep browser-local projects only.
      }
    }

    async function syncProjectsWithWorkspaces(
      opts: { pullFromHost?: boolean } = {},
    ): Promise<LocalProjectRecord[]> {
      if (!projectsLoaded) {
        projects = await loadStoredProjects();
        projectsLoaded = true;
      }
      if (opts.pullFromHost) {
        await pullProjectsFromHost();
      }
      const visibleWorkspaces = workspaces.filter(
        (w) => !pendingDraftWorkspaceIds.has(w.workspaceId),
      );
      const { projects: reconciled, changed } = reconcileProjectsWithWorkspaces(
        projects,
        visibleWorkspaces,
      );
      projects = reconciled;
      if (changed) {
        projects = await saveStoredProjects(projects);
      }
      return projects;
    }

    function resolveRuntimeProjectInfo(opts: {
      projectId?: string | null;
      workspaceId?: string | null;
    }): {
      projectId?: string;
      projectNameOverride?: string;
      projectFolders?: ProjectFolderRef[];
    } {
      const proj = findProjectForWorkspaceOrId(projects, opts);
      if (!proj) return {};
      const folders = resolveProjectFolders(proj, workspaces);
      return {
        projectId: proj.projectId,
        projectNameOverride: proj.name,
        ...(folders.length > 0 ? { projectFolders: folders } : {}),
      };
    }

    function clearDeletedProjectOnSlots(deletedProjectId: string, replacementProjectId: string | null): void {
      for (const s of sessionManager.getAllSlots()) {
        if (s.selectedProjectId === deletedProjectId) {
          s.selectedProjectId = replacementProjectId;
        }
      }
    }

    const uiPorts = new Set<chrome.runtime.Port>();
    const portHostTabs = new Map<chrome.runtime.Port, ModelTabRef>();
    const portStandaloneTabIds = new Map<chrome.runtime.Port, number>();
    const standaloneTabFocus = new Map<number, number>();
    let sidePanelFocusTabId: number | null = null;
    let uiDisconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const deferredSyncTimers = new Map<number, ReturnType<typeof setTimeout>>();
    let cachedPersistedCheckpoints: TaskCheckpoint[] = [];
    let recentSessionsDirty = true;
    let lastRecentCacheSig = '';
    const cachedSidebarByTab = new Map<number, NativeSidebarConversation[]>();
    const cachedSidebarFetchedAtByTab = new Map<number, number>();
    const SIDEBAR_BROADCAST_CACHE_TTL_MS = 2500;
    const backfilledTitleCache = new Map<string, string>();
    const usageService = new GeminiUsageService({ activateTabAndWindow });

    function probeReady(tabId: number, platform: WebModelPlatform, timeoutMs = 15_000): Promise<void> {
      const probe = new TabMessagingAdapter();
      probe.setPreferredPlatform(platform);
      probe.setTargetTab(tabId, platform);
      return waitForModelTabReady(probe, timeoutMs);
    }

    async function readTabWorkbenchMode(tabId: number): Promise<InPageWorkbenchMode | null> {
      const resp = await sendTopFrameContentCmd<{
        ok: boolean;
        mode?: InPageWorkbenchMode;
      }>(tabId, { channel: 'gcb:content-cmd', cmd: 'getWorkbenchMode' }).catch(() => null);
      return resp?.ok && resp.mode ? resp.mode : null;
    }

    async function ensureInPageWorkbenchOpen(
      tabId: number,
      platform: WebModelPlatform,
      preferredMode?: InPageWorkbenchMode | null,
      waitTimeoutMs = 8_000,
    ): Promise<void> {
      await probeReady(tabId, platform, waitTimeoutMs).catch(() => undefined);
      const currentMode = await readTabWorkbenchMode(tabId);
      if (currentMode === 'full' || currentMode === 'split') {
        return;
      }
      const nextMode: InPageWorkbenchMode | 'open' =
        preferredMode === 'full' || preferredMode === 'split' ? preferredMode : 'open';
      await sendTopFrameContentCmd(tabId, {
        channel: 'gcb:content-cmd',
        cmd: 'setWorkbenchMode',
        mode: nextMode,
      }).catch(() => undefined);
    }

    async function resolveModelTabById(tabId: number): Promise<ModelTabRef | null> {
      if (workerAdaptersByTabId.has(tabId)) return null;
      const tabInfo = await chrome.tabs.get(tabId).catch(() => null);
      if (!tabInfo || typeof tabInfo.id !== 'number') return null;
      const platform = detectPlatformFromUrl(tabInfo.url);
      if (!platform) return null;
      return { tabId: tabInfo.id, platform };
    }

    async function resolveActiveModelTabAnyPlatform(): Promise<ModelTabRef | null> {
      const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
      for (const t of activeTabs) {
        if (typeof t.id !== 'number' || workerAdaptersByTabId.has(t.id)) {
          continue;
        }
        const p = detectPlatformFromUrl(t.url);
        if (p) return { tabId: t.id, platform: p };
      }
      return null;
    }

    async function findExistingPlatformTab(
      targetPlatform: WebModelPlatform,
      opts?: { preferIdle?: boolean; preferBlankNewChat?: boolean; excludeTabId?: number },
    ): Promise<ModelTabRef | null> {
      const isEligible = (tab: chrome.tabs.Tab): tab is chrome.tabs.Tab & { id: number } =>
        typeof tab.id === 'number' &&
        (opts?.excludeTabId === undefined || tab.id !== opts.excludeTabId) &&
        !workerAdaptersByTabId.has(tab.id) &&
        (!opts?.preferIdle || !sessionManager.isTabRunning(tab.id)) &&
        (!opts?.preferBlankNewChat ||
          (deriveTabConversationKey(targetPlatform, tab) === 'conv:new' &&
            !sessionManager.hasBoundCheckpoint(tab.id)));

      const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true }).catch(() => []);
      const activeMatch = activeTabs.find(
        (t) => isEligible(t) && isSupportedModelPageUrl(targetPlatform, t.url),
      );
      if (activeMatch && typeof activeMatch.id === 'number') {
        return { tabId: activeMatch.id, platform: targetPlatform };
      }

      const allMatching = await chrome.tabs
        .query({ url: getPlatformUrlPattern(targetPlatform) })
        .catch(() => []);
      const fallback = allMatching.find(
        (t) => isEligible(t) && isSupportedModelPageUrl(targetPlatform, t.url),
      );
      if (fallback && typeof fallback.id === 'number') {
        return { tabId: fallback.id, platform: targetPlatform };
      }
      return null;
    }

    async function findOrCreatePlatformTab(
      targetPlatform: WebModelPlatform,
      activateTab = false,
      opts?: {
        preferIdle?: boolean;
        preferBlankNewChat?: boolean;
        url?: string;
        excludeTabId?: number;
      },
    ): Promise<{ tabId: number; created: boolean }> {
      if (!opts?.url) {
        const existing = await findExistingPlatformTab(targetPlatform, {
          preferIdle: opts?.preferIdle,
          preferBlankNewChat: opts?.preferBlankNewChat,
          excludeTabId: opts?.excludeTabId,
        });
        if (existing) {
          if (activateTab) {
            await activateTabAndWindow(existing.tabId);
          }
          return { tabId: existing.tabId, created: false };
        }
      }

      const created = await chrome.tabs.create({
        url: opts?.url ?? getPlatformNewChatUrl(targetPlatform),
        active: activateTab,
      });
      if (typeof created.id !== 'number') {
        throw new Error(`无法打开 ${getPlatformDisplayName(targetPlatform)} 标签页`);
      }
      return { tabId: created.id, created: true };
    }

    function recordClientFocus(
      sender: chrome.runtime.MessageSender | undefined,
      modelTabId: number | null,
    ): void {
      if (resolveEmbeddedHostModelTab(sender)) return;
      const uiTabId = sender?.tab?.id;
      if (typeof uiTabId === 'number') {
        if (modelTabId === null) standaloneTabFocus.delete(uiTabId);
        else standaloneTabFocus.set(uiTabId, modelTabId);
      } else {
        sidePanelFocusTabId = modelTabId;
      }
    }

    async function resolveSenderTargetTab(
      sender: chrome.runtime.MessageSender | undefined,
      explicitTabId?: number,
      opts?: { fallbackAnyTab?: boolean; platformOverride?: WebModelPlatform },
    ): Promise<ModelTabRef | null> {
      const embedded = resolveEmbeddedHostModelTab(sender);
      if (embedded && !workerAdaptersByTabId.has(embedded.tabId)) {
        return embedded;
      }

      if (typeof explicitTabId === 'number') {
        const explicit = await resolveModelTabById(explicitTabId);
        if (explicit) return explicit;
      }

      const uiTabId = sender?.tab?.id;
      if (typeof uiTabId === 'number') {
        const focusedId = standaloneTabFocus.get(uiTabId);
        if (typeof focusedId === 'number') {
          const resolved = await resolveModelTabById(focusedId);
          if (resolved) return resolved;
          standaloneTabFocus.delete(uiTabId);
        }
      } else if (sidePanelFocusTabId !== null) {
        const resolved = await resolveModelTabById(sidePanelFocusTabId);
        if (resolved) return resolved;
        sidePanelFocusTabId = null;
      }

      if (opts?.fallbackAnyTab === false) {
        return null;
      }

      const activeAny = await resolveActiveModelTabAnyPlatform();
      if (activeAny && (!opts?.platformOverride || activeAny.platform === opts.platformOverride)) {
        return activeAny;
      }

      const recentSlot = sessionManager.getMostRecentSlot({ preferActive: true });
      if (recentSlot) {
        const resolved = await resolveModelTabById(recentSlot.tabId);
        if (resolved && (!opts?.platformOverride || resolved.platform === opts.platformOverride)) {
          return resolved;
        }
      }

      const prefs = await loadPreferences();
      const targetPlatform = opts?.platformOverride ?? prefs.preferredPlatform ?? 'gemini';
      const byPref = await findExistingPlatformTab(targetPlatform);
      if (byPref) return byPref;

      if (!opts?.platformOverride) {
        const altPlatform: WebModelPlatform = targetPlatform === 'aistudio' ? 'gemini' : 'aistudio';
        return findExistingPlatformTab(altPlatform);
      }
      return null;
    }

    /**
     * Resolves the authoritative slot for control actions (`pause`, `stop`, `decideApproval`,
     * `confirmSend`, steering, queue edits, subagents, jobs). If the requesting tab has no own
     * checkpoint but is viewing the exact same `conversationKey` actively owned by a sibling tab,
     * routes safely to that owning slot so mirrored tabs stay coherent.
     */
    async function resolveControlSlot(
      sender: chrome.runtime.MessageSender | undefined,
      explicitTabId?: number,
    ): Promise<{ slot: TabSessionSlot<TabMessagingAdapter>; target: ModelTabRef } | null> {
      const target = await resolveSenderTargetTab(sender, explicitTabId);
      if (!target) {
        const recent = sessionManager.getMostRecentSlot({ preferActive: true });
        if (!recent) return null;
        return { slot: recent, target: { tabId: recent.tabId, platform: recent.platform } };
      }

      const ownSlot = sessionManager.getOrCreateSlot(target.tabId, target.platform);
      if (ownSlot.runtime.getCheckpoint()) {
        return { slot: ownSlot, target };
      }

      const snapResp = await sendTopFrameContentCmd<{
        ok: boolean;
        snapshot?: ConversationSnapshot;
      }>(target.tabId, { channel: 'gcb:content-cmd', cmd: 'snapshot' }).catch(() => null);
      const convKey = snapResp?.ok ? snapResp.snapshot?.conversationKey : undefined;
      if (convKey && convKey !== 'conv:new') {
        const activeOwner = sessionManager.findConflictingActiveSlot(
          target.platform,
          convKey,
          target.tabId,
        );
        if (activeOwner) {
          return {
            slot: activeOwner,
            target: { tabId: activeOwner.tabId, platform: activeOwner.platform },
          };
        }
      }

      return { slot: ownSlot, target };
    }

    function isTrackedModelTab(tabId: number): boolean {
      if (workerAdaptersByTabId.has(tabId)) return false;
      if (sessionManager.hasSlot(tabId)) return true;
      if (sidePanelFocusTabId === tabId) return true;
      for (const h of portHostTabs.values()) {
        if (h.tabId === tabId) return true;
      }
      for (const focusedId of standaloneTabFocus.values()) {
        if (focusedId === tabId) return true;
      }
      return false;
    }

    function backfillMatchedNativeTitles(
      nativeList: readonly NativeSidebarConversation[] | undefined,
      recent: readonly SessionThreadSummary[] | undefined,
      activeCp: TaskCheckpoint | null,
      activeTab: BridgeDashboardState['activeTabGemini'],
    ): void {
      const titleByKey = new Map<string, string>();
      for (const nc of nativeList ?? []) {
        const cleaned = nc.title?.replace(/\s+/g, ' ').trim();
        if (cleaned && nc.conversationKey && nc.conversationKey !== 'conv:new') {
          titleByKey.set(`${nc.platform}::${nc.conversationKey}`, cleaned);
        }
      }
      const activeTitle = activeTab?.conversationTitle?.replace(/\s+/g, ' ').trim();
      if (
        activeTab &&
        activeTitle &&
        activeTab.conversationKey &&
        activeTab.conversationKey !== 'conv:new'
      ) {
        const ck = `${activeTab.platform ?? 'gemini'}::${activeTab.conversationKey}`;
        if (!titleByKey.has(ck)) {
          titleByKey.set(ck, activeTitle);
        }
      }
      if (titleByKey.size === 0) return;

      const candidates: Array<{
        platform: WebModelPlatform;
        conversationKey: string;
        sessionId: string;
      }> = [];
      for (const s of recent ?? []) {
        if (s.conversationKey && s.conversationKey !== 'conv:new') {
          candidates.push({
            platform: s.platform,
            conversationKey: s.conversationKey,
            sessionId: s.sessionId,
          });
        }
      }
      if (activeCp && activeCp.binding.conversationKey !== 'conv:new') {
        candidates.push({
          platform: activeCp.platform ?? 'gemini',
          conversationKey: activeCp.binding.conversationKey,
          sessionId: activeCp.sessionId,
        });
      }

      const seen = new Set<string>();
      for (const c of candidates) {
        const ck = `${c.platform}::${c.conversationKey}`;
        if (seen.has(ck)) continue;
        seen.add(ck);
        const nativeTitle = titleByKey.get(ck);
        if (!nativeTitle) continue;
        if (backfilledTitleCache.get(ck) === nativeTitle) continue;
        backfilledTitleCache.set(ck, nativeTitle);
        void store
          .loadCheckpoint(c.sessionId)
          .then(async (saved) => {
            if (saved && !saved.title?.trim()) {
              await store.updateCheckpointTitle(saved.sessionId, nativeTitle);
              recentSessionsDirty = true;
            }
          })
          .catch(() => undefined);
      }
    }

    async function ensureAccountHydrated(
      tabId: number,
      opts?: { waitForEmail?: boolean; force?: boolean },
    ): Promise<AccountIdentity | null> {
      const acct = await resolveTabAccount(tabId, { waitForEmail: opts?.waitForEmail }).catch(
        () => null,
      );
      if (!acct) return null;
      await store
        .hydrateAccount(
          { accountKey: acct.accountKey, label: acct.label, source: acct.source },
          { force: opts?.force },
        )
        .catch(() => undefined);
      return acct;
    }

    async function getRecentSessionsCached(
      accountKey?: string | null,
    ): Promise<SessionThreadSummary[]> {
      const sig = sessionManager.buildLiveStateSignature();
      if (recentSessionsDirty || sig !== lastRecentCacheSig) {
        try {
          cachedPersistedCheckpoints = await store.listCheckpoints();
          recentSessionsDirty = false;
          lastRecentCacheSig = sig;
        } catch {
          // Keep last good persisted list on transient IDB error
        }
      }
      const scoped = accountKey
        ? cachedPersistedCheckpoints.filter((cp) => !cp.accountKey || cp.accountKey === accountKey)
        : cachedPersistedCheckpoints;
      return sessionManager.mergeLiveSlotsIntoRecentSessions(scoped, 50, accountKey);
    }

    async function hasPersistedWorkbenchConversation(
      platform: WebModelPlatform,
      conversationKey: string,
      accountKey?: string | null,
    ): Promise<boolean> {
      if (!conversationKey || conversationKey === 'conv:new') {
        return false;
      }
      const list = await store
        .loadCheckpointsForConversation(platform, conversationKey)
        .catch(() => []);
      return list.some(
        (item) =>
          !isExternalNonWorkbenchCheckpoint(item) &&
          (!accountKey || !item.accountKey || item.accountKey === accountKey),
      );
    }

    async function syncTabConversationHistory(
      target: ModelTabRef | null | undefined,
      opts: { retryIfEmpty?: boolean; ignoreSuppression?: boolean } = {},
    ): Promise<TaskCheckpoint | null> {
      await recoveryReady;
      const resolved = target ?? (await resolveActiveModelTabAnyPlatform());
      if (!resolved || workerAdaptersByTabId.has(resolved.tabId)) {
        return null;
      }

      const slot = sessionManager.getOrCreateSlot(resolved.tabId, resolved.platform);
      const curCp = slot.runtime.getCheckpoint();
      if (curCp && isActiveAgentState(curCp.state)) {
        return curCp;
      }

      const run = async (): Promise<TaskCheckpoint | null> => {
        const latestCur = slot.runtime.getCheckpoint();
        if (latestCur && isActiveAgentState(latestCur.state)) {
          return latestCur;
        }
        const snapResp = await sendTopFrameContentCmd<{
          ok: boolean;
          snapshot?: ConversationSnapshot;
        }>(resolved.tabId, { channel: 'gcb:content-cmd', cmd: 'snapshot' }).catch(() => null);
        if (!snapResp?.ok || !snapResp.snapshot) {
          return slot.runtime.getCheckpoint();
        }
        const snap = snapResp.snapshot;
        const compositeKey = `${resolved.platform}::${snap.conversationKey}`;
        if (!opts.ignoreSuppression && slot.suppressedAutoSyncKey) {
          if (slot.suppressedAutoSyncKey === compositeKey) {
            return slot.runtime.getCheckpoint();
          }
          slot.suppressedAutoSyncKey = null;
        }

        // Prevent a duplicate idle tab viewing another tab's actively running conversation
        // from overwriting the running tab's authoritative checkpoint in the shared DB!
        if (
          snap.conversationKey !== 'conv:new' &&
          sessionManager.findConflictingActiveSlot(
            resolved.platform,
            snap.conversationKey,
            resolved.tabId,
          )
        ) {
          return slot.runtime.getCheckpoint();
        }

        // Hydrate this Google account's durable Host DB BEFORE checking known Workbench sessions
        // so a wiped IndexedDB is restored with full messages, modifiedFiles, and activity logs.
        const tabAccount = await ensureAccountHydrated(resolved.tabId, { waitForEmail: true });

        const curMatchesThisWorkbenchConv = Boolean(
          latestCur &&
            !isExternalNonWorkbenchCheckpoint(latestCur) &&
            (latestCur.platform ?? 'gemini') === resolved.platform &&
            latestCur.binding.conversationKey === snap.conversationKey,
        );
        const isKnownWorkbenchConv =
          snap.conversationKey !== 'conv:new' &&
          (curMatchesThisWorkbenchConv ||
            (await hasPersistedWorkbenchConversation(
              resolved.platform,
              snap.conversationKey,
              tabAccount?.accountKey,
            )));

        // External (non-Workbench) conversation: never read/import its DOM transcript or save a checkpoint.
        // Only detach an idle previous Workbench checkpoint if this tab navigated away to an external chat.
        if (snap.conversationKey !== 'conv:new' && !isKnownWorkbenchConv) {
          if (latestCur) {
            await slot.runtime.syncConversationHistory({
              platform: resolved.platform,
              conversationKey: snap.conversationKey,
              tabId: resolved.tabId,
              documentId: snap.documentId,
              route: snap.route,
              workspaceId: '',
              ...(tabAccount ? { accountKey: tabAccount.accountKey } : {}),
              transcript: null,
            });
          }
          return slot.runtime.getCheckpoint();
        }

        let transcript: ConversationTranscript | null = null;
        if (snap.conversationKey !== 'conv:new' && isKnownWorkbenchConv) {
          const trResp = await sendTopFrameContentCmd<{
            ok: boolean;
            transcript?: ConversationTranscript;
          }>(resolved.tabId, { channel: 'gcb:content-cmd', cmd: 'readTranscript' }).catch(
            () => null,
          );
          if (trResp?.ok && trResp.transcript) {
            transcript = trResp.transcript;
          }
        }

        const prefs = await loadPreferences();
        const wsId =
          sessionManager.getEffectiveWorkspaceId(
            resolved.tabId,
            prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null,
          ) ?? '';
        const wsName =
          workspaces.find((w) => w.workspaceId === wsId)?.name ??
          workspaces[0]?.name ??
          '当前项目';

        const synced = await slot.runtime.syncConversationHistory({
          platform: resolved.platform,
          conversationKey: snap.conversationKey,
          tabId: resolved.tabId,
          documentId: snap.documentId,
          route: snap.route,
          conversationTitle: snap.conversationTitle ?? null,
          workspaceId: wsId,
          ...(tabAccount ? { accountKey: tabAccount.accountKey } : {}),
          projectName: wsName,
          os: hostInfo?.os ?? 'windows',
          mode: prefs.mode,
          autoSend: prefs.autoSend,
          agentAllowedCommands: prefs.agentAllowedCommands,
          transcript,
        });

        if (
          synced?.binding.workspaceId &&
          workspaces.some((w) => w.workspaceId === synced.binding.workspaceId)
        ) {
          slot.selectedWorkspaceId = synced.binding.workspaceId;
        }

        // First inspect left Gemini/AI Studio live state: if the Workbench is not running local commands
        // and is currently stopped (`PAUSED`) while the bound left conversation is still generating,
        // synchronize session state and resume live listening before any further UI/recovery handling.
        if (
          synced &&
          synced.state === 'PAUSED' &&
          (snap.generating || snap.cloudToolBusy || Boolean(snap.nativeConfirmationPending))
        ) {
          const reconciled = await slot.runtime
            .reconcileWithLivePageSnapshot(snap, {
              platform: resolved.platform,
              tabId: resolved.tabId,
              source: 'history_sync',
            })
            .catch(() => false);
          if (reconciled) {
            recentSessionsDirty = true;
            return slot.runtime.getCheckpoint();
          }
        }

        if (
          opts.retryIfEmpty &&
          isKnownWorkbenchConv &&
          (!transcript || transcript.turns.length === 0)
        ) {
          const prevTimer = deferredSyncTimers.get(resolved.tabId);
          if (prevTimer) clearTimeout(prevTimer);
          const timer = setTimeout(() => {
            deferredSyncTimers.delete(resolved.tabId);
            void syncTabConversationHistory(resolved, {
              retryIfEmpty: false,
              ignoreSuppression: opts.ignoreSuppression,
            }).then(() => broadcastDashboardState());
          }, 1100);
          deferredSyncTimers.set(resolved.tabId, timer);
        }

        return synced;
      };

      const chained = (slot.syncInFlight ?? Promise.resolve(null)).then(run, run);
      slot.syncInFlight = chained;
      try {
        return await chained;
      } finally {
        if (slot.syncInFlight === chained) {
          slot.syncInFlight = null;
        }
      }
    }

    async function refreshHostConnection(): Promise<void> {
      try {
        hostInfo = await hostClient.hello();
        outputFilter =
          hostInfo.outputFilter ??
          (await hostClient.getOutputFilterConfig().catch(() => null));
        workspaces = await hostClient.listWorkspaces();
        await syncProjectsWithWorkspaces({ pullFromHost: true });
        const prefs = await loadPreferences();
        const wsId = prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null;
        try {
          mcpHub = await hostClient.listMcpServers(wsId);
          mcpCatalog.updateSnapshot(mcpHub);
        } catch {
          // Keep existing snapshot if MCP refresh fails
        }
        hostConnected = true;
        hostError = null;
        // Re-hydrate connected tabs' per-account Host DBs and flush any queued offline uploads.
        const tabIdsToHydrate = new Set<number>();
        for (const h of portHostTabs.values()) tabIdsToHydrate.add(h.tabId);
        for (const s of sessionManager.getAllSlots()) tabIdsToHydrate.add(s.tabId);
        if (sidePanelFocusTabId !== null) tabIdsToHydrate.add(sidePanelFocusTabId);
        for (const focusedId of standaloneTabFocus.values()) tabIdsToHydrate.add(focusedId);
        if (tabIdsToHydrate.size > 0) {
          let restoredAny = false;
          await Promise.all(
            Array.from(tabIdsToHydrate).map(async (tid) => {
              const acct = await resolveTabAccount(tid).catch(() => null);
              if (!acct) return;
              const res = await store
                .hydrateAccount(
                  { accountKey: acct.accountKey, label: acct.label, source: acct.source },
                  { force: true },
                )
                .catch(() => null);
              if (res && res.restored > 0) {
                restoredAny = true;
                if (!sessionManager.isTabRunning(tid)) {
                  const ref = await resolveModelTabById(tid);
                  if (ref) {
                    await syncTabConversationHistory(ref, { retryIfEmpty: false }).catch(
                      () => undefined,
                    );
                  }
                }
              }
            }),
          );
          if (restoredAny) {
            recentSessionsDirty = true;
          }
        }
        void store.flushPending();
      } catch (err) {
        hostConnected = false;
        hostInfo = null;
        hostError = err instanceof Error ? err.message : String(err);
      }
      await broadcastDashboardState();
    }

    hostClient.onDisconnect((reason) => {
      hostConnected = false;
      hostError = reason;
      void broadcastDashboardState();
    });

    sessionManager.setGlobalUiConnected(false);
    const recoveryReady = sessionManager
      .recoverAllInterruptedCheckpoints()
      .then(() => {
        recentSessionsDirty = true;
        refreshToolbarBadge();
      })
      .catch(() => undefined);

    chrome.tabs.onRemoved?.addListener((closedTabId) => {
      const wasWorker = workerAdaptersByTabId.delete(closedTabId);
      const ownerTabId = workerOwnerByTabId.get(closedTabId);
      workerOwnerByTabId.delete(closedTabId);
      if (workerAdaptersByTabId.size === 0) {
        workerTabGroupId = undefined;
      }
      if (wasWorker) {
        void sessionManager.handleWorkerTabClosed(closedTabId, ownerTabId);
        return;
      }

      standaloneTabFocus.delete(closedTabId);
      for (const [uiTabId, focusedModelTabId] of Array.from(standaloneTabFocus.entries())) {
        if (focusedModelTabId === closedTabId) {
          standaloneTabFocus.delete(uiTabId);
        }
      }
      if (sidePanelFocusTabId === closedTabId) {
        sidePanelFocusTabId = null;
      }
      guardedTabPayloads.delete(closedTabId);
      const pendingSync = deferredSyncTimers.get(closedTabId);
      if (pendingSync) {
        clearTimeout(pendingSync);
        deferredSyncTimers.delete(closedTabId);
      }
      cachedSidebarByTab.delete(closedTabId);
      cachedSidebarFetchedAtByTab.delete(closedTabId);
      tabAccountCache.delete(closedTabId);

      void sessionManager.handleTabClosed(closedTabId).then((hadSlot) => {
        if (hadSlot) {
          recentSessionsDirty = true;
          refreshToolbarBadge();
          void broadcastDashboardState();
        }
      });
    });

    chrome.tabs.onUpdated?.addListener((updatedTabId, changeInfo) => {
      if (workerAdaptersByTabId.has(updatedTabId)) {
        return;
      }
      if (changeInfo.status === 'complete') {
        const slot = sessionManager.getSlot(updatedTabId);
        if (slot) {
          syncNavigationGuardForTab(updatedTabId, slot.runtime.getCheckpoint(), true);
        }
        if (uiPorts.size > 0 && isTrackedModelTab(updatedTabId)) {
          void chrome.tabs
            .get(updatedTabId)
            .then((tabInfo) => {
              const p = detectPlatformFromUrl(tabInfo?.url);
              if (p) {
                return syncTabConversationHistory(
                  { tabId: updatedTabId, platform: p },
                  { retryIfEmpty: true },
                );
              }
              return undefined;
            })
            .catch(() => undefined);
        }
      }
      if (changeInfo.url && uiPorts.size > 0 && isTrackedModelTab(updatedTabId)) {
        void broadcastDashboardState();
      }
    });

    function hasNonEmbeddedUiPorts(): boolean {
      for (const port of uiPorts) {
        if (!portHostTabs.has(port)) return true;
      }
      return false;
    }

    async function resolveFocusedBrowserTabId(): Promise<number | null> {
      const focused = await chrome.tabs
        .query({ active: true, lastFocusedWindow: true })
        .catch(() => []);
      const focusedId = focused.find((t) => typeof t.id === 'number')?.id;
      if (typeof focusedId === 'number') return focusedId;
      const current = await chrome.tabs
        .query({ active: true, currentWindow: true })
        .catch(() => []);
      const currentId = current.find((t) => typeof t.id === 'number')?.id;
      return typeof currentId === 'number' ? currentId : null;
    }

    chrome.tabs.onActivated?.addListener((activeInfo) => {
      if (uiPorts.size === 0 || workerAdaptersByTabId.has(activeInfo.tabId)) {
        return;
      }
      void chrome.tabs
        .get(activeInfo.tabId)
        .then(async (tabInfo) => {
          const p = detectPlatformFromUrl(tabInfo?.url);
          if (!p) {
            if (hasNonEmbeddedUiPorts()) {
              await broadcastDashboardState();
            }
            return;
          }
          // Side Panel tracks whichever Gemini/AI Studio tab the user focuses — even while other tabs run!
          sidePanelFocusTabId = activeInfo.tabId;
          if (!sessionManager.isTabRunning(activeInfo.tabId)) {
            await syncTabConversationHistory({ tabId: activeInfo.tabId, platform: p });
          }
          await broadcastDashboardState();
        })
        .catch(() => undefined);
    });

    chrome.windows?.onFocusChanged?.addListener((windowId) => {
      if (
        windowId === chrome.windows.WINDOW_ID_NONE ||
        uiPorts.size === 0 ||
        !hasNonEmbeddedUiPorts()
      ) {
        return;
      }
      void broadcastDashboardState();
    });

    async function buildDashboardState(
      preferredTarget?: ModelTabRef | null,
      opts?: { includeInPageMode?: boolean; allowCachedSidebar?: boolean },
    ): Promise<BridgeDashboardState> {
      const basePreferences = await loadPreferences();
      const target =
        preferredTarget !== undefined
          ? preferredTarget
          : await resolveSenderTargetTab(undefined);

      const slot = target ? sessionManager.getSlot(target.tabId) : undefined;
      let cp: TaskCheckpoint | null =
        slot?.runtime.getCheckpoint() ??
        (target ? null : sessionManager.getFallbackLatestCheckpoint());
      if (cp && isExternalNonWorkbenchCheckpoint(cp)) {
        cp = null;
      }

      let activeTabGemini: BridgeDashboardState['activeTabGemini'] = null;
      let liveSnapshot: ConversationSnapshot | null = null;
      let mirroredFromSibling = false;
      let inPageWorkbenchMode: InPageWorkbenchMode | undefined;
      let sidebarConversations: NativeSidebarConversation[] | undefined;
      let account: AccountIdentity | null = null;

      if (target) {
        account = await resolveTabAccount(target.tabId).catch(() => null);
        if (account && hostConnected) {
          void store.hydrateAccount({
            accountKey: account.accountKey,
            label: account.label,
            source: account.source,
          });
        }
        try {
          const resp = await sendTopFrameContentCmd<{
            ok: boolean;
            snapshot?: ConversationSnapshot;
          }>(target.tabId, { channel: 'gcb:content-cmd', cmd: 'snapshot' });
          if (resp?.ok && resp.snapshot) {
            liveSnapshot = resp.snapshot;
            // If this idle tab manually opened the exact same URL actively owned by a sibling tab,
            // mirror the live checkpoint read-through so the user sees live truth rather than blank state.
            if (!cp && resp.snapshot.conversationKey !== 'conv:new') {
              const activeOwner = sessionManager.findConflictingActiveSlot(
                target.platform,
                resp.snapshot.conversationKey,
                target.tabId,
              );
              if (activeOwner) {
                const ownerCp = activeOwner.runtime.getCheckpoint();
                if (ownerCp && !isExternalNonWorkbenchCheckpoint(ownerCp)) {
                  cp = ownerCp;
                  mirroredFromSibling = true;
                }
              }
            }
            if (
              !mirroredFromSibling &&
              slot &&
              cp &&
              cp.state === 'PAUSED' &&
              (liveSnapshot.generating ||
                liveSnapshot.cloudToolBusy ||
                Boolean(liveSnapshot.nativeConfirmationPending))
            ) {
              const syncedRunning = await slot.runtime
                .reconcileWithLivePageSnapshot(liveSnapshot, {
                  platform: target.platform,
                  tabId: target.tabId,
                  source: 'dashboard_sync',
                })
                .catch(() => false);
              if (syncedRunning) {
                recentSessionsDirty = true;
                cp = slot.runtime.getCheckpoint();
              }
            }
            activeTabGemini = {
              tabId: target.tabId,
              platform: target.platform,
              conversationKey: resp.snapshot.conversationKey,
              ...(resp.snapshot.conversationTitle
                ? { conversationTitle: resp.snapshot.conversationTitle }
                : {}),
              documentId: resp.snapshot.documentId,
              generating: resp.snapshot.generating,
              hasDraft: resp.snapshot.draft.length > 0,
              hasUnsentCurrentRoundDraft: Boolean(
                cp &&
                  !mirroredFromSibling &&
                  !cp.pendingOutboundText &&
                  !resp.snapshot.generating &&
                  resp.snapshot.conversationKey === cp.binding.conversationKey &&
                  isUnsentGcbDraftForRound(resp.snapshot.draft, {
                    sessionId: cp.sessionId,
                    requestId: cp.requestId,
                    round: cp.round,
                  }),
              ),
              nativeConfirmationPending: resp.snapshot.nativeConfirmationPending ?? null,
              boundToCurrentTab: !mirroredFromSibling,
            };
          }
          const cachedSidebar = cachedSidebarByTab.get(target.tabId);
          const cachedSidebarAt = cachedSidebarFetchedAtByTab.get(target.tabId) ?? 0;
          const canReuseSidebar = Boolean(
            opts?.allowCachedSidebar &&
              cachedSidebar &&
              Date.now() - cachedSidebarAt < SIDEBAR_BROADCAST_CACHE_TTL_MS,
          );
          if (canReuseSidebar) {
            sidebarConversations = cachedSidebar;
          } else {
            const sideResp = await sendTopFrameContentCmd<{
              ok: boolean;
              conversations?: NativeSidebarConversation[];
              activeTitle?: string | null;
            }>(target.tabId, { channel: 'gcb:content-cmd', cmd: 'getSidebarConversations' }).catch(
              () => null,
            );
            if (sideResp?.ok && Array.isArray(sideResp.conversations)) {
              sidebarConversations = sideResp.conversations;
              cachedSidebarByTab.set(target.tabId, sideResp.conversations);
              cachedSidebarFetchedAtByTab.set(target.tabId, Date.now());
              if (activeTabGemini && !activeTabGemini.conversationTitle && sideResp.activeTitle) {
                activeTabGemini.conversationTitle = sideResp.activeTitle;
              }
            } else {
              sidebarConversations = cachedSidebar;
            }
          }
          if (opts?.includeInPageMode) {
            const modeVal = await readTabWorkbenchMode(target.tabId);
            if (modeVal) inPageWorkbenchMode = modeVal;
          }
        } catch {
          activeTabGemini = null;
        }
      }

      const isLiveOrPausedCp = Boolean(
        cp && (isActiveAgentState(cp.state) || cp.state === 'PAUSED' || cp.state === 'STOPPING'),
      );
      const hasAuthorizedBoundWs = Boolean(
        cp &&
          cp.state !== 'IDLE' &&
          cp.binding.workspaceId &&
          workspaces.some((w) => w.workspaceId === cp.binding.workspaceId),
      );
      const effectiveWorkspaceId =
        (hasAuthorizedBoundWs ? cp!.binding.workspaceId : null) ??
        slot?.selectedWorkspaceId ??
        basePreferences.selectedWorkspaceId;
      const boundProject = hasAuthorizedBoundWs
        ? findProjectForWorkspaceOrId(projects, {
            projectId: cp?.projectId,
            workspaceId: cp?.binding.workspaceId,
          })
        : undefined;
      const effectiveProjectId =
        boundProject?.projectId ??
        (slot?.selectedProjectId && projects.some((p) => p.projectId === slot.selectedProjectId)
          ? slot.selectedProjectId
          : null) ??
        (basePreferences.selectedProjectId &&
        projects.some((p) => p.projectId === basePreferences.selectedProjectId)
          ? basePreferences.selectedProjectId
          : null) ??
        findProjectForWorkspaceOrId(projects, { workspaceId: effectiveWorkspaceId })?.projectId ??
        projects[0]?.projectId ??
        null;
      const effectivePreferences = {
        ...basePreferences,
        selectedWorkspaceId: effectiveWorkspaceId,
        selectedProjectId: effectiveProjectId,
        ...(isLiveOrPausedCp && cp
          ? {
              mode: cp.mode ?? basePreferences.mode,
              approvalPolicy: cp.approvalPolicy ?? basePreferences.approvalPolicy,
              autoSend:
                typeof cp.autoSend === 'boolean' ? cp.autoSend : basePreferences.autoSend,
            }
          : {}),
      };

      const browserActiveTabId = await resolveFocusedBrowserTabId();
      const recentSessions = await getRecentSessionsCached(account?.accountKey);
      const activeTasks = sessionManager.listLiveTaskSummaries(account?.accountKey);
      if (target && liveSnapshot && activeTabGemini) {
        const knownWorkbenchKeys = new Set<string>();
        for (const s of recentSessions) {
          knownWorkbenchKeys.add(`${s.platform}::${s.conversationKey}`);
        }
        for (const t of activeTasks) {
          if (t.conversationKey && t.conversationKey !== 'conv:new') {
            knownWorkbenchKeys.add(`${t.platform}::${t.conversationKey}`);
          }
        }
        const isExternal = isExternalTabConversation({
          platform: target.platform,
          snapshot: liveSnapshot,
          tabId: target.tabId,
          checkpoint: cp,
          knownWorkbenchConversationKeys: knownWorkbenchKeys,
        });
        activeTabGemini = {
          ...activeTabGemini,
          boundToCurrentTab: !mirroredFromSibling && !isExternal,
          ...(isExternal ? { isExternalConversation: true } : {}),
        };
      }
      backfillMatchedNativeTitles(sidebarConversations, recentSessions, cp, activeTabGemini);

      return {
        hostConnected,
        hostError,
        hostInfo,
        outputFilter,
        workspaces,
        projects,
        preferences: effectivePreferences,
        mcpHub: mcpCatalog.getSnapshot(),
        mcpImportCandidates,
        activeTabGemini,
        browserActiveTabId,
        inPageWorkbenchMode,
        account,
        checkpoint: cp,
        activeTasks,
        recentSessions,
        ...(sidebarConversations ? { sidebarConversations } : {}),
      };
    }

    let broadcastInFlight: Promise<void> | null = null;
    let broadcastNeedsRerun = false;

    async function runSingleBroadcastPass(): Promise<void> {
      if (uiPorts.size === 0) return;
      const stateCache = new Map<string, BridgeDashboardState>();
      let defaultTargetResolved = false;
      let defaultTarget: ModelTabRef | null = null;

      for (const port of Array.from(uiPorts)) {
        try {
          const embeddedHost = portHostTabs.get(port);
          let target: ModelTabRef | null = null;
          const includeInPageMode = Boolean(embeddedHost);

          if (embeddedHost) {
            target = embeddedHost;
          } else {
            const standaloneUiTabId = portStandaloneTabIds.get(port);
            const focusedId =
              standaloneUiTabId !== undefined
                ? standaloneTabFocus.get(standaloneUiTabId)
                : sidePanelFocusTabId ?? undefined;
            if (typeof focusedId === 'number') {
              target = await resolveModelTabById(focusedId);
              if (!target) {
                if (standaloneUiTabId !== undefined) {
                  standaloneTabFocus.delete(standaloneUiTabId);
                } else {
                  sidePanelFocusTabId = null;
                }
              }
            }
            if (!target) {
              if (!defaultTargetResolved) {
                defaultTarget = await resolveSenderTargetTab(undefined);
                defaultTargetResolved = true;
              }
              target = defaultTarget;
            }
          }

          const cacheKey = `${target ? target.tabId : 'none'}:${includeInPageMode ? '1' : '0'}`;
          let stateToSend = stateCache.get(cacheKey);
          if (!stateToSend) {
            stateToSend = await buildDashboardState(target, {
              includeInPageMode,
              allowCachedSidebar: true,
            });
            stateCache.set(cacheKey, stateToSend);
          }
          port.postMessage({ channel: 'gcb:dashboard-state', state: stateToSend });
        } catch {
          uiPorts.delete(port);
          portHostTabs.delete(port);
          portStandaloneTabIds.delete(port);
        }
      }
    }

    async function broadcastDashboardState(): Promise<void> {
      if (uiPorts.size === 0) return;
      if (broadcastInFlight) {
        broadcastNeedsRerun = true;
        await broadcastInFlight;
        return;
      }
      const runLoop = (async () => {
        try {
          do {
            broadcastNeedsRerun = false;
            await runSingleBroadcastPass();
          } while (broadcastNeedsRerun && uiPorts.size > 0);
        } finally {
          broadcastInFlight = null;
        }
      })();
      broadcastInFlight = runLoop;
      await runLoop;
    }

    chrome.runtime.onConnect.addListener((port) => {
      if (port.name !== SIDEPANEL_PORT_NAME) return;
      if (!port.sender || !isTrustedExtensionUiSender(port.sender)) {
        port.disconnect();
        return;
      }

      if (uiDisconnectTimer) {
        clearTimeout(uiDisconnectTimer);
        uiDisconnectTimer = null;
      }

      uiPorts.add(port);
      const embeddedHost = resolveEmbeddedHostModelTab(port.sender);
      if (embeddedHost && !workerAdaptersByTabId.has(embeddedHost.tabId)) {
        portHostTabs.set(port, embeddedHost);
        const slot = sessionManager.getOrCreateSlot(embeddedHost.tabId, embeddedHost.platform);
        syncNavigationGuardForTab(embeddedHost.tabId, slot.runtime.getCheckpoint(), true);
      } else if (typeof port.sender.tab?.id === 'number') {
        portStandaloneTabIds.set(port, port.sender.tab.id);
      }

      sessionManager.setGlobalUiConnected(true);
      void recoveryReady.then(async () => {
        if (embeddedHost && !workerAdaptersByTabId.has(embeddedHost.tabId)) {
          const slot = sessionManager.getSlot(embeddedHost.tabId);
          if (slot) {
            syncNavigationGuardForTab(embeddedHost.tabId, slot.runtime.getCheckpoint(), true);
          }
        }
        await refreshHostConnection();
        const initialTarget = embeddedHost ?? (await resolveSenderTargetTab(port.sender));
        if (initialTarget && !sessionManager.isTabRunning(initialTarget.tabId)) {
          await syncTabConversationHistory(initialTarget, { retryIfEmpty: true });
        }
        await broadcastDashboardState();
      });

      port.onMessage.addListener((raw: unknown) => {
        if (!raw || typeof raw !== 'object') return;
        const payload = raw as { channel?: string; tabId?: unknown };
        if (payload.channel === 'gcb:ping') {
          try {
            port.postMessage({ channel: 'gcb:pong', ts: Date.now() });
          } catch {
            // ignore
          }
        } else if (payload.channel === 'gcb:focus-tab' && !portHostTabs.has(port)) {
          const nextTabId = typeof payload.tabId === 'number' ? payload.tabId : null;
          recordClientFocus(port.sender, nextTabId);
          void broadcastDashboardState();
        }
      });

      port.onDisconnect.addListener(() => {
        uiPorts.delete(port);
        portHostTabs.delete(port);
        portStandaloneTabIds.delete(port);
        if (uiPorts.size === 0) {
          // Debounce disconnect briefly so Side Panel <-> in-page switch or port reconnect never pauses mid-turn.
          if (uiDisconnectTimer) clearTimeout(uiDisconnectTimer);
          uiDisconnectTimer = setTimeout(() => {
            uiDisconnectTimer = null;
            if (uiPorts.size === 0 && !sessionManager.isAnySlotReloadingForResume()) {
              sessionManager.setGlobalUiConnected(false);
            }
          }, 2500);
        }
      });
    });

    chrome.runtime.onMessage.addListener((raw: unknown, sender, sendResponse) => {
      if (!raw || typeof raw !== 'object') return false;
      const channel = (raw as { channel?: string }).channel;

      if (channel === 'gcb:adapter-event') {
        const senderPlatform = detectTrustedModelPlatform(sender);
        if (!senderPlatform || !isTrustedModelTabSender(sender)) {
          return false;
        }
        const msg = raw as ContentToBackgroundMessage;
        const tabId = sender.tab.id;
        const workerTarget = workerAdaptersByTabId.get(tabId);
        if (workerTarget) {
          workerTarget.dispatchFromTrustedTab(tabId, sender.documentId, msg.event, senderPlatform);
        } else {
          // Strictly dispatch ONLY to this exact tab's runtime slot — zero cross-tab leakage!
          sessionManager.dispatchAdapterEvent(tabId, sender.documentId, msg.event, senderPlatform);
          if (msg.event.type === 'route_changed' && uiPorts.size > 0 && isTrackedModelTab(tabId)) {
            cachedSidebarFetchedAtByTab.delete(tabId);
            void syncTabConversationHistory(
              { tabId, platform: senderPlatform },
              { retryIfEmpty: true },
            ).finally(() => {
              void broadcastDashboardState();
            });
          }
        }
        return false;
      }

      if (channel === 'gcb:ui-action') {
        if (!isTrustedExtensionUiSender(sender)) {
          sendResponse({ ok: false, error: 'Untrusted UI action sender rejected' });
          return false;
        }

        const msg = raw as SidePanelActionMessage;
        const senderHostTab = resolveEmbeddedHostModelTab(sender);
        const isEmbedded = Boolean(senderHostTab && !workerAdaptersByTabId.has(senderHostTab.tabId));
        const isStandaloneWorkbench = !isEmbedded && typeof sender.tab?.id === 'number';
        const isSidePanel = !isEmbedded && !isStandaloneWorkbench;

        const stateFor = async (
          explicitTarget?: ModelTabRef | null,
        ): Promise<BridgeDashboardState> => {
          const target =
            explicitTarget !== undefined
              ? explicitTarget
              : await resolveSenderTargetTab(sender, msg.targetTabId);
          return buildDashboardState(target, { includeInPageMode: isEmbedded });
        };

        void (async () => {
          try {
            await recoveryReady;
            switch (msg.action) {
              case 'getState': {
                sendResponse({ ok: true, state: await stateFor() });
                break;
              }
              case 'openSetupPage': {
                await chrome.tabs.create({ url: chrome.runtime.getURL('/setup.html') });
                sendResponse({ ok: true, state: await stateFor() });
                break;
              }
              case 'openActivityPage': {
                const target = await resolveSenderTargetTab(sender, msg.targetTabId);
                const baseUrl = chrome.runtime.getURL('/activity.html');
                const url = target ? `${baseUrl}?tabId=${target.tabId}` : baseUrl;
                await chrome.tabs.create({ url });
                sendResponse({ ok: true, state: await stateFor(target) });
                break;
              }
              case 'openWorkbenchPage': {
                if (msg.standalone) {
                  await chrome.tabs.create({ url: chrome.runtime.getURL('/workbench.html') });
                  sendResponse({ ok: true, state: await stateFor() });
                  break;
                }
                const prefs = await loadPreferences();
                const fallbackPlatform = prefs.preferredPlatform ?? 'gemini';
                let target = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                if (!target) {
                  target = await resolveActiveModelTabAnyPlatform();
                }
                if (!target) {
                  const found = await findOrCreatePlatformTab(fallbackPlatform, true);
                  target = { tabId: found.tabId, platform: fallbackPlatform };
                } else {
                  await activateTabAndWindow(target.tabId);
                }

                await probeReady(target.tabId, target.platform, 10_000);
                sessionManager.getOrCreateSlot(target.tabId, target.platform);
                recordClientFocus(sender, target.tabId);

                await sendTopFrameContentCmd(target.tabId, {
                  channel: 'gcb:content-cmd',
                  cmd: 'setWorkbenchMode',
                  mode: msg.mode ?? 'open',
                });
                sendResponse({
                  ok: true,
                  state: await buildDashboardState(target, { includeInPageMode: true }),
                });
                break;
              }
              case 'setInPageWorkbenchMode': {
                const target = await resolveSenderTargetTab(sender, msg.targetTabId);
                if (!target) {
                  throw new Error('未找到可切换页内工作台的 Gemini / AI Studio 标签页');
                }
                await sendTopFrameContentCmd(target.tabId, {
                  channel: 'gcb:content-cmd',
                  cmd: 'setWorkbenchMode',
                  mode: msg.mode,
                });
                const nextState = await buildDashboardState(senderHostTab ?? target, {
                  includeInPageMode: true,
                });
                await broadcastDashboardState();
                sendResponse({ ok: true, state: nextState });
                break;
              }
              case 'bindCurrentTab': {
                const target =
                  senderHostTab ??
                  (typeof msg.targetTabId === 'number'
                    ? await resolveModelTabById(msg.targetTabId)
                    : null) ??
                  (await resolveActiveModelTabAnyPlatform());
                if (!target) {
                  throw new Error('请先切到一个已打开的 Gemini 或 Google AI Studio 页面');
                }
                const slot = sessionManager.getOrCreateSlot(target.tabId, target.platform);
                slot.suppressedAutoSyncKey = null;
                recordClientFocus(sender, target.tabId);
                await savePreferences({ preferredPlatform: target.platform });
                if (!sessionManager.isTabRunning(target.tabId)) {
                  await syncTabConversationHistory(target, {
                    retryIfEmpty: true,
                    ignoreSuppression: true,
                  });
                }
                const nextState = await stateFor(target);
                await broadcastDashboardState();
                sendResponse({ ok: true, state: nextState });
                break;
              }
              case 'focusGeminiTab': {
                if (
                  senderHostTab &&
                  (typeof msg.tabId !== 'number' || msg.tabId === senderHostTab.tabId) &&
                  (!msg.platform || msg.platform === senderHostTab.platform)
                ) {
                  const curMode = await readTabWorkbenchMode(senderHostTab.tabId);
                  const nextMode: InPageWorkbenchMode = curMode === 'split' ? 'hidden' : 'split';
                  await sendTopFrameContentCmd(senderHostTab.tabId, {
                    channel: 'gcb:content-cmd',
                    cmd: 'setWorkbenchMode',
                    mode: nextMode,
                  });
                  sendResponse({ ok: true, state: await stateFor(senderHostTab) });
                  break;
                }
                let focusedTarget: ModelTabRef | undefined;
                if (typeof msg.tabId === 'number') {
                  const existingTab = await chrome.tabs.get(msg.tabId).catch(() => null);
                  if (existingTab && typeof existingTab.id === 'number') {
                    await activateTabAndWindow(existingTab.id);
                    const resolved = await resolveModelTabById(existingTab.id);
                    if (resolved) {                      recordClientFocus(sender, resolved.tabId);
                      focusedTarget = resolved;
                    }
                  }
                }
                if (!focusedTarget) {
                  const prefs = await loadPreferences();
                  const targetPlatform = msg.platform ?? prefs.preferredPlatform ?? 'gemini';
                  const found = await findOrCreatePlatformTab(targetPlatform, true);
                  focusedTarget = { tabId: found.tabId, platform: targetPlatform };
                  recordClientFocus(sender, found.tabId);
                }
                const nextState = await stateFor(focusedTarget);
                await broadcastDashboardState();
                sendResponse({ ok: true, state: nextState });
                break;
              }
              case 'failoverPlatform': {
                const targetPlatform = msg.targetPlatform;
                const prefs = await savePreferences({ preferredPlatform: targetPlatform });
                const prevResolved = await resolveControlSlot(sender, msg.targetTabId);
                const prevSlot = prevResolved?.slot ?? null;
                const prevCp = prevSlot?.runtime.getCheckpoint() ?? null;
                const callerMode =
                  isEmbedded && senderHostTab
                    ? await readTabWorkbenchMode(senderHostTab.tabId)
                    : null;

                const handoff = prevSlot && prevCp ? prevSlot.runtime.buildCompactionHandoff() : '';
                const inheritedModifiedFiles = prevCp ? [...prevCp.modifiedFiles] : [];
                const inheritedTestStatus = prevCp?.testStatus ?? 'not_run';
                const wsId =
                  prevCp?.binding.workspaceId ??
                  prevSlot?.selectedWorkspaceId ??
                  prefs.selectedWorkspaceId ??
                  workspaces[0]?.workspaceId;

                if (prevSlot && prevCp && prevCp.state !== 'IDLE' && prevCp.state !== 'COMPLETED') {
                  await prevSlot.runtime.stop();
                }

                // Never hijack another actively running, external, or the poisoned source tab when failing over!
                const { tabId: targetTabId } = await findOrCreatePlatformTab(
                  targetPlatform,
                  isEmbedded || isSidePanel,
                  { preferIdle: true, preferBlankNewChat: true, excludeTabId: prevSlot?.tabId },
                );
                await probeReady(targetTabId, targetPlatform);
                if (isEmbedded) {
                  await ensureInPageWorkbenchOpen(targetTabId, targetPlatform, callerMode, 4_000);
                }

                const newSlot = sessionManager.getOrCreateSlot(targetTabId, targetPlatform);
                if (wsId) newSlot.selectedWorkspaceId = wsId;
                recordClientFocus(sender, targetTabId);

                if (prevCp && wsId && handoff) {
                  const failoverAccount = await resolveTabAccount(targetTabId).catch(() => null);
                  await newSlot.runtime.startTask({
                    tabId: targetTabId,
                    workspaceId: wsId,
                    ...(failoverAccount ? { accountKey: failoverAccount.accountKey } : {}),
                    ...(prevCp.projectId ? { projectId: prevCp.projectId } : {}),
                    ...(prevCp.projectName ? { projectNameOverride: prevCp.projectName } : {}),
                    ...(prevCp.projectFolders && prevCp.projectFolders.length > 0
                      ? { projectFolders: prevCp.projectFolders }
                      : {}),
                    userTask: handoff,
                    mode: prevCp.mode ?? prefs.mode,
                    approvalPolicy: prevCp.approvalPolicy ?? prefs.approvalPolicy,
                    autoSend: prevCp.autoSend ?? prefs.autoSend,
                    agentAllowedCommands: prefs.agentAllowedCommands,
                    platform: targetPlatform,
                    inheritedModifiedFiles,
                    inheritedTestStatus,
                  });
                }

                recentSessionsDirty = true;
                const newTarget: ModelTabRef = { tabId: targetTabId, platform: targetPlatform };
                const state = await stateFor(isEmbedded ? senderHostTab : newTarget);
                await broadcastDashboardState();
                sendResponse({ ok: true, tabId: targetTabId, state });
                break;
              }
              case 'updateOutputFilter': {
                outputFilter = await hostClient.setOutputFilterConfig(msg.patch);
                if (hostInfo) {
                  hostInfo = { ...hostInfo, outputFilter };
                }
                const state = await stateFor();
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'enqueueSteering': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无活动会话可发送纠偏指令');
                const outcome = msg.interrupt
                  ? await resolved.slot.runtime.steerImmediately(msg.instruction)
                  : (await resolved.slot.runtime.enqueueSteering(msg.instruction),
                    'injected' as const);
                const state = await stateFor(senderHostTab ?? resolved.target);
                await broadcastDashboardState();
                sendResponse({ ok: true, outcome, state });
                break;
              }
              case 'enqueueFollowUp': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无活动会话可加入排队消息');
                const item = await resolved.slot.runtime.enqueueFollowUp(msg.message);
                const state = await stateFor(senderHostTab ?? resolved.target);
                await broadcastDashboardState();
                sendResponse({ ok: true, item, state });
                break;
              }
              case 'editQueuedFollowUp': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无活动会话');
                const updated = await resolved.slot.runtime.editQueuedFollowUp(msg.id, msg.message);
                const state = await stateFor(senderHostTab ?? resolved.target);
                await broadcastDashboardState();
                sendResponse({ ok: true, updated, state });
                break;
              }
              case 'deleteQueuedFollowUp': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无活动会话');
                const deleted = await resolved.slot.runtime.deleteQueuedFollowUp(msg.id);
                const state = await stateFor(senderHostTab ?? resolved.target);
                await broadcastDashboardState();
                sendResponse({ ok: true, deleted, state });
                break;
              }
              case 'steerQueuedFollowUp': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无活动会话');
                const cp = resolved.slot.runtime.getCheckpoint();
                if (cp && !isActiveAgentState(cp.state)) {
                  sessionManager.assertNoConflictingActiveRun(
                    cp.platform ?? resolved.slot.platform,
                    cp.binding.conversationKey,
                    resolved.slot.tabId,
                  );
                }
                const outcome = await resolved.slot.runtime.steerQueuedFollowUp(msg.id);
                const state = await stateFor(senderHostTab ?? resolved.target);
                await broadcastDashboardState();
                sendResponse({ ok: true, outcome, state });
                break;
              }
              case 'steerSubagent': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前会话未启用子代理编排器');
                await resolved.slot.runtime.steerSubagent(msg.subagentId, msg.instruction);
                sendResponse({ ok: true, state: await stateFor(senderHostTab ?? resolved.target) });
                break;
              }
              case 'stopSubagent': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (resolved) {
                  await resolved.slot.runtime.stopSubagent(msg.subagentId);
                }
                sendResponse({ ok: true, state: await stateFor(senderHostTab ?? resolved?.target) });
                break;
              }
              case 'applySubagentWorktree': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无活动会话可合入 Worktree');
                const appliedFiles = await resolved.slot.runtime.applySubagentWorktree(
                  msg.subagentId,
                );
                sendResponse({
                  ok: true,
                  appliedFiles,
                  state: await stateFor(senderHostTab ?? resolved.target),
                });
                break;
              }
              case 'discardSubagentWorktree': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无活动会话可清理 Worktree');
                await resolved.slot.runtime.discardSubagentWorktree(msg.subagentId);
                sendResponse({ ok: true, state: await stateFor(senderHostTab ?? resolved.target) });
                break;
              }
              case 'stopBackgroundJob': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (resolved) {
                  await resolved.slot.runtime.stopBackgroundJob(msg.jobId);
                }
                sendResponse({ ok: true, state: await stateFor(senderHostTab ?? resolved?.target) });
                break;
              }
              case 'requestCompaction': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                const handoff = resolved ? resolved.slot.runtime.buildCompactionHandoff() : '';
                sendResponse({ ok: true, handoff });
                break;
              }
              case 'restoreLatestCheckpoint': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                const cp = resolved?.slot.runtime.getCheckpoint();
                if (!cp) throw new Error('当前无活动会话可回滚');
                const cps = await hostClient.listCheckpoints(cp.sessionId);
                const latest = cps[cps.length - 1];
                if (!latest) throw new Error('当前会话暂无可回滚的文件快照');
                const res = await hostClient.restoreCheckpoint({
                  sessionId: cp.sessionId,
                  workspaceId: cp.binding.workspaceId,
                  checkpointId: latest.checkpointId,
                });
                sendResponse({
                  ok: true,
                  restoredFiles: res.restoredFiles,
                  state: await stateFor(senderHostTab ?? resolved?.target),
                });
                break;
              }
              case 'checkConnection': {
                await refreshHostConnection();
                sendResponse({ ok: true, state: await stateFor() });
                break;
              }
              case 'openUsagePage': {
                await usageService.openUsagePage();
                sendResponse({ ok: true, state: await stateFor() });
                break;
              }
              case 'pickWorkspace': {
                const ws = await hostClient.pickWorkspace(true);
                pendingDraftWorkspaceIds.delete(ws.workspaceId);
                workspaces = await hostClient.listWorkspaces();
                await syncProjectsWithWorkspaces();
                const matchedProj = findProjectForWorkspaceOrId(projects, {
                  workspaceId: ws.workspaceId,
                });
                await savePreferences({
                  selectedWorkspaceId: ws.workspaceId,
                  selectedProjectId: matchedProj?.projectId ?? null,
                });
                const target = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                if (target && !sessionManager.isTabRunning(target.tabId)) {
                  const s = sessionManager.getOrCreateSlot(target.tabId, target.platform);
                  s.selectedWorkspaceId = ws.workspaceId;
                  s.selectedProjectId = matchedProj?.projectId ?? null;
                }
                hostConnected = true;
                hostError = null;
                const state = await stateFor(target ?? undefined);
                await broadcastDashboardState();
                sendResponse({
                  ok: true,
                  workspaceId: ws.workspaceId,
                  projectId: matchedProj?.projectId ?? null,
                  state,
                });
                break;
              }
              case 'pickFolderOnly': {
                const beforeIds = new Set(workspaces.map((w) => w.workspaceId));
                const ws = await hostClient.pickWorkspace(true);
                const alreadyAuthorized = beforeIds.has(ws.workspaceId);
                if (!alreadyAuthorized) {
                  pendingDraftWorkspaceIds.add(ws.workspaceId);
                }
                workspaces = await hostClient.listWorkspaces();
                hostConnected = true;
                hostError = null;
                sendResponse({
                  ok: true,
                  workspace: ws,
                  alreadyAuthorized,
                  state: await stateFor(),
                });
                break;
              }
              case 'cancelUncommittedFolders': {
                const ids = Array.isArray(msg.workspaceIds) ? msg.workspaceIds : [];
                let revokedAny = false;
                for (const rawId of ids) {
                  const id = typeof rawId === 'string' ? rawId.trim() : '';
                  if (!id || !pendingDraftWorkspaceIds.has(id)) continue;
                  pendingDraftWorkspaceIds.delete(id);
                  const usedByProject = projects.some((p) => p.folderWorkspaceIds.includes(id));
                  if (!usedByProject) {
                    await hostClient.revokeWorkspace(id).catch(() => undefined);
                    revokedAny = true;
                  }
                }
                if (revokedAny) {
                  workspaces = await hostClient.listWorkspaces().catch(() => workspaces);
                  await syncProjectsWithWorkspaces();
                  await broadcastDashboardState();
                }
                sendResponse({ ok: true, state: await stateFor() });
                break;
              }
              case 'createProject': {
                const cleanedName = sanitizeProjectName(msg.name);
                if (!cleanedName) {
                  throw new Error('项目名称不能为空');
                }
                workspaces = await hostClient.listWorkspaces().catch(() => workspaces);
                const validWsSet = new Set(workspaces.map((w) => w.workspaceId));
                const uniqueIds: string[] = [];
                const seen = new Set<string>();
                for (const rawId of msg.folderWorkspaceIds ?? []) {
                  const id = typeof rawId === 'string' ? rawId.trim() : '';
                  if (!id || seen.has(id) || !validWsSet.has(id)) continue;
                  seen.add(id);
                  uniqueIds.push(id);
                }
                if (uniqueIds.length === 0) {
                  throw new Error('请至少添加一个本地源文件夹');
                }
                const primaryId =
                  msg.primaryWorkspaceId && uniqueIds.includes(msg.primaryWorkspaceId)
                    ? msg.primaryWorkspaceId
                    : uniqueIds[0]!;
                const orderedIds = [primaryId, ...uniqueIds.filter((id) => id !== primaryId)];
                for (const id of orderedIds) {
                  pendingDraftWorkspaceIds.delete(id);
                }
                await pullProjectsFromHost();
                const now = Date.now();
                const section = sanitizeSectionName(msg.section);
                const created: LocalProjectRecord = {
                  projectId: createCustomProjectId(),
                  name: cleanedName,
                  primaryWorkspaceId: primaryId,
                  folderWorkspaceIds: orderedIds,
                  ...(section ? { section } : {}),
                  createdAtMs: now,
                  updatedAtMs: now,
                };
                // Append at end so existing projects never jump around
                projects = [...projects, created];
                await syncProjectsWithWorkspaces();
                projects = await saveStoredProjects(projects);

                const folders = resolveProjectFolders(created, workspaces);
                await sessionManager.syncProjectMetadataAcrossCheckpoints({
                  projectId: created.projectId,
                  projectName: created.name,
                  projectFolders: folders,
                });

                const target = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                if (!target || !sessionManager.hasBoundCheckpoint(target.tabId)) {
                  await savePreferences({
                    selectedWorkspaceId: primaryId,
                    selectedProjectId: created.projectId,
                  });
                  if (target) {
                    const s = sessionManager.getOrCreateSlot(target.tabId, target.platform);
                    s.selectedWorkspaceId = primaryId;
                    s.selectedProjectId = created.projectId;
                  }
                }
                recentSessionsDirty = true;
                const state = await stateFor(target ?? undefined);
                await broadcastDashboardState();
                sendResponse({ ok: true, project: created, state });
                break;
              }
              case 'updateProject': {
                await pullProjectsFromHost();
                const idx = projects.findIndex((p) => p.projectId === msg.projectId);
                if (idx < 0) {
                  throw new Error('未找到要编辑的项目');
                }
                const existing = projects[idx]!;
                const cleanedName = sanitizeProjectName(msg.name);
                if (!cleanedName) {
                  throw new Error('项目名称不能为空');
                }
                workspaces = await hostClient.listWorkspaces().catch(() => workspaces);
                const validWsSet = new Set(workspaces.map((w) => w.workspaceId));
                const uniqueIds: string[] = [];
                const seen = new Set<string>();
                for (const rawId of msg.folderWorkspaceIds ?? []) {
                  const id = typeof rawId === 'string' ? rawId.trim() : '';
                  if (!id || seen.has(id) || !validWsSet.has(id)) continue;
                  seen.add(id);
                  uniqueIds.push(id);
                }
                if (uniqueIds.length === 0) {
                  throw new Error('项目至少需要保留 1 个源文件夹；若要删除请点击「移除本地项目」');
                }
                const primaryId = uniqueIds.includes(msg.primaryWorkspaceId)
                  ? msg.primaryWorkspaceId
                  : uniqueIds[0]!;
                const orderedIds = [primaryId, ...uniqueIds.filter((id) => id !== primaryId)];

                const removedIds = existing.folderWorkspaceIds.filter(
                  (id) => !orderedIds.includes(id),
                );
                const otherProjects = projects.filter((p) => p.projectId !== existing.projectId);
                const orphanRemovedIds = removedIds.filter(
                  (id) => !otherProjects.some((p) => p.folderWorkspaceIds.includes(id)),
                );
                if (orphanRemovedIds.length > 0) {
                  sessionManager.assertNoRunningTasksForWorkspaces(
                    orphanRemovedIds,
                    '被移除的源文件夹中有任务正在运行，请先停止后再保存',
                  );
                }

                for (const id of orderedIds) {
                  pendingDraftWorkspaceIds.delete(id);
                }

                const nextSection =
                  msg.section === undefined
                    ? existing.section
                    : sanitizeSectionName(msg.section ?? undefined);
                const updatedProj: LocalProjectRecord = {
                  projectId: existing.projectId,
                  name: cleanedName,
                  primaryWorkspaceId: primaryId,
                  folderWorkspaceIds: orderedIds,
                  ...(nextSection ? { section: nextSection } : {}),
                  createdAtMs: existing.createdAtMs,
                  updatedAtMs: Date.now(),
                };
                const nextProjects = [...projects];
                nextProjects[idx] = updatedProj;
                projects = nextProjects;

                for (const remId of orphanRemovedIds) {
                  pendingDraftWorkspaceIds.delete(remId);
                  await hostClient.revokeWorkspace(remId).catch(() => undefined);
                }
                if (orphanRemovedIds.length > 0) {
                  workspaces = await hostClient.listWorkspaces().catch(() => workspaces);
                  const fallbackWs = orderedIds[0] ?? workspaces[0]?.workspaceId ?? null;
                  const prefs = await loadPreferences();
                  if (prefs.selectedWorkspaceId && orphanRemovedIds.includes(prefs.selectedWorkspaceId)) {
                    await savePreferences({ selectedWorkspaceId: fallbackWs });
                  }
                  for (const remId of orphanRemovedIds) {
                    sessionManager.clearRevokedWorkspace(remId, fallbackWs);
                  }
                }

                await syncProjectsWithWorkspaces();
                projects = await saveStoredProjects(projects);

                const folders = resolveProjectFolders(updatedProj, workspaces);
                await sessionManager.syncProjectMetadataAcrossCheckpoints({
                  projectId: updatedProj.projectId,
                  projectName: updatedProj.name,
                  projectFolders: folders,
                  previousFolderWorkspaceIds: existing.folderWorkspaceIds,
                });

                recentSessionsDirty = true;
                const state = await stateFor();
                await broadcastDashboardState();
                sendResponse({ ok: true, project: updatedProj, state });
                break;
              }
              case 'selectProject': {
                const proj = projects.find((p) => p.projectId === msg.projectId);
                if (!proj) {
                  throw new Error('未找到目标项目');
                }
                await savePreferences({
                  selectedProjectId: proj.projectId,
                  selectedWorkspaceId: proj.primaryWorkspaceId,
                });
                const target = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                const targetHasBoundConv = Boolean(
                  target && sessionManager.hasBoundCheckpoint(target.tabId),
                );
                if (target && !targetHasBoundConv) {
                  const s = sessionManager.getOrCreateSlot(target.tabId, target.platform);
                  s.selectedProjectId = proj.projectId;
                  s.selectedWorkspaceId = proj.primaryWorkspaceId;
                }
                const mcpWsId =
                  target && targetHasBoundConv
                    ? (sessionManager.getSlot(target.tabId)?.runtime.getCheckpoint()?.binding
                        .workspaceId ??
                      sessionManager.getEffectiveWorkspaceId(target.tabId, proj.primaryWorkspaceId))
                    : proj.primaryWorkspaceId;
                try {
                  mcpHub = await hostClient.listMcpServers(mcpWsId);
                  mcpCatalog.updateSnapshot(mcpHub);
                } catch {
                  // ignore
                }
                const state = await stateFor(target ?? undefined);
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'selectWorkspace': {
                const matchedProj = findProjectForWorkspaceOrId(projects, {
                  workspaceId: msg.workspaceId,
                });
                await savePreferences({
                  selectedWorkspaceId: msg.workspaceId,
                  ...(matchedProj ? { selectedProjectId: matchedProj.projectId } : {}),
                });
                const target = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                const targetHasBoundConv = Boolean(
                  target && sessionManager.hasBoundCheckpoint(target.tabId),
                );
                if (target && !targetHasBoundConv) {
                  const s = sessionManager.getOrCreateSlot(target.tabId, target.platform);
                  s.selectedWorkspaceId = msg.workspaceId;
                  if (matchedProj) s.selectedProjectId = matchedProj.projectId;
                }
                const mcpWsId =
                  target && targetHasBoundConv
                    ? (sessionManager.getSlot(target.tabId)?.runtime.getCheckpoint()?.binding
                        .workspaceId ??
                      sessionManager.getEffectiveWorkspaceId(target.tabId, msg.workspaceId))
                    : msg.workspaceId;
                try {
                  mcpHub = await hostClient.listMcpServers(mcpWsId);
                  mcpCatalog.updateSnapshot(mcpHub);
                } catch {
                  // ignore
                }
                const state = await stateFor(target ?? undefined);
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'revokeWorkspace': {
                pendingDraftWorkspaceIds.delete(msg.workspaceId);
                await hostClient.revokeWorkspace(msg.workspaceId);
                workspaces = await hostClient.listWorkspaces();
                await syncProjectsWithWorkspaces();
                const replacement = workspaces[0]?.workspaceId ?? null;
                const replacementProj = projects[0]?.projectId ?? null;
                const prefs = await loadPreferences();
                if (prefs.selectedWorkspaceId === msg.workspaceId) {
                  await savePreferences({
                    selectedWorkspaceId: replacement,
                    selectedProjectId: replacementProj,
                  });
                }
                sessionManager.clearRevokedWorkspace(msg.workspaceId, replacement);
                try {
                  mcpHub = await hostClient.listMcpServers(replacement);
                  mcpCatalog.updateSnapshot(mcpHub);
                } catch {
                  // ignore
                }
                const state = await stateFor();
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'deleteProject': {
                await pullProjectsFromHost();
                const prevWorkspaces = [...workspaces];
                const prevProjects = [...projects];
                const rawProjId = msg.projectId?.trim() || null;
                const rawWsId = msg.workspaceId?.trim() || null;
                const targetProj = rawProjId
                  ? prevProjects.find((p) => p.projectId === rawProjId)
                  : rawWsId
                    ? prevProjects.find(
                        (p) =>
                          p.primaryWorkspaceId === rawWsId ||
                          p.folderWorkspaceIds.includes(rawWsId),
                      )
                    : undefined;
                const otherProjects = targetProj
                  ? prevProjects.filter((p) => p.projectId !== targetProj.projectId)
                  : prevProjects;
                const candidateWsIds = targetProj
                  ? targetProj.folderWorkspaceIds
                  : rawWsId
                    ? [rawWsId]
                    : [];
                const wsIdsToRevoke = candidateWsIds.filter(
                  (id) =>
                    prevWorkspaces.some((w) => w.workspaceId === id) &&
                    !otherProjects.some((p) => p.folderWorkspaceIds.includes(id)),
                );
                const removeLocalSessions = msg.removeLocalSessions !== false;

                sessionManager.assertNoRunningTasksForProject({
                  projectKey: msg.projectKey,
                  projectId: targetProj?.projectId ?? rawProjId,
                  workspaceId: wsIdsToRevoke[0] ?? null,
                  folderWorkspaceIds: wsIdsToRevoke,
                  workspaces: prevWorkspaces,
                  projects: prevProjects,
                  includeLocalSessions: removeLocalSessions,
                });

                let revokedWorkspace = false;
                for (const wid of wsIdsToRevoke) {
                  pendingDraftWorkspaceIds.delete(wid);
                  try {
                    await hostClient.revokeWorkspace(wid);
                    revokedWorkspace = true;
                  } catch (err) {
                    const refreshed = await hostClient.listWorkspaces().catch(() => null);
                    if (refreshed && !refreshed.some((w) => w.workspaceId === wid)) {
                      workspaces = refreshed;
                      revokedWorkspace = true;
                    } else {
                      throw err;
                    }
                  }
                }

                if (targetProj) {
                  projects = projects.filter((p) => p.projectId !== targetProj.projectId);
                  projects = await saveStoredProjects(projects);
                }

                if (wsIdsToRevoke.length > 0 || targetProj) {
                  if (wsIdsToRevoke.length > 0) {
                    workspaces = await hostClient.listWorkspaces();
                  }
                  await syncProjectsWithWorkspaces();
                  const replacement = workspaces[0]?.workspaceId ?? null;
                  const replacementProj = projects[0]?.projectId ?? null;
                  const prefs = await loadPreferences();
                  const patch: Partial<{
                    selectedWorkspaceId: string | null;
                    selectedProjectId: string | null;
                  }> = {};
                  if (
                    prefs.selectedWorkspaceId &&
                    wsIdsToRevoke.includes(prefs.selectedWorkspaceId)
                  ) {
                    patch.selectedWorkspaceId = replacement;
                  }
                  if (targetProj && prefs.selectedProjectId === targetProj.projectId) {
                    patch.selectedProjectId = replacementProj;
                    if (patch.selectedWorkspaceId === undefined) {
                      patch.selectedWorkspaceId = projects[0]?.primaryWorkspaceId ?? replacement;
                    }
                  }
                  if (Object.keys(patch).length > 0) {
                    await savePreferences(patch);
                  }
                  for (const wid of wsIdsToRevoke) {
                    sessionManager.clearRevokedWorkspace(wid, replacement);
                  }
                  if (targetProj) {
                    clearDeletedProjectOnSlots(targetProj.projectId, replacementProj);
                  }
                  try {
                    mcpHub = await hostClient.listMcpServers(replacement);
                    mcpCatalog.updateSnapshot(mcpHub);
                  } catch {
                    // ignore
                  }
                }

                const deleted = await sessionManager.deleteProject({
                  projectKey: msg.projectKey,
                  projectId: targetProj?.projectId ?? rawProjId,
                  workspaceId: targetProj?.primaryWorkspaceId ?? rawWsId,
                  folderWorkspaceIds: candidateWsIds,
                  workspaces: prevWorkspaces,
                  projects: prevProjects,
                  removeLocalSessions,
                });

                recentSessionsDirty = true;
                refreshToolbarBadge();
                const state = await stateFor();
                await broadcastDashboardState();
                sendResponse({
                  ok: true,
                  revokedWorkspace,
                  deletedSessionKeys: deleted.deletedSessionKeys,
                  deletedCheckpointCount: deleted.deletedCheckpointCount,
                  state,
                });
                break;
              }
              case 'refreshMcpHub': {
                const prefs = await loadPreferences();
                const target = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                const wsId = sessionManager.getEffectiveWorkspaceId(
                  target?.tabId ?? null,
                  prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null,
                );
                mcpHub = await hostClient.refreshMcpTools(wsId);
                mcpCatalog.updateSnapshot(mcpHub);
                const state = await stateFor(target ?? undefined);
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'scanMcpImports': {
                mcpImportCandidates = await hostClient.listMcpImportCandidates();
                const state = await stateFor();
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'importMcpJson': {
                const prefs = await loadPreferences();
                const target = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                const wsId = sessionManager.getEffectiveWorkspaceId(
                  target?.tabId ?? null,
                  prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null,
                );
                mcpHub = await hostClient.importMcpJson(msg.jsonText, wsId);
                mcpCatalog.updateSnapshot(mcpHub);
                const state = await stateFor(target ?? undefined);
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'toggleMcpServer': {
                const prefs = await loadPreferences();
                const target = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                const wsId = sessionManager.getEffectiveWorkspaceId(
                  target?.tabId ?? null,
                  prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null,
                );
                mcpHub = await hostClient.toggleMcpServer(msg.serverId, msg.enabled, wsId);
                mcpCatalog.updateSnapshot(mcpHub);
                const state = await stateFor(target ?? undefined);
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'removeMcpServer': {
                const prefs = await loadPreferences();
                const target = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                const wsId = sessionManager.getEffectiveWorkspaceId(
                  target?.tabId ?? null,
                  prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null,
                );
                mcpHub = await hostClient.removeMcpServer(msg.serverId, wsId);
                mcpCatalog.updateSnapshot(mcpHub);
                const state = await stateFor(target ?? undefined);
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'updateMcpToolPolicy': {
                const prefs = await loadPreferences();
                const target = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                const wsId = sessionManager.getEffectiveWorkspaceId(
                  target?.tabId ?? null,
                  prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null,
                );
                mcpHub = await hostClient.updateMcpToolPolicy({
                  serverId: msg.serverId,
                  toolName: msg.toolName,
                  enabled: msg.enabled,
                  readOnlyOverride: msg.readOnlyOverride,
                  workspaceId: wsId,
                });
                mcpCatalog.updateSnapshot(mcpHub);
                const state = await stateFor(target ?? undefined);
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'setProjectMcpTrust': {
                mcpHub = await hostClient.setProjectMcpTrust(msg.workspaceId, msg.trusted);
                mcpCatalog.updateSnapshot(mcpHub);
                const state = await stateFor();
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'updatePreferences': {
                const updated = await savePreferences(msg.patch);
                workerPool.setMaxConcurrency(
                  updated.maxConcurrentWorkers ?? DEFAULT_WORKER_CONCURRENCY,
                );
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                await sessionManager.updatePreferencesForSlot(resolved?.slot.tabId ?? null, {
                  ...(msg.patch.mode !== undefined ? { mode: updated.mode } : {}),
                  ...(msg.patch.approvalPolicy !== undefined
                    ? { approvalPolicy: updated.approvalPolicy }
                    : {}),
                  ...(msg.patch.autoSend !== undefined ? { autoSend: updated.autoSend } : {}),
                  ...(msg.patch.aiTimeoutMs !== undefined
                    ? { aiTimeoutMs: updated.aiTimeoutMs }
                    : {}),
                  ...(msg.patch.aiTimeoutMaxRetries !== undefined
                    ? { aiTimeoutMaxRetries: updated.aiTimeoutMaxRetries }
                    : {}),
                });
                if (
                  msg.patch.selectedWorkspaceId !== undefined &&
                  resolved &&
                  !sessionManager.hasBoundCheckpoint(resolved.slot.tabId)
                ) {
                  resolved.slot.selectedWorkspaceId = updated.selectedWorkspaceId;
                }
                const state = await stateFor(senderHostTab ?? resolved?.target);
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'startTask': {
                const prefs = await loadPreferences();
                workerPool.setMaxConcurrency(
                  prefs.maxConcurrentWorkers ?? DEFAULT_WORKER_CONCURRENCY,
                );

                let target: ModelTabRef | null = null;
                if (senderHostTab && !workerAdaptersByTabId.has(senderHostTab.tabId)) {
                  // Deterministic same-tab binding when launched from the in-page workbench.
                  target = senderHostTab;
                  if (prefs.preferredPlatform !== target.platform) {
                    await savePreferences({ preferredPlatform: target.platform });
                  }
                } else {
                  const candidate = await resolveSenderTargetTab(sender, msg.targetTabId, {
                    fallbackAnyTab: false,
                  });
                  if (candidate && !sessionManager.isTabRunning(candidate.tabId)) {
                    target = candidate;
                  } else {
                    const activeModel = await resolveActiveModelTabAnyPlatform();
                    if (activeModel && !sessionManager.isTabRunning(activeModel.tabId)) {
                      target = activeModel;
                    } else {
                      const targetPlatform = prefs.preferredPlatform ?? 'gemini';
                      const found = await findOrCreatePlatformTab(targetPlatform, false, {
                        preferIdle: true,
                        preferBlankNewChat: true,
                      });
                      if (found.created) {
                        await probeReady(found.tabId, targetPlatform);
                      }
                      target = { tabId: found.tabId, platform: targetPlatform };
                    }
                  }
                }

                const { tabId: targetTabId, platform: targetPlatform } = target;
                if (sessionManager.isTabRunning(targetTabId)) {
                  throw new Error(
                    '当前标签页已有任务正在运行，请先排队/插队，或点击左侧「+」新开并行会话页签',
                  );
                }

                const slot = sessionManager.getOrCreateSlot(targetTabId, targetPlatform);
                const preSnap = await slot.adapter.snapshot().catch(() => null);
                if (preSnap && preSnap.composerReady === false) {
                  throw new Error(
                    `当前 ${getPlatformDisplayName(targetPlatform)} 页面未检测到可用输入框（可能不是对话页或尚未加载完成），请切换到有效对话页后再发送任务`,
                  );
                }
                const convKey = preSnap?.conversationKey ?? 'conv:new';
                sessionManager.assertNoConflictingActiveRun(targetPlatform, convKey, targetTabId);

                const compositeKey = `${targetPlatform}::${convKey}`;
                const isSuppressedConv = slot.suppressedAutoSyncKey === compositeKey;
                if (convKey !== 'conv:new' && !isSuppressedConv) {
                  await syncTabConversationHistory(target, { retryIfEmpty: false });
                }

                const fallbackWsId = sessionManager.getEffectiveWorkspaceId(
                  targetTabId,
                  prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null,
                );
                const plan = resolveStartTaskPlan({
                  checkpoint: slot.runtime.getCheckpoint(),
                  platform: targetPlatform,
                  conversationKey: convKey,
                  tabId: targetTabId,
                  documentId: preSnap?.documentId,
                  isSuppressedConversation: isSuppressedConv,
                  forceNewSession: msg.forceNewSession,
                  fallbackWorkspaceId: fallbackWsId,
                });
                const wsId = plan.workspaceId;
                if (!wsId) {
                  throw new Error('请先点击「+ 授权」选择并授权一个本地项目目录');
                }
                const projMetaForStart = resolveRuntimeProjectInfo({
                  projectId:
                    plan.matchedCheckpoint?.projectId ??
                    slot.selectedProjectId ??
                    prefs.selectedProjectId,
                  workspaceId: wsId,
                });
                if (workspaces.some((w) => w.workspaceId === wsId)) {
                  slot.selectedWorkspaceId = wsId;
                  if (projMetaForStart.projectId) {
                    slot.selectedProjectId = projMetaForStart.projectId;
                  }
                }
                recordClientFocus(sender, targetTabId);

                await sessionManager.updatePreferencesForSlot(targetTabId, {
                  approvalPolicy: prefs.approvalPolicy,
                  aiTimeoutMs: prefs.aiTimeoutMs,
                  aiTimeoutMaxRetries: prefs.aiTimeoutMaxRetries,
                });

                // Never wipe/reset history to R1 when sending into an existing Workbench thread
                // unless forceNewSession was requested. Conversely, if the current tab holds an
                // external (non-Workbench) conversation, open a clean new Workbench tab instead
                // of injecting a coding task into the user's external chat!
                const targetTabInfo = await chrome.tabs.get(targetTabId).catch(() => null);
                const shouldIsolateExternalTab =
                  !plan.shouldAutoContinue &&
                  !plan.matchedCheckpoint &&
                  hasStartedTabConversation({
                    platform: targetPlatform,
                    tab: targetTabInfo,
                    snapshot: preSnap,
                    checkpoint: null,
                    isRunning: false,
                  });

                if (shouldIsolateExternalTab) {
                  const callerMode =
                    isEmbedded && senderHostTab
                      ? await readTabWorkbenchMode(senderHostTab.tabId)
                      : null;
                  const created = await chrome.tabs.create(
                    buildNewConversationTabCreateProperties(
                      getPlatformNewChatUrl(targetPlatform),
                      isEmbedded || isSidePanel,
                      targetTabId,
                      targetTabInfo,
                    ),
                  );
                  if (typeof created.id !== 'number') {
                    throw new Error(`无法新建 ${getPlatformDisplayName(targetPlatform)} 工作台会话标签页`);
                  }
                  const newTabId = created.id;
                  const newTarget: ModelTabRef = { tabId: newTabId, platform: targetPlatform };
                  const newSlot = sessionManager.getOrCreateSlot(newTabId, targetPlatform);
                  if (workspaces.some((w) => w.workspaceId === wsId)) {
                    newSlot.selectedWorkspaceId = wsId;
                    if (projMetaForStart.projectId) {
                      newSlot.selectedProjectId = projMetaForStart.projectId;
                    }
                  }
                  recordClientFocus(sender, newTabId);
                  await sessionManager.updatePreferencesForSlot(newTabId, {
                    approvalPolicy: prefs.approvalPolicy,
                    aiTimeoutMs: prefs.aiTimeoutMs,
                    aiTimeoutMaxRetries: prefs.aiTimeoutMaxRetries,
                  });

                  await probeReady(newTabId, targetPlatform, 15_000);
                  if (isEmbedded) {
                    await ensureInPageWorkbenchOpen(newTabId, targetPlatform, callerMode, 4_000);
                  }
                  if (msg.images && msg.images.length > 0) {
                    const imgResp = await sendTopFrameContentCmd<{ ok: boolean; error?: string }>(
                      newTabId,
                      {
                        channel: 'gcb:content-cmd',
                        cmd: 'attachImages',
                        images: msg.images,
                        preserveFocus: false,
                        uploadSettleTimeoutMs: 6_000,
                      },
                    ).catch(() => null);
                    if (imgResp && imgResp.ok === false) {
                      throw new Error(imgResp.error ?? '图片上传到新建工作台页面失败');
                    }
                  }

                  const startAccount = await resolveTabAccount(newTabId).catch(() => null);
                  await newSlot.runtime.startTask({
                    tabId: newTabId,
                    workspaceId: wsId,
                    ...(startAccount ? { accountKey: startAccount.accountKey } : {}),
                    ...projMetaForStart,
                    userTask: msg.userTask,
                    mode: prefs.mode,
                    approvalPolicy: prefs.approvalPolicy,
                    autoSend: prefs.autoSend,
                    agentAllowedCommands: prefs.agentAllowedCommands,
                    platform: targetPlatform,
                  });
                  recentSessionsDirty = true;
                  const responseTarget = isEmbedded ? senderHostTab! : newTarget;
                  const nextState = await buildDashboardState(responseTarget, {
                    includeInPageMode: isEmbedded,
                  });
                  await broadcastDashboardState();
                  sendResponse({
                    ok: true,
                    openedNewTab: true,
                    tabId: newTabId,
                    state: nextState,
                  });
                  break;
                }

                let continuedExisting = false;
                if (plan.shouldAutoContinue) {
                  slot.suppressedAutoSyncKey = null;
                  await slot.runtime.continueUserConversation({
                    userMessage: msg.userTask,
                    mode: prefs.mode,
                    approvalPolicy: prefs.approvalPolicy,
                    autoSend: prefs.autoSend,
                    agentAllowedCommands: prefs.agentAllowedCommands,
                    tabId: targetTabId,
                    workspaceId: wsId,
                    ...projMetaForStart,
                  });
                  continuedExisting = true;
                }

                if (!continuedExisting) {
                  slot.suppressedAutoSyncKey = null;
                  if (msg.images && msg.images.length > 0) {
                    const imgResp = await sendTopFrameContentCmd<{ ok: boolean; error?: string }>(
                      targetTabId,
                      {
                        channel: 'gcb:content-cmd',
                        cmd: 'attachImages',
                        images: msg.images,
                        preserveFocus: false,
                        uploadSettleTimeoutMs: 6_000,
                      },
                    ).catch(() => null);
                    if (imgResp && imgResp.ok === false) {
                      throw new Error(imgResp.error ?? '图片上传到左侧页面失败');
                    }
                  }
                  const startAccount = await resolveTabAccount(targetTabId).catch(() => null);
                  await slot.runtime.startTask({
                    tabId: targetTabId,
                    workspaceId: wsId,
                    ...(startAccount ? { accountKey: startAccount.accountKey } : {}),
                    ...projMetaForStart,
                    userTask: msg.userTask,
                    mode: prefs.mode,
                    approvalPolicy: prefs.approvalPolicy,
                    autoSend: prefs.autoSend,
                    agentAllowedCommands: prefs.agentAllowedCommands,
                    platform: targetPlatform,
                  });
                }
                recentSessionsDirty = true;
                sendResponse({ ok: true, tabId: targetTabId, state: await stateFor(target) });
                break;
              }
              case 'continueTask': {
                const prefs = await loadPreferences();
                const target = await resolveSenderTargetTab(sender, msg.targetTabId);
                if (!target) {
                  throw new Error('当前无历史会话可继续，请直接发送新任务');
                }
                const slot = sessionManager.getOrCreateSlot(target.tabId, target.platform);
                const cp = slot.runtime.getCheckpoint();
                if (!cp) {
                  const snapResp = await sendTopFrameContentCmd<{
                    ok: boolean;
                    snapshot?: ConversationSnapshot;
                  }>(target.tabId, { channel: 'gcb:content-cmd', cmd: 'snapshot' }).catch(
                    () => null,
                  );
                  if (snapResp?.ok && snapResp.snapshot?.conversationKey) {
                    sessionManager.assertNoConflictingActiveRun(
                      target.platform,
                      snapResp.snapshot.conversationKey,
                      target.tabId,
                    );
                  }
                  throw new Error('当前无历史会话可继续，请直接发送新任务');
                }
                sessionManager.assertNoConflictingActiveRun(
                  cp.platform ?? target.platform,
                  cp.binding.conversationKey,
                  target.tabId,
                );
                slot.suppressedAutoSyncKey = null;
                recordClientFocus(sender, target.tabId);
                const wsIdForContinue =
                  cp.binding.workspaceId ||
                  slot.selectedWorkspaceId ||
                  prefs.selectedWorkspaceId ||
                  workspaces[0]?.workspaceId ||
                  undefined;
                const projMetaForContinue = resolveRuntimeProjectInfo({
                  projectId: cp.projectId,
                  workspaceId: wsIdForContinue,
                });
                await slot.runtime.continueUserConversation({
                  userMessage: msg.userMessage,
                  mode: prefs.mode,
                  approvalPolicy: prefs.approvalPolicy,
                  autoSend: prefs.autoSend,
                  agentAllowedCommands: prefs.agentAllowedCommands,
                  tabId: target.tabId,
                  workspaceId: wsIdForContinue,
                  ...projMetaForContinue,
                  sendImmediately: msg.sendImmediately,
                });
                recentSessionsDirty = true;
                sendResponse({ ok: true, state: await stateFor(target) });
                break;
              }
              case 'editAndRerunMessage': {
                let prefs = await loadPreferences();
                const target = await resolveSenderTargetTab(sender, msg.targetTabId);
                if (!target) {
                  throw new Error('当前无历史会话可编辑，请直接在底部输入框发送新任务');
                }
                if (msg.modelSelection && target.platform !== 'aistudio') {
                  prefs = await savePreferences({
                    selectedModelByPlatform: {
                      ...(prefs.selectedModelByPlatform ?? {}),
                      [target.platform]: msg.modelSelection,
                    },
                  });
                }
                const effectiveDesiredModel =
                  target.platform === 'aistudio'
                    ? undefined
                    : (msg.modelSelection ?? prefs.selectedModelByPlatform?.[target.platform]);
                const slot = sessionManager.getOrCreateSlot(target.tabId, target.platform);
                const cp = slot.runtime.getCheckpoint();
                if (!cp) {
                  throw new Error('当前无历史会话可编辑，请直接在底部输入框发送新任务');
                }
                sessionManager.assertNoConflictingActiveRun(
                  cp.platform ?? target.platform,
                  cp.binding.conversationKey,
                  target.tabId,
                );
                slot.suppressedAutoSyncKey = null;
                const wsIdForEdit =
                  cp.binding.workspaceId ||
                  slot.selectedWorkspaceId ||
                  prefs.selectedWorkspaceId ||
                  workspaces[0]?.workspaceId ||
                  undefined;
                const projMetaForEdit = resolveRuntimeProjectInfo({
                  projectId: cp.projectId,
                  workspaceId: wsIdForEdit,
                });
                const editRes = await slot.runtime.editAndRerunMessage({
                  originalText: msg.originalText,
                  newText: msg.newText,
                  userTurnIndex: msg.userTurnIndex,
                  messageId: msg.messageId,
                  domMessageKey: msg.domMessageKey,
                  mode: prefs.mode,
                  approvalPolicy: prefs.approvalPolicy,
                  autoSend: prefs.autoSend,
                  agentAllowedCommands: prefs.agentAllowedCommands,
                  tabId: target.tabId,
                  workspaceId: wsIdForEdit,
                  ...projMetaForEdit,
                  ...(msg.images ? { images: msg.images } : {}),
                  ...(msg.addedImages ? { addedImages: msg.addedImages } : {}),
                  ...(msg.removedImageNames ? { removedImageNames: msg.removedImageNames } : {}),
                  ...(msg.imagesModified ? { imagesModified: true } : {}),
                  ...(effectiveDesiredModel ? { desiredModel: effectiveDesiredModel } : {}),
                  ...(msg.modelChanged ? { modelChanged: true } : {}),
                  allowFreshChatFallback: true,
                });

                if (editRes.method === 'fresh-chat-required') {
                  // Turn 0 with modified images on a platform whose inline turn editor doesn't accept image uploads:
                  // cleanly navigate the current tab to a fresh chat, apply the chosen model, upload the full image set, and re-run!
                  const newChatUrl = getPlatformNewChatUrl(target.platform);
                  const navResp = await sendTopFrameContentCmd<{
                    ok: boolean;
                    method?: 'spa' | 'reload';
                  }>(target.tabId, {
                    channel: 'gcb:content-cmd',
                    cmd: 'navigateConversation',
                    conversationKey: 'conv:new',
                    url: newChatUrl,
                  }).catch(() => null);
                  if (!navResp?.ok || navResp.method === 'reload') {
                    await chrome.tabs.update(target.tabId, { url: newChatUrl });
                  }
                  await probeReady(target.tabId, target.platform, 12_000);
                  const settleDeadline = Date.now() + 5_000;
                  while (Date.now() < settleDeadline) {
                    const snapResp = await sendTopFrameContentCmd<{
                      ok: boolean;
                      snapshot?: ConversationSnapshot;
                    }>(target.tabId, {
                      channel: 'gcb:content-cmd',
                      cmd: 'snapshot',
                    }).catch(() => null);
                    if (
                      snapResp?.ok &&
                      snapResp.snapshot?.conversationKey === 'conv:new' &&
                      snapResp.snapshot.composerReady !== false
                    ) {
                      break;
                    }
                    await new Promise((r) => setTimeout(r, 120));
                  }
                  if (effectiveDesiredModel && target.platform !== 'aistudio') {
                    await sendTopFrameContentCmd(target.tabId, {
                      channel: 'gcb:content-cmd',
                      cmd: 'applyModelSelection',
                      selection: effectiveDesiredModel,
                    }).catch(() => null);
                  }
                  if (msg.images && msg.images.length > 0) {
                    const imgResp = await sendTopFrameContentCmd<{ ok: boolean; error?: string }>(
                      target.tabId,
                      {
                        channel: 'gcb:content-cmd',
                        cmd: 'attachImages',
                        images: msg.images,
                        preserveFocus: false,
                        uploadSettleTimeoutMs: 6_000,
                      },
                    ).catch(() => null);
                    if (imgResp && imgResp.ok === false) {
                      throw new Error(imgResp.error ?? '图片上传到新建对话失败');
                    }
                  }
                  await slot.runtime.resetSession();
                  const startAccount = await resolveTabAccount(target.tabId).catch(() => null);
                  await slot.runtime.startTask({
                    tabId: target.tabId,
                    workspaceId: wsIdForEdit ?? cp.binding.workspaceId,
                    ...(startAccount ? { accountKey: startAccount.accountKey } : {}),
                    ...projMetaForEdit,
                    userTask: msg.newText,
                    mode: prefs.mode,
                    approvalPolicy: prefs.approvalPolicy,
                    autoSend: prefs.autoSend,
                    agentAllowedCommands: prefs.agentAllowedCommands,
                    platform: target.platform,
                  });
                  recentSessionsDirty = true;
                  const nextState = await stateFor(target);
                  await broadcastDashboardState();
                  sendResponse({ ok: true, method: 'new-chat-rerun', state: nextState });
                  break;
                }

                recentSessionsDirty = true;
                const nextState = await stateFor(target);
                await broadcastDashboardState();
                sendResponse({ ok: true, method: editRes.method, state: nextState });
                break;
              }
              case 'resetSession': {
                const prefs = await loadPreferences();
                const callerTab = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                const callerRunning = Boolean(
                  callerTab && sessionManager.isTabRunning(callerTab.tabId),
                );
                const callerTabInfo = callerTab
                  ? await chrome.tabs.get(callerTab.tabId).catch(() => null)
                  : null;
                let callerHasExternalConv = false;
                if (!msg.forceInPlace && !msg.openInNewTab && !callerRunning && callerTab) {
                  const callerSnapResp = await sendTopFrameContentCmd<{
                    ok: boolean;
                    snapshot?: ConversationSnapshot;
                  }>(callerTab.tabId, { channel: 'gcb:content-cmd', cmd: 'snapshot' }).catch(
                    () => null,
                  );
                  const callerSnap = callerSnapResp?.ok ? (callerSnapResp.snapshot ?? null) : null;
                  const callerSlot = sessionManager.getSlot(callerTab.tabId);
                  const callerCp = callerSlot?.runtime.getCheckpoint() ?? null;
                  const hasMatchingWorkbenchCp = Boolean(
                    callerCp &&
                      !isExternalNonWorkbenchCheckpoint(callerCp) &&
                      callerSnap &&
                      isCheckpointMatchingTabConversation(callerCp, {
                        platform: callerTab.platform,
                        conversationKey: callerSnap.conversationKey,
                        tabId: callerTab.tabId,
                        documentId: callerSnap.documentId,
                      }),
                  );
                  if (
                    !hasMatchingWorkbenchCp &&
                    hasStartedTabConversation({
                      platform: callerTab.platform,
                      tab: callerTabInfo,
                      snapshot: callerSnap,
                      checkpoint: null,
                      isRunning: false,
                    })
                  ) {
                    const convKey =
                      callerSnap?.conversationKey ||
                      deriveTabConversationKey(callerTab.platform, callerTabInfo);
                    const hasSavedWorkbenchCp = Boolean(
                      convKey &&
                        convKey !== 'conv:new' &&
                        (await hasPersistedWorkbenchConversation(callerTab.platform, convKey)),
                    );
                    callerHasExternalConv = !hasSavedWorkbenchCp;
                  }
                }
                const shouldOpenNewTab =
                  !msg.forceInPlace &&
                  (Boolean(msg.openInNewTab) || callerRunning || callerHasExternalConv);

                if (shouldOpenNewTab) {
                  // Preserve the actively running task or external conversation! Open a fresh parallel tab instead.
                  const targetPlatform: WebModelPlatform =
                    msg.platform ??
                    callerTab?.platform ??
                    prefs.preferredPlatform ??
                    'gemini';
                  const callerMode =
                    isEmbedded && senderHostTab
                      ? await readTabWorkbenchMode(senderHostTab.tabId)
                      : null;
                  const created = await chrome.tabs.create(
                    buildNewConversationTabCreateProperties(
                      getPlatformNewChatUrl(targetPlatform),
                      isEmbedded || isSidePanel,
                      callerTab?.tabId ?? null,
                      callerTabInfo,
                    ),
                  );
                  if (typeof created.id !== 'number') {
                    throw new Error(`无法新建 ${getPlatformDisplayName(targetPlatform)} 并行会话标签页`);
                  }
                  const newTabId = created.id;
                  const newSlot = sessionManager.getOrCreateSlot(newTabId, targetPlatform);
                  const resetProj = findProjectForWorkspaceOrId(projects, {
                    projectId: msg.projectId,
                    workspaceId: msg.workspaceId,
                  });
                  const resolvedResetWs =
                    msg.workspaceId ??
                    resetProj?.primaryWorkspaceId ??
                    sessionManager.getEffectiveWorkspaceId(
                      callerTab?.tabId ?? null,
                      prefs.selectedWorkspaceId,
                    );
                  newSlot.selectedWorkspaceId = resolvedResetWs;
                  newSlot.selectedProjectId =
                    resetProj?.projectId ??
                    (msg.workspaceId
                      ? null
                      : callerTab
                        ? (sessionManager.getSlot(callerTab.tabId)?.selectedProjectId ??
                          prefs.selectedProjectId ??
                          null)
                        : (prefs.selectedProjectId ?? null));
                  if (msg.workspaceId || resetProj) {
                    await savePreferences({
                      selectedWorkspaceId: resolvedResetWs,
                      ...(resetProj ? { selectedProjectId: resetProj.projectId } : {}),
                    });
                  }
                  recordClientFocus(sender, newTabId);

                  await probeReady(newTabId, targetPlatform, 10_000).catch(() => undefined);
                  if (isEmbedded) {
                    await ensureInPageWorkbenchOpen(newTabId, targetPlatform, callerMode, 4_000);
                  }

                  recentSessionsDirty = true;
                  const newTarget: ModelTabRef = { tabId: newTabId, platform: targetPlatform };
                  const nextState = await buildDashboardState(
                    isEmbedded ? senderHostTab : newTarget,
                    { includeInPageMode: isEmbedded },
                  );
                  await broadcastDashboardState();
                  sendResponse({
                    ok: true,
                    openedNewTab: true,
                    tabId: newTabId,
                    state: nextState,
                  });
                  break;
                }

                // In-place reset on an idle/paused tab (or after native New Chat navigation).
                // Never touches any sibling tab's running runtime!
                if (callerTab) {
                  const slot = sessionManager.getOrCreateSlot(callerTab.tabId, callerTab.platform);
                  const snapResp = await sendTopFrameContentCmd<{
                    ok: boolean;
                    snapshot?: ConversationSnapshot;
                  }>(callerTab.tabId, { channel: 'gcb:content-cmd', cmd: 'snapshot' }).catch(
                    () => null,
                  );
                  if (
                    snapResp?.ok &&
                    snapResp.snapshot &&
                    snapResp.snapshot.conversationKey !== 'conv:new'
                  ) {
                    slot.suppressedAutoSyncKey = `${callerTab.platform}::${snapResp.snapshot.conversationKey}`;
                  } else {
                    slot.suppressedAutoSyncKey = null;
                  }
                  const inPlaceProj = findProjectForWorkspaceOrId(projects, {
                    projectId: msg.projectId,
                    workspaceId: msg.workspaceId,
                  });
                  const inPlaceWs = msg.workspaceId ?? inPlaceProj?.primaryWorkspaceId ?? null;
                  if (inPlaceWs) {
                    slot.selectedWorkspaceId = inPlaceWs;
                    slot.selectedProjectId = inPlaceProj?.projectId ?? null;
                    await savePreferences({
                      selectedWorkspaceId: inPlaceWs,
                      ...(inPlaceProj ? { selectedProjectId: inPlaceProj.projectId } : {}),
                    });
                    try {
                      mcpHub = await hostClient.listMcpServers(inPlaceWs);
                      mcpCatalog.updateSnapshot(mcpHub);
                    } catch {
                      // ignore
                    }
                  } else {
                    slot.selectedWorkspaceId = null;
                    slot.selectedProjectId = null;
                  }
                  await slot.runtime.resetSession();
                } else {
                  sessionManager.clearFallbackLatestCheckpoint();
                  await store.clearLatestPointer().catch(() => undefined);
                }

                recentSessionsDirty = true;
                refreshToolbarBadge();
                const nextState = await stateFor(callerTab ?? undefined);
                await broadcastDashboardState();
                sendResponse({ ok: true, openedNewTab: false, state: nextState });
                break;
              }
              case 'switchConversation': {
                const targetPlatform = msg.platform;
                const targetConvKey = msg.conversationKey;
                const callerTab = await resolveSenderTargetTab(sender, msg.targetTabId, {
                  fallbackAnyTab: false,
                });
                const callerTabInfo = callerTab
                  ? await chrome.tabs.get(callerTab.tabId).catch(() => null)
                  : null;
                const callerMode =
                  isEmbedded && senderHostTab
                    ? await readTabWorkbenchMode(senderHostTab.tabId)
                    : null;

                const forceNewTab = Boolean(msg.openInNewTab);

                // 1. If the target conversation is already open in any non-worker browser tab, switch to it
                // (unless the user explicitly requested opening in a brand-new tab).
                const existingTabId = forceNewTab
                  ? null
                  : await resolveExistingConversationTabId({
                      targetPlatform,
                      targetConvKey,
                      sessionTabId: msg.sessionTabId,
                      callerWindowId: callerTabInfo?.windowId,
                      isWorkerTab: (id) => workerAdaptersByTabId.has(id),
                      getTab: (id) => chrome.tabs.get(id).catch(() => null),
                      queryPlatformTabs: (platform) =>
                        chrome.tabs.query({ url: getPlatformUrlPattern(platform) }).catch(() => []),
                      findSlotTabIdByConversation: (platform, convKey) =>
                        sessionManager.findSlotByConversation(platform, convKey)?.tabId ?? null,
                      listTrackedSlotTabIds: () => sessionManager.getAllSlots().map((s) => s.tabId),
                      isTabRunning: (id) => sessionManager.isTabRunning(id),
                      getSlotPlatform: (id) => sessionManager.getSlot(id)?.platform ?? null,
                    });

                let targetTabId: number;
                let createdNewTab = false;
                let switchedToDifferentTab = false;
                let reusedCrossPlatform = false;
                let cachedCallerSnap: ConversationSnapshot | null | undefined;

                if (existingTabId !== null) {
                  targetTabId = existingTabId;
                  switchedToDifferentTab = !callerTab || callerTab.tabId !== targetTabId;
                  if (isEmbedded || isSidePanel) {
                    if (!senderHostTab || senderHostTab.tabId !== targetTabId) {
                      await activateTabAndWindow(targetTabId);
                    }
                    if (isEmbedded && switchedToDifferentTab) {
                      void ensureInPageWorkbenchOpen(targetTabId, targetPlatform, callerMode, 5_000);
                    }
                  }
                } else {
                  let canReuseCaller = false;
                  if (!forceNewTab && callerTab) {
                    const callerRunning = sessionManager.isTabRunning(callerTab.tabId);
                    if (!callerRunning) {
                      const snapResp = await sendTopFrameContentCmd<{
                        ok: boolean;
                        snapshot?: ConversationSnapshot;
                      }>(callerTab.tabId, { channel: 'gcb:content-cmd', cmd: 'snapshot' }).catch(
                        () => null,
                      );
                      cachedCallerSnap = snapResp?.ok ? (snapResp.snapshot ?? null) : null;
                      const callerSlot = sessionManager.getSlot(callerTab.tabId);
                      canReuseCaller = !hasStartedTabConversation({
                        platform: callerTab.platform,
                        tab: callerTabInfo,
                        snapshot: cachedCallerSnap,
                        checkpoint: callerSlot?.runtime.getCheckpoint() ?? null,
                        isRunning: callerRunning,
                      });
                    }
                  }

                  // 2. If the current tab has not started a conversation yet, open directly in-place.
                  if (canReuseCaller && callerTab) {
                    targetTabId = callerTab.tabId;
                    reusedCrossPlatform = callerTab.platform !== targetPlatform;
                  } else {
                    // 3. Otherwise open in a normal foreground tab next to the current tab (no tab group).
                    const samePlatformCallerUrl =
                      callerTab && callerTab.platform === targetPlatform
                        ? callerTabInfo?.url
                        : undefined;
                    const initialUrl =
                      buildBoundConversationUrl(
                        targetPlatform,
                        { conversationKey: targetConvKey, route: msg.route },
                        samePlatformCallerUrl,
                      ) ?? getPlatformNewChatUrl(targetPlatform);
                    const created = await chrome.tabs.create(
                      buildNewConversationTabCreateProperties(
                        initialUrl,
                        forceNewTab || isEmbedded || isSidePanel,
                        callerTab?.tabId ?? null,
                        callerTabInfo,
                      ),
                    );
                    if (typeof created.id !== 'number') {
                      throw new Error(`无法打开 ${getPlatformDisplayName(targetPlatform)} 会话标签页`);
                    }
                    targetTabId = created.id;
                    createdNewTab = true;
                    switchedToDifferentTab = true;
                  }
                }

                const waitForTabPlatformCommit = async (
                  tabId: number,
                  platform: WebModelPlatform,
                  timeoutMs = 10_000,
                ): Promise<void> => {
                  const deadline = Date.now() + timeoutMs;
                  while (Date.now() < deadline) {
                    const info = await chrome.tabs.get(tabId).catch(() => null);
                    if (info && detectPlatformFromUrl(info.url) === platform) {
                      return;
                    }
                    await new Promise((r) => setTimeout(r, 150));
                  }
                };

                const targetRef: ModelTabRef = { tabId: targetTabId, platform: targetPlatform };
                const destSlot = sessionManager.getOrCreateSlot(targetTabId, targetPlatform);
                destSlot.suppressedAutoSyncKey = null;
                recordClientFocus(sender, targetTabId);

                const destIsRunning = sessionManager.isTabRunning(targetTabId);
                if (!destIsRunning && targetConvKey !== 'conv:new') {
                  let currentDocId = '';
                  let didCrossPlatformReload = false;
                  let didReloadWithoutContentScript = false;
                  if (!createdNewTab) {
                    const tabInfo =
                      callerTab && callerTab.tabId === targetTabId && callerTabInfo
                        ? callerTabInfo
                        : await chrome.tabs.get(targetTabId).catch(() => null);
                    const targetUrl = buildBoundConversationUrl(
                      targetPlatform,
                      { conversationKey: targetConvKey, route: msg.route },
                      reusedCrossPlatform ? undefined : tabInfo?.url,
                    );
                    if (reusedCrossPlatform) {
                      if (targetUrl) {
                        await chrome.tabs
                          .update(targetTabId, { url: targetUrl })
                          .catch(() => undefined);
                        didCrossPlatformReload = true;
                      }
                    } else {
                      const currentSnap =
                        callerTab &&
                        callerTab.tabId === targetTabId &&
                        cachedCallerSnap !== undefined
                          ? cachedCallerSnap
                          : await sendTopFrameContentCmd<{
                              ok: boolean;
                              snapshot?: ConversationSnapshot;
                            }>(targetTabId, { channel: 'gcb:content-cmd', cmd: 'snapshot' })
                              .then((r) => (r?.ok ? (r.snapshot ?? null) : null))
                              .catch(() => null);
                      currentDocId = currentSnap?.documentId ?? '';
                      const tabAlreadyOnTarget =
                        deriveTabConversationKey(targetPlatform, tabInfo) === targetConvKey;
                      const shouldNavigate = Boolean(
                        targetUrl &&
                          (currentSnap
                            ? currentSnap.conversationKey !== targetConvKey
                            : !tabAlreadyOnTarget),
                      );
                      if (shouldNavigate && targetUrl) {
                        const navResp = await sendTopFrameContentCmd<{
                          ok: boolean;
                          method?: 'spa' | 'reload';
                        }>(targetTabId, {
                          channel: 'gcb:content-cmd',
                          cmd: 'navigateConversation',
                          conversationKey: targetConvKey,
                          url: targetUrl,
                        }).catch(() => ({ ok: false as const, method: 'reload' as const }));
                        if (!navResp?.ok || navResp.method !== 'spa') {
                          await chrome.tabs
                            .update(targetTabId, { url: targetUrl })
                            .catch(() => undefined);
                          if (!navResp?.ok) {
                            didReloadWithoutContentScript = true;
                          }
                        }
                      }
                    }
                  }

                  const prefs = await loadPreferences();
                  const wsId =
                    sessionManager.getEffectiveWorkspaceId(
                      targetTabId,
                      prefs.selectedWorkspaceId ?? workspaces[0]?.workspaceId ?? null,
                    ) ?? '';
                  const wsName =
                    workspaces.find((w) => w.workspaceId === wsId)?.name ??
                    workspaces[0]?.name ??
                    '当前项目';
                  const destAccount = await resolveTabAccount(targetTabId).catch(() => null);
                  const synced = await destSlot.runtime.syncConversationHistory({
                    platform: targetPlatform,
                    conversationKey: targetConvKey,
                    tabId: targetTabId,
                    documentId: currentDocId,
                    route: msg.route,
                    workspaceId: wsId,
                    ...(destAccount ? { accountKey: destAccount.accountKey } : {}),
                    projectName: wsName,
                    os: hostInfo?.os ?? 'windows',
                    mode: prefs.mode,
                    autoSend: prefs.autoSend,
                    agentAllowedCommands: prefs.agentAllowedCommands,
                    transcript: null,
                    allowSwitchFromPaused: true,
                  });
                  if (synced?.binding.workspaceId) {
                    destSlot.selectedWorkspaceId = synced.binding.workspaceId;
                  }
                  recentSessionsDirty = true;

                  if (createdNewTab || didCrossPlatformReload || didReloadWithoutContentScript) {
                    void (async () => {
                      if (didCrossPlatformReload) {
                        await waitForTabPlatformCommit(targetTabId, targetPlatform, 10_000);
                      }
                      await probeReady(targetTabId, targetPlatform, 12_000);
                      if (isEmbedded) {
                        await ensureInPageWorkbenchOpen(
                          targetTabId,
                          targetPlatform,
                          callerMode,
                          3_000,
                        );
                      }
                      await syncTabConversationHistory(targetRef, {
                        retryIfEmpty: true,
                        ignoreSuppression: true,
                      });
                      await broadcastDashboardState();
                    })().catch(() => undefined);
                  } else {
                    void syncTabConversationHistory(targetRef, {
                      retryIfEmpty: true,
                      ignoreSuppression: true,
                    }).then(() => broadcastDashboardState());
                  }
                } else if (reusedCrossPlatform && !destIsRunning) {
                  await chrome.tabs
                    .update(targetTabId, { url: getPlatformNewChatUrl(targetPlatform) })
                    .catch(() => undefined);
                  if (isEmbedded) {
                    void waitForTabPlatformCommit(targetTabId, targetPlatform, 10_000)
                      .then(() =>
                        ensureInPageWorkbenchOpen(targetTabId, targetPlatform, callerMode, 8_000),
                      )
                      .catch(() => undefined);
                  }
                } else if (createdNewTab && isEmbedded) {
                  void ensureInPageWorkbenchOpen(targetTabId, targetPlatform, callerMode, 10_000);
                }

                // For embedded workbench that jumped to a different tab, keep returning senderHostTab's
                // own state to the old iframe so the old tab never renders another tab's checkpoint!
                const responseTarget =
                  isEmbedded && switchedToDifferentTab ? senderHostTab! : targetRef;
                const nextState = await buildDashboardState(responseTarget, {
                  includeInPageMode: isEmbedded,
                });
                await broadcastDashboardState();
                sendResponse({
                  ok: true,
                  tabId: targetTabId,
                  openedNewTab: createdNewTab,
                  switchedTab: switchedToDifferentTab,
                  state: nextState,
                });
                break;
              }
              case 'renameSession': {
                const newTitle = msg.newTitle.replace(/\s+/g, ' ').trim().slice(0, 160);
                if (!newTitle) {
                  throw new Error('会话标题不能为空');
                }
                await sessionManager.renameConversation(msg.platform, msg.conversationKey, newTitle);
                recentSessionsDirty = true;

                let syncedNative = false;
                if (msg.syncNative !== false) {
                  const target =
                    senderHostTab && senderHostTab.platform === msg.platform
                      ? senderHostTab
                      : await findExistingPlatformTab(msg.platform);
                  if (target) {
                    const actResp = await sendTopFrameContentCmd<{
                      ok: boolean;
                      syncedNative?: boolean;
                    }>(target.tabId, {
                      channel: 'gcb:content-cmd',
                      cmd: 'sidebarAction',
                      conversationKey: msg.conversationKey,
                      action: 'rename',
                      titleHint: msg.titleHint,
                      newTitle,
                    }).catch(() => null);
                    syncedNative = Boolean(actResp?.ok && actResp.syncedNative);
                  }
                }
                const nextState = await stateFor();
                await broadcastDashboardState();
                sendResponse({ ok: true, syncedNative, state: nextState });
                break;
              }
              case 'deleteSession': {
                await sessionManager.deleteConversation(msg.platform, msg.conversationKey);
                recentSessionsDirty = true;
                refreshToolbarBadge();

                let syncedNative = false;
                if (msg.deleteNative) {
                  const target =
                    senderHostTab && senderHostTab.platform === msg.platform
                      ? senderHostTab
                      : await findExistingPlatformTab(msg.platform);
                  if (target) {
                    const actResp = await sendTopFrameContentCmd<{
                      ok: boolean;
                      syncedNative?: boolean;
                    }>(target.tabId, {
                      channel: 'gcb:content-cmd',
                      cmd: 'sidebarAction',
                      conversationKey: msg.conversationKey,
                      action: 'delete',
                      titleHint: msg.titleHint,
                    }).catch(() => null);
                    syncedNative = Boolean(actResp?.ok && actResp.syncedNative);
                  }
                }
                const nextState = await stateFor();
                await broadcastDashboardState();
                sendResponse({ ok: true, syncedNative, state: nextState });
                break;
              }
              case 'nativeSidebarAction': {
                const target =
                  senderHostTab && senderHostTab.platform === msg.platform
                    ? senderHostTab
                    : await findExistingPlatformTab(msg.platform);
                let syncedNative = false;
                let reason: string | undefined;
                if (target) {
                  const actResp = await sendTopFrameContentCmd<{
                    ok: boolean;
                    syncedNative?: boolean;
                    reason?: string;
                  }>(target.tabId, {
                    channel: 'gcb:content-cmd',
                    cmd: 'sidebarAction',
                    conversationKey: msg.conversationKey,
                    action: msg.sidebarAction,
                    titleHint: msg.titleHint,
                    newTitle: msg.newTitle,
                  }).catch(() => null);
                  syncedNative = Boolean(actResp?.ok && actResp.syncedNative);
                  reason = actResp?.reason;
                }
                const nextState = await stateFor();
                await broadcastDashboardState();
                sendResponse({ ok: true, syncedNative, reason, state: nextState });
                break;
              }
              case 'confirmSend': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无待发送的任务会话');
                if (msg.enableAutoSend) {
                  await savePreferences({ autoSend: true });
                  await resolved.slot.runtime.setPreferences({ autoSend: true });
                }
                const cp = resolved.slot.runtime.getCheckpoint();
                if (cp) {
                  sessionManager.assertNoConflictingActiveRun(
                    cp.platform ?? resolved.slot.platform,
                    cp.binding.conversationKey,
                    resolved.slot.tabId,
                  );
                }
                await resolved.slot.runtime.confirmAndSendPending({
                  allowDocumentRebind: true,
                  tabId: resolved.slot.tabId,
                });
                recentSessionsDirty = true;
                sendResponse({ ok: true, state: await stateFor(senderHostTab ?? resolved.target) });
                break;
              }
              case 'sendProtocolReminder': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无活动会话可发送协议提醒');
                const cp = resolved.slot.runtime.getCheckpoint();
                if (cp) {
                  sessionManager.assertNoConflictingActiveRun(
                    cp.platform ?? resolved.slot.platform,
                    cp.binding.conversationKey,
                    resolved.slot.tabId,
                  );
                }
                await resolved.slot.runtime.sendProtocolReminder({ tabId: resolved.slot.tabId });
                sendResponse({ ok: true, state: await stateFor(senderHostTab ?? resolved.target) });
                break;
              }
              case 'decideApproval': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无待审批的操作');
                if (msg.setApprovalPolicy) {
                  const updated = await savePreferences({
                    approvalPolicy: msg.setApprovalPolicy,
                  });
                  await sessionManager.updatePreferencesForSlot(resolved.slot.tabId, {
                    approvalPolicy: updated.approvalPolicy,
                  });
                }
                await resolved.slot.runtime.decideApproval(msg.decision);
                const state = await stateFor(senderHostTab ?? resolved.target);
                await broadcastDashboardState();
                sendResponse({ ok: true, state });
                break;
              }
              case 'resolveFileLock': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无待处理的文件锁冲突');
                const cp = resolved.slot.runtime.getCheckpoint();
                if (cp) {
                  sessionManager.assertNoConflictingActiveRun(
                    cp.platform ?? resolved.slot.platform,
                    cp.binding.conversationKey,
                    resolved.slot.tabId,
                  );
                }
                const result = await resolved.slot.runtime.resolveFileLock(msg.decision, {
                  tabId: resolved.slot.tabId,
                  isOwnerSessionActivelyRunning: (ownerId) =>
                    sessionManager.isSessionActivelyRunning(ownerId),
                  onOwnerSessionClosedFallback: (ownerId) =>
                    sessionManager.markSessionNeedsHostRebind(ownerId),
                });
                recentSessionsDirty = true;
                refreshToolbarBadge();
                const state = await stateFor(senderHostTab ?? resolved.target);
                await broadcastDashboardState();
                sendResponse({ ok: true, result, state });
                break;
              }
              case 'pause': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (resolved) {
                  await resolved.slot.runtime.pause();
                }
                recentSessionsDirty = true;
                sendResponse({ ok: true, state: await stateFor(senderHostTab ?? resolved?.target) });
                break;
              }
              case 'resume': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (!resolved) throw new Error('当前无可恢复的暂停会话');
                const { slot } = resolved;
                const cp = slot.runtime.getCheckpoint();
                if (cp) {
                  sessionManager.assertNoConflictingActiveRun(
                    cp.platform ?? slot.platform,
                    cp.binding.conversationKey,
                    slot.tabId,
                  );
                }

                let navigated = false;
                if (
                  cp &&
                  msg.navigateToBound !== false &&
                  cp.binding.conversationKey !== 'conv:new'
                ) {
                  const currentSnap = await slot.adapter.snapshot().catch(() => null);
                  if (currentSnap && currentSnap.conversationKey !== cp.binding.conversationKey) {
                    const resolvedTabId = slot.tabId;
                    const boundPlatform: WebModelPlatform = cp.platform ?? slot.platform;
                    const tabInfo = await chrome.tabs.get(resolvedTabId).catch(() => null);
                    const targetUrl = buildBoundConversationUrl(
                      boundPlatform,
                      cp.binding,
                      tabInfo?.url,
                    );
                    if (targetUrl) {
                      const prevMode = await readTabWorkbenchMode(resolvedTabId);
                      const navResp = await sendTopFrameContentCmd<{
                        ok: boolean;
                        method?: 'spa' | 'reload';
                      }>(resolvedTabId, {
                        channel: 'gcb:content-cmd',
                        cmd: 'navigateConversation',
                        conversationKey: cp.binding.conversationKey,
                        url: targetUrl,
                      }).catch(() => ({ ok: false as const, method: 'reload' as const }));

                      let switchedViaSpa = false;
                      if (navResp?.ok && navResp.method === 'spa') {
                        const spaDeadline = Date.now() + 2800;
                        while (Date.now() < spaDeadline) {
                          await new Promise((r) => setTimeout(r, 140));
                          const probeSnap = await slot.adapter.snapshot().catch(() => null);
                          if (probeSnap?.conversationKey === cp.binding.conversationKey) {
                            switchedViaSpa = true;
                            const domSettleDeadline = Date.now() + 700;
                            while (Date.now() < domSettleDeadline) {
                              const settled = await slot.adapter.snapshot().catch(() => null);
                              if (
                                settled &&
                                (settled.text !== currentSnap.text ||
                                  settled.assistantMessageKey !== currentSnap.assistantMessageKey)
                              ) {
                                break;
                              }
                              await new Promise((r) => setTimeout(r, 120));
                            }
                            break;
                          }
                        }
                      }

                      if (!switchedViaSpa) {
                        const oldDocId = currentSnap.documentId;
                        const hadUiConnected = uiPorts.size > 0;
                        slot.reloadingForBoundResume = hadUiConnected;
                        if (uiDisconnectTimer) {
                          clearTimeout(uiDisconnectTimer);
                          uiDisconnectTimer = null;
                        }
                        try {
                          await sendTopFrameContentCmd(resolvedTabId, {
                            channel: 'gcb:content-cmd',
                            cmd: 'setNavigationGuard',
                            guard: { active: false },
                          }).catch(() => undefined);
                          await chrome.tabs.update(resolvedTabId, { url: targetUrl });
                          const reloadDeadline = Date.now() + 15_000;
                          const expectsHistory =
                            (cp.waitBaselineCount ?? 0) > 0 ||
                            (cp.messages ?? []).some((m) => m.role === 'assistant');
                          let hydratedSnap: ConversationSnapshot | null = null;
                          while (Date.now() < reloadDeadline) {
                            await new Promise((r) => setTimeout(r, 250));
                            const probeSnap = await slot.adapter.snapshot().catch(() => null);
                            if (
                              probeSnap &&
                              probeSnap.conversationKey === cp.binding.conversationKey &&
                              probeSnap.documentId !== oldDocId &&
                              probeSnap.composerReady !== false
                            ) {
                              hydratedSnap = probeSnap;
                              break;
                            }
                          }
                          if (hydratedSnap && expectsHistory && hydratedSnap.assistantTurnCount === 0) {
                            const historyDeadline = Math.min(reloadDeadline, Date.now() + 3500);
                            while (Date.now() < historyDeadline) {
                              await new Promise((r) => setTimeout(r, 200));
                              const histSnap = await slot.adapter.snapshot().catch(() => null);
                              if (histSnap && histSnap.assistantTurnCount > 0 && !histSnap.generating) {
                                break;
                              }
                            }
                          }
                          if (prevMode === 'full' || prevMode === 'split') {
                            await sendTopFrameContentCmd(resolvedTabId, {
                              channel: 'gcb:content-cmd',
                              cmd: 'setWorkbenchMode',
                              mode: prevMode,
                            }).catch(() => undefined);
                            if (hadUiConnected) {
                              slot.runtime.setUiPanelConnected(true);
                            }
                          }
                        } finally {
                          slot.reloadingForBoundResume = false;
                          if (uiPorts.size === 0 && hadUiConnected) {
                            uiDisconnectTimer = setTimeout(() => {
                              uiDisconnectTimer = null;
                              if (uiPorts.size === 0 && !sessionManager.isAnySlotReloadingForResume()) {
                                sessionManager.setGlobalUiConnected(false);
                              }
                            }, 5000);
                          }
                        }
                      }

                      slot.platform = boundPlatform;
                      slot.adapter.setPreferredPlatform(boundPlatform);
                      slot.adapter.setTargetTab(resolvedTabId, boundPlatform);
                      navigated = true;
                    }
                  }
                }

                await slot.runtime.resume({
                  deferImmediateTurnCheck: navigated,
                  tabId: slot.tabId,
                });
                recentSessionsDirty = true;
                const nextState = await stateFor(senderHostTab ?? resolved.target);
                await broadcastDashboardState();
                sendResponse({ ok: true, state: nextState });
                break;
              }
              case 'stop': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                if (resolved) {
                  await resolved.slot.runtime.stop();
                }
                recentSessionsDirty = true;
                refreshToolbarBadge();
                sendResponse({ ok: true, state: await stateFor(senderHostTab ?? resolved?.target) });
                break;
              }
              case 'exportLogs': {
                const resolved = await resolveControlSlot(sender, msg.targetTabId);
                const cp =
                  resolved?.slot.runtime.getCheckpoint() ??
                  sessionManager.getFallbackLatestCheckpoint();
                const exported = await hostClient.exportLogs(cp?.sessionId);
                sendResponse({ ok: true, exported });
                break;
              }
              case 'clearLogs': {
                await hostClient.clearLogs();
                sendResponse({ ok: true, state: await stateFor() });
                break;
              }
            }
          } catch (err) {
            sendResponse({
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        })();
        return true;
      }

      return false;
    });
  },
});
