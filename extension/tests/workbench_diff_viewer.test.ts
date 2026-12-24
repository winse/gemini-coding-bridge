import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { mountWorkbenchApp, WorkbenchController } from '../entrypoints/workbench/ui';
import { BridgeDashboardState } from '../src/runtime-messages';
import {
  ActivityLogEntry,
  compactPersistedLogs,
  SubagentSummaryRecord,
  TaskCheckpoint,
} from '../src/storage/indexeddb';
import {
  collectDiffLogs,
  collectUncoveredModifiedFiles,
  computeDiffStats,
  renderDiffInspectorPane,
  renderDiffLines,
} from '../src/workbench/inspector';
import { WORKBENCH_UI_STATE_STORAGE_KEY } from '../src/workbench/workbench-state';

function makeController(overrides: Partial<WorkbenchController> = {}): WorkbenchController {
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
    restoreLatestCheckpoint: vi.fn(async () => ['src/a.ts']),
    ...overrides,
  };
}

function makeDiffLog(
  id: string,
  round: number,
  timestampMs: number,
  paths: string[],
  diff: string,
  extra: Partial<ActivityLogEntry> = {},
): ActivityLogEntry {
  return {
    id,
    round,
    timestampMs,
    kind: 'tool',
    toolName: 'edit_files',
    summary: `修改 ${paths.join(', ')}`,
    targetPaths: paths,
    diff,
    ...extra,
  };
}

