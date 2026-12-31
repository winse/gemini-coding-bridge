import { isButtonInteractable, isElementVisible, isInsideGcbUi } from '../common/dom';
import { isImageUploadBusy } from '../common/image-uploader';
import {
  isSamePayloadText,
  normalizeComparablePayload,
  populateComposer,
  readComposerInputText,
} from '../common/payload';
import { querySelectorAllDeep, resolveEffectiveSelectorChain } from '../common/selector-health';
import {
  acquireHostComposerSendLock,
  runAllowingProgrammaticComposerWrite,
} from '../../inpage/composer-send-lock';
import { runWithTemporaryHostFocus } from '../../inpage/focus-guard';
import { inspectFlowCaptcha, waitForFlowPageReady } from './inspector';
import {
  FLOW_PLATFORM_ID,
  FLOW_TIERED_SELECTORS,
  queryAllFlowAnchors,
  queryFlowAnchor,
} from './selectors';
import {
  FlowAspectRatio,
  FlowExtensionEvent,
  FlowGenerationMode,
  FlowHostCommand,
  FlowLoopbackAssetTicket,
  FlowLoopbackUploadTicket,
  FlowNetHookEvent,
  FlowTrustedInputAction,
  FlowTrustedInputResponseMessage,
} from './types';

export type ExecShotCommand = Extract<FlowHostCommand, { type: 'flow.exec_shot' }>;

export interface FlowLoopbackSaveParams {
  ticket: FlowLoopbackUploadTicket;
  mediaUrl?: string;
  base64Data?: string;
  mimeType?: string;
  inProjectAssetId?: string;
}

export interface FlowControllerDeps {
  /** Fetches a one-time loopback asset (`http://127.0.0.1:<port>/flow-asset/<token>/<file>`) as a `File`. */
  fetchLoopbackAsset?: (ticket: FlowLoopbackAssetTicket) => Promise<File>;
  /** Saves generated Flow media directly to `gcb-host` via single-use loopback PUT (zero "Save As" dialog). */
  saveMediaToLoopback?: (
    params: FlowLoopbackSaveParams,
  ) => Promise<{
    ok: boolean;
    savedRelPath?: string;
    bytes?: number;
    error?: string;
    wrongMediaType?: boolean;
  }>;
  /** Reads buffered MAIN-world read-only RPC events observed since `sinceMs`. */
  drainNetEventsSince?: (sinceMs: number) => FlowNetHookEvent[];
  /** Emits intermediate `FlowExtensionEvent` frames (`flow.shot_submitted`, `flow.paused_needs_human`). */
  onEvent?: (ev: FlowExtensionEvent) => void;
  /** Synchronizes discovered in-project asset IDs to background `FlowDownloadRouter` BEFORE triggering downloads. */
  onDiscoveredAssetIds?: (assetIds: string[]) => Promise<void> | void;
  /** Optional fallback download trigger via background `chrome.downloads.download` if loopback save is unavailable. */
  triggerDirectUrlDownload?: (url: string) => Promise<void>;
  /** Optional cooperative abort hook invoked when `flow.pause_queue` arrives while a shot is active. */
  shouldAbort?: () => boolean;
  /** Dispatches genuine browser-level `isTrusted: true` CDP mouse/keyboard events via background `chrome.debugger`. */
  dispatchTrustedInput?: (req: {
    action: FlowTrustedInputAction;
    promptX?: number;
    promptY?: number;
    promptMarker?: string;
    promptText?: string;
    buttonX?: number;
    buttonY?: number;
    buttonMarker?: string;
  }) => Promise<FlowTrustedInputResponseMessage>;
  /** Called when Flow enforces `event.isTrusted` (0-credit action) and controller waits for a genuine physical click. */
  onAwaitingHumanClick?: (info: {
    shotId: string;
    route: string;
    creditCostZero: boolean;
    button?: HTMLButtonElement | null;
  }) => void;
  /** Called immediately once the user's genuine physical click is captured during human-click handoff. */
  onHumanClickCaptured?: (signal: string) => void;
  /** Polling interval override for unit tests (default `250` ms). */
  pollIntervalMs?: number;
  /** Max wait for Flow's Generate button to become enabled after prompt entry (default `2000` ms). */
  generateReadyTimeoutMs?: number;
  /** Max wait for Flow SPA hydration before failing pre-flight selector gate (default `6000` ms). */
  hydrationTimeoutMs?: number;
  /** Per-attempt wait for Flow to confirm a submission click/Enter before escalating fallback (default `1500` ms). */
  submitConfirmTimeoutMs?: number;
  /** Max wait for user's physical click when Flow enforces `event.isTrusted` on 0-credit shots (default `0` in tests; `60000` in live content script). */
  humanClickHandoffTimeoutMs?: number;
}

export type FlowPromptWriteMethod =
  | 'existing'
  | 'textarea'
  | 'paste'
  | 'execCommand'
  | 'fallback-dom';

const DEFAULT_IMAGE_TIMEOUT_MS = 120_000;
const DEFAULT_VIDEO_TIMEOUT_MS = 240_000;
const DEFAULT_GENERATE_READY_TIMEOUT_MS = 2_000;
const DEFAULT_PREFLIGHT_HYDRATION_TIMEOUT_MS = 6_000;
const DEFAULT_SUBMIT_CONFIRM_TIMEOUT_MS = 1_500;
const DEFAULT_TRUSTED_SUBMIT_CONFIRM_TIMEOUT_MS = 3_500;
const EMPTY_PROMPT_VALIDATION_RE =
  /prompt\s+must\s+be\s+provided|please\s+enter\s+(?:a\s+)?prompt|enter\s+a\s+prompt|请输入提示词|提示词不能为空/i;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let trustedTargetTokenSeq = 0;

async function withTrustedTargetMarkers<T>(
  targets: { promptEl?: Element | null; buttonEl?: Element | null },
  fn: (markers: { promptMarker?: string; buttonMarker?: string }) => Promise<T>,
): Promise<T> {
  const applied: Array<{ el: Element; prev: string | null }> = [];
  const mark = (el: Element | null | undefined, prefix: string): string | undefined => {
    if (!el || !el.isConnected) return undefined;
    trustedTargetTokenSeq += 1;
    const token = `${prefix}-${Date.now().toString(36)}-${trustedTargetTokenSeq}`;
    applied.push({ el, prev: el.getAttribute('data-gcb-trusted-target') });
    el.setAttribute('data-gcb-trusted-target', token);
    return token;
  };
  try {
    const promptMarker = mark(targets.promptEl, 'prompt');
    const buttonMarker = mark(targets.buttonEl, 'btn');
    return await fn({
      ...(promptMarker ? { promptMarker } : {}),
      ...(buttonMarker ? { buttonMarker } : {}),
    });
  } finally {
    for (const item of applied) {
      if (item.prev === null) {
        item.el.removeAttribute('data-gcb-trusted-target');
      } else {
        item.el.setAttribute('data-gcb-trusted-target', item.prev);
      }
    }
  }
}

function buildDataTransfer(
  files: File[],
): DataTransfer | { files: File[]; items: Array<{ kind: string; type: string; getAsFile: () => File }> } {
  if (typeof DataTransfer === 'function') {
    const dt = new DataTransfer();
    for (const file of files) {
      dt.items.add(file);
    }
    return dt;
  }
  return {
    files,
    items: files.map((file) => ({
      kind: 'file',
      type: file.type,
      getAsFile: () => file,
    })),
  };
}

function inferMimeFromFilename(filename: string, explicitMime?: string): string {
  if (explicitMime && explicitMime.trim()) return explicitMime.trim();
  const lower = filename.toLowerCase();
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  return 'image/png';
}

export async function defaultFetchLoopbackAsset(ticket: FlowLoopbackAssetTicket): Promise<File> {
  if (!Number.isInteger(ticket.port) || ticket.port <= 0 || ticket.port > 65535) {
    throw new Error(`Invalid loopback asset port: ${ticket.port}`);
  }
  if (!ticket.path.startsWith('/flow-asset/')) {
    throw new Error(`Rejected non-flow loopback asset path: ${ticket.path}`);
  }
  const url = `http://127.0.0.1:${ticket.port}${ticket.path}`;
  const mime = inferMimeFromFilename(ticket.filename, ticket.mimeType);

  // Prefer the extension background service worker proxy first when available:
  // it holds `http://127.0.0.1/*` host permission, avoids Chrome Private Network Access prompts /
  // `flow.google.com` & `labs.google` CSP `connect-src` blocks, and never burns a one-time token on a CORS-rejected fetch.
  if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
    const proxyResp = (await chrome.runtime.sendMessage({
      channel: 'gcb:flow-fetch-loopback',
      port: ticket.port,
      path: ticket.path,
    })) as { ok: boolean; mimeType?: string; base64Data?: string; error?: string } | undefined;
    if (proxyResp?.ok && typeof proxyResp.base64Data === 'string') {
      const binary = atob(proxyResp.base64Data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      return new File([bytes], ticket.filename, {
        type: proxyResp.mimeType || mime,
      });
    }
    if (proxyResp && proxyResp.ok === false) {
      throw new Error(proxyResp.error || 'Background loopback asset fetch failed');
    }
  }

  // Direct loopback fetch fallback for non-extension / unit-test environments
  const resp = await fetch(url, {
    method: 'GET',
    cache: 'no-store',
    headers: { 'X-GCB-Flow-Asset': '1' },
  });
  if (!resp.ok) {
    throw new Error(`Loopback asset HTTP ${resp.status}`);
  }
  const blob = await resp.blob();
  return new File([blob], ticket.filename, { type: blob.type || mime });
}

const MODE_LABELS: Record<FlowGenerationMode, RegExp> = {
  text_to_image: /create\s*image|text\s*to\s*image|generate\s*image|文生图|创建图片|生图/i,
  frames_to_video: /frames?\s*to\s*video|first\s*frame|image\s*to\s*video|首帧|首尾帧|图生视频/i,
  ingredients_to_video:
    /ingredients?\s*to\s*video|^(?:ingredients|reference(?:\s*images?)?)$|参考图生视频|素材生视频/i,
};

const FLOW_DIRECT_SLASH_COMMANDS: Record<
  FlowGenerationMode,
  { command: string; chipRe: RegExp }
> = {
  text_to_image: { command: '/image', chipRe: /\bimage\b/i },
  frames_to_video: { command: '/animate', chipRe: /\banimate\b/i },
  ingredients_to_video: { command: '/video', chipRe: /\bvideo\b/i },
};

const UPLOAD_ACTION_LABEL_RE = /\b(?:add\s+ingredients?|add\s+frames?|upload)\b/i;
const NON_GENERATION_MODE_SWITCHER_RE =
  /\b(?:view\s*mode|display\s*mode|layout|grid\s*view|batch\s*view|theme|dark\s*mode|light\s*mode|sort|filter)\b/i;
const HIGH_CONFIDENCE_GENERATION_RPC_RE =
  /aisandbox-[a-z0-9-]+\.googleapis\.com|flowMedia|video:generate|image:generate|generate(?:Image|Video|Media)|batchAsync|batchGenerate|createMedia|v1beta\/models|\/api\/(?:generate\b|trpc\/(?:media|video|image|generation))/i;

function isHighConfidenceGenerationRpcEndpoint(endpoint: string | undefined): boolean {
  if (!endpoint) return false;
  // Generic Google batchexecute traffic (e.g. `/_/AiSandboxAngularFrontend/data/batchexecute?rpcids=WuwhI`)
  // carries routine UI/project/credit RPCs and must never auto-confirm a generation click on its own.
  if (/\/batchexecute(?:[/?#]|$)/i.test(endpoint)) {
    return false;
  }
  return HIGH_CONFIDENCE_GENERATION_RPC_RE.test(endpoint);
}

function getLiveFlowPathname(doc: Document, fallbackRoute: string): string {
  try {
    if (doc.location?.href && /^https?:\/\/(?:flow\.google\.com|labs\.google)/i.test(doc.location.href)) {
      return new URL(doc.location.href).pathname || fallbackRoute;
    }
    const livePath = doc.location?.pathname;
    if (livePath && /^\/project\/[^/]+/i.test(livePath)) {
      return livePath;
    }
  } catch {
    // keep fallback
  }
  return fallbackRoute;
}

/**
 * Navigates from Flow `/` home, `/projects`, or `/project/<id>/chat/...` into a Direct Studio
 * Media Grid canvas (`/project/<id>`, non-chat) using Flow's normal navigation buttons
 * (`New project` and left-rail `All media`), which require no `event.isTrusted` check.
 */
async function ensureDirectStudioCanvasRoute(
  doc: Document,
  initialRoute: string,
  opts?: { pollIntervalMs?: number; deps?: FlowControllerDeps },
): Promise<string> {
  const stepMs = Math.max(20, Math.min(100, opts?.pollIntervalMs ?? 60));
  let route = getLiveFlowPathname(doc, initialRoute);

  // 1. From `/` or `/projects` -> click `New project` if rendered on the page
  if (route === '/' || route === '/projects' || route === '/projects/') {
    const newProjBtn = Array.from(
      doc.querySelectorAll<HTMLButtonElement>(
        'button.projects-grid-new-project-button, button.new-project-button',
      ),
    ).find((el) => !isInsideGcbUi(el) && isElementVisible(el) && !el.disabled);
    if (newProjBtn) {
      newProjBtn.click();
      const navDeadline = Date.now() + 8_000;
      while (Date.now() < navDeadline) {
        await sleep(stepMs);
        route = getLiveFlowPathname(doc, route);
        if (/\/project\/[^/]+/i.test(route)) {
          break;
        }
      }
      await sleep(Math.min(250, stepMs * 3));
    }
  }

  // 2. From `/project/<id>/edit/...` -> click back button or left-rail `All media` to return to project canvas
  if (/\/project\/[^/]+\/edit(?:\/|$)/i.test(route)) {
    const backBtn = Array.from(
      doc.querySelectorAll<HTMLElement>(
        'button[aria-label*="Back button" i], button[aria-label*="Go back" i], a.library-nav-item[href^="/project/"]',
      ),
    ).find((el) => !isInsideGcbUi(el) && isElementVisible(el));
    if (backBtn) {
      const rect = backBtn.getBoundingClientRect?.();
      let trustedClicked = false;
      if (opts?.deps?.dispatchTrustedInput && rect && rect.width > 0 && rect.height > 0) {
        const res = await withTrustedTargetMarkers({ buttonEl: backBtn }, ({ buttonMarker }) =>
          opts.deps!
            .dispatchTrustedInput!({
              action: 'click',
              buttonX: rect.left + rect.width / 2,
              buttonY: rect.top + rect.height / 2,
              ...(buttonMarker ? { buttonMarker } : {}),
            })
            .catch(() => ({ ok: false as const })),
        );
        trustedClicked = res.ok;
      }
      if (!trustedClicked) {
        backBtn.click();
      }
      const navDeadline = Date.now() + 5_000;
      while (Date.now() < navDeadline) {
        await sleep(stepMs);
        route = getLiveFlowPathname(doc, route);
        if (/\/project\/[^/]+/i.test(route) && !/\/edit(?:\/|$)/i.test(route)) {
          break;
        }
      }
      await sleep(Math.min(250, stepMs * 3));
    }
  }

  // 3. From `/project/<id>/chat/...` -> click left-rail `All media` (`a.library-nav-item`)
  if (/\/project\/[^/]+\/chat(?:\/|$)/i.test(route)) {
    const allMediaLink = Array.from(
      doc.querySelectorAll<HTMLElement>(
        'a.library-nav-item[href^="/project/"], flow-agent-centric-nav-rail a[href^="/project/"]:not([href*="/chat"]):not([href*="/tools"]):not([href*="/trash"])',
      ),
    ).find((el) => !isInsideGcbUi(el) && isElementVisible(el));
    if (allMediaLink) {
      allMediaLink.click();
      const navDeadline = Date.now() + 5_000;
      while (Date.now() < navDeadline) {
        await sleep(stepMs);
        route = getLiveFlowPathname(doc, route);
        if (/\/project\/[^/]+/i.test(route) && !/\/chat(?:\/|$)/i.test(route)) {
          break;
        }
      }
      await sleep(Math.min(250, stepMs * 3));
    }
  }

  return route;
}

/**
 * Opens Flow's composer when a project canvas is showing only the media gallery.
 *
 * The current Flow UI keeps the prompt composer behind a visible `New chat` toolbar
 * button on direct project routes. This is a normal navigation action, but use the
 * trusted-input channel when it is available so the operation remains fully
 * browser-automated and does not depend on a synthetic click being accepted.
 */
async function ensureFlowComposerReady(
  doc: Document,
  deps?: FlowControllerDeps,
  opts?: { pollIntervalMs?: number; timeoutMs?: number },
): Promise<boolean> {
  if (queryFlowAnchor(doc, 'promptInput')) return true;

  const newChat = Array.from(
    doc.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="New chat" i], button[title="New chat" i], button[aria-label*="New chat" i]',
    ),
  ).find((el) => !isInsideGcbUi(el) && isElementVisible(el) && !el.disabled);
  if (!newChat) return false;

  const rect = newChat.getBoundingClientRect?.();
  let dispatched = false;
  if (
    deps?.dispatchTrustedInput &&
    rect &&
    rect.width > 0 &&
    rect.height > 0
  ) {
    const result = await withTrustedTargetMarkers({ buttonEl: newChat }, ({ buttonMarker }) =>
      deps.dispatchTrustedInput!({
        action: 'click',
        buttonX: rect.left + rect.width / 2,
        buttonY: rect.top + rect.height / 2,
        ...(buttonMarker ? { buttonMarker } : {}),
      }).catch(() => ({ ok: false as const })),
    );
    dispatched = result.ok;
  }
  if (!dispatched) {
    newChat.click();
  }

  const pollMs = Math.max(20, Math.min(250, opts?.pollIntervalMs ?? 60));
  const deadline = Date.now() + Math.max(250, opts?.timeoutMs ?? 5_000);
  while (Date.now() < deadline) {
    if (queryFlowAnchor(doc, 'promptInput')) return true;
    await sleep(pollMs);
  }
  return Boolean(queryFlowAnchor(doc, 'promptInput'));
}

