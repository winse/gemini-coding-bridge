import { isElementVisible, isInsideGcbUi } from '../adapter/common/dom';
import { getPlatformDomDriver } from '../adapter/registry';
import { getPlatformDescriptor, WebModelPlatform } from '../platform/registry';
import { ActiveTaskGuardState } from '../runtime-messages';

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
  return getPlatformDescriptor(platform).deriveConversationKey(pathname, search);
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

const NEW_CHAT_TEXT_RE =
  /^(?:new chat|start new chat|new prompt|发起新对话|发起新聊天|新对话|新聊天)$/i;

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

  const rawNode = rawTarget as (Node & { nodeType?: number; parentElement?: Element | null }) | null;
  const el: Element | null =
    rawNode && rawNode.nodeType === 1
      ? (rawNode as unknown as Element)
      : rawNode && typeof rawNode.nodeType === 'number'
        ? (rawNode.parentElement ?? null)
        : null;
  if (!el || isInsideGcbUi(el)) return null;

  const desc = getPlatformDescriptor(platform);
  const navSpec = getPlatformDomDriver(platform).navigation;
  const fallbackOrigin = desc.origin;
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
    const isNewChatAnchor = anchor.matches(navSpec.newChatSelectors);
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
  const newChatBtn = el.closest<HTMLElement>(navSpec.newChatSelectors);
  if (newChatBtn && !isInsideGcbUi(newChatBtn)) {
    return {
      element: newChatBtn,
      targetLabel: extractCompactLabel(newChatBtn) || '新对话',
      targetUrl: null,
      isNewChat: true,
    };
  }
  const plainNewChatBtn = el.closest<HTMLElement>('button, [role="button"]');
  if (
    plainNewChatBtn &&
    !isInsideGcbUi(plainNewChatBtn) &&
    plainNewChatBtn.closest('bard-sidenav, nav, aside, header')
  ) {
    const label = extractCompactLabel(plainNewChatBtn);
    if (label && NEW_CHAT_TEXT_RE.test(label)) {
      return {
        element: plainNewChatBtn,
        targetLabel: label,
        targetUrl: null,
        isNewChat: true,
      };
    }
  }

  // 3. Non-anchor SPA sidebar conversation list items
  const convItem = el.closest<HTMLElement>(navSpec.conversationItemSelectors);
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
  const navSpec = getPlatformDomDriver(platform).navigation;
  const resolveClickable = (el: HTMLElement): HTMLElement | null => {
    if (isInsideGcbUi(el)) return null;
    if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') return null;
    // Unwrap custom Angular host wrappers (e.g. <side-nav-action-button>) to click the inner button/link
    const innerClickable = el.matches('button, a[href], [role="button"]')
      ? el
      : el.querySelector<HTMLElement>('button, a[href], [role="button"]');
    if (
      innerClickable &&
      !innerClickable.hasAttribute('disabled') &&
      innerClickable.getAttribute('aria-disabled') !== 'true'
    ) {
      return innerClickable;
    }
    return el;
  };

  const isPrimaryNewChatButton = (el: HTMLElement): boolean => {
    const testId = (el.getAttribute('data-testid') ?? el.getAttribute('data-test-id') ?? '').toLowerCase();
    if (testId === 'create-new-chat-button' || testId === 'new-chat-button') return true;
    const href = (el.getAttribute('href') ?? '').trim();
    if (href === '/' || href === '/app' || href === '/prompts/new_chat') return true;
    const aria = (el.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim();
    if (aria && NEW_CHAT_TEXT_RE.test(aria)) return true;
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (text && NEW_CHAT_TEXT_RE.test(text)) return true;
    return false;
  };

  const seen = new Set<HTMLElement>();
  const collected: HTMLElement[] = [];
  const pushCandidate = (raw: HTMLElement) => {
    const clickable = resolveClickable(raw);
    if (!clickable || seen.has(clickable)) return;
    seen.add(clickable);
    collected.push(clickable);
  };

  for (const el of Array.from(doc.querySelectorAll<HTMLElement>(navSpec.newChatSelectors))) {
    pushCandidate(el);
  }

  // Also scan sidebar/header buttons whose visible text directly matches "新聊天" / "New chat"
  // (e.g. ChatGPT 2026 expanded sidebar `<button>新聊天</button>` which carries no aria-label or href).
  const navRoots = Array.from(doc.querySelectorAll<HTMLElement>('bard-sidenav, nav, aside, header'));
  const textScanRoots = navRoots.length > 0 ? navRoots : doc.body ? [doc.body] : [];
  for (const root of textScanRoots) {
    if (isInsideGcbUi(root)) continue;
    for (const el of Array.from(root.querySelectorAll<HTMLElement>('a[href], button, [role="button"]'))) {
      const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (NEW_CHAT_TEXT_RE.test(text)) {
        pushCandidate(el);
      }
    }
  }

  if (collected.length === 0) return null;

  // Prefer visible primary buttons (e.g. `<button>新聊天</button>` or visible `aria-label="新聊天"`)
  // over secondary buttons (`在项目外开启新聊天`) or 0x0 hidden triggers.
  const visible = collected.filter((el) => isElementVisible(el));
  const visiblePrimary = visible.find((el) => isPrimaryNewChatButton(el));
  if (visiblePrimary) return visiblePrimary;
  if (visible[0]) return visible[0];

  const primary = collected.find((el) => isPrimaryNewChatButton(el));
  return primary ?? collected[0] ?? null;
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
    const fallbackOrigin = getPlatformDescriptor(options.platform).origin;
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
