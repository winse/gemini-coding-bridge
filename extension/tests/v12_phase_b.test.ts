import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readAIStudioSnapshot } from '../src/adapter/aistudio/reader';
import { AISTUDIO_SELECTORS, probeAIStudioDomHealth } from '../src/adapter/aistudio/selectors';
import { readChatGptSnapshot } from '../src/adapter/chatgpt/reader';
import { CHATGPT_SELECTORS, probeChatGptDomHealth } from '../src/adapter/chatgpt/selectors';
import {
  applyLearnedSelectors,
  applySelectorOverrides,
  clearLearnedSelectors,
  clearSelectorOverrides,
  getLearnedSelectors,
  setLearnedSelectorsPersistor,
} from '../src/adapter/common/selector-health';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  PlatformAdapter,
  SendReceipt,
} from '../src/adapter/common/types';
import { readDomSnapshot } from '../src/adapter/gemini/reader';
import { GEMINI_SELECTORS, probeGeminiDomHealth } from '../src/adapter/gemini/selectors';
import {
  BUILTIN_FLAVOR_EXTENSION_IDS,
  BUILTIN_FLAVOR_PUBLIC_KEYS,
  BuildPlatformFlavor,
  getBuildFlavorSpec,
  resolveManifestKeyForBuild,
} from '../src/platform/build-config';
import { BridgeDashboardState } from '../src/runtime-messages';
import { DEFAULT_PREFERENCES } from '../src/storage/preferences';
import { DockDispatcher } from '../src/subagent/dock-dispatcher';
import { ManagedWorkerTabPool } from '../src/subagent/tab-pool';
import { DockUiController, enhanceWorkbenchWithDockUi } from '../src/workbench/dock-workbench-ui';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';
import {
  HostHelloInfo,
  OperationStatusInfo,
  PermissionMode,
  SessionExportInfo,
  ToolClient,
  ToolPreviewInfo,
  WorkspaceSummary,
} from '../src/native/client';
import { HostCommandEnvelope } from '../src/native/transport';
import { ToolName } from '../src/protocol/schemas';

function deriveChromeExtensionIdFromSpkiBase64(b64: string): string {
  const digest = createHash('sha256').update(Buffer.from(b64, 'base64')).digest();
  let id = '';
  for (let i = 0; i < 16; i += 1) {
    const byte = digest[i]!;
    id += String.fromCharCode(97 + ((byte >> 4) & 0x0f));
    id += String.fromCharCode(97 + (byte & 0x0f));
  }
  return id;
}

afterEach(() => {
  clearSelectorOverrides();
  document.body.innerHTML = '';
  document.title = '';
});

describe('V12 P0.2: Deterministic 3-flavor manifest.key & Extension IDs', () => {
  it('derives exact distinct 32-char [a-p] Chrome Extension IDs for google, chatgpt, and all flavors', () => {
    const flavors: BuildPlatformFlavor[] = ['google', 'chatgpt', 'all'];
    const ids = new Set<string>();
    for (const flavor of flavors) {
      const spec = getBuildFlavorSpec(flavor);
      const derived = deriveChromeExtensionIdFromSpkiBase64(spec.manifestPublicKey);
      expect(derived).toMatch(/^[a-p]{32}$/);
      expect(derived).toBe(spec.fixedExtensionId);
      expect(derived).toBe(BUILTIN_FLAVOR_EXTENSION_IDS[flavor]);
      ids.add(derived);
    }
    expect(ids.size).toBe(3);
  });

  it('injects built-in flavor key by default, supports custom override, and omits key for Chrome Web Store builds', () => {
    expect(resolveManifestKeyForBuild('google', {})).toBe(BUILTIN_FLAVOR_PUBLIC_KEYS.google);
    expect(resolveManifestKeyForBuild('chatgpt', {})).toBe(BUILTIN_FLAVOR_PUBLIC_KEYS.chatgpt);
    expect(resolveManifestKeyForBuild('all', {})).toBe(BUILTIN_FLAVOR_PUBLIC_KEYS.all);
    expect(resolveManifestKeyForBuild('google', { GCB_EXTENSION_PUBLIC_KEY: 'CUSTOM_KEY' })).toBe(
      'CUSTOM_KEY',
    );
    expect(resolveManifestKeyForBuild('google', { GCB_STORE_BUILD: '1' })).toBeUndefined();
    expect(resolveManifestKeyForBuild('google', { GCB_OMIT_MANIFEST_KEY: '1' })).toBeUndefined();
  });
});

