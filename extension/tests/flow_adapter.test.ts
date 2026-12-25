// @vitest-environment jsdom
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyLearnedSelectors,
  applySelectorOverrides,
  clearLearnedSelectors,
  clearSelectorOverrides,
  getLearnedSelectors,
  setLearnedSelectorsPersistor,
} from '../src/adapter/common/selector-health';
import {
  classifyFlowRpcPayload,
  installFlowReadOnlyNetworkHook,
} from '../entrypoints/flow-net-hook.content';
import {
  executeFlowShotInPage,
  FlowExtensionEvent,
  FLOW_NET_HANDSHAKE_EVENT,
  FLOW_NET_MESSAGE_SOURCE,
  inspectFlowPage,
  probeFlowDomHealth,
  queryFlowAnchor,
} from '../src/adapter/flow';
import {
  FlowDownloadRouter,
  sanitizeFlowStudioRelativePath,
} from '../src/background/flow-download-router';
import {
  getBuildFlavorSpec,
  parseBuildPlatformFlavor,
  resolveBuildFlowEnabled,
} from '../src/platform/build-config';
import { buildInitialTaskPrompt } from '../src/protocol/prompt';
import { DEFAULT_PREFERENCES } from '../src/storage/preferences';
import { BridgeDashboardState } from '../src/runtime-messages';
import { enhanceWorkbenchWithFlowBatchPill } from '../src/workbench/flow-batch-pill';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EXT_ROOT = path.resolve(__dirname, '..');

function mockAllElementsVisible(doc: Document): void {
  const win = doc.defaultView;
  if (!win) return;
  Object.defineProperty(win.HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get() {
      return this.style?.display === 'none' ? null : doc.body;
    },
  });
  win.HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    if (this.style?.display === 'none') {
      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
        toJSON: () => ({}),
      } as DOMRect;
    }
    return {
      x: 12,
      y: 12,
      top: 12,
      left: 12,
      right: 212,
      bottom: 52,
      width: 200,
      height: 40,
      toJSON: () => ({}),
    } as DOMRect;
  };
}

