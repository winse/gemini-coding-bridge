import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import esbuild from 'esbuild';
import { resolveHostBinary, StdioNativeHostBridge } from './native-host';

for (const whileAway of [false, true]) {
  const title = whileAway
    ? 'holds a completed subagent result while away and delivers it only to the original conversation'
    : 'resumes a waiting subagent after switching conversations and delivers its result once';
  test(title, async ({ page }) => {
    const built = await esbuild.build({
      entryPoints: [resolve(__dirname, 'subagent-session.ts')],
      bundle: true, write: false, format: 'iife', platform: 'browser', target: 'es2022',
    });
    const hostBinary = resolveHostBinary(resolve(__dirname, '../..'));
    const root = mkdtempSync(join(tmpdir(), 'gcb-session-'));
    const workspace = join(root, 'project');
    const data = join(root, 'data');
    mkdirSync(workspace);
    mkdirSync(data);
    const host = new StdioNativeHostBridge(hostBinary, data, workspace);
    try {
      await page.exposeFunction('__sessionRpc', host.sendFrame.bind(host));
      await page.context().route('**/*', route => route.abort());
      await page.route('https://gemini.google.com/app/primary', route => route.fulfill({ body: '<!DOCTYPE html>' }));
      await page.goto('https://gemini.google.com/app/primary');
      await page.addScriptTag({ content: built.outputFiles[0]!.text });
      await page.evaluate(() => window.sessionTest.start());
      const state = () => page.evaluate(() => window.sessionTest.state());
      await expect.poll(state).toMatchObject({ state: 'WAIT_SUBAGENTS', workerMessages: 1 });
      await page.evaluate(() => window.sessionTest.switchTo('other'));
      await expect.poll(state).toMatchObject({ state: 'PAUSED', sentTo: ['conv:primary'] });
      if (whileAway) {
        await page.evaluate(() => window.sessionTest.finishWorker());
        await expect.poll(state).toMatchObject({
          state: 'PAUSED', workerStatus: 'completed', delivered: 0, sentTo: ['conv:primary'],
        });
      }
      await page.evaluate(() => window.sessionTest.switchTo('primary'));
      if (!whileAway) {
        await expect.poll(state).toMatchObject({ state: 'WAIT_SUBAGENTS', sentTo: ['conv:primary'] });
        await page.evaluate(() => window.sessionTest.finishWorker());
      }
      await expect.poll(state).toMatchObject({
        state: 'WAIT_AI', round: 2, persistedRound: 2, workerStatus: 'completed', delivered: 1,
        sentTo: ['conv:primary', 'conv:primary'],
      });
      await page.evaluate(() => window.sessionTest.dispose());
    } finally {
      await host.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test.describe('V3 Parallel Subagents, Consolidated Approval & Git Worktree Inspector E2E', () => {
  test.use({ viewport: { width: 1420, height: 880 } });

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
      window.__calls = [];
      window.__bootV3WorkbenchE2E = (st) => {
        let currentState = st;
        const ui = mountWorkbenchApp(document.getElementById('workbench-app'), {
          async openSetupPage() {},
          async openActivityPage() {},
          async focusGeminiTab() {},
          async pickWorkspace() {},
          async selectWorkspace() {},
          async updatePreferences(patch) { window.__calls.push({ fn: 'updatePreferences', patch }); },
          async startTask(t) { window.__calls.push({ fn: 'startTask', t }); },
          async enqueueSteering(s) { window.__calls.push({ fn: 'enqueueSteering', s }); },
          async steerSubagent(subagentId, instruction) {
            window.__calls.push({ fn: 'steerSubagent', subagentId, instruction });
          },
          async stopSubagent(subagentId) {
            window.__calls.push({ fn: 'stopSubagent', subagentId });
          },
          async applySubagentWorktree(subagentId) {
            window.__calls.push({ fn: 'applySubagentWorktree', subagentId });
            const next = structuredClone(currentState);
            const target = next.checkpoint.subagents.find((s) => s.subagentId === subagentId);
            if (target) target.worktreeApplied = true;
            currentState = next;
            ui.updateState(currentState);
            return ['lib/tz/zone_compiler.dart', 'test/tz/zone_compiler_test.dart'];
          },
          async discardSubagentWorktree(subagentId) { window.__calls.push({ fn: 'discardSubagentWorktree', subagentId }); },
          async stopBackgroundJob(jobId) {
            window.__calls.push({ fn: 'stopBackgroundJob', jobId });
          },
          async confirmSend() {},
          async decideApproval(decision) {
            window.__calls.push({ fn: 'decideApproval', decision });
          },
          async pause() {},
          async resume() {},
          async stop() {},
          async requestCompaction() { return '# 会话交接摘要\\n- 子代理结论已汇总'; },
          async restoreLatestCheckpoint() { return ['lib/tz/zone_compiler.dart']; },
        });
        ui.updateState(st);
        window.__updateV3State = (next) => {
          currentState = next;
          ui.updateState(next);
        };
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

  test('renders V3 parallel subagent fleet card, consolidated subagent approval badge, background job stream, and worktree merge drill-down', async ({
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
          <title>Gemini Coding Bridge V3 · 多代理并行编程工作台</title>
          <style>${workbenchCss}</style>
        </head>
        <body><div id="workbench-app"></div></body>
      </html>
    `;

    await page.context().route('**/*', route => route.abort());
    await page.route('https://gemini.google.com/gcb-v3-workbench-preview', async (route) => {
      await route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html });
    });

    await page.goto('https://gemini.google.com/gcb-v3-workbench-preview');
    await page.addScriptTag({ content: bundleJs });

    const now = Date.now();
    await page.evaluate(
      (st) =>
        (window as unknown as { __bootV3WorkbenchE2E: (s: unknown) => void }).__bootV3WorkbenchE2E(
          st,
        ),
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
          capabilities: ['rpc.asyncMultiplexed', 'worktree.gitIsolation', 'fs.snapshots'],
          privilegeNotice: '以当前用户权限运行',
        },
        workspaces: [
          {
            workspaceId: 'ws-joda-dart',
            name: 'joda_time_dart',
            displayHint: 'D:\\workspace\\joda_time_dart',
            allowSendToGemini: true,
            lastUsedAtMs: now,
          },
        ],
        preferences: {
          mode: 'edit',
          autoSend: true,
          maxConcurrentWorkers: 3,
          selectedWorkspaceId: 'ws-joda-dart',
          agentAllowedCommands: [],
        },
        activeTabGemini: {
          tabId: 1,
          conversationKey: 'conv:v3-root',
          documentId: 'doc-root',
          generating: false,
          hasDraft: false,
        },
        checkpoint: {
          sessionId: 's-v3-parallel',
          projectName: 'joda_time_dart',
          os: 'windows',
          binding: {
            tabId: 1,
            documentId: 'doc-root',
            conversationKey: 'conv:v3-root',
            workspaceId: 'ws-joda-dart',
          },
          mode: 'edit',
          autoSend: true,
          state: 'EXECUTE',
          round: 2,
          maxRounds: 30,
          requestId: 'r2',
          pendingOutboundText: null,
          pendingNextRequestId: null,
          pendingNextRound: null,
          approvalQueueCount: 2,
          pendingApproval: {
            approvalKey: 'coder-tz:op-write-1',
            callId: 'w1',
            operationId: 'op-write-1',
            toolName: 'edit_files',
            args: {},
            sourceSubagentId: 'coder-tz',
            sourceSubagentTitle: '实现 TZDB 64-bit 时区二进制编译器',
            sourceSubagentRole: 'coder',
            preview: {
              operationId: 'op-write-1',
              tool: 'edit_files',
              requiresApproval: true,
              summary: '修改 lib/tz/zone_compiler.dart (+14 -3)',
              diff: [
                '--- a/lib/tz/zone_compiler.dart',
                '+++ b/lib/tz/zone_compiler.dart',
                '@@ -48,6 +48,11 @@ class ZoneInfoCompiler {',
                '-  int readTransitionSeconds(ByteData data, int offset) => data.getInt32(offset);',
                '+  int readTransitionSeconds(ByteData data, int offset, {required bool is64Bit}) {',
                '+    return is64Bit ? data.getInt64(offset) : data.getInt32(offset);',
                '+  }',
              ].join('\n'),
              expectedHashes: [],
              risks: [],
            },
          },
          activeJobId: null,
          operations: [],
          currentActivity: '正在协同 3 个并行子代理与 1 个后台测试作业...',
          phaseStartedAtMs: now - 8000,
          recentSummary: '并行子代理执行中',
          modifiedFiles: [],
          testStatus: 'not_run',
          pauseReason: null,
          aiQuestion: null,
          finalSummary: null,
          logs: [],
          workerPoolStatus: {
            maxConcurrency: 3,
            activeWorkers: 2,
            queuedTasks: 0,
            degradedSerial: false,
          },
          backgroundJobs: [
            {
              jobId: 'job-dart-test-01',
              sessionId: 's-v3-parallel',
              workspaceId: 'ws-joda-dart',
              commandLine: 'dart test test/core test/field --concurrency=4',
              status: 'running',
              exitCode: null,
              startedAtMs: now - 11_400,
              durationMs: 11_400,
              stdout: '00:08 +142: test/field/delegated_duration_field_test.dart: handles negative millis\n00:11 +186: All 186 core & field tests running...',
              stderr: '',
              stdoutCursor: 138,
              stderrCursor: 0,
            },
          ],
          subagents: [
            {
              subagentId: 'explore-chrono',
              canonicalPath: '/root/explore-chrono',
              parentSessionId: 's-v3-parallel',
              childSessionId: 'sub-v3-explore-chrono',
              role: 'explore',
              title: '梳理 Chronology 与 DateTimeField 依赖边界',
              prompt: '只读检索 lib/chrono 与 lib/field 的继承与委托契约',
              isolation: 'shared',
              status: 'completed',
              round: 3,
              maxRounds: 8,
              currentActivity: '已完成只读分析',
              summary:
                '已梳理 24 个核心类：`ISOChronology` 与 `AssembledChronology` 均不依赖 `tz/` 编译器，可安全与时区模块并行实现。',
              errorMessage: null,
              modifiedFiles: [],
              testStatus: 'not_run',
              startedAtMs: now - 18_000,
              finishedAtMs: now - 6_000,
              messages: [],
              logs: [
                {
                  id: 'sl-1',
                  timestampMs: now - 15_000,
                  round: 1,
                  kind: 'tool',
                  toolName: 'search',
                  summary: '搜索 Chronology 继承关系 (18 处匹配)',
                },
                {
                  id: 'sl-2',
                  timestampMs: now - 10_000,
                  round: 2,
                  kind: 'tool',
                  toolName: 'read_files',
                  summary: '读取 lib/chrono/assembled_chronology.dart (1-180行)',
                },
              ],
            },
            {
              subagentId: 'coder-tz',
              canonicalPath: '/root/coder-tz',
              parentSessionId: 's-v3-parallel',
              childSessionId: 'sub-v3-coder-tz',
              role: 'coder',
              title: '实现 TZDB 64-bit 时区二进制编译器',
              prompt: '在独立 Worktree 中实现 64-bit 跃迁读取并补齐单测',
              isolation: 'worktree',
              scopePaths: ['lib/tz', 'test/tz'],
              worktreeWorkspaceId: 'wt-coder-tz',
              worktreeApplied: false,
              worktreeDiff: [
                '--- a/lib/tz/zone_compiler.dart',
                '+++ b/lib/tz/zone_compiler.dart',
                '@@ -48,6 +48,11 @@ class ZoneInfoCompiler {',
                '-  int readTransitionSeconds(ByteData data, int offset) => data.getInt32(offset);',
                '+  int readTransitionSeconds(ByteData data, int offset, {required bool is64Bit}) {',
                '+    return is64Bit ? data.getInt64(offset) : data.getInt32(offset);',
                '+  }',
              ].join('\n'),
              status: 'waiting_approval',
              round: 2,
              maxRounds: 15,
              currentActivity: '等待安全审批：修改 lib/tz/zone_compiler.dart (+14 -3)',
              summary: null,
              errorMessage: null,
              modifiedFiles: ['lib/tz/zone_compiler.dart', 'test/tz/zone_compiler_test.dart'],
              testStatus: 'pending_retest',
              startedAtMs: now - 17_000,
              messages: [],
              logs: [
                {
                  id: 'cl-1',
                  timestampMs: now - 14_000,
                  round: 1,
                  kind: 'tool',
                  toolName: 'read_files',
                  summary: '读取 lib/tz/zone_compiler.dart',
                },
                {
                  id: 'cl-2',
                  timestampMs: now - 4_000,
                  round: 2,
                  kind: 'approval',
                  toolName: 'edit_files',
                  summary: '申请修改 lib/tz/zone_compiler.dart (+14 -3)',
                },
              ],
            },
            {
              subagentId: 'reviewer-api',
              canonicalPath: '/root/reviewer-api',
              parentSessionId: 's-v3-parallel',
              childSessionId: 'sub-v3-reviewer-api',
              role: 'reviewer',
              title: '核验公开 API 与 Java Joda-Time 2.15 兼容性',
              prompt: '审查公开签名与空安全边界',
              isolation: 'shared',
              status: 'running',
              round: 2,
              maxRounds: 6,
              currentActivity: '正在比对 PeriodFormatter 与 DateTimeZone 公开方法签名...',
              summary: null,
              errorMessage: null,
              modifiedFiles: [],
              testStatus: 'not_run',
              startedAtMs: now - 16_500,
              messages: [],
              logs: [
                {
                  id: 'rl-1',
                  timestampMs: now - 9_000,
                  round: 1,
                  kind: 'tool',
                  toolName: 'list_files',
                  summary: '列出 lib/src 导出头文件 (31 项)',
                },
              ],
            },
          ],
          messages: [
            {
              id: 'm-u1',
              role: 'user',
              round: 1,
              timestampMs: now - 25_000,
              parts: [
                {
                  kind: 'text',
                  text: '后台跑完现有 core/field 单测，同时并行拆分：1) 梳理 Chronology 依赖边界；2) 在独立 Worktree 实现 64-bit TZDB 时区编译器；3) 审查公开 API 兼容性。',
                },
              ],
            },
            {
              id: 'm-a1',
              role: 'assistant',
              round: 1,
              timestampMs: now - 18_500,
              parts: [
                {
                  kind: 'text',
                  text: '我将任务拆分为 **1 个后台测试作业** 与 **3 路并行子代理** 同时推进，避免等待单测期间阻塞时区编译器开发与 API 审查：',
                },
                {
                  kind: 'tool_card',
                  item: {
                    id: 'bg-test',
                    toolName: 'start_job',
                    summary: '后台启动命令：dart test test/core test/field --concurrency=4',
                    status: 'ok',
                    durationMs: 18,
                    commandLine: 'dart test test/core test/field --concurrency=4',
                  },
                },
                {
                  kind: 'subagent_group',
                  mode: 'parallel',
                  subagentIds: ['explore-chrono', 'coder-tz', 'reviewer-api'],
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

    // 1. Verify inline parallel subagent group card & consolidated approval origin badge
    await expect(page.getByTestId('wb-subagent-group')).toContainText('并行子代理协作 · 3 路并发');
    await expect(page.getByTestId('wb-approval-source-pill')).toContainText(
      '子代理 · coder · @coder-tz',
    );
    await expect(page.getByTestId('wb-inline-approval')).toContainText('队列 1/2');

    // 2. The inspector is user-controlled. Open the task view from the toolbar.
    await page.getByTestId('wb-topbar-fleet-pill').click();
    await expect(page.getByTestId('wb-fleet-summary')).toContainText('并发槽位 2/3');
    await expect(page.getByTestId('wb-concurrency-slider')).toHaveValue('3');
    await expect(page.getByTestId('wb-concurrency-slider')).toHaveAttribute('max', '16');
    await expect(page.getByTestId('wb-concurrency-pos')).toHaveText('当前 3 / 16');
    await expect(page.getByTestId('wb-bg-job-card-job-dart-test-01')).toContainText(
      'All 186 core & field tests running...',
    );

    await page.screenshot({
      path: join(screenshotDir, 'v3-workbench-01-parallel-fleet-overview.png'),
    });

    // 3. Click into `@coder-tz` row -> Drill-down view with isolated Worktree Diff & Merge button
    await page.getByTestId('wb-subagent-row-coder-tz').click();
    await expect(page.getByTestId('wb-subagent-detail')).toContainText('Git Worktree 隔离副本');
    await expect(page.getByTestId('wb-subagent-detail')).toContainText('授权路径: lib/tz, test/tz');
    await expect(page.getByTestId('wb-btn-apply-worktree')).toBeVisible();
    await expect(page.getByTestId('wb-btn-discard-worktree')).toBeVisible();

    await page.screenshot({
      path: join(screenshotDir, 'v3-workbench-02-subagent-worktree-drilldown.png'),
    });

    // 4. Test merging Worktree into parent workspace & sending targeted `@coder-tz` steer instruction
    await page.getByTestId('wb-btn-apply-worktree').click();
    await expect(page.getByTestId('wb-subagent-detail')).toContainText('✓ 已合入主工作区');

    await page.getByTestId('wb-subagent-steer-input').fill('补充 2038 年跨界时间戳边界用例');
    await page.getByTestId('wb-subagent-steer-submit').click();

    const calls = await page.evaluate(
      () => (window as unknown as { __calls: Array<Record<string, unknown>> }).__calls,
    );
    expect(calls).toContainEqual({
      fn: 'applySubagentWorktree',
      subagentId: 'coder-tz',
    });
    expect(calls).toContainEqual({
      fn: 'steerSubagent',
      subagentId: 'coder-tz',
      instruction: '补充 2038 年跨界时间戳边界用例',
    });
  });
});
