import { runWithTemporaryHostFocus } from '../../inpage/focus-guard';
import { isInsideGcbUi } from '../common/dom';
import { extractCleanText, isElementDisabled, isUsableElement } from '../common/model-picker-shared';

export interface GeminiComposerToolItem {
  id: string;
  label: string;
  active: boolean;
  disabled?: boolean;
  /** True when leaving this tool active during multi-round GCB Agent coding breaks ```gcb protocol output. */
  conflictsWithGcbProtocol?: boolean;
}

export interface GeminiComposerToolsSnapshot {
  available: GeminiComposerToolItem[];
  activeLabels: string[];
  hasProtocolConflict: boolean;
}

const KNOWN_TOOL_DEFS: readonly {
  id: string;
  matchRe: RegExp;
  canonicalLabel: string;
  conflictsWithGcbProtocol: boolean;
}[] = [
  {
    id: 'deep-research',
    matchRe: /\bdeep\s*research\b|深度研究|深入研究/i,
    canonicalLabel: 'Deep Research',
    conflictsWithGcbProtocol: true,
  },
  {
    id: 'canvas',
    matchRe: /\bcanvas\b|画布|畫布/i,
    canonicalLabel: 'Canvas',
    conflictsWithGcbProtocol: false,
  },
  {
    id: 'create-images',
    matchRe: /\b(?:imagen|create\s*images?|image\s*generation)\b|生成图片|创建图像|圖像生成/i,
    canonicalLabel: 'Imagen',
    conflictsWithGcbProtocol: false,
  },
  {
    id: 'create-video',
    matchRe: /\b(?:veo|create\s*videos?|video\s*generation)\b|生成视频|影片生成/i,
    canonicalLabel: 'Veo',
    conflictsWithGcbProtocol: true,
  },
];

const COMPOSER_ROOT_SELECTOR =
  'input-area-v2, input-container, .input-area-container, chat-input, .gemini-composer, form';

const TOOLS_MENU_TRIGGER_RE = /^(?:tools|toolbox|工具|功能)(?:$|[\s▾▼])/i;

function classifyKnownTool(rawLabel: string): (typeof KNOWN_TOOL_DEFS)[number] | null {
  const clean = rawLabel.replace(/\s+/g, ' ').trim();
  if (!clean || clean.length > 48) return null;
  for (const def of KNOWN_TOOL_DEFS) {
    if (def.matchRe.test(clean)) {
      return def;
    }
  }
  return null;
}

function isToolControlActive(el: HTMLElement): boolean {
  if (
    el.getAttribute('aria-pressed') === 'true' ||
    el.getAttribute('aria-checked') === 'true' ||
    el.getAttribute('aria-selected') === 'true' ||
    el.classList.contains('selected') ||
    el.classList.contains('active') ||
    el.classList.contains('is-active') ||
    el.classList.contains('mdc-evolution-chip--selected')
  ) {
    return true;
  }
  // Removable active tool chip inside Gemini composer bar (e.g. `[Deep Research ×]`)
  if (
    el.closest('mat-chip, mat-chip-option, .tool-chip, [data-test-id*="tool-chip" i]') &&
    el.querySelector('button[aria-label*="remove" i], button[aria-label*="close" i], button[aria-label*="移除"], button[aria-label*="取消"]')
  ) {
    return true;
  }
  return false;
}

/**
 * Reads active and visible Gemini native composer tools (`Canvas`, `Deep Research`, etc.)
 * directly from `input-area-v2` without opening popovers or stealing focus.
 */
export function readGeminiComposerToolsSnapshot(doc: Document): GeminiComposerToolsSnapshot {
  const scope = doc.querySelector<HTMLElement>(COMPOSER_ROOT_SELECTOR) ?? doc.body;
  if (!scope) {
    return { available: [], activeLabels: [], hasProtocolConflict: false };
  }

  const byId = new Map<string, GeminiComposerToolItem>();
  const candidates = scope.querySelectorAll<HTMLElement>(
    'button, [role="button"], [role="checkbox"], [role="switch"], mat-chip, mat-chip-option, [data-test-id*="tool" i], [data-test-id*="canvas" i], [data-test-id*="research" i]',
  );

  for (const el of Array.from(candidates)) {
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
        active,
        disabled,
        conflictsWithGcbProtocol: matched.conflictsWithGcbProtocol,
      });
    }
  }

  const available = Array.from(byId.values());
  const activeLabels = available.filter((t) => t.active).map((t) => t.label);
  const hasProtocolConflict = available.some((t) => t.active && t.conflictsWithGcbProtocol);
  return {
    available,
    activeLabels,
    hasProtocolConflict,
  };
}

/**
 * Toggles a Gemini native composer tool (either directly on the composer bar or inside the
 * native `Tools / 工具` menu) while preserving Workbench focus via `HostFocusGuard`.
 */
export async function toggleGeminiComposerTool(
  doc: Document,
  toolIdOrLabel: string,
): Promise<GeminiComposerToolsSnapshot> {
  const scope = doc.querySelector<HTMLElement>(COMPOSER_ROOT_SELECTOR) ?? doc.body;
  const targetLower = toolIdOrLabel.trim().toLowerCase();
  const targetDef =
    KNOWN_TOOL_DEFS.find(
      (d) => d.id === targetLower || d.canonicalLabel.toLowerCase() === targetLower || d.matchRe.test(targetLower),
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
    await new Promise((r) => setTimeout(r, 80));
    return readGeminiComposerToolsSnapshot(doc);
  }

  // 2. Fallback: open native `Tools / 工具` menu trigger stealthily, click matching item, close if needed
  const toolsTrigger = directControls.find((ctrl) => {
    if (isInsideGcbUi(ctrl) || !isUsableElement(ctrl, false)) return false;
    const txt = extractCleanText(ctrl);
    return TOOLS_MENU_TRIGGER_RE.test(txt);
  });

  if (toolsTrigger) {
    runWithTemporaryHostFocus(doc, () => {
      toolsTrigger.click();
    });
    await new Promise((r) => setTimeout(r, 100));

    const menuItems = Array.from(
      doc.querySelectorAll<HTMLElement>(
        '.cdk-overlay-container [role="menuitem"], .cdk-overlay-container [role="menuitemcheckbox"], .cdk-overlay-container [role="option"], .cdk-overlay-container button',
      ),
    );
    const hit = menuItems.find((item) => !isInsideGcbUi(item) && matchesTarget(extractCleanText(item)));
    if (hit) {
      runWithTemporaryHostFocus(doc, () => {
        hit.click();
      });
      await new Promise((r) => setTimeout(r, 90));
    } else {
      // Dismiss menu cleanly
      doc.body?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    }
  }

  return readGeminiComposerToolsSnapshot(doc);
}
