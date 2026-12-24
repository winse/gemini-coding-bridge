// @vitest-environment jsdom
import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';
import { AdapterEvent, ConversationSnapshot, PlatformAdapter, SendReceipt } from '../src/adapter/common/types';
import { AgentRuntime, buildCheckpointHandoffPrompt } from '../src/agent/loop';
import { AutonomousLoopGuard } from '../src/agent/loop-guard';
import { ToolClient } from '../src/native/client';
import {
  buildAutoPlainTextReminderPrompt,
  isLikelyCompletedProseWithoutDone,
} from '../src/protocol/drift-detector';
import { encodeResultsEnvelope } from '../src/protocol/encoder';
import {
  buildProtocolReminderPrompt,
  isAnyModelCapabilityRefusal,
  isLikelyModelRefusal,
  isTransientCapabilityDisclaimer,
} from '../src/protocol/prompt';
import { classifyDomUserTurn } from '../src/storage/history-sync';
import { ChatMessage, IndexedDbCheckpointStore, TaskCheckpoint } from '../src/storage/indexeddb';
import {
  buildProcessNarrativeUnits,
  classifyCollapsedAssistantReply,
  groupChatTimelineSegments,
  isSubstantiveDriftReport,
} from '../src/workbench/timeline';

function makeController(): WorkbenchController {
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
  };
}

function makeCheckpoint(overrides: Partial<TaskCheckpoint>): TaskCheckpoint {
  return {
    sessionId: 's-drift-fold',
    projectName: 'gemini-coding-bridge',
    os: 'windows',
    binding: { tabId: 1, documentId: 'd1', conversationKey: 'conv:1', workspaceId: 'ws-1' },
    mode: 'agent',
    autoSend: true,
    state: 'WAIT_AI',
    round: 10,
    maxRounds: 60,
    requestId: 'r10',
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
    messages: [],
    updatedAtMs: 1_700_000_100_000,
    ...overrides,
  };
}

