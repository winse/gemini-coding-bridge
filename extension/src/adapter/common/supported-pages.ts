import { WebModelPlatform } from '../../storage/preferences';
import { findAIStudioComposer, normalizeAIStudioPathname } from '../aistudio/reader';
import {
  findChatGptComposer,
  isSupportedChatGptChatPathname,
  normalizeChatGptPathname,
} from '../chatgpt/reader';

export { isSupportedChatGptChatPathname, normalizeChatGptPathname };
import {
  hasActiveHostModalOverlay,
  isElementVisible,
  isInsideGcbUi,
  isInsideHostModalDialog,
} from './dom';
import { GEMINI_SELECTORS } from '../gemini/selectors';

/**
 * Normalizes a Gemini Web pathname by stripping Google multi-account prefixes (`/u/0/`, `/u/1/`)
 * and trailing slashes.
 */
export function normalizeGeminiPathname(pathname: string): string {
  const withoutAccount = pathname.replace(/^\/u\/\d+(?=\/|$)/, '') || '/';
  const cleaned = withoutAccount.replace(/\/+$/, '');
  return cleaned || '/';
}

/**
 * Strict URL allowlist for Gemini Web conversation pages that host a prompt composer.
 * Explicitly excludes utility/account/info routes such as `/usage`, `/settings`, `/gems`,
 * `/extensions`, `/updates`, `/faq`, `/mystuff`, `/saved-info`, `/share/*`, etc.
 */
export function isSupportedGeminiChatPathname(pathname: string): boolean {
  const norm = normalizeGeminiPathname(pathname);
  if (norm === '/' || norm === '/app' || norm.startsWith('/app/')) {
    return true;
  }
  // Individual Gem chat pages: `/gem/<gemId>` or `/gem/<gemId>/<conversationId>`
  // Excludes `/gems` (Gem manager) and `/gem/create` / `/gem/edit`.
  if (/^\/gem\/(?!create(?:\/|$)|edit(?:\/|$))[^/]+(?:\/[^/]+)?$/i.test(norm)) {
    return true;
  }
  return false;
}

/**
 * Strict URL allowlist for Google AI Studio prompt / build chat pages that host a composer.
 * Explicitly excludes utility/management routes such as `/apikey`, `/usage`, `/billing`,
 * `/library`, `/logs`, `/settings`, `/plan_information`, `/live`, `/tune`, etc.
 */
export function isSupportedAIStudioChatPathname(pathname: string): boolean {
  const norm = normalizeAIStudioPathname(pathname);
  if (
    norm === '/' ||
    norm === '/app' ||
    norm === '/prompts' ||
    norm.startsWith('/prompts/') ||
    norm === '/app/prompts' ||
    norm.startsWith('/app/prompts/') ||
    norm === '/apps' ||
    norm.startsWith('/apps/') ||
    norm === '/app/apps' ||
    norm.startsWith('/app/apps/')
  ) {
    return true;
  }
  return false;
}

/**
 * Checks whether `rawUrl` is a supported conversation URL for `platform`.
 */
export function isSupportedModelPageUrl(
  platform: WebModelPlatform,
  rawUrl: string | undefined,
): boolean {
  if (!rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    if (platform === 'gemini') {
      return parsed.hostname === 'gemini.google.com' && isSupportedGeminiChatPathname(parsed.pathname);
    }
    if (platform === 'aistudio') {
      return parsed.hostname === 'aistudio.google.com' && isSupportedAIStudioChatPathname(parsed.pathname);
    }
    return parsed.hostname === 'chatgpt.com' && isSupportedChatGptChatPathname(parsed.pathname);
  } catch {
    return false;
  }
}

/**
 * Detects the supported model platform from `rawUrl`, returning `null` for non-chat pages
 * (such as `https://gemini.google.com/usage` or `https://aistudio.google.com/apikey`).
 */
