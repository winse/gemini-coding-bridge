import { ModelPickerOptionInfo, ModelPickerSnapshot } from '../runtime-messages';
import { WebModelPlatform } from '../storage/preferences';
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
  'chevron_right',
  'check',
  'check_circle',
  'done',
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
  'button.mat-mdc-menu-item',
  '.mat-mdc-menu-content button',
  '[role="menuitemradio"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitem"]',
  '[role="option"]',
  'mat-option',
].join(', ');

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
    if (tag === 'mat-icon' || tag === 'svg' || elem.getAttribute('aria-hidden') === 'true') {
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

function isUsableElement(el: HTMLElement): boolean {
  if (isInsideGcbUi(el)) return false;
  if (el.hasAttribute('disabled') || el.getAttribute('aria-disabled') === 'true') return false;
  if (el.hidden) return false;
  return true;
}

function looksLikeExcludedTrigger(label: string): boolean {
  const lower = label.toLowerCase();
  if (!lower || lower.length > 48) return true;
  return EXCLUDED_TRIGGER_KEYWORDS.some((kw) => lower === kw || lower.startsWith(`${kw} `));
}

export function findModelPickerTrigger(
  doc: Document,
  platform: WebModelPlatform,
): HTMLElement | null {
  const selectors =
    platform === 'aistudio' ? AISTUDIO_MODEL_TRIGGER_SELECTORS : GEMINI_MODEL_TRIGGER_SELECTORS;

  for (const sel of selectors) {
    const matches = Array.from(doc.querySelectorAll<HTMLElement>(sel));
    for (const candidate of matches) {
      if (!isUsableElement(candidate)) continue;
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
      if (!isUsableElement(btn)) continue;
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

function isSubmenuTrigger(el: HTMLElement): boolean {
  if (el.classList.contains('mat-mdc-menu-item-submenu-trigger')) return true;
  if (el.getAttribute('aria-haspopup') === 'menu') return true;
  if (el.querySelector('svg.mat-mdc-menu-submenu-icon, .mat-mdc-menu-submenu-icon')) return true;
  const icons = Array.from(el.querySelectorAll('mat-icon')).map((i) =>
    `${i.getAttribute('fonticon') ?? ''} ${i.textContent ?? ''}`.toLowerCase(),
  );
  return icons.some((t) => t.includes('arrow_right') || t.includes('chevron_right'));
}

function hasCheckmarkIndicator(el: HTMLElement): boolean {
  if (
    el.getAttribute('aria-checked') === 'true' ||
    el.getAttribute('aria-selected') === 'true' ||
    el.classList.contains('selected') ||
    el.classList.contains('is-selected') ||
    el.classList.contains('mdc-list-item--selected')
  ) {
    return true;
  }
  const icons = Array.from(el.querySelectorAll('mat-icon'));
  for (const icon of icons) {
    const token = `${icon.getAttribute('fonticon') ?? ''} ${icon.textContent ?? ''}`
      .trim()
      .toLowerCase();
    if (token === 'check' || token === 'done' || token === 'check_circle') {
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
    const panes = Array.from(doc.querySelectorAll<HTMLElement>(paneSel));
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

  const fallbackRoot = doc.querySelector<HTMLElement>('bard-mode-switcher, [role="listbox"]');
  return fallbackRoot ? collectMenuItemsFromRoot(fallbackRoot, undefined, excludeEls) : [];
}

function matchesCurrentModelLabel(info: ModelPickerOptionInfo, currentLabel: string | null): boolean {
  if (info.selected) return true;
  if (!currentLabel) return false;
  const cur = currentLabel.trim().toLowerCase();
  const lbl = info.label.trim().toLowerCase();
  const desc = (info.description ?? '').trim().toLowerCase();
  if (lbl === cur || desc === cur) return true;
  // e.g. trigger shows "Neon" or "Neon High" while subtitle says "4 Neon"
  const curFirstWord = cur.split(/\s+/)[0] ?? '';
  if (curFirstWord.length >= 3 && (desc.includes(curFirstWord) || lbl.includes(curFirstWord))) {
    return true;
  }
  return false;
}

export function readModelPickerSnapshot(
  doc: Document,
  platform: WebModelPlatform,
): ModelPickerSnapshot {
  const trigger = findModelPickerTrigger(doc, platform);
  const currentLabel = trigger ? extractCleanText(trigger) || null : null;
  const openOptions = findOpenMenuOptions(doc)
    .filter((item) => !item.isSubmenu)
    .map((o) => ({
      ...o.info,
      selected: matchesCurrentModelLabel(o.info, currentLabel),
    }));
  return {
    currentLabel,
    options: openOptions,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

async function withStealthOverlay<T>(doc: Document, fn: () => Promise<T>): Promise<T> {
  let styleEl = doc.getElementById(STEALTH_STYLE_ID) as HTMLStyleElement | null;
  const created = !styleEl;
  if (!styleEl) {
    styleEl = doc.createElement('style');
    styleEl.id = STEALTH_STYLE_ID;
    styleEl.textContent = `
      .cdk-overlay-container,
      .cdk-overlay-backdrop,
      .cdk-overlay-pane {
        opacity: 0 !important;
        pointer-events: none !important;
        transition: none !important;
        animation: none !important;
      }
    `;
    (doc.head || doc.documentElement).appendChild(styleEl);
  }
  try {
    return await fn();
  } finally {
    if (created && styleEl) {
      await sleep(30);
      styleEl.remove();
    }
  }
}

async function closeOpenMenu(doc: Document, trigger: HTMLElement): Promise<void> {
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
    if (findOpenMenuOptions(doc).length === 0) return;
    if (attempt === 1 && trigger.getAttribute('aria-expanded') === 'true') {
      trigger.click();
      await sleep(25);
    }
  }
}

export async function inspectModelPickerWithMenu(
  doc: Document,
  platform: WebModelPlatform,
): Promise<ModelPickerSnapshot> {
  const trigger = findModelPickerTrigger(doc, platform);
  if (!trigger) {
    return { currentLabel: null, options: [] };
  }
  const currentLabel = extractCleanText(trigger) || null;
  const alreadyOpen = findOpenMenuOptions(doc);
  if (alreadyOpen.length > 0) {
    return {
      currentLabel,
      options: alreadyOpen
        .filter((o) => !o.isSubmenu)
        .map((o) => ({
          ...o.info,
          selected: matchesCurrentModelLabel(o.info, currentLabel),
        })),
    };
  }

  return withStealthOverlay(doc, async () => {
    trigger.click();
    const topItems = await waitForMenuOptions(doc, 400);
    const primaryOptions: ModelPickerOptionInfo[] = topItems
      .filter((o) => !o.isSubmenu)
      .map((o) => ({
        ...o.info,
        selected: matchesCurrentModelLabel(o.info, currentLabel),
      }));

    // Also inspect any submenu (e.g. "Thinking level") silently so Workbench can replicate it too
    const submenus = topItems.filter((o) => o.isSubmenu);
    const subOptions: ModelPickerOptionInfo[] = [];
    if (submenus.length > 0) {
      const topElSet = new Set(topItems.map((t) => t.el));
      for (const sub of submenus) {
        sub.el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        sub.el.click();
        const childItems = await waitForMenuOptions(doc, 260, topElSet);
        for (const child of childItems) {
          if (!child.isSubmenu) {
            subOptions.push({
              ...child.info,
              submenuParent: sub.info.label,
            });
          }
        }
      }
    }

    await closeOpenMenu(doc, trigger);
    return {
      currentLabel,
      options: [...primaryOptions, ...subOptions],
    };
  });
}

export async function selectModelPickerOption(
  doc: Document,
  platform: WebModelPlatform,
  targetLabel: string,
  submenuParent?: string,
): Promise<ModelPickerSnapshot> {
  const trigger = findModelPickerTrigger(doc, platform);
  if (!trigger) {
    return { currentLabel: null, options: [] };
  }

  const normalizedTarget = targetLabel.trim().toLowerCase();
  const normalizedSubParent = submenuParent?.trim().toLowerCase();

  return withStealthOverlay(doc, async () => {
    let topItems = findOpenMenuOptions(doc);
    if (topItems.length === 0) {
      trigger.click();
      topItems = await waitForMenuOptions(doc, 420);
    }

    let clickedLabel: string | null = null;
    if (normalizedSubParent) {
      const parentItem = topItems.find(
        (item) => item.info.label.trim().toLowerCase() === normalizedSubParent,
      );
      if (parentItem) {
        const topElSet = new Set(topItems.map((t) => t.el));
        parentItem.el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: true }));
        parentItem.el.click();
        const subItems = await waitForMenuOptions(doc, 320, topElSet);
        const subMatch =
          subItems.find((i) => i.info.label.trim().toLowerCase() === normalizedTarget) ??
          subItems.find((i) => i.info.label.trim().toLowerCase().includes(normalizedTarget));
        if (subMatch) {
          subMatch.el.click();
          clickedLabel = subMatch.info.label;
          await sleep(100);
        }
      }
    } else {
      const match =
        topItems.find(
          (item) => !item.isSubmenu && item.info.label.trim().toLowerCase() === normalizedTarget,
        ) ??
        topItems.find(
          (item) =>
            !item.isSubmenu &&
            (item.info.label.trim().toLowerCase().includes(normalizedTarget) ||
              (item.info.description ?? '').trim().toLowerCase().includes(normalizedTarget)),
        );

      if (match) {
        match.el.click();
        clickedLabel = match.info.label;
        await sleep(100);
      }
    }

    await closeOpenMenu(doc, trigger);

    const freshTrigger = findModelPickerTrigger(doc, platform) ?? trigger;
    const updatedLabel = extractCleanText(freshTrigger) || clickedLabel;
    const primaryOptions = topItems
      .filter((item) => !item.isSubmenu)
      .map((item) => ({
        ...item.info,
        selected: normalizedSubParent
          ? matchesCurrentModelLabel(item.info, updatedLabel)
          : Boolean(clickedLabel && item.info.label === clickedLabel),
      }));

    return {
      currentLabel: updatedLabel,
      options: primaryOptions,
    };
  });
}
