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
  DomGeminiAdapter,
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
import { readDomSnapshot } from '../src/adapter/gemini/reader';
import {
  diagnoseProtocolDrift,
  isMissingEnvelopeActionNarration,
} from '../src/protocol/drift-detector';
import { classifyDomUserTurn } from '../src/storage/history-sync';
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

  stopCalls = 0;

  async stopGeneration(): Promise<void> {
    this.stopCalls += 1;
  }
  markTurnBaseline(_snapshot: ConversationSnapshot): void {}

  emitRawReply(
    rawText: string,
    gcbCodeBlocks: string[] = [],
    opts?: { displayProse?: string; hasResponseActions?: boolean },
  ): void {
    this.currentSnapshot.assistantTurnCount += 1;
    this.currentSnapshot.assistantMessageKey = `a:${this.currentSnapshot.assistantTurnCount}`;
    this.currentSnapshot.text = rawText;
    this.currentSnapshot.gcbCodeBlocks = gcbCodeBlocks;
    this.currentSnapshot.displayProse = opts?.displayProse;
    this.currentSnapshot.hasResponseActions = opts?.hasResponseActions;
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

  it('never misclassifies exact-identity schema/arg/tool/multi-block failures as TYPE_B_METADATA_MISMATCH and self-heals with tool signatures', async () => {
    const expected = { session: 's-mxek1bx1-omkt', request: 'r2', round: 2 };
    const next = { session: 's-mxek1bx1-omkt', request: 'r3', round: 3 };

    // 1. Exact identity DOM `calls` with invalid args across multiple calls -> TYPE_E_SCHEMA_ERROR with ALL errors & signatures
    const badArgsBlock = JSON.stringify({
      v: 1,
      type: 'calls',
      session: expected.session,
      request: expected.request,
      round: expected.round,
      calls: [
        { id: 'c1', name: 'search', args: { query: 'header', directory: 'extension' } },
        { id: 'c2', name: 'list_files', args: { path: 'extension', maxDepth: 3 } },
      ],
    });
    const badArgsDiag = diagnoseProtocolDrift(
      `先定位顶部 header：\nCode snippet\n${badArgsBlock}`,
      expected,
      new Set(),
      [badArgsBlock],
    );
    expect(badArgsDiag.kind).toBe('recoverable_drift');
    if (badArgsDiag.kind === 'recoverable_drift') {
      expect(badArgsDiag.driftType).toBe('TYPE_E_SCHEMA_ERROR');
      expect(badArgsDiag.reason).toContain('INVALID_ARGS');
      expect(badArgsDiag.reason).toContain('directory');
      expect(badArgsDiag.reason).not.toContain('信封标识漏写或轮号过期');
      const prompt = badArgsDiag.buildRecoveryPrompt(next);
      expect(prompt).toContain('DRIFT_SCHEMA_ERROR: INVALID_ARGS');
      expect(prompt).toContain('轮次标识正确');
      expect(prompt).toContain('maxDepth');
      expect(prompt).toContain('search({query');
      expect(prompt).toContain('list_files({path?');
      expect(classifyDomUserTurn(prompt).isInternalGcbEnvelope).toBe(true);
    }

    // 2. Unknown tool name -> TYPE_E_SCHEMA_ERROR listing valid built-in tools
    const unknownToolBlock = JSON.stringify({
      v: 1,
      type: 'calls',
      ...expected,
      calls: [{ id: 'c1', name: 'find_files', args: { query: 'header' } }],
    });
    const unknownToolDiag = diagnoseProtocolDrift('', expected, new Set(), [unknownToolBlock]);
    expect(unknownToolDiag.kind).toBe('recoverable_drift');
    if (unknownToolDiag.kind === 'recoverable_drift') {
      expect(unknownToolDiag.driftType).toBe('TYPE_E_SCHEMA_ERROR');
      expect(unknownToolDiag.reason).toContain('TOOL_NOT_FOUND');
      expect(unknownToolDiag.buildRecoveryPrompt(next)).toContain('list_files');
    }

    // 3. Too many calls (>8) & extra envelope key & `arguments` instead of `args`
    const overBatchBlock = JSON.stringify({
      v: 1,
      type: 'calls',
      ...expected,
      thought: 'extra key',
      calls: [
        { id: 'c1', name: 'project_info', arguments: {} },
        { id: 'c2', name: 'project_info', args: {} },
        { id: 'c3', name: 'project_info', args: {} },
        { id: 'c4', name: 'project_info', args: {} },
        { id: 'c5', name: 'project_info', args: {} },
        { id: 'c6', name: 'project_info', args: {} },
        { id: 'c7', name: 'project_info', args: {} },
        { id: 'c8', name: 'project_info', args: {} },
        { id: 'c9', name: 'project_info', args: {} },
      ],
    });
    const overBatchDiag = diagnoseProtocolDrift('', expected, new Set(), [overBatchBlock]);
    expect(overBatchDiag.kind).toBe('recoverable_drift');
    if (overBatchDiag.kind === 'recoverable_drift') {
      expect(overBatchDiag.driftType).toBe('TYPE_E_SCHEMA_ERROR');
      const prompt = overBatchDiag.buildRecoveryPrompt(next);
      expect(prompt).toContain('超过单轮上限 8');
      expect(prompt).toContain('thought');
      expect(prompt).toContain('"args"，而非 "arguments"');
    }

    // 4. Duplicate call id & extra key on `done`
    const dupIdBlock = JSON.stringify({
      v: 1,
      type: 'calls',
      ...expected,
      calls: [
        { id: 'c1', name: 'project_info', args: {} },
        { id: 'c1', name: 'list_files', args: {} },
      ],
    });
    const dupIdDiag = diagnoseProtocolDrift('', expected, new Set(), [dupIdBlock]);
    expect(dupIdDiag.kind === 'recoverable_drift' && dupIdDiag.driftType).toBe('TYPE_E_SCHEMA_ERROR');

    const badDoneBlock = JSON.stringify({
      v: 1,
      type: 'done',
      ...expected,
      summary: 'done',
      files: ['a.ts'],
    });
    const badDoneDiag = diagnoseProtocolDrift('', expected, new Set(), [badDoneBlock]);
    expect(badDoneDiag.kind).toBe('recoverable_drift');
    if (badDoneDiag.kind === 'recoverable_drift') {
      expect(badDoneDiag.driftType).toBe('TYPE_E_SCHEMA_ERROR');
      expect(badDoneDiag.reason).toContain('files');
    }

    // 5. Multiple DOM blocks / multiple ```gcb fences -> TYPE_E_SCHEMA_ERROR (not metadata mismatch!)
    const validCallA = JSON.stringify({
      v: 1,
      type: 'calls',
      ...expected,
      calls: [{ id: 'c1', name: 'project_info', args: {} }],
    });
    const validCallB = JSON.stringify({
      v: 1,
      type: 'calls',
      ...expected,
      calls: [{ id: 'c2', name: 'list_files', args: {} }],
    });
    const multiDomDiag = diagnoseProtocolDrift('', expected, new Set(), [validCallA, validCallB]);
    expect(multiDomDiag.kind).toBe('recoverable_drift');
    if (multiDomDiag.kind === 'recoverable_drift') {
      expect(multiDomDiag.driftType).toBe('TYPE_E_SCHEMA_ERROR');
      expect(multiDomDiag.reason).toContain('2 个独立 GCB 代码块');
    }

    // 6. Non-gcb fence (```json) with exact identity but INVALID_ARGS -> TYPE_E_SCHEMA_ERROR + fence hint
    const wrongFenceBadArgs = `\`\`\`json\n${badArgsBlock}\n\`\`\``;
    const wrongFenceDiag = diagnoseProtocolDrift(wrongFenceBadArgs, expected);
    expect(wrongFenceDiag.kind).toBe('recoverable_drift');
    if (wrongFenceDiag.kind === 'recoverable_drift') {
      expect(wrongFenceDiag.driftType).toBe('TYPE_E_SCHEMA_ERROR');
      expect(wrongFenceDiag.buildRecoveryPrompt(next)).toContain('改为 ```gcb');
    }

    // 7. Invalid JSON syntax vs truncated DOM block
    const badJsonDiag = diagnoseProtocolDrift('', expected, new Set(), [
      `{"v":1,"type":"calls","session":"${expected.session}",}`,
    ]);
    expect(badJsonDiag.kind === 'recoverable_drift' && badJsonDiag.driftType).toBe('TYPE_E_SCHEMA_ERROR');

    const truncatedDomDiag = diagnoseProtocolDrift('', expected, new Set(), [
      `{"v":1,"type":"calls","session":"${expected.session}","calls":[`,
    ]);
    expect(truncatedDomDiag.kind === 'recoverable_drift' && truncatedDomDiag.driftType).toBe('TYPE_D_TRUNCATED_FENCE');

    // 8. Stringified integer `round` ("2" vs 2) with exact session & request -> zero-round normalization when body is valid
    const strRoundValid = JSON.stringify({
      v: 1,
      type: 'calls',
      session: expected.session,
      request: expected.request,
      round: '2',
      calls: [{ id: 'c1', name: 'project_info', args: {} }],
    });
    const strRoundDiag = diagnoseProtocolDrift('', expected, new Set(), [strRoundValid]);
    expect(strRoundDiag.kind).toBe('normalized_envelope');
    if (strRoundDiag.kind === 'normalized_envelope') {
      expect(strRoundDiag.envelope.round).toBe(2);
    }

    // Stale string `round` ("1" vs 2) -> TYPE_B_METADATA_MISMATCH showing explicit string type
    const staleStrRound = JSON.stringify({
      v: 1,
      type: 'calls',
      session: expected.session,
      request: expected.request,
      round: '1',
      calls: [{ id: 'c1', name: 'project_info', args: {} }],
    });
    const staleStrDiag = diagnoseProtocolDrift('', expected, new Set(), [staleStrRound]);
    expect(staleStrDiag.kind).toBe('recoverable_drift');
    if (staleStrDiag.kind === 'recoverable_drift') {
      expect(staleStrDiag.driftType).toBe('TYPE_B_METADATA_MISMATCH');
      expect(staleStrDiag.reason).toContain('round="1" (string，应为 number)');
    }

    // 9. Version mismatch, confusable hyphen, and combined identity + arg error show exact differences
    const badVersion = JSON.stringify({
      v: '1',
      type: 'calls',
      ...expected,
      calls: [{ id: 'c1', name: 'project_info', args: {} }],
    });
    const badVerDiag = diagnoseProtocolDrift('', expected, new Set(), [badVersion]);
    expect(badVerDiag.kind).toBe('recoverable_drift');
    if (badVerDiag.kind === 'recoverable_drift') {
      expect(badVerDiag.driftType).toBe('TYPE_B_METADATA_MISMATCH');
      expect(badVerDiag.reason).toContain('v="1" (string，应为 number)');
    }

    const badHyphen = JSON.stringify({
      v: 1,
      type: 'calls',
      session: 's\u2011mxek1bx1-omkt',
      request: 'r2',
      round: 2,
      calls: [{ id: 'c1', name: 'project_info', args: {} }],
    });
    const badHyphenDiag = diagnoseProtocolDrift('', expected, new Set(), [badHyphen]);
    expect(badHyphenDiag.kind).toBe('recoverable_drift');
    if (badHyphenDiag.kind === 'recoverable_drift') {
      expect(badHyphenDiag.driftType).toBe('TYPE_B_METADATA_MISMATCH');
      expect(badHyphenDiag.reason).toContain('非 ASCII 连字符');
    }

    const combinedDrift = JSON.stringify({
      v: 1,
      type: 'calls',
      session: expected.session,
      request: 'r1',
      round: 1,
      calls: [{ id: 'c1', name: 'search', args: { query: 'header', directory: 'extension' } }],
    });
    const combinedDiag = diagnoseProtocolDrift('', expected, new Set(), [combinedDrift]);
    expect(combinedDiag.kind).toBe('recoverable_drift');
    if (combinedDiag.kind === 'recoverable_drift') {
      expect(combinedDiag.driftType).toBe('TYPE_B_METADATA_MISMATCH');
      const prompt = combinedDiag.buildRecoveryPrompt(next);
      expect(prompt).toContain('DRIFT_METADATA_MISMATCH');
      expect(prompt).toContain("Unrecognized key(s) in object: 'directory'");
      expect(prompt).toContain('search({query');
    }

    // 10. End-to-end AgentRuntime: Round 1 invalid args -> auto-heals with signature -> Round 2 succeeds!
    const adapter = new MockV5Adapter();
    const host = new MockV5Host();
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();
    const runtime = new AgentRuntime(adapter, host, store);
    const cp0 = await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-v5',
      userTask: '优化顶部 header 高度',
      mode: 'agent',
      autoSend: true,
    });

    const r1Bad = JSON.stringify({
      v: 1,
      type: 'calls',
      session: cp0.sessionId,
      request: 'r1',
      round: 1,
      calls: [{ id: 'c1', name: 'search', args: { query: 'header', directory: 'extension' } }],
    });
    adapter.emitRawReply(`先定位顶部 header：\n${r1Bad}`, [r1Bad]);
    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.round).toBe(2);
      expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    });
    expect(adapter.sentMessages[1]).toContain('DRIFT_SCHEMA_ERROR: INVALID_ARGS');
    expect(adapter.sentMessages[1]).not.toContain('DRIFT_METADATA_MISMATCH');
    expect(adapter.sentMessages[1]).toContain('search({query');
    expect(runtime.getCheckpoint()?.logs.some((l) => l.detail?.includes('"directory":"extension"'))).toBe(true);

    // Model repeats invalid args on Round 2 -> circuit-breaks showing REAL TYPE_E_SCHEMA_ERROR reason
    const r2Bad = JSON.stringify({
      v: 1,
      type: 'calls',
      session: cp0.sessionId,
      request: 'r2',
      round: 2,
      calls: [{ id: 'c1', name: 'search', args: { query: 'header', directory: 'extension' } }],
    });
    adapter.emitRawReply(`再次检索：\n${r2Bad}`, [r2Bad]);
    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.state).toBe('PAUSED');
    });
    expect(runtime.getCheckpoint()?.pauseReason).toContain('TYPE_E_SCHEMA_ERROR');
    expect(runtime.getCheckpoint()?.pauseReason).toContain('INVALID_ARGS');
    expect(runtime.getCheckpoint()?.pauseReason).not.toContain('TYPE_B_METADATA_MISMATCH');

    // Manual full protocol reset includes tool signatures, last error, and stays recognized as internal turn
    await runtime.sendProtocolReminder();
    const resetMsg = adapter.sentMessages[2] ?? '';
    expect(classifyDomUserTurn(resetMsg).isInternalGcbEnvelope).toBe(true);
    expect(resetMsg).toContain('[内置本地工具签名]');
    expect(resetMsg).toContain('INVALID_ARGS');

    runtime.dispose();
  });

  it('deduplicates identical DOM gcb blocks and skips hidden/thought code blocks even when outer host pane is hidden', () => {
    const payload = JSON.stringify({
      v: 1,
      type: 'calls',
      session: 's-dom-1',
      request: 'r1',
      round: 1,
      calls: [{ id: 'c1', name: 'project_info', args: {} }],
    });
    const draftInThought = JSON.stringify({
      v: 1,
      type: 'calls',
      session: 's-dom-1',
      request: 'r1',
      round: 1,
      calls: [{ id: 'c0', name: 'list_files', args: {} }],
    });

    document.body.innerHTML = `
      <div id="outer-fullpage-hidden" style="display: none;">
        <model-response id="resp-1">
          <thinking-process>
            <code-block><pre><code class="language-gcb">${draftInThought}</code></pre></code-block>
          </thinking-process>
          <div hidden>
            <code-block><pre><code class="language-gcb">${draftInThought}</code></pre></code-block>
          </div>
          <div class="cdk-visually-hidden">
            <code-block><pre><code class="language-gcb">${draftInThought}</code></pre></code-block>
          </div>
          <p>开始检查项目。</p>
          <code-block><pre><code class="language-gcb">${payload}</code></pre></code-block>
          <code-block><pre><code class="language-gcb">${payload}</code></pre></code-block>
        </model-response>
      </div>
    `;

    const snap = readDomSnapshot(document, 'https://gemini.google.com/app/test-conv', 'doc-1');
    expect(snap.gcbCodeBlocks).toEqual([payload]);
  });

  it('auto-recovers TYPE_F_MISSING_ENVELOPE plain-text action narration without false positives, and handles idle continuation & protocol reset cleanly', async () => {
    const expected = { session: 's-missing-1', request: 'r2', round: 2 };
    const next = { session: 's-missing-1', request: 'r3', round: 3 };

    // 1. Positive narration cases (Chinese & English, including exact reported Neon replies)
    const r2Narration =
      '已定位到 extension/entrypoints/workbench/ui.ts 第 5002 行。接下来读取该处上下文、检查扩展的本地持久化习惯以及 extension/package.json 的验证脚本。';
    const r3Narration =
      '继续读取 extension/entrypoints/workbench/ui.ts 中 placeholder 上下文、持久化存储方式及发送入口。';
    const r2Diag = diagnoseProtocolDrift(r2Narration, expected);
    expect(r2Diag.kind).toBe('recoverable_drift');
    if (r2Diag.kind === 'recoverable_drift') {
      expect(r2Diag.driftType).toBe('TYPE_F_MISSING_ENVELOPE');
      expect(r2Diag.detectedTool).toBe('read_files');
      const prompt = r2Diag.buildRecoveryPrompt(next);
      expect(prompt).toContain('DRIFT_MISSING_ENVELOPE');
      expect(prompt).toContain('read_files({files:');
      expect(prompt).toContain('```gcb');
      expect(classifyDomUserTurn(prompt).isInternalGcbEnvelope).toBe(true);
    }

    expect(diagnoseProtocolDrift(r3Narration, expected).kind).toBe('recoverable_drift');
    expect(
      isMissingEnvelopeActionNarration("I'll read extension/entrypoints/workbench/ui.ts around line 5002 next."),
    ).toBe(true);
    expect(isMissingEnvelopeActionNarration('Let me inspect package.json and run the tests.')).toBe(true);
    expect(isMissingEnvelopeActionNarration('Reading src/agent/loop.ts now.')).toBe(true);

    // Background job option suppresses TYPE_F_MISSING_ENVELOPE so WAIT_JOBS still works
    expect(
      diagnoseProtocolDrift(r2Narration, expected, new Set(), [], undefined, {
        skipMissingEnvelopeCheck: true,
      }).kind,
    ).toBe('no_drift');

    // 2. Negative guards: refusals, questions, user-directed advice, completed past-tense, code examples, long prose
    const nonDriftCases = [
      '我只是一个AI语言模型，暂时无法读取你的本地文件。',
      '请问接下来需要先修改 ui.ts 吗？',
      'Should I read package.json next?',
      '已完成修改。接下来你可以运行 npm test 验证。',
      'You can run npm test to verify.',
      '我先读取了 ui.ts。修改已经全部完成，测试通过。',
      'Running tests passed.',
      '下面是示例说明，不需要执行：',
      '后台编译任务仍在运行，继续等待退出通知。',
      '请先参考下面写法：\n```ts\nconst x = 1;\n```',
      `接下来读取文件：${'说明'.repeat(500)}`,
    ];
    for (const text of nonDriftCases) {
      expect(diagnoseProtocolDrift(text, expected).kind, `should be no_drift: ${text.slice(0, 40)}`).toBe(
        'no_drift',
      );
    }

    // 3. End-to-end runtime: R1 succeeds -> R2 prose narration auto-heals 1/1 -> R3 repeats -> pauses with driftPaused=true
    const adapter = new MockV5Adapter();
    const host = new MockV5Host();
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();
    const runtime = new AgentRuntime(adapter, host, store);
    const cp0 = await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-v5',
      userTask: '优化 placeholder 提示词',
      mode: 'agent',
      autoSend: true,
    });

    const validR1 = JSON.stringify({
      v: 1,
      type: 'calls',
      session: cp0.sessionId,
      request: 'r1',
      round: 1,
      calls: [{ id: 'c1', name: 'project_info', args: {} }],
    });
    adapter.emitRawReply(`正在定位输入框 placeholder。\n\`\`\`gcb\n${validR1}\n\`\`\``, [validR1]);
    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.round).toBe(2);
      expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    });
    // Tool result envelope reminds model not to stop at prose-only narration
    expect(adapter.sentMessages[1]).toContain('切勿仅输出');

    // Round 2: Model drops ```gcb block after announcing next reads -> 1/2 targeted auto-reminder fires
    // Also verify chrome-polluted raw text (`Gemini said ... Good response`) still matches via cleanDisplayProse!
    adapter.emitRawReply(`Gemini said\n${r2Narration}\nGood response Bad response`, [], {
      displayProse: r2Narration,
      hasResponseActions: true,
    });
    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.round).toBe(3);
      expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    });
    expect(adapter.sentMessages[2]).toContain('DRIFT_MISSING_ENVELOPE 1/2');
    expect(adapter.sentMessages[2]).toContain('read_files');
    expect(classifyDomUserTurn(adapter.sentMessages[2]!).isInternalGcbEnvelope).toBe(true);

    // Round 3: Model returns a completely empty reply (chrome-only `Gemini said` + action toolbar, displayProse='')
    // -> 2/2 escalated full protocol reminder fires automatically!
    adapter.emitRawReply('Gemini said\nthumb_up thumb_down refresh', [], {
      displayProse: '',
      hasResponseActions: true,
    });
    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.round).toBe(4);
      expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    });
    expect(adapter.sentMessages[3]).toContain('DRIFT_EMPTY_REPLY 2/2');
    expect(adapter.sentMessages[3]).toContain('[内置本地工具签名]');
    expect(classifyDomUserTurn(adapter.sentMessages[3]!).isInternalGcbEnvelope).toBe(true);

    // Round 4: Model drops ```gcb block a 3rd consecutive time -> circuit breaker pauses cleanly with driftPaused=true
    adapter.emitRawReply(r3Narration, []);
    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.state).toBe('PAUSED');
    });
    expect(runtime.getCheckpoint()?.driftPaused).toBe(true);
    expect(runtime.getCheckpoint()?.pauseReason).toContain('TYPE_F_MISSING_ENVELOPE');
    expect(adapter.sentMessages).toHaveLength(4);

    // 4. User clicks `继续监听` (resume into idle WAIT_AI) and then types `继续` via steerImmediately:
    //    MUST NOT call stopGeneration(), MUST NOT lie "请立即停止上轮未完成思路", MUST attach protocol reminder!
    await runtime.resume();
    expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    const stopCallsBefore = adapter.stopCalls;
    const outcome = await runtime.steerImmediately('继续');
    expect(outcome).toBe('continued');
    expect(adapter.stopCalls).toBe(stopCallsBefore);
    const idleContinueMsg = adapter.sentMessages[4] ?? '';
    expect(idleContinueMsg).toContain('[用户追问 ·');
    expect(idleContinueMsg).not.toContain('请立即停止上轮未完成思路');
    expect(idleContinueMsg).toContain('[协议提醒]');
    expect(idleContinueMsg).toContain('read_files');
    expect(idleContinueMsg).toContain('```gcb');
    const classifiedContinue = classifyDomUserTurn(idleContinueMsg);
    expect(classifiedContinue.isInternalGcbEnvelope).toBe(false);
    expect(classifiedContinue.extractedUserPrompt).toBe('继续');

    // 5. General non-question plain-text & completed prose summary auto-remind instead of getting stuck paused!
    adapter.emitRawReply('当前说明到此为止。', []);
    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.round).toBe(6);
      expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    });
    expect(adapter.sentMessages[5]).toContain('DRIFT_MISSING_ENVELOPE 1/2');

    // Clarifying question from model pauses politely WITHOUT auto-reminding, and user's `继续` still gets protocol guidance
    adapter.emitRawReply('请问你想把配置存在 localStorage 还是 chrome.storage.local？', []);
    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.state).toBe('PAUSED');
    });
    expect(runtime.getCheckpoint()?.driftPaused).toBe(false);
    expect(runtime.getCheckpoint()?.pauseReason).toContain('普通文本提问');
    await runtime.continueUserConversation({
      userMessage: '继续',
      autoSend: true,
      sendImmediately: true,
    });
    const followUpMsg = adapter.sentMessages[6] ?? '';
    expect(followUpMsg).toContain('[协议提醒]');
    expect(followUpMsg).toContain('```gcb');
    expect(classifyDomUserTurn(followUpMsg).extractedUserPrompt).toBe('继续');

    // 6. Completed summary without `type="done"` asks specifically for a `type="done"` receipt without repeating prose
    adapter.emitRawReply('已完成全部修改，所有单元测试均已通过。', []);
    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.round).toBe(8);
      expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    });
    expect(adapter.sentMessages[7]).toContain('"type":"done"');

    // 7. Explicit pause() followed by sendProtocolReminder() clears pauseRequested so next valid tool batch auto-sends
    //    AND resets the 2/2 missing-envelope budget back to full!
    await runtime.pause('手动暂停');
    await runtime.sendProtocolReminder({ tabId: 1 });
    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    });
    const curRound = runtime.getCheckpoint()!.round;
    const validAfterReset = JSON.stringify({
      v: 1,
      type: 'calls',
      session: cp0.sessionId,
      request: `r${curRound}`,
      round: curRound,
      calls: [{ id: 'c1', name: 'project_info', args: {} }],
    });
    adapter.emitRawReply(`\`\`\`gcb\n${validAfterReset}\n\`\`\``, [validAfterReset]);
    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.round).toBe(curRound + 1);
      expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    });

    // Empty reply on attempt 1 after tool success fires DRIFT_EMPTY_REPLY 1/2 (inferred hints + concrete ```gcb)
    const sentBeforeEmpty = adapter.sentMessages.length;
    adapter.emitRawReply('', [], { displayProse: '', hasResponseActions: true });
    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.round).toBe(curRound + 2);
      expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    });
    expect(adapter.sentMessages[sentBeforeEmpty]).toContain('DRIFT_EMPTY_REPLY 1/2');
    expect(adapter.sentMessages[sentBeforeEmpty]).toContain('```gcb');

    // 8. Alternating drift guard: Type C consumes driftBudget (1/1), capping subsequent empty reply to 1 extra remind
    const altAdapter = new MockV5Adapter();
    const altStore = new IndexedDbCheckpointStore();
    await altStore.clearAll();
    const altRuntime = new AgentRuntime(altAdapter, new MockV5Host(), altStore);
    await altRuntime.startTask({
      tabId: 2,
      workspaceId: 'ws-v5',
      userTask: '交替漂移测试',
      mode: 'agent',
      autoSend: true,
    });
    altAdapter.emitRawReply('{"tool":"project_info","args":{}}', []);
    await vi.waitFor(() => expect(altRuntime.getCheckpoint()?.round).toBe(2));
    altAdapter.emitRawReply('Gemini said', [], { displayProse: '', hasResponseActions: true });
    await vi.waitFor(() => expect(altRuntime.getCheckpoint()?.round).toBe(3));
    expect(altAdapter.sentMessages[2]).toContain('DRIFT_EMPTY_REPLY 1/1');
    altAdapter.emitRawReply('Gemini said', [], { displayProse: '', hasResponseActions: true });
    await vi.waitFor(() => expect(altRuntime.getCheckpoint()?.state).toBe('PAUSED'));
    expect(altRuntime.getCheckpoint()?.pauseReason).toContain('DRIFT_EMPTY_REPLY');
    expect(altAdapter.sentMessages).toHaveLength(3);
    altRuntime.dispose();

    // 9. Mid-generation steer wrapper is unwrapped cleanly by DOM history sync
    const steerRaw = [
      '[用户在生成中直接插队纠偏 · 请立即停止上轮未完成思路并优先遵循]',
      '改用最小实现',
      '',
      '[本轮标识] v=1 | session="s1" | request="r4" | round=4',
      '请基于最新指令继续输出。',
    ].join('\n');
    const classifiedSteer = classifyDomUserTurn(steerRaw);
    expect(classifiedSteer.isInternalGcbEnvelope).toBe(true);
    expect(classifiedSteer.extractedSteeringTexts).toEqual(['改用最小实现']);

    runtime.dispose();
  });

  it('detects empty completed Gemini DOM turns with visible action bar (including pure SVG / full-page hidden pane) after grace delay without premature trigger', async () => {
    window.history.replaceState({}, '', '/app/empty-turn-conv');
    document.body.innerHTML = `
      <div id="outer-fullpage-hidden" style="display: none;">
        <main id="chat">
          <user-query>R1</user-query>
          <model-response id="resp-0"><p>初始回复</p></model-response>
        </main>
      </div>
    `;

    const domAdapter = new DomGeminiAdapter({
      debounceMs: 10,
      stabilityCheckMs: 25,
      emptyReplyGraceMs: 90,
    });
    const completed: ConversationSnapshot[] = [];
    const unsub = domAdapter.observe((ev) => {
      if (ev.type === 'turn_completed') {
        completed.push(ev.snapshot);
      }
    });

    const chat = document.getElementById('chat')!;
    // Mount an emerging empty shell with only SR chrome; text arrives before emptyReplyGraceMs -> MUST NOT emit empty completion!
    const resp1 = document.createElement('model-response');
    resp1.id = 'resp-1';
    resp1.innerHTML = '<span class="cdk-visually-hidden">Gemini said</span><div class="markdown"></div>';
    chat.appendChild(resp1);
    await new Promise((r) => setTimeout(r, 40));
    expect(completed).toHaveLength(0);

    resp1.querySelector('.markdown')!.innerHTML = '<p>正常流出的正文</p>';
    await vi.waitFor(() => {
      expect(completed).toHaveLength(1);
    });
    expect(completed[0]!.displayProse).toBe('正常流出的正文');

    // Next turn finishes genuinely empty with pure-SVG action toolbar (textContent === '') -> emits turn_completed after grace!
    const resp2 = document.createElement('model-response');
    resp2.id = 'resp-2';
    resp2.innerHTML =
      '<div class="markdown"></div><message-actions><button aria-label="Redo"><svg></svg></button></message-actions>';
    chat.appendChild(resp2);

    await vi.waitFor(() => {
      expect(completed).toHaveLength(2);
    });
    expect(completed[1]!.text).toBe('');
    expect(completed[1]!.displayProse).toBe('');
    expect(completed[1]!.hasResponseActions).toBe(true);

    unsub();
  });
});


