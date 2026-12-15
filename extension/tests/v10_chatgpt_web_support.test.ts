// @vitest-environment jsdom
// @ts-expect-error jsdom has no bundled @types/jsdom in devDependencies
import { JSDOM } from 'jsdom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import chatgptContentScript from '../entrypoints/chatgpt.content';
import {
  deriveChatGptConversationKey,
  DomChatGptAdapter,
  findChatGptComposer,
  findInteractableChatGptSendButton,
  readChatGptSnapshot,
  readChatGptTranscript,
  sendMessageToChatGpt,
  writeChatGptInput,
} from '../src/adapter/chatgpt';
import { readAccountIdentity } from '../src/adapter/common/account';
import {
  ensureModelSelectionApplied,
  inspectModelPickerWithMenu,
  readModelPickerSnapshot,
  selectModelPickerOption,
} from '../src/adapter/common/model-picker';
import { mountNativeDomCompactor } from '../src/adapter/common/native-dom-compactor';
import {
  readActiveConversationTitle,
  readSidebarConversations,
} from '../src/adapter/common/sidebar-conversations';
import {
  detectSupportedPlatformFromUrl,
  hasVisibleModelComposer,
  isSupportedChatGptChatPathname,
  isSupportedModelPageUrl,
} from '../src/adapter/common/supported-pages';
import { editUserTurnInPage } from '../src/adapter/common/turn-editor';
import {
  buildBoundConversationUrl,
  deriveTabConversationKey,
  detectTrustedModelPlatform,
  getPlatformDisplayName,
  getPlatformNewChatUrl,
  isTrustedGeminiTabSender,
  isTrustedModelTabSender,
} from '../src/background/tab-adapter';
import { detectConversationSwitchTarget } from '../src/inpage/navigation-guard';
import { buildInitialTaskPrompt } from '../src/protocol/prompt';
import { resolveDockTargetPlatform } from '../src/subagent/dock-dispatcher';
import { mountWorkbenchChatGptPlatformUi } from '../src/workbench/chatgpt-platform-ui';
import {
  buildConversationShareUrl,
  formatConversationShortId,
} from '../src/workbench/sidebar-model';

