import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { mountActivityPageApp } from '../entrypoints/activity/ui';
import { mountSetupPageApp } from '../entrypoints/setup/ui';
import { mountSidePanelApp } from '../entrypoints/sidepanel/ui';
import { mountWorkbenchApp } from '../entrypoints/workbench/ui';
import { BridgeDashboardState } from '../src/runtime-messages';
import {
  findNewChatTriggerElement,
  mountConversationNavigationGuard,
} from '../src/inpage/navigation-guard';
import {
  inspectModelPickerWithMenu,
  readModelPickerSnapshot,
  selectModelPickerOption,
} from '../src/adapter/common/model-picker';
import {
  attachImagesToPageComposer,
  dataUrlToFile,
} from '../src/adapter/common/image-uploader';
import {
  IMAGE_ONLY_FALLBACK_PROMPT,
  mountWorkbenchComposerImages,
} from '../src/workbench/composer-images';
import { AutonomousLoopGuard } from '../src/agent/loop-guard';
import { DEFAULT_MAX_ROUNDS } from '../src/agent/turn-gate';
import { buildInitialTaskPrompt } from '../src/protocol/prompt';
import { editUserTurnInPage } from '../src/adapter/common/turn-editor';
import { mountWorkbenchMessageEditor } from '../src/workbench/message-editor-ui';
import { mountWorkbenchModelPicker } from '../src/workbench/model-picker-ui';
import { enhanceUiResponsiveness } from '../src/workbench/responsiveness';
import {
  createBidirectionalNewChatSync,
  navigateModelTabToNewChat,
} from '../src/workbench/session-sync';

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

  it('applies 0ms optimistic active & pending state on segmented controls and mode dropdown before async IPC resolves', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    const controller = makeStubController();
    controller.updatePreferences = vi.fn(() => new Promise<void>(() => undefined));

    const app = enhanceUiResponsiveness(root, mountWorkbenchApp(root, controller));
    app.updateState(makeBaseState());

    // 1. Composer mode dropdown pill updates immediately with pending indicator
    const modeBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-mode-picker-btn"]')!;
    expect(modeBtn.dataset.mode).toBe('edit');
    expect(modeBtn.textContent).toContain('Edit');
    modeBtn.click();
    const agentOpt = document.querySelector<HTMLButtonElement>('[data-testid="wb-mode-opt-agent"]')!;
    expect(agentOpt).not.toBeNull();
    agentOpt.click();

    const updatedModeBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-mode-picker-btn"]')!;
    expect(updatedModeBtn.dataset.mode).toBe('agent');
    expect(updatedModeBtn.textContent).toContain('Agent');
    expect(updatedModeBtn.classList.contains('gcb-ux-pending')).toBe(true);

    // 2. Segmented control buttons (platform switcher) still apply 0ms optimistic active & pending state
    const geminiBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-platform-btn-gemini"]')!;
    const aistudioBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-platform-btn-aistudio"]')!;
    expect(geminiBtn.classList.contains('active')).toBe(true);
    expect(aistudioBtn.classList.contains('active')).toBe(false);
    aistudioBtn.click();
    expect(aistudioBtn.classList.contains('active')).toBe(true);
    expect(geminiBtn.classList.contains('active')).toBe(false);
    expect(aistudioBtn.classList.contains('gcb-ux-pending')).toBe(true);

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

  it('streamlines setup registration: replaces script copy with gcb-setup.exe binding flow and auto-polls on ID copy', () => {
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

    // No script generation box; desktop gcb-setup.exe binding card is shown
    expect(root.querySelector('[data-testid="card-generated-script"]')).toBeNull();
    expect(root.querySelector('[data-testid="card-desktop-bind"]')).not.toBeNull();

    // Clicking copy Extension ID starts auto-handshake polling indicator
    root.querySelector<HTMLButtonElement>('[data-testid="btn-copy-extension-id"]')!.click();
    expect(root.textContent).toContain('正在自动监听本地 Host 握手');

    // Once Host connects, live verification card reflects readiness
    app.updateDashboard(connectedState);
    const rightCards = Array.from(root.querySelectorAll('.setup-col:last-child > .panel-card'));
    expect((rightCards[0] as HTMLElement).dataset.testid).toBe('card-live-verify');
    expect(rightCards[0]!.textContent).toContain('本地 Host 连接与项目授权');

    root.remove();
  });

  it('supports bidirectional New Chat sync helpers: finds native Gemini/AI Studio new-chat buttons and reports isNewChat on leave confirm', () => {
    window.history.replaceState({}, '', '/app/941020e1');
    document.body.innerHTML = '';
    const gcbFake = document.createElement('div');
    gcbFake.setAttribute('data-gcb-ui', 'true');
    const gcbBtn = document.createElement('button');
    gcbBtn.setAttribute('data-test-id', 'new-chat-button');
    gcbFake.appendChild(gcbBtn);

    const realNewChat = document.createElement('button');
    realNewChat.setAttribute('data-test-id', 'new-chat-button');
    realNewChat.setAttribute('aria-label', 'New chat');
    document.body.append(gcbFake, realNewChat);

    // Must ignore GCB UI nodes and pick the real Gemini New Chat trigger
    expect(findNewChatTriggerElement(document, 'gemini')).toBe(realNewChat);

    // Must unwrap custom Angular host wrapper (<side-nav-action-button>) to click inner link/button
    const wrapper = document.createElement('side-nav-action-button');
    wrapper.setAttribute('data-test-id', 'new-chat-button');
    const innerLink = document.createElement('a');
    innerLink.href = '/app';
    innerLink.textContent = 'New chat';
    wrapper.appendChild(innerLink);
    realNewChat.replaceWith(wrapper);
    expect(findNewChatTriggerElement(document, 'gemini')).toBe(innerLink);
    wrapper.replaceWith(realNewChat);

    const confirmedTargets: Array<{ isNewChat?: boolean; targetUrl: string | null }> = [];
    let clickedReal = 0;
    realNewChat.addEventListener('click', () => {
      clickedReal += 1;
    });

    const guard = mountConversationNavigationGuard({
      platform: 'gemini',
      onConfirmLeave(target) {
        confirmedTargets.push({ isNewChat: target.isNewChat, targetUrl: target.targetUrl });
      },
    });
    guard.updateState({
      active: true,
      conversationKey: 'conv:941020e1',
      projectName: 'open-foundry',
      round: 5,
    });

    // Clicking Gemini New Chat while guarded opens modal
    realNewChat.click();
    expect(guard.isPromptOpen()).toBe(true);
    expect(clickedReal).toBe(0);

    // Confirming leave notifies onConfirmLeave with isNewChat=true AND replays click
    const host = document.getElementById('gcb-inpage-nav-guard-host')!;
    host.shadowRoot!.querySelector<HTMLButtonElement>('[data-testid="gcb-nav-guard-confirm"]')!.click();
    expect(confirmedTargets).toEqual([{ isNewChat: true, targetUrl: null }]);
    expect(clickedReal).toBe(1);

    guard.dispose();
    document.body.innerHTML = '';
  });

  it('synchronizes New Chat bidirectionally between Workbench and Gemini/AI Studio (both direct route change and nav-guard confirm)', async () => {
    const resetWorkbenchSession = vi.fn(async () => makeBaseState({ checkpoint: null }));
    const navigateTab = vi.fn(async () => 'spa');
    const onStateUpdated = vi.fn();

    const sync = createBidirectionalNewChatSync({
      resetWorkbenchSession,
      navigateTab,
      onStateUpdated,
    });

    const boundCheckpoint = {
      sessionId: 'sess-1',
      platform: 'gemini' as const,
      state: 'COMPLETED' as const,
      round: 5,
      projectName: 'open-foundry',
      binding: {
        tabId: 10,
        documentId: 'doc-1',
        conversationKey: 'conv:941020e1',
        workspaceId: 'ws-1',
        route: '/app/941020e1',
      },
      modifiedFiles: [],
      testStatus: 'not_run' as const,
      recentSummary: 'done',
      logs: [],
    } as unknown as BridgeDashboardState['checkpoint'];

    // Seed active bound conversation
    sync.observeState(
      makeBaseState({
        activeTabGemini: {
          tabId: 10,
          platform: 'gemini',
          conversationKey: 'conv:941020e1',
          documentId: 'doc-1',
          generating: false,
          hasDraft: false,
        },
        checkpoint: boundCheckpoint,
      }),
    );

    // 1. Workbench "+ 新建" -> resets Workbench AND navigates Gemini tab 10 to New Chat
    await sync.resetBothSides();
    expect(resetWorkbenchSession).toHaveBeenCalledTimes(1);
    expect(navigateTab).toHaveBeenCalledWith(10, 'gemini');

    // 2. Left Gemini transitions from conv:941020e1 -> conv:new while Workbench still shows old checkpoint
    sync.observeState(
      makeBaseState({
        activeTabGemini: {
          tabId: 10,
          platform: 'gemini',
          conversationKey: 'conv:941020e1',
          documentId: 'doc-1',
          generating: false,
          hasDraft: false,
        },
        checkpoint: boundCheckpoint,
      }),
    );
    sync.observeState(
      makeBaseState({
        activeTabGemini: {
          tabId: 10,
          platform: 'gemini',
          conversationKey: 'conv:new',
          documentId: 'doc-1',
          generating: false,
          hasDraft: false,
        },
        checkpoint: boundCheckpoint,
      }),
    );
    await vi.waitFor(() => {
      expect(resetWorkbenchSession).toHaveBeenCalledTimes(2);
    });

    // 3. Left Gemini confirms navigation-guard leave dialog for New Chat -> resets Workbench immediately
    sync.handleContentMessage(
      { channel: 'gcb:nav-guard-confirmed', targetUrl: null, isNewChat: true },
      10,
    );
    await vi.waitFor(() => {
      expect(resetWorkbenchSession).toHaveBeenCalledTimes(3);
    });

    // 4. navigateModelTabToNewChat uses SPA click first and falls back to tab URL update if needed
    const updateTabUrl = vi.fn(async () => undefined);
    const spaMethod = await navigateModelTabToNewChat(10, 'gemini', {
      sendNavigateNewChat: vi.fn(async () => ({ ok: true, method: 'spa' as const })),
      updateTabUrl,
    });
    expect(spaMethod).toBe('spa');
    expect(updateTabUrl).not.toHaveBeenCalled();

    const reloadMethod = await navigateModelTabToNewChat(10, 'aistudio', {
      sendNavigateNewChat: vi.fn(async () => ({ ok: true, method: 'reload' as const })),
      updateTabUrl,
    });
    expect(reloadMethod).toBe('reload');
    expect(updateTabUrl).toHaveBeenCalledWith(10, 'https://aistudio.google.com/prompts/new_chat');
  });

  it('reads & switches Gemini native model picker and keeps Workbench composer model selector synchronized', async () => {
    // 1. Adapter DOM test: realistic Gemini model switcher button + CDK overlay menu
    document.body.innerHTML = '';
    const switcher = document.createElement('bard-mode-switcher');
    const trigger = document.createElement('button');
    trigger.setAttribute('aria-haspopup', 'menu');
    const labelSpan = document.createElement('span');
    labelSpan.textContent = 'Neon High';
    const iconEl = document.createElement('mat-icon');
    iconEl.textContent = 'keyboard_arrow_down';
    trigger.append(labelSpan, iconEl);
    switcher.appendChild(trigger);
    document.body.appendChild(switcher);

    const overlay = document.createElement('div');
    overlay.className = 'cdk-overlay-container';
    document.body.appendChild(overlay);

    let sawStealthStyleDuringOpen = false;
    trigger.addEventListener('click', () => {
      if (overlay.childElementCount > 0) {
        overlay.innerHTML = '';
        return;
      }
      sawStealthStyleDuringOpen = Boolean(document.getElementById('gcb-stealth-model-overlay-style'));
      const content = document.createElement('div');
      content.className = 'mat-mdc-menu-content';
      for (const m of [
        { name: 'Auto', desc: 'Adapts to your needs', short: 'Auto' },
        { name: 'Deeper analysis', desc: '4 Neon', short: 'Neon High' },
      ]) {
        const opt = document.createElement('button');
        opt.className = 'mat-mdc-menu-item';
        const t = document.createElement('span');
        t.className = 'gds-label-l';
        t.textContent = m.name;
        const d = document.createElement('span');
        d.className = 'gds-body-s';
        d.textContent = m.desc;
        opt.append(t, d);
        if (labelSpan.textContent === m.short) {
          const chk = document.createElement('mat-icon');
          chk.textContent = 'check';
          opt.appendChild(chk);
        }
        opt.addEventListener('click', () => {
          labelSpan.textContent = m.short;
          overlay.innerHTML = '';
        });
        content.appendChild(opt);
      }
      // Submenu trigger with role="menuitem" (must NOT hide sibling .mat-mdc-menu-item buttons!)
      const subBtn = document.createElement('button');
      subBtn.setAttribute('role', 'menuitem');
      subBtn.setAttribute('aria-haspopup', 'menu');
      subBtn.className = 'mat-mdc-menu-item mat-mdc-menu-item-submenu-trigger';
      subBtn.textContent = 'Thinking level';
      content.appendChild(subBtn);
      overlay.appendChild(content);
    });

    const initialSnap = readModelPickerSnapshot(document, 'gemini');
    expect(initialSnap.currentLabel).toBe('Neon High');

    const inspected = await inspectModelPickerWithMenu(document, 'gemini');
    expect(sawStealthStyleDuringOpen).toBe(true);
    expect(document.getElementById('gcb-stealth-model-overlay-style')).toBeNull();
    expect(inspected.options.map((o) => o.label)).toEqual(['Auto', 'Deeper analysis']);

    const switched = await selectModelPickerOption(document, 'gemini', 'Auto');
    expect(switched.currentLabel).toBe('Auto');
    expect(labelSpan.textContent).toBe('Auto');

    // 2. Workbench composer model picker widget test
    document.body.innerHTML = '';
    const root = document.createElement('div');
    document.body.appendChild(root);
    const controller = makeStubController();
    const wb = mountWorkbenchApp(root, controller);
    wb.updateState(makeBaseState());

    const selectModel = vi.fn(async (label: string) => ({
      currentLabel: label,
      options: [
        { label: 'Fast', selected: label === 'Fast' },
        { label: 'Neon High', selected: label === 'Neon High' },
      ],
    }));
    const pickerUi = mountWorkbenchModelPicker(root, {
      fetchModelPicker: vi.fn(async () => ({
        currentLabel: 'Neon High',
        options: [
          { label: 'Fast', description: 'Answers quickly', selected: false },
          { label: 'Neon High', description: 'Advanced reasoning', selected: true },
        ],
      })),
      selectModel,
    });

    // Left -> Right update
    pickerUi.updateSnapshot({ currentLabel: 'Neon High', options: [] });
    const btn = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-model-btn"]')!;
    expect(btn.textContent).toContain('Neon High');

    // Clicking opens menu & loads options; choosing 'Fast' updates label immediately and syncs to left
    btn.click();
    await vi.waitFor(() => {
      expect(document.querySelectorAll('[data-testid="wb-composer-model-option"]').length).toBe(2);
    });
    const fastOpt = Array.from(
      document.querySelectorAll<HTMLButtonElement>('[data-testid="wb-composer-model-option"]'),
    ).find((el) => el.textContent?.includes('Fast'))!;
    fastOpt.click();

    expect(btn.textContent).toContain('Fast');
    expect(selectModel).toHaveBeenCalledWith('Fast');

    // 3. Flatter composer button CSS rules present
    const wbPolish = readFileSync(resolve(__dirname, '../entrypoints/workbench/ux-polish.css'), 'utf-8');
    expect(wbPolish).toContain('.wb-composer-bar .wb-btn');
    expect(wbPolish).toContain('min-height: 24px;');
    expect(wbPolish).toContain('.wb-composer-bar .wb-mode-btn');
    expect(wbPolish).toContain('min-height: 20px;');

    pickerUi.dispose();
    root.remove();
  });

  it('supports image attachments in Workbench composer (preview strip, remove, image-only submit, bubble display) and uploads them to Gemini page composer', async () => {
    const TINY_PNG_DATA_URL =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

    // 1. Adapter image uploader: paste primary path
    document.body.innerHTML = '';
    const rich = document.createElement('rich-textarea');
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    editor.setAttribute('role', 'textbox');
    rich.appendChild(editor);
    document.body.appendChild(rich);

    let pastedFileCount = 0;
    editor.addEventListener('paste', (ev: Event) => {
      const cd = (ev as ClipboardEvent).clipboardData;
      pastedFileCount = cd?.files?.length ?? 0;
      ev.preventDefault();
      const preview = document.createElement('uploader-file-preview');
      document.body.appendChild(preview);
    });

    const sampleAttachment = {
      id: 'img-1',
      name: 'ui-bug.png',
      mimeType: 'image/png',
      dataUrl: TINY_PNG_DATA_URL,
    };
    const decoded = dataUrlToFile(sampleAttachment);
    expect(decoded.name).toBe('ui-bug.png');
    expect(decoded.type).toBe('image/png');
    expect(decoded.size).toBeGreaterThan(0);

    const pasteRes = await attachImagesToPageComposer(document, 'gemini', [sampleAttachment]);
    expect(pasteRes).toMatchObject({
      attachedCount: 1,
      method: 'paste',
      previewCount: 1,
      previewDelta: 1,
    });
    expect(pastedFileCount).toBe(1);

    // 2. Workbench composer images UI: add, preview strip, remove, image-only submit, bubble thumbnails
    document.body.innerHTML = '';
    const root = document.createElement('div');
    document.body.appendChild(root);
    const controller = makeStubController();
    const wb = mountWorkbenchApp(root, controller);
    wb.updateState(makeBaseState());

    // Insert a decoy .wb-composer-left (like the confirmation card) BEFORE .wb-composer
    const decoyCard = document.createElement('div');
    decoyCard.className = 'wb-composer-left';
    decoyCard.dataset.testid = 'decoy-confirm-bar';
    root.prepend(decoyCard);

    const imgHandle = mountWorkbenchComposerImages(root);
    // Attachments are opened from the composer "+" menu; no standalone toolbar button is injected
    expect(root.querySelector('[data-testid="wb-composer-add-image"]')).toBeNull();
    expect(typeof imgHandle.openFilePicker).toBe('function');

    const addedCount = await imgHandle.addFiles([decoded]);
    expect(addedCount).toBe(1);
    expect(decoyCard.querySelector('[data-testid="wb-composer-image-strip"]')).toBeNull();
    expect(root.querySelector('.wb-composer [data-testid="wb-composer-image-strip"]')).not.toBeNull();
    expect(root.querySelectorAll('[data-testid="wb-composer-img-chip"]').length).toBe(1);
    const thumb = root.querySelector<HTMLImageElement>('.wb-composer-img-thumb')!;
    expect(thumb.src).toContain('data:image/png;base64,');

    // Removing image clears strip
    root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-img-remove"]')!.click();
    expect(imgHandle.getImages().length).toBe(0);
    expect(root.querySelector('[data-testid="wb-composer-image-strip"]')).toBeNull();

    // Add again and submit with empty text -> auto-populates fallback prompt so ui.ts submits
    await imgHandle.addFiles([decoded]);
    const textarea = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!;
    textarea.value = '';
    root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-submit"]')!.click();

    await vi.waitFor(() => {
      expect(controller.startTask).toHaveBeenCalledWith(IMAGE_ONLY_FALLBACK_PROMPT);
    });

    // Consuming images records them for matching user bubble thumbnails
    const consumed = imgHandle.consumeImagesForSubmit(IMAGE_ONLY_FALLBACK_PROMPT);
    expect(consumed.length).toBe(1);
    expect(imgHandle.getImages().length).toBe(0);

    const bubble = document.createElement('div');
    bubble.className = 'wb-user-bubble';
    const content = document.createElement('div');
    content.className = 'wb-user-bubble-content';
    content.textContent = IMAGE_ONLY_FALLBACK_PROMPT;
    bubble.appendChild(content);
    root.appendChild(bubble);

    await vi.waitFor(() => {
      expect(bubble.querySelectorAll('[data-testid="wb-user-bubble-images"] img').length).toBe(1);
    });

    imgHandle.dispose();
    root.remove();
  });

  it('supports editing historical user messages from the pencil icon to re-execute from that turn', async () => {
    // 1. Adapter DOM test: Gemini user-query with wrapped GCB prompt + Edit button -> textarea -> Update
    document.body.innerHTML = '';
    const turn1 = document.createElement('user-query');
    const wrappedInitial = '你是当前用户授权本地项目「demo」\n【用户任务】\n检查登录接口';
    const textDiv = document.createElement('div');
    textDiv.textContent = wrappedInitial;
    const editBtn = document.createElement('button');
    editBtn.setAttribute('aria-label', 'Edit prompt');
    turn1.append(textDiv, editBtn);
    document.body.appendChild(turn1);

    let submittedUpdatedText = '';
    editBtn.addEventListener('click', () => {
      const ta = document.createElement('textarea');
      ta.value = wrappedInitial;
      const updateBtn = document.createElement('button');
      updateBtn.textContent = 'Update';
      updateBtn.addEventListener('click', () => {
        submittedUpdatedText = ta.value;
      });
      turn1.append(ta, updateBtn);
    });

    const editRes = await editUserTurnInPage(document, 'gemini', {
      originalText: '检查登录接口',
      newText: '检查登录和注册接口',
      userTurnIndex: 0,
    });
    expect(editRes).toMatchObject({ method: 'native-edit', baselineAssistantCount: 0 });
    // Preserves the GCB/1 wrapper while replacing only the user prompt text
    expect(submittedUpdatedText).toContain('你是当前用户授权本地项目「demo」');
    expect(submittedUpdatedText).toContain('检查登录和注册接口');
    expect(submittedUpdatedText).not.toContain('检查登录接口');

    // 2. Workbench UI test: pencil button in .wb-msg-actions.user opens inline editor & triggers rerunFromMessage
    document.body.innerHTML = '';
    const root = document.createElement('div');
    document.body.appendChild(root);

    const msgWrap = document.createElement('div');
    msgWrap.className = 'wb-msg wb-msg-user';
    const bubble = document.createElement('div');
    bubble.className = 'wb-user-bubble';
    const content = document.createElement('div');
    content.className = 'wb-user-bubble-content';
    content.textContent = '检查登录接口';
    bubble.appendChild(content);
    const actions = document.createElement('div');
    actions.className = 'wb-msg-actions user';
    msgWrap.append(bubble, actions);
    root.appendChild(msgWrap);

    const rerunFromMessage = vi.fn(async () => undefined);
    const editorUi = mountWorkbenchMessageEditor(root, { rerunFromMessage });

    const pencilBtn = actions.querySelector<HTMLButtonElement>('[data-testid="wb-user-msg-edit"]')!;
    expect(pencilBtn).not.toBeNull();
    pencilBtn.click();

    const ta = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-inline-edit-textarea"]')!;
    expect(ta).not.toBeNull();
    expect(ta.value).toBe('检查登录接口');

    ta.value = '检查登录和注册接口';
    ta.dispatchEvent(new Event('input'));
    root.querySelector<HTMLButtonElement>('[data-testid="wb-inline-edit-submit"]')!.click();

    await vi.waitFor(() => {
      expect(rerunFromMessage).toHaveBeenCalledWith({
        originalText: '检查登录接口',
        newText: '检查登录和注册接口',
        userTurnIndex: 0,
      });
    });

    editorUi.dispose();
    root.remove();
  });

  it('provides planning & convergence discipline in initial prompt and emits non-blocking loop-guard nudges without pausing novel exploration', () => {
    const prompt = buildInitialTaskPrompt({
      session: 's1',
      request: 'r1',
      round: 1,
      projectName: 'demo',
      os: 'win32',
      userTask: '实现复杂跨模块功能',
    });
    expect(prompt).toContain('[执行纪律]');
    expect(prompt).toContain('直接高密度行动');
    expect(prompt).toContain('工具轮极简静默');
    expect(DEFAULT_MAX_ROUNDS).toBe(0);

    // Continuous non-repeating exploration NEVER pauses (even beyond 18 or 24 rounds),
    // emitting periodic soft convergence nudges without an auto-pause countdown.
    const guard = new AutonomousLoopGuard(3, 3, 6, 2, 12);
    let nudges = 0;
    for (let i = 1; i <= 25; i += 1) {
      const verdict = guard.recordToolBatch(
        [{ id: `c${i}`, name: 'read_files', args: { files: [{ path: `src/f${i}.ts` }] } }],
        false,
        [],
        { readOnlyContext: false },
      );
      expect(verdict.tripped).toBe(false);
      if (verdict.nudgeMessage) {
        nudges += 1;
        expect(verdict.nudgeMessage).toContain('[系统节奏提醒]');
        expect(verdict.nudgeMessage).not.toContain('距自动暂停');
      }
    }
    expect(nudges).toBe(2); // rounds 12 & 24
  });

  it('updates Activity detail pane locally without rebuilding timeline list or resetting scrollTop', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    const logs = Array.from({ length: 12 }, (_, idx) => ({
      id: `log-${idx + 1}`,
      timestampMs: 1700000000000 + idx * 1000,
      round: idx + 1,
      kind: 'protocol' as const,
      summary: `已提交第 ${idx + 1} 轮消息`,
    }));

    const state = makeBaseState({
      checkpoint: {
        sessionId: 'sess-act',
        platform: 'gemini',
        state: 'COMPLETED',
        round: 12,
        maxRounds: 50,
        projectName: 'gemini-coding-bridge',
        binding: {
          tabId: 10,
          documentId: 'doc-1',
          conversationKey: 'conv:abc12345',
          workspaceId: 'ws-1',
        },
        modifiedFiles: [],
        testStatus: 'not_run',
        recentSummary: 'done',
        logs,
      } as unknown as BridgeDashboardState['checkpoint'],
    });

    const app = mountActivityPageApp(root, {
      refreshState: vi.fn(async () => state),
      exportHostLogs: vi.fn(async () => '[]'),
    });
    app.updateState(state);

    const listEl = root.querySelector<HTMLElement>('[data-testid="activity-timeline-list"]')!;
    const item0Before = root.querySelector<HTMLButtonElement>('[data-testid="timeline-item-0"]')!;
    const item5Before = root.querySelector<HTMLButtonElement>('[data-testid="timeline-item-5"]')!;
    listEl.scrollTop = 240;

    // Clicking item 5 must NOT rebuild list DOM or reset scrollTop
    item5Before.click();
    expect(root.querySelector('[data-testid="activity-timeline-list"]')).toBe(listEl);
    expect(root.querySelector('[data-testid="timeline-item-0"]')).toBe(item0Before);
    expect(root.querySelector('[data-testid="timeline-item-5"]')).toBe(item5Before);
    expect(listEl.scrollTop).toBe(240);
    expect(item5Before.classList.contains('selected')).toBe(true);
    expect(item0Before.classList.contains('selected')).toBe(false);
    expect(root.querySelector('[data-testid="activity-detail-pane"]')?.textContent).toContain('第 7 轮');

    // Switching detail tab also keeps list DOM & scrollTop intact
    root.querySelector<HTMLButtonElement>('[data-testid="detail-tab-raw"]')!.click();
    expect(root.querySelector('[data-testid="timeline-item-5"]')).toBe(item5Before);
    expect(listEl.scrollTop).toBe(240);

    root.remove();
  });

  it('keeps workbench header bars compact (38px) with flatter 26px topbar buttons, pills, and inspector tabs', () => {
    const wbPolish = readFileSync(resolve(__dirname, '../entrypoints/workbench/ux-polish.css'), 'utf-8');
    expect(wbPolish).toContain(`.wb-brand-bar,
.wb-topbar,
.wb-right-tabs {
  height: 38px;
}`);
    expect(wbPolish).toContain(`.wb-topbar .wb-btn {
  min-height: 24px;
  height: 26px;`);
    expect(wbPolish).toContain(`.wb-topbar .wb-pill,
.wb-topbar .wb-pill.clickable {
  min-height: 24px;
  height: 26px;`);
    expect(wbPolish).toContain(`.wb-rtab {
  min-height: 24px;
  height: 26px;`);
  });
});
