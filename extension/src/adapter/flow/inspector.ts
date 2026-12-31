import {
  isElementVisible,
  isInsideGcbUi,
  isPassiveInvisibleRecaptchaIframe,
} from '../common/dom';
import { probeFlowDomHealth, queryAllFlowAnchors, queryFlowAnchor } from './selectors';
import { querySelectorAllDeep } from '../common/selector-health';
import { FlowAssetCardSnapshot, FlowGenerationMode, FlowInspectSnapshot } from './types';

export interface InspectFlowOptions {
  autoDisableAgentMode?: boolean;
}

export interface WaitForFlowPageReadyOptions extends InspectFlowOptions {
  /** Max time (ms) to wait for Flow SPA hydration before reporting broken anchors (default: 8000). */
  timeoutMs?: number;
  /** Polling interval (ms) fallback alongside MutationObserver (default: 200). */
  pollIntervalMs?: number;
}

const DEFAULT_FLOW_HYDRATION_TIMEOUT_MS = 8_000;
const DEFAULT_FLOW_HYDRATION_POLL_MS = 200;
const FLOW_COMPOSER_OPEN_TIMEOUT_MS = 3_000;

function isFlowProjectRoute(locationHref: string): boolean {
  try {
    return /\/project\/[^/]+(?:\/|$)/i.test(new URL(locationHref).pathname);
  } catch {
    return /\/project\/[^/]+(?:\/|$)/i.test(locationHref);
  }
}

async function ensureFlowComposerSurface(doc: Document, locationHref: string): Promise<void> {
  if (!isFlowProjectRoute(locationHref) || queryFlowAnchor(doc, 'promptInput')) return;

  const newChat = Array.from(
    doc.querySelectorAll<HTMLButtonElement>(
      'button[aria-label="New chat" i], button[title="New chat" i], [role="button"][aria-label="New chat" i]',
    ),
  ).find((el) => !isInsideGcbUi(el) && isElementVisible(el));
  if (!newChat) return;

  try {
    newChat.click();
  } catch {
    return;
  }

  const deadline = Date.now() + FLOW_COMPOSER_OPEN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (queryFlowAnchor(doc, 'promptInput')) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 60));
  }
}

const KNOWN_FLOW_MODEL_PATTERNS: ReadonlyArray<{ pattern: RegExp; canonical: string }> = [
  { pattern: /\bnano\s*banana\s*3\b/i, canonical: 'nano-banana-3' },
  { pattern: /\bnano\s*banana\s*2\.1\b/i, canonical: 'nano-banana-2.1' },
  { pattern: /\bnano\s*banana\s*2\s*lite\b/i, canonical: 'nano-banana-2-lite' },
  { pattern: /\bnano\s*banana\s*2\b/i, canonical: 'nano-banana-2' },
  { pattern: /\bnano\s*banana\s*pro\b/i, canonical: 'nano-banana-pro' },
  { pattern: /\bnano\s*banana\b/i, canonical: 'nano-banana' },
  { pattern: /\bomni\s*1\.2\s*flash\b/i, canonical: 'omni-1.2-flash' },
  { pattern: /\bimagen\s*4\b/i, canonical: 'imagen-4' },
  { pattern: /\bimagen\s*3\b/i, canonical: 'imagen-3' },
  { pattern: /\bveo\s*3\.1\s*-?\s*fast\b/i, canonical: 'veo-3.1-fast' },
  { pattern: /\bveo\s*3\.1\s*-?\s*lite\b/i, canonical: 'veo-3.1-lite' },
  { pattern: /\bveo\s*3\.1\s*-?\s*quality\b/i, canonical: 'veo-3.1-quality' },
  { pattern: /\bveo\s*3\.1\b/i, canonical: 'veo-3.1' },
  { pattern: /\bveo\s*3\b/i, canonical: 'veo-3' },
  { pattern: /\bveo\s*2\b/i, canonical: 'veo-2' },
];

