// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';
import { readAIStudioSnapshot } from '../src/adapter/aistudio';
import { readDomSnapshot } from '../src/adapter/gemini/reader';
import { parseGcbMessage } from '../src/protocol/parser';
import {
  extractStreamingGcbPreview,
  filterStreamingGcbFence,
  stripRenderedGcbBlocks,
} from '../src/protocol/streaming-filter';
import { classifyDomUserTurn } from '../src/storage/history-sync';
import { ChatMessage, TaskCheckpoint } from '../src/storage/indexeddb';
import { DEFAULT_PREFERENCES } from '../src/storage/preferences';
import { renderSafeMarkdown } from '../src/workbench/markdown';
import { groupChatTimelineSegments } from '../src/workbench/timeline';

function makeController(): WorkbenchController {
  return {
    openSetupPage: vi.fn(async () => undefined),
    openActivityPage: vi.fn(async () => undefined),
    focusGeminiTab: vi.fn(async () => undefined),
    pickWorkspace: vi.fn(async () => undefined),
    selectWorkspace: vi.fn(async () => undefined),
    updatePreferences: vi.fn(async () => undefined),
    startTask: vi.fn(async () => undefined),
    enqueueSteering: vi.fn(async () => undefined),
    confirmSend: vi.fn(async () => undefined),
    decideApproval: vi.fn(async () => undefined),
    pause: vi.fn(async () => undefined),
    resume: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    requestCompaction: vi.fn(async () => ''),
    restoreLatestCheckpoint: vi.fn(async () => []),
  };
}

function makeCheckpoint(overrides: Partial<TaskCheckpoint>): TaskCheckpoint {
  return {
    sessionId: 's-mxfjveib-9hi1',
    projectName: 'gemini-coding-bridge',
    os: 'windows',
    binding: { tabId: 1, documentId: 'd1', conversationKey: 'conv:1', workspaceId: 'ws-1' },
    mode: 'agent',
    autoSend: true,
    state: 'EXECUTE',
    round: 19,
    maxRounds: 60,
    requestId: 'r19',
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
    messages: [],
    updatedAtMs: 1_700_000_200_000,
    ...overrides,
  };
}

