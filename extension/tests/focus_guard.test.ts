import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createHostFocusGuard,
  GCB_HOST_FOCUS_CHANNEL,
  GCB_RESTORE_FOCUS_MESSAGE_TYPE,
  GCB_WORKBENCH_READY_MESSAGE_TYPE,
  registerHostFocusGuard,
  runWithTemporaryHostFocus,
  unregisterHostFocusGuard,
} from '../src/inpage/focus-guard';
import { mountInPageWorkbenchHost } from '../src/inpage/workbench-host';
import { attachImagesToPageComposer } from '../src/adapter/common/image-uploader';
import { populateComposer } from '../src/adapter/common/payload';
import { sendMessageToGemini } from '../src/adapter/gemini/sender';
import { selectModelPickerOption } from '../src/adapter/gemini/model-picker';

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

function makeImage(id: string, name: string) {
  return {
    id,
    name,
    mimeType: 'image/png',
    dataUrl: TINY_PNG_DATA_URL,
    sizeBytes: 68,
  };
}

function mountHostWithFakeWorkbench() {
  const host = mountInPageWorkbenchHost({
    platform: 'gemini',
    resolveIframeUrl: () => 'chrome-extension://test-ext/workbench.html?embedded=1',
    isTrustedEvent: (ev) => ev.isTrusted || Boolean((ev as { __testTrusted?: boolean }).__testTrusted),
  });
  host.setMode('split');
  const hostEl = document.getElementById('gcb-inpage-workbench-host')!;
  const iframe = hostEl.shadowRoot!.querySelector<HTMLIFrameElement>('[data-testid="gcb-inpage-iframe"]')!;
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
  const guard = createHostFocusGuard({
    doc: document,
    cooldownMs: 300,
    isTrustedEvent: (ev) => ev.isTrusted || Boolean((ev as { __testTrusted?: boolean }).__testTrusted),
    target: {
      isWorkbenchFocused: () => host.hasWorkbenchFocus(),
      isWorkbenchOccludingPage: () => host.getMode() === 'full',
      restoreWorkbenchFocus: (reason) => host.restoreWorkbenchFocus(reason),
      isInsideWorkbenchHost: (node) => host.isInsideHost(node),
    },
  });
  registerHostFocusGuard(document, guard);
  return { host, hostEl, iframe, guard, postedMessages, frameFocusSpy };
}

afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = '';
  document.head.innerHTML = '';
  localStorage.clear();
  sessionStorage.clear();
});

