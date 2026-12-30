import { runWithTemporaryHostFocus } from '../../inpage/focus-guard';
import { ModelPickerOptionInfo, ModelPickerSnapshot } from '../../runtime-messages';
import { PersistedModelSelection } from '../../storage/preferences';
import { isElementVisible, isInsideGcbUi } from '../common/dom';
import { matchesCurrentSubOptionLabel } from '../common/model-picker-labels';
import {
  EXCLUDED_MENU_BUTTON_RE,
  extractCleanText,
  isHiddenForMenu,
  looksLikeExcludedTrigger,
  THINKING_LEVEL_TRIGGER_RE,
} from '../common/model-picker-shared';
import { getActiveChatGptPageRoot } from './reader';
import { isInsideChatGptTurn } from './selectors';

const NON_MODEL_TRIGGER_BUTTON_RE =
  /\b(?:stop|voice|speech|dictate|dictation|microphone|audio|read\s+aloud|attach|upload|add\s+files|add\s+context|reasoning\s+effort|thinking\s+(?:level|effort)|effort|intensity)\b|停止|语音|語音|听写|聽寫|麦克风|上传|附件|添加文件|添加内容|选择推理强度|推理强度|思考强度|思考等级/i;

const CHATGPT_EFFORT_TRIGGER_LABEL_RE =
  /^(?:选择推理强度|推理强度|思考强度|思考等级|强度|添加文件.*|reasoning\s+effort|select\s+reasoning(?:\s+effort)?|thinking\s+(?:level|effort)|effort|intensity|pro)$/i;

export const CHATGPT_MODEL_TRIGGER_SELECTORS = [
  'button[data-testid="model-switcher-dropdown-button"]',
  '[data-testid="model-switcher-dropdown-button"]',
  'button[data-testid*="model-switcher" i]',
  'button[data-testid*="model-selector" i]',
  'button[aria-label*="选择 ChatGPT 模型"]',
  'button[aria-label*="Choose ChatGPT model" i]',
  'button[aria-label*="Select ChatGPT model" i]',
  'button[data-composer-navigation-target="reasoning"]',
  'button[aria-label*="Model selector" i]',
  'button[aria-label*="model" i][aria-haspopup]',
  'button[aria-label*="模型选择器"]',
  'button[aria-label*="选择模型"]',
  'button[aria-label*="模型"][aria-haspopup]',
  'form button[aria-haspopup="menu"]',
  'form button[aria-haspopup="listbox"]',
  'form button[aria-haspopup="dialog"]',
  '[data-gcb-role="chatgpt-model-picker-trigger"]',
] as const;

const AUTHORITATIVE_MODEL_TRIGGER_SELECTORS = new Set<string>([
  'button[data-testid="model-switcher-dropdown-button"]',
  '[data-testid="model-switcher-dropdown-button"]',
  'button[data-testid*="model-switcher" i]',
  'button[data-testid*="model-selector" i]',
  'button[aria-label*="选择 ChatGPT 模型"]',
  'button[aria-label*="Choose ChatGPT model" i]',
  'button[aria-label*="Select ChatGPT model" i]',
  'button[data-composer-navigation-target="reasoning"]',
  'button[aria-label*="Model selector" i]',
  'button[aria-label*="model" i][aria-haspopup]',
  'button[aria-label*="模型选择器"]',
  'button[aria-label*="选择模型"]',
  'button[aria-label*="模型"][aria-haspopup]',
  '[data-gcb-role="chatgpt-model-picker-trigger"]',
]);

const CHATGPT_MENU_PANEL_SELECTORS = [
  '[data-radix-popper-content-wrapper] [role="menu"]',
  '[data-radix-popper-content-wrapper] [role="listbox"]',
  '[data-radix-popper-content-wrapper] [role="dialog"]',
  '[data-radix-popper-content-wrapper]',
  '[data-floating-ui-portal]',
  '[data-radix-menu-content]',
  '[role="menu"][data-state="open"]',
  '[role="listbox"][data-state="open"]',
  '[role="dialog"][data-state="open"]',
  '[data-state="open"][data-side]',
  '[role="menu"]',
  '[role="listbox"]',
  '[popover]:popover-open',
].join(', ');

const CHATGPT_MENU_ITEM_SELECTORS = [
  '[role="menuitem"]',
  '[role="menuitemradio"]',
  '[role="menuitemcheckbox"]',
  '[role="option"]',
  '[data-radix-collection-item]',
  '[data-testid^="model-switcher-"]',
].join(', ');

const CHATGPT_INTERACTIVE_FALLBACK_SELECTORS = [
  'button',
  '[role="button"]',
  'li',
  '[tabindex="0"]',
  '[tabindex="-1"]',
  'a[href]',
].join(', ');

const CHATGPT_SUBMENU_GROUP_RE =
  /^(?:more\s+models|legacy\s+models|older\s+models|other\s+models|更多模型|旧版模型|较早模型|其他模型)$/i;

const CHATGPT_NON_MODEL_ITEM_RE =
  /^(?:choose\s+a?\s*model|select\s+a?\s*model|models?|选择模型|切换模型|选择推理强度|推理强度|思考强度|思考等级|强度|快速|重置为默认|重置|用量更高|用量更低|使用额度消耗更快|额度消耗更快|额度消耗|消耗更快|已锁定.*|已达到使用限额|置顶|重命名|复制链接|锁定|归档|删除|reset(?:\s+to\s+default)?|higher\s+usage|lower\s+usage|uses?\s+more(?:\s+usage)?|faster\s+usage|fast|reasoning\s+effort|thinking\s+(?:level|effort)|effort|intensity|pin|rename|copy\s+link|lock|archive|delete|temporary\s+chat|临时聊天|臨時對話|upgrade|升级|settings|设置|log\s*out|退出登录|share|分享|new\s+chat|新对话|switch\s+to\b|个性化|个人资料|帮助|个人账户|添加账户|添加文件.*)$/i;

const CHATGPT_EFFORT_POPOVER_TEXT_RE =
  /(?:使用额度消耗更快|重置为默认|用量更高|用量更低|选择推理强度|推理强度|reset\s+to\s+default|higher\s+usage|uses?\s+more|faster\s+usage|reasoning\s+effort)/i;

const CHATGPT_MODEL_LIST_HEADER_RE = /(?:选择模型|choose\s+a?\s*model|select\s+a?\s*model)/i;

const STEALTH_RADIX_STYLE_ID = 'gcb-stealth-chatgpt-radix-menu-style';

function isElementDisabled(el: HTMLElement): boolean {
  return (
    (el as HTMLButtonElement).disabled === true ||
    el.getAttribute('aria-disabled') === 'true' ||
    el.hasAttribute('data-disabled')
  );
}

function dispatchPointerSequence(el: HTMLElement, includeClick: boolean): void {
  const doc = el.ownerDocument;
  const win = doc.defaultView;
  runWithTemporaryHostFocus(doc, () => {
    const PointerCtor =
      (win as (Window & { PointerEvent?: typeof PointerEvent }) | null)?.PointerEvent ??
      (typeof PointerEvent === 'function' ? PointerEvent : null);
    const MouseCtor = win?.MouseEvent ?? MouseEvent;
    const DownCtor = PointerCtor ?? MouseCtor;

    el.dispatchEvent(
      new DownCtor('pointerdown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
        ...(PointerCtor ? { pointerId: 1, pointerType: 'mouse', isPrimary: true } : {}),
      }),
    );
    el.dispatchEvent(
      new MouseCtor('mousedown', {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 1,
      }),
    );
    el.dispatchEvent(
      new DownCtor('pointerup', {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 0,
        ...(PointerCtor ? { pointerId: 1, pointerType: 'mouse', isPrimary: true } : {}),
      }),
    );
    el.dispatchEvent(
      new MouseCtor('mouseup', {
        bubbles: true,
        cancelable: true,
        button: 0,
        buttons: 0,
      }),
    );
    if (includeClick) {
      el.click();
    }
  });
}

/**
 * Dispatches the full Pointer + Mouse + Click sequence required by React 18+ / Radix UI
 * `DropdownMenu.Trigger` and `DropdownMenu.Item` components.
 */
export function dispatchRadixPointerClick(el: HTMLElement): void {
  dispatchPointerSequence(el, true);
}

