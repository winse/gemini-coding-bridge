import { describe, expect, it, vi } from 'vitest';
import { isTrustedExtensionUiSender } from '../entrypoints/background';
import { mountSetupPageApp } from '../entrypoints/setup/ui';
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

describe('One-Page Setup Configurator: Validation & Script Generation', () => {
  it('enforces strict 32-character lowercase [a-p] Chrome Extension ID and forbids wildcards', () => {
    expect(isValidChromeExtensionId(VALID_EXT_ID)).toBe(true);
    expect(isValidChromeExtensionId(`  ${VALID_EXT_ID}  `)).toBe(true);
    expect(isValidChromeExtensionId('*')).toBe(false);
    expect(isValidChromeExtensionId('abcdefghijklmnopabcdefghijklmno*')).toBe(false);
    expect(isValidChromeExtensionId('ABCDEFGHIJKLMNOPABCDEFGHIJKLMNOP')).toBe(false);
    // 'q' is outside Chrome base16 [a-p] alphabet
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

    // Content script running inside gemini.google.com tab MUST be blocked from UI actions
    expect(
      isTrustedExtensionUiSender({
        id: VALID_EXT_ID,
        url: 'https://gemini.google.com/app/123',
        tab: { id: 11 } as chrome.tabs.Tab,
      }),
    ).toBe(false);

    // Foreign extension ID MUST be blocked
    expect(
      isTrustedExtensionUiSender({
        id: 'pppppppppppppppppppppppppppppppp',
        url: 'chrome-extension://pppppppppppppppppppppppppppppppp/setup.html',
      }),
    ).toBe(false);
  });
});

