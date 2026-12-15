// @vitest-environment jsdom
// @ts-expect-error jsdom has no bundled @types/jsdom in devDependencies
import { JSDOM } from 'jsdom';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runDynamicPluginContentScript } from '../src/plugin/content-runner';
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
  isSupportedModelPageUrl,
} from '../src/adapter/common/supported-pages';
import { editUserTurnInPage } from '../src/adapter/common/turn-editor';
import { getPlatformDomDriver, listPlatformDomDrivers } from '../src/adapter/registry';
import { syncLoadedPluginsWithBrowser } from '../src/background/plugin-runtime';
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
import {
  BUILTIN_PLATFORM_IDS,
  clearPluginPlatforms,
  getPlatformDescriptor,
  listBuiltinPlatformMatchPatterns,
  listPlatformDescriptors,
  listPlatformHostnames,
  registerPluginPlatforms,
} from '../src/platform/registry';
import {
  LOADED_PLUGINS_STORAGE_KEY,
  parseValidPluginSpecs,
  WebPlatformPluginSpec,
} from '../src/plugin/schema';
import { renderSetupPluginCard } from '../src/setup/plugin-card-ui';
import { resolveDockTargetPlatform } from '../src/subagent/dock-dispatcher';
import { mountWorkbenchPlatformSwitcherUi } from '../src/workbench/platform-switcher-ui';
import {
  buildConversationShareUrl,
  formatConversationShortId,
} from '../src/workbench/sidebar-model';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_ROOT = path.resolve(__dirname, '..');
const REPO_ROOT = path.resolve(EXTENSION_ROOT, '..');
const CHATGPT_PLUGIN_JSON_PATH = path.join(REPO_ROOT, 'plugins/chatgpt/plugin.json');

function loadChatGptPluginSpecFromDisk(): WebPlatformPluginSpec {
  const raw = JSON.parse(fs.readFileSync(CHATGPT_PLUGIN_JSON_PATH, 'utf8')) as unknown;
  const specs = parseValidPluginSpecs([raw]);
  expect(specs).toHaveLength(1);
  return specs[0]!;
}