function makeDashboardState(
  checkpoint: TaskCheckpoint | null,
  overrides: Partial<BridgeDashboardState> = {},
): BridgeDashboardState {
  return {
    hostConnected: true,
    hostError: null,
    hostInfo: null,
    workspaces: [
      {
        workspaceId: 'ws-1',
        name: 'demo-repo',
        displayHint: 'E:\\demo-repo',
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
      conversationKey: 'conv:diff-test',
      documentId: 'doc-1',
      generating: false,
      hasDraft: false,
      platform: 'gemini',
    },
    recentSessions: [],
    checkpoint,
    ...overrides,
  };
}

function makeCheckpoint(
  logs: ActivityLogEntry[],
  modifiedFiles: string[],
  overrides: Partial<TaskCheckpoint> = {},
): TaskCheckpoint {
  return {
    sessionId: 'sess-diff-1',
    projectName: 'demo-repo',
    os: 'windows',
    platform: 'gemini',
    binding: {
      conversationKey: 'conv:diff-test',
      tabId: 1,
      documentId: 'doc-1',
      workspaceId: 'ws-1',
    },
    mode: 'agent',
    autoSend: true,
    state: 'COMPLETED',
    round: 13,
    maxRounds: 30,
    requestId: 'r13',
    startedAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_001_000_000,
    currentActivity: '已完成',
    recentSummary: '修改完成',
    modifiedFiles,
    messages: [],
    logs,
    operations: [],
    steeringQueue: [],
    followUpQueue: [],
    pendingOutboundText: null,
    pendingNextRequestId: null,
    pendingNextRound: null,
    sendingOutbound: false,
    pendingApproval: null,
    approvalQueueCount: 0,
    pendingFileLock: null,
    activeJobId: null,
    testStatus: 'passed',
    pauseReason: null,
    aiQuestion: null,
    finalSummary: null,
    ...overrides,
  };
}

describe('Diff History Retention, Multi-Diff Browsing, and Fullscreen Diff Viewer', () => {
  it('preserves older diff-bearing logs when compactPersistedLogs bounds long sessions', () => {
    const logs: ActivityLogEntry[] = [];
    for (let i = 0; i < 650; i += 1) {
      if (i === 10 || i === 45) {
        logs.push(
          makeDiffLog(
            `diff-early-${i}`,
            i + 1,
            1_700_000_000_000 + i * 1000,
            [`src/early_${i}.ts`],
            `--- a/src/early_${i}.ts\n+++ b/src/early_${i}.ts\n@@ -1,1 +1,1 @@\n-old\n+new`,
          ),
        );
      } else {
        logs.push({
          id: `log-${i}`,
          round: Math.floor(i / 5) + 1,
          timestampMs: 1_700_000_000_000 + i * 1000,
          kind: 'tool',
          toolName: 'read_files',
          summary: `read ${i}`,
        });
      }
    }

    const compacted = compactPersistedLogs(logs, 500, 120);
    expect(compacted.length).toBe(502);
    expect(compacted[0]!.id).toBe('diff-early-10');
    expect(compacted[1]!.id).toBe('diff-early-45');
    expect(compacted[2]!.id).toBe('log-150');
    expect(compacted[compacted.length - 1]!.id).toBe('log-649');
  });

  it('computes diff stats, parses line numbers, collects applied worktree diffs, and surfaces uncovered modified files', () => {
    const sampleDiff = [
      '--- a/src/alpha.ts',
      '+++ b/src/alpha.ts',
      '@@ -10,3 +10,4 @@',
      ' const keep = true;',
      '-const oldVal = 1;',
      '+const newVal = 2;',
      '+const extraVal = 3;',
    ].join('\n');

    const stats = computeDiffStats(sampleDiff);
    expect(stats).toEqual({
      added: 2,
      removed: 1,
      files: ['src/alpha.ts'],
    });

    const host = document.createElement('div');
    renderDiffLines(host, sampleDiff, { showLineNumbers: true, noWrap: true });
    const box = host.querySelector('.wb-diff-box')!;
    expect(box.classList.contains('has-line-numbers')).toBe(true);
    expect(box.classList.contains('is-nowrap')).toBe(true);
    expect(host.querySelectorAll('.wb-diff-line.file-head')).toHaveLength(2);
    expect(host.querySelectorAll('.wb-diff-line.hunk')).toHaveLength(1);
    expect(host.querySelectorAll('.wb-diff-line.add')).toHaveLength(2);
    expect(host.querySelectorAll('.wb-diff-line.del')).toHaveLength(1);
    const oldNums = Array.from(host.querySelectorAll('.wb-diff-ln-old')).map((n) => n.textContent);
    const newNums = Array.from(host.querySelectorAll('.wb-diff-ln-new')).map((n) => n.textContent);
    expect(oldNums).toEqual(['', '', '', '10', '11', '', '']);
    expect(newNums).toEqual(['', '', '', '10', '', '11', '12']);

    const appliedWtSub: SubagentSummaryRecord = {
      subagentId: 'sub_wt_1',
      canonicalPath: '/root/sub_wt_1',
      parentSessionId: 'sess-root',
      childSessionId: 'sess-wt',
      role: 'coder',
      title: 'Worktree coder',
      prompt: 'Edit beta.ts',
      isolation: 'worktree',
      worktreeDiff: '--- a/src/beta.ts\n+++ b/src/beta.ts\n@@ -1 +1 @@\n-a\n+b',
      worktreeApplied: true,
      worktreeDiscarded: false,
      status: 'completed',
      round: 4,
      maxRounds: 8,
      currentActivity: 'done',
      summary: 'done',
      modifiedFiles: ['src/beta.ts'],
      testStatus: 'passed',
      startedAtMs: 1_700_000_000_000,
      finishedAtMs: 1_700_000_010_000,
      messages: [],
      logs: [],
    };
    const collected = collectDiffLogs([], [appliedWtSub]);
    expect(collected).toHaveLength(1);
    expect(collected[0]!.subagentId).toBe('sub_wt_1');

    // Legacy logs with missing id must NOT collapse onto ":undefined" (previously dropped all but newest!)
    const idlessLogs: ActivityLogEntry[] = [
      {
        timestampMs: 2000,
        round: 5,
        kind: 'tool',
        toolName: 'edit_files',
        summary: 'edit b',
        targetPaths: ['src/b.ts'],
        diff: '--- a/src/b.ts\n+++ b/src/b.ts\n@@ -1 +1 @@\n-b1\n+b2',
      },
      {
        timestampMs: 1000,
        round: 2,
        kind: 'tool',
        toolName: 'edit_files',
        summary: 'edit a',
        targetPaths: ['src/a.ts'],
        diff: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-a1\n+a2',
      },
    ];
    expect(collectDiffLogs(idlessLogs)).toHaveLength(2);

    const uncovered = collectUncoveredModifiedFiles(
      ['src/alpha.ts', 'repo2/src/beta.ts', 'src/legacy_only.ts'],
      [makeDiffLog('d1', 1, 1000, ['src/alpha.ts'], sampleDiff), ...collected],
    );
    expect(uncovered).toEqual(['src/legacy_only.ts']);
  });

  it('supports unified scrollable list, prev/next stepping, quick jump, single-item view, and collapse in Diff pane', () => {
    const logs: ActivityLogEntry[] = [
      makeDiffLog('d3', 13, 3000, ['src/third.ts'], '--- a/src/third.ts\n+++ b/src/third.ts\n@@ -1 +1 @@\n-c1\n+c2'),
      makeDiffLog('d2', 8, 2000, ['src/second.ts'], '--- a/src/second.ts\n+++ b/src/second.ts\n@@ -1 +1 @@\n-b1\n+b2'),
      makeDiffLog('d1', 3, 1000, ['src/first.ts'], '--- a/src/first.ts\n+++ b/src/first.ts\n@@ -1 +1 @@\n-a1\n+a2'),
    ];

    const pane = document.createElement('div');
    const openFs = vi.fn();
    renderDiffInspectorPane(pane, {
      modifiedFiles: ['src/third.ts', 'src/second.ts', 'src/first.ts', 'src/earlier_unlogged.ts'],
      hasCheckpoint: true,
      reversedLogs: logs,
      onOpenFullscreen: openFs,
      restoreLatestCheckpoint: vi.fn(async () => []),
      showToast: vi.fn(),
    });

    // Default 'list' mode displays ALL 3 diff cards + uncovered file section
    expect(pane.querySelectorAll('.wb-diff-card')).toHaveLength(3);
    expect(pane.querySelector('[data-testid="wb-diff-counter"]')?.textContent).toBe('1 / 3');
    expect(pane.querySelector('[data-testid="wb-diff-card-0"]')?.classList.contains('is-active')).toBe(true);
    expect(pane.querySelector('[data-testid="wb-diff-uncovered-files"]')?.textContent).toContain(
      'src/earlier_unlogged.ts',
    );

    // Step next -> 2 / 3
    pane.querySelector<HTMLButtonElement>('[data-testid="wb-diff-next"]')!.click();
    expect(pane.querySelector('[data-testid="wb-diff-counter"]')?.textContent).toBe('2 / 3');
    expect(pane.querySelector('[data-testid="wb-diff-card-1"]')?.classList.contains('is-active')).toBe(true);

    // Switch to 'single' mode -> renders only the active diff (#2: src/second.ts)
    pane.querySelector<HTMLButtonElement>('[data-testid="wb-diff-mode-single"]')!.click();
    expect(pane.querySelectorAll('.wb-diff-card')).toHaveLength(1);
    expect(pane.textContent).toContain('R8 · src/second.ts');
    expect(pane.textContent).not.toContain('+c2');

    // Step next to 3 / 3 -> renders oldest diff (R3 · src/first.ts) and disables next button
    pane.querySelector<HTMLButtonElement>('[data-testid="wb-diff-next"]')!.click();
    expect(pane.querySelector('[data-testid="wb-diff-counter"]')?.textContent).toBe('3 / 3');
    expect(pane.textContent).toContain('R3 · src/first.ts');
    expect(pane.querySelector<HTMLButtonElement>('[data-testid="wb-diff-next"]')!.disabled).toBe(true);

    // Quick jump select back to index 0 (R13 · src/third.ts)
    const jumpSelect = pane.querySelector<HTMLSelectElement>('[data-testid="wb-diff-jump-select"]')!;
    jumpSelect.value = '0';
    jumpSelect.dispatchEvent(new Event('change'));
    expect(pane.querySelector('[data-testid="wb-diff-counter"]')?.textContent).toBe('1 / 3');
    expect(pane.textContent).toContain('R13 · src/third.ts');

    // Switch back to 'list' mode and collapse card 0
    pane.querySelector<HTMLButtonElement>('[data-testid="wb-diff-mode-all"]')!.click();
    expect(pane.querySelectorAll('.wb-diff-card')).toHaveLength(3);
    pane.querySelector<HTMLButtonElement>('[data-testid="wb-diff-card-toggle-0"]')!.click();
    expect(
      pane.querySelector('[data-testid="wb-diff-card-0"]')?.classList.contains('is-collapsed'),
    ).toBe(true);

    // Clicking fullscreen button calls callback with active diff key
    pane.querySelector<HTMLButtonElement>('[data-testid="wb-btn-diff-fullscreen"]')!.click();
    expect(openFs).toHaveBeenCalledWith(':d3');
  });

  it('opens full-page fullscreen Diff viewer with sidebar navigation, keyboard shortcuts, wrap toggle, live updates, and split-mode restoration', async () => {
    window.localStorage.removeItem(WORKBENCH_UI_STATE_STORAGE_KEY);
    const root = document.createElement('div');
    document.body.appendChild(root);
    const setInPageWorkbenchMode = vi.fn(async () => undefined);
    const ui = mountWorkbenchApp(
      root,
      makeController({ setInPageWorkbenchMode }),
      { embedded: true },
    );

    const chronologicalLogs: ActivityLogEntry[] = [
      makeDiffLog('d1', 2, 1000, ['src/first.ts'], '--- a/src/first.ts\n+++ b/src/first.ts\n@@ -1,1 +1,1 @@\n-old1\n+new1'),
      makeDiffLog('d2', 7, 2000, ['src/second.ts'], '--- a/src/second.ts\n+++ b/src/second.ts\n@@ -1,1 +1,1 @@\n-old2\n+new2'),
      makeDiffLog('d3', 13, 3000, ['src/third.ts'], '--- a/src/third.ts\n+++ b/src/third.ts\n@@ -1,1 +1,1 @@\n-old3\n+new3'),
    ];
    const cp = makeCheckpoint(chronologicalLogs, ['src/first.ts', 'src/second.ts', 'src/third.ts']);

    try {
      ui.updateState(makeDashboardState(cp, { inPageWorkbenchMode: 'split' }));

      // Open right inspector (collapsed by default in narrow embedded split mode) and switch to Diff tab
      const toggleRightBtn = root.querySelector<HTMLButtonElement>(
        '[data-testid="wb-btn-toggle-right"]',
      );
      if (toggleRightBtn && root.querySelector('.wb-layout')?.classList.contains('hide-right')) {
        toggleRightBtn.click();
      }
      root.querySelector<HTMLButtonElement>('[data-testid="wb-rtab-diff"]')!.click();

      // Open fullscreen Diff viewer from embedded split mode -> requests 'full' mode
      root.querySelector<HTMLButtonElement>('[data-testid="wb-btn-diff-fullscreen"]')!.click();
      expect(setInPageWorkbenchMode).toHaveBeenCalledWith('full');

      const overlay = root.querySelector<HTMLElement>('[data-testid="wb-diff-fullscreen-overlay"]');
      expect(overlay).not.toBeNull();
      expect(overlay!.classList.contains('wb-modal')).toBe(true);
      expect(overlay!.querySelector('[data-testid="wb-diff-fs-counter"]')?.textContent).toBe('1 / 3');
      expect(overlay!.querySelectorAll('.wb-diff-fs-nav-item')).toHaveLength(3);
      expect(overlay!.querySelectorAll('.wb-diff-card')).toHaveLength(3);

      // Wrap toggle switches between horizontal scroll (noWrap) and line wrap
      const wrapBtn = overlay!.querySelector<HTMLButtonElement>('[data-testid="wb-diff-fs-wrap-toggle"]')!;
      expect(wrapBtn.textContent).toBe('横向滚动');
      expect(overlay!.querySelector('.wb-diff-box')?.classList.contains('is-nowrap')).toBe(true);
      wrapBtn.click();
      expect(
        overlay!.querySelector<HTMLButtonElement>('[data-testid="wb-diff-fs-wrap-toggle"]')!.textContent,
      ).toBe('自动换行');
      expect(overlay!.querySelector('.wb-diff-box')?.classList.contains('is-nowrap')).toBe(false);

      // Switch to single-item mode inside fullscreen & step via keyboard ArrowRight / ArrowLeft
      overlay!.querySelector<HTMLButtonElement>('[data-testid="wb-diff-fs-mode-single"]')!.click();
      expect(overlay!.querySelectorAll('.wb-diff-card')).toHaveLength(1);
      expect(overlay!.querySelector('[data-testid="wb-diff-fs-main"]')?.textContent).toContain('R13 · src/third.ts');

      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
      expect(overlay!.querySelector('[data-testid="wb-diff-fs-counter"]')?.textContent).toBe('2 / 3');
      expect(overlay!.querySelector('[data-testid="wb-diff-fs-main"]')?.textContent).toContain('R7 · src/second.ts');

      // Sidebar click jumps directly to oldest diff (#3: R2 · src/first.ts)
      overlay!.querySelector<HTMLButtonElement>('[data-testid="wb-diff-fs-nav-2"]')!.click();
      expect(overlay!.querySelector('[data-testid="wb-diff-fs-counter"]')?.textContent).toBe('3 / 3');
      expect(overlay!.querySelector('[data-testid="wb-diff-fs-main"]')?.textContent).toContain('R2 · src/first.ts');

      // Live checkpoint update appends a 4th diff while fullscreen is open, keeping user anchored to d1
      const cpUpdated = makeCheckpoint(
        [
          ...chronologicalLogs,
          makeDiffLog('d4', 14, 4000, ['src/fourth.ts'], '--- a/src/fourth.ts\n+++ b/src/fourth.ts\n@@ -1 +1 @@\n-old4\n+new4'),
        ],
        ['src/first.ts', 'src/second.ts', 'src/third.ts', 'src/fourth.ts'],
        { round: 14 },
      );
      ui.updateState(makeDashboardState(cpUpdated, { inPageWorkbenchMode: 'full' }));
      expect(overlay!.querySelector('[data-testid="wb-diff-fs-counter"]')?.textContent).toBe('4 / 4');
      expect(overlay!.querySelector('[data-testid="wb-diff-fs-main"]')?.textContent).toContain('R2 · src/first.ts');

      // Pressing Escape closes fullscreen and restores embedded split mode
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      expect(root.querySelector('[data-testid="wb-diff-fullscreen-overlay"]')).toBeNull();
      expect(setInPageWorkbenchMode).toHaveBeenLastCalledWith('split');

      // Underlying right inspector stayed synced with 'single' mode and selected diff
      expect(root.querySelector('[data-testid="wb-diff-counter"]')?.textContent).toBe('4 / 4');
    } finally {
      root.remove();
      window.localStorage.removeItem(WORKBENCH_UI_STATE_STORAGE_KEY);
    }
  });

  it('guards CSS rules against flex-shrink diff squishing and enforces true full-viewport fullscreen overlay', () => {
    const styleCss = readFileSync(
      resolve(__dirname, '../entrypoints/workbench/style.css'),
      'utf-8',
    );
    expect(styleCss).toMatch(
      /\.wb-right-body\[data-right-tab='diff'\] > \* \{[^}]*flex-shrink:\s*0;/s,
    );
    expect(styleCss).toMatch(
      /\.wb-right-body\[data-right-tab='diff'\] \.wb-diff-box \{[^}]*max-height:\s*none;[^}]*overflow-y:\s*visible;/s,
    );
    expect(styleCss).toMatch(
      /\.wb-diff-fullscreen-overlay \{[^}]*position:\s*fixed;[^}]*inset:\s*0;[^}]*width:\s*100vw;[^}]*height:\s*100vh;/s,
    );
  });
});
