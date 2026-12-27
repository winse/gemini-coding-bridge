import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import esbuild from 'esbuild';

const REPO_ROOT = resolve(__dirname, '../..');
const IMAGE_SPLICE_DIST_HTML = process.env.GCB_IMAGE_SPLICE_HTML || resolve(REPO_ROOT, '../image_splice/dist/index.html');

// A separate origin exercises the actual ready/import/ack protocol without an external app.
function editorFixture(origin: string): string {
  return `<!DOCTYPE html><canvas id="mainCanvas"></canvas><script>
    const sourceOrigin = ${JSON.stringify(origin)};
    const protocol = 'image-splice-handoff/v1';
    const firstId = new URL(location.href).searchParams.get('handoff');
    const tabs = [];
    window.__v2Tabs = { getTabsSummary: () => tabs };
    addEventListener('message', async ({ source, origin, data }) => {
      if (source !== opener || origin !== sourceOrigin || data.protocol !== protocol ||
          data.type !== 'image_splice:import' || data.mimeType !== 'image/png' ||
          data.openInNewTab !== (tabs.length > 0) || (!tabs.length && data.handoffId !== firstId)) return;
      const image = await createImageBitmap(new Blob([data.bytes], { type: data.mimeType }));
      const canvas = document.getElementById('mainCanvas');
      canvas.width = image.width;
      canvas.height = image.height;
      canvas.getContext('2d').drawImage(image, 0, 0);
      tabs.forEach(tab => tab.active = false);
      tabs.push({ title: data.title, active: true, hasImage: true });
      history.replaceState(null, '', '/');
      opener.postMessage({ protocol, type: 'image_splice:imported', handoffId: data.handoffId,
        ok: image.width === data.width && image.height === data.height }, sourceOrigin);
    });
    opener.postMessage({ protocol, type: 'image_splice:ready', handoffId: firstId }, sourceOrigin);
  </script>`;
}

function startStaticHtmlServer(htmlContent: string): Promise<{ server: Server; url: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const server = createServer((req, res) => {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(htmlContent);
    });
    server.on('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolvePromise({ server, url: `http://127.0.0.1:${addr.port}/` });
    });
  });
}