describe('V12 P2.3: Captcha / Auth Expired / Rate-Limit Detection & paused_needs_human Dock Pause', () => {
  it('detects Captcha, login expiration, and rate-limit banners across Gemini, AI Studio, and ChatGPT without prose false positives', () => {
    // 1. Gemini Captcha iframe -> captcha
    document.body.innerHTML = `
      <rich-textarea><div contenteditable="true" role="textbox"></div></rich-textarea>
      <iframe src="https://challenges.cloudflare.com/turnstile/v0/api"></iframe>
    `;
    const geminiCaptcha = readDomSnapshot(document, 'https://gemini.google.com/app', 'doc-g1');
    expect(geminiCaptcha.platformBlocked).toBe(true);
    expect(geminiCaptcha.platformBlockKind).toBe('captcha');

    // 2. AI Studio login expired redirect URL -> auth_expired
    document.body.innerHTML = `<div>Sign in</div>`;
    const aiStudioAuth = readAIStudioSnapshot(
      document,
      'https://accounts.google.com/v3/signin/identifier?continue=https://aistudio.google.com',
      'doc-a1',
    );
    expect(aiStudioAuth.platformBlocked).toBe(true);
    expect(aiStudioAuth.platformBlockKind).toBe('auth_expired');

    // 3. ChatGPT login expired modal -> auth_expired
    document.body.innerHTML = `
      <div role="dialog">Your session has expired. Please log in again to continue.</div>
    `;
    const chatgptAuth = readChatGptSnapshot(document, 'https://chatgpt.com/c/abc', 'doc-c1');
    expect(chatgptAuth.platformBlocked).toBe(true);
    expect(chatgptAuth.platformBlockKind).toBe('auth_expired');

    // 4. Normal assistant reply mentioning "captcha" & "session expired" in prose MUST NOT trigger false positive
    document.body.innerHTML = `
      <rich-textarea><div contenteditable="true" role="textbox"></div></rich-textarea>
      <model-response><p>We added captcha and session expired unit tests cleanly.</p></model-response>
      <div class="grecaptcha-badge">
        <iframe title="reCAPTCHA" src="https://www.google.com/recaptcha/enterprise/anchor?k=6Le&size=invisible"></iframe>
      </div>
    `;
    const normalGemini = readDomSnapshot(document, 'https://gemini.google.com/app/conv1', 'doc-g2');
    expect(normalGemini.platformBlocked).toBe(false);
    expect(normalGemini.platformBlockKind).toBeUndefined();
  });

  it('transitions Dock task to paused_needs_human on Captcha, keeps worker tab parked, and resumes cleanly', async () => {
    const listeners = new Set<(ev: AdapterEvent) => void>();
    let turnCount = 0;
    let slotDestroyed = false;

    const adapter: PlatformAdapter = {
      async snapshot(): Promise<ConversationSnapshot> {
        return {
          route: '/c/dock-captcha-1',
          conversationKey: 'conv:dock-captcha-1',
          assistantMessageKey: `a-${turnCount}`,
          userMessageKey: `u-${turnCount}`,
          assistantTurnCount: turnCount,
          userTurnCount: turnCount,
          text: '',
          gcbCodeBlocks: [],
          generating: false,
          draft: '',
          error: null,
          platformBlocked: false,
          documentId: 'doc-cap-1',
        };
      },
      markTurnBaseline() {},
      async send(
        _text: string,
        _expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
      ): Promise<SendReceipt> {
        const baseline = turnCount;
        // Simulate Captcha challenge appearing immediately after prompt submission
        setTimeout(() => {
          const blockedSnap: ConversationSnapshot = {
            route: '/c/dock-captcha-1',
            conversationKey: 'conv:dock-captcha-1',
            assistantMessageKey: `a-${baseline}`,
            userMessageKey: `u-${baseline + 1}`,
            assistantTurnCount: baseline,
            userTurnCount: baseline + 1,
            text: '',
            gcbCodeBlocks: [],
            generating: false,
            draft: '',
            error: 'Verify you are human (Turnstile)',
            platformBlocked: true,
            platformBlockKind: 'captcha',
            documentId: 'doc-cap-1',
          };
          for (const cb of listeners) {
            cb({
              type: 'platform_blocked',
              reason: 'Verify you are human (Turnstile)',
              blockKind: 'captcha',
              snapshot: blockedSnap,
            });
          }
        }, 15);
        return {
          ok: true,
          submittedAtMs: Date.now(),
          userMessageKey: `u-${baseline + 1}`,
          assistantBaselineKey: `a-${baseline}`,
          assistantBaselineCount: baseline,
        };
      },
      observe(cb) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      async stopGeneration() {},
    };

    const finishes: Array<Record<string, unknown>> = [];
    const mockHost: ToolClient = {
      onDisconnect: () => () => {},
      onHostCommand: () => () => {},
      dockTaskAck: async () => {},
      dockTaskProgress: async () => {},
      dockTaskFinish: async (p) => {
        finishes.push(p as Record<string, unknown>);
      },
      hello: async (): Promise<HostHelloInfo> => ({
        hostName: 'com.geminicoding.bridge',
        hostVersion: '0.2.7',
        protocolVersion: 1,
        os: 'linux',
        arch: 'x64',
        maxFrameBytes: 262144,
        privilegeNotice: 'ok',
        capabilities: [],
      }),
      health: async () => ({ status: 'ok' }),
      pickWorkspace: async (): Promise<WorkspaceSummary> => ({
        workspaceId: 'ws-1',
        name: 'demo',
        displayHint: '/demo',
        allowSendToGemini: true,
        lastUsedAtMs: Date.now(),
      }),
      listWorkspaces: async () => [],
      revokeWorkspace: async () => {},
      bindSession: async (_p: {
        sessionId: string;
        workspaceId: string;
        mode: PermissionMode;
      }) => ({ projectName: 'demo' }),
      closeSession: async () => {},
      previewTool: async (p: { operationId: string; name: ToolName }): Promise<ToolPreviewInfo> => ({
        operationId: p.operationId,
        tool: p.name,
        requiresApproval: false,
        summary: 'ok',
        expectedHashes: [],
        risks: [],
      }),
      approveTool: async () => ({ approvalId: 'a1', expiresAtMs: Date.now() + 60_000 }),
      callTool: async () => ({ ok: true }),
      pollJob: async () => ({ running: false }),
      stopJob: async () => ({ stopped: true }),
      operationStatus: async (operationId): Promise<OperationStatusInfo> => ({
        operationId,
        found: false,
        state: 'NOT_FOUND',
      }),
      exportLogs: async (): Promise<SessionExportInfo> => ({ dataDirHint: '', operations: [] }),
      clearLogs: async () => ({}),
    };

    const pool = new ManagedWorkerTabPool(async () => ({
      tabId: 501,
      adapter,
      destroy: async () => {
        slotDestroyed = true;
      },
    }), 2);

    const dispatcher = new DockDispatcher({ host: mockHost, pool });
    try {
      await dispatcher.handleHostCommand({
        v: 1,
        kind: 'host_command',
        cmdId: 'hc-cap',
        method: 'dock.dispatch',
        params: {
          taskId: 'task-cap',
          convId: 'conv-cap',
          sessionId: 'sess-cap',
          workspaceId: 'ws-1',
          workspaceRoot: '/demo',
          effectiveRoot: '/demo',
          callerAgent: 'Cursor',
          target: 'chatgpt',
        },
      } as HostCommandEnvelope);

      expect(slotDestroyed).toBe(false);
      expect(dispatcher.getSlotsSnapshot()[0]?.state).toBe('paused_needs_human');
      expect(finishes).toHaveLength(1);
      expect(finishes[0]?.status).toBe('paused_needs_human');
      expect(finishes[0]?.blockKind).toBe('captcha');

      const live = dispatcher.listLiveDockTaskSummaries();
      expect(live).toHaveLength(1);
      expect(live[0]?.dockPausedNeedsHuman).toBe(true);
      expect(live[0]?.dockNeedsHumanKind).toBe('captcha');
      expect(live[0]?.needsAttention).toBe(true);
    } finally {
      dispatcher.dispose();
    }
  });
});

