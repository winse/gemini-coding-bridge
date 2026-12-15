import { describe, expect, it, vi } from 'vitest';
import { isTrustedExtensionUiSender } from '../entrypoints/background';
import { mountSetupPageApp } from '../entrypoints/setup/ui';
import { mountSidePanelApp } from '../entrypoints/sidepanel/ui';
import { buildInitialTaskPrompt } from '../src/protocol/prompt';
import { BridgeDashboardState } from '../src/runtime-messages';
import {
  buildDirectHostCliCommand,
  buildManifestPreviewJson,
  buildPowerShellSetupScript,
  DEFAULT_WINDOWS_EXE_PATH,
  DEFAULT_WINDOWS_INSTALL_DIR,
  isValidChromeExtensionId,
  NATIVE_HOST_ID,
  parseAllowedCommandSignatures,
  SetupFormModel,
  validateSetupForm,
} from '../src/setup/generator';

const VALID_EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';

function makeForm(overrides: Partial<SetupFormModel> = {}): SetupFormModel {
  return {
    extensionId: VALID_EXT_ID,
    hostExeSourcePath: DEFAULT_WINDOWS_EXE_PATH,
    installDir: DEFAULT_WINDOWS_INSTALL_DIR,
    initialWorkspacePath: 'D:\\workspace\\demo-service',
    mode: 'edit',
    autoSend: false,
    agentAllowedCommandsText: 'git status --short\nmvn.cmd test',
    cloudConsent: true,
    ...overrides,
  };
}

function makeDashboardState(
  overrides: Partial<BridgeDashboardState> = {},
): BridgeDashboardState {
  return {
    hostConnected: true,
    hostError: null,
    hostInfo: {
      hostName: NATIVE_HOST_ID,
      hostVersion: '0.2.2',
      protocolVersion: 1,
      os: 'windows',
      arch: 'x86_64',
      maxFrameBytes: 972800,
      capabilities: ['fs', 'jobs', 'git'],
      privilegeNotice: 'Commands execute with current OS user privileges',
    },
    workspaces: [
      {
        workspaceId: 'ws_demo',
        name: 'order-service',
        displayHint: 'D:\\workspace\\order-service',
        allowSendToGemini: true,
        allowSubdirectoryDispatch: true,
        lastUsedAtMs: 1700000000000,
      },
    ],
    dockAgentStatus: {
      antigravity: true,
      cursor: true,
      codex: false,
      claude: false,
      skillInstalled: true,
      skillPath: 'C:\\Users\\demo\\.agents\\skills\\gcb-dock\\SKILL.md',
      chromeUserDataDir: null,
      chromeProfileDirectory: null,
      daemonOnline: true,
      daemonPort: 17890,
      extensionConnected: true,
    },
    preferences: {
      mode: 'edit',
      autoSend: false,
      selectedWorkspaceId: 'ws_demo',
      agentAllowedCommands: ['git status --short'],
      bootstrapIncludeTree: true,
      bootstrapIncludeGitStatus: true,
      bootstrapIncludeProjectInstructions: true,
      bootstrapIncludeMcpTools: true,
      dockEnabled: true,
      dockDefaultPlatform: 'gemini',
      dockMaxConcurrentSlots: 3,
      dockAutoApproveSafeEdits: false,
    },
    activeTabGemini: null,
    checkpoint: null,
    ...overrides,
  };
}

