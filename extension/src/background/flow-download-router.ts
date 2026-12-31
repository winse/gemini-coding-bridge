import { FlowExtensionEvent, FlowStage } from '../adapter/flow/types';

export const FLOW_STUDIO_ROOT_DIR = 'FlowStudio';
const DEFAULT_SLOT_TTL_MS = 6 * 60 * 1000;

export interface FlowDownloadExpectationSlot {
  requestId: string;
  projectId: string;
  shotId: string;
  stage: FlowStage;
  managedFlowTabId: number;
  /** Sanitized paths relative to `Downloads/FlowStudio/` (e.g. `01_清平乐_村居/01_candidates/01_v1.png`). */
  targetRelPaths: string[];
  inProjectAssetIds?: string[];
  expiresAtMs?: number;
}

interface ActiveSlotState {
  requestId: string;
  projectId: string;
  shotId: string;
  stage: FlowStage;
  managedFlowTabId: number;
  targetRelPaths: string[];
  inProjectAssetIds: string[];
  nextVariantIndex: number;
  registeredAtMs: number;
  expiresAtMs: number;
}

interface ClaimedDownloadRecord {
  requestId: string;
  shotId: string;
  variantIndex: number;
  savedRelPath: string;
  inProjectAssetId?: string;
}

export interface BrowserDownloadItemLike {
  id: number;
  tabId?: number;
  url: string;
  finalUrl?: string;
  referrer?: string;
  mime?: string;
  filename?: string;
}

export interface BrowserDownloadDeltaLike {
  id: number;
  state?: { current?: string; previous?: string };
  error?: { current?: string };
}

export type FilenameSuggestFn = (suggestion?: {
  filename: string;
  conflictAction?: 'uniquify' | 'overwrite' | 'prompt';
}) => void;

const TRUSTED_FLOW_MEDIA_HOST_PATTERNS: readonly RegExp[] = [
  /^flow\.google\.com$/i,
  /^(?:[a-z0-9-]+\.)?flow-content\.google$/i,
  /^labs\.google$/i,
  /(?:^|\.)googleapis\.com$/i,
  /(?:^|\.)googleusercontent\.com$/i,
  /(?:^|\.)googlevideo\.com$/i,
  /(?:^|\.)gstatic\.com$/i,
];