async function trySwitchFlowDirectSlashCommand(
  doc: Document,
  targetMode: FlowGenerationMode,
): Promise<boolean> {
  const agentBox = doc.querySelector('flow-creative-agent-prompt-box');
  if (!agentBox || isInsideGcbUi(agentBox)) return false;

  const spec = FLOW_DIRECT_SLASH_COMMANDS[targetMode];
  const existingChip = doc.querySelector<HTMLElement>('flow-direct-command-chip');
  if (existingChip && !isInsideGcbUi(existingChip) && isElementVisible(existingChip)) {
    const chipText = (existingChip.textContent ?? '').trim();
    if (spec.chipRe.test(chipText)) {
      return true;
    }
    const removeBtn = existingChip.querySelector<HTMLButtonElement>(
      'button[aria-label*="Remove command" i], button',
    );
    if (removeBtn) {
      removeBtn.click();
      await sleep(50);
    }
  }

  const promptHit = queryFlowAnchor(doc, 'promptInput');
  if (!promptHit) return false;
  const el = promptHit.element;

  // Trigger Flow 2026 direct slash command menu (`/image`, `/video`, `/animate`)
  const findSlashOption = (): HTMLElement | undefined =>
    Array.from(
      doc.querySelectorAll<HTMLElement>(
        'flow-direct-command-menu [role="option"], [role="listbox"][aria-label="Commands" i] [role="option"]',
      ),
    ).find(
      (opt) =>
        !isInsideGcbUi(opt) &&
        isElementVisible(opt) &&
        (opt.textContent ?? '').toLowerCase().includes(spec.command),
    );

  let option = findSlashOption();
  if (!option) {
    runWithTemporaryHostFocus(doc, () =>
      runAllowingProgrammaticComposerWrite(doc, () => {
        el.focus();
        if (typeof doc.execCommand === 'function') {
          try {
            selectFlowEditable(doc, el, true);
            doc.execCommand('selectAll', false);
            doc.execCommand('delete', false);
            doc.execCommand('insertText', false, '/');
          } catch {
            // fallback below
          }
        }
        if (readComposerInputText(el) !== '/') {
          writeFlowProseMirrorFallback(doc, el, '/');
        }
      }),
    );
    const menuDeadline = Date.now() + 450;
    while (Date.now() < menuDeadline) {
      await sleep(30);
      option = findSlashOption();
      if (option) break;
    }
  }

  if (!option) {
    return false;
  }
  option.click();
  const chipDeadline = Date.now() + 450;
  while (Date.now() < chipDeadline) {
    await sleep(30);
    const chip = doc.querySelector<HTMLElement>('flow-direct-command-chip');
    if (chip && !isInsideGcbUi(chip) && isElementVisible(chip)) {
      return true;
    }
  }
  return true;
}

export async function switchFlowGenerationMode(
  doc: Document,
  targetMode: FlowGenerationMode,
): Promise<boolean> {
  const matcher = MODE_LABELS[targetMode];
  const candidates = Array.from(
    doc.querySelectorAll<HTMLElement>(
      '[data-flow-mode], [role="tab"], [role="option"], [role="menuitemradio"], button',
    ),
  ).filter((el) => !isInsideGcbUi(el) && isElementVisible(el));

  const direct = candidates.find((el) => {
    const explicit = (el.getAttribute('data-flow-mode') ?? '').trim().toLowerCase();
    if (explicit === targetMode) return true;
    const label = `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`.trim();
    if (!explicit && UPLOAD_ACTION_LABEL_RE.test(label)) return false;
    return matcher.test(label);
  });

  if (direct) {
    const alreadySelected =
      direct.getAttribute('aria-selected') === 'true' ||
      direct.getAttribute('aria-pressed') === 'true' ||
      direct.getAttribute('data-active') === 'true';
    if (!alreadySelected) {
      direct.click();
      await sleep(50);
    }
    return true;
  }

  // Flow 2026 agent-centric Direct Studio canvas (`flow-creative-agent-prompt-box`): activate direct
  // generation via `/image`, `/video`, or `/animate` BEFORE probing generic dropdowns so unrelated
  // toolbar buttons (such as top-right `View mode` -> Grid/Batch view) are never opened by mistake.
  const agentPromptBox = doc.querySelector('flow-creative-agent-prompt-box');
  if (agentPromptBox && !isInsideGcbUi(agentPromptBox) && isElementVisible(agentPromptBox)) {
    if (await trySwitchFlowDirectSlashCommand(doc, targetMode)) {
      return true;
    }
  }

  // Try opening dropdown mode switcher (only for generation-mode popup triggers, never view/layout
  // menus or plain non-popup tabs/tablists whose direct labels already failed matching above).
  const switcher = queryFlowAnchor(doc, 'modeSwitcher');
  if (switcher) {
    const switcherLabel = `${switcher.element.getAttribute('aria-label') ?? ''} ${switcher.element.getAttribute('title') ?? ''} ${switcher.element.textContent ?? ''}`.trim();
    if (NON_GENERATION_MODE_SWITCHER_RE.test(switcherLabel)) {
      return await trySwitchFlowDirectSlashCommand(doc, targetMode);
    }
    const role = (switcher.element.getAttribute('role') ?? '').trim().toLowerCase();
    const hasPopup = switcher.element.hasAttribute('aria-haspopup');
    if ((role === 'tab' || role === 'tablist') && !hasPopup) {
      return await trySwitchFlowDirectSlashCommand(doc, targetMode);
    }
    switcher.element.click();
    await sleep(60);
    const menuItems = Array.from(
      doc.querySelectorAll<HTMLElement>('[role="option"], [role="menuitem"], [role="menuitemradio"], [data-flow-mode]'),
    ).filter((el) => !isInsideGcbUi(el) && isElementVisible(el));
    const item = menuItems.find((el) => {
      const explicit = (el.getAttribute('data-flow-mode') ?? '').trim().toLowerCase();
      if (explicit === targetMode) return true;
      const label = `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`.trim();
      return matcher.test(label);
    });
    if (item) {
      item.click();
      await sleep(50);
      return true;
    }
    // Dismiss any unrelated popup menu we accidentally opened so its CDK backdrop never blocks clicks
    doc.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }),
    );
    if (switcher.element.getAttribute('aria-expanded') === 'true') {
      switcher.element.click();
    }
    await sleep(40);
  }

  // Flow 2026 agent-centric Direct Studio canvas fallback
  return await trySwitchFlowDirectSlashCommand(doc, targetMode);
}

function modelMatchesOption(targetModel: string, optionText: string): boolean {
  const targetNorm = targetModel.trim().toLowerCase().replace(/[-_\s.]+/g, '');
  const optNorm = optionText.trim().toLowerCase().replace(/[-_\s.]+/g, '');
  if (!targetNorm || !optNorm) return false;
  if (optNorm === targetNorm || optNorm.includes(targetNorm)) return true;
  // Flow 2026 model family aliases (e.g., `nano-banana-2` -> `Nano Banana 2.1` / `Nano Banana 2 Lite`;
  // `veo-3.1-fast` -> `Veo 3.1 - Lite` when Fast is absent)
  if (targetNorm === 'nanobanana2' && /nanobanana(?:21|2lite|3)/.test(optNorm)) return true;
  if (targetNorm === 'veo31fast' && /veo31(?:fast|lite)/.test(optNorm)) return true;
  return false;
}

export async function applyFlowGenerationOptions(
  doc: Document,
  opts: { model: string; aspectRatio: FlowAspectRatio; outputCount: 1 | 2 },
): Promise<void> {
  // Flow 2026 Direct Studio keeps model / ratio / output count inside the `button.settings-trigger-button` popover.
  const settingsTrigger = Array.from(
    doc.querySelectorAll<HTMLButtonElement>('button.settings-trigger-button[aria-label*="Settings trigger" i], button.settings-trigger-button'),
  ).find((el) => !isInsideGcbUi(el) && isElementVisible(el) && !el.disabled);
  let openedSettingsPopover = false;
  if (settingsTrigger && !doc.querySelector('flow-prompt-box-settings')) {
    settingsTrigger.click();
    openedSettingsPopover = true;
    const popoverDeadline = Date.now() + 300;
    while (Date.now() < popoverDeadline && !doc.querySelector('flow-prompt-box-settings')) {
      await sleep(30);
    }
  }

  try {
    // 1. Model selection (best-effort when interactive model picker exists)
    if (opts.model.trim()) {
      const explicitModelBtn = Array.from(
        doc.querySelectorAll<HTMLElement>(
          'flow-prompt-box-settings button[aria-label="Select model family" i], button[aria-label="Select model family" i]',
        ),
      ).find((el) => !isInsideGcbUi(el) && isElementVisible(el));
      const modelTrigger = explicitModelBtn
        ? { element: explicitModelBtn }
        : queryFlowAnchor(doc, 'modelSelector');
      if (modelTrigger && modelTrigger.element !== settingsTrigger) {
        const currentText = `${modelTrigger.element.getAttribute('aria-label') ?? ''} ${modelTrigger.element.textContent ?? ''}`;
        if (!modelMatchesOption(opts.model, currentText)) {
          modelTrigger.element.click();
          await sleep(60);
          const options = Array.from(
            doc.querySelectorAll<HTMLElement>(
              '[role="option"], [role="menuitem"], [role="menuitemradio"], [data-model-id], flow-menu-item button',
            ),
          ).filter((el) => !isInsideGcbUi(el) && isElementVisible(el));
          const exact = options.find((el) => {
            const id = (el.getAttribute('data-model-id') ?? '').toLowerCase().replace(/[-_\s.]+/g, '');
            const targetNorm = opts.model.trim().toLowerCase().replace(/[-_\s.]+/g, '');
            const txt = `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`
              .toLowerCase()
              .replace(/[-_\s.]+/g, '');
            return id === targetNorm || txt.includes(targetNorm);
          });
          const match =
            exact ??
            options.find((el) =>
              modelMatchesOption(
                opts.model,
                `${el.getAttribute('data-model-id') ?? ''} ${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`,
              ),
            );
          if (match) {
            match.click();
            await sleep(40);
          }
        }
      }
    }

    // 2. Aspect ratio (`16:9` | `9:16`) — supports direct buttons, `flow-toggles`, and `button.aspect-ratio-menu-trigger`
    const findRatioButton = (): HTMLElement | undefined =>
      Array.from(
        doc.querySelectorAll<HTMLElement>(
          `[data-aspect-ratio="${opts.aspectRatio}"], button[aria-label*="${opts.aspectRatio}"], [role="radio"][aria-label*="${opts.aspectRatio}"], [role="option"][aria-label*="${opts.aspectRatio}"], [role="menuitemradio"][aria-label*="${opts.aspectRatio}"], flow-toggles[aria-label="Aspect ratio" i] button, .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="menuitemradio"]`,
        ),
      ).find((el) => {
        if (isInsideGcbUi(el) || !isElementVisible(el)) return false;
        if (el.classList.contains('aspect-ratio-menu-trigger')) return false;
        const txt = `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`;
        return txt.includes(opts.aspectRatio);
      });

    const aspectMenuTrigger = Array.from(
      doc.querySelectorAll<HTMLButtonElement>('button.aspect-ratio-menu-trigger'),
    ).find((el) => !isInsideGcbUi(el) && isElementVisible(el));

    let ratioBtn = findRatioButton();
    if (!ratioBtn && aspectMenuTrigger) {
      const trigTxt = `${aspectMenuTrigger.getAttribute('aria-label') ?? ''} ${aspectMenuTrigger.textContent ?? ''}`;
      if (!trigTxt.includes(opts.aspectRatio)) {
        aspectMenuTrigger.click();
        await sleep(60);
        ratioBtn = findRatioButton();
      }
    } else if (!ratioBtn) {
      const ratioTrigger = queryFlowAnchor(doc, 'aspectRatioSelector');
      if (ratioTrigger) {
        const triggerText = `${ratioTrigger.element.getAttribute('aria-label') ?? ''} ${ratioTrigger.element.textContent ?? ''}`;
        if (!triggerText.includes(opts.aspectRatio)) {
          ratioTrigger.element.click();
          await sleep(50);
          ratioBtn = findRatioButton();
        }
      }
    }
    if (ratioBtn) {
      const selected =
        ratioBtn.getAttribute('aria-checked') === 'true' ||
        ratioBtn.getAttribute('aria-pressed') === 'true' ||
        ratioBtn.getAttribute('aria-selected') === 'true';
      if (!selected) {
        ratioBtn.click();
        await sleep(30);
      }
    }

    // 3. Output count (`1` | `2`) — supports direct buttons and Flow 2026 `flow-toggles[aria-label="Output count"]`
    const countStr = String(opts.outputCount);
    const findCountButton = (): HTMLElement | undefined =>
      Array.from(
        doc.querySelectorAll<HTMLElement>(
          `[data-output-count="${countStr}"], button[aria-label="x${countStr}" i], button[aria-label="${countStr} outputs" i], [role="radio"][data-value="${countStr}"], [role="option"][data-value="${countStr}"], [role="menuitemradio"][data-value="${countStr}"], flow-toggles[aria-label="Output count" i] button`,
        ),
      ).find((el) => {
        if (isInsideGcbUi(el) || !isElementVisible(el)) return false;
        if (el.closest('flow-toggles[aria-label="Output count" i]')) {
          const txt = `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`.trim();
          return new RegExp(`(?:^|\\b)x?${countStr}(?:\\b|$)`, 'i').test(txt);
        }
        return true;
      });

    let countBtn = findCountButton();
    if (!countBtn) {
      const countTrigger = queryFlowAnchor(doc, 'outputCountSelector');
      if (countTrigger && countTrigger.element.tagName !== 'FLOW-TOGGLES') {
        countTrigger.element.click();
        await sleep(50);
        countBtn = findCountButton();
      }
    }
    if (countBtn) {
      const selected =
        countBtn.getAttribute('aria-checked') === 'true' ||
        countBtn.getAttribute('aria-pressed') === 'true' ||
        countBtn.getAttribute('aria-selected') === 'true';
      if (!selected) {
        countBtn.click();
        await sleep(30);
      }
    }
  } finally {
    if (openedSettingsPopover && settingsTrigger && settingsTrigger.isConnected) {
      settingsTrigger.click();
      await sleep(40);
    }
  }
}

/**
 * Shortcut 1 (Section 4.1): Reuses an existing generated asset card inside the current Flow project
 * without downloading and re-uploading bytes.
 */
export function trySelectInProjectAssets(doc: Document, assetIds: readonly string[]): string[] {
  const reused: string[] = [];
  if (!assetIds || assetIds.length === 0) return reused;

  const cards = queryAllFlowAnchors(doc, 'assetCard', { visibleOnly: false });
  for (const rawId of assetIds) {
    const targetId = rawId.trim();
    if (!targetId) continue;
    const matchedCard = cards.find((card) => {
      const nestedMediaId =
        card.querySelector('[data-media-id]')?.getAttribute('data-media-id') ?? '';
      const id =
        card.getAttribute('data-flow-asset-id') ??
        card.getAttribute('data-media-id') ??
        nestedMediaId ??
        card.getAttribute('data-asset-id') ??
        card.getAttribute('data-id') ??
        '';
      return (id || nestedMediaId) === targetId;
    });
    if (!matchedCard) continue;

    const useAsFrameBtn =
      matchedCard.querySelector<HTMLElement>(
        '[data-flow-action="use-as-frame"], button[aria-label*="Use as frame" i], button[aria-label*="Add to frames" i], button[aria-label*="Add as ingredient" i], button[aria-label*="设为首帧"], button.animate-pill, button[aria-label="Animate" i]',
      ) ?? matchedCard;
    useAsFrameBtn.click();
    reused.push(targetId);
  }
  return reused;
}

function isFlowUploadBusy(doc: Document): boolean {
  if (isImageUploadBusy(doc)) return true;
  const spinners = doc.querySelectorAll(
    '[data-flow-uploading="true"], [data-testid*="uploading" i], main [role="progressbar"], main [aria-busy="true"]',
  );
  for (const el of Array.from(spinners)) {
    if (!isInsideGcbUi(el) && isElementVisible(el)) return true;
  }
  return false;
}

async function waitForFlowUploadSettle(doc: Document, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (!isFlowUploadBusy(doc)) return;
    await sleep(60);
  }
}

