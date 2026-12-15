import { runWithTemporaryHostFocus } from '../../inpage/focus-guard';
import { WebModelPlatform } from '../../storage/preferences';
import { NativeSidebarConversation } from '../../workbench/sidebar-model';
import { deriveAIStudioConversationKey } from '../aistudio/reader';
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
  /^(?:gemini|google gemini|google ai studio|ai studio|new chat|untitled prompt|新对话|新聊天)$/i;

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
].join(', ');

const MENU_ITEM_SELECTORS = [
  'button.mat-mdc-menu-item',
  '.mat-mdc-menu-content button',
  '[role="menuitem"]',
  '[role="menuitemradio"]',
  '[role="menuitemcheckbox"]',
].join(', ');

const ACTION_LABEL_PATTERNS: Record<NativeSidebarActionKind, RegExp> = {
  pin: /^(?:(?:pin|unpin)\b|置顶|取消置顶|固定|取消固定)/i,
  rename: /^(?:rename\b|重命名|改名)/i,
  mark_unread: /^(?:mark as unread|mark unread|mark as read|mark read|标为未读|标记为未读|标为已读|标记为已读)/i,
  share: /^(?:share conversation|share chat|share|分享对话|分享会话|分享)/i,
  add_to_notebook: /^(?:add to notebook|添加到\s*notebook|添加到笔记本)/i,
  delete: /^(?:delete\b|删除)/i,
};

const STEALTH_STYLE_ID = 'gcb-stealth-sidebar-overlay-style';

function deriveKey(platform: WebModelPlatform, pathname: string, search: string): string {
  return platform === 'aistudio'
    ? deriveAIStudioConversationKey(pathname, search)
    : deriveConversationKey(pathname, search);
}

