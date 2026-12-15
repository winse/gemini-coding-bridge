import { deriveAIStudioConversationKey } from '../adapter/aistudio';
import { deriveChatGptConversationKey } from '../adapter/chatgpt';
import { deriveConversationKey } from '../adapter/gemini/reader';
import { isInsideGcbUi } from '../adapter/common/dom';
import { ActiveTaskGuardState } from '../runtime-messages';
import { WebModelPlatform } from '../storage/preferences';

export const INPAGE_NAV_GUARD_HOST_ID = 'gcb-inpage-nav-guard-host';

export interface ConversationSwitchTarget {
  element: HTMLElement;
  targetLabel: string;
  targetUrl: string | null;
  isNewChat?: boolean;
}

export interface NavigationGuardOptions {
  platform: WebModelPlatform;
  doc?: Document;
  win?: Window;
  onConfirmLeave?: (target: ConversationSwitchTarget) => void;
}

export interface NavigationGuardHandle {
  updateState(next: ActiveTaskGuardState): void;
  getState(): ActiveTaskGuardState;
  isPromptOpen(): boolean;
  bypassFor(durationMs?: number): void;
  dispose(): void;
}

const IGNORED_ACTION_SELECTOR = [
  'button[aria-haspopup="menu"]',
  'button[data-test-id*="actions"]',
  'button[data-test-id*="menu"]',
  '[role="menuitem"]',
  'mat-menu',
  'mat-dialog-container',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '.cdk-overlay-container',
  '.conversation-actions-container',
  '.conversation-actions-menu-button',
  'button[aria-label*="More options" i]',
  'button[aria-label*="Open menu" i]',
  'button[aria-label*="更多选项"]',
  'button[aria-label*="更多操作"]',
].join(', ');