const IMAGE_THUMBNAIL_URL_HOST_RE = /^lh\d+\.googleusercontent\.com$/i;
const IMAGE_URL_EXT_RE = /\.(?:jpe?g|png|webp|gif|avif|svg)(?:$|[?#])/i;
const GOOGLE_IMAGE_RESIZE_PARAM_RE = /=(?:[ws]\d+|rw|rj|rp)(?:-[a-z0-9]+)*(?:$|[?#])/i;

/**
 * Returns `true` when `rawUrl` is clearly a static image / video cover thumbnail URL
 * (such as `lh3.googleusercontent.com/...` 512x288 posters) that MUST NOT be treated
 * as a rendered Stage-2 video clip.
 */
export function isLikelyImageThumbnailUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('blob:')) return false;
  if (IMAGE_URL_EXT_RE.test(trimmed)) return true;
  if (GOOGLE_IMAGE_RESIZE_PARAM_RE.test(trimmed)) return true;
  try {
    const parsed = new URL(trimmed);
    if (IMAGE_THUMBNAIL_URL_HOST_RE.test(parsed.hostname)) {
      return true;
    }
    if (
      /^(?:[a-z0-9-]+\.)?flow-content\.google$/i.test(parsed.hostname) &&
      /^\/image(?:\/|$)/i.test(parsed.pathname)
    ) {
      return true;
    }
  } catch {
    // ignore malformed URLs
  }
  return false;
}

export function isAcceptableMediaUrlForStage(
  stage: 'image' | 'video',
  rawUrl: string | undefined,
): boolean {
  if (!rawUrl || !rawUrl.trim()) return false;
  if (stage === 'video') {
    return !isLikelyImageThumbnailUrl(rawUrl);
  }
  return !/\.(?:mp4|webm|mov)(?:$|[?#])/i.test(rawUrl.trim());
}

const FLOW_UPLOAD_MENU_ITEM_RE =
  /\b(?:upload(?:\s+(?:image|photo|file|frame|media))?|from\s+(?:computer|device|local)|choose\s+file|add\s+(?:image|frame|start\s+frame|first\s+frame|photo))\b|上传|本地|选择文件|首帧/i;
const FLOW_UPLOAD_MENU_EXCLUDE_RE =
  /\b(?:remove|delete|clear|cancel|close|library|gallery|generated|stock)\b|移除|删除|清除|取消|关闭/i;

function findFlowImageFileInputs(doc: Document): HTMLInputElement[] {
  const isAcceptable = (input: HTMLInputElement): boolean =>
    !isInsideGcbUi(input) &&
    !input.disabled &&
    (!input.accept || /image|\*|\.png|\.jpe?g|\.webp/i.test(input.accept));

  const promptEl = queryFlowAnchor(doc, 'promptInput')?.element ?? null;
  const composerScope =
    promptEl?.closest<HTMLElement>('flow-creative-agent-prompt-box, flow-base-prompt-box, flow-prompt-box') ??
    resolveFlowComposerScope(doc, promptEl);
  const scoped = composerScope
    ? querySelectorAllDeep(composerScope, 'input[type="file"]').filter(
        (el): el is HTMLInputElement => el instanceof HTMLInputElement && isAcceptable(el),
      )
    : [];
  const all = querySelectorAllDeep(doc, 'input[type="file"]').filter(
    (el): el is HTMLInputElement => el instanceof HTMLInputElement && isAcceptable(el),
  );
  const seen = new Set<HTMLInputElement>(scoped);
  for (const inp of all) {
    if (!seen.has(inp)) {
      scoped.push(inp);
      seen.add(inp);
    }
  }
  return scoped;
}

function hasMountedFlowFileInputWithFiles(doc: Document, minFiles: number): boolean {
  return querySelectorAllDeep(doc, 'input[type="file"]').some(
    (el) => el instanceof HTMLInputElement && !isInsideGcbUi(el) && (el.files?.length ?? 0) >= minFiles,
  );
}

function countFlowComposerAttachmentIndicators(doc: Document): number {
  const seen = new Set<Element>();
  const nodes = querySelectorAllDeep(
    doc,
    [
      'flow-creative-agent-prompt-box img[src^="blob:"]',
      'flow-creative-agent-prompt-box img[src^="data:image/"]',
      'flow-creative-agent-prompt-box img[src^="https://"]',
      'flow-base-prompt-box img[src^="blob:"]',
      'flow-base-prompt-box img[src^="data:image/"]',
      'flow-base-prompt-box img[src^="https://"]',
      'flow-prompt-box img[src^="blob:"]',
      'flow-prompt-box img[src^="data:image/"]',
      'flow-prompt-box img[src^="https://"]',
      '[data-flow-attachment]',
      '[data-testid*="attachment" i]',
      '[data-testid*="frame-preview" i]',
      '[data-testid*="start-frame" i]',
      'flow-media-chip',
      'flow-ingredient-chip',
      'flow-frame-chip',
      '.attachment-chip',
      '.frame-chip',
      '.ingredient-chip',
      'button.chip-container[aria-label*="ingredient" i]',
      'button.chip-container[aria-label*="frame" i]',
      'button[aria-label*="Remove frame" i]',
      'button[aria-label*="Remove ingredient" i]',
      'button[aria-label*="Remove attachment" i]',
      'button[aria-label*="Remove media" i]',
      'button[aria-label*="移除首帧"]',
      'button[aria-label*="移除参考"]',
    ].join(', '),
  );
  for (const el of nodes) {
    if (!isInsideGcbUi(el) && isElementVisible(el)) {
      seen.add(el);
    }
  }
  const promptEl = queryFlowAnchor(doc, 'promptInput')?.element ?? null;
  const composerScope = resolveFlowComposerScope(doc, promptEl);
  if (composerScope) {
    const scopedNodes = composerScope.querySelectorAll(
      'img[src^="blob:"], img[src^="data:image/"], img[src^="https://"], button[aria-label*="Remove" i], button[aria-label*="Clear frame" i]',
    );
    for (const el of Array.from(scopedNodes)) {
      if (isInsideGcbUi(el) || !isElementVisible(el)) continue;
      if (el.closest('flow-direct-command-chip')) continue;
      seen.add(el);
    }
  }
  return seen.size;
}

async function assignFilesToFlowFileInput(
  doc: Document,
  input: HTMLInputElement,
  files: File[],
  baselineAttachments: number,
  originLabel: string,
): Promise<{ method: 'file-input'; verified: boolean; detail: string }> {
  const dt = buildDataTransfer(files);
  let assigned = false;
  if (typeof DataTransfer === 'function' && dt instanceof DataTransfer) {
    try {
      input.files = dt.files;
      assigned = input.files?.length === files.length;
    } catch {
      assigned = false;
    }
  }
  if (!assigned) {
    Object.defineProperty(input, 'files', {
      value: dt.files,
      configurable: true,
    });
  }
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
  const sawBusy = isFlowUploadBusy(doc);
  await sleep(40);
  await waitForFlowUploadSettle(doc);
  const attachmentsAfter = countFlowComposerAttachmentIndicators(doc);
  const fileCount = input.files?.length ?? 0;
  const verified = fileCount >= files.length || sawBusy || attachmentsAfter > baselineAttachments;
  return {
    method: 'file-input',
    verified,
    detail: `${originLabel} assigned ${fileCount}/${files.length} file(s) (attachments=${baselineAttachments}->${attachmentsAfter})`,
  };
}

async function waitForDynamicFlowFileInput(
  doc: Document,
  timeoutMs: number,
): Promise<HTMLInputElement | null> {
  const immediate = findFlowImageFileInputs(doc)[0];
  if (immediate) return immediate;
  const deadline = Date.now() + Math.max(40, timeoutMs);
  while (Date.now() < deadline) {
    await sleep(30);
    const hit = findFlowImageFileInputs(doc)[0];
    if (hit) return hit;
  }
  return null;
}

function findFlowUploadMenuOption(doc: Document): HTMLElement | null {
  const items = Array.from(
    doc.querySelectorAll<HTMLElement>(
      'button.sidebar-upload-btn, flow-add-menu-side-nav button, .cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="option"], .cdk-overlay-pane button, [role="menu"] [role="menuitem"], [role="menu"] button, flow-menu-item button',
    ),
  ).filter((el) => !isInsideGcbUi(el) && isElementVisible(el));
  for (const el of items) {
    if (el instanceof HTMLButtonElement && el.disabled) continue;
    const label = `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`.replace(/\s+/g, ' ').trim();
    if (!label || FLOW_UPLOAD_MENU_EXCLUDE_RE.test(label)) continue;
    if (FLOW_UPLOAD_MENU_ITEM_RE.test(label)) {
      return el;
    }
  }
  return null;
}

function dismissOpenFlowUploadMenu(doc: Document, triggerEl?: HTMLElement | null): void {
  const hasOpenMenu = Array.from(
    doc.querySelectorAll(
      '.cdk-overlay-pane [role="menu"], [role="menu"], flow-add-menu-side-nav, button.sidebar-upload-btn, input[aria-label="Search assets" i]',
    ),
  ).some((el) => !isInsideGcbUi(el) && isElementVisible(el));
  if (!hasOpenMenu) return;
  doc.dispatchEvent(
    new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }),
  );
  if (triggerEl && triggerEl.getAttribute('aria-expanded') === 'true') {
    triggerEl.click();
  }
}

function createFlowDragEvent(
  type: 'dragenter' | 'dragover' | 'drop',
  dt: DataTransfer | { files: File[]; items: Array<{ kind: string; type: string; getAsFile: () => File }> },
): Event {
  let evt: Event;
  if (typeof DragEvent === 'function') {
    try {
      evt = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt as DataTransfer });
    } catch {
      evt = new Event(type, { bubbles: true, cancelable: true });
    }
  } else {
    evt = new Event(type, { bubbles: true, cancelable: true });
  }
  if (!('dataTransfer' in evt) || !(evt as DragEvent).dataTransfer?.files?.length) {
    try {
      Object.defineProperty(evt, 'dataTransfer', { value: dt, configurable: true });
    } catch {
      // ignore
    }
  }
  return evt;
}

async function attachFilesToFlowUploadSlotWithVerification(
  doc: Document,
  files: File[],
): Promise<{ method: 'file-input' | 'drop' | 'paste'; verified: boolean; detail: string }> {
  if (files.length === 0) {
    return { method: 'file-input', verified: true, detail: 'no-files' };
  }

  const baselineAttachments = countFlowComposerAttachmentIndicators(doc);
  const existingInput = findFlowImageFileInputs(doc)[0];
  if (existingInput) {
    return assignFilesToFlowFileInput(doc, existingInput, files, baselineAttachments, 'input[type=file]');
  }

  // 1. Trigger Flow's dynamic file input via `frameUploadSlot` (e.g. `Add ingredient` / `Start frame` button
  //    and optional upload submenu item) before falling back to paste/drop.
  const slotHit =
    queryFlowAnchor(doc, 'frameUploadSlot', { visibleOnly: true }) ??
    queryFlowAnchor(doc, 'frameUploadSlot', { visibleOnly: false });
  const slotEl = slotHit?.element ?? null;
  let triggeredUploadSlot = false;
  if (
    slotEl &&
    slotEl.tagName !== 'INPUT' &&
    !(slotEl instanceof HTMLButtonElement && slotEl.disabled) &&
    slotEl.getAttribute('aria-disabled') !== 'true'
  ) {
    triggeredUploadSlot = true;
    slotEl.click();
    let dynamicInput = await waitForDynamicFlowFileInput(doc, 260);
    if (!dynamicInput) {
      const uploadOption = findFlowUploadMenuOption(doc);
      if (uploadOption) {
        uploadOption.click();
        dynamicInput = await waitForDynamicFlowFileInput(doc, 260);
      }
    }
    if (dynamicInput) {
      const res = await assignFilesToFlowFileInput(
        doc,
        dynamicInput,
        files,
        baselineAttachments,
        'dynamic input[type=file]',
      );
      dismissOpenFlowUploadMenu(doc, slotEl);
      return res;
    }
    dismissOpenFlowUploadMenu(doc, slotEl);
  }

  // 2. Try pasting image files directly into Flow's prompt composer (supported by ProseMirror/Angular prompt boxes)
  const promptHit = queryFlowAnchor(doc, 'promptInput');
  const promptEl = promptHit?.element ?? null;
  if (promptEl) {
    const pasteDt = buildDataTransfer(files);
    let pasteEvt: Event;
    if (typeof ClipboardEvent === 'function') {
      try {
        pasteEvt = new ClipboardEvent('paste', {
          bubbles: true,
          cancelable: true,
          clipboardData: pasteDt as DataTransfer,
        });
      } catch {
        pasteEvt = new Event('paste', { bubbles: true, cancelable: true });
      }
    } else {
      pasteEvt = new Event('paste', { bubbles: true, cancelable: true });
    }
    if (!('clipboardData' in pasteEvt) || !(pasteEvt as ClipboardEvent).clipboardData?.files?.length) {
      try {
        Object.defineProperty(pasteEvt, 'clipboardData', { value: pasteDt, configurable: true });
      } catch {
        // ignore
      }
    }
    runWithTemporaryHostFocus(doc, () =>
      runAllowingProgrammaticComposerWrite(doc, () => {
        promptEl.focus();
        promptEl.dispatchEvent(pasteEvt);
      }),
    );
    const sawBusyAfterPaste = isFlowUploadBusy(doc);
    await sleep(40);
    await waitForFlowUploadSettle(doc);
    const attachmentsAfterPaste = countFlowComposerAttachmentIndicators(doc);
    const mountedAfterPaste = hasMountedFlowFileInputWithFiles(doc, files.length);
    if (
      pasteEvt.defaultPrevented ||
      sawBusyAfterPaste ||
      attachmentsAfterPaste > baselineAttachments ||
      mountedAfterPaste
    ) {
      return {
        method: 'paste',
        verified: true,
        detail: `paste acknowledged (defaultPrevented=${pasteEvt.defaultPrevented}, attachments=${baselineAttachments}->${attachmentsAfterPaste})`,
      };
    }
  }

  // 3. Try full drag-and-drop sequence (`dragenter` -> `dragover` -> `drop`) across composer container,
  //    upload slot, and prompt input so Angular/CDK dropzones activate cleanly.
  const composerContainer =
    promptEl?.closest<HTMLElement>('flow-creative-agent-prompt-box, flow-base-prompt-box, flow-prompt-box') ??
    resolveFlowComposerScope(doc, promptEl);
  const dropCandidates: HTMLElement[] = [];
  for (const el of [composerContainer, slotEl, promptEl]) {
    if (el && !dropCandidates.includes(el)) {
      dropCandidates.push(el);
    }
  }
  if (dropCandidates.length === 0) {
    dropCandidates.push(doc.body);
  }

  let lastTargetTag = dropCandidates[0]!.tagName.toLowerCase();
  let lastAttachmentsAfter = baselineAttachments;
  for (const dropTarget of dropCandidates) {
    lastTargetTag = dropTarget.tagName.toLowerCase();
    const dt = buildDataTransfer(files);
    dropTarget.dispatchEvent(createFlowDragEvent('dragenter', dt));
    dropTarget.dispatchEvent(createFlowDragEvent('dragover', dt));
    const dropEvt = createFlowDragEvent('drop', dt);
    dropTarget.dispatchEvent(dropEvt);
    const sawBusyRightAfterDrop = isFlowUploadBusy(doc);
    await sleep(40);
    await waitForFlowUploadSettle(doc);
    const attachmentsAfter = countFlowComposerAttachmentIndicators(doc);
    lastAttachmentsAfter = attachmentsAfter;
    const mountedFileInput = hasMountedFlowFileInputWithFiles(doc, files.length);
    const verified =
      dropEvt.defaultPrevented ||
      sawBusyRightAfterDrop ||
      attachmentsAfter > baselineAttachments ||
      mountedFileInput;
    if (verified) {
      return {
        method: 'drop',
        verified: true,
        detail: `drop acknowledged on <${lastTargetTag}> (defaultPrevented=${dropEvt.defaultPrevented}, attachments=${baselineAttachments}->${attachmentsAfter})`,
      };
    }
  }

  return {
    method: 'drop',
    verified: false,
    detail: `no input[type=file] found (slotClicked=${triggeredUploadSlot}) and synthetic paste/drop on <${lastTargetTag}> was unacknowledged (defaultPrevented=false, attachments=${baselineAttachments}->${lastAttachmentsAfter})`,
  };
}

/**
 * Fallback 2 (Section 4.1): Mounts `File` objects fetched from `gcb-host`'s loopback one-time token stream
 * into Flow's frame / ingredient upload slots via `DataTransfer` + upload settle barrier.
 */
export async function attachFilesToFlowUploadSlot(
  doc: Document,
  files: File[],
): Promise<'file-input' | 'drop' | 'paste'> {
  const res = await attachFilesToFlowUploadSlotWithVerification(doc, files);
  return res.method;
}

function selectFlowEditable(doc: Document, input: HTMLElement, collapseIntoFirstBlock: boolean): void {
  const sel = doc.getSelection?.();
  if (!sel) return;
  const range = doc.createRange();
  const first = input.firstElementChild;
  if (collapseIntoFirstBlock && first && (first.tagName === 'P' || first.tagName === 'DIV')) {
    range.setStart(first, 0);
    range.collapse(true);
  } else {
    range.selectNodeContents(input);
  }
  sel.removeAllRanges();
  sel.addRange(range);
}

function isWrittenFlowPromptAcceptable(draft: string, targetText: string): boolean {
  if (isSamePayloadText(draft, targetText)) return true;
  const nd = normalizeComparablePayload(draft);
  const nt = normalizeComparablePayload(targetText);
  if (!nd || !nt) return false;
  if (nt.length < 24) return nd === nt;
  if (nd.length < Math.floor(nt.length * 0.78) || nd.length > Math.ceil(nt.length * 1.25)) {
    return false;
  }
  const anchorLen = Math.min(20, Math.floor(nt.length / 3));
  return (
    anchorLen >= 8 &&
    (nd.slice(0, anchorLen) === nt.slice(0, anchorLen) ||
      nd.slice(-anchorLen) === nt.slice(-anchorLen))
  );
}