function isAuthRedirectUrl(href: string): boolean {
  try {
    const u = new URL(href);
    if (u.hostname === 'accounts.google.com') return true;
    if (u.pathname.includes('/signin') || u.pathname.includes('/ServiceLogin')) return true;
    return false;
  } catch {
    return /accounts\.google\.com|\/ServiceLogin/i.test(href);
  }
}

export interface FlowCaptchaInspection {
  detected: boolean;
  detail?: string;
}

function parsePx(val: string | null | undefined): number | null {
  if (!val) return null;
  const trimmed = val.trim().toLowerCase();
  if (!trimmed.endsWith('px')) return null;
  const num = Number.parseFloat(trimmed);
  return Number.isFinite(num) ? num : null;
}

function parseAttrPx(val: string | null): number | null {
  if (!val) return null;
  const trimmed = val.trim().toLowerCase();
  if (!/^\d+(?:\.\d+)?(?:px)?$/.test(trimmed)) return null;
  const num = Number.parseFloat(trimmed);
  return Number.isFinite(num) ? num : null;
}

function isChallengeElementVisuallyRendered(el: Element): boolean {
  if (isInsideGcbUi(el) || !isElementVisible(el)) return false;

  if (el.tagName === 'IFRAME') {
    const attrW = parseAttrPx(el.getAttribute('width'));
    const attrH = parseAttrPx(el.getAttribute('height'));
    if ((attrW !== null && attrW < 10) || (attrH !== null && attrH < 10)) {
      return false;
    }
  }

  const doc = el.ownerDocument;
  const view = doc?.defaultView;
  if (view && typeof view.getComputedStyle === 'function') {
    try {
      let cur: Element | null = el;
      let depth = 0;
      while (cur && cur !== doc?.documentElement && depth < 16) {
        const style = view.getComputedStyle(cur);
        const wPx = parsePx(style.width);
        const hPx = parsePx(style.height);
        const maxWPx = parsePx(style.maxWidth);
        const maxHPx = parsePx(style.maxHeight);
        const overflowHidden =
          style.overflow === 'hidden' ||
          style.overflow === 'clip' ||
          (style.overflowX === 'hidden' && style.overflowY === 'hidden');
        if (
          cur === el &&
          ((wPx !== null && wPx < 10) ||
            (hPx !== null && hPx < 10) ||
            (maxWPx !== null && maxWPx < 10) ||
            (maxHPx !== null && maxHPx < 10))
        ) {
          return false;
        }
        if (
          cur !== el &&
          overflowHidden &&
          ((wPx !== null && wPx < 10) ||
            (hPx !== null && hPx < 10) ||
            (maxWPx !== null && maxWPx < 10) ||
            (maxHPx !== null && maxHPx < 10))
        ) {
          return false;
        }
        const topPx = parsePx(style.top);
        const leftPx = parsePx(style.left);
        if ((topPx !== null && topPx <= -2000) || (leftPx !== null && leftPx <= -2000)) {
          return false;
        }
        cur = cur.parentElement;
        depth += 1;
      }
    } catch {
      // Ignore detached node style lookup errors
    }
  }

  if (typeof el.getBoundingClientRect === 'function') {
    const rect = el.getBoundingClientRect();
    const hasNonZeroRect =
      rect.width !== 0 || rect.height !== 0 || rect.top !== 0 || rect.left !== 0;
    if (hasNonZeroRect) {
      if (rect.width < 10 || rect.height < 10) {
        return false;
      }
      if ((rect.bottom <= 0 && rect.top <= -500) || (rect.right <= 0 && rect.left <= -500)) {
        return false;
      }
    } else {
      // Distinguish a real browser 0x0 unrendered node from jsdom (where documentElement is also 0x0)
      const docRect = doc?.documentElement?.getBoundingClientRect?.();
      if (docRect && (docRect.width > 0 || docRect.height > 0)) {
        return false;
      }
    }
  }

  return true;
}

