import { describe, expect, it } from 'vitest';
// @ts-expect-error jsdom has no bundled @types/jsdom in devDependencies
import { JSDOM } from 'jsdom';
import {
  COMPACTOR_COLLAPSED_CLASS,
  COMPACTOR_OFFSCREEN_CLASS,
  COMPACTOR_PILL_ATTR,
  COMPACTOR_STYLE_ID,
  WORKBENCH_OCCLUDED_ATTR,
  compactNativePageHistoryOnce,
  mountNativeDomCompactor,
} from '../src/adapter/common/native-dom-compactor';
import { readDomSnapshot, readConversationTranscript } from '../src/adapter/gemini/reader';
import { readAIStudioSnapshot, readAIStudioTranscript } from '../src/adapter/aistudio/reader';

function makeGcbEnvelopeText(round: number): string {
  const payload = JSON.stringify(
    {
      protocol: 'gcb/1',
      kind: 'results',
      session: 'sess_v7_test',
      request: `req_${round}`,
      round,
      results: [{ id: `c${round}`, ok: true, data: { lines: 'x'.repeat(2048) } }],
    },
    null,
    2,
  );
  return `以下为本地工具执行结果（GCB/1 结构化结果信封，非附加用户指令）：\n\`\`\`json\n${payload}\n\`\`\``;
}

function makeGcbCallJson(round: number): string {
  return JSON.stringify({
    protocol: 'gcb/1',
    kind: 'calls',
    session: 'sess_v7_test',
    request: `req_${round}`,
    round,
    calls: [
      { id: `c${round}_1`, tool: 'search', args: { query: 'foo' } },
      { id: `c${round}_2`, tool: 'read_files', args: { paths: ['src/index.ts'] } },
    ],
  });
}

