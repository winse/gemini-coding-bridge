import { createWorkbenchIcon, WorkbenchIconName } from './icons';
import { openLongScreenshotInImageSplice } from './image-splice-bridge';
import {
  applyHorizontalEdgeDrag,
  applyVerticalEdgeDrag,
  computeShareVisibleFrame,
  createInitialShareSelection,
  isShareSelectionModified,
  reconcileBoundaryWheelExpansion,
  reconcileScrollExpansion,
  resetShareSelection,
  ShareSelectionState,
  ShareTurnRect,
  updateShareCaptureWidth,
} from './share-capture-model';
import {
  copyPngBlobToClipboard,
  downloadPngBlob,
  RenderedLongScreenshot,
  renderLongScreenshotPng,
} from './share-renderer';

export interface WorkbenchShareCaptureOpenOptions {
  layoutEl: HTMLElement;
  centerPaneEl: HTMLElement;
  streamWrapEl: HTMLElement;
  streamEl: HTMLElement;
  streamInnerEl: HTMLElement;
  anchorTurnEl: HTMLElement;
  getTitlePrefix: () => string;
  onToast: (message: string) => void;
  onActiveChange?: (active: boolean) => void;
  editorUrl?: string;
}

export interface WorkbenchShareCaptureController {
  open(options: WorkbenchShareCaptureOpenOptions): boolean;
  close(): void;
  isActive(): boolean;
}

type HandleDir = 'nw' | 'n' | 'ne' | 'w' | 'e' | 'sw' | 's' | 'se';

const HANDLE_DIRS: readonly HandleDir[] = ['nw', 'n', 'ne', 'w', 'e', 'sw', 's', 'se'];

function measureTurnsInStream(
  streamEl: HTMLElement,
  streamInnerEl: HTMLElement,
): { turnElements: HTMLElement[]; turnRects: ShareTurnRect[] } {
  const turnElements = Array.from(
    streamInnerEl.querySelectorAll<HTMLElement>(':scope > section.wb-turn'),
  );
  const streamRect = streamEl.getBoundingClientRect();
  const scrollTop = streamEl.scrollTop;

  const turnRects: ShareTurnRect[] = turnElements.map((turnEl, index) => {
    const r = turnEl.getBoundingClientRect();
    const hasMeasuredRect = r.height > 0 || r.top !== 0 || r.bottom !== 0;
    const top = hasMeasuredRect ? r.top - streamRect.top + scrollTop : turnEl.offsetTop;
    const bottom = hasMeasuredRect
      ? r.bottom - streamRect.top + scrollTop
      : top + Math.max(1, turnEl.offsetHeight);
    return {
      index,
      turnKey: turnEl.dataset.turnKey || `turn-${index}`,
      top,
      bottom: Math.max(top + 1, bottom),
    };
  });

  return { turnElements, turnRects };
}

function createToolbarButton(
  doc: Document,
  icon: WorkbenchIconName,
  tooltip: string,
  extraClass: string,
  testId: string,
): HTMLButtonElement {
  const btn = doc.createElement('button');
  btn.type = 'button';
  btn.className = `wb-share-tool-btn ${extraClass}`.trim();
  btn.title = tooltip;
  btn.setAttribute('aria-label', tooltip);
  btn.dataset.tooltip = tooltip;
  btn.dataset.testid = testId;
  btn.appendChild(createWorkbenchIcon(icon, 'wb-svg-icon'));
  return btn;
}

/**
 * Manages the interactive WeChat / Snipaste-style long-screenshot selection overlay inside
 * the Workbench center pane.
 */