function classifyActiveCaptchaIframe(frame: Element): string | null {
  if (!isChallengeElementVisuallyRendered(frame)) return null;
  if (isPassiveInvisibleRecaptchaIframe(frame)) return null;

  const src = (frame.getAttribute('src') ?? '').trim();
  const title = (frame.getAttribute('title') ?? '').trim();

  if (!src || /^about:blank$/i.test(src)) {
    if (/challenge/i.test(title)) {
      return `Visible CAPTCHA challenge iframe detected (title: ${title}).`;
    }
    return null;
  }

  if (
    /(?:google\.com|recaptcha\.net)\/recaptcha\/(?:api2|enterprise)\/(?:bframe|fallback)/i.test(
      src,
    ) ||
    /recaptcha\s+challenge/i.test(title)
  ) {
    return 'Visible reCAPTCHA challenge iframe (bframe) detected on Google Flow.';
  }
  if (/(?:google\.com|recaptcha\.net)\/recaptcha/i.test(src) || /recaptcha/i.test(title)) {
    return 'Visible reCAPTCHA verification widget detected on Google Flow.';
  }
  if (/challenges\.cloudflare\.com|hcaptcha\.com/i.test(src)) {
    return 'Visible anti-bot challenge iframe detected on Google Flow.';
  }
  return 'Visible CAPTCHA iframe detected on Google Flow.';
}

/**
 * Detects an active, visible human verification / CAPTCHA challenge on Google Flow while
 * ignoring Google's permanent invisible background reCAPTCHA v3 / Enterprise badge & hidden
 * pre-mounted `bframe` containers.
 */
export function inspectFlowCaptcha(doc: Document, locationHref: string): FlowCaptchaInspection {
  if (/google\.com\/sorry\/index/i.test(locationHref)) {
    return {
      detected: true,
      detail: 'Google anti-bot interstitial URL (google.com/sorry/index) detected.',
    };
  }

  const candidates = queryAllFlowAnchors(doc, 'captchaChallenge', { visibleOnly: false });
  for (const el of candidates) {
    if (!isChallengeElementVisuallyRendered(el)) continue;

    if (el.tagName === 'IFRAME') {
      const iframeReason = classifyActiveCaptchaIframe(el);
      if (iframeReason) {
        return { detected: true, detail: iframeReason };
      }
      continue;
    }

    if (el.closest('.grecaptcha-badge')) continue;

    if (el.id === 'captcha-form') {
      return { detected: true, detail: 'Visible #captcha-form detected on Google Flow.' };
    }

    const ariaLabel = (el.getAttribute('aria-label') ?? '').trim();
    if (/verify\s+you\s+are\s+human|人机身份验证/i.test(ariaLabel)) {
      return {
        detected: true,
        detail: `Visible human verification prompt detected (${ariaLabel}).`,
      };
    }

    // Fallback widget hosts (`[data-sitekey]`, `.g-recaptcha`): ignore invisible v3/Enterprise bindings
    const dataSize = (el.getAttribute('data-size') ?? '').trim().toLowerCase();
    if (dataSize === 'invisible' || el.hasAttribute('data-badge')) continue;
    if (['BUTTON', 'A', 'INPUT', 'SCRIPT', 'META', 'LINK'].includes(el.tagName)) continue;

    const nestedIframes = Array.from(el.querySelectorAll('iframe'));
    if (nestedIframes.length > 0) {
      for (const frame of nestedIframes) {
        const nestedReason = classifyActiveCaptchaIframe(frame);
        if (nestedReason) {
          return { detected: true, detail: nestedReason };
        }
      }
      continue;
    }

    if (el.querySelector('.grecaptcha-badge')) continue;
    if (el.childElementCount === 0 && !(el.textContent ?? '').trim()) continue;

    return {
      detected: true,
      detail: 'Visible reCAPTCHA widget container detected on Google Flow.',
    };
  }

  return { detected: false };
}

export function detectFlowCaptcha(doc: Document, locationHref: string): boolean {
  return inspectFlowCaptcha(doc, locationHref).detected;
}

