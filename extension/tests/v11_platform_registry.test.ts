// @vitest-environment jsdom
// @ts-expect-error jsdom has no bundled @types/jsdom in devDependencies
import { JSDOM } from 'jsdom';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { readAccountIdentity } from '../src/adapter/common/account';
import { collectAttachmentPreviewChips } from '../src/adapter/common/attachment-sender';
import { collapseRepeatedStatusText } from '../src/adapter/common/display';
import { matchesCurrentSubOptionLabel } from '../src/adapter/common/model-picker-labels';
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
  isSupportedModelPageUrl,
  watchSupportedModelPage,
} from '../src/adapter/common/supported-pages';
import { editUserTurnInPage } from '../src/adapter/common/turn-editor';
import { getPlatformDomDriver, listPlatformDomDrivers } from '../src/adapter/registry';
import {
  buildBoundConversationUrl,
  deriveTabConversationKey,
  detectTrustedModelPlatform,
  getPlatformDisplayName,
  getPlatformNewChatUrl,
  isTrustedGeminiTabSender,
  isTrustedModelTabSender,
} from '../src/background/tab-adapter';
import {
  createHostFocusGuard,
  registerHostFocusGuard,
  unregisterHostFocusGuard,
} from '../src/inpage/focus-guard';
import {
  detectConversationSwitchTarget,
  findNewChatTriggerElement,
} from '../src/inpage/navigation-guard';
import {
  getBuildFlavorSpec,
  parseBuildPlatformFlavor,
} from '../src/platform/build-config';
import {
  ALL_SUPPORTED_PLATFORM_IDS,
  detectPlatformFromConversationKey,
  getPlatformDescriptor,
  listPlatformDescriptors,
  listPlatformMatchPatterns,
  resolvePlatformFromAlias,
} from '../src/platform/registry';
import { deriveTurnFeedback } from '../src/sidepanel/feedback-model';
import type { TaskCheckpoint } from '../src/storage/indexeddb';
import { mountWorkbenchPlatformSwitcherUi } from '../src/workbench/platform-switcher-ui';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EXTENSION_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(EXTENSION_ROOT, '..');

function makeVisibleDom(html: string, url: string): JSDOM {
  const dom = new JSDOM(html, { url });
  const win = dom.window;
  Object.defineProperty(win.HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get() {
      return this.style?.display === 'none' ? null : win.document.body;
    },
  });
  win.HTMLElement.prototype.getBoundingClientRect = function getBoundingClientRect() {
    if (this.style?.display === 'none') {
      return {
        x: 0,
        y: 0,
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        width: 0,
        height: 0,
        toJSON: () => ({}),
      } as DOMRect;
    }
    return {
      x: 10,
      y: 10,
      top: 10,
      left: 10,
      right: 110,
      bottom: 46,
      width: 100,
      height: 36,
      toJSON: () => ({}),
    } as DOMRect;
  };
  return dom;
}

