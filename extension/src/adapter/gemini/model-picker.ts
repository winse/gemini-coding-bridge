import { runWithTemporaryHostFocus } from '../../inpage/focus-guard';
import { ModelPickerOptionInfo, ModelPickerSnapshot } from '../../runtime-messages';
import { PersistedModelSelection, WebModelPlatform } from '../../storage/preferences';
import { readAIStudioRunSettingsModelSnapshot } from '../aistudio/model-picker';
import { isInsideGcbUi } from '../common/dom';
import {
  CJK_THINKING_LEVEL_LABELS,
  doesModelLabelMatchSelection,
  extractModelShortNameFromOption,
  formatModelDisplayLabel,
  isAutoModelLabel,
  KNOWN_THINKING_LEVEL_LABELS,
  matchesCurrentModelLabel,
  matchesCurrentSubOptionLabel,
  ModelDisplayLabelParts,
  normalizeModelPickerHierarchy,
  resolveModelDisplayLabel,
  splitModelDisplayLabel,
} from '../common/model-picker-labels';
import {
  collectLeafTexts,
  escapeRegExp,
  EXCLUDED_MENU_BUTTON_RE,
  extractCleanText,
  ICON_LIGATURE_NOISE,
  isElementDisabled,
  isHiddenForMenu,
  isIconFontElement,
  isUsableElement,
  looksLikeExcludedTrigger,
  THINKING_LEVEL_TRIGGER_RE,
} from '../common/model-picker-shared';

export {
  doesModelLabelMatchSelection,
  extractModelShortNameFromOption,
  formatModelDisplayLabel,
  isAutoModelLabel,
  matchesCurrentSubOptionLabel,
  normalizeModelPickerHierarchy,
  resolveModelDisplayLabel,
  splitModelDisplayLabel,
};
export type { ModelDisplayLabelParts };

const STEALTH_STYLE_ID = 'gcb-stealth-model-overlay-style';

const GEMINI_MODEL_TRIGGER_SELECTORS = [
  'bard-mode-switcher button',
  '[data-test-id="bard-mode-menu-button"]',
  '[data-test-id*="mode-switcher"] button',
  '[data-test-id*="model-picker"] button',
  'button.input-area-switch',
  'input-area-v2 button[aria-haspopup="menu"]',
  'input-area-v2 button[aria-haspopup="listbox"]',
  '.input-area-container button[aria-haspopup="menu"]',
  '.input-area-container button[aria-haspopup="listbox"]',
  'button[aria-label*="切换模型"]',
  'button[aria-label*="选择模型"]',
  'button[aria-label*="Switch model" i]',
  'button[aria-label*="Choose model" i]',
  'button[aria-label*="Select model" i]',
  'button[aria-label*="model" i][aria-haspopup]',
];

const AISTUDIO_MODEL_TRIGGER_SELECTORS = [
  'ms-model-selector button',
  'ms-model-selector-v3 button',
  '[data-test-id*="model-selector"] button',
  '[data-test-id*="model-selector"]',
  'button[aria-label*="Select model" i]',
  'button[aria-label*="Model" i][aria-haspopup]',
  'mat-select[aria-label*="Model" i]',
];

const OVERLAY_PANE_SELECTORS = [
  '.cdk-overlay-container .cdk-overlay-pane',
  '.cdk-overlay-container .mat-mdc-menu-panel',
  '.cdk-overlay-container [role="menu"]',
  '.cdk-overlay-container [role="listbox"]',
  '.cdk-overlay-container',
];

const OPTION_ITEM_SELECTOR = [
  '.mat-mdc-menu-item',
  '.mat-mdc-menu-content button',
  '[role="menuitemradio"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="radio"]',
  'mat-option',
  'mat-radio-button',
].join(', ');

const SUBMENU_CANDIDATE_SELECTOR = [
  OPTION_ITEM_SELECTOR,
  'button[aria-haspopup]',
  '[role="button"][aria-haspopup]',
  'button',
  '[role="button"]',
  '[data-test-id*="thinking" i]',
  '[data-test-id*="reasoning" i]',
].join(', ');


function resolveInteractiveTarget(el: HTMLElement): HTMLElement {
  const tag = el.tagName.toLowerCase();
  if (tag === 'button' || tag === 'a' || tag === 'input') return el;
  const inner = el.querySelector<HTMLElement>(
    'button:not([disabled]), [aria-haspopup]:not([aria-disabled="true"]), input[type="radio"]:not([disabled]), [role="menuitemradio"]:not([aria-disabled="true"]), [role="option"]:not([aria-disabled="true"]), [role="button"]:not([aria-disabled="true"])',
  );
  if (inner && isUsableElement(inner)) return inner;
  return el;
}

const cachedModelTriggerByDoc = new WeakMap<Document, { platform: WebModelPlatform; el: HTMLElement }>();

