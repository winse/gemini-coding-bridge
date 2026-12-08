import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { mountSetupPageApp } from '../entrypoints/setup/ui';
import { mountSidePanelApp } from '../entrypoints/sidepanel/ui';
import { mountWorkbenchApp } from '../entrypoints/workbench/ui';
import { BridgeDashboardState } from '../src/runtime-messages';
import { enhanceUiResponsiveness } from '../src/workbench/responsiveness';

function makeBaseState(overrides: Partial<BridgeDashboardState> = {}): BridgeDashboardState {
  return {
    hostConnected: true,
    hostError: null,
    hostInfo: {
      hostName: 'gcb-host',
      hostVersion: '0.5.0',
      protocolVersion: 1,
      os: 'linux',
      arch: 'x64',
      maxFrameBytes: 262144,
      privilegeNotice: 'local',
      capabilities: [],
      outputFilter: {
        enableBuiltinCompactor: true,
        enableRtk: false,
        rtk: { available: false, enabled: false, binaryPath: null, version: null },
      },
    },
    workspaces: [
      {
        workspaceId: 'ws-1',
        name: 'demo-repo',
        displayHint: '/tmp/demo-repo',
        allowSendToGemini: true,
        lastUsedAtMs: 1700000000000,
      },
    ],
    preferences: {
      mode: 'edit',
      autoSend: true,
      selectedWorkspaceId: 'ws-1',
      preferredPlatform: 'gemini',
      agentAllowedCommands: [],
    },
    activeTabGemini: {
      tabId: 10,
      platform: 'gemini',
      conversationKey: 'conv:abc12345',
      documentId: 'doc-1',
      generating: false,
      hasDraft: false,
    },
    checkpoint: null,
    recentSessions: [],
    mcpHub: {
      servers: [],
      tools: [],
      projectMcpPath: null,
      projectMcpTrusted: false,
    },
    outputFilter: {
      enableBuiltinCompactor: true,
      enableRtk: false,
      rtk: { available: false, enabled: false, binaryPath: null, version: null },
    },
    ...overrides,
  };
}

function makeStubController() {
  return {
    openSetupPage: vi.fn(async () => undefined),
    openActivityPage: vi.fn(async () => undefined),
    focusGeminiTab: vi.fn(async () => undefined),
    pickWorkspace: vi.fn(async () => undefined),
    selectWorkspace: vi.fn(async () => undefined),
    updatePreferences: vi.fn(async () => undefined),
    startTask: vi.fn(async () => undefined),
    continueTask: vi.fn(async () => undefined),
    resetSession: vi.fn(async () => undefined),
    enqueueSteering: vi.fn(async () => undefined),
    confirmSend: vi.fn(async () => undefined),
    decideApproval: vi.fn(async () => undefined),
    pause: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    requestCompaction: vi.fn(async () => ''),
    restoreLatestCheckpoint: vi.fn(async () => []),
  };
}

