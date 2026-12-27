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

    await expect(page.getByTestId('wb-walkthrough-card')).toContainText('减法运算符修复为加法');
    await expect(page.getByTestId('wb-artifact-links')).toContainText('calculator.dart');
    await expect(page.getByTestId('wb-artifact-links')).toContainText('测试已通过');
    await expect(page.getByTestId('wb-process-toggle')).toContainText('已耗时 1m 5s');
    await page.getByTestId('wb-process-toggle').click();
    await expect(page.getByTestId('wb-tool-chain')).toContainText('已探索 2 项');
    if (await page.locator('.wb-layout.hide-right').count()) {
      await page.getByTestId('wb-btn-toggle-right').click();
    }
    await expect(page.getByTestId('wb-right-body')).toContainText('+  return a + b;');
    await page.screenshot({ path: join(screenshotDir, 'v2-workbench-02-active-conversation-diff.png') });

    // Drag left divider right by +100px and right divider left by -120px
    const leftPane = page.locator('.wb-left');
    const centerPane = page.locator('.wb-center');
    const rightPane = page.locator('.wb-right');
    const leftResizer = page.getByTestId('wb-resizer-left');
    const rightResizer = page.getByTestId('wb-resizer-right');

    const initialLeft = (await leftPane.boundingBox())!.width;
    const initialRight = (await rightPane.boundingBox())!.width;
    const initialCenter = (await centerPane.boundingBox())!.width;
    expect(Math.round(initialLeft)).toBe(248);
    expect(Math.round(initialRight)).toBe(396);

    const lrBox = (await leftResizer.boundingBox())!;
    expect(lrBox.width).toBeGreaterThanOrEqual(6);
    await page.mouse.move(lrBox.x + lrBox.width / 2, lrBox.y + lrBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(lrBox.x + lrBox.width / 2 + 100, lrBox.y + lrBox.height / 2, { steps: 5 });
    await page.mouse.up();

    expect(Math.round((await leftPane.boundingBox())!.width)).toBe(348);
    expect(Math.round((await rightPane.boundingBox())!.width)).toBe(396);
    expect(Math.round((await centerPane.boundingBox())!.width)).toBe(Math.round(initialCenter - 100));

    const rrBox = (await rightResizer.boundingBox())!;
    expect(rrBox.width).toBeGreaterThanOrEqual(6);
    await page.mouse.move(rrBox.x + rrBox.width / 2, rrBox.y + rrBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(rrBox.x + rrBox.width / 2 - 120, rrBox.y + rrBox.height / 2, { steps: 5 });
    await page.mouse.up();

    expect(Math.round((await leftPane.boundingBox())!.width)).toBe(348);
    expect(Math.round((await rightPane.boundingBox())!.width)).toBe(516);
    expect(Math.round((await centerPane.boundingBox())!.width)).toBe(Math.round(initialCenter - 220));

    // Drag right divider well past the old 760px cap: left navigation auto-hides when remaining space < 160px,
    // and right pane can grow all the way up to viewportWidth - MIN_CENTER (1380 - 320 = 1060px).
    const rrBoxWide = (await rightResizer.boundingBox())!;
    await page.mouse.move(rrBoxWide.x + rrBoxWide.width / 2, rrBoxWide.y + rrBoxWide.height / 2);
    await page.mouse.down();
    await page.mouse.move(rrBoxWide.x + rrBoxWide.width / 2 - 460, rrBoxWide.y + rrBoxWide.height / 2, {
      steps: 6,
    });
    await page.mouse.up();

    expect(Math.round((await rightPane.boundingBox())!.width)).toBe(976);
    expect(Math.round((await leftPane.boundingBox())!.width)).toBe(0);
    expect(Math.round((await centerPane.boundingBox())!.width)).toBe(404);
    await expect(page.locator('.wb-layout')).toHaveClass(/auto-hide-left/);
    await expect(page.locator('.wb-topbar-left [data-testid="wb-btn-toggle-left"]')).toBeVisible();

    // Dragging even further left clamps only at center minimum (320px), giving right 1060px
    const rrBoxMax = (await rightResizer.boundingBox())!;
    await page.mouse.move(rrBoxMax.x + rrBoxMax.width / 2, rrBoxMax.y + rrBoxMax.height / 2);
    await page.mouse.down();
    await page.mouse.move(40, rrBoxMax.y + rrBoxMax.height / 2, { steps: 6 });
    await page.mouse.up();

    expect(Math.round((await rightPane.boundingBox())!.width)).toBe(1060);
    expect(Math.round((await centerPane.boundingBox())!.width)).toBe(320);

    // Double-click right divider resets right width and restores docked left navigation automatically
    await rightResizer.dblclick();
    await expect(page.locator('.wb-layout')).not.toHaveClass(/auto-hide-left/);
    expect(Math.round((await leftPane.boundingBox())!.width)).toBe(348);
    expect(Math.round((await rightPane.boundingBox())!.width)).toBe(396);

    // Double-click left divider resets left width back to default
    await leftResizer.dblclick();
    expect(Math.round((await leftPane.boundingBox())!.width)).toBe(248);
    expect(Math.round((await rightPane.boundingBox())!.width)).toBe(396);

    // Narrow viewport (700px >= 320 + 240): left hides automatically while right stays usable
    await page.setViewportSize({ width: 700, height: 860 });
    await expect(page.locator('.wb-layout')).toHaveClass(/auto-hide-left/);
    expect(Math.round((await leftPane.boundingBox())!.width)).toBe(0);
    expect(Math.round((await rightPane.boundingBox())!.width)).toBe(280);
    expect(Math.round((await centerPane.boundingBox())!.width)).toBe(420);
  });

  test('keeps composer and sidebar footer visible inside viewport when chat stream overflows', async ({
    page,
  }) => {
    const viewport = { width: 1280, height: 720 };
    await page.setViewportSize(viewport);

    const html = `
      <!doctype html>
      <html lang="zh-CN">
        <head>
          <meta charset="UTF-8" />
          <title>Gemini Coding Bridge · Overflow Regression</title>
          <style>${workbenchCss}</style>
        </head>
        <body><div id="workbench-app"></div></body>
      </html>
    `;

    await page.route('https://gemini.google.com/gcb-workbench-overflow', async (route) => {
      await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    });

    await page.goto('https://gemini.google.com/gcb-workbench-overflow');
    await page.addScriptTag({ content: bundleJs });

    const now = Date.now();
    const longMessages = Array.from({ length: 12 }, (_, idx) => ({
      id: `m-overflow-${idx}`,
      role: idx % 2 === 0 ? 'user' : 'assistant',
      round: Math.floor(idx / 2) + 1,
      timestampMs: now - (12 - idx) * 10_000,
      parts: [
        {
          kind: 'text',
          text:
            idx % 2 === 0
              ? `第 ${idx + 1} 条测试消息：分析一下当前代码库的核心模块与调用链。`
              : `已读取项目配置与核心数据模型，正在整理第 ${idx + 1} 轮分析结论。\n\n- 适配器层\n- 归档检索层\n- 服务端与前端打包配置`,
        },
      ],
    }));

    const manySubagents = Array.from({ length: 16 }, (_, idx) => ({
      subagentId: `sub_worker_${idx}`,
      role: 'explore',
      title: `探索子任务 ${idx + 1}`,
      status: 'paused',
      isolation: 'shared',
      round: 1,
      maxRounds: 8,
      startedAtMs: now - 180_000,
      finishedAtMs: now - 1_000,
      summary: '等待模型回复超时（180 秒），已暂停任务。',
      currentActivity: '已初始化任务与会话基线',
    }));
    const recentSessions = Array.from({ length: 16 }, (_, idx) => ({
      sessionId: `s-overflow-history-${idx}`,
      platform: 'gemini' as const,
      conversationKey: `conv:overflow-history-${idx}`,
      workspaceId: 'ws-overflow',
      projectName: 'AgentVault',
      title: `历史会话 ${idx + 1}`,
      round: 1,
      state: 'PAUSED' as const,
      summary: '历史会话已暂停，等待继续。',
      startedAtMs: now - (idx + 2) * 60_000,
      updatedAtMs: now - (idx + 2) * 30_000,
    }));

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
            workspaceId: 'ws-overflow',
            name: 'AgentVault',
            displayHint: 'D:\\workspace\\AgentVault',
            allowSendToGemini: true,
            lastUsedAtMs: now,
          },
        ],
        recentSessions,
        preferences: {
          mode: 'edit',
          autoSend: true,
          selectedWorkspaceId: 'ws-overflow',
          agentAllowedCommands: [],
        },
        activeTabGemini: {
          tabId: 1,
          conversationKey: 'conv:overflow',
          documentId: 'd1',
          generating: false,
          hasDraft: false,
        },
        checkpoint: {
          sessionId: 's-overflow',
          projectName: 'AgentVault',
          os: 'windows',
          binding: {
            tabId: 1,
            documentId: 'd1',
            conversationKey: 'conv:overflow',
            workspaceId: 'ws-overflow',
          },
          mode: 'edit',
          autoSend: true,
          state: 'SEND_RESULT',
          round: 6,
          maxRounds: 30,
          requestId: 'r6',
          pendingOutboundText: '{"v":1,"type":"results"}',
          pendingNextRequestId: 'r7',
          pendingNextRound: 7,
          pendingApproval: null,
          activeJobId: null,
          operations: [],
          currentActivity: '已从检查点恢复任务状态，请确认是否继续完成闭环',
          phaseStartedAtMs: now - 3000,
          recentSummary: '待确认发送下一轮',
          modifiedFiles: Array.from({ length: 16 }, (_, idx) => 'src/overflow-' + idx + '.ts'),
          testStatus: 'not_run',
          pauseReason: null,
          aiQuestion: null,
          finalSummary: null,
          subagents: manySubagents,
          logs: Array.from({ length: 16 }, (_, idx) => ({ id: 'l-overflow-' + idx, timestampMs: now - (idx + 1) * 10_000, round: idx + 1, kind: 'tool' as const, toolName: 'edit_files', status: 'ok' as const, summary: '写入溢出测试文件 ' + (idx + 1), targetPaths: ['src/overflow-' + idx + '.ts'], diff: '--- a/src/overflow-' + idx + '.ts\\n+++ b/src/overflow-' + idx + '.ts\\n@@\\n-const before = ' + idx + ';\\n+const after = ' + (idx + 1) + ';\\n' })),
          messages: longMessages,
          streamingText: null,
          streamingInFence: false,
          steeringQueue: [],
          updatedAtMs: now,
        },
      },
    );

    await page.getByTestId('wb-btn-toggle-right').click();
    await expect(page.locator('.wb-right')).toBeVisible();
    const metrics = await page.evaluate(() => {
      const rect = (sel: string) => {
        const el = document.querySelector<HTMLElement>(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          top: r.top,
          bottom: r.bottom,
          height: r.height,
          clientHeight: el.clientHeight,
          scrollHeight: el.scrollHeight,
          scrollTop: el.scrollTop,
        };
      };
      return {
        viewportHeight: window.innerHeight,
        layout: rect('.wb-layout'),
        left: rect('.wb-left'),
        leftList: rect('.wb-session-list'),
        leftFooter: rect('.wb-left-footer'),
        center: rect('.wb-center'),
        topbar: rect('.wb-topbar'),
        stream: rect('.wb-stream'),
        composerWrap: rect('.wb-composer-wrap'),
        composerInput: rect('[data-testid="wb-composer-input"]'),
        composerSubmit: rect('[data-testid="wb-composer-submit"]'),
        right: rect('.wb-right'),
        rightBody: rect('.wb-right-body'),
      };
    });

    expect(metrics.center!.height).toBeLessThanOrEqual(viewport.height);
    expect(metrics.left!.height).toBeLessThanOrEqual(viewport.height);
    expect(metrics.right!.height).toBeLessThanOrEqual(viewport.height);
    expect(metrics.stream!.scrollHeight).toBeGreaterThan(metrics.stream!.clientHeight);
    expect(metrics.leftList!.scrollHeight).toBeGreaterThan(metrics.leftList!.clientHeight);
    expect(metrics.rightBody!.scrollHeight).toBeGreaterThan(metrics.rightBody!.clientHeight);
    expect(metrics.composerInput!.top).toBeGreaterThanOrEqual(0);
    expect(metrics.composerInput!.bottom).toBeLessThanOrEqual(viewport.height);
    expect(metrics.composerSubmit!.bottom).toBeLessThanOrEqual(viewport.height);
    expect(metrics.composerWrap!.bottom).toBeLessThanOrEqual(viewport.height);
    expect(metrics.leftFooter!.bottom).toBeLessThanOrEqual(viewport.height);
    expect(metrics.topbar!.height).toBe(48);

    const screenshotDir =
      process.env.GCB_SCREENSHOT_DIR ||
      resolve(__dirname, '../../extension/test-results/workbench-screenshots');
    mkdirSync(screenshotDir, { recursive: true });
    await page.screenshot({ path: join(screenshotDir, 'v2-workbench-03-overflow-composer-visible.png') });
  });

  test('allows unlimited right inspector width while auto-hiding left navigation into overlay when space is tight', async ({
    page,
  }) => {
    const repoRoot = resolve(__dirname, '../..');
    const uxPolishCss = readFileSync(
      resolve(repoRoot, 'extension/entrypoints/workbench/ux-polish.css'),
      'utf-8',
    );
    await page.setViewportSize({ width: 1380, height: 860 });

    const html = `
      <!doctype html>
      <html lang="zh-CN">
        <head>
          <meta charset="UTF-8" />
          <title>Gemini Coding Bridge · Unlimited Right Pane E2E</title>
          <style>${workbenchCss}\n${uxPolishCss}</style>
        </head>
        <body><div id="workbench-app"></div></body>
      </html>
    `;

    await page.route('https://gemini.google.com/gcb-workbench-wide-right', async (route) => {
      await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    });

    await page.goto('https://gemini.google.com/gcb-workbench-wide-right');
    await page.addScriptTag({ content: bundleJs });

    const now = Date.now();
    await page.evaluate(
      (st) => (window as unknown as { __bootWorkbenchE2E: (s: unknown) => void }).__bootWorkbenchE2E(st),
      {
        hostConnected: true,
        hostError: null,
        hostInfo: null,
        workspaces: [
          {
            workspaceId: 'ws-wide',
            name: 'gemini-coding-bridge',
            displayHint: 'E:\\winsegit\\gemini-coding-bridge',
            allowSendToGemini: true,
            lastUsedAtMs: now,
          },
        ],
        preferences: {
          mode: 'agent',
          autoSend: true,
          selectedWorkspaceId: 'ws-wide',
          agentAllowedCommands: [],
        },
        activeTabGemini: {
          tabId: 1,
          conversationKey: 'conv:wide',
          documentId: 'd1',
          generating: false,
          hasDraft: false,
        },
        checkpoint: null,
      },
    );

    // Open right inspector
    await page.getByTestId('wb-btn-toggle-right').click();

    const layout = page.locator('.wb-layout');
    const leftPane = page.locator('.wb-left');
    const centerPane = page.locator('.wb-center');
    const rightPane = page.locator('.wb-right');
    const rightResizer = page.getByTestId('wb-resizer-right');

    // Drag right pane to 960px (well past old 760px cap): remaining for left = 1380 - 320 - 960 = 100 < 160 -> auto-hide left
    const rrStart = (await rightResizer.boundingBox())!;
    await page.mouse.move(rrStart.x + rrStart.width / 2, rrStart.y + rrStart.height / 2);
    await page.mouse.down();
    await page.mouse.move(1380 - 960, rrStart.y + rrStart.height / 2, { steps: 8 });
    await page.mouse.up();

    await expect(layout).toHaveClass(/auto-hide-left/);
    expect(Math.round((await rightPane.boundingBox())!.width)).toBe(960);
    expect(Math.round((await leftPane.boundingBox())!.width)).toBe(0);
    expect(Math.round((await centerPane.boundingBox())!.width)).toBe(420);

    // Topbar left toggle opens left sidebar as a visible floating overlay drawer above the wide right pane
    const topLeftToggle = page.locator('.wb-topbar-left [data-testid="wb-btn-toggle-left"]');
    await expect(topLeftToggle).toBeVisible();
    await topLeftToggle.click();
    await expect(layout).toHaveClass(/left-overlay-open/);
    const overlayBox = (await leftPane.boundingBox())!;
    expect(Math.round(overlayBox.width)).toBeGreaterThanOrEqual(220);
    await expect(leftPane).toHaveCSS('opacity', '1');
    await expect(leftPane).toHaveCSS('pointer-events', 'auto');
    await expect(leftPane).toHaveCSS('position', 'absolute');

    // Clicking backdrop dismisses the overlay drawer
    await page.getByTestId('wb-left-backdrop').click();
    await expect(layout).not.toHaveClass(/left-overlay-open/);

    // Dragging right pane all the way left clamps cleanly at 1380 - 320 = 1060px
    const rrWide = (await rightResizer.boundingBox())!;
    await page.mouse.move(rrWide.x + rrWide.width / 2, rrWide.y + rrWide.height / 2);
    await page.mouse.down();
    await page.mouse.move(20, rrWide.y + rrWide.height / 2, { steps: 6 });
    await page.mouse.up();
    expect(Math.round((await rightPane.boundingBox())!.width)).toBe(1060);
    expect(Math.round((await centerPane.boundingBox())!.width)).toBe(320);

    // Double-click right divider resets right pane and automatically restores docked left navigation
    await rightResizer.dblclick();
    await expect(layout).not.toHaveClass(/auto-hide-left/);
    expect(Math.round((await leftPane.boundingBox())!.width)).toBe(248);
    expect(Math.round((await rightPane.boundingBox())!.width)).toBe(396);
  });
});
