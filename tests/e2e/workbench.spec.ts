import { readFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import esbuild from 'esbuild';

test.describe('V2 Primary 3-Pane AI Coding Workbench E2E', () => {
  test.use({ viewport: { width: 1380, height: 860 } });

  let bundleJs: string;
  let workbenchCss: string;

  test.beforeAll(async () => {
    const repoRoot = resolve(__dirname, '../..');
    workbenchCss = readFileSync(
      resolve(repoRoot, 'extension/entrypoints/workbench/style.css'),
      'utf-8',
    );

    const entryCode = `
      import { mountWorkbenchApp } from './entrypoints/workbench/ui.ts';
      window.__bootWorkbenchE2E = (st) => {
        const ui = mountWorkbenchApp(document.getElementById('workbench-app'), {
          async openSetupPage() {},
          async openActivityPage() {},
          async focusGeminiTab() {},
          async pickWorkspace() {},
          async selectWorkspace() {},
          async updatePreferences() {},
          async startTask() {},
          async enqueueSteering() {},
          async confirmSend() {},
          async decideApproval() {},
          async pause() {},
          async resume() {},
          async stop() {},
          async requestCompaction() { return '# 会话交接摘要\\n- 已完成核心修复'; },
          async restoreLatestCheckpoint() { return ['lib/core/calculator.dart']; },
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

  test('renders 3-pane workbench with clean Markdown prose, Chain Fold tools, Walkthrough, and Diff Review pane', async ({
    page,
  }) => {
    const screenshotDir =
      process.env.GCB_SCREENSHOT_DIR ||
      resolve(__dirname, '../../extension/test-results/workbench-screenshots');
    mkdirSync(screenshotDir, { recursive: true });

    const html = `
      <!doctype html>
      <html lang="zh-CN">
        <head>
          <meta charset="UTF-8" />
          <title>Gemini Coding Bridge · AI 编程工作台</title>
          <style>${workbenchCss}</style>
        </head>
        <body><div id="workbench-app"></div></body>
      </html>
    `;

    await page.route('https://gemini.google.com/gcb-workbench-preview', async (route) => {
      await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    });

    await page.goto('https://gemini.google.com/gcb-workbench-preview');
    await page.addScriptTag({ content: bundleJs });

    const now = Date.now();
    await page.evaluate(
      (st) => (window as unknown as { __bootWorkbenchE2E: (s: unknown) => void }).__bootWorkbenchE2E(st),
      {
        hostConnected: true,
        hostError: null,
        hostInfo: {
          hostName: 'com.geminicoding.bridge',
          hostVersion: '0.1.0',
          protocolVersion: 1,
          os: 'windows',
          arch: 'x86_64',
          maxFrameBytes: 262144,
          capabilities: ['fs', 'jobs', 'snapshots'],
          privilegeNotice: '以当前用户权限运行',
        },
        workspaces: [
          {
            workspaceId: 'ws-conjure',
            name: 'conjure',
            displayHint: 'D:\\workspace\\conjure',
            allowSendToGemini: true,
            lastUsedAtMs: now,
          },
        ],
        preferences: { mode: 'edit', autoSend: true, selectedWorkspaceId: 'ws-conjure', agentAllowedCommands: [] },
        activeTabGemini: { tabId: 1, conversationKey: 'conv:demo', documentId: 'd1', generating: false, hasDraft: false },
        checkpoint: {
          sessionId: 's-v2-demo',
          projectName: 'conjure',
          os: 'windows',
          binding: { tabId: 1, documentId: 'd1', conversationKey: 'conv:demo', workspaceId: 'ws-conjure' },
          mode: 'edit',
          autoSend: true,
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
          currentActivity: '已修复 lib/core/calculator.dart 并通过 dart test 验证',
          phaseStartedAtMs: now - 3000,
          recentSummary: '任务完成 · 修改 1 个文件',
          modifiedFiles: ['lib/core/calculator.dart'],
          testStatus: 'passed',
          pauseReason: null,
          aiQuestion: null,
          finalSummary: '已将 `add()` 中的减法运算符修复为加法，并重新运行单元测试全部通过。',
          logs: [
            {
              id: 'l1',
              timestampMs: now - 60_000,
              round: 1,
              kind: 'tool',
              toolName: 'read_files',
              status: 'ok',
              durationMs: 22,
              summary: '读取 lib/core/calculator.dart 等 2 个文件',
              targetPaths: ['lib/core/calculator.dart', 'test/calculator_test.dart'],
            },
            {
              id: 'l2',
              timestampMs: now - 35_000,
              round: 2,
              kind: 'tool',
              toolName: 'edit_files',
              status: 'ok',
              durationMs: 14,
              summary: '写入修改：lib/core/calculator.dart',
              targetPaths: ['lib/core/calculator.dart'],
              diff: '--- a/lib/core/calculator.dart\n+++ b/lib/core/calculator.dart\n@@ -6,5 +6,5 @@\n int add(int a, int b) {\n-  return a - b;\n+  return a + b;\n }\n',
            },
            {
              id: 'l3',
              timestampMs: now - 12_000,
              round: 3,
              kind: 'tool',
              toolName: 'run_command',
              status: 'ok',
              durationMs: 1520,
              exitCode: 0,
              summary: '执行本地命令：dart test test/calculator_test.dart',
              commandLine: 'dart test test/calculator_test.dart',
              stdout: '00:01 +1: add() returns sum of two integers\n00:01 +1: All tests passed!\n',
            },
          ],
          messages: [
            {
              id: 'm-1',
              role: 'user',
              round: 1,
              timestampMs: now - 70_000,
              parts: [{ kind: 'text', text: '排查 @test/calculator_test.dart 失败原因，修复 @lib/core/calculator.dart 后重新跑绿。' }],
            },
            {
              id: 'm-2',
              role: 'assistant',
              round: 1,
              timestampMs: now - 58_000,
              parts: [
                { kind: 'text', text: '我先读取 `lib/core/calculator.dart` 与对应单测文件，确认失败原因。' },
                {
                  kind: 'tool_chain',
                  items: [
                    { id: 'c1', toolName: 'read_files', summary: '读取 lib/core/calculator.dart 等 2 个文件', status: 'ok', durationMs: 22 },
                    { id: 'c2', toolName: 'search', summary: '搜索代码：add(', status: 'ok', durationMs: 16 },
                  ],
                },
              ],
            },
            {
              id: 'm-3',
              role: 'assistant',
              round: 2,
              timestampMs: now - 34_000,
              parts: [
                { kind: 'text', text: '已定位问题：`add(int a, int b)` 误写为 `return a - b;`。我先修改源码并运行测试验证。' },
                {
                  kind: 'tool_card',
                  item: {
                    id: 'c3',
                    toolName: 'edit_files',
                    summary: '写入修改：lib/core/calculator.dart',
                    status: 'ok',
                    durationMs: 14,
                    targetPaths: ['lib/core/calculator.dart'],
                  },
                },
                {
                  kind: 'tool_card',
                  item: {
                    id: 'c4',
                    toolName: 'run_command',
                    summary: '执行本地命令：dart test test/calculator_test.dart',
                    status: 'ok',
                    durationMs: 1520,
                    exitCode: 0,
                    commandLine: 'dart test test/calculator_test.dart',
                  },
                },
              ],
            },
            {
              id: 'm-4',
              role: 'assistant',
              round: 4,
              timestampMs: now - 5_000,
              parts: [
                {
                  kind: 'walkthrough',
                  summary: '已将 `lib/core/calculator.dart` 中的减法运算符修复为加法，并通过 `dart test` 全部单测验证。',
                  modifiedFiles: ['lib/core/calculator.dart'],
                  testStatus: 'passed',
                  rounds: 4,
                },
              ],
            },
          ],
          streamingText: null,
          streamingInFence: false,
          steeringQueue: [],
          updatedAtMs: now,
        },
      },
    );

    await expect(page.getByTestId('wb-tool-chain')).toContainText('已探索项目 · 执行 2 项只读工具');
    await expect(page.getByTestId('wb-walkthrough-card')).toContainText('任务闭环完成');
    await expect(page.getByTestId('wb-right-body')).toContainText('+  return a + b;');
    await page.screenshot({ path: join(screenshotDir, 'v2-workbench-02-active-conversation-diff.png') });
  });
});
