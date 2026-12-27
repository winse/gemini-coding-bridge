import { afterEach, describe, expect, it, vi } from 'vitest';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';
import { isButtonInteractable } from '../src/adapter/common/dom';
import { clearComposer, populateComposer, readComposerInputText } from '../src/adapter/common/payload';
import { sendMessageToGemini } from '../src/adapter/gemini/sender';
import {
  acquireHostComposerSendLock,
  isHostComposerSendLocked,
} from '../src/inpage/composer-send-lock';
import {
  createHostFocusGuard,
  GCB_HOST_FOCUS_CHANNEL,
  GCB_HOST_SEND_STATE_MESSAGE_TYPE,
  GCB_RESTORE_FOCUS_MESSAGE_TYPE,
  registerHostFocusGuard,
  runWithTemporaryHostFocus,
  unregisterHostFocusGuard,
} from '../src/inpage/focus-guard';
import { mountInPageWorkbenchHost } from '../src/inpage/workbench-host';
import { BridgeDashboardState } from '../src/runtime-messages';
import { TaskCheckpoint } from '../src/storage/indexeddb';
import { mountWorkbenchComposerImages } from '../src/workbench/composer-images';

function makeStubController(overrides: Partial<WorkbenchController> = {}): WorkbenchController {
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
    ...overrides,
  };
}

function makeDashboardState(cp: TaskCheckpoint | null = null): BridgeDashboardState {
  return {
    hostConnected: true,
    hostError: null,
    hostInfo: null,
    workspaces: [
      {
        workspaceId: 'ws-1',
        name: 'demo',
        displayHint: 'E:\\demo',
        allowSendToGemini: true,
        lastUsedAtMs: Date.now(),
      },
    ],
    preferences: {
      mode: 'agent',
      autoSend: true,
      selectedWorkspaceId: 'ws-1',
      agentAllowedCommands: [],
    },
    activeTabGemini: {
      tabId: 1,
      platform: 'gemini',
      conversationKey: 'conv:send-lock',
      documentId: 'doc-1',
      generating: false,
      hasDraft: false,
      boundToCurrentTab: true,
    },
    checkpoint: cp,
  };
}

function makeCheckpoint(overrides: Partial<TaskCheckpoint> = {}): TaskCheckpoint {
  return {
    sessionId: 's-lock-1',
    projectName: 'demo',
    os: 'windows',
    platform: 'gemini',
    binding: {
      tabId: 1,
      documentId: 'doc-1',
      conversationKey: 'conv:send-lock',
      route: '/app/send-lock',
      workspaceId: 'ws-1',
    },
    mode: 'agent',
    autoSend: true,
    state: 'SEND_RESULT',
    round: 2,
    maxRounds: 30,
    requestId: 'r2',
    pendingOutboundText: '```gcb-results\n{"v":1,"type":"results"}\n```',
    pendingNextRequestId: 'r3',
    pendingNextRound: 3,
    sendingOutbound: true,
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
    updatedAtMs: Date.now(),
    ...overrides,
  };
}

function mountFakeHost() {
  const host = mountInPageWorkbenchHost({
    platform: 'gemini',
    resolveIframeUrl: () => 'chrome-extension://test-ext/workbench.html?embedded=1',
  });
  host.setMode('split');
  const hostEl = document.getElementById('gcb-inpage-workbench-host')!;
  const iframe = hostEl.shadowRoot!.querySelector<HTMLIFrameElement>(
    '[data-testid="gcb-inpage-iframe"]',
  )!;
  const postedMessages: Array<{ data: unknown; origin: string }> = [];
  const frameFocusSpy = vi.fn();
  Object.defineProperty(iframe, 'contentWindow', {
    configurable: true,
    value: {
      focus: frameFocusSpy,
      postMessage: (data: unknown, origin: string) => {
        postedMessages.push({ data, origin });
      },
    },
  });
  return { host, hostEl, iframe, postedMessages, frameFocusSpy };
}

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
  document.head.innerHTML = '';
  localStorage.clear();
  sessionStorage.clear();
});

