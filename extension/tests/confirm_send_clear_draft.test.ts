import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DomGeminiAdapter, sendMessageToGemini } from '../src/adapter';
import { deriveAIStudioConversationKey } from '../src/adapter/aistudio/reader';
import { sendMessageToAIStudio } from '../src/adapter/aistudio/sender';
import { sendMessageToChatGpt } from '../src/adapter/chatgpt/sender';
import { clearComposer, readComposerInputText } from '../src/adapter/common/payload';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  PlatformAdapter,
  SendMessageOptions,
  SendReceipt,
} from '../src/adapter/common/types';
import { AgentRuntime } from '../src/agent/loop';
import { BackgroundActionEnv } from '../src/background/ui-action-env';
import { handleConversationControlUiAction } from '../src/background/ui-actions-control';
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

  async loadCheckpointsForConversation(
    platform: 'gemini' | 'aistudio' | 'chatgpt',
    conversationKey: string,
  ): Promise<TaskCheckpoint[]> {
    return Array.from(this.byId.values()).filter(
      (c) => (c.platform ?? 'gemini') === platform && c.binding.conversationKey === conversationKey,
    );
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
    bindSession: vi.fn(async () => ({
      ok: true,
      projectName: 'demo-app',
    })),
    closeSession: vi.fn(async () => undefined),
    stopJob: vi.fn(async () => undefined),
    listMcpServers: vi.fn(async () => ({ servers: [], tools: [] })),
    onDisconnect: vi.fn(() => () => undefined),
  } as unknown as ToolClient;
}

