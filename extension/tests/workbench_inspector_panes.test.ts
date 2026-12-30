import { describe, expect, it, vi } from 'vitest';
import { mountWorkbenchApp } from '../entrypoints/workbench/ui';
import { McpHubSnapshot, McpImportCandidate } from '../src/mcp/catalog';
import {
  ActivityLogEntry,
  BackgroundJobRecord,
  SubagentSummaryRecord,
  TaskCheckpoint,
} from '../src/storage/indexeddb';
import {
  buildRightInspectorTabsConfig,
  computeRightInspectorSignature,
  findFleetTargetElement,
  fleetJumpTargetKey,
  formatSubagentStatus,
  renderDiffInspectorPane,
  renderDiffLines,
  renderFleetInspectorPane,
  renderMcpInspectorPane,
  renderProgressSettingsInspectorPane,
  renderTerminalInspectorPane,
} from '../src/workbench/inspector';

function makeSubagent(overrides: Partial<SubagentSummaryRecord> = {}): SubagentSummaryRecord {
  return {
    subagentId: 'sub_coder_1',
    canonicalPath: '/root/sub_coder_1',
    parentSessionId: 'sess-root',
    childSessionId: 'sess-child-1',
    role: 'coder',
    title: '重构右侧检视器面板',
    prompt: '抽取右侧面板各 Tab 为独立模块',
    isolation: 'worktree',
    scopePaths: ['extension/src/workbench/inspector'],
    worktreeWorkspaceId: 'ws-wt-1',
    worktreeDiff: '--- a/ui.ts\n+++ b/ui.ts\n@@ -1,2 +1,2 @@\n-old\n+new',
    worktreeApplied: false,
    worktreeDiscarded: false,
    status: 'running',
    round: 2,
    maxRounds: 8,
    currentActivity: '正在编写模块化测试...',
    summary: '已完成 **5 个面板** 抽取。',
    modifiedFiles: ['extension/entrypoints/workbench/ui.ts'],
    testStatus: 'passed',
    startedAtMs: 1_700_000_000_000,
    messages: [],
    logs: [
      {
        id: 'log-sub-1',
        timestampMs: 1_700_000_001_000,
        round: 1,
        kind: 'tool',
        toolName: 'read_files',
        summary: '读取 ui.ts 结构',
      },
    ],
    ...overrides,
  };
}

function makeBgJob(overrides: Partial<BackgroundJobRecord> = {}): BackgroundJobRecord {
  return {
    jobId: 'job-vitest-1',
    sessionId: 'sess-root',
    workspaceId: 'ws-1',
    commandLine: 'npx vitest run',
    status: 'running',
    exitCode: null,
    startedAtMs: 1_700_000_000_000,
    durationMs: 2450,
    stdout: 'PASS extension/tests/workbench_inspector_panes.test.ts',
    stderr: '',
    stdoutCursor: 54,
    stderrCursor: 0,
    compactionLabel: 'Builtin Compactor',
    ...overrides,
  };
}

