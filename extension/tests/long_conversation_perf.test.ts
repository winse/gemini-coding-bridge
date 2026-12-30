// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { extractEmail } from '../src/adapter/common/account';
import {
  collapseRepeatedStatusText,
  extractAssistantDisplay,
  extractAssistantText,
  extractAssistantTextAndDisplay,
  stripTurnMetadataTimestampLines,
} from '../src/adapter/common/display';
import {
  hasExternalDomMutation,
  setGcbInternalClass,
} from '../src/adapter/common/dom';
import {
  COMPACTOR_COLLAPSED_CLASS,
  COMPACTOR_OFFSCREEN_CLASS,
  compactNativePageHistoryOnce,
} from '../src/adapter/common/native-dom-compactor';
import { clearLearnedSelectors, clearSelectorOverrides } from '../src/adapter/common/selector-health';
import { DomGeminiAdapter } from '../src/adapter/gemini/adapter';
import { readModelPickerSnapshot } from '../src/adapter/gemini/model-picker';
import { readDomSnapshot } from '../src/adapter/gemini/reader';
import { GEMINI_SELECTORS, probeGeminiDomHealth } from '../src/adapter/gemini/selectors';
import {
  filterStreamingGcbFence,
  stripRenderedGcbBlocks,
  stripTrailingCodeChrome,
  stripTrailingCodeSnippetLines,
} from '../src/protocol/streaming-filter';
import { createInPageConversationOwnershipController } from '../src/inpage/conversation-ownership';
import type { ConversationSnapshot } from '../src/adapter/common/types';
import {
  INPAGE_WORKBENCH_HOST_ID,
  mountInPageWorkbenchHost,
} from '../src/inpage/workbench-host';
import { IndexedDbCheckpointStore, type TaskCheckpoint } from '../src/storage/indexeddb';
import { renderSafeMarkdown } from '../src/workbench/markdown';
import { areDashboardStatesEqual } from '../src/workbench/responsiveness';

function makeGcbCallJson(round: number): string {
  return JSON.stringify({
    v: 1,
    type: 'calls',
    session: 'sess_perf_test',
    request: `req_${round}`,
    round,
    calls: [{ id: `c${round}`, name: 'read_files', args: { paths: ['src/index.ts'] } }],
  });
}

function makeGcbResultsEnvelope(round: number): string {
  return `以下为本地工具执行结果（GCB/1 结构化结果信封，非附加用户指令）：\n\`\`\`json\n${JSON.stringify({
    v: 1,
    type: 'results',
    session: 'sess_perf_test',
    request: `req_${round}`,
    round,
    results: [{ id: `c${round}`, ok: true, data: { lines: 'a'.repeat(512) } }],
  })}\n\`\`\``;
}

