// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import {
  extractAssistantDisplay,
  extractUserTurnBlockText,
  stripTurnMetadataTimestampLines,
} from '../src/adapter/common/display';
import { AISTUDIO_SELECTORS } from '../src/adapter/aistudio/selectors';
import { attachImagesToPageComposer } from '../src/adapter/common/image-uploader';
import { mountWorkbenchComposerImages } from '../src/workbench/composer-images';

describe('Workbench user bubble image attachment matching and persistence', () => {
  it('attaches sent thumbnails to multi-paragraph Markdown user bubbles and restores across remount', async () => {
    document.body.innerHTML = '';
    sessionStorage.clear();

    const root = document.createElement('div');
    root.innerHTML = `
      <div class="wb-stream"></div>
      <div class="wb-composer">
        <textarea data-testid="wb-composer-input"></textarea>
        <div class="wb-composer-left"></div>
      </div>
    `;
    document.body.appendChild(root);

    const handle = mountWorkbenchComposerImages(root, { doc: document });
    const f1 = new File([new Uint8Array([137, 80, 78, 71, 1])], 'shot1.png', { type: 'image/png' });
    const f2 = new File([new Uint8Array([137, 80, 78, 71, 2])], 'shot2.png', { type: 'image/png' });
    expect(await handle.addFiles([f1, f2])).toBe(2);

    const multiParaPrompt =
      '1、这个会话状态的值，根据状态来确定它的值的颜色！优化一下。\n\n2、在AI Studio的页面时，模型的选择逻辑不同，从面板获取值，暂不支持修改！';
    const taken = handle.consumeImagesForSubmit(multiParaPrompt);
    expect(taken).toHaveLength(2);

    // Simulate Markdown rendering into two <p> tags where textContent has NO space between paragraphs
    const stream = root.querySelector('.wb-stream')!;
    const bubble = document.createElement('div');
    bubble.className = 'wb-user-bubble';
    bubble.innerHTML =
      '<div class="wb-user-bubble-content md-body"><p>1、这个会话状态的值，根据状态来确定它的值的颜色！优化一下。</p><p>2、在AI Studio的页面时，模型的选择逻辑不同，从面板获取值，暂不支持修改！</p></div>';
    stream.appendChild(bubble);

    await new Promise((r) => setTimeout(r, 20));
    const imgsRow = bubble.querySelector('[data-testid="wb-user-bubble-images"]');
    expect(imgsRow).not.toBeNull();
    expect(imgsRow!.querySelectorAll('img.wb-bubble-img-thumb')).toHaveLength(2);
    handle.dispose();

    // Remounting Workbench with a fresh bubble carrying data-raw-user-text should restore thumbnails from sessionStorage
    const root2 = document.createElement('div');
    root2.innerHTML = `
      <div class="wb-stream">
        <div class="wb-user-bubble" data-raw-user-text="">
          <div class="wb-user-bubble-content md-body"><p>1、这个会话状态的值，根据状态来确定它的值的颜色！优化一下。</p><p>2、在AI Studio的页面时，模型的选择逻辑不同，从面板获取值，暂不支持修改！</p></div>
        </div>
      </div>
      <div class="wb-composer"><div class="wb-composer-left"></div></div>
    `;
    root2.querySelector<HTMLElement>('.wb-user-bubble')!.dataset.rawUserText = multiParaPrompt;
    document.body.appendChild(root2);

    const handle2 = mountWorkbenchComposerImages(root2, { doc: document });
    const restoredRow = root2.querySelector('[data-testid="wb-user-bubble-images"]');
    expect(restoredRow).not.toBeNull();
    expect(restoredRow!.querySelectorAll('img.wb-bubble-img-thumb')).toHaveLength(2);
    handle2.dispose();
    root.remove();
    root2.remove();
  });

  it('keeps existing text and first image when pasting a second duplicate-named image even after focus drifts to document body', async () => {
    document.body.innerHTML = '';
    sessionStorage.clear();

    const root = document.createElement('div');
    root.innerHTML = `
      <div class="wb-composer">
        <textarea data-testid="wb-composer-input"></textarea>
        <div class="wb-composer-left"></div>
      </div>
    `;
    document.body.appendChild(root);

    const textarea = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!;
    textarea.value = '保留这段已输入内容';

    const handle = mountWorkbenchComposerImages(root, { doc: document });
    const mkPasteEvent = (file: File, plainText = '') => {
      const evt = new Event('paste', { bubbles: true, cancelable: true });
      Object.defineProperty(evt, 'clipboardData', {
        configurable: true,
        value: {
          items: [{ kind: 'file', type: file.type, getAsFile: () => file }],
          files: [file],
          getData: (mime: string) => (mime === 'text/plain' ? plainText : ''),
        },
      });
      return evt;
    };

    const img1 = new File([new Uint8Array([137, 80, 78, 71, 1])], 'image.png', { type: 'image/png' });
    const img2 = new File([new Uint8Array([137, 80, 78, 71, 2])], 'image.png', { type: 'image/png' });

    textarea.dispatchEvent(mkPasteEvent(img1, 'image.png'));
    await new Promise((r) => setTimeout(r, 30));

    // Simulate focus drifting to document body before second Ctrl+V
    const secondEvt = mkPasteEvent(img2, 'image.png');
    document.body.dispatchEvent(secondEvt);
    await new Promise((r) => setTimeout(r, 30));

    expect(secondEvt.defaultPrevented).toBe(true);
    expect(textarea.value).toBe('保留这段已输入内容');
    const attached = handle.getImages();
    expect(attached).toHaveLength(2);
    expect(attached.map((i) => i.name)).toEqual(['image.png', 'image-2.png']);
    expect(root.querySelectorAll('[data-testid="wb-composer-img-chip"]')).toHaveLength(2);

    handle.dispose();
    root.remove();
  });

  it('counts multiple previews inside a shared file-preview-container without collapsing to 1 or clobbering prior image', async () => {
    document.body.innerHTML = '';
    const area = document.createElement('input-area-v2');
    const previewBox = document.createElement('div');
    previewBox.className = 'file-preview-container';
    const composer = document.createElement('div');
    composer.setAttribute('contenteditable', 'true');
    composer.setAttribute('role', 'textbox');
    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    area.append(previewBox, composer, fileInput);
    document.body.appendChild(area);

    let fileInputChanged = 0;
    fileInput.addEventListener('change', () => {
      fileInputChanged += 1;
    });
    composer.addEventListener('paste', (e) => {
      const cd = (e as ClipboardEvent).clipboardData;
      const files = cd?.files ? Array.from(cd.files) : [];
      for (const f of files) {
        const img = document.createElement('img');
        img.src = `blob:https://gemini.google.com/${f.name}`;
        img.alt = f.name;
        previewBox.appendChild(img);
      }
    });

    const pngBase64 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';
    const r1 = await attachImagesToPageComposer(
      document,
      'gemini',
      [{ id: '1', name: 'image.png', mimeType: 'image/png', dataUrl: pngBase64, sizeBytes: 68 }],
      { preserveFocus: true },
    );
    expect(r1.method).toBe('paste');
    expect(r1.previewCount).toBe(1);
    expect(r1.previewDelta).toBe(1);

    const r2 = await attachImagesToPageComposer(
      document,
      'gemini',
      [{ id: '2', name: 'image-2.png', mimeType: 'image/png', dataUrl: pngBase64, sizeBytes: 68 }],
      { preserveFocus: true },
    );
    expect(r2.method).toBe('paste');
    expect(r2.previewCount).toBe(2);
    expect(r2.previewDelta).toBe(1);
    expect(fileInputChanged).toBe(0);
    expect(previewBox.querySelectorAll('img')).toHaveLength(2);

    area.remove();
  });
});

