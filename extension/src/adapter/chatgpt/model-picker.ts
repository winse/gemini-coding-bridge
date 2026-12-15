import { runWithTemporaryHostFocus } from '../../inpage/focus-guard';
import { ModelPickerOptionInfo, ModelPickerSnapshot } from '../../runtime-messages';
import { PersistedModelSelection } from '../../storage/preferences';
import { isElementVisible, isInsideGcbUi } from '../common/dom';
import {
  EXCLUDED_MENU_BUTTON_RE,
  extractCleanText,
  isHiddenForMenu,
  looksLikeExcludedTrigger,
} from '../common/model-picker-shared';
import { isInsideChatGptTurn } from './selectors';

export const CHATGPT_MODEL_TRIGGER_SELECTORS = [
  'button[data-testid="model-switcher-dropdown-button"]',
  '[data-testid="model-switcher-dropdown-button"]',
  'button[aria-label*="Model selector" i]',
  'button[aria-label*="模型选择器"]',
  'button[aria-label*="选择模型"]',
  'header button[aria-haspopup="menu"]',
  '[data-gcb-role="chatgpt-model-picker-trigger"]',
] as const;

const CHATGPT_RADIX_MENU_PANEL_SELECTORS = [
  '[data-radix-popper-content-wrapper] [role="menu"]',
  '[role="menu"][data-state="open"]',
  '[data-radix-menu-content]',
  '[role="menu"]',
  '[role="listbox"]',
].join(', ');

const CHATGPT_RADIX_MENU_ITEM_SELECTORS = [
  '[role="menuitem"]',
  '[role="menuitemradio"]',
  '[role="option"]',
  '[data-testid^="model-switcher-"]',
].join(', ');

const CHATGPT_SUBMENU_GROUP_RE =
  /^(?:more\s+models|legacy\s+models|other\s+models|更多模型|旧版模型|其他模型)$/i;

const CHATGPT_NON_MODEL_ITEM_RE =
  /^(?:temporary\s+chat|临时聊天|臨時對話|upgrade|升级|settings|设置|log\s*out|退出登录|share|分享|new\s+chat|新对话|switch\s+to\b)/i;

const STEALTH_RADIX_STYLE_ID = 'gcb-stealth-chatgpt-radix-menu-style';

function isElementDisabled(el: HTMLElement): boolean {
  return (
    (el as HTMLButtonElement).disabled === true ||
    el.getAttribute('aria-disabled') === 'true' ||
    el.hasAttribute('data-disabled')
  );
}

/**
 * Dispatches the full Pointer + Mouse + Click sequence required by React 18+ / Radix UI
 * `DropdownMenu.Trigger` and `DropdownMenu.Item` components.
 */
export function dispatchRadixPointerClick(el: HTMLElement): void {
  const doc = el.ownerDocument;
  const win = doc.defaultView;
  runWithTemporaryHostFocus(doc, () => {
    const PointerCtor =
      (win as (Window & { PointerEvent?: typeof PointerEvent }) | null)?.PointerEvent ??
      (typeof PointerEvent === 'function' ? PointerEvent : null);
    const MouseCtor = win?.MouseEvent ?? MouseEvent;

    if (PointerCtor) {
      el.dispatchEvent(
        new PointerCtor('pointerdown', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 1,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
        }),
      );
    }
    el.dispatchEvent(
      new MouseCtor('mousedown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
      }),
    );
    if (PointerCtor) {
      el.dispatchEvent(
        new PointerCtor('pointerup', {
          bubbles: true,
          cancelable: true,
          button: 0,
          buttons: 0,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
        }),
      );
    }
    el.dispatchEvent(
      new MouseCtor('mouseup', {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 0,
      }),
    );
    el.click();
  });
}

