import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  installBackgroundKeepAlive,
  KEEPALIVE_ATTR,
  KEEPALIVE_SESSION_KEY,
  setBackgroundKeepAliveFlag,
  type BackgroundKeepAliveHandle,
} from '../src/inpage/background-keepalive';

/**
 * Simulates a Chrome background tab (`chrome.tabs.create({ active: false })`): the document is
 * hidden and native requestAnimationFrame callbacks never fire.
 */
describe('background worker tab keep-alive shim', () => {
  let realHidden = true;
  let originalVisibilityDesc: PropertyDescriptor | undefined;
  let originalHiddenDesc: PropertyDescriptor | undefined;
  let originalRaf: typeof window.requestAnimationFrame;
  let originalCancelRaf: typeof window.cancelAnimationFrame;
  let nativeRaf: ReturnType<typeof vi.fn>;
  let nativeCancelRaf: ReturnType<typeof vi.fn>;
  let handle: BackgroundKeepAliveHandle | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    realHidden = true;
    const proto = Document.prototype as unknown as Record<string, unknown>;
    originalVisibilityDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState');
    originalHiddenDesc = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
    Object.defineProperty(proto, 'visibilityState', {
      configurable: true,
      get: () => (realHidden ? 'hidden' : 'visible'),
    });
    Object.defineProperty(proto, 'hidden', {
      configurable: true,
      get: () => realHidden,
    });
    originalRaf = window.requestAnimationFrame;
    originalCancelRaf = window.cancelAnimationFrame;
    let nextNativeId = 100;
    nativeRaf = vi.fn(() => nextNativeId++);
    nativeCancelRaf = vi.fn();
    window.requestAnimationFrame = nativeRaf as unknown as typeof window.requestAnimationFrame;
    window.cancelAnimationFrame = nativeCancelRaf as unknown as typeof window.cancelAnimationFrame;
    document.documentElement.removeAttribute(KEEPALIVE_ATTR);
    window.sessionStorage.clear();
  });

  afterEach(() => {
    handle?.dispose();
    handle = null;
    window.requestAnimationFrame = originalRaf;
    window.cancelAnimationFrame = originalCancelRaf;
    if (originalVisibilityDesc) {
      Object.defineProperty(Document.prototype, 'visibilityState', originalVisibilityDesc);
    }
    if (originalHiddenDesc) {
      Object.defineProperty(Document.prototype, 'hidden', originalHiddenDesc);
    }
    document.documentElement.removeAttribute(KEEPALIVE_ATTR);
    window.sessionStorage.clear();
    vi.useRealTimers();
  });

  it('stays fully passive on normal (non-worker) tabs', () => {
    handle = installBackgroundKeepAlive(window, document);
    expect(handle).not.toBeNull();
    expect(document.visibilityState).toBe('hidden');
    expect(document.hidden).toBe(true);

    const cb = vi.fn();
    window.requestAnimationFrame(cb);
    expect(nativeRaf).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1000);
    expect(cb).not.toHaveBeenCalled();

    const pageListener = vi.fn();
    document.addEventListener('visibilitychange', pageListener);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(pageListener).toHaveBeenCalledTimes(1);
    document.removeEventListener('visibilitychange', pageListener);
  });

  it('spoofs visibility and drives rAF via timers once the tab is marked as a worker', () => {
    handle = installBackgroundKeepAlive(window, document);
    setBackgroundKeepAliveFlag(document, true);
    expect(window.sessionStorage.getItem(KEEPALIVE_SESSION_KEY)).toBe('1');
    expect(handle!.isActive()).toBe(true);
    expect(document.visibilityState).toBe('visible');
    expect(document.hidden).toBe(false);
    expect(document.hasFocus()).toBe(true);

    const cb = vi.fn();
    window.requestAnimationFrame(cb);
    expect(nativeRaf).not.toHaveBeenCalled();
    vi.advanceTimersByTime(20);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(typeof cb.mock.calls[0]![0]).toBe('number');

    const cancelled = vi.fn();
    const id = window.requestAnimationFrame(cancelled);
    window.cancelAnimationFrame(id);
    vi.advanceTimersByTime(50);
    expect(cancelled).not.toHaveBeenCalled();
  });

  it('swallows native hidden visibilitychange events for worker tabs', () => {
    handle = installBackgroundKeepAlive(window, document);
    setBackgroundKeepAliveFlag(document, true);
    const pageListener = vi.fn();
    document.addEventListener('visibilitychange', pageListener);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(pageListener).not.toHaveBeenCalled();
    document.removeEventListener('visibilitychange', pageListener);
  });

  it('re-homes rAF callbacks that stalled before the worker flag was applied', async () => {
    handle = installBackgroundKeepAlive(window, document);
    const stalled = vi.fn();
    window.requestAnimationFrame(stalled);
    expect(nativeRaf).toHaveBeenCalledTimes(1);

    const pageListener = vi.fn(() => document.visibilityState);
    document.addEventListener('visibilitychange', pageListener);

    setBackgroundKeepAliveFlag(document, true);
    // MutationObserver callbacks are microtasks
    await Promise.resolve();
    await Promise.resolve();

    expect(nativeCancelRaf).toHaveBeenCalledWith(100);
    expect(pageListener).toHaveBeenCalledTimes(1);
    expect(pageListener.mock.results[0]!.value).toBe('visible');
    vi.advanceTimersByTime(20);
    expect(stalled).toHaveBeenCalledTimes(1);
    document.removeEventListener('visibilitychange', pageListener);
  });

  it('restores the worker flag from sessionStorage after an in-tab reload', () => {
    window.sessionStorage.setItem(KEEPALIVE_SESSION_KEY, '1');
    handle = installBackgroundKeepAlive(window, document);
    expect(document.documentElement.getAttribute(KEEPALIVE_ATTR)).toBe('1');
    expect(document.visibilityState).toBe('visible');
  });

  it('uses native behaviour whenever the worker tab is actually visible', () => {
    handle = installBackgroundKeepAlive(window, document);
    setBackgroundKeepAliveFlag(document, true);
    realHidden = false;
    expect(handle!.isActive()).toBe(false);
    window.requestAnimationFrame(vi.fn());
    expect(nativeRaf).toHaveBeenCalledTimes(1);

    setBackgroundKeepAliveFlag(document, false);
    expect(window.sessionStorage.getItem(KEEPALIVE_SESSION_KEY)).toBeNull();
    realHidden = true;
    expect(document.visibilityState).toBe('hidden');
  });

  it('installs only once per window', () => {
    handle = installBackgroundKeepAlive(window, document);
    expect(installBackgroundKeepAlive(window, document)).toBeNull();
  });
});
