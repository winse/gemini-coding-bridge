import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import esbuild from 'esbuild';

test.describe('V5 Dual-Platform Hot-Standby Failover, Output Compactor / RTK & Drift Reset E2E', () => {
  test.use({ viewport: { width: 1440, height: 900 } });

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
      window.__v5Calls = [];
      window.__bootV5WorkbenchE2E = (st) => {
        let currentState = st;
        const ui = mountWorkbenchApp(document.getElementById('workbench-app'), {
          async openSetupPage() {},
          async openActivityPage() {},
          async focusGeminiTab(tabId, platform) {
            window.__v5Calls.push({ fn: 'focusGeminiTab', tabId, platform });
          },
          async failoverPlatform(targetPlatform) {
            window.__v5Calls.push({ fn: 'failoverPlatform', targetPlatform });
            const next = structuredClone(currentState);
            next.preferences.preferredPlatform = targetPlatform;
            next.activeTabGemini = {
              tabId: 88,
              platform: targetPlatform,
              conversationKey: 'aistudio:prompt:failover-session-1',
              documentId: 'ais-doc-88',
              generating: false,
              hasDraft: false,
            };
            if (next.checkpoint) {
              next.checkpoint.platform = targetPlatform;
              next.checkpoint.state = 'WAIT_AI';
              next.checkpoint.round = 1;
              next.checkpoint.platformBlockedPaused = false;
              next.checkpoint.driftPaused = false;
              next.checkpoint.pauseReason = null;
              next.checkpoint.currentActivity = '已携带交接上下文切换至 Google AI Studio 续跑，等待第 1 轮回复...';
            }
            currentState = next;
            ui.updateState(currentState);
          },
          async updateOutputFilter(patch) {
            window.__v5Calls.push({ fn: 'updateOutputFilter', patch });
            const next = structuredClone(currentState);
            next.outputFilter = {
              ...next.outputFilter,
              ...patch,
            };
            currentState = next;
            ui.updateState(currentState);
          },
          async sendProtocolReminder() {
            window.__v5Calls.push({ fn: 'sendProtocolReminder' });
          },
          async pickWorkspace() {},
          async selectWorkspace() {},
          async updatePreferences(patch) {
            window.__v5Calls.push({ fn: 'updatePreferences', patch });
            const next = structuredClone(currentState);
            next.preferences = { ...next.preferences, ...patch };
            currentState = next;
            ui.updateState(currentState);
          },
          async startTask() {},
          async enqueueSteering() {},
          async confirmSend() {},
          async decideApproval() {},
          async pause() {},
          async resume() {},
          async stop() {},
          async requestCompaction() { return '# 会话交接单'; },
          async restoreLatestCheckpoint() { return []; },
        });
        ui.updateState(currentState);
        return ui;
      };
    `;

    const built = await esbuild.build({
      stdin: {
        contents: entryCode,
        resolveDir: resolve(repoRoot, 'extension'),
        loader: 'ts',
      },
      bundle: true,
      format: 'iife',
      write: false,
    });
    bundleJs = built.outputFiles[0]!.text;
  });

  test('displays RTK output savings, toggles compactor config, and executes 1-click live failover from rate-limited Gemini Web to Google AI Studio', async ({
    page,
  }) => {
    await page.setContent(
      `<!doctype html><html><head><style>${workbenchCss}</style></head><body><div id="workbench-app"></div></body></html>`,
    );
    await page.addScriptTag({ content: bundleJs });

    const mockState = {
      hostConnected: true,
      hostError: null,
      hostInfo: {
        hostName: 'com.geminicoding.bridge',
        hostVersion: '0.5.0',
        protocolVersion: 1,
        os: 'linux',
        arch: 'x86_64',
        maxFrameBytes: 262144,
        privilegeNotice: '',
        capabilities: ['outputFilter', 'rtk'],
      },
      outputFilter: {
        enableBuiltinCompactor: true,
        enableRtk: true,
        rtk: {
          available: true,
          enabled: true,
          binaryPath: '/usr/local/bin/rtk',
          version: 'rtk 0.28.0',
        },
      },
      workspaces: [
        {
          workspaceId: 'ws-core',
          name: 'rust-gateway',
          displayHint: '~/code/rust-gateway',
          allowSendToGemini: true,
          lastUsedAtMs: Date.now(),
        },
      ],
      preferences: {
        mode: 'agent',
        autoSend: true,
        selectedWorkspaceId: 'ws-core',
        agentAllowedCommands: [],
        maxConcurrentWorkers: 3,
        preferredPlatform: 'gemini',
      },
      activeTabGemini: {
        tabId: 12,
        platform: 'gemini',
        conversationKey: 'conv:gem-rate-limited',
        documentId: 'doc-12',
        generating: false,
        hasDraft: false,
      },
      checkpoint: {
        sessionId: 's-v5-e2e',
        projectName: 'rust-gateway',
        os: 'linux',
        platform: 'gemini',
        binding: {
          tabId: 12,
          documentId: 'doc-12',
          conversationKey: 'conv:gem-rate-limited',
          workspaceId: 'ws-core',
        },
        mode: 'agent',
        autoSend: true,
        state: 'PAUSED',
        round: 4,
        maxRounds: 30,
        requestId: 'r4',
        pendingOutboundText: null,
        pendingNextRequestId: null,
        pendingNextRound: null,
        pendingApproval: null,
        activeJobId: null,
        operations: [],
        currentActivity: '平台限制 [PLATFORM_BLOCKED]：You have reached your usage limit',
        recentSummary: '执行 1 条命令',
        modifiedFiles: ['src/router.rs'],
        testStatus: 'passed',
        pauseReason: '平台限制 [PLATFORM_BLOCKED]：You have reached your usage limit',
        platformBlockedPaused: true,
        driftPaused: true,
        lastCompactionSavedPercent: 86,
        aiQuestion: null,
        finalSummary: null,
        logs: [
          {
            id: 'log-1',
            timestampMs: Date.now(),
            round: 3,
            kind: 'tool',
            toolName: 'run_command',
            summary: '执行命令 cargo test',
            status: 'ok',
            durationMs: 420,
            exitCode: 0,
            commandLine: 'cargo test',
            stdout: 'test router::t1 ... ok\n(本地保留全部 180 行详细输出)\ntest result: ok. 180 passed',
            compactionLabel: 'RTK · 省流 86%',
          },
        ],
        messages: [
          {
            id: 'm-u1',
            role: 'user',
            round: 1,
            timestampMs: Date.now() - 5000,
            parts: [{ kind: 'text', text: '修复 router 并运行 cargo test' }],
          },
          {
            id: 'm-a3',
            role: 'assistant',
            round: 3,
            timestampMs: Date.now() - 2000,
            parts: [
              {
                kind: 'tool_card',
                item: {
                  id: 'c1',
                  toolName: 'run_command',
                  summary: '执行命令 cargo test',
                  status: 'ok',
                  durationMs: 420,
                  exitCode: 0,
                  commandLine: 'cargo test',
                  compactionLabel: 'RTK · 省流 86%',
                },
              },
            ],
          },
        ],
        updatedAtMs: Date.now(),
      },
    };

    await page.evaluate((st) => {
      (window as unknown as { __bootV5WorkbenchE2E: (s: unknown) => void }).__bootV5WorkbenchE2E(st);
    }, mockState);

    // 1. Verify Topbar RTK Output Filter pill & Tool Card compaction badge
    const filterPill = page.getByTestId('wb-topbar-output-filter-pill');
    await expect(filterPill).toContainText('RTK 降噪 · 省流 86%');
    await expect(page.getByTestId('wb-tool-card-run_command')).toContainText('RTK · 省流 86%');

    // Clicking tool card opens Terminal tab showing full uncompacted local buffer + compaction badge
    await page.getByTestId('wb-tool-card-run_command').click();
    await expect(page.getByTestId('wb-right-body')).toContainText('本地保留全部 180 行详细输出');
    await expect(page.getByTestId('wb-right-body')).toContainText('AI 回传已降噪 · RTK · 省流 86%');

    // 2. Click Topbar Output Filter pill -> navigates to Progress & Output Filter settings card
    await filterPill.click();
    await expect(page.getByTestId('wb-output-filter-card')).toContainText('已检测到本机 RTK (rtk 0.28.0)');
    await page.getByTestId('wb-toggle-rtk').uncheck();
    await expect(filterPill).toContainText('语义降噪 · 省流 86%');

    // 3. Verify PAUSED card surfaces both Protocol Reset and 1-Click Failover to Google AI Studio
    const pausedCard = page.getByTestId('wb-inline-paused');
    await expect(pausedCard).toBeVisible();
    await expect(page.getByTestId('wb-btn-protocol-reset')).toBeVisible();
    const failoverBtn = page.getByTestId('wb-btn-failover-platform');
    await expect(failoverBtn).toContainText('一键切换至 Google AI Studio 续跑');

    // 4. Execute 1-Click Failover to Google AI Studio!
    await failoverBtn.click();

    await expect(page.getByTestId('wb-platform-btn-aistudio')).toHaveClass(/active/);
    await expect(page.getByTestId('wb-gemini-channel-pill')).toContainText('AI Studio 通道 · 已就绪');
    // Preserved modifiedFiles count (1) across live platform failover!
    await expect(page.getByTestId('wb-rtab-diff')).toContainText('变更 Diff (1)');

    const calls = await page.evaluate(
      () => (window as unknown as { __v5Calls: Array<Record<string, unknown>> }).__v5Calls,
    );
    expect(calls).toContainEqual({ fn: 'updateOutputFilter', patch: { enableRtk: false } });
    expect(calls).toContainEqual({ fn: 'failoverPlatform', targetPlatform: 'aistudio' });
  });
});
