// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  nudgeComposerInput,
  populateComposer,
  readComposerInputText,
} from '../src/adapter/common/payload';
import { readComposerDraft, readDomSnapshot } from '../src/adapter/gemini/reader';
import { sendMessageToGemini } from '../src/adapter/gemini/sender';
import {
  classifyDomUserTurn,
  mergeConversationCheckpoints,
  reconcileCheckpointWithDomTranscript,
  repairLeakedDomUserMessages,
} from '../src/storage/history-sync';
import { ChatMessage, TaskCheckpoint } from '../src/storage/indexeddb';
import { groupChatTimelineSegments } from '../src/workbench/timeline';
import { buildCheckpointHandoffPrompt } from '../src/agent/loop';

const USER_PROMPT = '把readme里面虚头巴脑的去掉，要求：实实在在，通俗易懂！！';
const CORRUPTED_DUPLICATED_R11 =
  '把readme里面虚头巴脑的去掉，要求：实实在在，通俗易懂！！[本轮标识] v=1 | session="s-mxo6uiiv-g59i" | request="r11" | round=11请继续在同一条回复末尾输出唯一 1 个完整闭合的 ```gcb 代码块（calls / ask / done）并严格回显本轮标识；切勿仅输出纯文本行动预告而不附带代码块。[用户追问 · 请在当前会话上下文基础上继续]\n\n把readme里面虚头巴脑的去掉，要求：实实在在，通俗易懂！！\n\n[本轮标识] v=1 | session="s-mxo6uiiv-g59i" | request="r11" | round=11\n\n请继续在同一条回复末尾输出唯一 1 个完整闭合的 ```gcb 代码块（calls / ask / done）并严格回显本轮标识；切勿仅输出纯文本行动预告而不附带代码块。';

const MISSING_HEADER_SINGLE_R11 =
  '把readme里面虚头巴脑的去掉，要求：实实在在，通俗易懂！！[本轮标识] v=1 | session="s-mxo6uiiv-g59i" | request="r11" | round=11请继续在同一条回复末尾输出唯一 1 个完整闭合的 ```gcb 代码块（calls / ask / done）并严格回显本轮标识；切勿仅输出纯文本行动预告而不附带代码块。';

function makeBaseCheckpoint(messages: ChatMessage[]): TaskCheckpoint {
  return {
    sessionId: 's-mxo6uiiv-g59i',
    projectName: 'gemini-coding-bridge',
    os: 'windows',
    platform: 'gemini',
    binding: {
      tabId: 10,
      documentId: 'doc-1',
      conversationKey: 'conv:9e8d856b3217726e',
      route: '/app/9e8d856b3217726e',
      workspaceId: 'ws-1',
    },
    mode: 'agent',
    autoSend: true,
    state: 'PAUSED',
    round: 13,
    maxRounds: 0,
    requestId: 'r13',
    pendingOutboundText: null,
    pendingNextRequestId: null,
    pendingNextRound: null,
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
    messages,
    updatedAtMs: 1_797_313_521_119,
  };
}