function getOrigin(platform: WebModelPlatform): string {
  return platform === 'aistudio' ? 'https://aistudio.google.com' : 'https://gemini.google.com';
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

const CONVERSATION_ITEM_UNIT_SELECTOR =
  '[data-test-id="conversation"], conversation-list-item, ms-prompt-history-item';

const DIALOG_ROOT_SELECTOR =
  'mat-dialog-container, [role="dialog"], [role="alertdialog"], dialog[open]';

const DIALOG_INPUT_SELECTOR =
  'input[type="text"], input:not([type]), input[type="search"], textarea';

const RENAME_CONFIRM_LABEL_RE =
  /^(?:rename|save|save changes|confirm|ok|done|apply|update|重命名|保存|保存更改|确定|确认|完成)$/i;

const DELETE_CONFIRM_LABEL_RE =
  /^(?:delete|confirm|confirm delete|remove|ok|删除|确认删除|确定|确认)$/i;

const CANCEL_DIALOG_LABEL_RE = /^(?:cancel|close|dismiss|no|取消|关闭)$/i;

const activeStealthCountByDoc = new WeakMap<Document, number>();

function findRowContainer(item: HTMLElement): HTMLElement {
  const body = item.ownerDocument?.body ?? null;
  let cur: HTMLElement | null = item;
  while (cur && cur !== body) {
    if (
      cur.matches(
        '.conversation-items-container, conversation-list-item, ms-prompt-history-item, li',
      )
    ) {
      // Guard against multi-row list wrappers (e.g. a `.conversation-items-container` that holds all rows)
      if (cur.querySelectorAll(CONVERSATION_ITEM_UNIT_SELECTOR).length <= 1) {
        return cur;
      }
      break;
    }
    cur = cur.parentElement;
  }
  return item;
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

async function withStealthOverlay<T>(
  doc: Document,
  enable: boolean,
  fn: () => Promise<T>,
): Promise<T> {
  if (!enable) return fn();
  const nextCount = (activeStealthCountByDoc.get(doc) ?? 0) + 1;
  activeStealthCountByDoc.set(doc, nextCount);
  let style = doc.getElementById(STEALTH_STYLE_ID) as HTMLStyleElement | null;
  if (!style) {
    style = doc.createElement('style');
    style.id = STEALTH_STYLE_ID;
    // Use near-zero duration instead of `transition: none` so Angular Material / CDK
    // `animationend` and `transitionend` listeners still fire and finish dialog/menu enter & exit states.
    style.textContent = `
      .cdk-overlay-container,
      .cdk-overlay-backdrop,
      .cdk-overlay-pane {
        opacity: 0 !important;
      }
      .cdk-overlay-backdrop {
        pointer-events: none !important;
      }
      .cdk-overlay-container,
      .cdk-overlay-container * {
        transition-duration: 0.01ms !important;
        transition-delay: 0ms !important;
        animation-duration: 0.01ms !important;
        animation-delay: 0ms !important;
      }
    `;
    (doc.head ?? doc.documentElement)?.appendChild(style);
  }
  try {
    return await runWithTemporaryHostFocus(doc, fn);
  } finally {
    const remaining = Math.max(0, (activeStealthCountByDoc.get(doc) ?? 1) - 1);
    if (remaining === 0) {
      activeStealthCountByDoc.delete(doc);
      await waitMs(25);
      if ((activeStealthCountByDoc.get(doc) ?? 0) === 0) {
        doc.getElementById(STEALTH_STYLE_ID)?.remove();
      }
    } else {
      activeStealthCountByDoc.set(doc, remaining);
    }
  }
}

function isElementDisabled(el: HTMLElement): boolean {
  const btn = el as HTMLButtonElement;
  if (btn.disabled || el.hasAttribute('disabled')) return true;
  if (el.getAttribute('aria-disabled') === 'true') return true;
  if (
    el.classList.contains('mat-mdc-button-disabled') ||
    el.classList.contains('mdc-button--disabled') ||
    el.classList.contains('mat-button-disabled')
  ) {
    return true;
  }
  const root = el.getRootNode?.();
  if (
    root &&
    typeof ShadowRoot !== 'undefined' &&
    root instanceof ShadowRoot &&
    root.host instanceof HTMLElement
  ) {
    const host = root.host as HTMLButtonElement;
    if (
      host.disabled ||
      host.hasAttribute('disabled') ||
      host.getAttribute('aria-disabled') === 'true'
    ) {
      return true;
    }
  }
  return false;
}

function activateElement(doc: Document, el: HTMLElement): void {
  let clientX = 0;
  let clientY = 0;
  try {
    const rect = el.getBoundingClientRect?.();
    if (rect && (rect.width > 0 || rect.height > 0)) {
      clientX = rect.left + rect.width / 2;
      clientY = rect.top + rect.height / 2;
    }
  } catch {
    // Ignore layout lookup errors
  }
  const downInit: MouseEventInit = {
    clientX,
    clientY,
    button: 0,
    buttons: 1,
    bubbles: true,
    cancelable: true,
    composed: true,
  };
  const upInit: MouseEventInit = {
    ...downInit,
    buttons: 0,
  };
  if (typeof PointerEvent === 'function') {
    el.dispatchEvent(
      new PointerEvent('pointerdown', { ...downInit, pointerType: 'mouse', isPrimary: true }),
    );
  }
  el.dispatchEvent(new MouseEvent('mousedown', downInit));
  try {
    el.focus({ preventScroll: true });
  } catch {
    // Ignore non-focusable elements
  }
  if (typeof PointerEvent === 'function') {
    el.dispatchEvent(
      new PointerEvent('pointerup', { ...upInit, pointerType: 'mouse', isPrimary: true }),
    );
  }
  el.dispatchEvent(new MouseEvent('mouseup', upInit));
  el.click();
  void doc;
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
      if (isElementDisabled(btn)) continue;
      const text = extractCleanTitle(btn);
      if (text && re.test(text)) {
        return btn;
      }
      const rawText = (btn.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (rawText && re.test(rawText)) {
        return btn;
      }
      const aria = (btn.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim();
      if (aria && re.test(aria)) {
        return btn;
      }
    }
  }
  return null;
}

function findRowActionButton(row: MatchedSidebarRow): HTMLButtonElement | null {
  const scopes: HTMLElement[] = [row.containerEl, row.itemEl];
  const nextSib = row.itemEl.nextElementSibling as HTMLElement | null;
  if (nextSib && !nextSib.matches(CONVERSATION_ITEM_UNIT_SELECTOR)) {
    scopes.push(nextSib);
  }
  const prevSib = row.itemEl.previousElementSibling as HTMLElement | null;
  if (prevSib && !prevSib.matches(CONVERSATION_ITEM_UNIT_SELECTOR)) {
    scopes.push(prevSib);
  }
  if (row.containerEl.parentElement) {
    scopes.push(row.containerEl.parentElement);
  }
  const seen = new Set<HTMLElement>();
  for (const scope of scopes) {
    if (seen.has(scope)) continue;
    seen.add(scope);
    // Never search inside an ancestor container that wraps multiple conversation rows
    if (
      scope !== row.itemEl &&
      scope.querySelectorAll(CONVERSATION_ITEM_UNIT_SELECTOR).length > 1
    ) {
      continue;
    }
    const btn = scope.querySelector<HTMLButtonElement>(ACTION_MENU_BUTTON_SELECTORS);
    if (btn && !isInsideGcbUi(btn) && !isElementDisabled(btn)) {
      return btn;
    }
  }
  return null;
}

function dismissOverlayMenu(doc: Document): void {
  const escInit: KeyboardEventInit = {
    key: 'Escape',
    code: 'Escape',
    keyCode: 27,
    which: 27,
    bubbles: true,
    cancelable: true,
  };
  doc.dispatchEvent(new KeyboardEvent('keydown', escInit));
  doc.body?.dispatchEvent(new KeyboardEvent('keydown', escInit));
  const backdrops = Array.from(doc.querySelectorAll<HTMLElement>('.cdk-overlay-backdrop')).reverse();
  for (const backdrop of backdrops) {
    if (!isInsideGcbUi(backdrop)) {
      backdrop.click();
    }
  }
}

interface DialogButtonCandidate {
  el: HTMLElement;
  host: HTMLElement;
  testIds: string[];
  labels: string[];
  isSubmit: boolean;
  isDisabled: boolean;
}

function collectElementLabels(el: HTMLElement): string[] {
  const out: string[] = [];
  const push = (raw: string | null | undefined) => {
    const t = (raw ?? '').replace(/\s+/g, ' ').trim();
    if (t && !out.includes(t)) out.push(t);
  };
  push(extractCleanTitle(el));
  push(el.textContent);
  push(el.getAttribute('aria-label'));
  return out;
}

function collectElementTestIds(el: HTMLElement): string[] {
  const out: string[] = [];
  for (const attr of ['data-test-id', 'data-testid']) {
    const val = (el.getAttribute(attr) ?? '').trim().toLowerCase();
    if (val && !out.includes(val)) out.push(val);
  }
  return out;
}

function collectDialogButtons(root: ParentNode): DialogButtonCandidate[] {
  const results: DialogButtonCandidate[] = [];
  const seenEls = new Set<HTMLElement>();

  const addCandidate = (el: HTMLElement, host: HTMLElement) => {
    if (seenEls.has(el) || isInsideGcbUi(el) || isInsideGcbUi(host)) return;
    if (el.hasAttribute('hidden') || host.hasAttribute('hidden')) return;
    seenEls.add(el);
    const labels = [...collectElementLabels(el)];
    if (host !== el) {
      for (const lbl of collectElementLabels(host)) {
        if (!labels.includes(lbl)) labels.push(lbl);
      }
    }
    const testIds = [...collectElementTestIds(el)];
    if (host !== el) {
      for (const tid of collectElementTestIds(host)) {
        if (!testIds.includes(tid)) testIds.push(tid);
      }
    }
    const isSubmit =
      (el.getAttribute('type') ?? '').toLowerCase() === 'submit' ||
      (host.getAttribute('type') ?? '').toLowerCase() === 'submit';
    results.push({
      el,
      host,
      testIds,
      labels,
      isSubmit,
      isDisabled: isElementDisabled(el) || isElementDisabled(host),
    });
  };

  const visitTree = (scope: ParentNode, depth: number) => {
    if (depth > 4) return;
    const nodes = Array.from(scope.querySelectorAll<HTMLElement>('*'));
    for (const node of nodes) {
      if (isInsideGcbUi(node)) continue;
      if (node.shadowRoot) {
        const innerBtn = node.shadowRoot.querySelector<HTMLElement>('button, [role="button"]');
        if (innerBtn) {
          addCandidate(innerBtn, node);
        }
        visitTree(node.shadowRoot, depth + 1);
      }
      if (node.matches('button, [role="button"]')) {
        addCandidate(node, node);
      }
    }
  };

  visitTree(root, 0);
  return results;
}

function isCancelButtonCandidate(cand: DialogButtonCandidate): boolean {
  if (
    cand.testIds.some(
      (id) =>
        id === 'cancel-button' ||
        id === 'close-button' ||
        id.includes('cancel') ||
        id.includes('close') ||
        id.includes('dismiss'),
    )
  ) {
    return true;
  }
  return cand.labels.some((lbl) => CANCEL_DIALOG_LABEL_RE.test(lbl));
}

function findDialogConfirmButton(
  dlgRoot: ParentNode,
  kind: 'rename' | 'delete',
  opts: { includeDisabled?: boolean } = {},
): DialogButtonCandidate | null {
  const all = collectDialogButtons(dlgRoot);
  const candidates = all.filter(
    (c) => !isCancelButtonCandidate(c) && (opts.includeDisabled || !c.isDisabled),
  );
  if (candidates.length === 0) return null;

  const confirmTestIdRe =
    kind === 'rename'
      ? /^(?:save|confirm|rename|ok|submit|edit-title-confirm)[-_]?button$|(?:save|confirm|rename)[-_]?button$/i
      : /^(?:delete|confirm|confirm-delete|delete-confirm|remove)[-_]?button$/i;
  const byTestId = candidates.find((c) => c.testIds.some((id) => confirmTestIdRe.test(id)));
  if (byTestId) return byTestId;

  const labelRe = kind === 'rename' ? RENAME_CONFIRM_LABEL_RE : DELETE_CONFIRM_LABEL_RE;
  const byLabel = candidates.find((c) => c.labels.some((lbl) => labelRe.test(lbl)));
  if (byLabel) return byLabel;

  if (kind === 'rename') {
    const bySubmit = candidates.find((c) => c.isSubmit);
    if (bySubmit) return bySubmit;

    // Locale-agnostic structural fallback: if the dialog clearly has a Cancel button and
    // exactly one other action button inside the dialog actions area, treat it as Confirm.
    const hasCancel = all.some((c) => isCancelButtonCandidate(c));
    if (hasCancel) {
      const actionArea =
        dlgRoot instanceof Element
          ? dlgRoot.querySelector(
              'mat-dialog-actions, .mat-mdc-dialog-actions, .mdc-dialog__actions, footer',
            )
          : null;
      const scoped = actionArea
        ? collectDialogButtons(actionArea).filter(
            (c) => !isCancelButtonCandidate(c) && (opts.includeDisabled || !c.isDisabled),
          )
        : candidates;
      if (scoped.length === 1) {
        return scoped[0] ?? null;
      }
    }
  }

  return null;
}

function findDialogCancelButton(dlgRoot: ParentNode): DialogButtonCandidate | null {
  const all = collectDialogButtons(dlgRoot);
  const enabled = all.filter((c) => !c.isDisabled);
  return (
    enabled.find((c) => isCancelButtonCandidate(c)) ??
    enabled.find(
      (c) =>
        (c.el.hasAttribute('mat-dialog-close') &&
          !(c.el.getAttribute('mat-dialog-close') ?? '').trim()) ||
        (c.host.hasAttribute('mat-dialog-close') &&
          !(c.host.getAttribute('mat-dialog-close') ?? '').trim()),
    ) ??
    null
  );
}

function isEditableDialogInput(el: HTMLElement): el is HTMLInputElement | HTMLTextAreaElement {
  if (isInsideGcbUi(el)) return false;
  if (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA') return false;
  const field = el as HTMLInputElement | HTMLTextAreaElement;
  if (field.disabled || field.readOnly) return false;
  if (field.tagName === 'INPUT') {
    const type = ((field as HTMLInputElement).getAttribute('type') ?? 'text').toLowerCase();
    if (type !== 'text' && type !== 'search' && type !== '') return false;
  }
  return true;
}

function findDialogInputInScope(scope: ParentNode, depth = 0): HTMLInputElement | HTMLTextAreaElement | null {
  if (depth > 4) return null;
  const direct = Array.from(scope.querySelectorAll<HTMLElement>(DIALOG_INPUT_SELECTOR));
  for (const el of direct) {
    if (isEditableDialogInput(el)) return el;
  }
  const all = Array.from(scope.querySelectorAll<HTMLElement>('*'));
  for (const node of all) {
    if (isInsideGcbUi(node) || !node.shadowRoot) continue;
    const found = findDialogInputInScope(node.shadowRoot, depth + 1);
    if (found) return found;
  }
  return null;
}

function findActiveDialogContainers(doc: Document): HTMLElement[] {
  const containers = Array.from(
    doc.querySelectorAll<HTMLElement>(`${DIALOG_ROOT_SELECTOR}, .cdk-overlay-pane`),
  ).filter((el) => {
    if (isInsideGcbUi(el)) return false;
    if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') return false;
    if (el.classList.contains('cdk-overlay-pane') && el.childElementCount === 0) return false;
    return true;
  });
  // Prefer the newest/topmost overlay container first
  return containers.reverse();
}

function findDialogInput(doc: Document): HTMLInputElement | HTMLTextAreaElement | null {
  for (const container of findActiveDialogContainers(doc)) {
    const input = findDialogInputInScope(container);
    if (input) return input;
  }
  return null;
}

function resolveDialogRoot(doc: Document, anchorEl: HTMLElement): HTMLElement | Document {
  let cur: HTMLElement | null = anchorEl;
  while (cur) {
    const matDlg = cur.closest<HTMLElement>('mat-dialog-container');
    if (matDlg) return matDlg;
    const genericDlg = cur.closest<HTMLElement>(`${DIALOG_ROOT_SELECTOR}, .cdk-overlay-pane`);
    if (genericDlg) return genericDlg;
    const root = cur.getRootNode?.();
    if (
      root &&
      typeof ShadowRoot !== 'undefined' &&
      root instanceof ShadowRoot &&
      root.host instanceof HTMLElement
    ) {
      cur = root.host;
    } else {
      break;
    }
  }
  return doc;
}

function isDialogStillOpen(
  doc: Document,
  dlgRoot: HTMLElement | Document,
  anchorEl?: HTMLElement | null,
): boolean {
  if (dlgRoot === doc || !(dlgRoot instanceof HTMLElement)) {
    return Boolean(anchorEl?.isConnected);
  }
  if (!dlgRoot.isConnected) return false;
  if (anchorEl && !anchorEl.isConnected) return false;
  if (dlgRoot.hasAttribute('hidden') || dlgRoot.getAttribute('aria-hidden') === 'true') {
    return false;
  }
  const view = doc.defaultView;
  if (view && typeof view.getComputedStyle === 'function') {
    try {
      const style = view.getComputedStyle(dlgRoot);
      if (
        style.display === 'none' ||
        style.visibility === 'hidden' ||
        style.visibility === 'collapse'
      ) {
        return false;
      }
    } catch {
      // Ignore detached node lookup errors
    }
  }
  return true;
}

function applyDialogInputValue(
  doc: Document,
  inputEl: HTMLInputElement | HTMLTextAreaElement,
  value: string,
  opts: { tryExecCommand?: boolean } = {},
): void {
  try {
    inputEl.focus({ preventScroll: true });
  } catch {
    inputEl.focus();
  }
  try {
    inputEl.select?.();
  } catch {
    // Ignore selection errors
  }

  let appliedByExecCommand = false;
  if (opts.tryExecCommand && typeof doc.execCommand === 'function') {
    try {
      const ok = doc.execCommand('insertText', false, value);
      if (ok && inputEl.value === value) {
        appliedByExecCommand = true;
      }
    } catch {
      // Fallback to native value setter below
    }
  }

  if (!appliedByExecCommand) {
    const proto =
      inputEl.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(inputEl, value);
    else inputEl.value = value;

    if (typeof InputEvent === 'function') {
      inputEl.dispatchEvent(
        new InputEvent('beforeinput', {
          bubbles: true,
          cancelable: true,
          composed: true,
          data: value,
          inputType: 'insertReplacementText',
        }),
      );
      inputEl.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          composed: true,
          data: value,
          inputType: 'insertReplacementText',
        }),
      );
    } else {
      inputEl.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
    }
  }

  inputEl.dispatchEvent(new Event('change', { bubbles: true, composed: true }));
}