describe('Setup Utilities: Validation & Legacy Script Generator', () => {
  it('enforces strict 32-character lowercase [a-p] Chrome Extension ID and forbids wildcards', () => {
    expect(isValidChromeExtensionId(VALID_EXT_ID)).toBe(true);
    expect(isValidChromeExtensionId(`  ${VALID_EXT_ID}  `)).toBe(true);
    expect(isValidChromeExtensionId('*')).toBe(false);
    expect(isValidChromeExtensionId('abcdefghijklmnopabcdefghijklmno*')).toBe(false);
    expect(isValidChromeExtensionId('ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP')).toBe(false);
    expect(isValidChromeExtensionId('abcdefghijklmnopabcdefghijklmnoq')).toBe(false);
    expect(isValidChromeExtensionId('abc')).toBe(false);
  });

  it('validates all required setup fields including cloud transfer consent', () => {
    expect(validateSetupForm(makeForm()).valid).toBe(true);

    const badId = validateSetupForm(makeForm({ extensionId: 'bad-id-*' }));
    expect(badId.valid).toBe(false);
    expect(badId.extensionIdValid).toBe(false);

    const emptyPath = validateSetupForm(makeForm({ hostExeSourcePath: '   ' }));
    expect(emptyPath.valid).toBe(false);
    expect(emptyPath.hostPathValid).toBe(false);

    const noConsent = validateSetupForm(makeForm({ cloudConsent: false }));
    expect(noConsent.valid).toBe(false);
    expect(noConsent.consentValid).toBe(false);
  });

  it('generates safe PowerShell script, direct CLI command, and manifest JSON without wildcard origins', () => {
    const form = makeForm({
      initialWorkspacePath: "D:\\work\\bob's-project",
    });

    const ps1 = buildPowerShellSetupScript(form);
    expect(ps1).toContain(`$env:LOCALAPPDATA + '\\GeminiCodingBridge'`);
    expect(ps1).toContain(`'--extension-id' '${VALID_EXT_ID}'`);
    expect(ps1).toContain(`'--workspace' 'D:\\work\\bob''s-project'`);
    expect(ps1).toContain(`'doctor'`);

    const cli = buildDirectHostCliCommand(form);
    expect(cli).toContain(`register --extension-id ${VALID_EXT_ID}`);
    expect(cli).toContain(`--workspace "D:\\work\\bob's-project"`);

    const manifest = JSON.parse(buildManifestPreviewJson(form)) as {
      name: string;
      type: string;
      allowed_origins: string[];
    };
    expect(manifest.name).toBe(NATIVE_HOST_ID);
    expect(manifest.type).toBe('stdio');
    expect(manifest.allowed_origins).toEqual([`chrome-extension://${VALID_EXT_ID}/`]);
  });

  it('parses newline and comma separated command signatures cleanly', () => {
    expect(parseAllowedCommandSignatures(' git status --short \n mvn.cmd test , cargo test ')).toEqual([
      'git status --short',
      'mvn.cmd test',
      'cargo test',
    ]);
  });
});

describe('Background Sender Guard: isTrustedExtensionUiSender', () => {
  it('allows sidepanel.html and setup.html under chrome-extension://<id>/ and blocks webpage content scripts', () => {
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { id: VALID_EXT_ID },
    };

    expect(
      isTrustedExtensionUiSender({
        id: VALID_EXT_ID,
        url: `chrome-extension://${VALID_EXT_ID}/setup.html`,
        tab: { id: 10 } as chrome.tabs.Tab,
      }),
    ).toBe(true);

    expect(
      isTrustedExtensionUiSender({
        id: VALID_EXT_ID,
        url: `chrome-extension://${VALID_EXT_ID}/sidepanel.html`,
      }),
    ).toBe(true);

    expect(
      isTrustedExtensionUiSender({
        id: VALID_EXT_ID,
        url: 'https://gemini.google.com/app/123',
        tab: { id: 11 } as chrome.tabs.Tab,
      }),
    ).toBe(false);

    expect(
      isTrustedExtensionUiSender({
        id: 'pppppppppppppppppppppppppppppppp',
        url: 'chrome-extension://pppppppppppppppppppppppppppppppp/setup.html',
      }),
    ).toBe(false);
  });
});

