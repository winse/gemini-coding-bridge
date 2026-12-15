import { getHostFocusGuard, runWithTemporaryHostFocus } from '../../inpage/focus-guard';
import { ComposerImageAttachment } from '../../runtime-messages';
import { WebModelPlatform } from '../../storage/preferences';
import {
  collectAttachmentPreviewChips,
  isAttachmentUploadBusy,
} from './attachment-sender';
import { isInsideGcbUi } from './dom';
import {
  attachImagesToPageComposer,
  findPageComposerInput,
  removeImagesFromPageComposer,
} from './image-uploader';

export type ComposerAttachmentKind = 'image' | 'document' | 'code' | 'audio' | 'video' | 'archive';

export interface ComposerAttachment extends ComposerImageAttachment {
  kind?: ComposerAttachmentKind;
  uploadFileName?: string;
  sourcePath?: string;
}

const DIRECTLY_SUPPORTED_DOC_EXTS = new Set([
  'pdf',
  'txt',
  'md',
  'csv',
  'tsv',
  'json',
  'xml',
  'html',
  'htm',
  'css',
  'js',
  'py',
]);

const CODE_FILE_EXTS = new Set([
  'ts',
  'tsx',
  'jsx',
  'mjs',
  'cjs',
  'rs',
  'toml',
  'yaml',
  'yml',
  'go',
  'java',
  'kt',
  'kts',
  'gradle',
  'dart',
  'c',
  'cc',
  'cpp',
  'h',
  'hpp',
  'cs',
  'rb',
  'php',
  'swift',
  'scala',
  'sql',
  'sh',
  'bash',
  'zsh',
  'ps1',
  'cmd',
  'bat',
  'vue',
  'svelte',
  'astro',
  'proto',
  'graphql',
  'lock',
  'ini',
  'cfg',
  'conf',
]);

const REMOVE_BTN_SELECTORS = [
  'button[aria-label*="remove" i]',
  'button[aria-label*="delete" i]',
  'button[aria-label*="cancel" i]',
  'button[aria-label*="close" i]',
  'button[aria-label*="移除"]',
  'button[aria-label*="删除"]',
  'button[aria-label*="刪除"]',
  'button[aria-label*="取消"]',
  'button[aria-label*="关闭"]',
  'button[data-test-id*="remove" i]',
  'button[data-test-id*="delete" i]',
  'button[data-test-id*="cancel" i]',
  'button[data-test-id*="close" i]',
  'button.cancel-button',
  'button.remove-button',
].join(', ');

const NATIVE_BINARY_MIME_BY_EXT: Record<string, string> = {
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  rtf: 'application/rtf',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  aac: 'audio/aac',
  opus: 'audio/opus',
  weba: 'audio/webm',
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  mpeg: 'video/mpeg',
  mpg: 'video/mpeg',
  avi: 'video/x-msvideo',
  zip: 'application/zip',
};

const AUDIO_EXTS = new Set(['mp3', 'wav', 'm4a', 'ogg', 'flac', 'aac', 'opus', 'weba']);
const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'mkv', 'mpeg', 'mpg', 'avi']);
const ARCHIVE_EXTS = new Set(['zip']);