describe('Google Flow Adapter & Media Pipeline (Phases 1-4 Extension Suite)', () => {
  beforeEach(() => {
    mockAllElementsVisible(document);
    clearSelectorOverrides();
    clearLearnedSelectors();
    setLearnedSelectorsPersistor(null);
    document.body.innerHTML = '';
  });

  afterEach(() => {
    clearSelectorOverrides();
    clearLearnedSelectors();
    setLearnedSelectorsPersistor(null);
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('Phase 1.1: enforces strict compile-time flavor isolation so official google / CWS builds have zero Flow permissions or prompt leakage', () => {
    expect(parseBuildPlatformFlavor('google')).toBe('google');
    expect(parseBuildPlatformFlavor('google-flow')).toBe('google-flow');
    expect(parseBuildPlatformFlavor('flow')).toBe('google-flow');
    expect(parseBuildPlatformFlavor('all-flow')).toBe('all');

    // Official `google` and any `GCB_STORE_BUILD=1` MUST stay hard-locked to `enableFlow = false`
    expect(resolveBuildFlowEnabled('google', { GCB_ENABLE_FLOW: '1' })).toBe(false);
    expect(resolveBuildFlowEnabled('chatgpt', { GCB_ENABLE_FLOW: '1' })).toBe(false);
    expect(resolveBuildFlowEnabled('google-flow', { GCB_STORE_BUILD: '1' })).toBe(false);
    expect(resolveBuildFlowEnabled('all', { GCB_ENABLE_FLOW: '1', GCB_STORE_BUILD: '1' })).toBe(
      false,
    );

    // Local developer `google-flow` and opt-in `all` enable Flow
    expect(resolveBuildFlowEnabled('google-flow', {})).toBe(true);
    expect(resolveBuildFlowEnabled('all', {})).toBe(false);
    expect(resolveBuildFlowEnabled('all', { GCB_ENABLE_FLOW: '1' })).toBe(true);
    expect(resolveBuildFlowEnabled('all', { GCB_PLATFORMS: 'all-flow' })).toBe(true);

    const officialGoogle = getBuildFlavorSpec('google');
    expect(officialGoogle.enableFlow).toBe(false);
    expect(officialGoogle.extraPermissions).toEqual([]);
    expect(officialGoogle.flowMatchPatterns).toEqual([]);
    expect(officialGoogle.hostPermissions).toEqual([
      'https://gemini.google.com/*',
      'https://aistudio.google.com/*',
    ]);

    const devFlow = getBuildFlavorSpec('google-flow');
    expect(devFlow.enableFlow).toBe(true);
    expect(devFlow.extraPermissions).toEqual(['downloads']);
    expect(devFlow.flowMatchPatterns).toEqual(['https://labs.google/fx/*']);
    expect(devFlow.hostPermissions).toContain('https://labs.google/fx/*');
    expect(devFlow.hostPermissions).toContain('http://127.0.0.1/*');

    // Verify prompt zero-leak when Flow is disabled vs enabled
    const cwsPrompt = buildInitialTaskPrompt({
      session: 's-cws',
      request: 'r-1',
      round: 1,
      projectName: 'demo',
      os: 'windows',
      userTask: 'Write unit tests',
      enableFlowTools: false,
    });
    expect(cwsPrompt).not.toContain('flow_inspect');
    expect(cwsPrompt).not.toContain('flow_batch_run');
    expect(cwsPrompt).not.toContain('flow_assemble_video');

    const flowPrompt = buildInitialTaskPrompt({
      session: 's-flow',
      request: 'r-1',
      round: 1,
      projectName: 'FlowStudio',
      os: 'windows',
      userTask: '制作《清平乐·村居》动态绘本',
      enableFlowTools: true,
    });
    expect(flowPrompt).toContain('flow_inspect');
    expect(flowPrompt).toContain('flow_init_project');
    expect(flowPrompt).toContain('flow_batch_run');
    expect(flowPrompt).toContain('flow_get_status');
    expect(flowPrompt).toContain('flow_assemble_video');
  });

  it('Phase 1.2: enforces zero innerHTML usage across all new Flow extension UI and content-script modules', () => {
    const flowSourceFiles = [
      'entrypoints/flow.content.ts',
      'entrypoints/flow-net-hook.content.ts',
      'src/adapter/flow/types.ts',
      'src/adapter/flow/selectors.ts',
      'src/adapter/flow/inspector.ts',
      'src/adapter/flow/controller.ts',
      'src/background/flow-download-router.ts',
      'src/background/flow-coordinator.ts',
      'src/workbench/flow-batch-pill.ts',
    ];
    for (const rel of flowSourceFiles) {
      const code = fs.readFileSync(path.join(EXT_ROOT, rel), 'utf8');
      expect(code.includes('.innerHTML'), `Forbidden innerHTML in ${rel}`).toBe(false);
    }
  });

  it('Phase 1.3: resolves 3-tier Flow selectors (Primary -> Fallback -> Semantic), records learned selectors, and applies hot selector-overrides', () => {
    const persistedSnapshots: unknown[] = [];
    setLearnedSelectorsPersistor((map) => persistedSnapshots.push(map));

    // Only fallback/semantic selectors present (primary drifted upstream)
    document.body.innerHTML = `
      <main>
        <div contenteditable="true" role="textbox" aria-label="Describe your scene"></div>
        <button type="submit">Run</button>
      </main>
    `;

    const report = probeFlowDomHealth(document, 'https://labs.google/fx/tools/flow/project/123');
    expect(report.status).toBe('degraded');
    expect(report.failedAnchors).toEqual([]);
    expect(report.degradedAnchors).toContain('promptInput');
    expect(report.degradedAnchors).toContain('generateButton');
    expect(persistedSnapshots.length).toBeGreaterThan(0);

    const learned = getLearnedSelectors();
    expect(learned.flow?.promptInput?.length).toBeGreaterThan(0);

    // Hot-override via ~/.gcb/selector-overrides.json restores `healthy` status immediately
    applyLearnedSelectors(learned);
    applySelectorOverrides({
      platforms: {
        flow: {
          promptInput: { primary: ['[role="textbox"][aria-label*="Describe" i]'] },
          generateButton: { primary: ['main button[type="submit"]'] },
        },
      },
    });

    const patchedReport = probeFlowDomHealth(
      document,
      'https://labs.google/fx/tools/flow/project/123',
    );
    expect(patchedReport.status).toBe('healthy');
    expect(patchedReport.overridesApplied).toBe(true);
    expect(patchedReport.degradedAnchors).toEqual([]);
    expect(queryFlowAnchor(document, 'promptInput')?.tier).toBe('override');
  });

  it('Phase 1.4: flow_inspect detects login state, remaining AI credits, models, Captcha, and auto-disables Flow Agent mode', () => {
    document.body.innerHTML = `
      <header>
        <span data-testid="credits-pill">1,280 AI credits remaining</span>
      </header>
      <main>
        <button role="switch" data-testid="agent-mode-switch" aria-label="Flow Agent" aria-checked="true"></button>
        <button data-testid="model-selector" aria-label="Model: Veo 3.1 Fast">Veo 3.1 Fast</button>
        <div role="option" data-model-id="nano-banana-2">Nano Banana 2</div>
        <textarea data-testid="flow-prompt-input" placeholder="Describe your shot"></textarea>
        <button data-testid="flow-generate-btn">Generate</button>
      </main>
    `;

    const agentSwitch = document.querySelector<HTMLButtonElement>('[data-testid="agent-mode-switch"]')!;
    agentSwitch.addEventListener('click', () => {
      agentSwitch.setAttribute('aria-checked', 'false');
    });

    const snap = inspectFlowPage(document, 'https://labs.google/fx/tools/flow/project/abc', {
      autoDisableAgentMode: true,
    });
    expect(snap.authenticated).toBe(true);
    expect(snap.captchaDetected).toBe(false);
    expect(snap.agentModeToggledOff).toBe(true);
    expect(snap.agentModeDisabled).toBe(true);
    expect(snap.creditsRemaining).toBe(1280);
    expect(snap.availableModels).toContain('veo-3.1-fast');
    expect(snap.availableModels).toContain('nano-banana-2');
    expect(snap.brokenAnchors).toEqual([]);

    // Unauthenticated redirect detection
    document.body.innerHTML = `<a href="https://accounts.google.com/ServiceLogin">Sign in</a>`;
    const unauth = inspectFlowPage(
      document,
      'https://accounts.google.com/v3/signin/identifier?continue=https://labs.google/fx/tools/flow',
    );
    expect(unauth.authenticated).toBe(false);
  });

  it('Phase 1.5: MAIN-world read-only network hook enforces session nonce handshake, never mutates requests, and classifies 429 / quota / media completion', async () => {
    expect(classifyFlowRpcPayload(429, '/fx/api/batchexecute', '')?.kind).toBe('rate_limited');
    expect(
      classifyFlowRpcPayload(403, '/fx/api/video:generate', '{"error":"INSUFFICIENT_CREDITS"}')
        ?.kind,
    ).toBe('quota_exhausted');
    expect(classifyFlowRpcPayload(401, '/fx/api/batchexecute', 'Unauthorized')?.kind).toBe(
      'auth_expired',
    );
    const completed = classifyFlowRpcPayload(
      200,
      'https://labs.google/fx/api/flowMedia',
      '{"batchId":"batch_99","assetId":"asset_card_01","mediaUrl":"https://storage.googleapis.com/aisandbox/clip01.mp4","remainingCredits":940}',
    );
    expect(completed?.kind).toBe('generation_completed');
    expect(completed?.rpcBatchId).toBe('batch_99');
    expect(completed?.inProjectAssetIds).toEqual(['asset_card_01']);
    expect(completed?.mediaUrls).toEqual(['https://storage.googleapis.com/aisandbox/clip01.mp4']);
    expect(completed?.creditsRemaining).toBe(940);

    // Live hook test with nonce authentication & zero request mutation
    let capturedInput: RequestInfo | URL | undefined;
    let capturedInit: RequestInit | undefined;
    const origFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedInput = input;
      capturedInit = init;
      return new Response('{"error":"TOO_MANY_REQUESTS"}', {
        status: 429,
        headers: { 'content-type': 'application/json' },
      });
    });
    window.fetch = origFetch as unknown as typeof window.fetch;

    const receivedEnvelopes: Array<{ nonce: string; kind: string }> = [];
    const onMsg = (evt: MessageEvent) => {
      if (evt.data?.source === FLOW_NET_MESSAGE_SOURCE) {
        receivedEnvelopes.push({
          nonce: evt.data.nonce,
          kind: evt.data.payload.kind,
        });
      }
    };
    window.addEventListener('message', onMsg);

    const uninstall = installFlowReadOnlyNetworkHook(window);
    try {
      const validNonce = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
      window.dispatchEvent(
        new CustomEvent(FLOW_NET_HANDSHAKE_EVENT, { detail: { nonce: validNonce } }),
      );
      // Subsequent attacker handshake attempt MUST NOT overwrite locked session nonce
      window.dispatchEvent(
        new CustomEvent(FLOW_NET_HANDSHAKE_EVENT, {
          detail: { nonce: 'ffffffffffffffffffffffffffffffff' },
        }),
      );

      const originalHeaders = { 'X-Custom-Client': 'untouched' };
      await window.fetch('https://labs.google/fx/api/batchexecute', {
        method: 'POST',
        headers: originalHeaders,
        body: 'f.req=123',
      });
      await new Promise((r) => setTimeout(r, 30));

      expect(capturedInput).toBe('https://labs.google/fx/api/batchexecute');
      expect(capturedInit?.headers).toEqual(originalHeaders);
      expect(capturedInit?.body).toBe('f.req=123');
      expect(receivedEnvelopes).toEqual([{ nonce: validNonce, kind: 'rate_limited' }]);
    } finally {
      uninstall();
      window.removeEventListener('message', onMsg);
    }
  });

  it('Phase 2.1: FlowDownloadRouter enforces 3-factor whitelist so everyday browser downloads are 100% untouched while Flow media lands in FlowStudio/', () => {
    expect(() => sanitizeFlowStudioRelativePath('../secret.png')).toThrow();
    expect(() => sanitizeFlowStudioRelativePath('C:/Windows/win.ini')).toThrow();
    expect(
      sanitizeFlowStudioRelativePath('FlowStudio\\01_清平乐_村居\\01_candidates\\01_v1.png'),
    ).toBe('01_清平乐_村居/01_candidates/01_v1.png');

    let clockMs = 1_000_000;
    const savedEvents: Array<Extract<FlowExtensionEvent, { type: 'flow.asset_saved' }>> = [];
    const router = new FlowDownloadRouter({
      now: () => clockMs,
      onAssetSaved: (ev) => savedEvents.push(ev),
    });

    // Case A: No active slot -> normal user download untouched
    const suggestSpy = vi.fn();
    expect(
      router.handleDeterminingFilename(
        {
          id: 1,
          tabId: 42,
          url: 'https://labs.google/fx/media/1.png',
          mime: 'image/png',
          filename: '1.png',
        },
        suggestSpy,
      ),
    ).toBe(false);
    expect(suggestSpy).not.toHaveBeenCalled();

    // Register active 2-candidate image slot on managedFlowTabId = 77
    router.registerExpectationSlot({
      requestId: 'req-shot-01',
      projectId: '01_qingpingle_cunju',
      shotId: '01',
      stage: 'image',
      managedFlowTabId: 77,
      targetRelPaths: [
        '01_清平乐_村居/01_candidates/01_v1.png',
        '01_清平乐_村居/01_candidates/01_v2.png',
      ],
      inProjectAssetIds: ['flow_card_a', 'flow_card_b'],
    });

    // Case B: Download from a DIFFERENT browser tab (e.g. user downloading an image on Tab 12) -> 100% untouched!
    expect(
      router.handleDeterminingFilename(
        {
          id: 2,
          tabId: 12,
          url: 'https://example.com/photo.png',
          mime: 'image/png',
          filename: 'photo.png',
        },
        suggestSpy,
      ),
    ).toBe(false);
    expect(suggestSpy).not.toHaveBeenCalled();

    // Case C: Download on Tab 77 with non-matching MIME (e.g. PDF / MP4 during `image` stage) -> untouched!
    expect(
      router.handleDeterminingFilename(
        {
          id: 3,
          tabId: 77,
          url: 'https://labs.google/fx/terms.pdf',
          mime: 'application/pdf',
          filename: 'terms.pdf',
        },
        suggestSpy,
      ),
    ).toBe(false);
    expect(suggestSpy).not.toHaveBeenCalled();

    // Case D: Valid Variant 1 on managedFlowTabId=77 + image/png -> intercepted & renamed!
    expect(
      router.handleDeterminingFilename(
        {
          id: 10,
          tabId: 77,
          url: 'blob:https://labs.google/uuid-1',
          mime: 'image/png',
          filename: 'Untitled.png',
        },
        suggestSpy,
      ),
    ).toBe(true);
    expect(suggestSpy).toHaveBeenLastCalledWith({
      filename: 'FlowStudio/01_清平乐_村居/01_candidates/01_v1.png',
      conflictAction: 'overwrite',
    });

    // Case E: Valid Variant 2 via tabless signed GCS redirect (`tabId: -1`) from trusted Flow media host -> intercepted!
    expect(
      router.handleDeterminingFilename(
        {
          id: 11,
          tabId: -1,
          url: 'https://storage.googleapis.com/aisandbox-prod/img2.png',
          mime: 'image/png',
          filename: 'img2.png',
        },
        suggestSpy,
      ),
    ).toBe(true);
    expect(suggestSpy).toHaveBeenLastCalledWith({
      filename: 'FlowStudio/01_清平乐_村居/01_candidates/01_v2.png',
      conflictAction: 'overwrite',
    });

    // Case F: Slot quota (2 variants) now exhausted -> any extra download passes through untouched
    suggestSpy.mockClear();
    expect(
      router.handleDeterminingFilename(
        {
          id: 12,
          tabId: 77,
          url: 'blob:https://labs.google/uuid-3',
          mime: 'image/png',
          filename: 'extra.png',
        },
        suggestSpy,
      ),
    ).toBe(false);
    expect(suggestSpy).not.toHaveBeenCalled();

    // Complete downloads -> emits `flow.asset_saved` with recorded `inProjectAssetId`
    router.handleDownloadChanged({ id: 10, state: { current: 'complete' } });
    router.handleDownloadChanged({ id: 11, state: { current: 'complete' } });
    expect(savedEvents).toEqual([
      {
        type: 'flow.asset_saved',
        requestId: 'req-shot-01',
        shotId: '01',
        variantIndex: 1,
        savedRelPath: '01_清平乐_村居/01_candidates/01_v1.png',
        inProjectAssetId: 'flow_card_a',
      },
      {
        type: 'flow.asset_saved',
        requestId: 'req-shot-01',
        shotId: '01',
        variantIndex: 2,
        savedRelPath: '01_清平乐_村居/01_candidates/01_v2.png',
        inProjectAssetId: 'flow_card_b',
      },
    ]);

    // Case G: Expired slot TTL -> never intercepts
    router.registerExpectationSlot({
      requestId: 'req-expired',
      projectId: 'p',
      shotId: '02',
      stage: 'video',
      managedFlowTabId: 77,
      targetRelPaths: ['p/03_clips/02.mp4'],
      expiresAtMs: clockMs + 500,
    });
    clockMs += 1_000;
    expect(
      router.handleDeterminingFilename(
        {
          id: 20,
          tabId: 77,
          url: 'https://storage.googleapis.com/aisandbox/02.mp4',
          mime: 'video/mp4',
          filename: '02.mp4',
        },
        suggestSpy,
      ),
    ).toBe(false);
  });

  it('Phase 2 & 3: FlowController supports zero-credit dryRun, in-project card shortcut, loopback DataTransfer upload fallback, and 429 circuit breaker', async () => {
    document.body.innerHTML = `
      <main>
        <div role="tablist" aria-label="Generation mode">
          <button role="tab" data-flow-mode="text_to_image" aria-selected="true">Create image</button>
          <button role="tab" data-flow-mode="frames_to_video" aria-selected="false">Frames to Video</button>
        </div>
        <input type="file" accept="image/png,image/webp" />
        <textarea data-flow-anchor="prompt-input"></textarea>
        <button data-flow-anchor="generate-button">Generate</button>
        <div id="gallery">
          <article data-flow-asset-id="existing_card_01">
            <img src="https://lh3.googleusercontent.com/prev01" />
            <button data-flow-action="use-as-frame">Use as frame</button>
          </article>
        </div>
      </main>
    `;

    const modeTabs = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    for (const tab of modeTabs) {
      tab.addEventListener('click', () => {
        for (const t of modeTabs) t.setAttribute('aria-selected', String(t === tab));
      });
    }

    let generateClicks = 0;
    let useAsFrameClicked = false;
    document
      .querySelector('[data-flow-action="use-as-frame"]')!
      .addEventListener('click', () => {
        useAsFrameClicked = true;
      });
    const genBtn = document.querySelector<HTMLButtonElement>('[data-flow-anchor="generate-button"]')!;
    genBtn.addEventListener('click', () => {
      generateClicks += 1;
    });

    const events: FlowExtensionEvent[] = [];

    // 1. DryRun + In-Project Asset Card Shortcut (zero loopback fetch, zero Generate click!)
    const loopbackFetcher = vi.fn(async (ticket: { filename: string }) => new File(['png'], ticket.filename, { type: 'image/png' }));
    const dryRes = await executeFlowShotInPage(
      document,
      'https://labs.google/fx/tools/flow',
      {
        type: 'flow.exec_shot',
        requestId: 'req-dry-1',
        projectId: '01_qingpingle_cunju',
        shotId: '01',
        stage: 'video',
        mode: 'frames_to_video',
        composedPrompt: 'Warm Chinese watercolor cottage beside stream.',
        model: 'veo-3.1-fast',
        aspectRatio: '16:9',
        outputCount: 1,
        dryRun: true,
        inProjectAssetIds: ['existing_card_01'],
        loopbackAssetTickets: [
          {
            port: 51234,
            path: '/flow-asset/abcdef/01.png',
            filename: '01.png',
            role: 'start_frame',
          },
        ],
        targetRelPaths: ['01_清平乐_村居/03_clips/01.mp4'],
      },
      {
        fetchLoopbackAsset: loopbackFetcher,
        onEvent: (e) => events.push(e),
      },
    );

    expect(dryRes.status).toBe('dry_run_ok');
    expect(useAsFrameClicked).toBe(true);
    expect(loopbackFetcher).not.toHaveBeenCalled();
    expect(generateClicks).toBe(0);
    expect(
      document.querySelector<HTMLTextAreaElement>('[data-flow-anchor="prompt-input"]')!.value,
    ).toBe('Warm Chinese watercolor cottage beside stream.');

    // 2. Fallback to Loopback One-Time Stream -> DataTransfer File Input + New Asset Download Trigger
    let downloadClicked = false;
    genBtn.addEventListener(
      'click',
      () => {
        const gallery = document.getElementById('gallery')!;
        const card = document.createElement('article');
        card.setAttribute('data-flow-asset-id', 'new_video_card_05');
        const vid = document.createElement('video');
        vid.setAttribute('src', 'https://storage.googleapis.com/aisandbox/05.mp4');
        const dl = document.createElement('button');
        dl.setAttribute('data-flow-anchor', 'download-button');
        dl.addEventListener('click', () => {
          downloadClicked = true;
        });
        card.appendChild(vid);
        card.appendChild(dl);
        gallery.appendChild(card);
      },
      { once: true },
    );

    events.length = 0;
    const liveRes = await executeFlowShotInPage(
      document,
      'https://labs.google/fx/tools/flow',
      {
        type: 'flow.exec_shot',
        requestId: 'req-live-05',
        projectId: '01_qingpingle_cunju',
        shotId: '05',
        stage: 'video',
        mode: 'frames_to_video',
        composedPrompt: 'Toddler boy peeling green lotus pod beside stream.',
        model: 'veo-3.1-fast',
        aspectRatio: '16:9',
        outputCount: 1,
        inProjectAssetIds: ['missing_card_id'],
        loopbackAssetTickets: [
          {
            port: 51234,
            path: '/flow-asset/0123456789abcdef0123456789abcdef/05.png',
            filename: '05.png',
            role: 'start_frame',
          },
        ],
        targetRelPaths: ['01_清平乐_村居/03_clips/05.mp4'],
      },
      {
        fetchLoopbackAsset: loopbackFetcher,
        onEvent: (e) => events.push(e),
        pollIntervalMs: 20,
      },
    );

    expect(liveRes.status).toBe('submitted_and_triggered');
    expect(liveRes.discoveredAssetIds).toEqual(['new_video_card_05']);
    expect(loopbackFetcher).toHaveBeenCalledTimes(1);
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(fileInput.files?.[0]?.name).toBe('05.png');
    expect(downloadClicked).toBe(true);
    expect(events.some((e) => e.type === 'flow.shot_submitted')).toBe(true);

    // 3. HTTP 429 from MAIN-world RPC immediately triggers `flow.paused_needs_human` (`RATE_LIMITED_429`)
    events.length = 0;
    const rateLimitedRes = await executeFlowShotInPage(
      document,
      'https://labs.google/fx/tools/flow',
      {
        type: 'flow.exec_shot',
        requestId: 'req-429',
        projectId: '01_qingpingle_cunju',
        shotId: '06',
        stage: 'image',
        mode: 'text_to_image',
        composedPrompt: 'Willow trees at sunset',
        model: 'nano-banana-2',
        aspectRatio: '16:9',
        outputCount: 2,
        targetRelPaths: ['p/01_candidates/06_v1.png', 'p/01_candidates/06_v2.png'],
      },
      {
        drainNetEventsSince: () => [
          {
            kind: 'rate_limited',
            status: 429,
            endpoint: '/fx/api/batchexecute',
            errorDetail: 'HTTP 429 Too Many Requests',
            timestampMs: Date.now() + 5,
          },
        ],
        onEvent: (e) => events.push(e),
        pollIntervalMs: 20,
      },
    );
    expect(rateLimitedRes.status).toBe('paused_needs_human');
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'flow.paused_needs_human',
        reason: 'RATE_LIMITED_429',
      }),
    );
  });

  it('Phase 4: mounts non-intrusive Workbench topbar Flow batch capsule with pause, resume, and window focus controls', () => {
    const root = document.createElement('div');
    const topbarRight = document.createElement('div');
    topbarRight.className = 'wb-topbar-right';
    root.appendChild(topbarRight);
    document.body.appendChild(root);

    const pauseFlowBatch = vi.fn(async () => undefined);
    const resumeFlowBatch = vi.fn(async () => undefined);
    const focusFlowTab = vi.fn(async () => undefined);

    const baseApp = { updateState: vi.fn() };
    const enhanced = enhanceWorkbenchWithFlowBatchPill(
      root,
      { pauseFlowBatch, resumeFlowBatch, focusFlowTab },
      baseApp,
    );

    const makeState = (
      flowBatchStatus: BridgeDashboardState['flowBatchStatus'],
    ): BridgeDashboardState => ({
      hostConnected: true,
      hostError: null,
      hostInfo: null,
      workspaces: [],
      preferences: DEFAULT_PREFERENCES,
      activeTabGemini: null,
      checkpoint: null,
      flowBatchStatus,
    });

    // Idle -> hidden
    enhanced.updateState(
      makeState({
        active: false,
        state: 'idle',
        completedShots: 0,
        totalShots: 0,
        updatedAtMs: Date.now(),
      }),
    );
    expect(root.querySelector('[data-testid="wb-flow-batch-pill"]')).toBeNull();

    // Running -> displays progress & pause button
    enhanced.updateState(
      makeState({
        active: true,
        projectId: '01_qingpingle_cunju',
        title: '清平乐·村居',
        stage: 'images',
        state: 'running',
        completedShots: 2,
        totalShots: 5,
        currentShotId: '03',
        updatedAtMs: Date.now(),
      }),
    );
    const pill = root.querySelector<HTMLElement>('[data-testid="wb-flow-batch-pill"]')!;
    expect(pill).not.toBeNull();
    expect(pill.textContent).toContain('清平乐·村居 2/5');
    root.querySelector<HTMLButtonElement>('[data-testid="wb-flow-pill-pause"]')!.click();
    expect(pauseFlowBatch).toHaveBeenCalledTimes(1);

    // Paused needs human -> displays reason & resume button
    enhanced.updateState(
      makeState({
        active: true,
        projectId: '01_qingpingle_cunju',
        title: '清平乐·村居',
        stage: 'videos',
        state: 'paused_needs_human',
        completedShots: 3,
        totalShots: 5,
        pauseReason: 'CAPTCHA_DETECTED',
        pauseDetail: 'Complete human check in Flow window',
        updatedAtMs: Date.now(),
      }),
    );
    expect(pill.textContent).toContain('CAPTCHA_DETECTED');
    root.querySelector<HTMLButtonElement>('[data-testid="wb-flow-pill-resume"]')!.click();
    expect(resumeFlowBatch).toHaveBeenCalledTimes(1);
    root.querySelector<HTMLButtonElement>('[data-testid="wb-flow-pill-focus"]')!.click();
    expect(focusFlowTab).toHaveBeenCalledTimes(1);

    // Degraded Flow DOM selectors -> surfaces Flow degradation warning banner in Workbench
    enhanced.updateState(
      makeState({
        active: false,
        state: 'idle',
        completedShots: 0,
        totalShots: 0,
        degradedAnchors: ['promptInput', 'generateButton'],
        brokenAnchors: [],
        updatedAtMs: Date.now(),
      }),
    );
    const banner = root.querySelector<HTMLElement>('[data-testid="wb-flow-dom-health-banner"]')!;
    expect(banner).not.toBeNull();
    expect(banner.textContent).toContain('promptInput, generateButton');
    expect(banner.textContent).toContain('selector-overrides.json');
    root.querySelector<HTMLButtonElement>('[data-testid="wb-flow-dom-health-dismiss"]')!.click();
    expect(root.querySelector('[data-testid="wb-flow-dom-health-banner"]')).toBeNull();
  });
});
