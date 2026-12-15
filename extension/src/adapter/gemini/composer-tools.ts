import { runWithTemporaryHostFocus } from '../../inpage/focus-guard';
import { isInsideGcbUi } from '../common/dom';
import { extractCleanText, isElementDisabled, isUsableElement } from '../common/model-picker-shared';

export type GeminiComposerToolControlType = 'option' | 'switch';

export interface GeminiComposerToolItem {
  id: string;
  label: string;
  subtitle?: string;
  controlType?: GeminiComposerToolControlType;
  active: boolean;
  disabled?: boolean;
  /** True when leaving this tool active during multi-round GCB Agent coding breaks ```gcb protocol output. */
  conflictsWithGcbProtocol?: boolean;
}

export interface GeminiComposerToolsSnapshot {
  available: GeminiComposerToolItem[];
  activeLabels: string[];
  hasProtocolConflict: boolean;
  /** True when `available` was inspected directly from Gemini's native `+` / Tools menu. */
  inspectedFromMenu?: boolean;
}

interface KnownToolDef {
  id: string;
  matchRe: RegExp;
  canonicalLabel: string;
  subtitle?: string;
  controlType: GeminiComposerToolControlType;
  conflictsWithGcbProtocol: boolean;
}

export const KNOWN_GEMINI_TOOL_DEFS: readonly KnownToolDef[] = [
  {
    id: 'search-google',
    matchRe: /\b(?:search\s*google|google\s*search)\b|搜索\s*google|google\s*搜索/i,
    canonicalLabel: 'Search Google',
    controlType: 'option',
    conflictsWithGcbProtocol: false,
  },
  {
    id: 'create-images',
    matchRe: /\b(?:imagen|create\s*images?|image\s*generation)\b|生成图片|创建图像|创建图片|圖像生成/i,
    canonicalLabel: 'Create image',
    controlType: 'option',
    conflictsWithGcbProtocol: false,
  },
  {
    id: 'create-video',
    matchRe: /\b(?:veo|create\s*videos?|video\s*generation)\b|生成视频|创建视频|影片生成/i,
    canonicalLabel: 'Create video',
    controlType: 'option',
    conflictsWithGcbProtocol: true,
  },
  {
    id: 'create-music',
    matchRe: /\b(?:create\s*music|music\s*generation|lyria)\b|生成音乐|创建音乐|創作音樂/i,
    canonicalLabel: 'Create music',
    controlType: 'option',
    conflictsWithGcbProtocol: true,
  },
  {
    id: 'canvas',
    matchRe: /\bcanvas\b|画布|畫布/i,
    canonicalLabel: 'Canvas',
    controlType: 'option',
    conflictsWithGcbProtocol: false,
  },
  {
    id: 'deep-research',
    matchRe: /\bdeep\s*research\b|深度研究|深入研究/i,
    canonicalLabel: 'Deep Research',
    controlType: 'option',
    conflictsWithGcbProtocol: true,
  },
  {
    id: 'guided-learning',
    matchRe: /\bguided\s*learning\b|引导式学习|引導式學習|指导学习/i,
    canonicalLabel: 'Guided Learning',
    controlType: 'option',
    conflictsWithGcbProtocol: false,
  },
  {
    id: 'personal-intelligence',
    matchRe: /\bpersonal\s*intelligence\b|个人智能|個人智慧/i,
    canonicalLabel: 'Personal Intelligence',
    subtitle: 'Labs',
    controlType: 'switch',
    conflictsWithGcbProtocol: false,
  },
];

const COMPOSER_ROOT_SELECTOR =
  'input-area-v2, input-container, .input-area-container, chat-input, .gemini-composer, form';

const TOOLS_MENU_TRIGGER_RE = /^(?:tools|toolbox|工具|功能)(?:$|[\s▾▼])/i;
const PLUS_TRIGGER_ARIA_RE =
  /open\s*upload|upload\s*file|add\s*file|add\s*to\s*prompt|open\s*(?:add|tools?)?\s*menu|上传文件|添加文件|打开.*菜单|添加内容/i;
const PLUS_TRIGGER_EXCLUDE_RE =
  /remove|delete|close\s*chip|dismiss|clear|stop|mic|voice|send|submit|移除|删除|取消|停止|语音|发送/i;

const STEALTH_TOOLS_STYLE_ID = 'gcb-stealth-composer-tools-overlay';

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function classifyKnownTool(rawLabel: string): KnownToolDef | null {
  const clean = rawLabel.replace(/\s+/g, ' ').trim();
  if (!clean || clean.length > 72) return null;
  for (const def of KNOWN_GEMINI_TOOL_DEFS) {
    if (def.matchRe.test(clean)) {
      return def;
    }
  }
  return null;
}