describe('One-Page Setup UI Component (DOM & XSS Safety)', () => {
  it('renders readiness steps, live-updates scripts via textContent, toggles Agent commands, and completes handshake', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    let savedPatch: unknown = null;
    const mockState: BridgeDashboardState = {
      hostConnected: true,
      hostError: null,
      hostInfo: {
        hostName: NATIVE_HOST_ID,
        hostVersion: '0.1.0',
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
          lastUsedAtMs: 1700000000000,
        },
      ],
      preferences: {
        mode: 'edit',
        autoSend: false,
        selectedWorkspaceId: 'ws_demo',
        agentAllowedCommands: ['git status --short'],
      },
      activeTabGemini: null,
      checkpoint: null,
    };

    const checkConnection = vi.fn(async () => mockState);

    mountSetupPageApp(root, {
      detectedExtensionId: VALID_EXT_ID,
      checkConnection,
      pickWorkspace: checkConnection,
      async savePreferences(patch) {
        savedPatch = patch;
        return checkConnection();
      },
      openGeminiWeb: vi.fn(async () => undefined),
    });

    // Initial state: Step 1 & 2 done, Step 3 & 4 pending
    expect(root.textContent).toContain('✓ 1. 扩展已就绪');
    expect(root.textContent).toContain('✓ 2. 参数已填妥');
    expect(root.textContent).toContain('○ 3. Host 已握手');
    expect(root.textContent).toContain('○ 4. 项目已授权');

    // XSS payload in workspace input must stay literal text inside <pre>, never creating DOM nodes
    const wsInput = root.querySelector<HTMLInputElement>('[data-testid="input-initial-workspace"]')!;
    wsInput.value = 'D:\\proj\\<img src=x onerror=alert(1)>';
    wsInput.dispatchEvent(new Event('input'));

    const codeBox = root.querySelector<HTMLElement>('[data-testid="generated-code-box"]')!;
    expect(codeBox.querySelector('img')).toBeNull();
    expect(codeBox.textContent).toContain('<img src=x onerror=alert(1)>');

    // PowerShell tab: the .ps1 download action belongs to this tab only
    expect(root.querySelector('[data-testid="btn-download-ps1"]')).not.toBeNull();
    expect(root.querySelector('[data-testid="btn-copy-script"]')!.textContent).toContain(
      '复制 PowerShell 脚本',
    );

    // Switch to Agent mode -> reveals pre-approved command signatures box
    const agentCard = root.querySelector<HTMLButtonElement>('[data-testid="mode-option-agent"]')!;
    agentCard.click();
    expect(root.querySelector('[data-testid="input-agent-commands"]')).not.toBeNull();

    // Switch script preview tabs (CLI & Manifest) -> ps1 download must disappear, copy label must follow the tab
    root.querySelector<HTMLButtonElement>('[data-testid="tab-cli"]')!.click();
    expect(root.querySelector('[data-testid="btn-download-ps1"]')).toBeNull();
    expect(root.querySelector('[data-testid="btn-copy-script"]')!.textContent).toContain(
      '复制 CLI 单行命令',
    );
    expect(root.querySelector('[data-testid="generated-code-box"]')!.textContent).toContain(
      `register --extension-id ${VALID_EXT_ID}`,
    );

    root.querySelector<HTMLButtonElement>('[data-testid="tab-manifest"]')!.click();
    expect(root.querySelector('[data-testid="btn-download-ps1"]')).toBeNull();
    expect(root.querySelector('[data-testid="btn-copy-script"]')!.textContent).toContain(
      '复制清单 JSON',
    );
    expect(root.querySelector('[data-testid="generated-code-box"]')!.textContent).toContain(
      `"allowed_origins"`,
    );

    // Step 2 is progressive: before the handshake only "1. 检测 Host 握手" is clickable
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

    // Click live handshake verification -> all 4 steps become done!
    root.querySelector<HTMLButtonElement>('[data-testid="btn-verify-handshake"]')!.click();
    await vi.waitFor(() => {
      expect(root.textContent).toContain('✓ 3. Host 已握手');
      expect(root.textContent).toContain('✓ 4. 项目已授权');
      expect(root.textContent).toContain('order-service');
    });

    // Downstream buttons unlock only after the previous step succeeded
    expect(
      root.querySelector<HTMLButtonElement>('[data-testid="btn-setup-pick-workspace"]')!.disabled,
    ).toBe(false);
    expect(
      root.querySelector<HTMLButtonElement>('[data-testid="btn-save-preferences"]')!.disabled,
    ).toBe(false);
    expect(
      root.querySelector<HTMLButtonElement>('[data-testid="btn-save-and-open-gemini"]')!.disabled,
    ).toBe(false);

    // Save preferences
    root.querySelector<HTMLButtonElement>('[data-testid="btn-save-preferences"]')!.click();
    await vi.waitFor(() => {
      expect(savedPatch).toMatchObject({ mode: 'agent', autoSend: false });
    });

    root.remove();
  });

  it('locks every step-2 button until the parameters are valid, then unlocks them one by one', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    const baseState = (overrides: Partial<BridgeDashboardState> = {}): BridgeDashboardState => ({
      hostConnected: false,
      hostError: null,
      hostInfo: null,
      workspaces: [],
      preferences: {
        mode: 'edit',
        autoSend: false,
        selectedWorkspaceId: null,
        agentAllowedCommands: [],
      },
      activeTabGemini: null,
      checkpoint: null,
      ...overrides,
    });

    const connectedNoWorkspace = baseState({
      hostConnected: true,
      hostInfo: {
        hostName: NATIVE_HOST_ID,
        hostVersion: '0.1.0',
        protocolVersion: 1,
        os: 'windows',
        arch: 'x86_64',
        maxFrameBytes: 972800,
        capabilities: ['fs'],
        privilegeNotice: 'Commands execute with current OS user privileges',
      },
    });

    const connectedWithWorkspace = baseState({
      hostConnected: true,
      hostInfo: connectedNoWorkspace.hostInfo,
      workspaces: [
        {
          workspaceId: 'ws_demo',
          name: 'order-service',
          displayHint: 'D:\\workspace\\order-service',
          allowSendToGemini: true,
          lastUsedAtMs: 1700000000000,
        },
      ],
    });

    const pickWorkspace = vi.fn(async () => connectedWithWorkspace);

    mountSetupPageApp(root, {
      // Invalid Extension ID -> step 2 of the chain ("参数已填妥") is not satisfied yet
      detectedExtensionId: 'not-a-valid-id',
      checkConnection: vi.fn(async () => connectedNoWorkspace),
      pickWorkspace,
      savePreferences: vi.fn(async () => connectedWithWorkspace),
      openGeminiWeb: vi.fn(async () => undefined),
    });

    const btn = (id: string) => root.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!;

    // Params invalid -> nothing in step 2 is clickable, and the reason is spelled out
    expect(btn('btn-verify-handshake').disabled).toBe(true);
    expect(btn('btn-setup-pick-workspace').disabled).toBe(true);
    expect(btn('btn-save-preferences').disabled).toBe(true);
    expect(btn('btn-save-and-open-gemini').disabled).toBe(true);
    expect(btn('btn-copy-script').disabled).toBe(true);
    expect(root.querySelector('[data-testid="form-error-list"]')!.textContent).toContain('32 位小写字母');
    expect(root.querySelector('[data-testid="step-gate-hint"]')!.textContent).toContain('参数填妥');

    // Fix the Extension ID -> only the handshake check unlocks
    const extInput = root.querySelector<HTMLInputElement>('[data-testid="input-extension-id"]')!;
    extInput.value = VALID_EXT_ID;
    extInput.dispatchEvent(new Event('input'));
    extInput.dispatchEvent(new Event('blur'));

    expect(btn('btn-verify-handshake').disabled).toBe(false);
    expect(btn('btn-setup-pick-workspace').disabled).toBe(true);
    expect(btn('btn-save-preferences').disabled).toBe(true);
    expect(root.querySelector('[data-testid="step-gate-hint"]')!.textContent).toContain('Host 握手');

    // Handshake OK but no workspace yet -> only the picker unlocks
    btn('btn-verify-handshake').click();
    await vi.waitFor(() => {
      expect(root.textContent).toContain('✓ 3. Host 已握手');
    });
    expect(btn('btn-setup-pick-workspace').disabled).toBe(false);
    expect(btn('btn-save-preferences').disabled).toBe(true);
    expect(root.querySelector('[data-testid="step-gate-hint"]')!.textContent).toContain('项目授权');

    // Workspace authorized -> saving preferences finally unlocks
    btn('btn-setup-pick-workspace').click();
    await vi.waitFor(() => {
      expect(pickWorkspace).toHaveBeenCalledTimes(1);
      expect(btn('btn-save-preferences').disabled).toBe(false);
    });
    expect(root.textContent).toContain('✓ 4. 项目已授权');

    root.remove();
  });
});
