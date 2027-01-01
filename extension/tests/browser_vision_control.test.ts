import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserControlCoordinator,
  isInspectableBrowserUrl,
  isNavigableBrowserUrl,
} from '../src/background/browser-coordinator';
import { McpCatalogRegistry } from '../src/mcp/catalog';
import { parseGcbMessage } from '../src/protocol/parser';
import { buildInitialTaskPrompt } from '../src/protocol/prompt';
import { AgentRuntime } from '../src/agent/loop';
import { CheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';
import type { AdapterEvent, PlatformAdapter, ConversationSnapshot, SendReceipt } from '../src/adapter/common/types';
import type { ToolClient } from '../src/native/client';
import type { ComposerImageAttachment } from '../src/runtime-messages';

function makeMemoryStore(): CheckpointStore {
  const map = new Map<string, TaskCheckpoint>();
  return {
    saveCheckpoint: async (cp: TaskCheckpoint) => {
      map.set(cp.sessionId, structuredClone(cp));
    },
    loadCheckpoint: async (id: string) => (map.has(id) ? structuredClone(map.get(id)!) : null),
    listCheckpoints: async () => Array.from(map.values()).map((v) => structuredClone(v)),
    deleteCheckpoint: async (id: string) => {
      map.delete(id);
    },
    clearAll: async () => {
      map.clear();
    },
  } as unknown as CheckpointStore;
}

describe('Browser Vision & Control package', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('enforces URL safety boundaries for inspectable and navigable pages', () => {
    expect(isInspectableBrowserUrl('https://flow.google.com/project/1')).toBe(true);
    expect(isInspectableBrowserUrl('http://localhost:3000/dashboard')).toBe(true);
    expect(isInspectableBrowserUrl('file:///C:/tmp/test.html')).toBe(true);
    expect(isInspectableBrowserUrl('chrome://settings')).toBe(false);
    expect(isInspectableBrowserUrl('chrome-extension://abc/page.html')).toBe(false);
    expect(isInspectableBrowserUrl('devtools://devtools/bundled/inspector.html')).toBe(false);
    expect(isInspectableBrowserUrl('javascript:alert(1)')).toBe(false);

    expect(isNavigableBrowserUrl('https://example.com')).toBe(true);
    expect(isNavigableBrowserUrl('http://127.0.0.1:8080')).toBe(true);
    expect(isNavigableBrowserUrl('file:///C:/tmp/test.html')).toBe(false);
    expect(isNavigableBrowserUrl('chrome://extensions')).toBe(false);
  });

  it('keeps browser_* tools disabled by default (without affecting google_flow) and enables them when opted in', () => {
    const defaultPrompt = buildInitialTaskPrompt({
      session: 's-default',
      request: 'r1',
      round: 1,
      projectName: 'demo',
      os: 'windows',
      userTask: '检查项目代码',
      enableFlowTools: true,
    });
    expect(defaultPrompt).toContain('google_flow（');
    expect(defaultPrompt).not.toContain('browser（');
    expect(defaultPrompt).not.toContain('browser_screenshot');

    const catalog = new McpCatalogRegistry();
    const defaultLookup = catalog.executeMetaTool(
      'tool_lookup',
      { pack: 'browser' },
      { enableFlowTools: true },
    );
    expect(defaultLookup.tools).toEqual([]);

    const prompt = buildInitialTaskPrompt({
      session: 's-b',
      request: 'r1',
      round: 1,
      projectName: 'demo',
      os: 'windows',
      userTask: '截取并分析 localhost 页面',
      enableFlowTools: true,
      enableBrowserTools: true,
    });
    expect(prompt).toContain('browser（');
    expect(prompt).not.toContain('- browser_screenshot(');

    const fullLookup = catalog.executeMetaTool(
      'tool_lookup',
      { query: '网页 截图' },
      { enableFlowTools: true, enableBrowserTools: true },
    );
    const fullNames = (fullLookup.tools as Array<{ name: string }>).map((t) => t.name);
    expect(fullNames).toContain('browser_screenshot');
    expect(fullNames).toContain('browser_read_page');
    expect(fullNames).toContain('browser_list_tabs');

    const roLookup = catalog.executeMetaTool(
      'tool_lookup',
      { pack: 'browser' },
      { readOnlyOnly: true, enableFlowTools: true, enableBrowserTools: true },
    );
    const roNames = (roLookup.tools as Array<{ name: string }>).map((t) => t.name);
    expect(roNames).toEqual(['browser_list_tabs', 'browser_screenshot', 'browser_read_page']);

    const schemaRes = catalog.executeMetaTool(
      'get_tool_schema',
      { names: ['browser_screenshot', 'browser_act'] },
      { enableFlowTools: true, enableBrowserTools: true },
    );
    expect((schemaRes.schemas as Array<{ name: string }>).map((s) => s.name)).toEqual([
      'browser_screenshot',
      'browser_act',
    ]);

    const parsed = parseGcbMessage(
      '```gcb\n{"v":1,"type":"calls","session":"s1","request":"r1","round":1,"calls":[{"id":"c1","name":"browser_screenshot","args":{"urlMatch":"flow.google.com","annotate":true,"format":"jpeg","quality":75}},{"id":"c2","name":"browser_act","args":{"action":"click","ref":3}}]}\n```',
      { session: 's1', request: 'r1', round: 1 },
    );
    expect(parsed.kind).toBe('envelope');
  });

  it('rejects browser.* host commands without attaching debugger when isEnabled returns false', async () => {
    const reported: Array<{ requestId: string; result: Record<string, unknown> }> = [];
    const tabsQuery = vi.fn(async () => []);
    const dbgAttach = vi.fn(async () => undefined);
    vi.stubGlobal('chrome', {
      tabs: { query: tabsQuery },
      debugger: { attach: dbgAttach, detach: vi.fn(), sendCommand: vi.fn() },
    });
    const fakeHost = {
      reportBrowserResult: vi.fn(async (requestId: string, result: Record<string, unknown>) => {
        reported.push({ requestId, result });
        return { ok: true };
      }),
    } as unknown as ToolClient;
    const coord = new BrowserControlCoordinator({ host: fakeHost, isEnabled: () => false });
    await coord.handleHostCommand({
      v: 1,
      kind: 'host_command',
      cmdId: 'h-off',
      method: 'browser.list_tabs',
      params: { requestId: 'req-off', args: {} },
    });
    expect(reported[0]?.result).toMatchObject({
      ok: false,
      error: { code: 'PERMISSION_DENIED' },
    });
    expect(tabsQuery).not.toHaveBeenCalled();
    expect(dbgAttach).not.toHaveBeenCalled();
  });

  it('executes list_tabs, screenshot (with annotate cleanup & debugger detach), act password guard, and eval via BrowserControlCoordinator', async () => {
    const reported: Array<{ requestId: string; result: Record<string, unknown> }> = [];
    const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    let attachCount = 0;
    let detachCount = 0;

    const mockTabs = [
      {
        id: 10,
        windowId: 1,
        title: 'Settings',
        url: 'chrome://settings',
        active: false,
        discarded: false,
        lastAccessed: 100,
      },
      {
        id: 42,
        windowId: 1,
        title: 'Google Flow Studio',
        url: 'https://flow.google.com/project/demo',
        active: true,
        discarded: false,
        lastAccessed: 200,
      },
    ];

    vi.stubGlobal('chrome', {
      tabs: {
        query: vi.fn(async () => mockTabs),
        get: vi.fn(async (id: number) => mockTabs.find((t) => t.id === id) ?? null),
        update: vi.fn(async () => mockTabs[1]),
        reload: vi.fn(async () => undefined),
        create: vi.fn(async () => ({ id: 99, url: 'https://example.com', status: 'complete' })),
      },
      windows: {
        get: vi.fn(async () => ({ id: 1, state: 'normal' })),
        update: vi.fn(async () => undefined),
      },
      debugger: {
        attach: vi.fn(async () => {
          attachCount += 1;
        }),
        detach: vi.fn(async () => {
          detachCount += 1;
        }),
        sendCommand: vi.fn(async (_target: unknown, method: string, params?: Record<string, unknown>) => {
          cdpCalls.push({ method, params });
          if (method === 'Page.captureScreenshot') {
            return { data: 'AQIDBA==' };
          }
          if (method === 'Runtime.evaluate') {
            const expr = String(params?.expression ?? '');
            if (expr.includes('__gcb_som_overlay__') && expr.includes('.remove()') && !expr.includes('const cfg =')) {
              return { result: { type: 'undefined' } };
            }
            if (expr.includes('isPassword')) {
              return {
                result: {
                  type: 'object',
                  value: { found: true, x: 50, y: 60, isPassword: true, targetSummary: 'input: pwd' },
                },
              };
            }
            if (expr.trim() === 'document.title') {
              return { result: { type: 'string', value: 'Google Flow Studio' } };
            }
            return {
              result: {
                type: 'object',
                value: {
                  ok: true,
                  elements: [{ ref: 1, tag: 'button', text: 'Create', x: 100, y: 200 }],
                },
              },
            };
          }
          return {};
        }),
      },
    });

    const fakeHost = {
      reportBrowserResult: vi.fn(async (requestId: string, result: Record<string, unknown>) => {
        reported.push({ requestId, result });
        return { ok: true };
      }),
    } as unknown as ToolClient;

    const coord = new BrowserControlCoordinator({ host: fakeHost });

    // 1. list_tabs hides chrome:// by default
    await coord.handleHostCommand({
      v: 1,
      kind: 'host_command',
      cmdId: 'h1',
      method: 'browser.list_tabs',
      params: { requestId: 'req-list', args: {} },
    });
    expect(reported[0]?.result).toMatchObject({ ok: true, count: 1 });
    expect((reported[0]?.result.tabs as Array<{ tabId: number }>)[0]?.tabId).toBe(42);

    // 2. screenshot with annotate captures image, removes overlay, and detaches debugger
    await coord.handleHostCommand({
      v: 1,
      kind: 'host_command',
      cmdId: 'h2',
      method: 'browser.screenshot',
      params: { requestId: 'req-shot', args: { tabId: 42, annotate: true } },
    });
    expect(reported[1]?.result).toMatchObject({
      ok: true,
      tabId: 42,
      mimeType: 'image/jpeg',
      imageBase64: 'AQIDBA==',
    });
    expect(Array.isArray(reported[1]?.result.annotatedElements)).toBe(true);
    expect(cdpCalls.some((c) => c.method === 'Runtime.evaluate' && String(c.params?.expression).includes('.remove()'))).toBe(true);
    expect(attachCount).toBe(1);
    expect(detachCount).toBe(1);

    // 3. act(type) blocks password inputs
    await coord.handleHostCommand({
      v: 1,
      kind: 'host_command',
      cmdId: 'h3',
      method: 'browser.act',
      params: { requestId: 'req-pwd', args: { tabId: 42, action: 'type', selector: 'input[type=password]', text: 'secret' } },
    });
    expect(reported[2]?.result).toMatchObject({
      ok: false,
      error: { code: 'PERMISSION_DENIED' },
    });

    // 4. act(navigate) blocks chrome:// URLs
    await coord.handleHostCommand({
      v: 1,
      kind: 'host_command',
      cmdId: 'h4',
      method: 'browser.act',
      params: { requestId: 'req-nav', args: { action: 'navigate', url: 'chrome://settings' } },
    });
    expect(reported[3]?.result).toMatchObject({
      ok: false,
      error: { code: 'PERMISSION_DENIED' },
    });

    // 5. eval returns serialized value and cleans up debugger
    await coord.handleHostCommand({
      v: 1,
      kind: 'host_command',
      cmdId: 'h5',
      method: 'browser.eval',
      params: { requestId: 'req-eval', args: { tabId: 42, expression: 'document.title' } },
    });
    expect(reported[4]?.result).toMatchObject({ ok: true, value: 'Google Flow Studio' });
    expect(attachCount).toBe(detachCount);
  });

  it('automatically attaches browser_screenshot imageBase64 to Gemini composer via syncComposerImages and strips raw base64 from text envelope', async () => {
    const uploadedBatches: ComposerImageAttachment[][] = [];
    const sentTexts: string[] = [];
    let assistantTurn = 0;
    let snapText = '';

    const currentSnap = (): ConversationSnapshot => ({
      documentId: 'doc-1',
      conversationKey: 'conv-1',
      route: 'https://gemini.google.com/app/conv-1',
      generating: false,
      composerReady: true,
      draft: '',
      userTurnCount: sentTexts.length,
      userMessageKey: sentTexts.length > 0 ? `u-${sentTexts.length}` : null,
      lastUserText: sentTexts[sentTexts.length - 1] ?? '',
      assistantTurnCount: assistantTurn,
      assistantMessageKey: assistantTurn > 0 ? `a-${assistantTurn}` : null,
      text: snapText,
      gcbCodeBlocks: [],
      error: null,
      platformBlocked: false,
    });

    const emitter: { cb: ((ev: AdapterEvent) => void) | null } = { cb: null };
    const adapter: PlatformAdapter = {
      snapshot: vi.fn(async () => currentSnap()),
      observe: vi.fn((cb) => {
        emitter.cb = cb;
        return () => {
          emitter.cb = null;
        };
      }),
      markTurnBaseline: vi.fn(),
      send: vi.fn(async (text: string): Promise<SendReceipt> => {
        sentTexts.push(text);
        return {
          ok: true,
          submittedAtMs: Date.now(),
          userMessageKey: `u-${sentTexts.length}`,
          assistantBaselineKey: assistantTurn > 0 ? `a-${assistantTurn}` : null,
          assistantBaselineCount: assistantTurn,
        };
      }),
      stopGeneration: vi.fn(async () => undefined),
      syncComposerImages: vi.fn(async ({ images }) => {
        uploadedBatches.push(images);
      }),
    };

    const host = {
      onDisconnect: vi.fn(() => () => undefined),
      hello: vi.fn(async () => ({
        hostName: 'com.geminicoding.bridge',
        hostVersion: '0.3.60',
        protocolVersion: 1,
        os: 'windows',
        arch: 'x86_64',
        maxFrameBytes: 262144,
        privilegeNotice: '以当前用户权限运行',
        capabilities: [],
      })),
      health: vi.fn(async () => ({ status: 'ok' })),
      bindSession: vi.fn(async () => ({ projectName: 'Demo' })),
      closeSession: vi.fn(async () => undefined),
      callTool: vi.fn(async (params: { name: string }) => {
        if (params.name === 'browser_screenshot') {
          return {
            ok: true,
            tabId: 42,
            title: 'Google Flow',
            url: 'https://flow.google.com/project/demo',
            mimeType: 'image/jpeg',
            width: 1280,
            height: 720,
            bytes: 4,
            imageBase64: 'AQIDBA==',
          };
        }
        return { ok: true };
      }),
      previewTool: vi.fn(async () => ({ requiresApproval: false, expectedHashes: [] })),
    } as unknown as ToolClient;

    const loop = new AgentRuntime(adapter, host, makeMemoryStore(), {
      aiPollIntervalMs: 0,
    });

    const cp = await loop.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      projectNameOverride: 'Demo',
      mode: 'agent',
      userTask: '截图看看 Flow 页面',
      autoSend: true,
    });

    // Round 1 AI reply asks for browser_screenshot
    assistantTurn = 1;
    snapText = `截取页面\n\`\`\`gcb\n${JSON.stringify({
      v: 1,
      type: 'calls',
      session: cp.sessionId,
      request: 'r1',
      round: 1,
      calls: [{ id: 'c1', name: 'browser_screenshot', args: { urlMatch: 'flow.google.com' } }],
    })}\n\`\`\``;
    emitter.cb?.({ type: 'turn_completed', snapshot: currentSnap() });

    // Wait for tool execution & outbound send of round 1 results
    await vi.waitFor(() => {
      expect(sentTexts.length).toBeGreaterThanOrEqual(2);
    });

    expect(uploadedBatches).toHaveLength(1);
    expect(uploadedBatches[0]).toHaveLength(1);
    expect(uploadedBatches[0]![0]).toMatchObject({
      mimeType: 'image/jpeg',
      dataUrl: 'data:image/jpeg;base64,AQIDBA==',
      kind: 'image',
    });
    const resultMessage = sentTexts[1]!;
    expect(resultMessage).not.toContain('AQIDBA==');
    expect(resultMessage).toContain('imageAttached');
    expect(resultMessage).toContain('原生图片附件');

    await loop.stop();
  });
});
