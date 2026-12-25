import { isElementVisible, isInsideGcbUi } from '../common/dom';
import { probeFlowDomHealth, queryAllFlowAnchors, queryFlowAnchor } from './selectors';
import { FlowGenerationMode, FlowInspectSnapshot } from './types';

export interface InspectFlowOptions {
  autoDisableAgentMode?: boolean;
}

const KNOWN_FLOW_MODEL_PATTERNS: ReadonlyArray<{ pattern: RegExp; canonical: string }> = [
  { pattern: /\bnano\s*banana\s*2\b/i, canonical: 'nano-banana-2' },
  { pattern: /\bnano\s*banana\s*pro\b/i, canonical: 'nano-banana-pro' },
  { pattern: /\bnano\s*banana\b/i, canonical: 'nano-banana' },
  { pattern: /\bimagen\s*4\b/i, canonical: 'imagen-4' },
  { pattern: /\bimagen\s*3\b/i, canonical: 'imagen-3' },
  { pattern: /\bveo\s*3\.1\s*fast\b/i, canonical: 'veo-3.1-fast' },
  { pattern: /\bveo\s*3\.1\s*lite\b/i, canonical: 'veo-3.1-lite' },
  { pattern: /\bveo\s*3\.1\s*quality\b/i, canonical: 'veo-3.1-quality' },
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

export function detectFlowCaptcha(doc: Document, locationHref: string): boolean {
  if (/google\.com\/sorry\/index/i.test(locationHref)) {
    return true;
  }
  const hit = queryFlowAnchor(doc, 'captchaChallenge', { visibleOnly: false });
  if (!hit) return false;
  if (hit.element.tagName === 'IFRAME') {
    return isElementVisible(hit.element) || hit.element.hasAttribute('src');
  }
  return isElementVisible(hit.element);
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
    const buttons = Array.from(doc.querySelectorAll('a, button')).filter(
      (el) => !isInsideGcbUi(el) && isElementVisible(el),
    );
    const hasSignInCta = buttons.some((el) => {
      const text = (el.textContent ?? '').trim();
      return /^(sign\s*in|log\s*in|sign\s*in\s*with\s*google|登录|使用\s*google\s*账号登录)$/i.test(
        text,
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
    const rawData = node.getAttribute('data-credits');
    if (rawData && /^\d+$/.test(rawData.trim())) {
      return Number(rawData.trim());
    }
    const combined = `${node.getAttribute('aria-label') ?? ''} ${node.textContent ?? ''}`.trim();
    const enMatch = combined.match(/([0-9][0-9,]*)\s*(?:ai\s*)?credits?(?:\s*(?:left|remaining))?/i);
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
  return null;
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

  const captchaDetected = detectFlowCaptcha(doc, locationHref);
  const authenticated = detectFlowAuthenticated(doc, locationHref);
  const agentToggleRes = authenticated
    ? ensureFlowAgentModeDisabled(doc, opts?.autoDisableAgentMode !== false, locationHref)
    : { disabled: false, toggledOff: false };

  const domHealth = probeFlowDomHealth(doc, locationHref);
  const creditsRemaining = parseFlowCreditsRemaining(doc);
  const availableModels = discoverAvailableFlowModels(doc);
  const currentMode = detectActiveFlowMode(doc);

  return {
    authenticated,
    activeRoute,
    agentModeDisabled: agentToggleRes.disabled,
    agentModeToggledOff: agentToggleRes.toggledOff,
    captchaDetected,
    ...(creditsRemaining !== undefined ? { creditsRemaining } : {}),
    availableModels,
    currentMode,
    degradedAnchors: domHealth.degradedAnchors,
    brokenAnchors: authenticated ? domHealth.failedAnchors : [],
    sanitizedSummary: domHealth.sanitizedSummary,
  };
}