export function detectSupportedPlatformFromUrl(
  rawUrl: string | undefined,
): WebModelPlatform | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.hostname === 'gemini.google.com') {
      return isSupportedGeminiChatPathname(parsed.pathname) ? 'gemini' : null;
    }
    if (parsed.hostname === 'aistudio.google.com') {
      return isSupportedAIStudioChatPathname(parsed.pathname) ? 'aistudio' : null;
    }
    if (parsed.hostname === 'chatgpt.com') {
      return isSupportedChatGptChatPathname(parsed.pathname) ? 'chatgpt' : null;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Detects whether the live DOM currently exposes a visible, usable chat composer input.
 */
export function hasVisibleModelComposer(
  doc: Document,
  platform: WebModelPlatform,
): boolean {
  if (platform === 'aistudio') {
    return Boolean(findAIStudioComposer(doc));
  }
  if (platform === 'chatgpt') {
    return Boolean(findChatGptComposer(doc));
  }
  for (const sel of GEMINI_SELECTORS.composerInputs) {
    const matches = doc.querySelectorAll<HTMLElement>(sel);
    for (const el of matches) {
      if (isInsideGcbUi(el) || isInsideHostModalDialog(el)) continue;
      if (isElementVisible(el)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Strict combined check: page URL must be on a supported chat route AND a visible composer must exist.
 */
export function isLiveModelPageSupported(
  platform: WebModelPlatform,
  rawUrl: string | undefined,
  doc: Document,
): boolean {
  return isSupportedModelPageUrl(platform, rawUrl) && hasVisibleModelComposer(doc, platform);
}

export interface PageSupportWatcherOptions {
  platform: WebModelPlatform;
  doc?: Document;
  win?: Window;
  getHref?: () => string;
  /** Grace period before dropping support when URL stays valid but composer temporarily unmounts during SPA chat switch. */
  composerLossGraceMs?: number;
  pollIntervalMs?: number;
  mutationThrottleMs?: number;
  onChange: (supported: boolean) => void;
}

export interface PageSupportWatcherHandle {
  isSupported(): boolean;
  recheck(): boolean;
  dispose(): void;
}

/**
 * Watches SPA route transitions and DOM composer mounting to keep in-page workbench availability
 * strictly gated on real chat pages:
 * - Unsupported URLs (e.g. `/usage`, `/settings`, `/apikey`) disable support immediately (0 ms).
 * - Supported URLs enable support immediately once a visible composer appears.
 * - Supported URLs whose composer briefly unmounts during SPA thread switches wait `composerLossGraceMs`
 *   before disabling, preventing flicker while still hiding on error/logged-out screens.
 */
export function watchSupportedModelPage(
  options: PageSupportWatcherOptions,
): PageSupportWatcherHandle {
  const doc = options.doc ?? document;
  const win = options.win ?? window;
  const getHref = options.getHref ?? (() => win.location.href);
  const composerLossGraceMs = Math.max(0, options.composerLossGraceMs ?? 2000);
  const pollIntervalMs = Math.max(100, options.pollIntervalMs ?? 800);
  const mutationThrottleMs = Math.max(20, options.mutationThrottleMs ?? 150);

  let supported = isLiveModelPageSupported(options.platform, getHref(), doc);
  let composerMissingSinceMs: number | null = null;
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  let throttleTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const clearGraceTimer = () => {
    if (graceTimer) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
  };

  const setSupported = (next: boolean) => {
    if (next === supported) return;
    supported = next;
    options.onChange(supported);
  };

  const evaluate = (): boolean => {
    if (disposed) return supported;
    const href = getHref();
    const urlOk = isSupportedModelPageUrl(options.platform, href);
    if (!urlOk) {
      composerMissingSinceMs = null;
      clearGraceTimer();
      setSupported(false);
      return supported;
    }

    const composerOk = hasVisibleModelComposer(doc, options.platform);
    if (composerOk) {
      composerMissingSinceMs = null;
      clearGraceTimer();
      setSupported(true);
      return supported;
    }

    // URL is allowed, but no visible composer right now.
    if (!supported) {
      // Never turn on before a composer actually exists.
      composerMissingSinceMs = null;
      clearGraceTimer();
      return supported;
    }

    // Previously supported on a valid chat URL:
    // Never collapse the workbench while a host modal overlay (e.g. Rename/Delete/Share dialog) is open.
    if (hasActiveHostModalOverlay(doc)) {
      composerMissingSinceMs = null;
      clearGraceTimer();
      return supported;
    }

    // Previously supported on a valid chat URL: allow brief SPA transition grace.
    if (composerLossGraceMs === 0) {
      composerMissingSinceMs = null;
      clearGraceTimer();
      setSupported(false);
      return supported;
    }

    const now = Date.now();
    if (composerMissingSinceMs === null) {
      composerMissingSinceMs = now;
    }
    const elapsed = now - composerMissingSinceMs;
    if (elapsed >= composerLossGraceMs) {
      composerMissingSinceMs = null;
      clearGraceTimer();
      setSupported(false);
    } else if (!graceTimer) {
      graceTimer = setTimeout(() => {
        graceTimer = null;
        evaluate();
      }, composerLossGraceMs - elapsed);
    }
    return supported;
  };

  const scheduleEvaluate = () => {
    if (disposed || throttleTimer) return;
    throttleTimer = setTimeout(() => {
      throttleTimer = null;
      evaluate();
    }, mutationThrottleMs);
  };

  const onNavEvent = () => {
    evaluate();
  };

  win.addEventListener('popstate', onNavEvent);
  win.addEventListener('hashchange', onNavEvent);

  let observer: MutationObserver | null = null;
  if (typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        const target = m.target;
        if (target instanceof Element && isInsideGcbUi(target)) {
          continue;
        }
        scheduleEvaluate();
        break;
      }
    });
    const observeRoot = doc.body ?? doc.documentElement;
    if (observeRoot) {
      observer.observe(observeRoot, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['hidden', 'style', 'class', 'aria-hidden'],
      });
    }
  }

  const pollHandle = setInterval(() => {
    evaluate();
  }, pollIntervalMs);

  return {
    isSupported: () => supported,
    recheck: evaluate,
    dispose() {
      disposed = true;
      clearGraceTimer();
      if (throttleTimer) {
        clearTimeout(throttleTimer);
        throttleTimer = null;
      }
      clearInterval(pollHandle);
      observer?.disconnect();
      win.removeEventListener('popstate', onNavEvent);
      win.removeEventListener('hashchange', onNavEvent);
    },
  };
}
