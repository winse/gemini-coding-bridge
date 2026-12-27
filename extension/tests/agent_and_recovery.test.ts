import 'fake-indexeddb/auto';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { isTrustedGeminiTabSender } from '../entrypoints/background';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  PlatformAdapter,
  SendReceipt,
} from '../src/adapter/common/types';
import { AgentRuntime } from '../src/agent/loop';
import { FailureRepeatTracker } from '../src/agent/turn-gate';
import { NativeRpcError } from '../src/native/transport';
import {
  HostHelloInfo,
  OperationStatusInfo,
  PermissionMode,
  SessionExportInfo,
  ToolClient,
  ToolPreviewInfo,
  WorkspaceSummary,
} from '../src/native/client';
import { CheckpointStore, IndexedDbCheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';

class MockPlatformAdapter implements PlatformAdapter {
  currentSnapshot: ConversationSnapshot = {
    route: '/app/conv-100',
    conversationKey: 'conv:conv-100',
    assistantMessageKey: 'a:0',
    userMessageKey: 'u:0',
    assistantTurnCount: 1,
    userTurnCount: 1,
    text: 'Ready',
    gcbCodeBlocks: [],
    generating: false,
    draft: '',
    error: null,
    platformBlocked: false,
    documentId: 'doc-fixed-1',
  };

  sentMessages: string[] = [];
  private readonly listeners = new Set<(e: AdapterEvent) => void>();

  async snapshot(): Promise<ConversationSnapshot> {
    return structuredClone(this.currentSnapshot);
  }

  async send(
    text: string,
    expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
  ): Promise<SendReceipt> {
    if (
      this.currentSnapshot.documentId !== expected.documentId ||
      this.currentSnapshot.conversationKey !== expected.conversationKey
    ) {
      return {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: null,
        assistantBaselineKey: null,
        assistantBaselineCount: this.currentSnapshot.assistantTurnCount,
        error: { code: 'SESSION_MISMATCH', message: 'Conversation changed' },
      };
    }
    this.sentMessages.push(text);
    this.currentSnapshot.userTurnCount += 1;
    this.currentSnapshot.userMessageKey = `u:${this.currentSnapshot.userTurnCount}`;
    return {
      ok: true,
      submittedAtMs: Date.now(),
      userMessageKey: this.currentSnapshot.userMessageKey,
      assistantBaselineKey: this.currentSnapshot.assistantMessageKey,
      assistantBaselineCount: this.currentSnapshot.assistantTurnCount,
    };
  }

  observe(listener: (event: AdapterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async stopGeneration(): Promise<void> {}

  markTurnBaseline(_snapshot: ConversationSnapshot): void {}

  emitAssistantGcbReply(payload: Record<string, unknown>): void {
    const raw = JSON.stringify(payload);
    this.currentSnapshot.assistantTurnCount += 1;
    this.currentSnapshot.assistantMessageKey = `a:${this.currentSnapshot.assistantTurnCount}`;
    this.currentSnapshot.text = `\`\`\`gcb\n${raw}\n\`\`\``;
    this.currentSnapshot.gcbCodeBlocks = [raw];
    for (const cb of this.listeners) {
      cb({ type: 'turn_completed', snapshot: structuredClone(this.currentSnapshot) });
    }
  }

  switchRoute(newConvKey: string): void {
    const prev = this.currentSnapshot.conversationKey;
    this.currentSnapshot.conversationKey = newConvKey;
    this.currentSnapshot.route = `/app/${newConvKey.replace('conv:', '')}`;
    for (const cb of this.listeners) {
      cb({
        type: 'route_changed',
        previousKey: prev,
        currentKey: newConvKey,
        snapshot: structuredClone(this.currentSnapshot),
      });
    }
  }
}

class MockHostToolClient implements ToolClient {
  executedOps: string[] = [];
  modifiedFiles: string[] = [];
  lastTestStatus = 'not_run';
  pollCounter = 0;
  statusMap = new Map<string, OperationStatusInfo>();

  onDisconnect(_cb: (reason: string) => void): () => void {
    return () => undefined;
  }

  async hello(): Promise<HostHelloInfo> {
    return {
      hostName: 'com.geminicoding.bridge',
      hostVersion: '0.1.0',
      protocolVersion: 1,
      os: 'windows',
      arch: 'x86_64',
      maxFrameBytes: 262144,
      privilegeNotice: '以当前用户权限运行',
      capabilities: [],
    };
  }

  async health(): Promise<Record<string, unknown>> {
    return { status: 'ok' };
  }

  async pickWorkspace(): Promise<WorkspaceSummary> {
    return {
      workspaceId: 'ws-java',
      name: 'my-java-app',
      displayHint: '.../code/my-java-app',
      allowSendToGemini: true,
      lastUsedAtMs: Date.now(),
    };
  }

  async listWorkspaces(): Promise<WorkspaceSummary[]> {
    return [await this.pickWorkspace()];
  }

  async revokeWorkspace(): Promise<void> {}

  async bindSession(_params: {
    sessionId: string;
    workspaceId: string;
    mode: PermissionMode;
  }): Promise<{ projectName: string }> {
    return { projectName: 'my-java-app' };
  }

  async closeSession(): Promise<void> {}

  async previewTool(params: {
    operationId: string;
    name: ToolPreviewInfo['tool'];
    args: Record<string, unknown>;
  }): Promise<ToolPreviewInfo> {
    return {
      operationId: params.operationId,
      tool: params.name,
      requiresApproval: true,
      summary: `预览 ${params.name}`,
      diff: '--- a/Calc.java\n+++ b/Calc.java\n-return a - b;\n+return a + b;',
      expectedHashes: ['src/Calc.java:sha256:v1'],
      risks: [],
    };
  }

  async approveTool(params: {
    operationId: string;
  }): Promise<{ approvalId: string; expiresAtMs: number }> {
    return {
      approvalId: `apr-for-${params.operationId}`,
      expiresAtMs: Date.now() + 300_000,
    };
  }

  async callTool(params: {
    operationId: string;
    name: string;
    args: Record<string, unknown>;
    approvalId?: string;
  }): Promise<Record<string, unknown>> {
    this.executedOps.push(params.operationId);

    if (params.name === 'project_info') {
      return { projectName: 'my-java-app', languages: ['Java (Maven)'] };
    }
    if (params.name === 'list_files') {
      return { entries: [{ path: 'src/Calc.java', kind: 'file', size: 120 }], truncated: false };
    }
    if (params.name === 'search') {
      return {
        matches: [{ path: 'src/Calc.java', line: 3, snippet: 'return a - b;' }],
        truncated: false,
      };
    }
    if (params.name === 'read_files') {
      return {
        files: [
          {
            path: 'src/Calc.java',
            text: 'public class Calc { int add(int a,int b){ return a - b; } }',
            hash: 'sha256:v1',
          },
        ],
      };
    }
    if (params.name === 'edit_files') {
      if (!params.approvalId) throw new Error('Missing approvalId in edit mode');
      if (!this.modifiedFiles.includes('src/Calc.java')) {
        this.modifiedFiles.push('src/Calc.java');
      }
      this.lastTestStatus = 'pending_retest';
      return {
        files: [{ path: 'src/Calc.java', status: 'applied', newHash: 'sha256:v2' }],
      };
    }
    if (params.name === 'run_command') {
      if (!params.approvalId) throw new Error('Missing approvalId for shell');
      const argv = (params.args.args as string[] | undefined) ?? [];
      if (argv.includes('--fail-first')) {
        this.lastTestStatus = 'failed';
        return { testStatus: this.lastTestStatus, exitCode: 1, running: false, stdout: 'Tests run: 1, Failures: 1', stderr: '' };
      }
      if (argv.includes('--long-running')) {
        this.pollCounter = 0;
        return {
          jobId: 'job-long-90s',
          running: true,
          stdout: '[1/3] Compiling...\n',
          stderr: '',
          stdoutCursor: 19,
          stderrCursor: 0,
        };
      }
      return { exitCode: 0, running: false, stdout: 'M src/Calc.java', stderr: '' };
    }
    return {};
  }

  async pollJob(): Promise<Record<string, unknown>> {
    this.pollCounter += 1;
    if (this.pollCounter < 3) {
      return {
        jobId: 'job-long-90s',
        running: true,
        stdout: `[${this.pollCounter + 1}/3] Running suite...\n`,
        stderr: '',
        stdoutCursor: 19 + this.pollCounter * 20,
        stderrCursor: 0,
      };
    }
    this.lastTestStatus = 'passed';
    return {
      testStatus: this.lastTestStatus,
      jobId: 'job-long-90s',
      running: false,
      status: 'exited',
      exitCode: 0,
      stdout: 'BUILD SUCCESS - All tests passed!\n',
      stderr: '',
      stdoutCursor: 100,
      stderrCursor: 0,
    };
  }

  async stopJob(): Promise<Record<string, unknown>> {
    return { stopped: true };
  }

  async operationStatus(operationId: string): Promise<OperationStatusInfo> {
    return (
      this.statusMap.get(operationId) ?? {
        operationId,
        found: false,
        state: 'NOT_FOUND',
      }
    );
  }

  async exportLogs(sessionId?: string): Promise<SessionExportInfo> {
    return {
      dataDirHint: 'GeminiCodingBridge',
      session: {
        sessionId: sessionId ?? 's1',
        workspaceId: 'ws-java',
        mode: 'edit',
        modifiedFiles: [...this.modifiedFiles],
        lastTestStatus: this.lastTestStatus,
      },
      operations: [],
    };
  }

  async clearLogs(): Promise<Record<string, unknown>> {
    return { clearedOperations: 0 };
  }
}

function observeBatchFailures() {
  const tracker = vi.spyOn(FailureRepeatTracker.prototype, 'recordBatchFailures');
  onTestFinished(() => { tracker.mockRestore(); });
  return tracker;
}

describe('AgentRuntime 10-Round Loop, Session Isolation, Recovery & Sender Security', () => {
  it('keeps parallel MCP reads in call order and counts only the failed read', async () => {
    const host = new MockHostToolClient();
    const adapter = new MockPlatformAdapter();
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();
    const runtime = new AgentRuntime(adapter, host, store, { aiPollIntervalMs: 0 });
    const tracker = observeBatchFailures();
    const first = 'local_mcp__project__lookup';
    const second = 'local_mcp__project__inspect';
    runtime.getMcpCatalog().updateSnapshot({
      servers: [], projectMcpTrusted: true,
      tools: ['lookup', 'inspect'].map((rawName) => ({
        qualifiedName: `local_mcp__project__${rawName}`, serverId: 'project', rawName,
        description: rawName, enabled: true, readOnlyHint: true, effectiveReadOnly: true,
        destructiveHint: false, inputSchema: { type: 'object', properties: {} },
      })),
    });
    const success = { isError: false, text: 'Lookup succeeded' };
    const failure = { isError: true, text: 'Inspection failed' };
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    onTestFinished(() => { runtime.dispose(); release(); });
    const calls = vi.spyOn(host, 'callTool').mockImplementation(async ({ name }) => {
      if (name === first) {
        await pending;
        return success;
      }
      return failure;
    });
    const cp = await runtime.startTask({
      tabId: 10, workspaceId: 'ws-java', userTask: 'lookup and inspect', mode: 'agent', autoSend: true,
    });
    adapter.emitAssistantGcbReply({
      v: 1, type: 'calls', session: cp.sessionId, request: 'r1', round: 1,
      calls: [{ id: 'c1', name: first, args: {} }, { id: 'c2', name: second, args: {} }],
    });
    // The second call must finish while the first is still waiting.
    await vi.waitFor(() => expect(runtime.getCheckpoint()?.operations).toMatchObject([
      { callId: 'c1', toolName: first, status: 'IN_FLIGHT' },
      { callId: 'c2', toolName: second, status: 'FAILED' },
    ]));
    expect(adapter.sentMessages).toHaveLength(1);
    expect(tracker).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(adapter.sentMessages).toHaveLength(2));
    expect(calls).toHaveBeenCalledTimes(2);
    const error = { code: 'MCP_TOOL_ERROR', message: expect.stringContaining(failure.text) };
    expect(tracker).toHaveBeenCalledTimes(1);
    expect(tracker).toHaveBeenCalledWith([expect.objectContaining({ toolName: second, ...error })]);
    const saved = runtime.getCheckpoint()!;
    expect(saved.operations).toMatchObject([
      { callId: 'c1', status: 'SUCCEEDED', result: { id: 'c1', ok: true } },
      { callId: 'c2', status: 'FAILED', result: { id: 'c2', ok: false, error } },
    ]);
    const encoded = adapter.sentMessages[1]!.split('```gcb\n')[1]!.split('\n```')[0]!;
    expect(JSON.parse(encoded).results).toMatchObject([
      { id: 'c1', ok: true, data: success },
      { id: 'c2', ok: false, error },
    ]);
    const cards = (saved.messages ?? []).flatMap((m) => m.parts.flatMap((p) =>
      p.kind === 'tool_chain' ? p.items : []));
    expect(cards).toMatchObject([
      { id: 'c1', toolName: first, status: 'ok' },
      { id: 'c2', toolName: second, status: 'error' },
    ]);
  });

  it.each(['read', 'write', 'structured error'])('keeps MCP %s errors failed through live execution and restart', async (kind) => {
    const tracker = observeBatchFailures();
    const host = new MockHostToolClient();
    const adapter = new MockPlatformAdapter();
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();
    const runtime = new AgentRuntime(adapter, host, store, { aiPollIntervalMs: 0 });
    const name = 'local_mcp__project__lookup';
    const details = { isError: true, text: 'Server declined lookup', durationMs: 5 };
    const error = { code: 'MCP_TOOL_ERROR' as const, message: details.text, retryable: false, details };
    const calls = vi.spyOn(host, 'callTool').mockImplementation(async () => {
      if (kind === 'structured error') throw new NativeRpcError(error);
      return details;
    });
    const preview = host.previewTool.bind(host);
    host.previewTool = async (args) => ({ ...await preview(args), requiresApproval: false });
    runtime.getMcpCatalog().updateSnapshot({
      servers: [], projectMcpTrusted: true,
      tools: [{
        qualifiedName: name, serverId: 'project', rawName: 'lookup', description: 'Lookup',
        enabled: true, readOnlyHint: kind === 'read', effectiveReadOnly: kind === 'read',
        destructiveHint: false, inputSchema: { type: 'object', properties: {} },
      }],
    });
    const cp = await runtime.startTask({
      tabId: 10, workspaceId: 'ws-java', userTask: 'lookup', mode: 'agent', autoSend: true,
    });
    adapter.emitAssistantGcbReply({
      v: 1, type: 'calls', session: cp.sessionId, request: 'r1', round: 1,
      calls: [{ id: 'c1', name, args: {} }],
    });
    await vi.waitFor(() => expect(runtime.getCheckpoint()?.round).toBe(2));
    const saved = structuredClone(runtime.getCheckpoint()!);
    const op = saved.operations.at(-1)!;
    expect(op.status).toBe('FAILED');
    expect(op.result?.error?.code).toBe('MCP_TOOL_ERROR');
    expect(tracker).toHaveBeenCalledTimes(1);
    expect(tracker).toHaveBeenCalledWith([expect.objectContaining({
      toolName: name, code: error.code, message: expect.stringContaining(details.text),
    })]);
    expect(adapter.sentMessages[1]).toContain('"ok":false');
    expect(adapter.sentMessages[1]).toContain('Server declined lookup');
    const cards = (saved.messages ?? []).flatMap((m) => m.parts.flatMap((p) =>
      p.kind === 'tool_card' ? [p.item] : p.kind === 'tool_chain' ? p.items : []));
    expect(cards).toContainEqual(expect.objectContaining({ toolName: name, status: 'error' }));
    runtime.dispose();

    op.status = 'IN_FLIGHT';
    delete op.result;
    host.statusMap.set(op.operationId, {
      operationId: op.operationId, found: true,
      ...(kind === 'structured error'
        ? { state: 'FAILED' as const, error }
        : { state: 'SUCCEEDED' as const, cachedResult: details }),
    });
    await store.saveCheckpoint(saved);
    const restarted = new AgentRuntime(adapter, host, store, { aiPollIntervalMs: 0 });
    const recovered = await restarted.recover();
    expect(recovered?.operations.at(-1)).toMatchObject({
      status: 'FAILED',
      result: { ok: false, error: { code: 'MCP_TOOL_ERROR', message: expect.stringContaining(details.text) } },
    });
    if (kind === 'structured error') expect(recovered?.operations.at(-1)?.result?.error?.details).toEqual(details);
    expect(calls).toHaveBeenCalledTimes(1);
    expect(tracker).toHaveBeenCalledTimes(1);
    restarted.dispose();
  });

  it('uses only Host verification evidence, never a test substring in a command path', async () => {
    const host = new MockHostToolClient();
    const adapter = new MockPlatformAdapter();
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();
    const runtime = new AgentRuntime(adapter, host, store, { aiPollIntervalMs: 0 });
    const cp = await runtime.startTask({
      tabId: 10, workspaceId: 'ws-java', userTask: 'inspect history', mode: 'agent', autoSend: true,
    });
    const preview = host.previewTool.bind(host);
    host.previewTool = async (args) => ({ ...await preview(args), requiresApproval: false });
    const call = vi.spyOn(host, 'callTool')
      .mockResolvedValueOnce({ exitCode: 0, running: false })
      .mockResolvedValueOnce({ exitCode: 0, running: false, testStatus: 'passed' })
      .mockResolvedValueOnce({ exitCode: 0, running: false, testStatus: 'pending_retest' })
      .mockResolvedValueOnce({ exitCode: 0, running: false, testStatus: 'failed' })
      .mockRejectedValueOnce(new NativeRpcError({
        code: 'UNKNOWN_OUTCOME', message: 'rollback blocked', retryable: false,
        details: { testStatus: 'pending_retest' },
      }));
    const statuses = ['not_run', 'passed', 'pending_retest', 'failed', 'pending_retest'];
    for (let round = 1; round <= statuses.length; round++) {
      adapter.emitAssistantGcbReply({
        v: 1, type: 'calls', session: cp.sessionId, request: 'r' + round, round,
        calls: round === 5
          ? [{ id: 'c1', name: 'edit_files', args: { edits: [{ path: 'src/Calc.java', oldText: 'a', newText: 'b' }] } }]
          : [{ id: 'c1', name: 'run_command', args: round === 1
            ? { program: 'git', args: ['log', '--', 'tests'] }
            : { program: 'verify', args: [String(round)] } }],
      });
      if (round < 5) await vi.waitFor(() => expect(runtime.getCheckpoint()?.round).toBe(round + 1));
      else await vi.waitFor(() => expect(runtime.getCheckpoint()?.operations.at(-1)?.result?.error?.code).toBe('UNKNOWN_OUTCOME'));
      expect(runtime.getCheckpoint()?.testStatus).toBe(statuses[round - 1]);
    }
    expect(call).toHaveBeenCalledTimes(statuses.length);
    runtime.dispose();
  });

  it('completes a full 10-round closed loop without duplicate side effects and uses Host truth on done', async () => {
    const adapter = new MockPlatformAdapter();
    const host = new MockHostToolClient();
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();

    const runtime = new AgentRuntime(adapter, host, store, { jobPollIntervalMs: 10 });
    const cp0 = await runtime.startTask({
      tabId: 10,
      workspaceId: 'ws-java',
      userTask: '修复 Calc.add 单测并验证',
      mode: 'edit',
      autoSend: true,
    });

    const sessionId = cp0.sessionId;
    expect(adapter.sentMessages).toHaveLength(1);
    expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');

    const waitState = async (target: string) => {
      for (let i = 0; i < 60; i++) {
        if (runtime.getCheckpoint()?.state === target) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`Timed out waiting for state ${target}, current=${runtime.getCheckpoint()?.state}`);
    };

    const waitRound = async (round: number) => {
      for (let i = 0; i < 80; i++) {
        const c = runtime.getCheckpoint();
        if (c?.state === 'WAIT_AI' && c.round === round) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`Timed out waiting for WAIT_AI round ${round}`);
    };

    adapter.emitAssistantGcbReply({
      v: 1,
      type: 'calls',
      session: sessionId,
      request: 'r1',
      round: 1,
      calls: [
        { id: 'c1', name: 'project_info', args: {} },
        { id: 'c2', name: 'list_files', args: { path: '.' } },
      ],
    });
    await waitRound(2);

    adapter.emitAssistantGcbReply({
      v: 1,
      type: 'calls',
      session: sessionId,
      request: 'r2',
      round: 2,
      calls: [{ id: 'c1', name: 'search', args: { query: 'add', mode: 'literal' } }],
    });
    await waitRound(3);

    adapter.emitAssistantGcbReply({
      v: 1,
      type: 'calls',
      session: sessionId,
      request: 'r3',
      round: 3,
      calls: [{ id: 'c1', name: 'read_files', args: { files: [{ path: 'src/Calc.java' }] } }],
    });
    await waitRound(4);

    adapter.emitAssistantGcbReply({
      v: 1,
      type: 'calls',
      session: sessionId,
      request: 'r4',
      round: 4,
      calls: [
        {
          id: 'c1',
          name: 'edit_files',
          args: {
            edits: [
              {
                path: 'src/Calc.java',
                oldText: 'return a - b;',
                newText: 'return a + b;',
                expectedHash: 'sha256:v1',
              },
            ],
          },
        },
      ],
    });
    await waitState('APPROVAL');
    await runtime.decideApproval('allow_once');
    await waitRound(5);

    adapter.emitAssistantGcbReply({
      v: 1,
      type: 'calls',
      session: sessionId,
      request: 'r5',
      round: 5,
      calls: [{ id: 'c1', name: 'run_command', args: { program: 'mvn.cmd', args: ['test', '--fail-first'] } }],
    });
    await waitState('APPROVAL');
    await runtime.decideApproval('allow_once');
    await waitRound(6);
    expect(runtime.getCheckpoint()?.testStatus).toBe('failed');

    adapter.emitAssistantGcbReply({
      v: 1,
      type: 'calls',
      session: sessionId,
      request: 'r6',
      round: 6,
      calls: [{ id: 'c1', name: 'read_files', args: { files: [{ path: 'src/Calc.java' }] } }],
    });
    await waitRound(7);

    adapter.emitAssistantGcbReply({
      v: 1,
      type: 'calls',
      session: sessionId,
      request: 'r7',
      round: 7,
      calls: [
        {
          id: 'c1',
          name: 'edit_files',
          args: {
            edits: [
              {
                path: 'src/Calc.java',
                oldText: 'return a + b;',
                newText: 'return Math.addExact(a, b);',
                expectedHash: 'sha256:v2',
              },
            ],
          },
        },
      ],
    });
    await waitState('APPROVAL');
    await runtime.decideApproval('allow_once');
    await waitRound(8);

    adapter.emitAssistantGcbReply({
      v: 1,
      type: 'calls',
      session: sessionId,
      request: 'r8',
      round: 8,
      calls: [
        {
          id: 'c1',
          name: 'run_command',
          args: { program: 'flutter.bat', args: ['test', '--long-running'] },
        },
      ],
    });
    await waitState('APPROVAL');
    await runtime.decideApproval('allow_once');
    await waitRound(9);
    expect(host.pollCounter).toBe(3);
    expect(runtime.getCheckpoint()?.testStatus).toBe('passed');

    adapter.emitAssistantGcbReply({
      v: 1,
      type: 'calls',
      session: sessionId,
      request: 'r9',
      round: 9,
      calls: [{ id: 'c1', name: 'run_command', args: { program: 'git', args: ['status', '--short'] } }],
    });
    await waitState('APPROVAL');
    await runtime.decideApproval('allow_once');
    await waitRound(10);

    adapter.emitAssistantGcbReply({
      v: 1,
      type: 'done',
      session: sessionId,
      request: 'r10',
      round: 10,
      summary: '已完成修复并通过全套单元测试',
    });
    await waitState('COMPLETED');

    const finalCp = runtime.getCheckpoint()!;
    expect(finalCp.state).toBe('COMPLETED');
    expect(finalCp.modifiedFiles).toEqual(['src/Calc.java']);
    expect(finalCp.testStatus).toBe('passed');

    const uniqueOps = new Set(host.executedOps);
    expect(uniqueOps.size).toBe(host.executedOps.length);
    runtime.dispose();
  });

  it('isolates results and pauses immediately if user switches Gemini conversation mid-task', async () => {
    const adapter = new MockPlatformAdapter();
    const host = new MockHostToolClient();
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();

    const runtime = new AgentRuntime(adapter, host, store);
    await runtime.startTask({
      tabId: 10,
      workspaceId: 'ws-java',
      userTask: '读取项目信息',
      mode: 'edit',
      autoSend: true,
    });

    const sentBeforeSwitch = adapter.sentMessages.length;
    adapter.switchRoute('conv:other-chat-999');
    await new Promise((r) => setTimeout(r, 20));

    expect(runtime.getCheckpoint()?.state).toBe('PAUSED');
    expect(runtime.getCheckpoint()?.pauseReason).toContain('会话切换');
    expect(adapter.sentMessages.length).toBe(sentBeforeSwitch);
    runtime.dispose();
  });

  it('marks SEND_RESULT with sendingOutbound=true during autoSend, deduplicates concurrent sends, and clears on error', async () => {
    const adapter = new MockPlatformAdapter();
    const host = new MockHostToolClient();
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();

    const originalSend = adapter.send.bind(adapter);
    let releaseSend: (() => void) | null = null;
    let blockNextSend = false;
    let failNextSendWithThrow = false;
    adapter.send = async (text, expected) => {
      if (failNextSendWithThrow) {
        failNextSendWithThrow = false;
        throw new Error('transient tab disconnect');
      }
      if (blockNextSend) {
        blockNextSend = false;
        await new Promise<void>((resolve) => {
          releaseSend = resolve;
        });
      }
      return originalSend(text, expected);
    };

    const runtime = new AgentRuntime(adapter, host, store);
    const sendResultSnapshots: Array<{ sendingOutbound?: boolean; activity?: string | null }> = [];
    runtime.subscribe((cp) => {
      if (cp?.state === 'SEND_RESULT') {
        sendResultSnapshots.push({
          sendingOutbound: cp.sendingOutbound,
          activity: cp.currentActivity,
        });
      }
    });

    blockNextSend = true;
    const startPromise = runtime.startTask({
      tabId: 10,
      workspaceId: 'ws-java',
      userTask: '自动续轮测试',
      mode: 'agent',
      autoSend: true,
    });

    await vi.waitFor(() => expect(releaseSend).not.toBeNull());
    expect(runtime.getCheckpoint()?.state).toBe('SEND_RESULT');
    expect(runtime.getCheckpoint()?.sendingOutbound).toBe(true);
    expect(runtime.getCheckpoint()?.currentActivity).toContain('正在自动发送');
    expect(runtime.getCheckpoint()?.currentActivity).not.toContain('等待确认发送');

    // Concurrent confirmAndSendPending while send is in flight must be ignored
    await runtime.confirmAndSendPending();
    releaseSend!();
    await startPromise;

    expect(adapter.sentMessages).toHaveLength(1);
    expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    expect(runtime.getCheckpoint()?.sendingOutbound).toBe(false);
    expect(sendResultSnapshots.every((s) => s.sendingOutbound === true)).toBe(true);

    // Unexpected throw during tool-result auto-send transitions cleanly to PAUSED with sendingOutbound=false and preserves pendingOutboundText for retry
    const sessionId = runtime.getCheckpoint()!.sessionId;
    const prevSendResultCount = sendResultSnapshots.length;
    failNextSendWithThrow = true;
    adapter.emitAssistantGcbReply({
      v: 1,
      type: 'calls',
      session: sessionId,
      request: 'r1',
      round: 1,
      calls: [{ id: 'c1', tool: 'list_files', args: { path: '.' } }],
    });
    await vi.waitFor(() => expect(runtime.getCheckpoint()?.state).toBe('PAUSED'));
    expect(sendResultSnapshots.length).toBeGreaterThan(prevSendResultCount);
    expect(sendResultSnapshots[sendResultSnapshots.length - 1]?.sendingOutbound).toBe(true);
    expect(runtime.getCheckpoint()?.state).toBe('PAUSED');
    expect(runtime.getCheckpoint()?.sendingOutbound).toBe(false);
    expect(runtime.getCheckpoint()?.pendingOutboundText).toBeTruthy();
    expect(runtime.getCheckpoint()?.pauseReason).toContain('transient tab disconnect');

    runtime.dispose();
  });

  it('marks crashed IN_FLIGHT operations as UNKNOWN on recovery and refuses automatic replay', async () => {
    const adapter = new MockPlatformAdapter();
    const host = new MockHostToolClient();
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();

    await store.saveCheckpoint({
      sessionId: 's-crash',
      projectName: 'my-java-app',
      os: 'windows',
      binding: {
        tabId: 10,
        documentId: 'doc-fixed-1',
        conversationKey: 'conv:conv-100',
        workspaceId: 'ws-java',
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
      pendingApproval: null,
      activeJobId: null,
      operations: [
        {
          operationId: 's-crash:r2:a_2:c1',
          callId: 'c1',
          toolName: 'run_command',
          status: 'IN_FLIGHT',
          summary: 'run_command',
        },
      ],
      recentSummary: '执行命令中',
      modifiedFiles: [],
      testStatus: 'not_run',
      pauseReason: null,
      aiQuestion: null,
      finalSummary: null,
      logs: [],
      updatedAtMs: Date.now(),
    });

    host.statusMap.set('s-crash:r2:a_2:c1', {
      operationId: 's-crash:r2:a_2:c1',
      found: true,
      toolName: 'run_command',
      state: 'UNKNOWN',
    });

    const runtime = new AgentRuntime(adapter, host, store);
    const recovered = await runtime.recover();

    expect(recovered?.state).toBe('PAUSED');
    expect(recovered?.operations[0]?.status).toBe('UNKNOWN');
    expect(recovered?.pauseReason).toContain('UNKNOWN_OUTCOME');
    expect(host.executedOps).toHaveLength(0);
    runtime.dispose();
  });

  it('validates Chrome sender metadata and rejects forged origins, iframes, or foreign extensions', () => {
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
    };

    expect(
      isTrustedGeminiTabSender({
        id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        frameId: 0,
        url: 'https://gemini.google.com/app/123',
        tab: { id: 5 } as chrome.tabs.Tab,
      }),
    ).toBe(true);

    expect(
      isTrustedGeminiTabSender({
        id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        frameId: 1,
        url: 'https://gemini.google.com/app/123',
        tab: { id: 5 } as chrome.tabs.Tab,
      }),
    ).toBe(false);

    expect(
      isTrustedGeminiTabSender({
        id: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        frameId: 0,
        url: 'https://evil.example.com/gemini.google.com',
        tab: { id: 5 } as chrome.tabs.Tab,
      }),
    ).toBe(false);

    expect(
      isTrustedGeminiTabSender({
        id: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        frameId: 0,
        url: 'https://gemini.google.com/app/123',
        tab: { id: 5 } as chrome.tabs.Tab,
      }),
    ).toBe(false);
  });

  it('defaults to unlimited dialogue rounds and clears legacy round caps on recover, while preserving explicit caps', async () => {
    const adapter = new MockPlatformAdapter();
    const host = new MockHostToolClient();
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();

    // Legacy checkpoint with old maxRounds: 50 at round 50 should recover with maxRounds=0 (unlimited)
    await store.saveCheckpoint({
      sessionId: 's-unlimited',
      projectName: 'my-java-app',
      os: 'windows',
      binding: {
        tabId: 10,
        documentId: 'doc-fixed-1',
        conversationKey: 'conv:conv-100',
        workspaceId: 'ws-java',
      },
      mode: 'agent',
      autoSend: true,
      state: 'WAIT_AI',
      round: 50,
      maxRounds: 50,
      requestId: 'r50',
      pendingOutboundText: null,
      pendingNextRequestId: null,
      pendingNextRound: null,
      pendingApproval: null,
      activeJobId: null,
      operations: [],
      recentSummary: '执行中',
      modifiedFiles: [],
      testStatus: 'not_run',
      pauseReason: null,
      aiQuestion: null,
      finalSummary: null,
      logs: [],
      updatedAtMs: Date.now(),
    });

    const runtime = new AgentRuntime(adapter, host, store);
    const recovered = await runtime.recover();
    expect(recovered?.maxRounds).toBe(0);

    // Resume from recovered state and verify round 50 advances to round 51 without hitting a 50-round cap
    await runtime.resume();
    adapter.emitAssistantGcbReply({
      v: 1,
      type: 'calls',
      session: 's-unlimited',
      request: 'r50',
      round: 50,
      calls: [{ id: 'c1', name: 'project_info', args: {} }],
    });
    for (let i = 0; i < 60; i += 1) {
      const c = runtime.getCheckpoint();
      if (c?.state === 'WAIT_AI' && c.round === 51) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(runtime.getCheckpoint()?.round).toBe(51);
    expect(runtime.getCheckpoint()?.maxRounds).toBe(0);
    expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    expect(runtime.getCheckpoint()?.pauseReason).toBeNull();
    runtime.dispose();

    // Explicit maxRounds (e.g. subagent budget) still enforces cap
    const capAdapter = new MockPlatformAdapter();
    const capStore = new IndexedDbCheckpointStore();
    await capStore.clearAll();
    const capRuntime = new AgentRuntime(capAdapter, host, capStore, { maxRounds: 1 });
    await capRuntime.startTask({
      tabId: 10,
      workspaceId: 'ws-java',
      userTask: 'test explicit cap',
      mode: 'ask',
      autoSend: true,
    });
    const capSession = capRuntime.getCheckpoint()!.sessionId;
    expect(capRuntime.getCheckpoint()?.maxRounds).toBe(1);
    capAdapter.emitAssistantGcbReply({
      v: 1,
      type: 'calls',
      session: capSession,
      request: 'r1',
      round: 1,
      calls: [{ id: 'c1', name: 'project_info', args: {} }],
    });
    for (let i = 0; i < 60; i += 1) {
      if (capRuntime.getCheckpoint()?.state === 'PAUSED') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(capRuntime.getCheckpoint()?.state).toBe('PAUSED');
    expect(capRuntime.getCheckpoint()?.pauseReason).toContain('已达到最大轮次上限 (1 轮)');
    capRuntime.dispose();
  });

  it('auto-reconnects IndexedDbCheckpointStore when cached IDBDatabase is closing/closed and keeps stop() resilient', async () => {
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();

    const makeCp = (sessionId: string, round: number): TaskCheckpoint => ({
      sessionId,
      projectName: 'demo-proj',
      os: 'windows',
      platform: 'aistudio',
      binding: {
        tabId: 12,
        documentId: 'doc-12',
        conversationKey: 'aistudio:prompt:p1',
        route: '/prompts/p1',
        workspaceId: 'ws-java',
      },
      mode: 'edit',
      autoSend: true,
      state: 'WAIT_AI',
      round,
      maxRounds: 0,
      requestId: `r${round}`,
      pendingOutboundText: null,
      pendingNextRequestId: null,
      pendingNextRound: null,
      pendingApproval: null,
      activeJobId: null,
      operations: [],
      recentSummary: '',
      modifiedFiles: [],
      testStatus: 'not_run',
      pauseReason: null,
      aiQuestion: null,
      finalSummary: null,
      logs: [],
      updatedAtMs: Date.now(),
    });

    await store.saveCheckpoint(makeCp('sess-idb-1', 1));

    // Simulate Chromium closing the cached IDBDatabase handle right before a transaction
    const cachedDb = (store as unknown as { activeDb: IDBDatabase | null }).activeDb;
    expect(cachedDb).not.toBeNull();
    cachedDb!.close();

    // Even though the previous handle is closing/closed, saveCheckpoint and loadCheckpoint must recover transparently
    await store.saveCheckpoint(makeCp('sess-idb-1', 2));
    const reloaded = await store.loadCheckpoint('sess-idb-1');
    expect(reloaded?.round).toBe(2);

    // Simulate an explicit `onclose` event invalidating the active handle
    const reopenedDb = (store as unknown as { activeDb: IDBDatabase | null }).activeDb;
    expect(reopenedDb).not.toBeNull();
    expect(reopenedDb).not.toBe(cachedDb);
    reopenedDb!.onclose?.(new Event('close'));
    const latest = await store.loadLatestCheckpoint();
    expect(latest?.sessionId).toBe('sess-idb-1');
    expect(latest?.round).toBe(2);

    // Simulate `InvalidStateError` thrown directly by `db.transaction` (race before onclose fires)
    const liveDb = (store as unknown as { activeDb: IDBDatabase | null }).activeDb!;
    const origTx = liveDb.transaction.bind(liveDb);
    let injectedOnce = false;
    liveDb.transaction = ((...args: Parameters<IDBDatabase['transaction']>) => {
      if (!injectedOnce) {
        injectedOnce = true;
        const err = new Error(
          "Failed to execute 'transaction' on 'IDBDatabase': The database connection is closing.",
        );
        err.name = 'InvalidStateError';
        throw err;
      }
      return origTx(...args);
    }) as IDBDatabase['transaction'];

    await store.saveCheckpoint(makeCp('sess-idb-1', 3));
    expect((await store.loadCheckpoint('sess-idb-1'))?.round).toBe(3);

    // Even if checkpoint persistence fails completely during stop(), runtime must finish stopping and transition to PAUSED
    const failingStore: CheckpointStore = {
      saveCheckpoint: async () => {
        throw new Error('Simulated persistent IDB failure');
      },
      loadLatestCheckpoint: async () => null,
      loadCheckpoint: async () => null,
      clearAll: async () => undefined,
    };
    const host = new MockHostToolClient();
    const adapter = new MockPlatformAdapter();
    let allowSave = true;
    const toggleStore: CheckpointStore = {
      saveCheckpoint: async (cp, opts) => {
        if (!allowSave) return failingStore.saveCheckpoint(cp, opts);
        return store.saveCheckpoint(cp, opts);
      },
      loadLatestCheckpoint: () => store.loadLatestCheckpoint(),
      loadCheckpoint: (id) => store.loadCheckpoint(id),
      clearAll: () => store.clearAll(),
    };
    const runtime = new AgentRuntime(adapter, host, toggleStore);
    await runtime.startTask({
      tabId: 12,
      workspaceId: 'ws-java',
      userTask: 'test resilient stop',
      mode: 'ask',
      autoSend: true,
    });
    allowSave = false;
    await expect(runtime.stop()).resolves.toBeUndefined();
    expect(runtime.getCheckpoint()?.state).toBe('PAUSED');
    runtime.dispose();
  });

  it('never pauses mutation tasks during 22+ continuous non-repeating exploration rounds and still catches genuine repetition', async () => {
    const adapter = new MockPlatformAdapter();
    const host = new MockHostToolClient();
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();

    const runtime = new AgentRuntime(adapter, host, store);
    const cp0 = await runtime.startTask({
      tabId: 10,
      workspaceId: 'ws-java',
      userTask: '深入重构整个订单与结算模块',
      mode: 'edit',
      autoSend: true,
    });
    const sessionId = cp0.sessionId;

    // 22 consecutive non-repeating rounds (past the old 18-round hard cap!) must NEVER pause
    for (let r = 1; r <= 22; r += 1) {
      const call =
        r === 20
          ? { id: `c${r}`, name: 'search', args: { queries: ['OrderService', 'BillingEngine'] } }
          : r === 21
            ? { id: `c${r}`, name: 'read_files', args: { files: [{ path: 'src/BigModule.java', outlineOnly: true }] } }
            : r === 22
              ? { id: `c${r}`, name: 'read_files', args: { files: [{ path: 'src/BigModule.java' }] } }
              : { id: `c${r}`, name: 'read_files', args: { files: [{ path: `src/Module${r}.java` }] } };

      adapter.emitAssistantGcbReply({
        v: 1,
        type: 'calls',
        session: sessionId,
        request: `r${r}`,
        round: r,
        calls: [call],
      });

      for (let i = 0; i < 80; i += 1) {
        const c = runtime.getCheckpoint();
        if (c?.state === 'WAIT_AI' && c.round === r + 1) break;
        if (c?.state === 'PAUSED') break;
        await new Promise((res) => setTimeout(res, 10));
      }
      expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
      expect(runtime.getCheckpoint()?.round).toBe(r + 1);
      expect(runtime.getCheckpoint()?.pauseReason).toBeNull();
    }

    // Round 12 emitted a gentle non-blocking rhythm nudge without any auto-pause countdown
    const round12Outbound = adapter.sentMessages[12] ?? '';
    expect(round12Outbound).toContain('[系统节奏提醒]');
    expect(round12Outbound).not.toContain('距自动暂停');

    // Now simulate genuine repetition: 3 consecutive identical calls MUST still pause
    for (let k = 0; k < 3; k += 1) {
      const r = 23 + k;
      adapter.emitAssistantGcbReply({
        v: 1,
        type: 'calls',
        session: sessionId,
        request: `r${r}`,
        round: r,
        calls: [{ id: `dup${k}`, name: 'read_files', args: { files: [{ path: 'src/Module1.java' }] } }],
      });
      for (let i = 0; i < 80; i += 1) {
        const c = runtime.getCheckpoint();
        if (k < 2 && c?.state === 'WAIT_AI' && c.round === r + 1) break;
        if (k === 2 && c?.state === 'PAUSED') break;
        await new Promise((res) => setTimeout(res, 10));
      }
    }
    expect(runtime.getCheckpoint()?.state).toBe('PAUSED');
    expect(runtime.getCheckpoint()?.pauseReason).toContain('疑似陷入死循环');

    runtime.dispose();
  });

  it('captures diff logs in Agent mode (uiDiff + preview fallback), strips uiDiff from LLM payload, and avoids duplicate/rejected diffs in Edit mode', async () => {
    // 1. Agent mode (requiresApproval: false): tests uiDiff dual-track, preview.diff fallback, and rollback suppression
    const adapter1 = new MockPlatformAdapter();
    const host1 = new MockHostToolClient();
    const store1 = new IndexedDbCheckpointStore();
    await store1.clearAll();

    host1.previewTool = async (params) => ({
      operationId: params.operationId,
      tool: params.name,
      requiresApproval: false,
      summary: `预览 ${params.name}`,
      diff:
        params.name === 'write_file'
          ? '--- /dev/null\n+++ b/src/NewFile.ts\n+export const created = true;'
          : '--- a/src/Calc.java\n+++ b/src/Calc.java\n-return a - b;\n+return a + b;',
      expectedHashes: [],
      risks: [],
    });

    host1.callTool = async (params) => {
      if (params.name === 'edit_files') {
        const edits = (params.args.edits as Array<{ newText?: string }>) ?? [];
        if (edits[0]?.newText === 'ROLLBACK_ME') {
          return {
            files: [{ path: 'src/RolledBack.java', status: 'applied', newHash: 'sha256:rb' }],
            rolledBack: true,
          };
        }
        return {
          files: [{ path: 'src/Calc.java', status: 'applied', newHash: 'sha256:v2' }],
          uiDiff: '--- a/src/Calc.java\n+++ b/src/Calc.java\n-return a - b;\n+return a + b; // from host uiDiff',
        };
      }
      if (params.name === 'write_file') {
        // Legacy host response without uiDiff -> must fall back to preview.diff!
        return {
          files: [{ path: 'src/NewFile.ts', status: 'applied', newHash: 'sha256:new' }],
        };
      }
      return {};
    };

    const rt1 = new AgentRuntime(adapter1, host1, store1);
    const cp0 = await rt1.startTask({
      tabId: 21,
      workspaceId: 'ws-java',
      userTask: '在 Agent 模式下修改文件并新建文件',
      mode: 'agent',
      autoSend: true,
    });

    const waitRound1 = async (target: number) => {
      for (let i = 0; i < 80; i += 1) {
        if (rt1.getCheckpoint()?.round === target && rt1.getCheckpoint()?.state === 'WAIT_AI') return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`Timed out waiting for round ${target}`);
    };

    adapter1.emitAssistantGcbReply({
      v: 1,
      type: 'calls',
      session: cp0.sessionId,
      request: 'r1',
      round: 1,
      calls: [
        {
          id: 'c1',
          name: 'edit_files',
          args: { edits: [{ path: 'src/Calc.java', oldText: 'a', newText: 'b' }] },
        },
        {
          id: 'c2',
          name: 'write_file',
          args: { path: 'src/NewFile.ts', content: 'export const created = true;' },
        },
        {
          id: 'c3',
          name: 'edit_files',
          args: { edits: [{ path: 'src/RolledBack.java', oldText: 'x', newText: 'ROLLBACK_ME' }] },
        },
      ],
    });
    await waitRound1(2);

    const cpAfterAgent = rt1.getCheckpoint()!;
    const agentDiffLogs = cpAfterAgent.logs.filter((l) => Boolean(l.diff));
    expect(agentDiffLogs).toHaveLength(2);
    expect(agentDiffLogs[0]?.kind).toBe('tool');
    expect(agentDiffLogs[0]?.diff).toContain('from host uiDiff');
    expect(agentDiffLogs[1]?.kind).toBe('tool');
    expect(agentDiffLogs[1]?.diff).toContain('+export const created = true;');

    // Rolled-back file must not be added to modifiedFiles or diff logs
    expect(cpAfterAgent.modifiedFiles).toEqual(['src/Calc.java', 'src/NewFile.ts']);

    // Dual-track strip check: uiDiff must NEVER leak into the outbound Gemini message
    const outboundR1 = adapter1.sentMessages[1] ?? '';
    expect(outboundR1).not.toContain('uiDiff');
    expect(outboundR1).not.toContain('from host uiDiff');

    rt1.dispose();

    // 2. Edit mode (requiresApproval: true): approved edit logs diff once; rejected edit logs zero diffs
    const adapter2 = new MockPlatformAdapter();
    const host2 = new MockHostToolClient();
    const store2 = new IndexedDbCheckpointStore();
    await store2.clearAll();

    const rt2 = new AgentRuntime(adapter2, host2, store2);
    const cpEdit0 = await rt2.startTask({
      tabId: 22,
      workspaceId: 'ws-java',
      userTask: '在 Edit 模式下测试批准与拒绝 Diff',
      mode: 'edit',
      autoSend: true,
    });

    const waitState2 = async (state: string) => {
      for (let i = 0; i < 80; i += 1) {
        if (rt2.getCheckpoint()?.state === state) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`Timed out waiting for state ${state}`);
    };

    // Round 1: approved edit -> exactly 1 diff log (on 'tool', not duplicated on 'approval')
    adapter2.emitAssistantGcbReply({
      v: 1,
      type: 'calls',
      session: cpEdit0.sessionId,
      request: 'r1',
      round: 1,
      calls: [
        {
          id: 'e1',
          name: 'edit_files',
          args: { edits: [{ path: 'src/Calc.java', oldText: 'return a - b;', newText: 'return a + b;' }] },
        },
      ],
    });
    await waitState2('APPROVAL');
    await rt2.decideApproval('allow_once');
    for (let i = 0; i < 80; i += 1) {
      if (rt2.getCheckpoint()?.round === 2 && rt2.getCheckpoint()?.state === 'WAIT_AI') break;
      await new Promise((r) => setTimeout(r, 10));
    }

    const approvedDiffLogs = rt2.getCheckpoint()!.logs.filter((l) => Boolean(l.diff));
    expect(approvedDiffLogs).toHaveLength(1);
    expect(approvedDiffLogs[0]?.kind).toBe('tool');

    // Round 2: rejected edit -> still only the 1 previously approved diff log!
    adapter2.emitAssistantGcbReply({
      v: 1,
      type: 'calls',
      session: cpEdit0.sessionId,
      request: 'r2',
      round: 2,
      calls: [
        {
          id: 'e2',
          name: 'edit_files',
          args: { edits: [{ path: 'src/Calc.java', oldText: 'return a + b;', newText: 'bad' }] },
        },
      ],
    });
    await waitState2('APPROVAL');
    await rt2.decideApproval('reject');
    await waitState2('PAUSED');

    const afterRejectDiffLogs = rt2.getCheckpoint()!.logs.filter((l) => Boolean(l.diff));
    expect(afterRejectDiffLogs).toHaveLength(1);

    rt2.dispose();
  });
});
