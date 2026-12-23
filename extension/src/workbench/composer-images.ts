import { classifyAttachmentKind, resolveSafeUploadFileInfo } from '../adapter/common/composer-attachments';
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
  getSentImagesForPrompt(promptText: string): ComposerImageAttachment[];
  consumeImagesForSubmit(promptText?: string): ComposerImageAttachment[];
  restoreImages(images: ComposerImageAttachment[]): void;
  remapSentImagesPrompt(oldPromptText: string, newPromptText: string): void;
  setSentImagesForPrompt(
    promptText: string,
    nextImages: ComposerImageAttachment[],
    oldPromptText?: string,
  ): void;
  openLightbox(img: ComposerImageAttachment): void;
  isLightboxOpen(): boolean;
  setImagePrewarmState(imageId: string, state: ComposerImagePrewarmState, detail?: string): void;
  addFiles(files: FileList | File[]): Promise<number>;
  /** Opens the native file chooser for images / PDF / code attachments. */
  openFilePicker(): void;
  clear(opts?: { silent?: boolean }): void;
  dispose(): void;
}

const DEFAULT_MAX_IMAGES = 10;
const DEFAULT_MAX_IMAGE_BYTES = 20 * 1024 * 1024; // 20 MB per file
const SENT_IMAGES_CACHE_KEY = 'gcb:wb-sent-images-v1';
const MAX_CACHED_PROMPTS = 10;
const MAX_CACHED_TOTAL_CHARS = 3 * 1024 * 1024;
export const IMAGE_ONLY_FALLBACK_PROMPT = '请查看附带的图片。';
export const FILE_ONLY_FALLBACK_PROMPT = '请查看附带的文件。';

const SUPPORTED_NON_IMAGE_EXT_RE =
  /\.(?:pdf|doc|docx|xls|xlsx|ppt|pptx|rtf|odt|ods|odp|mp3|wav|m4a|ogg|flac|aac|opus|weba|mp4|webm|mov|mkv|mpeg|mpg|avi|zip|txt|md|markdown|json|csv|tsv|xml|yaml|yml|toml|ts|tsx|js|jsx|mjs|cjs|rs|py|go|java|kt|kts|gradle|dart|c|cc|cpp|h|hpp|cs|rb|php|swift|scala|sql|sh|bash|zsh|ps1|cmd|bat|html|htm|css|vue|svelte|astro|proto|graphql|lock|ini|cfg|conf|log)$/i;

function isSupportedComposerFile(file: File): boolean {
  if (
    file.type.startsWith('image/') ||
    file.type.startsWith('audio/') ||
    file.type.startsWith('video/') ||
    file.type.startsWith('text/') ||
    file.type === 'application/pdf' ||
    file.type === 'application/json' ||
    file.type === 'application/zip' ||
    file.type === 'application/x-zip-compressed' ||
    file.type === 'application/msword' ||
    file.type === 'application/rtf' ||
    file.type.startsWith('application/vnd.ms-') ||
    file.type.startsWith('application/vnd.openxmlformats-') ||
    file.type.startsWith('application/vnd.oasis.opendocument.')
  ) {
    return true;
  }
  return SUPPORTED_NON_IMAGE_EXT_RE.test(file.name || '');
}

function resolveFileBadgeMeta(
  fileName: string,
  kind: NonNullable<ComposerImageAttachment['kind']>,
): { label: string; toneClass: string } {
  const ext = fileName.includes('.')
    ? fileName.slice(fileName.lastIndexOf('.') + 1).toLowerCase()
    : '';
  if (ext === 'pdf') return { label: 'PDF', toneClass: 'is-pdf' };
  if (['doc', 'docx', 'rtf', 'odt'].includes(ext)) return { label: 'DOC', toneClass: 'is-doc' };
  if (['xls', 'xlsx', 'csv', 'tsv', 'ods'].includes(ext)) return { label: 'XLS', toneClass: 'is-sheet' };
  if (['ppt', 'pptx', 'odp'].includes(ext)) return { label: 'PPT', toneClass: 'is-slide' };
  if (kind === 'audio') return { label: 'AUD', toneClass: 'is-audio' };
  if (kind === 'video') return { label: 'VID', toneClass: 'is-video' };
  if (kind === 'archive' || ext === 'zip') return { label: 'ZIP', toneClass: 'is-zip' };
  if (kind === 'code') return { label: ext.slice(0, 4).toUpperCase() || 'CODE', toneClass: 'is-code' };
  return { label: ext.slice(0, 4).toUpperCase() || 'FILE', toneClass: 'is-doc' };
}

function formatAttachmentBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function normalizePromptKey(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function normalizePromptCompactKey(text: string): string {
  return text.replace(/\s+/g, '').trim();
}

function loadCachedSentImages(): Map<string, ComposerImageAttachment[]> {
  const map = new Map<string, ComposerImageAttachment[]>();
  try {
    const raw =
      typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(SENT_IMAGES_CACHE_KEY) : null;
    if (!raw) return map;
    const parsed = JSON.parse(raw) as Array<{ key?: unknown; images?: unknown }>;
    if (!Array.isArray(parsed)) return map;
    for (const item of parsed) {
      if (typeof item?.key !== 'string' || !Array.isArray(item.images)) continue;
      const valid = item.images.filter(
        (img): img is ComposerImageAttachment =>
          Boolean(
            img &&
              typeof img === 'object' &&
              typeof (img as ComposerImageAttachment).dataUrl === 'string',
          ),
      );
      if (valid.length > 0) map.set(item.key, valid);
    }
  } catch {
    // Ignore storage read errors
  }
  return map;
}

function saveCachedSentImages(map: Map<string, ComposerImageAttachment[]>): void {
  try {
    if (typeof sessionStorage === 'undefined') return;
    const entries = Array.from(map.entries()).slice(-MAX_CACHED_PROMPTS);
    const kept: Array<{ key: string; images: ComposerImageAttachment[] }> = [];
    let totalChars = 0;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const [key, imgs] = entries[i]!;
      const size =
        key.length + imgs.reduce((sum, img) => sum + img.dataUrl.length + img.name.length, 0);
      if (totalChars + size > MAX_CACHED_TOTAL_CHARS && kept.length > 0) break;
      totalChars += size;
      kept.unshift({ key, images: imgs });
    }
    sessionStorage.setItem(SENT_IMAGES_CACHE_KEY, JSON.stringify(kept));
  } catch {
    // Ignore quota or storage errors
  }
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

/**
 * Mounts image attachment support inside the Workbench composer:
 * - Paste (Ctrl+V / Cmd+V), Drag & Drop, and `openFilePicker()` (triggered from the composer "+" menu)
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
  const sentImagesByPrompt = loadCachedSentImages();
  const prewarmStateById = new Map<string, { state: ComposerImagePrewarmState; detail?: string }>();

  function findSentImagesForPrompt(rawText: string | null | undefined): ComposerImageAttachment[] | undefined {
    if (!rawText) return undefined;
    const key = normalizePromptKey(rawText);
    if (key) {
      const exact = sentImagesByPrompt.get(key);
      if (exact && exact.length > 0) return exact;
    }
    const compact = normalizePromptCompactKey(rawText);
    if (!compact) return undefined;
    for (const [storedKey, imgs] of sentImagesByPrompt.entries()) {
      if (imgs.length > 0 && normalizePromptCompactKey(storedKey) === compact) {
        return imgs;
      }
    }
    return undefined;
  }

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
      `[data-image-id="${imageId}"]`,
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
    input.accept =
      'image/*,audio/*,video/*,.pdf,.doc,.docx,.xls,.xlsx,.ppt,.pptx,.rtf,.odt,.ods,.odp,.zip,.txt,.md,.json,.csv,.tsv,.xml,.yaml,.yml,.toml,.ts,.tsx,.js,.jsx,.rs,.py,.go,.java,.kt,.dart,.c,.cpp,.h,.cs,.rb,.php,.swift,.sql,.sh,.ps1,.html,.css,.vue,.svelte,.log';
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

  let cachedComposerEl: HTMLElement | null = null;
  let cachedImageStripEl: HTMLElement | null = null;
  let sentImagesVersion = 0;
  const checkedBubbleVersion = new WeakMap<HTMLElement, number>();

  function syncComposerDom(): void {
    const comp = root.querySelector<HTMLElement>('.wb-composer');
    const compLeft = comp?.querySelector<HTMLElement>('.wb-composer-left') ?? null;
    if (!comp || !compLeft) {
      cachedComposerEl = null;
      cachedImageStripEl = null;
      return;
    }
    // The attachment picker entry lives in the composer "+" menu (composer-capabilities-ui).
    cachedComposerEl = comp;

    // Ensure thumbnail strip matches current images state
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
      cachedImageStripEl = null;
      notifyImageCount();
      return;
    }

    if (existingStrip && existingStrip.dataset.gcbImgSig === sig) {
      cachedImageStripEl = existingStrip;
      notifyImageCount();
      return;
    }

    const strip = doc.createElement('div');
    strip.className = 'wb-composer-image-strip';
    strip.dataset.testid = 'wb-composer-image-strip';
    strip.dataset.gcbImgSig = sig;

    for (const img of images) {
      const kind = img.kind ?? classifyAttachmentKind(img.name, img.mimeType);
      const isImage = kind === 'image';
      const chip = doc.createElement('div');
      chip.className = isImage ? 'wb-composer-img-chip' : 'wb-composer-file-chip';
      chip.dataset.testid = isImage ? 'wb-composer-img-chip' : 'wb-composer-file-chip';
      chip.dataset.imageId = img.id;
      chip.dataset.attachmentKind = kind;
      chip.title = isImage ? `${img.name}（点击查看大图）` : `${img.name}`;

      if (isImage) {
        const thumb = doc.createElement('img');
        thumb.className = 'wb-composer-img-thumb';
        thumb.src = img.dataUrl;
        thumb.alt = img.name;
        thumb.addEventListener('click', () => openLightbox(img));
        chip.appendChild(thumb);
      } else {
        const badgeMeta = resolveFileBadgeMeta(img.name, kind);
        const badge = doc.createElement('span');
        badge.className = `wb-composer-file-badge ${badgeMeta.toneClass}`;
        badge.textContent = badgeMeta.label;
        const infoWrap = doc.createElement('div');
        infoWrap.className = 'wb-composer-file-chip-info';
        const nm = doc.createElement('span');
        nm.className = 'wb-composer-file-chip-name';
        nm.textContent = img.name;
        const sz = doc.createElement('span');
        sz.className = 'wb-composer-file-chip-size';
        const ext = img.name.includes('.')
          ? img.name.slice(img.name.lastIndexOf('.') + 1).toUpperCase()
          : 'FILE';
        const szLabel = formatAttachmentBytes(img.sizeBytes);
        sz.textContent = szLabel ? `${ext} · ${szLabel}` : ext;
        infoWrap.append(nm, sz);
        chip.append(badge, infoWrap);
      }

      const statusBadge = doc.createElement('span');
      statusBadge.className = 'wb-composer-img-status';
      statusBadge.dataset.testid = 'wb-composer-img-status';
      const statusEntry = prewarmStateById.get(img.id);
      applyStatusBadge(statusBadge, statusEntry?.state ?? 'idle', statusEntry?.detail);

      const removeBtn = doc.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'wb-composer-img-remove';
      removeBtn.dataset.testid = 'wb-composer-img-remove';
      removeBtn.setAttribute('aria-label', isImage ? `移除图片 ${img.name}` : `移除文件 ${img.name}`);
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

      chip.append(statusBadge, removeBtn);
      strip.appendChild(chip);
    }

    if (existingStrip) {
      existingStrip.replaceWith(strip);
    } else {
      comp.prepend(strip);
    }
    cachedImageStripEl = strip;
    notifyImageCount();
  }

  function syncSentBubbleThumbnails(candidateBubbles?: Iterable<HTMLElement>): void {
    if (sentImagesByPrompt.size === 0) return;
    const bubbles =
      candidateBubbles ??
      root.querySelectorAll<HTMLElement>('.wb-user-bubble:not([data-gcb-imgs-attached])');
    for (const bubble of bubbles) {
      if (bubble.hasAttribute('data-gcb-imgs-attached')) continue;
      if (checkedBubbleVersion.get(bubble) === sentImagesVersion) continue;
      checkedBubbleVersion.set(bubble, sentImagesVersion);

      const textEl = bubble.querySelector<HTMLElement>('.wb-user-bubble-content') ?? bubble;
      const rawCandidate =
        bubble.dataset.rawUserText ??
        bubble.closest<HTMLElement>('[data-raw-user-text]')?.dataset.rawUserText ??
        '';
      const matched =
        findSentImagesForPrompt(rawCandidate) ?? findSentImagesForPrompt(textEl.textContent ?? '');
      if (!matched || matched.length === 0) continue;

      bubble.setAttribute('data-gcb-imgs-attached', '1');
      const row = doc.createElement('div');
      row.className = 'wb-bubble-images';
      row.dataset.testid = 'wb-user-bubble-images';
      for (const img of matched) {
        const kind = img.kind ?? classifyAttachmentKind(img.name, img.mimeType);
        if (kind === 'image') {
          const thumb = doc.createElement('img');
          thumb.className = 'wb-bubble-img-thumb';
          thumb.src = img.dataUrl;
          thumb.alt = img.name;
          thumb.title = `${img.name}（点击查看大图）`;
          thumb.addEventListener('click', () => openLightbox(img));
          row.appendChild(thumb);
        } else {
          const badgeMeta = resolveFileBadgeMeta(img.name, kind);
          const chip = doc.createElement('span');
          chip.className = 'wb-bubble-file-chip';
          chip.dataset.testid = 'wb-user-bubble-file-chip';
          chip.title = img.name;
          const badge = doc.createElement('span');
          badge.className = `wb-composer-file-badge ${badgeMeta.toneClass}`;
          badge.textContent = badgeMeta.label;
          const nameEl = doc.createElement('span');
          nameEl.className = 'wb-bubble-file-chip-name';
          nameEl.textContent = img.name;
          chip.append(badge, nameEl);
          row.appendChild(chip);
        }
      }
      bubble.prepend(row);
    }
  }

  function makeUniqueImageName(rawName: string | undefined, fallbackSeq: number): string {
    const baseName = (rawName || `screenshot-${fallbackSeq}.png`).trim() || `screenshot-${fallbackSeq}.png`;
    const existingNames = new Set(images.map((item) => item.name.toLowerCase()));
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

  async function addFiles(fileList: FileList | File[]): Promise<number> {
    const candidates = Array.from(fileList).filter(isSupportedComposerFile);
    if (candidates.length === 0) return 0;

    const addedItems: ComposerImageAttachment[] = [];
    for (const file of candidates) {
      if (images.length >= maxImages) break;
      if (file.size > maxImageBytes) continue;
      try {
        const dataUrl = await readFileAsDataUrl(file);
        seq += 1;
        const uniqueName = makeUniqueImageName(file.name, seq);
        const kind = classifyAttachmentKind(uniqueName, file.type);
        const nextItem: ComposerImageAttachment = {
          id: `img-${Date.now()}-${seq}`,
          name: uniqueName,
          mimeType: file.type || (kind === 'image' ? 'image/png' : 'text/plain'),
          dataUrl,
          sizeBytes: file.size,
          kind,
        };
        nextItem.uploadFileName = resolveSafeUploadFileInfo(nextItem).uploadName;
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
    const hasAnyImage = images.some(
      (a) => (a.kind ?? classifyAttachmentKind(a.name, a.mimeType)) === 'image',
    );
    textarea.value = hasAnyImage ? IMAGE_ONLY_FALLBACK_PROMPT : FILE_ONLY_FALLBACK_PROMPT;
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
  }

  const onPaste = (e: ClipboardEvent) => {
    const activeComp = root.querySelector<HTMLElement>('.wb-composer');
    if (activeComp?.dataset.sendingLocked === '1') return;
    const target = e.target as HTMLElement | null;
    const inComposer = Boolean(target?.closest('.wb-composer'));
    if (!inComposer) {
      if (!root.querySelector('.wb-composer')) return;
      if (root.querySelector('.wb-inline-edit-box')) return;
      if (
        target?.closest(
          'input, textarea, select, [contenteditable="true"], .wb-modal, .wb-msg-edit-box, .wb-inline-edit-box, [data-testid="wb-img-lightbox"]',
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
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f && isSupportedComposerFile(f)) imageFiles.push(f);
        }
      }
    }
    if (imageFiles.length === 0 && cd.files) {
      for (const f of Array.from(cd.files)) {
        if (isSupportedComposerFile(f)) {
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
    void addFiles(imageFiles);
  };

  const onDragOver = (e: DragEvent) => {
    const target = e.target as HTMLElement | null;
    const comp = target?.closest<HTMLElement>('.wb-composer');
    if (!comp || comp.dataset.sendingLocked === '1') return;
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
    if (comp.dataset.sendingLocked === '1') return;
    const files = e.dataTransfer?.files;
    if (!files || files.length === 0) return;
    const hasImg = Array.from(files).some(isSupportedComposerFile);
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
      e.preventDefault();
      e.stopPropagation();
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

  const observer = new MutationObserver((records) => {
    const composerDetached =
      !cachedComposerEl || !cachedComposerEl.isConnected || !root.contains(cachedComposerEl);
    const stripDetached =
      images.length > 0 &&
      (!cachedImageStripEl || !cachedImageStripEl.isConnected || !root.contains(cachedImageStripEl));
    if (composerDetached || stripDetached) {
      syncComposerDom();
    }
    if (sentImagesByPrompt.size > 0) {
      let addedBubbles: HTMLElement[] | null = null;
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
          if (added.classList.contains('wb-user-bubble')) {
            if (!addedBubbles) addedBubbles = [];
            addedBubbles.push(added);
          } else if (added.childElementCount > 0) {
            const nested = added.querySelectorAll<HTMLElement>(
              '.wb-user-bubble:not([data-gcb-imgs-attached])',
            );
            if (nested.length > 0) {
              if (!addedBubbles) addedBubbles = [];
              for (let k = 0; k < nested.length; k += 1) addedBubbles.push(nested[k]!);
            }
          }
        }
      }
      if (addedBubbles && addedBubbles.length > 0) {
        syncSentBubbleThumbnails(addedBubbles);
      }
    }
  });
  observer.observe(root, { childList: true, subtree: true });

  doc.addEventListener('paste', onPaste);
  root.addEventListener('dragover', onDragOver);
  root.addEventListener('dragleave', onDragLeave);
  root.addEventListener('drop', onDrop);
  root.addEventListener('click', onCaptureClick, true);
  doc.addEventListener('keydown', onCaptureKeyDown, true);

  syncComposerDom();
  syncSentBubbleThumbnails();

  function refreshMatchingBubbles(promptTexts: readonly (string | undefined)[]): void {
    const keys = new Set<string>();
    const compactKeys = new Set<string>();
    for (const raw of promptTexts) {
      if (!raw) continue;
      const k = normalizePromptKey(raw);
      const ck = normalizePromptCompactKey(raw);
      if (k) keys.add(k);
      if (ck) compactKeys.add(ck);
    }
    if (keys.size === 0 && compactKeys.size === 0) return;

    const bubbles = Array.from(root.querySelectorAll<HTMLElement>('.wb-user-bubble'));
    const toResync: HTMLElement[] = [];
    for (const bubble of bubbles) {
      const textEl = bubble.querySelector<HTMLElement>('.wb-user-bubble-content') ?? bubble;
      const rawCandidate =
        bubble.dataset.rawUserText ??
        bubble.closest<HTMLElement>('[data-raw-user-text]')?.dataset.rawUserText ??
        textEl.textContent ??
        '';
      const k = normalizePromptKey(rawCandidate);
      const ck = normalizePromptCompactKey(rawCandidate);
      if ((k && keys.has(k)) || (ck && compactKeys.has(ck))) {
        const existingRow = bubble.querySelector('[data-testid="wb-user-bubble-images"]');
        if (existingRow) existingRow.remove();
        bubble.removeAttribute('data-gcb-imgs-attached');
        checkedBubbleVersion.delete(bubble);
        toResync.push(bubble);
      }
    }
    if (toResync.length > 0) {
      syncSentBubbleThumbnails(toResync);
    }
  }

  return {
    getImages() {
      return [...images];
    },
    getSentImagesForPrompt(promptText: string) {
      const found = findSentImagesForPrompt(promptText);
      return found ? found.map((img) => ({ ...img })) : [];
    },
    consumeImagesForSubmit(promptText?: string) {
      if (images.length === 0) return [];
      const taken = [...images];
      if (promptText) {
        const key = normalizePromptKey(promptText);
        if (key) {
          sentImagesByPrompt.set(key, taken);
          sentImagesVersion += 1;
          saveCachedSentImages(sentImagesByPrompt);
        }
      }
      images = [];
      syncComposerDom();
      syncSentBubbleThumbnails();
      queueMicrotask(() => syncSentBubbleThumbnails());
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
      const existing = findSentImagesForPrompt(oldPromptText);
      if (!existing || existing.length === 0) return;
      sentImagesByPrompt.set(newKey, existing);
      sentImagesVersion += 1;
      saveCachedSentImages(sentImagesByPrompt);
      syncSentBubbleThumbnails();
    },
    setSentImagesForPrompt(
      promptText: string,
      nextImages: ComposerImageAttachment[],
      oldPromptText?: string,
    ) {
      const nextKey = normalizePromptKey(promptText);
      const oldKey = oldPromptText ? normalizePromptKey(oldPromptText) : '';
      if (nextImages.length > 0 && nextKey) {
        sentImagesByPrompt.set(
          nextKey,
          nextImages.map((img) => ({ ...img })),
        );
      } else {
        if (nextKey) sentImagesByPrompt.delete(nextKey);
        if (oldKey && oldKey === nextKey) sentImagesByPrompt.delete(oldKey);
        const targetCompact = normalizePromptCompactKey(promptText);
        if (targetCompact) {
          for (const storedKey of Array.from(sentImagesByPrompt.keys())) {
            if (normalizePromptCompactKey(storedKey) === targetCompact) {
              sentImagesByPrompt.delete(storedKey);
            }
          }
        }
      }
      sentImagesVersion += 1;
      saveCachedSentImages(sentImagesByPrompt);
      refreshMatchingBubbles([promptText, oldPromptText]);
      syncSentBubbleThumbnails();
      queueMicrotask(() => {
        refreshMatchingBubbles([promptText, oldPromptText]);
        syncSentBubbleThumbnails();
      });
    },
    openLightbox(img: ComposerImageAttachment) {
      openLightbox(img);
    },
    isLightboxOpen() {
      return Boolean(lightboxEl && lightboxEl.isConnected);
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
    openFilePicker() {
      ensureHiddenFileInput().click();
    },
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
      doc.removeEventListener('paste', onPaste);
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