describe('AI Studio streaming wait-state chrome and thought summary stripping', () => {
  it('strips Model header, aria-expanded thought summary buttons, and standalone elapsed durations', () => {
    const turn = document.createElement('ms-chat-turn');
    turn.innerHTML = `
      <div class="turn-header">Model 8:00 AM</div>
      <div class="thought-wrapper">
        <button type="button" aria-expanded="false">Investigating hidden thought block interference</button>
        <button type="button" aria-expanded="false">Investigating hidden thought block interference</button>
        <span>13.6s</span>
      </div>
      <div>7:59 AM18.1s</div>
    `;

    const display = extractAssistantDisplay(turn, true, AISTUDIO_SELECTORS.gcbCodeBlocks, []);
    expect(display.displayProse).toBe('');
  });

  it('strips Generating code / Show code streaming placeholder cards and flags streamingGcbBlock', () => {
    const turn = document.createElement('ms-chat-turn');
    turn.innerHTML = `
      <p>重新发出 model-picker.ts、aistudio.content.ts 的编辑请求。</p>
      <mat-expansion-panel class="code-card">
        <mat-expansion-panel-header>
          <span>Generating code</span>
          <button type="button" aria-expanded="false">Show code</button>
        </mat-expansion-panel-header>
      </mat-expansion-panel>
      <div>8:08 AM · 30.2s</div>
    `;

    const display = extractAssistantDisplay(turn, true, AISTUDIO_SELECTORS.gcbCodeBlocks, []);
    expect(display.displayProse).toBe('重新发出 model-picker.ts、aistudio.content.ts 的编辑请求。');
    expect(display.streamingGcbBlock).toBe(true);

    // Also works when wrapped in plain generic divs without mat-expansion-panel
    const plainTurn = document.createElement('ms-chat-turn');
    plainTurn.innerHTML = `
      <p>正在处理编辑请求。</p>
      <div><div>Generating code</div><div>Show code</div></div>
    `;
    const plainDisplay = extractAssistantDisplay(plainTurn, true, AISTUDIO_SELECTORS.gcbCodeBlocks, []);
    expect(plainDisplay.displayProse).toBe('正在处理编辑请求。');
    expect(plainDisplay.streamingGcbBlock).toBe(true);
  });

  it('strips standalone timestamps from user turns and preserves legitimate body text', () => {
    const userTurn = document.createElement('ms-chat-turn');
    userTurn.innerHTML = `
      <div class="user-content">1、图片问题<br>2、等待中的提示</div>
      <div class="turn-footer">9:14 AM</div>
    `;
    expect(extractUserTurnBlockText(userTurn)).toBe('1、图片问题\n2、等待中的提示');

    expect(
      stripTurnMetadataTimestampLines('Model · 8:00 AM\n13.6s\n正常正文内容\nGenerating code\nShow code\n8:05 AM1m10.9s'),
    ).toBe('正常正文内容');
  });

  it('strips AI Studio thought expansion panels containing inline code and icon ligature spans without duplicating controls', () => {
    const turn = document.createElement('ms-chat-turn');
    turn.innerHTML = `
      <mat-expansion-panel class="thought-panel">
        <mat-expansion-panel-header>
          <span class="material-symbols-outlined">expand_more</span>
          <span>Thought for 6.2s</span>
        </mat-expansion-panel-header>
        <div class="thought-body">
          <p>Inspecting <code>display.ts</code> for duplicate bullets.</p>
        </div>
      </mat-expansion-panel>
      <div class="reasoning-toolbar">
        <button type="button" aria-controls="panel-1">Investigating duplicate output</button>
        <button type="button" aria-controls="panel-2">Investigating duplicate output</button>
      </div>
      <p>已定位并修复 AI Studio 重复显示问题。</p>
    `;

    const display = extractAssistantDisplay(turn, false, AISTUDIO_SELECTORS.gcbCodeBlocks, []);
    expect(display.displayProse).toBe('已定位并修复 AI Studio 重复显示问题。');
  });
});
