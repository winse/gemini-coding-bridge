import {
  computeShareContentBounds,
  computeShareRenderBudget,
  planShareRenderTiles,
  SHARE_MIN_CROP_HEIGHT_PX,
  SHARE_VERTICAL_PADDING_PX,
  ShareSelectionState,
  ShareTurnRect,
} from './share-capture-model';

const XHTML_NS = 'http://www.w3.org/1999/xhtml';
const SVG_NS = 'http://www.w3.org/2000/svg';
const BASE64_SVG_THRESHOLD_CHARS = 400_000;
const RESAMPLE_DATA_IMG_THRESHOLD_CHARS = 150_000;
const MAX_RESAMPLED_IMG_DIM_PX = 1_200;

/**
 * Strips all characters forbidden by XML 1.0 (NUL `\u0000`, C0 control chars except HT/LF/CR,
 * U+FFFE/U+FFFF, lone UTF-16 surrogates, and numeric character references to disallowed chars).
 * Prevents Chrome's SVG `<foreignObject>` XML parser from aborting on e.g. `data-switch-sig`
 * (`\u0000` separator) or ANSI/control bytes in tool logs.
 */
export function sanitizeXml10String(input: string): string {
  // 1. Strip raw XML 1.0 illegal control characters and non-characters.
  let out = input.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g, '');
  // 2. Strip numeric XML character references pointing to illegal XML 1.0 control chars (e.g. &#0; &#x0; &#8;).
  out = out.replace(/&#(?:x0*(?:[0-8bBcCeEfF]|1[0-9a-fA-F])|0*(?:[0-8]|1[124-9]|2[0-9]|3[01]));/gi, '');
  // 3. Strip unpaired UTF-16 surrogates that break XML parsing and UTF-8 / encodeURIComponent.
  let hasLoneSurrogate = false;
  for (let i = 0; i < out.length; i += 1) {
    const code = out.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < out.length ? out.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        i += 1;
      } else {
        hasLoneSurrogate = true;
        break;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      hasLoneSurrogate = true;
      break;
    }
  }
  if (!hasLoneSurrogate) return out;

  const safeChars: string[] = [];
  for (let i = 0; i < out.length; i += 1) {
    const code = out.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < out.length ? out.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        safeChars.push(out[i]!, out[i + 1]!);
        i += 1;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      // skip unpaired low surrogate
    } else {
      safeChars.push(out[i]!);
    }
  }
  return safeChars.join('');
}

function utf8StringToBase64(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const chunks: string[] = [];
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    const slice = bytes.subarray(i, Math.min(bytes.length, i + step));
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(''));
}
const FALLBACK_IMG_PLACEHOLDER =
  'data:image/svg+xml;charset=utf-8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80">' +
      '<rect width="120" height="80" rx="6" fill="#f4f4f5" stroke="#d4d7dc"/>' +
      '<text x="60" y="44" text-anchor="middle" font-family="sans-serif" font-size="11" fill="#8a8a91">Image</text>' +
      '</svg>',
  );

export interface RenderedLongScreenshot {
  blob: Blob;
  width: number;
  height: number;
  cssWidth: number;
  cssHeight: number;
  scale: number;
  downscaled: boolean;
  turnCount: number;
}

export interface BuildExportCloneOptions {
  streamEl: HTMLElement;
  turnElements: readonly HTMLElement[];
  turnRects: readonly ShareTurnRect[];
  selection: ShareSelectionState;
  doc?: Document;
}

export interface BuiltExportTree {
  rootEl: HTMLElement;
  captureWidthPx: number;
  cropLeftPx: number;
  cropWidthPx: number;
  topTrimPx: number;
  bottomTrimPx: number;
  turnCount: number;
  backgroundColor: string;
}

let cachedCssText: string | null = null;
let cachedStyleSheetCount = -1;

/**
 * Collects all same-origin extension CSS rules into a single cacheable stylesheet string.
 * Workbench styles are 100% local same-origin files with zero external URLs or `@font-face`.
 */