const NEW_CHAT_SELECTORS: Record<WebModelPlatform, string> = {
  gemini: [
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
  aistudio: [
    'button[aria-label*="new chat" i]',
    'button[aria-label*="new prompt" i]',
    '[data-test-id*="new-chat"]',
    '[data-test-id*="new-prompt"]',
  ].join(', '),
  chatgpt: [
    '[data-testid="create-new-chat-button"]',
    'a[data-testid="create-new-chat-button"]',
    'a[href="/"]',
    'button[aria-label*="New chat" i]',
    'button[aria-label*="新聊天"]',
    'button[aria-label*="新对话"]',
  ].join(', '),
};

const CONVERSATION_ITEM_SELECTORS: Record<WebModelPlatform, string> = {
  gemini: [
    '[data-test-id="conversation"]',
    'conversation-list-item',
    'conversations-list [role="button"]',
    '.conversation-items-container [role="button"]',
    'bard-sidenav .conversation[role="button"]',
    'a.conversation',
  ].join(', '),
  aistudio: ['ms-prompt-history-item', 'ms-library-table tr[role="row"]'].join(', '),
  chatgpt: [
    'a[data-sidebar-item="true"][href*="/c/"]',
    '[data-testid^="history-item-"]',
    'nav a[href*="/c/"]',
  ].join(', '),
};

const GUARD_MODAL_CSS = `
:host {
  all: initial;
  font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif;
}

.gcb-guard-backdrop {
  position: fixed;
  inset: 0;
  z-index: 2147483002;
  background: rgba(15, 23, 42, 0.52);
  backdrop-filter: blur(2px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  box-sizing: border-box;
}

.gcb-guard-backdrop[hidden] {
  display: none !important;
}

.gcb-guard-dialog {
  width: 100%;
  max-width: 440px;
  background: #ffffff;
  color: #18181b;
  border: 1px solid #e4e4e7;
  border-radius: 14px;
  box-shadow: 0 20px 50px rgba(0, 0, 0, 0.28);
  padding: 20px 22px 18px;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.gcb-guard-head {
  display: flex;
  align-items: center;
  gap: 10px;
}

.gcb-guard-icon {
  width: 30px;
  height: 30px;
  border-radius: 999px;
  background: #fef3c7;
  color: #b45309;
  font-size: 16px;
  font-weight: 700;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.gcb-guard-title {
  margin: 0;
  font-size: 15.5px;
  font-weight: 650;
  line-height: 1.35;
  color: #09090b;
}

.gcb-guard-body {
  margin: 0;
  font-size: 13px;
  line-height: 1.6;
  color: #3f3f46;
}

.gcb-guard-meta {
  background: #f4f4f5;
  border: 1px solid #e4e4e7;
  border-radius: 9px;
  padding: 9px 12px;
  font-size: 12.25px;
  line-height: 1.55;
  color: #27272a;
  display: flex;
  flex-direction: column;
  gap: 3px;
  word-break: break-word;
}

.gcb-guard-tip {
  background: #fffbeb;
  border: 1px solid #fde68a;
  border-radius: 9px;
  padding: 8px 11px;
  font-size: 12px;
  line-height: 1.5;
  color: #92400e;
}

.gcb-guard-tip[hidden] {
  display: none !important;
}

.gcb-guard-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 4px;
}

.gcb-guard-btn {
  appearance: none;
  border: 1px solid #d4d4d8;
  background: #ffffff;
  color: #18181b;
  border-radius: 8px;
  padding: 7px 13px;
  font-size: 12.5px;
  font-weight: 550;
  line-height: 1.25;
  cursor: pointer;
  transition: background 0.12s ease, border-color 0.12s ease;
}

.gcb-guard-btn:hover {
  background: #f4f4f5;
}

.gcb-guard-btn:focus-visible {
  outline: 2px solid #2563eb;
  outline-offset: 2px;
}

.gcb-guard-btn-primary {
  background: #18181b;
  border-color: #18181b;
  color: #ffffff;
}

.gcb-guard-btn-primary:hover {
  background: #27272a;
}

.gcb-guard-btn-warn {
  background: #fef3c7;
  border-color: #f59e0b;
  color: #92400e;
}

.gcb-guard-btn-warn:hover {
  background: #fde68a;
}

.gcb-guard-btn-newtab {
  margin-right: auto;
  color: #2563eb;
  border-color: #bfdbfe;
  background: #eff6ff;
}

.gcb-guard-btn-newtab:hover {
  background: #dbeafe;
}

.gcb-guard-btn[hidden] {
  display: none !important;
}
`;

function deriveKeyForPlatform(platform: WebModelPlatform, pathname: string, search: string): string {
  if (platform === 'aistudio') return deriveAIStudioConversationKey(pathname, search);
  if (platform === 'chatgpt') return deriveChatGptConversationKey(pathname, search);
  return deriveConversationKey(pathname, search);
}

function extractCompactLabel(el: HTMLElement): string {
  const aria = (el.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim();
  const title = (el.getAttribute('title') ?? '').replace(/\s+/g, ' ').trim();
  const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
  const raw = text || aria || title;
  if (!raw) return '';
  return raw.length > 48 ? `${raw.slice(0, 48)}…` : raw;
}

function isSelectedConversationItem(item: HTMLElement): boolean {
  if (
    item.classList.contains('selected') ||
    item.getAttribute('aria-current') === 'page' ||
    item.getAttribute('aria-selected') === 'true'
  ) {
    return true;
  }
  const activeAncestor = item.closest('.selected, [aria-current="page"], [aria-selected="true"]');
  return Boolean(activeAncestor && activeAncestor.contains(item) && item.contains(activeAncestor) === false
    ? activeAncestor.matches('[data-test-id="conversation"], conversation-list-item, .conversation, a')
    : activeAncestor === item);
}

/**
 * Pure detector identifying whether a click/keyboard target on Gemini Web or Google AI Studio
 * will switch away from the currently bound conversation page.
 */
export function detectConversationSwitchTarget(
  rawTarget: EventTarget | null,
  platform: WebModelPlatform,
  currentHref: string,
  guard: ActiveTaskGuardState,
): ConversationSwitchTarget | null {
  if (!guard.active) return null;

  const el =
    rawTarget instanceof Element
      ? rawTarget
      : rawTarget instanceof Node
        ? rawTarget.parentElement
        : null;
  if (!el || isInsideGcbUi(el)) return null;

  const fallbackOrigin =
    platform === 'aistudio'
      ? 'https://aistudio.google.com'
      : platform === 'chatgpt'
        ? 'https://chatgpt.com'
        : 'https://gemini.google.com';
  let currentUrl: URL;
  try {
    currentUrl = new URL(currentHref, fallbackOrigin);
  } catch {
    return null;
  }

  const currentKey = deriveKeyForPlatform(platform, currentUrl.pathname, currentUrl.search);
  const boundKey = guard.conversationKey;
  // Never trap the user when they are already on a different conversation (e.g. clicking back to the bound one!)
  if (boundKey && boundKey !== 'conv:new' && currentKey !== boundKey) {
    return null;
  }

  if (el.closest(IGNORED_ACTION_SELECTOR)) {
    return null;
  }

  // 1. Anchor navigation (`<a href="...">`)
  const anchor = el.closest<HTMLAnchorElement>('a[href]');
  if (anchor && !isInsideGcbUi(anchor)) {
    if (anchor.hasAttribute('download')) return null;
    if ((anchor.getAttribute('target') ?? '').toLowerCase() === '_blank') return null;

    const rawHref = (anchor.getAttribute('href') ?? '').trim();
    if (!rawHref || rawHref.startsWith('#')) return null;

    let hrefUrl: URL;
    try {
      hrefUrl = new URL(rawHref, currentUrl.href);
    } catch {
      return null;
    }
    if (
      hrefUrl.protocol === 'javascript:' ||
      hrefUrl.protocol === 'mailto:' ||
      hrefUrl.protocol === 'tel:'
    ) {
      return null;
    }

    if (hrefUrl.origin !== currentUrl.origin) {
      return {
        element: anchor,
        targetLabel: extractCompactLabel(anchor) || hrefUrl.hostname,
        targetUrl: hrefUrl.protocol === 'https:' || hrefUrl.protocol === 'http:' ? hrefUrl.toString() : null,
      };
    }

    const targetKey = deriveKeyForPlatform(platform, hrefUrl.pathname, hrefUrl.search);
    const isNewChatAnchor = anchor.matches(NEW_CHAT_SELECTORS[platform]);
    if (hrefUrl.pathname === currentUrl.pathname && hrefUrl.search === currentUrl.search) {
      if (isNewChatAnchor && currentKey === 'conv:new') {
        return {
          element: anchor,
          targetLabel: extractCompactLabel(anchor) || '新对话',
          targetUrl: hrefUrl.toString(),
          isNewChat: true,
        };
      }
      return null;
    }

    if (targetKey === currentKey && currentKey !== 'conv:new') {
      return null;
    }

    return {
      element: anchor,
      targetLabel:
        extractCompactLabel(anchor) || (targetKey === 'conv:new' ? '新对话' : '其他会话'),
      targetUrl: hrefUrl.toString(),
      isNewChat: targetKey === 'conv:new' || isNewChatAnchor,
    };
  }

  // 2. Non-anchor "New chat / New prompt" buttons
  const newChatBtn = el.closest<HTMLElement>(NEW_CHAT_SELECTORS[platform]);
  if (newChatBtn && !isInsideGcbUi(newChatBtn)) {
    return {
      element: newChatBtn,
      targetLabel: extractCompactLabel(newChatBtn) || '新对话',
      targetUrl: null,
      isNewChat: true,
    };
  }

  // 3. Non-anchor SPA sidebar conversation list items
  const convItem = el.closest<HTMLElement>(CONVERSATION_ITEM_SELECTORS[platform]);
  if (convItem && !isInsideGcbUi(convItem)) {
    if (isSelectedConversationItem(convItem)) {
      return null;
    }
    const nestedBtn = el.closest<HTMLButtonElement>('button');
    if (nestedBtn && nestedBtn !== convItem && convItem.contains(nestedBtn)) {
      return null;
    }
    return {
      element: convItem,
      targetLabel: extractCompactLabel(convItem) || '其他会话',
      targetUrl: null,
    };
  }

  return null;
}

/**
 * Installs a capture-phase conversation switch guard & isolated Shadow DOM confirmation dialog
 * on Gemini Web / Google AI Studio so accidental sidebar clicks, "New chat", or tab reloads
 * warn the user before interrupting an active local coding task.
 *
 * - Zero `innerHTML` (pure `createElement` + `textContent`, Trusted Types compliant).
 * - Non-blocking (does not freeze Chrome extension messaging or background workers like `window.confirm`).
 * - Tagged with `data-gcb-ui="true"` so DOM adapters ignore all modal nodes and mutations.
 */
/**
 * Finds the native "New chat / New prompt" trigger button on Gemini Web or Google AI Studio
 * so Workbench's "+ 新建" action can perform an instant SPA new-chat transition without reload.
 */
export function findNewChatTriggerElement(
  doc: Document,
  platform: WebModelPlatform,
): HTMLElement | null {
  const candidates = Array.from(doc.querySelectorAll<HTMLElement>(NEW_CHAT_SELECTORS[platform]));
  for (const el of candidates) {
    if (isInsideGcbUi(el)) continue;
    if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') continue;
    // Unwrap custom Angular host wrappers (e.g. <side-nav-action-button>) to click the inner button/link
    const innerClickable = el.matches('button, a[href], [role="button"]')
      ? el
      : el.querySelector<HTMLElement>('button, a[href], [role="button"]');
    if (innerClickable && !innerClickable.hasAttribute('disabled') && innerClickable.getAttribute('aria-disabled') !== 'true') {
      return innerClickable;
    }
    return el;
  }

  // Fallback: match visible sidebar "New chat" / "新对话" / "发起新对话" button or link by text
  const NEW_CHAT_TEXT_RE = /^(?:new chat|start new chat|new prompt|发起新对话|发起新聊天|新对话|新聊天)$/i;
  const navRoot = doc.querySelector<HTMLElement>('bard-sidenav, nav, aside') ?? doc.body;
  const navClickables = Array.from(navRoot.querySelectorAll<HTMLElement>('a[href], button, [role="button"]'));
  for (const el of navClickables) {
    if (isInsideGcbUi(el)) continue;
    if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') continue;
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (NEW_CHAT_TEXT_RE.test(text)) {
      return el;
    }
  }

  return null;
}

export function mountConversationNavigationGuard(
  options: NavigationGuardOptions,
): NavigationGuardHandle {
  const doc = options.doc ?? document;
  const win = options.win ?? window;

  doc.getElementById(INPAGE_NAV_GUARD_HOST_ID)?.remove();

  const hostEl = doc.createElement('div');
  hostEl.id = INPAGE_NAV_GUARD_HOST_ID;
  hostEl.setAttribute('data-gcb-ui', 'true');
  const shadow = hostEl.attachShadow({ mode: 'open' });

  const styleEl = doc.createElement('style');
  styleEl.textContent = GUARD_MODAL_CSS;

  const backdrop = doc.createElement('div');
  backdrop.className = 'gcb-guard-backdrop';
  backdrop.dataset.testid = 'gcb-nav-guard-backdrop';
  backdrop.hidden = true;

  const dialog = doc.createElement('div');
  dialog.className = 'gcb-guard-dialog';
  dialog.setAttribute('role', 'alertdialog');
  dialog.setAttribute('aria-modal', 'true');
  dialog.dataset.testid = 'gcb-nav-guard-dialog';

  const head = doc.createElement('div');
  head.className = 'gcb-guard-head';
  const icon = doc.createElement('span');
  icon.className = 'gcb-guard-icon';
  icon.textContent = '!';
  const titleEl = doc.createElement('h2');
  titleEl.className = 'gcb-guard-title';
  titleEl.textContent = '切换会话将暂停当前任务';
  head.append(icon, titleEl);

  const bodyEl = doc.createElement('p');
  bodyEl.className = 'gcb-guard-body';

  const metaEl = doc.createElement('div');
  metaEl.className = 'gcb-guard-meta';
  const metaTaskLine = doc.createElement('div');
  const metaTargetLine = doc.createElement('div');
  metaEl.append(metaTaskLine, metaTargetLine);

  const tipEl = doc.createElement('div');
  tipEl.className = 'gcb-guard-tip';
  tipEl.hidden = true;

  const actions = doc.createElement('div');
  actions.className = 'gcb-guard-actions';

  const newTabBtn = doc.createElement('button');
  newTabBtn.type = 'button';
  newTabBtn.className = 'gcb-guard-btn gcb-guard-btn-newtab';
  newTabBtn.dataset.testid = 'gcb-nav-guard-newtab';
  newTabBtn.textContent = '在新标签页打开 ↗';
  newTabBtn.hidden = true;

  const proceedBtn = doc.createElement('button');
  proceedBtn.type = 'button';
  proceedBtn.className = 'gcb-guard-btn gcb-guard-btn-warn';
  proceedBtn.dataset.testid = 'gcb-nav-guard-confirm';
  proceedBtn.textContent = '仍要切换（暂停任务）';

  const stayBtn = doc.createElement('button');
  stayBtn.type = 'button';
  stayBtn.className = 'gcb-guard-btn gcb-guard-btn-primary';
  stayBtn.dataset.testid = 'gcb-nav-guard-cancel';
  stayBtn.textContent = '留在当前会话';

  actions.append(newTabBtn, proceedBtn, stayBtn);
  dialog.append(head, bodyEl, metaEl, tipEl, actions);
  backdrop.appendChild(dialog);
  shadow.append(styleEl, backdrop);
  (doc.documentElement ?? doc.body).appendChild(hostEl);

  let guardState: ActiveTaskGuardState = { active: false };
  let pendingSwitch: ConversationSwitchTarget | null = null;
  let bypassUntilMs = 0;

  function isBypassed(): boolean {
    return Date.now() < bypassUntilMs;
  }

  function closeModal(): void {
    pendingSwitch = null;
    backdrop.hidden = true;
  }

  function openModal(target: ConversationSwitchTarget): void {
    pendingSwitch = target;
    const project = guardState.projectName ? `项目 ${guardState.projectName}` : '当前项目';
    const roundPart = typeof guardState.round === 'number' ? ` · 第 ${guardState.round} 轮` : '';
    const statusPart = guardState.stateLabel ? `（${guardState.stateLabel}）` : '';

    bodyEl.textContent = guardState.hasPendingResult
      ? '当前页面会话还有未发送或待确认的本地工具结果。切换到其他会话会暂停当前任务并中断自动续轮（待发结果会隔离保存，不会串入新会话）。'
      : '当前页面会话正在执行本地编程任务。切换到其他会话会导致当前调用暂停/中断（已产出结果会被隔离保存，稍后可一键切回原会话继续）。';

    metaTaskLine.textContent = `当前任务：${project}${roundPart}${statusPart}`;
    metaTargetLine.textContent = `即将前往：${target.targetLabel}`;

    const runningSubs = guardState.runningSubagents ?? 0;
    if (runningSubs > 0) {
      tipEl.textContent = `提示：当前有 ${runningSubs} 个后台子代理在独立标签页运行，建议直接在右侧「并行与后台」面板查看进度，无需在左侧切换会话。`;
      tipEl.hidden = false;
    } else {
      tipEl.hidden = true;
    }

    newTabBtn.hidden = !target.targetUrl;
    backdrop.hidden = false;
    stayBtn.focus();
  }

  stayBtn.addEventListener('click', () => {
    closeModal();
  });

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) {
      closeModal();
    }
  });

  newTabBtn.addEventListener('click', () => {
    const url = pendingSwitch?.targetUrl;
    closeModal();
    if (url) {
      win.open(url, '_blank', 'noopener,noreferrer');
    }
  });

  proceedBtn.addEventListener('click', () => {
    const target = pendingSwitch;
    closeModal();
    if (!target) return;
    bypassUntilMs = Date.now() + 1200;
    options.onConfirmLeave?.(target);
    if (target.element.isConnected) {
      target.element.click();
    } else if (target.targetUrl) {
      win.location.assign(target.targetUrl);
    }
  });

  const onCaptureClick = (e: MouseEvent) => {
    if (isBypassed() || !guardState.active) return;
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) {
      return;
    }
    const switchTarget = detectConversationSwitchTarget(
      e.target,
      options.platform,
      win.location.href,
      guardState,
    );
    if (!switchTarget) return;

    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    openModal(switchTarget);
  };

  const onCaptureKeyDown = (e: KeyboardEvent) => {
    if (!backdrop.hidden && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeModal();
      return;
    }
    if (isBypassed() || !guardState.active) return;
    if (e.key !== 'Enter' && e.key !== ' ') return;
    if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || e.isComposing) return;

    const switchTarget = detectConversationSwitchTarget(
      e.target,
      options.platform,
      win.location.href,
      guardState,
    );
    if (!switchTarget) return;

    e.preventDefault();
    e.stopPropagation();
    e.stopImmediatePropagation();
    openModal(switchTarget);
  };

  const onBeforeUnload = (e: BeforeUnloadEvent) => {
    if (isBypassed() || !guardState.active) return;
    const fallbackOrigin =
      options.platform === 'aistudio'
        ? 'https://aistudio.google.com'
        : options.platform === 'chatgpt'
          ? 'https://chatgpt.com'
          : 'https://gemini.google.com';
    try {
      const currentUrl = new URL(win.location.href, fallbackOrigin);
      const currentKey = deriveKeyForPlatform(
        options.platform,
        currentUrl.pathname,
        currentUrl.search,
      );
      if (
        guardState.conversationKey &&
        guardState.conversationKey !== 'conv:new' &&
        currentKey !== guardState.conversationKey
      ) {
        return;
      }
    } catch {
      return;
    }
    e.preventDefault();
    e.returnValue = '';
  };

  doc.addEventListener('click', onCaptureClick, true);
  doc.addEventListener('keydown', onCaptureKeyDown, true);
  win.addEventListener('beforeunload', onBeforeUnload);

  return {
    updateState(next: ActiveTaskGuardState) {
      guardState = { ...next };
      if (!guardState.active && !backdrop.hidden) {
        closeModal();
      }
    },
    getState: () => ({ ...guardState }),
    isPromptOpen: () => !backdrop.hidden,
    bypassFor(durationMs = 1500) {
      bypassUntilMs = Math.max(bypassUntilMs, Date.now() + durationMs);
    },
    dispose() {
      closeModal();
      doc.removeEventListener('click', onCaptureClick, true);
      doc.removeEventListener('keydown', onCaptureKeyDown, true);
      win.removeEventListener('beforeunload', onBeforeUnload);
      hostEl.remove();
    },
  };
}
