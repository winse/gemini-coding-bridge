import { ComposerImageAttachment } from '../runtime-messages';

export type ComposerImagePrewarmState = 'idle' | 'prewarming' | 'ready' | 'failed';

export interface WorkbenchComposerImagesOptions {
  maxImages?: number;
  maxImageBytes?: number;
  doc?: Document;
  onImagesAdded?: (added: ComposerImageAttachment[]) => void;
  onImageRemoved?: (removed: ComposerImageAttachment, removedIndex: number) => void;
  onImagesCleared?: (cleared: ComposerImageAttachment[]) => void;
}

export interface WorkbenchComposerImagesHandle {
  getImages(): ComposerImageAttachment[];
  consumeImagesForSubmit(promptText?: string): ComposerImageAttachment[];
  restoreImages(images: ComposerImageAttachment[]): void;
  remapSentImagesPrompt(oldPromptText: string, newPromptText: string): void;
  setImagePrewarmState(imageId: string, state: ComposerImagePrewarmState, detail?: string): void;
  addFiles(files: FileList | File[]): Promise<number>;
  clear(opts?: { silent?: boolean }): void;
  dispose(): void;
}

const DEFAULT_MAX_IMAGES = 6;
const DEFAULT_MAX_IMAGE_BYTES = 8 * 1024 * 1024; // 8 MB per image
export const IMAGE_ONLY_FALLBACK_PROMPT = '请查看附带的图片。';

