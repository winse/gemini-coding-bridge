import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readComposerInputText } from '../src/adapter/common/payload';
import { sendMessageToGemini } from '../src/adapter/gemini/sender';
import { buildInitialTaskPrompt } from '../src/protocol/prompt';

const prompt = buildInitialTaskPrompt({
  projectName: 'FlowStudio', os: 'windows', session: 's-home', request: 'r1', round: 1,
  userTask: '只验收《静夜思》第 02 镜\nMoonlight like frost. ' + '斜照青砖。'.repeat(150),
  enableFlowTools: true,
});

function home() {
  document.body.innerHTML = '<main><div data-testid="prompt-input" contenteditable="true" role="textbox" aria-label="Ask Gemini" tabindex="0"></div><button aria-label="Send message">Send</button></main>';
  const input = document.querySelector<HTMLElement>('[data-testid="prompt-input"]')!;
  const button = document.querySelector('button')!;
  const received: string[] = [];
  button.onclick = () => {
    received.push(readComposerInputText(input));
    input.replaceChildren();
  };
  const send = async (replaceDraft = false) => {
    const pending = sendMessageToGemini(document, prompt,
      { documentId: 'doc', conversationKey: 'conv:new' },
      { documentId: 'doc', getHref: () => 'https://gemini.google.com/app',
        replaceDraft, pollIntervalMs: 15, sendWaitTimeoutMs: 800 });
    await vi.advanceTimersByTimeAsync(2000);
    return pending;
  };
  return { input, button, received, send };
}

const oldExec = Object.getOwnPropertyDescriptor(document, 'execCommand');

