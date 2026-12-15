import { describe, expect, it, vi } from 'vitest';
import { mountWorkbenchApp } from '../entrypoints/workbench/ui';
import { readAIStudioTranscript } from '../src/adapter/aistudio';
import { extractAssistantDisplay } from '../src/adapter/common/display';
import { readConversationTranscript } from '../src/adapter/gemini/reader';
import { GEMINI_SELECTORS } from '../src/adapter/gemini/selectors';
import {
  AdapterEvent,
  ConversationBinding,
  ConversationSnapshot,
  PlatformAdapter,
  SendReceipt,
} from '../src/adapter/common/types';
import { AgentRuntime } from '../src/agent/loop';
import { ToolClient } from '../src/native/client';
import { buildInitialTaskPrompt } from '../src/protocol/prompt';
import {
  classifyDomUserTurn,
  mergeConversationCheckpoints,
  reconcileCheckpointWithDomTranscript,
  summarizeRecentSessions,
} from '../src/storage/history-sync';
import { CheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';
import { WebModelPlatform } from '../src/storage/preferences';
import { renderSafeMarkdown } from '../src/workbench/markdown';
import {
  canContinueConversationThread,
  groupChatTimelineSegments,
} from '../src/workbench/timeline';

class MultiSessionMemoryStore implements CheckpointStore {
  readonly records = new Map<string, TaskCheckpoint>();
  latestId: string | null = null;

  async saveCheckpoint(cp: TaskCheckpoint): Promise<void> {
    const copy = structuredClone(cp);
    this.records.set(copy.sessionId, copy);
    this.latestId = copy.sessionId;
  }

  async loadCheckpoint(sessionId: string): Promise<TaskCheckpoint | null> {
    const found = this.records.get(sessionId);
    return found ? structuredClone(found) : null;
  }

  async loadLatestCheckpoint(): Promise<TaskCheckpoint | null> {
    if (!this.latestId) return null;
    return this.loadCheckpoint(this.latestId);
  }

  async listCheckpoints(): Promise<TaskCheckpoint[]> {
    return Array.from(this.records.values())
      .map((c) => structuredClone(c))
      .sort((a, b) => (b.updatedAtMs ?? 0) - (a.updatedAtMs ?? 0));
  }

  async loadCheckpointsForConversation(
    platform: WebModelPlatform,
    conversationKey: string,
  ): Promise<TaskCheckpoint[]> {
    if (!conversationKey || conversationKey === 'conv:new') return [];
    return Array.from(this.records.values())
      .filter(
        (cp) =>
          (cp.platform ?? 'gemini') === platform &&
          cp.binding.conversationKey === conversationKey,
      )
      .map((c) => structuredClone(c))
      .sort((a, b) => (a.updatedAtMs ?? 0) - (b.updatedAtMs ?? 0));
  }

  async deleteCheckpoint(sessionId: string): Promise<void> {
    this.records.delete(sessionId);
    if (this.latestId === sessionId) this.latestId = null;
  }

  async clearLatestPointer(): Promise<void> {
    this.latestId = null;
  }

  async clearAll(): Promise<void> {
    this.records.clear();
    this.latestId = null;
  }
}

function makeBaseCheckpoint(overrides: Partial<TaskCheckpoint> & { sessionId: string }): TaskCheckpoint {
  return {
    projectName: 'AgentVault',
    os: 'windows',
    platform: 'gemini',
    binding: {
      tabId: 10,
      documentId: 'doc-1',
      conversationKey: 'conv:f724c676',
      route: '/app/f724c676',
      workspaceId: 'ws-av',
    },
    mode: 'agent',
    autoSend: true,
    state: 'COMPLETED',
    round: 1,
    maxRounds: 30,
    requestId: 'r1',
    pendingOutboundText: null,
    pendingNextRequestId: null,
    pendingNextRound: null,
    pendingApproval: null,
    activeJobId: null,
    operations: [],
    recentSummary: '已完成',
    modifiedFiles: [],
    testStatus: 'not_run',
    pauseReason: null,
    aiQuestion: null,
    finalSummary: '已完成',
    logs: [],
    messages: [],
    subagents: [],
    backgroundJobs: [],
    updatedAtMs: 1_700_000_000_000,
    ...overrides,
  };
}

describe('Markdown list serialization & legacy orphan bullet repair', () => {
  it('serializes Gemini <li><p>...</p></li> and nested <ol>/<ul> cleanly without orphan dash lines', () => {
    const container = document.createElement('div');
    container.innerHTML = `
      <p>以下针对 AgentVault 给出改进意见：</p>
      <h3>P0 · 安全性与数据一致性</h3>
      <ol start="2">
        <li>
          <p><strong>为写操作接口补充服务端互斥锁（<code>agentvault/server.py</code>）</strong></p>
          <ul>
            <li><p><strong>现状</strong>：<code>ThreadingHTTPServer</code> 无并发保护。</p></li>
            <li><p><strong>风险</strong>：容易引发 <code>database is locked</code>。</p></li>
            <li><p><strong>改进</strong>：增加 <code>_write_lock</code>。</p></li>
          </ul>
        </li>
        <li>
          <p><strong>精细化撤销标记</strong></p>
        </li>
      </ol>
      <code-block><pre>{"v":1,"type":"done","session":"s1","request":"r1","round":1,"summary":"ok"}</pre></code-block>
    `;

    const extracted = extractAssistantDisplay(
      container,
      false,
      GEMINI_SELECTORS.gcbCodeBlocks,
      ['{"v":1,"type":"done","session":"s1","request":"r1","round":1,"summary":"ok"}'],
    );

    expect(extracted.displayProse).not.toMatch(/(?:^|\n)-\s*(?=\n)/);
    expect(extracted.displayProse).toContain('2. **为写操作接口补充服务端互斥锁');
    expect(extracted.displayProse).toContain('  - **现状**：`ThreadingHTTPServer` 无并发保护。');
    expect(extracted.displayProse).toContain('3. **精细化撤销标记**');

    const rendered = document.createElement('div');
    renderSafeMarkdown(rendered, extracted.displayProse);

    const ol = rendered.querySelector('ol.md-list') as HTMLOListElement | null;
    expect(ol).not.toBeNull();
    expect(ol!.start).toBe(2);
    const topItems = Array.from(ol!.children).filter((c) => c.tagName === 'LI');
    expect(topItems).toHaveLength(2);

    const nestedUl = topItems[0]!.querySelector('ul.md-list.md-list-nested');
    expect(nestedUl).not.toBeNull();
    expect(nestedUl!.querySelectorAll(':scope > li')).toHaveLength(3);
    expect(nestedUl!.textContent).toContain('ThreadingHTTPServer');
  });

  it('repairs legacy stored orphan "-" bullet lines while preserving fenced code blocks', () => {
    const legacy = [
      'P0 · 安全性与数据一致性',
      '-',
      '为写操作接口补充服务端互斥锁',
      '',
      '-',
      '',
      '现状：无并发保护',
      '```txt',
      '-',
      'literal inside fence',
      '```',
      '-',
    ].join('\n');

    const host = document.createElement('div');
    renderSafeMarkdown(host, legacy);

    const paragraphs = Array.from(host.querySelectorAll('p.md-p')).map((p) => p.textContent?.trim());
    expect(paragraphs).not.toContain('-');

    const listItems = Array.from(host.querySelectorAll('ul.md-list > li')).map((li) =>
      li.textContent?.trim(),
    );
    expect(listItems).toEqual(['为写操作接口补充服务端互斥锁', '现状：无并发保护']);

    const codeText = host.querySelector('.md-code-pre code')?.textContent ?? '';
    expect(codeText).toContain('-\nliteral inside fence');
  });

  it('extracts Gemini rich DOM callouts, vertical steppers, blockquotes, tables, italics, links, and upgrades stored flat history safely', () => {
    const dom = document.createElement('div');
    dom.innerHTML = `
      <p>本机日志确认 H 盘发生瞬断。</p>
      <div class="callout-card">
        <div class="callout-header"><mat-icon>warning</mat-icon><strong>数据损坏风险提示</strong></div>
        <p>系统日志在 <code>03:23</code> 已连续报出 <em>Ntfs 50</em> 错误，请立即备份。</p>
      </div>
      <h3>排查与修复步骤</h3>
      <div class="step-list">
        <div class="step-item">
          <div class="step-num">1</div>
          <div class="step-title">关闭 Windows 硬盘 30 秒自动休眠</div>
          <div class="step-meta">2 分钟 · 优先执行</div>
          <p>按 Win + R 输入 <code>control.exe powercfg.cpl</code>。</p>
          <p><em>Verification:</em> 确认两项均显示为“从不”。</p>
        </div>
        <div class="step-item">
          <div class="step-num">2</div>
          <div class="step-title">关闭 USB 根集线器节电开关</div>
          <div class="step-meta">2 分钟</div>
          <p>取消勾选允许计算机关闭此设备，参考 <a href="https://learn.microsoft.com/windows">官方文档</a> 与 <a href="javascript:alert(1)">危险链接</a>。</p>
        </div>
      </div>
      <table>
        <thead><tr><th>项目</th><th align="right">次数</th></tr></thead>
        <tbody><tr><td>Ntfs 50</td><td>2</td></tr></tbody>
      </table>
      <blockquote><p>普通引用说明，含 <del>旧建议</del>。</p></blockquote>
      <hr />
    `;

    const extracted = extractAssistantDisplay(dom, false, [], []);
    expect(extracted.displayProse).toContain('> [!WARNING] 数据损坏风险提示');
    expect(extracted.displayProse).toContain('*Ntfs 50*');
    expect(extracted.displayProse).toContain(':::step 1 | 关闭 Windows 硬盘 30 秒自动休眠 | 2 分钟 · 优先执行');
    expect(extracted.displayProse).toContain(':::step 2 | 关闭 USB 根集线器节电开关 | 2 分钟');
    expect(extracted.displayProse).toContain('[官方文档](https://learn.microsoft.com/windows)');
    expect(extracted.displayProse).not.toContain('javascript:alert');
    expect(extracted.displayProse).toContain('| 项目 | 次数 |');
    expect(extracted.displayProse).toContain('| --- | ---: |');
    expect(extracted.displayProse).toContain('> 普通引用说明，含 ~~旧建议~~。');
    expect(extracted.displayProse).toContain('---');

    const rendered = document.createElement('div');
    renderSafeMarkdown(rendered, extracted.displayProse);

    const callout = rendered.querySelector('[data-testid="md-callout-warning"]');
    expect(callout).not.toBeNull();
    expect(callout!.querySelector('.md-callout-title')?.textContent).toBe('数据损坏风险提示');
    expect(callout!.querySelector('em.md-em')?.textContent).toBe('Ntfs 50');

    const stepper = rendered.querySelector('[data-testid="md-stepper"]');
    expect(stepper).not.toBeNull();
    const steps = Array.from(stepper!.querySelectorAll(':scope > li.md-step'));
    expect(steps).toHaveLength(2);
    expect(steps[0]!.querySelector('.md-step-badge')?.textContent).toBe('1');
    expect(steps[0]!.querySelector('.md-step-meta')?.textContent).toBe('2 分钟 · 优先执行');
    expect(steps[0]!.querySelector('.md-verify-label')?.textContent).toBe('Verification:');

    const links = Array.from(rendered.querySelectorAll('a.md-link')) as HTMLAnchorElement[];
    expect(links).toHaveLength(1);
    expect(links[0]!.href).toBe('https://learn.microsoft.com/windows');
    expect(links[0]!.rel).toContain('noopener');

    expect(rendered.querySelector('table.md-table tbody td')?.textContent).toBe('Ntfs 50');
    expect(rendered.querySelector('blockquote.md-quote del.md-del')?.textContent).toBe('旧建议');
    expect(rendered.querySelector('hr.md-hr')).not.toBeNull();

    // Auto-recovery on already-stored legacy flattened transcript (without touching fenced code blocks)
    const legacyFlat = [
      '核心说明段落。',
      '',
      '数据损坏风险提示',
      '',
      '系统日志在 03:23 和 07:50 已连续报出 Ntfs 50 错误，建议尽快备份重要数据。',
      '',
      '### 排查与修复步骤',
      '',
      '1',
      '',
      '关闭 Windows 硬盘 30 秒自动休眠',
      '',
      '2 分钟 · 优先执行',
      '',
      '按 Win + R 输入 control.exe powercfg.cpl 打开电源选项。',
      '',
      'Verification: 再次打开高级电源设置窗口确认。',
      '',
      '2',
      '',
      '排除接口供电不足与线材问题',
      '',
      '硬件验证',
      '',
      '优先将硬盘盒直连到机身原生 USB 3.2 接口。',
      '',
      '```txt',
      '1',
      'literal inside fence',
      '2',
      'still literal',
      '```',
    ].join('\n');

    const legacyHost = document.createElement('div');
    renderSafeMarkdown(legacyHost, legacyFlat);
    expect(legacyHost.querySelector('[data-testid="md-callout-warning"] .md-callout-title')?.textContent).toBe(
      '数据损坏风险提示',
    );
    const legacySteps = legacyHost.querySelectorAll('[data-testid="md-stepper"] > li.md-step');
    expect(legacySteps).toHaveLength(2);
    expect(legacySteps[0]!.querySelector('.md-step-title')?.textContent).toBe('关闭 Windows 硬盘 30 秒自动休眠');
    expect(legacySteps[0]!.querySelector('.md-step-meta')?.textContent).toBe('2 分钟 · 优先执行');
    expect(legacySteps[0]!.querySelector('.md-verify-label')?.textContent).toBe('Verification:');
    expect(legacySteps[1]!.querySelector('.md-step-meta')?.textContent).toBe('硬件验证');
    expect(legacyHost.querySelector('.md-code-pre code')?.textContent).toContain('literal inside fence');

    // Also blocks XSS javascript: links in direct markdown input, parses inline code inside bold,
    // and terminates safely on degenerate empty markers (`1. `, `# `, `:::step 1 | `)
    const xssHost = document.createElement('div');
    renderSafeMarkdown(xssHost, '**检查 `server.py`** 与 [点我](javascript:alert(1))\n\n1.   \n#   \n:::step 1 |   \n');
    expect(xssHost.querySelector('strong code.md-inline-code')?.textContent).toBe('server.py');
    expect(xssHost.querySelector('a')).toBeNull();

    // Reconcile upgrades a matched stored flat assistant message when fresh DOM prose has richer structure
    const storedFlatCp = makeBaseCheckpoint({
      sessionId: 's-rich',
      messages: [
        { id: 'u1', role: 'user', round: 1, timestampMs: 1000, parts: [{ kind: 'text', text: '排查掉盘' }] },
        { id: 'a1', role: 'assistant', round: 1, timestampMs: 2000, domMessageKey: 'a:rich-1', parts: [{ kind: 'text', text: '本机日志确认 H 盘发生瞬断。\n\n数据损坏风险提示\n\n系统日志在 03:23 已连续报出 Ntfs 50 错误，请立即备份。' }] },
      ],
    });
    const upgraded = reconcileCheckpointWithDomTranscript(
      storedFlatCp,
      {
        route: '/app/f724c676',
        conversationKey: 'conv:f724c676',
        documentId: 'doc-1',
        generating: false,
        turns: [
          { role: 'user', index: 0, messageKey: 'u:1', rawText: '排查掉盘', isInternalGcbEnvelope: false, extractedUserPrompt: '排查掉盘' },
          { role: 'assistant', index: 0, messageKey: 'a:rich-1', rawText: extracted.displayProse, displayProse: extracted.displayProse },
        ],
      },
      {
        platform: 'gemini',
        tabId: 10,
        workspaceId: 'ws-av',
        projectName: 'AgentVault',
        os: 'windows',
        mode: 'agent',
        autoSend: true,
        nowMs: 3000,
      },
    );
    expect(upgraded.changed).toBe(true);
    const updatedText = (upgraded.checkpoint!.messages![1]!.parts[0] as { kind: 'text'; text: string }).text;
    expect(updatedText).toContain('> [!WARNING] 数据损坏风险提示');
    expect(updatedText).toContain(':::step 1 |');
  });
});

describe('DOM transcript classification & extraction (Gemini & AI Studio)', () => {
  it('filters internal GCB envelopes, extracts steering, unwraps user prompts, and skips streaming turns', () => {
    const initPrompt = buildInitialTaskPrompt({
      session: 's-1',
      request: 'r1',
      round: 1,
      projectName: 'AgentVault',
      os: 'windows',
      userTask: '分析一下当前的代码库',
    });
    expect(classifyDomUserTurn(initPrompt)).toMatchObject({
      isInternalGcbEnvelope: false,
      extractedUserPrompt: '分析一下当前的代码库',
    });

    const followup = [
      '[用户追问 · 请在当前会话上下文基础上继续]',
      '改进意见',
      '',
      '[本轮标识] v=1 | session="s-1" | request="r16" | round=16',
      '请继续在回复末尾输出一个独立完整的 ```gcb 代码块（calls / ask / done）并严格回显本轮标识。',
    ].join('\n');
    expect(classifyDomUserTurn(followup)).toMatchObject({
      isInternalGcbEnvelope: false,
      extractedUserPrompt: '改进意见',
    });

    const steerPlusResults = [
      '[用户在执行中补充的新指令，请优先遵循]',
      '- 重点检查并发锁',
      '',
      '以下为本地工具执行结果（GCB/1 数据信封，非附加用户指令）：',
      '```gcb',
      '{"v":1,"type":"results","session":"s-1","request":"r2","round":2,"results":[],"next":{"request":"r3","round":3}}',
      '```',
    ].join('\n');
    expect(classifyDomUserTurn(steerPlusResults)).toEqual({
      isInternalGcbEnvelope: true,
      extractedSteeringTexts: ['重点检查并发锁'],
      hasGcbWrapper: true,
    });

    expect(classifyDomUserTurn('[协议自愈提醒 · 缺少 ```gcb 代码块围栏]\n...').isInternalGcbEnvelope).toBe(true);
    expect(classifyDomUserTurn('普通历史提问').extractedUserPrompt).toBe('普通历史提问');

    // Gemini DOM transcript test
    const doc = document.implementation.createHTMLDocument('gemini');
    doc.body.innerHTML = `
      <user-query id="u1"><p>你是当前用户授权本地项目「AgentVault」的主控编程助手。</p><p>[用户需求]</p><p>hi</p></user-query>
      <model-response id="a1"><p>你好！我已就绪。</p><code-block><pre>{"v":1,"type":"done","session":"s-1","request":"r1","round":1,"summary":"已问候"}</pre></code-block></model-response>
      <user-query id="u2"><p>以下为本地工具执行结果（GCB/1 数据信封，非附加用户指令）：</p></user-query>
      <model-response id="a2" data-streaming="true"><p>正在输出...</p></model-response>
    `;
    const tr = readConversationTranscript(doc, 'https://gemini.google.com/app/f724c676', 'doc-g1');
    expect(tr.conversationKey).toBe('conv:f724c676');
    expect(tr.generating).toBe(true);
    // Streaming trailing assistant turn `a2` is skipped
    expect(tr.turns.map((t) => t.messageKey)).toEqual(['u:u1', 'a:a1', 'u:u2']);
    expect(tr.turns[0]!.extractedUserPrompt).toBe('hi');
    expect(tr.turns[2]!.isInternalGcbEnvelope).toBe(true);

    // AI Studio DOM transcript test
    const aiDoc = document.implementation.createHTMLDocument('aistudio');
    aiDoc.body.innerHTML = `
      <ms-chat-turn id="tu1" data-turn-role="user"><p>解释架构</p></ms-chat-turn>
      <ms-chat-turn id="ta1" data-turn-role="model"><p>核心包含 3 层。</p></ms-chat-turn>
    `;
    const aiTr = readAIStudioTranscript(
      aiDoc,
      'https://aistudio.google.com/prompts/abc999',
      'doc-a1',
    );
    expect(aiTr.conversationKey).toBe('aistudio:prompt:abc999');
    expect(aiTr.turns).toHaveLength(2);
    expect(aiTr.turns[0]!.extractedUserPrompt).toBe('解释架构');
    expect(aiTr.turns[1]!.displayProse).toBe('核心包含 3 层。');
  });
});

describe('Per-conversation split checkpoint merge & LCS DOM backfill', () => {
  it('merges split sessions idempotently, backfills dropped R14 between R13 & R15, repairs legacy bullets, and collapses turns cleanly', () => {
    const baseTs = 1_700_000_000_000;
    const r14Report =
      'AgentVault 是一个面向 Windows 开发者的本地 AI Agent 存储优化与可检索归档工具。\n\n## 1. 整体架构\n- 零强制第三方依赖，支持 Zstd 压缩与 FTS5 检索\n- 双入口 CLI 与 Web UI，内置回滚与风控预检。';

    const cpOld = makeBaseCheckpoint({
      sessionId: 's-mxdwt8py-pi4s',
      round: 15,
      requestId: 'r15',
      updatedAtMs: baseTs + 200_000,
      messages: [
        { id: 'u1', role: 'user', round: 1, timestampMs: baseTs, parts: [{ kind: 'text', text: 'hi' }] },
        {
          id: 'a1',
          role: 'assistant',
          round: 1,
          timestampMs: baseTs + 2000,
          parts: [
            { kind: 'text', text: '你好！我已就绪。' },
            { kind: 'walkthrough', summary: '已回应问候', modifiedFiles: [], testStatus: 'not_run', rounds: 1 },
          ],
        },
        {
          id: 'u2',
          role: 'user',
          round: 2,
          timestampMs: baseTs + 10_000,
          parts: [{ kind: 'text', text: '分析一下当前的代码库' }],
        },
        {
          id: 'a13',
          role: 'assistant',
          round: 13,
          timestampMs: baseTs + 150_000,
          parts: [
            { kind: 'text', text: '读取打包与 CI 配置。' },
            {
              kind: 'tool_chain',
              items: [{ id: 'tc1', toolName: 'read_files', summary: '读取 build.bat', status: 'ok', durationMs: 42 }],
            },
          ],
        },
        // NOTE: R14 full analysis report was dropped in old IndexedDB!
        {
          id: 'a15',
          role: 'assistant',
          round: 15,
          timestampMs: baseTs + 190_000,
          parts: [
            { kind: 'text', text: '已完成 AgentVault 代码库分析（详见上一条回复），以下补发本轮结束状态回执：' },
            { kind: 'walkthrough', summary: '已完成全库分析。', modifiedFiles: [], testStatus: 'not_run', rounds: 15 },
          ],
        },
      ],
    });

    const cpNew = makeBaseCheckpoint({
      sessionId: 's-mxe33e1y-x6x3',
      round: 1,
      requestId: 'r1',
      binding: {
        tabId: 99,
        documentId: 'doc-new',
        conversationKey: 'conv:f724c676',
        route: '/app/f724c676',
        workspaceId: 'ws-av',
      },
      updatedAtMs: baseTs + 600_000,
      messages: [
        {
          id: 'u-imp',
          role: 'user',
          round: 1,
          timestampMs: baseTs + 590_000,
          parts: [{ kind: 'text', text: '改进意见' }],
        },
        {
          id: 'a-imp',
          role: 'assistant',
          round: 1,
          timestampMs: baseTs + 600_000,
          parts: [
            { kind: 'text', text: 'P0 建议\n-\n加互斥锁\n-\n精细化撤销' },
            { kind: 'walkthrough', summary: '已按 P0-P3 整理改进意见。', modifiedFiles: [], testStatus: 'not_run', rounds: 1 },
          ],
        },
      ],
    });

    const merged1 = mergeConversationCheckpoints([cpOld, cpNew])!;
    expect(merged1.changed).toBe(true);
    expect(merged1.checkpoint.sessionId).toBe('s-mxe33e1y-x6x3');
    expect(merged1.checkpoint.round).toBe(16);
    expect(merged1.checkpoint.mergedSessionIds).toEqual(
      expect.arrayContaining(['s-mxdwt8py-pi4s', 's-mxe33e1y-x6x3']),
    );
    expect(merged1.checkpoint.messages!.map((m) => m.id)).toEqual([
      'u1',
      'a1',
      'u2',
      'a13',
      'a15',
      'u-imp',
      'a-imp',
    ]);

    // Idempotent when re-merging with the already-merged older record still in IndexedDB
    const merged2 = mergeConversationCheckpoints([cpOld, merged1.checkpoint])!;
    expect(merged2.changed).toBe(false);
    expect(merged2.checkpoint.round).toBe(16);

    // Reconcile against live DOM containing R13, dropped R14 (+ drift reminder), R15, and clean R16 bullets
    const domReconciled = reconcileCheckpointWithDomTranscript(
      merged1.checkpoint,
      {
        route: '/app/f724c676',
        conversationKey: 'conv:f724c676',
        documentId: 'doc-new',
        generating: false,
        turns: [
          {
            role: 'assistant',
            index: 12,
            messageKey: 'a:r13',
            rawText: '读取打包与 CI 配置。',
            displayProse: '读取打包与 CI 配置。',
            gcbCodeBlocks: ['{"v":1,"type":"calls","session":"s-mxdwt8py-pi4s","request":"r13","round":13,"calls":[{"id":"c1","name":"read_files","args":{}}]}'],
          },
          {
            role: 'user',
            index: 13,
            messageKey: 'u:res13',
            rawText: '以下为本地工具执行结果（GCB/1 数据信封）：',
            isInternalGcbEnvelope: true,
          },
          {
            role: 'assistant',
            index: 13,
            messageKey: 'a:r14',
            rawText: r14Report,
            displayProse: r14Report,
            gcbCodeBlocks: ['{"v":1,"type":"done","session":"s-mxdwt8py-pi4s","request":"r13","round":14,"summary":"全库分析"}'],
          },
          {
            role: 'user',
            index: 14,
            messageKey: 'u:drift14',
            rawText: '[协议自愈提醒 · 缺少 ```gcb 代码块围栏]\n请补发',
            isInternalGcbEnvelope: true,
          },
          {
            role: 'assistant',
            index: 14,
            messageKey: 'a:r15',
            rawText: '已完成 AgentVault 代码库分析（详见上一条回复），以下补发本轮结束状态回执：',
            displayProse: '已完成 AgentVault 代码库分析（详见上一条回复），以下补发本轮结束状态回执：',
            gcbCodeBlocks: ['{"v":1,"type":"done","session":"s-mxdwt8py-pi4s","request":"r15","round":15,"summary":"已完成全库分析。"}'],
          },
          {
            role: 'user',
            index: 15,
            messageKey: 'u:imp',
            rawText: '改进意见',
            isInternalGcbEnvelope: false,
            extractedUserPrompt: '改进意见',
          },
          {
            role: 'assistant',
            index: 15,
            messageKey: 'a:imp',
            rawText: 'P0 建议\n- 加互斥锁\n- 精细化撤销',
            displayProse: 'P0 建议\n- 加互斥锁\n- 精细化撤销',
            gcbCodeBlocks: ['{"v":1,"type":"done","session":"s-mxe33e1y-x6x3","request":"r1","round":1,"summary":"已按 P0-P3 整理改进意见。"}'],
          },
        ],
      },
      {
        platform: 'gemini',
        tabId: 99,
        workspaceId: 'ws-av',
        projectName: 'AgentVault',
        os: 'windows',
        mode: 'agent',
        autoSend: true,
        nowMs: baseTs + 700_000,
      },
    );

    expect(domReconciled.changed).toBe(true);
    const msgs = domReconciled.checkpoint!.messages!;
    // Virtual-scroll safety: earlier u1/a1/u2 NOT in DOM are preserved!
    expect(msgs.slice(0, 4).map((m) => m.id)).toEqual(['u1', 'a1', 'u2', 'a13']);
    // Rich local durationMs on a13 tool_chain is preserved!
    const a13Chain = msgs[3]!.parts.find((p) => p.kind === 'tool_chain');
    expect(a13Chain && a13Chain.kind === 'tool_chain' ? a13Chain.items[0]!.durationMs : 0).toBe(42);
    // Dropped R14 inserted right between a13 and a15 with isDriftRecoveryProse & no duplicate walkthrough
    const insertedR14 = msgs[4]!;
    expect(insertedR14.round).toBe(14);
    expect(insertedR14.isDriftRecoveryProse).toBe(true);
    expect(insertedR14.parts.some((p) => p.kind === 'walkthrough')).toBe(false);
    expect(msgs[5]!.id).toBe('a15');
    // Legacy orphan "-" bullets repaired on a-imp
    const repairedImpText = (msgs[7]!.parts[0] as { kind: 'text'; text: string }).text;
    expect(repairedImpText).toBe('P0 建议\n- 加互斥锁\n- 精细化撤销');

    // Timeline groups into 3 completed turns with R14 promoted to finalMessages of turn 2!
    const segs = groupChatTimelineSegments(msgs);
    expect(segs).toHaveLength(3);
    expect(segs[0]!.completed).toBe(true);
    expect(segs[0]!.intermediateMessages).toHaveLength(0);
    expect(segs[1]!.completed).toBe(true);
    expect(segs[1]!.intermediateMessages.map((m) => m.id)).toEqual(['a13']);
    expect(segs[1]!.finalMessages).toHaveLength(2);
    expect(segs[1]!.finalMessages[0]!.isDriftRecoveryProse).toBe(true);
    expect(segs[2]!.completed).toBe(true);
    expect(segs[2]!.intermediateMessages).toHaveLength(0);

    // Zero-clone sidebar summary deduplicates split sessions and reflects cumulative rounds
    const summaries = summarizeRecentSessions([cpOld, cpNew]);
    expect(summaries).toHaveLength(1);
    expect(summaries[0]!.round).toBe(16);
  });

  it('uses LCS alignment so a repeated short user prompt never skips intermediate stored turns', () => {
    const base = makeBaseCheckpoint({
      sessionId: 's-lcs',
      round: 3,
      messages: [
        { id: 'u1', role: 'user', round: 1, timestampMs: 1000, parts: [{ kind: 'text', text: '第一步' }] },
        { id: 'a1', role: 'assistant', round: 1, timestampMs: 2000, parts: [{ kind: 'text', text: '完成第一步细节说明。' }] },
        { id: 'u2', role: 'user', round: 2, timestampMs: 3000, parts: [{ kind: 'text', text: '继续' }] },
        { id: 'a2', role: 'assistant', round: 2, timestampMs: 4000, parts: [{ kind: 'text', text: '完成第二步细节说明。' }] },
      ],
    });

    // DOM has an earlier unmatched "继续" before "第一步" — greedy match would jump straight to u2!
    const res = reconcileCheckpointWithDomTranscript(
      base,
      {
        route: '/app/f724c676',
        conversationKey: 'conv:f724c676',
        documentId: 'doc-1',
        generating: false,
        turns: [
          { role: 'user', index: 0, messageKey: 'u:pre', rawText: '继续', isInternalGcbEnvelope: false, extractedUserPrompt: '继续' },
          { role: 'user', index: 1, messageKey: 'u:1', rawText: '第一步', isInternalGcbEnvelope: false, extractedUserPrompt: '第一步' },
          { role: 'assistant', index: 0, messageKey: 'a:1', rawText: '完成第一步细节说明。', displayProse: '完成第一步细节说明。' },
          { role: 'user', index: 2, messageKey: 'u:2', rawText: '继续', isInternalGcbEnvelope: false, extractedUserPrompt: '继续' },
          { role: 'assistant', index: 1, messageKey: 'a:2', rawText: '完成第二步细节说明。', displayProse: '完成第二步细节说明。' },
        ],
      },
      {
        platform: 'gemini',
        tabId: 10,
        workspaceId: 'ws-av',
        projectName: 'AgentVault',
        os: 'windows',
        mode: 'agent',
        autoSend: true,
        nowMs: 5000,
      },
    );

    // Must prepend only the single unmatched "继续" without duplicating u1/a1/u2/a2!
    expect(res.checkpoint!.messages!).toHaveLength(5);
    expect(res.checkpoint!.messages!.slice(1).map((m) => m.id)).toEqual(['u1', 'a1', 'u2', 'a2']);
  });
});

describe('Cross-tab continuation, AgentRuntime.syncConversationHistory, and Workbench UI', () => {
  it('allows continuing a persisted conversation across different tabId/documentId while isolating conv:new', () => {
    const persisted = makeBaseCheckpoint({ sessionId: 's-p' });
    expect(
      canContinueConversationThread({
        checkpoint: persisted,
        isActiveRun: false,
        hasContinueHandler: true,
        selectedWorkspaceId: 'ws-av',
        activeTab: {
          tabId: 999, // Different tab after browser reopen!
          platform: 'gemini',
          conversationKey: 'conv:f724c676',
          documentId: 'doc-brand-new',
        },
      }),
    ).toBe(true);

    // Different conversation key -> false
    expect(
      canContinueConversationThread({
        checkpoint: persisted,
        isActiveRun: false,
        hasContinueHandler: true,
        selectedWorkspaceId: 'ws-av',
        activeTab: {
          tabId: 10,
          platform: 'gemini',
          conversationKey: 'conv:other',
          documentId: 'doc-1',
        },
      }),
    ).toBe(false);

    // Unsaved conv:new stays strictly bound to tabId + documentId
    const unsaved = makeBaseCheckpoint({
      sessionId: 's-new',
      binding: { tabId: 10, documentId: 'doc-1', conversationKey: 'conv:new', workspaceId: 'ws-av' },
    });
    expect(
      canContinueConversationThread({
        checkpoint: unsaved,
        isActiveRun: false,
        hasContinueHandler: true,
        selectedWorkspaceId: 'ws-av',
        activeTab: { tabId: 11, platform: 'gemini', conversationKey: 'conv:new', documentId: 'doc-1' },
      }),
    ).toBe(false);
    expect(
      canContinueConversationThread({
        checkpoint: unsaved,
        isActiveRun: false,
        hasContinueHandler: true,
        selectedWorkspaceId: 'ws-av',
        activeTab: { tabId: 10, platform: 'gemini', conversationKey: 'conv:new', documentId: 'doc-1' },
      }),
    ).toBe(true);
  });

  it('switches per-conversation checkpoints when idle, ignores external DOM chats, preserves paused route isolation, and keeps other threads on resetSession', async () => {
    const store = new MultiSessionMemoryStore();
    const cpA = makeBaseCheckpoint({
      sessionId: 's-a',
      binding: { tabId: 1, documentId: 'd-a', conversationKey: 'conv:aaa', workspaceId: 'ws-av' },
      updatedAtMs: 1000,
    });
    const cpB = makeBaseCheckpoint({
      sessionId: 's-b',
      binding: { tabId: 2, documentId: 'd-b', conversationKey: 'conv:bbb', workspaceId: 'ws-av' },
      updatedAtMs: 2000,
    });
    // Legacy external DOM-synthesized checkpoint (protocolBootstrapped=false) must be ignored everywhere
    const cpExternalLegacy = makeBaseCheckpoint({
      sessionId: 's-dom-ext999',
      binding: { tabId: 9, documentId: 'd-ext', conversationKey: 'conv:ext999', workspaceId: 'ws-av' },
      protocolBootstrapped: false,
      domSynthesized: true,
      updatedAtMs: 3000,
    });
    await store.saveCheckpoint(cpExternalLegacy);
    await store.saveCheckpoint(cpA);
    await store.saveCheckpoint(cpB);

    // summarizeRecentSessions must exclude legacy external checkpoints
    const recent = summarizeRecentSessions([cpA, cpB, cpExternalLegacy], 10);
    expect(recent.map((r) => r.conversationKey)).toEqual(['conv:bbb', 'conv:aaa']);

    let currentSnap: ConversationSnapshot = {
      route: '/app/aaa',
      conversationKey: 'conv:aaa',
      assistantMessageKey: 'a:0',
      userMessageKey: 'u:0',
      assistantTurnCount: 1,
      userTurnCount: 1,
      text: '已分析仓库。',
      gcbCodeBlocks: [],
      generating: false,
      draft: '',
      error: null,
      platformBlocked: false,
      documentId: 'd-a2',
    };
    const sentTexts: string[] = [];
    const adapter: PlatformAdapter = {
      snapshot: async () => currentSnap,
      send: async (text: string, _expected: Pick<ConversationBinding, 'documentId' | 'conversationKey'>): Promise<SendReceipt> => {
        sentTexts.push(text);
        return {
          ok: true,
          submittedAtMs: Date.now(),
          userMessageKey: 'u:1',
          assistantBaselineKey: currentSnap.assistantMessageKey,
          assistantBaselineCount: currentSnap.assistantTurnCount,
        };
      },
      observe: (_listener: (ev: AdapterEvent) => void) => () => undefined,
      stopGeneration: async () => undefined,
      markTurnBaseline: () => undefined,
    };
    const host = {
      hello: vi.fn(async () => ({ protocolVersion: 1, hostVersion: '0.1.0', os: 'windows' })),
      bindSession: vi.fn(async () => ({ sessionId: 's', projectName: 'AgentVault', workspaceId: 'ws-av' })),
      closeSession: vi.fn(async () => undefined),
      onDisconnect: vi.fn(() => () => undefined),
    } as unknown as ToolClient;

    const runtime = new AgentRuntime(adapter, host, store);
    await runtime.recover();
    expect(runtime.getCheckpoint()?.sessionId).toBe('s-b');

    // Switch to conv:aaa (Workbench-created session)
    await runtime.syncConversationHistory({
      platform: 'gemini',
      conversationKey: 'conv:aaa',
      tabId: 55,
      documentId: 'd-a2',
      workspaceId: 'ws-av',
    });
    expect(runtime.getCheckpoint()?.sessionId).toBe('s-a');
    expect(runtime.getCheckpoint()?.binding.tabId).toBe(55);

    // Visiting an external conversation (no Workbench checkpoint) must NEVER synthesize or save a checkpoint,
    // and detaches the idle previous Workbench session view cleanly.
    const externalSync = await runtime.syncConversationHistory({
      platform: 'gemini',
      conversationKey: 'conv:external-chat',
      tabId: 77,
      documentId: 'doc-ext',
      route: '/app/external-chat',
      workspaceId: 'ws-av',
      projectName: 'AgentVault',
      transcript: {
        route: '/app/external-chat',
        conversationKey: 'conv:external-chat',
        documentId: 'doc-ext',
        generating: false,
        turns: [
          { role: 'user', index: 0, messageKey: 'u:0', rawText: 'fork MCP-SuperAssistant-G', isInternalGcbEnvelope: false, extractedUserPrompt: 'fork MCP-SuperAssistant-G' },
          { role: 'assistant', index: 0, messageKey: 'a:0', rawText: '好的，我用 GitHub MCP Server 处理。', displayProse: '好的，我用 GitHub MCP Server 处理。' },
        ],
      },
    });
    expect(externalSync).toBeNull();
    expect(runtime.getCheckpoint()).toBeNull();
    expect(Array.from(store.records.values()).some((c) => c.binding.conversationKey === 'conv:external-chat')).toBe(false);

    // Even a legacy persisted external checkpoint (protocolBootstrapped=false) is ignored on sync
    const legacyExtSync = await runtime.syncConversationHistory({
      platform: 'gemini',
      conversationKey: 'conv:ext999',
      tabId: 77,
      documentId: 'd-ext',
      route: '/app/ext999',
      workspaceId: 'ws-av',
    });
    expect(legacyExtSync).toBeNull();
    expect(runtime.getCheckpoint()).toBeNull();

    // Direct call to reconcileCheckpointWithDomTranscript(null, ...) never synthesizes a checkpoint
    const directRes = reconcileCheckpointWithDomTranscript(
      null,
      {
        route: '/app/external-gcb-discussion',
        conversationKey: 'conv:external-gcb-discussion',
        documentId: 'doc-disc',
        generating: false,
        turns: [
          { role: 'user', index: 0, messageKey: 'u:0', rawText: '讨论 GCB 提示词', isInternalGcbEnvelope: false, extractedUserPrompt: '讨论 GCB 提示词' },
          {
            role: 'assistant',
            index: 0,
            messageKey: 'a:0',
            rawText: '示例',
            displayProse: '示例',
            gcbCodeBlocks: [JSON.stringify({ v: 1, session: 's-fake', request: 'r1', round: 1, type: 'done', summary: '示例', tests: 'not_run' })],
          },
        ],
      },
      {
        platform: 'gemini',
        tabId: 77,
        workspaceId: 'ws-av',
        projectName: 'AgentVault',
        os: 'windows',
        mode: 'edit',
        autoSend: true,
      },
    );
    expect(directRes).toEqual({ checkpoint: null, changed: false });

    // Switch back to Workbench session conv:aaa and continue it
    await runtime.syncConversationHistory({
      platform: 'gemini',
      conversationKey: 'conv:aaa',
      tabId: 55,
      documentId: 'd-a2',
      workspaceId: 'ws-av',
    });
    expect(runtime.getCheckpoint()?.sessionId).toBe('s-a');

    // Switch to empty conv:new clears current view WITHOUT deleting saved checkpoints
    await runtime.syncConversationHistory({
      platform: 'gemini',
      conversationKey: 'conv:new',
      tabId: 56,
      documentId: 'd-new',
      workspaceId: 'ws-av',
    });
    expect(runtime.getCheckpoint()).toBeNull();
    expect(store.records.has('s-a')).toBe(true);
    expect(store.records.has('s-b')).toBe(true);

    // Reload conv:aaa and start a follow-up (enters SEND_RESULT)
    await runtime.syncConversationHistory({
      platform: 'gemini',
      conversationKey: 'conv:aaa',
      tabId: 55,
      documentId: 'd-a2',
      workspaceId: 'ws-av',
    });
    await runtime.continueUserConversation({
      userMessage: '帮我检查 server.py',
      tabId: 55,
      sendImmediately: false,
    });
    expect(runtime.getCheckpoint()!.binding.conversationKey).toBe('conv:aaa');
    expect(runtime.getCheckpoint()!.pendingOutboundText).toContain('帮我检查 server.py');

    // While active (SEND_RESULT), syncConversationHistory is strictly a no-op!
    await runtime.syncConversationHistory({
      platform: 'gemini',
      conversationKey: 'conv:bbb',
      tabId: 1,
      documentId: 'd-b',
      workspaceId: 'ws-av',
    });
    expect(runtime.getCheckpoint()!.binding.conversationKey).toBe('conv:aaa');

    // When PAUSED, automatic switch to another (or external) conversation is blocked for isolation
    await runtime.pause();
    await runtime.syncConversationHistory({
      platform: 'gemini',
      conversationKey: 'conv:external-chat',
      tabId: 55,
      documentId: 'doc-ext',
      workspaceId: 'ws-av',
    });
    expect(runtime.getCheckpoint()!.binding.conversationKey).toBe('conv:aaa');

    // resetSession uses clearLatestPointer() so s-a and s-b stay safely persisted
    await runtime.resetSession();
    expect(await store.loadLatestCheckpoint()).toBeNull();
    expect(store.records.has('s-a')).toBe(true);
    expect(store.records.has('s-b')).toBe(true);
    expect(sentTexts).toHaveLength(0);
    runtime.dispose();
  });

  it('renders single-round direct completion bar, cross-tab continue button, recent sessions switcher, and wrapped scroll button', async () => {
    const continueSpy = vi.fn(async () => undefined);
    const startSpy = vi.fn(async () => undefined);
    const switchSpy = vi.fn(async () => undefined);

    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = mountWorkbenchApp(root, {
      openSetupPage: vi.fn(async () => undefined),
      openActivityPage: vi.fn(async () => undefined),
      focusGeminiTab: vi.fn(async () => undefined),
      pickWorkspace: vi.fn(async () => undefined),
      selectWorkspace: vi.fn(async () => undefined),
      updatePreferences: vi.fn(async () => undefined),
      startTask: startSpy,
      continueTask: continueSpy,
      switchConversation: switchSpy,
      enqueueSteering: vi.fn(async () => undefined),
      confirmSend: vi.fn(async () => undefined),
      decideApproval: vi.fn(async () => undefined),
      pause: vi.fn(async () => undefined),
      resume: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      requestCompaction: vi.fn(async () => ''),
      restoreLatestCheckpoint: vi.fn(async () => []),
    });

    ui.updateState({
      hostConnected: true,
      hostError: null,
      hostInfo: null,
      workspaces: [{ workspaceId: 'ws-av', name: 'AgentVault', rootPath: 'E:\\AgentVault', trust: 'trusted' } as never],
      preferences: { mode: 'agent', autoSend: true, selectedWorkspaceId: 'ws-av', agentAllowedCommands: [] },
      activeTabGemini: {
        tabId: 777, // Reopened tab (differs from cp.binding.tabId = 10)
        platform: 'gemini',
        conversationKey: 'conv:f724c676',
        documentId: 'doc-reopened',
        generating: false,
        hasDraft: false,
      },
      checkpoint: makeBaseCheckpoint({
        sessionId: 's-single',
        round: 16,
        messages: [
          { id: 'u-16', role: 'user', round: 16, timestampMs: 1000, parts: [{ kind: 'text', text: '改进意见' }] },
          {
            id: 'a-16',
            role: 'assistant',
            round: 16,
            timestampMs: 2000,
            parts: [
              { kind: 'text', text: '1. 加锁\n  - 现状：无锁' },
              { kind: 'walkthrough', summary: '已整理改进意见', modifiedFiles: [], testStatus: 'not_run', rounds: 16 },
            ],
          },
        ],
      }),
      recentSessions: [
        {
          sessionId: 's-single',
          platform: 'gemini',
          conversationKey: 'conv:f724c676',
          workspaceId: 'ws-av',
          projectName: 'AgentVault',
          round: 16,
          state: 'COMPLETED',
          summary: '已整理改进意见',
          updatedAtMs: 2000,
        },
        {
          sessionId: 's-other',
          platform: 'gemini',
          conversationKey: 'conv:99887766',
          route: '/app/99887766',
          workspaceId: 'ws-av',
          projectName: 'OtherRepo',
          round: 4,
          state: 'COMPLETED',
          summary: '排查构建失败',
          updatedAtMs: 1500,
        },
      ],
    });

    // Single-round direct reply renders cleanly with zero redundant process banner or walkthrough chrome (Codex style)
    expect(root.querySelectorAll('[data-testid="wb-process-toggle"]')).toHaveLength(0);
    expect(root.querySelector('[data-testid="wb-process-direct-summary"]')).toBeNull();
    expect(root.querySelector('[data-testid="wb-walkthrough-card"]')).toBeNull();
    expect(root.querySelector('.wb-msg-final')?.textContent).toContain('加锁');
    expect(root.querySelector('[data-testid="wb-copy-reply-btn"]')).not.toBeNull();

    // Scroll button is docked inside `.wb-stream-wrap`
    expect(root.querySelector('.wb-stream-wrap > .wb-scroll-bottom-btn')).not.toBeNull();

    // Cross-tab submit continues the thread instead of resetting to R1!
    // Send button stays hidden when idle & empty, and pops in once the user types
    const submitBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-submit"]')!;
    expect(submitBtn.hidden).toBe(true);
    expect(submitBtn.getAttribute('aria-label')).toBe('继续对话');
    const textarea = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!;
    textarea.value = '落地 P0 修复';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    expect(submitBtn.hidden).toBe(false);
    submitBtn.click();
    await Promise.resolve();
    expect(continueSpy).toHaveBeenCalledWith('落地 P0 修复');
    expect(startSpy).not.toHaveBeenCalled();

    // Other remembered session shows grouped under its project folder in left sidebar and triggers switchConversation on click
    const leftText = root.querySelector('.wb-session-list')?.textContent ?? '';
    expect(leftText).toContain('OtherRepo');
    const recentBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-recent-session-item"]')!;
    expect(recentBtn.textContent).toContain('排查构建失败');
    recentBtn.click();
    await Promise.resolve();
    expect(switchSpy).toHaveBeenCalledWith({
      platform: 'gemini',
      conversationKey: 'conv:99887766',
      route: '/app/99887766',
    });

    root.remove();
  });
});