describe('HostFocusGuard & cross-frame workbench focus protection', () => {
  it('restores workbench iframe focus immediately after temporary host focus and catches async focusin during cooldown', async () => {
    const { host, iframe, guard, postedMessages, frameFocusSpy } = mountHostWithFakeWorkbench();
    const hostInput = document.createElement('textarea');
    document.body.appendChild(hostInput);

    // User is focused inside the embedded workbench iframe
    iframe.focus();
    expect(host.hasWorkbenchFocus()).toBe(true);

    await guard.run('send', async () => {
      runWithTemporaryHostFocus(document, () => {
        hostInput.focus();
        expect(document.activeElement).toBe(hostInput);
      });
      // Synchronously handed back right after leaving temporary host focus
      expect(host.hasWorkbenchFocus()).toBe(true);
    });

    expect(host.hasWorkbenchFocus()).toBe(true);
    expect(frameFocusSpy).toHaveBeenCalled();
    expect(postedMessages.some((m) => {
      const d = m.data as { channel?: string; type?: string };
      return d.channel === GCB_HOST_FOCUS_CHANNEL && d.type === GCB_RESTORE_FOCUS_MESSAGE_TYPE;
    })).toBe(true);

    // Simulate host Angular/SPA reclaiming focus asynchronously during cooldown window
    hostInput.focus();
    expect(host.hasWorkbenchFocus()).toBe(true);

    unregisterHostFocusGuard(document, guard);
    guard.dispose();
    host.dispose();
  });

  it('does NOT steal focus when user is actively typing on the host page in split mode', async () => {
    const { host, guard, postedMessages } = mountHostWithFakeWorkbench();
    const hostInput = document.createElement('textarea');
    document.body.appendChild(hostInput);

    // User is actively typing on the left Gemini page in split mode
    hostInput.focus();
    expect(document.activeElement).toBe(hostInput);
    expect(host.hasWorkbenchFocus()).toBe(false);

    await guard.run('send', async () => {
      populateComposer(document, hostInput, 'hello from background');
    });

    expect(document.activeElement).toBe(hostInput);
    expect(postedMessages).toHaveLength(0);

    unregisterHostFocusGuard(document, guard);
    guard.dispose();
    host.dispose();
  });

  it('yields immediately when user explicitly clicks the host page during cooldown', async () => {
    const { host, iframe, guard } = mountHostWithFakeWorkbench();
    const hostInput = document.createElement('textarea');
    document.body.appendChild(hostInput);

    iframe.focus();
    await guard.run('send', async () => {
      runWithTemporaryHostFocus(document, () => hostInput.focus());
    });
    expect(guard.isProtecting()).toBe(true);

    // Simulate trusted pointerdown on host page -> guard yields immediately
    const trustedPointer = new Event('pointerdown', { bubbles: true }) as Event & {
      __testTrusted?: boolean;
    };
    trustedPointer.__testTrusted = true;
    hostInput.dispatchEvent(trustedPointer);
    expect(guard.isProtecting()).toBe(false);

    hostInput.focus();
    expect(document.activeElement).toBe(hostInput);

    unregisterHostFocusGuard(document, guard);
    guard.dispose();
    host.dispose();
  });

  it('prevents infinite focus ping-pong loops via circuit breaker', async () => {
    const restoreSpy = vi.fn(() => true);
    const guard = createHostFocusGuard({
      doc: document,
      maxBounceCount: 3,
      cooldownMs: 500,
      target: {
        isWorkbenchFocused: () => false,
        isWorkbenchOccludingPage: () => true,
        restoreWorkbenchFocus: restoreSpy,
        isInsideWorkbenchHost: () => false,
      },
    });
    const hostInput = document.createElement('input');
    document.body.appendChild(hostInput);

    await guard.run('test-loop', async () => {
      for (let i = 0; i < 10; i += 1) {
        hostInput.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      }
    });

    // Capped at maxBounceCount (3), never spins infinitely
    expect(restoreSpy).toHaveBeenCalledTimes(3);
    expect(guard.isProtecting()).toBe(false);
    guard.dispose();
  });

  it('keeps workbench focus across Gemini sendMessageToGemini and stealth model picker selection', async () => {
    const { host, iframe, guard } = mountHostWithFakeWorkbench();

    // Build minimal Gemini composer + send button + model picker
    const area = document.createElement('input-area-v2');
    const rich = document.createElement('rich-textarea');
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    editor.setAttribute('role', 'textbox');
    rich.appendChild(editor);

    const sendBtn = document.createElement('button');
    sendBtn.className = 'send-button';
    sendBtn.setAttribute('aria-label', 'Send message');
    sendBtn.addEventListener('click', () => {
      editor.textContent = '';
      // Simulate host page refocusing editor after send
      editor.focus();
    });

    const overlay = document.createElement('div');
    overlay.className = 'cdk-overlay-container';
    document.body.appendChild(overlay);

    const pickerWrap = document.createElement('bard-mode-switcher');
    const pickerBtn = document.createElement('button');
    pickerBtn.textContent = 'Flash';
    pickerBtn.setAttribute('aria-haspopup', 'menu');
    pickerBtn.addEventListener('click', () => {
      if (overlay.innerHTML) {
        overlay.innerHTML = '';
        return;
      }
      const content = document.createElement('div');
      content.className = 'mat-mdc-menu-content';
      content.setAttribute('role', 'menu');
      const opt = document.createElement('button');
      opt.className = 'mat-mdc-menu-item';
      opt.setAttribute('role', 'menuitem');
      opt.textContent = 'Pro';
      opt.addEventListener('click', () => {
        pickerBtn.textContent = 'Pro';
        overlay.innerHTML = '';
        pickerBtn.focus();
      });
      content.appendChild(opt);
      overlay.appendChild(content);
      opt.focus();
    });
    pickerWrap.appendChild(pickerBtn);
    area.append(rich, sendBtn, pickerWrap);
    document.body.appendChild(area);

    iframe.focus();
    expect(host.hasWorkbenchFocus()).toBe(true);

    const pickerRes = await guard.run('selectModelOption', () =>
      selectModelPickerOption(document, 'gemini', 'Pro'),
    );
    expect(pickerRes.applied).toBe(true);
    expect(pickerRes.currentLabel).toBe('Pro');
    expect(host.hasWorkbenchFocus()).toBe(true);

    const receipt = await guard.run('send', () =>
      sendMessageToGemini(
        document,
        'test message without focus steal',
        { documentId: 'doc-1', conversationKey: 'conv:new' },
        { documentId: 'doc-1', getHref: () => 'https://gemini.google.com/app' },
      ),
    );
    expect(receipt.ok).toBe(true);
    expect(host.hasWorkbenchFocus()).toBe(true);

    unregisterHostFocusGuard(document, guard);
    guard.dispose();
    host.dispose();
  });

  it('restores focus immediately on focused-paste fallback and caches sticky mode for subsequent uploads', async () => {
    const { host, iframe, guard } = mountHostWithFakeWorkbench();

    const area = document.createElement('input-area-v2');
    const rich = document.createElement('rich-textarea');
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    editor.setAttribute('role', 'textbox');
    rich.appendChild(editor);
    area.appendChild(rich);
    document.body.appendChild(area);

    let pasteAttempts = 0;
    // Simulate a strict page that only accepts paste when the editor is actively focused
    editor.addEventListener('paste', (ev: Event) => {
      pasteAttempts += 1;
      if (document.activeElement !== editor) {
        return;
      }
      ev.preventDefault();
      const chip = document.createElement('uploader-file-preview');
      area.appendChild(chip);
    });

    iframe.focus();
    expect(host.hasWorkbenchFocus()).toBe(true);

    // First upload probes unfocused (1), falls back to focused paste (2) and restores workbench focus immediately
    const r1 = await guard.run('attachImages', () =>
      attachImagesToPageComposer(document, 'gemini', [makeImage('i1', 'a.png')], {
        preserveFocus: true,
      }),
    );
    expect(r1.method).toBe('paste');
    expect(r1.previewDelta).toBe(1);
    expect(pasteAttempts).toBe(2);
    expect(host.hasWorkbenchFocus()).toBe(true);

    // Second upload uses cached sticky focused-paste fast-path (only 1 attempt, no 180ms probe delay)
    const r2 = await guard.run('attachImages', () =>
      attachImagesToPageComposer(document, 'gemini', [makeImage('i2', 'b.png')], {
        preserveFocus: true,
      }),
    );
    expect(r2.method).toBe('paste');
    expect(r2.previewDelta).toBe(1);
    expect(pasteAttempts).toBe(3);
    expect(host.hasWorkbenchFocus()).toBe(true);

    unregisterHostFocusGuard(document, guard);
    guard.dispose();
    host.dispose();
  });

  it('focuses workbench prompt input on initial ready handshake, guards full-mode init against host focusin, and refocuses on reopen', () => {
    const { host, iframe, guard, postedMessages, frameFocusSpy } = mountHostWithFakeWorkbench();
    host.setMode('full');
    postedMessages.length = 0;
    frameFocusSpy.mockClear();

    const hostInput = document.createElement('textarea');
    document.body.appendChild(hostInput);
    hostInput.focus();
    expect(document.activeElement).toBe(hostInput);

    // Embedded workbench finishes initialization and posts workbench-ready
    window.dispatchEvent(
      new MessageEvent('message', {
        data: {
          channel: GCB_HOST_FOCUS_CHANNEL,
          type: GCB_WORKBENCH_READY_MESSAGE_TYPE,
          shouldFocus: true,
        },
        source: iframe.contentWindow as unknown as Window,
      }),
    );

    expect(host.hasWorkbenchFocus()).toBe(true);
    expect(frameFocusSpy).toHaveBeenCalled();
    expect(
      postedMessages.some((m) => {
        const d = m.data as { channel?: string; type?: string; reason?: string };
        return (
          d.channel === GCB_HOST_FOCUS_CHANNEL &&
          d.type === GCB_RESTORE_FOCUS_MESSAGE_TYPE &&
          d.reason === 'workbench-init'
        );
      }),
    ).toBe(true);

    // Host page Angular/SPA asynchronously tries to steal focus shortly after init in full mode
    postedMessages.length = 0;
    hostInput.focus();
    expect(host.hasWorkbenchFocus()).toBe(true);
    expect(
      postedMessages.some((m) => {
        const d = m.data as { type?: string; reason?: string };
        return d.type === GCB_RESTORE_FOCUS_MESSAGE_TYPE && d.reason === 'workbench-init-guard';
      }),
    ).toBe(true);

    // Re-opening after hiding also restores focus immediately since iframe is already ready
    host.setMode('hidden');
    hostInput.focus();
    postedMessages.length = 0;
    host.setMode('full');
    expect(host.hasWorkbenchFocus()).toBe(true);
    expect(
      postedMessages.some((m) => {
        const d = m.data as { type?: string; reason?: string };
        return d.type === GCB_RESTORE_FOCUS_MESSAGE_TYPE && d.reason === 'workbench-open';
      }),
    ).toBe(true);

    unregisterHostFocusGuard(document, guard);
    guard.dispose();
    host.dispose();
  });

  it('does not steal focus on split-mode ready if user already interacted with host page', () => {
    const { host, iframe, guard, postedMessages } = mountHostWithFakeWorkbench();
    postedMessages.length = 0;

    const hostInput = document.createElement('textarea');
    document.body.appendChild(hostInput);
    hostInput.focus();

    const trustedClick = new Event('pointerdown', { bubbles: true }) as Event & {
      __testTrusted?: boolean;
    };
    trustedClick.__testTrusted = true;
    hostInput.dispatchEvent(trustedClick);

    window.dispatchEvent(
      new MessageEvent('message', {
        data: {
          channel: GCB_HOST_FOCUS_CHANNEL,
          type: GCB_WORKBENCH_READY_MESSAGE_TYPE,
          shouldFocus: true,
        },
        source: iframe.contentWindow as unknown as Window,
      }),
    );

    expect(document.activeElement).toBe(hostInput);
    expect(postedMessages).toHaveLength(0);

    unregisterHostFocusGuard(document, guard);
    guard.dispose();
    host.dispose();
  });
});
