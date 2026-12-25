import { describe, expect, it, vi } from 'vitest';
import {
  attachImagesToPageComposer,
  countImagePreviews,
  dataUrlToFile,
  inspectAttachedImagesInPageComposer,
  removeImagesFromPageComposer,
} from '../src/adapter/common/image-uploader';
import { ComposerImageAttachment } from '../src/runtime-messages';
import { mountWorkbenchComposerImages } from '../src/workbench/composer-images';
import {
  createComposerImagePrewarmer,
  PrewarmPageBridge,
  PrewarmTargetContext,
} from '../src/workbench/image-prewarm';

const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

function makeAttachment(id: string, name: string): ComposerImageAttachment {
  return {
    id,
    name,
    mimeType: 'image/png',
    dataUrl: TINY_PNG_DATA_URL,
    sizeBytes: 68,
  };
}

function mountMinimalComposerDom(): HTMLElement {
  document.body.innerHTML = '';
  const root = document.createElement('div');
  const comp = document.createElement('div');
  comp.className = 'wb-composer';
  const textarea = document.createElement('textarea');
  textarea.dataset.testid = 'wb-composer-input';
  const compLeft = document.createElement('div');
  compLeft.className = 'wb-composer-left';
  comp.append(textarea, compLeft);
  root.appendChild(comp);
  document.body.appendChild(root);
  return root;
}

