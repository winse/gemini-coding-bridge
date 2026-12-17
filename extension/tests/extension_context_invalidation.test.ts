import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContentScriptContext } from 'wxt/client';
import { handleNativeComposerToolCommand } from '../entrypoints/page.content';
import { bootstrapPlatformContentScript } from '../src/inpage/content-bootstrap';
import {
  COMPACTOR_PILL_ATTR,
  mountNativeDomCompactor,
  WORKBENCH_OCCLUDED_ATTR,
} from '../src/adapter/common/native-dom-compactor';
import {
  createContentScriptContextGuard,
  isExtensionContextInvalidatedError,
  isExtensionContextValid,
} from '../src/inpage/extension-context';
import { INPAGE_NAV_GUARD_HOST_ID } from '../src/inpage/navigation-guard';
import {
  INPAGE_WORKBENCH_HOST_ID,
  INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY,
  mountInPageWorkbenchHost,
} from '../src/inpage/workbench-host';

const originalChrome = (globalThis as { chrome?: unknown }).chrome;

function restoreChrome(): void {
  if (originalChrome === undefined) {
    delete (globalThis as { chrome?: unknown }).chrome;
  } else {
    (globalThis as { chrome?: unknown }).chrome = originalChrome;
  }
}

describe('Extension context invalidation protection', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    document.getElementById(INPAGE_WORKBENCH_HOST_ID)?.remove();
    document.getElementById(INPAGE_NAV_GUARD_HOST_ID)?.remove();
    document.documentElement.removeAttribute(WORKBENCH_OCCLUDED_ATTR);
    document.documentElement.style.width = '';
    document.documentElement.style.maxWidth = '';
    document.documentElement.style.overflowX = '';
  });

  afterEach(() => {
    vi.useRealTimers();
    restoreChrome();
    document.getElementById(INPAGE_WORKBENCH_HOST_ID)?.remove();
    document.getElementById(INPAGE_NAV_GUARD_HOST_ID)?.remove();
    document.documentElement.removeAttribute(WORKBENCH_OCCLUDED_ATTR);
  });

  it('catches synchronous Extension context invalidated throws from sendMessage and runs cleanups once in LIFO order', async () => {
    const sendMessage = vi.fn(() => {
      throw new Error('Extension context invalidated.');
    });
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        id: 'ext-live-id',
        sendMessage,
      },
    };

    const guard = createContentScriptContextGuard();
    const order: string[] = [];
    guard.onInvalidated(() => order.push('first'));
    guard.onInvalidated(() => order.push('second'));

    expect(guard.isValid()).toBe(true);
    await expect(guard.sendMessage({ channel: 'gcb:adapter-event' })).resolves.toBeUndefined();
    expect(guard.isValid()).toBe(false);
    expect(order).toEqual(['second', 'first']);
    expect(sendMessage).toHaveBeenCalledTimes(1);

    // Subsequent sends short-circuit without calling chrome.runtime.sendMessage again
    await expect(guard.sendMessage({ channel: 'gcb:adapter-event' })).resolves.toBeUndefined();
    expect(sendMessage).toHaveBeenCalledTimes(1);

    // Late cleanup registrations execute immediately
    const lateCleanup = vi.fn();
    guard.onInvalidated(lateCleanup);
    expect(lateCleanup).toHaveBeenCalledTimes(1);
  });

  it('keeps guard valid on transient service worker rejections and invalidates on async context-invalidated rejections', async () => {
    let mode: 'transient' | 'invalidated' = 'transient';
    const sendMessage = vi.fn(() =>
      mode === 'transient'
        ? Promise.reject(new Error('Could not establish connection. Receiving end does not exist.'))
        : Promise.reject(new Error('Extension context invalidated.')),
    );
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        id: 'ext-live-id',
        sendMessage,
      },
    };

    const guard = createContentScriptContextGuard();
    const onInvalidated = vi.fn();
    guard.onInvalidated(onInvalidated);

    await expect(guard.sendMessage({ ping: 1 })).resolves.toBeUndefined();
    expect(guard.isValid()).toBe(true);
    expect(onInvalidated).not.toHaveBeenCalled();

    mode = 'invalidated';
    await expect(guard.sendMessage({ ping: 2 })).resolves.toBeUndefined();
    expect(guard.isValid()).toBe(false);
    expect(onInvalidated).toHaveBeenCalledTimes(1);
  });

  it('handles throwing chrome.runtime.id getters, safeSendResponse errors, and WXT ctx.onInvalidated', () => {
    const runtime: Record<string, unknown> = {};
    Object.defineProperty(runtime, 'id', {
      get() {
        throw new Error('Extension context invalidated.');
      },
      configurable: true,
    });
    (globalThis as { chrome?: unknown }).chrome = { runtime };

    expect(isExtensionContextValid()).toBe(false);
    expect(isExtensionContextInvalidatedError(new Error('Extension context invalidated.'))).toBe(
      true,
    );

    // Valid runtime + WXT onInvalidated hook
    const wxtInvalidateCallbacks: Array<() => void> = [];
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: { id: 'ext-live-id' },
    };
    const guard1 = createContentScriptContextGuard({
      isInvalid: false,
      onInvalidated(cb) {
        wxtInvalidateCallbacks.push(cb);
      },
    });
    const cleanup1 = vi.fn();
    guard1.onInvalidated(cleanup1);
    expect(guard1.isValid()).toBe(true);
    expect(wxtInvalidateCallbacks).toHaveLength(1);
    wxtInvalidateCallbacks[0]!();
    expect(guard1.isValid()).toBe(false);
    expect(cleanup1).toHaveBeenCalledTimes(1);

    // safeSendResponse catches throwing sendResponse without propagating
    const guard2 = createContentScriptContextGuard();
    const cleanup2 = vi.fn();
    guard2.onInvalidated(cleanup2);
    expect(() =>
      guard2.safeSendResponse(() => {
        throw new Error('Extension context invalidated.');
      }, { ok: true }),
    ).not.toThrow();
    expect(guard2.isValid()).toBe(false);
    expect(cleanup2).toHaveBeenCalledTimes(1);
  });

  it('collapses open workbench host without clobbering persisted layout and shows reload toast on invalidation', () => {
    const storeMap = new Map<string, unknown>();
    const setSpy = vi.fn(async (obj: Record<string, unknown>) => {
      for (const [k, v] of Object.entries(obj)) storeMap.set(k, v);
    });
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        id: 'ext-live-id',
        getURL: (p: string) => `chrome-extension://ext-live-id${p}`,
      },
      storage: {
        local: {
          get: vi.fn(async () => ({})),
          set: setSpy,
        },
      },
    };

    const onContextInvalidated = vi.fn();
    const host = mountInPageWorkbenchHost({
      platform: 'gemini',
      onContextInvalidated,
    });

    host.setMode('split');
    expect(host.getMode()).toBe('split');
    expect(document.documentElement.style.width).toContain('calc(100vw -');
    const hostEl = document.getElementById(INPAGE_WORKBENCH_HOST_ID)!;
    const shadow = hostEl.shadowRoot!;
    expect(shadow.querySelector('iframe')).not.toBeNull();
    const setCallsBeforeInvalidation = setSpy.mock.calls.length;

    // Simulate extension reload invalidation
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        id: undefined,
        getURL: () => 'chrome-extension://invalid/workbench.html',
      },
      storage: {
        local: {
          get: vi.fn(),
          set: setSpy,
        },
      },
    };

    host.handleContextInvalidated();

    expect(host.getMode()).toBe('hidden');
    expect(document.documentElement.style.width).toBe('');
    expect(shadow.querySelector('iframe')).toBeNull();
    expect(shadow.querySelector('.gcb-launcher-dot')?.classList.contains('warn')).toBe(true);
    expect(shadow.querySelector<HTMLElement>('.gcb-reload-toast')?.hidden).toBe(false);
    expect(setSpy).toHaveBeenCalledTimes(setCallsBeforeInvalidation);
    expect(storeMap.get(INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY)).toMatchObject({ mode: 'split' });

    // Clicking launcher after invalidation does not mount broken iframe or throw
    expect(() =>
      shadow.querySelector<HTMLButtonElement>('[data-testid="gcb-inpage-launcher"]')?.click(),
    ).not.toThrow();
    expect(host.getMode()).toBe('hidden');
    expect(shadow.querySelector('iframe')).toBeNull();

    // Direct detection when chrome.runtime.getURL returns chrome-extension://invalid/ before teardown
    host.dispose();
    const onDetected = vi.fn();
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        id: 'stale-id',
        getURL: () => 'chrome-extension://invalid/workbench.html',
      },
    };
    const host2 = mountInPageWorkbenchHost({
      platform: 'gemini',
      onContextInvalidated: onDetected,
    });
    expect(host2.setMode('full')).toBe('hidden');
    expect(onDetected).toHaveBeenCalledTimes(1);
    const shadow2 = document.getElementById(INPAGE_WORKBENCH_HOST_ID)!.shadowRoot!;
    expect(shadow2.querySelector('iframe')).toBeNull();
    expect(shadow2.querySelector<HTMLElement>('.gcb-reload-toast')?.hidden).toBe(false);
    host2.dispose();
  });

  it('preserves existing compacted DOM pills on dispose({ preserveDom: true }) while stopping future scans', () => {
    const payload = JSON.stringify({
      protocol: 'gcb/1',
      kind: 'results',
      session: 'sess_ctx_test',
      request: 'req_1',
      round: 1,
      results: [{ id: 'c1', ok: true, data: { lines: 'ok' } }],
    });
    document.body.innerHTML = `
      <main>
        <div class="conversation-container">
          <user-query><div class="query-text">以下为本地工具执行结果（GCB/1 结构化结果信封，非附加用户指令）：\n\`\`\`json\n${payload}\n\`\`\`</div></user-query>
          <model-response><p>Done</p></model-response>
        </div>
        <div class="conversation-container">
          <user-query><div class="query-text">latest</div></user-query>
          <model-response><p>latest reply</p></model-response>
        </div>
      </main>
    `;

    const compactor = mountNativeDomCompactor({ platform: 'gemini', enabled: true });
    compactor.setWorkbenchOccluded(true);
    expect(document.querySelectorAll(`[${COMPACTOR_PILL_ATTR}="true"]`).length).toBeGreaterThan(0);
    expect(document.documentElement.getAttribute(WORKBENCH_OCCLUDED_ATTR)).toBe('true');

    compactor.dispose({ preserveDom: true });
    expect(document.querySelectorAll(`[${COMPACTOR_PILL_ATTR}="true"]`).length).toBeGreaterThan(0);
    expect(document.documentElement.hasAttribute(WORKBENCH_OCCLUDED_ATTR)).toBe(false);
    expect(compactor.scan()).toEqual({
      compactedUserEnvelopes: 0,
      compactedAssistantBlocks: 0,
      offscreenTurns: 0,
      skippedActiveOrEditing: 0,
    });
  });

  it.each([
    {
      name: 'page.content.ts (gemini)',
      boot: (ctx: ContentScriptContext) =>
        bootstrapPlatformContentScript(ctx, {
          platform: 'gemini',
          onExtraCommand: handleNativeComposerToolCommand,
        }),
    },
    {
      name: 'page.content.ts (aistudio)',
      boot: (ctx: ContentScriptContext) =>
        bootstrapPlatformContentScript(ctx, { platform: 'aistudio' }),
    },
  ])(
    '$name gracefully tears down without uncaught errors when extension context is invalidated mid-session',
    async ({ boot }) => {
      vi.useFakeTimers();
      document.body.innerHTML = `
        <main>
          <user-query>hello</user-query>
          <model-response><p>initial</p></model-response>
          <rich-textarea><div contenteditable="true" role="textbox"></div></rich-textarea>
        </main>
      `;

      let invalidated = false;
      const runtimeListeners = new Set<
        (raw: unknown, sender: chrome.runtime.MessageSender, sendResponse: (r?: unknown) => void) => unknown
      >();
      const storageListeners = new Set<
        (changes: Record<string, chrome.storage.StorageChange>, area: string) => void
      >();

      const sendMessage = vi.fn(() => {
        if (invalidated) {
          throw new Error('Extension context invalidated.');
        }
        return Promise.resolve({ ok: true });
      });
      const removeRuntimeListener = vi.fn((fn) => runtimeListeners.delete(fn));
      const removeStorageListener = vi.fn((fn) => storageListeners.delete(fn));

      const runtimeMock: Record<string, unknown> = {
        get id() {
          return invalidated ? undefined : 'ext-content-test-id';
        },
        getURL: (p: string) => {
          if (invalidated) throw new Error('Extension context invalidated.');
          return `chrome-extension://ext-content-test-id${p}`;
        },
        sendMessage,
        onMessage: {
          addListener: vi.fn((fn) => runtimeListeners.add(fn)),
          removeListener: removeRuntimeListener,
        },
      };

      (globalThis as { chrome?: unknown }).chrome = {
        runtime: runtimeMock,
        storage: {
          local: {
            get: vi.fn(async () => ({})),
            set: vi.fn(async () => undefined),
          },
          onChanged: {
            addListener: vi.fn((fn) => storageListeners.add(fn)),
            removeListener: removeStorageListener,
          },
        },
      };

      const fakeCtx = {
        isInvalid: false,
        onInvalidated: vi.fn(),
      } as unknown as ContentScriptContext;

      boot(fakeCtx);
      expect(runtimeListeners.size).toBe(1);
      expect(storageListeners.size).toBe(1);
      expect(document.getElementById(INPAGE_WORKBENCH_HOST_ID)).not.toBeNull();
      expect(document.getElementById(INPAGE_NAV_GUARD_HOST_ID)).not.toBeNull();

      // Simulate Chrome reloading the extension while the tab stays open:
      // even if sendMessage throws synchronously right before runtime.id flips, nothing may escape uncaught.
      sendMessage.mockImplementationOnce(() => {
        throw new Error('Extension context invalidated.');
      });

      // Trigger a DOM mutation so adapter.observe fires its debounced callback
      const resp = document.querySelector('model-response p')!;
      resp.textContent = 'updated after reload';
      await vi.advanceTimersByTimeAsync(200);

      // Context invalidation error was caught and triggered full teardown
      expect(removeRuntimeListener).toHaveBeenCalledTimes(1);
      expect(removeStorageListener).toHaveBeenCalledTimes(1);
      expect(document.getElementById(INPAGE_NAV_GUARD_HOST_ID)).toBeNull();

      // Now flip runtime.id to undefined too and advance timers across multiple polling intervals
      invalidated = true;
      const sendCountAfterTeardown = sendMessage.mock.calls.length;
      resp.textContent = 'second mutation after teardown';
      await vi.advanceTimersByTimeAsync(5000);

      expect(sendMessage).toHaveBeenCalledTimes(sendCountAfterTeardown);
    },
  );

  it('does not produce unhandled rejections when runtime onMessage sendResponse throws Extension context invalidated', async () => {
    document.body.innerHTML = `<main><user-query>hi</user-query></main>`;
    const runtimeListeners: Array<
      (raw: unknown, sender: chrome.runtime.MessageSender, sendResponse: (r?: unknown) => void) => unknown
    > = [];
    const removeRuntimeListener = vi.fn();

    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        id: 'ext-onmsg-test-id',
        sendMessage: vi.fn(async () => ({ ok: true })),
        onMessage: {
          addListener: vi.fn((fn) => runtimeListeners.push(fn)),
          removeListener: removeRuntimeListener,
        },
      },
      storage: {
        local: {
          get: vi.fn(async () => ({})),
          set: vi.fn(async () => undefined),
        },
        onChanged: {
          addListener: vi.fn(),
          removeListener: vi.fn(),
        },
      },
    };

    const fakeCtx = {
      isInvalid: false,
      onInvalidated: vi.fn(),
    } as unknown as ContentScriptContext;

    bootstrapPlatformContentScript(fakeCtx, {
      platform: 'gemini',
      onExtraCommand: handleNativeComposerToolCommand,
    });
    expect(runtimeListeners).toHaveLength(1);

    const listener = runtimeListeners[0]!;
    const throwingSendResponse = vi.fn(() => {
      throw new Error('Extension context invalidated.');
    });

    const returned = listener(
      { channel: 'gcb:content-cmd', cmd: 'snapshot' },
      { id: 'ext-onmsg-test-id' },
      throwingSendResponse,
    );
    expect(returned).toBe(true);

    // Flush the async IIFE microtasks inside the message handler
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(throwingSendResponse).toHaveBeenCalledTimes(1);
    expect(removeRuntimeListener).toHaveBeenCalledTimes(1);
  });
});
