#!/usr/bin/env node
/**
 * Renders the current in-page Workbench UI with a deterministic demo state and writes
 * docs/assets/workbench-preview.png (README hero image).
 *
 * Usage:
 *   node scripts/capture-workbench-preview.mjs [--out <path>] [--keep-open]
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from '../extension/node_modules/esbuild/lib/main.js';
import { chromium } from '../extension/node_modules/playwright/index.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const EXT_ROOT = join(REPO_ROOT, 'extension');

const args = process.argv.slice(2);
const outFlag = args.indexOf('--out');
const OUT_PATH =
  outFlag >= 0 && args[outFlag + 1]
    ? resolve(process.cwd(), args[outFlag + 1])
    : join(REPO_ROOT, 'docs/assets/workbench-preview.png');

const VIEWPORT = { width: 1560, height: 820 };

function buildBundle() {
  const entry = `
    import { mountWorkbenchApp } from './entrypoints/workbench/ui.ts';
    window.__gcbBoot = (state) => {
      const controller = new Proxy({}, {
        get: () => async () => {},
      });
      const ui = mountWorkbenchApp(document.getElementById('workbench-app'), {
        ...controller,
        async requestCompaction() { return '# 会话交接摘要\\n- 已完成本轮改造'; },
        async restoreLatestCheckpoint() { return ['extension/src/protocol/prompt.ts']; },
      });
      ui.updateState(state);
    };
  `;
  const built = esbuild.buildSync({
    stdin: { contents: entry, resolveDir: EXT_ROOT, loader: 'ts' },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: 'es2022',
    logLevel: 'silent',
  });
  return built.outputFiles[0].text;
}

function buildState() {
  const now = Date.now();
  const at = (msAgo) => now - msAgo;
  return {
    hostConnected: true,
    hostError: null,
    hostInfo: {
      hostName: 'com.geminicoding.bridge',
      hostVersion: '0.2.2',
      protocolVersion: 1,
      os: 'windows',
      arch: 'x86_64',
      maxFrameBytes: 262144,
      capabilities: ['fs', 'jobs', 'snapshots'],
      privilegeNotice: '以当前用户权限运行',
    },
    workspaces: [
      {
        workspaceId: 'ws-gcb',
        name: 'gemini-coding-bridge',
        displayHint: 'E:\\winsegit\\gemini-coding-bridge',
        allowSendToGemini: true,
        lastUsedAtMs: now,
      },
    ],
    projects: [
      {
        projectId: 'ws:ws-gcb',
        name: 'gemini-coding-bridge',
        primaryWorkspaceId: 'ws-gcb',
        folderWorkspaceIds: ['ws-gcb'],
        autoFromWorkspace: true,
        createdAtMs: at(86400000),
        updatedAtMs: now,
      },
    ],
    preferences: {
      mode: 'edit',
      approvalPolicy: 'smart',
      autoSend: true,
      selectedWorkspaceId: 'ws-gcb',
      maxConcurrentWorkers: 3,
      preferredPlatform: 'gemini',
      agentAllowedCommands: [],
    },
    activeTabGemini: {
      tabId: 1,
      platform: 'gemini',
      conversationKey: 'conv:preview',
      conversationTitle: '提示词只读裁剪与 48 KiB 压缩预算',
      documentId: 'd1',
      generating: false,
      hasDraft: false,
    },
    recentSessions: [
      {
        sessionId: 's-preview',
        platform: 'gemini',
        conversationKey: 'conv:preview',
        workspaceId: 'ws-gcb',
        projectName: 'gemini-coding-bridge',
        title: '提示词只读裁剪与 48 KiB 压缩预算',
        round: 3,
        state: 'COMPLETED',
        summary: '修改 2 个文件 · 测试全部通过',
        updatedAtMs: at(660000),
      },
    ],
    sidebarConversations: [],
    checkpoint: {
      sessionId: 's-preview',
      projectName: 'gemini-coding-bridge',
      os: 'windows',
      binding: {
        tabId: 1,
        documentId: 'd1',
        conversationKey: 'conv:preview',
        workspaceId: 'ws-gcb',
      },
      mode: 'edit',
      autoSend: true,
      state: 'COMPLETED',
      round: 3,
      maxRounds: 30,
      requestId: 'r3',
      pendingOutboundText: null,
      pendingNextRequestId: null,
      pendingNextRound: null,
      pendingApproval: null,
      activeJobId: null,
      operations: [],
      currentActivity: '已完成只读模式工具签名过滤与按项降级压缩，单测全绿',
      phaseStartedAtMs: at(61000),
      recentSummary: '修改 2 个文件 · 测试全部通过',
      modifiedFiles: ['extension/src/protocol/prompt.ts', 'extension/src/protocol/encoder.ts'],
      testStatus: 'passed',
      pauseReason: null,
      aiQuestion: null,
      finalSummary:
        '已被 `ask` 只读模式屏蔽写工具签名，`encoder.ts` 改为多档逐项降级压缩，`npx tsc --noEmit` 与 237 个单元测试全部通过。',
      logs: [
        {
          id: 'l1',
          timestampMs: at(60000),
          round: 1,
          kind: 'tool',
          toolName: 'read_files',
          status: 'ok',
          durationMs: 21,
          summary: '读取 extension/src/protocol/prompt.ts 等 2 个文件',
          targetPaths: ['extension/src/protocol/prompt.ts', 'extension/src/protocol/encoder.ts'],
        },
        {
          id: 'l2',
          timestampMs: at(42000),
          round: 2,
          kind: 'tool',
          toolName: 'edit_files',
          status: 'ok',
          durationMs: 12,
          summary: '写入修改：extension/src/protocol/prompt.ts',
          targetPaths: ['extension/src/protocol/prompt.ts'],
          diff:
            '--- a/extension/src/protocol/prompt.ts\n+++ b/extension/src/protocol/prompt.ts\n@@ -108,7 +108,9 @@\n function buildToolManifest(mode: PermissionMode): ToolSpec[] {\n-  return TOOL_SPECS;\n+  const readOnly = mode === \'ask\';\n+  return TOOL_SPECS.filter((spec) => !(readOnly && WRITE_TOOL_NAMES.has(spec.name)));\n }\n',
        },
        {
          id: 'l3',
          timestampMs: at(18000),
          round: 2,
          kind: 'tool',
          toolName: 'edit_files',
          status: 'ok',
          durationMs: 14,
          summary: '写入修改：extension/src/protocol/encoder.ts',
          targetPaths: ['extension/src/protocol/encoder.ts'],
          diff:
            '--- a/extension/src/protocol/encoder.ts\n+++ b/extension/src/protocol/encoder.ts\n@@ -41,13 +41,19 @@\n if (utf8ByteLength(jsonStr) >\n   MAX_TURN_PAYLOAD_BYTES) {\n-  candidateResults =\n-    candidateResults.map((item) => compactSingleResult(item, 8192));\n-  const envelope =\n-    buildEnvelope(candidateResults);\n-  jsonStr = JSON.stringify(envelope).length;\n+  const fieldCharBudgets = [8192, 4096, 2048];\n+  for (const charBudget of fieldCharBudgets) {\n+    const shrunk = candidateResults.map((item) =>\n+      compactSingleResult(item, charBudget),\n+    );\n+    if (utf8ByteLength(JSON.stringify(buildEnvelope(shrunk))) <=\n+        MAX_TURN_PAYLOAD_BYTES) break;\n+  }\n }\n',
        },
        {
          id: 'l4',
          timestampMs: at(9000),
          round: 3,
          kind: 'tool',
          toolName: 'run_command',
          status: 'ok',
          durationMs: 1840,
          exitCode: 0,
          summary: '执行本地命令：npx tsc --noEmit && npm test',
          commandLine: 'npx tsc --noEmit && npm test',
          stdout: 'Test Files  39 passed (39)\n     Tests  325 passed (325)\n',
        },
      ],
      messages: [
        {
          id: 'm-1',
          role: 'user',
          round: 1,
          timestampMs: at(70000),
          parts: [
            {
              kind: 'text',
              text: 'ask 只读模式别再下发写工具签名，`encoder.ts` 的 48 KiB 裁剪改成按项降级，最后跑通全部单测。',
            },
          ],
        },
        {
          id: 'm-2',
          role: 'assistant',
          round: 1,
          timestampMs: at(58000),
          parts: [
            {
              kind: 'text',
              text: '我先批量读取 `prompt.ts` 与 `encoder.ts`，定位首轮工具签名注入和 48 KiB 裁剪逻辑。',
            },
            {
              kind: 'tool_chain',
              items: [
                {
                  id: 'c1',
                  toolName: 'read_files',
                  summary: '读取 extension/src/protocol/prompt.ts 等 2 个文件',
                  status: 'ok',
                  durationMs: 21,
                },
                {
                  id: 'c2',
                  toolName: 'search',
                  summary: '搜索代码：WRITE_TOOL_NAMES',
                  status: 'ok',
                  durationMs: 15,
                },
              ],
            },
          ],
        },
        {
          id: 'm-3',
          role: 'assistant',
          round: 2,
          timestampMs: at(34000),
          parts: [
            {
              kind: 'text',
              text: '已明确改动方案：\n\n1. `prompt.ts`：在 ask 只读模式下过滤写工具签名，补全 `ask` 示例并按 OS 裁剪 `run_command`。\n2. `encoder.ts`：改为多档渐进压缩，仅逐项降级单个超大结果，保留同批次健康结果。',
            },
            {
              kind: 'tool_card',
              item: {
                id: 'c3',
                toolName: 'edit_files',
                summary: '写入修改：extension/src/protocol/prompt.ts',
                status: 'ok',
                durationMs: 12,
                targetPaths: ['extension/src/protocol/prompt.ts'],
              },
            },
            {
              kind: 'tool_card',
              item: {
                id: 'c4',
                toolName: 'edit_files',
                summary: '写入修改：extension/src/protocol/encoder.ts',
                status: 'ok',
                durationMs: 14,
                targetPaths: ['extension/src/protocol/encoder.ts'],
              },
            },
            {
              kind: 'tool_card',
              item: {
                id: 'c5',
                toolName: 'run_command',
                summary: '执行本地命令：npx tsc --noEmit && npm test',
                status: 'ok',
                durationMs: 1840,
                exitCode: 0,
                commandLine: 'npx tsc --noEmit && npm test',
              },
            },
          ],
        },
        {
          id: 'm-4',
          role: 'assistant',
          round: 3,
          timestampMs: at(6000),
          parts: [
            {
              kind: 'walkthrough',
              summary:
                '已完成只读模式工具签名过滤与 48 KiB 预算按项降级改造，`npx tsc --noEmit` 与 237 个单元测试全部通过。',
              modifiedFiles: [
                'extension/src/protocol/prompt.ts',
                'extension/src/protocol/encoder.ts',
              ],
              testStatus: 'passed',
              rounds: 3,
            },
          ],
        },
      ],
      streamingText: null,
      streamingInFence: false,
      steeringQueue: [],
      updatedAtMs: now,
    },
  };
}

async function main() {
  const css = ['style.css', 'ux-polish.css']
    .map((name) => readFileSync(join(EXT_ROOT, 'entrypoints/workbench', name), 'utf-8'))
    .join('\n');
  const bundle = buildBundle();

  const executablePath =
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ||
    process.env.GCB_CHROMIUM_PATH ||
    undefined;

  const browser = await chromium.launch({
    headless: true,
    executablePath,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--font-render-hinting=none'],
  });
  const context = await browser.newContext({
    viewport: VIEWPORT,
    deviceScaleFactor: 1.5,
    locale: 'zh-CN',
    colorScheme: 'light',
  });
  const page = await context.newPage();

  const html = `<!doctype html>
<html lang="zh-CN">
  <head><meta charset="UTF-8" /><title>Gemini Coding Bridge</title><style>${css}</style></head>
  <body><div id="workbench-app"></div></body>
</html>`;

  await page.route('https://gemini.google.com/gcb-workbench-preview', (route) =>
    route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: html }),
  );
  await page.goto('https://gemini.google.com/gcb-workbench-preview');
  await page.addStyleTag({
    content:
      'html,body{margin:0;padding:0;background:#f6f7f9;overflow:hidden}#workbench-app{height:100vh}',
  });
  await page.addScriptTag({ content: bundle });
  await page.evaluate((state) => window.__gcbBoot(state), buildState());
  await page.waitForTimeout(700);
  await page.evaluate(() => {
    for (const toggle of document.querySelectorAll('[data-testid="wb-process-toggle"]')) {
      if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click();
    }
  });
  await page.waitForTimeout(300);
  if (args.includes('--debug')) {
    const info = await page.evaluate(() => {
      const top = document.querySelector('.wb-topbar');
      const stream = document.querySelector('.wb-stream');
      const firstKids = stream
        ? Array.from(stream.children).slice(0, 3).map((el) => `${el.className} :: ${(el.textContent || '').slice(0, 80)}`)
        : [];
      return { topbar: top ? top.innerText.replace(/\n+/g, ' | ') : null, firstKids };
    });
    console.log(JSON.stringify(info, null, 2));
  }
  await page.evaluate(() => {
    const stream = document.querySelector('.wb-stream');
    if (stream) stream.scrollTop = stream.scrollHeight;
  });
  await page.waitForTimeout(350);

  mkdirSync(dirname(OUT_PATH), { recursive: true });
  await page.screenshot({ path: OUT_PATH });

  if (args.includes('--keep-open')) {
    console.log('screenshot saved, browser kept open (ctrl+c to exit)');
  } else {
    await browser.close();
  }
  const size = readFileSync(OUT_PATH).length;
  console.log(`saved ${OUT_PATH} (${size} bytes)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
