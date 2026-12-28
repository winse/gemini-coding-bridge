import { runAllowingProgrammaticComposerWrite } from '../../inpage/composer-send-lock';
import { runWithTemporaryHostFocus } from '../../inpage/focus-guard';

const NORMALIZE_CACHE_MAX = 4;
const normalizedPayloadCache = new Map<string, string>();
const NON_EMPTY_PAYLOAD_CHAR_RE = /[^\u200B-\u200D\uFEFF\u00A0\s]/;

export function normalizeComparablePayload(raw: string): string {
  if (!raw) return '';
  const cached = normalizedPayloadCache.get(raw);
  if (cached !== undefined) {
    return cached;
  }
  const normalized = raw.replace(/[\u200B-\u200D\uFEFF\u00A0\s]+/g, '');
  // Cache large payloads (e.g. 50-320 KiB tool envelopes) polled repeatedly every 50ms in sender loops.
  if (raw.length >= 256) {
    if (normalizedPayloadCache.size >= NORMALIZE_CACHE_MAX) {
      const oldestKey = normalizedPayloadCache.keys().next().value;
      if (oldestKey !== undefined) normalizedPayloadCache.delete(oldestKey);
    }
    normalizedPayloadCache.set(raw, normalized);
  }
  return normalized;
}

export function isSamePayloadText(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return NON_EMPTY_PAYLOAD_CHAR_RE.test(a);
  const na = normalizeComparablePayload(a);
  const nb = normalizeComparablePayload(b);
  return na.length > 0 && na === nb;
}

export function userTurnMatchesPayload(
  lastUserText: string | undefined,
  targetText: string,
): boolean {
  if (!lastUserText || !targetText) return false;
  if (lastUserText === targetText) return NON_EMPTY_PAYLOAD_CHAR_RE.test(targetText);
  const nu = normalizeComparablePayload(lastUserText);
  const nt = normalizeComparablePayload(targetText);
  if (!nu || !nt) return false;
  if (nu === nt) return true;
  const stripped = nu.replace(/^(?:yousaid|你说|你說)/i, '');
  if (stripped === nt) return true;
  return nt.length >= 24 && (nu.endsWith(nt) || nu.includes(nt));
}

const COMPOSER_BLOCK_TAGS = new Set([
  'P',
  'DIV',
  'LI',
  'PRE',
  'BLOCKQUOTE',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
]);

function isInterBlockWhitespaceTextNode(node: Node): boolean {
  const v = node.nodeValue ?? '';
  if (!v || !/^[\s\u00A0]+$/.test(v)) return false;
  const prev = node.previousSibling;
  const next = node.nextSibling;
  const prevIsBlock =
    prev?.nodeType === 1 && COMPOSER_BLOCK_TAGS.has((prev as HTMLElement).tagName);
  const nextIsBlock =
    next?.nodeType === 1 && COMPOSER_BLOCK_TAGS.has((next as HTMLElement).tagName);
  return prevIsBlock || nextIsBlock;
}

function serializeComposerNode(node: Node, out: string[], isRoot: boolean): void {
  if (node.nodeType === 3) {
    if (isInterBlockWhitespaceTextNode(node)) return;
    const v = node.nodeValue ?? '';
    if (v) out.push(v);
    return;
  }
  if (node.nodeType !== 1) return;
  const el = node as HTMLElement;
  const tag = el.tagName;
  if (tag === 'STYLE' || tag === 'SCRIPT' || tag === 'NOSCRIPT') return;
  if (tag === 'BR') {
    const parent = el.parentElement;
    const soleBreakInBlock =
      Boolean(parent && COMPOSER_BLOCK_TAGS.has(parent.tagName)) &&
      parent!.childNodes.length === 1;
    if (!soleBreakInBlock) {
      out.push('\n');
    }
    return;
  }
  const isBlock = !isRoot && COMPOSER_BLOCK_TAGS.has(tag);
  if (isBlock && out.length > 0 && !out[out.length - 1]!.endsWith('\n')) {
    out.push('\n');
  }
  const beforeLen = out.length;
  for (const child of Array.from(el.childNodes)) {
    serializeComposerNode(child, out, false);
  }
  if (isBlock) {
    if (out.length === beforeLen) {
      out.push('\n');
    } else if (!out[out.length - 1]!.endsWith('\n')) {
      out.push('\n');
    }
  }
}

/**
 * Reads composer text while preserving block-element newlines (`<p>`, `<div>`, `<br>`)
 * inside contenteditable editors such as Gemini's Quill `.ql-editor`.
 */
export function readComposerInputText(inputEl: HTMLElement): string {
  if (inputEl instanceof HTMLTextAreaElement || inputEl instanceof HTMLInputElement) {
    return inputEl.value.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
  }
  const out: string[] = [];
  serializeComposerNode(inputEl, out, true);
  return out
    .join('')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\r\n/g, '\n')
    .trim();
}

export function selectAllInContentEditable(doc: Document, inputEl: HTMLElement): void {
  const sel = doc.getSelection?.();
  if (!sel) return;
  const range = doc.createRange();
  range.selectNodeContents(inputEl);
  sel.removeAllRanges();
  sel.addRange(range);
}

