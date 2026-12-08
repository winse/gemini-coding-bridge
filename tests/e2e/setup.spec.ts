import { execFileSync, spawn, ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import esbuild from 'esbuild';

class StdioNativeHostBridge {
  private proc: ChildProcessWithoutNullStreams;
  private buffer = Buffer.alloc(0);
  private pending = new Map<string, (resp: unknown) => void>();

  constructor(exePath: string, dataDir: string, pickerTargetDir: string) {
    this.proc = spawn(exePath, [], {
      env: {
        ...process.env,
        GCB_DATA_DIR: dataDir,
        GCB_TEST_PICKER_PATH: pickerTargetDir,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.proc.stdout.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      while (this.buffer.length >= 4) {
        const frameLen = this.buffer.readUInt32LE(0);
        if (this.buffer.length < 4 + frameLen) break;
        const jsonBytes = this.buffer.subarray(4, 4 + frameLen);
        this.buffer = this.buffer.subarray(4 + frameLen);
        const msg = JSON.parse(jsonBytes.toString('utf-8')) as { id: string };
        const resolver = this.pending.get(msg.id);
        if (resolver) {
          this.pending.delete(msg.id);
          resolver(msg);
        }
      }
    });
  }

  sendFrame(req: { v: number; id: string; method: string; params?: Record<string, unknown> }): Promise<unknown> {
    const payload = Buffer.from(JSON.stringify(req), 'utf-8');
    const header = Buffer.alloc(4);
    header.writeUInt32LE(payload.length, 0);
    return new Promise((resolvePromise) => {
      this.pending.set(req.id, resolvePromise);
      this.proc.stdin.write(Buffer.concat([header, payload]));
    });
  }

  close(): void {
    this.proc.stdin.end();
    this.proc.kill();
  }
}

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
    tempRoot = mkdtempSync(join(tmpdir(), 'gcb-setup-e2e-'));
    installDir = join(tempRoot, 'install');
    hostDataDir = join(tempRoot, 'data');
    workspaceDir = join(tempRoot, 'order-service');
    mkdirSync(installDir, { recursive: true });
    mkdirSync(hostDataDir, { recursive: true });
    mkdirSync(workspaceDir, { recursive: true });
    writeFileSync(join(workspaceDir, 'pom.xml'), '<project><artifactId>order-service</artifactId></project>\n');

    hostBinary = resolve(repoRoot, 'host/target/debug/gcb-host');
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

  test.afterAll(() => {
    hostBridge?.close();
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

    await page.route('https://gemini.google.com/gcb-setup-preview', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: pageHtml,
      });
    });

    await page.goto('https://gemini.google.com/gcb-setup-preview');
    await page.addScriptTag({ content: setupBundleJs });
    await page.evaluate(() => (window as unknown as { __bootSetupWizard: () => void }).__bootSetupWizard());

    // 1. Verify auto-detected 32-char Extension ID & fill initial workspace path on the single page
    await expect(page.getByTestId('input-extension-id')).toHaveValue(TEST_EXT_ID);
    await page.getByTestId('btn-preset-dev-exe').click();
    await page.getByTestId('input-initial-workspace').fill('D:\\workspace\\order-service');

    // Verify generated PowerShell script reflects both the Extension ID and initial workspace
    await expect(page.getByTestId('generated-code-box')).toContainText(`'--extension-id' '${TEST_EXT_ID}'`);
    await expect(page.getByTestId('generated-code-box')).toContainText('D:\\workspace\\order-service');

    // Capture Screenshot 1: Unregistered Overview State (Steps 1 & 2 green, Steps 3 & 4 amber pending)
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
      { encoding: 'utf-8' },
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
        env: { ...process.env, GCB_SKIP_WIN_REG_CHECK: '1' },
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

    // 3. Step 2 is progressive: downstream actions stay locked until the handshake succeeds
    await expect(page.getByTestId('btn-download-ps1')).toBeVisible();
    await expect(page.getByTestId('btn-setup-pick-workspace')).toBeDisabled();
    await expect(page.getByTestId('btn-save-preferences')).toBeDisabled();
    await expect(page.getByTestId('btn-save-and-open-gemini')).toBeDisabled();

    // Click "1. 检测 Host 握手" on the same page -> verify all 4 header pills turn green!
    await page.getByTestId('btn-verify-handshake').click();
    await expect(page.getByTestId('verify-status-box')).toContainText('本地 Host 握手成功 · v0.1.0');
    await expect(page.getByTestId('card-live-verify')).toContainText('order-service');
    await expect(page.locator('.setup-steps')).toContainText('✓ 1. 扩展已就绪');
    await expect(page.locator('.setup-steps')).toContainText('✓ 2. 参数已填妥');
    await expect(page.locator('.setup-steps')).toContainText('✓ 3. Host 已握手');
    await expect(page.locator('.setup-steps')).toContainText('✓ 4. 项目已授权');

    // Downstream buttons unlock only after the handshake + workspace authorization succeeded
    await expect(page.getByTestId('btn-setup-pick-workspace')).toBeEnabled();
    await expect(page.getByTestId('btn-save-preferences')).toBeEnabled();
    await expect(page.getByTestId('btn-save-and-open-gemini')).toBeEnabled();

    // Capture Screenshot 2: All 4 Steps Ready & Verified with Live Rust Host!
    await page.screenshot({ path: join(screenshotDir, 'setup-02-verified-ready.png') });
  });
});