export function collectSameOriginWorkbenchCss(doc: Document): string {
  const sheets = Array.from(doc.styleSheets ?? []);
  if (cachedCssText !== null && cachedStyleSheetCount === sheets.length) {
    return cachedCssText;
  }

  const chunks: string[] = [];
  for (const sheet of sheets) {
    try {
      const rules = sheet.cssRules;
      if (!rules) continue;
      for (let i = 0; i < rules.length; i += 1) {
        const text = rules[i]?.cssText;
        if (text) chunks.push(text);
      }
    } catch {
      // Ignore inaccessible cross-origin stylesheets if any exist.
    }
  }

  const combined = chunks
    .join('\n')
    .replace(/<\/style/gi, '<\\/style')
    .replace(/(^|[}\s,])(:root)\b/gm, '$1:root, .wb-share-export-root');
  cachedCssText = combined;
  cachedStyleSheetCount = sheets.length;
  return combined;
}

export function clearWorkbenchCssCache(): void {
  cachedCssText = null;
  cachedStyleSheetCount = -1;
}

function resolveStreamBackgroundColor(doc: Document, streamEl: HTMLElement): string {
  const win = doc.defaultView;
  if (!win) return '#ffffff';
  for (const candidate of [streamEl, doc.body, doc.documentElement]) {
    if (!candidate) continue;
    const bg = win.getComputedStyle(candidate).backgroundColor;
    if (bg && bg !== 'transparent' && bg !== 'rgba(0, 0, 0, 0)') {
      return bg;
    }
  }
  return '#ffffff';
}

function inlineRootCustomProperties(doc: Document, target: HTMLElement): void {
  const inlineStyle = doc.documentElement?.style;
  if (!inlineStyle) return;
  for (let i = 0; i < inlineStyle.length; i += 1) {
    const prop = inlineStyle[i];
    if (prop && prop.startsWith('--')) {
      const value = inlineStyle.getPropertyValue(prop);
      if (value) target.style.setProperty(prop, value);
    }
  }
}

function ensureSvgNamespaces(root: Element): void {
  const svgs = root.querySelectorAll('svg');
  for (let i = 0; i < svgs.length; i += 1) {
    const svg = svgs[i]!;
    if (!svg.getAttribute('xmlns')) {
      svg.setAttribute('xmlns', SVG_NS);
    }
  }
}

function stripExportDataAttributes(root: Element): void {
  const stripFrom = (el: Element) => {
    const attrs = Array.from(el.attributes);
    for (let i = 0; i < attrs.length; i += 1) {
      const name = attrs[i]!.name;
      if (name.startsWith('data-')) {
        el.removeAttribute(name);
      }
    }
  };
  stripFrom(root);
  const descendants = root.querySelectorAll('*');
  for (let i = 0; i < descendants.length; i += 1) {
    stripFrom(descendants[i]!);
  }
}

function inlineCloneImages(
  sourceTurns: readonly HTMLElement[],
  clonedTurns: readonly HTMLElement[],
  doc: Document,
): void {
  for (let t = 0; t < clonedTurns.length; t += 1) {
    const srcImgs = sourceTurns[t]?.querySelectorAll('img') ?? [];
    const dstImgs = clonedTurns[t]!.querySelectorAll('img');
    for (let i = 0; i < dstImgs.length; i += 1) {
      const dstImg = dstImgs[i]!;
      const rawSrc = dstImg.getAttribute('src') ?? '';
      if (!rawSrc) continue;

      const srcImg = srcImgs[i];
      const isDataUrl = rawSrc.startsWith('data:');
      const needsResample = isDataUrl && rawSrc.length > RESAMPLE_DATA_IMG_THRESHOLD_CHARS;
      if (isDataUrl && !needsResample) continue;

      let converted: string | null = null;
      if (srcImg && srcImg.complete && srcImg.naturalWidth > 0 && srcImg.naturalHeight > 0) {
        try {
          const rect = srcImg.getBoundingClientRect();
          const renderedW = rect.width > 0 ? rect.width : srcImg.naturalWidth;
          const renderedH = rect.height > 0 ? rect.height : srcImg.naturalHeight;
          const targetMaxW = Math.min(MAX_RESAMPLED_IMG_DIM_PX, Math.max(64, Math.ceil(renderedW * 2)));
          const targetMaxH = Math.min(MAX_RESAMPLED_IMG_DIM_PX, Math.max(64, Math.ceil(renderedH * 2)));
          const scale = Math.min(1, targetMaxW / srcImg.naturalWidth, targetMaxH / srcImg.naturalHeight);
          const outW = Math.max(1, Math.round(srcImg.naturalWidth * scale));
          const outH = Math.max(1, Math.round(srcImg.naturalHeight * scale));

          const tmpCanvas = doc.createElement('canvas');
          tmpCanvas.width = outW;
          tmpCanvas.height = outH;
          const ctx = tmpCanvas.getContext('2d');
          if (ctx) {
            ctx.drawImage(srcImg, 0, 0, outW, outH);
            converted = tmpCanvas.toDataURL('image/png');
          }
        } catch {
          converted = null;
        }
      }
      if (converted) {
        dstImg.setAttribute('src', converted);
      } else if (!isDataUrl) {
        dstImg.setAttribute('src', FALLBACK_IMG_PLACEHOLDER);
      }
    }
  }
}

