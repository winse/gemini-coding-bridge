import { runAllowingProgrammaticComposerWrite } from '../../inpage/composer-send-lock';
import { runWithTemporaryHostFocus } from '../../inpage/focus-guard';
import { isInsideGcbUi, queryFirstVisible } from '../common/dom';
import { CaretViewportRect } from '../../workbench/textarea-caret';
import { GEMINI_SELECTORS } from './selectors';

export interface ContentEditableCaretTokenContext {
  inputEl: HTMLElement;
  blockEl: HTMLElement;
  /** Full plain text of the active paragraph/block inside `rich-textarea`. */
  blockText: string;
  /** Character offset of the collapsed caret inside `blockText`. */
  caretOffset: number;
  /** Viewport coordinates of the caret (or paragraph start on an empty `<p><br></p>`). */
  caretRect: CaretViewportRect;
}

function findEnclosingComposerBlock(inputEl: HTMLElement, startNode: Node): HTMLElement {
  let cur: Node | null = startNode;
  while (cur && cur !== inputEl) {
    if (cur.nodeType === Node.ELEMENT_NODE) {
      const el = cur as HTMLElement;
      const tag = el.tagName.toLowerCase();
      if (tag === 'p' || tag === 'div' || tag === 'li') {
        return el;
      }
    }
    cur = cur.parentNode;
  }
  return inputEl;
}

function computeCaretOffsetWithinElement(container: HTMLElement, targetNode: Node, targetOffset: number): number {
  const doc = container.ownerDocument ?? document;
  try {
    const range = doc.createRange();
    range.selectNodeContents(container);
    range.setEnd(targetNode, targetOffset);
    return range.toString().length;
  } catch {
    return (container.textContent ?? '').length;
  }
}

function buildRangeForTextOffsets(
  doc: Document,
  container: HTMLElement,
  startCharOffset: number,
  endCharOffset: number,
): Range | null {
  const range = doc.createRange();
  let consumed = 0;
  let startSet = false;
  let endSet = false;

  const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let lastTextNode: Text | null = null;
  let current: Node | null;
  while ((current = walker.nextNode()) !== null) {
    const textNode = current as Text;
    lastTextNode = textNode;
    const len = textNode.data.length;
    const nextConsumed = consumed + len;

    if (!startSet && startCharOffset <= nextConsumed) {
      range.setStart(textNode, Math.max(0, startCharOffset - consumed));
      startSet = true;
    }
    if (!endSet && endCharOffset <= nextConsumed) {
      range.setEnd(textNode, Math.max(0, endCharOffset - consumed));
      endSet = true;
      break;
    }
    consumed = nextConsumed;
  }

  if (!startSet && lastTextNode) {
    range.setStart(lastTextNode, lastTextNode.data.length);
    startSet = true;
  }
  if (!endSet && lastTextNode) {
    range.setEnd(lastTextNode, lastTextNode.data.length);
    endSet = true;
  }
  if (!startSet || !endSet) {
    return null;
  }
  return range;
}

function measureRangeViewportRect(doc: Document, range: Range, fallbackEl: HTMLElement): CaretViewportRect {
  const rects = typeof range.getClientRects === 'function' ? range.getClientRects() : null;
  if (rects && rects.length > 0) {
    const r = rects[rects.length - 1]!;
    if (r.width > 0 || r.height > 0 || r.top > 0 || r.left > 0) {
      const h = r.height || 20;
      return {
        left: r.left,
        top: r.top,
        bottom: r.top + h,
        height: h,
      };
    }
  }
  const bound = typeof range.getBoundingClientRect === 'function' ? range.getBoundingClientRect() : null;
  if (bound && (bound.height > 0 || bound.top > 0 || bound.left > 0)) {
    const h = bound.height || 20;
    return {
      left: bound.left,
      top: bound.top,
      bottom: bound.top + h,
      height: h,
    };
  }
  const box = fallbackEl.getBoundingClientRect();
  const view = doc.defaultView;
  let padLeft = 12;
  let padTop = 8;
  let lineHeight = 22;
  if (view && typeof view.getComputedStyle === 'function') {
    const st = view.getComputedStyle(fallbackEl);
    padLeft = Number.parseFloat(st.paddingLeft) || 0;
    padTop = Number.parseFloat(st.paddingTop) || 0;
    lineHeight = Number.parseFloat(st.lineHeight) || (Number.parseFloat(st.fontSize) || 15) * 1.45;
  }
  const top = box.top + padTop;
  return {
    left: box.left + padLeft,
    top,
    bottom: top + lineHeight,
    height: lineHeight,
  };
}

export function findActiveGeminiComposer(doc: Document): HTMLElement | null {
  const el = queryFirstVisible<HTMLElement>(doc, GEMINI_SELECTORS.composerInputs);
  if (!el || isInsideGcbUi(el)) return null;
  return el;
}

/**
 * Reads the active paragraph text, collapsed caret character offset, and viewport caret rectangle
 * inside Gemini Web's `rich-textarea [contenteditable="true"]` (or `<textarea>` fallback).
 */
