import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mountSidePanelApp } from '../entrypoints/sidepanel/ui';
import { AdapterEvent, DomGeminiAdapter } from '../src/adapter';
import { BridgeDashboardState } from '../src/runtime-messages';

function setupMockGeminiDom(options?: {
  lang?: 'zh' | 'en';
  initialDraft?: string;
  generating?: boolean;
}) {
  const isZh = (options?.lang ?? 'zh') === 'zh';
  document.body.innerHTML = `
    <main>
      <div id="conversation">
        <user-query data-message-id="u-0">你好</user-query>
        <model-response data-message-id="a-0">你好，请问需要处理什么代码？</model-response>
      </div>
      <rich-textarea>
        <div role="textbox" contenteditable="true">${options?.initialDraft ?? ''}</div>
      </rich-textarea>
      <button aria-label="${isZh ? '发送消息' : 'Send message'}">Send</button>
      <button id="stop-btn" aria-label="${isZh ? '停止生成' : 'Stop response'}" ${
        options?.generating ? '' : 'hidden'
      }>Stop</button>
    </main>
  `;

  const sendBtn = document.querySelector<HTMLButtonElement>('button[aria-label*="发送"], button[aria-label*="Send"]')!;
  const textbox = document.querySelector<HTMLElement>('[role="textbox"]')!;
  sendBtn.addEventListener('click', () => {
    const val = (textbox.textContent ?? '').trim();
    if (!val) return;
    const u = document.createElement('user-query');
    u.setAttribute('data-message-id', `u-${Date.now()}`);
    u.textContent = val;
    document.getElementById('conversation')!.appendChild(u);
    textbox.textContent = '';
  });
}

describe('DomGeminiAdapter & Side Panel Minimalist UI Safety', () => {
  beforeEach(() => {
    window.history.replaceState({}, '', '/app/chat-alpha');
  });

  it('protects non-empty user draft in composer and refuses to overwrite', async () => {
    setupMockGeminiDom({ lang: 'zh', initialDraft: '我写了一半的草稿，不要覆盖！' });
    const adapter = new DomGeminiAdapter({
      doc: document,
      win: window,
      documentId: 'doc-1',
    });

    const receipt = await adapter.send('自动任务消息', {
      documentId: 'doc-1',
      conversationKey: 'conv:chat-alpha',
    });

    expect(receipt.ok).toBe(false);
    expect(receipt.error?.code).toBe('USER_REJECTED');
    expect(document.querySelector('[role="textbox"]')?.textContent).toBe(
      '我写了一半的草稿，不要覆盖！',
    );
  });

  it('waits for streaming completion AND fence closure before firing turn_completed', async () => {
    setupMockGeminiDom({ lang: 'en', generating: false });
    const adapter = new DomGeminiAdapter({
      doc: document,
      win: window,
      documentId: 'doc-2',
      debounceMs: 15,
      stabilityCheckMs: 25,
    });

    const events: AdapterEvent[] = [];
    const unsubscribe = adapter.observe((e) => events.push(e));

    const sendRes = await adapter.send('Run project_info', {
      documentId: 'doc-2',
      conversationKey: 'conv:chat-alpha',
    });
    expect(sendRes.ok).toBe(true);

    const stopBtn = document.getElementById('stop-btn')!;
    stopBtn.removeAttribute('hidden');
    const respEl = document.createElement('model-response');
    respEl.setAttribute('data-message-id', 'a-1');
    respEl.textContent = '```gcb\n{"v":1,"type":"calls"';
    document.getElementById('conversation')!.appendChild(respEl);

    await new Promise((r) => setTimeout(r, 70));
    expect(events.some((e) => e.type === 'turn_completed')).toBe(false);

    stopBtn.setAttribute('hidden', '');
    respEl.setAttribute('data-Update', '1');
    await new Promise((r) => setTimeout(r, 70));
    expect(events.some((e) => e.type === 'turn_completed')).toBe(false);

    respEl.textContent =
      '```gcb\n{"v":1,"type":"done","session":"s1","request":"r1","round":1,"summary":"ok"}\n```';
    await vi.waitFor(
      () => {
        expect(events.filter((e) => e.type === 'turn_completed')).toHaveLength(1);
      },
      { timeout: 600, interval: 15 },
    );

    const completedEvents = events.filter((e) => e.type === 'turn_completed');
    expect(completedEvents).toHaveLength(1);
    unsubscribe();
  });

  it('renders untrusted model/command strings via textContent without XSS and hides detailed cards by default', () => {
    const root = document.createElement('div');
    const noop = async () => undefined;
    const app = mountSidePanelApp(root, {
      checkConnection: noop,
      pickWorkspace: noop,
      selectWorkspace: noop,
      revokeWorkspace: noop,
      updatePreferences: noop,
      startTask: noop,
      confirmSend: noop,
      sendProtocolReminder: noop,
      decideApproval: noop,
      pause: noop,
      resume: noop,
      stop: noop,
      exportLogs: async () => '{}',
      clearLogs: noop,
    });

    const xssPayload = '<img src=x onerror="window.__xss=1">';
    const mockState: BridgeDashboardState = {
      hostConnected: true,
      hostError: null,
      hostInfo: null,
      workspaces: [
        {
          workspaceId: 'ws-1',
          name: 'my-java-app',
          displayHint: '.../dev/my-java-app',
          allowSendToGemini: true,
          lastUsedAtMs: Date.now(),
        },
      ],
      preferences: {
        mode: 'edit',
        autoSend: false,
        selectedWorkspaceId: 'ws-1',
        agentAllowedCommands: [],
      },
      activeTabGemini: {
        tabId: 1,
        conversationKey: 'conv:chat-alpha',
        documentId: 'doc-1',
        generating: false,
        hasDraft: false,
      },
      checkpoint: {
        sessionId: 's-1',
        projectName: 'my-java-app',
        os: 'windows',
        binding: {
          tabId: 1,
          documentId: 'doc-1',
          conversationKey: 'conv:chat-alpha',
          workspaceId: 'ws-1',
        },
        mode: 'edit',
        autoSend: false,
        state: 'APPROVAL',
        round: 4,
        maxRounds: 30,
        requestId: 'r4',
        pendingOutboundText: null,
        pendingNextRequestId: null,
        pendingNextRound: null,
        pendingApproval: {
          callId: 'c1',
          operationId: 'op-1',
          toolName: 'run_command',
          args: { program: 'mvn.cmd', args: ['test'] },
          preview: {
            operationId: 'op-1',
            tool: 'run_command',
            requiresApproval: true,
            summary: `执行 mvn test ${xssPayload}`,
            command: 'mvn.cmd test',
            cwd: '.',
            expectedHashes: [],
            risks: [],
          },
        },
        activeJobId: null,
        operations: [],
        recentSummary: '读取/搜索 3 项 · 修改 1 个文件',
        modifiedFiles: ['src/Main.java'],
        testStatus: 'failed',
        pauseReason: null,
        aiQuestion: null,
        finalSummary: null,
        logs: [],
        updatedAtMs: Date.now(),
      },
    };

    app.updateState(mockState);

    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('[data-testid="drawer-details"]')).toBeNull();
    expect(root.querySelector('[data-testid="card-approval"]')?.textContent).toContain(xssPayload);
  });
});
