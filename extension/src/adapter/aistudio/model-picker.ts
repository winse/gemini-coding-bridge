import { ModelPickerSnapshot } from '../../runtime-messages';
import { isInsideGcbUi } from '../common/dom';
import {
  escapeRegExp,
  EXCLUDED_MENU_BUTTON_RE,
  extractCleanText,
  ICON_LIGATURE_NOISE,
  isHiddenForMenu,
  isIconFontElement,
  looksLikeExcludedTrigger,
  THINKING_LEVEL_TRIGGER_RE,
} from '../common/model-picker-shared';

const AISTUDIO_RUN_SETTINGS_CONTAINER_SELECTORS = [
  'ms-right-side-panel',
  'ms-run-settings',
  'ms-prompt-run-settings',
  '[data-test-id*="run-settings" i]',
  '[aria-label*="Run settings" i]',
  '.right-panel',
  'aside',
];

const AISTUDIO_MODEL_CARD_SELECTORS = [
  'ms-model-selector-v3',
  'ms-model-selector',
  '[data-test-id*="model-selector" i]',
  '[data-test-id*="model-card" i]',
  '.model-selector-card',
  'button[aria-label*="Select model" i]',
  'mat-select[aria-label*="Model" i]',
];

const AISTUDIO_THINKING_CONTROL_SELECTORS = [
  'ms-thinking-level',
  '[data-test-id*="thinking-level" i]',
  '[data-test-id*="thinking" i] mat-select',
  '[data-test-id*="thinking" i] [role="combobox"]',
  '[data-test-id*="thinking" i] select',
  'mat-select[aria-label*="Thinking" i]',
  '[role="combobox"][aria-label*="Thinking" i]',
  'select[aria-label*="Thinking" i]',
];

const AISTUDIO_MODEL_ID_RE =
  /^(?:models\/)?(?:gemini|gemma|imagen|veo|learnlm|nano|aqa|text-embedding)-[a-z0-9._-]+$/i;

const AISTUDIO_MODEL_NAME_RE = /^(?:Gemini|Gemma|Imagen|Veo|LearnLM)\b/i;

const AISTUDIO_RUN_SETTINGS_HEADING_RE = /^(?:run\s*settings|model\s*settings|运行设置)$/i;

const AISTUDIO_SECTION_NOISE_RE =
  /^(?:run\s*settings|model\s*settings|get\s*code|system\s*instructions|thinking\s*level|thinking\s*budget|thinking|tools|advanced\s*settings|structured\s*outputs|code\s*execution|function\s*calling|grounding(?:\s+with\s+google\s+search)?|url\s*context|temperature|top\s*p|output\s*length|safety\s*settings|edit|reset|close|new|preview|experimental)$/i;

const BLOCK_TAG_NAMES = new Set([
  'div',
  'p',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'section',
  'header',
  'article',
  'footer',
  'dt',
  'dd',
  'tr',
  'label',
]);

function isInsideAIStudioConversation(el: HTMLElement): boolean {
  return Boolean(
    el.closest(
      'ms-chat-turn, ms-prompt-box, ms-code-assistant-chat, ms-prompt-input-wrapper, [data-turn-role], .chat-turn-container, textarea, pre, code',
    ),
  );
}

function isCandidatePanelElement(el: HTMLElement, allowHidden: boolean): boolean {
  if (isInsideGcbUi(el) || isInsideAIStudioConversation(el)) return false;
  if (!allowHidden && isHiddenForMenu(el)) return false;
  return true;
}

