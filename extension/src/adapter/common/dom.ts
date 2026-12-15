export const GCB_UI_ROOT_SELECTOR = '#gcb-inpage-workbench-host, [data-gcb-ui="true"]';

export const THOUGHTS_CONTAINER_SELECTOR =
  'model-thoughts, thoughts-container, thinking-process, .thoughts-container, .model-thoughts, .thought-container, .thought-panel, .thinking-summary, [class*="thought-chunk" i], [class*="thought-summary" i], [class*="thought-wrapper" i], [class*="thought-header" i], [class*="thought-content" i], [class*="thought-body" i], [class*="thought-panel" i], [class*="thought-container" i], [class*="thinking-process" i], [class*="thinking-block" i], [class*="thinking-wrapper" i], [class*="thinking-header" i], [class*="thinking-summary" i], [class*="thinking-content" i], [class*="thinking-panel" i], [class*="thinking-container" i], [class*="thinking-progress" i], [class*="reasoning-chunk" i], [class*="reasoning-panel" i], [data-test-id="model-thoughts"], [data-test-id="thoughts-content"], [data-test-id="thought-block"], [data-test-id*="thought" i], [data-test-id*="thinking" i], [data-testid*="thought" i], [data-testid*="thinking" i], [data-testid*="reasoning" i], ms-thought-chunk, ms-thought-summary, ms-thought-header, ms-thought-content, ms-thought-wrapper, ms-thinking-block, ms-thinking-chunk, ms-thinking-summary, ms-thinking-header, ms-thinking-progress, ms-thinking-process, ms-thought-panel, ms-thought, ms-reasoning-chunk';

export const PLATFORM_BLOCK_KEYWORDS = [
  'quota',
  'rate limit',
  'unusual traffic',
  'captcha',
  'recaptcha',
  'verify you are human',
  '额度已用完',
  '达到上限',
  '验证码',
  '异常流量',
  '无法处理你的请求',
] as const;

export function isInsideGcbUi(el: Element | null): boolean {
  return Boolean(el && el.closest(GCB_UI_ROOT_SELECTOR));
}

export function isInsideThoughts(el: Element | null): boolean {
  return Boolean(el && el.closest(THOUGHTS_CONTAINER_SELECTOR));
}

/**
 * Checks whether `node` sits inside a screen-reader-only hidden subtree within `turnRoot`.
 * Unlike `isHiddenWithinTurn`, this ignores collapsed expansion panels (`visibility: hidden` / `hidden`)
 * so completed collapsed code blocks (e.g. AI Studio `Show code` / `mat-expansion-panel`) can still be read.
 */