function isFocusWithin(doc: Document, inputEl: HTMLElement): boolean {
  const active = doc.activeElement;
  return active === inputEl || (active instanceof Node && inputEl.contains(active));
}

function clearContentEditable(doc: Document, inputEl: HTMLElement): boolean {
  const currentText = (inputEl.textContent ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '');
  if (!currentText) {
    selectAllInContentEditable(doc, inputEl);
    return false;
  }
  selectAllInContentEditable(doc, inputEl);
  try {
    if (typeof doc.execCommand === 'function') {
      if (isFocusWithin(doc, inputEl)) {
        doc.execCommand('selectAll', false);
      }
      doc.execCommand('delete', false);
    }
  } catch {
    // Fall through to hard DOM clear below
  }
  const remaining = (inputEl.textContent ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '');
  let usedHardClear = false;
  if (remaining.length > 0) {
    inputEl.replaceChildren();
    usedHardClear = true;
  }
  selectAllInContentEditable(doc, inputEl);
  return usedHardClear;
}

export function clearComposer(doc: Document, inputEl: HTMLElement): void {
  runWithTemporaryHostFocus(doc, () =>
    runAllowingProgrammaticComposerWrite(doc, () => {
      inputEl.focus();
      if (inputEl instanceof HTMLTextAreaElement || inputEl instanceof HTMLInputElement) {
        const proto =
          inputEl instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) {
          setter.call(inputEl, '');
        } else {
          inputEl.value = '';
        }
        inputEl.dispatchEvent(
          new InputEvent('input', {
            bubbles: true,
            inputType: 'deleteContentBackward',
            data: null,
          }),
        );
        inputEl.dispatchEvent(new Event('change', { bubbles: true }));
        return;
      }

      const hadTextBefore =
        (inputEl.textContent ?? '').replace(/[\u200B-\u200D\uFEFF]/g, '').length > 0;
      const usedHardClear = clearContentEditable(doc, inputEl);
      if (usedHardClear || (hadTextBefore && typeof doc.execCommand !== 'function')) {
        inputEl.dispatchEvent(
          new InputEvent('input', {
            bubbles: true,
            inputType: 'deleteContentBackward',
            data: null,
          }),
        );
      }
      inputEl.dispatchEvent(new Event('change', { bubbles: true }));
    }),
  );
}

function insertContentEditableText(doc: Document, inputEl: HTMLElement, text: string): boolean {
  if (typeof doc.execCommand !== 'function') return false;
  try {
    inputEl.focus();
    clearContentEditable(doc, inputEl);
    doc.execCommand('insertText', false, text);
    if (isSamePayloadText(inputEl.textContent ?? '', text)) {
      return true;
    }
    // Never leave partial/duplicated Quill nodes behind when execCommand fails to match `text`.
    inputEl.replaceChildren();
    return false;
  } catch {
    return false;
  }
}

export function populateComposer(doc: Document, inputEl: HTMLElement, text: string): void {
  runWithTemporaryHostFocus(doc, () =>
    runAllowingProgrammaticComposerWrite(doc, () => {
      inputEl.focus();
      if (inputEl instanceof HTMLTextAreaElement || inputEl instanceof HTMLInputElement) {
        const proto =
          inputEl instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype
            : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
        if (setter) {
          setter.call(inputEl, text);
        } else {
          inputEl.value = text;
        }
        inputEl.dispatchEvent(new Event('input', { bubbles: true }));
        inputEl.dispatchEvent(new Event('change', { bubbles: true }));
        return;
      }

      // Prefer native execCommand('insertText') so Quill / Angular ControlValueAccessor syncs immediately
      // (especially after multimodal image pastes or multi-line GCB/1 result envelopes).
      if (insertContentEditableText(doc, inputEl, text)) {
        inputEl.dispatchEvent(new Event('change', { bubbles: true }));
        return;
      }

      inputEl.textContent = text;
      inputEl.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          inputType: 'insertText',
          data: text,
        }),
      );
      inputEl.dispatchEvent(new Event('change', { bubbles: true }));
    }),
  );
}

export function nudgeComposerInput(doc: Document, inputEl: HTMLElement, text: string): void {
  runWithTemporaryHostFocus(doc, () =>
    runAllowingProgrammaticComposerWrite(doc, () => {
      inputEl.focus();
      if (inputEl instanceof HTMLTextAreaElement || inputEl instanceof HTMLInputElement) {
        inputEl.dispatchEvent(new Event('input', { bubbles: true }));
        inputEl.dispatchEvent(new Event('change', { bubbles: true }));
        return;
      }

      // Always attempt native execCommand('insertText') re-sync when a previous send click was a no-op
      // or Quill/Angular ControlValueAccessor fell out of sync (even if .ql-blank is already removed).
      if (insertContentEditableText(doc, inputEl, text)) {
        inputEl.dispatchEvent(new Event('change', { bubbles: true }));
        return;
      }

      inputEl.textContent = text;
      inputEl.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          inputType: 'insertText',
          data: text,
        }),
      );
      inputEl.dispatchEvent(new Event('change', { bubbles: true }));
    }),
  );
}
