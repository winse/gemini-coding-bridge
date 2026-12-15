import { runWithTemporaryHostFocus } from '../../inpage/focus-guard';
import { WebModelPlatform } from '../../storage/preferences';
import { NativeSidebarConversation } from '../../workbench/sidebar-model';
import { deriveAIStudioConversationKey } from '../aistudio/reader';
import { deriveChatGptConversationKey } from '../chatgpt/reader';
import { deriveConversationKey } from '../gemini/reader';
import { isInsideGcbUi } from './dom';

export type NativeSidebarActionKind =
  | 'pin'
  | 'rename'
  | 'mark_unread'
  | 'share'
  | 'add_to_notebook'
  | 'delete';

export interface NativeSidebarActionResult {
  syncedNative: boolean;
  reason?: string;
}

const SIDEBAR_ICON_LIGATURE_NOISE = new Set([
  'keep',
  'keep_off',
  'push_pin',
  'pin',
  'more_vert',
  'more_horiz',
  'chat',
  'chat_bubble',
  'chat_bubble_outline',
  'delete',
  'edit',
  'share',
  'mark_chat_unread',
  'mark_chat_read',
  'bookmark',
  'folder',
  'chevron_right',
  'expand_more',
]);

const GENERIC_DOC_TITLE_RE =
  /^(?:gemini|google gemini|google ai studio|ai studio|chatgpt|openai chatgpt|new chat|untitled prompt|新对话|新聊天)$/i;

const ACTION_MENU_BUTTON_SELECTORS = [
  'button[data-test-id="actions-menu-button"]',
  'button.conversation-actions-menu-button',
  '.conversation-actions-container button',
  'button[aria-haspopup="menu"]',
  'button[aria-label*="More options" i]',
  'button[aria-label*="Open menu" i]',
  'button[aria-label*="更多选项"]',
  'button[aria-label*="更多操作"]',
].join(', ');

const MENU_PANEL_SELECTORS = [
  '.cdk-overlay-container .mat-mdc-menu-panel',
  '.cdk-overlay-container [role="menu"]',
  '.cdk-overlay-container .cdk-overlay-pane',
  '[data-radix-popper-content-wrapper] [role="menu"]',
  '[role="menu"][data-state="open"]',
].join(', ');

const MENU_ITEM_SELECTORS = [
  'button.mat-mdc-menu-item',
  '.mat-mdc-menu-content button',
  '[role="menuitem"]',
  '[role="menuitemradio"]',
  '[role="menuitemcheckbox"]',
].join(', ');

const ACTION_LABEL_PATTERNS: Record<NativeSidebarActionKind, RegExp> = {
  pin: /^(?:pin|unpin|置顶|取消置顶|固定|取消固定)\b/i,
  rename: /^(?:rename|重命名)\b/i,
  mark_unread: /^(?:mark as unread|mark unread|mark as read|mark read|标为未读|标记为未读|标为已读|标记为已读)/i,
  share: /^(?:share conversation|share chat|share|分享对话|分享会话|分享)/i,
  add_to_notebook: /^(?:add to notebook|添加到\s*notebook|添加到笔记本)/i,
  delete: /^(?:delete|删除)\b/i,
};

const STEALTH_STYLE_ID = 'gcb-stealth-sidebar-overlay-style';

function deriveKey(platform: WebModelPlatform, pathname: string, search: string): string {
  if (platform === 'aistudio') return deriveAIStudioConversationKey(pathname, search);
  if (platform === 'chatgpt') return deriveChatGptConversationKey(pathname, search);
  return deriveConversationKey(pathname, search);
}

function getOrigin(platform: WebModelPlatform): string {
  if (platform === 'aistudio') return 'https://aistudio.google.com';
  if (platform === 'chatgpt') return 'https://chatgpt.com';
  return 'https://gemini.google.com';
}