/**
 * Strips interactive controls from cloned turns and keeps ONLY the single bottom-most
 * assistant timestamp/model metadata footer (`.wb-msg-meta-time`), matching user preference
 * ("只保留当前这一个").
 */
export function sanitizeExportClonedTurns(
  clonedTurns: readonly HTMLElement[],
): void {
  // Remove copy/share action buttons and code-block copy buttons everywhere.
  for (const turn of clonedTurns) {
    turn.classList.remove('is-jump-highlight');
    const removeSelectors = [
      '.wb-action-icon-btn',
      '.md-copy-btn',
      '.wb-msg-actions.user',
      '.wb-user-bubble-toggle',
    ];
    for (const sel of removeSelectors) {
      const nodes = turn.querySelectorAll(sel);
      for (let i = 0; i < nodes.length; i += 1) {
        nodes[i]!.remove();
      }
    }
  }

  // Locate the single assistant action bar to keep: prefer the last selected turn with meta text.
  let keptActionsBar: HTMLElement | null = null;
  for (let i = clonedTurns.length - 1; i >= 0; i -= 1) {
    const bars = clonedTurns[i]!.querySelectorAll<HTMLElement>('.wb-msg-actions.assistant');
    for (let b = bars.length - 1; b >= 0; b -= 1) {
      const bar = bars[b]!;
      const meta = bar.querySelector('.wb-msg-meta-time');
      if (meta && (meta.textContent ?? '').trim().length > 0) {
        keptActionsBar = bar;
        break;
      }
    }
    if (keptActionsBar) break;
  }

  for (const turn of clonedTurns) {
    const bars = turn.querySelectorAll<HTMLElement>('.wb-msg-actions.assistant');
    for (let b = 0; b < bars.length; b += 1) {
      const bar = bars[b]!;
      if (bar === keptActionsBar) {
        bar.classList.add('wb-share-keep-meta');
      } else {
        bar.remove();
      }
    }
  }
}

/**
 * Builds a clean, self-contained DOM tree cloning only the selected turns at exact workbench width.
 */