function collectBlockLines(el: HTMLElement): string[] {
  const lines: string[] = [];
  let inlineBuf: string[] = [];

  const flush = () => {
    if (inlineBuf.length === 0) return;
    const joined = inlineBuf.join(' ').replace(/\s+/g, ' ').trim();
    inlineBuf = [];
    if (joined && !ICON_LIGATURE_NOISE.has(joined.toLowerCase())) {
      lines.push(joined);
    }
  };

  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      const t = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (t && !ICON_LIGATURE_NOISE.has(t.toLowerCase())) {
        inlineBuf.push(t);
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const elem = node as HTMLElement;
    const tag = elem.tagName.toLowerCase();
    if (
      tag === 'mat-icon' ||
      tag === 'svg' ||
      tag === 'script' ||
      tag === 'style' ||
      elem.getAttribute('aria-hidden') === 'true' ||
      elem.classList.contains('cdk-visually-hidden') ||
      elem.classList.contains('sr-only') ||
      isIconFontElement(elem)
    ) {
      return;
    }
    if (tag === 'br') {
      flush();
      return;
    }
    const isBlock = BLOCK_TAG_NAMES.has(tag);
    if (isBlock) flush();
    for (const child of Array.from(elem.childNodes)) {
      walk(child);
    }
    if (isBlock) flush();
  };

  walk(el);
  flush();
  return lines;
}

function isValidAIStudioModelTitleCandidate(line: string): boolean {
  const clean = line.replace(/\s+/g, ' ').trim();
  if (!clean || clean.length < 2 || clean.length > 56) return false;
  if (AISTUDIO_MODEL_ID_RE.test(clean)) return false;
  if (AISTUDIO_SECTION_NOISE_RE.test(clean)) return false;
  if (EXCLUDED_MENU_BUTTON_RE.test(clean)) return false;
  if (looksLikeExcludedTrigger(clean)) return false;
  const wordCount = clean.split(/\s+/).length;
  if (wordCount >= 7 || (/[.,;!?。！？]$/.test(clean) && wordCount >= 4)) return false;
  return true;
}

function parseAIStudioModelLines(
  lines: readonly string[],
  opts?: { strictComponent?: boolean },
): { modelName: string | null; modelId: string | null } {
  let modelId: string | null = null;
  let idIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    const line = (lines[i] ?? '').trim();
    if (AISTUDIO_MODEL_ID_RE.test(line)) {
      modelId = line.replace(/^models\//i, '');
      idIndex = i;
      break;
    }
  }

  if (idIndex > 0) {
    for (let i = idIndex - 1; i >= 0; i -= 1) {
      const candidate = (lines[i] ?? '').trim();
      if (isValidAIStudioModelTitleCandidate(candidate)) {
        return { modelName: candidate, modelId };
      }
    }
  }

  for (const line of lines) {
    const candidate = line.trim();
    if (AISTUDIO_MODEL_NAME_RE.test(candidate) && isValidAIStudioModelTitleCandidate(candidate)) {
      return { modelName: candidate, modelId };
    }
  }

  if (opts?.strictComponent) {
    for (const line of lines) {
      const candidate = line.trim();
      if (isValidAIStudioModelTitleCandidate(candidate)) {
        return { modelName: candidate, modelId };
      }
    }
  }

  if (modelId) {
    return { modelName: modelId, modelId };
  }
  return { modelName: null, modelId: null };
}

function findAIStudioRunSettingsRoot(doc: Document, allowHidden: boolean): HTMLElement | null {
  for (const sel of AISTUDIO_RUN_SETTINGS_CONTAINER_SELECTORS) {
    const candidates = Array.from(doc.querySelectorAll<HTMLElement>(sel));
    for (const el of candidates) {
      if (!isCandidatePanelElement(el, allowHidden)) continue;
      if (el.querySelector('ms-chat-turn, [data-turn-role]')) continue;
      const text = el.textContent ?? '';
      if (
        /run\s*settings|thinking\s*level|system\s*instructions/i.test(text) ||
        Boolean(el.querySelector('ms-model-selector, ms-model-selector-v3, [data-test-id*="model-selector" i]'))
      ) {
        return el;
      }
    }
  }

  const headingNodes = Array.from(doc.querySelectorAll<HTMLElement>('h1, h2, h3, h4, header, span, div, p'));
  for (const node of headingNodes) {
    if (!isCandidatePanelElement(node, allowHidden)) continue;
    if (node.childElementCount > 2) continue;
    const headingText = extractCleanText(node);
    if (!AISTUDIO_RUN_SETTINGS_HEADING_RE.test(headingText)) continue;
    let cur: HTMLElement | null = node.parentElement;
    let depth = 0;
    while (cur && cur !== doc.body && depth < 6) {
      if (!isInsideGcbUi(cur) && !cur.querySelector('ms-chat-turn, [data-turn-role]')) {
        const txt = cur.textContent ?? '';
        if (
          /system\s*instructions|thinking\s*level|tools|gemini/i.test(txt) ||
          Boolean(cur.querySelector('ms-model-selector, ms-model-selector-v3'))
        ) {
          return cur;
        }
      }
      cur = cur.parentElement;
      depth += 1;
    }
  }

  return null;
}

