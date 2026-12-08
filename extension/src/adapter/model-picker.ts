import { ModelPickerOptionInfo, ModelPickerSnapshot } from '../runtime-messages';
import { WebModelPlatform } from '../storage/preferences';
import { isInsideGcbUi } from './selectors';

const ICON_LIGATURE_NOISE = new Set([
  'keyboard_arrow_down',
  'keyboard_arrow_up',
  'expand_more',
  'expand_less',
  'arrow_drop_down',
  'arrow_drop_up',
  'chevron_right',
  'check',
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

const OVERLAY_OPTION_SELECTORS = [
  '.cdk-overlay-container [role="menuitemradio"]',
  '.cdk-overlay-container [role="menuitem"]',
  '.cdk-overlay-container [role="option"]',
  '.cdk-overlay-container .mat-mdc-menu-content button',
  '.cdk-overlay-container mat-option',
  'bard-mode-switcher [role="menuitem"]',
  '[role="listbox"] [role="option"]',
];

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

function extractCleanText(el: HTMLElement): string {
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
  const joined = parts.join(' ').replace(/\s+/g, ' ').trim();
  if (joined) return joined;
  const aria = (el.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim();
  return aria;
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

  // Fallback for Gemini UI variants: button with dropdown chevron inside input area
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

function parseOptionElement(el: HTMLElement): ModelPickerOptionInfo | null {
  if (!isUsableElement(el)) return null;

  // Prefer explicit title/description sub-elements when present (Gemini's 2-line model menu items)
  const titleEl = el.querySelector<HTMLElement>(
    '.title, .mode-title, .model-name, [data-test-id*="title"], .gds-label-l, strong',
  );
  const descEl = el.querySelector<HTMLElement>(
    '.description, .mode-desc, .subtitle, [data-test-id*="desc"], .gds-body-s',
  );

  let label = titleEl ? extractCleanText(titleEl) : '';
  let description = descEl ? extractCleanText(descEl) : undefined;

  if (!label) {
    const rawLines = (el.textContent ?? '')
      .split(/\r?\n/)
      .map((s) => s.replace(/\s+/g, ' ').trim())
      .filter((s) => s && !ICON_LIGATURE_NOISE.has(s.toLowerCase()));
    label = rawLines[0] ?? extractCleanText(el);
    if (!description && rawLines.length > 1) {
      description = rawLines.slice(1).join(' · ').slice(0, 72);
    }
  }

  if (!label || label.length > 64) return null;

  const selected =
    el.getAttribute('aria-checked') === 'true' ||
    el.getAttribute('aria-selected') === 'true' ||
    el.classList.contains('selected') ||
    el.classList.contains('is-selected') ||
    el.classList.contains('mdc-list-item--selected');

  return {
    label,
    description: description && description !== label ? description : undefined,
    selected,
  };
}

function findOpenMenuOptions(doc: Document): Array<{ el: HTMLElement; info: ModelPickerOptionInfo }> {
  const seen = new Set<HTMLElement>();
  const results: Array<{ el: HTMLElement; info: ModelPickerOptionInfo }> = [];
  for (const sel of OVERLAY_OPTION_SELECTORS) {
    const nodes = Array.from(doc.querySelectorAll<HTMLElement>(sel));
    for (const node of nodes) {
      if (seen.has(node)) continue;
      seen.add(node);
      const info = parseOptionElement(node);
      if (info) {
        results.push({ el: node, info });
      }
    }
    if (results.length > 0) break;
  }
  return results;
}

export function readModelPickerSnapshot(
  doc: Document,
  platform: WebModelPlatform,
): ModelPickerSnapshot {
  const trigger = findModelPickerTrigger(doc, platform);
  const currentLabel = trigger ? extractCleanText(trigger) || null : null;
  const openOptions = findOpenMenuOptions(doc).map((o) => o.info);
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
  timeoutMs = 360,
): Promise<Array<{ el: HTMLElement; info: ModelPickerOptionInfo }>> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    const found = findOpenMenuOptions(doc);
    if (found.length > 0) return found;
    await sleep(30);
  }
  return findOpenMenuOptions(doc);
}

function closeOpenMenu(doc: Document, trigger: HTMLElement): void {
  const backdrop = doc.querySelector<HTMLElement>('.cdk-overlay-backdrop');
  if (backdrop) {
    backdrop.click();
    return;
  }
  doc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  if (trigger.getAttribute('aria-expanded') === 'true') {
    trigger.click();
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
      options: alreadyOpen.map((o) => o.info),
    };
  }

  trigger.click();
  const options = await waitForMenuOptions(doc, 380);
  const mapped = options.map((o) => ({
    ...o.info,
    selected:
      o.info.selected ||
      Boolean(currentLabel && o.info.label.toLowerCase() === currentLabel.toLowerCase()),
  }));
  if (options.length > 0 || trigger.getAttribute('aria-expanded') === 'true') {
    closeOpenMenu(doc, trigger);
  }
  return {
    currentLabel,
    options: mapped,
  };
}

export async function selectModelPickerOption(
  doc: Document,
  platform: WebModelPlatform,
  targetLabel: string,
): Promise<ModelPickerSnapshot> {
  const trigger = findModelPickerTrigger(doc, platform);
  if (!trigger) {
    return { currentLabel: null, options: [] };
  }

  const normalizedTarget = targetLabel.trim().toLowerCase();
  let items = findOpenMenuOptions(doc);
  if (items.length === 0) {
    trigger.click();
    items = await waitForMenuOptions(doc, 420);
  }

  const match =
    items.find((item) => item.info.label.trim().toLowerCase() === normalizedTarget) ??
    items.find((item) => item.info.label.trim().toLowerCase().includes(normalizedTarget));

  if (match) {
    match.el.click();
    await sleep(120);
  } else if (items.length > 0 || trigger.getAttribute('aria-expanded') === 'true') {
    closeOpenMenu(doc, trigger);
  }

  const freshTrigger = findModelPickerTrigger(doc, platform) ?? trigger;
  const updatedLabel = extractCleanText(freshTrigger) || (match ? match.info.label : null);
  return {
    currentLabel: updatedLabel,
    options: items.map((item) => ({
      ...item.info,
      selected: Boolean(
        updatedLabel && item.info.label.trim().toLowerCase() === updatedLabel.trim().toLowerCase(),
      ),
    })),
  };
}