export function buildExportCloneTree(options: BuildExportCloneOptions): BuiltExportTree {
  const { streamEl, turnElements, turnRects, selection } = options;
  const doc = options.doc ?? streamEl.ownerDocument;
  const win = doc.defaultView;

  const safeStart = Math.max(0, Math.min(selection.startIndex, turnElements.length - 1));
  const safeEnd = Math.max(safeStart, Math.min(selection.endIndex, turnElements.length - 1));
  const selectedSourceTurns = turnElements.slice(safeStart, safeEnd + 1);
  const bounds = computeShareContentBounds(selection, turnRects, streamEl.scrollHeight);

  const firstRect = turnRects[safeStart];
  const lastRect = turnRects[safeEnd];
  const topPad = firstRect
    ? Math.max(0, Math.round(firstRect.top - bounds.naturalTopPx))
    : SHARE_VERTICAL_PADDING_PX;
  const bottomPad = lastRect
    ? Math.max(0, Math.round(bounds.naturalBottomPx - lastRect.bottom))
    : SHARE_VERTICAL_PADDING_PX;

  const computedStream = win ? win.getComputedStyle(streamEl) : null;
  const padLeft = computedStream?.paddingLeft || '28px';
  const padRight = computedStream?.paddingRight || '28px';
  const backgroundColor = resolveStreamBackgroundColor(doc, streamEl);
  const captureWidthPx = Math.max(1, Math.round(selection.captureWidthPx));

  const rootEl = doc.createElement('div');
  rootEl.className = 'wb-share-export-root';
  rootEl.style.width = `${captureWidthPx}px`;
  rootEl.style.background = backgroundColor;
  inlineRootCustomProperties(doc, rootEl);

  const streamClone = doc.createElement('div');
  streamClone.className = 'wb-stream wb-share-export-stream';
  streamClone.style.width = `${captureWidthPx}px`;
  streamClone.style.paddingTop = `${topPad}px`;
  streamClone.style.paddingRight = padRight;
  streamClone.style.paddingBottom = `${bottomPad}px`;
  streamClone.style.paddingLeft = padLeft;
  streamClone.style.background = backgroundColor;

  const innerClone = doc.createElement('div');
  innerClone.className = 'wb-stream-inner wb-share-export-inner';

  const clonedTurns: HTMLElement[] = [];
  for (const origTurn of selectedSourceTurns) {
    const cloned = origTurn.cloneNode(true) as HTMLElement;
    clonedTurns.push(cloned);
    innerClone.appendChild(cloned);
  }

  sanitizeExportClonedTurns(clonedTurns);
  inlineCloneImages(selectedSourceTurns, clonedTurns, doc);
  stripExportDataAttributes(innerClone);
  ensureSvgNamespaces(innerClone);

  streamClone.appendChild(innerClone);
  rootEl.appendChild(streamClone);

  return {
    rootEl,
    captureWidthPx,
    cropLeftPx: Math.max(0, Math.round(bounds.leftPx)),
    cropWidthPx: Math.max(1, Math.round(bounds.widthPx)),
    topTrimPx: Math.max(0, Math.round(selection.topTrimPx)),
    bottomTrimPx: Math.max(0, Math.round(selection.bottomTrimPx)),
    turnCount: clonedTurns.length,
    backgroundColor,
  };
}

const EXPORT_OVERRIDE_CSS = `
.wb-share-export-root {
  margin: 0 !important;
  box-sizing: border-box !important;
  overflow: visible !important;
  height: auto !important;
  color: var(--text-main, #0f0f10);
  font-family: var(--font-ui, 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif);
  font-size: 13.5px;
  line-height: 1.6;
  -webkit-font-smoothing: antialiased;
}
.wb-share-export-stream {
  display: flex !important;
  flex-direction: column !important;
  flex: none !important;
  height: auto !important;
  min-height: 0 !important;
  overflow: visible !important;
  contain: none !important;
  box-sizing: border-box !important;
}
.wb-share-export-inner {
  padding-bottom: 0 !important;
  height: auto !important;
}
.wb-share-export-root .wb-turn,
.wb-share-export-root .wb-turn-completed,
.wb-share-export-root .wb-turn-active,
.wb-share-export-root .wb-msg,
.wb-share-export-root .wb-process-steps > * {
  content-visibility: visible !important;
  contain: none !important;
  padding-inline: 0 !important;
  margin-inline: 0 !important;
}
.wb-share-export-root .wb-msg-actions.assistant.wb-share-keep-meta {
  display: flex !important;
  opacity: 1 !important;
  pointer-events: none !important;
  margin-left: 0 !important;
  margin-top: 6px !important;
}
.wb-share-export-root pre,
.wb-share-export-root .md-code-body,
.wb-share-export-root .md-table-wrap {
  overflow: hidden !important;
}
`;

