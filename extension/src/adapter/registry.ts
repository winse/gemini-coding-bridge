import { COMPILE_ENABLE_CHATGPT, COMPILE_ENABLE_GOOGLE } from '../platform/build-config';
import {
  DEFAULT_WEB_MODEL_PLATFORM,
  getPlatformDescriptor,
  listPlatformDescriptors,
  PlatformDescriptor,
  WebModelPlatform,
} from '../platform/registry';
import { ModelPickerSnapshot } from '../runtime-messages';
import { PersistedModelSelection } from '../storage/preferences';
import { DomAIStudioAdapter, DomAIStudioAdapterOptions } from './aistudio/adapter';
import {
  collectAIStudioTurns,
  computeAIStudioTurnKey,
  findAIStudioComposer,
  readAIStudioTranscript,
} from './aistudio/reader';
import { AISTUDIO_SELECTORS, probeAIStudioDomHealth } from './aistudio/selectors';
import { DomChatGptAdapter, DomChatGptAdapterOptions } from './chatgpt/adapter';
import {
  ensureChatGptModelSelectionApplied,
  findChatGptModelPickerTrigger,
  inspectChatGptModelPickerWithMenu,
  readChatGptModelPickerSnapshot,
  selectChatGptModelPickerOption,
} from './chatgpt/model-picker';
import {
  collectChatGptTurns,
  computeChatGptTurnKey,
  findChatGptComposer,
  isChatGptStopIndicatorPresent,
  readChatGptTranscript,
} from './chatgpt/reader';
import { CHATGPT_SELECTORS, probeChatGptDomHealth } from './chatgpt/selectors';
import { writeChatGptInput } from './chatgpt/sender';
import { extractAssistantText } from './common/display';
import {
  isButtonInteractable,
  isElementVisible,
  isInsideGcbUi,
  isInsideHostModalDialog,
  queryAllOrdered,
  queryFirstVisible,
} from './common/dom';
import { populateComposer } from './common/payload';
import { DomHealthReport } from './common/selector-health';
import {
  ConversationSnapshot,
  ConversationTranscript,
  EditUserTurnResult,
  PlatformAdapter,
} from './common/types';
import { DomGeminiAdapter, DomGeminiAdapterOptions } from './gemini/adapter';
import {
  ensureModelSelectionApplied as ensureGeminiOrAIStudioModelSelectionApplied,
  findModelPickerTrigger as findGeminiOrAIStudioModelPickerTrigger,
  inspectModelPickerWithMenu as inspectGeminiOrAIStudioModelPickerWithMenu,
  readModelPickerSnapshot as readGeminiOrAIStudioModelPickerSnapshot,
  selectModelPickerOption as selectGeminiOrAIStudioModelPickerOption,
} from './gemini/model-picker';
import { computeStableMessageKey, readConversationTranscript } from './gemini/reader';
import { GEMINI_SELECTORS, probeGeminiDomHealth } from './gemini/selectors';

export interface PlatformNavigationDomSpec {
  readonly newChatSelectors: string;
  readonly conversationItemSelectors: string;
  trySpaFallbackNavigate?(doc: Document, conversationKey: string): boolean;
}

export interface PlatformSidebarDomSpec {
  readonly navRootSelector: string;
  readonly rowSelector: string;
  readonly headerTitleSelector: string;
  readonly toggleButtonSelector?: string;
  readonly collapsedDrawerSelector?: string;
  resolveFallbackRowKey?(item: HTMLElement): { conversationKey: string; route?: string } | null;
}

export interface PlatformModelPickerDomDriver {
  findTrigger(doc: Document, opts?: { allowDisabled?: boolean }): HTMLElement | null;
  readSnapshot(doc: Document): ModelPickerSnapshot;
  inspectWithMenu(doc: Document): Promise<ModelPickerSnapshot>;
  selectOption(
    doc: Document,
    targetLabel: string,
    submenuParent?: string,
  ): Promise<ModelPickerSnapshot>;
  ensureApplied(doc: Document, selection: PersistedModelSelection): Promise<ModelPickerSnapshot>;
}

export interface PlatformTurnEditorDomPolicy {
  extractAssistantText?(el: HTMLElement): string;
  readonly requiresSeparateRerunClick?: boolean;
  readonly missingEditButtonReason: string;
  readonly removeImageUnsupportedReason: string;
  readonly addImageUnsupportedReason: string;
}