function dispatchFlowSyntheticInputEvents(input: HTMLElement, text: string, inputType: string): void {
  if (typeof InputEvent === 'function') {
    try {
      input.dispatchEvent(
        new InputEvent('beforeinput', { bubbles: true, cancelable: true, inputType, data: text }),
      );
    } catch {
      // ignore
    }
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType, data: text }));
  } else {
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function tryFlowProseMirrorPaste(doc: Document, input: HTMLElement, text: string): boolean {
  try {
    const win = doc.defaultView as (Window & { DataTransfer?: typeof DataTransfer; ClipboardEvent?: typeof ClipboardEvent }) | null;
    const DTCtor = win?.DataTransfer ?? (typeof DataTransfer === 'function' ? DataTransfer : null);
    let realDt: DataTransfer | null = null;
    let dt: DataTransfer | { getData: (t: string) => string; types: string[] };
    if (DTCtor) {
      realDt = new DTCtor();
      realDt.setData('text/plain', text);
      dt = realDt;
    } else {
      dt = { getData: (t: string) => (t === 'text/plain' || t === 'text' ? text : ''), types: ['text/plain'] };
    }
    const EventCtor = win?.ClipboardEvent ?? (typeof ClipboardEvent === 'function' ? ClipboardEvent : Event);
    let evt: Event;
    try {
      evt = realDt && EventCtor !== Event
        ? new EventCtor('paste', { bubbles: true, cancelable: true, clipboardData: realDt } as ClipboardEventInit)
        : new EventCtor('paste', { bubbles: true, cancelable: true });
    } catch {
      evt = new EventCtor('paste', { bubbles: true, cancelable: true });
    }
    if ((evt as ClipboardEvent).clipboardData?.getData?.('text/plain') !== text) {
      try {
        Object.defineProperty(evt, 'clipboardData', { value: dt, configurable: true });
      } catch {
        // ignore
      }
    }
    const hasDraft = readComposerInputText(input).length > 0;
    selectFlowEditable(doc, input, !hasDraft);
    if (hasDraft && typeof doc.execCommand === 'function') {
      try {
        doc.execCommand('selectAll', false);
      } catch {
        // ignore
      }
    }
    input.dispatchEvent(evt);
    return evt.defaultPrevented && isWrittenFlowPromptAcceptable(readComposerInputText(input), text);
  } catch {
    return false;
  }
}

function tryFlowExecCommandInsert(doc: Document, input: HTMLElement, text: string): boolean {
  if (typeof doc.execCommand !== 'function') return false;
  try {
    const hasDraft = readComposerInputText(input).length > 0;
    selectFlowEditable(doc, input, !hasDraft);
    if (hasDraft) {
      try {
        doc.execCommand('selectAll', false);
        doc.execCommand('delete', false);
      } catch {
        // ignore
      }
    }
    doc.execCommand('insertText', false, text);
    return isWrittenFlowPromptAcceptable(readComposerInputText(input), text);
  } catch {
    return false;
  }
}

function writeFlowProseMirrorFallback(doc: Document, input: HTMLElement, text: string): void {
  while (input.firstChild) {
    input.removeChild(input.firstChild);
  }
  for (const line of text.replace(/\r\n/g, '\n').split('\n')) {
    const p = doc.createElement('p');
    if (line.length > 0) p.textContent = line;
    else p.appendChild(doc.createElement('br'));
    input.appendChild(p);
  }
  dispatchFlowSyntheticInputEvents(input, text, 'insertFromPaste');
}

export function writeFlowPromptWithMethod(
  doc: Document,
  promptText: string,
  opts?: { skipPaste?: boolean; skipExecCommand?: boolean },
): { element: HTMLElement; method: FlowPromptWriteMethod } {
  const hit = queryFlowAnchor(doc, 'promptInput');
  if (!hit) {
    throw new Error('SELECTOR_BROKEN: Flow promptInput anchor not found');
  }
  const el = hit.element;
  if (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement) {
    populateComposer(doc, el, promptText);
    return { element: el, method: 'textarea' };
  }

  const isProseMirrorLike =
    el.classList.contains('ProseMirror') || Boolean(el.querySelector('p > br.ProseMirror-trailingBreak'));
  const method = runWithTemporaryHostFocus(doc, () =>
    runAllowingProgrammaticComposerWrite(doc, (): FlowPromptWriteMethod => {
      el.focus();
      if (!opts?.skipPaste && tryFlowProseMirrorPaste(doc, el, promptText)) {
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return 'paste';
      }
      if (!opts?.skipExecCommand && tryFlowExecCommandInsert(doc, el, promptText)) {
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return 'execCommand';
      }
      if (isProseMirrorLike) {
        writeFlowProseMirrorFallback(doc, el, promptText);
      }
      return 'fallback-dom';
    }),
  );
  if (method === 'fallback-dom' && !isProseMirrorLike) {
    populateComposer(doc, el, promptText);
  }
  return { element: el, method };
}

export function writeFlowPrompt(doc: Document, promptText: string): HTMLElement {
  return writeFlowPromptWithMethod(doc, promptText).element;
}

const HIGH_PRIORITY_GENERATE_BUTTON_SELECTORS: readonly string[] = [
  '[data-flow-anchor="generate-button"]',
  'flow-generate-icon-button',
  'flow-base-prompt-box flow-generate-icon-button',
  'flow-creative-agent-prompt-box flow-generate-icon-button',
  'flow-prompt-box flow-generate-icon-button',
  'button.generate-icon-button',
  'button[aria-label="Start generation" i]',
  'button[aria-label="开始生成"]',
  'button[data-testid*="generate" i]',
  'button[data-testid*="create-media" i]',
  'button[data-testid*="submit-prompt" i]',
];

const NON_GENERATE_BUTTON_LABEL_RE =
  /\b(?:stop|cancel|abort|feedback|search|clear|close|dismiss|upload|attach|settings?|menu|sort|more\s+options|download|share)\b|停止|取消|反馈|搜索|清除|关闭|上传|设置|菜单|下载|分享/i;

function isFlowGenerateButtonCandidateElement(btn: HTMLElement): boolean {
  if (btn.getAttribute('data-flow-anchor') === 'generate-button') {
    return true;
  }
  const label = [
    btn.getAttribute('aria-label') ?? '',
    btn.getAttribute('mattooltip') ?? '',
    btn.getAttribute('title') ?? '',
  ]
    .join(' ')
    .trim();
  if (label && NON_GENERATE_BUTTON_LABEL_RE.test(label)) {
    return false;
  }
  return true;
}

function isFlowGenerateButtonInteractable(
  btn: HTMLElement | null | undefined,
): btn is HTMLButtonElement {
  if (!btn || !btn.isConnected) return false;
  if (!isFlowGenerateButtonCandidateElement(btn)) return false;
  if (btn instanceof HTMLButtonElement) return isButtonInteractable(btn);
  if (!isElementVisible(btn)) return false;
  if (
    btn.getAttribute('aria-disabled') === 'true' ||
    btn.classList.contains('disabled') ||
    btn.classList.contains('mat-mdc-button-disabled') ||
    btn.classList.contains('mdc-icon-button--disabled')
  ) {
    return false;
  }
  const view = btn.ownerDocument?.defaultView;
  if (view && typeof view.getComputedStyle === 'function') {
    try {
      if (view.getComputedStyle(btn).pointerEvents === 'none') return false;
    } catch {
      // Ignore detached node style lookup errors.
    }
  }
  return true;
}

function resolveFlowComposerScope(
  doc: Document,
  promptEl: HTMLElement | null | undefined,
): HTMLElement | null {
  if (!promptEl || !promptEl.isConnected) return null;
  const form = promptEl.closest<HTMLElement>('form');
  if (
    form &&
    form !== doc.body &&
    form !== doc.documentElement &&
    form.tagName !== 'MAIN' &&
    form.getAttribute('role') !== 'main' &&
    !isInsideGcbUi(form)
  ) {
    return form;
  }
  const probeSel = [...HIGH_PRIORITY_GENERATE_BUTTON_SELECTORS, 'button[type="submit"]'].join(', ');
  let cur: HTMLElement | null = promptEl.parentElement;
  let depth = 0;
  while (
    cur &&
    cur !== doc.body &&
    cur !== doc.documentElement &&
    cur.tagName !== 'MAIN' &&
    cur.getAttribute('role') !== 'main' &&
    depth < 4
  ) {
    if (!isInsideGcbUi(cur)) {
      try {
        if (cur.querySelector(probeSel)) {
          return cur;
        }
      } catch {
        // ignore invalid selector edge cases
      }
    }
    cur = cur.parentElement;
    depth += 1;
  }
  return null;
}

function findFlowGenerateButtonCandidate(
  doc: Document,
  promptEl?: HTMLElement | null,
): {
  enabledButton: HTMLButtonElement | null;
  matchedSelector?: string;
  lastSeenButton: HTMLButtonElement | null;
  waitingOnPrimary: boolean;
} {
  const activePrompt = promptEl ?? queryFlowAnchor(doc, 'promptInput')?.element ?? null;
  const composerScope = resolveFlowComposerScope(doc, activePrompt);
  const eff = resolveEffectiveSelectorChain(
    FLOW_PLATFORM_ID,
    'generateButton',
    FLOW_TIERED_SELECTORS.generateButton,
  );
  const prioritySelectors = [...eff.override, ...HIGH_PRIORITY_GENERATE_BUTTON_SELECTORS];
  const scopes: ParentNode[] = composerScope ? [composerScope, doc] : [doc];

  let disabledPrimary: HTMLButtonElement | null = null;
  let disabledPrimarySelector: string | undefined;

  for (const scope of scopes) {
    for (const sel of prioritySelectors) {
      let nodes: HTMLButtonElement[] = [];
      try {
        nodes = querySelectorAllDeep(scope, sel).filter(
          (node): node is HTMLButtonElement =>
            node instanceof HTMLButtonElement || node.matches('flow-generate-icon-button'),
        );
      } catch {
        continue;
      }
      for (const el of nodes) {
        if (isInsideGcbUi(el) || !isElementVisible(el)) continue;
        if (!isFlowGenerateButtonCandidateElement(el)) continue;
        if (isFlowGenerateButtonInteractable(el)) {
          return {
            enabledButton: el,
            matchedSelector: sel,
            lastSeenButton: el,
            waitingOnPrimary: false,
          };
        }
        if (!disabledPrimary) {
          disabledPrimary = el;
          disabledPrimarySelector = sel;
        }
      }
    }
    if (disabledPrimary) {
      // A visible primary generate button (e.g. `button.generate-icon-button`) is present
      // but not yet enabled: wait for it rather than falling through to unrelated buttons.
      return {
        enabledButton: null,
        matchedSelector: disabledPrimarySelector,
        lastSeenButton: disabledPrimary,
        waitingOnPrimary: true,
      };
    }
  }

  if (composerScope) {
    const scopedHit = queryFlowAnchor<HTMLButtonElement>(doc, 'generateButton', {
      root: composerScope,
    });
    if (scopedHit && isFlowGenerateButtonCandidateElement(scopedHit.element)) {
      if (isFlowGenerateButtonInteractable(scopedHit.element)) {
        return {
          enabledButton: scopedHit.element,
          matchedSelector: scopedHit.selector,
          lastSeenButton: scopedHit.element,
          waitingOnPrimary: false,
        };
      }
      return {
        enabledButton: null,
        matchedSelector: scopedHit.selector,
        lastSeenButton: scopedHit.element,
        waitingOnPrimary: true,
      };
    }
  }

  const primaryHit = queryFlowAnchor<HTMLButtonElement>(doc, 'generateButton');
  if (
    primaryHit &&
    isFlowGenerateButtonCandidateElement(primaryHit.element) &&
    isFlowGenerateButtonInteractable(primaryHit.element)
  ) {
    return {
      enabledButton: primaryHit.element,
      matchedSelector: primaryHit.selector,
      lastSeenButton: primaryHit.element,
      waitingOnPrimary: false,
    };
  }
  let lastSeen: HTMLButtonElement | null =
    primaryHit && isFlowGenerateButtonCandidateElement(primaryHit.element)
      ? primaryHit.element
      : null;
  for (const candidate of queryAllFlowAnchors<HTMLButtonElement>(doc, 'generateButton')) {
    if (!isFlowGenerateButtonCandidateElement(candidate)) continue;
    if (!lastSeen) lastSeen = candidate;
    if (isFlowGenerateButtonInteractable(candidate)) {
      return {
        enabledButton: candidate,
        matchedSelector: primaryHit?.selector ?? 'generateButton',
        lastSeenButton: candidate,
        waitingOnPrimary: false,
      };
    }
  }
  return {
    enabledButton: null,
    matchedSelector: primaryHit?.selector,
    lastSeenButton: lastSeen,
    waitingOnPrimary: false,
  };
}

function countFlowBusyIndicators(doc: Document): number {
  const nodes = doc.querySelectorAll(
    'main [role="progressbar"], main [aria-busy="true"], main [data-generating="true"], main mat-spinner, main mat-progress-spinner, main mat-progress-bar, flow-grid-tile-container mat-spinner, flow-grid-tile-container mat-progress-spinner, flow-grid-tile-container [role="progressbar"], [data-flow-generating="true"]',
  );
  let count = 0;
  for (const el of Array.from(nodes)) {
    if (!isInsideGcbUi(el) && isElementVisible(el)) {
      count += 1;
    }
  }
  return count;
}

function countFlowGalleryTiles(doc: Document): number {
  const tiles = queryAllFlowAnchors(doc, 'assetCard', { visibleOnly: false });
  const accepted: HTMLElement[] = [];
  for (const tile of tiles) {
    if (tile.closest(NON_GALLERY_CARD_ANCESTOR_SELECTOR)) continue;
    if (accepted.some((parent) => parent.contains(tile))) continue;
    accepted.push(tile);
  }
  return accepted.length;
}

function countFlowEmptyPromptAlerts(doc: Document): number {
  const nodes = doc.querySelectorAll(
    '[role="alert"], [role="status"], mat-snack-bar-container, .mat-mdc-snack-bar-container, .mat-mdc-snack-bar-label, .cdk-overlay-container simple-snack-bar',
  );
  const seen = new Set<Element>();
  let count = 0;
  for (const el of Array.from(nodes)) {
    if (isInsideGcbUi(el) || !isElementVisible(el)) continue;
    if (Array.from(seen).some((parent) => parent.contains(el))) continue;
    const txt = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (txt && EMPTY_PROMPT_VALIDATION_RE.test(txt)) {
      seen.add(el);
      count += 1;
    }
  }
  return count;
}

function dispatchFlowPointerAndClick(doc: Document, btn: HTMLButtonElement): void {
  runWithTemporaryHostFocus(doc, () => {
    btn.focus?.();
    const rect =
      typeof btn.getBoundingClientRect === 'function' ? btn.getBoundingClientRect() : null;
    const cx = rect && rect.width > 0 ? rect.left + rect.width / 2 : 0;
    const cy = rect && rect.height > 0 ? rect.top + rect.height / 2 : 0;
    const baseInit: MouseEventInit = {
      bubbles: true,
      cancelable: true,
      composed: true,
      button: 0,
      buttons: 1,
      clientX: cx,
      clientY: cy,
    };
    const touchTarget = btn.querySelector<HTMLElement>('.mat-mdc-button-touch-target') ?? btn;
    if (typeof PointerEvent === 'function') {
      touchTarget.dispatchEvent(
        new PointerEvent('pointerdown', {
          ...baseInit,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
        }),
      );
    }
    touchTarget.dispatchEvent(new MouseEvent('mousedown', baseInit));
    if (typeof PointerEvent === 'function') {
      touchTarget.dispatchEvent(
        new PointerEvent('pointerup', {
          ...baseInit,
          buttons: 0,
          pointerId: 1,
          pointerType: 'mouse',
          isPrimary: true,
        }),
      );
    }
    touchTarget.dispatchEvent(new MouseEvent('mouseup', { ...baseInit, buttons: 0 }));
    btn.click();
  });
}

function dispatchFlowFormRequestSubmit(doc: Document, btn: HTMLButtonElement): boolean {
  const form = btn.form ?? btn.closest('form');
  if (!form) return false;
  runWithTemporaryHostFocus(doc, () => {
    let sawSubmit = false;
    const onSubmit = () => {
      sawSubmit = true;
    };
    form.addEventListener('submit', onSubmit, true);
    try {
      if (typeof form.requestSubmit === 'function') {
        try {
          form.requestSubmit(btn.isConnected && btn.form === form ? btn : undefined);
        } catch {
          // Fall through to submit event dispatch below
        }
      }
      if (!sawSubmit) {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      }
    } finally {
      form.removeEventListener('submit', onSubmit, true);
    }
  });
  return true;
}

function dispatchFlowEnterSubmit(doc: Document, promptEl: HTMLElement): void {
  runWithTemporaryHostFocus(doc, () => {
    promptEl.focus();
    const keyInit: KeyboardEventInit = {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      bubbles: true,
      cancelable: true,
      composed: true,
    };
    promptEl.dispatchEvent(new KeyboardEvent('keydown', keyInit));
    promptEl.dispatchEvent(new KeyboardEvent('keypress', keyInit));
    promptEl.dispatchEvent(new KeyboardEvent('keyup', keyInit));
  });
}

function formatFlowButtonDiag(btn: HTMLButtonElement | null | undefined): string {
  if (!btn) return 'btnFound=false';
  const classes = (btn.getAttribute('class') ?? '')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 5)
    .join('.');
  const aria = (btn.getAttribute('aria-label') ?? '').trim().slice(0, 40);
  return [
    `btnFound=true`,
    `tag=${btn.tagName.toLowerCase()}`,
    `type=${btn.getAttribute('type') ?? 'none'}`,
    ...(aria ? [`aria="${aria}"`] : []),
    ...(classes ? [`cls="${classes}"`] : []),
    `inForm=${Boolean(btn.form ?? btn.closest('form'))}`,
    `disabled=${btn.disabled}`,
    `ariaDisabled=${btn.getAttribute('aria-disabled') ?? 'none'}`,
    `matDisabled=${btn.classList.contains('mat-mdc-button-disabled')}`,
  ].join(', ');
}

async function waitForFlowGenerateButtonReady(
  doc: Document,
  promptText: string,
  initialMethod: FlowPromptWriteMethod,
  opts?: { timeoutMs?: number; pollIntervalMs?: number },
): Promise<{
  button: HTMLButtonElement | null;
  writeMethod: FlowPromptWriteMethod;
  matchedSelector?: string;
  lastSeenButton: HTMLButtonElement | null;
}> {
  const immediate = findFlowGenerateButtonCandidate(doc);
  if (immediate.enabledButton) {
    return {
      button: immediate.enabledButton,
      writeMethod: initialMethod,
      matchedSelector: immediate.matchedSelector,
      lastSeenButton: immediate.lastSeenButton,
    };
  }

  const timeoutMs = Math.max(0, opts?.timeoutMs ?? DEFAULT_GENERATE_READY_TIMEOUT_MS);
  if (timeoutMs === 0) {
    return {
      button: null,
      writeMethod: initialMethod,
      matchedSelector: immediate.matchedSelector,
      lastSeenButton: immediate.lastSeenButton,
    };
  }

  const stepMs = Math.max(10, Math.min(50, opts?.pollIntervalMs ?? 50));
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let currentMethod: FlowPromptWriteMethod = initialMethod;
  let lastSeenButton: HTMLButtonElement | null = immediate.lastSeenButton;
  let matchedSelector = immediate.matchedSelector;
  let didFirstNudge = false;
  let didSecondNudge = false;

  while (Date.now() <= deadline) {
    await sleep(stepMs);
    const probe = findFlowGenerateButtonCandidate(doc);
    if (probe.lastSeenButton) lastSeenButton = probe.lastSeenButton;
    if (probe.matchedSelector) matchedSelector = probe.matchedSelector;
    if (probe.enabledButton) {
      return {
        button: probe.enabledButton,
        writeMethod: currentMethod,
        matchedSelector,
        lastSeenButton,
      };
    }

    const elapsed = Date.now() - startedAt;
    if (!didFirstNudge && elapsed >= Math.min(250, Math.floor(timeoutMs / 3))) {
      didFirstNudge = true;
      const promptHit = queryFlowAnchor(doc, 'promptInput');
      if (promptHit) {
        const liveDraft = readComposerInputText(promptHit.element);
        if (!isWrittenFlowPromptAcceptable(liveDraft, promptText)) {
          currentMethod = writeFlowPromptWithMethod(doc, promptText, {
            skipPaste: currentMethod === 'paste',
          }).method;
        } else {
          runWithTemporaryHostFocus(doc, () =>
            runAllowingProgrammaticComposerWrite(doc, () => {
              promptHit.element.focus();
              dispatchFlowSyntheticInputEvents(promptHit.element, '', 'insertText');
            }),
          );
        }
      }
    } else if (!didSecondNudge && elapsed >= Math.min(750, Math.floor((timeoutMs * 2) / 3))) {
      didSecondNudge = true;
      currentMethod = writeFlowPromptWithMethod(doc, promptText, {
        skipPaste: currentMethod === 'paste',
        skipExecCommand: currentMethod === 'execCommand',
      }).method;
    }
  }

  const finalProbe = findFlowGenerateButtonCandidate(doc);
  return {
    button: finalProbe.enabledButton,
    writeMethod: currentMethod,
    matchedSelector: finalProbe.matchedSelector ?? matchedSelector,
    lastSeenButton: finalProbe.lastSeenButton ?? lastSeenButton,
  };
}

interface AssetCardDescriptor {
  element: HTMLElement;
  assetId?: string;
  mediaUrl?: string;
}

function arrayBufferToBase64InPage(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

const NON_GALLERY_CARD_ANCESTOR_SELECTOR =
  'nav, header, flow-agent-centric-nav-rail, flow-agent-session-thumbnail, flow-header-user-icon';

function firstDeepMatch<T extends Element>(root: ParentNode, selector: string): T | undefined {
  return querySelectorAllDeep(root, selector)[0] as T | undefined;
}

function readDeepAttributeValues(root: ParentNode, selectors: readonly string[], attributes: readonly string[]): string[] {
  const values: string[] = [];
  const seen = new Set<string>();
  const visit = (el: Element): void => {
    for (const attribute of attributes) {
      const value = el.getAttribute(attribute)?.trim();
      if (value && !seen.has(value)) {
        seen.add(value);
        values.push(value);
      }
    }
  };
  if (root instanceof Element) visit(root);
  for (const selector of selectors) {
    for (const el of querySelectorAllDeep(root, selector)) {
      visit(el);
    }
  }
  return values;
}

function isExplicitFlowVideoCard(card: HTMLElement): boolean {
  if (
    card.matches(
      'flow-video-tile, flow-generated-video, flow-video-card, [data-flow-media-type="video" i], [data-media-type="video" i], [data-kind="video" i], [data-stage="video" i], [data-testid*="video" i]',
    )
  ) {
    return true;
  }
  const marker = [
    card.getAttribute('aria-label'),
    card.getAttribute('title'),
    card.getAttribute('data-type'),
    card.getAttribute('data-media-type'),
    card.getAttribute('data-flow-media-type'),
    card.getAttribute('data-stage'),
  ]
    .filter(Boolean)
    .join(' ');
  if (/\bvideo\b|视频/i.test(marker)) {
    return true;
  }
  if (card.matches('flow-image-tile')) {
    return false;
  }
  if (
    firstDeepMatch(
      card,
      'flow-video-tile, flow-video-player, [aria-label*="Play video" i], button[aria-label*="Play" i], [data-testid*="video-duration" i], [data-testid*="play-button" i]',
    )
  ) {
    return true;
  }
  const icons = querySelectorAllDeep(
    card,
    'mat-icon, .material-icons, .material-symbols-outlined, .material-symbols-rounded, span, div',
  );
  for (const el of icons) {
    if (el.children.length > 0) continue;
    const text = (el.textContent ?? '').trim();
    if (!text || text.length > 24) continue;
    if (
      /^(?:play_arrow|play_circle|play_circle_filled|play_circle_outline|videocam|movie|slow_motion_video)$/i.test(
        text,
      )
    ) {
      return true;
    }
    if (/^\d{1,2}:\d{2}$/.test(text)) {
      return true;
    }
  }
  return false;
}

function collectCardMediaUrls(card: HTMLElement, stage: 'image' | 'video'): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const add = (value: string | null | undefined): void => {
    const trimmed = value?.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      urls.push(trimmed);
    }
  };

  if (stage === 'video') {
    const video = firstDeepMatch<HTMLVideoElement>(card, 'video');
    add(video?.currentSrc);
    add(video?.getAttribute('src'));
    add(firstDeepMatch<HTMLSourceElement>(card, 'video source')?.getAttribute('src'));
    for (const value of readDeepAttributeValues(
      card,
      [
        '[data-video-url]',
        '[data-media-url]',
        '[data-download-url]',
        '[data-video-src]',
        '[data-src]',
        '[data-url]',
      ],
      ['data-video-url', 'data-media-url', 'data-download-url', 'data-video-src', 'data-src', 'data-url'],
    )) add(value);
    for (const value of readDeepAttributeValues(
      card,
      ['a[download]', 'a[aria-label*="download" i]', 'a[href*=".mp4" i]', 'a[href*=".webm" i]', 'a[href*=".mov" i]'],
      ['href', 'download-url', 'data-download-url'],
    )) add(value);
  } else {
    add(firstDeepMatch<HTMLImageElement>(card, 'img[data-media-id][src], img[src]')?.getAttribute('src'));
    add(firstDeepMatch<HTMLAnchorElement>(card, 'a[download], a[aria-label*="download" i]')?.getAttribute('href'));
  }
  return urls;
}