describe('UI Button Hit Targets, Typography Scale & Responsiveness Optimizations', () => {
  it('prevents swallowed clicks when background updateState arrives between pointerdown and click', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const controller = makeStubController();
    const app = enhanceUiResponsiveness(root, mountWorkbenchApp(root, controller));
    app.updateState(makeBaseState());

    const submitBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-submit"]')!;
    const textarea = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!;
    textarea.value = '检查按钮点击响应';
    textarea.dispatchEvent(new Event('input'));

    // Simulate user pressing down on the submit button
    submitBtn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));

    // Background state broadcast arrives mid-click (e.g., generating status flipped)
    app.updateState(
      makeBaseState({
        activeTabGemini: {
          tabId: 10,
          platform: 'gemini',
          conversationKey: 'conv:abc12345',
          documentId: 'doc-1',
          generating: true,
          hasDraft: false,
        },
      }),
    );

    // Button MUST remain connected in DOM so click fires cleanly on release
    expect(submitBtn.isConnected).toBe(true);

    // Release pointer and fire click
    window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0 }));
    submitBtn.click();

    await vi.waitFor(() => {
      expect(controller.startTask).toHaveBeenCalledWith('检查按钮点击响应');
    });

    // Deferred background update flushes immediately after click completes
    await vi.waitFor(() => {
      const channelPill = root.querySelector('[data-testid="wb-gemini-channel-pill"]');
      expect(channelPill?.textContent).toContain('流式输出中');
    });

    app.dispose();
    root.remove();
  });

  it('skips redundant full DOM rebuilds when updateState receives an identical state', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const controller = makeStubController();
    const app = enhanceUiResponsiveness(root, mountWorkbenchApp(root, controller));

    app.updateState(makeBaseState());
    const layoutBefore = root.querySelector('.wb-layout');
    const submitBefore = root.querySelector('[data-testid="wb-composer-submit"]');

    // Duplicate push (e.g. port broadcast + sendAction response + window focus)
    app.updateState(makeBaseState());

    expect(root.querySelector('.wb-layout')).toBe(layoutBefore);
    expect(root.querySelector('[data-testid="wb-composer-submit"]')).toBe(submitBefore);

    app.dispose();
    root.remove();
  });

  it('applies 0ms optimistic active & pending state on segmented mode buttons before async IPC resolves', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const controller = makeStubController();
    controller.updatePreferences = vi.fn(() => new Promise<void>(() => undefined));

    const app = enhanceUiResponsiveness(root, mountWorkbenchApp(root, controller));
    app.updateState(makeBaseState());

    const modeButtons = Array.from(root.querySelectorAll<HTMLButtonElement>('.wb-composer .wb-mode-btn'));
    const agentBtn = modeButtons.find((b) => b.textContent === 'Agent')!;
    const editBtn = modeButtons.find((b) => b.textContent === 'Edit')!;

    expect(editBtn.classList.contains('active')).toBe(true);
    expect(agentBtn.classList.contains('active')).toBe(false);

    agentBtn.click();

    // Immediately active + pending before controller promise settles
    expect(agentBtn.classList.contains('active')).toBe(true);
    expect(editBtn.classList.contains('active')).toBe(false);
    expect(agentBtn.classList.contains('gcb-ux-pending')).toBe(true);

    app.dispose();
    root.remove();
  });

  it('protects sidepanel clicks from mid-press background state pushes and deduplicates identical renders', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const actions = {
      checkConnection: vi.fn(async () => undefined),
      pickWorkspace: vi.fn(async () => undefined),
      selectWorkspace: vi.fn(async () => undefined),
      revokeWorkspace: vi.fn(async () => undefined),
      updatePreferences: vi.fn(async () => undefined),
      startTask: vi.fn(async () => undefined),
      confirmSend: vi.fn(async () => undefined),
      sendProtocolReminder: vi.fn(async () => undefined),
      decideApproval: vi.fn(async () => undefined),
      pause: vi.fn(async () => undefined),
      resume: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      exportLogs: vi.fn(async () => '[]'),
      clearLogs: vi.fn(async () => undefined),
    };

    const app = enhanceUiResponsiveness(root, mountSidePanelApp(root, actions));
    app.updateState(makeBaseState());

    const settingsBtn = root.querySelector<HTMLButtonElement>('[data-testid="btn-settings"]')!;
    app.updateState(makeBaseState());
    expect(root.querySelector('[data-testid="btn-settings"]')).toBe(settingsBtn);

    settingsBtn.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
    app.updateState(makeBaseState({ hostConnected: false }));
    expect(settingsBtn.isConnected).toBe(true);

    window.dispatchEvent(new MouseEvent('pointerup', { bubbles: true, button: 0 }));
    settingsBtn.click();
    expect(root.textContent).toContain('权限与交互设置');

    app.dispose();
    root.remove();
  });

  it('enforces generous >=32px hit targets, tactile :active states, and larger readable typography across stylesheets', () => {
    const wbHtml = readFileSync(resolve(__dirname, '../entrypoints/workbench/index.html'), 'utf-8');
    expect(wbHtml).toContain('./ux-polish.css');

    const wbPolish = readFileSync(resolve(__dirname, '../entrypoints/workbench/ux-polish.css'), 'utf-8');
    expect(wbPolish).toContain('min-height: 34px;');
    expect(wbPolish).toContain('.wb-btn:active:not(:disabled)');
    expect(wbPolish).toContain('font-size: 14.5px;');
    expect(wbPolish).toContain('font-size: 15px;');
    expect(wbPolish).toContain('touch-action: manipulation;');

    const spCss = readFileSync(resolve(__dirname, '../entrypoints/sidepanel/style.css'), 'utf-8');
    expect(spCss).toContain('min-height: 34px;');
    expect(spCss).toContain('.gcb-btn:active:not(:disabled)');
    expect(spCss).toContain('font-size: 14px;');

    const actCss = readFileSync(resolve(__dirname, '../entrypoints/activity/style.css'), 'utf-8');
    expect(actCss).toContain('min-height: 34px;');
    expect(actCss).toContain('.btn:active');

    const setupCss = readFileSync(resolve(__dirname, '../entrypoints/setup/style.css'), 'utf-8');
    expect(setupCss).toContain('min-height: 34px;');
    expect(setupCss).toContain('.btn:active:not(:disabled)');
  });

  it('unifies all extension pages (workbench, setup, sidepanel, activity) onto the neutral-light palette', () => {
    const setupCss = readFileSync(resolve(__dirname, '../entrypoints/setup/style.css'), 'utf-8');
    const spCss = readFileSync(resolve(__dirname, '../entrypoints/sidepanel/style.css'), 'utf-8');
    const actCss = readFileSync(resolve(__dirname, '../entrypoints/activity/style.css'), 'utf-8');

    for (const css of [setupCss, spCss, actCss]) {
      expect(css).toContain('#f7f7f8');
      expect(css).toContain('#ffffff');
      expect(css).not.toContain('#0b0d13');
      expect(css).not.toContain('#0f1117');
    }
  });

  it('simplifies setup registration: collapses script details by default, auto-polls on copy, and tucks script below verify once connected', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    const connectedState = makeBaseState({ hostConnected: true });
    const app = mountSetupPageApp(root, {
      detectedExtensionId: 'abcdefghijklmnopabcdefghijklmnop',
      checkConnection: vi.fn(async () => connectedState),
      pickWorkspace: vi.fn(async () => connectedState),
      savePreferences: vi.fn(async () => connectedState),
      openGeminiWeb: vi.fn(async () => undefined),
    });

    // Initially disconnected: script details are collapsed so user sees 1-click actions instead of a code wall
    const details = root.querySelector<HTMLDetailsElement>('[data-testid="script-details"]')!;
    expect(details.open).toBe(false);

    // Clicking copy starts auto-handshake polling indicator
    root.querySelector<HTMLButtonElement>('[data-testid="btn-copy-script"]')!.click();
    expect(root.textContent).toContain('正在自动监听 Host 握手');

    // Once Host connects, verify card moves above script card and script collapses to 1-line ready summary
    app.updateDashboard(connectedState);
    const rightCards = Array.from(root.querySelectorAll('.setup-col:last-child > .panel-card'));
    expect((rightCards[0] as HTMLElement).dataset.testid).toBe('card-live-verify');
    expect((rightCards[1] as HTMLElement).dataset.testid).toBe('card-generated-script');
    expect(rightCards[1]!.textContent).toContain('本地 Host 已注册就绪');

    root.remove();
  });
});