function makeRichConversationState() {
  const now = 1_765_968_240_000;
  return {
    hostConnected: true,
    hostError: null,
    hostInfo: {
      hostName: 'com.geminicoding.bridge',
      hostVersion: '0.2.7',
      protocolVersion: 1,
      os: 'windows',
      arch: 'x86_64',
      maxFrameBytes: 262144,
      capabilities: ['fs', 'jobs', 'snapshots'],
      privilegeNotice: '以当前用户权限运行',
    },
    workspaces: [
      {
        workspaceId: 'ws-1',
        name: 'gemini-coding-bridge',
        displayHint: 'E:\\winsegit\\gemini-coding-bridge',
        allowSendToGemini: true,
        lastUsedAtMs: now,
      },
    ],
    preferences: {
      mode: 'agent',
      approvalPolicy: 'full_access',
      autoSend: true,
      selectedWorkspaceId: 'ws-1',
      maxConcurrentWorkers: 4,
      preferredPlatform: 'chatgpt',
      agentAllowedCommands: [],
    },
    activeTabGemini: {
      tabId: 12,
      platform: 'chatgpt',
      conversationKey: 'chatgpt:c:6b23ae86',
      conversationTitle: 'Foundry 权限与分支隔离分析',
      documentId: 'doc-share-e2e',
      generating: false,
      hasDraft: false,
    },
    checkpoint: {
      sessionId: 'sess-share-e2e',
      platform: 'chatgpt',
      state: 'COMPLETED',
      round: 4,
      mode: 'agent',
      approvalPolicy: 'full_access',
      workspaceId: 'ws-1',
      workspaceName: 'gemini-coding-bridge',
      userGoal: '第一轮：Ontology 分支到底隔离什么？',
      binding: {
        tabId: 12,
        conversationKey: 'chatgpt:c:6b23ae86',
        documentId: 'doc-share-e2e',
      },
      createdAtMs: now - 300_000,
      updatedAtMs: now,
      messages: [
        {
          id: 'u1',
          role: 'user',
          round: 1,
          timestampMs: now - 300_000,
          parts: [{ kind: 'text', text: '第一轮：Foundry Ontology Branch 默认隔离哪些配置？' }],
        },
        {
          id: 'a1',
          role: 'assistant',
          round: 1,
          timestampMs: now - 290_000,
          parts: [
            {
              kind: 'text',
              text:
                '### 1. Ontology 分支核心能力\n\nOntology Branch 主要用于在不影响生产 Main 分支的前提下，隔离验证 Schema、Link Type 以及 Action 变更。\n\n- 支持 Object Type 属性新增与校验\n- 支持 Function 逻辑灰度联调\n- 支持在合并前运行端到端回归验证\n\n```ts\nexport interface BranchDiff {\n  branchId: string;\n  objectTypesChanged: number;\n  policiesChanged: number;\n}\n```',
            },
            { kind: 'walkthrough', summary: '第一轮总结', testStatus: 'not_run', modifiedFiles: [], rounds: 1 },
          ],
        },
        {
          id: 'ms1',
          role: 'system',
          round: 2,
          timestampMs: now - 185_000,
          parts: [{ kind: 'model_switch', fromModel: '6.3 Astra Pro', toModel: '6.2 Sol Pro' }],
        },
        {
          id: 'u2',
          role: 'user',
          round: 2,
          timestampMs: now - 180_000,
          parts: [
            {
              kind: 'text',
              text: '要修改权限，必须切换到 main branch，所以 branch 隔离的是结构而不是权限，两句连到一起就不对了吧？！',
            },
          ],
        },
        {
          id: 'a2',
          role: 'assistant',
          round: 2,
          timestampMs: now - 170_000,
          parts: [
            {
              kind: 'text',
              text:
                '因此，第一句话有特定场景下的依据，但不能作为 Foundry 的通用规则。\n\n### 2. Branch 隔离结构，不隔离权限？\n\n同一篇官方文档甚至明确指出：\n\n> Object data permission checks use the current Ontology branch, including saved changes to object security policies.\n\n这意味着不同类型的权限有不同的分支行为：\n\n| 权限或配置 | 分支行为 |\n| --- | --- |\n| Ontology Schema | 支持分支隔离 |\n| Project / Resource ACL | 由资源权限体系管理 |\n| Object Security Policy | 支持分支变更 |\n| Restricted View Policy | 支持分支变更 |\n| Branch Role | 分支独立管理 |\n\n### 我的判断\n\n即使某项权限只能在 Main 修改，也不能仅凭这个操作限制，推导出所有权限均不支持分支隔离。',
            },
            { kind: 'walkthrough', summary: '第二轮总结', testStatus: 'not_run', modifiedFiles: [], rounds: 1 },
          ],
        },
        {
          id: 'u3',
          role: 'user',
          round: 3,
          timestampMs: now - 60_000,
          parts: [{ kind: 'text', text: '第三轮：总结成一句发群里的话。' }],
        },
        {
          id: 'a3',
          role: 'assistant',
          round: 3,
          timestampMs: now - 50_000,
          parts: [
            {
              kind: 'text',
              text:
                '一句话总结：**Ontology 的结构定义支持分支版本隔离，资源级访问权限由独立的权限体系管理，而部分数据安全策略（OSP / RVP）也支持分支变更隔离。**\n\n这样表述既严谨又不容易误导团队同学。',
            },
            { kind: 'walkthrough', summary: '第三轮总结', testStatus: 'not_run', modifiedFiles: [], rounds: 1 },
          ],
        },
      ],
      logs: [],
      modifiedFiles: [],
      pendingApprovals: [],
      subagents: [],
    },
    recentSessions: [],
    sidebarConversations: [],
  };
}

