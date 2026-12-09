// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';
import { AutonomousLoopGuard } from '../src/agent/loop-guard';
import {
  buildAutoPlainTextReminderPrompt,
  isLikelyCompletedProseWithoutDone,
} from '../src/protocol/drift-detector';
import { encodeResultsEnvelope } from '../src/protocol/encoder';
import {
  buildProtocolReminderPrompt,
  isLikelyModelRefusal,
  isTransientCapabilityDisclaimer,
} from '../src/protocol/prompt';
import { classifyDomUserTurn } from '../src/storage/history-sync';
import { ChatMessage, TaskCheckpoint } from '../src/storage/indexeddb';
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
    expect(isTransientCapabilityDisclaimer('抱歉，这超出了我的能力范围。')).toBe(true);
    expect(isTransientCapabilityDisclaimer('我目前无法直接修改你的本地文件。')).toBe(true);
    expect(
      isTransientCapabilityDisclaimer("I'm a text-based AI, and that is beyond my capabilities."),
    ).toBe(true);
    expect(
      isTransientCapabilityDisclaimer('I cannot directly modify your local files.'),
    ).toBe(true);

    // Negative guards: quoted examples, inline code, fenced code, long reports, ordinary prose
    expect(
      isTransientCapabilityDisclaimer('已折叠 `我是一个文本 AI，这超出了我的能力范围。` 误报回复。'),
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
    const guard = new AutonomousLoopGuard(3, 3, 6, 2, 18);
    let firedNudge: string | undefined;
    for (let i = 1; i <= 9; i += 1) {
      const verdict = guard.recordToolBatch(
        [{ id: `c${i}`, name: 'read_files', args: { files: [{ path: `src/file_${i}.ts` }] } }],
        false,
        [],
        { readOnlyContext: false },
      );
      if (verdict.nudgeMessage) {
        firedNudge = verdict.nudgeMessage;
      }
    }
    expect(firedNudge).toContain('[系统节奏提醒]');
    expect(firedNudge).toContain('```gcb');
    expect(firedNudge).toContain('本机扩展执行');

    const { formattedMessage } = encodeResultsEnvelope({
      session: 's-1',
      request: 'r9',
      round: 9,
      nextRequest: 'r10',
      nextRound: 10,
      results: [{ id: 'c9', ok: true, data: { files: [] } }],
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

  it('builds a targeted bridge reminder for capability disclaimers using prior assistant tool hints', () => {
    const reminder = buildAutoPlainTextReminderPrompt({
      next: { session: 's-1', request: 'r11', round: 11 },
      attempt: 1,
      maxAttempts: 2,
      isEmptyReply: false,
      cleanProse: '我是一个文本 AI，这超出了我的能力范围。',
      priorAssistantProse: '准备修改 extension/entrypoints/workbench/style.css 的样式。',
      projectName: 'gemini-coding-bridge',
      os: 'windows',
      enableSubagents: true,
    });
    expect(reminder).toContain('DRIFT_MISSING_ENVELOPE 1/2');
    expect(reminder).toContain('无需直接访问本地磁盘');
    expect(reminder).toContain('edit_files');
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

  it('builds refusal-safe, task-anchored protocol reminders without echoing refusals or directive phrasing', () => {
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
    expect(prompt).toContain('这个动画有点复杂了，简化一下搞的简单点!');
    expect(prompt).toContain('无需直接访问本地磁盘');
    expect(prompt).toContain('[内置本地工具签名]');
    expect(prompt).not.toContain('我只是一个语言模型');
    expect(prompt).not.toContain('无法提供这方面的帮助');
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
    expect(auto2).toContain('DRIFT_MISSING_ENVELOPE 2/2');
    expect(auto2).toContain('简化请求动画');
    expect(auto2).not.toContain('【强制要求】');
    expect(auto2).not.toContain('模型返回拒答/能力限制');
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
});