export function isScreenReaderHiddenWithinTurn(node: Element, turnRoot: Element): boolean {
  let cur: Element | null = node;
  while (cur && cur !== turnRoot) {
    if (
      cur.classList.contains('cdk-visually-hidden') ||
      cur.classList.contains('sr-only') ||
      cur.classList.contains('visually-hidden')
    ) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

/**
 * Checks whether `node` sits inside a hidden/screen-reader subtree strictly within `turnRoot`
 * (stopping before `turnRoot` so outer pane hiding such as Workbench full-page mode never suppresses extraction).
 */
export function isHiddenWithinTurn(node: Element, turnRoot: Element): boolean {
  let cur: Element | null = node;
  while (cur && cur !== turnRoot) {
    if (
      cur.hasAttribute('hidden') ||
      cur.getAttribute('aria-hidden') === 'true' ||
      cur.classList.contains('cdk-visually-hidden') ||
      cur.classList.contains('sr-only') ||
      cur.classList.contains('visually-hidden')
    ) {
      return true;
    }
    const htmlEl = cur as HTMLElement;
    if (htmlEl.style && (htmlEl.style.display === 'none' || htmlEl.style.visibility === 'hidden')) {
      return true;
    }
    cur = cur.parentElement;
  }
  return false;
}

const HOST_MODAL_DIALOG_SELECTOR =
  'mat-dialog-container, [role="dialog"], [role="alertdialog"], dialog[open]';

const HOST_MODAL_OVERLAY_SELECTOR = [
  HOST_MODAL_DIALOG_SELECTOR,
  '[aria-modal="true"]',
  '.cdk-overlay-container .cdk-overlay-backdrop.cdk-overlay-backdrop-showing',
  '.cdk-overlay-container .cdk-overlay-pane',
  '.mat-drawer-backdrop.mat-drawer-shown',
].join(', ');

function isOverlayNodeActive(node: Element): boolean {
  if (isInsideGcbUi(node)) return false;
  if (node.hasAttribute('hidden') || node.closest('[hidden]')) {
    return false;
  }
  if (node.classList.contains('cdk-overlay-pane') && node.childElementCount === 0) {
    return false;
  }
  const view = node.ownerDocument?.defaultView;
  if (view && typeof view.getComputedStyle === 'function') {
    try {
      let cur: Element | null = node;
      let depth = 0;
      while (cur && depth < 12) {
        const style = view.getComputedStyle(cur);
        if (
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          style.visibility === 'collapse'
        ) {
          return false;
        }
        cur = cur.parentElement;
        depth += 1;
      }
    } catch {
      // Ignore detached node style lookup errors
    }
  }
  return true;
}

/**
 * Returns active host-page modal dialogs / overlay backdrops outside GCB UI
 * (e.g. Gemini Web / AI Studio Angular Material rename, delete, or share dialogs).
 */
export function collectActiveHostModalOverlays(doc: Document): Element[] {
  const candidates = Array.from(doc.querySelectorAll<Element>(HOST_MODAL_OVERLAY_SELECTOR));
  if (candidates.length === 0) return [];
  const active: Element[] = [];
  for (const node of candidates) {
    if (isOverlayNodeActive(node)) {
      active.push(node);
    }
  }
  return active;
}

export function hasActiveHostModalOverlay(doc: Document): boolean {
  return collectActiveHostModalOverlays(doc).length > 0;
}

export function isInsideHostModalDialog(el: Element | null): boolean {
  const dlg = el?.closest(HOST_MODAL_DIALOG_SELECTOR) ?? null;
  return Boolean(dlg && !isInsideGcbUi(dlg));
}

export function isElementVisible(el: Element): boolean {
  if (isInsideGcbUi(el)) return false;
  if (el.hasAttribute('hidden') || el.getAttribute('aria-hidden') === 'true') {
    return false;
  }
  const doc = el.ownerDocument;
  let cachedOverlays: Element[] | null = null;
  let ancestor: Element | null = el.parentElement;
  while (ancestor) {
    if (ancestor.hasAttribute('hidden')) {
      return false;
    }
    if (ancestor.getAttribute('aria-hidden') === 'true') {
      if (
        ancestor.classList.contains('cdk-visually-hidden') ||
        ancestor.classList.contains('sr-only') ||
        ancestor.classList.contains('visually-hidden')
      ) {
        return false;
      }
      // Angular Material / WAI-ARIA modal dialogs (e.g. Gemini sidebar Rename dialog)
      // set `aria-hidden="true"` on top-level background containers (such as `<chat-app>`)
      // for screen-reader isolation while keeping the chat UI visually visible behind the dialog.
      if (cachedOverlays === null) {
        cachedOverlays = doc ? collectActiveHostModalOverlays(doc) : [];
      }
      const parent = ancestor.parentElement;
      const isModalBackgroundHidden = Boolean(
        parent &&
          cachedOverlays.some(
            (overlay) => !ancestor!.contains(overlay) && parent.contains(overlay),
          ),
      );
      if (!isModalBackgroundHidden) {
        return false;
      }
    }
    ancestor = ancestor.parentElement;
  }
  const view = doc?.defaultView;
  if (view && typeof view.getComputedStyle === 'function') {
    try {
      let cur: Element | null = el;
      let depth = 0;
      while (cur && cur !== doc?.documentElement && depth < 32) {
        const style = view.getComputedStyle(cur);
        if (
          style.display === 'none' ||
          style.visibility === 'hidden' ||
          style.visibility === 'collapse' ||
          (style.opacity !== '' && Number(style.opacity) === 0)
        ) {
          return false;
        }
        cur = cur.parentElement;
        depth += 1;
      }
    } catch {
      // Ignore detached node style lookup errors
    }
  }
  return true;
}

export function isButtonInteractable(el: HTMLButtonElement): boolean {
  if (!isElementVisible(el)) return false;
  if (el.disabled || el.getAttribute('aria-disabled') === 'true') {
    return false;
  }
  if (
    el.classList.contains('disabled') ||
    el.classList.contains('mat-mdc-button-disabled') ||
    el.classList.contains('mdc-icon-button--disabled')
  ) {
    return false;
  }
  const view = el.ownerDocument?.defaultView;
  if (view && typeof view.getComputedStyle === 'function') {
    try {
      const style = view.getComputedStyle(el);
      if (style.pointerEvents === 'none') {
        return false;
      }
    } catch {
      // Ignore detached node style lookup errors
    }
  }
  return true;
}

export function queryFirstVisible<T extends Element = HTMLElement>(
  root: ParentNode,
  selectors: readonly string[],
  predicate?: (el: T) => boolean,
): T | null {
  for (const sel of selectors) {
    const matches = root.querySelectorAll<T>(sel);
    for (const el of matches) {
      if (isElementVisible(el) && (!predicate || predicate(el))) {
        return el;
      }
    }
  }
  return null;
}

export function queryAllOrdered(root: ParentNode, selectors: readonly string[]): HTMLElement[] {
  for (const sel of selectors) {
    const list = Array.from(root.querySelectorAll<HTMLElement>(sel)).filter(
      (el) => !isInsideGcbUi(el),
    );
    if (list.length > 0) {
      return list;
    }
  }
  return [];
}