describe('Confirm send clears existing composer draft before sending', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/app/chat-confirm-clear');
    document.body.innerHTML = '';
  });

  it('ui-actions-control confirmSend passes replaceDraft: true to confirmAndSendPending', async () => {
    const confirmAndSendPending = vi.fn(async () => undefined);
    const assertNoConflictingActiveRun = vi.fn();
    const fakeCp = {
      platform: 'gemini',
      binding: { conversationKey: 'conv:chat-confirm-clear' },
    };
    const fakeSlot = {
      tabId: 42,
      platform: 'gemini' as const,
      runtime: {
        getCheckpoint: () => fakeCp,
        confirmAndSendPending,
        setPreferences: vi.fn(async () => undefined),
      },
    };
    const noop = () => undefined;
    const env = {
      sessionManager: { assertNoConflictingActiveRun },
      recentSessionsDirty: false,
      resolveTabAccount: noop,
      refreshToolbarBadge: noop,
      pullProjectsFromHost: noop,
      syncProjectsWithWorkspaces: noop,
      resolveRuntimeProjectInfo: noop,
      clearDeletedProjectOnSlots: noop,
      probeReady: noop,
      readTabWorkbenchMode: noop,
      ensureInPageWorkbenchOpen: noop,
      resolveModelTabById: noop,
      resolveActiveModelTabAnyPlatform: noop,
      findExistingPlatformTab: noop,
      findOrCreatePlatformTab: noop,
      recordClientFocus: noop,
      resolveSenderTargetTab: noop,
      resolveControlSlot: vi.fn(async () => ({
        slot: fakeSlot,
        target: { tabId: 42, platform: 'gemini' as const },
      })),
      hasPersistedWorkbenchConversation: noop,
      syncTabConversationHistory: noop,
      refreshHostConnection: noop,
      buildDashboardState: noop,
      broadcastDashboardState: noop,
    } as unknown as BackgroundActionEnv;

    const sendResponse = vi.fn();
    const stateFor = vi.fn(async () => ({ hostConnected: true }) as never);

    const handled = await handleConversationControlUiAction(env, {
      msg: { channel: 'gcb:ui-action', action: 'confirmSend' },
      sender: {} as chrome.runtime.MessageSender,
      sendResponse,
      senderHostTab: null,
      isEmbedded: true,
      isStandaloneWorkbench: false,
      isSidePanel: false,
      stateFor,
    });

    expect(handled).toBe(true);
    expect(assertNoConflictingActiveRun).toHaveBeenCalledWith('gemini', 'conv:chat-confirm-clear', 42);
    expect(confirmAndSendPending).toHaveBeenCalledWith({
      allowDocumentRebind: true,
      tabId: 42,
      replaceDraft: true,
    });
    expect(env.recentSessionsDirty).toBe(true);
    expect(sendResponse).toHaveBeenCalledWith({ ok: true, state: { hostConnected: true } });
  });

  it('sendMessageToGemini clears multi-paragraph leftover draft before writing and sending when replaceDraft is true', async () => {
    document.body.innerHTML = `
      <main>
        <div id="conversation">
          <user-query data-message-id="u-1">继续</user-query>
          <model-response data-message-id="a-1">查看目录结构。</model-response>
        </div>
        <input-area-v2>
          <uploader-file-preview>img-preview</uploader-file-preview>
          <rich-textarea>
            <div id="ql" class="ql-editor" contenteditable="true" role="textbox">
              <p>[{"id":"c1","name":"read_files","args":{"files":[{"path":"..."}]}}]</p>
              <p>\`\`\`</p>
              <p>完成示例: {"v":1,"type":"done","session":"s-old","request":"r2","round":2}</p>
            </div>
          </rich-textarea>
          <button id="send-btn" class="send-button" aria-label="Send message">Send</button>
        </input-area-v2>
      </main>
    `;

    const input = document.getElementById('ql')!;
    const sendBtn = document.getElementById('send-btn') as HTMLButtonElement;
    const preview = document.querySelector('uploader-file-preview')!;

    const observedInputEvents: Array<{ inputType: string; textAtEvent: string }> = [];
    input.addEventListener('input', (ev) => {
      observedInputEvents.push({
        inputType: (ev as InputEvent).inputType ?? '',
        textAtEvent: readComposerInputText(input),
      });
    });

    let submittedText = '';
    sendBtn.addEventListener('click', () => {
      submittedText = readComposerInputText(input);
      const u = document.createElement('user-query');
      u.setAttribute('data-message-id', 'u-2');
      u.textContent = submittedText;
      document.getElementById('conversation')!.appendChild(u);
      input.replaceChildren();
    });

    const newPayload =
      '```gcb-results\n{"v":1,"type":"results","session":"s-old","request":"r3","round":3,"results":[]}\n```';

    // Automatic send (replaceDraft omitted) must still protect the existing draft
    const autoReceipt = await sendMessageToGemini(
      document,
      newPayload,
      { documentId: 'doc-1', conversationKey: 'conv:chat-confirm-clear' },
      {
        documentId: 'doc-1',
        getHref: () => window.location.href,
        pollIntervalMs: 15,
        clickConfirmTimeoutMs: 60,
        sendWaitTimeoutMs: 500,
      },
    );
    expect(autoReceipt.ok).toBe(false);
    expect(autoReceipt.error?.code).toBe('USER_REJECTED');
    expect(readComposerInputText(input)).toContain('完成示例');

    // Explicit confirm send (replaceDraft: true) must clear the input box FIRST, then insert & send
    const confirmReceipt = await sendMessageToGemini(
      document,
      newPayload,
      { documentId: 'doc-1', conversationKey: 'conv:chat-confirm-clear' },
      {
        documentId: 'doc-1',
        getHref: () => window.location.href,
        replaceDraft: true,
        pollIntervalMs: 15,
        clickConfirmTimeoutMs: 60,
        sendWaitTimeoutMs: 500,
      },
    );

    expect(confirmReceipt.ok).toBe(true);
    expect(submittedText).toBe(newPayload);
    expect(submittedText).not.toContain('完成示例');
    // Verify the composer was explicitly cleared (empty text) before the new payload was inserted
    const clearIdx = observedInputEvents.findIndex(
      (e) => e.inputType === 'deleteContentBackward' && e.textAtEvent === '',
    );
    const insertIdx = observedInputEvents.findIndex((e) => e.textAtEvent === newPayload);
    expect(clearIdx).toBeGreaterThanOrEqual(0);
    expect(insertIdx).toBeGreaterThan(clearIdx);
    // Uploaded image preview outside the text editor stays intact
    expect(document.querySelector('uploader-file-preview')).toBe(preview);
  });

  it('AgentRuntime clears Gemini draft on confirmAndSendPending({ replaceDraft: true }) after USER_REJECTED pause', async () => {
    document.body.innerHTML = `
      <main>
        <div id="conversation">
          <user-query data-message-id="u-1">初始任务</user-query>
          <model-response data-message-id="a-1">收到</model-response>
        </div>
        <input-area-v2>
          <rich-textarea>
            <div id="ql" class="ql-editor" contenteditable="true" role="textbox">
              <p>残留的旧草稿内容</p>
            </div>
          </rich-textarea>
          <button id="send-btn" class="send-button" aria-label="Send message">Send</button>
        </input-area-v2>
      </main>
    `;

    const input = document.getElementById('ql')!;
    const sendBtn = document.getElementById('send-btn') as HTMLButtonElement;
    const sentMessages: string[] = [];
    sendBtn.addEventListener('click', () => {
      const val = readComposerInputText(input);
      if (!val) return;
      sentMessages.push(val);
      const u = document.createElement('user-query');
      u.setAttribute('data-message-id', `u-${sentMessages.length + 1}`);
      u.textContent = val;
      document.getElementById('conversation')!.appendChild(u);
      input.replaceChildren();
    });

    const adapter = new DomGeminiAdapter({
      doc: document,
      win: window,
      documentId: 'doc-rt-1',
    });
    const store = new MemoryCheckpointStore();
    const pendingPayload =
      '```gcb-results\n{"v":1,"type":"results","session":"s-clear-1","request":"r3","round":3,"results":[]}\n```';

    await store.saveCheckpoint({
      sessionId: 's-clear-1',
      projectName: 'demo-app',
      os: 'windows',
      platform: 'gemini',
      binding: {
        tabId: 1,
        documentId: 'doc-rt-1',
        conversationKey: 'conv:chat-confirm-clear',
        route: '/app/chat-confirm-clear',
        workspaceId: 'ws-1',
      },
      mode: 'agent',
      autoSend: true,
      state: 'SEND_RESULT',
      round: 2,
      maxRounds: 50,
      requestId: 'r2',
      pendingOutboundText: pendingPayload,
      pendingNextRequestId: 'r3',
      pendingNextRound: 3,
      pendingApproval: null,
      activeJobId: null,
      operations: [],
      recentSummary: '已探索 2 项',
      modifiedFiles: [],
      testStatus: 'not_run',
      pauseReason: null,
      aiQuestion: null,
      finalSummary: null,
      logs: [],
      waitBaselineCount: 1,
      waitBaselineKey: 'a:1',
      updatedAtMs: Date.now(),
    });

    const runtime = new AgentRuntime(adapter, createFakeHost(), store, {
      aiPollIntervalMs: 5000,
      aiTimeoutMs: 60000,
    });
    await runtime.recover();

    // 1. Auto-send without replaceDraft pauses with USER_REJECTED and leaves draft untouched
    await runtime.confirmAndSendPending();
    expect(runtime.getCheckpoint()?.state).toBe('PAUSED');
    expect(runtime.getCheckpoint()?.pauseReason).toContain('USER_REJECTED');
    expect(runtime.getCheckpoint()?.pendingOutboundText).toBe(pendingPayload);
    expect(sentMessages).toHaveLength(0);
    expect(readComposerInputText(input)).toBe('残留的旧草稿内容');

    // 2. User clicks "确认发送到 Gemini →" (replaceDraft: true) -> clears input box and sends!
    await runtime.confirmAndSendPending({
      allowDocumentRebind: true,
      tabId: 1,
      replaceDraft: true,
    });
    expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    expect(runtime.getCheckpoint()?.round).toBe(3);
    expect(runtime.getCheckpoint()?.pendingOutboundText).toBeNull();
    expect(sentMessages).toEqual([pendingPayload]);
    expect(readComposerInputText(input)).toBe('');
    runtime.dispose();
  });

  it('confirmAndSendPending({ replaceDraft: true }) still avoids duplicate send if user already manually submitted the exact payload', async () => {
    const pendingPayload =
      '```gcb-results\n{"v":1,"type":"results","session":"s-dedup","request":"r3","round":3,"results":[],"next":{"request":"r4","round":4}}\n```';
    const snap: ConversationSnapshot = {
      route: '/app/chat-confirm-clear',
      conversationKey: 'conv:chat-confirm-clear',
      documentId: 'doc-dedup',
      generating: false,
      userTurnCount: 2,
      userMessageKey: 'u:2',
      lastUserText: pendingPayload,
      assistantTurnCount: 1,
      assistantMessageKey: 'a:1',
      text: '上一轮回复',
      gcbCodeBlocks: [],
      draft: '',
      platformBlocked: false,
      error: null,
    };

    const sendSpy = vi.fn(
      async (
        _text: string,
        _expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
        _options?: SendMessageOptions,
      ): Promise<SendReceipt> => ({
        ok: true,
        submittedAtMs: Date.now(),
        userMessageKey: 'u:3',
        assistantBaselineKey: 'a:1',
        assistantBaselineCount: 1,
      }),
    );

    const fakeAdapter: PlatformAdapter = {
      snapshot: vi.fn(async () => structuredClone(snap)),
      send: sendSpy,
      stopGeneration: vi.fn(async () => undefined),
      observe: (_cb: (event: AdapterEvent) => void) => () => undefined,
      markTurnBaseline: vi.fn(),
    };

    const store = new MemoryCheckpointStore();
    await store.saveCheckpoint({
      sessionId: 's-dedup',
      projectName: 'demo-app',
      os: 'windows',
      platform: 'gemini',
      binding: {
        tabId: 10,
        documentId: 'doc-dedup',
        conversationKey: 'conv:chat-confirm-clear',
        route: '/app/chat-confirm-clear',
        workspaceId: 'ws-1',
      },
      mode: 'agent',
      autoSend: false,
      state: 'PAUSED',
      round: 3,
      maxRounds: 50,
      requestId: 'r3',
      pendingOutboundText: pendingPayload,
      pendingNextRequestId: 'r4',
      pendingNextRound: 4,
      pendingApproval: null,
      activeJobId: null,
      operations: [],
      recentSummary: '',
      modifiedFiles: [],
      testStatus: 'not_run',
      pauseReason: '待人工确认发送',
      aiQuestion: null,
      finalSummary: null,
      logs: [],
      waitBaselineCount: 1,
      waitBaselineKey: 'a:1',
      updatedAtMs: Date.now(),
    });

    const runtime = new AgentRuntime(fakeAdapter, createFakeHost(), store, {
      aiPollIntervalMs: 5000,
      aiTimeoutMs: 60000,
    });
    await runtime.recover();

    await runtime.confirmAndSendPending({
      allowDocumentRebind: true,
      tabId: 10,
      replaceDraft: true,
    });

    expect(sendSpy).not.toHaveBeenCalled();
    expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    expect(runtime.getCheckpoint()?.round).toBe(4);
    expect(runtime.getCheckpoint()?.pendingOutboundText).toBeNull();
    runtime.dispose();
  });

  it('clearComposer clears textarea and contenteditable cleanly, and AI Studio / ChatGPT senders clear existing drafts when replaceDraft is true', async () => {
    // 1. Textarea clearing (AI Studio)
    window.history.replaceState({}, '', '/prompts/abc123');
    document.body.innerHTML = `
      <main>
        <ms-prompt-box>
          <textarea aria-label="Enter a prompt">AI Studio old draft</textarea>
        </ms-prompt-box>
        <button aria-label="Run">Run</button>
      </main>
    `;
    const ta = document.querySelector('textarea')!;
    const runBtn = document.querySelector('button')!;
    let aiStudioSent = '';
    runBtn.addEventListener('click', () => {
      aiStudioSent = ta.value;
      ta.value = '';
    });

    const aiConvKey = deriveAIStudioConversationKey('/prompts/abc123');
    const aiRejected = await sendMessageToAIStudio(
      document,
      'fresh ai studio payload',
      { documentId: 'doc-ais', conversationKey: aiConvKey },
      { documentId: 'doc-ais', getHref: () => 'https://aistudio.google.com/prompts/abc123' },
    );
    expect(aiRejected.receipt.ok).toBe(false);
    expect(aiRejected.receipt.error?.code).toBe('USER_REJECTED');

    const aiAccepted = await sendMessageToAIStudio(
      document,
      'fresh ai studio payload',
      { documentId: 'doc-ais', conversationKey: aiConvKey },
      {
        documentId: 'doc-ais',
        getHref: () => 'https://aistudio.google.com/prompts/abc123',
        replaceDraft: true,
      },
    );
    expect(aiAccepted.receipt.ok).toBe(true);
    expect(aiStudioSent).toBe('fresh ai studio payload');

    // 2. Contenteditable clearing (ChatGPT ProseMirror)
    document.body.innerHTML = `
      <main>
        <form>
          <div id="prompt-textarea" class="ProseMirror" contenteditable="true"><p>ChatGPT old draft</p></div>
          <button type="button" data-testid="send-button" aria-label="Send prompt">Send</button>
        </form>
      </main>
    `;
    const cgptBox = document.getElementById('prompt-textarea')!;
    const cgptSend = document.querySelector<HTMLButtonElement>('[data-testid="send-button"]')!;
    let cgptSent = '';
    cgptSend.addEventListener('click', () => {
      cgptSent = readComposerInputText(cgptBox);
      cgptBox.innerHTML = '<p><br></p>';
    });

    const cgptRejected = await sendMessageToChatGpt(
      document,
      'fresh chatgpt payload',
      { documentId: 'doc-cgpt', conversationKey: 'chatgpt:c:conv-1' },
      { documentId: 'doc-cgpt', getHref: () => 'https://chatgpt.com/c/conv-1' },
    );
    expect(cgptRejected.receipt.ok).toBe(false);
    expect(cgptRejected.receipt.error?.code).toBe('USER_REJECTED');

    const cgptAccepted = await sendMessageToChatGpt(
      document,
      'fresh chatgpt payload',
      { documentId: 'doc-cgpt', conversationKey: 'chatgpt:c:conv-1' },
      {
        documentId: 'doc-cgpt',
        getHref: () => 'https://chatgpt.com/c/conv-1',
        replaceDraft: true,
      },
    );
    expect(cgptAccepted.receipt.ok).toBe(true);
    expect(cgptSent).toBe('fresh chatgpt payload');

    // 3. Direct clearComposer check
    const ce = document.createElement('div');
    ce.setAttribute('contenteditable', 'true');
    ce.innerHTML = '<p>line 1</p><p>line 2</p>';
    document.body.appendChild(ce);
    clearComposer(document, ce);
    expect(readComposerInputText(ce)).toBe('');
  });
});
