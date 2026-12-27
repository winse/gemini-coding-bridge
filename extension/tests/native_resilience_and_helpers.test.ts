import { describe, expect, it, vi } from 'vitest';
import {
  buildCheckpointHandoffPrompt,
  isActiveAgentState,
  isSessionDegraded,
  matchesGcbOutboundIdentity,
} from '../src/agent/turn-helpers';
import { NativeHostClient } from '../src/native/client';
import { NativePortLike, NativeRpcError, NativeTransport, RpcRequestEnvelope } from '../src/native/transport';
import type { TaskCheckpoint } from '../src/storage/indexeddb';

interface ControllablePort {
  port: NativePortLike;
  sent: RpcRequestEnvelope[];
  emitMessage(msg: unknown): void;
  triggerUnexpectedDisconnect(): void;
}

function createControllablePort(
  onPost?: (req: RpcRequestEnvelope, ctrl: ControllablePort) => void,
): ControllablePort {
  const messageListeners = new Set<(msg: unknown) => void>();
  const disconnectListeners = new Set<() => void>();
  const sent: RpcRequestEnvelope[] = [];

  const ctrl: ControllablePort = {
    sent,
    port: {
      postMessage(message: unknown) {
        const env = message as RpcRequestEnvelope;
        sent.push(env);
        onPost?.(env, ctrl);
      },
      disconnect() {
        // Explicit extension disconnect
      },
      onMessage: {
        addListener(cb) {
          messageListeners.add(cb);
        },
      },
      onDisconnect: {
        addListener(cb) {
          disconnectListeners.add(cb);
        },
      },
    },
    emitMessage(msg: unknown) {
      for (const cb of messageListeners) {
        cb(msg);
      }
    },
    triggerUnexpectedDisconnect() {
      for (const cb of disconnectListeners) {
        cb();
      }
    },
  };
  return ctrl;
}