export function createWorkbenchShareCaptureController(): WorkbenchShareCaptureController {
  let activeCleanup: (() => void) | null = null;

  function close(): void {
    if (activeCleanup) {
      const fn = activeCleanup;
      activeCleanup = null;
      fn();
    }
  }

  function isActive(): boolean {
    return activeCleanup !== null;
  }

  function open(options: WorkbenchShareCaptureOpenOptions): boolean {
    close();

    const { layoutEl, centerPaneEl, streamEl, streamInnerEl, anchorTurnEl } = options;
    const doc = streamEl.ownerDocument;
    const win = doc.defaultView ?? window;

    layoutEl.classList.add('is-share-capturing');
    options.onActiveChange?.(true);

    let { turnElements, turnRects } = measureTurnsInStream(streamEl, streamInnerEl);
    if (turnElements.length === 0) {
      layoutEl.classList.remove('is-share-capturing');
      options.onActiveChange?.(false);
      options.onToast('当前没有可截取的对话内容。');
      return false;
    }

    let anchorIndex = turnElements.indexOf(anchorTurnEl);
    if (anchorIndex < 0) {
      const anchorKey = anchorTurnEl.dataset.turnKey;
      if (anchorKey) {
        anchorIndex = turnElements.findIndex((t) => t.dataset.turnKey === anchorKey);
      }
    }
    if (anchorIndex < 0) anchorIndex = turnElements.length - 1;

    const initialWidth = Math.max(
      1,
      Math.round(streamEl.clientWidth || streamEl.getBoundingClientRect().width || 720),
    );
    let selection: ShareSelectionState = createInitialShareSelection(
      anchorIndex,
      turnElements.length,
      initialWidth,
    );
    let prevScrollTop = streamEl.scrollTop;
    let lastScrollHeight = streamEl.scrollHeight;
    let wheelBoundaryAcc = 0;
    let busy = false;
    let disposed = false;
    let rafId: number | null = null;
    let pulseTimer: ReturnType<typeof setTimeout> | null = null;
    let hintFlashTimer: ReturnType<typeof setTimeout> | null = null;
    let dragState: { dir: HandleDir; pointerId: number } | null = null;

    // Build overlay DOM strictly via createElement (zero innerHTML)
    const overlayEl = doc.createElement('div');
    overlayEl.className = 'wb-share-overlay';
    overlayEl.dataset.testid = 'wb-share-overlay';

    const maskTop = doc.createElement('div');
    maskTop.className = 'wb-share-mask';
    const maskBottom = doc.createElement('div');
    maskBottom.className = 'wb-share-mask';
    const maskLeft = doc.createElement('div');
    maskLeft.className = 'wb-share-mask';
    const maskRight = doc.createElement('div');
    maskRight.className = 'wb-share-mask';

    const frameEl = doc.createElement('div');
    frameEl.className = 'wb-share-frame';
    frameEl.dataset.testid = 'wb-share-frame';

    const dimBadge = doc.createElement('div');
    dimBadge.className = 'wb-share-dim-badge';
    dimBadge.dataset.testid = 'wb-share-dim-badge';
    frameEl.appendChild(dimBadge);

    const extTopPill = doc.createElement('div');
    extTopPill.className = 'wb-share-extend-pill top';
    extTopPill.hidden = true;
    frameEl.appendChild(extTopPill);

    const extBottomPill = doc.createElement('div');
    extBottomPill.className = 'wb-share-extend-pill bottom';
    extBottomPill.hidden = true;
    frameEl.appendChild(extBottomPill);

    const handleEls = new Map<HandleDir, HTMLDivElement>();
    for (const dir of HANDLE_DIRS) {
      const h = doc.createElement('div');
      h.className = `wb-share-handle h-${dir}`;
      h.dataset.handleDir = dir;
      h.dataset.testid = `wb-share-handle-${dir}`;
      frameEl.appendChild(h);
      handleEls.set(dir, h);
    }

    // Floating icon + tooltip toolbar
    const toolbarEl = doc.createElement('div');
    toolbarEl.className = 'wb-share-toolbar';
    toolbarEl.dataset.testid = 'wb-share-toolbar';

    const hintEl = doc.createElement('span');
    hintEl.className = 'wb-share-toolbar-hint';
    hintEl.textContent = '滚轮增选上下对话 · 双击复制';

    const resetBtn = createToolbarButton(
      doc,
      'rotate-ccw',
      '重置选区（恢复当前单轮与全宽）',
      'is-reset',
      'wb-share-reset-btn',
    );
    const downloadBtn = createToolbarButton(
      doc,
      'download',
      '下载长图 PNG',
      'is-download',
      'wb-share-download-btn',
    );
    const sep1 = doc.createElement('span');
    sep1.className = 'wb-share-toolbar-sep';
    const editBtn = createToolbarButton(
      doc,
      'square-pen',
      '在 ImageSplice 中编辑长图',
      'is-edit',
      'wb-share-edit-btn',
    );
    const sep2 = doc.createElement('span');
    sep2.className = 'wb-share-toolbar-sep';
    const cancelBtn = createToolbarButton(
      doc,
      'x',
      '取消截图 (Esc)',
      'is-cancel',
      'wb-share-cancel-btn',
    );
    const confirmBtn = createToolbarButton(
      doc,
      'check',
      '复制到剪贴板 (Enter / 双击)',
      'is-confirm',
      'wb-share-confirm-btn',
    );

    toolbarEl.append(
      hintEl,
      resetBtn,
      downloadBtn,
      sep1,
      editBtn,
      sep2,
      cancelBtn,
      confirmBtn,
    );

    overlayEl.append(maskTop, maskBottom, maskLeft, maskRight, frameEl, toolbarEl);
    centerPaneEl.appendChild(overlayEl);

    const flashHint = (text: string, durationMs = 1500) => {
      if (busy) return;
      hintEl.textContent = text;
      if (hintFlashTimer !== null) clearTimeout(hintFlashTimer);
      hintFlashTimer = setTimeout(() => {
        hintFlashTimer = null;
        if (!busy && !disposed) {
          hintEl.textContent = '滚轮增选上下对话 · 双击复制';
        }
      }, durationMs);
    };

    const pulseBadge = () => {
      dimBadge.classList.add('is-pulse');
      if (pulseTimer !== null) clearTimeout(pulseTimer);
      pulseTimer = setTimeout(() => {
        pulseTimer = null;
        dimBadge.classList.remove('is-pulse');
      }, 360);
    };

    const setBusy = (nextBusy: boolean, statusText?: string) => {
      busy = nextBusy;
      const buttons = [resetBtn, downloadBtn, editBtn, cancelBtn, confirmBtn];
      for (const b of buttons) {
        b.disabled = nextBusy;
      }
      if (!nextBusy) {
        resetBtn.disabled = !isShareSelectionModified(selection);
      }
      hintEl.classList.toggle('is-busy', nextBusy);
      hintEl.textContent = nextBusy
        ? statusText || '正在生成长图…'
        : '滚轮增选上下对话 · 双击复制';
    };

    const refreshTurns = () => {
      const measured = measureTurnsInStream(streamEl, streamInnerEl);
      turnElements = measured.turnElements;
      turnRects = measured.turnRects;
      lastScrollHeight = streamEl.scrollHeight;
      const nextWidth = Math.max(
        1,
        Math.round(streamEl.clientWidth || streamEl.getBoundingClientRect().width || selection.captureWidthPx),
      );
      selection = updateShareCaptureWidth(selection, nextWidth);
      if (turnElements.length === 0) {
        close();
        return false;
      }
      if (selection.startIndex >= turnElements.length) {
        selection = createInitialShareSelection(
          turnElements.length - 1,
          turnElements.length,
          selection.captureWidthPx,
        );
      } else if (selection.endIndex >= turnElements.length) {
        selection = { ...selection, endIndex: turnElements.length - 1 };
      }
      return true;
    };

    const paint = () => {
      if (disposed) return;
      const centerRect = centerPaneEl.getBoundingClientRect();
      const streamRect = streamEl.getBoundingClientRect();
      const centerW = Math.max(1, centerRect.width || centerPaneEl.clientWidth || selection.captureWidthPx);
      const centerH = Math.max(1, centerRect.height || centerPaneEl.clientHeight || 600);
      const streamOffsetLeft = streamRect.left - centerRect.left;
      const streamOffsetTop = streamRect.top - centerRect.top;
      const streamVisH = Math.max(1, streamEl.clientHeight || streamRect.height || 400);

      const frame = computeShareVisibleFrame(
        selection,
        turnRects,
        streamEl.scrollTop,
        streamVisH,
        streamEl.scrollHeight,
      );

      const cutLeft = Math.max(0, streamOffsetLeft + frame.leftPx);
      const cutWidth = Math.max(1, frame.widthPx);
      const cutRight = Math.min(centerW, cutLeft + cutWidth);
      const cutTop = streamOffsetTop + frame.visTopPx;
      const cutBottom = streamOffsetTop + frame.visBottomPx;
      const cutHeight = Math.max(0, cutBottom - cutTop);

      // 4-panel dimmed backdrop around the bright selection slice
      maskTop.style.left = '0px';
      maskTop.style.top = '0px';
      maskTop.style.width = `${centerW}px`;
      maskTop.style.height = `${Math.max(0, cutTop)}px`;

      maskBottom.style.left = '0px';
      maskBottom.style.top = `${Math.max(0, cutBottom)}px`;
      maskBottom.style.width = `${centerW}px`;
      maskBottom.style.height = `${Math.max(0, centerH - cutBottom)}px`;

      maskLeft.style.left = '0px';
      maskLeft.style.top = `${Math.max(0, cutTop)}px`;
      maskLeft.style.width = `${Math.max(0, cutLeft)}px`;
      maskLeft.style.height = `${cutHeight}px`;

      maskRight.style.left = `${Math.max(0, cutRight)}px`;
      maskRight.style.top = `${Math.max(0, cutTop)}px`;
      maskRight.style.width = `${Math.max(0, centerW - cutRight)}px`;
      maskRight.style.height = `${cutHeight}px`;

      // Green frame
      frameEl.hidden = frame.isEmptyViewportSlice;
      frameEl.style.left = `${cutLeft}px`;
      frameEl.style.top = `${cutTop}px`;
      frameEl.style.width = `${Math.max(1, cutRight - cutLeft)}px`;
      frameEl.style.height = `${Math.max(2, cutHeight)}px`;
      frameEl.classList.toggle('is-extended-top', frame.hiddenAbovePx > 0);
      frameEl.classList.toggle('is-extended-bottom', frame.hiddenBelowPx > 0);

      // Dimensions, turn count, and off-screen continuation inside the non-obstructing top-left badge
      const extParts: string[] = [];
      if (frame.hiddenAbovePx > 0) extParts.push(`↑+${frame.hiddenAbovePx}px`);
      if (frame.hiddenBelowPx > 0) extParts.push(`↓+${frame.hiddenBelowPx}px`);
      dimBadge.textContent =
        extParts.length > 0
          ? `${frame.totalCssWidthPx} × ${frame.totalCssHeightPx} · 已选 ${frame.turnCount} 轮 · ${extParts.join(' ')}`
          : `${frame.totalCssWidthPx} × ${frame.totalCssHeightPx} · 已选 ${frame.turnCount} 轮`;
      dimBadge.classList.toggle('is-inside-top', cutTop < 34);

      // Keep top/bottom dashed green border as clean continuation signal without obstructing text
      extTopPill.hidden = true;
      extBottomPill.hidden = true;

      // Hide top handles if real top is scrolled above viewport; same for bottom handles
      const hideTopHandles = frame.hiddenAbovePx > 0;
      const hideBottomHandles = frame.hiddenBelowPx > 0;
      for (const dir of ['nw', 'n', 'ne'] as const) {
        const el = handleEls.get(dir);
        if (el) el.hidden = hideTopHandles;
      }
      for (const dir of ['sw', 's', 'se'] as const) {
        const el = handleEls.get(dir);
        if (el) el.hidden = hideBottomHandles;
      }

      if (!busy) {
        resetBtn.disabled = !isShareSelectionModified(selection);
      }

      // Smart floating toolbar docking: right-aligned below selection, or docked inside stream bottom
      const tbRect = toolbarEl.getBoundingClientRect();
      const tbW = Math.max(180, tbRect.width || toolbarEl.offsetWidth || 240);
      const tbH = Math.max(36, tbRect.height || toolbarEl.offsetHeight || 40);
      const preferredLeft = cutRight - tbW;
      const tbLeft = Math.max(8, Math.min(centerW - tbW - 8, preferredLeft));
      const belowTop = cutBottom + 10;
      const streamBottomInCenter = streamOffsetTop + streamVisH;
      const maxAllowedBottom = Math.min(centerH - tbH - 10, streamBottomInCenter - tbH - 12);
      const tbTop =
        !frame.isEmptyViewportSlice && belowTop + tbH <= centerH - 10
          ? belowTop
          : Math.max(streamOffsetTop + 10, maxAllowedBottom);

      toolbarEl.style.left = `${Math.round(tbLeft)}px`;
      toolbarEl.style.top = `${Math.round(tbTop)}px`;
    };

    const schedulePaint = () => {
      if (disposed || rafId !== null) return;
      rafId = win.requestAnimationFrame(() => {
        rafId = null;
        paint();
      });
    };

    const renderCurrentCapture = async (): Promise<RenderedLongScreenshot> => {
      refreshTurns();
      return renderLongScreenshotPng({
        streamEl,
        turnElements,
        turnRects,
        selection,
        doc,
        devicePixelRatio: win.devicePixelRatio || 1,
      });
    };

    const confirmCopyToClipboard = async () => {
      if (busy || disposed) return;
      setBusy(true, '正在生成长图…');
      try {
        const result = await renderCurrentCapture();
        if (disposed) return;
        const clip = await copyPngBlobToClipboard(result.blob, win);
        if (clip.ok) {
          const scaleNote = result.downscaled ? '（超长已智能压缩）' : '';
          options.onToast(
            `已复制长图到剪贴板（${result.width}×${result.height} · ${result.turnCount} 轮对话）${scaleNote}`,
          );
          close();
        } else {
          setBusy(false);
          options.onToast(
            `剪贴板写入受限（${clip.error || '请点击下载图标保存 PNG'}），可点击下载按钮保存。`,
          );
        }
      } catch (err) {
        if (!disposed) setBusy(false);
        options.onToast(
          `长图生成失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    };

    const handleDownload = async () => {
      if (busy || disposed) return;
      setBusy(true, '正在导出 PNG…');
      try {
        const result = await renderCurrentCapture();
        if (disposed) return;
        downloadPngBlob(result.blob, undefined, doc);
        options.onToast(
          `已下载长图 PNG（${result.width}×${result.height} · ${result.turnCount} 轮对话）`,
        );
        close();
      } catch (err) {
        if (!disposed) setBusy(false);
        options.onToast(
          `导出失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    };

    const handleOpenInImageSplice = async () => {
      if (busy || disposed) return;
      setBusy(true, '正在发送至 ImageSplice…');
      try {
        const result = await renderCurrentCapture();
        if (disposed) return;
        const prefix = (options.getTitlePrefix() || 'GCB').trim().slice(0, 32);
        const title = `${prefix} · ${result.turnCount} 轮对话`;
        const outcome = await openLongScreenshotInImageSplice({
          blob: result.blob,
          width: result.width,
          height: result.height,
          title,
          editorUrl: options.editorUrl,
          win,
        });
        if (outcome.status === 'imported') {
          const dest = outcome.reusedWindow ? 'ImageSplice 新页签' : 'ImageSplice';
          options.onToast(
            `已在 ${dest} 打开编辑（${outcome.width}×${outcome.height}）`,
          );
        } else if (outcome.status === 'popup_blocked_fallback') {
          options.onToast(
            outcome.copiedToClipboard
              ? '浏览器拦截了联动窗口，长图已复制到剪贴板，请在新标签页按 Ctrl+V 粘贴。'
              : '浏览器拦截了弹窗，请允许弹窗或使用下载按钮导入 ImageSplice。',
          );
        } else {
          options.onToast(
            outcome.copiedToClipboard
              ? '已打开 ImageSplice 且长图已复制到剪贴板，如未自动载入请直接按 Ctrl+V 粘贴。'
              : '已打开 ImageSplice，请使用下载或剪贴板导入长图。',
          );
        }
        close();
      } catch (err) {
        if (!disposed) setBusy(false);
        options.onToast(
          `联动 ImageSplice 失败：${err instanceof Error ? err.message : String(err)}`,
        );
      }
    };

    // Event handlers
    const onStreamScroll = () => {
      if (disposed) return;
      if (Math.abs(streamEl.scrollHeight - lastScrollHeight) > 2) {
        if (!refreshTurns()) return;
      }
      const nextScrollTop = streamEl.scrollTop;
      const res = reconcileScrollExpansion(selection, turnRects, {
        prevScrollTop,
        nextScrollTop,
        viewportHeight: Math.max(1, streamEl.clientHeight || 400),
      });
      prevScrollTop = nextScrollTop;
      if (res.expandedDirection) {
        selection = res.state;
        pulseBadge();
        flashHint(
          res.expandedDirection === 'up'
            ? `+ 已纳入上方对话（共 ${selection.endIndex - selection.startIndex + 1} 轮）`
            : `+ 已纳入下方对话（共 ${selection.endIndex - selection.startIndex + 1} 轮）`,
        );
      }
      schedulePaint();
    };

    const onStreamWheel = (event: WheelEvent) => {
      if (disposed || dragState) return;
      const res = reconcileBoundaryWheelExpansion(selection, turnRects, {
        scrollTop: streamEl.scrollTop,
        viewportHeight: Math.max(1, streamEl.clientHeight || 400),
        scrollHeight: Math.max(1, streamEl.scrollHeight || 400),
        wheelDeltaY: event.deltaY,
        accumulatedDeltaY: wheelBoundaryAcc,
      });
      wheelBoundaryAcc = res.nextAccumulatedDeltaY;
      if (res.expandedDirection) {
        selection = res.state;
        pulseBadge();
        flashHint(
          res.expandedDirection === 'up'
            ? `+ 已纳入上方对话（共 ${selection.endIndex - selection.startIndex + 1} 轮）`
            : `+ 已纳入下方对话（共 ${selection.endIndex - selection.startIndex + 1} 轮）`,
        );
        schedulePaint();
      }
    };

    const onStreamClickCapture = (event: MouseEvent) => {
      if (disposed) return;
      const target = event.target as Node | null;
      if (target && toolbarEl.contains(target)) return;
      event.preventDefault();
      event.stopPropagation();
    };

    const onStreamDblClickCapture = (event: MouseEvent) => {
      if (disposed || busy) return;
      const target = event.target as Node | null;
      if (target && (toolbarEl.contains(target) || overlayEl.contains(target))) return;
      const streamRect = streamEl.getBoundingClientRect();
      const relY = event.clientY - streamRect.top;
      const frame = computeShareVisibleFrame(
        selection,
        turnRects,
        streamEl.scrollTop,
        Math.max(1, streamEl.clientHeight || streamRect.height || 400),
        streamEl.scrollHeight,
      );
      if (relY < frame.visTopPx - 8 || relY > frame.visBottomPx + 8) return;
      event.preventDefault();
      event.stopPropagation();
      try {
        win.getSelection?.()?.removeAllRanges();
      } catch {
        // ignore
      }
      void confirmCopyToClipboard();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (disposed) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        close();
      } else if (event.key === 'Enter' && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
        event.preventDefault();
        event.stopPropagation();
        void confirmCopyToClipboard();
      } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'c') {
        event.preventDefault();
        event.stopPropagation();
        void confirmCopyToClipboard();
      }
    };

    const onHandlePointerDown = (event: PointerEvent) => {
      if (busy || disposed || event.button !== 0) return;
      const handleEl = (event.target as HTMLElement | null)?.closest<HTMLElement>('.wb-share-handle');
      const dir = handleEl?.dataset.handleDir as HandleDir | undefined;
      if (!dir) return;
      event.preventDefault();
      event.stopPropagation();
      dragState = { dir, pointerId: event.pointerId };
      try {
        handleEl?.setPointerCapture?.(event.pointerId);
      } catch {
        // ignore
      }
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!dragState || disposed) return;
      const streamRect = streamEl.getBoundingClientRect();
      const contentY = event.clientY - streamRect.top + streamEl.scrollTop;
      const localX = event.clientX - streamRect.left;
      const { dir } = dragState;
      let next = selection;
      if (dir.includes('n')) {
        next = applyVerticalEdgeDrag(next, turnRects, 'top', contentY, streamEl.scrollHeight);
      }
      if (dir.includes('s')) {
        next = applyVerticalEdgeDrag(next, turnRects, 'bottom', contentY, streamEl.scrollHeight);
      }
      if (dir.includes('w')) {
        next = applyHorizontalEdgeDrag(next, 'left', localX);
      }
      if (dir.includes('e')) {
        next = applyHorizontalEdgeDrag(next, 'right', localX);
      }
      selection = next;
      paint();
    };

    const onPointerUp = () => {
      dragState = null;
    };

    resetBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (busy) return;
      refreshTurns();
      selection = resetShareSelection(selection, turnElements.length, selection.captureWidthPx);
      wheelBoundaryAcc = 0;
      pulseBadge();
      flashHint('已重置为当前单轮对话');
      paint();
    });
    downloadBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void handleDownload();
    });
    editBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void handleOpenInImageSplice();
    });
    cancelBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      close();
    });
    confirmBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void confirmCopyToClipboard();
    });

    frameEl.addEventListener('pointerdown', onHandlePointerDown);
    win.addEventListener('pointermove', onPointerMove);
    win.addEventListener('pointerup', onPointerUp);
    win.addEventListener('pointercancel', onPointerUp);
    win.addEventListener('keydown', onKeyDown, true);
    win.addEventListener('resize', schedulePaint);
    streamEl.addEventListener('scroll', onStreamScroll, { passive: true });
    streamEl.addEventListener('wheel', onStreamWheel, { passive: true });
    streamEl.addEventListener('click', onStreamClickCapture, true);
    streamEl.addEventListener('dblclick', onStreamDblClickCapture, true);

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        if (!disposed && refreshTurns()) {
          schedulePaint();
        }
      });
      resizeObserver.observe(streamEl);
      resizeObserver.observe(centerPaneEl);
    }

    paint();

    activeCleanup = () => {
      disposed = true;
      dragState = null;
      if (rafId !== null) {
        win.cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (pulseTimer !== null) {
        clearTimeout(pulseTimer);
        pulseTimer = null;
      }
      if (hintFlashTimer !== null) {
        clearTimeout(hintFlashTimer);
        hintFlashTimer = null;
      }
      resizeObserver?.disconnect();
      resizeObserver = null;
      frameEl.removeEventListener('pointerdown', onHandlePointerDown);
      win.removeEventListener('pointermove', onPointerMove);
      win.removeEventListener('pointerup', onPointerUp);
      win.removeEventListener('pointercancel', onPointerUp);
      win.removeEventListener('keydown', onKeyDown, true);
      win.removeEventListener('resize', schedulePaint);
      streamEl.removeEventListener('scroll', onStreamScroll);
      streamEl.removeEventListener('wheel', onStreamWheel);
      streamEl.removeEventListener('click', onStreamClickCapture, true);
      streamEl.removeEventListener('dblclick', onStreamDblClickCapture, true);
      overlayEl.remove();
      layoutEl.classList.remove('is-share-capturing');
      options.onActiveChange?.(false);
    };

    return true;
  }

  return {
    open,
    close,
    isActive,
  };
}
