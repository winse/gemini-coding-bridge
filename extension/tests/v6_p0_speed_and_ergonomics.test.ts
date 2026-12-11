import { describe, expect, it, vi } from 'vitest';
import { DomGeminiAdapter } from '../src/adapter/gemini/adapter';
import { DomAIStudioAdapter } from '../src/adapter/aistudio/adapter';
import { encodeResultsEnvelope } from '../src/protocol/encoder';
import { buildInitialTaskPrompt, buildTurnProtocolFooter } from '../src/protocol/prompt';
import { AgentRuntime } from '../src/agent/loop';
import type { PlatformAdapter, AdapterEvent, ConversationSnapshot, SendReceipt } from '../src/adapter';
import type { ToolClient, WorkspaceBootstrapSnapshot } from '../src/native/client';

describe('V6 Phase P0: Bootstrap Snapshot, Fast-Path Completion, Compact Footer & run_command Background Promotion', () => {
  it('injects WorkspaceBootstrapSnapshot into buildInitialTaskPrompt and uses compact single-line footer in encodeResultsEnvelope', () => {
    const bootstrap: WorkspaceBootstrapSnapshot = {
      projectName: 'gcb-demo',
      os: 'linux',
      languages: ['TypeScript', 'Rust (Cargo)'],
      scripts: ['npm run test', 'npm run typecheck'],
      tree: ['src/', 'src/index.ts', 'package.json'],
      git: { branch: 'main', status: ['M src/index.ts'] },
      instructions: {
        path: 'AGENTS.md',
        content: '# Rules\nKeep edits minimal.',
        truncated: false,
      },
    };

    const prompt = buildInitialTaskPrompt({
      session: 's-p0',
      request: 'r1',
      round: 1,
      projectName: 'gcb-demo',
      os: 'linux',
      userTask: 'Fix bug in index.ts',
      bootstrap,
    });

    expect(prompt).toContain('[工作区快照（已预加载，无需重复调用 project_info / 顶层 list_files）]');
    expect(prompt).toContain('npm run test');
    expect(prompt).toContain('分支=main');
    expect(prompt).toContain('[项目规范 AGENTS.md]');
    expect(prompt).toContain('工具轮极简静默');
    expect(prompt).not.toContain('前 1-3 轮');

    const compactFooter = buildTurnProtocolFooter({
      session: 's-p0',
      request: 'r2',
      round: 2,
      label: '下轮回显标识',
      compact: true,
    });
    expect(compactFooter.split('\n')).toHaveLength(1);
    expect(compactFooter).toContain('切勿仅输出纯文本');

    const encoded = encodeResultsEnvelope({
      session: 's-p0',
      request: 'r1',
      round: 1,
      nextRequest: 'r2',
      nextRound: 2,
      results: [{ id: 'c1', ok: true, data: { ok: true } }],
    });
    const footerLines = encoded.formattedMessage.split('```\n')[1]!.trim().split('\n');
    expect(footerLines).toHaveLength(1);
  });

  it('DomGeminiAdapter triggers fast-path completion (~40ms) for a single closed gcb envelope', async () => {
    window.history.replaceState({}, '', '/app/p0-fast');
    document.body.innerHTML = `
      <main>
        <div id="conversation">
          <user-query data-message-id="u-0">hi</user-query>
          <model-response data-message-id="a-0">hello</model-response>
        </div>
        <rich-textarea><div role="textbox" contenteditable="true"></div></rich-textarea>
        <button aria-label="Send message">Send</button>
        <button id="stop-btn" aria-label="Stop response" hidden>Stop</button>
      </main>
    `;
    const sendBtn = document.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!;
    const textbox = document.querySelector<HTMLElement>('[role="textbox"]')!;
    sendBtn.addEventListener('click', () => {
      const u = document.createElement('user-query');
      u.setAttribute('data-message-id', `u-${Date.now()}`);
      u.textContent = textbox.textContent ?? '';
      document.getElementById('conversation')!.appendChild(u);
      textbox.textContent = '';
    });

    // Explicitly set large stabilityCheckMs=800 to prove fast-path caps it to 40ms
    const adapter = new DomGeminiAdapter({
      doc: document,
      win: window,
      documentId: 'doc-p0',
      debounceMs: 15,
      stabilityCheckMs: 800,
    });
    const events: AdapterEvent[] = [];
    const unsub = adapter.observe((e) => events.push(e));
    const sendRes = await adapter.send('start', { documentId: 'doc-p0', conversationKey: 'conv:p0-fast' });
    expect(sendRes.ok).toBe(true);

    const startedAt = Date.now();
    const resp = document.createElement('model-response');
    resp.setAttribute('data-message-id', 'a-1');
    resp.textContent = '```gcb\n{"v":1,"type":"done","session":"s","request":"r1","round":1,"summary":"ok"}\n```';
    document.getElementById('conversation')!.appendChild(resp);

    await vi.waitFor(
      () => {
        expect(events.some((e) => e.type === 'turn_completed')).toBe(true);
      },
      { timeout: 350, interval: 10 },
    );
    expect(Date.now() - startedAt).toBeLessThan(350);
    unsub();
  });

  it('DomAIStudioAdapter triggers fast-path completion (~50ms) for a single closed gcb envelope', async () => {
    window.history.replaceState({}, '', '/prompts/p0-fast-ai');
    document.body.innerHTML = `
      <main>
        <div id="chat">
          <ms-chat-turn data-turn-role="user">hi</ms-chat-turn>
          <ms-chat-turn data-turn-role="model">hello</ms-chat-turn>
        </div>
        <ms-prompt-box><textarea aria-label="Type something"></textarea></ms-prompt-box>
        <ms-run-button><button class="run-button" aria-label="Run">Run</button></ms-run-button>
      </main>
    `;
    const runBtn = document.querySelector<HTMLButtonElement>('ms-run-button button')!;
    const ta = document.querySelector<HTMLTextAreaElement>('ms-prompt-box textarea')!;
    runBtn.addEventListener('click', () => {
      const turn = document.createElement('ms-chat-turn');
      turn.setAttribute('data-turn-role', 'user');
      turn.textContent = ta.value;
      document.getElementById('chat')!.appendChild(turn);
      ta.value = '';
    });

    const adapter = new DomAIStudioAdapter({
      doc: document,
      win: window,
      documentId: 'ai-p0',
      debounceMs: 15,
      stabilityCheckMs: 900,
    });
    const events: AdapterEvent[] = [];
    const unsub = adapter.observe((e) => events.push(e));
    const initSnap = await adapter.snapshot();
    const sendRes = await adapter.send('start', { documentId: 'ai-p0', conversationKey: initSnap.conversationKey });
    expect(sendRes.ok).toBe(true);

    const startedAt = Date.now();
    const modelTurn = document.createElement('ms-chat-turn');
    modelTurn.setAttribute('data-turn-role', 'model');
    modelTurn.innerHTML =
      '<pre><code class="language-gcb">{"v":1,"type":"done","session":"s","request":"r1","round":1,"summary":"ok"}</code></pre>';
    document.getElementById('chat')!.appendChild(modelTurn);

    await vi.waitFor(
      () => {
        expect(events.some((e) => e.type === 'turn_completed')).toBe(true);
      },
      { timeout: 380, interval: 10 },
    );
    expect(Date.now() - startedAt).toBeLessThan(380);
    unsub();
  });

  it('automatically registers run_command with JobReactor when host promotes a slow command to background running=true', async () => {
    let listener: ((e: AdapterEvent) => void) | null = null;
    const sentMessages: string[] = [];
    const snap: ConversationSnapshot = {
      documentId: 'doc-job',
      conversationKey: 'conv:job-test',
      route: '/app/job-test',
      generating: false,
      platformBlocked: false,
      draft: '',
      userTurnCount: 0,
      assistantTurnCount: 0,
      userMessageKey: null,
      assistantMessageKey: null,
      text: '',
      displayProse: '',
      gcbCodeBlocks: [],
      error: null,
    };
    const adapter: PlatformAdapter = {
      snapshot: async () => ({ ...snap }),
      send: async (text): Promise<SendReceipt> => {
        sentMessages.push(text);
        return {
          ok: true,
          submittedAtMs: Date.now(),
          userMessageKey: `u-${sentMessages.length}`,
          assistantBaselineKey: snap.assistantMessageKey,
          assistantBaselineCount: snap.assistantTurnCount,
        };
      },
      stopGeneration: async () => {},
      markTurnBaseline: () => {},
      observe: (cb) => {
        listener = cb;
        return () => {
          listener = null;
        };
      },
    };

    let pollCount = 0;
    const host = {
      hello: async () => ({
        hostName: 'gcb-host',
        hostVersion: '0.2.1',
        protocolVersion: 1,
        os: 'linux',
        arch: 'x86_64',
        maxFrameBytes: 256 * 1024,
        privilegeNotice: '',
        capabilities: [],
      }),
      health: async () => ({ ok: true }),
      pickWorkspace: async () => {
        throw new Error('unused');
      },
      listWorkspaces: async () => [],
      revokeWorkspace: async () => {},
      bindSession: async () => ({
        projectName: 'demo-proj',
        bootstrap: { projectName: 'demo-proj', languages: ['TypeScript'], tree: ['src/'] },
      }),
      closeSession: async () => {},
      previewTool: async () => ({
        operationId: 'op-1',
        tool: 'run_command' as const,
        requiresApproval: false,
        summary: 'cargo test',
        expectedHashes: [],
        risks: [],
      }),
      approveTool: async () => ({ approvalId: 'app-1', expiresAtMs: Date.now() + 60_000 }),
      callTool: async () => ({
        jobId: 'job-bg-42',
        status: 'running',
        running: true,
        promotedToBackground: true,
        timedOut: false,
        stdout: 'Compiling...',
        stderr: '',
        stdoutCursor: 12,
        stderrCursor: 0,
      }),
      pollJob: async () => {
        pollCount += 1;
        return {
          jobId: 'job-bg-42',
          status: 'exited',
          running: false,
          exitCode: 0,
          stdout: 'test result: ok',
          stderr: '',
          stdoutCursor: 27,
          stderrCursor: 0,
        };
      },
      stopJob: async () => ({ stopped: true }),
      operationStatus: async () => ({ operationId: 'op-1', found: false, state: 'NOT_FOUND' as const }),
      exportLogs: async () => ({ dataDirHint: '', operations: [] }),
      clearLogs: async () => ({}),
      onDisconnect: () => () => {},
    } as unknown as ToolClient;

    const store = {
      saveCheckpoint: async () => {},
      loadCheckpoint: async () => null,
      listCheckpoints: async () => [],
      deleteCheckpoint: async () => {},
    };
    const runtime = new AgentRuntime(adapter, host, store as never);
    runtime.setUiPanelConnected(true);
    await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      mode: 'agent',
      autoSend: true,
      userTask: 'Run slow cargo test',
    });

    const cp = runtime.getCheckpoint()!;
    // Initial prompt should contain bootstrap snapshot
    expect(sentMessages[0]).toContain('[工作区快照');

    // Model calls run_command
    listener!({
      type: 'turn_completed',
      snapshot: {
        ...snap,
        assistantTurnCount: 1,
        assistantMessageKey: 'a-1',
        text: `\`\`\`gcb\n${JSON.stringify({
          v: 1,
          type: 'calls',
          session: cp.sessionId,
          request: cp.requestId,
          round: 1,
          calls: [{ id: 'c1', name: 'run_command', args: { program: 'cargo', args: ['test'] } }],
        })}\n\`\`\``,
        gcbCodeBlocks: [
          JSON.stringify({
            v: 1,
            type: 'calls',
            session: cp.sessionId,
            request: cp.requestId,
            round: 1,
            calls: [{ id: 'c1', name: 'run_command', args: { program: 'cargo', args: ['test'] } }],
          }),
        ],
      },
    });

    await vi.waitFor(
      () => {
        expect(sentMessages.length).toBeGreaterThanOrEqual(2);
      },
      { timeout: 1000 },
    );

    // Result envelope should carry the background auto-delivery note
    expect(sentMessages[1]).toContain('auto-delivered to mailbox');
    // JobReactor should have registered job-bg-42 and polled it automatically
    await vi.waitFor(
      () => {
        expect(pollCount).toBeGreaterThanOrEqual(1);
      },
      { timeout: 2500 },
    );
    await runtime.dispose();
  });
});
