// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  DomAIStudioAdapter,
  DomGeminiAdapter,
  extractAssistantDisplay,
  isSnapshotVisiblyEmpty,
  readAIStudioSnapshot,
  stripTurnMetadataTimestampLines,
} from '../src/adapter';
import * as aistudioModule from '../src/adapter/aistudio';
import * as commonModule from '../src/adapter/common';
import * as geminiModule from '../src/adapter/gemini';
import { AdapterEvent, ConversationSnapshot, PlatformAdapter } from '../src/adapter/common/types';
import { AgentRuntime } from '../src/agent/loop';
import { ToolClient } from '../src/native/client';
import { filterStreamingGcbFence } from '../src/protocol/streaming-filter';
import { CheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';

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
      sessionId: 's-ais-reg',
      workspaceId: 'ws-1',
      projectName: 'demo',
      os: 'windows',
      mode: 'agent',
    })),
    closeSession: vi.fn(async () => undefined),
    executeTool: vi.fn(async () => ({
      ok: true,
      data: {},
    })),
    exportLogs: vi.fn(async () => ({ session: null, entries: [] })),
    onDisconnect: vi.fn(() => () => undefined),
  } as unknown as ToolClient;
}

describe('Adapter common / gemini / aistudio modular organization', () => {
  it('exposes clean platform-separated modules alongside unified barrel exports', () => {
    expect(typeof commonModule.extractAssistantDisplay).toBe('function');
    expect(typeof commonModule.stripTurnMetadataTimestampLines).toBe('function');
    expect(typeof commonModule.isSnapshotVisiblyEmpty).toBe('function');
    expect(typeof commonModule.readModelPickerSnapshot).toBe('function');

    expect(geminiModule.DomGeminiAdapter).toBe(DomGeminiAdapter);
    expect(typeof geminiModule.readDomSnapshot).toBe('function');
    expect(typeof geminiModule.sendMessageToGemini).toBe('function');

    expect(aistudioModule.DomAIStudioAdapter).toBe(DomAIStudioAdapter);
    expect(typeof aistudioModule.readAIStudioSnapshot).toBe('function');
    expect(typeof aistudioModule.sendMessageToAIStudio).toBe('function');
    expect(typeof aistudioModule.readAIStudioRunSettingsModelSnapshot).toBe('function');
  });
});