function readMatIconTokens(el: HTMLElement): string[] {
  const tokens: string[] = [];
  const icons = el.querySelectorAll<HTMLElement>(
    'mat-icon, .google-symbols, .material-icons, [class*="material-symbols"]',
  );
  for (const icon of Array.from(icons)) {
    for (const raw of [
      icon.getAttribute('fonticon') ?? '',
      icon.getAttribute('data-mat-icon-name') ?? '',
      icon.textContent ?? '',
    ]) {
      const clean = raw.trim().toLowerCase();
      if (clean) tokens.push(clean);
    }
  }
  return tokens;
}

function isToolControlActive(el: HTMLElement): boolean {
  if (
    el.getAttribute('aria-pressed') === 'true' ||
    el.getAttribute('aria-checked') === 'true' ||
    el.getAttribute('aria-selected') === 'true' ||
    el.classList.contains('selected') ||
    el.classList.contains('active') ||
    el.classList.contains('is-active') ||
    el.classList.contains('mdc-evolution-chip--selected') ||
    el.classList.contains('mdc-switch--selected') ||
    el.classList.contains('mdc-switch--checked') ||
    el.classList.contains('mat-mdc-slide-toggle-checked')
  ) {
    return true;
  }
  // Nested toggle switch / checkbox inside menu item (e.g. Personal Intelligence Labs switch)
  const nestedSwitch = el.querySelector<HTMLElement>(
    '[role="switch"], mat-slide-toggle, input[type="checkbox"], button.mdc-switch',
  );
  if (nestedSwitch) {
    if (
      nestedSwitch.getAttribute('aria-checked') === 'true' ||
      nestedSwitch.classList.contains('mdc-switch--selected') ||
      nestedSwitch.classList.contains('mdc-switch--checked') ||
      nestedSwitch.classList.contains('mat-mdc-slide-toggle-checked')
    ) {
      return true;
    }
    if (nestedSwitch instanceof HTMLInputElement && nestedSwitch.checked) {
      return true;
    }
  }
  // Removable active tool chip inside Gemini composer bar (e.g. `[Deep Research ×]`)
  if (
    el.closest('mat-chip, mat-chip-option, .tool-chip, [data-test-id*="tool-chip" i]') &&
    el.querySelector(
      'button[aria-label*="remove" i], button[aria-label*="close" i], button[aria-label*="移除"], button[aria-label*="取消"]',
    )
  ) {
    return true;
  }
  return false;
}

function findOverlayMenuItems(doc: Document): HTMLElement[] {
  return Array.from(
    doc.querySelectorAll<HTMLElement>(
      '.cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="menuitemcheckbox"], .cdk-overlay-container [role="menuitemradio"], .cdk-overlay-container [role="option"], .cdk-overlay-container [role="switch"], .cdk-overlay-container mat-slide-toggle, .cdk-overlay-container button',
    ),
  ).filter((el) => !isInsideGcbUi(el) && isUsableElement(el, true));
}

function findGeminiMenuTriggers(scope: HTMLElement): HTMLElement[] {
  const buttons = Array.from(
    scope.querySelectorAll<HTMLElement>('button, [role="button"]'),
  ).filter((el) => !isInsideGcbUi(el) && isUsableElement(el, false));

  const plusTriggers: HTMLElement[] = [];
  const legacyToolTriggers: HTMLElement[] = [];

  for (const btn of buttons) {
    // Skip active tool chips and their remove buttons
    if (btn.closest('mat-chip, mat-chip-option, uploader-file-preview')) continue;
    const aria = `${btn.getAttribute('aria-label') ?? ''} ${btn.getAttribute('mattooltip') ?? ''} ${btn.getAttribute('data-test-id') ?? ''}`.trim();
    if (aria && PLUS_TRIGGER_EXCLUDE_RE.test(aria) && !PLUS_TRIGGER_ARIA_RE.test(aria)) {
      continue;
    }
    const text = extractCleanText(btn);
    if (TOOLS_MENU_TRIGGER_RE.test(text)) {
      legacyToolTriggers.push(btn);
      continue;
    }
    const iconTokens = readMatIconTokens(btn);
    const hasPlusIcon = iconTokens.some(
      (tok) => tok === 'add' || tok === 'add_2' || tok === 'add_circle' || tok === 'attach_file',
    );
    const hasPlusAria =
      PLUS_TRIGGER_ARIA_RE.test(aria) ||
      btn.classList.contains('upload-card-button') ||
      Boolean(btn.closest('uploader, .leading-actions-wrapper'));
    if (hasPlusIcon || (hasPlusAria && text.length <= 2)) {
      plusTriggers.push(btn);
    }
  }

  return [...plusTriggers, ...legacyToolTriggers];
}