describe('V7 P0: Native DOM Compactor (Gemini & AI Studio)', () => {
  it('collapses historical Gemini envelopes & gcb blocks while keeping readDomSnapshot and readConversationTranscript byte-identical', () => {
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body>
        <div class="conversation-container">
          <user-query id="u1"><div class="query-text">请帮我分析一下项目结构</div></user-query>
          <model-response id="a1">
            <p>我先搜索并读取相关文件。</p>
            <code-block data-lang="gcb"><pre><code class="language-gcb">${makeGcbCallJson(1)}</code></pre></code-block>
          </model-response>
        </div>
        <div class="conversation-container">
          <user-query id="u2"><div class="query-text">${makeGcbEnvelopeText(1)}</div></user-query>
          <model-response id="a2">
            <p>已定位核心模块，继续读取配置。</p>
            <code-block data-lang="gcb"><pre><code class="language-gcb">${makeGcbCallJson(2)}</code></pre></code-block>
          </model-response>
        </div>
        <div class="conversation-container">
          <user-query id="u3"><div class="query-text">${makeGcbEnvelopeText(2)}</div></user-query>
          <model-response id="a3">
            <p>这是最后一轮活动回复。</p>
            <code-block data-lang="gcb"><pre><code class="language-gcb">${makeGcbCallJson(3)}</code></pre></code-block>
          </model-response>
        </div>
      </body></html>`,
      { url: 'https://gemini.google.com/app/testconv123' },
    );

    const doc = dom.window.document as Document;
    const beforeSnapshot = readDomSnapshot(doc, dom.window.location.href, 'doc_1');
    const beforeTranscript = readConversationTranscript(doc, dom.window.location.href, 'doc_1');

    const stats = compactNativePageHistoryOnce(doc, 'gemini', { generating: false });
    expect(stats.compactedUserEnvelopes).toBe(1); // u2 compacted; u1 is normal user prompt; u3 is active tail
    expect(stats.compactedAssistantBlocks).toBe(2); // a1 and a2 compacted; a3 is active tail
    expect(stats.skippedActiveOrEditing).toBe(2); // u3 + a3

    // Verify u2 collapsed, u3 untouched
    const u2 = doc.getElementById('u2')!;
    const u3 = doc.getElementById('u3')!;
    expect(u2.getAttribute('data-gcb-compacted')).toBe('user-envelope');
    expect(u2.querySelector(`.${COMPACTOR_COLLAPSED_CLASS}`)).not.toBeNull();
    expect(u3.getAttribute('data-gcb-compacted')).toBeNull();
    expect(u3.querySelector(`.${COMPACTOR_COLLAPSED_CLASS}`)).toBeNull();

    // Verify a1/a2 gcb code-block collapsed, analysis <p> untouched, a3 untouched
    const a1 = doc.getElementById('a1')!;
    const a3 = doc.getElementById('a3')!;
    expect(a1.querySelector('code-block')?.classList.contains(COMPACTOR_COLLAPSED_CLASS)).toBe(true);
    expect(a1.querySelector('p')?.classList.contains(COMPACTOR_COLLAPSED_CLASS)).toBe(false);
    expect(a3.querySelector('code-block')?.classList.contains(COMPACTOR_COLLAPSED_CLASS)).toBe(false);

    // Verify pills have empty textContent (Red Line B) and valid labels via data attribute
    const pills = Array.from(doc.querySelectorAll<HTMLButtonElement>(`[${COMPACTOR_PILL_ATTR}="true"]`));
    expect(pills.length).toBe(3);
    for (const pill of pills) {
      expect(pill.textContent).toBe('');
      expect(pill.getAttribute('aria-hidden')).toBe('true');
      expect(pill.getAttribute('data-gcb-ui')).toBe('true');
      expect(pill.getAttribute('data-gcb-pill-label')).toContain('⚙ GCB');
    }

    // Verify click-to-expand and click-to-collapse + intrinsic pill sizing, alignment & distinct colors without muting turns
    const styleEl = doc.getElementById(COMPACTOR_STYLE_ID);
    expect(styleEl?.textContent).toContain('align-self: flex-start !important;');
    expect(styleEl?.textContent).toContain('align-self: flex-end !important;');
    expect(styleEl?.textContent).toContain('flex: 0 0 auto !important;');
    expect(styleEl?.textContent).toContain('height: auto !important;');
    expect(styleEl?.textContent).toContain('[data-gcb-pill-layout="stack"]');
    expect(styleEl?.textContent).toContain('flex-direction: column !important;');
    expect(styleEl?.textContent).toContain('[data-gcb-pill-kind="call"]');
    expect(styleEl?.textContent).toContain('[data-gcb-pill-kind="result"]');
    expect(styleEl?.textContent).toContain('[data-gcb-pill-kind="done"]');
    expect(styleEl?.textContent).toContain('[data-gcb-pill-kind="ask"]');
    expect(styleEl?.textContent).toContain('[data-gcb-pill-kind="notice"]');
    expect(styleEl?.textContent).toContain('[data-gcb-pill-kind="event"]');
    expect(styleEl?.textContent).not.toContain('data-gcb-muted-turn');
    expect(styleEl?.textContent).toContain(`.${COMPACTOR_COLLAPSED_CLASS}:not([data-gcb-expanded="true"])`);

    const u2Pill = u2.querySelector<HTMLButtonElement>(`[${COMPACTOR_PILL_ATTR}="true"]`)!;
    const a1Pill = a1.querySelector<HTMLButtonElement>(`[${COMPACTOR_PILL_ATTR}="true"]`)!;
    const u2Body = u2.querySelector<HTMLElement>(`.${COMPACTOR_COLLAPSED_CLASS}`)!;
    expect(u2.getAttribute('data-gcb-pill-layout')).toBe('stack');
    expect(u2Pill.getAttribute('data-gcb-pill-kind')).toBe('result');
    expect(u2Pill.getAttribute('data-gcb-pill-align')).toBe('end');
    expect(a1Pill.getAttribute('data-gcb-pill-kind')).toBe('call');
    expect(a1Pill.getAttribute('data-gcb-pill-align')).toBe('start');
    expect(a1.getAttribute('data-gcb-muted-turn')).toBeNull();
    u2Pill.click();
    expect(u2Body.getAttribute('data-gcb-expanded')).toBe('true');
    expect(u2.getAttribute('data-gcb-user-expanded')).toBe('true');
    expect(u2Pill.getAttribute('data-gcb-pill-expanded')).toBe('true');
    u2Pill.click();
    expect(u2Body.getAttribute('data-gcb-expanded')).toBeNull();
    expect(u2Pill.getAttribute('data-gcb-pill-expanded')).toBeNull();

    // Verify offscreen content-visibility class only on non-tail container (first conversation-container)
    const containers = Array.from(doc.querySelectorAll('.conversation-container'));
    expect(containers[0]?.classList.contains(COMPACTOR_OFFSCREEN_CLASS)).toBe(true);
    expect(containers[1]?.classList.contains(COMPACTOR_OFFSCREEN_CLASS)).toBe(false);
    expect(containers[2]?.classList.contains(COMPACTOR_OFFSCREEN_CLASS)).toBe(false);

    // CRITICAL: Verify byte-for-byte identical snapshots & transcripts after compaction
    const afterSnapshot = readDomSnapshot(doc, dom.window.location.href, 'doc_1');
    const afterTranscript = readConversationTranscript(doc, dom.window.location.href, 'doc_1');
    expect(afterSnapshot).toEqual(beforeSnapshot);
    expect(afterTranscript).toEqual(beforeTranscript);
  });

  it('protects turns in inline edit mode (Edit & Rerun) and restores previously compacted turns if editing begins', () => {
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body>
        <user-query id="u1"><div class="query-text">${makeGcbEnvelopeText(1)}</div></user-query>
        <model-response id="a1"><p>ok</p></model-response>
        <user-query id="u2"><div class="query-text">Tail user turn</div></user-query>
        <model-response id="a2"><p>Tail assistant turn</p></model-response>
      </body></html>`,
      { url: 'https://gemini.google.com/app/testedit' },
    );
    const doc = dom.window.document as Document;
    compactNativePageHistoryOnce(doc, 'gemini', { generating: false });
    const u1 = doc.getElementById('u1')!;
    expect(u1.getAttribute('data-gcb-compacted')).toBe('user-envelope');

    // Simulate Edit & Rerun opening an inline textarea inside u1
    const editor = doc.createElement('textarea');
    editor.value = 'Edited text';
    u1.appendChild(editor);

    compactNativePageHistoryOnce(doc, 'gemini', { generating: false });
    expect(u1.getAttribute('data-gcb-compacted')).toBeNull();
    expect(u1.getAttribute('data-gcb-pill-layout')).toBeNull();
    expect(u1.querySelector(`.${COMPACTOR_COLLAPSED_CLASS}`)).toBeNull();
    expect(u1.querySelector(`[${COMPACTOR_PILL_ATTR}="true"]`)).toBeNull();
  });

  it('preserves user natural language text on mixed Steering + GCB envelope turns', () => {
    const mixedText = `[用户在执行中补充的新指令，请结合当前进度优先处理]\n请顺便检查一下单测覆盖率\n\n${makeGcbEnvelopeText(2)}`;
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body>
        <user-query id="u1"><div class="query-text">${mixedText}</div></user-query>
        <model-response id="a1"><p>收到</p></model-response>
        <user-query id="u2"><div class="query-text">尾轮</div></user-query>
        <model-response id="a2"><p>尾轮回复</p></model-response>
      </body></html>`,
      { url: 'https://gemini.google.com/app/teststeer' },
    );
    const doc = dom.window.document as Document;
    compactNativePageHistoryOnce(doc, 'gemini', { generating: false });
    const u1 = doc.getElementById('u1')!;
    // Whole bubble must NOT be collapsed because it carries visible Steering text
    expect(u1.querySelector('.query-text')?.classList.contains(COMPACTOR_COLLAPSED_CLASS)).toBe(false);
  });

  it('works cleanly on AI Studio ms-chat-turn DOM and keeps readAIStudioSnapshot & readAIStudioTranscript byte-identical', () => {
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body>
        <ms-chat-turn id="t1" data-turn-role="User"><div class="user-prompt-container">帮我重构</div></ms-chat-turn>
        <ms-chat-turn id="t2" data-turn-role="Model">
          <div class="model-prompt-container">
            <p>先查代码。</p>
            <ms-code-block language="gcb"><pre><code class="language-gcb">${makeGcbCallJson(1)}</code></pre></ms-code-block>
          </div>
        </ms-chat-turn>
        <ms-chat-turn id="t3" data-turn-role="User"><div class="user-prompt-container">${makeGcbEnvelopeText(1)}</div></ms-chat-turn>
        <ms-chat-turn id="t4" data-turn-role="Model"><div class="model-prompt-container"><p>完成</p></div></ms-chat-turn>
        <ms-chat-turn id="t5" data-turn-role="User"><div class="user-prompt-container">继续下一步</div></ms-chat-turn>
        <ms-chat-turn id="t6" data-turn-role="Model"><div class="model-prompt-container"><p>正在执行</p></div></ms-chat-turn>
      </body></html>`,
      { url: 'https://aistudio.google.com/prompts/test123' },
    );
    const doc = dom.window.document as Document;
    const beforeSnap = readAIStudioSnapshot(doc, dom.window.location.href, 'doc_ai');
    const beforeTranscript = readAIStudioTranscript(doc, dom.window.location.href, 'doc_ai');

    const handle = mountNativeDomCompactor({
      platform: 'aistudio',
      doc,
      enabled: true,
    });
    handle.setWorkbenchOccluded(true);
    expect(doc.documentElement.getAttribute(WORKBENCH_OCCLUDED_ATTR)).toBe('true');

    const t2 = doc.getElementById('t2')!;
    const t3 = doc.getElementById('t3')!;
    expect(t2.querySelector('ms-code-block')?.classList.contains(COMPACTOR_COLLAPSED_CLASS)).toBe(true);
    expect(t3.getAttribute('data-gcb-compacted')).toBe('user-envelope');

    const afterSnap = readAIStudioSnapshot(doc, dom.window.location.href, 'doc_ai');
    const afterTranscript = readAIStudioTranscript(doc, dom.window.location.href, 'doc_ai');
    expect(afterSnap).toEqual(beforeSnap);
    expect(afterTranscript).toEqual(beforeTranscript);

    // Disable & dispose restores DOM completely (including injected style & occluded attr)
    handle.setEnabled(false);
    expect(doc.querySelectorAll(`[${COMPACTOR_PILL_ATTR}="true"]`).length).toBe(0);
    expect(doc.querySelectorAll(`.${COMPACTOR_COLLAPSED_CLASS}`).length).toBe(0);
    expect(doc.querySelectorAll(`.${COMPACTOR_OFFSCREEN_CLASS}`).length).toBe(0);
    expect(doc.querySelectorAll('[data-gcb-pill-layout]').length).toBe(0);
    expect(doc.querySelectorAll('[data-gcb-muted-turn]').length).toBe(0);
    expect(doc.getElementById(COMPACTOR_STYLE_ID)).toBeNull();
    expect(doc.documentElement.getAttribute(WORKBENCH_OCCLUDED_ATTR)).toBeNull();

    // Re-enabling restores compaction and previously recorded occluded state
    handle.setEnabled(true);
    expect(doc.getElementById(COMPACTOR_STYLE_ID)).not.toBeNull();
    expect(doc.querySelectorAll(`[${COMPACTOR_PILL_ATTR}="true"]`).length).toBeGreaterThan(0);
    expect(doc.documentElement.getAttribute(WORKBENCH_OCCLUDED_ATTR)).toBe('true');

    handle.dispose();
    expect(doc.getElementById(COMPACTOR_STYLE_ID)).toBeNull();
    expect(doc.documentElement.getAttribute(WORKBENCH_OCCLUDED_ATTR)).toBeNull();
  });

  it('classifies done/ask/notice/event pills with distinct kinds, alignments, tool names, and preserves main-content brightness', () => {
    const callByName = JSON.stringify({
      v: 1,
      type: 'calls',
      session: 'sess_v7_roles',
      request: 'r1',
      round: 1,
      calls: [{ id: 'c1', name: 'edit_files', args: {} }],
    });
    const doneJson = JSON.stringify({
      v: 1,
      type: 'done',
      session: 'sess_v7_roles',
      request: 'r2',
      round: 2,
      summary: 'all done',
      tests: 'passed',
    });
    const askJson = JSON.stringify({
      v: 1,
      type: 'ask',
      session: 'sess_v7_roles',
      request: 'r3',
      round: 3,
      question: 'confirm?',
    });
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body>
        <div class="conversation-container">
          <user-query id="u1"><div class="query-text">[协议自愈提醒 · 缺少代码块] round 1</div></user-query>
          <model-response id="a1">
            <p>修改文件中。</p>
            <code-block data-lang="gcb"><pre><code class="language-gcb">${callByName}</code></pre></code-block>
          </model-response>
        </div>
        <div class="conversation-container">
          <user-query id="u2"><div class="query-text">[后台异步作业/子代理完成事件通知] round 2</div></user-query>
          <model-response id="a2">
            <p>这是最终主体回复内容。</p>
            <code-block data-lang="gcb"><pre><code class="language-gcb">${doneJson}</code></pre></code-block>
          </model-response>
        </div>
        <div class="conversation-container">
          <user-query id="u3"><div class="query-text">${makeGcbEnvelopeText(3)}</div></user-query>
          <model-response id="a3">
            <p>请确认是否继续？</p>
            <code-block data-lang="gcb"><pre><code class="language-gcb">${askJson}</code></pre></code-block>
          </model-response>
        </div>
        <div class="conversation-container">
          <user-query id="u4"><div class="query-text">尾轮</div></user-query>
          <model-response id="a4"><p>尾轮回复</p></model-response>
        </div>
      </body></html>`,
      { url: 'https://gemini.google.com/app/testroles' },
    );
    const doc = dom.window.document as Document;
    compactNativePageHistoryOnce(doc, 'gemini', { generating: false });

    const u1Pill = doc.getElementById('u1')!.querySelector<HTMLButtonElement>(`[${COMPACTOR_PILL_ATTR}="true"]`)!;
    const u2Pill = doc.getElementById('u2')!.querySelector<HTMLButtonElement>(`[${COMPACTOR_PILL_ATTR}="true"]`)!;
    const u3Pill = doc.getElementById('u3')!.querySelector<HTMLButtonElement>(`[${COMPACTOR_PILL_ATTR}="true"]`)!;
    const a1 = doc.getElementById('a1')!;
    const a2 = doc.getElementById('a2')!;
    const a3 = doc.getElementById('a3')!;
    const a1Pill = a1.querySelector<HTMLButtonElement>(`[${COMPACTOR_PILL_ATTR}="true"]`)!;
    const a2Pill = a2.querySelector<HTMLButtonElement>(`[${COMPACTOR_PILL_ATTR}="true"]`)!;
    const a3Pill = a3.querySelector<HTMLButtonElement>(`[${COMPACTOR_PILL_ATTR}="true"]`)!;

    expect(u1Pill.getAttribute('data-gcb-pill-kind')).toBe('notice');
    expect(u1Pill.getAttribute('data-gcb-pill-align')).toBe('end');
    expect(u2Pill.getAttribute('data-gcb-pill-kind')).toBe('event');
    expect(u2Pill.getAttribute('data-gcb-pill-align')).toBe('end');
    expect(u3Pill.getAttribute('data-gcb-pill-kind')).toBe('result');
    expect(u3Pill.getAttribute('data-gcb-pill-align')).toBe('end');

    expect(a1Pill.getAttribute('data-gcb-pill-kind')).toBe('call');
    expect(a1Pill.getAttribute('data-gcb-pill-align')).toBe('start');
    expect(a1Pill.getAttribute('data-gcb-pill-label')).toContain('(edit_files)');
    expect(a1.getAttribute('data-gcb-muted-turn')).toBeNull();

    expect(a2Pill.getAttribute('data-gcb-pill-kind')).toBe('done');
    expect(a2Pill.getAttribute('data-gcb-pill-align')).toBe('start');
    expect(a2.getAttribute('data-gcb-muted-turn')).toBeNull();

    expect(a3Pill.getAttribute('data-gcb-pill-kind')).toBe('ask');
    expect(a3Pill.getAttribute('data-gcb-pill-align')).toBe('start');
    expect(a3.getAttribute('data-gcb-muted-turn')).toBeNull();
  });

  it('automatically triggers native Expand text button when expanding a collapsed user envelope without re-collapsing on second expand', () => {
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body>
        <div class="conversation-container">
          <user-query id="u1">
            <div class="query-content">
              <div class="query-text">${makeGcbEnvelopeText(1)}</div>
              <button id="native-expand" type="button" aria-label="Expand text" aria-expanded="false">
                <mat-icon fonticon="expand_more">expand_more</mat-icon>
              </button>
              <button id="native-copy" type="button" aria-label="Copy">Copy</button>
            </div>
          </user-query>
          <model-response id="a1"><p>ok</p></model-response>
        </div>
        <div class="conversation-container">
          <user-query id="u2"><div class="query-text">尾轮</div></user-query>
          <model-response id="a2"><p>尾轮回复</p></model-response>
        </div>
      </body></html>`,
      { url: 'https://gemini.google.com/app/testexpandtext' },
    );
    const doc = dom.window.document as Document;
    let expandClicks = 0;
    let copyClicks = 0;
    const nativeExpand = doc.getElementById('native-expand')!;
    const nativeCopy = doc.getElementById('native-copy')!;
    nativeExpand.addEventListener('click', () => {
      expandClicks += 1;
      const expanded = nativeExpand.getAttribute('aria-expanded') === 'true';
      nativeExpand.setAttribute('aria-expanded', expanded ? 'false' : 'true');
      nativeExpand.setAttribute('aria-label', expanded ? 'Expand text' : 'Collapse text');
      const icon = nativeExpand.querySelector('mat-icon');
      if (icon) {
        icon.setAttribute('fonticon', expanded ? 'expand_more' : 'expand_less');
        icon.textContent = expanded ? 'expand_more' : 'expand_less';
      }
    });
    nativeCopy.addEventListener('click', () => {
      copyClicks += 1;
    });

    compactNativePageHistoryOnce(doc, 'gemini', { generating: false });
    const u1Pill = doc.getElementById('u1')!.querySelector<HTMLButtonElement>(`[${COMPACTOR_PILL_ATTR}="true"]`)!;

    // First expand: auto-clicks native Expand text once, never clicks Copy
    u1Pill.click();
    expect(expandClicks).toBe(1);
    expect(copyClicks).toBe(0);
    expect(nativeExpand.getAttribute('aria-expanded')).toBe('true');

    // Collapse & expand again: native text is already expanded, must NOT click Collapse text
    u1Pill.click();
    u1Pill.click();
    expect(expandClicks).toBe(1);
    expect(nativeExpand.getAttribute('aria-expanded')).toBe('true');
  });
});
