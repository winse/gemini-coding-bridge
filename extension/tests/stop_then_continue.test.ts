import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sendMessageToGemini } from '../src/adapter';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  PlatformAdapter,
  SendReceipt,
} from '../src/adapter/common/types';
import { AgentRuntime } from '../src/agent/loop';
import { NativeHostClient, ToolClient } from '../src/native/client';
import { NativePortLike, NativeTransport, RpcRequestEnvelope } from '../src/native/transport';
import { CheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';

class MemoryCheckpointStore implements CheckpointStore {
  readonly byId = new Map<string, TaskCheckpoint>();
  latestId: string | null = null;

  async saveCheckpoint(cp: TaskCheckpoint): Promise<void> {
    this.byId.set(cp.sessionId, structuredClone(cp));
    this.latestId = cp.sessionId;
  }

  async loadLatestCheckpoint(): Promise<TaskCheckpoint | null> {
    return this.latestId ? structuredClone(this.byId.get(this.latestId) ?? null) : null;
  }

  async loadCheckpoint(sessionId: string): Promise<TaskCheckpoint | null> {
    return structuredClone(this.byId.get(sessionId) ?? null);
  }

  async listCheckpoints(): Promise<TaskCheckpoint[]> {
    return Array.from(this.byId.values()).map((c) => structuredClone(c));
  }

  async clearLatestPointer(): Promise<void> {
    this.latestId = null;
  }

  async clearAll(): Promise<void> {
    this.byId.clear();
    this.latestId = null;
  }
}

function createFakeHost(): ToolClient {
  return {
    hello: vi.fn(async () => ({
      protocolVersion: 1,
      hostVersion: '0.5.0',
      hostName: 'gcb-host',
      os: 'windows',
    })),
    bindSession: vi.fn(async () => ({ ok: true, projectName: 'demo-app' })),
    closeSession: vi.fn(async () => undefined),
    stopJob: vi.fn(async () => undefined),
    listMcpServers: vi.fn(async () => ({ servers: [], tools: [] })),
    onDisconnect: vi.fn(() => () => undefined),
  } as unknown as ToolClient;
}

function baseCheckpoint(overrides: Partial<TaskCheckpoint> = {}): TaskCheckpoint {
  return {
    sessionId: 's-stop-continue',
    projectName: 'demo-app',
    os: 'windows',
    platform: 'gemini',
    binding: {
      tabId: 1,
      documentId: 'doc-sc',
      conversationKey: 'conv:stop-continue',
      route: '/app/stop-continue',
      workspaceId: 'ws-1',
    },
    mode: 'agent',
    autoSend: true,
    state: 'SEND_RESULT',
    round: 78,
    maxRounds: 0,
    requestId: 'r78',
    pendingOutboundText:
      '以下为本地工具执行结果（GCB/1 数据信封）：```gcb-results\n{"v":1,"type":"results","session":"s-stop-continue","request":"r78","round":78,"results":[],"next":{"request":"r79","round":79}}\n```',
    pendingNextRequestId: 'r79',
    pendingNextRound: 79,
    sendingOutbound: true,
    pendingApproval: null,
    activeJobId: null,
    operations: [],
    recentSummary: '已检索 2 次',
    modifiedFiles: [],
    testStatus: 'not_run',
    pauseReason: null,
    aiQuestion: null,
    finalSummary: null,
    logs: [],
    waitBaselineCount: 1,
    waitBaselineKey: 'a:1',
    updatedAtMs: Date.now(),
    ...overrides,
  } as TaskCheckpoint;
}

describe('Stop then continue (no response regression)', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/app/stop-continue');
    document.body.innerHTML = '';
  });

  it('a send left hanging before Stop never blocks or hijacks the follow-up "继续"', async () => {
    const snap: ConversationSnapshot = {
      route: '/app/stop-continue',
      conversationKey: 'conv:stop-continue',
      documentId: 'doc-sc',
      generating: false,
      userTurnCount: 1,
      userMessageKey: 'u:1',
      lastUserText: 'old results r77',
      assistantTurnCount: 1,
      assistantMessageKey: 'a:1',
      text: '停止后台查找',
      gcbCodeBlocks: [],
      draft: '',
      platformBlocked: false,
      error: null,
    };

    let releaseHungSend: ((r: SendReceipt) => void) | null = null;
    const sentTexts: string[] = [];
    const listeners = new Set<(ev: AdapterEvent) => void>();
    const okReceipt = (): SendReceipt => ({
      ok: true,
      submittedAtMs: Date.now(),
      userMessageKey: snap.userMessageKey,
      assistantBaselineKey: snap.assistantMessageKey,
      assistantBaselineCount: snap.assistantTurnCount,
    });
    const adapter: PlatformAdapter = {
      snapshot: async () => structuredClone(snap),
      send: vi.fn(
        async (
          text: string,
          _expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
        ): Promise<SendReceipt> => {
          sentTexts.push(text);
          if (sentTexts.length === 1) {
            // First (pre-stop) send hangs inside the page (e.g. stuck model menu).
            return new Promise<SendReceipt>((resolve) => {
              releaseHungSend = resolve;
            });
          }
          snap.userTurnCount += 1;
          snap.userMessageKey = `u:${snap.userTurnCount}`;
          snap.lastUserText = text;
          return okReceipt();
        },
      ),
      observe: (cb: (ev: AdapterEvent) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      stopGeneration: async () => undefined,
      markTurnBaseline: () => undefined,
    } as unknown as PlatformAdapter;

    const store = new MemoryCheckpointStore();
    await store.saveCheckpoint(baseCheckpoint());
    const runtime = new AgentRuntime(adapter, createFakeHost(), store, {
      aiPollIntervalMs: 0,
      aiTimeoutMs: 60_000,
    });
    runtime.setUiPanelConnected(true);
    await runtime.recover();

    try {
      const hung = runtime.confirmAndSendPending();
      for (let i = 0; i < 20 && sentTexts.length === 0; i += 1) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(sentTexts).toHaveLength(1);

      await runtime.stop();
      expect(runtime.getCheckpoint()?.state).toBe('PAUSED');

      await runtime.continueUserConversation({
        userMessage: '继续',
        mode: 'agent',
        autoSend: true,
        tabId: 1,
      });

      // The follow-up must actually be dispatched even though the pre-stop send never returned.
      expect(sentTexts).toHaveLength(2);
      expect(sentTexts[1]).toContain('继续');
      expect(sentTexts[1]).toContain('request="r79"');
      let cp = runtime.getCheckpoint()!;
      expect(cp.state).toBe('WAIT_AI');
      expect(cp.round).toBe(79);
      expect(cp.lastSubmittedOutboundText).toBe(sentTexts[1]);

      // When the stale pre-stop send finally resolves, it must not clobber the new run.
      releaseHungSend!(okReceipt());
      await hung;
      cp = runtime.getCheckpoint()!;
      expect(cp.state).toBe('WAIT_AI');
      expect(cp.round).toBe(79);
      expect(cp.requestId).toBe('r79');
      expect(cp.lastSubmittedOutboundText).toBe(sentTexts[1]);
      expect(cp.currentActivity).toContain('第 79 轮');
    } finally {
      runtime.dispose();
    }
  });

  it('sendMessageToGemini does not report success when the payload never lands in the composer', async () => {
    document.body.innerHTML = `
      <main>
        <div id="conversation">
          <user-query data-message-id="u-1">old</user-query>
          <model-response data-message-id="a-1">reply</model-response>
        </div>
        <input-area-v2>
          <rich-textarea>
            <div id="ql" class="ql-editor" contenteditable="true" role="textbox"></div>
          </rich-textarea>
          <button id="send-btn" class="send-button" aria-label="Send message" disabled>Send</button>
        </input-area-v2>
      </main>
    `;
    const input = document.getElementById('ql')!;
    // Simulate an editor that swallows every programmatic write (text never appears).
    Object.defineProperty(input, 'textContent', {
      configurable: true,
      get: () => '',
      set: () => undefined,
    });
    input.replaceChildren = () => undefined;

    const receipt = await sendMessageToGemini(
      document,
      '[用户追问 · 请在当前会话上下文基础上继续]\n继续',
      { documentId: 'doc-1', conversationKey: 'conv:stop-continue' },
      {
        documentId: 'doc-1',
        getHref: () => window.location.href,
        pollIntervalMs: 10,
        clickConfirmTimeoutMs: 40,
        sendWaitTimeoutMs: 250,
      },
    );

    expect(receipt.ok).toBe(false);
    expect(document.querySelectorAll('user-query')).toHaveLength(1);
  });

  it('rebinds Host session after Round-1 Thinking -> Stop -> Resume so list_files/read_files/lesson_search/run_command never hit SESSION_MISMATCH', async () => {
    const boundHostSessions = new Map<string, { workspaceId: string; parentSessionId?: string }>();
    const rpcLog: Array<{ method: string; sessionId?: string; tool?: string }> = [];
    const transport = new NativeTransport(() => {
      const msgListeners = new Set<(m: unknown) => void>();
      const discListeners = new Set<() => void>();
      const port: NativePortLike = {
        postMessage(raw: unknown) {
          const req = raw as RpcRequestEnvelope;
          const sid = typeof req.params?.sessionId === 'string' ? req.params.sessionId : undefined;
          const tool = typeof req.params?.name === 'string' ? req.params.name : undefined;
          rpcLog.push({ method: req.method, sessionId: sid, tool });
          queueMicrotask(() => {
            const reply = (ok: boolean, payload: Record<string, unknown>) => {
              for (const cb of msgListeners) {
                cb(ok ? { v: 1, id: req.id, ok: true, result: payload } : { v: 1, id: req.id, ok: false, error: payload });
              }
            };
            if (req.method === 'hello') {
              reply(true, {
                hostName: 'com.geminicoding.bridge',
                hostVersion: '0.3.28',
                protocolVersion: 1,
                os: 'windows',
                arch: 'x86_64',
                maxFrameBytes: 768 * 1024,
                privilegeNotice: '',
                capabilities: [],
              });
              return;
            }
            if (req.method === 'mcp.list_servers') {
              reply(true, { servers: [], tools: [], projectMcpTrusted: false });
              return;
            }
            if (req.method === 'session.bind') {
              boundHostSessions.set(String(req.params?.sessionId ?? ''), {
                workspaceId: String(req.params?.workspaceId ?? ''),
                parentSessionId:
                  typeof req.params?.parentSessionId === 'string'
                    ? req.params.parentSessionId
                    : undefined,
              });
              reply(true, { projectName: 'FlowStudio' });
              return;
            }
            if (req.method === 'session.close') {
              const targetSid = String(req.params?.sessionId ?? '');
              boundHostSessions.delete(targetSid);
              for (const [k, v] of boundHostSessions.entries()) {
                if (v.parentSessionId === targetSid) boundHostSessions.delete(k);
              }
              reply(true, { closed: true, sessionId: targetSid });
              return;
            }
            if (req.method === 'tool.preview' || req.method === 'tool.call') {
              if (!sid || !boundHostSessions.has(sid)) {
                reply(false, {
                  code: 'SESSION_MISMATCH',
                  message: `Session '${sid ?? ''}' is not bound`,
                  retryable: false,
                });
                return;
              }
              if (req.method === 'tool.preview') {
                reply(true, {
                  operationId: String(req.params?.operationId ?? ''),
                  tool: tool ?? 'run_command',
                  requiresApproval: false,
                  summary: `执行 ${tool}`,
                  expectedHashes: [],
                  risks: [],
                });
                return;
              }
              reply(true, { tool, ok: true, items: ['a.txt'] });
              return;
            }
            reply(true, {});
          });
        },
        disconnect() {
          for (const cb of discListeners) cb();
        },
        onMessage: { addListener: (cb) => msgListeners.add(cb) },
        onDisconnect: { addListener: (cb) => discListeners.add(cb) },
      };
      return port;
    });

    const host = new NativeHostClient(transport);
    const snap: ConversationSnapshot = {
      route: '/app/flow-stop-resume',
      conversationKey: 'conv:flow-stop-resume',
      documentId: 'doc-flow-1',
      generating: false,
      userTurnCount: 0,
      userMessageKey: null,
      lastUserText: '',
      assistantTurnCount: 0,
      assistantMessageKey: null,
      text: '',
      gcbCodeBlocks: [],
      draft: '',
      platformBlocked: false,
      error: null,
    };
    const listeners = new Set<(ev: AdapterEvent) => void>();
    const sentTexts: string[] = [];
    const adapter: PlatformAdapter = {
      snapshot: async () => structuredClone(snap),
      send: vi.fn(async (text: string): Promise<SendReceipt> => {
        sentTexts.push(text);
        snap.userTurnCount += 1;
        snap.userMessageKey = `u:${snap.userTurnCount}`;
        snap.lastUserText = text;
        snap.generating = true;
        return {
          ok: true,
          submittedAtMs: Date.now(),
          userMessageKey: snap.userMessageKey,
          assistantBaselineKey: snap.assistantMessageKey,
          assistantBaselineCount: snap.assistantTurnCount,
        };
      }),
      observe: (cb: (ev: AdapterEvent) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      stopGeneration: async () => {
        snap.generating = false;
      },
      markTurnBaseline: () => undefined,
    } as unknown as PlatformAdapter;

    const store = new MemoryCheckpointStore();
    const runtime = new AgentRuntime(adapter, host, store, {
      aiPollIntervalMs: 0,
      aiTimeoutMs: 60_000,
    });
    runtime.setUiPanelConnected(true);

    try {
      await runtime.startTask({
        tabId: 11,
        workspaceId: 'ws-flowstudio',
        userTask: '只读检查 FlowStudio 目录与可用工具',
        mode: 'agent',
        autoSend: true,
        platform: 'gemini',
      });
      const cp = runtime.getCheckpoint()!;
      expect(cp.state).toBe('WAIT_AI');
      expect(boundHostSessions.has(cp.sessionId)).toBe(true);

      // User stops during long Round-1 Thinking -> closes Host session
      await runtime.stop();
      expect(runtime.getCheckpoint()?.state).toBe('PAUSED');
      expect(boundHostSessions.has(cp.sessionId)).toBe(false);

      // User clicks Resume ("继续监听") and model delivers its Round-1 tool call batch
      await runtime.resume({ tabId: 11 });
      expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');

      const gcbCalls = JSON.stringify({
        v: 1,
        type: 'calls',
        session: cp.sessionId,
        request: 'r1',
        round: 1,
        calls: [
          { id: 'c1', name: 'list_files', args: {} },
          { id: 'c2', name: 'read_files', args: { files: [{ path: 'README.md' }] } },
          { id: 'c3', name: 'lesson_search', args: { query: 'flow' } },
          { id: 'c4', name: 'run_command', args: { program: 'git', args: ['status'] } },
        ],
      });
      snap.generating = false;
      snap.assistantTurnCount = 1;
      snap.assistantMessageKey = 'a:1';
      snap.text = `\`\`\`gcb\n${gcbCalls}\n\`\`\``;
      snap.gcbCodeBlocks = [gcbCalls];

      for (const cb of listeners) {
        cb({ type: 'turn_completed', snapshot: structuredClone(snap) });
      }

      await vi.waitFor(
        () => {
          expect(sentTexts.length).toBeGreaterThanOrEqual(2);
        },
        { timeout: 1500, interval: 15 },
      );

      const resultsOutbound = sentTexts[1]!;
      expect(resultsOutbound).not.toContain('SESSION_MISMATCH');
      expect(resultsOutbound).not.toContain('is not bound');
      expect(resultsOutbound).toContain('"id":"c1"');
      expect(resultsOutbound).toContain('"id":"c4"');
      expect(rpcLog.filter((r) => r.method === 'session.bind')).toHaveLength(2);
    } finally {
      runtime.dispose();
    }
  });

  it('prevents an in-flight stop() from closing a freshly rebound session when continueUserConversation races ahead', async () => {
    const boundHostSessions = new Set<string>();
    const transport = new NativeTransport(() => {
      const msgListeners = new Set<(m: unknown) => void>();
      const port: NativePortLike = {
        postMessage(raw: unknown) {
          const req = raw as RpcRequestEnvelope;
          const sid = typeof req.params?.sessionId === 'string' ? req.params.sessionId : '';
          queueMicrotask(() => {
            const reply = (ok: boolean, payload: Record<string, unknown>) => {
              for (const cb of msgListeners) {
                cb(ok ? { v: 1, id: req.id, ok: true, result: payload } : { v: 1, id: req.id, ok: false, error: payload });
              }
            };
            if (req.method === 'hello') {
              reply(true, {
                hostName: 'com.geminicoding.bridge',
                hostVersion: '0.3.28',
                protocolVersion: 1,
                os: 'windows',
                arch: 'x86_64',
                maxFrameBytes: 768 * 1024,
                privilegeNotice: '',
                capabilities: [],
              });
              return;
            }
            if (req.method === 'mcp.list_servers') {
              reply(true, { servers: [], tools: [], projectMcpTrusted: false });
              return;
            }
            if (req.method === 'session.bind') {
              boundHostSessions.add(sid);
              reply(true, { projectName: 'FlowStudio' });
              return;
            }
            if (req.method === 'session.close') {
              boundHostSessions.delete(sid);
              reply(true, { closed: true, sessionId: sid });
              return;
            }
            if (req.method === 'tool.call') {
              if (!boundHostSessions.has(sid)) {
                reply(false, {
                  code: 'SESSION_MISMATCH',
                  message: `Session '${sid}' is not bound`,
                  retryable: false,
                });
                return;
              }
              reply(true, { items: ['ok.txt'] });
              return;
            }
            reply(true, {});
          });
        },
        disconnect() {},
        onMessage: { addListener: (cb) => msgListeners.add(cb) },
        onDisconnect: { addListener: () => {} },
      };
      return port;
    });

    let releaseStopGeneration: (() => void) | null = null;
    const snap: ConversationSnapshot = {
      route: '/app/stop-race',
      conversationKey: 'conv:stop-race',
      documentId: 'doc-race',
      generating: false,
      userTurnCount: 0,
      userMessageKey: null,
      lastUserText: '',
      assistantTurnCount: 0,
      assistantMessageKey: null,
      text: '',
      gcbCodeBlocks: [],
      draft: '',
      platformBlocked: false,
      error: null,
    };
    const listeners = new Set<(ev: AdapterEvent) => void>();
    const sentTexts: string[] = [];
    const adapter: PlatformAdapter = {
      snapshot: async () => structuredClone(snap),
      send: vi.fn(async (text: string): Promise<SendReceipt> => {
        sentTexts.push(text);
        snap.userTurnCount += 1;
        snap.userMessageKey = `u:${snap.userTurnCount}`;
        snap.lastUserText = text;
        return {
          ok: true,
          submittedAtMs: Date.now(),
          userMessageKey: snap.userMessageKey,
          assistantBaselineKey: snap.assistantMessageKey,
          assistantBaselineCount: snap.assistantTurnCount,
        };
      }),
      observe: (cb: (ev: AdapterEvent) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      stopGeneration: async () =>
        new Promise<void>((resolve) => {
          releaseStopGeneration = resolve;
        }),
      markTurnBaseline: () => undefined,
    } as unknown as PlatformAdapter;

    const runtime = new AgentRuntime(adapter, new NativeHostClient(transport), new MemoryCheckpointStore(), {
      aiPollIntervalMs: 0,
      aiTimeoutMs: 60_000,
    });
    runtime.setUiPanelConnected(true);

    try {
      await runtime.startTask({
        tabId: 12,
        workspaceId: 'ws-flowstudio',
        userTask: '检查目录',
        mode: 'agent',
        autoSend: true,
        platform: 'gemini',
      });
      const cp = runtime.getCheckpoint()!;

      // Kick off stop() whose page stopGeneration hangs briefly
      const stopPromise = runtime.stop();
      await new Promise((r) => setTimeout(r, 10));

      // User immediately clicks Continue before stale stop() finishes awaiting stopGeneration
      await runtime.continueUserConversation({
        userMessage: '继续',
        mode: 'agent',
        autoSend: true,
        tabId: 12,
      });
      expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
      expect(boundHostSessions.has(cp.sessionId)).toBe(true);

      // A stale stop must leave the resumed session's background workers untouched.
      const stopJobs = vi.spyOn(runtime['jobReactor'], 'stopAll');
      releaseStopGeneration!();
      await stopPromise;
      expect(stopJobs).not.toHaveBeenCalled();

      expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
      expect(boundHostSessions.has(cp.sessionId)).toBe(true);

      const gcbCalls = JSON.stringify({
        v: 1,
        type: 'calls',
        session: cp.sessionId,
        request: 'r2',
        round: 2,
        calls: [{ id: 'c1', name: 'list_files', args: {} }],
      });
      snap.assistantTurnCount = 1;
      snap.assistantMessageKey = 'a:1';
      snap.text = `\`\`\`gcb\n${gcbCalls}\n\`\`\``;
      snap.gcbCodeBlocks = [gcbCalls];
      for (const cb of listeners) {
        cb({ type: 'turn_completed', snapshot: structuredClone(snap) });
      }

      await vi.waitFor(
        () => {
          expect(sentTexts.length).toBeGreaterThanOrEqual(3);
        },
        { timeout: 1500, interval: 15 },
      );
      expect(sentTexts[2]).not.toContain('SESSION_MISMATCH');
      expect(sentTexts[2]).toContain('ok.txt');
    } finally {
      runtime.dispose();
    }
  });

  it('rebinds before streaming prefetch & tool execution when reconcileWithLivePageSnapshot wakes a paused session after Host disconnect', async () => {
    const boundHostSessions = new Set<string>();
    const disconnectListeners = new Set<() => void>();
    const transport = new NativeTransport(() => {
      const msgListeners = new Set<(m: unknown) => void>();
      const port: NativePortLike = {
        postMessage(raw: unknown) {
          const req = raw as RpcRequestEnvelope;
          const sid = typeof req.params?.sessionId === 'string' ? req.params.sessionId : '';
          queueMicrotask(() => {
            const reply = (ok: boolean, payload: Record<string, unknown>) => {
              for (const cb of msgListeners) {
                cb(ok ? { v: 1, id: req.id, ok: true, result: payload } : { v: 1, id: req.id, ok: false, error: payload });
              }
            };
            if (req.method === 'hello') {
              reply(true, {
                hostName: 'com.geminicoding.bridge',
                hostVersion: '0.3.28',
                protocolVersion: 1,
                os: 'windows',
                arch: 'x86_64',
                maxFrameBytes: 768 * 1024,
                privilegeNotice: '',
                capabilities: [],
              });
              return;
            }
            if (req.method === 'mcp.list_servers') {
              reply(true, { servers: [], tools: [], projectMcpTrusted: false });
              return;
            }
            if (req.method === 'session.bind') {
              boundHostSessions.add(sid);
              reply(true, { projectName: 'FlowStudio' });
              return;
            }
            if (req.method === 'session.close') {
              boundHostSessions.delete(sid);
              reply(true, { closed: true, sessionId: sid });
              return;
            }
            if (req.method === 'tool.call') {
              if (!boundHostSessions.has(sid)) {
                reply(false, {
                  code: 'SESSION_MISMATCH',
                  message: `Session '${sid}' is not bound`,
                  retryable: false,
                });
                return;
              }
              reply(true, { entries: ['shot01.png'] });
              return;
            }
            reply(true, {});
          });
        },
        disconnect() {},
        onMessage: { addListener: (cb) => msgListeners.add(cb) },
        onDisconnect: { addListener: (cb) => disconnectListeners.add(cb) },
      };
      return port;
    });

    const snap: ConversationSnapshot = {
      route: '/app/reconcile-prefetch',
      conversationKey: 'conv:reconcile-prefetch',
      documentId: 'doc-rp',
      generating: false,
      userTurnCount: 0,
      userMessageKey: null,
      lastUserText: '',
      assistantTurnCount: 0,
      assistantMessageKey: null,
      text: '',
      gcbCodeBlocks: [],
      draft: '',
      platformBlocked: false,
      error: null,
    };
    const listeners = new Set<(ev: AdapterEvent) => void>();
    const sentTexts: string[] = [];
    const adapter: PlatformAdapter = {
      snapshot: async () => structuredClone(snap),
      send: vi.fn(async (text: string): Promise<SendReceipt> => {
        sentTexts.push(text);
        snap.userTurnCount += 1;
        snap.userMessageKey = `u:${snap.userTurnCount}`;
        snap.lastUserText = text;
        snap.generating = true;
        return {
          ok: true,
          submittedAtMs: Date.now(),
          userMessageKey: snap.userMessageKey,
          assistantBaselineKey: snap.assistantMessageKey,
          assistantBaselineCount: snap.assistantTurnCount,
        };
      }),
      observe: (cb: (ev: AdapterEvent) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      stopGeneration: async () => undefined,
      markTurnBaseline: () => undefined,
    } as unknown as PlatformAdapter;

    const host = new NativeHostClient(transport);
    const runtime = new AgentRuntime(adapter, host, new MemoryCheckpointStore(), {
      aiPollIntervalMs: 0,
      aiTimeoutMs: 60_000,
    });
    runtime.setUiPanelConnected(true);

    try {
      await runtime.startTask({
        tabId: 13,
        workspaceId: 'ws-flowstudio',
        userTask: '检查 FlowStudio',
        mode: 'agent',
        autoSend: true,
        platform: 'gemini',
      });
      const cp = runtime.getCheckpoint()!;

      // Simulate Host crash + restart (wipes Host session table AND closes session on client)
      await host.closeSession(cp.sessionId);
      for (const cb of disconnectListeners) cb();
      await vi.waitFor(() => {
        expect(runtime.getCheckpoint()?.state).toBe('PAUSED');
      });

      // Left Gemini tab is still generating -> reconcileWithLivePageSnapshot re-enters WAIT_AI
      snap.generating = true;
      const synced = await runtime.reconcileWithLivePageSnapshot(structuredClone(snap), {
        source: 'adapter_event',
      });
      expect(synced).toBe(true);
      expect(boundHostSessions.has(cp.sessionId)).toBe(true);

      // Streaming closed gcb block triggers speculative prefetch, then turn_completed consumes it
      const gcbCalls = JSON.stringify({
        v: 1,
        type: 'calls',
        session: cp.sessionId,
        request: 'r1',
        round: 1,
        calls: [{ id: 'c1', name: 'list_files', args: {} }],
      });
      snap.assistantTurnCount = 1;
      snap.assistantMessageKey = 'a:1';
      snap.text = `\`\`\`gcb\n${gcbCalls}\n\`\`\``;
      snap.gcbCodeBlocks = [gcbCalls];
      for (const cb of listeners) {
        cb({ type: 'turn_streaming', snapshot: structuredClone(snap) });
      }
      await new Promise((r) => setTimeout(r, 20));
      snap.generating = false;
      for (const cb of listeners) {
        cb({ type: 'turn_completed', snapshot: structuredClone(snap) });
      }

      await vi.waitFor(
        () => {
          expect(sentTexts.length).toBeGreaterThanOrEqual(2);
        },
        { timeout: 1500, interval: 15 },
      );
      expect(sentTexts[1]).not.toContain('SESSION_MISMATCH');
      expect(sentTexts[1]).toContain('shot01.png');
    } finally {
      runtime.dispose();
    }
  });
});