function normalizePromptKey(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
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
 * Mounts image attachment support inside the Workbench composer:
 * - Paste (Ctrl+V / Cmd+V), Drag & Drop, and "+ 图片" file picker button
 * - Live thumbnail preview strip inside `.wb-composer` with individual remove & lightbox zoom
 * - Image-only submission helper (auto-fills a concise prompt when sending images without text)
 * - Displays thumbnails of sent images inside matching `.wb-user-bubble` turns in the chat stream
 */
export function mountWorkbenchComposerImages(
  root: HTMLElement,
  options?: WorkbenchComposerImagesOptions,
): WorkbenchComposerImagesHandle {
  const doc = options?.doc ?? document;
  const maxImages = options?.maxImages ?? DEFAULT_MAX_IMAGES;
  const maxImageBytes = options?.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES;

  let images: ComposerImageAttachment[] = [];
  let seq = 0;
  let lightboxEl: HTMLDivElement | null = null;
  let hiddenInputEl: HTMLInputElement | null = null;
  // Remember recently sent images keyed by normalized prompt text so user bubbles display them
  const sentImagesByPrompt = new Map<string, ComposerImageAttachment[]>();
  const prewarmStateById = new Map<string, { state: ComposerImagePrewarmState; detail?: string }>();

  function applyStatusBadge(
    badge: HTMLElement,
    state: ComposerImagePrewarmState,
    detail?: string,
  ): void {
    badge.dataset.state = state;
    if (state === 'ready') {
      badge.textContent = '✓';
      badge.title = detail || '已预热到左侧对话框，提交时无需等待上传';
      badge.setAttribute('aria-label', badge.title);
    } else if (state === 'prewarming') {
      badge.textContent = '';
      badge.title = detail || '正在预热上传到左侧对话框...';
      badge.setAttribute('aria-label', badge.title);
    } else if (state === 'failed') {
      badge.textContent = '!';
      badge.title = detail || '预热未完成，提交时将自动重新上传';
      badge.setAttribute('aria-label', badge.title);
    } else {
      badge.textContent = '';
      badge.removeAttribute('title');
      badge.removeAttribute('aria-label');
    }
  }

  function updateSingleChipBadge(imageId: string): void {
    const chip = root.querySelector<HTMLElement>(
      `[data-testid="wb-composer-img-chip"][data-image-id="${imageId}"]`,
    );
    if (!chip) return;
    const badge = chip.querySelector<HTMLElement>('[data-testid="wb-composer-img-status"]');
    if (!badge) return;
    const entry = prewarmStateById.get(imageId);
    applyStatusBadge(badge, entry?.state ?? 'idle', entry?.detail);
  }

  function closeLightbox(): void {
    if (lightboxEl) {
      lightboxEl.remove();
      lightboxEl = null;
    }
  }

  function openLightbox(img: ComposerImageAttachment): void {
    closeLightbox();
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
    closeBtn.addEventListener('click', closeLightbox);
    footer.append(caption, closeBtn);

    card.append(preview, footer);
    overlay.appendChild(card);
    overlay.addEventListener('click', closeLightbox);
    doc.body.appendChild(overlay);
    lightboxEl = overlay;
  }

  function ensureHiddenFileInput(): HTMLInputElement {
    if (hiddenInputEl && hiddenInputEl.isConnected) {
      return hiddenInputEl;
    }
    const input = doc.createElement('input');
    input.type = 'file';
    input.accept = 'image/*';
    input.multiple = true;
    input.hidden = true;
    input.dataset.testid = 'wb-composer-file-input';
    input.addEventListener('change', () => {
      if (input.files && input.files.length > 0) {
        void addFiles(input.files);
      }
      input.value = '';
    });
    root.appendChild(input);
    hiddenInputEl = input;
    return input;
  }

  function buildStripSignature(): string {
    return images.map((i) => i.id).join(',');
  }

  function syncComposerDom(): void {
    const comp = root.querySelector<HTMLElement>('.wb-composer');
    const compLeft = comp?.querySelector<HTMLElement>('.wb-composer-left') ?? null;
    if (!comp || !compLeft) return;

    // 1. Ensure "+ 图片" button exists in .wb-composer-left
    if (!compLeft.querySelector('[data-testid="wb-composer-add-image"]')) {
      const addBtn = doc.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'wb-btn wb-btn-ghost wb-composer-add-img-btn';
      addBtn.dataset.testid = 'wb-composer-add-image';
      addBtn.title = '添加图片（也支持直接粘贴截图或拖拽图片到输入框）';
      const label = doc.createElement('span');
      label.textContent = '图片';
      addBtn.append(createImageIconSvg(doc), label);
      addBtn.addEventListener('click', () => {
        ensureHiddenFileInput().click();
      });
      compLeft.appendChild(addBtn);
    }

    // 2. Ensure thumbnail strip matches current images state
    const notifyImageCount = () => {
      const nextCount = String(images.length);
      if (comp.dataset.gcbImgCount !== nextCount) {
        comp.dataset.gcbImgCount = nextCount;
        comp.dispatchEvent(
          new CustomEvent('gcb:composer-images-change', {
            bubbles: true,
            detail: { count: images.length },
          }),
        );
      }
    };

    const existingStrip = comp.querySelector<HTMLElement>('[data-testid="wb-composer-image-strip"]');
    const sig = buildStripSignature();

    if (images.length === 0) {
      if (existingStrip) {
        existingStrip.remove();
      }
      notifyImageCount();
      return;
    }

    if (existingStrip && existingStrip.dataset.gcbImgSig === sig) {
      notifyImageCount();
      return;
    }

    const strip = doc.createElement('div');
    strip.className = 'wb-composer-image-strip';
    strip.dataset.testid = 'wb-composer-image-strip';
    strip.dataset.gcbImgSig = sig;

    for (const img of images) {
      const chip = doc.createElement('div');
      chip.className = 'wb-composer-img-chip';
      chip.dataset.testid = 'wb-composer-img-chip';
      chip.dataset.imageId = img.id;
      chip.title = `${img.name}（点击查看大图）`;

      const thumb = doc.createElement('img');
      thumb.className = 'wb-composer-img-thumb';
      thumb.src = img.dataUrl;
      thumb.alt = img.name;
      thumb.addEventListener('click', () => openLightbox(img));

      const statusBadge = doc.createElement('span');
      statusBadge.className = 'wb-composer-img-status';
      statusBadge.dataset.testid = 'wb-composer-img-status';
      const statusEntry = prewarmStateById.get(img.id);
      applyStatusBadge(statusBadge, statusEntry?.state ?? 'idle', statusEntry?.detail);

      const removeBtn = doc.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'wb-composer-img-remove';
      removeBtn.dataset.testid = 'wb-composer-img-remove';
      removeBtn.setAttribute('aria-label', `移除图片 ${img.name}`);
      removeBtn.textContent = '×';
      removeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const removedIdx = images.findIndex((item) => item.id === img.id);
        images = images.filter((item) => item.id !== img.id);
        prewarmStateById.delete(img.id);
        syncComposerDom();
        if (removedIdx >= 0) {
          options?.onImageRemoved?.(img, removedIdx);
        }
      });

      chip.append(thumb, statusBadge, removeBtn);
      strip.appendChild(chip);
    }

    if (existingStrip) {
      existingStrip.replaceWith(strip);
    } else {
      comp.prepend(strip);
    }
    notifyImageCount();
  }

  function syncSentBubbleThumbnails(): void {
    if (sentImagesByPrompt.size === 0) return;
    const bubbles = root.querySelectorAll<HTMLElement>('.wb-user-bubble:not([data-gcb-imgs-attached])');
    for (const bubble of Array.from(bubbles)) {
      const textEl = bubble.querySelector<HTMLElement>('.wb-user-bubble-content') ?? bubble;
      const key = normalizePromptKey(textEl.textContent ?? '');
      const matched = sentImagesByPrompt.get(key);
      if (!matched || matched.length === 0) continue;

      bubble.setAttribute('data-gcb-imgs-attached', '1');
      const row = doc.createElement('div');
      row.className = 'wb-bubble-images';
      row.dataset.testid = 'wb-user-bubble-images';
      for (const img of matched) {
        const thumb = doc.createElement('img');
        thumb.className = 'wb-bubble-img-thumb';
        thumb.src = img.dataUrl;
        thumb.alt = img.name;
        thumb.title = `${img.name}（点击查看大图）`;
        thumb.addEventListener('click', () => openLightbox(img));
        row.appendChild(thumb);
      }
      bubble.prepend(row);
    }
  }

  async function addFiles(fileList: FileList | File[]): Promise<number> {
    const candidates = Array.from(fileList).filter((f) => f.type.startsWith('image/'));
    if (candidates.length === 0) return 0;

    const addedItems: ComposerImageAttachment[] = [];
    for (const file of candidates) {
      if (images.length >= maxImages) break;
      if (file.size > maxImageBytes) continue;
      try {
        const dataUrl = await readFileAsDataUrl(file);
        seq += 1;
        const nextItem: ComposerImageAttachment = {
          id: `img-${Date.now()}-${seq}`,
          name: file.name || `screenshot-${seq}.png`,
          mimeType: file.type || 'image/png',
          dataUrl,
          sizeBytes: file.size,
        };
        images = [...images, nextItem];
        addedItems.push(nextItem);
      } catch {
        // Ignore unreadable image files
      }
    }
    if (addedItems.length > 0) {
      syncComposerDom();
      options?.onImagesAdded?.(addedItems);
    }
    return addedItems.length;
  }

  function ensureTextForImageOnlySubmit(): void {
    if (images.length === 0) return;
    const textarea = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]');
    if (!textarea || textarea.value.trim().length > 0) return;
    textarea.value = IMAGE_ONLY_FALLBACK_PROMPT;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }

  const onPaste = (e: ClipboardEvent) => {
    const target = e.target as HTMLElement | null;
    if (!target || !target.closest('.wb-composer')) return;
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

    const plainText = cd.getData?.('text/plain') ?? '';
    if (!plainText.trim()) {
      e.preventDefault();
    }
    void addFiles(imageFiles);
  };

  const onDragOver = (e: DragEvent) => {
    const target = e.target as HTMLElement | null;
    const comp = target?.closest<HTMLElement>('.wb-composer');
    if (!comp) return;
    const hasFiles =
      Array.from(e.dataTransfer?.types ?? []).includes('Files') ||
      (e.dataTransfer?.files?.length ?? 0) > 0;
    if (!hasFiles) return;
    e.preventDefault();
    comp.classList.add('gcb-drag-over');
  };

  const onDragLeave = (e: DragEvent) => {
    const target = e.target as HTMLElement | null;
    const comp = target?.closest<HTMLElement>('.wb-composer');
    if (!comp) return;
    const related = e.relatedTarget as Node | null;
    if (!related || !comp.contains(related)) {
      comp.classList.remove('gcb-drag-over');
    }
  };

  const onDrop = (e: DragEvent) => {
    const target = e.target as HTMLElement | null;
    const comp = target?.closest<HTMLElement>('.wb-composer');
    if (!comp) return;
    comp.classList.remove('gcb-drag-over');
    const files = e.dataTransfer?.files;
    if (!files || files.length === 0) return;
    const hasImg = Array.from(files).some((f) => f.type.startsWith('image/'));
    if (!hasImg) return;
    e.preventDefault();
    void addFiles(files);
  };

  const onCaptureClick = (e: MouseEvent) => {
    const target = e.target as HTMLElement | null;
    const submitBtn = target?.closest<HTMLElement>('[data-testid="wb-composer-submit"]');
    if (submitBtn && submitBtn.dataset.composerAction !== 'stop') {
      ensureTextForImageOnlySubmit();
    }
  };

  const onCaptureKeyDown = (e: KeyboardEvent) => {
    if (lightboxEl && e.key === 'Escape') {
      closeLightbox();
      return;
    }
    const target = e.target as HTMLElement | null;
    if (
      target?.matches('[data-testid="wb-composer-input"]') &&
      e.key === 'Enter' &&
      !e.shiftKey &&
      !e.isComposing
    ) {
      ensureTextForImageOnlySubmit();
    }
  };

  const observer = new MutationObserver(() => {
    const comp = root.querySelector('.wb-composer');
    const compLeft = comp?.querySelector('.wb-composer-left') ?? null;
    if (compLeft && !compLeft.querySelector('[data-testid="wb-composer-add-image"]')) {
      syncComposerDom();
    } else if (comp && images.length > 0 && !comp.querySelector('[data-testid="wb-composer-image-strip"]')) {
      syncComposerDom();
    }
    if (sentImagesByPrompt.size > 0) {
      syncSentBubbleThumbnails();
    }
  });
  observer.observe(root, { childList: true, subtree: true });

  root.addEventListener('paste', onPaste);
  root.addEventListener('dragover', onDragOver);
  root.addEventListener('dragleave', onDragLeave);
  root.addEventListener('drop', onDrop);
  root.addEventListener('click', onCaptureClick, true);
  doc.addEventListener('keydown', onCaptureKeyDown, true);

  syncComposerDom();

  return {
    getImages() {
      return [...images];
    },
    consumeImagesForSubmit(promptText?: string) {
      if (images.length === 0) return [];
      const taken = [...images];
      if (promptText) {
        const key = normalizePromptKey(promptText);
        if (key) {
          sentImagesByPrompt.set(key, taken);
        }
      }
      images = [];
      syncComposerDom();
      return taken;
    },
    restoreImages(prev: ComposerImageAttachment[]) {
      if (!prev || prev.length === 0) return;
      const existingIds = new Set(images.map((i) => i.id));
      images = [...prev.filter((p) => !existingIds.has(p.id)), ...images].slice(0, maxImages);
      syncComposerDom();
    },
    remapSentImagesPrompt(oldPromptText: string, newPromptText: string) {
      const oldKey = normalizePromptKey(oldPromptText);
      const newKey = normalizePromptKey(newPromptText);
      if (!oldKey || !newKey || oldKey === newKey) return;
      const existing = sentImagesByPrompt.get(oldKey);
      if (!existing || existing.length === 0) return;
      sentImagesByPrompt.set(newKey, existing);
      syncSentBubbleThumbnails();
    },
    setImagePrewarmState(imageId: string, state: ComposerImagePrewarmState, detail?: string) {
      if (state === 'idle') {
        prewarmStateById.delete(imageId);
      } else {
        prewarmStateById.set(imageId, { state, detail });
      }
      updateSingleChipBadge(imageId);
    },
    addFiles,
    clear(clearOpts?: { silent?: boolean }) {
      const prev = [...images];
      images = [];
      for (const img of prev) {
        prewarmStateById.delete(img.id);
      }
      syncComposerDom();
      if (!clearOpts?.silent && prev.length > 0) {
        options?.onImagesCleared?.(prev);
      }
    },
    dispose() {
      closeLightbox();
      observer.disconnect();
      root.removeEventListener('paste', onPaste);
      root.removeEventListener('dragover', onDragOver);
      root.removeEventListener('dragleave', onDragLeave);
      root.removeEventListener('drop', onDrop);
      root.removeEventListener('click', onCaptureClick, true);
      doc.removeEventListener('keydown', onCaptureKeyDown, true);
      if (hiddenInputEl) {
        hiddenInputEl.remove();
        hiddenInputEl = null;
      }
    },
  };
}
