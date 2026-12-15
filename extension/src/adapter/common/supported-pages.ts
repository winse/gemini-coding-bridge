import {
  detectPlatformFromSupportedUrl,
  isSupportedAIStudioChatPathname,
  isSupportedGeminiChatPathname,
  isSupportedPlatformUrl,
  normalizeGoogleAccountPathname,
  normalizeStandardPathname,
  WebModelPlatform,
} from '../../platform/registry';
import { getPlatformDomDriver } from '../registry';
import { hasActiveHostModalOverlay, isInsideGcbUi } from './dom';

export { isSupportedAIStudioChatPathname, isSupportedGeminiChatPathname };

export const normalizeGeminiPathname = normalizeGoogleAccountPathname;
export { normalizeStandardPathname };

export function isSupportedModelPageUrl(
  platform: WebModelPlatform,
  rawUrl: string | undefined,
): boolean {
  return isSupportedPlatformUrl(platform, rawUrl);
}

export function detectSupportedPlatformFromUrl(
  rawUrl: string | undefined,
): WebModelPlatform | null {
  return detectPlatformFromSupportedUrl(rawUrl);
}

export function hasVisibleModelComposer(
  doc: Document,
  platform: WebModelPlatform,
): boolean {
  return Boolean(getPlatformDomDriver(platform).findComposer(doc));
}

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

    if (!supported) {
      composerMissingSinceMs = null;
      clearGraceTimer();
      return supported;
    }

    if (hasActiveHostModalOverlay(doc)) {
      composerMissingSinceMs = null;
      clearGraceTimer();
      return supported;
    }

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
