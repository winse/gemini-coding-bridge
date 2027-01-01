import { accountIndexFromUrl } from '../adapter/common/account';
import {
  buildPlatformBoundConversationUrl,
  detectPlatformFromSupportedUrl as detectSupportedPlatformFromUrl,
  getPlatformDescriptor,
  isSupportedPlatformUrl as isSupportedModelPageUrl,
  listPlatformDescriptors,
} from '../platform/registry';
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
} from '../adapter/common/types';
import { isActiveAgentState } from '../agent/loop';
import { ActiveTaskGuardState, BackgroundToContentMessage } from '../runtime-messages';
import { isAutoSendingCheckpoint } from '../sidepanel/feedback-model';
import { TaskCheckpoint } from '../storage/indexeddb';
import { isExternalNonWorkbenchCheckpoint } from '../storage/history-sync';
import { loadPreferences, WebModelPlatform } from '../storage/preferences';
import type { TabOutboundMentionHydrator } from './composer-bridge';
import { isCheckpointMatchingTabConversation } from '../workbench/timeline';
import { resolveConversationModel } from '../storage/conversation-model';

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

export async function sendTopFrameContentCmd<T>(
  tabId: number,
  msg: BackgroundToContentMessage,
): Promise<T> {
  try {
    return (await chrome.tabs.sendMessage(tabId, msg, { frameId: 0 })) as T;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (/receiving end does not exist|could not establish connection/i.test(message)) {
      throw new Error(
        `当前 ${listPlatformDescriptors().map((d) => d.shortLabel).join(' / ')} 页面尚未加载最新扩展脚本（可能刚安装或重载了扩展），请按 F5 刷新当前页面后重试`,
      );
    }
    throw err;
  }
}

export function getPlatformNewChatUrl(platform: WebModelPlatform): string {
  return getPlatformDescriptor(platform).newChatUrl;
}

export function getPlatformUrlPattern(platform: WebModelPlatform): string {
  return getPlatformDescriptor(platform).matchPattern;
}

export function getPlatformOriginPrefix(platform: WebModelPlatform): string {
  return `${getPlatformDescriptor(platform).origin}/`;
}

export function getPlatformDisplayName(platform: WebModelPlatform): string {
  return getPlatformDescriptor(platform).displayName;
}

export function buildBoundConversationUrl(
  platform: WebModelPlatform,
  binding: Pick<ConversationBinding, 'conversationKey' | 'route'>,
  currentTabUrl?: string,
): string | null {
  return buildPlatformBoundConversationUrl(platform, binding, currentTabUrl);
}

export const TAB_GROUP_ID_NONE = -1;

/**
 * Removes an accidentally inherited Chrome tab group from an extension-created
 * regular tab. Existing user-managed tabs are left untouched.
 */
export async function ungroupRegularTabIfNeeded(
  tab: Pick<chrome.tabs.Tab, 'id' | 'groupId'> | null | undefined,
): Promise<void> {
  if (
    !tab ||
    typeof tab.id !== 'number' ||
    typeof tab.groupId !== 'number' ||
    tab.groupId < 0 ||
    typeof chrome === 'undefined' ||
    typeof chrome.tabs?.ungroup !== 'function'
  ) {
    return;
  }
  await chrome.tabs.ungroup(tab.id).catch(() => undefined);
}

/**
 * Creates a regular browser tab and prevents Chrome from inheriting the opener's
 * tab group. Background subagent worker tabs intentionally use chrome.tabs.create
 * directly and are grouped by groupBackgroundWorkerTab.
 */
export async function createUngroupedTab(
  createProperties: chrome.tabs.CreateProperties,
): Promise<chrome.tabs.Tab> {
  const created = await chrome.tabs.create(createProperties);
  await ungroupRegularTabIfNeeded(created);
  return created;
}

type TabUrlLike = Pick<chrome.tabs.Tab, 'url' | 'pendingUrl'>;
type SwitchCandidateTab = Pick<chrome.tabs.Tab, 'id' | 'url' | 'pendingUrl' | 'windowId'>;

