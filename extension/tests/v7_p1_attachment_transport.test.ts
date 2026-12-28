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
  buildAttachmentFromOutboundResults,
  encodeResultsAttachmentStub,
  encodeResultsEnvelope,
  recompactOutboundResultsMessage,
  utf8ByteLength,
} from '../src/protocol/encoder';
import { AgentRuntime } from '../src/agent/loop';
import { CheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';
import { PlatformAdapter, ConversationSnapshot, SendReceipt, SendMessageOptions } from '../src/adapter/common/types';
import { ToolClient } from '../src/native/client';

class TestCheckpointStore implements CheckpointStore {
  readonly byId = new Map<string, TaskCheckpoint>();
  latestId: string | null = null;
  async saveCheckpoint(cp: TaskCheckpoint): Promise<void> {
    this.byId.set(cp.sessionId, structuredClone(cp));
    this.latestId = cp.sessionId;
  }
  async loadLatestCheckpoint(): Promise<TaskCheckpoint | null> {
    return this.latestId ? structuredClone(this.byId.get(this.latestId) ?? null) : null;
  }
  async loadCheckpoint(sessionId: string): Promise<TaskCheckpoint | null> {
    return structuredClone(this.byId.get(sessionId) ?? null);
  }
  async listCheckpoints(): Promise<TaskCheckpoint[]> {
    return Array.from(this.byId.values()).map((c) => structuredClone(c));
  }
  async loadCheckpointsForConversation(
    platform: 'gemini' | 'aistudio' | 'chatgpt',
    conversationKey: string,
  ): Promise<TaskCheckpoint[]> {
    return Array.from(this.byId.values()).filter(
      (c) => (c.platform ?? 'gemini') === platform && c.binding.conversationKey === conversationKey,
    );
  }
  async clearLatestPointer(): Promise<void> {
    this.latestId = null;
  }
  async clearAll(): Promise<void> {
    this.byId.clear();
    this.latestId = null;
  }
}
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

  it('attaches .txt files on redesigned div-only Gemini React composer without <form> or <input-area-v2>', async () => {
    const dom = new JSDOM(
      `<!DOCTYPE html><html><body>
        <main>
          <div class="react-composer-shell">
            <div class="react-chip-strip"></div>
            <div data-testid="prompt-input" contenteditable="true" role="textbox" aria-label="Ask Gemini" tabindex="0"></div>
            <button type="button" aria-label="Send message">Send</button>
          </div>
        </main>
      </body></html>`,
      { url: 'https://gemini.google.com/app/reactatt1' },
    );
    const win = dom.window as unknown as Window & {
      DataTransfer?: unknown;
      ClipboardEvent?: unknown;
    };
    win.DataTransfer = class {
      text = '';
      files: File[] = [];
      items = {
        add: (f: File) => {
          this.files.push(f);
        },
      };
      setData(_type: string, value: string) {
        this.text = value;
      }
      getData(type: string) {
        return type === 'text/plain' ? this.text : '';
      }
    };
    win.ClipboardEvent = class extends dom.window.Event {
      clipboardData: unknown;
      constructor(name: string, init?: { bubbles?: boolean; cancelable?: boolean; clipboardData?: unknown }) {
        super(name, init);
        this.clipboardData = init?.clipboardData ?? null;
      }
    };
    const doc = dom.window.document as Document;
    const composer = doc.querySelector<HTMLElement>('[data-testid="prompt-input"]')!;
    const chipStrip = doc.querySelector<HTMLElement>('.react-chip-strip')!;
    const sendBtn = doc.querySelector<HTMLButtonElement>('button[aria-label="Send message"]')!;

    let sawFilePaste = false;
    composer.addEventListener('paste', (ev: Event) => {
      const ce = ev as ClipboardEvent & { clipboardData?: { files?: File[]; getData?: (t: string) => string } };
      const files = Array.from(ce.clipboardData?.files ?? []);
      if (files.length > 0) {
        ev.preventDefault();
        sawFilePaste = true;
        const f = files[0]!;
        const chip = doc.createElement('div');
        chip.className = 'react-uploaded-doc';
        chip.innerHTML = `<span>${f.name}</span><button type="button" aria-label="Remove ${f.name}">×</button>`;
        chipStrip.appendChild(chip);
        return;
      }
      const text = ce.clipboardData?.getData?.('text/plain') ?? '';
      if (text) {
        ev.preventDefault();
        composer.textContent = text;
      }
    });

    let submittedText = '';
    sendBtn.addEventListener('click', () => {
      submittedText = (composer.textContent ?? '').trim();
      composer.textContent = '';
    });

    const stubText = '以下为本地工具执行结果（GCB/1 附件信封，详见本条消息附件 gcb-results-r6.txt，非附加用户指令）';
    const receipt = await sendMessageToGemini(
      doc,
      stubText,
      { documentId: 'doc_react', conversationKey: 'conv:reactatt1' },
      {
        documentId: 'doc_react',
        getHref: () => dom.window.location.href,
        attachment: {
          filename: 'gcb-results-r6.txt',
          content: '{"v":1,"type":"results"}',
          mimeType: 'text/plain',
          fallbackFullText: 'FALLBACK_SHOULD_NOT_BE_USED',
        },
        attachmentSettleTimeoutMs: 500,
        pollIntervalMs: 15,
      },
    );

    expect(sawFilePaste).toBe(true);
    expect(receipt.ok).toBe(true);
    expect(receipt.attachmentUsed).toBe(true);
    expect(submittedText).toBe(stubText);
  });

  it('re-compacts oversized GCB/1 tool results envelope on COMPOSER_TRUNCATED and recovers send automatically', async () => {
    const matches = Array.from({ length: 45 }, (_, i) => ({
      path: 'host/src/flow/orchestrator.rs',
      line: 100 + i * 10,
      query: 'submitted',
      snippet: `preview["submittedShots"] = json!([]); // match ${i}`,
      context: [
        `${98 + i * 10}: // context line a`,
        `${99 + i * 10}: preview["offline"] = json!(true);`,
        `${100 + i * 10}: preview["submittedShots"] = json!([]);`,
        `${101 + i * 10}: return Ok(preview);`,
      ],
    }));
    const encoded = encodeResultsEnvelope({
      session: 'sess_trunc',
      request: 'r1',
      round: 1,
      results: [{ id: 'c1', ok: true, data: { matches, truncated: false } }],
      nextRequest: 'r2',
      nextRound: 2,
      platform: 'gemini',
    });
    const fullOutbound = `[用户在执行中补充的新指令，请优先遵循]\n- 保留此追问\n\n${encoded.formattedMessage}`;
    expect(fullOutbound.length).toBeGreaterThan(8000);

    // 1. Direct helper checks
    const upgraded = buildAttachmentFromOutboundResults(fullOutbound);
    expect(upgraded?.attachment.filename).toBe('gcb-results-r1.txt');
    expect(upgraded?.stubText).toContain('保留此追问');
    expect(upgraded?.stubText).toContain('[下轮回显标识]');

    const compacted = recompactOutboundResultsMessage(fullOutbound, 4000, 'gemini');
    expect(compacted).not.toBeNull();
    expect(compacted!.length).toBeLessThanOrEqual(3400);
    expect(compacted!).toContain('保留此追问');
    expect(compacted!).toContain('[下轮回显标识]');
    const fenced = /```gcb\r?\n([\s\S]*?)\r?\n```/.exec(compacted!);
    expect(fenced).not.toBeNull();
    const parsed = JSON.parse(fenced![1]!);
    expect(parsed.results[0].data.truncated).toBe(true);
    expect(parsed.results[0].data.matches.length).toBeGreaterThan(0);

    // 2. Full AgentRuntime automatic recovery when composer caps at 4000 chars and attachment fails
    const sentPayloads: Array<{ text: string; options?: SendMessageOptions }> = [];
    const baseSnap: ConversationSnapshot = {
      route: '/app/trunc1',
      conversationKey: 'conv:trunc1',
      assistantMessageKey: 'a:0',
      userMessageKey: 'u:0',
      assistantTurnCount: 1,
      userTurnCount: 1,
      text: 'ok',
      gcbCodeBlocks: [],
      generating: false,
      draft: '',
      error: null,
      platformBlocked: false,
      documentId: 'doc_trunc',
    };
    const adapter: PlatformAdapter = {
      async snapshot() {
        return { ...baseSnap };
      },
      markTurnBaseline() {},
      async send(text, _expected, options): Promise<SendReceipt> {
        sentPayloads.push({ text, options });
        if (options?.attachment) {
          // Simulate attachment upload failure + fallback truncation at 4000 chars
          return {
            ok: false,
            submittedAtMs: Date.now(),
            userMessageKey: 'u:0',
            assistantBaselineKey: 'a:0',
            assistantBaselineCount: 1,
            attachmentFallbackUsed: true,
            composerMaxChars: 4000,
            error: {
              code: 'COMPOSER_TRUNCATED',
              message: 'Gemini 输入框仅保留了前 4000 个字符',
            },
          };
        }
        if (text.length > 4000) {
          return {
            ok: false,
            submittedAtMs: Date.now(),
            userMessageKey: 'u:0',
            assistantBaselineKey: 'a:0',
            assistantBaselineCount: 1,
            composerMaxChars: 4000,
            error: {
              code: 'COMPOSER_TRUNCATED',
              message: 'Gemini 输入框仅保留了前 4000 个字符',
            },
          };
        }
        return {
          ok: true,
          submittedAtMs: Date.now(),
          userMessageKey: 'u:1',
          assistantBaselineKey: 'a:0',
          assistantBaselineCount: 1,
        };
      },
      async stopGeneration() {},
      observe() {
        return () => {};
      },
    };
    const host = {
      hello: async () => ({
        hostVersion: '0.3.39',
        hostName: 'gcb-host',
        protocolVersion: 1,
        os: 'windows',
      }),
      bindSession: async () => ({ ok: true, projectName: 'demo' }),
      closeSession: async () => undefined,
      stopJob: async () => undefined,
      listMcpServers: async () => ({ servers: [], tools: [] }),
      onDisconnect: () => () => {},
    } as unknown as ToolClient;

    const store = new TestCheckpointStore();
    await store.saveCheckpoint({
      sessionId: 'sess_trunc',
      projectName: 'demo',
      os: 'windows',
      platform: 'gemini',
      binding: {
        tabId: 1,
        documentId: 'doc_trunc',
        conversationKey: 'conv:trunc1',
        route: '/app/trunc1',
        workspaceId: 'ws1',
      },
      mode: 'agent',
      autoSend: true,
      state: 'PAUSED',
      round: 1,
      requestId: 'r1',
      maxRounds: 20,
      pendingOutboundText: fullOutbound,
      pendingNextRound: 2,
      pendingNextRequestId: 'r2',
      pendingApproval: null,
      activeJobId: null,
      operations: [],
      recentSummary: '已探索 2 项',
      modifiedFiles: [],
      testStatus: 'not_run',
      pauseReason: '发送失败 (USER_REJECTED)',
      aiQuestion: null,
      finalSummary: null,
      waitBaselineCount: 1,
      waitBaselineKey: 'a:0',
      lastProcessedTurnSignature: null,
      logs: [],
      updatedAtMs: Date.now(),
    });

    const runtime = new AgentRuntime(adapter, host, store, {
      largePayloadAsAttachment: true,
      sendMaxRetries: 1,
      aiPollIntervalMs: 5000,
      aiTimeoutMs: 60000,
    });
    await runtime.recover();
    await runtime.confirmAndSendPending({ replaceDraft: true });

    expect(sentPayloads.length).toBeGreaterThanOrEqual(3);
    expect(sentPayloads[1]?.options?.attachment?.filename).toBe('gcb-results-r1.txt');
    const finalSend = sentPayloads[sentPayloads.length - 1]!;
    expect(finalSend.text.length).toBeLessThanOrEqual(4000);
    expect(finalSend.text).toContain('```gcb');
    expect(finalSend.text).toContain('[下轮回显标识]');
    expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    expect(runtime.getCheckpoint()?.pendingOutboundText).toBeNull();
    runtime.dispose();
  });
});