describe('AI Studio streaming, Generating code card, and protocol extraction hardening', () => {
  it('strips AI Studio turn timestamps/durations and detects Generating code partial JSON streams', () => {
    expect(stripTurnMetadataTimestampLines('8:00 AM25.9s')).toBe('');
    expect(stripTurnMetadataTimestampLines('8:57 AM')).toBe('');
    expect(stripTurnMetadataTimestampLines('Model 8:00 AM\n你好\n\n9:09 AM1m4.4s')).toBe('你好');

    const partialCard = filterStreamingGcbFence(
      '重新发出排查请求。\n\nGenerating code\n\nShow code\n\n{"v":1,"type"',
    );
    expect(partialCard.inGcbFence).toBe(true);
    expect(partialCard.visibleProse).toBe('重新发出排查请求。');

    const bareBraceCard = filterStreamingGcbFence('Generating code\n\nShow code\n\n{');
    expect(bareBraceCard.inGcbFence).toBe(true);
    expect(bareBraceCard.visibleProse).toBe('');

    const bannerOnly = filterStreamingGcbFence('正在准备工具调用：\n\nGenerating code\n\nShow code');
    expect(bannerOnly.inGcbFence).toBe(true);
    expect(bannerOnly.visibleProse).toBe('正在准备工具调用：');
  });

  it('treats AI Studio Generating code / Show code shimmer card as generating even when Run Ctrl+Enter is shown, then completes cleanly once Gcb block finishes', async () => {
    window.history.replaceState({}, '', '/prompts/1OOZcGVa426IxkVp7wfHhdciQU1SAeY2D');
    document.body.innerHTML = `
      <main id="chat">
        <ms-chat-turn id="u1" data-turn-role="user">
          <div class="user-prompt-container">请排查问题</div>
        </ms-chat-turn>
      </main>
      <ms-prompt-box>
        <textarea class="textarea" aria-label="Enter a prompt"></textarea>
      </ms-prompt-box>
      <ms-run-button>
        <button aria-label="Run">Run Ctrl ↵</button>
      </ms-run-button>
    `;

    const textarea = document.querySelector<HTMLTextAreaElement>('ms-prompt-box textarea')!;
    const runBtn = document.querySelector<HTMLButtonElement>('ms-run-button button')!;
    runBtn.addEventListener('click', () => {
      const val = textarea.value.trim();
      if (!val) return;
      const u = document.createElement('ms-chat-turn');
      u.setAttribute('data-turn-role', 'user');
      u.textContent = val;
      document.getElementById('chat')!.appendChild(u);
      textarea.value = '';
    });

    const adapter = new DomAIStudioAdapter({
      doc: document,
      win: window,
      documentId: 'ais-gencode-doc',
      debounceMs: 10,
      stabilityCheckMs: 25,
    });
    const events: AdapterEvent[] = [];
    const unsub = adapter.observe((ev) => events.push(ev));

    const receipt = await adapter.send('开始第 43 轮', {
      documentId: 'ais-gencode-doc',
      conversationKey: 'aistudio:prompt:1OOZcGVa426IxkVp7wfHhdciQU1SAeY2D',
    });
    expect(receipt.ok).toBe(true);

    // Simulate AI Studio showing `Generating code / Show code` + partial JSON + footer `9:00 AM 12s`
    // while bottom Run button already shows `Run Ctrl ↵` (exact scenario from real screenshot!)
    const modelTurn = document.createElement('ms-chat-turn');
    modelTurn.id = 'turn-r43';
    modelTurn.setAttribute('data-turn-role', 'model');
    modelTurn.innerHTML = `
      <div class="code-gen-card">
        <span>Generating code</span>
        <button type="button">Show code</button>
        <div>{"v":1,"type"</div>
      </div>
      <div class="turn-footer">
        <button type="button" aria-label="Copy">Copy</button>
        <span>9:00 AM</span>
        <span>12s</span>
      </div>
    `;
    document.getElementById('chat')!.appendChild(modelTurn);

    const midSnap = readAIStudioSnapshot(document, window.location.href, 'ais-gencode-doc');
    expect(midSnap.generating).toBe(true);
    expect(midSnap.streamingGcbBlock).toBe(true);
    expect(midSnap.gcbCodeBlocks).toEqual([]);
    expect(midSnap.displayProse).toBe('');

    // Wait well past stabilityCheckMs: must NOT emit premature turn_completed!
    await new Promise((r) => setTimeout(r, 120));
    expect(events.some((e) => e.type === 'turn_completed')).toBe(false);

    // Now AI Studio finishes rendering the complete `<ms-code-block language="gcb">`
    const completeEnvelope = JSON.stringify({
      v: 1,
      type: 'calls',
      session: 's-ais-reg',
      request: 'r43',
      round: 43,
      calls: [{ id: 'c1', name: 'read_files', args: { files: [{ path: 'README.md' }] } }],
    });
    modelTurn.innerHTML = `
      <p>读取相关实现：</p>
      <ms-code-block language="gcb">
        <header><span>Gcb</span><button type="button" aria-label="Copy code">Copy</button></header>
        <pre>${completeEnvelope}</pre>
      </ms-code-block>
      <div class="turn-footer">
        <button type="button" aria-label="Copy">Copy</button>
        <span>9:00 AM</span>
        <span>12s</span>
      </div>
    `;

    await vi.waitFor(
      () => {
        expect(events.filter((e) => e.type === 'turn_completed')).toHaveLength(1);
      },
      { timeout: 600, interval: 15 },
    );

    const completed = events.find((e) => e.type === 'turn_completed')!;
    expect(completed.snapshot.gcbCodeBlocks).toEqual([completeEnvelope]);
    expect(completed.snapshot.displayProse).toBe('读取相关实现：');
    expect(completed.snapshot.generating).toBe(false);

    unsub();
  });

  it('holds back premature completion during mid-prose pauses and thought-only turns until final GCB block lands', async () => {
    window.history.replaceState({}, '', '/prompts/pause-test-1');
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
    });

    const adapter = new DomAIStudioAdapter({
      doc: document,
      win: window,
      documentId: 'ais-pause-doc',
      debounceMs: 10,
      stabilityCheckMs: 25,
      noEnvelopeGraceMs: 180,
      emptyReplyGraceMs: 200,
    });
    const events: AdapterEvent[] = [];
    const unsub = adapter.observe((ev) => events.push(ev));

    await adapter.send('继续', {
      documentId: 'ais-pause-doc',
      conversationKey: 'aistudio:prompt:pause-test-1',
    });

    // Phase 1: Thought-only shell with bare timestamp `8:57 AM` (like R40/R44)
    const modelTurn = document.createElement('ms-chat-turn');
    modelTurn.id = 'turn-r47';
    modelTurn.setAttribute('data-turn-role', 'model');
    modelTurn.innerHTML = `
      <ms-thought-chunk>Investigating composer-images.ts...</ms-thought-chunk>
      <div>8:57 AM</div>
    `;
    document.getElementById('chat')!.appendChild(modelTurn);

    const thoughtSnap = readAIStudioSnapshot(document, window.location.href, 'ais-pause-doc');
    expect(thoughtSnap.displayProse).toBe('');
    expect(isSnapshotVisiblyEmpty(thoughtSnap)).toBe(true);
    expect(thoughtSnap.thinkingTextLength).toBeGreaterThan(10);

    await new Promise((r) => setTimeout(r, 80));
    expect(events.some((e) => e.type === 'turn_completed')).toBe(false);

    // Phase 2: Mid-character prose pause (`先` / `定位工作台等待态提`) with no stop button
    modelTurn.innerHTML = `
      <ms-thought-chunk>Investigating composer-images.ts... done.</ms-thought-chunk>
      <p>先</p>
      <div>9:10 AM16.5s</div>
    `;
    await new Promise((r) => setTimeout(r, 80));
    // Must still wait for `noEnvelopeGraceMs` (180ms) instead of firing after 25ms!
    expect(events.some((e) => e.type === 'turn_completed')).toBe(false);

    // Phase 3: Model finishes full prose and closed GCB block
    const donePayload = JSON.stringify({
      v: 1,
      type: 'done',
      session: 's-ais-reg',
      request: 'r47',
      round: 47,
      summary: '已完成修改',
    });
    modelTurn.innerHTML = `
      <ms-thought-chunk>Investigating composer-images.ts... done.</ms-thought-chunk>
      <p>先整理并完成全部修改。</p>
      <ms-code-block language="gcb"><pre>${donePayload}</pre></ms-code-block>
      <div>9:10 AM16.5s</div>
    `;

    await vi.waitFor(
      () => {
        expect(events.filter((e) => e.type === 'turn_completed')).toHaveLength(1);
      },
      { timeout: 600, interval: 15 },
    );

    const completed = events.find((e) => e.type === 'turn_completed')!;
    expect(completed.snapshot.gcbCodeBlocks).toEqual([donePayload]);
    expect(completed.snapshot.displayProse).toBe('先整理并完成全部修改。');

    unsub();
  });

  it('extracts completed GCB JSON from collapsed ms-code-block inside mat-expansion-panel while excluding thoughts, blockquotes, and sr-only nodes', () => {
    const fakeThought = JSON.stringify({
      v: 1,
      type: 'calls',
      session: 's-fake',
      request: 'r1',
      round: 1,
      calls: [{ id: 'c1', name: 'project_info', args: {} }],
    });
    const fakeQuote = JSON.stringify({
      v: 1,
      type: 'calls',
      session: 's-quote',
      request: 'r1',
      round: 1,
      calls: [{ id: 'c1', name: 'project_info', args: {} }],
    });
    const realCollapsed = JSON.stringify({
      v: 1,
      type: 'calls',
      session: 's-real',
      request: 'r1',
      round: 1,
      calls: [{ id: 'c1', name: 'list_files', args: { path: 'extension' } }],
    });

    window.history.replaceState({}, '', '/prompts/collapsed-code-1');
    document.body.innerHTML = `
      <ms-chat-turn id="turn-collapsed" data-turn-role="model">
        <ms-thought-chunk><pre><code>${fakeThought}</code></pre></ms-thought-chunk>
        <blockquote><ms-code-block language="gcb"><pre>${fakeQuote}</pre></ms-code-block></blockquote>
        <span class="sr-only"><ms-code-block language="gcb"><pre>${fakeQuote}</pre></ms-code-block></span>
        <p>已折叠的工具调用：</p>
        <mat-expansion-panel>
          <div class="mat-expansion-panel-content" style="visibility: hidden" aria-hidden="true">
            <ms-code-block language="gcb"><pre>${realCollapsed}</pre></ms-code-block>
          </div>
        </mat-expansion-panel>
      </ms-chat-turn>
    `;

    const snap = readAIStudioSnapshot(document, window.location.href, 'ais-col-1');
    expect(snap.gcbCodeBlocks).toEqual([realCollapsed]);
    expect(snap.displayProse).toContain('已折叠的工具调用：');
    expect(snap.displayProse).not.toContain('list_files');
  });

  it('detects inline AI Studio rate-limit model turns as platformBlocked without false-triggering on normal prose mentioning rate limits', async () => {
    window.history.replaceState({}, '', '/prompts/rate-limit-test');
    document.body.innerHTML = `
      <ms-chat-turn id="turn-rl" data-turn-role="model">
        <p>You've reached your rate limit. Please try again later.</p>
        <div>9:16 AM8.4s</div>
      </ms-chat-turn>
    `;

    const rlSnap = readAIStudioSnapshot(document, window.location.href, 'ais-rl-doc');
    expect(rlSnap.platformBlocked).toBe(true);
    expect(rlSnap.error).toBe("You've reached your rate limit. Please try again later.");

    // Normal technical prose mentioning rate limit must NOT trigger platformBlocked
    document.body.innerHTML = `
      <ms-chat-turn id="turn-normal" data-turn-role="model">
        <p>我们在 retry-policy.ts 中完善了 rate limit 退避重试和错误分类逻辑，现在继续检查相关单测。</p>
        <div>9:17 AM10s</div>
      </ms-chat-turn>
    `;
    const normalSnap = readAIStudioSnapshot(document, window.location.href, 'ais-rl-doc');
    expect(normalSnap.platformBlocked).toBe(false);
    expect(normalSnap.error).toBeNull();
    expect(normalSnap.displayProse).toContain('rate limit');

    // Verify AgentRuntime pauses as platformBlockedPaused instead of sending a `[协议提醒]` round
    let currentSnap: ConversationSnapshot = {
      route: '/prompts/rate-limit-test',
      conversationKey: 'aistudio:prompt:rate-limit-test',
      assistantMessageKey: null,
      userMessageKey: null,
      assistantTurnCount: 0,
      userTurnCount: 0,
      text: '',
      gcbCodeBlocks: [],
      displayProse: '',
      generating: false,
      draft: '',
      composerReady: true,
      lastUserText: '',
      error: null,
      platformBlocked: false,
      documentId: 'ais-rl-doc',
    };
    const sendSpy = vi.fn(async () => {
      currentSnap = {
        ...currentSnap,
        userTurnCount: currentSnap.userTurnCount + 1,
        assistantTurnCount: 1,
        assistantMessageKey: 'a:turn-rl',
        text: "You've reached your rate limit. Please try again later.",
        displayProse: "You've reached your rate limit. Please try again later.",
        error: "You've reached your rate limit. Please try again later.",
        platformBlocked: true,
        generating: false,
      };
      return {
        ok: true,
        submittedAtMs: Date.now(),
        userMessageKey: 'u:1',
        assistantBaselineKey: null,
        assistantBaselineCount: 0,
      };
    });
    const fakeAdapter: PlatformAdapter = {
      snapshot: vi.fn(async () => structuredClone(currentSnap)),
      send: sendSpy,
      observe: () => () => undefined,
      stopGeneration: vi.fn(async () => undefined),
      markTurnBaseline: vi.fn(),
    };

    const runtime = new AgentRuntime(fakeAdapter, createStubHost(), new MemoryStore(), {
      aiPollIntervalMs: 15,
      aiTimeoutMs: 5000,
    });
    await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '继续修改',
      mode: 'agent',
      autoSend: true,
      platform: 'aistudio',
    });

    await vi.waitFor(
      () => {
        expect(runtime.getCheckpoint()?.state).toBe('PAUSED');
      },
      { timeout: 600, interval: 15 },
    );

    const cp = runtime.getCheckpoint()!;
    expect(cp.platformBlockedPaused).toBe(true);
    expect(sendSpy).toHaveBeenCalledTimes(1); // Must NOT send an auto-reminder round!
    runtime.dispose();
  });

  it('prevents AgentRuntime fallback polling from completing while streamingGcbBlock is active or AI Studio thoughts are still growing', async () => {
    let pollStep = 0;
    let currentSnap: ConversationSnapshot = {
      route: '/prompts/poll-guard-1',
      conversationKey: 'aistudio:prompt:poll-guard-1',
      assistantMessageKey: null,
      userMessageKey: null,
      assistantTurnCount: 0,
      userTurnCount: 0,
      text: '',
      gcbCodeBlocks: [],
      displayProse: '',
      thinkingTextLength: 0,
      streamingGcbBlock: false,
      generating: false,
      draft: '',
      composerReady: true,
      lastUserText: '',
      error: null,
      platformBlocked: false,
      documentId: 'ais-poll-doc',
    };

    const doneJson = JSON.stringify({
      v: 1,
      type: 'done',
      session: 's-poll-ais',
      request: 'r1',
      round: 1,
      summary: '轮询保护验证通过',
    });

    const fakeAdapter: PlatformAdapter = {
      snapshot: vi.fn(async () => {
        pollStep += 1;
        if (pollStep <= 2) {
          // Initial startTask snapshots
          return structuredClone(currentSnap);
        }
        if (pollStep <= 5) {
          // Simulated thought-only / partial Generating code ticks with generating=false
          return structuredClone({
            ...currentSnap,
            assistantTurnCount: 1,
            assistantMessageKey: 'a:turn-1',
            text: 'Generating code Show code {"v":1,"type"',
            displayProse: '',
            streamingGcbBlock: true,
            thinkingTextLength: 100 * pollStep,
            generating: false,
          });
        }
        // Finally complete GCB envelope lands!
        return structuredClone({
          ...currentSnap,
          assistantTurnCount: 1,
          assistantMessageKey: 'a:turn-1',
          text: `已完成\n${doneJson}`,
          displayProse: '已完成',
          gcbCodeBlocks: [doneJson],
          streamingGcbBlock: false,
          thinkingTextLength: 500,
          generating: false,
        });
      }),
      send: vi.fn(async () => {
        currentSnap = { ...currentSnap, userTurnCount: 1 };
        return {
          ok: true,
          submittedAtMs: Date.now(),
          userMessageKey: 'u:1',
          assistantBaselineKey: null,
          assistantBaselineCount: 0,
        };
      }),
      observe: () => () => undefined,
      stopGeneration: vi.fn(async () => undefined),
      markTurnBaseline: vi.fn(),
    };

    const runtime = new AgentRuntime(fakeAdapter, createStubHost(), new MemoryStore(), {
      aiPollIntervalMs: 15,
      aiTimeoutMs: 5000,
    });
    await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '验证轮询保护',
      mode: 'agent',
      autoSend: true,
      platform: 'aistudio',
      sessionIdOverride: 's-poll-ais',
    });

    await vi.waitFor(
      () => {
        expect(runtime.getCheckpoint()?.state).toBe('COMPLETED');
      },
      { timeout: 1000, interval: 15 },
    );

    const cp = runtime.getCheckpoint()!;
    expect(cp.round).toBe(1);
    expect(cp.finalSummary).toBe('轮询保护验证通过');
    expect(fakeAdapter.send).toHaveBeenCalledTimes(1);
    runtime.dispose();
  });

  it('keeps extractAssistantDisplay clean when AI Studio wraps partial GCB JSON in ms-code-block with Generating code header', () => {
    const turn = document.createElement('ms-chat-turn');
    turn.innerHTML = `
      <p>开始检查文件：</p>
      <ms-code-block>
        <div class="code-block-decoration"><span>Generating code</span><button>Show code</button></div>
        <pre>{"v":1,"type"</pre>
      </ms-code-block>
      <div class="turn-timestamp">8:59 AM 11.4s</div>
    `;
    const extracted = extractAssistantDisplay(turn, false, ['ms-code-block[language="gcb"] pre'], []);
    expect(extracted.displayProse).toBe('开始检查文件：');
    expect(extracted.streamingGcbBlock).toBe(true);
  });

  it('skips disabled duplicate Run buttons and re-dispatches input when draft is already populated on AI Studio', async () => {
    window.history.replaceState({}, '', '/prompts/sender-retry-1');
    document.body.innerHTML = `
      <main id="chat"></main>
      <ms-prompt-box><textarea class="textarea" aria-label="Enter a prompt"></textarea></ms-prompt-box>
      <ms-run-button><button aria-label="Run" disabled>Run</button></ms-run-button>
      <ms-run-button><button id="real-run" aria-label="Run" disabled>Run</button></ms-run-button>
    `;
    const textarea = document.querySelector<HTMLTextAreaElement>('ms-prompt-box textarea')!;
    const realRun = document.getElementById('real-run') as HTMLButtonElement;
    textarea.value = '继续推进修复';
    textarea.addEventListener('input', () => {
      if (textarea.value.trim()) {
        realRun.disabled = false;
      }
    });
    realRun.addEventListener('click', () => {
      const u = document.createElement('ms-chat-turn');
      u.setAttribute('data-turn-role', 'user');
      u.textContent = textarea.value;
      document.getElementById('chat')!.appendChild(u);
      textarea.value = '';
    });

    const res = await aistudioModule.sendMessageToAIStudio(
      document,
      '继续推进修复',
      {
        documentId: 'doc-ais-send',
        conversationKey: 'aistudio:prompt:sender-retry-1',
      },
      {
        documentId: 'doc-ais-send',
        getHref: () => window.location.href,
      },
    );
    expect(res.receipt.ok).toBe(true);
    expect(document.querySelectorAll('ms-chat-turn[data-turn-role="user"]')).toHaveLength(1);
  });
});