describe('Gemini home controlled editor', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    if (oldExec) Object.defineProperty(document, 'execCommand', oldExec);
    else Reflect.deleteProperty(document, 'execCommand');
    document.body.replaceChildren();
  });

  it.each([0, 35, 380])('does not echo a native write committed after %i ms', async (lag) => {
    const { input, received, send } = home();
    const extraInput = vi.fn();
    input.addEventListener('input', extraInput);
    const commands: string[] = [];
    document.execCommand = (command, _ui, value) => {
      commands.push(command);
      if (command === 'insertText') {
        const commit = () => input.append(value!);
        if (lag) setTimeout(commit, lag);
        else queueMicrotask(commit);
      }
      return true;
    };
    const result = await send();
    expect(result.error).toBeUndefined();
    expect(commands).toEqual(['insertText']);
    expect(extraInput).not.toHaveBeenCalled();
    expect(received).toEqual([prompt]);
  });

  it('lets one handled paste settle before sending', async () => {
    const { input, button, received, send } = home();
    button.disabled = true;
    const pastes: string[] = [];
    vi.stubGlobal('DataTransfer', class {
      text = '';
      setData(_type: string, value: string) { this.text = value; }
      getData(type: string) { return type === 'text/plain' ? this.text : ''; }
    });
    vi.stubGlobal('ClipboardEvent', class extends Event {
      clipboardData: DataTransfer | null;
      constructor(name: string, init: ClipboardEventInit) {
        super(name, init);
        this.clipboardData = init.clipboardData ?? null;
      }
    });
    input.addEventListener('paste', (event) => {
      event.preventDefault();
      expect(document.getSelection()?.toString()).toBe(input.textContent);
      const text = event.clipboardData!.getData('text/plain');
      pastes.push(text);
      setTimeout(() => { input.textContent = text; }, 80);
      setTimeout(() => { button.disabled = false; }, 520);
    });
    document.execCommand = vi.fn(() => false);
    expect((await send()).ok).toBe(true);
    expect(pastes).toEqual([prompt]);
    expect(document.execCommand).not.toHaveBeenCalled();
    expect(received).toEqual([prompt]);
  });

  it('falls back when Gemini acknowledges paste without committing the draft', async () => {
    const { input, received, send } = home();
    vi.stubGlobal('DataTransfer', class {
      text = '';
      setData(_type: string, value: string) { this.text = value; }
      getData(type: string) { return type === 'text/plain' ? this.text : ''; }
    });
    vi.stubGlobal('ClipboardEvent', class extends Event {
      clipboardData: DataTransfer | null;
      constructor(name: string, init: ClipboardEventInit) {
        super(name, init);
        this.clipboardData = init.clipboardData ?? null;
      }
    });
    input.addEventListener('paste', (event) => {
      event.preventDefault();
      // The real controlled composer can acknowledge paste while dropping the
      // untrusted event. The sender must still reach its native fallback.
    });
    const insert = vi.fn((_command: string, _ui: boolean, value?: string | null) => {
      if (value) input.textContent = value;
      return true;
    });
    document.execCommand = insert;

    expect((await send()).ok).toBe(true);
    expect(insert).toHaveBeenCalledWith('insertText', false, prompt);
    expect(received).toEqual([prompt]);
  });

  it('keeps a new draft intact even when the user initially authorized replacement', async () => {
    const { input, received, send } = home();
    input.textContent = '已授权替换';
    document.execCommand = (cmd, _ui, value) => {
      if (cmd === 'insertText') {
        input.textContent = value!;
        setTimeout(() => { input.textContent = prompt + '\n我的新内容'; }, 20);
      }
      return true;
    };
    const result = await send(true);
    expect(result.error?.code).toBe('USER_REJECTED');
    expect(input.textContent).toBe(prompt + '\n我的新内容');
    expect(received).toEqual([]);
  });

  it('never rewrites an already populated draft while the send button is slow', async () => {
    const { input, button, received, send } = home();
    input.textContent = prompt;
    button.disabled = true;
    document.execCommand = vi.fn(() => false);
    setTimeout(() => { button.disabled = false; }, 460);
    expect((await send(true)).ok).toBe(true);
    expect(document.execCommand).not.toHaveBeenCalled();
    expect(received).toEqual([prompt]);
  });

  it('replaces an old home draft after the controlled editor replays it', async () => {
    const { input, received, send } = home();
    const oldDraft = '上一轮未发送的草稿';
    input.textContent = oldDraft;
    let insertCount = 0;
    document.execCommand = vi.fn((command, _ui, value) => {
      if (command === 'delete') {
        input.replaceChildren();
      }
      if (command === 'insertText') {
        insertCount += 1;
        input.textContent = value!;
        if (insertCount === 1) {
          setTimeout(() => { input.textContent = oldDraft; }, 80);
        }
      }
      return true;
    });

    const result = await send(true);
    expect(result.ok).toBe(true);
    expect(insertCount).toBeGreaterThanOrEqual(2);
    expect(received).toEqual([prompt]);
  });

  it('uses the controlled home paste path when replacing a draft that replays after generic writes', async () => {
    const { input, received, send } = home();
    const oldDraft = '上一轮未发送的草稿';
    input.textContent = oldDraft;
    const pastes: string[] = [];
    vi.stubGlobal('DataTransfer', class {
      text = '';
      setData(_type: string, value: string) { this.text = value; }
      getData(type: string) { return type === 'text/plain' ? this.text : ''; }
    });
    vi.stubGlobal('ClipboardEvent', class extends Event {
      clipboardData: DataTransfer | null;
      constructor(name: string, init: ClipboardEventInit) {
        super(name, init);
        this.clipboardData = init.clipboardData ?? null;
      }
    });
    input.addEventListener('paste', (event) => {
      event.preventDefault();
      pastes.push(event.clipboardData!.getData('text/plain'));
      setTimeout(() => { input.textContent = prompt; }, 80);
    });
    document.execCommand = vi.fn((command, _ui, value) => {
      if (command === 'delete') input.replaceChildren();
      if (command === 'insertText') {
        // Generic DOM insertion is only a transient write in the real controlled editor.
        input.textContent = value!;
        setTimeout(() => { input.textContent = oldDraft; }, 50);
      }
      return true;
    });

    const result = await send(true);
    expect(result.ok).toBe(true);
    expect(pastes).toEqual([prompt]);
    expect(received).toEqual([prompt]);
  });

  it('falls back to insertText after a replacement paste is ignored', async () => {
    const { input, received, send } = home();
    input.textContent = '上一轮未发送的草稿';
    vi.stubGlobal('DataTransfer', class {
      text = '';
      setData(_type: string, value: string) { this.text = value; }
      getData(type: string) { return type === 'text/plain' ? this.text : ''; }
    });
    vi.stubGlobal('ClipboardEvent', class extends Event {
      clipboardData: DataTransfer | null;
      constructor(name: string, init: ClipboardEventInit) {
        super(name, init);
        this.clipboardData = init.clipboardData ?? null;
      }
    });
    const commands: string[] = [];
    document.execCommand = vi.fn((command, _ui, value) => {
      commands.push(command);
      if (command === 'delete') input.replaceChildren();
      if (command === 'insertText') input.textContent = value!;
      return true;
    });

    expect((await send(true)).ok).toBe(true);
    expect(commands).toContain('insertText');
    expect(received).toEqual([prompt]);
  });

  it('does not send or retry an insertion that never lands', async () => {
    const { input, received, send } = home();
    const enter = vi.fn();
    input.addEventListener('keydown', enter);
    document.execCommand = vi.fn(() => true);
    expect((await send()).error?.code).toBe('SEND_NOT_DISPATCHED');
    expect(document.execCommand).toHaveBeenCalledTimes(1);
    expect(received).toEqual([]);
    expect(enter).not.toHaveBeenCalled();
  });

  it('waits through a late controlled-editor replay before clicking send', async () => {
    const { input, received, send } = home();
    document.execCommand = vi.fn((_command, _ui, value) => {
      input.textContent = value!;
      setTimeout(() => { input.textContent = value! + value!; }, 120);
      return true;
    });
    expect(['USER_REJECTED', 'SEND_NOT_DISPATCHED']).toContain((await send()).error?.code);
    expect(document.execCommand).toHaveBeenCalledTimes(1);
    expect(received).toEqual([]);
  });

  it('rejects a second copy with an extra user edit without deleting or submitting it', async () => {
    const { input, received, send } = home();
    const modified = prompt + prompt + ' 手动补充';
    document.execCommand = vi.fn(() => {
      queueMicrotask(() => { input.textContent = modified; });
      return true;
    });
    expect((await send()).error?.code).toBe('USER_REJECTED');
    expect(document.execCommand).toHaveBeenCalledTimes(1);
    expect(input.textContent).toBe(modified);
    expect(received).toEqual([]);
  });

  it('detects hard composer truncation, clears the truncated fragment, and reports COMPOSER_TRUNCATED instead of USER_REJECTED', async () => {
    const { input, received, send } = home();
    const cap = 420;
    expect(prompt.length).toBeGreaterThan(cap);
    document.execCommand = vi.fn((command, _ui, value) => {
      if (command === 'delete') input.replaceChildren();
      if (command === 'insertText' && value) {
        input.textContent = value.slice(0, cap);
      }
      return true;
    });

    const result = await send();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('COMPOSER_TRUNCATED');
    expect(result.composerMaxChars).toBe(cap);
    expect(readComposerInputText(input)).toBe('');
    expect(received).toEqual([]);
  });

  it('recovers via insertText when synthetic paste truncates the prompt on the home composer', async () => {
    const { input, received, send } = home();
    const cap = 420;
    vi.stubGlobal('DataTransfer', class {
      text = '';
      setData(_type: string, value: string) { this.text = value; }
      getData(type: string) { return type === 'text/plain' ? this.text : ''; }
    });
    vi.stubGlobal('ClipboardEvent', class extends Event {
      clipboardData: DataTransfer | null;
      constructor(name: string, init: ClipboardEventInit) {
        super(name, init);
        this.clipboardData = init.clipboardData ?? null;
      }
    });
    input.addEventListener('paste', (event) => {
      event.preventDefault();
      input.textContent = event.clipboardData!.getData('text/plain').slice(0, cap);
    });
    document.execCommand = vi.fn((command, _ui, value) => {
      if (command === 'delete') input.replaceChildren();
      if (command === 'insertText' && value) input.textContent = value;
      return true;
    });

    const result = await send();
    expect(result.ok).toBe(true);
    expect(received).toEqual([prompt]);
  });

  it('reports COMPOSER_TRUNCATED even when confirm-send replaces an already-truncated draft', async () => {
    const { input, received, send } = home();
    const cap = 420;
    input.textContent = prompt.slice(0, cap);
    document.execCommand = vi.fn((command, _ui, value) => {
      if (command === 'delete') input.replaceChildren();
      if (command === 'insertText' && value) {
        input.textContent = value.slice(0, cap);
      }
      return true;
    });

    const result = await send(true);
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('COMPOSER_TRUNCATED');
    expect(result.composerMaxChars).toBe(cap);
    expect(received).toEqual([]);
  });

  it('never misreports focus failure on an empty home composer as USER_REJECTED', async () => {
    const { input, received, send } = home();
    input.focus = vi.fn(); // focus fails to move activeElement to input
    document.execCommand = vi.fn(() => true);

    const result = await send();
    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe('SEND_NOT_DISPATCHED');
    expect(received).toEqual([]);
  });
});