const IMAGE_MIMES = new Set(['image/png', 'image/webp', 'image/jpeg']);
const VIDEO_MIMES = new Set(['video/mp4', 'video/webm']);
const IMAGE_EXT_RE = /\.(?:png|webp|jpe?g)(?:$|[?#])/i;
const VIDEO_EXT_RE = /\.(?:mp4|webm)(?:$|[?#])/i;
const FLOW_CONTENT_VIDEO_PATH_RE = /https:\/\/(?:[a-z0-9-]+\.)?flow-content\.google\/video\//i;

/**
 * Sanitizes a relative target path inside `Downloads/FlowStudio/`, rejecting any path traversal
 * (`..`), leading slashes, Windows drive prefixes, or null/control characters.
 */
export function sanitizeFlowStudioRelativePath(rawRelPath: string): string {
  const normalized = rawRelPath.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) {
    throw new Error('Empty FlowStudio target relative path');
  }
  if (/^[A-Za-z]:/.test(normalized) || normalized.includes('\0')) {
    throw new Error(`Unsafe FlowStudio target path: ${rawRelPath}`);
  }
  // Strip optional redundant leading `FlowStudio/` prefix if caller already included it
  const stripped = normalized.startsWith(`${FLOW_STUDIO_ROOT_DIR}/`)
    ? normalized.slice(FLOW_STUDIO_ROOT_DIR.length + 1)
    : normalized;
  const segments = stripped.split('/').filter((s) => s.length > 0);
  if (segments.length === 0 || segments.some((seg) => seg === '.' || seg === '..')) {
    throw new Error(`Path traversal rejected in FlowStudio target path: ${rawRelPath}`);
  }
  for (const seg of segments) {
    if (/[<>:"|?*\x00-\x1f]/.test(seg)) {
      throw new Error(`Illegal filename character in FlowStudio target segment "${seg}"`);
    }
  }
  return segments.join('/');
}

export function isTrustedFlowMediaUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  const trimmed = rawUrl.trim();
  if (
    trimmed.startsWith('blob:https://flow.google.com/') ||
    trimmed.startsWith('blob:https://labs.google/')
  ) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    return TRUSTED_FLOW_MEDIA_HOST_PATTERNS.some((re) => re.test(parsed.hostname));
  } catch {
    return false;
  }
}

export function matchesExpectedStageMediaType(
  stage: FlowStage,
  item: Pick<BrowserDownloadItemLike, 'mime' | 'filename' | 'url' | 'finalUrl'>,
): boolean {
  const mime = (item.mime ?? '').split(';', 1)[0]!.trim().toLowerCase();
  const nameOrUrl = `${item.filename ?? ''} ${item.finalUrl ?? ''} ${item.url ?? ''}`;

  if (stage === 'image') {
    if (VIDEO_MIMES.has(mime) || mime.startsWith('video/')) return false;
    if (IMAGE_MIMES.has(mime)) return true;
    if ((!mime || mime === 'application/octet-stream') && IMAGE_EXT_RE.test(nameOrUrl)) {
      return true;
    }
    return false;
  }

  if (IMAGE_MIMES.has(mime) || mime.startsWith('image/')) return false;
  if (VIDEO_MIMES.has(mime) || mime.startsWith('video/')) return true;
  if (
    (!mime || mime === 'application/octet-stream') &&
    (VIDEO_EXT_RE.test(nameOrUrl) || FLOW_CONTENT_VIDEO_PATH_RE.test(nameOrUrl))
  ) {
    return true;
  }
  return false;
}

export interface FlowDownloadRouterOptions {
  now?: () => number;
  onAssetSaved?: (event: Extract<FlowExtensionEvent, { type: 'flow.asset_saved' }>) => void;
  onDownloadFailed?: (info: {
    requestId: string;
    shotId: string;
    variantIndex: number;
    error: string;
  }) => void;
}

/**
 * Triple-factor controlled download whitelist router (`flow-download-router.ts`, Section 4.3).
 * Intercepts a download ONLY when ALL 3 conditions hold simultaneously:
 *   1. An unexpired `flow.exec_shot` download expectation slot has remaining unclaimed variants;
 *   2. `downloadItem.tabId === slot.managedFlowTabId` (or `tabId` is absent/`-1` on a blob/GCS redirect
 *      whose origin/referrer is a trusted Google Flow media domain within the active slot window);
 *   3. File MIME type or extension matches the slot's active stage (`image` vs `video`).
 * All unrelated user downloads pass through with 100% zero interference.
 */
export class FlowDownloadRouter {
  private readonly nowFn: () => number;
  private activeSlot: ActiveSlotState | null = null;
  private readonly claimedByDownloadId = new Map<number, ClaimedDownloadRecord>();

  constructor(private readonly opts: FlowDownloadRouterOptions = {}) {
    this.nowFn = opts.now ?? (() => Date.now());
  }

  registerExpectationSlot(input: FlowDownloadExpectationSlot): void {
    if (!Number.isInteger(input.managedFlowTabId) || input.managedFlowTabId < 0) {
      throw new Error(`Invalid managedFlowTabId: ${input.managedFlowTabId}`);
    }
    if (!input.targetRelPaths || input.targetRelPaths.length === 0) {
      throw new Error('targetRelPaths must contain at least one relative destination path');
    }
    const cleanPaths = input.targetRelPaths.map(sanitizeFlowStudioRelativePath);
    const now = this.nowFn();
    this.activeSlot = {
      requestId: input.requestId,
      projectId: input.projectId,
      shotId: input.shotId,
      stage: input.stage,
      managedFlowTabId: input.managedFlowTabId,
      targetRelPaths: cleanPaths,
      inProjectAssetIds: [...(input.inProjectAssetIds ?? [])],
      nextVariantIndex: 0,
      registeredAtMs: now,
      expiresAtMs: input.expiresAtMs ?? now + DEFAULT_SLOT_TTL_MS,
    };
  }

  updateSlotDiscoveredAssetIds(requestId: string, assetIds: readonly string[]): void {
    if (this.activeSlot && this.activeSlot.requestId === requestId) {
      this.activeSlot.inProjectAssetIds = [...assetIds];
    }
    // Belt-and-suspenders: also backfill any already-claimed (in-progress) downloads for this requestId
    for (const record of this.claimedByDownloadId.values()) {
      if (record.requestId === requestId && !record.inProjectAssetId) {
        const candidateId = assetIds[record.variantIndex - 1];
        if (candidateId) {
          record.inProjectAssetId = candidateId;
        }
      }
    }
  }

  clearSlot(requestId?: string): void {
    if (!requestId || this.activeSlot?.requestId === requestId) {
      this.activeSlot = null;
    }
  }

  getActiveSlotSnapshot(): {
    requestId: string;
    shotId: string;
    stage: FlowStage;
    managedFlowTabId: number;
    remainingVariants: number;
  } | null {
    const slot = this.getValidActiveSlot();
    if (!slot) return null;
    return {
      requestId: slot.requestId,
      shotId: slot.shotId,
      stage: slot.stage,
      managedFlowTabId: slot.managedFlowTabId,
      remainingVariants: Math.max(0, slot.targetRelPaths.length - slot.nextVariantIndex),
    };
  }

  private getValidActiveSlot(): ActiveSlotState | null {
    if (!this.activeSlot) return null;
    const now = this.nowFn();
    if (
      now > this.activeSlot.expiresAtMs ||
      this.activeSlot.nextVariantIndex >= this.activeSlot.targetRelPaths.length
    ) {
      this.activeSlot = null;
      return null;
    }
    return this.activeSlot;
  }

  /**
   * Handler for `chrome.downloads.onDeterminingFilename`.
   * Returns `true` when intercepted and renamed into `FlowStudio/<relPath>`, or `false` when untouched.
   */
  handleDeterminingFilename(item: BrowserDownloadItemLike, suggest: FilenameSuggestFn): boolean {
    // Condition 1: Unexpired active `flow.exec_shot` slot with remaining expected variants
    const slot = this.getValidActiveSlot();
    if (!slot) {
      return false;
    }

    // Condition 2: Exact `managedFlowTabId` match, or tabless blob/GCS redirect from trusted Flow media origin
    const hasExplicitTab = typeof item.tabId === 'number' && item.tabId >= 0;
    if (hasExplicitTab) {
      if (item.tabId !== slot.managedFlowTabId) {
        return false;
      }
    } else {
      const trustedOrigin =
        isTrustedFlowMediaUrl(item.finalUrl) ||
        isTrustedFlowMediaUrl(item.url) ||
        isTrustedFlowMediaUrl(item.referrer);
      if (!trustedOrigin) {
        return false;
      }
    }

    // Condition 3: MIME type or filename extension matches active stage (`image` vs `video`)
    if (!matchesExpectedStageMediaType(slot.stage, item)) {
      return false;
    }

    const variantIndex = slot.nextVariantIndex;
    const savedRelPath = slot.targetRelPaths[variantIndex]!;
    const inProjectAssetId = slot.inProjectAssetIds[variantIndex];
    slot.nextVariantIndex += 1;

    this.claimedByDownloadId.set(item.id, {
      requestId: slot.requestId,
      shotId: slot.shotId,
      variantIndex: variantIndex + 1,
      savedRelPath,
      ...(inProjectAssetId ? { inProjectAssetId } : {}),
    });

    suggest({
      filename: `${FLOW_STUDIO_ROOT_DIR}/${savedRelPath}`,
      conflictAction: 'overwrite',
    });
    return true;
  }

  /**
   * Handler for `chrome.downloads.onChanged`.
   * Emits `flow.asset_saved` once Chrome finishes writing the file to disk.
   */
  handleDownloadChanged(delta: BrowserDownloadDeltaLike): void {
    const claimed = this.claimedByDownloadId.get(delta.id);
    if (!claimed) return;

    const currentState = delta.state?.current;
    if (currentState === 'complete') {
      this.claimedByDownloadId.delete(delta.id);
      this.opts.onAssetSaved?.({
        type: 'flow.asset_saved',
        requestId: claimed.requestId,
        shotId: claimed.shotId,
        variantIndex: claimed.variantIndex,
        savedRelPath: claimed.savedRelPath,
        ...(claimed.inProjectAssetId ? { inProjectAssetId: claimed.inProjectAssetId } : {}),
      });
      return;
    }

    if (currentState === 'interrupted') {
      this.claimedByDownloadId.delete(delta.id);
      this.opts.onDownloadFailed?.({
        requestId: claimed.requestId,
        shotId: claimed.shotId,
        variantIndex: claimed.variantIndex,
        error: delta.error?.current || 'DOWNLOAD_INTERRUPTED',
      });
    }
  }

  attachToChromeDownloads(): () => void {
    return FlowDownloadRouter.listenForDownloads(() => this);
  }

  static listenForDownloads(current: () => FlowDownloadRouter | undefined): () => void {
    if (typeof chrome === 'undefined' || !chrome.downloads) {
      return () => undefined;
    }
    const onDet = (
      item: chrome.downloads.DownloadItem,
      suggest: (suggestion?: chrome.downloads.DownloadFilenameSuggestion) => void,
    ): void => {
      current()?.handleDeterminingFilename(item, suggest);
    };
    const onChg = (delta: chrome.downloads.DownloadDelta): void => {
      current()?.handleDownloadChanged(delta);
    };
    chrome.downloads.onDeterminingFilename.addListener(onDet);
    chrome.downloads.onChanged.addListener(onChg);
    return () => {
      chrome.downloads.onDeterminingFilename.removeListener(onDet);
      chrome.downloads.onChanged.removeListener(onChg);
    };
  }
}