function collectToolsFromElements(
  elements: HTMLElement[],
  byId: Map<string, GeminiComposerToolItem>,
): void {
  for (const el of elements) {
    if (isInsideGcbUi(el) || !isUsableElement(el, true)) continue;
    const text = extractCleanText(el);
    const matched = classifyKnownTool(text);
    if (!matched) continue;

    const active = isToolControlActive(el);
    const disabled = isElementDisabled(el);
    const prev = byId.get(matched.id);
    if (!prev || (active && !prev.active)) {
      byId.set(matched.id, {
        id: matched.id,
        label: matched.canonicalLabel,
        ...(matched.subtitle ? { subtitle: matched.subtitle } : {}),
        controlType: matched.controlType,
        active,
        disabled,
        conflictsWithGcbProtocol: matched.conflictsWithGcbProtocol,
      });
    }
  }
}

function buildSnapshot(
  byId: Map<string, GeminiComposerToolItem>,
  inspectedFromMenu?: boolean,
): GeminiComposerToolsSnapshot {
  const orderMap = new Map(KNOWN_GEMINI_TOOL_DEFS.map((d, idx) => [d.id, idx]));
  const available = Array.from(byId.values()).sort(
    (a, b) => (orderMap.get(a.id) ?? 99) - (orderMap.get(b.id) ?? 99),
  );
  const activeLabels = available
    .filter((t) => t.active && t.controlType !== 'switch')
    .map((t) => t.label);
  const hasProtocolConflict = available.some((t) => t.active && t.conflictsWithGcbProtocol);
  return {
    available,
    activeLabels,
    hasProtocolConflict,
    ...(inspectedFromMenu ? { inspectedFromMenu: true } : {}),
  };
}

async function withStealthOverlay<T>(doc: Document, fn: () => Promise<T>): Promise<T> {
  let styleEl = doc.getElementById(STEALTH_TOOLS_STYLE_ID) as HTMLStyleElement | null;
  const created = !styleEl;
  if (!styleEl) {
    styleEl = doc.createElement('style');
    styleEl.id = STEALTH_TOOLS_STYLE_ID;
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
    (doc.head || doc.documentElement)?.appendChild(styleEl);
  }
  try {
    return await runWithTemporaryHostFocus(doc, fn);
  } finally {
    if (created) {
      await sleep(25);
      doc.getElementById(STEALTH_TOOLS_STYLE_ID)?.remove();
    }
  }
}

async function dismissOpenOverlays(doc: Document): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const backdrops = Array.from(doc.querySelectorAll<HTMLElement>('.cdk-overlay-backdrop'));
    if (backdrops.length > 0) {
      for (const bd of backdrops.reverse()) {
        bd.click();
      }
      await sleep(35);
      if (findOverlayMenuItems(doc).length === 0) return;
    }
    doc.body?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await sleep(35);
    if (findOverlayMenuItems(doc).length === 0) return;
  }
}

/**
 * Reads active and visible Gemini native composer tools (`Search Google`, `Create image`,
 * `Canvas`, `Deep Research`, `Guided Learning`, `Personal Intelligence`, etc.) directly from
 * `input-area-v2` (and any already-open overlay) without opening popovers or stealing focus.
 */
export function readGeminiComposerToolsSnapshot(doc: Document): GeminiComposerToolsSnapshot {
  const scope = doc.querySelector<HTMLElement>(COMPOSER_ROOT_SELECTOR) ?? doc.body;
  if (!scope) {
    return { available: [], activeLabels: [], hasProtocolConflict: false };
  }

  const byId = new Map<string, GeminiComposerToolItem>();
  const candidates = Array.from(
    scope.querySelectorAll<HTMLElement>(
      'button, [role="button"], [role="checkbox"], [role="switch"], mat-chip, mat-chip-option, [data-test-id*="tool" i], [data-test-id*="canvas" i], [data-test-id*="research" i]',
    ),
  );
  collectToolsFromElements(candidates, byId);

  const openItems = findOverlayMenuItems(doc);
  if (openItems.length > 0) {
    collectToolsFromElements(openItems, byId);
  }

  return buildSnapshot(byId, false);
}

/**
 * Stealthily opens Gemini's native `+` (or legacy `Tools`) menu to inspect all available tools
 * and their live toggle states, then closes the menu without visual flicker or focus theft.
 */
