export interface TextareaAutosizeOptions {
  minHeightPx: number;
  maxHeightPx: number;
}

export interface TextareaAutosizeResult {
  heightPx: number;
  scrollable: boolean;
}

export const COMPOSER_TEXTAREA_MIN_HEIGHT_PX = 44;
export const COMPOSER_TEXTAREA_MAX_HEIGHT_PX = 200;

export const INLINE_EDIT_TEXTAREA_MIN_HEIGHT_PX = 62;
export const INLINE_EDIT_TEXTAREA_MAX_HEIGHT_PX = 240;

function readVerticalBorderPx(el: HTMLTextAreaElement): number {
  const view = el.ownerDocument?.defaultView;
  if (!view || typeof view.getComputedStyle !== 'function') {
    return 0;
  }
  try {
    const style = view.getComputedStyle(el);
    if (style.boxSizing !== 'border-box') {
      return 0;
    }
    const top = parseFloat(style.borderTopWidth) || 0;
    const bottom = parseFloat(style.borderBottomWidth) || 0;
    return top + bottom;
  } catch {
    return 0;
  }
}

/**
 * Smoothly auto-sizes a `<textarea>` to fit multiline content up to `maxHeightPx`.
 * Scrollbars stay hidden (`overflow-y: hidden`) while content fits within `maxHeightPx`,
 * and appear (`overflow-y: auto`) strictly once content exceeds `maxHeightPx`.
 */
export function autoResizeTextarea(
  textarea: HTMLTextAreaElement,
  options: TextareaAutosizeOptions,
): TextareaAutosizeResult {
  const minHeightPx = Math.max(24, Math.round(options.minHeightPx));
  const maxHeightPx = Math.max(minHeightPx, Math.round(options.maxHeightPx));

  // Preserve enclosing scroll container position while briefly measuring at height: 0px
  const scrollHost = textarea.closest<HTMLElement>('.wb-stream');
  const prevScrollTop = scrollHost ? scrollHost.scrollTop : null;
  const prevTaScrollTop = textarea.scrollTop;

  textarea.style.overflowY = 'hidden';
  textarea.style.height = '0px';

  const rawScrollHeight = textarea.scrollHeight;
  const borderY = readVerticalBorderPx(textarea);

  // In layoutless test environments (e.g. jsdom without mocked scrollHeight), avoid collapsing to 0px
  if (!Number.isFinite(rawScrollHeight) || rawScrollHeight <= 0) {
    textarea.style.height = `${minHeightPx}px`;
    textarea.style.overflowY = 'hidden';
    textarea.dataset.scrollable = 'false';
    if (scrollHost && prevScrollTop !== null) {
      scrollHost.scrollTop = prevScrollTop;
    }
    return { heightPx: minHeightPx, scrollable: false };
  }

  const contentHeight = rawScrollHeight + borderY;
  const scrollable = contentHeight > maxHeightPx + 1;
  const heightPx = Math.max(minHeightPx, Math.min(maxHeightPx, Math.ceil(contentHeight)));

  textarea.style.height = `${heightPx}px`;
  textarea.style.overflowY = scrollable ? 'auto' : 'hidden';
  textarea.dataset.scrollable = scrollable ? 'true' : 'false';

  if (scrollable) {
    textarea.scrollTop = prevTaScrollTop;
  } else {
    textarea.scrollTop = 0;
  }

  if (scrollHost && prevScrollTop !== null) {
    scrollHost.scrollTop = prevScrollTop;
  }

  return { heightPx, scrollable };
}