export function deriveConversationKeyFromUrl(
  platform: WebModelPlatform,
  rawUrl: string | undefined,
): string | null {
  if (!rawUrl || detectPlatformFromUrl(rawUrl) !== platform) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl);
    return getPlatformDescriptor(platform).deriveConversationKey(parsed.pathname, parsed.search);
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

export interface ExternalWorkbenchOwnershipParams {
  platform: WebModelPlatform;
  snapshot: Pick<
    ConversationSnapshot,
    'conversationKey' | 'documentId' | 'generating' | 'userTurnCount' | 'assistantTurnCount'
  >;
  tabId: number;
  ownCheckpoint:
    | Pick<TaskCheckpoint, 'platform' | 'state' | 'binding' | 'protocolBootstrapped'>
    | null
    | undefined;
  knownWorkbenchConversationKeys?: ReadonlySet<string>;
}

export interface ExternalWorkbenchOwnershipResult {
  isExternal: boolean;
  isKnownGcbConversation: boolean;
  hasBoundTaskMismatch: boolean;
}

/**
 * Evaluates whether the current conversation on a model tab belongs to GCB or is an external
 * conversation for auto-minimizing the in-page workbench:
 * - Matching GCB checkpoint (live or persisted) -> NOT external (`isKnownGcbConversation: true`).
 * - Active/paused GCB task on this tab upgrading `conv:new` -> real route -> NOT external.
 * - Active/paused GCB task on this tab bound to a different conversation -> `hasBoundTaskMismatch: true`,
 *   `isExternal: false` (keeps the workbench mismatch recovery banner visible).
 * - Blank New Chat (`conv:new` with 0 turns and not generating) -> NOT external.
 * - Any other non-new conversation or natively started `conv:new` -> `isExternal: true` (auto-minimize).
 */
