// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  DomAIStudioAdapter,
  DomGeminiAdapter,
  extractAssistantDisplay,
  extractAssistantThinkingStatus,
  readAIStudioSnapshot,
  readDomSnapshot,
} from '../src/adapter';
import { AdapterEvent } from '../src/adapter/common/types';
import { AgentRuntime } from '../src/agent/loop';
import { computeStreamActivityFingerprint } from '../src/agent/retry-policy';
import { ToolClient } from '../src/native/client';
import { deriveTurnFeedback } from '../src/sidepanel/feedback-model';
import { CheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';
import { BridgeDashboardState } from '../src/runtime-messages';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';

class MemoryStore implements CheckpointStore {
  private latest: TaskCheckpoint | null = null;
  async saveCheckpoint(cp: TaskCheckpoint): Promise<void> {
    this.latest = structuredClone(cp);
  }
  async loadLatestCheckpoint(): Promise<TaskCheckpoint | null> {
    return this.latest ? structuredClone(this.latest) : null;
  }
  async loadCheckpoint(sessionId: string): Promise<TaskCheckpoint | null> {
    return this.latest?.sessionId === sessionId ? structuredClone(this.latest) : null;
  }
  async clearAll(): Promise<void> {
    this.latest = null;
  }
}

function createStubHost(): ToolClient {
  return {
    hello: vi.fn(async () => ({
      protocolVersion: 1,
      hostVersion: '0.2.0',
      os: 'windows',
      workspaces: [],
    })),
    listWorkspaces: vi.fn(async () => []),
    bindSession: vi.fn(async () => ({
      sessionId: 'sess-live-think',
      workspaceId: 'ws-1',
      projectName: 'gemini-coding-bridge',
      os: 'windows',
      mode: 'agent',
    })),
    closeSession: vi.fn(async () => undefined),
    executeTool: vi.fn(async () => ({ ok: true, data: {} })),
    exportLogs: vi.fn(async () => ({ session: null, entries: [] })),
    onDisconnect: vi.fn(() => () => undefined),
  } as unknown as ToolClient;
}

function createStubController(): WorkbenchController {
  return {
    openSetupPage: vi.fn(async () => undefined),
    openActivityPage: vi.fn(async () => undefined),
    focusGeminiTab: vi.fn(async () => undefined),
    pickWorkspace: vi.fn(async () => undefined),
    selectWorkspace: vi.fn(async () => undefined),
    revokeWorkspace: vi.fn(async () => undefined),
    updatePreferences: vi.fn(async () => undefined),
    startTask: vi.fn(async () => undefined),
    confirmSend: vi.fn(async () => undefined),
    decideApproval: vi.fn(async () => undefined),
    pause: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    resetSession: vi.fn(async () => undefined),
    enqueueSteering: vi.fn(async () => undefined),
    requestCompaction: vi.fn(async () => ''),
    restoreLatestCheckpoint: vi.fn(async () => [] as string[]),
  };
}

function makeDashboardState(cp: TaskCheckpoint | null): BridgeDashboardState {
  return {
    hostConnected: true,
    hostError: null,
    hostInfo: {
      hostName: 'gcb-host',
      hostVersion: '0.2.0',
      protocolVersion: 1,
      os: 'windows',
      arch: 'x86_64',
      maxFrameBytes: 262144,
      privilegeNotice: '',
      capabilities: [],
    },
    workspaces: [
      {
        workspaceId: 'ws-1',
        name: 'gemini-coding-bridge',
        displayHint: 'E:/repo',
        allowSendToGemini: true,
        lastUsedAtMs: 1000,
      },
    ],
    preferences: {
      mode: 'agent',
      approvalPolicy: 'ask',
      followUpBehavior: 'queue',
      autoSend: true,
      agentAllowedCommands: [],
      selectedWorkspaceId: 'ws-1',
      preferredPlatform: 'gemini',
    },
    activeTabGemini: {
      tabId: 1,
      platform: 'gemini',
      conversationKey: 'conv:ab451e75',
      documentId: 'doc-live-think',
      generating: cp?.state === 'WAIT_AI',
      hasDraft: false,
      boundToCurrentTab: true,
    },
    checkpoint: cp,
    activeTasks: [],
    recentSessions: [],
  };
}

describe('Live intermediate thinking status extraction (Gemini Web & AI Studio)', () => {
  it('extracts Gemini Neon live thought header text without leaking into text or displayProse', () => {
    window.history.replaceState({}, '', '/app/ab451e75');
    document.body.innerHTML = `
      <div class="conversation-container">
        <user-query><p>修复粘贴图片焦点抢占问题</p></user-query>
        <model-response id="resp-30">
          <div class="response-container">
            <model-thoughts>
              <div class="thoughts-header">
                <button data-test-id="thoughts-header-button" aria-expanded="false">
                  <mat-icon>progress_activity</mat-icon>
                  <span>••• Fixing image paste focus stealing</span>
                </button>
              </div>
            </model-thoughts>
          </div>
        </model-response>
      </div>
      <rich-textarea><div contenteditable="true" role="textbox"></div></rich-textarea>
      <button class="send-button stop" aria-label="Stop response">Stop</button>
    `;

    const snap = readDomSnapshot(document, window.location.href, 'doc-g1');
    expect(snap.generating).toBe(true);
    expect(snap.text).toBe('');
    expect(snap.displayProse).toBe('');
    expect(snap.thinkingStatus).toBe('Fixing image paste focus stealing');
    expect(snap.thinkingTextLength).toBeGreaterThan(10);
  });

  it('falls back to latest bold step heading inside collapsed model-thoughts when header only says Show thinking', () => {
    window.history.replaceState({}, '', '/app/ab451e75');
    document.body.innerHTML = `
      <div class="conversation-container">
        <user-query><p>继续修复</p></user-query>
        <model-response id="resp-31">
          <model-thoughts>
            <button data-test-id="thoughts-header-button" aria-expanded="false">Show thinking</button>
            <div data-test-id="thoughts-content" style="display: none" hidden>
              <p><strong>Analyzing workbench-host.ts</strong></p>
              <p>Inspecting overlay focus management and Shadow DOM iframe behavior.</p>
              <pre><code>{"v":1,"type":"calls"}</code></pre>
              <p><strong>Fixing image paste focus stealing</strong></p>
              <p>Updating composer-images.ts to preserve focus on second paste.</p>
            </div>
          </model-thoughts>
        </model-response>
      </div>
      <button class="send-button stop" aria-label="Stop response">Stop</button>
    `;

    const snap = readDomSnapshot(document, window.location.href, 'doc-g2');
    expect(snap.generating).toBe(true);
    expect(snap.text).toBe('');
    expect(snap.displayProse).toBe('');
    expect(snap.thinkingStatus).toBe('Fixing image paste focus stealing');
  });

  it('captures obfuscated-class thinking bar while stripping Answer now button from both displayProse and thinkingStatus', () => {
    window.history.replaceState({}, '', '/app/ab451e75');
    document.body.innerHTML = `
      <div class="conversation-container">
        <user-query><p>继续</p></user-query>
        <model-response id="resp-32">
          <div class="obf-wrapper-99">
            <button type="button" aria-expanded="false">Fixing image paste focus stealing</button>
          </div>
          <button type="button" class="obf-answer-now">Answer now</button>
        </model-response>
      </div>
      <button class="send-button stop" aria-label="Stop response">Stop</button>
    `;

    const resp = document.getElementById('resp-32')!;
    const display = extractAssistantDisplay(resp, true, ['pre code.language-gcb'], []);
    expect(display.displayProse).toBe('');

    const snap = readDomSnapshot(document, window.location.href, 'doc-g3');
    expect(snap.thinkingStatus).toBe('Fixing image paste focus stealing');

    // If ONLY "Answer now" is rendered with no status headline, thinkingStatus must stay null
    resp.innerHTML = `<button type="button" class="obf-answer-now">Answer now</button>`;
    const answerOnlySnap = readDomSnapshot(document, window.location.href, 'doc-g3');
    expect(answerOnlySnap.thinkingStatus).toBeNull();
    expect(answerOnlySnap.displayProse).toBe('');
  });

  it('handles aria-hidden animated visual status paired with screen-reader visually-hidden twin without duplication', () => {
    const turn = document.createElement('model-response');
    turn.innerHTML = `
      <div class="thinking-status">
        <span aria-hidden="true">••• Fixing image paste focus stealing</span>
        <span class="cdk-visually-hidden">Fixing image paste focus stealing</span>
      </div>
    `;
    expect(extractAssistantThinkingStatus(turn)).toBe('Fixing image paste focus stealing');
  });

  it('captures pending post-user thinking status before model-response mounts without leaking previous turn thoughts', () => {
    window.history.replaceState({}, '', '/app/ab451e75');
    document.body.innerHTML = `
      <div class="conversation-container">
        <user-query><p>上一轮请求</p></user-query>
        <model-response id="resp-29">
          <model-thoughts>
            <button data-test-id="thoughts-header-button">Old previous round thought</button>
          </model-thoughts>
          <p>上一轮回复完成</p>
        </model-response>
      </div>
      <div class="conversation-container">
        <user-query><p>[协议自愈提醒]</p></user-query>
        <div class="pending-status">
          <span>•••</span>
          <span>Fixing image paste focus stealing</span>
        </div>
      </div>
      <button class="send-button stop" aria-label="Stop response">Stop</button>
    `;

    const snap = readDomSnapshot(document, window.location.href, 'doc-g4');
    expect(snap.generating).toBe(true);
    expect(snap.pendingAssistantTurn).toBe(true);
    expect(snap.thinkingStatus).toBe('Fixing image paste focus stealing');
    expect(snap.thinkingStatus).not.toContain('Old previous round thought');
  });

  it('deduplicates AI Studio double thought-wrapper buttons into a single clean thinkingStatus while keeping displayProse empty', () => {
    window.history.replaceState({}, '', '/prompts/ais-think-1');
    document.body.innerHTML = `
      <ms-chat-turn id="u1" data-turn-role="user">
        <div class="user-prompt-container">排查问题</div>
      </ms-chat-turn>
      <ms-chat-turn id="m1" data-turn-role="model">
        <div class="turn-header">Model 8:00 AM</div>
        <div class="thought-wrapper">
          <button type="button" aria-expanded="false">Investigating hidden thought block interference</button>
          <button type="button" aria-expanded="false">Investigating hidden thought block interference</button>
          <span>13.6s</span>
        </div>
        <div>7:59 AM18.1s</div>
      </ms-chat-turn>
      <ms-run-button>
        <button class="stoppable" aria-label="Stop">Stop</button>
      </ms-run-button>
    `;

    const snap = readAIStudioSnapshot(document, window.location.href, 'doc-ais-1');
    expect(snap.generating).toBe(true);
    expect(snap.displayProse).toBe('');
    expect(snap.thinkingStatus).toBe('Investigating hidden thought block interference');
  });

  it('does not starve turn_streaming under continuous rapid DOM spinner mutations (max-wait debounce cap)', async () => {
    window.history.replaceState({}, '', '/app/ab451e75');
    document.body.innerHTML = `
      <div id="chat">
        <div class="conversation-container">
          <user-query><p>首轮</p></user-query>
        </div>
      </div>
      <rich-textarea><div contenteditable="true" role="textbox"></div></rich-textarea>
      <button class="send-button" aria-label="Send">Send</button>
    `;

    const adapter = new DomGeminiAdapter({
      doc: document,
      win: window,
      documentId: 'doc-debounce',
      debounceMs: 50,
      stabilityCheckMs: 40,
    });
    const events: AdapterEvent[] = [];
    const unsub = adapter.observe((ev) => events.push(ev));

    // Switch send button to stop state and append a thinking-only model-response
    const btn = document.querySelector<HTMLButtonElement>('button.send-button')!;
    btn.className = 'send-button stop';
    btn.setAttribute('aria-label', 'Stop response');

    const resp = document.createElement('model-response');
    resp.id = 'resp-live-1';
    resp.innerHTML = `
      <model-thoughts>
        <button data-test-id="thoughts-header-button">Fixing image paste focus stealing</button>
      </model-thoughts>
      <span id="spinner-dot" class="pulse-a"></span>
    `;
    document.querySelector('.conversation-container')!.appendChild(resp);

    // Continuously mutate spinner class every 15ms (faster than debounceMs=50ms!)
    const spinner = document.getElementById('spinner-dot')!;
    let tick = 0;
    const storm = setInterval(() => {
      tick += 1;
      spinner.className = tick % 2 === 0 ? 'pulse-a' : 'pulse-b';
    }, 15);

    try {
      await vi.waitFor(
        () => {
          const streamEv = events.find(
            (e) =>
              e.type === 'turn_streaming' &&
              e.snapshot.thinkingStatus === 'Fixing image paste focus stealing',
          );
          expect(streamEv).toBeDefined();
        },
        { timeout: 600, interval: 20 },
      );
    } finally {
      clearInterval(storm);
      unsub();
    }
  });

  it('streams live thinking transitions end-to-end from Gemini DOM -> AgentRuntime -> Workbench UI, then clears cleanly on completion', async () => {
    window.history.replaceState({}, '', '/app/ab451e75');
    document.body.innerHTML = `
      <div id="chat"></div>
      <rich-textarea><div contenteditable="true" role="textbox"></div></rich-textarea>
      <button class="send-button" aria-label="Send">Send</button>
      <div id="wb-root" data-gcb-ui="true"></div>
    `;

    const textbox = document.querySelector<HTMLElement>('[contenteditable="true"]')!;
    const sendBtn = document.querySelector<HTMLButtonElement>('button.send-button')!;
    sendBtn.addEventListener('click', () => {
      const txt = (textbox.textContent ?? '').trim();
      if (!txt) return;
      const turn = document.createElement('div');
      turn.className = 'conversation-container';
      turn.innerHTML = `<user-query><p>${txt}</p></user-query>`;
      document.getElementById('chat')!.appendChild(turn);
      textbox.textContent = '';
      sendBtn.className = 'send-button stop';
      sendBtn.setAttribute('aria-label', 'Stop response');
    });

    const adapter = new DomGeminiAdapter({
      doc: document,
      win: window,
      documentId: 'doc-live-think',
      debounceMs: 15,
      stabilityCheckMs: 30,
    });
    const runtime = new AgentRuntime(adapter, createStubHost(), new MemoryStore(), {
      aiPollIntervalMs: 500,
      aiTimeoutMs: 10_000,
    });

    const wbRoot = document.getElementById('wb-root')!;
    const ui = mountWorkbenchApp(wbRoot, createStubController());
    const unsubUi = runtime.subscribe((cp) => {
      ui.updateState(makeDashboardState(cp));
    });

    await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '修复图片粘贴焦点问题',
      mode: 'agent',
      autoSend: true,
      platform: 'gemini',
      sessionIdOverride: 'sess-live-think',
    });

    // Phase 1: Pending thinking indicator appears after user-query before model-response mounts
    const activeContainer = document.querySelector('.conversation-container')!;
    const pendingBar = document.createElement('div');
    pendingBar.className = 'pending-thinking-bar';
    pendingBar.innerHTML = `<span>••• Analyzing workbench-host.ts</span>`;
    activeContainer.appendChild(pendingBar);

    await vi.waitFor(
      () => {
        expect(runtime.getCheckpoint()?.streamingThought).toBe('Analyzing workbench-host.ts');
      },
      { timeout: 600, interval: 15 },
    );

    const thoughtEl1 = wbRoot.querySelector('[data-testid="wb-live-thought-status"]');
    expect(thoughtEl1?.textContent).toContain('Analyzing workbench-host.ts');
    const fb1 = deriveTurnFeedback(makeDashboardState(runtime.getCheckpoint()));
    expect(fb1.activityLine).toBe('Analyzing workbench-host.ts');

    // Phase 2: model-response mounts with updated model-thoughts headline
    pendingBar.remove();
    const modelResp = document.createElement('model-response');
    modelResp.id = 'resp-live-r1';
    modelResp.innerHTML = `
      <model-thoughts>
        <button data-test-id="thoughts-header-button" aria-expanded="false">
          Fixing image paste focus stealing
        </button>
      </model-thoughts>
    `;
    activeContainer.appendChild(modelResp);

    const fp1 = computeStreamActivityFingerprint({
      assistantTurnCount: 1,
      assistantMessageKey: 'a:resp-live-r1',
      text: '',
      gcbCodeBlocks: [],
      thinkingTextLength: 27,
      thinkingStatus: 'Analyzing workbench-host.ts',
    });
    const fp2 = computeStreamActivityFingerprint({
      assistantTurnCount: 1,
      assistantMessageKey: 'a:resp-live-r1',
      text: '',
      gcbCodeBlocks: [],
      thinkingTextLength: 27,
      thinkingStatus: 'Fixing image paste focus stealing',
    });
    expect(fp1).not.toBe(fp2);

    await vi.waitFor(
      () => {
        expect(runtime.getCheckpoint()?.streamingThought).toBe('Fixing image paste focus stealing');
      },
      { timeout: 600, interval: 15 },
    );

    const thoughtEl2 = wbRoot.querySelector('[data-testid="wb-live-thought-status"]');
    expect(thoughtEl2?.textContent).toContain('Fixing image paste focus stealing');
    expect(thoughtEl2?.querySelector('[data-testid="wb-gemini-loader"]')).not.toBeNull();

    // Phase 3: Model transitions to streaming actual prose
    const proseEl = document.createElement('div');
    proseEl.className = 'model-response-text';
    proseEl.innerHTML = `<p>已完成焦点保护分析，正在整理最终修改结果。</p>`;
    modelResp.appendChild(proseEl);

    await vi.waitFor(
      () => {
        expect(runtime.getCheckpoint()?.streamingText).toContain('已完成焦点保护分析');
      },
      { timeout: 600, interval: 15 },
    );
    expect(wbRoot.querySelector('[data-testid="wb-live-thought-status"]')).toBeNull();
    expect(wbRoot.querySelector('[data-testid="wb-live-streaming"] .md-body')?.textContent).toContain(
      '已完成焦点保护分析',
    );

    // Phase 4: Turn finishes with done GCB block; streamingThought is cleared & thoughts never pollute saved messages
    const donePayload = JSON.stringify({
      v: 1,
      type: 'done',
      session: 'sess-live-think',
      request: runtime.getCheckpoint()!.requestId,
      round: 1,
      summary: '已完成焦点保护修复',
    });
    const codeBlock = document.createElement('code-block');
    codeBlock.setAttribute('data-lang', 'gcb');
    codeBlock.innerHTML = `<pre>${donePayload}</pre>`;
    modelResp.appendChild(codeBlock);
    sendBtn.className = 'send-button';
    sendBtn.setAttribute('aria-label', 'Send');

    await vi.waitFor(
      () => {
        expect(runtime.getCheckpoint()?.state).toBe('COMPLETED');
      },
      { timeout: 1000, interval: 20 },
    );

    const finalCp = runtime.getCheckpoint()!;
    expect(finalCp.streamingThought).toBeNull();
    expect(finalCp.streamingText).toBeNull();
    const assistantTexts = (finalCp.messages ?? [])
      .filter((m) => m.role === 'assistant')
      .flatMap((m) => m.parts)
      .filter((p): p is { kind: 'text'; text: string } => p.kind === 'text')
      .map((p) => p.text)
      .join('\n');
    expect(assistantTexts).not.toContain('Fixing image paste focus stealing');
    expect(assistantTexts).not.toContain('Analyzing workbench-host.ts');

    unsubUi();
    runtime.dispose();
  });

  it('emits AI Studio turn_streaming during pure thinking turns and updates streamingThought cleanly', async () => {
    window.history.replaceState({}, '', '/prompts/ais-live-think');
    document.body.innerHTML = `
      <main id="chat"></main>
      <ms-prompt-box><textarea class="textarea" aria-label="Enter a prompt"></textarea></ms-prompt-box>
      <ms-run-button><button aria-label="Run">Run</button></ms-run-button>
    `;
    const textarea = document.querySelector<HTMLTextAreaElement>('ms-prompt-box textarea')!;
    const runBtn = document.querySelector<HTMLButtonElement>('ms-run-button button')!;
    runBtn.addEventListener('click', () => {
      const u = document.createElement('ms-chat-turn');
      u.setAttribute('data-turn-role', 'user');
      u.textContent = textarea.value;
      document.getElementById('chat')!.appendChild(u);
      textarea.value = '';
      runBtn.classList.add('stoppable');
      runBtn.setAttribute('aria-label', 'Stop');
    });

    const adapter = new DomAIStudioAdapter({
      doc: document,
      win: window,
      documentId: 'doc-ais-live',
      debounceMs: 15,
      stabilityCheckMs: 30,
    });
    const events: AdapterEvent[] = [];
    const unsub = adapter.observe((ev) => events.push(ev));

    await adapter.send('排查思考状态', {
      documentId: 'doc-ais-live',
      conversationKey: 'aistudio:prompt:ais-live-think',
    });

    const modelTurn = document.createElement('ms-chat-turn');
    modelTurn.setAttribute('data-turn-role', 'model');
    modelTurn.innerHTML = `
      <div class="thought-wrapper">
        <button type="button" aria-expanded="false">Investigating hidden thought block interference</button>
        <button type="button" aria-expanded="false">Investigating hidden thought block interference</button>
        <span>4.2s</span>
      </div>
    `;
    document.getElementById('chat')!.appendChild(modelTurn);

    await vi.waitFor(
      () => {
        const ev = events.find(
          (e) =>
            e.type === 'turn_streaming' &&
            e.snapshot.thinkingStatus === 'Investigating hidden thought block interference',
        );
        expect(ev).toBeDefined();
      },
      { timeout: 600, interval: 15 },
    );

    unsub();
  });

  it('preserves spaces across inline connector status spans/icons (e.g. Connecting to GitHub MCP Server) and keeps tool-call-step out of displayProse', () => {
    window.history.replaceState({}, '', '/app/ab451e75');
    document.body.innerHTML = `
      <div class="conversation-container">
        <user-query><p>检查发布状态</p></user-query>
        <model-response id="resp-mcp-1">
          <tool-call-step data-status="running">
            <span>Connecting to</span><mat-icon>extension</mat-icon><span>GitHub MCP Server</span>
          </tool-call-step>
        </model-response>
      </div>
      <button class="send-button stop" aria-label="Stop response">Stop</button>
    `;

    const snap1 = readDomSnapshot(document, window.location.href, 'doc-mcp-1');
    expect(snap1.generating).toBe(true);
    expect(snap1.cloudToolBusy).toBe(true);
    expect(snap1.displayProse).toBe('');
    expect(snap1.thinkingStatus).toBe('Connecting to GitHub MCP Server');

    // Also covers flex sibling spans without an icon in between and glued template text
    const resp = document.getElementById('resp-mcp-1')!;
    resp.innerHTML = `
      <div class="thinking-status">
        <span>Connecting to</span><span>GitHub MCP Server</span>
      </div>
    `;
    expect(extractAssistantThinkingStatus(resp)).toBe('Connecting to GitHub MCP Server');

    resp.innerHTML = `<div class="thinking-status">Connecting toGitHub MCP Server</div>`;
    expect(extractAssistantThinkingStatus(resp)).toBe('Connecting to GitHub MCP Server');
  });
});
