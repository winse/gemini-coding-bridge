export interface ContentScriptLifecycleLike {
  readonly isInvalid?: boolean;
  onInvalidated?: (callback: () => void) => unknown;
}

export interface ContentScriptContextGuard {
  isValid(): boolean;
  getRuntimeId(): string | null;
  markInvalidated(): void;
  onInvalidated(cleanup: () => void): () => void;
  sendMessage<T = unknown>(msg: unknown): Promise<T | undefined>;
  safeSendResponse(sendResponse: (response?: unknown) => void, payload: unknown): void;
}

const CONTEXT_INVALIDATED_RE = /extension context invalidated/i;

export function isExtensionContextInvalidatedError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === 'string') {
    return CONTEXT_INVALIDATED_RE.test(err);
  }
  if (err instanceof Error) {
    return CONTEXT_INVALIDATED_RE.test(err.message);
  }
  if (typeof err === 'object' && 'message' in err) {
    const message = (err as { message?: unknown }).message;
    return typeof message === 'string' && CONTEXT_INVALIDATED_RE.test(message);
  }
  return false;
}

export function getExtensionRuntimeId(): string | null {
  try {
    if (typeof chrome === 'undefined') return null;
    const id = chrome.runtime?.id;
    return typeof id === 'string' && id.length > 0 ? id : null;
  } catch {
    return null;
  }
}

export function isExtensionContextValid(): boolean {
  return getExtensionRuntimeId() !== null;
}

/**
 * Guards content-script Chrome API calls and coordinates deterministic teardown when
 * the extension is reloaded, updated, disabled, or replaced by a newer content script.
 *
 * In Chrome MV3, calling `chrome.runtime.sendMessage(...)` after an extension reload
 * throws a synchronous `Error: Extension context invalidated.` BEFORE returning a Promise,
 * bypassing `.catch(...)`. This guard catches both synchronous throws and async rejections,
 * verifies `chrome.runtime.id`, and runs all registered cleanup callbacks once.
 */
export function createContentScriptContextGuard(
  ctx?: ContentScriptLifecycleLike,
): ContentScriptContextGuard {
  let invalidated = false;
  const cleanups = new Set<() => void>();

  const markInvalidated = (): void => {
    if (invalidated) return;
    invalidated = true;
    const pending = Array.from(cleanups).reverse();
    cleanups.clear();
    for (const cleanup of pending) {
      try {
        cleanup();
      } catch {
        // Ignore teardown failures after context invalidation
      }
    }
  };

  const isContextFlagInvalid = (): boolean => {
    if (!ctx) return false;
    try {
      return Boolean(ctx.isInvalid);
    } catch {
      return true;
    }
  };

  const isValid = (): boolean => {
    if (invalidated) return false;
    if (isContextFlagInvalid() || !isExtensionContextValid()) {
      markInvalidated();
      return false;
    }
    return true;
  };

  const getRuntimeId = (): string | null => {
    if (invalidated || isContextFlagInvalid()) {
      markInvalidated();
      return null;
    }
    const id = getExtensionRuntimeId();
    if (!id) {
      markInvalidated();
      return null;
    }
    return id;
  };

  const onInvalidated = (cleanup: () => void): (() => void) => {
    if (invalidated) {
      try {
        cleanup();
      } catch {
        // Ignore late cleanup errors
      }
      return () => undefined;
    }
    cleanups.add(cleanup);
    return () => {
      cleanups.delete(cleanup);
    };
  };

  if (ctx?.onInvalidated) {
    try {
      ctx.onInvalidated(() => {
        markInvalidated();
      });
    } catch {
      markInvalidated();
    }
  }

  const sendMessage = <T = unknown>(msg: unknown): Promise<T | undefined> => {
    if (!isValid()) {
      return Promise.resolve(undefined);
    }
    try {
      const maybePromise = chrome.runtime.sendMessage(msg) as Promise<T> | undefined;
      return Promise.resolve(maybePromise).catch((err) => {
        if (isExtensionContextInvalidatedError(err) || !isExtensionContextValid()) {
          markInvalidated();
        }
        return undefined;
      });
    } catch (err) {
      if (isExtensionContextInvalidatedError(err) || !isExtensionContextValid()) {
        markInvalidated();
      }
      return Promise.resolve(undefined);
    }
  };

  const safeSendResponse = (
    sendResponse: (response?: unknown) => void,
    payload: unknown,
  ): void => {
    if (!isValid()) return;
    try {
      sendResponse(payload);
    } catch (err) {
      if (isExtensionContextInvalidatedError(err) || !isExtensionContextValid()) {
        markInvalidated();
      }
    }
  };

  return {
    isValid,
    getRuntimeId,
    markInvalidated,
    onInvalidated,
    sendMessage,
    safeSendResponse,
  };
}
