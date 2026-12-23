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
import { ToolClient } from '../src/native/client';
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
});
