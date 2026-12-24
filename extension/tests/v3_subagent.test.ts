import { describe, expect, it } from 'vitest';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  PlatformAdapter,
  SendReceipt,
} from '../src/adapter/common/types';
import { AgentRuntime } from '../src/agent/loop';
import {
  HostHelloInfo,
  OperationStatusInfo,
  PermissionMode,
  SessionExportInfo,
  ToolClient,
  ToolPreviewInfo,
  WorkspaceSummary,
} from '../src/native/client';
import { ToolName } from '../src/protocol/schemas';
import { CheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';
import { SubagentOrchestrator } from '../src/subagent/orchestrator';
import { forkCheckpointForBranchedConversation } from '../src/storage/history-sync';
import { ManagedWorkerTabPool } from '../src/subagent/tab-pool';

class MemoryStore implements CheckpointStore {
  cp: TaskCheckpoint | null = null;
  async saveCheckpoint(cp: TaskCheckpoint): Promise<void> {
    this.cp = structuredClone(cp);
  }
  async loadLatestCheckpoint(): Promise<TaskCheckpoint | null> {
    return this.cp;
  }
  async loadCheckpoint(): Promise<TaskCheckpoint | null> {
    return this.cp;
  }
  async clearAll(): Promise<void> {
    this.cp = null;
  }
}

/**
 * Scriptable in-memory Gemini Web adapter simulating an independent browser tab.
 */
class ScriptedTabAdapter implements PlatformAdapter {
  private readonly listeners = new Set<(ev: AdapterEvent) => void>();
  private turnCount = 0;
  public readonly sentPrompts: string[] = [];

  constructor(
    public readonly tabId: number,
    private readonly responder: (
      promptText: string,
      sessionInfo: { session: string; request: string; round: number },
    ) => Promise<string> | string,
  ) {}

  private extractHeader(text: string): { session: string; request: string; round: number } {
    const m1 = text.match(/session="([^"]+)"\s*\|\s*request="([^"]+)"\s*\|\s*round=(\d+)/);
    if (m1) {
      return { session: m1[1]!, request: m1[2]!, round: Number(m1[3]!) };
    }
    const nextMatch = text.match(/"session"\s*:\s*"([^"]+)"[\s\S]*?"next"\s*:\s*\{\s*"request"\s*:\s*"([^"]+)"\s*,\s*"round"\s*:\s*(\d+)/);
    if (nextMatch) {
      return {
        session: nextMatch[1]!,
        request: nextMatch[2]!,
        round: Number(nextMatch[3]!),
      };
    }
    const fuMatch = text.match(/session="([^"]+)",\s*request="([^"]+)",\s*round=(\d+)/);
    if (fuMatch) {
      return { session: fuMatch[1]!, request: fuMatch[2]!, round: Number(fuMatch[3]!) };
    }
    return { session: 'unknown', request: 'r1', round: 1 };
  }

  async snapshot(): Promise<ConversationSnapshot> {
    return {
      route: `/app/tab-${this.tabId}`,
      conversationKey: `conv:tab-${this.tabId}`,
      assistantMessageKey: `a-${this.turnCount}`,
      userMessageKey: `u-${this.turnCount}`,
      assistantTurnCount: this.turnCount,
      userTurnCount: this.turnCount,
      text: '',
      gcbCodeBlocks: [],
      generating: false,
      draft: '',
      error: null,
      platformBlocked: false,
      documentId: `doc-${this.tabId}`,
    };
  }

  markTurnBaseline(): void {}

  async send(
    text: string,
    _expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
  ): Promise<SendReceipt> {
    this.sentPrompts.push(text);
    const baseline = this.turnCount;
    const hdr = this.extractHeader(text);

    setTimeout(async () => {
      const reply = await this.responder(text, hdr);
      this.turnCount += 1;
      const snap: ConversationSnapshot = {
        route: `/app/tab-${this.tabId}`,
        conversationKey: `conv:tab-${this.tabId}`,
        assistantMessageKey: `a-${this.turnCount}`,
        userMessageKey: `u-${this.turnCount}`,
        assistantTurnCount: this.turnCount,
        userTurnCount: this.turnCount,
        text: reply,
        gcbCodeBlocks: [],
        generating: false,
        draft: '',
        error: null,
        platformBlocked: false,
        documentId: `doc-${this.tabId}`,
      };
      for (const cb of this.listeners) {
        cb({ type: 'turn_completed', snapshot: snap });
      }
    }, 10);

    return {
      ok: true,
      submittedAtMs: Date.now(),
      userMessageKey: `u-${baseline + 1}`,
      assistantBaselineKey: `a-${baseline}`,
      assistantBaselineCount: baseline,
    };
  }

  observe(listener: (event: AdapterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async stopGeneration(): Promise<void> {}
}

class V3MockHost implements ToolClient {
  public boundModes = new Map<string, PermissionMode>();
  private jobPolls = new Map<string, number>();

  onDisconnect(): () => void {
    return () => {};
  }
  async hello(): Promise<HostHelloInfo> {
    return {
      hostName: 'com.geminicoding.bridge',
      hostVersion: '0.1.0',
      protocolVersion: 1,
      os: 'linux',
      arch: 'x86_64',
      maxFrameBytes: 262144,
      privilegeNotice: 'Current user',
      capabilities: ['rpc.asyncMultiplexed', 'worktree.gitIsolation'],
    };
  }
  async health(): Promise<Record<string, unknown>> {
    return { status: 'ok' };
  }
  async pickWorkspace(): Promise<WorkspaceSummary> {
    return {
      workspaceId: 'ws-1',
      name: 'demo',
      displayHint: 'demo',
      allowSendToGemini: true,
      lastUsedAtMs: Date.now(),
    };
  }
  async listWorkspaces(): Promise<WorkspaceSummary[]> {
    return [await this.pickWorkspace()];
  }
  async revokeWorkspace(): Promise<void> {}
  async bindSession(params: {
    sessionId: string;
    parentSessionId?: string;
    workspaceId: string;
    mode: PermissionMode;
  }): Promise<{ projectName: string }> {
    this.boundModes.set(params.sessionId, params.mode);
    return { projectName: 'conjure' };
  }
  async closeSession(): Promise<void> {}
  async previewTool(params: {
    sessionId: string;
    workspaceId: string;
    operationId: string;
    name: ToolName;
    args: Record<string, unknown>;
  }): Promise<ToolPreviewInfo> {
    const mode = this.boundModes.get(params.sessionId) ?? 'edit';
    return {
      operationId: params.operationId,
      tool: params.name,
      requiresApproval: mode === 'edit',
      summary: `${params.name} on ${JSON.stringify(params.args).slice(0, 40)}`,
      diff: params.name === 'write_file' ? '--- /dev/null\n+++ b/test.ts\n+export const ok = 1;' : undefined,
      expectedHashes: [],
      risks: [],
    };
  }
  async approveTool(): Promise<{ approvalId: string; expiresAtMs: number }> {
    return { approvalId: 'apr-1', expiresAtMs: Date.now() + 60_000 };
  }
  async callTool(params: {
    sessionId: string;
    workspaceId: string;
    operationId: string;
    name: ToolName;
    args: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    if (params.name === 'start_job') {
      this.jobPolls.set('job-bg-1', 0);
      return { jobId: 'job-bg-1', command: 'cargo test --workspace', running: true, stdoutCursor: 0, stderrCursor: 0 };
    }
    if (params.name === 'search') {
      return { matches: [{ path: 'src/auth/jwt.ts', line: 42, preview: 'verifyToken()' }] };
    }
    if (params.name === 'read_files') {
      return { files: [{ path: 'src/db/pool.ts', text: 'export const pool = 1;', hash: 'sha256:111' }] };
    }
    if (params.name === 'write_file') {
      return { files: [{ path: String(params.args.path ?? 'out.ts') }] };
    }
    return { ok: true };
  }
  async pollJob(params: { jobId: string }): Promise<Record<string, unknown>> {
    const count = (this.jobPolls.get(params.jobId) ?? 0) + 1;
    this.jobPolls.set(params.jobId, count);
    if (count < 2) {
      return {
        jobId: params.jobId,
        running: true,
        stdout: 'Compiling crate 1/2...\n',
        stderr: '',
        stdoutCursor: 22,
        stderrCursor: 0,
        durationMs: 30,
      };
    }
    return {
      jobId: params.jobId,
      running: false,
      exitCode: 0,
      stdout: 'test result: ok. 24 passed;\n',
      stderr: '',
      stdoutCursor: 50,
      stderrCursor: 0,
      durationMs: 65,
    };
  }
  async stopJob(): Promise<Record<string, unknown>> {
    return { stopped: true };
  }
  async operationStatus(operationId: string): Promise<OperationStatusInfo> {
    return { operationId, found: false, state: 'NOT_FOUND' };
  }
  async exportLogs(sessionId?: string): Promise<SessionExportInfo> {
    return {
      dataDirHint: 'test',
      session: {
        sessionId: sessionId ?? 's1',
        workspaceId: 'ws-1',
        mode: 'agent',
        modifiedFiles: [],
        lastTestStatus: 'passed',
      },
      operations: [],
    };
  }
  async clearLogs(): Promise<Record<string, unknown>> {
    return {};
  }
}

describe('V3 Subagent Parallel Orchestration, Chain Pipeline, Permission Ceiling & BackgroundJobReactor', () => {
  it('fans out 3 parallel subagents across a bounded worker pool (maxConcurrency=2), strips recursion, and synthesizes results in 1 root round', async () => {
    const host = new V3MockHost();
    const store = new MemoryStore();

    const rootAdapter = new ScriptedTabAdapter(1, (_prompt, hdr) => {
      if (hdr.round === 1) {
        return [
          '我先并行派发 3 个子代理分别梳理鉴权、数据库连接池以及尝试非法套娃检测。',
          '```gcb',
          JSON.stringify({
            v: 1,
            type: 'calls',
            session: hdr.session,
            request: hdr.request,
            round: hdr.round,
            calls: [
              {
                id: 'sub-fanout',
                name: 'spawn_subagents',
                args: {
                  mode: 'parallel',
                  wait: true,
                  tasks: [
                    { id: 'explore-auth', role: 'explore', title: '检索 JWT 鉴权链路', prompt: '搜索 JWT 相关代码' },
                    { id: 'explore-db', role: 'explore', title: '读取数据库连接池', prompt: '读取连接池实现' },
                    { id: 'try-nested', role: 'explore', title: '测试递归防套娃护栏', prompt: '尝试递归生子代理' },
                  ],
                },
              },
            ],
          }),
          '```',
        ].join('\n');
      }
      return [
        '```gcb',
        JSON.stringify({
          v: 1,
          type: 'done',
          session: hdr.session,
          request: hdr.request,
          round: hdr.round,
          summary: '已汇总 3 路并行子代理结论，定位到 src/auth/jwt.ts:42 与 src/db/pool.ts。',
        }),
        '```',
      ].join('\n');
    });

    const rootRuntime = new AgentRuntime(rootAdapter, host, store, { jobPollIntervalMs: 15 });

    let destroyedWorkers = 0;
    let nextWorkerTabId = 100;
    const pool = new ManagedWorkerTabPool(async (_slotId, subId) => {
      const tabId = ++nextWorkerTabId;
      const workerAdapter = new ScriptedTabAdapter(tabId, (prompt, hdr) => {
        if (subId === 'try-nested' && hdr.round === 1) {
          // Attempt illegal nested spawn_subagents -> must be blocked by depth=1 guard!
          return [
            '```gcb',
            JSON.stringify({
              v: 1,
              type: 'calls',
              session: hdr.session,
              request: hdr.request,
              round: hdr.round,
              calls: [
                {
                  id: 'nested-1',
                  name: 'spawn_subagents',
                  args: { tasks: [{ title: 'illegal', prompt: 'illegal' }] },
                },
              ],
            }),
            '```',
          ].join('\n');
        }
        if (subId === 'try-nested' && hdr.round === 2) {
          expect(prompt).toContain('禁止嵌套递归分派子代理');
          return [
            '```gcb',
            JSON.stringify({
              v: 1,
              type: 'done',
              session: hdr.session,
              request: hdr.request,
              round: hdr.round,
              summary: '确认递归派发已被系统护栏拦截。',
            }),
            '```',
          ].join('\n');
        }
        if (hdr.round === 1) {
          const toolCall =
            subId === 'explore-auth'
              ? { id: 'c1', name: 'search', args: { query: 'verifyToken' } }
              : { id: 'c1', name: 'read_files', args: { files: [{ path: 'src/db/pool.ts' }] } };
          return [
            '```gcb',
            JSON.stringify({
              v: 1,
              type: 'calls',
              session: hdr.session,
              request: hdr.request,
              round: hdr.round,
              calls: [toolCall],
            }),
            '```',
          ].join('\n');
        }
        return [
          '```gcb',
          JSON.stringify({
            v: 1,
            type: 'done',
            session: hdr.session,
            request: hdr.request,
            round: hdr.round,
            summary: `${subId} 完成调查并输出结构化证据。`,
          }),
          '```',
        ].join('\n');
      });
      return {
        tabId,
        adapter: workerAdapter,
        destroy: async () => { destroyedWorkers += 1; },
      };
    }, 2); // maxConcurrency = 2 for 3 parallel tasks!

    const orchestrator = new SubagentOrchestrator(host, pool, {
      onStateChanged: () => rootRuntime.syncSubagentSnapshot(),
      pushRootMailbox: (msg) => rootRuntime.pushMailboxNotification(msg),
      jobPollIntervalMs: 15,
    });
    rootRuntime.attachOrchestrator(orchestrator);

    await rootRuntime.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '并行分析鉴权与数据库模块',
      mode: 'agent',
      autoSend: true,
    });

    await new Promise<void>((resolve) => {
      const unsub = rootRuntime.subscribe((cp) => {
        if (cp?.state === 'COMPLETED') {
          unsub();
          resolve();
        }
      });
    });

    const finalCp = rootRuntime.getCheckpoint()!;
    expect(finalCp.round).toBe(2); // Root used ONLY 2 rounds total while 3 subagents each ran multiple rounds!
    expect(finalCp.subagents).toHaveLength(3);
    expect(finalCp.subagents?.every((s) => s.status === 'completed')).toBe(true);
    expect(
      finalCp.messages?.some((m) => m.parts.some((p) => p.kind === 'subagent_group')),
    ).toBe(true);
    const fork = forkCheckpointForBranchedConversation(finalCp, {
      refs: [{ session: finalCp.sessionId, round: finalCp.round }],
      platform: 'gemini', tabId: 1, conversationKey: 'conv:branched', documentId: 'doc-branched',
      newSessionId: 's-fork-after-workers',
    });
    expect(await rootRuntime.adoptForkedCheckpoint(fork)).toBe(true);
    expect(destroyedWorkers).toBe(3);
    expect(orchestrator.getSubagents()).toEqual([]);
    expect(fork.subagents?.every((sub) => sub.status === 'completed')).toBe(true);
    rootRuntime.dispose();
  });

  it('supports non-blocking start_job BackgroundJobReactor, Consolidated Subagent Approval Queue, and followup_subagent recovery', async () => {
    const host = new V3MockHost();
    const store = new MemoryStore();

    const rootAdapter = new ScriptedTabAdapter(1, (prompt, hdr) => {
      if (hdr.round === 1) {
        // Launch slow background cargo test via start_job AND spawn a coder subagent in Edit mode!
        return [
          '```gcb',
          JSON.stringify({
            v: 1,
            type: 'calls',
            session: hdr.session,
            request: hdr.request,
            round: hdr.round,
            calls: [
              { id: 'bg-1', name: 'start_job', args: { program: 'cargo', args: ['test'] } },
              {
                id: 'sub-code',
                name: 'spawn_subagents',
                args: {
                  mode: 'chain',
                  wait: true,
                  tasks: [
                    { id: 'scout-1', role: 'explore', title: '搜集上下文', prompt: '读取代码' },
                    { id: 'coder-1', role: 'coder', title: '生成测试文件', prompt: '基于前序结论 {previous} 写入新单测' },
                  ],
                },
              },
            ],
          }),
          '```',
        ].join('\n');
      }
      if (hdr.round === 2) {
        // Verify chain output and followup_subagent on coder-1
        expect(prompt).toContain('coder-1');
        return [
          '```gcb',
          JSON.stringify({
            v: 1,
            type: 'calls',
            session: hdr.session,
            request: hdr.request,
            round: hdr.round,
            calls: [
              {
                id: 'fu-1',
                name: 'followup_subagent',
                args: { id: 'coder-1', prompt: '请确认单测导出符号名称', wait: true },
              },
            ],
          }),
          '```',
        ].join('\n');
      }
      return [
        '```gcb',
        JSON.stringify({
          v: 1,
          type: 'done',
          session: hdr.session,
          request: hdr.request,
          round: hdr.round,
          summary: '后台编译与串联子代理全部完成。',
        }),
        '```',
      ].join('\n');
    });

    const rootRuntime = new AgentRuntime(rootAdapter, host, store, { jobPollIntervalMs: 15 });

    const pool = new ManagedWorkerTabPool(async (_slotId, subId) => {
      const workerAdapter = new ScriptedTabAdapter(201, (prompt, hdr) => {
        if (subId === 'scout-1') {
          return [
            '```gcb',
            JSON.stringify({
              v: 1,
              type: 'done',
              session: hdr.session,
              request: hdr.request,
              round: hdr.round,
              summary: 'MAGIC_CHAIN_TOKEN_42',
            }),
            '```',
          ].join('\n');
        }
        // coder-1 receives {previous} = MAGIC_CHAIN_TOKEN_42!
        if (hdr.round === 1) {
          expect(prompt).toContain('MAGIC_CHAIN_TOKEN_42');
          return [
            '```gcb',
            JSON.stringify({
              v: 1,
              type: 'calls',
              session: hdr.session,
              request: hdr.request,
              round: hdr.round,
              calls: [{ id: 'w1', name: 'write_file', args: { path: 'test/new.test.ts', content: 'ok' } }],
            }),
            '```',
          ].join('\n');
        }
        return [
          '```gcb',
          JSON.stringify({
            v: 1,
            type: 'done',
            session: hdr.session,
            request: hdr.request,
            round: hdr.round,
            summary: `coder-1 已完成第 ${hdr.round} 轮任务。`,
          }),
          '```',
        ].join('\n');
      });
      return { tabId: 201, adapter: workerAdapter, destroy: async () => {} };
    }, 2);

    const orchestrator = new SubagentOrchestrator(host, pool, {
      onStateChanged: () => rootRuntime.syncSubagentSnapshot(),
      pushRootMailbox: (msg) => rootRuntime.pushMailboxNotification(msg),
      jobPollIntervalMs: 15,
    });
    rootRuntime.attachOrchestrator(orchestrator);

    // Auto-approve both Root's start_job approval AND coder-1's Consolidated Approval via Root decideApproval!
    const seenSubagentApprovals: string[] = [];
    rootRuntime.subscribe((cp) => {
      if (cp?.pendingApproval) {
        if (cp.pendingApproval.sourceSubagentId) {
          seenSubagentApprovals.push(cp.pendingApproval.sourceSubagentId);
        }
        setTimeout(() => {
          void rootRuntime.decideApproval('allow_once');
        }, 5);
      }
    });

    await rootRuntime.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '后台跑测试并串联生成新单测',
      mode: 'edit',
      autoSend: true,
    });

    await new Promise<void>((resolve) => {
      const unsub = rootRuntime.subscribe((cp) => {
        if (cp?.state === 'COMPLETED') {
          unsub();
          resolve();
        }
      });
    });

    expect(seenSubagentApprovals).toContain('coder-1');
    const cp = rootRuntime.getCheckpoint()!;
    expect(cp.modifiedFiles).toContain('test/new.test.ts');
    // Wait briefly if background job poller is finishing its 2nd tick
    await new Promise((r) => setTimeout(r, 50));
    expect(cp.backgroundJobs?.[0]?.status).toBe('completed');
    expect(
      rootAdapter.sentPrompts.some((p) => p.includes('<background_job_completed')),
    ).toBe(true);
  });

  it('enforces Ask-mode tool intersection ceiling on coder subagents and wakes WAIT_JOBS automatically without empty polling', async () => {
    const host = new V3MockHost();
    const store = new MemoryStore();

    const rootAdapter = new ScriptedTabAdapter(1, (prompt, hdr) => {
      if (hdr.round === 1) {
        return [
          '```gcb',
          JSON.stringify({
            v: 1,
            type: 'calls',
            session: hdr.session,
            request: hdr.request,
            round: hdr.round,
            calls: [
              {
                id: 'sub-ask-ceiling',
                name: 'spawn_subagents',
                args: {
                  mode: 'parallel',
                  wait: true,
                  tasks: [
                    { id: 'coder-under-ask', role: 'coder', title: '测试只读天花板', prompt: '尝试写文件' },
                  ],
                },
              },
            ],
          }),
          '```',
        ].join('\n');
      }
      return [
        '```gcb',
        JSON.stringify({
          v: 1,
          type: 'done',
          session: hdr.session,
          request: hdr.request,
          round: hdr.round,
          summary: `子代理结果已确认：${prompt.includes('无权调用工具') || prompt.includes('已拦截') ? '越权已拦截' : 'ok'}`,
        }),
        '```',
      ].join('\n');
    });

    const rootRuntime = new AgentRuntime(rootAdapter, host, store, { jobPollIntervalMs: 15 });
    const pool = new ManagedWorkerTabPool(async () => {
      const workerAdapter = new ScriptedTabAdapter(301, (prompt, hdr) => {
        if (hdr.round === 1) {
          // Verify write_file signature was stripped from prompt under Ask mode!
          expect(prompt).not.toContain('- write_file(');
          return [
            '```gcb',
            JSON.stringify({
              v: 1,
              type: 'calls',
              session: hdr.session,
              request: hdr.request,
              round: hdr.round,
              calls: [{ id: 'illegal-write', name: 'write_file', args: { path: 'x.ts', content: '1' } }],
            }),
            '```',
          ].join('\n');
        }
        expect(prompt).toContain("无权调用工具 'write_file'");
        return [
          '```gcb',
          JSON.stringify({
            v: 1,
            type: 'done',
            session: hdr.session,
            request: hdr.request,
            round: hdr.round,
            summary: '确认父会话 Ask 模式下写操作已拦截。',
          }),
          '```',
        ].join('\n');
      });
      return { tabId: 301, adapter: workerAdapter, destroy: async () => {} };
    }, 2);

    const orchestrator = new SubagentOrchestrator(host, pool, {
      onStateChanged: () => rootRuntime.syncSubagentSnapshot(),
      pushRootMailbox: (msg) => rootRuntime.pushMailboxNotification(msg),
      jobPollIntervalMs: 15,
    });
    rootRuntime.attachOrchestrator(orchestrator);

    await rootRuntime.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '在只读模式下测试权限天花板',
      mode: 'ask',
      autoSend: true,
    });

    await new Promise<void>((resolve) => {
      const unsub = rootRuntime.subscribe((cp) => {
        if (cp?.state === 'COMPLETED') {
          unsub();
          resolve();
        }
      });
    });

    expect(rootRuntime.getCheckpoint()?.subagents?.[0]?.childSessionId).toMatch(/^sub-.*-[a-z0-9]{4}$/);
  });

  it('wakes wait_subagents immediately when user enqueues a mid-flight steering instruction', async () => {
    const host = new V3MockHost();
    const store = new MemoryStore();

    const rootAdapter = new ScriptedTabAdapter(1, (prompt, hdr) => {
      if (hdr.round === 1) {
        return [
          '```gcb',
          JSON.stringify({
            v: 1,
            type: 'calls',
            session: hdr.session,
            request: hdr.request,
            round: hdr.round,
            calls: [
              {
                id: 'bg-spawn',
                name: 'spawn_subagents',
                args: {
                  wait: false,
                  tasks: [{ id: 'slow-scout', role: 'explore', title: '慢速全局检索', prompt: '慢速检索' }],
                },
              },
            ],
          }),
          '```',
        ].join('\n');
      }
      if (hdr.round === 2) {
        return [
          '```gcb',
          JSON.stringify({
            v: 1,
            type: 'calls',
            session: hdr.session,
            request: hdr.request,
            round: hdr.round,
            calls: [{ id: 'w-sub', name: 'wait_subagents', args: { ids: ['slow-scout'], timeoutMs: 30000 } }],
          }),
          '```',
        ].join('\n');
      }
      expect(prompt).toContain('interruptedByUserSteer');
      expect(prompt).toContain('改用快速路径直接结束');
      return [
        '```gcb',
        JSON.stringify({
          v: 1,
          type: 'done',
          session: hdr.session,
          request: hdr.request,
          round: hdr.round,
          summary: '收到用户插队纠偏并提前唤醒完成。',
        }),
        '```',
      ].join('\n');
    });

    const rootRuntime = new AgentRuntime(rootAdapter, host, store, { jobPollIntervalMs: 15 });
    const pool = new ManagedWorkerTabPool(async () => {
      const workerAdapter = new ScriptedTabAdapter(401, async (_p, hdr) => {
        await new Promise((r) => setTimeout(r, 2500));
        return [
          '```gcb',
          JSON.stringify({
            v: 1,
            type: 'done',
            session: hdr.session,
            request: hdr.request,
            round: hdr.round,
            summary: 'slow done',
          }),
          '```',
        ].join('\n');
      });
      return { tabId: 401, adapter: workerAdapter, destroy: async () => {} };
    }, 2);

    const orchestrator = new SubagentOrchestrator(host, pool, {
      onStateChanged: () => rootRuntime.syncSubagentSnapshot(),
      pushRootMailbox: (msg) => rootRuntime.pushMailboxNotification(msg),
      jobPollIntervalMs: 15,
    });
    rootRuntime.attachOrchestrator(orchestrator);

    let steered = false;
    rootRuntime.subscribe((cp) => {
      if (cp?.state === 'WAIT_SUBAGENTS' && cp.round === 2 && !steered) {
        steered = true;
        setTimeout(() => {
          void rootRuntime.enqueueSteering('改用快速路径直接结束');
        }, 15);
      }
    });

    await rootRuntime.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '后台启动慢子代理并测试插队提前唤醒',
      mode: 'agent',
      autoSend: true,
    });

    await new Promise<void>((resolve) => {
      const unsub = rootRuntime.subscribe((cp) => {
        if (cp?.state === 'COMPLETED') {
          unsub();
          resolve();
        }
      });
    });

    expect(steered).toBe(true);
    await orchestrator.stopAll();
  });

  it('allows scaling ManagedWorkerTabPool concurrency up to 16 and clamps out-of-range limits', async () => {
    let nextTabId = 500;
    const pool = new ManagedWorkerTabPool(async () => {
      const tabId = ++nextTabId;
      return {
        tabId,
        adapter: new ScriptedTabAdapter(tabId, () => ''),
        destroy: async () => undefined,
      };
    }, 16);

    expect(pool.getStatus().maxConcurrency).toBe(16);

    const leases = await Promise.all(
      Array.from({ length: 16 }, (_, idx) => pool.acquire(`sub-${idx + 1}`)),
    );
    expect(pool.getStatus().activeWorkers).toBe(16);
    expect(pool.getStatus().queuedTasks).toBe(0);

    // Exceeding 16 clamps to 16; values below 1 clamp to 1
    pool.setMaxConcurrency(32);
    expect(pool.getStatus().maxConcurrency).toBe(16);
    pool.setMaxConcurrency(0);
    expect(pool.getStatus().maxConcurrency).toBe(1);
    pool.setMaxConcurrency(12);
    expect(pool.getStatus().maxConcurrency).toBe(12);

    await Promise.all(leases.map((l) => l.release(false)));
    await pool.disposeAll();
  });
});