export function classifyAttachmentKind(
  fileName: string,
  mimeType?: string,
): ComposerAttachmentKind {
  const mime = (mimeType ?? '').toLowerCase();
  if (mime.startsWith('image/')) {
    return 'image';
  }
  if (mime.startsWith('audio/')) {
    return 'audio';
  }
  if (mime.startsWith('video/')) {
    return 'video';
  }
  const ext = fileName.includes('.')
    ? fileName.slice(fileName.lastIndexOf('.') + 1).toLowerCase()
    : '';
  if (['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'ico', 'avif'].includes(ext)) {
    return 'image';
  }
  if (AUDIO_EXTS.has(ext)) {
    return 'audio';
  }
  if (VIDEO_EXTS.has(ext)) {
    return 'video';
  }
  if (ARCHIVE_EXTS.has(ext) || mime === 'application/zip' || mime === 'application/x-zip-compressed') {
    return 'archive';
  }
  if (CODE_FILE_EXTS.has(ext)) {
    return 'code';
  }
  return 'document';
}

export function resolveSafeUploadFileInfo(attachment: ComposerAttachment): {
  uploadName: string;
  uploadMimeType: string;
} {
  const kind = attachment.kind ?? classifyAttachmentKind(attachment.name, attachment.mimeType);
  if (kind === 'image') {
    return {
      uploadName: attachment.uploadFileName || attachment.name || 'image.png',
      uploadMimeType: attachment.mimeType || 'image/png',
    };
  }
  const rawName = (attachment.uploadFileName || attachment.name || 'attachment.txt').trim();
  const dotIdx = rawName.lastIndexOf('.');
  const ext = dotIdx > 0 ? rawName.slice(dotIdx + 1).toLowerCase() : '';

  const nativeBinaryMime = NATIVE_BINARY_MIME_BY_EXT[ext];
  if (nativeBinaryMime) {
    return {
      uploadName: rawName,
      uploadMimeType: attachment.mimeType || nativeBinaryMime,
    };
  }
  if (
    attachment.mimeType === 'application/pdf' ||
    attachment.mimeType?.startsWith('audio/') ||
    attachment.mimeType?.startsWith('video/')
  ) {
    return { uploadName: rawName, uploadMimeType: attachment.mimeType };
  }
  if (DIRECTLY_SUPPORTED_DOC_EXTS.has(ext)) {
    return {
      uploadName: rawName,
      uploadMimeType:
        ext === 'csv'
          ? 'text/csv'
          : ext === 'html' || ext === 'htm'
            ? 'text/html'
            : 'text/plain',
    };
  }
  // Wrap code / specialized text extensions (`.rs`, `.toml`, `.tsx`, etc.) as `<name>.txt`
  // so Gemini Web & AI Studio file uploaders accept them 100% reliably without unsupported-type banners.
  const safeTxtName = rawName.toLowerCase().endsWith('.txt') ? rawName : `${rawName}.txt`;
  return {
    uploadName: safeTxtName,
    uploadMimeType: 'text/plain',
  };
}

export function attachmentDataUrlToFile(
  attachment: ComposerAttachment,
  win?: Window | null,
): File {
  const { uploadName, uploadMimeType } = resolveSafeUploadFileInfo(attachment);
  const commaIdx = attachment.dataUrl.indexOf(',');
  const body = commaIdx >= 0 ? attachment.dataUrl.slice(commaIdx + 1) : attachment.dataUrl;
  const header = commaIdx >= 0 ? attachment.dataUrl.slice(0, commaIdx) : '';
  const isBase64 = /;base64/i.test(header) || commaIdx < 0;

  let bytes: Uint8Array;
  if (isBase64) {
    const bin = atob(body);
    bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
  } else {
    bytes = new TextEncoder().encode(decodeURIComponent(body));
  }

  const FileCtor = (win as (Window & { File?: typeof File }) | null)?.File ?? File;
  return new FileCtor([bytes as unknown as BlobPart], uploadName, { type: uploadMimeType });
}

function buildDataTransfer(
  files: File[],
  win?: Window | null,
): DataTransfer | { files: File[]; items: Array<{ kind: string; type: string; getAsFile: () => File }> } {
  const DTCtor =
    (win as (Window & { DataTransfer?: typeof DataTransfer }) | null)?.DataTransfer ??
    (typeof DataTransfer === 'function' ? DataTransfer : undefined);
  if (typeof DTCtor === 'function') {
    const dt = new DTCtor();
    for (const f of files) {
      dt.items.add(f);
    }
    return dt;
  }
  return {
    files,
    items: files.map((f) => ({
      kind: 'file',
      type: f.type,
      getAsFile: () => f,
    })),
  };
}

function findGeneralFileInput(doc: Document, composerEl: HTMLElement | null): HTMLInputElement | null {
  const scope =
    composerEl?.closest('input-area-v2, .input-area-container, ms-prompt-box, form, footer') ?? doc;
  const inputs = Array.from(scope.querySelectorAll<HTMLInputElement>('input[type="file"]')).filter(
    (el) => !isInsideGcbUi(el) && !el.disabled,
  );
  const all =
    inputs.length > 0
      ? inputs
      : Array.from(doc.querySelectorAll<HTMLInputElement>('input[type="file"]')).filter(
          (el) => !isInsideGcbUi(el) && !el.disabled,
        );
  if (all.length === 0) return null;
  // Prefer unrestricted file input (`!accept` or `*/*` or `.pdf`/`.txt`) over image-only input
  return (
    all.find((inp) => {
      const acc = (inp.getAttribute('accept') ?? '').toLowerCase().trim();
      if (!acc || acc.includes('*/*')) return true;
      return acc.includes('.txt') || acc.includes('pdf') || acc.includes('text/');
    }) ?? all[0]!
  );
}

export function extractPreviewChipLabel(chip: HTMLElement): string {
  const candidates = [
    chip.getAttribute('aria-label') ?? '',
    chip.getAttribute('title') ?? '',
    chip.getAttribute('data-file-name') ?? '',
    chip.querySelector('img')?.getAttribute('alt') ?? '',
    chip.textContent ?? '',
  ];
  return candidates.join(' ').replace(/\s+/g, ' ').trim();
}

export function inspectComposerAttachmentChips(doc: Document): {
  previewCount: number;
  chipLabels: string[];
  busy: boolean;
} {
  const chips = collectAttachmentPreviewChips(doc);
  return {
    previewCount: chips.length,
    chipLabels: chips.map(extractPreviewChipLabel).filter(Boolean),
    busy: isAttachmentUploadBusy(doc),
  };
}

async function waitForChipDeltaAndSettle(
  doc: Document,
  baselineCount: number,
  expectedAdded: number,
  timeoutMs: number,
): Promise<{ previewCount: number; settled: boolean }> {
  const appearDeadline = Date.now() + Math.min(1200, Math.max(250, timeoutMs));
  let sawIncrease = false;
  while (Date.now() < appearDeadline) {
    const count = collectAttachmentPreviewChips(doc).length;
    if (count >= baselineCount + expectedAdded || (count > baselineCount && !isAttachmentUploadBusy(doc))) {
      sawIncrease = true;
      break;
    }
    if (isAttachmentUploadBusy(doc)) {
      sawIncrease = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 45));
  }

  if (!sawIncrease) {
    return { previewCount: collectAttachmentPreviewChips(doc).length, settled: false };
  }

  const settleDeadline = Date.now() + timeoutMs;
  while (Date.now() < settleDeadline) {
    const count = collectAttachmentPreviewChips(doc).length;
    if (!isAttachmentUploadBusy(doc) && count > baselineCount) {
      return { previewCount: count, settled: true };
    }
    await new Promise((r) => setTimeout(r, 55));
  }
  return {
    previewCount: collectAttachmentPreviewChips(doc).length,
    settled: !isAttachmentUploadBusy(doc),
  };
}

