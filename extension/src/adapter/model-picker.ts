import { ModelPickerOptionInfo, ModelPickerSnapshot } from '../runtime-messages';
import { PersistedModelSelection, WebModelPlatform } from '../storage/preferences';
import { isInsideGcbUi } from './selectors';

const STEALTH_STYLE_ID = 'gcb-stealth-model-overlay-style';

const ICON_LIGATURE_NOISE = new Set([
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

const EXCLUDED_MENU_BUTTON_RE =
  /^(?:close|dismiss|cancel|back|done|ok|help|learn more|info|upgrade|关闭菜单|取消|返回|了解更多|帮助|升级)$/i;

const EXCLUDED_TRIGGER_KEYWORDS = [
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

function isIconFontElement(el: HTMLElement): boolean {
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

function collectLeafTexts(el: HTMLElement): string[] {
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

function extractCleanText(el: HTMLElement): string {
  const joined = collectLeafTexts(el).join(' ').replace(/\s+/g, ' ').trim();
  if (joined) return joined;
  return (el.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim();
}

function isElementDisabled(el: HTMLElement): boolean {
  return (
    el.hasAttribute('disabled') ||
    el.getAttribute('aria-disabled') === 'true' ||
    el.classList.contains('mat-mdc-menu-item-disabled') ||
    el.classList.contains('mdc-list-item--disabled')
  );
}

/**
 * Checks whether an overlay/menu element is hidden or exiting without inspecting `opacity`,
 * because `withStealthOverlay` intentionally forces `opacity: 0` on open overlay panes.
 */
function isHiddenForMenu(el: HTMLElement): boolean {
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

function isUsableElement(el: HTMLElement, allowDisabled = false): boolean {
  if (isInsideGcbUi(el)) return false;
  if (!allowDisabled && isElementDisabled(el)) return false;
  if (isHiddenForMenu(el)) return false;
  return true;
}

function resolveInteractiveTarget(el: HTMLElement): HTMLElement {
  const tag = el.tagName.toLowerCase();
  if (tag === 'button' || tag === 'a' || tag === 'input') return el;
  const inner = el.querySelector<HTMLElement>(
    'button:not([disabled]), [aria-haspopup]:not([aria-disabled="true"]), input[type="radio"]:not([disabled]), [role="menuitemradio"]:not([aria-disabled="true"]), [role="option"]:not([aria-disabled="true"]), [role="button"]:not([aria-disabled="true"])',
  );
  if (inner && isUsableElement(inner)) return inner;
  return el;
}

function looksLikeExcludedTrigger(label: string): boolean {
  const lower = label.toLowerCase();
  if (!lower || lower.length > 48) return true;
  return EXCLUDED_TRIGGER_KEYWORDS.some((kw) => lower === kw || lower.startsWith(`${kw} `));
}

export function findModelPickerTrigger(
  doc: Document,
  platform: WebModelPlatform,
  opts?: { allowDisabled?: boolean },
): HTMLElement | null {
  const allowDisabled = Boolean(opts?.allowDisabled);
  const selectors =
    platform === 'aistudio' ? AISTUDIO_MODEL_TRIGGER_SELECTORS : GEMINI_MODEL_TRIGGER_SELECTORS;

  for (const sel of selectors) {
    const matches = Array.from(doc.querySelectorAll<HTMLElement>(sel));
    for (const candidate of matches) {
      if (!isUsableElement(candidate, allowDisabled)) continue;
      const label = extractCleanText(candidate);
      if (label && !looksLikeExcludedTrigger(label)) {
        return candidate;
      }
    }
  }

  if (platform === 'gemini') {
    const inputRoot =
      doc.querySelector<HTMLElement>('input-area-v2, .input-area-container, form') ?? doc.body;
    const buttons = Array.from(inputRoot.querySelectorAll<HTMLElement>('button, [role="button"]'));
    for (const btn of buttons) {
      if (!isUsableElement(btn, allowDisabled)) continue;
      const hasChevron = Boolean(
        btn.querySelector('mat-icon, svg') &&
          (btn.getAttribute('aria-haspopup') ||
            /arrow_drop_down|keyboard_arrow_down|expand_more/i.test(btn.textContent ?? '')),
      );
      if (!hasChevron) continue;
      const label = extractCleanText(btn);
      if (label && !looksLikeExcludedTrigger(label)) {
        return btn;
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

const THINKING_LEVEL_TRIGGER_RE =
  /^(?:thinking\s*level|reasoning\s*(?:effort|level)|思考等级|思考强度|思考深度|思考级别|思考程度|推理等级|推理强度|推理深度|推理级别)(?:$|[\s:：·•\-–—|/(])/i;

const KNOWN_THINKING_LEVEL_LABELS = new Set([
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'extra high',
  'max',
  '关闭',
  '极低',
  '低',
  '中',
  '高',
  '超高',
]);

const CJK_THINKING_LEVEL_LABELS = new Set(['关闭', '极低', '低', '中', '高', '超高']);

export interface ModelDisplayLabelParts {
  modelName: string;
  thinkingLevel: string | null;
}

const VERSIONED_MODEL_DESC_RE =
  /^(?:Gemini\s+)?\d+(?:\.\d+)*\s+([A-Z][A-Za-z0-9._-]*(?:\s+[A-Z][A-Za-z0-9._-]*)?)$/;

const AUTO_MODEL_LABEL_RE = /^(?:auto|自动)$/i;

export function isAutoModelLabel(label: string | null | undefined): boolean {
  return AUTO_MODEL_LABEL_RE.test((label ?? '').replace(/\s+/g, ' ').trim());
}

/**
 * Extracts the concise model name for display on the pill trigger from a menu option.
 * For Gemini's task-oriented menu titles whose subtitle holds the actual model name
 * (e.g. `label: "Deeper analysis", description: "4 Neon"` -> `"Neon"`,
 * `label: "Code and complex work", description: "4 Carbon"` -> `"Carbon"`),
 * this returns the concise model name while preserving labels like `"Auto"`, `"Fast"`,
 * or `"Gemini 2.5 Pro"`.
 */
export function extractModelShortNameFromOption(
  opt: Pick<ModelPickerOptionInfo, 'label' | 'description'>,
): string {
  const label = (opt.label ?? '').replace(/\s+/g, ' ').trim();
  const desc = (opt.description ?? '').replace(/\s+/g, ' ').trim();
  if (!desc) return label;
  const m = desc.match(VERSIONED_MODEL_DESC_RE);
  if (m?.[1]) {
    const candidate = m[1].trim();
    if (candidate) {
      const labelContainsCandidate = new RegExp(
        `(?:^|[\\s·•\\-/|()])${escapeRegExp(candidate)}(?:$|[\\s·•\\-/|()])`,
        'i',
      ).test(label);
      if (!labelContainsCandidate) {
        return candidate;
      }
    }
  }
  return label;
}

export function formatModelDisplayLabel(parts: ModelDisplayLabelParts): string {
  const name = parts.modelName.replace(/\s+/g, ' ').trim();
  const level = (parts.thinkingLevel ?? '').replace(/\s+/g, ' ').trim();
  if (!name) return level;
  if (!level) return name;
  return `${name} ${level}`;
}

/**
 * Resolves a model label into canonical display parts (`modelName` + optional `thinkingLevel`),
 * always preferring the actual model name over task-oriented menu titles
 * (e.g. `"Deeper analysis High"` -> `{ modelName: "Neon", thinkingLevel: "High" }`,
 * `"Code and complex work High"` -> `{ modelName: "Carbon", thinkingLevel: "High" }`).
 */
export function resolveModelDisplayLabel(
  rawLabel: string | null | undefined,
  options: readonly ModelPickerOptionInfo[] = [],
  hintSubmenuLabel?: string | null,
): ModelDisplayLabelParts {
  const parts = splitModelDisplayLabel(rawLabel, options, hintSubmenuLabel);
  const rawTrimmed = (rawLabel ?? '').replace(/\s+/g, ' ').trim();
  const baseLower = parts.modelName.toLowerCase();
  const rawLower = rawTrimmed.toLowerCase();
  if (!baseLower && !rawLower) {
    return parts;
  }
  const matchedPrimary = options.find((o) => {
    if (o.submenuParent) return false;
    const optLabel = o.label.replace(/\s+/g, ' ').trim().toLowerCase();
    const optDesc = (o.description ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
    return (
      (baseLower && (optLabel === baseLower || (optDesc && optDesc === baseLower))) ||
      (rawLower && (optLabel === rawLower || (optDesc && optDesc === rawLower)))
    );
  });
  if (!matchedPrimary) {
    return parts;
  }
  const shortName = extractModelShortNameFromOption(matchedPrimary);
  const isTaskMenuTitle =
    Boolean(shortName) &&
    shortName.toLowerCase() !== matchedPrimary.label.replace(/\s+/g, ' ').trim().toLowerCase() &&
    (baseLower === matchedPrimary.label.replace(/\s+/g, ' ').trim().toLowerCase() ||
      rawLower === matchedPrimary.label.replace(/\s+/g, ' ').trim().toLowerCase());
  const cleanHint = (hintSubmenuLabel ?? '').replace(/\s+/g, ' ').trim() || null;
  const resolvedLevel = isAutoModelLabel(shortName)
    ? null
    : (parts.thinkingLevel ?? (isTaskMenuTitle ? cleanHint : null));
  return {
    modelName: shortName || parts.modelName,
    thinkingLevel: resolvedLevel,
  };
}

/**
 * Splits a combined model trigger label (e.g. `"Neon High"`, `"2.5 Pro Extra high"`, `"Neon 高"`)
 * into its primary model name and trailing thinking-level token so Workbench can match Gemini's
 * two-tone pill typography (medium primary model name + muted regular thinking level).
 */
export function splitModelDisplayLabel(
  rawLabel: string | null | undefined,
  options: readonly ModelPickerOptionInfo[] = [],
  hintSubmenuLabel?: string | null,
): ModelDisplayLabelParts {
  const trimmed = (rawLabel ?? '').replace(/\s+/g, ' ').trim();
  if (!trimmed) {
    return { modelName: '', thinkingLevel: null };
  }

  const candidateMap = new Map<string, string>();
  const addCandidate = (token: string | null | undefined) => {
    const clean = (token ?? '').replace(/\s+/g, ' ').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (!candidateMap.has(key)) {
      candidateMap.set(key, clean);
    }
  };
  for (const opt of options) {
    if (opt.submenuParent) {
      addCandidate(opt.label);
    }
  }
  addCandidate(hintSubmenuLabel);
  for (const known of KNOWN_THINKING_LEVEL_LABELS) {
    addCandidate(known);
  }

  // Match longest candidate first so "Extra high" wins over "High" and "超高" wins over "高"
  const candidates = Array.from(candidateMap.values()).sort((a, b) => b.length - a.length);

  for (const cand of candidates) {
    const escaped = escapeRegExp(cand);
    const isCjk = /[\u4e00-\u9fff]/.test(cand);
    if (isCjk) {
      const spacedMatch = trimmed.match(
        new RegExp(`^(.+?)\\s*(?:[·•\\-–—/|]\\s*|\\s+)(${escaped})$`),
      );
      if (spacedMatch?.[1] && spacedMatch[2]) {
        const base = spacedMatch[1].trim();
        if (base) return { modelName: base, thinkingLevel: spacedMatch[2] };
      }
      // For compact CJK suffixes without spaces (e.g. "Neon高" or "Neon超高"), avoid splitting
      // ordinary Chinese words like "运行中" on a single-character suffix.
      const compactRe =
        cand.length >= 2
          ? new RegExp(`^(.+?)(${escaped})$`)
          : new RegExp(`^(.*[A-Za-z0-9)])(${escaped})$`);
      const compactMatch = trimmed.match(compactRe);
      if (compactMatch?.[1] && compactMatch[2]) {
        const base = compactMatch[1].trim();
        if (base) return { modelName: base, thinkingLevel: compactMatch[2] };
      }
      continue;
    }

    const latinMatch = trimmed.match(
      new RegExp(`^(.+?)(?:\\s*[·•\\-–—/|]\\s*|\\s+)(${escaped})$`, 'i'),
    );
    if (latinMatch?.[1] && latinMatch[2]) {
      const base = latinMatch[1].trim();
      if (base) return { modelName: base, thinkingLevel: latinMatch[2] };
    }
  }

  return { modelName: trimmed, thinkingLevel: null };
}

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

function findOpenMenuOptions(doc: Document, excludeEls?: Set<HTMLElement>): ParsedMenuItem[] {
  for (const paneSel of OVERLAY_PANE_SELECTORS) {
    const panes = Array.from(doc.querySelectorAll<HTMLElement>(paneSel)).filter(
      (pane) => !isInsideGcbUi(pane) && !isHiddenForMenu(pane),
    );
    const collected: ParsedMenuItem[] = [];
    const seen = new Set<HTMLElement>();
    for (const pane of panes) {
      const items = collectMenuItemsFromRoot(pane, undefined, excludeEls);
      for (const item of items) {
        if (!seen.has(item.el)) {
          seen.add(item.el);
          collected.push(item);
        }
      }
    }
    if (collected.length > 0) return collected;
  }

  // Fallback for menus rendered outside `.cdk-overlay-container` (e.g. Popover API or standalone role="menu")
  const externalRoots: HTMLElement[] = Array.from(
    doc.querySelectorAll<HTMLElement>(
      '[role="menu"], [role="listbox"], .mat-mdc-menu-panel, bard-mode-switcher',
    ),
  );
  try {
    for (const pop of Array.from(doc.querySelectorAll<HTMLElement>('[popover]:popover-open'))) {
      if (!externalRoots.includes(pop)) externalRoots.push(pop);
    }
  } catch {
    // `:popover-open` is unsupported in jsdom and older browsers
  }

  const collected: ParsedMenuItem[] = [];
  const seen = new Set<HTMLElement>();
  for (const root of externalRoots) {
    if (isInsideGcbUi(root) || isHiddenForMenu(root)) continue;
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

function matchesCurrentModelLabel(info: ModelPickerOptionInfo, currentLabel: string | null): boolean {
  if (info.selected) return true;
  if (!currentLabel) return false;
  const cur = currentLabel.trim().toLowerCase();
  const lbl = info.label.trim().toLowerCase();
  const desc = (info.description ?? '').trim().toLowerCase();
  const shortName = extractModelShortNameFromOption(info).trim().toLowerCase();
  if (lbl === cur || desc === cur || (shortName && shortName === cur)) return true;
  const curBase = splitModelDisplayLabel(currentLabel).modelName.trim().toLowerCase();
  if (curBase && (curBase === lbl || curBase === desc || (shortName && curBase === shortName))) {
    return true;
  }
  // e.g. trigger shows "Neon" or "Neon High" while subtitle says "4 Neon"
  const curFirstWord = cur.split(/\s+/)[0] ?? '';
  if (curFirstWord.length >= 3 && (desc.includes(curFirstWord) || lbl.includes(curFirstWord))) {
    return true;
  }
  return false;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function matchesCurrentSubOptionLabel(
  info: Pick<ModelPickerOptionInfo, 'label' | 'selected'>,
  currentLabel: string | null,
): boolean {
  if (!currentLabel) return Boolean(info.selected);
  const cur = currentLabel.trim().toLowerCase();
  const lbl = info.label.trim().toLowerCase();
  if (!cur || !lbl) return Boolean(info.selected);
  if (cur === lbl) return true;
  if (/[\u4e00-\u9fff]/.test(lbl)) {
    return cur.endsWith(lbl) || cur.includes(` ${lbl}`);
  }
  const re = new RegExp(`(?:^|[\\s·•\\-/|()])${escapeRegExp(lbl)}(?:$|[\\s·•\\-/|()])`, 'i');
  return re.test(cur);
}

/**
 * Ensures model picker options maintain a clean two-tier hierarchy (`primary` vs `submenuParent`)
 * even when the underlying page DOM briefly exposes both panes simultaneously or flattens
 * thinking-level options (`Low` / `Medium` / `High`) alongside primary models.
 */
export function normalizeModelPickerHierarchy(
  rawOptions: readonly ModelPickerOptionInfo[],
  currentLabel: string | null,
  opts?: { syncSelectionFromLabel?: boolean },
): ModelPickerOptionInfo[] {
  const deduped: ModelPickerOptionInfo[] = [];
  const seen = new Set<string>();
  for (const raw of rawOptions) {
    const label = raw.label.trim();
    if (!label) continue;
    const subParent = raw.submenuParent?.trim() || undefined;
    const key = `${(subParent ?? '').toLowerCase()}::${label.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push({
      label,
      ...(raw.description ? { description: raw.description } : {}),
      selected: Boolean(raw.selected),
      ...(subParent ? { submenuParent: subParent } : {}),
    });
  }

  let normalized = deduped;
  const hasExplicitSub = deduped.some((o) => Boolean(o.submenuParent));
  if (!hasExplicitSub) {
    const levelCandidates = deduped.filter((o) =>
      KNOWN_THINKING_LEVEL_LABELS.has(o.label.trim().toLowerCase()),
    );
    const nonLevelCandidates = deduped.filter(
      (o) => !KNOWN_THINKING_LEVEL_LABELS.has(o.label.trim().toLowerCase()),
    );
    if (levelCandidates.length >= 2 && nonLevelCandidates.length >= 2) {
      const useChineseGroup = levelCandidates.every((o) =>
        CJK_THINKING_LEVEL_LABELS.has(o.label.trim().toLowerCase()),
      );
      const fallbackGroup = useChineseGroup ? '思考等级' : 'Thinking level';
      normalized = [
        ...nonLevelCandidates,
        ...levelCandidates.map((o) => ({
          ...o,
          submenuParent: fallbackGroup,
        })),
      ];
    }
  }

  // Reconcile `selected` flags for submenu groups from `currentLabel` when requested or absent
  const subGroupNames = new Set(
    normalized.map((o) => o.submenuParent).filter((p): p is string => Boolean(p)),
  );
  for (const groupName of subGroupNames) {
    const groupItems = normalized.filter((o) => o.submenuParent === groupName);
    const labelMatched = groupItems.filter((o) =>
      matchesCurrentSubOptionLabel({ label: o.label, selected: false }, currentLabel),
    );
    const hasExistingCheck = groupItems.some((o) => o.selected);
    let winningMatch: ModelPickerOptionInfo | undefined;
    if (labelMatched.length === 1) {
      winningMatch = labelMatched[0];
    } else if (labelMatched.length > 1) {
      const sorted = [...labelMatched].sort((a, b) => b.label.length - a.label.length);
      if (sorted[0]!.label.length > sorted[1]!.label.length) {
        winningMatch = sorted[0];
      }
    }
    if (winningMatch && (opts?.syncSelectionFromLabel || !hasExistingCheck)) {
      const winner = winningMatch.label;
      normalized = normalized.map((o) =>
        o.submenuParent === groupName ? { ...o, selected: o.label === winner } : o,
      );
    }
  }

  if (opts?.syncSelectionFromLabel && currentLabel) {
    const primaries = normalized.filter((o) => !o.submenuParent);
    const matchedPrimaries = primaries.filter((o) =>
      matchesCurrentModelLabel({ ...o, selected: false }, currentLabel),
    );
    if (matchedPrimaries.length === 1) {
      const winner = matchedPrimaries[0]!.label;
      normalized = normalized.map((o) =>
        !o.submenuParent ? { ...o, selected: o.label === winner } : o,
      );
    }
  }

  return normalized;
}

function findDistinctOpenMenuPanels(doc: Document): HTMLElement[] {
  for (const sel of MENU_PANEL_SELECTORS) {
    const raw = Array.from(doc.querySelectorAll<HTMLElement>(sel)).filter(
      (panel) => !isInsideGcbUi(panel) && !isHiddenForMenu(panel),
    );
    if (raw.length === 0) continue;
    // Prefer innermost non-overlapping panels that actually contain menu items
    const nonEmpty = raw.filter((panel) => collectMenuItemsFromRoot(panel).length > 0);
    if (nonEmpty.length === 0) continue;
    const innermost = nonEmpty.filter(
      (panel) => !nonEmpty.some((other) => other !== panel && panel.contains(other)),
    );
    if (innermost.length > 0) return innermost;
  }
  const external = Array.from(
    doc.querySelectorAll<HTMLElement>('[role="menu"], [role="listbox"], .mat-mdc-menu-panel'),
  ).filter((panel) => !isInsideGcbUi(panel) && !isHiddenForMenu(panel));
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
    return await fn();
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
  return runSerializedMenuOp(doc, () =>
    selectModelPickerOptionInner(doc, platform, targetLabel, submenuParent),
  );
}

function normalizeLabelToken(label: string | null | undefined): string {
  return (label ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
}

export function doesModelLabelMatchSelection(
  currentLabel: string | null | undefined,
  selection: PersistedModelSelection,
  options: readonly ModelPickerOptionInfo[] = [],
  opts?: { trustOptionSelection?: boolean },
): boolean {
  const cur = normalizeLabelToken(currentLabel);
  if (!cur) return false;
  const targetCur = normalizeLabelToken(selection.currentLabel);
  const targetPrimary = normalizeLabelToken(selection.primaryLabel);
  const targetSub = normalizeLabelToken(selection.submenuLabel);

  if (targetSub) {
    const subMatchedByLabel = matchesCurrentSubOptionLabel(
      { label: selection.submenuLabel!, selected: false },
      currentLabel ?? null,
    );
    if (!subMatchedByLabel) {
      // Some models omit their default thinking level from the trigger label (e.g. "Neon" for "Medium").
      // When reading a fresh page snapshot whose submenu checkmark confirms the exact level and the label
      // does not show a conflicting level token, accept it as matched.
      const subMatchedByOption = Boolean(
        opts?.trustOptionSelection &&
          !splitModelDisplayLabel(currentLabel, options, selection.submenuLabel).thinkingLevel &&
          options.some(
            (o) =>
              Boolean(o.submenuParent) &&
              Boolean(o.selected) &&
              normalizeLabelToken(o.label) === targetSub &&
              (!selection.submenuParent ||
                normalizeLabelToken(o.submenuParent) === normalizeLabelToken(selection.submenuParent)),
          ),
      );
      if (!subMatchedByOption) return false;
    }
  }

  if (targetCur && cur === targetCur) return true;
  if (targetPrimary && cur === targetPrimary) return true;

  if (targetPrimary && options.length > 0) {
    const primaryOpt = options.find(
      (o) => !o.submenuParent && normalizeLabelToken(o.label) === targetPrimary,
    );
    if (primaryOpt && matchesCurrentModelLabel({ ...primaryOpt, selected: false }, currentLabel ?? null)) {
      return true;
    }
  }

  // Compare primary base label ignoring trailing thinking-level tokens (e.g. "Neon" vs "Neon High")
  if (targetCur) {
    const curBase = normalizeLabelToken(
      splitModelDisplayLabel(currentLabel, options, selection.submenuLabel).modelName,
    );
    const targetBase = normalizeLabelToken(
      splitModelDisplayLabel(selection.currentLabel, options, selection.submenuLabel).modelName,
    );
    if (curBase && targetBase && curBase === targetBase) {
      return true;
    }
    const curFirst = cur.split(/\s+/)[0] ?? '';
    const targetFirst = targetCur.split(/\s+/)[0] ?? '';
    if (targetSub && curFirst.length >= 3 && curFirst === targetFirst) {
      return true;
    }
  }

  return false;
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
    const primaryTarget = selection.primaryLabel || selection.currentLabel;
    const primaryBaseLabel =
      splitModelDisplayLabel(selection.currentLabel, latestSnap.options, selection.submenuLabel)
        .modelName || selection.currentLabel;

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