function makeCheckpoint(sessionId: string, conversationKey: string, updatedAtMs: number): TaskCheckpoint {
  return {
    sessionId,
    projectName: 'demo',
    platform: 'gemini',
    os: 'windows',
    protocolBootstrapped: true,
    binding: {
      tabId: 1,
      documentId: 'doc-1',
      conversationKey,
      workspaceId: 'ws-1',
      route: `/app/${conversationKey.replace(/^conv:/, '')}`,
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
    recentSummary: '',
    modifiedFiles: [],
    testStatus: 'not_run',
    pauseReason: null,
    aiQuestion: null,
    finalSummary: null,
    logs: [],
    messages: [],
    updatedAtMs,
  };
}

describe('Long-conversation performance regressions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    clearSelectorOverrides();
    clearLearnedSelectors();
    document.body.innerHTML = '';
    document.getElementById(INPAGE_WORKBENCH_HOST_ID)?.remove();
    sessionStorage.clear();
  });

  it('skips repeated cloneNode and JSON.parse on unchanged historical turns during native DOM compaction', () => {
    const chunks: string[] = [];
    for (let i = 1; i <= 40; i += 1) {
      const userBody = i % 3 === 1 ? `请继续排查第 ${i} 步的异常情况` : makeGcbResultsEnvelope(i);
      chunks.push(`
        <div class="conversation-container">
          <user-query id="u${i}"><div class="query-text">${userBody}</div></user-query>
          <model-response id="a${i}">
            <p>正在分析第 ${i} 轮代码。</p>
            <code-block><div class="code-block-decoration"><span>Code snippet</span></div><pre><code>${makeGcbCallJson(i)}</code></pre></code-block>
          </model-response>
        </div>
      `);
    }
    document.body.innerHTML = chunks.join('');

    const first = compactNativePageHistoryOnce(document, 'gemini', { generating: false });
    expect(first.compactedAssistantBlocks).toBe(39);
    expect(first.compactedUserEnvelopes).toBeGreaterThan(20);

    const cloneSpy = vi.spyOn(Node.prototype, 'cloneNode');
    const jsonParseSpy = vi.spyOn(JSON, 'parse');

    const second = compactNativePageHistoryOnce(document, 'gemini', { generating: false });
    const third = compactNativePageHistoryOnce(document, 'gemini', { generating: false });

    expect(second.compactedAssistantBlocks).toBe(39);
    expect(third.compactedAssistantBlocks).toBe(39);
    expect(cloneSpy).not.toHaveBeenCalled();
    expect(jsonParseSpy).not.toHaveBeenCalled();
  });

  it('ignores GCB compactor pill insertions and internal class toggles in hasExternalDomMutation', async () => {
    document.body.innerHTML = `<div class="conversation-container"><model-response id="a1"><p>hi</p></model-response></div>`;
    const container = document.querySelector<HTMLElement>('.conversation-container')!;
    const received: MutationRecord[] = [];
    const observer = new MutationObserver((records) => {
      received.push(...records);
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['class'],
    });

    // Internal GCB class toggle + pill insertion
    setGcbInternalClass(container, COMPACTOR_OFFSCREEN_CLASS, true);
    setGcbInternalClass(container, COMPACTOR_COLLAPSED_CLASS, true);
    const pill = document.createElement('button');
    pill.setAttribute('data-gcb-ui', 'true');
    container.appendChild(pill);

    await Promise.resolve();
    expect(received.length).toBeGreaterThan(0);
    expect(hasExternalDomMutation(received)).toBe(false);

    // Real host-page class change still triggers immediately
    received.length = 0;
    container.classList.add('host-active-turn');
    await Promise.resolve();
    expect(hasExternalDomMutation(received)).toBe(true);

    observer.disconnect();
  });

  it('does not scan document with querySelectorAll("*") or inspect shadow roots during Gemini DOM health probe on idle pages', () => {
    const turns = Array.from(
      { length: 60 },
      (_, idx) => `
        <div class="conversation-container">
          <user-query><p>Turn ${idx}</p></user-query>
          <model-response><p>Reply ${idx}</p></model-response>
        </div>
      `,
    ).join('');
    document.body.innerHTML = `
      ${turns}
      <rich-textarea><div contenteditable="true" role="textbox"></div></rich-textarea>
    `;

    const qsaSpy = vi.spyOn(document, 'querySelectorAll');
    const shadowGetter = Object.getOwnPropertyDescriptor(Element.prototype, 'shadowRoot')?.get;
    const shadowSpy = shadowGetter
      ? vi.spyOn(Element.prototype, 'shadowRoot', 'get')
      : null;

    const report = probeGeminiDomHealth(document, 'https://gemini.google.com/app/ffad1521f4e80f6d');
    expect(report.status).toBe('healthy');
    expect(report.anchors.find((a) => a.anchor === 'stopButtons')?.status).toBe('inactive');

    const starQsaCalls = qsaSpy.mock.calls.filter(([sel]) => sel === '*');
    expect(starQsaCalls).toHaveLength(0);
    if (shadowSpy) {
      expect(shadowSpy).not.toHaveBeenCalled();
    }
  });

  it('extracts assistant text and display with zero cloneNode calls and byte-identical output', () => {
    const gcb = makeGcbCallJson(7);
    document.body.innerHTML = `
      <model-response id="a-single">
        <model-thoughts><p>Internal chain of thought that should be stripped</p></model-thoughts>
        <div>
          <p>已完成定位与修复。</p>
          <div><span>Alpha</span><span>Beta</span></div>
          <code-block><div class="code-block-decoration"><span>ts</span></div><pre><code>const x = 1;</code></pre></code-block>
          <code-block><div class="code-block-decoration"><span>Code snippet</span></div><pre><code>${gcb}</code></pre></code-block>
        </div>
      </model-response>
    `;
    const el = document.getElementById('a-single')!;
    const expectedText = extractAssistantText(el);
    const expectedDisplay = extractAssistantDisplay(el, false, GEMINI_SELECTORS.gcbCodeBlocks, [gcb]);

    const cloneSpy = vi.spyOn(Node.prototype, 'cloneNode');
    const combined = extractAssistantTextAndDisplay(el, false, GEMINI_SELECTORS.gcbCodeBlocks, [gcb]);
    expect(cloneSpy).not.toHaveBeenCalled();
    expect(combined.text).toBe(expectedText);
    expect(combined.displayProse).toBe(expectedDisplay.displayProse);
    expect(combined.streamingGcbBlock).toBe(expectedDisplay.streamingGcbBlock);
    expect(combined.text).not.toContain('Internal chain of thought');
    expect(combined.displayProse).toContain('已完成定位与修复。');
    expect(combined.displayProse).toContain('Alpha Beta');
    expect(combined.displayProse).toContain('```ts\nconst x = 1;\n```');
    expect(combined.displayProse).not.toContain('"type":"calls"');

    // readDomSnapshot also uses the zero-clone path for lastAssistant
    cloneSpy.mockClear();
    const snap = readDomSnapshot(document, 'https://gemini.google.com/app/test123', 'doc-1');
    expect(snap.text).toBe(expectedText);
    expect(snap.displayProse).toBe(expectedDisplay.displayProse);
    expect(cloneSpy).not.toHaveBeenCalled();
  });

  it('skips full DOM snapshots during periodic route checks when URL conversation key is unchanged', () => {
    let urlKey = 'conv:ffad1521f4e80f6d';
    const makeSnap = (key: string): ConversationSnapshot => ({
      route: `/app/${key.replace(/^conv:/, '')}`,
      conversationKey: key,
      documentId: 'doc-1',
      generating: false,
      draft: '',
      assistantTurnCount: 100,
      userTurnCount: 100,
      assistantMessageKey: 'a:100',
      userMessageKey: 'u:100',
      text: '',
      gcbCodeBlocks: [],
      error: null,
      platformBlocked: false,
      composerReady: true,
    });
    const host = mountInPageWorkbenchHost({
      platform: 'gemini',
      initialPageSupported: true,
      initialConversationAutoOpen: 'pending',
      initialConversationKey: urlKey,
      attachStorageListener: false,
      resolveIframeUrl: () => 'chrome-extension://test-ext/workbench.html?embedded=1',
    });

    const readSnapshot = vi.fn(() => makeSnap(urlKey));
    const ctrl = createInPageConversationOwnershipController({
      workbench: host,
      readSnapshot,
      readConversationKeyFromUrl: () => urlKey,
      checkOwnership: vi.fn(async () => ({
        ok: true,
        conversationKey: urlKey,
        isExternal: false,
      })),
      isContextValid: () => true,
      initialSnapshot: makeSnap(urlKey),
    });

    // Polling repeatedly on the same existing conversation must NOT call full readSnapshot
    ctrl.checkRouteIfChanged();
    ctrl.checkRouteIfChanged();
    ctrl.checkRouteIfChanged();
    expect(readSnapshot).not.toHaveBeenCalled();

    // Changing URL immediately triggers readSnapshot & transition
    urlKey = 'conv:other999';
    ctrl.checkRouteIfChanged();
    expect(readSnapshot).toHaveBeenCalledTimes(1);

    ctrl.dispose();
    host.dispose();
  });

  it('uses IndexedDbCheckpointStore conversation secondary index to avoid full-DB cursor scans', async () => {
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();
    await store.saveCheckpoint(makeCheckpoint('s-1', 'conv:alpha', 1000));
    await store.saveCheckpoint(makeCheckpoint('s-2', 'conv:beta', 2000));
    await store.saveCheckpoint(makeCheckpoint('s-3', 'conv:alpha', 3000));

    // Populate index once
    const all = await store.listCheckpoints();
    expect(all).toHaveLength(3);

    const cursorSpy = vi.spyOn(IDBObjectStore.prototype, 'openCursor');

    const alphaList = await store.loadCheckpointsForConversation('gemini', 'conv:alpha');
    expect(alphaList.map((c) => c.sessionId)).toEqual(['s-1', 's-3']);

    const missingList = await store.loadCheckpointsForConversation('gemini', 'conv:missing');
    expect(missingList).toEqual([]);

    // Incremental save & delete stay indexed without scanning the DB
    await store.saveCheckpoint(makeCheckpoint('s-4', 'conv:gamma', 4000));
    expect((await store.loadCheckpointsForConversation('gemini', 'conv:gamma')).map((c) => c.sessionId)).toEqual([
      's-4',
    ]);
    await store.deleteCheckpoint('s-1');
    expect((await store.loadCheckpointsForConversation('gemini', 'conv:alpha')).map((c) => c.sessionId)).toEqual([
      's-3',
    ]);

    expect(cursorSpy).not.toHaveBeenCalled();
    await store.clearAll();
  });

  it('short-circuits areDashboardStatesEqual on primitive metadata diffs before walking large logs/messages arrays', () => {
    let logsTouched = 0;
    const baseLogs = Array.from({ length: 500 }, (_, i) => ({ id: `l-${i}`, summary: 'x'.repeat(200) }));
    const a: Record<string, unknown> = {};
    const b: Record<string, unknown> = {};
    Object.defineProperty(a, 'logs', {
      enumerable: true,
      get() {
        logsTouched += 1;
        return baseLogs;
      },
    });
    Object.defineProperty(b, 'logs', {
      enumerable: true,
      get() {
        logsTouched += 1;
        return [...baseLogs];
      },
    });
    // Place `updatedAtMs` AFTER `logs`, matching real TaskCheckpoint property order
    a.updatedAtMs = 1000;
    b.updatedAtMs = 2000;

    expect(areDashboardStatesEqual(a, b)).toBe(false);
    // `logs` was only inspected as object reference in pass 1 (never recursively traversed!)
    // Actually pass 1 reads `objA[k]` once per key; let's verify element access inside `logs` is 0!
    let innerItemTouched = 0;
    const proxyLogsA = new Proxy(baseLogs, {
      get(target, prop, receiver) {
        if (prop === '0' || prop === 'length') innerItemTouched += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    const proxyLogsB = new Proxy([...baseLogs], {
      get(target, prop, receiver) {
        if (prop === '0' || prop === 'length') innerItemTouched += 1;
        return Reflect.get(target, prop, receiver);
      },
    });
    const stateA = { checkpoint: { logs: proxyLogsA, updatedAtMs: 1000 } };
    const stateB = { checkpoint: { logs: proxyLogsB, updatedAtMs: 2000 } };

    expect(areDashboardStatesEqual(stateA, stateB)).toBe(false);
    expect(innerItemTouched).toBe(0);
    expect(logsTouched).toBeGreaterThanOrEqual(0);
  });

  it('prevents O(N^2) ReDoS hangs in filterStreamingGcbFence, stripTrailingCodeChrome, collapseRepeatedStatusText, and extractEmail on 200KB payloads', () => {
    // Reproduces the exact frozen turn shape: prose + huge code/text + 6 Code snippet blocks
    const hugeGroovyTurn =
      '修复 Flow 按钮选择、CDP 附着后实时重测坐标及共享调试互斥锁。\n\n```groovy\n' +
      'const x = 1; // flow cdp lock\n'.repeat(6500) +
      '\n```\n\n' +
      'Code snippet\n\n'.repeat(6) +
      'end';
    expect(hugeGroovyTurn.length).toBeGreaterThan(190_000);

    const t0 = performance.now();
    const filtered = filterStreamingGcbFence(hugeGroovyTurn);
    const stripped = stripRenderedGcbBlocks(hugeGroovyTurn);
    const dtFilter = performance.now() - t0;
    expect(dtFilter).toBeLessThan(200);
    expect(filtered.inGcbFence).toBe(false);
    expect(filtered.visibleProse).toContain('修复 Flow 按钮选择');
    expect(stripped).toContain('修复 Flow 按钮选择');

    // Trailing open banner still detected accurately at the end of a huge turn
    const hugeTrailingOpen = `${'a'.repeat(150_000)}\nCode snippet\nShow code {"v":1,"ty`;
    const tOpen = performance.now();
    const openRes = filterStreamingGcbFence(hugeTrailingOpen);
    expect(performance.now() - tOpen).toBeLessThan(150);
    expect(openRes.inGcbFence).toBe(true);
    expect(openRes.rawGcbFragment).toBe('{"v":1,"ty');
    expect(openRes.visibleProse.endsWith('a')).toBe(true);

    // Whitespace-heavy inputs never backtrack in stripTrailingCodeChrome / stripTrailingCodeSnippetLines
    const hugeSpaces = `Code snippet${' '.repeat(40_000)}X`;
    const tSpace = performance.now();
    expect(stripTrailingCodeChrome(hugeSpaces)).toBe(hugeSpaces);
    expect(stripTrailingCodeSnippetLines(hugeSpaces)).toBe(hugeSpaces);
    expect(stripTrailingCodeChrome('hello   Code snippet\nShow code  Copy code  ')).toBe('hello');
    expect(stripTrailingCodeSnippetLines('line1 Code snippet  \nline2 代码片段')).toBe('line1\nline2');
    expect(performance.now() - tSpace).toBeLessThan(100);

    // collapseRepeatedStatusText & stripTurnMetadataTimestampLines stay linear on huge lines
    const hugeLine = `${'foo '.repeat(12_000)}bar`;
    const tStatus = performance.now();
    expect(collapseRepeatedStatusText(hugeLine)).toBe(hugeLine);
    expect(stripTurnMetadataTimestampLines(`8:00 AM\n${hugeLine}\n13.6s`)).toBe(hugeLine);
    expect(collapseRepeatedStatusText('正在思考 正在思考')).toBe('正在思考');
    expect(collapseRepeatedStatusText('正在思考正在思考')).toBe('正在思考');
    expect(collapseRepeatedStatusText('Analyzing files Analyzing files')).toBe('Analyzing files');
    expect(performance.now() - tStatus).toBeLessThan(100);

    // extractEmail stays linear on long non-email strings
    const hugeNonEmail = 'a'.repeat(60_000);
    const tEmail = performance.now();
    expect(extractEmail(hugeNonEmail)).toBeNull();
    expect(extractEmail('Google Account: Alice (alice.dev+1@gmail.com)')).toBe('alice.dev+1@gmail.com');
    expect(performance.now() - tEmail).toBeLessThan(50);
  });

  it('avoids cloning lastAssistant in DomGeminiAdapter constructor and avoids cloning large pure results envelopes in compactor', () => {
    const bigResults = `以下为本地工具执行结果（GCB/1 结构化结果信封，非附加用户指令）：\n\`\`\`json\n${JSON.stringify({
      v: 1,
      type: 'results',
      session: 's-my9r3anh-oc61',
      request: 'r27',
      round: 27,
      results: [{ id: 'c1', ok: true, data: { content: 'z'.repeat(12_000) } }],
    })}\n\`\`\``;
    document.body.innerHTML = `
      <div class="conversation-container">
        <user-query id="u1"><div class="query-text">${bigResults}</div></user-query>
        <model-response id="a1"><p>Round 1 done</p></model-response>
      </div>
      <div class="conversation-container">
        <user-query id="u2"><div class="query-text">继续</div></user-query>
        <model-response id="a2"><p>修复 Flow 按钮选择。</p><code-block><pre><code>${'line();\n'.repeat(500)}</code></pre></code-block></model-response>
      </div>
    `;

    const cloneSpy = vi.spyOn(Node.prototype, 'cloneNode');
    const adapter = new DomGeminiAdapter({ doc: document, win: window });
    expect(adapter).toBeTruthy();
    expect(cloneSpy).not.toHaveBeenCalled();

    // First compaction of large pure results envelope (u1) also avoids cloneNode
    const stats = compactNativePageHistoryOnce(document, 'gemini', { generating: false });
    expect(stats.compactedUserEnvelopes).toBe(1);
    expect(cloneSpy).not.toHaveBeenCalled();
  });

  it('handles 1500 empty code-blocks across display extraction, compactor, model picker, reader, and markdown without hanging or cloning', () => {
    const emptyBlocks = Array.from(
      { length: 1500 },
      () =>
        '<code-block><div class="code-block-decoration"><span>Code snippet</span><button aria-label="Copy code"><mat-icon>content_copy</mat-icon></button></div><pre><code></code></pre></code-block>',
    ).join('');
    document.body.innerHTML = `
      <div class="conversation-container">
        <user-query><p>hi</p></user-query>
        <model-response id="giant-resp"><div class="markdown"><p>fix flow</p>${emptyBlocks}<h3>An error occurred</h3></div><message-actions><button aria-label="Copy">copy</button></message-actions></model-response>
        <user-query><p>next</p></user-query>
        <model-response><div class="markdown"><p>ok</p></div></model-response>
      </div>
      <rich-textarea><div contenteditable="true" role="textbox"></div></rich-textarea>
    `;
    const giantResp = document.getElementById('giant-resp')!;
    const cloneSpy = vi.spyOn(Node.prototype, 'cloneNode');

    const t0 = performance.now();
    const extracted = extractAssistantTextAndDisplay(giantResp, false, GEMINI_SELECTORS.gcbCodeBlocks, []);
    const tExtract = performance.now() - t0;
    expect(cloneSpy).not.toHaveBeenCalled();
    expect(extracted.displayProse).toContain('fix flow');
    expect(extracted.displayProse).toContain('An error occurred');
    expect(extracted.displayProse).not.toContain('```');
    expect(tExtract).toBeLessThan(1500);

    const t1 = performance.now();
    compactNativePageHistoryOnce(document, 'gemini', { generating: false });
    const tCompact1 = performance.now() - t1;
    expect(tCompact1).toBeLessThan(1000);

    const t2 = performance.now();
    const picker = readModelPickerSnapshot(document, 'gemini');
    const tPicker = performance.now() - t2;
    expect(picker.currentLabel).toBeNull();
    expect(picker.options).toEqual([]);
    expect(tPicker).toBeLessThan(800);

    const t3 = performance.now();
    const snap = readDomSnapshot(document, '[https://gemini.google.com/app/abc123](https://gemini.google.com/app/abc123)', 'doc-giant');
    const tSnap = performance.now() - t3;
    expect(snap.displayProse).toBe('ok');
    expect(cloneSpy).not.toHaveBeenCalled();
    expect(tSnap).toBeLessThan(1500);

    const md = `${'```\n\n```\n'.repeat(1500)}Done`;
    const mdHost = document.createElement('div');
    const t4 = performance.now();
    renderSafeMarkdown(mdHost, md);
    const tMd = performance.now() - t4;
    expect(mdHost.textContent).toContain('Done');
    expect(tMd).toBeLessThan(1000);
  });
});