describe('steering message with images', () => {
  class SteerImageAdapter extends MockV5Adapter {
    readonly events: string[] = [];
    imageParams: Array<{ images: unknown[]; replaceAll?: boolean }> = [];

    override async send(
      text: string,
      expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
    ): Promise<SendReceipt> {
      this.events.push('send');
      return super.send(text, expected);
    }

    override async stopGeneration(): Promise<void> {
      this.events.push('stop');
      this.currentSnapshot.generating = false;
      await super.stopGeneration();
    }

    async syncComposerImages(params: {
      images: unknown[];
      replaceAll?: boolean;
    }): Promise<void> {
      this.events.push('images');
      this.imageParams.push(params);
    }
  }

  it('uploads steering images only after the interrupt settled and right before the send', async () => {
    const adapter = new SteerImageAdapter();
    const host = new MockV5Host();
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();
    const runtime = new AgentRuntime(adapter, host, store);
    await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-v5',
      userTask: '检查图片发送',
      mode: 'agent',
      autoSend: true,
    });
    expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');

    adapter.currentSnapshot.generating = true;
    adapter.events.length = 0;
    const img = {
      id: 'img-1',
      name: 'shot.png',
      mimeType: 'image/png',
      dataUrl: 'data:image/png;base64,AAAA',
    };
    const outcome = await runtime.steerImmediately('看这张图', { images: [img] });

    expect(outcome).toBe('interrupted');
    expect(adapter.events).toEqual(['stop', 'images', 'send']);
    expect(adapter.imageParams).toHaveLength(1);
    expect(adapter.imageParams[0]!.replaceAll).toBe(true);
    expect(adapter.imageParams[0]!.images).toEqual([img]);

    // Images are one-shot: a later send must not re-upload them.
    adapter.events.length = 0;
    adapter.currentSnapshot.generating = true;
    await runtime.steerImmediately('不带图的追加');
    expect(adapter.events).not.toContain('images');
  });
});