import { ComposerImageAttachment } from '../runtime-messages';
import { PersistedModelSelection } from '../storage/preferences';
import { IMAGE_ONLY_FALLBACK_PROMPT } from './composer-images';
import { WorkbenchModelPickerHandle } from './model-picker-ui';
import {
  autoResizeTextarea,
  INLINE_EDIT_TEXTAREA_MAX_HEIGHT_PX,
  INLINE_EDIT_TEXTAREA_MIN_HEIGHT_PX,
} from './textarea-autosize';

export interface RerunFromMessageParams {
  originalText: string;
  newText: string;
  userTurnIndex: number;
  messageId?: string;
  domMessageKey?: string;
  /** Final image set attached to this edited message (when non-empty or modified). */
  images?: ComposerImageAttachment[];
  /** Newly added images during this inline edit session. */
  addedImages?: ComposerImageAttachment[];
  /** Names of original images removed during this inline edit session. */
  removedImageNames?: string[];
  /** True when the user added or removed images compared to the original message. */
  imagesModified?: boolean;
  /** Current model selection active in the inline editor when submitted. */
  modelSelection?: PersistedModelSelection;
  /** True when the user switched models during this inline edit session. */
  modelChanged?: boolean;
  /** Human-readable model display label active before this inline edit session switched models. */
  previousModelLabel?: string;
}

export interface WorkbenchMessageEditorController {
  rerunFromMessage(params: RerunFromMessageParams): Promise<void>;
}

export interface WorkbenchMessageEditorImageHelpers {
  getSentImagesForPrompt?(promptText: string): ComposerImageAttachment[];
  openLightbox?(img: ComposerImageAttachment): void;
  isLightboxOpen?(): boolean;
}

export interface WorkbenchMessageEditorOptions {
  maxImages?: number;
  maxImageBytes?: number;
  modelPicker?: Pick<
    WorkbenchModelPickerHandle,
    'createInlineTriggerButton' | 'getDesiredSelection' | 'getCurrentDisplayLabel' | 'isMenuOpen' | 'closeMenu'
  >;
  images?: WorkbenchMessageEditorImageHelpers;
}

export interface WorkbenchMessageEditorHandle {
  dispose(): void;
}

const DEFAULT_MAX_IMAGES = 6;
const DEFAULT_MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MB per image

function serializeModelSelectionKey(sel: PersistedModelSelection | null | undefined): string {
  if (!sel) return '';
  return [
    sel.currentLabel.trim().toLowerCase(),
    (sel.primaryLabel ?? '').trim().toLowerCase(),
    (sel.submenuParent ?? '').trim().toLowerCase(),
    (sel.submenuLabel ?? '').trim().toLowerCase(),
  ].join('|');
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        resolve(reader.result);
      } else {
        reject(new Error('无法读取图片内容'));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error('读取图片失败'));
    reader.readAsDataURL(file);
  });
}

function createPencilIconSvg(doc: Document): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const path1 = doc.createElementNS(ns, 'path');
  path1.setAttribute('d', 'M12 20h9');
  const path2 = doc.createElementNS(ns, 'path');
  path2.setAttribute('d', 'M16.5 3.5a2.121 2.121 0 1 1 3 3L7 19l-4 1 1-4 12.5-12.5z');

  svg.append(path1, path2);
  return svg;
}

function createImageIconSvg(doc: Document): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = doc.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '14');
  svg.setAttribute('height', '14');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const rect = doc.createElementNS(ns, 'rect');
  rect.setAttribute('x', '3');
  rect.setAttribute('y', '3');
  rect.setAttribute('width', '18');
  rect.setAttribute('height', '18');
  rect.setAttribute('rx', '2');
  rect.setAttribute('ry', '2');

  const circle = doc.createElementNS(ns, 'circle');
  circle.setAttribute('cx', '8.5');
  circle.setAttribute('cy', '8.5');
  circle.setAttribute('r', '1.5');

  const poly = doc.createElementNS(ns, 'polyline');
  poly.setAttribute('points', '21 15 16 10 5 21');

  svg.append(rect, circle, poly);
  return svg;
}