function dismissOpenRadixMenu(doc: Document, trigger: HTMLElement | null): void {
  const win = doc.defaultView;
  const KeyCtor = win?.KeyboardEvent ?? KeyboardEvent;
  const target = doc.querySelector<HTMLElement>(CHATGPT_RADIX_MENU_PANEL_SELECTORS) ?? trigger ?? doc.body;
  if (!target) return;
  runWithTemporaryHostFocus(doc, () => {
    target.dispatchEvent(
      new KeyCtor('keydown', {
        key: 'Escape',
        code: 'Escape',
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

export function findChatGptModelPickerTrigger(
  doc: Document,
  opts?: { allowDisabled?: boolean },
): HTMLElement | null {
  const allowDisabled = Boolean(opts?.allowDisabled);
  for (const sel of CHATGPT_MODEL_TRIGGER_SELECTORS) {
    const candidates = Array.from(doc.querySelectorAll<HTMLElement>(sel));
    for (const el of candidates) {
      if (isInsideGcbUi(el) || isInsideChatGptTurn(el)) continue;
      if (!isElementVisible(el)) continue;
      if (!allowDisabled && isElementDisabled(el)) continue;
      const label = extractCleanText(el);
      if (!label || looksLikeExcludedTrigger(label) || EXCLUDED_MENU_BUTTON_RE.test(label)) {
        continue;
      }
      return el;
    }
  }
  return null;
}

function parseMenuItemLabelAndDesc(item: HTMLElement): {
  label: string;
  description?: string;
} | null {
  const rawLines = Array.from(item.querySelectorAll<HTMLElement>('div, span, p, strong'))
    .filter((n) => n.childElementCount === 0 && !isHiddenForMenu(n))
    .map((n) => (n.textContent ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const deduped: string[] = [];
  for (const line of rawLines) {
    if (!deduped.includes(line)) deduped.push(line);
  }

  const label = (deduped[0] ?? extractCleanText(item)).replace(/\s+/g, ' ').trim();
  if (!label || label.length > 64 || CHATGPT_NON_MODEL_ITEM_RE.test(label)) {
    return null;
  }
  const description = deduped.length > 1 ? deduped.slice(1).join(' · ').slice(0, 120) : undefined;
  return { label, ...(description ? { description } : {}) };
}

function readOpenChatGptMenuOptions(
  doc: Document,
  currentLabel: string | null,
): {
  options: ModelPickerOptionInfo[];
  itemMap: Map<string, HTMLElement>;
  submenuTrigger: HTMLElement | null;
} {
  const options: ModelPickerOptionInfo[];
  options = [];
  const itemMap = new Map<string, HTMLElement>();
  let submenuTrigger: HTMLElement | null = null;

  const panels = Array.from(doc.querySelectorAll<HTMLElement>(CHATGPT_RADIX_MENU_PANEL_SELECTORS)).filter(
    (p) => !isInsideGcbUi(p) && !isHiddenForMenu(p),
  );
  const normCurrent = (currentLabel ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

  for (const panel of panels) {
    const items = Array.from(panel.querySelectorAll<HTMLElement>(CHATGPT_RADIX_MENU_ITEM_SELECTORS));
    for (const item of items) {
      if (isInsideGcbUi(item) || isHiddenForMenu(item)) continue;
      if (item.getAttribute('data-testid') === 'model-switcher-dropdown-button') continue;
      const parsed = parseMenuItemLabelAndDesc(item);
      if (!parsed) continue;
      if (
        CHATGPT_SUBMENU_GROUP_RE.test(parsed.label) ||
        item.getAttribute('aria-haspopup') === 'menu'
      ) {
        submenuTrigger = item;
        continue;
      }
      const key = parsed.label.toLowerCase();
      if (itemMap.has(key)) continue;
      itemMap.set(key, item);

      const ariaChecked = item.getAttribute('aria-checked') === 'true';
      const ariaSelected = item.getAttribute('aria-selected') === 'true';
      const hasCheckIcon = Boolean(
        item.querySelector('[data-testid*="check" i], svg[class*="check" i]'),
      );
      const labelMatches = Boolean(
        normCurrent && (normCurrent === key || normCurrent.startsWith(`${key} `) || key.startsWith(normCurrent)),
      );
      options.push({
        label: parsed.label,
        ...(parsed.description ? { description: parsed.description } : {}),
        selected: ariaChecked || ariaSelected || hasCheckIcon || labelMatches,
        ...(isElementDisabled(item) ? { disabled: true } : {}),
      });
    }
  }

  return { options, itemMap, submenuTrigger };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withStealthRadixMenu<T>(doc: Document, fn: () => Promise<T>): Promise<T> {
  let style = doc.getElementById(STEALTH_RADIX_STYLE_ID) as HTMLStyleElement | null;
  if (!style) {
    style = doc.createElement('style');
    style.id = STEALTH_RADIX_STYLE_ID;
    style.textContent =
      '[data-radix-popper-content-wrapper], [role="menu"][data-state="open"] { opacity: 0 !important; pointer-events: none !important; transition: none !important; }';
    (doc.head ?? doc.documentElement)?.appendChild(style);
  }
  return fn().finally(() => {
    style?.remove();
  });
}

export function readChatGptModelPickerSnapshot(doc: Document): ModelPickerSnapshot {
  const trigger = findChatGptModelPickerTrigger(doc, { allowDisabled: true });
  const currentLabel = trigger ? extractCleanText(trigger) || null : null;
  const triggerDisabled = trigger ? isElementDisabled(trigger) : undefined;
  const isStealth = Boolean(doc.getElementById(STEALTH_RADIX_STYLE_ID));
  const { options } = isStealth
    ? { options: [] as ModelPickerOptionInfo[] }
    : readOpenChatGptMenuOptions(doc, currentLabel);
  return {
    currentLabel,
    options,
    ...(triggerDisabled ? { triggerDisabled: true } : {}),
  };
}

export async function inspectChatGptModelPickerWithMenu(
  doc: Document,
): Promise<ModelPickerSnapshot> {
  const trigger = findChatGptModelPickerTrigger(doc);
  if (!trigger) {
    return readChatGptModelPickerSnapshot(doc);
  }
  const currentLabel = extractCleanText(trigger) || null;
  const existing = readOpenChatGptMenuOptions(doc, currentLabel);
  if (existing.options.length > 0) {
    return { currentLabel, options: existing.options };
  }

  return withStealthRadixMenu(doc, async () => {
    dispatchRadixPointerClick(trigger);
    let collected: ModelPickerOptionInfo[] = [];
    for (let i = 0; i < 8; i += 1) {
      await sleep(30);
      const read = readOpenChatGptMenuOptions(doc, currentLabel);
      if (read.options.length > 0) {
        collected = read.options;
        if (read.submenuTrigger) {
          dispatchRadixPointerClick(read.submenuTrigger);
          await sleep(45);
          const expanded = readOpenChatGptMenuOptions(doc, currentLabel);
          if (expanded.options.length >= collected.length) {
            collected = expanded.options;
          }
        }
        break;
      }
    }
    dismissOpenRadixMenu(doc, trigger);
    await sleep(20);
    const refreshedTrigger = findChatGptModelPickerTrigger(doc, { allowDisabled: true });
    return {
      currentLabel: (refreshedTrigger ? extractCleanText(refreshedTrigger) : currentLabel) || null,
      options: collected,
    };
  });
}

function matchTargetItem(
  itemMap: Map<string, HTMLElement>,
  targetLabel: string,
): HTMLElement | null {
  const norm = targetLabel.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!norm) return null;
  const exact = itemMap.get(norm);
  if (exact) return exact;
  for (const [k, el] of itemMap.entries()) {
    if (k.includes(norm) || norm.includes(k)) {
      return el;
    }
  }
  return null;
}

export async function selectChatGptModelPickerOption(
  doc: Document,
  targetLabel: string,
): Promise<ModelPickerSnapshot> {
  const trigger = findChatGptModelPickerTrigger(doc);
  if (!trigger) {
    return { ...readChatGptModelPickerSnapshot(doc), applied: false };
  }
  const initialLabel = extractCleanText(trigger) || null;

  return withStealthRadixMenu(doc, async () => {
    let openRead = readOpenChatGptMenuOptions(doc, initialLabel);
    if (openRead.options.length === 0) {
      dispatchRadixPointerClick(trigger);
      for (let i = 0; i < 8; i += 1) {
        await sleep(30);
        openRead = readOpenChatGptMenuOptions(doc, initialLabel);
        if (openRead.options.length > 0) break;
      }
    }

    let matched = matchTargetItem(openRead.itemMap, targetLabel);
    if (!matched && openRead.submenuTrigger) {
      dispatchRadixPointerClick(openRead.submenuTrigger);
      await sleep(50);
      openRead = readOpenChatGptMenuOptions(doc, initialLabel);
      matched = matchTargetItem(openRead.itemMap, targetLabel);
    }

    if (!matched || isElementDisabled(matched)) {
      dismissOpenRadixMenu(doc, trigger);
      await sleep(20);
      return {
        currentLabel: initialLabel,
        options: openRead.options,
        applied: false,
      };
    }

    dispatchRadixPointerClick(matched);
    await sleep(45);
    const updatedTrigger = findChatGptModelPickerTrigger(doc, { allowDisabled: true });
    const latestLabel =
      (updatedTrigger ? extractCleanText(updatedTrigger) : null) || targetLabel.trim();
    const updatedOptions = openRead.options.map((o) => ({
      ...o,
      selected: o.label.toLowerCase() === latestLabel.toLowerCase(),
    }));
    return {
      currentLabel: latestLabel,
      options: updatedOptions,
      applied: true,
    };
  });
}

export async function ensureChatGptModelSelectionApplied(
  doc: Document,
  selection: PersistedModelSelection,
): Promise<ModelPickerSnapshot> {
  const target = (selection.primaryLabel ?? selection.currentLabel ?? '').trim();
  const snap = readChatGptModelPickerSnapshot(doc);
  if (!target || snap.triggerDisabled) {
    return { ...snap, applied: false };
  }
  const curNorm = (snap.currentLabel ?? '').replace(/\s+/g, ' ').trim().toLowerCase();
  const targetNorm = target.replace(/\s+/g, ' ').trim().toLowerCase();
  if (curNorm && (curNorm === targetNorm || curNorm.includes(targetNorm))) {
    return { ...snap, applied: true };
  }
  return selectChatGptModelPickerOption(doc, target);
}
