import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, type Page, test } from '@playwright/test';
import esbuild from 'esbuild';

const extension = resolve(__dirname, '../../extension');

async function browserScript(contents: string) {
  const result = await esbuild.build({
    stdin: { contents, resolveDir: extension, loader: 'ts' },
    bundle: true, write: false, format: 'iife', platform: 'browser', target: 'es2022',
  });
  return result.outputFiles[0]!.text;
}

async function sendFirstTask(page: Page, editorMode: 'react' | 'native') {
  const task = '排查首页首次发送失败的问题。\n保留这行独立的验收要求。';
  const workbench = await browserScript(`
    import { mountWorkbenchApp } from './entrypoints/workbench/ui.ts';
    import { buildInitialTaskPrompt } from './src/protocol/prompt.ts';

    (async () => {
      const { snapshot } = await parent.command({ cmd: 'snapshot' });
      const { conversationKey, documentId } = snapshot;
      const ui = mountWorkbenchApp(document.getElementById('workbench-app'), {
        async startTask(userTask) {
          const text = buildInitialTaskPrompt({
            session: 's-home', request: 'r1', round: 1, projectName: 'demo', os: 'windows',
            mode: 'edit', userTask,
          });
          const result = await parent.command({ cmd: 'send', text, expected: { conversationKey, documentId } });
          document.body.dataset.receipt = JSON.stringify(result.receipt ?? result);
        },
      }, { embedded: true });
      ui.updateState({
        hostConnected: true, hostError: null, hostInfo: null, checkpoint: null,
        workspaces: [{ workspaceId: 'ws', name: 'demo', displayHint: 'demo', allowSendToGemini: true }],
        preferences: { mode: 'edit', autoSend: true, selectedWorkspaceId: 'ws', agentAllowedCommands: [] },
        activeTabGemini: { tabId: 1, conversationKey, documentId, generating: false, hasDraft: false },
      });
    })();
  `);

  await page.context().route('**/*', route => route.abort());
  await page.route('https://gemini.google.com/workbench.html**', route => route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><style>${readFileSync(resolve(extension, 'entrypoints/workbench/style.css'), 'utf8')}</style>
      <div id="workbench-app"></div><script src="/workbench.js"></script>`,
  }));
  await page.route('https://gemini.google.com/workbench.js', route =>
    route.fulfill({ contentType: 'text/javascript', body: workbench }));
  await page.route('https://gemini.google.com/app', route => route.fulfill({
    contentType: 'text/html',
    body: `<!doctype html><main>
      <div data-testid="prompt-input" contenteditable="true" style="white-space:pre-wrap;min-height:32px"></div>
      <button aria-label="Send message">Send</button>
    </main>`,
  }));
  await page.goto('https://gemini.google.com/app');
  await page.evaluate(mode => {
    const editor = document.querySelector<HTMLElement>('[data-testid="prompt-input"]')!;
    document.querySelector('button')!.addEventListener('click', () => {
      document.body.dataset.sendClicks = String(Number(document.body.dataset.sendClicks ?? '0') + 1);
      const query = document.createElement('user-query');
      query.textContent = editor.innerText;
      document.body.append(query);
      editor.replaceChildren();
    });
    if (mode === 'native') {
      editor.addEventListener('input', event => {
        if (event.isTrusted) editor.dataset.nativeInput = 'true';
      });
      return;
    }

    const exec = document.execCommand.bind(document);
    let replayed = false;
    document.execCommand = (cmd, showUI, value) => {
      if (cmd !== 'insertText' || !value?.includes('\n') || document.activeElement !== editor) {
        return exec(cmd, showUI, value);
      }
      editor.textContent = value;
      // The React editor initially reports the right value, then replays the insertion.
      if (!replayed) {
        replayed = true;
        queueMicrotask(() => { editor.textContent = value + value; });
      }
      return true;
    };
    editor.addEventListener('paste', event => {
      const text = event.clipboardData?.getData('text/plain');
      if (!text) return;
      event.preventDefault();
      editor.textContent = text;
      editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste' }));
    });
  }, editorMode);

  // Route the split workbench's actions to the real content listener without a native host.
  await page.addScriptTag({ content: `
    let listener;
    window.chrome ??= {};
    window.chrome.runtime = {
      id: 'offline', getURL: path => new URL(path, location.href).href, async sendMessage() {},
      onMessage: { addListener(fn) { listener = fn; }, removeListener() {} },
    };
    window.command = payload => new Promise(resolve =>
      listener({ channel: 'gcb:content-cmd', ...payload }, { id: chrome.runtime.id }, resolve));
  ` });
  // CI runs against source. A packaged content-scripts/page.js can also be tested in isolation.
  const script = process.env.GCB_E2E_CONTENT_SCRIPT;
  await page.addScriptTag(script ? { path: resolve(extension, script) } : {
    content: await browserScript(`
      import { bootstrapPlatformContentScript } from './src/inpage/content-bootstrap.ts';
      bootstrapPlatformContentScript({}, { platform: 'gemini' });
    `),
  });
  await page.evaluate("window.command({ cmd: 'setWorkbenchMode', mode: 'split', persist: false })");
  const frame = page.getByTestId('gcb-inpage-iframe').contentFrame();
  await frame.getByTestId('wb-composer-input').fill(task);
  await frame.getByTestId('wb-composer-submit').click();
  const receipt = await frame.locator('body[data-receipt]').getAttribute('data-receipt');
  expect(JSON.parse(receipt!), receipt!).toMatchObject({ ok: true });
  if (editorMode === 'native') {
    await expect(page.getByTestId('prompt-input')).toHaveAttribute('data-native-input', 'true');
  }
  const queries = page.locator('user-query');
  await expect(queries).toHaveCount(1);
  await expect(page.locator('body')).toHaveAttribute('data-send-clicks', '1');
  const sent = (await queries.textContent())!;
  expect(sent.match(/\[本轮标识\].*/g)).toEqual(['[本轮标识] v=1 | session="s-home" | request="r1" | round=1']);
  expect(sent.split('[用户需求]\n').slice(1)).toEqual([task]);
  expect(sent.split(task)).toHaveLength(2);
}

test('sends the first multiline workbench task exactly once on the Gemini home page', async ({ page }) => {
  await sendFirstTask(page, 'react');
});

test('sends the first multiline workbench task with native Chromium editing when paste is ignored', async ({ page }) => {
  await sendFirstTask(page, 'native');
});