function extractAIStudioModelFromRoot(
  root: HTMLElement | Document,
  allowHidden: boolean,
): { modelName: string | null; modelId: string | null } {
  for (const sel of AISTUDIO_MODEL_CARD_SELECTORS) {
    const matches = Array.from(root.querySelectorAll<HTMLElement>(sel));
    for (const el of matches) {
      if (!isCandidatePanelElement(el, allowHidden)) continue;
      const explicitTitleEl = el.querySelector<HTMLElement>(
        '.model-name, .model-title, .title, .name, h2, h3, .mat-mdc-select-min-line, .mat-mdc-select-value-text',
      );
      const explicitIdEl = el.querySelector<HTMLElement>(
        '.model-id, .subtitle, [class*="model-id"], [class*="subtitle"]',
      );
      const explicitLines: string[] = [];
      if (explicitTitleEl) {
        const t = extractCleanText(explicitTitleEl);
        if (t) explicitLines.push(t);
      }
      if (explicitIdEl) {
        const idTxt = extractCleanText(explicitIdEl);
        if (idTxt) explicitLines.push(idTxt);
      }
      const blockLines = collectBlockLines(el);
      const parsed = parseAIStudioModelLines(
        explicitLines.length > 0 ? [...explicitLines, ...blockLines] : blockLines,
        { strictComponent: true },
      );
      if (parsed.modelName) {
        return parsed;
      }
    }
  }

  const slugCandidates = Array.from(root.querySelectorAll<HTMLElement>('span, div, p, code, small'));
  for (const node of slugCandidates) {
    if (!isCandidatePanelElement(node, allowHidden)) continue;
    if (node.childElementCount > 1) continue;
    const raw = extractCleanText(node);
    if (!AISTUDIO_MODEL_ID_RE.test(raw)) continue;
    let container: HTMLElement | null = node.parentElement;
    let depth = 0;
    while (container && container !== root && depth < 4) {
      const lines = collectBlockLines(container);
      const parsed = parseAIStudioModelLines(lines);
      if (parsed.modelName && parsed.modelName !== parsed.modelId) {
        return parsed;
      }
      if (container.tagName.toLowerCase() === 'button') break;
      container = container.parentElement;
      depth += 1;
    }
    const modelId = raw.replace(/^models\//i, '');
    return { modelName: modelId, modelId };
  }

  if (root !== root.ownerDocument) {
    const textNodes = Array.from(root.querySelectorAll<HTMLElement>('button, h2, h3, strong, span, div, p'));
    for (const node of textNodes) {
      if (!isCandidatePanelElement(node, allowHidden)) continue;
      if (node.childElementCount > 2) continue;
      const text = extractCleanText(node);
      if (AISTUDIO_MODEL_NAME_RE.test(text) && isValidAIStudioModelTitleCandidate(text)) {
        return { modelName: text, modelId: null };
      }
    }
  }

  return { modelName: null, modelId: null };
}

function readControlSelectedValue(el: HTMLElement): string | null {
  const tag = el.tagName.toLowerCase();
  if (tag === 'select') {
    const sel = el as HTMLSelectElement;
    const optText = sel.selectedOptions?.[0]?.textContent?.replace(/\s+/g, ' ').trim();
    return optText || sel.value?.trim() || null;
  }
  const role = (el.getAttribute('role') ?? '').toLowerCase();
  if (role === 'switch' || role === 'checkbox' || tag === 'mat-slide-toggle') {
    return null;
  }
  const valueNode = el.querySelector<HTMLElement>(
    '.mat-mdc-select-min-line, .mat-mdc-select-value-text, .mat-select-min-line, .mat-select-value-text, [class*="select-value"]',
  );
  if (valueNode) {
    const v = extractCleanText(valueNode);
    if (v) return v;
  }
  const text = extractCleanText(el);
  return text || null;
}

function isValidAIStudioThinkingLevelValue(value: string | null | undefined): string | null {
  const clean = (value ?? '').replace(/\s+/g, ' ').trim();
  if (!clean || clean.length > 24) return null;
  if (THINKING_LEVEL_TRIGGER_RE.test(clean) || AISTUDIO_SECTION_NOISE_RE.test(clean)) return null;
  if (EXCLUDED_MENU_BUTTON_RE.test(clean)) return null;
  if (clean.split(/\s+/).length > 3) return null;
  return clean;
}

function extractAIStudioThinkingLevel(
  root: HTMLElement | Document,
  allowHidden: boolean,
): string | null {
  for (const sel of AISTUDIO_THINKING_CONTROL_SELECTORS) {
    const matches = Array.from(root.querySelectorAll<HTMLElement>(sel));
    for (const el of matches) {
      if (!isCandidatePanelElement(el, allowHidden)) continue;
      const innerControl = el.matches('select, mat-select, [role="combobox"], button[aria-haspopup]')
        ? el
        : el.querySelector<HTMLElement>('select, mat-select, [role="combobox"], button[aria-haspopup]');
      const raw = readControlSelectedValue(innerControl ?? el);
      const valid = isValidAIStudioThinkingLevelValue(raw);
      if (valid) return valid;
    }
  }

  const labelNodes = Array.from(root.querySelectorAll<HTMLElement>('label, span, div, p, h3, h4'));
  for (const node of labelNodes) {
    if (!isCandidatePanelElement(node, allowHidden)) continue;
    if (node.childElementCount > 2) continue;
    const labelText = extractCleanText(node);
    if (!labelText || labelText.length > 36 || !THINKING_LEVEL_TRIGGER_RE.test(labelText)) continue;

    let group: HTMLElement | null = node.parentElement;
    let depth = 0;
    while (group && group !== root && depth < 3) {
      const controls = Array.from(
        group.querySelectorAll<HTMLElement>(
          'select, mat-select, [role="combobox"], button[aria-haspopup], .mat-mdc-select-value-text, .mat-mdc-select-min-line',
        ),
      );
      for (const ctrl of controls) {
        if (!isCandidatePanelElement(ctrl, allowHidden)) continue;
        const raw = readControlSelectedValue(ctrl);
        const valid = isValidAIStudioThinkingLevelValue(raw);
        if (valid) return valid;
      }
      group = group.parentElement;
      depth += 1;
    }
  }

  return null;
}

/**
 * Reads the currently active model name, model ID, and Thinking level from Google AI Studio's
 * Run settings panel in strictly read-only mode (never clicks or mutates page controls).
 */
export function readAIStudioRunSettingsModelSnapshot(doc: Document): ModelPickerSnapshot {
  const attempt = (allowHidden: boolean): ModelPickerSnapshot | null => {
    const panelRoot = findAIStudioRunSettingsRoot(doc, allowHidden);
    let modelInfo = panelRoot
      ? extractAIStudioModelFromRoot(panelRoot, allowHidden)
      : { modelName: null, modelId: null };
    if (!modelInfo.modelName) {
      modelInfo = extractAIStudioModelFromRoot(doc, allowHidden);
    }
    if (!modelInfo.modelName) {
      return null;
    }
    const thinkingLevel = extractAIStudioThinkingLevel(panelRoot ?? doc, allowHidden);
    let currentLabel = modelInfo.modelName;
    if (thinkingLevel) {
      const endsWithLevel = new RegExp(`(?:^|\\s)${escapeRegExp(thinkingLevel)}$`, 'i').test(currentLabel);
      if (!endsWithLevel) {
        currentLabel = `${currentLabel} ${thinkingLevel}`;
      }
    }
    return {
      currentLabel,
      options: [],
      readOnly: true,
      ...(modelInfo.modelId ? { modelId: modelInfo.modelId } : {}),
    };
  };

  return attempt(false) ?? attempt(true) ?? { currentLabel: null, options: [], readOnly: true };
}
