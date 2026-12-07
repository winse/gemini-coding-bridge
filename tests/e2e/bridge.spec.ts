import { spawn, ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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

test.describe('Full-Stack E2E: Mock Gemini Web + Side Panel UI + Real Rust gcb-host', () => {
  let tempRoot: string;
  let hostDataDir: string;
  let workspaceDir: string;
  let hostBridge: StdioNativeHostBridge;
  let harnessBundleJs: string;
  let sidePanelCss: string;

  test.beforeAll(async () => {
    const repoRoot = resolve(__dirname, '../..');
    tempRoot = mkdtempSync(join(tmpdir(), 'gcb-e2e-'));
    hostDataDir = join(tempRoot, 'host-data');
    workspaceDir = join(tempRoot, 'demo-ts-calculator');
    mkdirSync(hostDataDir, { recursive: true });
    mkdirSync(join(workspaceDir, 'src'), { recursive: true });

    writeFileSync(
      join(workspaceDir, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { strict: true } }, null, 2),
    );
    writeFileSync(
      join(workspaceDir, 'src/calculator.mjs'),
      'export function add(a, b) {\n  return a - b;\n}\n',
    );
    writeFileSync(
      join(workspaceDir, 'src/calculator.test.mjs'),
      "import assert from 'node:assert/strict';\nimport { add } from './calculator.mjs';\nassert.equal(add(2, 3), 5, '2 + 3 must equal 5');\nconsole.log('PASS: calculator.test.mjs');\n",
    );

    const hostBinary = resolve(repoRoot, 'host/target/debug/gcb-host');
    hostBridge = new StdioNativeHostBridge(hostBinary, hostDataDir, workspaceDir);

    sidePanelCss = readFileSync(
      resolve(repoRoot, 'extension/entrypoints/sidepanel/style.css'),
      'utf-8',
    );

    const entryCode = `
      import { DomGeminiAdapter } from './src/adapter/index.ts';
      import { AgentRuntime } from './src/agent/loop.ts';
      import { NativeHostClient } from './src/native/client.ts';
      import { NativeTransport } from './src/native/transport.ts';
      import { IndexedDbCheckpointStore } from './src/storage/indexeddb.ts';
      import { mountSidePanelApp } from './entrypoints/sidepanel/ui.ts';

      window.__bootGcbE2E = async () => {
        const geminiDoc = document;
        const listeners = new Set();
        const transport = new NativeTransport(() => ({
          postMessage(msg) {
            window.__nodeNativeRpc(msg).then((resp) => {
              for (const cb of listeners) cb(resp);
            });
          },
          disconnect() {},
          onMessage: { addListener(cb) { listeners.add(cb); } },
          onDisconnect: { addListener() {} },
        }));

        const hostClient = new NativeHostClient(transport);
        const store = new IndexedDbCheckpointStore();
        await store.clearAll();

        const adapter = new DomGeminiAdapter({
          doc: geminiDoc,
          win: window,
          documentId: 'doc-e2e-1',
          debounceMs: 30,
          stabilityCheckMs: 50,
        });

        const runtime = new AgentRuntime(adapter, hostClient, store, { jobPollIntervalMs: 50 });
        let hostInfo = await hostClient.hello();
        let workspaces = await hostClient.listWorkspaces();
        let prefs = { mode: 'edit', autoSend: true, selectedWorkspaceId: null, agentAllowedCommands: [] };

        const sideRoot = document.getElementById('sidepanel-mount');
        const buildState = async () => {
          const snap = await adapter.snapshot();
          return {
            hostConnected: true,
            hostError: null,
            hostInfo,
            workspaces,
            preferences: prefs,
            activeTabGemini: {
              tabId: 1,
              conversationKey: snap.conversationKey,
              documentId: snap.documentId,
              generating: snap.generating,
              hasDraft: snap.draft.length > 0,
            },
            checkpoint: runtime.getCheckpoint(),
          };
        };

        const ui = mountSidePanelApp(sideRoot, {
          async checkConnection() {
            hostInfo = await hostClient.hello();
            ui.updateState(await buildState());
          },
          async pickWorkspace() {
            const ws = await hostClient.pickWorkspace(true);
            workspaces = await hostClient.listWorkspaces();
            prefs = { ...prefs, selectedWorkspaceId: ws.workspaceId };
            ui.updateState(await buildState());
          },
          async selectWorkspace(id) {
            prefs = { ...prefs, selectedWorkspaceId: id };
            ui.updateState(await buildState());
          },
          async revokeWorkspace(id) {
            await hostClient.revokeWorkspace(id);
            workspaces = await hostClient.listWorkspaces();
            ui.updateState(await buildState());
          },
          async updatePreferences(patch) {
            prefs = { ...prefs, ...patch };
            await runtime.setPreferences(patch);
            ui.updateState(await buildState());
          },
          async startTask(userTask) {
            const wsId = prefs.selectedWorkspaceId || workspaces[0]?.workspaceId;
            await runtime.startTask({
              tabId: 1,
              workspaceId: wsId,
              userTask,
              mode: prefs.mode,
              autoSend: prefs.autoSend,
            });
            ui.updateState(await buildState());
          },
          async confirmSend() {
            await runtime.confirmAndSendPending();
            ui.updateState(await buildState());
          },
          async sendProtocolReminder() {
            await runtime.sendProtocolReminder();
            ui.updateState(await buildState());
          },
          async decideApproval(decision) {
            await runtime.decideApproval(decision);
            ui.updateState(await buildState());
          },
          async pause() {
            await runtime.pause();
            ui.updateState(await buildState());
          },
          async resume() {
            await runtime.resume();
            ui.updateState(await buildState());
          },
          async stop() {
            await runtime.stop();
            ui.updateState(await buildState());
          },
          async exportLogs() {
            const cp = runtime.getCheckpoint();
            return JSON.stringify(await hostClient.exportLogs(cp?.sessionId), null, 2);
          },
          async clearLogs() {
            await hostClient.clearLogs();
            ui.updateState(await buildState());
          },
        });

        runtime.subscribe(async () => {
          ui.updateState(await buildState());
        });

        ui.updateState(await buildState());
        window.__gcbRuntime = runtime;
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
    harnessBundleJs = built.outputFiles[0]!.text;
  });

  test.afterAll(() => {
    hostBridge?.close();
    if (tempRoot) {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test('executes real file read, preview/approval diff edit, failing->passing test run, and captures UI screenshots', async ({
    page,
  }) => {
    const screenshotDir = process.env.GCB_SCREENSHOT_DIR || join(tempRoot, 'screenshots');
    mkdirSync(screenshotDir, { recursive: true });

    await page.exposeFunction(
      '__nodeNativeRpc',
      (req: { v: number; id: string; method: string; params?: Record<string, unknown> }) =>
        hostBridge.sendFrame(req),
    );

    const mockPageHtml = `
      <!doctype html>
      <html lang="zh-CN">
        <head>
          <meta charset="UTF-8" />
          <style>${sidePanelCss}</style>
          <style>
            .workbench {
              display: grid;
              grid-template-columns: 1fr 390px;
              min-height: 100vh;
              background: #0b0d13;
            }
            .gemini-pane {
              padding: 20px 24px;
              border-right: 1px solid #232836;
              display: flex;
              flex-direction: column;
              gap: 14px;
            }
            .gemini-header {
              display: flex;
              justify-content: space-between;
              align-items: center;
              padding-bottom: 10px;
              border-bottom: 1px solid #232836;
            }
            .gemini-chat {
              flex: 1;
              display: flex;
              flex-direction: column;
              gap: 10px;
              overflow-y: auto;
              max-height: 580px;
            }
            user-query, model-response {
              display: block;
              padding: 10px 12px;
              border-radius: 8px;
              font-size: 12px;
              white-space: pre-wrap;
              word-break: break-all;
            }
            user-query {
              background: #1a2234;
              border: 1px solid #2d3b59;
            }
            model-response {
              background: #141822;
              border: 1px solid #262c3d;
              font-family: 'JetBrains Mono', monospace;
            }
            .gemini-composer {
              display: flex;
              gap: 8px;
              align-items: center;
            }
            .gemini-composer [role="textbox"] {
              flex: 1;
              min-height: 40px;
              max-height: 90px;
              overflow: auto;
              padding: 8px 10px;
              background: #151924;
              border: 1px solid #2a3040;
              border-radius: 8px;
            }
            .sidepanel-pane {
              background: #0f1117;
            }
          </style>
        </head>
        <body>
          <div class="workbench">
            <main class="gemini-pane">
              <div class="gemini-header">
                <strong>Gemini Web (Session · conv:e2e-demo)</strong>
                <span class="gcb-pill">Gemini 2.5 Pro</span>
              </div>
              <div id="conversation" class="gemini-chat">
                <model-response data-message-id="a-init">已准备就绪，等待本地编程任务。</model-response>
              </div>
              <div class="gemini-composer">
                <rich-textarea style="flex:1;display:flex;">
                  <div role="textbox" contenteditable="true"></div>
                </rich-textarea>
                <button class="gcb-btn gcb-btn-primary" aria-label="发送消息" id="gemini-send">发送</button>
                <button class="gcb-btn" aria-label="停止生成" id="gemini-stop" hidden>停止</button>
              </div>
            </main>
            <aside class="sidepanel-pane" id="sidepanel-mount"></aside>
          </div>
        </body>
      </html>
    `;

    await page.route('https://gemini.google.com/**', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        body: mockPageHtml,
      });
    });

    await page.goto('https://gemini.google.com/app/e2e-demo');

    await page.evaluate(() => {
      const sendBtn = document.getElementById('gemini-send')!;
      const box = document.querySelector<HTMLElement>('[role="textbox"]')!;
      const conv = document.getElementById('conversation')!;
      let turnSeq = 0;
      sendBtn.addEventListener('click', () => {
        const val = (box.textContent ?? '').trim();
        if (!val) return;
        const u = document.createElement('user-query');
        u.setAttribute('data-message-id', `u-${++turnSeq}`);
        u.textContent = val;
        conv.appendChild(u);
        box.textContent = '';
      });
    });

    await page.addScriptTag({ content: harnessBundleJs });
    await page.evaluate(() => (window as unknown as { __bootGcbE2E: () => Promise<void> }).__bootGcbE2E());

    await page.getByTestId('btn-switch-project').click();
    await page.getByTestId('btn-pick-workspace').click();
    await expect(page.getByTestId('card-status')).toContainText('demo-ts-calculator');

    await page.screenshot({ path: join(screenshotDir, '01-connected-idle.png') });

    await page
      .getByTestId('input-task')
      .fill('运行 src/calculator.test.mjs 定位失败原因，修复 calculator.mjs 并重新运行单测验证。');
    await page.getByTestId('btn-start-task').click();
    await expect(page.getByTestId('status-headline')).toContainText('等待 Gemini 回复 · 第 1/30 轮');

    const sessionId = await page.evaluate(() => {
      const queries = Array.from(document.querySelectorAll('user-query'));
      const last = queries[queries.length - 1]?.textContent ?? '';
      const m = last.match(/session="([^"]+)"/);
      return m?.[1] ?? '';
    });
    expect(sessionId).toMatch(/^s-/);

    const emitGeminiReply = async (gcbObj: Record<string, unknown>) => {
      await page.evaluate((payload) => {
        const conv = document.getElementById('conversation')!;
        const el = document.createElement('model-response');
        el.setAttribute('data-message-id', `a-${Date.now()}`);
        el.textContent = '```gcb\n' + JSON.stringify(payload) + '\n```';
        conv.appendChild(el);
      }, gcbObj);
    };

    await emitGeminiReply({
      v: 1,
      type: 'calls',
      session: sessionId,
      request: 'r1',
      round: 1,
      calls: [
        {
          id: 'c1',
          name: 'read_files',
          args: {
            files: [{ path: 'src/calculator.mjs' }, { path: 'src/calculator.test.mjs' }],
          },
        },
      ],
    });
    await expect(page.getByTestId('status-headline')).toContainText('第 2/30 轮');

    const calcHash = await page.evaluate(() => {
      const queries = Array.from(document.querySelectorAll('user-query'));
      const last = queries[queries.length - 1]?.textContent ?? '';
      const m = last.match(/"hash":"(sha256:[a-f0-9]+)"/);
      return m?.[1] ?? '';
    });
    expect(calcHash).toMatch(/^sha256:[a-f0-9]{64}$/);

    const nodeBin = process.execPath;
    await emitGeminiReply({
      v: 1,
      type: 'calls',
      session: sessionId,
      request: 'r2',
      round: 2,
      calls: [
        {
          id: 'c1',
          name: 'run_command',
          args: { program: nodeBin, args: ['src/calculator.test.mjs'] },
        },
      ],
    });
    await expect(page.getByTestId('card-approval')).toBeVisible();
    await page.getByTestId('btn-approve-once').click();
    await expect(page.getByTestId('status-headline')).toContainText('第 3/30 轮');
    await expect(page.getByTestId('test-status')).toContainText('尚未通过');

    await emitGeminiReply({
      v: 1,
      type: 'calls',
      session: sessionId,
      request: 'r3',
      round: 3,
      calls: [
        {
          id: 'c1',
          name: 'edit_files',
          args: {
            edits: [
              {
                path: 'src/calculator.mjs',
                oldText: 'return a - b;',
                newText: 'return a + b;',
                expectedHash: calcHash,
              },
            ],
          },
        },
      ],
    });
    await expect(page.getByTestId('card-approval')).toBeVisible();
    await page.getByTestId('btn-approval-preview').click();
    await expect(page.getByTestId('approval-detail-preview')).toContainText('+return a + b;');

    await page.screenshot({ path: join(screenshotDir, '02-approval-diff-preview.png') });

    await page.getByTestId('btn-approve-once').click();
    await expect(page.getByTestId('status-headline')).toContainText('第 4/30 轮');

    const updatedDiskContent = readFileSync(join(workspaceDir, 'src/calculator.mjs'), 'utf-8');
    expect(updatedDiskContent).toContain('return a + b;');

    await emitGeminiReply({
      v: 1,
      type: 'calls',
      session: sessionId,
      request: 'r4',
      round: 4,
      calls: [
        {
          id: 'c1',
          name: 'run_command',
          args: { program: nodeBin, args: ['src/calculator.test.mjs'] },
        },
      ],
    });
    await expect(page.getByTestId('card-approval')).toBeVisible();
    await page.getByTestId('btn-approve-once').click();
    await expect(page.getByTestId('status-headline')).toContainText('第 5/30 轮');
    await expect(page.getByTestId('test-status')).toContainText('已通过');

    await emitGeminiReply({
      v: 1,
      type: 'done',
      session: sessionId,
      request: 'r5',
      round: 5,
      summary: '已将 src/calculator.mjs 中的减法运算符修复为加法，并通过单元测试验证。',
      tests: 'passed',
    });

    await expect(page.getByTestId('status-headline')).toContainText('任务已完成');
    await expect(page.getByTestId('done-summary')).toContainText('减法运算符修复为加法');
    await page.getByTestId('btn-view-changes').click();
    await expect(page.getByTestId('modified-files-list')).toContainText('M  src/calculator.mjs');

    await page.screenshot({ path: join(screenshotDir, '03-completed-with-changes.png') });
  });
});