describe('Composer image prewarming & page sync', () => {
  it('attaches images with preserveFocus=true without stealing focus and supports removing previews', async () => {
    document.body.innerHTML = '';

    // Simulate Workbench textarea currently focused
    const wbInput = document.createElement('textarea');
    wbInput.dataset.gcbUi = 'true';
    document.body.appendChild(wbInput);
    wbInput.focus();
    expect(document.activeElement).toBe(wbInput);

    // Simulate Gemini composer + preview container
    const inputArea = document.createElement('input-area-v2');
    const rich = document.createElement('rich-textarea');
    const editor = document.createElement('div');
    editor.setAttribute('contenteditable', 'true');
    editor.setAttribute('role', 'textbox');
    rich.appendChild(editor);
    inputArea.appendChild(rich);
    document.body.appendChild(inputArea);

    editor.addEventListener('paste', (ev: Event) => {
      const cd = (ev as ClipboardEvent).clipboardData;
      const files = cd?.files ? Array.from(cd.files) : [];
      ev.preventDefault();
      for (const f of files) {
        const chip = document.createElement('uploader-file-preview');
        chip.setAttribute('aria-label', f.name);
        const img = document.createElement('img');
        img.src = 'blob:https://gemini.google.com/mock';
        img.alt = f.name;
        const removeBtn = document.createElement('button');
        removeBtn.setAttribute('aria-label', `Remove ${f.name}`);
        removeBtn.addEventListener('click', () => chip.remove());
        chip.append(img, removeBtn);
        inputArea.appendChild(chip);
      }
    });

    const res = await attachImagesToPageComposer(
      document,
      'gemini',
      [makeAttachment('img-a', 'shot-a.png')],
      { preserveFocus: true },
    );
    expect(res).toMatchObject({
      attachedCount: 1,
      method: 'paste',
      previewCount: 1,
      previewDelta: 1,
    });
    // Focus stays on the workbench input instead of jumping to Gemini editor
    expect(document.activeElement).toBe(wbInput);

    const inspected = await inspectAttachedImagesInPageComposer(document);
    expect(inspected).toEqual({ previewCount: 1, busy: false });

    // Attach a second image and remove only the first by name
    await attachImagesToPageComposer(
      document,
      'gemini',
      [makeAttachment('img-b', 'shot-b.png')],
      { preserveFocus: true },
    );
    expect((await inspectAttachedImagesInPageComposer(document)).previewCount).toBe(2);

    const removedOne = await removeImagesFromPageComposer(document, 'gemini', {
      names: ['shot-a.png'],
      preserveFocus: true,
    });
    expect(removedOne).toEqual({ removedCount: 1, remainingCount: 1 });
    expect(document.activeElement).toBe(wbInput);

    const removedAll = await removeImagesFromPageComposer(document, 'gemini', {
      removeAll: true,
      preserveFocus: true,
    });
    expect(removedAll).toEqual({ removedCount: 1, remainingCount: 0 });
  });

  it('prewarms immediately on paste/add, updates chip badge, and skips duplicate upload on submit', async () => {
    const root = mountMinimalComposerDom();
    const ctx: PrewarmTargetContext = {
      tabId: 101,
      conversationKey: 'conv:abc',
      activeRun: false,
    };

    const attachImages = vi.fn<PrewarmPageBridge['attachImages']>().mockResolvedValue({
      ok: true,
      attachedCount: 1,
      previewCount: 1,
      previewDelta: 1,
    });
    const inspectAttachedImages = vi
      .fn<PrewarmPageBridge['inspectAttachedImages']>()
      .mockResolvedValue({ ok: true, previewCount: 1, busy: false });
    const removeAttachedImages = vi
      .fn<PrewarmPageBridge['removeAttachedImages']>()
      .mockResolvedValue({ ok: true, removedCount: 1, remainingCount: 0 });

    let imgHandle!: ReturnType<typeof mountWorkbenchComposerImages>;
    const prewarmer = createComposerImagePrewarmer({
      bridge: { attachImages, inspectAttachedImages, removeAttachedImages },
      getContext: () => ctx,
      getPendingImages: () => imgHandle.getImages(),
      onStateChange: (id, state, detail) => imgHandle.setImagePrewarmState(id, state, detail),
    });

    imgHandle = mountWorkbenchComposerImages(root, {
      onImagesAdded: (added) => prewarmer.handleImagesAdded(added),
      onImageRemoved: (removed, idx) => prewarmer.handleImageRemoved(removed, idx),
      onImagesCleared: (cleared) => prewarmer.handleImagesCleared(cleared),
    });

    const file = dataUrlToFile(makeAttachment('img-1', 'bug.png'));
    await imgHandle.addFiles([file]);
    await prewarmer.waitForIdle();

    // Immediately prewarmed in background with preserveFocus=true
    expect(attachImages).toHaveBeenCalledTimes(1);
    expect(attachImages.mock.calls[0]?.[0]).toBe(101);
    expect(attachImages.mock.calls[0]?.[2]).toMatchObject({ preserveFocus: true });

    const badge = root.querySelector<HTMLElement>('[data-testid="wb-composer-img-status"]')!;
    expect(badge.dataset.state).toBe('ready');
    expect(badge.textContent).toBe('✓');

    // Submitting reuses the prewarmed image without calling attachImages a second time
    const pending = imgHandle.consumeImagesForSubmit('请排查这个截图里的报错');
    await prewarmer.prepareImagesForSubmit(pending);
    expect(inspectAttachedImages).toHaveBeenCalledTimes(1);
    expect(attachImages).toHaveBeenCalledTimes(1);

    prewarmer.markSubmitted(pending);
    expect(prewarmer.isPrewarmed(pending[0]!.id)).toBe(false);

    imgHandle.dispose();
    root.remove();
  });

  it('defers prewarming during an active run and automatically prewarms once idle', async () => {
    const root = mountMinimalComposerDom();
    const ctx: PrewarmTargetContext = {
      tabId: 202,
      conversationKey: 'conv:run',
      activeRun: true,
    };

    const attachImages = vi.fn<PrewarmPageBridge['attachImages']>().mockResolvedValue({
      ok: true,
      attachedCount: 1,
      previewCount: 1,
      previewDelta: 1,
    });
    const inspectAttachedImages = vi
      .fn<PrewarmPageBridge['inspectAttachedImages']>()
      .mockResolvedValue({ ok: true, previewCount: 1, busy: false });
    const removeAttachedImages = vi
      .fn<PrewarmPageBridge['removeAttachedImages']>()
      .mockResolvedValue({ ok: true, removedCount: 1, remainingCount: 0 });

    let imgHandle!: ReturnType<typeof mountWorkbenchComposerImages>;
    const prewarmer = createComposerImagePrewarmer({
      bridge: { attachImages, inspectAttachedImages, removeAttachedImages },
      getContext: () => ctx,
      getPendingImages: () => imgHandle.getImages(),
      onStateChange: (id, state, detail) => imgHandle.setImagePrewarmState(id, state, detail),
    });

    imgHandle = mountWorkbenchComposerImages(root, {
      onImagesAdded: (added) => prewarmer.handleImagesAdded(added),
      onImageRemoved: (removed, idx) => prewarmer.handleImageRemoved(removed, idx),
    });

    await imgHandle.addFiles([dataUrlToFile(makeAttachment('img-run', 'later.png'))]);
    await prewarmer.waitForIdle();
    // Must NOT touch Gemini composer while agent loop is auto-sending tool results
    expect(attachImages).not.toHaveBeenCalled();

    // Once the agent finishes and returns to idle, pending image is prewarmed automatically
    ctx.activeRun = false;
    prewarmer.handleContextChanged(ctx);
    await prewarmer.waitForIdle();
    expect(attachImages).toHaveBeenCalledTimes(1);

    // Clicking remove in Workbench cleans up the prewarmed image on the host page
    root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-img-remove"]')!.click();
    await prewarmer.waitForIdle();
    expect(removeAttachedImages).toHaveBeenCalledTimes(1);
    expect(removeAttachedImages.mock.calls[0]?.[1]).toMatchObject({
      names: ['later.png'],
      preserveFocus: true,
    });

    imgHandle.dispose();
    root.remove();
  });

  it('re-attaches cleanly on submit if host page lost prewarmed previews or conversation changed', async () => {
    const root = mountMinimalComposerDom();
    const ctx: PrewarmTargetContext = {
      tabId: 303,
      conversationKey: 'conv:first',
      activeRun: false,
    };

    const attachImages = vi.fn<PrewarmPageBridge['attachImages']>().mockResolvedValue({
      ok: true,
      attachedCount: 1,
      previewCount: 1,
      previewDelta: 1,
    });
    const inspectAttachedImages = vi
      .fn<PrewarmPageBridge['inspectAttachedImages']>()
      .mockResolvedValue({ ok: true, previewCount: 0, busy: false });
    const removeAttachedImages = vi
      .fn<PrewarmPageBridge['removeAttachedImages']>()
      .mockResolvedValue({ ok: true, removedCount: 0, remainingCount: 0 });

    let imgHandle!: ReturnType<typeof mountWorkbenchComposerImages>;
    const prewarmer = createComposerImagePrewarmer({
      bridge: { attachImages, inspectAttachedImages, removeAttachedImages },
      getContext: () => ctx,
      getPendingImages: () => imgHandle.getImages(),
      onStateChange: (id, state, detail) => imgHandle.setImagePrewarmState(id, state, detail),
    });

    imgHandle = mountWorkbenchComposerImages(root, {
      onImagesAdded: (added) => prewarmer.handleImagesAdded(added),
    });

    await imgHandle.addFiles([dataUrlToFile(makeAttachment('img-lost', 'lost.png'))]);
    await prewarmer.waitForIdle();
    expect(attachImages).toHaveBeenCalledTimes(1);

    // Host page reports 0 previews (e.g. user manually removed it on Gemini page) -> submit re-attaches
    const pending = imgHandle.consumeImagesForSubmit('重试发送');
    await prewarmer.prepareImagesForSubmit(pending);
    expect(inspectAttachedImages).toHaveBeenCalledTimes(1);
    expect(attachImages).toHaveBeenCalledTimes(2);
    expect(attachImages.mock.calls[1]?.[2]).toMatchObject({ preserveFocus: true });

    imgHandle.dispose();
    root.remove();
  });

  it('cleans up orphan image if removed while prewarm upload is still in flight', async () => {
    const root = mountMinimalComposerDom();
    const ctx: PrewarmTargetContext = {
      tabId: 404,
      conversationKey: 'conv:race',
      activeRun: false,
    };

    let resolveUpload!: (val: { ok: boolean; attachedCount: number; previewDelta: number }) => void;
    const attachImages = vi.fn<PrewarmPageBridge['attachImages']>().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveUpload = resolve;
        }),
    );
    const inspectAttachedImages = vi.fn<PrewarmPageBridge['inspectAttachedImages']>();
    const removeAttachedImages = vi
      .fn<PrewarmPageBridge['removeAttachedImages']>()
      .mockResolvedValue({ ok: true, removedCount: 1, remainingCount: 0 });

    let imgHandle!: ReturnType<typeof mountWorkbenchComposerImages>;
    const prewarmer = createComposerImagePrewarmer({
      bridge: { attachImages, inspectAttachedImages, removeAttachedImages },
      getContext: () => ctx,
      getPendingImages: () => imgHandle.getImages(),
      onStateChange: (id, state, detail) => imgHandle.setImagePrewarmState(id, state, detail),
    });

    imgHandle = mountWorkbenchComposerImages(root, {
      onImagesAdded: (added) => prewarmer.handleImagesAdded(added),
      onImageRemoved: (removed, idx) => prewarmer.handleImageRemoved(removed, idx),
    });

    await imgHandle.addFiles([dataUrlToFile(makeAttachment('img-race', 'race.png'))]);
    // Remove before the in-flight upload resolves
    root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-img-remove"]')!.click();

    resolveUpload({ ok: true, attachedCount: 1, previewDelta: 1 });
    await prewarmer.waitForIdle();

    expect(removeAttachedImages).toHaveBeenCalledTimes(1);
    expect(removeAttachedImages.mock.calls[0]?.[1]).toMatchObject({
      names: ['race.png'],
      preserveFocus: true,
    });

    imgHandle.dispose();
    root.remove();
  });

  it('reuses in-flight prewarm upload when user submits immediately instead of removing and re-uploading a duplicate', async () => {
    const root = mountMinimalComposerDom();
    const ctx: PrewarmTargetContext = {
      tabId: 505,
      conversationKey: 'conv:fast-submit',
      activeRun: false,
    };

    let resolveUpload!: (val: {
      ok: boolean;
      attachedCount: number;
      previewCount: number;
      previewDelta: number;
    }) => void;
    const attachImages = vi.fn<PrewarmPageBridge['attachImages']>().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveUpload = resolve;
        }),
    );
    const inspectAttachedImages = vi
      .fn<PrewarmPageBridge['inspectAttachedImages']>()
      .mockResolvedValue({ ok: true, previewCount: 1, busy: false });
    const removeAttachedImages = vi
      .fn<PrewarmPageBridge['removeAttachedImages']>()
      .mockResolvedValue({ ok: true, removedCount: 0, remainingCount: 1 });

    let imgHandle!: ReturnType<typeof mountWorkbenchComposerImages>;
    const prewarmer = createComposerImagePrewarmer({
      bridge: { attachImages, inspectAttachedImages, removeAttachedImages },
      getContext: () => ctx,
      getPendingImages: () => imgHandle.getImages(),
      onStateChange: (id, state, detail) => imgHandle.setImagePrewarmState(id, state, detail),
    });

    imgHandle = mountWorkbenchComposerImages(root, {
      onImagesAdded: (added) => prewarmer.handleImagesAdded(added),
    });

    await imgHandle.addFiles([dataUrlToFile(makeAttachment('img-fast', 'fast.png'))]);
    expect(attachImages).toHaveBeenCalledTimes(1);

    // User presses Enter while prewarm upload is still in-flight:
    // consumeImagesForSubmit clears composerImages BEFORE prepareImagesForSubmit awaits opChain.
    const pending = imgHandle.consumeImagesForSubmit('还是不行!');
    const submitPromise = prewarmer.prepareImagesForSubmit(pending);

    resolveUpload({ ok: true, attachedCount: 1, previewCount: 1, previewDelta: 1 });
    await submitPromise;

    expect(removeAttachedImages).not.toHaveBeenCalled();
    expect(inspectAttachedImages).toHaveBeenCalledTimes(1);
    expect(attachImages).toHaveBeenCalledTimes(1);

    prewarmer.markSubmitted(pending);
    imgHandle.dispose();
    root.remove();
  });

  it('does not re-upload prewarmed images on transient conversationKey or tabId null flicker', async () => {
    const root = mountMinimalComposerDom();
    let ctx: PrewarmTargetContext = {
      tabId: 606,
      conversationKey: 'conv:r131',
      activeRun: false,
    };

    const attachImages = vi.fn<PrewarmPageBridge['attachImages']>().mockResolvedValue({
      ok: true,
      attachedCount: 1,
      previewCount: 1,
      previewDelta: 1,
    });
    const inspectAttachedImages = vi
      .fn<PrewarmPageBridge['inspectAttachedImages']>()
      .mockResolvedValue({ ok: true, previewCount: 1, busy: false });
    const removeAttachedImages = vi
      .fn<PrewarmPageBridge['removeAttachedImages']>()
      .mockResolvedValue({ ok: true, removedCount: 1, remainingCount: 0 });

    let imgHandle!: ReturnType<typeof mountWorkbenchComposerImages>;
    const prewarmer = createComposerImagePrewarmer({
      bridge: { attachImages, inspectAttachedImages, removeAttachedImages },
      getContext: () => ctx,
      getPendingImages: () => imgHandle.getImages(),
    });

    imgHandle = mountWorkbenchComposerImages(root, {
      onImagesAdded: (added) => prewarmer.handleImagesAdded(added),
    });

    await imgHandle.addFiles([dataUrlToFile(makeAttachment('img-flicker', 'flicker.png'))]);
    await prewarmer.waitForIdle();
    expect(attachImages).toHaveBeenCalledTimes(1);

    // Transient state updates where conversationKey or tabId momentarily drops to null
    ctx = { tabId: 606, conversationKey: null, activeRun: false };
    prewarmer.handleContextChanged(ctx);
    ctx = { tabId: null, conversationKey: null, activeRun: false };
    prewarmer.handleContextChanged(ctx);
    ctx = { tabId: 606, conversationKey: 'conv:r131', activeRun: false };
    prewarmer.handleContextChanged(ctx);
    await prewarmer.waitForIdle();

    expect(attachImages).toHaveBeenCalledTimes(1);

    const pending = imgHandle.consumeImagesForSubmit('继续排查');
    await prewarmer.prepareImagesForSubmit(pending);
    expect(attachImages).toHaveBeenCalledTimes(1);

    imgHandle.dispose();
    root.remove();
  });

  it('cleans up prewarmed page attachment on discardPrewarmed before deferred background submit', async () => {
    const root = mountMinimalComposerDom();
    const ctx: PrewarmTargetContext = {
      tabId: 707,
      conversationKey: 'conv:defer',
      activeRun: false,
    };

    const attachImages = vi.fn<PrewarmPageBridge['attachImages']>().mockResolvedValue({
      ok: true,
      attachedCount: 1,
      previewCount: 1,
      previewDelta: 1,
    });
    const inspectAttachedImages = vi.fn<PrewarmPageBridge['inspectAttachedImages']>();
    const removeAttachedImages = vi
      .fn<PrewarmPageBridge['removeAttachedImages']>()
      .mockResolvedValue({ ok: true, removedCount: 1, remainingCount: 0 });

    let imgHandle!: ReturnType<typeof mountWorkbenchComposerImages>;
    const prewarmer = createComposerImagePrewarmer({
      bridge: { attachImages, inspectAttachedImages, removeAttachedImages },
      getContext: () => ctx,
      getPendingImages: () => imgHandle.getImages(),
    });

    imgHandle = mountWorkbenchComposerImages(root, {
      onImagesAdded: (added) => prewarmer.handleImagesAdded(added),
    });

    await imgHandle.addFiles([dataUrlToFile(makeAttachment('img-defer', 'defer.png'))]);
    await prewarmer.waitForIdle();
    expect(attachImages).toHaveBeenCalledTimes(1);

    const taken = imgHandle.consumeImagesForSubmit('插队消息');
    await prewarmer.discardPrewarmed(taken);

    expect(removeAttachedImages).toHaveBeenCalledTimes(1);
    expect(removeAttachedImages.mock.calls[0]?.[1]).toMatchObject({
      names: ['defer.png'],
      count: 1,
      preserveFocus: true,
    });

    imgHandle.dispose();
    root.remove();
  });

  it('detects, attaches once, and removes previews on 2026-12 redesigned Gemini React UI while ignoring historical turns', async () => {
    document.body.innerHTML = `
      <main>
        <div class="chat-history">
          <div data-message-author-role="user">
            <img src="blob:https://gemini.google.com/historical-turn-img" alt="old.png" />
          </div>
        </div>
        <div class="composer-shell">
          <div class="preview-strip"></div>
          <div data-testid="composer-background">
            <div data-testid="prompt-input" contenteditable="true" role="textbox" aria-label="Ask Gemini"></div>
            <button type="button" data-testid="send-button">Send</button>
          </div>
        </div>
      </main>
    `;

    const promptInput = document.querySelector<HTMLElement>('[data-testid="prompt-input"]')!;
    const previewStrip = document.querySelector<HTMLElement>('.preview-strip')!;

    // Historical user turn blob image must never be counted as a composer preview
    expect(countImagePreviews(document, 'gemini')).toBe(0);

    let pasteDispatches = 0;
    // Simulate React onPaste handler that does NOT call preventDefault() synchronously and
    // renders an obfuscated thumbnail card inside the sibling preview strip above composer-background
    promptInput.addEventListener('paste', (ev: Event) => {
      pasteDispatches += 1;
      const cd = (ev as ClipboardEvent).clipboardData;
      const files = cd?.files ? Array.from(cd.files) : [];
      setTimeout(() => {
        for (const f of files) {
          const card = document.createElement('div');
          card.className = 'obfuscated-thumb-card';
          const img = document.createElement('img');
          img.src = `blob:https://gemini.google.com/${f.name}-${pasteDispatches}`;
          img.alt = f.name;
          const removeBtn = document.createElement('button');
          removeBtn.type = 'button';
          removeBtn.setAttribute('aria-label', 'Remove attachment');
          removeBtn.addEventListener('click', () => card.remove());
          card.append(img, removeBtn);
          previewStrip.appendChild(card);
        }
      }, 60);
    });

    const res = await attachImagesToPageComposer(
      document,
      'gemini',
      [makeAttachment('img-react', 'react-shot.png')],
      { preserveFocus: true },
    );

    expect(pasteDispatches).toBe(1);
    expect(res).toMatchObject({
      attachedCount: 1,
      method: 'paste',
      previewCount: 1,
      previewDelta: 1,
    });
    expect(previewStrip.querySelectorAll('img')).toHaveLength(1);

    const inspected = await inspectAttachedImagesInPageComposer(document, 0, 'gemini');
    expect(inspected).toEqual({ previewCount: 1, busy: false });

    const removed = await removeImagesFromPageComposer(document, 'gemini', {
      count: 1,
      preserveFocus: true,
    });
    expect(removed).toEqual({ removedCount: 1, remainingCount: 0 });
    expect(previewStrip.querySelectorAll('img')).toHaveLength(0);
  });

  it('trims self-inflicted duplicate preview when a slow async unfocused paste lands after focused fallback', async () => {
    document.body.innerHTML = `
      <div class="composer-shell">
        <div class="preview-strip"></div>
        <div data-testid="composer-background">
          <div data-testid="prompt-input" contenteditable="true" role="textbox" aria-label="Ask Gemini"></div>
          <button type="button" data-testid="send-button">Send</button>
        </div>
      </div>
    `;

    const promptInput = document.querySelector<HTMLElement>('[data-testid="prompt-input"]')!;
    const previewStrip = document.querySelector<HTMLElement>('.preview-strip')!;

    let pasteDispatches = 0;
    promptInput.addEventListener('paste', (ev: Event) => {
      pasteDispatches += 1;
      const attemptNo = pasteDispatches;
      const cd = (ev as ClipboardEvent).clipboardData;
      const files = cd?.files ? Array.from(cd.files) : [];
      const focused = document.activeElement === promptInput;
      // First unfocused paste is accepted WITHOUT preventDefault() and takes 420ms (exceeds 360ms probe)
      // while focused fallback mounts in 20ms, simulating a heavy 131-round tab race.
      const mountDelayMs = !focused && attemptNo === 1 ? 420 : 20;
      setTimeout(() => {
        for (const f of files) {
          const card = document.createElement('div');
          card.className = 'thumb-card';
          const img = document.createElement('img');
          img.src = `blob:https://gemini.google.com/${f.name}-${attemptNo}`;
          img.alt = f.name;
          const removeBtn = document.createElement('button');
          removeBtn.type = 'button';
          removeBtn.setAttribute('aria-label', 'Remove file');
          removeBtn.addEventListener('click', () => card.remove());
          card.append(img, removeBtn);
          previewStrip.appendChild(card);
        }
      }, mountDelayMs);
    });

    const r1 = await attachImagesToPageComposer(
      document,
      'gemini',
      [makeAttachment('img-slow-1', 'slow-1.png')],
      { preserveFocus: true },
    );

    // Fallback happened, both mounted, and excess duplicate was automatically trimmed back to 1
    expect(pasteDispatches).toBe(2);
    expect(r1).toMatchObject({
      attachedCount: 1,
      method: 'paste',
      previewCount: 1,
      previewDelta: 1,
    });
    expect(previewStrip.querySelectorAll('img')).toHaveLength(1);

    // Subsequent upload on the same composer uses sticky focused mode -> single dispatch only
    const r2 = await attachImagesToPageComposer(
      document,
      'gemini',
      [makeAttachment('img-slow-2', 'slow-2.png')],
      { preserveFocus: true },
    );
    expect(pasteDispatches).toBe(3);
    expect(r2).toMatchObject({
      attachedCount: 1,
      method: 'paste',
      previewCount: 2,
      previewDelta: 1,
    });
    expect(previewStrip.querySelectorAll('img')).toHaveLength(2);
  });
});