/**
 * Attaches mixed image, PDF, document, and code `ComposerAttachment` items into Gemini Web
 * or AI Studio's native composer while protecting Workbench focus via `HostFocusGuard`.
 */
export async function attachMixedFilesToPageComposer(
  doc: Document,
  platform: WebModelPlatform,
  attachments: ComposerAttachment[],
  options?: { preserveFocus?: boolean; uploadSettleTimeoutMs?: number },
): Promise<{
  attachedCount: number;
  method: 'paste' | 'file-input' | 'drop';
  previewCount: number;
  previewDelta: number;
}> {
  if (attachments.length === 0) {
    const snap = inspectComposerAttachmentChips(doc);
    return { attachedCount: 0, method: 'paste', previewCount: snap.previewCount, previewDelta: 0 };
  }

  const runCore = async () => {
    const imageOnly = attachments.every(
      (a) => (a.kind ?? classifyAttachmentKind(a.name, a.mimeType)) === 'image',
    );
    if (imageOnly) {
      const res = await attachImagesToPageComposer(doc, platform, attachments, options);
      const nowCount = res.previewCount ?? collectAttachmentPreviewChips(doc).length;
      return {
        attachedCount: res.attachedCount,
        method: res.method,
        previewCount: nowCount,
        previewDelta: res.previewDelta ?? res.attachedCount,
      };
    }

    const composerEl = findPageComposerInput(doc, platform);
    const baseline = collectAttachmentPreviewChips(doc).length;
    const settleTimeoutMs = options?.uploadSettleTimeoutMs ?? 8_000;
    const files = attachments.map((att) => attachmentDataUrlToFile(att, doc.defaultView));

    // 1. Prefer unrestricted `<input type="file">` first for mixed PDF/code/doc attachments
    const fileInput = findGeneralFileInput(doc, composerEl);
    if (fileInput) {
      const dt = buildDataTransfer(files, doc.defaultView);
      let assigned = false;
      if ('files' in dt && dt.files) {
        try {
          fileInput.files = dt.files as FileList;
          assigned = fileInput.files?.length === files.length;
        } catch {
          assigned = false;
        }
      }
      if (!assigned) {
        try {
          Object.defineProperty(fileInput, 'files', { value: dt.files, configurable: true });
        } catch {
          // ignore
        }
      }
      fileInput.dispatchEvent(new Event('input', { bubbles: true }));
      fileInput.dispatchEvent(new Event('change', { bubbles: true }));
      const settled = await waitForChipDeltaAndSettle(doc, baseline, files.length, settleTimeoutMs);
      if (settled.previewCount > baseline) {
        return {
          attachedCount: files.length,
          method: 'file-input' as const,
          previewCount: settled.previewCount,
          previewDelta: Math.max(0, settled.previewCount - baseline),
        };
      }
    }

    // 2. Paste event on composer
    if (composerEl) {
      const dt = buildDataTransfer(files, doc.defaultView);
      const EventCtor =
        (doc.defaultView as (Window & { ClipboardEvent?: typeof ClipboardEvent }) | null)
          ?.ClipboardEvent ?? (typeof ClipboardEvent === 'function' ? ClipboardEvent : Event);
      const evt = new EventCtor('paste', { bubbles: true, cancelable: true });
      try {
        Object.defineProperty(evt, 'clipboardData', { value: dt, configurable: true });
      } catch {
        // ignore
      }
      runWithTemporaryHostFocus(doc, () => {
        if (!options?.preserveFocus) {
          composerEl.focus();
        }
        composerEl.dispatchEvent(evt);
      });
      const settled = await waitForChipDeltaAndSettle(doc, baseline, files.length, settleTimeoutMs);
      if (settled.previewCount > baseline) {
        return {
          attachedCount: files.length,
          method: 'paste' as const,
          previewCount: settled.previewCount,
          previewDelta: Math.max(0, settled.previewCount - baseline),
        };
      }

      // 3. Drop event fallback on composer container
      const dropZone =
        composerEl.closest<HTMLElement>(
          'input-area-v2, .input-area-container, ms-prompt-box, form',
        ) ?? composerEl;
      const DragCtor =
        (doc.defaultView as (Window & { DragEvent?: typeof DragEvent }) | null)?.DragEvent ??
        (typeof DragEvent === 'function' ? DragEvent : Event);
      const dropEvt = new DragCtor('drop', { bubbles: true, cancelable: true });
      try {
        Object.defineProperty(dropEvt, 'dataTransfer', { value: dt, configurable: true });
      } catch {
        // ignore
      }
      dropZone.dispatchEvent(dropEvt);
      const dropSettled = await waitForChipDeltaAndSettle(
        doc,
        baseline,
        files.length,
        settleTimeoutMs,
      );
      return {
        attachedCount: files.length,
        method: 'drop' as const,
        previewCount: dropSettled.previewCount,
        previewDelta: Math.max(0, dropSettled.previewCount - baseline),
      };
    }

    return {
      attachedCount: 0,
      method: 'file-input' as const,
      previewCount: baseline,
      previewDelta: 0,
    };
  };

  const guard = options?.preserveFocus ? getHostFocusGuard(doc) : null;
  if (guard) {
    return guard.run('attach-mixed-files', runCore);
  }
  return runCore();
}