describe('Compile-Time 3-Flavor Platform Architecture & Dedicated ChatGPT TS Adapter', () => {
  it('defines three clean compile-time build flavors (google, chatgpt, all) with minimal host permissions', () => {
    expect(parseBuildPlatformFlavor(undefined)).toBe('google');
    expect(parseBuildPlatformFlavor('gemini+aistudio')).toBe('google');
    expect(parseBuildPlatformFlavor('chatgpt')).toBe('chatgpt');
    expect(parseBuildPlatformFlavor('all')).toBe('all');
    expect(parseBuildPlatformFlavor('gemini+aistudio+chatgpt')).toBe('all');

    const google = getBuildFlavorSpec('google');
    expect(google.enableGoogle).toBe(true);
    expect(google.enableChatGpt).toBe(false);
    expect(google.platformIds).toEqual(['gemini', 'aistudio']);
    expect(google.defaultPlatform).toBe('gemini');
    expect(google.matchPatterns).toEqual([
      'https://gemini.google.com/*',
      'https://aistudio.google.com/*',
    ]);

    const chatgpt = getBuildFlavorSpec('chatgpt');
    expect(chatgpt.enableGoogle).toBe(false);
    expect(chatgpt.enableChatGpt).toBe(true);
    expect(chatgpt.platformIds).toEqual(['chatgpt']);
    expect(chatgpt.defaultPlatform).toBe('chatgpt');
    expect(chatgpt.matchPatterns).toEqual(['https://chatgpt.com/*']);

    const all = getBuildFlavorSpec('all');
    expect(all.enableGoogle).toBe(true);
    expect(all.enableChatGpt).toBe(true);
    expect(all.platformIds).toEqual(['gemini', 'aistudio', 'chatgpt']);
    expect(all.defaultPlatform).toBe('gemini');
    expect(all.matchPatterns).toEqual([
      'https://gemini.google.com/*',
      'https://aistudio.google.com/*',
      'https://chatgpt.com/*',
    ]);
  });

  it('registers all 3 compiled platforms in Vitest (all flavor) with zero runtime JSON/DLL plugin artifacts', () => {
    expect(ALL_SUPPORTED_PLATFORM_IDS).toEqual(['gemini', 'aistudio', 'chatgpt']);
    expect(listPlatformDescriptors().map((d) => d.id)).toEqual(['gemini', 'aistudio', 'chatgpt']);
    expect(listPlatformDomDrivers().map((d) => d.id)).toEqual(['gemini', 'aistudio', 'chatgpt']);
    expect(listPlatformMatchPatterns()).toEqual([
      'https://gemini.google.com/*',
      'https://aistudio.google.com/*',
      'https://chatgpt.com/*',
    ]);

    expect(getPlatformDescriptor('gemini').capabilities.supportsNativeComposerTools).toBe(true);
    expect(getPlatformDescriptor('gemini').capabilities.supportsCloudConnectors).toBe(true);
    expect(getPlatformDescriptor('aistudio').capabilities.supportsNativeComposerTools).toBe(false);
    expect(getPlatformDescriptor('chatgpt').capabilities.supportsInteractiveModelPicker).toBe(true);
    expect(getPlatformDescriptor('chatgpt').capabilities.supportsNativeComposerTools).toBe(false);
    expect(getPlatformDescriptor('chatgpt').capabilities.supportsCloudConnectors).toBe(false);

    // Ensure fragile runtime JSON/DLL plugin mechanism has been completely removed
    expect(fs.existsSync(path.join(EXTENSION_ROOT, 'src/plugin'))).toBe(false);
    expect(fs.existsSync(path.join(EXTENSION_ROOT, 'src/background/plugin-runtime.ts'))).toBe(false);
    expect(fs.existsSync(path.join(EXTENSION_ROOT, 'src/setup/plugin-card-ui.ts'))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, 'host/src/plugins'))).toBe(false);
    expect(fs.existsSync(path.join(REPO_ROOT, 'plugins/chatgpt'))).toBe(false);
  });

  it('enforces zero hardcoded platform=== branches across shared core modules', () => {
    const sharedFilesToAudit = [
      'src/adapter/common/supported-pages.ts',
      'src/adapter/common/model-picker.ts',
      'src/adapter/common/sidebar-conversations.ts',
      'src/adapter/common/turn-editor.ts',
      'src/adapter/common/native-dom-compactor.ts',
      'src/adapter/common/account.ts',
      'src/background/tab-adapter.ts',
      'src/inpage/navigation-guard.ts',
      'src/subagent/dock-dispatcher.ts',
      'src/storage/conversation-model.ts',
      'src/sidepanel/feedback-model.ts',
      'src/workbench/session-sync.ts',
      'src/workbench/sidebar-model.ts',
      'src/workbench/workbench-state.ts',
      'src/workbench/dock-workbench-ui.ts',
      'src/workbench/at-file-suggest-ui.ts',
      'src/workbench/composer-capabilities-ui.ts',
      'entrypoints/workbench/main.ts',
    ];

    const forbiddenBranchRe = /\bplatform\s*[!=]==\s*['"](?:gemini|aistudio|chatgpt)['"]/;
    for (const relPath of sharedFilesToAudit) {
      const src = fs.readFileSync(path.join(EXTENSION_ROOT, relPath), 'utf8');
      expect(
        forbiddenBranchRe.test(src),
        `Expected zero hardcoded platform branches in ${relPath}`,
      ).toBe(false);
    }
  });

  it('validates ChatGPT URLs (including localized /zh-CN/ routes), aliases, and trusted senders', () => {
    const supportedUrls = [
      'https://chatgpt.com/',
      'https://chatgpt.com/?model=gpt-5',
      'https://chatgpt.com/zh-CN/?referrer=https%3A%2F%2Fchatgpt.com%2Fzh-Hans-CN%2Fpricing',
      'https://chatgpt.com/zh-CN/c/67f1a2b3-1111-2222-3333-444455556666',
      'https://chatgpt.com/c/67f1a2b3-1111-2222-3333-444455556666',
      'https://chatgpt.com/g/g-proj-abc/c/67f1a2b3-1111-2222-3333-444455556666',
    ];
    for (const u of supportedUrls) {
      expect(isSupportedModelPageUrl('chatgpt', u), u).toBe(true);
      expect(detectSupportedPlatformFromUrl(u), u).toBe('chatgpt');
    }

    const rejectedUrls = [
      'https://chatgpt.com/gpts',
      'https://chatgpt.com/g/create',
      'https://chatgpt.com/share/abc123',
      'https://chatgpt.com/codex/tasks',
      'https://chatgpt.com/auth/login',
    ];
    for (const u of rejectedUrls) {
      expect(isSupportedModelPageUrl('chatgpt', u), u).toBe(false);
      expect(detectSupportedPlatformFromUrl(u), u).toBeNull();
    }

    expect(deriveTabConversationKey('chatgpt', { url: 'https://chatgpt.com/' })).toBe('conv:new');
    expect(deriveTabConversationKey('chatgpt', { url: 'https://chatgpt.com/zh-CN/' })).toBe('conv:new');
    expect(
      deriveTabConversationKey('chatgpt', {
        url: 'https://chatgpt.com/zh-CN/c/67f1a2b3-deadbeef',
      }),
    ).toBe('chatgpt:c:67f1a2b3-deadbeef');
    expect(
      deriveTabConversationKey('chatgpt', {
        url: 'https://chatgpt.com/g/g-proj-1/c/67f1a2b3-deadbeef',
      }),
    ).toBe('chatgpt:c:67f1a2b3-deadbeef');
    expect(
      buildBoundConversationUrl('chatgpt', { conversationKey: 'chatgpt:c:67f1a2b3-deadbeef' }),
    ).toBe('https://chatgpt.com/c/67f1a2b3-deadbeef');
    expect(resolvePlatformFromAlias('openai')).toBe('chatgpt');
    expect(resolvePlatformFromAlias('chatgpt-web')).toBe('chatgpt');
    expect(getPlatformDisplayName('chatgpt')).toBe('ChatGPT Web');
    expect(getPlatformNewChatUrl('chatgpt')).toBe('https://chatgpt.com/');

    const prevChrome = (globalThis as { chrome?: unknown }).chrome;
    (globalThis as { chrome?: unknown }).chrome = { runtime: { id: 'test-ext-id' } };
    try {
      const sender = {
        id: 'test-ext-id',
        frameId: 0,
        url: 'https://chatgpt.com/c/abc123',
        tab: { id: 42, url: 'https://chatgpt.com/c/abc123' },
      } as chrome.runtime.MessageSender;
      expect(isTrustedModelTabSender(sender)).toBe(true);
      expect(isTrustedGeminiTabSender(sender)).toBe(false);
      expect(detectTrustedModelPlatform(sender)).toBe('chatgpt');
    } finally {
      (globalThis as { chrome?: unknown }).chrome = prevChrome;
    }
  });

  it('drives ChatGPT ProseMirror send, Voice-button exclusion, multi-chunk aggregation, and fast-path GCB/1 completion', async () => {
    const dom = makeVisibleDom(
      `<!doctype html><html><body>
        <main>
          <div id="chat"></div>
          <form>
            <textarea name="prompt-textarea" style="display:none"></textarea>
            <div id="prompt-textarea" class="ProseMirror" contenteditable="true"><p><br></p></div>
            <button type="button" data-testid="composer-speech-button" aria-label="Start voice mode">Voice</button>
            <button type="button" data-testid="send-button" aria-label="Send prompt">Send</button>
          </form>
        </main>
      </body></html>`,
      'https://chatgpt.com/c/conv-cgpt-1',
    );
    const doc = dom.window.document;
    const chat = doc.getElementById('chat')!;
    const composer = doc.getElementById('prompt-textarea')!;
    const voiceBtn = doc.querySelector<HTMLButtonElement>('[data-testid="composer-speech-button"]')!;
    const sendBtn = doc.querySelector<HTMLButtonElement>('[data-testid="send-button"]')!;

    expect(hasVisibleModelComposer(doc, 'chatgpt')).toBe(true);

    let voiceClicked = false;
    voiceBtn.addEventListener('click', () => {
      voiceClicked = true;
    });

    const driver = getPlatformDomDriver('chatgpt');
    const adapter = driver.createAdapter({
      doc,
      win: dom.window as unknown as Window,
      documentId: 'cgpt-doc-1',
    });

    const completed: string[][] = [];
    const stopObs = adapter.observe((ev) => {
      if (ev.type === 'turn_completed') {
        completed.push(ev.snapshot.gcbCodeBlocks);
      }
    });

    sendBtn.addEventListener('click', () => {
      const submitted = (composer.textContent ?? '').trim();
      composer.innerHTML = '<p><br></p>';

      const userTurn = doc.createElement('article');
      userTurn.setAttribute('data-testid', 'conversation-turn-1');
      userTurn.setAttribute('data-turn', 'user');
      userTurn.innerHTML = `<div data-message-author-role="user"><p>${submitted}</p></div>`;
      chat.appendChild(userTurn);

      const asstTurn = doc.createElement('article');
      asstTurn.setAttribute('data-testid', 'conversation-turn-2');
      asstTurn.setAttribute('data-turn', 'assistant');
      asstTurn.innerHTML = `
        <div data-message-author-role="assistant" data-message-id="m-1"><p>Checking repository...</p></div>
        <div data-message-author-role="assistant" data-message-id="m-2">
          <p>Done inspecting.</p>
          <pre><code class="language-gcb">{"v":1,"type":"done","session":"s-1","request":"r1","round":1,"summary":"All good"}</code></pre>
        </div>
        <button data-testid="copy-turn-action-button" aria-label="Copy">Copy</button>
      `;
      chat.appendChild(asstTurn);
    });

    const receipt = await adapter.send('Run smoke check', {
      documentId: 'cgpt-doc-1',
      conversationKey: 'chatgpt:c:conv-cgpt-1',
    });
    expect(receipt.ok).toBe(true);
    expect(voiceClicked).toBe(false);

    await vi.waitFor(() => expect(completed).toHaveLength(1), { timeout: 1200, interval: 20 });
    stopObs();

    expect(JSON.parse(completed[0]![0]!)).toMatchObject({ v: 1, type: 'done', summary: 'All good' });

    const snap = await adapter.snapshot();
    expect(snap.assistantTurnCount).toBe(1);
    expect(snap.userTurnCount).toBe(1);
    expect(snap.hasResponseActions).toBe(true);
    expect(snap.displayProse).toContain('Done inspecting.');
  });

  it('hardens ChatGPT 2026 edge cases: prevents stuck generating=true, guards thinking-only turns, extracts heading-based turns, strips lone gcb headers, and detects generic .txt chips', async () => {
    const dom = makeVisibleDom(
      `<!doctype html><html><body>
        <main>
          <div id="chat">
            <article data-testid="conversation-turn-1" data-turn="user">
              <div data-message-author-role="user"><p>Round 1 prompt</p></div>
            </article>
            <article data-testid="conversation-turn-2" data-turn="assistant">
              <div data-message-author-role="assistant" data-message-id="m-r1">
                <p>Round 1 reply</p>
                <pre><code>gcb复制代码{"v":1,"type":"calls","session":"s-2","request":"r1","round":1,"calls":[]}</code></pre>
              </div>
              <button type="button" aria-label="复制">复制</button>
            </article>
          </div>
          <form>
            <div class="composer-attachments">
              <div class="att-chip"><span>gcb-tool-results-r2.txt</span><button type="button" aria-label="移除文件">×</button></div>
            </div>
            <div id="prompt-textarea" class="ProseMirror" contenteditable="true"><p><br></p></div>
            <button type="submit" aria-label="发送">Send</button>
          </form>
        </main>
      </body></html>`,
      'https://chatgpt.com/c/conv-multi-1',
    );
    const doc = dom.window.document;
    const chat = doc.getElementById('chat')!;
    const composer = doc.getElementById('prompt-textarea')!;
    const sendBtn = doc.querySelector<HTMLButtonElement>('button[type="submit"]')!;

    expect(collectAttachmentPreviewChips(doc)).toHaveLength(1);

    const driver = getPlatformDomDriver('chatgpt');
    const adapter = driver.createAdapter({
      doc,
      win: dom.window as unknown as Window,
      documentId: 'cgpt-hardened-doc',
    });

    const initialSnap = await adapter.snapshot();
    expect(initialSnap.assistantTurnCount).toBe(1);
    expect(initialSnap.gcbCodeBlocks).toHaveLength(1);
    expect(JSON.parse(initialSnap.gcbCodeBlocks[0]!)).toMatchObject({ v: 1, type: 'calls', round: 1 });
    expect(initialSnap.displayProse).not.toContain('gcb复制代码');

    const completed: string[][] = [];
    const streamingCount = { n: 0 };
    const stopObs = adapter.observe((ev) => {
      if (ev.type === 'turn_streaming') streamingCount.n += 1;
      if (ev.type === 'turn_completed') completed.push(ev.snapshot.gcbCodeBlocks);
    });

    sendBtn.addEventListener('click', () => {
      composer.innerHTML = '<p><br></p>';
      const u2 = doc.createElement('article');
      u2.setAttribute('data-testid', 'conversation-turn-3');
      u2.setAttribute('data-turn', 'user');
      u2.innerHTML = `<div data-message-author-role="user"><p>Round 2 follow-up</p></div>`;
      chat.appendChild(u2);

      // Phase 1: thinking-only placeholder with no stop button matched -> MUST stay generating=true
      const a2 = doc.createElement('article');
      a2.setAttribute('data-testid', 'conversation-turn-4');
      a2.setAttribute('data-turn', 'assistant');
      a2.innerHTML = `<div data-message-author-role="assistant" data-message-id="m-r2"><h5>ChatGPT said:</h5><p>正在思考</p><button type="button">要想那么久吗？</button></div>`;
      chat.appendChild(a2);
    });

    const receipt = await adapter.send('Round 2 follow-up', {
      documentId: 'cgpt-hardened-doc',
      conversationKey: 'chatgpt:c:conv-multi-1',
    });
    expect(receipt.ok).toBe(true);

    await new Promise((r) => setTimeout(r, 140));
    expect(completed).toHaveLength(0);
    expect(streamingCount.n).toBeGreaterThan(0);
    const midSnap = await adapter.snapshot();
    expect(midSnap.generating).toBe(true);

    // Phase 2: Completed reply arrives with closed GCB block + response action bar + stale `.result-streaming` class
    // (reproduces real-world stuck generating=true bug!) -> MUST resolve generating=false and complete!
    const a2Inner = doc.querySelector('[data-message-id="m-r2"]')!;
    a2Inner.classList.add('result-streaming');
    a2Inner.innerHTML = `
      <h5>ChatGPT said:</h5>
      <button type="button">思考了 12m 11s &gt;</button>
      <p>你好，我在线。可以帮你处理 foundry 项目。</p>
      <pre>gcb
{"v":1,"type":"done","session":"s-2","request":"r2","round":2,"summary":"OK"}</pre>
      <button type="button" aria-label="复制">Copy</button>
    `;

    await vi.waitFor(() => expect(completed).toHaveLength(1), { timeout: 1200, interval: 20 });
    stopObs();

    expect(JSON.parse(completed[0]![0]!)).toMatchObject({ v: 1, type: 'done', round: 2 });
    const finalSnap = await adapter.snapshot();
    expect(finalSnap.generating).toBe(false);
    expect(finalSnap.displayProse).toBe('你好，我在线。可以帮你处理 foundry 项目。');
    expect(finalSnap.displayProse).not.toContain('ChatGPT said');
    expect(finalSnap.displayProse).not.toContain('已思考');

    // Structural fallback: turns with ONLY accessible speaker headings (`<h5>You said:</h5>` / `<h5>ChatGPT said:</h5>`)
    const headingDom = makeVisibleDom(
      `<!doctype html><html><body><main>
        <section><h5>You said:</h5><p>hi</p></section>
        <section><h5>ChatGPT said:</h5><p>Hello from heading fallback</p><pre><code>{"v":1,"type":"done","session":"s-h","request":"r1","round":1,"summary":"ok"}</code></pre><button type="button" aria-label="Copy">Copy</button></section>
      </main></body></html>`,
      'https://chatgpt.com/c/conv-heading-fallback',
    );
    const headingAdapter = driver.createAdapter({
      doc: headingDom.window.document,
      win: headingDom.window as unknown as Window,
      documentId: 'cgpt-heading-doc',
    });
    const headingSnap = await headingAdapter.snapshot();
    expect(headingSnap.userTurnCount).toBe(1);
    expect(headingSnap.assistantTurnCount).toBe(1);
    expect(headingSnap.gcbCodeBlocks).toHaveLength(1);
    expect(headingSnap.displayProse).toContain('Hello from heading fallback');
  });

  it('supports ChatGPT Radix & portal model switcher, NativeDomCompactor, sidebar reader, account email extraction, and navigation guard', async () => {
    const dom = makeVisibleDom(
      `<!doctype html><html><head><title>Refactor Auth - ChatGPT</title></head><body>
        <aside id="stage-slideover-sidebar">
          <a data-testid="create-new-chat-button" href="/">New chat</a>
          <nav aria-label="Chat history">
            <a data-sidebar-item="true" href="/c/conv-cgpt-1">Refactor Auth</a>
            <a data-sidebar-item="true" href="/c/conv-cgpt-2">Fix SQLite Pool</a>
          </nav>
          <button data-testid="profile-button" aria-label="Jackson Li Tao">Jackson Li Tao</button>
        </aside>
        <div data-radix-popper-content-wrapper="true">
          <div role="menu"><span>jacksonlitao@163.com</span></div>
        </div>
        <header>
          <button type="button" data-testid="model-switcher-dropdown-button" aria-haspopup="menu">6.3 Astra Pro</button>
          <div data-testid="conversation-title">Refactor Auth</div>
        </header>
        <main>
          <article data-testid="conversation-turn-1" data-turn="user">
            <div data-message-author-role="user">
              <p>Analyze auth module</p>
              <button type="button" aria-label="Edit message">Edit</button>
            </div>
          </article>
          <article data-testid="conversation-turn-2" data-turn="assistant">
            <div data-message-author-role="assistant">
              <p>Summary</p>
              <pre><code class="language-gcb">{"v":1,"type":"calls","session":"s-1","request":"r1","round":1,"calls":[{"id":"c1","name":"read_files","args":{"paths":["a.ts"]}}]}</code></pre>
            </div>
          </article>
          <article data-testid="conversation-turn-3" data-turn="user">
            <div data-message-author-role="user">
              <p>Next step</p>
            </div>
          </article>
          <article data-testid="conversation-turn-4" data-turn="assistant">
            <div data-message-author-role="assistant">
              <p>All done.</p>
            </div>
          </article>
        </main>
        <form>
          <div id="prompt-textarea" class="ProseMirror" contenteditable="true"><p><br></p></div>
        </form>
      </body></html>`,
      'https://chatgpt.com/c/conv-cgpt-1',
    );
    const doc = dom.window.document;
    const trigger = doc.querySelector<HTMLButtonElement>('[data-testid="model-switcher-dropdown-button"]')!;
    let menuPortal: HTMLDivElement | null = null;

    const closePortal = () => {
      menuPortal?.remove();
      menuPortal = null;
      trigger.setAttribute('aria-expanded', 'false');
    };

    trigger.addEventListener('pointerdown', () => {
      if (menuPortal) {
        closePortal();
        return;
      }
      trigger.setAttribute('aria-expanded', 'true');
      const portal = doc.createElement('div');
      menuPortal = portal;
      portal.setAttribute('data-floating-ui-portal', '');
      portal.innerHTML = `
        <div>
          <div>选择模型</div>
          <button type="button"><span>GPT-6.3 Astra</span></button>
          <button type="button"><span>GPT-6.2 Sol</span></button>
          <button type="button"><span>较早模型</span></button>
        </div>
      `;
      portal.addEventListener('keydown', (e: Event) => {
        if ((e as KeyboardEvent).key === 'Escape') closePortal();
      });
      for (const item of Array.from(portal.querySelectorAll('button')) as HTMLButtonElement[]) {
        item.addEventListener('click', () => {
          const name = item.textContent?.trim() ?? '';
          if (name && name !== '较早模型') {
            trigger.textContent = name;
            closePortal();
          }
        });
      }
      doc.body.appendChild(portal);
    });

    // Account extraction from open profile popover
    const acct = readAccountIdentity(doc, 'https://chatgpt.com/c/conv-cgpt-1');
    expect(acct.email).toBe('jacksonlitao@163.com');
    expect(acct.label).toContain('jacksonlitao@163.com');

    // Model picker read, inspect (with stealth + reliable dismiss), select, and ensure
    expect(readModelPickerSnapshot(doc, 'chatgpt').currentLabel).toBe('6.3 Astra Pro');
    const inspected = await inspectModelPickerWithMenu(doc, 'chatgpt');
    expect(inspected.options.map((o) => o.label)).toEqual(['GPT-6.3 Astra', 'GPT-6.2 Sol']);
    expect(inspected.options[0]?.selected).toBe(true);
    expect(menuPortal).toBeNull();

    const selected = await selectModelPickerOption(doc, 'chatgpt', 'GPT-6.2 Sol');
    expect(selected.applied).toBe(true);
    expect(selected.currentLabel).toBe('GPT-6.2 Sol');
    expect(menuPortal).toBeNull();

    const ensured = await ensureModelSelectionApplied(doc, 'chatgpt', {
      currentLabel: 'GPT-6.2 Sol',
      primaryLabel: 'GPT-6.2 Sol',
    });
    expect(ensured.applied).toBe(true);

    // Sidebar conversations & active title
    const sidebar = readSidebarConversations(doc, 'chatgpt', 'https://chatgpt.com/c/conv-cgpt-1');
    expect(sidebar.map((c) => c.conversationKey)).toEqual([
      'chatgpt:c:conv-cgpt-1',
      'chatgpt:c:conv-cgpt-2',
    ]);
    expect(readActiveConversationTitle(doc, 'chatgpt', 'https://chatgpt.com/c/conv-cgpt-1')).toBe(
      'Refactor Auth',
    );

    // Navigation guard
    const newChatLink = doc.querySelector<HTMLElement>('[data-testid="create-new-chat-button"]')!;
    const secondConvLink = doc.querySelector<HTMLElement>('a[href="/c/conv-cgpt-2"]')!;
    const activeGuard = {
      active: true,
      conversationKey: 'chatgpt:c:conv-cgpt-1',
      projectName: 'demo',
      state: 'WAIT_AI',
    };
    expect(
      detectConversationSwitchTarget(
        newChatLink,
        'chatgpt',
        'https://chatgpt.com/c/conv-cgpt-1',
        activeGuard,
      )?.isNewChat,
    ).toBe(true);
    expect(
      detectConversationSwitchTarget(
        secondConvLink,
        'chatgpt',
        'https://chatgpt.com/c/conv-cgpt-1',
        activeGuard,
      )?.targetUrl,
    ).toContain('/c/conv-cgpt-2');

    // Native DOM compactor
    const compactor = mountNativeDomCompactor({
      doc,
      platform: 'chatgpt',
      enabled: true,
    });
    expect(doc.querySelector('[data-gcb-compactor-pill="true"]')).not.toBeNull();
    compactor.setEnabled(false);
    expect(doc.querySelector('[data-gcb-compactor-pill="true"]')).toBeNull();
    compactor.dispose();

    // Edit user turn error handling
    const editRes = await editUserTurnInPage(doc, 'chatgpt', {
      userTurnIndex: 0,
      originalText: 'Analyze auth module',
      newText: 'Updated',
      addedImages: [
        {
          id: 'img-1',
          name: 'a.png',
          mimeType: 'image/png',
          dataUrl: 'data:image/png;base64,AA==',
          sizeBytes: 2,
        },
      ],
    });
    expect(editRes.method).toBe('not-found');
    expect(editRes.reason).toContain('内联编辑框');
  });

  it('renders Workbench platform switcher buttons for all compiled platforms and dynamic feedback status labels', async () => {
    const root = document.createElement('div');
    root.innerHTML = `<div data-testid="wb-platform-switcher"></div>`;
    const updatePreferences = vi.fn(async () => {});
    const showToast = vi.fn();

    const handle = mountWorkbenchPlatformSwitcherUi(root, { updatePreferences, showToast });
    const switcher = root.querySelector('[data-testid="wb-platform-switcher"]')!;
    expect(switcher.querySelector('[data-testid="wb-platform-btn-gemini"]')).not.toBeNull();
    expect(switcher.querySelector('[data-testid="wb-platform-btn-aistudio"]')).not.toBeNull();
    expect(switcher.querySelector('[data-testid="wb-platform-btn-chatgpt"]')).not.toBeNull();

    switcher.querySelector<HTMLButtonElement>('[data-testid="wb-platform-btn-chatgpt"]')!.click();
    await new Promise((r) => setTimeout(r, 10));
    expect(updatePreferences).toHaveBeenCalledWith({ preferredPlatform: 'chatgpt' });
    handle.dispose();

    expect(detectPlatformFromConversationKey('chatgpt:c:6b2282c4')).toBe('chatgpt');
    expect(detectPlatformFromConversationKey('aistudio:prompt:abc')).toBe('aistudio');
    expect(detectPlatformFromConversationKey('conv:xyz')).toBe('gemini');

    const baseCp: TaskCheckpoint = {
      sessionId: 's-chatgpt-fb',
      projectName: 'foundry',
      os: 'windows',
      platform: 'chatgpt',
      binding: {
        tabId: 7,
        documentId: 'doc-cgpt',
        conversationKey: 'chatgpt:c:6b2282c4',
        workspaceId: 'ws-1',
      },
      mode: 'agent',
      autoSend: true,
      state: 'WAIT_AI',
      round: 1,
      maxRounds: 30,
      requestId: 'r1',
      pendingOutboundText: null,
      pendingNextRequestId: null,
      pendingNextRound: null,
      pendingApproval: null,
      activeJobId: null,
      operations: [],
      currentActivity: null,
      phaseStartedAtMs: Date.now(),
      recentSummary: '',
      modifiedFiles: [],
      testStatus: 'not_run',
      pauseReason: null,
      aiQuestion: null,
      finalSummary: null,
      logs: [],
      updatedAtMs: Date.now(),
    };

    const makeState = (cpOverride: Partial<TaskCheckpoint>, generating = false) => ({
      hostConnected: true,
      hostError: null,
      hostInfo: null,
      workspaces: [],
      preferences: {
        mode: 'agent' as const,
        autoSend: true,
        selectedWorkspaceId: 'ws-1',
        agentAllowedCommands: [],
      },
      activeTabGemini: {
        tabId: 7,
        platform: 'chatgpt',
        conversationKey: 'chatgpt:c:6b2282c4',
        documentId: 'doc-cgpt',
        generating,
        hasDraft: false,
      },
      checkpoint: { ...baseCp, ...cpOverride },
    });

    const waitIdle = deriveTurnFeedback(makeState({ state: 'WAIT_AI' }, false));
    expect(waitIdle.headline).toContain('等待 ChatGPT 回复');
    expect(waitIdle.activityLine).toContain('正在等待 ChatGPT 回复');
    expect(waitIdle.activityLine).not.toContain('Gemini');

    const waitStream = deriveTurnFeedback(makeState({ state: 'WAIT_AI' }, true));
    expect(waitStream.activityLine).toContain('ChatGPT 网页端正在流式输出');
    expect(waitStream.activityLine).not.toContain('Gemini');

    const parseFb = deriveTurnFeedback(makeState({ state: 'PARSE' }));
    expect(parseFb.activityLine).toContain('已收到 ChatGPT 回复');
    expect(parseFb.activityLine).not.toContain('Gemini');

    const sendManualFb = deriveTurnFeedback(
      makeState({
        state: 'SEND_RESULT',
        autoSend: false,
        sendingOutbound: false,
        pendingOutboundText: 'hi',
      }),
    );
    expect(sendManualFb.activityLine).toContain('ChatGPT');
    expect(sendManualFb.nextActionHint).toContain('确认发送到 ChatGPT');
    expect(sendManualFb.nextActionHint).not.toContain('Gemini');

    const askFb = deriveTurnFeedback(makeState({ state: 'PAUSED', aiQuestion: '确认继续？' }));
    expect(askFb.activityLine).toBe('ChatGPT 提问：确认继续？');
    expect(askFb.nextActionHint).toContain('ChatGPT');
    expect(askFb.nextActionHint).not.toContain('Gemini');
  });

  it('extracts ChatGPT 2026 plain-div portal model lists without double-toggling closed on pointerdown+click', async () => {
    const dom = makeVisibleDom(
      `<!doctype html><html><body>
        <main><div id="chat"></div></main>
        <form>
          <div id="prompt-textarea" class="ProseMirror" contenteditable="true"><p><br></p></div>
          <button type="button" aria-haspopup="menu" aria-expanded="false">6.3 Astra Pro</button>
        </form>
      </body></html>`,
      'https://chatgpt.com/c/conv-plain-div-menu',
    );
    const doc = dom.window.document;
    const trigger = doc.querySelector<HTMLButtonElement>('form button[aria-haspopup="menu"]')!;
    let portal: HTMLDivElement | null = null;

    const close = () => {
      portal?.remove();
      portal = null;
      trigger.setAttribute('aria-expanded', 'false');
      trigger.removeAttribute('aria-controls');
    };
    const toggle = () => {
      if (portal) {
        close();
        return;
      }
      trigger.setAttribute('aria-expanded', 'true');
      trigger.setAttribute('aria-controls', 'chatgpt-model-popover-2026');
      const el = doc.createElement('div');
      el.id = 'chatgpt-model-popover-2026';
      el.innerHTML = `
        <div class="popover-box">
          <div>选择模型</div>
          <div class="rows">
            <div class="row"><span>默认</span></div>
            <div class="row"><span>GPT-6.3 Astra</span></div>
            <div class="row"><span>GPT-6.2 Sol</span></div>
            <div class="row"><span>GPT-6.1 Terra</span></div>
            <div class="row"><span>GPT-6 Luna</span></div>
            <div class="row"><span>较早模型</span></div>
          </div>
        </div>
      `;
      el.addEventListener('keydown', (e: Event) => {
        if ((e as KeyboardEvent).key === 'Escape') close();
      });
      for (const row of Array.from(el.querySelectorAll('.row')) as HTMLDivElement[]) {
        row.addEventListener('click', () => {
          const text = row.textContent?.trim() ?? '';
          if (text && text !== '较早模型') {
            trigger.textContent = text;
            close();
          }
        });
      }
      portal = el;
      doc.body.appendChild(el);
    };

    // Simulate a trigger that opens on pointerdown AND toggles on click (double-toggle trap!)
    trigger.addEventListener('pointerdown', toggle);
    trigger.addEventListener('click', toggle);

    const inspected = await inspectModelPickerWithMenu(doc, 'chatgpt');
    expect(inspected.options.map((o) => o.label)).toEqual([
      '默认',
      'GPT-6.3 Astra',
      'GPT-6.2 Sol',
      'GPT-6.1 Terra',
      'GPT-6 Luna',
    ]);
    expect(inspected.options.find((o) => o.label === 'GPT-6.3 Astra')?.selected).toBe(true);
    expect(portal).toBeNull();

    const selected = await selectModelPickerOption(doc, 'chatgpt', 'GPT-6.1 Terra');
    expect(selected.applied).toBe(true);
    expect(selected.currentLabel).toBe('GPT-6.1 Terra');
    expect(portal).toBeNull();
  });

  it('dynamically discovers ChatGPT 2026 turns without legacy attributes, parses CodeMirror/token-span GCB blocks, ignores feedback banners, and fires turn_completed', async () => {
    const dom = makeVisibleDom(
      `<!doctype html><html><body>
        <main>
          <div class="thread-scroll">
            <div class="thread-list">
              <div class="msg-row">
                <div class="bubble">
                  <p>你是当前用户授权本地项目「foundry」的主控编程助手。</p>
                  <p>[工作方式] 本会话已接入用户本机运行的授权扩展</p>
                </div>
              </div>
              <div class="msg-row">
                <p>你好，我在线，可以开始了。</p>
                <div class="code-card">
                  <div class="code-hdr"><span>&lt;/&gt; gcb</span><button type="button" aria-label="复制"></button></div>
                  <div class="cm-editor">
                    <div class="cm-content">
                      <div class="cm-line">{"v":1,"type":"done","session":"s-mxq3q6df-v4p4","request":"r1","round":1,"summary":"已响应问候"}</div>
                    </div>
                  </div>
                </div>
                <div class="icon-actions">
                  <button type="button"><svg></svg></button>
                  <button type="button"><svg></svg></button>
                  <button type="button"><svg></svg></button>
                  <button type="button"><svg></svg></button>
                  <button type="button"><svg></svg></button>
                </div>
              </div>
              <div class="feedback-banner">
                <span>到目前为止，这段对话对你有帮助吗？</span>
                <button type="button" aria-label="有帮助"></button>
                <button type="button" aria-label="无帮助"></button>
                <button type="button" aria-label="关闭"></button>
              </div>
              <div class="date-divider">今天 22:41</div>
            </div>
          </div>
          <form>
            <div id="prompt-textarea" class="ProseMirror" contenteditable="true"><p><br></p></div>
            <button type="button" aria-label="Voice mode">Voice</button>
          </form>
        </main>
      </body></html>`,
      'https://chatgpt.com/c/6b2282c4-03c8-83ee-a489-6144c89e0059',
    );
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const driver = getPlatformDomDriver('chatgpt');
    const adapter = driver.createAdapter({ doc, win, documentId: 'cgpt-2026-dyn-doc' });

    const initial = await adapter.snapshot();
    expect(initial.userTurnCount).toBe(1);
    expect(initial.assistantTurnCount).toBe(1);
    expect(initial.generating).toBe(false);
    expect(initial.streamingGcbBlock).toBe(false);
    expect(initial.hasResponseActions).toBe(true);
    expect(initial.gcbCodeBlocks).toHaveLength(1);
    expect(initial.displayProse).toBe('你好，我在线，可以开始了。');

    const completed: Array<{ gcb: string[]; prose: string }> = [];
    let streamingSeen = 0;
    const stopObs = adapter.observe((ev) => {
      if (ev.type === 'turn_streaming') streamingSeen += 1;
      if (ev.type === 'turn_completed') {
        completed.push({ gcb: ev.snapshot.gcbCodeBlocks, prose: ev.snapshot.displayProse ?? '' });
      }
    });

    // Phase 1: Round 2 prompt + thinking placeholder + Stop button
    const threadList = doc.querySelector('.thread-list')!;
    const form = doc.querySelector('form')!;
    const stopBtn = doc.createElement('button');
    stopBtn.type = 'button';
    stopBtn.setAttribute('aria-label', '停止生成');
    form.appendChild(stopBtn);

    const u2 = doc.createElement('div');
    u2.className = 'msg-row';
    u2.innerHTML = `<div class="bubble"><p>[用户追问 · 请在当前会话上下文基础上继续]</p><p>继续</p><p>[本轮标识] v=1 | session="s-mxq3q6df-v4p4" | request="r2" | round=2</p></div>`;
    const a2 = doc.createElement('div');
    a2.className = 'msg-row';
    a2.innerHTML = `<div class="thinking-text">正在思考</div>`;
    threadList.appendChild(u2);
    threadList.appendChild(a2);

    for (let i = 0; i < 40 && streamingSeen === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const thinkingSnap = await adapter.snapshot();
    expect(thinkingSnap.userTurnCount).toBe(2);
    expect(thinkingSnap.assistantTurnCount).toBe(2);
    expect(thinkingSnap.generating).toBe(true);
    expect(thinkingSnap.thinkingStatus).toBe('正在思考');
    expect(streamingSeen).toBeGreaterThan(0);

    // Phase 2: Round 2 finishes with custom syntax-highlighted span-token code block (no <pre>, no <code>, no aria-labels on action icons)
    stopBtn.remove();
    a2.innerHTML = `
      <p>请告诉我需要继续处理的具体任务。</p>
      <div class="custom-code-box">
        <div class="custom-code-hdr">&lt;/&gt; gcb</div>
        <div class="custom-code-body">
          <span>{</span><span>"v"</span><span>:</span><span>1</span><span>,</span><span>"type"</span><span>:</span><span>"ask"</span><span>,</span><span>"session"</span><span>:</span><span>"s-mxq3q6df-v4p4"</span><span>,</span><span>"request"</span><span>:</span><span>"r2"</span><span>,</span><span>"round"</span><span>:</span><span>2</span><span>,</span><span>"question"</span><span>:</span><span>"请说明要继续执行的具体任务"</span><span>}</span>
        </div>
      </div>
      <div class="icon-actions">
        <button type="button"><svg></svg></button>
        <button type="button"><svg></svg></button>
        <button type="button"><svg></svg></button>
        <button type="button"><svg></svg></button>
        <button type="button"><svg></svg></button>
      </div>
    `;

    for (let i = 0; i < 60 && completed.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }
    stopObs();

    const finalSnap = await adapter.snapshot();
    expect(finalSnap.userTurnCount).toBe(2);
    expect(finalSnap.assistantTurnCount).toBe(2);
    expect(finalSnap.generating).toBe(false);
    expect(finalSnap.streamingGcbBlock).toBe(false);
    expect(finalSnap.hasResponseActions).toBe(true);
    expect(finalSnap.gcbCodeBlocks).toHaveLength(1);
    expect(JSON.parse(finalSnap.gcbCodeBlocks[0]!)).toMatchObject({
      v: 1,
      type: 'ask',
      session: 's-mxq3q6df-v4p4',
      request: 'r2',
      round: 2,
    });
    expect(finalSnap.displayProse).toBe('请告诉我需要继续处理的具体任务。');
    expect(completed).toHaveLength(1);
    expect(completed[0]?.prose).toBe('请告诉我需要继续处理的具体任务。');
  });

  it('opens React onClick-only ChatGPT composer model triggers even when pointerdown spawns an unrelated tooltip', async () => {
    const dom = makeVisibleDom(
      `<!doctype html><html><body>
        <main><div id="chat"></div></main>
        <form>
          <div id="prompt-textarea" class="ProseMirror" contenteditable="true"><p><br></p></div>
          <button type="button">6.3 Astra Pro</button>
        </form>
      </body></html>`,
      'https://chatgpt.com/c/conv-onclick-tooltip',
    );
    const doc = dom.window.document;
    const trigger = doc.querySelector<HTMLButtonElement>('form button')!;
    let tooltip: HTMLDivElement | null = null;
    let menu: HTMLDivElement | null = null;

    trigger.addEventListener('pointerdown', () => {
      if (!tooltip) {
        const tt = doc.createElement('div');
        tt.textContent = '切换模型';
        tooltip = tt;
        doc.body.appendChild(tt);
      }
    });
    trigger.addEventListener('click', () => {
      tooltip?.remove();
      tooltip = null;
      if (menu) {
        menu.remove();
        menu = null;
        return;
      }
      const panel = doc.createElement('div');
      panel.innerHTML = `
        <div>选择模型</div>
        <div><span>GPT-6.3 Astra</span></div>
        <div><span>GPT-6.2 Sol</span></div>
      `;
      panel.addEventListener('keydown', (e: Event) => {
        if ((e as KeyboardEvent).key === 'Escape') {
          panel.remove();
          menu = null;
        }
      });
      menu = panel;
      doc.body.appendChild(panel);
    });

    const inspected = await inspectModelPickerWithMenu(doc, 'chatgpt');
    expect(inspected.currentLabel).toBe('6.3 Astra Pro');
    expect(inspected.options.map((o) => o.label)).toEqual(['GPT-6.3 Astra', 'GPT-6.2 Sol']);
    expect(menu).toBeNull();
  });

  it('ignores ChatGPT 2026 composer ghost Tab autocomplete suggestions while still protecting real user drafts, and strips bare <code> GCB cards without leaving stray backticks', async () => {
    const dom = makeVisibleDom(
      `<!doctype html><html><body>
        <main>
          <div class="thread">
            <div class="row"><p>你是当前用户授权本地项目「foundry」的主控编程助手。[工作方式]</p></div>
            <div class="row">
              <p>你好，我在线。可以帮你处理 <code>foundry</code> 项目。</p>
              <div class="code-card">
                <div class="code-hdr"><span>&lt;/&gt; gcb</span><button type="button" aria-label="自动换行">\u200B</button><button type="button" aria-label="复制">\u200B</button></div>
                <div class="code-body"><code>{"v":1,"type":"done","session":"s-1","request":"r1","round":1,"summary":"ok"}</code></div>
              </div>
              <div class="actions">
                <button type="button"><svg></svg></button>
                <button type="button"><svg></svg></button>
                <button type="button"><svg></svg></button>
                <button type="button"><svg></svg></button>
                <button type="button"><svg></svg></button>
              </div>
            </div>
          </div>
          <form>
            <div id="prompt-textarea" class="ProseMirror" contenteditable="true">
              <p><span class="text-tertiary">帮我编译一下项目</span><span aria-hidden="true">按 Tab 键接受</span></p>
            </div>
            <textarea name="prompt-textarea" style="display:none"></textarea>
            <button type="button" aria-label="Voice mode">Voice</button>
          </form>
        </main>
      </body></html>`,
      'https://chatgpt.com/c/6b2282c4-03c8-83ee-a489-6144c89e0059',
    );
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const driver = getPlatformDomDriver('chatgpt');
    const adapter = driver.createAdapter({ doc, win, documentId: 'cgpt-ghost-doc' });

    const snap = await adapter.snapshot();
    // Ghost Tab suggestion must be reported as empty draft (NOT USER_REJECTED!)
    expect(snap.draft).toBe('');
    // Bare <code> GCB card must be stripped cleanly with zero stray backticks while preserving inline `foundry`
    expect(snap.gcbCodeBlocks).toHaveLength(1);
    expect(snap.displayProse).toBe('你好，我在线。可以帮你处理 `foundry` 项目。');
    expect(snap.displayProse).not.toContain('\n`');

    // Sending must NOT fail with USER_REJECTED when only a ghost Tab suggestion is rendered
    const form = doc.querySelector('form')!;
    const composer = doc.querySelector<HTMLElement>('#prompt-textarea')!;
    const hiddenTa = doc.querySelector<HTMLTextAreaElement>('textarea[name="prompt-textarea"]')!;
    const sendBtn = doc.createElement('button');
    sendBtn.type = 'button';
    sendBtn.setAttribute('data-testid', 'send-button');
    sendBtn.setAttribute('aria-label', '发送');
    sendBtn.disabled = true;
    form.appendChild(sendBtn);

    composer.addEventListener('input', () => {
      hiddenTa.value = composer.textContent ?? '';
      sendBtn.disabled = false;
    });
    sendBtn.addEventListener('click', () => {
      composer.innerHTML =
        '<p><span contenteditable="false">帮我写单测</span><kbd>按 Tab 键接受</kbd></p>';
      hiddenTa.value = '';
      sendBtn.disabled = true;
    });

    const receipt = await adapter.send('继续', {
      documentId: 'cgpt-ghost-doc',
      conversationKey: 'chatgpt:c:6b2282c4-03c8-83ee-a489-6144c89e0059',
    });
    expect(receipt.ok).toBe(true);

    // Real user draft MUST still be detected and protected with USER_REJECTED
    composer.innerHTML = '<p>帮我重构登录模块</p>';
    hiddenTa.value = '帮我重构登录模块';
    sendBtn.disabled = false;
    const protectedSnap = await adapter.snapshot();
    expect(protectedSnap.draft).toBe('帮我重构登录模块');
    const rejected = await adapter.send('新消息', {
      documentId: 'cgpt-ghost-doc',
      conversationKey: 'chatgpt:c:6b2282c4-03c8-83ee-a489-6144c89e0059',
    });
    expect(rejected.ok).toBe(false);
    expect(rejected.error?.code).toBe('USER_REJECTED');
  });

  it('drills through ChatGPT 2026 reasoning-effort slider popover into the real 选择模型 list without leaking effort controls or corrupting currentLabel', async () => {
    const dom = makeVisibleDom(
      `<!doctype html><html><body>
        <main><div id="chat"></div></main>
        <form>
          <div id="prompt-textarea" class="ProseMirror" contenteditable="true"><p><br></p></div>
          <button type="button" aria-haspopup="dialog" aria-expanded="false">6.3 Astra Pro</button>
        </form>
      </body></html>`,
      'https://chatgpt.com/c/conv-effort-drilldown',
    );
    const doc = dom.window.document;
    const trigger = doc.querySelector<HTMLButtonElement>('form button')!;
    let currentModelText = '6.3 Astra Pro';
    let popover: HTMLDivElement | null = null;

    const closeAll = () => {
      popover?.remove();
      popover = null;
      trigger.setAttribute('aria-expanded', 'false');
      trigger.textContent = currentModelText;
    };

    const showModelList = () => {
      popover?.remove();
      const menu = doc.createElement('div');
      menu.setAttribute('role', 'menu');
      menu.setAttribute('data-state', 'open');
      menu.innerHTML = `
        <div>选择模型</div>
        <div class="list">
          <button type="button"><span>默认</span></button>
          <button type="button" aria-checked="true"><span>GPT-6.3 Astra</span></button>
          <button type="button"><span>GPT-6.2 Sol</span></button>
          <button type="button"><span>GPT-6.1 Terra</span></button>
          <button type="button"><span>GPT-6 Luna</span></button>
          <button type="button"><span>较早模型</span></button>
        </div>
      `;
      menu.addEventListener('keydown', (e: Event) => {
        if ((e as KeyboardEvent).key === 'Escape') closeAll();
      });
      for (const btn of Array.from(menu.querySelectorAll('button')) as HTMLButtonElement[]) {
        btn.addEventListener('click', () => {
          const name = btn.textContent?.trim() ?? '';
          if (name && name !== '较早模型') {
            currentModelText = name;
            closeAll();
          }
        });
      }
      popover = menu;
      doc.body.appendChild(menu);
    };

    const showEffortPopover = () => {
      if (popover) {
        closeAll();
        return;
      }
      trigger.setAttribute('aria-expanded', 'true');
      // Mimic real ChatGPT 2026 UI replacing trigger text with "选择推理强度" while effort popover is open
      trigger.textContent = '选择推理强度';
      const panel = doc.createElement('div');
      panel.setAttribute('role', 'dialog');
      panel.setAttribute('data-state', 'open');
      panel.innerHTML = `
        <div>
          <button type="button" aria-label="强度">强度</button>
          <button type="button" class="model-drilldown"><span>Pro</span><span>6.3 Astra</span></button>
          <button type="button" aria-label="重置为默认">重置为默认</button>
          <input type="range" min="0" max="3" value="3" aria-label="强度" />
          <div>用量更高</div>
          <div>使用额度消耗更快</div>
        </div>
      `;
      panel.addEventListener('keydown', (e: Event) => {
        if ((e as KeyboardEvent).key === 'Escape') closeAll();
      });
      panel.querySelector('.model-drilldown')!.addEventListener('click', showModelList);
      popover = panel;
      doc.body.appendChild(panel);
    };

    trigger.addEventListener('pointerdown', showEffortPopover);

    const inspected = await inspectModelPickerWithMenu(doc, 'chatgpt');
    expect(inspected.currentLabel).toBe('6.3 Astra Pro');
    expect(inspected.options.map((o) => o.label)).toEqual([
      '默认',
      'GPT-6.3 Astra',
      'GPT-6.2 Sol',
      'GPT-6.1 Terra',
      'GPT-6 Luna',
    ]);
    expect(inspected.options.some((o) => /用量更高|重置为默认|强度|选择推理强度/.test(o.label))).toBe(false);
    expect(popover).toBeNull();
    expect(trigger.textContent).toBe('6.3 Astra Pro');

    const selected = await selectModelPickerOption(doc, 'chatgpt', 'GPT-6.2 Sol');
    expect(selected.applied).toBe(true);
    expect(selected.currentLabel).toBe('GPT-6.2 Sol');
    expect(popover).toBeNull();
  });

  it('handles live ChatGPT 2026 codex-web DOM: multi-<main> active-page isolation, [data-turn-key] exchanges, sibling action bar, [data-code-block="true"], [data-cumberbatch] ghost, and [data-merged-picker="true"] view toggle', async () => {
    const dom = makeVisibleDom(
      `<!doctype html><html><body>
        <div data-app-shell-active-page="false">
          <main id="cached-home-main"><p>Cached home page with zero turns</p></main>
        </div>
        <div data-app-shell-active-page="true">
          <main id="active-conv-main">
            <div data-turn-key="turn-uuid-1">
              <div data-talvt-turn-state="complete">
                <div data-turn-transcript="live">
                  <div data-transcript-key="user-message-u1">
                    <h4 class="sr-only" data-conversation-role="user">你说：</h4>
                    <div data-content-search-unit-key="turn-uuid-1:0:user">
                      <div data-user-message-bubble="true">hi</div>
                    </div>
                  </div>
                  <div data-turn-activity-window="" data-open="true">
                    <div data-final-response="" data-chatgpt-assistant-response="" data-chatgpt-search-message-ids="msg-a1">
                      <h4 class="sr-only" data-conversation-role="assistant">ChatGPT 说：</h4>
                      <div data-markdown-text-style="assistant-message">
                        <p><span>请告诉我需要继续处理的具体任务。</span></p>
                        <div data-code-block="true" data-language="gcb">
                          <div data-markdown-copy="exclude" contenteditable="false">
                            <div>gcb</div>
                            <div data-code-block-controls="true">
                              <button type="button" aria-label="启用自动换行"></button>
                              <button type="button" aria-label="复制代码"></button>
                            </div>
                          </div>
                          <div data-code-block-source="true">
                            <code data-language="gcb"><span>{"v":1,"type":"ask","session":"s-live","request":"r2","round":2,"question":"下一步做什么？"}</span></code>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
                <div data-markdown-copy="exclude">
                  <button type="button" aria-label="复制"></button>
                  <button type="button" aria-label="反馈"></button>
                  <button type="button" aria-label="朗读"></button>
                  <button type="button" aria-label="分享"></button>
                  <button type="button" aria-label="更多操作"></button>
                </div>
              </div>
            </div>
            <form>
              <button type="button" aria-label="添加文件等内容" aria-expanded="false" data-composer-navigation-target="add-context"></button>
              <div contenteditable="true" role="textbox" class="ProseMirror" aria-label="使用 ChatGPT 工作">
                <p data-empty-paragraph="true" data-placeholder="使用 ChatGPT 工作" class="placeholder">
                  <span class="select-none ProseMirror-widget" data-cumberbatch="" inert="" aria-hidden="true" contenteditable="false">
                    <span>帮我编译一下项目</span><span>按 Tab 键接受</span>
                  </span>
                </p>
              </div>
              <button type="button" aria-label="选择 ChatGPT 模型" aria-haspopup="menu" aria-expanded="false" data-composer-navigation-target="reasoning">6.3 Astra Pro</button>
              <button type="button" aria-label="开始语音"></button>
            </form>
          </main>
        </div>
      </body></html>`,
      'https://chatgpt.com/c/6b2282c4-03c8-83ee-a489-6144e89e0059',
    );
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const driver = getPlatformDomDriver('chatgpt');
    const adapter = driver.createAdapter({ doc, win, documentId: 'cgpt-codex-web-doc' });

    const snap = await adapter.snapshot();
    expect(snap.userTurnCount).toBe(1);
    expect(snap.assistantTurnCount).toBe(1);
    expect(snap.generating).toBe(false);
    expect(snap.hasResponseActions).toBe(true);
    expect(snap.draft).toBe('');
    expect(snap.gcbCodeBlocks).toHaveLength(1);
    expect(snap.displayProse).toBe('请告诉我需要继续处理的具体任务。');
    expect(snap.displayProse).not.toContain('`');
    expect(snap.displayProse).not.toContain('ChatGPT 说');

    // Merged Radix picker (`data-merged-picker="true"`, `simple` -> `advanced` toggle)
    const trigger = doc.querySelector<HTMLButtonElement>('button[aria-label="选择 ChatGPT 模型"]')!;
    let currentLabelText = '6.3 Astra Pro';
    let menuWrapper: HTMLDivElement | null = null;
    const closeMerged = () => {
      menuWrapper?.remove();
      menuWrapper = null;
      trigger.setAttribute('aria-expanded', 'false');
      trigger.textContent = currentLabelText;
    };
    trigger.addEventListener('pointerdown', () => {
      if (menuWrapper) {
        closeMerged();
        return;
      }
      trigger.setAttribute('aria-expanded', 'true');
      trigger.textContent = '选择推理强度';
      const wrap = doc.createElement('div');
      wrap.setAttribute('data-radix-popper-content-wrapper', '');
      wrap.innerHTML = `
        <div role="menu" data-state="open">
          <div data-merged-picker="true" data-model-picker-view="simple">
            <div class="simple-pane" aria-hidden="false">
              <div role="menuitem" aria-label="选择模型" data-model-picker-view-toggle="true"><span>6.3 Astra</span><span>Pro</span></div>
              <div role="menuitemcheckbox" aria-label="快速"><span>用量更高</span></div>
              <div role="menuitem" aria-label="重置为默认"></div>
              <div role="menuitem" aria-label="强度" data-reasoning-slider="true"></div>
            </div>
            <div class="advanced-pane" aria-hidden="true">
              <div>选择模型</div>
              <div role="menuitemradio" aria-checked="false">默认</div>
              <div role="menuitemradio" aria-checked="true" data-model-selected="true">GPT-6.3 Astra</div>
              <div role="menuitemradio" aria-checked="false">GPT-6.2 Sol</div>
              <div role="menuitemradio" aria-checked="false">GPT-6.1 Terra</div>
              <div role="menuitemradio" aria-checked="false">GPT-6 Luna</div>
            </div>
          </div>
        </div>
      `;
      const merged = wrap.querySelector<HTMLElement>('[data-merged-picker="true"]')!;
      const simplePane = wrap.querySelector<HTMLElement>('.simple-pane')!;
      const advPane = wrap.querySelector<HTMLElement>('.advanced-pane')!;
      wrap.querySelector('[data-model-picker-view-toggle="true"]')!.addEventListener('click', () => {
        merged.setAttribute('data-model-picker-view', 'advanced');
        simplePane.setAttribute('aria-hidden', 'true');
        advPane.setAttribute('aria-hidden', 'false');
      });
      for (const radio of Array.from(wrap.querySelectorAll('[role="menuitemradio"]')) as HTMLElement[]) {
        radio.addEventListener('click', () => {
          currentLabelText = radio.textContent?.trim() ?? currentLabelText;
          closeMerged();
        });
      }
      wrap.querySelector('[role="menu"]')!.addEventListener('keydown', (e: Event) => {
        if ((e as KeyboardEvent).key === 'Escape') closeMerged();
      });
      menuWrapper = wrap;
      doc.body.appendChild(wrap);
    });

    const inspected = await inspectModelPickerWithMenu(doc, 'chatgpt');
    expect(inspected.currentLabel).toBe('6.3 Astra Pro');
    expect(inspected.options.map((o) => o.label)).toEqual([
      '默认',
      'GPT-6.3 Astra',
      'GPT-6.2 Sol',
      'GPT-6.1 Terra',
      'GPT-6 Luna',
    ]);
    expect(inspected.options.find((o) => o.label === 'GPT-6.3 Astra')?.selected).toBe(true);
    expect(menuWrapper).toBeNull();

    const selected = await selectModelPickerOption(doc, 'chatgpt', 'GPT-6.2 Sol');
    expect(selected.applied).toBe(true);
    expect(selected.currentLabel).toBe('GPT-6.2 Sol');
    expect(menuWrapper).toBeNull();
  });

  it('keeps ChatGPT merged Radix model picker working under active HostFocusGuard, never matches header title menus, and tracks live in_progress -> complete transitions', async () => {
    const dom = makeVisibleDom(
      `<!doctype html><html><body>
        <div id="gcb-inpage-workbench-host" tabindex="-1"></div>
        <div data-app-shell-active-page="true">
          <main>
            <header>
              <button type="button" aria-haspopup="menu">等待项目任务</button>
            </header>
            <div data-turn-key="turn-live-4">
              <div data-talvt-turn-state="in_progress">
                <div data-turn-transcript="live">
                  <div data-transcript-key="user-message-4"><div data-user-message-bubble="true">evening</div></div>
                  <div data-turn-activity-window="true" data-open="true">
                    <span data-d-component="shimmer-text">正在思考</span>
                  </div>
                </div>
              </div>
            </div>
            <form>
              <div contenteditable="true" role="textbox" class="ProseMirror" data-composer-markdown=""><p data-empty-paragraph="true"><br></p></div>
              <button type="button" aria-label="添加文件等内容" data-composer-navigation-target="add-context"></button>
              <button type="button" aria-label="选择 ChatGPT 模型" aria-haspopup="menu" aria-expanded="false" data-composer-navigation-target="reasoning">6.3 Astra Pro</button>
              <button type="button" aria-label="停止"></button>
            </form>
          </main>
        </div>
      </body></html>`,
      'https://chatgpt.com/c/6b2282c4-03c8-83ee-a489-6144e89e0059',
    );
    const doc = dom.window.document;
    const wbHost = doc.getElementById('gcb-inpage-workbench-host')!;
    const trigger = doc.querySelector<HTMLButtonElement>('button[aria-label="选择 ChatGPT 模型"]')!;
    const headerTitleBtn = doc.querySelector<HTMLButtonElement>('header button')!;
    let headerClicked = false;
    headerTitleBtn.addEventListener('click', () => {
      headerClicked = true;
    });

    // Simulate live generating turn -> complete transition
    const driver = getPlatformDomDriver('chatgpt');
    const adapter = driver.createAdapter({ doc, win: dom.window as unknown as Window });
    const busySnap = await adapter.snapshot();
    expect(busySnap.generating).toBe(true);
    expect(busySnap.assistantTurnCount).toBe(1);
    expect(busySnap.hasResponseActions).toBe(false);

    // Transition to complete
    doc.querySelector('button[aria-label="停止"]')!.setAttribute('aria-label', '开始语音');
    const stateBox = doc.querySelector('[data-talvt-turn-state]')!;
    stateBox.setAttribute('data-talvt-turn-state', 'complete');
    stateBox.innerHTML = `
      <div data-turn-transcript="live">
        <div data-transcript-key="user-message-4"><div data-user-message-bubble="true">evening</div></div>
        <div data-chatgpt-assistant-response="true" data-chatgpt-search-message-ids="m4">
          <div data-markdown-text-style="assistant-message">
            <p>晚上好！随时可以开始。</p>
            <div data-code-block="true" data-language="gcb">
              <div data-code-block-source="true"><code data-language="gcb">{"v":1,"type":"done","session":"s1","request":"r3","round":3,"summary":"ok"}</code></div>
            </div>
          </div>
        </div>
      </div>
      <div data-markdown-copy="exclude">
        <button aria-label="复制"></button>
        <button aria-label="反馈"></button>
      </div>
    `;
    const doneSnap = await adapter.snapshot();
    expect(doneSnap.generating).toBe(false);
    expect(doneSnap.hasResponseActions).toBe(true);
    expect(doneSnap.displayProse).toBe('晚上好！随时可以开始。');
    expect(doneSnap.gcbCodeBlocks).toHaveLength(1);

    // Simulate active HostFocusGuard protecting Workbench focus while Radix menu auto-focuses
    // AND dismisses itself if focus leaves the menu (real Radix DismissableLayer behavior!).
    let restoreCalls = 0;
    const guard = createHostFocusGuard({
      doc,
      cooldownMs: 0,
      target: {
        isWorkbenchFocused: () => doc.activeElement === wbHost,
        isWorkbenchOccludingPage: () => false,
        restoreWorkbenchFocus: () => {
          restoreCalls += 1;
          wbHost.focus();
          return true;
        },
        isInsideWorkbenchHost: (node) => Boolean(node instanceof Node && wbHost.contains(node)),
      },
    });
    registerHostFocusGuard(doc, guard);
    wbHost.focus();

    let currentLabelText = '6.3 Astra Pro';
    let menuWrapper: HTMLDivElement | null = null;
    const closeMerged = () => {
      menuWrapper?.remove();
      menuWrapper = null;
      trigger.setAttribute('aria-expanded', 'false');
      trigger.textContent = currentLabelText;
    };
    trigger.addEventListener('pointerdown', () => {
      if (menuWrapper) {
        closeMerged();
        return;
      }
      trigger.setAttribute('aria-expanded', 'true');
      trigger.textContent = '选择推理强度';
      const wrap = doc.createElement('div');
      wrap.setAttribute('data-radix-popper-content-wrapper', '');
      wrap.innerHTML = `
        <div role="menu" data-state="open" tabindex="-1">
          <div data-merged-picker="true" data-model-picker-view="simple">
            <div class="simple-pane" aria-hidden="false">
              <div class="row-wrap"><div role="menuitem" data-model-picker-view-toggle="true"><span>6.3 Astra</span><span>Pro</span></div></div>
              <div role="menuitem" data-reasoning-slider="true">强度</div>
            </div>
            <div class="advanced-pane" aria-hidden="true">
              <div>选择模型</div>
              <div role="menuitemradio" aria-checked="false">默认</div>
              <div role="menuitemradio" aria-checked="true" data-model-selected="true">GPT-6.3 Astra</div>
              <div role="menuitemradio" aria-checked="false">GPT-6.2 Sol</div>
            </div>
          </div>
        </div>
      `;
      const menuEl = wrap.querySelector<HTMLElement>('[role="menu"]')!;
      const merged = wrap.querySelector<HTMLElement>('[data-merged-picker="true"]')!;
      const simplePane = wrap.querySelector<HTMLElement>('.simple-pane')!;
      const advPane = wrap.querySelector<HTMLElement>('.advanced-pane')!;
      // Real Radix closes menu if focus is ripped away outside the menu!
      menuEl.addEventListener('focusout', (ev: FocusEvent) => {
        const nextTarget = ev.relatedTarget as Node | null;
        if (nextTarget && !wrap.contains(nextTarget)) {
          closeMerged();
        }
      });
      wrap.querySelector('[data-model-picker-view-toggle="true"]')!.addEventListener('click', () => {
        merged.setAttribute('data-model-picker-view', 'advanced');
        simplePane.setAttribute('aria-hidden', 'true');
        advPane.setAttribute('aria-hidden', 'false');
      });
      for (const radio of Array.from(wrap.querySelectorAll('[role="menuitemradio"]')) as HTMLElement[]) {
        radio.addEventListener('click', () => {
          currentLabelText =
            radio.textContent?.trim() === 'GPT-6.2 Sol' ? '6.2 Sol Pro' : '6.3 Astra Pro';
          closeMerged();
        });
      }
      menuEl.addEventListener('keydown', (e: Event) => {
        if ((e as KeyboardEvent).key === 'Escape') closeMerged();
      });
      menuWrapper = wrap;
      doc.body.appendChild(wrap);
      menuEl.focus();
    });

    try {
      const inspected = await guard.run('getModelPicker', () =>
        inspectModelPickerWithMenu(doc, 'chatgpt'),
      );
      expect(headerClicked).toBe(false);
      expect(inspected.currentLabel).toBe('6.3 Astra Pro');
      expect(inspected.options.map((o) => o.label)).toEqual([
        '默认',
        'GPT-6.3 Astra',
        'GPT-6.2 Sol',
      ]);
      expect(menuWrapper).toBeNull();
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(doc.activeElement).toBe(wbHost);

      const switched = await guard.run('selectModelOption', () =>
        selectModelPickerOption(doc, 'chatgpt', 'GPT-6.2 Sol'),
      );
      expect(headerClicked).toBe(false);
      expect(switched.applied).toBe(true);
      expect(switched.currentLabel).toBe('6.2 Sol Pro');
      expect(menuWrapper).toBeNull();
      expect(trigger.getAttribute('aria-expanded')).toBe('false');
      expect(doc.activeElement).toBe(wbHost);
      expect(restoreCalls).toBeGreaterThan(0);
    } finally {
      unregisterHostFocusGuard(doc, guard);
      guard.dispose();
    }
  });

  it('keeps ChatGPT 2026 optimistic local-chatgpt routes supported as conv:new and resolves native 新聊天 buttons cleanly for both Workbench and ChatGPT new-chat flows', () => {
    const desc = getPlatformDescriptor('chatgpt');
    const localEncoded = '/c/local-chatgpt%3A6d80db26-d4b5-4090-acd7-632556c8daa1';
    const localDecoded = '/c/local-chatgpt:6d80db26-d4b5-4090-acd7-632556c8daa1';
    expect(isSupportedModelPageUrl('chatgpt', `https://chatgpt.com${localEncoded}`)).toBe(true);
    expect(isSupportedModelPageUrl('chatgpt', `https://chatgpt.com${localDecoded}`)).toBe(true);
    expect(desc.isSupportedChatPathname(localEncoded)).toBe(true);
    expect(desc.deriveConversationKey(localEncoded)).toBe('conv:new');
    expect(desc.deriveConversationKey(localDecoded)).toBe('conv:new');
    expect(desc.deriveConversationKey('/c/6b232cce-4688-83ec-8fc2-0a2fbdbf1257')).toBe(
      'chatgpt:c:6b232cce-4688-83ec-8fc2-0a2fbdbf1257',
    );

    // Verify watchSupportedModelPage NEVER emits `false` during `/` -> `/c/local-chatgpt%3A...` -> `/c/<uuid>`
    const watchDom = makeVisibleDom(
      `<!doctype html><html><body>
        <div data-app-shell-active-page="true">
          <main><form><div contenteditable="true" role="textbox" class="ProseMirror"><p><br></p></div></form></main>
        </div>
      </body></html>`,
      'https://chatgpt.com/',
    );
    let currentHref = 'https://chatgpt.com/';
    const supportChanges: boolean[] = [];
    const watcher = watchSupportedModelPage({
      platform: 'chatgpt',
      doc: watchDom.window.document,
      win: watchDom.window as unknown as Window,
      getHref: () => currentHref,
      onChange: (supported) => supportChanges.push(supported),
    });
    try {
      expect(watcher.isSupported()).toBe(true);
      currentHref = `https://chatgpt.com${localEncoded}`;
      expect(watcher.recheck()).toBe(true);
      currentHref = 'https://chatgpt.com/c/6b232cce-4688-83ec-8fc2-0a2fbdbf1257';
      expect(watcher.recheck()).toBe(true);
      expect(supportChanges).toEqual([]);
    } finally {
      watcher.dispose();
    }

    const dom = makeVisibleDom(
      `<!doctype html><html><body>
        <nav>
          <button id="hidden-rail-new" aria-label="新聊天" style="display:none"></button>
          <button id="outside-proj-new" aria-label="在项目外开启新聊天"></button>
          <button id="primary-new"><span>新聊天</span></button>
        </nav>
      </body></html>`,
      'https://chatgpt.com/c/6b232cce-4688-83ec-8fc2-0a2fbdbf1257',
    );
    const doc = dom.window.document;
    const primaryNew = doc.getElementById('primary-new')!;
    const primarySpan = primaryNew.querySelector('span')!;

    // Workbench "+ 新建" picks visible primary `<button>新聊天</button>` over hidden rail or secondary button
    expect(findNewChatTriggerElement(doc, 'chatgpt')).toBe(primaryNew);

    // Clicking native `<button>新聊天</button>` during an active task is recognized as `isNewChat: true`
    const navTarget = detectConversationSwitchTarget(
      primarySpan,
      'chatgpt',
      'https://chatgpt.com/c/6b232cce-4688-83ec-8fc2-0a2fbdbf1257',
      {
        active: true,
        conversationKey: 'chatgpt:c:6b232cce-4688-83ec-8fc2-0a2fbdbf1257',
        projectName: 'foundry',
        stateLabel: 'AI 思考中',
      },
    );
    expect(navTarget).not.toBeNull();
    expect(navTarget?.isNewChat).toBe(true);
    expect(navTarget?.element).toBe(primaryNew);
  });

  it('discovers and switches ChatGPT 2026 reasoning-effort slider levels (5-level 6 Luna <-> 6-level 6.3 Astra incl. clean Pro) as a two-tier submenu', async () => {
    // 1-char CJK effort boundary check: `高` must NOT match `极高` or `最高`
    expect(matchesCurrentSubOptionLabel({ label: '高', selected: false }, '6 Luna 高')).toBe(true);
    expect(matchesCurrentSubOptionLabel({ label: '高', selected: false }, '6 Luna 极高')).toBe(false);
    expect(matchesCurrentSubOptionLabel({ label: '高', selected: false }, '6 Luna 最高')).toBe(false);
    expect(matchesCurrentSubOptionLabel({ label: '最高', selected: false }, '6 Luna 最高')).toBe(true);

    const dom = makeVisibleDom(
      `<!doctype html><html><body>
        <div data-app-shell-active-page="true">
          <main>
            <form>
              <div contenteditable="true" role="textbox" class="ProseMirror"><p data-empty-paragraph="true"><br></p></div>
              <button type="button" aria-label="选择 ChatGPT 模型" aria-haspopup="menu" aria-expanded="false" data-composer-navigation-target="reasoning">6 Luna 轻度</button>
            </form>
          </main>
        </div>
      </body></html>`,
      'https://chatgpt.com/c/conv-effort-slider',
    );
    const doc = dom.window.document;
    const trigger = doc.querySelector<HTMLButtonElement>('button[aria-label="选择 ChatGPT 模型"]')!;

    const MODEL_LEVELS: Record<string, { short: string; id: string; levels: string[] }> = {
      'GPT-6 Luna': { short: '6 Luna', id: 'gpt-6-luna-wm', levels: ['轻度', '中', '高', '极高', '最高'] },
      'GPT-6.3 Astra': {
        short: '6.3 Astra',
        id: 'gpt-6-3-astra',
        levels: ['轻度', '中', '高', '极高', '最高', 'Pro'],
      },
    };
    let activeModelKey: keyof typeof MODEL_LEVELS = 'GPT-6 Luna';
    let activeEffortIdx = 0;
    let menuWrapper: HTMLDivElement | null = null;

    const getCurrentTriggerText = () => {
      const m = MODEL_LEVELS[activeModelKey]!;
      return `${m.short} ${m.levels[activeEffortIdx]}`;
    };
    const closeMerged = () => {
      menuWrapper?.remove();
      menuWrapper = null;
      trigger.setAttribute('aria-expanded', 'false');
      trigger.textContent = getCurrentTriggerText();
    };

    trigger.addEventListener('pointerdown', () => {
      if (menuWrapper) {
        closeMerged();
        return;
      }
      const m = MODEL_LEVELS[activeModelKey]!;
      trigger.setAttribute('aria-expanded', 'true');
      trigger.textContent = '选择推理强度';
      const wrap = doc.createElement('div');
      wrap.setAttribute('data-radix-popper-content-wrapper', '');
      wrap.innerHTML = `
        <div role="menu" data-state="open" tabindex="-1">
          <div data-merged-picker="true" data-model-picker-view="simple">
            <div class="simple-pane" aria-hidden="false">
              <div role="menuitem" aria-label="选择模型" data-model-picker-view-toggle="true">
                <span data-model-selection-label="${m.id}">${m.short}</span>
                <span data-effort-only="false">${m.levels[activeEffortIdx]}</span>
              </div>
              <div role="menuitemcheckbox" aria-label="快速"><span>用量更高</span></div>
              <div role="menuitem" aria-label="强度" data-reasoning-slider="true">
                <span role="slider" aria-valuemin="0" aria-valuemax="${m.levels.length - 1}" aria-valuenow="${activeEffortIdx}"></span>
              </div>
              <span class="sr-announce">${m.levels[activeEffortIdx]}，第 ${activeEffortIdx + 1} 项，共 ${m.levels.length} 项。</span>
            </div>
            <div class="advanced-pane" aria-hidden="true">
              <div>选择模型</div>
              <div role="menuitemradio" aria-checked="false">默认</div>
              <div role="menuitemradio" aria-checked="${activeModelKey === 'GPT-6.3 Astra'}">GPT-6.3 Astra</div>
              <div role="menuitemradio" aria-checked="${activeModelKey === 'GPT-6 Luna'}">GPT-6 Luna</div>
            </div>
          </div>
        </div>
      `;
      const merged = wrap.querySelector<HTMLElement>('[data-merged-picker="true"]')!;
      const simplePane = wrap.querySelector<HTMLElement>('.simple-pane')!;
      const advPane = wrap.querySelector<HTMLElement>('.advanced-pane')!;
      const effortSpan = wrap.querySelector<HTMLElement>('[data-effort-only]')!;
      const announceSpan = wrap.querySelector<HTMLElement>('.sr-announce')!;
      const sliderEl = wrap.querySelector<HTMLElement>('[role="slider"]')!;

      const syncSliderDom = () => {
        const curModel = MODEL_LEVELS[activeModelKey]!;
        sliderEl.setAttribute('aria-valuenow', String(activeEffortIdx));
        effortSpan.textContent = curModel.levels[activeEffortIdx]!;
        announceSpan.textContent = `${curModel.levels[activeEffortIdx]}，第 ${activeEffortIdx + 1} 项，共 ${curModel.levels.length} 项。`;
      };
      sliderEl.addEventListener('keydown', (e: Event) => {
        const key = (e as KeyboardEvent).key;
        const maxIdx = MODEL_LEVELS[activeModelKey]!.levels.length - 1;
        if (key === 'ArrowRight' && activeEffortIdx < maxIdx) {
          activeEffortIdx += 1;
          syncSliderDom();
        } else if (key === 'ArrowLeft' && activeEffortIdx > 0) {
          activeEffortIdx -= 1;
          syncSliderDom();
        }
      });
      wrap.querySelector('[data-model-picker-view-toggle="true"]')!.addEventListener('click', () => {
        merged.setAttribute('data-model-picker-view', 'advanced');
        simplePane.setAttribute('aria-hidden', 'true');
        advPane.setAttribute('aria-hidden', 'false');
      });
      for (const radio of Array.from(wrap.querySelectorAll('[role="menuitemradio"]')) as HTMLElement[]) {
        radio.addEventListener('click', () => {
          const text = radio.textContent?.trim() ?? '';
          if (text === 'GPT-6.3 Astra' || text === 'GPT-6 Luna') {
            activeModelKey = text;
            const maxIdx = MODEL_LEVELS[activeModelKey]!.levels.length - 1;
            activeEffortIdx = Math.min(activeEffortIdx, maxIdx);
          }
          closeMerged();
        });
      }
      wrap.querySelector('[role="menu"]')!.addEventListener('keydown', (e: Event) => {
        if ((e as KeyboardEvent).key === 'Escape') closeMerged();
      });
      menuWrapper = wrap;
      doc.body.appendChild(wrap);
    });

    // 1. Inspect reads all primary models + 5 effort levels for 6 Luna and restores slider to 轻度
    const inspected = await inspectModelPickerWithMenu(doc, 'chatgpt');
    expect(inspected.currentLabel).toBe('6 Luna 轻度');
    expect(inspected.options.filter((o) => !o.submenuParent).map((o) => o.label)).toEqual([
      '默认',
      'GPT-6.3 Astra',
      'GPT-6 Luna',
    ]);
    const lunaEfforts = inspected.options.filter((o) => o.submenuParent === '推理强度');
    expect(lunaEfforts.map((o) => o.label)).toEqual(['轻度', '中', '高', '极高', '最高']);
    expect(lunaEfforts.find((o) => o.selected)?.label).toBe('轻度');
    expect(menuWrapper).toBeNull();

    // 2. Select effort '高' under '推理强度' -> updates ChatGPT live & preserves primary list
    const highRes = await selectModelPickerOption(doc, 'chatgpt', '高', '推理强度');
    expect(highRes.applied).toBe(true);
    expect(highRes.currentLabel).toBe('6 Luna 高');
    expect(highRes.options.filter((o) => !o.submenuParent).length).toBe(3);
    expect(highRes.options.find((o) => o.submenuParent === '推理强度' && o.selected)?.label).toBe('高');
    expect(menuWrapper).toBeNull();

    // 3. Switch primary to 'GPT-6.3 Astra' -> automatically refreshes effort submenu to 6 levels with clean 'Pro'
    const astraRes = await selectModelPickerOption(doc, 'chatgpt', 'GPT-6.3 Astra');
    expect(astraRes.applied).toBe(true);
    expect(astraRes.currentLabel).toBe('6.3 Astra 高');
    const astraEfforts = astraRes.options.filter((o) => o.submenuParent === '推理强度');
    expect(astraEfforts.map((o) => o.label)).toEqual(['轻度', '中', '高', '极高', '最高', 'Pro']);
    expect(menuWrapper).toBeNull();

    // 4. ensureModelSelectionApplied restores BOTH model and effort level ('Pro')
    const ensured = await ensureModelSelectionApplied(doc, 'chatgpt', {
      currentLabel: '6.3 Astra Pro',
      primaryLabel: 'GPT-6.3 Astra',
      submenuParent: '推理强度',
      submenuLabel: 'Pro',
      updatedAtMs: Date.now(),
    });
    expect(ensured.applied).toBe(true);
    expect(ensured.currentLabel).toBe('6.3 Astra Pro');
    expect(ensured.options.find((o) => o.submenuParent === '推理强度' && o.selected)?.label).toBe(
      'Pro',
    );
    expect(menuWrapper).toBeNull();
  });

  it('waits for ProseMirror + React commit before clicking an image-pre-enabled ChatGPT Send button and never false-confirms when text remains stuck in the composer', async () => {
    const dom = makeVisibleDom(
      `<!doctype html><html><body>
        <div data-app-shell-active-page="true">
          <main>
            <div id="turns"></div>
            <form>
              <div class="composer-attachments">
                <img src="blob:https://chatgpt.com/img-1" alt="screenshot.png" />
                <button type="button" aria-label="移除文件"></button>
              </div>
              <div id="prompt-textarea" contenteditable="true" role="textbox" class="ProseMirror" data-composer-markdown="">
                <p data-empty-paragraph="true"><br></p>
              </div>
              <button type="button" aria-label="发送"></button>
            </form>
          </main>
        </div>
      </body></html>`,
      'https://chatgpt.com/',
    );
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const composer = doc.getElementById('prompt-textarea')!;
    const sendBtn = doc.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
    const attachmentsBox = doc.querySelector<HTMLElement>('.composer-attachments')!;
    const turns = doc.getElementById('turns')!;

    // Simulate ChatGPT 2026 ProseMirror + React behavior:
    // 1. Send button is ALREADY enabled before write because an image is attached!
    // 2. Writing text into ProseMirror renders inline link pills (`contenteditable="false"`)
    //    and React commits `committedPromptText` asynchronously (~70ms later).
    // 3. Clicking Send BEFORE React commits would send ONLY the image and leave text behind.
    let committedPromptText = '';
    const submittedPayloads: Array<{ text: string; hasImage: boolean }> = [];

    composer.addEventListener('paste', (ev: Event) => {
      const text = (ev as ClipboardEvent).clipboardData?.getData('text/plain') ?? '';
      if (!text) return;
      ev.preventDefault();
      // Render rich ProseMirror paragraph with an inline `contenteditable="false"` link chip
      composer.innerHTML = '';
      for (const line of text.split('\n')) {
        const p = doc.createElement('p');
        const urlMatch = line.match(/(https?:\/\/\S+)/);
        if (urlMatch) {
          const idx = line.indexOf(urlMatch[1]!);
          const before = line.slice(0, idx);
          const after = line.slice(idx + urlMatch[1]!.length);
          if (before) p.appendChild(doc.createTextNode(before));
          const linkChip = doc.createElement('a');
          linkChip.setAttribute('href', urlMatch[1]!);
          linkChip.setAttribute('contenteditable', 'false');
          linkChip.textContent = urlMatch[1]!;
          p.appendChild(linkChip);
          if (after) p.appendChild(doc.createTextNode(after));
        } else if (line.length > 0) {
          p.textContent = line;
        } else {
          p.appendChild(doc.createElement('br'));
        }
        composer.appendChild(p);
      }
      // React commits the prompt text ~70ms after the ProseMirror transaction
      setTimeout(() => {
        committedPromptText = text;
      }, 70);
    });

    sendBtn.addEventListener('click', () => {
      const hasImage = Boolean(attachmentsBox.querySelector('img'));
      submittedPayloads.push({ text: committedPromptText, hasImage });
      attachmentsBox.innerHTML = '';
      if (committedPromptText) {
        composer.innerHTML = '<p data-empty-paragraph="true"><br></p>';
        const turn = doc.createElement('div');
        turn.setAttribute('data-turn-key', 'turn-1');
        turn.innerHTML = `<div data-transcript-key="user-message-1"><div data-user-message-bubble="true"></div></div>`;
        turn.querySelector('[data-user-message-bubble="true"]')!.textContent = committedPromptText;
        turns.appendChild(turn);
      }
      dom.reconfigure({ url: 'https://chatgpt.com/c/local-chatgpt%3Atest-123' });
    });

    const driver = getPlatformDomDriver('chatgpt');
    const adapter = driver.createAdapter({ doc, win, documentId: 'cgpt-img-race-doc' });
    const prompt = [
      '你是当前用户授权本地项目「foundry」的主控编程助手。',
      '[用户需求]',
      'https://youtu.be/ZCgIDF3NBol?t=360 ，找找palantir foundry的文档，这句的依据在哪？',
    ].join('\n');

    const receipt = await adapter.send(prompt, {
      documentId: 'cgpt-img-race-doc',
      conversationKey: 'conv:new',
    });

    expect(receipt.ok).toBe(true);
    expect(submittedPayloads).toHaveLength(1);
    expect(submittedPayloads[0]).toEqual({ text: prompt, hasImage: true });
    expect((await adapter.snapshot()).draft).toBe('');
  });

  it('refuses to confirm ChatGPT route upgrade when unsent prompt text is still sitting in the composer', async () => {
    const dom = makeVisibleDom(
      `<!doctype html><html><body>
        <div data-app-shell-active-page="true">
          <main>
            <div id="turns"></div>
            <form>
              <div class="composer-attachments">
                <img src="blob:https://chatgpt.com/img-2" alt="clip.png" />
              </div>
              <div id="prompt-textarea" contenteditable="true" role="textbox" class="ProseMirror">
                <p data-empty-paragraph="true"><br></p>
              </div>
              <button type="button" aria-label="发送"></button>
            </form>
          </main>
        </div>
      </body></html>`,
      'https://chatgpt.com/',
    );
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const composer = doc.getElementById('prompt-textarea')!;
    const sendBtn = doc.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
    let clicks = 0;

    sendBtn.addEventListener('click', () => {
      clicks += 1;
      if (clicks === 1) {
        // First click transitions route to `/c/local-...` WITHOUT clearing text in composer!
        dom.reconfigure({ url: 'https://chatgpt.com/c/local-chatgpt%3Astuck-1' });
        return;
      }
      // Second click consumes and clears the composer text
      composer.innerHTML = '<p data-empty-paragraph="true"><br></p>';
    });

    const driver = getPlatformDomDriver('chatgpt');
    const adapter = driver.createAdapter({ doc, win, documentId: 'cgpt-stuck-draft-doc' });
    const prompt = '请核查 foundry 文档并定位这段截图对应的依据说明';

    const receipt = await adapter.send(prompt, {
      documentId: 'cgpt-stuck-draft-doc',
      conversationKey: 'conv:new',
    });

    expect(receipt.ok).toBe(true);
    // Must NOT falsely confirm on click 1 while text was still sitting unsent in composer
    expect(clicks).toBe(2);
    expect((await adapter.snapshot()).draft).toBe('');
  });

  it('deduplicates stacked short shimmer thinking labels like `正在思考 正在思考` on ChatGPT 2026', async () => {
    expect(collapseRepeatedStatusText('正在思考 正在思考')).toBe('正在思考');
    expect(collapseRepeatedStatusText('正在思考正在思考')).toBe('正在思考');
    expect(collapseRepeatedStatusText('正在思考 正在思考 正在思考')).toBe('正在思考');
    expect(collapseRepeatedStatusText('思考中 思考中')).toBe('思考中');
    expect(collapseRepeatedStatusText('Thinking… Thinking…')).toBe('Thinking…');
    expect(collapseRepeatedStatusText('正在分析本地项目结构')).toBe('正在分析本地项目结构');

    const dom = makeVisibleDom(
      `<!doctype html><html><body>
        <div data-app-shell-active-page="true">
          <main>
            <div data-turn-key="turn-dup-shimmer">
              <div data-talvt-turn-state="in_progress">
                <div data-turn-transcript="live">
                  <div data-transcript-key="user-message-1">
                    <div data-user-message-bubble="true">找找文档依据</div>
                  </div>
                  <div data-turn-activity-window="true" data-open="true">
                    <span data-d-component="shimmer-text">正在思考</span>
                    <span data-d-component="shimmer-text">正在思考</span>
                  </div>
                </div>
              </div>
            </div>
            <form>
              <div contenteditable="true" role="textbox" class="ProseMirror"><p data-empty-paragraph="true"><br></p></div>
              <button type="button" aria-label="停止"></button>
            </form>
          </main>
        </div>
      </body></html>`,
      'https://chatgpt.com/c/6b23ae86-1111-2222-3333-444455556666',
    );
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const driver = getPlatformDomDriver('chatgpt');
    const adapter = driver.createAdapter({ doc, win, documentId: 'cgpt-dup-thinking-doc' });
    const snap = await adapter.snapshot();

    expect(snap.generating).toBe(true);
    expect(snap.displayProse).toBe('');
    expect(snap.thinkingStatus).toBe('正在思考');
  });

  it('waits for Angular form sync before clicking an image-pre-enabled Gemini Send button', async () => {
    const dom = makeVisibleDom(
      `<!doctype html><html><body>
        <input-area-v2>
          <uploader-file-preview><img src="blob:https://gemini.google.com/img-1" /></uploader-file-preview>
          <div class="ql-editor ql-blank" contenteditable="true" role="textbox"></div>
          <button class="send-button" aria-label="Send message"></button>
        </input-area-v2>
      </body></html>`,
      'https://gemini.google.com/app',
    );
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const editor = doc.querySelector<HTMLElement>('.ql-editor')!;
    const sendBtn = doc.querySelector<HTMLButtonElement>('button.send-button')!;

    let angularPromptText = '';
    const submitted: string[] = [];

    editor.addEventListener('input', () => {
      const latest = (editor.textContent ?? '').trim();
      setTimeout(() => {
        editor.classList.remove('ql-blank');
        angularPromptText = latest;
      }, 65);
    });

    sendBtn.addEventListener('click', () => {
      submitted.push(angularPromptText);
      if (angularPromptText) {
        editor.textContent = '';
        editor.classList.add('ql-blank');
      }
    });

    const driver = getPlatformDomDriver('gemini');
    const adapter = driver.createAdapter({ doc, win, documentId: 'gemini-img-race-doc' });
    const receipt = await adapter.send('分析这张截图中的报错原因', {
      documentId: 'gemini-img-race-doc',
      conversationKey: 'conv:new',
    });

    expect(receipt.ok).toBe(true);
    expect(submitted).toEqual(['分析这张截图中的报错原因']);
  });

  it('streams ChatGPT 2026 live commentary, closed/sibling web search activity, and visible thinking-wrapped updates in real time, then commits only the clean final response', async () => {
    const dom = makeVisibleDom(
      `<!doctype html><html><body>
        <div data-app-shell-active-page="true">
          <main>
            <div id="exchanges">
              <div data-turn-key="turn-prev">
                <div data-talvt-turn-state="complete">
                  <div data-turn-transcript="live">
                    <div data-transcript-key="user-message-1"><div data-user-message-bubble="true">上一轮问题</div></div>
                    <div data-final-response="" data-chatgpt-assistant-response="">
                      <p>上一轮最终回答。</p>
                      <div data-code-block="true" data-language="gcb">
                        <div data-code-block-source="true"><code data-language="gcb">{"v":1,"type":"done","session":"s-live","request":"r3","round":3,"summary":"ok","tests":"not_run"}</code></div>
                      </div>
                    </div>
                  </div>
                  <div data-markdown-copy="exclude">
                    <button type="button" aria-label="复制"></button>
                    <button type="button" aria-label="反馈"></button>
                  </div>
                </div>
              </div>
            </div>
            <form>
              <div id="prompt-textarea" contenteditable="true" role="textbox" class="ProseMirror"><p data-empty-paragraph="true"><br></p></div>
              <button type="button" aria-label="开始语音"></button>
            </form>
          </main>
        </div>
      </body></html>`,
      'https://chatgpt.com/c/6b23ae86-9999-8888-7777-666655554444',
    );
    const doc = dom.window.document;
    const win = dom.window as unknown as Window;
    const exchanges = doc.getElementById('exchanges')!;
    const composer = doc.getElementById('prompt-textarea')!;
    const actionBtn = doc.querySelector<HTMLButtonElement>('form button')!;

    const driver = getPlatformDomDriver('chatgpt');
    const adapter = driver.createAdapter({
      doc,
      win,
      documentId: 'cgpt-live-stream-doc',
    });

    const events: Array<{ type: string; displayProse?: string; thinkingStatus?: string | null; streamingGcbBlock?: boolean }> = [];
    const unsubscribe = adapter.observe((ev) => {
      if (ev.type === 'turn_streaming' || ev.type === 'turn_completed') {
        events.push({
          type: ev.type,
          displayProse: ev.snapshot.displayProse,
          thinkingStatus: ev.snapshot.thinkingStatus,
          streamingGcbBlock: ev.snapshot.streamingGcbBlock,
        });
      }
    });

    // Simulate user sending Round 4
    composer.addEventListener('paste', (ev: Event) => {
      const txt = (ev as ClipboardEvent).clipboardData?.getData('text/plain') ?? '';
      if (!txt) return;
      ev.preventDefault();
      composer.innerHTML = `<p>${txt}</p>`;
      actionBtn.setAttribute('aria-label', '发送');
    });

    const turn4 = doc.createElement('div');
    turn4.setAttribute('data-turn-key', 'turn-4');
    actionBtn.addEventListener('click', () => {
      if (actionBtn.getAttribute('aria-label') !== '发送') return;
      composer.innerHTML = '<p data-empty-paragraph="true"><br></p>';
      actionBtn.setAttribute('aria-label', '停止');
      turn4.innerHTML = `
        <div data-talvt-turn-state="in_progress">
          <div data-turn-transcript="live">
            <div data-transcript-key="user-message-4"><div data-user-message-bubble="true">要修改权限必须切换到 main branch</div></div>
            <div data-turn-activity-window="true" data-open="true">
              <span data-d-component="shimmer-text">正在思考</span>
            </div>
          </div>
        </div>
      `;
      exchanges.appendChild(turn4);
    });

    const receipt = await adapter.send('要修改权限必须切换到 main branch', {
      documentId: 'cgpt-live-stream-doc',
      conversationKey: 'chatgpt:c:6b23ae86-9999-8888-7777-666655554444',
    });
    expect(receipt.ok).toBe(true);

    // Phase 1: Initial shimmer -> emits turn_streaming with thinkingStatus='正在思考'
    await new Promise((r) => setTimeout(r, 120));
    expect(events.some((e) => e.type === 'turn_streaming' && e.thinkingStatus === '正在思考')).toBe(true);

    // Phase 2: ChatGPT replaces shimmer with sibling commentary + closed activity search window + empty final-response shell!
    const liveTranscript = turn4.querySelector<HTMLElement>('[data-turn-transcript="live"]')!;
    liveTranscript.innerHTML = `
      <div data-transcript-key="user-message-4"><div data-user-message-bubble="true">要修改权限必须切换到 main branch</div></div>
      <div data-transcript-key="commentary-4">
        <div data-markdown-text-style="assistant-message">
          <p>关键是区分「权限修改的入口」与「权限隔离的范围」，我查一下官方是否明确规定只能在 Main 修改权限。</p>
        </div>
      </div>
      <div data-turn-activity-window="" data-open="false">
        <div>查询 Foundry 本体分支权限配置</div>
        <a href="https://www.palantir.com/docs/foundry">www.palantis.com</a>
      </div>
      <div data-final-response=""></div>
    `;
    await new Promise((r) => setTimeout(r, 140));

    const phase2Snap = await adapter.snapshot();
    expect(phase2Snap.generating).toBe(true);
    expect(phase2Snap.streamingGcbBlock).toBe(false);
    expect(phase2Snap.displayProse).toContain('关键是区分「权限修改的入口」与「权限隔离的范围」');
    expect(phase2Snap.displayProse).toContain('查询 Foundry 本体分支权限配置');
    expect(phase2Snap.displayProse).toContain('www.palantis.com');
    expect(
      events.some(
        (e) =>
          e.type === 'turn_streaming' &&
          (e.displayProse ?? '').includes('关键是区分「权限修改的入口」与「权限隔离的范围」'),
      ),
    ).toBe(true);

    // Phase 2b: Even if ChatGPT wraps visible commentary+search inside a `thinking-progress` container, live streaming still syncs!
    liveTranscript.innerHTML = `
      <div data-transcript-key="user-message-4"><div data-user-message-bubble="true">要修改权限必须切换到 main branch</div></div>
      <div data-turn-activity-window="" data-testid="thinking-activity" class="thinking-progress">
        <p>正在核对 Palantir 官方文档中的分支权限规则。</p>
        <div>读取 docs.palantir.com</div>
      </div>
    `;
    await new Promise((r) => setTimeout(r, 80));
    const phase2bSnap = await adapter.snapshot();
    expect(phase2bSnap.generating).toBe(true);
    expect(phase2bSnap.displayProse).toContain('正在核对 Palantir 官方文档中的分支权限规则。');
    expect(phase2bSnap.displayProse).toContain('读取 docs.palantir.com');

    // Phase 3: Final response streams and completes -> commits ONLY clean final response (no search chrome!)
    const stateBox = turn4.querySelector<HTMLElement>('[data-talvt-turn-state]')!;
    stateBox.setAttribute('data-talvt-turn-state', 'complete');
    liveTranscript.innerHTML = `
      <div data-transcript-key="user-message-4"><div data-user-message-bubble="true">要修改权限必须切换到 main branch</div></div>
      <div data-turn-activity-window="" data-open="false">
        <div>查询 Foundry 本体分支权限配置</div>
      </div>
      <div data-final-response="" data-chatgpt-assistant-response="">
        <p>官方结论：Branch 隔离的是模型结构，权限控制位于资源层级。</p>
        <div data-code-block="true" data-language="gcb">
          <div data-code-block-source="true"><code data-language="gcb">{"v":1,"type":"done","session":"s-live","request":"r4","round":4,"summary":"done","tests":"not_run"}</code></div>
        </div>
      </div>
    `;
    const footer = doc.createElement('div');
    footer.setAttribute('data-markdown-copy', 'exclude');
    footer.innerHTML = '<button type="button" aria-label="复制"></button><button type="button" aria-label="反馈"></button>';
    stateBox.appendChild(footer);
    actionBtn.setAttribute('aria-label', '开始语音');

    const completed = await vi.waitFor(
      () => {
        const hit = events.find((e) => e.type === 'turn_completed');
        expect(hit).toBeDefined();
        return hit!;
      },
      { timeout: 1200, interval: 20 },
    );
    expect(completed.displayProse).toBe('官方结论：Branch 隔离的是模型结构，权限控制位于资源层级。');
    expect(completed.displayProse).not.toContain('查询 Foundry 本体分支权限配置');

    unsubscribe();
  });
});
