import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  detectTrustedModelPlatform,
  isTrustedGeminiTabSender,
  isTrustedModelTabSender,
} from '../entrypoints/background';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  DomAIStudioAdapter,
  deriveAIStudioConversationKey,
  findAIStudioComposer,
  PlatformAdapter,
  SendReceipt,
} from '../src/adapter';
import { AgentRuntime } from '../src/agent/loop';
import { DriftRecoveryBudget } from '../src/agent/recovery-budget';
import {
  HostHelloInfo,
  OperationStatusInfo,
  PermissionMode,
  SessionExportInfo,
  ToolClient,
  ToolPreviewInfo,
  WorkspaceSummary,
} from '../src/native/client';
import { diagnoseProtocolDrift } from '../src/protocol/drift-detector';
import { IndexedDbCheckpointStore } from '../src/storage/indexeddb';

class MockV5Adapter implements PlatformAdapter {
  currentSnapshot: ConversationSnapshot = {
    route: '/app/conv-v5',
    conversationKey: 'conv:conv-v5',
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
    documentId: 'doc-v5-1',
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
        error: { code: 'SESSION_MISMATCH', message: 'Route mismatch' },
      };
    }
    if (this.currentSnapshot.draft.trim().length > 0) {
      return {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: null,
        assistantBaselineKey: null,
        assistantBaselineCount: this.currentSnapshot.assistantTurnCount,
        error: { code: 'USER_REJECTED', message: 'Composer has draft' },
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

  emitRawReply(rawText: string, gcbCodeBlocks: string[] = []): void {
    this.currentSnapshot.assistantTurnCount += 1;
    this.currentSnapshot.assistantMessageKey = `a:${this.currentSnapshot.assistantTurnCount}`;
    this.currentSnapshot.text = rawText;
    this.currentSnapshot.gcbCodeBlocks = gcbCodeBlocks;
    for (const cb of this.listeners) {
      cb({ type: 'turn_completed', snapshot: structuredClone(this.currentSnapshot) });
    }
  }

  emitPlatformBlocked(reason: string): void {
    this.currentSnapshot.platformBlocked = true;
    this.currentSnapshot.error = reason;
    for (const cb of this.listeners) {
      cb({ type: 'platform_blocked', reason, snapshot: structuredClone(this.currentSnapshot) });
    }
  }
}

class MockV5Host implements ToolClient {
  callCount = 0;

  onDisconnect(_cb: (reason: string) => void): () => void {
    return () => undefined;
  }

  async hello(): Promise<HostHelloInfo> {
    return {
      hostName: 'com.geminicoding.bridge',
      hostVersion: '0.5.0',
      protocolVersion: 1,
      os: 'linux',
      arch: 'x86_64',
      maxFrameBytes: 262144,
      privilegeNotice: 'Current user privilege',
      outputFilter: {
        enableBuiltinCompactor: true,
        enableRtk: true,
        rtk: { available: true, enabled: true, version: 'rtk 0.28.0' },
      },
      capabilities: ['outputFilter', 'rtk'],
    };
  }

  async health(): Promise<Record<string, unknown>> {
    return { status: 'ok' };
  }

  async pickWorkspace(): Promise<WorkspaceSummary> {
    return {
      workspaceId: 'ws-v5',
      name: 'v5-repo',
      displayHint: '/repos/v5-repo',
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
    return { projectName: 'v5-repo' };
  }

  async closeSession(): Promise<void> {}

  async previewTool(params: {
    operationId: string;
    name: ToolPreviewInfo['tool'];
  }): Promise<ToolPreviewInfo> {
    return {
      operationId: params.operationId,
      tool: params.name,
      requiresApproval: false,
      summary: `Preview ${params.name}`,
      expectedHashes: [],
      risks: [],
    };
  }

  async approveTool(params: {
    operationId: string;
  }): Promise<{ approvalId: string; expiresAtMs: number }> {
    return { approvalId: `apr-${params.operationId}`, expiresAtMs: Date.now() + 60_000 };
  }

  async callTool(params: {
    name: string;
    args: Record<string, unknown>;
  }): Promise<Record<string, unknown>> {
    this.callCount += 1;
    if (params.name === 'project_info') {
      return { projectName: 'v5-repo', languages: ['Rust', 'TypeScript'] };
    }
    if (params.name === 'run_command') {
      return {
        exitCode: 0,
        running: false,
        durationMs: 145,
        stdout: '[... 240 passing test lines compacted ...]\ntest result: ok. 240 passed; 0 failed\n[Full raw output (18.4 KiB) saved to .gcb/logs/cmd-01.log]',
        stderr: '',
        uiStdout: 'test a::t1 ... ok\ntest a::t2 ... ok\n(full 240 lines visible locally)\ntest result: ok. 240 passed; 0 failed',
        uiStderr: '',
        compaction: {
          rawBytes: 18841,
          compactedBytes: 2540,
          savedPercent: 86,
          rtkUsed: true,
          fullLogPath: '.gcb/logs/cmd-01.log',
        },
      };
    }
    return {};
  }

  async pollJob(): Promise<Record<string, unknown>> {
    return { running: false, exitCode: 0, stdout: '', stderr: '' };
  }

  async stopJob(): Promise<Record<string, unknown>> {
    return { stopped: true };
  }

  async operationStatus(operationId: string): Promise<OperationStatusInfo> {
    return { operationId, found: false, state: 'NOT_FOUND' };
  }

  async exportLogs(sessionId?: string): Promise<SessionExportInfo> {
    return {
      dataDirHint: 'gcb',
      session: {
        sessionId: sessionId ?? 's1',
        workspaceId: 'ws-v5',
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

describe('V5 Protocol Drift Self-Healing, Dual-Track Compaction & Google AI Studio Adapter', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/prompts/new_chat');
  });

  it('normalizes Type A wrong fence tags (```json) with zero extra rounds while ignoring > blockquotes', async () => {
    // 1. Blockquoted fake JSON must never trigger Type A or Type C
    const quotedOnly = [
      '下面是示例说明，不需要执行：',
      '> ```json',
      '> {"v":1,"type":"calls","session":"s1","request":"r1","round":1,"calls":[{"id":"c1","name":"project_info","args":{}}]}',
      '> ```',
      '> {"tool":"read_files","args":{"files":[{"path":"a.ts"}]}}',
    ].join('\n');
    expect(
      diagnoseProtocolDrift(quotedOnly, { session: 's1', request: 'r1', round: 1 }).kind,
    ).toBe('no_drift');

    // 2. Real Type A ```json fence with exact v=1 + session + request + round executes in 0 extra rounds
    const adapter = new MockV5Adapter();
    const host = new MockV5Host();
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();

    const runtime = new AgentRuntime(adapter, host, store);
    const cp0 = await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-v5',
      userTask: '检查仓库结构并跑测试',
      mode: 'agent',
      autoSend: true,
    });

    // Model mistakenly wraps valid GCB/1 envelope in ```json instead of ```gcb
    const wrongTagPayload = JSON.stringify({
      v: 1,
      type: 'calls',
      session: cp0.sessionId,
      request: 'r1',
      round: 1,
      calls: [{ id: 'c1', name: 'run_command', args: { program: 'cargo', args: ['test'] } }],
    });
    adapter.emitRawReply(`我将先运行测试：\n\`\`\`json\n${wrongTagPayload}\n\`\`\``);

    for (let i = 0; i < 60; i++) {
      if (runtime.getCheckpoint()?.round === 2 && runtime.getCheckpoint()?.state === 'WAIT_AI') break;
      await new Promise((r) => setTimeout(r, 10));
    }

    const cp = runtime.getCheckpoint()!;
    expect(cp.round).toBe(2);
    expect(host.callCount).toBe(1);
    expect(cp.logs.some((l) => l.summary.includes('fence_tag_normalized'))).toBe(true);

    // Dual-track compaction check: AI outbound message has compacted stdout & zero uiStdout leak,
    // while local Workbench log retains full uiStdout and RTK savings label!
    const sentResultMsg = adapter.sentMessages[1]!;
    expect(sentResultMsg).toContain('240 passing test lines compacted');
    expect(sentResultMsg).not.toContain('full 240 lines visible locally');
    const cmdLog = cp.logs.find((l) => l.toolName === 'run_command')!;
    expect(cmdLog.stdout).toContain('full 240 lines visible locally');
    expect(cmdLog.compactionLabel).toBe('RTK · 省流 86%');
    expect(cp.lastCompactionSavedPercent).toBe(86);

    runtime.dispose();
  });

  it('enforces 1-retry failure-chain budget on Type C shorthand drift, resets after substantive tool success, and trips circuit breaker on 2nd consecutive drift', async () => {
    // Unit check: meta-tools (`tool_lookup`) alone must NOT reset budget
    const budget = new DriftRecoveryBudget();
    expect(budget.consume()).toBe(true);
    expect(budget.getRemaining()).toBe(0);
    budget.noteToolBatchOutcome(['tool_lookup', 'get_tool_schema']);
    expect(budget.getRemaining()).toBe(0);
    budget.noteToolBatchOutcome(['project_info']);
    expect(budget.getRemaining()).toBe(1);

    const adapter = new MockV5Adapter();
    const host = new MockV5Host();
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();

    const runtime = new AgentRuntime(adapter, host, store);
    const cp0 = await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-v5',
      userTask: '读取项目信息',
      mode: 'edit',
      autoSend: true,
    });

    const waitRound = async (round: number) => {
      for (let i = 0; i < 60; i++) {
        const c = runtime.getCheckpoint();
        if (c?.state === 'WAIT_AI' && c.round === round) return;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`Timed out waiting for round ${round}, state=${runtime.getCheckpoint()?.state}`);
    };

    // Round 1: Model drifts into bare shorthand JSON -> 1/1 auto-recovery fires (NEVER executes shorthand directly!)
    adapter.emitRawReply('好的，立即查询：\n{"tool": "project_info", "args": {}}');
    await waitRound(2);
    expect(host.callCount).toBe(0);
    expect(adapter.sentMessages[1]).toContain('DRIFT_SHORTHAND_DETECTED: project_info');

    // Round 2: Model self-corrects with valid ```gcb -> executes project_info and RESETS the 1-retry budget!
    const validR2 = JSON.stringify({
      v: 1,
      type: 'calls',
      session: cp0.sessionId,
      request: 'r2',
      round: 2,
      calls: [{ id: 'c1', name: 'project_info', args: {} }],
    });
    adapter.emitRawReply(`\`\`\`gcb\n${validR2}\n\`\`\``, [validR2]);
    await waitRound(3);
    expect(host.callCount).toBe(1);

    // Round 3: Model drifts AGAIN (unclosed/truncated fence Type D) -> since budget was reset by R2 progress, 1/1 auto-recovery fires!
    adapter.emitRawReply(`\`\`\`gcb\n{"v":1,"type":"calls","session":"${cp0.sessionId}","request":"r3"`);
    await waitRound(4);
    expect(adapter.sentMessages[3]).toContain('DRIFT_TRUNCATED_FENCE');

    // Round 4: Model drifts a 2nd CONSECUTIVE time without any tool progress -> budget is 0, MUST circuit-break to PAUSED!
    adapter.emitRawReply('{"name": "project_info", "arguments": {}}');
    for (let i = 0; i < 40; i++) {
      if (runtime.getCheckpoint()?.state === 'PAUSED') break;
      await new Promise((r) => setTimeout(r, 10));
    }

    const pausedCp = runtime.getCheckpoint()!;
    expect(pausedCp.state).toBe('PAUSED');
    expect(pausedCp.driftPaused).toBe(true);
    expect(pausedCp.pauseReason).toContain('连续协议漂移熔断');
    // Sent count stopped at 4 (no infinite self-chatting!)
    expect(adapter.sentMessages).toHaveLength(4);

    runtime.dispose();
  });

  it('supports Google AI Studio (/prompts/* & /apps/*), excludes Monaco editors, and blocks virtual-scroll historical remount replay', async () => {
    expect(deriveAIStudioConversationKey('/u/1/prompts/new_chat')).toBe('conv:new');
    expect(deriveAIStudioConversationKey('/u/2/prompts/abc-Prompt_99')).toBe(
      'aistudio:prompt:abc-Prompt_99',
    );
    expect(deriveAIStudioConversationKey('/apps/my-build-applet-1')).toBe(
      'aistudio:app:my-build-applet-1',
    );

    // Build mode DOM containing BOTH a Monaco code editor textarea AND the AI Studio assistant prompt textarea:
    // findAIStudioComposer MUST ignore `.monaco-editor textarea`!
    window.history.replaceState({}, '', '/u/0/prompts/saved-chat-42');
    document.body.innerHTML = `
      <div class="monaco-editor">
        <textarea class="inputarea" aria-label="Editor content">const secretCode = 1;</textarea>
      </div>
      <main id="chat-timeline">
        <ms-chat-turn id="hist-u1">
          <div class="user-prompt-container">旧问题</div>
        </ms-chat-turn>
        <ms-chat-turn id="hist-m1">
          <div class="model-prompt-container">\`\`\`gcb
{"v":1,"type":"calls","session":"old","request":"r1","round":1,"calls":[{"id":"c1","name":"project_info","args":{}}]}
\`\`\`</div>
        </ms-chat-turn>
      </main>
      <ms-prompt-box>
        <textarea class="textarea" aria-label="Enter a prompt"></textarea>
      </ms-prompt-box>
      <ms-run-button>
        <button aria-label="Run">Run</button>
      </ms-run-button>
    `;

    const composer = findAIStudioComposer(document) as HTMLTextAreaElement | null;
    expect(composer).not.toBeNull();
    expect(composer?.closest('.monaco-editor')).toBeNull();

    const adapter = new DomAIStudioAdapter({
      doc: document,
      win: window,
      documentId: 'ais-doc-1',
      debounceMs: 10,
      stabilityCheckMs: 20,
    });

    const events: AdapterEvent[] = [];
    const unsub = adapter.observe((e) => events.push(e));

    // Simulate virtual-scroll unmounting and remounting an older historical model turn WITHOUT any user send or live generation:
    // Positive Provenance Gate MUST block `turn_completed`!
    const remountedTurn = document.createElement('ms-chat-turn');
    const remountedBody = document.createElement('div');
    remountedBody.className = 'model-prompt-container';
    remountedBody.textContent = '历史滚动重挂载的旧回复，绝不能当成新回复触发工具！';
    remountedTurn.appendChild(remountedBody);
    document.getElementById('chat-timeline')!.appendChild(remountedTurn);

    await new Promise((r) => setTimeout(r, 70));
    expect(events.some((e) => e.type === 'turn_completed')).toBe(false);

    // Wire mock Run button click -> appends user turn
    const runBtn = document.querySelector<HTMLButtonElement>('ms-run-button button')!;
    runBtn.addEventListener('click', () => {
      const val = composer!.value.trim();
      if (!val) return;
      const uTurn = document.createElement('ms-chat-turn');
      const uDiv = document.createElement('div');
      uDiv.className = 'user-prompt-container';
      uDiv.textContent = val;
      uTurn.appendChild(uDiv);
      document.getElementById('chat-timeline')!.appendChild(uTurn);
      composer!.value = '';
    });

    // Now perform an authentic `adapter.send(...)` -> arms Positive Provenance Gate!
    const receipt = await adapter.send('你好 AI Studio', {
      documentId: 'ais-doc-1',
      conversationKey: 'aistudio:prompt:saved-chat-42',
    });
    expect(receipt.ok).toBe(true);

    // Model streams and finishes a genuine reply
    runBtn.setAttribute('aria-label', 'Stop');
    runBtn.classList.add('stoppable');
    const liveModelTurn = document.createElement('ms-chat-turn');
    const liveModelBody = document.createElement('div');
    liveModelBody.className = 'model-prompt-container';
    liveModelBody.textContent =
      '```gcb\n{"v":1,"type":"done","session":"s-ais","request":"r1","round":1,"summary":"AI Studio 闭环通过"}\n```';
    liveModelTurn.appendChild(liveModelBody);
    document.getElementById('chat-timeline')!.appendChild(liveModelTurn);

    await new Promise((r) => setTimeout(r, 35));
    expect(events.some((e) => e.type === 'turn_completed')).toBe(false);

    // Run button returns from Stop -> Run
    runBtn.setAttribute('aria-label', 'Run');
    runBtn.classList.remove('stoppable');
    await vi.waitFor(
      () => {
        expect(events.filter((e) => e.type === 'turn_completed')).toHaveLength(1);
      },
      { timeout: 500, interval: 15 },
    );

    const completed = events.filter((e) => e.type === 'turn_completed');
    expect(completed).toHaveLength(1);
    expect(completed[0]?.snapshot.conversationKey).toBe('aistudio:prompt:saved-chat-42');
    expect(completed[0]?.snapshot.gcbCodeBlocks).toHaveLength(1);

    unsub();
  });

  it('accepts both gemini.google.com and aistudio.google.com top-frame senders while rejecting subframes and untrusted hosts', () => {
    (globalThis as unknown as { chrome: unknown }).chrome = {
      runtime: { id: 'ext-v5-id' },
    };

    const geminiSender = {
      id: 'ext-v5-id',
      frameId: 0,
      url: 'https://gemini.google.com/app/abc',
      tab: { id: 11 } as chrome.tabs.Tab,
    };
    const aiStudioSender = {
      id: 'ext-v5-id',
      frameId: 0,
      url: 'https://aistudio.google.com/u/1/prompts/xyz',
      tab: { id: 12 } as chrome.tabs.Tab,
    };
    const iframeSender = {
      id: 'ext-v5-id',
      frameId: 2,
      url: 'https://aistudio.google.com/prompts/xyz',
      tab: { id: 12 } as chrome.tabs.Tab,
    };
    const untrustedHostSender = {
      id: 'ext-v5-id',
      frameId: 0,
      url: 'https://attacker.example/aistudio.google.com',
      tab: { id: 13 } as chrome.tabs.Tab,
    };

    expect(isTrustedGeminiTabSender(geminiSender)).toBe(true);
    expect(isTrustedGeminiTabSender(aiStudioSender)).toBe(false);

    expect(detectTrustedModelPlatform(geminiSender)).toBe('gemini');
    expect(detectTrustedModelPlatform(aiStudioSender)).toBe('aistudio');
    expect(isTrustedModelTabSender(aiStudioSender)).toBe(true);
    expect(isTrustedModelTabSender(iframeSender)).toBe(false);
    expect(isTrustedModelTabSender(untrustedHostSender)).toBe(false);
  });

  it('normalizes exact-identity bare done envelopes (even after >32KiB report), keeps bare calls blocked, and preserves full prose across drift recovery', async () => {
    // 1. Bare exact-identity `done` at the tail of a 36 KiB report normalizes losslessly in 0 extra rounds
    const longPrefix = `# AgentVault 架构分析\n${'核心模块说明。'.repeat(6000)}\n`;
    const bareDone = JSON.stringify({
      v: 1,
      type: 'done',
      session: 's-long',
      request: 'r14',
      round: 14,
      summary: '已完成全库分析',
    });
    const longDiag = diagnoseProtocolDrift(`${longPrefix}${bareDone}`, {
      session: 's-long',
      request: 'r14',
      round: 14,
    });
    expect(longDiag.kind).toBe('normalized_envelope');
    if (longDiag.kind === 'normalized_envelope') {
      expect(longDiag.envelope.type).toBe('done');
    }

    // 2. Bare `calls` envelope MUST remain strictly blocked (never executed from unfenced text!)
    const bareCalls = JSON.stringify({
      v: 1,
      type: 'calls',
      session: 's-long',
      request: 'r14',
      round: 14,
      calls: [{ id: 'c1', name: 'project_info', args: {} }],
    });
    const callsDiag = diagnoseProtocolDrift(`我来执行：\n${bareCalls}`, {
      session: 's-long',
      request: 'r14',
      round: 14,
    });
    expect(callsDiag.kind).toBe('recoverable_drift');

    // 3. Real Gemini DOM Code snippet `done` with minor `request`/`round` echo slip (e.g. request:"r13", round:14,
    //    or off-by-1 round:1) MUST finish immediately on the SAME round with full prose and ZERO extra recovery round!
    const domSlipAdapter = new MockV5Adapter();
    const domSlipHost = new MockV5Host();
    const domSlipStore = new IndexedDbCheckpointStore();
    await domSlipStore.clearAll();
    const domSlipRuntime = new AgentRuntime(domSlipAdapter, domSlipHost, domSlipStore);
    const slipCp0 = await domSlipRuntime.startTask({
      tabId: 1,
      workspaceId: 'ws-v5',
      userTask: '分析一下当前的代码库',
      mode: 'agent',
      autoSend: true,
    });
    const fullReport =
      'AgentVault 是一个面向 Windows 开发者的本地 AI Agent 存储优化工具。\n\n## 1. 整体架构\n- CLI 与 Web UI 双入口\n- SQLite FTS5 索引与 Zstd 压缩归档\n\n## 2. 潜在问题\n- 服务端并发锁与撤销状态标记需要加固。';
    const slippedDone = JSON.stringify({
      v: 1,
      type: 'done',
      session: slipCp0.sessionId,
      request: 'r0',
      round: 1,
      summary: '已完成 AgentVault 全代码库分析。',
    });
    domSlipAdapter.emitRawReply(`${fullReport}\nCode snippet\n${slippedDone}`, [slippedDone]);
    await vi.waitFor(() => {
      expect(domSlipRuntime.getCheckpoint()?.state).toBe('COMPLETED');
    });
    expect(domSlipAdapter.sentMessages).toHaveLength(1); // ZERO extra self-heal round!
    expect(domSlipRuntime.getCheckpoint()?.round).toBe(1);
    const finalMsg = domSlipRuntime
      .getCheckpoint()
      ?.messages?.find((m) => m.role === 'assistant' && m.parts.some((p) => p.kind === 'walkthrough'));
    const finalText = finalMsg?.parts.find((p) => p.kind === 'text');
    expect(finalText && finalText.kind === 'text' ? finalText.text : '').toContain(
      'SQLite FTS5 索引与 Zstd 压缩归档',
    );
    expect(finalText && finalText.kind === 'text' ? finalText.text : '').not.toContain(
      '"type":"done"',
    );
    domSlipRuntime.dispose();

    // Also verify DOM `<code-block>` `calls` with mismatched `request` reports DRIFT_METADATA_MISMATCH (not missing fence!)
    const domMismatchedCalls = JSON.stringify({
      v: 1,
      type: 'calls',
      session: 's-long',
      request: 'r13',
      round: 14,
      calls: [{ id: 'c1', name: 'project_info', args: {} }],
    });
    const domCallsDiag = diagnoseProtocolDrift(
      `继续读取：\nCode snippet\n${domMismatchedCalls}`,
      { session: 's-long', request: 'r14', round: 14 },
      new Set(),
      [domMismatchedCalls],
    );
    expect(domCallsDiag.kind).toBe('recoverable_drift');
    if (domCallsDiag.kind === 'recoverable_drift') {
      expect(domCallsDiag.buildRecoveryPrompt({ session: 's-long', request: 'r15', round: 15 })).toContain(
        'DRIFT_METADATA_MISMATCH',
      );
    }

    // 4. When a cross-session `done` drifts on `session`, it triggers recovery (never completes blindly)
    //    AND still preserves the FULL report prose inside cp.messages!
    const adapter = new MockV5Adapter();
    const host = new MockV5Host();
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();
    const runtime = new AgentRuntime(adapter, host, store);
    const cp0 = await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-v5',
      userTask: '分析一下当前的代码库',
      mode: 'agent',
      autoSend: true,
    });

    const staleDone = JSON.stringify({
      v: 1,
      type: 'done',
      session: 's-other-session',
      request: 'r1',
      round: 1,
      summary: '跨会话标识漂移',
    });
    adapter.emitRawReply(`${fullReport}\n${staleDone}`, [staleDone]);

    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.round).toBe(2);
      expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    });

    // Recovery prompt asks for a `done` receipt rather than `calls`, and recognizes DOM block (DRIFT_METADATA_MISMATCH)
    expect(adapter.sentMessages[1]).toContain('"type":"done"');
    expect(adapter.sentMessages[1]).toContain('DRIFT_METADATA_MISMATCH');

    // Full Round 1 report MUST still be inside cp.messages (never swallowed!)
    const midMsgs = runtime.getCheckpoint()?.messages ?? [];
    const preserved = midMsgs.find((m) => m.role === 'assistant' && m.round === 1);
    expect(preserved?.isDriftRecoveryProse).toBe(true);
    const preservedText = preserved?.parts.find((p) => p.kind === 'text');
    expect(preservedText && preservedText.kind === 'text' ? preservedText.text : '').toContain(
      'AgentVault 是一个面向 Windows 开发者的本地 AI Agent 存储优化工具',
    );
    expect(preservedText && preservedText.kind === 'text' ? preservedText.text : '').not.toContain(
      's-other-session',
    );

    // Round 2 replies with short receipt + valid `done` -> completes cleanly with full report retained
    const validDone = JSON.stringify({
      v: 1,
      type: 'done',
      session: cp0.sessionId,
      request: 'r2',
      round: 2,
      summary: '已完成 AgentVault 全代码库分析。',
    });
    adapter.emitRawReply(
      `已完成分析（详见上一条回复中的架构拆解），以下补发本轮结束状态回执：\n\`\`\`gcb\n${validDone}\n\`\`\``,
      [validDone],
    );

    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.state).toBe('COMPLETED');
    });
    expect(
      runtime
        .getCheckpoint()
        ?.messages?.some(
          (m) =>
            m.role === 'assistant' &&
            m.parts.some((p) => p.kind === 'text' && p.text.includes('SQLite FTS5 索引')),
        ),
    ).toBe(true);

    runtime.dispose();
  });
});
