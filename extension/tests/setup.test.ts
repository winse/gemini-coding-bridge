import { describe, expect, it, vi } from 'vitest';
import { isTrustedExtensionUiSender } from '../entrypoints/background';
import { bootstrapSetup } from '../entrypoints/setup/main';
import { mountSetupPageApp } from '../entrypoints/setup/ui';
import { mountSidePanelApp } from '../entrypoints/sidepanel/ui';
import { buildInitialTaskPrompt } from '../src/protocol/prompt';
import { BridgeDashboardState, SidePanelActionMessage } from '../src/runtime-messages';
import {
  BridgePreferences,
  DEFAULT_PREFERENCES,
  loadPreferences,
  PREFERENCES_STORAGE_KEY,
  savePreferences,
} from '../src/storage/preferences';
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
    expect(keepAliveCard!.textContent).toContain('独立小窗口');
    root.querySelector<HTMLButtonElement>('[data-testid="btn-open-compact-gemini-window"]')!.click();
    await vi.waitFor(() => {
      expect(compactWindowUrl).toBe('https://gemini.google.com/app');
    });
    expect(root.textContent).toContain('gcb-setup.exe');
    expect(root.textContent).toContain('新对话默认带上的信息与使用习惯');

    expect(root.textContent).toContain('✓ 1. 复制扩展 ID');
    expect(root.textContent).toContain('○ 2. 连接本地助手');
    expect(root.textContent).toContain('○ 3. 授权代码目录');

    root.querySelector<HTMLButtonElement>('[data-testid="mode-option-agent"]')!.click();
    expect(root.querySelector('[data-testid="input-agent-commands"]')).not.toBeNull();

    expect(
      root.querySelector<HTMLButtonElement>('[data-testid="btn-verify-handshake"]')!.disabled,
    ).toBe(false);
    expect(
      root.querySelector<HTMLButtonElement>('[data-testid="btn-setup-pick-workspace"]')!.disabled,
    ).toBe(true);
    expect(root.querySelector('[data-testid="btn-save-preferences"]')).toBeNull();
    expect(root.querySelector('[data-testid="btn-save-dock-prefs"]')).toBeNull();
    expect(
      root.querySelector<HTMLButtonElement>('[data-testid="btn-save-and-open-gemini"]')!.disabled,
    ).toBe(true);

    // Complete Host handshake
    root.querySelector<HTMLButtonElement>('[data-testid="btn-verify-handshake"]')!.click();
    await vi.waitFor(() => {
      expect(root.textContent).toContain('✓ 2. 连接本地助手');
      expect(root.textContent).toContain('✓ 3. 授权代码目录');
      expect(root.textContent).toContain('order-service');
      expect(root.textContent).toContain('子项目自动隔离 ✓');
    });

    expect(checkConnection).toHaveBeenCalledWith(false);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    try {
      const reconnect = root.querySelector<HTMLButtonElement>('[data-testid="btn-reconnect-host"]')!;
      reconnect.click();
      expect(checkConnection).not.toHaveBeenCalledWith(true);
      reconnect.click();
      expect(checkConnection).toHaveBeenCalledWith(true);
      await Promise.resolve();
    } finally {
      confirm.mockRestore();
    }

    // Toggle Round-1 Git status and persistent Rule 3.1 off -> auto-saves immediately with top-right toast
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

    await vi.waitFor(() => {
      expect(savedPatch).toMatchObject({
        mode: 'agent',
        approvalPolicy: 'smart',
        autoSend: false,
        bootstrapIncludeTree: true,
        bootstrapIncludeGitStatus: false,
        bootstrapIncludeProjectInstructions: true,
        bootstrapIncludeGlobalLessons: true,
        bootstrapIncludeLessonDisciplineRule: false,
        bootstrapIncludeMcpTools: true,
      });
      expect(root.querySelector('[data-testid="setup-toast"]')?.textContent).toContain('已自动保存');
    });

    // Toggle workspace subdirectory narrowing directly from Setup UI
    root.querySelector<HTMLButtonElement>('[data-testid="btn-toggle-subdir-ws_demo"]')!.click();
    await vi.waitFor(() => {
      expect(toggledSubdirArgs).toEqual(['ws_demo', false]);
      expect(root.textContent).toContain('仅限该目录本身');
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
    expect(root.querySelector('[data-testid="step-gate-hint"]')!.textContent).toContain('扩展 ID 异常');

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
      expect(root.textContent).toContain('✓ 2. 连接本地助手');
    });
    expect(btn('btn-setup-pick-workspace').disabled).toBe(false);
    expect(btn('btn-save-and-open-gemini').disabled).toBe(true);

    btn('btn-setup-pick-workspace').click();
    await vi.waitFor(() => {
      expect(pickWorkspace).toHaveBeenCalledTimes(1);
      expect(btn('btn-save-and-open-gemini').disabled).toBe(false);
    });
    expect(root.textContent).toContain('✓ 3. 授权代码目录');

    root.remove();
  });

  it('auto-hydrates preferences and host state on bootstrapSetup(), persists all edits, and retains them across refresh', async () => {
    const storeMap = new Map<string, unknown>();
    const changeListeners: Array<
      (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, area: string) => void
    > = [];

    const mockChrome = {
      runtime: {
        id: VALID_EXT_ID,
        sendMessage: vi.fn(async (msg: SidePanelActionMessage) => {
          if (msg.action === 'updatePreferences') {
            const updated = await savePreferences(msg.patch);
            return {
              ok: true,
              state: makeDashboardState({ preferences: updated }),
            };
          }
          if (msg.action === 'getState' || msg.action === 'checkConnection') {
            const current = await loadPreferences();
            // Simulate an unrelated paused tab overriding mode/autoSend in dashboard effectivePreferences
            return {
              ok: true,
              state: makeDashboardState({
                preferences: {
                  ...current,
                  mode: 'agent',
                  autoSend: true,
                },
              }),
            };
          }
          return { ok: true, state: makeDashboardState() };
        }),
      },
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: storeMap.get(key) })),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            const changes: Record<string, { oldValue?: unknown; newValue?: unknown }> = {};
            for (const [k, v] of Object.entries(obj)) {
              changes[k] = { oldValue: storeMap.get(k), newValue: v };
              storeMap.set(k, v);
            }
            for (const fn of changeListeners) {
              fn(changes, 'local');
            }
          }),
        },
        onChanged: {
          addListener: vi.fn(
            (
              fn: (
                changes: Record<string, { oldValue?: unknown; newValue?: unknown }>,
                area: string,
              ) => void,
            ) => {
              changeListeners.push(fn);
            },
          ),
        },
      },
    };
    const prevChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    (globalThis as unknown as { chrome: unknown }).chrome = mockChrome;

    const mountFreshPage = () => {
      document.getElementById('setup-app')?.remove();
      const el = document.createElement('div');
      el.id = 'setup-app';
      document.body.appendChild(el);
      bootstrapSetup();
      return el;
    };

    try {
      // 1. First load: automatically hydrates host connection, workspaces, and default preferences
      const root1 = mountFreshPage();
      await vi.waitFor(() => {
        expect(root1.textContent).toContain('✓ 2. 连接本地助手');
        expect(root1.textContent).toContain('order-service');
        expect(
          root1.querySelector<HTMLButtonElement>('[data-testid="btn-install-dock-agents"]')!
            .disabled,
        ).toBe(false);
      });

      // Empty saved agentAllowedCommands must render empty value with placeholder (not hardcoded commands)
      const cmdBox1 = root1.querySelector<HTMLTextAreaElement>(
        '[data-testid="input-agent-commands"]',
      )!;
      expect(cmdBox1.value).toBe('');
      expect(cmdBox1.placeholder).toContain('git status --short');

      // 2. Edit every circled preference control in Section 2
      root1
        .querySelector<HTMLInputElement>('[data-testid="check-bootstrap-lesson-discipline"]')!
        .click();
      root1.querySelector<HTMLInputElement>('[data-testid="check-bootstrap-mcp"]')!.click();
      root1
        .querySelector<HTMLButtonElement>('[data-testid="workbench-scope-option-shared"]')!
        .click();
      cmdBox1.value = 'npm test\ncargo check';
      cmdBox1.dispatchEvent(new Event('change'));
      root1.querySelector<HTMLInputElement>('[data-testid="check-autosend"]')!.click();
      root1.querySelector<HTMLInputElement>('[data-testid="check-compact-dom"]')!.click();
      root1
        .querySelector<HTMLInputElement>('[data-testid="check-large-payload-attachment"]')!
        .click();
      root1.querySelector<HTMLButtonElement>('[data-testid="mode-option-edit"]')!.click();

      await vi.waitFor(() => {
        const stored = storeMap.get(PREFERENCES_STORAGE_KEY) as BridgePreferences | undefined;
        expect(stored).toMatchObject({
          mode: 'edit',
          workbenchModeScope: 'shared',
          agentAllowedCommands: ['npm test', 'cargo check'],
          autoSend: false,
          compactNativePageHistory: false,
          largePayloadAsAttachment: false,
          bootstrapIncludeLessonDisciplineRule: false,
          bootstrapIncludeMcpTools: false,
        });
      });

      // 3. Simulate full page refresh (fresh DOM + bootstrapSetup())
      const root2 = mountFreshPage();
      await vi.waitFor(() => {
        expect(root2.textContent).toContain('✓ 2. 连接本地助手');
        expect(
          root2
            .querySelector<HTMLButtonElement>('[data-testid="mode-option-edit"]')!
            .classList.contains('active'),
        ).toBe(true);
        expect(
          root2
            .querySelector<HTMLButtonElement>('[data-testid="workbench-scope-option-shared"]')!
            .classList.contains('active'),
        ).toBe(true);
        expect(
          root2.querySelector<HTMLInputElement>('[data-testid="check-autosend"]')!.checked,
        ).toBe(false);
        expect(
          root2.querySelector<HTMLInputElement>('[data-testid="check-compact-dom"]')!.checked,
        ).toBe(false);
        expect(
          root2.querySelector<HTMLInputElement>('[data-testid="check-large-payload-attachment"]')!
            .checked,
        ).toBe(false);
        expect(
          root2.querySelector<HTMLInputElement>(
            '[data-testid="check-bootstrap-lesson-discipline"]',
          )!.checked,
        ).toBe(false);
        expect(
          root2.querySelector<HTMLInputElement>('[data-testid="check-bootstrap-mcp"]')!.checked,
        ).toBe(false);
      });

      // 4. Switch back to Agent mode, clear commands to empty, refresh, and verify empty stays empty
      root2.querySelector<HTMLButtonElement>('[data-testid="mode-option-agent"]')!.click();
      const cmdBox2 = root2.querySelector<HTMLTextAreaElement>(
        '[data-testid="input-agent-commands"]',
      )!;
      expect(cmdBox2.value).toBe('npm test\ncargo check');
      cmdBox2.value = '';
      cmdBox2.dispatchEvent(new Event('change'));
      await vi.waitFor(() => {
        const stored = storeMap.get(PREFERENCES_STORAGE_KEY) as BridgePreferences | undefined;
        expect(stored?.mode).toBe('agent');
        expect(stored?.agentAllowedCommands).toEqual([]);
      });

      const root3 = mountFreshPage();
      await vi.waitFor(() => {
        expect(
          root3.querySelector<HTMLTextAreaElement>('[data-testid="input-agent-commands"]')!.value,
        ).toBe('');
      });
      root3.remove();
    } finally {
      (globalThis as unknown as { chrome?: unknown }).chrome = prevChrome;
    }
  });

  it('saves partial preference edits immediately even before dashboard hydration and serializes concurrent writes', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    const patches: unknown[] = [];
    const saveMock = vi.fn(async (patch) => {
      patches.push(patch);
      return makeDashboardState({
        preferences: {
          ...DEFAULT_PREFERENCES,
          mode: 'edit',
          autoSend: false,
          ...patch,
        },
      });
    });

    mountSetupPageApp(root, {
      detectedExtensionId: VALID_EXT_ID,
      checkConnection: vi.fn(async () => makeDashboardState()),
      pickWorkspace: vi.fn(async () => makeDashboardState()),
      savePreferences: saveMock,
      openGeminiWeb: vi.fn(async () => undefined),
    });

    // Clicking a toggle before updateDashboard() MUST still persist only that field (never dropped)
    root.querySelector<HTMLInputElement>('[data-testid="check-compact-dom"]')!.click();
    await vi.waitFor(() => {
      expect(patches).toEqual([{ compactNativePageHistory: false }]);
      expect(root.querySelector('[data-testid="setup-toast"]')?.textContent).toContain('已自动保存');
    });

    // Rapid concurrent savePreferences() calls must not lose earlier writes
    const storeMap = new Map<string, unknown>();
    const prevChrome = (globalThis as unknown as { chrome?: unknown }).chrome;
    (globalThis as unknown as { chrome: unknown }).chrome = {
      storage: {
        local: {
          get: async (key: string) => {
            await new Promise((r) => setTimeout(r, 10));
            return { [key]: storeMap.get(key) };
          },
          set: async (obj: Record<string, unknown>) => {
            await new Promise((r) => setTimeout(r, 10));
            for (const [k, v] of Object.entries(obj)) storeMap.set(k, v);
          },
        },
      },
    };
    try {
      await Promise.all([
        savePreferences({ bootstrapIncludeMcpTools: false }),
        savePreferences({ bootstrapIncludeLessonDisciplineRule: false }),
        savePreferences({ autoSend: false }),
      ]);
      const finalPrefs = await loadPreferences();
      expect(finalPrefs.bootstrapIncludeMcpTools).toBe(false);
      expect(finalPrefs.bootstrapIncludeLessonDisciplineRule).toBe(false);
      expect(finalPrefs.autoSend).toBe(false);
    } finally {
      (globalThis as unknown as { chrome?: unknown }).chrome = prevChrome;
    }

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
    expect(panel.querySelector('[data-testid="settings-host-meta"]')!.textContent).toContain('已连接');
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

  it('Setup Card 1 displays connected host exe path and supports picking, switching to custom dir, and resetting to default AppData', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    const defaultDir = 'C:\\Users\\demo\\AppData\\Local\\GeminiCodingBridge';
    const customDir = 'E:\\winsegit\\gemini-coding-bridge\\host\\target\\release';

    let currentState = makeDashboardState({
      hostInfo: {
        hostName: NATIVE_HOST_ID,
        hostVersion: '0.3.3',
        protocolVersion: 1,
        os: 'windows',
        arch: 'x86_64',
        maxFrameBytes: 972800,
        capabilities: ['fs', 'setup.hostDirSwitch'],
        privilegeNotice: 'Commands execute with current OS user privileges',
        hostExePath: `${defaultDir}\\gcb-host.exe`,
        hostDir: defaultDir,
        defaultHostDir: defaultDir,
        usingDefaultHostDir: true,
      },
    });

    const pickHostDir = vi.fn(async () => ({
      directory: customDir,
      hasHostExe: true,
      hostExePath: `${customDir}\\gcb-host.exe`,
      state: currentState,
    }));
    const setHostDir = vi.fn(async (hostDir: string | null) => {
      const usingDefault = !hostDir;
      const effectiveDir = hostDir ?? defaultDir;
      currentState = makeDashboardState({
        ...currentState,
        hostInfo: {
          ...currentState.hostInfo!,
          hostVersion: usingDefault ? '0.3.3' : '0.3.4',
          hostDir: effectiveDir,
          hostExePath: `${effectiveDir}\\gcb-host.exe`,
          usingDefaultHostDir: usingDefault,
        },
      });
      return currentState;
    });

    const app = mountSetupPageApp(root, {
      detectedExtensionId: VALID_EXT_ID,
      checkConnection: vi.fn(async () => currentState),
      pickHostDir,
      setHostDir,
      pickWorkspace: vi.fn(async () => currentState),
      savePreferences: vi.fn(async () => currentState),
      openGeminiWeb: vi.fn(async () => undefined),
    });

    app.updateDashboard(currentState);

    // Displays connected default AppData path and leaves input empty with default placeholder
    expect(root.querySelector('[data-testid="host-exe-path"]')?.textContent).toContain(
      `${defaultDir}\\gcb-host.exe`,
    );
    const dirInput = () => root.querySelector<HTMLInputElement>('[data-testid="input-host-dir"]')!;
    expect(dirInput().value).toBe('');
    expect(dirInput().placeholder).toContain(defaultDir);
    expect(
      root.querySelector<HTMLButtonElement>('[data-testid="btn-reset-host-dir"]')!.disabled,
    ).toBe(true);

    // Browse fills custom directory
    root.querySelector<HTMLButtonElement>('[data-testid="btn-pick-host-dir"]')!.click();
    await vi.waitFor(() => {
      expect(pickHostDir).toHaveBeenCalledTimes(1);
      expect(dirInput().value).toBe(customDir);
    });

    // Apply switches and reconnects to custom directory
    root.querySelector<HTMLButtonElement>('[data-testid="btn-apply-host-dir"]')!.click();
    await vi.waitFor(() => {
      expect(setHostDir).toHaveBeenCalledWith(customDir);
      expect(root.querySelector('[data-testid="host-exe-path"]')?.textContent).toContain(
        `${customDir}\\gcb-host.exe`,
      );
      expect(root.querySelector('[data-testid="verify-status-box"]')?.textContent).toContain('v0.3.4');
    });
    expect(
      root.querySelector<HTMLButtonElement>('[data-testid="btn-reset-host-dir"]')!.disabled,
    ).toBe(false);

    // Reset restores default AppData directory
    root.querySelector<HTMLButtonElement>('[data-testid="btn-reset-host-dir"]')!.click();
    await vi.waitFor(() => {
      expect(setHostDir).toHaveBeenCalledWith(null);
      expect(root.querySelector('[data-testid="host-exe-path"]')?.textContent).toContain(
        `${defaultDir}\\gcb-host.exe`,
      );
    });
    expect(dirInput().value).toBe('');

    root.remove();
  });

  it('keeps the Host directory browser available during connection recovery', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    const disconnectedState = makeDashboardState({
      hostConnected: false,
      hostError: 'Native Host disconnected while awaiting response: Specified native messaging host not found.',
    });
    const pickHostDir = vi.fn(async () => {
      throw new Error(disconnectedState.hostError!);
    });

    mountSetupPageApp(root, {
      detectedExtensionId: VALID_EXT_ID,
      checkConnection: vi.fn(async () => disconnectedState),
      pickHostDir,
      pickWorkspace: vi.fn(async () => disconnectedState),
      savePreferences: vi.fn(async () => disconnectedState),
      openGeminiWeb: vi.fn(async () => undefined),
    }).updateDashboard(disconnectedState);

    const browseButton = root.querySelector<HTMLButtonElement>('[data-testid="btn-pick-host-dir"]')!;
    expect(browseButton.disabled).toBe(false);
    browseButton.click();

    await vi.waitFor(() => {
      expect(pickHostDir).toHaveBeenCalledTimes(1);
      expect(root.querySelector('[data-testid="setup-toast"]')?.textContent).toContain(
        '请先运行 gcb-setup.exe 完成绑定并初始化 Host',
      );
    });

    root.remove();
  });

  it('surfaces version mismatch hint in SidePanel and Setup when extension manifest version differs from hostVersion', async () => {
    const prevChrome = (globalThis as { chrome?: unknown }).chrome;
    (globalThis as { chrome?: unknown }).chrome = {
      runtime: {
        getManifest: () => ({ version: '0.3.8' }),
      },
    };
    try {
      const staleHostState = makeDashboardState({
        hostConnected: true,
        hostInfo: {
          hostName: 'com.geminicoding.bridge',
          hostVersion: '0.3.4',
          protocolVersion: 1,
          os: 'windows',
          arch: 'x86_64',
          maxFrameBytes: 768 * 1024,
          privilegeNotice: '以当前用户权限运行',
          capabilities: [],
        },
      });

      const spRoot = document.createElement('div');
      document.body.appendChild(spRoot);
      const spApp = mountSidePanelApp(spRoot, {
        extensionId: VALID_EXT_ID,
        openSetupPage: vi.fn(async () => undefined),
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
      });
      spApp.updateState(staleHostState);
      spRoot.querySelector<HTMLButtonElement>('[data-testid="btn-settings"]')!.click();
      const spMetaText = spRoot.querySelector('[data-testid="settings-host-meta"]')!.textContent ?? '';
      expect(spMetaText).toContain('v0.3.4');
      expect(spMetaText).toContain('版本不一致');
      expect(spMetaText).toContain('扩展 v0.3.8');
      spRoot.remove();

      const setupRoot = document.createElement('div');
      document.body.appendChild(setupRoot);
      const setupApp = mountSetupPageApp(setupRoot, {
        detectedExtensionId: VALID_EXT_ID,
        checkConnection: vi.fn(async () => staleHostState),
        pickWorkspace: vi.fn(async () => staleHostState),
        savePreferences: vi.fn(async () => staleHostState),
        openGeminiWeb: vi.fn(async () => undefined),
      });
      setupApp.updateDashboard(staleHostState);
      const verifyText = setupRoot.querySelector('[data-testid="verify-status-box"]')!.textContent ?? '';
      expect(verifyText).toContain('v0.3.4');
      expect(verifyText).toContain('版本不一致');
      expect(verifyText).toContain('当前扩展为 v0.3.8');
      setupRoot.remove();
    } finally {
      if (prevChrome === undefined) {
        delete (globalThis as { chrome?: unknown }).chrome;
      } else {
        (globalThis as { chrome?: unknown }).chrome = prevChrome;
      }
    }
  });
});
