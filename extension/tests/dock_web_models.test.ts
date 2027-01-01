import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ContentScriptContext } from 'wxt/client';
import { DomGeminiAdapter } from '../src/adapter/gemini/adapter';
import { TabMessagingAdapter } from '../src/background/tab-adapter';
import { bootstrapPlatformContentScript } from '../src/inpage/content-bootstrap';
import { createDockModelDiscovery, geminiCatalog } from '../src/subagent/dock-models';
import { DockDispatcher } from '../src/subagent/dock-dispatcher';
import type { ToolClient } from '../src/native/client';
import type { WorkerTabPool } from '../src/subagent/tab-pool';
import type { ModelPickerSnapshot } from '../src/runtime-messages';

describe('Gemini ACP model discovery', () => {
  it('routes command replies by ID, probes without opening tabs and respects disabled Dock', async () => {
    let enabled = true;
    const dockModelsResult = vi.fn(async () => {});
    const catalog = geminiCatalog([{ label: 'Neon' }], 'live');
    const discoverModels = vi.fn(async () => catalog);
    const dispatcher = new DockDispatcher({
      host: { dockModelsResult } as unknown as ToolClient,
      pool: {} as WorkerTabPool,
      discoverModels,
      getPreferences: async () => ({ dockEnabled: enabled }),
    });
    const request = (cmdId: string, probeOnly: boolean) => dispatcher.handleHostCommand({
      v: 1, kind: 'host_command', method: 'dock.models', cmdId, params: { probeOnly },
    });
    try {
      await request('p', true);
      expect(dockModelsResult).toHaveBeenCalledWith('p', { source: 'probe', models: [], levels: [] });
      await request('list', false);
      expect(dockModelsResult).toHaveBeenCalledWith('list', catalog);
      enabled = false;
      await request('off', false);
      expect(dockModelsResult).toHaveBeenCalledWith('off', { source: 'unavailable', models: [], levels: [] });
      expect(discoverModels).toHaveBeenCalledTimes(1);
    } finally {
      dispatcher.dispose();
    }
  });

  it('releases the worker on an unresponsive content script and fabricates no options', async () => {
    vi.useFakeTimers();
    const release = vi.fn(async () => {});
    const pool = {
      getStatus: () => ({ activeWorkers: 0, maxConcurrency: 1 }),
      acquire: async () => ({ tabId: 17, release }),
    } as unknown as WorkerTabPool;
    try {
      const discover = createDockModelDiscovery(pool, () => new Promise(() => {}), async () => []);
      const result = discover();
      await vi.advanceTimersByTimeAsync(4500);
      expect(await result).toEqual({ source: 'unavailable', models: [], levels: [] });
      expect(release).toHaveBeenCalledWith(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('maps menu titles to names, keeps localized choices and excludes unrelated submenus', () => {
    const catalog = geminiCatalog([
      { label: 'Auto' }, { label: 'Everyday help', description: '4 Helium' },
      { label: 'New model', description: '4 Argon' }, { label: 'Argon' },
      { label: '思考强度' }, { label: '极高', submenuParent: '思考强度' },
      { label: 'adaptive', submenuParent: '思考强度' },
      { label: 'English', submenuParent: 'Language' },
    ], 'live');
    expect(catalog.models).toEqual([
      { name: 'Auto', primaryLabel: 'Auto', auto: true },
      { name: 'Helium', primaryLabel: 'Everyday help', auto: false },
      { name: 'Argon', primaryLabel: 'New model', auto: false },
    ]);
    expect(catalog.levels.map((l) => l.label)).toEqual(['极高', 'adaptive']);
  });

  it('only reports a page default that matches the live Gemini menu', () => {
    const options = [
      { label: 'Auto' }, { label: 'Deep analysis', description: '4 Neon' },
      { label: 'High', submenuParent: 'Thinking level' },
    ];
    expect(geminiCatalog(options, 'live', 'Neon High').currentModel).toBe('Neon');
    expect(geminiCatalog(options, 'live', 'Deep analysis').currentModel).toBe('Neon');
    expect(geminiCatalog(options, 'live', 'Unknown').currentModel).toBeUndefined();
    expect(geminiCatalog(options, 'cached', 'Neon High').currentModel).toBeUndefined();
  });

  it('coalesces live inspection on a private worker, releases it and uses cache on failure', async () => {
    const release = vi.fn(async () => {});
    const pool = {
      getStatus: () => ({ activeWorkers: 0, maxConcurrency: 1 }),
      acquire: vi.fn(async () => ({ tabId: 17, release })),
    } as unknown as WorkerTabPool;
    const inspect = vi.fn(async (): Promise<ModelPickerSnapshot> => ({
      currentLabel: 'Auto', options: [{ label: 'Auto' }, { label: 'Neon' }],
    }));
    const cache = vi.fn(async () => [{ label: 'Older' }]);
    const discover = createDockModelDiscovery(pool, inspect, cache);
    const [a, b] = await Promise.all([discover(), discover()]);
    expect(a).toEqual(b);
    expect(a.models.map((m) => m.name)).toEqual(['Auto', 'Neon']);
    expect(a.currentModel).toBe('Auto');
    expect(inspect).toHaveBeenCalledWith(17);
    expect(pool.acquire).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith(false);
    expect(cache).not.toHaveBeenCalled();
    inspect.mockRejectedValueOnce(new Error('Picker unavailable'));
    const fallback = await createDockModelDiscovery(pool, inspect, cache)();
    expect(fallback.source).toBe('cached');
    expect(fallback.models[0]?.name).toBe('Older');
    expect(release).toHaveBeenCalledTimes(2);
  });
});

describe('strict Dock sends through the content script', () => {
  let invalidate: (() => void) | undefined;
  afterEach(() => {
    invalidate?.();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  function boot() {
    let listener: (msg: unknown, sender: chrome.runtime.MessageSender, reply: (r: unknown) => void) => void;
    const id = 'dock-model-test';
    vi.stubGlobal('chrome', {
      runtime: {
        id, getURL: (path: string) => `chrome-extension://${id}${path}`,
        sendMessage: async () => ({ ok: true }),
        onMessage: { addListener: (cb: typeof listener) => { listener = cb; }, removeListener: vi.fn() },
      },
      storage: {
        local: { get: async () => ({}), set: vi.fn() },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      tabs: {
        sendMessage: (_tabId: number, msg: unknown) =>
          new Promise((resolve) => listener(msg, { id }, resolve)),
      },
    });
    bootstrapPlatformContentScript({
      isInvalid: false, onInvalidated: (cb: () => void) => { invalidate = cb; },
    } as unknown as ContentScriptContext, { platform: 'gemini' });
    const adapter = new TabMessagingAdapter();
    adapter.setTargetTab(37, 'gemini');
    return adapter;
  }

  it('clicks both menu tiers before sending, rejects silent failures and preserves best-effort legacy sends', async () => {
    document.body.innerHTML = `
      <main><rich-textarea><div contenteditable="true" role="textbox"></div></rich-textarea>
        <bard-mode-switcher><button aria-haspopup="menu">Auto</button></bard-mode-switcher>
      </main>
      <div class="cdk-overlay-container"></div>`;
    const trigger = document.querySelector('bard-mode-switcher button') as HTMLButtonElement;
    const overlay = document.querySelector('.cdk-overlay-container')!;
    const events: string[] = [];
    let ignoreClicks = false;
    trigger.onclick = () => {
      trigger.setAttribute('aria-expanded', String(!overlay.childElementCount));
      if (overlay.childElementCount) { overlay.innerHTML = ''; return; }
      overlay.innerHTML = `<div class="cdk-overlay-pane"><div role="menu" class="mat-mdc-menu-panel">
        <button role="menuitemradio" id="model"><span class="title">Deeper analysis</span>
          <span class="description">4 Neon</span></button>
        <button role="menuitem" id="levels" aria-haspopup="menu" aria-controls="sub">Thinking level</button>
        </div></div>`;
      overlay.querySelector('#model')!.addEventListener('click', () => {
        events.push('model');
        if (!ignoreClicks) trigger.textContent = 'Neon';
        overlay.innerHTML = '';
      });
      overlay.querySelector('#levels')!.addEventListener('mouseenter', () => {
        overlay.insertAdjacentHTML('beforeend', `<div class="cdk-overlay-pane">
          <div class="mat-mdc-menu-panel" role="menu" id="sub">
          <button role="menuitemradio">High</button>
          <button id="medium" role="menuitemradio" aria-checked="${trigger.textContent === 'Neon'}">Medium</button>
          </div></div>`);
        overlay.querySelector('#medium')!.addEventListener('click', () => {
          trigger.textContent = 'Neon'; // The default level is only visible in the submenu.
          overlay.innerHTML = '';
        });
        overlay.querySelector('#sub button')!.addEventListener('click', () => {
          events.push('level');
          if (!ignoreClicks) trigger.textContent = 'Neon High';
          overlay.innerHTML = '';
        });
      });
    };
    const send = vi.spyOn(DomGeminiAdapter.prototype, 'send').mockImplementation(async () => {
      events.push(`sent:${trigger.textContent}`);
      return { ok: true, submittedAtMs: 1, userMessageKey: 'u', assistantBaselineKey: null, assistantBaselineCount: 0 };
    });
    const adapter = boot();
    const expected = { documentId: 'doc', conversationKey: 'conv:new' };
    const desiredModel = {
      currentLabel: 'Neon High', primaryLabel: 'Deeper analysis',
      submenuParent: 'Thinking level', submenuLabel: 'High',
    };
    const strict = () => adapter.send('hello', expected, { desiredModel, requireModel: true });
    expect((await strict()).ok).toBe(true);
    expect(events).toEqual(['model', 'level', 'sent:Neon High']);
    const medium = await adapter.send('again', expected, {
      desiredModel: { ...desiredModel, currentLabel: 'Neon Medium', submenuLabel: 'Medium' },
      requireModel: true,
    });
    expect(medium.ok).toBe(true);
    expect(events[events.length - 1]).toBe('sent:Neon');
    expect(overlay.childElementCount).toBe(0);

    ignoreClicks = true;
    trigger.textContent = 'Auto';
    const refused = await strict();
    expect(refused.ok).toBe(false);
    expect(refused.error?.message).toContain('Cannot confirm');
    trigger.disabled = true;
    expect((await strict()).ok).toBe(false);
    expect(send).toHaveBeenCalledTimes(2);
    expect((await adapter.send('legacy', expected, { desiredModel })).ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(3);
  });
});
