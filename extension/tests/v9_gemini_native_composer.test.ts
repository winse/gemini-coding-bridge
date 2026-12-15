// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  readGeminiCaretTokenContext,
  replaceGeminiComposerTokenRange,
} from '../src/adapter/gemini/composer-controller';
import { mountGeminiComposerEnhancer } from '../src/inpage/gemini-composer-enhancer';
import { ComposerBridgeMessage, ComposerBridgeResponse } from '../src/runtime-messages';

function placeCaretAtEndOfNode(doc: Document, node: Node, offset: number): void {
  const range = doc.createRange();
  range.setStart(node, offset);
  range.collapse(true);
  const sel = doc.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
}

describe('V9 Gemini native rich-textarea controller & Closed Shadow in-page enhancer', () => {
  it('replaces @query inside multi-paragraph rich-textarea without clobbering surrounding paragraphs', () => {
    document.body.innerHTML = `
      <input-area-v2>
        <rich-textarea>
          <div contenteditable="true" role="textbox">
            <p>第一段背景说明保持不变</p>
            <p>第二段请检查 @rp 的错误处理</p>
          </div>
        </rich-textarea>
      </input-area-v2>
    `;
    const editor = document.querySelector<HTMLElement>('[contenteditable="true"]')!;
    // jsdom visibility stub
    Object.defineProperty(editor, 'getBoundingClientRect', {
      value: () => ({ left: 100, top: 500, right: 700, bottom: 580, width: 600, height: 80 }),
    });

    const p2 = editor.querySelectorAll('p')[1]!;
    const textNode = p2.firstChild as Text;
    // Place caret right after `@rp` (`"第二段请检查 @rp".length === 10`)
    placeCaretAtEndOfNode(document, textNode, 10);

    const ctx = readGeminiCaretTokenContext(document, editor);
    expect(ctx).not.toBeNull();
    expect(ctx!.blockText).toBe('第二段请检查 @rp 的错误处理');
    expect(ctx!.caretOffset).toBe(10);

    const ok = replaceGeminiComposerTokenRange(document, ctx!, 7, 10, '@host/src/rpc.rs ');
    expect(ok).toBe(true);
    const paragraphs = editor.querySelectorAll('p');
    expect(paragraphs[0]!.textContent).toBe('第一段背景说明保持不变');
    expect(paragraphs[1]!.textContent).toBe('第二段请检查 @host/src/rpc.rs  的错误处理');
  });

  it('prewarms selected @file into native file input, gates Enter until settled, and supports Alt+@ native switch', async () => {
    document.body.innerHTML = `
      <input-area-v2 style="display:block; width:640px; height:90px;">
        <input type="file" />
        <div class="file-preview-area"></div>
        <rich-textarea>
          <div contenteditable="true" role="textbox"><p>请审阅 @rpc</p></div>
        </rich-textarea>
        <button class="send-button" aria-label="Send message">Send</button>
      </input-area-v2>
    `;
    const inputArea = document.querySelector<HTMLElement>('input-area-v2')!;
    const editor = document.querySelector<HTMLElement>('[contenteditable="true"]')!;
    const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]')!;
    const previewArea = document.querySelector<HTMLElement>('.file-preview-area')!;
    const sendBtn = document.querySelector<HTMLButtonElement>('.send-button')!;

    for (const el of [inputArea, editor, sendBtn]) {
      Object.defineProperty(el, 'getBoundingClientRect', {
        value: () => ({ left: 80, top: 420, right: 720, bottom: 510, width: 640, height: 90 }),
      });
    }

    // Simulate Gemini native uploader creating an `uploader-file-preview` chip when fileInput changes
    fileInput.addEventListener('change', () => {
      const chip = document.createElement('uploader-file-preview');
      chip.setAttribute('title', fileInput.files?.[0]?.name ?? 'rpc.rs.txt');
      const rm = document.createElement('button');
      rm.setAttribute('aria-label', 'Remove file');
      rm.addEventListener('click', () => chip.remove());
      chip.appendChild(rm);
      previewArea.appendChild(chip);
    });

    let resolveHydrationGate!: () => void;
    const hydrationGate = new Promise<void>((r) => {
      resolveHydrationGate = r;
    });

    const bridgeSpy = vi.fn(async (msg: ComposerBridgeMessage): Promise<ComposerBridgeResponse> => {
      if (msg.action === 'getContext') {
        return {
          ok: true,
          context: {
            hostConnected: true,
            selectedWorkspaceId: 'ws-main',
            selectedProjectName: 'gemini-coding-bridge',
            isMultiFolder: false,
            workspaces: [
              {
                workspaceId: 'ws-main',
                name: 'gemini-coding-bridge',
                displayHint: '.../winse/gemini-coding-bridge',
              },
            ],
          },
        };
      }
      if (msg.action === 'suggestFiles') {
        return {
          ok: true,
          isMultiFolder: false,
          items: [
            {
              workspaceId: 'ws-main',
              folderName: 'gemini-coding-bridge',
              isPrimaryWorkspace: true,
              relativePath: 'host/src/rpc.rs',
              isDir: false,
              size: 67600,
              mtimeMs: 1000,
              gitActive: true,
              score: 1950,
              matchIndices: [9, 10, 11],
            },
          ],
        };
      }
      if (msg.action === 'hydrateMentionAttachment') {
        await hydrationGate;
        return {
          ok: true,
          attachment: {
            id: 'att-1',
            name: 'rpc.rs',
            uploadFileName: 'rpc.rs.txt',
            mimeType: 'text/plain',
            dataUrl: `data:text/plain;base64,${btoa('pub struct HostServer;')}`,
            sizeBytes: 22,
            kind: 'code',
          },
        };
      }
      return { ok: true, handedOff: true };
    });

    const enhancer = mountGeminiComposerEnhancer({
      doc: document,
      win: window,
      initialWorkbenchMode: 'hidden',
      initialPageSupported: true,
      sendBridgeMessage: bridgeSpy,
      allowUntrustedEvents: true,
    });

    await new Promise((r) => setTimeout(r, 30));
    const shadow = enhancer.getShadowRootForTesting();
    expect(
      shadow.querySelector('[data-testid="gcb-native-ws-btn"]')?.textContent,
    ).toContain('gemini-coding-bridge');

    const p = editor.querySelector('p')!;
    placeCaretAtEndOfNode(document, p.firstChild!, 8); // after `请审阅 @rpc`
    editor.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 45));

    const pop = shadow.querySelector<HTMLElement>('[data-testid="gcb-native-at-popover"]')!;
    expect(pop.hidden).toBe(false);

    // Alt+@ switches cleanly to native Gemini @Extensions and hides GCB popover, Alt+@ again restores it
    editor.dispatchEvent(
      new KeyboardEvent('keydown', { key: '@', altKey: true, bubbles: true, cancelable: true }),
    );
    expect(pop.hidden).toBe(true);
    editor.dispatchEvent(
      new KeyboardEvent('keydown', { key: '@', altKey: true, bubbles: true, cancelable: true }),
    );
    await new Promise((r) => setTimeout(r, 35));
    expect(pop.hidden).toBe(false);

    // Press Enter to select `host/src/rpc.rs` -> starts background attachment hydration
    editor.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
    );
    expect(p.textContent).toBe('请审阅 @host/src/rpc.rs ');

    // User immediately hits Enter before hydration settles -> capture gate blocks premature send!
    let sendClicks = 0;
    sendBtn.addEventListener('click', () => {
      sendClicks += 1;
    });
    const prematureEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    editor.dispatchEvent(prematureEnter);
    expect(prematureEnter.defaultPrevented).toBe(true);
    expect(sendClicks).toBe(0);

    // Release hydration gate -> file chip attaches AND gated send automatically fires!
    resolveHydrationGate();
    await new Promise((r) => setTimeout(r, 120));
    expect(previewArea.querySelectorAll('uploader-file-preview')).toHaveLength(1);
    expect(sendClicks).toBe(1);

    enhancer.dispose();
  });
});