function yieldMacrotask(): Promise<void> {
  if (typeof MessageChannel === 'function') {
    return new Promise((resolve) => {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => {
        try {
          ch.port1.close();
          ch.port2.close();
        } catch {
          // Ignore close errors in non-browser runtimes
        }
        resolve();
      };
      ch.port2.postMessage(null);
    });
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function sleep(ms: number): Promise<void> {
  if (ms <= 0) return yieldMacrotask();
  const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
  if (!isHidden || typeof MessageChannel !== 'function') {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
  // Chrome clamps setTimeout to 1s–30s+ in background/occluded tabs (intensive throttling).
  // Yield MessageChannel macrotasks until real wall-clock `ms` has elapsed: never fires too early
  // (unlike a fixed tick count) and never stalls for 30s on throttled timers.
  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const deadline = nowMs() + ms;
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    void (async () => {
      let ticks = 0;
      while (!settled && ticks < 400) {
        await yieldMacrotask();
        ticks += 1;
        if (nowMs() >= deadline) break;
      }
      finish();
    })();
  });
}

function normalizeModelToken(raw: string): string {
  return raw
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/^gpt[- ]?/i, '')
    .replace(/\s+(?:pro|plus|team|enterprise|preview|beta)$/i, '')
    .trim();
}

function isModelLabelMatch(a: string, b: string): boolean {
  const na = a.replace(/\s+/g, ' ').trim().toLowerCase();
  const nb = b.replace(/\s+/g, ' ').trim().toLowerCase();
  if (!na || !nb) return false;
  if (
    na === nb ||
    na.startsWith(`${nb} `) ||
    nb.startsWith(`${na} `) ||
    na.includes(nb) ||
    nb.includes(na)
  ) {
    return true;
  }
  const ta = normalizeModelToken(na);
  const tb = normalizeModelToken(nb);
  return Boolean(ta && tb && (ta === tb || ta.includes(tb) || tb.includes(ta)));
}

function resolveAriaControlledPanels(doc: Document, trigger: HTMLElement | null): HTMLElement[] {
  if (!trigger) return [];
  const rawIds = [
    trigger.getAttribute('aria-controls') ?? '',
    trigger.getAttribute('aria-owns') ?? '',
  ]
    .join(' ')
    .trim();
  if (!rawIds) return [];
  const out: HTMLElement[] = [];
  for (const id of rawIds.split(/\s+/)) {
    if (!id) continue;
    const node = doc.getElementById(id);
    if (node && node.isConnected && !isInsideGcbUi(node) && !isHiddenForMenu(node)) {
      out.push(node);
    }
  }
  return out;
}

function collectOpenMenuPanels(
  doc: Document,
  opts?: {
    trigger?: HTMLElement | null;
    extraPanels?: ReadonlySet<HTMLElement>;
    preBodyChildren?: ReadonlySet<Element>;
  },
): HTMLElement[] {
  const prioritized: HTMLElement[] = [];
  const fallback: HTMLElement[] = [];
  const seen = new Set<HTMLElement>();

  const pushUnique = (target: HTMLElement[], p: HTMLElement) => {
    if (!p.isConnected || isInsideGcbUi(p) || isInsideChatGptTurn(p) || isHiddenForMenu(p)) {
      return;
    }
    if (p === doc.body || p === doc.documentElement || p.tagName === 'MAIN' || p.tagName === 'FORM') {
      return;
    }
    if (seen.has(p)) return;
    seen.add(p);
    target.push(p);
  };

  for (const controlled of resolveAriaControlledPanels(doc, opts?.trigger ?? null)) {
    pushUnique(prioritized, controlled);
  }
  if (opts?.extraPanels) {
    for (const p of opts.extraPanels) {
      pushUnique(prioritized, p);
    }
  }
  if (opts?.preBodyChildren && doc.body) {
    for (const child of Array.from(doc.body.children)) {
      if (!opts.preBodyChildren.has(child) && child.nodeType === 1) {
        pushUnique(prioritized, child as HTMLElement);
      }
    }
  }
  for (const p of Array.from(doc.querySelectorAll<HTMLElement>(CHATGPT_MENU_PANEL_SELECTORS))) {
    pushUnique(fallback, p);
  }

  const dedupeInnermost = (list: HTMLElement[]): HTMLElement[] =>
    list.filter((p) => !list.some((other) => other !== p && p.contains(other)));

  const cleanPrioritized = dedupeInnermost(prioritized);
  const cleanFallback = dedupeInnermost(fallback).filter(
    (p) => !cleanPrioritized.some((prio) => prio === p || prio.contains(p) || p.contains(prio)),
  );
  return [...cleanPrioritized, ...cleanFallback];
}

function hasDetectedOpenPopover(
  doc: Document,
  trigger: HTMLElement | null,
  capturedPanels?: ReadonlySet<HTMLElement>,
  preBodyChildren?: ReadonlySet<Element>,
): boolean {
  if (trigger?.getAttribute('aria-expanded') === 'true') return true;
  if (resolveAriaControlledPanels(doc, trigger).length > 0) return true;
  if (capturedPanels) {
    for (const p of capturedPanels) {
      if (p.isConnected && !isHiddenForMenu(p) && (p.textContent ?? '').trim().length > 0) {
        return true;
      }
    }
  }
  if (preBodyChildren && doc.body) {
    for (const child of Array.from(doc.body.children)) {
      if (
        !preBodyChildren.has(child) &&
        !isInsideGcbUi(child) &&
        !isHiddenForMenu(child as HTMLElement)
      ) {
        return true;
      }
    }
  }
  return false;
}

async function openTriggerMenuSafely(
  doc: Document,
  trigger: HTMLElement,
  currentLabel: string | null,
  capturedPanels: Set<HTMLElement>,
  preBodyChildren: Set<Element>,
): Promise<void> {
  // Dispatch pointer sequence first without `.click()` so Radix UI triggers that open on
  // `pointerdown` never get immediately closed by a redundant synthetic `.click()`.
  dispatchPointerSequence(trigger, false);
  await sleep(40);
  const afterPointer = readOpenChatGptMenuOptions(doc, currentLabel, {
    trigger,
    extraPanels: capturedPanels,
    preBodyChildren,
  });
  if (
    afterPointer.options.length > 0 ||
    Boolean(afterPointer.modelListDrilldown) ||
    trigger.getAttribute('aria-expanded') === 'true' ||
    resolveAriaControlledPanels(doc, trigger).length > 0
  ) {
    return;
  }
  // Fall back to standard `.click()` for React `onClick` / native popover triggers (ignore
  // unrelated hover tooltips that might have entered `capturedPanels` on pointerdown).
  runWithTemporaryHostFocus(doc, () => {
    trigger.click();
  });
}