export interface PlatformDomDriver {
  readonly id: WebModelPlatform;
  readonly descriptor: PlatformDescriptor;
  readonly gcbCodeBlockSelectors: readonly string[];
  readonly navigation: PlatformNavigationDomSpec;
  readonly sidebar: PlatformSidebarDomSpec;
  readonly modelPicker: PlatformModelPickerDomDriver;
  readonly turnEditor: PlatformTurnEditorDomPolicy;
  createAdapter(opts?: {
    doc?: Document;
    win?: Window;
    documentId?: string;
  }): PlatformAdapter & { snapshotSync(): ConversationSnapshot };
  readTranscript(
    doc: Document,
    locationHref: string,
    documentId: string,
    maxTurns?: number,
  ): ConversationTranscript;
  findComposer(doc: Document): HTMLElement | null;
  populateComposerDraft(doc: Document, composer: HTMLElement, text: string): void;
  clearComposerDraft(doc: Document): void;
  collectTurns(doc: Document): { userEls: HTMLElement[]; assistantEls: HTMLElement[] };
  computeTurnKey(el: HTMLElement, prefix: 'a' | 'u', index: number): string;
  findOuterTurnContainer(el: HTMLElement): HTMLElement;
  isGenerating(doc: Document): boolean;
  probeDomHealth(doc: Document, locationHref: string): DomHealthReport;
  applyPostNativeEditBaseline(
    adapter: PlatformAdapter,
    snapshot: ConversationSnapshot,
    editResult: EditUserTurnResult,
  ): void;
}

function findGeminiComposer(doc: Document): HTMLElement | null {
  return queryFirstVisible<HTMLElement>(
    doc,
    GEMINI_SELECTORS.composerInputs,
    (el) => !isInsideGcbUi(el) && !isInsideHostModalDialog(el),
  );
}