describe('Leaked GCB user turn unwrapping, deduplication, and composer guard', () => {
  it('unwraps corrupted/duplicated and header-stripped GCB follow-up prompts without touching normal prose', () => {
    expect(classifyDomUserTurn(CORRUPTED_DUPLICATED_R11)).toMatchObject({
      isInternalGcbEnvelope: false,
      extractedUserPrompt: USER_PROMPT,
      hasGcbWrapper: true,
    });

    expect(classifyDomUserTurn(MISSING_HEADER_SINGLE_R11)).toMatchObject({
      isInternalGcbEnvelope: false,
      extractedUserPrompt: USER_PROMPT,
      hasGcbWrapper: true,
    });

    // Empty body follow-up wrapper should be treated as internal envelope, not leaked verbatim
    expect(
      classifyDomUserTurn(
        '[用户追问 · 请在当前会话上下文基础上继续]\n\n[本轮标识] v=1 | session="s-1" | request="r2" | round=2\n请继续在同一条回复末尾输出唯一 1 个完整闭合的 ```gcb 代码块。',
      ),
    ).toMatchObject({
      isInternalGcbEnvelope: true,
      hasGcbWrapper: true,
    });

    // File-lock note prepended to a follow-up prompt unwraps to the clean user prompt
    expect(
      classifyDomUserTurn(
        '[文件锁冲突处理确认]\n上一轮对被并行会话锁定的文件的修改已暂停。\n\n[用户追问 · 请在当前会话上下文基础上继续]\n先处理 README\n\n[本轮标识] v=1 | session="s-1" | request="r5" | round=5\n请继续在同一条回复末尾输出唯一 1 个完整闭合的 ```gcb 代码块。',
      ),
    ).toMatchObject({
      isInternalGcbEnvelope: false,
      extractedUserPrompt: '先处理 README',
      hasGcbWrapper: true,
    });

    // Duplicated internal drift reminder stays filtered as internal envelope
    expect(
      classifyDomUserTurn(
        '[本轮标识] v=1 | session="s-1" | request="r12" | round=12\n[协议自愈提醒 · 格式补充 (DRIFT_MISSING_ENVELOPE 1/2)]\n[本轮标识] v=1 | session="s-1" | request="r12" | round=12\n[内置本地工具签名]',
      ),
    ).toMatchObject({
      isInternalGcbEnvelope: true,
      hasGcbWrapper: true,
    });

    // Normal user prose mentioning `[本轮标识]` without GCB trailer must remain untouched
    const normalProse =
      '帮我排查为什么出现 [本轮标识] v=1 | session="s-1" | request="r1" | round=1 这个显示问题';
    expect(classifyDomUserTurn(normalProse)).toMatchObject({
      isInternalGcbEnvelope: false,
      extractedUserPrompt: normalProse,
      hasGcbWrapper: false,
    });
  });

  it('prevents DOM reconciliation from duplicating a <32-char user turn when DOM holds a corrupted GCB follow-up', () => {
    const baseCp = makeBaseCheckpoint([
      {
        id: 'msg-done-10',
        role: 'assistant',
        round: 10,
        timestampMs: 1000,
        domMessageKey: 'a:idx-9:len-1468',
        parts: [
          { kind: 'text', text: '结论完成。' },
          { kind: 'walkthrough', summary: '已完成检查', modifiedFiles: [], testStatus: 'passed', rounds: 10 },
        ],
      },
      {
        id: 'msg-u-r11',
        role: 'user',
        round: 11,
        timestampMs: 2000,
        parts: [{ kind: 'text', text: USER_PROMPT }],
      },
      {
        id: 'msg-drift-r11',
        role: 'assistant',
        round: 11,
        timestampMs: 3000,
        isDriftRecoveryProse: true,
        parts: [{ kind: 'text', text: 'Thinking…' }],
      },
      {
        id: 'msg-drift-r12',
        role: 'assistant',
        round: 12,
        timestampMs: 4000,
        isDriftRecoveryProse: true,
        parts: [{ kind: 'text', text: 'Thinking…' }],
      },
      {
        id: 'msg-drift-r13',
        role: 'assistant',
        round: 13,
        timestampMs: 5000,
        isDriftRecoveryProse: true,
        parts: [{ kind: 'text', text: 'Thinking…' }],
      },
    ]);

    // Simulate even a stale content script passing isInternalGcbEnvelope=false + unstripped rawText
    const res = reconcileCheckpointWithDomTranscript(
      baseCp,
      {
        route: '/app/9e8d856b3217726e',
        conversationKey: 'conv:9e8d856b3217726e',
        documentId: 'doc-1',
        generating: false,
        turns: [
          {
            role: 'assistant',
            index: 9,
            messageKey: 'a:idx-9:len-1468',
            rawText: '结论完成。',
            displayProse: '结论完成。',
            gcbCodeBlocks: [],
          },
          {
            role: 'user',
            index: 10,
            messageKey: 'u:idx-10:len-421',
            rawText: CORRUPTED_DUPLICATED_R11,
            isInternalGcbEnvelope: false,
            extractedUserPrompt: CORRUPTED_DUPLICATED_R11,
          },
          {
            role: 'assistant',
            index: 10,
            messageKey: 'a:idx-10:len-737',
            rawText: '核查 README 相关单测约束。',
            displayProse: '核查 README 相关单测约束。',
            gcbCodeBlocks: [],
          },
        ],
      },
      {
        platform: 'gemini',
        tabId: 10,
        workspaceId: 'ws-1',
        projectName: 'gemini-coding-bridge',
        os: 'windows',
        mode: 'agent',
        autoSend: true,
        nowMs: 10_000,
      },
    );

    const userMsgs = (res.checkpoint?.messages ?? []).filter((m) => m.role === 'user');
    expect(userMsgs).toHaveLength(1);
    expect(userMsgs[0]!.id).toBe('msg-u-r11');
    expect(userMsgs[0]!.domMessageKey).toBe('u:idx-10:len-421');
    expect((userMsgs[0]!.parts[0] as { kind: 'text'; text: string }).text).toBe(USER_PROMPT);
  });

  it('retroactively repairs already-persisted leaked msg-dom-u-* turns in history-sync, timeline, and handoff prompts', () => {
    const persistedMessages: ChatMessage[] = [
      {
        id: 'msg-u-mxo95ofo',
        role: 'user',
        round: 11,
        timestampMs: 1000,
        parts: [{ kind: 'text', text: USER_PROMPT }],
      },
      {
        id: 'msg-drift-r11',
        role: 'assistant',
        round: 11,
        timestampMs: 2000,
        isDriftRecoveryProse: true,
        parts: [{ kind: 'text', text: 'Thinking…' }],
      },
      {
        id: 'msg-drift-r12',
        role: 'assistant',
        round: 12,
        timestampMs: 3000,
        isDriftRecoveryProse: true,
        parts: [{ kind: 'text', text: 'Thinking…' }],
      },
      {
        id: 'msg-drift-r13',
        role: 'assistant',
        round: 13,
        timestampMs: 4000,
        isDriftRecoveryProse: true,
        parts: [{ kind: 'text', text: 'Thinking…' }],
      },
      {
        id: 'msg-dom-u-3217726e-mxoa2cin-11',
        role: 'user',
        round: 14,
        timestampMs: 5000,
        domMessageKey: 'u:idx-10:len-421',
        parts: [{ kind: 'text', text: CORRUPTED_DUPLICATED_R11 }],
      },
      {
        id: 'msg-dom-u-leaked-reminder',
        role: 'user',
        round: 14,
        timestampMs: 5500,
        domMessageKey: 'u:idx-11:len-200',
        parts: [
          {
            kind: 'text',
            text: '[协议自愈提醒 · 格式补充]\n[本轮标识] v=1 | session="s-mxo6uiiv-g59i" | request="r12" | round=12',
          },
        ],
      },
      {
        id: 'msg-dom-a-12',
        role: 'assistant',
        round: 14,
        timestampMs: 6000,
        domMessageKey: 'a:idx-10:len-737',
        parts: [{ kind: 'text', text: '核查 README 相关单测约束。' }],
      },
    ];

    // 1. Direct repair removes duplicate leaked user message & internal reminder, transferring domMessageKey
    const repaired = repairLeakedDomUserMessages(persistedMessages);
    expect(repaired.changed).toBe(true);
    const repairedUsers = repaired.messages.filter((m) => m.role === 'user');
    expect(repairedUsers).toHaveLength(1);
    expect(repairedUsers[0]!.id).toBe('msg-u-mxo95ofo');
    expect(repairedUsers[0]!.domMessageKey).toBe('u:idx-10:len-421');

    // 2. Single-checkpoint mergeConversationCheckpoints heals persisted corruption
    const merged = mergeConversationCheckpoints([makeBaseCheckpoint(persistedMessages)]);
    expect(merged?.changed).toBe(true);
    expect(merged?.checkpoint.messages?.filter((m) => m.role === 'user')).toHaveLength(1);

    // 3. Timeline grouping omits the leaked duplicate bubble immediately without waiting for DOM sync
    const segments = groupChatTimelineSegments(persistedMessages);
    expect(segments).toHaveLength(1);
    expect(segments[0]!.userMessage?.id).toBe('msg-u-mxo95ofo');
    expect(segments[0]!.finalMessages.map((m) => m.id)).toEqual([
      'msg-drift-r11',
      'msg-drift-r12',
      'msg-drift-r13',
      'msg-dom-a-12',
    ]);

    // 4. Standalone DOM-backfilled wrapped turn (without preceding msg-u-*) is unwrapped cleanly
    const standalone = repairLeakedDomUserMessages([
      {
        id: 'msg-dom-u-only',
        role: 'user',
        round: 1,
        timestampMs: 1000,
        domMessageKey: 'u:idx-0:len-421',
        parts: [{ kind: 'text', text: CORRUPTED_DUPLICATED_R11 }],
      },
    ]);
    expect(standalone.changed).toBe(true);
    expect(standalone.messages).toHaveLength(1);
    expect((standalone.messages[0]!.parts[0] as { kind: 'text'; text: string }).text).toBe(
      USER_PROMPT,
    );

    // 5. Genuine repeated clean user prompts ("继续" twice) are never dropped
    const repeatedClean = repairLeakedDomUserMessages([
      { id: 'u1', role: 'user', round: 1, timestampMs: 1000, parts: [{ kind: 'text', text: '继续' }] },
      { id: 'u2', role: 'user', round: 2, timestampMs: 2000, parts: [{ kind: 'text', text: '继续' }] },
    ]);
    expect(repeatedClean.changed).toBe(false);
    expect(repeatedClean.messages).toHaveLength(2);

    // 6. Handoff prompt builder unwraps leaked GCB wrapper instead of echoing `[本轮标识]`
    const handoff = buildCheckpointHandoffPrompt(
      makeBaseCheckpoint([
        {
          id: 'msg-dom-u-only',
          role: 'user',
          round: 1,
          timestampMs: 1000,
          parts: [{ kind: 'text', text: CORRUPTED_DUPLICATED_R11 }],
        },
      ]),
    );
    expect(handoff).toContain(USER_PROMPT);
    expect(handoff).not.toContain('[本轮标识]');
    expect(handoff).not.toContain('[用户追问');
  });

  it('preserves Quill paragraph newlines when reading draft and clears multi-paragraph content before execCommand insertText', () => {
    document.body.innerHTML = `
      <rich-textarea>
        <div id="quill" class="ql-editor" contenteditable="true" role="textbox">
          <p>[用户追问 · 请在当前会话上下文基础上继续]</p>
          <p>${USER_PROMPT}</p>
          <p><br></p>
          <p>[本轮标识] v=1 | session="s-1" | request="r11" | round=11</p>
        </div>
      </rich-textarea>
    `;
    const quill = document.getElementById('quill')!;
    const read = readComposerInputText(quill);
    expect(read).toBe(
      `[用户追问 · 请在当前会话上下文基础上继续]\n${USER_PROMPT}\n\n[本轮标识] v=1 | session="s-1" | request="r11" | round=11`,
    );
    expect(readComposerDraft(document)).toBe(read);
    expect(readDomSnapshot(document, 'https://gemini.google.com/app/abc123', 'doc-q1').draft).toBe(
      read,
    );

    // Empty Quill placeholder `<p><br></p>` reads as empty string
    quill.innerHTML = '<p><br></p>';
    expect(readComposerInputText(quill)).toBe('');

    // Simulate broken Quill execCommand behavior where `insertText` appends unless cleared first
    quill.innerHTML = `<p>stale-line-1</p><p>stale-line-2</p>`;
    const origExecCommand = document.execCommand;
    const execSpy = vi.fn((cmd: string, _showUi?: boolean, val?: string) => {
      if (cmd === 'delete') {
        // Simulate partial Quill delete leaving a residual paragraph!
        quill.innerHTML = '<p>residual-fragment</p>';
        return true;
      }
      if (cmd === 'insertText') {
        const p = document.createElement('p');
        p.textContent = val ?? '';
        quill.appendChild(p);
        return true;
      }
      return true;
    });
    Object.defineProperty(document, 'execCommand', { value: execSpy, configurable: true });
    try {
      const targetPayload = `[用户追问 · 请在当前会话上下文基础上继续]\n${USER_PROMPT}`;
      populateComposer(document, quill, targetPayload);
      expect(readComposerInputText(quill)).toBe(targetPayload);

      // Subsequent nudgeComposerInput must also stay single-copy (never duplicate!)
      nudgeComposerInput(document, quill, targetPayload);
      expect(readComposerInputText(quill)).toBe(targetPayload);
    } finally {
      Object.defineProperty(document, 'execCommand', {
        value: origExecCommand,
        configurable: true,
      });
    }
  });

  it('repairs a corrupted/duplicated composer draft in sendMessageToGemini before clicking Send', async () => {
    window.history.replaceState({}, '', '/app/9e8d856b3217726e');
    document.body.innerHTML = `
      <main>
        <div id="conv"></div>
        <div class="input-area-container">
          <rich-textarea>
            <div id="box" class="ql-editor" contenteditable="true" role="textbox"></div>
          </rich-textarea>
          <button id="send-btn" class="send-button" aria-label="Send message">Send</button>
        </div>
      </main>
    `;
    const box = document.getElementById('box')!;
    const sendBtn = document.getElementById('send-btn') as HTMLButtonElement;
    // Start with a corrupted/duplicated leftover draft while full-screen workbench passes replaceDraft: true
    box.innerHTML = `<p>${CORRUPTED_DUPLICATED_R11}</p>`;

    let submittedText = '';
    sendBtn.addEventListener('click', () => {
      submittedText = readComposerInputText(box);
      const u = document.createElement('user-query');
      u.textContent = submittedText;
      document.getElementById('conv')!.appendChild(u);
      box.innerHTML = '<p><br></p>';
    });

    const cleanTarget = [
      '[用户追问 · 请在当前会话上下文基础上继续]',
      USER_PROMPT,
      '',
      '[本轮标识] v=1 | session="s-mxo6uiiv-g59i" | request="r11" | round=11',
      '请继续在同一条回复末尾输出唯一 1 个完整闭合的 ```gcb 代码块（calls / ask / done）并严格回显本轮标识；切勿仅输出纯文本行动预告而不附带代码块。',
    ].join('\n');

    const receipt = await sendMessageToGemini(
      document,
      cleanTarget,
      { documentId: 'doc-clean-1', conversationKey: 'conv:9e8d856b3217726e' },
      {
        documentId: 'doc-clean-1',
        getHref: () => window.location.href,
        replaceDraft: true,
        pollIntervalMs: 15,
        clickConfirmTimeoutMs: 60,
        sendWaitTimeoutMs: 500,
      },
    );

    expect(receipt.ok).toBe(true);
    expect(submittedText).toBe(cleanTarget);
    expect(submittedText.split('[本轮标识]').length - 1).toBe(1);
  });
});