async function dismissOpenRadixMenu(
  doc: Document,
  trigger: HTMLElement | null,
  capturedPanels?: ReadonlySet<HTMLElement>,
  preBodyChildren?: ReadonlySet<Element>,
): Promise<void> {
  const win = doc.defaultView;
  const KeyCtor = win?.KeyboardEvent ?? KeyboardEvent;
  const PointerCtor =
    (win as (Window & { PointerEvent?: typeof PointerEvent }) | null)?.PointerEvent ??
    (typeof PointerEvent === 'function' ? PointerEvent : null);
  const MouseCtor = win?.MouseEvent ?? MouseEvent;

  const isActiveMenuPanel = (el: HTMLElement): boolean => {
    if (!el.isConnected || isInsideGcbUi(el) || isHiddenForMenu(el)) return false;
    if (el.getAttribute('data-state') === 'closed') return false;
    const hasClosedInner = Boolean(el.querySelector('[data-state="closed"]'));
    const hasOpenInner = Boolean(el.querySelector('[data-state="open"]'));
    if (hasClosedInner && !hasOpenInner) return false;
    if (
      el.matches(
        '[role="menu"], [role="listbox"], [role="dialog"], [data-radix-menu-content], [data-radix-popper-content-wrapper], [data-floating-ui-portal], [popover]:popover-open',
      )
    ) {
      return (
        (el.textContent ?? '').trim().length > 0 ||
        Boolean(el.querySelector('[role="slider"], input[type="range"]'))
      );
    }
    if (
      el.querySelector(
        '[role="menu"][data-state="open"], [role="listbox"][data-state="open"], [data-merged-picker="true"], [data-reasoning-slider="true"], [role="menuitem"], [role="menuitemradio"], [role="option"]',
      )
    ) {
      return true;
    }
    if (el.parentElement === doc.body && preBodyChildren && !preBodyChildren.has(el)) {
      const txt = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      return (
        txt.length > 0 &&
        (CHATGPT_MODEL_LIST_HEADER_RE.test(txt) ||
          CHATGPT_EFFORT_POPOVER_TEXT_RE.test(txt) ||
          CHATGPT_DYNAMIC_MODEL_LABEL_RE.test(txt))
      );
    }
    return false;
  };

  const isStillOpen = (): boolean => {
    if (trigger?.getAttribute('aria-expanded') === 'true') return true;
    const controlled = resolveAriaControlledPanels(doc, trigger);
    if (controlled.some((p) => isActiveMenuPanel(p))) return true;
    const explicitOpen = Array.from(
      doc.querySelectorAll<HTMLElement>(
        '[role="menu"][data-state="open"], [role="listbox"][data-state="open"], [role="dialog"][data-state="open"]',
      ),
    );
    if (explicitOpen.some((p) => isActiveMenuPanel(p))) return true;
    if (capturedPanels) {
      for (const p of capturedPanels) {
        if (isActiveMenuPanel(p)) return true;
      }
    }
    if (preBodyChildren && doc.body) {
      for (const child of Array.from(doc.body.children)) {
        if (
          !preBodyChildren.has(child) &&
          child.nodeType === 1 &&
          isActiveMenuPanel(child as HTMLElement)
        ) {
          return true;
        }
      }
    }
    return false;
  };

  const waitUntilClosed = async (maxPolls: number, stepMs = 30): Promise<boolean> => {
    for (let i = 0; i < maxPolls; i += 1) {
      await sleep(stepMs);
      if (!isStillOpen()) return true;
    }
    return !isStillOpen();
  };

  if (!isStillOpen()) return;

  // Stage 1: Escape key on open panels, activeElement, controlled panels, trigger, document, and window
  const openPanels = collectOpenMenuPanels(doc, {
    trigger,
    extraPanels: capturedPanels,
    preBodyChildren,
  });
  const targets = new Set<EventTarget>();
  for (const p of openPanels) {
    targets.add(p);
  }
  for (const p of resolveAriaControlledPanels(doc, trigger)) {
    targets.add(p);
  }
  if (doc.activeElement && doc.activeElement !== doc.body) {
    targets.add(doc.activeElement);
  }
  if (capturedPanels) {
    for (const p of capturedPanels) {
      if (isActiveMenuPanel(p)) targets.add(p);
    }
  }
  if (trigger && trigger.isConnected) targets.add(trigger);
  if (doc.body) targets.add(doc.body);
  runWithTemporaryHostFocus(doc, () => {
    const escInit = {
      key: 'Escape',
      code: 'Escape',
      keyCode: 27,
      which: 27,
      bubbles: true,
      cancelable: true,
    };
    for (const t of targets) {
      t.dispatchEvent(new KeyCtor('keydown', escInit));
      t.dispatchEvent(new KeyCtor('keyup', escInit));
    }
    doc.dispatchEvent(new KeyCtor('keydown', escInit));
    doc.dispatchEvent(new KeyCtor('keyup', escInit));
    win?.dispatchEvent(new KeyCtor('keydown', escInit));
  });
  if (await waitUntilClosed(5, 30)) return;

  // Stage 2: Outside pointerdown + mousedown + pointerup + mouseup + click on active main/body
  const activeRoot = getActiveChatGptPageRoot(doc);
  const outsideTarget = (activeRoot instanceof HTMLElement ? activeRoot : null) ?? doc.body;
  if (outsideTarget) {
    runWithTemporaryHostFocus(doc, () => {
      const dispatchOutside = (target: EventTarget) => {
        if (PointerCtor) {
          target.dispatchEvent(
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
        target.dispatchEvent(
          new MouseCtor('mousedown', { bubbles: true, cancelable: true, button: 0, buttons: 1 }),
        );
        if (PointerCtor) {
          target.dispatchEvent(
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
        target.dispatchEvent(
          new MouseCtor('mouseup', { bubbles: true, cancelable: true, button: 0, buttons: 0 }),
        );
        target.dispatchEvent(
          new MouseCtor('click', { bubbles: true, cancelable: true, button: 0 }),
        );
      };
      dispatchOutside(outsideTarget);
      if (doc.body && outsideTarget !== doc.body) {
        dispatchOutside(doc.body);
      }
    });
  }
  if (await waitUntilClosed(3, 30)) return;

  // Stage 3: Re-click trigger ONLY when trigger explicitly reports expanded (or lacks aria-expanded
  // while an actual menu panel is still open). Never click a collapsed trigger (`aria-expanded="false"`),
  // which would re-open the menu.
  const expandedAttr = trigger?.getAttribute('aria-expanded');
  const canToggleClosedViaTrigger =
    Boolean(trigger && trigger.isConnected) &&
    (expandedAttr === 'true' ||
      (expandedAttr === null &&
        collectOpenMenuPanels(doc, { trigger }).some((p) => isActiveMenuPanel(p))));
  if (canToggleClosedViaTrigger && trigger) {
    dispatchPointerSequence(trigger, false);
    if (!(await waitUntilClosed(2, 30)) && trigger.getAttribute('aria-expanded') !== 'false') {
      runWithTemporaryHostFocus(doc, () => {
        trigger.click();
      });
      await waitUntilClosed(2, 30);
    }
  }
}

const CHATGPT_DYNAMIC_MODEL_LABEL_RE =
  /(?:\bgpt[- ]?\d|\b(?:astra|sol|terra|luna|omni|o[134](?:-mini|-pro)?)\b|\b\d+\.\d+\s+[A-Za-z])/i;

function isTransientEffortTriggerLabel(label: string | null | undefined): boolean {
  const clean = (label ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return true;
  return THINKING_LEVEL_TRIGGER_RE.test(clean) || CHATGPT_EFFORT_TRIGGER_LABEL_RE.test(clean);
}

function readSafeChatGptTriggerLabel(trigger: HTMLElement | null): string | null {
  if (!trigger) return null;
  const raw = extractCleanText(trigger) || null;
  if (!raw || isTransientEffortTriggerLabel(raw)) {
    // While ChatGPT 2026's merged picker is open, the trigger text temporarily changes to
    // "选择推理强度"; read the active model name from `[data-model-selection-label]` if mounted.
    const doc = trigger.ownerDocument;
    const activeSel = doc.querySelector<HTMLElement>('[data-merged-picker="true"] [data-model-selection-label]');
    const activeText = activeSel ? extractCleanText(activeSel) : '';
    if (activeText && !isTransientEffortTriggerLabel(activeText)) {
      return activeText;
    }
    return null;
  }
  return raw;
}

export function findChatGptModelPickerTrigger(
  doc: Document,
  opts?: { allowDisabled?: boolean; allowTransientEffortLabel?: boolean },
): HTMLElement | null {
  const allowDisabled = Boolean(opts?.allowDisabled);
  const allowTransientEffortLabel = Boolean(opts?.allowTransientEffortLabel);
  const activeRoot = getActiveChatGptPageRoot(doc);
  const isCandidateTrigger = (el: HTMLElement, authoritative: boolean): boolean => {
    if (
      isInsideGcbUi(el) ||
      isInsideChatGptTurn(el) ||
      el.closest('[data-app-shell-active-page="false"]')
    ) {
      return false;
    }
    if (!isElementVisible(el)) return false;
    if (!allowDisabled && isElementDisabled(el)) return false;
    if (el.getAttribute('data-composer-navigation-target') === 'add-context') {
      return false;
    }
    if (!authoritative && el.tagName === 'BUTTON') {
      const testId = (el.getAttribute('data-testid') ?? '').toLowerCase();
      const aria = [
        el.getAttribute('aria-label') ?? '',
        el.getAttribute('title') ?? '',
      ].join(' ');
      if (
        testId.includes('stop') ||
        testId.includes('speech') ||
        testId.includes('voice') ||
        testId.includes('attach') ||
        testId.includes('upload') ||
        (aria && NON_MODEL_TRIGGER_BUTTON_RE.test(aria))
      ) {
        return false;
      }
    }
    const label = extractCleanText(el);
    if (!label || looksLikeExcludedTrigger(label) || EXCLUDED_MENU_BUTTON_RE.test(label)) {
      return false;
    }
    if (isTransientEffortTriggerLabel(label)) {
      return authoritative && allowTransientEffortLabel;
    }
    return true;
  };

  for (const sel of CHATGPT_MODEL_TRIGGER_SELECTORS) {
    const authoritative = AUTHORITATIVE_MODEL_TRIGGER_SELECTORS.has(sel);
    const scoped = Array.from(activeRoot.querySelectorAll<HTMLElement>(sel));
    const candidates =
      scoped.length > 0 ? scoped : Array.from(doc.querySelectorAll<HTMLElement>(sel));
    // Prefer candidates whose text explicitly matches a ChatGPT model name over generic buttons
    const valid = candidates.filter((el) => isCandidateTrigger(el, authoritative));
    const modelNamed = valid.find((el) => CHATGPT_DYNAMIC_MODEL_LABEL_RE.test(extractCleanText(el)));
    if (modelNamed) return modelNamed;
    if (valid[0]) return valid[0];
  }
  // Dynamic fallback: inspect buttons inside composer `<form>` or `<header>` whose visible label
  // looks like a ChatGPT model name (e.g. `6.3 Astra Pro`, `GPT-6.3 Astra`) even without `aria-haspopup`.
  const dynamicScoped = Array.from(
    activeRoot.querySelectorAll<HTMLElement>('form button, form [role="button"], header button'),
  );
  const dynamicCandidates =
    dynamicScoped.length > 0
      ? dynamicScoped
      : Array.from(
          doc.querySelectorAll<HTMLElement>('form button, form [role="button"], header button'),
        );
  for (const el of dynamicCandidates) {
    if (!isCandidateTrigger(el, false)) continue;
    const label = extractCleanText(el);
    if (label.length <= 36 && CHATGPT_DYNAMIC_MODEL_LABEL_RE.test(label)) {
      return el;
    }
  }
  return null;
}

function parseMenuItemLabelAndDesc(item: HTMLElement): {
  label: string;
  description?: string;
} | null {
  if (
    Boolean(
      item.closest(
        '[data-model-picker-view-toggle="true"], [data-reasoning-slider="true"], [data-model-picker-view="simple"]',
      ),
    ) ||
    Boolean(
      item.querySelector('[data-model-picker-view-toggle="true"], [data-reasoning-slider="true"]'),
    ) ||
    item.matches('input[type="range"], [role="slider"]') ||
    Boolean(item.querySelector('input[type="range"], [role="slider"]')) ||
    item.hasAttribute('aria-valuenow')
  ) {
    return null;
  }
  const rawLines = Array.from(item.querySelectorAll<HTMLElement>('div, span, p, strong'))
    .filter((n) => n.childElementCount === 0 && !isHiddenForMenu(n))
    .map((n) => (n.textContent ?? '').replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const deduped: string[] = [];
  for (const line of rawLines) {
    if (!deduped.includes(line)) deduped.push(line);
  }

  const label = (deduped[0] ?? extractCleanText(item)).replace(/\s+/g, ' ').trim();
  if (
    !label ||
    label.length > 64 ||
    CHATGPT_NON_MODEL_ITEM_RE.test(label) ||
    THINKING_LEVEL_TRIGGER_RE.test(label) ||
    CHATGPT_EFFORT_TRIGGER_LABEL_RE.test(label)
  ) {
    return null;
  }
  // Ignore obvious email addresses from open profile popovers
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(label)) {
    return null;
  }
  const description = deduped.length > 1 ? deduped.slice(1).join(' · ').slice(0, 120) : undefined;
  return { label, ...(description ? { description } : {}) };
}

/**
 * Detects ChatGPT 2026's unified composer Effort + Model quick popover:
 * - Merged Radix picker (`[data-merged-picker="true"][data-model-picker-view="simple"]`), where
 *   the model-list pane (`[role="menuitemradio"]`) is mounted in the same popover under
 *   `aria-hidden="true"` until `[data-model-picker-view-toggle="true"]` switches the view to `"advanced"`.
 * - Standalone effort slider popover (slider / `使用额度消耗更快` / `重置为默认` without visible model list).
 */
function detectEffortPopoverModelDrilldown(
  panel: HTMLElement,
  currentLabel: string | null,
): { isEffortPopover: boolean; drilldownButton: HTMLElement | null } {
  const merged =
    panel.closest<HTMLElement>('[data-merged-picker="true"], [data-model-picker-view]') ??
    panel.querySelector<HTMLElement>('[data-merged-picker="true"], [data-model-picker-view]');
  if (merged) {
    const view = (merged.getAttribute('data-model-picker-view') ?? '').toLowerCase();
    if (view === 'simple') {
      const toggle =
        merged.querySelector<HTMLElement>('[data-model-picker-view-toggle="true"]') ??
        panel.querySelector<HTMLElement>('[data-model-picker-view-toggle="true"]');
      return { isEffortPopover: true, drilldownButton: toggle };
    }
    return { isEffortPopover: false, drilldownButton: null };
  }

  const panelText = (panel.textContent ?? '').replace(/\s+/g, ' ').trim();
  const hasSlider = Boolean(
    panel.querySelector('input[type="range"], [role="slider"], [aria-valuenow]'),
  );
  const hasEffortText = CHATGPT_EFFORT_POPOVER_TEXT_RE.test(panelText);
  if (!hasSlider && !hasEffortText) {
    return { isEffortPopover: false, drilldownButton: null };
  }
  // If the panel already shows a visible model-list header AND no active slider-only view, read it directly.
  const hasVisibleRadioItems = Array.from(
    panel.querySelectorAll<HTMLElement>('[role="menuitemradio"]'),
  ).some((el) => !isHiddenForMenu(el));
  if (hasVisibleRadioItems || (CHATGPT_MODEL_LIST_HEADER_RE.test(panelText) && !hasSlider)) {
    return { isEffortPopover: false, drilldownButton: null };
  }

  const clickables = Array.from(
    panel.querySelectorAll<HTMLElement>(
      'button, [role="button"], [role="menuitem"], [tabindex="0"], a',
    ),
  ).filter((el) => !isInsideGcbUi(el) && !isHiddenForMenu(el) && !isElementDisabled(el));

  let drilldownButton: HTMLElement | null = null;
  for (const btn of clickables) {
    if (btn.matches('input[type="range"], [role="slider"]') || btn.querySelector('[role="slider"], input[type="range"]')) {
      continue;
    }
    const label = extractCleanText(btn);
    if (
      !label ||
      CHATGPT_NON_MODEL_ITEM_RE.test(label) ||
      THINKING_LEVEL_TRIGGER_RE.test(label)
    ) {
      continue;
    }
    if (
      (currentLabel && isModelLabelMatch(currentLabel, label)) ||
      CHATGPT_DYNAMIC_MODEL_LABEL_RE.test(label)
    ) {
      drilldownButton = btn;
      break;
    }
  }
  if (!drilldownButton) {
    const fallbackRows = Array.from(panel.querySelectorAll<HTMLElement>('div, span, p')).filter(
      (el) =>
        !isInsideGcbUi(el) &&
        !isHiddenForMenu(el) &&
        !el.querySelector('input[type="range"], [role="slider"]'),
    );
    for (const row of fallbackRows) {
      const label = extractCleanText(row);
      if (
        !label ||
        label.length > 40 ||
        CHATGPT_NON_MODEL_ITEM_RE.test(label) ||
        THINKING_LEVEL_TRIGGER_RE.test(label)
      ) {
        continue;
      }
      if (
        (currentLabel && isModelLabelMatch(currentLabel, label)) ||
        CHATGPT_DYNAMIC_MODEL_LABEL_RE.test(label)
      ) {
        drilldownButton = row;
        break;
      }
    }
  }
  return { isEffortPopover: true, drilldownButton };
}

function collectCandidateRowElementsFromPanel(panel: HTMLElement): HTMLElement[] {
  const isMergedPickerPanel = Boolean(
    panel.closest('[data-merged-picker="true"]') || panel.querySelector('[data-merged-picker="true"]'),
  );
  if (isMergedPickerPanel) {
    const radios = Array.from(panel.querySelectorAll<HTMLElement>('[role="menuitemradio"]')).filter(
      (el) => !isInsideGcbUi(el) && !isHiddenForMenu(el),
    );
    return radios;
  }

  // Layer 1: explicit ARIA / Radix menu items
  const explicit = Array.from(panel.querySelectorAll<HTMLElement>(CHATGPT_MENU_ITEM_SELECTORS)).filter(
    (el) => !isInsideGcbUi(el) && !isHiddenForMenu(el),
  );
  if (explicit.length > 0) {
    return explicit.filter((el) => !explicit.some((other) => other !== el && other.contains(el)));
  }

  // Layer 2: interactive button / listitem / tabindex rows
  const interactive = Array.from(
    panel.querySelectorAll<HTMLElement>(CHATGPT_INTERACTIVE_FALLBACK_SELECTORS),
  ).filter((el) => !isInsideGcbUi(el) && !isHiddenForMenu(el));
  const outermostInteractive = interactive.filter(
    (el) => !interactive.some((other) => other !== el && other.contains(el)),
  );
  if (outermostInteractive.length >= 2) {
    return outermostInteractive;
  }

  // Layer 3: structural visual-row fallback for plain `<div>` popover menus
  const containers = [panel, ...Array.from(panel.querySelectorAll<HTMLElement>('div, ul, section'))];
  let bestRows: HTMLElement[] = [];
  for (const container of containers) {
    if (isInsideGcbUi(container) || isHiddenForMenu(container)) continue;
    const directRows = Array.from(container.children).filter((child): child is HTMLElement => {
      if (child.nodeType !== 1) return false;
      const el = child as HTMLElement;
      if (isInsideGcbUi(el) || isHiddenForMenu(el)) return false;
      const tag = el.tagName;
      if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'HR' || tag === 'SVG') return false;
      const txt = extractCleanText(el);
      return txt.length > 0 && txt.length <= 80;
    });
    const validRows = directRows.filter((row) => Boolean(parseMenuItemLabelAndDesc(row)));
    if (validRows.length > bestRows.length) {
      bestRows = validRows;
    }
  }
  return bestRows;
}

function readOpenChatGptMenuOptions(
  doc: Document,
  currentLabel: string | null,
  opts?: {
    trigger?: HTMLElement | null;
    extraPanels?: ReadonlySet<HTMLElement>;
    preBodyChildren?: ReadonlySet<Element>;
  },
): {
  options: ModelPickerOptionInfo[];
  itemMap: Map<string, HTMLElement>;
  submenuTrigger: HTMLElement | null;
  modelListDrilldown: HTMLElement | null;
} {
  const options: ModelPickerOptionInfo[] = [];
  const itemMap = new Map<string, HTMLElement>();
  let submenuTrigger: HTMLElement | null = null;
  let modelListDrilldown: HTMLElement | null = null;

  const panels = collectOpenMenuPanels(doc, opts);
  for (const panel of panels) {
    const effortCheck = detectEffortPopoverModelDrilldown(panel, currentLabel);
    if (effortCheck.isEffortPopover) {
      if (effortCheck.drilldownButton && !modelListDrilldown) {
        modelListDrilldown = effortCheck.drilldownButton;
      }
      continue;
    }

    const panelOptions: ModelPickerOptionInfo[] = [];
    const panelItemMap = new Map<string, HTMLElement>();
    let panelSubmenuTrigger: HTMLElement | null = null;
    const items = collectCandidateRowElementsFromPanel(panel);
    for (const item of items) {
      if (isInsideGcbUi(item) || isHiddenForMenu(item)) continue;
      if (item === opts?.trigger) continue;
      if (item.getAttribute('data-testid') === 'model-switcher-dropdown-button') continue;
      const parsed = parseMenuItemLabelAndDesc(item);
      if (!parsed) continue;
      if (
        CHATGPT_SUBMENU_GROUP_RE.test(parsed.label) ||
        item.getAttribute('aria-haspopup') === 'menu'
      ) {
        panelSubmenuTrigger = item;
        continue;
      }
      const key = parsed.label.toLowerCase();
      if (panelItemMap.has(key)) continue;
      panelItemMap.set(key, item);

      const ariaChecked = item.getAttribute('aria-checked') === 'true';
      const ariaSelected = item.getAttribute('aria-selected') === 'true';
      const dataChecked =
        item.getAttribute('data-state') === 'checked' ||
        item.getAttribute('data-selected') === 'true' ||
        item.getAttribute('data-model-selected') === 'true';
      const hasCheckIcon = Boolean(
        item.querySelector('[data-testid*="check" i], svg[class*="check" i]'),
      );
      const labelMatches = Boolean(currentLabel && isModelLabelMatch(currentLabel, parsed.label));
      panelOptions.push({
        label: parsed.label,
        ...(parsed.description ? { description: parsed.description } : {}),
        selected: ariaChecked || ariaSelected || dataChecked || hasCheckIcon || labelMatches,
        ...(isElementDisabled(item) ? { disabled: true } : {}),
      });
    }

    // Only accept a panel if it looks like a genuine model list (has >= 2 options, or has an explicit
    // `选择模型` header, or matches a known model token — never stray 1-button tooltips/chrome).
    const panelText = (panel.textContent ?? '').replace(/\s+/g, ' ').trim();
    const isPlausibleModelPanel =
      panelOptions.length >= 2 ||
      (panelOptions.length === 1 &&
        (CHATGPT_MODEL_LIST_HEADER_RE.test(panelText) ||
          CHATGPT_DYNAMIC_MODEL_LABEL_RE.test(panelOptions[0]!.label)));

    if (isPlausibleModelPanel) {
      options.push(...panelOptions);
      for (const [k, v] of panelItemMap.entries()) {
        itemMap.set(k, v);
      }
      submenuTrigger = panelSubmenuTrigger;
      break;
    }
  }

  return { options, itemMap, submenuTrigger, modelListDrilldown };
}

const activeChatGptPickerChain = new WeakMap<Document, Promise<unknown>>();

function withStealthRadixMenu<T>(
  doc: Document,
  trigger: HTMLElement | null,
  fn: (ctx: { capturedPanels: Set<HTMLElement>; preBodyChildren: Set<Element> }) => Promise<T>,
): Promise<T> {
  const prev = activeChatGptPickerChain.get(doc) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(() =>
    runWithTemporaryHostFocus(doc, async () => {
      let style = doc.getElementById(STEALTH_RADIX_STYLE_ID) as HTMLStyleElement | null;
      if (!style) {
        style = doc.createElement('style');
        style.id = STEALTH_RADIX_STYLE_ID;
        style.textContent =
          '[data-radix-popper-content-wrapper], [data-floating-ui-portal], [role="menu"][data-state="open"], [data-gcb-stealth-menu="1"] { opacity: 0 !important; pointer-events: none !important; transition: none !important; }';
        (doc.head ?? doc.documentElement)?.appendChild(style);
      }
      const preBodyChildren = new Set<Element>(doc.body ? Array.from(doc.body.children) : []);
      const capturedPanels = new Set<HTMLElement>();

      const captureCandidate = (rawEl: HTMLElement) => {
        const el =
          rawEl.closest<HTMLElement>(
            '[data-radix-popper-content-wrapper], [data-floating-ui-portal], [role="menu"], [data-merged-picker="true"]',
          ) ?? rawEl;
        if (
          !el.isConnected ||
          isInsideGcbUi(el) ||
          isInsideChatGptTurn(el) ||
          el === doc.body ||
          el === doc.documentElement ||
          el.tagName === 'SCRIPT' ||
          el.tagName === 'STYLE' ||
          el.matches('.ProseMirror-widget, [data-cumberbatch]') ||
          Boolean(el.closest('.ProseMirror, [contenteditable="true"]')) ||
          (trigger && (el === trigger || el.contains(trigger)))
        ) {
          return;
        }
        el.setAttribute('data-gcb-stealth-menu', '1');
        capturedPanels.add(el);
      };

      const isLikelyFloatingOrPortalElement = (el: HTMLElement): boolean => {
        if (el.parentElement === doc.body) return true;
        if (el.matches(CHATGPT_MENU_PANEL_SELECTORS)) return true;
        if (Boolean(el.querySelector(CHATGPT_MENU_ITEM_SELECTORS))) return true;
        if (el.closest('main') && !el.closest('form')) {
          const pos = el.ownerDocument?.defaultView?.getComputedStyle?.(el)?.position;
          return pos === 'fixed' || pos === 'absolute';
        }
        return el.childElementCount >= 2 || (el.textContent ?? '').trim().length > 0;
      };

      const observer =
        typeof MutationObserver !== 'undefined' && doc.body
          ? new MutationObserver((records) => {
              for (const rec of records) {
                if (rec.type === 'childList') {
                  for (const added of Array.from(rec.addedNodes)) {
                    if (added.nodeType !== 1) continue;
                    const el = added as HTMLElement;
                    if (isInsideGcbUi(el) || isInsideChatGptTurn(el)) continue;
                    if (isLikelyFloatingOrPortalElement(el)) {
                      captureCandidate(el);
                    }
                  }
                } else if (rec.type === 'attributes' && rec.target.nodeType === 1) {
                  const el = rec.target as HTMLElement;
                  if (
                    !isInsideGcbUi(el) &&
                    !isInsideChatGptTurn(el) &&
                    !isHiddenForMenu(el) &&
                    (el.getAttribute('data-state') === 'open' ||
                      el.matches(CHATGPT_MENU_PANEL_SELECTORS))
                  ) {
                    captureCandidate(el);
                  }
                }
              }
            })
          : null;
      observer?.observe(doc.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['data-state', 'aria-hidden', 'hidden', 'style', 'class'],
      });

      try {
        return await fn({ capturedPanels, preBodyChildren });
      } finally {
        observer?.disconnect();
        for (const p of capturedPanels) {
          p.removeAttribute('data-gcb-stealth-menu');
        }
        style?.remove();
      }
    }),
  );
  activeChatGptPickerChain.set(doc, next);
  return next;
}

export function readChatGptModelPickerSnapshot(doc: Document): ModelPickerSnapshot {
  const trigger = findChatGptModelPickerTrigger(doc, {
    allowDisabled: true,
    allowTransientEffortLabel: true,
  });
  const currentLabel = readSafeChatGptTriggerLabel(trigger);
  const triggerDisabled = trigger ? isElementDisabled(trigger) : undefined;
  const isStealth = Boolean(doc.getElementById(STEALTH_RADIX_STYLE_ID));
  const { options } = isStealth
    ? { options: [] as ModelPickerOptionInfo[] }
    : readOpenChatGptMenuOptions(doc, currentLabel, { trigger });
  return {
    currentLabel,
    options,
    ...(triggerDisabled ? { triggerDisabled: true } : {}),
  };
}

function mergeUniqueOptions(
  base: readonly ModelPickerOptionInfo[],
  extra: readonly ModelPickerOptionInfo[],
): ModelPickerOptionInfo[] {
  const out = [...base];
  const seen = new Set(base.map((o) => o.label.toLowerCase()));
  for (const item of extra) {
    const k = item.label.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      out.push(item);
    }
  }
  return out;
}

async function waitForSettledChatGptTriggerLabel(
  doc: Document,
  fallback: string | null,
): Promise<string | null> {
  for (let i = 0; i < 6; i += 1) {
    const refreshed = findChatGptModelPickerTrigger(doc, {
      allowDisabled: true,
      allowTransientEffortLabel: true,
    });
    const raw = refreshed ? extractCleanText(refreshed) : '';
    if (raw && !isTransientEffortTriggerLabel(raw)) {
      return raw;
    }
    await sleep(30);
  }
  const finalTrigger = findChatGptModelPickerTrigger(doc, {
    allowDisabled: true,
    allowTransientEffortLabel: true,
  });
  return readSafeChatGptTriggerLabel(finalTrigger) ?? fallback;
}

const CHATGPT_REASONING_SUBMENU_GROUP_RE =
  /^(?:推理强度|思考强度|思考等级|强度|reasoning\s+effort|thinking\s+(?:level|effort)|effort|intensity)$/i;

function isChatGptReasoningSubmenuGroup(groupName?: string | null): boolean {
  const clean = (groupName ?? '').replace(/\s+/g, ' ').trim();
  return Boolean(clean && CHATGPT_REASONING_SUBMENU_GROUP_RE.test(clean));
}

const chatGptEffortLevelsCache = new WeakMap<Document, Map<string, string[]>>();

interface OpenReasoningSliderContext {
  panel: HTMLElement;
  sliderItem: HTMLElement;
  slider: HTMLElement;
  min: number;
  max: number;
  now: number;
  modelKey: string;
  groupName: string;
}

function readCurrentEffortLabelFromPanel(panel: HTMLElement, slider: HTMLElement): string | null {
  const isGenericEffortChrome = (txt: string): boolean =>
    /^(?:选择推理强度|推理强度|思考强度|思考等级|强度|select\s+reasoning(?:\s+effort)?|reasoning\s+effort|thinking\s+(?:level|effort)|effort|intensity)$/i.test(
      txt.replace(/\s+/g, ' ').trim(),
    );

  const toggle = panel.querySelector<HTMLElement>('[data-model-picker-view-toggle="true"]');
  const effortEl = toggle?.querySelector<HTMLElement>('[data-effort-only]');
  const effortText = effortEl ? extractCleanText(effortEl) : '';
  if (effortText && !isGenericEffortChrome(effortText)) {
    return effortText;
  }

  const valueText = (slider.getAttribute('aria-valuetext') ?? '').replace(/\s+/g, ' ').trim();
  if (valueText && !isGenericEffortChrome(valueText)) {
    return valueText;
  }

  const panelText = (panel.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
  const zhAnnounce = panelText.match(/([^\s，,。]{1,40})\s*[，,]\s*第\s*\d+\s*项\s*[，,]\s*共\s*\d+\s*项/);
  if (zhAnnounce?.[1]) {
    const cleaned = zhAnnounce[1]
      .replace(/^(?:用量更高|用量更低|快速|使用额度消耗更快)+/, '')
      .trim();
    if (cleaned && !isGenericEffortChrome(cleaned)) {
      return cleaned;
    }
  }
  const enAnnounce = panelText.match(/([A-Za-z][A-Za-z0-9 -]{0,20})\s*,\s*\d+\s+of\s+\d+/i);
  if (enAnnounce?.[1]) {
    const cleaned = enAnnounce[1].trim();
    if (cleaned && !isGenericEffortChrome(cleaned)) {
      return cleaned;
    }
  }

  if (toggle) {
    const modelSel = toggle.querySelector<HTMLElement>('[data-model-selection-label]');
    const leafSpans = Array.from(toggle.querySelectorAll<HTMLElement>('span, div')).filter(
      (n) => n.childElementCount === 0 && n !== modelSel && !isHiddenForMenu(n),
    );
    for (const leaf of leafSpans) {
      const txt = extractCleanText(leaf);
      if (txt && !isGenericEffortChrome(txt)) {
        return txt;
      }
    }
  }
  return null;
}

function findOpenReasoningSliderContext(doc: Document): OpenReasoningSliderContext | null {
  const panels = Array.from(
    doc.querySelectorAll<HTMLElement>(
      '[data-merged-picker="true"], [role="menu"][data-state="open"]',
    ),
  ).filter((p) => !isInsideGcbUi(p) && !isHiddenForMenu(p));

  for (const panel of panels) {
    const merged = panel.matches('[data-merged-picker="true"]')
      ? panel
      : panel.querySelector<HTMLElement>('[data-merged-picker="true"]');
    if (merged && (merged.getAttribute('data-model-picker-view') ?? '').toLowerCase() === 'advanced') {
      continue;
    }
    const sliderItem = panel.querySelector<HTMLElement>('[data-reasoning-slider="true"]');
    if (!sliderItem || isHiddenForMenu(sliderItem)) continue;
    const slider = sliderItem.querySelector<HTMLElement>('[role="slider"], input[type="range"]');
    if (!slider) continue;
    const min = Number(slider.getAttribute('aria-valuemin') ?? slider.getAttribute('min'));
    const max = Number(slider.getAttribute('aria-valuemax') ?? slider.getAttribute('max'));
    const now = Number(slider.getAttribute('aria-valuenow') ?? (slider as HTMLInputElement).value);
    if (
      !Number.isFinite(min) ||
      !Number.isFinite(max) ||
      !Number.isFinite(now) ||
      max <= min ||
      max - min > 10
    ) {
      continue;
    }

    const modelSel = panel.querySelector<HTMLElement>('[data-model-selection-label]');
    const modelId = (modelSel?.getAttribute('data-model-selection-label') ?? '').trim();
    const modelName = modelSel ? extractCleanText(modelSel) : '';
    const modelKey = `${(modelId || modelName || 'default').toLowerCase()}::${min}..${max}`;

    const sliderAria = (sliderItem.getAttribute('aria-label') ?? '').trim();
    const curEffort = readCurrentEffortLabelFromPanel(panel, slider) ?? '';
    const isCjk =
      /[\u4e00-\u9fff]/.test(sliderAria) ||
      /[\u4e00-\u9fff]/.test(curEffort) ||
      /[\u4e00-\u9fff]/.test((panel.textContent ?? '').slice(0, 120));
    const groupName = isCjk ? '推理强度' : 'Reasoning effort';

    return { panel, sliderItem, slider, min, max, now, modelKey, groupName };
  }
  return null;
}

async function stepReasoningSlider(
  doc: Document,
  slider: HTMLElement,
  key: 'ArrowLeft' | 'ArrowRight',
): Promise<void> {
  const before = getSliderValueNow(slider);
  const win = doc.defaultView;
  const KeyCtor = win?.KeyboardEvent ?? KeyboardEvent;
  const init = { key, code: key, bubbles: true, cancelable: true };
  slider.dispatchEvent(new KeyCtor('keydown', init));
  slider.dispatchEvent(new KeyCtor('keyup', init));
  const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
  const deadline = nowMs() + 60;
  while (nowMs() < deadline) {
    await yieldMacrotask();
    if (getSliderValueNow(slider) !== before) {
      // Allow 1 extra macrotask so React commits the sibling effort label & closure for the next step
      await yieldMacrotask();
      return;
    }
  }
}

function getSliderValueNow(slider: HTMLElement): number {
  return Number(slider.getAttribute('aria-valuenow') ?? (slider as HTMLInputElement).value);
}

async function discoverReasoningSliderLevels(
  doc: Document,
  ctx: OpenReasoningSliderContext,
): Promise<Map<number, string>> {
  let docCache = chatGptEffortLevelsCache.get(doc);
  if (!docCache) {
    docCache = new Map<string, string[]>();
    chatGptEffortLevelsCache.set(doc, docCache);
  }
  const curLabel = readCurrentEffortLabelFromPanel(ctx.panel, ctx.slider);
  const cached = docCache.get(ctx.modelKey);
  const expectedCount = ctx.max - ctx.min + 1;
  if (
    cached &&
    cached.length === expectedCount &&
    (!curLabel || cached[ctx.now - ctx.min]?.toLowerCase() === curLabel.toLowerCase())
  ) {
    const map = new Map<number, string>();
    for (let i = 0; i < cached.length; i += 1) {
      map.set(ctx.min + i, cached[i]!);
    }
    return map;
  }

  const levels = new Map<number, string>();
  const recordNow = () => {
    const val = getSliderValueNow(ctx.slider);
    const lbl = readCurrentEffortLabelFromPanel(ctx.panel, ctx.slider);
    if (Number.isFinite(val) && lbl) {
      levels.set(val, lbl);
    }
    return val;
  };

  const startVal = recordNow();
  // Step left down to min
  for (let guard = 0; guard <= expectedCount + 2; guard += 1) {
    const cur = recordNow();
    if (cur <= ctx.min) break;
    await stepReasoningSlider(doc, ctx.slider, 'ArrowLeft');
    const next = recordNow();
    if (next === cur) break;
  }
  // Sweep right up to max
  for (let guard = 0; guard <= expectedCount + 2; guard += 1) {
    const cur = recordNow();
    if (cur >= ctx.max) break;
    await stepReasoningSlider(doc, ctx.slider, 'ArrowRight');
    const next = recordNow();
    if (next === cur) break;
  }
  // Restore back to exact startVal
  for (let guard = 0; guard <= expectedCount + 2; guard += 1) {
    const cur = getSliderValueNow(ctx.slider);
    if (cur === startVal) break;
    await stepReasoningSlider(doc, ctx.slider, cur > startVal ? 'ArrowLeft' : 'ArrowRight');
    if (getSliderValueNow(ctx.slider) === cur) break;
  }

  if (levels.size === expectedCount) {
    const ordered: string[] = [];
    let allPresent = true;
    for (let v = ctx.min; v <= ctx.max; v += 1) {
      const lbl = levels.get(v);
      if (!lbl) {
        allPresent = false;
        break;
      }
      ordered.push(lbl);
    }
    if (allPresent) {
      docCache.set(ctx.modelKey, ordered);
    }
  }
  return levels;
}

function buildEffortOptionInfos(
  levels: Map<number, string>,
  selectedVal: number,
  groupName: string,
): ModelPickerOptionInfo[] {
  return Array.from(levels.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([val, label]) => ({
      label,
      selected: val === selectedVal,
      submenuParent: groupName,
    }));
}

async function readChatGptReasoningEffortOptions(doc: Document): Promise<ModelPickerOptionInfo[]> {
  const ctx = findOpenReasoningSliderContext(doc);
  if (!ctx) return [];
  const levels = await discoverReasoningSliderLevels(doc, ctx);
  if (levels.size < 2) return [];
  const finalVal = getSliderValueNow(ctx.slider);
  return buildEffortOptionInfos(levels, Number.isFinite(finalVal) ? finalVal : ctx.now, ctx.groupName);
}

async function applyChatGptReasoningEffortOnOpenSlider(
  doc: Document,
  targetLabel: string,
): Promise<{ applied: boolean; effortOptions: ModelPickerOptionInfo[] }> {
  const ctx = findOpenReasoningSliderContext(doc);
  if (!ctx) {
    return { applied: false, effortOptions: [] };
  }
  const levels = await discoverReasoningSliderLevels(doc, ctx);
  if (levels.size < 2) {
    return { applied: false, effortOptions: [] };
  }
  const normTarget = targetLabel.replace(/\s+/g, ' ').trim().toLowerCase();
  let targetVal: number | null = null;
  for (const [val, lbl] of levels.entries()) {
    if (lbl.replace(/\s+/g, ' ').trim().toLowerCase() === normTarget) {
      targetVal = val;
      break;
    }
  }
  if (targetVal === null) {
    const curVal = getSliderValueNow(ctx.slider);
    return {
      applied: false,
      effortOptions: buildEffortOptionInfos(levels, curVal, ctx.groupName),
    };
  }

  const maxSteps = ctx.max - ctx.min + 4;
  for (let i = 0; i < maxSteps; i += 1) {
    const cur = getSliderValueNow(ctx.slider);
    if (cur === targetVal) break;
    await stepReasoningSlider(doc, ctx.slider, cur < targetVal ? 'ArrowRight' : 'ArrowLeft');
    if (getSliderValueNow(ctx.slider) === cur) break;
  }
  const finalVal = getSliderValueNow(ctx.slider);
  return {
    applied: finalVal === targetVal,
    effortOptions: buildEffortOptionInfos(levels, finalVal, ctx.groupName),
  };
}

export async function inspectChatGptModelPickerWithMenu(
  doc: Document,
): Promise<ModelPickerSnapshot> {
  const trigger = findChatGptModelPickerTrigger(doc, { allowTransientEffortLabel: true });
  if (!trigger) {
    return readChatGptModelPickerSnapshot(doc);
  }
  const currentLabel = readSafeChatGptTriggerLabel(trigger);
  const existing = readOpenChatGptMenuOptions(doc, currentLabel, { trigger });
  if (existing.options.length > 0) {
    return { currentLabel, options: existing.options };
  }

  return withStealthRadixMenu(doc, trigger, async ({ capturedPanels, preBodyChildren }) => {
    const panelOpts = { trigger, extraPanels: capturedPanels, preBodyChildren };
    await openTriggerMenuSafely(doc, trigger, currentLabel, capturedPanels, preBodyChildren);
    let collected: ModelPickerOptionInfo[] = [];
    let effortOptions: ModelPickerOptionInfo[] = [];
    let drilledIntoModelList = false;
    for (let i = 0; i < 16; i += 1) {
      await sleep(35);
      const read = readOpenChatGptMenuOptions(doc, currentLabel, panelOpts);
      if (read.options.length > 0) {
        collected = read.options;
        // Skip clicking `旧版模型` submenu inside `[data-merged-picker="true"]` during passive inspect
        // because Radix submenus can swap focus/menus; `selectChatGptModelPickerOption` still opens it on demand.
        const isMergedPicker = Boolean(doc.querySelector('[data-merged-picker="true"]'));
        if (read.submenuTrigger && !isMergedPicker) {
          dispatchRadixPointerClick(read.submenuTrigger);
          await sleep(50);
          const expanded = readOpenChatGptMenuOptions(doc, currentLabel, panelOpts);
          if (expanded.options.length > 0) {
            collected = mergeUniqueOptions(collected, expanded.options);
          }
        }
        break;
      }
      if (!drilledIntoModelList && read.modelListDrilldown) {
        if (effortOptions.length === 0) {
          effortOptions = await readChatGptReasoningEffortOptions(doc);
        }
        drilledIntoModelList = true;
        const drillBtn =
          doc.querySelector<HTMLElement>(
            '[data-merged-picker="true"] [data-model-picker-view-toggle="true"]',
          ) ?? read.modelListDrilldown;
        dispatchPointerSequence(drillBtn, false);
        await sleep(40);
        const afterDrill = readOpenChatGptMenuOptions(doc, currentLabel, panelOpts);
        if (afterDrill.options.length === 0 && drillBtn.isConnected) {
          runWithTemporaryHostFocus(doc, () => {
            drillBtn.click();
          });
        }
      }
    }
    await dismissOpenRadixMenu(doc, trigger, capturedPanels, preBodyChildren);
    const safeLabel = await waitForSettledChatGptTriggerLabel(doc, currentLabel);
    return {
      currentLabel: safeLabel || null,
      options: [...collected, ...effortOptions],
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
    if (isModelLabelMatch(k, norm)) {
      return el;
    }
  }
  return null;
}

export async function selectChatGptModelPickerOption(
  doc: Document,
  targetLabel: string,
  submenuParent?: string,
): Promise<ModelPickerSnapshot> {
  const trigger = findChatGptModelPickerTrigger(doc, { allowTransientEffortLabel: true });
  if (!trigger) {
    return { ...readChatGptModelPickerSnapshot(doc), applied: false };
  }
  const initialLabel = readSafeChatGptTriggerLabel(trigger);

  return withStealthRadixMenu(doc, trigger, async ({ capturedPanels, preBodyChildren }) => {
    const panelOpts = { trigger, extraPanels: capturedPanels, preBodyChildren };

    // Branch A: Reasoning effort submenu selection (e.g. `轻度`, `中`, `高`, `极高`, `最高`, `Pro`)
    if (isChatGptReasoningSubmenuGroup(submenuParent)) {
      if (!findOpenReasoningSliderContext(doc)) {
        await openTriggerMenuSafely(doc, trigger, initialLabel, capturedPanels, preBodyChildren);
        for (let i = 0; i < 12; i += 1) {
          if (findOpenReasoningSliderContext(doc)) break;
          await sleep(30);
        }
      }
      const { applied, effortOptions } = await applyChatGptReasoningEffortOnOpenSlider(
        doc,
        targetLabel,
      );

      // Also capture primary models from `view="advanced"` so the Workbench keeps the full hierarchy
      let primaryOptions: ModelPickerOptionInfo[] = [];
      const openReadBeforeDrill = readOpenChatGptMenuOptions(doc, initialLabel, panelOpts);
      if (openReadBeforeDrill.options.length > 0) {
        primaryOptions = openReadBeforeDrill.options;
      } else if (openReadBeforeDrill.modelListDrilldown) {
        const drillBtn = openReadBeforeDrill.modelListDrilldown;
        dispatchPointerSequence(drillBtn, false);
        await sleep(40);
        let afterDrill = readOpenChatGptMenuOptions(doc, initialLabel, panelOpts);
        if (afterDrill.options.length === 0 && drillBtn.isConnected) {
          runWithTemporaryHostFocus(doc, () => {
            drillBtn.click();
          });
          await sleep(40);
          afterDrill = readOpenChatGptMenuOptions(doc, initialLabel, panelOpts);
        }
        primaryOptions = afterDrill.options;
      }

      await dismissOpenRadixMenu(doc, trigger, capturedPanels, preBodyChildren);
      const latestLabel = (await waitForSettledChatGptTriggerLabel(doc, initialLabel)) || initialLabel;
      const syncedPrimary = primaryOptions.map((o) => ({
        ...o,
        selected: latestLabel ? isModelLabelMatch(o.label, latestLabel) : o.selected,
      }));
      return {
        currentLabel: latestLabel,
        options: [...syncedPrimary, ...effortOptions],
        applied,
      };
    }

    // Branch B: Primary model selection
    let openRead = readOpenChatGptMenuOptions(doc, initialLabel, panelOpts);
    let sawMergedPicker = Boolean(doc.querySelector('[data-merged-picker="true"]'));
    if (openRead.options.length === 0) {
      let drilledIntoModelList = false;
      if (openRead.modelListDrilldown) {
        drilledIntoModelList = true;
        const drillBtn = openRead.modelListDrilldown;
        dispatchPointerSequence(drillBtn, false);
        await sleep(40);
        const afterDrill = readOpenChatGptMenuOptions(doc, initialLabel, panelOpts);
        if (afterDrill.options.length === 0 && drillBtn.isConnected) {
          runWithTemporaryHostFocus(doc, () => {
            drillBtn.click();
          });
        }
      } else {
        await openTriggerMenuSafely(doc, trigger, initialLabel, capturedPanels, preBodyChildren);
      }
      for (let i = 0; i < 16; i += 1) {
        await sleep(35);
        if (doc.querySelector('[data-merged-picker="true"]')) {
          sawMergedPicker = true;
        }
        openRead = readOpenChatGptMenuOptions(doc, initialLabel, panelOpts);
        if (openRead.options.length > 0) break;
        if (!drilledIntoModelList && openRead.modelListDrilldown) {
          drilledIntoModelList = true;
          const drillBtn = openRead.modelListDrilldown;
          dispatchPointerSequence(drillBtn, false);
          await sleep(40);
          const afterDrill = readOpenChatGptMenuOptions(doc, initialLabel, panelOpts);
          if (afterDrill.options.length === 0 && drillBtn.isConnected) {
            runWithTemporaryHostFocus(doc, () => {
              drillBtn.click();
            });
          }
        }
      }
    }

    let matched = matchTargetItem(openRead.itemMap, targetLabel);
    if (!matched && openRead.submenuTrigger) {
      dispatchRadixPointerClick(openRead.submenuTrigger);
      await sleep(55);
      openRead = readOpenChatGptMenuOptions(doc, initialLabel, panelOpts);
      matched = matchTargetItem(openRead.itemMap, targetLabel);
    }

    if (!matched || isElementDisabled(matched)) {
      await dismissOpenRadixMenu(doc, trigger, capturedPanels, preBodyChildren);
      return {
        currentLabel: initialLabel,
        options: openRead.options,
        applied: false,
      };
    }

    dispatchRadixPointerClick(matched);
    await sleep(60);

    // Refresh reasoning effort levels for the newly selected model so the Workbench submenu
    // immediately reflects model-specific levels (e.g. 5 levels on 6 Luna vs 6 levels incl. Pro on 6.3 Astra).
    let effortOptions: ModelPickerOptionInfo[] = [];
    if (sawMergedPicker) {
      if (findOpenReasoningSliderContext(doc)) {
        effortOptions = await readChatGptReasoningEffortOptions(doc);
        await dismissOpenRadixMenu(doc, trigger, capturedPanels, preBodyChildren);
      } else {
        await dismissOpenRadixMenu(doc, trigger, capturedPanels, preBodyChildren);
        const refreshedTrigger = findChatGptModelPickerTrigger(doc, {
          allowTransientEffortLabel: true,
        });
        if (refreshedTrigger) {
          const midLabel = await waitForSettledChatGptTriggerLabel(doc, null);
          await openTriggerMenuSafely(
            doc,
            refreshedTrigger,
            midLabel,
            capturedPanels,
            preBodyChildren,
          );
          for (let i = 0; i < 8; i += 1) {
            if (findOpenReasoningSliderContext(doc)) break;
            await sleep(30);
          }
          effortOptions = await readChatGptReasoningEffortOptions(doc);
          await dismissOpenRadixMenu(doc, refreshedTrigger, capturedPanels, preBodyChildren);
        }
      }
    } else {
      await dismissOpenRadixMenu(doc, trigger, capturedPanels, preBodyChildren);
    }

    const latestLabel =
      (await waitForSettledChatGptTriggerLabel(doc, null)) || targetLabel.trim();
    const updatedOptions = openRead.options.map((o) => ({
      ...o,
      selected: isModelLabelMatch(o.label, latestLabel),
    }));
    return {
      currentLabel: latestLabel,
      options: [...updatedOptions, ...effortOptions],
      applied: true,
    };
  });
}

export async function ensureChatGptModelSelectionApplied(
  doc: Document,
  selection: PersistedModelSelection,
): Promise<ModelPickerSnapshot> {
  const target = (selection.primaryLabel ?? selection.currentLabel ?? '').trim();
  let snap = readChatGptModelPickerSnapshot(doc);
  if (!target || snap.triggerDisabled) {
    return { ...snap, applied: false };
  }

  let applied = true;
  if (!snap.currentLabel || !isModelLabelMatch(snap.currentLabel, target)) {
    const primaryRes = await selectChatGptModelPickerOption(doc, target);
    snap = primaryRes;
    if (primaryRes.applied === false) {
      return primaryRes;
    }
  }

  if (
    selection.submenuParent &&
    selection.submenuLabel &&
    isChatGptReasoningSubmenuGroup(selection.submenuParent)
  ) {
    const alreadyMatchesEffort = Boolean(
      snap.currentLabel &&
        matchesCurrentSubOptionLabel(
          { label: selection.submenuLabel, selected: false },
          snap.currentLabel,
        ),
    );
    if (!alreadyMatchesEffort) {
      const subRes = await selectChatGptModelPickerOption(
        doc,
        selection.submenuLabel,
        selection.submenuParent,
      );
      return subRes;
    }
  }

  return { ...snap, applied };
}
