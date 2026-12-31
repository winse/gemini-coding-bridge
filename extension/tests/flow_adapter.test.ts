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
  querySelectorAllDeep,
  setLearnedSelectorsPersistor,
} from '../src/adapter/common/selector-health';
import {
  classifyFlowRpcPayload,
  installFlowReadOnlyNetworkHook,
  isFlowMutationRpcRequest,
} from '../entrypoints/flow-net-hook.content';
import {
  detectFlowCaptcha,
  discoverFlowAssetCards,
  executeFlowShotInPage,
  FlowExtensionEvent,
  FLOW_NET_HANDSHAKE_EVENT,
  FLOW_NET_MESSAGE_SOURCE,
  inspectFlowCaptcha,
  inspectFlowPage,
  probeFlowDomHealth,
  queryFlowAnchor,
  switchFlowGenerationMode,
  waitForFlowPageReady,
  writeFlowPrompt,
  writeFlowPromptWithMethod,
} from '../src/adapter/flow';
import {
  FlowDownloadRouter,
  isTrustedFlowMediaUrl,
  matchesExpectedStageMediaType,
  sanitizeFlowStudioRelativePath,
} from '../src/background/flow-download-router';
import {
  isAcceptableMediaUrlForStage,
  isLikelyImageThumbnailUrl,
  trySelectInProjectAssets,
} from '../src/adapter/flow/controller';
import { resolveToolResultOutcome } from '../src/agent/loop';
import {
  DEFAULT_FLOW_ENTRY_URL,
  FLOW_RUNTIME_MESSAGE_CHANNELS,
  FLOW_TAB_QUERY_PATTERNS,
  FlowBackgroundCoordinator,
  isFlowRuntimeMessageChannel,
  isTrustedFlowTabUrl,
  scoreFlowTabUrl,
} from '../src/background/flow-coordinator';
import { NativeHostClient, ToolClient } from '../src/native/client';
import { NativeTransport } from '../src/native/transport';
import { ToolArgsSchemas } from '../src/protocol/schemas';
import { buildApprovalCardModel } from '../src/approval/policy-view';
import {
  getBuildFlavorSpec,
  parseBuildPlatformFlavor,
  resolveBuildFlowEnabled,
} from '../src/platform/build-config';
import {
  buildInitialTaskPrompt,
  buildProtocolReminderPrompt,
  buildSubagentTaskPrompt,
} from '../src/protocol/prompt';
import { SUBAGENT_ROLE_PROFILES } from '../src/subagent/roles';
import { McpCatalogRegistry } from '../src/mcp/catalog';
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
  it('rejects incomplete or inconsistent generation limits and shot selections', () => {
    const args = { stage: 'images', shotIds: ['02'], budget: { imageRequests: 1, candidatesPerShot: 1, videoRequests: 0 } };
    const schema = ToolArgsSchemas.flow_batch_run;
    expect(schema.parse(args)).toEqual(args);
    for (const budget of [{}, { ...args.budget, videoRequests: -1 }, { ...args.budget, candidatesPerShot: 3 },
      { ...args.budget, imageRequests: 0.5 }, { ...args.budget, unknown: 4 }]) {
      expect(schema.safeParse({ ...args, budget }).success).toBe(false);
    }
    for (const shotIds of [[], ['02', '02']]) {
      expect(schema.safeParse({ ...args, shotIds }).success).toBe(false);
    }
  });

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

  it('Phase 1.1: unifies Google Flow into the single google package and discovers flow_* tools progressively via tool_lookup / get_tool_schema without bloating Round-1 prompt', () => {
    expect(parseBuildPlatformFlavor('google')).toBe('google');
    expect(parseBuildPlatformFlavor('google-flow')).toBe('google-flow');
    expect(parseBuildPlatformFlavor('flow')).toBe('google-flow');
    expect(parseBuildPlatformFlavor('all-flow')).toBe('all');

    // Unified `google` and `all` enable Flow by default in ONE extension package;
    // `chatgpt` and explicit `GCB_STORE_BUILD=1` / `GCB_ENABLE_FLOW=0` disable Flow cleanly.
    expect(resolveBuildFlowEnabled('google', {})).toBe(true);
    expect(resolveBuildFlowEnabled('google-flow', {})).toBe(true);
    expect(resolveBuildFlowEnabled('all', {})).toBe(true);
    expect(resolveBuildFlowEnabled('chatgpt', { GCB_ENABLE_FLOW: '1' })).toBe(false);
    expect(resolveBuildFlowEnabled('google', { GCB_STORE_BUILD: '1' })).toBe(false);
    expect(resolveBuildFlowEnabled('google', { GCB_ENABLE_FLOW: '0' })).toBe(false);
    expect(resolveBuildFlowEnabled('all', { GCB_ENABLE_FLOW: '1', GCB_STORE_BUILD: '1' })).toBe(
      false,
    );

    const unifiedGoogle = getBuildFlavorSpec('google');
    expect(unifiedGoogle.enableFlow).toBe(true);
    expect(unifiedGoogle.extensionName).toBe('Gemini Coding Bridge');
    expect(unifiedGoogle.extraPermissions).toEqual(['downloads', 'debugger', 'tabs']);
    expect(unifiedGoogle.flowMatchPatterns).toEqual([
      'https://flow.google.com/*',
      'https://labs.google/fx/*',
    ]);
    expect(unifiedGoogle.hostPermissions).toContain('https://gemini.google.com/*');
    expect(unifiedGoogle.hostPermissions).toContain('https://aistudio.google.com/*');
    expect(unifiedGoogle.hostPermissions).toContain('https://flow.google.com/*');
    expect(unifiedGoogle.hostPermissions).toContain('https://labs.google/fx/*');
    expect(unifiedGoogle.hostPermissions).toContain('https://flow-content.google/*');
    expect(unifiedGoogle.hostPermissions).toContain('http://127.0.0.1/*');

    const strippedGoogle = getBuildFlavorSpec('google', { enableFlow: false });
    expect(strippedGoogle.enableFlow).toBe(false);
    expect(strippedGoogle.extraPermissions).toEqual([]);
    expect(strippedGoogle.flowMatchPatterns).toEqual([]);
    expect(strippedGoogle.hostPermissions).toEqual([
      'https://gemini.google.com/*',
      'https://aistudio.google.com/*',
    ]);

    // Verify prompt zero-leak when Flow is explicitly disabled (e.g. GCB_STORE_BUILD=1)
    const strippedPrompt = buildInitialTaskPrompt({
      session: 's-cws',
      request: 'r-1',
      round: 1,
      projectName: 'demo',
      os: 'windows',
      userTask: 'Write unit tests',
      enableFlowTools: false,
    });
    expect(strippedPrompt).not.toContain('flow_inspect');
    expect(strippedPrompt).not.toContain('flow_batch_run');
    expect(strippedPrompt).not.toContain('flow_assemble_video');
    expect(strippedPrompt).not.toContain('Google Flow');
    expect(strippedPrompt).not.toContain('FlowStudio');
    expect(strippedPrompt).not.toContain('flow.google.com');

    // Verify Round-1 prompt stays lean: exposes ONLY the compact capability directory + tool_lookup/get_tool_schema
    // (does NOT dump all 5 flow_* tool signatures directly into Round 1)
    const flowPrompt = buildInitialTaskPrompt({
      session: 's-flow',
      request: 'r-1',
      round: 1,
      projectName: 'FlowStudio',
      os: 'windows',
      userTask: '制作《清平乐·村居》动态绘本',
      enableFlowTools: true,
    });
    expect(flowPrompt).toContain('[按需扩展能力目录（先 tool_lookup 检索，再调用）]');
    expect(flowPrompt).toContain('google_flow');
    expect(flowPrompt).toContain('tool_lookup');
    expect(flowPrompt).toContain('get_tool_schema');
    expect(flowPrompt).not.toContain('- flow_init_project(');
    expect(flowPrompt).not.toContain('- flow_batch_run(');

    // Progressive discovery via `tool_lookup` & `get_tool_schema` returns all 5 Flow tools, schemas & strict guardrails in 1ms
    const catalog = new McpCatalogRegistry();
    const lookupRes = catalog.executeMetaTool(
      'tool_lookup',
      { query: 'flow 视频' },
      { enableFlowTools: true },
    );
    const lookedUpNames = (lookupRes.tools as Array<{ name: string }>).map((t) => t.name);
    expect(lookedUpNames).toEqual([
      'flow_inspect',
      'flow_init_project',
      'flow_batch_run',
      'flow_get_status',
      'flow_assemble_video',
    ]);
    const packs = lookupRes.capabilityPacks as Array<{ packId: string; guidelines: string[] }>;
    expect(packs).toHaveLength(1);
    expect(packs[0]?.packId).toBe('google_flow');
    const joinedRules = packs[0]!.guidelines.join('\n');
    expect(joinedRules).toContain('https://flow.google.com/');
    expect(joinedRules).toContain('严禁使用本地 Python/PIL/FFmpeg 拼图、做幻灯片或剪片子来替代 Google Flow 生成视频');
    expect(joinedRules).toContain('本地 ffmpeg/ffprobe 仅用于校验');
    expect(joinedRules).toContain('严禁使用 run_command 或脚本扫描本机其他磁盘');

    const schemaRes = catalog.executeMetaTool(
      'get_tool_schema',
      { names: ['flow_init_project', 'flow_batch_run'] },
      { enableFlowTools: true },
    );
    const schemaNames = (schemaRes.schemas as Array<{ name: string }>).map((s) => s.name);
    expect(schemaNames).toEqual(['flow_init_project', 'flow_batch_run']);
    const initSchema = (schemaRes.schemas as Array<{ name: string; inputSchema: Record<string, unknown> }>)[0]!;
    expect(JSON.stringify(initSchema.inputSchema)).toContain('schema_version');
    expect(JSON.stringify(initSchema.inputSchema)).toContain('image_prompt');

    // Read-only `ask` mode filters out mutating Flow tools in `tool_lookup`
    const askLookup = catalog.executeMetaTool(
      'tool_lookup',
      { pack: 'google_flow' },
      { readOnlyOnly: true, enableFlowTools: true },
    );
    expect((askLookup.tools as Array<{ name: string }>).map((t) => t.name)).toEqual([
      'flow_inspect',
      'flow_get_status',
    ]);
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

  it('Phase 1.3: resolves 3-tier Flow selectors (Primary -> Fallback -> Semantic), records learned selectors, and applies hot selector-overrides', async () => {
    const persistedSnapshots: unknown[] = [];
    setLearnedSelectorsPersistor((map) => persistedSnapshots.push(map));

    // Only fallback/semantic selectors present (primary drifted upstream)
    document.body.innerHTML = `
      <main>
        <textarea placeholder="Describe your scene"></textarea>
        <button type="button" aria-label="Run generation">Run</button>
      </main>
    `;

    const report = probeFlowDomHealth(document, 'https://labs.google/fx/tools/flow/project/123');
    expect(report.status).toBe('degraded');
    expect(report.failedAnchors).toEqual([]);
    expect(report.degradedAnchors).toContain('promptInput');
    expect(report.degradedAnchors).toContain('generateButton');
    expect(report.sanitizedSummary).toContain('- Status: `degraded`');
    expect(report.sanitizedSummary).toContain('- Degraded anchors:');
    expect(persistedSnapshots.length).toBeGreaterThan(0);

    const learned = getLearnedSelectors();
    expect(learned.flow?.promptInput?.length).toBeGreaterThan(0);

    // Hot-override via ~/.gcb/selector-overrides.json restores `healthy` status immediately
    applyLearnedSelectors(learned);
    applySelectorOverrides({
      platforms: {
        flow: {
          promptInput: { primary: ['textarea[placeholder*="Describe" i]'] },
          generateButton: { primary: ['main button[aria-label*="Run" i]'] },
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

    // Live `https://flow.google.com/project/<uuid>` Angular Material DOM MUST report `healthy`
    // with zero degraded anchors on primary tier (no yellow warning banner).
    clearSelectorOverrides();
    clearLearnedSelectors();
    document.body.innerHTML = `
      <main>
        <form>
          <button type="button" aria-haspopup="menu" aria-label="Change generation mode" class="mat-mdc-button-base">Mode</button>
          <button type="button" aria-label="Add ingredient" class="mat-mdc-icon-button">+</button>
          <div contenteditable="true" role="textbox"></div>
          <button type="submit" class="mat-mdc-icon-button">Go</button>
        </form>
      </main>
    `;
    const liveFlowReport = probeFlowDomHealth(
      document,
      'https://flow.google.com/project/3d540b2e-be2a-4d73-b34f-5a6ed99405fe',
    );
    expect(liveFlowReport.status).toBe('healthy');
    expect(liveFlowReport.failedAnchors).toEqual([]);
    expect(liveFlowReport.degradedAnchors).toEqual([]);
    const tierByAnchor = Object.fromEntries(
      liveFlowReport.anchors.map((a) => [a.anchor, a.matchedTier]),
    );
    expect(tierByAnchor.promptInput).toBe('primary');
    expect(tierByAnchor.generateButton).toBe('primary');
    expect(tierByAnchor.modeSwitcher).toBe('primary');
    expect(tierByAnchor.frameUploadSlot).toBe('primary');

    // Re-probing after learned selectors are persisted MUST remain `healthy` with zero degradation
    const repeatLiveReport = probeFlowDomHealth(
      document,
      'https://flow.google.com/project/3d540b2e-be2a-4d73-b34f-5a6ed99405fe',
    );
    expect(repeatLiveReport.status).toBe('healthy');
    expect(repeatLiveReport.degradedAnchors).toEqual([]);

    const textbox = writeFlowPrompt(document, '白毛浮绿水，红掌拨清波');
    expect(textbox.textContent).toBe('白毛浮绿水，红掌拨清波');

    // Live `/project/<id>/chat/<chatId>` Agent chat sub-route:
    // - `modeSwitcher` MUST NOT false-match `"Add ingredients to the prompt box"` (zero degraded anchors!),
    //   even if a legacy learned selector `'button[aria-label*="Ingredients" i]'` was persisted.
    // - `agentModeDisabled` MUST honestly report `false` when on `/chat/...` or `agent-settings-button` is visible.
    clearSelectorOverrides();
    clearLearnedSelectors();
    applyLearnedSelectors({
      flow: {
        modeSwitcher: ['button[aria-label*="Ingredients" i]'],
      },
    });
    document.body.innerHTML = `
      <main>
        <button type="button" aria-label="Add ingredients to the prompt box" class="mdc-icon-button mat-mdc-icon-button mat-mdc-button-base mat-mdc-tooltip-trigger">+</button>
        <div role="textbox" contenteditable="true" aria-label="Describe your goal, @ to add media, / for..." class="ProseMirror"></div>
        <button type="button" aria-label="Agent settings, Standard" class="mdc-button mat-mdc-button-base mat-mdc-tooltip-trigger agent-settings-button">Standard</button>
        <button type="submit" aria-label="Start generation" class="mdc-icon-button mat-mdc-icon-button mat-mdc-button-base generate-icon-button">Go</button>
      </main>
    `;
    const addIngrClicks = vi.fn();
    document
      .querySelector<HTMLButtonElement>('button[aria-label*="Add ingredients" i]')!
      .addEventListener('click', addIngrClicks);

    const chatUrl =
      'https://flow.google.com/project/3d540b2e-be2a-4d73-b34f-5a6ed99405fe/chat/4bc5074a-50f0-476e-90d3-b39828daa9e5';
    const chatReport = probeFlowDomHealth(document, chatUrl);
    expect(chatReport.status).toBe('healthy');
    expect(chatReport.failedAnchors).toEqual([]);
    expect(chatReport.degradedAnchors).toEqual([]);
    expect(
      chatReport.anchors.find((a) => a.anchor === 'modeSwitcher')?.status,
    ).toBe('inactive');
    expect(
      chatReport.anchors.find((a) => a.anchor === 'generateButton')?.matchedSelector,
    ).toBe('button.generate-icon-button');

    const chatSnap = inspectFlowPage(document, chatUrl, { autoDisableAgentMode: true });
    expect(chatSnap.authenticated).toBe(true);
    expect(chatSnap.agentModeDisabled).toBe(false);
    expect(chatSnap.degradedAnchors).toEqual([]);
    expect(chatSnap.brokenAnchors).toEqual([]);

    // `switchFlowGenerationMode('ingredients_to_video')` MUST NOT click the upload button
    expect(await switchFlowGenerationMode(document, 'ingredients_to_video')).toBe(false);
    expect(addIngrClicks).not.toHaveBeenCalled();

    // Live `https://flow.google.com/` home route:
    // - Unrelated Angular Material `<div role="tablist"><div role="tab">` (projects/gallery tabs)
    //   MUST NOT false-match `modeSwitcher` or trigger a yellow degradation banner, even when a
    //   stale learned selector `'main [role="tablist"] [role="tab"]'` was previously persisted.
    // - `switchFlowGenerationMode` MUST NOT click unrelated tabs on `/`.
    clearSelectorOverrides();
    clearLearnedSelectors();
    applyLearnedSelectors({
      flow: {
        modeSwitcher: ['main [role="tablist"] [role="tab"]'],
      },
    });
    document.body.innerHTML = `
      <main>
        <button aria-label="More options" class="mdc-icon-button mat-mdc-icon-button mat-mdc-button-base mat-mdc-menu-trigger"></button>
        <button type="button" aria-label="Upload" class="mdc-icon-button mat-mdc-icon-button mat-mdc-button-base mat-mdc-tooltip-trigger"></button>
        <div role="textbox" contenteditable="true" aria-label="Create an ad, short film, moodboard" class="ProseMirror"></div>
        <button type="submit" aria-label="Start generation" class="mdc-icon-button mat-mdc-icon-button mat-mdc-button-base generate-icon-button"></button>
        <div role="tablist">
          <div role="tab" aria-selected="true">Projects</div>
          <div role="tab" aria-selected="false">Templates</div>
        </div>
        <button type="button" aria-label="Sort projects" class="mdc-icon-button mat-mdc-icon-button mat-mdc-button-base mat-mdc-menu-trigger"></button>
        <button type="button" class="home-footer-button"></button>
      </main>
    `;
    const homeTabClicks = vi.fn();
    for (const tab of Array.from(document.querySelectorAll('[role="tab"]'))) {
      tab.addEventListener('click', homeTabClicks);
    }

    const homeReport = probeFlowDomHealth(document, 'https://flow.google.com/');
    expect(homeReport.status).toBe('healthy');
    expect(homeReport.failedAnchors).toEqual([]);
    expect(homeReport.degradedAnchors).toEqual([]);
    expect(homeReport.anchors.find((a) => a.anchor === 'modeSwitcher')?.status).toBe('inactive');
    expect(homeReport.anchors.find((a) => a.anchor === 'promptInput')?.status).toBe('ok');
    expect(homeReport.anchors.find((a) => a.anchor === 'generateButton')?.status).toBe('ok');

    const homeSnap = inspectFlowPage(document, 'https://flow.google.com/', {
      autoDisableAgentMode: true,
    });
    expect(homeSnap.authenticated).toBe(true);
    expect(homeSnap.activeRoute).toBe('/');
    expect(homeSnap.degradedAnchors).toEqual([]);
    expect(homeSnap.brokenAnchors).toEqual([]);

    expect(await switchFlowGenerationMode(document, 'text_to_image')).toBe(false);
    expect(homeTabClicks).not.toHaveBeenCalled();

    // Genuine generation-mode tablist (`aria-label="Generation mode"`) stays `primary` & healthy,
    // and missing target modes never trigger blind clicks on the tablist container.
    clearSelectorOverrides();
    clearLearnedSelectors();
    document.body.innerHTML = `
      <main>
        <div role="tablist" aria-label="Generation mode">
          <button role="tab" aria-selected="true">Create image</button>
        </div>
        <div role="textbox" contenteditable="true" class="ProseMirror"></div>
        <button type="submit" aria-label="Start generation" class="generate-icon-button"></button>
      </main>
    `;
    const modeTablistClicks = vi.fn();
    document.querySelector('[role="tablist"]')!.addEventListener('click', modeTablistClicks);
    const modeTablistReport = probeFlowDomHealth(
      document,
      'https://flow.google.com/project/3d540b2e-be2a-4d73-b34f-5a6ed99405fe',
    );
    expect(modeTablistReport.status).toBe('healthy');
    expect(modeTablistReport.degradedAnchors).toEqual([]);
    expect(modeTablistReport.anchors.find((a) => a.anchor === 'modeSwitcher')?.matchedTier).toBe(
      'primary',
    );
    expect(await switchFlowGenerationMode(document, 'ingredients_to_video')).toBe(false);
    expect(modeTablistClicks).not.toHaveBeenCalled();
  });

  it('finds Flow composer anchors inside open Shadow DOM and via aria-label semantics', () => {
    const host = document.createElement('flow-creative-agent-prompt-box');
    const shadow = host.attachShadow({ mode: 'open' });
    const composer = document.createElement('div');
    composer.setAttribute('contenteditable', 'true');
    composer.setAttribute('role', 'textbox');
    composer.setAttribute('aria-label', 'Describe the video');
    const generate = document.createElement('button');
    generate.type = 'button';
    generate.setAttribute('aria-label', 'Start generation for this prompt');
    shadow.append(composer, generate);
    document.body.appendChild(host);

    expect(querySelectorAllDeep(document, '[contenteditable="true"][role="textbox"]')).toEqual([
      composer,
    ]);
    expect(queryFlowAnchor(document, 'promptInput')?.element).toBe(composer);
    expect(queryFlowAnchor(document, 'generateButton')?.element).toBe(generate);
    const report = probeFlowDomHealth(document, 'https://flow.google.com/project/shadow');
    expect(report.status).toBe('healthy');
    expect(report.failedAnchors).toEqual([]);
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
      expect(receivedEnvelopes).toEqual([
        { nonce: validNonce, kind: 'rpc_request_started' },
        { nonce: validNonce, kind: 'rate_limited' },
      ]);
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

  it('Hardening: parses batchexecute escaped URLs/IDs, preserves ingredient uploads alongside reused start_frame, syncs asset IDs before download click, and verifies FlowBackgroundCoordinator + timeouts', async () => {
    // 1. Google batchexecute double-escaped JSON & signed GCS URL unescaping
    const escapedBody = String.raw`)]}'\n[["wrb.fr","abc","{\"mediaGenerationId\":\"card_escaped_01\",\"url\":\"https:\/\/storage.googleapis.com\/aisandbox\/clip.mp4?Expires=1700000000\u0026Signature=abc\u003d\u003d\",\"remainingCredits\":420}"]]`;
    const parsed = classifyFlowRpcPayload(200, 'https://labs.google/fx/api/batchexecute', escapedBody);
    expect(parsed?.kind).toBe('generation_completed');
    expect(parsed?.inProjectAssetIds).toEqual(['card_escaped_01']);
    expect(parsed?.mediaUrls).toEqual([
      'https://storage.googleapis.com/aisandbox/clip.mp4?Expires=1700000000&Signature=abc==',
    ]);
    expect(parsed?.creditsRemaining).toBe(420);

    // 2. Role-aware asset upload: reusing `start_frame` in-project MUST STILL upload `ingredient` char ref,
    //    and `onDiscoveredAssetIds` MUST run strictly BEFORE download button click!
    document.body.innerHTML = `
      <main>
        <div role="tablist" aria-label="Generation mode">
          <button role="tab" data-flow-mode="ingredients_to_video" aria-selected="false">Ingredients to Video</button>
        </div>
        <button data-flow-anchor="aspect-ratio" aria-label="Aspect ratio">Ratio</button>
        <button data-flow-anchor="output-count" aria-label="Outputs">Count</button>
        <input type="file" accept="image/png" multiple />
        <textarea data-flow-anchor="prompt-input"></textarea>
        <button data-flow-anchor="generate-button">Generate</button>
        <div id="gallery">
          <article data-flow-asset-id="existing_start_card">
            <img src="https://lh3.googleusercontent.com/approved05" />
            <button data-flow-action="use-as-frame">Use as frame</button>
          </article>
        </div>
      </main>
    `;

    // Dropdown popovers for aspect ratio & output count open on trigger click
    document.querySelector('[data-flow-anchor="aspect-ratio"]')!.addEventListener('click', () => {
      const opt = document.createElement('button');
      opt.setAttribute('role', 'option');
      opt.setAttribute('aria-label', '9:16');
      opt.addEventListener('click', () => opt.setAttribute('aria-selected', 'true'));
      document.body.appendChild(opt);
    });
    let outputCountSelected = false;
    document.querySelector('[data-flow-anchor="output-count"]')!.addEventListener('click', () => {
      const opt = document.createElement('button');
      opt.setAttribute('role', 'option');
      opt.setAttribute('data-value', '1');
      opt.addEventListener('click', () => {
        outputCountSelected = true;
        opt.setAttribute('aria-selected', 'true');
      });
      document.body.appendChild(opt);
    });

    const callOrder: string[] = [];
    const genBtn = document.querySelector<HTMLButtonElement>('[data-flow-anchor="generate-button"]')!;
    genBtn.addEventListener(
      'click',
      () => {
        const gallery = document.getElementById('gallery')!;
        const card = document.createElement('article');
        card.setAttribute('data-flow-asset-id', 'new_video_card_order');
        const vid = document.createElement('video');
        vid.setAttribute('src', 'https://storage.googleapis.com/aisandbox/05_new.mp4');
        const dl = document.createElement('button');
        dl.setAttribute('data-flow-anchor', 'download-button');
        dl.addEventListener('click', () => callOrder.push('download_clicked'));
        card.appendChild(vid);
        card.appendChild(dl);
        gallery.appendChild(card);
      },
      { once: true },
    );

    const fetchedFilenames: string[] = [];
    const res = await executeFlowShotInPage(
      document,
      'https://labs.google/fx/tools/flow',
      {
        type: 'flow.exec_shot',
        requestId: 'req-role-test',
        projectId: '01_qingpingle_cunju',
        shotId: '05',
        stage: 'video',
        mode: 'ingredients_to_video',
        composedPrompt: 'Toddler peeling lotus pod',
        model: 'veo-3.1-fast',
        aspectRatio: '9:16',
        outputCount: 1,
        inProjectAssetIds: ['existing_start_card'],
        loopbackAssetTickets: [
          {
            port: 51234,
            path: '/flow-asset/0123456789abcdef0123456789abcdef/05.png',
            filename: '05.png',
            role: 'start_frame',
          },
          {
            port: 51234,
            path: '/flow-asset/fedcba9876543210fedcba9876543210/char_song_boy.png',
            filename: 'char_song_boy.png',
            role: 'ingredient',
          },
        ],
        targetRelPaths: ['01_清平乐_村居/03_clips/05.mp4'],
      },
      {
        fetchLoopbackAsset: async (ticket) => {
          fetchedFilenames.push(ticket.filename);
          return new File(['img'], ticket.filename, { type: 'image/png' });
        },
        onDiscoveredAssetIds: (ids) => {
          callOrder.push(`sync_ids:${ids.join(',')}`);
        },
        pollIntervalMs: 20,
      },
    );

    expect(res.status).toBe('submitted_and_triggered');
    // start_frame was satisfied by `existing_start_card`, while ingredient `char_song_boy.png` WAS uploaded!
    expect(fetchedFilenames).toEqual(['char_song_boy.png']);
    expect(outputCountSelected).toBe(true);
    expect(callOrder).toEqual(['sync_ids:new_video_card_order', 'download_clicked']);

    // 3. FlowDownloadRouter backfill on in-progress downloads + FlowBackgroundCoordinator safety checks
    const savedEvents: Array<Extract<FlowExtensionEvent, { type: 'flow.asset_saved' }>> = [];
    const router = new FlowDownloadRouter({ onAssetSaved: (ev) => savedEvents.push(ev) });
    router.registerExpectationSlot({
      requestId: 'req-backfill',
      projectId: 'p',
      shotId: '01',
      stage: 'image',
      managedFlowTabId: 9,
      targetRelPaths: ['p/01_candidates/01_v1.png'],
    });
    const suggest = vi.fn();
    expect(
      router.handleDeterminingFilename(
        { id: 101, tabId: 9, url: 'blob:https://labs.google/x', mime: 'image/png' },
        suggest,
      ),
    ).toBe(true);
    // Backfill arrives before download completes
    router.updateSlotDiscoveredAssetIds('req-backfill', ['card_backfilled_1']);
    router.handleDownloadChanged({ id: 101, state: { current: 'complete' } });
    expect(savedEvents[0]?.inProjectAssetId).toBe('card_backfilled_1');

    // Coordinator: rejects untrusted direct-download URLs & does not retry mid-flight exec_shot failures
    const reportedEvents: FlowExtensionEvent[] = [];
    const mockHost = {
      reportFlowEvent: vi.fn(async (ev: FlowExtensionEvent) => {
        reportedEvents.push(ev);
        return { ok: true };
      }),
    } as unknown as ToolClient;
    const origChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    const sendMessageTabSpy = vi.fn(async () => {
      throw new Error('The message port closed before a response was received.');
    });
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { id: 'test-ext-id' },
      tabs: {
        get: vi.fn(async (id: number) => ({
          id,
          url: 'https://labs.google/fx/tools/flow',
          status: 'complete',
          windowId: 1,
        })),
        query: vi.fn(async () => [{ id: 55, url: 'https://labs.google/fx/tools/flow', status: 'complete' }]),
        update: vi.fn(async () => ({})),
        sendMessage: sendMessageTabSpy,
        onRemoved: { addListener: vi.fn() },
      },
      windows: { get: vi.fn(async () => ({ id: 1, state: 'normal' })) },
      downloads: {
        download: vi.fn(async () => 1),
        onDeterminingFilename: { addListener: vi.fn(), removeListener: vi.fn() },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    };
    try {
      const coord = new FlowBackgroundCoordinator({ host: mockHost });
      const badDlResp = vi.fn();
      coord.handleRuntimeMessage(
        { channel: 'gcb:flow-direct-download', url: 'https://evil.example/payload.mp4' },
        { id: 'test-ext-id', tab: { url: 'https://labs.google/fx/tools/flow' } } as chrome.runtime.MessageSender,
        badDlResp,
      );
      expect(badDlResp).toHaveBeenCalledWith(
        expect.objectContaining({ ok: false }),
      );

      // Mid-flight channel closure on flow.exec_shot MUST NOT retry 4 times (prevents double credit billing!)
      await coord.handleHostCommand({
        v: 1,
        kind: 'host_command',
        cmdId: 'cmd-1',
        method: 'flow.exec_shot',
        params: {
          requestId: 'req-no-retry',
          projectId: 'p',
          shotId: '01',
          stage: 'video',
          mode: 'frames_to_video',
          composedPrompt: 'test',
          model: 'veo-3.1-fast',
          aspectRatio: '16:9',
          outputCount: 1,
          targetRelPaths: ['p/03_clips/01.mp4'],
        },
      });
      expect(sendMessageTabSpy).toHaveBeenCalledTimes(1);
      expect(reportedEvents.some((e) => e.type === 'flow.paused_needs_human')).toBe(true);
    } finally {
      (globalThis as unknown as { chrome?: unknown }).chrome = origChrome;
    }

    // 4. Schema contract alignment & long-running callTool timeout & Flow approval card formatting
    expect(
      ToolArgsSchemas.flow_init_project.safeParse({
        manifest: { schema_version: '1.0' },
        autoAdvanceVideos: true,
      }).success,
    ).toBe(true);
    expect(
      ToolArgsSchemas.flow_assemble_video.safeParse({
        projectId: '01_qingpingle_cunju',
        allowSilentTtsFallback: true,
      }).success,
    ).toBe(true);

    const requestSpy = vi.fn(async () => ({ ok: true }));
    const mockTransport = {
      onDisconnect: () => () => undefined,
      request: requestSpy,
    } as unknown as NativeTransport;
    const client = new NativeHostClient(mockTransport);
    await client.callTool({
      sessionId: 's1',
      workspaceId: 'w1',
      operationId: 'op1',
      name: 'flow_batch_run',
      args: { stage: 'videos' },
    });
    expect(requestSpy).toHaveBeenLastCalledWith('tool.call', expect.anything(), 1_800_000);
    await client.callTool({
      sessionId: 's1',
      workspaceId: 'w1',
      operationId: 'op2',
      name: 'flow_assemble_video',
      args: {},
    });
    expect(requestSpy).toHaveBeenLastCalledWith('tool.call', expect.anything(), 600_000);

    const card = buildApprovalCardModel({
      operationId: 'op-flow',
      tool: 'flow_batch_run',
      requiresApproval: true,
      summary: '执行 Google Flow 媒体流水线工具 flow_batch_run',
      expectedHashes: [],
      risks: ['该操作将在浏览器中向 Google Flow 提交生成任务并消耗 AI 积分'],
    });
    expect(card.subline).toContain('flow_batch_run');
    expect(card.subline).not.toContain('变更文件');
    expect(card.expandableDetailBody).toContain('消耗 AI 积分');
  });

  it('supports flow.google.com alongside legacy labs.google/fx/*, auto-reloads stale tabs on contentScriptUnreachable, and renders accurate connectivity banner', async () => {
    expect(DEFAULT_FLOW_ENTRY_URL).toBe('https://flow.google.com/');
    expect(FLOW_TAB_QUERY_PATTERNS).toEqual([
      'https://flow.google.com/*',
      'https://labs.google/fx/*',
    ]);

    expect(isTrustedFlowTabUrl('https://flow.google.com/')).toBe(true);
    expect(isTrustedFlowTabUrl('https://flow.google.com/project/abc-123')).toBe(true);
    expect(isTrustedFlowTabUrl('https://labs.google/fx/tools/flow')).toBe(true);
    expect(isTrustedFlowTabUrl('https://flow.google.com.evil.example/')).toBe(false);
    expect(isTrustedFlowTabUrl('http://flow.google.com/')).toBe(false);
    expect(isTrustedFlowTabUrl('https://labs.google/other')).toBe(false);

    expect(isTrustedFlowMediaUrl('blob:https://flow.google.com/uuid-flow-1')).toBe(true);
    expect(isTrustedFlowMediaUrl('https://flow.google.com/media/1.png')).toBe(true);
    expect(
      isTrustedFlowMediaUrl(
        'https://flow-content.google/video/e7336be0-d29d-4356-b6c8-8d4867d8b22a?Expires=1798661850&KeyName=labs-flow-prod-cdn-key&Signature=abc',
      ),
    ).toBe(true);
    expect(isTrustedFlowMediaUrl('https://flow-content.google.evil.example/video/1')).toBe(false);
    expect(isTrustedFlowMediaUrl('blob:https://labs.google/uuid-labs-1')).toBe(true);
    expect(isTrustedFlowMediaUrl('https://flow.google.com.evil.example/a.png')).toBe(false);

    // 1. Read-only network hook observes `flow.google.com` RPC traffic without mutating outgoing requests
    const origFetch = window.fetch;
    const receivedNetEvents: unknown[] = [];
    const onMsg = (evt: MessageEvent) => {
      if (evt.data?.source === FLOW_NET_MESSAGE_SOURCE) {
        receivedNetEvents.push(evt.data.payload);
      }
    };
    window.addEventListener('message', onMsg);
    window.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          mediaGenerationId: 'flow_com_card_1',
          url: 'https://lh4.googleusercontent.com/flow-com-preview',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof window.fetch;
    const detachNet = installFlowReadOnlyNetworkHook(window);
    try {
      const nonce = '0123456789abcdef0123456789abcdef';
      window.dispatchEvent(new CustomEvent(FLOW_NET_HANDSHAKE_EVENT, { detail: { nonce } }));
      await window.fetch('https://flow.google.com/api/generate', { method: 'POST' });
      await new Promise((r) => setTimeout(r, 30));
      expect(receivedNetEvents).toHaveLength(2);
      expect(receivedNetEvents[0]).toMatchObject({
        kind: 'rpc_request_started',
        endpoint: 'https://flow.google.com/api/generate',
      });
      expect(receivedNetEvents[1]).toMatchObject({
        kind: 'generation_completed',
        inProjectAssetIds: ['flow_com_card_1'],
        mediaUrls: ['https://lh4.googleusercontent.com/flow-com-preview'],
      });
    } finally {
      detachNet();
      window.removeEventListener('message', onMsg);
      window.fetch = origFetch;
    }

    // 2. Coordinator trusts `flow.google.com`, queries both URL patterns, and auto-reloads a stale
    //    already-open Flow tab ONCE when content script is unreachable (e.g. post extension reload).
    const reportedEvents: FlowExtensionEvent[] = [];
    const mockHost = {
      reportFlowEvent: vi.fn(async (ev: FlowExtensionEvent) => {
        reportedEvents.push(ev);
        return { ok: true };
      }),
    } as unknown as ToolClient;
    const origChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    let reloaded = false;
    const reloadSpy = vi.fn(async () => {
      reloaded = true;
    });
    const querySpy = vi.fn(async () => [
      { id: 77, url: 'https://flow.google.com/', status: 'complete', windowId: 3 },
    ]);
    const sendMessageSpy = vi.fn(async () => {
      if (!reloaded) {
        throw new Error('Could not establish connection. Receiving end does not exist.');
      }
      return { ok: true };
    });
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { id: 'test-ext-id' },
      tabs: {
        get: vi.fn(async (id: number) => ({
          id,
          url: 'https://flow.google.com/',
          status: 'complete',
          windowId: 3,
        })),
        query: querySpy,
        update: vi.fn(async () => ({})),
        reload: reloadSpy,
        sendMessage: sendMessageSpy,
        onRemoved: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      windows: { get: vi.fn(async () => ({ id: 3, state: 'normal' })) },
      downloads: {
        download: vi.fn(async () => 42),
        onDeterminingFilename: { addListener: vi.fn(), removeListener: vi.fn() },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    };
    try {
      const coord = new FlowBackgroundCoordinator({ host: mockHost });

      // Runtime event from `https://flow.google.com/` is accepted
      const evResp = vi.fn();
      coord.handleRuntimeMessage(
        {
          channel: 'gcb:flow-event',
          event: {
            type: 'flow.inspect_result',
            requestId: 'req-flow-com',
            authenticated: true,
            activeRoute: '/',
            agentModeDisabled: true,
            availableModels: ['veo-3.1-fast'],
            degradedAnchors: [],
            brokenAnchors: [],
          },
        },
        {
          id: 'test-ext-id',
          tab: { url: 'https://flow.google.com/' },
        } as chrome.runtime.MessageSender,
        evResp,
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(evResp).toHaveBeenCalledWith({ ok: true });

      // Stale tab inspect auto-reloads ONCE and recovers without emitting `contentScriptUnreachable`
      await coord.handleHostCommand({
        v: 1,
        kind: 'host_command',
        cmdId: 'cmd-inspect-recover',
        method: 'flow.inspect',
        params: { requestId: 'req-recover-1', ensureTabOpen: true },
      });
      expect(querySpy).toHaveBeenCalledWith({
        url: ['https://flow.google.com/*', 'https://labs.google/fx/*'],
      });
      expect(reloadSpy).toHaveBeenCalledTimes(1);
      expect(reloadSpy).toHaveBeenCalledWith(77);
      expect(
        reportedEvents.some(
          (e) =>
            e.type === 'flow.inspect_result' &&
            e.brokenAnchors.includes('contentScriptUnreachable'),
        ),
      ).toBe(false);
    } finally {
      (globalThis as unknown as { chrome?: unknown }).chrome = origChrome;
    }

    // 3. Workbench banner distinguishes `contentScriptUnreachable` from real DOM selector breakage
    const root = document.createElement('div');
    const centerPane = document.createElement('div');
    centerPane.className = 'wb-center-pane';
    root.appendChild(centerPane);
    document.body.appendChild(root);

    const focusSpy = vi.fn(async () => undefined);
    const wrapped = enhanceWorkbenchWithFlowBatchPill(
      root,
      { focusFlowTab: focusSpy },
      { updateState: vi.fn() },
    );
    wrapped.updateState({
      flowBatchStatus: {
        active: false,
        state: 'idle',
        completedShots: 0,
        totalShots: 0,
        brokenAnchors: ['contentScriptUnreachable'],
        degradedAnchors: [],
        updatedAtMs: Date.now(),
      },
    } as unknown as BridgeDashboardState);

    const banner = root.querySelector<HTMLElement>('[data-testid="wb-flow-dom-health-banner"]')!;
    expect(banner).not.toBeNull();
    expect(banner.textContent).toContain('页面脚本未连接');
    expect(banner.textContent).not.toContain('上游网页可能已改版');
    expect(banner.textContent).not.toContain('selector-overrides.json');
    const focusBtn = root.querySelector<HTMLButtonElement>(
      '[data-testid="wb-flow-dom-health-focus"]',
    )!;
    expect(focusBtn).not.toBeNull();
    focusBtn.click();
    expect(focusSpy).toHaveBeenCalledTimes(1);

    // 4. CSS layout contract: top health banners must NEVER push `.wb-layout` / bottom composer off-screen.
    const wbStyleCss = fs.readFileSync(
      path.join(EXT_ROOT, 'entrypoints', 'workbench', 'style.css'),
      'utf8',
    );
    const wbDockCss = fs.readFileSync(
      path.join(EXT_ROOT, 'entrypoints', 'workbench', 'dock.css'),
      'utf8',
    );
    expect(wbStyleCss).toMatch(
      /#workbench-app\s*\{[^}]*display:\s*flex;[^}]*flex-direction:\s*column;[^}]*min-height:\s*0;/,
    );
    expect(wbStyleCss).toMatch(/\.wb-layout\s*\{[^}]*flex:\s*1\s+1\s+0%;[^}]*min-height:\s*0;/);
    expect(wbStyleCss).toMatch(/#workbench-app\s*>\s*\.wb-layout\s*\{[^}]*height:\s*auto;/);
    expect(wbDockCss).toMatch(/\.wb-health-banner\s*\{[^}]*flex:\s*0\s+0\s+auto;/);
  });

  it('v0.3.17: ignores passive invisible reCAPTCHA v3/Enterprise iframes while still pausing on real visible challenges and forwarding captchaDetected in flow.inspect_result', async () => {
    const flowUrl =
      'https://flow.google.com/project/3d540b2e-be2a-4d73-b34f-5a6ed99405fe/chat/4bc5074a-50f0-476e-90d3-b39828daa9e5';

    // 1. Live Google Flow passive reCAPTCHA Enterprise artifacts MUST NOT trigger false-positive CAPTCHA_DETECTED:
    //    - visible `.grecaptcha-badge` with `size=invisible` anchor iframe
    //    - pre-mounted hidden `bframe` (`visibility: hidden; opacity: 0; top: -10000px`)
    //    - off-screen `bframe` positioned at `top: -10000px` without `visibility: hidden`
    //    - invisible `data-sitekey` button / empty placeholder / 0x0 hidden iframe
    document.body.innerHTML = `
      <main>
        <div role="textbox" contenteditable="true" class="ProseMirror"></div>
        <button type="submit" aria-label="Start generation" class="generate-icon-button g-recaptcha" data-sitekey="6LeFlowKey">Go</button>
        <div class="g-recaptcha" data-sitekey="6LeFlowKey" data-size="invisible"></div>
        <div data-sitekey="6LeEmptyMount"></div>
      </main>
      <div class="grecaptcha-badge" data-style="bottomright" style="width: 256px; height: 60px;">
        <div class="grecaptcha-logo">
          <iframe title="reCAPTCHA" width="256" height="60" role="presentation"
            src="https://www.google.com/recaptcha/enterprise/anchor?ar=1&k=6LeFlowKey&size=invisible&cb=abc">
          </iframe>
        </div>
      </div>
      <div style="visibility: hidden; position: absolute; width: 100%; top: -10000px; left: 0px; opacity: 0;">
        <iframe title="recaptcha challenge expires in two minutes"
          src="https://www.google.com/recaptcha/enterprise/bframe?hl=en&k=6LeFlowKey">
        </iframe>
      </div>
      <div style="position: absolute; top: -10000px; left: 0px;">
        <iframe title="recaptcha challenge expires in two minutes"
          src="https://www.google.com/recaptcha/api2/bframe?hl=en&k=6LeFlowKey">
        </iframe>
      </div>
      <iframe width="0" height="0" src="https://www.google.com/recaptcha/api2/anchor?k=6LeFlowKey"></iframe>
    `;

    expect(detectFlowCaptcha(document, flowUrl)).toBe(false);
    const cleanSnap = inspectFlowPage(document, flowUrl, { autoDisableAgentMode: true });
    expect(cleanSnap.captchaDetected).toBe(false);
    expect(cleanSnap.captchaDetail).toBeUndefined();

    // Dry-run execution MUST proceed cleanly without false-positive CAPTCHA pause
    const cleanEvents: FlowExtensionEvent[] = [];
    const dryRes = await executeFlowShotInPage(
      document,
      flowUrl,
      {
        type: 'flow.exec_shot',
        requestId: 'req-v0317-clean-dry',
        projectId: 'yong-e-v0315-test',
        shotId: '01',
        stage: 'image',
        mode: 'text_to_image',
        composedPrompt: 'White goose floating on emerald pond, ink wash style',
        model: 'nano-banana-2',
        aspectRatio: '16:9',
        outputCount: 1,
        dryRun: true,
        targetRelPaths: ['yong-e-v0315-test/01_candidates/01_v1.png'],
      },
      { onEvent: (ev) => cleanEvents.push(ev) },
    );
    expect(dryRes.status).toBe('dry_run_ok');
    expect(cleanEvents.some((e) => e.type === 'flow.paused_needs_human')).toBe(false);
    expect(cleanEvents.some((e) => e.type === 'flow.shot_submitted' && e.dryRun === true)).toBe(
      true,
    );

    // 2. Real-browser 0x0 unrendered iframe (when documentElement has non-zero layout) MUST NOT trigger
    document.body.innerHTML = `
      <main>
        <div role="textbox" contenteditable="true" class="ProseMirror"></div>
        <button type="submit" class="generate-icon-button">Go</button>
      </main>
      <iframe id="zero-rect-frame" src="https://www.google.com/recaptcha/enterprise/bframe?k=6Le"></iframe>
    `;
    const zeroRectFrame = document.getElementById('zero-rect-frame')!;
    const frameRectSpy = vi.spyOn(zeroRectFrame, 'getBoundingClientRect').mockReturnValue({
      width: 0,
      height: 0,
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    const docRectSpy = vi
      .spyOn(document.documentElement, 'getBoundingClientRect')
      .mockReturnValue({
        width: 1280,
        height: 800,
        top: 0,
        left: 0,
        right: 1280,
        bottom: 800,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
    try {
      expect(detectFlowCaptcha(document, flowUrl)).toBe(false);
    } finally {
      frameRectSpy.mockRestore();
      docRectSpy.mockRestore();
    }

    // 3. Combo test: passive `.grecaptcha-badge` FIRST in DOM + active visible `bframe` SECOND MUST still pause!
    document.body.innerHTML = `
      <main>
        <div role="textbox" contenteditable="true" class="ProseMirror"></div>
        <button type="submit" class="generate-icon-button">Go</button>
      </main>
      <div class="grecaptcha-badge">
        <iframe title="reCAPTCHA" src="https://www.google.com/recaptcha/enterprise/anchor?k=6Le&size=invisible"></iframe>
      </div>
      <div style="visibility: visible; opacity: 1;">
        <iframe title="recaptcha challenge expires in two minutes"
          src="https://www.recaptcha.net/recaptcha/enterprise/bframe?hl=zh-CN&k=6Le">
        </iframe>
      </div>
    `;
    const activeBframe = inspectFlowCaptcha(document, flowUrl);
    expect(activeBframe.detected).toBe(true);
    expect(activeBframe.detail).toMatch(/bframe/i);

    const pausedEvents: FlowExtensionEvent[] = [];
    const pausedRes = await executeFlowShotInPage(
      document,
      flowUrl,
      {
        type: 'flow.exec_shot',
        requestId: 'req-v0317-real-captcha',
        projectId: 'yong-e-v0315-test',
        shotId: '01',
        stage: 'image',
        mode: 'text_to_image',
        composedPrompt: 'Test prompt',
        model: 'nano-banana-2',
        aspectRatio: '16:9',
        outputCount: 1,
        dryRun: true,
        targetRelPaths: ['yong-e-v0315-test/01_candidates/01_v1.png'],
      },
      { onEvent: (ev) => pausedEvents.push(ev) },
    );
    expect(pausedRes.status).toBe('paused_needs_human');
    expect(pausedEvents).toContainEqual(
      expect.objectContaining({
        type: 'flow.paused_needs_human',
        reason: 'CAPTCHA_DETECTED',
        detail: expect.stringMatching(/bframe/i),
      }),
    );

    // 4. Other real visible challenges: v2 checkbox anchor, Cloudflare Turnstile, #captcha-form, and google.com/sorry/index
    document.body.innerHTML = `
      <iframe title="reCAPTCHA" width="304" height="78"
        src="https://www.google.com/recaptcha/api2/anchor?ar=1&k=6Le&size=normal"></iframe>
    `;
    expect(detectFlowCaptcha(document, flowUrl)).toBe(true);

    document.body.innerHTML = `
      <iframe src="https://challenges.cloudflare.com/turnstile/v0/api"></iframe>
    `;
    expect(detectFlowCaptcha(document, flowUrl)).toBe(true);

    document.body.innerHTML = `<form id="captcha-form">Verify</form>`;
    expect(detectFlowCaptcha(document, flowUrl)).toBe(true);

    document.body.innerHTML = `<div>Normal body</div>`;
    expect(
      detectFlowCaptcha(
        document,
        'https://www.google.com/sorry/index?continue=https://flow.google.com/',
      ),
    ).toBe(true);

    // 5. Contract check: `flow.content.ts` forwards `captchaDetected` & `captchaDetail` in `flow.inspect_result`
    const flowContentSrc = fs.readFileSync(
      path.join(EXT_ROOT, 'entrypoints', 'flow.content.ts'),
      'utf8',
    );
    const captchaForwardMatches = flowContentSrc.match(/captchaDetected:\s*snap\.captchaDetected/g);
    expect(captchaForwardMatches?.length).toBeGreaterThanOrEqual(2);
    expect(flowContentSrc).toContain('captchaDetail: snap.captchaDetail');
  });

  it('ProseMirror paste + async generateButton enable wait recovers from disabled button and reports diagnostics on timeout', async () => {
    const flowUrl =
      'https://flow.google.com/project/9115c772-32f4-47f3-9bca-bbb66523924a/chat/d4c40ea9-7afb-4a57-a4d7-102f56f09b7d';

    // 1. Live ProseMirror handles ClipboardEvent('paste') and enables generate button asynchronously
    document.body.innerHTML = `
      <main>
        <div role="textbox" contenteditable="true" class="ProseMirror"><p><br class="ProseMirror-trailingBreak"></p></div>
        <button type="submit" aria-label="Start generation" class="generate-icon-button" disabled>Go</button>
      </main>
    `;
    const pm = document.querySelector<HTMLElement>('.ProseMirror')!;
    const genBtn = document.querySelector<HTMLButtonElement>('button.generate-icon-button')!;
    pm.addEventListener('paste', (e) => {
      const text = (e as ClipboardEvent).clipboardData?.getData('text/plain') ?? '';
      e.preventDefault();
      pm.innerHTML = '';
      const p = document.createElement('p');
      p.textContent = text;
      pm.appendChild(p);
      setTimeout(() => {
        genBtn.disabled = false;
      }, 45);
    });

    const events: FlowExtensionEvent[] = [];
    const okRes = await executeFlowShotInPage(
      document,
      flowUrl,
      {
        type: 'flow.exec_shot',
        requestId: 'req-pm-async-enable',
        projectId: 'yong-e-v0317-fresh',
        shotId: '01',
        stage: 'image',
        mode: 'text_to_image',
        composedPrompt: 'Snow-white goose gliding across misty pond',
        model: 'nano-banana-2',
        aspectRatio: '16:9',
        outputCount: 1,
        dryRun: true,
        targetRelPaths: ['yong-e-v0317-fresh/01_candidates/01_v1.png'],
      },
      {
        onEvent: (ev) => events.push(ev),
        pollIntervalMs: 15,
        generateReadyTimeoutMs: 500,
      },
    );
    expect(okRes.status).toBe('dry_run_ok');
    expect(pm.textContent).toContain('Snow-white goose gliding across misty pond');
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'flow.shot_submitted', dryRun: true }),
    );

    // 2. Fallback `<p>` write when paste is ignored still populates ProseMirror and enables via input event
    document.body.innerHTML = `
      <main>
        <div role="textbox" contenteditable="true" class="ProseMirror"><p><br class="ProseMirror-trailingBreak"></p></div>
        <button type="submit" aria-label="Start generation" class="generate-icon-button" aria-disabled="true">Go</button>
      </main>
    `;
    const pm2 = document.querySelector<HTMLElement>('.ProseMirror')!;
    const genBtn2 = document.querySelector<HTMLButtonElement>('button.generate-icon-button')!;
    pm2.addEventListener('input', () => {
      if ((pm2.textContent ?? '').trim().length > 0) {
        genBtn2.setAttribute('aria-disabled', 'false');
      }
    });
    const writeOut = writeFlowPromptWithMethod(document, 'Line one\nLine two');
    expect(writeOut.method).toBe('fallback-dom');
    expect(pm2.querySelectorAll('p').length).toBe(2);
    expect(genBtn2.getAttribute('aria-disabled')).toBe('false');

    // 3. Permanently disabled button emits SELECTOR_BROKEN with diagnostic context
    document.body.innerHTML = `
      <main>
        <div role="textbox" contenteditable="true" class="ProseMirror"><p><br></p></div>
        <button type="submit" aria-label="Start generation" class="generate-icon-button" disabled>Go</button>
      </main>
    `;
    const failEvents: FlowExtensionEvent[] = [];
    const failRes = await executeFlowShotInPage(
      document,
      flowUrl,
      {
        type: 'flow.exec_shot',
        requestId: 'req-pm-still-disabled',
        projectId: 'yong-e-v0317-fresh',
        shotId: '01',
        stage: 'image',
        mode: 'text_to_image',
        composedPrompt: 'Still disabled test prompt',
        model: 'nano-banana-2',
        aspectRatio: '16:9',
        outputCount: 1,
        dryRun: true,
        targetRelPaths: ['yong-e-v0317-fresh/01_candidates/01_v1.png'],
      },
      {
        onEvent: (ev) => failEvents.push(ev),
        pollIntervalMs: 15,
        generateReadyTimeoutMs: 120,
      },
    );
    expect(failRes.status).toBe('paused_needs_human');
    expect(failEvents).toContainEqual(
      expect.objectContaining({
        type: 'flow.paused_needs_human',
        reason: 'SELECTOR_BROKEN',
        detail: expect.stringMatching(/writeMethod=.*btnFound=true.*disabled=true.*promptLen=/),
      }),
    );
  });

  it('SPA hydration wait, Material icon Sign-in detection, rich broken diagnostics, and Flow banner re-inspect', async () => {
    const flowHomeUrl = 'https://flow.google.com/';

    // 1. Cold-start empty Angular shell -> waits for async hydration and resolves healthy without false brokenAnchors
    document.body.innerHTML = `<app-root><div role="progressbar"></div></app-root>`;
    setTimeout(() => {
      document.body.innerHTML = `
        <main>
          <div role="textbox" contenteditable="true" aria-label="Create an ad, short film, moodboard" class="ProseMirror"></div>
          <button type="submit" aria-label="Start generation" class="generate-icon-button">Go</button>
        </main>
      `;
    }, 60);

    const hydratedSnap = await waitForFlowPageReady(document, () => flowHomeUrl, {
      autoDisableAgentMode: true,
      timeoutMs: 1_500,
      pollIntervalMs: 30,
    });
    expect(hydratedSnap.authenticated).toBe(true);
    expect(hydratedSnap.activeRoute).toBe('/');
    expect(hydratedSnap.brokenAnchors).toEqual([]);
    expect(hydratedSnap.degradedAnchors).toEqual([]);

    // 2. Opacity 0 -> 1 fade-in transition also resolves healthy once visible
    document.body.innerHTML = `
      <main id="fade-root" style="opacity: 0;">
        <div role="textbox" contenteditable="true" class="ProseMirror"></div>
        <button type="submit" aria-label="Start generation" class="generate-icon-button">Go</button>
      </main>
    `;
    setTimeout(() => {
      const fadeRoot = document.getElementById('fade-root');
      if (fadeRoot) fadeRoot.style.opacity = '1';
    }, 50);
    const fadedSnap = await waitForFlowPageReady(document, () => flowHomeUrl, {
      autoDisableAgentMode: false,
      timeoutMs: 1_500,
      pollIntervalMs: 25,
    });
    expect(fadedSnap.brokenAnchors).toEqual([]);

    // 3. Angular Material icon-prefixed Sign-in CTA on `/` is detected as unauthenticated (zero false brokenAnchors!)
    document.body.innerHTML = `
      <header>
        <button type="button" class="mat-mdc-button"><span>login</span> Sign in with Google</button>
      </header>
    `;
    const startedUnauth = Date.now();
    const unauthSnap = await waitForFlowPageReady(document, () => flowHomeUrl, {
      autoDisableAgentMode: true,
      timeoutMs: 1_500,
      pollIntervalMs: 25,
    });
    expect(Date.now() - startedUnauth).toBeLessThan(400);
    expect(unauthSnap.authenticated).toBe(false);
    expect(unauthSnap.brokenAnchors).toEqual([]);

    // 4. Permanently empty/broken page includes Document state + sanitized fallback skeleton (zero user text!)
    document.body.innerHTML = `
      <div role="dialog" aria-label="Welcome dialog">
        <button type="button" class="welcome-cta">Secret user draft must not leak</button>
      </div>
    `;
    const brokenSnap = await waitForFlowPageReady(document, () => flowHomeUrl, {
      autoDisableAgentMode: false,
      timeoutMs: 80,
      pollIntervalMs: 25,
    });
    expect(brokenSnap.authenticated).toBe(true);
    expect(brokenSnap.brokenAnchors).toEqual(['promptInput', 'generateButton']);
    expect(brokenSnap.sanitizedSummary).toContain('- Document state:');
    expect(brokenSnap.sanitizedSummary).toContain('hasDialog=yes');
    expect(brokenSnap.sanitizedSummary).toContain('#### Sanitized Interactive DOM Skeleton');
    expect(brokenSnap.sanitizedSummary).toContain('<button type="button" class="welcome-cta">');
    expect(brokenSnap.sanitizedSummary).not.toContain('Secret user draft');

    // Empty body explicitly reports hydrating/hidden hint
    document.body.innerHTML = '';
    const emptyReport = probeFlowDomHealth(document, flowHomeUrl);
    expect(emptyReport.status).toBe('broken');
    expect(emptyReport.sanitizedSummary).toContain('bodyChildren=0');
    expect(emptyReport.sanitizedSummary).toContain('page may still be hydrating or hidden');

    // 5. executeFlowShotInPage pre-flight hydration wait succeeds when composer mounts right after reload
    document.body.innerHTML = `<app-root></app-root>`;
    setTimeout(() => {
      document.body.innerHTML = `
        <main>
          <div role="textbox" contenteditable="true" class="ProseMirror"></div>
          <button type="submit" aria-label="Start generation" class="generate-icon-button">Go</button>
        </main>
      `;
    }, 50);
    const hydratedDry = await executeFlowShotInPage(
      document,
      flowHomeUrl,
      {
        type: 'flow.exec_shot',
        requestId: 'req-hydrate-dry',
        projectId: 'yong-e-hydrate',
        shotId: '01',
        stage: 'image',
        mode: 'text_to_image',
        composedPrompt: 'White goose on emerald pond',
        model: 'nano-banana-2',
        aspectRatio: '16:9',
        outputCount: 1,
        dryRun: true,
        targetRelPaths: ['yong-e-hydrate/01_candidates/01_v1.png'],
      },
      { hydrationTimeoutMs: 1_500, pollIntervalMs: 25 },
    );
    expect(hydratedDry.status).toBe('dry_run_ok');

    // 5b. A direct project canvas may show only the media gallery until `New chat` is opened.
    //     The adapter should open that composer automatically before applying the selector gate.
    document.body.innerHTML = `
      <main>
        <button type="button" aria-label="New chat">New chat</button>
      </main>
    `;
    const newChat = document.querySelector<HTMLButtonElement>('button[aria-label="New chat"]')!;
    newChat.addEventListener('click', () => {
      document.body.innerHTML = `
        <main>
          <div role="textbox" contenteditable="true" class="ProseMirror"></div>
          <button type="submit" aria-label="Start generation" class="generate-icon-button">Go</button>
        </main>
      `;
    });
    const openedComposerDry = await executeFlowShotInPage(
      document,
      'https://flow.google.com/project/7296aaf3-ab97-41fb-bafd-f13e1237a32c',
      {
        type: 'flow.exec_shot',
        requestId: 'req-open-new-chat',
        projectId: 'jing-ye-si-8s',
        shotId: '01',
        stage: 'image',
        mode: 'text_to_image',
        composedPrompt: 'Moonlight over a Tang dynasty bedroom',
        model: 'nano-banana-2',
        aspectRatio: '9:16',
        outputCount: 1,
        dryRun: true,
        targetRelPaths: ['jing-ye-si-8s/01_candidates/01_v1.webp'],
      },
      { pollIntervalMs: 20, hydrationTimeoutMs: 600 },
    );
    expect(openedComposerDry.status).toBe('dry_run_ok');

    // 6. FlowBackgroundCoordinator: un-minimizes reused Flow window, clears stale banner on tab close,
    //    recognizes mid-redirect `pendingUrl` login, and supports manual `inspectManagedFlowTab()`
    const reportedEvents: FlowExtensionEvent[] = [];
    const batchUpdates: Array<Record<string, unknown>> = [];
    const mockHost = {
      reportFlowEvent: vi.fn(async (ev: FlowExtensionEvent) => {
        reportedEvents.push(ev);
        return { ok: true };
      }),
    } as unknown as ToolClient;
    const origChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    const winUpdateSpy = vi.fn(async () => ({}));
    const removedListeners: Array<(tabId: number) => void> = [];
    const sendMessageSpy = vi.fn(async () => ({
      ok: true,
      event: {
        type: 'flow.inspect_result' as const,
        requestId: '',
        authenticated: true,
        activeRoute: '/',
        agentModeDisabled: true,
        captchaDetected: false,
        availableModels: [],
        degradedAnchors: [],
        brokenAnchors: [],
        sanitizedSummary: 'healthy',
      },
    }));
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { id: 'test-ext-id' },
      tabs: {
        get: vi.fn(async (id: number) => ({
          id,
          url: 'https://flow.google.com/',
          status: 'complete',
          windowId: 9,
        })),
        query: vi.fn(async () => [
          { id: 88, url: 'https://flow.google.com/', status: 'complete', windowId: 9 },
        ]),
        update: vi.fn(async () => ({})),
        sendMessage: sendMessageSpy,
        onRemoved: {
          addListener: vi.fn((fn: (tabId: number) => void) => {
            removedListeners.push(fn);
          }),
        },
      },
      windows: {
        get: vi.fn(async () => ({ id: 9, state: 'minimized' })),
        update: winUpdateSpy,
      },
      downloads: {
        download: vi.fn(async () => 1),
        onDeterminingFilename: { addListener: vi.fn(), removeListener: vi.fn() },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    };
    try {
      const coord = new FlowBackgroundCoordinator({
        host: mockHost,
        onBatchStatusChanged: (st) => batchUpdates.push(st as unknown as Record<string, unknown>),
      });
      coord.start();

      // Seed a broken banner state, then call `inspectManagedFlowTab()` -> un-minimizes & clears brokenAnchors
      coord.handleRuntimeMessage(
        {
          channel: 'gcb:flow-event',
          event: {
            type: 'flow.inspect_result',
            requestId: 'req-seed-broken',
            authenticated: true,
            activeRoute: '/',
            agentModeDisabled: true,
            availableModels: [],
            degradedAnchors: [],
            brokenAnchors: ['promptInput', 'generateButton'],
          },
        },
        { id: 'test-ext-id', tab: { id: 88, url: 'https://flow.google.com/' } } as chrome.runtime.MessageSender,
        vi.fn(),
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(coord.getBatchStatusSnapshot().brokenAnchors).toEqual([
        'promptInput',
        'generateButton',
      ]);

      await coord.inspectManagedFlowTab();
      expect(winUpdateSpy).toHaveBeenCalledWith(9, { state: 'normal' });
      expect(coord.getBatchStatusSnapshot().brokenAnchors).toEqual([]);

      // Closing managed tab clears any broken banner state
      coord.handleRuntimeMessage(
        {
          channel: 'gcb:flow-event',
          event: {
            type: 'flow.inspect_result',
            requestId: 'req-seed-broken-2',
            authenticated: true,
            activeRoute: '/',
            agentModeDisabled: true,
            availableModels: [],
            degradedAnchors: [],
            brokenAnchors: ['promptInput'],
          },
        },
        { id: 'test-ext-id', tab: { id: 88, url: 'https://flow.google.com/' } } as chrome.runtime.MessageSender,
        vi.fn(),
      );
      await new Promise((r) => setTimeout(r, 10));
      expect(coord.getBatchStatusSnapshot().brokenAnchors).toEqual(['promptInput']);
      expect(removedListeners.length).toBeGreaterThan(0);
      removedListeners.forEach((fn) => fn(88));
      expect(coord.getBatchStatusSnapshot().brokenAnchors).toEqual([]);
      expect(batchUpdates.length).toBeGreaterThan(0);
    } finally {
      (globalThis as unknown as { chrome?: unknown }).chrome = origChrome;
    }

    // 7. Workbench Flow DOM health banner exposes both `查看 Flow 窗口` and `重新检测` actions
    const root = document.createElement('div');
    const centerPane = document.createElement('div');
    centerPane.className = 'wb-center-pane';
    root.appendChild(centerPane);
    document.body.appendChild(root);

    const focusSpy = vi.fn(async () => undefined);
    const reInspectSpy = vi.fn(async () => undefined);
    const wrapped = enhanceWorkbenchWithFlowBatchPill(
      root,
      { focusFlowTab: focusSpy, reInspectFlow: reInspectSpy },
      { updateState: vi.fn() },
    );
    wrapped.updateState({
      flowBatchStatus: {
        active: false,
        state: 'idle',
        completedShots: 0,
        totalShots: 0,
        brokenAnchors: ['promptInput', 'generateButton'],
        degradedAnchors: [],
        sanitizedDomSummary: '### GCB DOM Selector Health Diagnostic (Sanitized)',
        updatedAtMs: Date.now(),
      },
    } as unknown as BridgeDashboardState);

    const focusBtn = root.querySelector<HTMLButtonElement>(
      '[data-testid="wb-flow-dom-health-focus"]',
    )!;
    const reInspectBtn = root.querySelector<HTMLButtonElement>(
      '[data-testid="wb-flow-dom-health-reinspect"]',
    )!;
    expect(focusBtn).not.toBeNull();
    expect(reInspectBtn).not.toBeNull();
    focusBtn.click();
    reInspectBtn.click();
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(reInspectSpy).toHaveBeenCalledTimes(1);

    // 8. Contract check: `flow.content.ts` awaits hydration (`waitForFlowPageReady`) and storageReady
    const flowContentSrc = fs.readFileSync(
      path.join(EXT_ROOT, 'entrypoints', 'flow.content.ts'),
      'utf8',
    );
    expect(flowContentSrc).toContain('waitForFlowPageReady');
    expect(flowContentSrc).toContain('storageReady');
    expect(flowContentSrc).toContain('armRecoveryObserver');
  });

  it('Submit confirmation, primary-button scoping, dryRun reuse, fallback strategies, and fast-fail diagnostics', async () => {
    const flowHomeUrl = 'https://flow.google.com/';

    // 1. Read-only net hook emits query-stripped `rpc_request_started` for Flow POSTs,
    //    while ignoring GET requests and telemetry/reCAPTCHA endpoints.
    const origFetch = window.fetch;
    const hookPayloads: Array<{ kind: string; endpoint: string }> = [];
    const onHookMsg = (evt: MessageEvent) => {
      if (evt.data?.source === FLOW_NET_MESSAGE_SOURCE) {
        hookPayloads.push({
          kind: evt.data.payload.kind,
          endpoint: evt.data.payload.endpoint,
        });
      }
    };
    window.addEventListener('message', onHookMsg);
    window.fetch = vi.fn(async () => new Response('{}', { status: 200 })) as typeof window.fetch;
    const detachHook = installFlowReadOnlyNetworkHook(window);
    try {
      const nonce = 'fedcba9876543210fedcba9876543210';
      window.dispatchEvent(new CustomEvent(FLOW_NET_HANDSHAKE_EVENT, { detail: { nonce } }));
      await window.fetch('https://flow.google.com/api/projects?token=secret123', { method: 'GET' });
      await window.fetch('https://flow.google.com/recaptcha/enterprise/reload', { method: 'POST' });
      await window.fetch('https://flow.google.com/api/generate?key=secret999', { method: 'POST' });
      await new Promise((r) => setTimeout(r, 30));
      expect(hookPayloads).toEqual([
        { kind: 'rpc_request_started', endpoint: 'https://flow.google.com/api/generate' },
      ]);
    } finally {
      detachHook();
      window.removeEventListener('message', onHookMsg);
      window.fetch = origFetch;
    }

    // 2. Primary button scoping & `.mat-mdc-button-disabled` guard:
    //    While `button.generate-icon-button` is disabled via Angular Material class, controller MUST
    //    wait for it and NEVER click unrelated enabled `Send feedback` or outside submit buttons.
    document.body.innerHTML = `
      <main>
        <button type="button" aria-label="Send feedback" id="unrelated-feedback">Send feedback</button>
        <form id="other-form"><button type="submit" id="unrelated-submit">Other</button></form>
        <form id="composer-form">
          <div role="textbox" contenteditable="true" class="ProseMirror"><p><br class="ProseMirror-trailingBreak"></p></div>
          <button type="submit" aria-label="Start generation" class="mdc-icon-button mat-mdc-icon-button mat-mdc-button-disabled generate-icon-button">
            <span class="mat-mdc-button-touch-target"></span>
          </button>
        </form>
      </main>
    `;
    const unrelatedFeedbackClicks = vi.fn();
    const unrelatedSubmitClicks = vi.fn();
    const genClicks = vi.fn();
    document.getElementById('unrelated-feedback')!.addEventListener('click', unrelatedFeedbackClicks);
    document.getElementById('unrelated-submit')!.addEventListener('click', unrelatedSubmitClicks);
    const pm = document.querySelector<HTMLElement>('.ProseMirror')!;
    const genBtn = document.querySelector<HTMLButtonElement>('button.generate-icon-button')!;
    let pasteCount = 0;
    pm.addEventListener('paste', (e) => {
      pasteCount += 1;
      const text = (e as ClipboardEvent).clipboardData?.getData('text/plain') ?? '';
      e.preventDefault();
      pm.innerHTML = '';
      const p = document.createElement('p');
      p.textContent = text;
      pm.appendChild(p);
      setTimeout(() => {
        genBtn.classList.remove('mat-mdc-button-disabled');
      }, 40);
    });
    genBtn.addEventListener('click', (e) => {
      e.preventDefault();
      genClicks();
      // Confirm submission via prompt clearing & card mounting
      pm.innerHTML = '<p><br></p>';
      const card = document.createElement('article');
      card.setAttribute('data-flow-asset-id', 'scoped_gen_card_01');
      const img = document.createElement('img');
      img.setAttribute('src', 'https://lh3.googleusercontent.com/scoped_01.png');
      const dl = document.createElement('button');
      dl.setAttribute('data-flow-anchor', 'download-button');
      card.appendChild(img);
      card.appendChild(dl);
      document.querySelector('main')!.appendChild(card);
    });

    const promptText = 'Snow-white goose on celadon-green pond, ink-wash style.';
    // First run: dryRun populates ProseMirror and waits for `.mat-mdc-button-disabled` to clear
    const dryOut = await executeFlowShotInPage(
      document,
      flowHomeUrl,
      {
        type: 'flow.exec_shot',
        requestId: 'req-scoped-dry',
        projectId: 'yong-e',
        shotId: '01',
        stage: 'image',
        mode: 'text_to_image',
        composedPrompt: promptText,
        model: 'nano-banana-2',
        aspectRatio: '16:9',
        outputCount: 1,
        dryRun: true,
        targetRelPaths: ['yong-e/01_candidates/01_v1.png'],
      },
      { pollIntervalMs: 15, generateReadyTimeoutMs: 500 },
    );
    expect(dryOut.status).toBe('dry_run_ok');
    expect(unrelatedFeedbackClicks).not.toHaveBeenCalled();
    expect(unrelatedSubmitClicks).not.toHaveBeenCalled();
    expect(genClicks).not.toHaveBeenCalled();
    expect(pasteCount).toBe(1);

    // Second run (real): exact same prompt is already populated & button enabled -> reuses without re-paste race & clicks ONCE
    const liveOut = await executeFlowShotInPage(
      document,
      flowHomeUrl,
      {
        type: 'flow.exec_shot',
        requestId: 'req-scoped-live',
        projectId: 'yong-e',
        shotId: '01',
        stage: 'image',
        mode: 'text_to_image',
        composedPrompt: promptText,
        model: 'nano-banana-2',
        aspectRatio: '16:9',
        outputCount: 1,
        targetRelPaths: ['yong-e/01_candidates/01_v1.png'],
      },
      { pollIntervalMs: 15, submitConfirmTimeoutMs: 80 },
    );
    expect(liveOut.status).toBe('submitted_and_triggered');
    expect(liveOut.discoveredAssetIds).toEqual(['scoped_gen_card_01']);
    expect(pasteCount).toBe(1);
    expect(genClicks).toHaveBeenCalledTimes(1);
    expect(unrelatedFeedbackClicks).not.toHaveBeenCalled();
    expect(unrelatedSubmitClicks).not.toHaveBeenCalled();

    // 3. Enter keydown fallback confirms submission when button click is ignored
    document.body.innerHTML = `
      <main>
        <div role="textbox" contenteditable="true" class="ProseMirror"><p>Initial</p></div>
        <button type="button" aria-label="Start generation" class="generate-icon-button">Go</button>
      </main>
    `;
    const enterPm = document.querySelector<HTMLElement>('.ProseMirror')!;
    let enterSubmitted = false;
    enterPm.addEventListener('keydown', (e) => {
      if ((e as KeyboardEvent).key === 'Enter') {
        enterSubmitted = true;
        enterPm.innerHTML = '<p><br></p>';
        const card = document.createElement('article');
        card.setAttribute('data-flow-asset-id', 'enter_fallback_card');
        const img = document.createElement('img');
        img.setAttribute('src', 'https://lh3.googleusercontent.com/enter_fallback.png');
        card.appendChild(img);
        document.querySelector('main')!.appendChild(card);
      }
    });
    const enterRes = await executeFlowShotInPage(
      document,
      flowHomeUrl,
      {
        type: 'flow.exec_shot',
        requestId: 'req-enter-fallback',
        projectId: 'yong-e',
        shotId: '02',
        stage: 'image',
        mode: 'text_to_image',
        composedPrompt: 'Goose curving its neck toward the sky',
        model: 'nano-banana-2',
        aspectRatio: '16:9',
        outputCount: 1,
        targetRelPaths: ['yong-e/01_candidates/02_v1.png'],
      },
      {
        pollIntervalMs: 15,
        submitConfirmTimeoutMs: 60,
        triggerDirectUrlDownload: vi.fn(async () => undefined),
      },
    );
    expect(enterSubmitted).toBe(true);
    expect(enterRes.status).toBe('submitted_and_triggered');
    expect(enterRes.discoveredAssetIds).toEqual(['enter_fallback_card']);

    // 4. `rpc_request_started` immediately confirms Attempt 1 with ZERO duplicate fallback clicks
    document.body.innerHTML = `
      <main>
        <form id="rpc-form">
          <div role="textbox" contenteditable="true" class="ProseMirror"><p>Ready</p></div>
          <button type="submit" aria-label="Start generation" class="generate-icon-button">Go</button>
        </form>
      </main>
    `;
    let rpcClicks = 0;
    const rpcEvents: Array<{
      kind: 'rpc_request_started' | 'generation_completed';
      status: number;
      endpoint: string;
      mediaUrls?: string[];
      inProjectAssetIds?: string[];
      timestampMs: number;
    }> = [];
    document
      .querySelector<HTMLButtonElement>('button.generate-icon-button')!
      .addEventListener('click', (e) => {
        e.preventDefault();
        rpcClicks += 1;
        rpcEvents.push({
          kind: 'rpc_request_started',
          status: 0,
          endpoint: 'https://flow.google.com/api/generate',
          timestampMs: Date.now(),
        });
        setTimeout(() => {
          rpcEvents.push({
            kind: 'generation_completed',
            status: 200,
            endpoint: 'https://flow.google.com/api/generate',
            mediaUrls: ['https://storage.googleapis.com/aisandbox/rpc_confirmed.png'],
            inProjectAssetIds: ['rpc_confirmed_id'],
            timestampMs: Date.now(),
          });
        }, 30);
      });
    const directDlSpy = vi.fn(async () => undefined);
    const rpcRes = await executeFlowShotInPage(
      document,
      flowHomeUrl,
      {
        type: 'flow.exec_shot',
        requestId: 'req-rpc-started',
        projectId: 'yong-e',
        shotId: '03',
        stage: 'image',
        mode: 'text_to_image',
        composedPrompt: 'White feathers floating on emerald water',
        model: 'nano-banana-2',
        aspectRatio: '16:9',
        outputCount: 1,
        targetRelPaths: ['yong-e/01_candidates/03_v1.png'],
      },
      {
        pollIntervalMs: 15,
        submitConfirmTimeoutMs: 80,
        drainNetEventsSince: (since) => rpcEvents.filter((ev) => ev.timestampMs >= since),
        triggerDirectUrlDownload: directDlSpy,
      },
    );
    expect(rpcRes.status).toBe('submitted_and_triggered');
    expect(rpcClicks).toBe(1);
    expect(directDlSpy).toHaveBeenCalledWith(
      'https://storage.googleapis.com/aisandbox/rpc_confirmed.png',
    );

    // 5. Fast-fail diagnostics when page ignores ALL synthetic submissions (never hangs 150s!)
    document.body.innerHTML = `
      <main>
        <form id="stuck-form">
          <div role="textbox" contenteditable="true" class="ProseMirror"><p><br></p></div>
          <button type="submit" aria-label="Start generation" class="mdc-icon-button mat-mdc-icon-button generate-icon-button">Go</button>
        </form>
      </main>
    `;
    document.getElementById('stuck-form')!.addEventListener('submit', (e) => e.preventDefault());
    const stuckEvents: FlowExtensionEvent[] = [];
    // Keep the 2-second budget independent of JSDOM layout and CPU contention.
    const stuckRes = await (async () => {
      vi.useFakeTimers();
      try {
        const stuckStarted = Date.now();
        const pending = executeFlowShotInPage(
          document,
          flowHomeUrl,
          {
            type: 'flow.exec_shot',
            requestId: 'req-stuck-submit',
            projectId: 'yong-e',
            shotId: '04',
            stage: 'image',
            mode: 'text_to_image',
            composedPrompt: 'Red webbed feet paddling in clear ripples',
            model: 'nano-banana-2',
            aspectRatio: '16:9',
            outputCount: 1,
            timeoutMs: 150_000,
            targetRelPaths: ['yong-e/01_candidates/04_v1.png'],
          },
          {
            pollIntervalMs: 15,
            submitConfirmTimeoutMs: 50,
            onEvent: (ev) => stuckEvents.push(ev),
          },
        );
        await vi.runAllTimersAsync();
        const result = await pending;
        expect(Date.now() - stuckStarted).toBeLessThan(2_000);
        return result;
      } finally {
        vi.useRealTimers();
      }
    })();
    expect(stuckRes.status).toBe('paused_needs_human');
    expect(stuckEvents.some((e) => e.type === 'flow.shot_submitted')).toBe(false);
    expect(stuckEvents).toContainEqual(
      expect.objectContaining({
        type: 'flow.paused_needs_human',
        reason: 'TRUSTED_CLICK_REQUIRED',
        detail: expect.stringMatching(
          /event\.isTrusted required.*selector=button\.generate-icon-button.*inForm=true.*attempts=pointer-click,form-requestSubmit,enter-key,resync-click.*netEvents=0/,
        ),
      }),
    );

    // 6. Direct Studio Project Canvas tab prioritization:
    //    `scoreFlowTabUrl` ranks `/project/<id>` (non-chat) strictly ahead of `/chat`, `/projects`, and `/`,
    //    and `FlowBackgroundCoordinator` automatically upgrades a pinned `/` home tab to an open `/project/<id>` tab.
    expect(scoreFlowTabUrl('https://flow.google.com/project/abc-123')).toBeGreaterThan(
      scoreFlowTabUrl('https://flow.google.com/project/abc-123/chat/xyz'),
    );
    expect(scoreFlowTabUrl('https://flow.google.com/project/abc-123/chat/xyz')).toBeGreaterThan(
      scoreFlowTabUrl('https://flow.google.com/'),
    );

    const origChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    let tabsList: Array<{ id: number; url: string; status: string; windowId: number; discarded?: boolean }> = [
      { id: 10, url: 'https://flow.google.com/', status: 'complete', windowId: 1 },
    ];
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { id: 'test-ext-id' },
      tabs: {
        get: vi.fn(async (id: number) => tabsList.find((t) => t.id === id) ?? null),
        query: vi.fn(async () => tabsList),
        update: vi.fn(async () => ({})),
        sendMessage: vi.fn(async () => ({ ok: true })),
        onRemoved: { addListener: vi.fn() },
      },
      windows: {
        get: vi.fn(async (id: number) => ({ id, state: 'normal' })),
        update: vi.fn(async () => ({})),
      },
      downloads: {
        download: vi.fn(async () => 1),
        onDeterminingFilename: { addListener: vi.fn(), removeListener: vi.fn() },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    };
    try {
      const coord = new FlowBackgroundCoordinator({
        host: { reportFlowEvent: vi.fn(async () => ({ ok: true })) } as unknown as ToolClient,
      });
      // First binds to the only open `/` home tab
      expect(await coord.ensureManagedFlowTab(false)).toBe(10);
      // Once user opens a Direct Studio Project Canvas tab, coordinator upgrades automatically from tab 10 -> tab 20
      tabsList = [
        { id: 10, url: 'https://flow.google.com/', status: 'complete', windowId: 1 },
        { id: 15, url: 'https://flow.google.com/project/abc-123/chat/c1', status: 'complete', windowId: 2 },
        { id: 20, url: 'https://flow.google.com/project/abc-123', status: 'complete', windowId: 2 },
      ];
      expect(await coord.ensureManagedFlowTab(false)).toBe(20);
    } finally {
      (globalThis as unknown as { chrome?: unknown }).chrome = origChrome;
    }
  });

  it('Live Flow 2026 DOM: /image slash mode, zero-popup loopback save, human-click handoff for 0-credit shots, and credit-cost isolation', async () => {
    const projectUrl = 'https://flow.google.com/project/af1793ec-ae13-4776-a5b3-63b96953779d';

    // 1. `parseFlowCreditsRemaining` MUST ignore `flow-credit-cost-label` ("Generating will use 0 credits")
    //    and accurately read account balance ("25,959 Google Flow credits").
    document.body.innerHTML = `
      <main>
        <flow-credit-cost-label><span class="credit-cost-label">Generating will use 0 credits</span></flow-credit-cost-label>
        <div role="textbox" contenteditable="true" class="ProseMirror"><p><br></p></div>
        <button type="submit" aria-label="Start generation" class="generate-icon-button">Go</button>
      </main>
    `;
    const zeroCostSnap = inspectFlowPage(document, projectUrl, { autoDisableAgentMode: false });
    expect(zeroCostSnap.creditsRemaining).toBeUndefined();

    document.body.innerHTML = `
      <nav>
        <div aria-label="25,959 Google Flow credits">25,959 Google Flow credits</div>
      </nav>
      <main>
        <flow-credit-cost-label><span class="credit-cost-label">Generating will use 0 credits</span></flow-credit-cost-label>
        <div role="textbox" contenteditable="true" class="ProseMirror"><p><br></p></div>
        <button type="submit" aria-label="Start generation" class="generate-icon-button">Go</button>
      </main>
    `;
    const balanceSnap = inspectFlowPage(document, projectUrl, { autoDisableAgentMode: false });
    expect(balanceSnap.creditsRemaining).toBe(25959);

    // 2. Live Flow 2026 Direct Studio DOM:
    //    - `/image` slash command activates `flow-direct-command-chip` + `button.settings-trigger-button`
    //    - 0-credit shot invokes `onAwaitingHumanClick` and captures user's subsequent physical click
    //    - Detects deduplicated `flow-grid-tile-container > flow-image-tile > img[data-media-id]` (ignoring sidebar thumbnails)
    //    - Saves silently via `saveMediaToLoopback` WITHOUT clicking `downloadButton` or calling `triggerDirectUrlDownload`!
    document.body.innerHTML = `
      <flow-agent-centric-nav-rail>
        <flow-agent-session-thumbnail><img src="https://flow.google.com/asb/sidebar-thumb=s1600-rw" data-media-id="sidebar-thumb-id" /></flow-agent-session-thumbnail>
      </flow-agent-centric-nav-rail>
      <main>
        <div id="grid"></div>
        <flow-creative-agent-prompt-box>
          <flow-base-prompt-box>
            <div id="chip-slot"></div>
            <div role="textbox" contenteditable="true" class="ProseMirror"><p><br></p></div>
            <button type="button" class="settings-trigger-button" aria-label="Settings trigger" style="display: none;">Nano Banana 3 16:9 x1</button>
            <flow-credit-cost-label>Generating will use 0 credits</flow-credit-cost-label>
            <button type="submit" aria-label="Start generation" class="generate-icon-button">Go</button>
          </flow-base-prompt-box>
        </flow-creative-agent-prompt-box>
      </main>
    `;
    const pm = document.querySelector<HTMLElement>('.ProseMirror')!;
    const settingsBtn = document.querySelector<HTMLButtonElement>('button.settings-trigger-button')!;
    const chipSlot = document.getElementById('chip-slot')!;
    let slashActivated = false;
    pm.addEventListener('input', () => {
      if ((pm.textContent ?? '').trim() === '/' && !document.querySelector('flow-direct-command-menu')) {
        const menu = document.createElement('flow-direct-command-menu');
        const opt = document.createElement('button');
        opt.setAttribute('role', 'option');
        opt.textContent = '/image Generate an image directly';
        opt.addEventListener('click', () => {
          slashActivated = true;
          menu.remove();
          const chip = document.createElement('flow-direct-command-chip');
          chip.textContent = 'Image';
          chipSlot.appendChild(chip);
          settingsBtn.style.display = 'inline-flex';
          pm.innerHTML = '<p><br></p>';
        });
        menu.appendChild(opt);
        document.body.appendChild(menu);
      }
    });

    const downloadBtnClicks = vi.fn();
    const directDlSpy = vi.fn(async () => undefined);
    const loopbackSaves: Array<{ mediaUrl?: string; inProjectAssetId?: string; path: string }> = [];
    let awaitedHumanClick = false;
    let capturedHumanClick = false;

    const handoffRes = await executeFlowShotInPage(
      document,
      projectUrl,
      {
        type: 'flow.exec_shot',
        requestId: 'req-flow-2026-handoff',
        projectId: 'yong-e-flow-remake',
        shotId: '01',
        stage: 'image',
        mode: 'text_to_image',
        composedPrompt: 'Snow-white goose gliding across celadon pond at dawn',
        model: 'nano-banana-2',
        aspectRatio: '16:9',
        outputCount: 1,
        outputUploadTickets: [
          {
            port: 54321,
            path: '/flow-upload/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/01_v1.png',
            filename: '01_v1.png',
            savedRelPath: 'yong-e-flow-remake/01_candidates/01_v1.png',
            variantIndex: 1,
            stage: 'image',
          },
        ],
        targetRelPaths: ['yong-e-flow-remake/01_candidates/01_v1.png'],
      },
      {
        pollIntervalMs: 15,
        submitConfirmTimeoutMs: 45,
        humanClickHandoffTimeoutMs: 600,
        onAwaitingHumanClick: () => {
          awaitedHumanClick = true;
          // Simulate genuine user clicking Flow's Generate arrow 40ms later
          setTimeout(() => {
            pm.innerHTML = '<p><br></p>';
            setTimeout(() => {
              const grid = document.getElementById('grid')!;
              const outer = document.createElement('flow-grid-tile-container');
              const tile = document.createElement('flow-image-tile');
              const img = document.createElement('img');
              img.setAttribute('data-media-id', '47d3ca9b-goose-01');
              img.setAttribute('src', 'https://flow.google.com/asb/47d3ca9b-goose-01=s1600-rw');
              const dlBtn = document.createElement('button');
              dlBtn.className = 'download-button';
              dlBtn.setAttribute('aria-label', 'Download');
              dlBtn.addEventListener('click', downloadBtnClicks);
              tile.appendChild(img);
              tile.appendChild(dlBtn);
              outer.appendChild(tile);
              grid.appendChild(outer);
            }, 30);
          }, 40);
        },
        onHumanClickCaptured: () => {
          capturedHumanClick = true;
        },
        saveMediaToLoopback: async ({ ticket, mediaUrl, inProjectAssetId }) => {
          loopbackSaves.push({ mediaUrl, inProjectAssetId, path: ticket.path });
          return {
            ok: true,
            savedRelPath: 'yong-e-flow-remake/01_candidates/01_v1.jpg',
            bytes: 4096,
          };
        },
        triggerDirectUrlDownload: directDlSpy,
      },
    );

    expect(slashActivated).toBe(true);
    expect(awaitedHumanClick).toBe(true);
    expect(capturedHumanClick).toBe(true);
    expect(handoffRes.status).toBe('submitted_and_triggered');
    expect(handoffRes.discoveredAssetIds).toEqual(['47d3ca9b-goose-01']);
    expect(loopbackSaves).toHaveLength(1);
    expect(loopbackSaves[0]).toMatchObject({
      mediaUrl: 'https://flow.google.com/asb/47d3ca9b-goose-01=s1600-rw',
      inProjectAssetId: '47d3ca9b-goose-01',
    });
    // Zero-popup guarantee: neither webpage Download button nor `chrome.downloads` was triggered!
    expect(downloadBtnClicks).not.toHaveBeenCalled();
    expect(directDlSpy).not.toHaveBeenCalled();

    // 3. `FlowBackgroundCoordinator` `gcb:flow-save-media-loopback` streams bytes from
    //    `https://flow.google.com/asb/...` to loopback `PUT /flow-upload/...` and emits `flow.asset_saved`
    //    without touching `chrome.downloads`.
    const origChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    const origFetch = globalThis.fetch;
    const chromeDlSpy = vi.fn(async () => 1);
    const reportedEvents: FlowExtensionEvent[] = [];
    const fetchCalls: Array<{ url: string; method: string; credentials?: string }> = [];
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      fetchCalls.push({
        url,
        method: (init?.method ?? 'GET').toUpperCase(),
        credentials: init?.credentials,
      });
      if (url.startsWith('https://flow.google.com/asb/')) {
        return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]), {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
        });
      }
      return new Response(
        JSON.stringify({
          ok: true,
          savedRelPath: 'yong-e-flow-remake/01_candidates/01_v1.jpg',
          bytes: 8,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof globalThis.fetch;
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { id: 'test-ext-id' },
      tabs: { onRemoved: { addListener: vi.fn() } },
      downloads: {
        download: chromeDlSpy,
        onDeterminingFilename: { addListener: vi.fn(), removeListener: vi.fn() },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    };
    try {
      const coord = new FlowBackgroundCoordinator({
        host: {
          reportFlowEvent: vi.fn(async (ev: FlowExtensionEvent) => {
            reportedEvents.push(ev);
            return { ok: true };
          }),
        } as unknown as ToolClient,
      });
      const saveResp = await new Promise<unknown>((resolve) => {
        coord.handleRuntimeMessage(
          {
            channel: 'gcb:flow-save-media-loopback',
            requestId: 'req-loopback-save',
            shotId: '01',
            mediaUrl: 'https://flow.google.com/asb/47d3ca9b-goose-01=s1600-rw',
            inProjectAssetId: '47d3ca9b-goose-01',
            ticket: {
              port: 54321,
              path: '/flow-upload/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/01_v1.png',
              filename: '01_v1.png',
              savedRelPath: 'yong-e-flow-remake/01_candidates/01_v1.png',
              variantIndex: 1,
              stage: 'image',
            },
          },
          {
            id: 'test-ext-id',
            tab: { id: 42, url: projectUrl },
          } as chrome.runtime.MessageSender,
          resolve,
        );
      });
      expect(saveResp).toMatchObject({
        ok: true,
        savedRelPath: 'yong-e-flow-remake/01_candidates/01_v1.jpg',
        bytes: 8,
      });
      expect(fetchCalls[0]).toMatchObject({
        url: 'https://flow.google.com/asb/47d3ca9b-goose-01=s1600-rw',
        method: 'GET',
        credentials: 'include',
      });
      expect(fetchCalls[1]).toMatchObject({
        url: 'http://127.0.0.1:54321/flow-upload/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/01_v1.png',
        method: 'PUT',
      });
      expect(chromeDlSpy).not.toHaveBeenCalled();
      expect(reportedEvents).toContainEqual(
        expect.objectContaining({
          type: 'flow.asset_saved',
          requestId: 'req-loopback-save',
          shotId: '01',
          variantIndex: 1,
          savedRelPath: 'yong-e-flow-remake/01_candidates/01_v1.jpg',
          inProjectAssetId: '47d3ca9b-goose-01',
        }),
      );
    } finally {
      globalThis.fetch = origFetch;
      (globalThis as unknown as { chrome?: unknown }).chrome = origChrome;
    }
  });

  it('Regression: never opens View mode menu, filters non-generation POSTs, and enters 0-credit human-click handoff despite background batchexecute noise', async () => {
    // 1. `isFlowMutationRpcRequest` rejects telemetry/preferences/generic flow.google.com POSTs
    //    while accepting actual generation RPC paths.
    expect(
      isFlowMutationRpcRequest('POST', 'https://flow.google.com/api/preferences', 'https://flow.google.com'),
    ).toBe(false);
    expect(
      isFlowMutationRpcRequest('POST', 'https://flow.google.com/v1/updateProject', 'https://flow.google.com'),
    ).toBe(false);
    expect(
      isFlowMutationRpcRequest('POST', 'https://flow.google.com/logImpressions', 'https://flow.google.com'),
    ).toBe(false);
    expect(
      isFlowMutationRpcRequest('POST', 'https://flow.google.com/some/unrelated/save', 'https://flow.google.com'),
    ).toBe(false);
    expect(
      isFlowMutationRpcRequest('POST', 'https://flow.google.com/api/generate', 'https://flow.google.com'),
    ).toBe(true);
    expect(
      isFlowMutationRpcRequest(
        'POST',
        'https://aisandbox-pa.googleapis.com/v1:batchGenerate',
        'https://flow.google.com',
      ),
    ).toBe(true);
    expect(
      isFlowMutationRpcRequest(
        'POST',
        'https://flow.google.com/_/FlowUi/data/batchexecute?rpcids=AbCdEf',
        'https://flow.google.com',
      ),
    ).toBe(true);

    // 2. Flow 2026 Direct Studio canvas with top-right `View mode` (`Grid view` / `Batch view`)
    //    dropdown MUST NOT click `View mode` when switching to `text_to_image`, and MUST NOT
    //    skip human-click handoff when a background `batchexecute` POST fires during synthetic click.
    const projectUrl = 'https://flow.google.com/project/1124fef2-1c57-46b9-87fe-dd7e59896510';
    document.body.innerHTML = `
      <header>
        <button type="button" aria-haspopup="menu" aria-label="View mode">Grid</button>
      </header>
      <main>
        <div id="grid"></div>
        <flow-creative-agent-prompt-box>
          <flow-base-prompt-box>
            <flow-direct-command-chip>Image</flow-direct-command-chip>
            <div role="textbox" contenteditable="true" class="ProseMirror"><p><br></p></div>
            <flow-credit-cost-label>Generating will use 0 credits</flow-credit-cost-label>
            <button type="submit" aria-label="Start generation" class="generate-icon-button">Go</button>
          </flow-base-prompt-box>
        </flow-creative-agent-prompt-box>
      </main>
    `;

    const viewModeClicks = vi.fn();
    document.querySelector('button[aria-label="View mode"]')!.addEventListener('click', viewModeClicks);
    const pm = document.querySelector<HTMLElement>('.ProseMirror')!;
    const genBtn = document.querySelector<HTMLButtonElement>('button.generate-icon-button')!;

    const bgRpcEvents: Array<{
      kind: 'rpc_request_started';
      status: number;
      endpoint: string;
      timestampMs: number;
    }> = [];
    genBtn.addEventListener('click', () => {
      // Simulate real-world Flow 2026 AiSandboxAngularFrontend background batchexecute traffic
      // (which contains `AiSandbox` in its path) firing on synthetic click while prompt stays intact.
      bgRpcEvents.push({
        kind: 'rpc_request_started',
        status: 0,
        endpoint: 'https://flow.google.com/_/AiSandboxAngularFrontend/data/batchexecute?rpcids=WuwhI',
        timestampMs: Date.now(),
      });
    });

    let awaitedButton: HTMLButtonElement | null | undefined;
    const res = await executeFlowShotInPage(
      document,
      projectUrl,
      {
        type: 'flow.exec_shot',
        requestId: 'req-reg-no-false-confirm',
        projectId: 'yong-e-flow-remake',
        shotId: '01',
        stage: 'image',
        mode: 'text_to_image',
        composedPrompt: 'Snow-white goose gliding across celadon pond',
        model: 'nano-banana-2',
        aspectRatio: '16:9',
        outputCount: 1,
        outputUploadTickets: [
          {
            port: 54321,
            path: '/flow-upload/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef/01_v1.png',
            filename: '01_v1.png',
            savedRelPath: 'yong-e-flow-remake/01_candidates/01_v1.png',
            variantIndex: 1,
            stage: 'image',
          },
        ],
        targetRelPaths: ['yong-e-flow-remake/01_candidates/01_v1.png'],
      },
      {
        pollIntervalMs: 15,
        submitConfirmTimeoutMs: 40,
        humanClickHandoffTimeoutMs: 600,
        drainNetEventsSince: (since) => bgRpcEvents.filter((e) => e.timestampMs >= since),
        onAwaitingHumanClick: ({ button }) => {
          awaitedButton = button;
          // Simulate user clicking the highlighted button -> prompt clears & new tile appears
          setTimeout(() => {
            pm.innerHTML = '<p><br></p>';
            setTimeout(() => {
              const outer = document.createElement('flow-grid-tile-container');
              const tile = document.createElement('flow-image-tile');
              const img = document.createElement('img');
              img.setAttribute('data-media-id', 'reg-goose-01');
              img.setAttribute('src', 'https://flow.google.com/asb/reg-goose-01=s1600-rw');
              tile.appendChild(img);
              outer.appendChild(tile);
              document.getElementById('grid')!.appendChild(outer);
            }, 25);
          }, 35);
        },
        saveMediaToLoopback: async () => ({
          ok: true,
          savedRelPath: 'yong-e-flow-remake/01_candidates/01_v1.png',
          bytes: 2048,
        }),
      },
    );

    expect(viewModeClicks).not.toHaveBeenCalled();
    expect(awaitedButton).toBe(genBtn);
    expect(res.status).toBe('submitted_and_triggered');
    expect(res.discoveredAssetIds).toEqual(['reg-goose-01']);
  });

  it('Zero-touch trusted submit: chrome.debugger CDP nudge_prompt & click bypass Flow event.isTrusted gate automatically', async () => {
    const projectUrl = 'https://flow.google.com/project/trusted-auto-test';
    document.body.innerHTML = `
      <form id="composer-form">
        <div class="ProseMirror" contenteditable="true" role="textbox"><p><br class="ProseMirror-trailingBreak"></p></div>
        <button type="submit" class="generate-icon-button" aria-label="Start generation" disabled>arrow_forward</button>
      </form>
      <div id="grid"></div>
    `;
    const pm = document.querySelector<HTMLElement>('.ProseMirror')!;
    const genBtn = document.querySelector<HTMLButtonElement>('button.generate-icon-button')!;

    Object.defineProperty(pm, 'getBoundingClientRect', {
      value: () => ({ left: 100, top: 600, width: 400, height: 60, right: 500, bottom: 660 }),
    });
    Object.defineProperty(genBtn, 'getBoundingClientRect', {
      value: () => ({ left: 520, top: 610, width: 40, height: 40, right: 560, bottom: 650 }),
    });
    genBtn.addEventListener('click', (e) => {
      if (!e.isTrusted) e.preventDefault();
    });

    const trustedCalls: Array<{ action: string; promptX?: number; promptY?: number; buttonX?: number; buttonY?: number }> = [];
    const res = await executeFlowShotInPage(
      document,
      projectUrl,
      {
        type: 'flow.exec_shot',
        requestId: 'req-zero-touch-cdp',
        projectId: 'yong-e-flow-remake',
        shotId: '02',
        stage: 'image',
        mode: 'text_to_image',
        composedPrompt: 'White goose raising its curved neck toward the blue sky',
        model: 'nano-banana-2',
        aspectRatio: '16:9',
        outputCount: 1,
        outputUploadTickets: [
          {
            port: 54321,
            path: '/flow-upload/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789/02_v1.png',
            filename: '02_v1.png',
            savedRelPath: 'yong-e-flow-remake/01_candidates/02_v1.png',
            variantIndex: 1,
            stage: 'image',
          },
        ],
        targetRelPaths: ['yong-e-flow-remake/01_candidates/02_v1.png'],
      },
      {
        pollIntervalMs: 15,
        generateReadyTimeoutMs: 60,
        submitConfirmTimeoutMs: 60,
        dispatchTrustedInput: async (req) => {
          trustedCalls.push(req);
          if (req.action === 'nudge_prompt') {
            genBtn.disabled = false;
            genBtn.removeAttribute('disabled');
          } else if (req.action === 'click') {
            pm.innerHTML = '<p><br></p>';
            setTimeout(() => {
              const outer = document.createElement('flow-grid-tile-container');
              const tile = document.createElement('flow-image-tile');
              const img = document.createElement('img');
              img.setAttribute('data-media-id', 'cdp-goose-02');
              img.setAttribute('src', 'https://flow.google.com/asb/cdp-goose-02=s1600-rw');
              tile.appendChild(img);
              outer.appendChild(tile);
              document.getElementById('grid')!.appendChild(outer);
            }, 20);
          }
          return { ok: true, action: req.action };
        },
        saveMediaToLoopback: async () => ({
          ok: true,
          savedRelPath: 'yong-e-flow-remake/01_candidates/02_v1.png',
          bytes: 4096,
        }),
      },
    );

    expect(trustedCalls.map((c) => c.action)).toEqual(['nudge_prompt', 'click']);
    expect(trustedCalls[0]).toMatchObject({ promptX: 300, promptY: 630 });
    expect(trustedCalls[1]).toMatchObject({ buttonX: 540, buttonY: 630 });
    expect(res.status).toBe('submitted_and_triggered');
    expect(res.discoveredAssetIds).toEqual(['cdp-goose-02']);

    const origChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    const attachMock = vi.fn(async () => undefined);
    const sendCommandMock = vi.fn(async () => ({}));
    const detachMock = vi.fn(async () => undefined);
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { id: 'test-ext-id' },
      tabs: {
        get: vi.fn(async () => null),
        query: vi.fn(async () => []),
        update: vi.fn(async () => ({})),
        sendMessage: vi.fn(async () => ({ ok: true })),
        onRemoved: { addListener: vi.fn() },
      },
      windows: {
        get: vi.fn(async () => ({ id: 1, state: 'normal' })),
        update: vi.fn(async () => ({})),
      },
      downloads: {
        download: vi.fn(async () => 1),
        onDeterminingFilename: { addListener: vi.fn(), removeListener: vi.fn() },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      debugger: {
        attach: attachMock,
        sendCommand: sendCommandMock,
        detach: detachMock,
      },
    };
    try {
      const coord = new FlowBackgroundCoordinator({} as never);
      const resp = await new Promise<Record<string, unknown>>((resolve) => {
        const asyncHandled = coord.handleRuntimeMessage(
          {
            channel: 'gcb:flow-trusted-input',
            action: 'nudge_and_click',
            promptX: 300,
            promptY: 630,
            buttonX: 540,
            buttonY: 630,
          },
          {
            id: 'test-ext-id',
            tab: { id: 77, url: 'https://flow.google.com/project/trusted-auto-test' },
          } as chrome.runtime.MessageSender,
          (r) => resolve(r as Record<string, unknown>),
        );
        expect(asyncHandled).toBe(true);
      });
      expect(resp).toEqual({ ok: true, action: 'nudge_and_click' });
      expect(attachMock).toHaveBeenCalledWith({ tabId: 77 }, '1.3');
      expect(sendCommandMock).toHaveBeenCalledWith(
        { tabId: 77 },
        'Input.dispatchKeyEvent',
        expect.objectContaining({ type: 'keyDown', code: 'Space' }),
      );
      expect(sendCommandMock).toHaveBeenCalledWith(
        { tabId: 77 },
        'Input.dispatchKeyEvent',
        expect.objectContaining({ type: 'keyDown', code: 'Backspace' }),
      );
      expect(sendCommandMock).toHaveBeenCalledWith(
        { tabId: 77 },
        'Input.dispatchMouseEvent',
        expect.objectContaining({ type: 'mousePressed', x: 540, y: 630, button: 'left' }),
      );
      expect(detachMock).toHaveBeenCalledWith({ tabId: 77 });

      attachMock.mockClear();
      const denied = await new Promise<Record<string, unknown>>((resolve) => {
        coord.handleRuntimeMessage(
          { channel: 'gcb:flow-trusted-input', action: 'click', buttonX: 10, buttonY: 10 },
          { id: 'test-ext-id', tab: { id: 99, url: 'https://evil.example.com/' } } as chrome.runtime.MessageSender,
          (r) => resolve(r as Record<string, unknown>),
        );
      });
      expect(denied).toMatchObject({ ok: false });
      expect(attachMock).not.toHaveBeenCalled();
    } finally {
      (globalThis as unknown as { chrome?: unknown }).chrome = origChrome;
    }
  });

  it('exposes Flow browser-tab inspection via progressive tool_lookup, preserves discoverability in protocol reminders, and lists subagent lookup meta-tools', () => {
    const catalog = new McpCatalogRegistry();
    // Browser / tab inspection queries must discover flow_inspect (instead of returning 0 matches)
    const browserTabLookup = catalog.executeMetaTool(
      'tool_lookup',
      { query: '检查 浏览器 标签页' },
      { enableFlowTools: true },
    );
    expect((browserTabLookup.tools as Array<{ name: string }>).map((t) => t.name)).toContain(
      'flow_inspect',
    );

    const flowTabReadOnlyLookup = catalog.executeMetaTool(
      'tool_lookup',
      { query: 'flow 标签页' },
      { readOnlyOnly: true, enableFlowTools: true },
    );
    expect((flowTabReadOnlyLookup.tools as Array<{ name: string }>).map((t) => t.name)).toEqual([
      'flow_inspect',
      'flow_get_status',
    ]);

    // Round-1 prompt keeps Flow signatures deferred (no full flow_init_project/flow_batch_run dump)
    // while clearly telling the model that Flow browser-tab inspection is discoverable via tool_lookup
    const readOnlyPrompt = buildInitialTaskPrompt({
      session: 's-ro',
      request: 'r1',
      round: 1,
      projectName: 'FlowStudio',
      os: 'windows',
      mode: 'ask',
      userTask: '只读检查 FlowStudio 和 Flow 标签页状态',
      enableFlowTools: true,
    });
    expect(readOnlyPrompt).toContain('tool_lookup');
    expect(readOnlyPrompt).toContain('浏览器标签页');
    expect(readOnlyPrompt).toContain('flow_inspect');
    expect(readOnlyPrompt).not.toContain('- flow_init_project(');

    // Protocol reminder preserves tool_lookup + deferred capability directory when Flow is enabled,
    // and stays zero-leak when Flow is explicitly disabled
    const reminderWithFlow = buildProtocolReminderPrompt({
      session: 's-rem',
      request: 'r2',
      round: 2,
      projectName: 'FlowStudio',
      os: 'windows',
      mode: 'agent',
      enableFlowTools: true,
    });
    expect(reminderWithFlow).toContain('tool_lookup');
    expect(reminderWithFlow).toContain('google_flow');

    const reminderStripped = buildProtocolReminderPrompt({
      session: 's-rem-cws',
      request: 'r2',
      round: 2,
      projectName: 'demo',
      os: 'windows',
      mode: 'agent',
      enableFlowTools: false,
    });
    expect(reminderStripped).not.toContain('google_flow');
    expect(reminderStripped).not.toContain('flow_inspect');

    // Subagent prompt exposes tool_lookup & get_tool_schema granted by SUBAGENT_ROLE_PROFILES
    const subPrompt = buildSubagentTaskPrompt({
      session: 's-sub',
      request: 'r1',
      round: 1,
      projectName: 'FlowStudio',
      os: 'windows',
      subagentId: 'sub-1',
      role: 'explore',
      title: 'Check tools',
      allowedTools: SUBAGENT_ROLE_PROFILES.explore.allowedTools,
      taskPrompt: 'Inspect workspace tools',
    });
    expect(subPrompt).toContain('tool_lookup');
    expect(subPrompt).toContain('get_tool_schema');
  });

  it('routes all Flow runtime channels in background.ts including gcb:flow-trusted-input, gcb:flow-save-media-loopback, and gcb:flow-focus-window', () => {
    const expectedChannels = [
      'gcb:flow-event',
      'gcb:flow-slot-assets',
      'gcb:flow-fetch-loopback',
      'gcb:flow-save-media-loopback',
      'gcb:flow-focus-window',
      'gcb:flow-trusted-input',
      'gcb:flow-direct-download',
    ];
    for (const ch of expectedChannels) {
      expect(FLOW_RUNTIME_MESSAGE_CHANNELS).toContain(ch);
      expect(isFlowRuntimeMessageChannel(ch)).toBe(true);
    }
    expect(isFlowRuntimeMessageChannel('gcb:unrelated')).toBe(false);

    const bgSrc = fs.readFileSync(path.join(EXT_ROOT, 'entrypoints', 'background.ts'), 'utf8');
    expect(bgSrc).toContain('isFlowRuntimeMessageChannel');
  });

  it('guards empty composedPrompt upfront, performs single CDP click without synthetic double-submit race, confirms new pending gallery tiles, and recovers from "Prompt must be provided" ProseMirror desync', async () => {
    const projectUrl = 'https://flow.google.com/project/single-submit-test';

    // 1. Empty / whitespace-only composedPrompt must fail fast BEFORE touching DOM or clicking Generate
    document.body.innerHTML = `
      <main>
        <div class="ProseMirror" contenteditable="true" role="textbox"><p><br></p></div>
        <button type="submit" class="generate-icon-button" aria-label="Start generation">Go</button>
      </main>
    `;
    const emptyClickSpy = vi.fn();
    document.querySelector('button.generate-icon-button')!.addEventListener('click', emptyClickSpy);
    const emptyTrustedSpy = vi.fn(async () => ({ ok: true as const, action: 'click' as const }));
    const emptyEvents: FlowExtensionEvent[] = [];
    const emptyRes = await executeFlowShotInPage(
      document,
      projectUrl,
      {
        type: 'flow.exec_shot',
        requestId: 'req-empty-prompt',
        projectId: 'yong-e',
        shotId: '02',
        stage: 'image',
        mode: 'text_to_image',
        composedPrompt: '   \n\t  ',
        model: 'nano-banana-2',
        aspectRatio: '16:9',
        outputCount: 1,
        targetRelPaths: ['yong-e/01_candidates/02_v1.png'],
      },
      {
        pollIntervalMs: 15,
        dispatchTrustedInput: emptyTrustedSpy,
        onEvent: (ev) => emptyEvents.push(ev),
      },
    );
    expect(emptyRes.status).toBe('paused_needs_human');
    expect(emptyClickSpy).not.toHaveBeenCalled();
    expect(emptyTrustedSpy).not.toHaveBeenCalled();
    expect(emptyEvents).toContainEqual(
      expect.objectContaining({
        type: 'flow.paused_needs_human',
        detail: expect.stringMatching(/empty prompt/i),
      }),
    );

    // 2. Single-submit via CDP FIRST (no synthetic pointer-click race!) + confirmation via new pending gallery tile
    document.body.innerHTML = `
      <main>
        <div id="grid">
          <flow-grid-tile-container data-tile-id="existing-01">
            <flow-image-tile><img data-media-id="existing-01" src="https://flow.google.com/asb/existing-01=s1600-rw" /></flow-image-tile>
          </flow-grid-tile-container>
        </div>
        <div class="ProseMirror" contenteditable="true" role="textbox"><p><br></p></div>
        <button type="submit" class="generate-icon-button" aria-label="Start generation">Go</button>
      </main>
    `;
    const pm2 = document.querySelector<HTMLElement>('.ProseMirror')!;
    const genBtn2 = document.querySelector<HTMLButtonElement>('button.generate-icon-button')!;
    Object.defineProperty(pm2, 'getBoundingClientRect', {
      value: () => ({ left: 100, top: 600, width: 400, height: 60, right: 500, bottom: 660 }),
    });
    Object.defineProperty(genBtn2, 'getBoundingClientRect', {
      value: () => ({ left: 520, top: 610, width: 40, height: 40, right: 560, bottom: 650 }),
    });
    const syntheticClicks = vi.fn((e: Event) => e.preventDefault());
    genBtn2.addEventListener('click', syntheticClicks);
    const cdpCalls2: Array<{ action: string; promptText?: string }> = [];
    const handoffSpy2 = vi.fn();

    const singleCdpRes = await executeFlowShotInPage(
      document,
      projectUrl,
      {
        type: 'flow.exec_shot',
        requestId: 'req-single-cdp-tile',
        projectId: 'yong-e',
        shotId: '02',
        stage: 'image',
        mode: 'text_to_image',
        composedPrompt: 'Ink-wash white goose gliding across misty celadon pond',
        model: 'nano-banana-2',
        aspectRatio: '16:9',
        outputCount: 1,
        outputUploadTickets: [
          {
            port: 54321,
            path: '/flow-upload/1111111111111111111111111111111111111111111111111111111111111111/02_v1.png',
            filename: '02_v1.png',
            savedRelPath: 'yong-e/01_candidates/02_v1.png',
            variantIndex: 1,
            stage: 'image',
          },
        ],
        targetRelPaths: ['yong-e/01_candidates/02_v1.png'],
      },
      {
        pollIntervalMs: 15,
        submitConfirmTimeoutMs: 120,
        humanClickHandoffTimeoutMs: 200,
        onAwaitingHumanClick: handoffSpy2,
        dispatchTrustedInput: async (req) => {
          cdpCalls2.push({ action: req.action, promptText: req.promptText });
          if (req.action === 'click') {
            // Flow mounts a new pending tile container (without clearing prompt immediately and with button still enabled)
            const pendingTile = document.createElement('flow-grid-tile-container');
            pendingTile.setAttribute('data-tile-id', 'pending-02');
            const spinner = document.createElement('mat-progress-spinner');
            pendingTile.appendChild(spinner);
            document.getElementById('grid')!.appendChild(pendingTile);
            setTimeout(() => {
              pendingTile.innerHTML =
                '<flow-image-tile><img data-media-id="media-shot-02" src="https://flow.google.com/asb/media-shot-02=s1600-rw" /></flow-image-tile>';
            }, 30);
          }
          return { ok: true, action: req.action };
        },
        saveMediaToLoopback: async () => ({
          ok: true,
          savedRelPath: 'yong-e/01_candidates/02_v1.png',
          bytes: 2048,
        }),
      },
    );
    expect(singleCdpRes.status).toBe('submitted_and_triggered');
    expect(singleCdpRes.discoveredAssetIds).toEqual(['media-shot-02']);
    expect(syntheticClicks).not.toHaveBeenCalled();
    expect(cdpCalls2.map((c) => c.action)).toEqual(['click']);
    expect(handoffSpy2).not.toHaveBeenCalled();

    // 3. ProseMirror desync ("Prompt must be provided" toast while DOM prompt is visibly filled):
    //    Controller detects the alert and recovers with ONE CDP `replace_prompt_and_click` (Input.insertText + click),
    //    never falling back to synthetic spam or manual click!
    document.body.innerHTML = `
      <main>
        <div id="grid"></div>
        <div class="ProseMirror" contenteditable="true" role="textbox"><p><br></p></div>
        <button type="submit" class="generate-icon-button" aria-label="Start generation">Go</button>
      </main>
    `;
    const pm3 = document.querySelector<HTMLElement>('.ProseMirror')!;
    const genBtn3 = document.querySelector<HTMLButtonElement>('button.generate-icon-button')!;
    Object.defineProperty(pm3, 'getBoundingClientRect', {
      value: () => ({ left: 100, top: 600, width: 400, height: 60, right: 500, bottom: 660 }),
    });
    Object.defineProperty(genBtn3, 'getBoundingClientRect', {
      value: () => ({ left: 520, top: 610, width: 40, height: 40, right: 560, bottom: 650 }),
    });
    const cdpCalls3: Array<{ action: string; promptText?: string }> = [];
    const desyncPrompt = 'Second shot prompt that needs CDP Input.insertText commit';
    const desyncRes = await executeFlowShotInPage(
      document,
      projectUrl,
      {
        type: 'flow.exec_shot',
        requestId: 'req-desync-recover',
        projectId: 'yong-e',
        shotId: '02',
        stage: 'image',
        mode: 'text_to_image',
        composedPrompt: desyncPrompt,
        model: 'nano-banana-2',
        aspectRatio: '16:9',
        outputCount: 1,
        outputUploadTickets: [
          {
            port: 54321,
            path: '/flow-upload/2222222222222222222222222222222222222222222222222222222222222222/02_v1.png',
            filename: '02_v1.png',
            savedRelPath: 'yong-e/01_candidates/02_v1.png',
            variantIndex: 1,
            stage: 'image',
          },
        ],
        targetRelPaths: ['yong-e/01_candidates/02_v1.png'],
      },
      {
        pollIntervalMs: 15,
        submitConfirmTimeoutMs: 80,
        dispatchTrustedInput: async (req) => {
          cdpCalls3.push({ action: req.action, promptText: req.promptText });
          if (req.action === 'click') {
            // Simulate Angular/ProseMirror internal model still empty -> Flow shows "Prompt must be provided" toast
            const toast = document.createElement('div');
            toast.setAttribute('role', 'alert');
            toast.textContent = 'Prompt must be provided';
            document.body.appendChild(toast);
          } else if (req.action === 'replace_prompt_and_click') {
            document.querySelector('[role="alert"]')?.remove();
            pm3.innerHTML = '<p><br></p>';
            setTimeout(() => {
              const outer = document.createElement('flow-grid-tile-container');
              outer.innerHTML =
                '<flow-image-tile><img data-media-id="desync-recovered-02" src="https://flow.google.com/asb/desync-recovered-02=s1600-rw" /></flow-image-tile>';
              document.getElementById('grid')!.appendChild(outer);
            }, 20);
          }
          return { ok: true, action: req.action };
        },
        saveMediaToLoopback: async () => ({
          ok: true,
          savedRelPath: 'yong-e/01_candidates/02_v1.png',
          bytes: 2048,
        }),
      },
    );
    expect(desyncRes.status).toBe('submitted_and_triggered');
    expect(desyncRes.discoveredAssetIds).toEqual(['desync-recovered-02']);
    expect(cdpCalls3).toEqual([
      { action: 'click', promptText: undefined },
      { action: 'replace_prompt_and_click', promptText: desyncPrompt },
    ]);

    // 4. The prompt stays intact beyond the first confirmation window. Wait without a second click.
    document.body.innerHTML = `
      <main>
        <div id="grid"></div>
        <div class="ProseMirror" contenteditable="true" role="textbox"><p><br></p></div>
        <button type="submit" class="generate-icon-button" aria-label="Start generation">Go</button>
      </main>
    `;
    const pm4 = document.querySelector<HTMLElement>('.ProseMirror')!;
    const genBtn4 = document.querySelector<HTMLButtonElement>('button.generate-icon-button')!;
    Object.defineProperty(pm4, 'getBoundingClientRect', {
      value: () => ({ left: 100, top: 600, width: 400, height: 60, right: 500, bottom: 660 }),
    });
    Object.defineProperty(genBtn4, 'getBoundingClientRect', {
      value: () => ({ left: 520, top: 610, width: 40, height: 40, right: 560, bottom: 650 }),
    });
    let cdpClickCount4 = 0;
    vi.useFakeTimers();
    const racePending = executeFlowShotInPage(
      document,
      projectUrl,
      {
        type: 'flow.exec_shot',
        requestId: 'req-no-empty-resubmit',
        projectId: 'yong-e',
        shotId: '02',
        stage: 'image',
        mode: 'text_to_image',
        composedPrompt: 'Avoid duplicate click after delayed prompt clear',
        model: 'nano-banana-2',
        aspectRatio: '16:9',
        outputCount: 1,
        outputUploadTickets: [
          {
            port: 54321,
            path: '/flow-upload/3333333333333333333333333333333333333333333333333333333333333333/02_v1.png',
            filename: '02_v1.png',
            savedRelPath: 'yong-e/01_candidates/02_v1.png',
            variantIndex: 1,
            stage: 'image',
          },
        ],
        targetRelPaths: ['yong-e/01_candidates/02_v1.png'],
      },
      {
        pollIntervalMs: 15,
        submitConfirmTimeoutMs: 50,
        dispatchTrustedInput: async (req) => {
          cdpClickCount4 += 1;
          if (req.action === 'click') {
            // The 75ms acknowledgement used to race a second click at 50ms.
            setTimeout(() => {
              pm4.innerHTML = '<p><br></p>';
              const outer = document.createElement('flow-grid-tile-container');
              outer.innerHTML =
                '<flow-image-tile><img data-media-id="race-safe-02" src="https://flow.google.com/asb/race-safe-02=s1600-rw" /></flow-image-tile>';
              document.getElementById('grid')!.appendChild(outer);
            }, 75);
          }
          return { ok: true, action: req.action };
        },
        saveMediaToLoopback: async () => ({
          ok: true,
          savedRelPath: 'yong-e/01_candidates/02_v1.png',
          bytes: 2048,
        }),
      },
    );
    try {
      await vi.advanceTimersByTimeAsync(2_000);
      const raceRes = await racePending;
      expect(raceRes.status).toBe('submitted_and_triggered');
      expect(raceRes.discoveredAssetIds).toEqual(['race-safe-02']);
      expect(cdpClickCount4).toBe(1);
    } finally {
      vi.useRealTimers();
    }

    // 5. FlowBackgroundCoordinator CDP `replace_prompt_and_click` brings tab to front, selects all,
    //    inserts text via Input.insertText, clicks once, detaches in finally, and rejects empty promptText.
    const origChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    const attachMock = vi.fn(async () => undefined);
    const sendCommandMock = vi.fn(async () => ({}));
    const detachMock = vi.fn(async () => undefined);
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { id: 'test-ext-id' },
      tabs: {
        get: vi.fn(async () => ({ id: 77, windowId: 1, active: true })),
        query: vi.fn(async () => []),
        update: vi.fn(async () => ({})),
        sendMessage: vi.fn(async () => ({ ok: true })),
        onRemoved: { addListener: vi.fn() },
      },
      windows: {
        get: vi.fn(async () => ({ id: 1, state: 'normal' })),
        update: vi.fn(async () => ({})),
      },
      downloads: {
        download: vi.fn(async () => 1),
        onDeterminingFilename: { addListener: vi.fn(), removeListener: vi.fn() },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      debugger: {
        attach: attachMock,
        sendCommand: sendCommandMock,
        detach: detachMock,
      },
    };
    try {
      const coord = new FlowBackgroundCoordinator({} as never);
      const replaceResp = await new Promise<Record<string, unknown>>((resolve) => {
        coord.handleRuntimeMessage(
          {
            channel: 'gcb:flow-trusted-input',
            action: 'replace_prompt_and_click',
            promptX: 300,
            promptY: 630,
            promptText: 'Committed via CDP Input.insertText',
            buttonX: 540,
            buttonY: 630,
          },
          {
            id: 'test-ext-id',
            tab: { id: 77, url: projectUrl },
          } as chrome.runtime.MessageSender,
          (r) => resolve(r as Record<string, unknown>),
        );
      });
      expect(replaceResp).toEqual({ ok: true, action: 'replace_prompt_and_click' });
      expect(sendCommandMock).toHaveBeenCalledWith({ tabId: 77 }, 'Page.bringToFront');
      expect(sendCommandMock).toHaveBeenCalledWith(
        { tabId: 77 },
        'Input.insertText',
        { text: 'Committed via CDP Input.insertText' },
      );
      expect(sendCommandMock).toHaveBeenCalledWith(
        { tabId: 77 },
        'Input.dispatchMouseEvent',
        expect.objectContaining({ type: 'mousePressed', x: 540, y: 630, button: 'left' }),
      );
      expect(detachMock).toHaveBeenCalledWith({ tabId: 77 });

      // Rejects blank promptText without touching chrome.debugger
      attachMock.mockClear();
      const emptyReplaceResp = await new Promise<Record<string, unknown>>((resolve) => {
        coord.handleRuntimeMessage(
          {
            channel: 'gcb:flow-trusted-input',
            action: 'replace_prompt_and_click',
            promptX: 300,
            promptY: 630,
            promptText: '   ',
            buttonX: 540,
            buttonY: 630,
          },
          {
            id: 'test-ext-id',
            tab: { id: 77, url: projectUrl },
          } as chrome.runtime.MessageSender,
          (r) => resolve(r as Record<string, unknown>),
        );
      });
      expect(emptyReplaceResp).toMatchObject({ ok: false });
      expect(attachMock).not.toHaveBeenCalled();
    } finally {
      (globalThis as unknown as { chrome?: unknown }).chrome = origChrome;
    }

    // 6. Platform limitation surfacing: if chrome.debugger fails (e.g. DevTools already attached),
    //    diagnostics clearly surface `debuggerError=...` instead of swallowing it silently.
    document.body.innerHTML = `
      <main>
        <div class="ProseMirror" contenteditable="true" role="textbox"><p><br></p></div>
        <button type="submit" class="generate-icon-button" aria-label="Start generation">Go</button>
      </main>
    `;
    const pm6 = document.querySelector<HTMLElement>('.ProseMirror')!;
    const genBtn6 = document.querySelector<HTMLButtonElement>('button.generate-icon-button')!;
    Object.defineProperty(pm6, 'getBoundingClientRect', {
      value: () => ({ left: 100, top: 600, width: 400, height: 60, right: 500, bottom: 660 }),
    });
    Object.defineProperty(genBtn6, 'getBoundingClientRect', {
      value: () => ({ left: 520, top: 610, width: 40, height: 40, right: 560, bottom: 650 }),
    });
    const diagEvents6: FlowExtensionEvent[] = [];
    const blockedDbgRes = await executeFlowShotInPage(
      document,
      projectUrl,
      {
        type: 'flow.exec_shot',
        requestId: 'req-debugger-attached',
        projectId: 'yong-e',
        shotId: '03',
        stage: 'image',
        mode: 'text_to_image',
        composedPrompt: 'Test debugger conflict diagnostic',
        model: 'nano-banana-2',
        aspectRatio: '16:9',
        outputCount: 1,
        targetRelPaths: ['yong-e/01_candidates/03_v1.png'],
      },
      {
        pollIntervalMs: 15,
        submitConfirmTimeoutMs: 40,
        dispatchTrustedInput: async () => ({
          ok: false,
          clickNotDispatched: true,
          error: 'Another debugger is already attached to the tab',
        }),
        onEvent: (ev) => diagEvents6.push(ev),
      },
    );
    expect(blockedDbgRes.status).toBe('paused_needs_human');
    expect(diagEvents6).toContainEqual(
      expect.objectContaining({
        type: 'flow.paused_needs_human',
        reason: 'TRUSTED_CLICK_REQUIRED',
        detail: expect.stringContaining('debuggerError=Another debugger is already attached'),
      }),
    );
  });

  it.each(['delivered', 'lost-response', 'disconnected'])(
    'pauses on unconfirmed Flow submission (%s) without re-clicking or asking for another click',
    async (delivery) => {
      document.body.innerHTML = `
        <main>
          <div class="ProseMirror" contenteditable="true" role="textbox"><p><br></p></div>
          <button type="submit" class="generate-icon-button" aria-label="Start generation">Go</button>
        </main>
      `;
      const onAwaitingHumanClick = vi.fn();
      const fallbackClick = vi.fn();
      document.querySelector('button')!.addEventListener('click', fallbackClick);
      const events: FlowExtensionEvent[] = [];
      const dispatchTrustedInput = vi.fn(async () => {
        if (delivery === 'disconnected') throw new Error('Port disconnected');
        if (delivery === 'lost-response') return { ok: false as const, error: 'No response' };
        return { ok: true as const, action: 'click' as const };
      });
      vi.useFakeTimers();
      try {
        const pending = executeFlowShotInPage(document, 'https://flow.google.com/project/no-ack', {
          type: 'flow.exec_shot', requestId: 'uncertain', projectId: 'no-ack', shotId: '02',
          stage: 'image', mode: 'text_to_image', composedPrompt: 'Moonlight on the floor',
          model: 'nano-banana-2', aspectRatio: '16:9', outputCount: 1,
          targetRelPaths: ['no-ack/01_candidates/02_v1.png'],
        }, {
          pollIntervalMs: 15, submitConfirmTimeoutMs: 50, humanClickHandoffTimeoutMs: 300,
          dispatchTrustedInput, onAwaitingHumanClick, onEvent: (event) => events.push(event),
        });
        await vi.advanceTimersByTimeAsync(2_000);
        expect((await pending).status).toBe('paused_needs_human');
        expect(dispatchTrustedInput).toHaveBeenCalledTimes(1);
        expect(dispatchTrustedInput).toHaveBeenCalledWith(expect.objectContaining({ action: 'click' }));
        expect(fallbackClick).not.toHaveBeenCalled();
        expect(onAwaitingHumanClick).not.toHaveBeenCalled();
        expect(events.some((event) => event.type === 'flow.shot_submitted')).toBe(false);
        expect(events).toContainEqual(expect.objectContaining({
          type: 'flow.paused_needs_human', reason: 'SUBMISSION_UNCONFIRMED',
        }));
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('Stage-2 video capture ignores JPEG cover thumbnails, verifies start_frame binding, honors abort on pause, and never masks pausedNeedsHuman/ok=false with outer ok=true', async () => {
    // 1. URL stage classification: lh3.googleusercontent.com / .jpg / =w512 are thumbnails, NEVER video clips
    expect(isLikelyImageThumbnailUrl('https://lh3.googleusercontent.com/abc123-cover')).toBe(true);
    expect(isLikelyImageThumbnailUrl('https://storage.googleapis.com/aisandbox/poster.jpg')).toBe(true);
    expect(isAcceptableMediaUrlForStage('video', 'https://lh3.googleusercontent.com/abc123')).toBe(false);
    expect(isAcceptableMediaUrlForStage('video', 'https://storage.googleapis.com/aisandbox/clip_01.mp4')).toBe(true);

    // 2. Unverified start_frame attachment (no <input type="file"> and unacknowledged drop) MUST fail closed
    document.body.innerHTML = `
      <main>
        <div role="tablist" aria-label="Generation mode">
          <button role="tab" data-flow-mode="frames_to_video" aria-selected="true">Frames to Video</button>
        </div>
        <textarea data-flow-anchor="prompt-input"></textarea>
        <button data-flow-anchor="generate-button">Generate</button>
      </main>
    `;
    let genClicks = 0;
    document
      .querySelector<HTMLButtonElement>('[data-flow-anchor="generate-button"]')!
      .addEventListener('click', () => {
        genClicks += 1;
      });
    const attachFailEvents: FlowExtensionEvent[] = [];
    const attachFailRes = await executeFlowShotInPage(
      document,
      'https://flow.google.com/project/p1',
      {
        type: 'flow.exec_shot',
        requestId: 'req-vid-no-attach',
        projectId: 'yong-e',
        shotId: '01',
        stage: 'video',
        mode: 'frames_to_video',
        composedPrompt: 'Goose gliding on tranquil celadon pond',
        model: 'veo-3.1-fast',
        aspectRatio: '16:9',
        outputCount: 1,
        loopbackAssetTickets: [
          {
            port: 51234,
            path: '/flow-asset/0123456789abcdef0123456789abcdef/01.jpg',
            filename: '01.jpg',
            role: 'start_frame',
            mimeType: 'image/jpeg',
          },
        ],
        targetRelPaths: ['yong-e/03_clips/01.mp4'],
      },
      {
        fetchLoopbackAsset: async () => new File(['jpg'], '01.jpg', { type: 'image/jpeg' }),
        onEvent: (ev) => attachFailEvents.push(ev),
        pollIntervalMs: 15,
      },
    );
    expect(attachFailRes.status).toBe('paused_needs_human');
    expect(genClicks).toBe(0);
    expect(attachFailEvents).toContainEqual(
      expect.objectContaining({
        type: 'flow.paused_needs_human',
        reason: 'START_FRAME_ATTACH_FAILED',
      }),
    );

    // 3. Stage-2 video wait loop ignores `lh3.googleusercontent.com` JPEG cover URL in net events
    //    and waits until the real `<video src="...mp4">` mounts before silent loopback save
    document.body.innerHTML = `
      <main>
        <div role="tablist" aria-label="Generation mode">
          <button role="tab" data-flow-mode="frames_to_video" aria-selected="true">Frames to Video</button>
        </div>
        <input type="file" accept="image/*" />
        <textarea data-flow-anchor="prompt-input"></textarea>
        <button data-flow-anchor="generate-button">Generate</button>
        <div id="gallery"></div>
      </main>
    `;
    const videoGenBtn = document.querySelector<HTMLButtonElement>('[data-flow-anchor="generate-button"]')!;
    let pollCalls = 0;
    let videoSubmitClicked = false;
    videoGenBtn.addEventListener('click', () => {
      videoSubmitClicked = true;
      // Mount actual <video> element after a short delay (after thumbnail net event has already fired)
      setTimeout(() => {
        const gallery = document.getElementById('gallery')!;
        const card = document.createElement('article');
        card.setAttribute('data-flow-asset-id', 'video_card_01');
        const vid = document.createElement('video');
        vid.setAttribute('src', 'https://storage.googleapis.com/aisandbox/real_clip_01.mp4');
        card.appendChild(vid);
        gallery.appendChild(card);
      }, 60);
    });
    const directDlSpy = vi.fn(async () => undefined);
    const loopbackSaveSpy = vi.fn(async (params: { mediaUrl?: string }) => ({
      ok: true,
      savedRelPath: 'yong-e/03_clips/01.mp4',
      bytes: 123456,
      mediaUrl: params.mediaUrl,
    }));
    const vidOkRes = await executeFlowShotInPage(
      document,
      'https://flow.google.com/project/p1',
      {
        type: 'flow.exec_shot',
        requestId: 'req-vid-ignore-thumb',
        projectId: 'yong-e',
        shotId: '01',
        stage: 'video',
        mode: 'frames_to_video',
        composedPrompt: 'Goose gliding on tranquil celadon pond',
        model: 'veo-3.1-fast',
        aspectRatio: '16:9',
        outputCount: 1,
        loopbackAssetTickets: [
          {
            port: 51234,
            path: '/flow-asset/0123456789abcdef0123456789abcdef/01.jpg',
            filename: '01.jpg',
            role: 'start_frame',
            mimeType: 'image/jpeg',
          },
        ],
        outputUploadTickets: [
          {
            port: 51234,
            path: '/flow-upload/0123456789abcdef0123456789abcdef/01.mp4',
            filename: '01.mp4',
            savedRelPath: 'yong-e/03_clips/01.mp4',
            variantIndex: 1,
            stage: 'video',
          },
        ],
        targetRelPaths: ['yong-e/03_clips/01.mp4'],
        timeoutMs: 2_000,
      },
      {
        fetchLoopbackAsset: async () => new File(['jpg'], '01.jpg', { type: 'image/jpeg' }),
        drainNetEventsSince: () => {
          if (!videoSubmitClicked) return [];
          pollCalls += 1;
          return [
            {
              kind: 'generation_completed',
              status: 200,
              endpoint: 'https://aisandbox-pa.googleapis.com/v1/video:generate',
              rpcBatchId: 'rpc_vid_01',
              mediaUrls: ['https://lh3.googleusercontent.com/video-poster-512x288'],
              timestampMs: Date.now(),
            },
          ];
        },
        saveMediaToLoopback: loopbackSaveSpy,
        triggerDirectUrlDownload: directDlSpy,
        pollIntervalMs: 15,
      },
    );
    expect(pollCalls).toBeGreaterThanOrEqual(1);
    expect(vidOkRes.status).toBe('submitted_and_triggered');
    expect(vidOkRes.savedSilentlyCount).toBe(1);
    expect(directDlSpy).not.toHaveBeenCalled();
    expect(loopbackSaveSpy).toHaveBeenCalledTimes(1);
    expect(loopbackSaveSpy.mock.calls[0]?.[0].mediaUrl).toBe(
      'https://storage.googleapis.com/aisandbox/real_clip_01.mp4',
    );

    // 4. Cooperative `shouldAbort` (wired to `flow.pause_queue`) exits render wait promptly
    document.getElementById('gallery')!.innerHTML = '';
    let abortFlag = false;
    setTimeout(() => {
      abortFlag = true;
    }, 50);
    const abortedStart = Date.now();
    const abortedRes = await executeFlowShotInPage(
      document,
      'https://flow.google.com/project/p1',
      {
        type: 'flow.exec_shot',
        requestId: 'req-vid-abort',
        projectId: 'yong-e',
        shotId: '02',
        stage: 'image',
        mode: 'text_to_image',
        composedPrompt: 'Aborted wait test',
        model: 'nano-banana-2',
        aspectRatio: '16:9',
        outputCount: 1,
        targetRelPaths: ['yong-e/01_candidates/02_v1.png'],
        timeoutMs: 10_000,
      },
      {
        shouldAbort: () => abortFlag,
        drainNetEventsSince: () => [
          {
            kind: 'rpc_request_started',
            status: 0,
            endpoint: 'https://aisandbox-pa.googleapis.com/v1/image:generate',
            timestampMs: Date.now(),
          },
        ],
        pollIntervalMs: 15,
      },
    );
    expect(abortedRes.status).toBe('paused_needs_human');
    expect(Date.now() - abortedStart).toBeLessThan(1_500);

    // 5. Outer ToolResultItem MUST NOT mask `pausedNeedsHuman: true` or `data.ok === false` with `ok: true`
    const pausedOutcome = resolveToolResultOutcome(
      'flow_batch_run',
      {
        ok: false,
        pausedNeedsHuman: true,
        reason: 'SUBMITTED_DELIVERY_TIMEOUT',
        detail: 'Shot 01 was already submitted; refusing automatic re-submission.',
        submittedShots: [],
      },
      'call_flow_1',
    );
    expect(pausedOutcome.isInnerFailure).toBe(true);
    expect(pausedOutcome.item.ok).toBe(false);
    expect(pausedOutcome.item.error).toEqual({
      code: 'PLATFORM_BLOCKED',
      message:
        '[SUBMITTED_DELIVERY_TIMEOUT] Shot 01 was already submitted; refusing automatic re-submission.',
      retryable: false,
    });
    expect(pausedOutcome.item.data?.pausedNeedsHuman).toBe(true);

    const missingApprovalOutcome = resolveToolResultOutcome(
      'flow_batch_run',
      {
        ok: false,
        approvalRequired: true,
        blockedReason: 'MISSING_APPROVED_FRAMES',
        detail: 'Stage 2 requires 02_approved/ frames.',
        missingApprovalShots: ['01', '02', '03', '04'],
      },
      'call_flow_2',
    );
    expect(missingApprovalOutcome.isInnerFailure).toBe(true);
    expect(missingApprovalOutcome.item.ok).toBe(false);
    expect(missingApprovalOutcome.item.error?.code).toBe('APPROVAL_REQUIRED');
    expect(missingApprovalOutcome.item.data?.missingApprovalShots).toEqual([
      '01',
      '02',
      '03',
      '04',
    ]);

    const okOutcome = resolveToolResultOutcome(
      'flow_batch_run',
      { ok: true, submittedShots: ['01'] },
      'call_flow_3',
    );
    expect(okOutcome.isInnerFailure).toBe(false);
    expect(okOutcome.item.ok).toBe(true);
    expect(okOutcome.item.error).toBeUndefined();
  });

  it('discovers a Flow video tile when the playable URL is exposed only by a deep download anchor', () => {
    document.body.innerHTML = `
      <main>
        <flow-video-tile data-flow-asset-id="video_deep_01"></flow-video-tile>
      </main>
    `;
    const tile = document.querySelector('flow-video-tile')!;
    const shadow = tile.attachShadow({ mode: 'open' });
    shadow.innerHTML = `
      <img src="https://flow.google.com/asb/poster=s1600-rw" />
      <a download="01.mp4" href="https://storage.googleapis.com/aisandbox/clip_01.mp4">Download</a>
    `;

    const assets = discoverFlowAssetCards(document);
    expect(assets).toContainEqual(
      expect.objectContaining({
        stage: 'video',
        assetId: 'video_deep_01',
        downloadUrl: 'https://storage.googleapis.com/aisandbox/clip_01.mp4',
      }),
    );
    expect(assets.find((asset) => asset.assetId === 'video_deep_01')?.mediaUrl).toBeUndefined();
  });

  it(
    'Stage-2 start_frame attachment activates dynamic file input via Add ingredient button/menu and falls back to composer paste or full drag-drop',
    async () => {
    // 1. Clicking `Add ingredient` opens a CDK menu whose `Upload image` item dynamically mounts `<input type="file">`
    document.body.innerHTML = `
      <main>
        <flow-creative-agent-prompt-box>
          <flow-base-prompt-box>
            <button type="button" aria-label="Add ingredient">+</button>
            <div contenteditable="true" role="textbox" class="ProseMirror"></div>
            <button type="submit" aria-label="Start generation" class="generate-icon-button">Go</button>
          </flow-base-prompt-box>
        </flow-creative-agent-prompt-box>
      </main>
    `;
    const addBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Add ingredient"]')!;
    let uploadedName = '';
    let menuOpened = 0;
    addBtn.addEventListener('click', () => {
      menuOpened += 1;
      const overlay = document.createElement('div');
      overlay.className = 'cdk-overlay-pane';
      overlay.innerHTML = `<div role="menu"><button role="menuitem" type="button">Upload image</button></div>`;
      document.body.appendChild(overlay);
      overlay.querySelector<HTMLButtonElement>('button')!.addEventListener('click', () => {
        const inp = document.createElement('input');
        inp.type = 'file';
        inp.accept = 'image/*';
        inp.addEventListener('change', () => {
          uploadedName = inp.files?.[0]?.name ?? '';
          const chip = document.createElement('div');
          chip.className = 'attachment-chip';
          chip.textContent = uploadedName;
          document.querySelector('flow-base-prompt-box')!.appendChild(chip);
        });
        document.querySelector('flow-base-prompt-box')!.appendChild(inp);
      });
    });

    const dynEvents: FlowExtensionEvent[] = [];
    const dynRes = await executeFlowShotInPage(
      document,
      'https://flow.google.com/project/p1',
      {
        type: 'flow.exec_shot',
        requestId: 'req-vid-dynamic-input',
        projectId: 'jing-ye-si-shot02',
        shotId: '02',
        stage: 'video',
        mode: 'frames_to_video',
        composedPrompt: 'Moonlight frost across classical chamber floor.',
        model: 'veo-3.1-fast',
        aspectRatio: '16:9',
        outputCount: 1,
        dryRun: true,
        loopbackAssetTickets: [
          {
            port: 51234,
            path: '/flow-asset/0123456789abcdef0123456789abcdef/02.webp',
            filename: '02.webp',
            role: 'start_frame',
            mimeType: 'image/webp',
          },
        ],
        targetRelPaths: ['jing-ye-si-shot02/03_clips/02.mp4'],
      },
      {
        fetchLoopbackAsset: async () => new File(['webp'], '02.webp', { type: 'image/webp' }),
        onEvent: (ev) => dynEvents.push(ev),
        pollIntervalMs: 15,
      },
    );
    expect(dynRes.status).toBe('dry_run_ok');
    expect(menuOpened).toBe(1);
    expect(uploadedName).toBe('02.webp');
    expect(dynEvents.some((e) => e.type === 'flow.paused_needs_human')).toBe(false);

    // 2. When clicking `Add ingredient` mounts no `<input type="file">`, composer paste is attempted and verified
    document.body.innerHTML = `
      <main>
        <flow-creative-agent-prompt-box>
          <flow-base-prompt-box>
            <button type="button" aria-label="Add ingredient">+</button>
            <div contenteditable="true" role="textbox" class="ProseMirror"></div>
            <button type="submit" aria-label="Start generation" class="generate-icon-button">Go</button>
          </flow-base-prompt-box>
        </flow-creative-agent-prompt-box>
      </main>
    `;
    let pastedFileCount = 0;
    const pasteBox = document.querySelector<HTMLElement>('.ProseMirror')!;
    pasteBox.addEventListener('paste', (ev) => {
      const files = (ev as ClipboardEvent).clipboardData?.files;
      if (files && files.length > 0) {
        pastedFileCount = files.length;
        ev.preventDefault();
        const preview = document.createElement('img');
        preview.src = 'blob:https://flow.google.com/preview-02';
        document.querySelector('flow-base-prompt-box')!.appendChild(preview);
      }
    });
    const pasteRes = await executeFlowShotInPage(
      document,
      'https://flow.google.com/project/p1',
      {
        type: 'flow.exec_shot',
        requestId: 'req-vid-paste-fallback',
        projectId: 'jing-ye-si-shot02',
        shotId: '02',
        stage: 'video',
        mode: 'frames_to_video',
        composedPrompt: 'Moonlight frost across classical chamber floor.',
        model: 'veo-3.1-fast',
        aspectRatio: '16:9',
        outputCount: 1,
        dryRun: true,
        loopbackAssetTickets: [
          {
            port: 51234,
            path: '/flow-asset/0123456789abcdef0123456789abcdef/02.webp',
            filename: '02.webp',
            role: 'start_frame',
            mimeType: 'image/webp',
          },
        ],
        targetRelPaths: ['jing-ye-si-shot02/03_clips/02.mp4'],
      },
      {
        fetchLoopbackAsset: async () => new File(['webp'], '02.webp', { type: 'image/webp' }),
        pollIntervalMs: 15,
      },
    );
    expect(pasteRes.status).toBe('dry_run_ok');
    expect(pastedFileCount).toBe(1);

    // 3. When neither dynamic input nor paste handles files, dragenter -> dragover -> drop on prompt box succeeds
    document.body.innerHTML = `
      <main>
        <flow-creative-agent-prompt-box>
          <flow-base-prompt-box>
            <button type="button" aria-label="Add ingredient">+</button>
            <div contenteditable="true" role="textbox" class="ProseMirror"></div>
            <button type="submit" aria-label="Start generation" class="generate-icon-button">Go</button>
          </flow-base-prompt-box>
        </flow-creative-agent-prompt-box>
      </main>
    `;
    const dragSequence: string[] = [];
    const promptBoxContainer = document.querySelector<HTMLElement>('flow-creative-agent-prompt-box')!;
    promptBoxContainer.addEventListener('dragenter', () => dragSequence.push('dragenter'));
    promptBoxContainer.addEventListener('dragover', (ev) => {
      dragSequence.push('dragover');
      ev.preventDefault();
    });
    promptBoxContainer.addEventListener('drop', (ev) => {
      dragSequence.push('drop');
      ev.preventDefault();
    });
    const dropRes = await executeFlowShotInPage(
      document,
      'https://flow.google.com/project/p1',
      {
        type: 'flow.exec_shot',
        requestId: 'req-vid-drop-fallback',
        projectId: 'jing-ye-si-shot02',
        shotId: '02',
        stage: 'video',
        mode: 'frames_to_video',
        composedPrompt: 'Moonlight frost across classical chamber floor.',
        model: 'veo-3.1-fast',
        aspectRatio: '16:9',
        outputCount: 1,
        dryRun: true,
        loopbackAssetTickets: [
          {
            port: 51234,
            path: '/flow-asset/0123456789abcdef0123456789abcdef/02.webp',
            filename: '02.webp',
            role: 'start_frame',
            mimeType: 'image/webp',
          },
        ],
        targetRelPaths: ['jing-ye-si-shot02/03_clips/02.mp4'],
      },
      {
        fetchLoopbackAsset: async () => new File(['webp'], '02.webp', { type: 'image/webp' }),
        pollIntervalMs: 15,
      },
    );
    expect(dropRes.status).toBe('dry_run_ok');
    expect(dragSequence).toEqual(['dragenter', 'dragover', 'drop']);
    },
    15_000,
  );

  it('activates lazy Flow 2026 video media-cards (poster-only until hovered/clicked), picks video download submenu option, and parses multi-escaped batchexecute payloads', async () => {
    // 1. Multi-escaped batchexecute response with googlevideo.com URL & mediaId
    const escapedVideoRpc = `)]}'\n[[["wrb.fr","as29s","{\\"mediaId\\":\\"vid_tile_2026\\",\\"url\\":\\"https:\\\\/\\\\/rr1---sn-abc.googlevideo.com\\\\/videoplayback?id=1\\u0026mime=video\\u002fmp4\\"}"]]]`;
    const parsedVideo = classifyFlowRpcPayload(
      200,
      'https://flow.google.com/_/AiSandboxAngularFrontend/data/batchexecute?rpcids=as29s',
      escapedVideoRpc,
    );
    expect(parsedVideo?.kind).toBe('generation_completed');
    expect(parsedVideo?.inProjectAssetIds).toContain('vid_tile_2026');
    expect(parsedVideo?.mediaUrls).toContain(
      'https://rr1---sn-abc.googlevideo.com/videoplayback?id=1&mime=video/mp4',
    );

    // 2. Inspector detects video card badge (`play_arrow` / `0:08`) and frames_to_video swap control
    document.body.innerHTML = `
      <main>
        <button aria-label="Swap first and last frames">Swap</button>
        <flow-chat-media-gallery>
          <div class="media-card" data-tile-id="tile-img-01" aria-label="White goose floating on pond">
            <img data-media-id="img-01" src="https://flow.google.com/asb/img01=s1600-rw" />
          </div>
          <div class="media-card" data-tile-id="tile-vid-02" aria-label="White goose gliding on water">
            <img src="https://flow.google.com/asb/poster02" />
            <span class="material-symbols-outlined">play_arrow</span>
            <span class="duration">0:08</span>
          </div>
        </flow-chat-media-gallery>
      </main>
    `;
    const snap = inspectFlowPage(document, 'https://flow.google.com/project/p1/chat/c1', {
      autoDisableAgentMode: false,
    });
    expect(snap.currentMode).toBe('frames_to_video');
    expect(snap.readyAssets?.find((a) => a.tileId === 'tile-img-01')?.stage).toBe('image');
    expect(snap.readyAssets?.find((a) => a.tileId === 'tile-vid-02')?.stage).toBe('video');

    // 3. Stage-2 video execution: newly mounted `.media-card[data-tile-id]` starts with only a poster <img>
    //    and no <video>; clicking the card opens a lightbox containing <video src="..."> -> silent loopback save!
    document.body.innerHTML = `
      <main>
        <flow-chat-media-gallery id="gallery">
          <div class="media-card" data-tile-id="baseline-img-01" aria-label="White goose floating on pond">
            <img data-media-id="baseline-img-id" src="https://flow.google.com/asb/img01=s1600-rw" />
          </div>
        </flow-chat-media-gallery>
        <flow-creative-agent-prompt-box>
          <flow-base-prompt-box>
            <input type="file" accept="image/*" />
            <div role="textbox" contenteditable="true" class="ProseMirror"></div>
            <button type="submit" aria-label="Start generation" class="generate-icon-button">Go</button>
          </flow-base-prompt-box>
        </flow-creative-agent-prompt-box>
      </main>
    `;
    const genBtn = document.querySelector<HTMLButtonElement>('button.generate-icon-button')!;
    let cardOpened = false;
    genBtn.addEventListener('click', () => {
      document.querySelector('.ProseMirror')!.textContent = '';
      setTimeout(() => {
        const gallery = document.getElementById('gallery')!;
        const lazyCard = document.createElement('div');
        lazyCard.className = 'media-card';
        lazyCard.setAttribute('data-tile-id', 'lazy-vid-tile-01');
        lazyCard.setAttribute('aria-label', 'White goose gliding on water');
        const poster = document.createElement('img');
        poster.setAttribute('src', 'https://flow.google.com/asb/poster-lazy-01');
        lazyCard.appendChild(poster);
        lazyCard.addEventListener('click', () => {
          cardOpened = true;
          const viewer = document.createElement('div');
          viewer.setAttribute('role', 'dialog');
          const vid = document.createElement('video');
          vid.setAttribute('src', 'https://storage.googleapis.com/aisandbox/lazy_revealed_01.mp4');
          viewer.appendChild(vid);
          document.body.appendChild(viewer);
        });
        gallery.appendChild(lazyCard);
      }, 30);
    });

    const savedLoopbackCalls: Array<{ mediaUrl?: string; inProjectAssetId?: string }> = [];
    const lazyRes = await executeFlowShotInPage(
      document,
      'https://flow.google.com/project/p1/chat/c1',
      {
        type: 'flow.exec_shot',
        requestId: 'req-lazy-video-lightbox',
        projectId: 'gcb_flow_selftest',
        shotId: '01',
        stage: 'video',
        mode: 'frames_to_video',
        composedPrompt: 'White goose gliding gently across emerald pond',
        model: 'veo-3.1-fast',
        aspectRatio: '16:9',
        outputCount: 1,
        loopbackAssetTickets: [
          {
            port: 51234,
            path: '/flow-asset/0123456789abcdef0123456789abcdef/01.webp',
            filename: '01.webp',
            role: 'start_frame',
            mimeType: 'image/webp',
          },
        ],
        outputUploadTickets: [
          {
            port: 51234,
            path: '/flow-upload/0123456789abcdef0123456789abcdef/01.mp4',
            filename: '01.mp4',
            savedRelPath: 'gcb_flow_selftest/03_clips/01.mp4',
            variantIndex: 1,
            stage: 'video',
          },
        ],
        targetRelPaths: ['gcb_flow_selftest/03_clips/01.mp4'],
        timeoutMs: 2_500,
      },
      {
        fetchLoopbackAsset: async () => new File(['webp'], '01.webp', { type: 'image/webp' }),
        saveMediaToLoopback: async ({ mediaUrl, inProjectAssetId }) => {
          savedLoopbackCalls.push({ mediaUrl, inProjectAssetId });
          return { ok: true, savedRelPath: 'gcb_flow_selftest/03_clips/01.mp4', bytes: 204800 };
        },
        pollIntervalMs: 15,
      },
    );
    expect(cardOpened).toBe(true);
    expect(lazyRes.status).toBe('submitted_and_triggered');
    expect(lazyRes.savedSilentlyCount).toBe(1);
    expect(savedLoopbackCalls).toEqual([
      {
        mediaUrl: 'https://storage.googleapis.com/aisandbox/lazy_revealed_01.mp4',
        inProjectAssetId: 'lazy-vid-tile-01',
      },
    ]);

    // 4. When lightbox exposes only a Download menu button (no direct <video src>), clicking it opens
    //    a CDK quality menu and selects Original size (720p) rather than Animated GIF.
    document.body.innerHTML = `
      <main>
        <flow-chat-media-gallery id="gallery"></flow-chat-media-gallery>
        <flow-creative-agent-prompt-box>
          <flow-base-prompt-box>
            <input type="file" accept="image/*" />
            <div role="textbox" contenteditable="true" class="ProseMirror"></div>
            <button type="submit" aria-label="Start generation" class="generate-icon-button">Go</button>
          </flow-base-prompt-box>
        </flow-creative-agent-prompt-box>
      </main>
    `;
    let selectedSubmenu = '';
    document.querySelector<HTMLButtonElement>('button.generate-icon-button')!.addEventListener('click', () => {
      document.querySelector('.ProseMirror')!.textContent = '';
      setTimeout(() => {
        const card = document.createElement('div');
        card.className = 'media-card';
        card.setAttribute('data-tile-id', 'lazy-vid-menu-01');
        const poster = document.createElement('img');
        poster.setAttribute('src', 'https://flow.google.com/asb/poster-menu-01');
        card.appendChild(poster);
        card.addEventListener('click', () => {
          const dlg = document.createElement('div');
          dlg.setAttribute('role', 'dialog');
          const dlBtn = document.createElement('button');
          dlBtn.setAttribute('aria-label', 'Download');
          dlBtn.addEventListener('click', () => {
            const pane = document.createElement('div');
            pane.className = 'cdk-overlay-pane';
            pane.innerHTML = `
              <div role="menu">
                <button role="menuitem" type="button">Animated GIF (270p)</button>
                <button role="menuitem" type="button">Original size (720p)</button>
              </div>
            `;
            for (const b of Array.from(pane.querySelectorAll('button'))) {
              b.addEventListener('click', () => {
                selectedSubmenu = (b.textContent ?? '').trim();
              });
            }
            document.body.appendChild(pane);
          });
          dlg.appendChild(dlBtn);
          document.body.appendChild(dlg);
        });
        document.getElementById('gallery')!.appendChild(card);
      }, 30);
    });
    const menuRes = await executeFlowShotInPage(
      document,
      'https://flow.google.com/project/p1/chat/c1',
      {
        type: 'flow.exec_shot',
        requestId: 'req-lazy-video-dl-menu',
        projectId: 'gcb_flow_selftest',
        shotId: '01',
        stage: 'video',
        mode: 'frames_to_video',
        composedPrompt: 'White goose gliding gently across emerald pond',
        model: 'veo-3.1-fast',
        aspectRatio: '16:9',
        outputCount: 1,
        loopbackAssetTickets: [
          {
            port: 51234,
            path: '/flow-asset/0123456789abcdef0123456789abcdef/01.webp',
            filename: '01.webp',
            role: 'start_frame',
            mimeType: 'image/webp',
          },
        ],
        targetRelPaths: ['gcb_flow_selftest/03_clips/01.mp4'],
        timeoutMs: 2_500,
      },
      {
        fetchLoopbackAsset: async () => new File(['webp'], '01.webp', { type: 'image/webp' }),
        pollIntervalMs: 15,
      },
    );
    expect(menuRes.status).toBe('submitted_and_triggered');
    expect(selectedSubmenu).toBe('Original size (720p)');

    // 5. Clicking a lazy video tile navigates the SPA to `/project/<id>/edit/<mediaId>`, unmounting
    //    all gallery `.media-card` tiles. Controller must still extract `<video src>` or click the
    //    detail page's `Download media` menu trigger once Angular finishes mounting the detail view.
    window.history.replaceState({}, '', '/project/p1');
    document.body.innerHTML = `
      <main>
        <flow-chat-media-gallery id="gallery"></flow-chat-media-gallery>
        <flow-creative-agent-prompt-box>
          <flow-base-prompt-box>
            <input type="file" accept="image/*" />
            <div role="textbox" contenteditable="true" class="ProseMirror"></div>
            <button type="submit" aria-label="Start generation" class="generate-icon-button">Go</button>
          </flow-base-prompt-box>
        </flow-creative-agent-prompt-box>
      </main>
    `;
    let editDetailSubmenuPicked = '';
    document.querySelector<HTMLButtonElement>('button.generate-icon-button')!.addEventListener('click', () => {
      document.querySelector('.ProseMirror')!.textContent = '';
      setTimeout(() => {
        const card = document.createElement('div');
        card.className = 'media-card';
        card.setAttribute('data-tile-id', 'tile-nav-edit-01');
        const poster = document.createElement('img');
        poster.setAttribute('src', 'https://flow.google.com/asb/poster-nav-01');
        card.appendChild(poster);
        card.addEventListener('click', () => {
          window.history.pushState({}, '', '/project/p1/edit/edit-media-uuid-01');
          document.body.innerHTML = '<main><div class="loading-detail"></div></main>';
          setTimeout(() => {
            const main = document.querySelector('main')!;
            main.innerHTML = `
              <button aria-label="Back button to go to previous page" type="button">Back</button>
              <button aria-label="Download media" class="mdc-icon-button mat-mdc-menu-trigger" type="button">DL</button>
            `;
            const dlBtn = main.querySelector<HTMLButtonElement>('button[aria-label="Download media"]')!;
            dlBtn.addEventListener('click', () => {
              setTimeout(() => {
                const pane = document.createElement('div');
                pane.className = 'cdk-overlay-pane';
                pane.innerHTML = `
                  <div role="menu">
                    <button role="menuitem" type="button">Animated GIF (270p)</button>
                    <button role="menuitem" type="button">Original size (720p)</button>
                  </div>
                `;
                for (const b of Array.from(pane.querySelectorAll('button'))) {
                  b.addEventListener('click', () => {
                    editDetailSubmenuPicked = (b.textContent ?? '').trim();
                  });
                }
                document.body.appendChild(pane);
              }, 35);
            });
          }, 180);
        });
        document.getElementById('gallery')!.appendChild(card);
      }, 25);
    });
    const discoveredOnEdit: string[] = [];
    const editNavRes = await executeFlowShotInPage(
      document,
      'https://flow.google.com/project/p1',
      {
        type: 'flow.exec_shot',
        requestId: 'req-edit-route-dl-menu',
        projectId: 'gcb_flow_selftest',
        shotId: '01',
        stage: 'video',
        mode: 'frames_to_video',
        composedPrompt: 'White goose gliding gently across emerald pond',
        model: 'veo-3.1-fast',
        aspectRatio: '16:9',
        outputCount: 1,
        loopbackAssetTickets: [
          {
            port: 51234,
            path: '/flow-asset/0123456789abcdef0123456789abcdef/01.webp',
            filename: '01.webp',
            role: 'start_frame',
            mimeType: 'image/webp',
          },
        ],
        targetRelPaths: ['gcb_flow_selftest/03_clips/01.mp4'],
        timeoutMs: 3_000,
      },
      {
        fetchLoopbackAsset: async () => new File(['webp'], '01.webp', { type: 'image/webp' }),
        onDiscoveredAssetIds: (ids) => {
          discoveredOnEdit.push(...ids);
        },
        pollIntervalMs: 15,
      },
    );
    window.history.replaceState({}, '', '/');
    expect(editNavRes.status).toBe('submitted_and_triggered');
    expect(editDetailSubmenuPicked).toBe('Original size (720p)');
    expect(discoveredOnEdit).toContain('edit-media-uuid-01');
    expect(
      matchesExpectedStageMediaType('video', {
        mime: 'video/mp4; codecs="avc1.42E01E"',
        url: 'https://storage.googleapis.com/flow/video',
      }),
    ).toBe(true);
  });

  it('exits /edit/<id> back to /project/<id> even without routeHint and ignores non-video batchexecute noise during submit confirmation', async () => {
    // 1. Coordinator normalizes active tab currently stuck on `/project/<id>/edit/<mediaId>`
    //    back to `/project/<id>` even when `routeHint` is omitted from `flow.exec_shot`.
    const origChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    const updatedUrls: string[] = [];
    let currentTabUrl = 'https://flow.google.com/project/proj-edit-exit/edit/media-old-1';
    const mockHost = {
      reportFlowEvent: vi.fn(async () => ({ ok: true })),
    } as unknown as ToolClient;
    try {
      (globalThis as unknown as { chrome: unknown }).chrome = {
        runtime: { id: 'ext-test' },
        tabs: {
          query: vi.fn(async () => [
            { id: 91, url: currentTabUrl, status: 'complete', windowId: 1 },
          ]),
          get: vi.fn(async (tabId: number) => ({
            id: tabId,
            url: currentTabUrl,
            status: 'complete',
            windowId: 1,
          })),
          update: vi.fn(async (_tabId: number, patch: { url?: string }) => {
            if (patch.url) {
              updatedUrls.push(patch.url);
              currentTabUrl = patch.url;
            }
            return { id: 91, url: currentTabUrl, status: 'complete', windowId: 1 };
          }),
          sendMessage: vi.fn(async () => ({ ok: true, status: 'dry_run_ok', discoveredAssetIds: [] })),
        },
      };
      const coord = new FlowBackgroundCoordinator({ host: mockHost });
      await coord.handleHostCommand({
        v: 1,
        kind: 'host_command',
        cmdId: 'cmd-exit-edit-no-hint',
        method: 'flow.exec_shot',
        params: {
          requestId: 'req-exit-edit-no-hint',
          projectId: 'gcb_flow_selftest',
          shotId: '01',
          stage: 'video',
          mode: 'frames_to_video',
          composedPrompt: 'White goose gliding gently',
          model: 'veo-3.1-fast',
          aspectRatio: '16:9',
          outputCount: 1,
          dryRun: true,
          targetRelPaths: [],
        },
      });
      expect(updatedUrls).toContain('https://flow.google.com/project/proj-edit-exit');
    } finally {
      (globalThis as unknown as { chrome?: unknown }).chrome = origChrome;
    }

    // 2. Background `batchexecute` payload carrying image/assetId noise during a video shot
    //    must NOT confirm submission via `net_rpc_event` when the click itself had no effect.
    window.history.replaceState({}, '', '/project/proj-noise');
    document.body.innerHTML = `
      <main>
        <flow-creative-agent-prompt-box>
          <flow-base-prompt-box>
            <div role="textbox" contenteditable="true" class="ProseMirror"></div>
            <button type="submit" aria-label="Start generation" class="generate-icon-button">Go</button>
          </flow-base-prompt-box>
        </flow-creative-agent-prompt-box>
      </main>
    `;
    const pausedEvents: FlowExtensionEvent[] = [];
    const noiseRes = await executeFlowShotInPage(
      document,
      'https://flow.google.com/project/proj-noise',
      {
        type: 'flow.exec_shot',
        requestId: 'req-batchexecute-noise-video',
        projectId: 'gcb_flow_selftest',
        shotId: '01',
        stage: 'video',
        mode: 'frames_to_video',
        composedPrompt: 'White goose gliding gently',
        model: 'veo-3.1-fast',
        aspectRatio: '16:9',
        outputCount: 1,
        targetRelPaths: ['gcb_flow_selftest/03_clips/01.mp4'],
        timeoutMs: 800,
      },
      {
        onEvent: (ev) => pausedEvents.push(ev),
        dispatchTrustedInput: async (req) => ({ ok: true, action: req.action }),
        drainNetEventsSince: () => [
          {
            kind: 'generation_completed',
            status: 200,
            endpoint: 'https://flow.google.com/_/AiSandboxAngularFrontend/data/batchexecute?rpcids=as29s',
            inProjectAssetIds: ['stale_gallery_asset_id'],
            mediaUrls: ['https://lh3.googleusercontent.com/stale-poster-image'],
            timestampMs: Date.now(),
          },
        ],
        submitConfirmTimeoutMs: 45,
        pollIntervalMs: 15,
      },
    );
    window.history.replaceState({}, '', '/');
    expect(noiseRes.status).toBe('paused_needs_human');
    expect(pausedEvents.some((e) => e.type === 'flow.paused_needs_human' && e.reason === 'SUBMISSION_UNCONFIRMED')).toBe(true);
  });

  it('re-measures marked target coordinates after Chrome debugger infobar reflow and supports Flow 2026 nested media-id reuse', async () => {
    // 1. FlowBackgroundCoordinator re-measures `buttonMarker` via Runtime.evaluate after attach
    //    so a ~56px viewport shift from Chrome debugging infobar does not mis-click the Generate arrow.
    const origChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    const attachMock = vi.fn(async () => undefined);
    const detachMock = vi.fn(async () => undefined);
    let heightReads = 0;
    const sendCommandMock = vi.fn(async (_target: unknown, method: string, params?: Record<string, unknown>) => {
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr === 'window.innerHeight') {
          heightReads += 1;
          return { result: { value: heightReads === 1 ? 625 : 569 } };
        }
        if (expr.includes('data-gcb-trusted-target')) {
          return { result: { value: { x: 894, y: 501 } } };
        }
      }
      return {};
    });
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { id: 'test-ext-id' },
      tabs: {
        get: vi.fn(async () => ({ id: 88, windowId: 1, active: true })),
        query: vi.fn(async () => []),
        update: vi.fn(async () => ({})),
        sendMessage: vi.fn(async () => ({ ok: true })),
        onRemoved: { addListener: vi.fn() },
      },
      windows: {
        get: vi.fn(async () => ({ id: 1, state: 'normal' })),
        update: vi.fn(async () => ({})),
      },
      downloads: {
        download: vi.fn(async () => 1),
        onDeterminingFilename: { addListener: vi.fn(), removeListener: vi.fn() },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      debugger: {
        attach: attachMock,
        sendCommand: sendCommandMock,
        detach: detachMock,
      },
    };
    try {
      const coord = new FlowBackgroundCoordinator({} as never);
      const resp = await new Promise<Record<string, unknown>>((resolve) => {
        coord.handleRuntimeMessage(
          {
            channel: 'gcb:flow-trusted-input',
            action: 'click',
            buttonX: 894,
            buttonY: 557,
            buttonMarker: 'btn-test-reflow',
          },
          {
            id: 'test-ext-id',
            tab: { id: 88, url: 'https://flow.google.com/project/reflow-test' },
          } as chrome.runtime.MessageSender,
          (r) => resolve(r as Record<string, unknown>),
        );
      });
      expect(resp).toEqual({ ok: true, action: 'click' });
      expect(sendCommandMock).toHaveBeenCalledWith(
        { tabId: 88 },
        'Input.dispatchMouseEvent',
        expect.objectContaining({ type: 'mousePressed', x: 894, y: 501, button: 'left' }),
      );
      expect(detachMock).toHaveBeenCalledWith({ tabId: 88 });
    } finally {
      (globalThis as unknown as { chrome?: unknown }).chrome = origChrome;
    }

    // 1b. If a mid-click infobar reflow causes mousedown to hit and mouseup to miss (clicked=false),
    //     FlowBackgroundCoordinator retries ONCE after re-measuring coordinates, and never double-clicks once clicked=true.
    let probeAttempt = 0;
    let mousePressedCalls: Array<{ x: number; y: number }> = [];
    const retrySendCommandMock = vi.fn(async (_target: unknown, method: string, params?: Record<string, unknown>) => {
      if (method === 'Input.dispatchMouseEvent' && params?.type === 'mousePressed') {
        mousePressedCalls.push({ x: Number(params.x), y: Number(params.y) });
      }
      if (method === 'Runtime.evaluate') {
        const expr = String(params?.expression ?? '');
        if (expr === 'window.innerHeight') {
          return { result: { value: probeAttempt === 0 ? 625 : 569 } };
        }
        if (expr.includes('__gcbTrustedClickProbe_') && expr.includes('addEventListener')) {
          return { result: { value: { armed: true } } };
        }
        if (expr.includes('__gcbTrustedClickProbe_') && expr.includes('entry.state')) {
          probeAttempt += 1;
          return {
            result: {
              value:
                probeAttempt === 1
                  ? { armed: true, clicked: false, trusted: false, mousedown: true, mouseup: false }
                  : { armed: true, clicked: true, trusted: true, mousedown: true, mouseup: true },
            },
          };
        }
        if (expr.includes('data-gcb-trusted-target')) {
          return { result: { value: probeAttempt === 0 ? { x: 894, y: 557 } : { x: 894, y: 501 } } };
        }
      }
      return {};
    });
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { id: 'test-ext-id' },
      tabs: {
        get: vi.fn(async () => ({ id: 89, windowId: 1, active: true })),
        query: vi.fn(async () => []),
        update: vi.fn(async () => ({})),
        sendMessage: vi.fn(async () => ({ ok: true })),
        onRemoved: { addListener: vi.fn() },
      },
      windows: {
        get: vi.fn(async () => ({ id: 1, state: 'normal' })),
        update: vi.fn(async () => ({})),
      },
      downloads: {
        download: vi.fn(async () => 1),
        onDeterminingFilename: { addListener: vi.fn(), removeListener: vi.fn() },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      debugger: {
        attach: vi.fn(async () => undefined),
        sendCommand: retrySendCommandMock,
        detach: vi.fn(async () => undefined),
      },
    };
    try {
      const coord = new FlowBackgroundCoordinator({} as never);
      const retryResp = await new Promise<Record<string, unknown>>((resolve) => {
        coord.handleRuntimeMessage(
          {
            channel: 'gcb:flow-trusted-input',
            action: 'click',
            buttonX: 894,
            buttonY: 557,
            buttonMarker: 'btn-mid-reflow',
          },
          {
            id: 'test-ext-id',
            tab: { id: 89, url: 'https://flow.google.com/project/reflow-retry' },
          } as chrome.runtime.MessageSender,
          (r) => resolve(r as Record<string, unknown>),
        );
      });
      expect(retryResp).toEqual({ ok: true, action: 'click' });
      expect(mousePressedCalls).toEqual([
        { x: 894, y: 557 },
        { x: 894, y: 501 },
      ]);
    } finally {
      (globalThis as unknown as { chrome?: unknown }).chrome = origChrome;
    }

    // 2. Controller attaches temporary `data-gcb-trusted-target` marker during trusted click and cleans it up
    document.body.innerHTML = `
      <main>
        <div class="ProseMirror" contenteditable="true" role="textbox"><p>Ink wash boat</p></div>
        <button type="submit" class="generate-icon-button" aria-label="Start generation">Go</button>
      </main>
    `;
    const btn = document.querySelector<HTMLButtonElement>('button.generate-icon-button')!;
    Object.defineProperty(btn, 'getBoundingClientRect', {
      value: () => ({ left: 878, top: 541, width: 32, height: 32, right: 910, bottom: 573 }),
    });
    let observedMarker: string | undefined;
    let attrDuringCall: string | null = null;
    const res = await executeFlowShotInPage(
      document,
      'https://flow.google.com/project/reflow-marker',
      {
        type: 'flow.exec_shot',
        requestId: 'req-marker-cleanup',
        projectId: 'selftest',
        shotId: '01',
        stage: 'image',
        mode: 'text_to_image',
        composedPrompt: 'Ink wash boat',
        model: 'nano-banana-3',
        aspectRatio: '16:9',
        outputCount: 1,
        outputUploadTickets: [
          {
            port: 54321,
            path: '/flow-upload/4444444444444444444444444444444444444444444444444444444444444444/01_v1.png',
            filename: '01_v1.png',
            savedRelPath: 'selftest/01_candidates/01_v1.png',
            variantIndex: 1,
            stage: 'image',
          },
        ],
        targetRelPaths: ['selftest/01_candidates/01_v1.png'],
      },
      {
        pollIntervalMs: 15,
        submitConfirmTimeoutMs: 60,
        dispatchTrustedInput: async (req) => {
          observedMarker = req.buttonMarker;
          attrDuringCall = btn.getAttribute('data-gcb-trusted-target');
          const pm = document.querySelector('.ProseMirror')!;
          pm.innerHTML = '<p><br></p>';
          const outer = document.createElement('flow-grid-tile-container');
          outer.innerHTML = '<flow-image-tile><img data-media-id="reflow-ok-01" src="https://flow.google.com/asb/reflow-ok-01=s1600-rw" /></flow-image-tile>';
          document.body.appendChild(outer);
          return { ok: true, action: req.action };
        },
        saveMediaToLoopback: async () => ({
          ok: true,
          savedRelPath: 'selftest/01_candidates/01_v1.png',
          bytes: 1024,
        }),
      },
    );
    expect(observedMarker).toMatch(/^btn-/);
    expect(attrDuringCall).toBe(observedMarker);
    expect(btn.hasAttribute('data-gcb-trusted-target')).toBe(false);
    expect(res.status).toBe('submitted_and_triggered');

    // 3. Flow 2026 nested `img[data-media-id]` reuse clicks `button.animate-pill`
    let animateClicked = false;
    document.body.innerHTML = `
      <main>
        <flow-grid-tile-container>
          <flow-image-tile>
            <img data-media-id="5114ef14-09f3-436b-9d5c-ebd3731e44d2" src="https://flow.google.com/asb/demo=s1600-rw" />
            <button type="button" class="animate-pill" aria-label="Animate">Animate</button>
          </flow-image-tile>
        </flow-grid-tile-container>
      </main>
    `;
    document.querySelector<HTMLButtonElement>('button.animate-pill')!.addEventListener('click', () => {
      animateClicked = true;
    });
    expect(trySelectInProjectAssets(document, ['5114ef14-09f3-436b-9d5c-ebd3731e44d2'])).toEqual([
      '5114ef14-09f3-436b-9d5c-ebd3731e44d2',
    ]);
    expect(animateClicked).toBe(true);
  });

  it('rejects flow-content.google/image posters during video stage and prefers silent loopback save when <video> mounts after Download media on /edit/<id>', async () => {
    // 1. flow-content.google/image/* must be rejected as thumbnail during video stage, while /video/* is accepted
    expect(
      isLikelyImageThumbnailUrl(
        'https://flow-content.google/image/2fbe0391-d8cf-416d-9910-c4df60160899?Expires=1798663552&KeyName=labs-flow-prod-cdn-key&Signature=abc',
      ),
    ).toBe(true);
    expect(
      isAcceptableMediaUrlForStage(
        'video',
        'https://flow-content.google/image/2fbe0391-d8cf-416d-9910-c4df60160899?Expires=1798663552&KeyName=labs-flow-prod-cdn-key&Signature=abc',
      ),
    ).toBe(false);
    expect(
      isAcceptableMediaUrlForStage(
        'video',
        'https://flow-content.google/video/2fbe0391-d8cf-416d-9910-c4df60160899?Expires=1798663552&KeyName=labs-flow-prod-cdn-key&Signature=abc',
      ),
    ).toBe(true);

    // 2. When silent upload ticket is present and /edit/<id> mounts `Download media` before `<video>`,
    //    controller must wait for `<video>` instead of racing to click the menu and losing loopback save.
    window.history.replaceState({}, '', '/project/p-flow-v69');
    document.body.innerHTML = `
      <main>
        <flow-chat-media-gallery id="gallery"></flow-chat-media-gallery>
        <flow-creative-agent-prompt-box>
          <flow-base-prompt-box>
            <input type="file" accept="image/*" />
            <div role="textbox" contenteditable="true" class="ProseMirror"></div>
            <button type="submit" aria-label="Start generation" class="generate-icon-button">Go</button>
          </flow-base-prompt-box>
        </flow-creative-agent-prompt-box>
      </main>
    `;
    let menuClickedPrematurely = false;
    const savedUrls: string[] = [];
    const videoUrl =
      'https://flow-content.google/video/2fbe0391-d8cf-416d-9910-c4df60160899?Expires=1798663552&KeyName=labs-flow-prod-cdn-key&Signature=sig';
    document.querySelector<HTMLButtonElement>('button.generate-icon-button')!.addEventListener('click', () => {
      document.querySelector('.ProseMirror')!.textContent = '';
      setTimeout(() => {
        const card = document.createElement('div');
        card.className = 'media-card';
        card.setAttribute('data-tile-id', 'tile-late-video-01');
        const poster = document.createElement('img');
        poster.setAttribute(
          'src',
          'https://flow-content.google/image/2fbe0391-d8cf-416d-9910-c4df60160899?Expires=1798663552&KeyName=labs-flow-prod-cdn-key&Signature=img',
        );
        card.appendChild(poster);
        card.addEventListener('click', () => {
          window.history.pushState({}, '', '/project/p-flow-v69/edit/6762f143-1986-4fd5-ac0e-818858231906');
          const main = document.querySelector('main')!;
          // Download media mounts immediately, while <video> mounts 280ms later
          main.innerHTML = `
            <button aria-label="Download media" class="mdc-icon-button mat-mdc-menu-trigger" aria-haspopup="menu" type="button">download</button>
          `;
          main.querySelector<HTMLButtonElement>('button[aria-label="Download media"]')!.addEventListener('click', () => {
            menuClickedPrematurely = true;
          });
          setTimeout(() => {
            const video = document.createElement('video');
            video.setAttribute('src', videoUrl);
            main.appendChild(video);
          }, 280);
        });
        document.getElementById('gallery')!.appendChild(card);
      }, 20);
    });

    const res = await executeFlowShotInPage(
      document,
      'https://flow.google.com/project/p-flow-v69',
      {
        type: 'flow.exec_shot',
        requestId: 'req-late-video-mount-silent',
        projectId: 'gcb_flow_v69',
        shotId: '01',
        stage: 'video',
        mode: 'frames_to_video',
        composedPrompt: 'Solitary boat on misty lake',
        model: 'veo-3.1-fast',
        aspectRatio: '16:9',
        outputCount: 1,
        loopbackAssetTickets: [
          {
            port: 51234,
            path: '/flow-asset/0123456789abcdef0123456789abcdef/01.webp',
            filename: '01.webp',
            role: 'start_frame',
            mimeType: 'image/webp',
          },
        ],
        outputUploadTickets: [
          {
            port: 51234,
            path: '/flow-upload/0123456789abcdef0123456789abcdef/01.mp4',
            filename: '01.mp4',
            savedRelPath: 'gcb_flow_v69/03_clips/01.mp4',
            variantIndex: 1,
            stage: 'video',
          },
        ],
        targetRelPaths: ['gcb_flow_v69/03_clips/01.mp4'],
        timeoutMs: 4_000,
      },
      {
        fetchLoopbackAsset: async () => new File(['webp'], '01.webp', { type: 'image/webp' }),
        saveMediaToLoopback: async ({ mediaUrl }) => {
          if (mediaUrl) savedUrls.push(mediaUrl);
          return { ok: true, savedRelPath: 'gcb_flow_v69/03_clips/01.mp4', bytes: 3163358 };
        },
        pollIntervalMs: 15,
      },
    );
    window.history.replaceState({}, '', '/');
    expect(menuClickedPrematurely).toBe(false);
    expect(savedUrls).toEqual([videoUrl]);
    expect(res.status).toBe('submitted_and_triggered');
    expect(res.savedSilentlyCount).toBe(1);
  });
});