export function readGeminiCaretTokenContext(
  doc: Document,
  explicitInputEl?: HTMLElement | null,
): ContentEditableCaretTokenContext | null {
  const inputEl = explicitInputEl ?? findActiveGeminiComposer(doc);
  if (!inputEl || !inputEl.isConnected) return null;

  if (inputEl instanceof HTMLTextAreaElement || inputEl instanceof HTMLInputElement) {
    const start = inputEl.selectionStart ?? inputEl.value.length;
    const end = inputEl.selectionEnd ?? start;
    if (start !== end) return null;
    const box = inputEl.getBoundingClientRect();
    return {
      inputEl,
      blockEl: inputEl,
      blockText: inputEl.value,
      caretOffset: start,
      caretRect: {
        left: box.left + 14,
        top: box.top + 10,
        bottom: box.top + 30,
        height: 20,
      },
    };
  }

  const sel = doc.getSelection?.();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) {
    return null;
  }
  const range = sel.getRangeAt(0);
  if (!inputEl.contains(range.startContainer)) {
    return null;
  }

  const blockEl = findEnclosingComposerBlock(inputEl, range.startContainer);
  const blockText = (blockEl.textContent ?? '').replace(/\u00A0/g, ' ');
  const caretOffset = computeCaretOffsetWithinElement(blockEl, range.startContainer, range.startOffset);
  const caretRect = measureRangeViewportRect(doc, range, blockEl);

  return {
    inputEl,
    blockEl,
    blockText,
    caretOffset: Math.max(0, Math.min(caretOffset, blockText.length)),
    caretRect,
  };
}

/**
 * Replaces `[startOffset, endOffset)` inside `blockEl` of Gemini's `rich-textarea` without
 * disturbing other paragraphs, line breaks, or attached file/image chips, while keeping
 * Quill Delta and Angular `ControlValueAccessor` strictly synchronized.
 */
export function replaceGeminiComposerTokenRange(
  doc: Document,
  ctx: Pick<ContentEditableCaretTokenContext, 'inputEl' | 'blockEl'>,
  startOffset: number,
  endOffset: number,
  replacement: string,
): boolean {
  const { inputEl, blockEl } = ctx;
  if (!inputEl.isConnected || !blockEl.isConnected) {
    return false;
  }

  if (inputEl instanceof HTMLTextAreaElement || inputEl instanceof HTMLInputElement) {
    const before = inputEl.value.slice(0, startOffset);
    const after = inputEl.value.slice(endOffset);
    const nextVal = `${before}${replacement}${after}`;
    const nextCaret = before.length + replacement.length;
    const proto =
      inputEl instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) {
      setter.call(inputEl, nextVal);
    } else {
      inputEl.value = nextVal;
    }
    inputEl.setSelectionRange(nextCaret, nextCaret);
    inputEl.dispatchEvent(new Event('input', { bubbles: true }));
    inputEl.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }

  return runWithTemporaryHostFocus(doc, () =>
    runAllowingProgrammaticComposerWrite(doc, () => {
      const targetRange = buildRangeForTextOffsets(doc, blockEl, startOffset, endOffset);
      if (!targetRange) {
        return false;
      }

      inputEl.focus();
      const sel = doc.getSelection?.();
      if (sel) {
        sel.removeAllRanges();
        sel.addRange(targetRange);
      }

      let appliedViaExecCommand = false;
      if (typeof doc.execCommand === 'function') {
        try {
          const expectedBefore = (blockEl.textContent ?? '').slice(0, startOffset);
          const expectedAfter = (blockEl.textContent ?? '').slice(endOffset);
          const ok = doc.execCommand('insertText', false, replacement);
          const actualNow = (blockEl.textContent ?? '').replace(/\u00A0/g, ' ');
          const expectedNow = `${expectedBefore}${replacement}${expectedAfter}`.replace(
            /\u00A0/g,
            ' ',
          );
          if (ok && actualNow === expectedNow) {
            appliedViaExecCommand = true;
          }
        } catch {
          appliedViaExecCommand = false;
        }
      }

      if (!appliedViaExecCommand) {
        // Fallback DOM range replacement (e.g. jsdom / environments without contenteditable execCommand)
        const fallbackRange = buildRangeForTextOffsets(doc, blockEl, startOffset, endOffset);
        if (!fallbackRange) return false;
        fallbackRange.deleteContents();
        const textNode = doc.createTextNode(replacement);
        fallbackRange.insertNode(textNode);
        blockEl.normalize();

        const caretPos = startOffset + replacement.length;
        const postRange = buildRangeForTextOffsets(doc, blockEl, caretPos, caretPos);
        if (sel && postRange) {
          sel.removeAllRanges();
          sel.addRange(postRange);
        }

        const EventCtor =
          (doc.defaultView as (Window & { InputEvent?: typeof InputEvent }) | null)?.InputEvent ??
          (typeof InputEvent === 'function' ? InputEvent : Event);
        try {
          inputEl.dispatchEvent(
            new EventCtor('input', {
              bubbles: true,
              inputType: 'insertReplacementText',
              data: replacement,
            } as InputEventInit),
          );
        } catch {
          inputEl.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }

      inputEl.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    }),
  );
}

export function readGeminiComposerPlainText(doc: Document): string {
  const inputEl = findActiveGeminiComposer(doc);
  if (!inputEl) return '';
  if (inputEl instanceof HTMLTextAreaElement || inputEl instanceof HTMLInputElement) {
    return inputEl.value;
  }
  const paragraphs = inputEl.querySelectorAll('p');
  if (paragraphs.length > 0) {
    return Array.from(paragraphs)
      .map((p) => (p.textContent ?? '').replace(/\u00A0/g, ' '))
      .join('\n')
      .trimEnd();
  }
  return (inputEl.textContent ?? '').replace(/\u00A0/g, ' ').trimEnd();
}
