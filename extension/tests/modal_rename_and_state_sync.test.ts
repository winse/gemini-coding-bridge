// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DomGeminiAdapter,
  readDomSnapshot,
} from '../src/adapter';
import { readAIStudioSnapshot } from '../src/adapter/aistudio/reader';
import {
  hasActiveHostModalOverlay,
  isElementVisible,
} from '../src/adapter/common/dom';
import {
  hasVisibleModelComposer,
  isLiveModelPageSupported,
  watchSupportedModelPage,
} from '../src/adapter/common/supported-pages';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  PlatformAdapter,
  SendReceipt,
} from '../src/adapter/common/types';
import { AgentRuntime } from '../src/agent/loop';
import { detectConversationSwitchTarget } from '../src/inpage/navigation-guard';
import {
  INPAGE_WORKBENCH_HOST_ID,
  mountInPageWorkbenchHost,
} from '../src/inpage/workbench-host';
import {
  HostHelloInfo,
  OperationStatusInfo,
  SessionExportInfo,
  ToolClient,
  ToolPreviewInfo,
  WorkspaceSummary,
} from '../src/native/client';
import { IndexedDbCheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';

class SyncTestAdapter implements PlatformAdapter {
  currentSnapshot: ConversationSnapshot = {
    route: '/app/conv-sync-1',
    conversationKey: 'conv:conv-sync-1',
    assistantMessageKey: 'a:0',
    userMessageKey: 'u:0',
    assistantTurnCount: 1,
    userTurnCount: 1,
    text: '',
    gcbCodeBlocks: [],
    generating: false,
    draft: '',
    error: null,
    platformBlocked: false,
    documentId: 'doc-sync-1',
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
    if (this.currentSnapshot.generating) {
      return {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: null,
        assistantBaselineKey: null,
        assistantBaselineCount: this.currentSnapshot.assistantTurnCount,
        error: {
          code: 'INVALID_PROTOCOL',
          message: 'Gemini is still generating a response; refusing concurrent submission',
        },
      };
    }
    if (
      this.currentSnapshot.documentId !== expected.documentId ||
      (expected.conversationKey !== 'conv:new' &&
        this.currentSnapshot.conversationKey !== expected.conversationKey)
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
    this.currentSnapshot.lastUserText = text;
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

  markTurnBaseline(): void {}

  emit(event: AdapterEvent): void {
    for (const cb of this.listeners) {
      cb(structuredClone(event));
    }
  }
}

class SyncTestHostClient implements ToolClient {
  bindCount = 0;
  toolCalls: string[] = [];

  onDisconnect(): () => void {
    return () => undefined;
  }

  async hello(): Promise<HostHelloInfo> {
    return {
      hostName: 'com.geminicoding.bridge',
      hostVersion: '0.2.1',
      protocolVersion: 1,
      os: 'windows',
      arch: 'x86_64',
      maxFrameBytes: 262144,
      privilegeNotice: 'Current user',
      capabilities: ['fs', 'jobs'],
    };
  }

  async health(): Promise<Record<string, unknown>> {
    return { status: 'ok' };
  }

  async pickWorkspace(): Promise<WorkspaceSummary> {
    return {
      workspaceId: 'ws-sync',
      name: 'demo-repo',
      displayHint: 'E:\\demo-repo',
      allowSendToGemini: true,
      lastUsedAtMs: Date.now(),
    };
  }

  async listWorkspaces(): Promise<WorkspaceSummary[]> {
    return [await this.pickWorkspace()];
  }

  async revokeWorkspace(): Promise<void> {}

  async bindSession(): Promise<{ projectName: string }> {
    this.bindCount += 1;
    return { projectName: 'demo-repo' };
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
      summary: params.name,
      expectedHashes: [],
      risks: [],
    };
  }

  async approveTool(params: { operationId: string }): Promise<{ approvalId: string; expiresAtMs: number }> {
    return { approvalId: `apr-${params.operationId}`, expiresAtMs: Date.now() + 60_000 };
  }

  async callTool(params: { name: string }): Promise<Record<string, unknown>> {
    this.toolCalls.push(params.name);
    if (params.name === 'project_info') {
      return { projectName: 'demo-repo', languages: ['TypeScript'] };
    }
    return { ok: true };
  }

  async pollJob(): Promise<Record<string, unknown>> {
    return { running: false, exitCode: 0 };
  }

  async stopJob(): Promise<Record<string, unknown>> {
    return { stopped: true };
  }

  async operationStatus(operationId: string): Promise<OperationStatusInfo> {
    return { operationId, found: false, state: 'NOT_FOUND' };
  }

  async exportLogs(sessionId?: string): Promise<SessionExportInfo> {
    return {
      dataDirHint: 'GeminiCodingBridge',
      session: {
        sessionId: sessionId ?? 's1',
        workspaceId: 'ws-sync',
        mode: 'edit',
        modifiedFiles: [],
        lastTestStatus: 'not_run',
      },
      operations: [],
    };
  }

  async clearLogs(): Promise<Record<string, unknown>> {
    return { cleared: true };
  }
}

describe('Modal rename dialog resilience and left-Gemini live state synchronization', () => {
  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
    document.getElementById(INPAGE_WORKBENCH_HOST_ID)?.remove();
  });

  it('keeps workbench open and generating=true when Gemini opens a sidebar Rename modal setting aria-hidden="true" on <chat-app>', async () => {
    vi.useFakeTimers();
    window.history.replaceState({}, '', '/app/conv-active-1');

    document.body.innerHTML = `
      <chat-app id="chat-root">
        <bard-sidenav>
          <a class="conversation selected" href="/app/conv-active-1">Active chat</a>
          <a class="conversation" href="/app/conv-other-2">Other chat</a>
        </bard-sidenav>
        <main>
          <user-query>请检查代码</user-query>
          <model-response>
            <div class="markdown"><p>正在分析中...</p></div>
            <div class="mat-expansion-panel-content" aria-hidden="true">
              <button id="nested-hidden-stop" aria-label="Stop response">Nested hidden</button>
            </div>
          </model-response>
          <rich-textarea>
            <div id="composer" contenteditable="true" role="textbox"></div>
          </rich-textarea>
          <button id="stop-btn" class="send-button stop" aria-label="Stop response">Stop</button>
        </main>
      </chat-app>
    `;

    const host = mountInPageWorkbenchHost({
      platform: 'gemini',
      initialPageSupported: true,
      resolveIframeUrl: () => 'chrome-extension://ext-id/workbench.html?embedded=1&platform=gemini',
    });
    host.setMode('split');
    expect(host.getMode()).toBe('split');

    const supportChanges: boolean[] = [];
    const watcher = watchSupportedModelPage({
      platform: 'gemini',
      getHref: () => 'https://gemini.google.com/app/conv-active-1',
      composerLossGraceMs: 1500,
      pollIntervalMs: 400,
      mutationThrottleMs: 40,
      onChange: (supported) => {
        supportChanges.push(supported);
        host.setPageSupported(supported);
      },
    });

    const adapter = new DomGeminiAdapter({
      doc: document,
      win: window,
      documentId: 'doc-rename-1',
      debounceMs: 20,
      stabilityCheckMs: 50,
    });
    const events: AdapterEvent[] = [];
    const unsub = adapter.observe((ev) => events.push(ev));

    // Simulate Angular Material opening the native Rename dialog for another conversation:
    // 1. `<chat-app>` receives `aria-hidden="true"` for screen-reader isolation.
    // 2. `.cdk-overlay-container` mounts backdrop + `mat-dialog-container[role="dialog"][aria-modal="true"]`.
    const chatRoot = document.getElementById('chat-root')!;
    chatRoot.setAttribute('aria-hidden', 'true');
    const overlay = document.createElement('div');
    overlay.className = 'cdk-overlay-container';
    overlay.innerHTML = `
      <div class="cdk-overlay-backdrop cdk-overlay-backdrop-showing"></div>
      <div class="cdk-overlay-pane">
        <mat-dialog-container role="dialog" aria-modal="true">
          <h2>重命名此对话</h2>
          <input id="rename-input" type="text" value="Other chat renamed" />
          <button id="rename-save" type="button">重命名</button>
        </mat-dialog-container>
      </div>
    `;
    document.body.appendChild(overlay);

    // Modal overlay detection and visibility checks
    expect(hasActiveHostModalOverlay(document)).toBe(true);
    expect(hasVisibleModelComposer(document, 'gemini')).toBe(true);
    expect(isLiveModelPageSupported('gemini', 'https://gemini.google.com/app/conv-active-1', document)).toBe(true);

    // Genuinely aria-hidden subtrees INSIDE `<chat-app>` remain invisible
    const nestedHiddenBtn = document.getElementById('nested-hidden-stop')!;
    expect(isElementVisible(nestedHiddenBtn)).toBe(false);

    // Navigation guard must ignore clicks/Enter inside the Rename dialog
    const renameSaveBtn = document.getElementById('rename-save')!;
    expect(
      detectConversationSwitchTarget(
        renameSaveBtn,
        'gemini',
        'https://gemini.google.com/app/conv-active-1',
        { active: true, conversationKey: 'conv:conv-active-1' },
      ),
    ).toBeNull();

    // Advance well past composerLossGraceMs (5s while user types the new title):
    // Right workbench MUST remain open in split mode and Gemini MUST remain generating=true!
    vi.advanceTimersByTime(5000);
    expect(watcher.recheck()).toBe(true);
    expect(supportChanges).toEqual([]);
    expect(host.getMode()).toBe('split');

    const snapDuringRename = readDomSnapshot(
      document,
      'https://gemini.google.com/app/conv-active-1',
      'doc-rename-1',
    );
    expect(snapDuringRename.generating).toBe(true);
    expect(snapDuringRename.composerReady).toBe(true);
    expect(events.some((e) => e.type === 'turn_completed')).toBe(false);

    // Close the Rename dialog (restore `<chat-app>` aria-hidden)
    overlay.remove();
    chatRoot.removeAttribute('aria-hidden');
    vi.advanceTimersByTime(500);
    expect(host.getMode()).toBe('split');
    expect(supportChanges).toEqual([]);

    // Without any active modal, an aria-hidden wrapper STILL hides elements as before
    chatRoot.setAttribute('aria-hidden', 'true');
    expect(hasActiveHostModalOverlay(document)).toBe(false);
    expect(isElementVisible(document.getElementById('composer')!)).toBe(false);

    unsub();
    watcher.dispose();
    host.dispose();
  });

  it('keeps AI Studio composer & generating=true intact when a host modal dialog sets aria-hidden="true" on <app-root>', () => {
    document.body.innerHTML = `
      <app-root id="ai-root" aria-hidden="true">
        <ms-chat-turn data-turn-role="user">Hi</ms-chat-turn>
        <ms-chat-turn data-turn-role="model">Working...</ms-chat-turn>
        <ms-prompt-box><textarea aria-label="Type something"></textarea></ms-prompt-box>
        <ms-run-button><button class="stoppable" aria-label="Stop">Stop</button></ms-run-button>
      </app-root>
      <div class="cdk-overlay-container">
        <div class="cdk-overlay-backdrop cdk-overlay-backdrop-showing"></div>
        <div class="cdk-overlay-pane">
          <mat-dialog-container role="dialog" aria-modal="true">
            <input type="text" value="Renamed prompt" />
          </mat-dialog-container>
        </div>
      </div>
    `;

    expect(hasVisibleModelComposer(document, 'aistudio')).toBe(true);
    const snap = readAIStudioSnapshot(
      document,
      'https://aistudio.google.com/prompts/p-modal-1',
      'doc-ai-1',
    );
    expect(snap.composerReady).toBe(true);
    expect(snap.generating).toBe(true);
  });

  it('syncs a stopped (PAUSED) workbench back to WAIT_AI when left Gemini is still running and not executing local commands', async () => {
    const adapter = new SyncTestAdapter();
    const host = new SyncTestHostClient();
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();

    // Seed a recovered/interrupted PAUSED checkpoint (e.g. after false drift/send-error or restart)
    // with a stale drift reminder and partial drift prose, NOT executing local commands.
    const interruptedCp: TaskCheckpoint = {
      sessionId: 's-resync-1',
      projectName: 'demo-repo',
      os: 'windows',
      platform: 'gemini',
      binding: {
        tabId: 7,
        documentId: 'doc-old',
        conversationKey: 'conv:conv-sync-1',
        route: '/app/conv-sync-1',
        workspaceId: 'ws-sync',
      },
      mode: 'edit',
      autoSend: true,
      state: 'PAUSED',
      round: 2,
      maxRounds: 0,
      requestId: 'r2',
      waitBaselineCount: 1,
      waitBaselineKey: 'a:0',
      pendingOutboundText: '[格式提醒]\n请补发 ```gcb 代码块',
      pendingNextRound: 3,
      pendingNextRequestId: 'r3',
      pendingApproval: null,
      activeJobId: null,
      operations: [],
      recentSummary: '中断暂停',
      modifiedFiles: [],
      testStatus: 'not_run',
      pauseReason: '发送失败 (SEND_ERROR)：Cannot locate Gemini prompt input box on current page',
      driftPaused: true,
      aiQuestion: null,
      finalSummary: null,
      messages: [
        {
          id: 'm-u-1',
          role: 'user',
          round: 1,
          timestampMs: Date.now() - 2000,
          parts: [{ kind: 'text', text: '检查项目信息' }],
        },
        {
          id: 'm-drift-partial',
          role: 'assistant',
          round: 2,
          timestampMs: Date.now() - 500,
          parts: [{ kind: 'text', text: '不完整的中间文本' }],
          isDriftRecoveryProse: true,
        },
      ],
      logs: [],
      updatedAtMs: Date.now(),
    };
    await store.saveCheckpoint(interruptedCp);

    const runtime = new AgentRuntime(adapter, host, store, { aiPollIntervalMs: 0 });
    await runtime.recover();
    expect(runtime.getCheckpoint()?.state).toBe('PAUSED');

    // Left Gemini is ACTUALLY STILL RUNNING on the bound conversation!
    adapter.currentSnapshot = {
      ...adapter.currentSnapshot,
      documentId: 'doc-sync-1',
      conversationKey: 'conv:conv-sync-1',
      assistantTurnCount: 2,
      assistantMessageKey: 'a:2',
      generating: true,
      thinkingStatus: '正在读取仓库结构',
      text: '正在继续分析...',
      displayProse: '正在继续分析...',
    };

    const synced = await runtime.reconcileWithLivePageSnapshot(adapter.currentSnapshot, {
      platform: 'gemini',
      tabId: 7,
      source: 'dashboard_sync',
    });
    expect(synced).toBe(true);

    const afterSync = runtime.getCheckpoint()!;
    expect(afterSync.state).toBe('WAIT_AI');
    expect(afterSync.binding.documentId).toBe('doc-sync-1');
    expect(afterSync.pendingOutboundText).toBeNull();
    expect(afterSync.driftPaused).toBe(false);
    expect(afterSync.pauseReason).toBeNull();
    expect(afterSync.streamingThought).toBe('正在读取仓库结构');
    expect(afterSync.streamingText).toBe('正在继续分析...');
    // Partial premature drift prose from the false interruption was cleaned up
    expect(afterSync.messages?.some((m) => m.id === 'm-drift-partial')).toBe(false);

    // Now Gemini finishes and emits a real GCB tool call -> Host session rebinds and executes cleanly!
    const callPayload = JSON.stringify({
      v: 1,
      type: 'calls',
      session: 's-resync-1',
      request: 'r2',
      round: 2,
      calls: [{ id: 'c1', name: 'project_info', args: {} }],
    });
    adapter.currentSnapshot = {
      ...adapter.currentSnapshot,
      generating: false,
      thinkingStatus: null,
      text: `已完成分析。\n\`\`\`gcb\n${callPayload}\n\`\`\``,
      displayProse: '已完成分析。',
      gcbCodeBlocks: [callPayload],
    };
    adapter.emit({
      type: 'turn_completed',
      snapshot: adapter.currentSnapshot,
    });

    await vi.waitFor(
      () => {
        expect(host.toolCalls).toContain('project_info');
        expect(runtime.getCheckpoint()?.round).toBe(3);
        expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
      },
      { timeout: 1000, interval: 15 },
    );
    expect(host.bindCount).toBeGreaterThanOrEqual(1);
    runtime.dispose();
  });

  it('ignores premature non-envelope turn_completed when fresh live snapshot shows left Gemini is still generating', async () => {
    const adapter = new SyncTestAdapter();
    const host = new SyncTestHostClient();
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();

    const runtime = new AgentRuntime(adapter, host, store, { aiPollIntervalMs: 0 });
    const cp = await runtime.startTask({
      tabId: 10,
      workspaceId: 'ws-sync',
      userTask: '分析代码',
      mode: 'edit',
      autoSend: true,
    });
    expect(cp.state).toBe('WAIT_AI');

    // Live page is STILL generating, yet a stale/premature `turn_completed` with partial prose arrives
    adapter.currentSnapshot = {
      ...adapter.currentSnapshot,
      assistantTurnCount: 2,
      assistantMessageKey: 'a:2',
      generating: true,
      thinkingStatus: '仍在深度思考',
      text: '先看一眼文件',
      displayProse: '先看一眼文件',
      gcbCodeBlocks: [],
    };
    adapter.emit({
      type: 'turn_completed',
      snapshot: { ...adapter.currentSnapshot, generating: false },
    });

    await new Promise((r) => setTimeout(r, 40));
    expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    expect(runtime.getCheckpoint()?.driftPaused).toBe(false);
    expect(runtime.getCheckpoint()?.pauseReason).toBeNull();
    expect(adapter.sentMessages).toHaveLength(1); // No premature reminder sent

    // Later, real `done` lands cleanly
    const donePayload = JSON.stringify({
      v: 1,
      type: 'done',
      session: cp.sessionId,
      request: 'r1',
      round: 1,
      summary: '分析完成',
    });
    adapter.currentSnapshot = {
      ...adapter.currentSnapshot,
      generating: false,
      thinkingStatus: null,
      text: `分析完成\n\`\`\`gcb\n${donePayload}\n\`\`\``,
      displayProse: '分析完成',
      gcbCodeBlocks: [donePayload],
    };
    adapter.emit({ type: 'turn_completed', snapshot: adapter.currentSnapshot });

    await vi.waitFor(
      () => {
        expect(runtime.getCheckpoint()?.state).toBe('COMPLETED');
      },
      { timeout: 1000, interval: 15 },
    );
    runtime.dispose();
  });

  it('respects guards: never discards real unsubmitted local tool results, explicit user pause/stop, UNKNOWN_OUTCOME, or cross-conversation isolation', async () => {
    const adapter = new SyncTestAdapter();
    const host = new SyncTestHostClient();
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();

    const runtime = new AgentRuntime(adapter, host, store, { aiPollIntervalMs: 0 });
    await runtime.startTask({
      tabId: 10,
      workspaceId: 'ws-sync',
      userTask: '测试保护条件',
      mode: 'edit',
      autoSend: true,
    });

    // 1. Explicit user pause must NOT be overridden while left Gemini is generating
    await runtime.pause();
    expect(runtime.getCheckpoint()?.state).toBe('PAUSED');
    adapter.currentSnapshot.generating = true;
    expect(await runtime.reconcileWithLivePageSnapshot(adapter.currentSnapshot)).toBe(false);
    expect(runtime.getCheckpoint()?.state).toBe('PAUSED');

    // Resume clears explicit pause; explicit user stop must also be respected
    await runtime.resume();
    expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    await runtime.stop();
    expect(runtime.getCheckpoint()?.state).toBe('PAUSED');
    expect(await runtime.reconcileWithLivePageSnapshot(adapter.currentSnapshot)).toBe(false);
    expect(runtime.getCheckpoint()?.state).toBe('PAUSED');

    // 2. Real unsubmitted local tool results in PAUSED must NEVER be discarded when left is generating,
    //    and resume() must park cleanly instead of throwing INVALID_PROTOCOL.
    const toolResultCp: TaskCheckpoint = {
      ...runtime.getCheckpoint()!,
      state: 'PAUSED',
      round: 1,
      requestId: 'r1',
      pendingOutboundText: '以下为本地工具执行结果（GCB/1），请继续：\n```json\n{"v":1,"type":"results"}\n```',
      pendingNextRound: 2,
      pendingNextRequestId: 'r2',
      pauseReason: 'Side Panel 已断开，本轮结果已保存',
      operations: [],
    };
    await store.saveCheckpoint(toolResultCp);
    const runtime2 = new AgentRuntime(adapter, host, store, { aiPollIntervalMs: 0 });
    await runtime2.recover();
    adapter.currentSnapshot.generating = true;
    expect(await runtime2.reconcileWithLivePageSnapshot(adapter.currentSnapshot)).toBe(false);
    expect(runtime2.getCheckpoint()?.pendingOutboundText).toContain('以下为本地工具执行结果');

    await runtime2.resume();
    expect(runtime2.getCheckpoint()?.state).toBe('SEND_RESULT');
    expect(runtime2.getCheckpoint()?.sendingOutbound).toBe(false);
    expect(runtime2.getCheckpoint()?.pendingOutboundText).toContain('以下为本地工具执行结果');
    expect(runtime2.getCheckpoint()?.pauseReason).toContain('正在生成');

    // 3. Cross-conversation mismatch must NOT sync
    const mismatchCp: TaskCheckpoint = {
      ...toolResultCp,
      sessionId: 's-mismatch-1',
      pendingOutboundText: null,
      pendingNextRound: null,
      pendingNextRequestId: null,
      pauseReason: '已从检查点恢复任务状态',
    };
    await store.saveCheckpoint(mismatchCp);
    const runtime3 = new AgentRuntime(adapter, host, store, { aiPollIntervalMs: 0 });
    await runtime3.recover();
    expect(
      await runtime3.reconcileWithLivePageSnapshot({
        ...adapter.currentSnapshot,
        conversationKey: 'conv:different-chat',
        generating: true,
      }),
    ).toBe(false);
    expect(runtime3.getCheckpoint()?.state).toBe('PAUSED');

    // 4. UNKNOWN_OUTCOME operations must NOT auto-sync
    const unknownCp: TaskCheckpoint = {
      ...mismatchCp,
      sessionId: 's-unknown-1',
      operations: [
        {
          operationId: 'op-1',
          callId: 'c1',
          toolName: 'run_command',
          status: 'UNKNOWN',
          summary: 'run_command',
        },
      ],
    };
    await store.saveCheckpoint(unknownCp);
    const runtime4 = new AgentRuntime(adapter, host, store, { aiPollIntervalMs: 0 });
    await runtime4.recover();
    expect(await runtime4.reconcileWithLivePageSnapshot(adapter.currentSnapshot)).toBe(false);
    expect(runtime4.getCheckpoint()?.state).toBe('PAUSED');

    runtime.dispose();
    runtime2.dispose();
    runtime3.dispose();
    runtime4.dispose();
  });

  it('clears transient pauseRequested when UI panel temporarily disconnects and reconnects mid-run', async () => {
    const adapter = new SyncTestAdapter();
    const host = new SyncTestHostClient();
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();

    const runtime = new AgentRuntime(adapter, host, store, { aiPollIntervalMs: 0 });
    const cp = await runtime.startTask({
      tabId: 10,
      workspaceId: 'ws-sync',
      userTask: '测试 UI 重连不误暂停',
      mode: 'edit',
      autoSend: true,
    });
    expect(cp.state).toBe('WAIT_AI');

    // Transient UI disconnect followed by reconnect while Gemini is still thinking
    runtime.setUiPanelConnected(false);
    runtime.setUiPanelConnected(true);

    // When Gemini emits a read-only tool call, loop should continue seamlessly to Round 2 without pausing!
    const callPayload = JSON.stringify({
      v: 1,
      type: 'calls',
      session: cp.sessionId,
      request: 'r1',
      round: 1,
      calls: [{ id: 'c1', name: 'project_info', args: {} }],
    });
    adapter.currentSnapshot = {
      ...adapter.currentSnapshot,
      assistantTurnCount: 2,
      assistantMessageKey: 'a:2',
      generating: false,
      text: `\`\`\`gcb\n${callPayload}\n\`\`\``,
      gcbCodeBlocks: [callPayload],
    };
    adapter.emit({ type: 'turn_completed', snapshot: adapter.currentSnapshot });

    await vi.waitFor(
      () => {
        expect(runtime.getCheckpoint()?.round).toBe(2);
        expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
      },
      { timeout: 1000, interval: 15 },
    );
    expect(runtime.getCheckpoint()?.pauseReason).toBeNull();
    runtime.dispose();
  });

  it('auto-reconciles a PAUSED session via incoming adapter snapshot event and promotes already-submitted pending outbound rounds', async () => {
    const adapter = new SyncTestAdapter();
    const host = new SyncTestHostClient();
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();

    const outboundR2 =
      '以下为本地工具执行结果（GCB/1），请继续：\n[下轮回显标识] v=1 | session="s-auto-evt" | request="r2" | round=2';

    const pausedCp: TaskCheckpoint = {
      sessionId: 's-auto-evt',
      projectName: 'demo-repo',
      os: 'windows',
      platform: 'gemini',
      binding: {
        tabId: 9,
        documentId: 'doc-sync-1',
        conversationKey: 'conv:conv-sync-1',
        route: '/app/conv-sync-1',
        workspaceId: 'ws-sync',
      },
      mode: 'edit',
      autoSend: true,
      state: 'PAUSED',
      round: 1,
      maxRounds: 0,
      requestId: 'r1',
      waitBaselineCount: 1,
      waitBaselineKey: 'a:0',
      pendingOutboundText: outboundR2,
      pendingNextRound: 2,
      pendingNextRequestId: 'r2',
      pendingApproval: null,
      activeJobId: null,
      operations: [],
      recentSummary: '等待确认发送',
      modifiedFiles: [],
      testStatus: 'not_run',
      pauseReason: '发送失败 (SEND_ERROR)',
      aiQuestion: null,
      finalSummary: null,
      messages: [],
      logs: [],
      updatedAtMs: Date.now(),
    };
    await store.saveCheckpoint(pausedCp);

    const runtime = new AgentRuntime(adapter, host, store, { aiPollIntervalMs: 0 });
    await runtime.recover();
    expect(runtime.getCheckpoint()?.state).toBe('PAUSED');

    // Left Gemini already received Round 2 and is actively generating!
    adapter.currentSnapshot = {
      ...adapter.currentSnapshot,
      documentId: 'doc-sync-1',
      conversationKey: 'conv:conv-sync-1',
      generating: true,
      draft: '',
      lastUserText: outboundR2,
      thinkingStatus: '正在生成第 2 轮回复',
      assistantTurnCount: 2,
      assistantMessageKey: 'a:2',
    };
    adapter.emit({ type: 'snapshot', snapshot: adapter.currentSnapshot });

    await vi.waitFor(
      () => {
        const cur = runtime.getCheckpoint();
        expect(cur?.state).toBe('WAIT_AI');
        expect(cur?.round).toBe(2);
        expect(cur?.requestId).toBe('r2');
        expect(cur?.pendingOutboundText).toBeNull();
        expect(cur?.pauseReason).toBeNull();
      },
      { timeout: 1000, interval: 15 },
    );
    runtime.dispose();
  });
});