export function detectFlowAuthenticated(doc: Document, locationHref: string): boolean {
  if (isAuthRedirectUrl(locationHref)) {
    return false;
  }
  const promptHit = queryFlowAnchor(doc, 'promptInput');
  const signInHit = queryFlowAnchor(doc, 'signInTrigger');

  if (signInHit && !promptHit) {
    return false;
  }
  // Check for explicit unauthenticated landing CTA buttons when composer is absent
  if (!promptHit) {
    const buttons = Array.from(doc.querySelectorAll('a, button, [role="button"]')).filter(
      (el) => !isInsideGcbUi(el) && isElementVisible(el),
    );
    const hasSignInCta = buttons.some((el) => {
      const normalizedText = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      const aria = (el.getAttribute('aria-label') ?? '').replace(/\s+/g, ' ').trim();
      const combined = `${aria} ${normalizedText}`.trim();
      if (!combined || combined.length > 64) return false;
      return (
        /(?:^|\s)(?:sign\s*in(?:\s+with\s+google|\s+to\s+(?:flow|continue|your\s+account))?|log\s*in(?:\s+with\s+google)?)(?:\s|$)/i.test(
          combined,
        ) || /(?:^|\s)(?:登录|立即登录|使用\s*google\s*账号登录)(?:\s|$)/i.test(combined)
      );
    });
    if (hasSignInCta) {
      return false;
    }
  }
  return true;
}

function isToggleActive(el: Element): boolean {
  const ariaChecked = el.getAttribute('aria-checked');
  if (ariaChecked === 'true') return true;
  if (ariaChecked === 'false') return false;

  const ariaPressed = el.getAttribute('aria-pressed');
  if (ariaPressed === 'true') return true;
  if (ariaPressed === 'false') return false;

  const dataState = (el.getAttribute('data-state') ?? el.getAttribute('data-active') ?? '').toLowerCase();
  if (dataState === 'checked' || dataState === 'on' || dataState === 'true' || dataState === 'active') {
    return true;
  }
  if (dataState === 'unchecked' || dataState === 'off' || dataState === 'false') {
    return false;
  }

  if (el instanceof HTMLInputElement && el.type === 'checkbox') {
    return el.checked;
  }
  return el.classList.contains('active') || el.classList.contains('is-active') || el.classList.contains('checked');
}

function isFlowAgentChatRouteOrSurface(doc: Document, locationHref?: string): boolean {
  if (locationHref) {
    try {
      const pathname = new URL(locationHref).pathname;
      if (/\/chat(?:\/|$)/i.test(pathname)) {
        return true;
      }
    } catch {
      if (/\/chat(?:\/|$)/i.test(locationHref)) {
        return true;
      }
    }
  }
  const agentSettingsEls = Array.from(
    doc.querySelectorAll('button.agent-settings-button, button[aria-label*="Agent settings" i]'),
  );
  return agentSettingsEls.some((el) => !isInsideGcbUi(el) && isElementVisible(el));
}

/**
 * Inspects Flow Agent conversational mode and automatically turns it off when `autoDisable` is true,
 * ensuring deterministic direct studio generation (`WeZZard/antigravity-flow` protocol).
 */
export function ensureFlowAgentModeDisabled(
  doc: Document,
  autoDisable: boolean,
  locationHref?: string,
): { disabled: boolean; toggledOff: boolean } {
  const hit = queryFlowAnchor(doc, 'agentModeToggle');
  if (!hit) {
    // On `/project/<id>/chat/<chatId>` or when Flow's `agent-settings-button` is visible,
    // the tab is actively inside conversational Flow Agent view rather than direct studio canvas.
    if (isFlowAgentChatRouteOrSurface(doc, locationHref)) {
      return { disabled: false, toggledOff: false };
    }
    // When no Agent mode toggle or Agent chat surface is rendered on the route, direct generation mode is active by default.
    return { disabled: true, toggledOff: false };
  }

  const el = hit.element;
  if (!isToggleActive(el)) {
    return { disabled: true, toggledOff: false };
  }

  if (!autoDisable) {
    return { disabled: false, toggledOff: false };
  }

  el.click();
  const stillActive = isToggleActive(el);
  return {
    disabled: !stillActive,
    toggledOff: !stillActive,
  };
}