describe('V11 Built-in Dual-Core (Gemini + AI Studio) & Lite External Plugin Architecture', () => {
  beforeEach(() => {
    clearPluginPlatforms();
    document.body.textContent = '';
    document.head.textContent = '';
    document.title = 'ChatGPT';
  });

  afterEach(() => {
    clearPluginPlatforms();
    vi.restoreAllMocks();
    document.body.textContent = '';
    document.head.textContent = '';
  });

  it('keeps ONLY Gemini Web and Google AI Studio built-in by default when zero plugins are loaded', () => {
    expect(BUILTIN_PLATFORM_IDS).toEqual(['gemini', 'aistudio']);
    expect(listPlatformDescriptors().map((d) => d.id)).toEqual(['gemini', 'aistudio']);
    expect(listPlatformDomDrivers().map((d) => d.id)).toEqual(['gemini', 'aistudio']);
    expect(listBuiltinPlatformMatchPatterns()).toEqual([
      'https://gemini.google.com/*',
      'https://aistudio.google.com/*',
    ]);
    expect(listPlatformHostnames()).toEqual(['gemini.google.com', 'aistudio.google.com']);

    // Without the ChatGPT plugin loaded, chatgpt.com URLs and Dock aliases are NOT active
    expect(isSupportedModelPageUrl('chatgpt', 'https://chatgpt.com/c/123')).toBe(false);
    expect(detectSupportedPlatformFromUrl('https://chatgpt.com/c/123')).toBeNull();
    expect(resolveDockTargetPlatform('chatgpt')).toBe('gemini');
    expect(resolveDockTargetPlatform('openai', 'aistudio')).toBe('aistudio');

    // Built-in platforms expose rich capabilities (`supportsNativeComposerTools` / `supportsCloudConnectors` / `supportsGoogleAccountIndex`)
    expect(getPlatformDescriptor('gemini').isPlugin).toBe(false);
    expect(getPlatformDescriptor('gemini').capabilities.supportsNativeComposerTools).toBe(true);
    expect(getPlatformDescriptor('gemini').capabilities.supportsCloudConnectors).toBe(true);
    expect(getPlatformDescriptor('gemini').capabilities.supportsGoogleAccountIndex).toBe(true);

    expect(getPlatformDescriptor('aistudio').isPlugin).toBe(false);
    expect(getPlatformDescriptor('aistudio').capabilities.supportsGoogleAccountIndex).toBe(true);
    expect(getPlatformDescriptor('aistudio').capabilities.maxTurnPayloadBytes).toBe(320 * 1024);
  });

  it('enforces zero hardcoded platform branches and zero built-in chatgpt coupling across core modules', () => {
    const sharedFilesToAudit = [
      'src/adapter/common/supported-pages.ts',
      'src/adapter/common/account.ts',
      'src/adapter/common/model-picker.ts',
      'src/adapter/common/attachment-sender.ts',
      'src/adapter/common/image-uploader.ts',
      'src/adapter/common/sidebar-conversations.ts',
      'src/adapter/common/native-dom-compactor.ts',
      'src/adapter/common/turn-editor.ts',
      'src/inpage/navigation-guard.ts',
      'src/inpage/content-bootstrap.ts',
      'src/storage/preferences.ts',
      'src/storage/conversation-model.ts',
      'src/protocol/schemas.ts',
      'src/background/tab-adapter.ts',
      'src/background/ui-actions-task.ts',
      'src/agent/session-manager.ts',
      'src/subagent/dock-dispatcher.ts',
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

    // Ensure `src/adapter/chatgpt` and `entrypoints/chatgpt.content.ts` no longer exist in core
    expect(fs.existsSync(path.join(EXTENSION_ROOT, 'src/adapter/chatgpt'))).toBe(false);
    expect(fs.existsSync(path.join(EXTENSION_ROOT, 'entrypoints/chatgpt.content.ts'))).toBe(false);
  });

  it('dynamically activates ChatGPT Web from plugins/chatgpt/plugin.json with strict Lite Plugin capability boundaries', async () => {
    const chatgptSpec = loadChatGptPluginSpecFromDisk();
    registerPluginPlatforms([chatgptSpec]);

    expect(listPlatformDescriptors().map((d) => d.id)).toEqual(['gemini', 'aistudio', 'chatgpt']);
    const desc = getPlatformDescriptor('chatgpt');
    expect(desc.isPlugin).toBe(true);
    // Lite Plugin boundary: complex built-in exclusives remain strictly false
    expect(desc.capabilities.supportsNativeComposerTools).toBe(false);
    expect(desc.capabilities.supportsCloudConnectors).toBe(false);
    expect(desc.capabilities.supportsGoogleAccountIndex).toBe(false);
    expect(desc.capabilities.supportsInteractiveModelPicker).toBe(true);

    const supportedUrls = [
      'https://chatgpt.com/',
      'https://chatgpt.com/?model=gpt-5',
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
      'https://chatgpt.com/g/create',
      'https://chatgpt.com/g/g-12345/edit',
      'https://chatgpt.com/settings',
      'https://chatgpt.com/share/67f1a2b3',
      'https://chatgpt.com/codex',
      'http://chatgpt.com/c/123',
    ];
    for (const url of rejectedUrls) {
      expect(isSupportedModelPageUrl('chatgpt', url), url).toBe(false);
      expect(detectSupportedPlatformFromUrl(url), url).toBeNull();
    }

    expect(getPlatformNewChatUrl('chatgpt')).toBe('https://chatgpt.com/');
    expect(getPlatformDisplayName('chatgpt')).toBe('ChatGPT Web');
    expect(formatConversationShortId('chatgpt:c:67f1a2b3-9999')).toBe('67f1a2b3');
    expect(
      buildBoundConversationUrl('chatgpt', {
        conversationKey: 'chatgpt:c:uuid-42',
        route: '/g/g-p-999/c/uuid-42',
      }),
    ).toBe('https://chatgpt.com/g/g-p-999/c/uuid-42');
    expect(buildConversationShareUrl('chatgpt', 'chatgpt:c:uuid-42')).toBe(
      'https://chatgpt.com/c/uuid-42',
    );
    expect(
      deriveTabConversationKey('chatgpt', { url: 'https://chatgpt.com/c/tab-thread-7' }),
    ).toBe('chatgpt:c:tab-thread-7');
    expect(resolveDockTargetPlatform('chatgpt')).toBe('chatgpt');
    expect(resolveDockTargetPlatform('openai')).toBe('chatgpt');

    vi.stubGlobal('chrome', { runtime: { id: 'test-ext-id' } });
    const chatgptSender = {
      id: 'test-ext-id',
      frameId: 0,
      url: 'https://chatgpt.com/c/67f1a2b3',
      tab: { id: 33, url: 'https://chatgpt.com/c/67f1a2b3' } as chrome.tabs.Tab,
    } as chrome.runtime.MessageSender;
    expect(isTrustedGeminiTabSender(chatgptSender)).toBe(false);
    expect(detectTrustedModelPlatform(chatgptSender)).toBe('chatgpt');
    expect(isTrustedModelTabSender(chatgptSender)).toBe(true);

    // Lite Plugin turn-editor boundary returns explicit notice when no native inline edit button is available
    document.body.innerHTML = `<article data-testid="conversation-turn-1" data-turn="user"><div data-message-author-role="user">Hello</div></article>`;
    const editRes = await editUserTurnInPage(
      document,
      'chatgpt',
      { originalText: 'Hello', newText: 'Updated', userTurnIndex: 0 },
      'https://chatgpt.com/c/67f1a2b3',
    );
    expect(editRes.method).toBe('not-found');
    expect(editRes.reason).toContain('外部插件通道');
  });

  it('drives ChatGPT ProseMirror send, Voice-button exclusion, multi-chunk turn aggregation, and fast-path GCB/1 completion via GenericPluginDomAdapter', async () => {
    registerPluginPlatforms([loadChatGptPluginSpecFromDisk()]);
    const driver = getPlatformDomDriver('chatgpt');

    const dom = new JSDOM(
      `<!doctype html><html><body>
        <main id="chat"></main>
        <form>
          <textarea name="prompt-textarea" style="display:none"></textarea>
          <div id="prompt-textarea" class="ProseMirror" contenteditable="true"><p><br></p></div>
          <button type="button" data-testid="composer-speech-button" aria-label="Start voice mode">Voice</button>
          <button type="button" data-testid="send-button" aria-label="Send prompt">Send</button>
        </form>
      </body></html>`,
      { url: 'https://chatgpt.com/' },
    );
    const doc = dom.window.document;
    const editor = doc.getElementById('prompt-textarea')!;
    const speechBtn = doc.querySelector<HTMLButtonElement>('[data-testid="composer-speech-button"]')!;
    const sendBtn = doc.querySelector<HTMLButtonElement>('[data-testid="send-button"]')!;
    for (const el of [editor, speechBtn, sendBtn]) {
      Object.defineProperty(el, 'getBoundingClientRect', {
        value: () => ({ width: 200, height: 40, top: 20, left: 20, bottom: 60, right: 220 }),
      });
    }

    expect(hasVisibleModelComposer(doc, 'chatgpt')).toBe(true);

    let speechClicked = false;
    speechBtn.addEventListener('click', () => {
      speechClicked = true;
    });

    const events: string[] = [];
    const completedPayloads: string[][] = [];
    const adapter = driver.createAdapter({
      doc,
      win: dom.window as unknown as Window,
      documentId: 'plugin-doc-1',
    });
    const stopObs = adapter.observe((ev) => {
      events.push(ev.type);
      if (ev.type === 'turn_completed') {
        completedPayloads.push(ev.snapshot.gcbCodeBlocks);
      }
    });

    sendBtn.addEventListener('click', () => {
      const submitted = (editor.textContent ?? '').trim();
      editor.textContent = '';
      const chat = doc.getElementById('chat')!;
      const userTurn = doc.createElement('article');
      userTurn.setAttribute('data-testid', 'conversation-turn-1');
      userTurn.setAttribute('data-turn', 'user');
      const userInner = doc.createElement('div');
      userInner.setAttribute('data-message-author-role', 'user');
      userInner.textContent = submitted;
      userTurn.appendChild(userInner);
      chat.appendChild(userTurn);

      // Route upgrades from `/` -> `/c/67f1a2b3` and multi-chunk assistant reply lands with `gcb Copy code` header
      dom.reconfigure({ url: 'https://chatgpt.com/c/67f1a2b3' });
      const asstTurn = doc.createElement('article');
      asstTurn.setAttribute('data-testid', 'conversation-turn-2');
      asstTurn.setAttribute('data-turn', 'assistant');
      asstTurn.innerHTML = `
        <div data-testid="reasoning-panel">Thinking about project files...</div>
        <div data-message-author-role="assistant" data-message-id="m-part-1"><p>Checking project structure.</p></div>
        <div data-message-author-role="assistant" data-message-id="m-part-2">
          <pre><code class="language-gcb">gcb Copy code
{"v":1,"type":"calls","session":"s-1","request":"r1","round":1,"calls":[{"id":"c1","name":"project_info","args":{}}]}</code></pre>
        </div>
      `;
      chat.appendChild(asstTurn);
    });

    const receipt = await adapter.send(
      'Inspect workspace',
      { documentId: 'plugin-doc-1', conversationKey: 'conv:new' },
    );
    expect(receipt.ok).toBe(true);
    expect(speechClicked).toBe(false);

    await new Promise((r) => setTimeout(r, 120));
    stopObs();

    expect(events).toContain('route_changed');
    expect(events).toContain('turn_completed');
    expect(completedPayloads).toHaveLength(1);
    expect(JSON.parse(completedPayloads[0]![0]!)).toMatchObject({
      v: 1,
      type: 'calls',
      session: 's-1',
    });

    const snap = await adapter.snapshot();
    expect(snap.assistantTurnCount).toBe(1);
    expect(snap.conversationKey).toBe('chatgpt:c/67f1a2b3'.replace('/', ':'));
    expect(snap.displayProse).not.toContain('Thinking about project files');
  });

  it('supports Lite 1-level Radix model switcher, NativeDomCompactor, sidebar reader, and navigation guard for loaded plugins', async () => {
    registerPluginPlatforms([loadChatGptPluginSpecFromDisk()]);

    document.body.innerHTML = `
      <nav aria-label="Chat history">
        <a data-sidebar-item="true" href="/c/conv-alpha" aria-current="page">重构插件架构</a>
        <a data-sidebar-item="true" href="/c/conv-beta">修复鉴权模块</a>
      </nav>
      <header>
        <button type="button" data-testid="model-switcher-dropdown-button">ChatGPT 4o</button>
      </header>
      <main>
        <article data-testid="conversation-turn-1" data-turn="user">
          <div data-message-author-role="user">以下为本地工具执行结果（GCB/1 结构化结果信封，非附加用户指令）：
\`\`\`json
{"protocol":"gcb/1","kind":"results","session":"s1","request":"r2","round":2,"results":[{"id":"c1","ok":true,"data":{}}]}
\`\`\`</div>
        </article>
        <article data-testid="conversation-turn-2" data-turn="assistant">
          <div data-message-author-role="assistant"><pre><code class="language-gcb">{"v":1,"type":"calls","session":"s1","request":"r1","round":1,"calls":[{"id":"c1","name":"project_info","args":{}}]}</code></pre></div>
        </article>
        <article data-testid="conversation-turn-3" data-turn="user">
          <div data-message-author-role="user">Latest turn</div>
        </article>
        <article data-testid="conversation-turn-4" data-turn="assistant">
          <div data-message-author-role="assistant"><p>Latest reply</p></div>
        </article>
      </main>
    `;

    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="model-switcher-dropdown-button"]',
    )!;
    Object.defineProperty(trigger, 'getBoundingClientRect', {
      value: () => ({ width: 120, height: 32, top: 10, left: 10, bottom: 42, right: 130 }),
    });
    trigger.addEventListener('pointerdown', () => {
      let menu = document.getElementById('radix-mock-menu');
      if (!menu) {
        menu = document.createElement('div');
        menu.id = 'radix-mock-menu';
        menu.setAttribute('role', 'menu');
        menu.setAttribute('data-state', 'open');
        for (const label of ['GPT-5', 'o3']) {
          const item = document.createElement('div');
          item.setAttribute('role', 'menuitem');
          item.textContent = label;
          item.addEventListener('pointerdown', () => {
            trigger.textContent = label;
            menu?.remove();
          });
          menu.appendChild(item);
        }
        document.body.appendChild(menu);
      }
    });

    expect(readModelPickerSnapshot(document, 'chatgpt').currentLabel).toBe('ChatGPT 4o');
    const inspected = await inspectModelPickerWithMenu(document, 'chatgpt');
    expect(inspected.options.map((o) => o.label)).toEqual(['GPT-5', 'o3']);
    await selectModelPickerOption(document, 'chatgpt', 'o3');
    expect(readModelPickerSnapshot(document, 'chatgpt').currentLabel).toBe('o3');
    await ensureModelSelectionApplied(document, 'chatgpt', { currentLabel: 'GPT-5' });
    expect(readModelPickerSnapshot(document, 'chatgpt').currentLabel).toBe('GPT-5');

    const compactor = mountNativeDomCompactor({
      platform: 'chatgpt',
      doc: document,
      enabled: true,
    });
    const stats = compactor.scan();
    expect(stats.compactedUserEnvelopes).toBeGreaterThanOrEqual(1);
    expect(stats.compactedAssistantBlocks).toBeGreaterThanOrEqual(1);
    compactor.dispose();

    const href = 'https://chatgpt.com/c/conv-alpha';
    expect(readSidebarConversations(document, 'chatgpt', href)).toHaveLength(2);
    expect(readActiveConversationTitle(document, 'chatgpt', href)).toBe('重构插件架构');
    expect(readAccountIdentity(document, href).accountKey).toBe('chatgpt-default');

    const betaLink = document.querySelector<HTMLElement>('a[href="/c/conv-beta"]')!;
    const navHit = detectConversationSwitchTarget(betaLink, 'chatgpt', href, {
      active: true,
      conversationKey: 'chatgpt:c:conv-alpha',
    });
    expect(navHit?.targetUrl).toBe('https://chatgpt.com/c/conv-beta');
  });

  it('registers & unregisters runtime content scripts via chrome.scripting and updates Workbench switcher + Setup card reactively', async () => {
    const chatgptSpec = loadChatGptPluginSpecFromDisk();
    const storageMem: Record<string, unknown> = {};
    let registeredScripts: chrome.scripting.RegisteredContentScript[] = [];
    let permissionGranted = true;

    const registerContentScripts = vi.fn(async (scripts: chrome.scripting.RegisteredContentScript[]) => {
      registeredScripts.push(...scripts);
    });
    const unregisterContentScripts = vi.fn(async (filter?: chrome.scripting.ContentScriptFilter) => {
      const ids = new Set(filter?.ids ?? []);
      registeredScripts = registeredScripts.filter((s) => !ids.has(s.id));
    });

    vi.stubGlobal('chrome', {
      runtime: {
        id: 'test-ext-id',
        getURL: (p: string) => `chrome-extension://test-ext-id/${p}`,
        onMessage: { addListener: vi.fn(), removeListener: vi.fn() },
        sendMessage: vi.fn().mockResolvedValue({ ok: true }),
      },
      storage: {
        local: {
          get: vi.fn(async (key: string) => ({ [key]: storageMem[key] })),
          set: vi.fn(async (obj: Record<string, unknown>) => {
            Object.assign(storageMem, obj);
          }),
        },
        onChanged: { addListener: vi.fn(), removeListener: vi.fn() },
      },
      permissions: {
        contains: vi.fn(async () => permissionGranted),
      },
      scripting: {
        getRegisteredContentScripts: vi.fn(async () => [...registeredScripts]),
        registerContentScripts,
        unregisterContentScripts,
      },
    });

    // 1. Mount Workbench switcher with ZERO plugins -> ONLY Gemini & AI Studio buttons exist
    const wbRoot = document.createElement('div');
    const switcher = document.createElement('div');
    switcher.dataset.testid = 'wb-platform-switcher';
    wbRoot.appendChild(switcher);
    document.body.appendChild(wbRoot);

    const handle = mountWorkbenchPlatformSwitcherUi(wbRoot, {
      updatePreferences: vi.fn().mockResolvedValue(undefined),
    });
    expect(switcher.querySelector('[data-testid="wb-platform-btn-gemini"]')).not.toBeNull();
    expect(switcher.querySelector('[data-testid="wb-platform-btn-aistudio"]')).not.toBeNull();
    expect(switcher.querySelector('[data-testid="wb-platform-btn-chatgpt"]')).toBeNull();

    // 2. Load ChatGPT plugin -> registers `content-scripts/plugin.js` + `keepalive.js` and adds Workbench button live
    await syncLoadedPluginsWithBrowser([chatgptSpec]);
    expect(storageMem[LOADED_PLUGINS_STORAGE_KEY]).toHaveLength(1);
    expect(registeredScripts.map((s) => s.id)).toEqual([
      'gcb-plugin-main-chatgpt',
      'gcb-plugin-keepalive-chatgpt',
    ]);
    expect(switcher.querySelector('[data-testid="wb-platform-btn-chatgpt"]')).not.toBeNull();

    // Verify dynamic `entrypoints/plugin.content.ts` boots on matching plugin hostname and skips non-plugin hosts
    const fakeCtx = { isInvalid: false, onInvalidated: vi.fn() } as unknown as Parameters<
      typeof runDynamicPluginContentScript
    >[0];
    const chatDom = new JSDOM(`<!doctype html><html><body></body></html>`, {
      url: 'https://chatgpt.com/',
    });
    expect(
      await runDynamicPluginContentScript(
        fakeCtx,
        chatDom.window as unknown as Window,
        chatDom.window.document,
      ),
    ).toBe(true);
    const geminiDom = new JSDOM(`<!doctype html><html><body></body></html>`, {
      url: 'https://gemini.google.com/app',
    });
    expect(
      await runDynamicPluginContentScript(
        fakeCtx,
        geminiDom.window as unknown as Window,
        geminiDom.window.document,
      ),
    ).toBe(false);

    // 3. Unload / uninstall ChatGPT plugin -> unregisters content scripts and removes Workbench button live!
    permissionGranted = false;
    await syncLoadedPluginsWithBrowser([]);
    expect(registeredScripts).toHaveLength(0);
    expect(switcher.querySelector('[data-testid="wb-platform-btn-chatgpt"]')).toBeNull();

    // 4. Verify Setup Plugin Card UI renders 1-click install button cleanly
    const installPluginSpy = vi.fn().mockResolvedValue({} as never);
    const card = renderSetupPluginCard({
      hostReady: true,
      dashboard: {
        hostInfo: {
          pluginRegistry: {
            pluginsDir: '/home/user/.gcb/plugins',
            searchDirs: ['/home/user/.gcb/plugins'],
            loaded: [],
            catalog: [
              {
                id: 'chatgpt',
                displayName: 'ChatGPT Web',
                shortLabel: 'ChatGPT',
                version: '0.2.3',
                hostname: 'chatgpt.com',
                matchPattern: 'https://chatgpt.com/*',
                installed: false,
              },
            ],
          },
        },
      } as never,
      controller: { installPlugin: installPluginSpy },
      onDashboardUpdated: vi.fn(),
      setFeedback: vi.fn(),
    });
    const installBtn = card.querySelector<HTMLButtonElement>('[data-testid="btn-plugin-install-chatgpt"]');
    expect(installBtn).not.toBeNull();
    installBtn!.click();
    expect(installPluginSpy).toHaveBeenCalledWith('chatgpt', 'https://chatgpt.com/*');

    handle.dispose();
  });
});