export async function inspectGeminiComposerToolsWithMenu(
  doc: Document,
): Promise<GeminiComposerToolsSnapshot> {
  const scope = doc.querySelector<HTMLElement>(COMPOSER_ROOT_SELECTOR) ?? doc.body;
  if (!scope) {
    return { available: [], activeLabels: [], hasProtocolConflict: false };
  }

  const triggers = findGeminiMenuTriggers(scope);
  if (triggers.length === 0) {
    return readGeminiComposerToolsSnapshot(doc);
  }

  return withStealthOverlay(doc, async () => {
    const byId = new Map<string, GeminiComposerToolItem>();
    const barControls = Array.from(
      scope.querySelectorAll<HTMLElement>(
        'button, [role="button"], [role="checkbox"], [role="switch"], mat-chip, mat-chip-option',
      ),
    );
    collectToolsFromElements(barControls, byId);

    let inspected = false;
    for (const trigger of triggers) {
      trigger.click();
      await sleep(90);
      const items = findOverlayMenuItems(doc);
      if (items.length > 0) {
        const beforeCount = byId.size;
        collectToolsFromElements(items, byId);
        if (byId.size > beforeCount || items.some((el) => Boolean(classifyKnownTool(extractCleanText(el))))) {
          inspected = true;
        }
        await dismissOpenOverlays(doc);
        if (inspected) break;
      } else {
        await dismissOpenOverlays(doc);
      }
    }

    return buildSnapshot(byId, inspected);
  });
}

/**
 * Toggles a Gemini native composer tool (either directly via an active chip on the composer bar
 * or inside Gemini's native `+` / `Tools` menu) while preserving Workbench focus.
 */
export async function toggleGeminiComposerTool(
  doc: Document,
  toolIdOrLabel: string,
): Promise<GeminiComposerToolsSnapshot> {
  const scope = doc.querySelector<HTMLElement>(COMPOSER_ROOT_SELECTOR) ?? doc.body;
  if (!scope) {
    return { available: [], activeLabels: [], hasProtocolConflict: false };
  }

  const targetLower = toolIdOrLabel.trim().toLowerCase();
  const targetDef =
    KNOWN_GEMINI_TOOL_DEFS.find(
      (d) =>
        d.id === targetLower ||
        d.canonicalLabel.toLowerCase() === targetLower ||
        d.matchRe.test(targetLower),
    ) ?? null;

  const matchesTarget = (raw: string): boolean => {
    if (targetDef) {
      return targetDef.matchRe.test(raw);
    }
    return raw.toLowerCase().includes(targetLower);
  };

  // 1. Direct chip / button inside composer bar (including active chip's dismiss button)
  const directControls = Array.from(
    scope.querySelectorAll<HTMLElement>(
      'button, [role="button"], [role="checkbox"], [role="switch"], mat-chip, mat-chip-option',
    ),
  );
  for (const ctrl of directControls) {
    if (isInsideGcbUi(ctrl) || !isUsableElement(ctrl, false)) continue;
    const text = extractCleanText(ctrl);
    if (!matchesTarget(text)) continue;

    const dismissBtn = isToolControlActive(ctrl)
      ? ctrl.querySelector<HTMLButtonElement>(
          'button[aria-label*="remove" i], button[aria-label*="close" i], button[aria-label*="移除"], button[aria-label*="取消"]',
        )
      : null;

    runWithTemporaryHostFocus(doc, () => {
      (dismissBtn ?? ctrl).click();
    });
    await sleep(85);
    return readGeminiComposerToolsSnapshot(doc);
  }

  // 2. Open native `+` or legacy `Tools` menu stealthily, click matching tool / switch, then read state
  const triggers = findGeminiMenuTriggers(scope);
  if (triggers.length === 0) {
    return readGeminiComposerToolsSnapshot(doc);
  }

  return withStealthOverlay(doc, async () => {
    const byId = new Map<string, GeminiComposerToolItem>();
    let foundAndClicked = false;
    let inspected = false;

    for (const trigger of triggers) {
      trigger.click();
      await sleep(100);

      const menuItems = findOverlayMenuItems(doc);
      const hit = menuItems.find((item) => matchesTarget(extractCleanText(item)));
      if (hit) {
        const clickTarget =
          hit.querySelector<HTMLElement>('[role="switch"], button.mdc-switch, input[type="checkbox"]') ??
          hit;
        clickTarget.click();
        foundAndClicked = true;
        await sleep(100);

        const afterItems = findOverlayMenuItems(doc);
        if (afterItems.length > 0) {
          collectToolsFromElements(afterItems, byId);
          inspected = true;
          await dismissOpenOverlays(doc);
        }
        break;
      }

      if (menuItems.length > 0) {
        collectToolsFromElements(menuItems, byId);
        inspected = true;
      }
      await dismissOpenOverlays(doc);
    }

    const barControls = Array.from(
      scope.querySelectorAll<HTMLElement>(
        'button, [role="button"], [role="checkbox"], [role="switch"], mat-chip, mat-chip-option',
      ),
    );
    collectToolsFromElements(barControls, byId);

    if (!foundAndClicked && byId.size === 0) {
      return readGeminiComposerToolsSnapshot(doc);
    }
    return buildSnapshot(byId, inspected);
  });
}