function collectReadyAssetCards(doc: Document, stage: 'image' | 'video'): AssetCardDescriptor[] {
  const cards = queryAllFlowAnchors(doc, 'assetCard', { visibleOnly: false });
  const out: AssetCardDescriptor[] = [];
  const seenAssetIds = new Set<string>();
  const seenUrls = new Set<string>();
  const acceptedElements: HTMLElement[] = [];

  for (const card of cards) {
    if (card.closest(NON_GALLERY_CARD_ANCESTOR_SELECTOR)) continue;
    // Deduplicate nested Flow 2026 wrappers (`flow-grid-tile-container` containing `flow-image-tile`)
    if (acceptedElements.some((parent) => parent.contains(card))) continue;

    const busy = card.querySelector(
      '[role="progressbar"], [aria-busy="true"], [data-generating="true"], mat-spinner, mat-progress-bar',
    );
    if (busy) continue;

    const mediaEl =
      stage === 'video'
        ? firstDeepMatch<HTMLVideoElement>(card, 'video, video source')
        : firstDeepMatch<HTMLImageElement>(card, 'img[data-media-id][src], img[src]');
    const explicitVideoCard = stage === 'video' && isExplicitFlowVideoCard(card);
    if (!mediaEl && !card.hasAttribute('data-ready') && !explicitVideoCard) continue;

    const rawUrl = collectCardMediaUrls(card, stage).find((url) =>
      isAcceptableMediaUrlForStage(stage, url),
    );
    if (stage === 'video' && !rawUrl) continue;
    if (stage === 'image' && rawUrl && /^data:image\/svg/i.test(rawUrl.trim())) continue;

    const mediaUrl = rawUrl?.trim() || undefined;
    const assetId =
      mediaEl?.getAttribute('data-media-id') ??
      card.getAttribute('data-media-id') ??
      card.getAttribute('data-tile-id') ??
      card.getAttribute('data-flow-asset-id') ??
      card.getAttribute('data-asset-id') ??
      card.getAttribute('data-id') ??
      undefined;

    if (assetId && seenAssetIds.has(assetId)) continue;
    if (!assetId && mediaUrl && seenUrls.has(mediaUrl)) continue;
    if (assetId) seenAssetIds.add(assetId);
    if (mediaUrl) seenUrls.add(mediaUrl);
    acceptedElements.push(card);

    out.push({ element: card, assetId, mediaUrl });
  }
  return out;
}

interface GalleryTileSnapshot {
  element: HTMLElement;
  assetId?: string;
  tileId?: string;
  thumbUrl?: string;
  videoUrl?: string;
  hasRenderedMedia: boolean;
  busy: boolean;
}

const FLOW_CARD_GENERATING_TEXT_RE =
  /^(?:\d{1,2}%|generating\.{0,3}|queued\.{0,3}|rendering\.{0,3}|processing\.{0,3}|creating\.{0,3}|生成中\.{0,3}|排队中\.{0,3})$/i;

function isFlowCardGeneratingOrBusy(card: HTMLElement): boolean {
  const busyNode = firstDeepMatch(
    card,
    '[role="progressbar"], [aria-busy="true"], [data-generating="true"], [data-flow-generating="true"], mat-spinner, mat-progress-spinner, mat-progress-bar',
  );
  if (busyNode) return true;
  const leaves = querySelectorAllDeep(card, 'span, div, p');
  for (const el of leaves) {
    if (el.children.length > 0) continue;
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (text && text.length <= 24 && FLOW_CARD_GENERATING_TEXT_RE.test(text)) {
      return true;
    }
  }
  return false;
}

function collectAllGalleryTiles(doc: Document): GalleryTileSnapshot[] {
  const cards = queryAllFlowAnchors(doc, 'assetCard', { visibleOnly: false });
  const out: GalleryTileSnapshot[] = [];
  const accepted: HTMLElement[] = [];
  for (const card of cards) {
    if (card.closest(NON_GALLERY_CARD_ANCESTOR_SELECTOR)) continue;
    if (accepted.some((parent) => parent.contains(card))) continue;
    accepted.push(card);

    const videoEl = firstDeepMatch<HTMLVideoElement>(card, 'video, video source');
    const imgEl = firstDeepMatch<HTMLImageElement>(card, 'img[data-media-id][src], img[src]');
    const rawThumb = imgEl?.getAttribute('src')?.trim() || undefined;
    const thumbUrl = rawThumb && !/^data:image\/svg/i.test(rawThumb) ? rawThumb : undefined;
    const videoUrl = collectCardMediaUrls(card, 'video').find((u) =>
      isAcceptableMediaUrlForStage('video', u),
    );
    const assetId =
      videoEl?.getAttribute('data-media-id') ??
      imgEl?.getAttribute('data-media-id') ??
      card.getAttribute('data-media-id') ??
      card.getAttribute('data-flow-asset-id') ??
      card.getAttribute('data-asset-id') ??
      card.getAttribute('data-id') ??
      undefined;
    const tileId = card.getAttribute('data-tile-id') ?? undefined;
    const hasDownloadControl = Boolean(
      queryFlowAnchor(doc, 'downloadButton', { root: card, visibleOnly: false }),
    );
    const hasRenderedMedia = Boolean(
      videoEl ||
        videoUrl ||
        thumbUrl ||
        hasDownloadControl ||
        card.hasAttribute('data-ready') ||
        isExplicitFlowVideoCard(card),
    );
    out.push({
      element: card,
      assetId,
      tileId,
      thumbUrl,
      videoUrl,
      hasRenderedMedia,
      busy: isFlowCardGeneratingOrBusy(card),
    });
  }
  return out;
}

function collectDocumentVideoUrls(doc: Document): string[] {
  const urls: string[] = [];
  const seen = new Set<string>();
  const add = (value: string | null | undefined): void => {
    const trimmed = value?.trim();
    if (trimmed && !seen.has(trimmed) && isAcceptableMediaUrlForStage('video', trimmed)) {
      seen.add(trimmed);
      urls.push(trimmed);
    }
  };
  for (const el of querySelectorAllDeep(doc, 'video')) {
    if (isInsideGcbUi(el) || el.closest(NON_GALLERY_CARD_ANCESTOR_SELECTOR)) continue;
    const vid = el as HTMLVideoElement;
    add(vid.currentSrc);
    add(vid.getAttribute('src'));
    for (const src of querySelectorAllDeep(vid, 'source[src]')) {
      add(src.getAttribute('src'));
    }
  }
  return urls;
}

const FLOW_VIDEO_DL_MENU_PREFER_RE =
  /\b(?:original(?:\s+size)?|720p|1080p|mp4|video|download\s+video|standard)\b|原片|原始|视频|下载视频/i;
const FLOW_VIDEO_DL_MENU_EXCLUDE_RE =
  /\b(?:gif|animated\s+gif|delete|remove|trash|cancel|close|share|copy|report|feedback|rename|favorite|like|dislike|upscale)\b|动图|删除|移除|取消|关闭|分享|复制|举报/i;