describe('V12 P3.2: 3-Tier Selector Chains, DOM Health Probe, Hot Overrides & Workbench Banner', () => {
  it('treats any tier hit as healthy, learns last-known-good selectors, flags broken, and recovers live via selector-overrides.json', () => {
    clearLearnedSelectors();
    // 1. Primary hit on Gemini -> healthy
    document.body.innerHTML = `
      <rich-textarea><div contenteditable="true" role="textbox"></div></rich-textarea>
      <button class="send-button">Send</button>
    `;
    const healthy = probeGeminiDomHealth(document, 'https://gemini.google.com/app/abc?secret=1');
    expect(healthy.status).toBe('healthy');
    expect(healthy.failedAnchors).toEqual([]);
    expect(healthy.degradedAnchors).toEqual([]);
    expect(healthy.routePath).toBe('/app/abc');
    expect(healthy.sanitizedSummary).not.toContain('secret=1');

    // 1b. 2026-12 redesigned Gemini home page (/app, React UI without <rich-textarea>) -> healthy
    document.body.innerHTML = `
      <div role="textbox" data-testid="prompt-input" contenteditable="true" aria-label="Ask Gemini"></div>
      <button type="button" aria-label="Dictate"></button>
    `;
    const redesignedHome = probeGeminiDomHealth(document, 'https://gemini.google.com/app');
    expect(redesignedHome.status).toBe('healthy');
    expect(redesignedHome.degradedAnchors).toEqual([]);
    expect(redesignedHome.anchors.find((a) => a.anchor === 'composerInputs')).toMatchObject({
      matchedTier: 'primary',
      matchedSelector: '[data-testid="prompt-input"][contenteditable="true"]',
    });

    // 2. Primary missing, fallback hit on Gemini -> still healthy (gray-released UI variant),
    //    remembered locally and tried first on the next lookup
    document.body.innerHTML = `
      <div contenteditable="true" role="textbox">TOP SECRET USER PROMPT bob@example.com</div>
      <button aria-label="Send message">Send</button>
    `;
    const persisted: unknown[] = [];
    setLearnedSelectorsPersistor((map) => persisted.push(map));
    const variant = probeGeminiDomHealth(document, 'https://gemini.google.com/app/abc');
    expect(variant.status).toBe('healthy');
    expect(variant.degradedAnchors).toEqual([]);
    expect(variant.anchors.find((a) => a.anchor === 'composerInputs')).toMatchObject({
      status: 'ok',
      matchedTier: 'fallback',
      matchedSelector: 'div[contenteditable="true"][role="textbox"]',
    });
    expect(variant.anchors.find((a) => a.anchor === 'sendButtons')?.status).toBe('ok');
    expect(getLearnedSelectors().gemini?.composerInputs?.[0]).toBe('div[contenteditable="true"][role="textbox"]');
    expect(persisted.length).toBeGreaterThan(0);
    // Runtime lookup tables now try the remembered winner first
    expect(GEMINI_SELECTORS.composerInputs[0]).toBe('div[contenteditable="true"][role="textbox"]');
    // Strictly sanitized: NEVER leaks private prompt content or emails!
    expect(variant.sanitizedSummary).not.toContain('TOP SECRET USER PROMPT');
    expect(variant.sanitizedSummary).not.toContain('bob@example.com');

    // 2b. Next probe hits the learned selector directly without re-learning (no extra persistence writes)
    const persistCount = persisted.length;
    const relearned = probeGeminiDomHealth(document, 'https://gemini.google.com/app/abc');
    expect(relearned.anchors.find((a) => a.anchor === 'composerInputs')?.matchedTier).toBe('learned');
    expect(persisted.length).toBe(persistCount);
    setLearnedSelectorsPersistor(null);

    // 2c. Stale learned entries that are no longer part of the configured chain are ignored
    clearLearnedSelectors();
    applyLearnedSelectors({ gemini: { composerInputs: ['div.removed-in-older-release'] } });
    expect(GEMINI_SELECTORS.composerInputs).not.toContain('div.removed-in-older-release');
    expect(GEMINI_SELECTORS.composerInputs[0]).toBe('rich-textarea [contenteditable="true"][role="textbox"]');
    clearLearnedSelectors();

    // 3. All built-in tiers broken -> broken, then hot-patched via ~/.gcb/selector-overrides.json -> healthy!
    document.body.innerHTML = `
      <div class="upstream-2027-editor" contenteditable="true"></div>
      <button class="upstream-2027-send">Go</button>
    `;
    const broken = probeGeminiDomHealth(document, 'https://gemini.google.com/app/abc');
    expect(broken.status).toBe('broken');
    expect(broken.failedAnchors).toEqual(['composerInputs']);

    applySelectorOverrides({
      gemini: {
        composerInputs: { primary: ['div.upstream-2027-editor'], mode: 'prepend' },
        sendButtons: { primary: ['button.upstream-2027-send'], mode: 'prepend' },
      },
      aistudio: {
        composerInputs: ['div.aistudio-hotfix-box'],
      },
      chatgpt: {
        composerInputs: ['div.chatgpt-hotfix-box'],
      },
    });
    expect(GEMINI_SELECTORS.composerInputs[0]).toBe('div.upstream-2027-editor');
    expect(AISTUDIO_SELECTORS.composerInputs[0]).toBe('div.aistudio-hotfix-box');
    expect(CHATGPT_SELECTORS.composerInputs[0]).toBe('div.chatgpt-hotfix-box');

    const recovered = probeGeminiDomHealth(document, 'https://gemini.google.com/app/abc');
    expect(recovered.status).toBe('healthy');
    expect(recovered.overridesApplied).toBe(true);
    expect(recovered.anchors.find((a) => a.anchor === 'composerInputs')?.matchedTier).toBe('override');

    // Also verify AI Studio & ChatGPT probes work cleanly
    document.body.innerHTML = `<div class="aistudio-hotfix-box"></div>`;
    expect(probeAIStudioDomHealth(document, 'https://aistudio.google.com/prompts/new_chat').status).toBe(
      'healthy',
    );
    document.body.innerHTML = `<div class="chatgpt-hotfix-box"></div>`;
    expect(probeChatGptDomHealth(document, 'https://chatgpt.com/').status).toBe('healthy');
    clearLearnedSelectors();
  });

  it('renders Workbench top DOM health & Dock needs-human banners with copy diagnostic, reload overrides, and resume actions', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const copiedTexts: string[] = [];
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: vi.fn(async (t: string) => {
          copiedTexts.push(t);
        }),
      },
    });

    const resumedTasks: string[] = [];
    let reloadCalled = 0;

    const controller: WorkbenchController & DockUiController = {
      openSetupPage: async () => {},
      openActivityPage: async () => {},
      focusGeminiTab: async () => {},
      pickWorkspace: async () => {},
      selectWorkspace: async () => {},
      updatePreferences: async () => {},
      startTask: async () => {},
      enqueueSteering: async () => {},
      confirmSend: async () => {},
      decideApproval: async () => {},
      pause: async () => {},
      resume: async () => {},
      stop: async () => {},
      takeOverDockTask: async () => 501,
      resumeDockTask: async (taskId) => {
        resumedTasks.push(taskId);
      },
      reloadSelectorOverrides: async () => {
        reloadCalled += 1;
      },
      requestCompaction: async () => '',
      restoreLatestCheckpoint: async () => [],
    };

    try {
      const app = enhanceWorkbenchWithDockUi(root, controller, mountWorkbenchApp(root, controller));
      const state: BridgeDashboardState = {
        hostConnected: true,
        hostError: null,
        hostInfo: null,
        workspaces: [
          {
            workspaceId: 'ws-1',
            name: 'demo',
            displayHint: '/demo',
            allowSendToGemini: true,
            lastUsedAtMs: 1000,
          },
        ],
        preferences: { ...DEFAULT_PREFERENCES, selectedWorkspaceId: 'ws-1' },
        activeTabGemini: {
          tabId: 10,
          platform: 'gemini',
          conversationKey: 'conv:1',
          documentId: 'doc-1',
          generating: false,
          hasDraft: false,
          domHealth: {
            platform: 'gemini',
            status: 'broken',
            checkedAtMs: Date.now(),
            routePath: '/app/1',
            overridesApplied: false,
            failedAnchors: ['composerInputs'],
            degradedAnchors: [],
            anchors: [],
            sanitizedSummary: '### GCB DOM Selector Health Diagnostic (Sanitized)\n- Broken anchors: `composerInputs`',
          },
        },
        checkpoint: null,
        activeTasks: [
          {
            tabId: 501,
            sessionId: 'sess-cap',
            platform: 'chatgpt',
            conversationKey: 'conv:cap',
            workspaceId: 'ws-1',
            projectName: 'demo',
            state: 'PAUSED',
            round: 1,
            needsAttention: true,
            dockCallerAgent: 'Cursor',
            dockTaskId: 'task-cap',
            dockConvId: 'conv-cap',
            dockPausedNeedsHuman: true,
            dockNeedsHumanKind: 'captcha',
            dockNeedsHumanReason: 'Cloudflare Turnstile human verification required',
            updatedAtMs: 2000,
          },
        ],
        recentSessions: [],
      };

      app.updateState(state);

      // 1. DOM Health alert banner shows exact failed anchor + copies sanitized summary + reloads overrides
      const healthBanner = root.querySelector('[data-testid="wb-dom-health-banner"]');
      expect(healthBanner?.textContent).toContain('composerInputs');
      root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-copy-dom-diagnostic"]')!.click();
      await vi.waitFor(() => {
        expect(copiedTexts).toHaveLength(1);
        expect(copiedTexts[0]).toContain('Broken anchors: `composerInputs`');
      });
      root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-reload-selector-overrides"]')!.click();
      expect(reloadCalled).toBe(1);

      // 2. Dock needs-human banner shows Captcha warning + triggers Resume action
      const humanBanner = root.querySelector('[data-testid="wb-dock-needs-human-banner"]');
      expect(humanBanner?.textContent).toContain('Cursor');
      expect(humanBanner?.textContent).toContain('人机验证');
      root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-dock-needs-human-resume"]')!.click();
      expect(resumedTasks).toEqual(['task-cap']);
    } finally {
      root.remove();
    }
  });
});