function buildTileSvgMarkup(params: {
  cssText: string;
  serializedContentXhtml: string;
  captureWidthPx: number;
  cropLeftPx: number;
  cropWidthPx: number;
  tileTopCss: number;
  tileHeightCss: number;
  destWidthPx: number;
  destHeightPx: number;
  backgroundColor: string;
  doc: Document;
}): string {
  const {
    cssText,
    serializedContentXhtml,
    captureWidthPx,
    cropLeftPx,
    cropWidthPx,
    tileTopCss,
    tileHeightCss,
    destWidthPx,
    destHeightPx,
    backgroundColor,
    doc,
  } = params;

  // Use XMLSerializer on a real <style> element so CSS selectors (`>`, `&`) are strictly XML-escaped.
  const styleEl = doc.createElementNS(XHTML_NS, 'style');
  styleEl.textContent = sanitizeXml10String(`${cssText}\n${EXPORT_OVERRIDE_CSS}`);
  const serializedStyle = sanitizeXml10String(new XMLSerializer().serializeToString(styleEl));

  // Key Retina sharpness trick:
  // `viewBox` stays in CSS px (`cropWidthPx x tileHeightCss`) so `<foreignObject>` lays out
  // identically to the workbench, while `width`/`height` use physical output pixels
  // (`destWidthPx x destHeightPx`) so Chromium Skia rasterizes text & SVG crisp at 2x!
  return sanitizeXml10String(
    `<svg xmlns="${SVG_NS}" width="${destWidthPx}" height="${destHeightPx}" ` +
      `viewBox="0 0 ${cropWidthPx} ${tileHeightCss}">` +
      `<foreignObject x="0" y="0" width="${cropWidthPx}" height="${tileHeightCss}">` +
      `<div xmlns="${XHTML_NS}" style="width:${cropWidthPx}px;height:${tileHeightCss}px;overflow:hidden;background:${backgroundColor};box-sizing:border-box;">` +
      serializedStyle +
      `<div style="width:${captureWidthPx}px;transform:translate(${-cropLeftPx}px,${-tileTopCss}px);transform-origin:0 0;">` +
      serializedContentXhtml +
      `</div></div></foreignObject></svg>`,
  );
}

function diagnoseSvgXmlError(svgMarkup: string): string | null {
  try {
    if (typeof DOMParser === 'undefined') return null;
    const parsed = new DOMParser().parseFromString(svgMarkup, 'image/svg+xml');
    const errNode = parsed.querySelector('parsererror');
    const txt = errNode?.textContent?.replace(/\s+/g, ' ').trim();
    return txt ? txt.slice(0, 180) : null;
  } catch {
    return null;
  }
}