/**
 * Mounts an inline "Edit & Re-execute from here" pencil button at the bottom-right
 * (`.wb-msg-actions.user`) of every historical user message bubble in the Workbench.
 *
 * The inline editor mirrors the main Workbench composer:
 * - Clean floating card with borderless auto-resizing textarea
 * - Image attachment strip (loads original message images + supports "+ 图片", Ctrl+V paste, drag & drop, remove & zoom)
 * - Synchronized model selector button (shares live options, two-tier submenu & persistence with main composer)
 */
export function mountWorkbenchMessageEditor(
  root: HTMLElement,
  controller: WorkbenchMessageEditorController,
  doc: Document = document,
  options?: WorkbenchMessageEditorOptions,
): WorkbenchMessageEditorHandle {
  const maxImages = options?.maxImages ?? DEFAULT_MAX_IMAGES;
  const maxImageBytes = options?.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;

  let editingTurnIndex: number | null = null;
  let editingMessageId: string | null = null;
  let editingOriginalText = '';
  let editingDraft = '';
  let editingError: string | null = null;
  let editingSelStart: number | null = null;
  let editingSelEnd: number | null = null;
  let editingImages: ComposerImageAttachment[] = [];
  let editingOriginalImages: ComposerImageAttachment[] = [];
  let editingOriginalImageIds = new Set<string>();
  let editingInitialModelKey = '';
  let editingInitialModelLabel = '';
  let imageSeq = 0;
  let submitting = false;
  let inlineModelTriggerDispose: (() => void) | null = null;
  let hiddenFileInputEl: HTMLInputElement | null = null;
  let fallbackLightboxEl: HTMLDivElement | null = null;
  let activeStripSync: (() => void) | null = null;
  let activeErrorSetter: ((msg: string | null) => void) | null = null;

  function getRealUserMsgWraps(): HTMLElement[] {
    return Array.from(root.querySelectorAll<HTMLElement>('.wb-msg.wb-msg-user')).filter((el) =>
      el.dataset.optimisticSend !== '1' &&
      Boolean(el.querySelector('.wb-msg-actions.user') && el.querySelector('.wb-user-bubble')),
    );
  }

  function extractBubbleText(msgWrap: HTMLElement): string {
    const raw = msgWrap.dataset.rawUserText;
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return raw.trim();
    }
    const contentEls = Array.from(msgWrap.querySelectorAll<HTMLElement>('.wb-user-bubble-content'));
    if (contentEls.length > 0) {
      return contentEls
        .map((el) => (el.textContent ?? '').trim())
        .filter(Boolean)
        .join('\n\n')
        .trim();
    }
    const bubble = msgWrap.querySelector<HTMLElement>('.wb-user-bubble');
    return (bubble?.textContent ?? '').trim();
  }

  function extractOriginalImages(msgWrap: HTMLElement, originalText: string): ComposerImageAttachment[] {
    const fromStore = options?.images?.getSentImagesForPrompt?.(originalText) ?? [];
    if (fromStore.length > 0) {
      return fromStore.map((img) => ({ ...img }));
    }
    const thumbs = Array.from(
      msgWrap.querySelectorAll<HTMLImageElement>('.wb-user-bubble .wb-bubble-img-thumb'),
    );
    const extracted: ComposerImageAttachment[] = [];
    thumbs.forEach((thumb, idx) => {
      const src = thumb.getAttribute('src') ?? thumb.src ?? '';
      if (!src.startsWith('data:image/')) return;
      const mimeMatch = src.match(/^data:([^;]+);/i);
      extracted.push({
        id: `orig-img-${idx + 1}`,
        name: (thumb.alt || `image-${idx + 1}.png`).trim() || `image-${idx + 1}.png`,
        mimeType: mimeMatch?.[1] || 'image/png',
        dataUrl: src,
      });
    });
    return extracted;
  }

  function isSameEditingTarget(msgWrap: HTMLElement, turnIndex: number): boolean {
    if (editingTurnIndex === null && editingMessageId === null) return false;
    const msgId = msgWrap.dataset.msgId;
    if (editingMessageId && msgId) {
      return editingMessageId === msgId;
    }
    return editingTurnIndex === turnIndex;
  }

  function closeFallbackLightbox(): void {
    if (fallbackLightboxEl) {
      fallbackLightboxEl.remove();
      fallbackLightboxEl = null;
    }
  }

  function openImageLightbox(img: ComposerImageAttachment): void {
    if (options?.images?.openLightbox) {
      options.images.openLightbox(img);
      return;
    }
    closeFallbackLightbox();
    const overlay = doc.createElement('div');
    overlay.className = 'wb-img-lightbox';
    overlay.dataset.testid = 'wb-img-lightbox';

    const card = doc.createElement('div');
    card.className = 'wb-img-lightbox-card';
    card.addEventListener('click', (e) => e.stopPropagation());

    const preview = doc.createElement('img');
    preview.src = img.dataUrl;
    preview.alt = img.name;
    preview.className = 'wb-img-lightbox-img';

    const footer = doc.createElement('div');
    footer.className = 'wb-img-lightbox-footer';
    const caption = doc.createElement('span');
    caption.textContent = img.name;
    const closeBtn = doc.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'wb-btn';
    closeBtn.textContent = '关闭';
    closeBtn.addEventListener('click', closeFallbackLightbox);
    footer.append(caption, closeBtn);

    card.append(preview, footer);
    overlay.appendChild(card);
    overlay.addEventListener('click', closeFallbackLightbox);
    doc.body.appendChild(overlay);
    fallbackLightboxEl = overlay;
  }

  function makeUniqueImageName(rawName: string | undefined, fallbackSeq: number): string {
    const baseName =
      (rawName || `screenshot-${fallbackSeq}.png`).trim() || `screenshot-${fallbackSeq}.png`;
    const existingNames = new Set(editingImages.map((item) => item.name.toLowerCase()));
    if (!existingNames.has(baseName.toLowerCase())) {
      return baseName;
    }
    const dotIdx = baseName.lastIndexOf('.');
    const stem = dotIdx > 0 ? baseName.slice(0, dotIdx) : baseName;
    const ext = dotIdx > 0 ? baseName.slice(dotIdx) : '';
    let suffix = 2;
    while (existingNames.has(`${stem}-${suffix}${ext}`.toLowerCase())) {
      suffix += 1;
    }
    return `${stem}-${suffix}${ext}`;
  }

  async function addInlineImageFiles(fileList: FileList | File[]): Promise<number> {
    if (submitting) return 0;
    const candidates = Array.from(fileList).filter((f) => f.type.startsWith('image/'));
    if (candidates.length === 0) return 0;

    let addedCount = 0;
    let sawTooLarge = false;
    let sawLimitReached = false;

    for (const file of candidates) {
      if (editingImages.length >= maxImages) {
        sawLimitReached = true;
        break;
      }
      if (file.size > maxImageBytes) {
        sawTooLarge = true;
        continue;
      }
      try {
        const dataUrl = await readFileAsDataUrl(file);
        imageSeq += 1;
        const nextItem: ComposerImageAttachment = {
          id: `edit-img-${Date.now()}-${imageSeq}`,
          name: makeUniqueImageName(file.name, imageSeq),
          mimeType: file.type || 'image/png',
          dataUrl,
          sizeBytes: file.size,
        };
        editingImages = [...editingImages, nextItem];
        addedCount += 1;
      } catch {
        // Ignore unreadable image files
      }
    }

    if (addedCount > 0) {
      editingError = null;
      activeErrorSetter?.(null);
      activeStripSync?.();
    } else if (sawLimitReached) {
      const msg = `最多可附带 ${maxImages} 张图片`;
      editingError = msg;
      activeErrorSetter?.(msg);
    } else if (sawTooLarge) {
      const maxMb = Math.max(1, Math.round(maxImageBytes / (1024 * 1024)));
      const msg = `单张图片不能超过 ${maxMb} MB`;
      editingError = msg;
      activeErrorSetter?.(msg);
    }
    return addedCount;
  }

  function ensureHiddenFileInput(): HTMLInputElement {
    if (hiddenFileInputEl && hiddenFileInputEl.isConnected) {
      return hiddenFileInputEl;
    }
    const input = doc.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.multiple = true;
    input.hidden = true;
    input.dataset.testid = 'wb-inline-edit-file-input';
    input.addEventListener('change', () => {
      if (input.files && input.files.length > 0) {
        void addInlineImageFiles(input.files);
      }
      input.value = '';
    });
    root.appendChild(input);
    hiddenFileInputEl = input;
    return input;
  }

  function clearEditorDomOnly(): void {
    if (inlineModelTriggerDispose) {
      inlineModelTriggerDispose();
      inlineModelTriggerDispose = null;
    }
    activeStripSync = null;
    activeErrorSetter = null;
    for (const box of Array.from(root.querySelectorAll('.wb-inline-edit-box'))) {
      box.remove();
    }
    for (const hiddenBubble of Array.from(
      root.querySelectorAll<HTMLElement>('.wb-user-bubble[data-gcb-editing="1"]'),
    )) {
      hiddenBubble.removeAttribute('data-gcb-editing');
      hiddenBubble.hidden = false;
    }
  }

  function closeInlineEditor(): void {
    closeFallbackLightbox();
    editingTurnIndex = null;
    editingMessageId = null;
    editingOriginalText = '';
    editingDraft = '';
    editingError = null;
    editingSelStart = null;
    editingSelEnd = null;
    editingImages = [];
    editingOriginalImages = [];
    editingOriginalImageIds = new Set<string>();
    editingInitialModelKey = '';
    editingInitialModelLabel = '';
    submitting = false;
    clearEditorDomOnly();
  }

  function renderInlineEditor(
    msgWrap: HTMLElement,
    turnIndex: number,
    originalText: string,
    renderOpts?: {
      draft?: string;
      error?: string | null;
      selStart?: number | null;
      selEnd?: number | null;
      restoreExistingSession?: boolean;
    },
  ): void {
    clearEditorDomOnly();
    editingTurnIndex = turnIndex;
    editingMessageId = msgWrap.dataset.msgId || null;
    editingOriginalText = originalText;
    editingDraft = renderOpts?.draft ?? originalText;
    editingError = renderOpts?.error ?? null;

    if (!renderOpts?.restoreExistingSession) {
      const initialImgs = extractOriginalImages(msgWrap, originalText);
      editingOriginalImages = initialImgs.map((img) => ({ ...img }));
      editingImages = initialImgs.map((img) => ({ ...img }));
      editingOriginalImageIds = new Set(initialImgs.map((img) => img.id));
      const initModelSel = options?.modelPicker?.getDesiredSelection?.() ?? null;
      editingInitialModelKey = serializeModelSelectionKey(initModelSel);
      editingInitialModelLabel =
        (options?.modelPicker?.getCurrentDisplayLabel?.() ?? initModelSel?.currentLabel ?? '')
          .replace(/\s+/g, ' ')
          .trim();
    }

    const bubble = msgWrap.querySelector<HTMLElement>('.wb-user-bubble');
    if (bubble) {
      bubble.setAttribute('data-gcb-editing', '1');
      bubble.hidden = true;
    }

    const box = doc.createElement('div');
    box.className = 'wb-inline-edit-box';
    box.dataset.testid = 'wb-inline-edit-box';

    const stripHost = doc.createElement('div');
    stripHost.className = 'wb-composer-image-strip wb-inline-edit-image-strip';
    stripHost.dataset.testid = 'wb-inline-edit-image-strip';

    const textarea = doc.createElement('textarea');
    textarea.className = 'wb-inline-edit-textarea';
    textarea.dataset.testid = 'wb-inline-edit-textarea';
    textarea.placeholder = '编辑消息内容（支持粘贴或拖拽图片，Ctrl+Enter 重新执行 · Esc 取消）...';
    textarea.value = editingDraft;
    textarea.rows = 2;

    const resizeEditorTextarea = () => {
      autoResizeTextarea(textarea, {
        minHeightPx: INLINE_EDIT_TEXTAREA_MIN_HEIGHT_PX,
        maxHeightPx: INLINE_EDIT_TEXTAREA_MAX_HEIGHT_PX,
      });
    };

    const errorEl = doc.createElement('div');
    errorEl.className = 'wb-inline-edit-error';
    errorEl.dataset.testid = 'wb-inline-edit-error';
    errorEl.setAttribute('role', 'alert');

    const setInlineError = (msg: string | null) => {
      if (msg) {
        errorEl.textContent = msg;
        errorEl.hidden = false;
      } else {
        errorEl.textContent = '';
        errorEl.hidden = true;
      }
    };
    setInlineError(editingError);
    activeErrorSetter = setInlineError;

    const btnRow = doc.createElement('div');
    btnRow.className = 'wb-inline-edit-actions';

    const leftBar = doc.createElement('div');
    leftBar.className = 'wb-inline-edit-left';

    const addImgBtn = doc.createElement('button');
    addImgBtn.type = 'button';
    addImgBtn.className = 'wb-btn wb-btn-ghost wb-composer-add-img-btn wb-inline-edit-add-img-btn';
    addImgBtn.dataset.testid = 'wb-inline-edit-add-image';
    addImgBtn.title = '添加图片（也支持直接粘贴截图或拖拽图片到编辑框）';
    const addImgLabel = doc.createElement('span');
    addImgLabel.textContent = '图片';
    addImgBtn.append(createImageIconSvg(doc), addImgLabel);
    addImgBtn.addEventListener('click', () => {
      if (submitting) return;
      ensureHiddenFileInput().click();
    });

    const hint = doc.createElement('span');
    hint.className = 'wb-inline-edit-hint';
    hint.textContent = 'Ctrl+Enter 重新执行 · Esc 取消';

    leftBar.append(addImgBtn, hint);

    const rightBtns = doc.createElement('div');
    rightBtns.className = 'wb-inline-edit-btns';

    let modelBtnEl: HTMLButtonElement | null = null;
    if (options?.modelPicker) {
      const trig = options.modelPicker.createInlineTriggerButton({
        testid: 'wb-inline-edit-model-btn',
        className: 'wb-inline-edit-model-btn',
      });
      modelBtnEl = trig.button;
      inlineModelTriggerDispose = trig.dispose;
    }

    const cancelBtn = doc.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'wb-btn wb-btn-ghost';
    cancelBtn.dataset.testid = 'wb-inline-edit-cancel';
    cancelBtn.textContent = '取消';
    cancelBtn.addEventListener('click', () => {
      closeInlineEditor();
    });

    const runBtn = doc.createElement('button');
    runBtn.type = 'button';
    runBtn.className = 'wb-btn wb-btn-primary';
    runBtn.dataset.testid = 'wb-inline-edit-submit';
    runBtn.textContent = '从此处重新执行 →';

    const syncSubmitDisabled = () => {
      if (submitting) {
        runBtn.disabled = true;
        return;
      }
      runBtn.disabled = textarea.value.trim().length === 0 && editingImages.length === 0;
    };

    const syncImageStrip = () => {
      stripHost.replaceChildren();
      if (editingImages.length === 0) {
        stripHost.hidden = true;
      } else {
        stripHost.hidden = false;
        for (const img of editingImages) {
          const chip = doc.createElement('div');
          chip.className = 'wb-composer-img-chip';
          chip.dataset.testid = 'wb-inline-edit-img-chip';
          chip.dataset.imageId = img.id;
          chip.dataset.origin = editingOriginalImageIds.has(img.id) ? 'existing' : 'added';
          chip.title = `${img.name}（点击查看大图）`;

          const thumb = doc.createElement('img');
          thumb.className = 'wb-composer-img-thumb';
          thumb.src = img.dataUrl;
          thumb.alt = img.name;
          thumb.addEventListener('click', () => openImageLightbox(img));

          const removeBtn = doc.createElement('button');
          removeBtn.type = 'button';
          removeBtn.className = 'wb-composer-img-remove';
          removeBtn.dataset.testid = 'wb-inline-edit-img-remove';
          removeBtn.setAttribute('aria-label', `移除图片 ${img.name}`);
          removeBtn.textContent = '×';
          removeBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            if (submitting) return;
            editingImages = editingImages.filter((item) => item.id !== img.id);
            syncImageStrip();
            if (editingError) {
              editingError = null;
              setInlineError(null);
            }
          });

          chip.append(thumb, removeBtn);
          stripHost.appendChild(chip);
        }
      }
      box.dataset.gcbImgCount = String(editingImages.length);
      syncSubmitDisabled();
    };
    activeStripSync = syncImageStrip;
    syncImageStrip();

    const syncSelection = () => {
      editingSelStart = textarea.selectionStart;
      editingSelEnd = textarea.selectionEnd;
    };

    textarea.addEventListener('input', () => {
      editingDraft = textarea.value;
      syncSelection();
      resizeEditorTextarea();
      syncSubmitDisabled();
      if (editingError) {
        editingError = null;
        setInlineError(null);
      }
    });
    textarea.addEventListener('keyup', syncSelection);
    textarea.addEventListener('click', syncSelection);

    box.addEventListener('dragover', (e) => {
      if (submitting) return;
      const hasFiles =
        Array.from(e.dataTransfer?.types ?? []).includes('Files') ||
        (e.dataTransfer?.files?.length ?? 0) > 0;
      if (!hasFiles) return;
      e.preventDefault();
      e.stopPropagation();
      box.classList.add('gcb-drag-over');
    });
    box.addEventListener('dragleave', (e) => {
      const related = e.relatedTarget as Node | null;
      if (!related || !box.contains(related)) {
        box.classList.remove('gcb-drag-over');
      }
    });
    box.addEventListener('drop', (e) => {
      box.classList.remove('gcb-drag-over');
      if (submitting) return;
      const files = e.dataTransfer?.files;
      if (!files || files.length === 0) return;
      const hasImg = Array.from(files).some((f) => f.type.startsWith('image/'));
      if (!hasImg) return;
      e.preventDefault();
      e.stopPropagation();
      void addInlineImageFiles(files);
    });

    const setControlsSubmitting = (busy: boolean) => {
      runBtn.disabled = busy ? true : textarea.value.trim().length === 0 && editingImages.length === 0;
      cancelBtn.disabled = busy;
      addImgBtn.disabled = busy;
      if (modelBtnEl) modelBtnEl.disabled = busy;
      runBtn.textContent = busy ? '正在重新执行…' : '从此处重新执行 →';
    };

    const doSubmit = async () => {
      if (submitting) return;
      const trimmedText = textarea.value.trim();
      const nextText = trimmedText || (editingImages.length > 0 ? IMAGE_ONLY_FALLBACK_PROMPT : '');
      if (!nextText) return;
      options?.modelPicker?.closeMenu();
      submitting = true;
      editingError = null;
      setInlineError(null);
      setControlsSubmitting(true);
      try {
        const liveWraps = getRealUserMsgWraps();
        const liveIndex = liveWraps.indexOf(msgWrap);
        const resolvedTurnIndex = liveIndex >= 0 ? liveIndex : turnIndex;
        const params: RerunFromMessageParams = {
          originalText,
          newText: nextText,
          userTurnIndex: resolvedTurnIndex,
        };
        const msgId = msgWrap.dataset.msgId;
        const domKey = msgWrap.dataset.domMessageKey;
        if (msgId) params.messageId = msgId;
        if (domKey) params.domMessageKey = domKey;

        const addedImages = editingImages.filter((img) => !editingOriginalImageIds.has(img.id));
        const currentIds = new Set(editingImages.map((img) => img.id));
        const removedImages = editingOriginalImages.filter((img) => !currentIds.has(img.id));
        const imagesModified = addedImages.length > 0 || removedImages.length > 0;

        if (editingImages.length > 0 || imagesModified) {
          params.images = editingImages.map((img) => ({ ...img }));
        }
        if (addedImages.length > 0) {
          params.addedImages = addedImages.map((img) => ({ ...img }));
        }
        if (removedImages.length > 0) {
          params.removedImageNames = removedImages.map((img) => img.name);
        }
        if (imagesModified) {
          params.imagesModified = true;
        }

        const currentModelSel = options?.modelPicker?.getDesiredSelection?.() ?? null;
        if (currentModelSel) {
          params.modelSelection = currentModelSel;
          const nextModelKey = serializeModelSelectionKey(currentModelSel);
          if (nextModelKey && nextModelKey !== editingInitialModelKey) {
            params.modelChanged = true;
            if (editingInitialModelLabel) {
              params.previousModelLabel = editingInitialModelLabel;
            }
          }
        }

        await controller.rerunFromMessage(params);
        closeInlineEditor();
      } catch (err) {
        const errMsg =
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : '原地编辑重新执行失败，请稍后重试';
        submitting = false;
        editingError = errMsg;
        if (box.isConnected) {
          setControlsSubmitting(false);
          setInlineError(errMsg);
        } else {
          restoreInlineEditorIfDetached();
        }
      }
    };

    runBtn.addEventListener('click', () => {
      void doSubmit();
    });

    textarea.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        if (options?.modelPicker?.isMenuOpen()) {
          options.modelPicker.closeMenu();
          return;
        }
        if (fallbackLightboxEl) {
          closeFallbackLightbox();
          return;
        }
        if (options?.images?.isLightboxOpen?.()) {
          return;
        }
        closeInlineEditor();
        return;
      }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) {
        e.preventDefault();
        void doSubmit();
      }
    });

    if (modelBtnEl) {
      rightBtns.append(modelBtnEl, cancelBtn, runBtn);
    } else {
      rightBtns.append(cancelBtn, runBtn);
    }
    btnRow.append(leftBar, rightBtns);
    box.append(stripHost, textarea, errorEl, btnRow);

    if (bubble) {
      bubble.insertAdjacentElement('afterend', box);
    } else {
      msgWrap.prepend(box);
    }
    resizeEditorTextarea();
    textarea.focus();
    const start = renderOpts?.selStart ?? textarea.value.length;
    const end = renderOpts?.selEnd ?? textarea.value.length;
    textarea.setSelectionRange(start, end);
  }

  function restoreInlineEditorIfDetached(): void {
    if (submitting) return;
    if (editingTurnIndex === null && editingMessageId === null) return;
    if (root.querySelector('.wb-inline-edit-box')) return;

    const userMsgs = getRealUserMsgWraps();
    let targetWrap: HTMLElement | undefined;
    let targetIdx = -1;

    if (editingMessageId) {
      targetIdx = userMsgs.findIndex((w) => w.dataset.msgId === editingMessageId);
      if (targetIdx >= 0) targetWrap = userMsgs[targetIdx];
    }
    if (!targetWrap && editingTurnIndex !== null && editingTurnIndex >= 0 && editingTurnIndex < userMsgs.length) {
      const candidate = userMsgs[editingTurnIndex]!;
      if (!editingOriginalText || extractBubbleText(candidate) === editingOriginalText) {
        targetWrap = candidate;
        targetIdx = editingTurnIndex;
      }
    }

    if (!targetWrap || targetIdx < 0) {
      closeInlineEditor();
      return;
    }

    renderInlineEditor(targetWrap, targetIdx, editingOriginalText || extractBubbleText(targetWrap), {
      draft: editingDraft,
      error: editingError,
      selStart: editingSelStart,
      selEnd: editingSelEnd,
      restoreExistingSession: true,
    });
  }

  function attachEditButtonToUserMsgWrap(msgWrap: HTMLElement): void {
    if (msgWrap.dataset.optimisticSend === '1') return;
    const actions = msgWrap.querySelector<HTMLElement>('.wb-msg-actions.user');
    if (!actions || !msgWrap.querySelector('.wb-user-bubble')) return;
    if (actions.querySelector('[data-testid="wb-user-msg-edit"]')) return;

    const editBtn = doc.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'wb-action-icon-btn wb-user-edit-btn';
    editBtn.dataset.testid = 'wb-user-msg-edit';
    editBtn.title = '编辑并从当前位置重新执行';
    editBtn.setAttribute('aria-label', '编辑并从当前位置重新执行');
    const label = doc.createElement('span');
    label.textContent = '编辑';
    editBtn.append(createPencilIconSvg(doc), label);

    editBtn.addEventListener('click', () => {
      const liveWraps = getRealUserMsgWraps();
      const currentTurnIndex = liveWraps.indexOf(msgWrap);
      if (currentTurnIndex < 0) return;

      if (isSameEditingTarget(msgWrap, currentTurnIndex) && root.querySelector('.wb-inline-edit-box')) {
        closeInlineEditor();
        return;
      }
      const originalText = extractBubbleText(msgWrap);
      const originalImages = extractOriginalImages(msgWrap, originalText);
      if (!originalText && originalImages.length === 0) return;
      renderInlineEditor(msgWrap, currentTurnIndex, originalText);
    });

    actions.appendChild(editBtn);
  }

  function syncEditButtons(): void {
    const userMsgs = getRealUserMsgWraps();
    userMsgs.forEach(attachEditButtonToUserMsgWrap);
  }

  const onDocPaste = (e: ClipboardEvent) => {
    if (submitting) return;
    const activeBox = root.querySelector<HTMLElement>('.wb-inline-edit-box');
    if (!activeBox) return;

    const target = e.target as HTMLElement | null;
    const inInlineBox = Boolean(target?.closest('.wb-inline-edit-box'));
    if (!inInlineBox) {
      if (target?.closest('.wb-composer')) return;
      if (
        target?.closest(
          'input, textarea, select, [contenteditable="true"], .wb-modal, [data-testid="wb-img-lightbox"]',
        )
      ) {
        return;
      }
    }

    const cd = e.clipboardData;
    if (!cd) return;

    const imageFiles: File[] = [];
    if (cd.items) {
      for (const item of Array.from(cd.items)) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) imageFiles.push(f);
        }
      }
    }
    if (imageFiles.length === 0 && cd.files) {
      for (const f of Array.from(cd.files)) {
        if (f.type.startsWith('image/')) {
          imageFiles.push(f);
        }
      }
    }
    if (imageFiles.length === 0) return;

    const plainText = (cd.getData?.('text/plain') ?? '').trim();
    const matchesFileNameOnly =
      plainText.length > 0 &&
      imageFiles.some((f) => f.name && f.name.toLowerCase() === plainText.toLowerCase());
    if (!plainText || matchesFileNameOnly) {
      e.preventDefault();
    }
    void addInlineImageFiles(imageFiles);
  };

  const onDocKeyDown = (e: KeyboardEvent) => {
    if (fallbackLightboxEl && e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closeFallbackLightbox();
    }
  };

  const observer = new MutationObserver((records) => {
    for (let r = 0; r < records.length; r += 1) {
      const rec = records[r]!;
      for (let n = 0; n < rec.addedNodes.length; n += 1) {
        const added = rec.addedNodes[n];
        if (!(added instanceof HTMLElement)) continue;
        if (
          added.classList.contains('wb-msg-streaming') ||
          added.classList.contains('wb-live-status-row') ||
          added.classList.contains('wb-msg-assistant') ||
          added.classList.contains('wb-decision-card')
        ) {
          continue;
        }
        if (added.classList.contains('wb-msg-user')) {
          attachEditButtonToUserMsgWrap(added);
        } else if (
          added.classList.contains('wb-msg-actions') &&
          added.classList.contains('user')
        ) {
          const wrap = added.closest<HTMLElement>('.wb-msg.wb-msg-user');
          if (wrap) attachEditButtonToUserMsgWrap(wrap);
        } else if (added.childElementCount > 0) {
          const nested = added.querySelectorAll<HTMLElement>('.wb-msg.wb-msg-user');
          for (let k = 0; k < nested.length; k += 1) {
            attachEditButtonToUserMsgWrap(nested[k]!);
          }
        }
      }
    }
    if (!submitting && (editingTurnIndex !== null || editingMessageId !== null)) {
      if (!root.querySelector('.wb-inline-edit-box')) {
        restoreInlineEditorIfDetached();
      }
    }
  });
  observer.observe(root, { childList: true, subtree: true });

  const onWindowResize = () => {
    const activeTa = root.querySelector<HTMLTextAreaElement>(
      '[data-testid="wb-inline-edit-textarea"]',
    );
    if (activeTa) {
      autoResizeTextarea(activeTa, {
        minHeightPx: INLINE_EDIT_TEXTAREA_MIN_HEIGHT_PX,
        maxHeightPx: INLINE_EDIT_TEXTAREA_MAX_HEIGHT_PX,
      });
    }
  };
  doc.addEventListener('paste', onDocPaste);
  doc.addEventListener('keydown', onDocKeyDown, true);
  doc.defaultView?.addEventListener('resize', onWindowResize);

  syncEditButtons();

  return {
    dispose() {
      closeInlineEditor();
      observer.disconnect();
      doc.removeEventListener('paste', onDocPaste);
      doc.removeEventListener('keydown', onDocKeyDown, true);
      doc.defaultView?.removeEventListener('resize', onWindowResize);
      if (hiddenFileInputEl) {
        hiddenFileInputEl.remove();
        hiddenFileInputEl = null;
      }
    },
  };
}
