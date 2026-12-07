import { readFileSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import esbuild from 'esbuild';

test.describe('SidePanel Turn Ownership & Live Feedback Visual Verification', () => {
  test.use({ viewport: { width: 420, height: 680 } });

  let bundleJs: string;
  let sidePanelCss: string;

  test.beforeAll(async () => {
    const repoRoot = resolve(__dirname, '../..');
    sidePanelCss = readFileSync(
      resolve(repoRoot, 'extension/entrypoints/sidepanel/style.css'),
      'utf-8',
    );

    const entryCode = `
      import { mountSidePanelApp } from './entrypoints/sidepanel/ui.ts';
      window.__mountFeedbackDemo = (initialState) => {
        const root = document.getElementById('app');
        const ui = mountSidePanelApp(root, {
          async openSetupPage() {},
          async checkConnection() {},
          async pickWorkspace() {},
          async selectWorkspace() {},
          async revokeWorkspace() {},
          async updatePreferences() {},
          async startTask() {},
          async confirmSend() {
            window.__confirmSendClicked = true;
          },
          async sendProtocolReminder() {},
          async decideApproval() {},
          async pause() {},
          async resume() {},
          async stop() {},
          async exportLogs() { return '{}'; },
          async clearLogs() {},
        });
        ui.updateState(initialState);
        window.__updateFeedbackState = (next) => ui.updateState(next);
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

  test('renders unmistakable Need-User-Send banner and transitions to pulsing Auto-Running AI banner', async ({
    page,
  }) => {
    const screenshotDir =
      process.env.GCB_SCREENSHOT_DIR ||
      resolve(__dirname, '../../extension/test-results/feedback-screenshots');
    mkdirSync(screenshotDir, { recursive: true });

    const html = `
      <!doctype html>
      <html lang="zh-CN">
        <head>
          <meta charset="UTF-8" />
          <style>${sidePanelCss}</style>
        </head>
        <body><div id="app"></div></body>
      </html>
    `;

    await page.route('https://gemini.google.com/gcb-feedback-preview', async (route) => {
      await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    });

    await page.goto('https://gemini.google.com/gcb-feedback-preview');
    await page.addScriptTag({ content: bundleJs });

    const now = Date.now();
    const baseState = {
      hostConnected: true,
      hostError: null,
      hostInfo: {
        hostName: 'com.geminicoding.bridge',
        hostVersion: '0.1.0',
        protocolVersion: 1,
        os: 'windows',
        arch: 'x86_64',
        maxFrameBytes: 262144,
        capabilities: ['fs', 'jobs', 'git'],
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
      preferences: {
        mode: 'edit',
        autoSend: false,
        selectedWorkspaceId: 'ws-conjure',
        agentAllowedCommands: [],
      },
      activeTabGemini: {
        tabId: 1,
        conversationKey: 'conv:demo',
        documentId: 'doc-1',
        generating: false,
        hasDraft: false,
      },
    };

    // Scenario 1: Local tool finished, autoSend=false -> MUST unmistakably ask user to confirm send
    await page.evaluate(
      (st) => (window as unknown as { __mountFeedbackDemo: (s: unknown) => void }).__mountFeedbackDemo(st),
      {
        ...baseState,
        checkpoint: {
          sessionId: 's-demo',
          projectName: 'conjure',
          os: 'windows',
          binding: { tabId: 1, documentId: 'doc-1', conversationKey: 'conv:demo', workspaceId: 'ws-conjure' },
          mode: 'edit',
          autoSend: false,
          state: 'SEND_RESULT',
          round: 2,
          maxRounds: 30,
          requestId: 'r2',
          pendingOutboundText: '```gcb\n{"v":1,"type":"results"}\n```',
          pendingNextRequestId: 'r3',
          pendingNextRound: 3,
          pendingApproval: null,
          activeJobId: null,
          operations: [
            {
              operationId: 'op-1',
              callId: 'c1',
              toolName: 'run_command',
              status: 'SUCCEEDED',
              summary: '正在执行本地命令：python list_files.py',
            },
          ],
          currentActivity: '第 2 轮本地工具已完成（读取/搜索 1 项 · 执行 1 条命令），等待确认发送至 Gemini',
          phaseStartedAtMs: now - 14_000,
          recentSummary: '读取/搜索 1 项 · 执行 1 条命令',
          modifiedFiles: [],
          testStatus: 'not_run',
          pauseReason: '第 2 轮执行完毕，未开启自动回传，待你确认发送至 Gemini',
          aiQuestion: null,
          finalSummary: null,
          logs: [],
          updatedAtMs: now,
        },
      },
    );

    await expect(page.getByTestId('turn-feedback-banner')).toHaveAttribute('data-actor', 'need_user');
    await expect(page.getByTestId('turn-actor-pill')).toContainText('需要你介入 · 待发送下一轮');
    await expect(page.getByTestId('turn-next-hint')).toContainText('确认发送到 Gemini');
    await expect(page.locator('[data-step-key="reply"]')).toHaveAttribute('data-step-status', 'waiting_user');
    await page.screenshot({ path: join(screenshotDir, 'feedback-01-need-user-send.png') });

    // Scenario 2: User clicked Confirm Send -> immediately switches to pulsing Auto-Running AI state
    await page.evaluate(
      (st) => (window as unknown as { __updateFeedbackState: (s: unknown) => void }).__updateFeedbackState(st),
      {
        ...baseState,
        activeTabGemini: {
          ...baseState.activeTabGemini,
          generating: true,
        },
        checkpoint: {
          sessionId: 's-demo',
          projectName: 'conjure',
          os: 'windows',
          binding: { tabId: 1, documentId: 'doc-1', conversationKey: 'conv:demo', workspaceId: 'ws-conjure' },
          mode: 'edit',
          autoSend: false,
          state: 'WAIT_AI',
          round: 3,
          maxRounds: 30,
          requestId: 'r3',
          pendingOutboundText: null,
          pendingNextRequestId: null,
          pendingNextRound: null,
          pendingApproval: null,
          activeJobId: null,
          operations: [],
          currentActivity: 'Gemini 网页端正在流式输出第 3 轮回复...',
          phaseStartedAtMs: now - 8_000,
          recentSummary: '读取/搜索 1 项 · 执行 1 条命令',
          modifiedFiles: [],
          testStatus: 'not_run',
          pauseReason: null,
          aiQuestion: null,
          finalSummary: null,
          logs: [],
          updatedAtMs: now,
        },
      },
    );

    await expect(page.getByTestId('turn-feedback-banner')).toHaveAttribute('data-actor', 'busy_ai');
    await expect(page.getByTestId('turn-actor-pill')).toContainText('自动进行中 · AI 思考中（无需操作）');
    await expect(page.locator('[data-step-key="ai"]')).toHaveAttribute('data-step-status', 'active');
    await page.screenshot({ path: join(screenshotDir, 'feedback-02-auto-running-ai.png') });
  });
});
