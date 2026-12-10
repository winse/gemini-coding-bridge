import { isInsideGcbUi } from './dom';

export const ICON_LIGATURE_NOISE = new Set([
  'keyboard_arrow_down',
  'keyboard_arrow_up',
  'expand_more',
  'expand_less',
  'arrow_drop_down',
  'arrow_drop_up',
  'arrow_right',
  'arrow_forward_ios',
  'chevron_right',
  'chevron_forward',
  'chevron_left',
  'keyboard_arrow_right',
  'keyboard_arrow_left',
  'navigate_next',
  'play_arrow',
  'right_arrow',
  'check',
  'check_circle',
  'done',
  'radio_button_checked',
  'radio_button_unchecked',
  'spark',
  'auto_awesome',
  'bolt',
  'psychology',
  'star',
  'stars',
  'tune',
  'info',
  'new_releases',
]);

export const EXCLUDED_MENU_BUTTON_RE =
  /^(?:close|dismiss|cancel|back|done|ok|help|learn more|info|upgrade|关闭菜单|取消|返回|了解更多|帮助|升级)$/i;

export const EXCLUDED_TRIGGER_KEYWORDS = [
  'send',
  'submit',
  '发送',
  '提交',
  'microphone',
  'voice',
  '麦克风',
  '语音',
  'upload',
  'attach',
  '上传',
  '添加文件',
  'tools',
  '工具',
  'new chat',
  '新对话',
  'account',
  'settings',
  '设置',
];

export const THINKING_LEVEL_TRIGGER_RE =
  /^(?:thinking\s*level|reasoning\s*(?:effort|level)|思考等级|思考强度|思考深度|思考级别|思考程度|推理等级|推理强度|推理深度|推理级别)(?:$|[\s:：·•\-–—|/(])/i;

export function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function isIconFontElement(el: HTMLElement): boolean {
  const cls = el.classList;
  if (
    cls.contains('google-symbols') ||
    cls.contains('material-icons') ||
    cls.contains('material-icons-outlined') ||
    cls.contains('material-icons-round')
  ) {
    return true;
  }
  for (const name of Array.from(cls)) {
    if (name.startsWith('material-symbols')) return true;
  }
  return false;
}

export function collectLeafTexts(el: HTMLElement): string[] {
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const t = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (t && !ICON_LIGATURE_NOISE.has(t.toLowerCase())) {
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
      elem.getAttribute('aria-hidden') === 'true' ||
      elem.classList.contains('cdk-visually-hidden') ||
      elem.classList.contains('sr-only') ||
      isIconFontElement(elem)
    ) {
      return;
    }
    for (const child of Array.from(elem.childNodes)) {
      walk(child);
    }
  };
  walk(el);
  return parts;
}

export function extractCleanText(el: HTMLElement): string {
  const joined = collectLeafTexts(el).join(' ').replace(/\s+/g, ' ').trim();
  if (joined) return joined;
  return (el.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim();
}

export function isElementDisabled(el: HTMLElement): boolean {
  return (
    el.hasAttribute('disabled') ||
    el.getAttribute('aria-disabled') === 'true' ||
    el.classList.contains('mat-mdc-menu-item-disabled') ||
    el.classList.contains('mdc-list-item--disabled')
  );
}

/**
 * Checks whether an overlay/menu element is hidden or exiting without inspecting `opacity`,
 * because stealth overlay inspection intentionally forces `opacity: 0` on open overlay panes.
 */
export function isHiddenForMenu(el: HTMLElement): boolean {
  if (el.hidden || el.getAttribute('aria-hidden') === 'true') return true;
  if (
    el.closest(
      '[hidden], [aria-hidden="true"], .cdk-visually-hidden, .sr-only, .mat-menu-panel-exit, .ng-leave',
    )
  ) {
    return true;
  }
  const view = el.ownerDocument?.defaultView;
  if (view && typeof view.getComputedStyle === 'function') {
    let cur: HTMLElement | null = el;
    let depth = 0;
    while (cur && depth < 10) {
      try {
        const st = view.getComputedStyle(cur);
        if (st.display === 'none' || st.visibility === 'hidden' || st.visibility === 'collapse') {
          return true;
        }
      } catch {
        // Ignore detached style lookup errors
      }
      cur = cur.parentElement;
      depth += 1;
    }
  }
  return false;
}

export function isUsableElement(el: HTMLElement, allowDisabled = false): boolean {
  if (isInsideGcbUi(el)) return false;
  if (!allowDisabled && isElementDisabled(el)) return false;
  if (isHiddenForMenu(el)) return false;
  return true;
}

export function looksLikeExcludedTrigger(label: string): boolean {
  const lower = label.toLowerCase();
  if (!lower || lower.length > 48) return true;
  return EXCLUDED_TRIGGER_KEYWORDS.some((kw) => lower === kw || lower.startsWith(`${kw} `));
}