describe('NativeTransport & NativeHostClient disconnect resilience and session self-healing', () => {
  it.each([false, true])('advertises the compiled Flow adapter flag (%s) on hello', async enabled => {
    vi.resetModules();
    vi.stubGlobal('__GCB_ENABLE_FLOW__', enabled);
    try {
      const { NativeHostClient: Client } = await import('../src/native/client');
      const ctrl = createControllablePort((req, port) => {
        port.emitMessage({ v: 1, id: req.id, ok: true, result: { protocolVersion: 1 } });
      });
      await new Client(new NativeTransport(() => ctrl.port)).hello();
      expect(ctrl.sent).toMatchObject([{
        method: 'hello',
        params: { protocolVersion: 1, flowAdapterEnabled: enabled },
      }]);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it('marks unexpected port disconnect errors as retryable while explicit disconnect remains non-retryable', async () => {
    let activeCtrl: ControllablePort | null = null;
    const transport = new NativeTransport(() => {
      activeCtrl = createControllablePort();
      return activeCtrl.port;
    });

    const p1 = transport.request('health');
    activeCtrl!.triggerUnexpectedDisconnect();
    await expect(p1).rejects.toMatchObject({
      name: 'NativeRpcError',
      code: 'HOST_UNAVAILABLE',
      retryable: true,
    });

    const p2 = transport.request('health');
    transport.disconnect();
    await expect(p2).rejects.toMatchObject({
      name: 'NativeRpcError',
      code: 'HOST_UNAVAILABLE',
      retryable: false,
    });
  });

  it('automatically reconnects and retries idempotent read-only RPCs once on transient port drop', async () => {
    let connectionCount = 0;
    const transport = new NativeTransport(() => {
      connectionCount += 1;
      const connIdx = connectionCount;
      return createControllablePort((req, ctrl) => {
        if (connIdx === 1) {
          // Simulate host crashing right as request is in flight
          queueMicrotask(() => ctrl.triggerUnexpectedDisconnect());
          return;
        }
        queueMicrotask(() =>
          ctrl.emitMessage({
            v: 1,
            id: req.id,
            ok: true,
            result: { workspaces: [{ workspaceId: 'ws-1', name: 'demo' }] },
          }),
        );
      }).port;
    });

    const client = new NativeHostClient(transport);
    const list = await client.listWorkspaces();
    expect(connectionCount).toBe(2);
    expect(list).toHaveLength(1);
    expect(list[0]?.workspaceId).toBe('ws-1');
  });

  it('transparently replays session.bind after host restart or SESSION_MISMATCH unbound error', async () => {
    const hostBoundSessions = new Set<string>();
    const observedMethods: string[] = [];
    let currentCtrl: ControllablePort | null = null;

    const transport = new NativeTransport(() => {
      // Simulate fresh gcb-host process starting with empty in-memory session table
      hostBoundSessions.clear();
      currentCtrl = createControllablePort((req, ctrl) => {
        observedMethods.push(req.method);
        queueMicrotask(() => {
          if (req.method === 'session.bind') {
            const sid = String(req.params?.sessionId ?? '');
            hostBoundSessions.add(sid);
            ctrl.emitMessage({
              v: 1,
              id: req.id,
              ok: true,
              result: { projectName: 'gemini-coding-bridge' },
            });
            return;
          }
          if (req.method === 'tool.call') {
            const sid = String(req.params?.sessionId ?? '');
            if (!hostBoundSessions.has(sid)) {
              ctrl.emitMessage({
                v: 1,
                id: req.id,
                ok: false,
                error: {
                  code: 'SESSION_MISMATCH',
                  message: `Session '${sid}' is not bound`,
                  retryable: false,
                },
              });
              return;
            }
            ctrl.emitMessage({
              v: 1,
              id: req.id,
              ok: true,
              result: { ok: true, recovered: true },
            });
          }
        });
      });
      return currentCtrl.port;
    });

    const client = new NativeHostClient(transport);
    await client.bindSession({
      sessionId: 'sess-alpha',
      workspaceId: 'ws-1',
      mode: 'agent',
      agentAllowedCommands: ['git status --short'],
      includeBootstrap: true,
    });

    // Case 1: Port disconnects (MV3 SW idle / host restart) -> proactive rebind before next callTool
    currentCtrl!.triggerUnexpectedDisconnect();
    const res1 = await client.callTool({
      sessionId: 'sess-alpha',
      workspaceId: 'ws-1',
      operationId: 'op-1',
      name: 'project_info',
      args: {},
    });
    expect(res1).toEqual({ ok: true, recovered: true });

    // Case 2: Host drops session without port disconnect -> reactive rebind on SESSION_MISMATCH
    hostBoundSessions.clear();
    const res2 = await client.callTool({
      sessionId: 'sess-alpha',
      workspaceId: 'ws-1',
      operationId: 'op-2',
      name: 'write_file',
      args: { path: 'a.txt', content: 'hello' },
    });
    expect(res2).toEqual({ ok: true, recovered: true });
    expect(observedMethods).toEqual([
      'session.bind',
      'session.bind',
      'tool.call',
      'tool.call',
      'session.bind',
      'tool.call',
    ]);

    // Non-bound unknown session still throws SESSION_MISMATCH without infinite loop
    await expect(
      client.callTool({
        sessionId: 'sess-never-bound',
        workspaceId: 'ws-1',
        operationId: 'op-3',
        name: 'project_info',
        args: {},
      }),
    ).rejects.toBeInstanceOf(NativeRpcError);
  });

  it('tracks isSessionBound across bind, disconnect, and parent->child closeSession cascade', async () => {
    let currentCtrl: ControllablePort | null = null;
    const transport = new NativeTransport(() => {
      currentCtrl = createControllablePort((req, ctrl) => {
        queueMicrotask(() => {
          if (req.method === 'session.bind') {
            ctrl.emitMessage({ v: 1, id: req.id, ok: true, result: { projectName: 'FlowStudio' } });
            return;
          }
          if (req.method === 'session.close') {
            ctrl.emitMessage({ v: 1, id: req.id, ok: true, result: { closed: true } });
            return;
          }
          ctrl.emitMessage({ v: 1, id: req.id, ok: true, result: {} });
        });
      });
      return currentCtrl.port;
    });

    const client = new NativeHostClient(transport);
    expect(client.isSessionBound('sess-parent')).toBe(false);

    await client.bindSession({
      sessionId: 'sess-parent',
      workspaceId: 'ws-primary',
      mode: 'agent',
    });
    await client.bindSession({
      sessionId: 'sess-parent::folder::ws-extra',
      parentSessionId: 'sess-parent',
      workspaceId: 'ws-extra',
      mode: 'agent',
    });
    expect(client.isSessionBound('sess-parent')).toBe(true);
    expect(client.isSessionBound('sess-parent::folder::ws-extra')).toBe(true);

    // Unexpected disconnect marks bound sessions as needing rebind
    currentCtrl!.triggerUnexpectedDisconnect();
    expect(client.isSessionBound('sess-parent')).toBe(false);
    expect(client.isSessionBound('sess-parent::folder::ws-extra')).toBe(false);

    // Re-bind both, then closeSession(parent) must cascade cleanup to child companion sessions
    await client.bindSession({
      sessionId: 'sess-parent',
      workspaceId: 'ws-primary',
      mode: 'agent',
    });
    await client.bindSession({
      sessionId: 'sess-parent::folder::ws-extra',
      parentSessionId: 'sess-parent',
      workspaceId: 'ws-extra',
      mode: 'agent',
    });
    await client.closeSession('sess-parent');
    expect(client.isSessionBound('sess-parent')).toBe(false);
    expect(client.isSessionBound('sess-parent::folder::ws-extra')).toBe(false);
  });
});

describe('Extracted agent/turn-helpers module', () => {
  it('evaluates active states, outbound identity markers, degradation thresholds, and handoff prompts', () => {
    expect(isActiveAgentState('WAIT_AI')).toBe(true);
    expect(isActiveAgentState('COMPLETED')).toBe(false);

    expect(
      matchesGcbOutboundIdentity('header session="s-1" request="r-2" round=3', {
        sessionId: 's-1',
        requestId: 'r-2',
        round: 3,
      }),
    ).toBe(true);

    const degraded = isSessionDegraded({
      round: 18,
      cumulativeInjectedBytes: 500 * 1024,
      avgTtftMs: 2400,
    });
    expect(degraded.degraded).toBe(true);
    expect(degraded.reason).toContain('18 轮');

    const prompt = buildCheckpointHandoffPrompt({
      sessionId: 's-1',
      title: '重构任务',
      round: 6,
      recentSummary: '已完成核心模块拆分',
      modifiedFiles: ['src/agent/loop.ts', 'src/agent/turn-helpers.ts'],
      testStatus: 'passed',
      messages: [
        {
          id: 'm1',
          role: 'user',
          createdAtMs: 1,
          parts: [{ kind: 'text', text: '请帮我优化代码结构并补齐单测' }],
        },
      ],
    } as unknown as TaskCheckpoint);
    expect(prompt).toContain('请帮我优化代码结构并补齐单测');
    expect(prompt).toContain('src/agent/turn-helpers.ts');
  });
});
