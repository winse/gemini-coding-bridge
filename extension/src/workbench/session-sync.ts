import { BridgeDashboardState, NavGuardConfirmedMessage } from '../runtime-messages';
import { WebModelPlatform } from '../storage/preferences';

export function getNewChatUrl(platform: WebModelPlatform): string {
  return platform === 'aistudio'
    ? 'https://aistudio.google.com/prompts/new_chat'
    : 'https://gemini.google.com/app';
}

export interface TabNavigator {
  sendNavigateNewChat(
    tabId: number,
    url: string,
  ): Promise<{ ok?: boolean; method?: 'spa' | 'reload' } | null>;
  updateTabUrl(tabId: number, url: string): Promise<void>;
}

export async function navigateModelTabToNewChat(
  tabId: number,
  platform: WebModelPlatform,
  navigator: TabNavigator,
): Promise<'spa' | 'reload'> {
  const newChatUrl = getNewChatUrl(platform);
  const resp = await navigator.sendNavigateNewChat(tabId, newChatUrl).catch(() => null);
  if (resp?.ok && resp.method === 'spa') {
    return 'spa';
  }
  await navigator.updateTabUrl(tabId, newChatUrl).catch(() => undefined);
  return 'reload';
}

export interface BidirectionalNewChatSyncOptions {
  resetWorkbenchSession(): Promise<BridgeDashboardState | void>;
  navigateTab(tabId: number, platform: WebModelPlatform): Promise<unknown>;
  onStateUpdated?(state: BridgeDashboardState): void;
}

/**
 * Keeps "New Chat" 100% synchronized in both directions between the Workbench UI and the
 * host Gemini Web / Google AI Studio tab:
 * - Workbench `+ 新建` -> resets Workbench session AND clicks/navigates Gemini/AI Studio to a new chat.
 * - Gemini/AI Studio "New chat" (either directly or after confirming the navigation-guard leave dialog)
 *   -> resets Workbench to a fresh blank session so both sides stay in lockstep.
 */
export function createBidirectionalNewChatSync(options: BidirectionalNewChatSyncOptions) {
  let latestState: BridgeDashboardState | null = null;
  let prevTabId: number | null = null;
  let prevConvKey: string | null = null;
  let syncResetInFlight = false;

  async function triggerWorkbenchResetOnly(): Promise<void> {
    if (syncResetInFlight) return;
    syncResetInFlight = true;
    try {
      const next = await options.resetWorkbenchSession();
      if (next) {
        latestState = next;
        options.onStateUpdated?.(next);
      }
    } finally {
      syncResetInFlight = false;
    }
  }

  return {
    getLatestState(): BridgeDashboardState | null {
      return latestState;
    },

    observeState(next: BridgeDashboardState): void {
      const activeTab = next.activeTabGemini;
      const nextTabId = activeTab?.tabId ?? null;
      const nextConvKey = activeTab?.conversationKey ?? null;

      const transitionedToNewChat =
        nextTabId !== null &&
        nextTabId === prevTabId &&
        prevConvKey !== null &&
        prevConvKey !== 'conv:new' &&
        nextConvKey === 'conv:new';

      latestState = next;
      prevTabId = nextTabId;
      prevConvKey = nextConvKey;

      if (
        transitionedToNewChat &&
        next.checkpoint &&
        next.checkpoint.binding.conversationKey !== 'conv:new'
      ) {
        void triggerWorkbenchResetOnly();
      }
    },

    handleContentMessage(raw: unknown, senderTabId?: number): void {
      if (!raw || typeof raw !== 'object') return;
      const msg = raw as Partial<NavGuardConfirmedMessage>;
      if (msg.channel !== 'gcb:nav-guard-confirmed' || !msg.isNewChat) return;

      const activeTabId =
        latestState?.activeTabGemini?.tabId ?? latestState?.checkpoint?.binding.tabId ?? null;
      if (activeTabId !== null && typeof senderTabId === 'number' && senderTabId !== activeTabId) {
        return;
      }
      prevConvKey = 'conv:new';
      void triggerWorkbenchResetOnly();
    },

    async resetBothSides(): Promise<void> {
      const targetTab = latestState?.activeTabGemini ?? null;
      const targetTabId = targetTab?.tabId ?? latestState?.checkpoint?.binding.tabId ?? null;
      const targetPlatform: WebModelPlatform =
        targetTab?.platform ??
        latestState?.checkpoint?.platform ??
        latestState?.preferences.preferredPlatform ??
        'gemini';

      syncResetInFlight = true;
      try {
        const next = await options.resetWorkbenchSession();
        if (next) {
          latestState = next;
          options.onStateUpdated?.(next);
        }
        if (targetTabId !== null) {
          prevTabId = targetTabId;
          prevConvKey = 'conv:new';
          await options.navigateTab(targetTabId, targetPlatform);
        }
      } finally {
        syncResetInFlight = false;
      }
    },
  };
}
