import { describe, expect, it, vi } from 'vitest';
import { mountWorkbenchApp } from '../entrypoints/workbench/ui';
import { TaskCheckpoint } from '../src/storage/indexeddb';
import { AutonomousLoopGuard, isReadOnlyAnalysisTask } from '../src/agent/loop-guard';
import { filterStreamingGcbFence } from '../src/protocol/streaming-filter';
import { renderSafeMarkdown } from '../src/workbench/markdown';
import {
  buildProcessNarrativeUnits,
  extractTurnArtifactLinks,
  formatActivityGroupSummary,
  formatSubagentInlineSummary,
  groupChatTimelineSegments,
  isLongUserPrompt,
} from '../src/workbench/timeline';
import {
  clampResizedPaneWidth,
  MIN_CENTER_PANE_WIDTH_PX,
  MIN_LEFT_PANE_WIDTH_PX,
  MIN_RIGHT_PANE_WIDTH_PX,
  parsePersistedPaneWidths,
  resolveEffectivePaneWidths,
  WORKBENCH_PANE_WIDTHS_STORAGE_KEY,
} from '../src/workbench/pane-layout';

describe('V2 Streaming GCB Fence Filter', () => {
  it('strips both unclosed streaming fences and completed fences while preserving clean prose', () => {
    const midStream = filterStreamingGcbFence(
      '我先读取 `src/calculator.ts` 来排查减法错误。\n```gcb\n{"v":1,"type":"calls"',
    );
    expect(midStream.visibleProse).toBe('我先读取 `src/calculator.ts` 来排查减法错误。');
    expect(midStream.inGcbFence).toBe(true);
    expect(midStream.hasCompletedFence).toBe(false);

    const completed = filterStreamingGcbFence(
      '已定位问题，准备修复。\n```gcb\n{"v":1,"type":"calls","calls":[]}\n```\n等待执行结果。',
    );
    expect(completed.visibleProse).toContain('已定位问题，准备修复。');
    expect(completed.visibleProse).not.toContain('"type":"calls"');
    expect(completed.inGcbFence).toBe(false);
    expect(completed.hasCompletedFence).toBe(true);
  });
});

describe('V2 Autonomous Loop Guard (Doom-Loop, No-Progress & Verification Gate)', () => {
  it('counts distinct successful Flow steps but still stops repeated previews, failures and empty results', () => {
    const guard = new AutonomousLoopGuard();
    const projectId = 'v13-test-moon';
    const steps = [
      { name: 'flow_init_project', args: { manifest: { projectId }, autoAdvanceVideos: false } },
      { name: 'flow_get_status', args: { projectId } },
      { name: 'flow_batch_run', args: { projectId, stage: 'images', dryRun: true } },
      { name: 'flow_batch_run', args: { projectId, stage: 'videos', shotIds: ['02'], dryRun: true } },
      { name: 'flow_get_status', args: { projectId } },
      { name: 'flow_assemble_video', args: { projectId, dryRun: true } },
    ] as const;
    for (const [index, step] of steps.entries()) {
      const errors = index === 3 ? ['MISSING_APPROVED_FRAMES'] : [];
      expect(guard.recordToolBatch([{ ...step, id: String(index) }], false, errors).tripped).toBe(false);
    }
    const preview = [{ ...steps[5], id: 'preview' }];
    expect(guard.recordToolBatch(preview, false, []).tripped).toBe(false);
    expect(guard.recordToolBatch(preview, false, []).kind).toBe('identical_calls');
    const strict = new AutonomousLoopGuard(3, 3, 2);
    expect(strict.recordToolBatch(preview, false, [], { failedCallIds: new Set(['preview']) }).tripped).toBe(false);
    expect(strict.recordToolBatch([{ ...steps[1], id: 'status' }], false, [], {
      emptyResultCallIds: new Set(['status']),
    }).kind).toBe('no_progress');
  });

  it('trips Doom-Loop after 3 identical consecutive tool call batches', () => {
    const guard = new AutonomousLoopGuard(3, 3, 6, 2);
    const call = [{ id: 'c1', name: 'read_files' as const, args: { files: [{ path: 'a.ts' }] } }];

    expect(guard.recordToolBatch(call, false, []).tripped).toBe(false);
    expect(guard.recordToolBatch(call, false, []).tripped).toBe(false);
    const third = guard.recordToolBatch(call, false, []);
    expect(third.tripped).toBe(true);
    expect(third.kind).toBe('identical_calls');
  });

  it('rejects premature done when files were modified without passing tests (up to 2 times)', () => {
    const guard = new AutonomousLoopGuard();
    const first = guard.evaluateDoneGate(1, 'pending_retest', true);
    expect(first.allowDone).toBe(false);
    expect(first.rejectionFeedback).toContain('尚未运行构建或测试验证');

    const second = guard.evaluateDoneGate(1, 'failed', true);
    expect(second.allowDone).toBe(false);

    // 3rd time releases to avoid infinite block
    expect(guard.evaluateDoneGate(1, 'failed', true).allowDone).toBe(true);
    // Passed always allowed
    expect(new AutonomousLoopGuard().evaluateDoneGate(2, 'passed', true).allowDone).toBe(true);
  });

  it('classifies read-only analysis tasks accurately without false-triggering on past-change references or suggestions', () => {
    expect(isReadOnlyAnalysisTask('分析一下当前的代码库')).toBe(true);
    expect(isReadOnlyAnalysisTask('审查最近修改的代码，检查潜在并发竞争或资源泄漏隐患')).toBe(true);
    expect(isReadOnlyAnalysisTask('阅读后端模块并给出优化建议与重构方案')).toBe(true);
    expect(isReadOnlyAnalysisTask('直接汇总当前已读取后端模块的问题与优化建议')).toBe(true);
    expect(isReadOnlyAnalysisTask('Explain the adapter architecture and call chain')).toBe(true);
    expect(isReadOnlyAnalysisTask('Review recent changes and summarize risks')).toBe(true);

    expect(isReadOnlyAnalysisTask('分析并修复登录鉴权 bug')).toBe(false);
    expect(isReadOnlyAnalysisTask('读取项目结构后重构 adapters 模块')).toBe(false);
    expect(isReadOnlyAnalysisTask('Fix failing tests in src/calc.ts')).toBe(false);
    expect(isReadOnlyAnalysisTask('新增导出 CSV 功能')).toBe(false);
  });

  it('never pauses continuous non-repeating exploration in read-only or mutation tasks, recognizes multi-query/outline/multi-folder/poll progress, and still catches genuine repetition loops', () => {
    // 1. Read-only analysis: 16 rounds of distinct files + distinct line ranges NEVER trip!
    const roGuard = new AutonomousLoopGuard();
    for (let i = 1; i <= 14; i += 1) {
      const verdict = roGuard.recordToolBatch(
        [{ id: `c${i}`, name: 'read_files', args: { files: [{ path: `src/mod_${i}.py` }] } }],
        false,
        [],
        { readOnlyContext: true },
      );
      expect(verdict.tripped).toBe(false);
    }
    expect(
      roGuard.recordToolBatch(
        [{ id: 'r1', name: 'read_files', args: { files: [{ path: 'src/big.py', startLine: 1, endLine: 200 }] } }],
        false,
        [],
        { readOnlyContext: true },
      ).tripped,
    ).toBe(false);
    expect(
      roGuard.recordToolBatch(
        [{ id: 'r2', name: 'read_files', args: { files: [{ path: 'src/big.py', startLine: 201, endLine: 400 }] } }],
        false,
        [],
        { readOnlyContext: true },
      ).tripped,
    ).toBe(false);

    // 2. Real ping-pong re-read loop (A -> B -> A -> B ...) DOES trip `no_progress` at 6 stagnant rounds
    for (let i = 0; i < 5; i += 1) {
      const target = i % 2 === 0 ? 'src/mod_1.py' : 'src/mod_2.py';
      expect(
        roGuard.recordToolBatch(
          [{ id: `dup${i}`, name: 'read_files', args: { files: [{ path: target }] } }],
          false,
          [],
          { readOnlyContext: true },
        ).tripped,
      ).toBe(false);
    }
    const stagnantVerdict = roGuard.recordToolBatch(
      [{ id: 'dup5', name: 'read_files', args: { files: [{ path: 'src/mod_2.py' }] } }],
      false,
      [],
      { readOnlyContext: true },
    );
    expect(stagnantVerdict.tripped).toBe(true);
    expect(stagnantVerdict.kind).toBe('no_progress');
    expect(stagnantVerdict.reason).toContain('未获取到新的代码或检索进展');

    // Empty searches also count as stagnant (never mask aimless searching)
    const searchGuard = new AutonomousLoopGuard(3, 3, 3, 2, 12);
    for (let i = 1; i <= 2; i += 1) {
      expect(
        searchGuard.recordToolBatch(
          [{ id: `s${i}`, name: 'search', args: { query: `missing_${i}` } }],
          false,
          [],
          { readOnlyContext: true, emptyResultCallIds: new Set([`s${i}`]) },
        ).tripped,
      ).toBe(false);
    }
    expect(
      searchGuard.recordToolBatch(
        [{ id: 's3', name: 'search', args: { query: 'missing_3' } }],
        false,
        [],
        { readOnlyContext: true, emptyResultCallIds: new Set(['s3']) },
      ).kind,
    ).toBe('no_progress');

    // 3. Mutation task: continuous novel exploration NEVER trips (even past 18 or 30 rounds!),
    // only emitting periodic soft non-blocking nudges without any pause countdown.
    const mutGuard = new AutonomousLoopGuard(3, 3, 6, 2, 12);
    let softNudgeCount = 0;
    for (let i = 1; i <= 30; i += 1) {
      const verdict = mutGuard.recordToolBatch(
        [{ id: `m${i}`, name: 'read_files', args: { files: [{ path: `pkg/f${i}.ts` }] } }],
        false,
        [],
        { readOnlyContext: false },
      );
      expect(verdict.tripped).toBe(false);
      if (verdict.nudgeMessage) {
        softNudgeCount += 1;
        expect(verdict.nudgeMessage).toContain('[系统节奏提醒]');
        expect(verdict.nudgeMessage).not.toContain('距自动暂停');
      }
    }
    expect(softNudgeCount).toBe(2); // rounds 12 & 24

    // 4. V6 multi-query search, outlineOnly -> full read, multi-folder reads, and advancing poll_job
    // all count as genuine non-repeating progress (never falsely increment stagnantRounds!)
    const strictGuard = new AutonomousLoopGuard(3, 3, 2, 2, 0);
    expect(
      strictGuard.recordToolBatch(
        [{ id: 'mq1', name: 'search', args: { queries: ['alpha', 'beta'] } }],
        false,
        [],
      ).tripped,
    ).toBe(false);
    expect(
      strictGuard.recordToolBatch(
        [{ id: 'mq2', name: 'search', args: { queries: ['gamma', 'delta'] } }],
        false,
        [],
      ).tripped,
    ).toBe(false);
    expect(
      strictGuard.recordToolBatch(
        [{ id: 'ol1', name: 'read_files', args: { files: [{ path: 'src/big.ts', outlineOnly: true }] } }],
        false,
        [],
      ).tripped,
    ).toBe(false);
    expect(
      strictGuard.recordToolBatch(
        [{ id: 'ol2', name: 'read_files', args: { files: [{ path: 'src/big.ts' }] } }],
        false,
        [],
      ).tripped,
    ).toBe(false);
    expect(
      strictGuard.recordToolBatch(
        [{ id: 'mf1', name: 'read_files', args: { folder: 'frontend', files: [{ path: 'src/index.ts' }] } }],
        false,
        [],
      ).tripped,
    ).toBe(false);
    expect(
      strictGuard.recordToolBatch(
        [{ id: 'mf2', name: 'read_files', args: { folder: 'backend', files: [{ path: 'src/index.ts' }] } }],
        false,
        [],
      ).tripped,
    ).toBe(false);
    expect(
      strictGuard.recordToolBatch(
        [{ id: 'pj1', name: 'poll_job', args: { jobId: 'job-1', stdoutCursor: 0 } }],
        false,
        [],
      ).tripped,
    ).toBe(false);
    expect(
      strictGuard.recordToolBatch(
        [{ id: 'pj2', name: 'poll_job', args: { jobId: 'job-1', stdoutCursor: 1024 } }],
        false,
        [],
      ).tripped,
    ).toBe(false);

    // 5. Editing a file invalidates its prior read key and cached command keys
    expect(
      mutGuard.recordToolBatch(
        [{ id: 'e1', name: 'edit_files', args: { edits: [{ path: 'pkg/f1.ts' }] } }],
        true,
        [],
        { editedPaths: ['pkg/f1.ts'] },
      ).tripped,
    ).toBe(false);
    // Re-reading edited pkg/f1.ts counts as novel progress (does not increment stagnantRounds)
    for (let i = 0; i < 5; i += 1) {
      const target = i % 2 === 0 ? 'pkg/f2.ts' : 'pkg/f3.ts';
      mutGuard.recordToolBatch(
        [{ id: `rdup${i}`, name: 'read_files', args: { files: [{ path: target }] } }],
        false,
        [],
      );
    }
    expect(
      mutGuard.recordToolBatch(
        [{ id: 'rfresh', name: 'read_files', args: { files: [{ path: 'pkg/f1.ts' }] } }],
        false,
        [],
      ).tripped,
    ).toBe(false);
  });
});

