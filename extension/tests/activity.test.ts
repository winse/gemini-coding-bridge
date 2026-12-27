import { describe, expect, it, vi } from 'vitest';
import { mountActivityPageApp } from '../entrypoints/activity/ui';
import {
  computeActivityStats,
  extractCommandLineFromArgs,
  extractTargetPathsFromArgs,
  filterActivityEntries,
  formatDurationMs,
} from '../src/activity/model';
import { ActivityLogEntry, type ChatMessage } from '../src/storage/indexeddb';
import { renderArtifactFooter } from '../src/workbench/chat-stream/activity-cards';
import { getTurnWalkthroughMeta, type TurnWalkthroughMeta } from '../src/workbench/timeline';

describe('Completion card test evidence', () => {
  const message = (round: number, testStatus: TurnWalkthroughMeta['testStatus']): ChatMessage => ({
    id: String(round),
    role: 'assistant',
    round,
    timestampMs: round,
    parts: [{ kind: 'walkthrough', summary: 'Updated', modifiedFiles: ['a.ts'], testStatus, rounds: round }],
  });

  it.each(['not_run', 'pending_retest', 'unknown', 'failed', 'passed'] as const)(
    'shows only the latest status after another edit (%s)',
    (status) => {
      const meta = getTurnWalkthroughMeta([message(1, 'passed'), message(2, status)]);
      expect(meta?.testStatus).toBe(status);
      const bar = renderArtifactFooter([{ path: 'a.ts', label: 'a.ts', icon: 'code' }], meta?.testStatus, vi.fn());
      expect(bar?.querySelector('.wb-artifact-link')?.textContent).toContain('a.ts');
      expect(bar?.querySelector('.wb-verify-inline.ok')?.textContent).toBe(
        status === 'passed' ? '测试已通过' : undefined,
      );
      expect(bar?.querySelector('.wb-verify-inline.err')?.textContent).toBe(
        status === 'failed' ? '测试未通过' : undefined,
      );
    },
  );
});

const SAMPLE_LOGS: ActivityLogEntry[] = [
  {
    id: 'l1',
    timestampMs: 1700000001000,
    round: 1,
    kind: 'tool',
    toolName: 'read_files',
    status: 'ok',
    durationMs: 18,
    summary: '读取 src/calculator.mjs 等 2 个文件',
    targetPaths: ['src/calculator.mjs', 'src/calculator.test.mjs'],
    argsJson: JSON.stringify({ files: [{ path: 'src/calculator.mjs' }, { path: 'src/calculator.test.mjs' }] }, null, 2),
    rawOutputJson: '{"files":[{"path":"src/calculator.mjs"}]}',
  },
  {
    id: 'l2',
    timestampMs: 1700000005000,
    round: 2,
    kind: 'tool',
    toolName: 'run_command',
    status: 'error',
    durationMs: 412,
    exitCode: 1,
    summary: '执行本地命令：node src/calculator.test.mjs',
    commandLine: 'node src/calculator.test.mjs',
    argsJson: JSON.stringify({ program: 'node', args: ['src/calculator.test.mjs'] }, null, 2),
    stdout: '',
    stderr: 'AssertionError: 2 + 3 must equal 5 (-1 !== 5)',
  },
  {
    id: 'l3',
    timestampMs: 1700000012000,
    round: 3,
    kind: 'approval',
    toolName: 'edit_files',
    status: 'pending',
    summary: '等待用户批准：编辑 src/calculator.mjs (+1/-1)',
    targetPaths: ['src/calculator.mjs'],
    diff: '--- a/src/calculator.mjs\n+++ b/src/calculator.mjs\n@@ -1,3 +1,3 @@\n-  return a - b;\n+  return a + b;',
  },
  {
    id: 'l4',
    timestampMs: 1700000020000,
    round: 4,
    kind: 'tool',
    toolName: 'run_command',
    status: 'ok',
    durationMs: 1240,
    exitCode: 0,
    summary: '执行本地命令：node src/calculator.test.mjs',
    commandLine: 'node src/calculator.test.mjs',
    argsJson: JSON.stringify({ program: 'node', args: ['src/calculator.test.mjs'] }, null, 2),
    stdout: 'PASS: calculator.test.mjs\n',
    stderr: '',
  },
];