describe('Organized 4-Section Setup Control Center UI', () => {
  it('renders Host binding, First-Session (Round-1) bootstrap anatomy, Authorized Directories controls, and GCB Dock config', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    let savedPatch: unknown = null;
    let installedDockArgs: unknown = null;
    let compactWindowUrl: string | undefined;
    let toggledSubdirArgs: [string, boolean] | null = null;
    let mockState = makeDashboardState();
    const checkConnection = vi.fn(async () => mockState);

    mountSetupPageApp(root, {
      detectedExtensionId: VALID_EXT_ID,
      checkConnection,
      pickWorkspace: checkConnection,
      updateWorkspaceOptions: vi.fn(async (wsId, allowSub) => {
        toggledSubdirArgs = [wsId, allowSub];
        mockState = makeDashboardState({
          workspaces: [
            {
              ...mockState.workspaces[0]!,
              allowSubdirectoryDispatch: allowSub,
            },
          ],
        });
        return mockState;
      }),
      installDockAgent: vi.fn(async (params) => {
        installedDockArgs = params;
        return mockState;
      }),
      async savePreferences(patch) {
        savedPatch = patch;
        return checkConnection();
      },
      openGeminiWeb: vi.fn(async () => undefined),
      openCompactGeminiWindow: vi.fn(async (u) => { compactWindowUrl = u; }),
    });

    expect(root.querySelector('[data-testid="card-generated-script"]')).toBeNull();
    expect(root.querySelector('[data-testid="generated-code-box"]')).toBeNull();
    expect(root.querySelector('[data-testid="card-desktop-bind"]')).not.toBeNull();
    expect(root.querySelector('[data-testid="first-session-anatomy"]')).not.toBeNull();
    expect(root.querySelector('[data-testid="card-dock-setup"]')).not.toBeNull();
    const keepAliveCard = root.querySelector('[data-testid="card-browser-keepalive"]');
    expect(keepAliveCard).not.toBeNull();
    expect(keepAliveCard!.textContent).toContain('chrome://settings/performance');
    expect(keepAliveCard!.textContent).toContain('edge://settings/system');
    expect(keepAliveCard!.textContent).toContain('Window Occlusion');
    root.querySelector<HTMLButtonElement>('[data-testid="btn-open-compact-gemini-window"]')!.click();
    await vi.waitFor(() => {
      expect(compactWindowUrl).toBe('https://gemini.google.com/app');
    });
    expect(root.textContent).toContain('gcb-setup.exe');
    expect(root.textContent).toContain('第一次会话（Round 1）启动内容');

    expect(root.textContent).toContain('✓ 1. 复制扩展 ID');
    expect(root.textContent).toContain('○ 2. gcb-setup.exe 绑定握手');
    expect(root.textContent).toContain('○ 3. 项目已授权');

    root.querySelector<HTMLButtonElement>('[data-testid="mode-option-agent"]')!.click();
    expect(root.querySelector('[data-testid="input-agent-commands"]')).not.toBeNull();

    expect(
      root.querySelector<HTMLButtonElement>('[data-testid="btn-verify-handshake"]')!.disabled,
    ).toBe(false);
    expect(
      root.querySelector<HTMLButtonElement>('[data-testid="btn-setup-pick-workspace"]')!.disabled,
    ).toBe(true);
    expect(
      root.querySelector<HTMLButtonElement>('[data-testid="btn-save-preferences"]')!.disabled,
    ).toBe(true);
    expect(
      root.querySelector<HTMLButtonElement>('[data-testid="btn-save-and-open-gemini"]')!.disabled,
    ).toBe(true);

    // Complete Host handshake
    root.querySelector<HTMLButtonElement>('[data-testid="btn-verify-handshake"]')!.click();
    await vi.waitFor(() => {
      expect(root.textContent).toContain('✓ 2. gcb-setup.exe 绑定握手');
      expect(root.textContent).toContain('✓ 3. 项目已授权');
      expect(root.textContent).toContain('order-service');
      expect(root.textContent).toContain('子目录自动收窄 ✓');
    });

    // Toggle Round-1 Git status and persistent Rule 3.1 off and save preferences
    const gitBootstrapChk = root.querySelector<HTMLInputElement>(
      '[data-testid="check-bootstrap-git"]',
    )!;
    expect(gitBootstrapChk.checked).toBe(true);
    gitBootstrapChk.click();

    const lessonRuleChk = root.querySelector<HTMLInputElement>(
      '[data-testid="check-bootstrap-lesson-discipline"]',
    )!;
    expect(lessonRuleChk.checked).toBe(true);
    lessonRuleChk.click();

    root.querySelector<HTMLButtonElement>('[data-testid="btn-save-preferences"]')!.click();
    await vi.waitFor(() => {
      expect(savedPatch).toMatchObject({
        mode: 'agent',
        autoSend: false,
        bootstrapIncludeTree: true,
        bootstrapIncludeGitStatus: false,
        bootstrapIncludeProjectInstructions: true,
        bootstrapIncludeGlobalLessons: true,
        bootstrapIncludeLessonDisciplineRule: false,
        bootstrapIncludeMcpTools: true,
      });
      expect(root.textContent).toContain('已保存首轮注入与默认策略');
    });

    // Toggle workspace subdirectory narrowing directly from Setup UI
    root.querySelector<HTMLButtonElement>('[data-testid="btn-toggle-subdir-ws_demo"]')!.click();
    await vi.waitFor(() => {
      expect(toggledSubdirArgs).toEqual(['ws_demo', false]);
      expect(root.textContent).toContain('仅精确根目录');
    });

    // Configure Multi-Account Chrome User Data Dir & 1-click install Dock agents
    const chromeDirIn = root.querySelector<HTMLInputElement>(
      '[data-testid="input-dock-chrome-data-dir"]',
    )!;
    chromeDirIn.value = 'D:\\chrome-gemini-acct2';
    chromeDirIn.dispatchEvent(new Event('input'));

    const chromeProfIn = root.querySelector<HTMLInputElement>(
      '[data-testid="input-dock-chrome-profile"]',
    )!;
    chromeProfIn.value = 'Profile 2';
    chromeProfIn.dispatchEvent(new Event('input'));

    root.querySelector<HTMLButtonElement>('[data-testid="btn-install-dock-agents"]')!.click();
    await vi.waitFor(() => {
      expect(installedDockArgs).toEqual({
        target: 'antigravity,cursor,codex,claude',
        chromeUserDataDir: 'D:\\chrome-gemini-acct2',
        chromeProfileDirectory: 'Profile 2',
      });
    });

    root.remove();
  });

  it('respects Round-1 bootstrapOptions toggles inside buildInitialTaskPrompt', () => {
    const sampleBootstrap = {
      languages: ['Rust (Cargo)', 'TypeScript'],
      scripts: ['test', 'build'],
      tree: ['src/', 'Cargo.toml'],
      git: { branch: 'main', status: [' M src/lib.rs'] },
      instructions: { path: 'AGENTS.md', content: 'Always run cargo test.' },
    };

    const fullPrompt = buildInitialTaskPrompt({
      session: 's1',
      request: 'r1',
      round: 1,
      projectName: 'demo',
      os: 'windows',
      userTask: 'Fix bug',
      bootstrap: sampleBootstrap,
    });
    expect(fullPrompt).toContain('技术栈: Rust (Cargo), TypeScript');
    expect(fullPrompt).toContain('Git: 分支=main');
    expect(fullPrompt).toContain('[项目规范 AGENTS.md]');

    const minimalPrompt = buildInitialTaskPrompt({
      session: 's1',
      request: 'r1',
      round: 1,
      projectName: 'demo',
      os: 'windows',
      userTask: 'Fix bug',
      bootstrap: sampleBootstrap,
      bootstrapOptions: {
        includeTree: false,
        includeGitStatus: false,
        includeProjectInstructions: false,
        includeLessonDisciplineRule: false,
        includeMcpTools: false,
      },
    });
    expect(minimalPrompt).not.toContain('技术栈:');
    expect(minimalPrompt).not.toContain('Git: 分支=main');
    expect(minimalPrompt).not.toContain('[项目规范 AGENTS.md]');
    expect(minimalPrompt).not.toContain('- 经验沉淀：');
  });

  it('locks downstream steps progressively when extension ID is invalid or workspace is missing', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    const connectedNoWorkspace = makeDashboardState({ workspaces: [] });
    const connectedWithWorkspace = makeDashboardState();
    const pickWorkspace = vi.fn(async () => connectedWithWorkspace);

    mountSetupPageApp(root, {
      detectedExtensionId: 'not-a-valid-id',
      checkConnection: vi.fn(async () => connectedNoWorkspace),
      pickWorkspace,
      savePreferences: vi.fn(async () => connectedWithWorkspace),
      openGeminiWeb: vi.fn(async () => undefined),
    });
    expect(
      root.querySelector<HTMLButtonElement>('[data-testid="btn-verify-handshake"]')!.disabled,
    ).toBe(true);
    expect(root.querySelector('[data-testid="step-gate-hint"]')!.textContent).toContain('扩展 ID 格式无效');

    mountSetupPageApp(root, {
      detectedExtensionId: VALID_EXT_ID,
      checkConnection: vi.fn(async () => connectedNoWorkspace),
      pickWorkspace,
      savePreferences: vi.fn(async () => connectedWithWorkspace),
      openGeminiWeb: vi.fn(async () => undefined),
    });

    const btn = (id: string) => root.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;
    btn('btn-verify-handshake').click();
    await vi.waitFor(() => {
      expect(root.textContent).toContain('✓ 2. gcb-setup.exe 绑定握手');
    });
    expect(btn('btn-setup-pick-workspace').disabled).toBe(false);
    expect(btn('btn-save-preferences').disabled).toBe(true);

    btn('btn-setup-pick-workspace').click();
    await vi.waitFor(() => {
      expect(pickWorkspace).toHaveBeenCalledTimes(1);
      expect(btn('btn-save-preferences').disabled).toBe(false);
    });
    expect(root.textContent).toContain('✓ 3. 项目已授权');

    root.remove();
  });
});