describe('V2 Pure Native DOM Safe Markdown Renderer (Zero XSS)', () => {
  it('renders headings, bold, inline code, @file chips, and fenced code blocks without innerHTML XSS', () => {
    const host = document.createElement('div');
    renderSafeMarkdown(
      host,
      '# 修复计划\n检查 @src/calc.ts 中的 **核心逻辑** 与 `add()`。\n```ts\nconst x = "<img src=x onerror=alert(1)>";\n```',
    );
    expect(host.querySelector('img')).toBeNull();
    expect(host.querySelector('script')).toBeNull();
    expect(host.querySelector('.md-file-mention')?.textContent).toBe('@src/calc.ts');
    expect(host.querySelector('.md-code-lang')?.textContent).toBe('ts');
    expect(host.querySelector('code')?.textContent).toContain('add()');

    // Supports h4-h6 headings cleanly without raw `#` leakage
    const h4Host = document.createElement('div');
    renderSafeMarkdown(h4Host, '#### 四级标题说明');
    expect(h4Host.querySelector('h5.md-h3')?.textContent).toBe('四级标题说明');
  });

  it('collapses intermediate rounds into a toggleable summary once a turn completes, while keeping promoted drift reports expanded and active turns open', () => {
    const baseTs = 1_700_000_000_000;
    const fullReport =
      'AgentVault 是一个面向 Windows 开发者的本地 AI Agent 存储优化与归档工具。\n\n## 1. 整体架构\n- 零强制第三方依赖，支持 Zstd 压缩与 FTS5 检索\n- 双入口 CLI 与 Web UI，便携单文件打包。';

    const messages = [
      // Turn 1: single-round completed turn (no intermediate rounds -> no collapse bar)
      { id: 'u1', role: 'user' as const, round: 1, timestampMs: baseTs, parts: [{ kind: 'text' as const, text: 'hi' }] },
      {
        id: 'a1',
        role: 'assistant' as const,
        round: 1,
        timestampMs: baseTs + 2000,
        parts: [
          { kind: 'text' as const, text: '你好！我已就绪。' },
          { kind: 'walkthrough' as const, summary: '已回应问候', modifiedFiles: [], testStatus: 'not_run' as const, rounds: 1 },
        ],
      },
      // Turn 2: multi-round completed turn with intermediate tools + subagents + promoted Round 14 report + Round 15 short receipt
      { id: 'u2', role: 'user' as const, round: 2, timestampMs: baseTs + 10_000, parts: [{ kind: 'text' as const, text: '分析一下当前的代码库' }] },
      {
        id: 'a2',
        role: 'assistant' as const,
        round: 2,
        timestampMs: baseTs + 15_000,
        parts: [
          { kind: 'text' as const, text: '先获取项目概览与目录结构。' },
          {
            kind: 'tool_chain' as const,
            items: [
              { id: 't1', toolName: 'project_info', summary: '项目概览', status: 'ok' as const },
              { id: 't2', toolName: 'list_files', summary: '列出目录', status: 'ok' as const },
            ],
          },
        ],
      },
      {
        id: 'a3',
        role: 'assistant' as const,
        round: 3,
        timestampMs: baseTs + 30_000,
        parts: [
          { kind: 'text' as const, text: '派发 2 个子代理并行探索。' },
          { kind: 'subagent_group' as const, mode: 'parallel' as const, subagentIds: ['sub_core', 'sub_app'] },
        ],
      },
      {
        id: 'a14',
        role: 'assistant' as const,
        round: 14,
        timestampMs: baseTs + 180_000,
        isDriftRecoveryProse: true,
        parts: [{ kind: 'text' as const, text: fullReport }],
      },
      {
        id: 'a15',
        role: 'assistant' as const,
        round: 15,
        timestampMs: baseTs + 195_000,
        parts: [
          { kind: 'text' as const, text: '已完成 AgentVault 代码库分析（详见上一条回复中的架构拆解），以下补发本轮结束状态回执：' },
          { kind: 'walkthrough' as const, summary: '已完成全库分析。', modifiedFiles: [], testStatus: 'not_run' as const, rounds: 15 },
        ],
      },
    ];

    const segs = groupChatTimelineSegments(messages);
    expect(segs).toHaveLength(2);
    expect(segs[0]?.intermediateMessages).toHaveLength(0);
    expect(segs[1]?.completed).toBe(true);
    expect(segs[1]?.intermediateMessages.map((m) => m.id)).toEqual(['a2', 'a3']);
    expect(segs[1]?.finalMessages.map((m) => m.id)).toEqual(['a14', 'a15']);
    expect(segs[1]?.summary.readToolCount).toBe(2);
    expect(segs[1]?.summary.subagentCount).toBe(2);

    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = mountWorkbenchApp(root, {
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
    });

    ui.updateState({
      hostConnected: true,
      hostError: null,
      hostInfo: null,
      workspaces: [],
      preferences: { mode: 'agent', autoSend: true, selectedWorkspaceId: 'ws-1', agentAllowedCommands: [] },
      activeTabGemini: null,
      checkpoint: {
        sessionId: 's-fold',
        projectName: 'AgentVault',
        os: 'windows',
        binding: { tabId: 1, documentId: 'd1', conversationKey: 'conv:1', workspaceId: 'ws-1' },
        mode: 'agent',
        autoSend: true,
        state: 'COMPLETED',
        round: 15,
        maxRounds: 30,
        requestId: 'r15',
        pendingOutboundText: null,
        pendingNextRequestId: null,
        pendingNextRound: null,
        pendingApproval: null,
        activeJobId: null,
        operations: [],
        recentSummary: '已完成',
        modifiedFiles: [],
        testStatus: 'not_run',
        pauseReason: null,
        aiQuestion: null,
        finalSummary: '已完成全库分析。',
        logs: [],
        messages,
        updatedAtMs: baseTs + 195_000,
      },
    });

    // Only Turn 2 renders a collapsed process group; Turn 1 direct reply has ZERO status banner or redundant walkthrough card!
    const toggles = root.querySelectorAll<HTMLButtonElement>('[data-testid="wb-process-toggle"]');
    expect(toggles).toHaveLength(1);
    expect(toggles[0]!.getAttribute('aria-expanded')).toBe('false');
    expect(toggles[0]!.textContent).toContain('已耗时 3m 5s');
    expect(toggles[0]!.textContent).toContain('2 轮');
    expect(toggles[0]!.textContent).toContain('探索 2 项');
    expect(toggles[0]!.textContent).toContain('子代理 2 个');
    expect(root.querySelector('[data-testid="wb-process-direct-summary"]')).toBeNull();
    expect(root.querySelector('[data-testid="wb-walkthrough-card"]')).toBeNull();
    expect(root.querySelector('[data-testid="wb-process-steps"]')).toBeNull();
    expect(root.querySelector('[data-testid="wb-tool-chain"]')).toBeNull();

    // Promoted Round 14 full report is visible, short redundant receipt is omitted, and noisy round headers are gone!
    const streamText = root.querySelector('[data-testid="wb-chat-stream"]')!.textContent!;
    expect(streamText).toContain('零强制第三方依赖，支持 Zstd 压缩与 FTS5 检索');
    expect(streamText).not.toContain('以下补发本轮结束状态回执');
    expect(streamText).not.toContain('已完成 · 直接回复');

    // Clicking toggle expands the flat interleaved narrative (commentary <-> grouped activity <-> subagent inline line)
    toggles[0]!.click();
    expect(root.querySelector('[data-testid="wb-process-toggle"]')?.getAttribute('aria-expanded')).toBe('true');
    expect(root.querySelector('[data-testid="wb-process-steps"]')?.textContent).toContain('先获取项目概览与目录结构');
    expect(root.querySelector('[data-testid="wb-tool-chain"]')?.textContent).toContain('已探索 2 项');
    expect(root.querySelector('[data-testid="wb-subagent-group"]')?.textContent).toContain('sub_core 和 sub_app');

    // Clicking again collapses back
    root.querySelector<HTMLButtonElement>('[data-testid="wb-process-toggle"]')!.click();
    expect(root.querySelector('[data-testid="wb-process-steps"]')).toBeNull();

    root.remove();
  });

  it('coalesces consecutive cross-round tool calls, truncates long user prompts, renders compact subagent names, and links turn artifacts', () => {
    const baseTs = 1_700_000_000_000;
    const longPrompt =
      '继续完成 S11，从已封存的记录 284 接手。C 盘原归档可能已经清理，重新构建所需归档。先读本地约定，核对两份封存副本与下一个可用记录号。每个实验产物都需要完整校验 SHA-256 摘要、核验离线加载来源与 10 项拒绝用例，并补齐清理回执。';
    expect(isLongUserPrompt('hi')).toBe(false);
    expect(isLongUserPrompt('分析一下当前代码库')).toBe(false);
    expect(isLongUserPrompt(longPrompt)).toBe(true);
    expect(isLongUserPrompt('第一行\n第二行\n第三行\n第四行')).toBe(true);

    const intermediate = [
      {
        id: 'm1',
        role: 'assistant' as const,
        round: 1,
        timestampMs: baseTs + 1000,
        parts: [
          { kind: 'text' as const, text: '先检查环境并读取目录。' },
          {
            kind: 'tool_card' as const,
            item: {
              id: 'c1',
              logId: 'log-cmd-1',
              toolName: 'run_command',
              summary: '执行命令 Get-Location',
              commandLine: 'Get-Location; Get-ChildItem -Force',
              status: 'ok' as const,
              durationMs: 40,
            },
          },
        ],
      },
      {
        id: 'm2',
        role: 'assistant' as const,
        round: 2,
        timestampMs: baseTs + 2000,
        parts: [
          {
            kind: 'tool_card' as const,
            item: {
              id: 'c2',
              logId: 'log-cmd-2',
              toolName: 'run_command',
              summary: '执行命令 rg --files',
              commandLine: 'rg --files -g AGENTS.md',
              status: 'ok' as const,
              durationMs: 55,
            },
          },
        ],
      },
      {
        id: 'm3',
        role: 'assistant' as const,
        round: 3,
        timestampMs: baseTs + 3000,
        parts: [
          { kind: 'text' as const, text: '目录已核验完成，继续核对归档。' },
          {
            kind: 'tool_card' as const,
            item: {
              id: 'c3',
              toolName: 'edit_files',
              summary: '写入修改：src/a/index.ts',
              targetPaths: ['src/a/index.ts'],
              status: 'ok' as const,
              durationMs: 12,
            },
          },
        ],
      },
    ];

    const units = buildProcessNarrativeUnits(intermediate);
    expect(units.map((u) => u.kind)).toEqual([
      'commentary',
      'activity_group',
      'commentary',
      'activity_group',
    ]);
    const cmdGroup = units[1]!;
    expect(cmdGroup.kind).toBe('activity_group');
    if (cmdGroup.kind === 'activity_group') {
      expect(cmdGroup.items).toHaveLength(2);
      expect(formatActivityGroupSummary(cmdGroup.items).label).toBe('已执行 2 条命令');
    }

    const subSummary = formatSubagentInlineSummary(
      ['s1', 's2', 's3'],
      [
        { subagentId: 's1', role: 'explore', title: 'Handoff', status: 'completed', startedAtMs: 0, finishedAtMs: 1000 } as never,
        { subagentId: 's2', role: 'coder', title: 'Preview', status: 'completed', startedAtMs: 0, finishedAtMs: 1200 } as never,
        { subagentId: 's3', role: 'verifier', title: 'Cache', status: 'completed', startedAtMs: 0, finishedAtMs: 1500 } as never,
      ],
    );
    expect(subSummary.label).toBe('Handoff、Preview 和 Cache 已完成');

    const fullMsgs = [
      { id: 'u-long', role: 'user' as const, round: 1, timestampMs: baseTs, parts: [{ kind: 'text' as const, text: longPrompt }] },
      ...intermediate,
      {
        id: 'm-final',
        role: 'assistant' as const,
        round: 4,
        timestampMs: baseTs + 65_000,
        parts: [
          { kind: 'text' as const, text: '已封存记录 285，两份副本校验一致。' },
          {
            kind: 'walkthrough' as const,
            summary: '完成归档',
            modifiedFiles: ['src/a/index.ts', 'src/b/index.ts', 'outputs/receipt.json'],
            testStatus: 'passed' as const,
            rounds: 4,
          },
        ],
      },
    ];
    const segs = groupChatTimelineSegments(fullMsgs);
    const artifacts = extractTurnArtifactLinks(segs[0]!);
    expect(artifacts).toEqual([
      { path: 'src/a/index.ts', label: 'a/index.ts', icon: 'code' },
      { path: 'src/b/index.ts', label: 'b/index.ts', icon: 'code' },
      { path: 'outputs/receipt.json', label: 'receipt.json', icon: 'json' },
    ]);

    const root = document.createElement('div');
    document.body.appendChild(root);
    const ui = mountWorkbenchApp(root, {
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
    });
    ui.updateState({
      hostConnected: true,
      hostError: null,
      hostInfo: null,
      workspaces: [],
      preferences: { mode: 'agent', autoSend: true, selectedWorkspaceId: 'ws-1', agentAllowedCommands: [] },
      activeTabGemini: null,
      checkpoint: {
        sessionId: 's-codex',
        projectName: 'CodexStyle',
        os: 'windows',
        binding: { tabId: 1, documentId: 'd1', conversationKey: 'conv:c', workspaceId: 'ws-1' },
        mode: 'agent',
        autoSend: true,
        state: 'COMPLETED',
        round: 4,
        maxRounds: 30,
        requestId: 'r4',
        pendingOutboundText: null,
        pendingNextRequestId: null,
        pendingNextRound: null,
        pendingApproval: null,
        activeJobId: null,
        operations: [],
        recentSummary: '完成',
        modifiedFiles: ['src/a/index.ts', 'src/b/index.ts', 'outputs/receipt.json'],
        testStatus: 'passed',
        pauseReason: null,
        aiQuestion: null,
        finalSummary: '完成归档',
        logs: [
          { id: 'log-info', timestampMs: baseTs + 500, round: 1, kind: 'info', summary: 'session started' },
          { id: 'log-cmd-1', timestampMs: baseTs + 1000, round: 1, kind: 'tool', toolName: 'run_command', commandLine: 'Get-Location; Get-ChildItem -Force', summary: 'cmd1', stdout: 'FIRST_CMD_OUT' },
          { id: 'log-cmd-2', timestampMs: baseTs + 2000, round: 2, kind: 'tool', toolName: 'run_command', commandLine: 'rg --files -g AGENTS.md', summary: 'cmd2', stdout: 'SECOND_CMD_OUT' },
        ],
        messages: fullMsgs,
        updatedAtMs: baseTs + 65_000,
      },
    });

    // Long user prompt starts clamped with toggle button
    const userToggle = root.querySelector<HTMLButtonElement>('[data-testid="wb-user-msg-toggle"]')!;
    expect(userToggle.textContent).toContain('展开更多');
    expect(root.querySelector('.wb-user-bubble-content.is-clamped')).not.toBeNull();
    userToggle.click();
    expect(root.querySelector('[data-testid="wb-user-msg-toggle"]')?.textContent).toContain('收起');
    expect(root.querySelector('.wb-user-bubble-content.is-clamped')).toBeNull();

    // Artifact footer shows disambiguated links + inline passed verification status
    const artBar = root.querySelector('[data-testid="wb-artifact-links"]')!;
    expect(artBar.textContent).toContain('a/index.ts');
    expect(artBar.textContent).toContain('b/index.ts');
    expect(artBar.textContent).toContain('receipt.json');
    expect(artBar.textContent).toContain('测试已通过');

    // Expand process -> expand merged commands -> click FIRST command -> opens exact stdout despite info log!
    root.querySelector<HTMLButtonElement>('[data-testid="wb-process-toggle"]')!.click();
    const actHead = root.querySelector<HTMLButtonElement>('[data-testid="wb-activity-group"] .wb-chain-toggle')!;
    expect(actHead.textContent).toContain('已执行 2 条命令');
    actHead.click();
    const cmdRows = root.querySelectorAll<HTMLButtonElement>('[data-testid="wb-tool-card-run_command"]');
    expect(cmdRows).toHaveLength(2);
    expect(cmdRows[0]!.textContent).toContain('Get-Location; Get-ChildItem -Force');
    cmdRows[0]!.click();
    expect(root.querySelector('[data-testid="wb-right-body"]')?.textContent).toContain('FIRST_CMD_OUT');

    root.remove();
  });
});