/**
 * Removes specific attachment chips by matching either original `name` or wrapped `uploadFileName`
 * (`rpc.rs` or `rpc.rs.txt`), falling back to `removeImagesFromPageComposer` when `removeAll` is set.
 */
export async function removeMixedFilesFromPageComposer(
  doc: Document,
  platform: WebModelPlatform,
  options: {
    removeAll?: boolean;
    names?: string[];
    indices?: number[];
    count?: number;
    preserveFocus?: boolean;
  },
): Promise<{ removedCount: number; remainingCount: number }> {
  if (options.removeAll || (!options.names?.length && (options.indices?.length || options.count))) {
    return removeImagesFromPageComposer(doc, platform, options);
  }

  const targetNamesLower = (options.names ?? [])
    .flatMap((n) => {
      const clean = n.trim().toLowerCase();
      if (!clean) return [];
      return clean.endsWith('.txt') ? [clean, clean.slice(0, -4)] : [clean, `${clean}.txt`];
    })
    .filter(Boolean);

  if (targetNamesLower.length === 0) {
    return { removedCount: 0, remainingCount: collectAttachmentPreviewChips(doc).length };
  }

  const chips = collectAttachmentPreviewChips(doc);
  let removed = 0;
  for (const chip of chips) {
    const label = extractPreviewChipLabel(chip).toLowerCase();
    if (!label) continue;
    const matched = targetNamesLower.some((tn) => label.includes(tn));
    if (!matched) continue;
    const btn = chip.querySelector<HTMLButtonElement>(REMOVE_BTN_SELECTORS);
    if (btn) {
      runWithTemporaryHostFocus(doc, () => {
        btn.click();
      });
      removed += 1;
    }
  }
  if (removed > 0) {
    await new Promise((r) => setTimeout(r, 60));
  }
  if (removed === 0) {
    return removeImagesFromPageComposer(doc, platform, options);
  }
  return {
    removedCount: removed,
    remainingCount: collectAttachmentPreviewChips(doc).length,
  };
}
