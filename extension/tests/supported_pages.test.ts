// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  detectPlatformFromUrl,
  detectTrustedModelPlatform,
  isTrustedGeminiTabSender,
  resolveEmbeddedHostModelTab,
} from '../entrypoints/background';
import {
  detectSupportedPlatformFromUrl,
  hasVisibleModelComposer,
  isLiveModelPageSupported,
  isSupportedAIStudioChatPathname,
  isSupportedGeminiChatPathname,
  isSupportedModelPageUrl,
  watchSupportedModelPage,
} from '../src/adapter/common/supported-pages';
import {
  INPAGE_WORKBENCH_HOST_ID,
  INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY,
  mountInPageWorkbenchHost,
} from '../src/inpage/workbench-host';

describe('strict supported model page detection', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
    document.getElementById(INPAGE_WORKBENCH_HOST_ID)?.remove();
  });

  it('allows only real Gemini chat routes and rejects /usage and other utility pages', () => {
    const allowed = [
      'https://gemini.google.com/',
      'https://gemini.google.com/app',
      'https://gemini.google.com/app/abc123',
      'https://gemini.google.com/u/0/app',
      'https://gemini.google.com/u/1/app/conv_xyz-9',
      'https://gemini.google.com/gem/coding-helper',
      'https://gemini.google.com/gem/coding-helper/f724c676',
      'https://gemini.google.com/u/2/gem/coding-helper/f724c676',
    ];
    for (const url of allowed) {
      expect(isSupportedModelPageUrl('gemini', url), url).toBe(true);
      expect(detectSupportedPlatformFromUrl(url), url).toBe('gemini');
      expect(detectPlatformFromUrl(url), url).toBe('gemini');
    }

    const rejected = [
      'https://gemini.google.com/usage',
      'https://gemini.google.com/u/0/usage',
      'https://gemini.google.com/u/1/usage?hl=zh-CN',
      'https://gemini.google.com/settings',
      'https://gemini.google.com/gems',
      'https://gemini.google.com/gems/view',
      'https://gemini.google.com/gem/create',
      'https://gemini.google.com/gem/edit/123',
      'https://gemini.google.com/extensions',
      'https://gemini.google.com/updates',
      'https://gemini.google.com/faq',
      'https://gemini.google.com/mystuff',
      'https://gemini.google.com/saved-info',
      'https://gemini.google.com/share/abc123',
      'http://gemini.google.com/app',
      'https://evil.example.com/app',
    ];
    for (const url of rejected) {
      expect(isSupportedModelPageUrl('gemini', url), url).toBe(false);
      expect(detectSupportedPlatformFromUrl(url), url).toBeNull();
      expect(detectPlatformFromUrl(url), url).toBeNull();
    }
    expect(isSupportedGeminiChatPathname('/usage')).toBe(false);
    expect(isSupportedGeminiChatPathname('/u/0/app/123')).toBe(true);
  });

  it('allows only real AI Studio prompt/app routes and rejects /apikey, /usage, /billing, etc.', () => {
    const allowed = [
      'https://aistudio.google.com/',
      'https://aistudio.google.com/app',
      'https://aistudio.google.com/prompts/new_chat',
      'https://aistudio.google.com/prompts/p123',
      'https://aistudio.google.com/u/1/prompts/p123',
      'https://aistudio.google.com/app/prompts/new_chat',
      'https://aistudio.google.com/apps/applet-9',
      'https://aistudio.google.com/u/2/app/apps/applet-9',
    ];
    for (const url of allowed) {
      expect(isSupportedModelPageUrl('aistudio', url), url).toBe(true);
      expect(detectSupportedPlatformFromUrl(url), url).toBe('aistudio');
      expect(detectPlatformFromUrl(url), url).toBe('aistudio');
    }

    const rejected = [
      'https://aistudio.google.com/apikey',
      'https://aistudio.google.com/u/0/apikey',
      'https://aistudio.google.com/usage',
      'https://aistudio.google.com/billing',
      'https://aistudio.google.com/library',
      'https://aistudio.google.com/logs',
      'https://aistudio.google.com/settings',
      'https://aistudio.google.com/plan_information',
      'https://aistudio.google.com/live',
      'https://aistudio.google.com/tune',
    ];
    for (const url of rejected) {
      expect(isSupportedModelPageUrl('aistudio', url), url).toBe(false);
      expect(detectSupportedPlatformFromUrl(url), url).toBeNull();
      expect(detectPlatformFromUrl(url), url).toBeNull();
    }
    expect(isSupportedAIStudioChatPathname('/apikey')).toBe(false);
    expect(isSupportedAIStudioChatPathname('/prompts/new_chat')).toBe(true);
  });

  it('rejects /usage and non-chat tabs in trusted sender and embedded host resolution', () => {
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { id: 'ext-strict-id' },
    };

    const usageSender: chrome.runtime.MessageSender = {
      id: 'ext-strict-id',
      frameId: 0,
      url: 'https://gemini.google.com/usage',
      tab: { id: 21, url: 'https://gemini.google.com/usage' } as chrome.tabs.Tab,
    };
    expect(isTrustedGeminiTabSender(usageSender)).toBe(false);
    expect(detectTrustedModelPlatform(usageSender)).toBeNull();
    expect(resolveEmbeddedHostModelTab(usageSender)).toBeNull();

    const apikeySender: chrome.runtime.MessageSender = {
      id: 'ext-strict-id',
      frameId: 0,
      url: 'https://aistudio.google.com/apikey',
      tab: { id: 22, url: 'https://aistudio.google.com/apikey' } as chrome.tabs.Tab,
    };
    expect(detectTrustedModelPlatform(apikeySender)).toBeNull();
    expect(resolveEmbeddedHostModelTab(apikeySender)).toBeNull();

    const chatSender: chrome.runtime.MessageSender = {
      id: 'ext-strict-id',
      frameId: 0,
      url: 'https://gemini.google.com/app/thread-1',
      tab: { id: 23, url: 'https://gemini.google.com/app/thread-1' } as chrome.tabs.Tab,
    };
    expect(isTrustedGeminiTabSender(chatSender)).toBe(true);
    expect(detectTrustedModelPlatform(chatSender)).toBe('gemini');
    expect(resolveEmbeddedHostModelTab(chatSender)).toEqual({ tabId: 23, platform: 'gemini' });
  });

  it('requires both a supported URL and a visible composer input for live page support', () => {
    // Supported URL without composer -> false
    expect(hasVisibleModelComposer(document, 'gemini')).toBe(false);
    expect(isLiveModelPageSupported('gemini', 'https://gemini.google.com/app', document)).toBe(false);

    // Mount a visible Gemini composer
    const rt = document.createElement('rich-textarea');
    const box = document.createElement('div');
    box.setAttribute('contenteditable', 'true');
    box.setAttribute('role', 'textbox');
    rt.appendChild(box);
    document.body.appendChild(rt);

    expect(hasVisibleModelComposer(document, 'gemini')).toBe(true);
    expect(isLiveModelPageSupported('gemini', 'https://gemini.google.com/app', document)).toBe(true);
    // Even if a textbox exists on /usage, URL gate still rejects it
    expect(isLiveModelPageSupported('gemini', 'https://gemini.google.com/usage', document)).toBe(false);

    // Hidden composer -> false
    box.setAttribute('hidden', '');
    expect(hasVisibleModelComposer(document, 'gemini')).toBe(false);
    expect(isLiveModelPageSupported('gemini', 'https://gemini.google.com/app', document)).toBe(false);
  });

  it('gates workbench host launcher, shortcut, and persisted auto-open when page is unsupported', async () => {
    const stored: Record<string, unknown> = {
      [INPAGE_WORKBENCH_LAYOUT_STORAGE_KEY]: { mode: 'split', lastOpenMode: 'split' },
    };
    const setSpy = vi.fn(async (obj: Record<string, unknown>) => {
      Object.assign(stored, obj);
    });
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { id: 'ext-strict-id' },
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: stored[key] })),
          set: setSpy,
        },
      },
    };

    const host = mountInPageWorkbenchHost({
      platform: 'gemini',
      initialPageSupported: false,
      resolveIframeUrl: () => 'chrome-extension://ext-strict-id/workbench.html?embedded=1&platform=gemini',
    });

    // Wait for async persisted layout load
    await Promise.resolve();
    await Promise.resolve();

    const shadow = document.getElementById(INPAGE_WORKBENCH_HOST_ID)!.shadowRoot!;
    const launcher = shadow.querySelector<HTMLButtonElement>('[data-testid="gcb-inpage-launcher"]')!;

    // Must stay hidden on unsupported page even though persisted layout wanted split mode
    expect(host.isPageSupported()).toBe(false);
    expect(host.getMode()).toBe('hidden');
    expect(launcher.hidden).toBe(true);
    expect(shadow.querySelector('iframe')).toBeNull();

    // Shortcut and programmatic open are blocked while unsupported
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'G', altKey: true, shiftKey: true }));
    expect(host.getMode()).toBe('hidden');
    expect(host.setMode('full')).toBe('hidden');

    // Once SPA navigates to a supported chat page with composer, persisted mode restores cleanly
    host.setPageSupported(true);
    expect(host.isPageSupported()).toBe(true);
    expect(host.getMode()).toBe('split');
    expect(shadow.querySelector('iframe')).not.toBeNull();

    // Navigating back to /usage collapses workbench without overwriting persisted layout
    setSpy.mockClear();
    host.setPageSupported(false);
    expect(host.getMode()).toBe('hidden');
    expect(launcher.hidden).toBe(true);
    expect(setSpy).not.toHaveBeenCalled();

    // Returning to /app restores prior open mode
    host.setPageSupported(true);
    expect(host.getMode()).toBe('split');
    host.dispose();
  });

  it('watchSupportedModelPage reacts immediately to /usage navigation and applies grace period on chat composer transitions', () => {
    vi.useFakeTimers();
    let currentHref = 'https://gemini.google.com/usage';
    const changes: boolean[] = [];

    const watcher = watchSupportedModelPage({
      platform: 'gemini',
      getHref: () => currentHref,
      composerLossGraceMs: 1500,
      pollIntervalMs: 500,
      mutationThrottleMs: 50,
      onChange: (supported) => changes.push(supported),
    });

    expect(watcher.isSupported()).toBe(false);

    // Navigate to /app, still no composer -> remains false
    currentHref = 'https://gemini.google.com/app';
    expect(watcher.recheck()).toBe(false);
    expect(changes).toEqual([]);

    // Composer mounts -> turns true immediately
    const rt = document.createElement('rich-textarea');
    const box = document.createElement('div');
    box.setAttribute('contenteditable', 'true');
    box.setAttribute('role', 'textbox');
    rt.appendChild(box);
    document.body.appendChild(rt);
    expect(watcher.recheck()).toBe(true);
    expect(changes).toEqual([true]);

    // Composer briefly unmounts on /app (SPA thread switch) -> stays true within grace period
    rt.remove();
    expect(watcher.recheck()).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(watcher.isSupported()).toBe(true);

    // After grace period expires without composer returning -> turns false
    vi.advanceTimersByTime(600);
    expect(watcher.isSupported()).toBe(false);
    expect(changes).toEqual([true, false]);

    // Re-mount composer -> turns true again
    document.body.appendChild(rt);
    expect(watcher.recheck()).toBe(true);
    expect(changes).toEqual([true, false, true]);

    // Navigate to /usage -> immediately false (no grace period)
    currentHref = 'https://gemini.google.com/usage';
    expect(watcher.recheck()).toBe(false);
    expect(changes).toEqual([true, false, true, false]);

    watcher.dispose();
  });
});