describe('Bounce-free send focus guard, left composer lock, and workbench send-moment input lock', () => {
  it('deferRestoreUntilComplete eliminates mid-send focus ping-pong and restores workbench focus once on exit', async () => {
    const { host, iframe, postedMessages } = mountFakeHost();
    const restoreSpy = vi.fn((reason: string) => host.restoreWorkbenchFocus(reason));
    const guard = createHostFocusGuard({
      doc: document,
      cooldownMs: 300,
      isTrustedEvent: (ev) =>
        ev.isTrusted || Boolean((ev as { __testTrusted?: boolean }).__testTrusted),
      target: {
        isWorkbenchFocused: () => host.hasWorkbenchFocus(),
        isWorkbenchOccludingPage: () => host.getMode() === 'full',
        restoreWorkbenchFocus: restoreSpy,
        isInsideWorkbenchHost: (node) => host.isInsideHost(node),
      },
    });
    registerHostFocusGuard(document, guard);

    const area = document.createElement('input-area-v2');
    const rich = document.createElement('rich-textarea');
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    editor.setAttribute('role', 'textbox');
    editor.textContent = 'old draft';
    rich.appendChild(editor);
    const sendBtn = document.createElement('button');
    sendBtn.className = 'send-button';
    sendBtn.setAttribute('aria-label', 'Send message');
    area.append(rich, sendBtn);
    document.body.appendChild(area);

    iframe.focus();
    expect(host.hasWorkbenchFocus()).toBe(true);

    await guard.run(
      'send',
      async () => {
        clearComposer(document, editor);
        populateComposer(document, editor, 'payload one');
        runWithTemporaryHostFocus(document, () => {
          sendBtn.focus();
        });
        // Even an unguarded host SPA focusin mid-send must NOT bounce focus back to workbench
        editor.focus();
        expect(restoreSpy).toHaveBeenCalledTimes(0);
      },
      { deferRestoreUntilComplete: true },
    );

    // Restored ONCE when the send transaction completed
    expect(restoreSpy).toHaveBeenCalledTimes(1);
    expect(host.hasWorkbenchFocus()).toBe(true);
    expect(
      postedMessages.filter(
        (m) =>
          (m.data as { channel?: string; type?: string }).channel === GCB_HOST_FOCUS_CHANNEL &&
          (m.data as { type?: string }).type === GCB_RESTORE_FOCUS_MESSAGE_TYPE,
      ),
    ).toHaveLength(1);

    // Post-send cooldown still protects against async SPA refocus
    editor.focus();
    expect(host.hasWorkbenchFocus()).toBe(true);
    expect(restoreSpy).toHaveBeenCalledTimes(2);

    unregisterHostFocusGuard(document, guard);
    guard.dispose();
    host.dispose();
  });

  it('acquireHostComposerSendLock blocks trusted clicks and typing on left composer while keeping programmatic send & button interactability working', async () => {
    const { host, iframe, guardHostCleanup } = (() => {
      const h = mountFakeHost();
      return { ...h, guardHostCleanup: () => h.host.dispose() };
    })();

    const guard = createHostFocusGuard({
      doc: document,
      cooldownMs: 300,
      isTrustedEvent: (ev) =>
        ev.isTrusted || Boolean((ev as { __testTrusted?: boolean }).__testTrusted),
      target: {
        isWorkbenchFocused: () => host.hasWorkbenchFocus(),
        isWorkbenchOccludingPage: () => host.getMode() === 'full',
        restoreWorkbenchFocus: (reason) => host.restoreWorkbenchFocus(reason),
        isInsideWorkbenchHost: (node) => host.isInsideHost(node),
      },
    });
    registerHostFocusGuard(document, guard);

    document.body.innerHTML = `
      <main>
        <div id="outside-chat">Assistant message</div>
        <input-area-v2 id="composer-area">
          <rich-textarea>
            <div id="ql" class="ql-editor" contenteditable="true" role="textbox"></div>
          </rich-textarea>
          <button id="send-btn" class="send-button" aria-label="Send message">Send</button>
        </input-area-v2>
      </main>
    `;
    const area = document.getElementById('composer-area')!;
    const editor = document.getElementById('ql')!;
    const sendBtn = document.getElementById('send-btn') as HTMLButtonElement;
    const outside = document.getElementById('outside-chat')!;

    let editorKeydowns = 0;
    let sendBtnClicks = 0;
    let outsideClicks = 0;
    editor.addEventListener('keydown', () => {
      editorKeydowns += 1;
    });
    sendBtn.addEventListener('click', () => {
      sendBtnClicks += 1;
    });
    outside.addEventListener('click', () => {
      outsideClicks += 1;
    });

    iframe.focus();
    const isTrustedTest = (ev: Event) =>
      ev.isTrusted || Boolean((ev as { __testTrusted?: boolean }).__testTrusted);

    await guard.run(
      'send',
      async () => {
        const release = acquireHostComposerSendLock(document, {
          isTrustedEvent: isTrustedTest,
        });
        try {
          expect(isHostComposerSendLocked(document)).toBe(true);
          expect(area.getAttribute('data-gcb-send-locked')).toBe('1');
          // Button must stay programmatically interactable (no pointer-events: none)
          expect(isButtonInteractable(sendBtn)).toBe(true);

          // Trusted user click on left composer is blocked AND does NOT cause focusGuard to yield
          const trustedClick = new MouseEvent('click', { bubbles: true, cancelable: true }) as MouseEvent & {
            __testTrusted?: boolean;
          };
          trustedClick.__testTrusted = true;
          sendBtn.dispatchEvent(trustedClick);
          expect(trustedClick.defaultPrevented).toBe(true);
          expect(sendBtnClicks).toBe(0);

          const trustedPointer = new Event('pointerdown', { bubbles: true, cancelable: true }) as Event & {
            __testTrusted?: boolean;
          };
          trustedPointer.__testTrusted = true;
          editor.dispatchEvent(trustedPointer);
          expect(trustedPointer.defaultPrevented).toBe(true);
          expect(guard.isProtecting()).toBe(true);

          // Trusted user keydown on left composer is blocked
          const trustedKey = new KeyboardEvent('keydown', {
            key: 'a',
            bubbles: true,
            cancelable: true,
          }) as KeyboardEvent & { __testTrusted?: boolean };
          trustedKey.__testTrusted = true;
          editor.dispatchEvent(trustedKey);
          expect(trustedKey.defaultPrevented).toBe(true);
          expect(editorKeydowns).toBe(0);

          // Programmatic (untrusted) click and keydown still work
          sendBtn.click();
          expect(sendBtnClicks).toBe(1);
          editor.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
          expect(editorKeydowns).toBe(1);

          // Unrelated host chat area clicks are still allowed
          const outsideClick = new MouseEvent('click', { bubbles: true, cancelable: true }) as MouseEvent & {
            __testTrusted?: boolean;
          };
          outsideClick.__testTrusted = true;
          outside.dispatchEvent(outsideClick);
          expect(outsideClick.defaultPrevented).toBe(false);
          expect(outsideClicks).toBe(1);
        } finally {
          release();
        }
      },
      { deferRestoreUntilComplete: true },
    );

    expect(isHostComposerSendLocked(document)).toBe(false);
    expect(area.getAttribute('data-gcb-send-locked')).toBeNull();
    expect(document.getElementById('gcb-host-composer-send-lock-style')).toBeNull();

    // After unlock, trusted user click on send button works normally again
    const postClick = new MouseEvent('click', { bubbles: true, cancelable: true }) as MouseEvent & {
      __testTrusted?: boolean;
    };
    postClick.__testTrusted = true;
    sendBtn.dispatchEvent(postClick);
    expect(postClick.defaultPrevented).toBe(false);
    expect(sendBtnClicks).toBe(2);

    unregisterHostFocusGuard(document, guard);
    guard.dispose();
    guardHostCleanup();
  });

  it('InPageWorkbenchHost.setHostSending broadcasts refcounted host-send-state messages', () => {
    const { host, postedMessages } = mountFakeHost();

    host.setHostSending(true);
    host.setHostSending(true);
    host.setHostSending(false);
    // Still active because refcount is 1
    let sendMsgs = postedMessages.filter(
      (m) =>
        (m.data as { channel?: string; type?: string }).channel === GCB_HOST_FOCUS_CHANNEL &&
        (m.data as { type?: string }).type === GCB_HOST_SEND_STATE_MESSAGE_TYPE,
    );
    expect(sendMsgs).toHaveLength(1);
    expect((sendMsgs[0]!.data as { sending?: boolean }).sending).toBe(true);

    host.setHostSending(false);
    sendMsgs = postedMessages.filter(
      (m) =>
        (m.data as { channel?: string; type?: string }).channel === GCB_HOST_FOCUS_CHANNEL &&
        (m.data as { type?: string }).type === GCB_HOST_SEND_STATE_MESSAGE_TYPE,
    );
    expect(sendMsgs).toHaveLength(2);
    expect((sendMsgs[1]!.data as { sending?: boolean }).sending).toBe(false);

    host.dispose();
  });

  it('disables workbench composer during host sending and SEND_RESULT sendingOutbound, keeps Stop active, blocks paste/submit, and restores focus+caret once on unlock', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    const stopSpy = vi.fn(async () => undefined);
    const enqueueSpy = vi.fn(async () => undefined);
    const app = mountWorkbenchApp(
      root,
      makeStubController({
        stop: stopSpy,
        enqueueFollowUp: enqueueSpy,
      }),
      { embedded: true },
    );
    const images = mountWorkbenchComposerImages(root);

    // Start in WAIT_AI so composer is active & enabled
    app.updateState(
      makeDashboardState(
        makeCheckpoint({
          state: 'WAIT_AI',
          sendingOutbound: false,
          pendingOutboundText: null,
        }),
      ),
    );

    const ta = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!;
    const comp = root.querySelector<HTMLElement>('.wb-composer')!;
    const stopBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-submit"]')!;

    ta.focus();
    ta.value = '我的草稿文本';
    ta.dispatchEvent(new Event('input'));
    ta.setSelectionRange(2, 4);
    expect(ta.disabled).toBe(false);
    expect(document.activeElement).toBe(ta);

    // 1. Host begins sending -> composer immediately locks, caret removed, submit blocked, draft preserved
    app.setHostSending(true);
    expect(app.isComposerSendingLocked()).toBe(true);
    expect(ta.disabled).toBe(true);
    expect(ta.getAttribute('aria-disabled')).toBe('true');
    expect(comp.classList.contains('is-sending-locked')).toBe(true);
    expect(comp.dataset.sendingLocked).toBe('1');
    expect(ta.value).toBe('我的草稿文本');

    // Submit button (with draft) is disabled while sending-locked
    expect(stopBtn.disabled).toBe(true);
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: false }));
    expect(enqueueSpy).not.toHaveBeenCalled();

    // Pasting image into locked composer is ignored
    const pngFile = new File([new Uint8Array([137, 80, 78, 71])], 'locked.png', {
      type: 'image/png',
    });
    const pasteEv = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
    Object.defineProperty(pasteEv, 'clipboardData', {
      value: { files: [pngFile], items: [], getData: () => '' },
    });
    ta.dispatchEvent(pasteEv);
    await Promise.resolve();
    expect(images.getImages()).toHaveLength(0);

    // 2. Host finishes sending while dashboard state is still SEND_RESULT (sendingOutbound=true)
    app.updateState(makeDashboardState(makeCheckpoint({ state: 'SEND_RESULT', sendingOutbound: true })));
    app.setHostSending(false);
    // Remains locked until sendingOutbound clears
    expect(app.isComposerSendingLocked()).toBe(true);
    expect(ta.disabled).toBe(true);
    // Focus restore arriving while locked is deferred cleanly
    app.deferFocusRestoreUntilUnlocked();

    // 3. Dashboard transitions to WAIT_AI -> unlocks and restores focus + selection ONCE
    app.updateState(
      makeDashboardState(
        makeCheckpoint({
          state: 'WAIT_AI',
          sendingOutbound: false,
          pendingOutboundText: null,
        }),
      ),
    );
    const unlockedTa = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!;
    expect(app.isComposerSendingLocked()).toBe(false);
    expect(unlockedTa.disabled).toBe(false);
    expect(document.activeElement).toBe(unlockedTa);
    expect(unlockedTa.value).toBe('我的草稿文本');
    expect(unlockedTa.selectionStart).toBe(2);
    expect(unlockedTa.selectionEnd).toBe(4);

    // 4. With empty input during active SEND_RESULT sendingOutbound, Stop button stays enabled!
    unlockedTa.value = '';
    unlockedTa.dispatchEvent(new Event('input'));
    app.updateState(makeDashboardState(makeCheckpoint({ state: 'SEND_RESULT', sendingOutbound: true })));
    const activeStopBtn = root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-submit"]')!;
    expect(activeStopBtn.dataset.composerAction).toBe('stop');
    expect(activeStopBtn.disabled).toBe(false);
    activeStopBtn.click();
    expect(stopSpy).toHaveBeenCalledTimes(1);

    // 5. Manual SEND_RESULT (autoSend: false, sendingOutbound: false) does NOT lock composer
    app.updateState(
      makeDashboardState(
        makeCheckpoint({
          state: 'SEND_RESULT',
          autoSend: false,
          sendingOutbound: false,
        }),
      ),
    );
    expect(app.isComposerSendingLocked()).toBe(false);
    expect(root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!.disabled).toBe(
      false,
    );

    images.dispose();
    root.remove();
  });

  it('sendMessageToGemini caps pre-click draft repair instead of looping populateComposer for the full timeout when editor normalizes text', async () => {
    window.history.replaceState({}, '', '/app/norm-check');
    document.body.innerHTML = `
      <main>
        <input-area-v2>
          <rich-textarea>
            <div id="ql" class="ql-editor" contenteditable="true" role="textbox"></div>
          </rich-textarea>
          <button id="send-btn" class="send-button" aria-label="Send message">Send</button>
        </input-area-v2>
      </main>
    `;

    const input = document.getElementById('ql')!;
    const sendBtn = document.getElementById('send-btn') as HTMLButtonElement;

    // Simulate a rich editor that normalizes a character upon input so raw text slightly differs
    let focusCount = 0;
    const origFocus = input.focus.bind(input);
    input.focus = (() => {
      focusCount += 1;
      origFocus();
    }) as typeof input.focus;

    input.addEventListener('input', () => {
      if (input.textContent?.includes('---')) {
        input.textContent = input.textContent.replace('---', '—');
      }
    });

    let clicked = 0;
    let submitted = '';
    sendBtn.addEventListener('click', () => {
      clicked += 1;
      submitted = readComposerInputText(input);
      input.replaceChildren();
    });

    vi.useFakeTimers();
    const started = Date.now();
    const pending = sendMessageToGemini(
      document,
      'hello --- world',
      { documentId: 'doc-norm', conversationKey: 'conv:norm-check' },
      {
        documentId: 'doc-norm',
        getHref: () => window.location.href,
        pollIntervalMs: 15,
        clickConfirmTimeoutMs: 60,
        sendWaitTimeoutMs: 2500,
      },
    ).then(receipt => ({ receipt, elapsed: Date.now() - started }));
    await vi.advanceTimersByTimeAsync(500);
    const { receipt, elapsed } = await pending;

    expect(receipt.ok).toBe(true);
    expect(clicked).toBe(1);
    expect(submitted).toBe('hello — world');
    // Finished immediately without spinning until the 2500ms timeout
    expect(elapsed).toBeLessThan(500);
    // No 50ms focus storm (at most initial write + capped repair)
    expect(focusCount).toBeLessThanOrEqual(4);
  });

  it('leaves a draft changed after the input event untouched even if it resembles dash normalization', async () => {
    window.history.replaceState({}, '', '/app/norm-check');
    document.body.innerHTML = `<main><input-area-v2><rich-textarea>
      <div id="ql" class="ql-editor" contenteditable="true" role="textbox"></div>
      </rich-textarea><button class="send-button" aria-label="Send message">Send</button>
      </input-area-v2></main>`;
    const input = document.getElementById('ql')!;
    input.addEventListener('input', () => {
      queueMicrotask(() => { input.textContent = 'hello — world'; });
    });
    const click = vi.fn();
    document.querySelector('button')!.addEventListener('click', click);
    const receipt = await sendMessageToGemini(document, 'hello --- world',
      { documentId: 'doc-norm', conversationKey: 'conv:norm-check' },
      { documentId: 'doc-norm', getHref: () => window.location.href, pollIntervalMs: 15 });
    expect(receipt.error?.code).toBe('USER_REJECTED');
    expect(click).not.toHaveBeenCalled();
    expect(readComposerInputText(input)).toBe('hello — world');
  });

  it('sendMessageToGemini receives browser-trusted execCommand input/beforeinput events while host composer send lock is active', async () => {
    window.history.replaceState({}, '', '/app/exec-input-lock');
    document.body.innerHTML = `
      <main>
        <input-area-v2 id="composer-area">
          <rich-textarea>
            <div id="ql" class="ql-editor ql-blank" contenteditable="true" role="textbox"></div>
          </rich-textarea>
          <button id="send-btn" class="send-button" aria-label="Send message" disabled>Send</button>
        </input-area-v2>
      </main>
    `;

    const input = document.getElementById('ql')!;
    const sendBtn = document.getElementById('send-btn') as HTMLButtonElement;

    // Mirror Chromium behavior: document.execCommand('insertText'/'delete') dispatches
    // browser-generated `input` (and potentially `beforeinput`) events with `isTrusted === true`.
    const origExecCommand = document.execCommand;
    document.execCommand = ((commandId: string, _showUI?: boolean, value?: string) => {
      const target = (document.activeElement as HTMLElement | null) ?? input;
      if (commandId === 'delete') {
        const beforeEv = new InputEvent('beforeinput', {
          bubbles: true,
          cancelable: true,
          inputType: 'deleteContentBackward',
        }) as InputEvent & { __testTrusted?: boolean };
        beforeEv.__testTrusted = true;
        if (!target.dispatchEvent(beforeEv)) return false;
        target.textContent = '';
        const inputEv = new InputEvent('input', {
          bubbles: true,
          inputType: 'deleteContentBackward',
        }) as InputEvent & { __testTrusted?: boolean };
        inputEv.__testTrusted = true;
        target.dispatchEvent(inputEv);
        return true;
      }
      if (commandId === 'insertText') {
        const str = value ?? '';
        const beforeEv = new InputEvent('beforeinput', {
          bubbles: true,
          cancelable: true,
          inputType: 'insertText',
          data: str,
        }) as InputEvent & { __testTrusted?: boolean };
        beforeEv.__testTrusted = true;
        if (!target.dispatchEvent(beforeEv)) return false;
        target.textContent = str;
        const inputEv = new InputEvent('input', {
          bubbles: true,
          inputType: 'insertText',
          data: str,
        }) as InputEvent & { __testTrusted?: boolean };
        inputEv.__testTrusted = true;
        target.dispatchEvent(inputEv);
        return true;
      }
      return true;
    }) as typeof document.execCommand;

    let receivedInputCount = 0;
    let submitted = '';
    input.addEventListener('input', () => {
      receivedInputCount += 1;
      const text = readComposerInputText(input);
      input.classList.toggle('ql-blank', text.length === 0);
      sendBtn.disabled = text.length === 0;
    });
    sendBtn.addEventListener('click', () => {
      if (sendBtn.disabled) return;
      submitted = readComposerInputText(input);
      input.replaceChildren();
      input.classList.add('ql-blank');
      sendBtn.disabled = true;
    });

    const isTrustedTest = (ev: Event) =>
      ev.isTrusted || Boolean((ev as { __testTrusted?: boolean }).__testTrusted);
    const release = acquireHostComposerSendLock(document, {
      isTrustedEvent: isTrustedTest,
    });
    try {
      // Lock style must not force user-select: none on rich-text editors
      const lockStyle = document.getElementById('gcb-host-composer-send-lock-style');
      expect(lockStyle?.textContent ?? '').not.toContain('user-select: none');

      // Real user trusted beforeinput outside programmatic write is still blocked
      const userBeforeInput = new InputEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertText',
        data: 'x',
      }) as InputEvent & { __testTrusted?: boolean };
      userBeforeInput.__testTrusted = true;
      input.dispatchEvent(userBeforeInput);
      expect(userBeforeInput.defaultPrevented).toBe(true);

      const receipt = await sendMessageToGemini(
        document,
        '继续',
        { documentId: 'doc-lock-exec', conversationKey: 'conv:exec-input-lock' },
        {
          documentId: 'doc-lock-exec',
          getHref: () => window.location.href,
          pollIntervalMs: 15,
          clickConfirmTimeoutMs: 60,
          sendWaitTimeoutMs: 1500,
        },
      );

      expect(receipt.ok).toBe(true);
      expect(receivedInputCount).toBeGreaterThanOrEqual(1);
      expect(submitted).toBe('继续');
    } finally {
      release();
      document.execCommand = origExecCommand;
    }
  });
});