describe('V2 Primary 3-Pane Workbench UI', () => {
  it('supports Chain Fold toggle, IME composition Enter guard, mid-flight steering, and /compact slash command', async () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    const enqueueSteering = vi.fn(async () => undefined);
    const requestCompaction = vi.fn(async () => '# 会话交接摘要\n- 已修改 src/calc.ts');
    const restoreLatestCheckpoint = vi.fn(async () => ['src/calc.ts']);

    const ui = mountWorkbenchApp(root, {
      openSetupPage: vi.fn(async () => undefined),
      openActivityPage: vi.fn(async () => undefined),
      focusGeminiTab: vi.fn(async () => undefined),
      pickWorkspace: vi.fn(async () => undefined),
      selectWorkspace: vi.fn(async () => undefined),
      updatePreferences: vi.fn(async () => undefined),
      startTask: vi.fn(async () => undefined),
      enqueueSteering,
      confirmSend: vi.fn(async () => undefined),
      decideApproval: vi.fn(async () => undefined),
      pause: vi.fn(async () => undefined),
      resume: vi.fn(async () => undefined),
      stop: vi.fn(async () => undefined),
      requestCompaction,
      restoreLatestCheckpoint,
    });

    ui.updateState({
      hostConnected: true,
      hostError: null,
      hostInfo: {
        hostName: 'com.geminicoding.bridge',
        hostVersion: '0.1.0',
        protocolVersion: 1,
        os: 'windows',
        arch: 'x86_64',
        maxFrameBytes: 262144,
        capabilities: ['fs', 'jobs'],
        privilegeNotice: 'Current user',
      },
      workspaces: [
        {
          workspaceId: 'ws-1',
          name: 'conjure',
          displayHint: 'D:\\workspace\\conjure',
          allowSendToGemini: true,
          lastUsedAtMs: Date.now(),
        },
      ],
      preferences: { mode: 'edit', autoSend: true, selectedWorkspaceId: 'ws-1', agentAllowedCommands: [] },
      activeTabGemini: { tabId: 1, conversationKey: 'conv:1', documentId: 'd1', generating: true, hasDraft: false },
      checkpoint: {
        sessionId: 's-v2',
        projectName: 'conjure',
        os: 'windows',
        binding: { tabId: 1, documentId: 'd1', conversationKey: 'conv:1', workspaceId: 'ws-1' },
        mode: 'edit',
        autoSend: true,
        state: 'WAIT_AI',
        round: 2,
        maxRounds: 30,
        requestId: 'r2',
        pendingOutboundText: null,
        pendingNextRequestId: null,
        pendingNextRound: null,
        pendingApproval: null,
        activeJobId: null,
        operations: [],
        recentSummary: '读取 2 个文件',
        modifiedFiles: ['src/calc.ts'],
        testStatus: 'pending_retest',
        pauseReason: null,
        aiQuestion: null,
        finalSummary: null,
        logs: [
          {
            id: 'l1',
            timestampMs: Date.now(),
            round: 1,
            kind: 'tool',
            toolName: 'edit_files',
            status: 'ok',
            durationMs: 14,
            summary: '修改 src/calc.ts',
            targetPaths: ['src/calc.ts'],
            diff: '--- a/src/calc.ts\n+++ b/src/calc.ts\n-return a - b;\n+return a + b;',
          },
        ],
        messages: [
          {
            id: 'm1',
            role: 'user',
            round: 1,
            timestampMs: Date.now(),
            parts: [{ kind: 'text', text: '修复 @src/calc.ts 的减法 Bug' }],
          },
          {
            id: 'm2',
            role: 'assistant',
            round: 1,
            timestampMs: Date.now(),
            parts: [
              { kind: 'text', text: '我先读取相关文件排查原因。' },
              {
                kind: 'tool_chain',
                items: [
                  { id: 'c1', toolName: 'read_files', summary: '读取 src/calc.ts', status: 'ok', durationMs: 12 },
                ],
              },
            ],
          },
        ],
        streamingText: '正在准备运行单元测试...',
        streamingInFence: true,
        steeringQueue: [],
        updatedAtMs: Date.now(),
      },
    });

    // Chain fold is collapsed by default; clicking expands it
    expect(root.querySelector('[data-testid="wb-tool-card-read_files"]')).toBeNull();
    root.querySelector<HTMLButtonElement>('.wb-chain-toggle')!.click();
    expect(root.querySelector('[data-testid="wb-tool-card-read_files"]')).not.toBeNull();

    // Streaming fence indicator visible & raw JSON hidden
    expect(root.querySelector('[data-testid="wb-live-streaming"]')!.textContent).toContain(
      '正在组装本地工具调用指令',
    );

    // IME composition Enter MUST NOT submit!
    const input = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!;
    input.value = '优先修测试';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true }));
    expect(enqueueSteering).not.toHaveBeenCalled();

    // Non-IME Enter submits mid-flight steering
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: false }));
    expect(enqueueSteering).toHaveBeenCalledWith('优先修测试');

    // /compact slash command invokes compaction handoff
    const input2 = root.querySelector<HTMLTextAreaElement>('[data-testid="wb-composer-input"]')!;
    input2.value = '/compact';
    input2.dispatchEvent(new Event('input'));
    root.querySelector<HTMLButtonElement>('[data-testid="wb-composer-submit"]')!.click();
    await vi.waitFor(() => {
      expect(requestCompaction).toHaveBeenCalledTimes(1);
    });

    root.remove();
  });

  it('supports dragging left and right pane dividers, clamping, mid-drag state deferral, double-click reset, keyboard adjust, and persistence', async () => {
    window.localStorage.removeItem(WORKBENCH_PANE_WIDTHS_STORAGE_KEY);
    const prevInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, writable: true, value: 1400 });

    const makePointer = (type: string, clientX: number, pointerId = 1, button = 0): Event => {
      const ev = new MouseEvent(type, { bubbles: true, cancelable: true, clientX, button });
      Object.defineProperty(ev, 'pointerId', { value: pointerId });
      return ev;
    };

    const makeController = () => ({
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
    });

    const root = document.createElement('div');
    document.body.appendChild(root);

    try {
      const ui = mountWorkbenchApp(root, makeController());
      const layout = root.querySelector<HTMLElement>('.wb-layout')!;
      // Right inspector starts collapsed by default; expand it to test right-pane resizing
      expect(layout.classList.contains('hide-right')).toBe(true);
      root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-toggle-right"]')!.click();
      expect(layout.classList.contains('hide-right')).toBe(false);
      const leftResizer = root.querySelector<HTMLElement>('[data-testid="wb-resizer-left"]')!;
      const rightResizer = root.querySelector<HTMLElement>('[data-testid="wb-resizer-right"]')!;

      expect(leftResizer.getAttribute('role')).toBe('separator');
      expect(rightResizer.getAttribute('role')).toBe('separator');
      expect(layout.style.getPropertyValue('--wb-left-width')).toBe('');
      expect(layout.style.getPropertyValue('--wb-right-width')).toBe('');

      // Drag left divider +92px (248 -> 340); live updateState mid-drag must be deferred without losing handle
      leftResizer.dispatchEvent(makePointer('pointerdown', 248));
      expect(layout.classList.contains('is-resizing')).toBe(true);
      expect(leftResizer.classList.contains('dragging')).toBe(true);

      ui.updateState({
        hostConnected: true,
        hostError: null,
        hostInfo: null,
        workspaces: [],
        preferences: { mode: 'edit', autoSend: false, selectedWorkspaceId: null, agentAllowedCommands: [] },
        activeTabGemini: null,
        checkpoint: null,
      });
      // Still same DOM node during drag
      expect(root.querySelector('[data-testid="wb-resizer-left"]')).toBe(leftResizer);

      window.dispatchEvent(makePointer('pointermove', 340));
      expect(layout.style.getPropertyValue('--wb-left-width')).toBe('340px');
      expect(leftResizer.getAttribute('aria-valuenow')).toBe('340');

      // Left pane has no artificial 480px cap: only bounded by right pane (396) + MIN_CENTER (320)
      window.dispatchEvent(makePointer('pointermove', 900));
      expect(layout.style.getPropertyValue('--wb-left-width')).toBe(
        `${1400 - 396 - MIN_CENTER_PANE_WIDTH_PX}px`,
      );

      // Drag back to 320px and release -> flushes deferred render and persists
      window.dispatchEvent(makePointer('pointermove', 320));
      window.dispatchEvent(makePointer('pointerup', 320));

      const afterFlushLayout = root.querySelector<HTMLElement>('.wb-layout')!;
      expect(afterFlushLayout.classList.contains('is-resizing')).toBe(false);
      expect(afterFlushLayout.style.getPropertyValue('--wb-left-width')).toBe('320px');
      expect(afterFlushLayout.textContent).toContain('Rust Host 已连接');

      // Drag right divider left by 104px (396 -> 500)
      const rightResizer2 = root.querySelector<HTMLElement>('[data-testid="wb-resizer-right"]')!;
      rightResizer2.dispatchEvent(makePointer('pointerdown', 1004));
      window.dispatchEvent(makePointer('pointermove', 900));
      expect(afterFlushLayout.style.getPropertyValue('--wb-right-width')).toBe('500px');

      // Drag right divider well past the old 760px cap:
      // 1) At right=900 (1400 - 320 - 900 = 180 >= 160), left smoothly shrinks to 180px while staying docked
      window.dispatchEvent(makePointer('pointermove', 500));
      expect(afterFlushLayout.style.getPropertyValue('--wb-right-width')).toBe('900px');
      expect(afterFlushLayout.style.getPropertyValue('--wb-left-width')).toBe('180px');
      expect(afterFlushLayout.classList.contains('auto-hide-left')).toBe(false);

      // 2) At right=960 (1400 - 320 - 960 = 120 < 160), left auto-hides so right can keep growing
      window.dispatchEvent(makePointer('pointermove', 440));
      expect(afterFlushLayout.style.getPropertyValue('--wb-right-width')).toBe('960px');
      expect(afterFlushLayout.style.getPropertyValue('--wb-left-width')).toBe('');
      expect(afterFlushLayout.classList.contains('auto-hide-left')).toBe(true);

      // 3) Dragging even further clamps right only by MIN_CENTER_PANE_WIDTH_PX (1400 - 320 = 1080)
      window.dispatchEvent(makePointer('pointermove', 100));
      expect(afterFlushLayout.style.getPropertyValue('--wb-right-width')).toBe(
        `${1400 - MIN_CENTER_PANE_WIDTH_PX}px`,
      );
      expect(afterFlushLayout.classList.contains('auto-hide-left')).toBe(true);

      // Clamp right divider to MIN_RIGHT_PANE_WIDTH_PX when dragged far right; left recovers automatically
      window.dispatchEvent(makePointer('pointermove', 1390));
      expect(afterFlushLayout.style.getPropertyValue('--wb-right-width')).toBe(
        `${MIN_RIGHT_PANE_WIDTH_PX}px`,
      );
      expect(afterFlushLayout.classList.contains('auto-hide-left')).toBe(false);
      expect(afterFlushLayout.style.getPropertyValue('--wb-left-width')).toBe('320px');

      // Release at a wide 960px right pane -> persists > 760px and moves left toggle to topbar for overlay access
      window.dispatchEvent(makePointer('pointermove', 440));
      window.dispatchEvent(makePointer('pointerup', 440));
      expect(afterFlushLayout.style.getPropertyValue('--wb-right-width')).toBe('960px');
      expect(afterFlushLayout.classList.contains('auto-hide-left')).toBe(true);
      expect(root.querySelector('.wb-topbar-left [data-testid="wb-btn-toggle-left"]')).not.toBeNull();

      // Clicking topbar toggle while left is auto-hidden by wide right opens left as an overlay drawer
      root.querySelector<HTMLButtonElement>('.wb-topbar-left [data-testid="wb-btn-toggle-left"]')!.click();
      expect(afterFlushLayout.classList.contains('left-overlay-open')).toBe(true);
      root.querySelector<HTMLElement>('[data-testid="wb-left-backdrop"]')!.click();
      expect(afterFlushLayout.classList.contains('left-overlay-open')).toBe(false);

      // Drag right back to 480px -> left automatically docks back at its saved 320px
      const rightResizer3 = root.querySelector<HTMLElement>('[data-testid="wb-resizer-right"]')!;
      rightResizer3.dispatchEvent(makePointer('pointerdown', 440));
      window.dispatchEvent(makePointer('pointermove', 920));
      window.dispatchEvent(makePointer('pointerup', 920));
      expect(afterFlushLayout.style.getPropertyValue('--wb-right-width')).toBe('480px');
      expect(afterFlushLayout.classList.contains('auto-hide-left')).toBe(false);
      expect(afterFlushLayout.style.getPropertyValue('--wb-left-width')).toBe('320px');

      // Persisted values survive remount (including wide right panes > 760px)
      expect(parsePersistedPaneWidths({ leftWidthPx: 540, rightWidthPx: 1280 })).toEqual({
        leftWidthPx: 540,
        rightWidthPx: 1280,
      });
      const root2 = document.createElement('div');
      document.body.appendChild(root2);
      mountWorkbenchApp(root2, makeController());
      const layout2 = root2.querySelector<HTMLElement>('.wb-layout')!;
      expect(layout2.classList.contains('hide-right')).toBe(true);
      expect(layout2.style.getPropertyValue('--wb-left-width')).toBe('320px');
      expect(layout2.style.getPropertyValue('--wb-right-width')).toBe('');
      // Re-expanding the right panel restores its persisted width
      root2.querySelector<HTMLButtonElement>('[data-testid="wb-btn-toggle-right"]')!.click();
      expect(layout2.classList.contains('hide-right')).toBe(false);
      expect(layout2.style.getPropertyValue('--wb-right-width')).toBe('480px');

      // Keyboard adjustment on right divider (ArrowLeft widens right pane by 16px, Shift by 48px)
      const rightResizerMounted = root2.querySelector<HTMLElement>('[data-testid="wb-resizer-right"]')!;
      rightResizerMounted.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', shiftKey: true }));
      expect(layout2.style.getPropertyValue('--wb-right-width')).toBe('528px');

      // Double-click resets each divider independently back to responsive defaults
      const leftResizerMounted = root2.querySelector<HTMLElement>('[data-testid="wb-resizer-left"]')!;
      leftResizerMounted.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      expect(layout2.style.getPropertyValue('--wb-left-width')).toBe('');
      expect(layout2.style.getPropertyValue('--wb-right-width')).toBe('528px');

      rightResizerMounted.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
      expect(layout2.style.getPropertyValue('--wb-right-width')).toBe('');
      expect(window.localStorage.getItem(WORKBENCH_PANE_WIDTHS_STORAGE_KEY)).toBeNull();
      root2.remove();

      // Wide screen: right panel is never artificially capped at 760px
      const wideScreen = resolveEffectivePaneWidths(
        { leftWidthPx: null, rightWidthPx: 1250 },
        { containerWidth: 1920, viewportWidth: 1920, showLeft: true, showRight: true },
      );
      expect(wideScreen.leftVisible).toBe(true);
      expect(wideScreen.rightVisible).toBe(true);
      expect(wideScreen.leftPx).toBe(248);
      expect(wideScreen.rightPx).toBe(1250);
      expect(wideScreen.rightMaxPx).toBe(1920 - MIN_CENTER_PANE_WIDTH_PX);

      // When right leaves >= MIN_LEFT (160), left shrinks smoothly to keep center >= 320px
      const shrunkLeft = resolveEffectivePaneWidths(
        { leftWidthPx: 420, rightWidthPx: 480 },
        { containerWidth: 1000, viewportWidth: 1000, showLeft: true, showRight: true },
      );
      expect(shrunkLeft.leftVisible).toBe(true);
      expect(shrunkLeft.leftPx).toBe(200);
      expect(shrunkLeft.rightPx).toBe(480);
      expect(shrunkLeft.leftWasShrunk).toBe(true);
      expect(shrunkLeft.rightWasShrunk).toBe(false);

      // When remaining space for left drops below MIN_LEFT (160), left auto-hides and right stays intact
      const autoHiddenLeft = resolveEffectivePaneWidths(
        { leftWidthPx: 420, rightWidthPx: 620 },
        { containerWidth: 1000, viewportWidth: 1000, showLeft: true, showRight: true },
      );
      expect(autoHiddenLeft.leftVisible).toBe(false);
      expect(autoHiddenLeft.leftAutoHidden).toBe(true);
      expect(autoHiddenLeft.canDockLeft).toBe(false);
      expect(autoHiddenLeft.leftPx).toBe(0);
      expect(autoHiddenLeft.rightVisible).toBe(true);
      expect(autoHiddenLeft.rightPx).toBe(620);

      // Compact width (680px >= 320 + 240): right stays visible, only left auto-hides
      const compactWithRight = resolveEffectivePaneWidths(
        { leftWidthPx: null, rightWidthPx: null },
        { containerWidth: 680, viewportWidth: 680, showLeft: true, showRight: true },
      );
      expect(compactWithRight.rightVisible).toBe(true);
      expect(compactWithRight.rightPx).toBe(280);
      expect(compactWithRight.leftVisible).toBe(false);
      expect(compactWithRight.leftAutoHidden).toBe(true);

      // Ultra-narrow width (< 320 + 240 = 560px): right also auto-hides to protect center minimum
      const ultraNarrow = resolveEffectivePaneWidths(
        { leftWidthPx: null, rightWidthPx: null },
        { containerWidth: 520, viewportWidth: 520, showLeft: true, showRight: true },
      );
      expect(ultraNarrow.rightVisible).toBe(false);
      expect(ultraNarrow.rightAutoHidden).toBe(true);
      expect(ultraNarrow.leftVisible).toBe(false);
      expect(ultraNarrow.leftAutoHidden).toBe(true);

      // Left-only mode hides left only when width < MIN_LEFT + MIN_CENTER (480px)
      const leftFitsAt640 = resolveEffectivePaneWidths(
        { leftWidthPx: null, rightWidthPx: null },
        { containerWidth: 640, viewportWidth: 640, showLeft: true, showRight: false },
      );
      expect(leftFitsAt640.leftVisible).toBe(true);
      expect(leftFitsAt640.leftAutoHidden).toBe(false);

      const leftTooNarrowAt460 = resolveEffectivePaneWidths(
        { leftWidthPx: null, rightWidthPx: null },
        { containerWidth: 460, viewportWidth: 460, showLeft: true, showRight: false },
      );
      expect(leftTooNarrowAt460.leftVisible).toBe(false);
      expect(leftTooNarrowAt460.leftAutoHidden).toBe(true);

      expect(clampResizedPaneWidth('right', 2000, 1920, 248)).toBe(1920 - MIN_CENTER_PANE_WIDTH_PX);
    } finally {
      window.localStorage.removeItem(WORKBENCH_PANE_WIDTHS_STORAGE_KEY);
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: prevInnerWidth,
      });
      root.remove();
    }
  });

  it('hides inline send-confirmation card during auto-send SEND_RESULT, keeping live status and manual/paused/mismatch cards', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      const ui = mountWorkbenchApp(root, {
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
      });

      const baseCp: TaskCheckpoint = {
        sessionId: 's-auto-card',
        projectName: 'gemini-coding-bridge',
        os: 'windows',
        binding: { tabId: 1, documentId: 'd1', conversationKey: 'conv:1', workspaceId: 'ws-1' },
        mode: 'agent',
        autoSend: true,
        state: 'SEND_RESULT',
        round: 3,
        maxRounds: 30,
        requestId: 'r3',
        pendingOutboundText: '```gcb\n{"v":1,"type":"results"}\n```',
        pendingNextRequestId: 'r4',
        pendingNextRound: 4,
        sendingOutbound: true,
        pendingApproval: null,
        activeJobId: null,
        operations: [],
        currentActivity: '第 3 轮本地工具已完成（读取/搜索 3 项），正在自动发送至 Gemini...',
        recentSummary: '读取/搜索 3 项',
        modifiedFiles: [],
        testStatus: 'not_run',
        pauseReason: null,
        aiQuestion: null,
        finalSummary: null,
        logs: [],
        messages: [],
        updatedAtMs: Date.now(),
      };

      const makeDash = (
        cpOverrides: Partial<TaskCheckpoint>,
        opts?: { autoSendPref?: boolean; activeConvKey?: string },
      ) => ({
        hostConnected: true,
        hostError: null,
        hostInfo: null,
        workspaces: [
          {
            workspaceId: 'ws-1',
            name: 'gemini-coding-bridge',
            displayHint: 'E:\\winsegit\\gemini-coding-bridge',
            allowSendToGemini: true,
            lastUsedAtMs: Date.now(),
          },
        ],
        preferences: {
          mode: 'agent' as const,
          autoSend: opts?.autoSendPref ?? true,
          selectedWorkspaceId: 'ws-1',
          agentAllowedCommands: [],
        },
        activeTabGemini: {
          tabId: 1,
          conversationKey: opts?.activeConvKey ?? 'conv:1',
          documentId: 'd1',
          generating: true,
          hasDraft: false,
        },
        checkpoint: { ...baseCp, ...cpOverrides },
      });

      // 1. Auto-sending SEND_RESULT: hide confirm card and render subtle live status row
      ui.updateState(makeDash({}));
      expect(root.querySelector('[data-testid="wb-inline-confirm-send"]')).toBeNull();
      expect(root.querySelector('[data-testid="wb-live-status"]')?.textContent).toContain(
        '正在自动发送至 Gemini',
      );
      expect(root.querySelector('[data-testid="wb-turn-pill"]')?.classList.contains('busy')).toBe(
        true,
      );

      // 2. Manual SEND_RESULT (autoSend=false): show confirm card
      ui.updateState(
        makeDash(
          {
            autoSend: false,
            sendingOutbound: false,
            currentActivity: '第 3 轮本地工具已完成，等待确认发送至 Gemini',
          },
          { autoSendPref: false },
        ),
      );
      expect(root.querySelector('[data-testid="wb-inline-confirm-send"]')).not.toBeNull();
      expect(root.querySelector('[data-testid="wb-btn-confirm-send"]')).not.toBeNull();

      // 3. PAUSED with autoSend=true (e.g. SEND_NOT_CONFIRMED): keep confirm/retry card visible
      ui.updateState(
        makeDash({
          state: 'PAUSED',
          autoSend: true,
          sendingOutbound: false,
          pauseReason: '发送失败 (SEND_NOT_CONFIRMED)',
        }),
      );
      expect(root.querySelector('[data-testid="wb-inline-confirm-send"]')).not.toBeNull();

      // 4. Route mismatch during SEND_RESULT even with autoSend=true: keep mismatch card visible
      ui.updateState(makeDash({ state: 'SEND_RESULT', sendingOutbound: true }, { activeConvKey: 'conv:other' }));
      expect(root.querySelector('[data-testid="wb-inline-confirm-send"]')).not.toBeNull();
      expect(root.querySelector('[data-testid="wb-btn-resume"]')).not.toBeNull();
    } finally {
      root.remove();
    }
  });

  it('expands the left sidebar as an overlay drawer when width is insufficient for docking and closes via backdrop, Escape, session click, or widening', async () => {
    const prevInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 460,
    });
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      const switchConversation = vi.fn(async () => ({ openedNewTab: false }));
      const ui = mountWorkbenchApp(
        root,
        {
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
          switchConversation,
        },
        { embedded: true },
      );

      ui.updateState({
        hostConnected: true,
        hostError: null,
        hostInfo: null,
        workspaces: [
          {
            workspaceId: 'ws-1',
            name: 'gemini-coding-bridge',
            displayHint: 'E:\\winsegit\\gemini-coding-bridge',
            allowSendToGemini: true,
            lastUsedAtMs: Date.now(),
          },
        ],
        preferences: {
          mode: 'agent',
          autoSend: true,
          selectedWorkspaceId: 'ws-1',
          agentAllowedCommands: [],
        },
        activeTabGemini: {
          tabId: 1,
          conversationKey: 'conv:1',
          documentId: 'd1',
          generating: false,
          hasDraft: false,
          platform: 'gemini',
        },
        recentSessions: [
          {
            sessionId: 's-other',
            projectName: 'gemini-coding-bridge',
            workspaceId: 'ws-1',
            conversationKey: 'conv:2',
            platform: 'gemini',
            state: 'IDLE',
            round: 2,
            title: '另一个历史会话',
            summary: '',
            updatedAtMs: Date.now() - 1000,
          },
        ],
        checkpoint: null,
      });

      // 1. At 460px (< MIN_LEFT 160 + MIN_CENTER 320), left sidebar is auto-hidden so toggle button renders in topbar
      expect(root.querySelector('.wb-layout')!.classList.contains('auto-hide-left')).toBe(true);
      expect(root.querySelector('.wb-layout')!.classList.contains('left-overlay-open')).toBe(false);
      const topToggle = root.querySelector<HTMLButtonElement>('.wb-topbar-left [data-testid="wb-btn-toggle-left"]');
      expect(topToggle).not.toBeNull();
      expect(topToggle?.getAttribute('aria-expanded')).toBe('false');
      expect(root.querySelector('[data-testid="wb-left-backdrop"]')).toBeNull();

      // 2. Clicking topbar toggle opens overlay drawer with backdrop and moves toggle into brand bar
      topToggle!.click();
      expect(root.querySelector('.wb-layout')!.classList.contains('left-overlay-open')).toBe(true);
      expect(root.querySelector<HTMLElement>('.wb-left')!.dataset.overlay).toBe('true');
      expect(root.querySelector('[data-testid="wb-left-backdrop"]')).not.toBeNull();
      const overlayToggle = root.querySelector<HTMLButtonElement>('.wb-left [data-testid="wb-btn-toggle-left"]');
      expect(overlayToggle).not.toBeNull();
      expect(overlayToggle?.getAttribute('aria-expanded')).toBe('true');

      // 3. Clicking backdrop closes overlay drawer
      root.querySelector<HTMLElement>('[data-testid="wb-left-backdrop"]')!.click();
      expect(root.querySelector('.wb-layout')!.classList.contains('left-overlay-open')).toBe(false);
      expect(root.querySelector('[data-testid="wb-left-backdrop"]')).toBeNull();

      // 4. Pressing Escape closes overlay drawer
      root.querySelector<HTMLButtonElement>('.wb-topbar-left [data-testid="wb-btn-toggle-left"]')!.click();
      expect(root.querySelector('.wb-layout')!.classList.contains('left-overlay-open')).toBe(true);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      expect(root.querySelector('.wb-layout')!.classList.contains('left-overlay-open')).toBe(false);

      // 5. Clicking a sidebar session item switches conversation and auto-closes overlay drawer
      root.querySelector<HTMLButtonElement>('.wb-topbar-left [data-testid="wb-btn-toggle-left"]')!.click();
      expect(root.querySelector('.wb-layout')!.classList.contains('left-overlay-open')).toBe(true);
      const sessionItem = root.querySelector<HTMLButtonElement>('[data-testid="wb-recent-session-item"]');
      expect(sessionItem).not.toBeNull();
      sessionItem!.click();
      expect(switchConversation).toHaveBeenCalledTimes(1);
      expect(root.querySelector('.wb-layout')!.classList.contains('left-overlay-open')).toBe(false);

      // 6. Widening viewport past 960px exits overlay mode back to docked sidebar
      root.querySelector<HTMLButtonElement>('.wb-topbar-left [data-testid="wb-btn-toggle-left"]')!.click();
      expect(root.querySelector('.wb-layout')!.classList.contains('left-overlay-open')).toBe(true);
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: 1280,
      });
      window.dispatchEvent(new Event('resize'));
      expect(root.querySelector('.wb-layout')!.classList.contains('left-overlay-open')).toBe(false);
      expect(root.querySelector('[data-testid="wb-left-backdrop"]')).toBeNull();
      expect(root.querySelector('.wb-left [data-testid="wb-btn-toggle-left"]')).not.toBeNull();

      // 7. Verify overlay CSS rules break out of 0px grid column with high z-index
      const { readFileSync } = await import('node:fs');
      const { resolve } = await import('node:path');
      const uxCss = readFileSync(
        resolve(__dirname, '../entrypoints/workbench/ux-polish.css'),
        'utf-8',
      );
      expect(uxCss).toContain('.wb-layout.left-overlay-open .wb-left');
      expect(uxCss).toContain('grid-column: auto;');
      expect(uxCss).toContain('pointer-events: auto;');
      expect(uxCss).toContain('.wb-left-backdrop');
    } finally {
      root.remove();
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: prevInnerWidth,
      });
    }
  });

  it('keeps the floating left overlay drawer and backdrop mounted without replaying enter animations across Gemini state refreshes', async () => {
    const prevInnerWidth = window.innerWidth;
    Object.defineProperty(window, 'innerWidth', {
      configurable: true,
      writable: true,
      value: 460,
    });
    const root = document.createElement('div');
    document.body.appendChild(root);
    try {
      const ui = mountWorkbenchApp(
        root,
        {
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
        },
        { embedded: true },
      );

      const baseNow = Date.now();
      const makeState = (opts: {
        cpState: 'WAIT_AI' | 'COMPLETED';
        streamingText?: string;
        updatedAtMs: number;
        extraSessionTitle?: string;
      }) => ({
        hostConnected: true,
        hostError: null,
        hostInfo: null,
        workspaces: [
          {
            workspaceId: 'ws-1',
            name: 'gemini-coding-bridge',
            displayHint: 'E:\\winsegit\\gemini-coding-bridge',
            allowSendToGemini: true,
            lastUsedAtMs: baseNow,
          },
        ],
        preferences: {
          mode: 'agent' as const,
          autoSend: true,
          selectedWorkspaceId: 'ws-1',
          agentAllowedCommands: [],
        },
        activeTabGemini: {
          tabId: 1,
          conversationKey: 'conv:1',
          documentId: 'd1',
          generating: opts.cpState === 'WAIT_AI',
          hasDraft: false,
          platform: 'gemini' as const,
        },
        recentSessions: [
          {
            sessionId: 's-other',
            projectName: 'gemini-coding-bridge',
            workspaceId: 'ws-1',
            conversationKey: 'conv:2',
            platform: 'gemini' as const,
            state: 'IDLE' as const,
            round: 2,
            title: opts.extraSessionTitle ?? '另一个历史会话',
            summary: '',
            updatedAtMs: baseNow - 60_000,
          },
        ],
        checkpoint: {
          sessionId: 's-active',
          projectName: 'gemini-coding-bridge',
          os: 'windows',
          platform: 'gemini' as const,
          binding: {
            tabId: 1,
            workspaceId: 'ws-1',
            conversationKey: 'conv:1',
            documentId: 'd1',
          },
          mode: 'agent' as const,
          autoSend: true,
          state: opts.cpState,
          round: 1,
          maxRounds: 30,
          requestId: 'r1',
          pendingOutboundText: null,
          pendingNextRequestId: null,
          pendingNextRound: null,
          pendingApproval: null,
          activeJobId: null,
          operations: [],
          recentSummary: '排查悬浮列表闪烁',
          modifiedFiles: [],
          testStatus: 'not_run' as const,
          pauseReason: null,
          aiQuestion: null,
          finalSummary: opts.cpState === 'COMPLETED' ? '已完成修复。' : null,
          logs: [],
          messages: [
            {
              id: 'm1',
              role: 'user' as const,
              round: 1,
              timestampMs: baseNow - 120_000,
              parts: [{ kind: 'text' as const, text: '修复悬浮列表闪烁' }],
            },
            ...(opts.cpState === 'COMPLETED'
              ? [
                  {
                    id: 'm2',
                    role: 'assistant' as const,
                    round: 1,
                    timestampMs: opts.updatedAtMs,
                    parts: [{ kind: 'text' as const, text: '已完成修复。' }],
                  },
                ]
              : []),
          ],
          streamingText: opts.streamingText,
          streamingInFence: false,
          steeringQueue: [],
          updatedAtMs: opts.updatedAtMs,
        },
      });

      ui.updateState(
        makeState({
          cpState: 'WAIT_AI',
          streamingText: 'Checking current layout...',
          updatedAtMs: baseNow - 5_000,
        }),
      );

      // 1. Opening the floating overlay applies the one-shot entering class
      root.querySelector<HTMLButtonElement>('.wb-topbar-left [data-testid="wb-btn-toggle-left"]')!.click();
      const layoutEl = root.querySelector<HTMLElement>('.wb-layout')!;
      const leftPaneEl = root.querySelector<HTMLElement>('.wb-left')!;
      const backdropEl = root.querySelector<HTMLElement>('[data-testid="wb-left-backdrop"]')!;
      const sessListEl = root.querySelector<HTMLElement>('.wb-session-list')!;
      expect(layoutEl.classList.contains('left-overlay-open')).toBe(true);
      expect(layoutEl.classList.contains('left-overlay-entering')).toBe(true);

      // Simulate open animation completion
      leftPaneEl.dispatchEvent(new Event('animationend'));
      expect(layoutEl.classList.contains('left-overlay-entering')).toBe(false);

      // 2. Streaming thought/text updates from Gemini do NOT recreate layout, backdrop, leftPane, or sessList
      ui.updateState(
        makeState({
          cpState: 'WAIT_AI',
          streamingText: 'Calculating responsive sidepanel layout widths...',
          updatedAtMs: baseNow - 2_000,
        }),
      );
      expect(root.querySelector('.wb-layout')).toBe(layoutEl);
      expect(root.querySelector('.wb-left')).toBe(leftPaneEl);
      expect(root.querySelector('[data-testid="wb-left-backdrop"]')).toBe(backdropEl);
      expect(root.querySelector('.wb-session-list')).toBe(sessListEl);
      expect(layoutEl.classList.contains('left-overlay-open')).toBe(true);
      expect(layoutEl.classList.contains('left-overlay-entering')).toBe(false);

      // 3. Request completion refresh (which DOES change sidebar status & items) still keeps
      //    the overlay shell and backdrop mounted without re-triggering enter animation
      ui.updateState(
        makeState({
          cpState: 'COMPLETED',
          updatedAtMs: baseNow,
          extraSessionTitle: '已同步的新标题',
        }),
      );
      expect(root.querySelector('.wb-layout')).toBe(layoutEl);
      expect(root.querySelector('.wb-left')).toBe(leftPaneEl);
      expect(root.querySelector('[data-testid="wb-left-backdrop"]')).toBe(backdropEl);
      expect(layoutEl.classList.contains('left-overlay-open')).toBe(true);
      expect(layoutEl.classList.contains('left-overlay-entering')).toBe(false);
      expect(leftPaneEl.textContent).toContain('已同步的新标题');

      // 4. Closing and re-opening plays the enter animation again cleanly
      backdropEl.click();
      expect(layoutEl.classList.contains('left-overlay-open')).toBe(false);
      expect(layoutEl.classList.contains('left-overlay-entering')).toBe(false);
      expect(root.querySelector('[data-testid="wb-left-backdrop"]')).toBeNull();

      root.querySelector<HTMLButtonElement>('.wb-topbar-left [data-testid="wb-btn-toggle-left"]')!.click();
      expect(layoutEl.classList.contains('left-overlay-open')).toBe(true);
      expect(layoutEl.classList.contains('left-overlay-entering')).toBe(true);

      // 5. Verify ux-polish.css only attaches overlay enter animations under .left-overlay-entering
      const { readFileSync } = await import('node:fs');
      const { resolve } = await import('node:path');
      const uxCss = readFileSync(
        resolve(__dirname, '../entrypoints/workbench/ux-polish.css'),
        'utf-8',
      );
      const steadyOverlayRule = uxCss.match(
        /\.wb-layout\.left-overlay-open\s+\.wb-left,\s*\.wb-layout\.hide-left\.left-overlay-open\s+\.wb-left\s*\{[^}]*\}/,
      )?.[0];
      expect(steadyOverlayRule).toBeTruthy();
      expect(steadyOverlayRule).not.toContain('animation:');
      const steadyBackdropRule = uxCss.match(/\.wb-left-backdrop\s*\{[^}]*\}/)?.[0];
      expect(steadyBackdropRule).toBeTruthy();
      expect(steadyBackdropRule).not.toContain('animation:');
      expect(uxCss).toContain('.wb-layout.left-overlay-open.left-overlay-entering .wb-left');
      expect(uxCss).toContain('.wb-layout.left-overlay-open.left-overlay-entering .wb-left-backdrop');
    } finally {
      root.remove();
      Object.defineProperty(window, 'innerWidth', {
        configurable: true,
        writable: true,
        value: prevInnerWidth,
      });
    }
  });

  it('strips duplicated tool verbs in activity rows and keeps bold markdown legible inside dark user bubbles', async () => {
    const readSingle = formatActivityGroupSummary([
      {
        id: 'c1',
        toolName: 'read_files',
        summary: '读取文件 extension/package.json',
        targetPaths: ['extension/package.json'],
        status: 'ok',
      },
    ]);
    expect(readSingle.label).toBe('已读取');
    expect(readSingle.detail).toBe('extension/package.json');

    const readMultiFolder = formatActivityGroupSummary([
      {
        id: 'c2',
        toolName: 'read_files',
        summary: '[image_splice] 正在读取文件 src/main.ts',
        targetPaths: ['src/main.ts'],
        status: 'ok',
      },
    ]);
    expect(readMultiFolder.label).toBe('已读取');
    expect(readMultiFolder.detail).toBe('[image_splice] src/main.ts');

    const listDir = formatActivityGroupSummary([
      {
        id: 'c3',
        toolName: 'list_files',
        summary: '列出目录：extension/src',
        status: 'ok',
      },
    ]);
    expect(listDir.label).toBe('已列出目录');
    expect(listDir.detail).toBe('extension/src');

    expect(
      formatActivityGroupSummary([
        { id: 'flow-1', toolName: 'flow_inspect', summary: '正在检查 Flow 页面、登录态与选择器', status: 'ok' },
        { id: 'flow-2', toolName: 'flow_get_status', summary: '正在核对 Flow 项目台账与生成进度', status: 'ok' },
      ]).label,
    ).toBe('已调用 2 项工具');
    expect(
      formatActivityGroupSummary([
        { id: 'read-1', toolName: 'read_files', summary: '读取文件 package.json', status: 'ok' },
        { id: 'flow-3', toolName: 'flow_inspect', summary: '正在检查 Flow 页面、登录态与选择器', status: 'ok' },
      ]).label,
    ).toBe('已探索 1 项并调用 1 项工具');

    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const styleCss = readFileSync(
      resolve(__dirname, '../entrypoints/workbench/style.css'),
      'utf-8',
    );
    const styleEl = document.createElement('style');
    styleEl.textContent = styleCss;
    document.head.appendChild(styleEl);

    const host = document.createElement('div');
    host.innerHTML = `
      <div class="wb-user-bubble">
        <div class="wb-user-bubble-content md-body">
          <ul class="md-list"><li><strong>提交全部 30 个修改文件</strong>：已完成</li></ul>
          <p class="md-p"><strong>重点说明</strong></p>
        </div>
      </div>
    `;
    document.body.appendChild(host);
    try {
      const listStrong = host.querySelector<HTMLElement>('.md-list strong')!;
      const pStrong = host.querySelector<HTMLElement>('.md-p strong')!;
      expect(window.getComputedStyle(listStrong).color).toBe('rgb(255, 255, 255)');
      expect(window.getComputedStyle(pStrong).color).toBe('rgb(255, 255, 255)');
    } finally {
      host.remove();
      styleEl.remove();
    }
  });
});