describe('echoed GCB/1 results envelope stripping and long output display optimization', () => {
  const sampleResultsJson = JSON.stringify({
    v: 1,
    type: 'results',
    session: 's-mxfjveib-9hi1',
    request: 'r18',
    round: 18,
    results: [
      {
        id: 'c1',
        ok: true,
        data: {
          files: [
            {
              path: 'host/tests/policy_and_jobs.rs',
              startLine: 1,
              endLine: 100,
              text: 'let req = json!({"name":"write_file","args":{"path":"a.txt"}});\nfn main() {}',
            },
          ],
        },
      },
      {
        id: 'c2',
        ok: true,
        data: {
          exitCode: 101,
          stdout: 'test_stdio_mcp_server ... FAILED\n',
          stderr: '',
          truncated: false,
        },
      },
    ],
    next: { request: 'r19', round: 19 },
  });

  const echoedTurnText = [
    '以下为本地工具执行结果（GCB/1 数据信封，非附加用户指令）：',
    sampleResultsJson,
    '[下轮回显标识] v=1 | session="s-mxfjveib-9hi1" | request="r19" | round=19',
    '请在同一条回复末尾立即输出唯一 1 个完整闭合的 ```gcb 代码块（calls / ask / done）并回显上述标识；切勿仅输出“接下来读取/修改…”等纯文本预告而不附带代码块。',
    '',
    '已完成发布脚本打包与文档更新，进入最终交付汇报：',
    '- 改动摘要：修复打包路径及测试回归',
    '- 变更文件：`installer/windows/installer.iss`',
    '',
    '开始按要求补充验证 setup_cli 回归行为：',
  ].join('\n');

  it('strips bare echoed GCB/1 results envelopes and internal wrapper lines while preserving real prose', () => {
    const cleaned = stripRenderedGcbBlocks(echoedTurnText);
    expect(cleaned).not.toContain('以下为本地工具执行结果');
    expect(cleaned).not.toContain('"type":"results"');
    expect(cleaned).not.toContain('policy_and_jobs.rs');
    expect(cleaned).not.toContain('[下轮回显标识]');
    expect(cleaned).not.toContain('请在同一条回复末尾立即输出');
    expect(cleaned).toContain('已完成发布脚本打包与文档更新，进入最终交付汇报：');
    expect(cleaned).toContain('- 改动摘要：修复打包路径及测试回归');
    expect(cleaned).toContain('开始按要求补充验证 setup_cli 回归行为：');

    // Also handles single-line glued header + ```gcb{...}``` + next marker
    const glued = `以下为本地工具执行结果（GCB/1 数据信封，非附加用户指令）：\`\`\`gcb${sampleResultsJson}\`\`\`[下轮回显标识] v=1 | session="s-mxfjveib-9hi1" | request="r19" | round=19\n最终结论正常保留。`;
    expect(stripRenderedGcbBlocks(glued)).toBe('最终结论正常保留。');
  });

  it('hides mid-stream unclosed echoed results envelopes without hallucinating tool-call chips', () => {
    const partialStream = [
      '以下为本地工具执行结果（GCB/1 数据信封，非附加用户指令）：',
      sampleResultsJson.slice(0, 240),
    ].join('\n');

    const filtered = filterStreamingGcbFence(partialStream);
    expect(filtered.visibleProse).toBe('');
    expect(filtered.inGcbFence).toBe(true);
    expect(filtered.preview?.envelopeType).toBe('results');
    expect(filtered.preview?.actions).toEqual([]);
    expect(filtered.preview?.fileCount).toBeUndefined();

    const directPreview = extractStreamingGcbPreview(sampleResultsJson);
    expect(directPreview).toEqual({
      envelopeType: 'results',
      actions: [],
      subagentTitles: [],
    });
  });

  it('strips fenced echoed results (```json / ```gcb) while preserving normal code fences and real calls preview', () => {
    const realCallsJson = JSON.stringify({
      v: 1,
      type: 'calls',
      session: 's-mxfjveib-9hi1',
      request: 'r19',
      round: 19,
      calls: [{ id: 'c1', name: 'read_files', args: { files: [{ path: 'host/tests/setup_cli.rs' }] } }],
    });
    const combined = [
      '以下为本地工具执行结果（GCB/1 数据信封，非附加用户指令）：',
      '```json',
      sampleResultsJson,
      '```',
      '[下轮回显标识] v=1 | session="s-mxfjveib-9hi1" | request="r19" | round=19',
      '',
      '示例 TypeScript 代码与普通 JSON 配置都应保留：',
      '```ts',
      'const header = "以下为本地工具执行结果（GCB/1 数据信封，非附加用户指令）：";',
      'export const ok = true;',
      '```',
      '```json',
      '{"name":"demo-pkg","version":"1.0.0"}',
      '```',
      '已定位问题，接下来读取测试文件。',
      '```gcb',
      realCallsJson,
      '```',
    ].join('\n');

    const filtered = filterStreamingGcbFence(combined);
    expect(filtered.inGcbFence).toBe(false);
    expect(filtered.visibleProse).not.toContain('"type":"results"');
    expect(filtered.visibleProse).not.toContain('"type":"calls"');
    expect(filtered.visibleProse).not.toContain('[下轮回显标识]');
    expect(filtered.visibleProse).toContain('const header = "以下为本地工具执行结果（GCB/1 数据信封，非附加用户指令）：";');
    expect(filtered.visibleProse).toContain('{"name":"demo-pkg","version":"1.0.0"}');
    expect(filtered.visibleProse).toContain('已定位问题，接下来读取测试文件。');
    expect(filtered.preview?.envelopeType).toBe('calls');
    expect(filtered.preview?.actions).toEqual(['读取文件 (read_files)']);

    // Parser ignores an echoed ```gcb results block when a real ```gcb calls block is also present
    const markdownWithBothGcbFences = [
      '```gcb',
      sampleResultsJson,
      '```',
      '开始执行下一步：',
      '```gcb',
      realCallsJson,
      '```',
    ].join('\n');
    const parsed = parseGcbMessage(markdownWithBothGcbFences, {
      session: 's-mxfjveib-9hi1',
      request: 'r19',
      round: 19,
    });
    expect(parsed.kind).toBe('envelope');
    if (parsed.kind === 'envelope') {
      expect(parsed.envelope.type).toBe('calls');
    }
  });

  it('recovers cleanly when an echoed results JSON is malformed/truncated before real assistant prose', () => {
    const brokenEcho = [
      '以下为本地工具执行结果（GCB/1 数据信封，非附加用户指令）：',
      '{"v":1,"type":"results","session":"s-1","request":"r18","round":18,"results":[{"id":"c1","ok":true,"data":{"text":"unterminated quote',
      '[下轮回显标识] v=1 | session="s-1" | request="r19" | round=19',
      '请在同一条回复末尾立即输出唯一 1 个完整闭合的 ```gcb 代码块（calls / ask / done）并回显上述标识；切勿仅输出“接下来读取/修改…”等纯文本预告而不附带代码块。',
      '',
      '这里是被完整保留的真实结论。',
    ].join('\n');

    const cleaned = stripRenderedGcbBlocks(brokenEcho);
    expect(cleaned).toBe('这里是被完整保留的真实结论。');
  });

  it('preserves ordinary prose mentioning GCB wrapper markers in quotes or inline code', () => {
    const discussion =
      '本次修复了模型回显 `以下为本地工具执行结果（GCB/1 数据信封，非附加用户指令）：` 和 `[下轮回显标识]` 时污染聊天流的问题。';
    expect(stripRenderedGcbBlocks(discussion)).toBe(discussion);
  });

  it('filters echoed results code blocks in Gemini and AI Studio DOM readers without triggering multi-block errors', () => {
    const realCallsJson = JSON.stringify({
      v: 1,
      type: 'calls',
      session: 's-mxfjveib-9hi1',
      request: 'r19',
      round: 19,
      calls: [{ id: 'c1', name: 'project_info', args: {} }],
    });

    document.body.innerHTML = `
      <main>
        <model-response>
          <p>以下为本地工具执行结果（GCB/1 数据信封，非附加用户指令）：</p>
          <code-block><pre><code class="language-gcb">${sampleResultsJson}</code></pre></code-block>
          <p>[下轮回显标识] v=1 | session="s-mxfjveib-9hi1" | request="r19" | round=19</p>
          <p>已完成构建检查，下面获取项目信息。</p>
          <code-block><pre><code class="language-gcb">${realCallsJson}</code></pre></code-block>
        </model-response>
      </main>
    `;
    const geminiSnap = readDomSnapshot(document, 'https://gemini.google.com/app/abc123', 'doc-1');
    expect(geminiSnap.gcbCodeBlocks).toEqual([realCallsJson]);
    expect(geminiSnap.streamingGcbBlock).toBe(false);
    expect(geminiSnap.displayProse).toBe('已完成构建检查，下面获取项目信息。');

    document.body.innerHTML = `
      <main>
        <ms-chat-turn data-turn-role="model">
          <p>以下为本地工具执行结果（GCB/1 数据信封，非附加用户指令）：</p>
          <ms-code-block language="gcb"><pre>${sampleResultsJson}</pre></ms-code-block>
          <p>AI Studio 正常正文。</p>
          <ms-code-block language="gcb"><pre>${realCallsJson}</pre></ms-code-block>
        </ms-chat-turn>
      </main>
    `;
    const aiStudioSnap = readAIStudioSnapshot(
      document,
      'https://aistudio.google.com/prompts/p123',
      'doc-2',
    );
    expect(aiStudioSnap.gcbCodeBlocks).toEqual([realCallsJson]);
    expect(aiStudioSnap.streamingGcbBlock).toBe(false);
    expect(aiStudioSnap.displayProse).toBe('AI Studio 正常正文。');
  });

  it('classifies prefixed and steering-wrapped internal user turns accurately without touching normal prompts', () => {
    expect(
      classifyDomUserTurn(`You said\n以下为本地工具执行结果（GCB/1 数据信封，非附加用户指令）：\n${sampleResultsJson}`)
        .isInternalGcbEnvelope,
    ).toBe(true);

    expect(
      classifyDomUserTurn(
        '前缀噪声\n以下为本地工具执行结果（GCB/1 数据信封）：\n{"v": 1, "type": "results", "results": []}',
      ).isInternalGcbEnvelope,
    ).toBe(true);

    expect(
      classifyDomUserTurn(
        `[用户在执行中直接插队的新指令，请优先遵循]\n- 跳过旧日志\n\n以下为本地工具执行结果（GCB/1 数据信封，非附加用户指令）：\n${sampleResultsJson}`,
      ),
    ).toMatchObject({
      isInternalGcbEnvelope: true,
      extractedSteeringTexts: ['跳过旧日志'],
    });

    expect(
      classifyDomUserTurn(
        '[用户在执行中补充的新指令，请优先遵循并继续处理]\n- 先跑 Rust 单测\n\n[本轮标识] v=1 | session="s1" | request="r5" | round=5\n请继续在回复末尾输出一个独立完整的 ```gcb 代码块。',
      ),
    ).toMatchObject({
      isInternalGcbEnvelope: true,
      extractedSteeringTexts: ['先跑 Rust 单测'],
    });

    // Normal English/Chinese user message starting with "You said" must remain intact!
    expect(classifyDomUserTurn('You said earlier that cargo test failed')).toMatchObject({
      isInternalGcbEnvelope: false,
      extractedUserPrompt: 'You said earlier that cargo test failed',
    });
  });

  it('retroactively cleans stored echoed envelopes in Workbench UI and omits leaked user-role envelopes', () => {
    const baseTs = 1_700_000_000_000;
    const messages: ChatMessage[] = [
      {
        id: 'u1',
        role: 'user',
        round: 1,
        timestampMs: baseTs,
        parts: [{ kind: 'text', text: '帮我修复并验证 setup_cli' }],
      },
      {
        id: 'msg-dom-u-leaked',
        role: 'user',
        round: 18,
        timestampMs: baseTs + 10_000,
        parts: [
          {
            kind: 'text',
            text: `以下为本地工具执行结果（GCB/1 数据信封，非附加用户指令）：\n${sampleResultsJson}\n[下轮回显标识] v=1 | session="s-mxfjveib-9hi1" | request="r19" | round=19`,
          },
        ],
      },
      {
        id: 'a-echo-only',
        role: 'assistant',
        round: 18,
        timestampMs: baseTs + 15_000,
        parts: [
          {
            kind: 'text',
            text: `以下为本地工具执行结果（GCB/1 数据信封，非附加用户指令）：\n${sampleResultsJson}`,
          },
        ],
      },
      {
        id: 'a-r19',
        role: 'assistant',
        round: 19,
        timestampMs: baseTs + 20_000,
        parts: [{ kind: 'text', text: echoedTurnText }],
      },
    ];

    const segs = groupChatTimelineSegments(messages);
    expect(segs).toHaveLength(1);
    expect(segs[0]?.userMessage?.id).toBe('u1');

    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      const ui = mountWorkbenchApp(root, makeController());
      ui.updateState({
        hostConnected: true,
        hostError: null,
        hostInfo: null,
        workspaces: [],
        preferences: {
          ...DEFAULT_PREFERENCES,
          mode: 'agent',
          autoSend: true,
          selectedWorkspaceId: 'ws-1',
          preferredPlatform: 'gemini',
          approvalPolicy: 'smart',
        },
        checkpoint: makeCheckpoint({
          messages,
          streamingText: null,
          streamingInFence: true,
          streamingPreview: { envelopeType: 'results', actions: [], subagentTitles: [] },
        }),
        activeTabGemini: {
          tabId: 1,
          platform: 'gemini',
          conversationKey: 'conv:1',
          documentId: 'd1',
          generating: false,
          hasDraft: false,
        },
      });

      const chatText = root.querySelector('[data-testid="wb-chat-stream"]')?.textContent ?? '';
      expect(chatText).not.toContain('以下为本地工具执行结果');
      expect(chatText).not.toContain('"type":"results"');
      expect(chatText).not.toContain('[下轮回显标识]');
      expect(chatText).toContain('已完成发布脚本打包与文档更新');
      expect(chatText).toContain('正在整理回复…');
      // Echo-only assistant message must not leave an empty `.wb-msg-live-step` ghost container
      expect(root.querySelectorAll('.wb-msg-live-step')).toHaveLength(1);
    } finally {
      root.remove();
    }
  });

  it('collapses very long fenced code blocks and giant unfenced raw JSON dumps with click-to-expand while keeping normal prose open', () => {
    const host = document.createElement('div');

    // 1. Long fenced code block (> 18 lines) -> collapsed by default with toggle
    const longCode = Array.from({ length: 30 }, (_, i) => `const line_${i + 1} = ${i + 1};`).join('\n');
    const shortCode = 'const a = 1;\nconst b = 2;';
    const giantRawJson = JSON.stringify({
      status: 'ok',
      request: 'batch-1',
      items: Array.from({ length: 28 }, (_, i) => ({
        id: `item-${i + 1}`,
        path: `extension/src/module_${i + 1}.ts`,
        digest: 'sha256:0123456789abcdef0123456789abcdef',
      })),
    });
    const longNormalProse =
      '这是一段正常的中文技术总结，用来验证较长的自然语言段落不会被误判为原始日志或 JSON 数据块。'.repeat(24);

    renderSafeMarkdown(
      host,
      [
        '```ts',
        shortCode,
        '```',
        '',
        '```ts',
        longCode,
        '```',
        '',
        giantRawJson,
        '',
        longNormalProse,
      ].join('\n'),
    );

    const codeWraps = Array.from(host.querySelectorAll<HTMLElement>('.md-code-wrap'));
    expect(codeWraps).toHaveLength(3);

    // Short block stays uncollapsed with no toggle
    expect(codeWraps[0]!.classList.contains('is-collapsible')).toBe(false);
    expect(codeWraps[0]!.querySelector('[data-testid="md-code-toggle"]')).toBeNull();

    // Long fenced block collapses by default and expands/collapses on click
    const longWrap = codeWraps[1]!;
    expect(longWrap.classList.contains('is-collapsed')).toBe(true);
    expect(longWrap.querySelector('.md-code-lang')?.textContent).toBe('ts');
    expect(longWrap.querySelector('.md-code-meta')?.textContent).toBe('30 行');
    expect(longWrap.querySelector('.md-code-pre code')?.textContent).toBe(longCode);

    const longToggle = longWrap.querySelector<HTMLButtonElement>('[data-testid="md-code-toggle"]')!;
    expect(longToggle.getAttribute('aria-expanded')).toBe('false');
    expect(longToggle.textContent).toContain('展开全部（共 30 行）');
    longToggle.click();
    expect(longWrap.classList.contains('is-expanded')).toBe(true);
    expect(longWrap.classList.contains('is-collapsed')).toBe(false);
    expect(longToggle.getAttribute('aria-expanded')).toBe('true');
    expect(longToggle.textContent).toContain('收起');

    // Giant unfenced raw JSON renders inside a collapsed raw-output card
    const rawWrap = codeWraps[2]!;
    expect(rawWrap.dataset.testid).toBe('md-raw-output-block');
    expect(rawWrap.classList.contains('is-collapsed')).toBe(true);
    expect(rawWrap.querySelector('.md-code-meta')?.textContent).toContain('原始 JSON 输出');

    // Ordinary long Chinese prose paragraph stays a normal <p class="md-p">
    const paragraphs = Array.from(host.querySelectorAll('p.md-p'));
    expect(paragraphs).toHaveLength(1);
    expect(paragraphs[0]!.textContent).toBe(longNormalProse);
  });
});