export function findModelPickerTrigger(
  doc: Document,
  platform: WebModelPlatform,
  opts?: { allowDisabled?: boolean },
): HTMLElement | null {
  const allowDisabled = Boolean(opts?.allowDisabled);
  const cached = cachedModelTriggerByDoc.get(doc);
  if (cached && cached.platform === platform && cached.el.isConnected) {
    if (isUsableElement(cached.el, allowDisabled)) {
      const label = extractCleanText(cached.el);
      if (label && !looksLikeExcludedTrigger(label)) {
        return cached.el;
      }
    }
  }

  const tryAcceptTrigger = (candidate: HTMLElement): HTMLElement | null => {
    if (!isUsableElement(candidate, allowDisabled)) return null;
    const label = extractCleanText(candidate);
    if (label && !looksLikeExcludedTrigger(label)) {
      cachedModelTriggerByDoc.set(doc, { platform, el: candidate });
      return candidate;
    }
    return null;
  };

  const checkChevronBtn = (btn: HTMLElement): HTMLElement | null => {
    if (!isUsableElement(btn, allowDisabled)) return null;
    const hasIcon =
      btn.getElementsByTagName('mat-icon').length > 0 ||
      btn.getElementsByTagName('svg').length > 0;
    if (!hasIcon) return null;
    const hasChevron =
      Boolean(btn.getAttribute('aria-haspopup')) ||
      /arrow_drop_down|keyboard_arrow_down|expand_more/i.test(btn.textContent ?? '');
    if (!hasChevron) return null;
    return tryAcceptTrigger(btn);
  };

  if (platform === 'gemini') {
    // Fast O(1) tag/class lookups first — avoids scanning 1500+ chat code blocks completely.
    const switchers = doc.getElementsByTagName('bard-mode-switcher');
    for (let i = 0; i < switchers.length; i += 1) {
      const btns = switchers[i]!.getElementsByTagName('button');
      for (let j = 0; j < btns.length; j += 1) {
        const found = tryAcceptTrigger(btns[j] as HTMLElement);
        if (found) return found;
      }
    }
    const inputAreaBtns = doc.getElementsByClassName('input-area-switch');
    for (let i = 0; i < inputAreaBtns.length; i += 1) {
      const el = inputAreaBtns[i] as HTMLElement;
      if (el.tagName === 'BUTTON') {
        const found = tryAcceptTrigger(el);
        if (found) return found;
      }
    }

    // Single pruned DFS over doc.body skipping conversation turns and code blocks completely.
    const inputRoot =
      (doc.getElementsByTagName('input-area-v2')[0] as HTMLElement | undefined) ??
      (doc.getElementsByClassName('input-area-container')[0] as HTMLElement | undefined) ??
      (doc.getElementsByTagName('form')[0] as HTMLElement | undefined) ??
      null;
    const primaryMatches: HTMLElement[] = [];
    const ariaMatches: HTMLElement[] = [];
    const chevronCandidates: HTMLElement[] = [];

    const scanRoot = doc.body ?? doc.documentElement;
    if (scanRoot) {
      const stack: Element[] = [];
      for (let c = scanRoot.lastElementChild; c; c = c.previousElementSibling) {
        stack.push(c);
      }
      while (stack.length > 0) {
        const cur = stack.pop()!;
        const tag = cur.tagName;
        if (
          tag === 'MODEL-RESPONSE' ||
          tag === 'USER-QUERY' ||
          tag === 'CODE-BLOCK' ||
          tag === 'MS-CODE-BLOCK' ||
          tag === 'PRE' ||
          tag === 'SVG' ||
          tag === 'STYLE' ||
          tag === 'SCRIPT' ||
          tag === 'NOSCRIPT' ||
          cur.id === 'gcb-inpage-workbench-host' ||
          cur.getAttribute('data-gcb-ui') === 'true'
        ) {
          continue;
        }
        const testId = cur.getAttribute('data-test-id') ?? '';
        if (testId === 'bard-mode-menu-button') {
          const found = tryAcceptTrigger(cur as HTMLElement);
          if (found) return found;
        }
        if (testId && (testId.includes('mode-switcher') || testId.includes('model-picker'))) {
          const btns = cur.getElementsByTagName('button');
          for (let j = 0; j < btns.length; j += 1) {
            primaryMatches.push(btns[j] as HTMLElement);
          }
        }
        if (tag === 'BUTTON' || cur.getAttribute('role') === 'button') {
          const hEl = cur as HTMLElement;
          if (tag === 'BUTTON') {
            const hasPopup = cur.getAttribute('aria-haspopup');
            if (
              (hasPopup === 'menu' || hasPopup === 'listbox') &&
              inputRoot &&
              inputRoot.contains(cur)
            ) {
              primaryMatches.push(hEl);
            }
            const aria = cur.getAttribute('aria-label') ?? '';
            if (
              aria &&
              (aria.includes('切换模型') ||
                aria.includes('选择模型') ||
                /(?:switch|choose|select)\s+model/i.test(aria) ||
                (cur.hasAttribute('aria-haspopup') && /model/i.test(aria)))
            ) {
              ariaMatches.push(hEl);
            }
          }
          if (!inputRoot || inputRoot.contains(cur)) {
            chevronCandidates.push(hEl);
          }
          continue;
        }
        for (let c = cur.lastElementChild; c; c = c.previousElementSibling) {
          stack.push(c);
        }
      }
    }
    for (let i = 0; i < primaryMatches.length; i += 1) {
      const found = tryAcceptTrigger(primaryMatches[i]!);
      if (found) return found;
    }
    for (let i = 0; i < ariaMatches.length; i += 1) {
      const found = tryAcceptTrigger(ariaMatches[i]!);
      if (found) return found;
    }
    for (let i = 0; i < chevronCandidates.length; i += 1) {
      const found = checkChevronBtn(chevronCandidates[i]!);
      if (found) return found;
    }
    return null;
  }

  const selectors = AISTUDIO_MODEL_TRIGGER_SELECTORS;
  const firstAnyMatch = doc.querySelector<HTMLElement>(selectors.join(', '));
  if (firstAnyMatch) {
    if (firstAnyMatch.matches(selectors[0]!)) {
      const found = tryAcceptTrigger(firstAnyMatch);
      if (found) return found;
    }
    for (const sel of selectors) {
      const matches = doc.querySelectorAll<HTMLElement>(sel);
      for (let i = 0; i < matches.length; i += 1) {
        const found = tryAcceptTrigger(matches[i]!);
        if (found) return found;
      }
    }
  }

  return null;
}

const MENU_PANEL_SELECTORS = [
  '.cdk-overlay-container .mat-mdc-menu-panel',
  '.cdk-overlay-container [role="menu"]',
  '.cdk-overlay-container [role="listbox"]',
  '.cdk-overlay-container .cdk-overlay-pane',
];

function hasSubmenuTriggerAttrs(el: HTMLElement): boolean {
  if (el.classList.contains('mat-mdc-menu-item-submenu-trigger')) return true;
  const hasPopup = el.getAttribute('aria-haspopup');
  if (hasPopup === 'menu' || hasPopup === 'listbox' || hasPopup === 'true') return true;
  const controls = el.getAttribute('aria-controls') ?? el.getAttribute('aria-owns') ?? '';
  if (controls && /menu|thinking|level|popover/i.test(controls)) return true;
  const role = (el.getAttribute('role') ?? '').toLowerCase();
  if (el.hasAttribute('aria-expanded') && role !== 'menuitemradio' && role !== 'option' && role !== 'radio') {
    return true;
  }
  return false;
}

