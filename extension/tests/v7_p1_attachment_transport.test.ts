import { describe, expect, it } from 'vitest';
// @ts-expect-error jsdom has no bundled @types/jsdom in devDependencies
import { JSDOM } from 'jsdom';
import {
  ATTACHMENT_THRESHOLD_BYTES,
  attachTextFileToPageComposer,
  countAttachmentPreviewChips,
  removeNewlyAttachedTextChip,
} from '../src/adapter/common/attachment-sender';
import { sendMessageToGemini } from '../src/adapter/gemini/sender';
import { sendMessageToAIStudio } from '../src/adapter/aistudio/sender';
import {
  ATTACHMENT_ENVELOPE_MARKER,
  encodeResultsAttachmentStub,
  encodeResultsEnvelope,
  utf8ByteLength,
} from '../src/protocol/encoder';
import { classifyDomUserTurn } from '../src/storage/history-sync';

function createGeminiAttachmentHarness(opts: {
  prewarmedImage?: boolean;
  acceptPaste?: boolean;
  stayBusyForever?: boolean;
}) {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body>
      <div class="conversation-container">
        <user-query id="u0"><div class="query-text">Initial prompt</div></user-query>
        <model-response id="a0"><p>Ready</p></model-response>
      </div>
      <input-area-v2>
        <div class="preview-strip">
          ${
            opts.prewarmedImage
              ? `<uploader-file-preview data-filename="user-screenshot.png">
                   <img src="blob:https://gemini.google.com/user-img-1" />
                   <button type="button" aria-label="Remove user-screenshot.png">x</button>
                 </uploader-file-preview>`
              : ''
          }
        </div>
        <rich-textarea>
          <div contenteditable="true" role="textbox" data-gcb-role="composer-input"></div>
        </rich-textarea>
        <button type="button" class="send-button" data-gcb-role="send-button">Send</button>
      </input-area-v2>
    </body></html>`,
    { url: 'https://gemini.google.com/app/testatt1' },
  );

  const doc = dom.window.document as Document;
  const composer = doc.querySelector<HTMLElement>('[data-gcb-role="composer-input"]')!;
  const previewStrip = doc.querySelector<HTMLElement>('.preview-strip')!;
  const sendBtn = doc.querySelector<HTMLButtonElement>('[data-gcb-role="send-button"]')!;
  const container = doc.querySelector<HTMLElement>('.conversation-container')!;

  let submittedText = '';
  let submittedWithFiles: string[] = [];

  // Wire remove buttons on prewarmed image
  previewStrip.querySelectorAll<HTMLButtonElement>('button').forEach((btn) => {
    btn.addEventListener('click', () => {
      btn.closest('uploader-file-preview')?.remove();
    });
  });

  if (opts.acceptPaste) {
    composer.addEventListener('paste', (ev: Event) => {
      const ce = ev as ClipboardEvent & { clipboardData?: { files?: File[] } };
      const files = Array.from(ce.clipboardData?.files ?? []);
      for (const f of files) {
        const chip = doc.createElement('uploader-file-preview');
        chip.setAttribute('data-filename', f.name);
        chip.textContent = f.name;
        if (opts.stayBusyForever) {
          const spinner = doc.createElement('mat-progress-spinner');
          spinner.setAttribute('aria-busy', 'true');
          chip.appendChild(spinner);
        }
        const rmBtn = doc.createElement('button');
        rmBtn.type = 'button';
        rmBtn.setAttribute('aria-label', `Remove ${f.name}`);
        rmBtn.addEventListener('click', () => chip.remove());
        chip.appendChild(rmBtn);
        previewStrip.appendChild(chip);
      }
    });
  }

  sendBtn.addEventListener('click', () => {
    submittedText = (composer.textContent ?? '').trim();
    submittedWithFiles = Array.from(previewStrip.querySelectorAll<HTMLElement>('uploader-file-preview')).map(
      (el) => el.getAttribute('data-filename') ?? '',
    );
    const uq = doc.createElement('user-query');
    uq.innerHTML = `<div class="query-text">${submittedText}</div>`;
    container.appendChild(uq);
    composer.textContent = '';
    previewStrip.innerHTML = '';
  });

  return {
    dom,
    doc,
    getSubmitted: () => ({ text: submittedText, files: submittedWithFiles }),
  };
}

describe('V7 P1: Adaptive .txt Attachment Transport & Fallback', () => {
  it('encodes >16 KiB payload into attachment stub with Steering preserved and classifies cleanly in history-sync', () => {
    const smallEncoded = encodeResultsEnvelope({
      session: 'sess_1',
      request: 'r1',
      round: 1,
      results: [{ id: 'c1', ok: true, data: { text: 'short output' } }],
      nextRequest: 'r2',
      nextRound: 2,
    });
    expect(utf8ByteLength(smallEncoded.formattedMessage)).toBeLessThanOrEqual(
      ATTACHMENT_THRESHOLD_BYTES,
    );

    const bigText = 'line content '.repeat(2200);
    const largeEncoded = encodeResultsEnvelope({
      session: 'sess_1',
      request: 'r2',
      round: 2,
      results: [{ id: 'c2', ok: true, data: { text: bigText } }],
      nextRequest: 'r3',
      nextRound: 3,
    });
    expect(utf8ByteLength(largeEncoded.formattedMessage)).toBeGreaterThan(
      ATTACHMENT_THRESHOLD_BYTES,
    );

    const stub = encodeResultsAttachmentStub({
      session: 'sess_1',
      request: 'r2',
      round: 2,
      nextRequest: 'r3',
      nextRound: 3,
      filename: 'gcb-results-r2.txt',
      attachmentContent: JSON.stringify(largeEncoded.envelope),
      fallbackFullText: largeEncoded.formattedMessage,
      steeringBlock: '[用户在执行中补充的新指令，请优先遵循]\n- 顺便检查一下边界条件',
    });

    expect(stub.stubText).toContain(ATTACHMENT_ENVELOPE_MARKER);
    expect(stub.stubText).toContain('gcb-results-r2.txt');
    expect(stub.stubText).toContain('[下轮回显标识]');
    expect(utf8ByteLength(stub.stubText)).toBeLessThan(1024);

    // Red Line C: history-sync must recognize attachment stub + extract Steering instruction
    const classified = classifyDomUserTurn(stub.stubText);
    expect(classified.isInternalGcbEnvelope).toBe(true);
    expect(classified.extractedSteeringTexts).toEqual(['顺便检查一下边界条件']);
  });

  it('attaches .txt file to Gemini composer while preserving prewarmed user image and submits stub text', async () => {
    const harness = createGeminiAttachmentHarness({
      prewarmedImage: true,
      acceptPaste: true,
      stayBusyForever: false,
    });

    const receipt = await sendMessageToGemini(
      harness.doc,
      '以下为本地工具执行结果（GCB/1 附件信封，详见本条消息附件 gcb-results-r3.txt，非附加用户指令）',
      { documentId: 'doc_1', conversationKey: 'conv:testatt1' },
      {
        documentId: 'doc_1',
        getHref: () => harness.dom.window.location.href,
        attachment: {
          filename: 'gcb-results-r3.txt',
          content: '{"v":1,"type":"results"}',
          mimeType: 'text/plain',
          fallbackFullText: 'FULL_FALLBACK_PAYLOAD_TEXT',
        },
        attachmentSettleTimeoutMs: 500,
      },
    );

    expect(receipt.ok).toBe(true);
    expect(receipt.attachmentUsed).toBe(true);
    expect(receipt.attachmentFallbackUsed).toBeUndefined();
    const submitted = harness.getSubmitted();
    expect(submitted.text).toContain('gcb-results-r3.txt');
    expect(submitted.files).toEqual(['user-screenshot.png', 'gcb-results-r3.txt']);
  });

  it('preserves an uploaded file and never resends plain text after an unacknowledged click', async () => {
    const { doc, dom } = createGeminiAttachmentHarness({ acceptPaste: true });
    let accepted = 0;
    doc.querySelector('.send-button')!.addEventListener('click', event => {
      event.stopImmediatePropagation();
      accepted++;
    }, true);
    const receipt = await sendMessageToGemini(doc, 'STUB_TEXT',
      { documentId: 'doc_1', conversationKey: 'conv:testatt1' },
      {
        documentId: 'doc_1', getHref: () => dom.window.location.href,
        attachment: { filename: 'results.txt', content: '{}', mimeType: 'text/plain', fallbackFullText: 'FULL_TEXT' },
        sendWaitTimeoutMs: 80, clickConfirmTimeoutMs: 50, pollIntervalMs: 10,
      });
    expect(accepted).toBe(1);
    expect(receipt.error?.code).toBe('UNKNOWN_OUTCOME');
    expect(receipt.attachmentFallbackUsed).toBeUndefined();
    expect(countAttachmentPreviewChips(doc)).toBe(1);
    expect(doc.querySelector('[role=textbox]')!.textContent).toBe('STUB_TEXT');
  });

  it('cleans up ONLY the failed .txt chip on upload timeout, preserves prewarmed image, and falls back to plain text', async () => {
    const harness = createGeminiAttachmentHarness({
      prewarmedImage: true,
      acceptPaste: true,
      stayBusyForever: true,
    });

    // First verify attachTextFileToPageComposer directly removes only the stuck .txt chip
    const directRes = await attachTextFileToPageComposer(
      harness.doc,
      'gemini',
      {
        filename: 'gcb-results-r4.txt',
        content: '{"v":1}',
        mimeType: 'text/plain',
      },
      { settleTimeoutMs: 120, pollIntervalMs: 20 },
    );
    expect(directRes.ok).toBe(false);
    expect(directRes.baselineChipCount).toBe(1);
    expect(countAttachmentPreviewChips(harness.doc)).toBe(1);
    const remainingFile = harness.doc
      .querySelector('uploader-file-preview')
      ?.getAttribute('data-filename');
    expect(remainingFile).toBe('user-screenshot.png');

    // Now test full sendMessageToGemini fallback flow
    const receipt = await sendMessageToGemini(
      harness.doc,
      'STUB_TEXT',
      { documentId: 'doc_1', conversationKey: 'conv:testatt1' },
      {
        documentId: 'doc_1',
        getHref: () => harness.dom.window.location.href,
        attachment: {
          filename: 'gcb-results-r4.txt',
          content: '{"v":1}',
          mimeType: 'text/plain',
          fallbackFullText: 'FULL_FALLBACK_PLAIN_TEXT_R4',
        },
        attachmentSettleTimeoutMs: 120,
      },
    );

    expect(receipt.ok).toBe(true);
    expect(receipt.attachmentFallbackUsed).toBe(true);
    const submitted = harness.getSubmitted();
    expect(submitted.text).toBe('FULL_FALLBACK_PLAIN_TEXT_R4');
    // Prewarmed image stayed intact; failed .txt chip was cleanly removed before fallback submit!
    expect(submitted.files).toEqual(['user-screenshot.png']);
  });

  it('falls back seamlessly on AI Studio when attachment paste/file-input is ignored', async () => {
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body>
        <ms-chat-turn data-turn-role="User"><div class="user-prompt-container">Hi</div></ms-chat-turn>
        <ms-chat-turn data-turn-role="Model"><div class="model-prompt-container">Hello</div></ms-chat-turn>
        <ms-prompt-box>
          <textarea class="textarea" aria-label="Enter a prompt"></textarea>
          <ms-run-button><button type="button" aria-label="Run">Run</button></ms-run-button>
        </ms-prompt-box>
      </body></html>`,
      { url: 'https://aistudio.google.com/prompts/testatt2' },
    );
    const doc = dom.window.document as Document;
    const textarea = doc.querySelector<HTMLTextAreaElement>('textarea')!;
    const runBtn = doc.querySelector<HTMLButtonElement>('button[aria-label="Run"]')!;
    let submitted = '';
    runBtn.addEventListener('click', () => {
      submitted = (textarea.value || textarea.textContent || '').trim();
      textarea.value = '';
      textarea.textContent = '';
    });

    const outcome = await sendMessageToAIStudio(
      doc,
      'STUB_TEXT_AISTUDIO',
      { documentId: 'doc_ai', conversationKey: 'aistudio:prompt:testatt2' },
      {
        documentId: 'doc_ai',
        getHref: () => dom.window.location.href,
        attachment: {
          filename: 'gcb-results-r5.txt',
          content: '{"v":1}',
          mimeType: 'text/plain',
          fallbackFullText: 'AISTUDIO_FALLBACK_FULL_TEXT',
        },
        attachmentSettleTimeoutMs: 120,
      },
    );

    expect(outcome.receipt.ok).toBe(true);
    expect(outcome.receipt.attachmentFallbackUsed).toBe(true);
    expect(submitted).toBe('AISTUDIO_FALLBACK_FULL_TEXT');

    // Also verify removeNewlyAttachedTextChip is a safe no-op when count <= baseline
    const noop = await removeNewlyAttachedTextChip(doc, 'missing.txt', 0);
    expect(noop.removed).toBe(false);
  });
});