describe('transient capability disclaimer detection, nudge framing, and Workbench folding', () => {
  it('detects Chinese and English text-AI disclaimers while ignoring quoted mentions and long reports', () => {
    expect(isTransientCapabilityDisclaimer('我是一个文本 AI，这超出了我的能力范围。')).toBe(true);
    expect(isTransientCapabilityDisclaimer('我只是一个纯文本AI，无法执行此操作。')).toBe(true);
    expect(isTransientCapabilityDisclaimer('我只是一个文本 AI，在这方面没法帮到你。')).toBe(true);
    expect(
      isTransientCapabilityDisclaimer('我只会生成文本，你提出的问题超出了我的程序逻辑范畴。'),
    ).toBe(true);
    expect(
      isAnyModelCapabilityRefusal('我只会生成文本，你提出的问题超出了我的程序逻辑范畴。'),
    ).toBe(true);
    expect(isLikelyModelRefusal('我无法提供这方面的帮助，因为我只是一个语言模型。')).toBe(true);
    expect(isLikelyModelRefusal('我无法协助完成此项操作，因为我只是一个语言模型。')).toBe(true);
    expect(
      isLikelyModelRefusal('我只是一个语言模型，不具备这方面的信息或能力，因此没法帮到你。'),
    ).toBe(true);
    expect(isLikelyModelRefusal('我只是一个语言模型，不具备这方面的信息或能力。')).toBe(true);
    expect(isTransientCapabilityDisclaimer('抱歉，这超出了我的能力范围。')).toBe(true);
    expect(isTransientCapabilityDisclaimer('我目前无法直接修改你的本地文件。')).toBe(true);
    expect(
      isTransientCapabilityDisclaimer("I'm a text-based AI, and that is beyond my capabilities."),
    ).toBe(true);
    expect(
      isTransientCapabilityDisclaimer(
        'I can only generate text, and your request is outside my programming.',
      ),
    ).toBe(true);
    expect(
      isTransientCapabilityDisclaimer('I cannot directly modify your local files.'),
    ).toBe(true);
    expect(
      isLikelyModelRefusal("I cannot help with that because I'm just a language model."),
    ).toBe(true);
    expect(
      isLikelyModelRefusal(
        "I'm just a language model and don't have the information or ability to help with that.",
      ),
    ).toBe(true);

    // Negative guards: quoted examples, inline code, fenced code, long reports, ordinary prose
    expect(
      isTransientCapabilityDisclaimer('已折叠 `我是一个文本 AI，这超出了我的能力范围。` 误报回复。'),
    ).toBe(false);
    expect(
      isTransientCapabilityDisclaimer(
        '已折叠 `我只会生成文本，你提出的问题超出了我的程序逻辑范畴。` 误报回复。',
      ),
    ).toBe(false);
    expect(
      isTransientCapabilityDisclaimer('已新增对「我是一个文本 AI，这超出了我的能力范围。」的识别。'),
    ).toBe(false);
    expect(
      isTransientCapabilityDisclaimer('当模型回复“这超出了我的能力范围”时自动折叠。'),
    ).toBe(false);
    expect(
      isTransientCapabilityDisclaimer('```\n我是一个文本 AI，这超出了我的能力范围。\n```'),
    ).toBe(false);
    expect(
      isTransientCapabilityDisclaimer('该重构超出了本次任务范围，建议后续拆分处理。'),
    ).toBe(false);
    expect(
      isTransientCapabilityDisclaimer(`长篇说明：${'x'.repeat(450)} 这超出了我的能力范围。`),
    ).toBe(false);
    expect(
      isLikelyModelRefusal('已优化 `我只是一个语言模型，无法提供这方面的帮助。` 的展示。'),
    ).toBe(false);
    expect(isLikelyCompletedProseWithoutDone('我是一个文本 AI，这超出了我的能力范围。')).toBe(
      false,
    );
  });

  it('places the convergence nudge after the GCB/1 results envelope and filters legacy prefixes in history sync', () => {
    const guard = new AutonomousLoopGuard(3, 3, 6, 2, 12);
    let firedNudge: string | undefined;
    for (let i = 1; i <= 12; i += 1) {
      const verdict = guard.recordToolBatch(
        [{ id: `c${i}`, name: 'read_files', args: { files: [{ path: `src/file_${i}.ts` }] } }],
        false,
        [],
        { readOnlyContext: false },
      );
      expect(verdict.tripped).toBe(false);
      if (verdict.nudgeMessage) {
        firedNudge = verdict.nudgeMessage;
      }
    }
    expect(firedNudge).toContain('[系统节奏提醒]');
    expect(firedNudge).toContain('```gcb');
    expect(firedNudge).toContain('本机扩展执行');
    expect(firedNudge).not.toContain('距自动暂停');

    const { formattedMessage } = encodeResultsEnvelope({
      session: 's-1',
      request: 'r12',
      round: 12,
      nextRequest: 'r13',
      nextRound: 13,
      results: [{ id: 'c12', ok: true, data: { files: [] } }],
    });
    const envIdx = formattedMessage.indexOf('以下为本地工具执行结果（GCB/1');
    const nudgeIdx = formattedMessage.indexOf('[系统节奏提醒]');
    expect(envIdx).toBe(0);
    expect(nudgeIdx).toBeGreaterThan(envIdx);
    expect(classifyDomUserTurn(formattedMessage).isInternalGcbEnvelope).toBe(true);
    expect(
      classifyDomUserTurn('[系统节奏提醒] 你已连续只读探索 9 轮（被页面折叠截断）').isInternalGcbEnvelope,
    ).toBe(true);
  });

  it('builds a calm pure-text JSON recovery reminder for capability disclaimers without capability triggers', () => {
    const reminder = buildAutoPlainTextReminderPrompt({
      next: { session: 's-1', request: 'r11', round: 11 },
      attempt: 1,
      maxAttempts: 2,
      isEmptyReply: false,
      cleanProse: '我只会生成文本，你提出的问题超出了我的程序逻辑范畴。',
      priorAssistantProse: '准备修改 extension/entrypoints/workbench/style.css 的样式。',
      taskContext: '节点展开后的高度自适应高度！现在搞的太丑了！优化一下',
      projectName: 'gemini-coding-bridge',
      os: 'windows',
      enableSubagents: true,
    });
    expect(reminder).toContain('[格式提醒]');
    expect(reminder).toContain('纯文本助手');
    expect(reminder).toContain('节点展开后的高度自适应高度');
    expect(reminder).toContain('edit_files');
    expect(reminder).not.toContain('DRIFT_MISSING_ENVELOPE');
    expect(reminder).not.toContain('本地磁盘');
    expect(reminder).not.toContain('本机桥接扩展');
    expect(reminder).not.toContain('powershell');
    expect(classifyDomUserTurn(reminder).isInternalGcbEnvelope).toBe(true);
  });

  it('classifies collapsible replies accurately and never promotes capability refusals to finalMessages', () => {
    const baseTs = 1_700_000_000_000;
    const refusalMsg: ChatMessage = {
      id: 'msg-drift-r10',
      role: 'assistant',
      round: 10,
      timestampMs: baseTs + 10_000,
      isDriftRecoveryProse: true,
      parts: [{ kind: 'text', text: '我是一个文本 AI，这超出了我的能力范围。' }],
    };
    const shortDriftMsg: ChatMessage = {
      id: 'msg-drift-r11',
      role: 'assistant',
      round: 11,
      timestampMs: baseTs + 20_000,
      isDriftRecoveryProse: true,
      parts: [{ kind: 'text', text: '接下来读取 ui.ts 的上下文。' }],
    };
    const schemaErrMsg: ChatMessage = {
      id: 'msg-err-r12',
      role: 'assistant',
      round: 12,
      timestampMs: baseTs + 30_000,
      isDriftRecoveryProse: true,
      parts: [{ kind: 'text', text: '已生成变更块。' }],
    };
    const completedSummaryDrift: ChatMessage = {
      id: 'msg-drift-r13',
      role: 'assistant',
      round: 13,
      timestampMs: baseTs + 40_000,
      isDriftRecoveryProse: true,
      parts: [{ kind: 'text', text: '已完成全部修改，所有单元测试均已通过。' }],
    };
    const longReportText =
      '## 改动总结\n- 优化了左侧面板在窄视口下的抽屉交互与遮罩点击关闭逻辑\n- 补齐了 Esc 快捷键收起与宽屏恢复持久态\n- 运行了 typecheck、vitest 单元测试和 wxt build 全部通过。';
    const longReportDrift: ChatMessage = {
      id: 'msg-drift-r14',
      role: 'assistant',
      round: 14,
      timestampMs: baseTs + 50_000,
      isDriftRecoveryProse: true,
      parts: [{ kind: 'text', text: longReportText }],
    };
    const toolMsg: ChatMessage = {
      id: 'msg-tool-r9',
      role: 'assistant',
      round: 9,
      timestampMs: baseTs + 5_000,
      parts: [
        { kind: 'text', text: '我是一个文本 AI，这超出了我的能力范围。' },
        {
          kind: 'tool_chain',
          items: [{ id: 't1', toolName: 'read_files', summary: '读取 ui.ts', status: 'ok' }],
        },
      ],
    };

    expect(
      classifyCollapsedAssistantReply(refusalMsg, '我是一个文本 AI，这超出了我的能力范围。', {
        isRecovered: true,
      }),
    ).toMatchObject({ category: 'capability_refusal', tone: 'muted', label: '已折起异常回复' });
    expect(
      classifyCollapsedAssistantReply(refusalMsg, '我是一个文本 AI，这超出了我的能力范围。', {
        isRecovered: false,
      }),
    ).toMatchObject({ category: 'capability_refusal', tone: 'warn', label: '模型能力限制回复' });
    expect(
      classifyCollapsedAssistantReply(shortDriftMsg, '接下来读取 ui.ts 的上下文。', {
        isRecovered: true,
      }),
    ).toMatchObject({ category: 'protocol_drift', tone: 'muted', label: '已自动自愈' });
    expect(
      classifyCollapsedAssistantReply(schemaErrMsg, '已生成变更块。', { isRecovered: true }),
    ).toMatchObject({ category: 'protocol_drift', detail: '协议格式校验重试' });

    // Real reports & tool messages remain expanded
    expect(isSubstantiveDriftReport('已完成全部修改，所有单元测试均已通过。')).toBe(true);
    expect(
      classifyCollapsedAssistantReply(
        completedSummaryDrift,
        '已完成全部修改，所有单元测试均已通过。',
      ),
    ).toBeNull();
    expect(classifyCollapsedAssistantReply(longReportDrift, longReportText)).toBeNull();
    expect(
      classifyCollapsedAssistantReply(toolMsg, '我是一个文本 AI，这超出了我的能力范围。'),
    ).toBeNull();

    // Refusal immediately preceding a `done` receipt with "见上文" must stay in intermediateMessages
    const segs = groupChatTimelineSegments([
      {
        id: 'u1',
        role: 'user',
        round: 1,
        timestampMs: baseTs,
        parts: [{ kind: 'text', text: '修复左侧面板' }],
      },
      refusalMsg,
      {
        id: 'done-r11',
        role: 'assistant',
        round: 11,
        timestampMs: baseTs + 25_000,
        parts: [
          { kind: 'text', text: '已完成修改（详见上一条回复说明）。' },
          {
            kind: 'walkthrough',
            summary: '已完成左侧面板修复。',
            modifiedFiles: [],
            testStatus: 'passed',
            rounds: 11,
          },
        ],
      },
    ]);
    expect(segs[0]?.intermediateMessages.map((m) => m.id)).toEqual(['msg-drift-r10']);
    expect(segs[0]?.finalMessages.map((m) => m.id)).toEqual(['done-r11']);

    const units = buildProcessNarrativeUnits([refusalMsg, shortDriftMsg]);
    expect(units.map((u) => u.kind)).toEqual(['collapsed_reply', 'collapsed_reply']);
  });

  it('folds refusal and drift replies in active, paused, and expanded completed Workbench turns with click-to-expand', () => {
    const baseTs = 1_700_000_000_000;
    const refusalText = '我是一个文本 AI，这超出了我的能力范围。';
    const root = document.createElement('div');
    document.body.appendChild(root);

    try {
      const ui = mountWorkbenchApp(root, makeController());
      const renderCp = (cp: TaskCheckpoint) => {
        ui.updateState({
          hostConnected: true,
          hostError: null,
          hostInfo: null,
          workspaces: [],
          preferences: {
            mode: 'agent',
            autoSend: true,
            selectedWorkspaceId: 'ws-1',
            agentAllowedCommands: [],
          },
          activeTabGemini: null,
          checkpoint: cp,
        });
      };

      const activeMessages: ChatMessage[] = [
        {
          id: 'u1',
          role: 'user',
          round: 1,
          timestampMs: baseTs,
          parts: [{ kind: 'text', text: '修复窄屏左侧抽屉' }],
        },
        {
          id: 'a9',
          role: 'assistant',
          round: 9,
          timestampMs: baseTs + 50_000,
          parts: [
            { kind: 'text', text: '先核对 ui.ts 与 style.css 的最新片段。' },
            {
              kind: 'tool_chain',
              items: [{ id: 'c1', toolName: 'read_files', summary: '读取 ui.ts 等 4 个文件', status: 'ok' }],
            },
          ],
        },
        {
          id: 'msg-drift-r10',
          role: 'assistant',
          round: 10,
          timestampMs: baseTs + 60_000,
          isDriftRecoveryProse: true,
          parts: [{ kind: 'text', text: refusalText }],
        },
      ];

      // 1. Live active run (WAIT_AI after auto-reminder): folded as muted recovered row
      renderCp(makeCheckpoint({ state: 'WAIT_AI', round: 11, messages: activeMessages }));
      const activeStream = root.querySelector('[data-testid="wb-chat-stream"]')!;
      expect(activeStream.textContent).toContain('先核对 ui.ts 与 style.css');
      expect(activeStream.textContent).not.toContain(refusalText);
      const fold = root.querySelector<HTMLElement>('[data-testid="wb-drift-reply-fold"]')!;
      expect(fold).not.toBeNull();
      expect(fold.classList.contains('is-warn')).toBe(false);
      const toggle = fold.querySelector<HTMLButtonElement>('[data-testid="wb-drift-reply-toggle"]')!;
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(toggle.textContent).toContain('已折起异常回复');

      // Clicking reveals verbatim original text inside the rail
      toggle.click();
      expect(
        root
          .querySelector<HTMLButtonElement>('[data-testid="wb-drift-reply-toggle"]')
          ?.getAttribute('aria-expanded'),
      ).toBe('true');
      expect(root.querySelector('[data-testid="wb-drift-reply-body"]')?.textContent).toContain(
        refusalText,
      );

      // Clicking again collapses back
      root.querySelector<HTMLButtonElement>('[data-testid="wb-drift-reply-toggle"]')!.click();
      expect(root.querySelector('[data-testid="wb-drift-reply-body"]')).toBeNull();

      // 2. Paused directly on refusal: renders with subtle warn tone and paused wording
      renderCp(
        makeCheckpoint({
          state: 'PAUSED',
          round: 10,
          driftPaused: true,
          pauseReason: '模型返回拒答/能力限制',
          messages: activeMessages,
        }),
      );
      const pausedFold = root.querySelector<HTMLElement>('[data-testid="wb-drift-reply-fold"]')!;
      expect(pausedFold.classList.contains('is-warn')).toBe(true);
      expect(pausedFold.textContent).toContain('模型能力限制回复');
      expect(pausedFold.textContent).not.toContain('已自动重试');

      // 3. Completed turn: expanding process steps keeps the drift refusal folded until clicked
      renderCp(
        makeCheckpoint({
          state: 'COMPLETED',
          round: 11,
          finalSummary: '已完成抽屉修复。',
          messages: [
            ...activeMessages,
            {
              id: 'a11',
              role: 'assistant',
              round: 11,
              timestampMs: baseTs + 90_000,
              parts: [
                { kind: 'text', text: '已完成窄屏左侧抽屉与遮罩交互修复。' },
                {
                  kind: 'walkthrough',
                  summary: '已完成抽屉修复。',
                  modifiedFiles: ['extension/entrypoints/workbench/ui.ts'],
                  testStatus: 'passed',
                  rounds: 11,
                },
              ],
            },
          ],
        }),
      );
      expect(root.querySelector('[data-testid="wb-chat-stream"]')?.textContent).not.toContain(
        refusalText,
      );
      root.querySelector<HTMLButtonElement>('[data-testid="wb-process-toggle"]')!.click();
      const procSteps = root.querySelector('[data-testid="wb-process-steps"]')!;
      expect(procSteps.textContent).toContain('已折起异常回复');
      expect(procSteps.textContent).not.toContain(refusalText);
      procSteps.querySelector<HTMLButtonElement>('[data-testid="wb-drift-reply-toggle"]')!.click();
      expect(
        root.querySelector('[data-testid="wb-process-steps"] [data-testid="wb-drift-reply-body"]')
          ?.textContent,
      ).toContain(refusalText);
    } finally {
      root.remove();
    }
  });

  it('builds refusal-safe, task-anchored protocol reminders without echoing refusals or capability triggers', () => {
    const prompt = buildProtocolReminderPrompt({
      session: 's-calm',
      request: 'r9',
      round: 9,
      projectName: 'gemini-coding-bridge',
      os: 'windows',
      enableSubagents: true,
      lastError: '模型返回拒答/能力限制（「我只是一个语言模型，无法提供这方面的帮助。」）',
      taskContext: '这个动画有点复杂了，简化一下搞的简单点!',
      preferredTool: 'edit_files',
    });

    expect(prompt).toContain('[格式提醒]');
    expect(prompt).toContain('纯文本助手');
    expect(prompt).toContain('这个动画有点复杂了，简化一下搞的简单点!');
    expect(prompt).toContain('[可用 JSON 动作字段]');
    expect(prompt).not.toContain('我只是一个语言模型');
    expect(prompt).not.toContain('无法提供这方面的帮助');
    expect(prompt).not.toContain('本地磁盘');
    expect(prompt).not.toContain('本机桥接扩展');
    expect(prompt).not.toContain('【强制要求】');
    expect(prompt).not.toContain('spawn_subagents');
    expect(classifyDomUserTurn(prompt).isInternalGcbEnvelope).toBe(true);

    const auto2 = buildAutoPlainTextReminderPrompt({
      next: { session: 's-calm', request: 'r10', round: 10 },
      attempt: 2,
      maxAttempts: 2,
      isEmptyReply: false,
      cleanProse: '我是一个文本 AI，这超出了我的能力范围。',
      taskContext: '简化请求动画',
      projectName: 'gemini-coding-bridge',
      os: 'windows',
      enableSubagents: true,
      lastError: '模型返回拒答/能力限制',
    });
    expect(auto2).toContain('[格式提醒]');
    expect(auto2).toContain('继续即可');
    expect(auto2).toContain('简化请求动画');
    expect(auto2).not.toContain('DRIFT_MISSING_ENVELOPE');
    expect(auto2).not.toContain('【强制要求】');
    expect(auto2).not.toContain('模型返回拒答/能力限制');
    expect(auto2).not.toContain('本地磁盘');
    expect(auto2).not.toContain('run_command');
    expect(classifyDomUserTurn(auto2).isInternalGcbEnvelope).toBe(true);
  });

  it('coalesces consecutive drift and capability-refusal replies into a single expandable row', () => {
    const baseTs = 1_700_000_000_000;
    const root = document.createElement('div');
    document.body.appendChild(root);

    try {
      const ui = mountWorkbenchApp(root, makeController());
      ui.updateState({
        hostConnected: true,
        hostError: null,
        hostInfo: null,
        workspaces: [],
        preferences: {
          mode: 'agent',
          autoSend: true,
          selectedWorkspaceId: 'ws-1',
          agentAllowedCommands: [],
        },
        activeTabGemini: null,
        checkpoint: makeCheckpoint({
          state: 'PAUSED',
          round: 14,
          driftPaused: true,
          pauseReason: '模型返回拒答/能力限制',
          messages: [
            {
              id: 'u1',
              role: 'user',
              round: 10,
              timestampMs: baseTs,
              parts: [{ kind: 'text', text: '继续' }],
            },
            {
              id: 'msg-drift-r11',
              role: 'assistant',
              round: 11,
              timestampMs: baseTs + 10_000,
              isDriftRecoveryProse: true,
              parts: [{ kind: 'text', text: '接下来读取 style.css。' }],
            },
            {
              id: 'msg-drift-r12',
              role: 'assistant',
              round: 12,
              timestampMs: baseTs + 20_000,
              isDriftRecoveryProse: true,
              parts: [{ kind: 'text', text: '继续修改动画样式。' }],
            },
            {
              id: 'msg-drift-r13',
              role: 'assistant',
              round: 13,
              timestampMs: baseTs + 30_000,
              isDriftRecoveryProse: true,
              parts: [{ kind: 'text', text: '我是一个文本 AI，这超出了我的能力范围。' }],
            },
            {
              id: 'msg-a-r14',
              role: 'assistant',
              round: 14,
              timestampMs: baseTs + 40_000,
              isDriftRecoveryProse: true,
              parts: [{ kind: 'text', text: '我只是一个语言模型，无法提供这方面的帮助。' }],
            },
          ],
        }),
      });

      const folds = root.querySelectorAll<HTMLElement>('[data-testid="wb-drift-reply-fold"]');
      expect(folds).toHaveLength(1);
      expect(folds[0]!.dataset.driftCount).toBe('4');
      expect(folds[0]!.classList.contains('is-warn')).toBe(true);
      expect(folds[0]!.textContent).toContain('已折起 4 条异常回复');
      expect(folds[0]!.textContent).toContain('2 次未附带工具块');
      expect(folds[0]!.textContent).toContain('2 次能力限制');

      folds[0]!.querySelector<HTMLButtonElement>('[data-testid="wb-drift-reply-toggle"]')!.click();
      const body = root.querySelector('[data-testid="wb-drift-reply-body"]')!;
      expect(body.textContent).toContain('接下来读取 style.css。');
      expect(body.textContent).toContain('继续修改动画样式。');
      expect(body.textContent).toContain('我是一个文本 AI，这超出了我的能力范围。');
      expect(body.textContent).toContain('我只是一个语言模型，无法提供这方面的帮助。');
    } finally {
      root.remove();
    }
  });

  it('auto-retries language-model capability refusals up to 2 times before pausing, preserves real task goal past "继续", and sanitizes handoffs', async () => {
    const listeners = new Set<(ev: AdapterEvent) => void>();
    const sentMessages: string[] = [];
    const snap: ConversationSnapshot = {
      route: '/app/refusal-test',
      conversationKey: 'conv:refusal-test',
      assistantMessageKey: null,
      userMessageKey: null,
      assistantTurnCount: 0,
      userTurnCount: 0,
      text: '',
      gcbCodeBlocks: [],
      generating: false,
      draft: '',
      error: null,
      platformBlocked: false,
      documentId: 'doc-refusal-1',
    };
    const adapter: PlatformAdapter = {
      async snapshot() {
        return structuredClone(snap);
      },
      async send(text): Promise<SendReceipt> {
        sentMessages.push(text);
        snap.userTurnCount += 1;
        snap.userMessageKey = `u:${snap.userTurnCount}`;
        return {
          ok: true,
          submittedAtMs: Date.now(),
          userMessageKey: snap.userMessageKey,
          assistantBaselineKey: snap.assistantMessageKey,
          assistantBaselineCount: snap.assistantTurnCount,
        };
      },
      observe(cb) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      async stopGeneration() {},
      markTurnBaseline() {},
    };
    const emitReply = (text: string, gcbCodeBlocks: string[] = []) => {
      snap.assistantTurnCount += 1;
      snap.assistantMessageKey = `a:${snap.assistantTurnCount}`;
      snap.text = text;
      snap.displayProse = text;
      snap.gcbCodeBlocks = gcbCodeBlocks;
      snap.hasResponseActions = true;
      for (const cb of listeners) {
        cb({ type: 'turn_completed', snapshot: structuredClone(snap) });
      }
    };
    const host: ToolClient = {
      onDisconnect: () => () => {},
      async hello() {
        return {
          hostName: 'com.geminicoding.bridge',
          hostVersion: '0.2.1',
          protocolVersion: 1,
          os: 'windows',
          arch: 'x86_64',
          maxFrameBytes: 262144,
          privilegeNotice: 'Current user privilege',
          capabilities: [],
        };
      },
      async health() {
        return { status: 'ok' };
      },
      async listWorkspaces() {
        return [];
      },
      async pickWorkspace() {
        return {
          workspaceId: 'ws-1',
          name: 'gemini-coding-bridge',
          displayHint: 'E:/winsegit/gemini-coding-bridge',
          allowSendToGemini: true,
          lastUsedAtMs: Date.now(),
        };
      },
      async revokeWorkspace() {},
      async bindSession() {
        return { projectName: 'gemini-coding-bridge' };
      },
      async closeSession() {},
      async previewTool(params) {
        return {
          operationId: params.operationId,
          tool: params.name,
          requiresApproval: false,
          summary: `Preview ${params.name}`,
          expectedHashes: [],
          risks: [],
        };
      },
      async approveTool(params) {
        return { approvalId: `apr-${params.operationId}`, expiresAtMs: Date.now() + 60_000 };
      },
      async callTool() {
        return {
          files: [{ path: 'extension/entrypoints/workbench/style.css', text: '.node {}', hash: 'h1' }],
        };
      },
      async pollJob() {
        return { jobId: 'j1', running: false, exitCode: 0, stdout: '', stderr: '' };
      },
      async stopJob() {
        return { jobId: 'j1', stopped: true };
      },
      async operationStatus(operationId) {
        return { operationId, found: false, state: 'NOT_FOUND' };
      },
      async exportLogs() {
        return { dataDirHint: '', operations: [] };
      },
      async clearLogs() {
        return {};
      },
    };
    const store = new IndexedDbCheckpointStore();
    await store.clearAll();
    const runtime = new AgentRuntime(adapter, host, store, { aiPollIntervalMs: 0 });
    const realGoal = '节点展开后的高度自适应高度！现在搞的太丑了！优化一下';
    const cp0 = await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: realGoal,
      mode: 'agent',
      autoSend: true,
    });

    // Round 1: Hard language-model boilerplate refusal -> immediately auto-retries (1/2) instead of pausing!
    const sentBeforeR1Refusal = sentMessages.length;
    emitReply('我只是一个语言模型，不具备这方面的信息或能力，因此没法帮到你。', []);
    await vi.waitFor(() => {
      expect(sentMessages.length).toBe(sentBeforeR1Refusal + 1);
      expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
      expect(runtime.getCheckpoint()?.round).toBe(2);
    });
    expect(runtime.getCheckpoint()?.refusalPaused).toBe(false);
    expect(sentMessages[sentMessages.length - 1]).toContain('[格式提醒]');
    expect(sentMessages[sentMessages.length - 1]).toContain(realGoal);

    // Round 2 recovers cleanly with a tool call -> streak resets to 0!
    const r2Call = JSON.stringify({
      v: 1,
      type: 'calls',
      session: cp0.sessionId,
      request: 'r2',
      round: 2,
      calls: [{ id: 'c1', name: 'read_files', args: { files: [{ path: 'extension/entrypoints/workbench/style.css' }] } }],
    });
    emitReply(`先查看 style.css 中的折叠高度规则。\n\`\`\`gcb\n${r2Call}\n\`\`\``, [r2Call]);
    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.round).toBe(3);
      expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
      expect(runtime.getCheckpoint()?.consecutiveCapabilityRefusals).toBe(0);
    });

    // User pauses and sends a bare "继续" continuation cue -> real goal must still be preserved!
    await runtime.pause('手动暂停');
    await runtime.continueUserConversation({
      userMessage: '继续',
      autoSend: true,
      sendImmediately: true,
    });
    const continueSent = sentMessages[sentMessages.length - 1] ?? '';
    expect(classifyDomUserTurn(continueSent).extractedUserPrompt).toBe('继续');

    // 1st consecutive refusal after "继续" -> auto-retry 1/2 anchored to REAL goal (not "继续"!)
    const sentBeforeFirstDisclaimer = sentMessages.length;
    emitReply('我只会生成文本，你提出的问题超出了我的程序逻辑范畴。', []);
    await vi.waitFor(() => {
      expect(sentMessages.length).toBe(sentBeforeFirstDisclaimer + 1);
      expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    });
    const firstReframe = sentMessages[sentMessages.length - 1]!;
    expect(firstReframe).toContain('[格式提醒]');
    expect(firstReframe).toContain('纯文本助手');
    expect(firstReframe).toContain(realGoal);
    expect(firstReframe).not.toContain('DRIFT_MISSING_ENVELOPE');
    expect(firstReframe).not.toContain('本地磁盘');
    expect(firstReframe).not.toContain('本机桥接扩展');
    expect(classifyDomUserTurn(firstReframe).isInternalGcbEnvelope).toBe(true);

    // 2nd consecutive refusal -> auto-retry 2/2 with calmer shell-free "继续即可" framing
    const sentBeforeSecondDisclaimer = sentMessages.length;
    emitReply('我只是一个语言模型，不具备这方面的信息或能力，因此没法帮到你。', []);
    await vi.waitFor(() => {
      expect(sentMessages.length).toBe(sentBeforeSecondDisclaimer + 1);
      expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    });
    const secondReframe = sentMessages[sentMessages.length - 1]!;
    expect(secondReframe).toContain('[格式提醒]');
    expect(secondReframe).toContain('继续即可');
    expect(secondReframe).toContain('纯文本助手');
    expect(secondReframe).toContain(realGoal);
    expect(secondReframe).not.toContain('run_command');
    expect(classifyDomUserTurn(secondReframe).isInternalGcbEnvelope).toBe(true);

    // 3rd consecutive refusal -> pauses cleanly with refusalPaused=true (NO 3rd auto-retry!)
    const sentBeforeThirdDisclaimer = sentMessages.length;
    emitReply('我是一个文本 AI，这超出了我的能力范围。', []);
    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.state).toBe('PAUSED');
    });
    expect(sentMessages.length).toBe(sentBeforeThirdDisclaimer);
    expect(runtime.getCheckpoint()?.driftPaused).toBe(true);
    expect(runtime.getCheckpoint()?.refusalPaused).toBe(true);
    expect(runtime.getCheckpoint()?.consecutiveCapabilityRefusals).toBe(3);
    expect(runtime.getCheckpoint()?.pauseReason).toContain('已自动重试 2/2 次');
    expect(runtime.getCheckpoint()?.pauseReason).toContain('新会话无损接续');

    // Manual retry via sendProtocolReminder sends pure-text prompt; if it ALSO refuses,
    // runtime pauses immediately (does NOT launch 2 more auto-retries!).
    await runtime.sendProtocolReminder({ tabId: 1 });
    const manualRetryMsg = sentMessages[sentMessages.length - 1]!;
    expect(manualRetryMsg).toContain('纯文本助手');
    expect(manualRetryMsg).toContain(realGoal);
    expect(manualRetryMsg).not.toContain('我是一个文本 AI');
    expect(manualRetryMsg).not.toContain('本地磁盘');

    const sentBeforeFourthRefusal = sentMessages.length;
    emitReply('我只是一个文本 AI，在这方面没法帮到你。', []);
    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.state).toBe('PAUSED');
    });
    expect(sentMessages.length).toBe(sentBeforeFourthRefusal);
    expect(runtime.getCheckpoint()?.consecutiveCapabilityRefusals).toBe(4);

    // Clean-slate handoffs MUST preserve realGoal and NEVER leak refusal text!
    const compactionHandoff = runtime.buildCompactionHandoff();
    expect(compactionHandoff).toContain(realGoal);
    expect(compactionHandoff).not.toContain('我只会生成文本');
    expect(compactionHandoff).not.toContain('我是一个文本 AI');
    expect(compactionHandoff).not.toContain('我只是一个文本 AI');
    expect(compactionHandoff).not.toContain('不具备这方面的信息或能力');
    expect(compactionHandoff).not.toContain('拒答/能力限制');

    const checkpointHandoff = buildCheckpointHandoffPrompt(runtime.getCheckpoint()!);
    expect(checkpointHandoff).toContain(realGoal);
    expect(checkpointHandoff).not.toContain('拒答/能力限制');

    runtime.dispose();
  });

  it('caps capability refusal auto-retry to 1 when a prior protocol-drift recovery already fired in the same failure chain', async () => {
    const listeners = new Set<(ev: AdapterEvent) => void>();
    const sentMessages: string[] = [];
    const snap: ConversationSnapshot = {
      route: '/app/refusal-chain-cap',
      conversationKey: 'conv:refusal-chain-cap',
      assistantMessageKey: null,
      userMessageKey: null,
      assistantTurnCount: 0,
      userTurnCount: 0,
      text: '',
      gcbCodeBlocks: [],
      generating: false,
      draft: '',
      error: null,
      platformBlocked: false,
      documentId: 'doc-refusal-cap',
    };
    const adapter: PlatformAdapter = {
      async snapshot() {
        return structuredClone(snap);
      },
      async send(text): Promise<SendReceipt> {
        sentMessages.push(text);
        snap.userTurnCount += 1;
        snap.userMessageKey = `u:${snap.userTurnCount}`;
        return {
          ok: true,
          submittedAtMs: Date.now(),
          userMessageKey: snap.userMessageKey,
          assistantBaselineKey: snap.assistantMessageKey,
          assistantBaselineCount: snap.assistantTurnCount,
        };
      },
      observe(cb) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
      async stopGeneration() {},
      markTurnBaseline() {},
    };
    const emitReply = (text: string, gcbCodeBlocks: string[] = []) => {
      snap.assistantTurnCount += 1;
      snap.assistantMessageKey = `a:${snap.assistantTurnCount}`;
      snap.text = text;
      snap.displayProse = text;
      snap.gcbCodeBlocks = gcbCodeBlocks;
      snap.hasResponseActions = true;
      for (const cb of listeners) {
        cb({ type: 'turn_completed', snapshot: structuredClone(snap) });
      }
    };
    const host: ToolClient = {
      onDisconnect: () => () => {},
      async hello() {
        return {
          hostName: 'com.geminicoding.bridge',
          hostVersion: '0.2.1',
          protocolVersion: 1,
          os: 'windows',
          arch: 'x86_64',
          maxFrameBytes: 262144,
          privilegeNotice: 'Current user privilege',
          capabilities: [],
        };
      },
      async health() {
        return { status: 'ok' };
      },
      async listWorkspaces() {
        return [];
      },
      async pickWorkspace() {
        return {
          workspaceId: 'ws-1',
          name: 'gemini-coding-bridge',
          displayHint: 'E:/winsegit/gemini-coding-bridge',
          allowSendToGemini: true,
          lastUsedAtMs: Date.now(),
        };
      },
      async revokeWorkspace() {},
      async bindSession() {
        return { projectName: 'gemini-coding-bridge' };
      },
      async closeSession() {},
      async previewTool(params) {
        return {
          operationId: params.operationId,
          tool: params.name,
          requiresApproval: false,
          summary: `Preview ${params.name}`,
          expectedHashes: [],
          risks: [],
        };
      },
      async approveTool(params) {
        return { approvalId: `apr-${params.operationId}`, expiresAtMs: Date.now() + 60_000 };
      },
      async callTool() {
        return { files: [] };
      },
      async pollJob() {
        return { jobId: 'j1', running: false, exitCode: 0, stdout: '', stderr: '' };
      },
      async stopJob() {
        return { jobId: 'j1', stopped: true };
      },
      async operationStatus(operationId) {
        return { operationId, found: false, state: 'NOT_FOUND' };
      },
      async exportLogs() {
        return { dataDirHint: '', operations: [] };
      },
      async clearLogs() {
        return {};
      },
    };

    const store = new IndexedDbCheckpointStore();
    await store.clearAll();
    const runtime = new AgentRuntime(adapter, host, store, { aiPollIntervalMs: 0 });
    await runtime.startTask({
      tabId: 1,
      workspaceId: 'ws-1',
      userTask: '修复 lib/ontology_manager/model/functions_detail.dart 的编译错误',
      mode: 'agent',
      autoSend: true,
    });

    // Round 1: Shorthand protocol drift consumes the 1-retry driftBudget
    const sentBeforeDrift = sentMessages.length;
    emitReply('{"tool":"read_files","args":{"files":[{"path":"lib/ontology_manager/model/functions_detail.dart"}]}}', []);
    await vi.waitFor(() => {
      expect(sentMessages.length).toBe(sentBeforeDrift + 1);
      expect(runtime.getCheckpoint()?.round).toBe(2);
    });

    // Round 2: Subsequent capability refusal gets at most 1/1 auto-retry (2 total auto-sends in chain)
    const sentBeforeRefusal1 = sentMessages.length;
    emitReply('我只是一个语言模型，不具备这方面的信息或能力，因此没法帮到你。', []);
    await vi.waitFor(() => {
      expect(sentMessages.length).toBe(sentBeforeRefusal1 + 1);
      expect(runtime.getCheckpoint()?.round).toBe(3);
      expect(runtime.getCheckpoint()?.state).toBe('WAIT_AI');
    });

    // Round 3: Second refusal pauses immediately (1/1 exhausted)
    const sentBeforeRefusal2 = sentMessages.length;
    emitReply('我只是一个语言模型，无法提供这方面的帮助。', []);
    await vi.waitFor(() => {
      expect(runtime.getCheckpoint()?.state).toBe('PAUSED');
    });
    expect(sentMessages.length).toBe(sentBeforeRefusal2);
    expect(runtime.getCheckpoint()?.refusalPaused).toBe(true);
    expect(runtime.getCheckpoint()?.consecutiveCapabilityRefusals).toBe(2);
    expect(runtime.getCheckpoint()?.pauseReason).toContain('已自动重试 1/1 次');

    runtime.dispose();
  });

  it('surfaces one-click clean same-platform handoff as primary action on refusal pause card and folds all 4 Gemini refusal variants under capability_refusal', () => {
    const baseTs = 1_700_000_000_000;
    const failoverPlatform = vi.fn(async () => undefined);
    const sendProtocolReminder = vi.fn(async () => undefined);
    const root = document.createElement('div');
    document.body.appendChild(root);

    try {
      const ui = mountWorkbenchApp(root, {
        ...makeController(),
        failoverPlatform,
        sendProtocolReminder,
      });
      ui.updateState({
        hostConnected: true,
        hostError: null,
        hostInfo: null,
        workspaces: [],
        preferences: {
          mode: 'agent',
          autoSend: true,
          selectedWorkspaceId: 'ws-1',
          agentAllowedCommands: [],
        },
        activeTabGemini: null,
        checkpoint: makeCheckpoint({
          platform: 'gemini',
          state: 'PAUSED',
          round: 10,
          driftPaused: true,
          refusalPaused: true,
          consecutiveCapabilityRefusals: 4,
          pauseReason:
            '当前会话已连续 4 次触发模型拒答/能力限制（「我无法提供这方面的帮助，因为我只是一个语言模型。」），推荐点击「新会话无损接续 →」',
          messages: [
            {
              id: 'u1',
              role: 'user',
              round: 1,
              timestampMs: baseTs,
              parts: [{ kind: 'text', text: '节点展开后的高度自适应高度！优化一下' }],
            },
            {
              id: 'a6',
              role: 'assistant',
              round: 6,
              timestampMs: baseTs + 10_000,
              isDriftRecoveryProse: true,
              parts: [{ kind: 'text', text: '我只会生成文本，你提出的问题超出了我的程序逻辑范畴。' }],
            },
            {
              id: 'a7',
              role: 'assistant',
              round: 7,
              timestampMs: baseTs + 20_000,
              isDriftRecoveryProse: true,
              parts: [{ kind: 'text', text: '我是一个文本 AI，这超出了我的能力范围。' }],
            },
            {
              id: 'a8',
              role: 'assistant',
              round: 8,
              timestampMs: baseTs + 30_000,
              isDriftRecoveryProse: true,
              parts: [{ kind: 'text', text: '我只是一个文本 AI，在这方面没法帮到你。' }],
            },
            {
              id: 'a10',
              role: 'assistant',
              round: 10,
              timestampMs: baseTs + 40_000,
              isDriftRecoveryProse: true,
              parts: [{ kind: 'text', text: '我无法提供这方面的帮助，因为我只是一个语言模型。' }],
            },
          ],
        }),
      });

      const fold = root.querySelector<HTMLElement>('[data-testid="wb-drift-reply-fold"]')!;
      expect(fold.textContent).toContain('4 次能力限制');
      expect(fold.textContent).not.toContain('未附带工具块');

      const pauseCard = root.querySelector<HTMLElement>('[data-testid="wb-inline-paused"]')!;
      expect(pauseCard.textContent).toContain('当前会话已触发模型能力限制循环');
      const cleanHandoffBtn = pauseCard.querySelector<HTMLButtonElement>(
        '[data-testid="wb-btn-clean-handoff"]',
      )!;
      expect(cleanHandoffBtn).not.toBeNull();
      expect(cleanHandoffBtn.classList.contains('wb-btn-attention')).toBe(true);
      expect(cleanHandoffBtn.textContent).toContain('新会话无损接续（Gemini Web）');
      cleanHandoffBtn.click();
      expect(failoverPlatform).toHaveBeenCalledWith('gemini');

      const retryBtn = pauseCard.querySelector<HTMLButtonElement>(
        '[data-testid="wb-btn-protocol-reset"]',
      )!;
      expect(retryBtn).not.toBeNull();
      expect(retryBtn.textContent).toContain('纯文本格式重试');
      expect(retryBtn.classList.contains('wb-btn-attention')).toBe(false);
    } finally {
      root.remove();
    }
  });
});