describe('Activity Audit Model: Filtering, Stats & Args Extraction', () => {
  it('computes accurate tool counts, error counts, and cumulative duration', () => {
    const stats = computeActivityStats(SAMPLE_LOGS);
    expect(stats.totalEntries).toBe(4);
    expect(stats.toolCalls).toBe(4);
    expect(stats.succeededTools).toBe(2);
    expect(stats.failedEntries).toBe(1);
    expect(stats.totalDurationMs).toBe(1670);
    expect(formatDurationMs(412)).toBe('412 ms');
    expect(formatDurationMs(1670)).toBe('1.67 s');
  });

  it('filters by kind, error-only, and keyword across commands/paths/stderr', () => {
    expect(filterActivityEntries(SAMPLE_LOGS, { kind: 'error', search: '' })).toHaveLength(1);
    expect(filterActivityEntries(SAMPLE_LOGS, { kind: 'approval', search: '' })).toHaveLength(1);
    expect(filterActivityEntries(SAMPLE_LOGS, { kind: 'all', search: 'AssertionError' })).toHaveLength(1);
    expect(filterActivityEntries(SAMPLE_LOGS, { kind: 'all', search: 'calculator.test.mjs' })).toHaveLength(3);
  });

  it('extracts target file paths and command line cleanly from tool args', () => {
    expect(
      extractTargetPathsFromArgs({
        edits: [{ path: 'src/a.ts' }, { path: 'src/b.ts' }],
      }),
    ).toEqual(['src/a.ts', 'src/b.ts']);
    expect(
      extractCommandLineFromArgs({ program: 'mvn.cmd', args: ['test', '-DskipITs'] }),
    ).toBe('mvn.cmd test -DskipITs');
  });
});

describe('Activity Audit Inspector UI (DOM & XSS Safety)', () => {
  it('renders timeline, switches detail tabs (IO / Args / Diff / Raw), and escapes XSS payloads via textContent', () => {
    const root = document.createElement('div');
    document.body.appendChild(root);

    const ui = mountActivityPageApp(root, {
      refreshState: vi.fn(),
      exportHostLogs: vi.fn(async () => '{}'),
    });

    ui.updateState({
      hostConnected: true,
      hostError: null,
      hostInfo: null,
      workspaces: [],
      preferences: { mode: 'edit', autoSend: false, selectedWorkspaceId: null, agentAllowedCommands: [] },
      activeTabGemini: null,
      checkpoint: {
        sessionId: 's-audit',
        projectName: 'conjure',
        os: 'windows',
        binding: { tabId: 1, documentId: 'd1', conversationKey: 'conv:1', workspaceId: 'ws-1' },
        mode: 'edit',
        autoSend: false,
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
        recentSummary: '任务完成',
        modifiedFiles: ['src/calculator.mjs'],
        testStatus: 'passed',
        pauseReason: null,
        aiQuestion: null,
        finalSummary: 'done',
        logs: [
          ...SAMPLE_LOGS,
          {
            id: 'l-xss',
            timestampMs: 1700000025000,
            round: 4,
            kind: 'tool',
            toolName: 'run_command',
            status: 'ok',
            durationMs: 55,
            exitCode: 0,
            summary: 'XSS Check',
            commandLine: 'echo "<img src=x onerror=alert(1)>"',
            stdout: '<script>alert(1)</script>',
          },
        ],
        updatedAtMs: 1700000025000,
      },
    });

    // Latest entry (l-xss) is auto-selected; script/img tags must never execute or enter DOM
    expect(root.querySelector('script')).toBeNull();
    expect(root.querySelector('img')).toBeNull();
    expect(root.querySelector('[data-testid="detail-tab-content"]')!.textContent).toContain(
      '<script>alert(1)</script>',
    );

    // Filter to "仅看失败" -> shows only the failing test run (exit 1)
    root.querySelector<HTMLButtonElement>('[data-testid="filter-error"]')!.click();
    expect(root.querySelector('[data-testid="activity-timeline-list"]')!.textContent).toContain('exit 1');
    expect(root.querySelector('[data-testid="detail-tab-content"]')!.textContent).toContain('AssertionError');

    // Switch back to all and select approval entry -> Diff tab renders green/red lines
    root.querySelector<HTMLButtonElement>('[data-testid="filter-all"]')!.click();
    root.querySelector<HTMLButtonElement>('[data-testid="timeline-item-2"]')!.click();
    expect(root.querySelector('.diff-line.add')!.textContent).toContain('+  return a + b;');
    expect(root.querySelector('.diff-line.del')!.textContent).toContain('-  return a - b;');

    root.remove();
  });
});