test.describe('Workbench Long-Screenshot Share + ImageSplice Joint E2E', () => {
  test.use({ viewport: { width: 1020, height: 760 }, deviceScaleFactor: 2 });

  let workbenchServer: Server;
  let workbenchUrl: string;

  test.beforeAll(async () => {
    const cssFiles = [
      'extension/entrypoints/workbench/style.css',
      'extension/entrypoints/workbench/ux-polish.css',
      'extension/entrypoints/workbench/dock.css',
      'extension/entrypoints/workbench/timeline-notices.css',
      'extension/entrypoints/workbench/composer-v9.css',
      'extension/entrypoints/workbench/share-capture.css',
    ];
    const allCss = cssFiles.map((f) => readFileSync(resolve(REPO_ROOT, f), 'utf8')).join('\n');

    const entryCode = `
      import { mountWorkbenchApp } from './entrypoints/workbench/ui.ts';
      import { enhanceWorkbenchTimelineAndTooltips } from './src/workbench/model-switch-and-tooltip-ui.ts';
      window.__bootWorkbenchShareE2E = (st) => {
        const root = document.getElementById('workbench-app');
        const baseUi = mountWorkbenchApp(root, {
          async openSetupPage() {},
          async openActivityPage() {},
          async focusGeminiTab() {},
          async setInPageWorkbenchMode() {},
          async pickWorkspace() {},
          async selectWorkspace() {},
          async updatePreferences() {},
          async startTask() {},
          async continueTask() {},
          async resetSession() {},
          async switchConversation() {},
          async renameSession() { return { syncedNative: true }; },
          async deleteSession() { return { syncedNative: false }; },
          async nativeSidebarAction() { return { syncedNative: true }; },
          async enqueueSteering() {},
          async confirmSend() {},
          async decideApproval() {},
          async pause() {},
          async resume() {},
          async stop() {},
          async requestCompaction() { return ''; },
          async restoreLatestCheckpoint() { return []; },
        });
        const ui = enhanceWorkbenchTimelineAndTooltips(root, baseUi);
        ui.updateState(st);
      };
    `;

    const built = await esbuild.build({
      stdin: {
        contents: entryCode,
        resolveDir: resolve(REPO_ROOT, 'extension'),
        loader: 'ts',
      },
      bundle: true,
      write: false,
      format: 'iife',
      platform: 'browser',
      target: 'es2022',
      define: {
        __GCB_BUILD_FLAVOR__: JSON.stringify('all'),
        __GCB_ENABLE_GOOGLE__: JSON.stringify(true),
        __GCB_ENABLE_CHATGPT__: JSON.stringify(true),
      },
    });
    const bundleJs = built.outputFiles[0]!.text;
    const wbHtml = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <title>GCB Workbench Share E2E</title>
    <style>${allCss}</style>
  </head>
  <body>
    <div id="workbench-app"></div>
    <script>${bundleJs.replace(/<\/script/gi, '<\\/script')}</script>
  </body>
</html>`;

    const wb = await startStaticHtmlServer(wbHtml);
    workbenchServer = wb.server;
    workbenchUrl = wb.url;

  });

  test.afterAll(async () => {
    if (workbenchServer) await new Promise<void>(r => workbenchServer.close(() => r()));
  });

  async function openShare(page: Page, imageSpliceUrl?: string) {
    await page.context().route('**/*', route => new URL(route.request().url()).hostname === '127.0.0.1'
      ? route.continue() : route.abort());
    await page.goto(workbenchUrl);

    // Collapse sidebars so the workbench chat stream occupies the full viewport width cleanly,
    // and hook clipboard.write to capture the real rendered PNG bytes for pixel inspection.
    await page.evaluate(
      ({ state, editorUrl }) => {
        window.localStorage.setItem(
          'gcb_workbench_ui_state_v1',
          JSON.stringify({ showLeft: false, showRight: false }),
        );
        if (editorUrl) {
          window.localStorage.setItem('gcb_image_splice_url_override', editorUrl);
        }
        (window as unknown as Record<string, unknown>).__capturedClipboardPngs = [];
        const captured = (window as unknown as Record<string, unknown>).__capturedClipboardPngs as Array<{
          byteLength: number;
          base64: string;
          magic: number[];
        }>;
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            write: async (items: ClipboardItem[]) => {
              for (const item of items) {
                if (item.types.includes('image/png')) {
                  const blob = await item.getType('image/png');
                  const buf = await blob.arrayBuffer();
                  const bytes = new Uint8Array(buf);
                  let binary = '';
                  for (let i = 0; i < bytes.length; i += 1) {
                    binary += String.fromCharCode(bytes[i]!);
                  }
                  captured.push({
                    byteLength: bytes.length,
                    base64: btoa(binary),
                    magic: Array.from(bytes.slice(0, 8)),
                  });
                }
              }
            },
            writeText: async () => undefined,
          },
        });
        (window as unknown as { __bootWorkbenchShareE2E: (s: unknown) => void }).__bootWorkbenchShareE2E(
          state,
        );
      },
      { state: makeRichConversationState(), editorUrl: imageSpliceUrl },
    );

    const shareBtns = page.locator('[data-testid="wb-share-turn-btn"]');
    await expect(shareBtns).toHaveCount(3);

    // Scroll to Turn 2 (index 1) and click its Share button
    const stream = page.locator('[data-testid="wb-chat-stream"]');
    const turn2 = page.locator('section.wb-turn').nth(1);
    await turn2.scrollIntoViewIfNeeded();
    await shareBtns.nth(1).click({ force: true });

    const overlay = page.locator('[data-testid="wb-share-overlay"]');
    const dimBadge = page.locator('[data-testid="wb-share-dim-badge"]');
    await expect(overlay).toBeVisible();
    await expect(dimBadge).toContainText('已选 1 轮');

    // Verify green frame matches workbench stream width
    const widthCheck = await page.evaluate(() => {
      const s = document.querySelector<HTMLElement>('[data-testid="wb-chat-stream"]')!;
      const f = document.querySelector<HTMLElement>('[data-testid="wb-share-frame"]')!;
      return { streamClientW: s.clientWidth, frameW: Math.round(f.getBoundingClientRect().width) };
    });
    expect(Math.abs(widthCheck.streamClientW - widthCheck.frameW)).toBeLessThanOrEqual(2);

    // Scroll UP -> Turn 1 auto-joins (now 2 turns)
    await stream.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(dimBadge).toContainText('已选 2 轮');

    return { stream, overlay, dimBadge, shareBtns, widthCheck };
  }

  test('scroll-expands turns and double-click copies a crisp long PNG', async ({ page }, testInfo) => {
    const { stream, overlay, dimBadge, widthCheck } = await openShare(page);

    // Scroll DOWN -> Turn 3 auto-joins while keeping Turn 1 (now 3 turns!)
    await stream.evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await expect(dimBadge).toContainText('已选 3 轮');

    // Save a screenshot of the live Snipaste-style selection overlay for visual verification
    const outDir = testInfo.outputPath('share-capture-e2e');
    mkdirSync(outDir, { recursive: true });
    await page.screenshot({ path: resolve(outDir, 'overlay-preview.png') });

    // Reset button restores single turn
    await page.locator('[data-testid="wb-share-reset-btn"]').click();
    await expect(dimBadge).toContainText('已选 1 轮');

    // Expand UP to include Turn 1 + Turn 2 (2 turns), then DOUBLE-CLICK inside selection to copy to clipboard!
    await stream.evaluate((el) => {
      el.scrollTop = 0;
    });
    await expect(dimBadge).toContainText('已选 2 轮');

    const clickPt = await page.evaluate(() => {
      const f = document.querySelector<HTMLElement>('[data-testid="wb-share-frame"]')!.getBoundingClientRect();
      return { x: Math.round(f.left + f.width / 2), y: Math.round(f.top + Math.min(120, f.height / 2)) };
    });
    await page.mouse.dblclick(clickPt.x, clickPt.y);

    // Overlay closes after copying to clipboard
    await expect(overlay).toHaveCount(0);

    // Inspect the real PNG bytes written to clipboard + verify real rasterized pixels!
    const clipInspect = await page.evaluate(async () => {
      const list = (window as unknown as Record<string, unknown>).__capturedClipboardPngs as Array<{
        byteLength: number;
        base64: string;
        magic: number[];
      }>;
      const latest = list[list.length - 1];
      if (!latest) return null;

      const img = new Image();
      await new Promise<void>((res, rej) => {
        img.onload = () => res();
        img.onerror = () => rej(new Error('PNG decode failed'));
        img.src = `data:image/png;base64,${latest.base64}`;
      });

      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const ctx = c.getContext('2d')!;
      ctx.drawImage(img, 0, 0);
      const data = ctx.getImageData(0, 0, c.width, c.height).data;
      let darkPixels = 0;
      let whitePixels = 0;
      let midPixels = 0;
      for (let i = 0; i < data.length; i += 16) {
        const r = data[i]!;
        const g = data[i + 1]!;
        const b = data[i + 2]!;
        if (r < 40 && g < 40 && b < 40) darkPixels += 1;
        else if (r > 245 && g > 245 && b > 245) whitePixels += 1;
        else midPixels += 1;
      }
      return {
        byteLength: latest.byteLength,
        magic: latest.magic,
        width: img.naturalWidth,
        height: img.naturalHeight,
        darkPixels,
        whitePixels,
        midPixels,
        base64: latest.base64,
      };
    });

    expect(clipInspect).not.toBeNull();
    // Valid PNG magic header
    expect(clipInspect!.magic).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    // Retina 2x width = streamClientW * 2
    expect(Math.abs(clipInspect!.width - widthCheck.streamClientW * 2)).toBeLessThanOrEqual(4);
    expect(clipInspect!.height).toBeGreaterThan(1200);
    // Real dark user bubble + text + white background (non-blank!)
    expect(clipInspect!.darkPixels).toBeGreaterThan(500);
    expect(clipInspect!.whitePixels).toBeGreaterThan(1000);
    expect(clipInspect!.midPixels).toBeGreaterThan(200);

    writeFileSync(
      resolve(outDir, 'exported-long-screenshot.png'),
      Buffer.from(clipInspect!.base64, 'base64'),
    );

  });

  test('hands off a PNG and reuses the local mock editor window', async ({ page }) => {
    await verifyEditor(page, editorFixture(new URL(workbenchUrl).origin));
  });

  test('imports into the real ImageSplice app and reuses its window @external', async ({ page }) => {
    test.skip(!existsSync(IMAGE_SPLICE_DIST_HTML), 'ImageSplice not built. Set GCB_IMAGE_SPLICE_HTML to dist/index.html.');
    await verifyEditor(page, readFileSync(IMAGE_SPLICE_DIST_HTML, 'utf8'));
  });

  async function verifyEditor(page: Page, html: string) {
    const editor = await startStaticHtmlServer(html);
    try {
      await exerciseHandoff(page, editor.url);
    } finally {
      editor.server.close();
    }
  }

  async function exerciseHandoff(page: Page, editorUrl: string) {
    const { overlay, shareBtns, widthCheck } = await openShare(page, editorUrl);
    const context = page.context();

    // Click Edit button -> opens ImageSplice popup & delivers PNG over cross-origin postMessage!
    const [editorPage] = await Promise.all([
      context.waitForEvent('page'),
      page.locator('[data-testid="wb-share-edit-btn"]').click(),
    ]);

    await editorPage.waitForLoadState('domcontentloaded');
    await expect(editorPage.locator('#mainCanvas')).toBeVisible({ timeout: 10_000 });
    await expect(overlay).toHaveCount(0);

    const editorState1 = await editorPage.evaluate(() => {
      const c = document.getElementById('mainCanvas') as HTMLCanvasElement;
      const tabs = (window as unknown as { __v2Tabs: { getTabsSummary: () => Array<Record<string, unknown>> } })
        .__v2Tabs.getTabsSummary();
      return {
        url: window.location.href,
        canvasW: c.width,
        canvasH: c.height,
        tabs,
      };
    });

    expect(Math.abs(editorState1.canvasW - widthCheck.streamClientW * 2)).toBeLessThanOrEqual(4);
    expect(editorState1.canvasH).toBeGreaterThan(1200);
    // Handoff query parameters cleaned up after import
    expect(editorState1.url).not.toContain('handoff=');
    expect(editorState1.tabs.length).toBe(1);
    expect(editorState1.tabs[0]!.hasImage).toBe(true);
    expect(String(editorState1.tabs[0]!.title)).toContain('2 轮对话');

    await editorPage.screenshot({ path: test.info().outputPath('image-splice-loaded.png') });

    // Second Edit click from Workbench MUST reuse the open ImageSplice window and create Tab #2!
    const pagesBefore = context.pages().length;
    await page.bringToFront();
    const turn3 = page.locator('section.wb-turn').nth(2);
    await turn3.scrollIntoViewIfNeeded();
    await shareBtns.nth(2).click({ force: true });
    await expect(overlay).toBeVisible();
    await page.locator('[data-testid="wb-share-edit-btn"]').click();
    await expect(overlay).toHaveCount(0);

    // Wait for Tab #2 to appear in the SAME ImageSplice window
    await expect
      .poll(async () =>
        editorPage.evaluate(
          () =>
            (window as unknown as { __v2Tabs: { getTabsSummary: () => Array<Record<string, unknown>> } })
              .__v2Tabs.getTabsSummary().length,
        ),
      )
      .toBe(2);

    expect(context.pages().length).toBe(pagesBefore);
    const tabsAfterReuse = await editorPage.evaluate(() =>
      (window as unknown as { __v2Tabs: { getTabsSummary: () => Array<Record<string, unknown>> } })
        .__v2Tabs.getTabsSummary(),
    );
    expect(tabsAfterReuse[0]!.hasImage).toBe(true);
    expect(String(tabsAfterReuse[0]!.title)).toContain('2 轮对话');
    expect(tabsAfterReuse[1]!.hasImage).toBe(true);
    expect(tabsAfterReuse[1]!.active).toBe(true);
    expect(String(tabsAfterReuse[1]!.title)).toContain('1 轮对话');
  }
});