export function parseFlowCreditsRemaining(doc: Document): number | undefined {
  const candidates: Element[] = [...queryAllFlowAnchors(doc, 'creditsBadge')];
  for (const el of Array.from(doc.querySelectorAll('header *, nav *, [data-credits], [aria-label]'))) {
    if (isInsideGcbUi(el) || !isElementVisible(el)) continue;
    const rawAttr = el.getAttribute('data-credits');
    if (rawAttr && /^\d+$/.test(rawAttr.trim())) {
      return Number(rawAttr.trim());
    }
    const label = `${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('title') ?? ''}`;
    if (/credit|积分/i.test(label) && !candidates.includes(el)) {
      candidates.push(el);
    }
  }

  for (const node of candidates) {
    if (node.closest('flow-credit-cost-label, .credit-cost-tooltip, .settings-credit-cost')) {
      continue;
    }
    const rawData = node.getAttribute('data-credits');
    if (rawData && /^\d+$/.test(rawData.trim())) {
      return Number(rawData.trim());
    }
    const combined = `${node.getAttribute('aria-label') ?? ''} ${node.textContent ?? ''}`.trim();
    if (/generating\s+will\s+use|summary\s*·/i.test(combined)) {
      continue;
    }
    const enMatch = combined.match(
      /([0-9][0-9,]*)\s*(?:(?:google\s*flow|ai)\s*)?credits?(?:\s*(?:left|remaining))?/i,
    );
    if (enMatch?.[1]) {
      const parsed = Number(enMatch[1].replace(/,/g, ''));
      if (Number.isFinite(parsed)) return parsed;
    }
    const zhMatch = combined.match(/(?:剩余\s*)?([0-9][0-9,]*)\s*(?:点)?积分/);
    if (zhMatch?.[1]) {
      const parsed = Number(zhMatch[1].replace(/,/g, ''));
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

export function discoverAvailableFlowModels(doc: Document): string[] {
  const found = new Set<string>();

  const scanText = (raw: string | null | undefined): void => {
    if (!raw) return;
    const trimmed = raw.trim();
    if (!trimmed) return;
    for (const { pattern, canonical } of KNOWN_FLOW_MODEL_PATTERNS) {
      if (pattern.test(trimmed)) {
        found.add(canonical);
      }
    }
  };

  for (const el of queryAllFlowAnchors(doc, 'modelSelector', { visibleOnly: false })) {
    const dataModel = el.getAttribute('data-model-id') ?? el.getAttribute('data-value');
    if (dataModel && dataModel.trim()) {
      found.add(dataModel.trim());
    }
    scanText(el.getAttribute('aria-label'));
    scanText(el.textContent);
  }

  for (const opt of Array.from(
    doc.querySelectorAll('[role="option"], [role="menuitemradio"], [data-model-id], option'),
  )) {
    if (isInsideGcbUi(opt)) continue;
    const explicitId = opt.getAttribute('data-model-id');
    if (explicitId && explicitId.trim()) {
      found.add(explicitId.trim());
    }
    scanText(opt.getAttribute('aria-label'));
    scanText(opt.textContent);
  }

  return Array.from(found);
}

export function detectActiveFlowMode(doc: Document): FlowGenerationMode | null {
  const activeControls = Array.from(
    doc.querySelectorAll(
      '[role="tab"][aria-selected="true"], [data-flow-mode][aria-pressed="true"], [data-flow-mode][data-active="true"], [aria-current="true"]',
    ),
  ).filter((el) => !isInsideGcbUi(el));

  for (const el of activeControls) {
    const explicit = (el.getAttribute('data-flow-mode') ?? '').trim().toLowerCase();
    if (
      explicit === 'text_to_image' ||
      explicit === 'frames_to_video' ||
      explicit === 'ingredients_to_video'
    ) {
      return explicit;
    }
    const label = `${el.getAttribute('aria-label') ?? ''} ${el.textContent ?? ''}`.toLowerCase();
    if (/ingredient|参考图/i.test(label)) return 'ingredients_to_video';
    if (/frame|首帧|首尾帧/i.test(label)) return 'frames_to_video';
    if (/create\s*image|text\s*to\s*image|image|文生图|生图/i.test(label)) return 'text_to_image';
  }

  // Flow 2026 direct slash-command chips & frames swap control
  const swapFramesBtn = doc.querySelector(
    'button[aria-label*="Swap first and last frames" i], button[aria-label*="首尾帧"]',
  );
  if (swapFramesBtn && !isInsideGcbUi(swapFramesBtn) && isElementVisible(swapFramesBtn)) {
    return 'frames_to_video';
  }
  const directChip = doc.querySelector('flow-direct-command-chip');
  if (directChip && !isInsideGcbUi(directChip) && isElementVisible(directChip)) {
    const chipText = (directChip.textContent ?? '').trim().toLowerCase();
    if (/\banimate\b|frame/i.test(chipText)) return 'frames_to_video';
    if (/\bvideo\b/i.test(chipText)) return 'ingredients_to_video';
    if (/\bimage\b/i.test(chipText)) return 'text_to_image';
  }
  return null;
}

const NON_GALLERY_CARD_ANCESTOR_SELECTOR =
  'nav, header, flow-agent-centric-nav-rail, flow-agent-session-thumbnail, flow-header-user-icon';

function firstDeepMatch<T extends Element>(root: ParentNode, selector: string): T | undefined {
  return querySelectorAllDeep(root, selector)[0] as T | undefined;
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
    if (/^(?:play_arrow|play_circle|play_circle_filled|play_circle_outline|videocam|movie|slow_motion_video)$/i.test(text)) {
      return true;
    }
    if (/^\d{1,2}:\d{2}$/.test(text)) {
      return true;
    }
  }
  return false;
}

function isLikelyImageThumbnailUrl(rawUrl: string): boolean {
  if (/\.(?:jpe?g|png|webp|gif|avif|svg)(?:$|[?#])/i.test(rawUrl)) return true;
  if (/=(?:[ws]\d+|rw|rj|rp)(?:-[a-z0-9]+)*(?:$|[?#])/i.test(rawUrl)) return true;
  try {
    const parsed = new URL(rawUrl);
    if (/^lh\d+\.googleusercontent\.com$/i.test(parsed.hostname)) return true;
    if (
      /^(?:[a-z0-9-]+\.)?flow-content\.google$/i.test(parsed.hostname) &&
      /^\/image(?:\/|$)/i.test(parsed.pathname)
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function collectFlowCardUrls(card: HTMLElement): { mediaUrl?: string; downloadUrl?: string } {
  const mediaCandidates: string[] = [];
  const downloadCandidates: string[] = [];
  const pushUnique = (target: string[], value: string | null | undefined): void => {
    const trimmed = value?.trim();
    if (trimmed && !target.includes(trimmed)) target.push(trimmed);
  };
  const video = firstDeepMatch<HTMLVideoElement>(card, 'video');
  pushUnique(mediaCandidates, video?.currentSrc);
  pushUnique(mediaCandidates, video?.getAttribute('src'));
  pushUnique(mediaCandidates, firstDeepMatch<HTMLSourceElement>(card, 'video source')?.getAttribute('src'));
  const attrElements = [card, ...querySelectorAllDeep(
    card,
    '[data-video-url], [data-media-url], [data-download-url], [data-video-src], [data-src], [data-url]',
  )];
  for (const el of attrElements) {
    for (const attribute of ['data-video-url', 'data-media-url', 'data-download-url', 'data-video-src', 'data-src', 'data-url']) {
      pushUnique(mediaCandidates, el.getAttribute(attribute));
    }
  }
  for (const el of querySelectorAllDeep(
    card,
    'a[download], a[aria-label*="download" i], a[href*=".mp4" i], a[href*=".webm" i], a[href*=".mov" i]',
  )) {
    pushUnique(downloadCandidates, el.getAttribute('href'));
    pushUnique(downloadCandidates, el.getAttribute('download-url'));
    pushUnique(downloadCandidates, el.getAttribute('data-download-url'));
  }
  const videoUrl = mediaCandidates.find((url) => !isLikelyImageThumbnailUrl(url));
  return {
    ...(videoUrl ? { mediaUrl: videoUrl } : {}),
    ...(downloadCandidates[0] ? { downloadUrl: downloadCandidates[0] } : {}),
  };
}

/**
 * Reads only metadata already present in the Flow DOM. This is deliberately read-only and does
 * not click cards or trigger downloads. It gives the Host a way to reconcile outputs that were
 * generated before a submission acknowledgement was lost.
 */
export function discoverFlowAssetCards(doc: Document): FlowAssetCardSnapshot[] {
  const cards = queryAllFlowAnchors(doc, 'assetCard', { visibleOnly: false });
  const out: FlowAssetCardSnapshot[] = [];
  const seen = new Set<string>();
  const accepted: HTMLElement[] = [];
  for (const card of cards) {
    if (card.closest(NON_GALLERY_CARD_ANCESTOR_SELECTOR)) continue;
    if (accepted.some((parent) => parent.contains(card))) continue;
    const element = card as HTMLElement;
    const video = firstDeepMatch<HTMLVideoElement>(card, 'video[src], video');
    const source = firstDeepMatch<HTMLSourceElement>(card, 'video source[src]');
    const image = firstDeepMatch<HTMLImageElement>(card, 'img[src]');
    const cardUrls = collectFlowCardUrls(element);
    const explicitVideo = isExplicitFlowVideoCard(element);
    const mediaUrl = cardUrls.mediaUrl || (!video && !source && !explicitVideo ? image?.getAttribute('src') : undefined);
    const downloadUrl = cardUrls.downloadUrl;
    const assetId =
      video?.getAttribute('data-media-id') ||
      image?.getAttribute('data-media-id') ||
      element.getAttribute('data-flow-asset-id') ||
      element.getAttribute('data-asset-id') ||
      element.getAttribute('data-id') ||
      undefined;
    const tileId = element.getAttribute('data-tile-id') || undefined;
    const key = assetId || tileId || mediaUrl || downloadUrl;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    accepted.push(element);
    const ready = Boolean(mediaUrl || downloadUrl || element.hasAttribute('data-ready'));
    const stage = video || source || explicitVideo ? 'video' : 'image';
    const label = `${element.getAttribute('aria-label') ?? ''} ${element.getAttribute('title') ?? ''}`
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 160);
    out.push({
      stage,
      ...(assetId ? { assetId } : {}),
      ...(tileId ? { tileId } : {}),
      ...(mediaUrl ? { mediaUrl } : {}),
      ...(downloadUrl ? { downloadUrl } : {}),
      ...(label ? { label } : {}),
      ready,
    });
  }
  return out;
}

/**
 * Zero-credit read-only health & session inspector (`flow_inspect`).
 */
export function inspectFlowPage(
  doc: Document,
  locationHref: string,
  opts?: InspectFlowOptions,
): FlowInspectSnapshot {
  let activeRoute = '/';
  try {
    activeRoute = new URL(locationHref || 'https://flow.google.com/').pathname || '/';
  } catch {
    activeRoute = '/';
  }

  const captcha = inspectFlowCaptcha(doc, locationHref);
  const captchaDetected = captcha.detected;
  const authenticated = detectFlowAuthenticated(doc, locationHref);
  const agentToggleRes = authenticated
    ? ensureFlowAgentModeDisabled(doc, opts?.autoDisableAgentMode !== false, locationHref)
    : { disabled: false, toggledOff: false };

  const domHealth = probeFlowDomHealth(doc, locationHref);
  const creditsRemaining = parseFlowCreditsRemaining(doc);
  const availableModels = discoverAvailableFlowModels(doc);
  const currentMode = detectActiveFlowMode(doc);
  const readyAssets = discoverFlowAssetCards(doc);

  return {
    authenticated,
    activeRoute,
    agentModeDisabled: agentToggleRes.disabled,
    agentModeToggledOff: agentToggleRes.toggledOff,
    captchaDetected,
    ...(captcha.detail ? { captchaDetail: captcha.detail } : {}),
    ...(creditsRemaining !== undefined ? { creditsRemaining } : {}),
    availableModels,
    currentMode,
    degradedAnchors: domHealth.degradedAnchors,
    brokenAnchors: authenticated ? domHealth.failedAnchors : [],
    ...(readyAssets.length > 0 ? { readyAssets } : {}),
    sanitizedSummary: domHealth.sanitizedSummary,
  };
}

function isFlowInspectTerminal(snap: FlowInspectSnapshot): boolean {
  return snap.captchaDetected || !snap.authenticated || snap.brokenAnchors.length === 0;
}

/**
 * Waits briefly for Google Flow's Angular SPA to finish hydrating before returning a broken-anchor
 * `FlowInspectSnapshot`. Returns immediately (0ms) whenever the page is already hydrated,
 * unauthenticated, or showing an active CAPTCHA challenge.
 */
export async function waitForFlowPageReady(
  doc: Document,
  getLocationHref: string | (() => string),
  opts?: WaitForFlowPageReadyOptions,
): Promise<FlowInspectSnapshot> {
  const resolveHref =
    typeof getLocationHref === 'function' ? getLocationHref : () => getLocationHref;
  await ensureFlowComposerSurface(doc, resolveHref());
  const firstSnap = inspectFlowPage(doc, resolveHref(), opts);
  if (isFlowInspectTerminal(firstSnap)) {
    return firstSnap;
  }

  const timeoutMs = Math.max(0, opts?.timeoutMs ?? DEFAULT_FLOW_HYDRATION_TIMEOUT_MS);
  if (timeoutMs === 0) {
    return firstSnap;
  }

  const pollIntervalMs = Math.max(20, opts?.pollIntervalMs ?? DEFAULT_FLOW_HYDRATION_POLL_MS);

  return new Promise<FlowInspectSnapshot>((resolve) => {
    let settled = false;
    let mutationTimer: ReturnType<typeof setTimeout> | null = null;
    let observer: MutationObserver | null = null;

    const cleanup = (): void => {
      if (mutationTimer !== null) {
        clearTimeout(mutationTimer);
        mutationTimer = null;
      }
      clearInterval(pollTimer);
      clearTimeout(deadlineTimer);
      observer?.disconnect();
      observer = null;
    };

    const finish = (snap: FlowInspectSnapshot): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(snap);
    };

    const checkOnce = (): void => {
      if (settled) return;
      const probe = inspectFlowPage(doc, resolveHref(), { autoDisableAgentMode: false });
      if (isFlowInspectTerminal(probe)) {
        const finalSnap =
          opts?.autoDisableAgentMode === false
            ? probe
            : inspectFlowPage(doc, resolveHref(), opts);
        finish(finalSnap);
      }
    };

    const scheduleMutationCheck = (): void => {
      if (settled || mutationTimer !== null) return;
      mutationTimer = setTimeout(() => {
        mutationTimer = null;
        checkOnce();
      }, Math.min(80, pollIntervalMs));
    };

    const pollTimer = setInterval(checkOnce, pollIntervalMs);
    const deadlineTimer = setTimeout(() => {
      finish(inspectFlowPage(doc, resolveHref(), opts));
    }, timeoutMs);

    const observeRoot = doc.documentElement ?? doc.body;
    if (typeof MutationObserver === 'function' && observeRoot) {
      try {
        observer = new MutationObserver(() => {
          scheduleMutationCheck();
        });
        observer.observe(observeRoot, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: [
            'style',
            'class',
            'hidden',
            'aria-hidden',
            'disabled',
            'aria-disabled',
            'contenteditable',
            'role',
          ],
        });
      } catch {
        observer = null;
      }
    }
  });
}