function findAndClickFlowDownloadSubmenuOption(
  doc: Document,
  stage: 'image' | 'video',
): boolean {
  const items = querySelectorAllDeep(
    doc,
    '.cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="option"], .cdk-overlay-pane button, .cdk-overlay-pane a[download], [role="menu"] [role="menuitem"], [role="menu"] button, flow-menu-item button',
  ).filter((el): el is HTMLElement => {
    if (!(el instanceof HTMLElement)) return false;
    if (isInsideGcbUi(el) || !isElementVisible(el)) return false;
    if (el instanceof HTMLButtonElement && el.disabled) return false;
    return true;
  });
  if (items.length === 0) return false;

  const scored: Array<{ el: HTMLElement; score: number }> = [];
  for (const el of items) {
    const label = `${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('title') ?? ''} ${el.textContent ?? ''}`
      .replace(/\s+/g, ' ')
      .trim();
    if (!label) continue;
    if (stage === 'video') {
      if (FLOW_VIDEO_DL_MENU_EXCLUDE_RE.test(label)) continue;
      let score = 0;
      if (/\boriginal(?:\s+size)?\b|原片|原始/i.test(label)) score += 30;
      if (/\b720p\b/i.test(label)) score += 20;
      if (/\bmp4\b/i.test(label)) score += 15;
      if (FLOW_VIDEO_DL_MENU_PREFER_RE.test(label)) score += 10;
      if (el.matches('a[download]')) score += 10;
      if (score > 0) scored.push({ el, score });
    } else if (/\b(?:original|png|jpg|jpeg|webp|download|1k|2k)\b|原图|下载/i.test(label)) {
      if (FLOW_VIDEO_DL_MENU_EXCLUDE_RE.test(label)) continue;
      scored.push({ el, score: /original|原图/i.test(label) ? 20 : 10 });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  const winner = scored[0]?.el;
  if (!winner) return false;
  winner.click();
  return true;
}

function findBestFlowDownloadSubmenuOption(
  doc: Document,
  stage: 'image' | 'video',
): HTMLElement | null {
  const items = querySelectorAllDeep(
    doc,
    '.cdk-overlay-pane [role="menuitem"], .cdk-overlay-pane [role="option"], .cdk-overlay-pane button, .cdk-overlay-pane a[download], [role="menu"] [role="menuitem"], [role="menu"] button, flow-menu-item button',
  ).filter((el): el is HTMLElement => {
    if (!(el instanceof HTMLElement)) return false;
    if (isInsideGcbUi(el) || !isElementVisible(el)) return false;
    if (el instanceof HTMLButtonElement && el.disabled) return false;
    return true;
  });
  if (items.length === 0) return null;

  const scored: Array<{ el: HTMLElement; score: number }> = [];
  for (const el of items) {
    const label = `${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('title') ?? ''} ${el.textContent ?? ''}`
      .replace(/\s+/g, ' ')
      .trim();
    if (!label) continue;
    if (stage === 'video') {
      if (FLOW_VIDEO_DL_MENU_EXCLUDE_RE.test(label)) continue;
      let score = 0;
      if (/\boriginal(?:\s+size)?\b|原片|原始/i.test(label)) score += 30;
      if (/\b720p\b/i.test(label)) score += 20;
      if (/\b1080p\b/i.test(label)) score += 18;
      if (/\bmp4\b/i.test(label)) score += 15;
      if (FLOW_VIDEO_DL_MENU_PREFER_RE.test(label)) score += 10;
      if (el.matches('a[download]')) score += 10;
      if (score > 0) scored.push({ el, score });
    } else if (/\b(?:original|png|jpg|jpeg|webp|download|1k|2k)\b|原图|下载/i.test(label)) {
      if (FLOW_VIDEO_DL_MENU_EXCLUDE_RE.test(label)) continue;
      scored.push({ el, score: /original|原图/i.test(label) ? 20 : 10 });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.el ?? null;
}

function findFlowOverlayDownloadButton(doc: Document): HTMLElement | null {
  const overlayContainers = querySelectorAllDeep(
    doc,
    '.cdk-overlay-pane, [role="dialog"], flow-media-viewer, flow-asset-viewer, flow-video-viewer, flow-lightbox',
  ).filter((el) => !isInsideGcbUi(el) && isElementVisible(el));
  for (const container of overlayContainers) {
    const dl = queryFlowAnchor(doc, 'downloadButton', { root: container, visibleOnly: true });
    if (dl) return dl.element;
  }
  return null;
}

function dispatchHoverRevealEvents(target: HTMLElement): void {
  const rect = typeof target.getBoundingClientRect === 'function' ? target.getBoundingClientRect() : null;
  const cx = rect && rect.width > 0 ? rect.left + rect.width / 2 : 0;
  const cy = rect && rect.height > 0 ? rect.top + rect.height / 2 : 0;
  const init: MouseEventInit = { bubbles: true, cancelable: true, composed: true, clientX: cx, clientY: cy };
  if (typeof PointerEvent === 'function') {
    target.dispatchEvent(new PointerEvent('pointerover', { ...init, pointerType: 'mouse' }));
    target.dispatchEvent(new PointerEvent('pointerenter', { ...init, bubbles: false, pointerType: 'mouse' }));
  }
  target.dispatchEvent(new MouseEvent('mouseover', init));
  target.dispatchEvent(new MouseEvent('mouseenter', { ...init, bubbles: false }));
}

function findSafeVideoCardActivationTarget(card: HTMLElement): HTMLElement {
  const playBtn = firstDeepMatch<HTMLElement>(
    card,
    'button[aria-label*="Play" i], button[title*="Play" i], [data-testid*="play" i]',
  );
  if (playBtn && !isInsideGcbUi(playBtn) && isElementVisible(playBtn)) {
    return playBtn;
  }
  const mediaImg = firstDeepMatch<HTMLElement>(card, 'img[src]');
  if (mediaImg && !isInsideGcbUi(mediaImg) && isElementVisible(mediaImg)) {
    return mediaImg;
  }
  return card;
}

/**
 * Executes a single `flow.exec_shot` command end-to-end inside Flow's Isolated World.
 */
export async function executeFlowShotInPage(
  doc: Document,
  locationHref: string,
  cmd: ExecShotCommand,
  deps?: FlowControllerDeps,
): Promise<{
  status: 'submitted_and_triggered' | 'dry_run_ok' | 'paused_needs_human';
  discoveredAssetIds: string[];
  savedSilentlyCount?: number;
}> {
  const emit = (ev: FlowExtensionEvent): void => {
    deps?.onEvent?.(ev);
  };

  // 0. Guard empty / whitespace-only prompt BEFORE touching Flow DOM or spending credits
  if (typeof cmd.composedPrompt !== 'string' || cmd.composedPrompt.trim().length === 0) {
    emit({
      type: 'flow.paused_needs_human',
      requestId: cmd.requestId,
      reason: 'SELECTOR_BROKEN',
      detail: `Refusing to submit empty prompt for Flow shot #${cmd.shotId} (composedPrompt is empty).`,
    });
    return { status: 'paused_needs_human', discoveredAssetIds: [] };
  }

  // 1. Zero-credit pre-flight safety & selector gate (waits briefly if Flow SPA is still hydrating)
  const initialDocHref = doc.location?.href;
  let preflight = await waitForFlowPageReady(
    doc,
    () =>
      doc.location?.href && doc.location.href !== initialDocHref
        ? doc.location.href
        : locationHref,
    {
      autoDisableAgentMode: true,
      timeoutMs: deps?.hydrationTimeoutMs ?? DEFAULT_PREFLIGHT_HYDRATION_TIMEOUT_MS,
      pollIntervalMs: deps?.pollIntervalMs,
    },
  );
  if (preflight.captchaDetected) {
    emit({
      type: 'flow.paused_needs_human',
      requestId: cmd.requestId,
      reason: 'CAPTCHA_DETECTED',
      detail:
        preflight.captchaDetail ||
        'Detected visible human verification / reCAPTCHA challenge on Google Flow.',
    });
    return { status: 'paused_needs_human', discoveredAssetIds: [] };
  }
  if (!preflight.authenticated) {
    emit({
      type: 'flow.paused_needs_human',
      requestId: cmd.requestId,
      reason: 'AUTH_REQUIRED',
      detail: `Google Flow session is not authenticated (route: ${preflight.activeRoute}).`,
    });
    return { status: 'paused_needs_human', discoveredAssetIds: [] };
  }
  if (preflight.creditsRemaining !== undefined && preflight.creditsRemaining <= 0 && !cmd.dryRun) {
    emit({
      type: 'flow.paused_needs_human',
      requestId: cmd.requestId,
      reason: 'QUOTA_EXHAUSTED',
      detail: 'Google Flow AI credits remaining is 0.',
    });
    return { status: 'paused_needs_human', discoveredAssetIds: [] };
  }

  // Flow's current direct project canvas can render the media gallery without a composer.
  // Open its visible `New chat` surface before enforcing the required prompt/generate anchors.
  // This keeps the operation fully automatic while avoiding blind selector guesses.
  if (preflight.brokenAnchors.length > 0) {
    const openedComposer = await ensureFlowComposerReady(doc, deps, {
      pollIntervalMs: deps?.pollIntervalMs,
      timeoutMs: deps?.hydrationTimeoutMs ?? DEFAULT_PREFLIGHT_HYDRATION_TIMEOUT_MS,
    });
    if (openedComposer) {
      preflight = await waitForFlowPageReady(
        doc,
        () =>
          doc.location?.href && doc.location.href !== initialDocHref
            ? doc.location.href
            : locationHref,
        {
          autoDisableAgentMode: true,
          timeoutMs: deps?.hydrationTimeoutMs ?? DEFAULT_PREFLIGHT_HYDRATION_TIMEOUT_MS,
          pollIntervalMs: deps?.pollIntervalMs,
        },
      );
    }
  }
  if (preflight.brokenAnchors.length > 0) {
    emit({
      type: 'flow.paused_needs_human',
      requestId: cmd.requestId,
      reason: 'SELECTOR_BROKEN',
      detail: `Required Flow DOM anchors missing: ${preflight.brokenAnchors.join(', ')}`,
    });
    return { status: 'paused_needs_human', discoveredAssetIds: [] };
  }

  // 1b. Auto-enter Direct Studio Media Grid (`/project/<id>`, non-chat) when running a real shot
  //     from `/` homepage, `/projects`, or `/project/<id>/chat/...` using Flow's normal navigation buttons.
  let activeRoute = preflight.activeRoute;
  if (!cmd.dryRun && !/\/chat(?:\/|$)/i.test(preflight.activeRoute)) {
    const navigatedRoute = await ensureDirectStudioCanvasRoute(doc, activeRoute, {
      pollIntervalMs: deps?.pollIntervalMs,
      deps,
    });
    if (navigatedRoute !== activeRoute) {
      activeRoute = navigatedRoute;
      await waitForFlowPageReady(
        doc,
        () =>
          doc.location?.href && doc.location.href !== initialDocHref
            ? doc.location.href
            : locationHref,
        {
          autoDisableAgentMode: true,
          timeoutMs: deps?.hydrationTimeoutMs ?? DEFAULT_PREFLIGHT_HYDRATION_TIMEOUT_MS,
          pollIntervalMs: deps?.pollIntervalMs,
        },
      );
    }
  }

  // 2. Switch generation mode & apply model / aspect ratio / output count
  await switchFlowGenerationMode(doc, cmd.mode);
  await applyFlowGenerationOptions(doc, {
    model: cmd.model,
    aspectRatio: cmd.aspectRatio,
    outputCount: cmd.outputCount,
  });

  // 3. Reference frame / ingredient injection (Shortcut 1: in-project start_frame card -> Fallback 2: loopback stream)
  // Reusing an in-project card satisfies `start_frame` only; `ingredient` (e.g. character sheet) and `end_frame`
  // tickets must STILL be uploaded via loopback so character refs are never silently skipped.
  const reusedAssets = trySelectInProjectAssets(doc, cmd.inProjectAssetIds ?? []);
  const uploadedAssets: string[] = [];

  const ticketsToUpload = (cmd.loopbackAssetTickets ?? []).filter((ticket) => {
    if (ticket.role === 'start_frame' && reusedAssets.length > 0) {
      return false;
    }
    return true;
  });

  const requiresStartFrameUpload = ticketsToUpload.some((t) => t.role === 'start_frame');
  if (ticketsToUpload.length > 0) {
    const fetcher = deps?.fetchLoopbackAsset ?? defaultFetchLoopbackAsset;
    const files: File[] = [];
    for (const ticket of ticketsToUpload) {
      const file = await fetcher(ticket);
      files.push(file);
      uploadedAssets.push(ticket.filename);
    }
    const attachRes = await attachFilesToFlowUploadSlotWithVerification(doc, files);
    if (cmd.stage === 'video' && requiresStartFrameUpload && !attachRes.verified) {
      emit({
        type: 'flow.paused_needs_human',
        requestId: cmd.requestId,
        reason: 'START_FRAME_ATTACH_FAILED',
        detail: `Approved start frame (${ticketsToUpload
          .filter((t) => t.role === 'start_frame')
          .map((t) => t.filename)
          .join(', ')}) could not be verified as attached in Google Flow composer (${attachRes.detail}). Refusing to submit unanchored text-to-video for shot #${cmd.shotId}.`,
      });
      return { status: 'paused_needs_human', discoveredAssetIds: [] };
    }
  }

  // 4. Write composed prompt into Flow input under host composer send-lock protection
  const releaseSendLock = acquireHostComposerSendLock(doc, {
    findComposer: (d) => queryFlowAnchor(d, 'promptInput')?.element ?? null,
  });
  let readyGenButton: HTMLButtonElement | null = null;
  let matchedGenSelector: string | undefined;
  let finalWriteMethod: FlowPromptWriteMethod = 'paste';
  let trustedInputError: string | null = null;
  try {
    const initialPromptEl = queryFlowAnchor(doc, 'promptInput')?.element ?? null;
    const initialDraft = initialPromptEl ? readComposerInputText(initialPromptEl) : '';
    const hadInteractableButtonBeforeWrite = Boolean(
      findFlowGenerateButtonCandidate(doc, initialPromptEl).enabledButton,
    );
    const alreadyPopulated =
      initialDraft.length > 0 && isSamePayloadText(initialDraft, cmd.composedPrompt);

    let initialWriteMethod: FlowPromptWriteMethod;
    if (alreadyPopulated && hadInteractableButtonBeforeWrite && initialPromptEl) {
      // Preserve an already-synced composer state (e.g. immediately after a dryRun on the exact same shot)
      // instead of destructively re-pasting and racing with Angular/ProseMirror before the click.
      initialWriteMethod = 'existing';
      runWithTemporaryHostFocus(doc, () =>
        runAllowingProgrammaticComposerWrite(doc, () => {
          initialPromptEl.focus();
        }),
      );
    } else {
      const writeRes = writeFlowPromptWithMethod(doc, cmd.composedPrompt);
      initialWriteMethod = writeRes.method;
    }
    await waitForFlowUploadSettle(doc);
    if (initialWriteMethod !== 'existing' && hadInteractableButtonBeforeWrite) {
      await sleep(Math.min(120, Math.max(20, (deps?.pollIntervalMs ?? 50) * 2)));
    }

    const readyRes = await waitForFlowGenerateButtonReady(
      doc,
      cmd.composedPrompt,
      initialWriteMethod,
      {
        timeoutMs: deps?.generateReadyTimeoutMs,
        pollIntervalMs: deps?.pollIntervalMs,
      },
    );
    readyGenButton = readyRes.button;
    matchedGenSelector = readyRes.matchedSelector;
    finalWriteMethod = readyRes.writeMethod;
    if (!readyGenButton && deps?.dispatchTrustedInput) {
      const livePromptEl = queryFlowAnchor(doc, 'promptInput')?.element ?? null;
      if (livePromptEl && livePromptEl.isConnected) {
        // Release host composer send lock before dispatching genuine isTrusted keyboard events via CDP
        releaseSendLock();
        livePromptEl.scrollIntoView?.({ block: 'center', inline: 'center' });
        const pRect = livePromptEl.getBoundingClientRect?.();
        const promptCoords =
          pRect && pRect.width > 0 && pRect.height > 0
            ? { promptX: pRect.left + pRect.width / 2, promptY: pRect.top + pRect.height / 2 }
            : {};
        const nudgeRes = await withTrustedTargetMarkers({ promptEl: livePromptEl }, ({ promptMarker }) =>
          deps
            .dispatchTrustedInput!({
              action: 'nudge_prompt',
              ...promptCoords,
              ...(promptMarker ? { promptMarker } : {}),
            })
            .catch((err) => ({
              ok: false as const,
              error: err instanceof Error ? err.message : 'trusted nudge failed',
            })),
        );
        if (nudgeRes.ok) {
          const afterNudge = await waitForFlowGenerateButtonReady(
            doc,
            cmd.composedPrompt,
            finalWriteMethod,
            {
              timeoutMs: Math.min(1_200, deps?.generateReadyTimeoutMs ?? DEFAULT_GENERATE_READY_TIMEOUT_MS),
              pollIntervalMs: deps?.pollIntervalMs,
            },
          );
          readyGenButton = afterNudge.button;
          if (afterNudge.matchedSelector) matchedGenSelector = afterNudge.matchedSelector;
          finalWriteMethod = afterNudge.writeMethod;
        } else if (nudgeRes.error) {
          trustedInputError = nudgeRes.error;
        }
      }
    }
    if (!readyGenButton) {
      const livePromptEl = queryFlowAnchor(doc, 'promptInput')?.element;
      const livePromptLen = livePromptEl ? readComposerInputText(livePromptEl).length : 0;
      const btn = readyRes.lastSeenButton;
      const diag = [
        `route=${preflight.activeRoute}`,
        `writeMethod=${readyRes.writeMethod}`,
        formatFlowButtonDiag(btn),
        ...(readyRes.matchedSelector ? [`selector=${readyRes.matchedSelector}`] : []),
        `promptLen=${livePromptLen}`,
      ].join(', ');
      emit({
        type: 'flow.paused_needs_human',
        requestId: cmd.requestId,
        reason: 'SELECTOR_BROKEN',
        detail: `Flow generate button is missing or remained disabled after prompt entry (${diag}).`,
      });
      return { status: 'paused_needs_human', discoveredAssetIds: [] };
    }

    // 5. Zero-credit dryRun short-circuit
    if (cmd.dryRun) {
      emit({
        type: 'flow.shot_submitted',
        requestId: cmd.requestId,
        shotId: cmd.shotId,
        dryRun: true,
        reusedInProjectAssets: reusedAssets,
        uploadedLoopbackAssets: uploadedAssets,
      });
      return { status: 'dry_run_ok', discoveredAssetIds: [] };
    }
  } finally {
    releaseSendLock();
  }

  // 6. Snapshot baseline gallery cards (by element reference AND assetId/mediaUrl so React re-mounts
  //    never misclassify pre-existing cards as new outputs), trigger Generate with post-click confirmation
  //    and multi-strategy fallback (pointer+click -> form.requestSubmit -> Enter -> resync+click),
  //    and correlate RPC + DOM without blindly hanging 150s when a click is ignored.
  const baselineDescriptors = collectReadyAssetCards(doc, cmd.stage);
  const baselineCards = new Set(baselineDescriptors.map((c) => c.element));
  const baselineKeys = new Set<string>();
  for (const c of baselineDescriptors) {
    if (c.assetId) baselineKeys.add(`id:${c.assetId}`);
    if (c.mediaUrl) baselineKeys.add(`url:${c.mediaUrl}`);
  }
  const baselineAllTiles = collectAllGalleryTiles(doc);
  const baselineAllTileElements = new Set<HTMLElement>(baselineAllTiles.map((t) => t.element));
  const baselineAllTileKeys = new Set<string>();
  for (const t of baselineAllTiles) {
    if (t.assetId) baselineAllTileKeys.add(`id:${t.assetId}`);
    if (t.tileId) baselineAllTileKeys.add(`tile:${t.tileId}`);
    if (t.thumbUrl) baselineAllTileKeys.add(`thumb:${t.thumbUrl}`);
    if (t.videoUrl) baselineAllTileKeys.add(`url:${t.videoUrl}`);
  }
  const baselineDocVideoUrls = new Set<string>(collectDocumentVideoUrls(doc));
  const baselineVisibleDownloadButtons = new Set<Element>(
    queryAllFlowAnchors(doc, 'downloadButton', { visibleOnly: true }),
  );
  const beforeClickHref = doc.location?.href ?? '';
  const baselineBusyCount = countFlowBusyIndicators(doc);
  const baselineTileCount = countFlowGalleryTiles(doc);
  const baselineEmptyPromptAlerts = countFlowEmptyPromptAlerts(doc);
  const preClickPromptEl = queryFlowAnchor(doc, 'promptInput')?.element ?? null;
  const promptLenBefore = preClickPromptEl ? readComposerInputText(preClickPromptEl).length : 0;

  if (promptLenBefore === 0) {
    emit({
      type: 'flow.paused_needs_human',
      requestId: cmd.requestId,
      reason: 'SELECTOR_BROKEN',
      detail: `Flow prompt composer is empty before submit for shot #${cmd.shotId} (writeMethod=${finalWriteMethod}); refusing to click Generate with an empty prompt.`,
    });
    return { status: 'paused_needs_human', discoveredAssetIds: [] };
  }

  const pollMs = deps?.pollIntervalMs ?? 250;
  const confirmStepTimeoutMs = Math.max(
    40,
    deps?.submitConfirmTimeoutMs ?? DEFAULT_SUBMIT_CONFIRM_TIMEOUT_MS,
  );
  const trustedConfirmTimeoutMs =
    deps?.submitConfirmTimeoutMs !== undefined
      ? confirmStepTimeoutMs
      : Math.max(confirmStepTimeoutMs, DEFAULT_TRUSTED_SUBMIT_CONFIRM_TIMEOUT_MS);
  const submitStartedAt = Date.now();

  let rpcBatchId: string | undefined;
  let rpcStartedCount = 0;
  let confirmedRpcStartedCount = 0;
  let confirmedRpcEventCount = 0;
  let totalNetEventsSeen = 0;
  const seenRpcEndpoints: string[] = [];
  const netDiscoveredMediaUrls: string[] = [];
  const netDiscoveredAssetIds: string[] = [];
  const processedNetEvents = new WeakSet<FlowNetHookEvent>();

  const ingestNetEvents = (
    events: FlowNetHookEvent[],
  ): { paused: true } | { paused: false } => {
    for (const ev of events) {
      if (processedNetEvents.has(ev)) continue;
      processedNetEvents.add(ev);
      totalNetEventsSeen += 1;
      if (ev.endpoint && seenRpcEndpoints.length < 5 && !seenRpcEndpoints.includes(ev.endpoint)) {
        seenRpcEndpoints.push(ev.endpoint);
      }
      if (ev.kind === 'rpc_request_started') {
        rpcStartedCount += 1;
        if (isHighConfidenceGenerationRpcEndpoint(ev.endpoint)) {
          confirmedRpcStartedCount += 1;
        }
      }
      const isHighConfidenceEndpoint = isHighConfidenceGenerationRpcEndpoint(ev.endpoint);
      const hasNewStageMediaUrl = Boolean(
        ev.mediaUrls?.some(
          (u) =>
            isAcceptableMediaUrlForStage(cmd.stage, u) &&
            !baselineKeys.has(`url:${u}`) &&
            !baselineDocVideoUrls.has(u) &&
            !netDiscoveredMediaUrls.includes(u),
        ),
      );
      if (ev.rpcBatchId && !rpcBatchId) rpcBatchId = ev.rpcBatchId;
      if (
        (isHighConfidenceEndpoint &&
          (ev.kind === 'generation_completed' ||
            (ev.kind === 'rpc_submitted' && Boolean(ev.rpcBatchId)))) ||
        (ev.kind === 'generation_completed' && hasNewStageMediaUrl)
      ) {
        confirmedRpcEventCount += 1;
      }
      if (ev.kind === 'rate_limited' || ev.status === 429) {
        emit({
          type: 'flow.paused_needs_human',
          requestId: cmd.requestId,
          reason: 'RATE_LIMITED_429',
          detail: ev.errorDetail || `Flow RPC returned HTTP 429 on ${ev.endpoint}`,
        });
        return { paused: true };
      }
      if (ev.kind === 'quota_exhausted') {
        emit({
          type: 'flow.paused_needs_human',
          requestId: cmd.requestId,
          reason: 'QUOTA_EXHAUSTED',
          detail: ev.errorDetail || 'Flow RPC reported insufficient AI credits / quota exhausted.',
        });
        return { paused: true };
      }
      if (ev.kind === 'auth_expired' || ev.status === 401 || ev.status === 403) {
        emit({
          type: 'flow.paused_needs_human',
          requestId: cmd.requestId,
          reason: 'AUTH_REQUIRED',
          detail: ev.errorDetail || `Flow RPC returned HTTP ${ev.status}`,
        });
        return { paused: true };
      }
      if (ev.mediaUrls) {
        for (const u of ev.mediaUrls) {
          if (
            isAcceptableMediaUrlForStage(cmd.stage, u) &&
            !netDiscoveredMediaUrls.includes(u)
          ) {
            netDiscoveredMediaUrls.push(u);
          }
        }
      }
      if (ev.inProjectAssetIds) {
        for (const id of ev.inProjectAssetIds) {
          if (!netDiscoveredAssetIds.includes(id)) netDiscoveredAssetIds.push(id);
        }
      }
    }
    return { paused: false };
  };

  type SubmitProbeResult =
    | { state: 'confirmed'; signal: string }
    | { state: 'paused' }
    | { state: 'pending' };

  const probeSubmissionAccepted = (clickedBtn: HTMLButtonElement): SubmitProbeResult => {
    const netEvents = deps?.drainNetEventsSince?.(submitStartedAt) ?? [];
    if (ingestNetEvents(netEvents).paused) {
      return { state: 'paused' };
    }
    if (confirmedRpcStartedCount > 0 || confirmedRpcEventCount > 0) {
      return {
        state: 'confirmed',
        signal: confirmedRpcStartedCount > 0 ? 'net_rpc_started' : 'net_rpc_event',
      };
    }

    const liveCaptcha = inspectFlowCaptcha(doc, doc.location?.href || locationHref);
    if (liveCaptcha.detected) {
      emit({
        type: 'flow.paused_needs_human',
        requestId: cmd.requestId,
        reason: 'CAPTCHA_DETECTED',
        detail: liveCaptcha.detail || 'Captcha challenge appeared when submitting Flow prompt.',
      });
      return { state: 'paused' };
    }

    if (beforeClickHref && doc.location?.href && doc.location.href !== beforeClickHref) {
      return { state: 'confirmed', signal: 'route_changed' };
    }

    const newCardsNow = collectReadyAssetCards(doc, cmd.stage).filter((c) => {
      if (baselineCards.has(c.element)) return false;
      if (c.assetId && baselineKeys.has(`id:${c.assetId}`)) return false;
      if (c.mediaUrl && baselineKeys.has(`url:${c.mediaUrl}`)) return false;
      return true;
    });
    if (newCardsNow.length > 0) {
      return { state: 'confirmed', signal: 'new_asset_card' };
    }

    if (countFlowGalleryTiles(doc) > baselineTileCount) {
      return { state: 'confirmed', signal: 'new_pending_tile' };
    }

    const livePrompt = queryFlowAnchor(doc, 'promptInput')?.element ?? null;
    if (!livePrompt) {
      return { state: 'confirmed', signal: 'prompt_unmounted' };
    }
    const liveDraft = readComposerInputText(livePrompt);
    if (
      promptLenBefore > 0 &&
      (liveDraft.length === 0 || !isWrittenFlowPromptAcceptable(liveDraft, cmd.composedPrompt))
    ) {
      return { state: 'confirmed', signal: 'prompt_cleared' };
    }

    if (!clickedBtn.isConnected) {
      return { state: 'confirmed', signal: 'button_unmounted' };
    }
    if (!isFlowGenerateButtonCandidateElement(clickedBtn)) {
      return { state: 'confirmed', signal: 'button_changed_to_stop' };
    }
    if (!isFlowGenerateButtonInteractable(clickedBtn)) {
      return { state: 'confirmed', signal: 'button_disabled' };
    }

    if (countFlowBusyIndicators(doc) > baselineBusyCount) {
      return { state: 'confirmed', signal: 'busy_indicator' };
    }

    return { state: 'pending' };
  };

  let sawEmptyPromptAlert = false;

  const waitForSubmitConfirmation = async (
    clickedBtn: HTMLButtonElement,
    windowMs: number,
    opts?: { breakOnEmptyPromptAlert?: boolean },
  ): Promise<SubmitProbeResult> => {
    await Promise.resolve();
    const immediate = probeSubmissionAccepted(clickedBtn);
    if (immediate.state !== 'pending') return immediate;

    const confirmStepMs = Math.max(10, Math.min(50, pollMs));
    const confirmDeadline = Date.now() + windowMs;
    while (Date.now() < confirmDeadline) {
      await sleep(Math.min(confirmStepMs, Math.max(1, confirmDeadline - Date.now())));
      const probe = probeSubmissionAccepted(clickedBtn);
      if (probe.state !== 'pending') return probe;
      if (
        opts?.breakOnEmptyPromptAlert &&
        countFlowEmptyPromptAlerts(doc) > baselineEmptyPromptAlerts
      ) {
        sawEmptyPromptAlert = true;
        return { state: 'pending' };
      }
    }
    const finalProbe = probeSubmissionAccepted(clickedBtn);
    if (
      finalProbe.state === 'pending' &&
      countFlowEmptyPromptAlerts(doc) > baselineEmptyPromptAlerts
    ) {
      sawEmptyPromptAlert = true;
    }
    return finalProbe;
  };

  // Single-submit & non-empty-prompt invariant checked right before EVERY attempt so a slow-confirming
  // earlier click can never race into a duplicate submission or fire on an already-cleared composer.
  const canDispatchAnotherSubmitAttempt = (btn: HTMLButtonElement): boolean => {
    if (submitResult.state !== 'pending') return false;
    const preProbe = probeSubmissionAccepted(btn);
    if (preProbe.state !== 'pending') {
      submitResult = preProbe;
      return false;
    }
    const livePrompt = queryFlowAnchor(doc, 'promptInput')?.element ?? null;
    const liveDraft = livePrompt ? readComposerInputText(livePrompt).trim() : '';
    if (liveDraft.length === 0) {
      if (promptLenBefore > 0) {
        submitResult = { state: 'confirmed', signal: 'prompt_cleared' };
      }
      return false;
    }
    return true;
  };

  const attemptsTried: string[] = [];
  let submitResult: SubmitProbeResult = { state: 'pending' };
  let activeBtn: HTMLButtonElement = readyGenButton;
  let trustedAttemptDispatched = false;

  // Attempt 1 (Preferred when chrome.debugger is available): Single genuine browser-level CDP click FIRST.
  // Avoids firing a synthetic pointer-click beforehand (preventing synthetic+CDP double-submit races).
  if (deps?.dispatchTrustedInput && canDispatchAnotherSubmitAttempt(activeBtn)) {
    const liveBtn = findFlowGenerateButtonCandidate(doc).enabledButton ?? activeBtn;
    if (liveBtn && liveBtn.isConnected) {
      activeBtn = liveBtn;
      activeBtn.scrollIntoView?.({ block: 'center', inline: 'center' });
      const bRect = activeBtn.getBoundingClientRect?.();
      if (bRect && bRect.width > 0 && bRect.height > 0) {
        const buttonX = bRect.left + bRect.width / 2;
        const buttonY = bRect.top + bRect.height / 2;
        attemptsTried.push('debugger-click');
        const clickRes: FlowTrustedInputResponseMessage = await withTrustedTargetMarkers(
          { buttonEl: activeBtn },
          ({ buttonMarker }) =>
            deps
              .dispatchTrustedInput!({
                action: 'click',
                buttonX,
                buttonY,
                ...(buttonMarker ? { buttonMarker } : {}),
              })
              .catch((err) => ({
                ok: false as const,
                error: err instanceof Error ? err.message : 'trusted click failed',
              })),
        );
        if (clickRes.ok || !clickRes.clickNotDispatched) {
          // A lost response can follow a successful click. Never infer rejection from silence.
          if (!clickRes.ok) trustedInputError = clickRes.error;
          trustedAttemptDispatched = true;
          submitResult = await waitForSubmitConfirmation(activeBtn, 2 * trustedConfirmTimeoutMs, {
            breakOnEmptyPromptAlert: true,
          });

          // If Flow accepted the click yet showed "Prompt must be provided" while DOM text is visibly present,
          // ProseMirror's internal EditorState was still empty -> commit real text via CDP Input.insertText + click ONCE.
          if (sawEmptyPromptAlert && canDispatchAnotherSubmitAttempt(activeBtn)) {
            const livePrompt = queryFlowAnchor(doc, 'promptInput')?.element ?? null;
            const pRect = livePrompt?.isConnected ? livePrompt.getBoundingClientRect?.() : undefined;
            const promptCoords =
              pRect && pRect.width > 0 && pRect.height > 0
                ? { promptX: pRect.left + pRect.width / 2, promptY: pRect.top + pRect.height / 2 }
                : {};
            const refreshedBtn = findFlowGenerateButtonCandidate(doc).enabledButton ?? activeBtn;
            refreshedBtn.scrollIntoView?.({ block: 'center', inline: 'center' });
            const rbRect = refreshedBtn.getBoundingClientRect?.();
            if (rbRect && rbRect.width > 0 && rbRect.height > 0) {
              activeBtn = refreshedBtn;
              attemptsTried.push('debugger-replace-click');
              const replaceRes = await withTrustedTargetMarkers(
                { promptEl: livePrompt, buttonEl: refreshedBtn },
                ({ promptMarker, buttonMarker }) =>
                  deps
                    .dispatchTrustedInput!({
                      action: 'replace_prompt_and_click',
                      ...promptCoords,
                      ...(promptMarker ? { promptMarker } : {}),
                      promptText: cmd.composedPrompt,
                      buttonX: rbRect.left + rbRect.width / 2,
                      buttonY: rbRect.top + rbRect.height / 2,
                      ...(buttonMarker ? { buttonMarker } : {}),
                    })
                    .catch((err) => ({
                      ok: false as const,
                      error: err instanceof Error ? err.message : 'trusted replace_prompt_and_click failed',
                    })),
              );
              if (replaceRes.ok) {
                submitResult = await waitForSubmitConfirmation(activeBtn, trustedConfirmTimeoutMs);
              } else if (replaceRes.error) {
                trustedInputError = replaceRes.error;
              }
            }
          }
        } else if (clickRes.error) {
          trustedInputError = clickRes.error;
        }
      }
    }
  }

  // Only legacy callers without the trusted-input channel use DOM fallback.
  // When attachment fails before dispatch, the content script can request a manual click.
  if (!deps?.dispatchTrustedInput) {
    // Attempt 1 (Synthetic): Full pointer + mouse + native click sequence on the located Generate button
    if (canDispatchAnotherSubmitAttempt(activeBtn)) {
      attemptsTried.push('pointer-click');
      dispatchFlowPointerAndClick(doc, activeBtn);
      submitResult = await waitForSubmitConfirmation(activeBtn, confirmStepTimeoutMs);
    }

    // Attempt 2: Native HTMLFormElement.requestSubmit() if the button belongs to a <form>
    if (canDispatchAnotherSubmitAttempt(activeBtn)) {
      const liveBtn = findFlowGenerateButtonCandidate(doc).enabledButton ?? activeBtn;
      if (liveBtn && liveBtn.isConnected && (liveBtn.form || liveBtn.closest('form'))) {
        activeBtn = liveBtn;
        attemptsTried.push('form-requestSubmit');
        dispatchFlowFormRequestSubmit(doc, activeBtn);
        submitResult = await waitForSubmitConfirmation(activeBtn, confirmStepTimeoutMs);
      }
    }

    // Attempt 3: ProseMirror / composer Enter keydown fallback
    if (canDispatchAnotherSubmitAttempt(activeBtn)) {
      const livePrompt = queryFlowAnchor(doc, 'promptInput')?.element;
      if (livePrompt && livePrompt.isConnected) {
        attemptsTried.push('enter-key');
        dispatchFlowEnterSubmit(doc, livePrompt);
        submitResult = await waitForSubmitConfirmation(activeBtn, confirmStepTimeoutMs);
      }
    }

    // Attempt 4: Re-sync composer editor state with an alternate write path, settle, then click once more
    if (canDispatchAnotherSubmitAttempt(activeBtn)) {
      const resyncPrompt = queryFlowAnchor(doc, 'promptInput')?.element;
      if (resyncPrompt && resyncPrompt.isConnected) {
        const releaseResyncLock = acquireHostComposerSendLock(doc, {
          findComposer: (d) => queryFlowAnchor(d, 'promptInput')?.element ?? null,
        });
        try {
          finalWriteMethod = writeFlowPromptWithMethod(doc, cmd.composedPrompt, {
            skipPaste: finalWriteMethod === 'paste',
          }).method;
        } finally {
          releaseResyncLock();
        }
        await sleep(Math.min(150, Math.max(25, pollMs)));
        const refreshed = await waitForFlowGenerateButtonReady(
          doc,
          cmd.composedPrompt,
          finalWriteMethod,
          {
            timeoutMs: Math.min(800, deps?.generateReadyTimeoutMs ?? DEFAULT_GENERATE_READY_TIMEOUT_MS),
            pollIntervalMs: deps?.pollIntervalMs,
          },
        );
        if (refreshed.button && canDispatchAnotherSubmitAttempt(refreshed.button)) {
          activeBtn = refreshed.button;
          if (refreshed.matchedSelector) matchedGenSelector = refreshed.matchedSelector;
          attemptsTried.push('resync-click');
          dispatchFlowPointerAndClick(doc, activeBtn);
          submitResult = await waitForSubmitConfirmation(activeBtn, confirmStepTimeoutMs);
        }
      }
    }
  }

  if (submitResult.state === 'pending' && trustedAttemptDispatched) {
    emit({
      type: 'flow.paused_needs_human',
      requestId: cmd.requestId,
      reason: 'SUBMISSION_UNCONFIRMED',
      detail: `Shot ${cmd.shotId} may already have been submitted. Check the Flow project and local files before retrying.${trustedInputError ? ` Input error: ${trustedInputError}` : ''}`,
    });
    return { status: 'paused_needs_human', discoveredAssetIds: [] };
  }

  if (submitResult.state === 'pending' && (deps?.humanClickHandoffTimeoutMs ?? 0) > 0) {
    const handoffMs = deps!.humanClickHandoffTimeoutMs!;
    const currentRoute = getLiveFlowPathname(doc, activeRoute);
    const creditLabelText = (doc.querySelector('flow-credit-cost-label')?.textContent ?? '').trim();
    const creditCostZero =
      /\b0\s*credits?\b/i.test(creditLabelText) ||
      currentRoute === '/' ||
      /\/chat(?:\/|$)/i.test(currentRoute);
    let sawTrustedUserTrigger = false;
    let trustedTriggerAt = 0;
    let rpcCountAtTrustedTrigger = rpcStartedCount;
    const markTrustedUserTrigger = (): void => {
      const pendingNet = deps?.drainNetEventsSince?.(submitStartedAt) ?? [];
      ingestNetEvents(pendingNet);
      sawTrustedUserTrigger = true;
      trustedTriggerAt = Date.now();
      rpcCountAtTrustedTrigger = rpcStartedCount;
    };
    const onTrustedClick = (evt: Event): void => {
      if (!evt.isTrusted) return;
      const target = evt.target as Element | null;
      if (!target) return;
      if (target === activeBtn || activeBtn.contains(target) || Boolean(target.closest('button.generate-icon-button, button[aria-label="Start generation" i], button[type="submit"]'))) {
        markTrustedUserTrigger();
      }
    };
    const onTrustedKeydown = (evt: Event): void => {
      const ke = evt as KeyboardEvent;
      if (!ke.isTrusted || ke.key !== 'Enter' || ke.shiftKey || ke.isComposing) return;
      const promptEl = queryFlowAnchor(doc, 'promptInput')?.element;
      const target = ke.target as Element | null;
      if (promptEl && target && (target === promptEl || promptEl.contains(target))) {
        markTrustedUserTrigger();
      }
    };
    doc.addEventListener('click', onTrustedClick, true);
    doc.addEventListener('keydown', onTrustedKeydown, true);
    deps?.onAwaitingHumanClick?.({
      shotId: cmd.shotId,
      route: currentRoute,
      creditCostZero,
      button: activeBtn,
    });
    try {
      const handoffDeadline = Date.now() + handoffMs;
      const handoffStepMs = Math.max(40, Math.min(120, pollMs));
      while (Date.now() < handoffDeadline) {
        if (deps?.shouldAbort?.()) {
          return { status: 'paused_needs_human', discoveredAssetIds: [] };
        }
        await sleep(Math.min(handoffStepMs, Math.max(1, handoffDeadline - Date.now())));
        const handoffProbe = probeSubmissionAccepted(activeBtn);
        if (handoffProbe.state !== 'pending') {
          submitResult = handoffProbe;
          if (handoffProbe.state === 'confirmed') {
            deps?.onHumanClickCaptured?.(handoffProbe.signal);
          }
          break;
        }
        // If the user physically clicked Generate (or pressed Enter) and a new Flow RPC started
        // right afterwards (e.g. Flow's `batchexecute` endpoint), treat that as confirmed handoff.
        if (sawTrustedUserTrigger && rpcStartedCount > rpcCountAtTrustedTrigger) {
          submitResult = { state: 'confirmed', signal: 'trusted_click_rpc' };
          deps?.onHumanClickCaptured?.('trusted_click_rpc');
          break;
        }
        if (sawTrustedUserTrigger && trustedTriggerAt > 0 && Date.now() - trustedTriggerAt >= 400) {
          const postClickProbe = probeSubmissionAccepted(activeBtn);
          if (postClickProbe.state !== 'pending') {
            submitResult = postClickProbe;
            if (postClickProbe.state === 'confirmed') {
              deps?.onHumanClickCaptured?.(postClickProbe.signal);
            }
            break;
          }
        }
      }
    } finally {
      doc.removeEventListener('click', onTrustedClick, true);
      doc.removeEventListener('keydown', onTrustedKeydown, true);
    }
  }

  if (submitResult.state === 'paused') {
    return { status: 'paused_needs_human', discoveredAssetIds: [] };
  }

  if (submitResult.state !== 'confirmed') {
    const livePromptEl = queryFlowAnchor(doc, 'promptInput')?.element ?? null;
    const promptLenAfter = livePromptEl ? readComposerInputText(livePromptEl).length : 0;
    const liveRoute = getLiveFlowPathname(doc, activeRoute);
    const isDirectProjectRoute =
      /\/project\/[^/]+/i.test(liveRoute) && !/\/chat(?:\/|$)/i.test(liveRoute);
    const diag = [
      `route=${liveRoute}`,
      ...(matchedGenSelector ? [`selector=${matchedGenSelector}`] : []),
      formatFlowButtonDiag(activeBtn),
      `writeMethod=${finalWriteMethod}`,
      `promptLen=${promptLenBefore}->${promptLenAfter}`,
      `attempts=${attemptsTried.join(',')}`,
      ...(trustedInputError ? [`debuggerError=${trustedInputError}`] : []),
      ...(sawEmptyPromptAlert ? ['emptyPromptAlert=true'] : []),
      `netEvents=${totalNetEventsSeen}`,
    ].join(', ');
    const guidance = isDirectProjectRoute
      ? 'Google Flow enforces physical user clicks (event.isTrusted) on 0-credit generations (such as free/Ultra 0-credit image models). Click the Generate arrow directly in the Flow window, or switch to a credit-consuming model.'
      : 'Google Flow homepage/chat routes have creditCost=0 and enforce physical user clicks (event.isTrusted), and lack direct Studio model/ratio selectors. Open a Flow Direct Studio project canvas (/project/<id>, non-chat) first, or click the Generate arrow manually in the Flow window.';
    emit({
      type: 'flow.paused_needs_human',
      requestId: cmd.requestId,
      reason: 'TRUSTED_CLICK_REQUIRED',
      detail: `Flow rejected synthetic submit click (event.isTrusted required — no RPC started and prompt remained unchanged) (${diag}). ${guidance}`,
    });
    return { status: 'paused_needs_human', discoveredAssetIds: [] };
  }

  const confirmedSignal = submitResult.signal;

  emit({
    type: 'flow.shot_submitted',
    requestId: cmd.requestId,
    shotId: cmd.shotId,
    ...(rpcBatchId ? { rpcBatchId } : {}),
    reusedInProjectAssets: reusedAssets,
    uploadedLoopbackAssets: uploadedAssets,
  });

  // Helper: zero-popup silent save via `gcb-host` single-use loopback PUT upload ticket.
  // Never opens Chrome's "Save As" dialog even when "Ask where to save each file" is enabled.
  const rejectedNonStageUrls = new Set<string>();
  const trySilentLoopbackSave = async (
    variantIdx: number,
    mediaUrl: string | undefined,
    inProjectAssetId: string | undefined,
  ): Promise<{ ok: boolean; wrongMediaType?: boolean }> => {
    const ticket = cmd.outputUploadTickets?.[variantIdx];
    if (!ticket || !mediaUrl || !deps?.saveMediaToLoopback) {
      return { ok: false };
    }
    if (!isAcceptableMediaUrlForStage(cmd.stage, mediaUrl) || rejectedNonStageUrls.has(mediaUrl)) {
      return { ok: false, wrongMediaType: true };
    }
    try {
      let saveRes: {
        ok: boolean;
        savedRelPath?: string;
        error?: string;
        wrongMediaType?: boolean;
      };
      if (mediaUrl.startsWith('blob:')) {
        const blobResp = await fetch(mediaUrl);
        if (!blobResp.ok) return { ok: false };
        const mimeType = blobResp.headers.get('content-type') || undefined;
        if (cmd.stage === 'video' && mimeType && /^image\//i.test(mimeType.trim())) {
          rejectedNonStageUrls.add(mediaUrl);
          return { ok: false, wrongMediaType: true };
        }
        const buf = await blobResp.arrayBuffer();
        if (buf.byteLength === 0) return { ok: false };
        saveRes = await deps.saveMediaToLoopback({
          ticket,
          base64Data: arrayBufferToBase64InPage(buf),
          mimeType,
          inProjectAssetId,
        });
      } else {
        saveRes = await deps.saveMediaToLoopback({
          ticket,
          mediaUrl,
          inProjectAssetId,
        });
      }
      if (saveRes?.wrongMediaType) {
        rejectedNonStageUrls.add(mediaUrl);
        return { ok: false, wrongMediaType: true };
      }
      return { ok: Boolean(saveRes?.ok) };
    } catch {
      return { ok: false };
    }
  };

  // 7. Await expected outputs (`outputCount`) via dual DOM + MAIN-world RPC observation
  const timeoutMs =
    cmd.timeoutMs ?? (cmd.stage === 'video' ? DEFAULT_VIDEO_TIMEOUT_MS : DEFAULT_IMAGE_TIMEOUT_MS);
  const deadline = Date.now() + timeoutMs;
  const lazyVideoTileState = new WeakMap<
    HTMLElement,
    { firstSeenAt: number; hovered: boolean; clicked: boolean }
  >();
  let lastNewLazyVideoTileCount = 0;
  let activatedVideoDetailAt: number | null = null;
  let activatedVideoAssetIds: string[] = [];
  let videoDetailDownloadTriggered = false;
  const initialPath = getLiveFlowPathname(doc, preflight.activeRoute);

  const clickElementPreferTrusted = async (el: HTMLElement): Promise<void> => {
    el.scrollIntoView?.({ block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect?.();
    if (deps?.dispatchTrustedInput && rect && rect.width > 0 && rect.height > 0) {
      const res = await withTrustedTargetMarkers({ buttonEl: el }, ({ buttonMarker }) =>
        deps
          .dispatchTrustedInput!({
            action: 'click',
            buttonX: rect.left + rect.width / 2,
            buttonY: rect.top + rect.height / 2,
            ...(buttonMarker ? { buttonMarker } : {}),
          })
          .catch(() => ({ ok: false as const })),
      );
      if (res.ok) return;
    }
    el.click();
  };

  const isInViewportCandidate = (el: HTMLElement): boolean => {
    const rect = el.getBoundingClientRect?.();
    if (!rect || (rect.width === 0 && rect.height === 0)) return true;
    return rect.bottom > 0 && rect.right > 0;
  };

  const pickBestVisibleDetailDownloadButton = (): HTMLElement | null => {
    const overlayDl = findFlowOverlayDownloadButton(doc);
    if (overlayDl && isInViewportCandidate(overlayDl)) return overlayDl;
    const candidates = queryAllFlowAnchors(doc, 'downloadButton', { visibleOnly: true }).filter(
      (btn) => !baselineVisibleDownloadButtons.has(btn) && isInViewportCandidate(btn),
    );
    if (candidates.length === 0) return overlayDl;
    const detailMediaBtn = candidates.find((btn) =>
      /download\s+media|下载媒体/i.test(btn.getAttribute('aria-label') ?? ''),
    );
    return detailMediaBtn ?? candidates[0] ?? null;
  };

  const triggerDownloadButtonWithSubmenu = async (dlBtn: HTMLElement): Promise<boolean> => {
    const expectsMenu =
      dlBtn.classList.contains('mat-mdc-menu-trigger') ||
      Boolean(dlBtn.getAttribute('aria-haspopup'));
    const waitAndClickSubmenu = async (waitMs: number): Promise<boolean> => {
      const menuStepMs = Math.min(80, Math.max(20, pollMs));
      const menuDeadline = Date.now() + waitMs;
      while (Date.now() <= menuDeadline) {
        await sleep(menuStepMs);
        const submenuItem = findBestFlowDownloadSubmenuOption(doc, cmd.stage);
        if (submenuItem) {
          // Direct DOM click avoids chrome.debugger attach/detach viewport reflow closing Angular CDK overlays.
          submenuItem.click();
          return true;
        }
        if (!expectsMenu) break;
      }
      return findAndClickFlowDownloadSubmenuOption(doc, cmd.stage);
    };

    if (expectsMenu) {
      // Angular Material mat-menu triggers open reliably on direct click without debugger infobar reflow.
      dlBtn.click();
      const menuWaitMs = Math.min(1_200, Math.max(120, pollMs * 5));
      if (await waitAndClickSubmenu(menuWaitMs)) return true;
      // Fallback once with trusted click in case the page gated menu trigger on isTrusted.
      await clickElementPreferTrusted(dlBtn);
      return waitAndClickSubmenu(menuWaitMs);
    }

    await clickElementPreferTrusted(dlBtn);
    await waitAndClickSubmenu(Math.min(180, Math.max(30, pollMs)));
    return true;
  };

  while (Date.now() <= deadline) {
    if (deps?.shouldAbort?.()) {
      return { status: 'paused_needs_human', discoveredAssetIds: [] };
    }

    const midCaptcha = inspectFlowCaptcha(doc, doc.location?.href || locationHref);
    if (midCaptcha.detected) {
      emit({
        type: 'flow.paused_needs_human',
        requestId: cmd.requestId,
        reason: 'CAPTCHA_DETECTED',
        detail: midCaptcha.detail || 'Captcha challenge appeared during Flow generation.',
      });
      return { status: 'paused_needs_human', discoveredAssetIds: [] };
    }

    const events = deps?.drainNetEventsSince?.(submitStartedAt) ?? [];
    if (ingestNetEvents(events).paused) {
      return { status: 'paused_needs_human', discoveredAssetIds: [] };
    }

    const eligibleNetUrls = netDiscoveredMediaUrls.filter(
      (u) => isAcceptableMediaUrlForStage(cmd.stage, u) && !rejectedNonStageUrls.has(u),
    );

    const newCards = collectReadyAssetCards(doc, cmd.stage).filter((c) => {
      if (baselineCards.has(c.element)) return false;
      if (c.assetId && baselineKeys.has(`id:${c.assetId}`)) return false;
      if (c.mediaUrl && baselineKeys.has(`url:${c.mediaUrl}`)) return false;
      if (c.mediaUrl && rejectedNonStageUrls.has(c.mediaUrl)) return false;
      return true;
    });
    if (newCards.length >= cmd.outputCount) {
      const selected = newCards.slice(0, cmd.outputCount);
      const discoveredAssetIds: string[] = [];
      for (const card of selected) {
        if (card.assetId) discoveredAssetIds.push(card.assetId);
      }
      for (const netId of netDiscoveredAssetIds) {
        if (!discoveredAssetIds.includes(netId)) discoveredAssetIds.push(netId);
      }

      // Sync discovered asset IDs to background `FlowDownloadRouter` BEFORE fallback downloads
      if (discoveredAssetIds.length > 0 && deps?.onDiscoveredAssetIds) {
        await deps.onDiscoveredAssetIds(discoveredAssetIds);
      }

      let savedSilentlyCount = 0;
      let triggeredAny = 0;
      for (let idx = 0; idx < selected.length; idx += 1) {
        const card = selected[idx]!;
        const candidateUrl = card.mediaUrl ?? eligibleNetUrls[idx];
        const candidateAssetId = card.assetId ?? discoveredAssetIds[idx];
        const saveAttempt = await trySilentLoopbackSave(idx, candidateUrl, candidateAssetId);
        if (saveAttempt.ok) {
          savedSilentlyCount += 1;
          triggeredAny += 1;
          await sleep(40);
          continue;
        }
        const dlMatch = queryFlowAnchor(doc, 'downloadButton', {
          root: card.element,
          visibleOnly: false,
        });
        if (dlMatch) {
          await triggerDownloadButtonWithSubmenu(dlMatch.element);
          triggeredAny += 1;
        } else if (
          !saveAttempt.wrongMediaType &&
          candidateUrl &&
          isAcceptableMediaUrlForStage(cmd.stage, candidateUrl) &&
          deps?.triggerDirectUrlDownload
        ) {
          await deps.triggerDirectUrlDownload(candidateUrl);
          triggeredAny += 1;
        }
        await sleep(80);
      }

      if (triggeredAny >= cmd.outputCount) {
        return {
          status: 'submitted_and_triggered',
          discoveredAssetIds,
          savedSilentlyCount,
        };
      }
    }

    // Flow 2026 video gallery tiles (`.media-card[data-tile-id]`) often render only a poster `<img>`
    // until hovered or opened in preview/lightbox. Gently activate newly appeared, non-busy tiles
    // to reveal their `<video>` stream or Download action without misclassifying thumbnails as MP4.
    if (cmd.stage === 'video' && newCards.length < cmd.outputCount) {
      const newLazyTiles = collectAllGalleryTiles(doc).filter((t) => {
        if (t.busy || !t.hasRenderedMedia) return false;
        if (baselineAllTileElements.has(t.element)) return false;
        if (t.assetId && baselineAllTileKeys.has(`id:${t.assetId}`)) return false;
        if (t.tileId && baselineAllTileKeys.has(`tile:${t.tileId}`)) return false;
        if (t.thumbUrl && baselineAllTileKeys.has(`thumb:${t.thumbUrl}`)) return false;
        if (t.videoUrl && baselineAllTileKeys.has(`url:${t.videoUrl}`)) return false;
        return true;
      });
      lastNewLazyVideoTileCount = newLazyTiles.length;
      if (newLazyTiles.length >= cmd.outputCount) {
        const selectedTiles = newLazyTiles.slice(0, cmd.outputCount);
        const discoveredAssetIds: string[] = [];
        for (const tile of selectedTiles) {
          const id = tile.assetId ?? tile.tileId;
          if (id && !discoveredAssetIds.includes(id)) discoveredAssetIds.push(id);
        }
        for (const netId of netDiscoveredAssetIds) {
          if (!discoveredAssetIds.includes(netId)) discoveredAssetIds.push(netId);
        }
        let savedSilentlyCount = 0;
        let triggeredAny = 0;
        const clickGraceMs = Math.min(900, Math.max(45, pollMs * 3));
        for (let idx = 0; idx < selectedTiles.length; idx += 1) {
          const tile = selectedTiles[idx]!;
          let state = lazyVideoTileState.get(tile.element);
          if (!state) {
            state = { firstSeenAt: Date.now(), hovered: false, clicked: false };
            lazyVideoTileState.set(tile.element, state);
          }
          const tileAssetId = tile.assetId ?? tile.tileId ?? discoveredAssetIds[idx];

          // Phase 1: Hover to mount lazy `<video>` or hover-only Download button
          if (!state.hovered) {
            state.hovered = true;
            dispatchHoverRevealEvents(tile.element);
            const innerTarget = findSafeVideoCardActivationTarget(tile.element);
            if (innerTarget !== tile.element) {
              dispatchHoverRevealEvents(innerTarget);
            }
            await sleep(Math.min(180, Math.max(35, pollMs)));
          }

          const findRevealedVideoUrl = (): string | undefined => {
            const postEvents = deps?.drainNetEventsSince?.(submitStartedAt) ?? [];
            ingestNetEvents(postEvents);
            const cardUrl = collectCardMediaUrls(tile.element, 'video').find(
              (u) => isAcceptableMediaUrlForStage('video', u) && !rejectedNonStageUrls.has(u),
            );
            if (cardUrl) return cardUrl;
            const docVideoUrl = collectDocumentVideoUrls(doc).find(
              (u) => !baselineDocVideoUrls.has(u) && !rejectedNonStageUrls.has(u),
            );
            if (docVideoUrl) return docVideoUrl;
            return netDiscoveredMediaUrls.find(
              (u) => isAcceptableMediaUrlForStage('video', u) && !rejectedNonStageUrls.has(u),
            );
          };

          const findRevealedDownloadButton = (includeNewDocButtons: boolean): HTMLElement | null => {
            const cardDl = queryFlowAnchor(doc, 'downloadButton', {
              root: tile.element,
              visibleOnly: false,
            })?.element;
            if (cardDl) return cardDl;
            const overlayDl = findFlowOverlayDownloadButton(doc);
            if (overlayDl) return overlayDl;
            if (!includeNewDocButtons) return null;
            const docButtons = queryAllFlowAnchors(doc, 'downloadButton', { visibleOnly: true });
            const filtered = docButtons.filter((btn) => {
              if (baselineVisibleDownloadButtons.has(btn)) return false;
              if (!isInViewportCandidate(btn)) return false;
              if (Array.from(baselineAllTileElements).some((baseTile) => baseTile.contains(btn))) {
                return false;
              }
              return true;
            });
            const detailMediaBtn = filtered.find((btn) =>
              /download\s+media|下载媒体/i.test(btn.getAttribute('aria-label') ?? ''),
            );
            return detailMediaBtn ?? filtered[0] ?? null;
          };

          const hasSilentUploadChannel = Boolean(
            cmd.outputUploadTickets?.[idx] && deps?.saveMediaToLoopback,
          );
          let revealedUrl = findRevealedVideoUrl();
          let dlBtn = findRevealedDownloadButton(state.clicked);

          // Phase 2: After brief settle grace, click card to open video preview/lightbox or `/edit/<id>` detail page
          if (!revealedUrl && !dlBtn && !state.clicked && Date.now() - state.firstSeenAt >= clickGraceMs) {
            state.clicked = true;
            activatedVideoDetailAt = Date.now();
            activatedVideoAssetIds = [...discoveredAssetIds];
            const target = findSafeVideoCardActivationTarget(tile.element);
            await clickElementPreferTrusted(target);
            const settleDeadline = Date.now() + Math.min(1_500, Math.max(120, pollMs * 6));
            const settleStepMs = Math.min(100, Math.max(25, pollMs));
            let dlFirstSeenAt: number | null = null;
            while (Date.now() <= settleDeadline) {
              await sleep(settleStepMs);
              revealedUrl = findRevealedVideoUrl();
              dlBtn = findRevealedDownloadButton(true);
              if (revealedUrl) break;
              if (dlBtn && !hasSilentUploadChannel) {
                if (dlFirstSeenAt === null) dlFirstSeenAt = Date.now();
                if (Date.now() - dlFirstSeenAt >= Math.min(400, Math.max(40, pollMs * 2))) {
                  break;
                }
              }
            }
            const postClickPath = getLiveFlowPathname(doc, initialPath);
            const postEditIdMatch = postClickPath.match(/\/edit\/([^/?#]+)/i);
            if (postEditIdMatch?.[1]) {
              if (!discoveredAssetIds.includes(postEditIdMatch[1])) {
                discoveredAssetIds.unshift(postEditIdMatch[1]);
              }
              if (!activatedVideoAssetIds.includes(postEditIdMatch[1])) {
                activatedVideoAssetIds.unshift(postEditIdMatch[1]);
              }
            }
          }

          if (revealedUrl) {
            if (discoveredAssetIds.length > 0 && deps?.onDiscoveredAssetIds) {
              await deps.onDiscoveredAssetIds(discoveredAssetIds);
            }
            const saveAttempt = await trySilentLoopbackSave(idx, revealedUrl, tileAssetId);
            if (saveAttempt.ok) {
              savedSilentlyCount += 1;
              triggeredAny += 1;
              await sleep(40);
              continue;
            }
            if (!saveAttempt.wrongMediaType && deps?.triggerDirectUrlDownload && !dlBtn) {
              await deps.triggerDirectUrlDownload(revealedUrl);
              triggeredAny += 1;
              await sleep(80);
              continue;
            }
          }
          // When silent loopback upload is available and we just opened the detail view, give `<video>`
          // enough grace in the main edit-detail branch to mount its signed MP4 URL before falling back
          // to the UI Download menu (which can lag or lose focus in Angular overlays).
          const deferMenuForSilentVideoMount =
            hasSilentUploadChannel &&
            activatedVideoDetailAt !== null &&
            Date.now() - activatedVideoDetailAt < Math.min(10_000, Math.max(120, pollMs * 40));
          if (dlBtn && !deferMenuForSilentVideoMount) {
            if (discoveredAssetIds.length > 0 && deps?.onDiscoveredAssetIds) {
              await deps.onDiscoveredAssetIds(discoveredAssetIds);
            }
            const menuTriggered = await triggerDownloadButtonWithSubmenu(dlBtn);
            if (menuTriggered) {
              triggeredAny += 1;
            }
            await sleep(80);
          }
        }
        if (triggeredAny >= cmd.outputCount) {
          return {
            status: 'submitted_and_triggered',
            discoveredAssetIds,
            savedSilentlyCount,
          };
        }
      }
    }

    // Flow 2026 clicking a generated video tile navigates the Angular SPA to `/project/<id>/edit/<mediaId>`,
    // unmounting the gallery `.media-card` tiles completely. Keep extracting `<video src>` or clicking the
    // detail page's `Download media` menu button even after gallery tiles disappear.
    const livePathNow = getLiveFlowPathname(doc, initialPath);
    const inEditDetailRoute =
      /\/project\/[^/]+\/edit(?:\/|$)/i.test(livePathNow) &&
      livePathNow !== initialPath;
    if (cmd.stage === 'video' && (activatedVideoDetailAt !== null || inEditDetailRoute)) {
      if (activatedVideoDetailAt === null) {
        activatedVideoDetailAt = Date.now();
      }
      const detailEditIdMatch = livePathNow.match(/\/edit\/([^/?#]+)/i);
      const mergedDetailAssetIds = [...activatedVideoAssetIds];
      if (detailEditIdMatch?.[1] && !mergedDetailAssetIds.includes(detailEditIdMatch[1])) {
        mergedDetailAssetIds.unshift(detailEditIdMatch[1]);
      }
      for (const netId of netDiscoveredAssetIds) {
        if (!mergedDetailAssetIds.includes(netId)) mergedDetailAssetIds.push(netId);
      }

      const detailVideoUrl =
        collectDocumentVideoUrls(doc).find(
          (u) => !baselineDocVideoUrls.has(u) && !rejectedNonStageUrls.has(u),
        ) ?? eligibleNetUrls[0];
      if (detailVideoUrl) {
        if (mergedDetailAssetIds.length > 0 && deps?.onDiscoveredAssetIds) {
          await deps.onDiscoveredAssetIds(mergedDetailAssetIds);
        }
        const saveAttempt = await trySilentLoopbackSave(0, detailVideoUrl, mergedDetailAssetIds[0]);
        if (saveAttempt.ok) {
          return {
            status: 'submitted_and_triggered',
            discoveredAssetIds: mergedDetailAssetIds,
            savedSilentlyCount: 1,
          };
        }
        if (!saveAttempt.wrongMediaType && deps?.triggerDirectUrlDownload) {
          const hasDetailDlBtn = Boolean(
            findFlowOverlayDownloadButton(doc) ||
              queryAllFlowAnchors(doc, 'downloadButton', { visibleOnly: true }).find(
                (btn) => !baselineVisibleDownloadButtons.has(btn),
              ),
          );
          if (!hasDetailDlBtn) {
            await deps.triggerDirectUrlDownload(detailVideoUrl);
            return {
              status: 'submitted_and_triggered',
              discoveredAssetIds: mergedDetailAssetIds,
              savedSilentlyCount: 0,
            };
          }
        }
      }

      const hasSilentDetailUpload = Boolean(
        cmd.outputUploadTickets?.[0] && deps?.saveMediaToLoopback,
      );
      const videoMountGraceMs = hasSilentDetailUpload
        ? Math.min(10_000, Math.max(120, pollMs * 40))
        : Math.min(1_500, Math.max(80, pollMs * 5));
      if (!videoDetailDownloadTriggered && Date.now() - activatedVideoDetailAt >= videoMountGraceMs) {
        const detailDlBtn = pickBestVisibleDetailDownloadButton();
        if (detailDlBtn) {
          if (mergedDetailAssetIds.length > 0 && deps?.onDiscoveredAssetIds) {
            await deps.onDiscoveredAssetIds(mergedDetailAssetIds);
          }
          const triggered = await triggerDownloadButtonWithSubmenu(detailDlBtn);
          if (triggered) {
            videoDetailDownloadTriggered = true;
            return {
              status: 'submitted_and_triggered',
              discoveredAssetIds: mergedDetailAssetIds,
              savedSilentlyCount: 0,
            };
          }
        }
      }
    }

    if (
      eligibleNetUrls.length >= cmd.outputCount &&
      (deps?.saveMediaToLoopback || deps?.triggerDirectUrlDownload)
    ) {
      if (netDiscoveredAssetIds.length > 0 && deps?.onDiscoveredAssetIds) {
        await deps.onDiscoveredAssetIds(netDiscoveredAssetIds);
      }
      const chosenUrls = eligibleNetUrls.slice(0, cmd.outputCount);
      let savedSilentlyCount = 0;
      let triggeredAny = 0;
      for (let idx = 0; idx < chosenUrls.length; idx += 1) {
        const mediaUrl = chosenUrls[idx]!;
        const saveAttempt = await trySilentLoopbackSave(
          idx,
          mediaUrl,
          netDiscoveredAssetIds[idx],
        );
        if (saveAttempt.ok) {
          savedSilentlyCount += 1;
          triggeredAny += 1;
          await sleep(40);
          continue;
        }
        if (
          !saveAttempt.wrongMediaType &&
          isAcceptableMediaUrlForStage(cmd.stage, mediaUrl) &&
          deps?.triggerDirectUrlDownload
        ) {
          await deps.triggerDirectUrlDownload(mediaUrl);
          triggeredAny += 1;
        }
        await sleep(80);
      }
      if (triggeredAny >= cmd.outputCount) {
        return {
          status: 'submitted_and_triggered',
          discoveredAssetIds: netDiscoveredAssetIds,
          savedSilentlyCount,
        };
      }
    }

    await sleep(pollMs);
  }

  let finalRoute = preflight.activeRoute;
  try {
    if (doc.location?.href) {
      finalRoute = new URL(doc.location.href).pathname || finalRoute;
    }
  } catch {
    // keep preflight route
  }
  const rpcEndpointsDiag = seenRpcEndpoints.length > 0 ? `, rpcEndpoints=${seenRpcEndpoints.join('|')}` : '';
  const lazyTileDiag =
    cmd.stage === 'video' ? `, newGalleryTiles=${lastNewLazyVideoTileCount}` : '';
  throw new Error(
    `Timed out waiting ${Math.round(timeoutMs / 1000)}s for Flow ${cmd.stage} generation (shot ${cmd.shotId}; submitSignal=${confirmedSignal}, route=${finalRoute}, rpcStarted=${rpcStartedCount}, netUrls=${netDiscoveredMediaUrls.length}, netAssets=${netDiscoveredAssetIds.length}${lazyTileDiag}${rpcEndpointsDiag})`,
  );
}