describe('V10 ChatGPT Web multi-platform support', () => {
  beforeEach(() => {
    document.body.innerHTML = '';
    document.title = 'ChatGPT';
    (globalThis as unknown as { chrome: typeof chrome }).chrome = {
      runtime: {
        id: 'test-ext-id',
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
        sendMessage: vi.fn().mockResolvedValue({ ok: true }),
      },
      storage: {
        local: {
          get: vi.fn((_k, cb) => cb?.({})),
          set: vi.fn((_v, cb) => cb?.()),
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
    } as unknown as typeof chrome;
  });

  it('validates ChatGPT Web chat routes, conversation keys, bound URLs, and MV3 sender guards', () => {
    const supportedUrls = [
      'https://chatgpt.com/',
      'https://chatgpt.com/?model=gpt-5',
      'https://chatgpt.com/?temporary-chat=true',
      'https://chatgpt.com/c/67f1a2b3-4c5d-8001-9abc-def012345678',
      'https://chatgpt.com/g/g-p-67890abcdef/project',
      'https://chatgpt.com/g/g-p-67890abcdef/c/67f1a2b3-4c5d-8001-9abc-def012345678',
      'https://chatgpt.com/g/g-customgpt123',
    ];
    for (const url of supportedUrls) {
      expect(isSupportedModelPageUrl('chatgpt', url), url).toBe(true);
      expect(detectSupportedPlatformFromUrl(url), url).toBe('chatgpt');
    }

    const rejectedUrls = [
      'https://chatgpt.com/gpts',
      'https://chatgpt.com/gpts/mine',
      'https://chatgpt.com/g/create',
      'https://chatgpt.com/g/g-12345/edit',
      'https://chatgpt.com/settings',
      'https://chatgpt.com/settings/account',
      'https://chatgpt.com/share/67f1a2b3-4c5d',
      'https://chatgpt.com/codex',
      'https://chatgpt.com/admin/billing',
      'http://chatgpt.com/c/123',
    ];
    for (const url of rejectedUrls) {
      expect(isSupportedModelPageUrl('chatgpt', url), url).toBe(false);
      expect(detectSupportedPlatformFromUrl(url), url).toBeNull();
    }

    expect(isSupportedChatGptChatPathname('/c/abc-123')).toBe(true);
    expect(isSupportedChatGptChatPathname('/gpts')).toBe(false);

    // Same conversation ID under `/c/<id>` and `/g/<proj>/c/<id>` maps to identical key
    expect(deriveChatGptConversationKey('/')).toBe('conv:new');
    expect(deriveChatGptConversationKey('/g/g-p-999/project')).toBe('conv:new');
    expect(deriveChatGptConversationKey('/c/uuid-42')).toBe('chatgpt:c:uuid-42');
    expect(deriveChatGptConversationKey('/g/g-p-999/c/uuid-42')).toBe('chatgpt:c:uuid-42');

    expect(getPlatformNewChatUrl('chatgpt')).toBe('https://chatgpt.com/');
    expect(getPlatformDisplayName('chatgpt')).toBe('ChatGPT Web');
    expect(formatConversationShortId('chatgpt:c:67f1a2b3-9999')).toBe('67f1a2b3');
    expect(
      buildBoundConversationUrl('chatgpt', {
        conversationKey: 'chatgpt:c:uuid-42',
        route: '/g/g-p-999/c/uuid-42',
      }),
    ).toBe('https://chatgpt.com/g/g-p-999/c/uuid-42');
    expect(
      buildBoundConversationUrl('chatgpt', {
        conversationKey: 'chatgpt:c:uuid-42',
      }),
    ).toBe('https://chatgpt.com/c/uuid-42');
    expect(buildConversationShareUrl('chatgpt', 'chatgpt:c:uuid-42')).toBe(
      'https://chatgpt.com/c/uuid-42',
    );
    expect(
      deriveTabConversationKey('chatgpt', {
        url: 'https://chatgpt.com/c/tab-thread-7',
      }),
    ).toBe('chatgpt:c:tab-thread-7');

    const chatgptSender = {
      id: 'test-ext-id',
      frameId: 0,
      url: 'https://chatgpt.com/c/67f1a2b3',
      tab: { id: 33, url: 'https://chatgpt.com/c/67f1a2b3' } as chrome.tabs.Tab,
    } as chrome.runtime.MessageSender;
    const settingsSender = {
      id: 'test-ext-id',
      frameId: 0,
      url: 'https://chatgpt.com/settings',
      tab: { id: 34, url: 'https://chatgpt.com/settings' } as chrome.tabs.Tab,
    } as chrome.runtime.MessageSender;

    expect(isTrustedGeminiTabSender(chatgptSender)).toBe(false);
    expect(detectTrustedModelPlatform(chatgptSender)).toBe('chatgpt');
    expect(isTrustedModelTabSender(chatgptSender)).toBe(true);
    expect(isTrustedModelTabSender(settingsSender)).toBe(false);
    expect(chatgptContentScript.matches).toContain('https://chatgpt.com/*');
  });

  it('targets visible ProseMirror #prompt-textarea while skipping hidden fallback textarea, inline turn editors, and Voice Mode button', () => {
    document.body.innerHTML = `
      <main>
        <article data-testid="conversation-turn-1" data-turn="user">
          <div data-message-author-role="user" data-message-id="u-1">
            <textarea aria-label="Edit message">inline historical editor</textarea>
          </div>
        </article>
        <form>
          <textarea name="prompt-textarea" id="prompt-textarea-fallback" style="display: none;"></textarea>
          <div id="prompt-textarea" class="ProseMirror" contenteditable="true" role="textbox">
            <p class="placeholder"><br></p>
          </div>
          <button type="button" data-testid="composer-speech-button" aria-label="Start voice mode">Voice</button>
        </form>
      </main>
    `;

    expect(hasVisibleModelComposer(document, 'chatgpt')).toBe(true);
    const composer = findChatGptComposer(document);
    expect(composer).not.toBeNull();
    expect(composer?.tagName).toBe('DIV');
    expect(composer?.classList.contains('ProseMirror')).toBe(true);

    // Must NOT treat Voice Mode button as Send button!
    expect(findInteractableChatGptSendButton(document)).toBeNull();

    // Populate multi-line GCB envelope via ProseMirror writer
    writeChatGptInput(composer!, 'Line 1\n\nLine 3');
    const paragraphs = Array.from(composer!.querySelectorAll('p'));
    expect(paragraphs.length).toBe(3);
    expect(paragraphs[0]?.textContent).toBe('Line 1');
    expect(paragraphs[2]?.textContent).toBe('Line 3');

    // Also verify native ProseMirror paste transaction path when handled by host listener
    const pasteSpy = vi.fn((e: Event) => {
      const ce = e as ClipboardEvent;
      const pasted = ce.clipboardData?.getData('text/plain') ?? '';
      if (pasted) {
        e.preventDefault();
        composer!.textContent = pasted;
      }
    });
    composer!.addEventListener('paste', pasteSpy);
    writeChatGptInput(composer!, 'Pasted via ProseMirror transaction');
    expect(pasteSpy).toHaveBeenCalledTimes(1);
    expect(composer!.textContent).toBe('Pasted via ProseMirror transaction');
  });

  it('aggregates multi-chunk Reasoning + Web Search assistant turns, strips Copy-code header & thoughts, handles route upgrade, and fast-completes GCB/1 blocks', async () => {
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body>
        <main id="chat">
          <form>
            <div id="prompt-textarea" class="ProseMirror" contenteditable="true" role="textbox"><p><br></p></div>
            <button type="button" data-testid="send-button" aria-label="Send prompt">Send</button>
          </form>
        </main>
      </body></html>`,
      { url: 'https://chatgpt.com/' },
    );
    const doc = dom.window.document;
    const chat = doc.getElementById('chat')!;
    const composer = doc.getElementById('prompt-textarea')!;
    const sendBtn = doc.querySelector<HTMLButtonElement>('[data-testid="send-button"]')!;

    sendBtn.addEventListener('click', () => {
      const draft = (composer.textContent ?? '').trim();
      composer.innerHTML = '<p><br></p>';
      const userArticle = doc.createElement('article');
      userArticle.setAttribute('data-testid', 'conversation-turn-1');
      userArticle.setAttribute('data-turn', 'user');
      const userMsg = doc.createElement('div');
      userMsg.setAttribute('data-message-author-role', 'user');
      userMsg.setAttribute('data-message-id', 'msg-u-1');
      userMsg.textContent = draft;
      userArticle.appendChild(userMsg);
      chat.insertBefore(userArticle, chat.querySelector('form'));
    });

    const adapter = new DomChatGptAdapter({
      doc,
      win: dom.window as unknown as Window,
      documentId: 'chatgpt-doc-1',
      debounceMs: 15,
      stabilityCheckMs: 40,
    });

    const events: string[] = [];
    const completedSnaps: Array<{ conversationKey: string; gcbCodeBlocks: string[]; displayProse?: string }> = [];
    const stop = adapter.observe((ev) => {
      events.push(ev.type);
      if (ev.type === 'turn_completed') {
        completedSnaps.push({
          conversationKey: ev.snapshot.conversationKey,
          gcbCodeBlocks: ev.snapshot.gcbCodeBlocks,
          displayProse: ev.snapshot.displayProse,
        });
      }
    });

    const receipt = await adapter.send(
      'Inspect workspace',
      { documentId: 'chatgpt-doc-1', conversationKey: 'conv:new' },
      { replaceDraft: true },
    );
    expect(receipt.ok).toBe(true);

    // Simulate ChatGPT upgrading `/` -> `/c/67f1a2b3` and mounting multi-chunk Reasoning + GCB turn
    dom.reconfigure({ url: 'https://chatgpt.com/c/67f1a2b3' });
    const stopBtn = doc.createElement('button');
    stopBtn.setAttribute('data-testid', 'stop-button');
    stopBtn.setAttribute('aria-label', 'Stop streaming');
    doc.querySelector('form')!.appendChild(stopBtn);

    const assistantArticle = doc.createElement('article');
    assistantArticle.setAttribute('data-testid', 'conversation-turn-2');
    assistantArticle.setAttribute('data-turn', 'assistant');
    const callJson =
      '{"v":1,"type":"calls","session":"s-1","request":"r1","round":1,"calls":[{"id":"c1","name":"project_info","args":{}}]}';
    assistantArticle.innerHTML = `
      <div data-testid="thought-summary-block">Thought for 5 seconds about repository layout</div>
      <div data-message-author-role="assistant" data-message-id="msg-a-pre">
        <p>Checking repository structure.</p>
      </div>
      <div data-message-author-role="assistant" data-message-id="msg-a-final">
        <pre><div class="code-header"><span>gcb</span><button type="button">Copy code</button></div><code class="language-gcb">${callJson}</code></pre>
      </div>
    `;
    chat.insertBefore(assistantArticle, chat.querySelector('form'));

    await new Promise((r) => setTimeout(r, 45));
    const midSnap = await adapter.snapshot();
    expect(midSnap.generating).toBe(true);
    expect(midSnap.assistantTurnCount).toBe(1);

    // Finish streaming: remove stop button and reveal turn actions
    stopBtn.remove();
    const copyAction = doc.createElement('button');
    copyAction.setAttribute('data-testid', 'copy-turn-action-button');
    copyAction.setAttribute('aria-label', 'Copy');
    assistantArticle.appendChild(copyAction);

    await new Promise((r) => setTimeout(r, 140));
    stop();

    expect(events).toContain('route_changed');
    expect(completedSnaps.length).toBe(1);
    expect(completedSnaps[0]?.conversationKey).toBe('chatgpt:c:67f1a2b3');
    expect(completedSnaps[0]?.gcbCodeBlocks).toEqual([callJson]);
    expect(completedSnaps[0]?.displayProse).toContain('Checking repository structure.');
    expect(completedSnaps[0]?.displayProse).not.toContain('Thought for 5 seconds');
  });

  it('detects inline ChatGPT usage cap errors, supports retryLastTurn, and handles .txt attachment fallback cleanly', async () => {
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body>
        <main>
          <article data-testid="conversation-turn-1" data-turn="user">
            <div data-message-author-role="user" data-message-id="u1">Run tests</div>
          </article>
          <article data-testid="conversation-turn-2" data-turn="assistant">
            <div data-message-author-role="assistant" data-message-id="a1">
              <p>Something went wrong while generating the response.</p>
            </div>
            <button type="button" data-testid="regenerate-thread-error-button">Retry</button>
          </article>
          <form>
            <div id="prompt-textarea" class="ProseMirror" contenteditable="true" role="textbox"><p><br></p></div>
            <button type="button" data-testid="send-button" aria-label="Send prompt">Send</button>
          </form>
        </main>
      </body></html>`,
      { url: 'https://chatgpt.com/c/err-thread-1' },
    );
    const doc = dom.window.document;
    const snap = readChatGptSnapshot(doc, dom.window.location.href, 'doc-err');
    expect(snap.error).toContain('Something went wrong');
    expect(snap.platformBlocked).toBe(false);

    let retried = false;
    doc
      .querySelector('[data-testid="regenerate-thread-error-button"]')!
      .addEventListener('click', () => {
        retried = true;
      });
    const adapter = new DomChatGptAdapter({
      doc,
      win: dom.window as unknown as Window,
      documentId: 'doc-err',
    });
    const retryRes = await adapter.retryLastTurn({ baselineAssistantCount: 0 });
    expect(retryRes).toEqual({ ok: true, method: 'error-retry' });
    expect(retried).toBe(true);

    // Rate limit / usage cap sets platformBlocked = true
    doc.querySelector('[data-message-id="a1"] p')!.textContent =
      "You've reached your GPT-5 usage cap. Please try again later.";
    const capSnap = readChatGptSnapshot(doc, dom.window.location.href, 'doc-err');
    expect(capSnap.platformBlocked).toBe(true);

    // Attachment fallback when no <input type="file"> / paste handler mounts a chip
    doc.querySelector('[data-message-id="a1"] p')!.textContent = 'Ready.';
    let submittedText = '';
    const composer = doc.getElementById('prompt-textarea')!;
    doc.querySelector('[data-testid="send-button"]')!.addEventListener('click', () => {
      submittedText = (composer.textContent ?? '').trim();
      composer.innerHTML = '<p><br></p>';
    });
    const outcome = await sendMessageToChatGpt(
      doc,
      'SHORT_STUB_TEXT',
      { documentId: 'doc-err', conversationKey: 'chatgpt:c:err-thread-1' },
      {
        documentId: 'doc-err',
        getHref: () => dom.window.location.href,
        replaceDraft: true,
        attachmentSettleTimeoutMs: 60,
        attachment: {
          filename: 'gcb-results-r2.txt',
          mimeType: 'text/plain',
          content: 'FULL_PAYLOAD_CONTENT',
          fallbackFullText: 'CHATGPT_FALLBACK_FULL_TEXT',
        },
      },
    );
    expect(outcome.receipt.ok).toBe(true);
    expect(outcome.receipt.attachmentFallbackUsed).toBe(true);
    expect(submittedText).toBe('CHATGPT_FALLBACK_FULL_TEXT');
  });

  it('drives Radix UI model switcher via pointerdown sequence and keeps NativeDomCompactor byte-identical', async () => {
    document.body.innerHTML = `
      <header>
        <button type="button" data-testid="model-switcher-dropdown-button" aria-haspopup="menu">
          ChatGPT 4o
        </button>
      </header>
      <main id="thread">
        <article data-testid="conversation-turn-1" data-turn="user">
          <div data-message-author-role="user" data-message-id="u-1">
            [本轮标识] v=1 | session="s-9" | request="r1" | round=1
            [用户需求]
            检查构建配置
          </div>
        </article>
        <article data-testid="conversation-turn-2" data-turn="assistant">
          <div data-message-author-role="assistant" data-message-id="a-1">
            <p>正在读取 package.json。</p>
            <pre><code class="language-gcb">{"v":1,"type":"calls","session":"s-9","request":"r1","round":1,"calls":[{"id":"c1","name":"read_files","args":{"files":[{"path":"package.json"}]}}]}</code></pre>
          </div>
        </article>
        <article data-testid="conversation-turn-3" data-turn="user">
          <div data-message-author-role="user" data-message-id="u-2">以下为本地工具执行结果（GCB/1 结构化结果信封，非附加用户指令）：
\`\`\`gcb
{"v":1,"type":"results","session":"s-9","request":"r1","round":1,"results":[{"id":"c1","name":"read_files","ok":true,"data":{"content":"${'x'.repeat(512)}"}}]}
\`\`\`
[下轮回显标识] v=1 | session="s-9" | request="r2" | round=2</div>
        </article>
        <article data-testid="conversation-turn-4" data-turn="assistant">
          <div data-message-author-role="assistant" data-message-id="a-2"><p>已完成配置检查。</p></div>
        </article>
        <article data-testid="conversation-turn-5" data-turn="user">
          <div data-message-author-role="user" data-message-id="u-3">继续下一步</div>
        </article>
        <article data-testid="conversation-turn-6" data-turn="assistant">
          <div data-message-author-role="assistant" data-message-id="a-3"><p>好的。</p></div>
        </article>
      </main>
    `;

    // Radix mock: ONLY opens menu if `pointerdown` fired before `click`!
    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="model-switcher-dropdown-button"]',
    )!;
    let sawPointerDown = false;
    trigger.addEventListener('pointerdown', () => {
      sawPointerDown = true;
    });
    trigger.addEventListener('mousedown', () => {
      sawPointerDown = true;
    });
    trigger.addEventListener('click', () => {
      if (!sawPointerDown) return;
      sawPointerDown = false;
      let portal = document.getElementById('radix-portal');
      if (portal) {
        portal.remove();
        return;
      }
      portal = document.createElement('div');
      portal.id = 'radix-portal';
      portal.setAttribute('data-radix-popper-content-wrapper', '');
      const menu = document.createElement('div');
      menu.setAttribute('role', 'menu');
      menu.setAttribute('data-state', 'open');
      for (const m of [
        { name: 'GPT-5', desc: 'Flagship coding & reasoning' },
        { name: 'o3', desc: 'Deep technical reasoning' },
        { name: 'ChatGPT 4o', desc: 'Fast everyday tasks' },
      ]) {
        const item = document.createElement('div');
        item.setAttribute('role', 'menuitem');
        const t = document.createElement('span');
        t.textContent = m.name;
        const d = document.createElement('span');
        d.textContent = m.desc;
        item.append(t, d);
        item.addEventListener('click', () => {
          trigger.textContent = m.name;
          portal?.remove();
        });
        menu.appendChild(item);
      }
      portal.appendChild(menu);
      document.body.appendChild(portal);
    });

    expect(readModelPickerSnapshot(document, 'chatgpt').currentLabel).toBe('ChatGPT 4o');
    const inspected = await inspectModelPickerWithMenu(document, 'chatgpt');
    expect(inspected.options.map((o) => o.label)).toEqual(['GPT-5', 'o3', 'ChatGPT 4o']);

    const selected = await selectModelPickerOption(document, 'chatgpt', 'o3');
    expect(selected.applied).toBe(true);
    expect(selected.currentLabel).toBe('o3');

    const ensured = await ensureModelSelectionApplied(document, 'chatgpt', {
      currentLabel: 'GPT-5',
    });
    expect(ensured.applied).toBe(true);
    expect(readModelPickerSnapshot(document, 'chatgpt').currentLabel).toBe('GPT-5');

    // V7 Native DOM Compactor byte-identity invariant on ChatGPT `<article>` turns
    const href = 'https://chatgpt.com/c/compactor-test-9';
    const beforeSnap = readChatGptSnapshot(document, href, 'doc-cgpt');
    const beforeTranscript = readChatGptTranscript(document, href, 'doc-cgpt');

    const compactor = mountNativeDomCompactor({
      doc: document,
      platform: 'chatgpt',
      enabled: true,
      isGenerating: () => false,
    });
    compactor.scan();
    expect(document.querySelectorAll('[data-gcb-compactor-pill]').length).toBeGreaterThan(0);

    const afterSnap = readChatGptSnapshot(document, href, 'doc-cgpt');
    const afterTranscript = readChatGptTranscript(document, href, 'doc-cgpt');
    expect(afterSnap).toEqual(beforeSnap);
    expect(afterTranscript).toEqual(beforeTranscript);
    compactor.dispose();
  });

  it('supports ChatGPT sidebar reading, inline turn editing, navigation guard, Workbench 3-channel switcher, Dock target, and anti-Canvas prompt constraint', async () => {
    document.title = '重构数据库索引 - ChatGPT';
    document.body.innerHTML = `
      <nav aria-label="Chat history">
        <a data-testid="create-new-chat-button" href="/">New chat</a>
        <a data-sidebar-item="true" href="/c/conv-alpha" aria-current="page">重构数据库索引</a>
        <a data-sidebar-item="true" href="/c/conv-beta">修复鉴权中间件</a>
      </nav>
      <main>
        <article data-testid="conversation-turn-1" data-turn="user">
          <div data-message-author-role="user" data-message-id="u-edit-1">原始提问内容</div>
          <button type="button" aria-label="Edit message">Edit</button>
        </article>
        <article data-testid="conversation-turn-2" data-turn="assistant">
          <div data-message-author-role="assistant" data-message-id="a-edit-1">旧回复</div>
        </article>
        <div id="composer-background">
          <form>
            <div id="prompt-textarea" class="ProseMirror" contenteditable="true" role="textbox"><p><br></p></div>
          </form>
        </div>
      </main>
    `;

    const href = 'https://chatgpt.com/c/conv-alpha';
    const side = readSidebarConversations(document, 'chatgpt', href);
    expect(side.map((s) => ({ key: s.conversationKey, title: s.title, selected: s.selected }))).toEqual([
      { key: 'chatgpt:c:conv-alpha', title: '重构数据库索引', selected: true },
      { key: 'chatgpt:c:conv-beta', title: '修复鉴权中间件', selected: undefined },
    ]);
    expect(readActiveConversationTitle(document, 'chatgpt', href)).toBe('重构数据库索引');
    expect(readAccountIdentity(document, href).accountKey).toBe('chatgpt-default');

    // Navigation guard intercepts switching away from active bound ChatGPT thread
    const betaLink = document.querySelector<HTMLElement>('a[href="/c/conv-beta"]')!;
    const navHit = detectConversationSwitchTarget(betaLink, 'chatgpt', href, {
      active: true,
      conversationKey: 'chatgpt:c:conv-alpha',
    });
    expect(navHit).not.toBeNull();
    expect(navHit?.targetUrl).toBe('https://chatgpt.com/c/conv-beta');

    // Native inline turn editing on ChatGPT `<article>`
    const turn1 = document.querySelector<HTMLElement>('[data-testid="conversation-turn-1"]')!;
    let submittedEdit = '';
    turn1.querySelector('button[aria-label="Edit message"]')!.addEventListener('click', () => {
      const ta = document.createElement('textarea');
      ta.value = '原始提问内容';
      const sendEditBtn = document.createElement('button');
      sendEditBtn.type = 'button';
      sendEditBtn.textContent = 'Send';
      sendEditBtn.addEventListener('click', () => {
        submittedEdit = ta.value;
        turn1.querySelector('[data-message-author-role="user"]')!.textContent = ta.value;
        ta.remove();
        sendEditBtn.remove();
      });
      turn1.append(ta, sendEditBtn);
    });

    const editRes = await editUserTurnInPage(
      document,
      'chatgpt',
      {
        originalText: '原始提问内容',
        newText: '修改后的新提问',
        userTurnIndex: 0,
      },
      href,
    );
    expect(editRes.method).toBe('native-edit');
    expect(submittedEdit).toBe('修改后的新提问');

    // Workbench 3-channel switcher enhancer
    const wbRoot = document.createElement('div');
    wbRoot.innerHTML = `
      <div class="wb-mode-seg" data-testid="wb-platform-switcher">
        <button type="button" class="wb-mode-btn active" data-testid="wb-platform-btn-gemini">Gemini Web</button>
        <button type="button" class="wb-mode-btn" data-testid="wb-platform-btn-aistudio">AI Studio</button>
      </div>
      <div class="wb-pill wb-channel-pill"><strong class="wb-channel-name">Gemini</strong></div>
    `;
    const updatePreferences = vi.fn().mockResolvedValue(undefined);
    const uiHandle = mountWorkbenchChatGptPlatformUi(
      wbRoot,
      { updatePreferences },
      document,
    );
    const chatgptBtn = wbRoot.querySelector<HTMLButtonElement>(
      '[data-testid="wb-platform-btn-chatgpt"]',
    );
    expect(chatgptBtn).not.toBeNull();
    chatgptBtn!.click();
    expect(updatePreferences).toHaveBeenCalledWith({ preferredPlatform: 'chatgpt' });

    uiHandle.syncState({
      preferences: { preferredPlatform: 'chatgpt' },
      activeTabGemini: {
        tabId: 8,
        platform: 'chatgpt',
        conversationKey: 'chatgpt:c:conv-alpha',
      },
    } as never);
    expect(chatgptBtn!.classList.contains('active')).toBe(true);
    expect(wbRoot.querySelector('.wb-channel-name')?.textContent).toBe('ChatGPT');
    uiHandle.dispose();

    // V8 Dock target + anti-Canvas prompt constraint
    expect(resolveDockTargetPlatform('chatgpt')).toBe('chatgpt');
    expect(resolveDockTargetPlatform('chatgpt-web')).toBe('chatgpt');
    expect(resolveDockTargetPlatform('openai')).toBe('chatgpt');
    const round1Prompt = buildInitialTaskPrompt({
      session: 's-1',
      request: 'r1',
      round: 1,
      projectName: 'demo',
      os: 'Windows',
      userTask: 'Fix bug',
    });
    expect(round1Prompt).toContain('Canvas');
  });
});