function isSubmenuTrigger(el: HTMLElement): boolean {
  if (hasSubmenuTriggerAttrs(el)) return true;
  const inner = resolveInteractiveTarget(el);
  if (inner !== el && hasSubmenuTriggerAttrs(inner)) return true;
  if (
    el.querySelector(
      'svg.mat-mdc-menu-submenu-icon, .mat-mdc-menu-submenu-icon, [class*="submenu-icon"], [class*="submenu-arrow"]',
    )
  ) {
    return true;
  }
  const icons = Array.from(
    el.querySelectorAll('mat-icon, .google-symbols, .material-icons, [class*="material-symbols"]'),
  ).map((i) =>
    `${i.getAttribute('fonticon') ?? ''} ${i.getAttribute('data-mat-icon-name') ?? ''} ${i.textContent ?? ''}`.toLowerCase(),
  );
  if (
    icons.some(
      (t) =>
        t.includes('arrow_right') ||
        t.includes('arrow_forward_ios') ||
        t.includes('chevron_right') ||
        t.includes('chevron_forward') ||
        t.includes('navigate_next') ||
        t.includes('play_arrow') ||
        t.includes('right_arrow'),
    )
  ) {
    return true;
  }
  const label = extractCleanText(el);
  const aria = (el.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim();
  return THINKING_LEVEL_TRIGGER_RE.test(label) || THINKING_LEVEL_TRIGGER_RE.test(aria);
}

function hasCheckmarkIndicator(el: HTMLElement): boolean {
  const inner = resolveInteractiveTarget(el);
  for (const node of inner !== el ? [el, inner] : [el]) {
    if (
      node.getAttribute('aria-checked') === 'true' ||
      node.getAttribute('aria-selected') === 'true' ||
      node.classList.contains('selected') ||
      node.classList.contains('is-selected') ||
      node.classList.contains('mdc-list-item--selected') ||
      node.classList.contains('mat-mdc-radio-checked')
    ) {
      return true;
    }
  }
  if (
    el.querySelector(
      '[data-test-id*="check"], .check-icon, .selected-icon, input[type="radio"]:checked, input[type="checkbox"]:checked',
    )
  ) {
    return true;
  }
  const icons = Array.from(
    el.querySelectorAll('mat-icon, .google-symbols, .material-icons, [class*="material-symbols"]'),
  );
  for (const icon of icons) {
    const token =
      `${icon.getAttribute('fonticon') ?? ''} ${icon.getAttribute('data-mat-icon-name') ?? ''} ${icon.textContent ?? ''}`
        .trim()
        .toLowerCase();
    if (
      token.split(/\s+/).some((w) => w === 'check' || w === 'done' || w === 'check_circle')
    ) {
      return true;
    }
  }
  return false;
}

interface ParsedMenuItem {
  el: HTMLElement;
  info: ModelPickerOptionInfo;
  isSubmenu: boolean;
}

function parseOptionElement(el: HTMLElement, submenuParent?: string): ParsedMenuItem | null {
  if (!isUsableElement(el)) return null;

  const titleEl = el.querySelector<HTMLElement>(
    '.title, .mode-title, .model-name, [data-test-id*="title"], .gds-label-l, strong',
  );
  const descEl = el.querySelector<HTMLElement>(
    '.description, .mode-desc, .subtitle, [data-test-id*="desc"], .gds-body-s',
  );

  let label = titleEl ? extractCleanText(titleEl) : '';
  let description = descEl ? extractCleanText(descEl) : undefined;

  if (!label) {
    const leaves = collectLeafTexts(el);
    if (leaves.length >= 2) {
      label = leaves[0]!;
      description = leaves.slice(1).join(' · ').slice(0, 80);
    } else {
      const rawLines = (el.textContent ?? '')
        .split(/\r?\n/)
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter((s) => s && !ICON_LIGATURE_NOISE.has(s.toLowerCase()));
      label = rawLines[0] ?? extractCleanText(el);
      if (!description && rawLines.length > 1) {
        description = rawLines.slice(1).join(' · ').slice(0, 80);
      }
    }
  }

  if (!label || label.length > 64) return null;

  return {
    el,
    isSubmenu: isSubmenuTrigger(el),
    info: {
      label,
      description: description && description !== label ? description : undefined,
      selected: hasCheckmarkIndicator(el),
      ...(submenuParent ? { submenuParent } : {}),
    },
  };
}

function collectMenuItemsFromRoot(
  root: ParentNode,
  submenuParent?: string,
  excludeEls?: Set<HTMLElement>,
): ParsedMenuItem[] {
  const candidates = Array.from(root.querySelectorAll<HTMLElement>(OPTION_ITEM_SELECTOR));
  const accepted: ParsedMenuItem[] = [];
  const acceptedEls: HTMLElement[] = [];

  for (const node of candidates) {
    if (excludeEls?.has(node)) continue;
    // Skip nested button/role inside an already-accepted menu item
    if (acceptedEls.some((parent) => parent === node || parent.contains(node))) continue;
    const parsed = parseOptionElement(node, submenuParent);
    if (parsed) {
      accepted.push(parsed);
      acceptedEls.push(node);
    }
  }
  return accepted;
}

const OVERLAY_INNER_PANE_SELECTORS = [
  '.cdk-overlay-pane',
  '.mat-mdc-menu-panel',
  '[role="menu"]',
  '[role="listbox"]',
];

const MENU_INNER_PANEL_SELECTORS = [
  '.mat-mdc-menu-panel',
  '[role="menu"]',
  '[role="listbox"]',
  '.cdk-overlay-pane',
];

function collectExternalMenuRoots(doc: Document, includeModeSwitcher: boolean): HTMLElement[] {
  const roots: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();
  const add = (el: HTMLElement) => {
    if (!seen.has(el) && !isInsideGcbUi(el) && !isHiddenForMenu(el)) {
      seen.add(el);
      roots.push(el);
    }
  };
  // Fast native index lookups first
  const panels = doc.getElementsByClassName('mat-mdc-menu-panel');
  for (let i = 0; i < panels.length; i += 1) add(panels[i] as HTMLElement);
  if (includeModeSwitcher) {
    const switchers = doc.getElementsByTagName('bard-mode-switcher');
    for (let i = 0; i < switchers.length; i += 1) add(switchers[i] as HTMLElement);
  }
  // Pruned DFS for `[role="menu"]`, `[role="listbox"]`, and `[popover]` skipping conversation turns & code blocks
  const body = doc.body;
  if (body) {
    const stack: Element[] = [];
    for (let c = body.lastElementChild; c; c = c.previousElementSibling) {
      stack.push(c);
    }
    while (stack.length > 0) {
      const cur = stack.pop()!;
      const tag = cur.tagName;
      if (
        tag === 'MODEL-RESPONSE' ||
        tag === 'USER-QUERY' ||
        tag === 'CODE-BLOCK' ||
        tag === 'MS-CODE-BLOCK' ||
        tag === 'PRE' ||
        tag === 'SVG' ||
        tag === 'STYLE' ||
        tag === 'SCRIPT' ||
        cur.id === 'gcb-inpage-workbench-host' ||
        cur.getAttribute('data-gcb-ui') === 'true'
      ) {
        continue;
      }
      const role = cur.getAttribute('role');
      if (role === 'menu' || role === 'listbox') {
        add(cur as HTMLElement);
      } else if (cur.hasAttribute('popover')) {
        try {
          if (cur.matches(':popover-open')) add(cur as HTMLElement);
        } catch {
          // `:popover-open` unsupported in jsdom
        }
      }
      for (let c = cur.lastElementChild; c; c = c.previousElementSibling) {
        stack.push(c);
      }
    }
  }
  return roots;
}

function findOpenMenuOptions(doc: Document, excludeEls?: Set<HTMLElement>): ParsedMenuItem[] {
  const overlayContainers = doc.getElementsByClassName('cdk-overlay-container');
  if (overlayContainers.length > 0) {
    for (const innerSel of OVERLAY_INNER_PANE_SELECTORS) {
      const collected: ParsedMenuItem[] = [];
      const seen = new Set<HTMLElement>();
      for (let cIdx = 0; cIdx < overlayContainers.length; cIdx += 1) {
        const container = overlayContainers[cIdx] as HTMLElement;
        if (isInsideGcbUi(container) || isHiddenForMenu(container)) continue;
        const panes = container.querySelectorAll<HTMLElement>(innerSel);
        for (let i = 0; i < panes.length; i += 1) {
          const pane = panes[i]!;
          if (isInsideGcbUi(pane) || isHiddenForMenu(pane)) continue;
          const items = collectMenuItemsFromRoot(pane, undefined, excludeEls);
          for (const item of items) {
            if (!seen.has(item.el)) {
              seen.add(item.el);
              collected.push(item);
            }
          }
        }
      }
      if (collected.length > 0) return collected;
    }
    // Fallback to overlay container itself if items sit directly inside it
    const directCollected: ParsedMenuItem[] = [];
    const directSeen = new Set<HTMLElement>();
    for (let cIdx = 0; cIdx < overlayContainers.length; cIdx += 1) {
      const container = overlayContainers[cIdx] as HTMLElement;
      if (isInsideGcbUi(container) || isHiddenForMenu(container)) continue;
      for (const item of collectMenuItemsFromRoot(container, undefined, excludeEls)) {
        if (!directSeen.has(item.el)) {
          directSeen.add(item.el);
          directCollected.push(item);
        }
      }
    }
    if (directCollected.length > 0) return directCollected;
  }

  // Fallback for menus rendered outside `.cdk-overlay-container` (e.g. Popover API or standalone role="menu")
  const externalRoots = collectExternalMenuRoots(doc, true);
  const collected: ParsedMenuItem[] = [];
  const seen = new Set<HTMLElement>();
  for (const root of externalRoots) {
    for (const item of collectMenuItemsFromRoot(root, undefined, excludeEls)) {
      if (!seen.has(item.el)) {
        seen.add(item.el);
        collected.push(item);
      }
    }
  }
  return collected;
}

function collectSubmenuTriggersFromOpenMenus(
  doc: Document,
  existingItems: readonly ParsedMenuItem[],
  targetParentLower?: string,
): ParsedMenuItem[] {
  const results: ParsedMenuItem[] = [];
  const seen = new Set<HTMLElement>();
  const add = (item: ParsedMenuItem) => {
    const keyEl = resolveInteractiveTarget(item.el);
    if (seen.has(item.el) || seen.has(keyEl)) return;
    seen.add(item.el);
    seen.add(keyEl);
    results.push(item);
  };

  for (const item of existingItems) {
    const lbl = item.info.label.trim().toLowerCase();
    if (
      item.isSubmenu ||
      THINKING_LEVEL_TRIGGER_RE.test(item.info.label.trim()) ||
      (targetParentLower && (lbl === targetParentLower || lbl.startsWith(`${targetParentLower} `)))
    ) {
      add(item);
    }
  }

  // Also scan footer/auxiliary buttons inside open menu panels (e.g. Gemini's rounded "Thinking level ▸" trigger
  // when rendered outside `.mat-mdc-menu-content` without `role="menuitem"`).
  const openPanels = findDistinctOpenMenuPanels(doc);
  const scopes: HTMLElement[] =
    openPanels.length > 0
      ? openPanels
      : Array.from(
          doc.querySelectorAll<HTMLElement>(
            '.cdk-overlay-container .cdk-overlay-pane, .cdk-overlay-container .mat-mdc-menu-panel, [role="menu"]',
          ),
        ).filter((p) => !isInsideGcbUi(p) && !isHiddenForMenu(p));

  for (const scope of scopes) {
    const candidates = Array.from(scope.querySelectorAll<HTMLElement>(SUBMENU_CANDIDATE_SELECTOR));
    for (const cand of candidates) {
      if (!isUsableElement(cand)) continue;
      if (existingItems.some((it) => !it.isSubmenu && (it.el === cand || it.el.contains(cand)))) {
        continue;
      }
      const label = extractCleanText(cand);
      if (!label || label.length > 64 || EXCLUDED_MENU_BUTTON_RE.test(label)) continue;
      const lower = label.toLowerCase();
      const aria = (cand.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
      const matchesTarget = Boolean(
        targetParentLower &&
          (lower === targetParentLower ||
            lower.startsWith(`${targetParentLower} `) ||
            aria === targetParentLower ||
            aria.includes(targetParentLower)),
      );
      if (!matchesTarget && !isSubmenuTrigger(cand) && !THINKING_LEVEL_TRIGGER_RE.test(label)) {
        continue;
      }
      const parsed = parseOptionElement(cand);
      if (parsed) {
        add({ ...parsed, isSubmenu: true });
      }
    }
  }

  return results;
}

function findDistinctOpenMenuPanels(doc: Document): HTMLElement[] {
  const overlayContainers = doc.getElementsByClassName('cdk-overlay-container');
  if (overlayContainers.length > 0) {
    for (const innerSel of MENU_INNER_PANEL_SELECTORS) {
      const raw: HTMLElement[] = [];
      for (let cIdx = 0; cIdx < overlayContainers.length; cIdx += 1) {
        const container = overlayContainers[cIdx] as HTMLElement;
        if (isInsideGcbUi(container) || isHiddenForMenu(container)) continue;
        const matches = container.querySelectorAll<HTMLElement>(innerSel);
        for (let i = 0; i < matches.length; i += 1) {
          const panel = matches[i]!;
          if (!isInsideGcbUi(panel) && !isHiddenForMenu(panel)) {
            raw.push(panel);
          }
        }
      }
      if (raw.length === 0) continue;
      // Prefer innermost non-overlapping panels that actually contain menu items
      const nonEmpty = raw.filter((panel) => collectMenuItemsFromRoot(panel).length > 0);
      if (nonEmpty.length === 0) continue;
      const innermost = nonEmpty.filter(
        (panel) => !nonEmpty.some((other) => other !== panel && panel.contains(other)),
      );
      if (innermost.length > 0) return innermost;
    }
  }
  const external = collectExternalMenuRoots(doc, false);
  if (external.length > 0) {
    const nonEmpty = external.filter((panel) => collectMenuItemsFromRoot(panel).length > 0);
    const innermost = nonEmpty.filter(
      (panel) => !nonEmpty.some((other) => other !== panel && panel.contains(other)),
    );
    if (innermost.length > 0) return innermost;
  }
  return [];
}

function resolveSubmenuParentLabel(
  panel: HTMLElement,
  primaryItems: readonly ParsedMenuItem[],
  childItems: readonly ParsedMenuItem[],
): string | undefined {
  const panelId = panel.id?.trim();
  if (panelId) {
    const controlled = primaryItems.find((item) => {
      const ctrl = item.el.getAttribute('aria-controls') ?? item.el.getAttribute('aria-owns') ?? '';
      return ctrl.split(/\s+/).includes(panelId);
    });
    if (controlled) return controlled.info.label;
  }

  const expandedTrigger = primaryItems.find(
    (item) =>
      item.isSubmenu &&
      (item.el.getAttribute('aria-expanded') === 'true' ||
        item.el.classList.contains('mat-mdc-menu-item-highlighted') ||
        item.el.classList.contains('cdk-focused')),
  );
  if (expandedTrigger) return expandedTrigger.info.label;

  const subTriggers = primaryItems.filter((item) => item.isSubmenu);
  if (subTriggers.length === 1) {
    return subTriggers[0]!.info.label;
  }

  const thinkingTrigger = primaryItems.find((item) =>
    THINKING_LEVEL_TRIGGER_RE.test(item.info.label.trim()),
  );
  if (thinkingTrigger) return thinkingTrigger.info.label;

  if (
    childItems.length > 0 &&
    childItems.every((c) => KNOWN_THINKING_LEVEL_LABELS.has(c.info.label.trim().toLowerCase()))
  ) {
    const isCjk = childItems.every((c) =>
      CJK_THINKING_LEVEL_LABELS.has(c.info.label.trim().toLowerCase()),
    );
    return isCjk ? '思考等级' : 'Thinking level';
  }
  return subTriggers[0]?.info.label;
}

function extractStructuredOpenMenuOptions(
  doc: Document,
  currentLabel: string | null,
): ModelPickerOptionInfo[] {
  const panels = findDistinctOpenMenuPanels(doc);
  if (panels.length >= 2) {
    const primaryPanel = panels[0]!;
    const primaryParsed = collectMenuItemsFromRoot(primaryPanel);
    const primaryElSet = new Set(primaryParsed.map((p) => p.el));
    const collected: ModelPickerOptionInfo[] = primaryParsed
      .filter((item) => !item.isSubmenu)
      .map((item) => ({
        ...item.info,
        selected: matchesCurrentModelLabel(item.info, currentLabel),
      }));

    for (let i = 1; i < panels.length; i += 1) {
      const subPanel = panels[i]!;
      const childParsed = collectMenuItemsFromRoot(subPanel, undefined, primaryElSet).filter(
        (item) => !item.isSubmenu,
      );
      if (childParsed.length === 0) continue;
      const parentLabel = resolveSubmenuParentLabel(subPanel, primaryParsed, childParsed);
      for (const child of childParsed) {
        collected.push({
          ...child.info,
          selected: child.info.selected || matchesCurrentSubOptionLabel(child.info, currentLabel),
          ...(parentLabel ? { submenuParent: parentLabel } : {}),
        });
      }
    }
    return normalizeModelPickerHierarchy(collected, currentLabel);
  }

  const flat = findOpenMenuOptions(doc)
    .filter((item) => !item.isSubmenu)
    .map((item) => ({
      ...item.info,
      selected: matchesCurrentModelLabel(item.info, currentLabel),
    }));
  return normalizeModelPickerHierarchy(flat, currentLabel);
}

const activeStealthCountByDoc = new WeakMap<Document, number>();
const menuOpQueueByDoc = new WeakMap<Document, Promise<unknown>>();

function isStealthActive(doc: Document): boolean {
  return (activeStealthCountByDoc.get(doc) ?? 0) > 0;
}

function runSerializedMenuOp<T>(doc: Document, fn: () => Promise<T>): Promise<T> {
  const prev = menuOpQueueByDoc.get(doc) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  menuOpQueueByDoc.set(doc, tail);
  return next;
}


export function readModelPickerSnapshot(
  doc: Document,
  platform: WebModelPlatform,
): ModelPickerSnapshot {
  if (platform === 'aistudio') {
    return readAIStudioRunSettingsModelSnapshot(doc);
  }
  const trigger = findModelPickerTrigger(doc, platform, { allowDisabled: true });
  const currentLabel = trigger ? extractCleanText(trigger) || null : null;
  const openOptions = isStealthActive(doc) ? [] : extractStructuredOpenMenuOptions(doc, currentLabel);
  const triggerDisabled = trigger ? isElementDisabled(trigger) : undefined;
  return {
    currentLabel,
    options: openOptions,
    ...(triggerDisabled ? { triggerDisabled: true } : {}),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getElementCenter(el: HTMLElement): { clientX: number; clientY: number } {
  try {
    const r = el.getBoundingClientRect();
    if (r && (r.width > 0 || r.height > 0)) {
      return {
        clientX: Math.round(r.left + r.width / 2),
        clientY: Math.round(r.top + r.height / 2),
      };
    }
  } catch {
    // Ignore layout errors in synthetic DOMs
  }
  return { clientX: 0, clientY: 0 };
}

function createPointerOrMouseEvent(
  doc: Document,
  type: string,
  init: MouseEventInit & { pointerType?: string; isPrimary?: boolean },
): Event {
  const view = doc.defaultView;
  const viewWithPointer = view as unknown as { PointerEvent?: typeof PointerEvent } | null;
  const PointerCtor =
    typeof viewWithPointer?.PointerEvent === 'function'
      ? viewWithPointer.PointerEvent
      : typeof PointerEvent === 'function'
        ? PointerEvent
        : null;
  if (PointerCtor && type.startsWith('pointer')) {
    return new PointerCtor(type, init);
  }
  const { pointerType: _pt, isPrimary: _ip, ...mouseInit } = init;
  return new MouseEvent(type, mouseInit);
}

function dispatchHoverSequence(doc: Document, el: HTMLElement, wrapperEl?: HTMLElement): void {
  const { clientX, clientY } = getElementCenter(el);
  const shared = {
    clientX,
    clientY,
    pointerType: 'mouse',
    isPrimary: true,
    cancelable: false,
  };
  el.dispatchEvent(createPointerOrMouseEvent(doc, 'pointerover', { ...shared, bubbles: true }));
  el.dispatchEvent(createPointerOrMouseEvent(doc, 'pointerenter', { ...shared, bubbles: false }));
  el.dispatchEvent(new MouseEvent('mouseover', { clientX, clientY, bubbles: true }));
  el.dispatchEvent(new MouseEvent('mouseenter', { clientX, clientY, bubbles: false }));
  el.dispatchEvent(createPointerOrMouseEvent(doc, 'pointermove', { ...shared, bubbles: true }));
  el.dispatchEvent(new MouseEvent('mousemove', { clientX, clientY, bubbles: true }));
  if (wrapperEl && wrapperEl !== el) {
    wrapperEl.dispatchEvent(createPointerOrMouseEvent(doc, 'pointerenter', { ...shared, bubbles: false }));
    wrapperEl.dispatchEvent(new MouseEvent('mouseenter', { clientX, clientY, bubbles: false }));
  }
}

function activateMenuItem(doc: Document, el: HTMLElement): HTMLElement {
  const target = resolveInteractiveTarget(el);
  const { clientX, clientY } = getElementCenter(target);
  const downInit = {
    clientX,
    clientY,
    button: 0,
    buttons: 1,
    bubbles: true,
    cancelable: true,
    pointerType: 'mouse',
    isPrimary: true,
  };
  const upInit = {
    ...downInit,
    buttons: 0,
  };
  target.dispatchEvent(createPointerOrMouseEvent(doc, 'pointerdown', downInit));
  target.dispatchEvent(
    new MouseEvent('mousedown', {
      clientX,
      clientY,
      button: 0,
      buttons: 1,
      bubbles: true,
      cancelable: true,
    }),
  );
  try {
    target.focus({ preventScroll: true });
  } catch {
    // Ignore focus errors on non-focusable nodes
  }
  target.dispatchEvent(createPointerOrMouseEvent(doc, 'pointerup', upInit));
  target.dispatchEvent(
    new MouseEvent('mouseup', {
      clientX,
      clientY,
      button: 0,
      buttons: 0,
      bubbles: true,
      cancelable: true,
    }),
  );
  target.click();
  return target;
}

function activateMenuItemByKeyboard(doc: Document, el: HTMLElement, key = 'Enter'): void {
  const target = resolveInteractiveTarget(el);
  try {
    target.focus({ preventScroll: true });
  } catch {
    // Ignore focus errors
  }
  const keyCode = key === 'Enter' ? 13 : key === ' ' ? 32 : key === 'ArrowRight' ? 39 : 37;
  const code = key === ' ' ? 'Space' : key;
  target.dispatchEvent(
    new KeyboardEvent('keydown', {
      key,
      code,
      keyCode,
      bubbles: true,
      cancelable: true,
    }),
  );
  target.dispatchEvent(
    new KeyboardEvent('keyup', {
      key,
      code,
      keyCode,
      bubbles: true,
      cancelable: true,
    }),
  );
}

function findControlledSubmenuItems(
  doc: Document,
  subEl: HTMLElement,
  excludeEls?: Set<HTMLElement>,
): ParsedMenuItem[] {
  const target = resolveInteractiveTarget(subEl);
  const attrSources = [subEl, target, subEl.closest<HTMLElement>('[aria-controls], [aria-owns]')].filter(
    (n): n is HTMLElement => Boolean(n),
  );
  const idSet = new Set<string>();
  for (const src of attrSources) {
    const raw = `${src.getAttribute('aria-controls') ?? ''} ${src.getAttribute('aria-owns') ?? ''}`.trim();
    for (const id of raw.split(/\s+/)) {
      if (id) idSet.add(id);
    }
  }
  const found: ParsedMenuItem[] = [];
  const seen = new Set<HTMLElement>();
  for (const id of idSet) {
    const panel = doc.getElementById(id);
    if (!panel || isInsideGcbUi(panel) || isHiddenForMenu(panel)) continue;
    for (const item of collectMenuItemsFromRoot(panel, undefined, excludeEls)) {
      if (!seen.has(item.el)) {
        seen.add(item.el);
        found.push(item);
      }
    }
  }
  return found;
}

function findSubmenuOptions(
  doc: Document,
  subEl: HTMLElement,
  excludeEls?: Set<HTMLElement>,
): ParsedMenuItem[] {
  const controlled = findControlledSubmenuItems(doc, subEl, excludeEls);
  if (controlled.length > 0) return controlled;
  return findOpenMenuOptions(doc, excludeEls);
}

async function waitForMenuOptions(
  doc: Document,
  timeoutMs = 380,
  excludeEls?: Set<HTMLElement>,
): Promise<ParsedMenuItem[]> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const found = findOpenMenuOptions(doc, excludeEls);
    if (found.length > 0) return found;
    await sleep(25);
  }
  return findOpenMenuOptions(doc, excludeEls);
}

async function waitForSubmenuOptions(
  doc: Document,
  subEl: HTMLElement,
  timeoutMs: number,
  excludeEls?: Set<HTMLElement>,
  onTick?: (elapsedMs: number) => void,
): Promise<ParsedMenuItem[]> {
  const start = Date.now();
  const deadline = start + timeoutMs;
  while (Date.now() <= deadline) {
    const found = findSubmenuOptions(doc, subEl, excludeEls);
    if (found.length > 0) return found;
    onTick?.(Date.now() - start);
    await sleep(20);
  }
  return findSubmenuOptions(doc, subEl, excludeEls);
}

async function withStealthOverlay<T>(doc: Document, fn: () => Promise<T>): Promise<T> {
  const nextCount = (activeStealthCountByDoc.get(doc) ?? 0) + 1;
  activeStealthCountByDoc.set(doc, nextCount);
  let styleEl = doc.getElementById(STEALTH_STYLE_ID) as HTMLStyleElement | null;
  if (!styleEl) {
    styleEl = doc.createElement('style');
    styleEl.id = STEALTH_STYLE_ID;
    // Use near-zero duration instead of `none` so Angular Material / CDK `animationend` and
    // `transitionend` listeners still fire and clear `_isAnimating` cleanly before submenu hover.
    // Keep `pointer-events` active on overlay panes so hover/elementFromPoint guards stay functional.
    styleEl.textContent = `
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
    (doc.head || doc.documentElement).appendChild(styleEl);
  }
  try {
    return await runWithTemporaryHostFocus(doc, fn);
  } finally {
    const remaining = Math.max(0, (activeStealthCountByDoc.get(doc) ?? 1) - 1);
    if (remaining === 0) {
      activeStealthCountByDoc.delete(doc);
      await sleep(30);
      if ((activeStealthCountByDoc.get(doc) ?? 0) === 0) {
        doc.getElementById(STEALTH_STYLE_ID)?.remove();
      }
    } else {
      activeStealthCountByDoc.set(doc, remaining);
    }
  }
}

async function closeOpenMenu(doc: Document, trigger: HTMLElement): Promise<void> {
  const isAlreadyClosed = () =>
    findOpenMenuOptions(doc).length === 0 &&
    doc.querySelectorAll('.cdk-overlay-backdrop').length === 0;
  if (isAlreadyClosed()) return;

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const backdrops = Array.from(doc.querySelectorAll<HTMLElement>('.cdk-overlay-backdrop'));
    if (backdrops.length > 0) {
      for (const bd of backdrops.reverse()) {
        bd.click();
      }
    }
    doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    if (doc.activeElement instanceof HTMLElement) {
      doc.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    }
    await sleep(25);
    if (isAlreadyClosed()) return;
    if (attempt === 1 && trigger.getAttribute('aria-expanded') === 'true') {
      trigger.click();
      await sleep(25);
      if (isAlreadyClosed()) return;
    }
  }
}

function isAriaExpanded(el: HTMLElement): boolean {
  const inner = resolveInteractiveTarget(el);
  return (
    el.getAttribute('aria-expanded') === 'true' || inner.getAttribute('aria-expanded') === 'true'
  );
}

interface OpenSubmenuOptions {
  hoverTimeoutMs?: number;
  arrowTimeoutMs?: number;
  clickTimeoutMs?: number;
  preferClickFirst?: boolean;
}

async function openSubmenuSafely(
  doc: Document,
  subEl: HTMLElement,
  excludeEls: Set<HTMLElement>,
  opts: OpenSubmenuOptions = {},
): Promise<ParsedMenuItem[]> {
  const hoverTimeoutMs = opts.hoverTimeoutMs ?? 200;
  const arrowTimeoutMs = opts.arrowTimeoutMs ?? 100;
  const clickTimeoutMs = opts.clickTimeoutMs ?? 260;

  const existing = findSubmenuOptions(doc, subEl, excludeEls);
  if (existing.length > 0) return existing;

  const target = resolveInteractiveTarget(subEl);

  if (opts.preferClickFirst) {
    if (!isAriaExpanded(subEl)) {
      activateMenuItem(doc, target);
    }
    const viaDirectClick = await waitForSubmenuOptions(doc, subEl, clickTimeoutMs, excludeEls);
    if (viaDirectClick.length > 0) return viaDirectClick;
  }

  // 1. Realistic hover sequence (Angular Material / CDK opens nested submenus via mouseenter/pointerenter)
  let rehoveredAt1 = false;
  let rehoveredAt2 = false;
  dispatchHoverSequence(doc, target, subEl);
  const viaHover = await waitForSubmenuOptions(doc, subEl, hoverTimeoutMs, excludeEls, (elapsed) => {
    if (!rehoveredAt1 && elapsed >= 110 && target.isConnected) {
      rehoveredAt1 = true;
      dispatchHoverSequence(doc, target, subEl);
    } else if (!rehoveredAt2 && elapsed >= 230 && target.isConnected) {
      rehoveredAt2 = true;
      dispatchHoverSequence(doc, target, subEl);
    }
  });
  if (viaHover.length > 0) return viaHover;

  // If `aria-expanded="true"` already flipped while hovering, wait for lazy mount instead of toggling closed
  if (isAriaExpanded(subEl)) {
    const viaExpandedWait = await waitForSubmenuOptions(doc, subEl, 240, excludeEls);
    if (viaExpandedWait.length > 0) return viaExpandedWait;
  }

  // 2. Keyboard ArrowRight (or ArrowLeft in RTL) deterministically opens submenus without toggling closed
  if (target.isConnected && !isAriaExpanded(subEl)) {
    let dirKey = 'ArrowRight';
    try {
      if (doc.defaultView?.getComputedStyle(target).direction === 'rtl') {
        dirKey = 'ArrowLeft';
      }
    } catch {
      // Default to LTR ArrowRight
    }
    activateMenuItemByKeyboard(doc, target, dirKey);
    const viaArrow = await waitForSubmenuOptions(doc, subEl, arrowTimeoutMs, excludeEls);
    if (viaArrow.length > 0) return viaArrow;
  }

  // 3. Re-check `aria-expanded` before falling back to click (avoids double-toggling hover-opened submenus)
  if (isAriaExpanded(subEl)) {
    const viaExpandedWait = await waitForSubmenuOptions(doc, subEl, 220, excludeEls);
    if (viaExpandedWait.length > 0) return viaExpandedWait;
  }

  if (!opts.preferClickFirst && target.isConnected) {
    activateMenuItem(doc, target);
    return waitForSubmenuOptions(doc, subEl, clickTimeoutMs, excludeEls);
  }
  return findSubmenuOptions(doc, subEl, excludeEls);
}

function getPrimaryPanelItems(doc: Document, fallbackItems: ParsedMenuItem[]): ParsedMenuItem[] {
  const panels = findDistinctOpenMenuPanels(doc);
  if (panels.length >= 2) {
    return collectMenuItemsFromRoot(panels[0]!);
  }
  return fallbackItems;
}

function findMatchingSubmenuParent(
  doc: Document,
  primaryItems: readonly ParsedMenuItem[],
  normalizedSubParent: string,
): ParsedMenuItem | undefined {
  const allCandidates = collectSubmenuTriggersFromOpenMenus(doc, primaryItems, normalizedSubParent);
  const subTriggers = allCandidates.filter((item) => item.isSubmenu);
  return (
    allCandidates.find((item) => item.info.label.trim().toLowerCase() === normalizedSubParent) ??
    allCandidates.find((item) =>
      item.info.label.trim().toLowerCase().startsWith(`${normalizedSubParent} `),
    ) ??
    allCandidates.find((item) =>
      (item.el.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim().toLowerCase() ===
      normalizedSubParent,
    ) ??
    allCandidates.find((item) => THINKING_LEVEL_TRIGGER_RE.test(item.info.label.trim())) ??
    (subTriggers.length === 1 ? subTriggers[0] : undefined)
  );
}

function findMatchingOption(
  items: readonly ParsedMenuItem[],
  normalizedTarget: string,
  includeDescription = false,
): ParsedMenuItem | undefined {
  const leafItems = items.filter((i) => !i.isSubmenu);
  const wordRe = /[\u4e00-\u9fff]/.test(normalizedTarget)
    ? null
    : new RegExp(`(?:^|[\\s·•\\-/|()])${escapeRegExp(normalizedTarget)}(?:$|[\\s·•\\-/|()])`, 'i');

  return (
    leafItems.find((i) => i.info.label.trim().toLowerCase() === normalizedTarget) ??
    leafItems.find(
      (i) =>
        (i.el.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim().toLowerCase() ===
        normalizedTarget,
    ) ??
    (wordRe ? leafItems.find((i) => wordRe.test(i.info.label.trim())) : undefined) ??
    leafItems.find(
      (i) =>
        i.info.label.trim().toLowerCase().includes(normalizedTarget) ||
        (includeDescription && (i.info.description ?? '').trim().toLowerCase().includes(normalizedTarget)),
    )
  );
}

async function waitForSelectionEffect(
  doc: Document,
  platform: WebModelPlatform,
  trigger: HTMLElement,
  beforeLabel: string,
  clickedEl: HTMLElement,
  wasAlreadySelected: boolean,
  timeoutMs = 360,
): Promise<{
  labelChanged: boolean;
  checkedNow: boolean;
  menuClosed: boolean;
  latestLabel: string;
}> {
  const start = Date.now();
  const deadline = start + timeoutMs;
  let closedAt: number | null = null;

  const readLatestLabel = (): string => {
    const fresh = findModelPickerTrigger(doc, platform, { allowDisabled: true }) ?? trigger;
    return extractCleanText(fresh);
  };

  while (Date.now() <= deadline) {
    const latestLabel = readLatestLabel();
    const labelChanged = Boolean(latestLabel && latestLabel !== beforeLabel);
    const menuClosed = !clickedEl.isConnected || isHiddenForMenu(clickedEl);
    const checkedNow = !menuClosed && hasCheckmarkIndicator(clickedEl);

    if (labelChanged) {
      return { labelChanged: true, checkedNow, menuClosed, latestLabel };
    }
    if (!wasAlreadySelected && checkedNow) {
      await sleep(30);
      const settledLabel = readLatestLabel();
      return {
        labelChanged: Boolean(settledLabel && settledLabel !== beforeLabel),
        checkedNow: true,
        menuClosed: !clickedEl.isConnected || isHiddenForMenu(clickedEl),
        latestLabel: settledLabel,
      };
    }
    if (menuClosed) {
      if (closedAt === null) closedAt = Date.now();
      // Give Angular a brief settle window after the menu detaches to flush trigger text updates.
      if (wasAlreadySelected || Date.now() - closedAt >= 120) {
        return { labelChanged: false, checkedNow: false, menuClosed: true, latestLabel };
      }
    }
    await sleep(25);
  }

  const latestLabel = readLatestLabel();
  const menuClosed = !clickedEl.isConnected || isHiddenForMenu(clickedEl);
  const checkedNow = !menuClosed && hasCheckmarkIndicator(clickedEl);
  return {
    labelChanged: Boolean(latestLabel && latestLabel !== beforeLabel),
    checkedNow,
    menuClosed,
    latestLabel,
  };
}

export function inspectModelPickerWithMenu(
  doc: Document,
  platform: WebModelPlatform,
): Promise<ModelPickerSnapshot> {
  if (platform === 'aistudio') {
    return Promise.resolve(readAIStudioRunSettingsModelSnapshot(doc));
  }
  return runSerializedMenuOp(doc, async () => {
    const trigger = findModelPickerTrigger(doc, platform);
    if (!trigger) {
      const disabledTrigger = findModelPickerTrigger(doc, platform, { allowDisabled: true });
      if (disabledTrigger) {
        return {
          currentLabel: extractCleanText(disabledTrigger) || null,
          options: [],
          triggerDisabled: true,
        };
      }
      return { currentLabel: null, options: [] };
    }
    const currentLabel = extractCleanText(trigger) || null;
    const alreadyOpen = findOpenMenuOptions(doc);
    if (alreadyOpen.length > 0) {
      return {
        currentLabel,
        options: extractStructuredOpenMenuOptions(doc, currentLabel),
      };
    }

    return withStealthOverlay(doc, async () => {
      activateMenuItem(doc, trigger);
      const topItems = await waitForMenuOptions(doc, 420);
      const openPanels = findDistinctOpenMenuPanels(doc);
      if (openPanels.length >= 2) {
        const structured = extractStructuredOpenMenuOptions(doc, currentLabel);
        await closeOpenMenu(doc, trigger);
        return {
          currentLabel,
          options: structured,
        };
      }

      const primaryOptions: ModelPickerOptionInfo[] = topItems
        .filter((o) => !o.isSubmenu)
        .map((o) => ({
          ...o.info,
          selected: matchesCurrentModelLabel(o.info, currentLabel),
        }));

      // Also inspect any submenu (e.g. "Thinking level") silently so Workbench replicates both tiers
      const submenus = collectSubmenuTriggersFromOpenMenus(doc, topItems);
      const subOptions: ModelPickerOptionInfo[] = [];
      if (submenus.length > 0) {
        const topElSet = new Set<HTMLElement>();
        for (const t of topItems) {
          topElSet.add(t.el);
          topElSet.add(resolveInteractiveTarget(t.el));
        }
        for (const sub of submenus) {
          topElSet.add(sub.el);
          topElSet.add(resolveInteractiveTarget(sub.el));
        }
        for (const sub of submenus) {
          const childItems = await openSubmenuSafely(doc, sub.el, topElSet, {
            hoverTimeoutMs: 200,
            arrowTimeoutMs: 90,
            clickTimeoutMs: 220,
          });
          for (const child of childItems) {
            if (!child.isSubmenu) {
              subOptions.push({
                ...child.info,
                selected:
                  child.info.selected || matchesCurrentSubOptionLabel(child.info, currentLabel),
                submenuParent: sub.info.label,
              });
            }
          }
        }
      }

      await closeOpenMenu(doc, trigger);
      return {
        currentLabel,
        options: normalizeModelPickerHierarchy([...primaryOptions, ...subOptions], currentLabel),
      };
    });
  });
}

async function selectModelPickerOptionInner(
  doc: Document,
  platform: WebModelPlatform,
  targetLabel: string,
  submenuParent?: string,
): Promise<ModelPickerSnapshot> {
  const trigger = findModelPickerTrigger(doc, platform);
  if (!trigger) {
    const disabledTrigger = findModelPickerTrigger(doc, platform, { allowDisabled: true });
    if (disabledTrigger) {
      return {
        currentLabel: extractCleanText(disabledTrigger) || null,
        options: [],
        triggerDisabled: true,
        applied: false,
      };
    }
    return { currentLabel: null, options: [], applied: false };
  }

  const beforeLabel = extractCleanText(trigger);
  const normalizedTarget = targetLabel.trim().toLowerCase();
  const normalizedSubParent = submenuParent?.trim().toLowerCase();

  return withStealthOverlay(doc, async () => {
    let openedByUs = false;
    let openItems = findOpenMenuOptions(doc);
    if (openItems.length === 0) {
      activateMenuItem(doc, trigger);
      openedByUs = true;
      openItems = await waitForMenuOptions(doc, 460);
    }

    let primaryItems = getPrimaryPanelItems(doc, openItems);
    let clickedLabel: string | null = null;
    let effectConfirmed = false;
    let updatedSubOptions: ModelPickerOptionInfo[] = [];

    const clickAndConfirm = async (match: ParsedMenuItem): Promise<boolean> => {
      const wasSelected = Boolean(match.info.selected);
      const targetEl = activateMenuItem(doc, match.el);
      let eff = await waitForSelectionEffect(
        doc,
        platform,
        trigger,
        beforeLabel,
        targetEl,
        wasSelected,
        360,
      );
      // If item remained open, unchecked, and label didn't change, retry via keyboard Enter.
      if (!wasSelected && !eff.labelChanged && !eff.checkedNow && !eff.menuClosed && targetEl.isConnected) {
        activateMenuItemByKeyboard(doc, targetEl, 'Enter');
        eff = await waitForSelectionEffect(
          doc,
          platform,
          trigger,
          beforeLabel,
          targetEl,
          wasSelected,
          240,
        );
      }
      return wasSelected || eff.labelChanged || eff.checkedNow || eff.menuClosed;
    };

    if (normalizedSubParent) {
      const trySelectSubOption = async (preferClickFirst: boolean): Promise<boolean> => {
        let parentItem = findMatchingSubmenuParent(doc, primaryItems, normalizedSubParent);
        // If menu had already been open (possibly an unrelated overlay) and didn't contain our submenu trigger,
        // close it and open the model picker trigger cleanly.
        if (!parentItem && !openedByUs) {
          await closeOpenMenu(doc, trigger);
          await sleep(40);
          activateMenuItem(doc, trigger);
          openedByUs = true;
          openItems = await waitForMenuOptions(doc, 460);
          primaryItems = getPrimaryPanelItems(doc, openItems);
          parentItem = findMatchingSubmenuParent(doc, primaryItems, normalizedSubParent);
        }
        // Brief grace wait in case the submenu trigger footer hydrates one frame after primary model rows.
        if (!parentItem && primaryItems.length > 0) {
          const waitDeadline = Date.now() + 160;
          while (!parentItem && Date.now() <= waitDeadline) {
            await sleep(25);
            openItems = findOpenMenuOptions(doc);
            primaryItems = getPrimaryPanelItems(doc, openItems);
            parentItem = findMatchingSubmenuParent(doc, primaryItems, normalizedSubParent);
          }
        }

        if (parentItem) {
          // Only exclude primary-panel items so already-open submenu items in a second pane are NEVER filtered out.
          const primaryElSet = new Set<HTMLElement>();
          for (const t of primaryItems) {
            primaryElSet.add(t.el);
            primaryElSet.add(resolveInteractiveTarget(t.el));
          }
          primaryElSet.add(parentItem.el);
          primaryElSet.add(resolveInteractiveTarget(parentItem.el));

          const subItems = await openSubmenuSafely(doc, parentItem.el, primaryElSet, {
            hoverTimeoutMs: 380,
            arrowTimeoutMs: 160,
            clickTimeoutMs: 420,
            preferClickFirst,
          });
          const subMatch = findMatchingOption(subItems, normalizedTarget, false);
          if (subMatch) {
            clickedLabel = subMatch.info.label;
            effectConfirmed = await clickAndConfirm(subMatch);
          }
          if (subItems.length > 0) {
            updatedSubOptions = subItems
              .filter((i) => !i.isSubmenu)
              .map((i) => ({
                ...i.info,
                submenuParent: parentItem!.info.label,
                selected:
                  effectConfirmed && clickedLabel
                    ? i.info.label === clickedLabel
                    : Boolean(i.info.selected),
              }));
          }
          return effectConfirmed;
        }

        // Fallback when page DOM renders the thinking-level item flat inside the primary pane
        const flatMatch = findMatchingOption(openItems, normalizedTarget, false);
        if (flatMatch) {
          clickedLabel = flatMatch.info.label;
          effectConfirmed = await clickAndConfirm(flatMatch);
          return effectConfirmed;
        }
        return false;
      };

      let succeeded = await trySelectSubOption(false);
      // One clean retry if submenu failed to open/activate on attempt 1 (e.g. parent animation or collapsed menu)
      if (!succeeded && !effectConfirmed) {
        await closeOpenMenu(doc, trigger);
        await sleep(70);
        const retryTrigger = findModelPickerTrigger(doc, platform);
        if (retryTrigger) {
          activateMenuItem(doc, retryTrigger);
          openedByUs = true;
          openItems = await waitForMenuOptions(doc, 460);
          await sleep(110);
          openItems = findOpenMenuOptions(doc);
          primaryItems = getPrimaryPanelItems(doc, openItems);
          clickedLabel = null;
          succeeded = await trySelectSubOption(true);
        }
      }
      effectConfirmed = succeeded;
    } else {
      let match = findMatchingOption(primaryItems, normalizedTarget, true);
      if (!match && !openedByUs) {
        await closeOpenMenu(doc, trigger);
        await sleep(40);
        activateMenuItem(doc, trigger);
        openedByUs = true;
        openItems = await waitForMenuOptions(doc, 460);
        primaryItems = getPrimaryPanelItems(doc, openItems);
        match = findMatchingOption(primaryItems, normalizedTarget, true);
      }

      if (match) {
        clickedLabel = match.info.label;
        effectConfirmed = await clickAndConfirm(match);
      }
    }

    await closeOpenMenu(doc, trigger);

    const freshTrigger = findModelPickerTrigger(doc, platform, { allowDisabled: true }) ?? trigger;
    const updatedLabel = extractCleanText(freshTrigger) || (effectConfirmed ? clickedLabel : null);
    const primaryOptions = primaryItems
      .filter((item) => !item.isSubmenu)
      .map((item) => ({
        ...item.info,
        selected: normalizedSubParent
          ? matchesCurrentModelLabel(item.info, updatedLabel)
          : Boolean(effectConfirmed && clickedLabel && item.info.label === clickedLabel),
      }));

    return {
      currentLabel: updatedLabel,
      options: normalizeModelPickerHierarchy(
        [...primaryOptions, ...updatedSubOptions],
        updatedLabel,
      ),
      applied: effectConfirmed && clickedLabel !== null,
      ...(isElementDisabled(freshTrigger) ? { triggerDisabled: true } : {}),
    };
  });
}

export function selectModelPickerOption(
  doc: Document,
  platform: WebModelPlatform,
  targetLabel: string,
  submenuParent?: string,
): Promise<ModelPickerSnapshot> {
  if (platform === 'aistudio') {
    return Promise.resolve({
      ...readAIStudioRunSettingsModelSnapshot(doc),
      applied: false,
    });
  }
  return runSerializedMenuOp(doc, () =>
    selectModelPickerOptionInner(doc, platform, targetLabel, submenuParent),
  );
}

/**
 * Ensures the host page's model selector matches a persisted selection (primary model +
 * optional thinking-level submenu option). Safe to call on initialization or right before
 * sending each turn; returns `applied: false` if the page trigger is unavailable or disabled.
 */
export function ensureModelSelectionApplied(
  doc: Document,
  platform: WebModelPlatform,
  selection: PersistedModelSelection,
): Promise<ModelPickerSnapshot> {
  if (platform === 'aistudio') {
    return Promise.resolve({
      ...readAIStudioRunSettingsModelSnapshot(doc),
      applied: false,
    });
  }
  return runSerializedMenuOp(doc, async () => {
    const currentSnap = readModelPickerSnapshot(doc, platform);
    if (currentSnap.triggerDisabled) {
      return { ...currentSnap, applied: false };
    }
    if (
      doesModelLabelMatchSelection(currentSnap.currentLabel, selection, currentSnap.options, {
        trustOptionSelection: currentSnap.options.length > 0,
      })
    ) {
      return { ...currentSnap, applied: true };
    }

    const trigger = findModelPickerTrigger(doc, platform);
    if (!trigger) {
      return { ...currentSnap, applied: false };
    }

    let latestSnap: ModelPickerSnapshot = currentSnap;
    let primaryApplied = false;
    let subNeeded = false;
    let subApplied = false;
    const primaryBaseLabel =
      splitModelDisplayLabel(selection.currentLabel, latestSnap.options, selection.submenuLabel)
        .modelName || selection.currentLabel;
    const primaryTarget = selection.primaryLabel || primaryBaseLabel || selection.currentLabel;

    // 1. Apply primary model if current label doesn't already match the desired primary
    const primaryAlreadyMatched = doesModelLabelMatchSelection(
      latestSnap.currentLabel,
      {
        currentLabel: primaryBaseLabel,
        ...(selection.primaryLabel ? { primaryLabel: selection.primaryLabel } : {}),
      },
      latestSnap.options,
    );
    if (!primaryAlreadyMatched && primaryTarget) {
      const res = await selectModelPickerOptionInner(doc, platform, primaryTarget);
      latestSnap = res;
      if (res.applied) primaryApplied = true;
      if (res.triggerDisabled) {
        return { ...latestSnap, applied: false };
      }
    }

    // 2. Apply submenu option (e.g. Thinking level: Low / Medium / High) if needed
    if (
      selection.submenuParent &&
      selection.submenuLabel &&
      !matchesCurrentSubOptionLabel(
        { label: selection.submenuLabel, selected: false },
        latestSnap.currentLabel,
      )
    ) {
      subNeeded = true;
      const subRes = await selectModelPickerOptionInner(
        doc,
        platform,
        selection.submenuLabel,
        selection.submenuParent,
      );
      latestSnap = {
        ...subRes,
        options: subRes.options.length > 0 ? subRes.options : latestSnap.options,
      };
      if (subRes.applied) subApplied = true;
    }

    const finalMatched = doesModelLabelMatchSelection(
      latestSnap.currentLabel,
      selection,
      latestSnap.options,
      { trustOptionSelection: latestSnap.options.length > 0 },
    );
    return {
      ...latestSnap,
      applied: subNeeded ? subApplied || finalMatched : primaryApplied || finalMatched,
    };
  });
}
