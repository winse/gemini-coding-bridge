import { readFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import esbuild from 'esbuild';

test.describe('Full-Screen Activity & Call Audit Inspector E2E', () => {
  test.use({ viewport: { width: 1280, height: 820 } });

  let bundleJs: string;
  let activityCss: string;

  test.beforeAll(async () => {
    const repoRoot = resolve(__dirname, '../..');
    activityCss = readFileSync(
      resolve(repoRoot, 'extension/entrypoints/activity/style.css'),
      'utf-8',
    );

    const entryCode = `
      import { mountActivityPageApp } from './entrypoints/activity/ui.ts';
      window.__mountActivityDemo = (st) => {
        const ui = mountActivityPageApp(document.getElementById('activity-app'), {
          async refreshState() { return st; },
          async exportHostLogs() { return JSON.stringify(st.checkpoint, null, 2); },
        });
        ui.updateState(st);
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
    bundleJs = built.outputFiles[0]!.text;
  });

  test('displays structured command inputs, exit codes, separated stdout/stderr, and colorized diffs', async ({
    page,
  }) => {
    const screenshotDir =
      process.env.GCB_SCREENSHOT_DIR ||
      resolve(__dirname, '../../extension/test-results/activity-screenshots');
    mkdirSync(screenshotDir, { recursive: true });

    const html = `
      <!doctype html>
      <html lang="zh-CN">
        <head>
          <meta charset="UTF-8" />
          <title>Gemini Coding Bridge · 活动记录与调用审计台</title>
          <style>${activityCss}</style>
        </head>
        <body><div id="activity-app"></div></body>
      </html>
    `;

    await page.route('https://gemini.google.com/gcb-activity-preview', async (route) => {
      await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    });

    await page.goto('https://gemini.google.com/gcb-activity-preview');
    await page.addScriptTag({ content: bundleJs });

    const now = Date.now();
    await page.evaluate(
      (st) => (window as unknown as { __mountActivityDemo: (s: unknown) => void }).__mountActivityDemo(st),
      {
        hostConnected: true,
        hostError: null,
        hostInfo: null,
        workspaces: [],
        preferences: { mode: 'edit', autoSend: false, selectedWorkspaceId: 'ws-conjure', agentAllowedCommands: [] },
        activeTabGemini: null,
        checkpoint: {
          sessionId: 's-484429f59f73',
          projectName: 'conjure',
          os: 'windows',
          binding: { tabId: 1, documentId: 'd1', conversationKey: 'conv:demo', workspaceId: 'ws-conjure' },
          mode: 'edit',
          autoSend: false,
          state: 'COMPLETED',
          round: 4,
          maxRounds: 30,
          requestId: 'r4',
          pendingOutboundText: null,
          pendingNextRequestId: null,
          pendingNextRound: null,
          pendingApproval: null,
          activeJobId: null,
          operations: [],
          recentSummary: '任务完成 · 修改 1 个文件',
          modifiedFiles: ['lib/core/calculator.dart'],
          testStatus: 'passed',
          pauseReason: null,
          aiQuestion: null,
          finalSummary: '已修复 lib/core/calculator.dart 中的减法逻辑并通过 dart test 验证。',
          logs: [
            {
              id: 'a1',
              timestampMs: now - 95_000,
              round: 1,
              kind: 'tool',
              toolName: 'read_files',
              status: 'ok',
              durationMs: 24,
              summary: '读取 lib/core/calculator.dart 等 2 个文件',
              targetPaths: ['lib/core/calculator.dart', 'test/calculator_test.dart'],
              argsJson: JSON.stringify(
                { files: [{ path: 'lib/core/calculator.dart' }, { path: 'test/calculator_test.dart' }] },
                null,
                2,
              ),
              rawOutputJson: JSON.stringify(
                {
                  files: [
                    { path: 'lib/core/calculator.dart', hash: 'sha256:88f1a2...c901', lines: 18 },
                    { path: 'test/calculator_test.dart', hash: 'sha256:41b9e0...77a2', lines: 22 },
                  ],
                },
                null,
                2,
              ),
            },
            {
              id: 'a2',
              timestampMs: now - 68_000,
              round: 2,
              kind: 'tool',
              toolName: 'run_command',
              status: 'error',
              durationMs: 1840,
              exitCode: 1,
              summary: '执行本地命令：dart test test/calculator_test.dart',
              commandLine: 'dart test test/calculator_test.dart',
              argsJson: JSON.stringify({ program: 'dart', args: ['test', 'test/calculator_test.dart'] }, null, 2),
              stdout: '00:01 +0 -1: add() returns sum of two integers [E]\n',
              stderr: 'Expected: <5>\n  Actual: <-1>\n  package:conjure/core/calculator.dart 8:10  add\n',
            },
            {
              id: 'a3',
              timestampMs: now - 42_000,
              round: 3,
              kind: 'approval',
              toolName: 'edit_files',
              status: 'ok',
              durationMs: 12,
              summary: '批准并应用修改：lib/core/calculator.dart (+1/-1)',
              targetPaths: ['lib/core/calculator.dart'],
              argsJson: JSON.stringify(
                {
                  edits: [
                    {
                      path: 'lib/core/calculator.dart',
                      oldText: 'return a - b;',
                      newText: 'return a + b;',
                    },
                  ],
                },
                null,
                2,
              ),
              diff: '--- a/lib/core/calculator.dart\n+++ b/lib/core/calculator.dart\n@@ -6,5 +6,5 @@\n int add(int a, int b) {\n-  return a - b;\n+  return a + b;\n }\n',
            },
            {
              id: 'a4',
              timestampMs: now - 15_000,
              round: 4,
              kind: 'tool',
              toolName: 'run_command',
              status: 'ok',
              durationMs: 1620,
              exitCode: 0,
              summary: '执行本地命令：dart test test/calculator_test.dart',
              commandLine: 'dart test test/calculator_test.dart',
              argsJson: JSON.stringify({ program: 'dart', args: ['test', 'test/calculator_test.dart'] }, null, 2),
              stdout: '00:01 +1: add() returns sum of two integers\n00:01 +1: All tests passed!\n',
              stderr: '',
            },
          ],
          updatedAtMs: now,
        },
      },
    );

    // Screenshot 1: Command Execution Output & Exit Code View
    await expect(page.getByTestId('detail-command-line')).toContainText('dart test test/calculator_test.dart');
    await expect(page.getByTestId('detail-tab-content')).toContainText('All tests passed!');
    await page.screenshot({ path: join(screenshotDir, 'activity-01-command-detail.png') });

    // Click the edit_files approval entry (index 1 in reverse order) -> verify colorized Diff view
    await page.getByTestId('timeline-item-1').click();
    await expect(page.locator('.diff-line.add')).toContainText('+  return a + b;');
    await expect(page.locator('.diff-line.del')).toContainText('-  return a - b;');
    await page.screenshot({ path: join(screenshotDir, 'activity-02-diff-audit.png') });
  });
});
