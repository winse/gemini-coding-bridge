// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  readGeminiCaretTokenContext,
  replaceGeminiComposerTokenRange,
} from '../src/adapter/gemini/composer-controller';

function placeCaretAtEndOfNode(doc: Document, node: Node, offset: number): void {
  const range = doc.createRange();
  range.setStart(node, offset);
  range.collapse(true);
  const sel = doc.getSelection()!;
  sel.removeAllRanges();
  sel.addRange(range);
}

describe('V9 Gemini native rich-textarea controller', () => {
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

});