function extractCleanTitle(el: Element): string {
  const dedicated = el.querySelector(
    '.conversation-title, [data-test-id="conversation-title"], .title-text, .gds-label-l',
  );
  const target = dedicated ?? el;

  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const t = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (t && !SIDEBAR_ICON_LIGATURE_NOISE.has(t.toLowerCase())) {
        parts.push(t);
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const elem = node as HTMLElement;
    const tag = elem.tagName.toLowerCase();
    if (
      tag === 'mat-icon' ||
      tag === 'svg' ||
      tag === 'button' ||
      elem.getAttribute('aria-hidden') === 'true' ||
      elem.classList.contains('cdk-visually-hidden') ||
      elem.classList.contains('sr-only') ||
      elem.classList.contains('conversation-actions-container') ||
      elem.classList.contains('conversation-actions-menu-button') ||
      elem.matches('[data-test-id="actions-menu-button"]')
    ) {
      return;
    }
    for (const child of Array.from(elem.childNodes)) {
      walk(child);
    }
  };
  walk(target);
  const joined = parts.join(' ').replace(/\s+/g, ' ').trim();
  if (joined) return joined.slice(0, 120);

  const aria = (el.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim();
  const titleAttr = (el.getAttribute('title') ?? '').replace(/\s+/g, ' ').trim();
  const fallback = titleAttr || aria;
  return fallback ? fallback.slice(0, 120) : '';
}

function resolveItemKeyAndRoute(
  item: HTMLElement,
  platform: WebModelPlatform,
  baseHref: string,
  selected: boolean,
  currentKey: string,
  currentRoute: string,
): { conversationKey: string; route?: string } | null {
  const origin = getOrigin(platform);
  const anchor = item.matches('a[href]')
    ? (item as HTMLAnchorElement)
    : item.querySelector<HTMLAnchorElement>('a[href]') ?? item.closest<HTMLAnchorElement>('a[href]');

  if (anchor && !isInsideGcbUi(anchor)) {
    const rawHref = (anchor.getAttribute('href') ?? '').trim();
    if (rawHref && !rawHref.startsWith('#') && !rawHref.startsWith('javascript:')) {
      try {
        const u = new URL(rawHref, baseHref || origin);
        if (u.origin === origin) {
          const key = deriveKey(platform, u.pathname, u.search);
          if (key && key !== 'conv:new') {
            return { conversationKey: key, route: `${u.pathname}${u.search}` };
          }
        }
      } catch {
        // Ignore malformed href
      }
    }
  }

  // Gemini Angular rows sometimes embed `c_<hex>` inside `jslog` or `data-conversation-id`
  if (platform === 'gemini') {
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
  }

  if (selected && currentKey && currentKey !== 'conv:new') {
    return { conversationKey: currentKey, route: currentRoute || undefined };
  }

  return null;
}

function findRowContainer(item: HTMLElement): HTMLElement {
  return (
    item.closest<HTMLElement>(
      '.conversation-items-container, conversation-list-item, ms-prompt-history-item, li',
    ) ?? item
  );
}

function detectPinned(item: HTMLElement, container: HTMLElement): boolean {
  const scope = container;
  if (
    item.classList.contains('pinned') ||
    scope.classList.contains('pinned') ||
    item.getAttribute('data-pinned') === 'true' ||
    Boolean(
      scope.querySelector(
        '[data-test-id="pin-icon"], [data-test-id*="pinned"], .pin-icon, .pinned-icon, mat-icon[fonticon="keep"], mat-icon[fonticon="push_pin"], mat-icon[data-mat-icon-name="keep"], mat-icon[data-mat-icon-name="push_pin"]',
      ),
    )
  ) {
    return true;
  }
  for (const icon of Array.from(scope.querySelectorAll<HTMLElement>('mat-icon'))) {
    const txt = (icon.textContent ?? '').trim().toLowerCase();
    if (txt === 'keep' || txt === 'push_pin') return true;
  }
  return false;
}

function detectUnread(item: HTMLElement, container: HTMLElement): boolean {
  if (
    item.classList.contains('unread') ||
    container.classList.contains('unread') ||
    item.getAttribute('data-unread') === 'true' ||
    Boolean(
      container.querySelector(
        '[data-test-id*="unread"], .unread-indicator, .unread-dot, .unread-badge',
      ),
    )
  ) {
    return true;
  }
  const aria = `${item.getAttribute('aria-label') ?? ''} ${container.getAttribute('aria-label') ?? ''}`;
  return /\bunread\b|未读/i.test(aria);
}

function detectSelected(item: HTMLElement, container: HTMLElement): boolean {
  return (
    item.classList.contains('selected') ||
    container.classList.contains('selected') ||
    item.getAttribute('aria-current') === 'page' ||
    item.getAttribute('aria-selected') === 'true'
  );
}

function cleanDocumentTitle(rawTitle: string | null | undefined, platform: WebModelPlatform): string | null {
  const t = (rawTitle ?? '').replace(/\s+/g, ' ').trim();
  if (!t) return null;
  const stripped =
    platform === 'aistudio'
      ? t.replace(/\s*[-–—|·]\s*(?:Google\s+)?AI\s+Studio$/i, '').trim()
      : platform === 'chatgpt'
        ? t.replace(/\s*[-–—|·]\s*(?:OpenAI\s+)?ChatGPT$/i, '').trim()
        : t.replace(/\s*[-–—|·]\s*(?:Google\s+)?Gemini$/i, '').trim();
  if (!stripped || GENERIC_DOC_TITLE_RE.test(stripped)) return null;
  return stripped.slice(0, 120);
}

interface MatchedSidebarRow {
  info: NativeSidebarConversation;
  itemEl: HTMLElement;
  containerEl: HTMLElement;
}

function collectSidebarRows(
  doc: Document,
  platform: WebModelPlatform,
  currentHref: string,
  maxCount = 40,
): MatchedSidebarRow[] {
  const origin = getOrigin(platform);
  let currentKey = 'conv:new';
  let currentRoute = '';
  try {
    const u = new URL(currentHref, origin);
    currentKey = deriveKey(platform, u.pathname, u.search);
    currentRoute = `${u.pathname}${u.search}`;
  } catch {
    // ignore
  }

  const navRoot =
    platform === 'gemini'
      ? doc.querySelector<HTMLElement>('bard-sidenav, conversations-list, nav') ?? doc.body
      : platform === 'chatgpt'
        ? doc.querySelector<HTMLElement>(
            '#stage-slideover-sidebar, nav[aria-label*="Chat history" i], nav, aside',
          ) ?? doc.body
        : doc.querySelector<HTMLElement>('ms-sidenav, nav, aside') ?? doc.body;
  if (!navRoot) return [];

  const selector =
    platform === 'gemini'
      ? [
          '[data-test-id="conversation"]',
          'conversation-list-item',
          'conversations-list a[href*="/app/"]',
          'a.conversation[href]',
          'bard-sidenav a[href*="/app/"]',
        ].join(', ')
      : platform === 'chatgpt'
        ? [
            'a[data-sidebar-item="true"][href*="/c/"]',
            '[data-testid^="history-item-"]',
            'nav a[href*="/c/"]',
            'aside a[href*="/c/"]',
          ].join(', ')
        : [
            'ms-prompt-history-item',
            'a[href*="/prompts/"]',
            'a[href*="/apps/"]',
          ].join(', ');

  const candidates = Array.from(navRoot.querySelectorAll<HTMLElement>(selector));
  const seenKeys = new Set<string>();
  const rows: MatchedSidebarRow[] = [];

  for (const cand of candidates) {
    if (rows.length >= maxCount) break;
    if (isInsideGcbUi(cand)) continue;
    // Skip nested anchor if its enclosing [data-test-id="conversation"] was already matched
    const container = findRowContainer(cand);
    const selected = detectSelected(cand, container);
    const resolved = resolveItemKeyAndRoute(
      cand,
      platform,
      currentHref,
      selected,
      currentKey,
      currentRoute,
    );
    if (!resolved || seenKeys.has(resolved.conversationKey)) continue;

    const title = extractCleanTitle(cand);
    if (!title || GENERIC_DOC_TITLE_RE.test(title)) continue;

    seenKeys.add(resolved.conversationKey);
    const isCurrentUrl =
      currentKey !== 'conv:new' && resolved.conversationKey === currentKey;

    rows.push({
      info: {
        platform,
        conversationKey: resolved.conversationKey,
        route: resolved.route,
        title,
        pinned: detectPinned(cand, container) || undefined,
        unread: detectUnread(cand, container) || undefined,
        selected: selected || isCurrentUrl || undefined,
      },
      itemEl: cand,
      containerEl: container,
    });
  }

  return rows;
}

/**
 * Reads compact conversation metadata (real title, pin state, unread dot, route)
 * from Gemini Web / Google AI Studio's native sidebar without mutating the page.
 */
export function readSidebarConversations(
  doc: Document,
  platform: WebModelPlatform,
  currentHref: string,
  maxCount = 40,
): NativeSidebarConversation[] {
  return collectSidebarRows(doc, platform, currentHref, maxCount).map((r) => r.info);
}

/**
 * Resolves the human-readable title of the currently open conversation from:
 * 1. Selected / URL-matched sidebar row
 * 2. Page header conversation title element
 * 3. Cleaned `document.title`
 */
export function readActiveConversationTitle(
  doc: Document,
  platform: WebModelPlatform,
  currentHref: string,
): string | null {
  const rows = collectSidebarRows(doc, platform, currentHref, 60);
  const selectedRow = rows.find((r) => r.info.selected);
  if (selectedRow?.info.title) {
    return selectedRow.info.title;
  }

  const headerSel =
    platform === 'gemini'
      ? 'header [data-test-id="conversation-title"], .conversation-title-container .conversation-title, top-bar-actions .conversation-title'
      : platform === 'chatgpt'
        ? 'header [data-testid="conversation-title"], header h1'
        : 'ms-prompt-header .title, [data-test-id="prompt-title"]';
  const headerEl = doc.querySelector<HTMLElement>(headerSel);
  if (headerEl && !isInsideGcbUi(headerEl)) {
    const hTitle = extractCleanTitle(headerEl);
    if (hTitle && !GENERIC_DOC_TITLE_RE.test(hTitle)) {
      return hTitle;
    }
  }

  return cleanDocumentTitle(doc.title, platform);
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withStealthOverlay<T>(doc: Document, enable: boolean, fn: () => Promise<T>): Promise<T> {
  if (!enable) return fn();
  let style = doc.getElementById(STEALTH_STYLE_ID) as HTMLStyleElement | null;
  if (!style) {
    style = doc.createElement('style');
    style.id = STEALTH_STYLE_ID;
    style.textContent =
      '.cdk-overlay-container .cdk-overlay-pane, .cdk-overlay-container .cdk-overlay-backdrop, [data-radix-popper-content-wrapper] { opacity: 0 !important; transition: none !important; }';
    (doc.head ?? doc.documentElement)?.appendChild(style);
  }
  return fn().finally(() => {
    style?.remove();
  });
}

function findMenuItemForAction(
  doc: Document,
  action: NativeSidebarActionKind,
): HTMLButtonElement | null {
  const re = ACTION_LABEL_PATTERNS[action];
  const panels = Array.from(doc.querySelectorAll<HTMLElement>(MENU_PANEL_SELECTORS));
  const scopes: ParentNode[] = panels.length > 0 ? panels : [doc];
  for (const scope of scopes) {
    const items = Array.from(scope.querySelectorAll<HTMLButtonElement>(MENU_ITEM_SELECTORS));
    for (const btn of items) {
      if (isInsideGcbUi(btn)) continue;
      if (btn.disabled || btn.getAttribute('aria-disabled') === 'true') continue;
      const text = extractCleanTitle(btn);
      if (text && re.test(text)) {
        return btn;
      }
      const rawText = (btn.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (rawText && re.test(rawText)) {
        return btn;
      }
    }
  }
  return null;
}

function findRowActionButton(row: MatchedSidebarRow): HTMLButtonElement | null {
  const scopes = [row.containerEl, row.itemEl, row.containerEl.parentElement].filter(
    (s): s is HTMLElement => Boolean(s),
  );
  for (const scope of scopes) {
    // Only descend into parentElement if it directly holds a single conversation sibling menu
    if (
      scope === row.containerEl.parentElement &&
      scope.querySelectorAll('[data-test-id="conversation"]').length > 1
    ) {
      continue;
    }
    const btn = scope.querySelector<HTMLButtonElement>(ACTION_MENU_BUTTON_SELECTORS);
    if (btn && !isInsideGcbUi(btn) && !btn.disabled) {
      return btn;
    }
  }
  return null;
}

function dismissOverlayMenu(doc: Document): void {
  doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  const backdrop = doc.querySelector<HTMLElement>('.cdk-overlay-backdrop');
  if (backdrop && !isInsideGcbUi(backdrop)) {
    backdrop.click();
  }
}

/**
 * Triggers a native sidebar conversation `⋮` menu action on Gemini Web / AI Studio
 * (Pin, Rename, Mark as unread, Share, Add to notebook, Delete).
 * Returns `{ syncedNative: false }` safely when the row or menu item is not currently rendered.
 */
export async function performNativeSidebarAction(
  doc: Document,
  platform: WebModelPlatform,
  currentHref: string,
  params: {
    conversationKey: string;
    action: NativeSidebarActionKind;
    titleHint?: string;
    newTitle?: string;
  },
): Promise<NativeSidebarActionResult> {
  const rows = collectSidebarRows(doc, platform, currentHref, 80);
  let targetRow = rows.find((r) => r.info.conversationKey === params.conversationKey);
  if (!targetRow && params.titleHint) {
    const normHint = params.titleHint.replace(/\s+/g, ' ').trim().toLowerCase();
    const matches = rows.filter(
      (r) => r.info.title.replace(/\s+/g, ' ').trim().toLowerCase() === normHint,
    );
    if (matches.length === 1) {
      targetRow = matches[0];
    }
  }

  if (!targetRow) {
    return { syncedNative: false, reason: '未在左侧原生侧边栏找到该会话条目' };
  }

  // Reveal hover-only `⋮` menu button
  for (const evName of ['pointerenter', 'mouseenter', 'mouseover'] as const) {
    targetRow.containerEl.dispatchEvent(new MouseEvent(evName, { bubbles: true }));
    targetRow.itemEl.dispatchEvent(new MouseEvent(evName, { bubbles: true }));
  }
  await waitMs(40);

  const menuBtn = findRowActionButton(targetRow);
  if (!menuBtn) {
    return { syncedNative: false, reason: '未找到该会话的原生操作菜单按钮' };
  }

  const interactiveDialog = params.action === 'share' || params.action === 'add_to_notebook';

  return withStealthOverlay(doc, !interactiveDialog, async () => {
    menuBtn.click();

    let actionBtn: HTMLButtonElement | null = null;
    const deadline = Date.now() + 450;
    while (Date.now() < deadline) {
      actionBtn = findMenuItemForAction(doc, params.action);
      if (actionBtn) break;
      await waitMs(35);
    }

    if (!actionBtn) {
      dismissOverlayMenu(doc);
      return { syncedNative: false, reason: '原生菜单中未找到对应操作项' };
    }

    actionBtn.click();

    if (params.action === 'rename' && params.newTitle?.trim()) {
      const nextName = params.newTitle.trim();
      const dlgDeadline = Date.now() + 500;
      let inputEl: HTMLInputElement | null = null;
      while (Date.now() < dlgDeadline) {
        inputEl = doc.querySelector<HTMLInputElement>(
          'mat-dialog-container input[type="text"], mat-dialog-container input:not([type]), [role="dialog"] input[type="text"], [role="dialog"] input:not([type])',
        );
        if (inputEl && !isInsideGcbUi(inputEl)) break;
        inputEl = null;
        await waitMs(35);
      }
      if (!inputEl) {
        return { syncedNative: false, reason: '未检测到原生重命名输入框' };
      }
      const dialogInput = inputEl;
      runWithTemporaryHostFocus(doc, () => {
        dialogInput.focus();
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
        if (setter) setter.call(dialogInput, nextName);
        else dialogInput.value = nextName;
        dialogInput.dispatchEvent(new Event('input', { bubbles: true }));
        dialogInput.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await waitMs(30);

      const dlgRoot = inputEl.closest('mat-dialog-container, [role="dialog"]') ?? doc;
      const confirmBtn = Array.from(dlgRoot.querySelectorAll<HTMLButtonElement>('button')).find(
        (b) =>
          !isInsideGcbUi(b) &&
          !b.disabled &&
          /^(?:rename|save|confirm|ok|重命名|保存|确定)$/i.test(
            (b.textContent ?? '').replace(/\s+/g, ' ').trim(),
          ),
      );
      if (confirmBtn) {
        confirmBtn.click();
      } else {
        inputEl.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      }
      await waitMs(40);
      return { syncedNative: true };
    }

    if (params.action === 'delete') {
      const dlgDeadline = Date.now() + 500;
      let confirmBtn: HTMLButtonElement | null = null;
      while (Date.now() < dlgDeadline) {
        const dlg = doc.querySelector('mat-dialog-container, [role="dialog"], [role="alertdialog"]');
        if (dlg && !isInsideGcbUi(dlg)) {
          confirmBtn =
            Array.from(dlg.querySelectorAll<HTMLButtonElement>('button')).find(
              (b) =>
                !isInsideGcbUi(b) &&
                !b.disabled &&
                /^(?:delete|confirm|remove|删除|确认删除|确定)$/i.test(
                  (b.textContent ?? '').replace(/\s+/g, ' ').trim(),
                ),
            ) ?? null;
          if (confirmBtn) break;
        }
        await waitMs(35);
      }
      if (confirmBtn) {
        confirmBtn.click();
        await waitMs(40);
      }
      return { syncedNative: true };
    }

    await waitMs(30);
    return { syncedNative: true };
  });
}
