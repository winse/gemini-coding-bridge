// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isThinkingOnlyPlaceholderText,
  stripTurnMetadataTimestampLines,
} from '../src/adapter/common/display';
import { readAIStudioSnapshot } from '../src/adapter/aistudio/reader';
import { DomGeminiAdapter } from '../src/adapter/gemini/adapter';
import { readConversationTranscript, readDomSnapshot } from '../src/adapter/gemini/reader';
import { sendMessageToGemini } from '../src/adapter/gemini/sender';
import { classifySendFailure } from '../src/agent/retry-policy';
import {
  buildAutoPlainTextReminderPrompt,
  buildMissingEnvelopeGuidance,
} from '../src/protocol/drift-detector';
import {
  buildInitialTaskPrompt,
  buildProtocolReminderPrompt,
  buildSubagentTaskPrompt,
  buildTurnProtocolFooter,
} from '../src/protocol/prompt';
import { stripRenderedGcbBlocks } from '../src/protocol/streaming-filter';
import { classifyDomUserTurn } from '../src/storage/history-sync';

describe('Missing-tool-block prompt hardening, Thinking… placeholder guard, and send retry', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('hardens initial, subagent, footer, and recovery prompts while keeping history-sync and echo stripping clean', () => {
    const initial = buildInitialTaskPrompt({
      session: 's-hard',
      request: 'r1',
      round: 1,
      projectName: 'gemini-coding-bridge',
      os: 'windows',
      userTask: 'docs目录整理一下',
    });
    expect(initial).toContain('[输出协议（每轮必带）]');
    expect(initial).toContain('思考过程');
    expect(initial).toContain('round 为 JSON 整数');
    expect(initial.trimEnd().endsWith('[用户需求]\ndocs目录整理一下')).toBe(true);
    expect(classifyDomUserTurn(initial)).toMatchObject({
      isInternalGcbEnvelope: false,
      extractedUserPrompt: 'docs目录整理一下',
      hasGcbWrapper: true,
    });

    const subPrompt = buildSubagentTaskPrompt({
      session: 's-sub',
      request: 'r1',
      round: 1,
      projectName: 'gemini-coding-bridge',
      os: 'windows',
      subagentId: 'sub-1',
      role: 'explore',
      title: '梳理 docs 目录',
      allowedTools: new Set(['list_files', 'read_files', 'search']),
      taskPrompt: '扫描 docs 目录并列出过期文档',
    });
    expect(subPrompt).toContain('[输出协议（每轮必带）]');
    expect(subPrompt).toContain('思考过程');
    expect(classifyDomUserTurn(subPrompt)).toMatchObject({
      isInternalGcbEnvelope: false,
      extractedUserPrompt: '扫描 docs 目录并列出过期文档',
      hasGcbWrapper: true,
    });

    const compactFooter = buildTurnProtocolFooter({
      session: 's-hard',
      request: 'r3',
      round: 3,
      label: '下轮回显标识',
      compact: true,
    });
    expect(compactFooter.split('\n')).toHaveLength(1);
    expect(compactFooter).toContain('思考过程不会被解析');
    expect(compactFooter).toContain('切勿仅输出纯文本');
    expect(stripRenderedGcbBlocks(`结论已完成。\n${compactFooter}`)).toBe('结论已完成。');

    const fullFooter = buildTurnProtocolFooter({
      session: 's-hard',
      request: 'r4',
      round: 4,
      label: '本轮标识',
    });
    expect(fullFooter).toContain('可见回复末尾');
    expect(fullFooter).toContain('思考过程不会被解析');
    expect(stripRenderedGcbBlocks(`已处理完毕。\n${fullFooter}`)).toBe('已处理完毕。');

    const followupWrapped = [
      '[用户追问 · 请在当前会话上下文基础上继续]',
      '顺便更新 README 索引',
      '',
      fullFooter,
    ].join('\n');
    expect(classifyDomUserTurn(followupWrapped)).toMatchObject({
      isInternalGcbEnvelope: false,
      extractedUserPrompt: '顺便更新 README 索引',
      hasGcbWrapper: true,
    });

    const subFollowupWrapped = [
      '[主代理追加指令 · 请在当前上下文基础上继续执行]',
      '补充核查 docs/archive',
      '',
      fullFooter,
    ].join('\n');
    expect(classifyDomUserTurn(subFollowupWrapped)).toMatchObject({
      isInternalGcbEnvelope: false,
      extractedUserPrompt: '补充核查 docs/archive',
      hasGcbWrapper: true,
    });

    const reminder = buildProtocolReminderPrompt({
      session: 's-hard',
      request: 'r4',
      round: 4,
      projectName: 'gemini-coding-bridge',
      os: 'windows',
      taskContext: 'docs目录整理一下',
      recentProgress: '正在检查各文档内容、状态与仓库内引用关系。',
      preferredTool: 'read_files',
    });
    expect(reminder).toContain('[最近进展] 正在检查各文档内容、状态与仓库内引用关系。');
    expect(reminder).toContain('思考过程（Thoughts）不会被解析');
    expect(reminder).toContain('"type":"calls"');
    expect(reminder).toContain('"type":"done"');
    expect(reminder).toContain('"type":"ask"');
    expect(classifyDomUserTurn(reminder).isInternalGcbEnvelope).toBe(true);

    const emptyAuto = buildAutoPlainTextReminderPrompt({
      next: { session: 's-hard', request: 'r4', round: 4 },
      attempt: 1,
      maxAttempts: 2,
      isEmptyReply: true,
      cleanProse: '',
      priorAssistantProse: '正在检查各文档内容、状态与仓库内引用关系。',
      taskContext: 'docs目录整理一下',
      projectName: 'gemini-coding-bridge',
      os: 'windows',
      enableSubagents: true,
    });
    expect(emptyAuto).toContain('思考过程不会被解析');
    expect(emptyAuto).toContain('[最近进展]');
    expect(emptyAuto).toContain('"type":"ask"');
    expect(classifyDomUserTurn(emptyAuto).isInternalGcbEnvelope).toBe(true);

    const guidance = buildMissingEnvelopeGuidance(
      { session: 's-hard', request: 'r5', round: 5 },
      ['read_files'],
    );
    expect(guidance).toContain('思考过程（Thoughts）');
    expect(guidance).toContain('"type":"done"');
    expect(guidance).toContain('"type":"ask"');
  });

  it('recognizes Unicode Thinking… and Chinese thinking placeholders as still-generating when no response actions exist', () => {
    expect(stripTurnMetadataTimestampLines('Thinking…')).toBe('');
    expect(stripTurnMetadataTimestampLines('Thinking...\u200B')).toBe('');
    expect(stripTurnMetadataTimestampLines('正在思考…')).toBe('');
    expect(stripTurnMetadataTimestampLines('思考中...')).toBe('');
    expect(stripTurnMetadataTimestampLines('正在检查各文档内容。')).toBe('正在检查各文档内容。');

    expect(isThinkingOnlyPlaceholderText('Thinking…')).toBe(true);
    expect(isThinkingOnlyPlaceholderText('Gemini said\nThinking…')).toBe(true);
    expect(isThinkingOnlyPlaceholderText('正在思考…')).toBe(true);
    expect(isThinkingOnlyPlaceholderText('Thinking about how to organize docs')).toBe(false);
    expect(isThinkingOnlyPlaceholderText('正在检查各文档内容。')).toBe(false);

    // Gemini DOM: model-response showing only `Thinking…` without stop button or action bar
    window.history.replaceState({}, '', '/app/thinking-guard-1');
    document.body.innerHTML = `
      <main>
        <user-query>docs目录整理一下</user-query>
        <model-response id="resp-thinking">
          <span class="cdk-visually-hidden">Gemini said</span>
          <div class="markdown"><p>Thinking…</p></div>
        </model-response>
      </main>
    `;
    const snapThinking = readDomSnapshot(document, window.location.href, 'doc-th-1');
    expect(snapThinking.displayProse).toBe('');
    expect(snapThinking.hasResponseActions).toBe(false);
    expect(snapThinking.generating).toBe(true);

    const transcriptThinking = readConversationTranscript(document, window.location.href, 'doc-th-1');
    expect(transcriptThinking.turns.filter((t) => t.role === 'assistant')).toHaveLength(0);

    // Once response actions appear (genuinely completed empty turn), generating becomes false and displayProse stays clean ''
    const resp = document.getElementById('resp-thinking')!;
    resp.insertAdjacentHTML(
      'beforeend',
      '<message-actions><button aria-label="Copy">Copy</button></message-actions>',
    );
    const snapEnded = readDomSnapshot(document, window.location.href, 'doc-th-1');
    expect(snapEnded.hasResponseActions).toBe(true);
    expect(snapEnded.generating).toBe(false);
    expect(snapEnded.displayProse).toBe('');

    // AI Studio DOM: model turn showing only `Thinking…` without actions also stays generating=true
    document.body.innerHTML = `
      <main>
        <ms-chat-turn data-turn-role="User"><div class="turn-content">整理文档</div></ms-chat-turn>
        <ms-chat-turn data-turn-role="Model"><div class="turn-content"><p>Thinking…</p></div></ms-chat-turn>
      </main>
    `;
    const aiSnap = readAIStudioSnapshot(document, 'https://aistudio.google.com/prompts/p-th-1', 'ai-doc-1');
    expect(aiSnap.displayProse).toBe('');
    expect(aiSnap.generating).toBe(true);
  });

  it('prevents DomGeminiAdapter from prematurely completing on Thinking… or prose-before-block pauses', async () => {
    window.history.replaceState({}, '', '/app/no-premature-missing-tool');
    document.body.innerHTML = `
      <main id="chat">
        <user-query id="u0">开始</user-query>
        <model-response id="a0"><p>初始回复</p></model-response>
      </main>
    `;

    const adapter = new DomGeminiAdapter({
      doc: document,
      win: window,
      documentId: 'doc-grace-1',
      debounceMs: 10,
      stabilityCheckMs: 25,
      noEnvelopeGraceMs: 160,
      truncatedFenceGraceMs: 180,
    });
    const completed: Array<{ displayProse?: string; gcbCount: number }> = [];
    const unsub = adapter.observe((ev) => {
      if (ev.type === 'turn_completed') {
        completed.push({
          displayProse: ev.snapshot.displayProse,
          gcbCount: ev.snapshot.gcbCodeBlocks.length,
        });
      }
    });

    const chat = document.getElementById('chat')!;
    const resp = document.createElement('model-response');
    resp.id = 'a1';
    resp.innerHTML = '<div class="markdown"><p>Thinking…</p></div>';
    chat.appendChild(resp);

    // Must NOT emit turn_completed while showing Thinking…
    await new Promise((r) => setTimeout(r, 90));
    expect(completed).toHaveLength(0);

    // Model streams prose first, pauses briefly before mounting the ```gcb code block
    resp.innerHTML = '<div class="markdown"><p>正在读取 docs 目录文件。</p></div>';
    await new Promise((r) => setTimeout(r, 80));
    // Must still wait for noEnvelopeGraceMs (160ms), NOT fire after stabilityCheckMs (25ms)!
    expect(completed).toHaveLength(0);

    // Partial GCB code-block starts streaming without literal backticks
    resp.innerHTML = `
      <div class="markdown">
        <p>正在读取 docs 目录文件。</p>
        <code-block><div class="code-block-decoration"><span>Code snippet</span></div><pre><code>{"v":1,"type":"calls","session":"s-1"</code></pre></code-block>
      </div>
    `;
    await new Promise((r) => setTimeout(r, 80));
    expect(completed).toHaveLength(0);

    // Complete GCB block lands -> fast-path completes with 1 valid GCB block!
    const validJson = JSON.stringify({
      v: 1,
      type: 'calls',
      session: 's-1',
      request: 'r3',
      round: 3,
      calls: [{ id: 'c1', name: 'list_files', args: { path: 'docs' } }],
    });
    resp.innerHTML = `
      <div class="markdown">
        <p>正在读取 docs 目录文件。</p>
        <code-block><div class="code-block-decoration"><span>Code snippet</span></div><pre><code>${validJson}</code></pre></code-block>
      </div>
    `;

    await vi.waitFor(
      () => {
        expect(completed).toHaveLength(1);
      },
      { timeout: 600, interval: 10 },
    );
    expect(completed[0]!.gcbCount).toBe(1);
    expect(completed[0]!.displayProse).toBe('正在读取 docs 目录文件。');
    unsub();
  });

  it('classifies missing Gemini prompt input box as retryable backoff and finds fallback ql-editor outside modals', async () => {
    expect(
      classifySendFailure({
        code: 'INVALID_PROTOCOL',
        message: 'Cannot locate Gemini prompt input box on current page',
      }),
    ).toMatchObject({
      policy: 'backoff',
      category: 'send_transient',
    });

    // Verify sender ignores modal textbox and finds rich-textarea .ql-editor without role="textbox"
    window.history.replaceState({}, '', '/app/fallback-composer');
    document.body.innerHTML = `
      <main>
        <mat-dialog-container role="dialog">
          <div id="modal-input" contenteditable="true" role="textbox">Rename chat</div>
        </mat-dialog-container>
        <div class="input-area-container">
          <rich-textarea>
            <div id="real-editor" class="ql-editor" contenteditable="true"></div>
          </rich-textarea>
          <button id="send-btn" class="send-button" aria-label="Send message">Send</button>
        </div>
      </main>
    `;
    const editor = document.getElementById('real-editor')!;
    const sendBtn = document.getElementById('send-btn') as HTMLButtonElement;
    let sentText = '';
    sendBtn.addEventListener('click', () => {
      sentText = editor.textContent ?? '';
      editor.textContent = '';
    });

    const receipt = await sendMessageToGemini(
      document,
      'test prompt payload',
      { documentId: 'doc-fb-1', conversationKey: 'conv:fallback-composer' },
      {
        documentId: 'doc-fb-1',
        getHref: () => window.location.href,
        composerWaitTimeoutMs: 100,
        sendWaitTimeoutMs: 500,
        pollIntervalMs: 15,
      },
    );
    expect(receipt.ok).toBe(true);
    expect(sentText).toBe('test prompt payload');
    expect(document.getElementById('modal-input')!.textContent).toBe('Rename chat');
  });
});
