import { describe, expect, it, vi } from 'vitest';
import { DomGeminiAdapter, sendMessageToGemini } from '../src/adapter';
import {
  buildUpdatedPromptText,
  bumpGcbRerunTag,
  editUserTurnInPage,
  parseGcbPromptIdentity,
} from '../src/adapter/common/turn-editor';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  ConversationTranscript,
  EditUserTurnParams,
  EditUserTurnResult,
  PlatformAdapter,
  SendMessageOptions,
  SendReceipt,
  SyncComposerImagesParams,
} from '../src/adapter/common/types';
import { AgentRuntime } from '../src/agent/loop';
import { ToolClient } from '../src/native/client';
import { buildInitialTaskPrompt } from '../src/protocol/prompt';
import { classifyDomUserTurn } from '../src/storage/history-sync';
import { CheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';
import {
  IMAGE_ONLY_FALLBACK_PROMPT,
  mountWorkbenchComposerImages,
} from '../src/workbench/composer-images';
import { mountWorkbenchMessageEditor } from '../src/workbench/message-editor-ui';
import { mountWorkbenchModelPicker } from '../src/workbench/model-picker-ui';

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
    platform: 'gemini' | 'aistudio',
    conversationKey: string,
  ): Promise<TaskCheckpoint[]> {
    return Array.from(this.byId.values())
      .filter(
        (c) =>
          (c.platform ?? 'gemini') === platform &&
          c.binding.conversationKey === conversationKey,
      )
      .map((c) => structuredClone(c));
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

class FakeEditableAdapter implements PlatformAdapter {
  snap: ConversationSnapshot;
  transcript: ConversationTranscript;
  private listeners = new Set<(event: AdapterEvent) => void>();
  readonly sentCalls: Array<{
    text: string;
    expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>;
    options?: SendMessageOptions;
  }> = [];
  readonly editCalls: EditUserTurnParams[] = [];
  readonly syncImageCalls: SyncComposerImagesParams[] = [];
  stopCount = 0;
  editHandler: (params: EditUserTurnParams) => Promise<EditUserTurnResult> = async () => ({
    method: 'not-found',
    reason: 'no edit button',
  });
  sendHandler?: (
    text: string,
    expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
    options?: SendMessageOptions,
  ) => Promise<SendReceipt>;

  constructor(initial: Partial<ConversationSnapshot> = {}) {
    this.snap = {
      route: '/app',
      conversationKey: 'conv:new',
      assistantMessageKey: null,
      userMessageKey: null,
      assistantTurnCount: 0,
      userTurnCount: 0,
      text: '',
      gcbCodeBlocks: [],
      generating: false,
      draft: '',
      composerReady: true,
      lastUserText: '',
      error: null,
      platformBlocked: false,
      documentId: 'doc-1',
      ...initial,
    };
    this.transcript = {
      route: this.snap.route,
      conversationKey: this.snap.conversationKey,
      documentId: this.snap.documentId,
      generating: false,
      turns: [],
    };
  }

  async snapshot(): Promise<ConversationSnapshot> {
    return structuredClone(this.snap);
  }

  async readTranscript(): Promise<ConversationTranscript> {
    return structuredClone(this.transcript);
  }

  async send(
    text: string,
    expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>,
    options?: SendMessageOptions,
  ): Promise<SendReceipt> {
    this.sentCalls.push({ text, expected, options });
    if (this.sendHandler) {
      return this.sendHandler(text, expected, options);
    }
    if (this.snap.draft.length > 0 && !options?.replaceDraft && this.snap.draft !== text) {
      return {
        ok: false,
        submittedAtMs: Date.now(),
        userMessageKey: this.snap.userMessageKey,
        assistantBaselineKey: this.snap.assistantMessageKey,
        assistantBaselineCount: this.snap.assistantTurnCount,
        error: { code: 'USER_REJECTED', message: 'Input box contains an unsent user draft' },
      };
    }
    this.snap.draft = '';
    this.snap.userTurnCount += 1;
    this.snap.userMessageKey = `u-${this.snap.userTurnCount - 1}`;
    this.snap.lastUserText = text;
    return {
      ok: true,
      submittedAtMs: Date.now(),
      userMessageKey: this.snap.userMessageKey,
      assistantBaselineKey: this.snap.assistantMessageKey,
      assistantBaselineCount: this.snap.assistantTurnCount,
    };
  }

  async editUserTurn(params: EditUserTurnParams): Promise<EditUserTurnResult> {
    this.editCalls.push(params);
    return this.editHandler(params);
  }

  async syncComposerImages(params: SyncComposerImagesParams): Promise<void> {
    this.syncImageCalls.push(params);
  }

  async stopGeneration(): Promise<void> {
    this.stopCount += 1;
    this.snap.generating = false;
  }

  markTurnBaseline(): void {}

  observe(listener: (event: AdapterEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emitEvent(event: AdapterEvent): void {
    for (const cb of this.listeners) {
      cb(event);
    }
  }
}

describe('edit-and-rerun flow (turn-editor, sender, adapter, runtime, workbench UI)', () => {
  it('replaces only the prompt section after [用户需求] without corrupting header words, and preserves [用户追问] trailer', () => {
    const initial = buildInitialTaskPrompt({
      session: 's-old',
      request: 'r1',
      round: 1,
      projectName: 'demo',
      os: 'windows',
      userTask: 'search',
    });
    const updatedInit = buildUpdatedPromptText(initial, 'search', '优化 header 高度', {
      targetSessionId: 's-new',
    });
    // System header tool signature `- search(...)` must stay untouched!
    expect(updatedInit).toContain('- search({query? | queries?:');
    expect(updatedInit).toContain('[用户需求]\n优化 header 高度');
    expect(updatedInit).toContain('session="s-new"');
    expect(updatedInit).toContain('"session":"s-new"');
    expect(updatedInit).not.toContain('s-old');
    expect(parseGcbPromptIdentity(updatedInit)).toEqual({
      sessionId: 's-new',
      requestId: 'r1',
      round: 1,
    });

    const followup = [
      '[用户追问 · 请在当前会话上下文基础上继续]',
      '修复 `header` 样式\n- 高度小一点',
      '',
      '[本轮标识] v=1 | session="s-abc" | request="r5" | round=5',
      '请继续在回复末尾输出一个独立完整的 ```gcb 代码块（calls / ask / done）并严格回显本轮标识。',
    ].join('\n');
    const updatedFollowup = buildUpdatedPromptText(
      followup,
      '修复 header 样式高度小一点', // rendered markdown textContent mismatch!
      '把按钮改扁一点',
    );
    expect(updatedFollowup).toContain('[用户追问 · 请在当前会话上下文基础上继续]\n把按钮改扁一点');
    expect(updatedFollowup).toContain('[本轮标识] v=1 | session="s-abc" | request="r5" | round=5');
    expect(updatedFollowup).toContain('请继续在回复末尾输出一个独立完整的');
  });

  it('matches duplicate user turns by userTurnIndex, supports hover-hidden edit button, and excludes model-response & sibling turns', async () => {
    document.body.innerHTML = '';

    // Turn 0 container: user-query "继续" (NO edit button) + model-response WITH an Edit button (must be ignored!)
    const c0 = document.createElement('div');
    c0.className = 'conversation-container';
    const u0 = document.createElement('user-query');
    u0.setAttribute('data-message-id', 'u-0');
    u0.textContent = '继续';
    const m0 = document.createElement('model-response');
    m0.setAttribute('data-message-id', 'm-0');
    m0.textContent = '第一轮回答';
    const modelEditBtn = document.createElement('button');
    modelEditBtn.setAttribute('aria-label', 'Edit in Canvas');
    const modelEditClicked = vi.fn();
    modelEditBtn.addEventListener('click', modelEditClicked);
    m0.appendChild(modelEditBtn);
    c0.append(u0, m0);

    // Turn 1 container: user-query "继续" WITH hover-hidden (opacity: 0) Edit button
    const c1 = document.createElement('div');
    c1.className = 'conversation-container';
    const u1 = document.createElement('user-query');
    u1.setAttribute('data-message-id', 'u-1');
    const u1Text = document.createElement('div');
    u1Text.textContent =
      '[用户追问 · 请在当前会话上下文基础上继续]\n继续\n\n[本轮标识] v=1 | session="s-1" | request="r2" | round=2';
    const u1EditBtn = document.createElement('button');
    u1EditBtn.className = 'edit-button';
    u1EditBtn.setAttribute('aria-label', 'Edit prompt');
    u1EditBtn.style.opacity = '0';
    u1.append(u1Text, u1EditBtn);
    const m1 = document.createElement('model-response');
    m1.setAttribute('data-message-id', 'm-1');
    m1.textContent = '第二轮旧回答';
    c1.append(u1, m1);

    document.body.append(c0, c1);

    // Trying to edit turn 0 must NOT click model-response's Edit button or turn 1's Edit button
    const res0 = await editUserTurnInPage(
      document,
      'gemini',
      { originalText: '继续', newText: '修改第一轮', userTurnIndex: 0 },
      'https://gemini.google.com/app/thread123',
    );
    expect(res0.method).toBe('not-found');
    expect(res0.reason).toContain('未提供');
    expect(modelEditClicked).not.toHaveBeenCalled();

    // Editing turn 1 ("继续", index 1) finds opacity:0 edit button, edits in place, returns baseline=1 & stale signature
    let submitted = '';
    u1EditBtn.addEventListener('click', () => {
      const ta = document.createElement('textarea');
      ta.value = u1Text.textContent ?? '';
      const cancelBtn = document.createElement('button');
      cancelBtn.textContent = 'Cancel';
      const updateBtn = document.createElement('button');
      updateBtn.textContent = 'Update';
      updateBtn.addEventListener('click', () => {
        submitted = ta.value;
        u1Text.textContent = ta.value;
        ta.remove();
        updateBtn.remove();
        cancelBtn.remove();
      });
      u1.append(ta, cancelBtn, updateBtn);
    });

    const res1 = await editUserTurnInPage(
      document,
      'gemini',
      { originalText: '继续', newText: '改用 Tailwind 实现', userTurnIndex: 1 },
      'https://gemini.google.com/app/thread123',
    );
    expect(res1.method).toBe('native-edit');
    expect(res1.baselineAssistantCount).toBe(1);
    expect(res1.baselineAssistantKey).toBe('a:m-0');
    expect(res1.replacedAssistantSignature).toBe('conv:thread123|2|a:m-1|第二轮旧回答');
    expect(res1.gcbIdentity).toEqual({ sessionId: 's-1', requestId: 'r2', round: 2 });
    expect(submitted).toContain('改用 Tailwind 实现');
    expect(submitted).toContain('request="r2" | round=2');
  });

  it('never leaks edit-button lookup across sibling user-query elements without conversation-container wrapper', async () => {
    document.body.innerHTML = '';
    const history = document.createElement('div');
    const u0 = document.createElement('user-query');
    u0.textContent = '第一个需求';
    const internalTool = document.createElement('user-query');
    internalTool.textContent = '以下为本地工具执行结果（GCB/1 数据信封）：{"type":"results"}';
    const internalEdit = document.createElement('button');
    internalEdit.setAttribute('aria-label', 'Edit text');
    const clickedInternal = vi.fn();
    internalEdit.addEventListener('click', clickedInternal);
    internalTool.appendChild(internalEdit);
    history.append(u0, internalTool);
    document.body.appendChild(history);

    const res = await editUserTurnInPage(document, 'gemini', {
      originalText: '第一个需求',
      newText: '修正后的需求',
      userTurnIndex: 0,
    });
    expect(res.method).toBe('not-found');
    expect(clickedInternal).not.toHaveBeenCalled();
  });

  it('cancels the inline editor cleanly when Update stays disabled for unchanged text', async () => {
    document.body.innerHTML = '';
    const u0 = document.createElement('user-query');
    u0.textContent = '原始需求';
    const editBtn = document.createElement('button');
    editBtn.setAttribute('aria-label', 'Edit prompt');
    u0.appendChild(editBtn);
    document.body.appendChild(u0);

    let cancelled = false;
    editBtn.addEventListener('click', () => {
      const ta = document.createElement('textarea');
      ta.value = '原始需求';
      const cancelBtn = document.createElement('button');
      cancelBtn.textContent = '取消';
      cancelBtn.addEventListener('click', () => {
        cancelled = true;
        ta.remove();
        cancelBtn.remove();
        updateBtn.remove();
      });
      const updateBtn = document.createElement('button');
      updateBtn.textContent = '更新';
      updateBtn.disabled = true;
      u0.append(ta, cancelBtn, updateBtn);
    });

    const res = await editUserTurnInPage(document, 'gemini', {
      originalText: '原始需求',
      newText: '原始需求',
      userTurnIndex: 0,
    });
    expect(res.method).toBe('not-found');
    expect(res.reason).toContain('未修改');
    expect(cancelled).toBe(true);
    expect(u0.querySelector('textarea')).toBeNull();
  });

  it('allows sendMessageToGemini to overwrite existing composer draft only when replaceDraft is true while keeping uploaded images', async () => {
    document.body.innerHTML = '';
    const area = document.createElement('input-area-v2');
    const preview = document.createElement('uploader-file-preview');
    preview.textContent = 'img-chip';
    const rich = document.createElement('rich-textarea');
    const input = document.createElement('div');
    input.setAttribute('contenteditable', 'true');
    input.setAttribute('role', 'textbox');
    input.textContent = 'old unsent draft prompt';
    rich.appendChild(input);

    let sentText = '';
    const sendBtn = document.createElement('button');
    sendBtn.className = 'send-button';
    sendBtn.addEventListener('click', () => {
      sentText = input.textContent ?? '';
      input.textContent = '';
    });
    area.append(preview, rich, sendBtn);
    document.body.appendChild(area);

    // Without replaceDraft -> USER_REJECTED
    const rejected = await sendMessageToGemini(
      document,
      'updated prompt text',
      { documentId: 'doc-1', conversationKey: 'conv:new' },
      { documentId: 'doc-1', getHref: () => 'https://gemini.google.com/app' },
    );
    expect(rejected.ok).toBe(false);
    expect(rejected.error?.code).toBe('USER_REJECTED');

    // With replaceDraft: true -> replaces text, keeps image preview intact, submits cleanly
    const accepted = await sendMessageToGemini(
      document,
      'updated prompt text',
      { documentId: 'doc-1', conversationKey: 'conv:new' },
      { documentId: 'doc-1', getHref: () => 'https://gemini.google.com/app', replaceDraft: true },
    );
    expect(accepted.ok).toBe(true);
    expect(sentText).toBe('updated prompt text');
    expect(area.querySelector('uploader-file-preview')).toBe(preview);
  });

  it('replaces unsent composer draft and collapses duplicate unsent cards instead of adding another card', async () => {
    const adapter = new FakeEditableAdapter({
      conversationKey: 'conv:new',
      documentId: 'doc-1',
      userTurnCount: 0,
      assistantTurnCount: 0,
      draft: buildInitialTaskPrompt({
        session: 's-dup',
        request: 'r1',
        round: 1,
        projectName: 'demo-app',
        os: 'windows',
        userTask: 'header条的高度小一点，按钮扁一点！优化一下',
      }),
    });
    const store = new MemoryCheckpointStore();
    const host = createFakeHost();
    const runtime = new AgentRuntime(adapter, host, store);

    // Seed checkpoint matching the user's screenshot: 5 duplicate unsent cards + paused on USER_REJECTED
    const dupMessages = Array.from({ length: 5 }, (_, i) => ({
      id: `msg-u-${i + 1}`,
      role: 'user' as const,
      round: i + 1,
      timestampMs: 1700000000000 + i * 1000,
      parts: [{ kind: 'text' as const, text: 'header条的高度小一点，按钮扁一点！优化一下' }],
    }));
    await store.saveCheckpoint({
      sessionId: 's-dup',
      projectName: 'demo-app',
      os: 'windows',
      platform: 'gemini',
      binding: {
        tabId: 1,
        documentId: 'doc-1',
        conversationKey: 'conv:new',
        route: '/app',
        workspaceId: 'ws-1',
      },
      mode: 'agent',
      autoSend: true,
      state: 'PAUSED',
      round: 5,
      maxRounds: 50,
      requestId: 'r5',
      pendingOutboundText: '[用户追问] ...',
      pendingNextRequestId: 'r5',
      pendingNextRound: 5,
      pendingApproval: null,
      activeJobId: null,
      operations: [],
      recentSummary: '',
      modifiedFiles: [],
      testStatus: 'not_run',
      pauseReason: '发送失败 (USER_REJECTED)：Input box contains an unsent user draft',
      aiQuestion: null,
      finalSummary: null,
      logs: [],
      messages: dupMessages,
      updatedAtMs: Date.now(),
    });
    await runtime.recover();

    const result = await runtime.editAndRerunMessage({
      originalText: 'header条的高度小一点，按钮扁一点！优化一下',
      newText: 'header条的高度再小一点，按钮更扁一点！',
      userTurnIndex: 1,
      messageId: 'msg-u-2',
    });

    expect(result.method).toBe('composer-draft');
    expect(result.checkpoint.state).toBe('WAIT_AI');
    expect(result.checkpoint.round).toBe(1);
    expect(result.checkpoint.requestId).toBe('r1');
    expect(result.checkpoint.messages).toHaveLength(1);
    expect(result.checkpoint.messages![0]!.parts).toEqual([
      { kind: 'text', text: 'header条的高度再小一点，按钮更扁一点！' },
    ]);
    expect(adapter.sentCalls).toHaveLength(1);
    expect(adapter.sentCalls[0]!.options).toEqual({ replaceDraft: true });
    expect(adapter.sentCalls[0]!.text).toContain('[用户需求]\nheader条的高度再小一点，按钮更扁一点！');
    expect(adapter.sentCalls[0]!.text).toContain('session="s-dup" | request="r1" | round=1');
    expect(adapter.editCalls).toHaveLength(0);
    runtime.dispose();
  });

  it('collapses duplicate unsent follow-up cards after a sent turn while keeping earlier history intact', async () => {
    const adapter = new FakeEditableAdapter({
      route: '/app/chat99',
      conversationKey: 'conv:chat99',
      documentId: 'doc-99',
      userTurnCount: 1,
      assistantTurnCount: 1,
      assistantMessageKey: 'a:m-0',
      text: '第一轮已完成',
      draft:
        '[用户追问 · 请在当前会话上下文基础上继续]\n继续\n\n[本轮标识] v=1 | session="s-99" | request="r2" | round=2',
    });
    adapter.transcript = {
      route: '/app/chat99',
      conversationKey: 'conv:chat99',
      documentId: 'doc-99',
      generating: false,
      turns: [
        { role: 'user', index: 0, messageKey: 'u:0', rawText: '继续', extractedUserPrompt: '继续', isInternalGcbEnvelope: false },
        { role: 'assistant', index: 0, messageKey: 'a:m-0', rawText: '第一轮已完成', displayProse: '第一轮已完成', gcbCodeBlocks: [] },
      ],
    };
    const store = new MemoryCheckpointStore();
    await store.saveCheckpoint({
      sessionId: 's-99',
      projectName: 'demo-app',
      os: 'windows',
      platform: 'gemini',
      binding: { tabId: 1, documentId: 'doc-99', conversationKey: 'conv:chat99', route: '/app/chat99', workspaceId: 'ws-1' },
      mode: 'agent',
      autoSend: true,
      state: 'PAUSED',
      round: 3,
      maxRounds: 50,
      requestId: 'r3',
      pendingOutboundText: '[用户追问] ...',
      pendingNextRequestId: 'r3',
      pendingNextRound: 3,
      pendingApproval: null,
      activeJobId: null,
      operations: [],
      recentSummary: '',
      modifiedFiles: [],
      testStatus: 'not_run',
      pauseReason: 'USER_REJECTED',
      aiQuestion: null,
      finalSummary: null,
      logs: [],
      messages: [
        { id: 'u1', role: 'user', round: 1, timestampMs: 1, domMessageKey: 'u:0', parts: [{ kind: 'text', text: '继续' }] },
        { id: 'a1', role: 'assistant', round: 1, timestampMs: 2, domMessageKey: 'a:m-0', parts: [{ kind: 'text', text: '第一轮已完成' }] },
        { id: 'u2', role: 'user', round: 2, timestampMs: 3, parts: [{ kind: 'text', text: '继续' }] },
        { id: 'u3', role: 'user', round: 3, timestampMs: 4, parts: [{ kind: 'text', text: '继续' }] },
      ],
      updatedAtMs: 5,
    });
    const runtime = new AgentRuntime(adapter, createFakeHost(), store);
    await runtime.recover();

    // Even though text "继续" matches u1 in DOM, editing u2 (index 1) must recognize it is unsent
    // and NOT overwrite sent u1!
    const res = await runtime.editAndRerunMessage({
      originalText: '继续',
      newText: '把按钮高度改成 28px',
      userTurnIndex: 1,
      messageId: 'u2',
    });
    expect(res.method).toBe('composer-draft');
    expect(res.checkpoint.state).toBe('WAIT_AI');
    expect(res.checkpoint.round).toBe(2);
    expect(res.checkpoint.requestId).toBe('r2');
    expect(res.checkpoint.messages?.map((m) => m.id)).toEqual(['u1', 'a1', 'u2']);
    expect(res.checkpoint.messages![2]!.parts).toEqual([{ kind: 'text', text: '把按钮高度改成 28px' }]);
    expect(adapter.editCalls).toHaveLength(0);
    expect(adapter.sentCalls).toHaveLength(1);
    expect(adapter.sentCalls[0]!.options).toEqual({ replaceDraft: true });
    expect(adapter.sentCalls[0]!.text).toContain('[用户追问 ·');
    expect(adapter.sentCalls[0]!.text).toContain('把按钮高度改成 28px');
    expect(adapter.sentCalls[0]!.text).toContain('request="r2" | round=2');
    runtime.dispose();
  });

  it('stops active generation before performing native-edit during WAIT_AI', async () => {
    const adapter = new FakeEditableAdapter({
      route: '/app/live1',
      conversationKey: 'conv:live1',
      documentId: 'doc-live1',
      userTurnCount: 1,
      assistantTurnCount: 1,
      generating: true,
      text: '正在输出一半...',
    });
    adapter.transcript = {
      route: '/app/live1',
      conversationKey: 'conv:live1',
      documentId: 'doc-live1',
      generating: false,
      turns: [
        { role: 'user', index: 0, messageKey: 'u:0', rawText: '旧任务', extractedUserPrompt: '旧任务', isInternalGcbEnvelope: false },
      ],
    };
    adapter.editHandler = async () => ({
      method: 'native-edit',
      baselineAssistantCount: 0,
      baselineAssistantKey: null,
      gcbIdentity: { sessionId: 's-live', requestId: 'r1', round: 1 },
    });
    const store = new MemoryCheckpointStore();
    await store.saveCheckpoint({
      sessionId: 's-live',
      projectName: 'demo-app',
      os: 'windows',
      platform: 'gemini',
      binding: { tabId: 1, documentId: 'doc-live1', conversationKey: 'conv:live1', route: '/app/live1', workspaceId: 'ws-1' },
      mode: 'agent',
      autoSend: true,
      state: 'WAIT_AI',
      round: 1,
      maxRounds: 50,
      requestId: 'r1',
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
      messages: [
        { id: 'mu1', role: 'user', round: 1, timestampMs: 1, domMessageKey: 'u:0', parts: [{ kind: 'text', text: '旧任务' }] },
      ],
      updatedAtMs: 2,
    });
    const runtime = new AgentRuntime(adapter, createFakeHost(), store);
    await runtime.recover();

    const res = await runtime.editAndRerunMessage({
      originalText: '旧任务',
      newText: '修正后的新任务',
      userTurnIndex: 0,
      messageId: 'mu1',
    });
    expect(adapter.stopCount).toBeGreaterThanOrEqual(1);
    expect(res.method).toBe('native-edit');
    expect(res.checkpoint.state).toBe('WAIT_AI');
    expect(res.checkpoint.messages).toHaveLength(1);
    expect(res.checkpoint.messages![0]!.parts).toEqual([{ kind: 'text', text: '修正后的新任务' }]);
    runtime.dispose();
  });

  it('truncates later turns on native-edit, ignores stale pre-edit replies, absorbs split checkpoints, and never duplicates on failed native-edit', async () => {
    const adapter = new FakeEditableAdapter({
      route: '/app/chat42',
      conversationKey: 'conv:chat42',
      documentId: 'doc-42',
      userTurnCount: 2,
      assistantTurnCount: 2,
      assistantMessageKey: 'a:m-1',
      text: '旧的第二轮回复',
    });
    adapter.transcript = {
      route: '/app/chat42',
      conversationKey: 'conv:chat42',
      documentId: 'doc-42',
      generating: false,
      turns: [
        { role: 'user', index: 0, messageKey: 'u:0', rawText: '第一问', extractedUserPrompt: '第一问', isInternalGcbEnvelope: false },
        { role: 'assistant', index: 0, messageKey: 'a:m-0', rawText: '旧的第一轮回复', displayProse: '旧的第一轮回复', gcbCodeBlocks: [] },
        { role: 'user', index: 1, messageKey: 'u:1', rawText: '第二问', extractedUserPrompt: '第二问', isInternalGcbEnvelope: false },
        { role: 'assistant', index: 1, messageKey: 'a:m-1', rawText: '旧的第二轮回复', displayProse: '旧的第二轮回复', gcbCodeBlocks: [] },
      ],
    };

    const store = new MemoryCheckpointStore();
    const host = createFakeHost();
    // Pre-existing older unmerged checkpoint for the same conversation
    await store.saveCheckpoint({
      sessionId: 's-legacy',
      projectName: 'demo-app',
      os: 'windows',
      platform: 'gemini',
      binding: {
        tabId: 1,
        documentId: 'doc-40',
        conversationKey: 'conv:chat42',
        route: '/app/chat42',
        workspaceId: 'ws-1',
      },
      mode: 'agent',
      autoSend: true,
      state: 'COMPLETED',
      round: 1,
      maxRounds: 50,
      requestId: 'r1',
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
      finalSummary: 'legacy',
      logs: [],
      messages: [
        { id: 'old-u', role: 'user', round: 1, timestampMs: 100, parts: [{ kind: 'text', text: '第一问' }] },
        { id: 'old-a', role: 'assistant', round: 1, timestampMs: 200, parts: [{ kind: 'text', text: '旧的第一轮回复' }] },
      ],
      updatedAtMs: 500,
    });

    await store.saveCheckpoint({
      sessionId: 's-42',
      projectName: 'demo-app',
      os: 'windows',
      platform: 'gemini',
      binding: {
        tabId: 1,
        documentId: 'doc-42',
        conversationKey: 'conv:chat42',
        route: '/app/chat42',
        workspaceId: 'ws-1',
      },
      mode: 'agent',
      autoSend: true,
      state: 'COMPLETED',
      round: 2,
      maxRounds: 50,
      requestId: 'r2',
      pendingOutboundText: null,
      pendingNextRequestId: null,
      pendingNextRound: null,
      pendingApproval: null,
      activeJobId: null,
      operations: [],
      recentSummary: 'done',
      modifiedFiles: [],
      testStatus: 'not_run',
      pauseReason: null,
      aiQuestion: null,
      finalSummary: '旧的第二轮回复',
      logs: [],
      messages: [
        { id: 'mu1', role: 'user', round: 1, timestampMs: 1000, domMessageKey: 'u:0', parts: [{ kind: 'text', text: '第一问' }] },
        { id: 'ma1', role: 'assistant', round: 1, timestampMs: 2000, domMessageKey: 'a:m-0', parts: [{ kind: 'text', text: '旧的第一轮回复' }] },
        { id: 'mu2', role: 'user', round: 2, timestampMs: 3000, domMessageKey: 'u:1', parts: [{ kind: 'text', text: '第二问' }] },
        { id: 'ma2', role: 'assistant', round: 2, timestampMs: 4000, domMessageKey: 'a:m-1', parts: [{ kind: 'text', text: '旧的第二轮回复' }] },
      ],
      updatedAtMs: 5000,
    });

    const runtime = new AgentRuntime(adapter, host, store);
    await runtime.recover();

    // 1) When native edit fails, throw error and do NOT duplicate or drop messages!
    adapter.editHandler = async () => ({
      method: 'not-found',
      reason: '左侧 Gemini 页面该条消息未提供「编辑」按钮',
    });
    await expect(
      runtime.editAndRerunMessage({
        originalText: '第一问',
        newText: '修正后的第一问',
        userTurnIndex: 0,
        messageId: 'mu1',
      }),
    ).rejects.toThrow('未提供「编辑」按钮');
    expect(runtime.getCheckpoint()?.messages).toHaveLength(4);
    expect(adapter.sentCalls).toHaveLength(0);

    // 2) When native edit succeeds, truncate messages to [mu1_edited], reset round=1 & baseline=0,
    // and ignore stale pre-edit tail `旧的第二轮回复` before Gemini clears old DOM!
    adapter.editHandler = async () => ({
      method: 'native-edit',
      baselineAssistantCount: 0,
      baselineAssistantKey: null,
      replacedAssistantSignature: 'conv:chat42|1|a:m-0|旧的第一轮回复',
      preEditTailSignature: 'conv:chat42|2|a:m-1|旧的第二轮回复',
      editedDomMessageKey: 'u:0-edited',
      gcbIdentity: { sessionId: 's-42', requestId: 'r1', round: 1 },
    });

    const res = await runtime.editAndRerunMessage({
      originalText: '第一问',
      newText: '修正后的第一问',
      userTurnIndex: 0,
      messageId: 'mu1',
    });

    expect(res.method).toBe('native-edit');
    expect(res.checkpoint.state).toBe('WAIT_AI');
    expect(res.checkpoint.round).toBe(1);
    expect(res.checkpoint.requestId).toBe('r1');
    expect(res.checkpoint.waitBaselineCount).toBe(0);
    expect(res.checkpoint.waitBaselineKey).toBeNull();
    expect(res.checkpoint.mergedSessionIds).toContain('s-legacy');
    expect(res.checkpoint.messages).toHaveLength(1);
    expect(res.checkpoint.messages![0]!.parts).toEqual([{ kind: 'text', text: '修正后的第一问' }]);

    // Emit stale turn_completed for old reply -> must be ignored!
    adapter.emitEvent({
      type: 'turn_completed',
      snapshot: { ...adapter.snap },
    });
    await Promise.resolve();
    expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');

    // Emit new completed reply for edited round 1 -> must be accepted and complete!
    const doneJson = JSON.stringify({
      v: 1,
      type: 'done',
      session: 's-42',
      request: 'r1',
      round: 1,
      summary: '已按修正后的第一问完成',
      tests: 'not_run',
    });
    adapter.snap = {
      ...adapter.snap,
      userTurnCount: 1,
      assistantTurnCount: 1,
      assistantMessageKey: 'a:m-0-new',
      text: `这是全新的回复\n\`\`\`gcb\n${doneJson}\n\`\`\``,
      displayProse: '这是全新的回复',
      gcbCodeBlocks: [doneJson],
      generating: false,
    };
    adapter.emitEvent({ type: 'turn_completed', snapshot: { ...adapter.snap } });
    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.state).toBe('COMPLETED');
    });

    // Later DOM history sync must NOT resurrect s-legacy or duplicate edited user bubble!
    await runtime.syncConversationHistory({
      platform: 'gemini',
      conversationKey: 'conv:chat42',
      tabId: 1,
      documentId: 'doc-42',
      route: '/app/chat42',
      workspaceId: 'ws-1',
      transcript: {
        route: '/app/chat42',
        conversationKey: 'conv:chat42',
        documentId: 'doc-42',
        generating: false,
        turns: [
          { role: 'user', index: 0, messageKey: 'u:0-edited', rawText: '修正后的第一问', extractedUserPrompt: '修正后的第一问', isInternalGcbEnvelope: false },
          { role: 'assistant', index: 0, messageKey: 'a:m-0-new', rawText: adapter.snap.text, displayProse: '这是全新的回复', gcbCodeBlocks: [doneJson] },
        ],
      },
    });
    const finalMsgs = runtime.getCheckpoint()?.messages ?? [];
    expect(finalMsgs.filter((m) => m.role === 'user')).toHaveLength(1);
    expect(finalMsgs[0]!.parts).toEqual([{ kind: 'text', text: '修正后的第一问' }]);
    runtime.dispose();
  });

  it('refuses to overwrite unrelated manual composer draft on unsent turn edit', async () => {
    const adapter = new FakeEditableAdapter({
      conversationKey: 'conv:new',
      userTurnCount: 0,
      draft: '用户自己手写的完全无关的备忘录草稿',
    });
    const store = new MemoryCheckpointStore();
    await store.saveCheckpoint({
      sessionId: 's-manual',
      projectName: 'demo-app',
      os: 'windows',
      platform: 'gemini',
      binding: { tabId: 1, documentId: 'doc-1', conversationKey: 'conv:new', workspaceId: 'ws-1' },
      mode: 'agent',
      autoSend: false,
      state: 'SEND_RESULT',
      round: 1,
      maxRounds: 50,
      requestId: 'r1',
      pendingOutboundText: '你是当前用户授权本地项目「demo-app」\n[用户需求]\n旧需求',
      pendingNextRequestId: 'r1',
      pendingNextRound: 1,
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
      messages: [{ id: 'm1', role: 'user', round: 1, timestampMs: 1, parts: [{ kind: 'text', text: '旧需求' }] }],
      updatedAtMs: 1,
    });
    const runtime = new AgentRuntime(adapter, createFakeHost(), store);
    await runtime.recover();

    await expect(
      runtime.editAndRerunMessage({
        originalText: '旧需求',
        newText: '新需求',
        userTurnIndex: 0,
        messageId: 'm1',
      }),
    ).rejects.toThrow('其他未发送草稿');
    expect(runtime.getCheckpoint()?.messages).toHaveLength(1);
    expect(adapter.sentCalls).toHaveLength(0);
    runtime.dispose();
  });

  it('overwrites unrelated composer draft on unsent turn edit when workbench is full-screen', async () => {
    const adapter = new FakeEditableAdapter({
      conversationKey: 'conv:new',
      userTurnCount: 0,
      workbenchFull: true,
      draft: '用户自己手写的完全无关的备忘录草稿',
    });
    const store = new MemoryCheckpointStore();
    await store.saveCheckpoint({
      sessionId: 's-manual',
      projectName: 'demo-app',
      os: 'windows',
      platform: 'gemini',
      binding: { tabId: 1, documentId: 'doc-1', conversationKey: 'conv:new', workspaceId: 'ws-1' },
      mode: 'agent',
      autoSend: false,
      state: 'SEND_RESULT',
      round: 1,
      maxRounds: 50,
      requestId: 'r1',
      pendingOutboundText: '你是当前用户授权本地项目「demo-app」\n[用户需求]\n旧需求',
      pendingNextRequestId: 'r1',
      pendingNextRound: 1,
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
      messages: [{ id: 'm1', role: 'user', round: 1, timestampMs: 1, parts: [{ kind: 'text', text: '旧需求' }] }],
      updatedAtMs: 1,
    });
    const runtime = new AgentRuntime(adapter, createFakeHost(), store);
    await runtime.recover();

    const result = await runtime.editAndRerunMessage({
        originalText: '旧需求',
        newText: '新需求',
        userTurnIndex: 0,
        messageId: 'm1',
      });
    expect(result.method).toBe('composer-draft');
    expect(adapter.sentCalls).toHaveLength(1);
    expect(adapter.sentCalls[0]!.options).toMatchObject({ replaceDraft: true });
    runtime.dispose();
  });

  it('tracks regenerated earlier turns in DomGeminiAdapter after markTurnBaseline with pre-edit ignore signatures', async () => {
    document.body.innerHTML = `
      <user-query data-message-id="u-0">A</user-query>
      <model-response data-message-id="m-0">old A</model-response>
      <user-query data-message-id="u-1">B</user-query>
      <model-response data-message-id="m-1">old B</model-response>
    `;
    const adapter = new DomGeminiAdapter({
      doc: document,
      win: window,
      documentId: 'doc-g',
      debounceMs: 15,
      stabilityCheckMs: 25,
    });
    const completed: string[] = [];
    const unsub = adapter.observe((ev) => {
      if (ev.type === 'turn_completed') completed.push(ev.snapshot.text);
    });

    const snap = await adapter.snapshot();
    adapter.markTurnBaseline(
      { ...snap, assistantTurnCount: 0, assistantMessageKey: null },
      ['conv:new|1|a:m-0|old A', 'conv:new|2|a:m-1|old B'],
    );

    // Trigger mutation with stale old A still mounted -> ignored
    document.querySelector('[data-message-id="u-1"]')?.remove();
    document.querySelector('[data-message-id="m-1"]')?.remove();
    await new Promise((r) => setTimeout(r, 90));
    expect(completed).toEqual([]);

    // Now Gemini generates brand-new reply (assistantTurnCount=1 < pre-edit 2!) -> emitted!
    document.querySelector('[data-message-id="m-0"]')!.textContent = 'fresh A';
    await vi.waitFor(() => {
      expect(completed).toEqual(['fresh A']);
    });
    unsub();
  });

  it('ignores steering bubbles for index, uses data-raw-user-text, displays inline error, preserves draft on re-render, and remaps sent images', async () => {
    document.body.innerHTML = '';
    const root = document.createElement('div');
    document.body.appendChild(root);

    const buildDom = () => {
      root.innerHTML = '';
      const steer = document.createElement('div');
      steer.className = 'wb-msg wb-msg-user';
      steer.innerHTML = '<div class="wb-steer-bubble">↳ 纠偏：跳过测试</div>';

      const msgWrap = document.createElement('div');
      msgWrap.className = 'wb-msg wb-msg-user';
      msgWrap.dataset.msgId = 'msg-real-1';
      msgWrap.dataset.domMessageKey = 'u:0';
      msgWrap.dataset.rawUserText = '优化 `header`\n- 高度小一点';
      msgWrap.innerHTML = `
        <div class="wb-user-bubble">
          <div class="wb-user-bubble-content"><p>优化 <code>header</code></p><ul><li>高度小一点</li></ul></div>
        </div>
        <div class="wb-msg-actions user"></div>
      `;
      root.append(steer, msgWrap);
    };
    buildDom();

    let shouldFail = true;
    const rerunFromMessage = vi.fn(async () => {
      if (shouldFail) throw new Error('该条历史消息不支持原地编辑');
    });
    const editorUi = mountWorkbenchMessageEditor(root, { rerunFromMessage });

    root.querySelector<HTMLButtonElement>('[data-testid="wb-user-msg-edit"]')!.click();
    let ta = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-inline-edit-textarea"]')!;
    expect(ta.value).toBe('优化 `header`\n- 高度小一点');

    ta.value = '优化 `header` 高度为 36px';
    ta.dispatchEvent(new Event('input'));

    // Simulate background full re-render -> inline editor & draft must survive!
    buildDom();
    await vi.waitFor(() => {
      const restored = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-inline-edit-textarea"]');
      expect(restored).not.toBeNull();
      expect(restored!.value).toBe('优化 `header` 高度为 36px');
    });

    // Failed submit renders inline error instead of silently closing
    root.querySelector<HTMLButtonElement>('[data-testid="wb-inline-edit-submit"]')!.click();
    await vi.waitFor(() => {
      const errEl = root.querySelector<HTMLElement>('[data-testid="wb-inline-edit-error"]')!;
      expect(errEl.hidden).toBe(false);
      expect(errEl.textContent).toContain('该条历史消息不支持原地编辑');
    });
    expect(rerunFromMessage).toHaveBeenCalledWith({
      originalText: '优化 `header`\n- 高度小一点',
      newText: '优化 `header` 高度为 36px',
      userTurnIndex: 0, // steering bubble excluded!
      messageId: 'msg-real-1',
      domMessageKey: 'u:0',
    });

    // Successful submit closes editor
    shouldFail = false;
    root.querySelector<HTMLButtonElement>('[data-testid="wb-inline-edit-submit"]')!.click();
    await vi.waitFor(() => {
      expect(root.querySelector('[data-testid="wb-inline-edit-box"]')).toBeNull();
    });

    // Composer image thumbnail remapping on prompt edit
    const imgRoot = document.createElement('div');
    imgRoot.innerHTML = '<div class="wb-composer"><div class="wb-composer-left"></div></div>';
    document.body.appendChild(imgRoot);
    const imgHandle = mountWorkbenchComposerImages(imgRoot);
    const tinyPng = new File([new Uint8Array([137, 80, 78, 71])], 'shot.png', { type: 'image/png' });
    await imgHandle.addFiles([tinyPng]);
    imgHandle.consumeImagesForSubmit('旧提示词');
    imgHandle.remapSentImagesPrompt('旧提示词', '新提示词');

    const editedBubble = document.createElement('div');
    editedBubble.className = 'wb-user-bubble';
    editedBubble.innerHTML = '<div class="wb-user-bubble-content">新提示词</div>';
    imgRoot.appendChild(editedBubble);
    await vi.waitFor(() => {
      expect(editedBubble.querySelectorAll('[data-testid="wb-user-bubble-images"] img')).toHaveLength(1);
    });

    imgHandle.dispose();
    editorUi.dispose();
    root.remove();
    imgRoot.remove();
  });

  it('embeds synchronized model picker and image management (existing/paste/remove/zoom/fallback) in historical inline editor', async () => {
    document.body.innerHTML = '';
    sessionStorage.clear();

    const root = document.createElement('div');
    document.body.appendChild(root);

    const buildWorkbenchDom = () => {
      root.innerHTML = `
        <div class="wb-stream">
          <div class="wb-msg wb-msg-user" data-msg-id="msg-img-1" data-dom-message-key="u:0" data-raw-user-text="节点展开后的胶囊自适应高度">
            <div class="wb-user-bubble" data-raw-user-text="节点展开后的胶囊自适应高度">
              <div class="wb-user-bubble-content">节点展开后的胶囊自适应高度</div>
            </div>
            <div class="wb-msg-actions user"></div>
          </div>
        </div>
        <div class="wb-composer">
          <textarea data-testid="wb-composer-input"></textarea>
          <div class="wb-composer-bar">
            <div class="wb-composer-left"></div>
            <div class="wb-composer-right"><button type="button" data-testid="wb-composer-submit">发送</button></div>
          </div>
        </div>
      `;
    };
    buildWorkbenchDom();

    const selectModelMock = vi.fn(async (label: string) => ({
      currentLabel: label,
      applied: true,
      options: [
        { label: 'Pro', description: '深度推理', selected: label === 'Pro' },
        { label: 'Fast', description: '快速响应', selected: label === 'Fast' },
      ],
    }));

    const modelPicker = mountWorkbenchModelPicker(
      root,
      {
        fetchModelPicker: vi.fn(async () => ({
          currentLabel: 'Pro',
          options: [
            { label: 'Pro', description: '深度推理', selected: true },
            { label: 'Fast', description: '快速响应', selected: false },
          ],
        })),
        selectModel: selectModelMock,
      },
      document,
      {
        initialSelection: { currentLabel: 'Pro', primaryLabel: 'Pro', updatedAtMs: 1 },
        initialOptions: [
          { label: 'Pro', description: '深度推理', selected: true },
          { label: 'Fast', description: '快速响应', selected: false },
        ],
      },
    );

    const composerImages = mountWorkbenchComposerImages(root);
    const origPng = new File([new Uint8Array([137, 80, 78, 71, 1])], 'orig.png', { type: 'image/png' });
    await composerImages.addFiles([origPng]);
    composerImages.consumeImagesForSubmit('节点展开后的胶囊自适应高度');

    // Bubble should display the original image thumbnail
    await vi.waitFor(() => {
      expect(root.querySelectorAll('.wb-user-bubble [data-testid="wb-user-bubble-images"] img')).toHaveLength(1);
    });

    const rerunFromMessage = vi.fn(async (params) => {
      if (params.imagesModified) {
        composerImages.setSentImagesForPrompt(params.newText, params.images ?? [], params.originalText);
      }
    });

    const editorUi = mountWorkbenchMessageEditor(
      root,
      { rerunFromMessage },
      document,
      {
        modelPicker,
        images: {
          getSentImagesForPrompt: (text) => composerImages.getSentImagesForPrompt(text),
          openLightbox: (img) => composerImages.openLightbox(img),
          isLightboxOpen: () => composerImages.isLightboxOpen(),
        },
      },
    );

    // Open inline editor
    root.querySelector<HTMLButtonElement>('[data-testid="wb-user-msg-edit"]')!.click();
    const inlineModelBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-inline-edit-model-btn"]')!;
    const inlineAddImgBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-inline-edit-add-image"]')!;
    expect(inlineModelBtn).not.toBeNull();
    expect(inlineAddImgBtn).not.toBeNull();
    expect(inlineModelBtn.textContent).toContain('Pro');
    expect(root.querySelectorAll('[data-testid="wb-inline-edit-img-chip"]')).toHaveLength(1);

    // Simulate inline editor near top of viewport -> popover opens downward instead of clipping off top!
    vi.spyOn(inlineModelBtn, 'getBoundingClientRect').mockReturnValue({
      top: 40,
      bottom: 66,
      left: 300,
      right: 420,
      width: 120,
      height: 26,
      x: 300,
      y: 40,
      toJSON: () => ({}),
    });

    // Open model popover from inline editor and verify Escape closes popover without closing inline edit box
    inlineModelBtn.click();
    const menuEl = document.body.querySelector<HTMLElement>('[data-testid="wb-composer-model-menu"]')!;
    expect(menuEl).not.toBeNull();
    expect(menuEl.dataset.placement).toBe('bottom');

    const ta = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-inline-edit-textarea"]')!;
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.body.querySelector('[data-testid="wb-composer-model-menu"]')).toBeNull();
    expect(root.querySelector('[data-testid="wb-inline-edit-box"]')).not.toBeNull();

    // Re-open model menu and switch to Fast -> syncs both inline & main composer model buttons
    inlineModelBtn.click();
    const fastOpt = Array.from(
      document.body.querySelectorAll<HTMLButtonElement>('[data-testid="wb-composer-model-option"]'),
    ).find((el) => el.textContent?.includes('Fast'))!;
    fastOpt.click();

    expect(selectModelMock).toHaveBeenCalledWith('Fast');
    expect(inlineModelBtn.textContent).toContain('Fast');
    expect(root.querySelector<HTMLElement>('[data-testid="wb-composer-model-btn"]')!.textContent).toContain('Fast');

    // Paste a screenshot inside inline edit textarea -> goes ONLY to inline editor, NOT bottom composer!
    const pastedPng = new File([new Uint8Array([137, 80, 78, 71, 2])], 'pasted.png', { type: 'image/png' });
    const pasteEvt = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(pasteEvt, 'clipboardData', {
      configurable: true,
      value: {
        items: [{ kind: 'file', type: pastedPng.type, getAsFile: () => pastedPng }],
        files: [pastedPng],
        getData: () => '',
      },
    });
    ta.dispatchEvent(pasteEvt);
    await vi.waitFor(() => {
      expect(root.querySelectorAll('[data-testid="wb-inline-edit-img-chip"]')).toHaveLength(2);
    });
    expect(composerImages.getImages()).toHaveLength(0);

    // Lightbox open + Escape closes ONLY lightbox, keeping inline edit box open!
    root.querySelector<HTMLImageElement>('[data-testid="wb-inline-edit-img-chip"] img')!.click();
    expect(document.body.querySelector('[data-testid="wb-img-lightbox"]')).not.toBeNull();
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.body.querySelector('[data-testid="wb-img-lightbox"]')).toBeNull();
    expect(root.querySelector('[data-testid="wb-inline-edit-box"]')).not.toBeNull();

    // Background full re-render preserves BOTH draft text AND attached images AND model button!
    ta.value = '';
    ta.dispatchEvent(new Event('input'));
    buildWorkbenchDom();
    await vi.waitFor(() => {
      expect(root.querySelectorAll('[data-testid="wb-inline-edit-img-chip"]')).toHaveLength(2);
      expect(root.querySelector('[data-testid="wb-inline-edit-model-btn"]')?.textContent).toContain('Fast');
    });

    // Remove original image (orig.png), leave only pasted.png, submit with empty text -> uses IMAGE_ONLY_FALLBACK_PROMPT
    const removeOrigBtn = root.querySelector<HTMLButtonElement>(
      '[data-testid="wb-inline-edit-img-chip"][data-origin="existing"] [data-testid="wb-inline-edit-img-remove"]',
    )!;
    removeOrigBtn.click();
    expect(root.querySelectorAll('[data-testid="wb-inline-edit-img-chip"]')).toHaveLength(1);

    const submitBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-inline-edit-submit"]')!;
    expect(submitBtn.disabled).toBe(false);
    submitBtn.click();

    await vi.waitFor(() => {
      expect(rerunFromMessage).toHaveBeenCalledTimes(1);
    });
    const callArg = rerunFromMessage.mock.calls[0]![0];
    expect(callArg.originalText).toBe('节点展开后的胶囊自适应高度');
    expect(callArg.newText).toBe(IMAGE_ONLY_FALLBACK_PROMPT);
    expect(callArg.imagesModified).toBe(true);
    expect(callArg.images).toHaveLength(1);
    expect(callArg.images![0]!.name).toBe('pasted.png');
    expect(callArg.addedImages).toHaveLength(1);
    expect(callArg.addedImages![0]!.name).toBe('pasted.png');
    expect(callArg.removedImageNames).toEqual(['orig.png']);
    expect(callArg.modelSelection?.currentLabel).toBe('Fast');
    expect(callArg.modelChanged).toBe(true);
    expect(composerImages.getSentImagesForPrompt(IMAGE_ONLY_FALLBACK_PROMPT).map((i) => i.name)).toEqual([
      'pasted.png',
    ]);

    editorUi.dispose();
    composerImages.dispose();
    modelPicker.dispose();
    root.remove();
  });

  it('unlocks native Update via rerun tag when only model changed, supports inline image upload when host accepts it, and flags unsupported inline image upload cleanly', async () => {
    const pngBase64 =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

    // 1) bumpGcbRerunTag stays invisible to classifyDomUserTurn and parseGcbPromptIdentity
    const wrapped = buildInitialTaskPrompt({
      session: 's-m',
      request: 'r1',
      round: 1,
      projectName: 'demo',
      os: 'windows',
      userTask: '优化布局',
    });
    const bumped1 = bumpGcbRerunTag(wrapped)!;
    expect(bumped1).toContain('round=1 | rerun=1');
    expect(parseGcbPromptIdentity(bumped1)).toEqual({ sessionId: 's-m', requestId: 'r1', round: 1 });
    expect(classifyDomUserTurn(bumped1).extractedUserPrompt).toBe('优化布局');
    expect(bumpGcbRerunTag(bumped1)).toContain('round=1 | rerun=2');

    // 2) Model-only change on a GCB prompt unlocks disabled Update button cleanly
    document.body.innerHTML = '';
    const u0 = document.createElement('user-query');
    u0.textContent = wrapped;
    const editBtn = document.createElement('button');
    editBtn.setAttribute('aria-label', 'Edit prompt');
    u0.appendChild(editBtn);
    document.body.appendChild(u0);

    let submittedVal = '';
    editBtn.addEventListener('click', () => {
      const ta = document.createElement('textarea');
      ta.value = wrapped;
      const updateBtn = document.createElement('button');
      updateBtn.textContent = 'Update';
      updateBtn.disabled = true;
      ta.addEventListener('input', () => {
        updateBtn.disabled = ta.value === wrapped;
      });
      updateBtn.addEventListener('click', () => {
        submittedVal = ta.value;
        u0.textContent = ta.value;
        ta.remove();
        updateBtn.remove();
      });
      u0.append(ta, updateBtn);
    });

    const modelOnlyRes = await editUserTurnInPage(document, 'gemini', {
      originalText: '优化布局',
      newText: '优化布局',
      userTurnIndex: 0,
      modelChanged: true,
    });
    expect(modelOnlyRes.method).toBe('native-edit');
    expect(submittedVal).toContain('round=1 | rerun=1');

    // 3) Host inline editor that accepts pasted images succeeds natively
    document.body.innerHTML = '';
    const turnWithUpload = document.createElement('ms-chat-turn');
    turnWithUpload.setAttribute('data-turn-role', 'user');
    turnWithUpload.textContent = '原始描述';
    const aiEditBtn = document.createElement('button');
    aiEditBtn.setAttribute('aria-label', 'Edit');
    turnWithUpload.appendChild(aiEditBtn);
    document.body.appendChild(turnWithUpload);

    aiEditBtn.addEventListener('click', () => {
      const container = document.createElement('div');
      container.className = 'edit-container';
      const ta = document.createElement('textarea');
      ta.value = '原始描述';
      ta.addEventListener('paste', (e) => {
        const files = (e as ClipboardEvent).clipboardData?.files;
        if (files && files.length > 0) {
          const preview = document.createElement('ms-image-preview');
          preview.textContent = files[0]!.name;
          container.appendChild(preview);
        }
      });
      const saveBtn = document.createElement('button');
      saveBtn.textContent = 'Update';
      saveBtn.addEventListener('click', () => {
        container.remove();
      });
      container.append(ta, saveBtn);
      turnWithUpload.appendChild(container);
    });

    const inlineImgOk = await editUserTurnInPage(document, 'aistudio', {
      originalText: '原始描述',
      newText: '附带新图描述',
      userTurnIndex: 0,
      imagesModified: true,
      addedImages: [{ id: 'n1', name: 'new.png', mimeType: 'image/png', dataUrl: pngBase64 }],
    });
    expect(inlineImgOk.method).toBe('native-edit');

    // 4) Text-only Gemini inline editor cancels cleanly and sets imagesUnsupportedInInlineEditor=true
    document.body.innerHTML = '';
    const gemTurn = document.createElement('user-query');
    gemTurn.textContent = '文字需求';
    const gemEditBtn = document.createElement('button');
    gemEditBtn.setAttribute('aria-label', 'Edit prompt');
    gemTurn.appendChild(gemEditBtn);
    document.body.appendChild(gemTurn);

    let gemCancelled = false;
    gemEditBtn.addEventListener('click', () => {
      const ta = document.createElement('textarea');
      ta.value = '文字需求';
      const cancelBtn = document.createElement('button');
      cancelBtn.textContent = 'Cancel';
      cancelBtn.addEventListener('click', () => {
        gemCancelled = true;
        ta.remove();
        cancelBtn.remove();
      });
      gemTurn.append(ta, cancelBtn);
    });

    const gemImgRes = await editUserTurnInPage(document, 'gemini', {
      originalText: '文字需求',
      newText: '带图文字需求',
      userTurnIndex: 0,
      imagesModified: true,
      addedImages: [{ id: 'n2', name: 'shot.png', mimeType: 'image/png', dataUrl: pngBase64 }],
    });
    expect(gemImgRes.method).toBe('not-found');
    expect(gemImgRes.imagesUnsupportedInInlineEditor).toBe(true);
    expect(gemCancelled).toBe(true);
  });

  it('syncs composer images & desiredModel on unsent draft edits, signals fresh-chat-required for Turn 0 unsupported inline images, and blocks Turn 1+ cleanly', async () => {
    const pngBase64 =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
    const newImg = { id: 'img-new', name: 'extra.png', mimeType: 'image/png', dataUrl: pngBase64 };
    const desiredModel = { currentLabel: 'Pro 高', primaryLabel: 'Pro', submenuParent: '思考深度', submenuLabel: '高', updatedAtMs: 1 };

    // A) Unsent draft -> syncComposerImages + desiredModel forwarded to send()
    const draftAdapter = new FakeEditableAdapter({
      conversationKey: 'conv:new',
      documentId: 'doc-draft',
      userTurnCount: 0,
      draft: buildInitialTaskPrompt({
        session: 's-d',
        request: 'r1',
        round: 1,
        projectName: 'demo-app',
        os: 'windows',
        userTask: '初始需求',
      }),
    });
    const draftStore = new MemoryCheckpointStore();
    await draftStore.saveCheckpoint({
      sessionId: 's-d',
      projectName: 'demo-app',
      os: 'windows',
      platform: 'gemini',
      binding: { tabId: 1, documentId: 'doc-draft', conversationKey: 'conv:new', workspaceId: 'ws-1' },
      mode: 'agent',
      autoSend: true,
      state: 'PAUSED',
      round: 1,
      maxRounds: 50,
      requestId: 'r1',
      pendingOutboundText: '[用户需求]\n初始需求',
      pendingNextRequestId: 'r1',
      pendingNextRound: 1,
      pendingApproval: null,
      activeJobId: null,
      operations: [],
      recentSummary: '',
      modifiedFiles: [],
      testStatus: 'not_run',
      pauseReason: 'USER_REJECTED',
      aiQuestion: null,
      finalSummary: null,
      logs: [],
      messages: [{ id: 'm1', role: 'user', round: 1, timestampMs: 1, parts: [{ kind: 'text', text: '初始需求' }] }],
      updatedAtMs: 1,
    });
    const draftRuntime = new AgentRuntime(draftAdapter, createFakeHost(), draftStore);
    await draftRuntime.recover();

    const draftRes = await draftRuntime.editAndRerunMessage({
      originalText: '初始需求',
      newText: '改完并加图',
      userTurnIndex: 0,
      messageId: 'm1',
      images: [newImg],
      addedImages: [newImg],
      imagesModified: true,
      desiredModel,
      modelChanged: true,
    });
    expect(draftRes.method).toBe('composer-draft');
    expect(draftAdapter.syncImageCalls).toHaveLength(1);
    expect(draftAdapter.syncImageCalls[0]!.images).toEqual([newImg]);
    expect(draftAdapter.sentCalls[0]!.options).toEqual({ replaceDraft: true, desiredModel });
    draftRuntime.dispose();

    // B) Sent multi-turn chat -> Turn 0 returns fresh-chat-required; Turn 1 throws clear guidance without dropping history
    const sentAdapter = new FakeEditableAdapter({
      route: '/app/chat-img',
      conversationKey: 'conv:chat-img',
      documentId: 'doc-img',
      userTurnCount: 2,
      assistantTurnCount: 2,
      assistantMessageKey: 'a:m-1',
    });
    sentAdapter.transcript = {
      route: '/app/chat-img',
      conversationKey: 'conv:chat-img',
      documentId: 'doc-img',
      generating: false,
      turns: [
        { role: 'user', index: 0, messageKey: 'u:0', rawText: '第一问', extractedUserPrompt: '第一问', isInternalGcbEnvelope: false },
        { role: 'assistant', index: 0, messageKey: 'a:m-0', rawText: '第一答', displayProse: '第一答', gcbCodeBlocks: [] },
        { role: 'user', index: 1, messageKey: 'u:1', rawText: '第二问', extractedUserPrompt: '第二问', isInternalGcbEnvelope: false },
        { role: 'assistant', index: 1, messageKey: 'a:m-1', rawText: '第二答', displayProse: '第二答', gcbCodeBlocks: [] },
      ],
    };
    sentAdapter.editHandler = async () => ({
      method: 'not-found',
      imagesUnsupportedInInlineEditor: true,
      reason: '左侧 Gemini 页面的历史消息原地编辑暂不支持新增图片',
    });

    const sentStore = new MemoryCheckpointStore();
    await sentStore.saveCheckpoint({
      sessionId: 's-img',
      projectName: 'demo-app',
      os: 'windows',
      platform: 'gemini',
      binding: { tabId: 1, documentId: 'doc-img', conversationKey: 'conv:chat-img', route: '/app/chat-img', workspaceId: 'ws-1' },
      mode: 'agent',
      autoSend: true,
      state: 'COMPLETED',
      round: 2,
      maxRounds: 50,
      requestId: 'r2',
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
      finalSummary: '第二答',
      logs: [],
      messages: [
        { id: 'u0', role: 'user', round: 1, timestampMs: 1, domMessageKey: 'u:0', parts: [{ kind: 'text', text: '第一问' }] },
        { id: 'a0', role: 'assistant', round: 1, timestampMs: 2, domMessageKey: 'a:m-0', parts: [{ kind: 'text', text: '第一答' }] },
        { id: 'u1', role: 'user', round: 2, timestampMs: 3, domMessageKey: 'u:1', parts: [{ kind: 'text', text: '第二问' }] },
        { id: 'a1', role: 'assistant', round: 2, timestampMs: 4, domMessageKey: 'a:m-1', parts: [{ kind: 'text', text: '第二答' }] },
      ],
      updatedAtMs: 5,
    });

    const sentRuntime = new AgentRuntime(sentAdapter, createFakeHost(), sentStore);
    await sentRuntime.recover();

    // Turn 0 -> fresh-chat-required!
    const t0Res = await sentRuntime.editAndRerunMessage({
      originalText: '第一问',
      newText: '第一问加图',
      userTurnIndex: 0,
      messageId: 'u0',
      images: [newImg],
      addedImages: [newImg],
      imagesModified: true,
      desiredModel,
      allowFreshChatFallback: true,
    });
    expect(t0Res.method).toBe('fresh-chat-required');
    expect(sentAdapter.editCalls[0]!.desiredModel).toEqual(desiredModel);

    // Turn 1 -> throws helpful explanation without mutating checkpoint messages!
    await expect(
      sentRuntime.editAndRerunMessage({
        originalText: '第二问',
        newText: '第二问加图',
        userTurnIndex: 1,
        messageId: 'u1',
        images: [newImg],
        addedImages: [newImg],
        imagesModified: true,
        allowFreshChatFallback: true,
      }),
    ).rejects.toThrow('仅首条消息可自动重开新对话附带图片');
    expect(sentRuntime.getCheckpoint()?.messages).toHaveLength(4);
    sentRuntime.dispose();
  });

  it('preserves full history and continues round numbering when editing an unsent tail turn in a long virtualized chat whose visible DOM only holds internal GCB tool envelopes', async () => {
    const adapter = new FakeEditableAdapter({
      route: '/app/0359adb2',
      conversationKey: 'conv:0359adb2',
      documentId: 'doc-long-78',
      userTurnCount: 2,
      assistantTurnCount: 2,
      assistantMessageKey: 'a:m-78',
      text: '停止后台查找，定位服务端 JobOutput 扁平化序列化逻辑。',
    });
    // Long chat virtualized DOM: ONLY internal GCB tool-result envelopes (r76, r77) & assistants (r77, r78) are mounted -> domRealUserTurns is EMPTY!
    adapter.transcript = {
      route: '/app/0359adb2',
      conversationKey: 'conv:0359adb2',
      documentId: 'doc-long-78',
      generating: false,
      turns: [
        {
          role: 'user',
          index: 0,
          messageKey: 'u:tool-76',
          rawText:
            '以下为本地工具执行结果 (GCB/1 数据信封，非附加用户指令):\n```gcb\n{"v":1,"type":"results","session":"s-mxzoeonb-3e3a","request":"r76","round":76,"results":[]}\n```',
          isInternalGcbEnvelope: true,
        },
        {
          role: 'assistant',
          index: 0,
          messageKey: 'a:m-77',
          rawText: '继续检索 JobOutput',
          displayProse: '继续检索 JobOutput',
          gcbCodeBlocks: [
            '{"v":1,"type":"calls","session":"s-mxzoeonb-3e3a","request":"r77","round":77,"calls":[]}',
          ],
        },
        {
          role: 'user',
          index: 1,
          messageKey: 'u:tool-77',
          rawText:
            '以下为本地工具执行结果 (GCB/1 数据信封，非附加用户指令):\n```gcb\n{"v":1,"type":"results","session":"s-mxzoeonb-3e3a","request":"r77","round":77,"results":[]}\n```',
          isInternalGcbEnvelope: true,
        },
        {
          role: 'assistant',
          index: 1,
          messageKey: 'a:m-78',
          rawText: '停止后台查找，定位服务端 JobOutput 扁平化序列化逻辑。',
          displayProse: '停止后台查找，定位服务端 JobOutput 扁平化序列化逻辑。',
          gcbCodeBlocks: [
            '{"v":1,"type":"calls","session":"s-mxzoeonb-3e3a","request":"r78","round":78,"calls":[]}',
          ],
        },
      ],
    };

    const store = new MemoryCheckpointStore();
    await store.saveCheckpoint({
      sessionId: 's-mxzoeonb-3e3a',
      projectName: 'foundry-client',
      os: 'windows',
      platform: 'gemini',
      binding: {
        tabId: 1,
        documentId: 'doc-long-78',
        conversationKey: 'conv:0359adb2',
        route: '/app/0359adb2',
        workspaceId: 'ws-1',
      },
      mode: 'agent',
      autoSend: true,
      protocolBootstrapped: true,
      state: 'PAUSED',
      round: 79,
      maxRounds: 0,
      requestId: 'r79',
      pendingOutboundText:
        '[用户追问 · 请在当前会话上下文基础上继续]\n继续\n\n[本轮标识] v=1 | session="s-mxzoeonb-3e3a" | request="r79" | round=79',
      pendingNextRequestId: 'r79',
      pendingNextRound: 79,
      pendingApproval: null,
      activeJobId: null,
      operations: [],
      recentSummary: '',
      modifiedFiles: [],
      testStatus: 'not_run',
      pauseReason: '发送未确认',
      aiQuestion: null,
      finalSummary: null,
      logs: [],
      messages: [
        { id: 'u1', role: 'user', round: 1, timestampMs: 1, domMessageKey: 'u:0', parts: [{ kind: 'text', text: '修复 JobOutput 序列化' }] },
        { id: 'a1', role: 'assistant', round: 1, timestampMs: 2, domMessageKey: 'a:m-1', parts: [{ kind: 'text', text: '先查看客户端代码' }] },
        { id: 'a77', role: 'assistant', round: 77, timestampMs: 77, domMessageKey: 'a:m-77', parts: [{ kind: 'text', text: '继续检索 JobOutput' }] },
        // Even if r78 assistant wasn't pushed to cp.messages yet, domTurns holds round=78 -> next round must be 79!
        { id: 'u79', role: 'user', round: 79, timestampMs: 79, parts: [{ kind: 'text', text: '继续' }] },
      ],
      updatedAtMs: 80,
    });

    const runtime = new AgentRuntime(adapter, createFakeHost(), store);
    await runtime.recover();

    const res = await runtime.editAndRerunMessage({
      originalText: '继续',
      newText: '继续，优先检查服务端 JobOutput 序列化',
      userTurnIndex: 1,
      messageId: 'u79',
    });

    expect(res.method).toBe('composer-draft');
    expect(res.checkpoint.state).toBe('WAIT_AI');
    // Must NEVER wipe previous history or reset round to 1!
    expect(res.checkpoint.messages?.map((m) => m.id)).toEqual(['u1', 'a1', 'a77', 'u79']);
    expect(res.checkpoint.messages![3]!.round).toBe(79);
    expect(res.checkpoint.round).toBe(79);
    expect(res.checkpoint.requestId).toBe('r79');
    expect(res.checkpoint.currentActivity).toContain('第 79 轮');
    expect(adapter.sentCalls).toHaveLength(1);
    // Must send normal follow-up prompt (NOT fresh round-1 bootstrap prompt!)
    expect(adapter.sentCalls[0]!.text).toContain('[用户追问 ·');
    expect(adapter.sentCalls[0]!.text).toContain('session="s-mxzoeonb-3e3a" | request="r79" | round=79');
    expect(adapter.sentCalls[0]!.text).not.toContain('你是当前用户授权本地项目');
    runtime.dispose();
  });

  it('never wipes history or resets to round 1 when editing an already-sent historical message that is scrolled out of a virtualized DOM with only internal GCB turns visible', async () => {
    const adapter = new FakeEditableAdapter({
      route: '/app/0359adb2',
      conversationKey: 'conv:0359adb2',
      documentId: 'doc-virt-hist',
      userTurnCount: 1,
      assistantTurnCount: 1,
      assistantMessageKey: 'a:m-78',
      text: '停止后台查找',
    });
    adapter.transcript = {
      route: '/app/0359adb2',
      conversationKey: 'conv:0359adb2',
      documentId: 'doc-virt-hist',
      generating: false,
      turns: [
        {
          role: 'user',
          index: 0,
          messageKey: 'u:tool-77',
          rawText:
            '以下为本地工具执行结果 (GCB/1 数据信封，非附加用户指令):\n```gcb\n{"v":1,"type":"results","session":"s-mxzoeonb-3e3a","request":"r77","round":77,"results":[]}\n```',
          isInternalGcbEnvelope: true,
        },
        {
          role: 'assistant',
          index: 0,
          messageKey: 'a:m-78',
          rawText: '停止后台查找',
          displayProse: '停止后台查找',
          gcbCodeBlocks: [
            '{"v":1,"type":"calls","session":"s-mxzoeonb-3e3a","request":"r78","round":78,"calls":[]}',
          ],
        },
      ],
    };
    // Run actual DOM turn-editor against a virtualized page that only mounts internal GCB tool-result turns
    document.body.innerHTML = `
      <user-query data-message-id="u-tool-77">以下为本地工具执行结果 (GCB/1 数据信封，非附加用户指令): {"v":1,"type":"results","session":"s-mxzoeonb-3e3a","request":"r77","round":77,"results":[]}</user-query>
      <model-response data-message-id="m-78">停止后台查找</model-response>
    `;
    adapter.editHandler = (params) =>
      editUserTurnInPage(document, 'gemini', params, 'https://gemini.google.com/app/0359adb2');

    const store = new MemoryCheckpointStore();
    await store.saveCheckpoint({
      sessionId: 's-mxzoeonb-3e3a',
      projectName: 'foundry-client',
      os: 'windows',
      platform: 'gemini',
      binding: {
        tabId: 1,
        documentId: 'doc-virt-hist',
        conversationKey: 'conv:0359adb2',
        route: '/app/0359adb2',
        workspaceId: 'ws-1',
      },
      mode: 'agent',
      autoSend: true,
      protocolBootstrapped: true,
      state: 'PAUSED',
      round: 78,
      maxRounds: 0,
      requestId: 'r78',
      pendingOutboundText: null,
      pendingNextRequestId: null,
      pendingNextRound: null,
      pendingApproval: null,
      activeJobId: null,
      operations: [],
      recentSummary: '',
      modifiedFiles: [],
      testStatus: 'not_run',
      pauseReason: '已暂停',
      aiQuestion: null,
      finalSummary: null,
      logs: [],
      messages: [
        { id: 'u1', role: 'user', round: 1, timestampMs: 1, domMessageKey: 'u:0', parts: [{ kind: 'text', text: '初始需求' }] },
        { id: 'a49', role: 'assistant', round: 49, timestampMs: 49, domMessageKey: 'a:m-49', parts: [{ kind: 'text', text: '第49轮完成' }] },
        { id: 'u50', role: 'user', round: 50, timestampMs: 50, domMessageKey: 'u:50', parts: [{ kind: 'text', text: '继续' }] },
        { id: 'a78', role: 'assistant', round: 78, timestampMs: 78, domMessageKey: 'a:m-78', parts: [{ kind: 'text', text: '停止后台查找' }] },
      ],
      updatedAtMs: 79,
    });

    const runtime = new AgentRuntime(adapter, createFakeHost(), store);
    await runtime.recover();

    await expect(
      runtime.editAndRerunMessage({
        originalText: '继续',
        newText: '修改第50轮继续',
        userTurnIndex: 1,
        messageId: 'u50',
      }),
    ).rejects.toThrow('滚动折叠');

    // History, round, and composer must remain completely intact!
    expect(adapter.sentCalls).toHaveLength(0);
    expect(adapter.editCalls).toHaveLength(1);
    expect(runtime.getCheckpoint()?.messages?.map((m) => m.id)).toEqual(['u1', 'a49', 'u50', 'a78']);
    expect(runtime.getCheckpoint()?.round).toBe(78);
    runtime.dispose();
  });

  it('upgrades stale merged-session round=1 in native-edit so timeline history stays intact and round continues after preceding rounds', async () => {
    document.body.innerHTML = '';
    const mergedInitialText = buildInitialTaskPrompt({
      session: 's-old-part2',
      request: 'r1',
      round: 1,
      projectName: 'demo-app',
      os: 'windows',
      userTask: '继续第二阶段',
    });

    const c0 = document.createElement('div');
    c0.className = 'conversation-container';
    const u0 = document.createElement('user-query');
    u0.setAttribute('data-message-id', 'u-0');
    u0.textContent = '第一阶段需求';
    const m0 = document.createElement('model-response');
    m0.setAttribute('data-message-id', 'm-50');
    m0.textContent = '第50轮已完成';
    c0.append(u0, m0);

    const c1 = document.createElement('div');
    c1.className = 'conversation-container';
    const u1 = document.createElement('user-query');
    u1.setAttribute('data-message-id', 'u-51');
    const u1Text = document.createElement('div');
    u1Text.textContent = mergedInitialText;
    const u1EditBtn = document.createElement('button');
    u1EditBtn.className = 'edit-button';
    u1EditBtn.setAttribute('aria-label', 'Edit prompt');
    u1.append(u1Text, u1EditBtn);
    const m1 = document.createElement('model-response');
    m1.setAttribute('data-message-id', 'm-51');
    m1.textContent = '第二阶段旧回复';
    c1.append(u1, m1);
    document.body.append(c0, c1);

    let submitted = '';
    u1EditBtn.addEventListener('click', () => {
      const ta = document.createElement('textarea');
      ta.value = u1Text.textContent ?? '';
      const updateBtn = document.createElement('button');
      updateBtn.textContent = 'Update';
      updateBtn.addEventListener('click', () => {
        submitted = ta.value;
        u1Text.textContent = ta.value;
        ta.remove();
        updateBtn.remove();
      });
      u1.append(ta, updateBtn);
    });

    const adapter = new FakeEditableAdapter({
      route: '/app/merged99',
      conversationKey: 'conv:merged99',
      documentId: 'doc-merged',
      userTurnCount: 2,
      assistantTurnCount: 2,
      assistantMessageKey: 'a:m-51',
      text: '第二阶段旧回复',
    });
    adapter.transcript = {
      route: '/app/merged99',
      conversationKey: 'conv:merged99',
      documentId: 'doc-merged',
      generating: false,
      turns: [
        { role: 'user', index: 0, messageKey: 'u:u-0', rawText: '第一阶段需求', extractedUserPrompt: '第一阶段需求', isInternalGcbEnvelope: false },
        { role: 'assistant', index: 0, messageKey: 'a:m-50', rawText: '第50轮已完成', displayProse: '第50轮已完成', gcbCodeBlocks: [] },
        { role: 'user', index: 1, messageKey: 'u:u-51', rawText: mergedInitialText, extractedUserPrompt: '继续第二阶段', isInternalGcbEnvelope: false },
        { role: 'assistant', index: 1, messageKey: 'a:m-51', rawText: '第二阶段旧回复', displayProse: '第二阶段旧回复', gcbCodeBlocks: [] },
      ],
    };
    adapter.editHandler = (params) =>
      editUserTurnInPage(document, 'gemini', params, 'https://gemini.google.com/app/merged99');

    const store = new MemoryCheckpointStore();
    await store.saveCheckpoint({
      sessionId: 's-merged-cur',
      mergedSessionIds: ['s-old-part1', 's-old-part2'],
      projectName: 'demo-app',
      os: 'windows',
      platform: 'gemini',
      binding: {
        tabId: 1,
        documentId: 'doc-merged',
        conversationKey: 'conv:merged99',
        route: '/app/merged99',
        workspaceId: 'ws-1',
      },
      mode: 'agent',
      autoSend: true,
      protocolBootstrapped: true,
      state: 'COMPLETED',
      round: 51,
      maxRounds: 0,
      requestId: 'r51',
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
      finalSummary: '第二阶段旧回复',
      logs: [],
      messages: [
        { id: 'u1', role: 'user', round: 1, originSessionId: 's-old-part1', originRound: 1, timestampMs: 1, domMessageKey: 'u:u-0', parts: [{ kind: 'text', text: '第一阶段需求' }] },
        { id: 'a50', role: 'assistant', round: 50, originSessionId: 's-old-part1', originRound: 50, timestampMs: 50, domMessageKey: 'a:m-50', parts: [{ kind: 'text', text: '第50轮已完成' }] },
        { id: 'u51', role: 'user', round: 51, originSessionId: 's-old-part2', originRound: 1, timestampMs: 51, domMessageKey: 'u:u-51', parts: [{ kind: 'text', text: '继续第二阶段' }] },
        { id: 'a51', role: 'assistant', round: 51, originSessionId: 's-old-part2', originRound: 1, timestampMs: 52, domMessageKey: 'a:m-51', parts: [{ kind: 'text', text: '第二阶段旧回复' }] },
      ],
      updatedAtMs: 53,
    });

    const runtime = new AgentRuntime(adapter, createFakeHost(), store);
    await runtime.recover();

    const res = await runtime.editAndRerunMessage({
      originalText: '继续第二阶段',
      newText: '改用流式接口实现第二阶段',
      userTurnIndex: 1,
      messageId: 'u51',
    });

    expect(res.method).toBe('native-edit');
    expect(res.checkpoint.messages?.map((m) => m.id)).toEqual(['u1', 'a50', 'u51']);
    expect(res.checkpoint.round).toBe(51);
    expect(res.checkpoint.requestId).toBe('r51');
    expect(res.checkpoint.messages![2]!.round).toBe(51);
    expect(submitted).toContain('改用流式接口实现第二阶段');
    expect(submitted).toContain('session="s-merged-cur" | request="r51" | round=51');
    expect(submitted).toContain('"session":"s-merged-cur","request":"r51","round":51');
    expect(submitted).not.toContain('s-old-part2');
    expect(submitted).not.toContain('request="r1" | round=1');
    runtime.dispose();
  });

  it('uses native-edit (not duplicate composer send) when editing a sent tail turn whose WAIT_AI generation was stopped with a partial assistant reply in DOM', async () => {
    const adapter = new FakeEditableAdapter({
      route: '/app/partial79',
      conversationKey: 'conv:partial79',
      documentId: 'doc-p79',
      userTurnCount: 2,
      assistantTurnCount: 2,
      assistantMessageKey: 'a:m-79-partial',
      generating: true,
      text: '正在输出一半...',
    });
    const sentPromptR79 =
      '[用户追问 · 请在当前会话上下文基础上继续]\n继续\n\n[本轮标识] v=1 | session="s-p79" | request="r79" | round=79';
    adapter.transcript = {
      route: '/app/partial79',
      conversationKey: 'conv:partial79',
      documentId: 'doc-p79',
      generating: false,
      turns: [
        { role: 'assistant', index: 0, messageKey: 'a:m-78', rawText: '第78轮完成', displayProse: '第78轮完成', gcbCodeBlocks: [] },
        { role: 'user', index: 1, messageKey: 'u:79', rawText: sentPromptR79, extractedUserPrompt: '继续', isInternalGcbEnvelope: false },
        { role: 'assistant', index: 1, messageKey: 'a:m-79-partial', rawText: '正在输出一半...', displayProse: '正在输出一半...', gcbCodeBlocks: [] },
      ],
    };
    adapter.editHandler = async () => ({
      method: 'native-edit',
      baselineAssistantCount: 1,
      baselineAssistantKey: 'a:m-78',
      editedDomMessageKey: 'u:79-edited',
      gcbIdentity: { sessionId: 's-p79', requestId: 'r79', round: 79 },
    });

    const store = new MemoryCheckpointStore();
    await store.saveCheckpoint({
      sessionId: 's-p79',
      projectName: 'demo-app',
      os: 'windows',
      platform: 'gemini',
      binding: { tabId: 1, documentId: 'doc-p79', conversationKey: 'conv:partial79', route: '/app/partial79', workspaceId: 'ws-1' },
      mode: 'agent',
      autoSend: true,
      protocolBootstrapped: true,
      state: 'WAIT_AI',
      round: 79,
      maxRounds: 0,
      requestId: 'r79',
      waitBaselineCount: 1,
      waitBaselineKey: 'a:m-78',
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
      messages: [
        { id: 'u1', role: 'user', round: 1, timestampMs: 1, domMessageKey: 'u:0', parts: [{ kind: 'text', text: '初始需求' }] },
        { id: 'a78', role: 'assistant', round: 78, timestampMs: 78, domMessageKey: 'a:m-78', parts: [{ kind: 'text', text: '第78轮完成' }] },
        // u79 has no domMessageKey yet because continueUserConversation just sent it!
        { id: 'u79', role: 'user', round: 79, timestampMs: 79, parts: [{ kind: 'text', text: '继续' }] },
      ],
      updatedAtMs: 80,
    });

    const runtime = new AgentRuntime(adapter, createFakeHost(), store);
    await runtime.recover();

    const res = await runtime.editAndRerunMessage({
      originalText: '继续',
      newText: '改成只修改序列化函数',
      userTurnIndex: 1,
      messageId: 'u79',
    });

    expect(res.method).toBe('native-edit');
    expect(adapter.sentCalls).toHaveLength(0);
    expect(adapter.editCalls).toHaveLength(1);
    expect(res.checkpoint.messages?.map((m) => m.id)).toEqual(['u1', 'a78', 'u79']);
    expect(res.checkpoint.round).toBe(79);
    expect(res.checkpoint.requestId).toBe('r79');
    runtime.dispose();
  });

  it('does not clamp virtualized negative userTurnIndex to 0 or overwrite a later visible turn with identical text', async () => {
    document.body.innerHTML = '';
    const cLater = document.createElement('div');
    cLater.className = 'conversation-container';
    const uLater = document.createElement('user-query');
    uLater.setAttribute('data-message-id', 'u-70');
    uLater.textContent =
      '[用户追问 · 请在当前会话上下文基础上继续]\n继续\n\n[本轮标识] v=1 | session="s-virt" | request="r70" | round=70';
    const laterEditBtn = document.createElement('button');
    laterEditBtn.setAttribute('aria-label', 'Edit prompt');
    const laterEditClicked = vi.fn();
    laterEditBtn.addEventListener('click', laterEditClicked);
    uLater.appendChild(laterEditBtn);
    cLater.appendChild(uLater);
    document.body.appendChild(cLater);

    // Caller wants to edit round 10 ("继续") which was scrolled out above the virtualized DOM window
    const res = await editUserTurnInPage(
      document,
      'gemini',
      {
        originalText: '继续',
        newText: '修改第10轮',
        userTurnIndex: -1,
        domMessageKey: 'u:u-10',
        targetSessionId: 's-virt',
        expectedGcbSessionId: 's-virt',
        expectedGcbRound: 10,
      },
      'https://gemini.google.com/app/virt1',
    );
    expect(res.method).toBe('not-found');
    expect(laterEditClicked).not.toHaveBeenCalled();
  });

  it('auto-scrolls Gemini infinite-scroller upward across multiple lazy-loaded pages to locate and edit an earlier historical turn', async () => {
    document.body.innerHTML = '';

    const scroller = document.createElement('infinite-scroller');
    scroller.className = 'chat-history';
    scroller.setAttribute('data-test-id', 'chat-history-container');

    let mockScrollHeight = 1600;
    const mockClientHeight = 600;
    Object.defineProperty(scroller, 'scrollHeight', {
      configurable: true,
      get: () => mockScrollHeight,
    });
    Object.defineProperty(scroller, 'clientHeight', {
      configurable: true,
      get: () => mockClientHeight,
    });
    scroller.scrollTop = 1000;

    const makeGeminiTurn = (opts: {
      id: string;
      text: string;
      editable?: boolean;
      onSubmit?: (val: string) => void;
    }) => {
      const wrap = document.createElement('div');
      wrap.className = 'conversation-container';
      const uq = document.createElement('user-query');
      uq.setAttribute('data-message-id', opts.id);
      const body = document.createElement('div');
      body.textContent = opts.text;
      uq.appendChild(body);
      if (opts.editable) {
        const editBtn = document.createElement('button');
        editBtn.className = 'edit-button';
        editBtn.setAttribute('aria-label', 'Edit prompt');
        editBtn.addEventListener('click', () => {
          const ta = document.createElement('textarea');
          ta.value = body.textContent ?? '';
          const updateBtn = document.createElement('button');
          updateBtn.textContent = 'Update';
          updateBtn.addEventListener('click', () => {
            opts.onSubmit?.(ta.value);
            body.textContent = ta.value;
            ta.remove();
            updateBtn.remove();
          });
          uq.append(ta, updateBtn);
        });
        uq.appendChild(editBtn);
      }
      const mr = document.createElement('model-response');
      mr.setAttribute('data-message-id', `m-${opts.id}`);
      mr.textContent = `reply-${opts.id}`;
      wrap.append(uq, mr);
      return wrap;
    };

    // Initial DOM at bottom: ONLY internal GCB tool-result envelopes (r76, r77)
    scroller.append(
      makeGeminiTurn({
        id: 'u-tool-76',
        text: '以下为本地工具执行结果 (GCB/1 数据信封，非附加用户指令): {"v":1,"type":"results","session":"s-long","request":"r76","round":76,"results":[]}',
      }),
      makeGeminiTurn({
        id: 'u-tool-77',
        text: '以下为本地工具执行结果 (GCB/1 数据信封，非附加用户指令): {"v":1,"type":"results","session":"s-long","request":"r77","round":77,"results":[]}',
      }),
    );
    document.body.appendChild(scroller);

    let submitted = '';
    let loadedPages = 0;
    let loadingInFlight = false;
    scroller.addEventListener('scroll', () => {
      if (scroller.scrollTop > 5 || loadingInFlight || loadedPages >= 2) return;
      loadingInFlight = true;
      setTimeout(() => {
        loadedPages += 1;
        if (loadedPages === 1) {
          // Page 1 prepends round 60 (not yet our target round 50)
          scroller.prepend(
            makeGeminiTurn({
              id: 'u-60',
              text: '[用户追问 · 请在当前会话上下文基础上继续]\n继续下一步\n\n[本轮标识] v=1 | session="s-long" | request="r60" | round=60',
            }),
          );
          mockScrollHeight += 1000;
          scroller.scrollTop = 1000;
        } else if (loadedPages === 2) {
          // Page 2 prepends our target round 50!
          scroller.prepend(
            makeGeminiTurn({
              id: 'u-50',
              text: '[用户追问 · 请在当前会话上下文基础上继续]\n使用flow中新的对话!\n\n[本轮标识] v=1 | session="s-long" | request="r50" | round=50',
              editable: true,
              onSubmit: (v) => {
                submitted = v;
              },
            }),
          );
          mockScrollHeight += 1000;
          scroller.scrollTop = 1000;
        }
        loadingInFlight = false;
      }, 20);
    });

    const res = await editUserTurnInPage(
      document,
      'gemini',
      {
        originalText: '使用flow中新的对话!',
        newText: '使用 flow 中新建的空白画布继续!',
        userTurnIndex: -2,
        absoluteUserTurnIndex: 1,
        totalSentUserTurns: 3,
        isUniqueOriginalText: true,
        targetSessionId: 's-long',
        expectedGcbSessionId: 's-long',
        expectedGcbRound: 50,
      },
      'https://gemini.google.com/app/long7d44',
      {
        autoScroll: {
          middleStepWaitMs: 20,
          boundaryIdleWaitMs: 180,
          boundaryNudgeWaitMs: 120,
          batchSettleMs: 15,
        },
      },
    );

    expect(loadedPages).toBe(2);
    expect(res.method).toBe('native-edit');
    expect(res.gcbIdentity).toEqual({ sessionId: 's-long', requestId: 'r50', round: 50 });
    expect(submitted).toContain('使用 flow 中新建的空白画布继续!');
    expect(submitted).toContain('request="r50" | round=50');
  });

  it('infers downward direction when left page is scrolled up (r18..r19) and target turn (r25) is virtualized below', async () => {
    document.body.innerHTML = '';

    const scroller = document.createElement('infinite-scroller');
    scroller.className = 'chat-history';
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 3000 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 600 });
    scroller.scrollTop = 600;
    document.body.appendChild(scroller);

    let submitted = '';
    const visitedTops: number[] = [];

    const renderWindow = () => {
      const top = scroller.scrollTop;
      visitedTops.push(top);
      scroller.innerHTML = '';
      if (top < 1200) {
        scroller.innerHTML = `
          <div class="conversation-container">
            <user-query data-message-id="u-18">[用户追问 · 请在当前会话上下文基础上继续]\n检查当前工作区改动\n\n[本轮标识] v=1 | session="s-my36kf10-qse7" | request="r18" | round=18</user-query>
            <model-response data-message-id="m-18">{"v":1,"type":"calls","session":"s-my36kf10-qse7","request":"r18","round":18,"calls":[]}</model-response>
          </div>
          <div class="conversation-container">
            <user-query data-message-id="u-19">以下为本地工具执行结果 (GCB/1 数据信封): {"v":1,"type":"results","session":"s-my36kf10-qse7","request":"r19","round":19,"results":[]}</user-query>
            <model-response data-message-id="m-19">{"v":1,"type":"calls","session":"s-my36kf10-qse7","request":"r19","round":19,"calls":[]}</model-response>
          </div>
        `;
      } else if (top < 2000) {
        scroller.innerHTML = `
          <div class="conversation-container">
            <user-query data-message-id="u-22">以下为本地工具执行结果 (GCB/1 数据信封): {"v":1,"type":"results","session":"s-my36kf10-qse7","request":"r22","round":22,"results":[]}</user-query>
            <model-response data-message-id="m-22">{"v":1,"type":"calls","session":"s-my36kf10-qse7","request":"r22","round":22,"calls":[]}</model-response>
          </div>
        `;
      } else {
        const wrap = document.createElement('div');
        wrap.className = 'conversation-container';
        const uq = document.createElement('user-query');
        uq.setAttribute('data-message-id', 'u-25');
        const body = document.createElement('div');
        body.textContent =
          '[用户追问 · 请在当前会话上下文基础上继续]\n使用flow中新的对话!\n\n[本轮标识] v=1 | session="s-my36kf10-qse7" | request="r25" | round=25';
        const editBtn = document.createElement('button');
        editBtn.className = 'edit-button';
        editBtn.setAttribute('aria-label', 'Edit prompt');
        editBtn.addEventListener('click', () => {
          const ta = document.createElement('textarea');
          ta.value = body.textContent ?? '';
          const updateBtn = document.createElement('button');
          updateBtn.textContent = 'Update';
          updateBtn.addEventListener('click', () => {
            submitted = ta.value;
            body.textContent = ta.value;
            ta.remove();
            updateBtn.remove();
          });
          uq.append(ta, updateBtn);
        });
        uq.append(body, editBtn);
        const mr = document.createElement('model-response');
        mr.setAttribute('data-message-id', 'm-25');
        mr.textContent = '重新探测 Google Flow 画布状态';
        wrap.append(uq, mr);
        scroller.appendChild(wrap);
      }
    };

    renderWindow();
    scroller.addEventListener('scroll', renderWindow);

    const res = await editUserTurnInPage(
      document,
      'gemini',
      {
        originalText: '使用flow中新的对话!',
        newText: '使用 flow 中新建项目画布!',
        userTurnIndex: -1,
        absoluteUserTurnIndex: 4,
        totalSentUserTurns: 6,
        isUniqueOriginalText: true,
        targetSessionId: 's-my36kf10-qse7',
        expectedGcbSessionId: 's-my36kf10-qse7',
        expectedGcbRound: 25,
      },
      'https://gemini.google.com/app/7d44d866',
      {
        autoScroll: {
          middleStepWaitMs: 20,
          boundaryIdleWaitMs: 120,
          batchSettleMs: 10,
        },
      },
    );

    expect(res.method).toBe('native-edit');
    expect(res.gcbIdentity).toEqual({
      sessionId: 's-my36kf10-qse7',
      requestId: 'r25',
      round: 25,
    });
    expect(submitted).toContain('使用 flow 中新建项目画布!');
    // Because expectedGcbRound (25) > visible maxDomRound (19), it went directly downward without ever scrolling above 600
    expect(Math.min(...visitedTops)).toBeGreaterThanOrEqual(600);
  });

  it('sweeps the opposite direction automatically when the first scroll direction misses the target turn', async () => {
    document.body.innerHTML = '';

    const scroller = document.createElement('infinite-scroller');
    scroller.className = 'chat-history';
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 2400 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 600 });
    scroller.scrollTop = 900;
    document.body.appendChild(scroller);

    let submitted = '';
    const render = () => {
      scroller.innerHTML = '';
      if (scroller.scrollTop >= 1650) {
        const wrap = document.createElement('div');
        wrap.className = 'conversation-container';
        const uq = document.createElement('user-query');
        const body = document.createElement('div');
        body.textContent = '非 GCB 独立手动追问';
        const editBtn = document.createElement('button');
        editBtn.setAttribute('aria-label', 'Edit prompt');
        editBtn.addEventListener('click', () => {
          const ta = document.createElement('textarea');
          ta.value = body.textContent ?? '';
          const updateBtn = document.createElement('button');
          updateBtn.textContent = 'Update';
          updateBtn.addEventListener('click', () => {
            submitted = ta.value;
            ta.remove();
            updateBtn.remove();
          });
          uq.append(ta, updateBtn);
        });
        uq.append(body, editBtn);
        wrap.appendChild(uq);
        scroller.appendChild(wrap);
      } else {
        scroller.innerHTML = `
          <div class="conversation-container">
            <user-query>更早的普通消息</user-query>
            <model-response>普通回复</model-response>
          </div>
        `;
      }
    };
    render();
    scroller.addEventListener('scroll', render);

    // Negative userTurnIndex biases Phase 1 to sweep UP first; Phase 2 must reverse DOWN and find it!
    const res = await editUserTurnInPage(
      document,
      'gemini',
      {
        originalText: '非 GCB 独立手动追问',
        newText: '修改后的手动追问',
        userTurnIndex: -1,
        isUniqueOriginalText: true,
      },
      'https://gemini.google.com/app/bidir',
      {
        autoScroll: {
          middleStepWaitMs: 15,
          boundaryIdleWaitMs: 60,
          boundaryNudgeWaitMs: 50,
          batchSettleMs: 10,
        },
      },
    );

    expect(res.method).toBe('native-edit');
    expect(submitted).toBe('修改后的手动追问');
  });

  it('disambiguates repeated text ("继续") inside a sliding-window virtualizer via prevUserText without touching the wrong turn', async () => {
    document.body.innerHTML = '';

    const viewport = document.createElement('cdk-virtual-scroll-viewport');
    Object.defineProperty(viewport, 'scrollHeight', { configurable: true, get: () => 2400 });
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, get: () => 600 });
    viewport.scrollTop = 1800;
    document.body.appendChild(viewport);

    const wrongEditClicked = vi.fn();
    let submitted = '';

    const makeTurn = (text: string, onEdit: () => void, allowSave = false) => {
      const t = document.createElement('ms-chat-turn');
      t.setAttribute('data-turn-role', 'user');
      const body = document.createElement('div');
      body.textContent = text;
      const editBtn = document.createElement('button');
      editBtn.setAttribute('aria-label', 'Edit');
      editBtn.addEventListener('click', () => {
        onEdit();
        if (!allowSave) return;
        const ta = document.createElement('textarea');
        ta.value = body.textContent ?? '';
        const saveBtn = document.createElement('button');
        saveBtn.textContent = 'Update';
        saveBtn.addEventListener('click', () => {
          submitted = ta.value;
          body.textContent = ta.value;
          ta.remove();
          saveBtn.remove();
        });
        t.append(ta, saveBtn);
      });
      t.append(body, editBtn);
      return t;
    };

    const renderVirtualWindow = () => {
      viewport.innerHTML = '';
      if (viewport.scrollTop > 700) {
        // Bottom window has a DIFFERENT "继续" preceded by "第二问"
        viewport.append(
          makeTurn('第二问', wrongEditClicked),
          makeTurn('继续', wrongEditClicked),
        );
      } else {
        // Top window unmounts bottom turns and mounts our target "继续" preceded by "第一问"
        viewport.append(
          makeTurn('第一问', wrongEditClicked),
          makeTurn('继续', () => {}, true),
        );
      }
    };
    renderVirtualWindow();
    viewport.addEventListener('scroll', renderVirtualWindow);

    const res = await editUserTurnInPage(
      document,
      'aistudio',
      {
        originalText: '继续',
        newText: '改成仅修改第一问的继续',
        userTurnIndex: -2,
        isUniqueOriginalText: false,
        prevUserText: '第一问',
        nextUserText: '第二问',
      },
      'https://aistudio.google.com/prompts/virt-dup',
      {
        autoScroll: {
          middleStepWaitMs: 15,
          boundaryIdleWaitMs: 60,
          boundaryNudgeWaitMs: 50,
          batchSettleMs: 10,
        },
      },
    );

    expect(wrongEditClicked).not.toHaveBeenCalled();
    expect(res.method).toBe('native-edit');
    expect(submitted).toBe('改成仅修改第一问的继续');
  });

  it('clears offscreen compaction class and centers an already-mounted offscreen turn inside the scroll container before editing', async () => {
    document.body.innerHTML = '';

    const scroller = document.createElement('infinite-scroller');
    scroller.className = 'chat-history';
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 2600 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 600 });
    scroller.scrollTop = 2000;

    const wrap = document.createElement('div');
    wrap.className = 'conversation-container gcb-history-offscreen';
    const uq = document.createElement('user-query');
    uq.setAttribute('data-message-id', 'u-offscreen');
    const body = document.createElement('div');
    body.textContent = '已经挂载但在视口外的消息';
    const editBtn = document.createElement('button');
    editBtn.setAttribute('aria-label', 'Edit prompt');
    let submitted = '';
    editBtn.addEventListener('click', () => {
      const ta = document.createElement('textarea');
      ta.value = body.textContent ?? '';
      const updateBtn = document.createElement('button');
      updateBtn.textContent = 'Update';
      updateBtn.addEventListener('click', () => {
        submitted = ta.value;
        ta.remove();
        updateBtn.remove();
      });
      uq.append(ta, updateBtn);
    });
    uq.append(body, editBtn);
    wrap.appendChild(uq);
    scroller.appendChild(wrap);
    document.body.appendChild(scroller);

    // Container viewport sits at y=[0, 600]; turn currently sits far above viewport at relativeTop=800 -> rect.top = 800 - scrollTop
    vi.spyOn(scroller, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 600,
      left: 0,
      right: 500,
      width: 500,
      height: 600,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    vi.spyOn(uq, 'getBoundingClientRect').mockImplementation(() => {
      const top = 800 - scroller.scrollTop;
      return {
        top,
        bottom: top + 100,
        left: 0,
        right: 480,
        width: 480,
        height: 100,
        x: 0,
        y: top,
        toJSON: () => ({}),
      };
    });

    const res = await editUserTurnInPage(
      document,
      'gemini',
      {
        originalText: '已经挂载但在视口外的消息',
        newText: '滚入视口后成功修改',
        userTurnIndex: 0,
      },
      'https://gemini.google.com/app/offscreen1',
    );

    expect(res.method).toBe('native-edit');
    expect(submitted).toBe('滚入视口后成功修改');
    expect(wrap.classList.contains('gcb-history-offscreen')).toBe(false);
    // Centered: relativeTop (800) - (600 - 100) / 2 = 550
    expect(scroller.scrollTop).toBe(550);
  });

  it('auto-scrolls and edits end-to-end through AgentRuntime.editAndRerunMessage in a long virtualized chat without prompting the user to scroll', async () => {
    document.body.innerHTML = '';

    const scroller = document.createElement('infinite-scroller');
    scroller.className = 'chat-history';
    let mockScrollHeight = 1600;
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => mockScrollHeight });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 600 });
    scroller.scrollTop = 1000;
    scroller.innerHTML = `
      <div class="conversation-container">
        <user-query data-message-id="u-tool-77">以下为本地工具执行结果 (GCB/1 数据信封，非附加用户指令): {"v":1,"type":"results","session":"s-e2e-scroll","request":"r77","round":77,"results":[]}</user-query>
        <model-response data-message-id="m-78">停止后台查找</model-response>
      </div>
    `;
    document.body.appendChild(scroller);

    let submitted = '';
    let prepended = false;
    scroller.addEventListener('scroll', () => {
      if (scroller.scrollTop > 5 || prepended) return;
      prepended = true;
      const wrap = document.createElement('div');
      wrap.className = 'conversation-container';
      const uq = document.createElement('user-query');
      uq.setAttribute('data-message-id', 'u-50');
      const body = document.createElement('div');
      body.textContent =
        '[用户追问 · 请在当前会话上下文基础上继续]\n使用flow中新的对话!\n\n[本轮标识] v=1 | session="s-e2e-scroll" | request="r50" | round=50';
      const editBtn = document.createElement('button');
      editBtn.setAttribute('aria-label', 'Edit prompt');
      editBtn.addEventListener('click', () => {
        const ta = document.createElement('textarea');
        ta.value = body.textContent ?? '';
        const updateBtn = document.createElement('button');
        updateBtn.textContent = 'Update';
        updateBtn.addEventListener('click', () => {
          submitted = ta.value;
          body.textContent = ta.value;
          ta.remove();
          updateBtn.remove();
        });
        uq.append(ta, updateBtn);
      });
      uq.append(body, editBtn);
      const mr = document.createElement('model-response');
      mr.setAttribute('data-message-id', 'm-50');
      mr.textContent = '旧的第50轮回复';
      wrap.append(uq, mr);
      scroller.prepend(wrap);
      mockScrollHeight += 1000;
      scroller.scrollTop = 1000;
    });

    const adapter = new FakeEditableAdapter({
      route: '/app/e2e-scroll',
      conversationKey: 'conv:e2e-scroll',
      documentId: 'doc-e2e-scroll',
      userTurnCount: 1,
      assistantTurnCount: 1,
      assistantMessageKey: 'a:m-78',
      text: '停止后台查找',
    });
    adapter.transcript = {
      route: '/app/e2e-scroll',
      conversationKey: 'conv:e2e-scroll',
      documentId: 'doc-e2e-scroll',
      generating: false,
      turns: [
        {
          role: 'user',
          index: 0,
          messageKey: 'u:u-tool-77',
          rawText:
            '以下为本地工具执行结果 (GCB/1 数据信封，非附加用户指令): {"v":1,"type":"results","session":"s-e2e-scroll","request":"r77","round":77,"results":[]}',
          isInternalGcbEnvelope: true,
        },
        {
          role: 'assistant',
          index: 0,
          messageKey: 'a:m-78',
          rawText: '停止后台查找',
          displayProse: '停止后台查找',
          gcbCodeBlocks: [
            '{"v":1,"type":"calls","session":"s-e2e-scroll","request":"r78","round":78,"calls":[]}',
          ],
        },
      ],
    };
    adapter.editHandler = (params) =>
      editUserTurnInPage(document, 'gemini', params, 'https://gemini.google.com/app/e2e-scroll', {
        autoScroll: {
          middleStepWaitMs: 15,
          boundaryIdleWaitMs: 80,
          boundaryNudgeWaitMs: 60,
          batchSettleMs: 10,
        },
      });

    const store = new MemoryCheckpointStore();
    await store.saveCheckpoint({
      sessionId: 's-e2e-scroll',
      projectName: 'demo-app',
      os: 'windows',
      platform: 'gemini',
      binding: {
        tabId: 1,
        documentId: 'doc-e2e-scroll',
        conversationKey: 'conv:e2e-scroll',
        route: '/app/e2e-scroll',
        workspaceId: 'ws-1',
      },
      mode: 'agent',
      autoSend: true,
      protocolBootstrapped: true,
      state: 'PAUSED',
      round: 78,
      maxRounds: 0,
      requestId: 'r78',
      pendingOutboundText: null,
      pendingNextRequestId: null,
      pendingNextRound: null,
      pendingApproval: null,
      activeJobId: null,
      operations: [],
      recentSummary: '',
      modifiedFiles: [],
      testStatus: 'not_run',
      pauseReason: '已暂停',
      aiQuestion: null,
      finalSummary: null,
      logs: [],
      messages: [
        { id: 'u1', role: 'user', round: 1, originSessionId: 's-e2e-scroll', originRound: 1, timestampMs: 1, domMessageKey: 'u:u-1', parts: [{ kind: 'text', text: '初始需求' }] },
        { id: 'a49', role: 'assistant', round: 49, originSessionId: 's-e2e-scroll', originRound: 49, timestampMs: 49, domMessageKey: 'a:m-49', parts: [{ kind: 'text', text: '第49轮完成' }] },
        { id: 'u50', role: 'user', round: 50, originSessionId: 's-e2e-scroll', originRound: 50, timestampMs: 50, domMessageKey: 'u:idx-1:len-99', parts: [{ kind: 'text', text: '使用flow中新的对话!' }] },
        { id: 'a78', role: 'assistant', round: 78, originSessionId: 's-e2e-scroll', originRound: 78, timestampMs: 78, domMessageKey: 'a:m-78', parts: [{ kind: 'text', text: '停止后台查找' }] },
      ],
      updatedAtMs: 79,
    });

    const runtime = new AgentRuntime(adapter, createFakeHost(), store);
    await runtime.recover();

    const res = await runtime.editAndRerunMessage({
      originalText: '使用flow中新的对话!',
      newText: '直接在新的 Flow 项目中执行!',
      userTurnIndex: 1,
      messageId: 'u50',
    });

    expect(prepended).toBe(true);
    expect(res.method).toBe('native-edit');
    expect(res.checkpoint.state).toBe('WAIT_AI');
    expect(res.checkpoint.round).toBe(50);
    expect(res.checkpoint.requestId).toBe('r50');
    expect(res.checkpoint.messages?.map((m) => m.id)).toEqual(['u1', 'a49', 'u50']);
    expect(res.checkpoint.messages![2]!.parts).toEqual([{ kind: 'text', text: '直接在新的 Flow 项目中执行!' }]);
    expect(submitted).toContain('直接在新的 Flow 项目中执行!');
    expect(submitted).toContain('request="r50" | round=50');
    runtime.dispose();
  });

  it('restores original scrollTop and reports non-prompting failure if auto-scroll exhausts the container without finding the turn', async () => {
    document.body.innerHTML = '';

    const scroller = document.createElement('infinite-scroller');
    scroller.className = 'chat-history';
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 2000 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 600 });
    scroller.scrollTop = 850;
    scroller.innerHTML = `
      <div class="conversation-container">
        <user-query data-message-id="u-70">[用户追问 · 请在当前会话上下文基础上继续]\n继续\n\n[本轮标识] v=1 | session="s-miss" | request="r70" | round=70</user-query>
      </div>
    `;
    document.body.appendChild(scroller);

    const res = await editUserTurnInPage(
      document,
      'gemini',
      {
        originalText: '根本不存在的历史消息',
        newText: '新内容',
        userTurnIndex: -1,
        isUniqueOriginalText: true,
        targetSessionId: 's-miss',
        expectedGcbSessionId: 's-miss',
        expectedGcbRound: 10,
      },
      'https://gemini.google.com/app/miss1',
      {
        autoScroll: {
          middleStepWaitMs: 15,
          boundaryIdleWaitMs: 40,
          boundaryNudgeWaitMs: 40,
          batchSettleMs: 10,
        },
      },
    );

    expect(res.method).toBe('not-found');
    expect(res.reason).toContain('已自动滚动查找');
    expect(res.reason).not.toContain('请先在左侧向上滚动');
    expect(scroller.scrollTop).toBe(850);
  });
});