function loadSvgAsImage(svgMarkup: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.decoding = 'async';

    img.onload = () => {
      resolve(img);
    };
    img.onerror = () => {
      const xmlErr = diagnoseSvgXmlError(svgMarkup);
      reject(new Error(xmlErr ? `SVG 截图栅格化失败（${xmlErr}）` : 'SVG 截图栅格化失败'));
    };

    // Always use `data:image/svg+xml` (never `blob:` URL, which taints Chromium 2D canvas!).
    // Use base64 for larger payloads so UTF-8 Chinese text and embedded images stay compact.
    if (svgMarkup.length < BASE64_SVG_THRESHOLD_CHARS) {
      img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}`;
    } else {
      img.src = `data:image/svg+xml;base64,${utf8StringToBase64(svgMarkup)}`;
    }
  });
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error('生成 PNG 图片失败'));
    }, 'image/png');
  });
}

/**
 * Renders the selected workbench conversation turns into a single crisp PNG Blob
 * via zero-dependency tiled SVG `<foreignObject>` → Canvas compositing.
 */
export async function renderLongScreenshotPng(
  options: BuildExportCloneOptions & { devicePixelRatio?: number },
): Promise<RenderedLongScreenshot> {
  const doc = options.doc ?? options.streamEl.ownerDocument;
  const win = doc.defaultView;
  const built = buildExportCloneTree(options);
  const cssText = collectSameOriginWorkbenchCss(doc);

  // Measure exact height of the sanitized cloned tree off-screen in the live document.
  const measureHost = doc.createElement('div');
  measureHost.className = 'wb-share-measure-host';
  measureHost.setAttribute('aria-hidden', 'true');
  measureHost.style.position = 'fixed';
  measureHost.style.left = '-99999px';
  measureHost.style.top = '0';
  measureHost.style.width = `${built.captureWidthPx}px`;
  measureHost.style.visibility = 'hidden';
  measureHost.style.pointerEvents = 'none';
  measureHost.style.zIndex = '-1';
  measureHost.appendChild(built.rootEl);
  doc.body.appendChild(measureHost);

  let measuredHeight = 0;
  try {
    measuredHeight = Math.max(
      1,
      Math.ceil(built.rootEl.getBoundingClientRect().height || built.rootEl.offsetHeight || 1),
    );
  } finally {
    measureHost.remove();
  }

  const minH = Math.min(SHARE_MIN_CROP_HEIGHT_PX, measuredHeight);
  const sliceTop = Math.max(0, Math.min(built.topTrimPx, measuredHeight - minH));
  const sliceBottom = Math.max(
    sliceTop + minH,
    Math.min(measuredHeight, measuredHeight - built.bottomTrimPx),
  );
  const finalCssHeight = Math.max(1, Math.round(sliceBottom - sliceTop));
  const finalCssWidth = built.cropWidthPx;

  const dpr = options.devicePixelRatio ?? win?.devicePixelRatio ?? 1;
  const budget = computeShareRenderBudget(finalCssWidth, finalCssHeight, dpr);
  const tiles = planShareRenderTiles(finalCssHeight, budget.outHeight);

  // Ensure XHTML namespace on the root wrapper before one-time XML serialization.
  built.rootEl.setAttribute('xmlns', XHTML_NS);
  const serializedContentXhtml = sanitizeXml10String(
    new XMLSerializer().serializeToString(built.rootEl),
  );

  const canvas = doc.createElement('canvas');
  canvas.width = budget.outWidth;
  canvas.height = budget.outHeight;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    throw new Error('无法初始化 Canvas 2D 上下文');
  }
  ctx.fillStyle = built.backgroundColor;
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  for (const tile of tiles) {
    const svgMarkup = buildTileSvgMarkup({
      cssText,
      serializedContentXhtml,
      captureWidthPx: built.captureWidthPx,
      cropLeftPx: built.cropLeftPx,
      cropWidthPx: finalCssWidth,
      tileTopCss: sliceTop + tile.srcTopCss,
      tileHeightCss: tile.cssHeight,
      destWidthPx: budget.outWidth,
      destHeightPx: tile.destHeightPx,
      backgroundColor: built.backgroundColor,
      doc,
    });
    const img = await loadSvgAsImage(svgMarkup);
    ctx.drawImage(img, 0, 0, budget.outWidth, tile.destHeightPx, 0, tile.destTopPx, budget.outWidth, tile.destHeightPx);
  }

  const blob = await canvasToPngBlob(canvas);
  return {
    blob,
    width: budget.outWidth,
    height: budget.outHeight,
    cssWidth: finalCssWidth,
    cssHeight: finalCssHeight,
    scale: budget.effectiveScale,
    downscaled: budget.downscaled,
    turnCount: built.turnCount,
  };
}

export async function copyPngBlobToClipboard(
  blob: Blob,
  win: Window = window,
): Promise<{ ok: boolean; error?: string }> {
  const nav = win.navigator;
  const ClipboardItemCtor = (win as unknown as { ClipboardItem?: typeof ClipboardItem }).ClipboardItem;
  if (!nav?.clipboard?.write || typeof ClipboardItemCtor !== 'function') {
    return { ok: false, error: '当前浏览器环境不支持图片剪贴板写入' };
  }
  try {
    win.focus?.();
    await nav.clipboard.write([new ClipboardItemCtor({ 'image/png': blob })]);
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function buildShareFilename(now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const y = now.getFullYear();
  const m = pad(now.getMonth() + 1);
  const d = pad(now.getDate());
  const hh = pad(now.getHours());
  const mm = pad(now.getMinutes());
  const ss = pad(now.getSeconds());
  return `gcb-share-${y}${m}${d}-${hh}${mm}${ss}.png`;
}

export function downloadPngBlob(blob: Blob, filename = buildShareFilename(), doc: Document = document): void {
  const url = URL.createObjectURL(blob);
  const a = doc.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  doc.body.appendChild(a);
  try {
    a.click();
  } finally {
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
}