function submitInputByEnter(
  inputEl: HTMLInputElement | HTMLTextAreaElement,
  submitter?: HTMLElement | null,
): void {
  try {
    inputEl.focus({ preventScroll: true });
  } catch {
    inputEl.focus();
  }
  const enterInit: KeyboardEventInit = {
    key: 'Enter',
    code: 'Enter',
    keyCode: 13,
    which: 13,
    bubbles: true,
    cancelable: true,
    composed: true,
  };
  inputEl.dispatchEvent(new KeyboardEvent('keydown', enterInit));
  inputEl.dispatchEvent(new KeyboardEvent('keypress', enterInit));
  inputEl.dispatchEvent(new KeyboardEvent('keyup', enterInit));
  const form = inputEl.form;
  if (form) {
    try {
      if (typeof form.requestSubmit === 'function') {
        form.requestSubmit(submitter instanceof HTMLButtonElement ? submitter : undefined);
      } else {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      }
    } catch {
      // Ignore requestSubmit validation errors (e.g. non-submit button passed)
      try {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      } catch {
        // Ignore
      }
    }
  }
}

async function dismissDialog(
  doc: Document,
  dlgRoot: HTMLElement | Document,
  inputEl?: HTMLElement | null,
): Promise<boolean> {
  if (!isDialogStillOpen(doc, dlgRoot, inputEl)) return true;

  const cancelBtn = findDialogCancelButton(dlgRoot);
  if (cancelBtn) {
    activateElement(doc, cancelBtn.el);
    const cancelDeadline = Date.now() + 300;
    while (Date.now() < cancelDeadline) {
      if (!isDialogStillOpen(doc, dlgRoot, inputEl)) return true;
      await waitMs(30);
    }
  }

  const escInit: KeyboardEventInit = {
    key: 'Escape',
    code: 'Escape',
    keyCode: 27,
    which: 27,
    bubbles: true,
    cancelable: true,
    composed: true,
  };
  inputEl?.dispatchEvent(new KeyboardEvent('keydown', escInit));
  if (dlgRoot instanceof HTMLElement) {
    dlgRoot.dispatchEvent(new KeyboardEvent('keydown', escInit));
  }
  dismissOverlayMenu(doc);

  const escDeadline = Date.now() + 300;
  while (Date.now() < escDeadline) {
    if (!isDialogStillOpen(doc, dlgRoot, inputEl)) return true;
    await waitMs(30);
  }
  return !isDialogStillOpen(doc, dlgRoot, inputEl);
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
  if (params.action === 'rename' && !params.newTitle?.trim()) {
    return { syncedNative: false, reason: '新的会话标题不能为空' };
  }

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
    activateElement(doc, menuBtn);

    let actionBtn: HTMLButtonElement | null = null;
    const deadline = Date.now() + 650;
    while (Date.now() < deadline) {
      actionBtn = findMenuItemForAction(doc, params.action);
      if (actionBtn) break;
      await waitMs(35);
    }

    if (!actionBtn) {
      dismissOverlayMenu(doc);
      return { syncedNative: false, reason: '原生菜单中未找到对应操作项' };
    }

    activateElement(doc, actionBtn);

    if (params.action === 'rename') {
      const nextName = params.newTitle!.trim();
      const dlgDeadline = Date.now() + 1200;
      let inputEl: HTMLInputElement | HTMLTextAreaElement | null = null;
      while (Date.now() < dlgDeadline) {
        inputEl = findDialogInput(doc);
        if (inputEl) break;
        await waitMs(35);
      }
      if (!inputEl) {
        dismissOverlayMenu(doc);
        return { syncedNative: false, reason: '未检测到原生重命名输入框' };
      }

      const dialogInput = inputEl;
      const dlgRoot = resolveDialogRoot(doc, dialogInput);
      let initialValue = dialogInput.value.replace(/\s+/g, ' ').trim();

      applyDialogInputValue(doc, dialogInput, nextName);

      // Wait for Angular/Material reactive validation to enable the confirm button
      // (checking both `disabled` and `aria-disabled="true"` / `.mat-mdc-button-disabled`).
      const enableStart = Date.now();
      const enableDeadline = enableStart + 1200;
      let confirmBtn: DialogButtonCandidate | null = null;
      let nudgedInput = false;

      while (Date.now() < enableDeadline) {
        if (!isDialogStillOpen(doc, dlgRoot, dialogInput)) {
          break;
        }
        if (dialogInput.value !== nextName) {
          const observedVal = dialogInput.value.replace(/\s+/g, ' ').trim();
          if (!initialValue && observedVal && observedVal !== nextName) {
            initialValue = observedVal;
          }
          applyDialogInputValue(doc, dialogInput, nextName);
        }

        confirmBtn = findDialogConfirmButton(dlgRoot, 'rename');
        if (confirmBtn) break;

        const anyConfirmBtn = findDialogConfirmButton(dlgRoot, 'rename', { includeDisabled: true });
        const elapsed = Date.now() - enableStart;

        // If Gemini already holds this exact title, its Rename button remains disabled forever.
        if (anyConfirmBtn && initialValue && initialValue === nextName && elapsed >= 140) {
          await dismissDialog(doc, dlgRoot, dialogInput);
          return { syncedNative: true };
        }

        // If there is no confirm button in the dialog DOM at all, fall back to Enter/form submit.
        if (!anyConfirmBtn && elapsed >= 250) {
          break;
        }

        // Nudge form dirty/validation state once if button stays disabled past initial frames.
        if (anyConfirmBtn && !nudgedInput && elapsed >= 220) {
          nudgedInput = true;
          applyDialogInputValue(doc, dialogInput, nextName, { tryExecCommand: true });
          dialogInput.dispatchEvent(
            new KeyboardEvent('keyup', { key: 'Unidentified', bubbles: true, composed: true }),
          );
        }

        await waitMs(35);
      }

      if (isDialogStillOpen(doc, dlgRoot, dialogInput)) {
        if (confirmBtn) {
          activateElement(doc, confirmBtn.el);
        } else {
          submitInputByEnter(dialogInput);
        }

        // Verify the dialog actually closes; retry click and Enter/form submit if Angular ignored an early click.
        const closeStart = Date.now();
        const closeDeadline = closeStart + 1200;
        let retry1Done = false;
        let retry2Done = false;
        let retry3Done = false;

        while (Date.now() < closeDeadline) {
          if (!isDialogStillOpen(doc, dlgRoot, dialogInput)) break;
          await waitMs(40);
          if (!isDialogStillOpen(doc, dlgRoot, dialogInput)) break;

          const elapsed = Date.now() - closeStart;
          if (!retry1Done && elapsed >= 280) {
            retry1Done = true;
            if (dialogInput.value !== nextName) {
              applyDialogInputValue(doc, dialogInput, nextName);
            }
            const retryBtn = findDialogConfirmButton(dlgRoot, 'rename');
            if (retryBtn) {
              activateElement(doc, retryBtn.el);
            }
          } else if (!retry2Done && elapsed >= 560) {
            retry2Done = true;
            const currentConfirm = findDialogConfirmButton(dlgRoot, 'rename');
            submitInputByEnter(dialogInput, currentConfirm?.el);
          } else if (!retry3Done && elapsed >= 840) {
            retry3Done = true;
            const retryBtn = findDialogConfirmButton(dlgRoot, 'rename');
            if (retryBtn) {
              activateElement(doc, retryBtn.el);
            }
          }
        }
      }

      if (isDialogStillOpen(doc, dlgRoot, dialogInput)) {
        // Safety net: never leave an orphaned Rename modal stuck open on the host page.
        await dismissDialog(doc, dlgRoot, dialogInput);
        return { syncedNative: false, reason: '原生重命名对话框未能自动提交，已自动关闭' };
      }

      // Give Gemini's sidebar a short beat to optimistically reflect the new title before background re-reads it.
      const reflectDeadline = Date.now() + 220;
      const normalizedTarget = nextName.replace(/\s+/g, ' ').trim().toLowerCase();
      while (Date.now() < reflectDeadline) {
        const refreshed = collectSidebarRows(doc, platform, currentHref, 80);
        const updated = refreshed.find((r) => r.info.conversationKey === params.conversationKey);
        if (
          updated &&
          updated.info.title.replace(/\s+/g, ' ').trim().toLowerCase() === normalizedTarget
        ) {
          break;
        }
        await waitMs(40);
      }

      return { syncedNative: true };
    }

    if (params.action === 'delete') {
      const dlgDeadline = Date.now() + 1200;
      let dlg: HTMLElement | null = null;
      let confirmBtn: DialogButtonCandidate | null = null;
      while (Date.now() < dlgDeadline) {
        for (const container of findActiveDialogContainers(doc)) {
          const matched = findDialogConfirmButton(container, 'delete');
          if (matched) {
            dlg = container;
            confirmBtn = matched;
            break;
          }
          if (!dlg && container.matches(DIALOG_ROOT_SELECTOR)) {
            dlg = container;
          }
        }
        if (confirmBtn) break;
        await waitMs(35);
      }

      if (!dlg || !confirmBtn) {
        if (dlg) {
          await dismissDialog(doc, dlg);
        } else {
          dismissOverlayMenu(doc);
        }
        return { syncedNative: false, reason: '未检测到原生删除确认按钮，已自动取消' };
      }

      activateElement(doc, confirmBtn.el);
      const closeStart = Date.now();
      const closeDeadline = closeStart + 1200;
      let retried = false;
      while (Date.now() < closeDeadline) {
        if (!isDialogStillOpen(doc, dlg)) break;
        await waitMs(40);
        if (!isDialogStillOpen(doc, dlg)) break;
        if (!retried && Date.now() - closeStart >= 300) {
          retried = true;
          const retryBtn = findDialogConfirmButton(dlg, 'delete');
          if (retryBtn) {
            activateElement(doc, retryBtn.el);
          }
        }
      }

      if (isDialogStillOpen(doc, dlg)) {
        await dismissDialog(doc, dlg);
        return { syncedNative: false, reason: '原生删除确认对话框未能自动提交，已自动关闭' };
      }

      await waitMs(40);
      return { syncedNative: true };
    }

    await waitMs(30);
    return { syncedNative: true };
  });
}