function createGeminiDomDriver(): PlatformDomDriver {
  return {
    id: 'gemini',
    descriptor: getPlatformDescriptor('gemini'),
    gcbCodeBlockSelectors: GEMINI_SELECTORS.gcbCodeBlocks,
    navigation: {
      newChatSelectors: [
        '[data-test-id="new-chat-button"]',
        'side-nav-action-button[data-test-id*="new-chat"]',
        'button[aria-label="New chat" i]',
        'button[aria-label="Start new chat" i]',
        'button[aria-label="New temporary chat" i]',
        'button[aria-label="发起新对话"]',
        'button[aria-label="发起新聊天"]',
        'button[aria-label="新对话"]',
        'button[aria-label="新聊天"]',
        'button[aria-label="临时对话"]',
        '[role="button"][aria-label="New chat" i]',
        '[role="button"][aria-label="发起新对话"]',
        '[role="button"][aria-label="新对话"]',
        '[role="button"][aria-label="发起新聊天"]',
      ].join(', '),
      conversationItemSelectors: [
        '[data-test-id="conversation"]',
        'conversation-list-item',
        'conversations-list [role="button"]',
        '.conversation-items-container [role="button"]',
        'bard-sidenav .conversation[role="button"]',
        'a.conversation',
      ].join(', '),
      trySpaFallbackNavigate(doc, conversationKey) {
        if (!conversationKey.startsWith('conv:')) return false;
        const rawId = conversationKey.slice('conv:'.length);
        if (!rawId || rawId === 'new') return false;
        const convEls = Array.from(
          doc.querySelectorAll<HTMLElement>(
            '[data-test-id="conversation"], conversation-list-item',
          ),
        );
        for (const item of convEls) {
          if (isInsideGcbUi(item)) continue;
          const dataId = (item.getAttribute('data-conversation-id') ?? '').replace(/^c_/, '');
          const jslog = item.getAttribute('jslog') ?? '';
          if (
            (dataId && dataId === rawId) ||
            (rawId.length >= 6 && jslog.includes(`c_${rawId}`))
          ) {
            item.click();
            return true;
          }
        }
        return false;
      },
    },
    sidebar: {
      navRootSelector: 'bard-sidenav, conversations-list, nav',
      rowSelector: [
        '[data-test-id="conversation"]',
        'conversation-list-item',
        'conversations-list a[href*="/app/"]',
        'a.conversation[href]',
        'bard-sidenav a[href*="/app/"]',
      ].join(', '),
      headerTitleSelector:
        'header [data-test-id="conversation-title"], .conversation-title-container .conversation-title, top-bar-actions .conversation-title',
      toggleButtonSelector:
        'button[data-test-id="side-nav-menu-button"], button[aria-label*="Main menu" i], button[aria-label*="主菜单"]',
      collapsedDrawerSelector: 'mat-drawer:not(.mat-drawer-opened), bard-sidenav[aria-hidden="true"]',
      resolveFallbackRowKey(item) {
        const dataId =
          item.getAttribute('data-conversation-id') ??
          item.closest('[data-conversation-id]')?.getAttribute('data-conversation-id') ??
          '';
        if (dataId && /^[a-zA-Z0-9_-]{6,64}$/.test(dataId)) {
          const cleanId = dataId.replace(/^c_/, '');
          return { conversationKey: `conv:${cleanId}`, route: `/app/${cleanId}` };
        }
        const jslog = item.getAttribute('jslog') ?? '';
        const jsMatch = jslog.match(/["']c_([a-f0-9]{8,32})["']/i);
        if (jsMatch?.[1]) {
          return { conversationKey: `conv:${jsMatch[1]}`, route: `/app/${jsMatch[1]}` };
        }
        return null;
      },
    },
    modelPicker: {
      findTrigger: (doc, opts) => findGeminiOrAIStudioModelPickerTrigger(doc, 'gemini', opts),
      readSnapshot: (doc) => readGeminiOrAIStudioModelPickerSnapshot(doc, 'gemini'),
      inspectWithMenu: (doc) => inspectGeminiOrAIStudioModelPickerWithMenu(doc, 'gemini'),
      selectOption: (doc, targetLabel, submenuParent) =>
        selectGeminiOrAIStudioModelPickerOption(doc, 'gemini', targetLabel, submenuParent),
      ensureApplied: (doc, selection) =>
        ensureGeminiOrAIStudioModelSelectionApplied(doc, 'gemini', selection),
    },
    turnEditor: {
      extractAssistantText,
      requiresSeparateRerunClick: false,
      missingEditButtonReason:
        '左侧 Gemini 页面该条消息未提供「编辑」按钮（Gemini 通常仅支持编辑当前可编辑的用户消息，不会重复追加历史卡片）',
      removeImageUnsupportedReason: '左侧 Gemini 页面的历史消息原地编辑暂不支持移除已发送图片',
      addImageUnsupportedReason: '左侧 Gemini 页面的历史消息原地编辑暂不支持新增图片',
    },
    createAdapter: (opts) => new DomGeminiAdapter(opts as DomGeminiAdapterOptions),
    readTranscript: (doc, href, documentId, maxTurns) =>
      readConversationTranscript(doc, href, documentId, maxTurns),
    findComposer: findGeminiComposer,
    populateComposerDraft(_doc, composer, text) {
      populateComposer(composer.ownerDocument, composer, text);
    },
    clearComposerDraft(doc) {
      const comp = findGeminiComposer(doc);
      if (comp) populateComposer(doc, comp, '');
    },
    collectTurns(doc) {
      return {
        userEls: queryAllOrdered(doc, GEMINI_SELECTORS.userMessages),
        assistantEls: queryAllOrdered(doc, GEMINI_SELECTORS.assistantMessages),
      };
    },
    computeTurnKey: computeStableMessageKey,
    findOuterTurnContainer: (el) => el.closest<HTMLElement>('div.conversation-container') ?? el,
    isGenerating(doc) {
      for (const sel of GEMINI_SELECTORS.stopButtons) {
        const btn = doc.querySelector<HTMLButtonElement>(sel);
        if (btn && !isInsideGcbUi(btn) && isButtonInteractable(btn)) return true;
      }
      for (const sel of GEMINI_SELECTORS.streamingIndicators) {
        const node = doc.querySelector(sel);
        if (node && !isInsideGcbUi(node) && isElementVisible(node)) return true;
      }
      return false;
    },
    probeDomHealth: (doc, href) => probeGeminiDomHealth(doc, href),
    applyPostNativeEditBaseline(adapter, snap, result) {
      const baselineSnap: ConversationSnapshot = {
        ...snap,
        assistantTurnCount: result.baselineAssistantCount ?? 0,
        assistantMessageKey: result.baselineAssistantKey ?? null,
      };
      if (adapter instanceof DomGeminiAdapter) {
        adapter.markTurnBaseline(baselineSnap, [
          result.replacedAssistantSignature,
          result.preEditTailSignature,
        ]);
      } else {
        adapter.markTurnBaseline(baselineSnap);
      }
    },
  };
}

function createAIStudioDomDriver(): PlatformDomDriver {
  return {
    id: 'aistudio',
    descriptor: getPlatformDescriptor('aistudio'),
    gcbCodeBlockSelectors: AISTUDIO_SELECTORS.gcbCodeBlocks,
    navigation: {
      newChatSelectors: [
        'button[aria-label*="new chat" i]',
        'button[aria-label*="new prompt" i]',
        '[data-test-id*="new-chat"]',
        '[data-test-id*="new-prompt"]',
      ].join(', '),
      conversationItemSelectors: [
        'ms-prompt-history-item',
        'ms-library-table tr[role="row"]',
      ].join(', '),
    },
    sidebar: {
      navRootSelector: 'ms-sidenav, nav, aside',
      rowSelector: ['ms-prompt-history-item', 'a[href*="/prompts/"]', 'a[href*="/apps/"]'].join(
        ', ',
      ),
      headerTitleSelector: 'ms-prompt-header .title, [data-test-id="prompt-title"]',
      toggleButtonSelector:
        'button[aria-label*="Toggle navigation" i], button[aria-label*="Main menu" i]',
      collapsedDrawerSelector: 'mat-drawer:not(.mat-drawer-opened), ms-sidenav[aria-hidden="true"]',
    },
    modelPicker: {
      findTrigger: (doc, opts) => findGeminiOrAIStudioModelPickerTrigger(doc, 'aistudio', opts),
      readSnapshot: (doc) => readGeminiOrAIStudioModelPickerSnapshot(doc, 'aistudio'),
      inspectWithMenu: (doc) => inspectGeminiOrAIStudioModelPickerWithMenu(doc, 'aistudio'),
      selectOption: (doc, targetLabel, submenuParent) =>
        selectGeminiOrAIStudioModelPickerOption(doc, 'aistudio', targetLabel, submenuParent),
      ensureApplied: (doc, selection) =>
        ensureGeminiOrAIStudioModelSelectionApplied(doc, 'aistudio', selection),
    },
    turnEditor: {
      extractAssistantText: (el) => (el.textContent ?? '').trim(),
      requiresSeparateRerunClick: true,
      missingEditButtonReason: '左侧 AI Studio 页面该条消息未提供「编辑」按钮',
      removeImageUnsupportedReason: '左侧 AI Studio 页面的历史消息原地编辑未找到移除图片按钮',
      addImageUnsupportedReason: '左侧 AI Studio 页面的历史消息原地编辑未检测到新增图片成功',
    },
    createAdapter: (opts) => new DomAIStudioAdapter(opts as DomAIStudioAdapterOptions),
    readTranscript: (doc, href, documentId, maxTurns) =>
      readAIStudioTranscript(doc, href, documentId, maxTurns),
    findComposer: (doc) => findAIStudioComposer(doc),
    populateComposerDraft(_doc, composer, text) {
      populateComposer(composer.ownerDocument, composer, text);
    },
    clearComposerDraft(doc) {
      const comp = findAIStudioComposer(doc);
      if (comp) populateComposer(doc, comp, '');
    },
    collectTurns(doc) {
      const parsed = collectAIStudioTurns(doc);
      return { userEls: parsed.userEls, assistantEls: parsed.assistantEls };
    },
    computeTurnKey: computeAIStudioTurnKey,
    findOuterTurnContainer: (el) => el.closest<HTMLElement>('ms-chat-turn') ?? el,
    isGenerating(doc) {
      return Boolean(
        doc.querySelector(
          'ms-chat-turn[aria-busy="true"], ms-chat-turn .thinking-indicator, ms-thought-chunk[data-streaming="true"], button.stoppable',
        ),
      );
    },
    probeDomHealth: (doc, href) => probeAIStudioDomHealth(doc, href),
    applyPostNativeEditBaseline(adapter, snap, result) {
      const baselineSnap: ConversationSnapshot = {
        ...snap,
        assistantTurnCount: result.baselineAssistantCount ?? 0,
        assistantMessageKey: result.baselineAssistantKey ?? null,
      };
      if (adapter instanceof DomAIStudioAdapter) {
        adapter.armSubmissionCycleAfterEdit(baselineSnap, result.replacedAssistantTexts ?? []);
      } else {
        adapter.markTurnBaseline(baselineSnap);
      }
    },
  };
}

function createChatGptDomDriver(): PlatformDomDriver {
  return {
    id: 'chatgpt',
    descriptor: getPlatformDescriptor('chatgpt'),
    gcbCodeBlockSelectors: CHATGPT_SELECTORS.gcbCodeBlocks,
    navigation: {
      newChatSelectors: [
        '[data-testid="create-new-chat-button"]',
        'a[data-testid="create-new-chat-button"]',
        'a[href="/"]',
        'button[aria-label*="New chat" i]',
        'button[aria-label*="新聊天"]',
        'button[aria-label*="新对话"]',
      ].join(', '),
      conversationItemSelectors: [
        'a[data-sidebar-item="true"][href*="/c/"]',
        '[data-testid^="history-item-"]',
        'nav a[href*="/c/"]',
        'aside a[href*="/c/"]',
      ].join(', '),
    },
    sidebar: {
      navRootSelector: '#stage-slideover-sidebar, nav[aria-label*="Chat history" i], nav, aside',
      rowSelector: [
        'a[data-sidebar-item="true"][href*="/c/"]',
        '[data-testid^="history-item-"]',
        'nav a[href*="/c/"]',
        'aside a[href*="/c/"]',
      ].join(', '),
      headerTitleSelector: 'header [data-testid="conversation-title"], header h1',
      toggleButtonSelector:
        'button[data-testid="open-sidebar-button"], button[aria-label*="Open sidebar" i], button[aria-label*="打开边栏"]',
    },
    modelPicker: {
      findTrigger: (doc, opts) => findChatGptModelPickerTrigger(doc, opts),
      readSnapshot: (doc) => readChatGptModelPickerSnapshot(doc),
      inspectWithMenu: (doc) => inspectChatGptModelPickerWithMenu(doc),
      selectOption: (doc, targetLabel, submenuParent) =>
        selectChatGptModelPickerOption(doc, targetLabel, submenuParent),
      ensureApplied: (doc, selection) => ensureChatGptModelSelectionApplied(doc, selection),
    },
    turnEditor: {
      extractAssistantText,
      requiresSeparateRerunClick: false,
      missingEditButtonReason: '左侧 ChatGPT 页面该条消息未提供「编辑」按钮',
      removeImageUnsupportedReason: '左侧 ChatGPT 页面的历史消息原地编辑暂不支持移除已发送图片',
      addImageUnsupportedReason: '左侧 ChatGPT 页面的历史消息原地编辑暂不支持新增图片',
    },
    createAdapter: (opts) => new DomChatGptAdapter(opts as DomChatGptAdapterOptions),
    readTranscript: (doc, href, documentId, maxTurns) =>
      readChatGptTranscript(doc, href, documentId, maxTurns),
    findComposer: (doc) => findChatGptComposer(doc),
    populateComposerDraft(_doc, composer, text) {
      writeChatGptInput(composer, text);
    },
    clearComposerDraft(doc) {
      const comp = findChatGptComposer(doc);
      if (comp) writeChatGptInput(comp, '');
    },
    collectTurns(doc) {
      const parsed = collectChatGptTurns(doc);
      return { userEls: parsed.userEls, assistantEls: parsed.assistantEls };
    },
    computeTurnKey: computeChatGptTurnKey,
    findOuterTurnContainer: (el) =>
      el.closest<HTMLElement>(
        'article[data-testid^="conversation-turn-"], [data-testid^="conversation-turn-"], article[data-turn], [data-chatgpt-assistant-response], [data-transcript-key^="user-message-"], [data-turn-key]',
      ) ?? el,
    isGenerating: (doc) => isChatGptStopIndicatorPresent(doc),
    probeDomHealth: (doc, href) => probeChatGptDomHealth(doc, href),
    applyPostNativeEditBaseline(adapter, snap, result) {
      const baselineSnap: ConversationSnapshot = {
        ...snap,
        assistantTurnCount: result.baselineAssistantCount ?? 0,
        assistantMessageKey: result.baselineAssistantKey ?? null,
      };
      if (adapter instanceof DomChatGptAdapter) {
        adapter.armSubmissionCycleAfterEdit(baselineSnap, result.replacedAssistantTexts ?? []);
      } else {
        adapter.markTurnBaseline(baselineSnap);
      }
    },
  };
}

let compiledDomDriversCache: Map<WebModelPlatform, PlatformDomDriver> | null = null;

function getCompiledDomDrivers(): Map<WebModelPlatform, PlatformDomDriver> {
  if (!compiledDomDriversCache) {
    compiledDomDriversCache = new Map<WebModelPlatform, PlatformDomDriver>();
    if (COMPILE_ENABLE_GOOGLE) {
      compiledDomDriversCache.set('gemini', createGeminiDomDriver());
      compiledDomDriversCache.set('aistudio', createAIStudioDomDriver());
    }
    if (COMPILE_ENABLE_CHATGPT) {
      compiledDomDriversCache.set('chatgpt', createChatGptDomDriver());
    }
  }
  return compiledDomDriversCache;
}

export function getPlatformDomDriver(platform: WebModelPlatform): PlatformDomDriver {
  const drivers = getCompiledDomDrivers();
  return (
    drivers.get(platform) ??
    drivers.get(DEFAULT_WEB_MODEL_PLATFORM) ??
    Array.from(drivers.values())[0]!
  );
}

export function listPlatformDomDrivers(): readonly PlatformDomDriver[] {
  return listPlatformDescriptors().map((d) => getPlatformDomDriver(d.id));
}
