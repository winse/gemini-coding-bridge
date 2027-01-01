import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import esbuild from 'esbuild';
import { hostEnv, resolveHostBinary, StdioNativeHostBridge } from './native-host';

test.describe('One-Page Initialization & Registration Configurator E2E', () => {
  test.use({ viewport: { width: 1240, height: 840 } });

  let tempRoot: string;
  let installDir: string;
  let hostDataDir: string;
  let workspaceDir: string;
  let hostBinary: string;
  let hostBridge: StdioNativeHostBridge | null = null;
  let setupBundleJs: string;
  let setupCss: string;

  const TEST_EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';

  test.beforeAll(async () => {
    const repoRoot = resolve(__dirname, '../..');
    tempRoot = mkdtempSync(join(tmpdir(), 'gcb-host-setup-e2e-'));
    installDir = join(tempRoot, 'install');
    hostDataDir = join(tempRoot, 'data');
    workspaceDir = join(tempRoot, 'order-service');
    mkdirSync(installDir, { recursive: true });
    mkdirSync(hostDataDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(join(workspaceDir, 'pom.xml'), '<project><artifactId>order-service</artifactId></project>\n');

    hostBinary = resolveHostBinary(repoRoot);
    setupCss = readFileSync(resolve(repoRoot, 'extension/entrypoints/setup/style.css'), 'utf-8');

    const entryCode = `
      import { NativeHostClient } from './src/native/client.ts';
      import { NativeTransport } from './src/native/transport.ts';
      import { mountSetupPageApp } from './entrypoints/setup/ui.ts';

      window.__bootSetupWizard = () => {
        const listeners = new Set();
        const transport = new NativeTransport(() => ({
          postMessage(msg) {
            window.__setupNativeRpc(msg).then((resp) => {
              for (const cb of listeners) cb(resp);
            });
          },
          disconnect() {},
          onMessage: { addListener(cb) { listeners.add(cb); } },
          onDisconnect: { addListener() {} },
        }));

        const hostClient = new NativeHostClient(transport);
        let prefs = {
          mode: 'edit',
          autoSend: false,
          selectedWorkspaceId: null,
          agentAllowedCommands: ['git status --short', 'mvn.cmd test'],
        };
        let hostConnected = false;
        let hostError = null;
        let hostInfo = null;
        let workspaces = [];

        const buildState = () => ({
          hostConnected,
          hostError,
          hostInfo,
          workspaces,
          preferences: prefs,
          activeTabGemini: null,
          checkpoint: null,
        });

        const root = document.getElementById('setup-app');
        mountSetupPageApp(root, {
          detectedExtensionId: '${TEST_EXT_ID}',
          async checkConnection() {
            const stateResp = await window.__isHostRegistered();
            if (!stateResp.registered) {
              hostConnected = false;
              hostError = 'Specified native messaging host not found (com.geminicoding.bridge)';
              return buildState();
            }
            hostInfo = await hostClient.hello();
            workspaces = await hostClient.listWorkspaces();
            hostConnected = true;
            hostError = null;
            return buildState();
          },
          async pickWorkspace() {
            const ws = await hostClient.pickWorkspace(true);
            workspaces = await hostClient.listWorkspaces();
            prefs = { ...prefs, selectedWorkspaceId: ws.workspaceId };
            return buildState();
          },
          async savePreferences(patch) {
            prefs = { ...prefs, ...patch };
            return buildState();
          },
          async openGeminiWeb() {
            window.__openedGeminiWeb = true;
          },
        });
      };
    `;

    const built = await esbuild.build({
      stdin: {
        contents: entryCode,
        resolveDir: resolve(repoRoot, 'extension'),
        loader: 'ts',
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      target: 'es2022',
    });
    setupBundleJs = built.outputFiles[0]!.text;
  });

  test.afterAll(async () => {
    await hostBridge?.close();
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('completes full one-page preparation, parameter filling, CLI self-registration, and live Host handshake', async ({
    page,
  }) => {
    const screenshotDir = process.env.GCB_SCREENSHOT_DIR || join(tempRoot, 'screenshots');
    mkdirSync(screenshotDir, { recursive: true });

    let isRegisteredOnSystem = false;

    await page.exposeFunction('__isHostRegistered', () => ({
      registered: isRegisteredOnSystem,
    }));

    await page.exposeFunction(
      '__setupNativeRpc',
      (req: { v: number; id: string; method: string; params?: Record<string, unknown> }) => {
        if (!hostBridge) {
          throw new Error('Host bridge not started');
        }
        return hostBridge.sendFrame(req);
      },
    );

    const pageHtml = `
      <!doctype html>
      <html lang="zh-CN">
        <head>
          <meta charset="UTF-8" />
          <title>Gemini Coding Bridge · 初始化注册与配置</title>
          <style>${setupCss}</style>
        </head>
        <body>
          <div id="setup-app"></div>
        </body>
      </html>
    `;

    await page.context().route('**/*', route => route.abort());
    await page.route('https://gemini.google.com/gcb-host-setup-preview', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: pageHtml,
      });
    });

    await page.goto('https://gemini.google.com/gcb-host-setup-preview');
    await page.addScriptTag({ content: setupBundleJs });
    await page.evaluate(() => (window as unknown as { __bootSetupWizard: () => void }).__bootSetupWizard());

    // 1. Verify auto-detected 32-char Extension ID & desktop gcb-host.exe binding card (no script copy)
    await expect(page.getByTestId('input-extension-id')).toHaveValue(TEST_EXT_ID);
    await expect(page.getByTestId('card-desktop-bind')).toContainText('gcb-host.exe');
    await expect(page.getByTestId('generated-code-box')).toHaveCount(0);

    // Capture Screenshot 1: Unregistered Overview State
    await page.screenshot({ path: join(screenshotDir, 'setup-01-wizard-overview.png') });

    // 2. Execute the real `gcb-host register` & `gcb-host doctor` CLI against the temp install/data dirs
    const registerStdout = execFileSync(
      hostBinary,
      [
        'register',
        '--extension-id',
        TEST_EXT_ID,
        '--install-dir',
        installDir,
        '--data-dir',
        hostDataDir,
        '--workspace',
        workspaceDir,
      ],
      {
        encoding: 'utf-8',
        env: hostEnv(hostDataDir, workspaceDir),
      },
    );
    const registerReport = JSON.parse(registerStdout) as {
      ok: boolean;
      manifestPath: string;
      initialWorkspaceName: string;
    };
    expect(registerReport.ok).toBe(true);
    expect(existsSync(registerReport.manifestPath)).toBe(true);
    expect(registerReport.initialWorkspaceName).toBe('order-service');

    const doctorStdout = execFileSync(
      hostBinary,
      ['doctor', '--install-dir', installDir, '--data-dir', hostDataDir],
      {
        encoding: 'utf-8',
        env: hostEnv(hostDataDir, workspaceDir),
      },
    );
    const doctorReport = JSON.parse(doctorStdout) as {
      healthy: boolean;
      authorizedWorkspaces: number;
    };
    expect(doctorReport.healthy).toBe(true);
    expect(doctorReport.authorizedWorkspaces).toBe(1);

    // Start real Native Host stdio process pointed at the registered dataDir
    hostBridge = new StdioNativeHostBridge(hostBinary, hostDataDir, workspaceDir);
    isRegisteredOnSystem = true;

    // 3. Downstream actions stay locked until the handshake succeeds
    await expect(page.getByTestId('btn-setup-pick-workspace')).toBeDisabled();
    await expect(page.getByTestId('btn-save-and-open-gemini')).toBeDisabled();

    // Click "检测连接" on the same page -> verify all 3 header pills turn green!
    await page.getByTestId('btn-verify-handshake').click();
    await expect(page.getByTestId('verify-status-box')).toContainText('本地助手已连接 · v0.3.83');
    await expect(page.getByTestId('card-live-verify')).toContainText('order-service');
    await expect(page.locator('.setup-steps')).toContainText('✓ 1. 复制扩展 ID');
    await expect(page.locator('.setup-steps')).toContainText('✓ 2. 连接本地助手');
    await expect(page.locator('.setup-steps')).toContainText('✓ 3. 授权代码目录');

    // Downstream buttons unlock only after the handshake + workspace authorization succeeded
    await expect(page.getByTestId('btn-setup-pick-workspace')).toBeEnabled();
    await expect(page.getByTestId('btn-save-and-open-gemini')).toBeEnabled();
    await page.getByTestId('btn-save-and-open-gemini').click();
    await expect.poll(() => page.evaluate(() =>
      (window as unknown as { __openedGeminiWeb?: boolean }).__openedGeminiWeb,
    )).toBe(true);

    // Capture Screenshot 2: All 4 Steps Ready & Verified with Live Rust Host!
    await page.screenshot({ path: join(screenshotDir, 'setup-02-verified-ready.png') });
  });
});