export function evaluateExternalWorkbenchOwnership(
  params: ExternalWorkbenchOwnershipParams,
): ExternalWorkbenchOwnershipResult {
  const { platform, snapshot, tabId, ownCheckpoint, knownWorkbenchConversationKeys } = params;
  const validOwnCp =
    ownCheckpoint && !isExternalNonWorkbenchCheckpoint(ownCheckpoint) ? ownCheckpoint : null;

  if (
    validOwnCp &&
    isCheckpointMatchingTabConversation(validOwnCp, {
      platform,
      conversationKey: snapshot.conversationKey,
      tabId,
      documentId: snapshot.documentId,
    })
  ) {
    return { isExternal: false, isKnownGcbConversation: true, hasBoundTaskMismatch: false };
  }

  const isLiveOrPausedOwnCp = Boolean(
    validOwnCp &&
      (isActiveAgentState(validOwnCp.state) ||
        validOwnCp.state === 'PAUSED' ||
        validOwnCp.state === 'STOPPING'),
  );
  if (isLiveOrPausedOwnCp && validOwnCp) {
    const isInitialRouteUpgrade =
      (validOwnCp.platform ?? 'gemini') === platform &&
      validOwnCp.binding.conversationKey === 'conv:new' &&
      validOwnCp.binding.tabId === tabId &&
      Boolean(snapshot.documentId) &&
      validOwnCp.binding.documentId === snapshot.documentId &&
      snapshot.conversationKey !== 'conv:new';
    if (isInitialRouteUpgrade) {
      return { isExternal: false, isKnownGcbConversation: true, hasBoundTaskMismatch: false };
    }
    if (
      validOwnCp.binding.conversationKey !== 'conv:new' &&
      validOwnCp.binding.conversationKey !== snapshot.conversationKey
    ) {
      return { isExternal: false, isKnownGcbConversation: false, hasBoundTaskMismatch: true };
    }
  }

  if (snapshot.conversationKey === 'conv:new') {
    const startedExternal = Boolean(
      snapshot.generating || snapshot.userTurnCount > 0 || snapshot.assistantTurnCount > 0,
    );
    return { isExternal: startedExternal, isKnownGcbConversation: false, hasBoundTaskMismatch: false };
  }

  const compositeKey = `${platform}::${snapshot.conversationKey}`;
  if (knownWorkbenchConversationKeys?.has(compositeKey)) {
    return { isExternal: false, isKnownGcbConversation: true, hasBoundTaskMismatch: false };
  }

  return { isExternal: true, isKnownGcbConversation: false, hasBoundTaskMismatch: false };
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

export type ResolveWorkerConversationTabParams = Pick<
  ResolveExistingConversationTabParams,
  'targetPlatform' | 'targetConvKey' | 'sessionTabId' | 'isWorkerTab' | 'getTab' | 'queryPlatformTabs'
>;

/**
 * Finds a background worker tab (GCB Dock / subagent) that is already displaying
 * `(targetPlatform, targetConvKey)`. Used so clicking such a session in the Workbench list
 * switches to the live worker tab instead of opening a duplicate tab for the same URL.
 * Never matches `conv:new` (blank new chats are not unique addresses).
 */
export async function resolveWorkerConversationTabId(
  params: ResolveWorkerConversationTabParams,
): Promise<number | null> {
  const { targetPlatform, targetConvKey } = params;
  if (!targetConvKey || targetConvKey === 'conv:new') {
    return null;
  }

  if (typeof params.sessionTabId === 'number' && params.isWorkerTab(params.sessionTabId)) {
    const hinted = await params.getTab(params.sessionTabId).catch(() => null);
    if (
      hinted &&
      typeof hinted.id === 'number' &&
      deriveTabConversationKey(targetPlatform, hinted) === targetConvKey
    ) {
      return hinted.id;
    }
  }

  const queriedTabs = await params.queryPlatformTabs(targetPlatform).catch(() => []);
  for (const tab of queriedTabs) {
    if (typeof tab.id !== 'number' || !params.isWorkerTab(tab.id)) continue;
    if (deriveTabConversationKey(targetPlatform, tab) === targetConvKey) {
      return tab.id;
    }
  }
  return null;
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

export class TabMessagingAdapter implements PlatformAdapter {
  private boundTabId: number | null = null;
  private boundPlatform: WebModelPlatform | null = null;
  private preferredPlatform: WebModelPlatform = 'gemini';
  private readonly listeners = new Set<(event: AdapterEvent) => void>();

  private outboundHydrator: TabOutboundMentionHydrator | null = null;

  constructor(
    private readonly excludedWorkerTabIds?: ReadonlySet<number>,
    outboundHydrator?: TabOutboundMentionHydrator | null,
  ) {
    this.outboundHydrator = outboundHydrator ?? null;
  }

  setOutboundHydrator(hydrator: TabOutboundMentionHydrator | null): void {
    this.outboundHydrator = hydrator;
  }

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
    const { capabilities } = getPlatformDescriptor(platform);
    if (options?.requireModel && (!capabilities.supportsDockModelSelection || !options.desiredModel)) {
      throw new Error('This tab cannot apply the requested web model');
    }
    const prefs = await loadPreferences().catch(() => null);
    const desiredModel = !capabilities.supportsInteractiveModelPicker
      ? undefined
      : (options?.desiredModel ??
        // Each conversation owns its model; only a brand-new chat starts from the GCB-wide one.
        (await resolveConversationModel({
          platform,
          conversationKey: expected.conversationKey,
          globalSelection: prefs?.selectedModelByPlatform?.[platform],
        })));
    let effectiveText = text;
    if (this.outboundHydrator) {
      const hydrated = await this.outboundHydrator
        .hydrateSend({ tabId, text })
        .catch(() => ({ text }));
      effectiveText = hydrated.text;
    }
    const msg: BackgroundToContentMessage = {
      channel: 'gcb:content-cmd',
      // Old content scripts must reject a required selection instead of sending best-effort.
      cmd: options?.requireModel ? 'sendWithModel' : 'send',
      text: effectiveText,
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
    // The caller resolves the conversation's own model (see `editAndRerunMessage`); never fall
    // back to the GCB-wide model here, or an edit would hijack the conversation's model.
    const desiredModel = getPlatformDescriptor(platform).capabilities.supportsInteractiveModelPicker
      ? params.desiredModel
      : undefined;
    let hydratedMentionContext = params.hydratedMentionContext;
    if (hydratedMentionContext === undefined && this.outboundHydrator) {
      const hyd = await this.outboundHydrator
        .hydrateEdit({ tabId, newText: params.newText })
        .catch(() => ({} as { hydratedMentionContext?: string }));
      hydratedMentionContext = hyd.hydratedMentionContext;
    }
    const msg: BackgroundToContentMessage = {
      channel: 'gcb:content-cmd',
      cmd: 'editUserTurn',
      originalText: params.originalText,
      newText: params.newText,
      userTurnIndex: params.userTurnIndex,
      ...(typeof params.absoluteUserTurnIndex === 'number'
        ? { absoluteUserTurnIndex: params.absoluteUserTurnIndex }
        : {}),
      ...(typeof params.totalSentUserTurns === 'number'
        ? { totalSentUserTurns: params.totalSentUserTurns }
        : {}),
      ...(typeof params.isUniqueOriginalText === 'boolean'
        ? { isUniqueOriginalText: params.isUniqueOriginalText }
        : {}),
      ...(params.prevUserText ? { prevUserText: params.prevUserText } : {}),
      ...(params.nextUserText ? { nextUserText: params.nextUserText } : {}),
      ...(params.domMessageKey ? { domMessageKey: params.domMessageKey } : {}),
      ...(params.targetSessionId ? { targetSessionId: params.targetSessionId } : {}),
      ...(typeof params.targetRound === 'number' ? { targetRound: params.targetRound } : {}),
      ...(params.targetRequestId ? { targetRequestId: params.targetRequestId } : {}),
      ...(params.expectedGcbSessionId
        ? { expectedGcbSessionId: params.expectedGcbSessionId }
        : {}),
      ...(params.knownGcbSessionIds && params.knownGcbSessionIds.length > 0
        ? { knownGcbSessionIds: params.knownGcbSessionIds }
        : {}),
      ...(typeof params.expectedGcbRound === 'number'
        ? { expectedGcbRound: params.expectedGcbRound }
        : {}),
      ...(hydratedMentionContext ? { hydratedMentionContext } : {}),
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

    if (params.replaceAll) {
      if (existingPreviews > 0) {
        await sendTopFrameContentCmd(tabId, {
          channel: 'gcb:content-cmd',
          cmd: 'removeAttachedImages',
          removeAll: true,
          preserveFocus: true,
        }).catch(() => null);
      }
      if (params.images.length > 0) {
        const imgResp = await sendTopFrameContentCmd<{ ok: boolean; error?: string }>(tabId, {
          channel: 'gcb:content-cmd',
          cmd: 'attachImages',
          images: params.images,
          preserveFocus: true,
          uploadSettleTimeoutMs: 6_000,
        }).catch(() => null);
        if (imgResp && imgResp.ok === false) {
          throw new Error(imgResp.error ?? '图片上传到左侧页面失败');
        }
      }
      return;
    }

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

    const desc = getPlatformDescriptor(targetPlatform);
    const label = desc.displayName;
    const shortChannel = desc.shortLabel;
    throw new Error(
      `未找到已打开的 ${label} (${originPrefix}) 通道标签页，请点击右上角「${shortChannel} 通道」打开`,
    );
  }

  async resolveActiveOrBoundGeminiTab(): Promise<number> {
    const resolved = await this.resolveActiveOrBoundTab();
    return resolved.tabId;
  }
}

export async function waitForModelTabReady(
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

export async function activateTabAndWindow(tabId: number): Promise<void> {
  const updated = await chrome.tabs.update(tabId, { active: true }).catch(() => null);
  if (updated && typeof updated.windowId === 'number' && chrome.windows?.update) {
    await chrome.windows.update(updated.windowId, { focused: true }).catch(() => undefined);
  }
}

export type ModelTabRef = { tabId: number; platform: WebModelPlatform };
