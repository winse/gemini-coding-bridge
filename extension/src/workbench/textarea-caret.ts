export interface CaretViewportRect {
  left: number;
  top: number;
  bottom: number;
  height: number;
}

const MIRROR_STYLE_PROPS = [
  'direction',
  'boxSizing',
  'width',
  'overflowX',
  'overflowY',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'borderStyle',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'fontStyle',
  'fontVariant',
  'fontWeight',
  'fontStretch',
  'fontSize',
  'fontSizeAdjust',
  'lineHeight',
  'fontFamily',
  'textAlign',
  'textTransform',
  'textIndent',
  'textDecoration',
  'letterSpacing',
  'wordSpacing',
  'tabSize',
] as const;

/**
 * Computes exact viewport coordinates `{ left, top, bottom, height }` for a character index inside
 * a `<textarea>` using an off-screen mirror element (zero external dependencies, Trusted-Types safe).
 */
export function measureTextareaCaretViewportRect(
  textarea: HTMLTextAreaElement,
  charIndex: number,
): CaretViewportRect {
  const doc = textarea.ownerDocument ?? document;
  const win = doc.defaultView ?? window;
  const box = textarea.getBoundingClientRect();
  const clampedIdx = Math.max(0, Math.min(charIndex, textarea.value.length));

  if (typeof win.getComputedStyle !== 'function' || (box.width === 0 && box.height === 0)) {
    return {
      left: box.left + 12,
      top: box.top + 8,
      bottom: box.top + 28,
      height: 20,
    };
  }

  const computed = win.getComputedStyle(textarea);
  const mirror = doc.createElement('div');
  mirror.setAttribute('data-gcb-ui', 'true');
  mirror.setAttribute('aria-hidden', 'true');

  const st = mirror.style;
  st.position = 'fixed';
  st.top = '-9999px';
  st.left = '-9999px';
  st.visibility = 'hidden';
  st.pointerEvents = 'none';
  st.whiteSpace = 'pre-wrap';
  st.overflowWrap = 'break-word';
  st.wordWrap = 'break-word';

  for (const prop of MIRROR_STYLE_PROPS) {
    st[prop] = computed[prop];
  }
  if (box.width > 0) {
    st.width = `${box.width}px`;
  }

  const beforeText = textarea.value.slice(0, clampedIdx);
  const afterText = textarea.value.slice(clampedIdx) || '.';
  mirror.appendChild(doc.createTextNode(beforeText));

  const marker = doc.createElement('span');
  marker.textContent = afterText.slice(0, 1);
  mirror.appendChild(marker);

  (doc.body ?? doc.documentElement).appendChild(mirror);
  const mirrorRect = mirror.getBoundingClientRect();
  const markerRect = marker.getBoundingClientRect();
  const relLeft = markerRect.left - mirrorRect.left - textarea.scrollLeft;
  const relTop = markerRect.top - mirrorRect.top - textarea.scrollTop;
  const lineHeight =
    Number.parseFloat(computed.lineHeight) ||
    markerRect.height ||
    Number.parseFloat(computed.fontSize) * 1.4 ||
    20;
  mirror.remove();

  const left = Math.max(box.left + 4, Math.min(box.right - 8, box.left + relLeft));
  const top = Math.max(box.top, Math.min(box.bottom - lineHeight, box.top + relTop));
  return {
    left,
    top,
    bottom: top + lineHeight,
    height: lineHeight,
  };
}