describe('Extracted Right-Hand Inspector View Modules', () => {
  it('preserves canonical tab ordering and dynamic badge counts', () => {
    const emptyTabs = buildRightInspectorTabsConfig({
      fleetCount: 0,
      modifiedCount: 0,
      activeMcpToolCount: 0,
    });
    expect(emptyTabs.map((t) => `${t.id}:${t.label}`)).toEqual([
      'fleet:任务',
      'terminal:终端与调用',
      'diff:Diff (0)',
      'mcp:MCP',
      'progress:配置项',
    ]);

    const populatedTabs = buildRightInspectorTabsConfig({
      fleetCount: 3,
      modifiedCount: 5,
      activeMcpToolCount: 7,
    });
    expect(populatedTabs.map((t) => `${t.id}:${t.label}`)).toEqual([
      'fleet:任务 (3)',
      'terminal:终端与调用',
      'diff:Diff (5)',
      'mcp:MCP (7)',
      'progress:配置项',
    ]);
  });

  it('renders unified diff lines with add/del/hunk classes and handles rollback actions', async () => {
    const diffHost = document.createElement('div');
    renderDiffLines(
      diffHost,
      '--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n-const x = 1;\n+const x = 2;\n context',
    );
    expect(diffHost.querySelectorAll('.wb-diff-line.add')).toHaveLength(1);
    expect(diffHost.querySelectorAll('.wb-diff-line.del')).toHaveLength(1);
    expect(diffHost.querySelectorAll('.wb-diff-line.hunk')).toHaveLength(1);

    const pane = document.createElement('div');
    const restoreLatestCheckpoint = vi.fn(async () => ['src/a.ts', 'src/b.ts']);
    const toasts: string[] = [];
    const logs: ActivityLogEntry[] = [
      {
        id: 'd1',
        timestampMs: 1000,
        round: 3,
        kind: 'tool',
        toolName: 'edit_files',
        summary: '修改 a.ts',
        targetPaths: ['src/a.ts'],
        subagentId: 'sub_coder_1',
        diff: '@@ -1 +1 @@\n-a\n+b',
      },
    ];

    renderDiffInspectorPane(pane, {
      modifiedFiles: ['src/a.ts', 'src/b.ts'],
      hasCheckpoint: true,
      reversedLogs: logs,
      restoreLatestCheckpoint,
      showToast: (msg) => toasts.push(msg),
    });

    expect(pane.textContent).toContain('已修改文件 (2)');
    expect(pane.textContent).toContain('@sub_coder_1 · R3 · src/a.ts');
    const rollbackBtn = pane.querySelector<HTMLButtonElement>('[data-testid="wb-btn-rollback"]');
    expect(rollbackBtn).not.toBeNull();
    rollbackBtn!.click();
    await Promise.resolve();
    expect(restoreLatestCheckpoint).toHaveBeenCalledTimes(1);
    expect(toasts[0]).toContain('已安全回滚 2 个文件');

    // Empty session shows empty-state prompt
    const emptyDiffPane = document.createElement('div');
    renderDiffInspectorPane(emptyDiffPane, {
      modifiedFiles: [],
      hasCheckpoint: true,
      reversedLogs: [],
      restoreLatestCheckpoint,
      showToast: () => undefined,
    });
    expect(emptyDiffPane.textContent).toContain('当前会话尚未产生代码变更 Diff。');

    // Legacy checkpoint with modifiedFiles but no diff logs shows modified file list fallback
    const fallbackDiffPane = document.createElement('div');
    renderDiffInspectorPane(fallbackDiffPane, {
      modifiedFiles: ['docker/docker-compose.runtime.yml', 'scripts/start.ps1'],
      hasCheckpoint: true,
      reversedLogs: [],
      restoreLatestCheckpoint,
      showToast: () => undefined,
    });
    expect(fallbackDiffPane.textContent).toContain('已修改文件 (2)');
    expect(fallbackDiffPane.textContent).not.toContain('当前会话尚未产生代码变更 Diff。');
    expect(fallbackDiffPane.textContent).toContain('docker/docker-compose.runtime.yml');
    expect(fallbackDiffPane.textContent).toContain('scripts/start.ps1');

    // Shared subagent diffs surface in parent Diff pane
    const sharedSub = makeSubagent({
      subagentId: 'sub_worker_2',
      isolation: 'shared',
      status: 'completed',
      modifiedFiles: ['src/helper.ts'],
      logs: [
        {
          id: 'sub-d1',
          timestampMs: 2000,
          round: 2,
          kind: 'tool',
          toolName: 'edit_files',
          summary: '修改 helper.ts',
          targetPaths: ['src/helper.ts'],
          diff: '--- a/src/helper.ts\n+++ b/src/helper.ts\n-old\n+new',
        },
      ],
    });
    const subDiffPane = document.createElement('div');
    renderDiffInspectorPane(subDiffPane, {
      modifiedFiles: ['src/helper.ts'],
      hasCheckpoint: true,
      reversedLogs: [],
      subagents: [sharedSub],
      restoreLatestCheckpoint,
      showToast: () => undefined,
    });
    expect(subDiffPane.textContent).toContain('@sub_worker_2 · R2 · src/helper.ts');
    expect(subDiffPane.querySelectorAll('.wb-diff-line.add')).toHaveLength(1);
  });

  it('renders full local terminal stdout/stderr buffers and JSON fallback', () => {
    const emptyPane = document.createElement('div');
    renderTerminalInspectorPane(emptyPane, { reversedLogs: [], selectedLogIdx: null });
    expect(emptyPane.textContent).toContain('暂无工具与命令调用输出');

    const logs: ActivityLogEntry[] = [
      {
        id: 'l2',
        timestampMs: 2000,
        round: 4,
        kind: 'tool',
        toolName: 'run_command',
        summary: 'cargo test',
        durationMs: 1200,
        commandLine: 'cargo test --workspace',
        stdout: 'test result: ok. 67 passed',
        stderr: 'warning: minor note',
        compactionLabel: 'RTK 1.2',
      },
      {
        id: 'l1',
        timestampMs: 1000,
        round: 2,
        kind: 'tool',
        toolName: 'project_info',
        summary: 'info',
        durationMs: 15,
        rawOutputJson: '{"files":42}',
      },
    ];

    const cmdPane = document.createElement('div');
    renderTerminalInspectorPane(cmdPane, { reversedLogs: logs, selectedLogIdx: 0 });
    expect(cmdPane.textContent).toContain('R4 · run_command');
    expect(cmdPane.textContent).toContain('AI 回传已降噪 · RTK 1.2');
    expect(cmdPane.textContent).toContain('$ cargo test --workspace');
    expect(cmdPane.textContent).toContain('STDOUT（本地完整缓冲）');
    expect(cmdPane.textContent).toContain('test result: ok. 67 passed');
    expect(cmdPane.textContent).toContain('STDERR（本地完整缓冲）');

    const jsonPane = document.createElement('div');
    renderTerminalInspectorPane(jsonPane, { reversedLogs: logs, selectedLogIdx: 1 });
    expect(jsonPane.textContent).toContain('返回结果');
    expect(jsonPane.textContent).toContain('{"files":42}');
  });

  it('renders fleet overview, concurrency slider, background jobs, jump targets, and subagent detail view', async () => {
    expect(formatSubagentStatus('running').label).toBe('运行中');
    expect(fleetJumpTargetKey({ kind: 'subagent', subagentId: 's1' })).toBe('sub:s1');
    expect(fleetJumpTargetKey({ kind: 'job', jobId: 'j1' })).toBe('job:j1');
    expect(fleetJumpTargetKey({ kind: 'fleet_overview' })).toBeNull();

    const sub = makeSubagent();
    const job = makeBgJob();
    const onSelectSubagent = vi.fn();
    const onUpdateMaxConcurrentWorkers = vi.fn();
    const stopBackgroundJob = vi.fn(async () => undefined);
    const toasts: string[] = [];

    const overviewPane = document.createElement('div');
    renderFleetInspectorPane(overviewPane, {
      subagents: [sub],
      bgJobs: [job],
      workerPoolStatus: {
        activeWorkers: 1,
        maxConcurrency: 4,
        queuedTasks: 0,
        degradedSerial: false,
      },
      maxConcurrentWorkers: 4,
      selectedSubagentId: null,
      subagentSteerDraft: '',
      highlightedFleetKey: 'sub:sub_coder_1',
      onSelectSubagent,
      onSteerDraftChange: vi.fn(),
      onSubmitSubagentSteer: vi.fn(),
      onUpdateMaxConcurrentWorkers,
      stopBackgroundJob,
      showToast: (m) => toasts.push(m),
    });

    expect(overviewPane.querySelector('[data-testid="wb-concurrency-pos"]')?.textContent).toContain(
      '当前 4 / 16',
    );
    overviewPane.querySelector<HTMLButtonElement>('[data-testid="wb-concurrency-tick-8"]')!.click();
    expect(onUpdateMaxConcurrentWorkers).toHaveBeenCalledWith(8);

    const subEl = findFleetTargetElement(overviewPane, {
      kind: 'subagent',
      subagentId: 'sub_coder_1',
    });
    expect(subEl).not.toBeNull();
    expect(subEl!.classList.contains('is-jump-target')).toBe(true);
    subEl!.click();
    expect(onSelectSubagent).toHaveBeenCalledWith('sub_coder_1', true);

    const jobEl = findFleetTargetElement(overviewPane, {
      kind: 'job',
      jobId: 'job-vitest-1',
    });
    expect(jobEl).not.toBeNull();
    overviewPane
      .querySelector<HTMLButtonElement>('[data-testid="wb-btn-stop-job-job-vitest-1"]')!
      .click();
    await Promise.resolve();
    expect(stopBackgroundJob).toHaveBeenCalledWith('job-vitest-1');

    const detailPane = document.createElement('div');
    const applySubagentWorktree = vi.fn(async () => ['extension/entrypoints/workbench/ui.ts']);
    const onSubmitSubagentSteer = vi.fn();
    let draft = '请补充单元测试';
    renderFleetInspectorPane(detailPane, {
      subagents: [sub],
      bgJobs: [job],
      workerPoolStatus: undefined,
      maxConcurrentWorkers: 4,
      selectedSubagentId: 'sub_coder_1',
      subagentSteerDraft: draft,
      highlightedFleetKey: null,
      onSelectSubagent,
      onSteerDraftChange: (next) => {
        draft = next;
      },
      onSubmitSubagentSteer,
      onUpdateMaxConcurrentWorkers,
      applySubagentWorktree,
      showToast: (m) => toasts.push(m),
    });

    expect(detailPane.querySelector('[data-testid="wb-subagent-detail"]')).not.toBeNull();
    detailPane.querySelector<HTMLButtonElement>('[data-testid="wb-btn-apply-worktree"]')!.click();
    await Promise.resolve();
    expect(applySubagentWorktree).toHaveBeenCalledWith('sub_coder_1');

    detailPane.querySelector<HTMLButtonElement>('[data-testid="wb-subagent-steer-submit"]')!.click();
    expect(onSubmitSubagentSteer).toHaveBeenCalledWith('sub_coder_1');
  });

  it('renders MCP dual-channel guidance, project trust gate, JSON import, and tool policy toggles', async () => {
    const hub: McpHubSnapshot = {
      projectMcpPath: '.mcp.json',
      projectMcpTrusted: false,
      tools: [
        {
          qualifiedName: 'local_mcp__sqlite__query',
          serverId: 'sqlite',
          rawName: 'query',
          description: 'Run read-only SQL query',
          inputSchema: { type: 'object' },
          enabled: true,
          readOnlyHint: true,
          destructiveHint: false,
          effectiveReadOnly: true,
        },
      ],
      servers: [
        {
          serverId: 'sqlite',
          scope: 'global',
          enabled: true,
          connected: true,
          status: 'connected',
          transport: 'stdio',
          command: 'uvx',
          args: ['mcp-server-sqlite'],
          envKeys: ['DB_TOKEN'],
          headerKeys: [],
          trust: 'ask_by_annotation',
          timeoutMs: 15_000,
          disabledTools: [],
          readOnlyOverrides: [],
          tools: [
            {
              qualifiedName: 'local_mcp__sqlite__query',
              serverId: 'sqlite',
              rawName: 'query',
              description: 'Run read-only SQL query',
              inputSchema: { type: 'object' },
              enabled: true,
              readOnlyHint: true,
              destructiveHint: false,
              effectiveReadOnly: true,
            },
          ],
          stderrTail: ['sqlite ready'],
        },
      ],
    };
    const candidates: McpImportCandidate[] = [
      {
        sourceApp: 'Cursor',
        sourcePath: '~/.cursor/mcp.json',
        serverId: 'playwright_local',
        transport: 'stdio',
        commandOrUrl: 'npx @playwright/mcp',
        config: { command: 'npx', args: ['@playwright/mcp'] },
      },
    ];

    const setProjectMcpTrust = vi.fn(async () => undefined);
    const importMcpJson = vi.fn(async () => undefined);
    const updateMcpToolPolicy = vi.fn(async () => undefined);
    let currentDraft = '';
    let importedCleared = false;

    const mcpPane = document.createElement('div');
    renderMcpInspectorPane(mcpPane, {
      mcpHub: hub,
      mcpImportCandidates: candidates,
      currentWorkspaceId: 'ws-1',
      showMcpAddForm: true,
      mcpJsonDraft: currentDraft,
      expandedMcpServers: new Set(['sqlite']),
      onToggleAddForm: vi.fn(),
      onMcpJsonDraftChange: (d) => {
        currentDraft = d;
      },
      onMcpJsonImported: () => {
        importedCleared = true;
      },
      onToggleExpandServer: vi.fn(),
      setProjectMcpTrust,
      importMcpJson,
      updateMcpToolPolicy,
      showToast: vi.fn(),
    });

    expect(mcpPane.querySelector('[data-testid="wb-mcp-project-trust-card"]')).not.toBeNull();
    mcpPane.querySelector<HTMLButtonElement>('[data-testid="wb-btn-trust-project-mcp"]')!.click();
    expect(setProjectMcpTrust).toHaveBeenCalledWith('ws-1', true);

    const ta = mcpPane.querySelector<HTMLTextAreaElement>('[data-testid="wb-mcp-json-input"]')!;
    ta.value = '{"mcpServers":{"demo":{"command":"node"}}}';
    ta.dispatchEvent(new Event('input'));
    mcpPane.querySelector<HTMLButtonElement>('[data-testid="wb-btn-save-mcp-json"]')!.click();
    await Promise.resolve();
    expect(importMcpJson).toHaveBeenCalledWith('{"mcpServers":{"demo":{"command":"node"}}}');
    expect(importedCleared).toBe(true);

    const chk = mcpPane.querySelector<HTMLInputElement>(
      '[data-testid="wb-mcp-server-sqlite"] input[type="checkbox"]',
    )!;
    chk.checked = false;
    chk.dispatchEvent(new Event('change'));
    expect(updateMcpToolPolicy).toHaveBeenCalledWith({
      serverId: 'sqlite',
      toolName: 'query',
      enabled: false,
    });
  });

  it('renders progress/settings cards and dispatches preference, filter, compact, and failover callbacks', () => {
    const updatePreferences = vi.fn(async () => undefined);
    const updateOutputFilter = vi.fn(async () => undefined);
    const onSelectApprovalPolicy = vi.fn();
    const onRequestCompact = vi.fn();
    const onFailoverTo = vi.fn();
    const openSetupPage = vi.fn(async () => undefined);
    const openActivityPage = vi.fn(async () => undefined);

    const progressPane = document.createElement('div');
    renderProgressSettingsInspectorPane(progressPane, {
      followUpBehavior: 'queue',
      currentApprovalPolicy: 'smart',
      workbenchModeScope: 'per_conversation',
      compactNativePageHistory: true,
      currentPlatformShort: 'Gemini',
      activeSessionPlatform: 'gemini',
      bootstrapIncludeLessonDisciplineRule: true,
      bootstrapIncludeGlobalLessons: true,
      outFilter: {
        enableBuiltinCompactor: true,
        enableRtk: true,
        rtk: { enabled: true, available: true, version: '0.9.1', binaryPath: '/usr/bin/rtk' },
      },
      feedback: {
        activityLine: '第 3 轮已完成',
        nextActionHint: '可继续追问或整理上下文',
      },
      compactionText: '# Handoff Summary',
      updatePreferences,
      updateOutputFilter,
      onSelectApprovalPolicy,
      onRequestCompact,
      canFailover: true,
      onFailoverTo,
      openSetupPage,
      openActivityPage,
      showToast: vi.fn(),
    });

    const minimizeButton = progressPane.querySelector<HTMLInputElement>(
      '[data-testid="wb-toggle-inpage-minimize-button"]',
    )!;
    minimizeButton.checked = false;
    minimizeButton.dispatchEvent(new Event('change'));
    expect(updatePreferences).toHaveBeenCalledWith({ showInPageMinimizeButton: false });

    const sidebarEmailToggle = progressPane.querySelector<HTMLInputElement>(
      '[data-testid="wb-toggle-sidebar-account-email"]',
    )!;
    expect(sidebarEmailToggle.checked).toBe(false);
    sidebarEmailToggle.checked = true;
    sidebarEmailToggle.dispatchEvent(new Event('change'));
    expect(updatePreferences).toHaveBeenCalledWith({ showSidebarAccountEmail: true });

    progressPane.querySelector<HTMLButtonElement>('[data-testid="wb-pref-followup-steer"]')!.click();
    expect(updatePreferences).toHaveBeenCalledWith({ followUpBehavior: 'steer' });

    progressPane
      .querySelector<HTMLButtonElement>('[data-testid="wb-pref-workbench-scope-shared"]')!
      .click();
    expect(updatePreferences).toHaveBeenCalledWith({ workbenchModeScope: 'shared' });

    const rtkChk = progressPane.querySelector<HTMLInputElement>('[data-testid="wb-toggle-rtk"]')!;
    rtkChk.checked = false;
    rtkChk.dispatchEvent(new Event('change'));
    expect(updateOutputFilter).toHaveBeenCalledWith({ enableRtk: false });

    const failoverBtn = progressPane.querySelector<HTMLButtonElement>(
      '[data-testid="wb-progress-failover-btn"]',
    );
    if (failoverBtn) {
      failoverBtn.click();
      expect(onFailoverTo).toHaveBeenCalledTimes(1);
    }

    progressPane.querySelector<HTMLButtonElement>('[data-testid="wb-btn-open-setup"]')!.click();
    progressPane.querySelector<HTMLButtonElement>('[data-testid="wb-btn-open-activity"]')!.click();
    expect(openSetupPage).toHaveBeenCalledTimes(1);
    expect(openActivityPage).toHaveBeenCalledTimes(1);
  });

  it('computes stable memoization signatures across all 5 tabs and mounts cleanly inside mountWorkbenchApp', () => {
    const baseSigParams = {
      checkpoint: null as TaskCheckpoint | null,
      reversedLogs: [] as ActivityLogEntry[],
      subagents: [makeSubagent()],
      bgJobs: [makeBgJob()],
      selectedSubagentId: null,
      selectedLogIdx: null,
      maxConcurrentWorkers: 4,
      aiTimeoutMs: null,
      aiTimeoutMaxRetries: null,
      fleetCapabilities: [true, true, true, true, true, true],
      mcpHub: null,
      mcpImportCandidates: [],
      workspaceId: 'ws-1',
      showMcpAddForm: false,
      expandedMcpServers: new Set<string>(),
      followUpBehavior: 'queue' as const,
      workbenchModeScope: 'per_conversation' as const,
      compactNativePageHistory: true,
      currentApprovalPolicy: 'smart' as const,
      bootstrapIncludeLessonDisciplineRule: true,
      bootstrapIncludeGlobalLessons: true,
      outFilter: null,
      feedback: null,
      compactionText: null,
      platform: 'gemini' as const,
      canFailover: true,
      canUpdateFilter: true,
    };

    const fleetSig1 = computeRightInspectorSignature({ ...baseSigParams, rightTab: 'fleet' });
    const fleetSig2 = computeRightInspectorSignature({ ...baseSigParams, rightTab: 'fleet' });
    const fleetSigChanged = computeRightInspectorSignature({
      ...baseSigParams,
      rightTab: 'fleet',
      maxConcurrentWorkers: 8,
    });
    expect(fleetSig1).toBe(fleetSig2);
    expect(fleetSigChanged).not.toBe(fleetSig1);
    const diffSigEmpty = computeRightInspectorSignature({
      ...baseSigParams,
      rightTab: 'diff',
      subagents: [],
    });
    const diffSigWithSharedSub = computeRightInspectorSignature({
      ...baseSigParams,
      rightTab: 'diff',
      subagents: [
        makeSubagent({
          subagentId: 'sub_shared_sig',
          isolation: 'shared',
          logs: [
            {
              id: 'sd1',
              timestampMs: 1234,
              round: 1,
              kind: 'tool',
              toolName: 'edit_files',
              summary: 'edit',
              diff: '-a\n+b',
            },
          ],
        }),
      ],
    });
    expect(diffSigWithSharedSub).not.toBe(diffSigEmpty);
    expect(computeRightInspectorSignature({ ...baseSigParams, rightTab: 'terminal' })).toBe(
      'terminal:empty',
    );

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
          conversationKey: 'conv:inspector-test',
          documentId: 'doc-1',
          generating: false,
          hasDraft: false,
          platform: 'gemini',
        },
        recentSessions: [],
        checkpoint: null,
      });

      const toggleRightBtn = root.querySelector<HTMLButtonElement>(
        '[data-testid="wb-btn-toggle-right"]',
      );
      if (toggleRightBtn && toggleRightBtn.getAttribute('aria-expanded') === 'false') {
        toggleRightBtn.click();
      }

      for (const tabId of ['fleet', 'terminal', 'diff', 'mcp', 'progress'] as const) {
        const tabBtn = root.querySelector<HTMLButtonElement>(`[data-testid="wb-rtab-${tabId}"]`);
        expect(tabBtn).not.toBeNull();
        tabBtn!.click();
        const updatedTabBtn = root.querySelector<HTMLButtonElement>(
          `[data-testid="wb-rtab-${tabId}"]`,
        );
        expect(updatedTabBtn?.classList.contains('active')).toBe(true);
        expect(root.querySelector<HTMLElement>('.wb-right-body')?.dataset.rightTab).toBe(tabId);
      }
    } finally {
      root.remove();
    }
  });
});
