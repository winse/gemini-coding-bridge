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

function insertContentEditableText(doc: Document, inputEl: HTMLElement, text: string): boolean {
  if (typeof doc.execCommand !== 'function') return false;
  try {
    inputEl.focus();
    const sel = doc.getSelection?.();
    if (sel) {
      const range = doc.createRange();
      range.selectNodeContents(inputEl);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    doc.execCommand('insertText', false, text);
    return isSamePayloadText(inputEl.textContent ?? '', text);
  } catch {
    return false;
  }
}

export function populateComposer(doc: Document, inputEl: HTMLElement, text: string): void {
  runWithTemporaryHostFocus(doc, () => {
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
  });
}

export function nudgeComposerInput(doc: Document, inputEl: HTMLElement, text: string): void {
  runWithTemporaryHostFocus(doc, () => {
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
  });
}