describe('SidePanel Settings Management Panel (Migrated Metadata)', () => {
  it('surfaces fixed Extension ID, Host connection metadata, and workspace authorization controls inside Settings', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    const checkConnection = vi.fn(async () => undefined);
    const pickWorkspace = vi.fn(async () => undefined);
    const revokeWorkspace = vi.fn(async () => undefined);

    const app = mountSidePanelApp(root, {
      extensionId: VALID_EXT_ID,
      openSetupPage: vi.fn(async () => undefined),
      checkConnection,
      pickWorkspace,
      selectWorkspace: vi.fn(async () => undefined),
      revokeWorkspace,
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
    });

    app.updateState(makeDashboardState());

    expect(root.querySelector('[data-testid="btn-open-setup"]')).toBeNull();

    root.querySelector<HTMLButtonElement>('[data-testid="btn-settings"]')!.click();

    const panel = root.querySelector('[data-testid="panel-settings"]')!;
    expect(panel).not.toBeNull();
    expect(panel.querySelector('[data-testid="settings-extension-id"]')!.textContent).toBe(VALID_EXT_ID);
    expect(panel.querySelector('[data-testid="settings-host-meta"]')!.textContent).toContain('v0.2.2');
    expect(panel.querySelector('[data-testid="settings-host-meta"]')!.textContent).toContain('GCB/1');
    expect(panel.querySelector('[data-testid="settings-workspace-item"]')!.textContent).toContain('order-service');

    panel.querySelector<HTMLButtonElement>('[data-testid="btn-settings-check-host"]')!.click();
    panel.querySelector<HTMLButtonElement>('[data-testid="btn-settings-pick-workspace"]')!.click();
    expect(checkConnection).toHaveBeenCalledTimes(1);
    expect(pickWorkspace).toHaveBeenCalledTimes(1);

    root.remove();
  });

  it('keeps Switch Project as a persistent toggle button and keeps Authorized Local Projects open across switches', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    let currentState = makeDashboardState({
      workspaces: [
        {
          workspaceId: 'ws_demo',
          name: 'order-service',
          displayHint: 'D:\\workspace\\order-service',
          allowSendToGemini: true,
          allowSubdirectoryDispatch: true,
          lastUsedAtMs: 1700000000000,
        },
        {
          workspaceId: 'ws_bridge',
          name: 'gemini-coding-bridge',
          displayHint: 'D:\\workspace\\gemini-coding-bridge',
          allowSendToGemini: true,
          allowSubdirectoryDispatch: true,
          lastUsedAtMs: 1700000001000,
        },
      ],
    });

    let appRef: ReturnType<typeof mountSidePanelApp> | null = null;
    const pickWorkspace = vi.fn(async () => {
      appRef?.updateState(currentState);
    });
    const selectWorkspace = vi.fn(async (workspaceId: string) => {
      currentState = makeDashboardState({
        ...currentState,
        preferences: {
          ...currentState.preferences,
          selectedWorkspaceId: workspaceId,
        },
      });
      appRef?.updateState(currentState);
    });
    const revokeWorkspace = vi.fn(async () => undefined);

    appRef = mountSidePanelApp(root, {
      extensionId: VALID_EXT_ID,
      checkConnection: vi.fn(async () => undefined),
      pickWorkspace,
      selectWorkspace,
      revokeWorkspace,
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
    });

    appRef.updateState(currentState);

    const getSwitchBtn = () =>
      root.querySelector<HTMLButtonElement>('[data-testid="btn-switch-project"]')!;

    expect(getSwitchBtn().className).toContain('gcb-btn-ghost');
    expect(getSwitchBtn().getAttribute('aria-pressed')).toBe('false');
    expect(root.querySelector('[data-testid="panel-workspaces"]')).toBeNull();

    // Toggle ON
    getSwitchBtn().click();
    expect(getSwitchBtn().className).toContain('gcb-btn-primary');
    expect(getSwitchBtn().getAttribute('aria-pressed')).toBe('true');
    expect(root.querySelector('[data-testid="panel-workspaces"]')).not.toBeNull();

    // Switching project keeps panel open and button active
    root
      .querySelector<HTMLButtonElement>('[data-testid="panel-workspaces"] button[data-workspace-id="ws_bridge"]')!
      .click();
    await vi.waitFor(() => {
      expect(selectWorkspace).toHaveBeenCalledWith('ws_bridge');
    });
    expect(getSwitchBtn().className).toContain('gcb-btn-primary');
    expect(getSwitchBtn().getAttribute('aria-pressed')).toBe('true');
    expect(root.querySelector('[data-testid="panel-workspaces"]')).not.toBeNull();
    expect(
      root.querySelector<HTMLButtonElement>('[data-testid="panel-workspaces"] button[data-workspace-id="ws_bridge"]')!
        .className,
    ).toContain('gcb-btn-primary');

    // Picking a new directory also keeps panel open
    root.querySelector<HTMLButtonElement>('[data-testid="btn-pick-workspace"]')!.click();
    await vi.waitFor(() => {
      expect(pickWorkspace).toHaveBeenCalledTimes(1);
    });
    expect(getSwitchBtn().className).toContain('gcb-btn-primary');
    expect(root.querySelector('[data-testid="panel-workspaces"]')).not.toBeNull();

    // Toggle OFF explicitly closes panel
    getSwitchBtn().click();
    expect(getSwitchBtn().className).toContain('gcb-btn-ghost');
    expect(getSwitchBtn().getAttribute('aria-pressed')).toBe('false');
    expect(root.querySelector('[data-testid="panel-workspaces"]')).toBeNull();

    root.remove();
  });
});
